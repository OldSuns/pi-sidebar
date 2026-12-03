import { readFileSync } from "node:fs";
import { posix, win32 } from "node:path";
import type { QuotaProviderId } from "../state/quota.ts";
import { isRecord } from "../util.ts";
import {
  extractOpenCodeCredential, extractOpenCodeLegacyCredentials, openCodeLegacyAuthPath,
  readOpenCodeCredentials, type OpenCodeCredentialResult,
} from "./opencode.ts";

export interface CredentialRuntime {
  readonly home: string;
  readonly agentDir: string;
  readonly env: Readonly<Record<string, string | undefined>>;
  readonly platform: NodeJS.Platform;
}

/** Private request data; never merge this object into a snapshot (SEC-3a). */
export interface QuotaCredential {
  readonly id: QuotaProviderId;
  readonly token: string;
  readonly expiresAt?: number;
  readonly accountId?: string;
  readonly projectId?: string;
  readonly orgId?: string;
}

export interface ResolvedCredentials {
  readonly candidates: readonly QuotaCredential[];
  readonly sawExpired: boolean;
  readonly sawUnsupported: boolean;
  readonly sawReadError: boolean;
}

/** Validate transport safety without altering the opaque credential (SEC-3a). */
export function rawSecret(value: unknown): string | undefined {
  return typeof value === "string" && value.length > 0 && !/[\r\n\0]/.test(value) ? value : undefined;
}

const paths = (runtime: CredentialRuntime) => runtime.platform === "win32" ? win32 : posix;

export function claudeCredentialsPath(runtime: CredentialRuntime): string {
  const path = paths(runtime);
  return path.join(runtime.env.CLAUDE_CONFIG_DIR?.trim() || path.join(runtime.home, ".claude"), ".credentials.json");
}

export function codexAuthPath(runtime: CredentialRuntime): string {
  const path = paths(runtime);
  return path.join(runtime.env.CODEX_HOME?.trim() || path.join(runtime.home, ".codex"), "auth.json");
}

export function geminiCredentialsPath(runtime: CredentialRuntime): string {
  return paths(runtime).join(runtime.env.GEMINI_CLI_HOME?.trim() || runtime.home, ".gemini", "oauth_creds.json");
}

export function copilotConfigPaths(runtime: CredentialRuntime): readonly string[] {
  const path = paths(runtime);
  const base = runtime.env.XDG_CONFIG_HOME?.trim() || (runtime.platform === "win32"
    ? runtime.env.LOCALAPPDATA?.trim() || path.join(runtime.home, "AppData", "Local")
    : path.join(runtime.home, ".config"));
  return ["hosts.json", "apps.json"].map((file) => path.join(base, "github-copilot", file));
}

export function credentialExpired(credential: QuotaCredential, now: number): boolean {
  return credential.expiresAt !== undefined && credential.expiresAt > 0 && credential.expiresAt <= now;
}

/** Only the requested provider's explicit sources are consulted; no ambient home or environment. */
export function resolveProviderCredentials(provider: QuotaProviderId, runtime: CredentialRuntime, now: number): ResolvedCredentials {
  const candidates: QuotaCredential[] = [];
  let sawExpired = false;
  let sawUnsupported = false;
  let sawReadError = false;
  const add = (credential: QuotaCredential): void => {
    if (credentialExpired(credential, now)) {
      sawExpired = true;
      return;
    }
    if (!candidates.some((other) => other.token === credential.token && other.accountId === credential.accountId &&
      other.projectId === credential.projectId && other.orgId === credential.orgId)) candidates.push(credential);
  };
  const read = (file: string): Record<string, unknown> | undefined => {
    try {
      const raw: unknown = JSON.parse(readFileSync(file, "utf8"));
      if (isRecord(raw)) return raw;
      sawReadError = true;
    } catch (error) {
      if ((error as NodeJS.ErrnoException)?.code !== "ENOENT") sawReadError = true;
    }
    return undefined;
  };
  const token = (value: unknown, expires: unknown, extra: { accountId?: string; projectId?: string } = {}): void => {
    const secret = rawSecret(value);
    if (secret === undefined || (expires !== undefined && (typeof expires !== "number" || !Number.isFinite(expires) || expires < 0))) {
      sawReadError = true;
      return;
    }
    add({ id: provider, token: secret, ...(typeof expires === "number" && expires > 0 ? { expiresAt: expires } : {}), ...extra });
  };
  const openCode = (result: OpenCodeCredentialResult): void => {
    if (result.kind === "ok") add(result.credential);
    else if (result.kind === "unsupported") sawUnsupported = true;
    else if (result.kind === "error") sawReadError = true;
  };
  const pi = read(paths(runtime).join(runtime.agentDir, "auth.json"));
  const piId = { claude: "anthropic", codex: "openai-codex", gemini: "google-gemini-cli", copilot: "github-copilot", opencode: "opencode-go" }[provider];
  for (const id of provider === "opencode" ? ["opencode-go", "opencode"] : [piId]) {
    const entry = pi?.[id];
    if (entry === undefined) continue;
    if (!isRecord(entry)) { sawReadError = true; continue; }
    if (provider === "opencode") {
      if (entry.type !== "oauth" && entry.type !== "api_key") continue;
      if (entry.type === "api_key" && typeof entry.key === "string" && entry.key.trimStart().startsWith("!")) {
        sawUnsupported = true;
        continue;
      }
      openCode(extractOpenCodeCredential(entry));
    } else if (entry.type === "oauth") {
      if (provider === "copilot") {
        if (!publicGitHubHost(entry.enterpriseUrl)) { sawUnsupported = true; continue; }
        token(entry.refresh, undefined);
      } else {
        token(entry.access, entry.expires, {
          ...(provider === "codex" && rawSecret(entry.accountId) ? { accountId: rawSecret(entry.accountId) } : {}),
          ...(provider === "gemini" && rawSecret(entry.projectId) ? { projectId: rawSecret(entry.projectId) } : {}),
        });
      }
    }
  }
  switch (provider) {
    case "claude": {
      const raw = read(claudeCredentialsPath(runtime));
      if (raw?.claudeAiOauth !== undefined) {
        if (isRecord(raw.claudeAiOauth)) token(raw.claudeAiOauth.accessToken, raw.claudeAiOauth.expiresAt);
        else sawReadError = true;
      }
      break;
    }
    case "codex": {
      const raw = read(codexAuthPath(runtime));
      if (raw?.tokens !== undefined && raw.tokens !== null) {
        if (isRecord(raw.tokens)) token(raw.tokens.access_token, undefined, { accountId: rawSecret(raw.tokens.account_id) });
        else sawReadError = true;
      }
      break;
    }
    case "gemini": {
      const raw = read(geminiCredentialsPath(runtime));
      if (raw) token(raw.access_token, raw.expiry_date, {
        projectId: rawSecret(runtime.env.GOOGLE_CLOUD_PROJECT) ?? rawSecret(runtime.env.GOOGLE_CLOUD_PROJECT_ID),
      });
      break;
    }
    case "copilot": {
      for (const file of copilotConfigPaths(runtime)) {
        const raw = read(file);
        if (!raw) continue;
        for (const [host, entry] of Object.entries(raw)) {
          if (!isRecord(entry) || entry.oauth_token === undefined) continue;
          if (host !== "github.com" && !host.startsWith("github.com:")) { sawUnsupported = true; continue; }
          token(entry.oauth_token, undefined);
        }
      }
      break;
    }
    case "opencode": {
      if (runtime.env.OPENCODE_API_KEY !== undefined) token(runtime.env.OPENCODE_API_KEY, undefined);
      for (const result of readOpenCodeCredentials(runtime)) openCode(result);
      const raw = read(openCodeLegacyAuthPath(runtime));
      if (raw) for (const result of extractOpenCodeLegacyCredentials(raw)) openCode(result);
      break;
    }
  }
  return { candidates, sawExpired, sawUnsupported, sawReadError };
}

function publicGitHubHost(value: unknown): boolean {
  if (value === undefined || value === "") return true;
  if (typeof value !== "string") return false;
  try {
    const url = new URL(value.includes("://") ? value : `https://${value}`);
    return url.protocol === "https:" && url.hostname.toLowerCase() === "github.com" && !url.port && !url.username && !url.password;
  } catch {
    return false;
  }
}
