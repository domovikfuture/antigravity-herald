// Curator (spec §9, §10, §13, §17; Task 17): keeps the skills tiers tidy
// without ever deleting a skill. A sweep is deterministic and costs no
// tokens: fold the telemetry, report every active skill idle for more than
// `staleAfterDays` as stale, and archive the agent-created, unpinned ones in
// the profile / project tiers idle for more than `archiveAfterDays` (tar.gz
// backup -> move to `.archive/<id>/` -> ledger `archive` -> usage `archive`
// through src/skills/apply.ts). User-created skills, repo-tier skills and
// pinned skills never transition by themselves. When enough agent skills are
// active, one ephemeral read-only session (`models.curator`, AGY_HUB_ROLE=
// curator) may merge overlapping skills into an umbrella; every merge goes
// through the same write path and every absorbed skill is archived with
// `absorbedInto` set. The daemon runs a sweep through `CuratorScheduler`
// under a `mkdir` lock; `agy-hub curator …` drives the same operations.

import { existsSync, mkdirSync, readFileSync, readdirSync, renameSync, rmSync, statSync, writeFileSync } from "node:fs";
import type { Dirent } from "node:fs";
import * as path from "node:path";
import { randomBytes } from "node:crypto";
import { z } from "zod";
import type { AppConfig } from "../config";
import { isQuotaTurnText, type AgentRunner } from "../acp/runner";
import { errorMessage } from "../util";
import { applyOps, findForbiddenPattern, loadSkillSecrets, redactLessonText, type AppliedOp } from "./apply";
import { appendLedger, backupsDir, newLedgerId, type LedgerAction } from "./ledger";
import { extractJsonObject, raceAbort, WRITING_DISCIPLINE } from "./learn";
import { DESCRIPTION_MAX_CHARS, DESCRIPTION_MIN_CHARS, projectSkillsDir, profileSkillsDir, SKILL_NAME_RE, skillId } from "./store";
import { readUsage, recordUsage, type UsageSkillState, type UsageSnapshot } from "./usage";

// ---------------------------------------------------------------------------
// Constants
// ---------------------------------------------------------------------------

const DAY = 86_400;
const MAX_PROMPT_CHARS = 60_000;
const MAX_REASON_CHARS = 300;
/** `prune` / `pruneBackups` default: backups older than this many days go. */
export const PRUNE_MAX_AGE_DAYS = 30;
const STOP_WAIT_MS = 2000;
/** A lock directory without a readable pid younger than this is treated as held (mkdir → pid-write window of a live process). */
const LOCK_GRACE_MS = 2000;

// ---------------------------------------------------------------------------
// Paths and the `.curator.json` state file
// ---------------------------------------------------------------------------

export function curatorStatePath(homeDir: string): string {
  return path.join(homeDir, "skills", ".curator.json");
}

export function curatorLockPath(homeDir: string): string {
  return path.join(homeDir, "skills", ".curator.lock");
}

export function archiveRoot(homeDir: string): string {
  return path.join(homeDir, "skills", ".archive");
}

export interface CuratorState {
  version: 1;
  /** Unix seconds of the last completed sweep; null before the first one. */
  lastSweepAt: number | null;
  runs: number;
  paused: boolean;
}

const EMPTY_STATE: CuratorState = { version: 1, lastSweepAt: null, runs: 0, paused: false };

/** The cached state; a missing or corrupt file yields the empty state. Never throws. */
export function readCuratorState(homeDir: string): CuratorState {
  let raw: string;
  try {
    raw = readFileSync(curatorStatePath(homeDir), "utf8");
  } catch {
    return { ...EMPTY_STATE };
  }
  try {
    const parsed: unknown = JSON.parse(raw);
    if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed)) return { ...EMPTY_STATE };
    const record = parsed as Record<string, unknown>;
    return {
      version: 1,
      lastSweepAt: typeof record.lastSweepAt === "number" && Number.isFinite(record.lastSweepAt) ? record.lastSweepAt : null,
      runs: typeof record.runs === "number" && Number.isFinite(record.runs) ? Math.max(0, Math.floor(record.runs)) : 0,
      paused: record.paused === true,
    };
  } catch {
    return { ...EMPTY_STATE };
  }
}

/** Temp file + rename in the same directory, mode 0600 (the skills dir 0700). */
export function writeCuratorState(homeDir: string, state: CuratorState): void {
  const file = curatorStatePath(homeDir);
  mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
  const tmp = path.join(path.dirname(file), `.${path.basename(file)}.tmp-${process.pid}-${randomBytes(4).toString("hex")}`);
  writeFileSync(tmp, `${JSON.stringify(state)}\n`, { mode: 0o600 });
  renameSync(tmp, file);
}

export function setCuratorPaused(homeDir: string, paused: boolean): CuratorState {
  const state = { ...readCuratorState(homeDir), paused };
  writeCuratorState(homeDir, state);
  return state;
}

// ---------------------------------------------------------------------------
// Pure planning
// ---------------------------------------------------------------------------

/** One row of the stale report. */
export interface SkillHealth {
  /** `profile/<name>` | `project/<slug>/<name>` | `repo/<name>`. */
  skillId: string;
  name: string;
  scope: "profile" | "project" | "repo";
  projectSlug: string | null;
  /** Unix seconds of the last telemetry event. */
  lastActivityAt: number;
  inactiveDays: number;
  createdBy: "agent" | "user";
  pinned: boolean;
}

export interface SweepPlan {
  /** Every active skill idle for more than `staleAfterDays` — a report, nothing is done to them. */
  stale: SkillHealth[];
  /** The subset the sweep archives: agent-created, unpinned, profile / project tier, idle for more than `archiveAfterDays`. */
  archive: SkillHealth[];
}

function healthOf(skillIdValue: string, state: UsageSkillState, now: number): SkillHealth | null {
  const parts = skillIdValue.split("/");
  const scope = parts[0];
  let name: string | undefined;
  let projectSlug: string | null = null;
  if (scope === "profile" || scope === "repo") {
    name = parts[1];
  } else if (scope === "project" && parts.length === 3) {
    projectSlug = parts[1] ?? null;
    name = parts[2];
  }
  if ((scope !== "profile" && scope !== "project" && scope !== "repo") || name === undefined || name.length === 0) return null;
  if (state.lastActivityAt === null) return null;
  return {
    skillId: skillIdValue,
    name,
    scope,
    projectSlug,
    lastActivityAt: state.lastActivityAt,
    inactiveDays: Math.floor((now - state.lastActivityAt) / DAY),
    createdBy: state.createdBy,
    pinned: state.pinned,
  };
}

/**
 * Pure. `stale` lists every active skill of the snapshot (any creator, any
 * tier, pinned included) with `inactiveDays > staleAfterDays`; `archive` is
 * the subset with `createdBy === "agent"`, not pinned, profile / project
 * tier and `inactiveDays > archiveAfterDays`. Both are sorted by skill id.
 */
export function planSweep(snapshot: UsageSnapshot, config: AppConfig, now: number): SweepPlan {
  const { staleAfterDays, archiveAfterDays } = config.skills.curator;
  const stale: SkillHealth[] = [];
  const archive: SkillHealth[] = [];
  for (const [id, state] of Object.entries(snapshot.skills)) {
    if (state.state !== "active" || state.absorbedInto !== null) continue;
    const health = healthOf(id, state, now);
    if (health === null || health.inactiveDays <= staleAfterDays) continue;
    stale.push(health);
    if (
      health.createdBy === "agent" &&
      !health.pinned &&
      (health.scope === "profile" || health.scope === "project") &&
      health.inactiveDays > archiveAfterDays
    ) {
      archive.push(health);
    }
  }
  const byId = (a: SkillHealth, b: SkillHealth): number => (a.skillId < b.skillId ? -1 : a.skillId > b.skillId ? 1 : 0);
  return { stale: stale.sort(byId), archive: archive.sort(byId) };
}

// ---------------------------------------------------------------------------
// Lock: `mkdir .curator.lock` holding the pid
// ---------------------------------------------------------------------------

export class CuratorLockedError extends Error {
  readonly pid: number;
  constructor(pid: number) {
    super(`curator run already in progress (pid ${pid})`);
    this.name = "CuratorLockedError";
    this.pid = pid;
  }
}

export interface CuratorLock {
  release(): void;
}

function readLockPid(lockPath: string): number | null {
  let raw: string;
  try {
    raw = readFileSync(path.join(lockPath, "pid"), "utf8");
  } catch {
    return null;
  }
  const trimmed = raw.trim();
  return /^\d+$/.test(trimmed) ? Number(trimmed) : null;
}

/** `process.kill(pid, 0)` succeeds (or is refused with EPERM) exactly when the process exists. */
function isAlive(pid: number): boolean {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return (err as NodeJS.ErrnoException).code === "EPERM";
  }
}

/**
 * Takes the sweep lock: `mkdirSync` of `<homeDir>/skills/.curator.lock` with
 * the pid written into `pid` inside. A directory held by a live pid refuses
 * the run (CuratorLockedError, the message carries that pid); one left by a
 * dead process (or without a readable pid) is removed first.
 */
export function acquireCuratorLock(homeDir: string, pid: number = process.pid): CuratorLock {
  const lockPath = curatorLockPath(homeDir);
  mkdirSync(path.dirname(lockPath), { recursive: true, mode: 0o700 });
  const tryMkdir = (): boolean => {
    try {
      mkdirSync(lockPath, { mode: 0o700 });
      return true;
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === "EEXIST") return false;
      throw err;
    }
  };
  const release = (): void => {
    try {
      rmSync(lockPath, { recursive: true, force: true });
    } catch {
      // Best-effort: a missing directory is fine.
    }
  };
  const taken = (): CuratorLock => {
    writeFileSync(path.join(lockPath, "pid"), `${pid}\n`, { mode: 0o600 });
    return { release };
  };

  if (tryMkdir()) return taken();
  const holder = readLockPid(lockPath);
  if (holder !== null && isAlive(holder)) throw new CuratorLockedError(holder);
  if (holder === null) {
    // No readable pid: either a crash between mkdir and the pid write, or that
    // window is open RIGHT NOW in another process. A young directory is given
    // the benefit of the doubt; an old one is a leftover and goes.
    let ageMs = Number.POSITIVE_INFINITY;
    try {
      ageMs = Date.now() - statSync(lockPath).mtimeMs;
    } catch {
      // Gone already: fall through to the retry.
    }
    if (ageMs < LOCK_GRACE_MS) throw new CuratorLockedError(0);
  }
  release();
  if (!tryMkdir()) throw new CuratorLockedError(holder ?? 0);
  return taken();
}

// ---------------------------------------------------------------------------
// Operations used by the CLI
// ---------------------------------------------------------------------------

export interface CuratorOpResult {
  skillId: string;
  name: string;
  ledgerId: string;
  backup?: string;
}

type HubSkillRef = { scope: "profile" | "project"; projectSlug?: string | null; name: string };

function toOpResult(op: AppliedOp): CuratorOpResult {
  return {
    skillId: op.skillId,
    name: op.name,
    ledgerId: op.ledgerId,
    ...(op.backup !== undefined ? { backup: op.backup } : {}),
  };
}

/** Archives a hub skill by hand (backup -> `.archive/` -> ledger `archive` -> usage). A pinned skill is refused. */
export function archiveSkill(homeDir: string, config: AppConfig, skill: HubSkillRef, options: { secrets?: string[] } = {}): CuratorOpResult {
  const id = skillId(skill.scope, skill.projectSlug ?? null, skill.name);
  if (readUsage(homeDir).skills[id]?.pinned === true) throw new Error(`skill "${id}" is pinned; unpin it first`);
  const { applied, rejected } = applyOps(
    homeDir,
    config,
    [{ kind: "archive", scope: skill.scope, projectSlug: skill.projectSlug ?? null, name: skill.name, summary: "archived by user" }],
    { actor: "user", secrets: options.secrets ?? [] },
  );
  const op = applied[0];
  if (op === undefined) throw new Error(rejected[0]?.reason ?? `archiving ${id} failed`);
  return toOpResult(op);
}

/** Moves an archived skill back into its tier (ledger `restore` -> usage `restore`). */
export function restoreSkill(homeDir: string, config: AppConfig, skill: HubSkillRef, options: { secrets?: string[] } = {}): CuratorOpResult {
  const id = skillId(skill.scope, skill.projectSlug ?? null, skill.name);
  const { applied, rejected } = applyOps(
    homeDir,
    config,
    [{ kind: "restore", scope: skill.scope, projectSlug: skill.projectSlug ?? null, name: skill.name, summary: "restored by user" }],
    { actor: "user", secrets: options.secrets ?? [] },
  );
  const op = applied[0];
  if (op === undefined) throw new Error(rejected[0]?.reason ?? `restoring ${id} failed`);
  return toOpResult(op);
}

function recordPin(homeDir: string, skillIdValue: string, pinned: boolean): CuratorOpResult {
  const trimmed = skillIdValue.trim();
  if (trimmed.length === 0) throw new Error("a skill id is required");
  const ledgerId = newLedgerId();
  const action: LedgerAction = pinned ? "pin" : "unpin";
  const summary = `${pinned ? "pinned" : "unpinned"} ${trimmed}`;
  appendLedger(homeDir, { id: ledgerId, actor: "user", action, skillId: trimmed, summary });
  recordUsage(homeDir, { id: trimmed, type: action, by: "user", detail: summary });
  return { skillId: trimmed, name: trimmed.slice(trimmed.lastIndexOf("/") + 1), ledgerId };
}

/** Exempts a skill from every curator transition (ledger + usage `pin`). Works for any tier. */
export function pinSkill(homeDir: string, skillIdValue: string): CuratorOpResult {
  return recordPin(homeDir, skillIdValue, true);
}

/** Lifts the exemption (ledger + usage `unpin`). */
export function unpinSkill(homeDir: string, skillIdValue: string): CuratorOpResult {
  return recordPin(homeDir, skillIdValue, false);
}

/** Archived skills by their `.archive/<scope>--[<slug>--]<name>` directory, sorted by id. */
export function listArchivedSkills(homeDir: string): Array<{ skillId: string; dir: string }> {
  let entries: Dirent[];
  try {
    entries = readdirSync(archiveRoot(homeDir), { withFileTypes: true });
  } catch {
    return [];
  }
  const snapshot = readUsage(homeDir).skills;
  const out: Array<{ skillId: string; dir: string }> = [];
  for (const entry of entries) {
    if (!entry.isDirectory() && !entry.isFile()) continue;
    if (entry.name.startsWith(".")) continue;
    const parts = entry.name.split("--");
    let id: string | null = null;
    if (parts.length === 2) id = `${parts[0]}/${parts[1]}`;
    else if (parts.length === 3) {
      // `project--<slug>--<name>`; a profile skill whose name contains "--"
      // is resolved through the telemetry when it has any.
      const asProject = `project/${parts[1]}/${parts[2]}`;
      const asProfile = `${parts[0]}/${parts.slice(1).join("--")}`;
      id = snapshot[asProfile] !== undefined && snapshot[asProject] === undefined ? asProfile : asProject;
    }
    if (id === null) continue;
    out.push({ skillId: id, dir: path.join(archiveRoot(homeDir), entry.name) });
  }
  return out.sort((a, b) => (a.skillId < b.skillId ? -1 : a.skillId > b.skillId ? 1 : 0));
}

/** `l_<unix-ms>_<6 hex>…` -> the ledger timestamp in ms; null for any other name. */
function ledgerTimestampMs(name: string): number | null {
  const match = /^l_(\d+)_[0-9a-f]{6}\b/.exec(name);
  return match === null ? null : Number(match[1]);
}

/**
 * Deletes `.backups` entries older than `maxAgeDays` (30): the ledger
 * timestamp decides for `<ledgerId>-<skill>.tar.gz`, the mtime for anything
 * else (leftover temp files included). Never touches anything outside the
 * backups directory. Returns the removed names, sorted.
 */
export function pruneBackups(homeDir: string, now: number = Date.now() / 1000, maxAgeDays: number = PRUNE_MAX_AGE_DAYS): string[] {
  const root = backupsDir(homeDir);
  let entries: Dirent[];
  try {
    entries = readdirSync(root, { withFileTypes: true });
  } catch {
    return [];
  }
  const cutoffMs = (now - maxAgeDays * DAY) * 1000;
  const removed: string[] = [];
  for (const entry of entries) {
    const full = path.join(root, entry.name);
    let stampMs = ledgerTimestampMs(entry.name);
    if (stampMs === null) {
      try {
        stampMs = statSync(full).mtimeMs;
      } catch {
        // Vanished between readdir and stat (a concurrent backup rename): nothing to prune.
        continue;
      }
    }
    if (stampMs > cutoffMs) continue;
    rmSync(full, { recursive: true, force: true });
    removed.push(entry.name);
  }
  return removed.sort();
}

// ---------------------------------------------------------------------------
// Consolidation (model-assisted)
// ---------------------------------------------------------------------------

export interface ConsolidationSkill {
  skillId: string;
  name: string;
  scope: "profile" | "project";
  projectSlug: string | null;
  /** The SKILL.md text. */
  text: string;
}

/** One merge as the curator model proposes it; `absorbs` are skill ids. */
export interface MergeCandidate {
  name: string;
  description: string;
  body: string;
  absorbs: string[];
}

export class ConsolidationParseError extends Error {
  /** The text that could not be parsed. */
  readonly text: string;
  constructor(message: string, text: string) {
    super(message);
    this.name = "ConsolidationParseError";
    this.text = text;
  }
}

/** System-prompt appendix of the curator session: read-only, JSON-only answer. */
export const CURATOR_SYSTEM_PROMPT_APPEND = [
  "You are acting as the curator of the agy-hub skills library.",
  "This session is read-only: do not run commands, do not read or write files; everything you need is in the user message.",
  "Answer with exactly ONE JSON object and nothing else — no prose before or after, no Markdown fences.",
  'Shape: {"merges":[{"name":"<kebab-case-umbrella-name>","description":"Use when <trigger>. <what it gives>.","body":"<markdown body>","absorbs":["profile/<name>","project/<slug>/<name>"]}]}',
  'Merge only skills that genuinely overlap (two or more per merge); the umbrella must keep every rule of the skills it absorbs. Return {"merges":[]} when nothing overlaps — that is a valid and common answer.',
  "`absorbs` must use the exact skill ids shown in the headings.",
].join("\n");

/** The consolidation prompt: role, rules, then every skill as `### <id>` + text, whole skills dropped from the end to fit `maxChars`. */
export function buildConsolidationPrompt(skills: readonly ConsolidationSkill[], maxChars: number = MAX_PROMPT_CHARS): string {
  const header = [
    "Consolidate the overlapping skills below into umbrella skills.",
    "Return ONE JSON object: {\"merges\":[{\"name\":…,\"description\":…,\"body\":…,\"absorbs\":[…]}]}.",
    "Rules for every merge:",
    "- Merge only skills that overlap; leave distinct skills alone. Return {\"merges\":[]} when nothing overlaps.",
    "- `absorbs` lists the exact skill ids from the headings below (two or more per merge).",
    "- The umbrella `body` keeps every rule of the absorbed skills and nothing else.",
    WRITING_DISCIPLINE,
    "",
    "Skills:",
  ];
  const fixed = `${header.join("\n")}\n`;
  const blocks = skills.map((skill) => `### ${skill.skillId}\n${skill.text.trim()}\n`);
  const kept: string[] = [];
  let used = fixed.length;
  for (const block of blocks) {
    if (used + block.length + 1 > maxChars) break;
    kept.push(block);
    used += block.length + 1;
  }
  return kept.length === 0 ? fixed : `${fixed}\n${kept.join("\n")}`;
}

const mergeSchema = z.object({
  name: z.string(),
  description: z.string(),
  body: z.string(),
  absorbs: z.array(z.string()).default([]),
});
const mergesSchema = z.object({ merges: z.array(mergeSchema).default([]) });

/** First balanced `{…}` block + zod; unknown keys are stripped, a shape mismatch throws ConsolidationParseError. */
export function parseMerges(text: string): MergeCandidate[] {
  const json = extractJsonObject(text);
  if (json === null) throw new ConsolidationParseError("no JSON object in the curator answer", text);
  let parsed: z.output<typeof mergesSchema>;
  try {
    parsed = mergesSchema.parse(JSON.parse(json));
  } catch (err) {
    throw new ConsolidationParseError(`invalid merges JSON: ${errorMessage(err)}`, text);
  }
  return parsed.merges.map((merge) => ({
    name: merge.name,
    description: merge.description,
    body: merge.body,
    absorbs: merge.absorbs.map((id) => id.trim()).filter((id) => id.length > 0),
  }));
}

export type ConsolidationStatus = "applied" | "noop" | "skipped";

export interface AbsorbedSkill {
  skillId: string;
  /** The `absorb` ledger entry. */
  ledgerId: string;
}

export interface AppliedMerge {
  umbrellaId: string;
  name: string;
  /** `create` for a new umbrella, `patch` when the umbrella existed and its body was replaced. */
  op: "create" | "patch";
  ledgerId: string;
  absorbed: AbsorbedSkill[];
}

export interface RejectedMerge {
  name: string;
  skillId: string;
  reason: string;
}

export interface ConsolidationResult {
  status: ConsolidationStatus;
  /** Why a run was skipped (`below_min_skills`, `disabled`, `no_runner`, `quota`, `parse_failed: …`, a timeout or the model error). */
  reason?: string;
  /** Agent-created, active, unpinned skills offered to the model. */
  candidates: number;
  merges: AppliedMerge[];
  rejected: RejectedMerge[];
}

/** Agent-created, active, unpinned profile / project skills whose SKILL.md exists, sorted by id. */
function consolidationCandidates(homeDir: string, config: AppConfig): ConsolidationSkill[] {
  const out: ConsolidationSkill[] = [];
  const slugs = new Set(config.projects.map((project) => project.slug));
  for (const [id, state] of Object.entries(readUsage(homeDir).skills)) {
    if (state.state !== "active" || state.createdBy !== "agent" || state.pinned || state.absorbedInto !== null) continue;
    const parts = id.split("/");
    let skill: ConsolidationSkill;
    if (parts[0] === "profile" && parts.length === 2 && parts[1] !== undefined) {
      skill = { skillId: id, name: parts[1], scope: "profile", projectSlug: null, text: "" };
    } else if (parts[0] === "project" && parts.length === 3 && parts[1] !== undefined && parts[2] !== undefined && slugs.has(parts[1])) {
      skill = { skillId: id, name: parts[2], scope: "project", projectSlug: parts[1], text: "" };
    } else {
      continue;
    }
    if (!SKILL_NAME_RE.test(skill.name)) continue;
    const skillMd = path.join(
      skill.scope === "project" ? projectSkillsDir(homeDir, skill.projectSlug ?? "") : profileSkillsDir(homeDir),
      skill.name,
      "SKILL.md",
    );
    if (!existsSync(skillMd)) continue;
    try {
      skill.text = readFileSync(skillMd, "utf8");
    } catch {
      continue;
    }
    out.push(skill);
  }
  return out.sort((a, b) => (a.skillId < b.skillId ? -1 : a.skillId > b.skillId ? 1 : 0));
}

/**
 * One ephemeral read-only session that may merge overlapping agent skills
 * (spec §9). Never throws: a model / API failure, a timeout or an abort
 * returns `status: "skipped"` with the reason; each merge is validated and
 * applied on its own through `applyOps` (actor `curator`), the absorbed
 * skills are archived right after a successful umbrella write with ledger
 * `absorb` + usage `absorb` (so the snapshot carries `absorbedInto`).
 */
export async function consolidateSkills(deps: {
  homeDir: string;
  config: AppConfig;
  runner: AgentRunner;
  secrets?: string[];
  signal?: AbortSignal;
  timeoutMs?: number;
  now?: () => number;
}): Promise<ConsolidationResult> {
  const config = deps.config;
  const now = () => Math.floor((deps.now ?? (() => Date.now() / 1000))());
  let secrets: string[] = [];
  try {
    secrets = deps.secrets ?? loadSkillSecrets(deps.homeDir);
  } catch {
    secrets = [];
  }
  const red = (text: string): string => redactLessonText(text, secrets);
  const candidates = consolidationCandidates(deps.homeDir, config);
  const merges: AppliedMerge[] = [];
  const rejected: RejectedMerge[] = [];

  if (candidates.length < config.skills.curator.consolidateMinSkills) {
    return { status: "skipped", reason: "below_min_skills", candidates: candidates.length, merges, rejected };
  }

  const controller = new AbortController();
  let timedOut = false;
  const timer = setTimeout(() => {
    timedOut = true;
    controller.abort();
  }, deps.timeoutMs ?? config.skills.reflectorTimeoutSec * 1000);
  const external = deps.signal;
  const onExternalAbort = (): void => controller.abort();
  if (external !== undefined) {
    if (external.aborted) onExternalAbort();
    else external.addEventListener("abort", onExternalAbort, { once: true });
  }
  const skipped = (reason: string): ConsolidationResult => ({ status: "skipped", reason, candidates: candidates.length, merges, rejected });
  /** Maps an abort / rejection after an awaited step. */
  const failure = (err: unknown): ConsolidationResult => {
    if (timedOut) return skipped("timeout");
    if (external?.aborted) return skipped("aborted");
    return skipped(red(errorMessage(err)).slice(0, MAX_REASON_CHARS));
  };

  let sessionId: string | null = null;
  try {
    try {
      const started = await raceAbort(
        deps.runner.startSession({ cwd: deps.homeDir, model: config.models.curator, systemPromptAppend: CURATOR_SYSTEM_PROMPT_APPEND }),
        controller.signal,
        "curator session aborted",
      );
      sessionId = started.sessionId;
    } catch (err) {
      return failure(err);
    }
    const sid = sessionId;
    let text: string;
    try {
      const turn = await raceAbort(
        deps.runner.sendPrompt(sid, buildConsolidationPrompt(candidates), { signal: controller.signal }),
        controller.signal,
        "curator session aborted",
      );
      if (turn.cancelled) throw new Error("curator turn cancelled");
      text = turn.text;
    } catch (err) {
      return failure(err);
    }
    if (isQuotaTurnText(text)) return skipped("quota");
    let proposed: MergeCandidate[];
    try {
      proposed = parseMerges(text);
    } catch (err) {
      if (err instanceof ConsolidationParseError) return skipped(`parse_failed: ${err.message.slice(0, MAX_REASON_CHARS)}`);
      throw err;
    }

    // The candidate set shrinks after every successful merge: a skill is absorbed once.
    const available = new Map(candidates.map((skill) => [skill.skillId, skill]));
    const snapshot = readUsage(deps.homeDir).skills;
    const reject = (name: string, reason: string): void => {
      const safeName = red(name).trim();
      const target = SKILL_NAME_RE.test(safeName) ? skillId("profile", null, safeName) : safeName;
      appendLedger(deps.homeDir, { actor: "curator", action: "reject", skillId: target, summary: red(reason) });
      rejected.push({ name: safeName, skillId: target, reason: red(reason) });
    };

    for (const merge of proposed) {
      const name = red(merge.name).trim();
      const description = red(merge.description).trim();
      const body = red(merge.body);
      let forbidden: RegExp | null = null;
      for (const field of [name, description, body]) {
        forbidden = findForbiddenPattern(field, config.skills.forbiddenPatterns);
        if (forbidden !== null) break;
      }
      if (forbidden !== null) {
        reject(name, `forbidden pattern: ${forbidden.source}`);
        continue;
      }
      if (!SKILL_NAME_RE.test(name)) {
        reject(name, `invalid skill name "${name}"`);
        continue;
      }
      if (description.length < DESCRIPTION_MIN_CHARS || description.length > DESCRIPTION_MAX_CHARS || !description.startsWith("Use when ")) {
        reject(name, `description must be ${DESCRIPTION_MIN_CHARS}-${DESCRIPTION_MAX_CHARS} characters starting with "Use when "`);
        continue;
      }
      if (body.trim().length === 0) {
        reject(name, "empty body");
        continue;
      }
      if (Buffer.byteLength(body, "utf8") > config.skills.maxSkillBytes) {
        reject(name, `body exceeds maxSkillBytes (${config.skills.maxSkillBytes} bytes)`);
        continue;
      }
      // A merge is a merge: one proposed absorb is a rename, not a consolidation.
      // (Pinned / already-absorbed absorbs are dropped below; one survivor of a
      // larger proposal still counts.)
      if (merge.absorbs.length < 2) {
        reject(name, "a merge must absorb at least two skills");
        continue;
      }
      const absorbs = [...new Set(merge.absorbs)].filter((id) => available.has(id) && available.get(id)?.name !== name);
      if (absorbs.length === 0) {
        reject(name, "no absorbable skill (not agent-created, pinned, already absorbed or unknown)");
        continue;
      }
      const absorbSlugs = new Set(absorbs.map((id) => available.get(id)?.projectSlug ?? null));
      const umbrellaScope = absorbSlugs.size === 1 && !absorbSlugs.has(null) ? "project" : "profile";
      const umbrellaSlug = umbrellaScope === "project" ? (absorbs.map((id) => available.get(id)?.projectSlug ?? null)[0] ?? null) : null;
      const umbrellaId = skillId(umbrellaScope, umbrellaSlug, name);
      if (snapshot[umbrellaId]?.pinned === true) {
        reject(name, `umbrella "${umbrellaId}" is pinned`);
        continue;
      }
      const root = umbrellaScope === "project" ? projectSkillsDir(deps.homeDir, umbrellaSlug ?? "") : profileSkillsDir(deps.homeDir);
      const exists = existsSync(path.join(root, name, "SKILL.md"));
      const summary = `consolidated ${absorbs.length} skill(s) by curator: ${absorbs.join(", ")}`;
      const op =
        exists
          ? ({ kind: "patch", scope: umbrellaScope, projectSlug: umbrellaSlug, name, mode: "replace_body", text: body, maxBytes: config.skills.maxSkillBytes, summary } as const)
          : ({ kind: "create", scope: umbrellaScope, projectSlug: umbrellaSlug, name, description, body, summary } as const);
      const written = applyOps(deps.homeDir, config, [op], { actor: "curator", secrets });
      const umbrella = written.applied[0];
      if (umbrella === undefined) {
        reject(name, written.rejected[0]?.reason ?? "umbrella write failed");
        continue;
      }
      const absorbed: AbsorbedSkill[] = [];
      for (const id of absorbs) {
        const target = available.get(id);
        if (target === undefined) continue;
        const archived = applyOps(
          deps.homeDir,
          config,
          [{ kind: "archive", scope: target.scope, projectSlug: target.projectSlug, name: target.name, summary: `absorbed into ${umbrellaId} by curator` }],
          { actor: "curator", secrets },
        );
        if (archived.applied[0] === undefined) {
          rejected.push({ name: target.name, skillId: id, reason: archived.rejected[0]?.reason ?? "archive failed" });
          continue;
        }
        const absorbLedgerId = newLedgerId();
        appendLedger(deps.homeDir, { id: absorbLedgerId, actor: "curator", action: "absorb", skillId: id, summary: `absorbed into ${umbrellaId}` });
        recordUsage(deps.homeDir, { id, type: "absorb", by: "curator", detail: umbrellaId, ts: now() });
        available.delete(id);
        absorbed.push({ skillId: id, ledgerId: absorbLedgerId });
      }
      merges.push({
        umbrellaId: umbrella.skillId,
        name,
        op: umbrella.kind === "create" ? "create" : "patch",
        ledgerId: umbrella.ledgerId,
        absorbed,
      });
    }
    return { status: merges.length > 0 ? "applied" : "noop", candidates: candidates.length, merges, rejected };
  } finally {
    clearTimeout(timer);
    external?.removeEventListener("abort", onExternalAbort);
    if (sessionId !== null) {
      try {
        await deps.runner.closeSession(sessionId);
      } catch {
        // Best-effort session close.
      }
    }
  }
}

// ---------------------------------------------------------------------------
// Sweep
// ---------------------------------------------------------------------------

export interface SweepOptions {
  homeDir: string;
  config: AppConfig;
  /** Unix seconds; default Date.now()/1000. */
  now?: number;
  /** One fresh read-only curator runner for the consolidation session; absent -> consolidation skipped (`no_runner`). */
  runnerFactory?: () => AgentRunner;
  /** Default `config.skills.curator.consolidate`; false -> skipped (`disabled`). */
  consolidate?: boolean;
  /** Secret values for the apply pipeline; default loadSkillSecrets(homeDir). */
  secrets?: string[];
  /** Daemon teardown: aborts the consolidation session. */
  signal?: AbortSignal;
  /** Consolidation session timeout; default `skills.reflectorTimeoutSec * 1000`. */
  timeoutMs?: number;
  /** Pid written into the lock; default process.pid. */
  pid?: number;
}

export interface ArchivedSkill {
  skillId: string;
  name: string;
  ledgerId: string;
  backup?: string;
  inactiveDays: number;
}

export interface SweepFailure {
  skillId: string;
  reason: string;
}

export interface SweepResult {
  /** Unix seconds the sweep was planned at. */
  ranAt: number;
  stale: SkillHealth[];
  archived: ArchivedSkill[];
  /** Transitions the plan wanted but that failed (missing dir, unknown project, …). */
  failed: SweepFailure[];
  consolidation: ConsolidationResult;
}

/**
 * One sweep: lock -> fold -> every planned archive through `applyOps`
 * (backup -> `.archive/<id>/` -> ledger `archive` -> usage `archive`) ->
 * consolidation -> `.curator.json` (`lastSweepAt`, `runs`). Only the lock
 * refusal (CuratorLockedError) and an unexpected error propagate; a failing
 * transition is reported in `failed` and a failing consolidation session is
 * `skipped` — the sweep still completes and records its state.
 */
export async function runCuratorSweep(options: SweepOptions): Promise<SweepResult> {
  const { homeDir, config } = options;
  const now = Math.floor(options.now ?? Date.now() / 1000);
  const lock = acquireCuratorLock(homeDir, options.pid);
  try {
    let secrets = options.secrets ?? [];
    if (options.secrets === undefined) {
      try {
        secrets = loadSkillSecrets(homeDir);
      } catch {
        secrets = [];
      }
    }
    const plan = planSweep(readUsage(homeDir), config, now);
    const archived: ArchivedSkill[] = [];
    const failed: SweepFailure[] = [];
    const slugs = new Set(config.projects.map((project) => project.slug));
    for (const entry of plan.archive) {
      if (entry.scope === "project" && !slugs.has(entry.projectSlug ?? "")) {
        failed.push({ skillId: entry.skillId, reason: `unknown project "${entry.projectSlug}"` });
        continue;
      }
      const { applied, rejected } = applyOps(
        homeDir,
        config,
        [
          {
            kind: "archive",
            scope: entry.scope,
            projectSlug: entry.projectSlug,
            name: entry.name,
            summary: `archived by curator: inactive for ${entry.inactiveDays} days`,
          },
        ],
        { actor: "curator", secrets },
      );
      const op = applied[0];
      if (op === undefined) {
        failed.push({ skillId: entry.skillId, reason: rejected[0]?.reason ?? "archive failed" });
        continue;
      }
      archived.push({
        skillId: op.skillId,
        name: op.name,
        ledgerId: op.ledgerId,
        ...(op.backup !== undefined ? { backup: op.backup } : {}),
        inactiveDays: entry.inactiveDays,
      });
    }

    const empty = { candidates: 0, merges: [] as AppliedMerge[], rejected: [] as RejectedMerge[] };
    const consolidate = options.consolidate ?? config.skills.curator.consolidate;
    let consolidation: ConsolidationResult;
    if (!consolidate) {
      consolidation = { status: "skipped", reason: "disabled", ...empty };
    } else if (options.runnerFactory === undefined) {
      consolidation = { status: "skipped", reason: "no_runner", ...empty };
    } else {
      const runner = options.runnerFactory();
      try {
        consolidation = await consolidateSkills({
          homeDir,
          config,
          runner,
          secrets,
          ...(options.signal !== undefined ? { signal: options.signal } : {}),
          ...(options.timeoutMs !== undefined ? { timeoutMs: options.timeoutMs } : {}),
          now: () => now,
        });
      } finally {
        try {
          await runner.close();
        } catch {
          // Best-effort runner close.
        }
      }
    }

    const state = readCuratorState(homeDir);
    writeCuratorState(homeDir, { ...state, lastSweepAt: now, runs: state.runs + 1 });
    return { ranAt: now, stale: plan.stale, archived, failed, consolidation };
  } finally {
    lock.release();
  }
}

/** `🧹 Curator: <n> stale, <m> archived, consolidation applied|skipped|noop` — the log / chat line. */
export function summarizeSweep(result: SweepResult): string {
  return `🧹 Curator: ${result.stale.length} stale, ${result.archived.length} archived, consolidation ${result.consolidation.status}`;
}

// ---------------------------------------------------------------------------
// Scheduler (daemon)
// ---------------------------------------------------------------------------

export type SweepGate = "run" | "disabled" | "paused" | "in_flight" | "busy" | "too_soon";

export interface CuratorSchedulerDeps {
  homeDir: string;
  config: AppConfig;
  /** The daemon passes `dispatcher.inProgress === 0 && !approvals.hasPending() && reflectionHook.inFlight === 0`; default always idle. */
  isIdle?: () => boolean;
  runnerFactory?: () => AgentRunner;
  secrets?: string[];
  /** Unix seconds; default Date.now()/1000. */
  now?: () => number;
  /** Default 60 000. */
  tickMs?: number;
  /** Test hook; default runCuratorSweep. */
  runSweep?: (options: SweepOptions) => Promise<SweepResult>;
  /** Receives `summarizeSweep(result)` and the result after every completed sweep (the daemon logs it and posts it to the chat). */
  onResult?: (summary: string, result: SweepResult) => void;
  log?: (message: string) => void;
}

/**
 * Ticks every `tickMs`; a run needs `curator.enabled`, not paused,
 * `intervalHours` since the last sweep and `minIdleMinutes` of idleness
 * (observed through `isIdle()` on consecutive ticks). `runNow()` skips the
 * cadence gates (it still refuses when disabled or already running).
 */
export class CuratorScheduler {
  private timer: ReturnType<typeof setInterval> | null = null;
  private current: Promise<SweepResult | null> | null = null;
  private controller: AbortController | null = null;
  private idleSince: number | null = null;

  constructor(private readonly deps: CuratorSchedulerDeps) {}

  get running(): boolean {
    return this.current !== null;
  }

  start(): void {
    if (this.timer !== null) return;
    this.timer = setInterval(() => {
      void this.tick();
    }, this.deps.tickMs ?? 60_000);
    this.timer.unref?.();
  }

  /** Idempotent; clears the timer, aborts a running sweep and waits for it (bounded). */
  async stop(): Promise<void> {
    if (this.timer !== null) {
      clearInterval(this.timer);
      this.timer = null;
    }
    this.controller?.abort();
    const current = this.current;
    if (current === null) return;
    await Promise.race([current, new Promise<null>((resolve) => setTimeout(() => resolve(null), STOP_WAIT_MS))]);
  }

  /** Pure decision over config, state, the in-flight flag, `isIdle()` and the idle tracker (which it advances). */
  gate(nowSeconds?: number): SweepGate {
    const config = this.deps.config;
    if (!config.skills.enabled || !config.skills.curator.enabled) return "disabled";
    const now = Math.floor(nowSeconds ?? (this.deps.now ?? (() => Date.now() / 1000))());
    const state = readCuratorState(this.deps.homeDir);
    if (state.paused) return "paused";
    if (this.running) return "in_flight";
    if (!(this.deps.isIdle?.() ?? true)) {
      this.idleSince = null;
      return "busy";
    }
    if (this.idleSince === null) this.idleSince = now;
    if (now - this.idleSince < config.skills.curator.minIdleMinutes * 60) return "busy";
    if (state.lastSweepAt !== null && now - state.lastSweepAt < config.skills.curator.intervalHours * 3600) return "too_soon";
    return "run";
  }

  /** One scheduler tick: runs a sweep only when `gate()` says `run`. Never rejects. */
  async tick(): Promise<SweepResult | null> {
    let decision: SweepGate;
    try {
      decision = this.gate();
    } catch (err) {
      try {
        this.deps.log?.(`curator tick failed: ${errorMessage(err)}`);
      } catch {
        // A broken logger must not break the scheduler.
      }
      return null;
    }
    if (decision !== "run") return null;
    return this.run();
  }

  /** Runs a sweep now, ignoring paused / interval / idle (the `curator run` path). */
  async runNow(): Promise<SweepResult | null> {
    const config = this.deps.config;
    if (!config.skills.enabled || !config.skills.curator.enabled) return null;
    return this.run();
  }

  private async run(): Promise<SweepResult | null> {
    if (this.current !== null) return null;
    const controller = new AbortController();
    this.controller = controller;
    const log = (message: string): void => {
      try {
        this.deps.log?.(message);
      } catch {
        // A broken logger must not break the scheduler.
      }
    };
    const promise = (async (): Promise<SweepResult | null> => {
      const runSweep = this.deps.runSweep ?? runCuratorSweep;
      const runnerFactory = this.deps.runnerFactory;
      try {
        const result = await runSweep({
          homeDir: this.deps.homeDir,
          config: this.deps.config,
          now: Math.floor((this.deps.now ?? (() => Date.now() / 1000))()),
          ...(runnerFactory !== undefined ? { runnerFactory } : {}),
          ...(this.deps.secrets !== undefined ? { secrets: this.deps.secrets } : {}),
          signal: controller.signal,
        });
        if (result === null) return null;
        const summary = summarizeSweep(result);
        try {
          this.deps.onResult?.(summary, result);
        } catch {
          // A broken chat hook must not break the scheduler.
        }
        return result;
      } catch (err) {
        if (controller.signal.aborted) log("curator sweep aborted");
        else if (err instanceof CuratorLockedError) log(`curator sweep skipped: ${err.message}`);
        else log(`curator sweep failed: ${errorMessage(err)}`);
        return null;
      } finally {
        this.idleSince = null;
      }
    })();
    this.current = promise;
    try {
      return await promise;
    } finally {
      if (this.current === promise) this.current = null;
      if (this.controller === controller) this.controller = null;
    }
  }
}
