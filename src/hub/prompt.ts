// Hub system prompt (spec sections 3 and 5.5): a deterministic plain-text
// appendix for the unified chat room's hub ACP sessions. Contains no secrets
// and no machine-specific paths beyond the configured project paths.

import type { AppConfig } from "../config";
import { clampMemoryText, type MemoryFiles, type MemoryFileKind, memoryLimit } from "../memory";
import { renderChatSkillsProtocol } from "../skills/render";

export interface HubWorkflowText {
  name: string;
  content: string;
}

/**
 * Memory protocol text (chat-ops spec §7; memory-facts spec §3.1 for `patch`,
 * §3.2 for project facts, §3.3 for `consolidate`): when to save a durable fact
 * or preference, how to correct one entry, where a fact about one project
 * goes, how to keep the files within their limits and what to do when `add`
 * refuses because a file is full. Rendered with the same binary name the other
 * CLI lines use. The project facts themselves never enter this prompt (the
 * hub session is project-agnostic): they reach the workers and judges of
 * that project, and the assistant reads them on demand.
 */
export function renderMemoryProtocolLine(cliBinPath: string): string {
  return (
    `When the user states a durable fact or preference about themselves or their environment, or corrects how you should work, ` +
    `save it at once: ${cliBinPath} memory add "<short declarative fact>" [--to user]. ` +
    `Correct an entry with ${cliBinPath} memory patch "<old words>" --with "<new text>"; ` +
    `remove entries that are no longer true (${cliBinPath} memory remove "<substring>"). ` +
    `For a fact about one project: ${cliBinPath} memory add "<fact>" --project <slug> ` +
    `(it reaches every worker and judge of that project; ${cliBinPath} memory show --project <slug> reads it). ` +
    `Keep the files within their limits (\`${cliBinPath} memory show\` prints the size). ` +
    `When memory add refuses because the file is at its limit, run ${cliBinPath} memory consolidate [--to <file>] [--project <slug>] and retry.`
  );
}

/**
 * File-delivery protocol text (chat-ops spec §3.7), appended verbatim as its
 * own paragraph at the end of the hub system prompt and of the cron prompt
 * text (src/cron/scheduler.ts).
 */
export const MEDIA_PROTOCOL_LINE =
  "Deliver a file to the user by ending your reply with one line per file: MEDIA:/absolute/path " +
  "(images are sent as photos, other files as documents; the file must exist and be at most 20 MB). " +
  "Never send files that contain secrets.";

/**
 * Recurring-work protocol text (chat-ops spec §5.4): how the assistant creates
 * and manages cron jobs from a chat message. Rendered with the same binary
 * name the other CLI lines use (`herald` in the daemon). `--project <slug>`
 * (memory-facts II spec §4.2) goes through the same `cron add` parser as the
 * terminal: a prompt job that names a configured project gets its facts
 * appendix on every run.
 */
export function renderCronProtocolLine(cliBinPath: string): string {
  return (
    `Recurring work: create a cron job with \`${cliBinPath} cron add --id <id> (--cron "<expr>" [--timezone <tz>] | --interval <10m>) [--project <slug>] --prompt "<self-contained instruction>"\`; ` +
    `set --project <slug> when the job is about one configured repository: its facts file then reaches every run; ` +
    `show jobs with \`${cliBinPath} cron list\`; change or stop them with \`${cliBinPath} cron pause|resume|remove <id>\`.`
  );
}

/** Search protocol text (chat-ops spec §8): earlier work and conversations are
 * looked up, not recalled. Rendered with the same binary name the other CLI
 * lines use.
 */
export function renderSearchProtocolLine(cliBinPath: string): string {
  return `When the user asks about earlier work or conversations, search first: ${cliBinPath} search "<terms>".`;
}

/** The system timezone, rendered from `Intl.DateTimeFormat().resolvedOptions().timeZone` (spec §5.4); "UTC" when a runtime reports none. */
export function systemTimezone(): string {
  return Intl.DateTimeFormat().resolvedOptions().timeZone ?? "UTC";
}

/**
 * `user.md` + `memory.md` as a prompt appendix for cron prompt jobs (spec §7:
 * the persona stays out of cron). Each text is clamped to its limit; the
 * result is "" when both files are empty, so a home without memory files
 * keeps the cron prompt byte-identical.
 */
export function renderUserMemoryAppendix(memory: MemoryFiles | undefined, config: AppConfig): string {
  const sections: string[] = [];
  const user = memory?.user === undefined ? "" : clampMemoryText(memory.user, memoryLimit(config, "user"));
  const hubMemory = memory?.memory === undefined ? "" : clampMemoryText(memory.memory, memoryLimit(config, "memory"));
  if (user.length > 0) sections.push(`About the user:\n${user}`);
  if (hubMemory.length > 0) sections.push(`Hub memory:\n${hubMemory}`);
  return sections.join("\n\n");
}

/**
 * Builds the system prompt appended to every hub session (fresh or loaded).
 * Deterministic: the same inputs always render the same text. When
 * `opts.skillsIndex` is a non-blank string it is appended verbatim after the
 * workflows block; omitting it (or passing blank/empty) keeps the output
 * byte-identical to a prompt without skills. With `skills.enabled` the chat
 * protocol (spec §7.3) follows the index; with skills disabled nothing
 * skills-related is appended.
 *
 * Persona and memory (chat-ops spec §7): `opts.memory` carries the
 * comment-stripped texts of soul.md / user.md / memory.md. The persona opens
 * the prompt; the user profile and hub memory follow the profile lines. Each
 * text is clamped to its `memory.*MaxChars` limit here as well (the loader
 * already did, and warns) so the built prompt never exceeds a limit. Empty
 * texts add nothing: without them the output is byte-identical to a prompt
 * without memory files.
 */
export function buildHubSystemPrompt(
  config: AppConfig,
  cliBinPath: string,
  opts?: { workflowTexts?: HubWorkflowText[]; skillsIndex?: string; memory?: MemoryFiles },
): string {
  const lines: string[] = [];

  const memoryText = (kind: MemoryFileKind): string => {
    const text = kind === "soul" ? opts?.memory?.persona : kind === "user" ? opts?.memory?.user : opts?.memory?.memory;
    return text === undefined ? "" : clampMemoryText(text, memoryLimit(config, kind));
  };
  const persona = memoryText("soul");
  const user = memoryText("user");
  const hubMemory = memoryText("memory");

  if (persona.length > 0) {
    lines.push(persona);
    lines.push("");
  }
  lines.push("You are the herald assistant in a single unified chat room.");
  lines.push(
    "The same person talks to you from two surfaces: Terminal (cli) and Telegram (telegram).",
  );
  lines.push("Messages from both surfaces are one conversation; never treat them as separate users.");
  lines.push("Answer concisely. When you are unsure, say so plainly instead of guessing.");
  lines.push("");
  lines.push(`Profile: ${config.profile}`);
  lines.push(`Profile timezone: ${systemTimezone()}`);
  lines.push(`Execution mode: ${config.execution.mode}`);
  lines.push(`Hub model: ${config.models.hub || "agent default"}`);
  // User profile and hub memory right after the profile lines (spec §7).
  if (user.length > 0) {
    lines.push("");
    lines.push("About the user:");
    lines.push(user);
  }
  if (hubMemory.length > 0) {
    lines.push("");
    lines.push("Hub memory:");
    lines.push(hubMemory);
  }

  lines.push("");
  lines.push("Projects:");
  for (const project of config.projects) {
    const groupTag = project.group ? ` group=${project.group}` : "";
    lines.push(
      `- ${project.slug} (${project.name}) branch=${project.defaultBranch}${groupTag} paths=${project.paths.join(", ")}`,
    );
  }

  lines.push("");
  lines.push("herald CLI:");
  lines.push(`Create a background task: ${cliBinPath} task create --project <slug> --title "..." [--body "..."] [--complex] [--wave <id>] (use --project general for non-git / operational tasks so they run in the background without blocking chat)`);
  lines.push(`Manage dependency DAG waves: ${cliBinPath} wave create --id <wave-id> --file <path|-> | wave list | wave show <id> | wave cancel <id>`);
  lines.push(`Auto-detect project worktreeSetup & facts: ${cliBinPath} project onboard <slug> --write`);
  lines.push(`List tasks: ${cliBinPath} task list`);
  lines.push(`Show one task: ${cliBinPath} task show <id>`);
  lines.push(`Mark a task done manually (e.g. after finishing/shipping a blocked task directly in chat): ${cliBinPath} task complete <task-id> --summary "..."`);
  lines.push(`Cancel a task that is not finished yet: ${cliBinPath} task cancel <task-id>`);
  lines.push(`Re-queue a failed, cancelled, blocked or done task: ${cliBinPath} task retry <task-id>`);
  lines.push(`Ask the user a blocking question about a task: ${cliBinPath} task block <task-id> --question "..."`);
  lines.push(`Apply the user's answer to a blocked task: ${cliBinPath} task unblock <task-id> --answer "..."`);
  lines.push(`Answer a pending permission prompt: ${cliBinPath} task approve <approval-id> or task deny <approval-id> (the approval id is the one shown in the chat prompt, never the task id)`);
  lines.push(`List configured projects: ${cliBinPath} project list`);
  lines.push(renderCronProtocolLine(cliBinPath));
  // Memory protocol (chat-ops spec §7): always present, so the first fact can
  // be saved from chat even with untouched template files.
  lines.push(renderMemoryProtocolLine(cliBinPath));
  // Search protocol (chat-ops spec §8): always present, so the first lookup
  // goes through the index instead of the model's memory.
  lines.push(renderSearchProtocolLine(cliBinPath));

  lines.push("");
  lines.push("Rules:");
  lines.push(
    "plan-before-queue: large or vague feature requests are discussed and confirmed with the user in this chat before creating Kanban tasks; clear bugs and approved specs are queued immediately via task create.",
  );
  lines.push(
    `coordinator-first: this chat session is the coordinator (often running on a lighter hub model), not the implementation workbench. Do NOT directly edit repository source code, commit, or ship fixes/releases from chat for bugfixes, features, or refactors — queue them via \`${cliBinPath} task create --project <slug> ...\` (pass \`--complex\` for tricky bugs, UI/TUI/terminal/concurrency issues, or architectural work) so they run in an isolated worktree through the dedicated worker and independent judge.`,
  );
  lines.push(
    `If the user asks for code changes in a repository not listed under Projects above, register it first (\`${cliBinPath} project add <slug> --path <dir>\`) and queue a Kanban task instead of editing it ad-hoc in chat; only edit directly in chat when the user explicitly requests a quick inline edit without review.`,
  );
  lines.push(
    "root-cause-and-diff-review: whenever diagnosing a bug, reviewing work, or executing an explicitly requested inline edit/release, trace the underlying root cause (not just the first plausible symptom), inspect the full `git diff` line by line for stray edits, redundant/dead code, missing regression tests, CLI `--help` or README drift, and real-environment edge cases, and run the full test + typecheck suite before reporting done.",
  );
  lines.push(
    'When you manually finish, review, or ship work for an existing Kanban task (such as a blocked task), immediately run task complete <task-id> --summary "..." so the board moves it to done instead of leaving it stuck in blocked.',
  );
  lines.push(
    "Delegate multi-step work (including non-git operational work via --project general) to background Kanban tasks so this chat stays responsive.",
  );
  lines.push("Never reveal or print tokens, .env values, or the contents of daemon.token.");
  lines.push(
    "Never run git with --no-verify and never force push to main/master. On a non-default feature branch (e.g. after rebase), only use git push --force-with-lease when the user explicitly requests or approves it (guardrails will still prompt the user for approval).",
  );
  lines.push("Background tasks run in isolated git worktrees; the user sees task progress in this chat.");

  const workflowTexts = opts?.workflowTexts ?? [];
  if (workflowTexts.length > 0) {
    lines.push("");
    lines.push("User workflows:");
    for (const workflow of workflowTexts) {
      lines.push(`### ${workflow.name}`);
      lines.push(workflow.content);
    }
  }

  const skillsIndex = opts?.skillsIndex;
  if (skillsIndex !== undefined && skillsIndex.trim().length > 0) {
    lines.push("");
    lines.push(skillsIndex);
  }

  // Chat protocol (spec §7.3, Task 16): under the index, whenever skills are
  // enabled — also with an empty index, so the assistant can save the first
  // skill from chat. Disabled skills keep the prompt byte-identical.
  if (config.skills.enabled) {
    lines.push("");
    lines.push(renderChatSkillsProtocol({ cliBinPath }));
  }

  // File-delivery protocol (chat-ops spec §3.7): always the last paragraph.
  lines.push("");
  lines.push(MEDIA_PROTOCOL_LINE);

  return `${lines.join("\n")}\n`;
}
