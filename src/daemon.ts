// Daemon wiring (spec sections 5.1-5.7): `runDaemon` loads the config, opens
// the database, and starts the kanban dispatcher, the unified-chat hub
// orchestrator, the authenticated loopback ws server, the Telegram channel
// (when a bot token is present) and the cron scheduler — then waits for
// SIGINT/SIGTERM and tears everything down in a bounded, idempotent order.
//
// Everything is injectable through `DaemonDeps` so the wiring can be
// inspected without spawning processes; tests never start a daemon.

import { readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { Bot } from "grammy";
import type { Database } from "bun:sqlite";
import { ConfigError, loadConfig, type AppConfig } from "./config";
import { openDatabase } from "./db";
import { buildSafeAcpEnv } from "./acp/env";
import { countEnabledMcpServers, resolveMcpServersForRole } from "./acp/mcp";
import { AgyAcpRunner, type AgentRunner } from "./acp/runner";
import { HubOrchestrator, type HubSource } from "./hub/orchestrator";
import type { HubWorkflowText } from "./hub/prompt";
import { TelegramChannel } from "./channels/telegram";
import { startWsServer, type CronReloadResult, type WsServerHandle } from "./channels/ws-server";
import {
  CronConfigError,
  CronScheduler,
  DEFAULT_CRON_SYSTEM_PROMPT_APPEND,
  type CronChatSink,
  type CronSchedulerDeps,
} from "./cron/scheduler";
import { createCronControl } from "./cron/manager";
import { KanbanDispatcher } from "./kanban/dispatcher";
import type { DispatcherEvent } from "./kanban/dispatcher";
import { getLatestTaskSystemMessage, listTaskEvents, type StoredMessage, type TaskRecord } from "./kanban/state";
import { runTaskPipeline, type ApprovalResolvedEvent } from "./kanban/worker";
import { redactSecrets, secretValuesOf } from "./redact";
import { renderProfileSkillsIndex } from "./skills/render";
import { activeSkills, loadSkillCatalog } from "./skills/store";
import { loadMemoryFiles } from "./memory";
import { loadFactDocuments, searchHub } from "./search";
import { renderUserMemoryAppendix } from "./hub/prompt";
import { withRoleMarkers, withoutRoleMarkers } from "./skills/roles";
import { describeReflection, reflectOnTask, type ReflectionInput, type ReflectionOutcome } from "./skills/learn";
import { CuratorScheduler } from "./skills/curator";
import { createHookDispatcher, type HookDispatcher, type HookEventName } from "./hooks";
import { errorMessage } from "./util";
import { CLI_VERSION } from "./version";

// ---------------------------------------------------------------------------
// Injectable deps
// ---------------------------------------------------------------------------

export interface DaemonDeps {
  log: (message: string) => void;
  startWsServer: typeof startWsServer;
  Bot: typeof Bot;
  TelegramChannel: typeof TelegramChannel;
  CronScheduler: typeof CronScheduler;
  KanbanDispatcher: typeof KanbanDispatcher;
  HubOrchestrator: typeof HubOrchestrator;
  AgyAcpRunner: typeof AgyAcpRunner;
  /** Curator sweep scheduler (spec §9); tests subclass it to observe start / stop. */
  CuratorScheduler: typeof CuratorScheduler;
  /** Curator tick in ms; default 60 000. */
  curatorTickMs?: number;
  /** Database opener; tests wrap it to observe close(). */
  openDatabase: typeof openDatabase;
  /** Lifecycle event hooks (chat-ops spec §6); tests replace it to record `fire` calls. */
  createHookDispatcher: typeof createHookDispatcher;
}

export const defaultDaemonDeps: DaemonDeps = {
  log: (message) => console.log(message),
  startWsServer,
  Bot,
  TelegramChannel,
  CronScheduler,
  KanbanDispatcher,
  HubOrchestrator,
  AgyAcpRunner,
  CuratorScheduler,
  openDatabase,
  createHookDispatcher,
};

export interface DaemonHandle {
  /** Idempotent, bounded teardown in dependency order. */
  shutdown(): Promise<void>;
}

// ---------------------------------------------------------------------------
// Cron helper (shared by the daemon and `herald cron run`)
// ---------------------------------------------------------------------------

/**
 * The cron system prompt suffix for a profile (spec §6.3): the built-in
 * unattended-cron note plus the profile-tier skills index when the profile
 * has skills, plus user.md and memory.md (never soul.md) when those files
 * hold text (chat-ops spec §7). With neither the note stays byte-identical.
 */
export function buildCronSystemPromptAppend(
  config: AppConfig,
  homeDir: string,
  log?: (message: string) => void,
): string {
  const sections: string[] = [DEFAULT_CRON_SYSTEM_PROMPT_APPEND];
  const index = renderProfileSkillsIndex({ homeDir, config, cliBinPath: "herald" });
  if (index.length > 0) sections.push(index);
  // Persona and memory (chat-ops spec §7): the persona stays out of cron;
  // user.md + memory.md shape the job. Read per session, so a fact saved with
  // `herald memory add` reaches the next prompt job without a restart.
  const memory = loadMemoryFiles(homeDir, config);
  for (const warning of memory.warnings) log?.(`memory file truncated: ${warning}`);
  const appendix = renderUserMemoryAppendix(memory, config);
  if (appendix.length > 0) sections.push(appendix);
  return sections.join("\n\n");
}

/** Builds the CronSchedulerDeps exactly as the daemon does. */
export function buildCronSchedulerDeps(args: {
  config: AppConfig;
  db: Database;
  secrets: string[];
  runnerFactory: () => AgentRunner;
  chat: CronChatSink;
  cwd: string;
  /**
   * Hub home; when given, cron sessions get the profile skills index and
   * user.md + memory.md (re-rendered per session), and a prompt job that
   * names a `project` gets that project's facts appendix (memory-facts II
   * spec §4.2 — the scheduler needs the home and the config for it).
   */
  homeDir?: string;
  /** Lifecycle hook for the `cron_fired` event (chat-ops spec §6); the daemon wires it, the CLI does not. */
  onJobFired?: CronSchedulerDeps["onJobFired"];
  /** Receives memory-file truncation warnings from the per-session prompt appendix. */
  log?: (message: string) => void;
}): CronSchedulerDeps {
  const homeDir = args.homeDir;
  return {
    db: args.db,
    jobs: args.config.cronJobs,
    runnerFactory: args.runnerFactory,
    chat: args.chat,
    secrets: args.secrets,
    cwd: args.cwd,
    systemPromptAppend:
      homeDir === undefined ? undefined : () => buildCronSystemPromptAppend(args.config, homeDir, args.log),
    config: args.config,
    // Script-only cron jobs (chat-ops spec §4.1); cwd (hub home) comes from args.cwd.
    scriptTimeoutMs: args.config.runtime.scriptTimeoutSec * 1000,
    ...(homeDir === undefined ? {} : { homeDir }),
    ...(args.onJobFired === undefined ? {} : { onJobFired: args.onJobFired }),
  };
}

/** Convenience wrapper: constructs the scheduler (may throw CronConfigError). */
export function buildCronSchedulerForConfig(args: Parameters<typeof buildCronSchedulerDeps>[0]): CronScheduler {
  return new CronScheduler(buildCronSchedulerDeps(args));
}

// ---------------------------------------------------------------------------
// Event hook payloads (chat-ops spec §6). Pure slices of the records the
// daemon already holds: no task body, no judge text, no workspace paths.
// ---------------------------------------------------------------------------

/** `task_started` payload. */
export function buildTaskStartedPayload(task: TaskRecord): Record<string, unknown> {
  return {
    task: {
      id: task.id,
      title: task.title,
      projectSlug: task.projectSlug,
      workflow: task.workflow,
      priority: task.priority,
    },
  };
}

/** `task_finished` payload; an absent outcome (void) becomes `{ kind: "unknown", reason: null }`. */
export function buildTaskFinishedPayload(task: TaskRecord, outcome: unknown): Record<string, unknown> {
  return {
    task: {
      id: task.id,
      title: task.title,
      projectSlug: task.projectSlug,
      status: task.status,
      resultSummary: task.resultSummary,
      errorText: task.errorText,
      failCount: task.failCount,
      startedAt: task.startedAt,
      completedAt: task.completedAt,
    },
    outcome: outcomeSlice(outcome),
  };
}

function outcomeSlice(outcome: unknown): { kind: string; reason: string | null } {
  if (outcome === null || outcome === undefined || typeof outcome !== "object" || Array.isArray(outcome)) {
    return { kind: "unknown", reason: null };
  }
  const record = outcome as { kind?: unknown; reason?: unknown };
  return {
    kind: typeof record.kind === "string" && record.kind.length > 0 ? record.kind : "unknown",
    reason: typeof record.reason === "string" ? record.reason : null,
  };
}

/** `task_recovered` payload. */
export function buildTaskRecoveredPayload(tasks: ReadonlyArray<{ id: string }>): Record<string, unknown> {
  return { taskIds: tasks.map((task) => task.id) };
}

/** `approval_needed` payload: `{ id, taskId, toolName, summary }` (title is the tool line, preview the summary). */
export function buildApprovalNeededPayload(approval: {
  approvalId: string;
  taskId: string | null;
  title: string;
  preview: string;
}): Record<string, unknown> {
  return {
    approval: {
      id: approval.approvalId,
      taskId: approval.taskId,
      toolName: approval.title,
      summary: approval.preview,
    },
  };
}

/** `approval_resolved` payload. */
export function buildApprovalResolvedPayload(event: {
  approvalId: string;
  taskId: string | null;
  decision: string;
  source: string;
}): Record<string, unknown> {
  return {
    approvalId: event.approvalId,
    taskId: event.taskId,
    decision: event.decision,
    source: event.source,
  };
}

/** `cron_fired` payload. */
export function buildCronFiredPayload(event: {
  jobId: string;
  kind: string;
  status: string;
  exitCode: number | null;
}): Record<string, unknown> {
  return { jobId: event.jobId, kind: event.kind, status: event.status, exitCode: event.exitCode };
}

/** `daemon_started` payload. */
export function buildDaemonStartedPayload(args: { pid: number; version: string; profile: string }): Record<string, unknown> {
  return { pid: args.pid, version: args.version, profile: args.profile };
}

/**
 * `skill_learned` / `skill_proposed` payloads from a reflection outcome,
 * mirroring the task events the reflector records (Task 16): only the lesson
 * headers, never the lesson body or patch text. Anything but an applied /
 * proposed outcome yields null (nothing was learned or proposed).
 */
export function buildSkillEventPayload(
  taskId: string,
  outcome: ReflectionOutcome,
): { event: "skill_learned" | "skill_proposed"; payload: Record<string, unknown> } | null {
  if (outcome.kind === "proposed") {
    if (outcome.lessons.length === 0) return null;
    return {
      event: "skill_proposed",
      payload: {
        taskId,
        proposalId: outcome.proposalId,
        lessons: outcome.lessons.map((lesson) => ({ op: lesson.op, scope: lesson.scope ?? "profile", name: lesson.name })),
      },
    };
  }
  if (outcome.kind === "applied") {
    // The reflector only reports `applied` with at least one applied lesson.
    if (outcome.applied.length === 0) return null;
    return {
      event: "skill_learned",
      payload: {
        taskId,
        lessons: outcome.applied.map((lesson) => ({ op: lesson.op, skillId: lesson.skillId, summary: lesson.summary })),
        rejected: outcome.rejected.map((lesson) => ({ name: lesson.name, reason: lesson.reason })),
      },
    };
  }
  return null;
}

// ---------------------------------------------------------------------------
// Reflector hook (spec §7.4, §15; Task 16)
// ---------------------------------------------------------------------------

export interface ReflectionHookArgs {
  config: AppConfig;
  db: Database;
  homeDir: string;
  /** Secret values for the prompt inputs, the notice and the apply pipeline. */
  secrets: string[];
  /** One fresh read-only reflector runner per reflection (AgyAcpRunner with HERALD_ROLE=reflector). */
  runnerFactory: () => AgentRunner;
  /** Telegram / broadcast hook for the per-task notice; persisted message is passed when available; exceptions are swallowed. */
  notify?: (text: string, message?: StoredMessage) => void;
  /**
   * Lifecycle hook for `skill_learned` / `skill_proposed` (chat-ops spec §6),
   * called with the payload built by `buildSkillEventPayload`; exceptions are swallowed.
   */
  onSkillEvent?: (event: HookEventName, payload: Record<string, unknown>) => void;
  log?: (message: string) => void;
}

export interface ReflectionHook {
  /** Number of reflections in flight. */
  readonly inFlight: number;
  /**
   * Starts a reflection for a finished task when skills are enabled,
   * `autoLearn !== "off"` and the outcome kind is in `skills.reflectOn`.
   * Fire-and-forget: returns synchronously with whether a reflection was
   * started; never throws (the dispatcher listener must stay non-blocking).
   */
  onTaskFinished(task: TaskRecord, outcome: unknown): boolean;
  /** Aborts every running reflection (daemon teardown). */
  abort(): void;
  /** Resolves once no reflection is in flight, or after `timeoutMs` (default 2000). */
  idle(timeoutMs?: number): Promise<void>;
}

/** The slice of a `PipelineOutcome` the hook reads; anything else is ignored. */
function outcomeKindOf(outcome: unknown): { kind: string; judgeText: string | null } | null {
  if (outcome === null || outcome === undefined || typeof outcome !== "object" || Array.isArray(outcome)) return null;
  const record = outcome as { kind?: unknown; judgeText?: unknown };
  if (typeof record.kind !== "string" || record.kind.length === 0) return null;
  return { kind: record.kind, judgeText: typeof record.judgeText === "string" ? record.judgeText : null };
}

/**
 * Wires `reflectOnTask` to the dispatcher's `task_finished` events. The
 * listener only builds the input from the already-terminal task record
 * (summary / error text, the judge text carried on the outcome, the task
 * events) and starts the reflection; the outcome is logged as one line.
 */
export function createReflectionHook(args: ReflectionHookArgs): ReflectionHook {
  const running = new Set<Promise<void>>();
  const controllers = new Set<AbortController>();
  const log = (message: string): void => {
    try {
      args.log?.(message);
    } catch {
      // A broken logger must not break the hook.
    }
  };
  return {
    get inFlight(): number {
      return running.size;
    },
    onTaskFinished(task: TaskRecord, outcome: unknown): boolean {
      try {
        const skills = args.config.skills;
        if (!skills.enabled || skills.autoLearn === "off") return false;
        const settled = outcomeKindOf(outcome);
        if (settled === null || !(skills.reflectOn as readonly string[]).includes(settled.kind)) return false;
        const controller = new AbortController();
        controllers.add(controller);
        const runner = args.runnerFactory();
        const input: ReflectionInput = {
          taskId: task.id,
          title: task.title,
          body: task.body,
          projectSlug: task.projectSlug,
          outcomeKind: settled.kind,
          summary: task.resultSummary,
          errorText: task.errorText,
          judgeText: settled.judgeText,
          failCount: task.failCount,
          events: listTaskEvents(args.db, task.id).map((event) => ({
            kind: event.kind,
            payload: event.payload,
            createdAt: event.createdAt,
          })),
        };
        const report = (result: ReflectionOutcome): void => {
          log(`reflection ${task.id}: ${describeReflection(result)}`);
          // `skill_learned` / `skill_proposed` lifecycle hook (chat-ops spec §6),
          // fired where the reflector recorded the matching task event.
          const skillEvent = buildSkillEventPayload(task.id, result);
          if (skillEvent === null) return;
          try {
            args.onSkillEvent?.(skillEvent.event, skillEvent.payload);
          } catch {
            // A broken lifecycle hook must not break the reflection report.
          }
        };
        const promise: Promise<void> = reflectOnTask(
          {
            homeDir: args.homeDir,
            config: args.config,
            db: args.db,
            secrets: args.secrets,
            runner,
            signal: controller.signal,
            notify: args.notify,
          },
          input,
        )
          .then(report, (err: unknown) => report({ kind: "failed", reason: `reflectOnTask rejected: ${errorMessage(err)}` }))
          .finally(() => {
            controllers.delete(controller);
            running.delete(promise);
            void Promise.resolve()
              .then(() => runner.close())
              .catch(() => {
                // Best-effort process cleanup.
              });
          });
        running.add(promise);
        return true;
      } catch (err) {
        log(`reflection ${task.id}: failed to start: ${errorMessage(err)}`);
        return false;
      }
    },
    abort(): void {
      for (const controller of controllers) controller.abort();
    },
    async idle(timeoutMs = 2000): Promise<void> {
      const deadline = Date.now() + timeoutMs;
      while (running.size > 0 && Date.now() < deadline) {
        await new Promise((resolve) => setTimeout(resolve, 10));
      }
    },
  };
}

// ---------------------------------------------------------------------------
// Small helpers
// ---------------------------------------------------------------------------

/** Loads every `workflows/*.md` (sorted by name) as `{ name, content }`. */
function loadWorkflowTexts(workflowsDir: string): HubWorkflowText[] {
  let entries: string[];
  try {
    entries = readdirSync(workflowsDir);
  } catch {
    return [];
  }
  const texts: HubWorkflowText[] = [];
  for (const name of entries.filter((entry) => entry.endsWith(".md")).sort()) {
    try {
      texts.push({ name, content: readFileSync(join(workflowsDir, name), "utf8") });
    } catch {
      // Unreadable file: skip it rather than crash the daemon.
    }
  }
  return texts;
}

// ---------------------------------------------------------------------------
// runDaemon
// ---------------------------------------------------------------------------

/**
 * Starts the full daemon for `homeDir` and resolves only after shutdown.
 * Signals SIGINT/SIGTERM trigger the shutdown once; the returned handle
 * exposes `shutdown()` for programmatic owners (launchd uses signals).
 */
export async function runDaemon(args: { homeDir: string; deps?: Partial<DaemonDeps> }): Promise<DaemonHandle> {
  const deps: DaemonDeps = { ...defaultDaemonDeps, ...args.deps };
  const homeDir = args.homeDir;

  // a. config + secrets. At least one project is required: task workers need a
  // project config, and silently falling back to `projects[0]` (undefined on
  // an empty list) would start a daemon that cannot run any task.
  const { config, secrets } = loadConfig(homeDir);
  if (config.projects.length === 0) {
    throw new ConfigError(
      `at least one project is required — run "herald project add <slug> --path <dir>" (or pass --project <slug>=<path> to "herald init")`,
    );
  }
  const secretValues = secretValuesOf(secrets);
  /** Every line the daemon writes to its log (daemon.log) is secret-free. */
  const log = (message: string): void => deps.log(redactSecrets(message, secretValues));
  const daemonToken = secrets.DAEMON_TOKEN ?? "";
  if (daemonToken.length === 0) {
    throw new Error(
      `daemon token not found at ${join(homeDir, "daemon.token")}; run "herald init" first`,
    );
  }

  // a2. lifecycle event hooks (chat-ops spec §6): user executables in
  // <home>/hooks named after an event, run fire-and-forget with a redacted
  // JSON payload. `fire` never throws and never delays the event it observes;
  // the dispatcher below tracks in-flight hooks so teardown can kill them.
  const hooks: HookDispatcher = deps.createHookDispatcher({
    homeDir,
    enabled: config.hooks.enabled,
    timeoutSec: config.hooks.timeoutSec,
    secrets: secretValues,
    log,
  });
  const fire = (event: HookEventName, payload: Record<string, unknown>): void => {
    hooks.fire(event, payload);
  };

  // b. database
  const db = deps.openDatabase(join(homeDir, "hub.db"));

  // c. runner factory. The runner spawns `agy acp --stdio`; the hub model is
  // applied per session through `session/set_config_option` (the agent ignores
  // `_meta.antigravity.model`, verified live against agy 1.5.30). The hub chat
  // runner carries NO role markers — an inherited HERALD_ROLE is stripped so
  // skill writes stay reserved for the user's terminal (spec §8 "Roles").
  // Profile "hub" MCP servers are passed to HubOrchestrator below (NOT here)
  // because CronScheduler shares this runnerFactory and must receive [].
  const mcpCount = countEnabledMcpServers(config);
  const hubMcpServers = resolveMcpServersForRole({
    config,
    secrets,
    role: "hub",
    warn: log,
  });
  log(`mcp: ${mcpCount} enabled server(s)`);
  const runnerFactory = (): AgentRunner =>
    new deps.AgyAcpRunner({
      guardrails: config.guardrails,
      secretValues,
      cwd: homeDir,
      model: config.models.hub,
      name: "hub",
      env: withoutRoleMarkers(buildSafeAcpEnv()),
      onWarning: log,
    });

  // e. user workflow texts for the hub system prompt.
  const workflowTexts = loadWorkflowTexts(join(homeDir, "workflows"));

  // f. dispatcher (created before the orchestrator so the hub can wrap its
  // onEvent listener and fall through resolveApproval to kanban approvals).
  // `dispatcher` is referenced lazily inside the pipeline closure, after the
  // constructor has returned and `dispatcher.approvals` exists.
  let telegram: TelegramChannel | null = null;
  let orchestratorRef: {
    postSystemMessage?: (text: string, options?: { media?: boolean; excludeSource?: HubSource }) => unknown;
    publishMessage?: (message: StoredMessage, excludeSource?: HubSource) => void;
  } | null = null;
  const dispatcher = new deps.KanbanDispatcher({
    db,
    config,
    secrets: secretValues,
    pipeline: async (task, opts) => {
      const project =
        config.projects.find((candidate) => candidate.slug === task.projectSlug) ??
        config.projects[0]!;
      const workerMcpServers = resolveMcpServersForRole({
        config,
        secrets,
        role: "worker",
        project,
        warn: log,
      });
      const judgeMcpServers = resolveMcpServersForRole({
        config,
        secrets,
        role: "judge",
        project,
        warn: log,
      });
      const workerRunner = new deps.AgyAcpRunner({
        guardrails: config.guardrails,
        secretValues,
        cwd: task.workspacePath ?? homeDir,
        workspaceRoot: task.workspacePath ?? undefined,
        model: config.models.worker,
        name: "worker",
        env: withRoleMarkers(buildSafeAcpEnv(), { role: "worker", project: task.projectSlug }),
        onWarning: log,
      });
      const judgeRunner = new deps.AgyAcpRunner({
        guardrails: config.guardrails,
        secretValues,
        cwd: task.workspacePath ?? homeDir,
        workspaceRoot: task.workspacePath ?? undefined,
        model: config.models.judge,
        name: "judge",
        env: withRoleMarkers(buildSafeAcpEnv(), { role: "judge", project: null }),
        onWarning: log,
      });
      try {
        return await runTaskPipeline(
          {
            homeDir,
            db,
            config,
            secrets: secretValues,
            runner: workerRunner,
            judgeRunner,
            mcpServers: workerMcpServers,
            judgeMcpServers,
            approvals: dispatcher.approvals,
            project,
            notify: (text, _taskId, message) => postNotice(text, message),
          },
          task,
          opts,
        );
      } finally {
        await Promise.allSettled([workerRunner.close(), judgeRunner.close()]);
      }
    },
  });

  // g. dispatcher events -> hub chat (terminal, Web UI, Telegram). Falls back
  // to direct Telegram sendNotice when a fake orchestrator lacks
  // postSystemMessage. approval_needed is NOT forwarded here: the orchestrator
  // re-emits dispatcher approvals to its listeners and TelegramChannel already
  // subscribes to the hub, so forwarding directly would prompt the user twice.
  const postNotice = (text: string, message?: StoredMessage): void => {
    if (message !== undefined && typeof orchestratorRef?.publishMessage === "function") {
      orchestratorRef.publishMessage(message);
    } else if (typeof orchestratorRef?.postSystemMessage === "function") {
      orchestratorRef.postSystemMessage(text);
    } else {
      void telegram?.sendNotice(text);
    }
  };

  // g2. reflector hook (spec §7.4, Task 16): every finished / failed /
  // blocked task (per skills.reflectOn) gets one fire-and-forget reflection
  // in its own read-only session — a dedicated runner with the reflector
  // model, the hub home as cwd and HERALD_ROLE=reflector (skill writes are
  // reserved for the hub session; the hook applies lessons itself through the
  // pipeline). Built here so the dispatcher listener below can stay sync.
  const reflectionHook = createReflectionHook({
    config,
    db,
    homeDir,
    secrets: secretValues,
    runnerFactory: () =>
      new deps.AgyAcpRunner({
        guardrails: config.guardrails,
        secretValues,
        cwd: homeDir,
        model: config.models.reflector,
        name: "reflector",
        env: withRoleMarkers(buildSafeAcpEnv(), { role: "reflector", project: null }),
        onWarning: log,
      }),
    notify: (text, message) => postNotice(text, message),
    onSkillEvent: fire,
    log,
  });

  dispatcher.onEvent = (event: DispatcherEvent) => {
    if (event.type === "recovered") {
      fire("task_recovered", buildTaskRecoveredPayload(event.tasks));
      postNotice(event.message?.content ?? `Recovered ${event.tasks.length} interrupted task(s) -> ready`, event.message);
    } else if (event.type === "task_started") {
      fire("task_started", buildTaskStartedPayload(event.task));
      postNotice(`▶ Task ${event.task.id} started (${event.task.projectSlug}): ${event.task.title}`);
    } else if (event.type === "task_finished") {
      fire("task_finished", buildTaskFinishedPayload(event.task, event.outcome));
      if (event.outcome && !Array.isArray(event.outcome)) {
        const outcome = event.outcome as { kind?: string };
        if (outcome.kind === "blocked") {
          const question = event.task.resultSummary;
          void telegram?.sendTaskQuestion(event.task.id, question ?? "");
          const blockedMsg =
            question !== null && typeof orchestratorRef?.publishMessage === "function"
              ? getLatestTaskSystemMessage(db, event.task.id)
              : null;
          if (
            blockedMsg !== null &&
            blockedMsg.content === question &&
            typeof orchestratorRef?.publishMessage === "function"
          ) {
            orchestratorRef.publishMessage(blockedMsg, "telegram");
          } else if (typeof orchestratorRef?.postSystemMessage === "function") {
            orchestratorRef.postSystemMessage(
              `⏸ Task ${event.task.id} blocked (${event.task.projectSlug}): ${question ?? "needs input"}`,
              { excludeSource: "telegram" },
            );
          }
        }
      }
      // Fire-and-forget: returns immediately, the listener never blocks.
      reflectionHook.onTaskFinished(event.task, event.outcome);
    }
  };
  // A failed poll tick is survivable (the loop retries on the next poll), but
  // it must be visible in the log instead of being swallowed silently.
  dispatcher.onError = (err: unknown) => {
    log(`dispatcher poll failed (retrying next tick): ${errorMessage(err)}`);
  };

  // c2. cron scheduler handle + hot reload (chat-ops spec §5.2). Step k starts
  // it from the startup config; `applyCronJobs` is the ONE path that puts a job
  // list onto the live scheduler afterwards (`POST /api/cron/reload` from the
  // CLI, `CronControl` from `/loop`). A hub that started with zero jobs has no
  // scheduler yet — the first added job creates one, still without a restart.
  let scheduler: CronScheduler | null = null;
  // Set when teardown begins: a reload that lands during shutdown must not
  // create + start a scheduler that nothing would stop afterwards.
  let shuttingDown = false;
  const buildSchedulerDeps = (): CronSchedulerDeps =>
    buildCronSchedulerDeps({
      config,
      db,
      secrets: secretValues,
      runnerFactory,
      chat: orchestrator,
      cwd: homeDir,
      homeDir,
      log,
      onJobFired: (info) => fire("cron_fired", buildCronFiredPayload(info)),
    });
  const applyCronJobs = (jobs: AppConfig["cronJobs"]): CronReloadResult => {
    if (shuttingDown) return { ok: false, error: "daemon is shutting down" };
    if (scheduler !== null) {
      try {
        return { ok: true, count: jobs.length, ...scheduler.updateJobs(jobs) };
      } catch (err) {
        // An invalid list (hand edit) changes nothing in the live scheduler.
        if (err instanceof CronConfigError) return { ok: false, error: errorMessage(err) };
        throw err;
      }
    }
    if (jobs.length === 0) return { ok: true, count: 0, added: [], removed: [], updated: [] };
    try {
      scheduler = new deps.CronScheduler({ ...buildSchedulerDeps(), jobs });
      scheduler.start();
      return { ok: true, count: jobs.length, added: jobs.map((job) => job.id), removed: [], updated: [] };
    } catch (err) {
      if (err instanceof CronConfigError) return { ok: false, error: errorMessage(err) };
      throw err;
    }
  };
  /** Re-reads `config.json` and hot-reloads ONLY `cronJobs`; nothing else of the config is live. */
  const reloadCron = (): CronReloadResult => {
    let jobs: AppConfig["cronJobs"];
    try {
      jobs = loadConfig(homeDir).config.cronJobs;
    } catch (err) {
      return { ok: false, error: err instanceof ConfigError ? err.message : errorMessage(err) };
    }
    return applyCronJobs(jobs);
  };

  // d. hub orchestrator (wraps dispatcher.onEvent, forwards approvals). The
  // skillsIndex provider is evaluated on every ensureSession so each new hub
  // session sees the current profile-tier index (spec §6.3).
  const orchestrator = new deps.HubOrchestrator({
    db,
    config,
    secrets: secretValues,
    runnerFactory,
    cwd: homeDir,
    mcpServers: hubMcpServers,
    cliBinPath: "herald",
    dispatcher,
    workflowTexts,
    skillsIndex: () => renderProfileSkillsIndex({ homeDir, config, cliBinPath: "herald" }),
    // Persona / user / memory files (chat-ops spec §7), read on every session
    // start; truncation warnings go to the daemon log.
    loadMemoryFiles: () => loadMemoryFiles(homeDir, config),
    log,
    // `/loop` (chat-ops spec §5.3): mutateConfig + the live scheduler above.
    cron: createCronControl({ homeDir, db, reload: applyCronJobs }),
    // `/search` (chat-ops spec §8): the FTS5 index over this daemon's database;
    // `/search facts <query>` (memory-facts II spec §4.3) scans the memory files
    // instead. The facts documents are loaded per search from a FRESH config, so a
    // project added while the daemon runs is searchable at once (the CLI reads
    // the config the same way); a broken config surfaces as the search's error.
    search: (query, options) =>
      searchHub(
        db,
        { query, limit: options?.limit, kinds: options?.kinds },
        { facts: options?.kinds?.includes("facts") ? loadFactDocuments(homeDir, loadConfig(homeDir).config) : undefined },
      ),
  });
  orchestratorRef = orchestrator;

  // d2. approval lifecycle hooks (chat-ops spec §6). `approval_needed` comes
  // from the hub event stream, which carries both hub approvals and the
  // dispatcher's re-emitted kanban approvals (one wiring point, no double
  // fire); `approval_resolved` from each broker's settlement listener.
  const onApprovalResolved = (event: ApprovalResolvedEvent): void => {
    fire("approval_resolved", buildApprovalResolvedPayload(event));
  };
  dispatcher.approvals.onResolved = onApprovalResolved;
  orchestrator.approvalBroker.onResolved = onApprovalResolved;
  orchestrator.subscribe((event) => {
    if (event.type === "approval_needed") {
      fire("approval_needed", buildApprovalNeededPayload(event.approval));
    }
  });

  // d3. `daemon_started` is the first lifecycle event a hook can see: the
  // wiring above is complete and nothing has run yet (recovery below may
  // raise `task_recovered` / `task_started` / `task_finished`).
  fire("daemon_started", buildDaemonStartedPayload({ pid: process.pid, version: CLI_VERSION, profile: config.profile }));

  // h. start the dispatcher first so recovery runs before anything else. A
  // failure here must still release the database (and the dispatcher) so the
  // startup-failure path is uniform with the rest of the wiring below.
  let recovered: Awaited<ReturnType<typeof dispatcher.start>>;
  try {
    recovered = await dispatcher.start();
  } catch (err) {
    // Same teardown as the regular path: a `daemon_started` hook may already
    // be running (it fires before this step) and must not outlive a failed start.
    hooks.abort();
    try {
      await dispatcher.stop();
    } catch {
      // Best-effort teardown.
    }
    try {
      db.close();
    } catch {
      // Already closed.
    }
    throw err;
  }

  // Everything started below is torn down (same order as the shutdown path)
  // when a later startup step fails, so a failed start never leaks a running
  // poll loop, socket or ACP process.
  let ws: WsServerHandle | null = null;
  let curatorScheduler: CuratorScheduler | null = null;
  const teardown = async (): Promise<void> => {
    shuttingDown = true;
    const steps: Array<() => Promise<void> | undefined> = [
      // A running reflection is aborted first (bounded wait) so its session
      // closes before the database goes away (spec §17).
      async () => reflectionHook.abort(),
      () => reflectionHook.idle(),
      // In-flight lifecycle hooks are killed and the dispatcher drained (not
      // awaited: a hook that is still running must not hold the shutdown
      // open; its run resolves as aborted on its own). Events raised by the
      // stop() steps below are not delivered.
      async () => {
        hooks.abort();
      },
      // The curator sweep is stopped before the dispatcher: a consolidation
      // session must not outlive the hub it tidies.
      () => curatorScheduler?.stop(),
      () => scheduler?.stop(),
      () => telegram?.stop(),
      () => ws?.close(),
      () => dispatcher.stop(),
      () => orchestrator.stop(),
    ];
    for (const step of steps) {
      try {
        await step();
      } catch {
        // Best-effort teardown.
      }
    }
    try {
      db.close();
    } catch {
      // Already closed.
    }
  };

  try {
    // h2. curator scheduler (spec §9, Task 17): a sweep every
    // curator.intervalHours once the hub has been idle for
    // curator.minIdleMinutes (no pipeline in flight, no pending approval, no
    // reflection running). Started after the dispatcher, stopped before it.
    // Each result is logged and posted to the chat as one system message.
    if (config.skills.enabled && config.skills.curator.enabled) {
      curatorScheduler = new deps.CuratorScheduler({
        homeDir,
        config,
        secrets: secretValues,
        isIdle: () => dispatcher.inProgress === 0 && !dispatcher.approvals.hasPending() && reflectionHook.inFlight === 0,
        runnerFactory: () =>
          new deps.AgyAcpRunner({
            guardrails: config.guardrails,
            secretValues,
            cwd: homeDir,
            model: config.models.curator,
            name: "curator",
            env: withRoleMarkers(buildSafeAcpEnv(), { role: "curator", project: null }),
            onWarning: log,
          }),
        ...(deps.curatorTickMs === undefined ? {} : { tickMs: deps.curatorTickMs }),
        onResult: (summary) => {
          log(summary);
          try {
            orchestrator.postSystemMessage(summary);
          } catch {
            // A closed database (teardown) must not break the sweep report.
          }
        },
        log,
      });
      curatorScheduler.start();
    }

    // i. ws server (loopback, bearer-authenticated). A port conflict is a
    // common "daemon already running" situation; surface it clearly.
    ws = await deps.startWsServer({
      port: config.wsPort,
      token: daemonToken,
      orchestrator,
      db,
      // Same contract as dispatcher.onError: the client already got an
      // "internal" error frame; make the cause visible in the log.
      onError: (err: unknown) => {
        log(`ws handler failed: ${errorMessage(err)}`);
      },
      reloadCron,
      meta: {
        profile: config.profile,
        version: CLI_VERSION,
        executionMode: config.execution.mode,
        models: {
          hub: config.models.hub,
          worker: config.models.worker,
          judge: config.models.judge,
        },
        telegramEnabled: (secrets.TELEGRAM_BOT_TOKEN ?? "").length > 0,
        mcpCount,
        projects: config.projects.map((project) => ({
          slug: project.slug,
          name: project.name,
          defaultBranch: project.defaultBranch,
        })),
        getSkillsCount: () => {
          try {
            return config.skills.enabled ? activeSkills(loadSkillCatalog({ homeDir, config })).length : 0;
          } catch {
            return 0;
          }
        },
      },
      wakeDispatcher: () => dispatcher.wake(),
    });

    // j. Telegram: only when a bot token is configured.
    if ((secrets.TELEGRAM_BOT_TOKEN ?? "").length > 0) {
      try {
        telegram = new deps.TelegramChannel({
          bot: new deps.Bot(secrets.TELEGRAM_BOT_TOKEN!),
          orchestrator,
          db,
          secrets: secretValues,
          allowedUserIds: config.telegram.allowedUserIds,
          // Media limits and inbox dir (spec §3.3, §3.4).
          maxAttachmentBytes: config.telegram.maxAttachmentBytes,
          maxInboundBytes: config.telegram.maxInboundBytes,
          longMessages: config.telegram.longMessages,
          inboxDir: join(homeDir, "inbox"),
          wakeDispatcher: () => dispatcher.wake(),
        });
        await telegram.start();
      } catch (err) {
        telegram = null;
        log(`telegram failed to start (continuing without it): ${errorMessage(err)}`);
      }
    } else {
      log("Telegram disabled (TELEGRAM_BOT_TOKEN not set)");
    }

    // k. cron scheduler; a broken job list must not crash the daemon. A reload
    // that already created one between steps i and k must not be overwritten
    // (its timers would leak), so only start when there is none yet.
    if (scheduler === null && config.cronJobs.length > 0) {
      try {
        scheduler = new deps.CronScheduler(buildSchedulerDeps());
        scheduler.start();
      } catch (err) {
        if (err instanceof CronConfigError) {
          log(`cron disabled: ${errorMessage(err)}`);
          scheduler = null;
        } else {
          throw err;
        }
      }
    }
  } catch (err) {
    await teardown();
    if (ws === null) {
      throw new Error(
        `cannot bind ws server on 127.0.0.1:${config.wsPort}: another herald daemon is already running for this profile? (${errorMessage(err)})`,
      );
    }
    throw err;
  }

  // l. ready line.
  const wsPort = ws?.port ?? config.wsPort;
  log(
    `herald daemon ready: profile=${config.profile} ws=http://127.0.0.1:${wsPort} ` +
      `telegram=${telegram !== null ? "on" : "off"} cron=${scheduler?.listJobs().length ?? config.cronJobs.length} jobs recovered=${recovered.length}`,
  );

  // m. shutdown: idempotent, ordered, bounded (each stop has its own timeout).
  let shutdownStarted = false;
  let resolveStopped: () => void = () => {};
  const stopped = new Promise<void>((resolve) => {
    resolveStopped = resolve;
  });

  const doShutdown = async (): Promise<void> => {
    if (shutdownStarted) return stopped;
    shutdownStarted = true;
    for (const signal of ["SIGINT", "SIGTERM"] as const) {
      try {
        process.off(signal, signalHandler);
      } catch {
        // Not a real process context; nothing to remove.
      }
    }
    await teardown();
    resolveStopped();
  };

  const signalHandler = (): void => {
    void doShutdown();
  };
  for (const signal of ["SIGINT", "SIGTERM"] as const) {
    process.on(signal, signalHandler);
  }

  await stopped;
  return {
    shutdown: () => doShutdown(),
  };
}
