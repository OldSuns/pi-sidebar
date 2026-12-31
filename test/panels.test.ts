import assert from "node:assert/strict";
import { test } from "node:test";
import type { Theme } from "@earendil-works/pi-coding-agent";
import { type Color, colorToOkhsl, parseColor, rgbColor, type TuiMouseEvent, visibleWidth } from "@earendil-works/pi-tui";
import type { PanelName } from "../src/config.ts";
import type { SidebarSnapshot } from "../src/state/snapshot.ts";
import { QUOTA_PROVIDER_LABELS, QUOTA_PROVIDERS, type QuotaErrorCode, type QuotaProviderState, type QuotaState, type QuotaWindow } from "../src/state/quota.ts";
import { formatAge, formatClock, formatDuration, formatTokens, shortAge } from "../src/ui/format.ts";
import { glyphsFor } from "../src/ui/glyphs.ts";
import { Palette } from "../src/ui/palette.ts";
import { buildPanel, type Tier, wrapNames } from "../src/ui/panels.ts";
import type { Action, Row } from "../src/ui/rows.ts";
import { bodyRows, headerRows, PanelsView, type SidebarModel, type SidebarView } from "../src/ui/sidebar.ts";
import { bar, elideEnd, elideStart, fit, lineWidth, seg, truncatePlain } from "../src/ui/text.ts";
import { fakeTheme, NOW, sampleSnapshot, testView } from "./helpers.ts";

/** Column width after the edge (28 - 2, 36 - 1) and the content width inside it. */
const TIERS: readonly { tier: Tier; column: number; inner: number }[] = [
  { tier: "compact", column: 26, inner: 26 },
  { tier: "normal", column: 35, inner: 31 },
];
const PANELS: readonly PanelName[] = ["session", "context", "usage", "quota", "activity", "git", "tools", "workspace"];

const rowText = (line: Row) => line.segs.map((part) => part.text).join("");

function rowsOf(snapshot: SidebarSnapshot, tier: Tier, view: SidebarView = testView(), low = false): Row[] {
  const column = tier === "compact" ? 26 : 35;
  const rows = [...headerRows(snapshot, view, tier, column, low), ...bodyRows(snapshot, view, tier, column)];
  for (const line of rows) assert.ok(lineWidth(line.segs) <= column, `${tier}: "${rowText(line)}" is wider than ${column}`);
  return rows;
}

/** The whole column as text; every line must fit its width. */
const render = (snapshot: SidebarSnapshot, tier: Tier, view?: SidebarView, low = false): string =>
  rowsOf(snapshot, tier, view, low).map(rowText).join("\n");

/** Typical data needs no truncation at either width. */
function assertFits(snapshot: SidebarSnapshot, view: SidebarView = testView()): void {
  for (const { tier, inner } of TIERS) {
    for (const name of PANELS) {
      for (const line of buildPanel(name, snapshot, view, tier, inner).rows) {
        assert.ok(lineWidth(line.segs) <= inner, `${tier} ${name}: "${rowText(line)}" is ${lineWidth(line.segs)} > ${inner}`);
      }
    }
  }
}

const contains = (text: string, parts: string[]) => {
  for (const part of parts) assert.ok(text.includes(part), `missing "${part}" in:\n${text}`);
};
const lacks = (text: string, parts: string[]) => {
  for (const part of parts) assert.ok(!text.includes(part), `unexpected "${part}" in:\n${text}`);
};

const opened = (overrides: Partial<SidebarView["expanded"]>): SidebarView => testView({ expanded: { ...testView().expanded, ...overrides } });

test("the sample data fits both widths without truncation, in unicode and ascii, open and closed", () => {
  assertFits(sampleSnapshot());
  assertFits(sampleSnapshot(), testView({}, "ascii"));
  assertFits(sampleSnapshot(), opened({ gitFiles: true, recentTools: true, toolNames: true }));
});

test("36 columns: boxed panels with the full details", () => {
  const text = render(sampleSnapshot(), "normal");
  contains(text, [
    "╭─ ✦ SESSION",
    "● READY",
    "idle 2m",
    "claude-sonnet-5-5",
    "medium",
    "anthropic",
    "metered",
    "38.2%",
    "┊",
    "76.4k / 200k",
    "+1.3k this run",
    "Auto-compact at",
    "183.6k",
    "USAGE · session",
    "182.3k",
    "hit 92%",
    "$1.284 · metered",
    "Last run · 1m12s",
    "6 turns",
    "✗ bash",
    "TTFT 1.4s",
    "41 tok/s",
    "⎇ main",
    "↑1 origin/main",
    "Changed 4 files",
    "+86 −47",
    "… 1 more",
    "M 2 · D 1 · ? 1",
    "Active 7 / 23",
    "builtin 7 · mcp 14 · ext 2",
    "~/proj/pi-sidebar",
    "0198c2e1",
    "saved",
    "46 entries · 2 branches",
  ]);
});

test("28 columns: title rules, abbreviated labels, git counts only, two tools without arguments", () => {
  const text = render(sampleSnapshot(), "compact");
  contains(text, ["✦ SESSION ─", "in 182.3k", "out 12.9k", "hit 92%", "$1.284", "Last run 1m12s", "✗ bash", "✓ grep", "4 changed ▸", "+86 −47", "+1.3k"]);
  lacks(text, ["╭", "anthropic", "origin/main", "Auto-compact", "src/state", "npm test", "this run"]);
});

test("hidden cost preserves usage statistics and the folded token total at both widths", () => {
  const snapshot = sampleSnapshot();
  for (const icons of ["unicode", "ascii"] as const) {
    for (const colors of ["theme", "mono"] as const) {
      const view = testView({ showCost: false, g: glyphsFor(icons, colors) });
      for (const { tier, inner } of TIERS) {
        const panel = buildPanel("usage", snapshot, view, tier, inner);
        const text = panel.rows.map(rowText).join("\n");
        assert.equal(panel.rows.length, tier === "normal" ? 3 : 2);
        contains(text, tier === "normal"
          ? ["Input", "182.3k", "Output", "12.9k", "Cache read", "640.1k", "hit 92%"]
          : ["in 182.3k", "out 12.9k", "hit 92%"]);
        lacks(text, ["Cost", "$", "metered"]);
        assert.equal(panel.summary, "195.2k");
        const unfolded = render(snapshot, tier, view);
        const folded = render(snapshot, tier, { ...view, folded: new Set<PanelName>(["usage"]) });
        contains(folded, [`USAGE ${view.g.dot} 195.2k`]);
        lacks(folded, ["Cache read", "Cost", "$"]);
        if (icons === "ascii") assert.match(`${unfolded}\n${folded}`, /^[\x20-\x7e\n]*$/);
      }
      assertFits(snapshot, view);
    }
  }
});

test("breakdown shows its source at both widths, even when closed", () => {
  const snapshot = sampleSnapshot();
  const local = sampleSnapshot({ composition: { ...snapshot.composition!, source: "session" } });
  for (const { tier } of TIERS) {
    const open = render(snapshot, tier);
    contains(open, ["▾ Pre-provider", "~74.1k", "System", "~4.2k", "Tool results", "~29.8k", "Images", "Other"]);
    lacks(open, ["Summary", "Local history"]);
    contains(open, tier === "normal" ? ["5.7%", "40.2%"] : ["6%", "40%"]);
    const closed = render(snapshot, tier, opened({ breakdown: false }));
    contains(closed, ["▸ Pre-provider", "~74.1k"]);
    lacks(closed, ["Tool results", "Images"]);
    contains(render(local, tier), ["▾ Local history", "~74.1k"]);
    contains(render(local, tier, opened({ breakdown: false })), ["▸ Local history", "~74.1k"]);
    const header = rowsOf(snapshot, tier).find((line) => rowText(line).includes("Pre-provider"));
    assert.deepEqual(header?.action, { type: "toggle", key: "breakdown" });
  }
});

test("breakdown legend: marks that leave a gap between rows, the bar's own patterns without colour", () => {
  // "█" fills the whole cell, so the marks of stacked rows would merge into one column.
  contains(render(sampleSnapshot(), "normal"), ["■ System", "■ Tools", "■ Tool results"]);
  lacks(render(sampleSnapshot(), "normal"), ["█ System"]);
  const mono = testView({ g: glyphsFor("unicode", "mono") });
  contains(render(sampleSnapshot(), "normal", mono), ["█ System", "▓ Tools", "▒ Messages", "░ Tool results"]);
  contains(render(sampleSnapshot(), "compact", testView({}, "ascii")), ["S System", "T Tools", "R Tool results"]);
});

test("compaction off: only the bar, no threshold mark and no compact figures (D-2)", () => {
  const off = sampleSnapshot({ context: { tokens: 180_000, window: 200_000, percent: 90, compactAt: undefined } });
  for (const { tier } of TIERS) {
    const text = render(off, tier);
    contains(text, ["90.0%", "180k / 200k"]);
    lacks(text, ["┊", "Auto-compact", "near auto-compact"]);
  }
  const on = sampleSnapshot({ context: { tokens: 180_000, window: 200_000, percent: 90, compactAt: 183_616 } });
  contains(render(on, "normal"), ["┊", "Auto-compact at", "! near auto-compact threshold"]);
});

test("unknown token count after compaction, models without a context window, shrinking context", () => {
  const unknown = render(sampleSnapshot({ context: { tokens: null, window: 200_000, percent: null, compactAt: 183_616 } }), "normal");
  contains(unknown, ["?", "? / 200k", "after next reply"]);
  const none = render(sampleSnapshot({ context: undefined }), "normal");
  contains(none, ["context window unknown", "(model has no contextWindow)"]);
  const shrunk = render(sampleSnapshot({ context: { tokens: 50_000, window: 200_000, percent: 25, delta: -20_000 } }), "normal");
  contains(shrunk, ["−20k this run"]);
});

test("a running agent: spinner, turn, run clock, running tool, queued message", () => {
  const snapshot = sampleSnapshot({
    session: { ...sampleSnapshot().session, status: "working", since: NOW - 42_000, turn: 3 },
    activity: {
      ...sampleSnapshot().activity,
      running: [{ id: "r", name: "bash", summary: "npm run test:e2e", startedAt: NOW - 12_400, outcome: "running" }],
      run: { startedAt: NOW - 42_000, turns: 3 },
      queued: true,
    },
  });
  const text = render(snapshot, "normal");
  contains(text, ["WORKING · turn 3", "0:42", "▶ bash", "npm run test:e2e", "12.4s", "↳ queued message"]);
  lacks(text, ["Last run"]);
  assert.match(text, /[◐◓◑◒] WORKING/);
});

test("activity: tool counts, response speed with the run's averages, a streaming estimate, cancelled tools", () => {
  const base = sampleSnapshot().activity;
  const text = render(sampleSnapshot(), "normal");
  contains(text, ["3 ok · 1 failed", "TTFT 1.4s", "41 tok/s", "Avg 1.6s", "39 tok/s"]);
  const many = sampleSnapshot({ activity: { ...base, counts: { ok: 12, failed: 3, cancelled: 2 } } });
  contains(render(many, "compact"), ["Tools", "✓ 12  ✗ 3  ○ 2"]);
  contains(render(many, "compact", testView({}, "ascii")), ["+ 12  x 3  o 2"]);
  const live = { ttftMs: 6_100, tokensPerSecond: 18.6, speedEstimated: true, samples: { ttft: [], tps: [] } };
  const streaming = sampleSnapshot({ activity: { ...base, ...live } });
  const shown = render(streaming, "normal");
  contains(shown, ["TTFT 6.1s", "~19 tok/s"]);
  lacks(shown, ["Avg"]);
  const cancelled = sampleSnapshot({
    activity: { ...base, recent: [{ id: "c", name: "bash", summary: "sleep 60", startedAt: NOW, durationMs: 3_000, outcome: "cancelled" }] },
  });
  contains(render(cancelled, "normal"), ["○ bash"]);
  const none = { counts: { ok: 0, failed: 0, cancelled: 0 }, ttftMs: undefined, tokensPerSecond: undefined, samples: { ttft: [], tps: [] } };
  const idle = sampleSnapshot({ activity: { ...base, ...none } });
  lacks(render(idle, "normal"), [" ok", "TTFT", "Avg"]);
});

test("compacting and error states", () => {
  const base = sampleSnapshot().session;
  contains(render(sampleSnapshot({ session: { ...base, status: "compacting", since: NOW - 5_000 } }), "normal"), ["⟳ COMPACTING", "0:05"]);
  contains(render(sampleSnapshot({ session: { ...base, status: "error" } }), "compact"), ["✗ ERROR", "idle 2m"]);
});

test("commands keep their start when cut, paths their end (R-8)", () => {
  const long = sampleSnapshot({
    activity: {
      ...sampleSnapshot().activity,
      recent: [
        { id: "a", name: "bash", summary: "git status --short --branch --untracked-files=all", startedAt: NOW, durationMs: 201, outcome: "ok" },
        { id: "b", name: "read", summary: "src/very/deeply/nested/session-manager.ts", summaryIsPath: true, startedAt: NOW, durationMs: 62, outcome: "ok" },
      ],
    },
  });
  const text = render(long, "normal");
  assert.match(text, /bash {2}git status --sh[^ ]*… 201ms/);
  assert.match(text, /read {2}…\S*manager\.ts/);
  assert.equal(elideEnd("git status --short", 12), "git status …");
  assert.equal(elideStart("src/core/session-manager.ts", 18), "…ession-manager.ts");
  assert.equal(elideStart("会话管理器", 5), "…理器");
  // No reset codes inside a styled run, unlike pi-tui's truncateToWidth.
  assert.equal(truncatePlain("abcdef", 4), "abc…");
  assert.equal(truncatePlain("重构会话树", 5), "重构…");
  assert.equal(truncatePlain("abcdef", 4, "..."), "a...");
});

test("lists open and close with a click: recent tools, git files, tool names", () => {
  const closed = rowsOf(sampleSnapshot(), "normal");
  const more = closed.filter((line) => /… \d+ more/.test(rowText(line)));
  assert.deepEqual(
    more.map((line) => line.action),
    [
      { type: "toggle", key: "recentTools" },
      { type: "toggle", key: "gitFiles" },
    ],
  );
  const open = render(sampleSnapshot(), "normal", opened({ recentTools: true, gitFiles: true, toolNames: true }));
  contains(open, ["✓ ls", "? docs/notes.md", "▴ fewer", "▾ names", "read  bash  edit"]);
  const compactOpen = render(sampleSnapshot(), "compact", opened({ gitFiles: true }));
  contains(compactOpen, ["4 changed ▾", "M …/state/store.ts", "? docs/notes.md", "▴ fewer"]);
  assert.deepEqual(wrapNames(["read", "bash", "edit", "write"], 12), ["read  bash", "edit  write"]);
});

test("folded panels shrink to one line with a summary; a click on any title folds or unfolds", () => {
  const view = testView({ folded: new Set<PanelName>(["git", "usage", "session"]) });
  const rows = rowsOf(sampleSnapshot(), "normal", view);
  const text = rows.map(rowText).join("\n");
  contains(text, ["── ▸ GIT · main · 4 changed", "── ▸ USAGE · $1.284 · 195.2k", "── ▸ SESSION · READY · claude-son…"]);
  lacks(text, ["Changed 4 files", "Cache read", "refactor-session-tree"]);
  const titles = rows.filter((line) => line.action?.type === "fold").map((line) => line.action);
  assert.deepEqual(
    titles.map((action) => (action?.type === "fold" ? action.panel : "")),
    ["session", "context", "usage", "activity", "git", "tools", "workspace"],
  );
  contains(render(sampleSnapshot(), "compact", view), ["▸ GIT · main · 4 changed ─"]);
});

test("git states", () => {
  const info = sampleSnapshot().git;
  assert.equal(info.kind, "ok");
  if (info.kind !== "ok") return;
  contains(render(sampleSnapshot({ git: { kind: "loading" } }), "normal"), ["loading…"]);
  contains(render(sampleSnapshot({ git: { kind: "none" } }), "normal"), ["not a git repository"]);
  contains(render(sampleSnapshot({ git: { kind: "error", message: "slow (retry in 30s)" } }), "compact"), ["git: slow (retry in 30s)"]);
  const detached = { ...info, info: { ...info.info, branch: undefined, upstream: undefined } };
  const detachedText = render(sampleSnapshot({ git: detached }), "normal");
  contains(detachedText, ["(detached f313d56)"]);
  lacks(detachedText, ["no upstream"]);
  contains(render(sampleSnapshot({ git: { ...info, info: { ...info.info, files: [], added: 0, removed: 0 } } }), "normal"), ["clean"]);
  const noList = render(sampleSnapshot(), "normal", testView({ maxFiles: 0 }));
  contains(noList, ["… 4 more"]);
  lacks(noList, ["src/state"]);
});

test("long and wide text is cut to the column, never past it", () => {
  const long = sampleSnapshot({
    session: { ...sampleSnapshot().session, name: "重构会话树和上下文压缩逻辑的一个非常长的会话名称", model: "provider/some-extremely-long-model-identifier-v2" },
    workspace: { cwd: "~/projects/clients/very/deeply/nested/workspace/重构/pi-sidebar", sessionId: "0198c2e1", storage: "new" },
  });
  for (const { tier } of TIERS) contains(render(long, tier), ["…"]);
  assert.equal(lineWidth(fit([seg("重构会话树")], 7)), 7);
});

test("ascii icons: every line is plain ASCII", () => {
  const view = testView({}, "ascii");
  for (const { tier } of TIERS) {
    for (const line of render(sampleSnapshot(), tier, view).split("\n")) assert.match(line, /^[\x20-\x7e]*$/, `non-ASCII in "${line}"`);
  }
  contains(render(sampleSnapshot(), "normal", view), ["+- * SESSION", "* READY", "git: main", "^1 origin/main", "+86 -47", "v Pre-provider"]);
});

test("panels turned off are left out; the pinned ones stay", () => {
  const view = testView({ panels: { usage: false, quota: false, activity: true, git: false, tools: false, workspace: true } });
  const text = render(sampleSnapshot(), "normal", view);
  contains(text, ["SESSION", "CONTEXT", "ACTIVITY", "WORKSPACE"]);
  lacks(text, ["USAGE", "GIT", "TOOLS"]);
});

test("a low terminal merges SESSION and CONTEXT into one block", () => {
  const rows = headerRows(sampleSnapshot(), testView(), "normal", 35, true);
  const text = rows.map(rowText).join("\n");
  assert.equal(rows.length, 6);
  contains(text, ["READY", "claude-sonnet-5-5", "38.2%"]);
  lacks(text, ["CONTEXT", "refactor-session-tree", "Pre-provider"]);
});

function mouse(type: TuiMouseEvent["type"], y: number, clickCount?: number): TuiMouseEvent {
  return { type, button: "left", x: 3, y, screenX: 100, screenY: y, width: 35, height: 40, shift: false, alt: false, ctrl: false, clickCount };
}

test("clicks: only rows with an action claim the press; a click runs it once; focus never moves", () => {
  const acted: Action[] = [];
  const model: SidebarModel = {
    snapshot: sampleSnapshot(),
    view: () => testView(),
    palette: () => new Palette(fakeTheme(), "theme"),
    rows: () => 40,
    renderKey: () => "k",
    invalidate() {},
    reportError: () => {},
    act: (action) => acted.push(action),
  };
  const view = new PanelsView(model, "normal", "body");
  const lines = view.render(35);
  const title = lines.findIndex((line) => line.includes("USAGE"));
  const plain = lines.findIndex((line) => line.includes("Input"));
  assert.equal(view.handleMouse(mouse("press", plain)), undefined);
  assert.deepEqual(view.handleMouse(mouse("press", title)), { handled: true, render: false });
  assert.deepEqual(view.handleMouse(mouse("click", title, 1)), { handled: true, render: true });
  assert.deepEqual(view.handleMouse(mouse("click", title, 2)), { handled: true, render: true });
  assert.deepEqual(acted, [{ type: "fold", panel: "usage" }]);
  assert.equal(view.handleMouse({ ...mouse("click", title, 1), button: "right" }), undefined);
  assert.equal(view.handleMouse(mouse("wheel", title)), undefined);
});

test("number and time formats", () => {
  assert.deepEqual([940, 76_400, 200_000, 1_000_000, 1_234_567].map(formatTokens), ["940", "76.4k", "200k", "1M", "1.2M"]);
  assert.deepEqual([12, 4_200, 72_000, 3_900_000].map(formatDuration), ["12ms", "4.2s", "1m12s", "1h5m"]);
  assert.deepEqual([30_000, 120_000, 3_600_000, 3_960_000, 90_000_000].map(formatAge), ["<1m", "2m", "1h", "1h6m", "1d1h"]);
  assert.deepEqual([42_000, 3_723_000].map(formatClock), ["0:42", "1:02:03"]);
  assert.deepEqual(["2d23h", "2h13m", "20d23h", "13m", "<1m", "due"].map(shortAge), ["2d", "2h", "20d", "13m", "<1m", "due"]);
});

/** A theme whose tokens come from `tokens` (grey otherwise); records what each paint asks for. */
function recordingTheme(tokens: Readonly<Record<string, string>>) {
  const seen: unknown[] = [];
  const theme = {
    name: "t",
    colors: new Proxy({}, { get: (_target, token) => parseColor(tokens[String(token)] ?? "#6e7680") }),
    style: (text: string, options: { fg?: unknown }) => {
      seen.push(options.fg);
      return text;
    },
    bold: (text: string) => text,
  } as unknown as Theme;
  return { theme, seen };
}

const MOCHA_TOKENS = {
  text: "#cdd6f4",
  borderMuted: "#45475a",
  mdLink: "#89b4fa",
  syntaxOperator: "#89dceb",
  syntaxType: "#f9e2af",
  syntaxString: "#a6e3a1",
  syntaxNumber: "#fab387",
  syntaxKeyword: "#cba6f7",
  syntaxVariable: "#eba0ac",
};

/** Pi's built-in dark theme (dark.json): a grey operator colour, keywords as blue as links. */
const PI_DARK_TOKENS = {
  text: "okhsl(234 3% 89%)",
  borderMuted: "okhsl(229 8% 53%)",
  mdLink: "okhsl(232 54% 67%)",
  syntaxOperator: "okhsl(229 6% 67%)",
  syntaxType: "okhsl(295 50% 67%)",
  syntaxString: "okhsl(52 67% 67%)",
  syntaxNumber: "okhsl(159 59% 67%)",
  syntaxKeyword: "okhsl(232 54% 67%)",
  syntaxVariable: "okhsl(202 58% 67%)",
};

/** Pi's installed light.json uses the same token families at lower lightness. */
const PI_LIGHT_TOKENS = {
  text: "okhsl(225 5% 27%)", borderMuted: "okhsl(235 7% 66%)",
  mdLink: "okhsl(231 68% 47%)", syntaxOperator: "okhsl(229 8% 47%)", syntaxType: "okhsl(295 60% 46%)",
  syntaxString: "okhsl(52 84% 46%)", syntaxNumber: "okhsl(159 75% 46%)",
  syntaxKeyword: "okhsl(231 68% 47%)", syntaxVariable: "okhsl(203 73% 46%)",
};

const PANEL_ROLES = ["session", "context", "usage", "quota", "activity", "git", "workspace", "tools"] as const;

function panelColors(tokens: Readonly<Record<string, string>>, mode: "theme" | "vivid"): unknown[] {
  const { theme, seen } = recordingTheme(tokens);
  const palette = new Palette(theme, mode);
  for (const role of PANEL_ROLES) palette.paint(seg("x", role));
  return seen;
}

const hueGap = (first: number, second: number) => Math.min(Math.abs(first - second) % 360, 360 - (Math.abs(first - second) % 360));

test("palette: seven theme tokens stay intact and quota bisects the largest circular hue gap", () => {
  const colors = panelColors(MOCHA_TOKENS, "theme");
  const tokens = ["mdLink", "syntaxOperator", "syntaxType", "syntaxString", "syntaxNumber", "syntaxKeyword", "syntaxVariable"];
  assert.deepEqual(colors.filter((_color, index) => index !== 3), tokens);
  const channels = tokens.map((token) => colorToOkhsl(parseColor(MOCHA_TOKENS[token as keyof typeof MOCHA_TOKENS])));
  const quota = colorToOkhsl(colors[3] as Color);
  const hues = channels.map((color) => color.h).sort((a, b) => a - b);
  const gaps = hues.map((hue, index) => ({ hue, gap: (hues[index + 1] ?? hues[0] + 360) - hue }));
  const largest = gaps.sort((a, b) => b.gap - a.gap)[0];
  // okhslColor quantizes the result to integer RGB channels.
  assert.ok(hueGap(quota.h, (largest.hue + largest.gap / 2) % 360) < 0.2);
  assert.ok(Math.abs(quota.s - channels.reduce((sum, color) => sum + color.s, 0) / 7) < 0.005);
  assert.ok(Math.abs(quota.l - channels.reduce((sum, color) => sum + color.l, 0) / 7) < 0.005);
});

test("palette: all eight panel hues stay at least twenty degrees apart in theme and vivid modes", () => {
  for (const [name, tokens] of Object.entries({ mocha: MOCHA_TOKENS, dark: PI_DARK_TOKENS, light: PI_LIGHT_TOKENS })) {
    for (const mode of ["theme", "vivid"] as const) {
      const colors = panelColors(tokens, mode).map((color) => colorToOkhsl(typeof color === "string" ? parseColor(tokens[color as keyof typeof tokens]) : color as Color));
      assert.equal(colors.length, 8);
      for (const [index, color] of colors.entries()) {
        assert.ok(color.s >= 0.25, `${name} ${mode} saturation ${color.s}`);
        for (const [otherIndex, other] of colors.slice(0, index).entries()) {
          assert.ok(hueGap(color.h, other.h) >= 20, `${name} ${mode}: ${PANEL_ROLES[index]} too close to ${PANEL_ROLES[otherIndex]}`);
        }
        if (mode === "theme" && name !== "mocha") assert.ok(Math.abs(color.l - (name === "dark" ? 0.67 : 0.4633)) < 0.02);
      }
    }
  }
});

test("palette: vivid keeps its hues on a light background, darker", () => {
  assert.deepEqual(panelColors(MOCHA_TOKENS, "vivid")[0], rgbColor(110, 168, 254));
  const light = panelColors({ ...PI_DARK_TOKENS, text: "okhsl(225 5% 27%)" }, "vivid").map((color) => colorToOkhsl(color as Color));
  for (const color of light) assert.ok(Math.abs(color.l - 0.5) < 0.02, `lightness ${color.l}`);
});

test("palette: mono and the muted breakdown part", () => {
  const { theme, seen } = recordingTheme(MOCHA_TOKENS);
  const palette = new Palette(theme, "mono");
  for (const panel of PANEL_ROLES) {
    palette.paint(seg("x", panel));
    palette.paint(seg("x", `tint:${panel}`));
  }
  new Palette(theme, "theme").paint(seg("x", "part:other"));
  assert.deepEqual(seen, [...PANEL_ROLES.flatMap(() => ["text", "dim"]), "muted"]);
});

const quotaOk = (windows: readonly QuotaWindow[], id: "claude" | "codex" | "copilot" = "claude"): Extract<QuotaProviderState, { kind: "ok" }> => ({
  id, label: QUOTA_PROVIDER_LABELS[id], kind: "ok", plan: "Pro", fetchedAt: NOW, windows,
});

function quotaRows(quota: QuotaState, tier: Tier = "compact", view = testView(), clock = NOW) {
  const width = tier === "compact" ? 26 : 31;
  const panel = buildPanel("quota", sampleSnapshot({ quota, clock }), view, tier, width);
  assert.equal(panel.role, "quota");
  for (const line of panel.rows) assert.ok(visibleWidth(rowText(line)) <= width, `overflow at ${width}: ${rowText(line)}`);
  return { ...panel, text: panel.rows.map(rowText).join("\n") };
}

test("quota empty states distinguish off, no providers, loading and missing authentication", () => {
  for (const { tier } of TIERS) {
    const off = quotaRows({ mode: "off", providers: [] }, tier);
    assert.equal(off.title, "QUOTA");
    assert.equal(off.text, "quota panel off");
    assert.equal(off.summary, "off");
    assert.equal(quotaRows({ mode: "active", providers: [] }, tier).text, "no providers configured");
    for (const kind of ["loading", "missing"] as const) {
      const providers = QUOTA_PROVIDERS.map((id) => ({ id, label: QUOTA_PROVIDER_LABELS[id], kind }));
      const result = quotaRows({ mode: "active", providers }, tier);
      assert.equal(result.title, "QUOTA");
      assert.equal(result.text, kind === "loading" ? "loading…" : "no provider auth found");
      assert.equal(result.summary, kind === "loading" ? "" : "no auth");
    }
    const loadingWithMissing = quotaRows({
      mode: "active",
      providers: [
        { id: "claude", label: "Claude", kind: "loading" },
        { id: "gemini", label: "Gemini", kind: "missing" },
      ],
    }, tier);
    assert.equal(loadingWithMissing.text, "loading…");
    assert.equal(loadingWithMissing.summary, "");
  }
});

test("quota mixed providers hide missing authentication and count visible providers in summary", () => {
  const quota: QuotaState = { mode: "active", providers: [
    quotaOk([{ id: "5h", label: "5h", usedPercent: 25 }]),
    { id: "codex", label: "Codex", kind: "expired" },
    { id: "gemini", label: "Gemini", kind: "missing" },
    { id: "copilot", label: "Copilot", kind: "missing" },
    { id: "opencode", label: "OpenCode Go", kind: "no-plan" },
  ] };
  for (const { tier } of TIERS) {
    const panel = quotaRows(quota, tier);
    assert.equal(panel.title, "QUOTA · used");
    assert.equal(panel.shortTitle, "QUOTA");
    contains(panel.text, ["✓ Claude", "Pro", "5h", "25%", "sign in again", "no plan"]);
    lacks(panel.text, ["no auth", "Gemini", "Copilot", "25% used", "5H"]);
    assert.equal(panel.rows.filter((line) => rowText(line) === "").length, 2);
    assert.notEqual(rowText(panel.rows[0]), "");
    assert.equal(panel.summary, "1/3 !1");
    const loading = quotaRows({ ...quota, providers: [quota.providers[0], { id: "codex", label: "Codex", kind: "loading" }] }, tier);
    contains(loading.text, ["… Codex", "loading…"]);
    const paused = quotaRows({ ...quota, mode: "paused" }, tier);
    assert.equal(paused.text, panel.text);
    assert.equal(paused.summary, "paused · 1/3 !1");
    const view = testView({ panels: { ...testView().panels, quota: true }, folded: new Set(["quota"]) });
    contains(render(sampleSnapshot({ quota }), tier, view), ["QUOTA · 1/3 !1"]);
  }
});

test("quota error labels and stale success stay visibly distinct from current successful quota", () => {
  const cases: { code: QuotaErrorCode; status?: number; label: string }[] = [
    { code: "rate-limited", label: "rate limited" }, { code: "timeout", label: "timed out" },
    { code: "network", label: "network error" }, { code: "http", status: 403, label: "access denied" },
    { code: "http", status: 503, label: "HTTP 503" }, { code: "http", label: "HTTP error" },
    { code: "invalid-response", label: "unexpected response" }, { code: "source-read", label: "auth unreadable" },
    { code: "unsupported-source", label: "unsupported login" },
  ];
  for (const { tier } of TIERS) for (const { code, status, label } of cases) {
    const quota: QuotaState = { mode: "active", providers: [{
      id: "claude", label: "Claude", kind: "error", code, status,
      lastSuccess: { fetchedAt: NOW - 120_000, windows: [{ id: "5h", label: "5h", usedPercent: 20 }] },
    }] };
    const panel = quotaRows(quota, tier);
    contains(panel.text, [label, "last ok 2m ago"]);
    lacks(panel.text, ["20%", "✓"]);
    const severity = code === "timeout" || code === "rate-limited" ? "warn" : "err";
    assert.ok(panel.rows[0].segs.filter((part) => part.text.trim()).every((part) => part.role === severity));
    assert.ok(panel.rows[1].segs.every((part) => part.role === "faint"));
    assert.equal(panel.summary, "0/1 !1");
  }
});

test("quota used and left update title and flip slim bar fill while consumed usage governs severity", () => {
  for (const used of [25, 70, 90]) for (const { tier } of TIERS) {
    const quota: QuotaState = { mode: "active", providers: [quotaOk([{ id: "5h", label: "5h", usedPercent: used }])] };
    const results = (["used", "left"] as const).map((quotaPercent) => {
      const panel = quotaRows(quota, tier, testView({ quotaPercent, g: glyphsFor("ascii", "mono") }));
      assert.equal(panel.title, `QUOTA - ${quotaPercent}`);
      assert.equal(panel.shortTitle, "QUOTA");
      const line = panel.rows[1];
      const percent = line.segs.find((part) => part.text.includes("%"))!;
      const expected = used >= 85 ? "err" : used >= 70 ? "warn" : "value";
      assert.equal(percent.role, expected);
      assert.equal(percent.text.trim(), `${quotaPercent === "used" ? used : 100 - used}%`);
      const fill = line.segs.filter((part) => part.text.includes("#"));
      assert.ok(fill.every((part) => part.role === (used >= 85 ? "err" : used >= 70 ? "warn" : "ok")));
      return { fill: fill.reduce((sum, part) => sum + part.text.length, 0), cells: line.segs.filter((part) => /^[#.]+$/.test(part.text)).reduce((sum, part) => sum + part.text.length, 0) };
    });
    assert.equal(results[0].cells, results[1].cells);
    assert.ok(used < 50 ? results[0].fill < results[1].fill : results[0].fill > results[1].fill);
  }
});

test("quota columns align across providers and preserve full percentages with compact reset shortening and wrapping", () => {
  const resetsAt = NOW + (20 * 24 + 23) * 3_600_000;
  const quota: QuotaState = { mode: "active", providers: [
    quotaOk([{ id: "premium", label: "premium", usedPercent: 100, resetsAt }, { id: "review", label: "review", usedPercent: 42, resetsAt }]),
    quotaOk([{ id: "flash", label: "2.5-flash", usedPercent: 70, resetsAt }, { id: "extra", label: "extra", usedPercent: 9, resetsAt }], "codex"),
  ] };
  for (const { tier } of TIERS) for (const quotaPercent of ["used", "left"] as const) {
    const panel = quotaRows(quota, tier, testView({ quotaPercent, g: glyphsFor("ascii", "mono") }));
    const lines = panel.rows.map(rowText).filter((line) => line.includes("%"));
    assert.equal(lines.length, 4);
    for (const used of [100, 42, 70, 9]) contains(panel.text, [`${quotaPercent === "used" ? used : 100 - used}%`]);
    assert.equal(new Set(lines.map((line) => line.search(/\s[#.]+(?:\s|$)/))).size, 1, "bar columns align");
    assert.equal(new Set(lines.map((line) => line.indexOf("%"))).size, 1, "percent columns align");
    assert.ok(lines.every((line) => line.endsWith(tier === "compact" && quotaPercent === "used" ? "20d" : "20d23h")));
    lacks(panel.text, ["resets in"]);
  }
  // When even the shortened countdown leaves fewer than 5 bar cells, resets wrap onto the next line.
  const narrowWrapped = buildPanel("quota", sampleSnapshot({
    quota: { mode: "active", providers: [quotaOk([{ id: "long", label: "extralong", usedPercent: 100, resetsAt }])] },
    clock: NOW,
  }), testView(), "compact", 22);
  contains(narrowWrapped.rows.map(rowText).join("\n"), ["100%", "resets in 20d23h"]);
});

test("quota shows unlimited and unavailable windows without invented percentage bars", () => {
  const quota: QuotaState = { mode: "active", providers: [quotaOk([
    { id: "premium", label: "premium", unlimited: true, resetsAt: NOW + 120_000 },
    { id: "review", label: "review" }, { id: "invalid", label: "extra", usedPercent: NaN },
  ], "copilot")] };
  for (const { tier } of TIERS) {
    const panel = quotaRows(quota, tier);
    contains(panel.text, ["unlimited", "unavailable", "2m"]);
    lacks(panel.text, ["%", "━", "─", "█", "NaN"]);
  }
  const longUnlimited: QuotaState = { mode: "active", providers: [quotaOk([
    { id: "long", label: "extralong", unlimited: true, resetsAt: NOW + (20 * 24 + 23) * 3_600_000 },
  ], "copilot")] };
  const compact = quotaRows(longUnlimited, "compact");
  contains(compact.text, ["unlimited", "20d"]);
  lacks(compact.text, ["unlimit…"]);
});

test("quota countdowns are pure snapshot-clock values and become due at the exact reset", (t) => {
  const quota: QuotaState = { mode: "active", providers: [quotaOk([{ id: "5h", label: "5h", usedPercent: 25, resetsAt: NOW + 120_000 }])] };
  const first = quotaRows(quota, "normal");
  contains(first.text, ["2m"]);
  t.mock.method(Date, "now", () => { throw new Error("render must not read the wall clock"); });
  assert.deepEqual(quotaRows(quota, "normal"), first);
  contains(quotaRows(quota, "normal", testView(), NOW + 60_000).text, ["1m"]);
  contains(quotaRows(quota, "normal", testView(), NOW + 120_000).text, ["due"]);
  contains(quotaRows(quota, "normal", testView(), NOW + 180_000).text, ["due"]);
  const wrapped = buildPanel("quota", sampleSnapshot({
    quota: { mode: "active", providers: [quotaOk([{ id: "long", label: "extralong", usedPercent: 100, resetsAt: NOW }])] },
    clock: NOW,
  }), testView(), "compact", 22);
  contains(wrapped.rows.map(rowText).join("\n"), ["resets now"]);
});

test("quota handles wide external labels, slim bars, ascii icons and mono tracks without overflow", () => {
  const quota: QuotaState = { mode: "active", providers: [
    { ...quotaOk([{ id: "long", label: "超长配额窗口名称\u001b[31m", usedPercent: 42, resetsAt: NOW + 90_000_000 }]), label: "\u001b[31mVery long provider name", plan: "Long subscription plan name" },
    { id: "gemini", label: "Gemini long name", kind: "missing" }, { id: "copilot", label: "Copilot long name", kind: "missing" },
  ] };
  for (const { tier } of TIERS) {
    const panel = quotaRows(quota, tier);
    contains(panel.text, ["42%", "━", "─", "…"]);
    lacks(panel.text, ["no auth", "Gemini", "Copilot", "█"]);
    assert.equal(panel.text.includes("\u001b"), false);
    const sampleQuota: QuotaState = { ...quota, providers: [quotaOk([{ id: "premium", label: "premium", usedPercent: 42, resetsAt: NOW + 90_000_000 }])] };
    for (const icons of ["unicode", "ascii"] as const) {
      const view = testView({ g: glyphsFor(icons, "mono"), panels: { ...testView().panels, quota: true } });
      const mono = quotaRows(sampleQuota, tier, view);
      if (icons === "ascii") assert.match(mono.text, /^[\x20-\x7e\n]*$/);
      else contains(mono.text, ["━", "·"]);
      render(sampleSnapshot({ quota: sampleQuota }), tier, view);
    }
  }
});

test("context bar: the track colour fills the rest of the partial cell, in colour only", () => {
  const parts = bar(43.75, undefined, 10, "ok", glyphsFor("unicode", "theme").bar, 1);
  assert.deepEqual(parts, [seg("████", "ok"), { text: "▍", role: "run", bg: "track" }, seg("█████", "track")]);
  const backgrounds = (mode: "theme" | "mono") => {
    const seen: unknown[] = [];
    const theme = { ...recordingTheme(MOCHA_TOKENS).theme, style: (text: string, options: { bg?: unknown }) => (seen.push(options.bg), text) };
    new Palette(theme as Theme, mode).paint(parts[1] ?? seg(""));
    return seen;
  };
  assert.ok(backgrounds("theme")[0] !== undefined);
  assert.deepEqual(backgrounds("mono"), [undefined]);
});
