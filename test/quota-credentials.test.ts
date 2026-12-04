import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { test } from "node:test";
import {
  claudeCredentialsPath, codexAuthPath, copilotConfigPaths, geminiCredentialsPath,
  rawSecret, resolveProviderCredentials, type CredentialRuntime,
} from "../src/quota/credentials.ts";
import { openCodeLegacyAuthPath } from "../src/quota/opencode.ts";
import { QUOTA_PROVIDERS } from "../src/state/quota.ts";

const NOW = 1_800_000_000_000;
const LONG_TOKEN = `eyJhbGciOiJSUzI1NiJ9.${"a".repeat(240)}.signature`;
const write = (file: string, value: unknown): void => {
  mkdirSync(dirname(file), { recursive: true });
  writeFileSync(file, JSON.stringify(value), "utf8");
};

function fixture(t: { after(fn: () => void): void }): CredentialRuntime {
  const home = mkdtempSync(join(tmpdir(), "pi-sidebar-credentials-"));
  t.after(() => rmSync(home, { recursive: true, force: true }));
  return { home, agentDir: join(home, "agent"), env: {}, platform: process.platform };
}

test("quota secrets stay verbatim; invalid header delimiters are rejected", () => {
  for (const token of [LONG_TOKEN, "  opaque token  ", "!not-executed"]) assert.equal(rawSecret(token), token);
  for (const token of [undefined, null, "", 1, {}, "bad\nheader", "bad\rheader", "bad\0header"]) assert.equal(rawSecret(token), undefined);
});

test("quota paths use explicit POSIX and Windows homes and overrides on every OS", () => {
  const linux: CredentialRuntime = { home: "/isolated", agentDir: "/agent", env: {}, platform: "linux" };
  const windows: CredentialRuntime = { home: "C:\\isolated", agentDir: "C:\\agent", env: {}, platform: "win32" };
  for (const runtime of [linux, { ...linux, platform: "darwin" as const }]) {
    assert.equal(claudeCredentialsPath(runtime), "/isolated/.claude/.credentials.json");
    assert.equal(codexAuthPath(runtime), "/isolated/.codex/auth.json");
    assert.equal(geminiCredentialsPath(runtime), "/isolated/.gemini/oauth_creds.json");
    assert.deepEqual(copilotConfigPaths(runtime), ["/isolated/.config/github-copilot/hosts.json", "/isolated/.config/github-copilot/apps.json"]);
  }
  assert.equal(claudeCredentialsPath(windows), "C:\\isolated\\.claude\\.credentials.json");
  assert.equal(codexAuthPath(windows), "C:\\isolated\\.codex\\auth.json");
  assert.equal(geminiCredentialsPath(windows), "C:\\isolated\\.gemini\\oauth_creds.json");
  assert.deepEqual(copilotConfigPaths(windows), ["C:\\isolated\\AppData\\Local\\github-copilot\\hosts.json", "C:\\isolated\\AppData\\Local\\github-copilot\\apps.json"]);
  const posixOverride = { ...linux, env: { CLAUDE_CONFIG_DIR: " /cc ", CODEX_HOME: "/cx", GEMINI_CLI_HOME: "/gg", XDG_CONFIG_HOME: "/cfg", LOCALAPPDATA: "/ignored" } };
  assert.equal(claudeCredentialsPath(posixOverride), "/cc/.credentials.json");
  assert.equal(codexAuthPath(posixOverride), "/cx/auth.json");
  assert.equal(geminiCredentialsPath(posixOverride), "/gg/.gemini/oauth_creds.json");
  assert.equal(copilotConfigPaths(posixOverride)[0], "/cfg/github-copilot/hosts.json");
  const winOverride = { ...windows, env: { CLAUDE_CONFIG_DIR: "D:\\cc", CODEX_HOME: "D:\\cx", GEMINI_CLI_HOME: "D:\\gg", LOCALAPPDATA: "D:\\local" } };
  assert.equal(claudeCredentialsPath(winOverride), "D:\\cc\\.credentials.json");
  assert.equal(codexAuthPath(winOverride), "D:\\cx\\auth.json");
  assert.equal(geminiCredentialsPath(winOverride), "D:\\gg\\.gemini\\oauth_creds.json");
  assert.equal(copilotConfigPaths(winOverride)[0], "D:\\local\\github-copilot\\hosts.json");
  assert.equal(copilotConfigPaths({ ...winOverride, env: { ...winOverride.env, XDG_CONFIG_HOME: "D:\\xdg" } })[0], "D:\\xdg\\github-copilot\\hosts.json");
});

test("quota discovery with an explicit empty runtime finds nothing for every provider", (t) => {
  const runtime = fixture(t);
  for (const id of QUOTA_PROVIDERS) assert.deepEqual(resolveProviderCredentials(id, runtime, NOW), {
    candidates: [], sawExpired: false, sawUnsupported: false, sawReadError: false,
  });
});

test("Pi uses the correct provider fields; Copilot ignores the expired proxy token", (t) => {
  const runtime = fixture(t);
  write(join(runtime.agentDir, "auth.json"), {
    anthropic: { type: "oauth", access: LONG_TOKEN, expires: NOW + 1 },
    "openai-codex": { type: "oauth", access: LONG_TOKEN, expires: NOW + 2, accountId: "account" },
    "google-gemini-cli": { type: "oauth", access: LONG_TOKEN, expires: NOW + 3, projectId: "project" },
    google: { type: "oauth", access: "wrong-google", expires: NOW + 3 },
    "github-copilot": { type: "oauth", refresh: LONG_TOKEN, access: "wrong-proxy", expires: NOW - 1, enterpriseUrl: "https://github.com" },
  });
  for (const id of ["claude", "codex", "gemini", "copilot"] as const) {
    const result = resolveProviderCredentials(id, runtime, NOW);
    assert.equal(result.candidates.length, 1);
    assert.equal(result.candidates[0].token, LONG_TOKEN);
    assert.equal(result.sawExpired, false);
  }
  assert.equal(resolveProviderCredentials("codex", runtime, NOW).candidates[0].accountId, "account");
  assert.equal(resolveProviderCredentials("gemini", runtime, NOW).candidates[0].projectId, "project");
  assert.equal(resolveProviderCredentials("copilot", runtime, NOW).candidates[0].expiresAt, undefined);
});

test("expired Pi credentials fall through to native credentials; all-expired and broken sources remain distinct", (t) => {
  const runtime = fixture(t);
  write(join(runtime.agentDir, "auth.json"), { anthropic: { type: "oauth", access: "expired", expires: NOW } });
  write(claudeCredentialsPath(runtime), { claudeAiOauth: { accessToken: LONG_TOKEN, expiresAt: NOW + 1000 } });
  const result = resolveProviderCredentials("claude", runtime, NOW);
  assert.equal(result.sawExpired, true);
  assert.deepEqual(result.candidates.map((item) => item.token), [LONG_TOKEN]);
  write(claudeCredentialsPath(runtime), { claudeAiOauth: { accessToken: LONG_TOKEN, expiresAt: NOW - 1 } });
  assert.deepEqual(resolveProviderCredentials("claude", runtime, NOW), { candidates: [], sawExpired: true, sawUnsupported: false, sawReadError: false });
  writeFileSync(join(runtime.agentDir, "auth.json"), "{ invalid", "utf8");
  write(claudeCredentialsPath(runtime), { claudeAiOauth: { accessToken: LONG_TOKEN, expiresAt: NOW + 1000 } });
  assert.equal(resolveProviderCredentials("claude", runtime, NOW).sawReadError, true);
  assert.equal(resolveProviderCredentials("claude", runtime, NOW).candidates[0].token, LONG_TOKEN);
});

test("native Codex and Gemini preserve opaque access tokens and their own metadata", (t) => {
  const initial = fixture(t);
  const runtime = { ...initial, env: { GOOGLE_CLOUD_PROJECT_ID: "fallback-project" } };
  write(codexAuthPath(runtime), { tokens: { access_token: LONG_TOKEN, account_id: "native-account" }, last_refresh: "1900-01-01", OPENAI_API_KEY: "ignored" });
  write(geminiCredentialsPath(runtime), { access_token: LONG_TOKEN, expiry_date: NOW + 1000 });
  assert.deepEqual(resolveProviderCredentials("codex", runtime, NOW).candidates, [{ id: "codex", token: LONG_TOKEN, accountId: "native-account" }]);
  assert.equal(resolveProviderCredentials("gemini", runtime, NOW).candidates[0].projectId, "fallback-project");
  assert.equal(resolveProviderCredentials("gemini", { ...runtime, env: { ...runtime.env, GOOGLE_CLOUD_PROJECT: "preferred-project" } }, NOW).candidates[0].projectId, "preferred-project");
  write(codexAuthPath(runtime), { OPENAI_API_KEY: "ignored" });
  assert.equal(resolveProviderCredentials("codex", runtime, NOW).candidates.length, 0);
});

test("Copilot accepts only github.com editor keys and reports unsupported Enterprise sources", (t) => {
  const runtime = fixture(t);
  write(join(runtime.agentDir, "auth.json"), { "github-copilot": { type: "oauth", refresh: "enterprise-secret", enterpriseUrl: "enterprise.example" } });
  const [hosts, apps] = copilotConfigPaths(runtime);
  write(hosts, {
    "github.com.evil": { oauth_token: "wrong-host" },
    "github.com": { oauth_token: "hosts-token" },
    "enterprise.example": { oauth_token: "enterprise-token" },
  });
  write(apps, { "github.com:app-id": { oauth_token: LONG_TOKEN } });
  const result = resolveProviderCredentials("copilot", runtime, NOW);
  assert.equal(result.sawUnsupported, true);
  assert.deepEqual(result.candidates.map((item) => item.token), ["hosts-token", LONG_TOKEN]);
  write(hosts, { "enterprise.example": { oauth_token: "only-enterprise" } });
  write(apps, {});
  assert.deepEqual(resolveProviderCredentials("copilot", runtime, NOW), { candidates: [], sawExpired: false, sawUnsupported: true, sawReadError: false });
});

test("OpenCode priority is Pi aliases, environment, then legacy; command keys are rejected", (t) => {
  const runtime = { ...fixture(t), env: { OPENCODE_API_KEY: "env-token" } };
  write(join(runtime.agentDir, "auth.json"), {
    "opencode-go": { type: "api_key", key: LONG_TOKEN },
    opencode: { type: "oauth", access: "pi-console", expires: 0 },
  });
  write(openCodeLegacyAuthPath(runtime), {
    "opencode-go": { type: "api", key: "legacy-go" },
    opencode: { type: "key", key: "legacy-console" },
    anthropic: { type: "oauth", access: "ignored-provider", expires: 0 },
  });
  assert.deepEqual(resolveProviderCredentials("opencode", runtime, NOW).candidates.map((item) => item.token), [LONG_TOKEN, "pi-console", "env-token", "legacy-go", "legacy-console"]);
  write(join(runtime.agentDir, "auth.json"), { "opencode-go": { type: "api_key", key: "  !echo secret" }, opencode: { type: "api_key", key: "literal" } });
  const result = resolveProviderCredentials("opencode", runtime, NOW);
  assert.equal(result.sawUnsupported, true);
  assert.equal(result.candidates[0].token, "literal");
  assert.ok(result.candidates.every((item) => !item.token.includes("!")));
});

test("OpenCode treats an empty environment key as missing and rejects header delimiters", (t) => {
  const runtime = fixture(t);
  for (const [key, sawReadError] of [["", false], ["bad\nkey", true]] as const) {
    assert.deepEqual(resolveProviderCredentials("opencode", { ...runtime, env: { OPENCODE_API_KEY: key } }, NOW), {
      candidates: [], sawExpired: false, sawUnsupported: false, sawReadError,
    });
  }
});

test("identical candidates dedupe but different account or organization context is preserved", (t) => {
  const runtime = fixture(t);
  write(join(runtime.agentDir, "auth.json"), { "openai-codex": { type: "oauth", access: LONG_TOKEN, expires: NOW + 1, accountId: "one" } });
  write(codexAuthPath(runtime), { tokens: { access_token: LONG_TOKEN, account_id: "one" } });
  assert.equal(resolveProviderCredentials("codex", runtime, NOW).candidates.length, 1);
  write(codexAuthPath(runtime), { tokens: { access_token: LONG_TOKEN, account_id: "two" } });
  assert.equal(resolveProviderCredentials("codex", runtime, NOW).candidates.length, 2);
  write(join(runtime.agentDir, "auth.json"), { "opencode-go": { type: "api_key", key: LONG_TOKEN, metadata: { orgID: "one" } }, opencode: { type: "api_key", key: LONG_TOKEN, metadata: { orgID: "two" } } });
  assert.equal(resolveProviderCredentials("opencode", runtime, NOW).candidates.length, 2);
});

test("malformed credential fields produce source errors without returning their contents", (t) => {
  const runtime = fixture(t);
  for (const entry of [null, { type: "oauth", access: LONG_TOKEN, expires: "never" }, { type: "oauth", access: "bad\nsecret", expires: 0 }]) {
    write(join(runtime.agentDir, "auth.json"), { anthropic: entry });
    const result = resolveProviderCredentials("claude", runtime, NOW);
    assert.equal(result.sawReadError, true);
    assert.deepEqual(result.candidates, []);
    assert.equal(JSON.stringify(result).includes(LONG_TOKEN), false);
  }
});
