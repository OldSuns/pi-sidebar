import { existsSync } from "node:fs";
import { posix, win32 } from "node:path";
import type { QuotaWindow } from "../state/quota.ts";
import { isRecord } from "../util.ts";
import type { CredentialRuntime, QuotaCredential } from "./credentials.ts";

type OpenCodeRuntime = Pick<CredentialRuntime, "home" | "env" | "platform">;

export function openCodeDataDir(runtime: OpenCodeRuntime): string {
  const path = runtime.platform === "win32" ? win32 : posix;
  return path.join(runtime.env.XDG_DATA_HOME?.trim() || path.join(runtime.home, ".local", "share"), "opencode");
}

export function openCodeDbPath(runtime: OpenCodeRuntime): string {
  const path = runtime.platform === "win32" ? win32 : posix;
  const override = runtime.env.OPENCODE_DB?.trim();
  if (override === ":memory:") return override;
  const dataDir = openCodeDataDir(runtime);
  return override ? path.resolve(dataDir, override) : path.join(dataDir, "opencode.db");
}

export function openCodeLegacyAuthPath(runtime: OpenCodeRuntime): string {
  return (runtime.platform === "win32" ? win32 : posix).join(openCodeDataDir(runtime), "auth.json");
}

export type OpenCodeCredentialResult =
  | { readonly kind: "ok"; readonly credential: QuotaCredential }
  | { readonly kind: "missing" | "unsupported" | "error" };

/** Newest active login per integration, Go first; never read inactive accounts (SEC-6). */
export function readOpenCodeCredentials(runtime: OpenCodeRuntime): readonly OpenCodeCredentialResult[] {
  let db: InstanceType<typeof import("node:sqlite").DatabaseSync> | undefined;
  try {
    const sqlite = process.getBuiltinModule?.("node:sqlite") as typeof import("node:sqlite") | undefined;
    if (!sqlite) return [{ kind: "missing" }];
    const file = openCodeDbPath(runtime);
    if (file !== ":memory:" && !existsSync(file)) return [{ kind: "missing" }];
    db = new sqlite.DatabaseSync(file, { readOnly: true });
    db.exec("PRAGMA query_only = ON; PRAGMA busy_timeout = 0;");
    // Select IDs before projecting credential values so older rows' payloads are never evaluated (SEC-6).
    const rows = db.prepare(`
      SELECT integration_id, value FROM credential
      WHERE integration_id IN ('opencode-go', 'opencode') AND active = 1
        AND id IN (
          SELECT id FROM (
            SELECT id FROM credential WHERE integration_id = 'opencode-go' AND active = 1
            ORDER BY time_updated DESC, id DESC LIMIT 1
          )
          UNION ALL
          SELECT id FROM (
            SELECT id FROM credential WHERE integration_id = 'opencode' AND active = 1
            ORDER BY time_updated DESC, id DESC LIMIT 1
          )
        )
      ORDER BY CASE integration_id WHEN 'opencode-go' THEN 0 ELSE 1 END
    `).all();
    const results: OpenCodeCredentialResult[] = [];
    for (const row of rows) {
      try {
        results.push(typeof row.value === "string" ? extractOpenCodeCredential(JSON.parse(row.value)) : { kind: "error" });
      } catch {
        results.push({ kind: "error" });
      }
    }
    return results.length ? results : [{ kind: "missing" }];
  } catch {
    return [{ kind: "error" }];
  } finally {
    try {
      db?.close();
    } catch {
      // No database error or path may escape the credential boundary (SEC-3a).
    }
  }
}

/** Tokens remain opaque; metadata selects only the two known Console origins (SEC-6). */
export function extractOpenCodeCredential(raw: unknown): OpenCodeCredentialResult {
  if (!isRecord(raw)) return { kind: "error" };
  if (raw.type === "external") return { kind: "missing" };
  const oauth = raw.type === "oauth";
  if (!oauth && raw.type !== "api" && raw.type !== "key" && raw.type !== "api_key") return { kind: "unsupported" };
  const token = oauth ? raw.access : raw.key;
  if (typeof token !== "string" || token.length === 0 || /[\r\n\0]/.test(token)) return { kind: "error" };
  if (!oauth && token.trimStart().startsWith("!")) return { kind: "unsupported" };
  if (oauth && (typeof raw.expires !== "number" || !Number.isFinite(raw.expires) || raw.expires < 0)) return { kind: "error" };
  const metadata = raw.metadata;
  if (metadata !== undefined && !isRecord(metadata)) return { kind: "error" };
  if (metadata?.server !== undefined) {
    try {
      if (typeof metadata.server !== "string") return { kind: "unsupported" };
      const server = new URL(metadata.server);
      if (server.username || server.password || !["https://opencode.ai", "https://console.opencode.ai"].includes(server.origin)) {
        return { kind: "unsupported" };
      }
    } catch {
      return { kind: "unsupported" };
    }
  }
  const orgId = metadata?.orgID;
  if (orgId !== undefined && (typeof orgId !== "string" || orgId.length === 0 || /[\r\n\0]/.test(orgId))) return { kind: "error" };
  return {
    kind: "ok",
    credential: {
      id: "opencode", token,
      ...(oauth && (raw.expires as number) > 0 ? { expiresAt: raw.expires as number } : {}),
      ...(typeof orgId === "string" ? { orgId } : {}),
    },
  };
}

export function extractOpenCodeLegacyCredentials(raw: unknown): readonly OpenCodeCredentialResult[] {
  if (!isRecord(raw)) return [{ kind: "error" }];
  return ["opencode-go", "opencode"].flatMap((id) => raw[id] === undefined ? [] : [extractOpenCodeCredential(raw[id])]);
}

export const OPENCODE_GO_USAGE_URL = "https://opencode.ai/zen/go/v1/usage";

export function openCodeUsageRequest(credential: QuotaCredential): { url: string; headers: Record<string, string> } {
  return {
    url: OPENCODE_GO_USAGE_URL,
    headers: {
      Authorization: `Bearer ${credential.token}`,
      Accept: "application/json",
      ...(credential.orgId === undefined ? {} : { "x-opencode-org-id": credential.orgId }),
    },
  };
}

export function parseOpenCodeUsage(raw: unknown): readonly QuotaWindow[] | undefined {
  if (!isRecord(raw) || !isRecord(raw.usage)) return undefined;
  const windows: QuotaWindow[] = [];
  for (const [key, id] of [["rolling", "5h"], ["weekly", "7d"], ["monthly", "30d"]]) {
    const window = raw.usage[key];
    if (!isRecord(window)) continue;
    const percent = window.status === "rate-limited" ? 100 : window.percent;
    if (typeof percent !== "number" || !Number.isFinite(percent)) continue;
    const resetsAt = quotaEpoch(window.resetsAt);
    windows.push({ id, label: id, usedPercent: Math.round(Math.min(100, Math.max(0, percent))), ...(resetsAt === undefined ? {} : { resetsAt }) });
  }
  return windows.length ? windows : undefined;
}

/** Vendor timestamps may be ISO strings, epoch seconds or epoch milliseconds. */
export function quotaEpoch(value: unknown): number | undefined {
  if (typeof value === "number") return Number.isFinite(value) && value > 0 ? (value < 1e11 ? value * 1000 : value) : undefined;
  if (typeof value !== "string" || !value.trim()) return undefined;
  const epoch = Date.parse(value);
  return Number.isFinite(epoch) ? epoch : undefined;
}
