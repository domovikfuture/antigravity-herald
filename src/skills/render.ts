// Deterministic index rendering (spec §6.2): one line per ACTIVE skill,
// ordered by scope precedence then name, truncated to maxChars on whole lines
// with a final `… and N more (<cliBinPath> skill list)` trailer. Empty catalog
// -> "" (the block is omitted entirely by callers). No trailing newline.
//
// This module also owns the session-injection texts (spec §6.3, §7.2): the
// worker appendix (index + worker protocol, optional repo-write paragraph),
// the workflow-compose rule, and the profile-tier index for hub/cron sessions.

import type { AppConfig, SkillsRepoMode } from "../config";
import { activeSkills, compareSkills, loadSkillCatalog, type SkillCatalog } from "./store";

export interface RenderSkillsIndexOptions {
  cliBinPath?: string;
  maxChars?: number;
}

export const DEFAULT_MAX_INDEX_CHARS = 6000;

export function renderSkillsIndex(catalog: SkillCatalog, options: RenderSkillsIndexOptions = {}): string {
  const cliBinPath = options.cliBinPath ?? "agy-hub";
  const maxChars = options.maxChars ?? DEFAULT_MAX_INDEX_CHARS;
  const header = `Skills (procedures this hub has learned — load the full text on demand with \`${cliBinPath} skill show <name>\` when one matches):`;

  // activeSkills preserves catalog order; sort defensively so the render is
  // deterministic for any catalog (scope precedence, then name).
  const lines = [...activeSkills(catalog)]
    .sort(compareSkills)
    .map((skill) => {
    const description = skill.description.replace(/\s+/g, " ").trim();
    return `- ${skill.name} — ${description}`;
  });
  if (lines.length === 0) return "";

  const trailer = (omitted: number): string => `… and ${omitted} more (${cliBinPath} skill list)`;

  // Greedy whole-line inclusion: a line is kept only when the result still
  // fits WITH the trailer it would need (assuming every following line is
  // omitted — a conservative upper bound). Lines that do not fit are simply
  // skipped and counted in the final trailer's N.
  const included: string[] = [];
  let bodyLength = header.length;
  for (const line of lines) {
    const remaining = lines.length - included.length - 1;
    const candidateLength =
      bodyLength + 1 + line.length + (remaining > 0 ? 1 + trailer(remaining).length : 0);
    if (candidateLength <= maxChars) {
      included.push(line);
      bodyLength += 1 + line.length;
    }
  }

  const omitted = lines.length - included.length;
  if (omitted === 0) {
    return [header, ...included].join("\n");
  }
  const result = [header, ...included, trailer(omitted)].join("\n");
  return result.length <= maxChars ? result : "";
}

// ---------------------------------------------------------------------------
// Session injection (spec §6.3, §7.2)
// ---------------------------------------------------------------------------

export interface WorkerSkillsAppendixOptions {
  cliBinPath?: string;
  maxChars?: number;
  /** When "write", the repo-skill paragraph (§7.1) is appended. */
  skillsRepo?: SkillsRepoMode;
}

/**
 * The worker protocol text (spec §7.2): `Skills:` + index + the on-demand
 * loading instruction; with `skillsRepo === "write"` one more line inviting
 * the worker to teach the repository. Returns "" for an empty catalog so
 * callers can append the workflow text unchanged.
 */
export function renderWorkerSkillsAppendix(catalog: SkillCatalog, options: WorkerSkillsAppendixOptions = {}): string {
  if (activeSkills(catalog).length === 0) return "";
  const cliBinPath = options.cliBinPath ?? "agy-hub";
  const index = renderSkillsIndex(catalog, { cliBinPath, maxChars: options.maxChars });
  // A cap too small for even the header yields "" — then there is nothing to
  // announce, so the whole appendix is omitted rather than emitting a bare
  // "Skills:" line.
  if (index === "") return "";
  const lines = [
    "Skills:",
    index,
    `Before starting, load every skill whose description matches the task: ${cliBinPath} skill show <name>.`,
  ];
  if (options.skillsRepo === "write") {
    lines.push(
      'If the task teaches a procedure or pitfall specific to this repository, add or update `.agents/skills/<name>/SKILL.md` in this worktree (frontmatter: name, description starting with "Use when"; at most 60 lines; lessons, not logs; no secrets or personal paths) and commit it with the task.',
    );
  }
  return lines.join("\n");
}

/**
 * Joins the parts appended to a worker session's system prompt, in this
 * order: the workflow text, the project facts appendix (memory-facts spec
 * §3.2), the skills appendix (the skills index and protocol stay last). Each
 * part is separated by exactly one blank line; an empty (or blank) part is
 * skipped, so with no project facts and no skills the result IS the workflow
 * text — byte-identical to a prompt without them.
 */
export function composeWorkerSystemPromptAppend(
  workflowText: string,
  projectFactsAppendix: string,
  skillsAppendix: string,
): string {
  return [workflowText, projectFactsAppendix, skillsAppendix].filter((part) => part.trim().length > 0).join("\n\n");
}

/**
 * The chat protocol (spec §7.3): how the hub assistant loads a skill and how
 * it saves one when the user asks to remember or corrects a procedure. The
 * hub prompt appends it under the skills index whenever skills are enabled —
 * also with an empty index, so the very first skill can be saved from chat.
 * No trailing newline.
 */
export function renderChatSkillsProtocol(options: { cliBinPath?: string } = {}): string {
  const cliBinPath = options.cliBinPath ?? "agy-hub";
  return [
    "Skills protocol:",
    `- The skills index lists the procedures this hub has learned so far (it is absent until the first skill exists). When one matches the request, load it first: ${cliBinPath} skill show <name>.`,
    "- When the user asks to remember or save a procedure, or corrects how a piece of work should be done, save it immediately as a skill — profile scope unless it is specific to one project (then `--scope project --project <slug>`):",
    `    new:     ${cliBinPath} skill create --name <kebab-name> --description "Use when <trigger>. <what it does>." --file <path of a file you wrote in this directory>`,
    `    extend:  ${cliBinPath} skill patch <name> --mode append --file <path>`,
    "  Confirm in one line with the skill name. Lessons, not logs: imperative rules with the reason; no dates, task ids or incident narration. No secrets; personal paths only when essential.",
  ].join("\n");
}

/**
 * The PROFILE-tier index for hub chat and cron sessions (spec §6.3): no
 * project tier, no repo tier. Returns "" when skills are disabled, for an
 * empty catalog, or when anything goes wrong — injection stays optional.
 */
export function renderProfileSkillsIndex(options: {
  homeDir: string;
  config: AppConfig;
  cliBinPath?: string;
}): string {
  if (!options.config.skills.enabled) return "";
  try {
    return renderSkillsIndex(loadSkillCatalog({ homeDir: options.homeDir, config: options.config }), {
      cliBinPath: options.cliBinPath,
      maxChars: options.config.skills.maxIndexChars,
    });
  } catch {
    return "";
  }
}
