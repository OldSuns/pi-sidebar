import {
  emptyQuotaState, QUOTA_PROVIDER_LABELS, type QuotaErrorCode, type QuotaMode, type QuotaProviderId,
  type QuotaProviderState, type QuotaProviderSuccess, type QuotaState,
} from "../state/quota.ts";
import { credentialExpired, resolveProviderCredentials, type CredentialRuntime } from "./credentials.ts";
import { fetchProvider, type ProviderFetchResult } from "./providers.ts";

type Timer = ReturnType<typeof setTimeout>;
const MAX_TIMER_STEP_MS = 30 * 60_000;

export interface QuotaMonitorOptions {
  readonly providers: readonly QuotaProviderId[];
  readonly intervalSeconds: number;
  readonly runtime: CredentialRuntime;
  readonly fetchImpl: typeof fetch;
  readonly onState: (state: QuotaState) => void;
  readonly now?: () => number;
  readonly timeoutMs?: number;
  readonly cooldownMs?: number;
  readonly concurrency?: number;
  readonly setTimeoutFn?: (callback: () => void, delay: number) => Timer;
  readonly clearTimeoutFn?: (timer: Timer) => void;
}

export type QuotaRefreshResult =
  | { readonly status: "off" | "hidden" | "empty" | "in-progress" }
  | { readonly status: "rate-limited"; readonly retryAt: number }
  | { readonly status: "started"; readonly count: number };

interface ProviderEntry {
  state: QuotaProviderState;
  lastSuccess?: QuotaProviderSuccess;
  failures: number;
  nextDue: number;
  lastAttemptAt: number;
  finishedAt?: number;
  retryAfterUntil?: number;
}

interface RetryAfterDeadline {
  readonly until: number;
  readonly code: QuotaErrorCode;
  readonly status?: number;
}

interface Workflow {
  readonly controller: AbortController;
  readonly generation: number;
  readonly entry: ProviderEntry;
  deadline?: Timer;
  timedOut: boolean;
}

/** Gated, bounded quota reads; cancellation never publishes a failure (SEC-3a, LIFE-3). */
export class QuotaMonitor {
  private readonly options: QuotaMonitorOptions;
  private readonly now: () => number;
  private readonly setTimer: (callback: () => void, delay: number) => Timer;
  private readonly clearTimer: (timer: Timer) => void;
  private readonly timeoutMs: number;
  private readonly cooldownMs: number;
  private readonly concurrency: number;
  private providers: readonly QuotaProviderId[];
  private baseMs: number;
  private enabled = false;
  private visible = false;
  private disposed = false;
  private generation = 0;
  private entries = new Map<QuotaProviderId, ProviderEntry>();
  private retryAfterDeadlines = new Map<QuotaProviderId, RetryAfterDeadline>();
  private workflows = new Map<QuotaProviderId, Workflow>();
  private queue: QuotaProviderId[] = [];
  private timer?: Timer;

  constructor(options: QuotaMonitorOptions) {
    this.options = options;
    this.providers = [...new Set(options.providers)];
    this.baseMs = Math.max(1, options.intervalSeconds) * 1000;
    this.now = options.now ?? Date.now;
    this.setTimer = options.setTimeoutFn ?? setTimeout;
    this.clearTimer = options.clearTimeoutFn ?? clearTimeout;
    this.timeoutMs = Math.max(1, options.timeoutMs ?? 8_000);
    this.cooldownMs = Math.max(0, options.cooldownMs ?? 30_000);
    this.concurrency = Math.min(2, Math.max(1, Math.floor(options.concurrency ?? 2)));
  }

  get mode(): QuotaMode {
    return !this.enabled ? "off" : this.visible ? "active" : "paused";
  }

  setEnabled(enabled: boolean): void {
    if (this.disposed || this.enabled === enabled) return;
    this.enabled = enabled;
    this.changeMode();
  }

  setVisible(visible: boolean): void {
    if (this.disposed || this.visible === visible) return;
    this.visible = visible;
    this.changeMode();
  }

  private changeMode(): void {
    if (this.mode !== "active") this.cancelAll();
    if (this.mode === "off") this.entries.clear();
    else this.initialize();
    this.emit();
    this.schedule();
  }

  setIntervalSeconds(seconds: number): void {
    const baseMs = Math.max(1, seconds) * 1000;
    if (this.disposed || baseMs === this.baseMs) return;
    this.baseMs = baseMs;
    for (const entry of this.entries.values()) {
      if (entry.finishedAt !== undefined) {
        entry.nextDue = Math.max(entry.finishedAt + this.delay(entry.failures), entry.retryAfterUntil ?? 0);
        if (entry.state.kind === "error" && entry.state.retryAt !== undefined) entry.state = { ...entry.state, retryAt: entry.nextDue };
      }
    }
    this.emit();
    this.schedule();
  }

  setProviders(providers: readonly QuotaProviderId[]): void {
    if (this.disposed) return;
    const next = [...new Set(providers)];
    if (next.length === this.providers.length && next.every((id, index) => id === this.providers[index])) return;
    this.providers = next;
    this.queue = this.queue.filter((id) => next.includes(id));
    for (const id of this.entries.keys()) {
      if (next.includes(id)) continue;
      const workflow = this.workflows.get(id);
      if (workflow) this.cancel(workflow);
      this.workflows.delete(id);
      this.entries.delete(id);
    }
    if (this.mode !== "off") this.initialize();
    this.emit();
    this.pump();
    this.schedule();
  }

  requestProvider(id: QuotaProviderId): void {
    if (this.disposed || this.mode !== "active" || !this.providers.includes(id) || this.pending(id)) return;
    const entry = this.entries.get(id)!;
    const now = this.now();
    if (now - entry.lastAttemptAt < this.cooldownMs || (entry.retryAfterUntil ?? 0) > now ||
        (entry.failures > 0 && entry.nextDue > now)) return;
    this.queue.push(id);
    this.pump();
    this.schedule();
  }

  refreshNow(): QuotaRefreshResult {
    if (!this.enabled || this.disposed) return { status: "off" };
    if (!this.visible) return { status: "hidden" };
    if (this.providers.length === 0) return { status: "empty" };
    if (this.workflows.size > 0 || this.queue.length > 0) return { status: "in-progress" };
    const now = this.now();
    const ready = this.providers.filter((id) => (this.entries.get(id)!.retryAfterUntil ?? 0) <= now);
    if (ready.length === 0) {
      return { status: "rate-limited", retryAt: Math.min(...this.providers.map((id) => this.entries.get(id)!.retryAfterUntil!)) };
    }
    this.queue.push(...ready);
    this.pump();
    this.schedule();
    return { status: "started", count: ready.length };
  }

  /** Diagnostics include only fixed identifiers, state codes and timing, never source data (SEC-3a). */
  statusInfo(now = this.now()) {
    const providers = this.providers.flatMap((id) => {
      const entry = this.entries.get(id);
      return entry ? [{
        id, kind: entry.state.kind, ...(entry.state.kind === "error" ? { code: entry.state.code } : {}),
        failures: entry.failures, nextDueAt: this.wakeAt(entry),
        ...(Number.isFinite(entry.lastAttemptAt) ? { lastAttemptAt: entry.lastAttemptAt } : {}),
        ...((entry.retryAfterUntil ?? 0) > now ? { retryAfterUntil: entry.retryAfterUntil } : {}),
      }] : [];
    });
    const due = providers.filter((entry) => !this.pending(entry.id)).map((entry) => entry.nextDueAt);
    return { mode: this.mode, inFlight: this.workflows.size, ...(this.mode === "active" && due.length ? { nextDueAt: Math.min(...due) } : {}), providers };
  }

  dispose(): void {
    if (this.disposed) return;
    this.disposed = true;
    this.enabled = false;
    this.cancelAll();
    this.entries.clear();
    this.retryAfterDeadlines.clear();
  }

  private initialize(): void {
    for (const id of this.providers) if (!this.entries.has(id)) {
      const now = this.now();
      const saved = this.retryAfterDeadlines.get(id);
      const retry = saved && saved.until > now ? saved : undefined;
      if (!retry) this.retryAfterDeadlines.delete(id);
      const identity = { id, label: QUOTA_PROVIDER_LABELS[id] };
      const state: QuotaProviderState = retry ? {
        ...identity, kind: "error", code: retry.code, retryAt: retry.until,
        ...(retry.status === undefined ? {} : { status: retry.status }),
      } : { ...identity, kind: "loading" };
      this.entries.set(id, {
        state, failures: 0, nextDue: retry?.until ?? now, lastAttemptAt: -Infinity,
        ...(retry ? { retryAfterUntil: retry.until } : {}),
      });
    }
  }

  private emit(): void {
    if (this.disposed) return;
    this.options.onState(this.mode === "off" ? emptyQuotaState("off") : {
      mode: this.mode, providers: this.providers.map((id) => this.entries.get(id)!.state),
    });
  }

  private pending(id: QuotaProviderId): boolean {
    return this.workflows.has(id) || this.queue.includes(id);
  }

  private stopScheduler(): void {
    if (this.timer !== undefined) this.clearTimer(this.timer);
    this.timer = undefined;
  }

  private cancel(workflow: Workflow): void {
    if (workflow.deadline !== undefined) this.clearTimer(workflow.deadline);
    workflow.deadline = undefined;
    workflow.controller.abort();
  }

  private cancelAll(): void {
    this.generation++;
    this.stopScheduler();
    this.queue = [];
    for (const workflow of this.workflows.values()) this.cancel(workflow);
    this.workflows.clear();
  }

  private wakeAt(entry: ProviderEntry): number {
    let at = entry.nextDue;
    if (entry.state.kind === "ok") for (const window of entry.state.windows) {
      if (window.resetsAt !== undefined && window.resetsAt > entry.state.fetchedAt) {
        at = Math.min(at, Math.max(window.resetsAt, entry.lastAttemptAt + this.cooldownMs, entry.retryAfterUntil ?? 0));
      }
    }
    return at;
  }

  private schedule(): void {
    this.stopScheduler();
    if (this.disposed || this.mode !== "active") return;
    const due = this.providers.filter((id) => !this.pending(id)).map((id) => this.wakeAt(this.entries.get(id)!));
    if (!due.length) return;
    this.timer = this.setTimer(() => {
      this.timer = undefined;
      if (this.disposed || this.mode !== "active") return;
      const now = this.now();
      for (const id of this.providers) if (!this.pending(id) && this.wakeAt(this.entries.get(id)!) <= now) this.queue.push(id);
      this.pump();
      this.schedule();
    }, Math.min(MAX_TIMER_STEP_MS, Math.max(0, Math.min(...due) - this.now())));
    this.timer.unref?.();
  }

  private pump(): void {
    if (this.disposed || this.mode !== "active") return;
    while (this.queue.length > 0 && this.workflows.size < this.concurrency) {
      const id = this.queue.shift()!;
      const entry = this.entries.get(id)!;
      const workflow: Workflow = { controller: new AbortController(), generation: this.generation, entry, timedOut: false };
      this.workflows.set(id, workflow);
      entry.lastAttemptAt = this.now();
      workflow.deadline = this.setTimer(() => {
        workflow.deadline = undefined;
        workflow.timedOut = true;
        workflow.controller.abort();
      }, this.timeoutMs);
      workflow.deadline.unref?.();
      void this.run(id, workflow);
    }
  }

  private current(id: QuotaProviderId, workflow: Workflow): boolean {
    return !this.disposed && this.mode === "active" && workflow.generation === this.generation &&
      this.entries.get(id) === workflow.entry && this.workflows.get(id) === workflow;
  }

  private async run(id: QuotaProviderId, workflow: Workflow): Promise<void> {
    const entry = workflow.entry;
    const identity = { id, label: QUOTA_PROVIDER_LABELS[id] };
    try {
      const resolved = resolveProviderCredentials(id, this.options.runtime, this.now());
      if (resolved.candidates.length === 0) {
        if (resolved.sawExpired) this.complete(entry, { ...identity, kind: "expired" });
        else if (resolved.sawUnsupported) this.complete(entry, { ...identity, kind: "error", code: "unsupported-source", ...(entry.lastSuccess ? { lastSuccess: entry.lastSuccess } : {}) });
        else if (resolved.sawReadError) this.fail(entry, { kind: "error", code: "source-read" });
        else this.complete(entry, { ...identity, kind: "missing" });
        return;
      }
      for (const credential of resolved.candidates) {
        if (credentialExpired(credential, this.now())) continue;
        const result = await fetchProvider(credential, { fetchImpl: this.options.fetchImpl, signal: workflow.controller.signal, now: this.now });
        if (!this.current(id, workflow)) return;
        if (workflow.timedOut) { this.fail(entry, { kind: "error", code: "timeout" }); return; }
        if (result.kind === "unauthorized") continue;
        if (result.kind === "aborted") return;
        if (result.kind === "error") this.fail(entry, result);
        else if (result.kind === "no-plan") this.complete(entry, { ...identity, kind: "no-plan" });
        else if (result.kind === "ok") {
          const success: QuotaProviderSuccess = { windows: result.windows, fetchedAt: result.fetchedAt, ...(result.plan ? { plan: result.plan } : {}) };
          entry.lastSuccess = success;
          this.complete(entry, { ...identity, kind: "ok", ...success });
        }
        return;
      }
      this.complete(entry, { ...identity, kind: "expired" });
    } catch {
      if (this.current(id, workflow)) this.fail(entry, { kind: "error", code: "source-read" });
    } finally {
      if (workflow.deadline !== undefined) this.clearTimer(workflow.deadline);
      if (this.current(id, workflow)) {
        this.workflows.delete(id);
        this.emit();
        this.pump();
        this.schedule();
      }
    }
  }

  private complete(entry: ProviderEntry, state: QuotaProviderState): void {
    entry.state = state;
    entry.failures = 0;
    entry.retryAfterUntil = undefined;
    this.retryAfterDeadlines.delete(state.id);
    entry.finishedAt = this.now();
    entry.nextDue = entry.finishedAt + this.baseMs;
  }

  private delay(failures: number): number {
    return failures === 0 ? this.baseMs : Math.min(this.baseMs * 2 ** Math.min(failures, 8), 30 * 60_000);
  }

  private fail(entry: ProviderEntry, result: Extract<ProviderFetchResult, { kind: "error" }>): void {
    entry.failures++;
    entry.finishedAt = this.now();
    if (result.retryAfterMs !== undefined) {
      entry.retryAfterUntil = entry.finishedAt + result.retryAfterMs;
      this.retryAfterDeadlines.set(entry.state.id, {
        until: entry.retryAfterUntil, code: result.code,
        ...(result.status === undefined ? {} : { status: result.status }),
      });
    }
    entry.nextDue = Math.max(entry.finishedAt + this.delay(entry.failures), entry.retryAfterUntil ?? 0);
    entry.state = {
      id: entry.state.id, label: entry.state.label, kind: "error", code: result.code,
      ...(result.status === undefined ? {} : { status: result.status }), retryAt: entry.nextDue,
      ...(entry.lastSuccess ? { lastSuccess: entry.lastSuccess } : {}),
    };
  }
}
