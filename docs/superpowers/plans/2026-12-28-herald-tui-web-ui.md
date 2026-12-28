# Herald Terminal TUI & Embedded Local Web UI Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Replace `herald chat`'s TTY `node:readline` experience with a full-screen Terminal TUI and add an embedded loopback-only local Web UI (`herald ui`) with synchronized Chat + Kanban board.

**Architecture:** Extend `src/channels/ws-server.ts` with token-authenticated REST endpoints (`/api/status`, `/api/tasks*`), `?token=` WS auth, and `GET /` serving a self-contained HTML/CSS/JS workspace. Build pure, dependency-free TUI modules (`tui-editor.ts` + `tui.ts`) dispatched automatically when `herald chat` runs on a TTY (keeping `--plain` / non-TTY REPL intact). Add `herald ui [--no-open]` to launch the browser with hash-token auth without printing secrets.

**Tech Stack:** TypeScript, Bun (`>= 1.4`), `bun:sqlite`, `bun:test`, zero new runtime dependencies, vanilla ES2022/CSS embedded in `src/channels/web-ui.ts`.

**Spec:** `docs/superpowers/specs/2026-12-28-herald-tui-web-ui-design.md`

## Global Constraints

- Zero new runtime npm dependencies; must compile cleanly into a single standalone executable with `bun build --compile`.
- Strict loopback-only binding and constant-time bearer auth against `daemon.token` (only `/health` and token-free `GET /` shell are unauthenticated; `/ws` accepts `Authorization: Bearer <token>` OR `?token=<token>`).
- Never echo `daemon.token` or `TELEGRAM_BOT_TOKEN` to stdout, logs, HTML, or tracked files.
- Public repository hygiene (`test/examples.test.ts`): zero company/employer names, internal URLs, secrets, or personal machine paths in any tracked file.
- Preserve existing `--plain` / non-TTY `runCliChat` behavior so all existing `test/cli-chat.test.ts` tests stay green.
- All code must pass `bun test`, `bun x tsc --noEmit`, and `bun x tsc --noEmit --noUnusedLocals --noUnusedParameters`.
- Do NOT capture terminal mouse events in the TUI (preserve native terminal selection/copy).
- Commit messages in English (`feat:`, `fix:`, `docs:`, `test:`). Never use `--no-verify`.

## Review Focus

- **XSS in Web UI Markdown rendering:** assistant/user/task text containing `<script>`, `<img onerror=...>`, or `javascript:` URLs must be escaped before Markdown formatting and never execute HTML or produce unsafe `href`s (tested in Task 4).
- **UTF-8 / Cyrillic / emoji cursor arithmetic in TUI editor & renderer:** multi-codepoint chars and wide emoji must not split surrogate pairs, crash slicing, or misalign cursor positioning inside the input box (tested in Task 2 & Task 3).
- **Invalid/malformed REST inputs & state transitions on `/api/tasks*`:** missing title, unknown project slug, invalid status filter, non-existent task ID (`404`), and invalid retry/cancel/unblock transitions (`400`) must return structured JSON errors without crashing the server (tested in Task 1).
- **Token leakage via `herald ui` stdout or URL history:** `herald ui` must never print the raw token to stdout, and the Web UI must immediately strip `#token=` via `history.replaceState` after saving it to `sessionStorage` (tested in Task 4 & Task 5).
- **Terminal state restoration on exit/crash/Ctrl+C:** `runTuiChat` must always restore `\x1b[?2004l\x1b[?1049l\x1b[?25h` and `setRawMode(false)` in `finally` even on unexpected disconnect or error (tested in Task 3).

---

### Task 1: Shared Loopback REST & WS Auth API

**Files:**
- Modify: `src/kanban/state.ts` (append `listPendingApprovals`)
- Modify: `src/channels/ws-server.ts`
- Modify: `src/daemon.ts`
- Create: `test/web-ui.test.ts`

**Interfaces:**
- Consumes: existing `listTasks`, `getTask`, `createTask`, `listTaskEvents`, `retryTask`, `cancelTask`, `unblockTask`, `TaskStatus`, `TaskWorkflow` from `src/kanban/state.ts`; `CLI_VERSION` from `src/version.ts`.
- Produces:
  - `listPendingApprovals(db: Database): ApprovalRecord[]` in `src/kanban/state.ts`
  - `export interface WsServerMeta { profile: string; version: string; executionMode: string; models: { hub: string; worker: string; judge: string }; telegramEnabled: boolean; projects: Array<{ slug: string; name: string; defaultBranch: string }>; }`
  - `WsServerOptions` gains optional `meta?: WsServerMeta` and `wakeDispatcher?: () => void`.
  - Routes: `GET /api/status`, `GET /api/tasks[?status=&project=]`, `POST /api/tasks`, `GET /api/tasks/:id`, `POST /api/tasks/:id/retry`, `POST /api/tasks/:id/cancel`, `POST /api/tasks/:id/unblock`, plus `?token=` support on `GET /ws`.

- [ ] **Step 1: Write failing tests in `test/web-ui.test.ts`**
  Cover:
  - `GET /api/status` returns `401` without bearer token, `200` with token containing `profile`, `version`, `executionMode`, `models`, `telegramEnabled`, `projects`, `counts` (all 8 statuses), and `pendingApprovals` (only `status === "pending"`).
  - `GET /api/tasks` returns all tasks, filters by `?status=` and `?project=`, and rejects invalid `?status=bogus` with `400 { error: "invalid_status" }`.
  - `POST /api/tasks` creates a task (`201 { task }`) and calls `wakeDispatcher`; rejects empty title (`400`), unknown `projectSlug` when `meta.projects` is non-empty (`400 { error: "unknown_project" }`), invalid `workflow` (`400`).
  - `GET /api/tasks/:id` returns `200 { task, events }` and `404 { error: "not_found" }` for unknown id.
  - `POST /api/tasks/:id/retry`, `/cancel`, `/unblock`: happy paths return `200 { task }` (and `retry`/`unblock` call `wakeDispatcher`); unknown id returns `404`; invalid state transition returns `400`; `unblock` without non-empty `answer` returns `400`.
  - `GET /ws?token=<valid>` upgrades and receives live assistant events; `GET /ws?token=wrong` returns `401`.
- [ ] **Step 2: Run `bun test ./test/web-ui.test.ts` and confirm failures**
- [ ] **Step 3: Implement `listPendingApprovals` in `src/kanban/state.ts`, extend `src/channels/ws-server.ts`, and pass `meta` + `wakeDispatcher` in `src/daemon.ts`**
  - Keep `meta` and `wakeDispatcher` optional so existing tests/callers need no changes.
  - Use `constantTimeEquals` for both `Authorization: Bearer <token>` and `/ws?token=<token>`.
  - Strict integer check for `priority`; array-of-non-empty-strings check for `dependsOn`.
  - Distinguish missing task (`404`) from invalid transition (`400`) in retry/cancel/unblock by checking `getTask(db, id)` first.
  - Also export `ALLOWED_TASK_STATUSES` internally in `ws-server.ts`.
- [ ] **Step 4: Run `bun test ./test/web-ui.test.ts ./test/orchestrator.test.ts ./test/daemon.test.ts && bun x tsc --noEmit && bun x tsc --noEmit --noUnusedLocals --noUnusedParameters`**
  Expected: all PASS, 0 TS errors.
- [ ] **Step 5: Commit**
  ```bash
  git add src/kanban/state.ts src/channels/ws-server.ts src/daemon.ts test/web-ui.test.ts
  git commit -m "feat: add task/status REST API and query-token WS auth for local UI"
  ```

---

### Task 2: Pure Multi-Line Editor & Terminal Key/Paste Parser

**Files:**
- Create: `src/channels/tui-editor.ts`
- Create: `test/tui-editor.test.ts`

**Interfaces:**
- Consumes: `PASTE_START`, `PASTE_END`, `trailingPrefixLength` from `src/channels/cli-chat.ts` (reuse, do not duplicate!).
- Produces:
  - `export type TuiKey = { type: "paste"; text: string } | { type: "enter" } | { type: "newline" } | { type: "backspace" } | { type: "delete" } | { type: "tab" } | { type: "escape" } | { type: "up" | "down" | "left" | "right" | "home" | "end" | "page_up" | "page_down" } | { type: "ctrl"; key: "a" | "c" | "d" | "e" | "k" | "l" | "u" | "w" } | { type: "alt"; key: "y" | "n" | "up" | "down" } | { type: "text"; text: string }`
  - `export interface EditorViewport { rows: string[]; cursorRow: number; cursorCol: number; totalWrappedRows: number; }`
  - `export class MultiLineEditor` with `insertText`, `insertNewline`, `backspace`, `deleteForward`, `deleteWordLeft`, `clearLine`, `killToEnd`, `moveLeft`, `moveRight`, `moveHome`, `moveEnd`, `moveUp`, `moveDown`, `value`, `isEmpty`, `clear`, `setValue`, `submit`, `renderViewport(width, maxRows)`.
  - `export function createKeyParser(onKey: (key: TuiKey) => void, options?: { escapeFlushMs?: number }): { feed(chunk: Buffer | string): void; flush(): void; dispose(): void }`
  - `export function charDisplayWidth(ch: string): number` and `export function stringDisplayWidth(text: string): number` (counting wide emoji/CJK as 2, combining marks as 0, ASCII/Cyrillic as 1).

- [ ] **Step 1: Write failing tests in `test/tui-editor.test.ts`**
  Cover:
  - `MultiLineEditor`: ASCII + Cyrillic + emoji insertion and code-point cursor movement (`moveLeft`, `moveRight`, `backspace`, `deleteForward`), multi-line paste insertion in the middle of a line, `insertNewline`, `backspace` joining lines, `deleteWordLeft`, `clearLine`, `killToEnd`, `moveHome`/`moveEnd`, `moveUp`/`moveDown` across lines AND into/out of history (preserving `savedDraft`), `submit()` trimming + consecutive dedup + clearing, `renderViewport(width, maxRows)` wrapping Cyrillic/wide emoji accurately and scrolling vertically to keep `cursorRow` visible.
  - `createKeyParser`: bracketed paste split across chunks (with `\r\n`/`\r` normalized to `\n`), split multi-byte UTF-8 Cyrillic, `\r` → `enter`, `\x1b\r` / `\x1b[13;2u` / `\x1b[27;2;13~` / `\n` → `newline`, `\x7f`/`\x08` → `backspace`, `\x1b[3~` → `delete`, `\t` → `tab`, arrows / `Home` / `End` / `PgUp` / `PgDn`, `Ctrl+A/C/D/E/K/L/U/W`, `Alt+Y/N/Up/Down`, lone `\x1b` flushed as `escape` after `escapeFlushMs`, unknown CSI sequence silently ignored (no raw garbage emitted as `text`).
- [ ] **Step 2: Run `bun test ./test/tui-editor.test.ts` and confirm failures**
- [ ] **Step 3: Implement `src/channels/tui-editor.ts`**
  - Keep it 100% pure (no `process.*` or socket I/O).
  - Use `[...str]` code-point indexing everywhere so Cyrillic and emoji never split surrogate pairs.
  - Reuse `PASTE_START`, `PASTE_END`, `trailingPrefixLength` from `./cli-chat`.
- [ ] **Step 4: Run `bun test ./test/tui-editor.test.ts ./test/cli-chat.test.ts && bun x tsc --noEmit && bun x tsc --noEmit --noUnusedLocals --noUnusedParameters`**
  Expected: all PASS, 0 TS errors.
- [ ] **Step 5: Commit**
  ```bash
  git add src/channels/tui-editor.ts test/tui-editor.test.ts
  git commit -m "feat: add pure multi-line TUI editor and terminal key/paste parser"
  ```

---

### Task 3: Full-Screen Terminal TUI Renderer, Interactive Driver & CLI Wiring

**Files:**
- Create: `src/channels/tui.ts`
- Modify: `src/channels/cli-chat.ts` (add `profile?: string` & `plain?: boolean` to `CliChatOptions`, dispatch to `runTuiChat` on TTY when `!plain`)
- Modify: `src/cli.ts` (`cmdChat` parses `--plain` and passes `profile: config.profile`)
- Create: `test/tui.test.ts`

**Interfaces:**
- Consumes: `MultiLineEditor`, `createKeyParser`, `TuiKey`, `stringDisplayWidth`, `charDisplayWidth` from `./tui-editor`; `formatToolCallSummary`, `parseChatInput`, `nextReconnectDelayMs`, `createMessageDeduper`, `CliChatOptions`, `CHAT_EXIT_OK`, `CHAT_EXIT_DISCONNECTED` from `./cli-chat`; `ApprovalRecord`, `TaskStatus` from `../kanban/state`; `Attachment`, `checkDeliverableFile`, `describeAttachment`, `formatBytes`, `DEFAULT_MAX_ATTACHMENT_BYTES` from `../media`.
- Produces:
  - `export type TuiItem` (`user` | `assistant` | `system` | `error`)
  - `export interface TuiState`
  - `export const TUI_SLASH_COMMANDS: readonly string[]`
  - `export function visibleWidth(str: string): number`
  - `export function wrapAnsiLine(line: string, width: number): string[]`
  - `export function renderMarkdownLines(markdown: string, width: number): string[]`
  - `export function matchSlashCommands(input: string): string[]`
  - `export function renderTuiFrame(state: TuiState, editor: MultiLineEditor, cols: number, rows: number): string`
  - `export async function runTuiChat(opts: CliChatOptions): Promise<number>`

- [ ] **Step 1: Write failing tests in `test/tui.test.ts`**
  Cover:
  - `visibleWidth` strips ANSI SGR codes and counts wide emoji as 2, Cyrillic as 1.
  - `wrapAnsiLine` wraps long lines preserving active ANSI styling across wrapped rows.
  - `renderMarkdownLines` styles `# Heading`, `**bold**`, `` `code` ``, fenced code block with `│ ` prefix, and `- item` → `• item`.
  - `matchSlashCommands` filters commands for `/ta`, `/ap`, etc., returns `[]` for non-slash or multi-line input.
  - `renderTuiFrame` wraps in `\x1b[?2026h`…`\x1b[?2026l`, includes profile + connection badge + task counts in header, renders deduplicated tool calls (`⠋` active / `✓` done), shows pending approval card when `pendingApprovals.length > 0`, shows slash hint bar when typing `/ta`, shows scroll badge `↓ N more lines` when `scrollOffset > 0`, handles small terminals (e.g. `40x10`) without throwing, and places cursor strictly inside the bottom input area (never in the transcript).
  - `runTuiChat` lifecycle test against a real loopback `startWsServer` + simulated TTY streams (`isTTY = true`, `setRawMode` spy, `columns = 80`, `rows = 24`): enters `\x1b[?1049h\x1b[?2004h`, sets raw mode `true`, sends a multi-line bracketed paste + `Enter` as **exactly 1** message, handles `Alt+Y` to approve a pending approval, and ALWAYS restores `\x1b[?2004l\x1b[?1049l\x1b[?25h` and `setRawMode(false)` on `/exit` (and even when WS fails to connect on first attempt!).
- [ ] **Step 2: Run `bun test ./test/tui.test.ts` and confirm failures**
- [ ] **Step 3: Implement `src/channels/tui.ts`, update `src/channels/cli-chat.ts` and `src/cli.ts`**
  - Keep `runTuiChat` free of mouse-tracking escapes (`?1000h`, `?1006h`) so native text selection works.
  - Spinner runs on a 120ms timer ONLY while `state.busy === true`, stopped immediately when idle or closed.
  - Redraws coalesce via a 16ms timer (`scheduleRender`).
  - `/approve` / `/a` and `/deny` / `/d` without an explicit id target `state.pendingApprovals[0]?.id` (newest pending approval).
  - `Ctrl+C`: clears editor draft when non-empty; exits when empty.
  - Guarantee `finally` restores terminal modes + disposes parser + stops timers + closes WS/status timer.
- [ ] **Step 4: Run `bun test ./test/tui.test.ts ./test/tui-editor.test.ts ./test/cli-chat.test.ts && bun x tsc --noEmit && bun x tsc --noEmit --noUnusedLocals --noUnusedParameters`**
  Expected: all PASS, 0 TS errors.
- [ ] **Step 5: Commit**
  ```bash
  git add src/channels/tui.ts src/channels/cli-chat.ts src/cli.ts test/tui.test.ts
  git commit -m "feat: add full-screen Terminal TUI for herald chat (--plain fallback)"
  ```

---

### Task 4: Embedded Local Web UI (`src/channels/web-ui.ts` + `GET /`)

**Files:**
- Create: `src/channels/web-ui.ts`
- Modify: `src/channels/ws-server.ts` (serve `GET /` with security headers, `405` on non-GET)
- Modify: `test/web-ui.test.ts`

**Interfaces:**
- Consumes: Task 1 REST routes (`/api/status`, `/api/tasks`, `/api/tasks/:id`, `/api/tasks/:id/{retry,cancel,unblock}`, `/api/messages`, `/api/approvals/:id`, `/ws?token=...`).
- Produces: `export function renderWebUiHtml(): string` in `src/channels/web-ui.ts`.

- [ ] **Step 1: Append failing tests to `test/web-ui.test.ts`**
  Cover:
  - `GET /` returns `200`, `content-type: text/html; charset=utf-8`, `x-frame-options: DENY`, `x-content-type-options: nosniff`, `referrer-policy: no-referrer`, `cache-control: no-store`, and `content-security-policy` header; body contains NO daemon token or external CDN URLs (`https://cdn`, `fonts.googleapis`).
  - `POST /` returns `405`.
  - Embedded `<script>` syntax check: extract content between `<script>` and `</script>` and assert `new Function(script)` does not throw.
  - Safe Markdown / XSS contract check: verify `renderWebUiHtml()` contains an `escapeHtml` helper applied before Markdown formatting and only permits `https://` / `http://` links (no `javascript:` links), reads `#token=` and calls `history.replaceState` to scrub it from the URL, and stores token in `sessionStorage`.
- [ ] **Step 2: Run `bun test ./test/web-ui.test.ts` and confirm failures**
- [ ] **Step 3: Implement `src/channels/web-ui.ts` and wire `GET /` in `src/channels/ws-server.ts`**
  - Dark editorial split workspace: `#0d1016` canvas, `#141923` cards, `#1c2331` elevated, `#273142` borders, `#e6edf3` text, `#8b949e` muted, `#3b82f6` accent, `#22c55e` success, `#f59e0b` approval/warn, `#ef4444` error.
  - Top bar: brand, profile/version badges, live WS status dot, Telegram badge, view tabs (`Split` | `Chat` | `Kanban`), quick actions (`/new`, `/stop`, `/usage`).
  - Chat panel: sender labels, safe Markdown with code-block Copy button, live streaming bubble with deduplicated collapsible single-line tool pills, pinned Pending Approvals bar (`Approve once` / `Deny`), auto-growing multi-line `<textarea>` (`Enter` send, `Shift+Enter` newline).
  - Kanban panel: project filter chips, `+ New Task` modal (`POST /api/tasks`), grouped sections (`In Progress`, `Needs Attention`, `Queue`, `Finished`), task cards with quick `Retry`/`Cancel`/`Unblock`, slide-over Task Detail drawer (`GET /api/tasks/:id`) with description, branch/worktree, summary/error, inline `Unblock` input, and chronological event timeline.
  - Auto-reconnect WS with `?after=<lastId>` replay and 5s `/api/status` + `/api/tasks` refresh.
  - Careful with JS template escaping inside the TypeScript template literal (prefer `String.raw` or carefully escaped regexes verified by `new Function(script)`!).
- [ ] **Step 4: Run `bun test ./test/web-ui.test.ts ./test/orchestrator.test.ts && bun x tsc --noEmit && bun x tsc --noEmit --noUnusedLocals --noUnusedParameters`**
  Expected: all PASS, 0 TS errors.
- [ ] **Step 5: Commit**
  ```bash
  git add src/channels/web-ui.ts src/channels/ws-server.ts test/web-ui.test.ts
  git commit -m "feat: embed local Web UI workspace (Chat + Kanban) served by daemon"
  ```

---

### Task 5: `herald ui [--no-open]` CLI Command, Tests & Docs

**Files:**
- Modify: `src/cli.ts` (add optional `openUrl` to `CliIO`, implement `cmdUi`, wire `ui` command and `--help` text for `ui` and `chat --plain`)
- Modify: `test/cli.test.ts` (add tests for `herald ui` and `herald chat --plain` help/behavior)
- Modify: `README.md` (document new TUI keybindings, `--plain`, and `herald ui [--no-open]`)
- Modify: `CHANGELOG.md` (add `### Added` / `### Changed` bullets under `## [Unreleased]`)

**Interfaces:**
- Consumes: `requireDaemonToken`, `loadConfig` from `src/cli.ts`; `GET http://127.0.0.1:<wsPort>/health`.
- Produces:
  - `CliIO.openUrl?: (url: string) => Promise<boolean>`
  - `herald ui [--no-open]` printing `Web UI: http://127.0.0.1:<wsPort>/\n` (never printing the token) or `(paste token from <home>/daemon.token)` with `--no-open`; exits `1` when daemon is down.
  - `herald chat [--plain]`

- [ ] **Step 1: Add failing tests to `test/cli.test.ts`**
  Cover:
  - `herald ui` when daemon `/health` is unreachable exits `1` with `error: daemon is not running (try: herald service start)`.
  - `herald ui` when daemon `/health` returns `200` calls `openUrl` with `http://127.0.0.1:<port>/#token=<encoded>`, prints `Web UI: http://127.0.0.1:<port>/`, and does **NOT** leak the token in stdout or stderr.
  - `herald ui --no-open` skips `openUrl`, prints the base URL + `daemon.token` path hint, and does **NOT** leak the token.
  - `herald --help` mentions both `ui` and `--plain`.
- [ ] **Step 2: Run `bun test ./test/cli.test.ts` and confirm failures**
- [ ] **Step 3: Implement `cmdUi` + `openUrl` default (`open` on macOS, `xdg-open` on Linux) in `src/cli.ts`, update `README.md` and `CHANGELOG.md`**
- [ ] **Step 4: Run `bun test ./test/cli.test.ts ./test/examples.test.ts && bun x tsc --noEmit && bun x tsc --noEmit --noUnusedLocals --noUnusedParameters`**
  Expected: all PASS, 0 TS errors.
- [ ] **Step 5: Commit**
  ```bash
  git add src/cli.ts test/cli.test.ts README.md CHANGELOG.md
  git commit -m "feat: add herald ui command and document TUI and Web UI"
  ```
