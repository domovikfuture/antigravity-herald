// Portable, secret-free backup & restore for a Herald profile home directory.
//
// Exports config.json (with inline Slack/Discord webhook URLs stripped and any
// .env secret values scrubbed), persona/memory Markdown files, per-project
// facts files, and text files inside skills/, workflows/, and hooks/.
//
// Strictly excludes .env*, daemon.token, hub.db*, logs/, media/, uploads/,
// .worktrees/, binaries, files > 1 MB, and all symlinks.

import { createHash } from "node:crypto";
import {
  existsSync,
  lstatSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  writeFileSync,
} from "node:fs";
import * as path from "node:path";
import { loadConfig, loadSecrets } from "./config";
import { redactSecretsDeep, secretValuesOf } from "./redact";
import { CLI_VERSION } from "./version";

export const BACKUP_FORMAT_VERSION = 1;
const MAX_BACKUP_FILE_BYTES = 1024 * 1024; // 1 MiB per file

const PORTABLE_TEXT_EXTENSIONS = new Set([
  ".md",
  ".txt",
  ".json",
  ".yaml",
  ".yml",
  ".toml",
  ".sh",
  ".ts",
  ".js",
]);

const PORTABLE_DIRS = ["skills", "workflows", "hooks"] as const;
const SKIP_DIR_NAMES = new Set(["node_modules", ".git"]);
const TOP_LEVEL_MD_FILES = ["soul.md", "user.md", "memory.md"] as const;

export interface HeraldBackupFileEntry {
  content: string;
  sha256: string;
}

export interface HeraldBackupBundle {
  formatVersion: 1;
  heraldVersion: string;
  createdAt: string;
  profile: string;
  redactedFields: string[];
  files: Record<string, HeraldBackupFileEntry>;
}

export type RestoreBackupResult =
  | {
      ok: true;
      dryRun: true;
      wouldCreate: string[];
      wouldOverwrite: string[];
    }
  | {
      ok: true;
      dryRun: false;
      created: string[];
      overwritten: string[];
    }
  | {
      ok: false;
      error: string;
      conflicts?: string[];
    };

function sha256Hex(content: string): string {
  return createHash("sha256").update(content, "utf8").digest("hex");
}

function isPlainObject(v: unknown): v is Record<string, unknown> {
  return v !== null && typeof v === "object" && !Array.isArray(v);
}

function isForbiddenRelPath(relPath: string): boolean {
  const parts = relPath.split("/");
  const base = parts[parts.length - 1] ?? "";
  if (base === ".env" || base.startsWith(".env.")) return true;
  if (base === "daemon.token") return true;
  if (base === "hub.db" || base.startsWith("hub.db-")) return true;
  if (parts.some((p) => p === "logs" || p === "media" || p === "uploads" || p === ".worktrees")) {
    return true;
  }
  return false;
}

function isValidBackupRelPath(relPath: string): boolean {
  if (!relPath || relPath.length > 512) return false;
  if (relPath.includes("\\") || relPath.includes("\0")) return false;
  if (relPath.startsWith("/") || path.isAbsolute(relPath)) return false;
  const parts = relPath.split("/");
  if (parts.some((p) => p === "" || p === "." || p === "..")) return false;
  if (isForbiddenRelPath(relPath)) return false;
  return true;
}

function collectTextFiles(
  rootDir: string,
  baseRel: string,
  out: Array<{ rel: string; abs: string }>,
): void {
  if (!existsSync(rootDir)) return;
  let st;
  try {
    st = lstatSync(rootDir);
  } catch {
    return;
  }
  if (st.isSymbolicLink() || !st.isDirectory()) return;

  let entries;
  try {
    entries = readdirSync(rootDir, { withFileTypes: true }).sort((a, b) =>
      a.name.localeCompare(b.name),
    );
  } catch {
    return;
  }

  for (const entry of entries) {
    if (SKIP_DIR_NAMES.has(entry.name)) continue;
    const abs = path.join(rootDir, entry.name);
    const rel = `${baseRel}/${entry.name}`;
    let entryStat;
    try {
      entryStat = lstatSync(abs);
    } catch {
      continue;
    }
    if (entryStat.isSymbolicLink()) continue;
    if (entryStat.isDirectory()) {
      collectTextFiles(abs, rel, out);
      continue;
    }
    if (!entryStat.isFile()) continue;
    if (isForbiddenRelPath(rel)) continue;
    if (entryStat.size > MAX_BACKUP_FILE_BYTES) continue;
    const ext = path.extname(entry.name).toLowerCase();
    if (!PORTABLE_TEXT_EXTENSIONS.has(ext)) continue;
    out.push({ rel, abs });
  }
}

/**
 * Exports a deterministic, secret-free portable backup bundle from `homeDir`.
 * Inline Slack/Discord webhook URLs and any `.env` secret values are scrubbed.
 */
export function exportHeraldBackup(homeDir: string): HeraldBackupBundle {
  const redactedFields: string[] = [];
  let profile = "default";
  let secretValues: string[] = [];

  try {
    const loaded = loadConfig(homeDir);
    profile = loaded.config.profile || "default";
    secretValues = secretValuesOf(loaded.secrets);
  } catch {
    try {
      secretValues = secretValuesOf(loadSecrets(homeDir));
    } catch {
      secretValues = [];
    }
  }

  const rawFiles: Array<{ rel: string; content: string }> = [];

  // 1. config.json (scrubbed)
  const configPath = path.join(homeDir, "config.json");
  if (existsSync(configPath)) {
    const st = lstatSync(configPath);
    if (!st.isSymbolicLink() && st.isFile() && st.size <= MAX_BACKUP_FILE_BYTES) {
      const rawText = readFileSync(configPath, "utf8");
      try {
        const parsed: unknown = JSON.parse(rawText);
        if (isPlainObject(parsed)) {
          if (typeof parsed.profile === "string" && parsed.profile.trim().length > 0) {
            profile = parsed.profile.trim();
          }
          if (isPlainObject(parsed.notifications)) {
            const notif = { ...parsed.notifications };
            for (const key of ["slackWebhookUrl", "discordWebhookUrl"] as const) {
              if (typeof notif[key] === "string" && notif[key].trim().length > 0) {
                delete notif[key];
                redactedFields.push(`config.json:notifications.${key}`);
              }
            }
            parsed.notifications = notif;
          }
          const scrubbed = redactSecretsDeep(parsed, secretValues);
          rawFiles.push({ rel: "config.json", content: `${JSON.stringify(scrubbed, null, 2)}\n` });
        }
      } catch {
        // Fallback: if config.json is not valid JSON, still scrub secret values.
        let safeText = rawText;
        for (const s of [...secretValues].sort((a, b) => b.length - a.length)) {
          safeText = safeText.split(s).join("[REDACTED]");
        }
        rawFiles.push({ rel: "config.json", content: safeText });
      }
    }
  }

  // 2. Top-level persona/memory Markdown files
  for (const name of TOP_LEVEL_MD_FILES) {
    const abs = path.join(homeDir, name);
    if (!existsSync(abs)) continue;
    const st = lstatSync(abs);
    if (st.isSymbolicLink() || !st.isFile() || st.size > MAX_BACKUP_FILE_BYTES) continue;
    rawFiles.push({ rel: name, content: readFileSync(abs, "utf8") });
  }

  // 3. Per-project facts files (projects/<slug>/memory.md)
  const projectsDir = path.join(homeDir, "projects");
  if (existsSync(projectsDir)) {
    const pst = lstatSync(projectsDir);
    if (!pst.isSymbolicLink() && pst.isDirectory()) {
      for (const entry of readdirSync(projectsDir, { withFileTypes: true }).sort((a, b) =>
        a.name.localeCompare(b.name),
      )) {
        const slugDir = path.join(projectsDir, entry.name);
        let sst;
        try {
          sst = lstatSync(slugDir);
        } catch {
          continue;
        }
        if (sst.isSymbolicLink() || !sst.isDirectory()) continue;
        const memPath = path.join(slugDir, "memory.md");
        if (!existsSync(memPath)) continue;
        const mst = lstatSync(memPath);
        if (mst.isSymbolicLink() || !mst.isFile() || mst.size > MAX_BACKUP_FILE_BYTES) continue;
        rawFiles.push({
          rel: `projects/${entry.name}/memory.md`,
          content: readFileSync(memPath, "utf8"),
        });
      }
    }
  }

  // 4. skills/, workflows/, hooks/
  const collected: Array<{ rel: string; abs: string }> = [];
  for (const dirName of PORTABLE_DIRS) {
    collectTextFiles(path.join(homeDir, dirName), dirName, collected);
  }
  for (const item of collected) {
    const content = readFileSync(item.abs, "utf8");
    rawFiles.push({ rel: item.rel, content });
  }

  // Sort deterministically by relative path and compute SHA-256
  rawFiles.sort((a, b) => a.rel.localeCompare(b.rel));
  const files: Record<string, HeraldBackupFileEntry> = {};
  for (const item of rawFiles) {
    if (!isValidBackupRelPath(item.rel)) continue;
    files[item.rel] = {
      content: item.content,
      sha256: sha256Hex(item.content),
    };
  }

  return {
    formatVersion: BACKUP_FORMAT_VERSION,
    heraldVersion: CLI_VERSION,
    createdAt: new Date().toISOString(),
    profile,
    redactedFields: redactedFields.sort(),
    files,
  };
}

/**
 * Validates and restores a portable Herald backup bundle into `homeDir`.
 * Refuses tampered SHA-256 hashes, forbidden paths, path traversal, and
 * overwriting existing files unless `opts.force` is true.
 */
export function restoreHeraldBackup(
  homeDir: string,
  raw: unknown,
  opts?: { force?: boolean; dryRun?: boolean },
): RestoreBackupResult {
  if (!isPlainObject(raw)) {
    return { ok: false, error: "Invalid backup bundle: expected a JSON object." };
  }
  if (raw.formatVersion !== BACKUP_FORMAT_VERSION) {
    return {
      ok: false,
      error: `Unsupported backup formatVersion: ${String(raw.formatVersion)} (expected ${BACKUP_FORMAT_VERSION}).`,
    };
  }
  if (!isPlainObject(raw.files)) {
    return { ok: false, error: "Invalid backup bundle: missing `files` map." };
  }

  const entries = Object.entries(raw.files).sort(([a], [b]) => a.localeCompare(b));
  const validated: Array<{ rel: string; dest: string; content: string; exists: boolean }> = [];
  const resolvedRoot = path.resolve(homeDir);

  for (const [rel, meta] of entries) {
    if (!isValidBackupRelPath(rel)) {
      return { ok: false, error: `Refusing unsafe or forbidden backup path: "${rel}".` };
    }
    if (!isPlainObject(meta) || typeof meta.content !== "string" || typeof meta.sha256 !== "string") {
      return { ok: false, error: `Invalid backup file entry for "${rel}".` };
    }
    const actualHash = sha256Hex(meta.content);
    if (actualHash !== meta.sha256) {
      return {
        ok: false,
        error: `SHA-256 mismatch for "${rel}" (expected ${meta.sha256}, got ${actualHash}).`,
      };
    }
    const dest = path.resolve(homeDir, rel);
    if (!dest.startsWith(`${resolvedRoot}${path.sep}`)) {
      return { ok: false, error: `Refusing path outside home directory: "${rel}".` };
    }
    validated.push({ rel, dest, content: meta.content, exists: existsSync(dest) });
  }

  const conflicts = validated.filter((f) => f.exists).map((f) => f.rel);
  const wouldCreate = validated.filter((f) => !f.exists).map((f) => f.rel);

  if (opts?.dryRun) {
    return {
      ok: true,
      dryRun: true,
      wouldCreate,
      wouldOverwrite: conflicts,
    };
  }

  if (conflicts.length > 0 && !opts?.force) {
    return {
      ok: false,
      error: `Refusing to overwrite ${conflicts.length} existing file(s) without --force: ${conflicts.join(", ")}`,
      conflicts,
    };
  }

  mkdirSync(homeDir, { recursive: true, mode: 0o700 });
  const created: string[] = [];
  const overwritten: string[] = [];

  for (const item of validated) {
    mkdirSync(path.dirname(item.dest), { recursive: true, mode: 0o700 });
    writeFileSync(item.dest, item.content, { encoding: "utf8", mode: 0o600 });
    if (item.exists) {
      overwritten.push(item.rel);
    } else {
      created.push(item.rel);
    }
  }

  return {
    ok: true,
    dryRun: false,
    created,
    overwritten,
  };
}
