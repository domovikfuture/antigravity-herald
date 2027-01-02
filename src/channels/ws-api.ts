// Extended loopback Control Plane API routes for Herald Web UI v3 and TUI v3.
// Keeps ws-server.ts focused on core auth, WS replay, chat, and Kanban routes
// while exposing config, permissions/audit, MCP, cron, memory, skills, search,
// doctor, logs, uploads, and media preview behind the same bearer-token gate.

import { randomBytes } from "node:crypto";
import { closeSync, existsSync, mkdirSync, openSync, readSync, realpathSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import * as path from "node:path";
import type { Database } from "bun:sqlite";
import {
  ConfigError,
  GUARDRAILS_MODES,
  PREVENT_SLEEP_MODES,
  PROJECT_PR_MODES,
  SANDBOX_MODES,
  WEBHOOK_EVENT_KINDS,
  type AppConfig,
  type GuardrailsMode,
  type McpPermissionDecision,
  type PreventSleepMode,
  type ProjectPrMode,
  type SandboxMode,
  type WebhookEventKind,
  type WorktreeSetupConfig,
} from "../config";

export type ModelRole = keyof AppConfig["models"];
import type { DoctorResult } from "../doctor";
import { getAnalyticsSnapshot, listPermissionAudit, type PermissionAuditEntry } from "../kanban/state";
import type { ManagedWorktreeEntry } from "../kanban/worktree-gc";
import { checkDeliverableFile, describeAttachment, isImagePath, type Attachment } from "../media";
import { redactSecrets } from "../redact";
import type { SearchHit, SearchKind } from "../search";
import type { VoiceStatusInfo } from "../stt";
import type { UpdateCheckResult } from "../update-check";
import type { UpgradeResult } from "../upgrade";
import { errorMessage } from "../util";
import type { ConfigReloadResult, CronReloadResult } from "./ws-server";

// ---------------------------------------------------------------------------
// Types
// ---------------------------------------------------------------------------

export interface ConfigApiSnapshot {
  profile: string;
  version: string;
  executionMode: AppConfig["execution"]["mode"];
  runtime?: {
    maxInProgress: number;
    maxTasksPerDay?: number;
    tasksStartedToday?: number;
    quotaFloorPct?: number;
    preventSleep?: PreventSleepMode;
    sleepInhibitorActive?: boolean;
    worktreeRetentionHours?: number;
  };
  models: AppConfig["models"];
  availableModels: string[];
  notifications?: {
    desktop: boolean;
    slackConfigured?: boolean;
    discordConfigured?: boolean;
    webhookEvents?: WebhookEventKind[];
  };
  guardrails: AppConfig["guardrails"];
  projects: Array<{
    slug: string;
    name: string;
    defaultBranch: string;
    group?: string;
    paths: string[];
    guardrails?: AppConfig["projects"][number]["guardrails"];
    worktreeSetup?: WorktreeSetupConfig;
    prMode?: ProjectPrMode;
    prCommand?: string;
  }>;
  mcpServers: Array<{
    name: string;
    transport: "stdio" | "http" | "sse";
    enabled: boolean;
    roles: string[];
    projectSlug: string | null;
    summary: string;
    vars: Array<{ name: string; status: "set" | "missing" | "blocked" }>;
  }>;
  skillsEnabled: boolean;
  voice?: {
    enabled: boolean;
    language: string | null;
    model: string | null;
    initialPrompt: string | null;
  };
}

export interface ConfigPatchInput {
  executionMode?: AppConfig["execution"]["mode"];
  maxInProgress?: number;
  maxTasksPerDay?: number;
  quotaFloorPct?: number;
  preventSleep?: PreventSleepMode;
  worktreeRetentionHours?: number;
  workerFallback?: string[];
  desktopNotifications?: boolean;
  webhookEvents?: WebhookEventKind[];
  guardrailsMode?: GuardrailsMode;
  guardrailsSandbox?: SandboxMode;
  projectSlug?: string;
  prMode?: ProjectPrMode;
  prCommand?: string | null;
  models?: Partial<Record<ModelRole, string>>;
  voice?: {
    language?: string | null;
    model?: string | null;
    initialPrompt?: string | null;
  };
}

export interface PermissionRuleMutationInput {
  kind: "allowedReadPaths" | "allowCommandPatterns" | "mcpPolicy";
  value?: string;
  key?: string;
  decision?: McpPermissionDecision;
  projectSlug?: string;
}

export interface MemoryFileItem {
  target: string; // "soul" | "user" | "memory" | "project:<slug>"
  kind: "soul" | "user" | "memory" | "project";
  projectSlug: string | null;
  label: string;
  path: string;
  raw: string;
  chars: number;
  limit: number;
  percent: number;
  nearlyFull: boolean;
  exists: boolean;
  unreadable: boolean;
}

export interface CronApiJob {
  id: string;
  kind: "prompt" | "monitor" | "script";
  schedule: string;
  projectSlug: string | null;
  paused: boolean;
  deliver: string | null;
  lastStatus: string | null;
  lastRunAt: number | null;
  nextRunAt: number | null;
  lastError: string | null;
  preview: string;
}

export interface SkillsApiSnapshot {
  enabled: boolean;
  skills: Array<{
    id: string;
    name: string;
    scope: string;
    projectSlug: string | null;
    description: string;
    disabled: boolean;
    shadowed: boolean;
    pinned: boolean;
    views: number;
    patches: number;
    lastActivityAt: number | null;
  }>;
  problems: Array<{ code: string; message: string; path: string }>;
  ledger: Array<{
    id: string;
    ts: number;
    action: string;
    actor: string;
    skillId: string;
    reason?: string;
    backup?: string;
  }>;
}

export interface LogTailItem {
  name: string;
  path: string;
  lines: string[];
  truncated: boolean;
}

export interface DaemonUpgradeRequest {
  dryRun?: boolean;
  checkOnly?: boolean;
  force?: boolean;
  noRestart?: boolean;
  targetVersion?: string;
}

export interface DaemonUpgradeResponse extends UpgradeResult {
  restartScheduled?: boolean;
  restartDelayMs?: number;
  alreadyInProgress?: boolean;
}

export interface WsApiDeps {
  getConfigSnapshot?: () => ConfigApiSnapshot;
  patchConfig?: (patch: ConfigPatchInput) => Promise<{ ok: true; config: ConfigApiSnapshot; reload: ConfigReloadResult; liveModelApplied?: boolean } | { ok: false; error: string }>;
  addProject?: (input: {
    slug: string;
    path: string;
    name?: string;
    defaultBranch?: string;
    worktreeSetup?: WorktreeSetupConfig;
  }) => Promise<{ ok: true; config: ConfigApiSnapshot; reload: ConfigReloadResult } | { ok: false; error: string }>;
  updateProjectSetup?: (
    slug: string,
    setup: WorktreeSetupConfig | null,
  ) => Promise<{ ok: true; config: ConfigApiSnapshot; reload: ConfigReloadResult } | { ok: false; error: string }>;
  onboardProject?: (
    slug: string,
    opts?: { apply?: boolean; force?: boolean },
  ) => Promise<
    | {
        ok: true;
        report: {
          repoPath: string;
          defaultBranch: string;
          packageManager: string;
          suggestedWorktreeSetup: WorktreeSetupConfig;
          suggestedFacts: string[];
          markers: string[];
        };
        applied: boolean;
        addedFacts: number;
        config?: ConfigApiSnapshot;
        reload?: ConfigReloadResult;
      }
    | { ok: false; error: string }
  >;
  mutatePermissionRule?: (op: "add" | "remove", input: PermissionRuleMutationInput) => { ok: true; config: ConfigApiSnapshot; reload: ConfigReloadResult } | { ok: false; error: string };
  toggleMcpServer?: (name: string, enabled: boolean, projectSlug?: string) => { ok: true; config: ConfigApiSnapshot; reload: ConfigReloadResult } | { ok: false; error: string };
  testWebhooks?: () => Promise<{ ok: true; sent: Array<"slack" | "discord"> } | { ok: false; error: string }>;
  listCronJobs?: () => CronApiJob[];
  addCronJob?: (input: {
    id: string;
    schedule: string;
    kind: "prompt" | "script";
    text: string;
    projectSlug?: string;
  }) => Promise<{ ok: true; jobs: CronApiJob[]; reload: CronReloadResult } | { ok: false; error: string }>;
  removeCronJob?: (id: string) => Promise<{ ok: true; jobs: CronApiJob[]; reload: CronReloadResult } | { ok: false; error: string }>;
  runCronJob?: (id: string) => Promise<{ ok: true; status: string; detail?: string } | { ok: false; error: string }>;
  setCronJobPaused?: (id: string, paused: boolean) => { ok: true; jobs: CronApiJob[]; reload: CronReloadResult } | { ok: false; error: string };
  listMemory?: () => MemoryFileItem[];
  writeMemory?: (target: string, content: string) => { ok: true; file: MemoryFileItem } | { ok: false; error: string };
  consolidateMemory?: (target: string, dryRun?: boolean) => Promise<{ ok: true; summary: string; charsBefore?: number; charsAfter?: number; file?: MemoryFileItem } | { ok: false; error: string }>;
  listSkills?: () => SkillsApiSnapshot;
  mutateSkill?: (skillId: string, action: "pin" | "unpin" | "enable" | "disable" | "rollback", entryId?: string) => { ok: true; message: string; snapshot: SkillsApiSnapshot } | { ok: false; error: string };
  search?: (query: string, kinds: SearchKind[], limit: number) => SearchHit[];
  runDoctor?: (opts?: { force?: boolean }) => Promise<DoctorResult>;
  getLogs?: (lines: number) => LogTailItem[];
  listWorktrees?: (projectSlug?: string) => Promise<{ retentionHours: number; worktrees: ManagedWorktreeEntry[] }>;
  pruneWorktrees?: (opts: {
    dryRun?: boolean;
    all?: boolean;
    force?: boolean;
    deleteBranches?: boolean;
    projectSlug?: string;
  }) => Promise<{ pruned: ManagedWorktreeEntry[]; skipped: ManagedWorktreeEntry[] }>;
  getInboxDir?: () => string;
  getAllowedMediaRoots?: () => string[];
  getSecretValues?: () => string[];
  getVoiceStatus?: () => VoiceStatusInfo;
  checkForUpdate?: () => Promise<UpdateCheckResult | null>;
  runUpgrade?: (opts?: DaemonUpgradeRequest) => Promise<DaemonUpgradeResponse>;
  transcribeVoice?: (input: {
    audioBytes: Uint8Array;
    mimeType: string;
    fileName: string;
  }) => Promise<{ ok: true; text: string; backend: string } | { ok: false; error: string; hint?: string }>;
}

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

const MAX_UPLOAD_BYTES = 10 * 1024 * 1024; // 10 MiB decoded
const MAX_UPLOAD_BODY_BYTES = 15 * 1024 * 1024; // ~15 MiB JSON/base64 envelope
const LOG_READ_WINDOW_BYTES = 256 * 1024;

const ALLOWED_UPLOAD_EXTS = new Set([
  ".png", ".jpg", ".jpeg", ".webp", ".gif", ".bmp", ".svg",
  ".txt", ".md", ".json", ".csv", ".log", ".pdf",
]);

const MIME_TO_EXT: Record<string, string> = {
  "image/png": ".png",
  "image/jpeg": ".jpg",
  "image/webp": ".webp",
  "image/gif": ".gif",
  "image/bmp": ".bmp",
  "text/plain": ".txt",
  "text/markdown": ".md",
  "application/json": ".json",
  "application/pdf": ".pdf",
};

function json(status: number, body: unknown): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json" },
  });
}

function decodeSegment(raw: string): string | null {
  try {
    return decodeURIComponent(raw);
  } catch {
    return null;
  }
}

async function readJson(req: Request, maxBytes: number): Promise<{ ok: true; body: unknown } | { ok: false; status: number; error: string }> {
  const raw = await req.text();
  if (Buffer.byteLength(raw, "utf8") > maxBytes) {
    return { ok: false, status: 413, error: "payload_too_large" };
  }
  try {
    return { ok: true, body: JSON.parse(raw) as unknown };
  } catch {
    return { ok: false, status: 400, error: "invalid_json" };
  }
}

/** Reads the last `maxLines` lines of a log file with secret redaction. */
export function tailRedactedLogFile(filePath: string, maxLines: number, secrets: readonly string[]): LogTailItem {
  const name = path.basename(filePath);
  const clamped = Math.max(1, Math.min(1000, Math.floor(maxLines)));
  const size = statSync(filePath).size;
  const start = Math.max(0, size - LOG_READ_WINDOW_BYTES);
  const len = size - start;
  const buf = Buffer.alloc(len);
  const fd = openSync(filePath, "r");
  try {
    let offset = 0;
    while (offset < len) {
      const n = readSync(fd, buf, offset, len - offset, start + offset);
      if (n <= 0) break;
      offset += n;
    }
  } finally {
    closeSync(fd);
  }
  let text = buf.toString("utf8");
  if (start > 0) {
    const nl = text.indexOf("\n");
    if (nl >= 0) text = text.slice(nl + 1);
  }
  const all = text.split("\n");
  if (all[all.length - 1] === "") all.pop();
  const sliced = all.slice(Math.max(0, all.length - clamped));
  const secretArr = [...secrets];
  return {
    name,
    path: filePath,
    lines: sliced.map((line) => redactSecrets(line, secretArr)),
    truncated: start > 0 || all.length > sliced.length,
  };
}

function isPathWithinRoot(realFile: string, rootDir: string): boolean {
  try {
    const realRoot = realpathSync(rootDir);
    const rel = path.relative(realRoot, realFile);
    return rel === "" || (!rel.startsWith("..") && !path.isAbsolute(rel));
  } catch {
    return false;
  }
}

function sanitizeUploadFileName(rawName: string, mimeType: string): { ext: string; stem: string } {
  const base = path.basename(rawName || "upload").replace(/[^A-Za-z0-9._-]/g, "_");
  const rawExt = path.extname(base).toLowerCase();
  const ext = ALLOWED_UPLOAD_EXTS.has(rawExt) ? rawExt : (MIME_TO_EXT[mimeType.toLowerCase()] ?? ".bin");
  const rawStem = path.basename(base, rawExt).slice(0, 40) || "upload";
  return { ext, stem: rawStem };
}

// ---------------------------------------------------------------------------
// Extended API Router
// ---------------------------------------------------------------------------

export interface ExtendedApiContext {
  req: Request;
  url: URL;
  pathname: string;
  db: Database;
  api?: WsApiDeps;
  maxBodyBytes: number;
  isAuthorized: (req: Request) => boolean;
  isMediaAuthorized: (req: Request, url: URL) => boolean;
}

/**
 * Handles v0.5.0 Control Plane endpoints. Returns a `Response` when the route
 * matched, or `null` when the path does not belong to the extended API.
 */
export async function handleExtendedApiRoute(ctx: ExtendedApiContext): Promise<Response | null> {
  const { req, url, pathname, db, api, maxBodyBytes, isAuthorized, isMediaAuthorized } = ctx;
  const unauthorized = () => json(401, { error: "unauthorized" });
  const methodNotAllowed = () => json(405, { error: "method_not_allowed" });
  const unavailable = (feature: string) => json(501, { error: `${feature}_unavailable` });

  // ------------------------------------------------------- /api/media (img src)
  if (pathname === "/api/media") {
    if (!isMediaAuthorized(req, url)) return unauthorized();
    if (req.method !== "GET") return methodNotAllowed();
    const rawPath = url.searchParams.get("path") ?? "";
    if (!path.isAbsolute(rawPath)) return json(400, { error: "invalid_path" });
    if (!isImagePath(rawPath)) return json(403, { error: "not_an_image" });
    const check = checkDeliverableFile(rawPath, MAX_UPLOAD_BYTES);
    if (!check.ok) return json(404, { error: "file_unavailable" });
    let realFile: string;
    try {
      realFile = realpathSync(rawPath);
    } catch {
      return json(404, { error: "file_unavailable" });
    }
    const roots = [...(api?.getAllowedMediaRoots?.() ?? []), tmpdir()];
    if (!roots.some((root) => isPathWithinRoot(realFile, root))) {
      return json(403, { error: "path_outside_allowed_roots" });
    }
    const att = describeAttachment(realFile);
    if (att === null || att.kind !== "image") return json(403, { error: "not_an_image" });
    return new Response(Bun.file(realFile), {
      status: 200,
      headers: {
        "content-type": att.mimeType,
        "x-content-type-options": "nosniff",
        "cache-control": "private, max-age=300",
      },
    });
  }

  // ------------------------------------------------------- /api/voice/* (v0.9.1)
  if (pathname === "/api/voice/status") {
    if (!isAuthorized(req)) return unauthorized();
    if (req.method !== "GET") return methodNotAllowed();
    if (!api?.getVoiceStatus) {
      return json(200, { enabled: false, available: false, backend: null, autoSend: false, hint: "Voice endpoint unavailable." });
    }
    return json(200, api.getVoiceStatus());
  }

  if (pathname === "/api/voice/transcribe") {
    if (!isAuthorized(req)) return unauthorized();
    if (req.method !== "POST") return methodNotAllowed();
    if (!api?.transcribeVoice) return unavailable("voice");
    const parsed = await readJson(req, 28 * 1024 * 1024);
    if (!parsed.ok) return json(parsed.status, { error: parsed.error });
    const body = parsed.body as Record<string, unknown> | null;
    if (!body || typeof body !== "object" || Array.isArray(body)) {
      return json(400, { error: "invalid_body" });
    }
    const rawB64 = typeof body.dataBase64 === "string" ? body.dataBase64.trim() : "";
    if (rawB64.length === 0) return json(400, { error: "empty_audio" });
    const stripped = rawB64.replace(/^data:[^;]+;base64,/, "");
    const buf = Buffer.from(stripped, "base64");
    if (buf.length === 0) return json(400, { error: "empty_audio" });
    if (buf.length > 25 * 1024 * 1024) return json(413, { error: "audio_too_large" });
    const mimeType = typeof body.mimeType === "string" && body.mimeType.trim() ? body.mimeType.trim() : "audio/webm";
    const fileName = typeof body.fileName === "string" && body.fileName.trim() ? body.fileName.trim() : "voice.webm";
    const result = await api.transcribeVoice({
      audioBytes: new Uint8Array(buf),
      mimeType,
      fileName,
    });
    return json(result.ok ? 200 : 422, result);
  }

  // ------------------------------------------------------- /api/uploads
  if (pathname === "/api/uploads") {
    if (!isAuthorized(req)) return unauthorized();
    if (req.method !== "POST") return methodNotAllowed();
    const inboxDir = api?.getInboxDir?.();
    if (!inboxDir) return unavailable("uploads");
    const parsed = await readJson(req, MAX_UPLOAD_BODY_BYTES);
    if (!parsed.ok) return json(parsed.status, { error: parsed.error });
    const body = parsed.body as Record<string, unknown> | null;
    if (!body || typeof body !== "object" || Array.isArray(body)) {
      return json(400, { error: "invalid_body" });
    }
    const name = typeof body.name === "string" ? body.name.trim() : "upload.png";
    const mimeType = typeof body.mimeType === "string" ? body.mimeType.trim() : "application/octet-stream";
    const dataBase64 = typeof body.dataBase64 === "string" ? body.dataBase64.trim() : "";
    if (dataBase64.length === 0) return json(400, { error: "empty_upload" });
    const stripped = dataBase64.replace(/^data:[^;]+;base64,/, "");
    const buf = Buffer.from(stripped, "base64");
    if (buf.length === 0 || buf.length > MAX_UPLOAD_BYTES) {
      return json(413, { error: "file_too_large" });
    }
    const { ext, stem } = sanitizeUploadFileName(name, mimeType);
    if (ext === ".bin") return json(400, { error: "unsupported_file_type" });
    mkdirSync(inboxDir, { recursive: true, mode: 0o700 });
    const fileName = `web-${Date.now()}-${randomBytes(3).toString("hex")}-${stem}${ext}`;
    const destPath = path.join(inboxDir, fileName);
    writeFileSync(destPath, buf, { mode: 0o600 });
    const attachment: Attachment | null = describeAttachment(destPath);
    if (attachment === null) return json(500, { error: "upload_describe_failed" });
    return json(201, { attachment });
  }

  // ------------------------------------------------------- /api/config
  if (pathname === "/api/config") {
    if (!isAuthorized(req)) return unauthorized();
    if (req.method === "GET") {
      if (!api?.getConfigSnapshot) return unavailable("config");
      return json(200, api.getConfigSnapshot());
    }
    if (req.method === "PATCH") {
      if (!api?.patchConfig) return unavailable("config");
      const parsed = await readJson(req, maxBodyBytes);
      if (!parsed.ok) return json(parsed.status, { error: parsed.error });
      if (!parsed.body || typeof parsed.body !== "object" || Array.isArray(parsed.body)) {
        return json(400, { error: "invalid_body" });
      }
      const raw = parsed.body as Record<string, unknown>;
      const patch: ConfigPatchInput = {};
      if (raw.executionMode !== undefined) {
        if (raw.executionMode !== "single-pass" && raw.executionMode !== "gated") {
          return json(400, { error: "invalid_execution_mode" });
        }
        patch.executionMode = raw.executionMode;
      }
      if (raw.maxInProgress !== undefined) {
        if (
          typeof raw.maxInProgress !== "number" ||
          !Number.isInteger(raw.maxInProgress) ||
          raw.maxInProgress < 1 ||
          raw.maxInProgress > 10
        ) {
          return json(400, { error: "invalid_max_in_progress" });
        }
        patch.maxInProgress = raw.maxInProgress;
      }
      if (raw.maxTasksPerDay !== undefined) {
        if (
          typeof raw.maxTasksPerDay !== "number" ||
          !Number.isInteger(raw.maxTasksPerDay) ||
          raw.maxTasksPerDay < 0 ||
          raw.maxTasksPerDay > 1000
        ) {
          return json(400, { error: "invalid_max_tasks_per_day" });
        }
        patch.maxTasksPerDay = raw.maxTasksPerDay;
      }
      if (raw.preventSleep !== undefined) {
        if (
          typeof raw.preventSleep !== "string" ||
          !(PREVENT_SLEEP_MODES as readonly string[]).includes(raw.preventSleep)
        ) {
          return json(400, { error: "invalid_prevent_sleep" });
        }
        patch.preventSleep = raw.preventSleep as PreventSleepMode;
      }
      if (raw.quotaFloorPct !== undefined) {
        if (
          typeof raw.quotaFloorPct !== "number" ||
          !Number.isInteger(raw.quotaFloorPct) ||
          raw.quotaFloorPct < 0 ||
          raw.quotaFloorPct > 95
        ) {
          return json(400, { error: "invalid_quota_floor" });
        }
        patch.quotaFloorPct = raw.quotaFloorPct;
      }
      if (raw.worktreeRetentionHours !== undefined) {
        if (
          typeof raw.worktreeRetentionHours !== "number" ||
          !Number.isInteger(raw.worktreeRetentionHours) ||
          raw.worktreeRetentionHours < 0 ||
          raw.worktreeRetentionHours > 8760
        ) {
          return json(400, { error: "invalid_worktree_retention_hours" });
        }
        patch.worktreeRetentionHours = raw.worktreeRetentionHours;
      }
      if (raw.prMode !== undefined) {
        if (typeof raw.prMode !== "string" || !(PROJECT_PR_MODES as readonly string[]).includes(raw.prMode)) {
          return json(400, { error: "invalid_pr_mode" });
        }
        patch.prMode = raw.prMode as ProjectPrMode;
      }
      if (raw.prCommand !== undefined) {
        if (raw.prCommand !== null && typeof raw.prCommand !== "string") {
          return json(400, { error: "invalid_pr_command" });
        }
        patch.prCommand = raw.prCommand === null ? null : raw.prCommand.trim() || null;
      }
      if (raw.workerFallback !== undefined) {
        if (
          !Array.isArray(raw.workerFallback) ||
          !raw.workerFallback.every((item): item is string => typeof item === "string" && item.trim().length > 0)
        ) {
          return json(400, { error: "invalid_worker_fallback" });
        }
        patch.workerFallback = raw.workerFallback.map((item) => item.trim());
      }
      if (raw.desktopNotifications !== undefined) {
        if (typeof raw.desktopNotifications !== "boolean") {
          return json(400, { error: "invalid_desktop_notifications" });
        }
        patch.desktopNotifications = raw.desktopNotifications;
      }
      if (raw.webhookEvents !== undefined) {
        if (
          !Array.isArray(raw.webhookEvents) ||
          !raw.webhookEvents.every(
            (item): item is WebhookEventKind =>
              typeof item === "string" && (WEBHOOK_EVENT_KINDS as readonly string[]).includes(item),
          )
        ) {
          return json(400, { error: "invalid_webhook_events" });
        }
        patch.webhookEvents = [...new Set(raw.webhookEvents)];
      }
      if (raw.guardrailsMode !== undefined) {
        if (typeof raw.guardrailsMode !== "string" || !(GUARDRAILS_MODES as readonly string[]).includes(raw.guardrailsMode)) {
          return json(400, { error: "invalid_guardrails_mode" });
        }
        patch.guardrailsMode = raw.guardrailsMode as GuardrailsMode;
      }
      if (raw.guardrailsSandbox !== undefined) {
        if (typeof raw.guardrailsSandbox !== "string" || !(SANDBOX_MODES as readonly string[]).includes(raw.guardrailsSandbox)) {
          return json(400, { error: "invalid_guardrails_sandbox" });
        }
        patch.guardrailsSandbox = raw.guardrailsSandbox as SandboxMode;
      }
      if (raw.projectSlug !== undefined) {
        if (typeof raw.projectSlug !== "string") return json(400, { error: "invalid_project_slug" });
        patch.projectSlug = raw.projectSlug.trim() || undefined;
      }
      if (raw.models !== undefined) {
        if (!raw.models || typeof raw.models !== "object" || Array.isArray(raw.models)) {
          return json(400, { error: "invalid_models" });
        }
        const allowedRoles: readonly ModelRole[] = ["hub", "worker", "complexWorker", "judge", "reflector", "curator"];
        const models: Partial<Record<ModelRole, string>> = {};
        for (const [k, v] of Object.entries(raw.models as Record<string, unknown>)) {
          if (!allowedRoles.includes(k as ModelRole) || typeof v !== "string") {
            return json(400, { error: `invalid_model_field:${k}` });
          }
          models[k as ModelRole] = v.trim();
        }
        patch.models = models;
      }
      if (raw.voice !== undefined) {
        if (!raw.voice || typeof raw.voice !== "object" || Array.isArray(raw.voice)) {
          return json(400, { error: "invalid_voice" });
        }
        const vraw = raw.voice as Record<string, unknown>;
        const voicePatch: NonNullable<ConfigPatchInput["voice"]> = {};
        if (vraw.language !== undefined) {
          if (vraw.language === null) {
            voicePatch.language = null;
          } else if (typeof vraw.language === "string") {
            const trimmed = vraw.language.trim().toLowerCase();
            if (trimmed === "" || trimmed === "auto" || trimmed === "none") {
              voicePatch.language = null;
            } else if (/^[a-z]{2,3}$/.test(trimmed)) {
              voicePatch.language = trimmed;
            } else {
              return json(400, { error: "invalid_voice_language" });
            }
          } else {
            return json(400, { error: "invalid_voice_language" });
          }
        }
        if (vraw.model !== undefined) {
          if (vraw.model === null) {
            voicePatch.model = null;
          } else if (typeof vraw.model === "string") {
            const trimmed = vraw.model.trim();
            if (trimmed.length > 200) return json(400, { error: "invalid_voice_model" });
            voicePatch.model = trimmed.length === 0 ? null : trimmed;
          } else {
            return json(400, { error: "invalid_voice_model" });
          }
        }
        if (vraw.initialPrompt !== undefined) {
          if (vraw.initialPrompt === null) {
            voicePatch.initialPrompt = null;
          } else if (typeof vraw.initialPrompt === "string") {
            const trimmed = vraw.initialPrompt.trim();
            if (trimmed.length > 500) return json(400, { error: "invalid_voice_initial_prompt" });
            voicePatch.initialPrompt = trimmed.length === 0 ? null : trimmed;
          } else {
            return json(400, { error: "invalid_voice_initial_prompt" });
          }
        }
        patch.voice = voicePatch;
      }
      const res = await api.patchConfig(patch);
      return json(res.ok ? 200 : 400, res);
    }
    return methodNotAllowed();
  }

  // ------------------------------------------------------- /api/projects
  if (pathname === "/api/projects") {
    if (!isAuthorized(req)) return unauthorized();
    if (req.method !== "POST") return methodNotAllowed();
    if (!api?.addProject) return unavailable("projects");
    const parsed = await readJson(req, maxBodyBytes);
    if (!parsed.ok) return json(parsed.status, { error: parsed.error });
    const raw = parsed.body as Record<string, unknown> | null;
    if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
      return json(400, { error: "invalid_body" });
    }
    const slug = typeof raw.slug === "string" ? raw.slug.trim() : "";
    const projectPath = typeof raw.path === "string" ? raw.path.trim() : "";
    const name = typeof raw.name === "string" && raw.name.trim().length > 0 ? raw.name.trim() : undefined;
    const defaultBranch =
      typeof raw.defaultBranch === "string" && raw.defaultBranch.trim().length > 0
        ? raw.defaultBranch.trim()
        : undefined;
    if (slug.length === 0 || projectPath.length === 0) {
      return json(400, { error: "slug_and_path_required" });
    }
    const res = await api.addProject({ slug, path: projectPath, name, defaultBranch });
    return json(res.ok ? 201 : 400, res);
  }

  const projectSetupMatch = /^\/api\/projects\/([^/]+)\/setup$/.exec(pathname);
  if (projectSetupMatch !== null) {
    if (!isAuthorized(req)) return unauthorized();
    if (req.method !== "PATCH") return methodNotAllowed();
    if (!api?.updateProjectSetup) return unavailable("projects");
    const slug = decodeURIComponent(projectSetupMatch[1]!).trim();
    const parsed = await readJson(req, maxBodyBytes);
    if (!parsed.ok) return json(parsed.status, { error: parsed.error });
    const raw = parsed.body as Record<string, unknown> | null;
    if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
      return json(400, { error: "invalid_body" });
    }
    const symlinkFilesRaw = raw.symlinkFiles;
    let symlinkFiles: string[] = [];
    if (symlinkFilesRaw !== undefined) {
      if (
        !Array.isArray(symlinkFilesRaw) ||
        !symlinkFilesRaw.every((item): item is string => typeof item === "string")
      ) {
        return json(400, { error: "invalid_symlink_files" });
      }
      symlinkFiles = symlinkFilesRaw.map((item) => item.trim()).filter((item) => item.length > 0);
    }
    const setupCommand =
      raw.setupCommand === undefined
        ? ""
        : typeof raw.setupCommand === "string"
          ? raw.setupCommand.trim()
          : null;
    if (setupCommand === null) return json(400, { error: "invalid_setup_command" });
    let timeoutSec = 300;
    if (raw.timeoutSec !== undefined) {
      if (
        typeof raw.timeoutSec !== "number" ||
        !Number.isInteger(raw.timeoutSec) ||
        raw.timeoutSec < 1
      ) {
        return json(400, { error: "invalid_timeout_sec" });
      }
      timeoutSec = raw.timeoutSec;
    }
    const setup: WorktreeSetupConfig | null =
      symlinkFiles.length === 0 && setupCommand.length === 0
        ? null
        : { symlinkFiles, setupCommand, timeoutSec };
    const res = await api.updateProjectSetup(slug, setup);
    return json(res.ok ? 200 : 400, res);
  }

  const projectOnboardMatch = /^\/api\/projects\/([^/]+)\/onboard$/.exec(pathname);
  if (projectOnboardMatch !== null) {
    if (!isAuthorized(req)) return unauthorized();
    if (req.method !== "POST") return methodNotAllowed();
    if (!api?.onboardProject) return unavailable("projects");
    const slug = decodeURIComponent(projectOnboardMatch[1]!).trim();
    let apply = false;
    let force = false;
    const rawText = await req.text();
    if (rawText.trim().length > 0) {
      let bodyObj: unknown;
      try {
        bodyObj = JSON.parse(rawText);
      } catch {
        return json(400, { error: "invalid_json" });
      }
      if (bodyObj !== null && typeof bodyObj === "object" && !Array.isArray(bodyObj)) {
        const rec = bodyObj as Record<string, unknown>;
        if (rec.apply !== undefined) {
          if (typeof rec.apply !== "boolean") return json(400, { error: "invalid_apply" });
          apply = rec.apply;
        }
        if (rec.force !== undefined) {
          if (typeof rec.force !== "boolean") return json(400, { error: "invalid_force" });
          force = rec.force;
        }
      }
    }
    const res = await api.onboardProject(slug, { apply, force });
    return json(res.ok ? 200 : 400, res);
  }

  // ------------------------------------------------------- /api/permissions/rules
  if (pathname === "/api/permissions/rules") {
    if (!isAuthorized(req)) return unauthorized();
    if (req.method !== "POST" && req.method !== "DELETE") return methodNotAllowed();
    if (!api?.mutatePermissionRule) return unavailable("permissions");
    const parsed = await readJson(req, maxBodyBytes);
    if (!parsed.ok) return json(parsed.status, { error: parsed.error });
    const raw = parsed.body as Record<string, unknown> | null;
    if (!raw || typeof raw !== "object" || Array.isArray(raw)) return json(400, { error: "invalid_body" });
    const kind = raw.kind;
    if (kind !== "allowedReadPaths" && kind !== "allowCommandPatterns" && kind !== "mcpPolicy") {
      return json(400, { error: "invalid_rule_kind" });
    }
    const input: PermissionRuleMutationInput = {
      kind,
      value: typeof raw.value === "string" ? raw.value : undefined,
      key: typeof raw.key === "string" ? raw.key : undefined,
      decision: raw.decision === "allow" || raw.decision === "ask" || raw.decision === "deny" ? raw.decision : undefined,
      projectSlug: typeof raw.projectSlug === "string" && raw.projectSlug.trim().length > 0 ? raw.projectSlug.trim() : undefined,
    };
    const res = api.mutatePermissionRule(req.method === "POST" ? "add" : "remove", input);
    return json(res.ok ? 200 : 400, res);
  }

  // ------------------------------------------------------- /api/permissions/audit
  if (pathname === "/api/permissions/audit") {
    if (!isAuthorized(req)) return unauthorized();
    if (req.method !== "GET") return methodNotAllowed();
    const taskId = url.searchParams.get("task")?.trim() || undefined;
    const limitRaw = url.searchParams.get("limit");
    let limit = 50;
    if (limitRaw !== null) {
      if (!/^\d+$/.test(limitRaw)) return json(400, { error: "invalid_limit" });
      limit = Math.max(1, Math.min(200, Number.parseInt(limitRaw, 10)));
    }
    const secrets = api?.getSecretValues?.() ?? [];
    const entries: PermissionAuditEntry[] = listPermissionAudit(db, { taskId, limit }).map((entry) => ({
      ...entry,
      tool: redactSecrets(entry.tool, secrets),
      reason: redactSecrets(entry.reason, secrets),
    }));
    return json(200, { entries });
  }

  // ------------------------------------------------------- /api/mcp/:name/toggle
  const mcpToggleMatch = /^\/api\/mcp\/([^/]+)\/toggle$/.exec(pathname);
  if (mcpToggleMatch !== null) {
    if (!isAuthorized(req)) return unauthorized();
    if (req.method !== "POST") return methodNotAllowed();
    if (!api?.toggleMcpServer) return unavailable("mcp");
    const name = decodeSegment(mcpToggleMatch[1]!);
    if (!name) return json(400, { error: "invalid_name" });
    const parsed = await readJson(req, maxBodyBytes);
    if (!parsed.ok) return json(parsed.status, { error: parsed.error });
    const body = parsed.body as { enabled?: unknown; projectSlug?: unknown } | null;
    if (!body || typeof body.enabled !== "boolean") return json(400, { error: "invalid_body" });
    const projectSlug = typeof body.projectSlug === "string" && body.projectSlug.trim().length > 0 ? body.projectSlug.trim() : undefined;
    const res = api.toggleMcpServer(name, body.enabled, projectSlug);
    return json(res.ok ? 200 : 400, res);
  }

  // ------------------------------------------------------- /api/cron
  if (pathname === "/api/cron") {
    if (!isAuthorized(req)) return unauthorized();
    if (req.method === "GET") {
      if (!api?.listCronJobs) return unavailable("cron");
      return json(200, { jobs: api.listCronJobs() });
    }
    if (req.method === "POST") {
      if (!api?.addCronJob) return unavailable("cron");
      const parsed = await readJson(req, maxBodyBytes);
      if (!parsed.ok) return json(parsed.status, { error: parsed.error });
      const raw = parsed.body as Record<string, unknown> | null;
      if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
        return json(400, { error: "invalid_body" });
      }
      const id = typeof raw.id === "string" ? raw.id.trim() : "";
      const schedule = typeof raw.schedule === "string" ? raw.schedule.trim() : "";
      const kind = raw.kind === "script" ? "script" : raw.kind === "prompt" ? "prompt" : null;
      const text = typeof raw.text === "string" ? raw.text.trim() : "";
      const projectSlug =
        typeof raw.projectSlug === "string" && raw.projectSlug.trim().length > 0
          ? raw.projectSlug.trim()
          : undefined;
      if (!id || !schedule || !kind || !text) {
        return json(400, { error: "id_schedule_kind_and_text_required" });
      }
      const res = await api.addCronJob({ id, schedule, kind, text, projectSlug });
      return json(res.ok ? 201 : 400, res);
    }
    return methodNotAllowed();
  }

  const cronDeleteMatch = /^\/api\/cron\/([^/]+)$/.exec(pathname);
  if (cronDeleteMatch !== null) {
    if (!isAuthorized(req)) return unauthorized();
    if (req.method !== "DELETE") return methodNotAllowed();
    if (!api?.removeCronJob) return unavailable("cron");
    const id = decodeSegment(cronDeleteMatch[1]!);
    if (!id) return json(400, { error: "invalid_id" });
    const res = await api.removeCronJob(id);
    return json(res.ok ? 200 : 400, res);
  }

  const cronActionMatch = /^\/api\/cron\/([^/]+)\/(run|pause|resume)$/.exec(pathname);
  if (cronActionMatch !== null) {
    if (!isAuthorized(req)) return unauthorized();
    if (req.method !== "POST") return methodNotAllowed();
    const id = decodeSegment(cronActionMatch[1]!);
    const action = cronActionMatch[2] as "run" | "pause" | "resume";
    if (!id) return json(400, { error: "invalid_id" });
    if (action === "run") {
      if (!api?.runCronJob) return unavailable("cron");
      const res = await api.runCronJob(id);
      return json(res.ok ? 200 : 400, res);
    }
    if (!api?.setCronJobPaused) return unavailable("cron");
    const res = api.setCronJobPaused(id, action === "pause");
    return json(res.ok ? 200 : 400, res);
  }

  // ------------------------------------------------------- /api/memory
  if (pathname === "/api/memory") {
    if (!isAuthorized(req)) return unauthorized();
    if (req.method === "GET") {
      if (!api?.listMemory) return unavailable("memory");
      return json(200, { files: api.listMemory() });
    }
    if (req.method === "PUT") {
      if (!api?.writeMemory) return unavailable("memory");
      const parsed = await readJson(req, maxBodyBytes);
      if (!parsed.ok) return json(parsed.status, { error: parsed.error });
      const body = parsed.body as { target?: unknown; content?: unknown } | null;
      if (!body || typeof body.target !== "string" || typeof body.content !== "string") {
        return json(400, { error: "invalid_body" });
      }
      const res = api.writeMemory(body.target.trim(), body.content);
      return json(res.ok ? 200 : 400, res);
    }
    return methodNotAllowed();
  }

  if (pathname === "/api/memory/consolidate") {
    if (!isAuthorized(req)) return unauthorized();
    if (req.method !== "POST") return methodNotAllowed();
    if (!api?.consolidateMemory) return unavailable("memory");
    const parsed = await readJson(req, maxBodyBytes);
    if (!parsed.ok) return json(parsed.status, { error: parsed.error });
    const body = parsed.body as { target?: unknown; dryRun?: unknown } | null;
    if (!body || typeof body.target !== "string") return json(400, { error: "invalid_body" });
    const res = await api.consolidateMemory(body.target.trim(), body.dryRun === true);
    return json(res.ok ? 200 : 400, res);
  }

  // ------------------------------------------------------- /api/skills
  if (pathname === "/api/skills") {
    if (!isAuthorized(req)) return unauthorized();
    if (req.method !== "GET") return methodNotAllowed();
    if (!api?.listSkills) return unavailable("skills");
    return json(200, api.listSkills());
  }

  const skillActionMatch = /^\/api\/skills\/(.+)\/(pin|unpin|enable|disable|rollback)$/.exec(pathname);
  if (skillActionMatch !== null) {
    if (!isAuthorized(req)) return unauthorized();
    if (req.method !== "POST") return methodNotAllowed();
    if (!api?.mutateSkill) return unavailable("skills");
    const skillId = decodeSegment(skillActionMatch[1]!);
    const action = skillActionMatch[2] as "pin" | "unpin" | "enable" | "disable" | "rollback";
    if (!skillId) return json(400, { error: "invalid_skill_id" });
    let entryId: string | undefined;
    if (action === "rollback") {
      const contentLen = req.headers.get("content-length");
      if (contentLen && contentLen !== "0") {
        const parsed = await readJson(req, maxBodyBytes);
        if (parsed.ok && parsed.body && typeof parsed.body === "object" && !Array.isArray(parsed.body)) {
          const rawEntry = (parsed.body as { entryId?: unknown }).entryId;
          if (typeof rawEntry === "string" && rawEntry.trim().length > 0) entryId = rawEntry.trim();
        }
      }
    }
    const res = api.mutateSkill(skillId, action, entryId);
    return json(res.ok ? 200 : 400, res);
  }

  // ------------------------------------------------------- /api/search
  if (pathname === "/api/search") {
    if (!isAuthorized(req)) return unauthorized();
    if (req.method !== "GET") return methodNotAllowed();
    if (!api?.search) return unavailable("search");
    const query = (url.searchParams.get("q") ?? "").trim();
    if (query.length === 0) return json(200, { query: "", hits: [] });
    const kindsRaw = url.searchParams.get("kinds") ?? "tasks,messages,facts";
    const validKinds: SearchKind[] = [];
    for (const part of kindsRaw.split(",").map((s) => s.trim()).filter(Boolean)) {
      if (part === "tasks" || part === "messages" || part === "facts") validKinds.push(part);
      else return json(400, { error: `invalid_kind:${part}` });
    }
    const limitRaw = url.searchParams.get("limit");
    let limit = 20;
    if (limitRaw !== null) {
      if (!/^\d+$/.test(limitRaw)) return json(400, { error: "invalid_limit" });
      limit = Math.max(1, Math.min(50, Number.parseInt(limitRaw, 10)));
    }
    try {
      const hits = api.search(query, validKinds.length > 0 ? validKinds : ["tasks", "messages", "facts"], limit);
      return json(200, { query, hits });
    } catch (err) {
      return json(400, { error: errorMessage(err) });
    }
  }

  // ------------------------------------------------------- /api/doctor
  if (pathname === "/api/doctor") {
    if (!isAuthorized(req)) return unauthorized();
    if (req.method !== "GET") return methodNotAllowed();
    if (!api?.runDoctor) return unavailable("doctor");
    const force = url.searchParams.get("refresh") === "1" || url.searchParams.get("refresh") === "true";
    const result = await api.runDoctor({ force });
    return json(200, result);
  }

  // ------------------------------------------------------- /api/analytics
  if (pathname === "/api/analytics") {
    if (!isAuthorized(req)) return unauthorized();
    if (req.method !== "GET") return methodNotAllowed();
    const daysRaw = url.searchParams.get("days");
    let days = 7;
    if (daysRaw !== null) {
      if (!/^\d+$/.test(daysRaw)) return json(400, { error: "invalid_days" });
      days = Number.parseInt(daysRaw, 10);
    }
    return json(200, getAnalyticsSnapshot(db, { days }));
  }

  // ------------------------------------------------------- /api/worktrees
  if (pathname === "/api/worktrees") {
    if (!isAuthorized(req)) return unauthorized();
    if (req.method !== "GET") return methodNotAllowed();
    if (!api?.listWorktrees) return unavailable("worktrees");
    const projectSlug = url.searchParams.get("project")?.trim() || undefined;
    return json(200, await api.listWorktrees(projectSlug));
  }

  if (pathname === "/api/worktrees/prune") {
    if (!isAuthorized(req)) return unauthorized();
    if (req.method !== "POST") return methodNotAllowed();
    if (!api?.pruneWorktrees) return unavailable("worktrees");
    let dryRun = false;
    let all = false;
    let force = false;
    let deleteBranches = false;
    let projectSlug: string | undefined;
    const rawText = await req.text();
    if (rawText.trim().length > 0) {
      let parsed: unknown;
      try {
        parsed = JSON.parse(rawText);
      } catch {
        return json(400, { error: "invalid_json" });
      }
      if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
        const body = parsed as Record<string, unknown>;
        if (body.dryRun === true) dryRun = true;
        if (body.all === true) all = true;
        if (body.force === true) force = true;
        if (body.deleteBranches === true) deleteBranches = true;
        if (typeof body.projectSlug === "string" && body.projectSlug.trim().length > 0) {
          projectSlug = body.projectSlug.trim();
        }
      }
    }
    return json(200, await api.pruneWorktrees({ dryRun, all, force, deleteBranches, projectSlug }));
  }

  // ------------------------------------------------------- /api/logs
  if (pathname === "/api/logs") {
    if (!isAuthorized(req)) return unauthorized();
    if (req.method !== "GET") return methodNotAllowed();
    if (!api?.getLogs) return unavailable("logs");
    const linesRaw = url.searchParams.get("lines");
    let lines = 150;
    if (linesRaw !== null) {
      if (!/^\d+$/.test(linesRaw)) return json(400, { error: "invalid_lines" });
      lines = Math.max(1, Math.min(1000, Number.parseInt(linesRaw, 10)));
    }
    return json(200, { files: api.getLogs(lines) });
  }

  // ------------------------------------------------ /api/notifications/test
  if (pathname === "/api/notifications/test") {
    if (!isAuthorized(req)) return unauthorized();
    if (req.method !== "POST") return methodNotAllowed();
    if (!api?.testWebhooks) return unavailable("notifications");
    const res = await api.testWebhooks();
    return json(res.ok ? 200 : 400, res);
  }

  // ------------------------------------------------------ /api/update-check
  if (pathname === "/api/update-check") {
    if (!isAuthorized(req)) return unauthorized();
    if (req.method !== "POST") return methodNotAllowed();
    if (!api?.checkForUpdate) return unavailable("update-check");
    const update = await api.checkForUpdate();
    if (!update) return json(503, { ok: false, error: "update_check_unavailable" });
    return json(200, { ok: true, update });
  }

  // ----------------------------------------------------------- /api/upgrade
  if (pathname === "/api/upgrade") {
    if (!isAuthorized(req)) return unauthorized();
    if (req.method !== "POST") return methodNotAllowed();
    if (!api?.runUpgrade) return unavailable("upgrade");
    const opts: DaemonUpgradeRequest = {};
    const rawText = await req.text();
    if (rawText.trim().length > 0) {
      if (Buffer.byteLength(rawText, "utf8") > maxBodyBytes) {
        return json(413, { error: "payload_too_large" });
      }
      let parsed: unknown;
      try {
        parsed = JSON.parse(rawText);
      } catch {
        return json(400, { error: "invalid_json" });
      }
      if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
        return json(400, { error: "invalid_body" });
      }
      const body = parsed as Record<string, unknown>;
      for (const flag of ["dryRun", "checkOnly", "force", "noRestart"] as const) {
        if (body[flag] !== undefined) {
          if (typeof body[flag] !== "boolean") return json(400, { error: `invalid_${flag}` });
          opts[flag] = body[flag];
        }
      }
      if (body.targetVersion !== undefined) {
        if (typeof body.targetVersion !== "string") return json(400, { error: "invalid_target_version" });
        const trimmed = body.targetVersion.trim();
        if (trimmed.length > 0) opts.targetVersion = trimmed;
      }
    }
    const result = await api.runUpgrade(opts);
    if (result.alreadyInProgress) return json(409, result);
    return json(result.ok ? 200 : 500, result);
  }

  return null;
}

/** Shared helper for reading daemon log files safely without crashing if absent. */
export function readDaemonLogs(homeDir: string, lines: number, secrets: readonly string[]): LogTailItem[] {
  const out: LogTailItem[] = [];
  for (const name of ["daemon.log", "daemon.err.log"]) {
    const filePath = path.join(homeDir, "logs", name);
    if (!existsSync(filePath)) continue;
    try {
      out.push(tailRedactedLogFile(filePath, lines, secrets));
    } catch {
      // Unreadable log file skipped cleanly.
    }
  }
  return out;
}

export function describeConfigError(err: unknown): string {
  return err instanceof ConfigError ? err.message : errorMessage(err);
}
