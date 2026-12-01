import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";

import { keysFile, lastFour, readKeys, removeKey, writeKey } from "../src/quota/keys.ts";

const KEY = "sk-ant-admin-EXAMPLE-not-a-real-key-0000000000000000000";
const POSIX = process.platform !== "win32";

function tempDir(): string {
  return mkdtempSync(join(tmpdir(), "pi-sidebar-keys-"));
}

/** The env var wins over the agent directory, so every test points it at a temp file. */
function withEnv<T>(dir: string, run: (file: string) => T): T {
  const previous = process.env.PI_SIDEBAR_KEYS;
  const file = join(dir, "keys.json");
  process.env.PI_SIDEBAR_KEYS = file;
  try {
    return run(file);
  } finally {
    if (previous === undefined) delete process.env.PI_SIDEBAR_KEYS;
    else process.env.PI_SIDEBAR_KEYS = previous;
  }
}

test("a written key survives a read and the file is private", () => {
  const dir = tempDir();
  withEnv(dir, (file) => {
    writeKey({ agentDir: dir }, "claude", `  ${KEY}\n`, 1_764_547_200_000);
    const keys = readKeys({ agentDir: dir });
    assert.deepEqual(keys.get("claude"), { key: KEY, addedAt: 1_764_547_200_000 });
    const body = JSON.parse(readFileSync(file, "utf8")) as { version: number; keys: Record<string, unknown> };
    assert.equal(body.version, 1);
    assert.deepEqual(body.keys.claude, { key: KEY, addedAt: 1_764_547_200_000 });
    if (POSIX) assert.equal(statSync(file).mode & 0o777, 0o600);
    if (POSIX) assert.equal(statSync(dir).mode & 0o777, 0o700);
  });
});

test("a pre-existing looser file becomes 0600", () => {
  const dir = tempDir();
  withEnv(dir, (file) => {
    writeFileSync(file, JSON.stringify({ version: 1, keys: {} }), { mode: 0o644 });
    if (POSIX) assert.equal(statSync(file).mode & 0o777, 0o644);
    writeKey({ agentDir: dir }, "codex", KEY);
    if (POSIX) assert.equal(statSync(file).mode & 0o777, 0o600);
    assert.equal(readKeys({ agentDir: dir }).size, 1);
  });
});

test("one key per provider: a second write replaces it, another provider is kept", () => {
  const dir = tempDir();
  withEnv(dir, () => {
    writeKey({ agentDir: dir }, "claude", "sk-ant-admin-first");
    writeKey({ agentDir: dir }, "claude", "sk-ant-admin-second");
    writeKey({ agentDir: dir }, "gemini", "AIzaExample");
    const keys = readKeys({ agentDir: dir });
    assert.equal(keys.size, 2);
    assert.equal(keys.get("claude")?.key, "sk-ant-admin-second");
    assert.equal(keys.get("gemini")?.key, "AIzaExample");
  });
});

test("removing one key keeps the others and reports whether it removed anything", () => {
  const dir = tempDir();
  withEnv(dir, () => {
    writeKey({ agentDir: dir }, "claude", KEY);
    writeKey({ agentDir: dir }, "codex", "sk-admin-cod-example");
    assert.equal(removeKey({ agentDir: dir }, "claude"), true);
    const keys = readKeys({ agentDir: dir });
    assert.deepEqual([...keys.keys()], ["codex"]);
    assert.equal(removeKey({ agentDir: dir }, "claude"), false);
  });
});

test("a malformed file and an unknown version both read as no keys and are left alone", () => {
  const dir = tempDir();
  withEnv(dir, (file) => {
    writeFileSync(file, "{ not json");
    assert.equal(readKeys({ agentDir: dir }).size, 0);
    assert.equal(readFileSync(file, "utf8"), "{ not json");

    const future = JSON.stringify({ version: 99, keys: { claude: { key: KEY, addedAt: 1 } } });
    writeFileSync(file, future);
    assert.equal(readKeys({ agentDir: dir }).size, 0);
    assert.equal(readFileSync(file, "utf8"), future);
  });
});

test("a key without usable fields is skipped rather than trusted", () => {
  const dir = tempDir();
  withEnv(dir, (file) => {
    writeFileSync(file, JSON.stringify({ version: 1, keys: { claude: { key: "   " }, codex: { key: KEY } } }));
    const keys = readKeys({ agentDir: dir });
    assert.deepEqual([...keys.keys()], ["codex"]);
    assert.equal(keys.get("codex")?.addedAt, 0);
  });
});

test("only the last four characters may be shown", () => {
  assert.equal(lastFour(KEY), KEY.slice(-4));
  assert.equal(lastFour("abc").length, 3);
  assert.ok(!lastFour(KEY).includes("EXAMPLE"));
});

test("an empty key and a provider without a key API are refused", () => {
  const dir = tempDir();
  withEnv(dir, () => {
    assert.throws(() => writeKey({ agentDir: dir }, "claude", " \n "), /empty/);
    assert.throws(() => writeKey({ agentDir: dir }, "copilot", KEY), /no key-based usage API/);
    assert.throws(() => writeKey({ agentDir: dir }, "opencode", KEY), /no key-based usage API/);
    assert.equal(readKeys({ agentDir: dir }).size, 0);
  });
});

test("PI_SIDEBAR_KEYS wins over the agent directory", () => {
  const dir = tempDir();
  const agentDir = tempDir();
  withEnv(dir, (file) => {
    assert.equal(keysFile({ agentDir }), file);
    writeKey({ agentDir }, "claude", KEY);
    assert.equal(readKeys({ agentDir }).size, 1);
    assert.equal(statSync(file).isFile(), true);
  });
});
