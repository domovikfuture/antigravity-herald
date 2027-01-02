// Live daemon Control Plane wiring (`WsApiDeps`) backing Herald Web UI v3 and
// TUI v3 interactive pickers, Memory & Skills Studio, Settings/Permissions/MCP/
// Cron management, Global Search, Doctor diagnostics, and redacted Logs.

import { randomBytes } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import * as path from "node:path";
import type { Database } from "bun:sqlite";
import {
  ConfigError,
  type AppConfig,
  type McpPermissionDecision,
  type WorktreeSetupConfig,
} from "./config";
import { mutateConfig } from "./config-store";
import { formatMcpVarStatus, mergeMcpServers } from "./acp/mcp";
import { buildSafeAcpEnv } from "./acp/env";
import { AgyAcpRunner, type AgentRunner } from "./acp/runner";
import { jobKind, formatInterval } from "./cron/manager";
import type { CronScheduler } from "./cron/scheduler";
import { runDoctor, type DoctorResult } from "./doctor";
import type { HubOrchestrator } from "./hub/orchestrator";
import type { UpdateCheckResult } from "./update-check";
import {
  DEFAULT_DEFERRED_RESTART_DELAY_MS,
  runUpgrade as defaultRunUpgrade,
  scheduleDeferredServiceRestart,
  writeUpgradePendingReceipt,
  type DeferredRestartOptions,
  type RunUpgradeOptions,
  type ScheduledDeferredRestart,
} from "./upgrade";
import {
  createProjectMemoryFile,
  isMemoryFileKind,
  isMemoryNearlyFull,
  loadMemoryFiles,
  loadProjectMemory,
  memoryContributionChars,
  memoryFilePath,
  memoryLimit,
  memoryPercentOf,
  projectMemoryPath,
  writeMemoryFileAtomic,
} from "./memory";
import { consolidateMemory, memorySkillIdFromLabel, rollbackMemoryFile, runConsolidateSession } from "./memory/consolidate";
import { redactSecrets } from "./redact";
import { inspectProjectRepo } from "./project-onboard";
import { listManagedWorktrees, pruneEligibleWorktrees } from "./kanban/worktree-gc";
import { getVoiceStatus, transcribeAudioFile } from "./stt";
import { loadFactDocuments, searchHub, type SearchKind } from "./search";
import { rollbackSkill, setSkillDisabled } from "./skills/apply";
import { pinSkill, unpinSkill } from "./skills/curator";
import { appendLedger, newLedgerId, readLedger, writeFileBackup } from "./skills/ledger";
import { withRoleMarkers } from "./skills/roles";
import { loadSkillCatalog } from "./skills/store";
import { readUsage } from "./skills/usage";
import { errorMessage } from "./util";
import { CLI_VERSION } from "./version";
import { countTasksStartedSince } from "./kanban/state";
import {
  describeConfigError,
  readDaemonLogs,
  type ConfigApiSnapshot,
  type ConfigPatchInput,
  type CronApiJob,
  type DaemonUpgradeRequest,
  type DaemonUpgradeResponse,
  type MemoryFileItem,
  type ModelRole,
  type PermissionRuleMutationInput,
  type SkillsApiSnapshot,
  type WsApiDeps,
} from "./channels/ws-api";
import type { ConfigReloadResult, CronReloadResult } from "./channels/ws-server";

export interface BuildDaemonWsApiDeps {
  homeDir: string;
  db: Database;
  orchestrator: HubOrchestrator;
  getConfig: () => AppConfig;
  getSecrets: () => Record<string, string>;
  getSecretValues: () => string[];
  getScheduler: () => CronScheduler | null;
  reloadConfig: () => ConfigReloadResult;
  reloadCron: () => CronReloadResult;
  runnerFactory?: (model: string | undefined, name: string) => AgentRunner;
  getSleepStatus?: () => { active: boolean };
  testWebhooks?: () => Promise<{ ok: true; sent: Array<"slack" | "discord"> } | { ok: false; error: string }>;
  checkForUpdate?: () => Promise<UpdateCheckResult | null>;
  /** Shared daemon upgrade handler (when wired from `src/daemon.ts`). */
  runUpgrade?: (opts?: DaemonUpgradeRequest) => Promise<DaemonUpgradeResponse>;
  /** Injectable test override for `runUpgrade` engine when `deps.runUpgrade` is not provided. */
  runUpgradeImpl?: (opts?: RunUpgradeOptions) => ReturnType<typeof defaultRunUpgrade>;
  /** Injectable test override for deferred service restart scheduling. */
  scheduleDeferredRestart?: (opts: DeferredRestartOptions) => ScheduledDeferredRestart;
  /** Optional delay override in ms for deferred restart; default 1500. */
  upgradeRestartDelayMs?: number;
  /** Optional OS home override (for launchd plist lookup in tests). */
  osHomeDir?: string;
}

function rawGuardrailsContainer(root: Record<string, unknown>, projectSlug?: string): Record<string, unknown> {
  if (projectSlug === undefined) {
    if (root.guardrails === null || typeof root.guardrails !== "object" || Array.isArray(root.guardrails)) {
      root.guardrails = {};
    }
    return root.guardrails as Record<string, unknown>;
  }
  const projects = Array.isArray(root.projects) ? (root.projects as Array<Record<string, unknown>>) : [];
  const project = projects.find((entry) => entry && typeof entry === "object" && entry.slug === projectSlug);
  if (!project) {
    throw new ConfigError(`unknown project "${projectSlug}"`);
  }
  if (project.guardrails === null || typeof project.guardrails !== "object" || Array.isArray(project.guardrails)) {
    project.guardrails = {};
  }
  return project.guardrails as Record<string, unknown>;
}

function getRawStringArray(container: Record<string, unknown>, field: string): string[] {
  const val = container[field];
  if (!Array.isArray(val)) return [];
  return val.filter((item): item is string => typeof item === "string");
}

function mcpSummary(entry: AppConfig["mcpServers"][number]): string {
  if (entry.type === "stdio") {
    return [entry.command, ...entry.args].join(" ");
  }
  return entry.url;
}

export function buildDaemonWsApi(deps: BuildDaemonWsApiDeps): WsApiDeps {
  const { homeDir, db, orchestrator } = deps;

  const getConfigSnapshot = (): ConfigApiSnapshot => {
    const cfg = deps.getConfig();
    const secrets = deps.getSecrets();
    const secretVals = deps.getSecretValues();
    const mcpServers: ConfigApiSnapshot["mcpServers"] = [];

    for (const s of cfg.mcpServers) {
      mcpServers.push({
        name: s.name,
        transport: s.type,
        enabled: s.enabled,
        roles: [...s.roles],
        projectSlug: null,
        summary: redactSecrets(mcpSummary(s), secretVals),
        vars: formatMcpVarStatus(s, secrets),
      });
    }
    for (const p of cfg.projects) {
      for (const s of p.mcpServers ?? []) {
        mcpServers.push({
          name: s.name,
          transport: s.type,
          enabled: s.enabled,
          roles: [...s.roles],
          projectSlug: p.slug,
          summary: redactSecrets(mcpSummary(s), secretVals),
          vars: formatMcpVarStatus(s, secrets),
        });
      }
    }

    const dayStart = new Date();
    dayStart.setHours(0, 0, 0, 0);
    const tasksStartedToday = countTasksStartedSince(deps.db, Math.floor(dayStart.getTime() / 1000));
    const slackConfigured = Boolean(cfg.notifications.slackWebhookUrl ?? secrets.SLACK_WEBHOOK_URL?.trim());
    const discordConfigured = Boolean(cfg.notifications.discordWebhookUrl ?? secrets.DISCORD_WEBHOOK_URL?.trim());

    return {
      profile: cfg.profile,
      version: CLI_VERSION,
      executionMode: cfg.execution.mode,
      runtime: {
        maxInProgress: cfg.runtime.maxInProgress,
        maxTasksPerDay: cfg.runtime.maxTasksPerDay,
        tasksStartedToday,
        quotaFloorPct: cfg.runtime.quotaFloorPct,
        preventSleep: cfg.runtime.preventSleep,
        sleepInhibitorActive: deps.getSleepStatus?.().active ?? false,
        worktreeRetentionHours: cfg.runtime.worktreeRetentionHours,
      },
      models: { ...cfg.models },
      availableModels: orchestrator.getAvailableModels?.() ?? [],
      notifications: {
        desktop: cfg.notifications.desktop,
        slackConfigured,
        discordConfigured,
        webhookEvents: [...cfg.notifications.webhookEvents],
      },
      guardrails: {
        ...cfg.guardrails,
        autoAllowSafeTools: [...cfg.guardrails.autoAllowSafeTools],
        allowedReadPaths: [...cfg.guardrails.allowedReadPaths],
        allowCommandPatterns: [...cfg.guardrails.allowCommandPatterns],
        mcpPolicy: { ...cfg.guardrails.mcpPolicy },
        requireApprovalPatterns: [...cfg.guardrails.requireApprovalPatterns],
        denyPatterns: [...cfg.guardrails.denyPatterns],
      },
      projects: cfg.projects.map((p) => ({
        slug: p.slug,
        name: p.name,
        defaultBranch: p.defaultBranch,
        ...(p.group !== undefined ? { group: p.group } : {}),
        paths: [...p.paths],
        ...(p.guardrails !== undefined ? { guardrails: p.guardrails } : {}),
        ...(p.worktreeSetup !== undefined
          ? {
              worktreeSetup: {
                symlinkFiles: [...p.worktreeSetup.symlinkFiles],
                setupCommand: p.worktreeSetup.setupCommand ?? "",
                timeoutSec: p.worktreeSetup.timeoutSec,
              },
            }
          : {}),
        prMode: p.prMode ?? "none",
        ...(p.prCommand !== undefined ? { prCommand: p.prCommand } : {}),
      })),
      mcpServers,
      skillsEnabled: cfg.skills.enabled,
      voice: {
        enabled: cfg.voice.enabled,
        language: cfg.voice.language ?? null,
        model: cfg.voice.model ?? null,
        initialPrompt: cfg.voice.initialPrompt ?? null,
      },
    };
  };

  const patchConfig = async (
    patch: ConfigPatchInput,
  ): Promise<{ ok: true; config: ConfigApiSnapshot; reload: ConfigReloadResult; liveModelApplied?: boolean } | { ok: false; error: string }> => {
    try {
      let liveModelApplied: boolean | undefined;
      if (patch.models?.hub !== undefined) {
        const currentHub = deps.getConfig().models.hub;
        if (patch.models.hub !== currentHub && typeof orchestrator.applyLiveHubModel === "function") {
          const live = await orchestrator.applyLiveHubModel(patch.models.hub);
          if (!live.ok) {
            return { ok: false, error: live.reason === "hub_busy" ? "Cannot switch hub model while a turn is running." : (live.reason ?? "Failed to switch hub model") };
          }
          liveModelApplied = live.applied;
        }
      }

      mutateConfig(homeDir, (root) => {
        if (patch.executionMode !== undefined) {
          const exec =
            root.execution !== null && typeof root.execution === "object" && !Array.isArray(root.execution)
              ? { ...(root.execution as Record<string, unknown>) }
              : {};
          exec.mode = patch.executionMode;
          root.execution = exec;
        }
        if (
          patch.maxInProgress !== undefined ||
          patch.maxTasksPerDay !== undefined ||
          patch.quotaFloorPct !== undefined ||
          patch.preventSleep !== undefined ||
          patch.worktreeRetentionHours !== undefined
        ) {
          const runtime =
            root.runtime !== null && typeof root.runtime === "object" && !Array.isArray(root.runtime)
              ? { ...(root.runtime as Record<string, unknown>) }
              : {};
          if (patch.maxInProgress !== undefined) runtime.maxInProgress = patch.maxInProgress;
          if (patch.maxTasksPerDay !== undefined) runtime.maxTasksPerDay = patch.maxTasksPerDay;
          if (patch.quotaFloorPct !== undefined) runtime.quotaFloorPct = patch.quotaFloorPct;
          if (patch.preventSleep !== undefined) runtime.preventSleep = patch.preventSleep;
          if (patch.worktreeRetentionHours !== undefined) {
            runtime.worktreeRetentionHours = patch.worktreeRetentionHours;
          }
          root.runtime = runtime;
        }
        if ((patch.prMode !== undefined || patch.prCommand !== undefined) && patch.projectSlug) {
          const projects = Array.isArray(root.projects)
            ? (root.projects as Array<Record<string, unknown>>)
            : [];
          const proj = projects.find((entry) => entry && typeof entry === "object" && entry.slug === patch.projectSlug);
          if (!proj) throw new ConfigError(`unknown project "${patch.projectSlug}"`);
          if (patch.prMode !== undefined) proj.prMode = patch.prMode;
          if (patch.prCommand !== undefined) {
            if (patch.prCommand === null) delete proj.prCommand;
            else proj.prCommand = patch.prCommand;
          }
        }
        if (patch.workerFallback !== undefined) {
          const models =
            root.models !== null && typeof root.models === "object" && !Array.isArray(root.models)
              ? { ...(root.models as Record<string, unknown>) }
              : {};
          models.workerFallback = patch.workerFallback;
          root.models = models;
        }
        if (patch.desktopNotifications !== undefined) {
          const notifications =
            root.notifications !== null && typeof root.notifications === "object" && !Array.isArray(root.notifications)
              ? { ...(root.notifications as Record<string, unknown>) }
              : {};
          notifications.desktop = patch.desktopNotifications;
          root.notifications = notifications;
        }
        if (patch.webhookEvents !== undefined) {
          const notifications =
            root.notifications !== null && typeof root.notifications === "object" && !Array.isArray(root.notifications)
              ? { ...(root.notifications as Record<string, unknown>) }
              : {};
          notifications.webhookEvents = [...patch.webhookEvents];
          root.notifications = notifications;
        }
        if (patch.guardrailsMode !== undefined) {
          const container = rawGuardrailsContainer(root, patch.projectSlug);
          container.mode = patch.guardrailsMode;
        }
        if (patch.guardrailsSandbox !== undefined) {
          const container = rawGuardrailsContainer(root, patch.projectSlug);
          container.sandbox = patch.guardrailsSandbox;
        }
        if (patch.models !== undefined) {
          const models =
            root.models !== null && typeof root.models === "object" && !Array.isArray(root.models)
              ? { ...(root.models as Record<string, unknown>) }
              : {};
          for (const [role, value] of Object.entries(patch.models) as Array<[ModelRole, string]>) {
            models[role] = value;
          }
          root.models = models;
        }
        if (patch.voice !== undefined) {
          const voice =
            root.voice !== null && typeof root.voice === "object" && !Array.isArray(root.voice)
              ? { ...(root.voice as Record<string, unknown>) }
              : {};
          if (patch.voice.language !== undefined) {
            if (patch.voice.language === null || patch.voice.language.trim() === "") delete voice.language;
            else voice.language = patch.voice.language.trim().toLowerCase();
          }
          if (patch.voice.model !== undefined) {
            if (patch.voice.model === null || patch.voice.model.trim() === "") delete voice.model;
            else voice.model = patch.voice.model.trim();
          }
          if (patch.voice.initialPrompt !== undefined) {
            if (patch.voice.initialPrompt === null || patch.voice.initialPrompt.trim() === "") {
              delete voice.initialPrompt;
            } else {
              voice.initialPrompt = patch.voice.initialPrompt.trim();
            }
          }
          root.voice = voice;
        }
      });

      const reload = deps.reloadConfig();
      if (!reload.ok) {
        return { ok: false, error: reload.error };
      }
      return { ok: true, config: getConfigSnapshot(), reload, liveModelApplied };
    } catch (err) {
      return { ok: false, error: describeConfigError(err) };
    }
  };

  const mutatePermissionRule = (
    op: "add" | "remove",
    input: PermissionRuleMutationInput,
  ): { ok: true; config: ConfigApiSnapshot; reload: ConfigReloadResult } | { ok: false; error: string } => {
    try {
      mutateConfig(homeDir, (root) => {
        const container = rawGuardrailsContainer(root, input.projectSlug);
        if (input.kind === "allowedReadPaths") {
          const target = (input.value ?? "").trim();
          if (target.length === 0) throw new ConfigError("path is required");
          const current = getRawStringArray(container, "allowedReadPaths");
          if (op === "add") {
            if (!current.includes(target)) container.allowedReadPaths = [...current, target];
          } else {
            if (!current.includes(target)) throw new ConfigError(`allowed read path "${target}" not found`);
            container.allowedReadPaths = current.filter((item) => item !== target);
          }
        } else if (input.kind === "allowCommandPatterns") {
          const regex = (input.value ?? "").trim();
          if (regex.length === 0) throw new ConfigError("regex pattern is required");
          if (op === "add") {
            try {
              new RegExp(regex);
            } catch (err) {
              throw new ConfigError(`invalid regex "${regex}": ${errorMessage(err)}`);
            }
          }
          const current = getRawStringArray(container, "allowCommandPatterns");
          if (op === "add") {
            if (!current.includes(regex)) container.allowCommandPatterns = [...current, regex];
          } else {
            if (!current.includes(regex)) throw new ConfigError(`command pattern "${regex}" not found`);
            container.allowCommandPatterns = current.filter((item) => item !== regex);
          }
        } else {
          const key = (input.key ?? "").trim();
          if (key.length === 0) throw new ConfigError("mcpPolicy key is required");
          const current =
            container.mcpPolicy !== null && typeof container.mcpPolicy === "object" && !Array.isArray(container.mcpPolicy)
              ? { ...(container.mcpPolicy as Record<string, unknown>) }
              : {};
          if (op === "add") {
            if (input.decision !== "allow" && input.decision !== "ask" && input.decision !== "deny") {
              throw new ConfigError("decision must be allow, ask, or deny");
            }
            current[key] = input.decision as McpPermissionDecision;
          } else {
            if (!(key in current)) throw new ConfigError(`mcpPolicy key "${key}" not found`);
            delete current[key];
          }
          container.mcpPolicy = current;
        }
      });
      const reload = deps.reloadConfig();
      if (!reload.ok) return { ok: false, error: reload.error };
      return { ok: true, config: getConfigSnapshot(), reload };
    } catch (err) {
      return { ok: false, error: describeConfigError(err) };
    }
  };

  const toggleMcpServer = (
    name: string,
    enabled: boolean,
    projectSlug?: string,
  ): { ok: true; config: ConfigApiSnapshot; reload: ConfigReloadResult } | { ok: false; error: string } => {
    try {
      mutateConfig(homeDir, (root) => {
        if (projectSlug === undefined) {
          const list = Array.isArray(root.mcpServers) ? (root.mcpServers as Array<Record<string, unknown>>) : [];
          const target = list.find((item) => item && typeof item === "object" && item.name === name);
          if (!target) throw new ConfigError(`MCP server "${name}" not found`);
          target.enabled = enabled;
          root.mcpServers = list;
        } else {
          const projects = Array.isArray(root.projects) ? (root.projects as Array<Record<string, unknown>>) : [];
          const project = projects.find((entry) => entry && typeof entry === "object" && entry.slug === projectSlug);
          if (!project) throw new ConfigError(`unknown project "${projectSlug}"`);
          const list = Array.isArray(project.mcpServers) ? (project.mcpServers as Array<Record<string, unknown>>) : [];
          const existing = list.find((item) => item && typeof item === "object" && item.name === name);
          if (existing) {
            existing.enabled = enabled;
          } else {
            const cfg = deps.getConfig();
            const merged = mergeMcpServers(cfg.mcpServers, cfg.projects.find((p) => p.slug === projectSlug)?.mcpServers);
            const match = merged.find((s) => s.name === name);
            if (!match) throw new ConfigError(`MCP server "${name}" not found`);
            list.push({ ...match, enabled });
          }
          project.mcpServers = list;
        }
      });
      const reload = deps.reloadConfig();
      if (!reload.ok) return { ok: false, error: reload.error };
      return { ok: true, config: getConfigSnapshot(), reload };
    } catch (err) {
      return { ok: false, error: describeConfigError(err) };
    }
  };

  const listCronJobs = (): CronApiJob[] => {
    const scheduler = deps.getScheduler();
    const secretVals = deps.getSecretValues();
    if (scheduler !== null) {
      return scheduler.listJobs().map(({ job, state }) => ({
        id: job.id,
        kind: jobKind(job),
        schedule: job.intervalSec !== undefined ? `every ${formatInterval(job.intervalSec)}` : (job.cron ?? ""),
        projectSlug: job.project ?? null,
        paused: job.paused === true,
        deliver: job.deliver ?? null,
        lastStatus: state?.lastStatus ?? null,
        lastRunAt: state?.lastRunAt ?? null,
        nextRunAt: state?.nextRunAt ?? null,
        lastError: state?.lastError ? redactSecrets(state.lastError, secretVals) : null,
        preview: redactSecrets((job.scriptCommand ?? job.monitorCommand ?? job.prompt ?? "").slice(0, 140), secretVals),
      }));
    }
    return deps.getConfig().cronJobs.map((job) => ({
      id: job.id,
      kind: jobKind(job),
      schedule: job.intervalSec !== undefined ? `every ${formatInterval(job.intervalSec)}` : (job.cron ?? ""),
      projectSlug: job.project ?? null,
      paused: job.paused === true,
      deliver: job.deliver ?? null,
      lastStatus: null,
      lastRunAt: null,
      nextRunAt: null,
      lastError: null,
      preview: redactSecrets((job.scriptCommand ?? job.monitorCommand ?? job.prompt ?? "").slice(0, 140), secretVals),
    }));
  };

  const runCronJob = async (id: string): Promise<{ ok: true; status: string; detail?: string } | { ok: false; error: string }> => {
    const scheduler = deps.getScheduler();
    if (scheduler === null) return { ok: false, error: "cron scheduler is not running" };
    try {
      const result = await scheduler.tickJob(id);
      return {
        ok: true,
        status: result.status,
        detail: result.error ? redactSecrets(result.error, deps.getSecretValues()) : undefined,
      };
    } catch (err) {
      return { ok: false, error: redactSecrets(errorMessage(err), deps.getSecretValues()) };
    }
  };

  const parseIntervalSec = (raw: string): number | null => {
    const m = /^(\d+)\s*([smhd])$/i.exec(raw.trim());
    if (!m) return null;
    const n = Number.parseInt(m[1]!, 10);
    if (!Number.isFinite(n) || n < 1) return null;
    const unit = m[2]!.toLowerCase();
    return unit === "s" ? n : unit === "m" ? n * 60 : unit === "h" ? n * 3600 : n * 86400;
  };

  const addCronJob = async (input: {
    id: string;
    schedule: string;
    kind: "prompt" | "script";
    text: string;
    projectSlug?: string;
  }): Promise<{ ok: true; jobs: CronApiJob[]; reload: CronReloadResult } | { ok: false; error: string }> => {
    try {
      const id = input.id.trim();
      if (!/^[a-z0-9][a-z0-9._-]*$/.test(id)) {
        throw new ConfigError(`invalid cron id "${id}" (expected [a-z0-9][a-z0-9._-]*)`);
      }
      const schedule = input.schedule.trim();
      const intervalSec = parseIntervalSec(schedule);
      const isCron = schedule.split(/\s+/).length === 5;
      if (intervalSec === null && !isCron) {
        throw new ConfigError(`invalid schedule "${schedule}" (use e.g. "30m", "2h", or a 5-field cron expression)`);
      }
      const text = input.text.trim();
      if (!text) throw new ConfigError("job command/prompt text is required");
      mutateConfig(homeDir, (root) => {
        const jobs = Array.isArray(root.cronJobs)
          ? [...(root.cronJobs as Array<Record<string, unknown>>)]
          : [];
        if (jobs.some((j) => j && typeof j === "object" && j.id === id)) {
          throw new ConfigError(`cron job "${id}" already exists`);
        }
        const entry: Record<string, unknown> = { id };
        if (intervalSec !== null) entry.intervalSec = intervalSec;
        else entry.cron = schedule;
        if (input.kind === "script") {
          entry.scriptCommand = text;
          entry.deliver = "failure";
        } else {
          entry.prompt = text;
        }
        if (input.projectSlug) entry.project = input.projectSlug;
        jobs.push(entry);
        root.cronJobs = jobs;
      });
      const reload = deps.reloadCron();
      if (!reload.ok) return { ok: false, error: reload.error };
      return { ok: true, jobs: listCronJobs(), reload };
    } catch (err) {
      return { ok: false, error: describeConfigError(err) };
    }
  };

  const removeCronJob = async (
    id: string,
  ): Promise<{ ok: true; jobs: CronApiJob[]; reload: CronReloadResult } | { ok: false; error: string }> => {
    try {
      mutateConfig(homeDir, (root) => {
        const jobs = Array.isArray(root.cronJobs)
          ? (root.cronJobs as Array<Record<string, unknown>>)
          : [];
        const next = jobs.filter((j) => !(j && typeof j === "object" && j.id === id));
        if (next.length === jobs.length) throw new ConfigError(`cron job "${id}" not found`);
        root.cronJobs = next;
      });
      const reload = deps.reloadCron();
      if (!reload.ok) return { ok: false, error: reload.error };
      return { ok: true, jobs: listCronJobs(), reload };
    } catch (err) {
      return { ok: false, error: describeConfigError(err) };
    }
  };

  const setCronJobPaused = (
    id: string,
    paused: boolean,
  ): { ok: true; jobs: CronApiJob[]; reload: CronReloadResult } | { ok: false; error: string } => {
    try {
      mutateConfig(homeDir, (root) => {
        const jobs = Array.isArray(root.cronJobs) ? (root.cronJobs as Array<Record<string, unknown>>) : [];
        const target = jobs.find((j) => j && typeof j === "object" && j.id === id);
        if (!target) throw new ConfigError(`cron job "${id}" not found`);
        if (paused) target.paused = true;
        else delete target.paused;
        root.cronJobs = jobs;
      });
      const reload = deps.reloadCron();
      if (!reload.ok) return { ok: false, error: reload.error };
      return { ok: true, jobs: listCronJobs(), reload };
    } catch (err) {
      return { ok: false, error: describeConfigError(err) };
    }
  };

  const buildMemoryItem = (target: string): MemoryFileItem | null => {
    const cfg = deps.getConfig();
    if (isMemoryFileKind(target)) {
      const loaded = loadMemoryFiles(homeDir, cfg);
      const status = loaded.files.find((f) => f.kind === target);
      if (!status) return null;
      const filePath = memoryFilePath(homeDir, target);
      let raw = "";
      if (status.exists && !status.unreadable) {
        try {
          raw = readFileSync(filePath, "utf8");
        } catch {
          raw = "";
        }
      }
      const chars = status.chars;
      const limit = status.limit;
      return {
        target,
        kind: target,
        projectSlug: null,
        label: `${target}.md`,
        path: filePath,
        raw,
        chars,
        limit,
        percent: memoryPercentOf(chars, limit),
        nearlyFull: isMemoryNearlyFull(chars, limit),
        exists: status.exists,
        unreadable: status.unreadable,
      };
    }
    if (target.startsWith("project:")) {
      const slug = target.slice("project:".length);
      if (!cfg.projects.some((p) => p.slug === slug)) return null;
      const status = loadProjectMemory(homeDir, slug, cfg);
      const filePath = projectMemoryPath(homeDir, slug);
      let raw = "";
      if (status.exists && !status.unreadable) {
        try {
          raw = readFileSync(filePath, "utf8");
        } catch {
          raw = "";
        }
      }
      return {
        target,
        kind: "project",
        projectSlug: slug,
        label: `projects/${slug}/memory.md`,
        path: filePath,
        raw,
        chars: status.chars,
        limit: status.limit,
        percent: memoryPercentOf(status.chars, status.limit),
        nearlyFull: isMemoryNearlyFull(status.chars, status.limit),
        exists: status.exists,
        unreadable: status.unreadable,
      };
    }
    return null;
  };

  const listMemory = (): MemoryFileItem[] => {
    const cfg = deps.getConfig();
    const out: MemoryFileItem[] = [];
    for (const kind of ["soul", "user", "memory"] as const) {
      const item = buildMemoryItem(kind);
      if (item) out.push(item);
    }
    for (const project of cfg.projects) {
      const item = buildMemoryItem(`project:${project.slug}`);
      if (item) out.push(item);
    }
    return out;
  };

  const writeMemory = (target: string, content: string): { ok: true; file: MemoryFileItem } | { ok: false; error: string } => {
    const cfg = deps.getConfig();
    let filePath: string;
    let limit: number;
    let label: string;
    let ledgerSkillId: string | null = null;

    if (isMemoryFileKind(target)) {
      filePath = memoryFilePath(homeDir, target);
      limit = memoryLimit(cfg, target);
      label = `${target}.md`;
      if (target === "user" || target === "memory") {
        ledgerSkillId = memorySkillIdFromLabel(label);
      }
    } else if (target.startsWith("project:")) {
      const slug = target.slice("project:".length);
      if (!cfg.projects.some((p) => p.slug === slug)) {
        return { ok: false, error: `unknown project "${slug}"` };
      }
      filePath = projectMemoryPath(homeDir, slug);
      if (!existsSync(filePath)) {
        createProjectMemoryFile(homeDir, slug);
      }
      limit = cfg.memory.projectMaxChars;
      label = `projects/${slug}/memory.md`;
      ledgerSkillId = memorySkillIdFromLabel(label);
    } else {
      return { ok: false, error: `invalid memory target "${target}"` };
    }

    const chars = memoryContributionChars(content);
    if (chars > limit) {
      return { ok: false, error: `${label} exceeds its character budget (${chars}/${limit} chars). Trim entries or consolidate first.` };
    }

    try {
      const previous = existsSync(filePath) ? readFileSync(filePath, "utf8") : null;
      mkdirSync(path.dirname(filePath), { recursive: true, mode: 0o700 });
      writeMemoryFileAtomic(filePath, content);
      if (ledgerSkillId !== null && previous !== null && previous !== content) {
        try {
          const ledgerId = newLedgerId();
          const backup = writeFileBackup(homeDir, ledgerSkillId, ledgerId, {
            version: 1,
            kind: "memory_consolidate",
            skillId: ledgerSkillId,
            target: filePath,
            label,
            content: previous,
          });
          appendLedger(homeDir, {
            id: ledgerId,
            action: "memory_consolidate",
            actor: "user",
            skillId: ledgerSkillId,
            backup,
            summary: `edited ${label} in Web UI Studio`,
          });
        } catch {
          // Backup ledger failure is best-effort; file was already safely written.
        }
      }
      const updated = buildMemoryItem(target);
      if (!updated) return { ok: false, error: "failed to reload updated memory file" };
      return { ok: true, file: updated };
    } catch (err) {
      return { ok: false, error: errorMessage(err) };
    }
  };

  const runMemoryConsolidate = async (
    target: string,
    dryRun = false,
  ): Promise<{ ok: true; summary: string; charsBefore?: number; charsAfter?: number; file?: MemoryFileItem } | { ok: false; error: string }> => {
    const cfg = deps.getConfig();
    if (target === "soul") {
      return { ok: false, error: "soul.md is your persona prompt and cannot be auto-consolidated." };
    }
    let filePath: string;
    let label: string;
    let limit: number;
    if (target === "user" || target === "memory") {
      filePath = memoryFilePath(homeDir, target);
      label = `${target}.md`;
      limit = memoryLimit(cfg, target);
    } else if (target.startsWith("project:")) {
      const slug = target.slice("project:".length);
      if (!cfg.projects.some((p) => p.slug === slug)) {
        return { ok: false, error: `unknown project "${slug}"` };
      }
      filePath = projectMemoryPath(homeDir, slug);
      label = `projects/${slug}/memory.md`;
      limit = cfg.memory.projectMaxChars;
    } else {
      return { ok: false, error: `invalid memory target "${target}"` };
    }

    const runnerFactory =
      deps.runnerFactory ??
      ((model: string | undefined, name: string) =>
        new AgyAcpRunner({
          command: cfg.acp.command,
          guardrails: cfg.guardrails,
          permissionPolicy: "deny_all",
          secretValues: deps.getSecretValues(),
          cwd: homeDir,
          model,
          name,
          env: withRoleMarkers(buildSafeAcpEnv(), { role: "curator", project: null }),
        }));

    try {
      const outcome = await consolidateMemory({
        homeDir,
        path: filePath,
        kindLabel: label,
        limit,
        secrets: deps.getSecretValues(),
        dryRun,
        runSession: async (prompt: string) => {
          const runner = runnerFactory(cfg.models.curator || undefined, "memory-consolidate");
          return runConsolidateSession(runner, {
            cwd: homeDir,
            prompt,
            model: cfg.models.curator || undefined,
            timeoutMs: cfg.memory.consolidateTimeoutSec * 1000,
          });
        },
      });
      if (!outcome.ok) {
        return { ok: false, error: outcome.error };
      }
      const file = buildMemoryItem(target) ?? undefined;
      const summary = dryRun
        ? `Would consolidate ${label}: ${outcome.before} -> ${outcome.after} chars (${outcome.entriesBefore} -> ${outcome.entriesAfter} entries).`
        : `Consolidated ${label}: ${outcome.before} -> ${outcome.after} chars (${outcome.entriesBefore} -> ${outcome.entriesAfter} entries).`;
      return {
        ok: true,
        summary,
        charsBefore: outcome.before,
        charsAfter: outcome.after,
        file,
      };
    } catch (err) {
      return { ok: false, error: redactSecrets(errorMessage(err), deps.getSecretValues()) };
    }
  };

  const listSkills = (): SkillsApiSnapshot => {
    const cfg = deps.getConfig();
    const catalog = loadSkillCatalog({ homeDir, config: cfg });
    const usage = readUsage(homeDir);
    const ledger = readLedger(homeDir);
    const skills = catalog.skills.map((skill) => {
      const u = usage.skills[skill.id];
      return {
        id: skill.id,
        name: skill.name,
        scope: skill.scope,
        projectSlug: skill.projectSlug,
        description: skill.description,
        disabled: skill.disabled,
        shadowed: skill.shadowedBy !== null,
        pinned: u?.pinned === true,
        views: u?.viewCount ?? 0,
        patches: u?.patchCount ?? 0,
        lastActivityAt: u?.lastActivityAt ?? null,
      };
    });
    const recentLedger = ledger.entries
      .slice(-40)
      .reverse()
      .map((entry) => ({
        id: entry.id,
        ts: entry.ts,
        action: entry.action,
        actor: entry.actor,
        skillId: entry.skillId,
        ...(entry.summary ? { reason: entry.summary } : {}),
        ...(entry.backup ? { backup: entry.backup } : {}),
      }));
    return {
      enabled: cfg.skills.enabled,
      skills,
      problems: catalog.problems.map((p) => ({ code: p.code, message: p.message, path: p.dir })),
      ledger: recentLedger,
    };
  };

  const mutateSkill = (
    skillId: string,
    action: "pin" | "unpin" | "enable" | "disable" | "rollback",
    entryId?: string,
  ): { ok: true; message: string; snapshot: SkillsApiSnapshot } | { ok: false; error: string } => {
    const cfg = deps.getConfig();
    try {
      if (action === "pin") {
        pinSkill(homeDir, skillId);
        return { ok: true, message: `Pinned ${skillId}`, snapshot: listSkills() };
      }
      if (action === "unpin") {
        unpinSkill(homeDir, skillId);
        return { ok: true, message: `Unpinned ${skillId}`, snapshot: listSkills() };
      }
      if (action === "enable" || action === "disable") {
        setSkillDisabled(homeDir, cfg, skillId, action === "disable");
        deps.reloadConfig();
        return { ok: true, message: `${action === "disable" ? "Disabled" : "Enabled"} ${skillId}`, snapshot: listSkills() };
      }
      // rollback (supports both skill IDs and memory/* IDs)
      if (skillId.startsWith("memory/")) {
        const res = rollbackMemoryFile(homeDir, skillId, entryId);
        return { ok: true, message: `Rolled back ${res.target} (ledger ${res.ledgerId})`, snapshot: listSkills() };
      }
      const res = rollbackSkill(homeDir, cfg, skillId, { entry: entryId, secrets: deps.getSecretValues() });
      return { ok: true, message: `Rolled back ${res.skillId} (ledger ${res.ledgerId})`, snapshot: listSkills() };
    } catch (err) {
      return { ok: false, error: redactSecrets(errorMessage(err), deps.getSecretValues()) };
    }
  };

  const search = (query: string, kinds: SearchKind[], limit: number) => {
    const cfg = deps.getConfig();
    const secretVals = deps.getSecretValues();
    const hits = searchHub(
      db,
      { query, kinds, limit },
      {
        facts: loadFactDocuments(homeDir, cfg),
      },
    );
    return hits.map((hit) =>
      "title" in hit
        ? {
            ...hit,
            title: redactSecrets(hit.title, secretVals),
            excerpt: redactSecrets(hit.excerpt, secretVals),
          }
        : {
            ...hit,
            excerpt: redactSecrets(hit.excerpt, secretVals),
          },
    );
  };

  let cachedDoctor: { at: number; result: DoctorResult } | null = null;
  let inFlightDoctor: Promise<DoctorResult> | null = null;
  const DOCTOR_CACHE_MS = 15_000;

  const runDoctorCached = async (opts?: { force?: boolean }): Promise<DoctorResult> => {
    if (!opts?.force && cachedDoctor !== null && Date.now() - cachedDoctor.at < DOCTOR_CACHE_MS) {
      return cachedDoctor.result;
    }
    if (inFlightDoctor !== null) return inFlightDoctor;
    const run = runDoctor({ homeDir, env: process.env });
    inFlightDoctor = run;
    try {
      const result = await run;
      cachedDoctor = { at: Date.now(), result };
      return result;
    } finally {
      if (inFlightDoctor === run) inFlightDoctor = null;
    }
  };

  const getLogs = (lines: number) => readDaemonLogs(homeDir, lines, deps.getSecretValues());

  const validateSymlinkFiles = (files: readonly string[]): void => {
    for (const rel of files) {
      if (path.isAbsolute(rel)) {
        throw new ConfigError(`worktreeSetup.symlinkFiles entry must be relative: ${rel}`);
      }
      const norm = path.posix.normalize(rel.replace(/\\/g, "/"));
      if (norm === ".." || norm.startsWith("../") || norm === ".") {
        throw new ConfigError(`worktreeSetup.symlinkFiles entry escapes workspace: ${rel}`);
      }
    }
  };

  const addProject = async (input: {
    slug: string;
    path: string;
    name?: string;
    defaultBranch?: string;
    worktreeSetup?: WorktreeSetupConfig;
  }): Promise<{ ok: true; config: ConfigApiSnapshot; reload: ConfigReloadResult } | { ok: false; error: string }> => {
    try {
      const slug = input.slug.trim();
      if (!/^[a-z0-9][a-z0-9._-]*$/.test(slug)) {
        throw new ConfigError(`invalid project slug "${slug}" (expected [a-z0-9][a-z0-9._-]*)`);
      }
      if (slug === "general") {
        throw new ConfigError('slug "general" is reserved for non-git tasks');
      }
      const targetPath = input.path.trim();
      if (!path.isAbsolute(targetPath)) {
        throw new ConfigError("project path must be absolute");
      }
      if (!existsSync(targetPath) || !statSync(targetPath).isDirectory()) {
        throw new ConfigError(`project directory does not exist: ${targetPath}`);
      }
      if (input.worktreeSetup) {
        validateSymlinkFiles(input.worktreeSetup.symlinkFiles);
      }
      mutateConfig(homeDir, (root) => {
        const projects = Array.isArray(root.projects)
          ? [...(root.projects as Array<Record<string, unknown>>)]
          : [];
        if (projects.some((p) => p?.slug === slug)) {
          throw new ConfigError(`project "${slug}" already exists`);
        }
        const entry: Record<string, unknown> = {
          slug,
          name: input.name?.trim() || slug,
          paths: [targetPath],
          defaultBranch: input.defaultBranch?.trim() || "main",
        };
        if (input.worktreeSetup) {
          entry.worktreeSetup = input.worktreeSetup;
        }
        projects.push(entry);
        root.projects = projects;
      });
      const reload = deps.reloadConfig();
      if (!reload.ok) return { ok: false, error: reload.error };
      return { ok: true, config: getConfigSnapshot(), reload };
    } catch (err) {
      return { ok: false, error: describeConfigError(err) };
    }
  };

  const updateProjectSetup = async (
    slug: string,
    setup: WorktreeSetupConfig | null,
  ): Promise<{ ok: true; config: ConfigApiSnapshot; reload: ConfigReloadResult } | { ok: false; error: string }> => {
    try {
      if (setup !== null) {
        validateSymlinkFiles(setup.symlinkFiles);
      }
      mutateConfig(homeDir, (root) => {
        const projects = Array.isArray(root.projects)
          ? (root.projects as Array<Record<string, unknown>>)
          : [];
        const idx = projects.findIndex((p) => p?.slug === slug);
        if (idx === -1) throw new ConfigError(`unknown project "${slug}"`);
        const next = { ...projects[idx]! };
        if (setup === null) {
          delete next.worktreeSetup;
        } else {
          next.worktreeSetup = setup;
        }
        projects[idx] = next;
        root.projects = projects;
      });
      const reload = deps.reloadConfig();
      if (!reload.ok) return { ok: false, error: reload.error };
      return { ok: true, config: getConfigSnapshot(), reload };
    } catch (err) {
      return { ok: false, error: describeConfigError(err) };
    }
  };

  const onboardProject = async (
    slug: string,
    opts?: { apply?: boolean; force?: boolean },
  ) => {
    try {
      const cfg = deps.getConfig();
      const project = cfg.projects.find((p) => p.slug === slug);
      if (!project) throw new ConfigError(`unknown project "${slug}"`);
      const repoPath = project.paths[0];
      if (!repoPath) throw new ConfigError(`project "${slug}" has no configured path`);
      const report = await inspectProjectRepo(repoPath);
      let addedFacts = 0;
      if (opts?.apply) {
        mutateConfig(homeDir, (root) => {
          const projects = Array.isArray(root.projects)
            ? (root.projects as Array<Record<string, unknown>>)
            : [];
          const idx = projects.findIndex((p) => p?.slug === slug);
          if (idx === -1) throw new ConfigError(`unknown project "${slug}"`);
          const next = { ...projects[idx]! };
          if (opts.force || !next.worktreeSetup) {
            next.worktreeSetup = report.suggestedWorktreeSetup;
          }
          projects[idx] = next;
          root.projects = projects;
        });
        if (report.suggestedFacts.length > 0) {
          const memPath = projectMemoryPath(homeDir, slug);
          const existing = existsSync(memPath) ? readFileSync(memPath, "utf8") : "";
          const toAdd = report.suggestedFacts.filter((fact) => !existing.includes(fact));
          if (toAdd.length > 0) {
            mkdirSync(path.dirname(memPath), { recursive: true });
            const prefix = existing.length > 0 && !existing.endsWith("\n") ? "\n" : "";
            const nextContent = `${existing}${prefix}${toAdd.map((f) => `- ${f}`).join("\n")}\n`;
            writeMemoryFileAtomic(memPath, nextContent);
            addedFacts = toAdd.length;
          }
        }
        const reload = deps.reloadConfig();
        if (!reload.ok) return { ok: false as const, error: reload.error };
        return {
          ok: true as const,
          report,
          applied: true,
          addedFacts,
          config: getConfigSnapshot(),
          reload,
        };
      }
      return { ok: true as const, report, applied: false, addedFacts: 0 };
    } catch (err) {
      return { ok: false as const, error: describeConfigError(err) };
    }
  };

  let upgradeInFlight = false;
  const runUpgradeApi = async (reqOpts: DaemonUpgradeRequest = {}): Promise<DaemonUpgradeResponse> => {
    if (deps.runUpgrade !== undefined) {
      return await deps.runUpgrade(reqOpts);
    }
    if (upgradeInFlight) {
      return {
        ok: false,
        status: "error",
        method: "standalone",
        current: CLI_VERSION,
        alreadyInProgress: true,
        message: "An upgrade is already in progress.",
      };
    }
    upgradeInFlight = true;
    try {
      const cfg = deps.getConfig();
      const runner = deps.runUpgradeImpl ?? defaultRunUpgrade;
      const res = await runner({
        currentVersion: CLI_VERSION,
        targetVersion: reqOpts.targetVersion,
        homeDir,
        dryRun: reqOpts.dryRun,
        checkOnly: reqOpts.checkOnly,
        force: reqOpts.force,
        noRestart: true,
        secrets: deps.getSecretValues(),
      });
      if (res.status === "upgraded" && !reqOpts.noRestart) {
        const toVersion = res.target ?? res.latest ?? res.current;
        writeUpgradePendingReceipt(homeDir, {
          fromVersion: res.current,
          toVersion,
        });
        const delayMs = deps.upgradeRestartDelayMs ?? DEFAULT_DEFERRED_RESTART_DELAY_MS;
        const scheduler = deps.scheduleDeferredRestart ?? scheduleDeferredServiceRestart;
        scheduler({
          homeDir,
          profile: cfg.profile,
          osHomeDir: deps.osHomeDir ?? process.env.HOME ?? homedir(),
          method: res.method,
          delayMs,
        });
        return {
          ...res,
          restarted: false,
          restartScheduled: true,
          restartDelayMs: delayMs,
        };
      }
      return { ...res, restartScheduled: false };
    } finally {
      upgradeInFlight = false;
    }
  };

  return {
    getConfigSnapshot,
    patchConfig,
    addProject,
    updateProjectSetup,
    onboardProject,
    mutatePermissionRule,
    toggleMcpServer,
    listCronJobs,
    addCronJob,
    removeCronJob,
    runCronJob,
    setCronJobPaused,
    listMemory,
    writeMemory,
    consolidateMemory: runMemoryConsolidate,
    listSkills,
    mutateSkill,
    search,
    runDoctor: runDoctorCached,
    getLogs,
    listWorktrees: async (projectSlug) => {
      const cfg = deps.getConfig();
      const worktrees = await listManagedWorktrees(deps.db, cfg.projects, {
        projectSlug,
        retentionHours: cfg.runtime.worktreeRetentionHours,
      });
      return { retentionHours: cfg.runtime.worktreeRetentionHours, worktrees };
    },
    pruneWorktrees: async (opts) => {
      const cfg = deps.getConfig();
      return await pruneEligibleWorktrees(deps.db, cfg.projects, {
        projectSlug: opts.projectSlug,
        retentionHours: cfg.runtime.worktreeRetentionHours,
        all: opts.all,
        dryRun: opts.dryRun,
        force: opts.force,
        deleteBranches: opts.deleteBranches,
        secrets: deps.getSecretValues(),
      });
    },
    getInboxDir: () => path.join(homeDir, "inbox"),
    getAllowedMediaRoots: () => {
      const cfg = deps.getConfig();
      const roots = [path.join(homeDir, "inbox"), path.join(homeDir, "tmp")];
      for (const project of cfg.projects) {
        for (const p of project.paths) roots.push(p);
      }
      return roots;
    },
    getSecretValues: deps.getSecretValues,
    testWebhooks: deps.testWebhooks,
    checkForUpdate: deps.checkForUpdate,
    runUpgrade: runUpgradeApi,
    getVoiceStatus: () => getVoiceStatus(deps.getConfig().voice, { homeDir }),
    transcribeVoice: async ({ audioBytes, mimeType, fileName }) => {
      const cfg = deps.getConfig();
      const tmpDir = path.join(homeDir, "tmp");
      mkdirSync(tmpDir, { recursive: true, mode: 0o700 });
      const rawExt = path.extname(fileName).toLowerCase();
      const allowedExt = new Set([".wav", ".ogg", ".oga", ".mp3", ".m4a", ".webm", ".flac", ".opus"]);
      const mimeExt = mimeType.includes("wav")
        ? ".wav"
        : mimeType.includes("ogg") || mimeType.includes("opus")
          ? ".ogg"
          : mimeType.includes("mp4") || mimeType.includes("m4a")
            ? ".m4a"
            : mimeType.includes("mpeg") || mimeType.includes("mp3")
              ? ".mp3"
              : ".webm";
      const ext = allowedExt.has(rawExt) ? rawExt : mimeExt;
      const dest = path.join(tmpDir, `voice-${Date.now()}-${randomBytes(4).toString("hex")}${ext}`);
      writeFileSync(dest, audioBytes, { mode: 0o600 });
      try {
        return await transcribeAudioFile(dest, {
          voice: cfg.voice,
          homeDir,
          secrets: deps.getSecretValues(),
        });
      } finally {
        try {
          rmSync(dest, { force: true });
        } catch {
          // Best-effort cleanup.
        }
      }
    },
  };
}
