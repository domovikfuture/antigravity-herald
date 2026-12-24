# `agy-hub` — Open-Source Antigravity (`agy`) Hub & Task Orchestrator Design

*Renamed 2026-12-21: this project is now `herald` (npm package `antigravity-herald`); "agy-hub" below means herald.*

**Date:** 2026-12-14  
**Repository:** `/Users/Shared/agy-hub` (public open-source TypeScript + Bun project, MIT license)  
**User Runtime Dir:** `~/.agy-hub/` (per OS user / per profile, never committed to git)  
**Stack:** TypeScript + Bun (`bun:sqlite`), `agy acp --stdio` (`@agentclientprotocol/sdk`), Telegram Bot (`grammy`), macOS `launchd` (with Linux `systemd` unit generation optional)

---

## 1. Intent & Why Now

Provide a clean, zero-extra-API-key, open-source daemon and CLI that turns Google's **Antigravity CLI (`agy`)** into a 24/7 asynchronous assistant and coding orchestrator with:
- **Zero extra LLM billing:** every chat turn, background coding task, review pass, and cron run executes via `agy acp --stdio` on the user's existing Google Antigravity account.
- **One unified conversation:** Terminal (`agy-hub chat`) and Telegram DM are synchronized views of one live hub session.
- **Public repo vs private profile split:** `/Users/Shared/agy-hub` contains **zero** company/personal secrets, repo paths, colleague names, or custom ticket rules. Any user clones `agy-hub`, runs `agy-hub init`, and drops their own workflows, projects, approval rules, and cron scripts into `~/.agy-hub/` (which naturally isolates multiple OS user profiles, e.g. a `work` account and a `personal` account on the same machine).

---

## 2. Goals, Non-Goals, Anti-Goals

### Goals
1. **Generic, reusable open-source platform (`agy-hub`):**
   - `agy-hub init` wizard + documented `examples/` profiles (`work-pr-gated`, `personal-direct-merge`).
   - Single Bun daemon (`agy-hub daemon`) managing `bun:sqlite` WAL, Telegram long-polling bot, loopback `127.0.0.1` WebSocket/HTTP server, Kanban dispatcher, cron scheduler, and `agy acp --stdio` lifecycle.
2. **Unified live chat (Terminal ↔ Telegram):**
   - Sending a message from Terminal or Telegram appends to the shared `messages` table, streams live progress, and mirrors to the other surface in real time.
3. **Configurable execution pipelines (`execution.mode`):**
   - **`gated`** *(e.g. team PR-gated work profile)*: Worker `agy` edits & runs repo checks in worktree → Daemon runs a separate read-only review pass (`--mode plan`, `judgeModel`) on `git diff` + check results → on `PASS`, daemon deterministically runs the configured git/PR finalizer (`git push` + user-configured PR/tracker hook).
   - **`single-pass`** *(e.g. solo/personal direct-merge profile)*: Worker `agy` codes, runs checks + self-review, and completes git handoff (e.g. direct merge to `main`/`master`) in one session according to the profile's workflow instructions, saving quota.
4. **Deterministic ACP permission guardrails (`session/request_permission`):**
   - Never runs workers with `--dangerously-skip-permissions`.
   - Policy engine in daemon auto-approves safe worktree operations and **pauses on configured sensitive patterns** (pushing to protected branches, destructive DB commands, live external API writes, external messaging), surfacing interactive `Approve once` / `Deny` buttons in Telegram and `/approve` / `/deny` in Terminal.
5. **Cron scheduler with zero-cost monitor mode:**
   - `monitorCommand`: runs an external script (e.g. a PR watcher) and wakes an `agy` session **only** when `stdout` changes.
   - `prompt`: runs scheduled briefings (e.g. morning/evening summaries) in isolated ACP sessions and posts results to the unified chat.

### Non-Goals (V1)
- Web dashboard UI (loopback HTTP/WS leaves room for V2).
- Discord/Slack/WhatsApp or multi-tenant SaaS hosting (single allowlisted owner per daemon instance).
- Building a custom LLM loop or MCP server host (delegated to `agy acp`).
- Cross-OS-user locking on the same machine (each macOS/Linux user manages its own `~/.agy-hub/` daemon; `maxInProgress: 1` per profile protects shared-RAM machines when switching users manually).

### Anti-Goals
- Hardcoding any private company URLs, tracker keys, internal chat hooks, or private project rules inside the public repository.
- Blocking the unified chat while background tasks run.
- Bypassing interactive permission gates for protected commands.

---

## 3. Constraints

- **Node >= 24 for `agy`:** Daemon detects the newest `v24+` Node binary (`~/.nvm/versions/node/v24.*/bin` or `PATH`) and injects it into `agy acp --stdio` subprocess `PATH`.
- **Single-bot token rule:** Telegram allows one poller per token; separate profiles or OS accounts configure separate bot tokens in `~/.agy-hub/.env`.
- **Plan-before-queue rule (hub prompt):** Large/vague feature requests are discussed and confirmed in the unified chat before creating Kanban tasks; clear bugs/specs are queued immediately.
- **Public OSS hygiene:** The repository never contains private notes, `.env` values, internal endpoints, or employer identifiers; per-user git author config stays in the user's git config.

---

## 4. Approaches & Key Architectural Calls

### Chosen Execution Transport: `agy acp --stdio` via `@agentclientprotocol/sdk` (`AgentRunner` interface)
Selected over stateless `agy -p --output-format stream-json` because `Antigravity ACP Server` natively exposes:
- `session/new`, `session/load` / `resume`, `session/cancel`, `additionalDirectories`,
- `_meta.antigravity.systemPrompt.append` and `turnUsage`,
- native `session/request_permission` callbacks (enabling real code-level `Approve once` / `Deny` guardrails in Telegram & Terminal).

All ACP calls sit behind a TypeScript `AgentRunner` interface (`runTurn`, `runTask`, `cancel`), keeping the rest of the system decoupled.

### Settled Design Calls (Reviewer Check Follow-Ups)
1. **Hub tool integration via CLI (my call):** Instead of hosting an extra local MCP server in V1, the hub's `agy` system prompt instructs it to call `agy-hub` CLI commands (`agy-hub task create | list | show | block | unblock`, `agy-hub project list`) via `agy`'s shell tool. *(Self-contained, easy to debug manually.)*
2. **Cron isolation (my call):** Cron jobs execute in **isolated ephemeral ACP sessions** rather than the shared hub session, so scheduled runs never block the user's chat FIFO queue or bloat hub history. Cron summaries are posted to `messages` so the user can follow up in chat immediately.
3. **Routing replies to `blocked` tasks (my call):** Works two ways: (a) deterministically by replying to the Telegram question message (`reply_to_message_id` mapped to `task_id` in `task_events`/`messages`) or running `agy-hub task unblock <id> --answer "..."` in Terminal; (b) via hub `agy` interpreting free-form follow-up text and calling `agy-hub task unblock`.
4. **Per-profile isolation without cross-OS locks (confirmed):** Each OS account runs its own `~/.agy-hub/` with `maxInProgress: 1`. On shared-RAM multi-user Macs, the user stops the inactive profile's daemon before switching.
5. **Private workflows stay outside the public repo:** A user's custom team or personal workflow markdown files and watcher scripts live exclusively in their `~/.agy-hub/` (or personal dotfiles), while the public repository ships only anonymized generic templates under `examples/`.

---

## 5. System Design

### 5.1 Repository & Per-User Layout

```text
/Users/Shared/agy-hub/                 # Public MIT open-source repository
  LICENSE
  README.md
  package.json
  examples/
    work-pr-gated.config.json          # Generic PR-gated team workflow example
    personal-direct.config.json        # Generic solo direct-to-main workflow example
    workflows/                         # Generic example markdown workflow prompts
  src/
    cli.ts                             # init | chat | daemon | task | project | cron | usage | service
    config.ts                          # Loads & validates ~/.agy-hub/config.json + .env
    db.ts                              # bun:sqlite schema + migrations (WAL)
    redact.ts                          # Masks tokens/secrets from logs & chat notifications
    acp/
      runner.ts                        # AgentRunner interface + AgyAcpRunner (@agentclientprotocol/sdk)
      env.ts                           # Node >= 24 PATH resolver + clean subprocess env
      permissions.ts                   # Auto-allow vs require-approval policy engine
    hub/
      orchestrator.ts                  # Single-room FIFO chat queue, lazy ACP + idle reap, mirroring
      prompt.ts                        # Composes hub systemPrompt.append from config + workflows
    kanban/
      state.ts                         # Explicit state machine & dependency promotion
      worktree.ts                      # git worktree create/reuse/fetch/merge/cleanup
      worker.ts                        # Runs single-pass or gated (worker -> judge -> finalizer) pipeline
      dispatcher.ts                    # Polls ready queue (maxInProgress=1), handles 429 & startup recovery
    cron/
      scheduler.ts                     # Cron/interval matcher + monitorCommand diff-gate
    channels/
      telegram.ts                      # grammy bot (allowlist, streaming edits, inline Approve/Deny)
      ws-server.ts                     # 127.0.0.1 loopback WS/HTTP + bearer auth
      cli-chat.ts                      # Terminal client attached to WS server
    service/
      launchd.ts                       # ~/Library/LaunchAgents/com.agyhub.<profile>.plist manager
  docs/superpowers/specs/
  test/                                # bun test suite with mock ACP stdio server
```

User-local directory (`~/.agy-hub/`):
- `config.json` — profile settings, projects, workflow prompt paths, `execution.mode`, `guardrails`, `cronJobs`.
- `.env` (`0600`) — `TELEGRAM_BOT_TOKEN=...`.
- `daemon.token` (`0600`) — random bearer token for local WS/HTTP.
- `hub.db` — SQLite (WAL).
- `workflows/` & `scripts/` — user's private workflow `.md` files and monitor scripts (e.g. `pr-flow.md`, `pr_monitor.py`).
- `logs/` — daemon & per-task logs.

### 5.2 Configuration Shape (`~/.agy-hub/config.json`)

```jsonc
{
  "profile": "work",
  "wsPort": 47310,
  "telegram": { "allowedUserIds": [123456789] },
  "models": {
    "hub": "gemini-4-hydrogen-low",
    "worker": "gemini-4-hydrogen-medium",
    "complexWorker": "gemini-4-hydrogen-high",
    "judge": "gemini-4-hydrogen-medium"
  },
  "runtime": {
    "maxInProgress": 1,
    "acpIdleTimeoutSec": 900,
    "taskTimeoutSec": 3600,
    "approvalTimeoutSec": 1800,
    "quotaBackoffSec": 900
  },
  "execution": {
    "mode": "gated",               // "gated" (worker -> judge -> finalizer) | "single-pass"
    "maxJudgeRounds": 2,
    "finalizerCommand": ""         // Optional shell/script executed deterministically after judge PASS
  },
  "guardrails": {
    "autoAllowReadInsideWorkspace": true,
    "autoAllowSafeTools": ["read_file", "grep_search", "find_by_name"],
    "requireApprovalPatterns": [
      "git\\s+push.*\\b(main|master)\\b",
      "prisma\\s+migrate\\s+reset",
      "DROP\\s+(TABLE|DATABASE)"
    ],
    "denyPatterns": ["--no-verify", "git\\s+push\\s+.*--force"]
  },
  "projects": [
    {
      "slug": "my-app",
      "name": "My App",
      "paths": ["/path/to/repo"],
      "defaultBranch": "main",
      "workflowFile": "~/.agy-hub/workflows/default.md"
    }
  ],
  "cronJobs": []
}
```

### 5.3 Kanban State Machine & Pipeline Semantics

States:
- `todo`: task created with unmet `depends_on` dependencies (auto-promoted to `ready` once all dependencies reach `done`).
- `ready`: runnable when `in_progress` count `< maxInProgress` and `retry_after <= now`.
- `in_progress`: actively running in a worker ACP process (occupies `maxInProgress` slot; counts against `taskTimeoutSec`).
- `waiting_approval`: in-flight worker paused inside an ACP `session/request_permission` RPC awaiting user's `Approve once` / `Deny` in Telegram or Terminal. **Keeps the worker ACP process alive** while freezing `taskTimeoutSec` up to `approvalTimeoutSec` (if timed out, defaults to `Deny` and resumes worker so it can fail/block cleanly).
- `blocked`: worker asked a business/clarification question via `agy-hub task block <id> --question "..."`. **Persists `acp_session_id`, cleanly terminates the worker ACP process, frees the `maxInProgress` slot, and pauses timeout** until the user replies (`agy-hub task unblock`), which moves the task back to `ready` to resume via `session/load`.
- `done` / `failed` / `cancelled`: terminal states; temporary worktree is cleaned up only per workflow rule (kept open for `blocked`/review inspection until finalized or explicitly pruned).

Execution pipelines inside `kanban/worker.ts`:
- **`execution.mode === "single-pass"`:**
  1. Prepare/reuse `git worktree` off fresh `defaultBranch`.
  2. Run one ACP worker session in `<WORKTREE_DIR>` with project workflow instructions + ACP permission policy guardrails.
  3. On completion (not `blocked`), mark `done` and report summary + commits to unified chat.
- **`execution.mode === "gated"`:**
  1. Prepare/reuse `git worktree` off fresh `defaultBranch`.
  2. **Stage 1 (Implementation):** Run worker ACP session in `<WORKTREE_DIR>` instructing it to implement, run repo quality gates, and commit changes **without pushing or opening PRs**.
  3. **Stage 2 (Judge loop, up to `maxJudgeRounds`):** Daemon captures `git diff <base>...HEAD` + repo check outputs and starts an isolated **read-only (`--mode plan`)** ACP session using `models.judge` asking for `Verdict: PASS` or `Verdict: CHANGES_REQUESTED` with blocking issues.
     - If `CHANGES_REQUESTED` and rounds remain, resume Stage 1 worker with the blocking issues and re-judge.
     - If still failing after `maxJudgeRounds`, move task to `blocked` and notify user.
  4. **Stage 3 (Deterministic Finalizer):** Only after `Verdict: PASS`, daemon deterministically runs `git push -u origin <branch>` and optional `execution.finalizerCommand` (receiving task ID, branch, repo path, summary, and judge verdict via JSON/env — e.g. opening a PR and updating an issue tracker). Any sensitive action inside the finalizer can still be gated by user confirmation rules.

### 5.4 Permission Guardrail Policy Engine (`acp/permissions.ts`)

When `agy acp` emits `session/request_permission`:
1. Check `guardrails.denyPatterns` (e.g. `--no-verify`, `--force` push) → immediately return **Deny** with reason.
2. Check `guardrails.requireApprovalPatterns` (or paths outside the assigned worktree / hub workspace for write tools) → transition task (or hub turn) to `waiting_approval`, send interactive inline prompt (`Approve once` / `Deny`) to **both** Telegram and Terminal CLI with the exact command/tool args (secrets redacted). First answer resolves the RPC.
3. Safe read tools (`autoAllowReadInsideWorkspace`) and ordinary repo/test commands inside the worktree → auto-return **Allow**.

### 5.5 Unified Chat & ACP Lifecycle (`hub/orchestrator.ts`)

- Single `messages` log shared by Terminal WS clients and Telegram bot.
- User message from either surface is persisted (`source: "cli" | "telegram"`), broadcast to the other surface, and queued in the hub FIFO turn queue.
- Hub ACP process (`models.hub`) is spawned lazily on first turn, binds `active_acp_session_id` via `session/load` or `session/new`, streams text updates (~1.5s throttled edits in Telegram, real-time chunks over WS), and is gracefully closed after `acpIdleTimeoutSec` (`900s`) while retaining `active_acp_session_id` in SQLite.
- `/new` resets `active_acp_session_id`; `/stop` sends ACP `session/cancel`; `/usage` runs `agy usage` and posts formatted output.

### 5.6 Quota (`429`) & Sleep/Reboot Recovery

- On ACP `429` / quota-exhaustion error: do not increment fatal failure count; transition task to `ready` with `retry_after = now + quotaBackoffSec` (`900s`), kill/close process cleanly, and notify unified chat.
- On daemon startup: any task left in `in_progress` or `waiting_approval` from an abrupt crash/reboot is reconciled to `ready` with an event entry (`recovered after daemon restart`) and surfaced in unified chat.
- Process-group cleanup on `SIGTERM`/`SIGINT`/timeout ensures child dev servers or headless browsers spawned inside a task are terminated cleanly.

---

## 6. Left to the Implementation Plan / Builder

- Exact CLI subcommands & option parsing (`agy-hub init`, `chat`, `daemon`, `task`, `project`, `cron`, `usage`, `service`).
- Exact SQLite migration mechanism and schema DDL details.
- `@agentclientprotocol/sdk` exact client transport wiring & `session/request_permission` payload mapping verified against local `agy acp --stdio`.
- `grammy` Telegram formatting (MarkdownV2 escaping / plain fallback, reply-to-message mapping).
- Unit & integration test suite using a mock ACP stdio process in `bun test` (zero live `agy` or Telegram calls in automated tests).
