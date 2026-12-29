// `agy usage` spawn & parser shared by `herald usage` (src/cli.ts), the hub's
// `/usage` chat command (src/hub/orchestrator.ts), and `GET /api/usage`
// (src/channels/ws-server.ts): one implementation so every surface uses the
// same sanitized environment, output capture, and quota parsing.

import { buildSafeAcpEnv } from "./env";

export interface AgyUsageResult {
  /** Exit code of `agy usage`. */
  code: number;
  stdout: string;
  stderr: string;
}

export type UsageWindowKind = "five_hour" | "weekly" | "other";

export interface UsageQuotaEntry {
  /** Model group name, e.g. "Gemini Models" or "Claude and GPT models". */
  group: string;
  /** Raw window label, e.g. "Weekly Limit Remaining" or "Five Hour Limit Remaining". */
  window: string;
  /** Normalized bucket kind for UI grouping & labeling. */
  windowKind: UsageWindowKind;
  /** Remaining quota percentage (0..100), or null if unparseable. */
  remainingPercent: number | null;
  /** ISO-8601 UTC reset timestamp when provided by `agy usage`, else null. */
  resetAt: string | null;
}

export interface ParsedUsageSnapshot {
  ok: boolean;
  /** Epoch milliseconds when this snapshot was captured. */
  fetchedAt: number;
  entries: UsageQuotaEntry[];
  /** Redacted raw text from `agy usage` (or error text). */
  raw: string;
  error?: string;
  /** True when served from daemon memory cache (stale-while-revalidate). */
  cached?: boolean;
  /** True when cached data is older than the fresh TTL and a background refresh is queued. */
  stale?: boolean;
  /** True when a background refresh is currently running. */
  refreshing?: boolean;
}

const ISO_TIMESTAMP_RE = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?(?:Z|[+-]\d{2}:\d{2})$/;
const SPACE_TIMESTAMP_RE = /^(\d{4}-\d{2}-\d{2})\s+(\d{2}:\d{2})(?::(\d{2}))?\s+(Z|[+-]\d{2}(?::?\d{2})?)$/;
const PERCENT_RE = /^(\d{1,3})(?:\.\d+)?%$/;

/**
 * Normalizes both ISO-8601 (`2026-12-30T13:55:21Z`) and human TTY timestamps
 * emitted by `agy usage` (`2026-12-30 16:55 +03`) into valid ISO-8601 strings
 * that `Date.parse` accepts uniformly across Bun and browsers.
 */
function normalizeResetTimestamp(raw: string): string | null {
  const s = raw.trim();
  if (s.length === 0) return null;
  if (ISO_TIMESTAMP_RE.test(s)) return s;
  const m = SPACE_TIMESTAMP_RE.exec(s);
  if (m === null) return null;
  const datePart = m[1]!;
  const hmPart = m[2]!;
  const secPart = m[3] ?? "00";
  let tz = m[4]!;
  if (/^[+-]\d{2}$/.test(tz)) tz = `${tz}:00`;
  else if (/^[+-]\d{4}$/.test(tz)) tz = `${tz.slice(0, 3)}:${tz.slice(3)}`;
  const iso = `${datePart}T${hmPart}:${secPart}${tz}`;
  return Number.isFinite(Date.parse(iso)) ? iso : null;
}

function classifyWindowKind(label: string): UsageWindowKind {
  const lower = label.toLowerCase();
  if (/five[\s-]*hour|\b5[\s-]*h\b|5[\s-]*hour/.test(lower)) return "five_hour";
  if (/week/.test(lower)) return "weekly";
  return "other";
}

/**
 * Parses tabular output from `agy usage`, e.g.:
 *   Gemini Models\tWeekly Limit Remaining\t55%\t2026-12-30T13:55:21Z
 *   Claude and GPT models\tFive Hour Limit Remaining\t100%
 * Never throws; returns `entries: []` when output is unstructured or an error.
 */
export function parseAgyUsageOutput(raw: string, fetchedAt = Date.now()): ParsedUsageSnapshot {
  const trimmed = raw.trim();
  if (trimmed.length === 0) {
    return { ok: false, fetchedAt, entries: [], raw: "", error: "agy usage returned no output" };
  }

  // Strip carriage-return spinner frames (e.g. `\r⠋ Fetching usage...\rQuota:`)
  // keeping only the final overwritten content on each line.
  const cleaned = trimmed
    .split("\n")
    .map((line) => {
      const noCr = line.replace(/\r+$/, "");
      const lastCr = noCr.lastIndexOf("\r");
      return lastCr >= 0 ? noCr.slice(lastCr + 1) : noCr;
    })
    .join("\n")
    .trim();

  const entries: UsageQuotaEntry[] = [];
  for (const rawLine of cleaned.split("\n")) {
    const line = rawLine.trim();
    if (line.length === 0) continue;
    const cols = line.includes("\t")
      ? line.split("\t").map((part) => part.trim())
      : line.split(/\s{2,}/).map((part) => part.trim());
    // Drop trailing empty tab columns (e.g. `Claude and GPT models\t...\t100%\t`).
    while (cols.length > 0 && cols[cols.length - 1] === "") cols.pop();
    if (cols.length < 3) continue;

    const group = cols[0] ?? "";
    const window = cols[1] ?? "";
    const pctMatch = PERCENT_RE.exec(cols[2] ?? "");
    if (group.length === 0 || window.length === 0 || pctMatch === null) continue;

    const pct = Math.max(0, Math.min(100, Number.parseInt(pctMatch[1]!, 10)));
    const rawReset = cols[3] ?? "";
    const resetAt = normalizeResetTimestamp(rawReset);
    entries.push({
      group,
      window,
      windowKind: classifyWindowKind(window),
      remainingPercent: pct,
      resetAt,
    });
  }

  return {
    ok: true,
    fetchedAt,
    entries,
    raw: cleaned,
  };
}

/**
 * Formats an ISO reset timestamp into a compact relative + local time label,
 * e.g. `"in 1h 04m · 01:53"` or `"in 1d 15h · Dec 30 16:55"`.
 */
export function formatUsageReset(iso: string | null, nowMs = Date.now()): string {
  if (iso === null || iso.trim().length === 0) return "";
  const targetMs = Date.parse(iso);
  if (!Number.isFinite(targetMs)) return iso;

  const diffMs = targetMs - nowMs;
  const date = new Date(targetMs);
  const hh = String(date.getHours()).padStart(2, "0");
  const mm = String(date.getMinutes()).padStart(2, "0");
  const wallTime = `${hh}:${mm}`;

  if (diffMs <= 0) {
    return `resetting now (${wallTime})`;
  }

  const totalMin = Math.max(1, Math.round(diffMs / 60_000));
  const days = Math.floor(totalMin / 1440);
  const hours = Math.floor((totalMin % 1440) / 60);
  const mins = totalMin % 60;

  if (days >= 1) {
    const months = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];
    const dateLabel = `${months[date.getMonth()]!} ${date.getDate()} ${wallTime}`;
    const rel = hours > 0 ? `in ${days}d ${hours}h` : `in ${days}d`;
    return `${rel} · ${dateLabel}`;
  }
  if (hours >= 1) {
    const rel = mins > 0 ? `in ${hours}h ${String(mins).padStart(2, "0")}m` : `in ${hours}h`;
    return `${rel} · ${wallTime}`;
  }
  return `in ${mins}m · ${wallTime}`;
}

/**
 * Runs `agy <args>` (default: `agy usage`) with the sanitized child
 * environment (hub secret keys stripped, PATH prefixed with the newest
 * resolved Node >= 24 bin dir) and captures stdout + stderr concurrently.
 * A spawn failure (e.g. ENOENT) rejects; callers translate it into their own
 * user-facing error text.
 */
export async function runAgyUsage(args: string[] = ["usage"]): Promise<AgyUsageResult> {
  const proc = Bun.spawn(["agy", ...args], {
    env: buildSafeAcpEnv(),
    stdout: "pipe",
    stderr: "pipe",
    stdin: "ignore",
  });
  const [stdout, stderr] = await Promise.all([
    new Response(proc.stdout).text(),
    new Response(proc.stderr).text(),
  ]);
  const code = await proc.exited;
  return { code, stdout, stderr };
}

/**
 * Runs `agy usage`, redacts secrets, and returns a structured snapshot.
 * Never throws; failures come back as `{ ok: false, error, raw, entries: [] }`.
 */
export async function fetchParsedUsage(opts: {
  runUsage?: () => Promise<AgyUsageResult>;
  redact?: (text: string) => string;
  nowMs?: number;
} = {}): Promise<ParsedUsageSnapshot> {
  const redact = opts.redact ?? ((s: string) => s);
  const run = opts.runUsage ?? (() => runAgyUsage(["usage"]));
  const fetchedAt = opts.nowMs ?? Date.now();
  try {
    const { code, stdout, stderr } = await run();
    if (code !== 0) {
      const tail = (stderr.trim() || stdout.trim());
      const errText = redact(`agy usage failed: ${tail.length > 0 ? tail : `exit code ${code}`}`);
      return { ok: false, fetchedAt, entries: [], raw: errText, error: errText };
    }
    const combined = redact((stdout.trim() || stderr.trim()));
    if (combined.length === 0) {
      return { ok: false, fetchedAt, entries: [], raw: "", error: "agy usage returned no output" };
    }
    return parseAgyUsageOutput(combined, fetchedAt);
  } catch (err) {
    const msg = redact(err instanceof Error ? err.message : String(err));
    return { ok: false, fetchedAt, entries: [], raw: msg, error: msg };
  }
}
