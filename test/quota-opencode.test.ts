import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { test } from "node:test";
import { resolveProviderCredentials, type CredentialRuntime } from "../src/quota/credentials.ts";
import {
  extractOpenCodeCredential, extractOpenCodeLegacyCredentials, openCodeDataDir, openCodeDbPath,
  openCodeLegacyAuthPath, openCodeUsageRequest, parseOpenCodeUsage, readOpenCodeCredentials,
} from "../src/quota/opencode.ts";

const NOW = 1_800_000_000_000;
const TOKEN = "opaque." + "x".repeat(250);

function fixture(t: { after(fn: () => void): void }): CredentialRuntime {
  const home = mkdtempSync(join(tmpdir(), "pi-sidebar-opencode-"));
  t.after(() => rmSync(home, { recursive: true, force: true }));
  return { home, agentDir: join(home, "agent"), env: {}, platform: process.platform };
}

function database(runtime: CredentialRuntime): DatabaseSync {
  const file = openCodeDbPath(runtime);
  mkdirSync(dirname(file), { recursive: true });
  const db = new DatabaseSync(file);
  db.exec("CREATE TABLE credential (id TEXT PRIMARY KEY, integration_id TEXT, label TEXT, active INTEGER, value TEXT, time_updated INTEGER)");
  return db;
}

function insert(db: DatabaseSync, id: string, value: unknown, active = 1, time = 1, integration = "opencode"): void {
  db.prepare("INSERT INTO credential VALUES (?, ?, ?, ?, ?, ?)").run(id, integration, id, active, JSON.stringify(value), time);
}

test("OpenCode paths use XDG on Windows, macOS and Linux, including database overrides", () => {
  for (const platform of ["linux", "darwin"] as const) {
    const runtime = { home: "/isolated", env: {}, platform };
    assert.equal(openCodeDataDir(runtime), "/isolated/.local/share/opencode");
    assert.equal(openCodeLegacyAuthPath(runtime), "/isolated/.local/share/opencode/auth.json");
    assert.equal(openCodeDbPath(runtime), "/isolated/.local/share/opencode/opencode.db");
    assert.equal(openCodeDbPath({ ...runtime, env: { XDG_DATA_HOME: " /data ", OPENCODE_DB: "custom.db" } }), "/data/opencode/custom.db");
    assert.equal(openCodeDbPath({ ...runtime, env: { OPENCODE_DB: "/custom/db" } }), "/custom/db");
  }
  const windows = { home: "C:\\isolated", env: {}, platform: "win32" as const };
  assert.equal(openCodeDataDir(windows), "C:\\isolated\\.local\\share\\opencode");
  assert.equal(openCodeLegacyAuthPath(windows), "C:\\isolated\\.local\\share\\opencode\\auth.json");
  assert.equal(openCodeDbPath({ ...windows, env: { XDG_DATA_HOME: "D:\\data", OPENCODE_DB: "nested\\custom.db" } }), "D:\\data\\opencode\\nested\\custom.db");
  assert.equal(openCodeDbPath({ ...windows, env: { OPENCODE_DB: "D:\\db\\custom.db" } }), "D:\\db\\custom.db");
  assert.equal(openCodeDbPath({ ...windows, env: { OPENCODE_DB: " :memory: " } }), ":memory:");
});

test("OpenCode SQLite reads the newest active own-provider row and leaves the database unchanged", (t) => {
  const runtime = fixture(t);
  const db = database(runtime);
  insert(db, "other", { type: "oauth", access: "other-provider", expires: 0 }, 1, 1000, "anthropic");
  insert(db, "inactive", { type: "key", key: "inactive" }, 0, 999);
  insert(db, "older", { type: "key", key: "old" }, 1, 1);
  insert(db, "selected", { type: "oauth", access: TOKEN, expires: 0, metadata: { orgID: "org", server: "https://console.opencode.ai/console" } }, 1, 2);
  db.close();
  const before = readFileSync(openCodeDbPath(runtime));
  assert.deepEqual(readOpenCodeCredentials(runtime), [{ kind: "ok", credential: { id: "opencode", token: TOKEN, orgId: "org" } }]);
  assert.deepEqual(readFileSync(openCodeDbPath(runtime)), before);
  const [result] = readOpenCodeCredentials(runtime);
  if (result.kind !== "ok") assert.fail("expected an active login");
  assert.deepEqual(openCodeUsageRequest(result.credential), {
    url: "https://opencode.ai/zen/go/v1/usage",
    headers: { Authorization: `Bearer ${TOKEN}`, Accept: "application/json", "x-opencode-org-id": "org" },
  });
});

test("OpenCode never substitutes an inactive account and breaks timestamp ties by ID", (t) => {
  const runtime = fixture(t);
  const db = database(runtime);
  insert(db, "inactive", { type: "key", key: "inactive" }, 0);
  assert.deepEqual(readOpenCodeCredentials(runtime), [{ kind: "missing" }]);
  insert(db, "a", { type: "key", key: "a" });
  insert(db, "b", { type: "key", key: "b" });
  assert.deepEqual(readOpenCodeCredentials(runtime), [{ kind: "ok", credential: { id: "opencode", token: "b" } }]);
  db.close();
});

test("OpenCode missing, malformed and locked databases remain distinct and lock contention fails fast", (t) => {
  const runtime = fixture(t);
  assert.deepEqual(readOpenCodeCredentials(runtime), [{ kind: "missing" }]);
  mkdirSync(dirname(openCodeDbPath(runtime)), { recursive: true });
  writeFileSync(openCodeDbPath(runtime), "not a database", "utf8");
  assert.deepEqual(readOpenCodeCredentials(runtime), [{ kind: "error" }]);
  rmSync(openCodeDbPath(runtime));
  const db = database(runtime);
  db.exec("BEGIN EXCLUSIVE");
  try {
    const start = performance.now();
    assert.deepEqual(readOpenCodeCredentials(runtime), [{ kind: "error" }]);
    assert.ok(performance.now() - start < 500, "locked reads must fail without the former one-second wait");
    writeFileSync(openCodeLegacyAuthPath(runtime), JSON.stringify({ "opencode-go": { type: "api", key: "legacy" } }), "utf8");
    const fallback = resolveProviderCredentials("opencode", runtime, NOW);
    assert.equal(fallback.sawReadError, true);
    assert.deepEqual(fallback.candidates.map((item) => item.token), ["legacy"]);
  }
  finally { db.exec("ROLLBACK"); db.close(); }
  assert.deepEqual(readOpenCodeCredentials(runtime), [{ kind: "missing" }]);
});

test("OpenCode gracefully handles an unavailable SQLite builtin", (t) => {
  const runtime = fixture(t);
  t.mock.method(process, "getBuiltinModule", () => undefined);
  assert.deepEqual(readOpenCodeCredentials(runtime), [{ kind: "missing" }]);
});

test("OpenCode rejects unknown servers, malformed values and invalid expiries without exposing secrets", (t) => {
  const runtime = fixture(t);
  const db = database(runtime);
  insert(db, "active", { type: "key", key: TOKEN, metadata: { server: "https://untrusted.example" } });
  assert.deepEqual(readOpenCodeCredentials(runtime), [{ kind: "unsupported" }]);
  db.prepare("UPDATE credential SET value = ?").run("bad JSON " + TOKEN);
  assert.deepEqual(readOpenCodeCredentials(runtime), [{ kind: "error" }]);
  db.close();
  for (const server of ["https://opencode.ai.evil", "http://opencode.ai", "https://opencode.ai:8443", "https://user:pass@opencode.ai", "broken", 42]) {
    assert.deepEqual(extractOpenCodeCredential({ type: "key", key: TOKEN, metadata: { server } }), { kind: "unsupported" });
  }
  for (const expires of [undefined, null, "0", Number.NaN, -1]) {
    assert.deepEqual(extractOpenCodeCredential({ type: "oauth", access: TOKEN, expires }), { kind: "error" });
  }
  assert.deepEqual(extractOpenCodeCredential({ type: "external" }), { kind: "missing" });
  assert.deepEqual(extractOpenCodeCredential({ type: "oauth", access: "bad\nheader", expires: 0 }), { kind: "error" });
});

test("OpenCode SQLite selects each integration independently with Go first and skips expired Go", (t) => {
  const runtime = fixture(t);
  const db = database(runtime);
  insert(db, "go", { type: "oauth", access: "go", expires: NOW + 1000 }, 1, 2, "opencode-go");
  assert.deepEqual(resolveProviderCredentials("opencode", runtime, NOW).candidates.map((item) => item.token), ["go"]);
  insert(db, "go-old", { type: "key", key: "go-old" }, 1, 1, "opencode-go");
  insert(db, "go-inactive", { type: "key", key: "go-inactive" }, 0, 999, "opencode-go");
  insert(db, "console", { type: "key", key: "console" }, 1, 100);
  insert(db, "console-old", { type: "key", key: "console-old" }, 1, 99);
  assert.deepEqual(resolveProviderCredentials("opencode", runtime, NOW).candidates.map((item) => item.token), ["go", "console"]);
  const expired = resolveProviderCredentials("opencode", runtime, NOW + 1000);
  assert.equal(expired.sawExpired, true);
  assert.deepEqual(expired.candidates.map((item) => item.token), ["console"]);
  db.prepare("UPDATE credential SET value = ? WHERE id = 'go'").run("invalid JSON");
  const malformed = resolveProviderCredentials("opencode", runtime, NOW);
  assert.equal(malformed.sawReadError, true);
  assert.deepEqual(malformed.candidates.map((item) => item.token), ["console"]);
  db.close();
});

test("OpenCode SQLite evaluates only the newest active payload per integration", (t) => {
  const runtime = fixture(t);
  const db = database(runtime);
  insert(db, "selected", { type: "key", key: TOKEN }, 1, 2, "opencode-go");
  insert(db, "older", { type: "key", key: "unused" }, 1, 1, "opencode-go");
  insert(db, "inactive", { type: "key", key: "unused" }, 0, 3, "opencode-go");
  db.prepare("UPDATE credential SET value = ? WHERE id <> 'selected'").run("invalid JSON");
  // A real SQLite view makes reading an unselected payload fail (SEC-6).
  db.exec("ALTER TABLE credential RENAME TO credential_rows; CREATE VIEW credential AS SELECT id, integration_id, label, active, CASE WHEN id = 'selected' THEN value ELSE json_extract(value, '$') END AS value, time_updated FROM credential_rows;");
  assert.throws(() => db.prepare("SELECT value FROM credential WHERE id = 'older'").get());
  assert.throws(() => db.prepare("SELECT value FROM credential WHERE id = 'inactive'").get());
  assert.deepEqual(readOpenCodeCredentials(runtime), [{ kind: "ok", credential: { id: "opencode", token: TOKEN } }]);
  db.close();
});

test("OpenCode SQLite and legacy auth reject command keys without yielding a request candidate", (t) => {
  const runtime = fixture(t);
  const commandKey = { type: "api", key: " !cmd" };
  const db = database(runtime);
  insert(db, "command", commandKey, 1, 1, "opencode-go");
  db.close();
  const legacy = { opencode: commandKey };
  writeFileSync(openCodeLegacyAuthPath(runtime), JSON.stringify(legacy), "utf8");
  assert.deepEqual(readOpenCodeCredentials(runtime), [{ kind: "unsupported" }]);
  assert.deepEqual(extractOpenCodeLegacyCredentials(legacy), [{ kind: "unsupported" }]);
  assert.deepEqual(resolveProviderCredentials("opencode", runtime, NOW), {
    candidates: [], sawExpired: false, sawUnsupported: true, sawReadError: false,
  });
});

test("OpenCode SQLite occupies its source priority and an expired active row falls through to legacy", (t) => {
  const initial = fixture(t);
  const runtime = { ...initial, env: { OPENCODE_API_KEY: "env" } };
  const db = database(runtime);
  insert(db, "active", { type: "key", key: TOKEN });
  insert(db, "inactive", { type: "key", key: "inactive" }, 0);
  mkdirSync(runtime.agentDir, { recursive: true });
  writeFileSync(join(runtime.agentDir, "auth.json"), JSON.stringify({ "opencode-go": { type: "api_key", key: "pi" } }), "utf8");
  writeFileSync(openCodeLegacyAuthPath(runtime), JSON.stringify({ opencode: { type: "api", key: "legacy" } }), "utf8");
  assert.deepEqual(resolveProviderCredentials("opencode", runtime, NOW).candidates.map((item) => item.token), ["pi", "env", TOKEN, "legacy"]);
  db.prepare("UPDATE credential SET value = ? WHERE id = 'active'").run(JSON.stringify({ type: "oauth", access: TOKEN, expires: NOW - 1 }));
  db.close();
  const result = resolveProviderCredentials("opencode", runtime, NOW);
  assert.equal(result.sawExpired, true);
  assert.deepEqual(result.candidates.map((item) => item.token), ["pi", "env", "legacy"]);
});

test("OpenCode legacy accepts literal key formats in alias order and ignores other providers", () => {
  for (const type of ["api", "api_key", "key"]) {
    assert.deepEqual(extractOpenCodeLegacyCredentials({ "opencode-go": { type, key: TOKEN }, opencode: { type: "oauth", access: "console", expires: 0 }, anthropic: { type: "key", key: "ignored" } }), [
      { kind: "ok", credential: { id: "opencode", token: TOKEN } },
      { kind: "ok", credential: { id: "opencode", token: "console" } },
    ]);
  }
});

test("OpenCode windows clamp and round usage, with rate-limited overriding a lagging percent", () => {
  const result = parseOpenCodeUsage({ usage: {
    rolling: { status: "rate-limited", percent: 23, resetsAt: "2027-01-01T00:00:00Z" },
    weekly: { status: "ok", percent: 42.6, resetsAt: 1_800_000_000 },
    monthly: { status: "ok", percent: 120, resetsAt: NOW },
  } });
  assert.deepEqual(result, [
    { id: "5h", label: "5h", usedPercent: 100, resetsAt: Date.parse("2027-01-01T00:00:00Z") },
    { id: "7d", label: "7d", usedPercent: 43, resetsAt: NOW },
    { id: "30d", label: "30d", usedPercent: 100, resetsAt: NOW },
  ]);
  for (const raw of [null, {}, { usage: [] }, { usage: {} }, { usage: { rolling: { percent: null }, weekly: { percent: "12" } } }]) assert.equal(parseOpenCodeUsage(raw), undefined);
});
