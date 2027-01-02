// Daemon wiring (spec sections 5.1-5.7): `runDaemon` loads the config, opens
// the database, and starts the kanban dispatcher, the unified-chat hub
// orchestrator, the authenticated loopback ws server, the Telegram channel
// (when a bot token is present) and the cron scheduler — then waits for
// SIGINT/SIGTERM and tears everything down in a bounded, idempotent order.
//
// Everything is injectable through `DaemonDeps` so the wiring can be
// inspected without spawning processes; tests never start a daemon.

import { createHash } from "node:crypto";
import { readFileSync, readdirSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { Bot } from "grammy";
import type { Database } from "bun:sqlite";
import { ConfigError, loadConfig, mergeGuardrails, type AppConfig, type PreventSleepMode } from "./config";
import { resolveProjectGroupScope, type PermissionRuleSpec } from "./acp/permissions";
import { WarmSupervisorPool } from "./acp/supervisor";
import { mutateConfig } from "./config-store";
import { openDatabase } from "./db";
import { buildSafeAcpEnv } from "./acp/env";
import { countEnabledMcpServers, resolveMcpServersForRole } from "./acp/mcp";
import { AgyAcpRunner, type AgentRunner } from "./acp/runner";
import { fetchParsedUsage, type ParsedUsageSnapshot } from "./acp/usage";
import { HubOrchestrator, type HubSource } from "./hub/orchestrator";
import { CoordinatorWakeController } from "./hub/wake";
import type { HubWorkflowText } from "./hub/prompt";
import { TelegramChannel } from "./channels/telegram";
import { DesktopNotifier } from "./channels/desktop-notify";
import { WebhookNotifier } from "./channels/webhooks";
import { checkForUpdate, type UpdateCheckResult } from "./update-check";
import {
  consumeUpgradePendingReceipt,
  DEFAULT_DEFERRED_RESTART_DELAY_MS,
  formatUpgradeStartupNotice,
  runUpgrade as defaultRunUpgrade,
  scheduleDeferredServiceRestart,
  writeUpgradePendingReceipt,
  type DeferredRestartOptions,
  type RunUpgradeOptions,
  type ScheduledDeferredRestart,
} from "./upgrade";
import {
  startWsServer,
  type ConfigReloadResult,
  type CronReloadResult,
  type DaemonUpgradeRequest,
  type DaemonUpgradeResponse,
  type WsServerHandle,
} from "./channels/ws-server";
import { buildDaemonWsApi } from "./daemon-api";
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
import { countTasksStartedSince, failTask, GENERAL_PROJECT_SLUG, getLatestTaskSystemMessage, getWaveSummary, listTaskEvents, listTasks, type StoredMessage, type TaskRecord } from "./kanban/state";
import { runTaskPipeline, type ApprovalResolvedEvent } from "./kanban/worker";
import { RepoMergeQueue } from "./kanban/integrator";
import { getTaskDiffSnapshot, type TaskDiffSnapshot } from "./kanban/worktree";
import { pruneEligibleWorktrees } from "./kanban/worktree-gc";
import { transcribeAudioFile } from "./stt";
import { redactSecrets, secretValuesOf } from "./redact";
import { renderProfileSkillsIndex } from "./skills/render";
import { activeSkills, loadSkillCatalog } from "./skills/store";
import { recordUsage } from "./skills/usage";
import { loadMemoryFiles } from "./memory";
import { createRunnerAutoConsolidator, type MemoryAutoConsolidator } from "./memory/consolidate";
import { loadFactDocuments, searchHub } from "./search";
import { analyzeRetro, formatRetroChatSummary } from "./retro";
import { formatDoctorChatSummary, runDoctor, type DoctorResult } from "./doctor";
import { renderUserMemoryAppendix } from "./hub/prompt";
import { withRoleMarkers, withoutRoleMarkers } from "./skills/roles";
import { describeReflection, reflectOnTask, type ReflectionInput, type ReflectionOutcome } from "./skills/learn";
import { CuratorScheduler } from "./skills/curator";
import { SleepInhibitor, type BatteryStatus } from "./service/sleep-inhibitor";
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
  /** Warm AI supervisor pool; tests subclass it to observe reset() / close(). */
  WarmSupervisorPool: typeof WarmSupervisorPool;
  /** Trailing-edge debounce window (ms) for reloadConfig side-effects (supervisor reset + summary log); default 400. */
  reloadDebounceMs?: number;
  /** Optional test overrides for autonomous coordinator wake timings/limits. */
  coordinatorWake?: {
    coalesceMs?: number;
    cooldownMs?: number;
    maxConsecutiveWakes?: number;
  };
  /** Database opener; tests wrap it to observe close(). */
  openDatabase: typeof openDatabase;
  /** Lifecycle event hooks (chat-ops spec §6); tests replace it to record `fire` calls. */
  createHookDispatcher: typeof createHookDispatcher;
  /** Running version override for tests; defaults to `CLI_VERSION`. */
  version?: string;
  /** Injectable test override for self-upgrade engine. */
  runUpgradeImpl?: (opts?: RunUpgradeOptions) => ReturnType<typeof defaultRunUpgrade>;
  /** Injectable test override for deferred service restart scheduler. */
  scheduleDeferredRestart?: (opts: DeferredRestartOptions) => ScheduledDeferredRestart;
  /** Optional delay override in ms for deferred restart; default 1500. */
  upgradeRestartDelayMs?: number;
  /** Optional OS home override (for launchd plist lookup in tests). */
  osHomeDir?: string;
  /** Optional injectable battery status probe for SleepInhibitor (tests). */
  readBatteryStatus?: () => BatteryStatus | null;
  /** Optional battery poll interval override in ms for SleepInhibitor (tests). */
  batteryPollIntervalMs?: number;
}

/** Default trailing-edge debounce window for burst `reloadConfig()` side-effects and summary logs. */
export const DEFAULT_RELOAD_DEBOUNCE_MS = 400;

export const defaultDaemonDeps: DaemonDeps = {
  log: (message) => console.log(`${new Date().toISOString()} ${message}`),
  startWsServer,
  Bot,
  TelegramChannel,
  CronScheduler,
  KanbanDispatcher,
  HubOrchestrator,
  AgyAcpRunner,
  CuratorScheduler,
  WarmSupervisorPool,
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
  /** Optional dynamic config getter (used after hot reload). */
  getConfig?: () => AppConfig;
  db: Database;
  homeDir: string;
  /** Secret values for the prompt inputs, the notice and the apply pipeline. */
  secrets: string[];
  /** Optional dynamic secret values getter (used after hot reload). */
  getSecrets?: () => string[];
  /** One fresh read-only reflector runner per reflection (AgyAcpRunner with HERALD_ROLE=reflector). */
  runnerFactory: () => AgentRunner;
  /** Optional read-only curator runner factory for automatic memory consolidation when a fact file hits its limit. */
  consolidateRunnerFactory?: () => AgentRunner;
  /** Optional shared auto-consolidator override (primarily for deterministic tests). */
  autoConsolidator?: MemoryAutoConsolidator;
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
  const autoConsolidator =
    args.autoConsolidator ??
    (args.consolidateRunnerFactory !== undefined
      ? createRunnerAutoConsolidator({ runnerFactory: args.consolidateRunnerFactory })
      : undefined);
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
        const config = args.getConfig?.() ?? args.config;
        const secrets = args.getSecrets?.() ?? args.secrets;
        const skills = config.skills;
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
            config,
            db: args.db,
            secrets,
            runner,
            signal: controller.signal,
            notify: args.notify,
            autoConsolidator,
            log,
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

/** Deterministic JSON serialization (sorted object keys, undefined keys omitted) for config fingerprinting. */
function stableStringify(value: unknown): string {
  if (Array.isArray(value)) {
    return `[${value.map((item) => (item === undefined ? "null" : stableStringify(item))).join(",")}]`;
  }
  if (value !== null && typeof value === "object") {
    const entries = Object.entries(value as Record<string, unknown>)
      .filter(([, item]) => item !== undefined)
      .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
    return `{${entries.map(([key, item]) => `${JSON.stringify(key)}:${stableStringify(item)}`).join(",")}}`;
  }
  return JSON.stringify(value) ?? "null";
}

function fingerprintValue(value: unknown): string {
  return createHash("sha256").update(stableStringify(value)).digest("hex");
}

function fingerprintConfigSnapshot(config: AppConfig, secrets: Record<string, string>): string {
  return fingerprintValue({ config, secrets });
}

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

/**
 * Atomically persists a permission rule into `<homeDir>/config.json` at
 * project level (when `projectSlug` matches a configured project) or at
 * profile level (`guardrails`). Deduplicates array entries.
 */
export function persistGuardrailRuleToConfig(
  homeDir: string,
  rule: PermissionRuleSpec,
  projectSlug?: string,
): AppConfig {
  return mutateConfig(homeDir, (root) => {
    let container: Record<string, unknown>;
    if (projectSlug !== undefined && projectSlug.length > 0 && Array.isArray(root.projects)) {
      const targetProject = root.projects.find(
        (entry): entry is Record<string, unknown> =>
          entry !== null &&
          typeof entry === "object" &&
          !Array.isArray(entry) &&
          (entry as { slug?: unknown }).slug === projectSlug,
      );
      if (targetProject !== undefined) {
        if (
          targetProject.guardrails === undefined ||
          targetProject.guardrails === null ||
          typeof targetProject.guardrails !== "object" ||
          Array.isArray(targetProject.guardrails)
        ) {
          targetProject.guardrails = {};
        }
        container = targetProject.guardrails as Record<string, unknown>;
      } else {
        if (
          root.guardrails === undefined ||
          root.guardrails === null ||
          typeof root.guardrails !== "object" ||
          Array.isArray(root.guardrails)
        ) {
          root.guardrails = {};
        }
        container = root.guardrails as Record<string, unknown>;
      }
    } else {
      if (
        root.guardrails === undefined ||
        root.guardrails === null ||
        typeof root.guardrails !== "object" ||
        Array.isArray(root.guardrails)
      ) {
        root.guardrails = {};
      }
      container = root.guardrails as Record<string, unknown>;
    }

    const pushUnique = (field: string, value: string): void => {
      const current = Array.isArray(container[field])
        ? [...(container[field] as unknown[])].filter((item): item is string => typeof item === "string")
        : [];
      if (!current.includes(value)) {
        current.push(value);
      }
      container[field] = current;
    };

    switch (rule.kind) {
      case "read_path":
        pushUnique("allowedReadPaths", rule.path);
        break;
      case "command_prefix":
        pushUnique("allowCommandPatterns", rule.pattern);
        break;
      case "mcp_tool": {
        const policy =
          container.mcpPolicy !== null &&
          typeof container.mcpPolicy === "object" &&
          !Array.isArray(container.mcpPolicy)
            ? { ...(container.mcpPolicy as Record<string, unknown>) }
            : {};
        policy[rule.key] = "allow";
        container.mcpPolicy = policy;
        break;
      }
      case "tool_name":
        pushUnique("autoAllowSafeTools", rule.name);
        break;
    }
  });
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
  const loaded = loadConfig(homeDir);
  if (loaded.config.projects.length === 0) {
    throw new ConfigError(
      `at least one project is required — run "herald project add <slug> --path <dir>" (or pass --project <slug>=<path> to "herald init")`,
    );
  }
  let liveConfig = loaded.config;
  let liveSecrets = loaded.secrets;
  let liveSecretValues = secretValuesOf(liveSecrets);
  /** Every line the daemon writes to its log (daemon.log) is secret-free. */
  const log = (message: string): void => deps.log(redactSecrets(message, liveSecretValues));
  const daemonToken = liveSecrets.DAEMON_TOKEN ?? "";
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
    enabled: liveConfig.hooks.enabled,
    timeoutSec: liveConfig.hooks.timeoutSec,
    secrets: liveSecretValues,
    log,
  });
  const fire = (event: HookEventName, payload: Record<string, unknown>): void => {
    hooks.fire(event, payload);
  };

  // b. database
  const db = deps.openDatabase(join(homeDir, "hub.db"));
  let channelsReady = false;
  let pendingLowBatteryNotice: string | null = null;
  let postNoticeRef: ((text: string) => void) | null = null;
  const emitLowBatteryNotice = (battery: BatteryStatus): void => {
    const notice = `🔋 Battery at ${battery.percent}% — paused preventSleep so the Mac can sleep safely`;
    log(notice);
    if (channelsReady && postNoticeRef !== null) {
      postNoticeRef(notice);
    } else {
      pendingLowBatteryNotice = notice;
    }
  };
  const sleepInhibitor = new SleepInhibitor({
    mode: liveConfig.runtime.preventSleep,
    lowBatterySleepPct: liveConfig.runtime.lowBatterySleepPct,
    onLowBatteryPause: emitLowBatteryNotice,
    ...(deps.readBatteryStatus !== undefined ? { readBatteryStatus: deps.readBatteryStatus } : {}),
    ...(deps.batteryPollIntervalMs !== undefined ? { batteryPollIntervalMs: deps.batteryPollIntervalMs } : {}),
    log,
  });
  const syncActiveTasksSleep = (): void => {
    try {
      sleepInhibitor.setActiveTasks(listTasks(db, { status: "in_progress" }).length);
    } catch {
      // Best-effort during teardown.
    }
  };

  // c. runner factory. The runner spawns `agy acp --stdio`; the hub model is
  // applied per session through `session/set_config_option` (the agent ignores
  // `_meta.antigravity.model`, verified live against agy 1.5.30). The hub chat
  // runner carries NO role markers — an inherited HERALD_ROLE is stripped so
  // skill writes stay reserved for the user's terminal (spec §8 "Roles").
  // Profile "hub" MCP servers are passed to HubOrchestrator below (NOT here)
  // because CronScheduler shares this runnerFactory and must receive [].
  let liveMcpCount = countEnabledMcpServers(liveConfig);
  let liveHubMcpServers = resolveMcpServersForRole({
    config: liveConfig,
    secrets: liveSecrets,
    role: "hub",
    warn: log,
  });
  log(`mcp: ${liveMcpCount} enabled server(s)`);
  const allProjectPaths = (cfg: AppConfig): string[] =>
    cfg.projects.flatMap((project) => project.paths);
  const runnerFactory = (): AgentRunner =>
    new deps.AgyAcpRunner({
      command: liveConfig.acp.command,
      guardrails: liveConfig.guardrails,
      projectPaths: allProjectPaths(liveConfig),
      hubHomeDir: homeDir,
      secretValues: liveSecretValues,
      cwd: homeDir,
      model: liveConfig.models.hub || undefined,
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
    enqueueSystemTurn?: (prompt: string, options?: { reason?: string }) => { ok: boolean; queued?: number; reason?: string };
    hasPendingSystemTurn?: boolean;
    getAvailableModels?: () => string[];
    updateConfig?: (nextConfig: AppConfig, nextMcpServers?: ReturnType<typeof resolveMcpServersForRole>) => void;
    updateSecrets?: (secrets: string[]) => void;
  } | null = null;
  // Set when teardown begins so reloads and autonomous wakes do not fire during shutdown.
  let shuttingDown = false;
  const persistGuardrailRule = (rule: PermissionRuleSpec, projectSlug?: string): void => {
    try {
      persistGuardrailRuleToConfig(homeDir, rule, projectSlug);
      const reloaded = reloadConfig();
      if (!reloaded.ok) {
        log(`permission rule saved, reload failed: ${reloaded.error}`);
      } else {
        log(`permission rule persisted (${rule.kind}${projectSlug ? `, project=${projectSlug}` : ""})`);
      }
    } catch (err) {
      log(`failed to persist permission rule: ${errorMessage(err)}`);
    }
  };

  let cachedChatDoctor: { at: number; result: DoctorResult } | null = null;
  let inFlightChatDoctor: Promise<DoctorResult> | null = null;
  const CHAT_DOCTOR_CACHE_MS = 15_000;
  const runChatDoctor = async (opts?: { force?: boolean }): Promise<string> => {
    if (!opts?.force && cachedChatDoctor !== null && Date.now() - cachedChatDoctor.at < CHAT_DOCTOR_CACHE_MS) {
      return formatDoctorChatSummary(cachedChatDoctor.result);
    }
    if (inFlightChatDoctor !== null) {
      return formatDoctorChatSummary(await inFlightChatDoctor);
    }
    const run = runDoctor({
      homeDir,
      env: process.env,
      lightweight: true,
      cachedAvailableModels: orchestratorRef?.getAvailableModels?.() ?? [],
    });
    inFlightChatDoctor = run;
    try {
      const result = await run;
      cachedChatDoctor = { at: Date.now(), result };
      return formatDoctorChatSummary(result);
    } finally {
      if (inFlightChatDoctor === run) inFlightChatDoctor = null;
    }
  };

  const activeWorkerRunners = new Map<string, { runner: AgentRunner; projectSlug: string }>();
  const mergeQueue = new RepoMergeQueue();
  let cachedUsage: ParsedUsageSnapshot | null = null;
  let inFlightUsage: Promise<ParsedUsageSnapshot> | null = null;
  let lastUsageRefreshAttemptAt = 0;
  const USAGE_CACHE_TTL_MS = 120_000;
  const USAGE_STALE_MAX_MS = 15 * 60_000;
  const USAGE_TURN_REFRESH_MIN_MS = 60_000;
  const startUsageFetch = (): Promise<ParsedUsageSnapshot> => {
    if (inFlightUsage !== null) return inFlightUsage;
    lastUsageRefreshAttemptAt = Date.now();
    const run = fetchParsedUsage({
      redact: (text) => redactSecrets(text, liveSecretValues),
    })
      .then((snap) => {
        if (snap.ok) cachedUsage = snap;
        return snap;
      })
      .finally(() => {
        if (inFlightUsage === run) inFlightUsage = null;
      });
    inFlightUsage = run;
    return run;
  };
  const refreshUsageInBackground = (): void => {
    void startUsageFetch().catch(() => {
      // Best-effort background refresh; next request retries.
    });
  };
  const shouldPrewarmUsage = deps.startWsServer === startWsServer;
  const supervisorPool = new deps.WarmSupervisorPool({
    cwd: homeDir,
    getSecrets: () => liveSecretValues,
    onLog: log,
    createRunner: (model) =>
      new deps.AgyAcpRunner({
        command: liveConfig.acp.command,
        guardrails: liveConfig.guardrails,
        permissionPolicy: "deny_all",
        secretValues: liveSecretValues,
        cwd: homeDir,
        model,
        name: "supervisor",
        env: withRoleMarkers(buildSafeAcpEnv(), { role: "judge", project: null }),
        onWarning: log,
      }),
  });

  const dispatcher = new deps.KanbanDispatcher({
    db,
    config: liveConfig,
    secrets: liveSecretValues,
    checkQuotaGate: async () => {
      const dailyBudget = liveConfig.runtime.maxTasksPerDay;
      if (dailyBudget > 0) {
        const dayStart = new Date();
        dayStart.setHours(0, 0, 0, 0);
        const startedToday = countTasksStartedSince(db, Math.floor(dayStart.getTime() / 1000));
        if (startedToday >= dailyBudget) {
          return {
            allow: false,
            reason: `daily task budget reached (${startedToday}/${dailyBudget}); increase runtime.maxTasksPerDay or wait until tomorrow`,
          };
        }
      }
      const floor = liveConfig.runtime.quotaFloorPct;
      if (floor <= 0) return { allow: true };
      if (cachedUsage === null) {
        if (shouldPrewarmUsage) refreshUsageInBackground();
        return { allow: true };
      }
      if (!cachedUsage.ok || cachedUsage.entries.length === 0) return { allow: true };
      const gemini = cachedUsage.entries.filter((e) => /gemini/i.test(e.group));
      const pool = gemini.length > 0 ? gemini : cachedUsage.entries;
      const pcts = pool.map((e) => e.remainingPercent).filter((p): p is number => typeof p === "number");
      if (pcts.length === 0) return { allow: true };
      const minPct = Math.min(...pcts);
      if (minPct < floor) {
        return { allow: false, reason: `remaining quota ${minPct}% is below quotaFloorPct (${floor}%)` };
      }
      return { allow: true };
    },
    onQuotaGateChange: (paused, reason) => {
      postNotice(
        paused
          ? `⏸ Dispatch paused: ${reason ?? "quota floor reached"}`
          : "▶ Dispatch resumed: quota and daily budget gates cleared",
      );
    },
    pipeline: async (task, opts) => {
      let cfg = liveConfig;
      let secs = liveSecrets;
      let secVals = liveSecretValues;
      const isGeneralTask = task.projectSlug === GENERAL_PROJECT_SLUG;
      let project = isGeneralTask
        ? {
            slug: GENERAL_PROJECT_SLUG,
            name: "General",
            paths: [homeDir],
            defaultBranch: "main",
            skillsRepo: "read" as const,
          }
        : cfg.projects.find((candidate) => candidate.slug === task.projectSlug);
      if (project === undefined) {
        const reloaded = reloadConfig();
        if (reloaded.ok) {
          cfg = liveConfig;
          secs = liveSecrets;
          secVals = liveSecretValues;
          project = cfg.projects.find((candidate) => candidate.slug === task.projectSlug);
        }
      }
      if (project === undefined) {
        const reason = `Unknown project slug "${task.projectSlug}" (not found in config.json even after reload)`;
        try {
          failTask(db, task.id, redactSecrets(reason, secVals), Math.floor(Date.now() / 1000));
        } catch {
          // Best-effort state transition if task was already cancelled/failed.
        }
        postNotice(`✕ Task ${task.id} failed: ${reason}`);
        return { kind: "failed", reason };
      }
      const projectGuardrails = isGeneralTask ? cfg.guardrails : mergeGuardrails(cfg.guardrails, project.guardrails);
      const groupScope = isGeneralTask
        ? { siblingPaths: [], umbrellaParent: null, allowedReadPaths: [] }
        : resolveProjectGroupScope(project, cfg.projects);
      const workerMcpServers = isGeneralTask
        ? liveHubMcpServers
        : resolveMcpServersForRole({
            config: cfg,
            secrets: secs,
            role: "worker",
            project,
            warn: log,
          });
      const judgeMcpServers = isGeneralTask
        ? []
        : resolveMcpServersForRole({
            config: cfg,
            secrets: secs,
            role: "judge",
            project,
            warn: log,
          });
      const workerModel =
        task.complexity === "complex"
          ? (cfg.models.complexWorker || cfg.models.worker || undefined)
          : (cfg.models.worker || undefined);
      const repoPath = project.paths[0];
      const taskWorktreePath =
        task.workspacePath ?? (repoPath ? join(repoPath, ".worktrees", task.id) : homeDir);
      const workerSandbox =
        !isGeneralTask && projectGuardrails.sandbox === "os" && repoPath
          ? {
              mode: "os" as const,
              workspaceRoot: taskWorktreePath,
              extraWritePaths: [join(repoPath, ".worktrees"), join(repoPath, ".git")],
              homeDir,
            }
          : undefined;
      const workerRunner = new deps.AgyAcpRunner({
        command: cfg.acp.command,
        guardrails: projectGuardrails,
        secretValues: secVals,
        cwd: task.workspacePath ?? homeDir,
        workspaceRoot: task.workspacePath ?? undefined,
        projectPaths: allProjectPaths(cfg),
        groupReadPaths: groupScope.allowedReadPaths,
        hubHomeDir: homeDir,
        sandbox: workerSandbox,
        model: workerModel,
        name: "worker",
        env: withRoleMarkers(buildSafeAcpEnv(), { role: "worker", project: isGeneralTask ? null : task.projectSlug }),
        onWarning: log,
      });
      const judgeRunner = new deps.AgyAcpRunner({
        command: cfg.acp.command,
        guardrails: projectGuardrails,
        permissionPolicy: "read_only",
        secretValues: secVals,
        cwd: task.workspacePath ?? homeDir,
        workspaceRoot: task.workspacePath ?? undefined,
        groupReadPaths: groupScope.allowedReadPaths,
        hubHomeDir: homeDir,
        model: cfg.models.judge || undefined,
        name: "judge",
        env: withRoleMarkers(buildSafeAcpEnv(), { role: "judge", project: null }),
        onWarning: log,
      });
      activeWorkerRunners.set(task.id, { runner: workerRunner, projectSlug: task.projectSlug });
      try {
        return await runTaskPipeline(
          {
            homeDir,
            db,
            config: cfg,
            secrets: secVals,
            runner: workerRunner,
            judgeRunner,
            mcpServers: workerMcpServers,
            judgeMcpServers,
            approvals: dispatcher.approvals,
            project,
            workspaceKind: isGeneralTask ? "none" : undefined,
            fallbackModels: cfg.models.workerFallback,
            mergeQueue,
            integratorRunnerFactory: isGeneralTask
              ? undefined
              : () =>
                  new deps.AgyAcpRunner({
                    command: cfg.acp.command,
                    guardrails: projectGuardrails,
                    secretValues: secVals,
                    cwd: taskWorktreePath,
                    workspaceRoot: taskWorktreePath,
                    projectPaths: allProjectPaths(cfg),
                    groupReadPaths: groupScope.allowedReadPaths,
                    hubHomeDir: homeDir,
                    sandbox: workerSandbox,
                    model: workerModel,
                    name: "integrator",
                    env: withRoleMarkers(buildSafeAcpEnv(), {
                      role: "integrator",
                      project: task.projectSlug,
                    }),
                    onWarning: log,
                  }),
            notify: (text, _taskId, message, options) => postNotice(text, message, options?.excludeSource),
            onActivity: (activity) => dispatcher.recordActivity(activity),
            onLog: log,
            onPersistRule: persistGuardrailRule,
            supervisor: (t, req, signal) => {
              const curCfg = liveConfig;
              const curProject =
                curCfg.projects.find((candidate) => candidate.slug === t.projectSlug);
              const curGuardrails = curProject
                ? mergeGuardrails(curCfg.guardrails, curProject.guardrails)
                : curCfg.guardrails;
              const supervisorModel =
                curGuardrails.supervisor.model ||
                curCfg.models.reflector ||
                curCfg.models.curator ||
                curCfg.models.hub ||
                curCfg.models.judge ||
                undefined;
              return supervisorPool.evaluate({
                model: supervisorModel,
                timeoutMs: curGuardrails.supervisor.timeoutSec * 1000,
                signal,
                request: {
                  taskId: t.id,
                  taskTitle: t.title,
                  taskBody: t.body,
                  projectSlug: t.projectSlug,
                  sessionId: req.sessionId,
                  toolTitle: req.title,
                  toolKind: req.kind,
                  reason: req.reason,
                  preview: req.preview,
                },
              });
            },
          },
          task,
          opts,
        );
      } finally {
        activeWorkerRunners.delete(task.id);
        supervisorPool.clearTask(task.id);
        await Promise.allSettled([workerRunner.close(), judgeRunner.close()]);
      }
    },
  });

  // g. dispatcher events -> hub chat (terminal, Web UI, Telegram). Falls back
  // to direct Telegram sendNotice when a fake orchestrator lacks
  // postSystemMessage. approval_needed is NOT forwarded here: the orchestrator
  // re-emits dispatcher approvals to its listeners and TelegramChannel already
  // subscribes to the hub, so forwarding directly would prompt the user twice.
  const postNotice = (text: string, message?: StoredMessage, excludeSource?: HubSource): void => {
    if (message !== undefined && typeof orchestratorRef?.publishMessage === "function") {
      orchestratorRef.publishMessage(message, excludeSource);
    } else if (typeof orchestratorRef?.postSystemMessage === "function") {
      orchestratorRef.postSystemMessage(text, excludeSource !== undefined ? { excludeSource } : undefined);
    } else if (excludeSource !== "telegram") {
      void telegram?.sendNotice(text);
    }
  };
  postNoticeRef = (text) => postNotice(text);

  // g2. reflector hook (spec §7.4, Task 16): every finished / failed /
  // blocked task (per skills.reflectOn) gets one fire-and-forget reflection
  // in its own read-only session — a dedicated runner with the reflector
  // model, the hub home as cwd and HERALD_ROLE=reflector (skill writes are
  // reserved for the hub session; the hook applies lessons itself through the
  // pipeline). Built here so the dispatcher listener below can stay sync.
  const reflectionHook = createReflectionHook({
    config: liveConfig,
    getConfig: () => liveConfig,
    db,
    homeDir,
    secrets: liveSecretValues,
    getSecrets: () => liveSecretValues,
    runnerFactory: () =>
      new deps.AgyAcpRunner({
        command: liveConfig.acp.command,
        guardrails: liveConfig.guardrails,
        secretValues: liveSecretValues,
        cwd: homeDir,
        model: liveConfig.models.reflector || undefined,
        name: "reflector",
        env: withRoleMarkers(buildSafeAcpEnv(), { role: "reflector", project: null }),
        onWarning: log,
      }),
    consolidateRunnerFactory: () =>
      new deps.AgyAcpRunner({
        command: liveConfig.acp.command,
        guardrails: liveConfig.guardrails,
        permissionPolicy: "deny_all",
        secretValues: liveSecretValues,
        cwd: homeDir,
        model: liveConfig.models.curator || undefined,
        name: "curator",
        env: withRoleMarkers(buildSafeAcpEnv(), { role: "curator", project: null }),
        onWarning: log,
      }),
    notify: (text, message) => postNotice(text, message),
    onSkillEvent: fire,
    log,
  });

  const announcedWaves = new Set<string>();
  const coordinatorWake = new CoordinatorWakeController({
    getWakeOn: () => liveConfig.hub.wakeOn,
    getSecrets: () => liveSecretValues,
    enqueueTurn: (prompt, opts) => {
      if (shuttingDown) return { ok: false, reason: "shutting_down" };
      if (typeof orchestratorRef?.enqueueSystemTurn !== "function") {
        return { ok: false, reason: "unsupported" };
      }
      return orchestratorRef.enqueueSystemTurn(prompt, opts);
    },
    isHubBusyWithSystemWake: () => orchestratorRef?.hasPendingSystemTurn === true,
    onSuppressed: (msg) => postNotice(`⚠ ${msg}`),
    log,
    ...(deps.coordinatorWake ?? {}),
  });
  const desktopNotifier = new DesktopNotifier({
    isEnabled: () => liveConfig.notifications.desktop && process.env.HERALD_DISABLE_DESKTOP_NOTIFY !== "1",
  });
  const resolveWebhookUrls = (cfg: AppConfig, secs: Record<string, string>) => ({
    slackWebhookUrl: cfg.notifications.slackWebhookUrl ?? (secs.SLACK_WEBHOOK_URL?.trim() || undefined),
    discordWebhookUrl: cfg.notifications.discordWebhookUrl ?? (secs.DISCORD_WEBHOOK_URL?.trim() || undefined),
  });
  const initialWebhooks = resolveWebhookUrls(liveConfig, liveSecrets);
  const webhookNotifier = new WebhookNotifier({
    slackWebhookUrl: initialWebhooks.slackWebhookUrl,
    discordWebhookUrl: initialWebhooks.discordWebhookUrl,
    events: liveConfig.notifications.webhookEvents,
    secrets: liveSecretValues,
    log,
  });
  const runningVersion = deps.version ?? CLI_VERSION;
  let cachedUpdate: UpdateCheckResult | null = null;
  if (process.env.HERALD_DISABLE_UPDATE_CHECK !== "1") {
    void checkForUpdate({ currentVersion: runningVersion, db })
      .then((res) => {
        if (res && res.updateAvailable) {
          cachedUpdate = res;
          log(`update available: v${res.current} -> v${res.latest}`);
        }
      })
      .catch(() => {});
  }

  const checkDaemonUpdate = async (): Promise<UpdateCheckResult | null> => {
    const res = await checkForUpdate({ currentVersion: runningVersion, db, force: true });
    if (res) {
      cachedUpdate = res.updateAvailable ? res : null;
    }
    return res;
  };

  let upgradeInFlight = false;
  const performDaemonUpgrade = async (
    reqOpts: DaemonUpgradeRequest & { deferTrigger?: boolean } = {},
  ): Promise<DaemonUpgradeResponse & { triggerRestart?: () => void }> => {
    if (upgradeInFlight) {
      return {
        ok: false,
        status: "error",
        method: "standalone",
        current: runningVersion,
        alreadyInProgress: true,
        message: "An upgrade is already in progress.",
      };
    }
    upgradeInFlight = true;
    let keepLockedForRestart = false;
    try {
      const runner = deps.runUpgradeImpl ?? defaultRunUpgrade;
      const res = await runner({
        currentVersion: runningVersion,
        targetVersion: reqOpts.targetVersion,
        homeDir,
        dryRun: reqOpts.dryRun,
        checkOnly: reqOpts.checkOnly,
        force: reqOpts.force,
        noRestart: true,
        secrets: liveSecretValues,
      });
      if (res.status === "upgraded" && !reqOpts.noRestart) {
        const toVersion = res.target ?? res.latest ?? res.current;
        writeUpgradePendingReceipt(homeDir, {
          fromVersion: res.current,
          toVersion,
        });
        const delayMs = deps.upgradeRestartDelayMs ?? DEFAULT_DEFERRED_RESTART_DELAY_MS;
        const schedulerFn = deps.scheduleDeferredRestart ?? scheduleDeferredServiceRestart;
        let triggered = false;
        const triggerRestart = (): void => {
          if (triggered) return;
          triggered = true;
          schedulerFn({
            homeDir,
            profile: liveConfig.profile,
            osHomeDir: deps.osHomeDir ?? process.env.HOME ?? homedir(),
            method: res.method,
            delayMs,
            log,
          });
        };
        keepLockedForRestart = true;
        if (!reqOpts.deferTrigger) {
          triggerRestart();
        }
        return {
          ...res,
          restarted: false,
          restartScheduled: true,
          restartDelayMs: delayMs,
          ...(reqOpts.deferTrigger ? { triggerRestart } : {}),
        };
      }
      return { ...res, restartScheduled: false };
    } finally {
      if (!keepLockedForRestart) {
        upgradeInFlight = false;
      }
    }
  };

  dispatcher.onEvent = (event: DispatcherEvent) => {
    if (event.type === "recovered") {
      syncActiveTasksSleep();
      fire("task_recovered", buildTaskRecoveredPayload(event.tasks));
      postNotice(event.message?.content ?? `Recovered ${event.tasks.length} interrupted task(s) -> ready`, event.message);
    } else if (event.type === "task_started") {
      syncActiveTasksSleep();
      fire("task_started", buildTaskStartedPayload(event.task));
      postNotice(`▶ Task ${event.task.id} started (${event.task.projectSlug}): ${event.task.title}`);
      telegram?.onTaskStarted?.(event.task);
    } else if (event.type === "task_finished") {
      syncActiveTasksSleep();
      fire("task_finished", buildTaskFinishedPayload(event.task, event.outcome));
      const outcomeKind =
        event.outcome && !Array.isArray(event.outcome) && typeof (event.outcome as { kind?: unknown }).kind === "string"
          ? (event.outcome as { kind: string }).kind
          : undefined;
      if (event.outcome && !Array.isArray(event.outcome)) {
        const outcome = event.outcome as { kind?: string; reason?: string; summary?: string };
        if (outcome.kind === "done") {
          void desktopNotifier.notify(
            `done:${event.task.id}`,
            `Herald · Done (${event.task.projectSlug})`,
            event.task.title,
          );
          void webhookNotifier.notify({
            kind: "done",
            title: `Task ${event.task.id} done (${event.task.projectSlug}): ${event.task.title}`,
            body: event.task.resultSummary ?? event.task.title,
            projectSlug: event.task.projectSlug,
            taskId: event.task.id,
            branchName: event.task.branchName,
            prUrl: event.task.prUrl,
          });
          if (!shuttingDown && event.task.status === "done" && event.task.waveId === null) {
            coordinatorWake.notify({
              kind: "task_done",
              taskId: event.task.id,
              projectSlug: event.task.projectSlug,
              title: event.task.title,
              summary: event.task.resultSummary ?? outcome.summary ?? null,
              branchName: event.task.branchName,
              prUrl: event.task.prUrl,
              waveId: event.task.waveId,
            });
          }
        } else if (outcome.kind === "failed") {
          void desktopNotifier.notify(
            `failed:${event.task.id}`,
            `Herald · Failed (${event.task.projectSlug})`,
            event.task.title,
          );
          void webhookNotifier.notify({
            kind: "failed",
            title: `Task ${event.task.id} failed (${event.task.projectSlug}): ${event.task.title}`,
            body: event.task.errorText ?? event.task.resultSummary ?? "Task failed",
            projectSlug: event.task.projectSlug,
            taskId: event.task.id,
            branchName: event.task.branchName,
          });
          if (!shuttingDown && event.task.status === "failed") {
            coordinatorWake.notify({
              kind: "task_failed",
              taskId: event.task.id,
              projectSlug: event.task.projectSlug,
              title: event.task.title,
              errorText: event.task.errorText ?? outcome.reason ?? null,
              waveId: event.task.waveId,
            });
          }
        } else if (outcome.kind === "blocked") {
          const question = event.task.resultSummary;
          void desktopNotifier.notify(
            `blocked:${event.task.id}`,
            `Herald · Blocked (${event.task.projectSlug})`,
            `${event.task.title}: ${question ?? "needs input"}`,
          );
          void webhookNotifier.notify({
            kind: "blocked",
            title: `Task ${event.task.id} blocked (${event.task.projectSlug}): ${event.task.title}`,
            body: question ?? "Needs input",
            projectSlug: event.task.projectSlug,
            taskId: event.task.id,
            branchName: event.task.branchName,
          });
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
          if (!shuttingDown && event.task.status === "blocked") {
            coordinatorWake.notify({
              kind: "task_blocked",
              taskId: event.task.id,
              projectSlug: event.task.projectSlug,
              title: event.task.title,
              question,
              waveId: event.task.waveId,
            });
          }
        } else if (
          outcome.kind === "stopped" &&
          outcome.reason === "blocked" &&
          event.task.status === "blocked" &&
          !shuttingDown
        ) {
          // Worker called `herald task block` during its turn.
          coordinatorWake.notify({
            kind: "task_blocked",
            taskId: event.task.id,
            projectSlug: event.task.projectSlug,
            title: event.task.title,
            question: event.task.resultSummary,
            waveId: event.task.waveId,
          });
        }
      }
      // Fire-and-forget: returns immediately, the listener never blocks.
      let waveJustFinished = false;
      if (event.task.waveId && !announcedWaves.has(event.task.waveId)) {
        const waveSummary = getWaveSummary(db, event.task.waveId);
        if (waveSummary.finished) {
          waveJustFinished = true;
          announcedWaves.add(event.task.waveId);
          telegram?.onWaveFinished?.(waveSummary);
          const msg = `🏁 Wave ${waveSummary.waveId} finished: ${waveSummary.counts.done} done, ${waveSummary.counts.failed} failed, ${waveSummary.counts.cancelled} cancelled`;
          postNotice(msg);
          void desktopNotifier.notify(`wave:${waveSummary.waveId}`, `Herald · Wave ${waveSummary.waveId}`, msg);
          void webhookNotifier.notify({
            kind: "wave",
            title: `Wave ${waveSummary.waveId} finished`,
            body: msg,
          });
          if (!shuttingDown && event.task.status !== "cancelled") {
            coordinatorWake.notify({
              kind: "wave_finished",
              waveId: waveSummary.waveId,
              counts: {
                done: waveSummary.counts.done,
                failed: waveSummary.counts.failed,
                cancelled: waveSummary.counts.cancelled,
                total: waveSummary.total,
              },
            });
          }
        }
      }
      if (!waveJustFinished) {
        telegram?.onTaskFinished?.(event.task, outcomeKind);
      }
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
  const reloadDebounceMs = Math.max(0, deps.reloadDebounceMs ?? DEFAULT_RELOAD_DEBOUNCE_MS);
  let appliedConfigFingerprint = fingerprintConfigSnapshot(liveConfig, liveSecrets);
  let flushedConfigFingerprint = appliedConfigFingerprint;
  let appliedCronFingerprint: string | null =
    liveConfig.cronJobs.length === 0 ? fingerprintValue(liveConfig.cronJobs) : null;
  let reloadSideEffectsTimer: ReturnType<typeof setTimeout> | null = null;
  let pendingReloadCount = 0;
  let lastAppliedCronCount = liveConfig.cronJobs.length;
  const clearReloadSideEffectsTimer = (): void => {
    if (reloadSideEffectsTimer !== null) {
      clearTimeout(reloadSideEffectsTimer);
      reloadSideEffectsTimer = null;
    }
    pendingReloadCount = 0;
  };
  const scheduleReloadSideEffects = (): void => {
    if (reloadSideEffectsTimer !== null) {
      clearTimeout(reloadSideEffectsTimer);
      reloadSideEffectsTimer = null;
    }
    if (shuttingDown) {
      pendingReloadCount = 0;
      return;
    }
    if (appliedConfigFingerprint === flushedConfigFingerprint) {
      pendingReloadCount = 0;
      return;
    }
    pendingReloadCount += 1;
    reloadSideEffectsTimer = setTimeout(() => {
      reloadSideEffectsTimer = null;
      if (shuttingDown) {
        pendingReloadCount = 0;
        return;
      }
      if (appliedConfigFingerprint === flushedConfigFingerprint) {
        pendingReloadCount = 0;
        return;
      }
      const coalesced = pendingReloadCount;
      pendingReloadCount = 0;
      flushedConfigFingerprint = appliedConfigFingerprint;
      void supervisorPool.reset();
      const suffix = coalesced > 1 ? ` (coalesced ${coalesced} reloads)` : "";
      log(
        `config reloaded: projects=${liveConfig.projects.length} mcp=${liveMcpCount} cron=${lastAppliedCronCount}${suffix}`,
      );
    }, reloadDebounceMs);
    reloadSideEffectsTimer.unref?.();
  };
  const buildSchedulerDeps = (
    overrideConfig?: AppConfig,
    overrideSecrets?: string[],
  ): CronSchedulerDeps => {
    const base = buildCronSchedulerDeps({
      config: overrideConfig ?? liveConfig,
      db,
      secrets: overrideSecrets ?? liveSecretValues,
      runnerFactory,
      chat: orchestrator,
      cwd: homeDir,
      homeDir,
      log,
      onJobFired: (info) => fire("cron_fired", buildCronFiredPayload(info)),
    });
    return {
      ...base,
      // Always read liveConfig at session start so hot reloads reach future ticks.
      systemPromptAppend: () => buildCronSystemPromptAppend(liveConfig, homeDir, log),
    };
  };
  const applyCronJobs = (
    jobs: AppConfig["cronJobs"],
    overrideConfig?: AppConfig,
    overrideSecrets?: string[],
  ): CronReloadResult => {
    if (shuttingDown) return { ok: false, error: "daemon is shutting down" };
    if (scheduler !== null) {
      try {
        const result: CronReloadResult = { ok: true, count: jobs.length, ...scheduler.updateJobs(jobs) };
        appliedCronFingerprint = fingerprintValue(jobs);
        return result;
      } catch (err) {
        // An invalid list (hand edit) changes nothing in the live scheduler.
        if (err instanceof CronConfigError) return { ok: false, error: errorMessage(err) };
        throw err;
      }
    }
    if (jobs.length === 0) {
      appliedCronFingerprint = fingerprintValue(jobs);
      return { ok: true, count: 0, added: [], removed: [], updated: [] };
    }
    let nextScheduler: CronScheduler | null = null;
    try {
      nextScheduler = new deps.CronScheduler({
        ...buildSchedulerDeps(overrideConfig, overrideSecrets),
        jobs,
      });
      nextScheduler.start();
      scheduler = nextScheduler;
      appliedCronFingerprint = fingerprintValue(jobs);
      return { ok: true, count: jobs.length, added: jobs.map((job) => job.id), removed: [], updated: [] };
    } catch (err) {
      if (nextScheduler !== null) {
        void Promise.resolve(nextScheduler.stop()).catch(() => {});
      }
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

  /**
   * Unified hot reload (`POST /api/reload`): validates the new config, project
   * list, MCP resolution, and cron jobs BEFORE mutating any live state.
   *
   * Live state updates synchronously so callers see new projects/settings at
   * once; expensive side-effects (`supervisorPool.reset()`) and the summary log
   * are coalesced across bursts via a trailing-edge debounce window.
   */
  const reloadConfig = (): ConfigReloadResult => {
    if (shuttingDown) return { ok: false, error: "daemon is shutting down" };
    let next: ReturnType<typeof loadConfig>;
    try {
      next = loadConfig(homeDir);
    } catch (err) {
      return { ok: false, error: err instanceof ConfigError ? err.message : errorMessage(err) };
    }
    if (next.config.projects.length === 0) {
      return { ok: false, error: "at least one project is required" };
    }
    const nextConfigFingerprint = fingerprintConfigSnapshot(next.config, next.secrets);
    const nextCronFingerprint = fingerprintValue(next.config.cronJobs);
    const cronUnchanged =
      appliedCronFingerprint !== null &&
      nextCronFingerprint === appliedCronFingerprint &&
      (next.config.cronJobs.length === 0 || scheduler !== null);
    if (nextConfigFingerprint === appliedConfigFingerprint && cronUnchanged) {
      return {
        ok: true,
        reloaded: ["models", "projects", "mcp", "cron", "secrets"],
        mcpCount: liveMcpCount,
        projectCount: liveConfig.projects.length,
        cron: { ok: true, count: next.config.cronJobs.length, added: [], removed: [], updated: [] },
      };
    }
    const nextSecretValues = secretValuesOf(next.secrets);
    const combinedSecrets = [...new Set([...liveSecretValues, ...nextSecretValues])];
    const nextMcpCount = countEnabledMcpServers(next.config);
    const nextHubMcpServers = resolveMcpServersForRole({
      config: next.config,
      secrets: next.secrets,
      role: "hub",
      warn: (msg) => deps.log(redactSecrets(msg, combinedSecrets)),
    });
    const cronResult: CronReloadResult = cronUnchanged
      ? { ok: true, count: next.config.cronJobs.length, added: [], removed: [], updated: [] }
      : applyCronJobs(next.config.cronJobs, next.config, nextSecretValues);
    if (!cronResult.ok) {
      return { ok: false, error: cronResult.error };
    }
    liveConfig = next.config;
    liveSecrets = next.secrets;
    liveSecretValues = nextSecretValues;
    liveHubMcpServers = nextHubMcpServers;
    liveMcpCount = nextMcpCount;
    cachedChatDoctor = null;
    appliedConfigFingerprint = nextConfigFingerprint;
    lastAppliedCronCount = cronResult.count;
    orchestratorRef?.updateSecrets?.(liveSecretValues);
    orchestratorRef?.updateConfig?.(liveConfig, liveHubMcpServers);
    telegram?.updateSecrets(liveSecretValues);
    telegram?.updateVerbosity?.(liveConfig.telegram.verbosity);
    telegram?.updateLanguage?.(liveConfig.telegram.language);
    const nextWebhooks = resolveWebhookUrls(liveConfig, liveSecrets);
    webhookNotifier.updateConfig({
      slackWebhookUrl: nextWebhooks.slackWebhookUrl,
      discordWebhookUrl: nextWebhooks.discordWebhookUrl,
      events: liveConfig.notifications.webhookEvents,
      secrets: liveSecretValues,
    });
    dispatcher.updateSecrets?.(liveSecretValues);
    dispatcher.updateConfig?.(liveConfig);
    const nextProjectPaths = allProjectPaths(liveConfig);
    for (const entry of activeWorkerRunners.values()) {
      const project =
        liveConfig.projects.find((candidate) => candidate.slug === entry.projectSlug);
      const nextProjectGuardrails = project
        ? mergeGuardrails(liveConfig.guardrails, project.guardrails)
        : liveConfig.guardrails;
      const nextGroupScope = project
        ? resolveProjectGroupScope(project, liveConfig.projects)
        : { siblingPaths: [], umbrellaParent: null, allowedReadPaths: [] };
      entry.runner.updateGuardrails?.(nextProjectGuardrails);
      entry.runner.updateProjectPaths?.(nextProjectPaths);
      entry.runner.updateGroupReadPaths?.(nextGroupScope.allowedReadPaths);
    }
    scheduler?.updateSecrets?.(liveSecretValues);
    scheduler?.updateConfig?.(liveConfig);
    sleepInhibitor.setMode(liveConfig.runtime.preventSleep);
    sleepInhibitor.setLowBatterySleepPct(liveConfig.runtime.lowBatterySleepPct);
    scheduleReloadSideEffects();
    return {
      ok: true,
      reloaded: ["models", "projects", "mcp", "cron", "secrets"],
      mcpCount: liveMcpCount,
      projectCount: liveConfig.projects.length,
      cron: cronResult,
    };
  };

  const listActiveHubSkills = () => {
    try {
      if (!liveConfig.skills.enabled) return [];
      return activeSkills(loadSkillCatalog({ homeDir, config: liveConfig })).sort((a, b) =>
        a.name.localeCompare(b.name),
      );
    } catch {
      return [];
    }
  };

  // d. hub orchestrator (wraps dispatcher.onEvent, forwards approvals). The
  // skillsIndex provider is evaluated on every ensureSession so each new hub
  // session sees the current profile-tier index (spec §6.3).
  const orchestrator = new deps.HubOrchestrator({
    db,
    config: liveConfig,
    secrets: liveSecretValues,
    runnerFactory,
    cwd: homeDir,
    mcpServers: liveHubMcpServers,
    cliBinPath: "herald",
    dispatcher,
    workflowTexts,
    skillsIndex: () => renderProfileSkillsIndex({ homeDir, config: liveConfig, cliBinPath: "herald" }),
    resolveSlashSkill: (name) => {
      const needle = name.toLowerCase();
      return listActiveHubSkills().find((s) => s.name.toLowerCase() === needle) ?? null;
    },
    listSlashSkills: () =>
      listActiveHubSkills().map((s) => ({ name: s.name, description: s.description, scope: s.scope })),
    onSkillUsed: (skillId) => {
      try {
        recordUsage(homeDir, { id: skillId, type: "view", by: "user" });
      } catch {
        // Best-effort telemetry.
      }
    },
    // Persona / user / memory files (chat-ops spec §7), read on every session
    // start; truncation warnings go to the daemon log.
    loadMemoryFiles: () => loadMemoryFiles(homeDir, liveConfig),
    log,
    onHumanInput: () => coordinatorWake.onHumanInput(),
    supervisor: (req, ctx, signal) => {
      const curCfg = liveConfig;
      const curGuardrails = curCfg.guardrails;
      const supervisorModel =
        curGuardrails.supervisor.model ||
        curCfg.models.reflector ||
        curCfg.models.curator ||
        curCfg.models.hub ||
        curCfg.models.judge ||
        undefined;
      const safeTurn = redactSecrets(ctx.turnText, liveSecretValues).trim();
      const compactTitle = safeTurn.replace(/\s+/g, " ");
      const taskTitle =
        compactTitle.length === 0
          ? "Hub chat turn"
          : compactTitle.length > 160
            ? `${compactTitle.slice(0, 159)}…`
            : compactTitle;
      const taskBody =
        safeTurn.length === 0
          ? "Hub chat turn"
          : safeTurn.length > 2000
            ? `${safeTurn.slice(0, 1999)}…`
            : safeTurn;
      return supervisorPool.evaluate({
        model: supervisorModel,
        timeoutMs: curGuardrails.supervisor.timeoutSec * 1000,
        signal,
        request: {
          taskId: "hub",
          taskTitle,
          taskBody,
          projectSlug: "hub",
          sessionId: req.sessionId || ctx.sessionId,
          toolTitle: req.title,
          toolKind: req.kind,
          reason: req.reason,
          preview: req.preview,
        },
      });
    },
    onSessionReset: (sessionId) => {
      supervisorPool.clearSession(sessionId);
    },
    onPersistRule: (rule) => persistGuardrailRule(rule),
    setHubModel: (modelId: string) => {
      try {
        const next = mutateConfig(homeDir, (root) => {
          const models =
            root.models !== null && typeof root.models === "object" && !Array.isArray(root.models)
              ? { ...(root.models as Record<string, unknown>) }
              : {};
          models.hub = modelId;
          root.models = models;
        });
        liveConfig = next;
        appliedConfigFingerprint = fingerprintConfigSnapshot(liveConfig, liveSecrets);
        if (reloadSideEffectsTimer === null) {
          flushedConfigFingerprint = appliedConfigFingerprint;
        }
        orchestratorRef?.updateConfig?.(liveConfig, liveHubMcpServers);
        return { ok: true };
      } catch (err) {
        return { ok: false, error: redactSecrets(errorMessage(err), liveSecretValues) };
      }
    },
    getSleepStatus: () => sleepInhibitor.getStatus(),
    setPreventSleep: (mode: PreventSleepMode) => {
      try {
        const next = mutateConfig(homeDir, (root) => {
          const runtime =
            root.runtime !== null && typeof root.runtime === "object" && !Array.isArray(root.runtime)
              ? { ...(root.runtime as Record<string, unknown>) }
              : {};
          runtime.preventSleep = mode;
          root.runtime = runtime;
        });
        liveConfig = next;
        appliedConfigFingerprint = fingerprintConfigSnapshot(liveConfig, liveSecrets);
        if (reloadSideEffectsTimer === null) {
          flushedConfigFingerprint = appliedConfigFingerprint;
        }
        sleepInhibitor.setMode(mode);
        orchestratorRef?.updateConfig?.(liveConfig, liveHubMcpServers);
        const st = sleepInhibitor.getStatus();
        return { ok: true as const, active: st.active, backend: st.backend };
      } catch (err) {
        return { ok: false as const, error: redactSecrets(errorMessage(err), liveSecretValues) };
      }
    },
    checkUpdate: checkDaemonUpdate,
    runUpdate: (opts) => performDaemonUpgrade({ ...opts, deferTrigger: true }),
    beforeUpdateRestart: async () => {
      await telegram?.flushOutbound?.();
    },
    runRetro: (days) =>
      formatRetroChatSummary(
        analyzeRetro({
          homeDir,
          days,
          secretValues: liveSecretValues,
        }),
      ),
    runDoctor: runChatDoctor,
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
  const unsubscribeSleep = orchestrator.subscribe((event) => {
    if (event.type === "turn_started") {
      sleepInhibitor.setHubBusy(true);
    } else if (event.type === "turn_completed" || event.type === "turn_error") {
      sleepInhibitor.setHubBusy(false);
    } else if (event.type === "approval_needed") {
      fire("approval_needed", buildApprovalNeededPayload(event.approval));
      void desktopNotifier.notify(
        `approval:${event.approval.approvalId}`,
        "Herald · Approval needed",
        event.approval.title || event.approval.preview,
      );
      void webhookNotifier.notify({
        kind: "approval",
        title: `Approval needed (${event.approval.approvalId})`,
        body: event.approval.title || event.approval.preview,
        taskId: event.approval.taskId ?? undefined,
      });
    }
  });

  // d3. `daemon_started` is the first lifecycle event a hook can see: the
  // wiring above is complete and nothing has run yet (recovery below may
  // raise `task_recovered` / `task_started` / `task_finished`).
  fire("daemon_started", buildDaemonStartedPayload({ pid: process.pid, version: runningVersion, profile: liveConfig.profile }));

  // h. start the dispatcher first so recovery runs before anything else. A
  // failure here must still release the database (and the dispatcher) so the
  // startup-failure path is uniform with the rest of the wiring below.
  let recovered: Awaited<ReturnType<typeof dispatcher.start>>;
  try {
    recovered = await dispatcher.start();
  } catch (err) {
    // Same teardown as the regular path: a `daemon_started` hook may already
    // be running (it fires before this step) and must not outlive a failed start.
    shuttingDown = true;
    coordinatorWake.stop();
    clearReloadSideEffectsTimer();
    unsubscribeSleep();
    sleepInhibitor.stop();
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
  let gcStartupTimer: ReturnType<typeof setTimeout> | null = null;
  let gcIntervalTimer: ReturnType<typeof setInterval> | null = null;
  const clearGcTimers = (): void => {
    if (gcStartupTimer !== null) {
      clearTimeout(gcStartupTimer);
      gcStartupTimer = null;
    }
    if (gcIntervalTimer !== null) {
      clearInterval(gcIntervalTimer);
      gcIntervalTimer = null;
    }
  };
  const teardown = async (): Promise<void> => {
    shuttingDown = true;
    coordinatorWake.stop();
    clearGcTimers();
    clearReloadSideEffectsTimer();
    unsubscribeSleep();
    sleepInhibitor.stop();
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
      () => supervisorPool.close(),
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
    if (liveConfig.skills.enabled && liveConfig.skills.curator.enabled) {
      curatorScheduler = new deps.CuratorScheduler({
        homeDir,
        config: liveConfig,
        secrets: liveSecretValues,
        isIdle: () => dispatcher.inProgress === 0 && !dispatcher.approvals.hasPending() && reflectionHook.inFlight === 0,
        runnerFactory: () =>
          new deps.AgyAcpRunner({
            command: liveConfig.acp.command,
            guardrails: liveConfig.guardrails,
            secretValues: liveSecretValues,
            cwd: homeDir,
            model: liveConfig.models.curator || undefined,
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
    const buildMeta = () => ({
      profile: liveConfig.profile,
      version: runningVersion,
      executionMode: liveConfig.execution.mode,
      maxInProgress: liveConfig.runtime.maxInProgress,
      quotaFloorPct: liveConfig.runtime.quotaFloorPct,
      guardrailsMode: liveConfig.guardrails.mode,
      models: {
        hub: liveConfig.models.hub,
        worker: liveConfig.models.worker,
        judge: liveConfig.models.judge,
      },
      availableModels: orchestrator.getAvailableModels?.() ?? [],
      telegramEnabled: (liveSecrets.TELEGRAM_BOT_TOKEN ?? "").length > 0,
      mcpCount: liveMcpCount,
      projects: liveConfig.projects.map((project) => ({
        slug: project.slug,
        name: project.name,
        defaultBranch: project.defaultBranch,
      })),
      getSkillsCount: () => listActiveHubSkills().length,
      getSkills: () =>
        listActiveHubSkills().map((s) => ({ name: s.name, description: s.description, scope: s.scope })),
      updateAvailable:
        cachedUpdate && cachedUpdate.updateAvailable
          ? { current: cachedUpdate.current, latest: cachedUpdate.latest }
          : null,
    });
    const getUsage = async (opts?: { force?: boolean }): Promise<ParsedUsageSnapshot> => {
      if (!opts?.force && cachedUsage !== null) {
        const age = Date.now() - cachedUsage.fetchedAt;
        if (age < USAGE_CACHE_TTL_MS) {
          return { ...cachedUsage, cached: true, stale: false, refreshing: inFlightUsage !== null };
        }
        if (age < USAGE_STALE_MAX_MS) {
          refreshUsageInBackground();
          return { ...cachedUsage, cached: true, stale: true, refreshing: true };
        }
      }
      const snap = await startUsageFetch();
      return { ...snap, cached: false, stale: false, refreshing: false };
    };
    // Only pre-warm in real daemon runs (never spawn `agy usage` inside unit tests
    // that inject a fake `startWsServer`).
    if (shouldPrewarmUsage) {
      orchestrator.subscribe((event) => {
        if (
          event.type === "turn_completed" &&
          Date.now() - lastUsageRefreshAttemptAt >= USAGE_TURN_REFRESH_MIN_MS
        ) {
          refreshUsageInBackground();
        }
      });
    }

    const getTaskDiff = async (task: TaskRecord): Promise<TaskDiffSnapshot> => {
      const project =
        liveConfig.projects.find((candidate) => candidate.slug === task.projectSlug) ??
        liveConfig.projects[0];
      const defaultBranch = project?.defaultBranch ?? "main";
      if (!task.workspacePath) {
        return {
          available: false,
          reason: "no_workspace",
          branch: null,
          baseBranch: defaultBranch,
          diff: "",
          truncated: false,
          commits: [],
          dirtyFiles: [],
        };
      }
      const snap = await getTaskDiffSnapshot(task.workspacePath, defaultBranch, 120_000, liveSecretValues);
      return snap;
    };

    ws = await deps.startWsServer({
      port: liveConfig.wsPort,
      token: daemonToken,
      orchestrator,
      db,
      // Same contract as dispatcher.onError: the client already got an
      // "internal" error frame; make the cause visible in the log.
      onError: (err: unknown) => {
        log(`ws handler failed: ${errorMessage(err)}`);
      },
      reloadCron,
      reloadConfig,
      meta: buildMeta(),
      getMeta: buildMeta,
      getUsage,
      api: buildDaemonWsApi({
        homeDir,
        db,
        orchestrator,
        getConfig: () => liveConfig,
        getSecrets: () => liveSecrets,
        getSecretValues: () => liveSecretValues,
        getScheduler: () => scheduler,
        reloadConfig,
        reloadCron,
        getSleepStatus: () => sleepInhibitor.getStatus(),
        testWebhooks: () => webhookNotifier.sendTest(liveConfig.profile),
        checkForUpdate: checkDaemonUpdate,
        runUpgrade: (opts) => performDaemonUpgrade(opts),
        runnerFactory: (model, name) =>
          new deps.AgyAcpRunner({
            command: liveConfig.acp.command,
            guardrails: liveConfig.guardrails,
            permissionPolicy: "deny_all",
            secretValues: liveSecretValues,
            cwd: homeDir,
            model,
            name,
            env: withRoleMarkers(buildSafeAcpEnv(), { role: "curator", project: null }),
            onWarning: log,
          }),
      }),
      wakeDispatcher: () => dispatcher.wake(),
      getTaskActivity: (id) => dispatcher.getTaskActivity(id),
      getActiveTaskSummary: (id) => dispatcher.getActiveTaskSummary(id),
      abortTask: (id) => dispatcher.abortTask(id),
      getTaskDiff,
    });

    if (shouldPrewarmUsage) {
      refreshUsageInBackground();
    }

    // j. Telegram: only when a bot token is configured.
    if ((liveSecrets.TELEGRAM_BOT_TOKEN ?? "").length > 0) {
      try {
        telegram = new deps.TelegramChannel({
          bot: new deps.Bot(liveSecrets.TELEGRAM_BOT_TOKEN!),
          orchestrator,
          db,
          secrets: liveSecretValues,
          allowedUserIds: liveConfig.telegram.allowedUserIds,
          // Media limits and inbox dir (spec §3.3, §3.4).
          maxAttachmentBytes: liveConfig.telegram.maxAttachmentBytes,
          maxInboundBytes: liveConfig.telegram.maxInboundBytes,
          longMessages: liveConfig.telegram.longMessages,
          verbosity: liveConfig.telegram.verbosity,
          language: liveConfig.telegram.language,
          inboxDir: join(homeDir, "inbox"),
          wakeDispatcher: () => dispatcher.wake(),
          getTaskDiff,
          checkUpdate: checkDaemonUpdate,
          runUpdate: (opts) => performDaemonUpgrade({ ...opts, deferTrigger: true }),
          transcribeVoice: (filePath) =>
            transcribeAudioFile(filePath, {
              voice: liveConfig.voice,
              homeDir,
              secrets: liveSecretValues,
            }),
        });
        await telegram.start();
        for (const activeTask of listTasks(db, { status: "in_progress" })) {
          telegram.onTaskStarted?.(activeTask);
        }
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
    if (scheduler === null && liveConfig.cronJobs.length > 0) {
      try {
        scheduler = new deps.CronScheduler(buildSchedulerDeps());
        scheduler.start();
        appliedCronFingerprint = fingerprintValue(liveConfig.cronJobs);
      } catch (err) {
        if (err instanceof CronConfigError) {
          log(`cron disabled: ${errorMessage(err)}`);
          scheduler = null;
        } else {
          throw err;
        }
      }
    }

    // k2. periodic worktree GC (v0.9.0): sweeps eligible done/cancelled worktrees
    // past runtime.worktreeRetentionHours after saving their diff snapshot.
    const runWorktreeGc = (): void => {
      if (shuttingDown) return;
      const retentionHours = liveConfig.runtime.worktreeRetentionHours;
      if (retentionHours <= 0) return;
      void pruneEligibleWorktrees(db, liveConfig.projects, {
        retentionHours,
        secrets: liveSecretValues,
      })
        .then((res) => {
          if (res.pruned.length > 0) {
            log(`worktree gc: pruned ${res.pruned.length} worktree(s)`);
          }
        })
        .catch((err) => {
          log(`worktree gc failed: ${errorMessage(err)}`);
        });
    };
    gcStartupTimer = setTimeout(runWorktreeGc, 60_000);
    gcStartupTimer.unref?.();
    gcIntervalTimer = setInterval(runWorktreeGc, 6 * 3_600_000);
    gcIntervalTimer.unref?.();
  } catch (err) {
    await teardown();
    if (ws === null) {
      throw new Error(
        `cannot bind ws server on 127.0.0.1:${liveConfig.wsPort}: another herald daemon is already running for this profile? (${errorMessage(err)})`,
      );
    }
    throw err;
  }

  // l. ready line.
  const wsPort = ws?.port ?? liveConfig.wsPort;
  log(
    `herald daemon ready: profile=${liveConfig.profile} ws=http://127.0.0.1:${wsPort} ` +
      `telegram=${telegram !== null ? "on" : "off"} cron=${scheduler?.listJobs().length ?? liveConfig.cronJobs.length} jobs recovered=${recovered.length}`,
  );

  // l2. Post-restart update receipt: once WS & Telegram channels are ready,
  // consume <homeDir>/upgrade-pending.json and broadcast confirmation (or a
  // version mismatch warning) to Telegram & TUI.
  const pendingUpgrade = consumeUpgradePendingReceipt(homeDir);
  if (pendingUpgrade !== null) {
    const notice = formatUpgradeStartupNotice(pendingUpgrade, runningVersion);
    log(`upgrade receipt consumed: ${notice}`);
    postNotice(notice);
  }
  channelsReady = true;
  if (pendingLowBatteryNotice !== null) {
    const notice = pendingLowBatteryNotice;
    pendingLowBatteryNotice = null;
    postNotice(notice);
  }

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
