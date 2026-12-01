# pi-sidebar

A sidebar for [Pi](https://www.npmjs.com/package/@earendil-works/pi-coding-agent)'s fullscreen TUI. It sits to the right of the conversation and shows the session at a glance: what fills the context, what it has cost, what the agent is doing, and where the repository stands. Pi's main window keeps its behaviour; it only gets narrower.

![The sidebar beside a Pi conversation, catppuccin mocha](https://raw.githubusercontent.com/OldSuns/pi-sidebar/main/docs/design/preview/pi-fullscreen-mocha.png)

## What it shows

Eight panels, each with its own colour:

- **SESSION** — name, status (ready, working with run clock and turn, compacting, error), model, thinking level, provider, billing (subscription or metered).
- **CONTEXT** — usage bar, tokens / window, growth during the current run, the auto-compact threshold while compaction is on, and a breakdown of the context by part: system prompt, tool declarations, messages, tool results, summaries, other, images.
- **USAGE** — input, output, cache reads and hit rate, cost for the whole session; the same totals as Pi's footer.
- **QUOTA** — subscription quota for Claude, Codex, Gemini, Copilot and OpenCode, a block per provider: one row per window with a bar, `N% used` (or `N% left`), and when it resets; plan on the heading. `/sidebar quota off` stops it reading auth files or making requests.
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
| `/sidebar status` | Mount state, width decision, git, errors |
| `/sidebar width auto\|28\|36` | Pick the width automatically, or keep one |
| `/sidebar min-main <48-160>` | Narrowest conversation the sidebar may leave (default 64) |
| `/sidebar panel <usage\|quota\|activity\|git\|tools\|workspace> on\|off` | Show or hide a lower panel |
| `/sidebar fold\|unfold <panel\|all>` | Fold a panel to its title line |
| `/sidebar breakdown on\|off` | The context breakdown under the CONTEXT bar |
| `/sidebar git on\|off` · `git files <0-10>` | The GIT panel; files are listed at width 36 |
| `/sidebar quota on\|off` | The QUOTA panel; `off` reads no auth file and makes no request |
| `/sidebar quota interval <1m\|5m\|15m\|30m\|1h\|2h\|4h>` | How often QUOTA refreshes while visible (default `15m`) |
| `/sidebar quota refresh` | Read every provider once, now |
| `/sidebar quota key` | Which providers answer from a stored key, with its last four characters; changing one is the CLI's job |
| `/sidebar colors theme\|vivid\|mono` | Colours from the theme, fixed vivid colours, or none (`NO_COLOR` forces mono). Where a theme's colours are too alike to tell the panels apart, as in Pi's built-in themes, `theme` keeps distinct hues at the theme's lightness; the eighth panel (QUOTA) takes a hue derived from the accent, so the other panels keep theirs |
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
  "panels": { "usage": true, "quota": true, "activity": true, "git": true, "tools": true, "workspace": true },
  "folded": [],                 // panel names, e.g. ["git"]
  "contextBreakdown": true,
  "git": { "maxFiles": 3, "pollSeconds": 15 },   // pollSeconds 0: no polling
  "quota": { "refreshSeconds": 900 },            // 60 to 14400, defaults to 15m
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

The QUOTA panel answers one question: how much of a subscription is left. It reads the login each tool already wrote, asks that vendor's own usage endpoint, and draws the percentages the vendor reports. It never posts, spends, or changes anything.

| Provider | Login it reads | Endpoint |
|---|---|---|
| Claude (Pro/Max) | `~/.claude/.credentials.json`, or a Claude login made in Pi | `api.anthropic.com/api/oauth/usage` |
| Codex (ChatGPT) | `~/.codex/auth.json` | `chatgpt.com/backend-api/wham/usage` |
| Gemini (Code Assist) | `~/.gemini/oauth_creds.json`, or a Google login made in Pi | `cloudcode-pa.googleapis.com/v1internal` |
| GitHub Copilot | `~/.config/github-copilot/hosts.json`, or a Copilot login made in Pi | `api.github.com/copilot_internal/user` |
| OpenCode | `~/.local/share/opencode/opencode.db` (the `credential` table; `OPENCODE_DB` points elsewhere), or a legacy `auth.json` | the vendor of the login it holds; for OpenCode's own login, `/zen/go/v1/usage` (Go: 5h, 7d, 30d) and the console balance when there is no Go plan |

A provider with no login file is not probed: the row says `no provider auth found` until that tool is used once. A token the vendor rejects shows `sign in again` instead of the token, and a failed request is one row, not the whole panel.

OpenCode 2 moved its logins out of `auth.json` and into SQLite, so that database is opened **read-only**, queried once, and closed in the same call; a file that is missing, locked or malformed is simply "no login", and a stored token is never refreshed (a refresh would rotate the credential out from under OpenCode, SEC-6). A login whose `integration_id` is `anthropic`, `openai`, `google` or `github-copilot` fills that vendor's row and wins over the vendor's own file; an `opencode` login shows what is left on the console, `$12.34 left` (`GET opencode.ai/console/api/billing/status`, `availableMicroCents` (else `balanceMicroCents`) `/ 1e8`, `metadata.orgID` sent as `x-org-id`).

The token is read for that one request and kept in memory only — never rendered, logged, written to the session, or saved in `pi-sidebar.json` (SEC-3a). With the panel off, no auth file is opened and no request is made; with it on, the sidebar reads at most once per interval, only while the sidebar is on screen, one refresh at a time, with an 8 second timeout and a doubled wait after a failure.

### API keys

A key is a secondary source, for a machine where the CLI was never installed or logged in. It is consulted only where no login file produced a token, so a working login always wins and removing one key changes nothing else.

```bash
pi-sidebar key set claude     # reads the key from stdin: no echo on a TTY, EOF when piped
pi-sidebar key list           # provider, last four characters, date added — never the key
pi-sidebar key rm claude      # remove one
```

The key is validated against the vendor's own model list before anything is written, so a typo cannot become a permanent row. It lives in `<agent-dir>/pi-sidebar-keys.json` (directory `0700`, file `0600`; `PI_SIDEBAR_KEYS` points elsewhere), and only that CLI writes it — inside Pi, `/sidebar quota key` reports state and never asks for a key, because a dialog would take the editor's place.

Only two vendors report usage to a key:

| Provider | Key | What the row shows |
|---|---|---|
| Claude | admin key (`sk-ant-admin…`) | `$4.12 · 30d`: organization cost, last 30 days |
| Claude | any other key | `✓ Claude api key` … `no usage API` |
| Codex | admin key (`sk-admin…`) | `$4.12 · 30d`: organization cost, last 30 days |
| Gemini | any key | `✓ Gemini api key` … `no usage API` |

Copilot and OpenCode have no key-based usage API, so the CLI refuses them by name. Whether a key may read cost is the organization endpoint's answer, never the key's prefix: a 401/403 there is the `no usage API` note, while a failed validation at `key set` time writes nothing and exits non-zero. A stored key stays out of the sidebar's snapshot, the session, and the log, exactly like a token (SEC-5).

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
