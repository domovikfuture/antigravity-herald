// Reflector (spec §7.4, §8, §15, §17; Task 16): automatic lesson capture
// after a task settles. One ephemeral read-only ACP session, two turns —
// select candidates, then write the final lessons while seeing the current
// text of every skill it intends to extend — parsed from the first balanced
// `{…}` block with zod, then applied through src/skills/apply.ts (`auto`) or
// stored as a proposal (`propose`). Everything here is failure-isolated: the
// task record is already terminal and is never touched; the only writes are
// task events, one system chat message, the notice and the skills themselves.
// `reflectOnTask` never rejects.

import { readFileSync } from "node:fs";
import type { Database } from "bun:sqlite";
import { z } from "zod";
import type { AppConfig } from "../config";
import { isQuotaTurnText, type AgentRunner } from "../acp/runner";
import { appendMessage, insertTaskEvent } from "../kanban/state";
import {
  applyLessons,
  formatSkillMd,
  loadSkillSecrets,
  redactLessonText,
  saveProposal,
  type AppliedLesson,
  type Lesson,
  type RejectedLesson,
} from "./apply";
import { renderSkillsIndex } from "./render";
import { loadSkillCatalog, type SkillCatalog } from "./store";
import { errorMessage } from "../util";

// ---------------------------------------------------------------------------
// Types
// ---------------------------------------------------------------------------

export type ReflectionSkipReason =
  | "auto_learn_off"
  | "nothing_to_learn"
  | "model_unavailable"
  | "parse_failed"
  | "timeout"
  | "no_project";

/** What the daemon knows about the finished task (text fields RAW; redacted before any prompt). */
export interface ReflectionInput {
  taskId: string;
  title: string;
  body?: string;
  projectSlug?: string | null;
  /** PipelineOutcome kind as emitted by the dispatcher: done | failed | blocked. */
  outcomeKind: string;
  /** task.resultSummary (worker text + commits). */
  summary?: string | null;
  /** task.errorText. */
  errorText?: string | null;
  /** Final judge text (blocking issues / non-blocking notes); absent when the task had no judge. */
  judgeText?: string | null;
  failCount?: number;
  /** listTaskEvents(db, taskId). */
  events?: ReadonlyArray<{ kind: string; payload: Record<string, unknown>; createdAt: number }>;
}

export interface ReflectionDeps {
  homeDir: string;
  config: AppConfig;
  db: Database;
  /** The reflector's own runner (read-only session). */
  runner: AgentRunner;
  /** Secret values; omitted -> loadSkillSecrets(homeDir). */
  secrets?: string[];
  /** Unix seconds; default Date.now()/1000. */
  now?: () => number;
  /** Telegram / broadcast hook; exceptions are swallowed. */
  notify?: (text: string) => void;
  /** External abort (daemon teardown). */
  signal?: AbortSignal;
  /** Test override for skills.reflectorTimeoutSec * 1000. */
  timeoutMs?: number;
}

export type ReflectionOutcome =
  | { kind: "applied"; applied: AppliedLesson[]; rejected: RejectedLesson[] }
  | { kind: "proposed"; proposalId: string; lessons: Lesson[] }
  | { kind: "skipped"; reason: ReflectionSkipReason; detail?: string }
  | { kind: "failed"; reason: string };

/** Turn-1 answer: an existing skill to extend (`target` = its name) or a new one (`"NEW"`). */
export interface ReflectionCandidate {
  scope: "profile" | "project";
  target: string;
  workingTitle: string;
}

export class ReflectionParseError extends Error {
  /** The text that could not be parsed (the extracted block, or the whole answer). */
  readonly text: string;
  constructor(message: string, text: string) {
    super(message);
    this.name = "ReflectionParseError";
    this.text = text;
  }
}

// ---------------------------------------------------------------------------
// Prompt texts
// ---------------------------------------------------------------------------

const MAX_BODY_CHARS = 4000;
const MAX_SUMMARY_CHARS = 4000;
const MAX_ERROR_CHARS = 2000;
const MAX_JUDGE_CHARS = 6000;
const MAX_SKILL_TEXT_CHARS = 6000;
const MAX_EVENT_PAYLOAD_CHARS = 200;
const MAX_DETAIL_CHARS = 300;

/** The lesson-writing rules shared by both turn prompts (spec §5, §7.4). Deterministic constant. */
export const WRITING_DISCIPLINE = [
  "Writing discipline (every lesson):",
  "- Lessons, not logs: imperative rules with the reason; no dates, task ids, incident narration or repository history.",
  "- Generalise: a lesson must help a FUTURE task. Never describe this task's specifics — name the procedure or the pitfall, not the task.",
  '- Descriptions start with "Use when" and say what the skill does (10-200 characters); names are kebab-case (^[a-z0-9][a-z0-9-]{1,48}$).',
  "- At most 60 lines per skill; a patch is a short paragraph or a short bullet list.",
  "- No secrets, tokens, credentials, personal paths, company or employer names.",
  "- Lessons never become tasks and never touch repositories: the hub writes only the profile and project skill tiers after your answer.",
  '- "Nothing worth remembering" is the expected answer for a routine task; do not invent lessons.',
].join("\n");

/** System prompt append for the reflector session (read-only, JSON-only answers). Deterministic constant. */
export const REFLECTOR_SYSTEM_PROMPT_APPEND = [
  "You are the agy-hub reflector: a read-only session that decides whether a finished task taught something worth remembering as a skill.",
  "Never run tools: do not read or write files, do not run commands, do not run agy-hub skill commands — skill writes are reserved for the hub session and are applied by the hub after your answer.",
  "Answer every prompt with exactly one JSON object and nothing else — no prose, no code fences.",
].join("\n");

const JSON_ONLY_LINE = "Reply with ONLY one JSON object — no prose, no code fences.";

function truncateChars(text: string, max: number): string {
  return text.length > max ? `${text.slice(0, max)}\n… (truncated)` : text;
}

/**
 * Turn 1 (spec §7.4 "Select"): the finished task, the judge text, the task
 * events and the current skills index, plus the writing discipline and the
 * candidate JSON shape. Deterministic.
 */
export function buildReflectionPrompt(input: ReflectionInput, skillsIndex: string, maxCandidates: number): string {
  const lines: string[] = [];
  lines.push("You are the agy-hub reflector. A task just finished. Decide whether it taught something a FUTURE task should know.");
  lines.push(`Task ${input.taskId} — outcome: ${input.outcomeKind}`);
  lines.push(`Project: ${input.projectSlug && input.projectSlug.length > 0 ? input.projectSlug : "(none)"}`);
  lines.push(`Title: ${input.title}`);
  const body = input.body ?? "";
  if (body.trim().length > 0) lines.push(`Body:\n${truncateChars(body, MAX_BODY_CHARS)}`);
  const summary = input.summary ?? "";
  if (summary.trim().length > 0) lines.push(`Outcome summary / worker text:\n${truncateChars(summary, MAX_SUMMARY_CHARS)}`);
  const errorText = input.errorText ?? "";
  if (errorText.trim().length > 0) lines.push(`Error:\n${truncateChars(errorText, MAX_ERROR_CHARS)}`);
  const judgeText = input.judgeText ?? "";
  if (judgeText.trim().length > 0) lines.push(`Judge text:\n${truncateChars(judgeText, MAX_JUDGE_CHARS)}`);
  lines.push("Task events:");
  if ((input.events ?? []).length === 0) {
    lines.push("(none)");
  } else {
    for (const event of input.events ?? []) {
      lines.push(`- ${event.kind} ${truncateChars(JSON.stringify(event.payload), MAX_EVENT_PAYLOAD_CHARS)}`);
    }
  }
  lines.push("Current skills index:");
  lines.push(skillsIndex.trim().length > 0 ? skillsIndex : "(no skills yet)");
  lines.push(WRITING_DISCIPLINE);
  lines.push(`Select at most ${maxCandidates} candidates — an existing skill to extend (target = its name) or a NEW skill (target = "NEW") — or none.`);
  lines.push(JSON.stringify({
    candidates: [{ scope: "profile|project", target: "<existing name>|NEW", workingTitle: "one line" }],
    reason: "one line",
  }));
  lines.push('Reply {"candidates":[]} when nothing generalises.');
  lines.push(JSON_ONLY_LINE);
  return lines.join("\n");
}

/**
 * Turn 2 (spec §7.4 "Write"): every candidate with the current text of the
 * skill it targets (`null` = new skill), the writing discipline and the two
 * lesson JSON shapes. Deterministic.
 */
export function buildWritePrompt(candidates: readonly ReflectionCandidate[], skillTexts: readonly (string | null)[]): string {
  const lines: string[] = [];
  lines.push("You are the agy-hub reflector. Write the final lessons for the selected candidates.");
  lines.push("Candidates:");
  candidates.forEach((candidate, index) => {
    lines.push(`${index + 1}. [${candidate.scope}] target=${candidate.target} — ${candidate.workingTitle}`);
    lines.push("Current skill text:");
    const text = skillTexts[index] ?? null;
    lines.push(text === null ? "(new skill)" : truncateChars(text, MAX_SKILL_TEXT_CHARS));
  });
  lines.push(WRITING_DISCIPLINE);
  lines.push("Lesson JSON shapes:");
  lines.push(JSON.stringify({
    lessons: [
      {
        scope: "profile",
        op: "create",
        name: "<kebab-name>",
        description: "Use when <trigger>. <what it does>.",
        rationale: "one line",
        body: "markdown",
      },
    ],
  }));
  lines.push(JSON.stringify({
    lessons: [
      { scope: "profile", op: "patch", name: "<existing name>", rationale: "one line", patch: { mode: "append", text: "…" } },
    ],
  }));
  lines.push('patch.mode is "append" or "replace_section" (then add "heading"). A patch carries its text in patch.text only — never in body.');
  lines.push("Exactly one lesson per candidate, in the same order; for a patch, name is the target.");
  lines.push(JSON_ONLY_LINE);
  return lines.join("\n");
}

// ---------------------------------------------------------------------------
// Parsing
// ---------------------------------------------------------------------------

const optionalString = z.string().nullish().transform((value) => value ?? undefined);

const candidateSchema = z.object({
  scope: z.enum(["profile", "project"]).default("profile"),
  target: z.string().min(1),
  workingTitle: z.string().min(1),
});

const candidatesSchema = z.object({
  candidates: z.array(candidateSchema),
  reason: optionalString,
});

const patchSchema = z.object({
  mode: z.enum(["append", "replace_section"]),
  heading: optionalString,
  text: z.string(),
});

const lessonSchema = z.object({
  scope: z.enum(["profile", "project"]).default("profile"),
  op: z.enum(["create", "patch"]),
  name: z.string().min(1),
  description: optionalString,
  rationale: optionalString,
  body: optionalString,
  patch: patchSchema.nullish(),
});

const lessonsSchema = z.object({
  lessons: z.array(lessonSchema),
});

/**
 * First balanced `{…}` block of `text`, string-aware (braces inside JSON
 * strings do not count). Null when there is none (including truncated JSON).
 */
export function extractJsonObject(text: string): string | null {
  const start = text.indexOf("{");
  if (start < 0) return null;
  let depth = 0;
  let inString = false;
  let escaped = false;
  for (let i = start; i < text.length; i += 1) {
    const ch = text[i];
    if (inString) {
      if (escaped) escaped = false;
      else if (ch === "\\") escaped = true;
      else if (ch === '"') inString = false;
      continue;
    }
    if (ch === '"') inString = true;
    else if (ch === "{") depth += 1;
    else if (ch === "}") {
      depth -= 1;
      if (depth === 0) return text.slice(start, i + 1);
    }
  }
  return null;
}

/** Parsed JSON value of the first balanced block; throws ReflectionParseError otherwise. */
function parseBlock(text: string): unknown {
  const block = extractJsonObject(text);
  if (block === null) throw new ReflectionParseError("no JSON object in the reflector answer", text);
  let json: unknown;
  try {
    json = JSON.parse(block);
  } catch (err) {
    throw new ReflectionParseError(`invalid JSON: ${errorMessage(err)}`, block);
  }
  return json;
}

function describeIssues(error: z.ZodError): string {
  return error.issues
    .map((issue) => `${issue.path.map(String).join(".") || "<root>"}: ${issue.message}`)
    .join("; ")
    .slice(0, MAX_DETAIL_CHARS);
}

/**
 * Turn-1 answer -> candidates (extra keys stripped, sliced to `max`). Repeated
 * targets for the SAME existing skill are dropped keeping the first; several
 * `NEW` candidates stay distinct (they are different future skills). Throws
 * ReflectionParseError for missing / invalid JSON or a wrong shape.
 */
export function parseCandidates(text: string, max = Number.POSITIVE_INFINITY): ReflectionCandidate[] {
  const json = parseBlock(text);
  const parsed = candidatesSchema.safeParse(json);
  if (!parsed.success) throw new ReflectionParseError(`unexpected candidates shape: ${describeIssues(parsed.error)}`, JSON.stringify(json));
  const seen = new Set<string>();
  const result: ReflectionCandidate[] = [];
  for (const candidate of parsed.data.candidates) {
    if (candidate.target !== "NEW") {
      const key = `${candidate.scope} ${candidate.target}`;
      if (seen.has(key)) continue;
      seen.add(key);
    }
    result.push({ scope: candidate.scope, target: candidate.target, workingTitle: candidate.workingTitle });
    if (result.length >= max) break;
  }
  return result;
}

/** Turn-2 answer -> lessons (extra keys stripped, sliced to `max`). Throws ReflectionParseError like parseCandidates. */
export function parseLessons(text: string, max = Number.POSITIVE_INFINITY): Lesson[] {
  const json = parseBlock(text);
  const parsed = lessonsSchema.safeParse(json);
  if (!parsed.success) throw new ReflectionParseError(`unexpected lessons shape: ${describeIssues(parsed.error)}`, JSON.stringify(json));
  return parsed.data.lessons.slice(0, Math.max(0, max)).map((lesson): Lesson => {
    const result: Lesson = { scope: lesson.scope, op: lesson.op, name: lesson.name };
    if (lesson.description !== undefined) result.description = lesson.description;
    if (lesson.rationale !== undefined) result.rationale = lesson.rationale;
    if (lesson.body !== undefined) result.body = lesson.body;
    if (lesson.patch !== undefined && lesson.patch !== null) {
      result.patch = lesson.patch.heading === undefined ? { mode: lesson.patch.mode, text: lesson.patch.text } : { mode: lesson.patch.mode, heading: lesson.patch.heading, text: lesson.patch.text };
    }
    return result;
  });
}

// ---------------------------------------------------------------------------

/** One line for the daemon log. */
export function describeReflection(outcome: ReflectionOutcome): string {
  switch (outcome.kind) {
    case "applied":
      return (
        `applied ${outcome.applied.length} skill(s)` +
        (outcome.applied.length > 0 ? `: ${outcome.applied.map((lesson) => lesson.skillId).join(", ")}` : "") +
        (outcome.rejected.length > 0 ? `; rejected ${outcome.rejected.map((lesson) => lesson.name).join(", ")}` : "")
      );
    case "proposed":
      return `proposed ${outcome.proposalId} (${outcome.lessons.length} lesson(s): ${outcome.lessons.map((lesson) => lesson.name).join(", ")})`;
    case "skipped":
      return `skipped (${outcome.reason}${outcome.detail !== undefined ? `: ${outcome.detail}` : ""})`;
    case "failed":
      return `failed: ${outcome.reason}`;
  }
}

/**
 * Rejects `promise` as soon as `signal` aborts, so a runner that ignores the
 * signal cannot hang the session. An abort rejects with `new Error(message)`.
 * Shared by the reflector and the curator (one implementation, no copy).
 */
export function raceAbort<T>(promise: Promise<T>, signal: AbortSignal, message = "reflection aborted"): Promise<T> {
  if (signal.aborted) return Promise.reject(new Error(message));
  return new Promise<T>((resolve, reject) => {
    const onAbort = (): void => reject(new Error(message));
    signal.addEventListener("abort", onAbort, { once: true });
    promise.then(
      (value) => {
        signal.removeEventListener("abort", onAbort);
        resolve(value);
      },
      (err: unknown) => {
        signal.removeEventListener("abort", onAbort);
        reject(err);
      },
    );
  });
}

function noticeApplied(taskId: string, applied: readonly AppliedLesson[], rejected: readonly RejectedLesson[]): string {
  const parts = applied.map((lesson) =>
    lesson.op === "create"
      ? `+ ${lesson.name} (created)`
      : `~ ${lesson.name} (${lesson.linesAdded !== undefined ? `+${lesson.linesAdded} lines` : "updated"})`,
  );
  let text = `🎓 Skills updated after ${taskId}: ${parts.join(" · ")}`;
  if (rejected.length > 0) text += ` · rejected ${rejected.map((lesson) => `${lesson.name}: ${lesson.reason}`).join("; ")}`;
  return text;
}

function noticeProposed(proposalId: string, lessons: readonly Lesson[]): string {
  const names = lessons.map((lesson) => `${lesson.name} (${lesson.op})`).join(" · ");
  return `🎓 Skill proposal ${proposalId}: ${names} — agy-hub skill proposals apply ${proposalId} | drop ${proposalId}`;
}

/**
 * Current text of an existing skill (frontmatter + body) in the candidate's
 * own tier, or null for a new one. The lookup is by name AND scope: a
 * same-name skill in another tier is never injected (a profile candidate
 * gets the profile text even when a project skill shadows it, because the
 * lesson is applied to the profile tier). Archived skills are not on disk
 * and therefore never in the catalog.
 */
function skillTextOf(catalog: SkillCatalog, name: string, scope: "profile" | "project"): string | null {
  const skill = catalog.skills.find((candidate) => candidate.name === name && candidate.scope === scope);
  if (skill === undefined) return null;
  try {
    return readFileSync(skill.skillMd, "utf8");
  } catch {
    return formatSkillMd(skill.name, skill.description, skill.body);
  }
}

/** Redacts every string value of a task-event payload (nested included); `{}` when it does not round-trip. */
function redactPayload(payload: Record<string, unknown>, red: (text: string) => string): Record<string, unknown> {
  try {
    return JSON.parse(red(JSON.stringify(payload))) as Record<string, unknown>;
  } catch {
    return {};
  }
}

/**
 * Runs one reflection for a finished task (spec §7.4). Never rejects, never
 * modifies the task row; writes task events, one system chat message and the
 * notice. See the module header for the two-turn protocol.
 */
export async function reflectOnTask(deps: ReflectionDeps, input: ReflectionInput): Promise<ReflectionOutcome> {
  const config = deps.config;
  const now = () => Math.floor((deps.now ?? (() => Date.now() / 1000))());
  let secrets: string[] = [];
  try {
    secrets = deps.secrets ?? loadSkillSecrets(deps.homeDir);
  } catch {
    secrets = [];
  }
  const red = (text: string): string => redactLessonText(text, secrets);
  const external = deps.signal;
  /** Task events are the only writes to the task; skipped entirely while the daemon is stopping. */
  const record = (kind: string, payload: Record<string, unknown>): void => {
    if (external?.aborted) return;
    try {
      insertTaskEvent(deps.db, input.taskId, kind, payload, now());
    } catch {
      // A closed database (teardown) must never surface here.
    }
  };
  const skipped = (reason: ReflectionSkipReason, detail?: string): ReflectionOutcome => {
    record("skill_reflection_skipped", detail === undefined ? { reason } : { reason, detail });
    return detail === undefined ? { kind: "skipped", reason } : { kind: "skipped", reason, detail };
  };
  const failed = (reason: string): ReflectionOutcome => {
    const safe = red(reason).slice(0, MAX_DETAIL_CHARS);
    record("skill_reflection_skipped", { reason: "failed", error: safe });
    return { kind: "failed", reason: safe };
  };
  const announce = (content: string): void => {
    const safe = red(content);
    try {
      deps.notify?.(safe);
    } catch {
      // Broken broadcast hooks must not break the reflection.
    }
    if (external?.aborted) return;
    try {
      appendMessage(deps.db, { taskId: input.taskId, role: "system", source: "system", content: safe }, now());
    } catch {
      // Closed database (teardown).
    }
  };

  const skills = config.skills;
  if (skills.autoLearn === "off") return skipped("auto_learn_off");
  const max = skills.maxLessonsPerTask;
  if (max <= 0) return skipped("auto_learn_off", "maxLessonsPerTask is 0");

  const controller = new AbortController();
  let timedOut = false;
  const timer = setTimeout(() => {
    timedOut = true;
    controller.abort();
  }, deps.timeoutMs ?? skills.reflectorTimeoutSec * 1000);
  const onExternalAbort = (): void => controller.abort();
  if (external !== undefined) {
    if (external.aborted) onExternalAbort();
    else external.addEventListener("abort", onExternalAbort, { once: true });
  }
  /** Maps an abort / rejection after an awaited turn. */
  const failure = (err: unknown): ReflectionOutcome => {
    if (timedOut) return skipped("timeout");
    if (external?.aborted) return { kind: "failed", reason: "aborted" };
    return skipped("model_unavailable", red(errorMessage(err)).slice(0, MAX_DETAIL_CHARS));
  };
  const aborted = (): boolean => timedOut || external?.aborted === true;

  let sessionId: string | null = null;
  try {
    const project = config.projects.find((candidate) => candidate.slug === input.projectSlug);
    const catalog = loadSkillCatalog({ homeDir: deps.homeDir, config, ...(project === undefined ? {} : { project }) });
    const index = renderSkillsIndex(catalog, { cliBinPath: "agy-hub", maxChars: skills.maxIndexChars });
    const promptInput: ReflectionInput = {
      ...input,
      title: red(input.title),
      body: input.body === undefined ? undefined : red(input.body),
      summary: input.summary === undefined || input.summary === null ? input.summary : red(input.summary),
      errorText: input.errorText === undefined || input.errorText === null ? input.errorText : red(input.errorText),
      judgeText: input.judgeText === undefined || input.judgeText === null ? input.judgeText : red(input.judgeText),
      // Event payloads are written redacted by the task transitions; mask
      // again (a user answer or a path may carry a secret) before the model sees them.
      events: input.events?.map((event) => ({ kind: event.kind, createdAt: event.createdAt, payload: redactPayload(event.payload, red) })),
    };

    try {
      const started = await raceAbort(
        deps.runner.startSession({
          cwd: deps.homeDir,
          model: config.models.reflector,
          systemPromptAppend: REFLECTOR_SYSTEM_PROMPT_APPEND,
        }),
        controller.signal,
      );
      sessionId = started.sessionId;
    } catch (err) {
      return failure(err);
    }
    const sid = sessionId;

    // Turn 1: select.
    let firstText: string;
    try {
      const turn = await raceAbort(
        deps.runner.sendPrompt(sid, buildReflectionPrompt(promptInput, index, max), { signal: controller.signal }),
        controller.signal,
      );
      if (turn.cancelled) throw new Error("reflector turn cancelled");
      firstText = turn.text;
    } catch (err) {
      return failure(err);
    }
    if (aborted()) return failure(null);
    if (isQuotaTurnText(firstText)) return skipped("model_unavailable", "quota");
    let candidates: ReflectionCandidate[];
    try {
      candidates = parseCandidates(firstText, max);
    } catch (err) {
      if (err instanceof ReflectionParseError) return skipped("parse_failed", err.message.slice(0, MAX_DETAIL_CHARS));
      throw err;
    }
    if (candidates.length === 0) return skipped("nothing_to_learn");

    // Turn 2: write (the hub injects the current text of every existing candidate skill).
    const texts = candidates.map((candidate) =>
      candidate.target === "NEW" ? null : skillTextOf(catalog, candidate.target, candidate.scope),
    );
    let secondText: string;
    try {
      const turn = await raceAbort(deps.runner.sendPrompt(sid, buildWritePrompt(candidates, texts), { signal: controller.signal }), controller.signal);
      if (turn.cancelled) throw new Error("reflector turn cancelled");
      secondText = turn.text;
    } catch (err) {
      return failure(err);
    }
    if (aborted()) return failure(null);
    if (isQuotaTurnText(secondText)) return skipped("model_unavailable", "quota");
    let lessons: Lesson[];
    try {
      lessons = parseLessons(secondText, max);
    } catch (err) {
      if (err instanceof ReflectionParseError) return skipped("parse_failed", err.message.slice(0, MAX_DETAIL_CHARS));
      throw err;
    }
    if (lessons.length === 0) return skipped("nothing_to_learn");

    // Project lessons belong to the task's project (the model cannot pick another);
    // without one they are dropped (reason no_project).
    const projectSlug = input.projectSlug && input.projectSlug.length > 0 ? input.projectSlug : null;
    let droppedNoProject = 0;
    const usable: Lesson[] = [];
    for (const lesson of lessons) {
      const scope = lesson.scope ?? "profile";
      if (scope === "project" && projectSlug === null) {
        droppedNoProject += 1;
        continue;
      }
      usable.push({
        scope,
        projectSlug: scope === "project" ? projectSlug : null,
        op: lesson.op,
        name: red(lesson.name),
        ...(lesson.description === undefined ? {} : { description: red(lesson.description) }),
        ...(lesson.rationale === undefined ? {} : { rationale: red(lesson.rationale) }),
        ...(lesson.body === undefined ? {} : { body: red(lesson.body) }),
        ...(lesson.patch === undefined
          ? {}
          : {
              patch: {
                mode: lesson.patch.mode,
                ...(lesson.patch.heading === undefined ? {} : { heading: red(lesson.patch.heading) }),
                text: red(lesson.patch.text),
              },
            }),
      });
    }
    if (usable.length === 0) return skipped(droppedNoProject > 0 ? "no_project" : "nothing_to_learn");

    if (skills.autoLearn === "propose") {
      const proposal = saveProposal(deps.homeDir, { lessons: usable, taskId: input.taskId, actor: "agent" });
      record("skill_proposed", {
        proposalId: proposal.id,
        lessons: usable.map((lesson) => ({ op: lesson.op, scope: lesson.scope ?? "profile", name: lesson.name })),
      });
      announce(noticeProposed(proposal.id, usable));
      return { kind: "proposed", proposalId: proposal.id, lessons: usable };
    }

    const report = applyLessons(deps.homeDir, config, usable, { actor: "agent", taskId: input.taskId, secrets });
    if (report.applied.length === 0) {
      return failed(
        `all ${report.rejected.length} lesson(s) rejected: ${report.rejected.map((lesson) => `${lesson.name}: ${lesson.reason}`).join("; ")}`,
      );
    }
    record("skill_learned", {
      lessons: report.applied.map((lesson) => ({ op: lesson.op, skillId: lesson.skillId, summary: lesson.summary })),
      rejected: report.rejected.map((lesson) => ({ name: lesson.name, reason: lesson.reason })),
    });
    announce(noticeApplied(input.taskId, report.applied, report.rejected));
    return { kind: "applied", applied: report.applied, rejected: report.rejected };
  } catch (err) {
    if (external?.aborted) return { kind: "failed", reason: "aborted" };
    return failed(errorMessage(err));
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
