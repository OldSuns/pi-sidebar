/**
 * Keys the user supplies for a provider whose CLI login is missing (SEC-5): one file, read only to
 * make that vendor's own request, never rendered, logged, or put in a snapshot.
 *
 * The extension reads this file; only the CLI writes it (PKG-8).
 */

import { chmodSync, mkdirSync, readFileSync, renameSync, unlinkSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";

import type { QuotaProviderId } from "../state/snapshot.ts";
// Type-only: erased at runtime, so this module still loads where Pi is not installed (PKG-8).
import type { QuotaRequest } from "./providers.ts";

/** Providers a key can stand in for: Copilot and OpenCode have no key-based usage API (D-17). */
export type KeyProviderId = "claude" | "codex" | "gemini";

export const KEY_PROVIDERS: readonly KeyProviderId[] = ["claude", "codex", "gemini"];

/** Row label per key-capable provider; the CLI loads nothing else from the extension (PKG-8). */
export const KEY_LABELS: Readonly<Partial<Record<QuotaProviderId, string>>> = { claude: "Claude", codex: "Codex", gemini: "Gemini" };

export interface StoredKey {
  readonly key: string;
  readonly addedAt: number;
}

export interface KeysOptions {
  readonly agentDir: string;
}

const FILE_NAME = "pi-sidebar-keys.json";
const VERSION = 1;
const DIR_MODE = 0o700;
const FILE_MODE = 0o600;

/** `PI_SIDEBAR_KEYS` points elsewhere (tests, a shared machine). */
export function keysFile(options: KeysOptions): string {
  const override = process.env.PI_SIDEBAR_KEYS;
  return override === undefined || override === "" ? join(options.agentDir, FILE_NAME) : override;
}

/** An unknown version or an unreadable file reads as "no keys", and is left on disk untouched. */
export function readKeys(options: KeysOptions): ReadonlyMap<QuotaProviderId, StoredKey> {
  const found = new Map<QuotaProviderId, StoredKey>();
  const raw = readJson(keysFile(options));
  if (!isRecord(raw) || raw.version !== VERSION || !isRecord(raw.keys)) return found;
  for (const id of KEY_PROVIDERS) {
    const entry = raw.keys[id];
    if (!isRecord(entry)) continue;
    const key = typeof entry.key === "string" ? entry.key.trim() : "";
    if (key === "") continue;
    const addedAt = typeof entry.addedAt === "number" && Number.isFinite(entry.addedAt) ? entry.addedAt : 0;
    found.set(id, { key, addedAt });
  }
  return found;
}

export function writeKey(options: KeysOptions, id: QuotaProviderId, key: string, now = Date.now()): StoredKey {
  if (!(KEY_PROVIDERS as readonly QuotaProviderId[]).includes(id)) throw new Error(`${id} has no key-based usage API`);
  const trimmed = key.trim();
  if (trimmed === "") throw new Error("the key is empty");
  const stored: StoredKey = { key: trimmed, addedAt: now };
  saveKeys(options, new Map(readKeys(options)).set(id, stored));
  return stored;
}

/** Removes one provider's key and keeps the rest; false when there was nothing to remove. */
export function removeKey(options: KeysOptions, id: QuotaProviderId): boolean {
  const keys = new Map(readKeys(options));
  if (!keys.delete(id)) return false;
  saveKeys(options, keys);
  return true;
}

/** The only part of a key that may be shown (SEC-5). */
export function lastFour(key: string): string {
  return key.slice(-4);
}

/** Tolerant JSON read: absent, unreadable and malformed all mean "nothing here" (ERR-1). */
export function readJson(path: string): unknown {
  try {
    return JSON.parse(readFileSync(path, "utf8")) as unknown;
  } catch {
    return undefined;
  }
}

/** Temp file beside the target, then a rename: a half-written key file never exists. */
function saveKeys(options: KeysOptions, keys: ReadonlyMap<QuotaProviderId, StoredKey>): void {
  const file = keysFile(options);
  const directory = dirname(file);
  mkdirSync(directory, { recursive: true, mode: DIR_MODE });
  const body: Record<string, StoredKey> = {};
  for (const id of KEY_PROVIDERS) {
    const stored = keys.get(id);
    if (stored !== undefined) body[id] = { key: stored.key, addedAt: stored.addedAt };
  }
  const text = `${JSON.stringify({ version: VERSION, keys: body }, null, 2)}\n`;
  const temp = `${file}.${process.pid}.tmp`;
  writeFileSync(temp, text, { mode: FILE_MODE });
  tighten(temp);
  try {
    renameSync(temp, file);
  } catch (error) {
    try {
      unlinkSync(temp);
    } catch {
      // The temp file is already gone; the rename error is the one worth reporting.
    }
    throw error;
  }
  tighten(file);
}

/** A pre-existing looser file is tightened too; Windows has no modes and must not fail here. */
function tighten(path: string): void {
  try {
    chmodSync(path, FILE_MODE);
  } catch {
    // Filesystems without POSIX modes are fine: the file is only as readable as the directory.
  }
}

/** A key stands in for a CLI login only where the vendor sells one (SEC-5, D-17). */
export const CLAUDE_MODELS_URL = "https://api.anthropic.com/v1/models";
export const CLAUDE_COST_URL = "https://api.anthropic.com/v1/organizations/cost_report";
export const OPENAI_MODELS_URL = "https://api.openai.com/v1/models";
export const OPENAI_COSTS_URL = "https://api.openai.com/v1/organization/costs";
export const GEMINI_MODELS_URL = "https://generativelanguage.googleapis.com/v1beta/models";

const ANTHROPIC_VERSION = "2023-06-01";
const SPEND_DAYS = 30;

/**
 * The cheapest call that proves a key works: the vendor's own model list. Nothing is stored when
 * this fails, so a typo never becomes a row that reads `key rejected` forever.
 */
export function keyRequest(id: QuotaProviderId, key: string): QuotaRequest | undefined {
  switch (id) {
    case "claude":
      return {
        url: `${CLAUDE_MODELS_URL}?limit=1`,
        method: "GET",
        headers: { "x-api-key": key, "anthropic-version": ANTHROPIC_VERSION, accept: "application/json" },
      };
    case "codex":
      return { url: `${OPENAI_MODELS_URL}?limit=1`, method: "GET", headers: { authorization: `Bearer ${key}`, accept: "application/json" } };
    case "gemini":
      return { url: `${GEMINI_MODELS_URL}?key=${encodeURIComponent(key)}&pageSize=1`, method: "GET", headers: { accept: "application/json" } };
    default:
      return undefined;
  }
}

/**
 * Organization spend for the last 30 days. Only the two vendors that report cost to an admin key
 * have one; a personal key and a Gemini key answer 401/403 here (D-17).
 */
export function keyUsageRequest(id: QuotaProviderId, key: string, now: number, days = SPEND_DAYS): QuotaRequest | undefined {
  const from = now - days * 86_400_000;
  switch (id) {
    case "claude":
      return {
        url: `${CLAUDE_COST_URL}?starting_at=${encodeURIComponent(new Date(from).toISOString())}&bucket_width=1d&limit=31`,
        method: "GET",
        headers: { "x-api-key": key, "anthropic-version": ANTHROPIC_VERSION, accept: "application/json" },
      };
    case "codex":
      return {
        url: `${OPENAI_COSTS_URL}?start_time=${Math.floor(from / 1_000)}&bucket_width=1d&limit=31`,
        method: "GET",
        headers: { authorization: `Bearer ${key}`, accept: "application/json" },
      };
    default:
      return undefined;
  }
}

/** Sum a cost report into one amount per currency; undefined means the shape is not recognised. */
export function parseCostReport(
  vendor: QuotaProviderId,
  raw: unknown,
): { readonly amount: number; readonly currency: string } | undefined {
  if (!isRecord(raw) || !Array.isArray(raw.data)) return undefined;
  const amounts = new Map<string, number>();
  for (const bucket of raw.data) {
    if (!isRecord(bucket) || !Array.isArray(bucket.results)) continue;
    for (const result of bucket.results) {
      const entry = costEntry(vendor, result);
      if (entry === undefined) continue;
      amounts.set(entry.currency, (amounts.get(entry.currency) ?? 0) + entry.amount);
    }
  }
  // Two currencies are not added together: the first bucket wins and the rest are dropped.
  const first = amounts.entries().next();
  if (first.done === true) return undefined;
  return { amount: first.value[1], currency: first.value[0] };
}

/** Anthropic sends a decimal string, OpenAI an object with a numeric value. */
function costEntry(vendor: QuotaProviderId, result: unknown): { amount: number; currency: string } | undefined {
  if (!isRecord(result)) return undefined;
  const amount = vendor === "codex" && isRecord(result.amount) ? result.amount.value : result.amount;
  const currency = vendor === "codex" && isRecord(result.amount) ? text(result.amount.currency) : text(result.currency);
  const value = number(amount);
  if (value === undefined || currency === undefined) return undefined;
  return { amount: value, currency: currency.toUpperCase() };
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function number(value: unknown): number | undefined {
  if (typeof value === "number" && Number.isFinite(value)) return value;
  if (typeof value === "string" && /^\d+(\.\d+)?$/.test(value.trim())) return Number(value.trim());
  return undefined;
}

/** A currency code is three letters; anything else means the body is not a cost report. */
function text(value: unknown): string | undefined {
  if (typeof value !== "string") return undefined;
  const flat = value.trim().replace(/[^A-Za-z]/g, "");
  return flat === "" ? undefined : flat.slice(0, 8);
}
