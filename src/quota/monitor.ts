/**
 * Refreshes subscription quota in the background (PERF-4 discipline): only while the panel is
 * visible, one refresh at a time, bounded by a timeout, backing off further after a failure.
 *
 * SEC-3a: auth files are read to obtain a token, the token is used for the provider's own usage
 * endpoint only, and nothing about it reaches the snapshot.
 */

import type { QuotaProviderId, QuotaProviderState, QuotaState } from "../state/snapshot.ts";
import { cleanText, errorText } from "../util.ts";
import { keyUsageRequest, parseCostReport, readJson, readKeys } from "./keys.ts";
import { openCodeBalanceRequest, openCodeGoRequest, parseOpenCodeBalance, parseOpenCodeGoUsage } from "./opencode.ts";
import type { QuotaCredential } from "./providers.ts";
import {
  authSources,
  databaseCredentials,
  geminiProject,
  geminiQuotaRequest,
  parseUsage,
  PROVIDER_LABELS,
  QUOTA_PROVIDERS,
  usageRequest,
  type QuotaRequest,
} from "./providers.ts";

export interface QuotaMonitorOptions {
  refreshSeconds: number;
  readonly onState: (state: QuotaState) => void;
  readonly home: string;
  readonly agentDir: string;
  readonly fetchImpl?: typeof fetch;
  readonly now?: () => number;
  readonly timeoutMs?: number;
}

/** A failed refresh waits longer each time, but never longer than the largest interval. */
const MAX_DELAY_MS = 14_400_000;
const DEFAULT_TIMEOUT_MS = 8_000;

export class QuotaMonitor {
  private readonly options: QuotaMonitorOptions;
  private seconds: number;
  private timer: NodeJS.Timeout | undefined;
  private abort: AbortController | undefined;
  private running = false;
  private active = false;
  private disposed = false;
  private failures = 0;
  private lastAt = 0;

  constructor(options: QuotaMonitorOptions) {
    this.options = options;
    this.seconds = options.refreshSeconds;
  }

  setRefreshSeconds(seconds: number): void {
    if (seconds === this.seconds) return;
    this.seconds = seconds;
    this.failures = 0;
    this.clearTimer();
    if (this.active) this.schedule();
  }

  /** Visible and unfolded: the same gate the git monitor uses. */
  setActive(active: boolean): void {
    if (active === this.active || this.disposed) return;
    this.active = active;
    if (!active) {
      this.clearTimer();
      return;
    }
    if (this.stale()) {
      void this.run();
      return;
    }
    this.schedule();
  }

  /** An explicit `/sidebar quota refresh` runs even while the panel is hidden. */
  refresh(): void {
    void this.run(true);
  }

  dispose(): void {
    this.disposed = true;
    this.clearTimer();
    this.abort?.abort();
    this.abort = undefined;
  }

  private now(): number {
    return this.options.now?.() ?? Date.now();
  }

  private stale(): boolean {
    return this.now() - this.lastAt >= this.seconds * 1_000;
  }

  private clearTimer(): void {
    if (this.timer === undefined) return;
    clearTimeout(this.timer);
    this.timer = undefined;
  }

  private delay(): number {
    const base = this.seconds * 1_000;
    if (this.failures === 0) return Math.max(1_000, base - (this.now() - this.lastAt));
    return Math.min(base * 2 ** Math.min(this.failures, 8), MAX_DELAY_MS);
  }

  private schedule(): void {
    if (this.timer !== undefined || this.disposed) return;
    this.timer = setTimeout(() => {
      this.timer = undefined;
      void this.run();
    }, this.delay());
    this.timer.unref?.();
  }

  private async run(manual = false): Promise<void> {
    if (this.running || this.disposed) return;
    if (!manual && !this.active) return;
    this.running = true;
    const abort = new AbortController();
    this.abort = abort;
    const timeout = setTimeout(() => abort.abort(), this.options.timeoutMs ?? DEFAULT_TIMEOUT_MS);
    timeout.unref?.();
    try {
      const providers = await this.collect(abort.signal);
      this.failures = 0;
      this.lastAt = this.now();
      this.emit({ kind: "ok", at: this.lastAt, providers });
    } catch (error) {
      this.failures += 1;
      this.emit({ kind: "error", message: cleanText(errorText(error), 80) });
    } finally {
      clearTimeout(timeout);
      this.running = false;
      this.abort = undefined;
      if (this.active) this.schedule();
    }
  }

  private emit(state: QuotaState): void {
    if (this.disposed) return;
    this.options.onState(state);
  }

  private async collect(signal: AbortSignal): Promise<readonly QuotaProviderState[]> {
    const credentials = this.credentials();
    // Read once per refresh: the file is only consulted where a CLI login left a gap (SEC-5).
    const keys = readKeys({ agentDir: this.options.agentDir });
    return Promise.all(
      QUOTA_PROVIDERS.map(async (id): Promise<QuotaProviderState> => {
        const label = PROVIDER_LABELS[id];
        const credential = credentials.get(id);
        if (credential !== undefined) {
          if (credential.expiresAt !== undefined && credential.expiresAt <= this.now()) return { id, label, kind: "expired" };
          return this.query(credential, signal);
        }
        const stored = keys.get(id);
        if (stored !== undefined) return this.queryKey(id, label, stored.key, signal);
        return { id, label, kind: "missing" };
      }),
    );
  }

  /** First trusted file per provider wins; a missing or malformed file is simply not a login. */
  private credentials(): ReadonlyMap<QuotaProviderId, QuotaCredential> {
    const found = new Map<QuotaProviderId, QuotaCredential>();
    // OpenCode 2 keeps its logins in SQLite; a row there wins over the legacy file (SEC-6).
    for (const credential of databaseCredentials(this.options.home)) found.set(credential.id, credential);
    for (const source of authSources(this.options.home, this.options.agentDir)) {
      if (found.has(source.id)) continue;
      const raw = readJson(source.file);
      if (raw === undefined) continue;
      const token = source.extract(raw);
      if (token === undefined) continue;
      const vendor = token.vendor ?? source.vendor;
      found.set(source.id, {
        id: source.id,
        vendor,
        label: PROVIDER_LABELS[source.id],
        token: token.token,
        ...(token.accountId === undefined ? {} : { accountId: token.accountId }),
        ...(token.expiresAt === undefined ? {} : { expiresAt: token.expiresAt }),
      });
    }
    return found;
  }

  private async query(credential: QuotaCredential, signal: AbortSignal): Promise<QuotaProviderState> {
    const base = { id: credential.id, label: credential.label };
    try {
      const request = usageRequest(credential);
      if (request === undefined) return { ...base, kind: "error", message: `no endpoint for ${credential.vendor}` };
      if (credential.vendor === "opencode") return await this.queryOpenCode(credential, base, signal);
      let raw = await this.send(request, signal);
      if (credential.vendor === "gemini") {
        const project = geminiProject(raw);
        if (project === undefined) return { ...base, kind: "error", message: "no quota project" };
        raw = await this.send(geminiQuotaRequest(credential, project), signal);
      }
      const parsed = parseUsage(credential.vendor, raw);
      if (parsed === undefined) return { ...base, kind: "error", message: "unexpected response" };
      return {
        ...base,
        kind: "ok",
        windows: parsed.windows,
        ...(parsed.plan === undefined ? {} : { plan: parsed.plan }),
      };
    } catch (error) {
      return { ...base, kind: "error", message: statusText(error) };
    }
  }

  /**
   * OpenCode in two shapes (D-18): a Go subscription answers percent windows, and a login without one
   * answers 403 — then the console balance is the only thing left to show.
   */
  private async queryOpenCode(
    credential: QuotaCredential,
    base: { readonly id: QuotaProviderId; readonly label: string },
    signal: AbortSignal,
  ): Promise<QuotaProviderState> {
    try {
      const windows = parseOpenCodeGoUsage(await this.send(openCodeGoRequest(credential.token, credential.accountId), signal));
      if (windows !== undefined) return { ...base, kind: "ok", windows };
    } catch (error) {
      // 403/404: this login has no Go allowance. Anything else is the row's error to report.
      if (!(error instanceof HttpError) || (error.status !== 403 && error.status !== 404)) throw error;
    }
    const balance = parseOpenCodeBalance(await this.send(openCodeBalanceRequest(credential.token, credential.accountId), signal));
    if (balance === undefined) return { ...base, kind: "error", message: "unexpected response" };
    return { ...base, kind: "ok", windows: [], balance };
  }

  /**
   * A key answers only where the vendor sells a cost API, and only about money: nothing behind it
   * reports rate-limit windows. A 401/403 on the cost endpoint means "not an admin key", which is a
   * note on an ok row rather than a failure (D-17).
   */
  private async queryKey(id: QuotaProviderId, label: string, key: string, signal: AbortSignal): Promise<QuotaProviderState> {
    const base = { id, label, via: "key" as const };
    const request = keyUsageRequest(id, key, this.now());
    if (request === undefined) return { ...base, kind: "ok", windows: [], note: "no usage API" };
    try {
      const spend = parseCostReport(id, await this.send(request, signal));
      return spend === undefined ? { ...base, kind: "ok", windows: [], note: "no usage API" } : { ...base, kind: "ok", windows: [], spend };
    } catch (error) {
      if (error instanceof HttpError && (error.status === 401 || error.status === 403)) {
        return { ...base, kind: "ok", windows: [], note: "no usage API" };
      }
      return { ...base, kind: "error", message: statusText(error) };
    }
  }

  private async send(request: QuotaRequest, signal: AbortSignal): Promise<unknown> {
    const fetchImpl = this.options.fetchImpl ?? fetch;
    const response = await fetchImpl(request.url, {
      method: request.method,
      headers: { ...request.headers },
      signal,
      ...(request.body === undefined ? {} : { body: request.body }),
    });
    if (!response.ok) throw new HttpError(response.status);
    return (await response.json()) as unknown;
  }
}

class HttpError extends Error {
  readonly status: number;

  constructor(status: number) {
    super(`HTTP ${status}`);
    this.status = status;
  }
}

/** One line, no token, no response body: an auth failure says to sign in again (ERR-3). */
function statusText(error: unknown): string {
  if (!(error instanceof HttpError)) {
    if (error instanceof Error && error.name === "AbortError") return "timed out";
    const message = cleanText(errorText(error), 60);
    return message === "" ? "request failed" : message;
  }
  if (error.status === 401 || error.status === 403) return "sign in again";
  if (error.status === 429) return "rate limited";
  return `HTTP ${error.status}`;
}
