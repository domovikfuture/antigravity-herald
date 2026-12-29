// Self-contained offline demo server (`herald demo`): boots an ephemeral
// Workbench Web UI on 127.0.0.1 backed by an isolated temp SQLite database,
// seeded realistic sample data, and an offline in-memory mock ACP runner.
// Zero tokens, zero external repositories, zero real `agy` calls required.

import { randomBytes } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import * as path from "node:path";
import { appConfigSchema } from "./config";
import { openDatabase } from "./db";
import { HubOrchestrator } from "./hub/orchestrator";
import {
  appendMessage,
  blockTask,
  completeTask,
  createApprovalRecord,
  createTask,
  createWaveTasks,
  insertTaskEvent,
  markWaitingApproval,
  startTask,
} from "./kanban/state";
import type { AgentRunner, StartSessionResult } from "./acp/runner";
import { startWsServer } from "./channels/ws-server";
import type {
  ConfigApiSnapshot,
  CronApiJob,
  MemoryFileItem,
  SkillsApiSnapshot,
  WsApiDeps,
} from "./channels/ws-api";
import { CLI_VERSION } from "./version";

export interface DemoServerHandle {
  port: number;
  baseUrl: string;
  openUrl: string;
  token: string;
  homeDir: string;
  close: () => Promise<void>;
}

function makeMockRunner(): AgentRunner {
  let turn = 0;
  return {
    startSession: async (): Promise<StartSessionResult> => ({
      sessionId: "demo-session",
      agentCapabilities: {},
      loadSessionSupported: true,
      systemPromptAppendSupported: true,
    }),
    loadSession: async (sessionId: string): Promise<StartSessionResult> => ({
      sessionId,
      agentCapabilities: {},
      loadSessionSupported: true,
      systemPromptAppendSupported: true,
    }),
    sendPrompt: async (sessionId, prompt, opts) => {
      turn += 1;
      const textPrompt = typeof prompt === "string" ? prompt : "[attachment]";
      const reply = [
        `**Demo mode reply #${turn}**`,
        "",
        `I received: \`${textPrompt.slice(0, 120)}\``,
        "",
        "In a real setup (`herald quickstart`), this chat streams directly from your local `agy acp --stdio` session, shares history with Telegram, and runs Kanban tasks in isolated git worktrees.",
      ].join("\n");
      opts?.onEvent?.({ type: "text_delta", sessionId, text: reply });
      return { sessionId, stopReason: "end_turn", text: reply, cancelled: false };
    },
    cancel: async () => {},
    closeSession: async () => {},
    close: async () => {},
  };
}

/**
 * Starts an ephemeral, zero-credential Herald demo server with realistic sample
 * chat, Kanban wave, pending approval, blocked task, quota card, memory, skills,
 * and cron data. Call `close()` to stop the server and delete the temp dir.
 */
export async function startDemoServer(opts?: { port?: number }): Promise<DemoServerHandle> {
  const homeDir = mkdtempSync(path.join(tmpdir(), "herald-demo-"));
  const token = randomBytes(16).toString("hex");
  const db = openDatabase(path.join(homeDir, "hub.db"));
  const now = Math.floor(Date.now() / 1000);

  const cfg = appConfigSchema.parse({
    profile: "demo",
    execution: { mode: "gated" },
    runtime: { maxInProgress: 2, quotaFloorPct: 15 },
    notifications: { desktop: true },
    models: {
      hub: "demo-fast",
      worker: "demo-coder",
      complexWorker: "demo-architect",
      judge: "demo-reviewer",
      reflector: "",
      curator: "",
    },
    projects: [
      { slug: "web-app", name: "web-app", paths: [homeDir], defaultBranch: "main" },
      { slug: "api-server", name: "api-server", paths: [homeDir], defaultBranch: "main" },
    ],
  });

  // Seed chat transcript
  appendMessage(
    db,
    {
      role: "user",
      source: "cli",
      content: "/intake Add OAuth PKCE sign-in and update the settings page",
    },
    now - 420,
  );
  appendMessage(
    db,
    {
      role: "assistant",
      source: "system",
      content: [
        "### Proposed wave: `wave-auth`",
        "",
        "| Key | Project | Workflow | Depends on |",
        "| --- | --- | --- | --- |",
        "| `schema` | `api-server` | `gated` | — |",
        "| `ui` | `web-app` | `gated` | `schema` |",
        "",
        "```bash",
        "herald wave create --id wave-auth --file -",
        "```",
      ].join("\n"),
    },
    now - 400,
  );
  appendMessage(
    db,
    { role: "assistant", source: "system", content: "▶ Task started in isolated git worktree" },
    now - 360,
  );
  appendMessage(
    db,
    {
      role: "assistant",
      source: "system",
      content:
        "Gemini Models\tWeekly Limit Remaining\t88%\t2026-12-31T12:00:00Z\n" +
        "Gemini Models\tFive Hour Limit Remaining\t92%\t2026-12-29T18:00:00Z",
    },
    now - 240,
  );

  // Seed wave + sample Kanban tasks
  const [schemaTask, uiTask] = createWaveTasks(
    db,
    "wave-auth",
    [
      {
        key: "schema",
        projectSlug: "api-server",
        title: "Add PKCE token exchange endpoint",
        body: "Implement `/oauth/token` with SHA-256 code_challenge verification and unit tests.",
        workflow: "gated",
        priority: 10,
      },
      {
        key: "ui",
        projectSlug: "web-app",
        title: "Wire OAuth sign-in button in Settings",
        body: "Display connected account badge and sign-out action after PKCE callback.",
        workflow: "gated",
        priority: 9,
        dependsOn: ["schema"],
      },
    ],
    now - 350,
  );
  startTask(db, schemaTask!.id, { branchName: "herald/pkce-api", workspacePath: homeDir }, now - 340);
  completeTask(db, schemaTask!.id, "Added `/oauth/token` with 12 passing tests. Judge: PASS.", now - 250);
  startTask(db, uiTask!.id, { branchName: "herald/pkce-ui", workspacePath: homeDir }, now - 220);
  insertTaskEvent(db, uiTask!.id, "worker_started", { model: "demo-coder" }, now - 219);
  insertTaskEvent(db, uiTask!.id, "supervisor_allow", { tool: "read_file", path: "src/settings.tsx", reason: "Read inside worktree" }, now - 160);
  insertTaskEvent(db, uiTask!.id, "judge_verdict", { round: 1, verdict: "PASS" }, now - 40);

  const waitingTask = createTask(
    db,
    {
      projectSlug: "api-server",
      title: "Publish staging release tag for OAuth API",
      body: "Push the verified branch and request review before merging.",
      workflow: "gated",
      priority: 8,
    },
    now - 180,
  );
  startTask(db, waitingTask.id, { branchName: "herald/oauth-tag", workspacePath: homeDir }, now - 150);
  markWaitingApproval(db, waitingTask.id, now - 120);
  createApprovalRecord(
    db,
    { id: "ap_demo_push", taskId: waitingTask.id, preview: "git push origin feat/oauth-pkce" },
    now - 120,
  );

  const blockedTask = createTask(
    db,
    {
      projectSlug: "web-app",
      title: "Choose session cookie lifetime for remember-me",
      body: "Need confirmation between 7 days and 30 days.",
      workflow: "single-pass",
      priority: 5,
    },
    now - 300,
  );
  startTask(db, blockedTask.id, undefined, now - 280);
  blockTask(db, blockedTask.id, "Should remember-me sessions expire after 7 or 30 days?", null, now - 250);

  createTask(
    db,
    {
      projectSlug: "general",
      title: "Draft launch checklist & release notes",
      body: "Non-git operational task running in single-pass mode.",
      workflow: "single-pass",
      priority: 2,
    },
    now - 90,
  );

  const orch = new HubOrchestrator({
    db,
    config: cfg,
    secrets: [],
    runnerFactory: () => makeMockRunner(),
    cwd: homeDir,
  });

  const memoryFiles: Record<string, string> = {
    soul: "# Demo Persona\n\nDirect, calm engineering orchestrator.\n",
    user: "# Operator Preferences\n\n- Keep diffs focused and tested.\n- Ask before force-pushing or publishing.\n",
    memory: "# Workspace Facts\n\n- Demo mode runs 100% locally with mock data.\n",
  };
  let cronJobs: CronApiJob[] = [
    {
      id: "nightly-tests",
      kind: "script",
      schedule: "0 3 * * *",
      projectSlug: "api-server",
      paused: false,
      deliver: "failure",
      lastStatus: "ok",
      lastRunAt: now - 3600,
      nextRunAt: now + 36000,
      lastError: null,
      preview: "bun test",
    },
  ];
  let guardrailsMode = cfg.guardrails.mode;
  let desktopNotifications = true;
  let maxInProgress = 2;
  let quotaFloorPct = 15;

  const makeConfigSnap = (): ConfigApiSnapshot => ({
    profile: "demo",
    version: CLI_VERSION,
    executionMode: "gated",
    runtime: { maxInProgress, quotaFloorPct },
    notifications: { desktop: desktopNotifications },
    models: { ...cfg.models },
    availableModels: ["demo-fast", "demo-coder", "demo-architect", "demo-reviewer"],
    guardrails: { ...cfg.guardrails, mode: guardrailsMode },
    projects: [
      {
        slug: "web-app",
        name: "web-app",
        defaultBranch: "main",
        paths: ["~/projects/web-app"],
        worktreeSetup: { symlinkFiles: [".env.local"], setupCommand: "pnpm install --frozen-lockfile", timeoutSec: 300 },
      },
      {
        slug: "api-server",
        name: "api-server",
        defaultBranch: "main",
        paths: ["~/projects/api-server"],
        worktreeSetup: { symlinkFiles: [".env"], setupCommand: "bun install --frozen-lockfile", timeoutSec: 300 },
      },
    ],
    mcpServers: [],
    skillsEnabled: true,
  });

  const makeMemList = (): MemoryFileItem[] =>
    (["soul", "user", "memory"] as const).map((k) => {
      const raw = memoryFiles[k] ?? "";
      const limit = k === "soul" ? 1500 : 2500;
      return {
        target: k,
        kind: k,
        projectSlug: null,
        label: `${k}.md`,
        path: path.join(homeDir, `${k}.md`),
        raw,
        chars: raw.length,
        limit,
        percent: Math.round((raw.length / limit) * 100),
        nearlyFull: false,
        exists: true,
        unreadable: false,
      };
    });

  const api: WsApiDeps = {
    getConfigSnapshot: makeConfigSnap,
    patchConfig: async (patch) => {
      if (patch.guardrailsMode) guardrailsMode = patch.guardrailsMode;
      if (patch.maxInProgress !== undefined) maxInProgress = patch.maxInProgress;
      if (patch.quotaFloorPct !== undefined) quotaFloorPct = patch.quotaFloorPct;
      if (patch.desktopNotifications !== undefined) desktopNotifications = patch.desktopNotifications;
      return {
        ok: true,
        config: makeConfigSnap(),
        reload: { ok: true, reloaded: ["demo"], mcpCount: 0, projectCount: 2, cron: { ok: true, count: cronJobs.length } },
      };
    },
    listCronJobs: () => cronJobs,
    addCronJob: async (input) => {
      cronJobs.push({
        id: input.id,
        kind: input.kind,
        schedule: input.schedule,
        projectSlug: input.projectSlug ?? null,
        paused: false,
        deliver: input.kind === "script" ? "failure" : null,
        lastStatus: null,
        lastRunAt: null,
        nextRunAt: now + 3600,
        lastError: null,
        preview: input.text,
      });
      return { ok: true, jobs: cronJobs, reload: { ok: true, count: cronJobs.length, added: [input.id], updated: [], removed: [] } };
    },
    removeCronJob: async (id) => {
      cronJobs = cronJobs.filter((j) => j.id !== id);
      return { ok: true, jobs: cronJobs, reload: { ok: true, count: cronJobs.length, added: [], updated: [], removed: [id] } };
    },
    setCronJobPaused: (id, paused) => {
      cronJobs = cronJobs.map((j) => (j.id === id ? { ...j, paused } : j));
      return { ok: true, jobs: cronJobs, reload: { ok: true, count: cronJobs.length, added: [], updated: [id], removed: [] } };
    },
    runCronJob: async () => ({ ok: true, status: "ok", detail: "Demo run succeeded" }),
    listMemory: makeMemList,
    writeMemory: (target, content) => {
      memoryFiles[target] = content;
      const found = makeMemList().find((f) => f.target === target);
      return found ? { ok: true, file: found } : { ok: false, error: "unknown target" };
    },
    listSkills: (): SkillsApiSnapshot => ({
      enabled: true,
      skills: [
        {
          id: "demo:review",
          name: "review",
          scope: "profile",
          projectSlug: null,
          description: "Review diffs for correctness and security",
          disabled: false,
          shadowed: false,
          pinned: true,
          views: 14,
          patches: 2,
          lastActivityAt: now - 600,
        },
      ],
      problems: [],
      ledger: [],
    }),
    runDoctor: async () => ({
      ok: true,
      checks: [
        { id: "demo", label: "Demo mode", status: "ok", summary: "Running offline with mock ACP runner" },
        { id: "db", label: "SQLite hub.db", status: "ok", summary: "Ephemeral in-temp WAL database" },
      ],
    }),
    getLogs: () => [
      {
        name: "daemon.log",
        path: path.join(homeDir, "logs", "daemon.log"),
        lines: ["herald demo ready (offline mock ACP, no credentials required)"],
        truncated: false,
      },
    ],
    getSecretValues: () => [],
  };

  const ws = await startWsServer({
    port: opts?.port ?? 0,
    token,
    orchestrator: orch,
    db,
    api,
    meta: {
      profile: "demo",
      version: CLI_VERSION,
      executionMode: "gated",
      maxInProgress,
      quotaFloorPct,
      guardrailsMode,
      models: { hub: "demo-fast", worker: "demo-coder", judge: "demo-reviewer" },
      telegramEnabled: false,
      projects: [
        { slug: "web-app", name: "web-app", defaultBranch: "main" },
        { slug: "api-server", name: "api-server", defaultBranch: "main" },
      ],
      skills: [{ name: "review", description: "Review diffs for correctness and security", scope: "profile" }],
    },
    getTaskDiff: async (task) => ({
      available: task.id === uiTask!.id,
      reason: task.id === uiTask!.id ? undefined : "no_workspace",
      branch: task.branchName,
      baseBranch: "main",
      diff:
        task.id === uiTask!.id
          ? [
              "diff --git a/src/settings.tsx b/src/settings.tsx",
              "index 1111111..2222222 100644",
              "--- a/src/settings.tsx",
              "+++ b/src/settings.tsx",
              "@@ -12,4 +12,7 @@ export function AccountSection() {",
              "+  const onConnect = () => startPkceFlow();",
              "+  return <button onClick={onConnect}>Sign in with OAuth</button>;",
              " }",
            ].join("\n")
          : "",
      truncated: false,
      commits: task.id === uiTask!.id ? ["a1b2c3d feat: wire OAuth sign-in button in Settings"] : [],
      dirtyFiles: [],
    }),
    getUsage: async () => ({
      ok: true,
      raw: "",
      fetchedAt: Date.now(),
      entries: [
        { group: "Gemini Models", window: "Five Hour Limit Remaining", windowKind: "five_hour" as const, remainingPercent: 92, resetAt: new Date(Date.now() + 2 * 3600_000).toISOString() },
        { group: "Gemini Models", window: "Weekly Limit Remaining", windowKind: "weekly" as const, remainingPercent: 88, resetAt: new Date(Date.now() + 2 * 86400_000).toISOString() },
      ],
    }),
  });

  const baseUrl = `http://127.0.0.1:${ws.port}/`;
  const openUrl = `${baseUrl}#token=${token}`;
  let closed = false;
  const close = async (): Promise<void> => {
    if (closed) return;
    closed = true;
    await ws.close();
    await orch.stop();
    db.close();
    rmSync(homeDir, { recursive: true, force: true });
  };

  return { port: ws.port, baseUrl, openUrl, token, homeDir, close };
}
