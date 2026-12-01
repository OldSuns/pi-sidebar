import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";

import {
  CLAUDE_COST_URL,
  CLAUDE_MODELS_URL,
  GEMINI_MODELS_URL,
  keyRequest,
  keyUsageRequest,
  OPENAI_COSTS_URL,
  OPENAI_MODELS_URL,
  parseCostReport,
  writeKey,
} from "../src/quota/keys.ts";
import { QuotaMonitor } from "../src/quota/monitor.ts";
import type { QuotaProviderState, QuotaState } from "../src/state/snapshot.ts";

const NOW = Date.parse("2026-12-01T12:00:00Z");
const KEY = "sk-ant-admin-EXAMPLE-key-not-real-0000";
const OAUTH = "oauth-token-from-the-cli";

interface Call {
  readonly url: string;
  readonly headers: Record<string, string>;
}

function tempHome(): { home: string; agentDir: string } {
  const home = mkdtempSync(join(tmpdir(), "pi-sidebar-keyhome-"));
  const agentDir = mkdtempSync(join(tmpdir(), "pi-sidebar-keyagent-"));
  return { home, agentDir };
}

function claudeLogin(home: string): void {
  mkdirSync(join(home, ".claude"), { recursive: true });
  writeFileSync(join(home, ".claude", ".credentials.json"), JSON.stringify({ claudeAiOauth: { accessToken: OAUTH } }));
}

/** The monitor as a one-shot: refresh once, resolve with the state it emitted, dispose after. */
function refresh(
  dirs: { home: string; agentDir: string },
  routes: (url: string) => { status?: number; body?: unknown; fail?: boolean } = () => ({ body: {} }),
): Promise<{ state: QuotaState; calls: Call[] }> {
  const calls: Call[] = [];
  return new Promise((resolve, reject) => {
    const monitor: QuotaMonitor = new QuotaMonitor({
      refreshSeconds: 900,
      home: dirs.home,
      agentDir: dirs.agentDir,
      now: () => NOW,
      onState: (state) => {
        monitor.dispose();
        resolve({ state, calls });
      },
      fetchImpl: async (input, init) => {
        const url = String(input);
        calls.push({ url, headers: { ...(init?.headers as Record<string, string>) } });
        const route = routes(url);
        if (route.fail === true) throw new Error("network down");
        const status = route.status ?? 200;
        return {
          ok: status >= 200 && status < 300,
          status,
          json: async () => route.body ?? {},
        } as unknown as Response;
      },
    });
    monitor.refresh();
    setTimeout(() => reject(new Error("the monitor never reported")), 2_000);
  });
}

function byId(state: QuotaState, id: string): QuotaProviderState {
  assert.equal(state.kind, "ok");
  if (state.kind !== "ok") throw new Error("unreachable");
  const provider = state.providers.find((entry) => entry.id === id);
  assert.ok(provider, `${id} is missing from the state`);
  return provider;
}

function withKeys<T>(dir: string, run: () => T): T {
  const previous = process.env.PI_SIDEBAR_KEYS;
  process.env.PI_SIDEBAR_KEYS = join(dir, "keys.json");
  try {
    return run();
  } finally {
    if (previous === undefined) delete process.env.PI_SIDEBAR_KEYS;
    else process.env.PI_SIDEBAR_KEYS = previous;
  }
}

test("validation calls the vendor's model list with the right header and no OAuth beta flag", () => {
  const claude = keyRequest("claude", KEY);
  assert.equal(claude?.url.includes(CLAUDE_MODELS_URL), true);
  assert.equal(claude?.headers["x-api-key"], KEY);
  assert.equal(claude?.headers["anthropic-version"], "2023-06-01");
  assert.equal(claude?.headers["anthropic-beta"], undefined);

  const codex = keyRequest("codex", KEY);
  assert.equal(codex?.url.includes(OPENAI_MODELS_URL), true);
  assert.equal(codex?.headers.authorization, `Bearer ${KEY}`);

  const gemini = keyRequest("gemini", "AIzaExample");
  assert.equal(gemini?.url.includes(GEMINI_MODELS_URL), true);
  assert.equal(gemini?.url.includes("key=AIzaExample"), true);

  assert.equal(keyRequest("copilot", KEY), undefined);
  assert.equal(keyRequest("opencode", KEY), undefined);
});

test("only the two vendors with a cost endpoint get a spend request", () => {
  const claude = keyUsageRequest("claude", KEY, NOW);
  assert.equal(claude?.url.includes(CLAUDE_COST_URL), true);
  assert.equal(claude?.url.includes("bucket_width=1d"), true);
  assert.equal(claude?.headers["x-api-key"], KEY);

  const codex = keyUsageRequest("codex", KEY, NOW);
  assert.equal(codex?.url.includes(OPENAI_COSTS_URL), true);
  assert.equal(codex?.url.includes(`start_time=${Math.floor((NOW - 30 * 86_400_000) / 1_000)}`), true);
  assert.equal(codex?.headers.authorization, `Bearer ${KEY}`);

  assert.equal(keyUsageRequest("gemini", "AIzaExample", NOW), undefined);
  assert.equal(keyUsageRequest("copilot", KEY, NOW), undefined);
});

test("a cost report sums into one amount, per vendor shape, and an odd body is not trusted", () => {
  const anthropic = {
    data: [
      { results: [{ amount: "1.50", currency: "USD" }, { amount: "2.25", currency: "usd" }] },
      { results: [{ amount: "0.37", currency: "USD" }] },
    ],
  };
  assert.deepEqual(parseCostReport("claude", anthropic), { amount: 4.12, currency: "USD" });

  const openai = {
    data: [{ results: [{ amount: { value: 3, currency: "usd" } }] }, { results: [{ amount: { value: 1.12, currency: "usd" } }] }],
  };
  assert.deepEqual(parseCostReport("codex", openai), { amount: 4.12, currency: "USD" });

  assert.equal(parseCostReport("claude", { data: [{ results: [] }] }), undefined);
  assert.equal(parseCostReport("claude", "not a report"), undefined);
  assert.equal(parseCostReport("codex", { data: [{ results: [{ amount: "free" }] }] }), undefined);
});

test("two currencies are not added together", () => {
  const mixed = {
    data: [{ results: [{ amount: "1.00", currency: "USD" }, { amount: "9.00", currency: "EUR" }] }],
  };
  assert.deepEqual(parseCostReport("claude", mixed), { amount: 1, currency: "USD" });
});

test("a CLI login wins over a stored key, and answers exactly once", async () => {
  const dirs = tempHome();
  claudeLogin(dirs.home);
  await withKeys(dirs.agentDir, async () => {
    writeKey({ agentDir: dirs.agentDir }, "claude", KEY);
    const { state, calls } = await refresh(dirs, () => ({ body: { five_hour: { utilization: 42 } } }));
    const claude = byId(state, "claude");
    assert.equal(claude.kind, "ok");
    assert.equal(calls.length, 1);
    assert.equal(calls[0]?.headers.authorization, `Bearer ${OAUTH}`);
    assert.equal(calls[0]?.headers["x-api-key"], undefined);
    if (claude.kind === "ok") assert.equal(claude.via, undefined);
  });
});

test("a stored key answers where no login exists, and reports spend", async () => {
  const dirs = tempHome();
  await withKeys(dirs.agentDir, async () => {
    writeKey({ agentDir: dirs.agentDir }, "codex", KEY);
    const { state, calls } = await refresh(dirs, (url) =>
      url.includes("costs") ? { body: { data: [{ results: [{ amount: { value: 4.12, currency: "usd" } }] }] } } : { body: {} },
    );
    const codex = byId(state, "codex");
    assert.equal(calls.length, 1);
    assert.equal(calls[0]?.url.includes(OPENAI_COSTS_URL), true);
    assert.equal(calls[0]?.headers.authorization, `Bearer ${KEY}`);
    if (codex.kind !== "ok") throw new Error("codex should be ok");
    assert.equal(codex.via, "key");
    assert.deepEqual(codex.windows, []);
    assert.deepEqual(codex.spend, { amount: 4.12, currency: "USD" });
    assert.equal(JSON.stringify(state).includes(KEY), false);
  });
});

test("a key with no usage endpoint costs no request and says so", async () => {
  const dirs = tempHome();
  await withKeys(dirs.agentDir, async () => {
    writeKey({ agentDir: dirs.agentDir }, "gemini", "AIzaExample");
    const { state, calls } = await refresh(dirs);
    const gemini = byId(state, "gemini");
    assert.equal(calls.length, 0);
    if (gemini.kind !== "ok") throw new Error("gemini should be ok");
    assert.equal(gemini.note, "no usage API");
    assert.deepEqual(gemini.windows, []);
  });
});

test("a personal key that may not read organization cost is a note, not a failure", async () => {
  const dirs = tempHome();
  await withKeys(dirs.agentDir, async () => {
    writeKey({ agentDir: dirs.agentDir }, "claude", KEY);
    const { state } = await refresh(dirs, () => ({ status: 403, body: { error: "forbidden" } }));
    const claude = byId(state, "claude");
    if (claude.kind !== "ok") throw new Error("claude should be ok");
    assert.equal(claude.note, "no usage API");
  });
});

test("a 401 on the cost endpoint is the not-an-admin-key signal, not a rejection", async () => {
  const dirs = tempHome();
  await withKeys(dirs.agentDir, async () => {
    writeKey({ agentDir: dirs.agentDir }, "codex", KEY);
    const { state } = await refresh(dirs, () => ({ status: 401, body: {} }));
    const codex = byId(state, "codex");
    if (codex.kind !== "ok") throw new Error("codex should be ok");
    assert.equal(codex.note, "no usage API");
  });
});

test("a request that fails for another reason is an error row without the key", async () => {
  const dirs = tempHome();
  await withKeys(dirs.agentDir, async () => {
    writeKey({ agentDir: dirs.agentDir }, "claude", KEY);
    const { state } = await refresh(dirs, () => ({ fail: true }));
    const claude = byId(state, "claude");
    if (claude.kind !== "error") throw new Error("claude should be an error");
    assert.equal(claude.message, "network down");
    assert.equal(JSON.stringify(state).includes(KEY), false);
  });
});

test("with no login and no key a provider is simply missing", async () => {
  const dirs = tempHome();
  const { state, calls } = await withKeys(dirs.agentDir, () => refresh(dirs));
  assert.equal(calls.length, 0);
  const claude = byId(state, "claude");
  assert.equal(claude.kind, "missing");
});
