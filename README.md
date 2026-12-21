# agy-hub

[![License: MIT](https://img.shields.io/badge/License-MIT-yellow.svg)](LICENSE)
![Runtime](https://img.shields.io/badge/runtime-Bun%20%3E%3D%201.4-14133A)

**agy-hub** turns the [Antigravity CLI](https://antigravity.google) (`agy`) into a 24/7 asynchronous coding assistant and orchestrator that runs as a single daemon on your machine.

One `agy-hub daemon` process per OS user gives you:

- **One unified conversation** — the terminal (`agy-hub chat`) and a Telegram DM are two synchronized views of the same chat session with your agent.
- **A SQLite Kanban queue with `git worktree` isolation** — queue a task from chat (`agy-hub task create ...`), the daemon checks out an isolated worktree, runs the worker agent, and reports back in chat.
- **Deterministic ACP permission guardrails** — safe reads are auto-allowed, dangerous patterns are denied, and anything in between pauses for an `Approve once` / `Deny` click in Telegram or the terminal. `--dangerously-skip-permissions` is never used.
- **Two execution modes** — `gated` (worker → read-only judge → deterministic finalizer such as "push + open PR") or `single-pass` (the worker codes, verifies, self-reviews and completes the git handoff in one session, saving quota).
- **Zero-cost diff-gated cron monitoring** — a cron job runs a shell command on a schedule and only spins up an agent session when the command's output changes.

```
             ┌────────────── agy-hub daemon (one per OS user) ──────────────┐
 Telegram ──▶│  Telegram bot ─┐                                              │
             │                ├─▶ HubOrchestrator ─▶ agy acp --stdio (chat)  │
 Terminal ──▶│  WS/HTTP 127.0.0.1                                            │
 (agy-hub    │                ─▶ KanbanDispatcher ─▶ worktree ─▶ agy acp    │
  chat)      │                ─▶ CronScheduler ─▶ diff gate ─▶ agy acp      │
 CLI ───────▶│  SQLite (WAL)  config.json · .env · daemon.token             │
 (agy-hub    └──────────────────────────────────────────────────────────────┘
  task ...)                   ~/.agy-hub/
```

The agent talks to the daemon through `agy acp --stdio` ([Agent Client Protocol](https://agentclientprotocol.com), `@agentclientprotocol/sdk`). Everything private — tokens, repository paths, company workflows, tracker hooks — lives in `~/.agy-hub/`, never in this repository.

## Contents

- [Prerequisites](#prerequisites)
- [Install](#install)
- [Quick start](#quick-start)
- [How it works](#how-it-works)
- [CLI reference](#cli-reference)
- [Running as a service (launchd)](#running-as-a-service-launchd)
- [Multiple profiles on one Mac](#multiple-profiles-on-one-mac)
- [Configuration reference](#configuration-reference)
- [Execution modes: `gated` vs `single-pass`](#execution-modes-gated-vs-single-pass)
- [Custom workflows and `finalizerCommand`](#custom-workflows-and-finalizercommand)
- [Skills](#skills)
- [Cron jobs](#cron-jobs)
- [Files and photos](#files-and-photos)
- [Event hooks](#event-hooks)
- [Memory and persona](#memory-and-persona)
- [Search](#search)
- [Security notes](#security-notes)
- [Development](#development)
- [Publishing a release](#publishing-a-release)
- [License](#license)

## Prerequisites

| Requirement | Why |
| --- | --- |
| [Bun](https://bun.sh) `>= 1.4` | runtime, `bun:sqlite`, tests |
| **Node `>= 24`** | `agy` and its ACP server refuse to start on older Node; agy-hub picks the newest Node 24+ installed under `~/.nvm/versions/node` (else the newest `node` on `PATH`) and prepends it to `PATH` for every `agy` process and for the launchd service |
| `agy` CLI installed and signed in (`agy login`) | the agent runtime (`agy acp --stdio`) and `agy usage` |
| A Telegram bot token (optional) | Telegram DM channel; without a token the daemon still serves the terminal chat and the Kanban queue |
| macOS | `launchd` service management; the daemon itself is plain Bun and runs anywhere Bun does |

Check the Node version that `agy` will see:

```bash
bun -e 'import("./src/acp/env.ts").then(m => console.log(m.resolveNode24BinDir() ?? "Node >= 24 not found"))'
```

## Install

From source (no npm package yet):

```bash
git clone https://github.com/domovikfuture/agy-hub.git
cd agy-hub
bun install
bun link                      # exposes the `agy-hub` binary on your PATH
agy-hub --version             # prints {"name":"agy-hub","version":"0.1.2"} (version from package.json)
```

Alternatively run it without linking: `bun run src/cli.ts <command>`.

## Quick start

```bash
# 1. Interactive wizard: profile name, execution mode, WS port, Telegram user id, repositories,
#    optional example config template (personal-direct | work-pr-gated)
agy-hub init

# 2. Put the Telegram bot token into the private env file (already created with mode 0600)
echo 'TELEGRAM_BOT_TOKEN=123456:ABC...' >> ~/.agy-hub/.env

# 3. Install and start the background service (macOS launchd), then check everything at once
agy-hub service install
agy-hub service status
agy-hub doctor                 # Bun, Node 24, agy acp handshake, config, .env perms, Telegram, hub.db, launchd

# 4. Talk to it
agy-hub chat

# 5. Queue a coding task from the terminal (or just ask in chat)
agy-hub task create --project backend --title "Add /health endpoint" --body "GET /health returns 200 {status: ok}"
agy-hub task list

# 6. Inspect and steer: daemon logs, one task's timeline, retry or cancel it
agy-hub logs --lines 200
agy-hub logs --task <id>
agy-hub task retry <id>
agy-hub task cancel <id>
```

Everything non-interactive (for scripts and dotfiles):

```bash
agy-hub init --non-interactive --profile work --mode gated --ws-port 47310 \
  --telegram-user 123456789 --project backend=/Users/me/src/backend
# or start from a shipped example config (examples/work-pr-gated.config.json):
agy-hub init --non-interactive --force --template work-pr-gated --project backend=/Users/me/src/backend
```

## How it works

```
~/.agy-hub/
├── config.json      profile, models, runtime limits, execution mode, guardrails, projects, cronJobs
├── .env             TELEGRAM_BOT_TOKEN=...          (0600, never committed)
├── daemon.token     bearer token for the local WS/HTTP server (0600, generated by init)
├── hub.db           SQLite (WAL): tasks, events, messages, approvals, cron state
├── workflows/       your private workflow *.md files (agent instructions per project)
├── scripts/         monitor / script / finalizer scripts referenced by config.json
├── skills/          learned skills (SKILL.md + telemetry; seeded with examples on init)
├── inbox/           files received from Telegram (0700; files saved 0600)
├── hooks/           lifecycle event executables (0700; see "Event hooks")
├── soul.md          the hub assistant's persona: tone, language (injected first into every hub chat)
├── user.md          the user: role, preferences, standing conventions (hub chat + cron prompt jobs)
├── memory.md        environment facts that hold in every session (hub chat + cron prompt jobs)
├── projects/<slug>/  project skills and memory.md: what is true about that repository in every task (workers + judges of the project)
├── tmp/             scratch space (e.g. longMessages "document" deliveries)
└── logs/            daemon.log, daemon.err.log (when run under launchd)
```

Startup order of `agy-hub daemon`: load config → open SQLite → recover interrupted tasks (`in_progress` / `waiting_approval` → `ready`, with a chat notice) → start the dispatcher → start the loopback HTTP/WS server (`127.0.0.1:<wsPort>`, bearer auth) → start the Telegram long-polling bot (if a token is set) → start the cron scheduler. `SIGINT`/`SIGTERM` trigger a bounded, ordered shutdown.

Task lifecycle: `todo` (waiting on `dependsOn`) → `ready` → `in_progress` → `done` | `failed`, with side states `blocked` (the worker asked a question via `agy-hub task block`), `waiting_approval` (a permission prompt is pending in chat) and `cancelled` (`agy-hub task cancel` from any non-terminal state; `agy-hub task retry` re-queues `failed`/`cancelled`/`blocked`/`done` tasks as `ready`). Quota exhaustion (`429`) parks the task back in `ready` with a backoff instead of failing it. A poll tick that hits a locked database is logged (`dispatcher poll failed`) and retried on the next tick instead of stopping the dispatcher.

## CLI reference

All state-changing and listing commands print JSON to stdout; errors go to stderr as `error: ...` with a non-zero exit code. Pass `--home <dir>` to any command to target a different hub directory (default: `$AGY_HUB_HOME`, then `~/.agy-hub`).

| Command | Description |
| --- | --- |
| `agy-hub init [--non-interactive] [--force] [--profile <name>] [--mode gated\|single-pass] [--ws-port <n>] [--telegram-user <id>]... [--project <slug>=<path>]... [--template personal-direct\|work-pr-gated\|none]` | Create `~/.agy-hub/` (dirs, 0600 `.env`, random `daemon.token`) and a valid `config.json`. Refuses to overwrite an existing `config.json` unless `--force`. `--template` seeds the config from `examples/<name>.config.json` (your flags win; without `--project` the template's example projects are kept) and copies `examples/workflows/*.md` into `workflows/`. The interactive wizard asks for the template last. Every `init` also seeds the example skills from `examples/skills/` into `skills/` when that directory holds no skill yet, and writes `soul.md`, `user.md` and `memory.md` as commented templates (a file that already exists is never touched; see [Memory and persona](#memory-and-persona)). |
| `agy-hub doctor [--json]` | Health check with actionable fixes: Bun >= 1.4, Node >= 24 resolution, `agy` on PATH, a live `agy acp --stdio` initialize + session/new handshake, `config.json` validation (**fails** on zero projects because the daemon refuses to start without one, warns on missing project paths), `.env`/`daemon.token` mode 0600, the `hooks/` directory (ownership, permissions, event names), the persona and memory files (absent / comments-only / over their `memory.*MaxChars` limits, plus every project facts file: unreadable / over `memory.projectMaxChars`), Telegram `getMe` when a token is set, `hub.db` `PRAGMA quick_check`, and the launchd state (`not-installed` / `stopped` / `running`). Exit 1 only when a check fails; warnings exit 0. Never prints secrets. |
| `agy-hub logs [--task <id>] [--lines <n>] [--json]` | Without `--task`: tail of `logs/daemon.log` and `logs/daemon.err.log` (default 100 lines). With `--task`: the task's event and chat-message timeline from `hub.db`. Every line is secret-redacted. |
| `agy-hub daemon` | Run the daemon in the foreground (what launchd starts). Refuses to start with zero projects (`at least one project is required — run "agy-hub project add ..."`). |
| `agy-hub chat` | Interactive terminal client connected to the running daemon; exits `1` when the daemon cannot be reached. Daemon-side slash commands: `/new`, `/stop`, `/usage`, `/tasks`, `/skills`, `/loop`, `/search`; client-side: `/approve <approval-id>`, `/deny <approval-id>` (aliases `/a`, `/d`), `/attach <path>` and `/exit` (`/quit`, `/q`). |
| `agy-hub task create --project <slug> --title "<t>" [--body "<b>"] [--workflow gated\|single-pass] [--priority <n>] [--depends-on <id,id>]` | Queue a task. The project slug must exist in `config.json`. |
| `agy-hub task list [--status <s>] [--project <slug>]` | List tasks (JSON array). |
| `agy-hub task show <id>` | One task with its event log. |
| `agy-hub task retry <id>` | Move a `failed`, `cancelled`, `blocked` or `done` task back to `ready`, clearing the previous session/error/result; the dispatcher picks it up on its next tick. |
| `agy-hub task cancel <id>` | Move a `todo`/`ready`/`in_progress`/`waiting_approval`/`blocked` task to `cancelled` and cancel its pending approvals. A worker already running it stops at the end of its current turn. |
| `agy-hub task block <id> --question "<q>"` | Mark a task `blocked` with a question; the worker session is released and the question is posted to chat. |
| `agy-hub task unblock <id> --answer "<a>"` | Answer a blocked task; it returns to `ready` and resumes. |
| `agy-hub task approve <approval-id>` / `agy-hub task deny <approval-id>` | Resolve a pending permission prompt from the terminal (routed to the daemon over the local HTTP API; needs a running daemon). `<approval-id>` is the id printed by the `🔐 APPROVAL REQUIRED` prompt in `agy-hub chat` / the Telegram approval message (`ID: …`), never the task id. |
| `agy-hub project add <slug> --path <dir> [--name <n>] [--default-branch <b>] [--workflow-file <f>]` | Register a repository in `config.json` without touching other keys. |
| `agy-hub project list` | List configured projects. |
| `agy-hub cron add --id <id> (--cron "<expr>" [--timezone <tz>] \| --interval <N[s\|m\|h\|d]>) (--prompt "<text>" \| --monitor-command "<cmd>" [--prompt "<text>"] \| --script-command "<cmd>") [--deliver <mode>] [--paused]` | Add a job without editing `config.json` by hand. The id must match `[a-z0-9][a-z0-9._-]*` and be unique; an interval is `30s`, `10m`, `2h` or `1d`. `--monitor-command` may carry a `--prompt` (the agent instruction for the changed-output turn); `--script-command` stands alone. The file is rewritten atomically (validated **before** the rename, so a rejected job leaves it untouched), the job is printed as JSON, then the running daemon is asked to hot-reload its cron jobs — a job added while the daemon runs is scheduled without a restart. Every failure of that reload is a note, never an error: `note: daemon not running — the change applies on its next start`. |
| `agy-hub cron remove <id>` \| `agy-hub cron pause <id>` \| `agy-hub cron resume <id>` | Remove a job or toggle its `paused` flag — same atomic rewrite and best-effort reload. `pause` keeps the job (and its `cron_state` history) listed but unscheduled; `resume` schedules it again and persists its next run. |
| `agy-hub cron list` | Job definitions with their `kind` (`prompt` \| `monitor` \| `script`), `paused` flag, last run, status and next run. |
| `agy-hub cron run <id>` | Trigger one cron job immediately (same code path as the scheduler). A `paused` job answers `skipped`. |
| `agy-hub memory show [--file soul\|user\|memory] [--project <slug>]` | Print `soul.md` (persona), `user.md` and `memory.md` — each with a header line `<file>  <chars>/<limit> chars (memory.<key>)` and its state (`comments only`, `over the limit`), then the file text; `--file` prints one file. Comments (`<!-- … -->`) never count. One line per **existing** project facts file (`projects/<slug>/memory.md  <chars>/<limit> chars (memory.projectMaxChars)`) follows; `--project <slug>` prints that project's file alone. |
| `agy-hub memory add "<fact>" [--to user\|memory] [--project <slug>]` | Append `- <fact>` as a new entry to `user.md` or `memory.md` (default: `memory.md`), or with `--project <slug>` to `~/.agy-hub/projects/<slug>/memory.md` — the project's facts file, created from a commented template (0600, directories made) by the first fact; rewritten atomically. Refuses an empty fact, an exact duplicate (`error: already saved: …`) and an entry that would push the file over its limit — `memory.*MaxChars`, `memory.projectMaxChars` for a project file — (`error: adding it would make … exceed its limit (…)`, exit 1, file untouched); a file that cannot be read is refused too (`error: cannot read …`), never replaced. Prints `saved to <file> (<chars>/<limit> chars)`. `--file` picks a file for `show` and `path` only: on the write verbs — `add`, `patch` and `remove` — it is a usage error (`error: --file cannot be combined with <verb>`, exit 1, nothing written); the file is picked with `--to`. Refused under `AGY_HUB_ROLE=worker\|judge\|reflector\|curator`. |
| `agy-hub memory patch "<old>" --with "<new>" [--to user\|memory] [--project <slug>]` | Correct one entry of `user.md` or `memory.md` (default: `memory.md`, or the project's facts file with `--project`) in place: the one entry line whose visible text contains `<old>` is rewritten as `- <new>` (a closed inline comment on that line is dropped, one that continues on the next lines stays; comment blocks, blank lines and every other entry stay), atomically. Exit 1 with the file untouched when no entry contains `<old>` (`error: no entry containing "<old>" in <file>`), when two or more do (`error: ambiguous: <n> entries contain "<old>" — name a longer span`), when `<new>` is already an entry (`error: already saved: <new>`), when the result would exceed the file's limit (`error: patching it would make … exceed its limit (…)`) or when `--with` is missing. Prints `patched <file>: "<old>" → "<new>" (<chars>/<limit> chars)`. Refused under a hub role like `add`, and `--file` is a usage error here as on every write verb. |
| `agy-hub memory remove "<substring>" [--to user\|memory] [--project <slug>]` | Remove every entry line containing the substring from `user.md`, `memory.md` or the project's facts file (comments and blank lines stay); exit 1 when nothing matches. Prints `removed <n> entries from <file> (…)`. Refused under a hub role like `add`, and `--file` is a usage error here as on every write verb. |
| `agy-hub memory consolidate [--to user\|memory] [--project <slug>] [--dry-run]` | Make room in a full fact file — `user.md` or `memory.md` (default: `memory.md`), or a project's facts file with `--project`. One read-only **agy** session (`models.curator` under `AGY_HUB_ROLE=curator`, cwd = the hub home, no tools, bounded by `memory.consolidateTimeoutSec`) proposes a shorter entry list (overlapping entries merged, verbose ones reworded, nothing still true dropped); the CLI validates the proposal with deterministic rules — the `<<<MEMORY … MEMORY>>>` markers, one `- ` entry per line, at least one entry, within the limit, different from the current text, no more entries than before, no repeated entry, no secret — and only then backs the file up, writes the `memory_consolidate` ledger entry and rewrites the file atomically. Prints `consolidated <file>: <before> → <after> chars (<limit>), entries <n1> → <n2>, backup <ledger-id>`; `--dry-run` prints `would consolidate <file>: …` and writes nothing. Exit 1 with the file untouched on every refusal (`nothing to consolidate`, `consolidate: session failed: …`, `consolidate: <step> failed: …`, or the broken rule); `--to soul` is refused (`consolidate works on entry files`), `--to` cannot be combined with `--project`, and `--file` is a usage error too (`--file cannot be combined with consolidate` — the file is picked with `--to`, never silently ignored). Undo with `agy-hub skill rollback memory/<kind> --entry <ledger-id>`. Refused under a hub role like `add`. |
| `agy-hub memory path [--file soul\|user\|memory] [--project <slug>]` | Print the three file paths (`<kind>: <path>` per line), just the path of the `--file` one, or of the project's facts file with `--project <slug>` (handy in shell: `$EDITOR "$(agy-hub memory path --file soul)"`). |
| `agy-hub search "<query>" [--limit 20] [--tasks\|--chat] [--since <YYYY-MM-DD>] [--json]` | Full-text search over tasks (title, body, result summary, error) and chat history, best match first (FTS5 `bm25`). One line per hit — `<date>  task  <id>  <status>  <title>  ·  <excerpt>` or `<date>  chat  <role> <source> [<task id>]  ·  <excerpt>`; `No hits for "<query>".` when nothing matches. Every word of the query must appear; `--tasks` / `--chat` narrow the kinds, `--since` keeps hits from that date on, `--json` prints `{ query, hits }`. Exit 1 for a query without words (`error: search: empty query`) or a hub home without `hub.db`. See [Search](#search). |
| `agy-hub send "<text>" [--ask] [--json]` | Post a notice to the running daemon's chat **without a model turn**: the text lands as a system message in `agy-hub chat` and in Telegram (when the bot is configured) — e.g. `agy-hub send "deploy done"` from a deploy script. `--ask` posts the text as a user turn instead (`POST /api/messages`, the agent answers). Prints `sent: message <id>` (`(queued <n>)` with `--ask`); exit `1` with `error: daemon is not running (try: agy-hub service start)` when the daemon is down. `MEDIA:` lines are never honoured. |
| `agy-hub skill list [--scope profile\|project\|repo] [--project <slug>] [--json]` | List every skill the hub has learned (including shadowed and disabled ones) as `scope  name  description`; `--json` returns full records plus loading problems. `--project` (or `$AGY_HUB_PROJECT`) selects the project tier. |
| `agy-hub skill show <name> [--project <slug>]` | Print a skill's full `SKILL.md` plus its supporting files with absolute paths; records a `view` telemetry event. Resolution: `--project` > `$AGY_HUB_PROJECT` > repo tier from the current directory > profile. |
| `agy-hub skill validate [--project <slug>] [--json]` | Validate every skill (frontmatter, name, description, size, ambiguity) and the usage telemetry; prints `code — dir — fix` per problem and exits `1` when anything is broken. |
| `agy-hub skill log [--lines <n>]` | Tail the skill ledger — every learned change with actor, action and backup reference (default 100 lines, oldest first). |
| `agy-hub skill create --name <n> --description "<Use when …>" (--file <path> \| --stdin) [--scope profile\|project --project <slug>]` | Create a skill from a Markdown body in the profile tier (or a project tier with `--scope project --project`); prints `created <scope>/<name> (ledger <id>)`. Refused under `AGY_HUB_ROLE=worker\|judge\|reflector\|curator`. |
| `agy-hub skill patch <name> (--file <path> \| --stdin) [--mode append\|replace-section --heading "<h>"] [--scope profile\|project --project <slug>]` | Append text to an existing skill or replace one heading section; the previous state is snapshotted to `.backups/` first. |
| `agy-hub skill enable\|disable <name> [--scope profile\|project --project <slug>]` | Toggle the skill in `skills.disabled` in `config.json` (repo skills cannot be disabled here). |
| `agy-hub skill move <name> --to profile \| --to project:<slug>` | Move a hub skill between the profile tier and a project tier (byte-identical copy with its supporting files, source removed, ledger `move`). |
| `agy-hub skill export <name> --to-repo <slug> \| --to-dir <path> [--force]` | Copy a hub skill into `<project>/.agents/skills/<name>/` or into `<path>/<name>/` (a `--to-dir` whose last component already is the skill name is used as is, handy for `~/.hermes/skills/<category>/<name>`). Never overwrites without `--force`; a forced overwrite snapshots the previous copy into `~/.agy-hub/skills/.backups/` first. Never runs git; `--to-repo` is refused when `projects[].skillsRepo` is `off`. |
| `agy-hub skill import --from <path> [--all] [--force] [--dry-run] [--scope profile\|project --project <slug>] [--shorten-description]` | Copy skills from a Hermes skills directory — one skill dir, a flat skills root or `skills/<category>/<name>/` (two levels at most) — into the profile tier (or a project tier). `--from` defaults to `~/.hermes/skills`, and that path needs `--all`. Every copy goes through the skill pipeline (redaction, `skills.forbiddenPatterns`, the loader's validation; the frontmatter is kept as is). One line per skill — `imported` or `skipped (exists \| invalid: <code> \| no SKILL.md)` — then `<n> imported, <m> skipped`; `--dry-run` prints `would import` lines and writes nothing; a real run that imports nothing exits `1`. See [Using Hermes skills in agy-hub](#using-hermes-skills-in-agy-hub). |
| `agy-hub skill proposals list [--json] \| apply <id> \| drop <id>` | Lessons stored in propose mode: list them, apply one as the user, or drop it. |
| `agy-hub skill rollback <name> [--entry <ledger-id>] [--scope profile\|project --project <slug>]` | Restore the newest snapshot of a skill (or the one named by a ledger entry); the current state is snapshotted first, so a rollback can itself be rolled back. For a memory fact file `<name>` is `memory/<kind>` (`memory/user`, `memory/memory`, `memory/project/<slug>`): the same command undoes a `memory consolidate`, restoring the previous text byte-for-byte. |
| `agy-hub curator status` | Curator report: enabled / paused, last and next sweep, the stale skills (`<id> <n>d inactive [pinned] [user-created] [to archive]`) and the archived ones. |
| `agy-hub curator usage` | Telemetry per skill: views, patches, state, last activity, `pinned` / `agent` / `user` / `absorbed into <id>`. |
| `agy-hub curator run [--no-consolidate]` | Run a sweep now (same lock as the daemon's sweep): archives agent-created, unpinned skills idle for more than `archiveAfterDays`, then one consolidation session unless `--no-consolidate`; exit 1 when a skill could not be archived. |
| `agy-hub curator pause` \| `agy-hub curator resume` | Stop / restart the automatic sweeps (`~/.agy-hub/skills/.curator.json`); `run` keeps working while paused. |
| `agy-hub curator pin <name>` \| `agy-hub curator unpin <name>` | Exempt a skill from every curator transition (archive, absorption) / lift the exemption; ledger `pin` / `unpin`. |
| `agy-hub curator archive <name>` \| `agy-hub curator restore <name> [--project <slug>]` | Archive a hub skill by hand (backup first; a pinned skill is refused) or move an archived one back. |
| `agy-hub curator prune` | Delete `.backups` entries older than 30 days — the only deletion anywhere. |
| `agy-hub usage` | Run `agy usage` and print the (redacted) quota report. |
| `agy-hub service install\|uninstall\|start\|stop\|restart\|status` | Manage the launchd agent for this profile (see below). |

Every `memory` verb takes `--project <slug>` to work on that project's facts file instead of the global ones (see [Project facts](#memory-and-persona)): the slug must be configured (`config.json` → `projects[].slug`), otherwise `error: unknown project "<slug>" (configured: a, b)`, exit 1. `--project` stands alone — with `--file` or `--to` it is a usage error — and the role guard covers it: workers, judges, the reflector and the curator never write facts.

## Running as a service (launchd)

```bash
agy-hub service install     # writes ~/Library/LaunchAgents/com.agyhub.<profile>.plist and bootstraps it
agy-hub service status      # { "state": "running", "installed": true, "loaded": true, "running": true, "pid": 1234 }
agy-hub service stop        # launchctl bootout: the daemon stops and stays installed ("state": "stopped")
agy-hub service start       # kickstart when loaded, bootstrap again after a stop
agy-hub service restart     # kickstart -k when loaded, bootstrap when stopped
agy-hub service uninstall   # boots out and removes the plist
```

`state` is one of `not-installed` (no plist), `stopped` (plist on disk, not loaded in launchd), `running` (loaded with a live pid) or `loaded-not-running` (loaded but the process exited; check `agy-hub logs`). `agy-hub doctor` reports the same distinction.

The generated plist:

- Label `com.agyhub.<profile>` (unsafe characters are replaced by `-`).
- `ProgramArguments`: `<bun> run <repo>/src/cli.ts daemon --home <hub home>` — the absolute path of the checkout you ran `install` from; re-run `install` after moving the checkout.
- `EnvironmentVariables`: `AGY_HUB_HOME` and a `PATH` that starts with the resolved Node `>= 24` bin directory, so `agy acp --stdio` starts correctly without a login shell.
- `KeepAlive` and `RunAtLoad` are `true`: the daemon starts at login and is restarted after a crash.
- `StandardOutPath` / `StandardErrorPath`: `~/.agy-hub/logs/daemon.log` and `daemon.err.log` (read them with `agy-hub logs`).
- The plist contains no tokens. Secrets stay in `~/.agy-hub/.env` and `daemon.token`.

Run the daemon in the foreground instead when debugging: `agy-hub daemon`. After any change to the installation, `agy-hub doctor` tells you what is broken and how to fix it.

## Multiple profiles on one Mac

Each OS user has exactly one `~/.agy-hub/` and one daemon; `runtime.maxInProgress` (default `1`) caps concurrent worker sessions per profile, so a shared machine never runs two heavy agents at once by accident.

- **Separate OS accounts** (recommended for work vs. personal): each account runs `agy-hub init` and `agy-hub service install` with its own Telegram bot token, repositories and workflows. Stop the inactive profile's daemon before switching (`agy-hub service stop`).
- **Second hub in the same account**: point `AGY_HUB_HOME` (or `--home`) at another directory, choose a different `wsPort`, a different `profile` name (it becomes the launchd label) and a different bot token — Telegram allows one poller per token.

## Configuration reference

`~/.agy-hub/config.json` is validated by a Zod schema; every key below its top level has a default, so a minimal config is just `{ "projects": [...] }`. See [`examples/work-pr-gated.config.json`](examples/work-pr-gated.config.json) and [`examples/personal-direct.config.json`](examples/personal-direct.config.json) for complete files.

| Key | Default | Description |
| --- | --- | --- |
| `profile` | `"default"` | Profile name; used in the launchd label and the hub system prompt. |
| `wsPort` | `47310` | Loopback HTTP/WS port for `agy-hub chat` and the CLI. |
| `telegram.allowedUserIds` | `[]` | Telegram user ids allowed to talk to the bot. Empty = nobody. |
| `telegram.maxAttachmentBytes` | `20000000` | Largest file the hub may deliver (20 MB); a value above the Bot API ceiling of `49000000` is rejected at load. Applies to `MEDIA:` delivery and files staged with `/attach`. |
| `telegram.maxInboundBytes` | `20000000` | Largest photo/document the bot downloads from Telegram; larger files are answered with a `⚠️ … too large` line and no attachment. |
| `telegram.longMessages` | `"chunk"` | Over-long finals and notices (more than 4000 characters after HTML escaping): `"chunk"` splits them into messages, `"document"` sends one `.md` document with a short caption instead. Approval prompts are never converted. |
| `models.hub` / `worker` / `complexWorker` / `judge` | `gemini-4-hydrogen-low` / `-medium` / `-high` / `-medium` | `agy` model per role, applied per session through ACP `session/set_config_option` (`model` + `thought_level`; a `-low/-medium/-high/-xhigh` suffix maps to the agent's thought level). `hub`, `worker` and `judge` are wired; `complexWorker` is reserved for the pipeline's complex-task path. The agent rejects an unknown id with `-32602`, which fails the session instead of silently running on another model. |
| `runtime.maxInProgress` | `1` | Parallel worker sessions. |
| `runtime.acpIdleTimeoutSec` | `900` | Hub ACP session is reaped after this idle period. |
| `runtime.taskTimeoutSec` | `3600` | Hard budget for one task run. |
| `runtime.approvalTimeoutSec` | `1800` | Pending permission prompts are denied after this. |
| `runtime.quotaBackoffSec` | `900` | Backoff after a quota (`429`) error. |
| `runtime.scriptTimeoutSec` | `300` | Hard timeout for one `cronJobs[].scriptCommand` run: the whole process group is killed and the run is reported as an error. |
| `hooks.enabled` | `true` | Run the lifecycle event hooks in `~/.agy-hub/hooks/` (see [Event hooks](#event-hooks)). |
| `hooks.timeoutSec` | `30` | Budget for one hook run; the whole process group is killed on expiry and the run is logged as failed. |
| `memory.soulMaxChars` | `1500` | Chars of `soul.md` (persona) injected at the top of the hub chat prompt; a longer file is cut at the limit with a warning in `daemon.log` and from `agy-hub doctor`. HTML comments never count. |
| `memory.userMaxChars` | `2500` | Same for `user.md` — injected after the profile lines of the hub prompt and into every cron prompt job. |
| `memory.memoryMaxChars` | `2500` | Same for `memory.md` — hub prompt and cron prompt jobs. |
| `memory.projectMaxChars` | `1500` | Limit of each project facts file `~/.agy-hub/projects/<slug>/memory.md` (chars after comments) — injected into every worker and judge session of that project's tasks; a longer file is cut at the limit with a warning from `agy-hub doctor`. Never in the hub chat prompt or cron jobs. |
| `memory.consolidateTimeoutSec` | `120` | Bound of the `agy-hub memory consolidate` session: one read-only agy session on `models.curator` that rewrites a full fact file inside its limit. On expiry the command exits 1 (`consolidate: session failed: timed out after …`) and the file is left untouched. |
| `execution.mode` | `"gated"` | `gated` or `single-pass` (see below). |
| `execution.maxJudgeRounds` | `2` | Judge rounds before a `gated` task is blocked as "judge did not pass". |
| `execution.finalizerCommand` | `""` | Shell command run after judge `PASS` (see below). |
| `guardrails.autoAllowReadInsideWorkspace` | `true` | Auto-allow read tools whose paths are inside the workspace. |
| `guardrails.autoAllowSafeTools` | `["read_file", "grep_search", "find_by_name"]` | Tool names always allowed. |
| `guardrails.requireApprovalPatterns` | push to `main`/`master`, `prisma migrate reset`, `DROP TABLE/DATABASE` | Regexes (matched against the command / tool args) that pause for a human decision. |
| `guardrails.denyPatterns` | `--no-verify`, force-push | Regexes that are always denied. |
| `projects[]` | `[]` | `slug`, `name`, `paths` (absolute; `~` is not expanded), `defaultBranch` (`main`), `workflowFile` (absolute path, optional). |
| `projects[].skillsRepo` | `"read"` | Repo-tier skills gate per project: `off` ignores `<repo>/.agents/skills/`, `read` loads them, `write` (arriving in a later release) additionally lets workers add skills there. |
| `skills.enabled` | `true` | Master switch for the whole skills feature (index injection, `/skills`, the `skill` commands, the doctor `skills` check). |
| `skills.curator` | `{ enabled: true, intervalHours: 24, minIdleMinutes: 10, staleAfterDays: 30, archiveAfterDays: 90, consolidate: true, consolidateMinSkills: 4 }` | The skills curator (see [Curator](#curator)): sweep cadence, the idle window it waits for, the stale / archive thresholds, and whether overlapping agent skills are merged by `models.curator` (`gemini-4-hydrogen-low`). |
| `cronJobs[]` | `[]` | See [Cron jobs](#cron-jobs). |

Paths must be absolute: agy-hub does not expand `~`. The `.env` file is a plain `KEY=value` file without variable expansion; `loadConfig` also exposes `daemon.token` as `DAEMON_TOKEN`.

## Execution modes: `gated` vs `single-pass`

**`gated`** — for shared repositories where a machine-checked review and a tracker/PR step must happen every time.

1. The daemon creates (or reuses) `<repo>/.worktrees/<task-id>` on branch `agy-hub/<task-id>` from the project's `defaultBranch`. `.worktrees/` is added to `.git/info/exclude`, never to the tracked `.gitignore`.
2. The **worker** session codes and runs the repository's checks. It is told not to push or open PRs.
3. A separate read-only **judge** session (`models.judge`, every permission request auto-denied) reviews `git diff` plus the check results and answers `Verdict: PASS` or `Verdict: CHANGES_REQUESTED` with blocking issues. Blocking issues are sent back to the worker; up to `maxJudgeRounds` rounds are attempted.
4. On `PASS` the daemon deterministically pushes the branch and, when configured, runs `execution.finalizerCommand`. A non-zero finalizer exit blocks the task with the stderr tail.

**`single-pass`** — for repositories you own. The worker codes, runs the checks, self-reviews and completes the git handoff (e.g. fast-forward merge into `main`) itself, following the project's `workflowFile`. No judge session is spawned, which saves quota. Destructive commands still hit the guardrails and pause for approval.

The mode is a profile default; `agy-hub task create --workflow ...` overrides it per task.

## Custom workflows and `finalizerCommand`

A **workflow file** is a Markdown document with the instructions the worker receives for every task of a project (branch/commit rules, definition of done, the exact final-message format, what must never be committed). Point `projects[].workflowFile` at it. Start from the templates in [`examples/workflows/`](examples/workflows):

- [`pr-gated.md`](examples/workflows/pr-gated.md) — PR-gated team work (`gated` mode).
- [`personal-direct.md`](examples/workflows/personal-direct.md) — direct-merge solo work (`single-pass` mode).

Additionally, every Markdown file in `~/.agy-hub/workflows/` is appended to the **hub** (chat) session's system prompt, which is how you teach the chat assistant your personal conventions ("plan before queuing", naming rules, "always answer in …"). Keep these files short and imperative; they are re-read on every daemon start.

A **finalizer** is the deterministic step that publishes a `gated` task after the judge passes. It is a plain shell command run from the task worktree after the branch has been pushed:

```jsonc
// ~/.agy-hub/config.json
"execution": {
  "mode": "gated",
  "maxJudgeRounds": 2,
  "finalizerCommand": "/Users/me/.agy-hub/scripts/open-pr.sh"
}
```

The command receives the context as environment variables and a sanitized `PATH`:

| Variable | Content |
| --- | --- |
| `AGY_HUB_TASK_ID` | Kanban task id |
| `AGY_HUB_BRANCH` | Branch name that was pushed |
| `AGY_HUB_REPO_PATH` | Main checkout path |
| `AGY_HUB_WORKTREE_PATH` | Task worktree (also the cwd) |
| `AGY_HUB_SUMMARY` | Worker summary plus commit list |
| `AGY_HUB_JUDGE_VERDICT` | `PASS` |
| `AGY_HUB_JUDGE_TEXT` | Full judge response |

```sh
#!/bin/sh
# ~/.agy-hub/scripts/open-pr.sh — example: open a PR with your tracker/forge CLI
set -eu
pr_url=$(my-forge pr create --head "$AGY_HUB_BRANCH" --title "[$AGY_HUB_TASK_ID] $(git log -1 --pretty=%s)" \
  --body "$AGY_HUB_SUMMARY" --base main)
echo "$pr_url"
```

Exit `0` = task `done` (stdout tail is appended to the task result); non-zero = task `blocked` with the stderr tail, so you can fix the script and `agy-hub task unblock` it.

## Skills

A **skill** is a procedure the hub has learned: a directory holding a `SKILL.md` (YAML frontmatter with `name` and `description`, Markdown body with imperative rules) plus optional supporting files (`references/`, `scripts/`, `templates/`). The format is Hermes-compatible, so existing skill folders work as-is.

Skills live in three scopes:

| Scope | Location | Applies to |
| --- | --- | --- |
| `profile` | `~/.agy-hub/skills/` | every session of this hub: chat, cron and workers of all projects |
| `project` | `~/.agy-hub/projects/<slug>/skills/` | tasks of that project only |
| `repo` | `<repo>/.agents/skills/` | sessions whose cwd is inside that repository (gated by `projects[].skillsRepo: off\|read\|write`) |

When the same name exists in several scopes the higher-precedence one wins (`repo` > `project` > `profile`); the shadowed copy stays visible via `agy-hub skill list`.

**How loading works:** every hub chat, worker and cron session receives a short **index** of the skills that apply to it (name + one-line description); the full text is loaded on demand. In `agy-hub chat` that is the `/skills` slash command; from the terminal it is `agy-hub skill show <name>`. Judge sessions receive no skills index, so reviews stay independent (they do get the project's facts file — see [Memory and persona](#memory-and-persona)). `"skills": { "enabled": false }` in `config.json` turns the whole feature off.

Read commands (work from every session, including worker and judge sessions):

| Command | Description |
| --- | --- |
| `agy-hub skill list [--scope profile\|project\|repo] [--project <slug>] [--json]` | All skills with their description, shadowed/disabled markers and loading problems. |
| `agy-hub skill show <name> [--project <slug>]` | Full `SKILL.md` + supporting files; records a `view` telemetry event. |
| `agy-hub skill validate [--project <slug>] [--json]` | Check frontmatter, names, descriptions, sizes and the usage telemetry; exit 1 on any problem. |
| `agy-hub skill log [--lines <n>]` | Tail the skill ledger (every learned change, oldest first). |

`agy-hub init` seeds three generic example skills from [`examples/skills/`](examples/skills) into `~/.agy-hub/skills/` when that directory holds no skill yet (a home that already has a skill keeps exactly what it has). Delete the ones you do not want, or add your own folder with a `SKILL.md`.

### Writing skills

Every write — from the terminal, from `agy-hub chat`, and from the automatic learning that builds on the same pipeline — goes through one path (`src/skills/apply.ts`): **redact → forbidden patterns → validate → snapshot → atomic write → ledger + telemetry**. No other code writes `SKILL.md` files.

| Command | Description |
| --- | --- |
| `agy-hub skill create --name <n> --description "<Use when …>" (--file <path> \| --stdin) [--scope profile\|project --project <slug>]` | New skill from a Markdown body (`--scope project` needs `--project <slug>`). A `create` for a name that already exists in that tier becomes an append. |
| `agy-hub skill patch <name> (--file <path> \| --stdin) [--mode append\|replace-section --heading "<h>"] [--scope profile\|project --project <slug>]` | Append text to an existing skill or replace one heading section; a heading that does not exist falls back to an append under `## Lessons`. |
| `agy-hub skill enable\|disable <name> [--scope profile\|project --project <slug>]` | Toggle the skill in `skills.disabled` (rewrites `config.json`, unknown keys preserved). |
| `agy-hub skill move <name> --to profile \| --to project:<slug>` | Move a hub skill between the profile tier and a project tier; supporting files come along. |
| `agy-hub skill export <name> --to-repo <slug> \| --to-dir <path> [--force]` | Copy into `<project>/.agents/skills/<name>/` and commit it yourself, or into any directory such as a Hermes skills folder; never overwrites without `--force` (the previous copy is snapshotted first) — the hub never runs git. |
| `agy-hub skill import --from <path> [--all] [--force] [--dry-run] [--scope profile\|project --project <slug>] [--shorten-description]` | Copy skills from a Hermes skills directory through the same pipeline (redaction, forbidden patterns, validation); the frontmatter is kept as is (`--shorten-description` cuts a description over 200 characters to the sentences that fit before validation), an existing name is skipped unless `--force` replaces it with a snapshot first. See [Using Hermes skills in agy-hub](#using-hermes-skills-in-agy-hub). |
| `agy-hub skill proposals list [--json]` | Lessons waiting in `~/.agy-hub/skills/.proposals/` (`skills.autoLearn: "propose"`); `agy-hub doctor` counts them. |
| `agy-hub skill proposals apply <id> \| drop <id>` | Apply a proposal as the user (same pipeline) or discard it; a proposal whose lessons were all rejected stays `pending` so it can be fixed and applied again. |
| `agy-hub skill rollback <name> [--entry <ledger-id>]` | Restore a previous snapshot of the skill. |
| `agy-hub curator status` \| `usage` | Curator report (stale / archived skills, last and next sweep) and the telemetry behind it. |
| `agy-hub curator run [--no-consolidate]` \| `pause` \| `resume` | Run a sweep by hand, or stop / restart the automatic sweeps (see [Curator](#curator)). |
| `agy-hub curator pin <name>` \| `unpin <name>` \| `archive <name>` \| `restore <name>` \| `prune` | Exempt a skill from every transition, move a skill to / from `skills/.archive/`, delete backups older than 30 days. |

In `agy-hub chat` the assistant uses the same commands (`skill create` / `skill patch <name> --mode append --file <path>`) when you ask it to remember a procedure; confirm the result with `agy-hub skill log`, which lists every change with the ledger id the command printed.

**Safety rules**

- **Secrets never reach a skill.** Every value from `.env` and `daemon.token`, plus token-shaped strings (`sk-…`, `ghp_…`, `xox…`, JWT-like, long hex/base64 runs) is replaced with `[REDACTED]` before validation — in every field of a lesson, the skill name and the patch heading included, so a secret can never become a directory name or a ledger line. To reject a lesson outright instead, add a regex to `skills.forbiddenPatterns` — it is checked over the same fields, and the rejection is ledgered with `action: "reject"` and shown by `skill log`.
- **Hub-written skills keep the contract:** names match `^[a-z0-9][a-z0-9-]{1,48}$`, descriptions are 10–200 characters starting with `Use when `, bodies stay under `skills.maxSkillBytes` (16 KiB), the frontmatter holds only `name` and `description`. `agy-hub doctor` warns when a hub-written skill drifted from it (hand-written folders are left alone).
- **Nothing is lost.** Before every change to an existing skill a `tar.gz` snapshot lands in `~/.agy-hub/skills/.backups/` named after the ledger entry; files are written temp-plus-rename with `0700` directories and `0600` files; every change is one ledger line with before/after hashes. A patch changes only the body — the frontmatter (extra keys, quoting) is kept verbatim, and a skill without frontmatter is rejected instead of being rewritten.
- **Rollback** (`agy-hub skill rollback <name>`) restores the previous bytes exactly; `--entry <ledger-id>` picks an older snapshot (ids come from `skill log`). The state you roll back from is snapshotted too, so a rollback is itself reversible. A skill replaced by `skill import --force` rolls back the same way.
- **Only the hub session writes.** Mutating commands refuse to run under `AGY_HUB_ROLE=worker|judge|reflector|curator` with `error: skill writes are reserved for the hub session (AGY_HUB_ROLE=<role>)`; read commands work everywhere.

### Using Hermes skills in agy-hub

agy-hub reads the same `SKILL.md` format as Hermes Agent — frontmatter with `name` and `description`, a Markdown body, optional `references/`, `scripts/`, `templates/`, `assets/` — so skills move between the two with `skill import` and `skill export`:

```bash
agy-hub skill import --all --dry-run                      # what would come over from ~/.hermes/skills
agy-hub skill import --all --dry-run --shorten-description # same, showing the text an over-long description is cut to
agy-hub skill import --all                                # import every valid skill into ~/.agy-hub/skills/
agy-hub skill import --from ~/hermes-backup/skills        # another skills root (one skill dir works too)
agy-hub skill import --from ~/.hermes/skills/devops/twg --scope project --project work   # into a project tier
agy-hub skill export twg --to-dir ~/.hermes/skills/devops # back again: ~/.hermes/skills/devops/twg/
```

**Import rules.** `<path>` may be one skill directory, a flat skills root or a Hermes tree (`skills/<category>/<name>/`); two levels are scanned, dot-directories, `node_modules` and plain files are ignored, and a symlinked skill directory is read through its target. The target name is the frontmatter `name`; a `SKILL.md` without a top-level `name` is skipped as `invalid: missing_name` (the directory name only labels the report line). `SKILL.md` and the four supporting directories are copied — no dotfiles, no `node_modules`; a symlinked file (a `SKILL.md` pointing into a dotfiles repository, for example) is materialised as a regular copy of its target, while a symlinked directory is skipped and counted on the report line, so the hub copy never points outside its tier. Every copy goes through the same pipeline as every other skill write: secrets from `.env` / `daemon.token` and token-shaped strings become `[REDACTED]` (the line then says `redacted`), a hit in `skills.forbiddenPatterns` skips the skill, and the loader's validation decides what is importable: `name` matching `^[a-z0-9][a-z0-9-]{1,48}$`, a description of 10–200 characters, a non-empty body, at most `skills.maxDirBytes`. The frontmatter is copied as is apart from redaction (and, with `--shorten-description`, a cut description), so extra keys such as `version:` or `tags:` survive, and a description without the `Use when ` prefix or a body over `skills.maxSkillBytes` is fine — those are rules for skills the hub writes itself. Two skills that resolve to the same name with different bytes are both skipped as `ambiguous`; byte-identical copies count as one (the first by path). A name that already exists in the target tier is skipped unless `--force` replaces it; the replaced copy is snapshotted to `.backups/` first and `agy-hub skill rollback <name>` brings it back. Every copy is one `import` ledger line (actor `user`), every rejected skill one `reject` line, and a dry run writes nothing at all.

**Long descriptions.** Hermes descriptions are routinely longer than agy's 200-character limit (agy itself drops a longer one), so such a skill is skipped as `invalid: bad_description` — or, with `--shorten-description`, its description is cut to the whole sentences from its start that fit in 200 characters before validation (a first sentence that is longer is cut at the last space before 200 and ends in `…`; the other keys and the body stay as they were, the line and the ledger entry say `description shortened to <n> chars`, and a `--dry-run` prints the shortened text on its `would import` line).

**What transfers unchanged.** Procedures, checklists, CLI recipes, prompt templates and reference files — anything that only needs the model to read instructions and run shell commands. Binary assets are copied byte for byte.

**What needs adaptation.** A skill written for Hermes may call tools that agy-hub sessions do not have: `skill_manage` (create or patch skills at runtime — inside agy-hub use `agy-hub skill create|patch` from the hub session), `memory` (agy-hub reads `~/.agy-hub/user.md` and `memory.md`, see [Memory and persona](#memory-and-persona)), `kanban_*` (use `agy-hub task …`), `cronjob_manage` (use `agy-hub cron …`), and Hermes-only slash commands or environment markers. Imported files land with `0600` permissions like every hub file, so `chmod +x` a copied `scripts/*.sh` before running it. Import such a skill anyway and edit the copy (`agy-hub skill show <name>` prints its path) so that every step names the agy-hub equivalent; the description is what the hub sees in its skills index, so make it say when the skill applies.

### Automatic learning

The hub learns from **three sources**, all ending in the same write path:

| Source | Trigger | What happens |
| --- | --- | --- |
| **Chat** | You ask the assistant to remember a procedure, or correct how a piece of work should be done | The hub session saves it immediately with `skill create` / `skill patch <name> --mode append` and confirms the skill name in one line. |
| **Reflector** (automatic) | Every task that finishes `done`, `failed` or `blocked` (`skills.reflectOn`) | A short read-only **reflector** session (`models.reflector`, `AGY_HUB_ROLE=reflector`, cwd = hub home) reads the task, the worker summary or error, the judge's text (the non-blocking notes live there) and the task events, then either extends an existing skill or creates a new one. |
| **Repository** | A worker whose project has `skillsRepo: "write"` learns something specific to that repository | It commits `.agents/skills/<name>/SKILL.md` with the task; the judge sees it in the diff. |

The reflector runs fire-and-forget from the daemon — it never blocks the dispatcher or changes the task's outcome — and is bounded by `skills.reflectorTimeoutSec` (180 s). It works in two turns inside one session: **select** at most `skills.maxLessonsPerTask` (2) candidates — an existing skill to extend or `NEW` — or answer "nothing worth remembering" (the expected answer for a routine task), then **write** the final lessons while seeing the current text of every skill it intends to extend. Lessons never become tasks and never touch a repository: the reflector writes only the profile and project tiers, through the same redact → validate → snapshot → atomic write → ledger pipeline as every other write, and a `project`-scoped lesson needs the task to belong to a configured project.

**What a lesson looks like.** A lesson is one imperative rule with its reason — `Use when a worker turn times out. Retry the task once. Retry once before treating the timeout as a failure.` — not a log line: no dates, task ids or incident narration, no secrets, at most a short paragraph per patch. A lesson that generalises nothing is worth more unsaid; the reflector is told so explicitly.

**Modes** (`skills.autoLearn`):

| Mode | Behaviour |
| --- | --- |
| `auto` (default) | Lessons are applied immediately with `by: agent` in the ledger and usage telemetry. |
| `propose` | Lessons are stored as `~/.agy-hub/skills/.proposals/<id>.json` (`pending`); apply or discard them with `agy-hub skill proposals apply <id> | drop <id>`. |
| `off` | No reflector session is started; chat and the manual CLI keep working. |

Every settled task gets exactly one audit event: `skill_learned { lessons: [{ op, skillId, summary }] }`, `skill_proposed { proposalId, lessons }`, or `skill_reflection_skipped { reason }` (`auto_learn_off`, `nothing_to_learn`, `model_unavailable`, `parse_failed`, `timeout`, `no_project`, or `failed` with the error). `agy-hub task show <id>` lists them. When lessons are applied or proposed, the chat gets one `🎓 Skills updated after <task-id>: …` / `🎓 Skill proposal <id>: …` system message, forwarded to Telegram.

**Failure isolation.** A model that cannot be reached (geo-block, quota, auth), invalid JSON, a timeout or a daemon shutdown mid-reflection skips the reflection and writes nothing — the task record is already terminal and is never touched; the next task retries. Invalid *lessons* among valid ones are rejected individually (ledger `reject`), never silently dropped.

**How to undo.** `agy-hub skill log` lists every learned change with its ledger id; `agy-hub skill rollback <name> [--entry <ledger-id>]` restores the previous snapshot; `agy-hub skill disable <name>` keeps a skill but stops loading it; delete the folder to remove it for good. The reflector model is `models.reflector` (`gemini-4-hydrogen-low` by default); set `skills.autoLearn: "propose"` to review every lesson before it lands.

### Curator

Learned skills pile up, so a **curator** keeps the tiers tidy. It never deletes a skill: every transition is a backup, a move and a ledger entry, and `agy-hub skill rollback` / `agy-hub curator restore <name>` undo it.

| Step | What happens |
| --- | --- |
| **Sweep** (deterministic, zero tokens) | Every `skills.curator.intervalHours` (24), once the hub has been idle for `minIdleMinutes` (10) — no task in flight, no pending approval, no reflection running — the daemon folds the telemetry and reports every active skill idle for more than `staleAfterDays` (30) as **stale** (inactivity counts from the skill's last recorded event — a view, a patch, a pin or a restore — so a restored skill starts afresh). Agent-created, unpinned skills in the profile and project tiers idle for more than `archiveAfterDays` (90) are **archived**: a `tar.gz` snapshot goes to `skills/.backups/`, the folder moves to `skills/.archive/`, the ledger gets an `archive` entry. Skills you wrote yourself, repo-tier skills and pinned skills are never archived automatically. |
| **Consolidation** (model-assisted) | When at least `consolidateMinSkills` (4) agent-created skills are active, one ephemeral read-only session (`models.curator`, `AGY_HUB_ROLE=curator`) reads their full texts and may return merges: an **umbrella** skill that absorbs overlapping ones. The umbrella is written through the normal pipeline (created, or its body replaced when it already exists) and every absorbed skill is archived with `absorbedInto` set (ledger `absorb`). Invalid merges are rejected one by one; a model failure skips consolidation and the sweep still completes. |
| **Chat + log** | Each sweep ends with one system message in the chat: `🧹 Curator: 2 stale, 1 archived, consolidation applied`. |
| **Lock** | A sweep holds `skills/.curator.lock` (a directory with the daemon's pid); `agy-hub curator run` while the daemon sweeps is refused with `curator run already in progress (pid …)`. A lock left by a dead process is removed automatically. |

`agy-hub curator status` shows the report (stale skills flagged `to archive`, `pinned` or `user-created`), `curator usage` the telemetry behind it, `curator run [--no-consolidate]` runs a sweep by hand, `curator pause` / `resume` stop and restart the automatic sweeps, `curator pin <name>` exempts a skill from every transition, `curator archive` / `restore <name>` move a skill by hand, and `curator prune` deletes backups older than 30 days — the only deletion anywhere. Every command is reserved for your terminal (refused under `AGY_HUB_ROLE=worker|judge|reflector|curator`); every command that changes a skill prints the ledger id it created; `agy-hub doctor` reports the curator state (`curator` check: paused, last / next sweep, pending proposals).

## Cron jobs

Each entry in `cronJobs[]` has exactly one schedule (`cron` — a 5-field expression, optionally with `timezone` — or `intervalSec`) and one job kind: `monitorCommand` (optionally together with `prompt`), `prompt` alone, or `scriptCommand` alone ([below](#cron-jobs-without-a-model)). Any job may set `"paused": true` — the scheduler never runs it, neither on schedule nor via `cron run`, but it stays in `agy-hub cron list`.

- `monitorCommand` — a shell script whose **stdout** is compared with the previous run. Unchanged output costs nothing: no agent session is started, only `last_run_at` is updated. Changed output triggers one ephemeral agent session that receives the line diff plus your `prompt` and posts a summary to chat (`⏰ cron <id>`). A non-zero exit is reported only on the transition into the error state.
- `prompt` — instructions for the agent session. Without `monitorCommand` the job is a plain recurring prompt.

```jsonc
{
  "id": "ci-nightly",
  "cron": "0 7 * * 1-5",
  "timezone": "Europe/Berlin",
  "monitorCommand": "/Users/me/.agy-hub/scripts/ci-status.sh",
  "prompt": "Summarize what changed in the CI status report. Call out failed jobs."
}
```

Cron sessions run unattended: every permission request is denied, so write `monitorCommand` scripts that need no interactive approval, and keep `prompt`s read-only. State (`last_run_at`, `last_output`, `last_status`, `last_error`, `next_run_at`) persists in SQLite; missed cron fires during downtime are not replayed. `agy-hub cron run <id>` triggers a job immediately.

### Cron jobs without a model

A `scriptCommand` job never starts an agent session: the daemon runs the command on schedule and posts its output to the chat as is. Use it for backup checks, disk reports, deploy pings — anything whose output you want to read without spending a model turn.

```jsonc
{
  "runtime": { "scriptTimeoutSec": 300 },
  "cronJobs": [
    { "id": "backup-check", "intervalSec": 3600, "scriptCommand": "scripts/backup-check.sh", "deliver": "failure" },
    { "id": "disk-usage", "cron": "0 9 * * *", "scriptCommand": "df -h /", "deliver": "on-change", "paused": false }
  ]
}
```

- **Execution** — the command runs under `/bin/sh -c` with the hub home (`~/.agy-hub/`) as cwd and the same sanitized environment as every other child process (no `.env` secrets). After `runtime.scriptTimeoutSec` (default `300`) the whole process group is killed and the run is reported as an error.
- **Output** — the last 20 000 characters of stdout + stderr, with secrets replaced by `[REDACTED]`, are stored in `cron_state` (`last_status` `ok` | `error`, `last_exit_code`, `last_output`) and posted as:

  ```
  ⚙️ cron <id> (exit <code>)
  <output>
  ```

  `MEDIA:` lines in script output are never honoured — the line stays literal text, a script must not be able to push files from your disk into your chat.
- **Delivery** (`deliver`, default `always`) — `always` posts every run; `on-change` posts only when the output or exit code differs from the previous run; `non-empty` skips runs without output; `failure` posts only when the exit code is not `0`.
- **Paused** — `"paused": true` jobs get no timer and `agy-hub cron run <id>` answers `skipped`, but they stay in `agy-hub cron list`.

`scriptCommand` cannot be combined with `monitorCommand` or `prompt`, and `deliver` is only valid together with `scriptCommand`.

From any script on the same machine, `agy-hub send "deploy done"` posts a one-line notice to the same chat without a model turn (see the [CLI reference](#cli-reference)); `--ask` turns it into a question for the agent.

### Cron from chat

You never have to edit `config.json` to manage cron jobs — and the daemon picks up every change live:

```console
$ agy-hub cron add --id morning-brief --cron "0 9 * * *" --timezone "Europe/Berlin" \
    --prompt "Summarize the open tasks and yesterday's merges in three bullets."
$ agy-hub cron add --id deploy-ping --interval 30m --script-command "scripts/deploy-ping.sh" --deliver failure
$ agy-hub cron pause morning-brief     # keeps the job, stops the timer
$ agy-hub cron resume morning-brief    # schedules it again
$ agy-hub cron remove deploy-ping
$ agy-hub cron list                     # kind, paused, last run, next run
```

- **Atomic rewrite** — every mutating command goes through one path (`src/config-store.ts`, `mutateConfig`): read the raw file, apply the change, validate the result with the same schema `loadConfig` uses, then write a temp file and rename it over `config.json`. An invalid result is refused and the file stays byte-identical; unknown keys in the file survive. Two writers race → last writer wins.
- **Hot reload** — after each change the CLI posts `POST /api/cron/reload` (bearer, loopback only). The daemon re-reads `config.json` and applies **only** `cronJobs` to the live scheduler: new jobs get a timer, removed ones lose theirs, changed jobs are rescheduled, and `cron_state` history is kept (re-adding an id continues where it left off). Nothing else of the config is hot-reloaded — a changed `models` or `runtime` still needs a restart.
- **Daemon down** — the change is already on disk, so the command exits `0` with `note: daemon not running — the change applies on its next start`.

The hub assistant can do the same from a Telegram message: its system prompt carries the `cron add` protocol line and your `Profile timezone`, so "every morning at nine, …" becomes a `cron add` call instead of a promise. Job prompts run in fresh, unattended sessions — write them self-contained (no "as above", no interactive approval).

**`/loop`** (in `agy-hub chat` or Telegram) starts a recurring prompt without touching the CLI at all:

```text
/loop 10m Check the deploy channel and summarize anything new.
🔁 loop-check-the-deploy-channel-1: every 10m — "Check the deploy channel and summarize anything new."
stop with /loop stop loop-check-the-deploy-channel-1
/loop list        → the loop-* jobs with their cadence, last status and next run
/loop stop <id>   → 🔁 stopped <id>
/loop             → usage
```

A loop job is an ordinary `cronJobs[]` entry `{ "id": "loop-<slug>-<n>", "intervalSec": <N>, "prompt": "<text>" }` — the slug comes from the first words of the text, `<n>` is the first free number — so `agy-hub cron pause|resume|remove` and `cron list` see it too. Each run is a fresh session: the text must be self-contained.

## Files and photos

The hub can hand files to you in chat, and you can hand files to the agent.

**Outgoing (`MEDIA:` lines).** A hub assistant reply — or the output of a cron **prompt** job — may end with one line per file:

```
MEDIA:/absolute/path/to/report.pdf
```

The line disappears from the message and the file is delivered to Telegram: images (`png`, `jpg`, `jpeg`, `gif`, `webp`) arrive as photos, everything else as a document named after its basename. The file must be an existing regular file of at most `telegram.maxAttachmentBytes` (default 20 MB, hard cap 49 MB); a missing, unreadable or oversized file becomes one `⚠️ attachment not sent: <name> (<reason>)` line under the reply instead. Send order is text first, then files.

`MEDIA:` is honoured **only** for the hub assistant's final reply and cron prompt jobs. It is deliberately ignored in cron **script** output, in `agy-hub send` and in Kanban task notices — a script or a worker must never be able to push arbitrary files from your disk into your chat.

Every delivered file is recorded in the chat history as a `📎 /absolute/path` line, so the conversation stays a valid record on every surface.

**Incoming (photos and documents).** Send a photo or a document (with or without a caption) to the bot from an allowlisted user: it is downloaded (`telegram.maxInboundBytes`, default 20 MB — larger files get a `⚠️ <name> is too large …` reply and are not downloaded) and saved under `~/.agy-hub/inbox/` as `<yyyymmdd-hhmmss>-<name>` (directory mode `0700`, file mode `0600`). The caption becomes the chat message; without a caption the message is `📎 <name> (<mime>, <size>)`. The agent sees the saved path, and images additionally reach it as image blocks — but only when the agent advertises image prompt support; otherwise the path appears in the text only.

**Terminal (`/attach`).** In `agy-hub chat`, `/attach <path>` validates a local file (regular file, ≤ 20 MB) and stages it client-side; the next message you send carries it (`📎 staged: …` confirms each stage; several `/attach` lines accumulate, and an empty line sends just the staged files). `/attach` is a client-side command — the path never travels as text. API clients (`wss://…`, `POST /api/messages`) pass an `attachments` list instead; entries pointing at missing or relative paths are rejected with `invalid_attachments`.

Over-long assistant replies and notices can be sent as a single Markdown file instead of message chunks: set `"telegram": { "longMessages": "document" }` and anything above 4000 characters (after HTML escaping) is written to a temp `.md`, sent as a document with a 200-character caption, and deleted. Approval prompts are never converted. This also holds when a streaming preview of the reply is already on screen: the preview is edited down to the caption and the full text follows as the document (if Telegram rejects that edit, the reply falls back to the usual chunks).

## Event hooks

Put an executable in `~/.agy-hub/hooks/` named after a hub lifecycle event — exactly `<event>` or `<event>.<ext>` (`task_finished`, `task_finished.sh`, `task_finished.py`) — and the daemon runs it, fire-and-forget, every time that event fires. A hook never delays or changes what it observes: a missing, slow or failing hook only produces a line in `agy-hub logs`.

| Event | Payload (JSON on stdin, secret-free) |
| --- | --- |
| `daemon_started` | `{ pid, version, profile }` — the first event of every start: fired once the wiring is complete, before recovery and before the `daemon ready` line. |
| `task_started` | `{ task: { id, title, projectSlug, workflow, priority } }` |
| `task_finished` | `{ task: { id, title, projectSlug, status, resultSummary, errorText, failCount, startedAt, completedAt }, outcome: { kind, reason } }` — every Kanban task that settles, whatever the outcome. |
| `task_recovered` | `{ taskIds: [...] }` — interrupted tasks put back to `ready` at startup. |
| `approval_needed` | `{ approval: { id, taskId, toolName, summary } }` — hub and Kanban approvals alike (`taskId` is `null` for a chat approval). |
| `approval_resolved` | `{ approvalId, taskId, decision, source }` — `decision` is `allow` or `deny`, `source` the responder (`cli`, `telegram`, `ws`), `timeout`, `system` (shutdown, agent cancel) or `external`. |
| `cron_fired` | `{ jobId, kind, status, exitCode }` — `kind` is `prompt`, `monitor` or `script`, `status` the tick status (`ok`, `changed`, `unchanged`, `error`), `exitCode` the script exit code or `null`. Paused or skipped ticks do not fire. |
| `skill_proposed` | `{ taskId, proposalId, lessons: [{ op, scope, name }] }` — the reflector saved a proposal (see [Automatic learning](#automatic-learning)). |
| `skill_learned` | `{ taskId, lessons: [{ op, skillId, summary }], rejected: [{ name, reason }] }` — the reflector applied at least one lesson. |

**Contract.** The payload is one JSON document on stdin (every string redacted like the logs), the process runs with the cwd set to the hub home, the sanitized environment of every other child process (`buildSafeAcpEnv`: no `TELEGRAM_BOT_TOKEN` / `DAEMON_TOKEN`, nothing from `.env`) plus three variables — `AGY_HUB_EVENT`, `AGY_HUB_HOME`, `AGY_HUB_HOOK` (the hook's own path) — and `hooks.timeoutSec` seconds (default 30) to finish; the whole process group is killed on expiry (`SIGTERM`, `SIGKILL` two seconds later). The last 2 KB of stdout and stderr go to `daemon.log`, redacted like every other log line (`hooks: <event>/<name>: ok` or `exited with code N` — a hook killed by a signal logs the signal name instead — then `hooks: <event>/<name> stderr: …`); a non-zero exit is a warning there and nothing else. Hooks are not queued: a slow hook simply overlaps the next event.

**Safety.** Only a regular file owned by you, not writable by group/others and executable by you runs; anything else in `hooks/` is skipped with a log line, and `agy-hub doctor` lists it with the fix (`chmod +x`, `chmod go-w`, remove or `sudo chown`). Files named after an unknown event never run — doctor says so too — and dotfiles are ignored. `hooks.enabled: false` switches the whole feature off; the directory itself is created by `agy-hub init` with mode `0700`. When the daemon shuts down, in-flight hooks are killed and the events the shutdown itself raises (interrupted tasks, cancelled approvals, aborted cron ticks) are not delivered: a task interrupted by a restart is reported by `task_recovered` on the next start.

A minimal hook — the shipped [`examples/hooks/task_finished.sh`](examples/hooks/task_finished.sh) shows a macOS notification:

```sh
#!/bin/sh
# ~/.agy-hub/hooks/task_finished.sh — chmod 755 after copying.
payload="$(cat)"                       # the JSON payload
printf '%s\n' "$payload" >> "$AGY_HUB_HOME/logs/task-finished.jsonl"
```

Hooks are a convenience surface for the local user: they run with your privileges, so treat `hooks/` like `~/.ssh` — nothing in there should be writable by anyone else.

## Memory and persona

Three Markdown files in the hub home shape the hub assistant: its persona, who the user is, and what is true about the setup in every session. `agy-hub init` writes each one as a short template made only of HTML comments (`<!-- … -->`), and comments never count — an untouched file changes nothing in the prompt. Delete the comment markers and write plain text to activate a file; edit it with any editor (`agy-hub memory path --file soul` prints where it is) or let the assistant and the CLI append entries.

| File | What goes there | Reaches | Limit |
| --- | --- | --- | --- |
| `~/.agy-hub/soul.md` | Persona: who the assistant is, tone, language | hub chat only — the first paragraph of the hub prompt | `memory.soulMaxChars` (1500) |
| `~/.agy-hub/user.md` | The user: role, preferences, standing conventions | hub chat (right after the profile lines) and cron **prompt** jobs | `memory.userMaxChars` (2500) |
| `~/.agy-hub/memory.md` | Environment facts and conventions that hold in every session | hub chat and cron **prompt** jobs | `memory.memoryMaxChars` (2500) |
| `~/.agy-hub/projects/<slug>/memory.md` | Project facts: what is true about one repository in every task — build, test and release commands, conventions, pitfalls | every **worker** and **judge** session of that project's tasks — never the hub chat prompt or cron jobs | `memory.projectMaxChars` (1500) |
| `~/.agy-hub/workflows/*.md` | Procedures: how a recurring kind of work should be done, imperative and step by step | hub chat (whole files, re-read on every daemon start) | none |
| skills (`skills/<name>/SKILL.md`, `agy-hub skill …`) | Learned procedures with a trigger description, shared with task workers and curated over time | hub chat (index + protocol) and task workers | per-skill size limits |

Rule of thumb: *who you are* goes in `soul.md`, *who the user is* in `user.md`, *what is true about the setup* in `memory.md`, *what is true about one repository* in its project facts file, *how to do X* in a workflow file or a skill. A fact file holds short declarative entries, one per line (`- Prefers Russian answers, code and commands as-is`); keep it under its limit — a longer file is cut at the limit when injected, with a line in `agy-hub logs` and a warning (with the numbers and the fix) from `agy-hub doctor`.

**Where the text lands.** The hub system prompt is built as: `soul.md` → the base lines (room, surfaces, `Profile`, timezone, model) → `user.md` → `memory.md` → projects, CLI lines and rules → workflows → skills → protocols. Cron prompt jobs get `user.md` and `memory.md` only (the persona stays with the chat). The files are read whenever a hub session starts or is loaded (after `/new`, an idle reap or a daemon restart) and before every cron prompt turn, so a fact saved with `agy-hub memory add` is in the next hub session without a restart; the session that is already warm keeps the prompt it started with.

**Project facts.** `user.md` and `memory.md` are the hub assistant's and cron's — global. What holds for one repository (`- Release is \`bun release\`, never npm`, `- Migrations are written by hand`) goes into that project's facts file, `~/.agy-hub/projects/<slug>/memory.md`, with `--project <slug>` on any `memory` verb; the first `add` creates the file from a commented template, so a project without facts has no file. Every **worker** session of the project's tasks gets its comment-stripped text appended to the system prompt as `Project facts (<slug>) — what is true about this repository in every task:` — after the workflow text and before the skills appendix — and every **judge** session of the same task gets the same block, so the diff is checked against the project's conventions too. The file is read when a session starts, so a fact saved before a task runs reaches it without a restart. The hub chat prompt never carries project facts (the hub session is project-agnostic) and neither do cron jobs: the assistant reads them with `agy-hub memory show --project <slug>` and corrects them with `memory add|patch|remove … --project <slug>` from your terminal or from chat.

**From the terminal.**

```sh
agy-hub memory show                      # all three files with <chars>/<limit> and their state
agy-hub memory show --file user          # one file
agy-hub memory add "Prefers short answers" --to user
agy-hub memory add "The staging app runs on port 47310"   # default: memory.md
agy-hub memory add "Release is bun release, never npm" --project web   # that project's facts file: projects/web/memory.md
agy-hub memory patch "The staging app runs on port 47310" --with "The staging app runs on port 47311"   # correct one entry in place
agy-hub memory remove "port 47310"       # every entry containing the substring, comments stay
agy-hub memory consolidate --to user      # a full file: an agy session rewrites it inside the limit (backed up)
agy-hub memory show --project web        # one project's facts; plain `memory show` lists every existing project file
agy-hub memory path --file soul          # the path alone, for $EDITOR
```

`add` refuses an exact duplicate and an entry that would push the file over its limit (exit 1, the file untouched); `remove` exits 1 when nothing matches. Correct one entry with `agy-hub memory patch "<old words>" --with "<new>"`: the one entry containing `<old words>` is rewritten as a whole into `- <new>` — `<new>` is the complete new entry text, an inline comment on that line is dropped and everything else stays byte-for-byte — and the command prints `patched <file>: "<old>" → "<new>" (<chars>/<limit> chars)`; it exits 1 with the file untouched when no entry or two and more entries contain the words (`error: ambiguous: 2 entries contain … — name a longer span`), when `<new>` is already an entry, or when the result would exceed the limit. All three are reserved for your terminal: under `AGY_HUB_ROLE=worker`, `judge`, `reflector` or `curator` (the sessions the daemon spawns for tasks) they refuse before touching anything, like skill writes. `--file` belongs to `show` and `path`: on `add`, `patch` or `remove` it is a usage error (`error: --file cannot be combined with <verb>`, exit 1, nothing written) — the file is picked with `--to`.

**When the file is full.** `add` refuses an entry that would push a file past its limit instead of cutting the file. Run `agy-hub memory consolidate [--to user|memory] [--project <slug>]` (default: `memory.md`; a project's facts file with `--project`): one read-only **agy** session — the reflector's setup with `models.curator`, `AGY_HUB_ROLE=curator`, the hub home as cwd, no tools, bounded by `memory.consolidateTimeoutSec` (120 s) — gets the file's entries numbered together with the limit and proposes a shorter list (overlapping entries merged, verbose ones reworded, nothing that is still true dropped, same language, one `- ` entry per line). The model never writes the file: the CLI validates the proposal — both `<<<MEMORY` … `MEMORY>>>` markers, every non-blank line an entry, at least one entry, within the limit, different from the current text, no more entries than before, no repeated entry, no secret from `.env`/`daemon.token` — and only then snapshots the file into `skills/.backups/`, appends the `memory_consolidate` ledger entry (`skill log` lists it) and rewrites the file atomically with its comment blocks on top (an inline `<!-- … -->` note on an entry line moves up there as its own comment line). It prints `consolidated <file>: <before> → <after> chars (<limit>), entries <n1> → <n2>, backup <ledger-id>`; `--dry-run` prints `would consolidate <file>: …` and writes nothing. Every refusal exits 1 with the file byte-identical: `nothing to consolidate`, `consolidate: session failed: <error>` (geo-block, quota, timeout), or the rule the proposal broke. `--to soul` is refused — `soul.md` is persona prose, not entries. `agy-hub doctor` warns at 90 % of a limit, before that happens, with the fix `run "agy-hub memory consolidate --to <kind> [--project <slug>]"`. **To undo:** `agy-hub skill rollback memory/<kind> --entry <ledger-id>` (kind `user`, `memory` or `project/<slug>`) restores the previous text byte-for-byte; the rollback is snapshotted too, so running it again without `--entry` redoes the consolidation.

**From chat.** The hub prompt carries the memory protocol: when you state a durable fact or preference about yourself or your environment, or correct how the assistant should work, it saves the fact at once with `agy-hub memory add "<short declarative fact>" [--to user]`, corrects an entry with `agy-hub memory patch "<old words>" --with "<new text>"`, removes entries that are no longer true with `agy-hub memory remove "<substring>"`, and keeps the files within their limits (`agy-hub memory show` prints the size). For a fact about one project it uses `--project <slug>`: `For a fact about one project: <cli> memory add "<fact>" --project <slug>.` — the fact then reaches every worker and judge of that project, never the hub prompt itself. Procedures it learns on the way still go to the skill store, not to these files. When memory add refuses because the file is at its limit, it runs `agy-hub memory consolidate [--to <file>] [--project <slug>]` and retries the add.

## Search

Everything the hub stores about its work is searchable: task titles, bodies, result summaries and error texts, plus every chat message (terminal, Telegram, cron). `agy-hub search` runs a full-text query over `hub.db` — SQLite FTS5 indexes over `messages` and `tasks`, kept in sync by triggers and ranked with `bm25` — and prints one line per hit, best match first. Cyrillic and Latin text both work, case-insensitively.

```sh
$ agy-hub search "geo-block"
2026-12-14  task  t_4f0c2a9e1b7d  done   Fix the judge probe  ·  the agy judge is «geo-blocked» today: FAILED_PRECONDITION
2026-12-14  chat  assistant cli (t_4f0c2a9e1b7d)  ·  The judge was «geo-blocked» again this morning
agy-hub search "крон reload" --limit 5        # several words: every word must appear (AND), each as a phrase
agy-hub search geo-block --tasks               # tasks only; --chat is messages only
agy-hub search deploy --since 2026-12-01       # only hits from that date on (local midnight)
agy-hub search deploy --json                   # { "query": "...", "hits": [ { kind, id, createdAt, score, excerpt, … } ] }
```

Each line is `<date>  task  <id>  <status>  <title>  ·  <excerpt>` for a task or `<date>  chat  <role> <source> [<task id>]  ·  <excerpt>` for a message; the excerpt is a window around the match with the matching words in `«…»`. A query is split on whitespace, quotes are stripped and every remaining word is searched as a phrase (so `FAILED_PRECONDITION` matches even though the indexer treats `_` as a separator); a query with no word in it exits 1 (`error: search: empty query`). `--limit` is 1–100 (default 20).

From chat, `/search <query>` answers with the top 8 lines without a model turn (`/search` alone prints the usage), and the hub prompt tells the assistant to search first whenever you ask about earlier work or conversations.

The index is maintained by the database itself: the migration that introduces it backfills the existing rows, every later insert, update and delete goes through triggers, and each time the database is opened agy-hub checks that the index is complete and structurally sound and rebuilds it when it is not — so a hub.db written by an older version, or one repaired by hand, needs nothing from you. On a SQLite build without FTS5 the same commands fall back to a plain scan of the content tables; results and lines are the same, only the ranking is by date.

## Security notes

- The HTTP/WS server binds to `127.0.0.1` only and requires `Authorization: Bearer <daemon.token>`; the token is generated by `init` with mode `0600`.
- `agy acp --stdio` (and every `git`, `launchctl`, finalizer, monitor-command and script-command child) is spawned with a sanitized environment (`buildSafeAcpEnv`): a copy of the daemon's environment with the hub secret keys (`TELEGRAM_BOT_TOKEN`, `DAEMON_TOKEN`) removed and `PATH` prefixed by the resolved Node `>= 24` bin directory — nothing from `~/.agy-hub/.env` is ever exported into a child process.
- Secret values (`TELEGRAM_BOT_TOKEN`, `DAEMON_TOKEN`, anything in `.env`) are replaced by `[REDACTED]` in logs, chat messages, approval prompts and error outputs.
- Permission policy is enforced through ACP `session/request_permission`: `denyPatterns` are refused outright, `requireApprovalPatterns` pause for a human decision in both Telegram and the terminal, safe reads inside the workspace are auto-allowed. The first answer to a prompt resolves it; duplicate clicks are rejected.
- **Scope of the guardrails (verified live against `agy acp --stdio` 1.5.30):** the hub only sees permission requests the agent actually emits. In the agent's `default` mode it auto-approves file reads/writes inside the workspace and commands its own permission settings classify as safe (e.g. `echo`), so those never reach `denyPatterns`/`requireApprovalPatterns`. Commands outside that allowlist (e.g. `git …`) do emit `session/request_permission` with exactly two options (`allow`/`allow_once`, `deny`/`reject_once`) and a `run_command` tool call whose `rawInput.CommandLine` holds the command; the guardrails evaluate that payload and answer with the matching option id. Tighten the agent's own permission settings if you need every action gated.
- `scripts/verify-live-acp.ts` re-checks this contract against the real binary (`bun run scripts/verify-live-acp.ts`, add `--with-permission` for the guardrail path); `test/fixtures/mock-acp-server.ts` mirrors the same wire shapes so `bun test` stays offline.
- Telegram messages from user ids not in `telegram.allowedUserIds` are ignored.
- This repository must stay free of secrets, private URLs, company names and personal paths; report issues without pasting your `~/.agy-hub/`.

## Development

```bash
bun install
bun test                 # offline: mock ACP stdio server, no live agy/Telegram calls
bun x tsc --noEmit       # strict typecheck
```

CI (`.github/workflows/ci.yml`) runs these gates on every push.

Layout: `src/cli.ts` (entry point, argument parsing, every command), `src/config.ts` (Zod config + `.env` loader), `src/db.ts` (SQLite WAL schema), `src/kanban/` (state machine, worktrees, worker pipelines, dispatcher), `src/acp/` (env resolver, permission policy, `AgyAcpRunner`, `agy usage` spawn), `src/hub/` (system prompt, unified chat orchestrator), `src/channels/` (WS server, Telegram bot, terminal chat), `src/cron/scheduler.ts`, `src/hooks.ts` (lifecycle event hooks), `src/service/launchd.ts`, `src/doctor.ts`, `src/daemon.ts` (wiring), `src/redact.ts` (secret redaction), `src/util.ts`.

Commit messages follow `feat:` / `fix:` / `chore:` / `test:`; never commit with `--no-verify` and never force-push.

## Publishing a release

agy-hub is published as a **public repository built from a clean snapshot**: the private repository, with its full task history, is never pushed. Every release adds one commit and one annotated tag (`v<version>`) to the public repository, and the public history is append-only — nothing is ever rewritten or force-pushed.

**The CHANGELOG comes first.** A release is cut from `"version"` in `package.json`, and the top `## [x.y.z]` heading of [`CHANGELOG.md`](CHANGELOG.md) must name that same version — the publication script refuses otherwise. So bump `version`, write the `CHANGELOG.md` entry (moving things out of `## [Unreleased]`), commit, then run:

```bash
# 1. Release check — a fresh export of HEAD is installed and put through the
#    gates plus `init` + `doctor` in a throwaway home (needs `agy` installed
#    and signed in). Nothing is written inside the checkout.
bun run release:check

# 2. Publish — a clean snapshot of main becomes the next commit + tag on the
#    public remote. Dry run by default: the release is built in a temp
#    directory and a summary is printed (files, bytes, commit and tag ids,
#    the identity); nothing is pushed, the temp directory is kept. A dry
#    run works without a public identity (its summary says a push needs one).
scripts/publish-snapshot.sh --remote <url>            # a release, as a dry run

# A push requires the public identity the release commit and tag are made
# under — the script refuses a push without one (a git-config identity is
# never published). Give it as a flag, or as the environment variable:
scripts/publish-snapshot.sh --remote <url> --push --identity "<Name <email>>"
AGY_HUB_PUBLIC_IDENTITY="<Name <email>>" scripts/publish-snapshot.sh --remote <url> --push

# First publication only, while the public repository is still empty:
scripts/publish-snapshot.sh --remote <url> --init     # dry run
scripts/publish-snapshot.sh --remote <url> --init --push --identity "<Name <email>>"
```

Every run checks that `package.json` `version` and the top `## [x.y.z]` heading of `CHANGELOG.md` agree (it refuses otherwise), installs the snapshot (`bun install --frozen-lockfile`: the Bun package cache or network access to the registry is needed) and runs the hygiene test (`bun test ./test/examples.test.ts`) on the exact bytes that will be published, and makes the commit `agy-hub <version> — <CHANGELOG headline>` and the annotated tag `v<version>`. The headline is the first line of that version's `CHANGELOG.md` section — the lead line before its `###` subsections, a leading `- ` stripped — and falls back to the heading text without its version when the section has no such line. The commit and the tag are made under a **public identity** — `--identity "<Name <email>>"` or the `AGY_HUB_PUBLIC_IDENTITY` environment variable (the flag wins) — and **a push requires it**: `--push` without one is a usage error before anything is built, so no release is ever published under a git-config identity (the author, committer and tagger of the public commit and tag are exactly this identity). A GitHub noreply address (`<ID>+<login>@users.noreply.github.com`) is the way to keep any real email out of the public metadata. The identity is used inside the temp release repository only, is never written to any git config or to the repository, and is named in the dry run's summary. A dry run needs no public identity: it previews the release under your git identity (`user.name` / `user.email`, refused when unset) and its summary carries a note saying a push needs the public one. `--ref <commit | tag | branch>` publishes something other than `main`; `--help` lists everything. This is how a release looks in the public history — one commit and one tag per version, each the complete tree at that version:

```
a1b2c3d (tag: v0.2.0) agy-hub 0.2.0 — Cron failures are reported in chat
9f8e7d6 (tag: v0.1.0) agy-hub 0.1.0 — First public release.
```

A push is never forced: when the remote has moved on, git rejects it and the script reports that (exit 1) instead of overriding anything.

`--init` is used for the first publication only, while the public repository is still empty; leave it out for every later release. The remote URL is given with `--remote` (or the `AGY_HUB_PUBLIC_REMOTE` environment variable) and is never stored in the repository.

## License

[MIT](LICENSE)
