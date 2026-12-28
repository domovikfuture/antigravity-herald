# herald — Terminal TUI (`herald chat`) and Embedded Local Web UI (`herald ui`)

Date: 2026-12-28. Status: approved for implementation (requested by maintainer).

## 1. Problem & Goals

The original `herald chat` client was a minimal `node:readline` REPL that shared a single output stream with live streaming deltas, tool-call status updates, and asynchronous notices from Telegram and Kanban workers. In real multi-line usage:

- Pasting multi-line text split into multiple turns or glued async output onto unfinished input.
- Repeating ACP `tool_call_update` frames flooded the scrollback with duplicated multi-line commands.
- Pressing Backspace while async output arrived could visually erase assistant text.
- There was no visual Kanban view for browsing queued/running/blocked/done tasks, inspecting event timelines, or clicking `Approve once` / `Deny`.

**Goals:**

1. Replace the interactive TTY experience of `herald chat` with a full-screen, flicker-free **Terminal TUI** (alternate screen, dedicated multi-line input editor, scrollable Markdown transcript, deduplicated single-line tool calls, one-keystroke approvals, slash-command completion, live status bar).
2. Add an embedded **Local Web UI** served directly by `herald daemon` at `http://127.0.0.1:<wsPort>/` (and opened by `herald ui [--no-open]`), providing a responsive split **Chat + Kanban** workspace with live streaming, tool pills, approval cards, task creation modal, and task detail drawer.
3. Keep **zero new runtime npm dependencies** — pure TypeScript + Bun built-ins + self-contained HTML/CSS/JS — so `bun build --compile` continues to ship a single standalone executable on macOS and Linux (including Homebrew).
4. Keep strict **loopback-only** binding and **constant-time bearer auth** against `daemon.token`.
5. Keep `--plain` and non-TTY (`stdin`/`stdout` piped) `herald chat` working unchanged for scripts and automated tests.

**Non-goals:**

- Exposing the Web UI to non-loopback network interfaces.
- External CDN assets, web fonts, or a separate Vite/React build step.
- Capturing terminal mouse clicks (preserving native terminal text selection and copy).
- Changing Telegram bot behavior, ACP guardrails, or Kanban execution semantics.

## 2. Shared Loopback HTTP / WebSocket API

All routes live in `src/channels/ws-server.ts` (loopback-only, constant-time token comparison against `daemon.token`).

| Route | Auth | Purpose |
| --- | --- | --- |
| `GET /health` | None | Existing liveness probe (`{ ok: true }`) |
| `GET /` | None | Serves self-contained Web UI HTML (`200 text/html; charset=utf-8`, strict security headers, zero secrets) |
| `GET /ws` | `Authorization: Bearer <token>` OR `?token=<token>` | Existing live WS stream + `?after=<id>` replay |
| `GET /api/status` | Bearer | `{ profile, version, executionMode, models, telegramEnabled, projects, counts, pendingApprovals }` |
| `GET /api/tasks[?status=<s>&project=<slug>]` | Bearer | `{ tasks: TaskRecord[] }` (`400 invalid_status` for unknown status) |
| `POST /api/tasks` | Bearer | Creates a task (validates `projectSlug` against configured projects when present, non-empty `title`, optional `body`/`workflow`/`priority`/`dependsOn`), wakes dispatcher, returns `201 { task }` |
| `GET /api/tasks/:id` | Bearer | `{ task, events }` (`404 not_found` when absent) |
| `POST /api/tasks/:id/retry` | Bearer | Retries a task (`retryTask(db, id, "cli")`), wakes dispatcher, returns `200 { task }` (`404`/`400` on error) |
| `POST /api/tasks/:id/cancel` | Bearer | Cancels a task (`cancelTask(db, id, "cli")`), returns `200 { task }` (`404`/`400` on error) |
| `POST /api/tasks/:id/unblock` | Bearer | Body `{ answer: string }`, unblocks (`unblockTask(db, id, answer, "cli")`), wakes dispatcher, returns `200 { task }` (`404`/`400` on error) |
| `GET/POST /api/messages`, `POST /api/notice`, `POST /api/approvals/:id`, `POST /api/cron/reload` | Bearer | Existing endpoints, unchanged |

Security headers on `GET /`:

- `content-type: text/html; charset=utf-8`
- `cache-control: no-store`
- `x-frame-options: DENY`
- `x-content-type-options: nosniff`
- `referrer-policy: no-referrer`
- `content-security-policy: default-src 'self'; script-src 'unsafe-inline'; style-src 'unsafe-inline'; connect-src 'self' ws://127.0.0.1:* ws://localhost:*; img-src 'self' data:`

## 3. Stage 1 — Terminal TUI (`herald chat`)

- **Activation:** `runCliChat` launches `runTuiChat` when `!opts.plain && Boolean(input.isTTY) && Boolean(output.isTTY)`. Passing `--plain` or piping stdin/stdout keeps the existing line-based REPL.
- **Terminal modes:** enters alternate screen (`\x1b[?1049h`), enables bracketed paste (`\x1b[?2004h`), puts `input` in raw mode (`setRawMode(true)`), wraps frames in synchronized output (`\x1b[?2026h`…`\x1b[?2026l`). Always restores modes (`\x1b[?2004l\x1b[?1049l\x1b[?25h` + `setRawMode(false)`) in `finally` and on `SIGINT`/`SIGTERM`. Does **not** enable mouse tracking so native terminal copy/paste works.
- **Modules:**
  - `src/channels/tui-editor.ts`: pure `MultiLineEditor` (code-point safe cursor for Cyrillic/emoji, soft-wrap viewport, history Up/Down with draft save/restore, multi-line paste, word/line editing) and `createKeyParser` (bracketed paste across chunks, CRLF/CR normalization, UTF-8 decoding, `Alt+Enter`/`Shift+Enter`/`Ctrl+J` newline, `Ctrl+A/C/D/E/K/L/U/W`, `Alt+Y/N/Up/Down`, arrows, `Home`/`End`, `PgUp`/`PgDn`, `Tab`, lone `Esc` flush, unknown CSI/SS3 safely ignored).
  - `src/channels/tui.ts`: pure ANSI helpers (`visibleWidth`, `wrapAnsiLine`, `renderMarkdownLines`), `renderTuiFrame`, and interactive `runTuiChat`.
- **Layout:**
  1. **Header (1 row):** `herald · <profile>` | `● connected` / `○ reconnecting` · `TG on/off` · `<in_progress> active · <ready> ready`.
  2. **Scrollable transcript:** distinct labels (`You`, `[telegram]`, `Herald`, `System`), Markdown rendering (headings, bold, inline code, fenced code blocks with `│ ` gutter, bullets), deduplicated single-line tool calls (`⠋` active / `✓` done), scroll indicator `↓ N more lines (PgDn)` when scrolled up.
  3. **Pending approval card (conditional):** amber banner with newest pending approval ID, scope, truncated preview, and `[Alt+Y] Approve once  [Alt+N] Deny  (/a /d)`.
  4. **Slash-command completion hint (conditional):** when single-line input starts with `/`, lists matching commands; `Tab` completes.
  5. **Status bar (1 row):** Braille spinner (120ms, active only while `busy === true`) + `thinking…` / active tool / `idle`, queue depth, staged attachments count, key hints.
  6. **Dedicated multi-line input box (1..6 rows):** horizontal rule separator, `> ` / `  ` gutter, exact cursor positioning `\x1b[<row>;<col>H` strictly inside the input area.
- **Keybindings & commands:**
  - `Enter` send · `Alt+Enter` / `Shift+Enter` / `Ctrl+J` newline · `↑`/`↓` move line or history · `PgUp`/`PgDn` or `Alt+↑`/`Alt+↓` scroll transcript · `Tab` complete slash command · `Alt+Y` / `Alt+N` approve/deny newest pending approval · `Ctrl+C` clears non-empty input (or exits when empty; double `Ctrl+C` exits) · `Ctrl+D` exits when empty · `Ctrl+L` clears screen redraw · `/approve [id]` (`/a [id]`) & `/deny [id]` (`/d [id]`) auto-target newest pending approval when `id` is omitted · `/attach <path>`, `/clear`, `/help`, `/exit` (`/quit`, `/q`), plus all hub commands (`/new`, `/stop`, `/tasks`, `/usage`, `/skills`, `/loop`, `/search`).
- **Live sync:** connects to `ws://${host}:${port}/ws` with auto-reconnect + `?after=<lastId>` replay & dedup, fetches initial `GET /api/messages?limit=30`, polls `GET /api/status` every 5s and on turn/approval events.

## 4. Stage 2 — Embedded Local Web UI (`herald ui`)

- **Module:** `src/channels/web-ui.ts` exporting `renderWebUiHtml(): string` (single self-contained HTML/CSS/JS string, zero external fetches, dark developer console theme).
- **Auth UX:** reads `#token=` from URL hash on load, stores it in `sessionStorage` (`herald_token`), strips the hash via `history.replaceState(null, "", "/")`. Without a token, renders a centered unlock screen prompting for `~/.herald/daemon.token` (validated via `GET /api/status`). REST calls use `Authorization: Bearer <token>`; WebSocket connects to `ws://<host>/ws?token=<encoded>` with auto-reconnect + `?after=<lastId>`.
- **Workspace:**
  - **Top bar:** `herald` brand, profile/version badges, live WS status dot, Telegram badge, view tabs (`Split` | `Chat` | `Kanban`), quick actions (`/new`, `/stop`, `/usage`).
  - **Chat panel:** messages (`You`, `[telegram]`, `Herald`, `System`), XSS-safe Markdown (escape HTML first, then headings, bold/italic, inline code, fenced code blocks with Copy button, bullet lists, `https://` links), live streaming bubble with deduplicated collapsible single-line tool pills, pinned Pending Approvals strip with `Approve once` / `Deny`, auto-growing multi-line `<textarea>` (`Enter` send, `Shift+Enter` newline).
  - **Kanban panel:** project filter chips (`All` + projects), `+ New Task` modal (`POST /api/tasks`), grouped sections (**In Progress**, **Needs Attention**, **Queue**, **Finished**), cards with project/workflow/status badges, short ID, branch name, quick `Retry`/`Cancel`/`Unblock` actions, and a slide-over **Task Detail drawer** (`GET /api/tasks/:id`) showing description, branch/worktree, summary/error, inline `Unblock` input, and chronological event timeline.
- **CLI command:** `herald ui [--no-open]` probes `GET http://127.0.0.1:<wsPort>/health` (exits 1 if daemon is down), opens `http://127.0.0.1:<wsPort>/#token=<encoded>` via `open` (macOS) / `xdg-open` (Linux) unless `--no-open`, and prints only the token-free URL to stdout (`Web UI: http://127.0.0.1:<wsPort>/`).
