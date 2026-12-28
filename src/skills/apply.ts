// The single write path for skills (spec §8). Every create / patch / archive /
// restore / move / rollback / export goes through applyLessons() / applyOps() /
// writeExport(), which run, per lesson: redact → forbidden patterns → validate →
// snapshot → write atomically → ledger + telemetry. The Hermes skill bridge
// (bridge.ts) reuses the same primitives: redactLessonText, findForbiddenPattern,
// writeSkillFiles, createBackup, appendLedger, recordUsage. No other module
// writes SKILL.md files.
//
// Rejections never abort the batch: a rejected lesson gets a `reject` ledger
// entry (summary = reason) and is reported, the other lessons still apply.

import { chmodSync, existsSync, mkdirSync, readdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import * as path from "node:path";
import { randomBytes } from "node:crypto";
import { appConfigSchema, loadSecrets, readDaemonToken, type AppConfig } from "../config";
import { REDACTED, redactSecrets, secretValuesOf } from "../redact";
import { errorMessage } from "../util";
import { parseFrontmatter } from "./frontmatter";
import {
  appendLedger,
  createBackup,
  hashSkillMd,
  newLedgerId,
  readLedger,
  restoreBackup,
  type LedgerEntry,
} from "./ledger";
import { recordUsage } from "./usage";
import {
  DESCRIPTION_MAX_CHARS,
  DESCRIPTION_MIN_CHARS,
  SKILL_MD,
  SKILL_NAME_RE,
  profileSkillsDir,
  projectSkillsDir,
  skillId,
  type SkillRecord,
  type SkillScope,
} from "./store";

// ---------------------------------------------------------------------------
// Types (the contract Tasks 16-17 code against)
// ---------------------------------------------------------------------------

export type LessonOp = "create" | "patch";
/** `replace_body` swaps the whole body (curator consolidation only; lessons never take it). */
export type PatchMode = "append" | "replace_section" | "replace_body";
export type SkillActor = "agent" | "user" | "curator";

/** One lesson as the reflector / chat assistant / CLI produces it (spec §7.4). */
export interface Lesson {
  scope?: "profile" | "project";
  projectSlug?: string | null;
  op: LessonOp;
  name: string;
  description?: string;
  rationale?: string;
  body?: string;
  patch?: LessonPatch;
}

export interface LessonPatch {
  mode: PatchMode;
  heading?: string;
  text: string;
}

export interface ApplyOptions {
  actor: SkillActor;
  taskId?: string;
  proposalId?: string;
  /** Secret values to redact; when omitted they are loaded from the hub home (.env + daemon.token). */
  secrets?: string[];
}

export interface AppliedLesson {
  /** The op ACTUALLY applied: a create that fell back to an append is "patch". */
  op: LessonOp;
  skillId: string;
  name: string;
  summary: string;
  ledgerId: string;
  backup?: string;
  linesAdded?: number;
}

export interface RejectedLesson {
  name: string;
  skillId: string;
  reason: string;
  ledgerId: string;
}

export interface ApplyReport {
  applied: AppliedLesson[];
  rejected: RejectedLesson[];
}

/** Already-validated op: no redaction / validation / fallbacks, still snapshot + atomic write + ledger + telemetry. */
export type SkillOp =
  | {
      kind: "create";
      scope: SkillScope;
      projectSlug?: string | null;
      name: string;
      description: string;
      body: string;
      files?: Record<string, string>;
      summary?: string;
    }
  | {
      kind: "patch";
      scope: SkillScope;
      projectSlug?: string | null;
      name: string;
      mode: PatchMode;
      text: string;
      heading?: string;
      /** When set, a resulting body above this many bytes throws (`body exceeds maxSkillBytes`) before any snapshot or write. */
      maxBytes?: number;
      summary?: string;
    }
  | { kind: "archive"; scope: SkillScope; projectSlug?: string | null; name: string; summary?: string }
  | { kind: "restore"; scope: SkillScope; projectSlug?: string | null; name: string; summary?: string };

export type OpKind = SkillOp["kind"] | "move" | "export" | "rollback";

export interface AppliedOp {
  kind: OpKind;
  skillId: string;
  name: string;
  summary: string;
  ledgerId: string;
  backup?: string;
  linesAdded?: number;
}

export interface RejectedOp {
  kind: OpKind;
  skillId: string;
  name: string;
  reason: string;
}

/** Propose mode: lessons waiting for the user in `skills/.proposals/<id>.json`. */
export interface Proposal {
  version: 1;
  id: string;
  ts: number;
  status: "pending" | "applied" | "dropped";
  taskId?: string;
  actor: SkillActor;
  lessons: Lesson[];
  appliedAt?: number;
  appliedLedgerIds?: string[];
  droppedAt?: number;
}

// ---------------------------------------------------------------------------
// Step 1: redaction, step 2: forbidden patterns
// ---------------------------------------------------------------------------

const TOKEN_PATTERNS: RegExp[] = [
  /\bsk-[A-Za-z0-9_-]{16,}/g,
  /\bgh[pousr]_[A-Za-z0-9]{20,}/g,
  /\bgithub_pat_[A-Za-z0-9_]{20,}/g,
  /\bxox[baprs]-[A-Za-z0-9-]{10,}/g,
  /\bAKIA[0-9A-Z]{16}\b/g,
  /\beyJ[A-Za-z0-9_-]{5,}\.[A-Za-z0-9_-]{5,}\.[A-Za-z0-9_-]{5,}/g,
  /\b[0-9a-fA-F]{32,}\b/g,
];

/** A long base64-looking run: only when it mixes an uppercase letter AND a digit, so plain words and identifiers stay. */
const BASE64_RUN_RE = /[A-Za-z0-9+/]{32,}={0,2}/g;

function looksLikeBase64(run: string): boolean {
  return /[A-Z]/.test(run) && /[0-9]/.test(run);
}

/** `redactSecrets` with the given secret values, then the built-in token-shaped patterns. */
export function redactLessonText(text: string, secrets: readonly string[]): string {
  let out = redactSecrets(text, [...secrets]);
  for (const pattern of TOKEN_PATTERNS) out = out.replace(pattern, REDACTED);
  out = out.replace(BASE64_RUN_RE, (run) => (looksLikeBase64(run) ? REDACTED : run));
  return out;
}

/**
 * Secret values for the pipeline: .env + daemon.token; when .env is malformed
 * (loadSecrets throws) still redact daemon.token, like the CLI's log redaction.
 * An unreadable daemon.token propagates (fail closed).
 */
export function loadSkillSecrets(homeDir: string): string[] {
  try {
    return secretValuesOf(loadSecrets(homeDir));
  } catch {
    const token = readDaemonToken(homeDir);
    return token === null ? [] : [token];
  }
}

/** First pattern matching `text`, or null. Strings are compiled; stateful `g` flags are never shared between calls. */
export function findForbiddenPattern(text: string, patterns: readonly (string | RegExp)[]): RegExp | null {
  for (const pattern of patterns) {
    const source = typeof pattern === "string" ? pattern : pattern.source;
    const flags = typeof pattern === "string" ? "" : pattern.flags.replace("g", "");
    if (new RegExp(source, flags).test(text)) return new RegExp(source, flags);
  }
  return null;
}

// ---------------------------------------------------------------------------
// SKILL.md rendering and body patching (pure)
// ---------------------------------------------------------------------------

/** `---\nname\ndescription\n---\n\n<body>`; the description is a plain scalar unless YAML needs it quoted. */
export function formatSkillMd(name: string, description: string, body: string): string {
  const plain = /^[A-Za-z0-9][^\n#:]*\S$/.test(description) || /^[A-Za-z0-9]\S*$/.test(description);
  const quoted = plain
    ? description
    : description.includes('"')
      ? `'${description.replaceAll("'", "''")}'`
      : `"${description.replaceAll("\\", "\\\\").replaceAll('"', '\\"')}"`;
  return `---\nname: ${name}\ndescription: ${quoted}\n---\n\n${body.trim()}\n`;
}

interface HeadingLine {
  level: number;
  text: string;
}

/** `#`..`######` heading outside a code fence; null for anything else. */
function headingOf(line: string, inFence: boolean): HeadingLine | null {
  if (inFence) return null;
  const match = /^(#{1,6})\s+(.*?)\s*#*\s*$/.exec(line);
  if (match === null) return null;
  return { level: match[1]!.length, text: match[2]! };
}

function isFence(line: string): boolean {
  return /^\s*(```|~~~)/.test(line);
}

/** Index of the first heading whose text equals `heading` (case-insensitive), or -1. */
function findHeading(lines: string[], heading: string): number {
  let inFence = false;
  const wanted = heading.trim().toLowerCase();
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i] ?? "";
    if (isFence(line)) {
      inFence = !inFence;
      continue;
    }
    const found = headingOf(line, inFence);
    if (found !== null && found.text.toLowerCase() === wanted) return i;
  }
  return -1;
}

/** Index of the first line after `start` holding a heading of level <= the heading at `start`. */
function sectionEnd(lines: string[], start: number, level: number): number {
  let inFence = false;
  for (let i = 0; i < start + 1; i++) {
    if (isFence(lines[i] ?? "")) inFence = !inFence;
  }
  for (let i = start + 1; i < lines.length; i++) {
    const line = lines[i] ?? "";
    if (isFence(line)) {
      inFence = !inFence;
      continue;
    }
    const heading = headingOf(line, inFence);
    if (heading !== null && heading.level <= level) return i;
  }
  return lines.length;
}

export interface PatchBodyResult {
  body: string;
  fellBack: boolean;
  linesAdded: number;
}

function countLines(text: string): number {
  return text.length === 0 ? 0 : text.split("\n").length;
}

/**
 * Apply a patch to a Markdown body (pure). `append` adds the text at the end;
 * `replace_section` swaps the content of the heading's section (up to the next
 * heading of the same or higher level); when that heading is missing the text
 * is appended under a `## Lessons` heading instead (created when absent,
 * otherwise at the end of that section) and `fellBack` is true.
 */
export function patchBody(body: string, patch: LessonPatch): PatchBodyResult {
  const text = patch.text.trim();
  const linesAdded = countLines(text);
  if (patch.mode === "replace_body") {
    return { body: `${text}\n`, fellBack: false, linesAdded };
  }
  if (patch.mode === "append") {
    const base = body.trimEnd();
    return { body: base.length === 0 ? `${text}\n` : `${base}\n\n${text}\n`, fellBack: false, linesAdded };
  }

  const lines = body.trimEnd().split("\n");
  const index = findHeading(lines, patch.heading ?? "");
  if (index === -1) {
    const lessons = findHeading(lines, "Lessons");
    if (lessons === -1) {
      const base = body.trimEnd();
      return {
        body: `${base.length === 0 ? "" : `${base}\n`}\n## Lessons\n\n${text}\n`,
        fellBack: true,
        linesAdded,
      };
    }
    const end = sectionEnd(lines, lessons, headingOf(lines[lessons] ?? "", false)?.level ?? 2);
    return { body: insertAtSectionEnd(lines, lessons, end, text), fellBack: true, linesAdded };
  }

  const level = headingOf(lines[index] ?? "", false)?.level ?? 1;
  const end = sectionEnd(lines, index, level);
  const out = [...lines.slice(0, index + 1), "", ...text.split("\n"), ...(end < lines.length ? [""] : []), ...lines.slice(end)];
  return { body: `${out.join("\n").trimEnd()}\n`, fellBack: false, linesAdded };
}

function insertAtSectionEnd(lines: string[], start: number, end: number, text: string): string {
  let insertAt = end;
  while (insertAt > start + 1 && (lines[insertAt - 1] ?? "").trim() === "") insertAt--;
  const out = [
    ...lines.slice(0, insertAt),
    "",
    ...text.split("\n"),
    ...(end < lines.length ? [""] : []),
    ...lines.slice(end),
  ];
  return `${out.join("\n").trimEnd()}\n`;
}

// ---------------------------------------------------------------------------
// Files
// ---------------------------------------------------------------------------

/** `{ "SKILL.md": …, "<rel path>": … }` for every file of a skill (all treated as UTF-8 text). */
export function readSkillFiles(skill: SkillRecord): Record<string, string> {
  const files: Record<string, string> = { [SKILL_MD]: readFileSync(skill.skillMd, "utf8") };
  for (const rel of skill.files) files[rel] = readFileSync(path.join(skill.dir, rel), "utf8");
  return files;
}

/**
 * Write `files` into `<rootDir>/<name>/` atomically: every file goes to a temp
 * file in its own directory and is renamed into place; skill dir 0700, files
 * 0600 (default perms with `private: false`, used for repo exports). Refuses
 * `..` segments and absolute paths. Returns the skill dir.
 */
export function writeSkillFiles(
  rootDir: string,
  name: string,
  files: Record<string, string | Buffer>,
  options: { private?: boolean } = {},
): string {
  const priv = options.private !== false;
  const dirMode = priv ? 0o700 : 0o755;
  const fileMode = priv ? 0o600 : 0o644;
  const rootExisted = existsSync(rootDir);
  mkdirSync(rootDir, { recursive: true, mode: dirMode });
  const dir = path.join(rootDir, name);
  mkdirSync(dir, { recursive: true, mode: dirMode });
  const dirs = new Set<string>([dir]);
  for (const [rel, content] of Object.entries(files)) {
    if (rel.length === 0 || path.isAbsolute(rel) || rel.split(/[\\/]/).includes("..")) {
      throw new Error(`refusing to write outside the skill directory: ${rel}`);
    }
    const target = path.join(dir, rel);
    const parent = path.dirname(target);
    mkdirSync(parent, { recursive: true, mode: dirMode });
    let current = parent;
    while (current.startsWith(dir)) {
      dirs.add(current);
      if (current === dir) break;
      current = path.dirname(current);
    }
    const tmp = path.join(parent, `.${path.basename(target)}.tmp-${randomBytes(4).toString("hex")}`);
    writeFileSync(tmp, content, { mode: fileMode });
    renameSync(tmp, target);
    chmodSync(target, fileMode);
  }
  if (priv) {
    for (const directory of dirs) chmodSync(directory, dirMode);
    if (!rootExisted) chmodSync(rootDir, dirMode);
  }
  return dir;
}

// ---------------------------------------------------------------------------
// Shared op writer (steps 4-6): snapshot, atomic write, ledger, telemetry
// ---------------------------------------------------------------------------

interface OpTarget {
  id: string;
  name: string;
  root: string;
}

type OpScope = { scope: SkillScope; projectSlug?: string | null; name: string };

function opTarget(homeDir: string, op: OpScope): OpTarget {
  if (op.scope === "repo") throw new Error("repo skills are read-only for the hub");
  if (op.scope === "project") {
    const slug = op.projectSlug ?? "";
    if (slug.length === 0) throw new Error("project scope requires a project");
    return { id: skillId("project", slug, op.name), name: op.name, root: projectSkillsDir(homeDir, slug) };
  }
  return { id: skillId("profile", null, op.name), name: op.name, root: profileSkillsDir(homeDir) };
}

function readSkillMd(dir: string): string {
  return readFileSync(path.join(dir, SKILL_MD), "utf8");
}

/**
 * The frontmatter block of a SKILL.md verbatim — through the closing `---`
 * line — or null when the text has none. A patch splices only the body, so
 * extra keys (`license:`, `allowed-tools:`, …) and the original quoting of a
 * hand-written skill survive it byte for byte (BOM and CRLF are normalised
 * the same way `parseFrontmatter` does).
 */
export function frontmatterBlock(text: string): string | null {
  const stripped = text.charCodeAt(0) === 0xfeff ? text.slice(1) : text;
  const lines = stripped.split(/\r?\n/);
  if ((lines[0] ?? "").trim() !== "---") return null;
  const closeIndex = lines.findIndex((line, index) => index > 0 && line.trim() === "---");
  return closeIndex === -1 ? null : lines.slice(0, closeIndex + 1).join("\n");
}

function archiveDir(homeDir: string, skillIdValue: string): string {
  return path.join(homeDir, "skills", ".archive", skillIdValue.replaceAll("/", "--"));
}

function ledgerFields(options: ApplyOptions): { taskId?: string; proposalId?: string } {
  return {
    ...(options.taskId !== undefined ? { taskId: options.taskId } : {}),
    ...(options.proposalId !== undefined ? { proposalId: options.proposalId } : {}),
  };
}

/** One already-validated op through steps 4-6. Throws on any problem (callers turn it into a rejection). */
function applyOneOp(homeDir: string, op: SkillOp, options: ApplyOptions): AppliedOp {
  const target = opTarget(homeDir, op);
  const dir = path.join(target.root, target.name);
  const ledgerId = newLedgerId();

  if (op.kind === "create") {
    if (existsSync(dir)) throw new Error(`skill "${target.id}" already exists`);
    const content = formatSkillMd(op.name, op.description, op.body);
    writeSkillFiles(target.root, op.name, { [SKILL_MD]: content, ...op.files });
    const summary = op.summary ?? `created ${target.id}`;
    appendLedger(homeDir, {
      id: ledgerId,
      actor: options.actor,
      action: "create",
      skillId: target.id,
      ...ledgerFields(options),
      afterHash: hashSkillMd(content),
      summary,
    });
    recordUsage(homeDir, { id: target.id, type: "create", by: options.actor, detail: summary });
    return { kind: "create", skillId: target.id, name: op.name, summary, ledgerId };
  }

  if (op.kind === "patch") {
    if (!existsSync(dir)) throw new Error(`skill "${target.id}" not found`);
    const before = readSkillMd(dir);
    // Only the body changes: the frontmatter is spliced back verbatim, and a
    // skill without one is left alone rather than rewritten with an empty description.
    const header = frontmatterBlock(before);
    if (header === null) throw new Error(`skill "${target.id}" has no parsable frontmatter`);
    const patched = patchBody(parseFrontmatter(before).body, { mode: op.mode, heading: op.heading, text: op.text });
    if (op.maxBytes !== undefined && Buffer.byteLength(patched.body, "utf8") > op.maxBytes) {
      throw new Error(`body exceeds maxSkillBytes (${op.maxBytes} bytes)`);
    }
    const content = `${header}\n\n${patched.body.trim()}\n`;
    const backup = createBackup(homeDir, target.id, dir, ledgerId);
    writeSkillFiles(target.root, op.name, { [SKILL_MD]: content });
    let summary =
      op.summary ??
      (op.mode === "append"
        ? `appended ${patched.linesAdded} line(s) to ${target.id}`
        : op.mode === "replace_body"
          ? `replaced the body of ${target.id}`
          : `replaced "${(op.heading ?? "").trim()}" in ${target.id}`);
    if (patched.fellBack) {
      summary = `appended ${patched.linesAdded} line(s) to ${target.id} under Lessons (heading "${(op.heading ?? "").trim()}" not found)`;
    }
    appendLedger(homeDir, {
      id: ledgerId,
      actor: options.actor,
      action: "patch",
      skillId: target.id,
      ...ledgerFields(options),
      backup,
      beforeHash: hashSkillMd(before),
      afterHash: hashSkillMd(content),
      summary,
    });
    recordUsage(homeDir, { id: target.id, type: "patch", by: options.actor, detail: summary });
    return { kind: "patch", skillId: target.id, name: op.name, summary, ledgerId, backup, linesAdded: patched.linesAdded };
  }

  if (op.kind === "archive") {
    if (!existsSync(dir)) throw new Error(`skill "${target.id}" not found`);
    const backup = createBackup(homeDir, target.id, dir, ledgerId);
    const dest = archiveDir(homeDir, target.id);
    if (existsSync(dest)) throw new Error(`archive slot "${dest}" already exists`);
    mkdirSync(path.dirname(dest), { recursive: true, mode: 0o700 });
    renameSync(dir, dest);
    const summary = op.summary ?? `archived ${target.id}`;
    appendLedger(homeDir, { id: ledgerId, actor: options.actor, action: "archive", skillId: target.id, ...ledgerFields(options), backup, summary });
    recordUsage(homeDir, { id: target.id, type: "archive", by: options.actor, detail: summary });
    return { kind: "archive", skillId: target.id, name: op.name, summary, ledgerId, backup };
  }

  // restore
  const source = archiveDir(homeDir, target.id);
  if (!existsSync(source)) throw new Error(`no archived copy of "${target.id}"`);
  if (existsSync(dir)) throw new Error(`skill "${target.id}" already exists`);
  mkdirSync(target.root, { recursive: true, mode: 0o700 });
  renameSync(source, dir);
  chmodSync(dir, 0o700);
  const summary = op.summary ?? `restored ${target.id}`;
  appendLedger(homeDir, { id: ledgerId, actor: options.actor, action: "restore", skillId: target.id, ...ledgerFields(options), summary });
  recordUsage(homeDir, { id: target.id, type: "restore", by: options.actor, detail: summary });
  return { kind: "restore", skillId: target.id, name: op.name, summary, ledgerId };
}

/** Already-validated ops: each op either applies or is rejected with the error message; never throws for op-level problems. */
export function applyOps(
  homeDir: string,
  _config: AppConfig,
  ops: readonly SkillOp[],
  options: ApplyOptions,
): { applied: AppliedOp[]; rejected: RejectedOp[] } {
  const applied: AppliedOp[] = [];
  const rejected: RejectedOp[] = [];
  for (const op of ops) {
    try {
      applied.push(applyOneOp(homeDir, op, options));
    } catch (err) {
      let id = op.name;
      try {
        id = opTarget(homeDir, op).id;
      } catch {
        // keep the bare name
      }
      rejected.push({ kind: op.kind, skillId: id, name: op.name, reason: errorMessage(err) });
    }
  }
  return { applied, rejected };
}

// ---------------------------------------------------------------------------
// applyLessons: steps 1-3 + the shared op writer
// ---------------------------------------------------------------------------

function rejectLesson(homeDir: string, lesson: Lesson, options: ApplyOptions, target: string, reason: string, secrets: readonly string[]): RejectedLesson {
  const ledgerId = newLedgerId();
  appendLedger(homeDir, {
    id: ledgerId,
    actor: options.actor,
    action: "reject",
    skillId: target,
    ...ledgerFields(options),
    summary: redactLessonText(reason, secrets),
  });
  return { name: typeof lesson.name === "string" ? redactLessonText(lesson.name, secrets).trim() : "", skillId: target, reason, ledgerId };
}

type LessonOutcome = { ok: true; value: AppliedLesson } | { ok: false; value: RejectedLesson };

function applyOneLesson(homeDir: string, config: AppConfig, lesson: Lesson, options: ApplyOptions, secrets: readonly string[]): LessonOutcome {
  // Step 1: redact every text that can reach a file, the ledger or an error line —
  // the skill name included (a lowercase secret such as `hunter-two-value` is name-shaped).
  const name = redactLessonText(typeof lesson.name === "string" ? lesson.name : "", secrets).trim();
  const scope = lesson.scope ?? "profile";
  const slug = scope === "project" ? (lesson.projectSlug ?? "") : null;
  const targetId = skillId(scope, slug, name);
  const reject = (reason: string): LessonOutcome => ({
    ok: false,
    value: rejectLesson(homeDir, lesson, options, targetId, reason, secrets),
  });

  const description = redactLessonText(lesson.description ?? "", secrets).trim();
  const body = redactLessonText(lesson.body ?? "", secrets);
  const patchText = lesson.patch !== undefined ? redactLessonText(lesson.patch.text ?? "", secrets) : "";
  const heading = lesson.patch?.heading !== undefined ? redactLessonText(lesson.patch.heading, secrets).trim() : undefined;
  const rationale = redactLessonText(lesson.rationale ?? "", secrets).trim();

  // Step 2: forbidden patterns — every field that can be persisted is checked on
  // its own, so an anchored pattern (`^nope$`) applies to each field, not to the joined text.
  for (const field of [name, description, body, patchText, heading ?? "", rationale]) {
    const forbidden = findForbiddenPattern(field, config.skills.forbiddenPatterns);
    if (forbidden !== null) return reject(`forbidden pattern: ${forbidden.source}`);
  }

  // Step 3: validation + fallbacks.
  if (lesson.op !== "create" && lesson.op !== "patch") return reject(`invalid op "${String(lesson.op)}" (expected create|patch)`);
  if (!SKILL_NAME_RE.test(name)) return reject(`invalid skill name "${name}"`);
  let project = undefined as AppConfig["projects"][number] | undefined;
  if (scope === "project") {
    project = config.projects.find((candidate) => candidate.slug === slug);
    if (project === undefined) return reject(`unknown project "${slug}"`);
  }
  const dir = path.join(scope === "project" && project !== undefined ? projectSkillsDir(homeDir, project.slug) : profileSkillsDir(homeDir), name);
  const exists = existsSync(dir);

  let op: SkillOp;
  if (lesson.op === "create") {
    if (description.length < DESCRIPTION_MIN_CHARS || description.length > DESCRIPTION_MAX_CHARS) {
      return reject(`description must be ${DESCRIPTION_MIN_CHARS}-${DESCRIPTION_MAX_CHARS} characters`);
    }
    if (!description.startsWith("Use when ")) return reject('description must start with "Use when "');
    if (body.trim().length === 0) return reject("empty body");
    const maxBytes = config.skills.maxSkillBytes;
    if (Buffer.byteLength(body, "utf8") > maxBytes) return reject(`body exceeds maxSkillBytes (${maxBytes} bytes)`);
    // Fallback: a create for a name that already exists in this tier appends instead.
    op = exists
      ? { kind: "patch", scope, projectSlug: project?.slug ?? null, name, mode: "append", text: body, maxBytes: maxBytes }
      : { kind: "create", scope, projectSlug: project?.slug ?? null, name, description, body };
  } else {
    const patch = lesson.patch;
    if (typeof lesson.body === "string" && lesson.body.trim().length > 0) return reject("patch lessons take patch.text, not body");
    if (patch === undefined || typeof patch.text !== "string" || patch.text.trim().length === 0) return reject("patch text is required");
    const mode = patch.mode ?? "append";
    if (mode !== "append" && mode !== "replace_section") return reject(`invalid patch mode "${String(mode)}"`);
    if (mode === "replace_section" && (heading ?? "").length === 0) return reject("heading is required for replace_section");
    if (!exists) return reject(`skill "${targetId}" not found`);
    op = { kind: "patch", scope, projectSlug: project?.slug ?? null, name, mode, heading, text: patchText, maxBytes: config.skills.maxSkillBytes };
  }

  // Steps 4-6 (a rationale becomes the one-line ledger / telemetry summary).
  if (rationale.length > 0) op = { ...op, summary: rationale.replace(/\s+/g, " ").trim() };
  try {
    const result = applyOneOp(homeDir, op, options);
    const summary = result.summary;
    return {
      ok: true,
      value: {
        op: op.kind === "create" ? "create" : "patch",
        skillId: result.skillId,
        name,
        summary,
        ledgerId: result.ledgerId,
        ...(result.backup !== undefined ? { backup: result.backup } : {}),
        ...(result.linesAdded !== undefined ? { linesAdded: result.linesAdded } : {}),
      },
    };
  } catch (err) {
    return reject(errorMessage(err));
  }
}

/**
 * Spec §8 steps 1-6 for every lesson, independently: a rejected lesson gets a
 * `reject` ledger entry and never stops the others.
 */
export function applyLessons(homeDir: string, config: AppConfig, lessons: readonly Lesson[], options: ApplyOptions): ApplyReport {
  const secrets = options.secrets ?? loadSkillSecrets(homeDir);
  const applied: AppliedLesson[] = [];
  const rejected: RejectedLesson[] = [];
  for (const lesson of lessons) {
    const outcome = applyOneLesson(homeDir, config, lesson, options, secrets);
    if (outcome.ok) applied.push(outcome.value);
    else rejected.push(outcome.value);
  }
  return { applied, rejected };
}

// ---------------------------------------------------------------------------
// enable / disable: skills.disabled in config.json
// ---------------------------------------------------------------------------

/**
 * Add / remove the skill in `skills.disabled` (raw JSON merge so unknown keys
 * survive, re-validated with appConfigSchema, written atomically). `disable`
 * adds the skill id unless a bare-name entry already disables it; `enable`
 * removes both the `scope/name` and the bare-name entries. Records the usage
 * event. Returns the parsed new config; throws when config.json is unusable.
 */
export function setSkillDisabled(homeDir: string, _config: AppConfig, target: string, disabled: boolean): AppConfig {
  const configPath = path.join(homeDir, "config.json");
  const root = JSON.parse(readFileSync(configPath, "utf8")) as unknown;
  if (root === null || typeof root !== "object" || Array.isArray(root)) {
    throw new Error(`invalid config root in ${configPath} (expected a JSON object)`);
  }
  const rootRecord = root as Record<string, unknown>;
  const rawSkills =
    rootRecord.skills !== null && typeof rootRecord.skills === "object" && !Array.isArray(rootRecord.skills)
      ? { ...(rootRecord.skills as Record<string, unknown>) }
      : {};
  const existing = Array.isArray(rawSkills.disabled)
    ? (rawSkills.disabled as unknown[]).filter((entry): entry is string => typeof entry === "string")
    : [];
  const bareName = target.split("/").pop() ?? target;
  const next = disabled
    ? existing.includes(target) || existing.includes(bareName)
      ? existing
      : [...existing, target]
    : existing.filter((entry) => entry !== target && entry !== bareName);
  rawSkills.disabled = next;
  rootRecord.skills = rawSkills;
  const parsed = appConfigSchema.safeParse(rootRecord);
  if (!parsed.success) throw new Error("editing skills.disabled produced an invalid config");
  const tmp = path.join(homeDir, `.config.json.tmp-${randomBytes(4).toString("hex")}`);
  writeFileSync(tmp, `${JSON.stringify(rootRecord, null, 2)}\n`, { mode: 0o600 });
  renameSync(tmp, configPath);
  recordUsage(homeDir, { id: target, type: disabled ? "disable" : "enable", by: "user" });
  return parsed.data;
}

// ---------------------------------------------------------------------------
// move / export / rollback
// ---------------------------------------------------------------------------

function findProject(config: AppConfig, slug: string): AppConfig["projects"][number] {
  const project = config.projects.find((candidate) => candidate.slug === slug);
  if (project === undefined) throw new Error(`unknown project "${slug}"`);
  return project;
}

/**
 * Move a hub skill between the profile tier and a project tier: the
 * destination (SKILL.md + supporting files) is written first, the source is
 * snapshotted, then removed. Ledger `move` (skillId = destination), usage
 * `create` for the destination id.
 */
export function moveSkill(
  homeDir: string,
  config: AppConfig,
  skill: SkillRecord,
  target: { scope: "profile" } | { scope: "project"; slug: string },
  options: ApplyOptions,
): AppliedOp {
  if (skill.scope === "repo") throw new Error("repo skills cannot be moved");
  const slug = target.scope === "project" ? findProject(config, target.slug).slug : null;
  const destScope: SkillScope = target.scope === "project" ? "project" : "profile";
  const destId = skillId(destScope, slug, skill.name);
  if (destId === skill.id) throw new Error(`skill "${skill.id}" is already in that scope`);
  const destRoot = destScope === "project" ? projectSkillsDir(homeDir, slug ?? "") : profileSkillsDir(homeDir);
  if (existsSync(path.join(destRoot, skill.name))) throw new Error(`skill "${destId}" already exists`);

  const ledgerId = newLedgerId();
  const files = readSkillFiles(skill);
  writeSkillFiles(destRoot, skill.name, files);
  const backup = createBackup(homeDir, skill.id, skill.dir, ledgerId);
  rmSync(skill.dir, { recursive: true, force: true });
  const summary = `moved ${skill.id} -> ${destId}`;
  appendLedger(homeDir, {
    id: ledgerId,
    actor: options.actor,
    action: "move",
    skillId: destId,
    ...ledgerFields(options),
    backup,
    afterHash: hashSkillMd(files[SKILL_MD] ?? ""),
    summary,
  });
  recordUsage(homeDir, { id: destId, type: "create", by: options.actor, detail: summary });
  return { kind: "move", skillId: destId, name: skill.name, summary, ledgerId, backup };
}

/** Copy a hub skill into an arbitrary directory — the Hermes bridge (chat-ops spec §9). */
export function exportSkillToDir(
  homeDir: string,
  skill: SkillRecord,
  toDir: string,
  options: ApplyOptions & { force?: boolean },
): { dir: string; ledgerId: string; backup?: string } {
  if (skill.scope === "repo") throw new Error("repo skills cannot be exported");
  const base = path.resolve(toDir);
  // `<dir>/<name>/` is the destination; a `<dir>` whose last component already
  // IS the skill name (`…/skills/<category>/<name>`) is used as given.
  const dir = path.basename(base) === skill.name ? base : path.join(base, skill.name);
  return writeExport(homeDir, skill, dir, options);
}

/** A file whose first 8 KiB hold a NUL byte is binary: kept as bytes, everything else as UTF-8 text. */
function isBinaryFile(buffer: Buffer): boolean {
  return buffer.subarray(0, 8192).includes(0);
}

function readSkillFilesRaw(skill: SkillRecord): Record<string, string | Buffer> {
  const read = (file: string): string | Buffer => {
    const buffer = readFileSync(file);
    return isBinaryFile(buffer) ? buffer : buffer.toString("utf8");
  };
  const files: Record<string, string | Buffer> = { [SKILL_MD]: read(skill.skillMd) };
  for (const rel of skill.files) files[rel] = read(path.join(skill.dir, rel));
  return files;
}

/**
 * One export write: `<dir>` is created (default perms — the copy may be
 * committed), never overwritten without `force`. A forced overwrite snapshots
 * the previous copy into `.backups/` first and swaps the new tree in atomically
 * (temp dir + rename). Never runs git. Ledger `export`; no usage event.
 */
function writeExport(
  homeDir: string,
  skill: SkillRecord,
  dir: string,
  options: ApplyOptions & { force?: boolean },
): { dir: string; ledgerId: string; backup?: string } {
  if (existsSync(dir)) {
    if (!options.force) throw new Error(`already exists: ${dir}`);
    // --force replaces a previous copy of a skill, never an unrelated folder
    // that happens to carry the skill's name: it must hold a SKILL.md or be empty.
    if (!existsSync(path.join(dir, SKILL_MD)) && readdirSync(path.dirname(dir)).length > 0 && readdirSync(dir).length > 0) {
      throw new Error(`refusing to replace ${dir}: not a skill copy`);
    }
  }
  const ledgerId = newLedgerId();
  const files = readSkillFilesRaw(skill);
  const skillMd = files[SKILL_MD];
  const afterHash = hashSkillMd(skillMd ?? "");
  let backup: string | undefined;
  let beforeHash: string | undefined;
  if (existsSync(dir)) {
    try {
      beforeHash = hashSkillMd(readFileSync(path.join(dir, SKILL_MD)));
    } catch {
      beforeHash = undefined;
    }
    backup = createBackup(homeDir, skill.id, dir, ledgerId);
    const parent = path.dirname(dir);
    const name = path.basename(dir);
    const staging = path.join(parent, `.export-${randomBytes(4).toString("hex")}`);
    try {
      writeSkillFiles(staging, name, files, { private: false });
      const aside = `${dir}.old-${randomBytes(4).toString("hex")}`;
      renameSync(dir, aside);
      try {
        renameSync(path.join(staging, name), dir);
      } catch (err) {
        renameSync(aside, dir);
        throw err;
      }
      rmSync(aside, { recursive: true, force: true });
    } finally {
      rmSync(staging, { recursive: true, force: true });
    }
  } else {
    writeSkillFiles(path.dirname(dir), path.basename(dir), files, { private: false });
  }
  const summary = `exported ${skill.id} -> ${dir}`;
  appendLedger(homeDir, {
    id: ledgerId,
    actor: options.actor,
    action: "export",
    skillId: skill.id,
    ...ledgerFields(options),
    ...(backup !== undefined ? { backup } : {}),
    ...(beforeHash !== undefined ? { beforeHash } : {}),
    afterHash,
    summary,
  });
  return backup !== undefined ? { dir, ledgerId, backup } : { dir, ledgerId };
}

/**
 * Copy a hub skill into `<project.paths[0]>/.agents/skills/<name>/` —
 * uncommitted, never overwriting without `force`, never running git, refused
 * when the project keeps `skillsRepo === "off"`. Ledger `export`; no usage event.
 */
export function exportSkill(
  homeDir: string,
  config: AppConfig,
  skill: SkillRecord,
  projectSlug: string,
  options: ApplyOptions & { force?: boolean },
): { dir: string; ledgerId: string; backup?: string } {
  if (skill.scope === "repo") throw new Error("repo skills cannot be exported");
  const project = findProject(config, projectSlug);
  if (project.skillsRepo === "off") throw new Error(`repo skills are off for project "${projectSlug}"`);
  const repoRoot = project.paths[0];
  if (repoRoot === undefined || repoRoot.length === 0) throw new Error(`project "${projectSlug}" has no path`);
  return writeExport(homeDir, skill, path.join(path.resolve(repoRoot), ".agents", "skills", skill.name), options);
}

function targetFromSkillId(homeDir: string, value: string): { id: string; name: string; root: string } {
  const parts = value.split("/");
  if (parts[0] === "profile" && parts.length === 2 && (parts[1] ?? "").length > 0) {
    return { id: value, name: parts[1]!, root: profileSkillsDir(homeDir) };
  }
  if (parts[0] === "project" && parts.length === 3 && (parts[1] ?? "").length > 0 && (parts[2] ?? "").length > 0) {
    return { id: value, name: parts[2]!, root: projectSkillsDir(homeDir, parts[1]!) };
  }
  if (parts[0] === "repo") throw new Error("repo skills cannot be rolled back");
  throw new Error(`unknown skill id "${value}"`);
}

function targetFromRecord(homeDir: string, skill: SkillRecord): { id: string; name: string; root: string } {
  if (skill.scope === "repo") throw new Error("repo skills cannot be rolled back");
  return targetFromSkillId(homeDir, skillId(skill.scope, skill.projectSlug, skill.name));
}

/**
 * Restore a previous snapshot of a skill: the newest backup-bearing ledger
 * entry (create / patch / move / rollback / a forced import), or the one named
 * by `entry`. The current state is snapshotted first under the new rollback
 * entry, so a rollback can itself be rolled back. Ledger `rollback`, usage `patch`.
 */
export function rollbackSkill(
  homeDir: string,
  _config: AppConfig,
  skill: string | SkillRecord,
  options: { entry?: string; secrets?: string[] } = {},
): { skillId: string; backup: string; ledgerId: string } {
  const target = typeof skill === "string" ? targetFromSkillId(homeDir, skill) : targetFromRecord(homeDir, skill);
  const { entries } = readLedger(homeDir);
  const restorable = (entry: LedgerEntry): boolean =>
    entry.skillId === target.id &&
    entry.backup !== undefined &&
    (entry.action === "create" ||
      entry.action === "patch" ||
      entry.action === "move" ||
      entry.action === "rollback" ||
      entry.action === "import");
  let chosen: LedgerEntry | undefined;
  if (options.entry !== undefined && options.entry.length > 0) {
    const named = entries.find((entry) => entry.id === options.entry);
    if (named === undefined) throw new Error(`unknown ledger entry ${options.entry}`);
    if (!restorable(named)) throw new Error(`ledger entry ${options.entry} has no backup for ${target.id}`);
    chosen = named;
  } else {
    chosen = [...entries].reverse().find(restorable);
  }
  if (chosen === undefined || chosen.backup === undefined) throw new Error(`no backup to roll back to for "${target.id}"`);

  const dir = path.join(target.root, target.name);
  const ledgerId = newLedgerId();
  let beforeHash: string | undefined;
  let currentBackup: string | undefined;
  if (existsSync(dir)) {
    try {
      beforeHash = hashSkillMd(readSkillMd(dir));
    } catch {
      beforeHash = undefined;
    }
    currentBackup = createBackup(homeDir, target.id, dir, ledgerId);
  }
  restoreBackup(homeDir, chosen.backup, dir);
  const afterHash = hashSkillMd(readSkillMd(dir));
  const summary = `rolled back ${target.id} to ${chosen.backup}`;
  appendLedger(homeDir, {
    id: ledgerId,
    actor: "user",
    action: "rollback",
    skillId: target.id,
    backup: currentBackup,
    ...(beforeHash !== undefined ? { beforeHash } : {}),
    afterHash,
    summary,
  });
  recordUsage(homeDir, { id: target.id, type: "patch", by: "user", detail: `rollback ${chosen.backup}` });
  return { skillId: target.id, backup: chosen.backup, ledgerId };
}

// ---------------------------------------------------------------------------
// Proposals (propose mode)
// ---------------------------------------------------------------------------

const PROPOSAL_STATUSES = new Set<string>(["pending", "applied", "dropped"]);
const PROPOSAL_ACTORS = new Set<string>(["agent", "user", "curator"]);
const PROPOSAL_ID_RE = /^[A-Za-z0-9_-]+$/;

export function proposalsDir(homeDir: string): string {
  return path.join(homeDir, "skills", ".proposals");
}

function proposalPath(homeDir: string, id: string): string {
  if (!PROPOSAL_ID_RE.test(id)) throw new Error(`proposal not found: ${id}`);
  return path.join(proposalsDir(homeDir), `${id}.json`);
}

function writeProposalFile(homeDir: string, proposal: Proposal): void {
  const dir = proposalsDir(homeDir);
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  const tmp = path.join(dir, `.${proposal.id}.json.tmp-${randomBytes(4).toString("hex")}`);
  writeFileSync(tmp, `${JSON.stringify(proposal, null, 2)}\n`, { mode: 0o600 });
  renameSync(tmp, path.join(dir, `${proposal.id}.json`));
}

function parseProposal(value: unknown): Proposal | null {
  if (value === null || typeof value !== "object" || Array.isArray(value)) return null;
  const record = value as Record<string, unknown>;
  if (record.version !== 1 || typeof record.id !== "string" || !PROPOSAL_ID_RE.test(record.id)) return null;
  if (typeof record.ts !== "number" || !Number.isFinite(record.ts)) return null;
  if (typeof record.status !== "string" || !PROPOSAL_STATUSES.has(record.status)) return null;
  if (typeof record.actor !== "string" || !PROPOSAL_ACTORS.has(record.actor)) return null;
  if (!Array.isArray(record.lessons)) return null;
  const proposal: Proposal = {
    version: 1,
    id: record.id,
    ts: record.ts,
    status: record.status as Proposal["status"],
    actor: record.actor as SkillActor,
    lessons: record.lessons as Lesson[],
  };
  for (const field of ["taskId", "appliedAt", "droppedAt"] as const) {
    const fieldValue = record[field];
    if (fieldValue !== undefined) (proposal as unknown as Record<string, unknown>)[field] = fieldValue;
  }
  if (Array.isArray(record.appliedLedgerIds)) proposal.appliedLedgerIds = record.appliedLedgerIds.filter((v): v is string => typeof v === "string");
  return proposal;
}

let lastProposalMs = 0;

/** Store lessons for the user; returns the pending proposal (`p_<unix-ms>_<6 hex>`). */
export function saveProposal(
  homeDir: string,
  input: { lessons: readonly Lesson[]; taskId?: string; actor?: SkillActor },
): Proposal {
  const nowMs = Math.max(Date.now(), lastProposalMs + 1);
  lastProposalMs = nowMs;
  const proposal: Proposal = {
    version: 1,
    id: `p_${nowMs}_${randomBytes(3).toString("hex")}`,
    ts: Math.floor(nowMs / 1000),
    status: "pending",
    actor: input.actor ?? "agent",
    lessons: [...input.lessons],
    ...(input.taskId !== undefined ? { taskId: input.taskId } : {}),
  };
  writeProposalFile(homeDir, proposal);
  return proposal;
}

/** Every readable proposal in ts order; unreadable files are counted, never thrown. */
export function listProposals(homeDir: string): { proposals: Proposal[]; corruptFiles: number } {
  let names: string[];
  try {
    names = readdirSync(proposalsDir(homeDir));
  } catch {
    return { proposals: [], corruptFiles: 0 };
  }
  const proposals: Proposal[] = [];
  let corruptFiles = 0;
  for (const name of names) {
    if (name.startsWith(".") || !name.endsWith(".json")) continue;
    let proposal: Proposal | null = null;
    try {
      proposal = parseProposal(JSON.parse(readFileSync(path.join(proposalsDir(homeDir), name), "utf8")));
    } catch {
      proposal = null;
    }
    if (proposal === null) corruptFiles += 1;
    else proposals.push(proposal);
  }
  proposals.sort((a, b) => a.ts - b.ts || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
  return { proposals, corruptFiles };
}

function loadProposal(homeDir: string, id: string): Proposal {
  const file = proposalPath(homeDir, id);
  if (!existsSync(file)) throw new Error(`proposal not found: ${id}`);
  let proposal: Proposal | null = null;
  try {
    proposal = parseProposal(JSON.parse(readFileSync(file, "utf8")));
  } catch {
    proposal = null;
  }
  if (proposal === null) throw new Error(`proposal file is unreadable: ${id}`);
  return proposal;
}

/** Run a pending proposal through applyLessons as the user; marks it applied when at least one lesson landed. */
export function applyProposal(
  homeDir: string,
  config: AppConfig,
  id: string,
  options: { secrets?: string[] } = {},
): ApplyReport {
  const proposal = loadProposal(homeDir, id);
  if (proposal.status !== "pending") throw new Error(`proposal ${id} is already ${proposal.status}`);
  const report = applyLessons(homeDir, config, proposal.lessons, {
    actor: "user",
    ...(proposal.taskId !== undefined ? { taskId: proposal.taskId } : {}),
    proposalId: id,
    ...(options.secrets !== undefined ? { secrets: options.secrets } : {}),
  });
  // Nothing applied: the proposal stays pending so the user can fix the cause
  // (a missing project, a forbidden pattern, …) and apply it again, or drop it.
  if (report.applied.length === 0) return report;
  writeProposalFile(homeDir, {
    ...proposal,
    status: "applied",
    appliedAt: Math.floor(Date.now() / 1000),
    appliedLedgerIds: report.applied.map((entry) => entry.ledgerId),
  });
  return report;
}

/** Discard a pending proposal. */
export function dropProposal(homeDir: string, id: string): Proposal {
  const proposal = loadProposal(homeDir, id);
  if (proposal.status !== "pending") throw new Error(`proposal ${id} is already ${proposal.status}`);
  const dropped: Proposal = { ...proposal, status: "dropped", droppedAt: Math.floor(Date.now() / 1000) };
  writeProposalFile(homeDir, dropped);
  return dropped;
}
