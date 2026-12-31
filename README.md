# pi-sidebar

A sidebar for [Pi](https://www.npmjs.com/package/@earendil-works/pi-coding-agent)'s fullscreen TUI. It sits to the right of the conversation and shows the session at a glance: what fills the context, what it has cost, what the agent is doing, and where the repository stands. Pi's main window keeps its behaviour; it only gets narrower.

![The sidebar beside a Pi conversation, catppuccin mocha](https://raw.githubusercontent.com/OldSuns/pi-sidebar/main/docs/design/preview/pi-fullscreen-mocha.png)

## What it shows

Eight panels, each with its own colour:

- **SESSION** — name, status (ready, working with run clock and turn, compacting, error), model, thinking level, provider, billing (subscription or metered).
- **CONTEXT** — usage bar, tokens / window, growth during the current run, the auto-compact threshold while compaction is on, and a breakdown of the context by part: system prompt, tool declarations, messages, tool results, summaries, other, images.
- **USAGE** — input, output, cache reads and hit rate, cost for the whole session; the same totals as Pi's footer. Hide cost with `/sidebar cost off` while keeping the other statistics.
- **QUOTA** — subscription limits, used or remaining percentages, reset countdowns and sign-in status for Claude, Codex, Gemini, Copilot and OpenCode Go. Off by default; opt in with `/sidebar quota on`.
- **ACTIVITY** — running and recent tools with arguments and times, the run's tools by outcome, last run length and turns, time to first token and output speed (a live `~` estimate while a reply streams) with the run's average, queued messages.
- **GIT** — branch, upstream, ahead/behind, changed files with added and removed lines.
- **TOOLS** — tools declared to the model against all tools, by origin (built-in, MCP, extensions).
- **WORKSPACE** — working directory, session id, whether the session file exists, entries and branches.

SESSION and CONTEXT stay pinned at the top; the other panels scroll under them.

## Requirements

- Pi 1.4.0 or later, in fullscreen TUI mode (`/settings` → TUI mode). In regular mode the sidebar stays off.
- A terminal at least 92 columns wide. The sidebar takes 36 columns while the conversation keeps 110 or more (`minMainWidth` + 46; a terminal about 150 wide), else 28 while it keeps 64 or more, else it hides until the terminal is wider again.

## Install

```bash
pi install npm:@oldsuns/pi-sidebar
```

## Use

Everything is a `/sidebar` command. Each one applies at once and is saved in `~/.pi/agent/pi-sidebar.json`.

| Command | Effect |
|---|---|
| `/sidebar` · `on` · `off` · `toggle` | Show or remove the sidebar; `off` gives Pi its layout back |
| `/sidebar status` | Mount state, width decision, quota, git, errors |
| `/sidebar width auto\|28\|36` | Pick the width automatically, or keep one |
| `/sidebar min-main <48-160>` | Narrowest conversation the sidebar may leave (default 64) |
| `/sidebar panel <usage\|quota\|activity\|git\|tools\|workspace> on\|off` | Show or hide a lower panel |
| `/sidebar fold\|unfold <panel\|all>` | Fold a panel to its title line |
| `/sidebar breakdown on\|off` | The context breakdown under the CONTEXT bar |
| `/sidebar cost on\|off` | Show or hide cost in USAGE, including its folded summary (default on) |
| `/sidebar git on\|off` · `git files <0-10>` | The GIT panel; files are listed at width 36 |
| `/sidebar quota on\|off` | Opt in to quota reads, or stop all quota reads and requests (default off) |
| `/sidebar quota interval <1m\|3m\|5m\|10m\|30m>` | Periodic quota check interval (default 10m) |
| `/sidebar quota refresh` | Refresh visible quota; respects server Retry-After |
| `/sidebar quota percent used\|left` | Show consumed or remaining quota (default used) |
| `/sidebar colors theme\|vivid\|mono` | Colours from the theme, fixed vivid colours, or none (`NO_COLOR` forces mono). Where a theme's colours are too alike to tell the panels apart, as in Pi's built-in themes, `theme` keeps eight distinct hues at the theme's lightness |
| `/sidebar icons unicode\|ascii` | Plain ASCII for terminals that draw some symbols double-width |
| `/sidebar reset` | Back to the defaults |

With the mouse:

- Click a panel title to fold or unfold the panel.
- Click the context breakdown row (`Pre-provider` or `Local history`), `… N more` or `▸ names` to open a list; click the same row or `▴ fewer` to close it.
- The wheel scrolls the lower panels. Nowhere over the sidebar does it move the conversation.

The sidebar never takes keyboard focus, and selecting text elsewhere works as before.

## Settings

`~/.pi/agent/pi-sidebar.json` holds only what differs from these defaults (`PI_SIDEBAR_CONFIG` points elsewhere):

```jsonc
{
  "enabled": true,
  "width": "auto",              // "auto" | 28 | 36
  "minMainWidth": 64,
  "panels": { "usage": true, "quota": false, "activity": true, "git": true, "tools": true, "workspace": true },
  "folded": [],                 // panel names, e.g. ["git"]
  "contextBreakdown": true,
  "showCost": true,             // false: hide cost in USAGE; keep token counts and hit rate
  "git": { "maxFiles": 3, "pollSeconds": 15 },   // pollSeconds 0: no polling
  "quota": { "intervalSeconds": 600, "percent": "used", "providers": ["claude", "codex", "gemini", "copilot", "opencode"] },
  "colors": "theme",            // "theme" | "vivid" | "mono"
  "icons": "unicode",           // "unicode" | "ascii"
  "contextWarnPercent": 70,
  "contextDangerPercent": 85,
  "recentTools": 3,
  "renderThrottleMs": 200
}
```

## How it works

Pi has no sidebar API, but in fullscreen mode it draws a layout tree. The extension takes that tree unchanged into the left cell of a horizontal stack, puts the sidebar in the right cell, and hands the result back as the layout root. That needs one read of a private field (`layoutRoot`); everything else uses pi-tui's public API. If a Pi update changes the field, the sidebar turns itself off, says so once, and leaves the main window as it is.

It does not replace or decorate the editor, footer or header, opens no overlays or dialogs, registers no shortcuts or input listeners, and never writes to the session; `npm run rules` checks the source for those calls.

The context bar and tokens / window come from Pi's `getContextUsage()`. The breakdown estimates the parts separately with Pi's `estimateTokens`; its percentages are shares of its own `~` total, not of the bar above it.

`Pre-provider` keeps the last transcript the sidebar saw in `context_with_system`, even after the reply ends. Later handlers or downstream proxies can still change what the model receives. Until the sidebar observes a request in the current session, branch and model, `Local history` estimates the active branch with Pi's current system prompt and active tool definitions.

A multi-column layout costs pi-tui some work per frame: it merges every box narrower than the terminal into its row. Each sidebar row is drawn by a single box to keep that cost low (about 5 ms per frame at 181×56 on a laptop; `npm run bench`). With the sidebar hidden, Pi's layout is drawn exactly as before.

## Git

The GIT panel runs only `git status --porcelain=v2` and `git diff --numstat`, one process at a time, with a timeout, while the panel is on screen. Optional locks, the fsmonitor hook, external diff programs and textconv stay off. Clean and smudge filters a repository configures (such as git-lfs) can still run during `git status`, as with shell prompts that show git state; `/sidebar git off` stops all git processes.

## Quota

QUOTA is opt-in: `/sidebar quota on` reads local credentials for Claude, Codex, Gemini CLI, GitHub Copilot (github.com only) and OpenCode Go. Pi credentials take priority, followed by the provider's local login; OpenCode Go also accepts its API key environment variable, active read-only SQLite logins and legacy auth file. SQLite selects the newest active login for each of `opencode-go` then `opencode`, and fails immediately on lock contention. Expired credentials are skipped; HTTP 401 tries the next candidate. Credentials stay as opaque strings in memory: the extension never refreshes tokens or writes authentication files. With quota off there are zero credential reads, SQLite reads or requests; hiding the sidebar immediately aborts requests and pauses checks.

Quota requests respect Pi's `httpProxy` setting and `HTTPS_PROXY`/`HTTP_PROXY`/`NO_PROXY` environment variables, plus HTTP(S) `ALL_PROXY`. On native Windows when no proxy environment variable is set, requests lazily read the Windows system proxy (`HKCU\Software\Microsoft\Windows\CurrentVersion\Internet Settings`) per refresh. HTTPS uses `https=` or a bare proxy address. An HTTP-only `http=` entry leaves HTTPS direct, while an unsupported SOCKS fallback fails closed. HTTP `CONNECT` tunnels verify TLS and SNI, so Clash/v2rayN system-proxy mode works without TUN. Proxy URLs and credentials are never logged or shown in snapshots; proxy failures never silently fall back to direct connections, and proxy HTTP 407 never triggers credential fallback.

While visible, quota refreshes after the current provider's agent run (30-second cooldown), when a reported reset is due, and periodically. Interval presets are 1m, 3m, 5m, 10m and 30m; the default is 10m. Requests use fixed vendor endpoints, `redirect: "error"`, a 256 KiB response limit and an eight-second deadline. Failures back off independently, with a 30-minute cap on local backoff only. Automatic and manual refresh respect the full HTTP 429/503 `Retry-After` delay. If you turn QUOTA back on or re-add a provider within the same session, any remaining wait keeps its original deadline and error status. These vendor endpoints are undocumented and may change; failures show a status and, when available, the age of the last successful result.

The panel title shows `QUOTA · used` or `QUOTA · left` when providers are visible (keeping plain `QUOTA` for empty states and when folded), with slim `━`/`─` bars (`━`/`·` in mono, `#`/`.` in ASCII) and window labels without forced uppercasing. `/sidebar quota percent left` switches both the numbers and bar fill to remaining quota; warning colours still follow consumption. Unauthenticated providers are hidden when any other provider is present (all-missing shows `no provider auth found`; `/sidebar status` lists every configured provider). Long reset countdowns shorten and wrap at width 28 when needed so percentages remain readable. Screenshots use temporary synthetic credentials and a fetch harness that rejects every unexpected URL, never live accounts or vendor APIs.

## Development

```bash
npm run check       # rules, type check, tests, package and docs checks
npm test
npm run typecheck   # uses tsc next to Pi's packages or on PATH
npm run preview -- ansi    # the real renderer with sample data, in colour
npm run screenshots        # every image in docs/design/preview, from real Pi sessions (needs Chrome or Edge, and git)
npm run bench              # timings of rendering, usage scans and the breakdown
```

Tests and type checks use the packages of the installed Pi (`~/.pi/agent/install/releases/<version>/node_modules`), or the directory in `PI_NODE_MODULES`. CI installs Pi from npm and runs on Linux, Windows and macOS. The design is in [docs/design/pi-sidebar-design.md](./docs/design/pi-sidebar-design.md).

The CONTEXT screenshot gallery fixes the scripted provider's reported usage at 75% for warning and 90% for danger, below the 95% auto-compaction threshold. Pi computes the percentages and the sidebar renders them. Generation fails if either state leaves its band, differs from the fixed token count, reaches the compaction threshold or starts compaction.
