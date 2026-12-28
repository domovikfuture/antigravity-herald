# Herald MCP Server Management Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Add declarative MCP server management (`stdio`, `http`, `sse`) to Herald with profile/project overrides, role scoping, `.env`-only secret resolution, ACP `startSession`/`loadSession` passthrough, `herald mcp` CLI, `/api/status` `mcpCount`, and `herald doctor` check #16.

**Architecture:** Extend Zod v4 config schemas in `src/config.ts`, add pure resolver/formatter helpers in `src/acp/mcp.ts`, wire capability-gated `mcpServers` through `AgyAcpRunner` → `HubOrchestrator` / `worker.ts` / `daemon.ts`, add `mcpCount` to `ws-server.ts`, add role-guarded `herald mcp` subcommands using `mutateConfig` in `src/cli.ts`, and add check #16 `"mcp"` to `src/doctor.ts`.

**Tech Stack:** TypeScript, Bun 1.4, Zod v4, `@agentclientprotocol/sdk` 2.15.0, zero new runtime dependencies.

**Spec:** `docs/superpowers/specs/2026-12-28-herald-mcp-management-design.md`

## Global Constraints
- Zero new runtime npm dependencies in `package.json`; keep version `"0.2.2"`.
- Public repo hygiene (`test/examples.test.ts` must pass): zero employer/company names, internal URLs, real secrets, token-shaped strings, or personal machine paths. Use fake placeholders (`MCP_DEMO_KEY`, `http://127.0.0.1:0/mcp`, `/usr/bin/env`).
- Never expand `HUB_SECRET_ENV_KEYS` (`TELEGRAM_BOT_TOKEN`, `DAEMON_TOKEN`) and never fall back to `process.env`.
- Never log, serialize, or print resolved secret values in `config.json`, `herald mcp list`, `herald doctor`, daemon logs, or `/api/status`.
- Block mutating `herald mcp` commands under `isHubRole(io.env)`.
- Default `roles` is `["hub", "worker"]`; `cron`, `reflector`, `curator`, and `memory consolidate` receive `[]`.
- Both `startSession` and `loadSession` MUST pass `mcpServers`.
- Strict TypeScript: `bun x tsc --noEmit` and `bun x tsc --noEmit --noUnusedLocals --noUnusedParameters` exit 0.

## Review Focus
1. **Hub secret exfiltration:** `${TELEGRAM_BOT_TOKEN}` or `${DAEMON_TOKEN}` in `env`/`headers`/`args`/`url` must be blocked and skipped (and refused by `herald mcp add`).
2. **Session reload dropping MCPs:** `loadSession` after warm reap or daemon restart must send `mcpServers` identically to `startSession`.
3. **Shared `runnerFactory` leaking hub MCPs to `CronScheduler`:** `mcpServers` must be passed to `HubOrchestrator`, NOT to `daemon.ts`'s `runnerFactory`.
4. **Unadvertised `sse` transport:** `agy acp --stdio` 1.5.30 advertises `{ http: true }` only; `sse` servers must be filtered out with a redacted warning.
5. **Project override disabling a profile MCP:** setting `enabled: false` with the same `name` under `projects[].mcpServers` must suppress that server for that project only.

---

### Task 1: Config Schema (`src/config.ts`) & Pure Resolver (`src/acp/mcp.ts`)

**Files:**
- Modify: `src/config.ts`
- Create: `src/acp/mcp.ts`
- Test: `test/config.test.ts`
- Test: `test/mcp.test.ts`

**Interfaces:**
- Produces from `src/config.ts`:
  - `export const MCP_ROLES = ["hub", "worker", "judge"] as const;`
  - `export type McpRole = (typeof MCP_ROLES)[number];`
  - `export const mcpServerConfigSchema` (discriminated union on `type`: `"stdio"` | `"http"` | `"sse"`)
  - `export type McpServerConfig = z.infer<typeof mcpServerConfigSchema>;`
  - `appConfigSchema.mcpServers: McpServerConfig[]` (default `[]`, unique `name` via `.superRefine`)
  - `projectSchema.mcpServers?: McpServerConfig[]` (optional, unique `name` via `.superRefine`)
- Produces from `src/acp/mcp.ts`:
  - `export function mergeMcpServers(profileServers: readonly McpServerConfig[], projectServers?: readonly McpServerConfig[]): McpServerConfig[]`
  - `export function resolveMcpServersForRole(opts: { config: Pick<AppConfig, "mcpServers">; secrets: Record<string, string | undefined>; role: McpRole; project?: { mcpServers?: McpServerConfig[] }; warn?: (msg: string) => void }): acp.McpServer[]`
  - `export function filterMcpServersByCapabilities(servers: readonly acp.McpServer[], capabilities?: acp.AgentCapabilities | null, warn?: (msg: string) => void): acp.McpServer[]`
  - `export function formatMcpVarStatus(server: McpServerConfig, secrets: Record<string, string | undefined>): Array<{ name: string; status: "set" | "missing" | "blocked" }>`
  - `export function countEnabledMcpServers(config: Pick<AppConfig, "mcpServers" | "projects">): number`

- [ ] **Step 1: Add failing tests** in `test/config.test.ts` (defaults, stdio/http/sse valid, invalid URL/name/role/`\0` command, duplicate names in profile and project, project override schema) and `test/mcp.test.ts` (merge/override incl. `enabled: false`, role filtering default `["hub","worker"]`, `judge` opt-in, `${VAR}` expansion from `.env` only, `HUB_SECRET_ENV_KEYS` blocked, missing-var skip + redacted warning, `command` never expanded, `env`/`headers` converted to `[{name,value}]`, `filterMcpServersByCapabilities` allowing `stdio` always + gating `http`/`sse`, `formatMcpVarStatus` zero secret leakage, `countEnabledMcpServers`).
- [ ] **Step 2: Run tests to verify RED.**
- [ ] **Step 3: Implement** schema additions in `src/config.ts` and pure helpers in `src/acp/mcp.ts`.
- [ ] **Step 4: Run tests + strict tsc** (`bun test ./test/config.test.ts ./test/mcp.test.ts ./test/examples.test.ts && bun x tsc --noEmit && bun x tsc --noEmit --noUnusedLocals --noUnusedParameters`).
- [ ] **Step 5: Commit** `feat: add MCP server config schema and secret-safe resolver`.

---

### Task 2: `AgyAcpRunner` Wire Plumbing (`startSession` & `loadSession`)

**Files:**
- Modify: `src/acp/runner.ts`
- Test: `test/acp-runner.test.ts`
- Modify: `test/fixtures/mock-acp-server.ts` (only if needed to capture `mcpServers` params)

**Interfaces:**
- Consumes: `filterMcpServersByCapabilities` from `src/acp/mcp.ts`.
- Produces on `src/acp/runner.ts`:
  - `StartSessionOptions.mcpServers?: acp.McpServer[]`
  - `loadSession(sessionId, cwd, opts?: { systemPromptAppend?: string; model?: string; mcpServers?: acp.McpServer[] })`

- [ ] **Step 1: Write failing tests** in `test/acp-runner.test.ts` verifying: default remains `[]`, `session/new` sends provided `mcpServers`, `session/load` sends provided `mcpServers`, `sse` is stripped with redacted warning when server advertises `{ http: true }` only, `http` passes when `{ http: true }`, `stdio` always passes.
- [ ] **Step 2: Run test to verify RED.**
- [ ] **Step 3: Implement** `mcpServers` parameter + `filterMcpServersByCapabilities` right after `ensureConnection()` in both `startSession` and `loadSession`.
- [ ] **Step 4: Run tests + strict tsc** (`bun test ./test/acp-runner.test.ts ./test/examples.test.ts && bun x tsc --noEmit && bun x tsc --noEmit --noUnusedLocals --noUnusedParameters`).
- [ ] **Step 5: Commit** `feat: pass capability-gated mcpServers on session/new and session/load`.

---

### Task 3: Orchestrator, Worker, Daemon & `/api/status` Wiring

**Files:**
- Modify: `src/hub/orchestrator.ts`
- Modify: `src/kanban/worker.ts`
- Modify: `src/daemon.ts`
- Modify: `src/channels/ws-server.ts`
- Test: `test/orchestrator.test.ts`
- Test: `test/worker-pipeline.test.ts`
- Test: `test/daemon.test.ts`
- Test: `test/web-ui.test.ts`

**Interfaces:**
- Consumes: `resolveMcpServersForRole`, `countEnabledMcpServers` from `src/acp/mcp.ts`; `StartSessionOptions.mcpServers` & `loadSession(..., { mcpServers })` from `src/acp/runner.ts`.
- Produces:
  - `HubDeps.mcpServers?: acp.McpServer[]`
  - `WorkerDeps.mcpServers?: acp.McpServer[]` and `WorkerDeps.judgeMcpServers?: acp.McpServer[]`
  - `WsServerMeta.mcpCount?: number` and `mcpCount: number` in `GET /api/status` JSON (default `0`).

- [ ] **Step 1: Add failing tests** verifying: `HubOrchestrator` passes `mcpServers` to both `startSession` and `loadSession`; `runTaskPipeline` passes `mcpServers` to worker (`startSession` & `loadSession`) and `judgeMcpServers` to judge; `daemon.ts` passes profile `"hub"` servers to `HubOrchestrator` only (NOT shared `runnerFactory` used by `CronScheduler`), merged profile+project `"worker"` & `"judge"` servers to pipeline, `[]` to reflector/curator, and `mcpCount` to `startWsServer`; `GET /api/status` includes `mcpCount`.
- [ ] **Step 2: Run tests to verify RED.**
- [ ] **Step 3: Implement** minimal wiring across `orchestrator.ts`, `worker.ts`, `daemon.ts` (log redacted count summary only), and `ws-server.ts`.
- [ ] **Step 4: Run tests + strict tsc** (`bun test ./test/orchestrator.test.ts ./test/worker-pipeline.test.ts ./test/daemon.test.ts ./test/web-ui.test.ts ./test/examples.test.ts && bun x tsc --noEmit && bun x tsc --noEmit --noUnusedLocals --noUnusedParameters`).
- [ ] **Step 5: Commit** `feat: wire role-scoped MCP servers through daemon and status API`.

---

### Task 4: `herald mcp` CLI Commands

**Files:**
- Modify: `src/cli.ts`
- Create: `test/cli-mcp.test.ts`

**Interfaces:**
- Consumes: `mcpServerConfigSchema`, `MCP_ROLES` (`src/config.ts`), `mutateConfig` (`src/config-store.ts`), `formatMcpVarStatus`, `mergeMcpServers` (`src/acp/mcp.ts`), `isHubRole` (`src/skills/roles.ts`), `HUB_SECRET_ENV_KEYS` (`src/acp/env.ts`).
- Produces CLI commands:
  - `herald mcp list [--project <slug>] [--json]`
  - `herald mcp add <name> --transport stdio --command <cmd> [--arg <a>]... [--env KEY=VAL]... [--role hub|worker|judge]... [--project <slug>] [--disabled]`
  - `herald mcp add <name> --transport http|sse --url <url> [--header "Name: Value"]... [--role hub|worker|judge]... [--project <slug>] [--disabled]`
  - `herald mcp remove <name> [--project <slug>]`
  - `herald mcp enable <name> [--project <slug>]`
  - `herald mcp disable <name> [--project <slug>]`

- [ ] **Step 1: Write failing tests** in `test/cli-mcp.test.ts` (`list` text/`--json`/`--project`, `add` stdio/http/sse-warning, duplicate refusal or error, `remove`, `enable`/`disable`, `HERALD_ROLE=worker` refusal on mutations, `mutateConfig` preserves unknown keys & leaves config untouched on error, literal secret warning, blocked `${TELEGRAM_BOT_TOKEN}`/`${DAEMON_TOKEN}` refusal, zero resolved secret values in stdout/stderr).
- [ ] **Step 2: Run test to verify RED.**
- [ ] **Step 3: Implement** `cmdMcp`, `case "mcp":`, `VALUE_FLAGS` (`transport`, `command`, `arg`, `env`, `url`, `header`, `role`), and `helpText()` lines in `src/cli.ts`.
- [ ] **Step 4: Run tests + strict tsc** (`bun test ./test/cli-mcp.test.ts ./test/cli.test.ts ./test/examples.test.ts && bun x tsc --noEmit && bun x tsc --noEmit --noUnusedLocals --noUnusedParameters`).
- [ ] **Step 5: Commit** `feat: add herald mcp CLI commands`.

---

### Task 5: `herald doctor` `mcp` Check & Docs

**Files:**
- Modify: `src/doctor.ts`
- Modify: `test/doctor.test.ts`
- Modify: `README.md`
- Modify: `CHANGELOG.md`

**Interfaces:**
- Consumes: `formatMcpVarStatus` (`src/acp/mcp.ts`), `loadConfig`, `AppConfig`.
- Produces: `AcpHandshakeResult.mcpCapabilities?: { http?: boolean; sse?: boolean }` and check #16 `{ id: "mcp", ... }` in `herald doctor`.

- [ ] **Step 1: Update `test/doctor.test.ts`** (15→16 checks in exact order) with tests for: no servers (`ok`), valid stdio/http (`ok`), missing stdio binary (`warn`/`fail`), bare stdio command warning, missing `${VAR}` (`warn`), blocked hub secret placeholder (`fail`/`warn`), `sse` warning when unadvertised, `http` capability mismatch, zero secret values in output.
- [ ] **Step 2: Run test to verify RED.**
- [ ] **Step 3: Implement** `mcpCapabilities` extraction + `checkMcp` in `src/doctor.ts`; update `README.md` (MCP configuration & `herald mcp` CLI section) and `CHANGELOG.md` (`## [Unreleased]`).
- [ ] **Step 4: Run full verification** (`bun test && bun x tsc --noEmit && bun x tsc --noEmit --noUnusedLocals --noUnusedParameters`).
- [ ] **Step 5: Commit** `feat: add MCP diagnostics to herald doctor and document MCP`.
