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
  finishTaskAttempt,
  getTask,
  insertTaskEvent,
  listTasks,
  markWaitingApproval,
  recordTaskAttemptStart,
  resolveApprovalRecord,
  resumeTaskFromApproval,
  saveTaskDiffSnapshot,
  setTaskPrUrl,
  startTask,
} from "./kanban/state";
import type { ManagedWorktreeEntry } from "./kanban/worktree-gc";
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
  const a1 = recordTaskAttemptStart(db, { taskId: schemaTask!.id, kind: "worker", attempt: 1, model: "demo-coder", startedAt: now - 340 });
  finishTaskAttempt(db, a1, { finishedAt: now - 295, durationMs: 45_000, verdict: "ok", summary: "Implemented PKCE endpoint" });
  const j1 = recordTaskAttemptStart(db, { taskId: schemaTask!.id, kind: "judge", attempt: 1, model: "demo-reviewer", startedAt: now - 294 });
  finishTaskAttempt(db, j1, { finishedAt: now - 285, durationMs: 9_000, verdict: "CHANGES_REQUESTED", summary: "Check code_challenge_method" });
  const a2 = recordTaskAttemptStart(db, { taskId: schemaTask!.id, kind: "worker", attempt: 2, model: "demo-coder", startedAt: now - 284 });
  finishTaskAttempt(db, a2, { finishedAt: now - 262, durationMs: 22_000, verdict: "ok", summary: "Enforced S256 only" });
  const j2 = recordTaskAttemptStart(db, { taskId: schemaTask!.id, kind: "judge", attempt: 2, model: "demo-reviewer", startedAt: now - 261 });
  finishTaskAttempt(db, j2, { finishedAt: now - 252, durationMs: 9_000, verdict: "PASS", summary: "PASS" });
  insertTaskEvent(db, schemaTask!.id, "worker_started", { model: "demo-coder" }, now - 340);
  insertTaskEvent(db, schemaTask!.id, "judge_verdict", { round: 1, verdict: "CHANGES_REQUESTED" }, now - 285);
  insertTaskEvent(db, schemaTask!.id, "judge_verdict", { round: 2, verdict: "PASS" }, now - 252);
  saveTaskDiffSnapshot(
    db,
    schemaTask!.id,
    {
      diff: "diff --git a/src/oauth.ts b/src/oauth.ts\n+export function verifyPkce(v: string, c: string) { return v.length > 0 && c.length > 0; }\n",
      commits: ["a1b2c3d feat: add PKCE token exchange endpoint"],
      prunedAt: now - 100,
    },
    now - 250,
  );
  setTaskPrUrl(db, schemaTask!.id, "https://github.com/example/api-server/pull/42", now - 250);
  completeTask(db, schemaTask!.id, "Added `/oauth/token` with 12 passing tests. Judge: PASS.", now - 250);
  startTask(db, uiTask!.id, { branchName: "herald/pkce-ui", workspacePath: homeDir }, now - 220);
  const u1 = recordTaskAttemptStart(db, { taskId: uiTask!.id, kind: "worker", attempt: 1, model: "demo-coder", startedAt: now - 220 });
  finishTaskAttempt(db, u1, { finishedAt: now - 120, durationMs: 100_000, verdict: "ok", summary: "Wired OAuth button" });
  const uj1 = recordTaskAttemptStart(db, { taskId: uiTask!.id, kind: "judge", attempt: 1, model: "demo-reviewer", startedAt: now - 118 });
  finishTaskAttempt(db, uj1, { finishedAt: now - 108, durationMs: 10_000, verdict: "PASS", summary: "PASS" });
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

  const generalTask = createTask(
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
  const initialReadyIds = new Set<string>([generalTask.id]);
  const scheduledTaskIds = new Set<string>();
  const pendingTimers = new Set<ReturnType<typeof setTimeout>>();
  let closed = false;

  const scheduleDemoTimer = (fn: () => void, delayMs: number): void => {
    const timer = setTimeout(() => {
      pendingTimers.delete(timer);
      if (closed) return;
      try {
        fn();
      } catch {
        // Ignore teardown race.
      }
    }, delayMs);
    pendingTimers.add(timer);
  };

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
  let guardrailsSandbox = cfg.guardrails.sandbox;
  let desktopNotifications = true;
  let webhookEvents: Array<"done" | "failed" | "blocked" | "approval" | "wave"> = [
    "done",
    "failed",
    "blocked",
    "approval",
    "wave",
  ];
  let maxInProgress = 2;
  let maxTasksPerDay = 0;
  let quotaFloorPct = 15;
  let preventSleep: "off" | "while-busy" | "always" = "off";
  let worktreeRetentionHours = 48;

  const makeConfigSnap = (): ConfigApiSnapshot => ({
    profile: "demo",
    version: CLI_VERSION,
    executionMode: "gated",
    runtime: {
      maxInProgress,
      maxTasksPerDay,
      tasksStartedToday: 2,
      quotaFloorPct,
      preventSleep,
      sleepInhibitorActive: preventSleep === "always",
      worktreeRetentionHours,
    },
    notifications: {
      desktop: desktopNotifications,
      slackConfigured: false,
      discordConfigured: false,
      webhookEvents: [...webhookEvents],
    },
    models: { ...cfg.models },
    availableModels: ["demo-fast", "demo-coder", "demo-architect", "demo-reviewer"],
    guardrails: { ...cfg.guardrails, mode: guardrailsMode, sandbox: guardrailsSandbox },
    projects: [
      {
        slug: "web-app",
        name: "web-app",
        defaultBranch: "main",
        paths: ["~/projects/web-app"],
        worktreeSetup: { symlinkFiles: [".env.local"], setupCommand: "pnpm install --frozen-lockfile", timeoutSec: 300 },
        prMode: "draft",
      },
      {
        slug: "api-server",
        name: "api-server",
        defaultBranch: "main",
        paths: ["~/projects/api-server"],
        worktreeSetup: { symlinkFiles: [".env"], setupCommand: "bun install --frozen-lockfile", timeoutSec: 300 },
        prMode: "ready",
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

  let demoWorktrees: ManagedWorktreeEntry[] = [
    {
      taskId: schemaTask!.id,
      projectSlug: "api-server",
      repoPath: "~/projects/api-server",
      worktreePath: "~/projects/api-server/.worktrees/t_demo_done",
      branchName: "herald/pkce-api",
      status: "done",
      completedAt: now - 250,
      existsOnDisk: true,
      dirty: false,
      pushedOrMerged: true,
      eligible: true,
      reason: "past_retention",
      approxBytes: 14 * 1024 * 1024,
    },
  ];

  const simulateRunTask = (taskId: string): void => {
    if (scheduledTaskIds.has(taskId) || closed) return;
    const task = getTask(db, taskId);
    if (!task || task.status !== "ready") return;
    scheduledTaskIds.add(taskId);
    const ts = Math.floor(Date.now() / 1000);
    startTask(db, taskId, { branchName: `herald/demo-${taskId.slice(2, 8)}`, workspacePath: homeDir }, ts);
    orch.postSystemMessage(`▶ [demo] Started ${taskId}: ${task.title}`);
    scheduleDemoTimer(() => {
      const cur = getTask(db, taskId);
      if (!cur || cur.status !== "in_progress") return;
      const finTs = Math.floor(Date.now() / 1000);
      const wId = recordTaskAttemptStart(db, { taskId, kind: "worker", attempt: 1, model: "demo-coder", startedAt: ts });
      finishTaskAttempt(db, wId, { finishedAt: finTs, durationMs: 1400, verdict: "ok", summary: "Demo run completed" });
      if (cur.workflow === "gated") {
        const jId = recordTaskAttemptStart(db, { taskId, kind: "judge", attempt: 1, model: "demo-reviewer", startedAt: finTs });
        finishTaskAttempt(db, jId, { finishedAt: finTs, durationMs: 500, verdict: "PASS", summary: "PASS" });
      }
      saveTaskDiffSnapshot(
        db,
        taskId,
        {
          diff: `diff --git a/demo.txt b/demo.txt\n+// Demo completed: ${cur.title}\n`,
          commits: [`d3m0000 feat: ${cur.title}`],
        },
        finTs,
      );
      completeTask(db, taskId, `Demo task finished cleanly.${cur.workflow === "gated" ? " Judge: PASS." : ""}`, finTs);
      orch.postSystemMessage(`✓ [demo] Task ${taskId} done`);
      scheduledTaskIds.delete(taskId);
    }, 1500);
  };

  const wakeDemoDispatcher = (): void => {
    const ready = listTasks(db, { status: "ready" });
    for (const task of ready) {
      if (initialReadyIds.has(task.id)) continue;
      simulateRunTask(task.id);
    }
  };

  const demoOrchestrator = Object.create(orch) as HubOrchestrator;
  demoOrchestrator.resolveApproval = (id, allow, source = "cli", scope = "once") => {
    const resolved = resolveApprovalRecord(db, id, allow ? "approved" : "denied", source);
    if (resolved === null) {
      return { ok: false, reason: "not_found" };
    }
    const ts = Math.floor(Date.now() / 1000);
    if (resolved.taskId !== null) {
      const task = getTask(db, resolved.taskId);
      if (task && task.status === "waiting_approval") {
        if (allow) {
          resumeTaskFromApproval(db, resolved.taskId, "allow", ts);
          const wId = recordTaskAttemptStart(db, { taskId: resolved.taskId, kind: "worker", attempt: 1, model: "demo-coder", startedAt: ts - 12 });
          finishTaskAttempt(db, wId, { finishedAt: ts - 3, durationMs: 9000, verdict: "ok", summary: "Pushed staging tag" });
          const jId = recordTaskAttemptStart(db, { taskId: resolved.taskId, kind: "judge", attempt: 1, model: "demo-reviewer", startedAt: ts - 2 });
          finishTaskAttempt(db, jId, { finishedAt: ts, durationMs: 2000, verdict: "PASS", summary: "PASS" });
          const demoPrUrl = "https://github.com/example/api-server/pull/43";
          setTaskPrUrl(db, resolved.taskId, demoPrUrl, ts);
          saveTaskDiffSnapshot(
            db,
            resolved.taskId,
            {
              diff: "diff --git a/package.json b/package.json\n-  \"version\": \"0.8.0\"\n+  \"version\": \"0.8.1\"\n",
              commits: ["e7f8a9b chore: publish staging tag for OAuth API"],
            },
            ts,
          );
          completeTask(db, resolved.taskId, `Approved (${scope}) & shipped in demo mode. Judge: PASS.`, ts);
          orch.postSystemMessage(`✓ [demo] Approved ${id} (${scope}) · Task ${resolved.taskId} done · PR: ${demoPrUrl}`);
        } else {
          resumeTaskFromApproval(db, resolved.taskId, "deny", ts);
          blockTask(db, resolved.taskId, "Action denied by operator — provide updated instructions or retry.", null, ts);
          orch.postSystemMessage(`✕ [demo] Denied ${id} · Task ${resolved.taskId} blocked awaiting instructions`);
        }
      }
    }
    return { ok: true };
  };
  demoOrchestrator.getPendingApprovalMeta = (id) => {
    if (id === "ap_demo_push") {
      return {
        title: "git push origin feat/oauth-pkce",
        kind: "tool",
        reason: "Push touches remote branch",
        suggestedRule: { kind: "command_prefix", pattern: "^git push origin feat/", label: "git push origin feat/*" },
      };
    }
    return null;
  };

  const api: WsApiDeps = {
    getConfigSnapshot: makeConfigSnap,
    patchConfig: async (patch) => {
      if (patch.guardrailsMode) guardrailsMode = patch.guardrailsMode;
      if (patch.guardrailsSandbox) guardrailsSandbox = patch.guardrailsSandbox;
      if (patch.maxInProgress !== undefined) maxInProgress = patch.maxInProgress;
      if (patch.maxTasksPerDay !== undefined) maxTasksPerDay = patch.maxTasksPerDay;
      if (patch.quotaFloorPct !== undefined) quotaFloorPct = patch.quotaFloorPct;
      if (patch.preventSleep !== undefined) preventSleep = patch.preventSleep;
      if (patch.worktreeRetentionHours !== undefined) worktreeRetentionHours = patch.worktreeRetentionHours;
      if (patch.desktopNotifications !== undefined) desktopNotifications = patch.desktopNotifications;
      if (patch.webhookEvents !== undefined) webhookEvents = [...patch.webhookEvents];
      return {
        ok: true,
        config: makeConfigSnap(),
        reload: { ok: true, reloaded: ["demo"], mcpCount: 0, projectCount: 2, cron: { ok: true, count: cronJobs.length } },
      };
    },
    testWebhooks: async () => ({ ok: false, error: "Demo mode: configure SLACK_WEBHOOK_URL or DISCORD_WEBHOOK_URL in ~/.herald/.env." }),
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
    listWorktrees: async () => ({
      retentionHours: worktreeRetentionHours,
      worktrees: [...demoWorktrees],
    }),
    pruneWorktrees: async (opts) => {
      const pruned = opts.all
        ? demoWorktrees.filter((w) => w.status === "done" || w.status === "cancelled")
        : demoWorktrees.filter((w) => w.eligible);
      const skipped = demoWorktrees.filter((w) => !pruned.includes(w));
      if (!opts.dryRun) {
        demoWorktrees = skipped;
      }
      return { pruned, skipped };
    },
    getVoiceStatus: () => ({
      enabled: true,
      available: true,
      backend: "demo-stt",
      autoSend: false,
    }),
    checkForUpdate: async () => ({
      current: CLI_VERSION,
      latest: CLI_VERSION,
      updateAvailable: false,
      checkedAt: Math.floor(Date.now() / 1000),
    }),
    transcribeVoice: async () => ({
      ok: true,
      text: "Create a wave to add rate limiting and unit tests.",
      backend: "demo-stt",
    }),
    getSecretValues: () => [],
  };

  const ws = await startWsServer({
    port: opts?.port ?? 0,
    token,
    orchestrator: demoOrchestrator,
    wakeDispatcher: wakeDemoDispatcher,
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
  const close = async (): Promise<void> => {
    if (closed) return;
    closed = true;
    for (const timer of pendingTimers) clearTimeout(timer);
    pendingTimers.clear();
    await ws.close();
    await orch.stop();
    db.close();
    rmSync(homeDir, { recursive: true, force: true });
  };

  return { port: ws.port, baseUrl, openUrl, token, homeDir, close };
}
