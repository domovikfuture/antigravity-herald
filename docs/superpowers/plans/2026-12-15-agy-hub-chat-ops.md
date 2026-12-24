# `agy-hub` Chat & Ops Implementation Plan (Tasks 19–26)

*Renamed 2026-12-21: this project is now `herald` (npm package `antigravity-herald`); "agy-hub" below means herald.*

> **For agentic workers:** one Kanban card = one task, TDD (`test` → `fail` →
> `implement` → `pass` → `commit`), one clean `--no-ff` merge into local `main`, gates
> re-run on `main`, worktree removed. Read the spec sections named in the card before
> writing code.

**Goal:** Seven Hermes-style conveniences for `/Users/Shared/agy-hub`: media in both
directions on Telegram, cron and `/loop` from chat, no-LLM cron delivery and
`agy-hub send`, event hooks, memory + persona, FTS5 search, and a Hermes skill bridge.

**Spec:** `docs/superpowers/specs/2026-12-15-agy-hub-chat-ops-design.md` (§n below).
**Parent plans:** `2026-12-14-agy-hub-mvp.md`, `2026-12-15-agy-hub-skills.md`.

---

## Global Constraints (in addition to `AGENTS.md`)

- Public repo hygiene: no secrets, tokens, private identifiers, employer names or
  personal machine paths in tracked files. Hook examples and cron examples are generic.
- All tests offline under a temp hub home; Telegram tests use grammy with a mock
  transport (see `test/telegram.test.ts`); ACP tests use the mock stdio server.
- `MEDIA:` directives are honoured only for the hub assistant's final text and cron
  **prompt** job output (spec §3.2) — never for script output, `send`, or task notices.
- Every config rewrite goes through `mutateConfig` (tmp + rename); hot reload is limited
  to cron jobs.
- Hooks never run for a file not owned by the user or writable by group/other.
- Existing behaviour stays identical for users who change nothing (default
  `longMessages: "chunk"`, no hooks directory content, empty memory files).
- Gates: `bun test && bun x tsc --noEmit` (also `--noUnusedLocals --noUnusedParameters`);
  no `.skip/.only/.todo`. The tests that pin the help text, the README and the slash
  commands are extended deliberately, in the same commit.

## File Structure (new and touched)

- `src/media.ts` — `parseMediaDirectives`, image extension/mime table, size checks.
- `src/config-store.ts` — `mutateConfig(home, fn)`.
- `src/hooks.ts` — `runHooks(event, payload)` and the event name list.
- `src/search.ts` — `searchHub`, query sanitising, FTS5/LIKE strategies.
- `src/cron/manager.ts` — job validation helpers + `CronControl` for the daemon and CLI.
- `src/skills/bridge.ts` — Hermes layout scan, `importSkills`, `exportSkill`.
- Touched: `src/acp/runner.ts` (prompt blocks), `src/hub/orchestrator.ts` (attachments,
  `files`, `/loop`, `/search`, `CronControl`), `src/hub/prompt.ts` (persona, memory,
  protocol lines), `src/channels/telegram.ts` (inbound media, file delivery, document
  mode), `src/channels/cli-chat.ts` (`📎`, `/attach`), `src/channels/ws-server.ts`
  (`/api/notice`, `/api/cron/reload`), `src/cron/scheduler.ts` (script jobs,
  `updateJobs`, paused), `src/db.ts` (migrations: `attachments_json`, `last_exit_code`,
  FTS tables), `src/config.ts`, `src/daemon.ts`, `src/cli.ts`, `src/doctor.ts`,
  `scripts/verify-live-acp.ts`, `README.md`, `examples/` (hook + cron examples).
- Tests: `test/media.test.ts`, `test/telegram-media.test.ts`, `test/cron-script.test.ts`,
  `test/cron-cli.test.ts`, `test/hooks.test.ts`, `test/memory.test.ts`,
  `test/search.test.ts`, `test/skill-bridge.test.ts`, plus extensions listed in spec §12.

---

### Task 19: Media — `MEDIA:` delivery, Telegram files and photos in and out, image prompts

**Spec:** §3, §10 (`telegram.*`), §11. **Depends on:** Task 18 merged (skills).

**Steps**
1. `test/media.test.ts` (failing) → `src/media.ts`: directive parsing (valid, invalid,
   relative path rejected, trailing comment ignored, `📎` rewriting), image table, size
   checks.
2. `test/acp-runner.test.ts` (failing) → `AgentRunner.sendPrompt(sessionId, prompt:
   string | PromptBlock[])`; image block → base64 `ImageContent`; > 5 MB image → request
   fails with a clear error; mock stdio server echoes the block types it received.
3. `test/db.test.ts` (failing) → migration `messages.attachments_json` (default `[]`)
   and upgrade from the previous `user_version`.
4. `test/orchestrator.test.ts` (failing) → `handleUserMessage(source, content,
   attachments?)`; turn text with the attachment list; image blocks added only when the
   fake runner reports `promptCapabilities.image`; `turn_completed.files` and
   `message.files` for assistant finals; persisted content uses `📎 /abs/path`;
   `postSystemMessage(text, { media })`.
5. `test/telegram-media.test.ts` (failing) → outbound: photo for image extensions,
   document otherwise, skipped-file notice, send order text → files, inside the queue;
   `longMessages: "document"` converts an over-long final into a `.md` document and
   removes the temp file; inbound: photo (largest size) and document are downloaded via
   the mock transport, saved under `inbox/` with `0600`, and submitted with
   attachments + caption; oversized document → message with a `⚠️` line.
6. `src/hub/prompt.ts`: §3.7 protocol line (also in the cron appendix).
   `src/channels/cli-chat.ts`: `📎` lines; `/attach <path>`.
   `scripts/verify-live-acp.ts`: image-block check.
7. README: "Files and photos". Gates, commit
   (`feat: deliver files with MEDIA: directives, accept Telegram photos and documents, image prompts`).

**Acceptance:** a reply ending in `MEDIA:/path/to/shot.png` arrives in Telegram as a
photo followed by the text; a photo sent to the bot reaches the assistant as a saved
file (and as an image block when the agent supports it); script output and task notices
never send files.

---

### Task 20: Script-only cron jobs and `agy-hub send`

**Spec:** §4, §10 (`runtime.scriptTimeoutSec`, `cronJobs[].scriptCommand|deliver|paused`).

**Steps**
1. `test/config.test.ts` (failing) → schema additions and validation rules (`scriptCommand`
   alone, or `monitorCommand` optionally with `prompt`, or `prompt` alone — `scriptCommand`
   cannot be combined with the other two; `deliver` only with `scriptCommand`).
2. `test/db.test.ts` (failing) → migration `cron_state.last_exit_code`.
3. `test/cron-script.test.ts` (failing) → scheduler: script job spawns `/bin/sh -c`,
   sanitized env, cwd = hub home, output tail 20 KB redacted, `last_status` / exit code
   stored, delivery per mode (`always`, `on-change`, `non-empty`, `failure`), timeout →
   process-group kill + `error`, paused job skipped, no runner ever created for a script
   job (spy on `runnerFactory`), `tickJob` result shape for script jobs.
4. `test/orchestrator.test.ts` / ws tests (failing) → `POST /api/notice` (bearer,
   `{ text }` → `postSystemMessage(text, { media: false })`, returns `{ ok, messageId }`;
   invalid body → 400).
5. `test/cli.test.ts` (failing) → `agy-hub send "<text>" [--ask] [--json]`: default →
   `/api/notice`, `--ask` → `/api/messages`, daemon down → exit 1 with the hint.
6. README: "Cron jobs without a model", `send`. Gates, commit
   (`feat: script-only cron jobs with chat delivery and agy-hub send`).

**Acceptance:** a script job posts its output on schedule without any ACP session;
`agy-hub send "deploy done"` from any shell lands in Telegram while the daemon runs.

---

### Task 21: Cron from chat — `cron add|remove|pause|resume`, hot reload, `/loop`

**Spec:** §5.

**Steps**
1. `src/config-store.ts` + tests: `mutateConfig(home, fn)` rewrites `config.json`
   atomically, validates with `loadConfig` before rename, refuses to write an invalid
   config.
2. `src/cron/manager.ts`: job input validation (id pattern, uniqueness, interval
   grammar `N[s|m|h|d]`, the §4.1 body-kind rule — `prompt` alone, `monitorCommand`
   optionally with `prompt`, `scriptCommand` alone) shared by the CLI and `CronControl`.
3. `test/cron-cli.test.ts` (failing) → `agy-hub cron add|remove|pause|resume`; `list`
   shows `paused` and the job kind; reload call attempted (mock fetch), note printed
   when the daemon is down.
4. `test/cron.test.ts` (failing) → `scheduler.updateJobs(jobs)` keeps `cron_state`,
   registers new jobs, drops removed ones; ws test → `POST /api/cron/reload` re-reads
   the config and calls `updateJobs`.
5. `test/orchestrator.test.ts` (failing) → `/loop <interval> <text…>`, `/loop stop <id>`,
   `/loop list`, bare usage; `HubDeps.cron?: CronControl`; `CHAT_COMMANDS` gains `loop`.
6. `src/hub/prompt.ts`: §5.4 protocol lines + profile timezone.
   `src/cli.ts`: help rows. README: "Cron from chat", `/loop`. Gates, commit
   (`feat: manage cron jobs from chat and the CLI with hot reload; add /loop`).

**Acceptance:** "каждое утро в 9:00 …" in Telegram becomes a cron job that runs without
a daemon restart; `/loop 10m <text>` starts a recurring prompt and `/loop stop` ends it.

---

### Task 22: Event hooks

**Spec:** §6, §10 (`hooks.*`).

**Steps**
1. `test/config.test.ts` (failing) → `hooks` schema; `ensureUserDirs` creates `hooks/`
   (0700).
2. `test/hooks.test.ts` (failing) → `src/hooks.ts`: event name list; file selection
   (`<event>` or `<event>.<ext>`); ownership/permission check; payload JSON on stdin;
   env (`AGY_HUB_EVENT`, `AGY_HUB_HOME`, `AGY_HUB_HOOK`, sanitized base env without
   hub secrets); timeout kill; stderr tail to the log; non-zero exit logged; missing
   directory is a no-op; `enabled: false` is a no-op; `runHooks` never throws.
3. `test/daemon.test.ts` (failing) → wiring: `daemon_started`, `task_started`,
   `task_finished`, `task_recovered`, `approval_needed`, `approval_resolved`,
   `cron_fired`; `test/cron.test.ts` for `cron_fired`; the skills hook events are wired
   at the place where the reflector emits `skill_learned` / `skill_proposed` (follow
   the merged Task 16 code; if the event names differ, use the merged names and say so).
4. `src/doctor.ts`: warn for a non-executable, foreign-owned or group/world-writable
   hook file. README: "Event hooks" with a `#!/bin/sh` example;
   `examples/hooks/task_finished.sh` (generic). Gates, commit
   (`feat: lifecycle event hooks with JSON payloads`).

**Acceptance:** an executable `~/.agy-hub/hooks/task_finished` receives the redacted
payload on stdin when a task settles; a broken hook changes nothing except the log.

---

### Task 23: Memory and persona — `soul.md`, `user.md`, `memory.md`

**Spec:** §7, §10 (`memory.*`).

**Steps**
1. `test/config.test.ts` (failing) → `memory` schema.
2. `test/memory.test.ts` (failing) → `src/memory.ts` (or functions in `prompt.ts`):
   commented-only files contribute nothing; injection order persona → profile → user →
   memory; per-file truncation with a warning; `init` writes the three templates
   (`cli.test.ts`).
3. `test/cli.test.ts` (failing) → `agy-hub memory show|add|remove|path`: duplicate
   refused, limit enforced (exit 1 with the limit), `--to` switch, role refusal for
   mutations.
4. `src/hub/prompt.ts`: §7 protocol line; cron prompt appendix gets `user.md` +
   `memory.md`. README: "Memory and persona" + the "which file does what" table. Gates,
   commit (`feat: persona, user and memory files for the hub assistant; memory CLI`).

**Acceptance:** a fact added with `agy-hub memory add` is visible to the next hub
session; an untouched template changes nothing in the prompt.

---

### Task 24: Search over tasks and chat history

**Spec:** §8.

**Steps**
1. `test/db.test.ts` (failing) → migrations: `messages_fts`, `tasks_fts` (external
   content), triggers, backfill; upgrade from the previous `user_version`; rebuild on
   open when the index is stale.
2. `test/search.test.ts` (failing) → `src/search.ts`: query sanitising (quotes
   stripped, phrase-safe AND), `bm25` ordering, snippets, `kinds` filter, `since`,
   `limit`, Cyrillic query, empty query → error, LIKE fallback selected when FTS5 is
   unavailable (injectable probe).
3. `test/cli.test.ts` (failing) → `agy-hub search` with `--limit`, `--tasks`, `--chat`,
   `--since`, `--json`.
4. `test/orchestrator.test.ts` (failing) → `/search <query>` (top 8 lines, one-line
   usage when empty); `HubDeps.search?: (query) => …`; `CHAT_COMMANDS` gains `search`.
   `src/hub/prompt.ts`: §8 protocol line. README: "Search". Gates, commit
   (`feat: full-text search over tasks and chat history (agy-hub search, /search)`).

**Acceptance:** `agy-hub search "geo-block"` lists the tasks and messages that mention
it, newest relevance first, with Cyrillic queries working too.

---

### Task 25: Hermes skill bridge — `skill import`, `skill export --to-dir`

**Spec:** §9. **Depends on:** the skills chain (store + apply pipeline, Tasks 13–15).

**Steps**
1. `test/skill-bridge.test.ts` (failing) → `src/skills/bridge.ts`: Hermes layout scan
   (depth ≤ 2, category dirs, flat dirs, single skill dir); target name from
   frontmatter with directory fallback; copy rules (supporting dirs, no dotfiles,
   `node_modules`, symlinks); validation through the store (invalid → skipped with the
   code); `--force` (backup + ledger), `--dry-run`, `--scope`/`--project`; default
   `--from ~/.hermes/skills` requires `--all`; report lines; ledger `import`.
2. `test/skills-cli.test.ts` (extend, failing) → CLI parsing, report output, exit code
   1 when nothing was imported, role refusal.
3. `skill export --to-dir <path> [--force]` (generalises `--to-repo`, which stays
   supported): copy without overwrite, ledger `export`.
4. README: "Using Hermes skills in agy-hub". Gates, commit
   (`feat: import skills from a Hermes skills directory and export hub skills back`).

**Acceptance:** `agy-hub skill import --all --dry-run` against a fixture that mimics
`~/.hermes/skills/<category>/<name>/` lists every importable skill with the reasons for
the skipped ones and writes nothing; the real import validates and ledgers each copy.

---

### Task 26: Final review of Tasks 19–25, isolated live smoke, docs sync, report

**Steps**
1. Audit Tasks 19–25 against spec §3–§9 (time-boxed to ~12 minutes): every rule
   implemented, `MEDIA:` never honoured outside the two allowed sources (tests exist),
   hooks security check, config hot reload limited to cron, FTS migration upgrade path,
   README ↔ help ↔ config in sync. Fix findings with tests; list what is not fixed.
2. Live smoke in an isolated home (`AGY_HUB_HOME=<tmp>`, daemon started on a free port
   with a throwaway config and **no** Telegram token): `agy-hub send`, a `scriptCommand`
   cron job run via `cron run`, a `task_finished` hook, `memory add`, `search`, and
   `skill import --all --dry-run` against the real `~/.hermes/skills` (dry run only).
   Telegram delivery and image prompts need the live bot / model API — record whether
   they ran or were skipped; never fake a result. Remove the temp home.
3. Merge, gates on `main`, worktree removed, concise **Russian** summary: what was
   built, total tests, smoke output, judge caveat, open findings, and the first
   commands to try.

**Acceptance:** every §3–§9 rule is verified in code or listed as an open finding;
gates green on `main`; no temp home left; the real `~/.agy-hub` untouched.
