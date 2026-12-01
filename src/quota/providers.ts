/**
 * Subscription quota sources: where each CLI keeps an OAuth token, which usage endpoint answers for
 * that vendor, and how to read the answer (SEC-3a).
 *
 * A token lives in memory only. It is never written to the snapshot, rendered, logged, or persisted.
 */

import { join } from "node:path";

import type { QuotaProviderId, QuotaProviderState, QuotaState, QuotaWindow } from "../state/snapshot.ts";
import { OPENCODE_BALANCE_URL, openCodeBalanceRequest, openCodeDbPath, openCodeGoRequest, parseOpenCodeBalance, readOpenCodeTokens } from "./opencode.ts";
import { cleanText, isRecord } from "../util.ts";

export const QUOTA_PROVIDERS: readonly QuotaProviderId[] = ["claude", "codex", "gemini", "copilot", "opencode"];

export const PROVIDER_LABELS = {
  claude: "Claude",
  codex: "Codex",
  gemini: "Gemini",
  copilot: "Copilot",
  opencode: "OpenCode",
} as const satisfies Record<QuotaProviderId, string>;

/** A token read from an auth file, with the vendor whose usage endpoint understands it. */
export interface QuotaCredential {
  readonly id: QuotaProviderId;
  readonly vendor: QuotaProviderId;
  readonly label: string;
  readonly token: string;
  readonly accountId?: string;
  readonly expiresAt?: number;
}

interface FoundToken {
  readonly token: string;
  readonly vendor?: QuotaProviderId;
  readonly accountId?: string;
  readonly expiresAt?: number;
}

export interface AuthSource {
  /** The provider this file belongs to; the first source that yields a token wins. */
  readonly id: QuotaProviderId;
  readonly vendor: QuotaProviderId;
  readonly file: string;
  readonly extract: (raw: unknown) => FoundToken | undefined;
}

/**
 * Every place a login can be found, in the order it is trusted. `agentDir` is Pi's own directory,
 * so a Claude or Copilot login made through Pi counts without the CLI ever being installed.
 */
/** OpenCode 2 logins, in the same shape as the file sources; read before them, so the database wins (SEC-6). */
export function databaseCredentials(home: string): readonly QuotaCredential[] {
  const found: QuotaCredential[] = [];
  for (const [id, token] of readOpenCodeTokens(openCodeDbPath(home))) {
    found.push({
      id,
      vendor: id,
      label: PROVIDER_LABELS[id],
      token: token.token,
      ...(token.orgId === undefined ? {} : { accountId: token.orgId }),
      ...(token.expiresAt === undefined ? {} : { expiresAt: token.expiresAt }),
    });
  }
  return found;
}

export function authSources(home: string, agentDir: string): readonly AuthSource[] {
  const piAuth = join(agentDir, "auth.json");
  return [
    { id: "claude", vendor: "claude", file: join(home, ".claude", ".credentials.json"), extract: claudeCodeToken },
    { id: "claude", vendor: "claude", file: piAuth, extract: piToken("anthropic") },
    { id: "codex", vendor: "codex", file: join(home, ".codex", "auth.json"), extract: codexToken },
    { id: "gemini", vendor: "gemini", file: join(home, ".gemini", "oauth_creds.json"), extract: geminiToken },
    { id: "gemini", vendor: "gemini", file: piAuth, extract: piToken("google") },
    { id: "copilot", vendor: "copilot", file: join(home, ".config", "github-copilot", "hosts.json"), extract: copilotToken },
    { id: "copilot", vendor: "copilot", file: piAuth, extract: piToken("github-copilot") },
    { id: "opencode", vendor: "opencode", file: join(home, ".local", "share", "opencode", "auth.json"), extract: openCodeToken },
  ];
}

export const CLAUDE_USAGE_URL = "https://api.anthropic.com/api/oauth/usage";
export const CODEX_USAGE_URL = "https://chatgpt.com/backend-api/wham/usage";
export const COPILOT_USAGE_URL = "https://api.github.com/copilot_internal/user";
export const GEMINI_PROJECT_URL = "https://cloudcode-pa.googleapis.com/v1internal:loadCodeAssist";
export const GEMINI_QUOTA_URL = "https://cloudcode-pa.googleapis.com/v1internal:retrieveUserQuota";

export interface QuotaRequest {
  readonly url: string;
  readonly method: "GET" | "POST";
  readonly headers: Readonly<Record<string, string>>;
  readonly body?: string;
}

/** Gemini answers in two steps: the project id, then the buckets for that project. */
export function usageRequest(credential: QuotaCredential): QuotaRequest | undefined {
  switch (credential.vendor) {
    case "claude":
      return {
        url: CLAUDE_USAGE_URL,
        method: "GET",
        headers: {
          authorization: `Bearer ${credential.token}`,
          "anthropic-beta": "oauth-2025-04-20",
          accept: "application/json",
        },
      };
    case "codex":
      return {
        url: CODEX_USAGE_URL,
        method: "GET",
        headers: {
          authorization: `Bearer ${credential.token}`,
          accept: "application/json",
          ...(credential.accountId === undefined ? {} : { "chatgpt-account-id": credential.accountId }),
        },
      };
    case "opencode":
      // The Go subscription answers percentages; a login without one falls back to the console balance (D-18).
      return openCodeGoRequest(credential.token, credential.accountId);
    case "copilot":
      return {
        url: COPILOT_USAGE_URL,
        method: "GET",
        headers: {
          authorization: `token ${credential.token}`,
          accept: "application/json",
          "editor-version": "vscode/1.99.0",
          "editor-plugin-version": "copilot-chat/0.26.7",
          "user-agent": "GitHubCopilotChat/0.26.7",
        },
      };
    case "gemini":
      return {
        url: GEMINI_PROJECT_URL,
        method: "POST",
        headers: { authorization: `Bearer ${credential.token}`, "content-type": "application/json" },
        body: "{}",
      };
    default:
      return undefined;
  }
}

export function geminiQuotaRequest(credential: QuotaCredential, project: string): QuotaRequest {
  return {
    url: GEMINI_QUOTA_URL,
    method: "POST",
    headers: { authorization: `Bearer ${credential.token}`, "content-type": "application/json" },
    body: JSON.stringify({ project }),
  };
}

/** Parse the body of the vendor's usage response; undefined means the shape is not recognised. */
export function parseUsage(
  vendor: QuotaProviderId,
  raw: unknown,
): { readonly plan?: string; readonly windows: readonly QuotaWindow[] } | undefined {
  switch (vendor) {
    case "claude":
      return parseClaudeUsage(raw);
    case "codex":
      return parseCodexUsage(raw);
    case "gemini":
      return parseGeminiUsage(raw);
    case "copilot":
      return parseCopilotUsage(raw);
    default:
      return undefined;
  }
}

export function parseClaudeUsage(
  raw: unknown,
): { readonly plan?: string; readonly windows: readonly QuotaWindow[] } | undefined {
  if (!isRecord(raw)) return undefined;
  const windows = [
    percentWindow(raw.five_hour, "5h"),
    percentWindow(raw.seven_day, "7d"),
    percentWindow(raw.extra_usage, "extra"),
  ].filter(isWindow);
  if (windows.length === 0) return undefined;
  const plan = cleanName(raw.subscription_type) ?? cleanName(raw.plan);
  return plan === undefined ? { windows } : { plan, windows };
}

export function parseCodexUsage(
  raw: unknown,
): { readonly plan?: string; readonly windows: readonly QuotaWindow[] } | undefined {
  if (!isRecord(raw)) return undefined;
  const limits = isRecord(raw.rate_limit) ? raw.rate_limit : undefined;
  const review = isRecord(raw.code_review_rate_limit) ? raw.code_review_rate_limit : undefined;
  const windows = [
    percentWindow(limits?.primary_window, windowLabel(limits?.primary_window)),
    percentWindow(limits?.secondary_window, windowLabel(limits?.secondary_window)),
    percentWindow(review?.primary_window, "review"),
  ].filter(isWindow);
  if (windows.length === 0) return undefined;
  const plan = cleanName(raw.plan_type);
  return plan === undefined ? { windows } : { plan, windows };
}

export function parseGeminiUsage(
  raw: unknown,
): { readonly windows: readonly QuotaWindow[] } | undefined {
  if (!isRecord(raw) || !Array.isArray(raw.buckets)) return undefined;
  const used = new Map<string, QuotaWindow>();
  for (const bucket of raw.buckets) {
    if (!isRecord(bucket)) continue;
    const model = text(bucket.modelId);
    const remaining = number(bucket.remainingFraction);
    if (model === undefined || remaining === undefined) continue;
    const percent = clampPercent((1 - Math.min(1, Math.max(0, remaining))) * 100);
    const label = modelTier(model);
    const resetsAt = time(bucket.resetTime);
    const previous = used.get(label);
    // Two models of one tier: the tighter one is the one that decides when work stops.
    if (previous !== undefined && previous.usedPercent >= percent) continue;
    used.set(label, resetsAt === undefined ? { label, usedPercent: percent } : { label, usedPercent: percent, resetsAt });
  }
  if (used.size === 0) return undefined;
  return { windows: [...used.values()] };
}

export function parseCopilotUsage(
  raw: unknown,
): { readonly plan?: string; readonly windows: readonly QuotaWindow[] } | undefined {
  if (!isRecord(raw)) return undefined;
  const snapshots = isRecord(raw.quota_snapshots) ? raw.quota_snapshots : undefined;
  const premium = snapshots === undefined ? undefined : snapshots.premium_interactions;
  const remaining = isRecord(premium) ? number(premium.percent_remaining) : undefined;
  const resetsAt = time(raw.quota_reset_date);
  const windows: QuotaWindow[] =
    remaining === undefined
      ? []
      : [resetsAt === undefined ? { label: "premium", usedPercent: clampPercent(100 - remaining) } : { label: "premium", usedPercent: clampPercent(100 - remaining), resetsAt }];
  if (windows.length === 0) return undefined;
  const plan = cleanName(raw.copilot_plan);
  return plan === undefined ? { windows } : { plan, windows };
}

/** `cloudaicompanionProject` from loadCodeAssist, or the free-tier id when it is a string. */
export function geminiProject(raw: unknown): string | undefined {
  if (!isRecord(raw)) return undefined;
  const project = text(raw.cloudaicompanionProject);
  if (project !== undefined) return project;
  const nested = raw.cloudaicompanionProject;
  return isRecord(nested) ? text(nested.id) : undefined;
}

function claudeCodeToken(raw: unknown): FoundToken | undefined {
  if (!isRecord(raw)) return undefined;
  const oauth = isRecord(raw.claudeAiOauth) ? raw.claudeAiOauth : undefined;
  const token = oauth === undefined ? undefined : text(oauth.accessToken);
  if (token === undefined) return undefined;
  const expiresAt = number(oauth?.expiresAt);
  return expiresAt === undefined ? { token } : { token, expiresAt };
}

/** Pi keeps `{ "<provider>": { type: "oauth", access, expires } }` (SEC-3a: read for the endpoint only). */
function piToken(provider: string): (raw: unknown) => FoundToken | undefined {
  return (raw) => {
    if (!isRecord(raw) || !isRecord(raw[provider])) return undefined;
    const entry = raw[provider] as Record<string, unknown>;
    if (entry.type !== "oauth") return undefined;
    const token = text(entry.access);
    if (token === undefined) return undefined;
    const expiresAt = number(entry.expires);
    return expiresAt === undefined ? { token } : { token, expiresAt };
  };
}

function codexToken(raw: unknown): FoundToken | undefined {
  if (!isRecord(raw)) return undefined;
  const tokens = isRecord(raw.tokens) ? raw.tokens : undefined;
  const token = tokens === undefined ? undefined : text(tokens.access_token);
  if (token === undefined) return undefined;
  const accountId = tokens === undefined ? undefined : text(tokens.account_id);
  return accountId === undefined ? { token } : { token, accountId };
}

function geminiToken(raw: unknown): FoundToken | undefined {
  if (!isRecord(raw)) return undefined;
  const token = text(raw.access_token);
  if (token === undefined) return undefined;
  const expiresAt = number(raw.expiry_date);
  return expiresAt === undefined ? { token } : { token, expiresAt };
}

function copilotToken(raw: unknown): FoundToken | undefined {
  if (!isRecord(raw)) return undefined;
  for (const host of Object.values(raw)) {
    if (!isRecord(host)) continue;
    const token = text(host.oauth_token);
    if (token !== undefined) return { token };
  }
  return undefined;
}

const OPEN_CODE_VENDORS: Readonly<Record<string, QuotaProviderId>> = {
  anthropic: "claude",
  openai: "codex",
  google: "gemini",
  "github-copilot": "copilot",
};

/** OpenCode stores one entry per provider; the first OAuth entry decides the row (SEC-3a). */
function openCodeToken(raw: unknown): FoundToken | undefined {
  if (!isRecord(raw)) return undefined;
  for (const [provider, entry] of Object.entries(raw)) {
    const vendor = OPEN_CODE_VENDORS[provider];
    if (vendor === undefined || !isRecord(entry) || entry.type !== "oauth") continue;
    const token = text(entry.access);
    if (token === undefined) continue;
    const expiresAt = number(entry.expires);
    return expiresAt === undefined ? { token, vendor } : { token, vendor, expiresAt };
  }
  return undefined;
}

function percentWindow(raw: unknown, label: string | undefined): QuotaWindow | undefined {
  if (label === undefined || !isRecord(raw)) return undefined;
  const used = number(raw.utilization) ?? number(raw.used_percent);
  if (used !== undefined) {
    const resetsAt = time(raw.resets_at) ?? time(raw.reset_at) ?? time(raw.reset_time);
    return resetsAt === undefined ? { label, usedPercent: clampPercent(used) } : { label, usedPercent: clampPercent(used), resetsAt };
  }
  const spent = number(raw.used_credits);
  const limit = number(raw.monthly_limit);
  if (spent === undefined || limit === undefined || limit <= 0) return undefined;
  const resetsAt = time(raw.resets_at);
  const usedPercent = clampPercent((spent / limit) * 100);
  return resetsAt === undefined ? { label, usedPercent } : { label, usedPercent, resetsAt };
}

function isWindow(window: QuotaWindow | undefined): window is QuotaWindow {
  return window !== undefined;
}

/** `limit_window_seconds` says how long a rate-limit window is; 5h and 7d are the ones that matter. */
function windowLabel(raw: unknown): string | undefined {
  if (!isRecord(raw)) return undefined;
  const seconds = number(raw.limit_window_seconds);
  if (seconds === undefined || seconds <= 0) return undefined;
  if (seconds >= 86_400) return `${Math.round(seconds / 86_400)}d`;
  if (seconds >= 3_600) return `${Math.round(seconds / 3_600)}h`;
  return `${Math.max(1, Math.round(seconds / 60))}m`;
}

function modelTier(modelId: string): string {
  const lower = modelId.toLowerCase();
  if (lower.includes("flash")) return "flash";
  if (lower.includes("pro")) return "pro";
  return "models";
}

function clampPercent(value: number): number {
  return Math.min(100, Math.max(0, Math.round(value)));
}

function number(value: unknown): number | undefined {
  if (typeof value === "number" && Number.isFinite(value)) return value;
  if (typeof value === "string" && /^\d+(\.\d+)?$/.test(value.trim())) return Number(value.trim());
  return undefined;
}

function text(value: unknown): string | undefined {
  if (typeof value !== "string") return undefined;
  const flat = cleanText(value, 120);
  return flat === "" ? undefined : flat;
}

/** Plan names are external text: one line, no terminal sequences, short enough for a row (SEC-2). */
function cleanName(value: unknown): string | undefined {
  const flat = text(value);
  return flat === undefined ? undefined : cleanText(flat, 12);
}

function time(value: unknown): number | undefined {
  if (typeof value === "number" && Number.isFinite(value) && value > 0) {
    // Seconds and milliseconds both appear; anything below 1e11 cannot be a millisecond stamp.
    return value < 1e11 ? Math.round(value * 1_000) : Math.round(value);
  }
  if (typeof value !== "string" || value.trim() === "") return undefined;
  const trimmed = value.trim();
  const parsed = /^\d{4}-\d{2}-\d{2}$/.test(trimmed) ? Date.parse(`${trimmed}T00:00:00Z`) : Date.parse(trimmed);
  return Number.isFinite(parsed) ? parsed : undefined;
}
