/**
 * OpenCode 2 keeps logins in SQLite (SEC-6, D-18): these build a real database in a temp directory,
 * so the reader is exercised against the same file layout OpenCode writes.
 */

import assert from "node:assert/strict";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { test } from "node:test";

import { openCodeDbPath, parseOpenCodeBalance, parseOpenCodeGoUsage, readOpenCodeTokens } from "../src/quota/opencode.ts";

interface Insert {
  readonly integration: string;
  readonly value: string;
  readonly active?: number;
  readonly updated?: number;
}

/** A database with OpenCode's `credential` table and nothing else. */
function database(rows: readonly Insert[]): string {
  const dir = mkdtempSync(join(tmpdir(), "pi-sidebar-oc-"));
  const file = join(dir, "opencode.db");
  const db = new DatabaseSync(file);
  db.exec(`
    CREATE TABLE credential (
      id TEXT PRIMARY KEY,
      integration_id TEXT,
      label TEXT,
      value TEXT,
      active INTEGER NOT NULL DEFAULT 1,
      time_created INTEGER NOT NULL DEFAULT 0,
      time_updated INTEGER NOT NULL DEFAULT 0
    );
  `);
  const insert = db.prepare(
    "INSERT INTO credential (id, integration_id, label, value, active, time_created, time_updated) VALUES (?, ?, ?, ?, ?, 0, ?)",
  );
  rows.forEach((row, index) => {
    insert.run(`c${index}`, row.integration, "Personal", row.value, row.active ?? 1, row.updated ?? index);
  });
  db.close();
  return file;
}

const credential = (access: string, extra: Record<string, unknown> = {}): string =>
  JSON.stringify({ type: "oauth", access, refresh: "refresh-token", expires: 1_800_000_000_000, metadata: {}, ...extra });

test("each OpenCode integration fills the row it belongs to", () => {
  const file = database([
    { integration: "anthropic", value: credential("cc", { metadata: { orgID: "org-1" } }) },
    { integration: "openai", value: credential("oa") },
    { integration: "google", value: credential("gg") },
    { integration: "github-copilot", value: credential("gh") },
    { integration: "opencode", value: credential("zen") },
    { integration: "some-other-cli", value: credential("nope") },
  ]);
  const found = readOpenCodeTokens(file);
  assert.deepEqual(
    [...found.keys()].sort(),
    ["claude", "codex", "copilot", "gemini", "opencode"],
  );
  assert.equal(found.get("claude")?.token, "cc");
  assert.equal(found.get("claude")?.orgId, "org-1");
  assert.equal(found.get("claude")?.expiresAt, 1_800_000_000_000);
  assert.equal(found.get("opencode")?.orgId, undefined);
});

test("the active login wins, and a token that is not there is not invented", () => {
  const file = database([
    { integration: "anthropic", value: credential("old"), active: 0, updated: 9 },
    { integration: "anthropic", value: credential("new"), active: 1, updated: 1 },
    { integration: "openai", value: JSON.stringify({ type: "oauth", access: "  " }) },
    { integration: "google", value: "not json" },
  ]);
  const found = readOpenCodeTokens(file);
  assert.equal(found.get("claude")?.token, "new");
  assert.equal(found.has("codex"), false);
  assert.equal(found.has("gemini"), false);
});

test("a missing, unreadable or foreign database is no login, not an error", () => {
  assert.equal(readOpenCodeTokens(join(tmpdir(), "pi-sidebar-absent", "opencode.db")).size, 0);
  const dir = mkdtempSync(join(tmpdir(), "pi-sidebar-oc-dir-"));
  assert.equal(readOpenCodeTokens(dir).size, 0);
});

test("OPENCODE_DB and XDG_DATA_HOME decide where the database is read", () => {
  const home = "/home/someone";
  assert.equal(openCodeDbPath(home, {}), join(home, ".local", "share", "opencode", "opencode.db"));
  assert.equal(
    openCodeDbPath(home, { XDG_DATA_HOME: "/data" }),
    join("/data", "opencode", "opencode.db"),
  );
  assert.equal(openCodeDbPath(home, { OPENCODE_DB: "/tmp/other.db" }), "/tmp/other.db");
  assert.equal(
    openCodeDbPath(home, { OPENCODE_DB: "scratch.db", XDG_DATA_HOME: "/data" }),
    join("/data", "opencode", "scratch.db"),
  );
  assert.equal(openCodeDbPath(home, { OPENCODE_DB: ":memory:" }), ":memory:");
});

test("the console balance arrives in micro-cents, in strings, and becomes dollars", () => {
  // The live console answers { billingMode, mode, balanceMicroCents: "0", availableMicroCents: "0", … }.
  assert.deepEqual(parseOpenCodeBalance({ availableMicroCents: "1234500000", balanceMicroCents: "9" }), {
    amount: 12.345,
    currency: "USD",
  });
  assert.deepEqual(parseOpenCodeBalance({ balanceMicroCents: 1_234_500_000 }), { amount: 12.345, currency: "USD" });
  assert.deepEqual(parseOpenCodeBalance({ balanceMicroCents: "0" }), { amount: 0, currency: "USD" });
  assert.deepEqual(parseOpenCodeBalance({ balanceMicroCents: "-5" }), { amount: 0, currency: "USD" });
  assert.equal(parseOpenCodeBalance({ balanceMicroCents: "12.5" }), undefined);
  assert.equal(parseOpenCodeBalance({ balanceMicroCents: null }), undefined);
  assert.equal(parseOpenCodeBalance(undefined), undefined);
  assert.equal(parseOpenCodeBalance({ balance: 12 }), undefined);
});

test("the Go allowance maps its three windows in order, and skips what it cannot read", () => {
  const at = "2026-11-30T18:00:00.000Z";
  assert.deepEqual(
    parseOpenCodeGoUsage({ usage: { rolling: { percent: 15, status: "ok", resetsAt: at }, weekly: { percent: 7, resetsAt: at }, monthly: { percent: 3 } } }),
    [
      { label: "5h", usedPercent: 15, resetsAt: Date.parse(at) },
      { label: "7d", usedPercent: 7, resetsAt: Date.parse(at) },
      { label: "30d", usedPercent: 3 },
    ],
  );
  // Numeric strings and out-of-range values behave like the balance parser: clamped, never negative.
  assert.deepEqual(parseOpenCodeGoUsage({ usage: { rolling: { percent: "150" } } }), [{ label: "5h", usedPercent: 100 }]);
  assert.deepEqual(parseOpenCodeGoUsage({ usage: { weekly: { percent: -4 } } }), [{ label: "7d", usedPercent: 0 }]);
  // A window without a usable percent is left out; no usage object means the body is not a Go answer.
  assert.deepEqual(parseOpenCodeGoUsage({ usage: { rolling: {}, monthly: { percent: 9 } } }), [{ label: "30d", usedPercent: 9 }]);
  assert.equal(parseOpenCodeGoUsage({}), undefined, "no usage object");
  assert.equal(parseOpenCodeGoUsage({ usage: [] }), undefined, "not an object of windows");
  assert.equal(parseOpenCodeGoUsage({ usage: { rolling: {} } }), undefined, "no readable percent anywhere");
  assert.equal(parseOpenCodeGoUsage(null), undefined);
});
