// `herald retro`: operational self-audit over hub.db and optional daemon logs.
//
// Guarantees:
// - Read-only: never creates or migrates hub.db (an absent database returns a
//   clean zeroed retrospective).
// - Deterministic & offline: clock is injectable via `now`.
// - Secret-safe: every free-text field (task titles, approval previews,
//   supervisor reasons, suggestions) passes through `redactSecrets`.

import { closeSync, existsSync, openSync, readSync, statSync } from "node:fs";
import * as path from "node:path";
import { Database } from "bun:sqlite";
import { loadSecrets } from "./config";
import { redactSecrets, secretValuesOf } from "./redact";

// ---------------------------------------------------------------------------
// Types
// ---------------------------------------------------------------------------

export interface RetroOptions {
  homeDir: string;
  /** Rolling lookback window in days (1..90, default 7). */
  days?: number;
  /** Injectable unix-seconds clock for deterministic tests; default Date.now()/1000. */
  now?: () => number;
  /** Optional explicit secret values to redact (default: loaded from .env + daemon.token). */
  secretValues?: string[];
}

export interface RetroTaskDurationEntry {
  id: string;
  projectSlug: string;
  title: string;
  status: string;
  durationSec: number;
}

export interface RetroApprovalPattern {
  pattern: string;
  count: number;
  projects: string[];
}

export interface RetroSupervisorReason {
  reason: string;
  count: number;
  projects: string[];
}

export interface RetroSuggestion {
  category: "approvals" | "supervisor" | "health" | "tasks";
  message: string;
}

export interface RetroReport {
  days: number;
  since: number;
  generatedAt: number;
  sources: {
    dbPresent: boolean;
    logFiles: string[];
  };
  tasks: {
    total: number;
    done: number;
    failed: number;
    blocked: number;
    cancelled: number;
    inProgress: number;
    ready: number;
    avgDurationSec: number | null;
    medianDurationSec: number | null;
    longestDurationSec: number | null;
    longestTask: RetroTaskDurationEntry | null;
    durationSampleCount: number;
  };
  approvals: {
    total: number;
    pending: number;
    approved: number;
    denied: number;
    timeout: number;
    cancelled: number;
    byChannel: {
      telegram: number;
      cli: number;
      timeout: number;
      cancelled: number;
      web: number;
      other: number;
    };
    /** Human wait time (`resolved_at - created_at`) over non-cancelled resolved approvals (approved, denied, timeout). */
    waitTime: {
      sampleCount: number;
      totalSec: number;
      medianSec: number | null;
      avgSec: number | null;
      maxSec: number | null;
    };
    topPatterns: RetroApprovalPattern[];
    topSupervisorReasons: RetroSupervisorReason[];
  };
  health: {
    quotaErrors: number;
    geoBlockErrors: number;
    authErrors: number;
    daemonRestarts: number;
    recoveredTasks: number;
    webhookErrors: number;
    webhookBursts: number;
    details: {
      quotaFromDb: number;
      quotaFromLogs: number;
      geoBlockFromDb: number;
      geoBlockFromLogs: number;
      authFromDb: number;
      authFromLogs: number;
      restartsFromLogs: number;
      webhookErrorsFromLogs: number;
    };
  };
  suggestions: RetroSuggestion[];
}

// ---------------------------------------------------------------------------
// Patterns & pure helpers
// ---------------------------------------------------------------------------

const MAX_LOG_READ_BYTES = 4 * 1024 * 1024; // 4 MiB cap per log file
const WEBHOOK_BURST_WINDOW_SEC = 300; // 5 minutes
const WEBHOOK_BURST_MIN_EVENTS = 3;
const RECOVERED_RESTART_CLUSTER_SEC = 60;

const ISO_LINE_TS_RE = /^(\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?Z)\b/;

const QUOTA_ERROR_RE =
  /RESOURCE_EXHAUSTED|quota\s+exhausted|rate[\s_-]*limit(?:ed|ing)?|too\s+many\s+requests|\bcode\s*429\b|\bHTTP\s*429\b|\b429\b.*(?:quota|resource|limit)/i;

const GEO_BLOCK_ERROR_RE =
  /user\s+location\s+is\s+not\s+supported|not\s+available\s+in\s+your\s+(?:location|country|region)|geo[- ]?block(?:ed)?|region\s+restrictions?|FAILED_PRECONDITION.*location/i;

const AUTH_ERROR_RE =
  /\bunauthenticated\b|\bunauthorized\b|\bHTTP\s*401\b|\bHTTP\s*403\b|invalid\s+credentials|not\s+logged\s+in|authentication\s+failed|token\s+(?:expired|revoked|rejected)|rejected\s+the\s+bot\s+token/i;

const DAEMON_READY_RE = /\bherald daemon ready:/i;

const WEBHOOK_ERROR_RE = /\b(?:slack|discord)\s+webhook\s+(?:delivery\s+(?:failed|error)|still\s+failing)|\bwebhook\s+delivery\s+(?:failed|error)/i;
const WEBHOOK_STILL_FAILING_RE = /\b(?:slack|discord)\s+webhook\s+still\s+failing\b/i;

function computeMedian(sortedValues: number[]): number | null {
  if (sortedValues.length === 0) return null;
  const mid = Math.floor(sortedValues.length / 2);
  if (sortedValues.length % 2 === 1) {
    return sortedValues[mid]!;
  }
  return Math.round((sortedValues[mid - 1]! + sortedValues[mid]!) / 2);
}

export function formatRetroDuration(sec: number | null): string {
  if (sec === null || !Number.isFinite(sec)) return "n/a";
  const rounded = Math.max(0, Math.round(sec));
  if (rounded < 60) return `${rounded}s`;
  const mins = Math.floor(rounded / 60);
  const remSec = rounded % 60;
  if (mins < 60) return remSec > 0 ? `${mins}m ${remSec}s` : `${mins}m`;
  const hrs = Math.floor(mins / 60);
  const remMins = mins % 60;
  return remMins > 0 ? `${hrs}h ${remMins}m` : `${hrs}h`;
}

function normalizeLabel(raw: string, maxLen: number): string {
  const firstNonEmpty =
    raw
      .split(/\r?\n/)
      .map((line) => line.trim())
      .find((line) => line.length > 0) ?? "";
  if (firstNonEmpty.length === 0) return "(unknown)";
  const compact = firstNonEmpty.replace(/\s+/g, " ");
  return compact.length > maxLen ? `${compact.slice(0, maxLen - 3)}...` : compact;
}

function parseJsonObject(raw: string | null): Record<string, unknown> {
  if (!raw) return {};
  try {
    const parsed = JSON.parse(raw) as unknown;
    return parsed !== null && typeof parsed === "object" && !Array.isArray(parsed)
      ? (parsed as Record<string, unknown>)
      : {};
  } catch {
    return {};
  }
}

function parseIsoLineTimestampSec(line: string): number | null {
  const match = ISO_LINE_TS_RE.exec(line);
  if (!match) return null;
  const ms = Date.parse(match[1]!);
  return Number.isFinite(ms) ? Math.floor(ms / 1000) : null;
}

function readLogTail(filePath: string, maxBytes = MAX_LOG_READ_BYTES): { text: string; mtimeSec: number } | null {
  try {
    const st = statSync(filePath);
    if (!st.isFile()) return null;
    const mtimeSec = Math.floor(st.mtimeMs / 1000);
    if (st.size === 0) return { text: "", mtimeSec };
    const bytesToRead = Math.min(st.size, maxBytes);
    const offset = st.size - bytesToRead;
    const buf = Buffer.alloc(bytesToRead);
    const fd = openSync(filePath, "r");
    try {
      readSync(fd, buf, 0, bytesToRead, offset);
    } finally {
      closeSync(fd);
    }
    let text = buf.toString("utf8");
    if (offset > 0) {
      const nl = text.indexOf("\n");
      text = nl >= 0 ? text.slice(nl + 1) : "";
    }
    return { text, mtimeSec };
  } catch {
    return null;
  }
}

function tableExists(db: Database, name: string): boolean {
  return (
    db
      .query<{ found: number }, [string]>(
        "SELECT 1 AS found FROM sqlite_master WHERE type = 'table' AND name = ?",
      )
      .get(name) !== null
  );
}

/**
 * Shell wrappers, builtins, and privilege escalators that must never be
 * suggested as broad `herald permissions allow-cmd "^<bin>\b"` allowlists
 * (allowing `^export\b`, `^env\b`, `^bash\b`, `^sudo\b`, etc. would effectively
 * bypass shell guardrails for arbitrary chained commands).
 */
const UNSAFE_SHELL_PREFIXES = new Set([
  "export",
  "set",
  "unset",
  "cd",
  "env",
  "sh",
  "bash",
  "zsh",
  "dash",
  "fish",
  "ksh",
  "csh",
  "tcsh",
  "sudo",
  "su",
  "doas",
  "exec",
  "eval",
  "source",
  "command",
  "nohup",
  "xargs",
  "time",
  "timeout",
]);

function inferShellPrefix(pattern: string): string | null {
  // Strip optional leading "Run command:" / "Bash:" / "Terminal:" / "$ " labels.
  const cleaned = pattern
    .replace(/^(?:run(?:\s+command)?|bash|shell|terminal|exec|command)\s*:\s*/i, "")
    .replace(/^\$\s*/, "")
    .trim();
  const tokens = cleaned.split(/\s+/);
  const bin = tokens[0];
  if (!bin || !/^[a-zA-Z0-9._-]+$/.test(bin)) return null;
  if (UNSAFE_SHELL_PREFIXES.has(bin.toLowerCase())) return null;
  const sub = tokens[1];
  const twoTokenBins = new Set(["git", "bun", "npm", "pnpm", "yarn", "docker", "kubectl", "gh", "cargo", "go", "uv", "pip", "brew"]);
  if (twoTokenBins.has(bin) && sub && /^[a-zA-Z0-9._-]+$/.test(sub) && !sub.startsWith("-")) {
    return `${bin} ${sub}`;
  }
  return bin;
}

function escapeRegexLiteral(text: string): string {
  return text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

function countWebhookBursts(events: Array<{ tsSec: number; isStillFailing: boolean }>): number {
  if (events.length === 0) return 0;
  const sorted = [...events].sort((a, b) => a.tsSec - b.tsSec);
  let bursts = 0;
  let clusterStart = sorted[0]!.tsSec;
  let clusterCount = 1;
  let clusterHasSummary = sorted[0]!.isStillFailing;

  const flush = (): void => {
    if (clusterHasSummary || clusterCount >= WEBHOOK_BURST_MIN_EVENTS) {
      bursts += 1;
    }
  };

  for (let i = 1; i < sorted.length; i += 1) {
    const ev = sorted[i]!;
    if (ev.tsSec - clusterStart <= WEBHOOK_BURST_WINDOW_SEC) {
      clusterCount += 1;
      if (ev.isStillFailing) clusterHasSummary = true;
    } else {
      flush();
      clusterStart = ev.tsSec;
      clusterCount = 1;
      clusterHasSummary = ev.isStillFailing;
    }
  }
  flush();
  return bursts;
}

function countTimestampClusters(timestampsSec: number[], gapSec: number): number {
  if (timestampsSec.length === 0) return 0;
  const sorted = [...timestampsSec].sort((a, b) => a - b);
  let clusters = 1;
  let prev = sorted[0]!;
  for (let i = 1; i < sorted.length; i += 1) {
    const ts = sorted[i]!;
    if (ts - prev > gapSec) clusters += 1;
    prev = ts;
  }
  return clusters;
}

// ---------------------------------------------------------------------------
// Core analysis
// ---------------------------------------------------------------------------

export function analyzeRetro(opts: RetroOptions): RetroReport {
  const rawDays = opts.days ?? 7;
  const days = Math.max(1, Math.min(90, Math.floor(Number.isFinite(rawDays) ? rawDays : 7)));
  const nowSec = Math.floor((opts.now ?? (() => Date.now() / 1000))());
  const sinceSec = nowSec - days * 86_400;

  let secretValues: string[] = [];
  if (opts.secretValues !== undefined) {
    secretValues = opts.secretValues;
  } else {
    try {
      secretValues = secretValuesOf(loadSecrets(opts.homeDir));
    } catch {
      secretValues = [];
    }
  }
  const redact = (text: string): string => redactSecrets(text, secretValues);

  const dbPath = path.join(opts.homeDir, "hub.db");
  const dbPresent = existsSync(dbPath);

  // Task accumulators
  let totalTasks = 0;
  let doneTasks = 0;
  let failedTasks = 0;
  let blockedTasks = 0;
  let cancelledTasks = 0;
  let inProgressTasks = 0;
  let readyTasks = 0;
  const taskDurations: number[] = [];
  let longestTask: RetroTaskDurationEntry | null = null;

  // Approval accumulators
  let totalApprovals = 0;
  let pendingApprovals = 0;
  let approvedApprovals = 0;
  let deniedApprovals = 0;
  let timeoutApprovals = 0;
  let cancelledApprovals = 0;
  const byChannel = {
    telegram: 0,
    cli: 0,
    timeout: 0,
    cancelled: 0,
    web: 0,
    other: 0,
  };
  const waitSamplesSec: number[] = [];
  const patternMap = new Map<string, { count: number; projects: Set<string> }>();
  const supervisorReasonMap = new Map<string, { count: number; projects: Set<string> }>();

  // Health accumulators (DB)
  let quotaFromDb = 0;
  let geoBlockFromDb = 0;
  let authFromDb = 0;
  let recoveredTasks = 0;
  const recoveredTimestamps: number[] = [];

  if (dbPresent) {
    const db = new Database(dbPath, { readonly: true });
    try {
      db.exec("PRAGMA busy_timeout = 2000;");

      const hasTasks = tableExists(db, "tasks");
      const hasEvents = tableExists(db, "task_events");
      const hasApprovals = tableExists(db, "approvals");
      const hasMessages = tableExists(db, "messages");

      const quotaEventTaskIds = new Set<string>();
      const geoEventTaskIds = new Set<string>();
      const authEventTaskIds = new Set<string>();

      if (hasEvents) {
        const eventRows = db
          .query<
            {
              task_id: string;
              kind: string;
              payload_json: string;
              created_at: number;
              project_slug: string | null;
            },
            [number]
          >(
            hasTasks
              ? `SELECT e.task_id, e.kind, e.payload_json, e.created_at, t.project_slug
                 FROM task_events e LEFT JOIN tasks t ON t.id = e.task_id
                 WHERE e.created_at >= ?`
              : `SELECT task_id, kind, payload_json, created_at, NULL AS project_slug
                 FROM task_events
                 WHERE created_at >= ?`,
          )
          .all(sinceSec);

        for (const ev of eventRows) {
          if (ev.kind === "quota_retry") {
            quotaFromDb += 1;
            quotaEventTaskIds.add(ev.task_id);
          } else if (ev.kind === "recovered") {
            recoveredTasks += 1;
            recoveredTimestamps.push(ev.created_at);
          } else if (ev.kind === "supervisor_escalate" || ev.kind === "supervisor_deny") {
            const payload = parseJsonObject(ev.payload_json);
            const rawReason =
              typeof payload.reason === "string" && payload.reason.trim().length > 0
                ? payload.reason
                : typeof payload.explanation === "string" && payload.explanation.trim().length > 0
                  ? payload.explanation
                  : typeof payload.title === "string" && payload.title.trim().length > 0
                    ? payload.title
                    : typeof payload.tool === "string" && payload.tool.trim().length > 0
                      ? payload.tool
                      : ev.kind;
            const reason = normalizeLabel(redact(rawReason), 100);
            const entry = supervisorReasonMap.get(reason) ?? { count: 0, projects: new Set<string>() };
            entry.count += 1;
            if (ev.project_slug) entry.projects.add(ev.project_slug);
            supervisorReasonMap.set(reason, entry);
          } else if (ev.kind === "failed") {
            const payload = parseJsonObject(ev.payload_json);
            const errText = typeof payload.errorText === "string" ? payload.errorText : "";
            if (GEO_BLOCK_ERROR_RE.test(errText)) {
              geoBlockFromDb += 1;
              geoEventTaskIds.add(ev.task_id);
            }
            if (AUTH_ERROR_RE.test(errText)) {
              authFromDb += 1;
              authEventTaskIds.add(ev.task_id);
            }
          }
        }
      }

      if (hasTasks) {
        const taskRows = db
          .query<
            {
              id: string;
              title: string;
              project_slug: string;
              status: string;
              error_text: string | null;
              created_at: number;
              updated_at: number;
              started_at: number | null;
              completed_at: number | null;
            },
            []
          >(
            "SELECT id, title, project_slug, status, error_text, created_at, updated_at, started_at, completed_at FROM tasks",
          )
          .all();

        for (const task of taskRows) {
          const refTime = task.completed_at ?? task.updated_at;
          if (refTime < sinceSec && task.created_at < sinceSec) continue;

          totalTasks += 1;
          if (task.status === "done") doneTasks += 1;
          else if (task.status === "failed") failedTasks += 1;
          else if (task.status === "blocked") blockedTasks += 1;
          else if (task.status === "cancelled") cancelledTasks += 1;
          else if (task.status === "in_progress" || task.status === "waiting_approval") inProgressTasks += 1;
          else if (task.status === "ready" || task.status === "todo") readyTasks += 1;

          if (task.started_at !== null && task.completed_at !== null && task.completed_at >= task.started_at) {
            const dur = task.completed_at - task.started_at;
            taskDurations.push(dur);
            if (longestTask === null || dur > longestTask.durationSec) {
              longestTask = {
                id: task.id,
                projectSlug: task.project_slug,
                title: normalizeLabel(redact(task.title), 80),
                status: task.status,
                durationSec: dur,
              };
            }
          }

          if (task.error_text) {
            if (QUOTA_ERROR_RE.test(task.error_text) && !quotaEventTaskIds.has(task.id)) {
              quotaFromDb += 1;
            }
            if (GEO_BLOCK_ERROR_RE.test(task.error_text) && !geoEventTaskIds.has(task.id)) {
              geoBlockFromDb += 1;
            }
            if (AUTH_ERROR_RE.test(task.error_text) && !authEventTaskIds.has(task.id)) {
              authFromDb += 1;
            }
          }
        }
      }

      if (hasApprovals) {
        const approvalRows = db
          .query<
            {
              id: string;
              task_id: string | null;
              preview: string;
              status: string;
              resolved_by: string | null;
              created_at: number;
              resolved_at: number | null;
              project_slug: string | null;
            },
            [number]
          >(
            hasTasks
              ? `SELECT a.id, a.task_id, a.preview, a.status, a.resolved_by, a.created_at, a.resolved_at, t.project_slug
                 FROM approvals a LEFT JOIN tasks t ON t.id = a.task_id
                 WHERE a.created_at >= ?`
              : `SELECT id, task_id, preview, status, resolved_by, created_at, resolved_at, NULL AS project_slug
                 FROM approvals
                 WHERE created_at >= ?`,
          )
          .all(sinceSec);

        for (const row of approvalRows) {
          totalApprovals += 1;
          if (row.status === "pending") pendingApprovals += 1;
          else if (row.status === "approved") approvedApprovals += 1;
          else if (row.status === "denied") deniedApprovals += 1;
          else if (row.status === "timeout") timeoutApprovals += 1;
          else if (row.status === "cancelled") cancelledApprovals += 1;

          // Channel breakdown
          if (row.status === "timeout" || row.resolved_by === "timeout") {
            byChannel.timeout += 1;
          } else if (row.status === "cancelled") {
            byChannel.cancelled += 1;
          } else if (row.resolved_by === "telegram") {
            byChannel.telegram += 1;
          } else if (row.resolved_by === "cli") {
            byChannel.cli += 1;
          } else if (row.resolved_by === "web" || row.resolved_by === "ws") {
            byChannel.web += 1;
          } else if (row.status !== "pending") {
            byChannel.other += 1;
          }

          // Human wait time: resolved non-cancelled approvals
          if (row.status !== "cancelled" && row.resolved_at !== null && row.resolved_at >= row.created_at) {
            waitSamplesSec.push(row.resolved_at - row.created_at);
          }

          const pattern = normalizeLabel(redact(row.preview), 80);
          const entry = patternMap.get(pattern) ?? { count: 0, projects: new Set<string>() };
          entry.count += 1;
          entry.projects.add(row.project_slug ?? "hub");
          patternMap.set(pattern, entry);
        }
      }

      if (hasMessages) {
        const msgRows = db
          .query<{ content: string; role: string; source: string }, [number]>(
            `SELECT content, role, source FROM messages
             WHERE created_at >= ? AND (role = 'system' OR source = 'system')`,
          )
          .all(sinceSec);
        for (const msg of msgRows) {
          if (GEO_BLOCK_ERROR_RE.test(msg.content)) geoBlockFromDb += 1;
          if (AUTH_ERROR_RE.test(msg.content)) authFromDb += 1;
        }
      }
    } finally {
      db.close();
    }
  }

  // Optional log analysis (logs/daemon.log & logs/daemon.err.log)
  const logFiles: string[] = [];
  let quotaFromLogs = 0;
  let geoBlockFromLogs = 0;
  let authFromLogs = 0;
  let restartsFromLogs = 0;
  let webhookErrorsFromLogs = 0;
  const webhookErrorEvents: Array<{ tsSec: number; isStillFailing: boolean }> = [];

  for (const name of ["daemon.log", "daemon.err.log"]) {
    const filePath = path.join(opts.homeDir, "logs", name);
    const loaded = readLogTail(filePath);
    if (loaded === null) continue;
    logFiles.push(name);
    let lastTsSec: number | null = null;
    for (const rawLine of loaded.text.split(/\r?\n/)) {
      const line = rawLine.trim();
      if (line.length === 0) continue;
      const lineTs = parseIsoLineTimestampSec(line);
      if (lineTs !== null) {
        lastTsSec = lineTs;
      }
      const effectiveTs = lineTs ?? lastTsSec ?? loaded.mtimeSec;
      if (effectiveTs < sinceSec) continue;

      if (DAEMON_READY_RE.test(line)) {
        restartsFromLogs += 1;
      }
      if (QUOTA_ERROR_RE.test(line)) {
        quotaFromLogs += 1;
      }
      if (GEO_BLOCK_ERROR_RE.test(line)) {
        geoBlockFromLogs += 1;
      }
      if (AUTH_ERROR_RE.test(line)) {
        authFromLogs += 1;
      }
      if (WEBHOOK_ERROR_RE.test(line)) {
        webhookErrorsFromLogs += 1;
        webhookErrorEvents.push({
          tsSec: effectiveTs,
          isStillFailing: WEBHOOK_STILL_FAILING_RE.test(line),
        });
      }
    }
  }

  // Aggregate task durations
  taskDurations.sort((a, b) => a - b);
  const avgDurationSec =
    taskDurations.length > 0
      ? Math.round(taskDurations.reduce((sum, v) => sum + v, 0) / taskDurations.length)
      : null;
  const medianDurationSec = computeMedian(taskDurations);
  const longestDurationSec = taskDurations.length > 0 ? taskDurations[taskDurations.length - 1]! : null;

  // Aggregate approval wait times
  waitSamplesSec.sort((a, b) => a - b);
  const totalWaitSec = waitSamplesSec.reduce((sum, v) => sum + v, 0);
  const medianWaitSec = computeMedian(waitSamplesSec);
  const avgWaitSec = waitSamplesSec.length > 0 ? Math.round(totalWaitSec / waitSamplesSec.length) : null;
  const maxWaitSec = waitSamplesSec.length > 0 ? waitSamplesSec[waitSamplesSec.length - 1]! : null;

  const topPatterns: RetroApprovalPattern[] = [...patternMap.entries()]
    .sort((a, b) => b[1].count - a[1].count || (a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : 0))
    .slice(0, 5)
    .map(([pattern, data]) => ({
      pattern,
      count: data.count,
      projects: [...data.projects].sort(),
    }));

  const topSupervisorReasons: RetroSupervisorReason[] = [...supervisorReasonMap.entries()]
    .sort((a, b) => b[1].count - a[1].count || (a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : 0))
    .slice(0, 5)
    .map(([reason, data]) => ({
      reason,
      count: data.count,
      projects: [...data.projects].sort(),
    }));

  const daemonRestarts =
    restartsFromLogs > 0
      ? restartsFromLogs
      : countTimestampClusters(recoveredTimestamps, RECOVERED_RESTART_CLUSTER_SEC);
  const webhookBursts = countWebhookBursts(webhookErrorEvents);

  const quotaErrors = quotaFromDb + quotaFromLogs;
  const geoBlockErrors = geoBlockFromDb + geoBlockFromLogs;
  const authErrors = authFromDb + authFromLogs;

  // Actionable suggestions
  const suggestions: RetroSuggestion[] = [];
  const addSuggestion = (category: RetroSuggestion["category"], message: string): void => {
    const clean = redact(message);
    if (!suggestions.some((s) => s.message === clean)) {
      suggestions.push({ category, message: clean });
    }
  };

  for (const item of topPatterns.slice(0, 2)) {
    if (item.count < 2) continue;
    const realProjects = item.projects.filter((p) => p !== "hub");
    const projectFlag = realProjects.length === 1 ? ` --project ${realProjects[0]}` : "";
    const projectScope = realProjects.length > 0 ? ` in ${realProjects.join(", ")}` : "";
    const prefix = inferShellPrefix(item.pattern);
    if (prefix !== null) {
      addSuggestion(
        "approvals",
        `"${item.pattern}" triggered ${item.count} approvals${projectScope} — if safe, allow it via \`herald permissions allow-cmd "^${escapeRegexLiteral(prefix)}\\b"${projectFlag}\`.`,
      );
    } else {
      addSuggestion(
        "approvals",
        `"${item.pattern}" triggered ${item.count} approvals${projectScope} — review guardrails with \`herald permissions list${projectFlag}\` to reduce repeated prompts.`,
      );
    }
  }

  if (topSupervisorReasons.length > 0 && topSupervisorReasons[0]!.count >= 2) {
    const top = topSupervisorReasons[0]!;
    const scope = top.projects.length === 1 ? ` --project ${top.projects[0]}` : "";
    addSuggestion(
      "supervisor",
      `AI Supervisor repeatedly escalated (${top.count}x): "${top.reason}" — inspect \`herald permissions list${scope}\` and add targeted allow-path/allow-cmd rules.`,
    );
  }

  if (timeoutApprovals > 0) {
    addSuggestion(
      "approvals",
      `${timeoutApprovals} approval(s) timed out waiting for a human — verify Telegram alerts or tune \`runtime.approvalTimeoutSec\` / \`guardrails.mode\`.`,
    );
  }

  if (geoBlockErrors > 0) {
    addSuggestion(
      "health",
      `${geoBlockErrors} region/geo-block error(s) detected — run \`herald doctor --network\` to check proxy env vars (HTTP_PROXY/HTTPS_PROXY) and local proxy listeners.`,
    );
  }

  if (quotaErrors > 0) {
    addSuggestion(
      "health",
      `${quotaErrors} quota/rate-limit event(s) — check \`herald usage\`, tune \`runtime.maxTasksPerDay\`, or use \`single-pass\` mode for routine tasks.`,
    );
  }

  if (authErrors > 0) {
    addSuggestion(
      "health",
      `${authErrors} authentication error(s) — run \`agy login\` and verify tokens with \`herald doctor\`.`,
    );
  }

  if (daemonRestarts >= 3 || recoveredTasks > 0) {
    addSuggestion(
      "health",
      `${daemonRestarts} daemon restart(s)${recoveredTasks > 0 ? ` (${recoveredTasks} task recovery event(s))` : ""} — inspect \`herald logs --lines 200\` for crashes or macOS TCC permission resets.`,
    );
  }

  if (webhookBursts > 0 || webhookErrorsFromLogs >= 3) {
    addSuggestion(
      "health",
      `${webhookErrorsFromLogs} webhook error(s) (${webhookBursts} burst(s)) — run \`herald webhooks test\` and verify Slack/Discord webhook URLs.`,
    );
  }

  if (totalTasks >= 3 && failedTasks + blockedTasks >= 3 && (failedTasks + blockedTasks) / totalTasks >= 0.3) {
    addSuggestion(
      "tasks",
      `${failedTasks} failed and ${blockedTasks} blocked out of ${totalTasks} task(s) — inspect \`herald task list --status failed\` and capture recurring repo pitfalls in project facts (\`herald memory add ... --project <slug>\`).`,
    );
  }

  return {
    days,
    since: sinceSec,
    generatedAt: nowSec,
    sources: {
      dbPresent,
      logFiles,
    },
    tasks: {
      total: totalTasks,
      done: doneTasks,
      failed: failedTasks,
      blocked: blockedTasks,
      cancelled: cancelledTasks,
      inProgress: inProgressTasks,
      ready: readyTasks,
      avgDurationSec,
      medianDurationSec,
      longestDurationSec,
      longestTask,
      durationSampleCount: taskDurations.length,
    },
    approvals: {
      total: totalApprovals,
      pending: pendingApprovals,
      approved: approvedApprovals,
      denied: deniedApprovals,
      timeout: timeoutApprovals,
      cancelled: cancelledApprovals,
      byChannel,
      waitTime: {
        sampleCount: waitSamplesSec.length,
        totalSec: totalWaitSec,
        medianSec: medianWaitSec,
        avgSec: avgWaitSec,
        maxSec: maxWaitSec,
      },
      topPatterns,
      topSupervisorReasons,
    },
    health: {
      quotaErrors,
      geoBlockErrors,
      authErrors,
      daemonRestarts,
      recoveredTasks,
      webhookErrors: webhookErrorsFromLogs,
      webhookBursts,
      details: {
        quotaFromDb,
        quotaFromLogs,
        geoBlockFromDb,
        geoBlockFromLogs,
        authFromDb,
        authFromLogs,
        restartsFromLogs,
        webhookErrorsFromLogs,
      },
    },
    suggestions,
  };
}

// ---------------------------------------------------------------------------
// Text formatter
// ---------------------------------------------------------------------------

export function formatRetroReport(report: RetroReport): string {
  const lines: string[] = [];
  const sourceParts: string[] = [report.sources.dbPresent ? "hub.db" : "no hub.db"];
  if (report.sources.logFiles.length > 0) {
    sourceParts.push(report.sources.logFiles.join(", "));
  }
  lines.push(`Herald retro (last ${report.days}d) [${sourceParts.join(" + ")}]`);
  lines.push("");

  // Tasks
  const t = report.tasks;
  const activeSuffix =
    t.inProgress > 0 || t.ready > 0 ? `  in_progress=${t.inProgress}  ready=${t.ready}` : "";
  lines.push("Tasks:");
  lines.push(
    `  outcomes: total=${t.total}  done=${t.done}  failed=${t.failed}  blocked=${t.blocked}  cancelled=${t.cancelled}${activeSuffix}`,
  );
  const longestText =
    t.longestTask !== null
      ? `${formatRetroDuration(t.longestDurationSec)} (${t.longestTask.id} ${t.longestTask.projectSlug}: ${t.longestTask.title})`
      : "n/a";
  lines.push(
    `  duration: avg=${formatRetroDuration(t.avgDurationSec)}  median=${formatRetroDuration(t.medianDurationSec)}  longest=${longestText}`,
  );

  // Approvals
  const a = report.approvals;
  lines.push("");
  lines.push("Approvals:");
  const extraChannels: string[] = [];
  if (a.byChannel.web > 0) extraChannels.push(`web=${a.byChannel.web}`);
  if (a.byChannel.other > 0) extraChannels.push(`other=${a.byChannel.other}`);
  if (a.pending > 0) extraChannels.push(`pending=${a.pending}`);
  const extraChanText = extraChannels.length > 0 ? `  ${extraChannels.join("  ")}` : "";
  lines.push(
    `  total=${a.total}  telegram=${a.byChannel.telegram}  cli=${a.byChannel.cli}  timeout=${a.byChannel.timeout}  cancelled=${a.byChannel.cancelled}${extraChanText}`,
  );
  lines.push(
    `  human wait: total=${a.waitTime.sampleCount > 0 ? formatRetroDuration(a.waitTime.totalSec) : "n/a"}  median=${formatRetroDuration(a.waitTime.medianSec)}  max=${formatRetroDuration(a.waitTime.maxSec)} (${a.waitTime.sampleCount} resolved)`,
  );
  if (a.topPatterns.length > 0) {
    lines.push("  top escalation patterns:");
    for (const item of a.topPatterns) {
      const proj = item.projects.length > 0 ? ` [${item.projects.join(", ")}]` : "";
      lines.push(`    - ${item.count}x  ${item.pattern}${proj}`);
    }
  }
  if (a.topSupervisorReasons.length > 0) {
    lines.push("  top supervisor reasons:");
    for (const item of a.topSupervisorReasons) {
      const proj = item.projects.length > 0 ? ` [${item.projects.join(", ")}]` : "";
      lines.push(`    - ${item.count}x  ${item.reason}${proj}`);
    }
  }

  // Health
  const h = report.health;
  lines.push("");
  lines.push("Provider & runtime health:");
  lines.push(
    `  errors: quota=${h.quotaErrors}  geo_block=${h.geoBlockErrors}  auth=${h.authErrors}`,
  );
  lines.push(
    `  runtime: daemon_restarts=${h.daemonRestarts}  recovered_tasks=${h.recoveredTasks}  webhook_errors=${h.webhookErrors}  webhook_bursts=${h.webhookBursts}`,
  );

  // Suggestions
  lines.push("");
  lines.push("Suggestions:");
  if (report.suggestions.length === 0) {
    lines.push("  - No recurring operational friction detected in this window.");
  } else {
    for (const suggestion of report.suggestions) {
      lines.push(`  - [${suggestion.category}] ${suggestion.message}`);
    }
  }

  return `${lines.join("\n")}\n`;
}

/** Concise, secret-free retrospective formatted for Telegram / TUI chat. */
export function formatRetroChatSummary(report: RetroReport): string {
  const lines: string[] = [];
  const sourceParts: string[] = [report.sources.dbPresent ? "hub.db" : "no hub.db"];
  if (report.sources.logFiles.length > 0) {
    sourceParts.push(report.sources.logFiles.join(", "));
  }
  lines.push(`📊 Herald retro (last ${report.days}d) [${sourceParts.join(" + ")}]`);

  const t = report.tasks;
  const activePart =
    t.inProgress > 0 || t.ready > 0 ? `, in_progress=${t.inProgress}, ready=${t.ready}` : "";
  lines.push(
    `Tasks: total=${t.total} (done=${t.done}, failed=${t.failed}, blocked=${t.blocked}, cancelled=${t.cancelled}${activePart})`,
  );
  if (t.durationSampleCount > 0) {
    const longestPart =
      t.longestTask !== null
        ? `, longest=${formatRetroDuration(t.longestDurationSec)} (${t.longestTask.id} ${t.longestTask.projectSlug})`
        : "";
    lines.push(
      `Duration: avg=${formatRetroDuration(t.avgDurationSec)}, median=${formatRetroDuration(t.medianDurationSec)}${longestPart}`,
    );
  }

  const a = report.approvals;
  const waitPart =
    a.waitTime.sampleCount > 0
      ? ` · wait total=${formatRetroDuration(a.waitTime.totalSec)}, median=${formatRetroDuration(a.waitTime.medianSec)}, max=${formatRetroDuration(a.waitTime.maxSec)}`
      : "";
  lines.push(
    `Approvals: total=${a.total} (tg=${a.byChannel.telegram}, cli=${a.byChannel.cli}, timeout=${a.byChannel.timeout}, cancelled=${a.byChannel.cancelled})${waitPart}`,
  );
  if (a.topPatterns.length > 0) {
    lines.push(
      `Top escalations: ${a.topPatterns
        .slice(0, 3)
        .map((p) => `${p.count}x "${p.pattern}"`)
        .join("; ")}`,
    );
  }
  if (a.topSupervisorReasons.length > 0) {
    lines.push(
      `Top supervisor reasons: ${a.topSupervisorReasons
        .slice(0, 2)
        .map((r) => `${r.count}x "${r.reason}"`)
        .join("; ")}`,
    );
  }

  const h = report.health;
  lines.push(
    `Health: quota=${h.quotaErrors}, geo=${h.geoBlockErrors}, auth=${h.authErrors}, restarts=${h.daemonRestarts}, recovered=${h.recoveredTasks}, webhook_err=${h.webhookErrors}`,
  );

  if (report.suggestions.length === 0) {
    lines.push("Suggestions: no recurring operational friction detected.");
  } else {
    lines.push("Suggestions:");
    for (const s of report.suggestions.slice(0, 5)) {
      lines.push(`- [${s.category}] ${s.message}`);
    }
  }

  return lines.join("\n");
}
