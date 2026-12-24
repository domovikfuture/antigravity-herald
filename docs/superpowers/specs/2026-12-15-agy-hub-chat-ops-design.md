# `agy-hub` Chat & Ops — Design Spec (Tasks 19–26)

*Renamed 2026-12-21: this project is now `herald` (npm package `antigravity-herald`); "agy-hub" below means herald.*

**Date:** 2026-12-15
**Status:** approved (the maintainer picked these seven features, 2026-12-15)
**Parent specs:** `2026-12-14-agy-hub-design.md` (MVP), `2026-12-15-agy-hub-skills-design.md` (skills)
**Plan:** `docs/superpowers/plans/2026-12-15-agy-hub-chat-ops.md`

---

## 1. Summary

Seven conveniences borrowed from Hermes Agent that make the hub nicer to live in:
files and photos in both directions on Telegram, cron jobs and `/loop` managed from
chat, cron jobs that deliver script output without waking a model plus `agy-hub send`
for scripts, lifecycle event hooks, a small memory and persona layer, full-text search
over tasks and chat history, and a bridge that imports Hermes skills (and exports hub
skills back). None of them changes the pipelines, the permission engine or the skill
store built in Tasks 1–18.

## 2. Goals / Non-Goals

### Goals
1. **Media:** the assistant and cron prompt jobs deliver files with a `MEDIA:` line; a
   photo or document sent to the bot is saved and visible to the assistant.
2. **Chat-driven cron:** `agy-hub cron add|remove|pause|resume` exists, jobs reload
   without a daemon restart, and `/loop <interval> <text>` starts a recurring prompt.
3. **No-LLM delivery:** `scriptCommand` jobs post their output to the chat; any script
   can post with `agy-hub send`.
4. **Hooks:** user executables react to hub events with a JSON payload.
5. **Memory and persona:** `soul.md`, `memory.md`, `user.md` shape the hub assistant.
6. **Search:** `agy-hub search` and `/search` over tasks and messages (FTS5).
7. **Hermes bridge:** `skill import` / `skill export --to-dir` for the shared
   `SKILL.md` format.

### Non-Goals
- Voice messages / TTS, threads/topics routing, a second coder lane, provider
  fallback, webhooks, checkpoints — separate specs.
- Delivering files produced by Kanban workers (worktree files disappear with the
  worktree); workers keep text-only summaries.
- Honouring `MEDIA:` in script output or in task notices (see §3.5).

---

## 3. Media: files and photos

### 3.1 Outbound directive
A reply (hub assistant final text, cron **prompt** job output) may end with one line per
file: `MEDIA:/absolute/path` (anything after the path on the line is ignored). The file
must be an existing regular file of at most `telegram.maxAttachmentBytes` (default
20 MB; hard cap 49 MB).

`parseMediaDirectives(text) → { text, files }` (`src/media.ts`): removes the directive
lines from `text` and returns the absolute paths. Lines that are not valid directives
are left untouched.

### 3.2 Where directives are honoured — and where they are not
| Source | `MEDIA:` honoured | Why |
|---|---|---|
| Hub assistant final (`turn_completed`) | yes | model-authored for the owner |
| Cron **prompt** job output | yes | model-authored for the owner |
| Cron **script** job output, `agy-hub send` | **no** | a script must not push files to chat by printing a path |
| Kanban task notices (`notifyTelegram`) | **no** | a worker could name any file on disk |

The orchestrator parses directives when it persists an assistant message or a
media-enabled system message; the persisted content keeps the lines as `📎 /abs/path`.
The Telegram channel only ever sends the files it is handed — it never parses text.

### 3.3 Telegram delivery
`TelegramChannel` gains `deliverFiles(chatId, files)` inside the existing send queue:
image extensions (`png`, `jpg`, `jpeg`, `gif`, `webp`) → `sendPhoto`; everything else →
`sendDocument` with the basename as filename. A missing, oversized or unreadable file
produces one notice `⚠️ attachment not sent: <basename> (<reason>)`; delivery never
throws. `HubEvent` `turn_completed` and `message` carry `files?: string[]`.

`telegram.longMessages: "chunk" | "document"` (default `chunk`, unchanged): in
`document` mode a final/notice longer than 4000 characters after escaping is sent as a
`.md` document (written under `<home>/tmp/`, removed after sending) with a caption of
the first 200 characters. Approval prompts are never converted.

### 3.4 Inbound Telegram media
`message.photo` (largest size) and `message.document` from an allowlisted user are
downloaded with `getFile` + the Bot API file URL, limited by
`telegram.maxInboundBytes` (default 20 MB; checked on `document.file_size` first), and
saved to `<home>/inbox/<YYYYMMDD-HHMMSS>-<sanitised name>` (dir `0700`, file `0600`).
The bot token is used only inside the channel and never logged.

The user message is submitted with `attachments: [{ path, kind: "image" | "document",
mimeType, bytes, name }]`; its text is the caption, or `📎 <name> (<mime>, <size>)` when
there is none. Other message types keep today's behaviour ("Only text messages are
supported." — now also mentioning photos and documents).

`ensureUserDirs` creates `inbox/` and `tmp/`.

### 3.5 Terminal
`agy-hub chat` prints `📎 /abs/path` for files carried by events. `/attach <path>` in
the terminal chat validates the path (regular file, ≤ 20 MB) and attaches it to the
next message. `/attach` is a client-side command (not a hub command).

### 3.6 Getting attachments into the model
`AgentRunner.sendPrompt(sessionId, prompt: string | PromptBlock[])` where
`PromptBlock = { type: "text"; text } | { type: "image"; path }`. The runner reads an
image block (≤ 5 MB), base64-encodes it and sends an ACP `ImageContent`
(`{ type: "image", data, mimeType }`); the mimeType comes from the extension.

`messages.attachments_json` (migration) stores the attachment list. On a turn the
orchestrator builds the text

```
<user text>

Attachments saved to disk (open them with your file tools):
- /abs/path (image/png, 123 KB)
```

and appends an image block for every image **only when** the session's
`agentCapabilities.promptCapabilities.image === true` (from `StartSessionResult`).
`scripts/verify-live-acp.ts` gets a check that sends an image block to the live agent
and records whether it is accepted.

### 3.7 Protocol text (hub system prompt and cron prompt appendix)
```
Deliver a file to the user by ending your reply with one line per file: MEDIA:/absolute/path
(images are sent as photos, other files as documents; the file must exist and be at most 20 MB).
Never send files that contain secrets.
```

## 4. Script-only cron and `agy-hub send`

### 4.1 Jobs
`cronJobs[]` gains `scriptCommand?: string`, `deliver?: "always" | "on-change" |
"non-empty" | "failure"` (default `always`) and `paused?: boolean`. Validation: a job
carries `scriptCommand` alone, or `monitorCommand` (optionally with `prompt`, the agent
instruction for the changed-output turn — the pre-existing monitor + prompt combination stays
valid), or `prompt` alone; `scriptCommand` cannot be combined with `monitorCommand` or
`prompt`; `deliver` only with `scriptCommand`.

The scheduler runs a script job with `/bin/sh -c <scriptCommand>` (cwd = hub home,
env = `buildSafeAcpEnv()`, timeout `runtime.scriptTimeoutSec`, default 300, process-group
kill), redacts stdout + stderr and keeps its last 20 000 characters (redact before
truncating, so a cut secret cannot escape), stores it in `cron_state`
(`last_status` `ok | error`, new column `last_exit_code`) and posts

```
⚙️ cron <job-id> (exit <code>)
<output>
```

per `deliver`: `always`; `on-change` (output or exit code differ from the previous
run); `non-empty`; `failure` (exit ≠ 0). No ACP session is ever started.
Paused jobs are skipped by the scheduler but stay in `cron list`.

### 4.2 `agy-hub send`
`agy-hub send "<text>" [--ask] [--json]` posts to the running daemon:
- default → `POST /api/notice` `{ text }` → redacted system message (source `system`,
  no model turn) + Telegram notice;
- `--ask` → the existing `POST /api/messages` (a user turn from `cli`).

Bearer token from `<home>/daemon.token`, port from `config.wsPort`. Daemon not
reachable → exit 1 with `error: daemon is not running (try: agy-hub service start)`.
Media directives are not honoured (§3.2).

## 5. Cron and `/loop` from chat

### 5.1 CLI
```
agy-hub cron add --id <id> (--cron "<5-field>" [--timezone <tz>] | --interval <N[s|m|h|d]>)
                     (--prompt "<text>" | --monitor-command "<cmd>" | --script-command "<cmd>")
                     [--deliver <mode>] [--paused]
agy-hub cron remove <id> | pause <id> | resume <id> | list | run <id>
```
`id` matches `/^[a-z0-9][a-z0-9._-]*$/` and must be unique. Every mutating command
rewrites `config.json` atomically through a shared `mutateConfig(home, fn)`
(`src/config-store.ts`, the same tmp + rename approach as `project add`), then calls
`POST /api/cron/reload` best-effort; when the daemon is down it prints
`note: daemon not running — the change applies on its next start`. Body flags follow
the §4.1 job-kind rule: `--monitor-command` may be combined with `--prompt` (the agent
instruction for the changed-output turn, exactly like a hand-written monitor job),
`--script-command` is exclusive, `--prompt` alone is a plain recurring prompt. The
reload note is a note, never an error: the config change already happened, so the
exit code stays `0` and the job JSON goes to stdout, the notes to stderr.

### 5.2 Daemon
`POST /api/cron/reload` (bearer) re-reads `config.json` and calls
`scheduler.updateJobs(config.cronJobs)` (keeps `cron_state`, registers new jobs,
drops removed ones). Nothing else of the config is hot-reloaded. A hub that started
with zero jobs has no scheduler yet: the first reload creates and starts one, still
without a restart. A job list the scheduler rejects is a `400 { ok: false, error }`
and the live schedule stays as it was.

### 5.3 `/loop`
`/loop <interval> <text…>` creates a job `{ id: "loop-<slug>-<n>", intervalSec, prompt:
<text> }` through `HubDeps.cron?: CronControl` (`{ add, remove, list }`, implemented in
the daemon with `mutateConfig` + `scheduler.updateJobs`) and answers
`🔁 loop-<slug>-<n>: every 10m — "<text>"` plus a second line
`stop with /loop stop loop-<slug>-<n>`. `/loop stop <id>` removes it, `/loop list` lists
`loop-*` jobs, bare `/loop` prints the usage. Interval grammar: `^(\d+)(s|m|h|d)$`.
`HubOrchestrator.CHAT_COMMANDS` gains `loop`. Loop runs are ephemeral sessions: the
prompt must be self-contained (documented).

### 5.4 Protocol text
```
Recurring work: create a cron job with `agy-hub cron add --id <id> (--cron "<expr>" [--timezone <tz>] | --interval <10m>) --prompt "<self-contained instruction>"`; show jobs with `agy-hub cron list`; change or stop them with `agy-hub cron pause|resume|remove <id>`.
Profile timezone: <system timezone>
```
The timezone line is rendered from `Intl.DateTimeFormat().resolvedOptions().timeZone`.

## 6. Event hooks

`~/.agy-hub/hooks/` (created by `ensureUserDirs`, mode `0700`). For every event the
daemon runs each regular executable file whose name is `<event>` or `<event>.<ext>`,
owned by the user and not writable by group/other. A file that fails the check is
skipped with a doctor warning.

| Event | Payload (JSON on stdin, redacted) |
|---|---|
| `daemon_started` | `{ pid, version, profile }` |
| `task_started` | `{ task: { id, title, projectSlug, workflow, priority } }` |
| `task_finished` | `{ task: { id, title, projectSlug, status, resultSummary, errorText, failCount, startedAt, completedAt }, outcome: { kind, reason } }` |
| `task_recovered` | `{ taskIds: [...] }` |
| `approval_needed` | `{ approval: { id, taskId, toolName, summary } }` |
| `approval_resolved` | `{ approvalId, taskId, decision, source }` |
| `cron_fired` | `{ jobId, kind: "prompt" | "monitor" | "script", status, exitCode }` |
| `skill_learned` / `skill_proposed` | `{ taskId, lessons: [{ op, skillId, summary }], rejected: [{ name, reason }] }` / `{ taskId, proposalId, lessons: [{ op, scope, name }] }` (the reflector's Task 16 event names; lesson headers only, never body or patch text; wired where the daemon's reflection hook reports the reflector outcome) |

Environment: `AGY_HUB_EVENT`, `AGY_HUB_HOME`, `AGY_HUB_HOOK` plus `buildSafeAcpEnv()`
(no hub secrets); cwd = hub home; stdin = payload; timeout `hooks.timeoutSec`
(default 30); stdout/stderr tail (2 KB) goes to the daemon log; a non-zero exit is a
log warning. `runHooks(event, payload)` (`src/hooks.ts`) is fire-and-forget and never
throws, never delays the event it observes. `hooks.enabled` (default `true`) switches
it off. README documents the contract with a `#!/bin/sh` example.

Wiring notes (as merged, Task 22): `task_recovered` is the dispatcher's `recovered`
event; `approval_needed` is taken from the hub event stream (hub approvals and the
dispatcher's re-emitted Kanban approvals alike, `taskId` null for chat approvals,
`toolName` = the approval title, `summary` = the preview); `approval_resolved` comes
from `ApprovalBroker.onResolved` on both brokers with `decision` = what the waiting
pipeline got (`allow`/`deny`; a timeout is `deny` with source `timeout`) and
`source` = the responder (`cli`, `telegram`, `ws`), `timeout`, `system` or
`external`; `cron_fired` comes from `CronSchedulerDeps.onJobFired` (`status` = the
tick status, `exitCode` null unless the job is a script job; paused or in-flight
ticks never fire); a `task_finished` outcome of `void` serialises as
`{ kind: "unknown", reason: null }`; `daemon_started` fires once the wiring is
complete, before recovery (the first event of every start), with `version` =
`CLI_VERSION`. `createHookDispatcher(opts)` tracks in-flight runs so daemon
teardown kills them (`abort()`), never awaiting them; `abort()` also drains the
dispatcher, so the events the shutdown itself raises are not delivered.

## 7. Memory and persona

| File | Role | Limit (`memory.*MaxChars`) | Injected into |
|---|---|---|---|
| `~/.agy-hub/soul.md` | persona: who the assistant is, tone, language | 1500 | hub chat |
| `~/.agy-hub/user.md` | the user: role, preferences, standing conventions | 2500 | hub chat, cron prompt jobs |
| `~/.agy-hub/memory.md` | environment facts and conventions that hold in every session | 2500 | hub chat, cron prompt jobs |

`init` writes each file with a short commented template (HTML comments, so an
untouched file contributes nothing). `buildHubSystemPrompt` places persona first, user
profile and hub memory right after the profile lines. A file over its limit is
truncated at injection with a warning in the daemon log and in `doctor`.

CLI: `agy-hub memory show [--file soul|user|memory]`, `memory add "<fact>" [--to user|memory]`
(refuses exact duplicates; fails with the limit when the file would overflow),
`memory remove "<substring>" [--to user|memory]`, `memory path`. Mutations refuse a
worker/judge/reflector/curator role.

Protocol text:
```
When the user states a durable fact or preference about themselves or their environment, or corrects how you should work, save it at once: agy-hub memory add "<short declarative fact>" [--to user]. Replace or remove entries that are no longer true (agy-hub memory remove "<substring>"). Keep the files within their limits (`agy-hub memory show` prints the size).
```
Workflows (procedures) stay in `workflows/*.md`, skills in the skill store; README
gets a "which file does what" table.

## 8. Search

Migration: `messages_fts` (fts5, external content `messages`) and `tasks_fts`
(title, body, result_summary, error_text; external content `tasks`), kept in sync by
triggers (after insert; for tasks after update of the indexed columns) and backfilled
in the migration. `bun:sqlite` ships FTS5 (verified: `sqlite_compileoption_used('ENABLE_FTS5')` = 1,
Cyrillic matches with the default `unicode61` tokenizer). `openDatabase` probes FTS5
and falls back to `LIKE` scans when it is unavailable, so `searchHub` works either way.

`searchHub(db, { query, limit, kinds: ["tasks", "messages"], since? })`
(`src/search.ts`): the query is split on whitespace, quotes are stripped and every
token is wrapped in double quotes (phrase-safe AND search); results are ordered by
`bm25`, each with a `snippet()` excerpt. Read-only callers (the CLI) rely on WAL.

CLI: `agy-hub search "<query>" [--limit 20] [--tasks|--chat] [--since <YYYY-MM-DD>] [--json]`
— one line per hit: date, kind, task id + status + title or message role + source,
excerpt. Chat: `/search <query>` (top 8 lines) and the protocol line
`When the user asks about earlier work or conversations, search first: agy-hub search "<terms>".`

## 9. Hermes skill bridge

`agy-hub skill import --from <path> [--all] [--force] [--dry-run] [--scope profile|project --project <slug>]`
— `--from` defaults to `~/.hermes/skills` (a root with this default requires `--all`).
`<path>` may be one skill directory or a skills root; the importer scans at most two
levels for `SKILL.md` (Hermes keeps `skills/<category>/<name>/SKILL.md`). For each
skill: target name = frontmatter `name` (fallback: directory name); copy `SKILL.md`
and the supporting files (`references/`, `scripts/`, `templates/`, `assets/`; no
dotfiles, no `node_modules`, no symlinks) through the apply pipeline of the skills
spec (§8: redaction, size caps, validation — frontmatter is copied as is), skip an
existing name unless `--force` (then backup + ledger), and report one line per skill:
`imported | skipped (exists | invalid: <code> | no SKILL.md)`. Ledger action
`import`, actor `user`. A dry run prints the report and writes nothing.

`agy-hub skill export <name> --to-dir <path> [--force]` copies a hub skill into a
directory (for example `~/.hermes/skills/<category>/<name>`); it never overwrites
without `--force` and never runs git. Both commands are mutating (role refusal).

README: "Using Hermes skills in agy-hub" — what transfers unchanged (procedures,
CLI recipes) and what needs adaptation (skills that call Hermes-only tools such as
`skill_manage`, `memory`, `kanban_*`).

## 10. Config additions

```jsonc
{
  "telegram": { "maxAttachmentBytes": 20000000, "maxInboundBytes": 20000000, "longMessages": "chunk" },
  "runtime":  { "scriptTimeoutSec": 300 },
  "hooks":    { "enabled": true, "timeoutSec": 30 },
  "memory":   { "soulMaxChars": 1500, "userMaxChars": 2500, "memoryMaxChars": 2500 },
  "cronJobs": [ { "id": "…", "scriptCommand": "…", "deliver": "always", "paused": false } ]
}
```
All keys have defaults; existing configs load unchanged.

## 11. Verified hook points (as of `main` `a3dc01e`)

- `src/acp/runner.ts` L351 `sendPrompt(sessionId, prompt: string, …)`, L710
  `prompt: [{ type: "text", text }]`; `StartSessionResult.agentCapabilities`
  (`acp.AgentCapabilities.promptCapabilities`); SDK exports `ImageContent`
  (`type: "image"`, `data`, `mimeType`).
- `src/hub/orchestrator.ts`: `HubEvent` union (L32), `HubDeps` (L57), `runTurn`
  (L359), `finishTurn` (L412), `handleUserMessage`, `CHAT_COMMANDS` (L544),
  `postSystemMessage`.
- `src/channels/telegram.ts`: `handleMessageContext` (L562; non-text → "Only text
  messages are supported."), `sendNotice` (L330), `deliverChunkedText` (L465).
- `src/channels/ws-server.ts`: Bearer auth, `/health`, `/ws`, `/api/messages`,
  `/api/approvals/:id` (L208–250).
- `src/cron/scheduler.ts`: `CronChatSink.postSystemMessage` (L82), `readCronState`
  (L283), `cron_state` columns `last_run_at, last_output, last_status, last_error,
  next_run_at`; `agy-hub cron` only has `list` and `run` (`src/cli.ts` L1133).
- `src/db.ts`: ordered migrations via `PRAGMA user_version`; `messages(id, task_id,
  role, source, content, created_at)`.
- `src/cli.ts` `projectAdd` (L836) writes `config.json` directly.

## 12. Testing

Offline only. New files: `test/media.test.ts`, `test/telegram-media.test.ts`,
`test/cron-script.test.ts`, `test/cron-cli.test.ts`, `test/hooks.test.ts`,
`test/memory.test.ts`, `test/search.test.ts`, `test/skill-bridge.test.ts`; extensions
of `test/orchestrator.test.ts`, `test/acp-runner.test.ts` (+ mock ACP server accepting
image blocks), `test/cli-chat.test.ts`, `test/ws-server.test.ts` (if present; else in
`orchestrator.test.ts`), `test/db.test.ts` (migration from the previous schema),
`test/daemon.test.ts`, `test/doctor.test.ts`, `test/cli.test.ts` (README ↔ help),
`test/config.test.ts`.

## 13. Failure modes

- Bot API rejects a file (too large, wrong type) → one notice per file, text is still delivered.
- Inbound download fails or exceeds the limit → the message is still delivered with a
  `⚠️` line instead of the attachment.
- Agent does not advertise image prompts → attachment path in the text only.
- Script job hangs → `scriptTimeoutSec`, process-group kill, `last_status: error`.
- Hook missing, slow or failing → logged, never blocks; a hook of another user is skipped.
- `config.json` edited by hand while `mutateConfig` runs → atomic rename, last writer
  wins; `POST /api/cron/reload` re-reads whatever is on disk.
- FTS5 unavailable → `LIKE` fallback; corrupt FTS index → `INSERT INTO …(…) VALUES('rebuild')` on open.
- Imported skill invalid (name mismatch, oversized) → skipped with the reason.
