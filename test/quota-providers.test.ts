import assert from "node:assert/strict";
import { test } from "node:test";
import type { QuotaCredential } from "../src/quota/credentials.ts";
import { OPENCODE_GO_USAGE_URL } from "../src/quota/opencode.ts";
import {
  CLAUDE_USAGE_URL, CODEX_USAGE_URL, COPILOT_USAGE_URL, GEMINI_PROJECT_URL, GEMINI_QUOTA_URL,
  fetchProvider, MAX_RESPONSE_BYTES, parseClaudeUsage, parseCodexUsage, parseCopilotUsage, parseGeminiUsage, parseRetryAfter,
} from "../src/quota/providers.ts";
import { QUOTA_PROVIDERS, type QuotaProviderId } from "../src/state/quota.ts";

const NOW = Date.parse("2027-01-01T00:00:00Z");
const SECRET = `sentinel.${"x".repeat(256)}.end`;
const json = (body: unknown, status = 200, headers: Record<string, string> = {}) =>
  new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json", ...headers } });
const sample: Record<QuotaProviderId, unknown> = {
  claude: { five_hour: { utilization: 42, resets_at: "2027-01-01T01:00:00Z" } },
  codex: { rate_limit: { primary_window: { used_percent: 42, limit_window_seconds: 18000, reset_at: NOW / 1000 + 3600 } } },
  gemini: { buckets: [{ modelId: "gemini-pro", remainingFraction: 0.58 }] },
  copilot: { quota_snapshots: { premium_interactions: { percent_remaining: 58 } } },
  opencode: { usage: { rolling: { percent: 42, status: "ok" } } },
};

test("unrelated Copilot JSON is an invalid response, not a missing plan", async () => {
  assert.deepEqual(await run("copilot", async () => json({ foo: "bar" })), { kind: "error", code: "invalid-response" });
});

async function run(id: QuotaProviderId, fetchImpl: typeof fetch, signal = new AbortController().signal, extra: Partial<QuotaCredential> = {}) {
  const endpoints: Record<QuotaProviderId, readonly string[]> = {
    claude: [CLAUDE_USAGE_URL], codex: [CODEX_USAGE_URL], copilot: [COPILOT_USAGE_URL],
    gemini: [GEMINI_PROJECT_URL, GEMINI_QUOTA_URL], opencode: [OPENCODE_GO_USAGE_URL],
  };
  const unexpectedUrls: string[] = [];
  const guardedFetch: typeof fetch = async (url, init) => {
    if (!endpoints[id].includes(String(url))) {
      unexpectedUrls.push(String(url));
      throw new Error("unexpected quota endpoint");
    }
    return fetchImpl(url, init);
  };
  const result = await fetchProvider({ id, token: SECRET, ...extra }, { fetchImpl: guardedFetch, signal, now: () => NOW });
  assert.deepEqual(unexpectedUrls, [], "unexpected URLs must fail outside the provider catch boundary");
  return result;
}

test("all five HTTP adapters use fixed endpoints, intact tokens and redirect:error", async () => {
  const endpoints = { claude: CLAUDE_USAGE_URL, codex: CODEX_USAGE_URL, gemini: GEMINI_PROJECT_URL, copilot: COPILOT_USAGE_URL, opencode: OPENCODE_GO_USAGE_URL };
  for (const id of QUOTA_PROVIDERS) {
    const calls: { url: string; init?: RequestInit }[] = [];
    const signal = new AbortController().signal;
    const fetchImpl: typeof fetch = async (url, init) => {
      calls.push({ url: String(url), init });
      return json(String(url) === GEMINI_PROJECT_URL ? { cloudaicompanionProject: "resolved-project" } : sample[id]);
    };
    const result = await run(id, fetchImpl, signal, { accountId: "account", orgId: "organization", projectId: "input-project" });
    assert.equal(result.kind, "ok", id);
    if (result.kind !== "ok") assert.fail("expected quota");
    assert.equal(result.fetchedAt, NOW);
    assert.equal(result.windows[0].usedPercent, 42);
    assert.equal(calls[0].url, endpoints[id]);
    assert.equal(calls.length, id === "gemini" ? 2 : 1);
    for (const call of calls) {
      assert.equal(call.init?.redirect, "error");
      assert.equal(call.init?.signal, signal);
      assert.equal(new Headers(call.init?.headers).get("authorization"), `${id === "copilot" ? "token" : "Bearer"} ${SECRET}`);
    }
    if (id === "claude") assert.equal(new Headers(calls[0].init?.headers).get("anthropic-beta"), "oauth-2025-04-20");
    if (id === "codex") assert.equal(new Headers(calls[0].init?.headers).get("chatgpt-account-id"), "account");
    if (id === "opencode") assert.equal(new Headers(calls[0].init?.headers).get("x-opencode-org-id"), "organization");
    if (id === "copilot") for (const header of ["editor-version", "editor-plugin-version", "user-agent"]) assert.ok(new Headers(calls[0].init?.headers).get(header));
    if (id === "gemini") {
      assert.equal(calls[0].init?.method, "POST");
      assert.deepEqual(JSON.parse(String(calls[0].init?.body)), { metadata: { ideType: "IDE_UNSPECIFIED", platform: "PLATFORM_UNSPECIFIED", pluginType: "GEMINI" }, cloudaicompanionProject: "input-project" });
      assert.equal(calls[1].url, GEMINI_QUOTA_URL);
      assert.deepEqual(JSON.parse(String(calls[1].init?.body)), { project: "resolved-project" });
    }
    assert.equal(JSON.stringify(result).includes(SECRET), false);
  }
});

test("HTTP failures use typed outcomes and never return their response bodies", async () => {
  for (const id of QUOTA_PROVIDERS) {
    assert.deepEqual(await run(id, async () => json({ error: SECRET }, 401)), { kind: "unauthorized" });
    assert.deepEqual(await run(id, async () => json({ error: SECRET }, 403)), id === "opencode" ? { kind: "no-plan" } : { kind: "error", code: "http", status: 403 });
    assert.deepEqual(await run(id, async () => json({ error: SECRET }, 503)), { kind: "error", code: "http", status: 503 });
    assert.deepEqual(await run(id, async () => json({}, 503, { "retry-after": "300" })), { kind: "error", code: "http", status: 503, retryAfterMs: 300_000 });
    assert.deepEqual(await run(id, async () => json({}, 503, { "retry-after": "invalid" })), { kind: "error", code: "http", status: 503 });
    assert.deepEqual(await run(id, async () => json({ error: SECRET }, 429, { "retry-after": "90" })), { kind: "error", code: "rate-limited", status: 429, retryAfterMs: 90_000 });
  }
  assert.deepEqual(await run("claude", async () => json({}, 429, { "retry-after": new Date(NOW + 120_000).toUTCString() })), { kind: "error", code: "rate-limited", status: 429, retryAfterMs: 120_000 });
  assert.deepEqual(await run("claude", async () => json({}, 429, { "retry-after": SECRET })), { kind: "error", code: "rate-limited", status: 429 });
  assert.equal(parseRetryAfter("3600", NOW), 3_600_000);
  assert.equal(parseRetryAfter("9999999", NOW), 9_999_999_000);
  assert.equal(parseRetryAfter(new Date(NOW + 3_600_000).toUTCString(), NOW), 3_600_000);
  assert.equal(parseRetryAfter(new Date(NOW - 1000).toUTCString(), NOW), 0);
  for (const value of [null, "", "-1", "1.5", "tomorrow", "9".repeat(400)]) assert.equal(parseRetryAfter(value, NOW), undefined);
});

test("response limits count streamed UTF-8 bytes and reject malformed JSON", async () => {
  assert.deepEqual(await run("claude", async () => json({}, 200, { "content-length": String(MAX_RESPONSE_BYTES + 1) })), { kind: "error", code: "invalid-response" });
  assert.deepEqual(await run("claude", async () => new Response(" ".repeat(MAX_RESPONSE_BYTES + 1))), { kind: "error", code: "invalid-response" });
  assert.deepEqual(await run("claude", async () => json({ text: "字".repeat(MAX_RESPONSE_BYTES / 3) })), { kind: "error", code: "invalid-response" });
  let cancelled = false;
  const stream = new ReadableStream<Uint8Array>({
    start(controller) { controller.enqueue(new Uint8Array(MAX_RESPONSE_BYTES)); controller.enqueue(new Uint8Array(1)); },
    cancel() { cancelled = true; },
  });
  assert.deepEqual(await run("claude", async () => new Response(stream)), { kind: "error", code: "invalid-response" });
  assert.equal(cancelled, true);
  const base = JSON.stringify(sample.claude);
  const exact = base + " ".repeat(MAX_RESPONSE_BYTES - Buffer.byteLength(base));
  assert.equal((await run("claude", async () => new Response(exact))).kind, "ok");
  for (const text of ["{ malformed " + SECRET, "", "null"]) assert.deepEqual(await run("claude", async () => new Response(text)), { kind: "error", code: "invalid-response" });
});

test("fetch and Headers exceptions cannot leak the sentinel through error results", async (t) => {
  const fetchImpl: typeof fetch = async () => { throw new Error(`Headers: ${SECRET}`, { cause: new Error(SECRET) }); };
  assert.deepEqual(await run("codex", fetchImpl), { kind: "error", code: "network" });
  t.mock.method(globalThis, "Headers", function () { throw new Error(`invalid header ${SECRET}`); });
  let calls = 0;
  assert.deepEqual(await run("claude", async () => { calls++; return json(sample.claude); }), { kind: "error", code: "network" });
  assert.equal(calls, 0);
});

test("external cancellation wins before fetch, during headers, and while a body is pending", async () => {
  const before = new AbortController();
  before.abort(SECRET);
  let calls = 0;
  assert.deepEqual(await run("claude", async () => { calls++; return json(sample.claude); }, before.signal), { kind: "aborted" });
  assert.equal(calls, 0);
  const headers = new AbortController();
  const pendingHeaders = run("claude", () => new Promise<Response>(() => {}), headers.signal);
  headers.abort(SECRET);
  assert.deepEqual(await pendingHeaders, { kind: "aborted" });
  const body = new AbortController();
  let pulled!: () => void;
  const pulling = new Promise<void>((resolve) => { pulled = resolve; });
  let cancelled = false;
  const stream = new ReadableStream<Uint8Array>({ pull() { pulled(); }, cancel() { cancelled = true; } });
  const pendingBody = run("claude", async () => new Response(stream), body.signal);
  await pulling;
  body.abort(SECRET);
  assert.deepEqual(await pendingBody, { kind: "aborted" });
  assert.equal(cancelled, true);
});

test("a transport response arriving after cancellation is discarded", async () => {
  const controller = new AbortController();
  let resolve!: (response: Response) => void;
  const pending = run("claude", () => new Promise<Response>((done) => { resolve = done; }), controller.signal);
  controller.abort();
  assert.deepEqual(await pending, { kind: "aborted" });
  let cancelled = false;
  resolve(new Response(new ReadableStream<Uint8Array>({ cancel() { cancelled = true; } })));
  await new Promise<void>((done) => setImmediate(done));
  assert.equal(cancelled, true);
});

test("Gemini reuses one signal, resolves nested or fallback project, and stops after cancellation", async () => {
  for (const body of [{ cloudaicompanionProject: { id: "nested" } }, {}]) {
    const calls: string[] = [];
    const result = await run("gemini", async (url, init) => {
      calls.push(String(url));
      if (calls.length === 1) return json(body);
      assert.deepEqual(JSON.parse(String(init?.body)), { project: "cloudaicompanionProject" in body ? "nested" : "fallback" });
      return json(sample.gemini);
    }, undefined, { projectId: "fallback" });
    assert.equal(result.kind, "ok");
    assert.deepEqual(calls, [GEMINI_PROJECT_URL, GEMINI_QUOTA_URL]);
  }
  assert.deepEqual(await run("gemini", async () => json({})), { kind: "error", code: "invalid-response" });
  const abort = new AbortController();
  let calls = 0;
  assert.deepEqual(await run("gemini", async () => { calls++; abort.abort(SECRET); return json({ cloudaicompanionProject: "project" }); }, abort.signal), { kind: "aborted" });
  assert.equal(calls, 1);
  const second = new AbortController();
  assert.deepEqual(await run("gemini", async (url) => {
    if (String(url) === GEMINI_PROJECT_URL) return json({ cloudaicompanionProject: "project" });
    second.abort(SECRET);
    throw new Error(SECRET);
  }, second.signal), { kind: "aborted" });
});

test("Claude extra usage requires enabled numeric data and never fabricates zero", () => {
  assert.equal(parseClaudeUsage({ five_hour: { utilization: null } }), undefined);
  assert.equal(parseClaudeUsage({ extra_usage: { is_enabled: false, utilization: 75 } }), undefined);
  assert.equal(parseClaudeUsage({ extra_usage: { is_enabled: true, monthly_limit: 0, used_credits: 1 } }), undefined);
  const parsed = parseClaudeUsage({
    five_hour: { utilization: 0 }, seven_day: { utilization: 22.6 },
    extra_usage: { is_enabled: true, used_credits: 25, monthly_limit: 100 }, subscription_type: "\u001b[31mP\u202eRO\nplan",
  });
  assert.deepEqual(parsed?.windows.map((item) => [item.id, item.usedPercent]), [["5h", 0], ["7d", 23], ["extra", 25]]);
  assert.equal(parsed?.plan, "PRO plan");
});

test("Codex includes review and additional limits with clean distinct labels", () => {
  const parsed = parseCodexUsage({
    plan_type: "pro\u2066",
    rate_limit: { primary_window: { used_percent: 0, limit_window_seconds: 18000, reset_at: NOW / 1000 }, secondary_window: { used_percent: 88, limit_window_seconds: 604800 } },
    code_review_rate_limit: { primary_window: { used_percent: 20 } },
    additional_rate_limits: [{ limit_name: "\u001b[32mFast\u202e", rate_limit: { primary_window: { used_percent: 10 }, secondary_window: { used_percent: 30 } } }],
  });
  assert.equal(parsed?.plan, "pro");
  assert.deepEqual(parsed?.windows.map((item) => item.label), ["5h", "7d", "review", "Fast", "Fast 2"]);
  assert.equal(parsed?.windows[0].resetsAt, NOW);
  assert.equal(new Set(parsed?.windows.map((item) => item.id)).size, 5);
  assert.equal(parseCodexUsage({ rate_limit: { primary_window: { used_percent: null } } }), undefined);
});

test("Gemini groups only identical model, token type and reset time, selecting the tighter bucket", () => {
  const base = { modelId: "gemini-3-pro", tokenType: "REQUESTS", resetTime: "2027-01-01T01:00:00Z", remainingFraction: 0.8 };
  const parsed = parseGeminiUsage({ buckets: [
    base, { ...base, remainingFraction: 0.4 }, { ...base, modelId: "gemini-3-flash" },
    { ...base, modelId: "gemini-2-pro" }, { ...base, tokenType: "TOKENS" },
    { ...base, resetTime: "2027-01-01T02:00:00Z" }, { ...base, remainingFraction: null },
  ] });
  assert.equal(parsed?.windows.length, 5);
  assert.equal(parsed?.windows[0].usedPercent, 60);
  assert.equal(new Set(parsed?.windows.map((item) => item.id)).size, 5);
  assert.match(parsed?.windows[1].label ?? "", /flash/);
  assert.equal(parsed?.windows[4].resetsAt, NOW + 7_200_000);
  const clean = parseGeminiUsage({ buckets: [{ ...base, modelId: "gemini-\u001b[31mpro\u202e", tokenType: "\u2067REQ" }] });
  assert.equal(clean?.windows[0].label, "pro REQ");
  assert.equal(parseGeminiUsage({ buckets: [{ modelId: "gemini-", remainingFraction: 0.5 }] })?.windows[0].label, "gemini-");
  assert.equal(parseGeminiUsage({ buckets: [{ ...base, remainingFraction: null }] }), undefined);
});

test("Copilot positive entitlements with missing or unusable counters are invalid responses", async () => {
  for (const counters of [{}, { percent_remaining: null, remaining: "unknown" }, { percent_remaining: "invalid", remaining: null }]) {
    const raw = { copilot_plan: "pro", quota_snapshots: { premium_interactions: { entitlement: 300, ...counters } } };
    assert.equal(parseCopilotUsage(raw), undefined);
    assert.deepEqual(await run("copilot", async () => json(raw)), { kind: "error", code: "invalid-response" });
  }
});

test("Copilot models unlimited, count fallback, reset priority and ended subscriptions", async () => {
  const raw = { copilot_plan: "pro", quota_reset_date: "2027-02-01", quota_snapshots: { premium_interactions: { unlimited: true, reset_date: "2027-01-10" } } };
  const unlimited = parseCopilotUsage(raw);
  assert.ok(unlimited && unlimited !== "no-plan");
  assert.deepEqual(unlimited.windows, [{ id: "premium", label: "premium", unlimited: true, resetsAt: Date.parse("2027-01-10") }]);
  const fallback = parseCopilotUsage({ access_type_sku: "\u202epro", quota_snapshots: { premium_interactions: { entitlement: "300", remaining: 75 } } });
  assert.ok(fallback && fallback !== "no-plan");
  assert.equal(fallback.windows[0].usedPercent, 75);
  assert.equal(fallback.plan, "pro");
  for (const body of [{ copilot_plan: "free" }, { subscription_ended: true, ...raw }, { quota_snapshots: {} }, { quota_snapshots: { premium_interactions: { percent_remaining: null, entitlement: 0 } } }]) {
    assert.deepEqual(await run("copilot", async () => json(body)), { kind: "no-plan" });
  }
});
