# herald

A Hermes-style personal agent hub for the Antigravity CLI — a Kanban of coding tasks in worktrees, Terminal ↔ Telegram chat, cron, skills and memory.

[![License: MIT](https://img.shields.io/badge/License-MIT-yellow.svg)](LICENSE)
![Platform](https://img.shields.io/badge/platform-macOS%20%7C%20Linux-informational)
![Runtime](https://img.shields.io/badge/source%20runtime-Bun%20%3E%3D%201.4-14133A)
[![Website](https://img.shields.io/badge/Website-GitHub%20Pages-4b8bff)](https://domovikfuture.github.io/antigravity-herald/)

**Website:** [domovikfuture.github.io/antigravity-herald](https://domovikfuture.github.io/antigravity-herald/)

**herald** (formerly agy-hub) turns the [Antigravity CLI](https://antigravity.google) (`agy`) into a 24/7 asynchronous coding assistant and orchestrator that runs as a single local daemon on your machine.

> **Try it in 10 seconds (no logins, tokens, or repos required):**
> ```bash
> brew tap domovikfuture/tap && brew install herald
> herald demo
> ```
> Opens the full Workbench Web UI with sample chat, wave progress bar, worktree diff, quota card, and approval flow backed by an offline mock ACP server.

![herald Workbench demo](docs/assets/herald-demo.gif)

<details>
<summary>Static screenshots (Dark mode, Light mode &amp; Task Detail Drawer with worktree diff)</summary>

![herald Workbench Web UI (Dark mode)](docs/assets/web-ui-dark.png)
![herald Workbench Web UI (Light mode)](docs/assets/web-ui-light.png)
![herald Task Detail Drawer with worktree diff](docs/assets/web-ui-drawer.png)

</details>

One `herald daemon` process per OS user gives you:

- **One unified conversation** — the terminal (`herald chat`), the local Web UI (`herald ui`), and a Telegram DM are synchronized views of the same chat session with your agent.
- **A SQLite Kanban queue with `git worktree` isolation** — queue a task from chat (`herald task create ...`), the daemon checks out an isolated worktree, runs the worker agent, and reports back in chat.
- **Deterministic ACP permission guardrails** — safe reads are auto-allowed, dangerous patterns are denied, and anything in between pauses for an `Approve once` / `Deny` click in Telegram or the terminal. `--dangerously-skip-permissions` is never used.
- **Two execution modes** — `gated` (worker → read-only judge → deterministic finalizer such as "push + open PR") or `single-pass` (the worker codes, verifies, self-reviews and completes the git handoff in one session, saving quota).
- **Zero-cost diff-gated cron monitoring** — a cron job runs a shell command on a schedule and only spins up an agent session when the command's output changes.

```
             ┌────────────── herald daemon (one per OS user) ───────────────┐
 Telegram ──▶│  Telegram bot ─┐                                              │
             │                ├─▶ HubOrchestrator ─▶ agy acp --stdio (chat)  │
 Terminal ──▶│  WS/HTTP 127.0.0.1                                            │
 (herald     │                ─▶ KanbanDispatcher ─▶ worktree ─▶ agy acp    │
  chat)      │                ─▶ CronScheduler ─▶ diff gate ─▶ agy acp      │
 CLI ───────▶│  SQLite (WAL)  config.json · .env · daemon.token             │
 (herald     └──────────────────────────────────────────────────────────────┘
  task ...)                   ~/.herald/
```

The agent talks to the daemon through `agy acp --stdio` ([Agent Client Protocol](https://agentclientprotocol.com), `@agentclientprotocol/sdk`). Everything private — tokens, repository paths, company workflows, tracker hooks — lives in `~/.herald/`, never in this repository.

## Contents

- [Why herald?](#why-herald)
- [Prerequisites](#prerequisites)
- [Install](#install)
- [Quick start](#quick-start)
- [How it works](#how-it-works)
- [CLI reference](#cli-reference)
- [Running as a service (launchd, systemd)](#running-as-a-service-launchd-systemd)
- [Multiple profiles on one Mac](#multiple-profiles-on-one-mac)
- [Configuration reference](#configuration-reference)
- [Custom ACP backends (experimental)](#custom-acp-backends-experimental)
- [Recipes](#recipes)
- [Execution modes: `gated` vs `single-pass`](#execution-modes-gated-vs-single-pass)
- [Custom workflows and `finalizerCommand`](#custom-workflows-and-finalizercommand)
- [Skills](#skills)
- [Cron jobs](#cron-jobs)
- [MCP servers](#mcp-servers)
- [Files and photos](#files-and-photos)
- [Event hooks](#event-hooks)
- [Memory and persona](#memory-and-persona)
- [Search](#search)
- [Troubleshooting & FAQ](#troubleshooting--faq)
- [Security notes](#security-notes)
- [Development](#development)
- [Publishing a release](#publishing-a-release)
- [License](#license)

## Why herald?

| Capability | Raw `agy` CLI | Typical terminal agent | **herald** |
| --- | --- | --- | --- |
| Runs async tasks in isolated `git worktree`s | No | Manual | **Built-in SQLite WAL Kanban + DAG waves** |
| Independent code-review gate before push/PR | No | Manual | **Built-in `gated` mode (worker → read-only judge → finalizer)** |
| Safe permissions (no `--dangerously-skip-permissions`) | Interactive only | Often all-or-nothing | **4 modes + read-only AI supervisor + scoped approvals** |
| Approve / steer from your phone | No | No | **Synchronized Terminal + Web UI + Telegram DM** |
| Zero-cost diff-gated monitoring cron | No | No | **Built-in `CronScheduler` with diff gate** |
| Hosting & privacy | Local | Local or cloud | **100% local-first single binary, zero telemetry** |

## Prerequisites

| Requirement | Why |
| --- | --- |
| **Node `>= 24`** | `agy` and its ACP server refuse to start on older Node; herald picks the newest Node 24+ installed under `~/.nvm/versions/node` (else the newest `node` on `PATH`) and prepends it to `PATH` for every `agy` process and for the background service |
| `agy` CLI installed and signed in (`agy login`) | the agent runtime (`agy acp --stdio`) and `agy usage` (not needed for `herald demo`) |
| A Telegram bot token (optional) | Telegram DM channel; without a token the daemon still serves the terminal chat, Web UI, and Kanban queue |
| [Bun](https://bun.sh) `>= 1.4` *(source/npm dev only)* | **Not required** for Homebrew or prebuilt standalone binaries |

Check the Node version that `agy` will see:

```bash
bun -e 'import("./src/acp/env.ts").then(m => console.log(m.resolveNode24BinDir() ?? "Node >= 24 not found"))'
```

## Install

**Homebrew (macOS and Linux).** The tap `domovikfuture/tap` carries the standalone executable of the latest release for the machine it is installed on; Homebrew verifies the archive against the sha256 the formula records before it unpacks anything. Bun is not needed to run it — the `agy` CLI and Node `>= 24` of the Prerequisites table still are:

```bash
brew tap domovikfuture/tap
brew trust domovikfuture/tap  # required by newer Homebrew for third-party taps
brew install herald
herald --version              # {"name":"antigravity-herald","version":"<version>"}
```

The formula puts the executable in `bin/` and the `examples/` that `herald init` reads in `$(brew --prefix)/share/herald/examples/` — the second place the executable looks for them, so `init` works straight from the Cellar. Homebrew downloads its archives with `curl`, which sets no quarantine attribute, so Gatekeeper does not stop the binary even when the release was published unsigned. `brew upgrade` brings the next release; the service registered by `herald service install` names the installed version's executable, so run `herald service install` again after an upgrade to move the daemon onto the new binary. The tap is updated by every release (see *Publishing a release*).

**One-line installer (macOS and Linux).** Downloads the latest standalone release binary, verifies `SHA256SUMS`, keeps `examples/` alongside it, and symlinks `herald` into `~/.local/bin` (no Homebrew or Bun required):

```bash
curl -fsSL https://raw.githubusercontent.com/domovikfuture/antigravity-herald/main/scripts/install.sh | sh
```

Pass `--dry-run`, `--version <vX.Y.Z>`, `--install-dir <dir>`, or `--bin-dir <dir>` to customize the install (`curl ... | sh -s -- --dry-run`).

**Prebuilt archive.** Every [release](https://github.com/domovikfuture/antigravity-herald/releases) carries the standalone executable for four targets — `herald-darwin-arm64.zip`, `herald-darwin-x64.zip`, `herald-linux-x64.tar.gz` and `herald-linux-arm64.tar.gz`, with `SHA256SUMS` next to them. Each holds the directory `herald-<target>/` (`herald`, `examples/`, `README.md`, `LICENSE`, `CHANGELOG.md`): unpack it anywhere and run the binary from there, `examples/` staying next to it.

```bash
curl -LO https://github.com/domovikfuture/antigravity-herald/releases/download/v<version>/herald-darwin-arm64.zip
curl -LO https://github.com/domovikfuture/antigravity-herald/releases/download/v<version>/SHA256SUMS
shasum -a 256 -c SHA256SUMS --ignore-missing        # checks the archive you downloaded
unzip herald-darwin-arm64.zip
herald-darwin-arm64/herald --version                # {"name":"antigravity-herald","version":"<version>"}
```

On macOS the archive is signed and notarized when the release was built with the Apple signing secrets configured; a release built without them ships the ad-hoc signed binary, and Gatekeeper refuses to start a binary that carries the quarantine attribute a browser puts on its download. Clear it for the binary you just checked: `xattr -d com.apple.quarantine herald-darwin-arm64/herald` (`xattr -dr com.apple.quarantine herald-darwin-arm64` clears the whole directory). Linux and an archive fetched with `curl` need nothing of the kind.

**Linux (systemd user unit).** The Linux archives carry the same binary. `herald service install` registers it as a systemd *user* unit — `~/.config/systemd/user/herald-<profile>.service` (under `$XDG_CONFIG_HOME/systemd/user/` when that variable is set) — started now and at every login, restarted by systemd five seconds after a crash; `herald service status|start|stop|restart|uninstall` wrap `systemctl --user` for it. It needs a running user manager (`systemctl --user status` must answer); on a machine you never log in to, enable lingering for the account first (`loginctl enable-linger "$USER"`), otherwise the unit only runs while a login session is open. The daemon's output goes to the journal (`journalctl --user -u herald-<profile> -f`), not to the `logs/daemon.log` files `herald logs` reads on macOS. The unit is rendered by `herald service print` on any machine (see *Running as a service*).

**npm.** The package `antigravity-herald` is published with every release. It runs the TypeScript source, so Bun stays a requirement: the command is `src/cli.ts` under a `#!/usr/bin/env bun` shebang, and Bun `>= 1.4` ([installation](https://bun.sh/docs/installation)) must be on `PATH` after the install — together with the `agy` CLI and Node `>= 24` of the Prerequisites table:

```bash
npm install -g antigravity-herald
herald --version              # {"name":"antigravity-herald","version":"<version>"}
```

The package carries the CLI (`src/`) with `examples/` next to it and none of the repository (`package.json` `files`), so `herald init` finds its templates, workflows and skills wherever the package manager put the package.

From source:

```bash
git clone https://github.com/domovikfuture/antigravity-herald.git
cd antigravity-herald
bun install
bun link                      # exposes the `herald` binary on your PATH
herald --version              # prints {"name":"antigravity-herald","version":"0.24.0"} (version from package.json)
```

Alternatively run it without linking: `bun run src/cli.ts <command>`.

### Standalone executable (what a prebuilt archive contains)

`scripts/build-binary.sh` (`bun run build:binary`) packs herald into **one self-contained executable** — Bun, the CLI, the daemon and every bundled dependency in a single file, so nothing has to be installed to *run* it (Node `>= 24` and the signed-in `agy` CLI are still what the agent sessions use):

```bash
bun run build:binary                 # -> build/native/{herald, examples/, README.md, LICENSE, CHANGELOG.md}
./build/native/herald --version      # {"name":"antigravity-herald","version":"…"}
# other platforms (built, not run, on your machine):
scripts/build-binary.sh --target bun-linux-x64     # -> build/bun-linux-x64/
```

Keep `examples/` next to the binary: `herald init` reads its templates, workflows and skills from `examples/` beside the executable, then from `../share/herald/examples/` (the Homebrew layout), or from the directory `HERALD_EXAMPLES_DIR` names; every other command works without it, and a missing directory is reported with both expected paths before anything is written. A standalone `herald service install` registers the binary itself as the daemon (`<herald> daemon --home <dir>`), a source install keeps `<bun> run <repo>/src/cli.ts daemon --home <dir>`. On macOS the script signs the binary again ad hoc: Bun appends its payload after the linker signed the Mach-O, so the signature `bun build --compile` emits does not verify and macOS 27 kills the binary at launch (`Killed: 9`). Prebuilt archives for macOS and Linux are built by the release workflow of every release (see *Publishing a release*); build yours from a checkout for any other version.

## Quick start

```bash
# 1. Interactive wizard: profile name, execution mode, WS port, Telegram user id, repositories,
#    optional example config template (personal-direct | work-pr-gated)
herald init

# 2. Put the Telegram bot token into the private env file (already created with mode 0600)
echo 'TELEGRAM_BOT_TOKEN=123456:ABC...' >> ~/.herald/.env

# 3. Install and start the background service (macOS launchd, Linux systemd), then check everything at once
herald service install
herald service status
herald doctor                 # Bun, Node 24, agy acp handshake, config, .env perms, Telegram, hub.db, launchd (systemd on Linux)

# 4. Talk to it (inline scrollback TUI, or open the local Web UI in a browser)
herald chat
herald ui

# 5. Queue a coding task from the terminal (or just ask in chat)
herald task create --project backend --title "Add /health endpoint" --body "GET /health returns 200 {status: ok}"
herald task list

# 6. Inspect and steer: daemon logs, one task's timeline, retry or cancel it
herald logs --lines 200
herald logs --task <id>
herald task retry <id>
herald task cancel <id>
```

Everything non-interactive (for scripts and dotfiles):

```bash
herald init --non-interactive --profile work --mode gated --ws-port 47310 \
  --telegram-user 123456789 --project backend=/Users/me/src/backend
# or start from a shipped example config (examples/work-pr-gated.config.json):
herald init --non-interactive --force --template work-pr-gated --project backend=/Users/me/src/backend
```

## How it works

```
~/.herald/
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

Startup order of `herald daemon`: load config → open SQLite → recover interrupted tasks (`in_progress` / `waiting_approval` → `ready`, with a chat notice) → start the dispatcher → start the loopback HTTP/WS server (`127.0.0.1:<wsPort>`, bearer auth) → start the Telegram long-polling bot (if a token is set) → start the cron scheduler. `SIGINT`/`SIGTERM` trigger a bounded, ordered shutdown.

Task lifecycle: `todo` (waiting on `dependsOn`) → `ready` → `in_progress` → `done` | `failed`, with side states `blocked` (the worker asked a question via `herald task block`), `waiting_approval` (a permission prompt is pending in chat) and `cancelled` (`herald task cancel` from any non-terminal state; `herald task retry` re-queues `failed`/`cancelled`/`blocked`/`done` tasks as `ready`). Quota exhaustion (`429`) parks the task back in `ready` with a backoff instead of failing it. A poll tick that hits a locked database is logged (`dispatcher poll failed`) and retried on the next tick instead of stopping the dispatcher.

## CLI reference

All state-changing and listing commands print JSON to stdout; errors go to stderr as `error: ...` with a non-zero exit code. Pass `--home <dir>` to any command to target a different hub directory (default: `$HERALD_HOME`, then `~/.herald`).

| Command | Description |
| --- | --- |
| `herald init [--non-interactive] [--force] [--profile <name>] [--mode gated\|single-pass] [--ws-port <n>] [--telegram-user <id>]... [--project <slug>=<path>]... [--template personal-direct\|work-pr-gated\|none]` | Create `~/.herald/` (dirs, 0600 `.env`, random `daemon.token`) and a valid `config.json`. Refuses to overwrite an existing `config.json` unless `--force`. `--template` seeds the config from `examples/<name>.config.json` (your flags win; without `--project` the template's example projects are kept) and copies `examples/workflows/*.md` into `workflows/`. The interactive wizard asks for the template last. Every `init` also seeds the example skills from `examples/skills/` into `skills/` when that directory holds no skill yet, and writes `soul.md`, `user.md` and `memory.md` as commented templates (a file that already exists is never touched; see [Memory and persona](#memory-and-persona)). |
| `herald doctor [--json] [--fix] [--network]` | Health check with actionable fixes: Bun >= 1.4, Node >= 24 resolution, `agy` on PATH, a live `agy acp --stdio` initialize + session/new handshake (with geo-block / region, macOS TCC, and active proxy hints), `config.json` validation (**fails** on zero projects because the daemon refuses to start without one, warns on missing project paths, warns on a cron job whose `project` is no longer configured), `.env`/`daemon.token` mode 0600, the `hooks/` directory (ownership, permissions, event names), the persona and memory files (absent / comments-only / over their `memory.*MaxChars` limits, plus every project facts file: unreadable / over `memory.projectMaxChars`), Telegram `getMe` when a token is set, `hub.db` `PRAGMA quick_check`, the login service state — the launchd agent on macOS, the systemd user unit on Linux (`not-installed` / `stopped` / `running` / `loaded-not-running`) — enabled `mcpServers` (`stdio` binaries, bare command warnings, `http`/`sse` checks against the handshake's advertised MCP transport capabilities, `${ENV_VAR}` placeholder status), local voice input (STT backend + microphone recorder), and all 6 configured `models` roles validated against the handshake's `availableModels`. `--fix` creates missing directories, tightens private file and `skills/` permissions (`0700` dirs / `0600` files), migrates legacy force-push and broad `rm -rf /` patterns, and repairs stale launchd/TCC wrappers. `--network` adds active proxy environment variable checks (`HTTP_PROXY`/`HTTPS_PROXY`/`ALL_PROXY`/`NO_PROXY`), local proxy listener/conflict probing, and non-destructive GitHub SSH / `gh auth status` diagnostics. Exit 1 only when a check fails; warnings exit 0. Never prints secrets. |
| `herald voice [status\|setup\|language] [--yes] [--language <auto\|code>] [--prompt <text>] [--clear-prompt]` | Check local STT/recorder status, run the guided installer (on Apple Silicon macOS offers `mlx-whisper` via `uv`/`pipx` and `ffmpeg` via Homebrew), or configure recognition language (`auto` for multilingual or an ISO code like `en`/`ru`) and optional decoder prompt (`--prompt`) to keep English technical terms in English. |
| `herald demo [--port <n>] [--no-open]` | Start an ephemeral offline demo Workbench backed by mock ACP data (no tokens, Telegram, or repositories needed). |
| `herald quickstart [--project-path <dir>] [--no-service] [--no-open] [--force]` | One-step setup: initialize `~/.herald`, detect and register the current repo with `worktreeSetup` and project facts, install the background service, and open the Web UI. |
| `herald uninstall [--purge] [--yes]` | Remove the background service (`launchd`/`systemd`). Pass `--purge --yes` to also delete `<home>`. |
| `herald reload` | Ask the running daemon (`POST /api/reload`) to atomically reload `config.json` (models, projects, MCP servers, and cron jobs) without restarting. Prints the JSON response; exits `1` when the daemon is unreachable or rejects the reload. |
| `herald logs [--task <id>] [--lines <n>] [--json]` | Without `--task`: tail of `logs/daemon.log` and `logs/daemon.err.log` (default 100 lines). With `--task`: the task's event and chat-message timeline from `hub.db`. Every line is secret-redacted. |
| `herald daemon` | Run the daemon in the foreground (what launchd starts). Refuses to start with zero projects (`at least one project is required — run "herald project add ..."`). |
| `herald chat [--plain]` | Interactive terminal client connected to the running daemon; exits `1` when the daemon cannot be reached. On a TTY it opens the inline scrollback TUI (`--plain` or non-TTY uses the legacy readline REPL). Daemon-side slash commands: `/new`, `/stop`, `/usage`, `/status`, `/tasks`, `/task <id>` (`/task_<id>`), `/wave [id]` (`/wave_<id>`), `/skills`, `/loop`, `/search`, `/model`, `/intake`, `/sleep`, `/update` (`/update now` to install & restart safely), `/retro [days]`, `/doctor`; client-side: `/tasks`, `/ui`, `/status`, `/copy`, `/voice`, `/approve <approval-id>`, `/deny <approval-id>` (aliases `/a`, `/d`), `/attach <path>`, `/clear`, `/help` (TUI) and `/exit` (`/quit`, `/q`). |
| `herald ui [--no-open]` | Open the self-contained local Web UI served by the running daemon (`http://127.0.0.1:<wsPort>/`) in your default browser. Checks `GET /health` first (exits `1` if the daemon is down) and passes `daemon.token` via the URL hash fragment (`#token=…`, never printed). With `--no-open`, skips launching the browser and prints the base URL and `<home>/daemon.token` path hint. |
| `herald task create --project <slug\|general> --title "<t>" [--body "<b>"] [--workflow gated\|single-pass] [--complexity normal\|complex\|--complex] [--wave <id>] [--branch <name>] [--priority <n>] [--depends-on <id,id>]` | Queue a task. Use a configured project slug or `general` for non-git tasks (`single-pass`, no worktree). Pass `--branch <name>` to pin an explicit git branch instead of the default `herald/<taskId>` (rejects empty values and default-looking `main`/`master` names). |
| `herald wave create --id <id> --file <path\|->` / `list` / `show <id>` / `cancel <id>` | Atomically create, inspect, or cancel a dependency DAG wave (resolves symbolic `dependsOn` keys and rejects cycles). |
| `herald worktree list [--project <slug>] [--json]` / `prune [--dry-run] [--all] [--force] [--delete-branches] [--project <slug>] [--json]` | Inspect or safely prune clean pushed/merged worktrees under `<repo>/.worktrees/`. Captures a redacted diff snapshot in SQLite before removing each task worktree. |
| `herald project onboard <slug> [--write] [--force] [--json]` | Inspect a repo (read-only; never reads `.env*` contents) to suggest `worktreeSetup` and concise project facts. |
| `herald task list [--status <s>] [--project <slug>]` | List tasks (JSON array). |
| `herald task show <id>` | One task with its event log. |
| `herald task complete\|done <id> [--summary "<text>"] [--pr <url>]` | Manually mark any non-terminal task `done`, optionally link a PR/MR URL, cancel its pending approvals, and promote ready dependents. |
| `herald task retry <id> [--feedback "<text\|->" \| --feedback-file <path>]` | Move a `failed`, `cancelled`, `blocked` or `done` task back to `ready`, clearing the previous session/error/result; optional `--feedback` (`-` reads stdin) or `--feedback-file` is appended verbatim to instructions and logged on the `retried` event. |
| `herald task cancel <id>` | Move a `todo`/`ready`/`in_progress`/`waiting_approval`/`blocked` task to `cancelled` and cancel its pending approvals. A worker already running it stops at the end of its current turn. |
| `herald task block <id> --question "<q>"` | Mark a task `blocked` with a question; the worker session is released and the question is posted to chat. |
| `herald task unblock <id> --answer "<a>"` | Answer a blocked task; it returns to `ready` and resumes. |
| `herald task approve <approval-id>` / `herald task deny <approval-id>` | Resolve a pending permission prompt from the terminal (routed to the daemon over the local HTTP API; needs a running daemon). `<approval-id>` is the id printed by the `🔐 APPROVAL REQUIRED` prompt in `herald chat` / the Telegram approval message (`ID: …`), never the task id. |
| `herald project add <slug> --path <dir> [--name <n>] [--default-branch <b>] [--workflow-file <f>] [--group <g>] [--discover-subrepos] [--json]` | Register a repository in `config.json` without touching other keys. With `--discover-subrepos` (or automatically when `<dir>` is not a git repo itself but contains immediate child git repos), registers each child repo as `<slug>-<subdir>` with `group: <slug>` preserving each repo's real default branch and prints a summary table (`--json` emits JSON). |
| `herald project list [--group <g>] [--json]` | List configured projects (aligned table with `GROUP` column on a TTY, JSON array when piped or with `--json`; pass `--group <g>` to filter by umbrella group). |
| `herald cron add --id <id> (--cron "<expr>" [--timezone <tz>] \| --interval <N[s\|m\|h\|d]>) (--prompt "<text>" \| --monitor-command "<cmd>" [--prompt "<text>"] \| --script-command "<cmd>") [--deliver <mode>] [--paused] [--project <slug>]` | Add a job without editing `config.json` by hand. The id must match `[a-z0-9][a-z0-9._-]*` and be unique; an interval is `30s`, `10m`, `2h` or `1d`. `--monitor-command` may carry a `--prompt` (the agent instruction for the changed-output turn); `--script-command` stands alone. The file is rewritten atomically (validated **before** the rename, so a rejected job leaves it untouched), the job is printed as JSON, then the running daemon is asked to hot-reload its cron jobs — a job added while the daemon runs is scheduled without a restart. Every failure of that reload is a note, never an error: `note: daemon not running — the change applies on its next start`. `--project <slug>` names a configured project whose facts reach every prompt run of the job ([Cron jobs](#cron-jobs)). |
| `herald cron remove <id>` \| `herald cron pause <id>` \| `herald cron resume <id>` | Remove a job or toggle its `paused` flag — same atomic rewrite and best-effort reload. `pause` keeps the job (and its `cron_state` history) listed but unscheduled; `resume` schedules it again and persists its next run. |
| `herald cron list` | Job definitions with their `kind` (`prompt` \| `monitor` \| `script`), `paused` flag, `project` (when set), last run, status and next run. |
| `herald cron run <id>` | Trigger one cron job immediately (same code path as the scheduler). A `paused` job answers `skipped`. |
| `herald mcp serve` | Run Herald as a zero-dependency stdio MCP server exposing tasks, waves, memory search, and quota usage to external IDE agents (Cursor, Claude Code, Antigravity, Windsurf). Proxies to the running local daemon via `daemon.token`. |
| `herald mcp list [--project <slug>] [--json]` | List configured MCP servers (effective merged view when `--project` is passed), showing transport, enabled state, roles, target command/URL, and `${VAR}` placeholder status (`set` / `missing` / `blocked`) without secret values. |
| `herald mcp add <name> --transport stdio --command <cmd> [--arg <a>]... [--env KEY=VAL]... [--role hub\|worker\|judge]... [--project <slug>] [--disabled]` | Add a `stdio` MCP server to `config.json` (profile-level, or under `projects[].mcpServers` with `--project`). Default roles: `hub`, `worker`. Warns on non-absolute commands and secret-like literal values; rejects blocked hub secret placeholders (`${TELEGRAM_BOT_TOKEN}`, `${DAEMON_TOKEN}`). Refused under `HERALD_ROLE=worker\|judge\|reflector\|curator`. |
| `herald mcp add <name> --transport http\|sse --url <url> [--header "Name: Value"]... [--role hub\|worker\|judge]... [--project <slug>] [--disabled]` | Add an `http` or `sse` MCP server (`http://` or `https://` URL). Accepts `"Name: Value"` or `"Name=Value"` headers. Warns on `sse` (not advertised by `agy acp --stdio` by default). Refused under `HERALD_ROLE=worker\|judge\|reflector\|curator`. |
| `herald mcp remove <name> [--project <slug>]` | Remove an MCP server definition from profile or project `mcpServers` in `config.json` (atomic rewrite). Restart the daemon for changes to take effect. |
| `herald mcp enable\|disable <name> [--project <slug>]` | Toggle `enabled` on an MCP server (with `--project`, creates a project-level override cloning the profile entry when overriding a profile server). Restart the daemon for changes to take effect. |
| `herald permissions list [--project <slug>] [--json]` | Show effective guardrails (merged with `projects[].guardrails` when `--project` is passed): `mode`, `sandbox`, `allowedReadPaths`, `allowCommandPatterns`, `mcpPolicy`, `requireApprovalPatterns`, and `denyPatterns`. |
| `herald permissions audit [--task <id>] [--limit <n>] [--json]` | Show recent AI Supervisor verdicts (`allow` / `deny` / `escalate`) and human approval resolutions from `hub.db` (redacted, newest first). Read-only. |
| `herald permissions set-mode <auto\|workspace\|supervised-shell\|strict> [--project <slug>]` | Set the guardrails mode at profile or project level (atomic rewrite + best-effort reload). Refused under `HERALD_ROLE=worker\|judge\|reflector\|curator`. |
| `herald permissions set-sandbox <off\|os> [--project <slug>]` | Enable or disable the OS-level worker sandbox (`sandbox-exec` / `bwrap`) at profile or project level (monotonic merge; atomic rewrite + best-effort reload). Refused under hub roles. |
| `herald permissions allow-path\|remove-path <path> [--project <slug>]` | Add or remove a read-only outside-workspace directory in `allowedReadPaths` (never bypasses write/execute tools or symlinks escaping the allowed directory). Refused under hub roles. |
| `herald permissions allow-cmd\|remove-cmd <regex> [--project <slug>]` | Add or remove a shell allowlist regex in `allowCommandPatterns` (validated as a RegExp; never bypasses `denyPatterns`, `requireApprovalPatterns`, or shell chaining). Refused under hub roles. |
| `herald permissions mcp <key> <allow\|ask\|deny> [--project <slug>]` | Set an MCP policy rule for `<server>:<tool>`, `<server>`, or `*` (evaluated after `denyPatterns` and `requireApprovalPatterns`). Refused under hub roles. |
| `herald stats [--days <1..90>] [--json]` | Print operational analytics directly from `hub.db` (completed/failed/blocked tasks, PRs, judge first-pass rate, avg/median duration, daily budget usage, per-project and per-model breakdown). Works offline without the daemon. |
| `herald retro [--days <1..90>] [--json]` | Print an operational self-audit retrospective over `hub.db` and optional `logs/daemon.log` / `daemon.err.log` (default `7` days): task outcomes with average/median/longest durations, approval friction by channel (`telegram`/`cli`/`timeout`/`cancelled`) with total & median human wait time, top repeated escalation patterns and AI Supervisor reasons with concrete guardrail suggestions, and provider/runtime health (quota, geo-block, auth errors, daemon restarts, webhook error bursts). Works offline with secrets redacted. |
| `herald webhooks test [--json]` | Send a test notification to configured Slack/Discord webhooks (ignoring `webhookEvents` filtering). |
| `herald update [--json]` | Check npm for a newer `antigravity-herald` release (or emit JSON with `--json`). |
| `herald upgrade [--check] [--dry-run] [--force] [--no-restart] [--target-version <v>] [--json]` | Upgrade Homebrew (`HOMEBREW_NO_INSTALL_CLEANUP=1` so sibling profiles keep running) or standalone release installs (verifying `SHA256SUMS` before swap), write `~/.herald/upgrade-pending.json` for post-restart confirmation, and reload the login service safely (`kickstart -k` when the launchd plist is unchanged) unless `--no-restart` is passed. Refuses source checkouts and non-operator `HERALD_ROLE`. |
| `herald backup [output-path] [--stdout] [--json]` | Export a portable, secret-free JSON backup bundle (SHA-256 per file; inline Slack/Discord webhook URLs and `.env` secrets scrubbed; excludes `.env*`, `daemon.token`, `hub.db*`, logs, media, symlinks). Refused under non-operator `HERALD_ROLE`. |
| `herald restore <file> [--force] [--dry-run] [--json]` | Verify SHA-256 checksums and restore a portable backup bundle into the hub home. Rejects unsafe/forbidden paths, refuses overwrites without `--force`, and refuses non-operator `HERALD_ROLE`. |
| `herald task show <id> --markdown` | Render a concise PR/standup Markdown summary for a single task (metadata, judge rounds, attempts table, commits, summary/error). |
| `herald wave report <id> [--json]` | Render a Markdown progress table and blocked/failed notes for a wave (or structured JSON with `--json`). |
| `herald memory show [--file soul\|user\|memory] [--project <slug>]` | Print `soul.md` (persona), `user.md` and `memory.md` — each with a header line `<file>  <chars>/<limit> chars (memory.<key>)` and its state (`comments only`, `over the limit`), then the file text; `--file` prints one file. Comments (`<!-- … -->`) never count. One line per **existing** project facts file (`projects/<slug>/memory.md  <chars>/<limit> chars (memory.projectMaxChars)`) follows; `--project <slug>` prints that project's file alone. |
| `herald memory add "<fact>" [--to user\|memory] [--project <slug>]` | Append `- <fact>` as a new entry to `user.md` or `memory.md` (default: `memory.md`), or with `--project <slug>` to `~/.herald/projects/<slug>/memory.md` — the project's facts file, created from a commented template (0600, directories made) by the first fact; rewritten atomically. Refuses an empty fact, an exact duplicate (`error: already saved: …`) and an entry that would push the file over its limit — `memory.*MaxChars`, `memory.projectMaxChars` for a project file — (`error: adding it would make … exceed its limit (…)`, exit 1, file untouched); a file that cannot be read is refused too (`error: cannot read …`), never replaced. Prints `saved to <file> (<chars>/<limit> chars)`. `--file` picks a file for `show` and `path` only: on the write verbs — `add`, `patch` and `remove` — it is a usage error (`error: --file cannot be combined with <verb>`, exit 1, nothing written); the file is picked with `--to`. Refused under `HERALD_ROLE=worker\|judge\|reflector\|curator`. |
| `herald memory patch "<old>" --with "<new>" [--to user\|memory] [--project <slug>]` | Correct one entry of `user.md` or `memory.md` (default: `memory.md`, or the project's facts file with `--project`) in place: the one entry line whose visible text contains `<old>` is rewritten as `- <new>` (a closed inline comment on that line is dropped, one that continues on the next lines stays; comment blocks, blank lines and every other entry stay), atomically. Exit 1 with the file untouched when no entry contains `<old>` (`error: no entry containing "<old>" in <file>`), when two or more do (`error: ambiguous: <n> entries contain "<old>" — name a longer span`), when `<new>` is already an entry (`error: already saved: <new>`), when the result would exceed the file's limit (`error: patching it would make … exceed its limit (…)`) or when `--with` is missing. Prints `patched <file>: "<old>" → "<new>" (<chars>/<limit> chars)`. Refused under a hub role like `add`, and `--file` is a usage error here as on every write verb. |
| `herald memory remove "<substring>" [--to user\|memory] [--project <slug>]` | Remove every entry line containing the substring from `user.md`, `memory.md` or the project's facts file (comments and blank lines stay); exit 1 when nothing matches. Prints `removed <n> entries from <file> (…)`. Refused under a hub role like `add`, and `--file` is a usage error here as on every write verb. |
| `herald memory consolidate [--to user\|memory] [--project <slug>] [--dry-run]` | Make room in a full fact file — `user.md` or `memory.md` (default: `memory.md`), or a project's facts file with `--project`. One read-only **agy** session (`models.curator` under `HERALD_ROLE=curator`, cwd = the hub home, no tools, bounded by `memory.consolidateTimeoutSec`) proposes a shorter entry list (overlapping entries merged, verbose ones reworded, nothing still true dropped); the CLI validates the proposal with deterministic rules — the `<<<MEMORY … MEMORY>>>` markers, one `- ` entry per line, at least one entry, within the limit, different from the current text, no more entries than before, no repeated entry, no secret — and only then backs the file up, writes the `memory_consolidate` ledger entry and rewrites the file atomically. Prints `consolidated <file>: <before> → <after> chars (<limit>), entries <n1> → <n2>, backup <ledger-id>`; `--dry-run` prints `would consolidate <file>: …` and writes nothing. Exit 1 with the file untouched on every refusal (`nothing to consolidate`, `consolidate: session failed: …`, `consolidate: <step> failed: …`, or the broken rule); `--to soul` is refused (`consolidate works on entry files`), `--to` cannot be combined with `--project`, and `--file` is a usage error too (`--file cannot be combined with consolidate` — the file is picked with `--to`, never silently ignored). Undo with `herald skill rollback memory/<kind> --entry <ledger-id>`. Refused under a hub role like `add`. |
| `herald memory path [--file soul\|user\|memory] [--project <slug>]` | Print the three file paths (`<kind>: <path>` per line), just the path of the `--file` one, or of the project's facts file with `--project <slug>` (handy in shell: `$EDITOR "$(herald memory path --file soul)"`). |
| `herald memory import --from-hermes [--hermes-profile <name>] [--to project:<slug>] [--dry-run]` | Merge Hermes' memory into the fact files — nothing is ever overwritten. Reads `USER.md` and `MEMORY.md` from `~/.hermes/memories` (or `~/.hermes/profiles/<name>/memories` with `--hermes-profile <name>`; Hermes joins entries with `§` lines) and appends every entry in source order as one `- <entry>` through the same limit, duplicate and atomic-write rules as `memory add`: `USER.md` → `user.md`, `MEMORY.md` → `memory.md`, or with `--to project:<slug>` → that project's facts file (created from its template when absent; `USER.md` still goes to `user.md`). An entry the file already holds (case, whitespace, bullet and trailing dot ignored, containment either way) is skipped; the first entry that would push the file over its limit stops that file's import and the rest is listed as `not added`, while the other file still imports. Each changed file gets a single-file backup and one `import` ledger entry, so `herald skill rollback memory/<kind> --entry <ledger-id>` restores the pre-import text byte-for-byte. Prints one line per target — `imported into <file>: <n> added (<before> → <after> chars of <limit>), duplicates <n>, not added <n> — from <source>, ledger <id>`, then `  + <entry>` per landed entry and `  not added: <entry>` per refused one; `--dry-run` prints `would import into <file>: …`, writes nothing and predicts the exit code. Exit 0 when everything landed or was a duplicate; exit 1 when something was not imported (the limit — the error names the `memory consolidate` command) or a source file is missing (`error: Hermes memory file not found: <path>`). Refused under a hub role like `add`; `--project` is a usage error here (the target is `--to project:<slug>`). |
| `herald memory export --to-dir <dir> [--project <slug>] [--force]` | Write the fact files in Hermes' format for `~/.hermes/memories/`: `user.md` → `<dir>/USER.md`, `memory.md` → `<dir>/MEMORY.md`, and with `--project <slug>` that project's facts file → `<dir>/<slug>/MEMORY.md` — entries comment-stripped and joined by `§` lines (a file with no entries is not written). Never overwrites an existing file without `--force` (exit 1, nothing written: `error: <path> exists — pass --force to overwrite` for each file that is there, `<file> → <path> not written: the export was refused (pass --force to overwrite)` for the rest); a file over Hermes' budget (USER.md 1375, MEMORY.md 2200 chars) gets `warning: <path> is <n> chars, over Hermes' budget of <budget> — …` and is still written. Prints `exported <file> → <path> (<n> entries, <chars> chars)` per file. Hermes has no import command — copy the exported files into `~/.hermes/memories/`. Refused under a hub role like `add`. |
| `herald search "<query>" [--limit 20] [--tasks\|--chat\|--facts] [--since <YYYY-MM-DD>] [--json]` | Full-text search over tasks (title, body, result summary, error) and chat history, best match first (FTS5 `bm25`); `--facts` scans the memory files instead — `user.md`, `memory.md` and every configured project's facts file, one line per hit `facts  <id>  <title>  ·  <excerpt>` (ids `user#<n>` / `memory#<n>` / `project/<slug>#<n>`, needs no `hub.db`). One line per hit — `<date>  task  <id>  <status>  <title>  ·  <excerpt>` or `<date>  chat  <role> <source> [<task id>]  ·  <excerpt>`; `No hits for "<query>".` when nothing matches. Every word of the query must appear; `--tasks` / `--chat` / `--facts` narrow the kinds (exclusive together), `--since` keeps hits from that date on (not facts: entries carry no date), `--json` prints `{ query, hits }` (facts rows `{ kind, id, title, excerpt }`). Exit 1 for a query without words (`error: search: empty query`) or, without `--facts`, a hub home without `hub.db`. See [Search](#search). |
| `herald send "<text>" [--ask] [--json]` | Post a notice to the running daemon's chat **without a model turn**: the text lands as a system message in `herald chat` and in Telegram (when the bot is configured) — e.g. `herald send "deploy done"` from a deploy script. `--ask` posts the text as a user turn instead (`POST /api/messages`, the agent answers). Prints `sent: message <id>` (`(queued <n>)` with `--ask`); exit `1` with `error: daemon is not running (try: herald service start)` when the daemon is down. `MEDIA:` lines are never honoured. |
| `herald skill list [--scope profile\|project\|repo] [--project <slug>] [--json]` | List every skill the hub has learned (including shadowed and disabled ones) as `scope  name  description`; `--json` returns full records plus loading problems. `--project` (or `$HERALD_PROJECT`) selects the project tier. |
| `herald skill show <name> [--project <slug>]` | Print a skill's full `SKILL.md` plus its supporting files with absolute paths; records a `view` telemetry event. Resolution: `--project` > `$HERALD_PROJECT` > repo tier from the current directory > profile. |
| `herald skill validate [--project <slug>] [--json]` | Validate every skill (frontmatter, name, description, size, ambiguity) and the usage telemetry; prints `code — dir — fix` per problem and exits `1` when anything is broken. |
| `herald skill log [--lines <n>]` | Tail the skill ledger — every learned change with actor, action and backup reference (default 100 lines, oldest first). |
| `herald skill create --name <n> --description "<Use when …>" (--file <path> \| --stdin) [--scope profile\|project --project <slug>]` | Create a skill from a Markdown body in the profile tier (or a project tier with `--scope project --project`); prints `created <scope>/<name> (ledger <id>)`. Refused under `HERALD_ROLE=worker\|judge\|reflector\|curator`. |
| `herald skill patch <name> (--file <path> \| --stdin) [--mode append\|replace-section --heading "<h>"] [--scope profile\|project --project <slug>]` | Append text to an existing skill or replace one heading section; the previous state is snapshotted to `.backups/` first. |
| `herald skill enable\|disable <name> [--scope profile\|project --project <slug>]` | Toggle the skill in `skills.disabled` in `config.json` (repo skills cannot be disabled here). |
| `herald skill move <name> --to profile \| --to project:<slug>` | Move a hub skill between the profile tier and a project tier (byte-identical copy with its supporting files, source removed, ledger `move`). |
| `herald skill export <name> --to-repo <slug> \| --to-dir <path> [--force]` | Copy a hub skill into `<project>/.agents/skills/<name>/` or into `<path>/<name>/` (a `--to-dir` whose last component already is the skill name is used as is, handy for `~/.hermes/skills/<category>/<name>`). Never overwrites without `--force`; a forced overwrite snapshots the previous copy into `~/.herald/skills/.backups/` first. Never runs git; `--to-repo` is refused when `projects[].skillsRepo` is `off`. |
| `herald skill import --from <path> [--all] [--force] [--dry-run] [--scope profile\|project --project <slug>] [--shorten-description]` | Copy skills from a Hermes skills directory — one skill dir, a flat skills root or `skills/<category>/<name>/` (two levels at most) — into the profile tier (or a project tier). `--from` defaults to `~/.hermes/skills`, and that path needs `--all`. Every copy goes through the skill pipeline (redaction, `skills.forbiddenPatterns`, the loader's validation; the frontmatter is kept as is). One line per skill — `imported` or `skipped (exists \| invalid: <code> \| no SKILL.md)` — then `<n> imported, <m> skipped`; `--dry-run` prints `would import` lines and writes nothing; a real run that imports nothing exits `1`. See [Using Hermes skills in herald](#using-hermes-skills-in-herald). |
| `herald skill proposals list [--json] \| apply <id> \| drop <id>` | Lessons stored in propose mode: list them, apply one as the user, or drop it. |
| `herald skill rollback <name> [--entry <ledger-id>] [--scope profile\|project --project <slug>]` | Restore the newest snapshot of a skill (or the one named by a ledger entry); the current state is snapshotted first, so a rollback can itself be rolled back. For a memory fact file `<name>` is `memory/<kind>` (`memory/user`, `memory/memory`, `memory/project/<slug>`): the same command undoes a `memory consolidate`, restoring the previous text byte-for-byte. |
| `herald curator status` | Curator report: enabled / paused, last and next sweep, the stale skills (`<id> <n>d inactive [pinned] [user-created] [to archive]`) and the archived ones. |
| `herald curator usage` | Telemetry per skill: views, patches, state, last activity, `pinned` / `agent` / `user` / `absorbed into <id>`. |
| `herald curator run [--no-consolidate]` | Run a sweep now (same lock as the daemon's sweep): archives agent-created, unpinned skills idle for more than `archiveAfterDays`, then one consolidation session unless `--no-consolidate`; exit 1 when a skill could not be archived. |
| `herald curator pause` \| `herald curator resume` | Stop / restart the automatic sweeps (`~/.herald/skills/.curator.json`); `run` keeps working while paused. |
| `herald curator pin <name>` \| `herald curator unpin <name>` | Exempt a skill from every curator transition (archive, absorption) / lift the exemption; ledger `pin` / `unpin`. |
| `herald curator archive <name>` \| `herald curator restore <name> [--project <slug>]` | Archive a hub skill by hand (backup first; a pinned skill is refused) or move an archived one back. |
| `herald curator prune` | Delete `.backups` entries older than 30 days — the only deletion anywhere. |
| `herald usage` | Run `agy usage` and print the (redacted) quota report. |
| `herald service install\|uninstall\|start\|stop\|restart\|status\|print [--init launchd\|systemd]` | Manage the login service for this profile — the macOS launchd agent or the Linux systemd user unit, the platform's own by default (see below); `print` renders the plist or unit `install` would write without writing anything. |

Every `memory` verb takes `--project <slug>` to work on that project's facts file instead of the global ones (see [Project facts](#memory-and-persona)): the slug must be configured (`config.json` → `projects[].slug`), otherwise `error: unknown project "<slug>" (configured: a, b)`, exit 1. `--project` stands alone — with `--file` or `--to` it is a usage error — and the role guard covers it: workers, judges, the reflector and the curator never write facts. The two exceptions name a project their own way: `memory export --project <slug>` adds that project's facts file to the export, and `memory import` takes `--to project:<slug>` (a plain `--project` is a usage error there, so a project import never lands in `memory.md` by mistake).

### Terminal TUI and local Web UI

On an interactive TTY, `herald chat` launches an **inline scrollback TUI** (zero alternate screen, zero mouse tracking) with a synchronized bottom live dock — keeping native trackpad/mouse-wheel scrolling and native text selection in your terminal scrollback. Pass `--plain` (or pipe stdin/stdout) to use the legacy readline REPL instead.

- **Arctic Slate & Indigo theme & Hermes-style welcome banner**: starts with a two-column Hermes-style banner showing the `herald` wordmark, version/profile/mode, hub and worker models, loaded skills count, projects, Telegram status, and active worker summary. Colors adapt automatically to 24-bit truecolor, 256-color, or 16-color terminals, and drop to plain monochrome when `NO_COLOR` is set or `TERM=dumb`.
- **Multi-line composer**: supports `Shift+Enter` (via Kitty keyboard protocol and xterm `modifyOtherKeys`), `Alt+Enter`, `Ctrl+J`, and `\`+`Enter` line continuation (for macOS Terminal.app and terminals that do not distinguish `Shift+Enter`), plus bracketed paste without auto-sending each line.
- **Tool call tree & `Ctrl+O`**: tool calls render with status icons and per-tool elapsed durations; turns with more than 3 tool calls collapse to a summary line and `Ctrl+O` toggles full tool call details.
- **Interactive bordered Approval Card**: when a permission prompt is pending and the composer is empty, a rounded bordered approval card appears in the dock showing the reason (and suggested rule when safe). Choose with `↑`/`↓` + `Enter`: `1`/`y` approve once, `2`/`s` allow for session, `3`/`a` always allow (when a safe rule is suggested), or `4`/`n`/`Esc` deny. Without a suggested rule it stays a 2-row `Approve once` / `Deny` card (`Alt+Y` / `Alt+N` also work as secondary shortcuts). `/approve <id> [--session\|--always]` supports scoped approval from the composer too.
- **Interactive `/` slash palette**: typing `/` opens a live command palette with descriptions (`↑`/`↓` to select, `Tab` to autocomplete, `Enter` to run or fill arguments, `Esc` to dismiss).

| Key | Action |
| --- | --- |
| `Enter` | Send the draft (or confirm the active approval card / `/` palette entry) |
| `Shift+Enter`, `Alt+Enter`, `Ctrl+J`, `\`+`Enter` | Insert a newline in the multi-line editor (`\`+`Enter` works in macOS Terminal.app) |
| Bracketed paste | Inserted into the draft without auto-sending each line |
| `Tab` | Autocomplete slash commands in the `/` palette |
| `↑` / `↓` | Navigate the approval card, `/` palette, line cursor, or input history |
| `1` / `y`, `2` / `s`, `3` / `a`, `4` / `n` / `Esc` | When the approval card is active: approve once (`1`/`y`), allow for session (`2`/`s`), always allow (`3`/`a`, only when a safe rule is suggested), or deny (`n`/`Esc`; `2` without a rule, `4` with a rule). `Esc` also dismisses the `/` palette |
| `Alt+Y` / `Alt+N` | Secondary shortcuts to approve once / deny the active permission prompt |
| `Ctrl+O` | Expand or collapse tool call details and elapsed durations |
| `Ctrl+A` / `Ctrl+E` | Jump to start / end of line |
| `Ctrl+K` / `Ctrl+U` / `Ctrl+W` | Kill to end of line / clear line / delete previous word |
| `Ctrl+L` | Clear screen and reprint the banner (preserving active turn output) |
| `Ctrl+C` | Clear the current draft; press again on an empty draft to exit |
| `Ctrl+D` | Exit when the draft is empty |

TUI slash commands include all daemon commands (`/new`, `/stop`, `/usage`, `/status`, `/tasks`, `/task`, `/wave`, `/skills`, `/loop`, `/search`, `/model`, `/intake`, `/sleep`, `/update` — checks for updates, or `/update now` to install & restart via `POST /api/upgrade`, `/retro [days]` — secret-redacted operational retrospective over `hub.db` and daemon logs, `/doctor` — lightweight non-blocking environment and daemon health summary) and local client commands (`/tasks` instant Kanban summary, `/ui` open the Web UI in your browser, `/status` live daemon & board banner, `/copy` copy the last assistant reply to the clipboard, `/clear` clear screen & reprint banner, `/approve` / `/a`, `/deny` / `/d`, `/attach`, `/help`, `/exit` / `/quit` / `/q`).

`herald ui [--no-open]` opens the embedded, zero-dependency local Web UI served offline by `herald daemon` at `http://127.0.0.1:<wsPort>/` (Chat + Kanban workspace with live WebSocket streaming and permission approvals):

- Checks `GET http://127.0.0.1:<wsPort>/health` first; if the daemon is unreachable or unhealthy, exits `1` with `error: daemon is not running (try: herald service start)`.
- Opens the browser with the bearer token in the URL hash fragment (`#token=…`) via `open` (macOS) or `xdg-open` (Linux). The token is never printed to stdout or stderr, and the page scrubs `#token=` from the address bar immediately into `sessionStorage`.
- With `--no-open` (or when no browser opener is available), prints `Web UI: http://127.0.0.1:<wsPort>/` and the `<home>/daemon.token` path so you can paste the token on the unlock screen manually.
- **Web UI v2 workspace**: Arctic Slate & Indigo styling with a collapsible Hermes-style overview card (models, skills count, projects, Telegram state, and live active worker status), clean message bubbles without `You`/`Herald` labels, full Markdown pipe table rendering, an interactive `/` command popover covering the 7 daemon commands plus `/help`, `waiting_approval` tasks grouped under **Needs Attention**, instant debounced Kanban board sync on WebSocket task/approval events, and a ticking active worker elapsed timer.

## Running as a service (launchd, systemd)

On macOS herald runs as a launchd user agent; on Linux as a systemd user unit (next section). The verbs, flags and JSON are the same.

```bash
herald service install     # writes ~/Library/LaunchAgents/com.herald.<profile>.plist and bootstraps it
herald service status      # { "state": "running", "installed": true, "loaded": true, "running": true, "pid": 1234 }
herald service stop        # launchctl bootout: the daemon stops and stays installed ("state": "stopped")
herald service start       # kickstart when loaded, bootstrap again after a stop
herald service restart     # kickstart -k when loaded, bootstrap when stopped
herald service uninstall   # boots out and removes the plist
herald service print       # the plist `install` would write, on stdout — nothing is written
```

`state` is one of `not-installed` (no plist), `stopped` (plist on disk, not loaded in launchd), `running` (loaded with a live pid) or `loaded-not-running` (loaded but the process exited; check `herald logs`). `herald doctor` reports the same distinction.

The generated plist:

- Label `com.herald.<profile>` (unsafe characters are replaced by `-`).
- `ProgramArguments`: a source install runs `<bun> run <repo>/src/cli.ts daemon --home <hub home>` — the absolute path of the checkout you ran `install` from, so re-run `install` after moving it; a standalone executable runs itself, `<herald> daemon --home <hub home>` — under Homebrew that is the path inside the Cellar of the installed version, so run `install` again after `brew upgrade`. `--bun <path>` and `--cli <path>` override the two paths of a source install.
- `EnvironmentVariables`: `HERALD_HOME` and a `PATH` that starts with the resolved Node `>= 24` bin directory, followed by sane defaults and automatically discovered `agy` and `herald` bin directories (e.g. `~/.local/bin`, plus the standalone executable's directory) — deduplicated, so `agy acp --stdio` and `herald` subcommands work without a login shell.
- `KeepAlive` and `RunAtLoad` are `true`: the daemon starts at login and is restarted after a crash.
- `StandardOutPath` / `StandardErrorPath`: `~/.herald/logs/daemon.log` and `daemon.err.log` (read them with `herald logs`).
- The plist contains no tokens. Secrets stay in `~/.herald/.env` and `daemon.token`.

`herald service print [--profile <p>] [--init launchd|systemd]` takes the same `--bun`, `--cli` and `--path <dir>` flags as `install` and prints exactly the plist or unit `install` would write to stdout (exit 1 with `error: --init must be launchd or systemd` for any other `--init` value). It needs no running launchd or systemd, no hub home and no config.json with `--profile`, so it is the way to review or diff a service definition; it writes nothing under either home.
### Linux: the systemd user unit

On Linux the same verbs manage a systemd **user** unit — the default there, and `--init systemd` selects it anywhere:

```bash
herald service install     # writes ~/.config/systemd/user/herald-<profile>.service, daemon-reloads, enables --now
herald service status      # { "state": "running", "installed": true, "loaded": true, "running": true, "pid": 1234, "enabled": true }
herald service stop        # systemctl --user stop: the daemon stops and stays installed ("state": "stopped")
herald service start       # systemctl --user start
herald service restart     # systemctl --user restart
herald service uninstall   # disable --now, removes the unit file, daemon-reload
herald service print       # the unit `install` would write, on stdout — nothing is written
```

The unit file lives at `$XDG_CONFIG_HOME/systemd/user/herald-<profile>.service` (default `~/.config/systemd/user/`; the profile is sanitised like the launchd label):

```ini
[Unit]
Description=herald daemon (profile: <profile>)
After=network-online.target
Wants=network-online.target

[Service]
ExecStart=<program> <args…>            # the standalone binary or <bun> run <cli.ts> daemon --home <dir>, as for the plist
Environment=PATH=<dir of the program>:<Node >= 24 bin dir>:/usr/local/bin:/usr/bin:/bin
Restart=on-failure
RestartSec=5

[Install]
WantedBy=default.target
```

`--path <dir>` entries are appended to that `PATH` (along with the automatically discovered `agy` and `herald` bin directories, e.g. `~/.local/bin`, deduplicated); `ExecStart` tokens follow systemd's quoting rules (whitespace and shell meta characters quoted, `$` and `%` escaped), so a hub home with spaces survives. `state` means the same four values as on macOS, with `loaded` true for every unit state other than `inactive` and `unknown`: a unit that failed or is in the `Restart=on-failure` restart loop (`failed`, `activating`) reports `loaded-not-running`, and `status` also prints `enabled` and the raw `activeState`. `install` restarts a daemon that was already running onto the new unit and exits 1 (after the JSON summary) when that restart fails. `herald doctor` runs the same check on Linux in place of the launchd one. A user unit only runs while the account has a login session unless lingering is enabled (`loginctl enable-linger "$USER"`), and the daemon's output goes to the journal (`journalctl --user -u herald-<profile> -f`) — `herald logs` reads the files launchd writes and finds none here.

Without `systemctl` on `PATH` (a Mac, a minimal container) `install --init systemd` still writes the unit file — so it can be reviewed or copied to a Linux machine — and then refuses with the two commands to run there (`systemctl --user daemon-reload && systemctl --user enable --now herald-<profile>.service`); every other action refuses the same way with its own command.

Run the daemon in the foreground instead when debugging: `herald daemon`. After any change to the installation, `herald doctor` tells you what is broken and how to fix it.

## Multiple profiles on one Mac

Each OS user has exactly one `~/.herald/` and one daemon; `runtime.maxInProgress` (default `1`) caps concurrent worker sessions per profile, so a shared machine never runs two heavy agents at once by accident.

- **Separate OS accounts** (recommended for work vs. personal): each account runs `herald init` and `herald service install` with its own Telegram bot token, repositories and workflows. Stop the inactive profile's daemon before switching (`herald service stop`).
- **Second hub in the same account**: point `HERALD_HOME` (or `--home`) at another directory, choose a different `wsPort`, a different `profile` name (it becomes the launchd label) and a different bot token — Telegram allows one poller per token.

## Configuration reference

`~/.herald/config.json` is validated by a Zod schema; every key below its top level has a default, so a minimal config is just `{ "projects": [...] }`. See [`examples/work-pr-gated.config.json`](examples/work-pr-gated.config.json) and [`examples/personal-direct.config.json`](examples/personal-direct.config.json) for complete files.

| Key | Default | Description |
| --- | --- | --- |
| `profile` | `"default"` | Profile name; used in the launchd label and the hub system prompt. |
| `wsPort` | `47310` | Loopback HTTP/WS port for `herald chat` and the CLI. |
| `acp.command` | `["agy", "acp", "--stdio"]` | Command and args used to spawn the ACP agent over stdio (non-empty array of non-empty strings). `--dangerously-skip-permissions` is always rejected at load time. Backends that omit `configOptions`/`models` or do not support `session/set_config_option` log a warning instead of failing session startup. |
| `hub.wakeOn` | `["task_done", "task_failed", "wave_finished"]` | Autonomous coordinator wake subscriptions (`"task_done"`, `"task_failed"`, `"task_blocked"`, `"wave_finished"`; set `[]` to disable). When a subscribed background Kanban event occurs, the daemon enqueues a concise system-triggered coordinator turn (never impersonating a human user) so the hub can review or diagnose, summarize, and propose or run safe next steps. `"task_done"` fires only for standalone tasks (`waveId === null`) — tasks belonging to a wave wait for `"wave_finished"` to avoid noisy mid-wave wakes. Includes burst coalescing (5 s), cooldown (30 s), and a cap of 3 consecutive autonomous wakes without human input; never wakes on cancelled tasks or during shutdown. |
| `telegram.allowedUserIds` | `[]` | Telegram user ids allowed to talk to the bot. Empty = nobody. |
| `telegram.maxAttachmentBytes` | `20000000` | Largest file the hub may deliver (20 MB); a value above the Bot API ceiling of `49000000` is rejected at load. Applies to `MEDIA:` delivery and files staged with `/attach`. |
| `telegram.maxInboundBytes` | `20000000` | Largest photo/document the bot downloads from Telegram; larger files are answered with a `⚠️ … too large` line and no attachment. |
| `telegram.longMessages` | `"chunk"` | Over-long finals and notices (more than 4000 characters after HTML escaping): `"chunk"` splits them into messages, `"document"` sends one `.md` document with a short caption instead. Approval prompts are never converted. |
| `telegram.verbosity` | `"normal"` | Outbound Telegram notification verbosity (`"quiet"` \| `"normal"` \| `"verbose"`). Markdown in hub replies and task cards is converted to Telegram HTML (`<b>`, `<i>`, `<code>`, `<pre>`) with automatic plain-text fallback on parse errors. `"normal"` suppresses background `task_started`, `recovered`, Curator, and reflection notices, renders rich done/failed/blocked cards with a clean executive summary, compact file/commit metadata, an expandable `<blockquote expandable>` details section, and inline mobile buttons (**Full Report**, **Diff / Files**, **Timeline**, and **Retry** on failed/blocked cards), and truncates approval previews to ~300 chars; `"quiet"` keeps only actionable events (`blocked`, `failed`, `approval_needed`, `wave finished`) in compact form and also suppresses `done` notices; `"verbose"` sends every notice untruncated (still attaching task action buttons). Inspect any task or wave on mobile with `/task <id>` (`/task_<id>`) and `/wave [id]` (`/wave_<id>`). Full details always remain in `hub.db`, Web UI, and CLI. |
| `telegram.language` | `"en"` | UI language for Telegram notices, approval cards, button labels, callback toasts, and bot hints. Supported locales: `"en"`, `"ru"`, `"es"`, `"de"`, `"fr"`, `"it"`, `"pt"`, `"nl"`, `"pl"`, `"zh-cn"`, `"zh-tw"`. Raw technical values (task IDs, branch names, file paths, commands, model output) remain unchanged. |
| `notifications.desktop` | `true` | Send native macOS desktop notifications (`osascript` via argv) for approvals, blocks, completions, and failures (no-op on non-macOS or with `HERALD_DISABLE_DESKTOP_NOTIFY=1`). |
| `notifications.slackWebhookUrl` / `discordWebhookUrl` | unset | Optional outgoing Slack / Discord incoming webhook URLs (may also be supplied via `SLACK_WEBHOOK_URL` / `DISCORD_WEBHOOK_URL` in `~/.herald/.env`). URLs are treated as secrets and redacted from logs; failures never crash the daemon. |
| `notifications.webhookEvents` | `["done", "failed", "blocked", "approval", "wave"]` | Event types forwarded to configured Slack / Discord webhooks. Toggle per-event filters in Web UI **Settings & Cron** (`PATCH /api/config`), or trigger a live test via `herald webhooks test`, `POST /api/notifications/test`, or **Send test webhook**. |
| `models.hub` / `worker` / `complexWorker` / `judge` | `gemini-4-hydrogen-low` / `-medium` / `-high` / `-medium` | `agy` model per role, applied per session through ACP `session/set_config_option` (`model` + `thought_level`; a `-low/-medium/-high/-xhigh` suffix maps to the agent's thought level). `complex` tasks route to `complexWorker` (falling back to `worker`). The agent rejects an unknown id with `-32602`, which fails the session instead of silently running on another model. |
| `models.workerFallback` | `[]` | Ordered fallback worker model ids tried once each via `setModel()` when a worker hits a quota error before entering quota backoff. |
| `runtime.maxInProgress` | `1` | Parallel worker sessions. |
| `runtime.maxTasksPerDay` | `0` | Hard daily task budget (counts tasks started since local midnight; `0` = unlimited). Pauses queue dispatch once reached and resumes automatically the next day (or when raised). Configurable via Web UI **Settings & Cron** or TUI `/budget [0–1000]`. |
| `runtime.preventSleep` | `"off"` | Prevent OS idle sleep while Herald runs (`"off"` \| `"while-busy"` \| `"always"`). Uses `caffeinate -i -w <pid>` on macOS and `systemd-inhibit` on Linux so Telegram and workers keep running when the display turns off. Switchable from **Web UI Settings**, **TUI** (`/sleep off\|while-busy\|always`), and **Telegram** (`/sleep off\|while-busy\|always`, aliases `on`, `busy`). |
| `runtime.lowBatterySleepPct` | `15` | Integer `0..50` (`0` = disabled). On battery-powered Macs, automatically pauses `runtime.preventSleep` (releasing `caffeinate`) and posts a single warning notice to Telegram/TUI when unplugged battery drops to or below this percentage so the laptop can sleep safely overnight. Resumes automatically once plugged back into AC power or battery rises above `lowBatterySleepPct + 5`. |
| `runtime.quotaFloorPct` | `0` | Integer `0..95` (`0` = disabled). Pauses dispatching new tasks when remaining Gemini quota drops below this percentage. Configurable via Web UI **Settings & Cron** or TUI `/quota-floor [0–95]`. |
| `runtime.acpIdleTimeoutSec` | `900` | Hub ACP session is reaped after this idle period. |
| `runtime.taskTimeoutSec` | `3600` | Hard budget for one task run. |
| `runtime.workerInactivityTimeoutSec` | `600` | Abort a hung worker, judge, or integrator ACP turn after this many seconds with no inbound ACP activity (paused while `waiting_approval` or awaiting AI supervisor; set `0` to disable for long silent builds). |
| `runtime.approvalTimeoutSec` | `1800` | Pending permission prompts are denied after this. |
| `runtime.quotaBackoffSec` | `900` | Backoff after a quota (`429`) error. |
| `runtime.scriptTimeoutSec` | `300` | Hard timeout for one `cronJobs[].scriptCommand` run: the whole process group is killed and the run is reported as an error. |
| `hooks.enabled` | `true` | Run the lifecycle event hooks in `~/.herald/hooks/` (see [Event hooks](#event-hooks)). |
| `hooks.timeoutSec` | `30` | Budget for one hook run; the whole process group is killed on expiry and the run is logged as failed. |
| `memory.soulMaxChars` | `1500` | Chars of `soul.md` (persona) injected at the top of the hub chat prompt; a longer file is cut at the limit with a warning in `daemon.log` and from `herald doctor`. HTML comments never count. |
| `memory.userMaxChars` | `2500` | Same for `user.md` — injected after the profile lines of the hub prompt and into every cron prompt job. |
| `memory.memoryMaxChars` | `2500` | Same for `memory.md` — hub prompt and cron prompt jobs. |
| `memory.projectMaxChars` | `1500` | Limit of each project facts file `~/.herald/projects/<slug>/memory.md` (chars after comments) — injected into every worker and judge session of that project's tasks and into every run of a cron prompt job created with `--project <slug>`; a longer file is cut at the limit with a warning from `herald doctor`. Never in the hub chat prompt or in cron jobs without `--project`. |
| `memory.consolidateTimeoutSec` | `120` | Bound of the `herald memory consolidate` session: one read-only agy session on `models.curator` that rewrites a full fact file inside its limit. On expiry the command exits 1 (`consolidate: session failed: timed out after …`) and the file is left untouched. |
| `memory.autoConsolidate` | `true` | Automatically run at most one read-only `models.curator` consolidation pass (with per-file in-flight lock and cooldown) when saving a learned fact hits the file's char budget — retrying the save once — or when a write leaves usage at ≥ 90%. Set `false` to skip automatic consolidation and keep the manual `herald memory consolidate` fallback. |
| `execution.mode` | `"gated"` | `gated` or `single-pass` (see below). |
| `execution.maxJudgeRounds` | `2` | Judge rounds before a `gated` task is blocked as "judge did not pass". |
| `execution.finalizerCommand` | `""` | Shell command run after judge `PASS` (see below). |
| `guardrails.mode` | `"workspace"` | Permission mode: `auto`, `workspace`, `supervised-shell`, or `strict`. `auto` provides a 0ms fast-path for reads, edits, and routine local dev commands across the active workspace, registered `projects[]`, and temp/scratch dirs while enforcing hard-floor destructive/secret/guardrail protections and routing ambiguous/external/out-of-bounds actions to the read-only AI supervisor (with per-session `allow` caching). |
| `guardrails.sandbox` | `"off"` | Optional OS-level process sandbox for coding workers (`"off"` \| `"os"`). When `"os"`, wraps worker ACP processes with macOS Seatbelt (`/usr/bin/sandbox-exec`) or Linux `bwrap` (bubblewrap): blocks reads of `~/.ssh`, `~/.aws`, `~/.gnupg`, `~/.kube`, `~/.docker`, `~/.config/gcloud`, `~/.netrc`, and hub `.env`/`daemon.token`, and restricts writes to the task worktree, `.git`, temp dirs, and agent runtime caches. Per-project overrides may tighten `"off"` → `"os"`, never weaken `"os"` → `"off"`. Verified by `herald doctor` and configurable via CLI (`herald permissions set-sandbox`), Web UI **Settings & Cron**, or TUI `/sandbox [off|os]`. |
| `guardrails.autoAllowReadInsideWorkspace` | `true` | Auto-allow read tools whose paths are inside the workspace. |
| `guardrails.autoAllowSafeTools` | `["read_file", "grep_search", "find_by_name"]` | Tool names always allowed. |
| `guardrails.requireApprovalPatterns` | push to `main`/`master`, force-push, `prisma migrate reset`, `DROP TABLE/DATABASE`, destructive `rm -rf` targeting root, home, or system paths | Regexes (matched against the command / tool args) that pause for a human decision. |
| `guardrails.denyPatterns` | `--no-verify`, force-push | Regexes that are always denied. |
| `guardrails.supervisor` | `{ timeoutSec: 45 }` | Optional AI supervisor settings for `auto` mode: `model` (optional model id override) and `timeoutSec` (positive int, default `45`). |
| `projects[]` | `[]` | `slug`, `name`, `paths` (absolute; `~` is not expanded), `defaultBranch` (`main`), `group` (optional umbrella group name), `workflowFile` (absolute path, optional). |
| `projects[].group` | omitted | Optional umbrella workspace group shared across related sub-repositories (set automatically by `herald project add <slug> --path <dir> --discover-subrepos` or `--group <g>`). Workers running on a grouped project automatically receive read-only access to sibling project roots in the same group and their shared parent umbrella directory for docs/specs (and in `guardrails.mode: "auto"` as part of the fast-path scope), while hard-floor secret protections (`.env`, `daemon.token`, `~/.ssh`, etc.) remain enforced. |
| `projects[].worktreeSetup` | omitted | Optional `{ symlinkFiles: string[], setupCommand: string, timeoutSec: 300 }` run before a worker starts in a git worktree: idempotently symlinks safe relative files (rejects absolute paths and `..`) and runs `setupCommand` once per worktree (guarded by `<git-dir>/.herald-setup-done`). |
| `projects[].skillsRepo` | `"read"` | Repo-tier skills gate per project: `off` ignores `<repo>/.agents/skills/`, `read` loads them, `write` (arriving in a later release) additionally lets workers add skills there. |
| `projects[].mcpServers[]` | omitted | Optional project-scoped MCP server overrides/additions merged by `name` over top-level `mcpServers[]` (including `enabled: false` to disable a profile server for one project). See [MCP servers](#mcp-servers). |
| `mcpServers[]` | `[]` | Profile-level MCP servers attached to ACP sessions (`session/new` and `session/load`) filtered by role (`hub`, `worker`, `judge`) and advertised agent capabilities. See [MCP servers](#mcp-servers). |
| `skills.enabled` | `true` | Master switch for the whole skills feature (index injection, `/skills`, the `skill` commands, the doctor `skills` check). |
| `skills.curator` | `{ enabled: true, intervalHours: 24, minIdleMinutes: 10, staleAfterDays: 30, archiveAfterDays: 90, consolidate: true, consolidateMinSkills: 4 }` | The skills curator (see [Curator](#curator)): sweep cadence, the idle window it waits for, the stale / archive thresholds, and whether overlapping agent skills are merged by `models.curator` (`gemini-4-hydrogen-low`). |
| `cronJobs[]` | `[]` | See [Cron jobs](#cron-jobs). |

Paths must be absolute: herald does not expand `~`. The `.env` file is a plain `KEY=value` file without variable expansion; `loadConfig` also exposes `daemon.token` as `DAEMON_TOKEN`.

## Custom ACP backends (experimental)

`herald` is built and verified against `agy acp --stdio`, which remains the default and first-class runtime. Because all agent communication uses the standard [Agent Client Protocol](https://agentclientprotocol.com) (`@agentclientprotocol/sdk`), you can point `acp.command` in `~/.herald/config.json` at any compatible stdio ACP server or adapter. Ready-to-copy configs live in [examples/acp-backends/](examples/acp-backends/):

| Backend | Status | `acp.command` | Example config |
| --- | --- | --- | --- |
| **Antigravity CLI (`agy`)** | **Verified** (first-class default) | `["agy", "acp", "--stdio"]` | default (`herald init`) |
| **OpenCode** | Experimental (community-tested via ACP) | `["opencode", "acp"]` | [opencode.config.json](examples/acp-backends/opencode.config.json) |
| **Gemini CLI** | Experimental (community-tested via ACP) | `["gemini", "--acp"]` | [gemini-cli.config.json](examples/acp-backends/gemini-cli.config.json) |
| **Claude Code** (ACP adapter) | Experimental (community-tested via ACP) | `["npx", "-y", "@agentclientprotocol/claude-agent-acp"]` | [claude-code-acp.config.json](examples/acp-backends/claude-code-acp.config.json) |
| **Codex** (ACP adapter) | Experimental (community-tested via ACP) | `["npx", "-y", "@agentclientprotocol/codex-acp"]` | [codex-acp.config.json](examples/acp-backends/codex-acp.config.json) |

Leave `"models": {}` empty when testing non-`agy` backends so `herald` uses the backend's default model. Note that `herald` always rejects `--dangerously-skip-permissions` inside `acp.command`. If you test another ACP adapter and hit compatibility quirks (or confirm one works), please open an issue or PR with `herald doctor --json` output.

## Recipes

Copy-pasteable workflows for GitHub Issues → Kanban PR bot, zero-cost uptime monitoring, automated PR conflict rebasing, weekly dependency audits, and parallel feature waves live in [examples/recipes/README.md](examples/recipes/README.md).

## Troubleshooting & FAQ

- **macOS Gatekeeper says the downloaded archive cannot be opened:** releases installed via Homebrew (`brew install herald`) avoid quarantine automatically. For manual `.zip` downloads, verify `SHA256SUMS` and run `xattr -dr com.apple.quarantine herald-darwin-arm64`.
- **`agy` fails on Node version:** `agy` requires Node `>= 24`. Install Node 24 via `nvm` (or Homebrew) and re-run `herald doctor` (or `herald service install` so the daemon picks up the new `PATH`).
- **Windows:** run `herald` inside **WSL2** (Linux standalone binary or Homebrew on Linux) and access `herald ui` from your Windows browser.
- **No Telegram notifications:** send `/start` to your bot once from your authorized Telegram user ID so the daemon learns and persists your `chat_id`.
- **Clean uninstall:** run `herald uninstall` to remove the background service, or `herald uninstall --purge --yes` to also delete `~/.herald`.

## Execution modes: `gated` vs `single-pass`

**`gated`** — for shared repositories where a machine-checked review and a tracker/PR step must happen every time.

1. The daemon creates (or reuses) `<repo>/.worktrees/<task-id>` on branch `herald/<task-id>` from the project's `defaultBranch`. `.worktrees/` is added to `.git/info/exclude`, never to the tracked `.gitignore`.
2. The **worker** session codes and runs the repository's checks. It is told not to push or open PRs.
3. A separate read-only **judge** session (`models.judge`, every permission request auto-denied) reviews `git diff` plus the check results and answers `Verdict: PASS` or `Verdict: CHANGES_REQUESTED` with blocking issues. Blocking issues are sent back to the worker; up to `maxJudgeRounds` rounds are attempted.
4. On `PASS` the daemon deterministically pushes the branch and, when configured, runs `execution.finalizerCommand`. A non-zero finalizer exit blocks the task with the stderr tail.

**`single-pass`** — for repositories you own. The worker codes, runs the checks, self-reviews, and commits on its isolated task branch (`herald/<task-id>`) in one session — no judge session is spawned, which saves quota. Destructive commands still hit the guardrails and pause for approval.

For git worktree tasks with at least one commit ahead of `defaultBranch`, Herald then runs a built-in **per-repository Merge Queue & Auto-Integrator** automatically at the end of the `single-pass` pipeline (skipped for `general` / non-git tasks, 0-commit tasks, and `gated` mode):

1. **Serialized landing:** concurrent workers (`runtime.maxInProgress > 1`) acquire an async per-repo mutex keyed by canonical repository path so branches land into `defaultBranch` strictly one at a time.
2. **Main-checkout safety check:** before mutating anything, Herald verifies the main checkout is on `defaultBranch` with a clean working tree (`git status --porcelain` empty). If the main checkout is dirty or on another branch, Herald does not touch it — it emits a `merge_skipped` task event and leaves the committed task branch intact.
3. **Clean merge & cleanup:** under the lock, Herald runs `git merge --no-ff <task-branch> -m "merge: <task-branch> (<short-title>)"`, captures the redacted diff snapshot, removes the task worktree (`git worktree remove`) and merged branch (`git branch -d`), emits a `branch_merged` event with the merge commit SHA, and includes the merged SHA in the completion summary.
4. **Automatic conflict recovery:** if `git merge` reports conflicts, Herald immediately runs `git merge --abort` in the main checkout (so `defaultBranch` stays spotless), merges `defaultBranch` into `<task-branch>` inside the isolated task worktree, and launches one short dedicated `integrator` ACP turn (`HERALD_ROLE=integrator`) with the conflicted file list and task context to resolve conflicts, verify checks, and commit. Herald then re-acquires the lock and lands the clean merge; if conflicts remain or resolution fails after 1 round, Herald aborts cleanly, restores the task branch untouched, leaves `defaultBranch` spotless, and marks the task `blocked` with a clear conflict summary. Live `finalizer` / `integrator` activity phases stream to the TUI, Web UI, and Telegram progress cards.

The mode is a profile default; `herald task create --workflow ...` overrides it per task.

## Custom workflows and `finalizerCommand`

A **workflow file** is a Markdown document with the instructions the worker receives for every task of a project (branch/commit rules, definition of done, the exact final-message format, what must never be committed). Point `projects[].workflowFile` at it. Start from the templates in [`examples/workflows/`](examples/workflows):

- [`pr-gated.md`](examples/workflows/pr-gated.md) — PR-gated team work (`gated` mode).
- [`personal-direct.md`](examples/workflows/personal-direct.md) — direct-merge solo work (`single-pass` mode).

Additionally, every Markdown file in `~/.herald/workflows/` is appended to the **hub** (chat) session's system prompt, which is how you teach the chat assistant your personal conventions ("plan before queuing", naming rules, "always answer in …"). Keep these files short and imperative; they are re-read on every daemon start.

A **finalizer** is the deterministic step that publishes a `gated` task after the judge passes. It is a plain shell command run from the task worktree after the branch has been pushed:

```jsonc
// ~/.herald/config.json
"execution": {
  "mode": "gated",
  "maxJudgeRounds": 2,
  "finalizerCommand": "/Users/me/.herald/scripts/open-pr.sh"
}
```

The command receives the context as environment variables and a sanitized `PATH`:

| Variable | Content |
| --- | --- |
| `HERALD_TASK_ID` | Kanban task id |
| `HERALD_BRANCH` | Branch name that was pushed |
| `HERALD_REPO_PATH` | Main checkout path |
| `HERALD_WORKTREE_PATH` | Task worktree (also the cwd) |
| `HERALD_SUMMARY` | Worker summary plus commit list |
| `HERALD_JUDGE_VERDICT` | `PASS` |
| `HERALD_JUDGE_TEXT` | Full judge response |

```sh
#!/bin/sh
# ~/.herald/scripts/open-pr.sh — example: open a PR with your tracker/forge CLI
set -eu
pr_url=$(my-forge pr create --head "$HERALD_BRANCH" --title "[$HERALD_TASK_ID] $(git log -1 --pretty=%s)" \
  --body "$HERALD_SUMMARY" --base main)
echo "$pr_url"
```

Exit `0` = task `done` (stdout tail is appended to the task result); non-zero = task `blocked` with the stderr tail, so you can fix the script and `herald task unblock` it.

## Skills

A **skill** is a procedure the hub has learned: a directory holding a `SKILL.md` (YAML frontmatter with `name` and `description`, Markdown body with imperative rules) plus optional supporting files (`references/`, `scripts/`, `templates/`). The format is Hermes-compatible, so existing skill folders work as-is.

Skills live in three scopes:

| Scope | Location | Applies to |
| --- | --- | --- |
| `profile` | `~/.herald/skills/` | every session of this hub: chat, cron and workers of all projects |
| `project` | `~/.herald/projects/<slug>/skills/` | tasks of that project only |
| `repo` | `<repo>/.agents/skills/` | sessions whose cwd is inside that repository (gated by `projects[].skillsRepo: off\|read\|write`) |

When the same name exists in several scopes the higher-precedence one wins (`repo` > `project` > `profile`); the shadowed copy stays visible via `herald skill list`.

**How loading works:** every hub chat, worker and cron session receives a short **index** of the skills that apply to it (name + one-line description); the full text is loaded on demand. In `herald chat` that is the `/skills` slash command; from the terminal it is `herald skill show <name>`. Judge sessions receive no skills index, so reviews stay independent (they do get the project's facts file — see [Memory and persona](#memory-and-persona)). `"skills": { "enabled": false }` in `config.json` turns the whole feature off.

Read commands (work from every session, including worker and judge sessions):

| Command | Description |
| --- | --- |
| `herald skill list [--scope profile\|project\|repo] [--project <slug>] [--json]` | All skills with their description, shadowed/disabled markers and loading problems. |
| `herald skill show <name> [--project <slug>]` | Full `SKILL.md` + supporting files; records a `view` telemetry event. |
| `herald skill validate [--project <slug>] [--json]` | Check frontmatter, names, descriptions, sizes and the usage telemetry; exit 1 on any problem. |
| `herald skill log [--lines <n>]` | Tail the skill ledger (every learned change, oldest first). |

`herald init` seeds three generic example skills from [`examples/skills/`](examples/skills) into `~/.herald/skills/` when that directory holds no skill yet (a home that already has a skill keeps exactly what it has). Delete the ones you do not want, or add your own folder with a `SKILL.md`.

### Writing skills

Every write — from the terminal, from `herald chat`, and from the automatic learning that builds on the same pipeline — goes through one path (`src/skills/apply.ts`): **redact → forbidden patterns → validate → snapshot → atomic write → ledger + telemetry**. No other code writes `SKILL.md` files.

| Command | Description |
| --- | --- |
| `herald skill create --name <n> --description "<Use when …>" (--file <path> \| --stdin) [--scope profile\|project --project <slug>]` | New skill from a Markdown body (`--scope project` needs `--project <slug>`). A `create` for a name that already exists in that tier becomes an append. |
| `herald skill patch <name> (--file <path> \| --stdin) [--mode append\|replace-section --heading "<h>"] [--scope profile\|project --project <slug>]` | Append text to an existing skill or replace one heading section; a heading that does not exist falls back to an append under `## Lessons`. |
| `herald skill enable\|disable <name> [--scope profile\|project --project <slug>]` | Toggle the skill in `skills.disabled` (rewrites `config.json`, unknown keys preserved). |
| `herald skill move <name> --to profile \| --to project:<slug>` | Move a hub skill between the profile tier and a project tier; supporting files come along. |
| `herald skill export <name> --to-repo <slug> \| --to-dir <path> [--force]` | Copy into `<project>/.agents/skills/<name>/` and commit it yourself, or into any directory such as a Hermes skills folder; never overwrites without `--force` (the previous copy is snapshotted first) — the hub never runs git. |
| `herald skill import --from <path> [--all] [--force] [--dry-run] [--scope profile\|project --project <slug>] [--shorten-description]` | Copy skills from a Hermes skills directory through the same pipeline (redaction, forbidden patterns, validation); the frontmatter is kept as is (`--shorten-description` cuts a description over 200 characters to the sentences that fit before validation), an existing name is skipped unless `--force` replaces it with a snapshot first. See [Using Hermes skills in herald](#using-hermes-skills-in-herald). |
| `herald skill proposals list [--json]` | Lessons waiting in `~/.herald/skills/.proposals/` (`skills.autoLearn: "propose"`); `herald doctor` counts them. |
| `herald skill proposals apply <id> \| drop <id>` | Apply a proposal as the user (same pipeline) or discard it; a proposal whose lessons were all rejected stays `pending` so it can be fixed and applied again. |
| `herald skill rollback <name> [--entry <ledger-id>]` | Restore a previous snapshot of the skill. |
| `herald curator status` \| `usage` | Curator report (stale / archived skills, last and next sweep) and the telemetry behind it. |
| `herald curator run [--no-consolidate]` \| `pause` \| `resume` | Run a sweep by hand, or stop / restart the automatic sweeps (see [Curator](#curator)). |
| `herald curator pin <name>` \| `unpin <name>` \| `archive <name>` \| `restore <name>` \| `prune` | Exempt a skill from every transition, move a skill to / from `skills/.archive/`, delete backups older than 30 days. |

In `herald chat` the assistant uses the same commands (`skill create` / `skill patch <name> --mode append --file <path>`) when you ask it to remember a procedure; confirm the result with `herald skill log`, which lists every change with the ledger id the command printed.

**Safety rules**

- **Secrets never reach a skill.** Every value from `.env` and `daemon.token`, plus token-shaped strings (`sk-…`, `ghp_…`, `xox…`, JWT-like, long hex/base64 runs) is replaced with `[REDACTED]` before validation — in every field of a lesson, the skill name and the patch heading included, so a secret can never become a directory name or a ledger line. To reject a lesson outright instead, add a regex to `skills.forbiddenPatterns` — it is checked over the same fields, and the rejection is ledgered with `action: "reject"` and shown by `skill log`.
- **Hub-written skills keep the contract:** names match `^[a-z0-9][a-z0-9-]{1,48}$`, descriptions are 10–200 characters starting with `Use when `, bodies stay under `skills.maxSkillBytes` (16 KiB), the frontmatter holds only `name` and `description`. `herald doctor` warns when a hub-written skill drifted from it (hand-written folders are left alone).
- **Nothing is lost.** Before every change to an existing skill a `tar.gz` snapshot lands in `~/.herald/skills/.backups/` named after the ledger entry; files are written temp-plus-rename with `0700` directories and `0600` files; every change is one ledger line with before/after hashes. A patch changes only the body — the frontmatter (extra keys, quoting) is kept verbatim, and a skill without frontmatter is rejected instead of being rewritten.
- **Rollback** (`herald skill rollback <name>`) restores the previous bytes exactly; `--entry <ledger-id>` picks an older snapshot (ids come from `skill log`). The state you roll back from is snapshotted too, so a rollback is itself reversible. A skill replaced by `skill import --force` rolls back the same way.
- **Only the hub session writes.** Mutating commands refuse to run under `HERALD_ROLE=worker|judge|reflector|curator` with `error: skill writes are reserved for the hub session (HERALD_ROLE=<role>)`; read commands work everywhere.

### Using Hermes skills in herald

herald reads the same `SKILL.md` format as Hermes Agent — frontmatter with `name` and `description`, a Markdown body, optional `references/`, `scripts/`, `templates/`, `assets/` — so skills move between the two with `skill import` and `skill export`:

```bash
herald skill import --all --dry-run                      # what would come over from ~/.hermes/skills
herald skill import --all --dry-run --shorten-description # same, showing the text an over-long description is cut to
herald skill import --all                                # import every valid skill into ~/.herald/skills/
herald skill import --from ~/hermes-backup/skills        # another skills root (one skill dir works too)
herald skill import --from ~/.hermes/skills/devops/twg --scope project --project work   # into a project tier
herald skill export twg --to-dir ~/.hermes/skills/devops # back again: ~/.hermes/skills/devops/twg/
```

**Import rules.** `<path>` may be one skill directory, a flat skills root or a Hermes tree (`skills/<category>/<name>/`); two levels are scanned, dot-directories, `node_modules` and plain files are ignored, and a symlinked skill directory is read through its target. The target name is the frontmatter `name`; a `SKILL.md` without a top-level `name` is skipped as `invalid: missing_name` (the directory name only labels the report line). `SKILL.md` and the four supporting directories are copied — no dotfiles, no `node_modules`; a symlinked file (a `SKILL.md` pointing into a dotfiles repository, for example) is materialised as a regular copy of its target, while a symlinked directory is skipped and counted on the report line, so the hub copy never points outside its tier. Every copy goes through the same pipeline as every other skill write: secrets from `.env` / `daemon.token` and token-shaped strings become `[REDACTED]` (the line then says `redacted`), a hit in `skills.forbiddenPatterns` skips the skill, and the loader's validation decides what is importable: `name` matching `^[a-z0-9][a-z0-9-]{1,48}$`, a description of 10–200 characters, a non-empty body, at most `skills.maxDirBytes`. The frontmatter is copied as is apart from redaction (and, with `--shorten-description`, a cut description), so extra keys such as `version:` or `tags:` survive, and a description without the `Use when ` prefix or a body over `skills.maxSkillBytes` is fine — those are rules for skills the hub writes itself. Two skills that resolve to the same name with different bytes are both skipped as `ambiguous`; byte-identical copies count as one (the first by path). A name that already exists in the target tier is skipped unless `--force` replaces it; the replaced copy is snapshotted to `.backups/` first and `herald skill rollback <name>` brings it back. Every copy is one `import` ledger line (actor `user`), every rejected skill one `reject` line, and a dry run writes nothing at all.

**Long descriptions.** Hermes descriptions are routinely longer than agy's 200-character limit (agy itself drops a longer one), so such a skill is skipped as `invalid: bad_description` — or, with `--shorten-description`, its description is cut to the whole sentences from its start that fit in 200 characters before validation (a first sentence that is longer is cut at the last space before 200 and ends in `…`; the other keys and the body stay as they were, the line and the ledger entry say `description shortened to <n> chars`, and a `--dry-run` prints the shortened text on its `would import` line).

**What transfers unchanged.** Procedures, checklists, CLI recipes, prompt templates and reference files — anything that only needs the model to read instructions and run shell commands. Binary assets are copied byte for byte.

**What needs adaptation.** A skill written for Hermes may call tools that herald sessions do not have: `skill_manage` (create or patch skills at runtime — inside herald use `herald skill create|patch` from the hub session), `memory` (herald reads `~/.herald/user.md` and `memory.md`, see [Memory and persona](#memory-and-persona)), `kanban_*` (use `herald task …`), `cronjob_manage` (use `herald cron …`), and Hermes-only slash commands or environment markers. Imported files land with `0600` permissions like every hub file, so `chmod +x` a copied `scripts/*.sh` before running it. Import such a skill anyway and edit the copy (`herald skill show <name>` prints its path) so that every step names the herald equivalent; the description is what the hub sees in its skills index, so make it say when the skill applies.

### Automatic learning

The hub learns from **three sources**, all ending in the same write path:

| Source | Trigger | What happens |
| --- | --- | --- |
| **Chat** | You ask the assistant to remember a procedure, or correct how a piece of work should be done | The hub session saves it immediately with `skill create` / `skill patch <name> --mode append` and confirms the skill name in one line. |
| **Reflector** (automatic) | Every task that finishes `done`, `failed` or `blocked` (`skills.reflectOn`) | A short read-only **reflector** session (`models.reflector`, `HERALD_ROLE=reflector`, cwd = hub home) reads the task, the worker summary or error, the judge's text (the non-blocking notes live there) and the task events, then either extends an existing skill or creates a new one. |
| **Repository** | A worker whose project has `skillsRepo: "write"` learns something specific to that repository | It commits `.agents/skills/<name>/SKILL.md` with the task; the judge sees it in the diff. |

The reflector runs fire-and-forget from the daemon — it never blocks the dispatcher or changes the task's outcome — and is bounded by `skills.reflectorTimeoutSec` (180 s). It works in two turns inside one session: **select** at most `skills.maxLessonsPerTask` (2) candidates — an existing skill to extend or `NEW` — or answer "nothing worth remembering" (the expected answer for a routine task), then **write** the final lessons while seeing the current text of every skill it intends to extend. Lessons never become tasks and never touch a repository: the reflector writes only the profile and project tiers, through the same redact → validate → snapshot → atomic write → ledger pipeline as every other write, and a `project`-scoped lesson needs the task to belong to a configured project.

**What a lesson looks like.** A lesson is one imperative rule with its reason — `Use when a worker turn times out. Retry the task once. Retry once before treating the timeout as a failure.` — not a log line: no dates, task ids or incident narration, no secrets, at most a short paragraph per patch. A lesson that generalises nothing is worth more unsaid; the reflector is told so explicitly.

**Modes** (`skills.autoLearn`):

| Mode | Behaviour |
| --- | --- |
| `auto` (default) | Lessons are applied immediately with `by: agent` in the ledger and usage telemetry. |
| `propose` | Lessons are stored as `~/.herald/skills/.proposals/<id>.json` (`pending`); apply or discard them with `herald skill proposals apply <id> | drop <id>`. |
| `off` | No reflector session is started; chat and the manual CLI keep working. |

Every settled task gets exactly one audit event about its skills: `skill_learned { lessons: [{ op, skillId, summary }] }`, `skill_proposed { proposalId, lessons }`, or `skill_reflection_skipped { reason }` (`auto_learn_off`, `nothing_to_learn`, `model_unavailable`, `parse_failed`, `timeout`, `no_project`, or `failed` with the error). `herald task show <id>` lists them. When lessons are applied or proposed, the chat gets one `🎓 Skills updated after <task-id>: …` / `🎓 Skill proposal <id>: …` system message, forwarded to Telegram.

**Project facts.** For a task that belongs to a project the reflector's prompt also carries that project's facts file (the text its workers get), and the answer may carry one durable fact about the repository — a command, a convention, a constraint, a pitfall, not a procedure — instead of a lesson (`"facts": ["…"]`, one line of at most 240 characters; the task events record `fact_learned { entry, fact }`, `fact_proposed { fact }` or `fact_skipped { reason }`). In `auto` mode the hub appends it to `~/.herald/projects/<slug>/memory.md` through the same backup → ledger (`learn`) → atomic write path as `memory consolidate`, and the chat notice gains `Project fact learned (<slug>): «…» — undo: herald skill rollback memory/project/<slug> --entry <ledger-id>`; in `propose` mode nothing is written and the notice carries the exact `herald memory add "<fact>" --project <slug>`; a candidate that repeats an existing entry or would push the file over its limit is skipped with `fact_skipped` (`duplicate`, `full` — the notice then names `herald memory consolidate --project <slug>`), never an error.

**Failure isolation.** A model that cannot be reached (geo-block, quota, auth), invalid JSON, a timeout or a daemon shutdown mid-reflection skips the reflection and writes nothing — the task record is already terminal and is never touched; the next task retries. Invalid *lessons* among valid ones are rejected individually (ledger `reject`), never silently dropped.

**How to undo.** `herald skill log` lists every learned change with its ledger id; `herald skill rollback <name> [--entry <ledger-id>]` restores the previous snapshot; `herald skill disable <name>` keeps a skill but stops loading it; delete the folder to remove it for good. The reflector model is `models.reflector` (`gemini-4-hydrogen-low` by default); set `skills.autoLearn: "propose"` to review every lesson before it lands.

### Curator

Learned skills pile up, so a **curator** keeps the tiers tidy. It never deletes a skill: every transition is a backup, a move and a ledger entry, and `herald skill rollback` / `herald curator restore <name>` undo it.

| Step | What happens |
| --- | --- |
| **Sweep** (deterministic, zero tokens) | Every `skills.curator.intervalHours` (24), once the hub has been idle for `minIdleMinutes` (10) — no task in flight, no pending approval, no reflection running — the daemon folds the telemetry and reports every active skill idle for more than `staleAfterDays` (30) as **stale** (inactivity counts from the skill's last recorded event — a view, a patch, a pin or a restore — so a restored skill starts afresh). Agent-created, unpinned skills in the profile and project tiers idle for more than `archiveAfterDays` (90) are **archived**: a `tar.gz` snapshot goes to `skills/.backups/`, the folder moves to `skills/.archive/`, the ledger gets an `archive` entry. Skills you wrote yourself, repo-tier skills and pinned skills are never archived automatically. |
| **Consolidation** (model-assisted) | When at least `consolidateMinSkills` (4) agent-created skills are active, one ephemeral read-only session (`models.curator`, `HERALD_ROLE=curator`) reads their full texts and may return merges: an **umbrella** skill that absorbs overlapping ones. The umbrella is written through the normal pipeline (created, or its body replaced when it already exists) and every absorbed skill is archived with `absorbedInto` set (ledger `absorb`). Invalid merges are rejected one by one; a model failure skips consolidation and the sweep still completes. |
| **Chat + log** | Each sweep ends with one system message in the chat: `🧹 Curator: 2 stale, 1 archived, consolidation applied`. |
| **Lock** | A sweep holds `skills/.curator.lock` (a directory with the daemon's pid); `herald curator run` while the daemon sweeps is refused with `curator run already in progress (pid …)`. A lock left by a dead process is removed automatically. |

`herald curator status` shows the report (stale skills flagged `to archive`, `pinned` or `user-created`), `curator usage` the telemetry behind it, `curator run [--no-consolidate]` runs a sweep by hand, `curator pause` / `resume` stop and restart the automatic sweeps, `curator pin <name>` exempts a skill from every transition, `curator archive` / `restore <name>` move a skill by hand, and `curator prune` deletes backups older than 30 days — the only deletion anywhere. Every command is reserved for your terminal (refused under `HERALD_ROLE=worker|judge|reflector|curator`); every command that changes a skill prints the ledger id it created; `herald doctor` reports the curator state (`curator` check: paused, last / next sweep, pending proposals).

## Cron jobs

Each entry in `cronJobs[]` has exactly one schedule (`cron` — a 5-field expression, optionally with `timezone` — or `intervalSec`) and one job kind: `monitorCommand` (optionally together with `prompt`), `prompt` alone, or `scriptCommand` alone ([below](#cron-jobs-without-a-model)). Any job may set `"paused": true` — the scheduler never runs it, neither on schedule nor via `cron run`, but it stays in `herald cron list`.

- `monitorCommand` — a shell script whose **stdout** is compared with the previous run. Unchanged output costs nothing: no agent session is started, only `last_run_at` is updated. Changed output triggers one ephemeral agent session that receives the line diff plus your `prompt` and posts a summary to chat (`⏰ cron <id>`). A non-zero exit is reported only on the transition into the error state.
- `prompt` — instructions for the agent session. Without `monitorCommand` the job is a plain recurring prompt.

```jsonc
{
  "id": "ci-nightly",
  "cron": "0 7 * * 1-5",
  "timezone": "Europe/Berlin",
  "monitorCommand": "/Users/me/.herald/scripts/ci-status.sh",
  "prompt": "Summarize what changed in the CI status report. Call out failed jobs."
}
```

Cron sessions run unattended: every permission request is denied, so write `monitorCommand` scripts that need no interactive approval, and keep `prompt`s read-only. State (`last_run_at`, `last_output`, `last_status`, `last_error`, `next_run_at`) persists in SQLite; missed cron fires during downtime are not replayed. `herald cron run <id>` triggers a job immediately.

A prompt job may name one configured project — `--project <slug>` on `herald cron add`, the `project` key in `config.json` — and every run of that job then gets that project's facts (`~/.herald/projects/<slug>/memory.md`, the same appendix every worker and judge of the project receives) after the regular cron system prompt, read afresh at each session start; script and monitor jobs ignore the key. `cron add` refuses a slug that is not configured (`herald project add` it first), and a project that leaves the config later leaves the job running without its facts — `herald doctor` warns and names the job. Like the Kanban worker, the daemon reads the project list when it starts: a project added while it runs reaches its cron jobs after the next restart.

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

- **Execution** — the command runs under `/bin/sh -c` with the hub home (`~/.herald/`) as cwd and the same sanitized environment as every other child process (no `.env` secrets). After `runtime.scriptTimeoutSec` (default `300`) the whole process group is killed and the run is reported as an error.
- **Output** — the last 20 000 characters of stdout + stderr, with secrets replaced by `[REDACTED]`, are stored in `cron_state` (`last_status` `ok` | `error`, `last_exit_code`, `last_output`) and posted as:

  ```
  ⚙️ cron <id> (exit <code>)
  <output>
  ```

  `MEDIA:` lines in script output are never honoured — the line stays literal text, a script must not be able to push files from your disk into your chat.
- **Delivery** (`deliver`, default `always`) — `always` posts every run; `on-change` posts only when the output or exit code differs from the previous run; `non-empty` skips runs without output; `failure` posts only when the exit code is not `0`.
- **Paused** — `"paused": true` jobs get no timer and `herald cron run <id>` answers `skipped`, but they stay in `herald cron list`.

`scriptCommand` cannot be combined with `monitorCommand` or `prompt`, and `deliver` is only valid together with `scriptCommand`.

From any script on the same machine, `herald send "deploy done"` posts a one-line notice to the same chat without a model turn (see the [CLI reference](#cli-reference)); `--ask` turns it into a question for the agent.

### Cron from chat

You never have to edit `config.json` to manage cron jobs — and the daemon picks up every change live:

```console
$ herald cron add --id morning-brief --cron "0 9 * * *" --timezone "Europe/Berlin" \
    --project herald --prompt "Summarize the open tasks and yesterday's merges in that repository, in three bullets."
$ herald cron add --id deploy-ping --interval 30m --script-command "scripts/deploy-ping.sh" --deliver failure
$ herald cron pause morning-brief     # keeps the job, stops the timer
$ herald cron resume morning-brief    # schedules it again
$ herald cron remove deploy-ping
$ herald cron list                     # kind, paused, last run, next run
```

- **Atomic rewrite** — every mutating command goes through one path (`src/config-store.ts`, `mutateConfig`): read the raw file, apply the change, validate the result with the same schema `loadConfig` uses, then write a temp file and rename it over `config.json`. An invalid result is refused and the file stays byte-identical; unknown keys in the file survive. Two writers race → last writer wins.
- **Hot reload** — after each change the CLI posts `POST /api/cron/reload` (bearer, loopback only). The daemon re-reads `config.json` and applies **only** `cronJobs` to the live scheduler: new jobs get a timer, removed ones lose theirs, changed jobs are rescheduled, and `cron_state` history is kept (re-adding an id continues where it left off). Nothing else of the config is hot-reloaded — a changed `models` or `runtime` still needs a restart.
- **Daemon down** — the change is already on disk, so the command exits `0` with `note: daemon not running — the change applies on its next start`.

The hub assistant can do the same from a Telegram message: its system prompt carries the `cron add` protocol line (`--project <slug>` included, so a job about one repository gets its facts) and your `Profile timezone`, so "every morning at nine, …" becomes a `cron add` call instead of a promise. Job prompts run in fresh, unattended sessions — write them self-contained (no "as above", no interactive approval).

**`/loop`** (in `herald chat` or Telegram) starts a recurring prompt without touching the CLI at all:

```text
/loop 10m Check the deploy channel and summarize anything new.
🔁 loop-check-the-deploy-channel-1: every 10m — "Check the deploy channel and summarize anything new."
stop with /loop stop loop-check-the-deploy-channel-1
/loop list        → the loop-* jobs with their cadence, last status and next run
/loop stop <id>   → 🔁 stopped <id>
/loop             → usage
```

A loop job is an ordinary `cronJobs[]` entry `{ "id": "loop-<slug>-<n>", "intervalSec": <N>, "prompt": "<text>" }` — the slug comes from the first words of the text, `<n>` is the first free number — so `herald cron pause|resume|remove` and `cron list` see it too. Each run is a fresh session: the text must be self-contained.

## MCP servers

Configure [Model Context Protocol](https://modelcontextprotocol.io) servers in `~/.herald/config.json` under `mcpServers[]` (profile-level) or `projects[].mcpServers[]` (project-level overrides merged by `name`). herald passes the resolved servers to `agy acp --stdio` on `session/new` and `session/load`, gated by role and by the agent's advertised `mcpCapabilities`.

```jsonc
// ~/.herald/config.json
{
  "mcpServers": [
    {
      "name": "filesystem",
      "type": "stdio",
      "command": "/usr/local/bin/mcp-server-filesystem",
      "args": ["/path/to/allowed/dir"],
      "env": { "MCP_API_KEY": "${MCP_API_KEY}" },
      "roles": ["hub", "worker"],
      "enabled": true
    },
    {
      "name": "docs",
      "type": "http",
      "url": "https://example.com/mcp",
      "headers": { "Authorization": "Bearer ${DOCS_MCP_TOKEN}" },
      "roles": ["hub", "worker", "judge"],
      "enabled": true
    }
  ]
}
```

- **Secrets via `${ENV_VAR}` only:** placeholders in `stdio` `args`/`env` and `http`/`sse` `url`/`headers` expand strictly from `~/.herald/.env` (never `process.env`), in a single pass so resolved values are never re-expanded. Hub secret keys (`TELEGRAM_BOT_TOKEN`, `DAEMON_TOKEN`) are always blocked, and `stdio.command` is never expanded. Any server with missing or blocked variables is skipped at session start with a redacted warning.
- **Role scoping:** each server declares `roles` (subset of `["hub", "worker", "judge"]`, default `["hub", "worker"]`), so read-only `judge` sessions only receive servers explicitly allowed for them.
- **Project overrides:** entries in `projects[].mcpServers[]` replace matching profile entries in place by `name` (set `"enabled": false` to disable a server for one project) and append new project-only servers.
- **Transports & capabilities:** `stdio` is part of the ACP baseline and always kept; `http` and `sse` are forwarded only when the agent advertises `mcpCapabilities.http` / `mcpCapabilities.sse` (`agy acp --stdio` typically advertises `http` + `stdio` only).
- **CLI management:**

  ```sh
  herald mcp list [--project <slug>] [--json]
  herald mcp add docs --transport http --url https://example.com/mcp --header 'Authorization: Bearer ${DOCS_MCP_TOKEN}' --role hub --role worker
  herald mcp add fs --transport stdio --command /usr/local/bin/mcp-server-filesystem --arg /path/to/dir --env API_KEY='${MCP_API_KEY}'
  herald mcp disable docs --project my-repo
  herald mcp enable docs --project my-repo
  herald mcp remove docs
  ```

  Changes rewrite `config.json` atomically; restart the daemon (`herald service restart`) to apply them. Mutations are refused under `HERALD_ROLE=worker|judge|reflector|curator`.
- **Diagnostics:** `herald doctor` (`mcp` check) checks enabled servers for missing/non-executable `stdio` binaries, warns on bare (non-absolute) `stdio` commands, flags `http`/`sse` capability mismatches against the live ACP handshake, and reports `missing` or `blocked` `${VAR}` placeholders without ever printing resolved secret values.

### Use herald as an MCP server (`herald mcp serve`)

Let any MCP-compatible IDE or agent (Cursor, Claude Code, Antigravity, Windsurf) delegate background Kanban tasks and waves to your running Herald daemon:

```json
{
  "mcpServers": {
    "herald": {
      "command": "herald",
      "args": ["mcp", "serve"]
    }
  }
}
```

`herald mcp serve` speaks newline-delimited JSON-RPC 2.0 over stdio and proxies calls to `http://127.0.0.1:<wsPort>` using `~/.herald/daemon.token`. Exposed tools: `herald_list_projects`, `herald_list_tasks`, `herald_get_task`, `herald_create_task`, `herald_create_wave`, `herald_list_waves`, `herald_cancel_task`, `herald_unblock_task`, `herald_search_memory`, and `herald_get_usage`, `herald_stats`, `herald_sleep`.

## Files and photos

The hub can hand files to you in chat, and you can hand files to the agent.

**Outgoing (`MEDIA:` lines).** A hub assistant reply — or the output of a cron **prompt** job — may end with one line per file:

```
MEDIA:/absolute/path/to/report.pdf
```

The line disappears from the message and the file is delivered to Telegram: images (`png`, `jpg`, `jpeg`, `gif`, `webp`) arrive as photos, everything else as a document named after its basename. The file must be an existing regular file of at most `telegram.maxAttachmentBytes` (default 20 MB, hard cap 49 MB); a missing, unreadable or oversized file becomes one `⚠️ attachment not sent: <name> (<reason>)` line under the reply instead. Send order is text first, then files.

`MEDIA:` is honoured **only** for the hub assistant's final reply and cron prompt jobs. It is deliberately ignored in cron **script** output, in `herald send` and in Kanban task notices — a script or a worker must never be able to push arbitrary files from your disk into your chat.

Every delivered file is recorded in the chat history as a `📎 /absolute/path` line, so the conversation stays a valid record on every surface.

**Incoming (photos and documents).** Send a photo or a document (with or without a caption) to the bot from an allowlisted user: it is downloaded (`telegram.maxInboundBytes`, default 20 MB — larger files get a `⚠️ <name> is too large …` reply and are not downloaded) and saved under `~/.herald/inbox/` as `<yyyymmdd-hhmmss>-<name>` (directory mode `0700`, file mode `0600`). The caption becomes the chat message; without a caption the message is `📎 <name> (<mime>, <size>)`. The agent sees the saved path, and images additionally reach it as image blocks — but only when the agent advertises image prompt support; otherwise the path appears in the text only.

**Terminal (`/attach`).** In `herald chat`, `/attach <path>` validates a local file (regular file, ≤ 20 MB) and stages it client-side; the next message you send carries it (`📎 staged: …` confirms each stage; several `/attach` lines accumulate, and an empty line sends just the staged files). `/attach` is a client-side command — the path never travels as text. API clients (`wss://…`, `POST /api/messages`) pass an `attachments` list instead; entries pointing at missing or relative paths are rejected with `invalid_attachments`.

## Voice input (Telegram, Web UI, and TUI)

Herald shares one local, shell-free speech-to-text engine across all three surfaces:

- **Auto-detection & setup:** run `herald voice status` to inspect readiness or `herald voice setup` to install local dependencies (on Apple Silicon macOS it offers `uv tool install mlx-whisper` / `pipx install mlx-whisper` and `brew install ffmpeg`). Auto-detection tries `mlx_whisper` (default model: `mlx-community/whisper-large-v3-turbo`, overridable via `voice.model`), then `whisper-cli`/`whisper-cpp` (with a `ggml-*.bin` model from `WHISPER_MODEL`, `~/.herald/models/`, or `/opt/homebrew/share/whisper-cpp/`), then `whisper`.
- **Languages & mixed-language dictation:** omit `voice.language` or set it to `"auto"` (default) for automatic multilingual detection (e.g. Russian + English). Pin a primary language with `herald voice language ru` (or `/voice lang ru` in TUI). Set `voice.initialPrompt` (via `herald voice language --prompt "..."` or during `herald voice setup`) to bias Whisper toward keeping English technical terms, acronyms, and identifiers in Latin script during mixed-language speech.
- **Custom STT command:** set `voice.command` in `config.json` (argv array, never run through a shell) using `{file}` and optional `{lang}` placeholders (and optional `voice.model` / `voice.initialPrompt` for `mlx_whisper` / `whisper`):

  ```json
  "voice": {
    "enabled": true,
    "model": "mlx-community/whisper-large-v3-turbo",
    "language": "auto",
    "initialPrompt": "Mixed Russian and English technical speech. Keep English words, acronyms, and identifiers in English.",
    "autoSend": false
  }
  ```

- **Telegram:** send a voice note or audio file from an allowlisted user. Herald downloads it to `<home>/tmp/`, transcribes locally, replies `🎙 <transcript>`, and routes it like a text message (including commands and reply-to-blocked answers).
- **Web UI:** click **Mic** in the composer (`MediaRecorder` → `POST /api/voice/transcribe`, with automatic browser Web Speech API fallback when no local STT backend is installed).
- **TUI:** press **`Ctrl+R`** (or run `/voice`) to record via `rec`/`sox`/`ffmpeg` (or `voice.recordCommand`), or run `/voice lang [auto|en|ru|...]` to view or switch recognition language live. Press `Ctrl+R`/`Enter` again to stop and insert the transcript into the composer, or `Esc` to cancel. When no STT backend or recorder is available, the `Ctrl+R voice` hint, `/voice` slash entry, and `/help` voice rows are hidden automatically.

## Mobile PWA & remote access (Tailscale)

The embedded Web UI ships a manifest (`/manifest.webmanifest`), icon (`/icon.svg`), and minimal service worker (`/sw.js` — **never caches `/api/*` or `/ws`**) so you can install it on your phone's home screen.

Keep Herald bound to `127.0.0.1:47310` and publish it privately to your own tailnet with Tailscale Serve:

```sh
tailscale serve --bg --https=443 http://127.0.0.1:47310
```

Then open `https://<your-machine>.<tailnet>.ts.net/#token=<daemon.token>` on your phone and tap **Add to Home Screen**.

> **Security:** Never use `tailscale funnel` or expose port `47310` to the public internet. Herald's loopback server is designed for private tailnet / SSH tunnel access only.

Over-long assistant replies and notices can be sent as a single Markdown file instead of message chunks: set `"telegram": { "longMessages": "document" }` and anything above 4000 characters (after HTML escaping) is written to a temp `.md`, sent as a document with a 200-character caption, and deleted. Approval prompts are never converted. This also holds when a streaming preview of the reply is already on screen: the preview is edited down to the caption and the full text follows as the document (if Telegram rejects that edit, the reply falls back to the usual chunks).

## Event hooks

Put an executable in `~/.herald/hooks/` named after a hub lifecycle event — exactly `<event>` or `<event>.<ext>` (`task_finished`, `task_finished.sh`, `task_finished.py`) — and the daemon runs it, fire-and-forget, every time that event fires. A hook never delays or changes what it observes: a missing, slow or failing hook only produces a line in `herald logs`.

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

**Contract.** The payload is one JSON document on stdin (every string redacted like the logs), the process runs with the cwd set to the hub home, the sanitized environment of every other child process (`buildSafeAcpEnv`: no `TELEGRAM_BOT_TOKEN` / `DAEMON_TOKEN`, nothing from `.env`) plus three variables — `HERALD_EVENT`, `HERALD_HOME`, `HERALD_HOOK` (the hook's own path) — and `hooks.timeoutSec` seconds (default 30) to finish; the whole process group is killed on expiry (`SIGTERM`, `SIGKILL` two seconds later). The last 2 KB of stdout and stderr go to `daemon.log`, redacted like every other log line (`hooks: <event>/<name>: ok` or `exited with code N` — a hook killed by a signal logs the signal name instead — then `hooks: <event>/<name> stderr: …`); a non-zero exit is a warning there and nothing else. Hooks are not queued: a slow hook simply overlaps the next event.

**Safety.** Only a regular file owned by you, not writable by group/others and executable by you runs; anything else in `hooks/` is skipped with a log line, and `herald doctor` lists it with the fix (`chmod +x`, `chmod go-w`, remove or `sudo chown`). Files named after an unknown event never run — doctor says so too — and dotfiles are ignored. `hooks.enabled: false` switches the whole feature off; the directory itself is created by `herald init` with mode `0700`. When the daemon shuts down, in-flight hooks are killed and the events the shutdown itself raises (interrupted tasks, cancelled approvals, aborted cron ticks) are not delivered: a task interrupted by a restart is reported by `task_recovered` on the next start.

A minimal hook — the shipped [`examples/hooks/task_finished.sh`](examples/hooks/task_finished.sh) shows a macOS notification:

```sh
#!/bin/sh
# ~/.herald/hooks/task_finished.sh — chmod 755 after copying.
payload="$(cat)"                       # the JSON payload
printf '%s\n' "$payload" >> "$HERALD_HOME/logs/task-finished.jsonl"
```

Hooks are a convenience surface for the local user: they run with your privileges, so treat `hooks/` like `~/.ssh` — nothing in there should be writable by anyone else.

## Memory and persona

Three Markdown files in the hub home shape the hub assistant: its persona, who the user is, and what is true about the setup in every session. `herald init` writes each one as a short template made only of HTML comments (`<!-- … -->`), and comments never count — an untouched file changes nothing in the prompt. Delete the comment markers and write plain text to activate a file; edit it with any editor (`herald memory path --file soul` prints where it is) or let the assistant and the CLI append entries.

| File | What goes there | Reaches | Limit |
| --- | --- | --- | --- |
| `~/.herald/soul.md` | Persona: who the assistant is, tone, language | hub chat only — the first paragraph of the hub prompt | `memory.soulMaxChars` (1500) |
| `~/.herald/user.md` | The user: role, preferences, standing conventions | hub chat (right after the profile lines) and cron **prompt** jobs | `memory.userMaxChars` (2500) |
| `~/.herald/memory.md` | Environment facts and conventions that hold in every session | hub chat and cron **prompt** jobs | `memory.memoryMaxChars` (2500) |
| `~/.herald/projects/<slug>/memory.md` | Project facts: what is true about one repository in every task — build, test and release commands, conventions, pitfalls | every **worker** and **judge** session of that project's tasks, and the **reflector** after a task of that project finishes — never the hub chat prompt or cron jobs | `memory.projectMaxChars` (1500) |
| `~/.herald/workflows/*.md` | Procedures: how a recurring kind of work should be done, imperative and step by step | hub chat (whole files, re-read on every daemon start) | none |
| skills (`skills/<name>/SKILL.md`, `herald skill …`) | Learned procedures with a trigger description, shared with task workers and curated over time | hub chat (index + protocol) and task workers | per-skill size limits |

Rule of thumb: *who you are* goes in `soul.md`, *who the user is* in `user.md`, *what is true about the setup* in `memory.md`, *what is true about one repository* in its project facts file, *how to do X* in a workflow file or a skill. A fact file holds short declarative entries, one per line (`- Prefers Russian answers, code and commands as-is`); keep it under its limit — a longer file is cut at the limit when injected, with a line in `herald logs` and a warning (with the numbers and the fix) from `herald doctor`.

**Where the text lands.** The hub system prompt is built as: `soul.md` → the base lines (room, surfaces, `Profile`, timezone, model) → `user.md` → `memory.md` → projects, CLI lines and rules → workflows → skills → protocols. Cron prompt jobs get `user.md` and `memory.md` only (the persona stays with the chat). The files are read whenever a hub session starts or is loaded (after `/new`, an idle reap or a daemon restart) and before every cron prompt turn, so a fact saved with `herald memory add` is in the next hub session without a restart; the session that is already warm keeps the prompt it started with.

**Project facts.** `user.md` and `memory.md` are the hub assistant's and cron's — global. What holds for one repository (`- Release is \`bun release\`, never npm`, `- Migrations are written by hand`) goes into that project's facts file, `~/.herald/projects/<slug>/memory.md`, with `--project <slug>` on any `memory` verb; the first `add` creates the file from a commented template, so a project without facts has no file. Every **worker** session of the project's tasks gets its comment-stripped text appended to the system prompt as `Project facts (<slug>) — what is true about this repository in every task:` — after the workflow text and before the skills appendix — and every **judge** session of the same task gets the same block, so the diff is checked against the project's conventions too. The file is read when a session starts, so a fact saved before a task runs reaches it without a restart. The hub chat prompt never carries project facts (the hub session is project-agnostic) and neither do cron jobs: the assistant reads them with `herald memory show --project <slug>` and corrects them with `memory add|patch|remove … --project <slug>` from your terminal or from chat. The reflector writes to it on its own: after a task of that project finishes it may return one durable fact about the repository, which `auto` mode appends through the same backup → ledger (`learn`) → atomic write path as `consolidate` — undo with `herald skill rollback memory/project/<slug> --entry <ledger-id>` — and `propose` mode posts to chat as the exact `herald memory add "<fact>" --project <slug>` command (see [Automatic learning](#automatic-learning)). A candidate that repeats an existing entry (case, whitespace and trailing dot ignored, containment in either direction) is skipped, not an error. When adding a learned fact would push the file over its limit — or when a write leaves usage at ≥ 90% — and `memory.autoConsolidate` is `true` (default), the daemon runs at most one read-only `models.curator` consolidation pass (guarded by a per-file in-flight lock and cooldown) and retries saving the fact once; if it still does not fit or `memory.autoConsolidate` is `false`, it falls back cleanly to the `not saved` notice.

**From the terminal.**

```sh
herald memory show                      # all three files with <chars>/<limit> and their state
herald memory show --file user          # one file
herald memory add "Prefers short answers" --to user
herald memory add "The staging app runs on port 47310"   # default: memory.md
herald memory add "Release is bun release, never npm" --project web   # that project's facts file: projects/web/memory.md
herald memory patch "The staging app runs on port 47310" --with "The staging app runs on port 47311"   # correct one entry in place
herald memory remove "port 47310"       # every entry containing the substring, comments stay
herald memory consolidate --to user      # a full file: an agy session rewrites it inside the limit (backed up)
herald memory show --project web        # one project's facts; plain `memory show` lists every existing project file
herald memory path --file soul          # the path alone, for $EDITOR
```

`add` refuses an exact duplicate and an entry that would push the file over its limit (exit 1, the file untouched); `remove` exits 1 when nothing matches. Correct one entry with `herald memory patch "<old words>" --with "<new>"`: the one entry containing `<old words>` is rewritten as a whole into `- <new>` — `<new>` is the complete new entry text, an inline comment on that line is dropped and everything else stays byte-for-byte — and the command prints `patched <file>: "<old>" → "<new>" (<chars>/<limit> chars)`; it exits 1 with the file untouched when no entry or two and more entries contain the words (`error: ambiguous: 2 entries contain … — name a longer span`), when `<new>` is already an entry, or when the result would exceed the limit. All three are reserved for your terminal: under `HERALD_ROLE=worker`, `judge`, `reflector` or `curator` (the sessions the daemon spawns for tasks) they refuse before touching anything, like skill writes. `--file` belongs to `show` and `path`: on `add`, `patch` or `remove` it is a usage error (`error: --file cannot be combined with <verb>`, exit 1, nothing written) — the file is picked with `--to`.

**When the file is full.** `add` refuses an entry that would push a file past its limit instead of cutting the file. Run `herald memory consolidate [--to user|memory] [--project <slug>]` (default: `memory.md`; a project's facts file with `--project`): one read-only **agy** session — the reflector's setup with `models.curator`, `HERALD_ROLE=curator`, the hub home as cwd, no tools, bounded by `memory.consolidateTimeoutSec` (120 s) — gets the file's entries numbered together with the limit and proposes a shorter list (overlapping entries merged, verbose ones reworded, nothing that is still true dropped, same language, one `- ` entry per line). The model never writes the file: the CLI validates the proposal — both `<<<MEMORY` … `MEMORY>>>` markers, every non-blank line an entry, at least one entry, within the limit, different from the current text, no more entries than before, no repeated entry, no secret from `.env`/`daemon.token` — and only then snapshots the file into `skills/.backups/`, appends the `memory_consolidate` ledger entry (`skill log` lists it) and rewrites the file atomically with its comment blocks on top (an inline `<!-- … -->` note on an entry line moves up there as its own comment line). It prints `consolidated <file>: <before> → <after> chars (<limit>), entries <n1> → <n2>, backup <ledger-id>`; `--dry-run` prints `would consolidate <file>: …` and writes nothing. Every refusal exits 1 with the file byte-identical: `nothing to consolidate`, `consolidate: session failed: <error>` (geo-block, quota, timeout), or the rule the proposal broke. `--to soul` is refused — `soul.md` is persona prose, not entries. `herald doctor` warns at 90 % of a limit, before that happens, with the fix `run "herald memory consolidate --to <kind> [--project <slug>]"`. For automatic reflection writes, `memory.autoConsolidate` (default `true`) runs one consolidation pass automatically when a fact hits the budget or pushes usage to ≥ 90 % (with per-file in-flight locking and cooldown to prevent loops). **To undo:** `herald skill rollback memory/<kind> --entry <ledger-id>` (kind `user`, `memory` or `project/<slug>`) restores the previous text byte-for-byte; the rollback is snapshotted too, so running it again without `--entry` redoes the consolidation.

**From chat.** The hub prompt carries the memory protocol: when you state a durable fact or preference about yourself or your environment, or correct how the assistant should work, it saves the fact at once with `herald memory add "<short declarative fact>" [--to user]`, corrects an entry with `herald memory patch "<old words>" --with "<new text>"`, removes entries that are no longer true with `herald memory remove "<substring>"`, and keeps the files within their limits (`herald memory show` prints the size). For a fact about one project it uses `--project <slug>`: `For a fact about one project: <cli> memory add "<fact>" --project <slug>.` — the fact then reaches every worker and judge of that project, never the hub prompt itself. Procedures it learns on the way still go to the skill store, not to these files. When memory add refuses because the file is at its limit, it runs `herald memory consolidate [--to <file>] [--project <slug>]` and retries the add.

**Hermes memory in and out.** herald's fact files and Hermes' memory hold the same kind of truths — who you are, what is true about the setup, what is true about one repository — and two commands move them, merge-only and never overwriting:

```sh
herald memory import --from-hermes                        # USER.md → user.md, MEMORY.md → memory.md: deduplicated, ledger-backed
herald memory import --from-hermes --hermes-profile work  # a named Hermes profile: ~/.hermes/profiles/work/memories
herald memory import --from-hermes --to project:web       # MEMORY.md → projects/web/memory.md (USER.md still → user.md)
herald memory import --from-hermes --dry-run              # the plan per file — nothing written, the same exit code as the real run
herald memory export --to-dir ~/hermes-memory             # USER.md + MEMORY.md in Hermes' format
herald memory export --to-dir ~/hermes-memory --project web   # … plus web/MEMORY.md from that project's facts
```

`import` reads `~/.hermes/memories/USER.md` and `MEMORY.md` (Hermes joins its entries with `§` lines; a multi-line entry becomes one herald entry, its line breaks turned into spaces) and appends every entry to `user.md` / `memory.md` as `- <entry>` under the same limit, duplicate and atomic-write rules as `memory add`: an entry the file already holds is skipped (counted as a duplicate), the first entry that does not fit stops that file with the rest listed as `not added` and exit 1 — make room with `herald memory consolidate` and import again; the entries that did fit stay, each changed file backed up and written to the ledger as `import`, so `herald skill rollback memory/<kind> --entry <ledger-id>` restores the text from before the import. With `--to project:<slug>` the `MEMORY.md` entries go to that project's facts file instead (created from its template when absent), `USER.md` always goes to `user.md`. `export` is the mirror image: it writes `USER.md` and `MEMORY.md` in Hermes' format — plus `<slug>/MEMORY.md` for `--project <slug>` — never overwrites without `--force`, and warns when a file exceeds Hermes' budgets (USER.md 1375, MEMORY.md 2200 chars). Hermes has no import command — copy the exported files into `~/.hermes/memories/` (default profile) or `~/.hermes/profiles/<name>/memories/`. Both verbs are reserved for your terminal like `add`.

## Search

Everything the hub stores about its work is searchable: task titles, bodies, result summaries and error texts, plus every chat message (terminal, Telegram, cron). `herald search` runs a full-text query over `hub.db` — SQLite FTS5 indexes over `messages` and `tasks`, kept in sync by triggers and ranked with `bm25` — and prints one line per hit, best match first. Cyrillic and Latin text both work, case-insensitively.

```sh
$ herald search "geo-block"
2026-12-14  task  t_4f0c2a9e1b7d  done   Fix the judge probe  ·  the agy judge is «geo-blocked» today: FAILED_PRECONDITION
2026-12-14  chat  assistant cli (t_4f0c2a9e1b7d)  ·  The judge was «geo-blocked» again this morning
herald search "крон reload" --limit 5        # several words: every word must appear (AND), each as a phrase
herald search geo-block --tasks               # tasks only; --chat is messages only
herald search deploy --since 2026-12-01       # only hits from that date on (local midnight)
herald search deploy --json                   # { "query": "...", "hits": [ { kind, id, createdAt, score, excerpt, … } ] }
```

Each line is `<date>  task  <id>  <status>  <title>  ·  <excerpt>` for a task or `<date>  chat  <role> <source> [<task id>]  ·  <excerpt>` for a message; the excerpt is a window around the match with the matching words in `«…»`. A query is split on whitespace, quotes are stripped and every remaining word is searched as a phrase (so `FAILED_PRECONDITION` matches even though the indexer treats `_` as a separator); a query with no word in it exits 1 (`error: search: empty query`). `--limit` is 1–100 (default 20).

From chat, `/search <query>` answers with the top 8 lines without a model turn (`/search` alone prints the usage), and the hub prompt tells the assistant to search first whenever you ask about earlier work or conversations.

Facts are searchable too: `herald search "<query>" --facts` (from chat `/search facts <query>`) scans every entry of `user.md`, `memory.md` and each configured project's facts file — a plain case-insensitive scan with no index, so the schema and the default search stay as they are. Every word of the query must appear in the entry; hits with more words matched come first, then file order (user, memory, projects in config order) and entry order. Each line is `facts  <id>  <title>  ·  <excerpt>` — the id `user#<n>` / `memory#<n>` / `project/<slug>#<n>`, the title `user.md` / `memory.md` / `project <slug> facts`, the excerpt the whole entry with every matching word in `«…»` — and `--json` rows are `{ "kind": "facts", "id", "title", "excerpt" }`. `--facts` is exclusive with `--tasks` / `--chat`, `--since` does not apply (entries carry no date), and the search needs no `hub.db`: it works in a home whose daemon never started.

```sh
$ herald search "bun test" --facts
facts  memory#2  memory.md  ·  Тесты: «bun» «test» && «bun» x tsc --noEmit
facts  project/herald#1  project herald facts  ·  Run gates: «bun» «test» before every merge
herald search gates --facts --json           # { "query": "gates", "hits": [ { "kind": "facts", "id": "project/herald#1", … } ] }
```

The index is maintained by the database itself: the migration that introduces it backfills the existing rows, every later insert, update and delete goes through triggers, and each time the database is opened herald checks that the index is complete and structurally sound and rebuilds it when it is not — so a hub.db written by an older version, or one repaired by hand, needs nothing from you. On a SQLite build without FTS5 the same commands fall back to a plain scan of the content tables; results and lines are the same, only the ranking is by date.

## Security notes

- **Defense in depth with optional OS-level worker sandbox (`guardrails.sandbox: "os"`):** wraps non-general worker ACP child processes in macOS Seatbelt (`sandbox-exec`) or Linux `bwrap`, denying reads of `~/.ssh`, `~/.aws`, `~/.gnupg`, `~/.kube`, `~/.docker`, `~/.config/gcloud`, `~/.netrc`, and hub `.env`/`daemon.token` while restricting writes to the task worktree, `.git`, `/tmp`, and standard agent caches.
- **Interactive Diff Review (Web UI):** inside the Task Detail Drawer, click `+` on any diff line to queue inline comments and hit **Request changes** to send formatted review feedback back to the worker on the same task worktree.

- The HTTP/WS server binds to `127.0.0.1` only and requires `Authorization: Bearer <daemon.token>`; the token is generated by `init` with mode `0600`. `herald ui` passes it only via URL hash fragment (`#token=…`, never printed to stdout/stderr), and the Web UI scrubs it from the address bar into `sessionStorage`.
- `agy acp --stdio` (and every `git`, `launchctl`, finalizer, monitor-command and script-command child) is spawned with a sanitized environment (`buildSafeAcpEnv`): a copy of the daemon's environment with the hub secret keys (`TELEGRAM_BOT_TOKEN`, `DAEMON_TOKEN`) removed and `PATH` prefixed by the resolved Node `>= 24` bin directory — nothing from `~/.herald/.env` is ever exported into a child process.
- Secret values (`TELEGRAM_BOT_TOKEN`, `DAEMON_TOKEN`, anything in `.env`) are replaced by `[REDACTED]` in logs, chat messages, approval prompts and error outputs.
- Permission policy uses 4 fail-closed layers enforced through ACP `session/request_permission`: (1) `denyPatterns` always win, (2) `requireApprovalPatterns` always ask (never suggest auto-allow rules) — and in `auto` mode both the built-in `AUTO_REQUIRE_HUMAN_PATTERNS` hard floor (`git push --force*`, `git push --delete`/`-d`/empty-source refspec deletion `git push ... :<ref>`, `npm publish`, `kubectl delete`, `terraform destroy`, `sudo`, `chmod -R 777`, destructive `rm -rf`/`rm -fr` targeting `/`, `/*`, `~`, `$HOME`, `/Users`, `/System`, `/etc`, `/var` (excluding `/var/folders/*` and `/var/tmp/*`), `/usr`, or `..`) and hard-floor secret/guardrail self-protection (`~/.ssh`, `~/.aws`, `~/.gnupg`, `~/.kube`, `~/.netrc`, `~/.npmrc`, macOS Keychain dumps, `.env`/`.env.*` except `.env.example`/`.env.sample`/`.env.template`, `daemon.token`, direct `hub.db` writes outside CLI, and edits to Herald's own `config.json`) ALWAYS require human approval and never delegate to the AI supervisor, (3) `mcpPolicy` (`server:tool` → `server` → `*`), `allowCommandPatterns` (safe against chaining/quote evasion), and read-only `allowedReadPaths` (symlink-safe, `~/`-expanded), and (4) `guardrails.mode` (`auto`, `workspace`, `supervised-shell`, `strict`) with optional per-project `projects[].guardrails` overrides (including `supervisor.model` and `supervisor.timeoutSec`, default `45`) that can never remove global `denyPatterns`. In `auto` mode, routine local development across the active workspace, registered `projects[]`, and temp/scratch dirs uses a 0ms fast-path while ambiguous, external-network, remote-access, or out-of-bounds actions route to the read-only AI supervisor (with a bounded per-session `allow`-only cache cleared on reset/new session). Safe approval requests offer **Once**, **Session**, and **Always** scopes across TUI, Web UI, and Telegram; the first answer resolves a prompt and duplicate clicks are rejected.
- **Scope of the guardrails (verified live against `agy acp --stdio` 1.5.30):** the hub only sees permission requests the agent actually emits. In the agent's `default` mode it auto-approves file reads/writes inside the workspace and commands its own permission settings classify as safe (e.g. `echo`), so those never reach `denyPatterns`/`requireApprovalPatterns`. Commands outside that allowlist (e.g. `git …`) do emit `session/request_permission` with exactly two options (`allow`/`allow_once`, `deny`/`reject_once`) and a `run_command` tool call whose `rawInput.CommandLine` holds the command; the guardrails evaluate that payload and answer with the matching option id. Tighten the agent's own permission settings if you need every action gated.
- `scripts/verify-live-acp.ts` re-checks this contract against the real binary (`bun run scripts/verify-live-acp.ts`, add `--with-permission` for the guardrail path); `test/fixtures/mock-acp-server.ts` mirrors the same wire shapes so `bun test` stays offline.
- Telegram messages from user ids not in `telegram.allowedUserIds` are ignored.
- This repository must stay free of secrets, private URLs, company names and personal paths; report issues without pasting your `~/.herald/`.

## Development

```bash
bun install
bun test                 # offline: mock ACP stdio server, no live agy/Telegram calls
bun x tsc --noEmit       # strict typecheck
```

CI (`.github/workflows/ci.yml`) runs these gates on every push; `.github/workflows/release.yml` runs them again on every `v*` tag before it builds the release archives, publishes the npm package and updates the Homebrew tap (see *Publishing a release*).

Layout: `src/cli.ts` (entry point, argument parsing, every command), `src/config.ts` (Zod config + `.env` loader), `src/db.ts` (SQLite WAL schema), `src/kanban/` (state machine, worktrees, worker pipelines, dispatcher), `src/acp/` (env resolver, permission policy, `AgyAcpRunner`, `agy usage` spawn), `src/hub/` (system prompt, unified chat orchestrator), `src/channels/` (WS server, Telegram bot, terminal chat/TUI, embedded Web UI), `src/cron/scheduler.ts`, `src/hooks.ts` (lifecycle event hooks), `src/service/launchd.ts`, `src/doctor.ts`, `src/daemon.ts` (wiring), `src/redact.ts` (secret redaction), `src/util.ts`.

Commit messages follow `feat:` / `fix:` / `chore:` / `test:`; never commit with `--no-verify` and never force-push.

## Publishing a release

herald is published as a **public repository built from a clean snapshot**: the private repository, with its full task history, is never pushed. Every release adds one commit and one annotated tag (`v<version>`) to the public repository, and the public history is append-only — nothing is ever rewritten or force-pushed.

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
HERALD_PUBLIC_IDENTITY="<Name <email>>" scripts/publish-snapshot.sh --remote <url> --push

# First publication only, while the public repository is still empty:
scripts/publish-snapshot.sh --remote <url> --init     # dry run
scripts/publish-snapshot.sh --remote <url> --init --push --identity "<Name <email>>"
```

Every run checks that `package.json` `version` and the top `## [x.y.z]` heading of `CHANGELOG.md` agree (it refuses otherwise), installs the snapshot (`bun install --frozen-lockfile`: the Bun package cache or network access to the registry is needed) and runs the hygiene test (`bun test ./test/examples.test.ts`) on the exact bytes that will be published, and makes the commit `herald <version> — <CHANGELOG headline>` and the annotated tag `v<version>`. The headline is the first line of that version's `CHANGELOG.md` section — the lead line before its `###` subsections, a leading `- ` stripped — and falls back to the heading text without its version when the section has no such line. The commit and the tag are made under a **public identity** — `--identity "<Name <email>>"` or the `HERALD_PUBLIC_IDENTITY` environment variable (the flag wins) — and **a push requires it**: `--push` without one is a usage error before anything is built, so no release is ever published under a git-config identity (the author, committer and tagger of the public commit and tag are exactly this identity). A GitHub noreply address (`<ID>+<login>@users.noreply.github.com`) is the way to keep any real email out of the public metadata. The identity is used inside the temp release repository only, is never written to any git config or to the repository, and is named in the dry run's summary. A dry run needs no public identity: it previews the release under your git identity (`user.name` / `user.email`, refused when unset) and its summary carries a note saying a push needs the public one. `--ref <commit | tag | branch>` publishes something other than `main`; `--help` lists everything. This is how a release looks in the public history — one commit and one tag per version, each the complete tree at that version:

```
a1b2c3d (tag: v0.2.0) herald 0.2.0 — Cron failures are reported in chat
9f8e7d6 (tag: v0.1.0) herald 0.1.0 — First public release.
```

A push is never forced: when the remote has moved on, git rejects it and the script reports that (exit 1) instead of overriding anything.

`--init` is used for the first publication only, while the public repository is still empty; leave it out for every later release. The remote URL is given with `--remote` (or the `HERALD_PUBLIC_REMOTE` environment variable) and is never stored in the repository.

**The GitHub Release follows the tag.** Pushing `v<version>` starts `.github/workflows/release.yml`, which publishes the Release — there is no `gh release` step to run by hand:

- `gates` runs the CI gates and refuses a tag that is not `v<package.json version>` — nothing is built for it.
- `build` runs `scripts/build-binary.sh --target …` for `darwin-arm64`, `darwin-x64`, `linux-x64` and `linux-arm64`, each on a runner of that CPU: every binary answers `--version` before it is archived as `herald-darwin-arm64.zip`, `herald-darwin-x64.zip`, `herald-linux-x64.tar.gz` and `herald-linux-arm64.tar.gz` (each the directory `herald-<target>/`).
- `release` (macOS) puts `SHA256SUMS` over the four archives, signs and notarizes the two macOS archives **when the Apple secrets are configured** on the repository (`APPLE_CERTIFICATE_BASE64`, `APPLE_CERTIFICATE_PASSWORD`, `APPLE_SIGNING_IDENTITY`, `APPLE_TEAM_ID`, `APPLE_ID`, `APPLE_APP_SPECIFIC_PASSWORD` — all optional; without them the archives are published as built), and creates the Release for the tag with the four archives and the checksums. Its title is `herald <version> — <CHANGELOG headline>` and its notes are the version's `CHANGELOG.md` section — the same rule as the release commit: `scripts/release-notes.sh --subject <version>` and `scripts/release-notes.sh <version>` print them from a checkout.
- `npm` (ubuntu-latest, beside `release` — it needs the gates only) publishes the package `antigravity-herald` to npm: Bun packs the tarball from the `files` whitelist of `package.json` (`bun pm pack` prints the file list into the log), `actions/setup-node` registers the public npm registry, and `npm publish --access public --provenance` publishes the package — the same whitelist, packed once more by npm's own packer — with a provenance signature; provenance requires the `repository` field of `package.json` to name this repository. The npm page then names the commit and the workflow that built the package. The credentials are the repository secret `NPM_TOKEN` (a granular access token with publish permission, which bypasses the OTP prompt; npm caps write-enabled granular tokens at 90 days (7 by default), so the secret needs renewing before it expires). npm is moving CI publishing to trusted publishers — the OIDC token of the workflow run, which this job already requests — and retires token-based publishing; the token is what the job needs until that switch.
- `tap` (ubuntu-latest, after `release` — it hashes the archives as published, signed or not) updates the Homebrew tap: it downloads the four archives from the new Release (`gh release download`), takes the sha256 of each (`shasum -a 256`), renders the tap's `Formula/herald.rb` with `bun run scripts/render-formula.ts --version <version> --darwin-arm64 <sha256> --darwin-x64 <sha256> --linux-arm64 <sha256> --linux-x64 <sha256>`, commits it as `herald <version>` and pushes it to `domovikfuture/homebrew-tap`. A tap that already carries this version's formula is left as it is. The formula text lives in `scripts/herald.rb.tmpl`: one `url`/`sha256` branch per platform, `bin.install "herald"` and `(share/"herald").install "examples"` — the layout `herald init` finds `examples/` through (`../share/herald/examples/` next to the executable) —, a `test do` block and the caveats. The credentials are the repository secret `HOMEBREW_TAP_TOKEN` — a fine-grained token with **Contents: read and write on `domovikfuture/homebrew-tap` only**, which reaches the tap's checkout alone and is never echoed. Before the first release that updates the tap, set both up once: `gh repo create domovikfuture/homebrew-tap --public --add-readme` (the job checks out the tap's default branch and pushes to it, so the repository needs that first commit — an empty one has no branch to push to) and `gh secret set HOMEBREW_TAP_TOKEN --repo domovikfuture/antigravity-herald`.

A failed gate, target or notarization fails the workflow before the Release exists: fix the cause and re-run it. A Release that was already created is left alone (`gh release create` refuses a second one for the same tag) — delete it by hand if its upload was cut off, then re-run.

The `npm` job is independent of `release`: it needs the gates only, so a missing or invalid `NPM_TOKEN` fails it after the Release exists — add the secret and re-run that job alone. A version that is already on npm is refused by the registry (`npm publish` never overwrites): the next release publishes the next version. Manual fallback, when the job cannot run at all: from a clean `main` that carries the release, `bun pm pack && npm publish --access public` on an npm account with publish rights (`npm login`) — a manual publish carries no provenance signature, which only a workflow run can produce.

The `tap` job runs once the Release exists: a missing or under-permissioned `HOMEBREW_TAP_TOKEN` fails the push only — the Release and the npm package are in place; fix the secret and re-run that job alone. Manual fallback, when the job cannot run at all: download the archives of the released tag, hash them, render the formula by hand and push it from a checkout of the tap:

```bash
gh release download v<version> --pattern 'herald-*'
mkdir -p <tap checkout>/Formula              # the first time only: a fresh tap has no Formula/ yet
bun run scripts/render-formula.ts --version <version> \
  --darwin-arm64 "$(shasum -a 256 herald-darwin-arm64.zip | awk '{print $1}')" \
  --darwin-x64 "$(shasum -a 256 herald-darwin-x64.zip | awk '{print $1}')" \
  --linux-arm64 "$(shasum -a 256 herald-linux-arm64.tar.gz | awk '{print $1}')" \
  --linux-x64 "$(shasum -a 256 herald-linux-x64.tar.gz | awk '{print $1}')" \
  > <tap checkout>/Formula/herald.rb
git -C <tap checkout> add Formula/herald.rb
git -C <tap checkout> commit -m "herald <version>" && git -C <tap checkout> push
```

The digests come from the archives as published, never from a local build (whose macOS bytes differ from the signed ones). Without a flag, with a flag twice, or with a version that is not `x.y.z` (a leading `v` is dropped) or a digest that is not 64 hex characters, the renderer exits 2 and names the problem.

## License

[MIT](LICENSE)
