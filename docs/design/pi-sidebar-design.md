# Pi Sidebar design document

- Package: `@oldsuns/pi-sidebar` 1.0.4; host Pi 1.4.0 (`@earendil-works/pi-coding-agent`, `@earendil-works/pi-tui`), fullscreen TUI only.
- Status: feature complete, every automated check passes; what remains is manual verification (§7.2). Updated 2026-10-29.
- Evidence: `PKG` = `<pi install dir>/node_modules/@earendil-works/pi-coding-agent/`, `TUI` = `@earendil-works/pi-tui/` in the same directory. **Inferred** = read from source, not confirmed by running.

## 0. Summary

1. **What it does**: in fullscreen mode it puts a permanent sidebar to the right of Pi's main window, showing the session, context usage and its breakdown, tokens and cost, run activity, git state and tools.
2. **Hard constraint: the main window behaves exactly as before.** The only change is that the usable width drops by the sidebar's columns. Do not replace or decorate the editor, footer or header; do not patch scrolling, search, selection, copy or mouse routing; open no overlays; register no shortcuts; never take keyboard focus; never write to the session. `npm run rules` rejects calls that break these rules in CI.
3. **How**: Pi's fullscreen layout root goes unchanged into the left cell of an `HStack`; the right cells are two sidebar frames, 36 and 28 columns, only one visible per frame, handed back through `setLayoutRoot()`.
4. **Panels and interaction**: pinned SESSION and CONTEXT; scrollable USAGE, ACTIVITY, GIT, TOOLS and WORKSPACE; one colour per panel. Every setting goes through `/sidebar`; clicking a title folds it, clicking a list row expands it.
5. **Cost**: reading the layout root needs the private field `layoutRoot` (upstream request #9238 was closed as NOT_PLANNED), and Pi resets it when it mounts and when the mode changes. Mitigation in §3.2; CI runs against the latest Pi on every run.

## 1. Goals

| # | Goal | How it is measured |
|---|---|---|
| G0 | **The main window behaves as before** (highest priority) | Apart from the usable width, the transcript, editor, footer, header, keys, scrolling, search, selection and overlays match a Pi without the plugin; after closing, even the width matches |
| G1 | A permanent right sidebar that lays out fully in the remaining width | 28 and 36 chosen automatically, hidden when too narrow, no flapping when the width changes |
| G2 | Session and context state visible at a glance | SESSION and CONTEXT pinned at the top |
| G3 | Colourful, following the theme, still readable without colour | One colour per panel; under `mono` and `NO_COLOR`, glyphs do the distinguishing |
| G4 | Every setting behind a slash command; expanding and folding by mouse | Each setting has a subcommand; clicks never take focus |
| G5 | Does not slow Pi down, coexists with other extensions, degrades safely when structures change | Render throttling and incremental scans (§4.10); one zero-line widget; on failure it stops |
| G6 | Quality that lasts | CI runs typecheck, tests, rules, package and docs checks on three systems, including the latest Pi |

Non-goals: anything that changes the main window's behaviour; shortcuts; widths other than 28 and 36 and drag-to-resize; a sidebar in regular mode; switching or deleting sessions; modifying the session or context (read-only); project-level configuration.

## 2. Platform facts

Only the facts the design rests on; everything else is in the source.

| # | Fact | Evidence | Consequence |
|---|---|---|---|
| F2–F3 | The fullscreen layout root is `VStack([ScrollView(transcript, primary), dock])`; `setLayoutRoot()` is public, `tui.mode` is a public read-only field, but the root has no getter and `layoutRoot` is private; Pi resets it on mount and on mode switch | `chat-viewport.js:1-27`; `TUI/dist/tui.d.ts:219,249-253`; `interactive-mode.js:587-594` | The root goes unchanged into an HStack; reading it needs private access and must degrade |
| F5 | The `tui` an extension receives is a stable Proxy; lifting a method out and reassigning it recurses (inferred) | `tui-renderer.js:36-66` | Never rewrite methods on `tui` |
| F9 | The wheel goes first to the ScrollView under the pointer, then to primary if that one has nothing left to consume or there is none | `tui-alt-screen.js:806-818` | Each sidebar cell is a ScrollView that consumes the whole wheel delta itself |
| F11 | The widget container below the editor adds no blank line | `interactive-mode.js:1938-1951` | The zero-line HostProbe lives here, so the main window is unchanged |
| F14 | The transcript printed on exit does not go through the layout root | `interactive-mode.js:596-603` | Exit output never mixes with the sidebar |
| F16 | The footer's token and cost totals walk every entry; the hit rate comes from the last assistant message | `components/footer.js:96-115` | Same accounting, scanned incrementally |
| F26 | `context_with_system` runs after every `context` handler and receives the system message with `content`, `sections` and `toolsAdded`; the sidebar returns nothing, so later handlers see the same message | `runner.js:1019-1055` | The request composition can be estimated as observed, but later handlers or proxies may still rewrite it |
| F27 | Mouse down goes to the deepest component's `handleMouse` under the pointer; taking the press means the release delivers `click` and no selection starts; only `focus: true` moves focus | `tui-alt-screen.js:644-676,707-772` | Only actionable rows take the press; focus is never requested |
| F28 | `estimateTokens()` is exported from the package entry: characters / 4 rounded up, images as 4800; unknown roles return 0; it throws when tool arguments have not arrived | `compaction.js:182-252` | The breakdown uses Pi's own accounting and the same fallback when it throws |
| F31 | `pi.exec` starts with `shell: false` and supports only `cwd`, `timeout` and `signal` | `exec.js:10-73` | git hardening has to go through command-line arguments (SEC-1) |
| F33–F34 | `buildSessionProjection().messages` is the current branch after compaction and context edits; `getTree()` returns a copy; `turnIndex` starts at 0 for each run | `session-manager.d.ts:131-154,321,340`; `agent-session.js:900-918` | Branches = leaves; the turn shown = `turnIndex + 1` |
| F35 | `renderLayoutFrame` reuses the original line only for boxes that start at column 0 and fill the row; every other line is composited through `compositeTuiLine` and re-parsed | `layout.js:223-251` | One box per sidebar line (PERF-6) |
| F36 | In the built-in dark and light themes `syntaxOperator` is grey and `syntaxKeyword` shares its colour with `mdLink` | `dark.json`, `light.json` | `theme` colours must detect that and switch to their own hues (R-4) |

## 3. Approach

### 3.1 Options considered

| Option | How | Problem | Verdict |
|---|---|---|---|
| A. Wrap the layout root | `setLayoutRoot(HStack([root, sidebar36, sidebar28]))` | Only the main area narrows; needs private access; must re-wrap after a mode switch | ✅ chosen |
| B. Non-capturing overlay | `tui.showOverlay(c, {nonCapturing: true, anchor: "right-center"})` | Covers long lines and the footer on the right; the mode cannot change while it exists | ❌ |
| C. Terminal compositing | Rewrite `terminal.columns`, hijack the rendered output | Scroll smearing and polluted copy; recursion risk behind the Proxy | ❌ |
| D. Side by side inside a widget, footer or editor | Take a dock slot | Changes the main window's slots; only a few rows tall | ❌ |

### 3.2 The chosen approach: wrap the layout root

```
TuiAltScreen.layoutRoot
└─ HStack
   ├─ VStack (Pi's original root, unchanged)   basis 0 · grow 1 · shrink 1 (no minSize)
   ├─ SidebarFrame(normal)                     basis 36 · visible = (pickWidth(vp) === 36)
   └─ SidebarFrame(compact)                    basis 28 · visible = (pickWidth(vp) === 28)
      └─ VStack
         ├─ SidebarScroll(PanelsView(header))  SESSION and CONTEXT, pinned; consumes the wheel
         ├─ SidebarScroll(PanelsView(body))    primary:false · consumes the whole wheel delta
         └─ SidebarScroll(EdgeFiller)          at 28 only: "│ " drawn to the bottom
```

The leading edge of each line (one blank column at 36, `│ ` at 28) is drawn inside the line, and each line is drawn by exactly one box (F35, PERF-6). Switching width is nothing but the two `visible` callbacks; the main area gets no `minSize`, so when the sidebar is hidden the width equals the terminal's (MAIN-1).

- **Getting `tui`**: register a zero-line widget below the editor under the key `pi-sidebar:host` (F11). The factory receives the stable `tui` Proxy and the theme immediately; the widget renders every frame and doubles as the layout root's watchdog. This is the plugin's only presence in the main window.
- **Mounting**: `sync()` runs outside rendering via `queueMicrotask`. `port.root()` reads `tui.layoutRoot` (the only private access) and it must be a `VStack` or `HStack`, otherwise fail closed; skip when it is already this plugin's wrapper or is wrapped by something else; a stale wrapper is unwrapped first. Then `new HStack([{component: base, basis: 0, grow: 1, shrink: 1}, frame36, frame28])`, tag it with `Symbol.for("@oldsuns/pi-sidebar:owner")`, keep the original root, and `setLayoutRoot`.
- **Conflicts and unmounting**: a replaced original root is counted once; more than 5 times in 60 seconds enters `failed` and yields (a mode switch restoring the same object does not count). If `layoutRoot` is still this plugin's wrapper it is unwrapped; if it is wrapped by something else, both frames go `visible: false`. fullscreen → regular enters `inactive` without a word, and the next frame after returning re-wraps; the exit transcript does not go through the layout root (F14).
- **Width**: with `auto`, 36 needs the main area to be at least `minMainWidth + 46` (default 110) and 28 at least `minMainWidth` (default 64), otherwise it hides; a fixed 28 or 36 needs only `minMainWidth` and hides when it does not fit. Stepping up to a wider choice needs 4 more columns (hysteresis). The choice is a pure function: the same width always yields the same answer.

| Terminal columns | Sidebar | Main area | Style |
|---|---|---|---|
| ≥ 146 | 36 | cols − 36 (≥ 110) | rounded box |
| 92–145 | 28 | cols − 28 (64–117) | title rule |
| ≤ 91 | hidden | full width | — |

Going from narrow to wide, the 28-column sidebar appears at 96 columns and steps up to 36 at 150. Content width is 31 at 36 and 26 at 28. Under 28 terminal rows, SESSION and CONTEXT merge into one 3-line compact box; under 12 rows only that box is drawn.

- **Inside the sidebar**: `PanelsView` renders into lines, cached on `(snapshot version, width, settings version, palette)`; `EdgeFiller` fills to the bottom at 28 only. Both sit in `SidebarScroll` (its `scrollBy` always returns 0), so the wheel never moves the transcript (F9). A panel is a pure function `(snapshot, view, tier, width) => Panel`, with box and title rules drawn uniformly.
- **Mouse**: `PanelsView` implements `handleMouse` (F27) and takes the left press only on rows that carry an action, executes only when `clickCount === 1`, and never returns `focus: true`; other rows select text as usual. Clicking a title folds or unfolds it (saved in `folded`), clicking a breakdown estimate row (`Pre-provider` or `Local history`) expands the detail (saved), clicking `… N more` or `▸ names` expands the list (this session only).

### 3.3 Data flow

```
Pi events ─► controller handlers (synchronous, each with its own try/catch) ─► store: version++
git monitor / ticker ────────────────────────────────────────────────────────► store
       ▼ throttled requestRender (≥ 200ms while running, next tick when idle)
PanelsView.render(width) ─► read the snapshot, hit the (version, width, settings, palette) cache
mouse click ─► handleMouse ─► controller.act(action) ─► settings / expanded state ─► render
```

### 3.4 States

| State | Meaning | Entered by | Left by |
|---|---|---|---|
| `idle` | Loaded, `tui` not yet available | The factory returns | HostProbe registers → `probing` |
| `probing` | Waiting to wrap the layout root | HostProbe registered | `sync()` succeeds → `mounted`; regular → `inactive` |
| `mounted` | Wrapped; sidebar at 28 or 36, 0 on a narrow screen | A successful wrap | `/sidebar off` → `disabled`; regular → `inactive` |
| `inactive` | Regular mode: nothing shown, nothing said | `tui.mode === "regular"` | Back to fullscreen → `mounted` |
| `disabled` | Turned off by the user, original root restored | `/sidebar off`, `enabled: false` | `/sidebar on` |
| `failed` | Shape check failed or conflicts flapped; disabled, main window untouched | HOST-1, HOST-5 | `/sidebar on` retries, or `/reload` |

## 4. Plugin rules

Code review cites these numbers; §4.0 has the highest priority.

### 4.0 The main window stays unchanged (highest priority)

- **MAIN-1** The only allowed effect is that, while the sidebar is visible, the usable width drops by 28 or 36 columns; hiding, turning off or unmounting restores it.
- **MAIN-2** Do not replace, wrap or decorate main-window components: `setEditorComponent`, `setFooter`, `setHeader`, `setWorkingMessage`, `setWorkingIndicator`, `setWorkingVisible`, `setHiddenThinkingLabel`, `setToolsExpanded` and `setTheme` are forbidden.
- **MAIN-3** Do not change interaction: do not patch scrolling, search, selection, copy or mouse routing; do not call `showOverlay`/`hideOverlay`, open no dialogs; do not register `onTerminalInput` or `addInputListener`; the sidebar never takes keyboard focus.
- **MAIN-4** Do not draw in the main window: no `setStatus`, no `setTitle`; `setWidget` only for the zero-line HostProbe; `notify` only to echo a command or explain why the sidebar stopped.
- **MAIN-5** Register no shortcuts.
- **MAIN-6** Do not write the session, change the context, the tool set or the model, and event handlers return nothing; git runs read-only commands only.
- **MAIN-7** Changes to the layout root are limited to putting the original root in the HStack's left cell.
- **MAIN-8** Do not call `setTheme`; colours stay inside the sidebar. `scripts/check-rules.mjs` scans `src/` and rejects those calls, prototype patching, direct terminal writes, and reading `layoutRoot` outside `host/layout-host.ts`.

### 4.1 Package and layout

- **PKG-1** `"type": "module"`, `"pi": { "extensions": ["./src/index.ts"] }`, `keywords` includes `"pi-package"`; jiti loads the source directly, nothing is built; `files` holds `src/`, `bin/` and the README.
- **PKG-2** Both host packages go in `peerDependencies` with the range `"*"`.
- **PKG-3** Import only `@earendil-works/*`.
- **PKG-4** No runtime and no dev dependencies: typecheck and tests use the installed Pi's packages (`scripts/pi-root.mjs`), and CI installs Pi from npm.
- **PKG-5** The README states the prerequisites, commands, settings file, how it works, the git safety notes and the development commands.
- **PKG-6** Versioning starts at 1.0.0; the licence is MIT (`LICENSE`, matched by `package.json`).
- **PKG-7** The source uses erasable TypeScript syntax only, so Node runs the tests directly.
- **PKG-8** The CLI lives in `bin/pi-sidebar.ts` and not in `src/`: the §4.0 scan only constrains the extension itself. The CLI uses only Node's standard library and the pure functions in `src/quota/`, loads no TUI, and prints through `console.log`.

Install: `pi install npm:@oldsuns/pi-sidebar`. The README's preview images use absolute GitHub raw URLs so the npm page loads them directly; `docs/` is not packaged. The npm page notes are updated with each release.

### 4.2 Lifecycle

- **LIFE-1** The factory only registers: it starts no timer, no subprocess, no listener, and reads no file.
- **LIFE-2** `session_start`: stop everything from the previous run first; return immediately outside the TUI; read the config, build the full snapshot, create the git monitor, register the HostProbe.
- **LIFE-3** `session_shutdown`: idempotently unwrap the layout, stop git (aborting the process), stop the clock, cancel pending renders, drop the `ui` and theme references, remove the HostProbe.
- **LIFE-4** Do not keep `ctx` in a closure.
- **LIFE-5** The clock runs only while the sidebar is visible: once a second while running or compacting, once every 30 seconds when idle.

### 4.3 Layout integration and private access

- **HOST-1** Exactly one private access is allowed: reading `tui.layoutRoot` inside `tuiPort()` in `host/layout-host.ts`, after confirming `isViewportTUI(tui)` and `tui.mode === "fullscreen"`; what it reads must be a `VStack` or `HStack`.
- **HOST-2** Do not patch methods on `tui`, the renderer or any Pi component (prototypes included); do not write to the terminal; extend only public classes exported by pi-tui.
- **HOST-3** The owner marker uses `Symbol.for`; unmounting restores only this plugin's own wrapper, and a stale wrapper is replaced rather than wrapped again.
- **HOST-4** `setLayoutRoot` runs only outside the render path, and git and clock adjustments caused by a width change are deferred past the frame too.
- **HOST-5** More than 5 replacements of the layout root by a different object within 60 seconds enters `failed`; a failed shape check or a throwing `setLayoutRoot` always fails closed, with one `notify` and the reason in `/sidebar status`.
- **HOST-6** ScrollViews inside the sidebar must set `primary: false`.

### 4.4 Rendering

- **R-1** Every line stays within its allotted width, measured with `visibleWidth`; truncation uses `truncatePlain` (`truncateToWidth` inserts `\x1b[0m` on both sides of the ellipsis and cuts coloured runs); CJK counts by display width.
- **R-2** `render` only reads the snapshot: no Pi API calls, no walking entries, no I/O; elapsed time comes from the snapshot's `clock`.
- **R-3** Results are cached on `(snapshot version, width, settings version, palette)`; a theme change calls `invalidate()` and recomputes the palette.
- **R-4 Colours**: always obtained through `palette`, then emitted through `theme.style`.
  - `theme`: take the theme's tokens; a faint border = `mixColors(panel colour, borderMuted, 0.35, "srgb")`, and the progress track the same way at 0.72 (OKLCH mixes warm colours toward the bluish `borderMuted` and comes out red). The last used cell uses a partial block `▏…▉` and that cell is filled with the track colour, otherwise the terminal background shows to the right of it; under `mono` the track is a `░` pattern with no background.
  - When all seven panel tokens have colour (OKHSL saturation ≥ 0.25) and pairwise hue distance ≥ 20°, use them as they are (catppuccin mocha); otherwise switch to their own hues, with saturation and lightness taken as the average of the theme's coloured panel tokens (the built-in dark and light themes fall here, F36).
  - `vivid`: a fixed RGB palette, semantic colours from the theme; on a light background, the same hues at saturation 0.9 and lightness 0.5. `mono`: only `text`, `muted`, `dim`, bold and the semantic colours, with the breakdown using patterns; `NO_COLOR` forces mono.
- **R-5 Glyphs**: single-column glyphs only; the breakdown legend uses `■` (`█` fills the cell, so neighbouring legend entries merge into a bar); `icons ascii` swaps every glyph for ASCII and turns the scrollbar off.
- **R-6** `render` is wrapped in try/catch; on failure it shows `sidebar error (see /sidebar status)` and records the error.
- **R-7** Do not implement `handleInput`; `handleMouse` handles only the left press and clicks.
- **R-8** Truncate by meaning: paths keep their tail (`…ssion-manager.ts`), commands and search strings keep their head (`git status --sh…`), model ids and session names elide at the end; numbers use a compact form (`182.3k`, `$1.284`).

### 4.5 Data and refresh

- **D-1 Context**: `getContextUsage()` is the source of truth; `undefined` shows "context window unknown"; `null` tokens show `?` with a note that it updates after the next reply.
- **D-2 Auto-compaction threshold**: the same rule as Pi. With `compaction.enabled` false there is no threshold — no `┊` and no threshold line; otherwise the threshold is `contextWindow − reserveTokens`, where `reserveTokens` comes from the model override, then the global value, then 16384.
- **D-3 Tokens and cost**: the footer's accounting (F16), totalled over the whole session; only new entries are scanned, and a shrinking entry count triggers a full rescan.
- **D-4** `reasoning` is already inside `output`, so it is not added again.
- **D-5 Hit rate**: `cacheRead / (input + cacheRead + cacheWrite)` of the last assistant message; `—` when the cache was never used.
- **D-6 Billing type**: `isUsingOAuth(model)` true shows `subscription`, otherwise `metered`.
- **D-7 Storage state**: no session file path is `in-memory`; a path with no messages is `new`; otherwise `saved`.
- **D-8 Throttling**: every snapshot change requests a render; while running, two renders are at least `renderThrottleMs` apart (200ms), and when idle they merge into the next tick.
- **D-9 When data is read**: context, usage and storage state read on session-level events and on `message_end` and `turn_end`; the breakdown is recomputed at `context_with_system` from the observed request, and the end of a turn, run or compaction does not overwrite a request snapshot. A new session, a branch jump or a model switch resets to the local estimate; the local estimate is refreshed at the end of a turn, run or compaction only when no request was observed. The branch count walks the tree only on a few session-level events; tools are read at `session_start`, `agent_start`, `turn_end`, `agent_settled` and `mcp_servers_change`.
- **D-10 git**: one refresh runs `status --porcelain=v2 -z --branch` and `diff HEAD --numstat -z`, or with no commits `diff --cached` plus `diff`; binary files show `bin` and untracked ones `new`; conflicts first, untracked last, everything else by added+removed descending.
- **D-11 Context breakdown**:
  - Six classes: System (prompt and sections), Tools (tool definitions), Messages (text, thinking, tool-call names and arguments), Tool results, Summary, Other (custom messages, user bash that is not excluded); image blocks are counted separately and `!!` commands are excluded.
  - Each message is estimated with `estimateTokens` (F28); when it returns 0 or throws, the same rule is applied by hand. The total carries `~`, and each share uses that total as its denominator; the progress bar and tokens / window come from Pi's `getContextUsage()` independently.
  - `Pre-provider` uses the messages, system prompt and tool definitions observed at the last `context_with_system`, storing numbers only; later handlers or proxies may still rewrite them, so it is not what the model actually received. `Local history` uses the current branch projection, Pi's current system prompt and the enabled tool definitions, and does not reuse the old request's parts.
- **D-12 First token and speed**: `before_provider_request` records the request time, and the first `message_update` with more than 0 tokens gives the TTFT; after that an estimate at most every 150 milliseconds shows `~N tok/s`; `message_end` divides `usage.output` by the streaming duration for the final value, keeping the estimate when that is under 0.25 seconds. Samples accumulate over the run and two or more show `Avg`. TTFT < 2s and ≥ 50 tok/s use the success colour; TTFT ≥ 5s or < 20 tok/s use the warning colour.
- **D-12a Tool counts**: this run's tools are counted as ok, failed or cancelled; a tool still running at the end counts as cancelled when it was aborted, otherwise as failed. A new run resets the counts; the recent-tools list is kept.
- **D-13 This run's increment**: `agent_start` records a baseline, after which `+N this run` is shown and the trailing progress cells take the accent colour; switching sessions, jumping branches or compacting resets it.
- **D-14 Queued messages**: set true by an `input` carrying `streamingBehavior`; on `turn_start`, `turn_end` and `agent_settled` it follows `hasPendingMessages()`.
- **D-15 Tools**: enabled ones come from `getActiveTools()`; the total counts `getAllTools()` whose `exposure` is not `hidden`; sources are split by the `mcp__` prefix or `builtin:mcp`, the `builtin:` prefix, and the rest into mcp / builtin / ext.

### 4.6 Interaction

- **UX-1** `/sidebar` is the only entry point and without arguments equals `toggle`; every setting has a subcommand (§5.3) that takes effect immediately and is written to the config; every click that can be saved has a matching command.
- **UX-2** Subcommands and values are completed, and each completion is a complete argument.
- **UX-3** Every command echoes one `notify` line; invalid arguments echo the usage and change nothing.
- **UX-4** Turning the sidebar off by hand unmounts it and restores the layout; hiding on a narrow screen only zeroes the width.
- **UX-5** Regular mode says nothing on its own, and explains itself only when `/sidebar on` is run.
- **UX-6** `/sidebar status` prints the mode, mount state, why it is hidden, width, colours, panels and folds, breakdown source, git, host counters, config path and the most recent errors (§6.7).

### 4.7 Coexisting with other extensions

- **CO-1** The only slot taken is the zero-line `belowEditor` widget; only one command name, `sidebar`, is registered.
- **CO-2** Whatever other extensions draw in the main window renders at the narrowed width; Pi's own overlays composite over the whole screen and may cover the sidebar, which is left alone.
- **CO-3** Nesting with extensions that also wrap the layout root is allowed, and a mutual override yields (HOST-5); observing `context_with_system` returns nothing, so other extensions' rewrites are unaffected.

### 4.8 Configuration and persistence

- **CFG-1** There is one user-level config, `join(getAgentDir(), "pi-sidebar.json")`; `PI_SIDEBAR_CONFIG` points elsewhere (tests).
- **CFG-2** Unknown keys are ignored and reported in `/sidebar status`; out-of-range numbers are clamped; unknown panel names in `folded` are ignored.
- **CFG-3** Writes go to a temporary file and are renamed into place, keep unknown keys, and store only what differs from the defaults.
- **CFG-4** When the file is not valid JSON it is not overwritten: the command echoes the error and this run uses in-memory settings.

### 4.9 Safety and errors

- **SEC-1 git hardening**: `pi.exec` cannot set environment variables, so every call carries the fixed arguments `git --no-pager --no-optional-locks -c core.fsmonitor=false -c core.untrackedCache=false`, and `diff` adds `--no-ext-diff --no-textconv --no-color`; only `status` and `diff` run, offline and without prompts. Residual risk: a repository's configured clean/smudge filters can still run during `status`; after `/sidebar git off` no git process starts at all.
- **SEC-2** External text — branch names, file names, session names, model names, tool names and arguments — has terminal sequences and control characters stripped and is merged onto one line before display.
- **SEC-3** No reading credentials, no `getApiKey*` calls; the billing type uses only the boolean-returning `isUsingOAuth`.
- **SEC-3a quota exception (QUOTA panel)**: `src/quota/` may read the login files each CLI already keeps (`~/.claude/.credentials.json`, `~/.codex/auth.json`, `~/.gemini/oauth_creds.json`, `~/.config/github-copilot/hosts.json`, `~/.local/share/opencode/auth.json`) plus Pi's own `auth.json`, only to make one request to that vendor's own usage endpoint; the read order and endpoints are in the README's Quota section. A token stays in memory: never rendered, logged, written to the session, written to `pi-sidebar.json`, or put in a snapshot — snapshots carry only percentages, reset times and plan names. While the panel is off, no login file is read and no request is made; a 401/403 shows `sign in again` and never the token or the response body.
- **SEC-4** git commands are time-limited, at most one process at a time, and an in-flight process is aborted when the session closes.
- **SEC-5 API keys (optional, secondary source)**: `<agent-dir>/pi-sidebar-keys.json` holds keys the user supplies, directory 0700 and file 0600, with `PI_SIDEBAR_KEYS` pointing elsewhere. It is read only when that provider has no usable CLI login file, and only to make one request to that vendor's own endpoint and to its organization usage endpoint. A key is never rendered, logged, written to the session or put in a snapshot, and `/sidebar quota key` shows only the provider and the last four characters. A key is validated with `GET /v1/models` before it is written and is not stored when validation fails; removal goes only through `pi-sidebar key rm`. Copilot and OpenCode have no key-based usage API, so the command refuses them with that reason. Only `bin/pi-sidebar` writes the file; the extension only reads it.

- **ERR-1** Every handler has its own try/catch; context, usage, storage, breakdown and tools are read independently, so one failure does not affect the others.
- **ERR-2** On failure the sidebar is turned off and the main window restored, without repairing Pi's internals; only the last 20 errors are kept, read through `/sidebar status`.
- **ERR-3** A git panel error takes one line each: `not a git repository`, `git: git not found`, `git: slow (retry in Ns)`, `git: unsafe repository`; anything else shows the first line of stderr.

### 4.10 Performance budget

- **PERF-1** A cache hit makes `render` almost free.
- **PERF-2** While streaming, deliberate redraws stay under 5 per second.
- **PERF-3** Usage scans only new entries; the branch count walks the tree only on session-level events and at the end of a run; `message_update` estimates on every event before the first token, then at most every 150 milliseconds.
- **PERF-4 git**: event-driven with debounce (≥ 5 seconds while running, 500ms when idle, 1.5 seconds after a `!` command); polling only while visible and idle (15 seconds by default); after a timeout the timeout doubles to 10 seconds and the interval doubles to 2 minutes, and success restores both.
- **PERF-5** The palette is recomputed only when the theme or the colour mode changes.
- **PERF-6** Wrapping adds one composition per main-area line, which is the inherent cost of a split view; each sidebar line uses exactly one box, and at 28 the `│ ` below the panels is drawn by a single `EdgeFiller` box. Benchmarks in §7.3.
- **SEC-6 Another app's database (OpenCode 2)**: OpenCode keeps its logins in `<data dir>/opencode.db` (the `credential` table), so that file is opened read-only, with one query, and closed in the same call (`OPENCODE_DB` overrides the path). Nothing is written, no WAL checkpoint runs, and a database that is missing, busy or malformed is simply "no login". A token found there is treated exactly like a CLI token: it lives for one request, and it is never refreshed, because a refresh would rotate the credential out from under OpenCode.
- **PERF-7 quota**: refreshes only while the sidebar is visible and the panel is on; at most one request at a time, 8 seconds total timeout, wait doubling after a failure (capped at 4 hours) and restored on success; closing the panel or ending the session aborts an in-flight request. Renders hit the cache, and a line's content comes only from the snapshot.

### 4.11 Testing and CI

- **TEST-1** Unit tests for pure functions: width, config, git parsing, usage, breakdown (checked against the real `estimateTokens`), tool counts, activity (counts, cancellation, TTFT, streaming estimate, final speed, average), context thresholds, state, formatting, truncation, every panel at both widths, both glyph sets and expanded/folded, and colour selection under three themes.
- **TEST-2** Controller tests: a fake `pi`, `ctx` and simulated clock drive a whole run; both breakdown sources, isolation when one read fails, the saved scope of clicks, no git process after git is turned off, no response after `session_shutdown`; the extension entry confirms the registered events and commands, and that no handler returns anything.
- **TEST-3** layout-host with a fake port and the real `renderLayoutFrame`: mounting, width and hysteresis, Pi resetting the root, mode switches, restoring on close, yielding on conflict, nesting, stale wrappers, unknown shapes, a short terminal, and one box per line, `│ ` drawn to the bottom, every cell inside a ScrollView that consumes the wheel delta.
- **TEST-4** Mouse: only actionable rows take the press, a single click executes once, the second click of a double click does not execute, right clicks and the wheel are ignored, and focus is never requested.
- **TEST-5** git integration tests in temporary repositories: before and after a commit, renames, binaries, subdirectories, conflict ordering, detached HEAD, a non-repository directory.
- **TEST-6** CI: Ubuntu/Windows/macOS × Node 22.19 and 24 × Pi 1.4.0, plus the latest Pi; matrix jobs install Pi and TypeScript from npm into `.ci/pi` and run typecheck and tests, another job runs the rules, package and docs checks; screenshots need a browser and git and are not produced in CI. The main-window checks (§7.2 V1–V3, V11) are release blockers.

## 5. Feature plan

### 5.1 Panels and data

All data is read-only; SESSION and CONTEXT are pinned and the rest scroll.

| Panel | Data | Rules |
|---|---|---|
| SESSION | name, READY / WORKING (spinner, turn, timer) / COMPACTING / ERROR, idle time, model and thinking level, provider, billing type | D-6 |
| CONTEXT | progress bar, percentage, tokens / window, this run's increment, auto-compaction threshold, breakdown (stacked bar, six classes, images) | D-1, D-2, D-11, D-13 |
| USAGE | input, output, cache read, hit rate, cost | D-3..D-5 |
| QUOTA | a heading per provider, then one row per window: label, bar, percentage, reset time; the value prints as `% used` or `% left`; plan name on the heading; OpenCode's own row shows the console balance in D-18; with no login and no key the panel shows `no provider auth found`; key rows in D-17 | D-16, D-17, D-18, D-19, SEC-3a, SEC-6, PERF-7 |
| ACTIVITY | last run's duration and turns, running tool, recent tools (arguments, duration, result, expandable, a search shown as `pattern in path`), tool counts, TTFT / TPS and the average, queued messages | D-12, D-12a, D-14 |
| GIT | branch, upstream, ahead/behind, changed file count and added/removed lines, counts by status, file list | D-10 |
| TOOLS | enabled / all, grouped by source, expandable | D-15 |
| WORKSPACE | cwd, short session id, storage state, entry count, branch count | D-7, F33–F34 |

D-16 Quota is a read-only subscription display: no top-ups, no account switching, no login management. The only write is adding or removing a user-supplied key per SEC-5, and only for a provider with no CLI login.

D-18 OpenCode in two shapes: a Go subscription answers percent windows, and any other login answers money. A `credential` row whose `integration_id` is `anthropic`, `openai`, `google` or `github-copilot` fills that vendor's row; `opencode` fills OpenCode's own row from `GET https://opencode.ai/zen/go/v1/usage` (`Authorization: Bearer <access>`, `x-opencode-org-id` from `metadata.orgID`), which returns `usage.rolling`, `usage.weekly` and `usage.monthly` as `{ status, percent, resetsAt }` — mapped to the `5h`, `7d` and `30d` windows (Go's five-hour, weekly-Monday and monthly allowances). A 403 or 404 means this login has no Go allowance, and then the console balance is the row: `GET https://opencode.ai/console/api/billing/status`, `availableMicroCents` (else `balanceMicroCents`) in micro-cents, sent as numeric strings, `/ 100000000` dollars, `metadata.orgID` sent as `x-org-id`, read `$12.34 left`. Any other failure of the Go read is the row's error, never a silent fallback. The database wins over the legacy `auth.json`; an expired `expires` shows `sign in again` and is not refreshed.
D-19 Quota rows: a provider is a heading row (`✓ Claude`, plan on the right) followed by one row per window — two columns of indent, the label padded to three (`5H`, `7D`, `30D`), a bar, then `N% used` or `N% left`, then the reset time. Blocks are separated by one blank row, never before the first. The percentage side is the config key `quota.percent` (`used` by default; `/sidebar quota percent used|left`, `/sidebar reset` restores `used`). The bar fills the share the digits print; its colour follows the share actually consumed, so `38% left` on a 62%-consumed window is still warn-coloured and a nearly empty bar in `left` mode still reads as used-up. One bar width for the whole panel — at most 12 cells, at least 5 — so bars of different providers line up. The reset column yields before the bar does: it shrinks to its coarse unit (`3d23h` → `3d`) and is dropped only when even that leaves fewer than five cells. Money rows (D-17, D-18) keep their amount on a row under the heading. Rendering only: the snapshot gains no field, and the style lives in the config so it survives a restart.
D-17 Key rows: an admin key (`sk-ant-admin…`, `sk-admin-…`) reads organization usage and the row shows `$4.12 · 30d`; a personal key and a Gemini key have no usable usage endpoint, so once validated the row shows `✓ <provider> api key` with `no usage API` on the right. The distinction comes from the organization endpoint's 401 / 403, never from the key's prefix.

Not planned: a session list and switching, drag-to-resize, a tool-output view, a footer, an editor border, other extensions' warnings, TODOs, per-subagent cost graphs, third-party panels — the first few would change the main window and the rest depend on other extensions' internals. P2 candidates: a session tree view, a `pi.events` panel, the sidebar on the left, copying the session id, a Chinese interface, per-branch usage, project-level configuration, shortcuts.

### 5.2 The two widths

| Panel | 28 columns (26 content) | 36 columns (31 content) |
|---|---|---|
| SESSION | name; state and timer; model + thinking level | plus provider + billing type |
| CONTEXT | bar + percentage; tokens / window + increment; breakdown shares rounded | increment marked `this run`; threshold line; warning near the threshold; shares to one decimal |
| USAGE | one line `in` / `out`; one line hit rate and cost | four lines, one per figure |
| ACTIVITY | last run; up to 2 tools without arguments; counts shortened to `✓ ✗ ○`; TTFT/TPS and Avg | up to `recentTools` tools with arguments; counts spelled out |
| GIT | `⎇ branch  ↑1`; `N changed ▸  +a −r`, files only once opened | plus upstream name, counts by status, the first `git.maxFiles` files |
| TOOLS | `7 / 23  ▸ names`; grouped by source | `Active 7 / 23  ▸ names`; grouped by source |
| WORKSPACE | CWD, Session, Storage, History (only entry and branch counts when there is more than one branch) | same, with History spelled out |

### 5.3 Commands and configuration

| Command | Effect |
|---|---|
| `/sidebar` · `on` · `off` · `toggle` | show / turn off (restoring the layout) / switch |
| `/sidebar status` | diagnostics (§6.7) |
| `/sidebar width auto\|28\|36` | choose automatically, or fix it |
| `/sidebar min-main <48–160>` | minimum width of the main area |
| `/sidebar panel <usage\|quota\|activity\|git\|tools\|workspace> on\|off` | show or hide a scrollable panel |
| `/sidebar fold\|unfold <panel\|all>` · `breakdown on\|off` | fold and unfold; breakdown detail (same as clicking) |
| `/sidebar git on\|off` · `git files <0–10>` | same as `panel git`; when off, no git process starts. `files` only affects 36 columns |
| `/sidebar quota on\|off` · `quota interval <1m\|5m\|15m\|30m\|1h\|2h\|4h>` · `quota refresh` · `quota key` | panel switch; refresh interval while visible; read once now; key status only (SEC-5; add and remove with `pi-sidebar key`) |
| `/sidebar colors theme\|vivid\|mono` · `icons unicode\|ascii` | colour mode; glyph style |
| `/sidebar reset` · `dump` | restore defaults and echo what was reset; write the current screen to a temporary directory (debugging) |

`<agent-dir>/pi-sidebar.json` stores only what differs from the defaults; `git.pollSeconds`, any `quota.refreshSeconds` value outside the menu, `contextWarnPercent`, `contextDangerPercent`, `recentTools` and `renderThrottleMs` can only be set in the file.

```jsonc
{
  "enabled": true,
  "width": "auto",              // "auto" | 28 | 36
  "minMainWidth": 64,           // below it the width steps down or hides; stepping up needs 4 more columns
  "panels": { "usage": true, "quota": true, "activity": true, "git": true, "tools": true, "workspace": true },
  "quota": { "refreshSeconds": 900 },   // 60–14400; the menu only offers 1m/5m/15m/30m/1h/2h/4h
  "folded": [],                 // folded panels, for example ["git"]
  "contextBreakdown": true,
  "git": { "maxFiles": 3, "pollSeconds": 15 },   // pollSeconds 0: no polling
  "colors": "theme",            // "theme" | "vivid" | "mono"; NO_COLOR forces mono
  "icons": "unicode",           // "unicode" | "ascii"
  "contextWarnPercent": 70,
  "contextDangerPercent": 85,
  "recentTools": 3,
  "renderThrottleMs": 200
}
```

## 6. How it looks

### 6.0 Where the images come from

- The screenshots (`docs/design/preview/*.png`) are taken from a real Pi by `npm run screenshots`: Pi's interactive mode runs inside a virtual terminal with the plugin loaded and the model replies from a script (a faux provider with TTFT and streaming speed). Home, agent directory and project are temporary; the real `~/.pi` is neither read nor written and nothing goes over the network. The picture comes from pi-tui's own frame, drawn by an HTML terminal and saved as PNG.
- The state images (§6.6) run a separate isolated Pi for each state: the context window is adjusted, compaction settings changed, and the scripted provider reports usage; Pi computes the percentages and the panel is still really rendered.

```bash
npm run screenshots        # every mocha screenshot (including the §6.6 states) plus Pi light's fullscreen
npm run preview -- ansi    # view the panels in a 24-bit colour terminal (sample data, writes no docs)
```

### 6.1 Fullscreen (150×44, 36-column sidebar)

![The sidebar in Pi fullscreen, catppuccin mocha](./preview/pi-fullscreen-mocha.png)

Just after a run: two `read`s, a 2-second `bash`, an `edit` and a `write`, with Pi's own layout in the 114 columns on the left. Pinned at the top are SESSION and CONTEXT (the accent colour at the end of the bar is this run's increment, `┊` is the auto-compaction threshold, and the `■` before each breakdown line is the legend); whatever the scrollable area cannot fit is reached with the wheel.

Pi's built-in light theme (panel colours that are too alike switch to their own hues at the theme's lightness, R-4):

![The sidebar in Pi fullscreen, Pi light theme](./preview/pi-fullscreen-light.png)

### 6.2 While running

![The sidebar while running](./preview/sidebar-running-mocha.png)

`◐ WORKING · turn 2` advances one cell per second with the elapsed time beside it; `▶ bash` is the tool currently executing; `Tools` is this run's tool count; `TTFT` shows `~` with an estimated speed while streaming and switches to the final value afterwards, with `Avg` as this run's average; a queued message adds a `↳ queued message` line.

### 6.3 28 columns (96-column terminal)

![The 28-column sidebar](./preview/pi-narrow-mocha.png)

No frame: a thin separator down the left, coloured title rules between panels, and the shorter wording (§5.2).

### 6.4 Mouse

![Clicking a title to fold, clicking to expand a list](./preview/sidebar-clicks-mocha.png)

On the right, after the clicks: CONTEXT and USAGE folded into title rules carrying a summary; `… 2 more` expanded into the full tool list (`▴ fewer` to fold it back); `▸ names` listing the enabled tool names.

### 6.5 Short terminals and glyph variants

Under 28 rows, SESSION and CONTEXT merge into one 3-line compact box (state line, model, progress bar) and the panels below scroll inside `SidebarScroll`; under 12 rows only that box is drawn. `icons ascii` swaps every glyph for ASCII and turns the scrollbar off; with `colors mono` (or `NO_COLOR`) the breakdown bar and legend use `█ ▓ ▒ ░ ▚ ·` to tell classes apart, and everything else stays readable.

### 6.6 The context panel's six states

| State | Condition | Colour |
|---|---|---|
| (a) normal | `percent < contextWarnPercent` (70) | used part `success`, increment `accent` |
| (b) warning | 70 ≤ `percent` < 85 | `warning` |
| (c) danger | `percent ≥ contextDangerPercent` (85) | `error`; warns about the threshold when auto-compaction is on |
| (d) auto-compaction off | `compaction.enabled` false | no `┊`, no threshold line, no warning |
| (e) after compaction | `tokens` / `percent` null | only the track and `?` |
| (f) no context window | `getContextUsage()` returns `undefined` | `dim` |

![Five states of the context panel](./preview/context-states-mocha.png)

The five pictures come from separate isolated Pi sessions using the same question and answer. For (b)–(c) the model window is fixed at 20,000 tokens with a 1,000-token reserve, and the scripted provider reports 15,000 (75%) and 18,000 (90%) tokens, both under the 19,000 (95%) auto-compaction threshold. Before saving, the token count Pi returns, the state range and the absence of compaction are checked, and the state images stop if any of that fails. (a) uses a 200,000-token window; (d) sets `compaction.enabled` to false; (f) has a model without a `contextWindow`. (e) needs a real compaction, so there is no screenshot.

### 6.7 Diagnostic output: `/sidebar status`

```text
pi-sidebar 1.0.4 · fullscreen · mounted · visible
size     width 36 (auto) · main 145 · terminal 181x56
rules    auto · 36 if cols-36 >= 110, else 28 if cols-28 >= 64, else hidden · +4 cols to step up
look     colors theme · icons unicode · theme catppuccin-tui-mocha
panels   session, context, usage, activity, git, tools, workspace
context  breakdown estimated from the last pre-provider transcript
git      ok · 9 changed · refreshed <1m ago (172 ms) · polls every 15s while visible and idle
host     layout root wrapped (owner ok) · mounts 1 · remounts 0 · conflicts 0 · probe frames 63
config   ~/.pi/agent/pi-sidebar.json
errors   none
```

When it is hidden or turned off, the first line says why, for example `· hidden (main would be 60 < 64 even at width 28)`, `· inactive (sidebar needs fullscreen mode)`, `· failed (layoutRoot shape changed; sidebar off, main window untouched)`.

## 7. Risks and verification

### 7.1 Risks

| # | Risk | Response |
|---|---|---|
| R1 | Pi changes `layoutRoot` or the layout structure | Shape check; on failure it stops and says so; CI covers the latest Pi too; the README names the versions verified |
| R2 | Pi ships an official sidebar or layout API | Migrate to it; only `host/layout-host.ts` needs replacing |
| R3 | A conflict with another extension that wraps the layout root; stale components after a reload | Flap protection and yielding (HOST-5); unmount on close; `render` reads only the snapshot and is wrapped in try/catch |
| R4 | Third-party main-window components render at the terminal width; selection and search behave differently than inferred | Measured in V11 and V1–V3; report problems to the extension concerned rather than patching |
| R5 | Theme colours too alike; glyphs shown double-width | `theme` switches to its own hues (R-4); `/sidebar colors vivid`; `/sidebar icons ascii` |
| R6 | Big repositories or long sessions slow down, git and the agent fight over the lock | Timeouts, one process at a time, debounce, back-off; incremental scans (PERF-3, PERF-4) |
| R7 | The breakdown estimate and Pi's context usage do not share a denominator | Marked `~` with its source; breakdown shares are not scaled to the bar |
| R8 | Clicks conflict with other mouse behaviour; the split view costs composition | Only actionable rows take the press; one box per line (PERF-6); measured in V10 and V15 |

### 7.2 Verification checklist

V1–V3 and V11 check that the main window is unchanged and are release blockers. "Real machine" means Pi 1.4.0 in Orca's built-in terminal at 181×56; the mouse is driven by injected SGR sequences (`ESC[<0;x;yM`).

| # | Check | Method | Result |
|---|---|---|---|
| V1 | Keyboard scrolling, the wheel, jump-to-bottom, prompt jumps all work | Compare on a real machine with the sidebar unmounted | Fine in the prototype; look again before release |
| V2 | Search highlighting stays in the main area; copied conversation contains no sidebar text | Paste and inspect on a real machine | As above |
| V3 | Editor cursor, CJK input method, multi-line input all work | Test with a CJK input method | As above |
| V4 | Round-trip mode switches; no sidebar remains after exit | Real machine | No residue after exit ✅; nothing mounted when started in regular mode ✅; switching while running untested |
| V5 | The zero-line HostProbe takes no row and detects the layout root being reset | Real machine plus unit test | ✅ |
| V6 | The wheel anywhere in the sidebar never moves the transcript | Real machine plus unit test | ✅ pinned area, body, below the panels and the edge column, at both widths |
| V7 | Width changes without flicker, hysteresis as in §3.2 | Resize the window; unit test | Unit tests at 60–140 columns ✅; the three states triggered by `min-main` ✅; resizing untested |
| V8 | No stale-`ctx` errors and never two sidebars after `/reload`, `/new`, `/resume`, `-c` | Real machine | `/reload`, `-c` ✅ |
| V9 | Enabled alongside other extensions (including one that changes the main window and todo-style ones) | Real machine | ✅ with one extension that changes the main window; the rest untested |
| V10 | CPU while streaming | Compare with the plugin unmounted | Benchmarks in §7.3; real-machine CPU untested |
| V11 | The main window behaves the same before and after narrowing | Compare with the sidebar on and off | Untested |
| V12 | Completion, echo, saving; kept across restarts; a corrupt config is not overwritten | Real machine plus unit test | ✅ |
| V13 | git is correct in every scenario and does not fight the agent's own git commands | Real machine plus integration tests | Refresh after a tool finishes and idle polling ✅; conflicts, detached HEAD, renames, binaries, subdirectories ✅; large repositories untested |
| V14 | Colours across terminals, themes, 256 colours, `NO_COLOR` | Real machine; screenshots | mocha on a real machine ✅; Pi light and dark screenshots ✅; light terminals, 256 colours, `NO_COLOR` untested |
| V15 | Mouse: folding, expanding lists, focus staying in the editor, selecting text on other rows | Real machine; screenshots | Injected clicks ✅; a real mouse and text selection untested |
| V16 | The breakdown estimate and Pi's context usage are shown separately | Real machine | The estimate read 28.1k against Pi's 32.6k; the ratio is not a general error range |
| V17 | Usage, durations and metrics match the footer | Real machine | Context 3.1% / 32.6k (footer 3.1% / 33k); input 32.1k; cache read 59.5k; hit rate 94%; last run 19.6s ✅ |

### 7.3 Performance benchmarks

`npm run bench`, Node 26.4.0, Windows, Ryzen 9 7940H; the main area is one coloured run per line.

| Operation | Median | p95 |
|---|---|---|
| Sidebar lines, cache hit | 0.1 µs | 0.1 µs |
| Sidebar lines, snapshot changed | 79 µs | 124 µs |
| Whole frame 181×56, Pi alone | 9 µs | 13 µs |
| Whole frame 181×56, 36-column sidebar | 4.84 ms | 7.95 ms |
| Whole frame 100×56, 28-column sidebar | 3.50 ms | 8.42 ms |
| Usage: 10,000 entries from scratch | 133 µs | 201 µs |
| Usage: one new entry after that | 0.1 µs | 0.1 µs |
| Breakdown: 2,100 entries, 4.2 MB | 222 µs | 423 µs |
| Streaming estimate: 20 KB reply | 0.1 µs | 0.2 µs |

Nearly all of the cost is pi-tui's per-line composition (F35); the sidebar's own drawing hits the cache. Before each line used a single box (PERF-6) the two widths measured 8.2 ms and 5.8 ms.

## 8. Decision record

| # | Decision |
|---|---|
| D1 | Fullscreen-only sidebar, the main window left exactly as Pi draws it (§4.0); regular mode offers no substitute |
| D2 | No shortcuts, every setting through `/sidebar`; interface text in English |
| D3 | Only two widths, 28 and 36, chosen automatically or hidden; a rounded box at 36, a title rule at 28 |
| D4 | One colour per panel, taken from the current theme by default; `vivid` uses a fixed palette that darkens on a light background |
| D5 | Usage is totalled over the whole session, as the footer does; the breakdown follows the request content, each message through `estimateTokens` |
| D6 | Mouse: titles fold (saved), lists expand (this session); `handleMouse` only, no other rows, no focus |
| D7 | One box per line; the wheel anywhere never moves the transcript |
| D8 | Text previews are produced by the real renderer and checked in CI; screenshots come from a real Pi (§6.0) |
| D9 | Folds and the breakdown state are saved; expanded lists are not — the first is a layout preference, the second a temporary look |

## 9. Next steps

1. The remaining manual checks (§7.2): search and copy, CJK input, resizing the window, switching modes from `/settings`, a real mouse and text selection, CPU while streaming, light terminals.
2. Release maintenance: finish the checks before the next release and update the notes; the npm install is in §4.1.
3. Afterwards, pick from the P2 candidates in §5.1 as needed.
