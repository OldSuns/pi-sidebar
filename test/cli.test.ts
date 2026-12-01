import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";

import { store } from "../bin/pi-sidebar.ts";
import { lastFour } from "../src/quota/keys.ts";

const BIN = join(import.meta.dirname, "..", "bin", "pi-sidebar.ts");
const KEY = "sk-ant-admin-EXAMPLE-not-a-real-key-0000000000000";

interface Run {
  readonly status: number | null;
  readonly stdout: string;
  readonly stderr: string;
}

/** A fresh key file per test, handed to the CLI the same way a user would point it elsewhere. */
function cli(args: readonly string[], input = ""): Run & { file: string } {
  const dir = mkdtempSync(join(tmpdir(), "pi-sidebar-cli-"));
  const file = join(dir, "keys.json");
  const result = spawnSync(process.execPath, ["--experimental-strip-types", BIN, ...args], {
    encoding: "utf8",
    input,
    env: { ...process.env, PI_SIDEBAR_KEYS: file, PI_CODING_AGENT_DIR: dir },
  });
  return { status: result.status, stdout: result.stdout, stderr: result.stderr, file };
}

test("--help explains the three commands and the providers", () => {
  const run = cli(["--help"]);
  assert.equal(run.status, 0);
  assert.match(run.stdout, /pi-sidebar key <command>/);
  assert.match(run.stdout, /claude, codex, gemini/);
  assert.match(run.stdout, /no key-based usage API/);
});

test("an unknown provider and a missing subcommand exit non-zero and write nothing", () => {
  const copilot = cli(["key", "set", "copilot"], KEY);
  assert.equal(copilot.status, 2);
  assert.match(copilot.stderr, /no key-based usage API/);
  assert.equal(existsSync(copilot.file), false);

  const nothing = cli(["key"]);
  assert.equal(nothing.status, 2);
  assert.match(nothing.stderr, /Usage: pi-sidebar key/);
});

test("an empty input is refused before any request is made", () => {
  const run = cli(["key", "set", "claude"], "   \n");
  assert.equal(run.status, 1);
  assert.match(run.stderr, /no key was read/);
  assert.equal(existsSync(run.file), false);
});

test("with no key file, list says so and still exits zero", () => {
  const run = cli(["key", "list"]);
  assert.equal(run.status, 0);
  assert.match(run.stdout, /no keys stored/);
});

test("list shows the last four characters and never the key", () => {
  const dir = mkdtempSync(join(tmpdir(), "pi-sidebar-cli-"));
  const file = join(dir, "keys.json");
  writeFileSync(file, JSON.stringify({ version: 1, keys: { claude: { key: KEY, addedAt: Date.parse("2026-12-01T00:00:00Z") } } }));
  const run = spawnSync(process.execPath, ["--experimental-strip-types", BIN, "key", "list"], {
    encoding: "utf8",
    env: { ...process.env, PI_SIDEBAR_KEYS: file },
  });
  assert.equal(run.status, 0);
  assert.match(run.stdout, /Claude\s+…0000\s+added 2026-12-01/);
  assert.equal(run.stdout.includes(KEY), false);
});

test("rm removes one key, and says so when there is none left", () => {
  const dir = mkdtempSync(join(tmpdir(), "pi-sidebar-cli-"));
  const file = join(dir, "keys.json");
  writeFileSync(file, JSON.stringify({ version: 1, keys: { claude: { key: KEY, addedAt: 1 } } }));
  const env = { ...process.env, PI_SIDEBAR_KEYS: file };
  const first = spawnSync(process.execPath, ["--experimental-strip-types", BIN, "key", "rm", "claude"], { encoding: "utf8", env });
  assert.equal(first.status, 0);
  assert.match(first.stdout, /removed the Claude key/);
  const second = spawnSync(process.execPath, ["--experimental-strip-types", BIN, "key", "rm", "claude"], { encoding: "utf8", env });
  assert.equal(second.status, 1);
  assert.match(second.stderr, /no Claude key is stored/);
});

test("a key the vendor accepts is stored, and only its last four are printed", async () => {
  const dir = mkdtempSync(join(tmpdir(), "pi-sidebar-cli-"));
  const file = join(dir, "keys.json");
  const previousFile = process.env.PI_SIDEBAR_KEYS;
  const previousAgent = process.env.PI_CODING_AGENT_DIR;
  const realFetch = globalThis.fetch;
  process.env.PI_SIDEBAR_KEYS = file;
  process.env.PI_CODING_AGENT_DIR = dir;
  const calls: { url: string; headers: Record<string, string> }[] = [];
  globalThis.fetch = (async (url: string, init: RequestInit) => {
    calls.push({ url, headers: { ...(init.headers as Record<string, string>) } });
    return { ok: true, status: 200 } as unknown as Response;
  }) as typeof fetch;
  try {
    const result = await store("claude", ` ${KEY}\n`);
    assert.ok("stored" in result);
    if (!("stored" in result)) return;
    assert.equal(lastFour(result.stored.key), KEY.slice(-4));
    assert.equal(calls.length, 1);
    assert.match(calls[0]?.url ?? "", /anthropic\.com\/v1\/models/);
    assert.equal(calls[0]?.headers["x-api-key"], KEY);
    const body = readFileSync(file, "utf8");
    assert.ok(body.includes(KEY));
  } finally {
    globalThis.fetch = realFetch;
    if (previousFile === undefined) delete process.env.PI_SIDEBAR_KEYS;
    else process.env.PI_SIDEBAR_KEYS = previousFile;
    if (previousAgent === undefined) delete process.env.PI_CODING_AGENT_DIR;
    else process.env.PI_CODING_AGENT_DIR = previousAgent;
  }
});

test("a rejected key is reported and nothing is written", async () => {
  const dir = mkdtempSync(join(tmpdir(), "pi-sidebar-cli-"));
  const file = join(dir, "keys.json");
  const previousFile = process.env.PI_SIDEBAR_KEYS;
  const realFetch = globalThis.fetch;
  process.env.PI_SIDEBAR_KEYS = file;
  globalThis.fetch = (async () => ({ ok: false, status: 401 }) as unknown as Response) as typeof fetch;
  try {
    const result = await store("codex", KEY);
    assert.ok("failure" in result);
    if (!("failure" in result)) return;
    assert.match(result.failure, /key rejected/);
    assert.equal(existsSync(file), false);
  } finally {
    globalThis.fetch = realFetch;
    if (previousFile === undefined) delete process.env.PI_SIDEBAR_KEYS;
    else process.env.PI_SIDEBAR_KEYS = previousFile;
  }
});

test("a symlinked bin still runs, the way npm link and a global install start it", (t) => {
  if (process.platform === "win32") {
    t.skip("a symlink needs a privilege a Windows CI runner does not have");
    return;
  }
  const dir = mkdtempSync(join(tmpdir(), "pi-sidebar-link-"));
  const link = join(dir, "pi-sidebar.ts");
  symlinkSync(BIN, link);
  const result = spawnSync(process.execPath, ["--experimental-strip-types", link, "--help"], {
    encoding: "utf8",
    env: { ...process.env, PI_SIDEBAR_KEYS: join(dir, "keys.json"), PI_CODING_AGENT_DIR: dir },
  });
  assert.equal(result.status, 0);
  assert.match(result.stdout, /pi-sidebar key <command>/);
});
