/**
 * OpenCode 2 keeps its logins in SQLite, not in `auth.json` (SEC-6, D-18): this reads one table,
 * read-only, and hands back the same `FoundToken` shape the file sources produce.
 *
 * Nothing here writes, checkpoints, or refreshes: a token is only ever used for one request.
 */

import { homedir } from "node:os";
import { isAbsolute, join } from "node:path";

import type { QuotaProviderId, QuotaWindow } from "../state/snapshot.ts";

/** `integration_id` → the row that login belongs to; OpenCode's own login pays the console balance. */
const OPEN_CODE_INTEGRATIONS: Readonly<Record<string, QuotaProviderId>> = {
  anthropic: "claude",
  openai: "codex",
  google: "gemini",
  "github-copilot": "copilot",
  opencode: "opencode",
};

export interface OpenCodeToken {
  readonly id: QuotaProviderId;
  readonly token: string;
  readonly orgId?: string;
  /** Epoch ms of the access token, when OpenCode stored one. */
  readonly expiresAt?: number;
}

/** `OPENCODE_DB` (absolute, or relative to the data dir), else `<data dir>/opencode.db`. */
export function openCodeDbPath(home = homedir(), env: NodeJS.ProcessEnv = process.env): string {
  const override = env.OPENCODE_DB?.trim();
  if (override === ":memory:") return override;
  const dataHome = env.XDG_DATA_HOME === undefined || env.XDG_DATA_HOME === "" ? join(home, ".local", "share") : env.XDG_DATA_HOME;
  const dataDir = join(dataHome, "opencode");
  if (override === undefined || override === "") return join(dataDir, "opencode.db");
  return isAbsolute(override) ? override : join(dataDir, override);
}

interface Row {
  readonly integration_id: string;
  readonly label: string;
  readonly value: string;
}

/**
 * One query, one connection, closed before returning. `process.getBuiltinModule` keeps this module
 * loadable on a Node without `node:sqlite` (it simply finds no login), and a database that is absent,
 * locked or malformed is "no login" too rather than an error row (ERR-1).
 */
export function readOpenCodeTokens(dbPath = openCodeDbPath()): ReadonlyMap<QuotaProviderId, OpenCodeToken> {
  const found = new Map<QuotaProviderId, OpenCodeToken>();
  const sqlite = process.getBuiltinModule?.("node:sqlite") as typeof import("node:sqlite") | undefined;
  if (sqlite === undefined) return found;

  let db: InstanceType<typeof sqlite.DatabaseSync> | undefined;
  try {
    db = new sqlite.DatabaseSync(dbPath, { readOnly: true });
    const rows = db
      .prepare("SELECT integration_id, label, value FROM credential WHERE integration_id IS NOT NULL ORDER BY active DESC, time_updated DESC")
      .all() as unknown as Row[];
    for (const row of rows) {
      const token = tokenFrom(row);
      if (token === undefined) continue;
      // Ordering already puts the active login first; the first usable row per row-id wins.
      if (found.has(token.id)) continue;
      found.set(token.id, token);
    }
  } catch {
    return new Map();
  } finally {
    try {
      db?.close();
    } catch {
      // Closing a read-only handle that never opened fails silently; the read result stands.
    }
  }
  return found;
}

/** The stored `value` is JSON: `{ type, access, expires, metadata: { orgID } }`. */
function tokenFrom(row: Row): OpenCodeToken | undefined {
  const id = OPEN_CODE_INTEGRATIONS[row.integration_id];
  if (id === undefined) return undefined;
  let parsed: unknown;
  try {
    parsed = JSON.parse(row.value) as unknown;
  } catch {
    return undefined;
  }
  if (typeof parsed !== "object" || parsed === null) return undefined;
  const entry = parsed as Record<string, unknown>;
  const token = typeof entry.access === "string" ? entry.access.trim() : "";
  if (token === "") return undefined;
  const expires = entry.expires;
  const metadata = typeof entry.metadata === "object" && entry.metadata !== null ? (entry.metadata as Record<string, unknown>) : undefined;
  const orgId = metadata === undefined ? undefined : metadata.orgID;
  return {
    id,
    token,
    ...(typeof orgId === "string" && orgId !== "" ? { orgId } : {}),
    ...(typeof expires === "number" && Number.isFinite(expires) ? { expiresAt: expires } : {}),
  };
}

/** The OpenCode console, where a paid login reports what is left. */
export const OPENCODE_BALANCE_URL = "https://opencode.ai/console/api/billing/status";

/** Micro-cents: the console reports integers at 1e8 per dollar (D-18). */
const UNITS_PER_DOLLAR = 100_000_000;

/**
 * What is actually spendable, in dollars: `availableMicroCents` when the console sends it, else the
 * raw balance. Amounts arrive as strings ("0"), so both shapes are accepted; undefined means the
 * body is not a balance at all.
 */
export function parseOpenCodeBalance(raw: unknown): { readonly amount: number; readonly currency: string } | undefined {
  if (typeof raw !== "object" || raw === null) return undefined;
  const body = raw as Record<string, unknown>;
  const value = microCents(body.availableMicroCents) ?? microCents(body.balanceMicroCents);
  if (value === undefined) return undefined;
  return { amount: Math.max(0, value) / UNITS_PER_DOLLAR, currency: "USD" };
}

/** Micro-cents as a number: the console sends integers in strings, sometimes as a number. */
function microCents(value: unknown): number | undefined {
  if (typeof value === "number") return Number.isFinite(value) ? value : undefined;
  if (typeof value !== "string") return undefined;
  const trimmed = value.trim();
  return /^-?\d+$/.test(trimmed) ? Number(trimmed) : undefined;
}

/** The Go plan's own allowance: a rolling five hours, a week and the month (D-18). */
export const OPENCODE_GO_USAGE_URL = "https://opencode.ai/zen/go/v1/usage";

/** A request this module can build without importing the provider registry. */
export interface OpenCodeRequest {
  readonly url: string;
  readonly method: "GET";
  readonly headers: Readonly<Record<string, string>>;
}

/** The Go usage read: the console names the workspace in `x-opencode-org-id`. */
export function openCodeGoRequest(token: string, orgId?: string): OpenCodeRequest {
  return {
    url: OPENCODE_GO_USAGE_URL,
    method: "GET",
    headers: {
      authorization: `Bearer ${token}`,
      accept: "application/json",
      ...(orgId === undefined ? {} : { "x-opencode-org-id": orgId }),
    },
  };
}

/** The console balance read, the shape of a paid login without a Go subscription (D-18). */
export function openCodeBalanceRequest(token: string, orgId?: string): OpenCodeRequest {
  return {
    url: OPENCODE_BALANCE_URL,
    method: "GET",
    headers: {
      authorization: `Bearer ${token}`,
      accept: "application/json",
      ...(orgId === undefined ? {} : { "x-org-id": orgId }),
    },
  };
}

/** Window order and names: `rolling` is Go's five hours, `weekly` the Monday reset, `monthly` the period. */
const GO_WINDOWS: readonly (readonly [string, string])[] = [
  ["rolling", "5h"],
  ["weekly", "7d"],
  ["monthly", "30d"],
];

/**
 * The Go allowance as windows: `{ usage: { rolling: { percent, status, resetsAt }, … } }`. A window
 * that is absent or unreadable is left out; `undefined` means the body carries no `usage` at all.
 */
export function parseOpenCodeGoUsage(raw: unknown): QuotaWindow[] | undefined {
  if (typeof raw !== "object" || raw === null) return undefined;
  const usage = (raw as Record<string, unknown>).usage;
  if (typeof usage !== "object" || usage === null) return undefined;
  const windows: QuotaWindow[] = [];
  for (const [key, label] of GO_WINDOWS) {
    const window = (usage as Record<string, unknown>)[key];
    if (typeof window !== "object" || window === null) continue;
    const percent = percentOf((window as Record<string, unknown>).percent);
    if (percent === undefined) continue;
    const resetsAt = epochMs((window as Record<string, unknown>).resetsAt);
    windows.push({ label, usedPercent: percent, ...(resetsAt === undefined ? {} : { resetsAt }) });
  }
  // No readable percent at all is not a Go answer: the monitor then tries the console balance.
  return windows.length === 0 ? undefined : windows;
}

/** 0-100 as sent (a number), clamped; a numeric string is accepted too. */
function percentOf(value: unknown): number | undefined {
  const number = typeof value === "number" ? value : typeof value === "string" ? Number(value.trim()) : Number.NaN;
  if (!Number.isFinite(number)) return undefined;
  return Math.min(100, Math.max(0, number));
}

/** Epoch ms from an ISO timestamp or an epoch number. */
function epochMs(value: unknown): number | undefined {
  if (typeof value === "number") return Number.isFinite(value) ? value : undefined;
  if (typeof value !== "string") return undefined;
  const parsed = Date.parse(value);
  return Number.isNaN(parsed) ? undefined : parsed;
}
