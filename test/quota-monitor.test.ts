import assert from "node:assert/strict";
import fs, { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterEach, test } from "node:test";
import type { CredentialRuntime } from "../src/quota/credentials.ts";
import { QuotaMonitor, type QuotaMonitorOptions } from "../src/quota/monitor.ts";
import { OPENCODE_GO_USAGE_URL, openCodeDbPath } from "../src/quota/opencode.ts";
import { CLAUDE_USAGE_URL, CODEX_USAGE_URL, COPILOT_USAGE_URL, GEMINI_PROJECT_URL, GEMINI_QUOTA_URL } from "../src/quota/providers.ts";
import { QUOTA_PROVIDERS, type QuotaProviderId, type QuotaState } from "../src/state/quota.ts";

const START = 1_800_000_000_000;
const SECRET = "quota-monitor-secret-sentinel";
const flush = () => new Promise<void>((resolve) => setImmediate(resolve));
const json = (body: unknown, status = 200, headers: Record<string, string> = {}) => new Response(JSON.stringify(body), { status, headers });
const claude = (resetsAt?: number) => ({ five_hour: { utilization: 25, ...(resetsAt === undefined ? {} : { resets_at: new Date(resetsAt).toISOString() }) } });
const directories: string[] = [];
const monitors: QuotaMonitor[] = [];
const unexpectedUrls: string[] = [];
const endpoints = new Set([CLAUDE_USAGE_URL, CODEX_USAGE_URL, COPILOT_USAGE_URL, GEMINI_PROJECT_URL, GEMINI_QUOTA_URL, OPENCODE_GO_USAGE_URL]);

afterEach(() => {
  for (const monitor of monitors.splice(0)) monitor.dispose();
  for (const directory of directories.splice(0)) rmSync(directory, { recursive: true, force: true });
  assert.deepEqual(unexpectedUrls.splice(0), [], "unexpected URLs must fail outside the provider catch boundary");
});

function save(path: string, value: unknown): void {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, JSON.stringify(value), "utf8");
}

function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((done) => { resolve = done; });
  return { promise, resolve };
}

/** Controllable timer hooks keep retry/deadline assertions independent of wall-clock time. */
class Clock {
  now = START;
  readonly delays: number[] = [];
  private sequence = 0;
  private timers = new Map<number, { at: number; callback: () => void }>();
  set = (callback: () => void, delay: number): ReturnType<typeof setTimeout> => {
    this.delays.push(delay);
    const id = ++this.sequence;
    this.timers.set(id, { at: this.now + delay, callback });
    return { id, unref() {} } as unknown as ReturnType<typeof setTimeout>;
  };
  clear = (timer: ReturnType<typeof setTimeout>): void => {
    this.timers.delete((timer as unknown as { id: number }).id);
  };
  get size(): number { return this.timers.size; }
  async advance(ms: number): Promise<void> {
    const until = this.now + ms;
    let runs = 0;
    for (;;) {
      const next = [...this.timers].filter(([, timer]) => timer.at <= until).sort((a, b) => a[1].at - b[1].at)[0];
      if (!next) break;
      assert.ok(++runs < 200, "scheduler must not spin on a stale reset time");
      this.now = next[1].at;
      this.timers.delete(next[0]);
      next[1].callback();
      await flush();
    }
    this.now = until;
    await flush();
  }
}

function harness(options: Partial<QuotaMonitorOptions> = {}, credentials = true) {
  const home = mkdtempSync(join(tmpdir(), "pi-sidebar-monitor-"));
  directories.push(home);
  const runtime: CredentialRuntime = { home, agentDir: join(home, "agent"), env: {}, platform: process.platform };
  if (credentials) save(join(runtime.agentDir, "auth.json"), {
    anthropic: { type: "oauth", access: SECRET, expires: START + 86_400_000 },
    "openai-codex": { type: "oauth", access: "codex-fixture" },
    "google-gemini-cli": { type: "oauth", access: "gemini-fixture", projectId: "project" },
    "github-copilot": { type: "oauth", refresh: "copilot-fixture" },
    "opencode-go": { type: "api_key", key: "opencode-fixture" },
  });
  const clock = new Clock();
  const states: QuotaState[] = [];
  const calls: { url: string; signal: AbortSignal; headers: Headers }[] = [];
  const fetchImpl: typeof fetch = async (url, init) => {
    if (!endpoints.has(String(url))) {
      unexpectedUrls.push(String(url));
      throw new Error("unexpected quota endpoint");
    }
    calls.push({ url: String(url), signal: init!.signal!, headers: new Headers(init?.headers) });
    return options.fetchImpl ? options.fetchImpl(url, init) : json(claude());
  };
  const monitor = new QuotaMonitor({
    providers: ["claude"], intervalSeconds: 60, runtime,
    now: () => clock.now, setTimeoutFn: clock.set, clearTimeoutFn: clock.clear,
    ...options, fetchImpl, onState: (state) => states.push(state),
  });
  monitors.push(monitor);
  const activate = async () => { monitor.setEnabled(true); monitor.setVisible(true); await clock.advance(0); };
  const state = (id: QuotaProviderId = "claude") => states.at(-1)!.providers.find((provider) => provider.id === id)!;
  const info = (id: QuotaProviderId = "claude") => monitor.statusInfo(clock.now).providers.find((provider) => provider.id === id)!;
  return { monitor, runtime, clock, states, calls, activate, state, info };
}

test("off and paused gates perform zero credential reads or requests", async (t) => {
  const h = harness();
  const reads = t.mock.method(fs, "readFileSync", () => { assert.fail("gated credential read"); });
  syncBuiltinESMExports();
  try {
    assert.deepEqual(h.monitor.refreshNow(), { status: "off" });
    h.monitor.requestProvider("claude");
    h.monitor.setVisible(true);
    await h.clock.advance(600_000);
    h.monitor.setVisible(false);
    h.monitor.setEnabled(true);
    assert.deepEqual(h.monitor.refreshNow(), { status: "hidden" });
    h.monitor.requestProvider("claude");
    h.monitor.setIntervalSeconds(180);
    h.monitor.setProviders(QUOTA_PROVIDERS);
    await h.clock.advance(600_000);
    assert.equal(reads.mock.callCount(), 0);
    assert.equal(h.calls.length, 0);
    assert.equal(h.clock.size, 0);
    assert.equal(h.states.at(-1)!.mode, "paused");
    h.monitor.setEnabled(false);
    assert.deepEqual(h.states.at(-1), { mode: "off", providers: [] });
  } finally {
    reads.mock.restore();
    syncBuiltinESMExports();
  }
});

test("one queue caps five providers at two workflows and suppresses duplicate requests", async () => {
  const pending: { url: string; result: ReturnType<typeof deferred<Response>> }[] = [];
  let running = 0;
  let maxRunning = 0;
  const h = harness({ providers: QUOTA_PROVIDERS, concurrency: 8, fetchImpl: async (url) => {
    running++;
    maxRunning = Math.max(maxRunning, running);
    const result = deferred<Response>();
    pending.push({ url: String(url), result });
    const response = await result.promise;
    running--;
    return response;
  } });
  await h.activate();
  assert.equal(h.calls.length, 2);
  for (const id of QUOTA_PROVIDERS) h.monitor.requestProvider(id);
  assert.deepEqual(h.monitor.refreshNow(), { status: "in-progress" });
  for (let index = 0; index < 6; index++) {
    assert.ok(pending[index], "queued workflow starts as a slot is released");
    const { url, result } = pending[index];
    result.resolve(url === GEMINI_PROJECT_URL ? json({ cloudaicompanionProject: "project" }) :
      json(url === GEMINI_QUOTA_URL ? { buckets: [{ modelId: "gemini", remainingFraction: 0.5 }] } :
        url.includes("wham") ? { rate_limit: { primary_window: { used_percent: 10 } } } :
          url.includes("copilot") ? { quota_snapshots: { premium_interactions: { unlimited: true } } } :
            url.includes("opencode") ? { usage: { rolling: { percent: 20 } } } : claude()));
    await flush();
  }
  assert.equal(maxRunning, 2);
  assert.equal(h.monitor.statusInfo().inFlight, 0);
  assert.ok(h.states.at(-1)!.providers.every((provider) => provider.kind === "ok"));
});

test("hide synchronously aborts headers, streaming reads and Gemini step two without publishing failures", async (t) => {
  for (const stage of ["headers", "body", "gemini"] as const) await t.test(stage, async () => {
    const pending = deferred<Response>();
    let bodyCancelled = false;
    const h = harness({ providers: [stage === "gemini" ? "gemini" : "claude"], fetchImpl: async (url) => {
      if (stage === "body") return new Response(new ReadableStream({ cancel() { bodyCancelled = true; } }));
      if (stage === "gemini" && String(url) === GEMINI_PROJECT_URL) return json({ cloudaicompanionProject: "project" });
      return pending.promise;
    } });
    await h.activate();
    assert.equal(h.calls.length, stage === "gemini" ? 2 : 1);
    h.monitor.setVisible(false);
    assert.ok(h.calls.every((call) => call.signal.aborted), "abort is synchronous");
    assert.equal(h.clock.size, 0, "deadline and scheduler timers were cleared synchronously");
    const count = h.states.length;
    pending.resolve(json(claude()));
    await flush();
    assert.equal(h.states.length, count);
    assert.equal(h.info(stage === "gemini" ? "gemini" : "claude").failures, 0);
    if (stage === "body") assert.equal(bodyCancelled, true);
    h.monitor.dispose();
  });
});

test("hide then re-show discards a late fetch from the old generation and cancels its body", async () => {
  const old = deferred<Response>();
  const fresh = deferred<Response>();
  let attempt = 0;
  let cancelled = false;
  const h = harness({ fetchImpl: async () => (++attempt === 1 ? old : fresh).promise });
  await h.activate();
  h.monitor.setVisible(false);
  h.monitor.setVisible(true);
  await h.clock.advance(0);
  assert.equal(attempt, 2);
  old.resolve(new Response(new ReadableStream({ cancel() { cancelled = true; } })));
  await flush();
  assert.equal(cancelled, true);
  assert.equal(h.monitor.statusInfo().inFlight, 1);
  assert.equal(h.info().failures, 0);
  fresh.resolve(json(claude()));
  await flush();
  assert.equal(h.state().kind, "ok");
});

test("off and dispose synchronously cancel and clear state without late callbacks", async () => {
  for (const action of ["off", "dispose"] as const) {
    const response = deferred<Response>();
    const h = harness({ fetchImpl: async () => response.promise });
    await h.activate();
    if (action === "off") h.monitor.setEnabled(false);
    else h.monitor.dispose();
    assert.equal(h.calls[0].signal.aborted, true);
    assert.equal(h.clock.size, 0);
    assert.deepEqual(h.monitor.statusInfo().providers, []);
    const count = h.states.length;
    response.resolve(json({}, 500));
    await flush();
    assert.equal(h.states.length, count);
  }
});

test("one eight-second deadline includes both Gemini steps and timed-out work backs off", async () => {
  const project = deferred<Response>();
  const quota = deferred<Response>();
  const h = harness({ providers: ["gemini"], fetchImpl: async (url) => (String(url) === GEMINI_PROJECT_URL ? project : quota).promise });
  await h.activate();
  await h.clock.advance(4_000);
  project.resolve(json({ cloudaicompanionProject: "project" }));
  await flush();
  assert.equal(h.calls.length, 2);
  await h.clock.advance(3_999);
  assert.equal(h.calls[1].signal.aborted, false);
  await h.clock.advance(1);
  assert.equal(h.calls[1].signal.aborted, true);
  assert.deepEqual(h.state("gemini"), { id: "gemini", label: "Gemini", kind: "error", code: "timeout", retryAt: START + 128_000 });
  assert.equal(h.info("gemini").failures, 1);
});

test("HTTP 401 tries the next candidate; all 401 results expire without backoff", async () => {
  let authorized = true;
  const h = harness({ fetchImpl: async (_url, init) => {
    const token = new Headers(init?.headers).get("authorization");
    return token === "Bearer native-fixture" && authorized ? json(claude()) : json({}, 401);
  } });
  save(join(h.runtime.home, ".claude", ".credentials.json"), { claudeAiOauth: { accessToken: "native-fixture" } });
  await h.activate();
  assert.equal(h.calls.length, 2);
  assert.equal(h.state().kind, "ok");
  authorized = false;
  assert.deepEqual(h.monitor.refreshNow(), { status: "started", count: 1 });
  await flush();
  assert.equal(h.calls.length, 4);
  assert.equal(h.state().kind, "expired");
  assert.equal(h.info().failures, 0);
  assert.equal(h.info().nextDueAt, START + 60_000);
});

test("a fallback credential expiring during the first request is skipped before dispatch", async () => {
  const pending = deferred<Response>();
  const h = harness({ fetchImpl: async () => pending.promise });
  save(join(h.runtime.home, ".claude", ".credentials.json"), { claudeAiOauth: { accessToken: "native-fixture", expiresAt: START + 1000 } });
  await h.activate();
  await h.clock.advance(1000);
  pending.resolve(json({}, 401));
  await flush();
  assert.equal(h.calls.length, 1);
  assert.equal(h.state().kind, "expired");
  assert.equal(h.monitor.statusInfo().inFlight, 0);
});

test("OpenCode SQLite Go authentication falls back to the active Console login only on 401", async () => {
  const h = harness({ providers: ["opencode"], fetchImpl: async (_url, init) =>
    new Headers(init?.headers).get("authorization") === "Bearer go" ? json({}, 401) : json({ usage: { rolling: { percent: 42 } } }) }, false);
  const file = openCodeDbPath(h.runtime);
  mkdirSync(dirname(file), { recursive: true });
  const db = new DatabaseSync(file);
  try {
    db.exec("CREATE TABLE credential (id TEXT PRIMARY KEY, integration_id TEXT, label TEXT, active INTEGER, value TEXT, time_updated INTEGER)");
    const insert = db.prepare("INSERT INTO credential VALUES (?, ?, '', 1, ?, ?)");
    insert.run("go", "opencode-go", JSON.stringify({ type: "key", key: "go" }), 1);
    insert.run("console", "opencode", JSON.stringify({ type: "key", key: "console" }), 2);
  } finally {
    db.close();
  }
  await h.activate();
  assert.deepEqual(h.calls.map((call) => call.headers.get("authorization")), ["Bearer go", "Bearer console"]);
  const state = h.state("opencode");
  assert.equal(state.kind, "ok");
  if (state.kind === "ok") assert.equal(state.windows[0].usedPercent, 42);
});

test("429, server failures and timeouts never switch candidates", async () => {
  for (const status of [429, 500, "timeout"] as const) {
    const h = harness({ fetchImpl: async () => status === "timeout" ? new Promise<Response>(() => {}) : json({}, status) });
    save(join(h.runtime.home, ".claude", ".credentials.json"), { claudeAiOauth: { accessToken: "native-fixture" } });
    await h.activate();
    if (status === "timeout") await h.clock.advance(8_000);
    assert.equal(h.calls.length, 1);
    assert.equal(h.state().kind, "error");
    assert.equal(h.info().failures, 1);
    h.monitor.dispose();
  }
});

test("per-provider backoff doubles to thirty minutes and success resets only its own failures", async () => {
  let claudeOk = false;
  const h = harness({ providers: ["claude", "codex"], fetchImpl: async (url) =>
    claudeOk && String(url).includes("anthropic") ? json(claude()) : json({}, 500) });
  await h.activate();
  for (const delay of [120_000, 240_000, 480_000, 960_000, 1_800_000, 1_800_000]) {
    assert.equal(h.info().nextDueAt - h.clock.now, delay);
    await h.clock.advance(delay);
  }
  assert.equal(h.info().failures, 7);
  claudeOk = true;
  h.monitor.refreshNow();
  await flush();
  assert.equal(h.info().failures, 0);
  assert.equal(h.info("codex").failures, 8);
  assert.equal(h.info("codex").nextDueAt - h.clock.now, 1_800_000);
});

test("Retry-After survives interval changes, events, manual refresh and hide/re-show", async () => {
  let ok = false;
  const h = harness({ fetchImpl: async () => ok ? json(claude()) : json({}, 429, { "retry-after": "300" }) });
  await h.activate();
  h.monitor.setIntervalSeconds(1);
  h.monitor.requestProvider("claude");
  assert.deepEqual(h.monitor.refreshNow(), { status: "rate-limited", retryAt: START + 300_000 });
  h.monitor.setVisible(false);
  await h.clock.advance(100_000);
  h.monitor.setVisible(true);
  await h.clock.advance(199_999);
  assert.equal(h.calls.length, 1);
  assert.equal(h.info().failures, 1);
  ok = true;
  await h.clock.advance(1);
  assert.equal(h.calls.length, 2);
  assert.equal(h.info().failures, 0);
  assert.equal(h.info().retryAfterUntil, undefined);
});

test("429 and 503 Retry-After restore errors without cached usage after off/on or provider removal", async (t) => {
  for (const status of [429, 503]) for (const transition of ["off", "remove"] as const) {
    let ok = true;
    const h = harness({ fetchImpl: async () => ok ? json(claude()) : json({}, status, { "retry-after": "300" }) });
    await h.activate();
    assert.equal(h.state().kind, "ok");
    ok = false;
    assert.deepEqual(h.monitor.refreshNow(), { status: "started", count: 1 });
    await flush();
    const failed = h.state();
    assert.equal(failed.kind, "error");
    assert.equal(failed.lastSuccess?.windows[0].usedPercent, 25);
    const originalDeadline = START + 300_000;
    const code = status === 429 ? "rate-limited" : "http";
    assert.equal(h.info().retryAfterUntil, originalDeadline);
    if (transition === "off") h.monitor.setEnabled(false);
    else h.monitor.setProviders([]);
    assert.deepEqual(h.states.at(-1)?.providers, []);
    assert.equal(h.clock.size, 0);
    const reads = t.mock.method(fs, "readFileSync", () => { assert.fail("disabled credential read"); });
    syncBuiltinESMExports();
    try {
      h.monitor.requestProvider("claude");
      assert.equal(h.monitor.refreshNow().status, transition === "off" ? "off" : "empty");
      await h.clock.advance(100_000);
      assert.equal(reads.mock.callCount(), 0);
      assert.equal(h.calls.length, 2);
    } finally {
      reads.mock.restore();
      syncBuiltinESMExports();
    }
    if (transition === "off") h.monitor.setEnabled(true);
    else h.monitor.setProviders(["claude"]);
    const restored = { id: "claude", label: "Claude", kind: "error", code, status, retryAt: originalDeadline };
    assert.deepEqual(h.state(), restored);
    h.monitor.setIntervalSeconds(1);
    assert.deepEqual(h.state(), restored);
    h.monitor.requestProvider("claude");
    assert.equal(h.monitor.statusInfo().inFlight, 0);
    assert.deepEqual(h.info(), {
      id: "claude", kind: "error", code, failures: 0,
      retryAfterUntil: originalDeadline, nextDueAt: originalDeadline,
    });
    assert.deepEqual(h.monitor.refreshNow(), { status: "rate-limited", retryAt: originalDeadline });
    await h.clock.advance(199_999);
    assert.equal(h.calls.length, 2);
    ok = true;
    await h.clock.advance(1);
    assert.equal(h.calls.length, 3);
    assert.equal(h.state().kind, "ok");
    assert.equal(h.info().retryAfterUntil, undefined);
    h.monitor.dispose();
  }
});

test("long server waits use bounded timer steps without shortening the deadline", async () => {
  const h = harness({ fetchImpl: async () => json({}, 503, { "retry-after": "3600" }) });
  await h.activate();
  assert.equal(h.info().nextDueAt, START + 3_600_000);
  await h.clock.advance(1_800_000);
  assert.equal(h.calls.length, 1);
  assert.equal(h.info().retryAfterUntil, START + 3_600_000);
  assert.deepEqual(h.monitor.refreshNow(), { status: "rate-limited", retryAt: START + 3_600_000 });
  await h.clock.advance(1_799_999);
  assert.equal(h.calls.length, 1);
  await h.clock.advance(1);
  assert.equal(h.calls.length, 2);
  assert.ok(h.clock.delays.every((delay) => delay >= 0 && delay <= 1_800_000));
});

test("server deadlines that expire while off are discarded when entries are recreated", async () => {
  let ok = false;
  const h = harness({ fetchImpl: async () => ok ? json(claude()) : json({}, 429, { "retry-after": "300" }) });
  await h.activate();
  h.monitor.setEnabled(false);
  await h.clock.advance(300_000);
  assert.equal(h.calls.length, 1);
  ok = true;
  h.monitor.setEnabled(true);
  assert.equal(h.state().kind, "loading");
  assert.equal(h.info().retryAfterUntil, undefined);
  assert.equal(h.info().nextDueAt, h.clock.now);
  await h.clock.advance(0);
  assert.equal(h.calls.length, 2);
  assert.equal(h.state().kind, "ok");
});

test("manual refresh permits non-server retry while preserving failures and excludes rate-limited providers", async () => {
  const h = harness({ providers: ["claude", "codex"], fetchImpl: async (url) =>
    String(url).includes("anthropic") ? json({}, 429, { "retry-after": "300" }) : json({}, 500) });
  await h.activate();
  assert.deepEqual(h.monitor.refreshNow(), { status: "started", count: 1 });
  assert.deepEqual(h.monitor.refreshNow(), { status: "in-progress" });
  await flush();
  assert.equal(h.info().failures, 1);
  assert.equal(h.info("codex").failures, 2);
  assert.equal(h.calls.filter((call) => call.url.includes("anthropic")).length, 1);
  h.monitor.setProviders([]);
  assert.deepEqual(h.monitor.refreshNow(), { status: "empty" });
});

test("event refresh observes cooldown and failure backoff; re-show keeps the due date", async () => {
  let fail = false;
  const h = harness({ intervalSeconds: 600, fetchImpl: async () => fail ? json({}, 500) : json(claude()) });
  await h.activate();
  h.monitor.requestProvider("claude");
  h.monitor.requestProvider("codex");
  await h.clock.advance(29_999);
  h.monitor.requestProvider("claude");
  assert.equal(h.calls.length, 1);
  await h.clock.advance(1);
  fail = true;
  h.monitor.requestProvider("claude");
  await flush();
  assert.equal(h.calls.length, 2);
  h.monitor.setVisible(false);
  h.monitor.setVisible(true);
  await h.clock.advance(30_000);
  h.monitor.requestProvider("claude");
  assert.equal(h.calls.length, 2);
  assert.equal(h.info().nextDueAt, START + 1_230_000);
});

test("reset-due refresh observes cooldown and ignores stale server reset timestamps", async () => {
  const h = harness({ intervalSeconds: 600, fetchImpl: async () => json(claude(START + 10_000)) });
  await h.activate();
  assert.equal(h.info().nextDueAt, START + 30_000);
  await h.clock.advance(29_999);
  assert.equal(h.calls.length, 1);
  await h.clock.advance(1);
  assert.equal(h.calls.length, 2);
  await h.clock.advance(300_000);
  assert.equal(h.calls.length, 2);
});

test("allowlist removal aborts only that provider and re-adding cannot accept its old response", async () => {
  const removed = deferred<Response>();
  const replacement = deferred<Response>();
  const codex = deferred<Response>();
  let claudeRequests = 0;
  const h = harness({ providers: ["claude", "codex"], fetchImpl: async (url) =>
    (String(url) === CODEX_USAGE_URL ? codex : ++claudeRequests === 1 ? removed : replacement).promise });
  await h.activate();
  h.monitor.setProviders(["codex"]);
  assert.equal(h.calls[0].signal.aborted, true);
  assert.equal(h.calls[1].signal.aborted, false);
  h.monitor.setProviders(["codex", "claude"]);
  assert.equal(h.state().kind, "loading");
  await h.clock.advance(0);
  assert.equal(h.calls.length, 3);
  removed.resolve(json({}, 429, { "retry-after": "300" }));
  await flush();
  assert.equal(h.state().kind, "loading");
  assert.equal(h.info().retryAfterUntil, undefined);
  assert.equal(h.monitor.statusInfo().inFlight, 2);
  assert.equal(h.calls[2].signal.aborted, false);
  replacement.resolve(json(claude()));
  await flush();
  const state = h.state();
  assert.equal(state.kind, "ok");
  if (state.kind === "ok") assert.equal(state.windows[0].usedPercent, 25);
  assert.equal(h.monitor.statusInfo().inFlight, 1);
  codex.resolve(json({}, 401));
  await flush();
  assert.equal(h.monitor.statusInfo().inFlight, 0);
  assert.equal(h.state().kind, "ok");
  assert.equal(h.state("codex").kind, "expired");
});

test("missing, expired and unsupported credentials poll normally, while source errors back off", async () => {
  const h = harness({}, false);
  await h.activate();
  assert.equal(h.state().kind, "missing");
  save(join(h.runtime.agentDir, "auth.json"), { anthropic: { type: "oauth", access: SECRET, expires: START - 1 } });
  await h.clock.advance(60_000);
  assert.equal(h.state().kind, "expired");
  save(join(h.runtime.agentDir, "auth.json"), { "github-copilot": { type: "oauth", refresh: SECRET, enterpriseUrl: "https://enterprise.example" } });
  h.monitor.setProviders(["copilot"]);
  await h.clock.advance(0);
  assert.deepEqual(h.state("copilot"), { id: "copilot", label: "Copilot", kind: "error", code: "unsupported-source" });
  assert.equal(h.info("copilot").failures, 0);
  writeFileSync(join(h.runtime.agentDir, "auth.json"), "{broken", "utf8");
  await h.clock.advance(60_000);
  assert.equal(h.info("copilot").code, "source-read");
  assert.equal(h.info("copilot").failures, 1);
  assert.equal(h.info("copilot").nextDueAt - h.clock.now, 120_000);
  assert.equal(h.calls.length, 0);
});

test("errors retain last success and never expose secrets or paths through state or diagnostics", async (t) => {
  let fail = false;
  const h = harness({ fetchImpl: async () => { if (fail) throw new Error(SECRET); return json(claude()); } });
  await h.activate();
  fail = true;
  h.monitor.refreshNow();
  await flush();
  const state = h.state();
  assert.equal(state.kind, "error");
  if (state.kind === "error") assert.equal(state.lastSuccess?.windows[0].usedPercent, 25);
  t.mock.method(globalThis, "Headers", function () { throw new Error(SECRET); });
  h.monitor.refreshNow();
  await flush();
  assert.equal(h.info().failures, 2);
  const serialized = JSON.stringify([h.states, h.monitor.statusInfo()]);
  assert.equal(serialized.includes(SECRET), false);
  assert.equal(serialized.includes(h.runtime.home), false);
});
