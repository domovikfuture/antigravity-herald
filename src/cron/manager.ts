// Cron manager — shared validation/normalisation for chat-created cron jobs
// and the daemon-side CronControl (chat-ops spec §5.1, §5.3).
//
// `buildCronJob` validates ONE user input (id pattern, uniqueness, exactly one
// schedule kind, the §4.1 body-kind rule — `prompt` alone, `monitorCommand`
// optionally with `prompt`, `scriptCommand` alone —, deliver/timezone pairing,
// the interval grammar, and — `cron add` only — a `project` that names a
// configured `projects[].slug`) and normalises it into a config job; the shared
// scheduler checks (`collectJobProblems`) then run on the produced job so
// every message is the same no matter which command created the job.
//
// `createCronControl` is what the daemon wires up: every successful add/remove
// rewrites `<homeDir>/config.json` through `mutateConfig` (raw-object edit, so
// unknown keys survive) and then triggers the caller's `reload` — the daemon
// passes `scheduler.updateJobs` so timers hot-reload without a restart.

import type { Database } from "bun:sqlite";
import { mutateConfig } from "../config-store";
import { loadConfig } from "../config";
import { errorMessage } from "../util";
import {
  collectJobProblems,
  readCronState,
  type CronJobDefinition,
  type CronJobStatus,
} from "./scheduler";

/** Ids accepted by `herald cron add` and `/loop` (spec §5.1). */
export const CRON_JOB_ID_PATTERN = /^[a-z0-9][a-z0-9._-]*$/;

export const CRON_JOB_KINDS = ["prompt", "monitor", "script"] as const;
export type CronJobKind = (typeof CRON_JOB_KINDS)[number];

/** `script` when scriptCommand is set, else `monitor` when monitorCommand is set (with or without prompt), else `prompt`. */
export function jobKind(job: CronJobDefinition): CronJobKind {
  if (job.scriptCommand !== undefined) return "script";
  if (job.monitorCommand !== undefined) return "monitor";
  return "prompt";
}

/**
 * The spec §4.1 body-kind rule, shared by `buildCronJob` (`cron add`, `/loop`)
 * and `collectJobProblems` (the daemon's config validation and `cron run`) so
 * the two cannot drift: at least one of prompt | monitorCommand | scriptCommand;
 * monitorCommand may carry a prompt; scriptCommand is exclusive; `deliver`
 * only with scriptCommand; `project`, when present, must be non-empty (shape
 * only on the daemon's two-argument call). `label` is the `job "<id>": ` prefix
 * of each line. When `projectSlugs` is given (cron add), `project` must also
 * name one of them; without it an unknown slug passes so that a project
 * removed later never stops its job (it runs without its facts; `herald
 * doctor` warns).
 */
export function jobBodyProblems(
  body: { prompt?: string; monitorCommand?: string; scriptCommand?: string; deliver?: string; project?: string },
  label: string,
  /**
   * Configured `projects[].slug` values. When given (`cron add`), `project` must name one of them;
   * the daemon's own validation (`collectJobProblems`) passes none, so a project removed later
   * never stops its job (it runs without its facts; `herald doctor` warns).
   */
  projectSlugs?: readonly string[],
): string[] {
  const problems: string[] = [];
  const hasPrompt = body.prompt !== undefined;
  const hasMonitor = body.monitorCommand !== undefined;
  const hasScript = body.scriptCommand !== undefined;
  if (!hasPrompt && !hasMonitor && !hasScript) {
    problems.push(`${label}specify monitorCommand, prompt or scriptCommand`);
  }
  if (hasScript && (hasPrompt || hasMonitor)) {
    problems.push(`${label}scriptCommand cannot be combined with monitorCommand or prompt`);
  }
  if (body.deliver !== undefined && !hasScript) {
    problems.push(`${label}deliver is only valid together with scriptCommand`);
  }
  if (body.project !== undefined && body.project.trim().length === 0) {
    // Shape check: shared by `cron add` and the daemon's config validation.
    problems.push(`${label}project must be non-empty when present`);
  } else if (body.project !== undefined && projectSlugs !== undefined && !projectSlugs.includes(body.project)) {
    // Configured-slug check: `cron add` only (memory-facts II spec §4.2).
    problems.push(`${label}project "${body.project}" is not configured — herald project add it first, or drop --project`);
  }
  return problems;
}

// ---------------------------------------------------------------------------
// Interval grammar
// ---------------------------------------------------------------------------

/** Interval grammar: a positive integer followed by s|m|h|d, nothing else. */
const INTERVAL_PATTERN = /^(\d+)(s|m|h|d)$/;

const INTERVAL_UNIT_SECONDS: Record<string, number> = {
  s: 1,
  m: 60,
  h: 3600,
  d: 86400,
};

/**
 * Interval grammar `^(\d+)(s|m|h|d)$` → seconds (10m→600, 30s→30, 2h→7200,
 * 1d→86400). null when it does not match or the value is 0 ("0s"). No
 * surrounding whitespace allowed.
 */
export function parseInterval(spec: string): number | null {
  const match = INTERVAL_PATTERN.exec(spec);
  if (match === null) return null;
  const unit = match[2] as string;
  const seconds = Number(match[1]) * (INTERVAL_UNIT_SECONDS[unit] ?? 0);
  return seconds > 0 ? seconds : null;
}

/** Inverse of parseInterval for display: exact multiples → "1d"/"2h"/"10m"/"7s"; otherwise "<sec>s". */
export function formatInterval(sec: number): string {
  if (sec > 0 && sec % 86400 === 0) return `${sec / 86400}d`;
  if (sec > 0 && sec % 3600 === 0) return `${sec / 3600}h`;
  if (sec > 0 && sec % 60 === 0) return `${sec / 60}m`;
  return `${sec}s`;
}

// ---------------------------------------------------------------------------
// buildCronJob
// ---------------------------------------------------------------------------

export interface CronJobInput {
  id: string;
  cron?: string;
  timezone?: string;
  /** `N[s|m|h|d]`, converted to `intervalSec`. */
  interval?: string;
  prompt?: string;
  monitorCommand?: string;
  scriptCommand?: string;
  deliver?: "always" | "on-change" | "non-empty" | "failure";
  /** A configured `projects[].slug` (memory-facts II spec §4.2): the job's prompt runs get that project's facts appendix. */
  project?: string;
  paused?: boolean;
}

export type CronJobBuildResult = { ok: true; job: CronJobDefinition } | { ok: false; problems: string[] };

/**
 * Outcome of the daemon-side reload the control triggers after every successful
 * rewrite. The diff fields are optional so a reload provider may report just
 * the count; the daemon's `applyCronJobs` always fills them from `updateJobs`.
 */
export type CronReloadOutcome =
  | { ok: true; count: number; added?: string[]; removed?: string[]; updated?: string[] }
  | { ok: false; error: string };

/**
 * Validates ONE job input (id pattern, not in `existingIds`, exactly one
 * schedule kind, the §4.1 body-kind rule — `prompt` alone, `monitorCommand`
 * optionally with `prompt` (the agent instruction for the changed-output
 * turn), `scriptCommand` alone —, `deliver` only with scriptCommand,
 * `timezone` only with `cron`, interval grammar; `project` must name a
 * configured slug when `projectSlugs` is given) and normalises it into a
 * config job; then runs `collectJobProblems([job], defaultTimezone)` so the
 * shared messages (cron pattern validity, non-empty bodies…) apply. Never throws.
 */
export function buildCronJob(
  input: CronJobInput,
  existingIds: readonly string[],
  defaultTimezone?: string,
  /**
   * Configured `projects[].slug` values. When given (`cron add`), `project` must name one of them;
   * the daemon's own validation (`collectJobProblems`) passes none, so a project removed later
   * never stops its job (it runs without its facts; `herald doctor` warns).
   */
  projectSlugs?: readonly string[],
): CronJobBuildResult {
  const label = `job "${input.id}": `;
  const problems: string[] = [];

  if (!CRON_JOB_ID_PATTERN.test(input.id)) {
    problems.push(`${label}id must match /^[a-z0-9][a-z0-9._-]*$/`);
  } else if (existingIds.includes(input.id)) {
    problems.push(`${label}id already exists`);
  }

  const scheduleKinds = (input.cron !== undefined ? 1 : 0) + (input.interval !== undefined ? 1 : 0);
  if (scheduleKinds !== 1) {
    problems.push(`${label}specify exactly one of cron or interval`);
  }

  let intervalSec: number | undefined;
  if (input.interval !== undefined) {
    const seconds = parseInterval(input.interval);
    if (seconds === null) {
      problems.push(`${label}interval "${input.interval}" must look like 10m, 2h, 1d or 30s`);
    } else {
      intervalSec = seconds;
    }
  }

  // Body kinds (spec §4.1) and the project rule (memory-facts II spec §4.2):
  // one shared rule for `cron add` and the daemon's config validation, so the
  // two cannot drift.
  problems.push(...jobBodyProblems(input, label, projectSlugs));
  if (input.timezone !== undefined && input.cron === undefined) {
    problems.push(`${label}timezone is only valid together with cron`);
  }

  if (problems.length > 0) return { ok: false, problems };

  // Key order (only present keys; `paused` written only when true):
  // id, cron, timezone, intervalSec, project, prompt, monitorCommand, scriptCommand, deliver, paused.
  const job: CronJobDefinition = { id: input.id };
  if (input.cron !== undefined) job.cron = input.cron;
  if (input.timezone !== undefined) job.timezone = input.timezone;
  if (intervalSec !== undefined) job.intervalSec = intervalSec;
  if (input.project !== undefined) job.project = input.project;
  if (input.prompt !== undefined) job.prompt = input.prompt;
  if (input.monitorCommand !== undefined) job.monitorCommand = input.monitorCommand;
  if (input.scriptCommand !== undefined) job.scriptCommand = input.scriptCommand;
  if (input.deliver !== undefined) job.deliver = input.deliver;
  if (input.paused === true) job.paused = true;

  const sharedProblems = collectJobProblems([job], defaultTimezone);
  if (sharedProblems.length > 0) return { ok: false, problems: sharedProblems };
  return { ok: true, job };
}

// ---------------------------------------------------------------------------
// CronControl
// ---------------------------------------------------------------------------

export interface CronControl {
  /**
   * Adds a job: rewrite config.json via mutateConfig, then `reload(newJobList)`.
   * Nothing is written when the input is invalid (reload not called).
   */
  add(input: CronJobInput): { ok: true; job: CronJobDefinition; reload: CronReloadOutcome } | { ok: false; problems: string[] };
  /** Removes a job. `reload: null` (and nothing written) when the id is unknown; `removed: false` with a failed reload when the rewrite failed. */
  remove(id: string): { removed: boolean; reload: CronReloadOutcome | null };
  /** Current config jobs with their persisted state. */
  list(): CronJobStatus[];
}

/**
 * The daemon's CronControl (spec §5.3): `mutateConfig` + the caller's `reload`
 * (the daemon wires `scheduler.updateJobs`). `db` only serves `list()`.
 */
export function createCronControl(args: {
  homeDir: string;
  db: Database;
  defaultTimezone?: string;
  reload: (jobs: CronJobDefinition[]) => CronReloadOutcome;
}): CronControl {
  const { homeDir, db, defaultTimezone, reload } = args;

  /** Rewrites cronJobs in the RAW config (unknown keys survive) and returns the validated list. */
  const rewriteCronJobs = (edit: (jobs: CronJobDefinition[]) => void): CronJobDefinition[] => {
    const config = mutateConfig(homeDir, (root) => {
      const raw = Array.isArray(root.cronJobs) ? (root.cronJobs as CronJobDefinition[]) : [];
      const jobs = [...raw];
      edit(jobs);
      root.cronJobs = jobs;
    });
    return config.cronJobs;
  };

  return {
    add(input) {
      const { config } = loadConfig(homeDir);
      const build = buildCronJob(input, config.cronJobs.map((job) => job.id), defaultTimezone, config.projects.map((project) => project.slug));
      if (!build.ok) return build;
      let jobs: CronJobDefinition[];
      try {
        jobs = rewriteCronJobs((list) => {
          // Uniqueness is re-checked against the list being written so a
          // concurrent writer cannot sneak the same id in between the
          // validation above and the rename (last writer wins, never duplicates).
          if (list.some((job) => job.id === build.job.id)) {
            throw new Error(`job "${build.job.id}": id already exists`);
          }
          list.push(build.job);
        });
      } catch (err) {
        // Validation passed above, so this is an I/O-level failure; nothing was
        // written and reload is not called. Surface it as problems (never throws).
        return { ok: false, problems: [errorMessage(err)] };
      }
      const reloadOutcome = reload(jobs);
      return { ok: true, job: build.job, reload: reloadOutcome };
    },

    remove(id) {
      const existing = loadConfig(homeDir).config.cronJobs;
      if (!existing.some((job) => job.id === id)) {
        return { removed: false, reload: null };
      }
      let jobs: CronJobDefinition[];
      try {
        jobs = rewriteCronJobs((list) => {
          const index = list.findIndex((job) => job.id === id);
          if (index >= 0) list.splice(index, 1);
        });
      } catch (err) {
        // Nothing was written, so nothing was removed: say so instead of
        // claiming success with a failed reload.
        return { removed: false, reload: { ok: false, error: errorMessage(err) } };
      }
      return { removed: true, reload: reload(jobs) };
    },

    list() {
      // Fresh read every call: chat commands and the daemon never see a stale list.
      const jobs = loadConfig(homeDir).config.cronJobs;
      return jobs.map((job) => ({ job, state: readCronState(db, job.id) }));
    },
  };
}
