# Herald TUI & Web UI v2 Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Upgrade `herald chat` to a modular zero-dependency inline-scrollback TUI and upgrade `herald ui` to a matching **Arctic Slate & Indigo** design with Hermes-style telemetry banner, no `You` / `Herald` labels, Markdown tables, collapsible timed tool calls, and interactive `/` slash palettes.

**Architecture:** Enrich `GET /api/status` with `skillsCount` and `activeTasks` (additive). Split TUI presentation into `tui-theme.ts`, `tui-markdown.ts`, and `tui-banner.ts`, and rewrite `tui.ts` around inline scrollback + a synchronized bottom dock (`\x1b[?2026h`..`\x1b[?2026l`). Update self-contained `web-ui.ts` in place with matching Arctic Slate & Indigo tokens, overview card, Markdown tables, `/` popover, `waiting_approval` in `Needs Attention`, and instant WS-driven board refreshes.

**Tech Stack:** TypeScript, Bun 1.4, Zod v4, zero new runtime npm dependencies, `bun build --compile`.

**Spec:** `docs/superpowers/specs/2026-12-28-herald-tui-web-ui-v2-design.md`

## Global Constraints
- Zero new runtime npm dependencies in `package.json`; keep version `"0.2.2"`.
- Single-binary compatibility: `src/channels/web-ui.ts` stays pure inline TypeScript (`String.raw`, zero `readFileSync` of external assets).
- Public repo hygiene (`test/examples.test.ts` must pass): ZERO employer/company names, internal URLs, real secrets, token-shaped strings, or personal machine paths in any tracked file.
- Security: untrusted terminal text passes `stripTerminalEscapes` / `sanitizeSingleLine`; Web UI Markdown runs `escapeHtml` before HTML formatting and allows only `http://`/`https://` links; clipboard/browser launchers use argv-only `spawn(..., { shell: false })`. Never print `daemon.token` or `TELEGRAM_BOT_TOKEN`.
- Keep DB `role` untouched (`role: "assistant", source: "system"`); classify notices client-side (`taskId !== null` or prefixes `▶ Task `, `⏸ Task `, `Task `, `Recovered `, `Quota exhausted`, `Turn failed`).
- `skillsCount` = `config.skills.enabled ? activeSkills(loadSkillCatalog({ homeDir, config })).length : 0`.
- `waiting_approval` moves to **Needs Attention** (`["blocked", "failed", "waiting_approval"]`) in both TUI `/tasks` and Web UI `GROUPS`; `activeTasks` contains strictly `status === "in_progress"`.
- No alt-screen (`\x1b[?1049h`) and no terminal mouse tracking in `tui.ts`.
- Strict TypeScript: `bun x tsc --noEmit` and `bun x tsc --noEmit --noUnusedLocals --noUnusedParameters` exit 0.

## Review Focus
1. **Long streaming replies overflowing terminal height:** clamped inside dock with `… streaming` indicator so relative cursor-up math never corrupts scrollback.
2. **Terminal resize (`SIGWINCH`) while dock is visible or empty:** bounded `moveUp` prevents jumping above row 1 or leaving ghost lines.
3. **XSS inside Markdown pipe tables in Web UI:** raw `<script>`, `<img onerror>`, or `javascript:` links inside table cells remain escaped/stripped.
4. **Wide/CJK/emoji text & untrusted ANSI inside Markdown tables and banner:** `stripTerminalEscapes` + `stringDisplayWidth` keep borders aligned and safe.
5. **`/copy` skipping notices:** pressing `/copy` after a Kanban lifecycle notice copies the last real assistant model reply, NOT `▶ Task ... started`.

---

### Task 1: Enrich `GET /api/status` with `skillsCount` and `activeTasks`

**Files:**
- Modify: `src/channels/ws-server.ts`
- Modify: `src/daemon.ts`
- Test: `test/web-ui.test.ts`
- Test: `test/daemon.test.ts`

**Interfaces:**
- Produces on `WsServerMeta`:
  - `getSkillsCount?: () => number`
- Produces on `GET /api/status` JSON:
  - `skillsCount: number` (defaults to `0` if `getSkillsCount` omitted or throws)
  - `activeTasks: Array<{ id: string; title: string; projectSlug: string; startedAt: number | null }>` (strictly `status === "in_progress"`, sorted by `startedAt` asc then `id` asc)

- [ ] **Step 1: Add failing tests** in `test/web-ui.test.ts` (assert `skillsCount` default `0`, `getSkillsCount` callback value, throwing callback degrades to `0`, `activeTasks` includes only `in_progress` and excludes `waiting_approval`/`ready`/`blocked`/`done`) and `test/daemon.test.ts` (assert daemon wires `meta.getSkillsCount` gated on `config.skills.enabled` using `activeSkills(loadSkillCatalog({ homeDir, config })).length`, excluding disabled/shadowed skills).
- [ ] **Step 2: Run tests to verify RED** (`bun test ./test/web-ui.test.ts ./test/daemon.test.ts`).
- [ ] **Step 3: Implement** `getSkillsCount` on `WsServerMeta` and `skillsCount` + `activeTasks` in `getStatus()` (`src/channels/ws-server.ts`), and wire `getSkillsCount` in `src/daemon.ts` (inside `try/catch` returning `0`).
- [ ] **Step 4: Run tests + strict tsc** (`bun test ./test/web-ui.test.ts ./test/daemon.test.ts ./test/examples.test.ts && bun x tsc --noEmit && bun x tsc --noEmit --noUnusedLocals --noUnusedParameters`).
- [ ] **Step 5: Commit** `feat: include skillsCount and activeTasks in /api/status`.

---

### Task 2: Pure TUI Theme, Markdown/Tables & Hermes Banner Modules

**Files:**
- Create: `src/channels/tui-theme.ts`
- Create: `src/channels/tui-markdown.ts`
- Create: `src/channels/tui-banner.ts`
- Test: `test/tui-theme.test.ts`
- Test: `test/tui-markdown.test.ts`
- Test: `test/tui-banner.test.ts`

**Interfaces:**
- `src/channels/tui-theme.ts`:
  - `export type ColorDepth = "truecolor" | "256" | "basic16" | "none"`
  - `export function detectColorDepth(env?: Record<string, string | undefined>): ColorDepth`
  - `export interface TuiTheme` with Arctic Slate & Indigo style functions (`sky`, `indigo`, `muted`, `border`, `dim`, `text`, `bright`, `success`, `warn`, `error`, `bold`, `userLine`, `wordmarkLine`, `depth`, `reset`)
  - `export function createTheme(depth?: ColorDepth): TuiTheme`
  - `export function isSystemNotice(msg: { taskId?: string | null; content: string }): boolean` (matches `taskId != null` or trimmed prefixes `▶ Task `, `⏸ Task `, `Task `, `Recovered `, `Quota exhausted`, `Turn failed`)
  - `export function formatDuration(ms: number): string` (`"0.3s"`, `"12.4s"`, `"4m 12s"`, `"1h 05m"`)
  - `export function shortenModelName(model: string, maxLen?: number): string`
- `src/channels/tui-markdown.ts`:
  - `export function stripTerminalEscapes(text: string): string`
  - `export function sanitizeSingleLine(text: string): string`
  - `export function visibleWidth(str: string): number`
  - `export function truncateAnsi(line: string, maxWidth: number): string`
  - `export function wrapAnsiLine(line: string, width: number): string[]`
  - `export function renderMarkdownLines(markdown: string, width: number, theme?: TuiTheme): string[]` (headings, bold, italic, inline code, blockquotes `│`, bullet/ordered lists, framed fenced code blocks `╭─ lang`/`│`/`╰─`, and **Markdown pipe tables** rendered with Unicode `┌─┬─┐`/`├─┼─┤`/`└─┴─┘` borders auto-fitted to `width` with wrapped key-value fallback when too narrow)
- `src/channels/tui-banner.ts`:
  - `export interface BannerData { profile: string; version: string; executionMode: string; hubModel: string; workerModel: string; telegramEnabled: boolean; skillsCount: number; projectsCount: number; projectNames: string[]; counts: Partial<Record<TaskStatus, number>>; activeTasks: Array<{ id: string; title: string; projectSlug: string; startedAt: number | null }>; mcpCount?: number }`
  - `export function renderWelcomeBanner(data: BannerData, cols: number, theme: TuiTheme, nowSec?: number): string[]` (wide `cols >= 74` with 3-line gradient ASCII `HERALD` wordmark + 2-column telemetry; compact `cols < 74` 3-line rounded card; sanitizes all untrusted fields)
  - `export function renderTasksCard(tasks: TaskRecord[], cols: number, theme: TuiTheme, nowSec?: number): string[]` (bordered card grouping **In Progress**, **Needs Attention** [`blocked`/`failed`/`waiting_approval`], and **Queue** [`ready`/`todo`], capped cleanly with `+N more (open /ui for full board)`)

- [ ] **Step 1: Write failing unit tests** across `test/tui-theme.test.ts`, `test/tui-markdown.test.ts`, `test/tui-banner.test.ts` (color depth detection incl. `NO_COLOR`/`TERM=dumb`/`COLORTERM=truecolor`/`256color`, `isSystemNotice` positive/negative cases, `formatDuration`, `shortenModelName`, Markdown tables wide + narrow fallback + ANSI safety, framed code blocks, blockquotes, wide `>=74` vs compact `<74` banner, `/tasks` card putting `waiting_approval` in Needs Attention + elapsed timer + untrusted ANSI sanitization).
- [ ] **Step 2: Run tests to verify RED.**
- [ ] **Step 3: Implement** `tui-theme.ts`, `tui-markdown.ts`, and `tui-banner.ts` (zero external deps, pure functions).
- [ ] **Step 4: Run tests + strict tsc** (`bun test ./test/tui-theme.test.ts ./test/tui-markdown.test.ts ./test/tui-banner.test.ts ./test/examples.test.ts && bun x tsc --noEmit && bun x tsc --noEmit --noUnusedLocals --noUnusedParameters`).
- [ ] **Step 5: Commit** `feat: add TUI theme, markdown table renderer, and Hermes banner`.

---

### Task 3: Inline Scrollback TUI Engine, Slash Palette, Tool Timers & Local Commands

**Files:**
- Modify: `src/channels/tui.ts`
- Modify: `src/channels/cli-chat.ts` (add `openUrl?` and `copyText?` to `CliChatOptions`)
- Modify: `src/cli.ts` (share `defaultOpenUrl`, add `defaultCopyText` using `pbcopy`/`wl-copy`/`xclip` argv-only `shell: false`, pass both to `runCliChat`)
- Test: `test/tui.test.ts`
- Test: `test/cli.test.ts`

**Interfaces:**
- Consumes: `tui-theme.ts`, `tui-markdown.ts`, `tui-banner.ts`, `MultiLineEditor`, `createKeyParser`, `GET /api/status` (with `skillsCount`, `activeTasks`), `GET /api/messages?tail=1&limit=30`, `GET /api/tasks`, WS `/ws?token=...&after=...`.
- Produces:
  - `TUI_SLASH_COMMANDS` & `TUI_COMMAND_CATALOG: ReadonlyArray<{ cmd: string; description: string; needsArgs?: boolean }>`
  - `CliChatOptions.openUrl?: (url: string) => Promise<boolean>`
  - `CliChatOptions.copyText?: (text: string) => Promise<boolean>`
  - Pure exported dock/block formatters (`formatUserBlock`, `formatAssistantBlock`, `formatNoticeBlock`, `formatToolTree`, `buildDockRows`) for deterministic unit tests.
  - Inline scrollback `runTuiChat(opts)`: NO `\x1b[?1049h`, NO mouse tracking, synchronized `\x1b[?2026h`..`\x1b[?2026l` bottom dock, clamped streaming preview on long turns, safe `SIGWINCH` resize, Hermes banner + tail history on startup, `You`/`Herald` removed (`▎›` user band, `[telegram]` pill, `●` sky lead-in, compact notice strips), per-tool elapsed timers + `Ctrl+O` toggle, interactive `/` palette (`↑/↓` select, `Tab` complete, `Enter` run/complete, `Esc` dismiss), `/tasks`, `/ui` (never prints token!), `/status`, `/copy` (skips notices, copies last real model reply), `/clear` (clears & reprints banner).

- [ ] **Step 1: Update & write failing tests** in `test/tui.test.ts` (assert zero `\x1b[?1049h`, zero `You`/`Herald` labels, `▎›` band + `●` lead-in, notice strips, tool elapsed timers + collapsed `>3` summary + `Ctrl+O` expand, `/` picker `↑/↓`/`Tab`/`Enter`/`Esc`, streaming dock clamping, `/tasks` card, `/ui` calls `openUrl` with `#token=` without leaking token, `/copy` skips Kanban notices and copies last real reply, `/status` prints banner, `/clear` reprints banner, `SIGWINCH` safety, `finally` restores rawMode/paste/cursor without alt-screen exit) and `test/cli.test.ts` (`defaultCopyText` / `openUrl` wiring & help text updates).
- [ ] **Step 2: Run tests to verify RED.**
- [ ] **Step 3: Implement** `src/channels/tui.ts`, update `src/channels/cli-chat.ts` and `src/cli.ts` (export/share `defaultOpenUrl`, add `defaultCopyText` with `pbcopy` on macOS and `wl-copy`/`xclip` on Linux, argv-only `shell: false`).
- [ ] **Step 4: Run tests + strict tsc** (`bun test ./test/tui.test.ts ./test/tui-editor.test.ts ./test/tui-theme.test.ts ./test/tui-markdown.test.ts ./test/tui-banner.test.ts ./test/cli-chat.test.ts ./test/cli.test.ts ./test/examples.test.ts && bun x tsc --noEmit && bun x tsc --noEmit --noUnusedLocals --noUnusedParameters`).
- [ ] **Step 5: Commit** `feat: convert herald chat TUI to inline scrollback with Arctic Slate theme`.

---

### Task 4: Web UI v2 (Arctic Slate & Indigo, Overview Card, Tables, `/` Popover, Instant Sync)

**Files:**
- Modify: `src/channels/web-ui.ts`
- Test: `test/web-ui.test.ts`

**Interfaces:**
- Consumes: `GET /api/status` (`skillsCount`, `activeTasks`, `counts`, `pendingApprovals`, `models`, `projects`, `profile`, `version`, `executionMode`, `telegramEnabled`), `GET /api/tasks`, `GET /api/messages`, WS `/ws?token=...&after=...`.
- Preserves ALL existing security guarantees: CSP headers, `#token=` immediate `history.replaceState` scrub, `sessionStorage` only, `Authorization: Bearer`, `escapeHtml` before markdown, safe `http://`/`https://` URLs only, zero inline event handlers, zero external CDN/assets, zero `readFileSync`.
- Delivers:
  1. Arctic Slate & Indigo CSS variables (`#0b0e14`, `#101520`, `#141a24`, `#1e293b`, `#38bdf8`, `#818cf8`, `#22c55e`, `#f59e0b`, `#ef4444`).
  2. Drop `You` / `Herald` labels (indigo left-rail `#131b29` user block, `[telegram]` pill only for Telegram, sky `●` assistant lead-in, compact dashed-border event chips for classified notices via `isSystemNotice`).
  3. Hermes-style overview card on empty chat & accessible via compact top-bar toggle pill showing emblem, version, profile/mode, models, `skillsCount`, projects, Telegram state, and active worker status.
  4. Move `waiting_approval` into **Needs Attention** (`["blocked", "failed", "waiting_approval"]`) in `GROUPS`.
  5. Grouped collapsible tool-call summary bar (`✓ N tool calls · Xs ▾`) expanding to individual pills with per-tool elapsed duration.
  6. XSS-safe GitHub-style Markdown pipe tables inside a horizontally scrollable wrapper in `renderMarkdown()`.
  7. Floating `/` slash-command popover above the chat composer for the 7 daemon commands (`/new`, `/stop`, `/usage`, `/tasks`, `/skills`, `/loop`, `/search`) plus client-side `/help` (`↑/↓`, `Tab`, `Enter`, click, `Esc`).
  8. Instant debounced `refreshTasks()` + `refreshStatus()` on WS task lifecycle notices, plus live ticking elapsed timer (`Xm Ys`) on `in_progress` Kanban cards.

- [ ] **Step 1: Add/update failing tests** in `test/web-ui.test.ts` (assert Arctic Slate palette tokens, no `You` / `Herald` sender labels, `waiting_approval` under `Needs Attention`, XSS-safe Markdown table parsing incl. `<script>`/`<img onerror>`/`javascript:` inside cells, `isSystemNotice` classification, `/` popover commands incl. client `/help`, overview card markup, debounced instant board refresh on task notice, and existing runtime lock/streaming regression tests stay green!).
- [ ] **Step 2: Run tests to verify RED.**
- [ ] **Step 3: Implement** Web UI v2 upgrades in `src/channels/web-ui.ts`.
- [ ] **Step 4: Run tests + strict tsc** (`bun test ./test/web-ui.test.ts ./test/orchestrator.test.ts ./test/examples.test.ts && bun x tsc --noEmit && bun x tsc --noEmit --noUnusedLocals --noUnusedParameters`).
- [ ] **Step 5: Commit** `feat: upgrade embedded Web UI to Arctic Slate & Indigo v2`.

---

### Task 5: Docs (`README.md`, `CHANGELOG.md`) & Full Worktree Verification

**Files:**
- Modify: `README.md`
- Modify: `CHANGELOG.md`

- [ ] **Step 1: Update `README.md`** to document the inline-scrollback TUI (native trackpad scrolling/selection, Hermes banner, `Ctrl+O`, interactive `/` palette, `/tasks`, `/ui`, `/status`, `/copy`, `/clear`, `--plain` fallback) and Web UI v2 (overview card, Markdown tables, `/` palette, `waiting_approval` under Needs Attention).
- [ ] **Step 2: Update `CHANGELOG.md`** under `## [Unreleased]` (do NOT bump `package.json`).
- [ ] **Step 3: Run full verification** (`bun test && bun x tsc --noEmit && bun x tsc --noEmit --noUnusedLocals --noUnusedParameters`).
- [ ] **Step 4: Commit** `docs: document inline TUI and Web UI v2`.
