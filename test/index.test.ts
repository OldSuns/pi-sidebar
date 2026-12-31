import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import os, { tmpdir } from "node:os";
import { join } from "node:path";
import { after, afterEach, beforeEach, mock, test } from "node:test";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { type Component, VStack } from "@earendil-works/pi-tui";
import { renderLayoutFrame } from "@earendil-works/pi-tui/dist/layout.js";
import { fakeTheme } from "./helpers.ts";

const dir = mkdtempSync(join(tmpdir(), "pi-sidebar-index-"));
// The real entry point sees only this synthetic home, agent directory and environment (SEC-3a).
process.env = {
  // Preserve the test runner's IPC marker; no credential-related ambient variables are inherited.
  NODE_TEST_CONTEXT: process.env.NODE_TEST_CONTEXT,
  NO_PROXY: "*",
  PI_SIDEBAR_CONFIG: join(dir, "pi-sidebar.json"), PI_CODING_AGENT_DIR: join(dir, "agent"), HOME: dir, USERPROFILE: dir,
};
beforeEach(() => {
  mock.method(os, "homedir", () => dir);
  syncBuiltinESMExports();
  mock.method(globalThis, "fetch", async () => { throw new Error("Unexpected quota network in index test"); });
});
afterEach(() => {
  mock.timers.reset();
  mock.restoreAll();
  syncBuiltinESMExports();
});
after(() => rmSync(dir, { recursive: true, force: true }));

const EVENTS = [
  "session_start",
  "session_shutdown",
  "session_info_changed",
  "session_tree",
  "session_before_compact",
  "session_compact",
  "session_compact_failed",
  "input",
  "agent_start",
  "turn_start",
  "context_with_system",
  "before_provider_request",
  "message_update",
  "message_end",
  "tool_execution_start",
  "tool_execution_end",
  "turn_end",
  "agent_before_settle",
  "agent_settled",
  "model_select",
  "thinking_level_select",
  "mcp_servers_change",
  "user_bash",
];

test("the extension registers its handlers and /sidebar, and no handler returns a result for Pi to act on", async () => {
  const { default: piSidebar } = await import("../src/index.ts");
  const handlers = new Map<string, (event: unknown, ctx: unknown) => unknown>();
  const commands = new Map<string, { description?: string; handler: unknown }>();
  const pi = {
    on: (event: string, handler: (event: unknown, ctx: unknown) => unknown) => {
      assert.ok(!handlers.has(event), `${event} registered twice`);
      handlers.set(event, handler);
    },
    registerCommand: (name: string, options: { description?: string; handler: unknown }) => commands.set(name, options),
  };
  piSidebar(pi as unknown as ExtensionAPI);
  assert.deepEqual([...handlers.keys()].sort(), [...EVENTS].sort());
  assert.deepEqual([...commands.keys()], ["sidebar"]);
  assert.equal(typeof commands.get("sidebar")?.handler, "function");

  // A print-mode session: the sidebar stays off, and every handler returns nothing.
  const ctx = { mode: "print", cwd: dir, ui: { setWidget: () => assert.fail("no widget outside the TUI") } };
  const event = { message: { role: "assistant", content: [] }, messages: [], turnIndex: 0, toolCallId: "t", toolName: "bash", args: {}, aborted: false };
  for (const [name, handler] of handlers) assert.equal(handler(event, ctx), undefined, name);
});

test("entry-point runtime injection reads only synthetic credentials and shutdown aborts quota", async () => {
  const { default: piSidebar } = await import("../src/index.ts");
  mkdirSync(join(dir, "agent"), { recursive: true });
  writeFileSync(join(dir, "agent", "auth.json"), JSON.stringify({ anthropic: { type: "oauth", access: "index-synthetic-token" } }), "utf8");
  writeFileSync(join(dir, "pi-sidebar.json"), JSON.stringify({ panels: { quota: true, git: false }, quota: { providers: ["claude"] } }), "utf8");
  mock.timers.enable({ apis: ["Date", "setTimeout", "setInterval"], now: 1_800_000_000_000 });
  const signals: AbortSignal[] = [];
  mock.method(globalThis, "fetch", async (_url: unknown, init?: RequestInit) => {
    assert.equal(new Headers(init?.headers).get("authorization"), "Bearer index-synthetic-token");
    signals.push(init!.signal!);
    return new Promise<Response>(() => {});
  });
  const handlers = new Map<string, (event: unknown, ctx: unknown) => unknown>();
  const widgets: unknown[][] = [];
  const notices: string[] = [];
  let command!: (args: string, ctx: unknown) => Promise<void>;
  const pi = {
    on: (name: string, handler: (event: unknown, ctx: unknown) => unknown) => handlers.set(name, handler),
    registerCommand: (_name: string, options: { handler: typeof command }) => { command = options.handler; },
    getSessionName: () => "isolated", getThinkingLevel: () => "off", getSettings: () => ({}),
    getActiveTools: () => [], getAllTools: () => [], exec: () => assert.fail("git is disabled"),
  } as unknown as ExtensionAPI;
  const ctx = {
    mode: "tui", cwd: dir, model: { provider: "anthropic", id: "test", contextWindow: 200_000 },
    modelRegistry: { isUsingOAuth: () => false },
    ui: { setWidget: (...args: unknown[]) => widgets.push(args), notify: (text: string) => notices.push(text) },
    sessionManager: {
      getEntries: () => [], getSessionId: () => "test", getSessionFile: () => undefined,
      getTree: () => [], buildSessionProjection: () => ({ messages: [] }),
    },
    getContextUsage: () => undefined, getSystemPrompt: () => "", hasPendingMessages: () => false,
  };
  piSidebar(pi);
  assert.equal(signals.length, 0, "registration has no I/O");
  assert.equal(handlers.get("session_start")!({}, ctx), undefined);
  assert.equal(signals.length, 0, "hidden session has no quota requests");
  const tui = {
    [Symbol.for("@earendil-works/pi-tui/viewport")]: true, mode: "fullscreen",
    layoutRoot: new VStack([{ render: () => ["main"], invalidate() {} }]) as Component,
    terminal: { columns: 160, rows: 40 },
    setLayoutRoot(component: Component) { tui.layoutRoot = component; }, requestRender() {},
  };
  (widgets[0][1] as (tui: unknown, theme: unknown) => unknown)(tui, fakeTheme());
  await new Promise((resolve) => setImmediate(resolve));
  renderLayoutFrame(tui.layoutRoot, 160, 40, () => {});
  for (let step = 0; step < 3; step++) { mock.timers.tick(0); await new Promise((resolve) => setImmediate(resolve)); }
  assert.equal(signals.length, 1);
  await command("status", ctx);
  assert.match(notices.at(-1)!, /quota    active.*claude: loading · proxy bypass/);
  assert.equal(notices.at(-1)!.includes("index-synthetic-token"), false);
  await command("quota off", ctx);
  await command("status", ctx);
  assert.equal(notices.at(-1)!.includes("proxy bypass"), false);
  await command("quota on", ctx);
  await command("status", ctx);
  assert.equal(notices.at(-1)!.includes("proxy "), false);
  for (let step = 0; step < 3; step++) { mock.timers.tick(0); await new Promise((resolve) => setImmediate(resolve)); }
  assert.equal(signals.length, 2);
  assert.equal(handlers.get("agent_settled")!({ aborted: false }, ctx), undefined);
  assert.equal(signals.length, 2);
  assert.equal(handlers.get("session_shutdown")!({}, ctx), undefined);
  assert.equal(signals[0].aborted, true);
  assert.equal(signals[1].aborted, true);
  mock.timers.tick(600_000);
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(signals.length, 2);
});
