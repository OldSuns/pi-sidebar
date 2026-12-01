import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { test } from "node:test";

import { OPENCODE_BALANCE_URL, OPENCODE_GO_USAGE_URL } from "../src/quota/opencode.ts";
import {
  authSources,
  CLAUDE_USAGE_URL,
  CODEX_USAGE_URL,
  geminiProject,
  GEMINI_PROJECT_URL,
  parseClaudeUsage,
  parseCodexUsage,
  parseCopilotUsage,
  parseGeminiUsage,
  parseUsage,
  PROVIDER_LABELS,
  usageRequest,
  type QuotaCredential,
} from "../src/quota/providers.ts";
import { QuotaMonitor } from "../src/quota/monitor.ts";
import type { QuotaState, SidebarSnapshot } from "../src/state/snapshot.ts";
import { buildPanel } from "../src/ui/panels.ts";
import { bodyRows } from "../src/ui/sidebar.ts";
import { sampleSnapshot, testView } from "./helpers.ts";

const NOW = Date.parse("2026-10-28T12:00:00Z");

/** A home directory signed in to nothing, plus Pi's own agent directory. */
function emptyHome(): { home: string; agentDir: string } {
  const root = mkdtempSync(join(tmpdir(), "pi-sidebar-quota-"));
  const home = join(root, "home");
  const agentDir = join(root, "agent");
  mkdirSync(home, { recursive: true });
  mkdirSync(agentDir, { recursive: true });
  return { home, agentDir };
}

function writeAuth(home: string, path: string, value: unknown): void {
  const file = join(home, path);
  mkdirSync(join(file, ".."), { recursive: true });
  writeFileSync(file, JSON.stringify(value));
}

const credential = (overrides: Partial<QuotaCredential> = {}): QuotaCredential => ({
  id: "claude",
  vendor: "claude",
  label: PROVIDER_LABELS.claude,
  token: "test-token",
  ...overrides,
});

/** Run one refresh and hand back what the panel would draw. */
function collectOnce(options: { home: string; agentDir: string; fetchImpl?: typeof fetch; now?: () => number }): Promise<QuotaState> {
  return new Promise((resolve) => {
    const monitor: QuotaMonitor = new QuotaMonitor({
      refreshSeconds: 900,
      home: options.home,
      agentDir: options.agentDir,
      ...(options.fetchImpl === undefined ? {} : { fetchImpl: options.fetchImpl }),
      ...(options.now === undefined ? {} : { now: options.now }),
      onState: (state) => {
        monitor.dispose();
        resolve(state);
      },
    });
    monitor.refresh();
  });
}

const jsonResponse = (body: unknown, status = 200): Response =>
  new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });

test("auth files are looked up where each CLI and Pi keep them", () => {
  const sources = authSources("/home/me", "/home/me/.pi/agent");
  assert.deepEqual(
    sources.map((source) => [source.id, source.file]),
    [
      ["claude", "/home/me/.claude/.credentials.json"],
      ["claude", "/home/me/.pi/agent/auth.json"],
      ["codex", "/home/me/.codex/auth.json"],
      ["gemini", "/home/me/.gemini/oauth_creds.json"],
      ["gemini", "/home/me/.pi/agent/auth.json"],
      ["copilot", "/home/me/.config/github-copilot/hosts.json"],
      ["copilot", "/home/me/.pi/agent/auth.json"],
      ["opencode", "/home/me/.local/share/opencode/auth.json"],
    ],
  );
});

test("a Claude login made through Pi is read from Pi's auth file", () => {
  const { home, agentDir } = emptyHome();
  writeAuth(agentDir, "auth.json", { anthropic: { type: "oauth", access: "pi-token", expires: NOW + 60_000 } });
  const claude = authSources(home, agentDir).find((source) => source.id === "claude" && source.file.endsWith("auth.json"));
  assert.ok(claude);
  const parsed = (JSON.parse(JSON.stringify({ anthropic: { type: "oauth", access: "pi-token", expires: NOW + 60_000 } })) as unknown);
  assert.equal(claude.extract(parsed)?.token, "pi-token");
});

test("an OpenCode OAuth entry reports under OpenCode and queries its vendor", () => {
  const { home, agentDir } = emptyHome();
  writeAuth(home, ".local/share/opencode/auth.json", { anthropic: { type: "oauth", access: "oc-token", expires: NOW + 60_000 } });
  const source = authSources(home, agentDir).find((entry) => entry.id === "opencode");
  assert.ok(source);
  const found = source.extract(JSON.parse(JSON.stringify({ anthropic: { type: "oauth", access: "oc-token", expires: NOW + 60_000 } })));
  assert.deepEqual(found, { token: "oc-token", vendor: "claude", expiresAt: NOW + 60_000 });
});

test("Claude usage becomes a 5h and a 7d window", () => {
  const parsed = parseClaudeUsage({
    five_hour: { utilization: 62.4, resets_at: "2026-10-28T14:00:00Z" },
    seven_day: { utilization: 41 },
    subscription_type: "max",
  });
  assert.deepEqual(parsed, {
    plan: "max",
    windows: [
      { label: "5h", usedPercent: 62, resetsAt: Date.parse("2026-10-28T14:00:00Z") },
      { label: "7d", usedPercent: 41 },
    ],
  });
});

test("Claude extra usage is a percentage of the monthly limit", () => {
  const parsed = parseClaudeUsage({ extra_usage: { used_credits: 5, monthly_limit: 20 } });
  assert.deepEqual(parsed, { windows: [{ label: "extra", usedPercent: 25 }] });
});

test("Claude usage with nothing recognisable parses to nothing", () => {
  assert.equal(parseClaudeUsage({ five_hour: {} }), undefined);
  assert.equal(parseClaudeUsage("nope"), undefined);
});

test("Codex window labels come from the window length", () => {
  const parsed = parseCodexUsage({
    plan_type: "plus",
    rate_limit: {
      primary_window: { used_percent: 18, limit_window_seconds: 18_000 },
      secondary_window: { used_percent: 41, limit_window_seconds: 604_800 },
    },
    code_review_rate_limit: { primary_window: { used_percent: 0, limit_window_seconds: 86_400 } },
  });
  assert.deepEqual(parsed, {
    plan: "plus",
    windows: [
      { label: "5h", usedPercent: 18 },
      { label: "7d", usedPercent: 41 },
      { label: "review", usedPercent: 0 },
    ],
  });
});

test("Codex credits without a percent are not a quota window", () => {
  assert.equal(parseCodexUsage({ credits: { has_credits: true, balance: 12 } }), undefined);
});

test("Gemini buckets keep the tightest model of each tier", () => {
  const parsed = parseGeminiUsage({
    buckets: [
      { modelId: "gemini-2.5-pro", remainingFraction: 0.9, resetTime: "2026-10-29T00:00:00Z" },
      { modelId: "gemini-2.5-pro-preview", remainingFraction: 0.25 },
      { modelId: "gemini-2.5-flash", remainingFraction: 0.75 },
    ],
  });
  assert.deepEqual(parsed, {
    windows: [
      { label: "pro", usedPercent: 75 },
      { label: "flash", usedPercent: 25 },
    ],
  });
});

test("Gemini project ids are read from both shapes loadCodeAssist returns", () => {
  assert.equal(geminiProject({ cloudaicompanionProject: "proj-1" }), "proj-1");
  assert.equal(geminiProject({ cloudaicompanionProject: { id: "proj-2" } }), "proj-2");
  assert.equal(geminiProject({}), undefined);
});

test("Copilot reports remaining premium requests as used", () => {
  const parsed = parseCopilotUsage({
    copilot_plan: "individual",
    quota_snapshots: { premium_interactions: { percent_remaining: 70 } },
    quota_reset_date: "2026-11-01",
  });
  assert.deepEqual(parsed, {
    plan: "individual",
    windows: [{ label: "premium", usedPercent: 30, resetsAt: Date.parse("2026-11-01T00:00:00Z") }],
  });
});

test("parseUsage dispatches by vendor", () => {
  assert.deepEqual(parseUsage("claude", { five_hour: { utilization: 10 } })?.windows, [{ label: "5h", usedPercent: 10 }]);
  assert.equal(parseUsage("opencode", { five_hour: { utilization: 10 } }), undefined);
});

test("requests carry the provider's own headers and never the raw token shape", () => {
  const claude = usageRequest(credential());
  assert.ok(claude);
  assert.equal(claude.url, CLAUDE_USAGE_URL);
  assert.equal(claude.headers.authorization, "Bearer test-token");
  assert.equal(claude.headers["anthropic-beta"], "oauth-2025-04-20");

  const codex = usageRequest(credential({ id: "codex", vendor: "codex", accountId: "acct" }));
  assert.deepEqual(codex?.headers["chatgpt-account-id"], "acct");
  assert.equal(codex?.headers.authorization, "Bearer test-token");

  const copilot = usageRequest(credential({ id: "copilot", vendor: "copilot" }));
  assert.equal(copilot?.headers.authorization, "token test-token");

  const gemini = usageRequest(credential({ id: "gemini", vendor: "gemini" }));
  assert.equal(gemini?.url, GEMINI_PROJECT_URL);
});

test("no auth files means no requests at all", async () => {
  const { home, agentDir } = emptyHome();
  let calls = 0;
  const state = await collectOnce({
    home,
    agentDir,
    fetchImpl: async () => {
      calls += 1;
      return jsonResponse({});
    },
  });
  assert.equal(calls, 0);
  assert.equal(state.kind, "ok");
  assert.deepEqual(
    state.kind === "ok" ? state.providers.map((provider) => provider.kind) : [],
    ["missing", "missing", "missing", "missing", "missing"],
  );
});

test("a signed-in Claude account is read once and becomes a row", async () => {
  const { home, agentDir } = emptyHome();
  writeAuth(home, ".claude/.credentials.json", { claudeAiOauth: { accessToken: "cc-token", expiresAt: Date.now() + 60_000 } });
  const seen: { url: string; headers: Headers }[] = [];
  const state = await collectOnce({
    home,
    agentDir,
    fetchImpl: async (input, init) => {
      seen.push({ url: String(input), headers: new Headers(init?.headers) });
      return jsonResponse({ five_hour: { utilization: 61 }, seven_day: { utilization: 12 } });
    },
  });
  assert.equal(seen.length, 1);
  assert.equal(seen[0]?.url, CLAUDE_USAGE_URL);
  assert.equal(seen[0]?.headers.get("authorization"), "Bearer cc-token");
  const claude = state.kind === "ok" ? state.providers.find((provider) => provider.id === "claude") : undefined;
  assert.equal(claude?.kind, "ok");
  assert.deepEqual(claude?.kind === "ok" ? claude.windows : [], [
    { label: "5h", usedPercent: 61 },
    { label: "7d", usedPercent: 12 },
  ]);
});

test("a rejected token shows sign in again instead of the token", async () => {
  const { home, agentDir } = emptyHome();
  writeAuth(home, ".claude/.credentials.json", { claudeAiOauth: { accessToken: "stale-token" } });
  const state = await collectOnce({ home, agentDir, fetchImpl: async () => new Response("{}", { status: 401 }) });
  const claude = state.kind === "ok" ? state.providers.find((provider) => provider.id === "claude") : undefined;
  assert.equal(claude?.kind, "error");
  assert.equal(claude?.kind === "error" ? claude.message : "", "sign in again");
  assert.ok(!JSON.stringify(state).includes("stale-token"));
});

test("an expired token is reported without a request", async () => {
  const { home, agentDir } = emptyHome();
  writeAuth(home, ".claude/.credentials.json", { claudeAiOauth: { accessToken: "old", expiresAt: NOW - 1_000 } });
  let calls = 0;
  const state = await collectOnce({
    home,
    agentDir,
    now: () => NOW,
    fetchImpl: async () => {
      calls += 1;
      return jsonResponse({ five_hour: { utilization: 1 } });
    },
  });
  assert.equal(calls, 0);
  const claude = state.kind === "ok" ? state.providers.find((provider) => provider.id === "claude") : undefined;
  assert.equal(claude?.kind, "expired");
});

test("a network failure is one provider's row, not the whole panel", async () => {
  const { home, agentDir } = emptyHome();
  writeAuth(home, ".claude/.credentials.json", { claudeAiOauth: { accessToken: "cc-token" } });
  writeAuth(home, ".codex/auth.json", { tokens: { access_token: "cx-token" } });
  const state = await collectOnce({
    home,
    agentDir,
    fetchImpl: async (input) => {
      if (String(input) === CLAUDE_USAGE_URL) throw new Error("getaddrinfo ENOTFOUND api.anthropic.com");
      return jsonResponse({ plan_type: "plus", rate_limit: { primary_window: { used_percent: 20, limit_window_seconds: 18_000 } } });
    },
  });
  const providers = state.kind === "ok" ? state.providers : [];
  assert.equal(providers.find((provider) => provider.id === "claude")?.kind, "error");
  assert.equal(providers.find((provider) => provider.id === "codex")?.kind, "ok");
});

test("refresh after dispose does not report again", async () => {
  const { home, agentDir } = emptyHome();
  let reported = 0;
  const monitor = new QuotaMonitor({
    refreshSeconds: 900,
    home,
    agentDir,
    fetchImpl: async () => jsonResponse({}),
    onState: () => {
      reported += 1;
    },
  });
  monitor.dispose();
  monitor.refresh();
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(reported, 0);
});

test("becoming visible while stale refreshes immediately", async () => {
  const { home, agentDir } = emptyHome();
  writeAuth(home, ".codex/auth.json", { tokens: { access_token: "cx-token" } });
  const state = await new Promise<QuotaState>((resolve) => {
    const monitor: QuotaMonitor = new QuotaMonitor({
      refreshSeconds: 900,
      home,
      agentDir,
      fetchImpl: async () => jsonResponse({ plan_type: "plus", rate_limit: { primary_window: { used_percent: 20, limit_window_seconds: 18_000 } } }),
      onState: (next) => {
        monitor.dispose();
        resolve(next);
      },
    });
    monitor.setActive(true);
  });
  const codex = state.kind === "ok" ? state.providers.find((provider) => provider.id === "codex") : undefined;
  assert.equal(codex?.kind, "ok");
});

test("the QUOTA panel names the provider and percent at both widths", () => {
  const snapshot = sampleSnapshot();
  const view = testView({ panels: { usage: true, quota: true, activity: true, git: true, tools: true, workspace: true } });
  const normal = buildPanel("quota", snapshot, view, "normal", 31)
    .rows.map((line) => line.segs.map((part) => part.text).join(""))
    .join("\n");
  assert.match(normal, /Claude/);
  assert.match(normal, /5H .*62% used/, "the window label leads its own row");
  assert.match(normal, /7D .*41% used/, "a second window keeps its own row");
  assert.match(normal, /max/);
  assert.match(normal, /sign in again/);
  // Windows of different lengths still start their bars in the same column.
  const bars = normal.split("\n").filter((line) => /^ {3}(5H|7D|30D) /.test(line));
  assert.equal(new Set(bars.map((line) => line.search(/[^ ] /))).size, 1, "bar column is shared");

  const compact = buildPanel("quota", snapshot, view, "compact", 26)
    .rows.map((line) => line.segs.map((part) => part.text).join(""))
    .join("\n");
  assert.match(compact, /5H .*62% used/);
  assert.match(compact, /7D .*41% used/, "no window is dropped at 28 columns");
});

test("an unused account list says so instead of drawing empty rows", () => {
  const snapshot = sampleSnapshot({
    quota: { kind: "ok", at: 0, providers: [{ id: "claude", label: "Claude", kind: "missing" }] },
  });
  const text = buildPanel("quota", snapshot, testView(), "normal", 31)
    .rows.map((line) => line.segs.map((part) => part.text).join(""))
    .join("\n");
  assert.match(text, /no provider auth found/);
});

test("the QUOTA panel appears between usage and activity", () => {
  const snapshot = sampleSnapshot();
  const view = testView({
    panels: { usage: true, quota: true, activity: true, git: true, tools: true, workspace: true },
  });
  const titles = bodyRows(snapshot, view, "normal", 35).map((line) => line.segs.map((part) => part.text).join(""));
  const quotaAt = titles.findIndex((line) => line.includes("QUOTA"));
  const usageAt = titles.findIndex((line) => line.includes("USAGE"));
  const activityAt = titles.findIndex((line) => line.includes("ACTIVITY"));
  assert.ok(quotaAt > usageAt, "quota comes after usage");
  assert.ok(quotaAt < activityAt, "quota comes before activity");
});

test("a key that reports spend is a money row at both widths, with 30d only where it fits", () => {
  const snapshot = sampleSnapshot({
    quota: {
      kind: "ok",
      at: 0,
      providers: [{ id: "claude", label: "Claude", kind: "ok", windows: [], via: "key", spend: { amount: 4.12, currency: "USD" } }],
    },
  });
  const width = (tier: "normal" | "compact", columns: number): string =>
    buildPanel("quota", snapshot, testView(), tier, columns)
      .rows.map((line) => line.segs.map((part) => part.text).join(""))
      .join("\n");
  const normal = width("normal", 31);
  assert.match(normal, /✓ Claude/);
  assert.match(normal, /\$4\.12 · 30d/);
  const compact = width("compact", 26);
  assert.match(compact, /\$4\.12/);
  assert.doesNotMatch(compact, /30d/);
  for (const line of [normal, compact]) {
    for (const row of line.split("\n")) assert.ok(row.length <= (line === normal ? 31 : 26), `too wide: ${row}`);
  }
});

test("a key with no usage API is a named row, not a percentage", () => {
  const snapshot = sampleSnapshot({
    quota: {
      kind: "ok",
      at: 0,
      providers: [
        { id: "gemini", label: "Gemini", kind: "ok", windows: [], via: "key", note: "no usage API" },
        { id: "codex", label: "Codex", kind: "ok", windows: [], via: "key" },
      ],
    },
  });
  const text = buildPanel("quota", snapshot, testView(), "normal", 31)
    .rows.map((line) => line.segs.map((part) => part.text).join(""))
    .join("\n");
  assert.match(text, /✓ Gemini/);
  assert.match(text, /no usage API/);
  assert.match(text, /✓ Codex/);
});

test("the ascii glyph set replaces the key row's marks too", () => {
  const snapshot = sampleSnapshot({
    quota: {
      kind: "ok",
      at: 0,
      providers: [{ id: "claude", label: "Claude", kind: "ok", windows: [], via: "key", spend: { amount: 12.5, currency: "EUR" } }],
    },
  });
  const text = buildPanel("quota", snapshot, testView({}, "ascii"), "normal", 31)
    .rows.map((line) => line.segs.map((part) => part.text).join(""))
    .join("\n");
  assert.match(text, /12\.50 EUR/);
  assert.doesNotMatch(text, /✓/);
});

/** OpenCode 2's file, where its own runtime keeps it: <home>/.local/share/opencode/opencode.db. */
function openCodeDatabase(home: string, rows: readonly { integration: string; access: string; expires?: number; orgID?: string }[]): void {
  const dir = join(home, ".local", "share", "opencode");
  mkdirSync(dir, { recursive: true });
  const db = new DatabaseSync(join(dir, "opencode.db"));
  db.exec(
    "CREATE TABLE credential (id TEXT PRIMARY KEY, integration_id TEXT, label TEXT, value TEXT, active INTEGER NOT NULL DEFAULT 1, time_created INTEGER NOT NULL DEFAULT 0, time_updated INTEGER NOT NULL DEFAULT 0)",
  );
  const insert = db.prepare(
    "INSERT INTO credential (id, integration_id, label, value, active, time_created, time_updated) VALUES (?, ?, 'Personal', ?, 1, 0, ?)",
  );
  rows.forEach((row, index) => {
    const value = JSON.stringify({
      type: "oauth",
      access: row.access,
      ...(row.expires === undefined ? {} : { expires: row.expires }),
      metadata: row.orgID === undefined ? {} : { orgID: row.orgID },
    });
    insert.run(`c${index}`, row.integration, value, index);
  });
  db.close();
}

test("OpenCode 2's database wins over a CLI file and reports its console balance", async () => {
  const { home, agentDir } = emptyHome();
  writeAuth(home, ".claude/.credentials.json", { claudeAiOauth: { accessToken: "file-token", expiresAt: Date.now() + 60_000 } });
  openCodeDatabase(home, [
    { integration: "anthropic", access: "db-token" },
    { integration: "opencode", access: "zen-token", orgID: "org-9" },
  ]);
  const seen: { url: string; headers: Headers }[] = [];
  const state = await collectOnce({
    home,
    agentDir,
    fetchImpl: async (input, init) => {
      const url = String(input);
      seen.push({ url, headers: new Headers(init?.headers) });
      if (url === OPENCODE_BALANCE_URL) return jsonResponse({ billingMode: "prepaid", balanceMicroCents: "0", availableMicroCents: "1234000000" });
      return jsonResponse({ five_hour: { utilization: 61 }, seven_day: { utilization: 12 } });
    },
  });

  const claude = state.kind === "ok" ? state.providers.find((provider) => provider.id === "claude") : undefined;
  assert.equal(claude?.kind, "ok");
  assert.equal(seen.find((call) => call.url === CLAUDE_USAGE_URL)?.headers.get("authorization"), "Bearer db-token");

  const zen = state.kind === "ok" ? state.providers.find((provider) => provider.id === "opencode") : undefined;
  assert.equal(zen?.kind, "ok");
  assert.deepEqual(zen?.kind === "ok" ? zen.balance : undefined, { amount: 12.34, currency: "USD" });
  assert.deepEqual(zen?.kind === "ok" ? zen.windows : undefined, []);

  const balanceCall = seen.find((call) => call.url === OPENCODE_BALANCE_URL);
  assert.equal(balanceCall?.headers.get("authorization"), "Bearer zen-token");
  assert.equal(balanceCall?.headers.get("x-org-id"), "org-9");
  // The file token is in memory but was not used: the database row won.
  assert.equal(seen.filter((call) => call.headers.get("authorization") === "Bearer file-token").length, 0);
});

test("an expired OpenCode login is a sign-in row, not a request", async () => {
  const { home, agentDir } = emptyHome();
  openCodeDatabase(home, [{ integration: "openai", access: "stale", expires: Date.now() - 1_000 }]);
  const seen: string[] = [];
  const state = await collectOnce({
    home,
    agentDir,
    fetchImpl: async (input) => {
      seen.push(String(input));
      return jsonResponse({});
    },
  });
  const codex = state.kind === "ok" ? state.providers.find((provider) => provider.id === "codex") : undefined;
  assert.equal(codex?.kind, "expired");
  assert.equal(seen.includes(CODEX_USAGE_URL), false);
});

test("a console balance is a money row at both widths", () => {
  const snapshot = sampleSnapshot({
    quota: {
      kind: "ok",
      at: 0,
      providers: [{ id: "opencode", label: "OpenCode", kind: "ok", windows: [], balance: { amount: 12.34, currency: "USD" } }],
    },
  });
  const text = (columns: number): string =>
    buildPanel("quota", snapshot, testView(), columns === 31 ? "normal" : "compact", columns)
      .rows.map((line) => line.segs.map((part) => part.text).join(""))
      .join("\n");
  assert.match(text(31), /OpenCode/);
  assert.match(text(31), /\$12\.34 left/);
  assert.match(text(26), /\$12\.34 left/, "the word left survives the narrow width");
});

/** Rows of the QUOTA panel as plain text, one string per row. */
function quotaRows(quota: SidebarSnapshot["quota"], view: ReturnType<typeof testView>, columns: number): string[] {
  return buildPanel("quota", sampleSnapshot({ quota }), view, columns >= 31 ? "normal" : "compact", columns - 2).rows.map((line) =>
    line.segs.map((part) => part.text).join(""),
  );
}

const windowed = (usedPercent: number): SidebarSnapshot["quota"] => ({
  kind: "ok",
  at: 0,
  providers: [{ id: "claude", label: "Claude", kind: "ok", plan: "max", windows: [{ label: "5h", usedPercent }] }],
});

test("the percent setting prints the consumed share or what is left, and the bar follows the number (D-19)", () => {
  // Track and fill share a glyph; the role is what tells them apart.
  const barCells = (view: ReturnType<typeof testView>): { filled: number; total: number } => {
    const segs = buildPanel("quota", sampleSnapshot({ quota: windowed(30) }), view, "normal", 34).rows[1]?.segs ?? [];
    const percentAt = segs.findIndex((part) => /% (used|left)/.test(part.text));
    const cells = segs.slice(2, percentAt < 0 ? undefined : percentAt); // past the indent and the label
    const width = (parts: typeof cells): number => parts.reduce((sum, part) => sum + part.text.length, 0);
    return { filled: width(cells.filter((part) => part.role !== "track")), total: width(cells) };
  };
  const used = barCells(testView());
  assert.equal(used.total, 12, "a dozen cells at 36 columns");
  assert.ok(used.filled >= 3 && used.filled <= 4, `30% fills three or four: ${used.filled}`);

  const left = barCells(testView({ quotaPercent: "left" }));
  assert.equal(left.total, used.total, "the same bar, the other side of it");
  assert.ok(left.filled > used.filled, `70% left fills more than 30%: ${left.filled} > ${used.filled}`);

  const usedText = quotaRows(windowed(30), testView(), 36)[1] ?? "";
  assert.match(usedText, /5H .*30% used/);
  assert.match(quotaRows(windowed(30), testView({ quotaPercent: "left" }), 36)[1] ?? "", /5H .*70% left/);
});

test("a colour follows the share used, whichever side the number prints", () => {
  const view = testView({ quotaPercent: "left", warnPercent: 70, dangerPercent: 85 });
  const [head, rowText] = quotaRows(windowed(80), view, 36);
  assert.match(rowText ?? "", /20% left/);
  // 80% consumed is a warning even though the row prints 20.
  const panel = buildPanel("quota", sampleSnapshot({ quota: windowed(80) }), view, "normal", 34);
  const role = panel.rows[1]?.segs.find((part) => part.text.includes("% left"))?.role;
  assert.equal(role, "warn");
  assert.match(head ?? "", /Claude/);
});

test("providers are separated by one blank row, never before the first (D-19)", () => {
  const rows = quotaRows(
    {
      kind: "ok",
      at: 0,
      providers: [
        { id: "claude", label: "Claude", kind: "ok", windows: [{ label: "5h", usedPercent: 10 }] },
        { id: "codex", label: "Codex", kind: "ok", windows: [{ label: "5h", usedPercent: 20 }, { label: "7d", usedPercent: 30 }] },
      ],
    },
    testView(),
    36,
  );
  assert.deepEqual(
    rows.map((text) => text.trim().split(" ")[0] ?? ""),
    ["✓", "5H", "", "✓", "5H", "7D"],
    "one heading and its windows, then a blank row",
  );
});

test("a window is a row of its own, with label, bar, percent and reset", () => {
  const at = Date.now() + 3 * 3600_000;
  const rows = quotaRows(
    { kind: "ok", at: 0, providers: [{ id: "claude", label: "Claude", kind: "ok", windows: [{ label: "5h", usedPercent: 50, resetsAt: at }, { label: "7d", usedPercent: 90 }] }] },
    testView(),
    36,
  );
  assert.match((rows[1] ?? "").trimEnd(), /^ {3}5H [█▉▊▋▌▍▎▏]+ 50% used +3h$/, "short reset when the bar needs the cells");
  assert.match((rows[2] ?? "").trimEnd(), /^ {3}7D [█▉▊▋▌▍▎▏]+ 90% used$/, "no reset, no trailing text");
});

test("an OpenCode Go subscription is read as three windows, not as a balance", async () => {
  const { home, agentDir } = emptyHome();
  openCodeDatabase(home, [{ integration: "opencode", access: "go-token", orgID: "org-7" }]);
  const resetsAt = new Date(Date.now() + 3 * 3600_000).toISOString();
  const seen: { url: string; headers: Headers }[] = [];
  const state = await collectOnce({
    home,
    agentDir,
    fetchImpl: async (input, init) => {
      const url = String(input);
      seen.push({ url, headers: new Headers(init?.headers) });
      if (url === OPENCODE_GO_USAGE_URL) {
        return jsonResponse({
          usage: {
            rolling: { status: "ok", percent: 42, resetsAt },
            weekly: { status: "ok", percent: 17, resetsAt },
            monthly: { status: "rate-limited", percent: 100, resetsAt },
          },
        });
      }
      return jsonResponse({ availableMicroCents: "0" });
    },
  });

  const opencode = state.kind === "ok" ? state.providers.find((provider) => provider.id === "opencode") : undefined;
  assert.equal(opencode?.kind, "ok");
  assert.deepEqual(opencode?.kind === "ok" ? opencode.windows.map((window) => [window.label, window.usedPercent]) : undefined, [
    ["5h", 42],
    ["7d", 17],
    ["30d", 100],
  ]);
  assert.equal(opencode?.kind === "ok" ? opencode.balance : "none", undefined, "a Go plan is a window row, not money");
  assert.equal(opencode?.kind === "ok" ? opencode.windows[0]?.resetsAt : undefined, Date.parse(resetsAt));

  const call = seen.find((entry) => entry.url === OPENCODE_GO_USAGE_URL);
  assert.equal(call?.headers.get("authorization"), "Bearer go-token");
  assert.equal(call?.headers.get("x-opencode-org-id"), "org-7");
  assert.equal(seen.some((entry) => entry.url === OPENCODE_BALANCE_URL), false, "no second request when the first answers");
});

test("a login without a Go subscription falls back to the console balance on 403 and 404", async () => {
  for (const status of [403, 404]) {
    const { home, agentDir } = emptyHome();
    openCodeDatabase(home, [{ integration: "opencode", access: "budget-token" }]);
    const state = await collectOnce({
      home,
      agentDir,
      fetchImpl: async (input) =>
        String(input) === OPENCODE_GO_USAGE_URL ? jsonResponse({ error: "no subscription" }, status) : jsonResponse({ availableMicroCents: "1234000000" }),
    });
    const opencode = state.kind === "ok" ? state.providers.find((provider) => provider.id === "opencode") : undefined;
    assert.equal(opencode?.kind, "ok", `${status} is not an error row`);
    assert.deepEqual(opencode?.kind === "ok" ? opencode.balance : undefined, { amount: 12.34, currency: "USD" }, `${status} falls back`);
    assert.deepEqual(opencode?.kind === "ok" ? opencode.windows : undefined, []);
  }
});

test("any other failure of the Go read is the row's error, not a quiet fallback", async () => {
  const { home, agentDir } = emptyHome();
  openCodeDatabase(home, [{ integration: "opencode", access: "go-token" }]);
  const seen: string[] = [];
  const state = await collectOnce({
    home,
    agentDir,
    fetchImpl: async (input) => {
      seen.push(String(input));
      return jsonResponse({ error: "boom" }, 500);
    },
  });
  const opencode = state.kind === "ok" ? state.providers.find((provider) => provider.id === "opencode") : undefined;
  assert.equal(opencode?.kind, "error");
  assert.deepEqual(seen, [OPENCODE_GO_USAGE_URL], "the balance endpoint is not asked after a real failure");
});

test("the Go windows draw as ordinary quota rows", () => {
  const snapshot = sampleSnapshot({
    quota: {
      kind: "ok",
      at: 0,
      providers: [
        {
          id: "opencode",
          label: "OpenCode",
          kind: "ok",
          windows: [
            { label: "5h", usedPercent: 42, resetsAt: Date.now() + 3 * 3600_000 },
            { label: "7d", usedPercent: 17 },
            { label: "30d", usedPercent: 100 },
          ],
        },
      ],
    },
  });
  const rows = buildPanel("quota", snapshot, testView(), "normal", 34).rows.map((line) => line.segs.map((part) => part.text).join("").trimEnd());
  assert.match(rows[0] ?? "", /✓ OpenCode/);
  assert.match(rows[1] ?? "", /5H .*42% used/);
  assert.match(rows[2] ?? "", /7D .*17% used/);
  assert.match(rows[3] ?? "", /30D .*100% used/);
});
