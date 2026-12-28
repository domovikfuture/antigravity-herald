# Herald TUI & Web UI v2 — Arctic Slate & Indigo Design

Date: 2026-12-28
Status: Approved (builder-check resolutions incorporated)
Target release: v0.3.0 (pre-release polish on top of local `main` `be940d6`)

## 1. Intent & Why

Herald's v1 TUI (`src/channels/tui.ts`) and Web UI (`src/channels/web-ui.ts`) solved basic paste/spam bugs and added a split Chat + Kanban web workspace, but still feel noticeably behind modern agentic CLIs (**Claude Code**, **AGY CLI**, **Codex CLI**, **Hermes**):
- Alt-screen mode (`\x1b[?1049h`) disables native terminal trackpad/mouse-wheel scrolling and wipes the conversation on exit.
- Harsh 8-color ANSI styling (`BOLD_CYAN`, `BOLD_GREEN`) and IRC-style `You` / `Herald` sender labels clutter every turn in both TUI and Web UI.
- There is no Hermes-style welcome/telemetry banner showing Herald's logo, profile, execution mode, models, projects, loaded skills, Telegram state, and active worker at a glance.
- Slash commands are a flat non-interactive hint line, Markdown tables don't render cleanly, tool calls lack durations and collapse/expand UX, and common terminal actions (`/tasks` card, `/ui` browser launch, `/status`, `/copy`) are missing.

The goal of v2 is to make both **`herald chat`** (Terminal TUI) and **`herald ui`** (Embedded Web UI) feel like a cohesive, polished, zero-dependency developer tool with unmistakable **Arctic Slate & Indigo** visual craft.

## 2. Goals, Non-Goals & Anti-Goals

### Goals
1. **Unified Arctic Slate & Indigo visual system** across TUI (24-bit TrueColor with graceful 256/16-color fallback + `NO_COLOR` support) and Web UI (`#0b0e14` canvas, `#141a24` surface, `#38bdf8` sky, `#818cf8` indigo, `#22c55e` success, `#f59e0b` approval/warn, `#ef4444` error).
2. **Inline scrollback TUI** (no `\x1b[?1049h` alt-screen): committed history, Hermes banner, turns, and Kanban notices flow naturally into the terminal's native scrollback buffer so trackpad/mouse wheel scrolling, native text selection/copy, and post-exit scrollback work out of the box.
3. **Synchronized bottom live dock** (`\x1b[?2026h`..`\x1b[?2026l`): active streaming turn, pending approval banner, interactive `/` command palette (`↑/↓` selection + descriptions), rounded multi-line composer frame, and live status footer redraw cleanly in place without flicker or corrupting scrollback.
4. **Hermes-style Welcome & Telemetry Banner** on connect (TUI) and as an overview card in Web UI: gradient sky→indigo ASCII `HERALD` wordmark + version + 2-column live telemetry (`Profile / Mode`, `Models` hub/worker, `Telegram`, `Skills`, `Projects`, `Board` counts + active running task & elapsed timer).
5. **Drop `You` / `Herald` labels everywhere:**
   - User messages: tinted slate band with indigo left accent rail (`▎›` in TUI; left border `#818cf8` + `#131b29` surface in Web UI; compact `[telegram]` pill when sent from Telegram).
   - Assistant messages: clean `●` sky lead-in, rich Markdown including **box-drawn / styled Markdown tables**, framed code cards with language badge (+ `Copy` button in Web UI), blockquotes, lists, bold/italic/inline code.
   - Tool calls: live spinner + elapsed duration (`⠋ … 1.4s`) while running; grouped collapsible tree/summary on completion (`├─ ✓ … 0.3s`, `Ctrl+O` toggles full detail vs compact summary in TUI; accordion in Web UI).
   - Kanban lifecycle notices: compact inline event strips (`▶`, `✓`, `✕`, `⏸`) instead of `System:` headers.
6. **Interactive slash commands & actions:**
   - Interactive `/` picker with `↑/↓` selection, descriptions, `Tab` completion, `Enter` submit in **both** TUI and Web UI.
   - New TUI local commands:
     - `/tasks` — fetches `GET /api/tasks` and prints a clean bordered Kanban board card into scrollback (active + elapsed time, blocked/failed, ready queue).
     - `/ui` — opens `http://127.0.0.1:<port>/#token=<encoded>` in the default browser using the same safe argv-only opener as `herald ui` (never printing the token!).
     - `/status` — re-fetches `/api/status` and prints the live Hermes telemetry banner into scrollback.
     - `/copy` — copies the latest assistant reply to the OS clipboard (`pbcopy` on macOS, `wl-copy` / `xclip` on Linux, argv-only no shell) and prints a concise confirmation.
     - `/clear` — clears screen (`\x1b[2J\x1b[H`) and reprints the Hermes banner + dock cleanly.
7. **Web UI upgrades matching TUI:**
   - Re-theme CSS variables & message templates to Arctic Slate & Indigo (no `You` / `Herald` text labels).
   - Add Hermes-style overview card on empty chat & rich telemetry strip in header (including `skillsCount` and active worker elapsed time).
   - Add Markdown table rendering in `renderMarkdown()` (strictly XSS-safe: `escapeHtml` before table parsing).
   - Add `/` slash-command popover on the chat composer with `↑/↓`, `Tab`, `Enter`, `Esc` and descriptions.
   - Trigger immediate `refreshTasks()` + `refreshStatus()` whenever WS receives a task lifecycle notice (`taskId !== null` or `▶ Task ` / `⏸ Task ` / `Task t_` notices) so Kanban updates instantly without waiting for the 5s poll.
8. **Enriched `GET /api/status`:** add `skillsCount: number` and `activeTasks: Array<{ id: string; title: string; projectSlug: string; startedAt: number | null }>`.

### Non-Goals
- Full-screen modal Kanban editor inside TUI (inline scrollback cannot cleanly overlay modals; interactive Kanban editing lives in `herald ui`, while TUI provides `/tasks` + live footer + task notices).
- Switching models at runtime via `/model` (separate backend/ACP feature).
- MCP server configuration & `herald mcp` CLI (tracked in a separate parallel design workstream).
- Bumping `package.json` version or publishing `v0.3.0` (done only after user sign-off).

### Anti-Goals
- Adding runtime npm dependencies (`react`, `ink`, `yoga-layout`, `chalk`, etc.).
- Breaking `bun build --compile` single-binary builds or externalizing Web UI assets to disk.
- Enabling terminal mouse tracking (would break native click-drag text selection).
- Leaking `daemon.token` or `TELEGRAM_BOT_TOKEN` in stdout, HTML, logs, or `/ui` output.
- Regressing `herald chat --plain` (legacy non-TTY / fallback readline mode stays intact).

## 3. Constraints
- **Zero new runtime dependencies** in `package.json`.
- **Single-binary compatibility:** `src/channels/web-ui.ts` stays a pure inline TypeScript module (`String.raw`, zero `readFileSync` of external assets).
- **Public repo hygiene (`test/examples.test.ts`):** zero employer/company names, internal URLs, real secrets, or personal machine paths in any tracked file.
- **Security:** untrusted terminal text must always pass `stripTerminalEscapes` / `sanitizeSingleLine`; Web UI Markdown must run `escapeHtml` before any HTML formatting and allow only `http://`/`https://` links; clipboard & browser launch must use argv-only `spawn(..., { shell: false })`.
- **Strict TypeScript:** both `bun x tsc --noEmit` and `bun x tsc --noEmit --noUnusedLocals --noUnusedParameters` must exit 0.

## 4. Approaches Considered

1. **Approach 1 — Modular zero-dependency inline TUI + updated self-contained `web-ui.ts` *(Selected)***
   - Split TUI concerns cleanly into `src/channels/tui-theme.ts` (24-bit/256/16/NO_COLOR palette), `src/channels/tui-markdown.ts` (headings, code cards, lists, blockquotes, box-drawn Markdown tables), `src/channels/tui-banner.ts` (Hermes welcome banner + `/tasks` Kanban card + narrow-terminal responsive fallback), and `src/channels/tui.ts` (inline scrollback engine + synchronized bottom dock + interactive `/` picker + `Ctrl+O` tool toggle). Update `src/channels/web-ui.ts` in place with matching Arctic Slate & Indigo tokens, no `You`/`Herald`, Markdown tables, `/` popover, and instant WS Kanban sync.
   - *Trade-offs:* Requires careful dock height tracking on terminal resize (`SIGWINCH`) and wrapping width math, but gives `<20ms` startup, zero runtime deps, rock-solid `bun build --compile` across all 4 targets, and fast pure unit tests.
2. **Approach 2 — Rewrite TUI with React + Ink**
   - *Rejected:* Adds heavy runtime deps (`react`, `ink`, `yoga-layout` WASM), hurts startup latency, and introduces cross-compile fragility in `bun build --compile`.
3. **Approach 3 — Extract Web UI into a separate React/Vite SPA**
   - *Rejected:* Adds a second build pipeline and asset-embedding machinery when single-file `src/channels/web-ui.ts` already handles Split Chat + Kanban + Drawer cleanly with zero external build step.

## 5. Architecture & Key Decisions

### 5.1 Daemon `/api/status` Enrichment (`src/channels/ws-server.ts`, `src/daemon.ts`)
- Extend `WsServerMeta` with optional `getSkillsCount?: () => number` (in `src/daemon.ts`, calls `loadSkillCatalog(homeDir, config)` or counts active skills safely inside `try/catch` returning `0` on error).
- Extend `GET /api/status` JSON response (strictly additive, backward-compatible):
  - `skillsCount: number` (defaults to `0` if `getSkillsCount` omitted)
  - `activeTasks: Array<{ id: string; title: string; projectSlug: string; startedAt: number | null }>` derived from the `listTasks(db)` result already computed in `getStatus` (filtered to `status === "in_progress"`).

### 5.2 Color & Theme Layer (`src/channels/tui-theme.ts`)
- Auto-detect color depth from `env` (`NO_COLOR` / `TERM=dumb` → `none`; `COLORTERM` contains `truecolor` or `24bit` → `truecolor`; `TERM` contains `256color` or macOS/xterm → `256`; else `basic16`), injectable for deterministic unit tests.
- Arctic Slate & Indigo tokens:
  - Accent sky `#38bdf8`, accent indigo `#818cf8`, muted slate `#64748b`, border `#2b3a52`, dim `#475569`, text `#e2e8f0`, bright `#f1f5f9`, user rail `#818cf8` + subtle row tint `#131b29` (only in truecolor/256; omitted cleanly in basic16/none), success `#22c55e`, warn `#f59e0b`, error `#ef4444`.
- All symbols (`✦`/`◆`, `●`, `›`, `▎`, `╭╮╰╯─│├`, `✓`, `✕`, `▶`, `⏸`) use standard Unicode box-drawing and geometric shapes supported by macOS Terminal, iTerm2, Ghostty, WezTerm, Kitty, and Linux terminals.

### 5.3 Inline Scrollback + Synchronized Bottom Dock (`src/channels/tui.ts`)
- **Terminal entry:** enable raw mode + bracketed paste (`\x1b[?2004h`); do **NOT** emit `\x1b[?1049h` (alt-screen) or mouse-tracking escapes.
- **Dock contract:**
  - Track `dockLines: number` (number of visual terminal rows currently occupied by the bottom live region) and `dockCursorRow: number` (0-based row inside the dock where the cursor currently rests).
  - **Redraw dock in place:** inside `\x1b[?2026h`…`\x1b[?2026l`, hide cursor, move up `dockCursorRow` lines (`\x1b[<n>A` if `> 0`), `\r\x1b[J` (clear from dock top to bottom of screen), render live dock rows (active streaming turn if busy → pending approval strip → interactive `/` palette if open → rounded composer box → live footer), position cursor inside the composer (`\x1b[<up>A\x1b[<col>G`), show cursor.
  - **Commit permanent block above dock:** inside `\x1b[?2026h`…`\x1b[?2026l`, clear the current dock (`move up dockCursorRow` + `\r\x1b[J`), write the committed block lines with trailing `\n` (letting the terminal scroll naturally into scrollback!), then immediately render the fresh dock underneath and update `dockLines` / `dockCursorRow`.
  - **Long streaming replies safety:** if the active streaming turn + dock chrome exceeds `Math.max(6, rows - 2)` visual lines, clamp the live streaming preview inside the dock to the last `N` lines with a subtle `… streaming (earlier lines commit on finish)` indicator (or flush finalized lines incrementally), so the dock **never** overflows the terminal viewport height (which would break relative cursor-up math!).
  - **Resize (`SIGWINCH`):** recompute wrapped dock width and re-render the dock cleanly; if terminal shrunk, bound `moveUp` to `Math.min(dockCursorRow, rows - 1)`.
  - **Clean exit (`finally`):** clear/finalize any ephemeral spinner/palette so the final terminal state leaves the transcript intact in scrollback, print a trailing newline, restore cursor + disable bracketed paste + disable raw mode.
- **Startup sequence:**
  1. Connect WS + fetch `/api/status` + fetch `/api/messages?tail=1&limit=30` in parallel (with short fallback so banner renders immediately once status arrives or after 400ms timeout).
  2. Commit the **Hermes-style Welcome Banner** once to scrollback.
  3. Commit recent history messages (if any) below the banner, separated by a quiet `─── recent history ───` rule when history is non-empty.
  4. Render the live dock at the bottom ready for input.

### 5.4 Hermes Banner & `/tasks` Card (`src/channels/tui-banner.ts`)
- **Wide layout (`cols >= 74`):** rounded box `╭─ ◆ herald v0.3.0 ───…─╮` with 3-line gradient ASCII `HERALD` wordmark on the left (`╦ ╦╔═╗╦═╗╔═╗╦  ╔╦╗` / `╠═╣║╣ ╠╦╝╠═╣║   ║║` / `╩ ╩╚═╝╩╚═╩ ╩╩═╝═╩╝`) and 2-column telemetry on the right (`Profile` + mode, `Models` shortened hub/worker names, `Telegram` online/off, `Skills` count, `Projects` count/names, `Board` active/ready/blocked/failed counts + active task snippet if running).
- **Compact layout (`cols < 74`):** clean 3-line rounded card without the wide ASCII wordmark so narrow splits never wrap awkwardly.
- **`/tasks` card:** bordered box grouping **In Progress** (with elapsed time `Xm Ys`), **Needs Attention** (`blocked`/`failed`/`waiting_approval`), and **Queue** (`ready`/`todo`), capped cleanly with `+N more (open /ui for full board)`.

### 5.5 Message & Tool Rendering (`src/channels/tui-markdown.ts`, `src/channels/tui.ts`)
- **No `You` / `Herald` labels:**
  - User (`cli`): full-width subtle slate band (`▎› ` prefix in indigo, continuation lines `▎  `).
  - User (`telegram`): compact `[telegram] › ` badge on subtle band.
  - Assistant: `● ` sky lead-in on first paragraph line, body indented 2 spaces, Markdown rendered cleanly (headings, bold/italic, inline code, blockquotes `│`, lists `•`, fenced code blocks with `╭─ lang` / `│` / `╰─`, and **Markdown pipe tables** rendered with Unicode `┌─┬─┐` / `├─┼─┤` / `└─┴─┘` borders auto-sized to terminal width, falling back to wrapped key-value lines when too narrow).
  - Tool calls: track `startedAt` / `endedAt` per `toolCallId` client-side so every tool shows elapsed duration (`0.3s`, `4.2s`).
    - While streaming: live `⠋ <summary> (1.4s)` for active tools, `✓ <summary> (0.3s)` for finished tools.
    - When committed: compact tree (`├─ ✓ … 0.3s`, `╰─ 2 tool calls · Ctrl+O toggle`) when `toolCalls.length <= 3` or expanded; when `> 3` and collapsed, single summary line `╰─ ✓ N tool calls (total Xs) · Ctrl+O to expand`. `Ctrl+O` toggles `expandedTools` and commits/prints the expanded tool breakdown for the last turn (and expands future turns).
  - System / Kanban notices: single-line/compact muted strip (`▶ Task …`, `✓ Task …`, `✕ Task …`, `⏸ Task …`) without `System:` prefix.

### 5.6 Interactive `/` Slash Command Palette & Composer (`src/channels/tui.ts`, `src/cli.ts`)
- Command catalog with concise descriptions:
  - `/tasks` — Show Kanban board summary
  - `/ui` — Open Web UI in browser
  - `/status` — Show live daemon & board summary
  - `/copy` — Copy last reply to clipboard
  - `/new` — Start fresh hub session
  - `/stop` — Cancel active turn & clear queue
  - `/usage` — Show session token & turn stats
  - `/skills` — List loaded skills
  - `/loop` — Manage scheduled cron jobs
  - `/search` — Search chat & task history
  - `/approve` (`/a`) — Approve pending action
  - `/deny` (`/d`) — Deny pending action
  - `/attach` — Attach a local file to next message
  - `/clear` — Clear screen & reprint banner
  - `/help` — Show keybindings & commands
  - `/exit` (`/quit`, `/q`) — Exit Herald chat
- Whenever editor input starts with `/` (single line, no space yet), the dock renders up to 6 matching commands in a sleek bordered/indented list with highlighted selected row (`↑/↓` cycles selection, `Tab` completes into editor, `Enter` executes selected command if no args required or completes with trailing space if args required, `Esc` dismisses picker).
- `CliChatOptions` gets injectable `openUrl?: (url: string) => Promise<boolean>` and `copyText?: (text: string) => Promise<boolean>` wired in `src/cli.ts` (`defaultOpenUrl` shared with `cmdUi`; `defaultCopyText` uses `pbcopy` on macOS and `wl-copy`/`xclip` on Linux, argv-only, no shell).

### 5.7 Web UI v2 (`src/channels/web-ui.ts`)
- **Palette & typography:** update CSS custom properties to exact Arctic Slate & Indigo tokens (`#0b0e14`, `#101520`, `#141a24`, `#1e293b`, `#38bdf8`, `#818cf8`, `#22c55e`, `#f59e0b`, `#ef4444`).
- **Messages without `You` / `Herald`:**
  - User message: `#131b29` surface with `2.5px solid #818cf8` left border (no `You` label; `[telegram]` pill only when `source === "telegram"`, subtle timestamp on hover/right).
  - Assistant message: clean editorial block with sky `●` mark (no `Herald` label), collapsible grouped tool-call summary bar (`✓ N tool calls · Xs ▾`) expanding to individual pills with per-tool elapsed duration.
  - System / Kanban notices: compact dashed-border event chips (`▶`, `✓`, `✕`, `⏸`).
- **Hermes Overview Card:** shown in the chat empty state (and accessible via a compact info pill in top bar) with geometric Herald emblem, profile/mode, models (`hub`/`worker`), skills count, projects, Telegram state, and active worker status.
- **Markdown tables:** extend `renderMarkdown()` (after `escapeHtml()`) to parse GitHub-style pipe tables (`| h1 | h2 |` + `| --- | --- |`) into clean styled `<table>` elements inside a horizontally scrollable wrapper, preserving zero-XSS guarantees.
- **Interactive `/` Slash Popover:** typing `/` in the Web UI chat composer opens a floating command palette above the textarea with descriptions, `↑/↓` navigation, `Tab` / `Enter` / click selection, and `Esc` close.
- **Instant Kanban Sync:** on WS `message` events that represent task lifecycle notices (`msg.taskId !== null` or starting with `▶ Task ` / `⏸ Task ` / `Task `), trigger debounced `refreshTasks()` + `refreshStatus()` immediately instead of waiting up to 5 seconds for the poll timer. Show an active worker highlight card with live ticking elapsed duration (`Xm Ys`) at the top of Kanban when `in_progress` tasks exist.

- **Waiting approval grouping (resolved):** `waiting_approval` belongs in **Needs Attention** (`["blocked", "failed", "waiting_approval"]`) in **both** TUI `/tasks` and Web UI `GROUPS`; `activeTasks` in `GET /api/status` is strictly `status === "in_progress"`.
- **Skills count scope (resolved):** `skillsCount` counts active profile-tier skills only (`config.skills.enabled ? activeSkills(loadSkillCatalog({ homeDir, config })).length : 0`), excluding disabled and shadowed entries — matching `/skills` and `herald skill list`.
- **System/Kanban notice classification (resolved):** Keep DB `role` untouched (`role: "assistant", source: "system"`). Classify notices client-side via a shared pure helper (`taskId !== null` or prefixes `▶ Task `, `⏸ Task `, `Task `, `Recovered `, `Quota exhausted`, `Turn failed`). `/copy` skips classified notices and copies the last real assistant model reply.
- **Web UI `/` slash popover commands (resolved):** Include the 7 daemon commands (`/new`, `/stop`, `/usage`, `/tasks`, `/skills`, `/loop`, `/search`) plus client-side `/help`. Keep `/ui`, `/copy`, `/status`, `/clear`, `/attach`, `/approve`/`/deny` as TUI-specific shortcuts (Web UI already provides direct buttons for those).

## 6. What's Left to the Builder
- Exact CSS spacing, border radii, and responsive breakpoints in `src/channels/web-ui.ts`.
- Exact ANSI 256-color index mappings for the Arctic Slate & Indigo fallback palette in `src/channels/tui-theme.ts`.
- Exact model-name shortening helper for the banner/footer (e.g., `gemini-4-hydrogen-low` → `hydrogen-low` when space is tight).
- Exact unit-test organization across `test/tui-theme.test.ts`, `test/tui-markdown.test.ts`, `test/tui-banner.test.ts`, `test/tui.test.ts`, `test/web-ui.test.ts`, and `test/cli.test.ts`.
