// Hermes memory import/export (the logic behind `herald memory import
// --from-hermes` and `herald memory export --to-dir`; the CLI wiring lives in
// src/cli.ts). Hermes (another assistant on the same machine) keeps its memory
// in <HOME>/.hermes/memories/USER.md and MEMORY.md — for a named profile in
// <HOME>/.hermes/profiles/<name>/memories/ — with entries joined by the
// delimiter "\n§\n" (memory_tool_store.py ENTRY_DELIMITER), read back with
// utf-8-sig and CRLF normalised, under its own char budgets (user 1375,
// memory 2200). Import is merge-only: entries are appended in source order
// through appendMemoryFact (the same limits and refusals as `memory add`),
// duplicates are skipped, and the first entry that would exceed the target's
// limit stops that target's import — the rest is reported, never written.
// Changed targets are ledger-backed: one `import` ledger entry plus one
// single-file backup each, mirroring consolidateMemory's backup → ledger →
// write ordering so a failure at any step leaves the file untouched. Export
// writes Hermes-format files from the herald fact files and never overwrites
// without force.

import { existsSync, mkdirSync, readFileSync, unlinkSync } from "node:fs";
import * as os from "node:os";
import { dirname, join } from "node:path";
import type { AppConfig } from "../config";
import {
  MEMORY_TEMPLATES,
  PROJECT_MEMORY_TEMPLATE,
  appendMemoryFact,
  createProjectMemoryFile,
  isDuplicateMemoryFact,
  memoryContributionChars,
  memoryEntryLines,
  memoryFilePath,
  projectMemoryFileLabel,
  projectMemoryPath,
  stripHtmlComments,
  writeMemoryFileAtomic,
} from "../memory";
import {
  appendLedger,
  hashSkillMd,
  newLedgerId,
  removeFileBackup,
  writeFileBackup,
} from "../skills/ledger";
import { errorMessage } from "../util";

/** Hermes joins the entries of USER.md / MEMORY.md with this delimiter (memory_tool_store.py ENTRY_DELIMITER). */
export const HERMES_ENTRY_DELIMITER = "\n§\n";

/** Hermes' two memory files and the herald kinds they map to. */
export const HERMES_MEMORY_FILE_NAMES = { user: "USER.md", memory: "MEMORY.md" } as const;
export type HermesMemoryKind = keyof typeof HERMES_MEMORY_FILE_NAMES; // "user" | "memory"

/** Hermes' default char budgets: USER.md (user_char_limit) 1375, MEMORY.md (memory_char_limit) 2200. */
export const HERMES_MEMORY_BUDGETS: Readonly<Record<HermesMemoryKind, number>> = { user: 1375, memory: 2200 };

/** Hermes profile names, as Hermes stores them: lower-cased, `[a-z0-9][a-z0-9_-]{0,63}`. */
const HERMES_PROFILE_PATTERN = /^[a-z0-9][a-z0-9_-]{0,63}$/;

/**
 * `<HOME>/.hermes` — HOME from `env` (fallback `os.homedir()`).
 * `HERMES_HOME` is NOT consulted.
 */
export function hermesHomeDir(env: NodeJS.ProcessEnv = process.env): string {
  const home = env.HOME;
  if (home !== undefined && home.trim() !== "") return join(home, ".hermes");
  return join(os.homedir(), ".hermes");
}

/**
 * `--hermes-profile <name>`: trimmed and lower-cased like Hermes stores it;
 * `undefined`, "" and "default" mean the default home → `{}`. A name that is
 * not `^[a-z0-9][a-z0-9_-]{0,63}$` after lowering → `{ error }` naming the
 * original value.
 */
export function parseHermesProfile(
  value: string | undefined,
): { profile?: string; error?: undefined } | { error: string } {
  const lowered = value?.trim().toLowerCase() ?? "";
  if (lowered === "" || lowered === "default") return {};
  if (!HERMES_PROFILE_PATTERN.test(lowered)) {
    return {
      error: `invalid --hermes-profile "${value ?? ""}" (lowercase letters, numbers, - or _, starting with a letter or number)`,
    };
  }
  return { profile: lowered };
}

/** `<hermes home>/memories`, or `<hermes home>/profiles/<name>/memories` for a named profile. */
export function hermesMemoriesDir(env: NodeJS.ProcessEnv = process.env, profile?: string): string {
  const home = hermesHomeDir(env);
  if (profile === undefined || profile === "default") return join(home, "memories");
  return join(home, "profiles", profile, "memories");
}

/**
 * Entries of a Hermes memory file exactly as Hermes parses them: a leading BOM
 * is removed and CRLF is normalised to LF, then the text is split on the FULL
 * delimiter "\n§\n" (a bare "§" inside an entry survives), every piece is
 * trimmed, empty pieces are dropped. A multi-line entry stays ONE entry (its
 * inner line breaks are kept).
 */
export function hermesMemoryEntries(raw: string): string[] {
  return hermesRawPieces(raw)
    .map((piece) => piece.trim())
    .filter((piece) => piece !== "");
}

/** Raw delimiter-separated pieces of a Hermes memory file: BOM stripped, CRLF normalised, pieces NOT trimmed. */
function hermesRawPieces(raw: string): string[] {
  const withoutBom = raw.startsWith("\uFEFF") ? raw.slice(1) : raw;
  const normalised = withoutBom.replace(/\r\n/g, "\n").replace(/\r/g, "\n");
  return normalised.split(HERMES_ENTRY_DELIMITER);
}

/**
 * Hermes entries → herald facts: ONE entry is ONE fact; every whitespace run
 * (line breaks included) collapses to a single space; ONE leading list marker
 * (`"- "` or `"* "`) is dropped so `appendMemoryFact` never doubles the dash;
 * facts that are empty afterwards are dropped — a bullet-only entry (`"- "`)
 * therefore yields nothing.
 */
export function hermesEntryFacts(raw: string): string[] {
  const facts: string[] = [];
  for (const piece of hermesRawPieces(raw)) {
    // Leading whitespace goes first so "  - alpha" still loses its marker;
    // trailing whitespace is kept until after the marker check so the
    // bullet-only piece "- " still reads as the marker and collapses to "".
    const collapsed = piece.trimStart().replace(/\s+/g, " ");
    const withoutMarker = collapsed.startsWith("- ") || collapsed.startsWith("* ") ? collapsed.slice(2) : collapsed;
    const fact = withoutMarker.trim();
    if (fact !== "") facts.push(fact);
  }
  return facts;
}

/** Hermes file content for herald entries: joined by "\n§\n" plus a trailing "\n"; "" for no entries. */
export function formatHermesMemory(entries: readonly string[]): string {
  if (entries.length === 0) return "";
  return `${entries.join(HERMES_ENTRY_DELIMITER)}\n`;
}

/**
 * Comment-stripped entry lines of a herald fact file — the same list
 * `search --facts` indexes (loadFactDocuments):
 * `memoryEntryLines(stripHtmlComments(raw))`. The `- ` bullets stay.
 */
export function exportableMemoryEntries(raw: string): string[] {
  return memoryEntryLines(stripHtmlComments(raw));
}

// ---------------------------------------------------------------------------
// Import
// ---------------------------------------------------------------------------

export type MemoryImportStatus = "ready" | "missing" | "unreadable" | "target-unreadable";

export interface MemoryImportInput {
  homeDir: string;
  config: AppConfig;
  /** Directory holding USER.md / MEMORY.md: `hermesMemoriesDir(env, profile)`. */
  sourceDir: string;
  /** Where MEMORY.md goes: undefined → `memory.md`; a slug → `projects/<slug>/memory.md`. USER.md always goes to `user.md`. */
  toProject?: string;
}

export interface MemoryImportTargetPlan {
  /** The Hermes source file: "user" (USER.md → user.md) or "memory". */
  source: HermesMemoryKind;
  /** Absolute path of the Hermes file that was (or would be) read. */
  sourcePath: string;
  /** Display name of the target: "user.md" | "memory.md" | "projects/<slug>/memory.md". */
  label: string;
  /** Ledger skill id: "memory/user" | "memory/memory" | "memory/project/<slug>". */
  skillId: string;
  /** Absolute target path. */
  path: string;
  /** `config.memory.userMaxChars` / `memoryMaxChars` / `projectMaxChars`. */
  limit: number;
  status: MemoryImportStatus;
  /** Whether the target file exists. */
  existed: boolean;
  /** Target text before the import: the file's content, or the commented template when it does not exist. Empty for every status other than "ready". */
  before: string;
  /** The target text after every accepted entry (=== before when nothing is added). */
  after: string;
  /** memoryContributionChars of before / after. */
  beforeChars: number;
  afterChars: number;
  /** Facts that land (or landed), in source order. */
  added: string[];
  /** Facts skipped because the target already holds the same truth (also counted within one source file). */
  skippedDuplicates: number;
  /** Facts that did not land because the import stopped: the first over-limit entry and every entry after it. */
  notAdded: string[];
  /** Set when the file's limit stopped the import: `appendMemoryFact`'s refusal for the first entry that did not fit. */
  stopped?: string;
}

/** Per-target constants of the import table (source file, target paths, limit, template). */
interface MemoryImportSpec {
  source: HermesMemoryKind;
  sourcePath: string;
  label: string;
  path: string;
  skillId: string;
  /** The `appendMemoryFact` kind: "user" for user.md, "memory" for both memory targets. */
  kind: "user" | "memory";
  limit: number;
  template: string;
  /** `appendMemoryFact`'s fileLabel: undefined for user.md / memory.md, the target label for a project facts file. */
  fileLabel: string | undefined;
}

/** The two import targets, in order: user, then memory (with or without a project redirect). */
function importSpecs(input: MemoryImportInput): MemoryImportSpec[] {
  const user: MemoryImportSpec = {
    source: "user",
    sourcePath: join(input.sourceDir, HERMES_MEMORY_FILE_NAMES.user),
    label: "user.md",
    path: join(input.homeDir, "user.md"),
    skillId: "memory/user",
    kind: "user",
    limit: input.config.memory.userMaxChars,
    template: MEMORY_TEMPLATES.user,
    fileLabel: undefined,
  };
  const memory: MemoryImportSpec =
    input.toProject === undefined
      ? {
          source: "memory",
          sourcePath: join(input.sourceDir, HERMES_MEMORY_FILE_NAMES.memory),
          label: "memory.md",
          path: join(input.homeDir, "memory.md"),
          skillId: "memory/memory",
          kind: "memory",
          limit: input.config.memory.memoryMaxChars,
          template: MEMORY_TEMPLATES.memory,
          fileLabel: undefined,
        }
      : {
          source: "memory",
          sourcePath: join(input.sourceDir, HERMES_MEMORY_FILE_NAMES.memory),
          label: projectMemoryFileLabel(input.toProject),
          path: projectMemoryPath(input.homeDir, input.toProject),
          skillId: `memory/project/${input.toProject}`,
          kind: "memory",
          limit: input.config.memory.projectMaxChars,
          template: PROJECT_MEMORY_TEMPLATE,
          fileLabel: projectMemoryFileLabel(input.toProject),
        };
  return [user, memory];
}

/** `err.code` of a thrown fs error, when it has one. */
function errnoCode(err: unknown): string | undefined {
  return (err as NodeJS.ErrnoException | null)?.code;
}

/**
 * Reads one target: the file's content when it exists and is readable, the
 * template when it is missing, and `unreadable` for anything else (its
 * content would be lost, so it is never replaced).
 */
function readImportTarget(spec: MemoryImportSpec): { existed: boolean; unreadable: boolean; content: string } {
  try {
    return { existed: true, unreadable: false, content: readFileSync(spec.path, "utf8") };
  } catch (err) {
    if (errnoCode(err) === "ENOENT") return { existed: false, unreadable: false, content: spec.template };
    return { existed: true, unreadable: true, content: "" };
  }
}

/**
 * The pure plan — reads the sources and the targets, writes nothing, never
 * throws. Targets in order: user, then memory.
 */
export function planMemoryImport(input: MemoryImportInput): MemoryImportTargetPlan[] {
  return importSpecs(input).map((spec) => {
    const base: MemoryImportTargetPlan = {
      source: spec.source,
      sourcePath: spec.sourcePath,
      label: spec.label,
      skillId: spec.skillId,
      path: spec.path,
      limit: spec.limit,
      status: "ready",
      existed: false,
      before: "",
      after: "",
      beforeChars: 0,
      afterChars: 0,
      added: [],
      skippedDuplicates: 0,
      notAdded: [],
    };
    let sourceRaw: string;
    try {
      sourceRaw = readFileSync(spec.sourcePath, "utf8");
    } catch (err) {
      // A missing source is an empty import; anything else (permissions, a
      // directory in its place) is unreadable.
      return { ...base, status: errnoCode(err) === "ENOENT" ? "missing" : "unreadable" };
    }
    const target = readImportTarget(spec);
    if (target.unreadable) return { ...base, status: "target-unreadable", existed: true };
    let working = target.content;
    const added: string[] = [];
    let skippedDuplicates = 0;
    const notAdded: string[] = [];
    let stopped: string | undefined;
    for (const fact of hermesEntryFacts(sourceRaw)) {
      if (stopped !== undefined) {
        notAdded.push(fact);
        continue;
      }
      if (isDuplicateMemoryFact(fact, working)) {
        skippedDuplicates += 1;
        continue;
      }
      const result = appendMemoryFact(working, fact, spec.kind, spec.limit, spec.fileLabel);
      if (result.raw !== undefined) {
        working = result.raw;
        added.push(fact);
      } else if (result.error !== undefined) {
        if (result.error.startsWith("already saved")) {
          skippedDuplicates += 1;
        } else {
          // The over-limit refusal stops this target: this fact and every
          // remaining one are reported, never written.
          stopped = result.error;
          notAdded.push(fact);
        }
      }
    }
    return {
      ...base,
      status: "ready",
      existed: target.existed,
      before: target.content,
      after: working,
      beforeChars: memoryContributionChars(target.content),
      afterChars: memoryContributionChars(working),
      added,
      skippedDuplicates,
      notAdded,
      ...(stopped !== undefined ? { stopped } : {}),
    };
  });
}

/** Ledger summary of one plan: `imported into <label> from <sourcePath>: added <n>, skippedDuplicates <d>, notAdded <m>`. */
export function memoryImportSummary(plan: MemoryImportTargetPlan): string {
  return (
    `imported into ${plan.label} from ${plan.sourcePath}: ` +
    `added ${plan.added.length}, skippedDuplicates ${plan.skippedDuplicates}, notAdded ${plan.notAdded.length}`
  );
}

export interface MemoryImportRunInput extends MemoryImportInput {
  /** true → nothing is written at all (no file, no directory, no backup, no ledger). */
  dryRun?: boolean;
  /** Clock for the ledger id / ts; default Date.now(). */
  nowMs?: number;
}

export interface MemoryImportTargetResult extends MemoryImportTargetPlan {
  /** Real run only: the ledger id of a target whose file was written. */
  ledgerId?: string;
  /** Real run only: a backup / write / ledger failure — the user-facing message; the file is back in its pre-import state. */
  error?: string;
}

/**
 * Runs the plan. Never throws. A target with nothing to add gets NO backup and
 * NO ledger entry. For a changed target the ordering mirrors
 * consolidateMemory: backup → write → ledger, so a ledger failure puts the
 * previous state back and removes the backup — nothing of the import remains.
 */
export function runMemoryImport(input: MemoryImportRunInput): MemoryImportTargetResult[] {
  const plans = planMemoryImport(input);
  if (input.dryRun === true) return plans;
  const nowMs = input.nowMs ?? Date.now();
  const results: MemoryImportTargetResult[] = [];
  for (const plan of plans) {
    if (plan.status !== "ready" || plan.added.length === 0) {
      results.push({ ...plan });
      continue;
    }
    const ledgerId = newLedgerId(nowMs);
    let backup: string;
    try {
      backup = writeFileBackup(input.homeDir, plan.skillId, ledgerId, {
        version: 1,
        kind: "import",
        skillId: plan.skillId,
        target: plan.path,
        label: plan.label,
        content: plan.before,
      });
    } catch (err) {
      results.push({ ...plan, error: `backup failed: ${errorMessage(err)}; nothing was written` });
      continue;
    }
    // A project facts file that does not exist yet gets its template file (it
    // makes the directory) before the atomic write; if the write fails, the
    // just-created file is removed again so nothing of the import remains.
    const justCreated = !plan.existed;
    const projectSlug = plan.skillId.startsWith("memory/project/") ? plan.skillId.slice("memory/project/".length) : undefined;
    try {
      if (justCreated && projectSlug !== undefined) createProjectMemoryFile(input.homeDir, projectSlug);
      writeMemoryFileAtomic(plan.path, plan.after);
    } catch (err) {
      if (justCreated) {
        try {
          unlinkSync(plan.path);
        } catch {
          // Best effort: the file may not exist after a failed write.
        }
      }
      try {
        removeFileBackup(input.homeDir, backup);
      } catch {
        // The orphan stays in `.backups`; `curator prune` removes it.
      }
      results.push({ ...plan, error: `write failed: ${errorMessage(err)}; nothing was written` });
      continue;
    }
    try {
      appendLedger(input.homeDir, {
        id: ledgerId,
        ts: Math.floor(nowMs / 1000),
        actor: "user",
        action: "import",
        skillId: plan.skillId,
        backup,
        beforeHash: hashSkillMd(plan.before),
        afterHash: hashSkillMd(plan.after),
        summary: memoryImportSummary(plan),
      });
    } catch (err) {
      // The ledger append failed: put the previous state back, and only when
      // that succeeded remove the backup — nothing of the import remains.
      let restored = true;
      try {
        if (plan.existed) writeMemoryFileAtomic(plan.path, plan.before);
        else unlinkSync(plan.path);
      } catch {
        restored = false;
      }
      if (restored) {
        try {
          removeFileBackup(input.homeDir, backup);
        } catch {
          // The orphan stays in `.backups`; `curator prune` removes it.
        }
      }
      results.push({ ...plan, error: `ledger failed: ${errorMessage(err)}; nothing was written` });
      continue;
    }
    results.push({ ...plan, ledgerId });
  }
  return results;
}

// ---------------------------------------------------------------------------
// Export
// ---------------------------------------------------------------------------

export type MemoryExportResult =
  | { status: "exported"; sourceLabel: string; target: string; entries: number; chars: number; budget: number; overBudget: boolean }
  | { status: "empty"; sourceLabel: string; target: string; reason: "no file" | "no entries" }
  /** The file exists and `force` is off: the whole export is refused (exit 1). */
  | { status: "exists"; sourceLabel: string; target: string }
  /** Would have been written, but another target exists and `force` is off: not written, no fault of its own. */
  | { status: "blocked"; sourceLabel: string; target: string }
  | { status: "error"; sourceLabel: string; target: string; error: string };

export interface MemoryExportInput {
  homeDir: string;
  config: AppConfig;
  /** The export directory (absolute; the caller expanded `~`). Created when missing. */
  toDir: string;
  /** Also export this configured project's facts file (pass `config.projects.find(slug)`'s slug; an unknown slug is the CALLER's error, not yours). */
  project?: string;
  /** Overwrite existing target files. */
  force?: boolean;
}

/** One export target: either a payload ready to write or an already-final result (empty / unreadable). */
type MemoryExportPlan =
  | { kind: "write"; sourceLabel: string; target: string; body: string; entryCount: number; chars: number; budget: number }
  | { kind: "skip"; result: MemoryExportResult };

/**
 * Never throws. Targets in order: user → `<toDir>/USER.md`,
 * memory → `<toDir>/MEMORY.md`, then project → `<toDir>/<slug>/MEMORY.md`.
 * Without force, one existing target file blocks every write — the export
 * is all-or-nothing (`exists` for the files that are there, `blocked` for
 * the rest).
 */
export function exportMemoryFiles(input: MemoryExportInput): MemoryExportResult[] {
  const plans: MemoryExportPlan[] = [];
  const consider = (sourceLabel: string, sourcePath: string, target: string, budget: number): void => {
    let raw: string;
    try {
      raw = readFileSync(sourcePath, "utf8");
    } catch (err) {
      if (errnoCode(err) === "ENOENT") {
        plans.push({ kind: "skip", result: { status: "empty", sourceLabel, target, reason: "no file" } });
      } else {
        plans.push({
          kind: "skip",
          result: { status: "error", sourceLabel, target, error: `cannot read ${sourceLabel} (check its permissions)` },
        });
      }
      return;
    }
    const entries = exportableMemoryEntries(raw);
    if (entries.length === 0) {
      plans.push({ kind: "skip", result: { status: "empty", sourceLabel, target, reason: "no entries" } });
      return;
    }
    plans.push({
      kind: "write",
      sourceLabel,
      target,
      body: formatHermesMemory(entries),
      entryCount: entries.length,
      chars: entries.join(HERMES_ENTRY_DELIMITER).length,
      budget,
    });
  };
  consider("user.md", memoryFilePath(input.homeDir, "user"), join(input.toDir, HERMES_MEMORY_FILE_NAMES.user), HERMES_MEMORY_BUDGETS.user);
  consider("memory.md", memoryFilePath(input.homeDir, "memory"), join(input.toDir, HERMES_MEMORY_FILE_NAMES.memory), HERMES_MEMORY_BUDGETS.memory);
  if (input.project !== undefined) {
    consider(
      projectMemoryFileLabel(input.project),
      projectMemoryPath(input.homeDir, input.project),
      join(input.toDir, input.project, HERMES_MEMORY_FILE_NAMES.memory),
      HERMES_MEMORY_BUDGETS.memory,
    );
  }
  // Overwrite check BEFORE any write: without force, one existing target file
  // refuses the whole export — the existing ones are reported as "exists", the
  // other would-be-written targets as "blocked", and nothing is written at all.
  if (input.force !== true) {
    const conflicting = new Set(plans.flatMap((plan) => (plan.kind === "write" && existsSync(plan.target) ? [plan.target] : [])));
    if (conflicting.size > 0) {
      return plans.map((plan) => {
        if (plan.kind === "skip") return plan.result;
        return conflicting.has(plan.target)
          ? { status: "exists", sourceLabel: plan.sourceLabel, target: plan.target }
          : { status: "blocked", sourceLabel: plan.sourceLabel, target: plan.target };
      });
    }
  }
  const results: MemoryExportResult[] = [];
  for (const plan of plans) {
    if (plan.kind === "skip") {
      results.push(plan.result);
      continue;
    }
    try {
      mkdirSync(dirname(plan.target), { recursive: true });
      writeMemoryFileAtomic(plan.target, plan.body);
    } catch (err) {
      results.push({ status: "error", sourceLabel: plan.sourceLabel, target: plan.target, error: `write failed: ${errorMessage(err)}` });
      continue;
    }
    results.push({
      status: "exported",
      sourceLabel: plan.sourceLabel,
      target: plan.target,
      entries: plan.entryCount,
      chars: plan.chars,
      budget: plan.budget,
      overBudget: plan.chars > plan.budget,
    });
  }
  return results;
}
