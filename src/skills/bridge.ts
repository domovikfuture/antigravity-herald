// Hermes skill bridge (chat-ops spec §9): scan a Hermes skills directory and
// copy each importable skill into a hub tier through the skill pipeline —
// redact → forbidden patterns → the loader's validation → snapshot → atomic
// write → ledger + telemetry — reusing the primitives of apply.ts, ledger.ts
// and usage.ts. The frontmatter is copied as is (extra keys such as `version:`
// survive); only secrets are redacted — and, with --shorten-description, a
// description over the loader's 200-character limit is rewritten to its leading
// sentences before validation instead of the skill being skipped. The
// hub-written rules (`Use when ` prefix, two frontmatter keys,
// skills.maxSkillBytes) do not apply: an imported skill follows the loader's
// rules, exactly like a hand-written folder.

import {
  existsSync,
  lstatSync,
  readFileSync,
  readdirSync,
  realpathSync,
  renameSync,
  rmSync,
  statSync,
  type Dirent,
  type Stats,
} from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { randomBytes } from "node:crypto";
import type { AppConfig } from "../config";
import { findForbiddenPattern, loadSkillSecrets, redactLessonText, writeSkillFiles } from "./apply";
import { parseFrontmatter, replaceFrontmatterDescription } from "./frontmatter";
import { appendLedger, createBackup, hashSkillMd, newLedgerId } from "./ledger";
import { shortenDescription } from "./shorten-description";
import {
  DESCRIPTION_MAX_CHARS,
  DESCRIPTION_MIN_CHARS,
  SKILL_MD,
  SKILL_NAME_RE,
  profileSkillsDir,
  projectSkillsDir,
  skillId,
  type SkillProblemCode,
} from "./store";
import { recordUsage } from "./usage";

export type ImportStatus = "imported" | "skipped";
export type ImportSkipReason = "exists" | "invalid" | "no SKILL.md";

/** Every code an `invalid:` line can carry: the loader's problems that can occur for a copy, a forbidden-pattern hit, an unreadable supporting file. */
export type ImportInvalidCode = Exclude<SkillProblemCode, "name_mismatch" | "symlink_escape"> | "forbidden_pattern" | "unreadable_file" | "not_utf8";

/** A frontmatter description that `--shorten-description` rewrote: the text that was written and its length. */
export interface ShortenedDescription {
  text: string;
  chars: number;
}

export interface ImportLine {
  /** Target skill name = frontmatter `name`, else the source directory name. For a `no SKILL.md` line: the directory path relative to `from`. */
  name: string;
  /** Source directory relative to `from`, POSIX separators; when `from` IS the skill dir: `path.basename(from)`. */
  source: string;
  status: ImportStatus;
  /** Present iff status === "skipped". */
  reason?: ImportSkipReason;
  /** Present iff reason === "invalid". */
  code?: ImportInvalidCode;
  /** Present iff reason is "invalid" or "exists": one human sentence. */
  message?: string;
  /** Present iff status === "imported": number of files written (SKILL.md + supporting files). */
  files?: number;
  /** Present and true iff redaction changed at least one copied text file. */
  redacted?: boolean;
  /** Symlinks inside the skill dir that were not copied (present only when > 0). */
  symlinksSkipped?: number;
  /** Present iff status === "imported" AND the target existed before (so --force replaced it). */
  replaced?: boolean;
  /** Target id; present whenever the name is valid. */
  skillId?: string;
  /** Present iff status === "imported" and NOT a dry run. */
  ledgerId?: string;
  /** Present iff replaced and NOT a dry run: `.backups/<file>`. */
  backup?: string;
  /** Present iff status === "imported" and --shorten-description rewrote the description (a dry-run line prints the text). */
  shortenedDescription?: ShortenedDescription;
}

export interface ImportOptions {
  /** Path of one skill dir or a skills root. */
  from: string;
  /** Consent flag only (the CLI requires it for the default path); it does not change the scan. */
  all?: boolean;
  force?: boolean;
  dryRun?: boolean;
  /** Default "profile". */
  scope?: "profile" | "project";
  projectSlug?: string | null;
  /** Secret values to redact; default `loadSkillSecrets(homeDir)`. */
  secrets?: string[];
  /**
   * Replace a frontmatter description longer than DESCRIPTION_MAX_CHARS with its
   * leading sentences (a longer first sentence is cut at a space + `…`) BEFORE
   * validation, instead of skipping the skill as `bad_description`. Default false.
   * The length is the loader's (`description.trim().length`), so a description
   * that is over the limit only because of a block scalar's line breaks or of
   * double spaces is collapsed to one line and reported as shortened too.
   */
  shortenDescription?: boolean;
}

export interface ImportResult {
  /** One per skill directory found, sorted by `source`. */
  lines: ImportLine[];
  /** Lines with status "imported" (a dry run counts its would-imports here). */
  imported: number;
  /** Lines with status "skipped". */
  skipped: number;
}

/** The supporting directories of a skill that are copied; everything else in the skill dir stays behind. */
const SUPPORTING_DIRS = ["references", "scripts", "templates", "assets"] as const;

/** `<HOME>/.hermes/skills` from the given env (fallback `os.homedir()`). */
export function defaultHermesSkillsDir(env: NodeJS.ProcessEnv = process.env): string {
  const home = env.HOME ?? "";
  return path.join(home.length > 0 ? home : os.homedir(), ".hermes", "skills");
}

// ---------------------------------------------------------------------------
// Scan
// ---------------------------------------------------------------------------

/** One directory holding a `SKILL.md`: `dir` is the real path, `source` the path relative to `from`. */
export interface HermesCandidate {
  dir: string;
  source: string;
}

export interface HermesScan {
  /** Import candidates in `source` order. */
  candidates: HermesCandidate[];
  /** Directories that look like skills but hold no `SKILL.md` (relative paths, sorted). */
  missing: string[];
}

function statOrNull(target: string): Stats | null {
  try {
    return statSync(target);
  } catch {
    return null;
  }
}

function lstatOrNull(target: string): Stats | null {
  try {
    return lstatSync(target);
  } catch {
    return null;
  }
}

function realpathOrNull(target: string): string | null {
  try {
    return realpathSync(target);
  } catch {
    return null;
  }
}

/** `true` when `<dir>/SKILL.md` is a file; a symlink is followed (the copy is materialised as a regular file). */
function hasSkillMd(dir: string): boolean {
  return statOrNull(path.join(dir, SKILL_MD))?.isFile() ?? false;
}

/** Entry names of `dir` except dot-entries and `node_modules`, sorted; never throws. */
function childNames(dir: string): string[] {
  let entries: Dirent[];
  try {
    entries = readdirSync(dir, { withFileTypes: true });
  } catch {
    return [];
  }
  return entries
    .filter((entry) => !entry.name.startsWith(".") && entry.name !== "node_modules")
    .map((entry) => entry.name)
    .sort();
}

/** Child directory names of `dir` (a symlink to a directory included), sorted. */
function childDirs(dir: string): string[] {
  return childNames(dir).filter((name) => statOrNull(path.join(dir, name))?.isDirectory() ?? false);
}

/**
 * `<from>/SKILL.md` → one candidate. Otherwise a skills root: every depth-1
 * directory with `SKILL.md` (flat layout) and, inside the others (categories),
 * every depth-2 directory with `SKILL.md`. A depth-2 directory without
 * `SKILL.md` and a depth-1 directory that is neither a skill nor a category
 * are reported as missing. Depth never exceeds 2.
 */
export function scanHermesSkills(from: string): HermesScan {
  const root = path.resolve(from);
  if (hasSkillMd(root)) {
    return { candidates: [{ dir: realpathOrNull(root) ?? root, source: path.basename(root) }], missing: [] };
  }
  const candidates: HermesCandidate[] = [];
  const missing: string[] = [];
  for (const first of childDirs(root)) {
    const firstAbs = path.join(root, first);
    if (hasSkillMd(firstAbs)) {
      candidates.push({ dir: realpathOrNull(firstAbs) ?? firstAbs, source: first });
      continue;
    }
    const before = candidates.length;
    for (const second of childDirs(firstAbs)) {
      const secondAbs = path.join(firstAbs, second);
      const source = `${first}/${second}`;
      if (hasSkillMd(secondAbs)) candidates.push({ dir: realpathOrNull(secondAbs) ?? secondAbs, source });
      else missing.push(source);
    }
    if (candidates.length === before) missing.push(first);
  }
  missing.sort();
  return { candidates, missing };
}

// ---------------------------------------------------------------------------
// Validation (steps 1–3 of the pipeline) and file collection
// ---------------------------------------------------------------------------

type SkillFiles = Record<string, string | Buffer>;

interface Prepared {
  name: string;
  /** The redacted SKILL.md text (the shortened one when --shorten-description rewrote the description). */
  skillMd: string;
  files: SkillFiles;
  symlinksSkipped: number;
  redacted: boolean;
  /** Present iff --shorten-description rewrote an over-long description: the text that replaced it. */
  shortenedDescription?: ShortenedDescription;
}

type PrepareOutcome = { ok: true; value: Prepared } | { ok: false; name: string; code: ImportInvalidCode; message: string; noSkillMd?: boolean };

/** A file whose first 8 KiB hold a NUL byte is binary: copied as bytes, never redacted or pattern-checked. */
function isBinaryFile(buffer: Buffer): boolean {
  return buffer.subarray(0, 8192).includes(0);
}

interface Walk {
  files: SkillFiles;
  bytes: number;
  symlinksSkipped: number;
  redacted: boolean;
  forbidden?: { pattern: string; file: string };
  /** First supporting file that could not be read (relative path). */
  unreadable?: string;
}

/** Round-trips through UTF-8 without loss: anything else is kept as raw bytes. */
function isUtf8Text(buffer: Buffer): boolean {
  return Buffer.from(buffer.toString("utf8"), "utf8").equals(buffer);
}

function readText(abs: string, rel: string, secrets: readonly string[], config: AppConfig, walk: Walk): void {
  let raw: Buffer;
  try {
    raw = readFileSync(abs);
  } catch {
    walk.unreadable ??= rel;
    return;
  }
  // Binary or non-UTF-8 content is copied byte for byte — never decoded lossily.
  if (isBinaryFile(raw) || !isUtf8Text(raw)) {
    walk.files[rel] = raw;
    return;
  }
  const original = raw.toString("utf8");
  const text = redactLessonText(original, secrets);
  if (text !== original) walk.redacted = true;
  const forbidden = findForbiddenPattern(text, config.skills.forbiddenPatterns);
  if (forbidden !== null && walk.forbidden === undefined) walk.forbidden = { pattern: forbidden.source, file: rel };
  walk.files[rel] = text;
}

/**
 * Collect `references/`, `scripts/`, `templates/`, `assets/` recursively:
 * dot-entries and `node_modules` are skipped, a symlinked file is copied as
 * a regular file, a symlinked directory is counted and never followed, and
 * the byte total stops the walk as soon as it exceeds `maxBytes` (big files
 * are never read).
 */
function walkSupporting(dir: string, skillMdBytes: number, maxBytes: number, secrets: readonly string[], config: AppConfig): Walk {
  const walk: Walk = { files: {}, bytes: skillMdBytes, symlinksSkipped: 0, redacted: false };
  const visit = (abs: string, rel: string): void => {
    if (walk.bytes > maxBytes) return;
    const lstat = lstatOrNull(abs);
    if (lstat === null) return;
    // A symlink is never kept as a symlink: a symlinked FILE is materialised
    // as a regular copy of its target, a symlinked directory (or a dangling
    // link) is skipped and counted — the hub copy never points outside its tier.
    const stat = lstat.isSymbolicLink() ? statOrNull(abs) : lstat;
    if (stat !== null && stat.isFile()) {
      walk.bytes += stat.size;
      if (walk.bytes > maxBytes) return;
      readText(abs, rel, secrets, config, walk);
      return;
    }
    if (lstat.isSymbolicLink()) {
      walk.symlinksSkipped += 1;
      return;
    }
    if (lstat.isDirectory()) {
      for (const name of childNames(abs)) visit(path.join(abs, name), `${rel}/${name}`);
    }
  };
  for (const sub of SUPPORTING_DIRS) {
    const abs = path.join(dir, sub);
    const lstat = lstatOrNull(abs);
    if (lstat === null) continue;
    if (lstat.isSymbolicLink()) {
      walk.symlinksSkipped += 1;
      continue;
    }
    if (!lstat.isDirectory()) continue;
    visit(abs, sub);
    if (walk.bytes > maxBytes) break;
  }
  return walk;
}

function prepare(candidate: HermesCandidate, config: AppConfig, secrets: readonly string[], shorten: boolean): PrepareOutcome {
  const dirName = path.posix.basename(candidate.source);
  const skillMdPath = path.join(candidate.dir, SKILL_MD);
  const unreadable: PrepareOutcome = { ok: false, name: dirName, noSkillMd: true, code: "missing_frontmatter", message: "" };
  // A symlinked SKILL.md is read through its target and copied as a regular file.
  if (!(statOrNull(skillMdPath)?.isFile() ?? false)) return unreadable;
  let rawBuffer: Buffer;
  try {
    rawBuffer = readFileSync(skillMdPath);
  } catch {
    return unreadable;
  }
  if (!isUtf8Text(rawBuffer)) {
    return { ok: false, name: dirName, code: "not_utf8", message: `"${dirName}": SKILL.md is not UTF-8 text` };
  }
  const raw = rawBuffer.toString("utf8");
  const rawParsed = parseFrontmatter(raw);
  if (!rawParsed.ok) return { ok: false, name: dirName, code: "missing_frontmatter", message: `"${dirName}" has no complete --- frontmatter fence` };
  // --shorten-description: an over-long description is rewritten in the text
  // BEFORE validation, so the loader's rules below decide on what would be
  // written. When the key cannot be rewritten the text stays as it was and
  // the ordinary bad_description rejection follows.
  let source = raw;
  let parsed = rawParsed;
  let shortenedDescription: ShortenedDescription | undefined;
  if (shorten && rawParsed.description !== null && rawParsed.description.trim().length > DESCRIPTION_MAX_CHARS) {
    const text = shortenDescription(rawParsed.description);
    const rewritten = replaceFrontmatterDescription(raw, text);
    const reparsed = rewritten === null ? null : parseFrontmatter(rewritten);
    if (rewritten !== null && reparsed !== null && reparsed.ok) {
      source = rewritten;
      parsed = reparsed;
      shortenedDescription = { text, chars: text.length };
    }
  }
  let name = redactLessonText(parsed.name ?? "", secrets).trim();
  if (name.length === 0) {
    return { ok: false, name: dirName, code: "missing_name", message: `"${dirName}" has no top-level name in its frontmatter` };
  }
  if (!SKILL_NAME_RE.test(name)) return { ok: false, name, code: "bad_name", message: `"${name}" does not match the skill name pattern` };
  const descriptionLength = parsed.description?.trim().length ?? 0;
  if (descriptionLength < DESCRIPTION_MIN_CHARS || descriptionLength > DESCRIPTION_MAX_CHARS) {
    return { ok: false, name, code: "bad_description", message: `"${name}" needs a description of ${DESCRIPTION_MIN_CHARS}-${DESCRIPTION_MAX_CHARS} characters` };
  }
  if (parsed.body.trim().length === 0) return { ok: false, name, code: "empty_body", message: `"${name}" has no instructions after the frontmatter` };

  const maxDirBytes = config.skills.maxDirBytes;
  const walk = walkSupporting(candidate.dir, Buffer.byteLength(source, "utf8"), maxDirBytes, secrets, config);
  if (walk.bytes > maxDirBytes) {
    return { ok: false, name, code: "too_large", message: `"${name}" is ${walk.bytes} bytes, above the ${maxDirBytes} byte limit` };
  }
  if (walk.unreadable !== undefined) {
    return { ok: false, name, code: "unreadable_file", message: `"${name}": ${walk.unreadable} cannot be read` };
  }
  const skillMd = redactLessonText(source, secrets);
  // The loader validates the WRITTEN bytes: re-parse the redacted text so a
  // redaction that touched the fence, the name or the description is caught here.
  const reparsed = parseFrontmatter(skillMd);
  if (!reparsed.ok) return { ok: false, name, code: "missing_frontmatter", message: `"${name}": redaction broke the frontmatter fence` };
  if (reparsed.name?.trim() !== name) return { ok: false, name, code: "bad_name", message: `"${name}" does not survive redaction` };
  const redactedDescription = reparsed.description?.trim().length ?? 0;
  if (redactedDescription < DESCRIPTION_MIN_CHARS || redactedDescription > DESCRIPTION_MAX_CHARS) {
    return { ok: false, name, code: "bad_description", message: `"${name}" needs a description of ${DESCRIPTION_MIN_CHARS}-${DESCRIPTION_MAX_CHARS} characters` };
  }
  if (reparsed.body.trim().length === 0) return { ok: false, name, code: "empty_body", message: `"${name}" has no instructions after the frontmatter` };
  const redacted = walk.redacted || skillMd !== source;
  const skillForbidden = findForbiddenPattern(skillMd, config.skills.forbiddenPatterns);
  const forbidden = skillForbidden !== null ? { pattern: skillForbidden.source, file: SKILL_MD } : walk.forbidden;
  if (forbidden !== undefined) {
    return { ok: false, name, code: "forbidden_pattern", message: `forbidden pattern /${forbidden.pattern}/ matches ${forbidden.file}` };
  }
  const files: SkillFiles = { [SKILL_MD]: skillMd };
  for (const rel of Object.keys(walk.files).sort()) files[rel] = walk.files[rel]!;
  // The cap applies to what is WRITTEN: redaction can grow a text (every hit
  // becomes a 10-byte marker), so the final bytes are totalled here.
  let total = 0;
  for (const content of Object.values(files)) total += typeof content === "string" ? Buffer.byteLength(content, "utf8") : content.length;
  if (total > maxDirBytes) {
    return { ok: false, name, code: "too_large", message: `"${name}" is ${total} bytes, above the ${maxDirBytes} byte limit` };
  }
  return { ok: true, value: { name, skillMd, files, symlinksSkipped: walk.symlinksSkipped, redacted, ...(shortenedDescription !== undefined ? { shortenedDescription } : {}) } };
}

// ---------------------------------------------------------------------------
// importSkills
// ---------------------------------------------------------------------------

function bySource(a: { source: string }, b: { source: string }): number {
  return a.source < b.source ? -1 : a.source > b.source ? 1 : 0;
}

/**
 * Scan `options.from` and copy every importable skill into the chosen tier.
 * Never throws for a per-skill problem (each is one `skipped` line); throws
 * only for caller errors — an unknown project, a `from` that is not a
 * directory — and for an I/O failure while writing.
 */
export function importSkills(homeDir: string, config: AppConfig, options: ImportOptions): ImportResult {
  const scope = options.scope ?? "profile";
  const slug = scope === "project" ? (options.projectSlug ?? "") : null;
  if (scope === "project" && !config.projects.some((project) => project.slug === slug)) {
    throw new Error(`unknown project "${slug}"`);
  }
  const from = path.resolve(options.from);
  if (!(statOrNull(from)?.isDirectory() ?? false)) throw new Error(`not a directory: ${from}`);

  const secrets = options.secrets ?? loadSkillSecrets(homeDir);
  const tierRoot = scope === "project" ? projectSkillsDir(homeDir, slug ?? "") : profileSkillsDir(homeDir);
  const dryRun = options.dryRun === true;
  const scan = scanHermesSkills(from);

  // Every candidate is prepared first (read-only: validation, redaction, file
  // collection), so ambiguity is resolved among the VALID copies only — the
  // loader never lets a broken twin shadow a skill. Byte-identical SKILL.md
  // copies collapse into the first (by source), differing ones are all skipped.
  const entries: Array<{ candidate: HermesCandidate; outcome: PrepareOutcome }> = scan.candidates
    .map((candidate) => ({ candidate, outcome: prepare(candidate, config, secrets, options.shortenDescription === true) }))
    .sort((a, b) => bySource(a.candidate, b.candidate));
  const groups = new Map<string, HermesCandidate[]>();
  for (const entry of entries) {
    if (!entry.outcome.ok) continue;
    const group = groups.get(entry.outcome.value.name) ?? [];
    group.push(entry.candidate);
    groups.set(entry.outcome.value.name, group);
  }
  const ambiguousNames = new Set<string>();
  const collapsed = new Set<HermesCandidate>();
  for (const [name, group] of groups) {
    if (group.length < 2) continue;
    const first = readTextOrEmpty(path.join(group[0]!.dir, SKILL_MD));
    if (group.every((candidate) => readTextOrEmpty(path.join(candidate.dir, SKILL_MD)) === first)) {
      for (const duplicate of group.slice(1)) collapsed.add(duplicate);
    } else {
      ambiguousNames.add(name);
    }
  }

  const lines: ImportLine[] = [];
  for (const source of scan.missing) {
    lines.push({ name: source, source, status: "skipped", reason: "no SKILL.md" });
  }
  for (const { candidate, outcome } of entries) {
    if (collapsed.has(candidate)) continue;
    if (!outcome.ok && outcome.noSkillMd) {
      lines.push({ name: candidate.source, source: candidate.source, status: "skipped", reason: "no SKILL.md" });
      continue;
    }
    const base = { source: candidate.source };
    if (!outcome.ok) {
      if (!dryRun) {
        const id = SKILL_NAME_RE.test(outcome.name) ? skillId(scope, slug, outcome.name) : outcome.name;
        appendLedger(homeDir, {
          actor: "user",
          action: "reject",
          skillId: id,
          summary: redactLessonText(`import skipped (${outcome.code}): ${outcome.message} from ${candidate.source}`, secrets),
        });
      }
      lines.push({
        ...base,
        name: outcome.name,
        status: "skipped",
        reason: "invalid",
        code: outcome.code,
        message: outcome.message,
        ...(SKILL_NAME_RE.test(outcome.name) ? { skillId: skillId(scope, slug, outcome.name) } : {}),
      });
      continue;
    }
    const prepared = outcome.value;
    const name = prepared.name;
    const id = skillId(scope, slug, name);
    if (ambiguousNames.has(name)) {
      const others = (groups.get(name) ?? []).filter((other) => other !== candidate).map((other) => other.source);
      const message = `skill name "${name}" exists with different content in: ${others.join(", ")}`;
      if (!dryRun) {
        appendLedger(homeDir, { actor: "user", action: "reject", skillId: id, summary: redactLessonText(`import skipped (ambiguous): ${message}`, secrets) });
      }
      lines.push({ ...base, name, status: "skipped", reason: "invalid", code: "ambiguous", message, skillId: id });
      continue;
    }
    const target = path.join(tierRoot, name);
    const replaced = existsSync(target);
    if (replaced && !options.force) {
      lines.push({ ...base, name, status: "skipped", reason: "exists", message: `skill "${id}" already exists (use --force to replace it)`, skillId: id });
      continue;
    }
    if (dryRun) {
      lines.push({
        ...base,
        name,
        status: "imported",
        files: Object.keys(prepared.files).length,
        ...(prepared.redacted ? { redacted: true } : {}),
        ...(prepared.symlinksSkipped > 0 ? { symlinksSkipped: prepared.symlinksSkipped } : {}),
        ...(replaced ? { replaced: true } : {}),
        ...(prepared.shortenedDescription !== undefined ? { shortenedDescription: prepared.shortenedDescription } : {}),
        skillId: id,
      });
      continue;
    }
    const ledgerId = newLedgerId();
    let backup: string | undefined;
    let beforeHash: string | undefined;
    if (replaced) {
      try {
        beforeHash = hashSkillMd(readFileSync(path.join(target, SKILL_MD)));
      } catch {
        beforeHash = undefined;
      }
      backup = createBackup(homeDir, id, target, ledgerId);
      const staging = path.join(tierRoot, `.import-${randomBytes(4).toString("hex")}`);
      try {
        writeSkillFiles(staging, name, prepared.files);
        const aside = `${target}.old-${randomBytes(4).toString("hex")}`;
        renameSync(target, aside);
        try {
          renameSync(path.join(staging, name), target);
        } catch (err) {
          renameSync(aside, target);
          throw err;
        }
        rmSync(aside, { recursive: true, force: true });
      } finally {
        rmSync(staging, { recursive: true, force: true });
      }
    } else {
      writeSkillFiles(tierRoot, name, prepared.files);
    }
    const shortened = prepared.shortenedDescription;
    const summary = redactLessonText(
      `imported ${id} from ${candidate.source}${replaced ? " (replaced existing)" : ""}${shortened !== undefined ? ` (description shortened to ${shortened.chars} chars)` : ""}`,
      secrets,
    );
    appendLedger(homeDir, {
      id: ledgerId,
      actor: "user",
      action: "import",
      skillId: id,
      ...(backup !== undefined ? { backup } : {}),
      ...(beforeHash !== undefined ? { beforeHash } : {}),
      afterHash: hashSkillMd(prepared.skillMd),
      summary,
    });
    recordUsage(homeDir, { id, type: replaced ? "patch" : "create", by: "user", detail: summary });
    lines.push({
      ...base,
      name,
      status: "imported",
      files: Object.keys(prepared.files).length,
      ...(prepared.redacted ? { redacted: true } : {}),
      ...(prepared.symlinksSkipped > 0 ? { symlinksSkipped: prepared.symlinksSkipped } : {}),
      ...(replaced ? { replaced: true, backup } : {}),
      ...(shortened !== undefined ? { shortenedDescription: shortened } : {}),
      skillId: id,
      ledgerId,
    });
  }

  lines.sort(bySource);
  return {
    lines,
    imported: lines.filter((line) => line.status === "imported").length,
    skipped: lines.filter((line) => line.status === "skipped").length,
  };
}

function readTextOrEmpty(file: string): string {
  try {
    return readFileSync(file, "utf8");
  } catch {
    return "";
  }
}

/** The one report line (no trailing newline); `dryRun` switches the status word to `would import`. */
export function formatImportLine(line: ImportLine, dryRun: boolean): string {
  if (line.status === "skipped") {
    if (line.reason === "exists") return `skipped ${line.name} (exists)`;
    if (line.reason === "invalid") return `skipped ${line.name} (invalid: ${line.code} — ${line.message ?? ""})`;
    return `skipped ${line.name} (no SKILL.md)`;
  }
  const details = [`from ${line.source}`, `${line.files ?? 0} files`];
  if (line.shortenedDescription !== undefined) {
    const { text, chars } = line.shortenedDescription;
    // A dry run shows the text so it can be reviewed before anything is written; a real line states the length.
    details.push(dryRun ? `description shortened to ${chars} chars: "${text}"` : `description shortened to ${chars} chars`);
  }
  if (line.redacted === true) details.push("redacted");
  const symlinks = line.symlinksSkipped ?? 0;
  if (symlinks > 0) details.push(`${symlinks} symlink${symlinks === 1 ? "" : "s"} skipped`);
  if (line.replaced === true) details.push("replaced existing");
  if (line.backup !== undefined) details.push(`backup ${line.backup}`);
  if (line.ledgerId !== undefined) details.push(`ledger ${line.ledgerId}`);
  return `${dryRun ? "would import" : "imported"} ${line.name} (${details.join("; ")})`;
}
