// Non-blocking npm registry update check cached in SQLite `hub_state` for 24h.
// Never throws and never delays daemon startup; offline environments degrade
// cleanly to `null`.

import type { Database } from "bun:sqlite";
import { getHubState, setHubState } from "./db";

export const UPDATE_CHECK_STATE_KEY = "update_check";
export const UPDATE_CHECK_TTL_SEC = 86_400;
const REGISTRY_LATEST_URL = "https://registry.npmjs.org/antigravity-herald/latest";
const FETCH_TIMEOUT_MS = 3000;

export interface UpdateCheckResult {
  current: string;
  latest: string;
  updateAvailable: boolean;
  checkedAt: number;
}

export interface CheckForUpdateOptions {
  currentVersion: string;
  db?: Database;
  fetch?: typeof fetch;
  nowSec?: () => number;
  force?: boolean;
  cacheTtlSec?: number;
}

function parseSemverTuple(raw: string): [number, number, number] | null {
  const cleaned = raw.trim().replace(/^v/i, "").split("-")[0]?.split("+")[0] ?? "";
  const match = /^(\d+)\.(\d+)\.(\d+)$/.exec(cleaned);
  if (!match) return null;
  return [
    Number.parseInt(match[1]!, 10),
    Number.parseInt(match[2]!, 10),
    Number.parseInt(match[3]!, 10),
  ];
}

/**
 * Compares two `major.minor.patch` semver strings (stripping leading `v` and
 * prerelease/build metadata). Returns `-1` if `a < b`, `0` if equal, `1` if `a > b`.
 */
export function compareSemver(a: string, b: string): number {
  const ta = parseSemverTuple(a);
  const tb = parseSemverTuple(b);
  if (!ta || !tb) return 0;
  for (let i = 0; i < 3; i += 1) {
    if (ta[i]! < tb[i]!) return -1;
    if (ta[i]! > tb[i]!) return 1;
  }
  return 0;
}

function readCachedResult(db: Database, currentVersion: string): UpdateCheckResult | null {
  try {
    const raw = getHubState(db, UPDATE_CHECK_STATE_KEY);
    if (!raw) return null;
    const parsed = JSON.parse(raw) as Partial<UpdateCheckResult>;
    if (
      typeof parsed.latest !== "string" ||
      parsed.latest.trim().length === 0 ||
      typeof parsed.checkedAt !== "number" ||
      !Number.isFinite(parsed.checkedAt)
    ) {
      return null;
    }
    if (
      typeof parsed.current === "string" &&
      parsed.current.trim().length > 0 &&
      parsed.current.trim() !== currentVersion.trim()
    ) {
      return null;
    }
    return {
      current: currentVersion,
      latest: parsed.latest.trim(),
      updateAvailable: compareSemver(currentVersion, parsed.latest.trim()) < 0,
      checkedAt: parsed.checkedAt,
    };
  } catch {
    return null;
  }
}

/**
 * Checks npm registry for a newer `antigravity-herald` release, caching the
 * result in SQLite `hub_state` for 24 hours. Returns `null` when offline or on
 * timeout / malformed response.
 */
export async function checkForUpdate(opts: CheckForUpdateOptions): Promise<UpdateCheckResult | null> {
  const nowSec = opts.nowSec ?? (() => Math.floor(Date.now() / 1000));
  const ttlSec = Math.max(0, opts.cacheTtlSec ?? UPDATE_CHECK_TTL_SEC);
  const now = nowSec();

  if (!opts.force && opts.db !== undefined) {
    const cached = readCachedResult(opts.db, opts.currentVersion);
    if (cached !== null && now - cached.checkedAt < ttlSec) {
      return cached;
    }
  }

  const fetchFn = opts.fetch ?? fetch;
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), FETCH_TIMEOUT_MS);
  try {
    const res = await fetchFn(REGISTRY_LATEST_URL, {
      headers: { accept: "application/json" },
      signal: controller.signal,
    });
    if (!res.ok) return null;
    const body = (await res.json()) as { version?: unknown };
    if (typeof body.version !== "string" || parseSemverTuple(body.version) === null) {
      return null;
    }
    const latest = body.version.trim().replace(/^v/i, "");
    const result: UpdateCheckResult = {
      current: opts.currentVersion,
      latest,
      updateAvailable: compareSemver(opts.currentVersion, latest) < 0,
      checkedAt: now,
    };
    if (opts.db !== undefined) {
      try {
        setHubState(opts.db, UPDATE_CHECK_STATE_KEY, JSON.stringify(result));
      } catch {
        // Cache persistence is best-effort.
      }
    }
    return result;
  } catch {
    return null;
  } finally {
    clearTimeout(timer);
  }
}
