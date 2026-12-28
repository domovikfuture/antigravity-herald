# Herald MCP Server Management Design

Date: 2026-12-28
Status: Approved
Target release: v0.3.0

## 1. Intent & Why

Today Herald hardcodes `mcpServers: []` in both `startSession` and `loadSession` (`src/acp/runner.ts`). Global MCP servers configured in `agy` are inherited automatically, and repo-local MCP configs work inside worker worktrees, but users cannot declaratively manage MCP servers per Herald profile or project without modifying global `agy` settings.

This feature adds first-class, zero-dependency MCP server management (`stdio`, `http`, `sse`) to Herald with strict role scoping, `.env`-only secret resolution, ACP capability gating, CLI CRUD commands, `/api/status` visibility, and `herald doctor` diagnostics.

## 2. Config Schema & Secret Resolution

- **Profile-level (`config.json`):** `mcpServers: McpServerConfig[]` (default `[]`, unique `name` enforced via `.superRefine`).
- **Project-level (`projects[].mcpServers`):** optional override/addition list. Merging matches by `name`; a project entry overrides a profile entry (including `enabled: false` to disable a profile MCP for one project).
- **Roles:** `MCP_ROLES = ["hub", "worker", "judge"]`, defaulting to `["hub", "worker"]`.
  - `hub` receives profile-level servers with role `"hub"` (NOT passed to shared `runnerFactory`, so `CronScheduler` stays clean).
  - `worker` receives merged profile+project servers with role `"worker"`.
  - `judge` receives merged profile+project servers only if opted in with `"judge"`.
  - `cron`, `reflector`, `curator`, and `memory consolidate` receive `[]`.
- **Schema shapes (Zod v4):**
  - `name`: `/^[a-z0-9][a-z0-9._-]*$/`
  - `enabled`: boolean (default `true`)
  - `roles`: non-empty array of `MCP_ROLES` (default `["hub", "worker"]`)
  - `stdio`: `{ type: "stdio", command, args: string[], env: Record<string, string> }` (reject `\0` in `command`)
  - `http` / `sse`: `{ type: "http" | "sse", url, headers: Record<string, string> }` (`http://` or `https://` only)
- **Secret resolution (`${ENV_VAR}` only):**
  - Expand `${VAR}` strictly from `<homeDir>/.env` secrets (never `process.env`).
  - **Block** `HUB_SECRET_ENV_KEYS` (`TELEGRAM_BOT_TOKEN`, `DAEMON_TOKEN`) so MCP configs cannot exfiltrate hub credentials.
  - Keep `stdio.command` unexpanded.
  - If a referenced `${VAR}` is missing or blocked, skip that server and emit a redacted warning (never crash the daemon or leak values).
  - Convert `env` / `headers` maps to ACP wire arrays (`Array<{ name, value }>`).

## 3. ACP Wire Plumbing & Capability Gating

- `@agentclientprotocol/sdk` v2.15.0 requires `mcpServers: McpServer[]` on **both** `NewSessionRequest` and `LoadSessionRequest`.
- Live-captured `agy acp --stdio` (1.5.30) advertises `mcpCapabilities: { http: true }` (`stdio` is ACP baseline; `sse` is **not** advertised).
- `AgyAcpRunner.startSession` and `loadSession` accept optional `mcpServers?: acp.McpServer[]` and filter out unadvertised `http`/`sse` transports right after `ensureConnection()`, logging a redacted warning.
- Passing `mcpServers` on `loadSession` ensures warm restarts and idle session reaps never silently drop MCP tools.

## 4. CLI UX (`herald mcp ...`)

- `herald mcp list [--project <slug>] [--json]` — read-only, shows effective list and placeholder status (`set`/`missing`/`blocked`), never secret values.
- `herald mcp add <name> --transport stdio --command <cmd> [--arg <a>]... [--env KEY=VAL]... [--role hub|worker|judge]... [--project <slug>] [--disabled]`
- `herald mcp add <name> --transport http|sse --url <url> [--header "Name: Value"]... [--role hub|worker|judge]... [--project <slug>] [--disabled]`
- `herald mcp remove <name> [--project <slug>]`
- `herald mcp enable <name> [--project <slug>]` / `herald mcp disable <name> [--project <slug>]`
- Guardrails:
  - Block all mutating `mcp` commands when `isHubRole(io.env)` is true (prevents agent sessions from registering arbitrary `stdio` executables).
  - Rewrite `config.json` atomically via `mutateConfig` (preserving unknown keys).
  - Warn on literal secret-like values (`/TOKEN|SECRET|KEY|PASSWORD|AUTH/i`) and on `--transport sse`.
  - Refuse `${TELEGRAM_BOT_TOKEN}` / `${DAEMON_TOKEN}` placeholders.
  - Print `note: restart the daemon (herald service restart) for changes to take effect`.

## 5. Daemon Status & `herald doctor`

- `WsServerMeta.mcpCount?: number` serialized as `mcpCount` in `GET /api/status` (defaults to `0`).
- `herald doctor` gains check #16 `"mcp"` (and `AcpHandshakeResult.mcpCapabilities`): validates `stdio` command availability (absolute path preferred, bare name warned), `http`/`sse` against advertised handshake capabilities, and `${VAR}` placeholder status (never printing values).

## 6. Security & Hygiene
- Zero new runtime dependencies; single-binary builds untouched.
- No shell interpolation (`command` + `args[]` passed directly via ACP).
- Public repo hygiene (`test/examples.test.ts`): fake placeholders only (`MCP_DEMO_KEY`, `http://127.0.0.1:0/mcp`, `/usr/bin/env`).
