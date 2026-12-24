# `agy-hub` MVP Implementation Plan

*Renamed 2026-12-21: this project is now `herald` (npm package `antigravity-herald`); "agy-hub" below means herald.*

> **For agentic workers:** Execute task-by-task following TDD (`test` -> `fail` -> `implement` -> `pass` -> `commit`). Each task builds a cleanly bounded module with unit/integration tests runnable offline via `bun test`. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Build `/Users/Shared/agy-hub`, an open-source TypeScript + Bun orchestrator daemon and CLI backed by `agy acp --stdio` (`@agentclientprotocol/sdk`), providing a unified Terminal ↔ Telegram chat room, SQLite Kanban queue with `git worktree` isolation, deterministic ACP permission guardrails, and zero-cost diff-gated cron monitoring.

**Architecture:** One `agy-hub daemon` process per OS user (`~/.agy-hub/`) owns `bun:sqlite` WAL storage, a `grammy` Telegram bot, a `127.0.0.1` authenticated HTTP/WS server for `agy-hub chat`, a Kanban dispatcher (`maxInProgress: 1`), a cron scheduler, and an `AgentRunner` interface wrapping `@agentclientprotocol/sdk` over `agy acp --stdio`. Private company/personal workflows and tokens live strictly outside the repo in `~/.agy-hub/`.

**Tech Stack:** Bun (`>=1.4`, `bun:sqlite`, `bun:test`), TypeScript, `@agentclientprotocol/sdk`, `grammy`, `zod`, `croner`, macOS `launchd`.

**Spec:** `docs/superpowers/specs/2026-12-14-agy-hub-design.md`

---

## Global Constraints

- Public OSS repo `/Users/Shared/agy-hub` MUST contain zero secrets, internal URLs, employer/colleague names, or private project rules (`~/.agy-hub/` holds per-user runtime config, `.env`, `hub.db`, private workflows, and scripts).
- `agy` CLI requires `Node >= 24` in `PATH` when spawning `agy acp --stdio`.
- Never pass `--dangerously-skip-permissions` to `agy acp`; enforce safety via ACP `session/request_permission` policy engine.
- `maxInProgress: 1` default per OS-user profile (`~/.agy-hub/`); process-group kill on timeout/stop.
- All automated tests run offline in `bun test` using a mock ACP stdio server (zero live `agy` or Telegram calls).
- Public repo commits use the maintainer's personal git email and clean English commit messages.

## Review Focus

1. Secret values (`TELEGRAM_BOT_TOKEN`, `daemon.token`) appearing inside ACP command strings or task error outputs must be masked (`[REDACTED]`) before reaching logs, WS, or Telegram.
2. Tasks left `in_progress` or `waiting_approval` after a daemon crash or Mac reboot must reconcile cleanly back to `ready` on startup with an audit event and chat notice.
3. Quota exhaustion (`429` / rate-limit errors from `agy acp`) mid-task must park the task back to `ready` with `retry_after = now + quotaBackoffSec` rather than marking it `failed`.
4. Concurrent `Approve once` / `Deny` clicks arriving simultaneously from Telegram inline button and Terminal CLI must settle the ACP permission RPC exactly once and reject the duplicate cleanly.
5. Cron jobs with `monitorCommand` whose `stdout` is unchanged across ticks must update `last_run_at` while spawning zero ACP sessions.

---

## File Structure

- `package.json`, `tsconfig.json`, `LICENSE`, `.gitignore` — repo metadata, Bun deps, MIT license.
- `src/config.ts` — Zod config schema, `~/.agy-hub/config.json` + `.env` loader, `ensureUserDirs`.
- `src/redact.ts` — Secret masking helper.
- `src/acp/env.ts` — `Node >= 24` resolver + sanitized subprocess env builder.
- `src/db.ts` — `bun:sqlite` WAL initialization & schema migrations.
- `src/kanban/state.ts` — Task state machine, dependency promotion, startup recovery, quota backoff.
- `src/acp/permissions.ts` — `session/request_permission` allow/deny/ask policy evaluator.
- `src/acp/runner.ts` — `AgentRunner` interface + `AgyAcpRunner` (`@agentclientprotocol/sdk`).
- `src/kanban/worktree.ts` — `git worktree` create/reuse/fetch/diff/merge/push/remove helpers.
- `src/kanban/worker.ts` — `single-pass` vs `gated` (worker -> judge -> deterministic finalizer) runner.
- `src/kanban/dispatcher.ts` — `maxInProgress = 1` poll/wake loop + approval timeout freeze.
- `src/hub/prompt.ts` — Builds `systemPrompt.append` from profile, projects, and `agy-hub` CLI usage.
- `src/hub/orchestrator.ts` — Unified `messages` store, FIFO hub turn queue, lazy ACP + idle reap, `/new`, `/stop`, `/usage`, approval broker.
- `src/channels/ws-server.ts` — Loopback `127.0.0.1` HTTP + WebSocket server with bearer auth.
- `src/channels/telegram.ts` — `grammy` long-polling bot, allowlist, streaming edits, inline approvals, reply-to-blocked routing.
- `src/channels/cli-chat.ts` — Interactive terminal REPL client connected to WS server.
- `src/cron/scheduler.ts` — Cron expression / interval ticker + `monitorCommand` diff-gate.
- `src/service/launchd.ts` — `~/Library/LaunchAgents/com.agyhub.<profile>.plist` generator and `launchctl` wrapper.
- `src/cli.ts` — Main CLI (`init`, `daemon`, `chat`, `task`, `project`, `cron`, `usage`, `service`).
- `examples/*`, `README.md` — Generic public example configs, workflow templates, setup docs.

---

### Task 1: Project Scaffold, Config Loader, Secret Redaction & Node-24 Env Resolver

**Files:**
- Create: `package.json`, `tsconfig.json`, `LICENSE`, `.gitignore`, `src/config.ts`, `src/redact.ts`, `src/acp/env.ts`
- Test: `test/config.test.ts`, `test/redact.test.ts`

**Interfaces:**
- Produces:
  - `AppConfig` (Zod-inferred type), `loadConfig(homeDir?: string): { config: AppConfig; secrets: Record<string, string>; homeDir: string }`
  - `redactSecrets(text: string, secretValues: string[]): string`
  - `buildSafeAcpEnv(extraPathDirs?: string[]): Record<string, string>`
  - `resolveNode24BinDir(nvmBaseDir?: string): string | null`

- [ ] **Step 1: Initialize git repo (empty git identity check), `package.json`, `tsconfig.json`, `LICENSE`, `.gitignore`**

Install runtime deps: `@agentclientprotocol/sdk`, `grammy`, `croner`, `zod`; dev deps: `@types/bun`. Ignore `.env*`, `*.db*`, `node_modules/`, `logs/`.

- [ ] **Step 2: Write failing tests for config loading, secret redaction, and Node >= 24 resolution**

```ts
// test/redact.test.ts
import { expect, test } from "bun:test";
import { redactSecrets } from "../src/redact";

test("masks secret tokens while leaving normal text intact", () => {
  const out = redactSecrets("err token=123456:ABC-xyz port=47310", ["123456:ABC-xyz"]);
  expect(out).toBe("err token=[REDACTED] port=47310");
});
```

```ts
// test/config.test.ts
import { expect, test } from "bun:test";
import { mkdtempSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { loadConfig } from "../src/config";

test("loads valid config.json + .env defaults with maxInProgress=1", () => {
  const dir = mkdtempSync(join(tmpdir(), "agyhub-cfg-"));
  writeFileSync(join(dir, "config.json"), JSON.stringify({
    profile: "work",
    wsPort: 47310,
    telegram: { allowedUserIds: [111] },
    models: { hub: "gemini-4-hydrogen-low", worker: "gemini-4-hydrogen-medium", complexWorker: "gemini-4-hydrogen-high", judge: "gemini-4-hydrogen-medium" },
    execution: { mode: "gated", maxJudgeRounds: 2 },
    projects: [],
  }));
  writeFileSync(join(dir, ".env"), "TELEGRAM_BOT_TOKEN=bot_secret_123\n");
  const loaded = loadConfig(dir);
  expect(loaded.config.runtime.maxInProgress).toBe(1);
  expect(loaded.secrets.TELEGRAM_BOT_TOKEN).toBe("bot_secret_123");
});
```

- [ ] **Step 3: Run tests to verify they fail**

Run: `bun test test/redact.test.ts test/config.test.ts`
Expected: FAIL (modules not found).

- [ ] **Step 4: Implement `src/redact.ts`, `src/config.ts`, `src/acp/env.ts`**

Validate `config.json` with Zod (defaulting `runtime` caps: `maxInProgress: 1`, `acpIdleTimeoutSec: 900`, `taskTimeoutSec: 3600`, `approvalTimeoutSec: 1800`, `quotaBackoffSec: 900`), parse `.env` safely (`0600` creation helper), resolve newest `v24+` Node directory from `nvm` or `PATH` in `resolveNode24BinDir`, and strip `TELEGRAM_BOT_TOKEN` / `daemon.token` from `buildSafeAcpEnv` so child ACP/worktree processes never inherit hub credentials.

- [ ] **Step 5: Run tests to verify pass and commit**

Run: `bun test test/redact.test.ts test/config.test.ts`
Expected: PASS (0 failures).

```bash
git add package.json tsconfig.json LICENSE .gitignore src/redact.ts src/config.ts src/acp/env.ts test/
git commit -m "chore: scaffold project, config loader, redaction, and Node-24 env"
```

---

### Task 2: SQLite Database (`bun:sqlite` WAL) & Kanban State Machine

**Files:**
- Create: `src/db.ts`, `src/kanban/state.ts`
- Test: `test/kanban-state.test.ts`

**Interfaces:**
- Consumes: `Database` from `bun:sqlite`
- Produces:
  - `openDatabase(dbPath: string): Database`
  - `createTask(db: Database, input: CreateTaskInput): TaskRecord`
  - `getTask(db: Database, id: string): TaskRecord | null`
  - `listTasks(db: Database, filter?: { status?: TaskStatus; projectSlug?: string }): TaskRecord[]`
  - `pickNextReadyTask(db: Database, nowSec?: number): TaskRecord | null`
  - `blockTask(db: Database, id: string, question: string, acpSessionId?: string | null): TaskRecord`
  - `unblockTask(db: Database, id: string, answer: string): TaskRecord`
  - `scheduleQuotaRetry(db: Database, id: string, backoffSec: number, nowSec?: number): TaskRecord`
  - `recoverInterruptedTasks(db: Database): TaskRecord[]`
  - `completeTask(db: Database, id: string, summary: string): TaskRecord`
  - `failTask(db: Database, id: string, errorText: string): TaskRecord`
  - `appendMessage(db: Database, msg: NewMessage): StoredMessage`
  - `listMessagesSince(db: Database, afterId: number, limit?: number): StoredMessage[]`

- [ ] **Step 1: Write failing tests covering dependencies (`todo -> ready`), `block`/`unblock`, `429` retry scheduling, and startup crash recovery**

```ts
// test/kanban-state.test.ts
import { expect, test } from "bun:test";
import { openDatabase } from "../src/db";
import { createTask, completeTask, getTask, pickNextReadyTask, blockTask, unblockTask, scheduleQuotaRetry, recoverInterruptedTasks } from "../src/kanban/state";

test("promotes dependent todo task to ready only after parent completes", () => {
  const db = openDatabase(":memory:");
  const t1 = createTask(db, { title: "First", body: "a", projectSlug: "p1", workflow: "single-pass" });
  const t2 = createTask(db, { title: "Second", body: "b", projectSlug: "p1", workflow: "single-pass", dependsOn: [t1.id] });
  expect(t1.status).toBe("ready");
  expect(t2.status).toBe("todo");
  completeTask(db, t1.id, "done");
  expect(getTask(db, t2.id)?.status).toBe("ready");
});

test("recovers interrupted in_progress and waiting_approval tasks on startup", () => {
  const db = openDatabase(":memory:");
  const t = createTask(db, { title: "Run", body: "b", projectSlug: "p1", workflow: "gated" });
  db.run("UPDATE tasks SET status = 'waiting_approval' WHERE id = ?", [t.id]);
  const recovered = recoverInterruptedTasks(db);
  expect(recovered.map((x) => x.id)).toEqual([t.id]);
  expect(getTask(db, t.id)?.status).toBe("ready");
});

test("429 quota backoff sets retry_after without failing task", () => {
  const db = openDatabase(":memory:");
  const t = createTask(db, { title: "Quota", body: "b", projectSlug: "p1", workflow: "gated" });
  scheduleQuotaRetry(db, t.id, 900, 1000);
  expect(getTask(db, t.id)?.status).toBe("ready");
  expect(pickNextReadyTask(db, 1500)).toBeNull();
  expect(pickNextReadyTask(db, 1900)?.id).toBe(t.id);
});
```

- [ ] **Step 2: Run test to verify failure**

Run: `bun test test/kanban-state.test.ts`
Expected: FAIL.

- [ ] **Step 3: Implement `src/db.ts` and `src/kanban/state.ts`**

Enable `PRAGMA journal_mode = WAL; PRAGMA foreign_keys = ON;`. Create tables `hub_state`, `messages`, `tasks`, `task_events`, `cron_state`, `approvals`. Store `depends_on_json` and promote `todo -> ready` whenever `completeTask` commits. `blockTask` stores question in `task_events` + `result_summary` and preserves `acp_session_id`; `unblockTask` records user's answer and moves `blocked -> ready`.

- [ ] **Step 4: Run test to verify pass and commit**

Run: `bun test test/kanban-state.test.ts`
Expected: PASS.

```bash
git add src/db.ts src/kanban/state.ts test/kanban-state.test.ts
git commit -m "feat: add SQLite WAL store, chat messages, and Kanban state machine"
```

---

### Task 3: ACP Permission Guardrails & `AgyAcpRunner` (`@agentclientprotocol/sdk`)

**Files:**
- Create: `src/acp/permissions.ts`, `src/acp/runner.ts`
- Test: `test/permissions.test.ts`, `test/acp-runner.test.ts`, `test/fixtures/mock-acp-server.ts`

**Interfaces:**
- Consumes: `@agentclientprotocol/sdk`, `GuardrailsConfig` from `src/config.ts`, `buildSafeAcpEnv` from `src/acp/env.ts`
- Produces:
  - `evaluatePermissionRequest(input: PermissionEvalInput, guardrails: GuardrailsConfig): { decision: "allow" | "deny" | "ask"; reason: string }`
  - `AcpTurnEvent` union (`text_delta | tool_call | usage | permission_request | completed | error`)
  - `AgentRunner` interface (`startSession`, `loadSession`, `sendPrompt`, `cancel`, `close`)
  - `AgyAcpRunner` implementation managing child `agy acp --stdio` process + process-group kill

- [ ] **Step 1: Write failing unit tests for `evaluatePermissionRequest` and `AgyAcpRunner` against `mock-acp-server.ts`**

Test cases:
- `denyPatterns` (`--no-verify`, `git push --force`) -> `"deny"`.
- `requireApprovalPatterns` (`git push origin main`, `prisma migrate reset`, `DROP TABLE`) or write path outside `workspaceRoot` -> `"ask"`.
- Read tools (`autoAllowSafeTools`) and test command `npm test` inside `workspaceRoot` -> `"allow"`.
- `AgyAcpRunner` speaks JSON-RPC over stdio to `bun run test/fixtures/mock-acp-server.ts`, verifying `initialize`, `newSession`, streaming text chunks, `session/request_permission` callback pause + resolution (`Approve once` vs `Deny`), `429` error classification (`isQuotaError: true`), and `cancel` / `close`.

- [ ] **Step 2: Run tests to verify failure**

Run: `bun test test/permissions.test.ts test/acp-runner.test.ts`
Expected: FAIL.

- [ ] **Step 3: Implement `src/acp/permissions.ts`, `src/acp/runner.ts`, and `test/fixtures/mock-acp-server.ts`**

Ensure `mock-acp-server.ts` mirrors the real `Antigravity ACP Server` handshake schema (`protocolVersion: 1`, `loadSession`, `_meta.antigravity.systemPrompt.append`, `turnUsage`). Spawn `agy` with `detached: true` (or POSIX process group) so `close()` kills the entire child tree on timeout/abort.

- [ ] **Step 4: Run tests to verify pass and commit**

Run: `bun test test/permissions.test.ts test/acp-runner.test.ts`
Expected: PASS.

```bash
git add src/acp/permissions.ts src/acp/runner.ts test/permissions.test.ts test/acp-runner.test.ts test/fixtures/mock-acp-server.ts
git commit -m "feat: add ACP permission policy engine and AgyAcpRunner with mock ACP tests"
```

---

### Task 4: Git Worktree Manager, Worker Pipelines (`single-pass` & `gated`), and Dispatcher

**Files:**
- Create: `src/kanban/worktree.ts`, `src/kanban/worker.ts`, `src/kanban/dispatcher.ts`
- Test: `test/worktree.test.ts`, `test/worker-pipeline.test.ts`

**Interfaces:**
- Consumes: `AgentRunner`, `AppConfig`, `src/kanban/state.ts`, `src/redact.ts`
- Produces:
  - `ensureTaskWorktree(opts): Promise<{ worktreePath: string; branchName: string; baseCommit: string }>`
  - `getDiffAndCommits(worktreePath: string, baseRef: string): Promise<{ diff: string; commits: string[] }>`
  - `runTaskPipeline(deps, task: TaskRecord): Promise<void>`
  - `KanbanDispatcher` (`start()`, `stop()`, `wake()`, `resolveApproval(approvalId, allow)`)

- [ ] **Step 1: Write failing tests for worktree lifecycle, `gated` vs `single-pass` worker execution, `waiting_approval` timeout freeze, and `429` retry**

Test cases using temporary `git init` bare+local repo and mock `AgentRunner`:
- `ensureTaskWorktree` creates isolated worktree/branch off `defaultBranch`; reuses existing `workspace_kind="dir"` path cleanly.
- `gated` mode runs Stage 1 worker -> Stage 2 read-only judge (`CHANGES_REQUESTED` loops back once -> `PASS`) -> Stage 3 deterministic `git push` + `finalizerCommand` (does NOT push/finalize if judge fails after `maxJudgeRounds`, moves to `blocked`).
- `single-pass` mode executes one worker session and completes without separate judge pass.
- `waiting_approval` freezes `taskTimeoutSec` while awaiting approval; timeout after `approvalTimeoutSec` resolves `Deny`.
- `429` error calls `scheduleQuotaRetry` without incrementing `failTask`.

- [ ] **Step 2: Run tests to verify failure**

Run: `bun test test/worktree.test.ts test/worker-pipeline.test.ts`
Expected: FAIL.

- [ ] **Step 3: Implement `src/kanban/worktree.ts`, `src/kanban/worker.ts`, and `src/kanban/dispatcher.ts`**

Enforce `maxInProgress` (default `1`), run `recoverInterruptedTasks(db)` on `dispatcher.start()`, and ensure secrets are masked via `redactSecrets` before persisting `task_events` or broadcasting notifications.

- [ ] **Step 4: Run tests to verify pass and commit**

Run: `bun test test/worktree.test.ts test/worker-pipeline.test.ts`
Expected: PASS.

```bash
git add src/kanban/worktree.ts src/kanban/worker.ts src/kanban/dispatcher.ts test/worktree.test.ts test/worker-pipeline.test.ts
git commit -m "feat: add git worktree manager, single-pass/gated pipelines, and dispatcher"
```

---

### Task 5: Unified Chat Orchestrator & Authenticated Loopback WS/HTTP Server

**Files:**
- Create: `src/hub/prompt.ts`, `src/hub/orchestrator.ts`, `src/channels/ws-server.ts`
- Test: `test/orchestrator.test.ts`

**Interfaces:**
- Consumes: `AgentRunner`, `AppConfig`, `src/db.ts`, `src/kanban/dispatcher.ts`
- Produces:
  - `buildHubSystemPrompt(config: AppConfig, cliBinPath: string): string`
  - `HubOrchestrator` (`handleUserMessage(source, content, meta?)`, `handleCommand(source, cmd)`, `resolveApproval(id, allow, responderSource)`, `subscribe(listener)`, `stop()`)
  - `startWsServer(opts: { port: number; token: string; orchestrator: HubOrchestrator; db: Database })`

- [ ] **Step 1: Write failing tests for single-room mirroring, lazy ACP + idle reap, `/new`, `/stop`, and concurrent approval race**

Test cases:
- Message from `"cli"` persists once in `messages` and emits mirror event to `"telegram"` subscribers (and vice versa).
- Idle timer (`acpIdleTimeoutSec`) closes warm hub ACP handle while keeping `active_acp_session_id`, and next turn re-loads it via `loadSession`.
- `/new` clears `active_acp_session_id` and closes session.
- Concurrent `resolveApproval(id, true, "telegram")` followed immediately by `resolveApproval(id, false, "cli")`: first resolves RPC with `true`, second returns `{ ok: false, reason: "already_resolved" }`.

- [ ] **Step 2: Run test to verify failure**

Run: `bun test test/orchestrator.test.ts`
Expected: FAIL.

- [ ] **Step 3: Implement `src/hub/prompt.ts`, `src/hub/orchestrator.ts`, and `src/channels/ws-server.ts`**

Bind WS/HTTP strictly to `127.0.0.1` with constant-time bearer comparison against `daemon.token`. Support `/ws` streaming events and `POST /api/messages`, `GET /api/messages?after=<id>`, `POST /api/approvals/:id`.

- [ ] **Step 4: Run test to verify pass and commit**

Run: `bun test test/orchestrator.test.ts`
Expected: PASS.

```bash
git add src/hub/prompt.ts src/hub/orchestrator.ts src/channels/ws-server.ts test/orchestrator.test.ts
git commit -m "feat: add unified chat orchestrator, approval broker, and loopback WS server"
```

---

### Task 6: Telegram Bot (`grammy`) & Terminal CLI Client (`agy-hub chat`)

**Files:**
- Create: `src/channels/telegram.ts`, `src/channels/cli-chat.ts`
- Test: `test/telegram.test.ts`

**Interfaces:**
- Consumes: `HubOrchestrator`, `grammy`, `redactSecrets`, WS client
- Produces:
  - `TelegramChannel` (`start()`, `stop()`, `sendNotice()`, `sendApprovalPrompt()`, `handleIncomingUpdate()`)
  - `runCliChat(opts: { port: number; token: string }): Promise<void>`

- [ ] **Step 1: Write failing tests for Telegram allowlist, reply-to-blocked routing, secret masking, and inline approval callbacks**

Mock `grammy` API transport (`bot.api.config.use(...)`):
- Non-allowlisted `from.id` is silently ignored (0 orchestrator calls).
- Inline callback `approve:<id>` triggers `orchestrator.resolveApproval(id, true, "telegram")` once; secret values inside command preview are redacted.
- Replying in Telegram (`reply_to_message.message_id`) to a `blocked` task question message routes answer directly to `unblockTask(taskId, text)` and wakes `dispatcher`.

- [ ] **Step 2: Run test to verify failure**

Run: `bun test test/telegram.test.ts`
Expected: FAIL.

- [ ] **Step 3: Implement `src/channels/telegram.ts` and `src/channels/cli-chat.ts`**

Throttle live edit previews (~1.5s) in Telegram to respect Bot API rate limits; implement `/new`, `/stop`, `/tasks`, `/usage` in both Telegram and Terminal CLI.

- [ ] **Step 4: Run test to verify pass and commit**

Run: `bun test test/telegram.test.ts`
Expected: PASS.

```bash
git add src/channels/telegram.ts src/channels/cli-chat.ts test/telegram.test.ts
git commit -m "feat: add Telegram bot channel and Terminal WebSocket chat client"
```

---

### Task 7: Cron Scheduler (`monitorCommand` Diff-Gate & Isolated Prompt Runs)

**Files:**
- Create: `src/cron/scheduler.ts`
- Test: `test/cron.test.ts`

**Interfaces:**
- Consumes: `croner`, `AgentRunner`, `HubOrchestrator`, `src/db.ts`
- Produces:
  - `CronScheduler` (`start()`, `stop()`, `tickJob(jobId: string, now?: Date)`)

- [ ] **Step 1: Write failing tests for `monitorCommand` unchanged stdout vs changed stdout and isolated `prompt` runs**

- First `tickJob` with `monitorCommand` runs command -> stores `last_output`. Second tick with identical stdout -> updates `last_run_at` and invokes `runner` **0 times**. Third tick with changed stdout -> invokes ephemeral ACP session with diff context and posts result to unified chat.
- Prompt job executes in ephemeral ACP session without mutating `hub_state.active_acp_session_id`.

- [ ] **Step 2: Run test to verify failure**

Run: `bun test test/cron.test.ts`
Expected: FAIL.

- [ ] **Step 3: Implement `src/cron/scheduler.ts`**

Support `cron` 5-field expressions (with timezone from config, e.g. `Europe/Minsk`) and `intervalSec`, using `cron_state` persistence across restarts.

- [ ] **Step 4: Run test to verify pass and commit**

Run: `bun test test/cron.test.ts`
Expected: PASS.

```bash
git add src/cron/scheduler.ts test/cron.test.ts
git commit -m "feat: add cron scheduler with monitorCommand diff-gate"
```

---

### Task 8: CLI Entrypoint, `init` Wizard, `launchd` Service Manager & Public OSS Docs/Examples

**Files:**
- Create: `src/service/launchd.ts`, `src/cli.ts`, `examples/work-pr-gated.config.json`, `examples/personal-direct.config.json`, `examples/workflows/pr-gated.md`, `examples/workflows/personal-direct.md`, `README.md`
- Test: `test/cli.test.ts`, `test/launchd.test.ts`

**Interfaces:**
- Consumes: All modules above
- Produces:
  - `renderLaunchdPlist(opts): string`
  - `bin` entry `"agy-hub": "src/cli.ts"` in `package.json`

- [ ] **Step 1: Write failing tests for `renderLaunchdPlist` and CLI subcommands (`task create/list/show/block/unblock`, `project add/list`, `init --non-interactive`)**

Verify `renderLaunchdPlist` includes `Node >= 24` PATH, sets `KeepAlive: true`, `RunAtLoad: true`, and contains zero hardcoded user tokens. Verify `agy-hub task create` & `agy-hub task list` JSON output against a temp `~/.agy-hub/` dir.

- [ ] **Step 2: Run tests to verify failure**

Run: `bun test test/cli.test.ts test/launchd.test.ts`
Expected: FAIL.

- [ ] **Step 3: Implement `src/service/launchd.ts`, `src/cli.ts`, `examples/*`, and `README.md`**

Ensure `README.md` clearly documents: prerequisites (`Bun`, `agy` authenticated, `Node >= 24`, Telegram bot token), `agy-hub init`, `launchd` service commands, multi-profile usage on macOS, `gated` vs `single-pass` execution modes, and writing custom `workflows/*.md` + `finalizerCommand` hooks. Verify zero private company/personal references appear anywhere in tracked files.

- [ ] **Step 4: Run full test suite (`bun test`) and typecheck (`bun x tsc --noEmit`)**

Run: `bun test && bun x tsc --noEmit`
Expected: All tests PASS, 0 TypeScript errors.

- [ ] **Step 5: Commit**

```bash
git add src/service/launchd.ts src/cli.ts examples/ README.md package.json test/cli.test.ts test/launchd.test.ts
git commit -m "feat: add CLI entrypoint, launchd manager, public examples, and README"
```

---

### Post-Implementation Profile Setup (Outside Public Repo, in `~/.agy-hub/`)

Once `/Users/Shared/agy-hub` is built and verified:
1. On the work profile: run `agy-hub init`, copy/adapt existing team workflow rules, PR monitor script, and daily briefing prompts into `~/.agy-hub/workflows/` and `~/.agy-hub/scripts/`, register work repos, wire the Telegram bot, and validate with one test ticket before stopping the previous daemon.
2. On the personal profile: run `agy-hub init` with `"single-pass"` mode, drop personal direct-to-main workflow rules (plus API/DB guardrails) into `~/.agy-hub/workflows/`, register personal repos, and verify `agy-hub daemon` start/stop.
