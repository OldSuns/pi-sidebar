#!/usr/bin/env node
/**
 * `pi-sidebar key set|list|rm`: the only writer of the key file (SEC-5, PKG-8).
 *
 * The panel cannot ask for a key — dialogs would take the editor's place (MAIN-3) — so this CLI
 * does it, importing only Node's standard library and the key module, which loads without Pi.
 */

import { homedir } from "node:os";
import { join, resolve } from "node:path";
import { realpathSync } from "node:fs";
import { fileURLToPath } from "node:url";

import {
  keyRequest,
  KEY_LABELS,
  KEY_PROVIDERS,
  keysFile,
  lastFour,
  readKeys,
  removeKey,
  writeKey,
  type KeyProviderId,
  type StoredKey,
} from "../src/quota/keys.ts";

type KeyId = KeyProviderId;

/** The panel row label, or the id when it has none (only the three key providers have one). */
function label(id: KeyId): string {
  return KEY_LABELS[id] ?? id;
}

const MAX_KEY_BYTES = 512;
const VALIDATE_TIMEOUT_MS = 8_000;

const USAGE = `Usage: pi-sidebar key <command>

  set <provider>   read a key from stdin (no echo on a TTY) and store it after validating it
  list             every stored key: provider, last four characters, when it was added
  rm <provider>    remove one stored key

Providers: claude, codex, gemini. Copilot and OpenCode have no key-based usage API.
The key lives in ${keysFile({ agentDir: agentDir() })}; PI_SIDEBAR_KEYS or
PI_CODING_AGENT_DIR point elsewhere. Inside Pi, /sidebar quota key shows this state.`;

export function agentDir(): string {
  const override = process.env.PI_CODING_AGENT_DIR;
  if (override !== undefined && override !== "") return override;
  return join(homedir(), ".pi", "agent");
}

function fail(message: string, code = 1): never {
  process.stderr.write(`pi-sidebar: ${message}\n`);
  process.exit(code);
}

export function provider(value: string | undefined): KeyId {
  if (value === undefined) fail("which provider? claude, codex or gemini", 2);
  const found = KEY_PROVIDERS.find((id) => id === value);
  if (found === undefined) fail(`${value} has no key-based usage API (Claude, Codex and Gemini do)`, 2);
  return found as KeyId;
}

/** Nothing is written until the vendor accepts the key, so a typo never becomes a permanent row. */
export async function validate(id: KeyId, key: string): Promise<string | undefined> {
  const request = keyRequest(id, key);
  if (request === undefined) return `${label(id)} has no key-based usage API`;
  let response: Response;
  try {
    response = await fetch(request.url, {
      method: request.method,
      headers: { ...request.headers },
      signal: AbortSignal.timeout(VALIDATE_TIMEOUT_MS),
    });
  } catch (error) {
    const reason = error instanceof Error ? error.message : String(error);
    return `could not reach ${label(id)}: ${reason === "" ? "request failed" : reason}`;
  }
  if (response.ok) return undefined;
  const hint = response.status === 401 || response.status === 403 ? "key rejected" : `HTTP ${response.status}`;
  return `${label(id)} did not accept the key (${hint}); nothing was stored`;
}

/** Validate, then store: the one write path, so a caller cannot skip the check by accident. */
export async function store(id: KeyId, input: string): Promise<{ stored: StoredKey } | { failure: string }> {
  const key = input.trim();
  if (key === "") return { failure: "no key was read" };
  const failure = await validate(id, key);
  if (failure !== undefined) return { failure };
  return { stored: writeKey({ agentDir: agentDir() }, id, key) };
}

/** A TTY gets raw mode with no echo; a pipe or a heredoc is read to EOF. */
export function readKey(): Promise<string> {
  const stdin = process.stdin;
  if (stdin.isTTY !== true) {
    return new Promise((resolvePromise, reject) => {
      let buffer = "";
      stdin.setEncoding("utf8");
      stdin.on("data", (chunk: string) => {
        if (buffer.length < MAX_KEY_BYTES) buffer += chunk;
      });
      stdin.on("end", () => resolvePromise(buffer));
      stdin.on("error", reject);
    });
  }
  return new Promise((resolvePromise, reject) => {
    let buffer = "";
    const done = (error?: Error): void => {
      stdin.off("data", onData);
      stdin.setRawMode(false);
      stdin.pause();
      process.stderr.write("\n");
      if (error === undefined) resolvePromise(buffer);
      else reject(error);
    };
    const onData = (chunk: string): void => {
      for (const char of chunk) {
        if (char === "\r" || char === "\n") return done();
        if (char === "\u0003") return done(new Error("cancelled"));
        if (char === "\u007f" || char === "\b") {
          buffer = buffer.slice(0, -1);
          continue;
        }
        if (char === "\u001b" || char < " ") continue;
        if (buffer.length < MAX_KEY_BYTES) buffer += char;
      }
    };
    stdin.setEncoding("utf8");
    stdin.setRawMode(true);
    stdin.resume();
    stdin.on("data", onData);
    process.stderr.write("paste the key, then press return: ");
  });
}

function list(): void {
  const keys = readKeys({ agentDir: agentDir() });
  const file = keysFile({ agentDir: agentDir() });
  if (keys.size === 0) {
    process.stdout.write(`no keys stored (${file})\n`);
    return;
  }
  process.stdout.write(`${file}\n`);
  for (const id of KEY_PROVIDERS) {
    const stored = keys.get(id);
    if (stored === undefined) continue;
    const added = stored.addedAt === 0 ? "unknown" : new Date(stored.addedAt).toISOString().slice(0, 10);
    process.stdout.write(`  ${label(id).padEnd(7)} …${lastFour(stored.key)}  added ${added}\n`);
  }
}

function remove(id: KeyId): void {
  if (!removeKey({ agentDir: agentDir() }, id)) fail(`no ${label(id)} key is stored`, 1);
  process.stdout.write(`removed the ${label(id)} key\n`);
}

async function main(argv: readonly string[]): Promise<void> {
  const [group, command, argument] = argv;

  if (group === "--help" || group === "-h" || group === "help") {
    process.stdout.write(`${USAGE}\n`);
    return;
  }
  if (group === "key" && command === "list") {
    list();
    return;
  }
  if (group === "key" && command === "rm") {
    remove(provider(argument));
    return;
  }
  if (group === "key" && command === "set") {
    const id = provider(argument);
    const result = await store(id, await readKey());
    if ("failure" in result) fail(result.failure, 1);
    process.stdout.write(`stored the ${label(id)} key …${lastFour(result.stored.key)} in ${keysFile({ agentDir: agentDir() })}\n`);
    return;
  }
  process.stderr.write(`${USAGE}\n`);
  process.exit(2);
}

/** The real path, so a symlinked bin (npm link, a global install) still runs `main`. */
function real(path: string): string {
  try {
    return realpathSync(path);
  } catch {
    return path;
  }
}

const entry = process.argv[1] === undefined ? "" : real(resolve(process.argv[1]));
if (entry !== "" && entry === real(fileURLToPath(import.meta.url))) await main(process.argv.slice(2));
