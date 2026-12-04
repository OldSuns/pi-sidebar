import type { QuotaErrorCode, QuotaProviderSuccess, QuotaWindow } from "../state/quota.ts";
import { cleanText, isRecord } from "../util.ts";
import type { QuotaCredential } from "./credentials.ts";
import { openCodeUsageRequest, parseOpenCodeUsage, quotaEpoch } from "./opencode.ts";

export const MAX_RESPONSE_BYTES = 256 * 1024;
export const CLAUDE_USAGE_URL = "https://api.anthropic.com/api/oauth/usage";
export const CODEX_USAGE_URL = "https://chatgpt.com/backend-api/wham/usage";
export const COPILOT_USAGE_URL = "https://api.github.com/copilot_internal/user";
export const GEMINI_PROJECT_URL = "https://cloudcode-pa.googleapis.com/v1internal:loadCodeAssist";
export const GEMINI_QUOTA_URL = "https://cloudcode-pa.googleapis.com/v1internal:retrieveUserQuota";

export type ProviderFetchResult =
  | ({ readonly kind: "ok" } & QuotaProviderSuccess)
  | { readonly kind: "unauthorized" | "no-plan" | "aborted" }
  | { readonly kind: "error"; readonly code: QuotaErrorCode; readonly status?: number; readonly retryAfterMs?: number };

export interface ProviderFetchOptions {
  readonly fetchImpl: typeof fetch;
  readonly signal: AbortSignal;
  readonly now: () => number;
}

export interface ParsedQuota {
  readonly plan?: string;
  readonly windows: readonly QuotaWindow[];
}

interface QuotaRequest {
  readonly url: string;
  readonly method?: "GET" | "POST";
  readonly headers: Record<string, string>;
  readonly body?: string;
}

const INVALID_RESPONSE = Symbol("invalid quota response");
const CANCELLED = Symbol("quota cancelled");

/** No exception text, headers or response body leaves this boundary (SEC-3a). */
export async function fetchProvider(credential: QuotaCredential, options: ProviderFetchOptions): Promise<ProviderFetchResult> {
  const { signal } = options;
  try {
    signal.throwIfAborted();
    let request: QuotaRequest;
    const headers = { Authorization: `Bearer ${credential.token}`, Accept: "application/json" };
    switch (credential.id) {
      case "claude":
        request = { url: CLAUDE_USAGE_URL, headers: { ...headers, "anthropic-beta": "oauth-2025-04-20" } };
        break;
      case "codex":
        request = { url: CODEX_USAGE_URL, headers: { ...headers, ...(credential.accountId ? { "ChatGPT-Account-Id": credential.accountId } : {}) } };
        break;
      case "copilot":
        request = {
          url: COPILOT_USAGE_URL,
          headers: {
            Authorization: `token ${credential.token}`, Accept: "application/json",
            "Editor-Version": "vscode/1.99.0", "Editor-Plugin-Version": "copilot-chat/0.26.7", "User-Agent": "GitHubCopilotChat/0.26.7",
          },
        };
        break;
      case "opencode":
        request = openCodeUsageRequest(credential);
        break;
      case "gemini":
        request = {
          url: GEMINI_PROJECT_URL, method: "POST", headers: { ...headers, "Content-Type": "application/json" },
          body: JSON.stringify({
            metadata: { ideType: "IDE_UNSPECIFIED", platform: "PLATFORM_UNSPECIFIED", pluginType: "GEMINI" },
            ...(credential.projectId ? { cloudaicompanionProject: credential.projectId } : {}),
          }),
        };
        break;
    }
    let response = await send(request, credential, options);
    signal.throwIfAborted();
    if (response.kind !== "body") return response;
    if (credential.id === "gemini") {
      const project = geminiProject(response.body) ?? credential.projectId;
      if (!project) return { kind: "error", code: "invalid-response" };
      response = await send({
        url: GEMINI_QUOTA_URL, method: "POST", headers: { ...headers, "Content-Type": "application/json" }, body: JSON.stringify({ project }),
      }, credential, options);
      signal.throwIfAborted();
      if (response.kind !== "body") return response;
    }
    let parsed: ParsedQuota | undefined;
    switch (credential.id) {
      case "claude": parsed = parseClaudeUsage(response.body); break;
      case "codex": parsed = parseCodexUsage(response.body); break;
      case "gemini": parsed = parseGeminiUsage(response.body); break;
      case "copilot": {
        const result = parseCopilotUsage(response.body);
        if (result === "no-plan") return { kind: "no-plan" };
        parsed = result;
        break;
      }
      case "opencode": {
        const windows = parseOpenCodeUsage(response.body);
        parsed = windows ? { windows } : undefined;
        break;
      }
    }
    return parsed ? { kind: "ok", ...parsed, fetchedAt: options.now() } : { kind: "error", code: "invalid-response" };
  } catch (error) {
    if (signal.aborted) return { kind: "aborted" };
    return { kind: "error", code: error === INVALID_RESPONSE ? "invalid-response" : "network" };
  }
}

async function send(request: QuotaRequest, credential: QuotaCredential, options: ProviderFetchOptions): Promise<
  { readonly kind: "body"; readonly body: unknown } | Exclude<ProviderFetchResult, { kind: "ok" }>
> {
  const { signal } = options;
  signal.throwIfAborted();
  // Even Headers construction can echo a credential in its error; the outer boundary catches it.
  const headers = new Headers(request.headers);
  const pending = options.fetchImpl(request.url, {
    method: request.method ?? "GET", headers, signal, redirect: "error", ...(request.body === undefined ? {} : { body: request.body }),
  });
  // A transport that resolves after cancellation must not leave its body running.
  void pending.then((response) => { if (signal.aborted) discard(response); }, () => {});
  const response = await abortable(pending, signal);
  if (!response.ok) {
    discard(response);
    if (response.status === 401) return { kind: "unauthorized" };
    if (response.status === 403 && credential.id === "opencode") return { kind: "no-plan" };
    if (response.status === 429 || response.status === 503) {
      const retryAfterMs = parseRetryAfter(response.headers.get("retry-after"), options.now());
      return { kind: "error", code: response.status === 429 ? "rate-limited" : "http", status: response.status, ...(retryAfterMs === undefined ? {} : { retryAfterMs }) };
    }
    return { kind: "error", code: "http", status: response.status };
  }
  return { kind: "body", body: await readBody(response, signal) };
}

function discard(response: Response): void {
  void response.body?.cancel().catch(() => {});
}

/** Count streamed bytes, including decompressed/chunked responses; never buffer an unbounded body. */
async function readBody(response: Response, signal: AbortSignal): Promise<unknown> {
  const length = response.headers.get("content-length");
  if (length !== null && Number(length) > MAX_RESPONSE_BYTES) {
    discard(response);
    throw INVALID_RESPONSE;
  }
  if (!response.body) throw INVALID_RESPONSE;
  const reader = response.body.getReader();
  const decoder = new TextDecoder();
  let bytes = 0;
  let text = "";
  let complete = false;
  try {
    while (true) {
      const chunk = await abortable(reader.read(), signal);
      signal.throwIfAborted();
      if (chunk.done) { complete = true; break; }
      bytes += chunk.value.byteLength;
      if (bytes > MAX_RESPONSE_BYTES) throw INVALID_RESPONSE;
      text += decoder.decode(chunk.value, { stream: true });
    }
    text += decoder.decode();
    try { return JSON.parse(text) as unknown; } catch { throw INVALID_RESPONSE; }
  } finally {
    if (!complete) void reader.cancel().catch(() => {});
    reader.releaseLock();
  }
}

function abortable<T>(pending: Promise<T>, signal: AbortSignal): Promise<T> {
  return new Promise((resolve, reject) => {
    const aborted = () => reject(CANCELLED);
    signal.addEventListener("abort", aborted, { once: true });
    if (signal.aborted) aborted();
    pending.then(resolve, reject).finally(() => signal.removeEventListener("abort", aborted));
  });
}

export function parseRetryAfter(value: string | null, now: number): number | undefined {
  if (value === null || !value.trim()) return undefined;
  const text = value.trim();
  const delay = /^\d+$/.test(text) ? Number(text) * 1000 : /^[A-Za-z]{3},/.test(text) ? Date.parse(text) - now : Number.NaN;
  return Number.isFinite(delay) ? Math.max(0, delay) : undefined;
}

/** External presentation strings lose terminal and bidi controls; secrets never use this helper. */
function display(value: unknown, max = 24): string | undefined {
  if (typeof value !== "string") return undefined;
  return cleanText(value.replace(/[\u200e\u200f\u202a-\u202e\u2066-\u2069]/g, ""), max) || undefined;
}

function finite(value: unknown): number | undefined {
  return typeof value === "number" && Number.isFinite(value) ? value : undefined;
}

function percent(value: number): number {
  return Math.round(Math.min(100, Math.max(0, value)));
}

function withPlan(windows: QuotaWindow[], plan: unknown): ParsedQuota | undefined {
  if (!windows.length) return undefined;
  const label = display(plan);
  return { windows, ...(label ? { plan: label } : {}) };
}

function window(id: string, label: string, used: number, resetsAt: number | undefined): QuotaWindow {
  return { id, label, usedPercent: percent(used), ...(resetsAt === undefined ? {} : { resetsAt }) };
}

export function parseClaudeUsage(raw: unknown): ParsedQuota | undefined {
  if (!isRecord(raw)) return undefined;
  const windows: QuotaWindow[] = [];
  for (const [key, id] of [["five_hour", "5h"], ["seven_day", "7d"], ["extra_usage", "extra"]]) {
    const entry = raw[key];
    if (!isRecord(entry) || (id === "extra" && entry.is_enabled !== true)) continue;
    let used = finite(entry.utilization);
    if (used === undefined && id === "extra") {
      const spent = finite(entry.used_credits);
      const limit = finite(entry.monthly_limit);
      if (spent !== undefined && limit !== undefined && limit > 0) used = spent / limit * 100;
    }
    if (used !== undefined) windows.push(window(id, id, used, quotaEpoch(entry.resets_at)));
  }
  return withPlan(windows, raw.subscription_type ?? raw.plan);
}

export function parseCodexUsage(raw: unknown): ParsedQuota | undefined {
  if (!isRecord(raw)) return undefined;
  const windows: QuotaWindow[] = [];
  const add = (entry: unknown, id: string, label?: string): void => {
    if (!isRecord(entry)) return;
    const used = finite(entry.used_percent);
    if (used === undefined) return;
    const seconds = finite(entry.limit_window_seconds);
    const duration = seconds === undefined || seconds <= 0 ? id : seconds >= 86400 ? `${Math.round(seconds / 86400)}d`
      : seconds >= 3600 ? `${Math.round(seconds / 3600)}h` : `${Math.max(1, Math.round(seconds / 60))}m`;
    windows.push(window(id, label ?? duration, used, quotaEpoch(entry.reset_at)));
  };
  if (isRecord(raw.rate_limit)) {
    add(raw.rate_limit.primary_window, "primary");
    add(raw.rate_limit.secondary_window, "secondary");
  }
  if (isRecord(raw.code_review_rate_limit)) add(raw.code_review_rate_limit.primary_window, "review", "review");
  if (Array.isArray(raw.additional_rate_limits)) raw.additional_rate_limits.forEach((entry, index) => {
    if (!isRecord(entry) || !isRecord(entry.rate_limit)) return;
    const label = display(entry.limit_name, 18) ?? "extra";
    add(entry.rate_limit.primary_window, `additional-${index}-primary`, label);
    add(entry.rate_limit.secondary_window, `additional-${index}-secondary`, `${label} 2`);
  });
  return withPlan(windows, raw.plan_type);
}

export function geminiProject(raw: unknown): string | undefined {
  if (!isRecord(raw)) return undefined;
  const value = isRecord(raw.cloudaicompanionProject) ? raw.cloudaicompanionProject.id : raw.cloudaicompanionProject;
  return typeof value === "string" && value.length > 0 && !/[\r\n\0]/.test(value) ? value : undefined;
}

export function parseGeminiUsage(raw: unknown): ParsedQuota | undefined {
  if (!isRecord(raw) || !Array.isArray(raw.buckets)) return undefined;
  const grouped = new Map<string, QuotaWindow>();
  for (const entry of raw.buckets) {
    if (!isRecord(entry)) continue;
    const model = display(entry.modelId, 24);
    const remaining = finite(entry.remainingFraction);
    if (!model || remaining === undefined) continue;
    const type = display(entry.tokenType, 12);
    const resetsAt = quotaEpoch(entry.resetTime);
    // Group only the same model, token type and reset, never all Pro or Flash models (D-16).
    const key = JSON.stringify([entry.modelId, entry.tokenType, entry.resetTime]);
    const used = percent((1 - remaining) * 100);
    const previous = grouped.get(key);
    if (previous && previous.usedPercent! >= used) continue;
    const base = model.replace(/^gemini-/i, "").trim() || model;
    const label = display(`${base}${type ? ` ${type}` : ""}`, 36)!;
    grouped.set(key, window(previous?.id ?? `bucket-${grouped.size}`, label, used, resetsAt));
  }
  return grouped.size ? { windows: [...grouped.values()] } : undefined;
}

export function parseCopilotUsage(raw: unknown): ParsedQuota | "no-plan" | undefined {
  if (!isRecord(raw)) return undefined;
  if (raw.subscription_ended === true) return "no-plan";
  if (!isRecord(raw.quota_snapshots) && typeof raw.copilot_plan !== "string" && typeof raw.access_type_sku !== "string") return undefined;
  if (!isRecord(raw.quota_snapshots) || !isRecord(raw.quota_snapshots.premium_interactions)) return "no-plan";
  const premium = raw.quota_snapshots.premium_interactions;
  const resetsAt = quotaEpoch(premium.reset_date) ?? quotaEpoch(premium.resets_at) ?? quotaEpoch(raw.quota_reset_date);
  const plan = display(raw.copilot_plan) ?? display(raw.access_type_sku);
  if (premium.unlimited === true) {
    return { windows: [{ id: "premium", label: "premium", unlimited: true, ...(resetsAt === undefined ? {} : { resetsAt }) }], ...(plan ? { plan } : {}) };
  }
  const remaining = finite(premium.percent_remaining);
  const count = (value: unknown): number | undefined => finite(value) ?? (typeof value === "string" && /^\d+(?:\.\d+)?$/.test(value) ? finite(Number(value)) : undefined);
  const entitlement = count(premium.entitlement);
  const left = count(premium.remaining);
  const used = remaining !== undefined ? 100 - remaining : entitlement !== undefined && entitlement > 0 && left !== undefined ? (1 - left / entitlement) * 100 : undefined;
  if (used === undefined) return entitlement !== undefined && entitlement > 0 ? undefined : "no-plan";
  return withPlan([window("premium", "premium", used, resetsAt)], plan);
}
