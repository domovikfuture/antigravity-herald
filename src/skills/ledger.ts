// Append-only ledger + backups for skills (spec §10). Every create/patch/
// move/archive/… is one line-atomic JSON append into `.ledger.jsonl`; backups
// are tar.gz snapshots of the whole skill dir taken BEFORE any change, stored
// under `.backups/` and restored through a temp dir + atomic dir swap.

import { appendFileSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import * as path from "node:path";
import { createHash, randomBytes } from "node:crypto";

export type LedgerActor = "agent" | "user" | "curator";

export type LedgerAction =
  | "create"
  | "patch"
  | "move"
  | "export"
  | "import"
  | "reject"
  | "archive"
  | "restore"
  | "absorb"
  | "rollback"
  | "pin"
  | "unpin"
  /** A memory fact file rewritten by `herald memory consolidate` (skillId `memory/<kind>`, a single-file backup). */
  | "memory_consolidate"
  /** A project fact the reflector appended to a project facts file (skillId `memory/project/<slug>`, a single-file backup; the summary is the fact). */
  | "learn";

export interface LedgerEntry {
  id: string;
  ts: number;
  actor: LedgerActor;
  action: LedgerAction;
  skillId: string;
  taskId?: string;
  proposalId?: string;
  backup?: string;
  beforeHash?: string;
  afterHash?: string;
  summary: string;
}

export type LedgerEntryInput = Omit<LedgerEntry, "id" | "ts"> & { id?: string; ts?: number };

const LEDGER_ACTORS: ReadonlySet<string> = new Set<LedgerActor>(["agent", "user", "curator"]);
const LEDGER_ACTIONS: ReadonlySet<string> = new Set<LedgerAction>([
  "create",
  "patch",
  "move",
  "export",
  "import",
  "reject",
  "archive",
  "restore",
  "absorb",
  "rollback",
  "pin",
  "unpin",
  "memory_consolidate",
  "learn",
]);
const OPTIONAL_STRING_FIELDS = ["taskId", "proposalId", "backup", "beforeHash", "afterHash"] as const;

export function ledgerPath(homeDir: string): string {
  return path.join(homeDir, "skills", ".ledger.jsonl");
}

export function backupsDir(homeDir: string): string {
  return path.join(homeDir, "skills", ".backups");
}

/** `l_<unix-ms>_<6 hex>` from randomBytes. */
export function newLedgerId(nowMs: number = Date.now()): string {
  return `l_${nowMs}_${randomBytes(3).toString("hex")}`;
}

/** sha256 hex of the SKILL.md content. */
export function hashSkillMd(content: string | Buffer): string {
  return createHash("sha256").update(content).digest("hex");
}

/** `${ledgerId}-${skillId with "/" replaced by "--"}.tar.gz` */
export function backupFileName(ledgerId: string, skillId: string): string {
  return `${ledgerId}-${skillId.replaceAll("/", "--")}.tar.gz`;
}

/**
 * Append one entry atomically (single write including the trailing newline,
 * mode 0600; the skills dir is created with mode 0700). `id` and `ts` (unix
 * SECONDS) default; the summary is normalised to one line.
 */
export function appendLedger(homeDir: string, entry: LedgerEntryInput): LedgerEntry {
  const full: LedgerEntry = {
    id: entry.id ?? newLedgerId(),
    ts: entry.ts ?? Math.floor(Date.now() / 1000),
    actor: entry.actor,
    action: entry.action,
    skillId: entry.skillId,
    summary: entry.summary.replace(/\s+/g, " ").trim(),
  };
  for (const field of OPTIONAL_STRING_FIELDS) {
    const value = entry[field];
    if (value !== undefined) full[field] = value;
  }
  const file = ledgerPath(homeDir);
  mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
  appendFileSync(file, `${JSON.stringify(full)}\n`, { mode: 0o600 });
  return full;
}

/** Shape validation for one ledger line; used for corrupt-line skipping. */
function parseLedgerEntry(value: unknown): LedgerEntry | null {
  if (value === null || typeof value !== "object" || Array.isArray(value)) return null;
  const record = value as Record<string, unknown>;
  if (typeof record.id !== "string" || record.id.length === 0) return null;
  if (typeof record.ts !== "number" || !Number.isFinite(record.ts)) return null;
  if (typeof record.actor !== "string" || !LEDGER_ACTORS.has(record.actor)) return null;
  if (typeof record.action !== "string" || !LEDGER_ACTIONS.has(record.action)) return null;
  if (typeof record.skillId !== "string" || record.skillId.length === 0) return null;
  if (typeof record.summary !== "string") return null;
  const entry: LedgerEntry = {
    id: record.id,
    ts: record.ts,
    actor: record.actor as LedgerActor,
    action: record.action as LedgerAction,
    skillId: record.skillId,
    summary: record.summary,
  };
  for (const field of OPTIONAL_STRING_FIELDS) {
    const fieldValue = record[field];
    if (fieldValue === undefined) continue;
    if (typeof fieldValue !== "string") return null;
    entry[field] = fieldValue;
  }
  return entry;
}

/** Never throws: missing file -> no entries; corrupt lines are counted; ts order. */
export function readLedger(homeDir: string): { entries: LedgerEntry[]; corruptLines: number } {
  const entries: LedgerEntry[] = [];
  let corruptLines = 0;
  let raw: string;
  try {
    raw = readFileSync(ledgerPath(homeDir), "utf8");
  } catch {
    return { entries, corruptLines };
  }
  for (const line of raw.split("\n")) {
    const trimmed = line.trim();
    if (trimmed.length === 0) continue;
    try {
      const entry = parseLedgerEntry(JSON.parse(trimmed));
      if (entry === null) {
        corruptLines += 1;
        continue;
      }
      entries.push(entry);
    } catch {
      corruptLines += 1;
    }
  }
  entries.sort((a, b) => a.ts - b.ts);
  return { entries, corruptLines };
}

/** Relative file names under `.backups`, sorted; [] when the dir is missing. */
export function listBackups(homeDir: string): string[] {
  const backups = backupsDir(homeDir);
  let entries: string[];
  try {
    entries = readdirSync(backups);
  } catch {
    return [];
  }
  return entries.filter((name) => !name.startsWith(".")).sort();
}

/** Resolve a backup argument against `.backups`, refusing escapes from it. */
function resolveBackupPath(homeDir: string, backup: string): string {
  const root = path.resolve(backupsDir(homeDir));
  const relative = backup.startsWith(".backups/") ? backup.slice(".backups/".length) : backup;
  const resolved = path.resolve(root, relative);
  if (resolved !== root && !resolved.startsWith(root + path.sep)) {
    throw new Error(`backup path escapes the backups directory: ${backup}`);
  }
  return resolved;
}

/**
 * tar.gz snapshot of the WHOLE skill dir via the system `tar`, renamed
 * atomically into `.backups/<backupFileName>`. Returns the home-relative path
 * `.backups/<file>`. Throws only when tar is missing or fails.
 */
export function createBackup(homeDir: string, skillId: string, skillDir: string, ledgerId: string): string {
  const backups = backupsDir(homeDir);
  mkdirSync(backups, { recursive: true, mode: 0o700 });
  const fileName = backupFileName(ledgerId, skillId);
  const finalPath = path.join(backups, fileName);
  const tmpPath = path.join(backups, `.${fileName}.tmp-${randomBytes(4).toString("hex")}`);
  const result = Bun.spawnSync(["tar", "-czf", tmpPath, "-C", skillDir, "."], { stdout: "pipe", stderr: "pipe" });
  if (result.exitCode !== 0) {
    try {
      rmSync(tmpPath, { force: true });
    } catch {
      // best effort cleanup
    }
    const reason = result.stderr.toString().trim() || `tar exited with ${result.exitCode}`;
    throw new Error(`creating backup of ${skillDir} failed: ${reason}`);
  }
  renameSync(tmpPath, finalPath);
  return `.backups/${fileName}`;
}

/**
 * Extract `backup` into a temp dir next to `targetDir` (same filesystem, so
 * the swap is a rename) with `tar -xzf`, then atomically swap it into place:
 * rename the old dir aside, rename the extracted dir in, remove the old one.
 * The archive root IS the skill dir (entries start with `./`).
 */
export function restoreBackup(homeDir: string, backup: string, targetDir: string): void {
  const archive = resolveBackupPath(homeDir, backup);
  if (!existsSync(archive)) {
    throw new Error(`backup not found: ${backup}`);
  }
  const staging = mkdtempSync(path.join(path.dirname(path.resolve(targetDir)), ".restore-"));
  try {
    const extract = Bun.spawnSync(["tar", "-xzf", archive, "-C", staging], { stdout: "pipe", stderr: "pipe" });
    if (extract.exitCode !== 0) {
      const reason = extract.stderr.toString().trim() || `tar exited with ${extract.exitCode}`;
      throw new Error(`restoring backup ${backup} failed: ${reason}`);
    }
    const target = path.resolve(targetDir);
    if (existsSync(target)) {
      const aside = `${target}.old-${randomBytes(4).toString("hex")}`;
      renameSync(target, aside);
      try {
        renameSync(staging, target);
      } catch (err) {
        renameSync(aside, target);
        throw err;
      }
      rmSync(aside, { recursive: true, force: true });
    } else {
      renameSync(staging, target);
    }
  } finally {
    rmSync(staging, { recursive: true, force: true });
  }
}

// ---------------------------------------------------------------------------
// Single-file backups (memory facts spec §3.3)
// ---------------------------------------------------------------------------

/**
 * A snapshot of ONE file (a memory fact file before `memory consolidate` or
 * before its rollback rewrites it). A JSON record, not a tarball: the record
 * carries the path the `content` restores to, so `skill rollback memory/<kind>`
 * needs nothing but the ledger entry's `backup` field.
 */
export interface FileBackupRecord {
  version: 1;
  /** `memory_consolidate` for the snapshot taken before a consolidation, `learn` for the one taken before the reflector appends a project fact, `import` for the one taken before `memory import --from-hermes` appends entries, `rollback` for the one taken before a rollback. */
  kind: string;
  skillId: string;
  /** Absolute path `content` restores to. */
  target: string;
  /** Display name of the file at snapshot time (`user.md`, `projects/<slug>/memory.md`). */
  label: string;
  /** The file's exact text before the change. */
  content: string;
}

const FILE_BACKUP_STRING_FIELDS = ["kind", "skillId", "target", "label", "content"] as const;

/** `${ledgerId}-${skillId with "/" replaced by "--"}.json` (the tar.gz naming with the .json suffix). */
export function fileBackupName(ledgerId: string, skillId: string): string {
  return `${ledgerId}-${skillId.replaceAll("/", "--")}.json`;
}

/**
 * Writes `record` as JSON (mode 0600) to `.backups/<fileBackupName>` through a
 * temp file + rename, so a reader never sees a half-written record. Returns the
 * home-relative path `.backups/<file>` (the ledger's `backup` value).
 */
export function writeFileBackup(homeDir: string, skillId: string, ledgerId: string, record: FileBackupRecord): string {
  const backups = backupsDir(homeDir);
  mkdirSync(backups, { recursive: true, mode: 0o700 });
  const fileName = fileBackupName(ledgerId, skillId);
  const tmpPath = path.join(backups, `.${fileName}.tmp-${randomBytes(4).toString("hex")}`);
  try {
    writeFileSync(tmpPath, `${JSON.stringify(record)}\n`, { mode: 0o600 });
    renameSync(tmpPath, path.join(backups, fileName));
  } catch (err) {
    try {
      rmSync(tmpPath, { force: true });
    } catch {
      // best effort cleanup
    }
    throw err;
  }
  return `.backups/${fileName}`;
}

/**
 * The record of a single-file backup. `backup` takes the same forms as
 * restoreBackup (`.backups/<file>` or the bare name); refuses paths that escape
 * `.backups`. Throws when the file is missing or is not a version-1 record.
 */
export function readFileBackup(homeDir: string, backup: string): FileBackupRecord {
  const file = resolveBackupPath(homeDir, backup);
  if (!existsSync(file)) {
    throw new Error(`backup not found: ${backup}`);
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(readFileSync(file, "utf8"));
  } catch {
    throw new Error(`backup ${backup} is not a file backup`);
  }
  if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed)) {
    throw new Error(`backup ${backup} is not a file backup`);
  }
  const record = parsed as Record<string, unknown>;
  if (record.version !== 1) throw new Error(`backup ${backup} is not a file backup`);
  const out = { version: 1 } as Record<string, unknown>;
  for (const field of FILE_BACKUP_STRING_FIELDS) {
    if (typeof record[field] !== "string") throw new Error(`backup ${backup} is not a file backup`);
    out[field] = record[field];
  }
  return out as unknown as FileBackupRecord;
}

/** Deletes a single-file backup; a backup that is already gone is fine. */
export function removeFileBackup(homeDir: string, backup: string): void {
  rmSync(resolveBackupPath(homeDir, backup), { force: true });
}
