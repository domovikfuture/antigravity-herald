// Chat-ops spec §7 — "Memory and persona"; memory-facts spec §3.2 — project facts.
// Three Markdown files in the hub home shape the hub assistant's prompt:
// soul.md (persona), user.md (user profile), memory.md (standing facts).
// One file per project, projects/<slug>/memory.md, carries what is true about
// that repository into every worker and judge session of its tasks.
// Everything inside HTML comments `<!-- ... -->` is ignored, so an untouched
// templated file contributes nothing to the prompt.

import type { AppConfig } from "./config";
import { existsSync, mkdirSync, readFileSync, renameSync, statSync, unlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";

/** The three files, in injection order. */
export const MEMORY_FILE_NAMES = { soul: "soul.md", user: "user.md", memory: "memory.md" } as const;
export type MemoryFileKind = keyof typeof MEMORY_FILE_NAMES; // "soul" | "user" | "memory"
export const MEMORY_FILE_KINDS: readonly MemoryFileKind[] = ["soul", "user", "memory"];

export type MemoryLimitKey = "soulMaxChars" | "userMaxChars" | "memoryMaxChars";

export interface MemoryFileSpec {
  kind: MemoryFileKind;
  /** File name inside the hub home. */
  file: string;
  limitKey: MemoryLimitKey;
  /** Short human description used in messages. */
  label: string;
}

export const MEMORY_FILE_SPECS: readonly MemoryFileSpec[] = [
  { kind: "soul", file: "soul.md", limitKey: "soulMaxChars", label: "the persona (soul.md)" },
  { kind: "user", file: "user.md", limitKey: "userMaxChars", label: "the user profile (user.md)" },
  { kind: "memory", file: "memory.md", limitKey: "memoryMaxChars", label: "hub memory (memory.md)" },
];

export function isMemoryFileKind(value: string): value is MemoryFileKind {
  return value === "soul" || value === "user" || value === "memory";
}

export function memoryFileSpec(kind: MemoryFileKind): MemoryFileSpec {
  const spec = MEMORY_FILE_SPECS.find((entry) => entry.kind === kind);
  if (spec === undefined) throw new Error(`unknown memory file kind: ${kind}`);
  return spec;
}

export function memoryFilePath(homeDir: string, kind: MemoryFileKind): string {
  return join(homeDir, memoryFileSpec(kind).file);
}

export function memoryLimit(config: AppConfig, kind: MemoryFileKind): number {
  return config.memory[memoryFileSpec(kind).limitKey];
}

/**
 * Removes every HTML comment `<!-- ... -->` (non-greedy, spans lines, may be
 * several). An unterminated `<!--` (no closing `-->`) is treated as a comment
 * to the end of the file — the user is mid-edit, so hiding the rest is safer.
 * Text outside comments is otherwise untouched (inner line breaks kept, CRLF
 * normalised to LF); the remainder is trimmed (outer whitespace only).
 */
export function stripHtmlComments(raw: string): string {
  let text = raw.replace(/<!--[\s\S]*?-->/g, "");
  const open = text.indexOf("<!--");
  if (open !== -1) text = text.slice(0, open);
  return text.replace(/\r\n/g, "\n").replace(/\r/g, "\n").trim();
}

/** Chars counted against the limit = stripHtmlComments(raw).length. */
export function memoryContributionChars(raw: string): number {
  return stripHtmlComments(raw).length;
}

/**
 * The comparison form of a fact or an entry line, shared by every dedupe
 * that is looser than `appendMemoryFact`'s exact match (the reflector's
 * project fact, the Hermes import): HTML comments removed, lower-cased,
 * whitespace collapsed, an entry bullet `- ` and trailing dots dropped.
 * `" - Prefers short answers."` and `"prefers short answers"` both give
 * `"prefers short answers"`; a line that normalises to `""` (comment-only,
 * blank, a bare dash) never matches anything.
 */
export function normalizeMemoryFact(text: string): string {
  return stripHtmlComments(text).toLowerCase().replace(/\s+/g, " ").trim().replace(/^-\s*/, "").replace(/\.+$/, "").trim();
}

/**
 * True when `fact` repeats an entry of `raw` under normalizeMemoryFact:
 * containment in either direction, so an entry line `"- x"` and the fact
 * `"x"` are the same truth, as are a longer saved entry and a shorter new
 * fact it already contains. Empty comparison forms never match.
 */
export function isDuplicateMemoryFact(fact: string, raw: string): boolean {
  const normalizedFact = normalizeMemoryFact(fact);
  if (normalizedFact === "") return false;
  for (const entry of memoryEntryLines(raw)) {
    const normalizedEntry = normalizeMemoryFact(entry);
    if (normalizedEntry !== "" && (normalizedEntry.includes(normalizedFact) || normalizedFact.includes(normalizedEntry))) {
      return true;
    }
  }
  return false;
}

/**
 * At most `limit` chars of `text` (the first `limit`, then trimmed); shorter
 * text is returned trimmed. The cut never splits a UTF-16 surrogate pair: when
 * the last kept code unit is a high surrogate it is dropped too.
 */
export function clampMemoryText(text: string, limit: number): string {
  const trimmed = text.trim();
  if (trimmed.length <= limit) return trimmed;
  let cut = trimmed.slice(0, limit);
  const lastCode = cut.charCodeAt(cut.length - 1);
  if (lastCode >= 0xd800 && lastCode <= 0xdbff) cut = cut.slice(0, -1);
  return cut.trim();
}

export interface MemoryFileStatus {
  kind: MemoryFileKind;
  path: string;
  exists: boolean;
  /** Present but could not be read (permissions, a directory with that name): nothing is injected. */
  unreadable: boolean;
  /** Chars after comments (0 when missing, unreadable or only comments). */
  chars: number;
  limit: number;
  /** chars > limit. */
  truncated: boolean;
}

export interface MemoryFiles {
  /** Comment-stripped, clamped texts ("" when absent / only comments / unreadable). */
  persona: string; // soul.md
  user: string; // user.md
  memory: string; // memory.md
  /** One status per file, soul → user → memory order. */
  files: MemoryFileStatus[];
  /** One warning per truncated file (memoryFileWarning), same order. */
  warnings: string[];
}

/**
 * Reads the three files under `homeDir`. NEVER throws. Missing → exists false;
 * present but unreadable → exists true, unreadable true; both contribute "".
 */
export function loadMemoryFiles(homeDir: string, config: AppConfig): MemoryFiles {
  const files: MemoryFileStatus[] = [];
  const textByKind: Record<MemoryFileKind, string> = { soul: "", user: "", memory: "" };
  for (const spec of MEMORY_FILE_SPECS) {
    const path = memoryFilePath(homeDir, spec.kind);
    const limit = memoryLimit(config, spec.kind);
    let exists = false;
    let unreadable = false;
    let stripped = "";
    try {
      exists = existsSync(path);
      if (exists) stripped = stripHtmlComments(readFileSync(path, "utf8"));
    } catch {
      // Present but unreadable: report it as existing with no contribution.
      exists = true;
      unreadable = true;
      stripped = "";
    }
    const chars = stripped.length;
    const status: MemoryFileStatus = { kind: spec.kind, path, exists, unreadable, chars, limit, truncated: chars > limit };
    files.push(status);
    textByKind[spec.kind] = clampMemoryText(stripped, limit);
  }
  const warnings = files.filter((status) => status.truncated).map((status) => memoryFileWarning(status));
  return { persona: textByKind.soul, user: textByKind.user, memory: textByKind.memory, files, warnings };
}

export function memoryFileWarning(status: MemoryFileStatus): string {
  const spec = memoryFileSpec(status.kind);
  return (
    `${spec.file} is ${status.chars} chars after comments, over its limit of ${status.limit}` +
    ` (memory.${spec.limitKey}); the prompts get only the first ${status.limit}` +
    ` — run "herald memory show" and shorten it`
  );
}

/**
 * The three templates `init` writes. They consist ONLY of HTML comments, so an
 * untouched file contributes nothing to the prompt
 * (stripHtmlComments(template) === "" for every kind). Generic text only.
 */
export const MEMORY_TEMPLATES: Readonly<Record<MemoryFileKind, string>> = {
  soul: `<!--
soul.md: who the hub assistant is — persona, tone, language.
This comment is ignored; replace it with your persona text.
Keep the file within memory.soulMaxChars (default 1500 chars).
-->
`,
  user: `<!--
user.md: the user — role, preferences, standing conventions.
This comment is ignored; replace it with your profile text.
Keep the file within memory.userMaxChars (default 2500 chars).
Add a line any time: herald memory add "<fact>" --to user
-->
`,
  memory: `<!--
memory.md: environment facts and conventions that hold in every session.
This comment is ignored; replace it with your notes.
Keep the file within memory.memoryMaxChars (default 2500 chars).
Add a line any time: herald memory add "<fact>"
-->
`,
};

/** Writes MEMORY_TEMPLATES into `homeDir` for every file that does not exist yet (mode 0600, private like the rest of the hub home); returns the created paths in soul → user → memory order. */
export function writeMemoryTemplates(homeDir: string): string[] {
  mkdirSync(homeDir, { recursive: true });
  const created: string[] = [];
  for (const spec of MEMORY_FILE_SPECS) {
    const path = memoryFilePath(homeDir, spec.kind);
    if (existsSync(path)) continue;
    writeFileSync(path, MEMORY_TEMPLATES[spec.kind], { encoding: "utf8", mode: 0o600 });
    created.push(path);
  }
  return created;
}

/**
 * Atomic file write: writes `<path>.tmp-<pid>` then renames over `<path>`.
 * Mode 0o600 for a new file; an existing file keeps its mode (the temp file is
 * created with the target's mode so the rename carries it over). When the
 * write or the rename fails the temp file is removed and the error rethrown,
 * so the hub home never keeps a stray `.tmp-<pid>` file.
 */
export function writeMemoryFileAtomic(filePath: string, raw: string): void {
  const tmpPath = `${filePath}.tmp-${process.pid}`;
  let mode = 0o600;
  try {
    mode = statSync(filePath).mode & 0o777;
  } catch {
    // New file → keep 0o600.
  }
  try {
    writeFileSync(tmpPath, raw, { encoding: "utf8", mode });
    renameSync(tmpPath, filePath);
  } catch (err) {
    try {
      unlinkSync(tmpPath);
    } catch {
      // Nothing to clean up (the temp file was never created).
    }
    throw err;
  }
}

export interface MemoryFactResult {
  /** The new file content on success. */
  raw?: string;
  /** The user-facing error on refusal (never set together with raw). */
  error?: string;
}

/** The over-limit refusal `add` and `patch` share (memory-facts spec §3.1): `<verb> it would make <file> exceed its limit (…)`. With `limitKey` (a hub file) the limit is named `memory.<key> = <limit>`; without one (a project facts file) only its number is printed. */
function overLimitRefusal(verb: "adding" | "patching", file: string, limit: number, total: number, limitKey?: MemoryLimitKey): string {
  const named = limitKey === undefined ? `${limit}` : `memory.${limitKey} = ${limit}`;
  return `${verb} it would make ${file} exceed its limit (${named} chars after comments; it would be ${total})`;
}

/**
 * Appends the entry line `- <fact.trim()>` to `raw`, keeping any comments.
 * Duplicate check: any entry line whose visible text (inline comments
 * stripped) equals `- <fact>` or `<fact>` (trimmed) is a refusal. A comment-only
 * raw gets a blank line before the first entry so the entry starts at column 0
 * on its own line. CRLF input is normalised to LF. `fileLabel` overrides the
 * display name in the over-limit refusal (a project facts file passes
 * `projects/<slug>/memory.md`); when given, the message carries no
 * `memory.<key>` prefix — the shape patchMemoryLine uses for its fileLabel.
 */
export function appendMemoryFact(raw: string, fact: string, kind: MemoryFileKind, limit: number, fileLabel?: string): MemoryFactResult {
  const spec = memoryFileSpec(kind);
  const trimmedFact = fact.trim();
  if (trimmedFact === "") return { error: "the fact is empty" };
  const entry = `- ${trimmedFact}`;
  for (const line of memoryEntryLines(raw)) {
    const visibleText = stripHtmlComments(line).trim();
    if (visibleText === entry || visibleText === trimmedFact) return { error: `already saved: ${trimmedFact}` };
  }
  let base = raw.replace(/\r\n/g, "\n");
  if (base !== "" && !base.endsWith("\n")) base += "\n";
  if (base !== "" && stripHtmlComments(base) === "" && !base.endsWith("\n\n")) base += "\n";
  const result = `${base}${entry}\n`;
  const total = memoryContributionChars(result);
  if (total > limit) {
    return {
      error: overLimitRefusal("adding", fileLabel ?? spec.file, limit, total, fileLabel === undefined ? spec.limitKey : undefined),
    };
  }
  return { raw: result };
}

export interface MemoryRemoveResult {
  /** The new file content on success (removed > 0). */
  raw?: string;
  removed?: number;
  error?: string;
}

/**
 * Removes EVERY entry line whose visible text (inline comments stripped)
 * contains `substring` (plain includes, case-sensitive). Every line of the raw
 * text is classified with the same comment semantics as stripHtmlComments: a
 * line counts as an entry line only when it has visible (non-whitespace) text
 * outside HTML comments, and an unterminated `<!--` hides its own line and
 * everything after it. Comment blocks and blank lines are kept; the result
 * ends with `\n` (or is "" when nothing is left). `fileLabel` overrides the
 * display name in the no-match refusal (a project facts file passes
 * `projects/<slug>/memory.md`); without it the hub file name is used.
 */
export function removeMemoryLines(raw: string, substring: string, kind: MemoryFileKind, fileLabel?: string): MemoryRemoveResult {
  const spec = memoryFileSpec(kind);
  if (substring.trim() === "") return { error: "the substring is empty" };
  const lines = raw.split("\n");
  const scan = lineScan(raw);
  const kept: string[] = [];
  let removed = 0;
  for (let index = 0; index < lines.length; index++) {
    const line = lines[index] ?? "";
    const withoutCr = stripTrailingCr(line);
    if (scan.visible[index] === true && stripHtmlComments(withoutCr).includes(substring)) {
      removed++;
      continue;
    }
    kept.push(line);
  }
  if (removed === 0) return { error: `no entry containing "${substring}" in ${fileLabel ?? spec.file}` };
  let result = kept.join("\n");
  if (result !== "" && !result.endsWith("\n")) result += "\n";
  return { raw: result, removed };
}

export interface MemoryPatchResult {
  /** The new file content on success. */
  raw?: string;
  /** Number of patched entry lines (1). */
  patched?: number;
  /** The user-facing error on refusal (never set together with raw). */
  error?: string;
}

/**
 * Rewrites the ONE entry line whose visible text (inline comments stripped)
 * contains `oldText` (plain includes, case-sensitive) so it reads
 * `- <newText>`: the new text is trimmed, a leading "- " is dropped so the
 * dash is never doubled, and a visible line written without the "- " prefix
 * still gets it. Every line of the raw text is classified with the same
 * comment semantics as removeMemoryLines: a line is a candidate only when it
 * has visible (non-whitespace) text outside HTML comments AND the
 * comment-stripped text contains `oldText`, so a match inside a comment
 * block, an inline comment, or after an unterminated `<!--` is never one.
 * Zero candidates refuses; more than one is ambiguous. The duplicate check
 * skips the patched line itself (patching a line to its own text succeeds)
 * and refuses when any other visible entry equals `- <newText>` or
 * `<newText>`. CRLF input is normalised to LF; the whole patched line is
 * rewritten (its inline comment is dropped; a comment that opens on it and
 * closes on a later line is carried over so it keeps hiding those lines)
 * while every other line — comment
 * blocks, blank lines, entries — is kept byte-for-byte, and the result ends
 * with `\n`. A patch that would push the file past `limit` chars after
 * comments is refused with the same text `appendMemoryFact` uses: `fileLabel`
 * is the display name used in the refusals, and `kind` — the hub file kind
 * behind that label — makes the over-limit refusal name the config key
 * (`memory.<key> = <limit>`); a project facts file passes no kind and gets
 * the bare number.
 */
export function patchMemoryLine(raw: string, oldText: string, newText: string, fileLabel: string, limit: number, kind?: MemoryFileKind): MemoryPatchResult {
  if (oldText.trim() === "") return { error: "the old text is empty" };
  let next = newText.trim();
  if (next.startsWith("- ")) next = next.slice(2).trim();
  if (next === "" || next === "-") return { error: "the new text is empty" };
  const entry = `- ${next}`;
  const base = raw.replace(/\r\n/g, "\n");
  const lines = base.split("\n");
  const scan = lineScan(base);
  const candidates: number[] = [];
  for (let index = 0; index < lines.length; index++) {
    if (scan.visible[index] === true && stripHtmlComments(lines[index] ?? "").includes(oldText)) {
      candidates.push(index);
    }
  }
  if (candidates.length === 0) return { error: `no entry containing "${oldText}" in ${fileLabel}` };
  if (candidates.length > 1) {
    return { error: `ambiguous: ${candidates.length} entries contain "${oldText}" — name a longer span` };
  }
  const target = candidates[0]!;
  for (let index = 0; index < lines.length; index++) {
    if (index === target || scan.visible[index] !== true) continue;
    const visible = stripHtmlComments(lines[index] ?? "").trim();
    if (visible === entry || visible === next) return { error: `already saved: ${next}` };
  }
  // A comment that opens on the patched line and closes on a later line keeps
  // hiding those lines: carry its opening over instead of exposing them. A
  // comment that closes on the same line is an inline note and is dropped.
  const patchedLine = lines[target] ?? "";
  const open = patchedLine.lastIndexOf("<!--");
  const carried = open !== -1 && patchedLine.indexOf("-->", open) === -1 ? ` ${patchedLine.slice(open).trimEnd()}` : "";
  lines[target] = `${entry}${carried}`;
  let result = lines.join("\n");
  if (result !== "" && !result.endsWith("\n")) result += "\n";
  const total = memoryContributionChars(result);
  if (total > limit) {
    return { error: overLimitRefusal("patching", fileLabel, limit, total, kind === undefined ? undefined : memoryFileSpec(kind).limitKey) };
  }
  return { raw: result, patched: 1 };
}

/**
 * Entry lines of a file: the lines with visible text outside HTML comments
 * (non-blank after comment stripping), untrimmed except for CR removal.
 */
export function memoryEntryLines(raw: string): string[] {
  const lines = raw.split("\n");
  const scan = lineScan(raw);
  const entries: string[] = [];
  for (let index = 0; index < lines.length; index++) {
    if (scan.visible[index] !== true) continue;
    entries.push(stripTrailingCr(lines[index] ?? ""));
  }
  return entries;
}

function stripTrailingCr(line: string): string {
  return line.endsWith("\r") ? line.slice(0, -1) : line;
}

/**
 * Per line of `raw.split("\n")`: whether the line has visible text outside
 * HTML comments. Walks the raw text tracking `<!--` / `-->` markers; an
 * unterminated `<!--` stays closed-hidden to the end of the file, matching
 * how stripHtmlComments treats it.
 */
function lineScan(raw: string): { visible: boolean[] } {
  const visible: boolean[] = [];
  let inComment = false;
  let lineHasVisible = false;
  let index = 0;
  while (index < raw.length) {
    if (!inComment && raw.startsWith("<!--", index)) {
      inComment = true;
      index += 4;
    } else if (inComment && raw.startsWith("-->", index)) {
      inComment = false;
      index += 3;
    } else {
      const ch = raw[index]!;
      if (ch === "\n") {
        visible.push(lineHasVisible);
        lineHasVisible = false;
      } else if (!inComment && ch.trim() !== "") {
        lineHasVisible = true;
      }
      index += 1;
    }
  }
  visible.push(lineHasVisible);
  return { visible };
}

// Project facts (memory-facts spec §3.2)

/** The template `memory add … --project <slug>` creates `projects/<slug>/memory.md` from: ONLY an HTML comment, so an untouched file contributes nothing. Generic text only. */
export const PROJECT_MEMORY_TEMPLATE = `<!--
projects/<slug>/memory.md: what is true about this repository in every task — build, test and release commands, conventions, pitfalls.
This comment is ignored; replace it with your entries.
Keep the file within memory.projectMaxChars (default 1500 chars).
Add a line any time: herald memory add "<fact>" --project <slug>
-->
`;

/** Display name of a project's facts file, used in messages: `projects/<slug>/memory.md`. */
export function projectMemoryFileLabel(slug: string): string {
  return `projects/${slug}/memory.md`;
}

/** `<homeDir>/projects/<slug>/memory.md`. */
export function projectMemoryPath(homeDir: string, slug: string): string {
  return join(homeDir, "projects", slug, "memory.md");
}

export interface ProjectMemoryStatus {
  slug: string;
  path: string;
  exists: boolean;
  /** Present but could not be read (permissions, a directory with that name): nothing is injected. */
  unreadable: boolean;
  /** Comment-stripped, clamped text ("" when missing, unreadable or only comments). */
  text: string;
  /** Chars after comments BEFORE clamping (0 when missing, unreadable or only comments). */
  chars: number;
  /** config.memory.projectMaxChars. */
  limit: number;
  /** chars > limit. */
  truncated: boolean;
}

/**
 * Reads one project facts file. NEVER throws. Same semantics as
 * loadMemoryFiles for one file: missing → exists false; present but unreadable
 * → exists true, unreadable true; text is stripHtmlComments(file) clamped to
 * config.memory.projectMaxChars (clampMemoryText); chars is the unclamped
 * length.
 */
export function loadProjectMemory(homeDir: string, slug: string, config: AppConfig): ProjectMemoryStatus {
  const path = projectMemoryPath(homeDir, slug);
  const limit = config.memory.projectMaxChars;
  let exists = false;
  let unreadable = false;
  let stripped = "";
  try {
    exists = existsSync(path);
    if (exists) stripped = stripHtmlComments(readFileSync(path, "utf8"));
  } catch {
    // Present but unreadable: report it as existing with no contribution.
    exists = true;
    unreadable = true;
    stripped = "";
  }
  const chars = stripped.length;
  return {
    slug,
    path,
    exists,
    unreadable,
    text: clampMemoryText(stripped, limit),
    chars,
    limit,
    truncated: chars > limit,
  };
}

/** The worker / judge prompt appendix; "" when the file is missing, unreadable or only comments. */
export function renderProjectFactsAppendix(status: ProjectMemoryStatus): string {
  if (!status.exists || status.unreadable || status.text === "") return "";
  return `Project facts (${status.slug}) — what is true about this repository in every task:\n${status.text}`;
}

/** Warning for a file over its limit (doctor). */
export function projectMemoryWarning(status: ProjectMemoryStatus): string {
  return (
    `${projectMemoryFileLabel(status.slug)} is ${status.chars} chars after comments, over its limit of ${status.limit}` +
    ` (memory.projectMaxChars); the worker and judge prompts get only the first ${status.limit}` +
    ` — run "herald memory show --project ${status.slug}" and shorten it`
  );
}

// A file near its limit (memory-facts spec §3.2, doctor)

/** From this share of its limit on, a fact file gets the doctor's "run memory consolidate" warning. */
export const MEMORY_NEAR_LIMIT_RATIO = 0.9;

/**
 * True when a file that is within its limit is at ≥ 90 % of it (integer
 * arithmetic, so a boundary file such as 90/100 counts and 89/100 does not).
 * An over-limit file is not "near": it is reported as truncated.
 */
export function isMemoryNearlyFull(chars: number, limit: number): boolean {
  return limit > 0 && chars <= limit && chars * 10 >= limit * 9;
}

/** `<chars>/<limit>` as a whole percent, floored; 0 for a zero limit. */
export function memoryPercentOf(chars: number, limit: number): number {
  return limit > 0 ? Math.floor((chars / limit) * 100) : 0;
}

/**
 * Warning for an entry file (user.md / memory.md) at ≥ 90 % of its limit: the
 * numbers and the fix, `memory consolidate --to <kind>` (a file over its limit
 * gets memoryFileWarning instead).
 */
export function memoryNearlyFullWarning(status: MemoryFileStatus): string {
  const spec = memoryFileSpec(status.kind);
  return (
    `${spec.file} is at ${status.chars}/${status.limit} chars (${memoryPercentOf(status.chars, status.limit)} % of memory.${spec.limitKey}); ` +
    `run "herald memory consolidate --to ${status.kind}" before it fills up`
  );
}

/** The same warning for a project facts file; the fix names `--project <slug>`. */
export function projectMemoryNearlyFullWarning(status: ProjectMemoryStatus): string {
  return (
    `${projectMemoryFileLabel(status.slug)} is at ${status.chars}/${status.limit} chars` +
    ` (${memoryPercentOf(status.chars, status.limit)} % of memory.projectMaxChars); ` +
    `run "herald memory consolidate --project ${status.slug}" before it fills up`
  );
}

/**
 * The same numbers for soul.md: persona prose, not entries, so consolidate
 * refuses it and the fix is to shorten the text by hand.
 */
export function soulNearlyFullWarning(status: MemoryFileStatus): string {
  const spec = memoryFileSpec("soul");
  return (
    `${spec.file} is at ${status.chars}/${status.limit} chars (${memoryPercentOf(status.chars, status.limit)} % of memory.${spec.limitKey}); ` +
    `it is persona prose, not entries — shorten it by hand before it fills up`
  );
}

/**
 * Creates `<homeDir>/projects/<slug>/memory.md` from PROJECT_MEMORY_TEMPLATE
 * (parent directories created; mode 0600; exclusive create so a concurrent
 * write is never clobbered) when it does not exist yet and returns its path.
 * An existing file is left untouched (content and mode). Throws only when the
 * directory or the file write fails for another reason than "already exists".
 */
export function createProjectMemoryFile(homeDir: string, slug: string): string {
  const path = projectMemoryPath(homeDir, slug);
  mkdirSync(join(homeDir, "projects", slug), { recursive: true });
  try {
    writeFileSync(path, PROJECT_MEMORY_TEMPLATE, { encoding: "utf8", mode: 0o600, flag: "wx" });
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "EEXIST") return path;
    throw err;
  }
  return path;
}
