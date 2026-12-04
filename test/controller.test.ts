import assert from "node:assert/strict";
import fs, { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, mock, test } from "node:test";
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { type Component, HStack, VStack } from "@earendil-works/pi-tui";
import { renderLayoutFrame } from "@earendil-works/pi-tui/dist/layout.js";
import { runSidebarCommand } from "../src/commands.ts";
import { SidebarController } from "../src/controller.ts";
import { fallbackEstimate, toolTokens } from "../src/state/composition.ts";
import { fakeTheme } from "./helpers.ts";

const START = 1_800_000_000_000;

const usage = (input: number, output: number) => ({
  input,
  output,
  cacheRead: 300,
  cacheWrite: 50,
  totalTokens: input + output + 350,
  cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0.01 },
});

const assistant = (chars: number) => ({ role: "assistant", content: [{ type: "text", text: "a".repeat(chars) }] });

const TOOLS = [
  { name: "read", description: "Read a file", parameters: {}, exposure: "direct", sourceInfo: { path: "builtin:read" } },
  { name: "bash", description: "Run a command", parameters: {}, exposure: "direct", sourceInfo: { path: "builtin:bash" } },
  { name: "todo", description: "A todo list", parameters: {}, exposure: "direct", sourceInfo: { path: "/ext/todo/index.ts" } },
];

let dir = "";

beforeEach(() => {
  mock.timers.enable({ apis: ["Date", "setTimeout", "setInterval"], now: START });
  dir = mkdtempSync(join(tmpdir(), "pi-sidebar-controller-"));
});

afterEach(() => {
  mock.timers.reset();
  rmSync(dir, { recursive: true, force: true });
});

/** A controller with fake Pi objects: what it reads, and what it does to Pi (widgets, notices, git). */
function harness(mode = "tui", fetchImpl?: typeof fetch) {
  const configFile = join(dir, "pi-sidebar.json");
  const widgets: unknown[][] = [];
  const execs: unknown[][] = [];
  const estimates = { calls: 0 };
  const quotaCalls: AbortSignal[] = [];
  const agentDir = join(dir, "quota-agent");
  const state = {
    entries: [
      { type: "message", message: { role: "user", content: "hi" } },
      { type: "message", message: { role: "assistant", usage: usage(100, 20) } },
    ] as unknown[],
    messages: [{ role: "user", content: "u".repeat(40) }, assistant(80)] as unknown[],
    failEntries: false,
    pending: false,
  };
  const model = { id: "claude-test", provider: "anthropic", reasoning: true, contextWindow: 200_000 };
  const ctx = {
    mode,
    cwd: dir,
    model,
    modelRegistry: { isUsingOAuth: () => false },
    ui: { setWidget: (...args: unknown[]) => widgets.push(args), notify: () => undefined },
    sessionManager: {
      getEntries: () => {
        if (state.failEntries) throw new Error("disk gone");
        return state.entries;
      },
      getSessionId: () => "0198c2e1-7f00-7000-8000-000000000000",
      getSessionFile: () => join(dir, "session.jsonl"),
      getTree: () => [{ children: [{ children: [] }, { children: [] }] }],
      buildSessionProjection: () => ({ messages: state.messages }),
    },
    getContextUsage: () => ({ tokens: 30_000, contextWindow: 200_000, percent: 15 }),
    getSystemPrompt: () => "s".repeat(400),
    hasPendingMessages: () => state.pending,
  } as unknown as ExtensionContext;
  const pi = {
    exec: async (...args: unknown[]) => {
      execs.push(args);
      return { code: 1, stdout: "", stderr: "", killed: false };
    },
    getSessionName: () => "refactor",
    getThinkingLevel: () => "medium",
    getSettings: () => ({ compaction: { enabled: false } }),
    getActiveTools: () => ["read", "bash"],
    getAllTools: () => TOOLS,
  } as unknown as ExtensionAPI;
  const controller = new SidebarController(pi, {
    configFile,
    quotaRuntime: {
      home: dir, agentDir, env: {}, platform: process.platform,
      fetchImpl: async (url, init) => {
        quotaCalls.push(init!.signal!);
        if (!fetchImpl) throw new Error("Unexpected quota request in an isolated controller test");
        return fetchImpl(url, init);
      },
    },
    estimateTokens: (message) => {
      estimates.calls++;
      return fallbackEstimate(message);
    },
  });
  return { controller, ctx, widgets, execs, estimates, state, configFile, agentDir, quotaCalls };
}

test("outside the TUI the sidebar adds nothing and ignores events", () => {
  const { controller, ctx, widgets, execs } = harness("print");
  controller.start(ctx);
  controller.onAgentStart(ctx);
  controller.onToolStart({ toolCallId: "a", toolName: "bash", args: { command: "ls" } });
  controller.onMessageUpdate(assistant(40));
  controller.shutdown(ctx);
  assert.deepEqual(widgets, []);
  assert.deepEqual(execs, []);
  assert.equal(controller.snapshot.version, 0);
  assert.deepEqual(controller.errors, []);
});

test("session_start reads the session and adds only the zero-line probe below the editor", () => {
  const { controller, ctx, widgets } = harness();
  controller.start(ctx);
  assert.equal(widgets.length, 1);
  assert.deepEqual([widgets[0]?.[0], typeof widgets[0]?.[1], widgets[0]?.[2]], ["pi-sidebar:host", "function", { placement: "belowEditor" }]);
  const { session, usage: totals, context, composition, tools, workspace } = controller.snapshot;
  assert.deepEqual(
    [session.name, session.status, session.model, session.provider, session.thinking, session.billing],
    ["refactor", "ready", "claude-test", "anthropic", "medium", "metered"],
  );
  assert.deepEqual([totals.input, totals.output, totals.cacheRead, totals.cacheWrite], [100, 20, 300, 50]);
  // Compaction is off in these settings: no threshold (D-2).
  assert.deepEqual(context, { tokens: 30_000, window: 200_000, percent: 15, compactAt: undefined });
  assert.equal(composition?.source, "session");
  assert.deepEqual([composition?.parts.system, composition?.parts.tools, composition?.parts.messages], [100, toolTokens(TOOLS.slice(0, 2)), 30]);
  assert.deepEqual(tools, { active: ["read", "bash"], total: 3, builtin: 2, mcp: 0, extension: 1 });
  assert.deepEqual([workspace.sessionId, workspace.entries, workspace.branches], ["0198c2e1", 2, 2]);
  assert.deepEqual(controller.errors, []);
});

test("a run: tools, time to first token, a sampled streaming estimate, final speeds, averages, cancelled tools", () => {
  const { controller, ctx, estimates } = harness();
  controller.start(ctx);
  controller.onAgentStart(ctx);
  controller.onTurnStart(0, ctx);
  assert.deepEqual([controller.snapshot.session.status, controller.snapshot.session.turn], ["working", 1]);

  controller.onProviderRequest();
  mock.timers.tick(500);
  // An update without output yet does not stop the TTFT clock.
  controller.onMessageUpdate({ role: "assistant", content: [] });
  assert.equal(controller.snapshot.activity.ttftMs, undefined);
  mock.timers.tick(700);
  controller.onMessageUpdate(assistant(40));
  assert.equal(controller.snapshot.activity.ttftMs, 1_200);
  mock.timers.tick(1_000);
  controller.onMessageUpdate(assistant(160));
  assert.deepEqual([controller.snapshot.activity.tokensPerSecond, controller.snapshot.activity.speedEstimated], [40, true]);
  // Updates within 150 ms of the last sample are not even estimated.
  const calls = estimates.calls;
  mock.timers.tick(50);
  controller.onMessageUpdate(assistant(400));
  assert.equal(estimates.calls, calls);
  mock.timers.tick(950);
  controller.onMessageEnd({ ...assistant(400), usage: usage(10, 100) }, ctx);
  assert.deepEqual([controller.snapshot.activity.tokensPerSecond, controller.snapshot.activity.speedEstimated], [50, false]);

  controller.onToolStart({ toolCallId: "t1", toolName: "read", args: { path: join(dir, "src", "a.ts") } });
  mock.timers.tick(30);
  controller.onToolEnd({ toolCallId: "t1", toolName: "read", isError: false });
  controller.onTurnStart(1, ctx);
  controller.onProviderRequest();
  mock.timers.tick(800);
  controller.onMessageUpdate(assistant(8));
  mock.timers.tick(1_000);
  controller.onMessageEnd({ ...assistant(8), usage: usage(10, 30) }, ctx);
  controller.onToolStart({ toolCallId: "t2", toolName: "bash", args: { command: "sleep 60" } });
  mock.timers.tick(2_000);
  controller.onBeforeSettle("aborted");
  controller.onAgentSettled(true, ctx);

  const { activity, session } = controller.snapshot;
  assert.equal(session.status, "ready");
  assert.deepEqual(activity.samples, { ttft: [1_200, 800], tps: [50, 30] });
  assert.deepEqual(activity.counts, { ok: 1, failed: 0, cancelled: 1 });
  assert.deepEqual(
    activity.recent.map((tool) => [tool.name, tool.summary, tool.outcome, tool.durationMs]),
    [
      ["bash", "sleep 60", "cancelled", 2_000],
      ["read", join("src", "a.ts"), "ok", 30],
    ],
  );
  assert.deepEqual(activity.run, { startedAt: START, endedAt: START + 7_030, turns: 2 });
  assert.deepEqual(controller.errors, []);
});

test("turn and run end keep the last pre-provider breakdown until a new request is observed", () => {
  const { controller, ctx, state } = harness();
  controller.start(ctx);
  controller.onRequestContext([
    { role: "system", content: "p".repeat(800), toolsAdded: [{ name: "read", description: "Read a file", parameters: {} }] },
    { role: "user", content: "u".repeat(40) },
  ]);
  const request = controller.snapshot.composition;
  assert.deepEqual([request?.source, request?.parts.system, request?.parts.messages], ["request", 200, 10]);
  state.messages = [{ role: "user", content: "u".repeat(160_000) }];
  controller.onTurnEnd(ctx);
  assert.deepEqual(controller.snapshot.composition, request);
  controller.onAgentSettled(false, ctx);
  assert.deepEqual(controller.snapshot.composition, request);
  controller.onCompactEnd(ctx);
  assert.deepEqual(controller.snapshot.composition, request);
  assert.match(controller.statusText(), /breakdown estimated from the last pre-provider transcript/);
  controller.onRequestContext([{ role: "user", content: "u".repeat(80) }]);
  assert.equal(controller.snapshot.composition?.parts.messages, 20);
});

test("changing branch, model or session falls back to that scope's local history", () => {
  const { controller, ctx } = harness();
  controller.start(ctx);
  const request = [{ role: "system", content: "p".repeat(800) }, { role: "user", content: "short" }];
  for (const reset of [
    () => controller.onSessionTree(ctx),
    () => controller.onModelSelect({ ...ctx.model, id: "other" } as ExtensionContext["model"], ctx),
    () => controller.start(ctx),
  ]) {
    controller.onRequestContext(request);
    reset();
    const composition = controller.snapshot.composition;
    assert.deepEqual([composition?.source, composition?.parts.system, composition?.parts.messages], ["session", 100, 30]);
    assert.match(controller.statusText(), /breakdown estimated from local history/);
  }
});

test("a failing read is reported and leaves the rest of the snapshot current", () => {
  const { controller, ctx, state } = harness();
  controller.start(ctx);
  state.failEntries = true;
  state.messages = [...state.messages, { role: "user", content: "v".repeat(40) }];
  assert.doesNotThrow(() => controller.onTurnEnd(ctx));
  assert.match(controller.errors.at(-1) ?? "", /read entries: disk gone/);
  assert.equal(controller.snapshot.composition?.parts.messages, 40);
  assert.equal(controller.snapshot.usage.input, 100);
  assert.match(controller.statusText(), /^errors {3}.*read entries: disk gone/m);
});

test("model, thinking level, session name and queued input follow their events", () => {
  const { controller, ctx } = harness();
  controller.start(ctx);
  controller.onModelSelect({ id: "small", provider: "local", reasoning: false, contextWindow: 32_000 } as ExtensionContext["model"], ctx);
  const { session } = controller.snapshot;
  assert.deepEqual([session.model, session.provider, session.thinking], ["small", "local", undefined]);
  controller.onThinkingSelect("high", ctx);
  assert.equal(controller.snapshot.session.thinking, "high");
  controller.onSessionInfo("  release\n notes\u001b[2J ");
  assert.equal(controller.snapshot.session.name, "release notes");
  controller.onInput(false);
  assert.equal(controller.snapshot.activity.queued, false);
  controller.onInput(true);
  assert.equal(controller.snapshot.activity.queued, true);
});

test("clicks: folds and the breakdown are saved, opened lists last only the session", () => {
  const { controller, ctx, configFile } = harness();
  controller.start(ctx);
  controller.act({ type: "fold", panel: "git" });
  controller.act({ type: "toggle", key: "breakdown" });
  controller.act({ type: "toggle", key: "gitFiles" });
  const saved = JSON.parse(readFileSync(configFile, "utf8"));
  assert.deepEqual(saved, { folded: ["git"], contextBreakdown: false });
  const view = controller.view();
  assert.deepEqual([view.folded.has("git"), view.expanded.breakdown, view.expanded.gitFiles], [true, false, true]);
  controller.act({ type: "fold", panel: "git" });
  assert.equal(controller.view().folded.has("git"), false);
  controller.start(ctx);
  assert.equal(controller.view().expanded.gitFiles, false);
  assert.deepEqual(controller.errors, []);
});

test("cost commands apply immediately, persist across starts and reset to shown", () => {
  const { controller, ctx, configFile } = harness();
  controller.start(ctx);
  assert.equal(controller.view().showCost, true);
  assert.match(controller.statusText(), /^usage {4}cost shown$/m);
  const key = controller.renderKey();
  assert.deepEqual(runSidebarCommand(controller, "cost off"), { text: "sidebar: cost hidden (saved)", level: "info" });
  assert.notEqual(controller.renderKey(), key);
  assert.equal(controller.view().showCost, false);
  assert.match(controller.statusText(), /^usage {4}cost hidden$/m);
  assert.deepEqual(JSON.parse(readFileSync(configFile, "utf8")), { showCost: false });
  for (const args of ["cost", "cost maybe", "cost on extra", "cost off extra"]) {
    assert.equal(runSidebarCommand(controller, args).level, "warning");
    assert.equal(controller.view().showCost, false);
    assert.deepEqual(JSON.parse(readFileSync(configFile, "utf8")), { showCost: false });
  }
  controller.start(ctx);
  assert.equal(controller.view().showCost, false);
  assert.deepEqual(runSidebarCommand(controller, "cost on"), { text: "sidebar: cost shown (saved)", level: "info" });
  assert.equal(controller.view().showCost, true);
  assert.match(controller.statusText(), /^usage {4}cost shown$/m);
  assert.deepEqual(JSON.parse(readFileSync(configFile, "utf8")), {});
  controller.setShowCost(false);
  assert.match(controller.reset(), /reset 1 setting to defaults: showCost/);
  assert.equal(controller.view().showCost, true);
  assert.deepEqual(JSON.parse(readFileSync(configFile, "utf8")), {});
  assert.deepEqual(controller.errors, []);
  controller.shutdown(ctx);
});

test("quota settings persist, reset to defaults, and refresh stays gated while hidden", () => {
  const { controller, ctx, configFile } = harness();
  controller.start(ctx);
  assert.equal(controller.config.panels.quota, false);
  assert.deepEqual(controller.snapshot.quota, { mode: "off", providers: [] });
  for (const args of ["quota on", "quota interval 3m", "quota percent left", "fold quota"]) {
    assert.equal(runSidebarCommand(controller, args).level, "info");
  }
  assert.deepEqual(JSON.parse(readFileSync(configFile, "utf8")), {
    panels: { quota: true }, folded: ["quota"], quota: { intervalSeconds: 180, percent: "left" },
  });
  controller.start(ctx);
  assert.equal(controller.config.panels.quota, true);
  assert.equal(controller.config.quota.intervalSeconds, 180);
  assert.equal(controller.config.quota.percent, "left");
  assert.ok(controller.view().folded.has("quota"));
  assert.deepEqual(runSidebarCommand(controller, "quota refresh"), { text: "sidebar: quota paused while sidebar is hidden", level: "info" });
  assert.equal(controller.snapshot.quota.mode, "paused");
  assert.ok(controller.snapshot.quota.providers.every((provider) => provider.kind === "loading"));
  controller.reset();
  assert.equal(controller.config.panels.quota, false);
  assert.equal(controller.config.quota.intervalSeconds, 600);
  assert.equal(controller.config.quota.percent, "used");
  assert.deepEqual(JSON.parse(readFileSync(configFile, "utf8")), {});
  controller.shutdown(ctx);
});

/** Pi's fullscreen renderer as the probe widget sees it: a viewport TUI with a layout root. */
function fakeTui(columns: number, rows: number) {
  const tui = {
    [Symbol.for("@earendil-works/pi-tui/viewport")]: true,
    mode: "fullscreen",
    layoutRoot: new VStack([{ render: (width: number) => ["transcript".padEnd(width)], invalidate() {} }]) as Component,
    terminal: { columns, rows },
    setLayoutRoot(component: Component) {
      tui.layoutRoot = component;
    },
    requestRender() {},
  };
  return tui;
}

const microtasks = () => new Promise((resolve) => setImmediate(resolve));

test("git runs once the sidebar is on screen, and starts no process with its panel off", async () => {
  const { controller, ctx, widgets, execs } = harness();
  controller.start(ctx);
  const tui = fakeTui(160, 40);
  (widgets[0]?.[1] as (tui: unknown, theme: unknown) => unknown)(tui, fakeTheme());
  await microtasks();
  assert.ok(tui.layoutRoot instanceof HStack, "the layout root is wrapped");
  // Nothing runs before the first frame puts the sidebar on screen.
  mock.timers.tick(60_000);
  assert.deepEqual(execs, []);
  const frame = renderLayoutFrame(tui.layoutRoot, 160, 40, () => {});
  assert.equal(frame.root.children[0]?.rect.width, 124);
  for (let step = 0; step < 3; step++) {
    mock.timers.tick(0);
    await microtasks();
  }
  assert.ok(execs.length > 0, "a refresh ran");
  assert.equal(execs[0]?.[0], "git");
  assert.match(controller.statusText(), /mounted · visible/);

  execs.length = 0;
  assert.match(controller.setPanel("git", false), /no git processes will be started/);
  controller.onToolEnd({ toolCallId: "e", toolName: "edit", isError: false });
  controller.onAgentSettled(false, ctx);
  mock.timers.tick(60_000);
  await microtasks();
  assert.equal(controller.snapshot.git.kind, "off");
  assert.deepEqual(execs, []);
  controller.shutdown(ctx);
  assert.ok(!(tui.layoutRoot instanceof HStack), "Pi's own root is back");
});

test("session_shutdown takes the probe away and later events change nothing", () => {
  const { controller, ctx, widgets } = harness();
  controller.start(ctx);
  controller.shutdown(ctx);
  assert.deepEqual(widgets.at(-1), ["pi-sidebar:host", undefined]);
  const { version } = controller.snapshot;
  controller.onAgentStart(ctx);
  controller.onProviderRequest();
  controller.onMessageUpdate(assistant(40));
  controller.onAgentSettled(false, ctx);
  assert.equal(controller.snapshot.version, version);
});

function quotaFixture(h: ReturnType<typeof harness>): void {
  mkdirSync(h.agentDir, { recursive: true });
  writeFileSync(join(h.agentDir, "auth.json"), JSON.stringify({ anthropic: { type: "oauth", access: "controller-secret-sentinel" } }), "utf8");
  writeFileSync(h.configFile, JSON.stringify({ panels: { quota: true, git: false }, quota: { providers: ["claude"] } }), "utf8");
}

async function show(h: ReturnType<typeof harness>) {
  const tui = fakeTui(160, 40);
  (h.widgets.at(-1)?.[1] as (tui: unknown, theme: unknown) => unknown)(tui, fakeTheme());
  await microtasks();
  renderLayoutFrame(tui.layoutRoot, 160, 40, () => {});
  for (let step = 0; step < 3; step++) { mock.timers.tick(0); await microtasks(); }
  return tui;
}

test("quota off makes zero credential reads and refresh reports off while the sidebar is visible", async () => {
  const h = harness();
  const read = fs.readFileSync;
  let credentialReads = 0;
  const spy = mock.method(fs, "readFileSync", (...args: Parameters<typeof fs.readFileSync>) => {
    if (String(args[0]) !== h.configFile) { credentialReads++; assert.fail("Unexpected credential read"); }
    return read(...args);
  });
  syncBuiltinESMExports();
  try {
    h.controller.start(h.ctx);
    await show(h);
    h.controller.onAgentSettled(false, h.ctx);
    assert.match(runSidebarCommand(h.controller, "quota refresh").text, /quota off.*no credential reads/);
    mock.timers.tick(600_000);
    await microtasks();
    assert.equal(credentialReads, 0);
    assert.equal(h.quotaCalls.length, 0);
    assert.match(h.controller.statusText(), /usage    cost shown\nquota    off \(no credential reads or requests\)/);
    h.controller.shutdown(h.ctx);
  } finally {
    spy.mock.restore();
    syncBuiltinESMExports();
  }
});

test("visible quota fetches fixtures, agent_settled respects cooldown, and refresh reports active status", async () => {
  const h = harness("tui", async () => new Response(JSON.stringify({ five_hour: { utilization: 42 } })));
  quotaFixture(h);
  h.controller.start(h.ctx);
  assert.match(h.controller.refreshQuota(), /paused.*hidden/);
  assert.equal(h.quotaCalls.length, 0);
  await show(h);
  assert.equal(h.quotaCalls.length, 1);
  assert.equal(h.controller.snapshot.quota.providers[0].kind, "ok");
  assert.match(h.controller.statusText(), /quota    active · interval 10m · used · claude: ok/);
  h.controller.onAgentSettled(false, h.ctx);
  mock.timers.tick(29_999);
  h.controller.onAgentSettled(false, h.ctx);
  assert.equal(h.quotaCalls.length, 1);
  mock.timers.tick(1);
  h.controller.onAgentSettled(false, h.ctx);
  await microtasks();
  assert.equal(h.quotaCalls.length, 2);
  assert.match(h.controller.refreshQuota(), /started for 1 provider/);
  assert.match(h.controller.refreshQuota(), /already in progress/);
  await microtasks();
  assert.equal(h.quotaCalls.length, 3);
  assert.deepEqual(h.controller.errors, []);
  h.controller.shutdown(h.ctx);
});

test("quota refresh reports the server wait even when the retry date cannot be formatted", async () => {
  for (const [retryAfter, message] of [
    ["300", `retry at ${new Date(START + 300_000).toISOString()}`],
    ["9000000000000", "retry later"],
  ]) {
    const h = harness("tui", async (url) => {
      assert.equal(url, "https://api.anthropic.com/api/oauth/usage");
      return new Response(null, { status: 429, headers: { "Retry-After": retryAfter } });
    });
    quotaFixture(h);
    h.controller.start(h.ctx);
    try {
      await show(h);
      assert.equal(h.controller.refreshQuota(), `sidebar: quota rate-limited · ${message}`);
      assert.equal(h.quotaCalls.length, 1);
    } finally {
      h.controller.shutdown(h.ctx);
    }
  }
});

test("width zero aborts immediately in the layout frame and resumes only after the next frame", async () => {
  const h = harness("tui", async () => new Promise<Response>(() => {}));
  quotaFixture(h);
  h.controller.start(h.ctx);
  const tui = await show(h);
  assert.equal(h.quotaCalls.length, 1);
  tui.terminal.columns = 70;
  renderLayoutFrame(tui.layoutRoot, 70, 40, () => {});
  assert.equal(h.quotaCalls[0].aborted, true);
  assert.equal(h.controller.snapshot.quota.mode, "paused");
  assert.match(h.controller.refreshQuota(), /paused.*hidden/);
  tui.terminal.columns = 160;
  renderLayoutFrame(tui.layoutRoot, 160, 40, () => {});
  assert.equal(h.quotaCalls.length, 1, "showing never starts I/O inside render");
  for (let step = 0; step < 3; step++) { mock.timers.tick(0); await microtasks(); }
  assert.equal(h.quotaCalls.length, 2);
  h.controller.shutdown(h.ctx);
  assert.equal(h.quotaCalls[1].aborted, true);
});

test("quota off and sidebar off revoke requests before writing configuration", async () => {
  for (const action of ["quota", "sidebar"] as const) {
    const h = harness("tui", async () => new Promise<Response>(() => {}));
    quotaFixture(h);
    h.controller.start(h.ctx);
    await show(h);
    const write = fs.writeFileSync;
    const spy = mock.method(fs, "writeFileSync", (...args: Parameters<typeof fs.writeFileSync>) => {
      assert.equal(h.quotaCalls[0].aborted, true, "gate is revoked before saving");
      return write(...args);
    });
    syncBuiltinESMExports();
    try {
      if (action === "quota") assert.match(h.controller.setPanel("quota", false), /no credential reads or requests will be made/);
      else h.controller.setEnabled(false);
      assert.equal(spy.mock.callCount(), 1);
    } finally {
      spy.mock.restore();
      syncBuiltinESMExports();
    }
    await microtasks();
    assert.equal(h.controller.snapshot.quota.mode, action === "quota" ? "off" : "paused");
    assert.deepEqual(h.controller.errors, []);
    h.controller.shutdown(h.ctx);
  }
});

test("shutdown disposes quota and a late response never changes the snapshot", async () => {
  let resolve!: (response: Response) => void;
  const h = harness("tui", async () => new Promise<Response>((done) => { resolve = done; }));
  quotaFixture(h);
  h.controller.start(h.ctx);
  await show(h);
  h.controller.shutdown(h.ctx);
  assert.equal(h.quotaCalls[0].aborted, true);
  const version = h.controller.snapshot.version;
  resolve(new Response("controller-secret-sentinel", { status: 500 }));
  mock.timers.tick(600_000);
  await microtasks();
  assert.equal(h.controller.snapshot.version, version);
  assert.deepEqual(h.controller.errors, []);
});

test("quota errors use safe status codes and omit sentinel secrets from status and controller.errors", async () => {
  const h = harness("tui", async () => { throw new Error("controller-secret-sentinel"); });
  quotaFixture(h);
  h.controller.start(h.ctx);
  await show(h);
  assert.match(h.controller.statusText(), /claude: error \(network\)/);
  assert.equal(h.controller.statusText().includes("controller-secret-sentinel"), false);
  assert.equal(JSON.stringify(h.controller.errors).includes("controller-secret-sentinel"), false);
  assert.deepEqual(h.controller.errors, []);
  h.controller.shutdown(h.ctx);
});
