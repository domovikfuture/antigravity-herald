import { execFileSync } from "node:child_process";
import { existsSync, readdirSync } from "node:fs";
import * as os from "node:os";
import * as path from "node:path";

/** Env keys that must never leak into child ACP / worktree processes. */
export const HUB_SECRET_ENV_KEYS = ["TELEGRAM_BOT_TOKEN", "DAEMON_TOKEN"] as const;

/** Numeric `major.minor.patch` comparison; returns <0, 0 or >0 (missing parts count as 0). */
export function compareSemver(a: string, b: string): number {
  const pa = a.split(".").map((n) => Number.parseInt(n, 10) || 0);
  const pb = b.split(".").map((n) => Number.parseInt(n, 10) || 0);
  for (let i = 0; i < 3; i++) {
    const diff = (pa[i] ?? 0) - (pb[i] ?? 0);
    if (diff !== 0) return diff;
  }
  return 0;
}

function majorOf(version: string): number {
  return Number.parseInt(version.split(".")[0] ?? "0", 10) || 0;
}

function queryNodeVersion(nodeBin: string): string | null {
  try {
    const out = execFileSync(nodeBin, ["--version"], { encoding: "utf8", timeout: 5000 });
    const version = out.trim().replace(/^v/, "");
    return /^\d+\.\d+\.\d+/.test(version) ? version : null;
  } catch {
    return null;
  }
}

/**
 * Resolve the bin directory of the newest Node.js >= 24 available:
 * 1. Scan `nvmBaseDir` (default `~/.nvm/versions/node`) for `vX.Y.Z` dirs with
 *    major >= 24 that contain `bin/node`; numeric semver comparison picks the
 *    newest (v24.10.0 beats v24.9.0). Returns `<dir>/bin`.
 * 2. If none there, scan `PATH` entries for a `node` executable whose reported
 *    version has major >= 24 (newest wins). Returns that entry.
 * 3. Returns null when nothing qualifies. Never throws when the nvm dir is
 *    missing.
 */
export function resolveNode24BinDir(
  nvmBaseDir: string = path.join(os.homedir(), ".nvm", "versions", "node"),
): string | null {
  // 1) nvm versions scan
  try {
    const versionRegex = /^v(\d+)\.(\d+)\.(\d+)$/;
    let best: { version: string; binDir: string } | null = null;
    for (const entry of readdirSync(nvmBaseDir, { withFileTypes: true })) {
      if (!entry.isDirectory()) continue;
      const match = versionRegex.exec(entry.name);
      if (match === null || Number.parseInt(match[1] ?? "0", 10) < 24) continue;
      const binDir = path.join(nvmBaseDir, entry.name, "bin");
      if (!existsSync(path.join(binDir, "node"))) continue;
      const version = `${match[1]}.${match[2]}.${match[3]}`;
      if (best === null || compareSemver(version, best.version) > 0) {
        best = { version, binDir };
      }
    }
    if (best !== null) return best.binDir;
  } catch {
    // nvm base missing/unreadable -> fall through to PATH scan.
  }

  // 2) PATH fallback: newest node >= 24 found on PATH wins.
  let bestVersion: string | null = null;
  let bestDir: string | null = null;
  for (const dir of (process.env.PATH ?? "").split(path.delimiter)) {
    if (dir.length === 0) continue;
    const nodeBin = path.join(dir, "node");
    if (!existsSync(nodeBin)) continue;
    const version = queryNodeVersion(nodeBin);
    if (version === null || majorOf(version) < 24) continue;
    if (bestVersion === null || compareSemver(version, bestVersion) > 0) {
      bestVersion = version;
      bestDir = dir;
    }
  }
  return bestDir;
}

/**
 * Build a sanitized environment for child ACP / worktree processes:
 * - Copy of `process.env` with undefined values dropped.
 * - Every key in `HUB_SECRET_ENV_KEYS` removed (hub credentials never leak).
 * - `PATH` rebuilt as: extraPathDirs, resolved Node-24 bin dir (if any),
 *   then the original PATH entries; empty segments filtered out.
 */
export function buildSafeAcpEnv(extraPathDirs: string[] = []): Record<string, string> {
  const env: Record<string, string> = {};
  const secretKeys = HUB_SECRET_ENV_KEYS as readonly string[];
  for (const [key, value] of Object.entries(process.env)) {
    if (value === undefined) continue;
    if (secretKeys.includes(key)) continue;
    env[key] = value;
  }

  const originalEntries = (env.PATH ?? "")
    .split(path.delimiter)
    .filter((segment) => segment.length > 0);
  const node24BinDir = resolveNode24BinDir();
  env.PATH = [
    ...extraPathDirs.filter((segment) => segment.length > 0),
    ...(node24BinDir !== null ? [node24BinDir] : []),
    ...originalEntries,
  ].join(path.delimiter);

  return env;
}
