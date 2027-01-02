// AgyAcpRunner — one long-lived `agy acp --stdio` child process behind an ACP
// client connection, plus the AgentRunner session API consumed by the hub.
//
// Responsibilities:
// - Lazily spawn and initialize the agent (never with
//   `--dangerously-skip-permissions`), keep one connection for many sessions,
//   and route `session/update` notifications by sessionId.
// - Turn management: ordered AcpTurnEvent streaming, cooperative
//   cancellation via `session/cancel`, quota detection (-32003, HTTP 429 and
//   the RESOURCE_EXHAUSTED end-turn text), and crash surfacing through a
//   stderr ring buffer.
// - Permission policy: every inbound `session/request_permission` runs through
//   the guardrails engine (src/acp/permissions.ts); auto-resolved decisions are
//   answered immediately, "ask" decisions are offered to the consumer with a
//   first-call-wins `resolve` callback, a timeout, and the agent's abort
//   signal.
// - Process hygiene: detached child in its own process group, SIGTERM →
//   SIGKILL escalation on close, and secret redaction on every surfaced string.

import { spawn, type ChildProcess } from "node:child_process";
import { readFileSync, statSync } from "node:fs";
import { Readable, Writable } from "node:stream";
import * as acp from "@agentclientprotocol/sdk";
import { DEFAULT_ACP_COMMAND, type GuardrailsConfig } from "../config";
import { formatBytes, guessMime, MAX_IMAGE_PROMPT_BYTES } from "../media";
import { redactSecrets, redactSecretsDeep } from "../redact";
import { CLI_VERSION } from "../version";
import { buildSafeAcpEnv } from "./env";
import { filterMcpServersByCapabilities } from "./mcp";
import { wrapCommandWithOsSandbox, type OsSandboxConfig } from "./sandbox";
import {
  evaluatePermissionRequest,
  evaluateReadOnlyPermission,
  extractPaths,
  formatPermissionPreview,
  isSupervisorEligible,
  pickPermissionOption,
  suggestRuleForRequest,
  type PermissionDecision,
  type PermissionEvalContext,
  type PermissionEvalInput,
  type PermissionRuleSpec,
} from "./permissions";

// ---------------------------------------------------------------------------
// Constants
// ---------------------------------------------------------------------------

/** JSON-RPC error code Antigravity uses for quota exhaustion. */
export const QUOTA_ERROR_CODE = -32003;

/** JSON-RPC error code Antigravity uses for "authentication required". */
const AUTH_REQUIRED_ERROR_CODE = -32000;

/** Default spawn command; NEVER extended with --dangerously-skip-permissions. */
const DEFAULT_COMMAND = [...DEFAULT_ACP_COMMAND];

/** Default ms to wait for the agent's `initialize` response. */
const DEFAULT_INITIALIZE_TIMEOUT_MS = 30_000;

/** Default ms to wait for a human permission decision (runtime.approvalTimeoutSec). */
const DEFAULT_PERMISSION_TIMEOUT_MS = 1_800_000;

/** Default ms to wait for the agent's prompt response after session/cancel. */
const DEFAULT_CANCEL_GRACE_MS = 5_000;

/** Default ms between SIGTERM and SIGKILL escalation on close(). */
const DEFAULT_KILL_GRACE_MS = 2_000;

/**
 * Default grace before a closed SDK connection is treated as "child still
 * alive but unreachable": stdout usually hits EOF a few ms before the child's
 * `exit` event lands, and the exit path must keep reporting the exit code.
 */
const DEFAULT_CONNECTION_CLOSE_GRACE_MS = 150;

/** Default size of the child stderr ring buffer. */
const DEFAULT_STDERR_TAIL_BYTES = 8_192;

/** Turn text that signals quota exhaustion in an otherwise normal end_turn. */
const QUOTA_TURN_TEXT_PATTERN =
  /RESOURCE_EXHAUSTED\s*\(code\s*429\)|⚠\s*RESOURCE_EXHAUSTED|resource has been exhausted \(e\.g\. check quota\)/i;

/**
 * Leading-line signature for geo-block / region restriction errors returned
 * as normal end-turn text (with or without a leading warning symbol or error
 * prefix). Anchored to the start of the first non-empty line so ordinary
 * assistant prose discussing geo-blocks does not false-positive.
 */
const GEO_BLOCK_TURN_TEXT_PATTERN =
  /^(?:(?:⚠️?|❌|✕)\s*)?(?:(?:\[[^\]]+\]|(?:[A-Za-z0-9_ ]*Error|FAILED_PRECONDITION|Turn\s+failed)(?:\s*\([^)]*\))?)\s*[:\-–—]?\s*)*(?:this\s+feature\s+is\s+not\s+available\s+in\s+your\s+(?:location|country|region)|user\s+location\s+is\s+not\s+supported(?:\s+for\s+(?:the\s+)?api\s+use)?)\b/i;

const GEO_BLOCK_MAX_TURN_CHARS = 500;

/**
 * Thought-level suffixes the real agent exposes as the separate
 * `thought_level` session config option (verified live against agy 1.5.30:
 * `models.availableModels[].modelId` is `<model>-<level>`, while
 * `session/set_config_option` takes `model` and `thought_level` separately).
 */
const THOUGHT_LEVEL_SUFFIXES = ["low", "medium", "high", "xhigh"] as const;

/** Session config ids understood by `session/set_config_option` on agy 1.5.30. */
const SESSION_CONFIG_IDS = ["model", "thought_level", "mode"] as const;
type SessionConfigId = (typeof SESSION_CONFIG_IDS)[number];

/** A `session/set_config_option` call derived from a hub model id. */
interface SessionConfigChange {
  configId: SessionConfigId;
  value: string;
}

/**
 * Splits a hub model id such as `gemini-4-hydrogen-low` into the
 * `session/set_config_option` calls the real agent expects:
 * `model=gemini-4-hydrogen` plus `thought_level=low`. An id without a known
 * suffix (`gemini-4-hydrogen`, `claude-opus-5-5`) yields only the `model`
 * change, so the agent's current thought level is left untouched.
 */
export function modelToSessionConfigChanges(model: string): SessionConfigChange[] {
  const trimmed = model.trim();
  const changes: SessionConfigChange[] = [];
  for (const level of THOUGHT_LEVEL_SUFFIXES) {
    const suffix = `-${level}`;
    if (trimmed.endsWith(suffix) && trimmed.length > suffix.length) {
      changes.push({ configId: "model", value: trimmed.slice(0, -suffix.length) });
      changes.push({ configId: "thought_level", value: level });
      return changes;
    }
  }
  changes.push({ configId: "model", value: trimmed });
  return changes;
}

/**
 * Extracts unique, trimmed, non-empty model IDs from an ACP `models` payload
 * (`{ availableModels: [{ modelId }] }` or string arrays).
 */
export function extractAvailableModelIds(models: unknown): string[] {
  let rawList: unknown[] | null = null;
  if (Array.isArray(models)) {
    rawList = models;
  } else if (models !== null && typeof models === "object") {
    const candidate = (models as { availableModels?: unknown }).availableModels;
    if (Array.isArray(candidate)) rawList = candidate;
  }
  if (rawList === null) return [];
  const seen = new Set<string>();
  const out: string[] = [];
  for (const item of rawList) {
    let rawId: unknown;
    if (typeof item === "string") {
      rawId = item;
    } else if (item !== null && typeof item === "object") {
      rawId = (item as { modelId?: unknown }).modelId;
    }
    if (typeof rawId !== "string") continue;
    const id = rawId.trim();
    if (id.length === 0 || seen.has(id)) continue;
    seen.add(id);
    out.push(id);
  }
  return out;
}

/** Message/data signature of quota errors (never matches a bare "429" number alone). */
const QUOTA_ERROR_PATTERN = /\b429\b|rate\s+limit|quota/i;

// ---------------------------------------------------------------------------
// Errors
// ---------------------------------------------------------------------------

/** Base error for every failure surfaced by the runner. */
export class AcpError extends Error {
  /** JSON-RPC error code when the failure came from a protocol error, else the exit code. */
  code?: number;
  /** JSON-RPC error data payload, when present. */
  data?: unknown;
  /** True when the failure is the result of a cancellation. */
  cancelled: boolean;
  /** True when the failure is a quota exhaustion. */
  isQuotaError: boolean;
  /** Redacted tail of the child's stderr, captured for diagnostics. */
  stderrTail?: string;

  constructor(
    message: string,
    options: {
      code?: number;
      data?: unknown;
      cancelled?: boolean;
      isQuotaError?: boolean;
      stderrTail?: string;
    } = {},
  ) {
    super(message);
    this.name = new.target.name;
    this.code = options.code;
    this.data = options.data;
    this.cancelled = options.cancelled ?? false;
    this.isQuotaError = options.isQuotaError ?? false;
    this.stderrTail = options.stderrTail;
  }
}

/** A prompt turn failed (agent error, cancellation, crash, or timeout). */
export class AcpTurnError extends AcpError {}

/** The turn failed because the agent's quota / rate limit is exhausted. */
export class AcpQuotaError extends AcpTurnError {
  constructor(message: string, options: { code?: number; data?: unknown; stderrTail?: string } = {}) {
    super(message, { ...options, isQuotaError: true });
  }
}

/**
 * Whether an unknown thrown value represents quota / rate-limit exhaustion.
 * Recognizes AcpQuotaError instances, JSON-RPC codes -32003 and 429, and the
 * "429" / "rate limit" / "quota" signatures in the message or error data.
 */
export function isQuotaErrorValue(err: unknown): boolean {
  if (err instanceof AcpQuotaError) return true;
  if (err instanceof AcpError) {
    if (err.isQuotaError) return true;
    return quotaSignatureMatch(err.code, err.message, err.data);
  }
  if (err instanceof acp.RequestError) {
    return quotaSignatureMatch(err.code, err.message, err.data);
  }
  if (typeof err === "object" && err !== null) {
    const candidate = err as { code?: unknown; message?: unknown; data?: unknown };
    return quotaSignatureMatch(
      candidate.code,
      typeof candidate.message === "string" ? candidate.message : undefined,
      candidate.data,
    );
  }
  return false;
}

/** Shared signature check for codes, messages, and JSON data payloads. */
function quotaSignatureMatch(code: unknown, message: string | undefined, data: unknown): boolean {
  if (code === QUOTA_ERROR_CODE || code === 429) return true;
  const haystack = `${message ?? ""}\n${safeStringify(data)}`;
  return QUOTA_ERROR_PATTERN.test(haystack);
}

/** Whether a session response advertised at least one config option. */
function hasAdvertisedConfigOptions(value: unknown): boolean {
  if (Array.isArray(value)) return value.length > 0;
  if (typeof value === "object" && value !== null) return Object.keys(value).length > 0;
  return false;
}

/** Whether a session response advertised models. */
function hasAdvertisedModels(value: unknown): boolean {
  if (typeof value !== "object" || value === null) return false;
  const available = (value as { availableModels?: unknown }).availableModels;
  if (Array.isArray(available)) return available.length > 0;
  return Object.keys(value).length > 0;
}

/**
 * Whether an error from `session/set_config_option` is a transient "Unknown model ID"
 * error that can happen while a cold ACP child is still loading its model catalog.
 */
function isTransientUnknownModelError(err: unknown): boolean {
  const message = err instanceof Error ? err.message : String(err);
  return /unknown\s+model\s+id/i.test(message);
}

/**
 * Whether an error from `session/new` or `session/load` is a transient
 * "Authentication required" error that can occur right after wake/cold boot.
 */
function isTransientAuthError(err: unknown): boolean {
  const message = err instanceof Error ? err.message : String(err);
  return /authentication\s+required/i.test(message);
}

/** Extracts advertised `model` option values from ACP `configOptions`. */
function extractConfigOptionModelValues(configOptions: unknown): string[] {
  if (!Array.isArray(configOptions)) return [];
  const out: string[] = [];
  for (const item of configOptions) {
    if (typeof item !== "object" || item === null) continue;
    const rec = item as { id?: unknown; category?: unknown; options?: unknown };
    if (rec.id !== "model" && rec.category !== "model") continue;
    if (!Array.isArray(rec.options)) continue;
    for (const opt of rec.options) {
      if (typeof opt !== "object" || opt === null) continue;
      const val = (opt as { value?: unknown }).value;
      if (typeof val === "string" && val.trim().length > 0) out.push(val.trim());
    }
  }
  return out;
}

/**
 * Decides how many cold-start retries to allow when `session/set_config_option`
 * returns "Unknown model ID". Retries when the model is actually advertised (the
 * live `agy` catalog race) or when no list was advertised yet; fails immediately
 * for genuinely unadvertised typos so invalid model configs stay fast.
 */
function modelUnknownRetryCount(
  requestedValue: string,
  fullModel: string,
  advertised: { configOptions?: unknown; models?: unknown } | undefined,
  maxDelays: number,
): number {
  if (maxDelays <= 0) return 0;
  const configValues = extractConfigOptionModelValues(advertised?.configOptions);
  const availableIds = extractAvailableModelIds(advertised?.models);
  if (configValues.length === 0 && availableIds.length === 0) {
    return 1;
  }
  if (
    configValues.includes(requestedValue) ||
    availableIds.includes(fullModel) ||
    availableIds.includes(requestedValue)
  ) {
    return maxDelays;
  }
  return 0;
}

/** Default backoff delays when retrying a transient cold-start Unknown model ID error (~17.5s total). */
export const DEFAULT_MODEL_APPLY_RETRY_DELAYS_MS: readonly number[] = [1_500, 3_000, 5_000, 8_000];

/**
 * Whether an error from `session/set_config_option` indicates the agent does
 * not support that method or config option (as opposed to rejecting a model ID).
 */
function isUnsupportedConfigOptionError(err: unknown): boolean {
  const code =
    err instanceof acp.RequestError || err instanceof AcpError
      ? err.code
      : typeof err === "object" && err !== null
        ? (err as { code?: unknown }).code
        : undefined;
  const message = err instanceof Error ? err.message : String(err);
  if (code === -32601) return true;
  if (/unknown\s+model|invalid\s+model/i.test(message)) return false;
  return /method not found|unknown config|unsupported config/i.test(message);
}

/** JSON.stringify that never throws and never yields "undefined". */
function safeStringify(value: unknown): string {
  if (value === undefined || value === null) return "";
  try {
    return JSON.stringify(value) ?? "";
  } catch {
    return "";
  }
}

/**
 * Whether a normal end-turn text actually reports quota exhaustion
 * (the Antigravity "RESOURCE_EXHAUSTED (code 429)" signature). A bare "429"
 * number in unrelated text does NOT match.
 */
export function isQuotaTurnText(text: string): boolean {
  return QUOTA_TURN_TEXT_PATTERN.test(text);
}

/**
 * Whether a normal end-turn text (or error string) reports a region /
 * geo-block restriction such as "This feature is not available in your
 * location" or "User location is not supported" (with or without leading `⚠`).
 */
export function isGeoBlockTurnText(text: string): boolean {
  const trimmed = text.trim();
  if (trimmed.length === 0 || trimmed.length > GEO_BLOCK_MAX_TURN_CHARS) return false;
  const firstLine = trimmed.split(/\r?\n/, 1)[0]?.trim() ?? "";
  if (firstLine.length === 0) return false;
  return GEO_BLOCK_TURN_TEXT_PATTERN.test(firstLine);
}

/** Whether an error value is an authentication-required failure (code -32000). */
export function isAuthRequiredError(err: unknown): boolean {
  const code =
    err instanceof AcpError || err instanceof acp.RequestError
      ? err.code
      : typeof err === "object" && err !== null
        ? (err as { code?: unknown }).code
        : undefined;
  return code === AUTH_REQUIRED_ERROR_CODE;
}

// ---------------------------------------------------------------------------
// Public types
// ---------------------------------------------------------------------------

/** Runner-side view of a tool call reported by the agent. */
export type AcpToolCallInfo = {
  toolCallId: string;
  name?: string | null;
  kind?: string | null;
  title?: string | null;
  status?: string | null;
  rawInput?: unknown;
  /** Absolute paths from locations plus path-like strings found in rawInput. */
  paths: string[];
};

/** Runner-side view of one permission option offered by the agent. */
export type AcpPermissionOptionView = { optionId: string; name: string; kind: string };

/** Whether a permission request is a tool approval or an agent user-question. */
export type AcpPermissionKind = "tool" | "question";

/** Events streamed by sendPrompt through SendPromptOptions.onEvent. */
export type AcpTurnEvent =
  | { type: "text_delta"; sessionId: string; text: string }
  | { type: "text_reset"; sessionId: string; text: string }
  | { type: "thought"; sessionId: string }
  | { type: "tool_call"; sessionId: string; toolCall: AcpToolCallInfo; update: "tool_call" | "tool_call_update" }
  | { type: "usage"; sessionId: string; used?: number; size?: number; turnUsage?: unknown; source: "usage_update" | "prompt_response" }
  | {
      type: "permission_request";
      sessionId: string;
      requestId: string | number | null;
      toolCallId: string;
      kind: AcpPermissionKind;
      title: string;
      preview: string;
      options: AcpPermissionOptionView[];
      decision: PermissionDecision;
      reason: string;
      /** Present when the policy decided without asking a human. */
      autoResolved?: "allow" | "deny";
      /** Present only when decision === "ask"; the first call wins, later calls return false. */
      resolve?: (decision: "allow" | "deny") => boolean;
    }
  | { type: "completed"; sessionId: string; stopReason: string; text: string; cancelled: boolean }
  | { type: "error"; sessionId: string; message: string; isQuotaError: boolean; code?: number };

/** Final result of one prompt turn. */
export interface AcpTurnResult {
  sessionId: string;
  stopReason: string;
  text: string;
  cancelled: boolean;
  /** Top-level `usage` object when the agent attached one to the prompt result. */
  usage?: unknown;
}

/** What the consumer's onPermissionRequest callback receives for "ask" decisions. */
export interface AcpPermissionRequest {
  sessionId: string;
  requestId: string | number | null;
  toolCallId: string;
  kind: AcpPermissionKind;
  title: string;
  preview: string;
  options: AcpPermissionOptionView[];
  reason: string;
  suggestedRule?: PermissionRuleSpec | null;
  /** True only in `auto` mode for grey-zone `ask` requests eligible for the AI supervisor. */
  supervisorEligible?: boolean;
  /** Aborts when the agent cancels or the connection closes. */
  signal: AbortSignal;
}

/** Options for one sendPrompt call. */
export interface SendPromptOptions {
  /** Abort → cooperative session/cancel (see runner behaviour notes). */
  signal?: AbortSignal;
  /** Event listener; exceptions thrown by it are swallowed, never break the turn. */
  onEvent?: (event: AcpTurnEvent) => void;
  /** Human decision callback for "ask" permission requests. */
  onPermissionRequest?: (request: AcpPermissionRequest) => Promise<"allow" | "deny"> | "allow" | "deny";
  /** Override for the runner-level permission timeout; on timeout the request is denied. */
  permissionTimeoutMs?: number;
}

/** One prompt content block (chat-ops spec §3.6): plain text or an image file path. */
export type PromptBlock = { type: "text"; text: string } | { type: "image"; path: string };

/** Options for startSession. */
export interface StartSessionOptions {
  /** Absolute working directory for the session. */
  cwd: string;
  /** Sent as `_meta.antigravity.systemPrompt.append` when the agent advertises it. */
  systemPromptAppend?: string;
  /** Extra absolute workspace roots for the session. */
  additionalDirectories?: string[];
  /**
   * Hub model id (e.g. `gemini-4-hydrogen-low`) applied through
   * `session/set_config_option` right after `session/new`; overrides the
   * runner-level default for this session only.
   */
  model?: string;
  /** Resolved ACP MCP servers to attach to the session (filtered by agent capabilities). */
  mcpServers?: acp.McpServer[];
}

/** Result of startSession / loadSession. */
export interface StartSessionResult {
  sessionId: string;
  /** Agent's `modes` block (`currentModeId`, `availableModes`). */
  modes?: unknown;
  /** Agent's `_meta` block (Antigravity puts the account `tier` here). */
  meta?: unknown;
  /** Agent's `models` block (`availableModels`, `currentModelId`) as reported by the agent. */
  models?: unknown;
  /**
   * Agent's `configOptions` (`model`, `thought_level`, `mode` selects). When a
   * model was applied this is the state AFTER `session/set_config_option`.
   */
  configOptions?: unknown;
  agentCapabilities: acp.AgentCapabilities;
  loadSessionSupported: boolean;
  systemPromptAppendSupported: boolean;
}

/** Minimal runner surface consumed by kanban/worker and hub/orchestrator. */
export interface AgentRunner {
  startSession(opts: StartSessionOptions): Promise<StartSessionResult>;
  loadSession(
    sessionId: string,
    cwd: string,
    opts?: { systemPromptAppend?: string; model?: string; mcpServers?: acp.McpServer[] },
  ): Promise<StartSessionResult>;
  sendPrompt(sessionId: string, prompt: string | PromptBlock[], opts?: SendPromptOptions): Promise<AcpTurnResult>;
  /** Optional live model switch on an active session via `session/set_config_option`. */
  setModel?(sessionId: string, model: string): Promise<{ applied: boolean; reason?: string } | void>;
  /** Optional session-scoped permission rule addition. */
  addSessionRule?(rule: PermissionRuleSpec): void;
  /** Optional session-scoped permission rule reset (called when a task ends). */
  clearSessionRules?(): void;
  /** Optional live guardrails update. */
  updateGuardrails?(guardrails: GuardrailsConfig): void;
  /** Optional live workspace root update (e.g. after worktree creation). */
  setWorkspaceRoot?(root: string): void;
  /** Optional live registered project paths update (used by `auto` mode fast-path). */
  updateProjectPaths?(paths: string[]): void;
  /** Optional live group sibling/umbrella read-only paths update. */
  updateGroupReadPaths?(paths: string[]): void;
  /** Optional live secret list update for redaction. */
  updateSecrets?(secrets: string[]): void;
  cancel(sessionId: string): Promise<void>;
  /** Best-effort ACP session/close when advertised; never throws. */
  closeSession(sessionId: string): Promise<void>;
  /** Idempotent; kills the whole process group. */
  close(): Promise<void>;
}

/** Constructor options for AgyAcpRunner. */
export interface AgyAcpRunnerOptions {
  /** Spawn command; default ["agy", "acp", "--stdio"] (never --dangerously-skip-permissions). */
  command?: string[];
  /** Sanitized environment for the child; default buildSafeAcpEnv(). */
  env?: Record<string, string>;
  /** Spawn cwd; default process.cwd(). */
  cwd?: string;
  /** Guardrails for the permission policy engine. REQUIRED. */
  guardrails: GuardrailsConfig;
  /**
   * Permission evaluation mode:
   * - `"guardrails"` (default): evaluate requests against guardrails + workspaceRoot.
   * - `"deny_all"`: unconditionally deny every inbound permission request
   *   (used for read-only helper runners such as supervisor, curator, reflector).
   * - `"read_only"`: allow in-workspace read/search/safe-read tools only; deny
   *   shell, writes, outside paths, and anything else (used for judge).
   */
  permissionPolicy?: "guardrails" | "deny_all" | "read_only";
  /** Absolute workspace root used by the policy engine. */
  workspaceRoot?: string;
  /** Registered project roots (from `config.projects[].paths`); used in `auto` mode fast-path only. */
  projectPaths?: string[];
  /** Read-only sibling project roots and shared parent umbrella directory for grouped projects. */
  groupReadPaths?: string[];
  /** Extra allowed temp/scratch roots for `auto` mode. */
  scratchPaths?: string[];
  /** Hub home directory (e.g. `~/.herald`) used for guardrail self-protection. */
  hubHomeDir?: string;
  /**
   * Default hub model id for every session (e.g. `gemini-4-hydrogen-low`),
   * applied via `session/set_config_option`. Omit to leave the agy CLI
   * default in effect. `_meta.antigravity.model` is NOT used: the real agent
   * ignores it (verified live against agy 1.5.30).
   */
  model?: string;
  /** Secret values redacted from previews, error messages, and stderr tails. */
  secretValues?: string[];
  /** clientInfo sent during initialize; default { name: "herald", version: CLI_VERSION }. */
  clientInfo?: { name: string; version: string };
  /** Default 30000 ms for the initialize handshake. */
  initializeTimeoutMs?: number;
  /** Default 1800000 ms for human permission decisions. */
  permissionTimeoutMs?: number;
  /** Default 5000 ms to wait for the agent's response after session/cancel. */
  cancelGraceMs?: number;
  /** Default 2000 ms between SIGTERM and SIGKILL escalation. */
  killGraceMs?: number;
  /** Default 150 ms before a closed connection fails turns when the child is still alive. */
  connectionCloseGraceMs?: number;
  /** Backoff delays (ms) for retrying cold-start `Unknown model ID` errors on session start/load. */
  modelApplyRetryDelaysMs?: readonly number[];
  /** Backoff delays (ms) for retrying transient `Authentication required` errors on session start/load. */
  authRetryDelaysMs?: readonly number[];
  /** Default 8192-byte stderr ring buffer. */
  stderrTailBytes?: number;
  /** Diagnostics label; default "agy-acp". */
  name?: string;
  /** Optional OS-level process sandbox wrapping the spawned ACP child. */
  sandbox?: OsSandboxConfig;
  /** Optional callback for redacted non-fatal warnings (e.g. skipped MCP servers). */
  onWarning?: (msg: string) => void;
}

// ---------------------------------------------------------------------------
// Small async helpers
// ---------------------------------------------------------------------------

/** Minimal deferred promise. */
interface Deferred<T> {
  promise: Promise<T>;
  resolve: (value: T) => void;
  reject: (reason: unknown) => void;
}

function createDeferred<T>(): Deferred<T> {
  let resolve!: (value: T) => void;
  let reject!: (reason: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

/** Rejects with `error` when `promise` does not settle within `ms`. */
function withTimeout<T>(promise: Promise<T>, ms: number, error: AcpError): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const timer = setTimeout(() => reject(error), ms);
    promise.then(
      (value) => {
        clearTimeout(timer);
        resolve(value);
      },
      (err) => {
        clearTimeout(timer);
        reject(err);
      },
    );
  });
}

/** Resolves when the child exits, or after `ms` as a bounded fallback. */
function waitForExit(child: ChildProcess, ms: number): Promise<void> {
  if (child.exitCode !== null || child.signalCode !== null) return Promise.resolve();
  return new Promise((resolve) => {
    const timer = setTimeout(resolve, ms);
    child.once("exit", () => {
      clearTimeout(timer);
      resolve();
    });
  });
}

/** Reads a nested property path, returning undefined for non-object hops. */
function readPath(source: unknown, ...keys: string[]): unknown {
  let current: unknown = source;
  for (const key of keys) {
    if (typeof current !== "object" || current === null) return undefined;
    current = (current as Record<string, unknown>)[key];
  }
  return current;
}

/** Returns a trimmed non-empty string, or undefined. */
function readNonEmptyString(value: unknown): string | undefined {
  if (typeof value !== "string") return undefined;
  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed : undefined;
}

/** Whether a session/update `_meta` block explicitly signals a turn retry or buffer reset. */
function hasExplicitResetMeta(meta: unknown): boolean {
  const hasFlag = (candidate: unknown): boolean => {
    if (typeof candidate !== "object" || candidate === null) return false;
    const rec = candidate as Record<string, unknown>;
    return rec.reset === true || rec.replace === true || rec.retry === true;
  };
  return hasFlag(meta) || hasFlag(readPath(meta, "antigravity"));
}

/** Extracts plain text from an ACP string, ContentBlock, or ContentBlock[] payload. */
function extractTextFromContent(content: unknown): string | undefined {
  if (typeof content === "string") return content;
  if (Array.isArray(content)) {
    const parts: string[] = [];
    for (const item of content) {
      if (typeof item === "string") {
        parts.push(item);
      } else if (typeof item === "object" && item !== null) {
        const rec = item as { type?: unknown; text?: unknown };
        if ((rec.type === undefined || rec.type === "text") && typeof rec.text === "string") {
          parts.push(rec.text);
        }
      }
    }
    return parts.length > 0 ? parts.join("") : undefined;
  }
  if (typeof content === "object" && content !== null) {
    const rec = content as { type?: unknown; text?: unknown; content?: unknown };
    if (typeof rec.text === "string" && (rec.type === undefined || rec.type === "text")) {
      return rec.text;
    }
    if (rec.content !== undefined) {
      return extractTextFromContent(rec.content);
    }
  }
  return undefined;
}

/**
 * Extracts authoritative final text from a `session/prompt` response when the
 * agent attaches one (either directly on the response or under `_meta`).
 */
function extractPromptResponseText(response: acp.PromptResponse): string | undefined {
  const loose = response as acp.PromptResponse & {
    text?: unknown;
    content?: unknown;
    message?: unknown;
  };
  const candidates: unknown[] = [
    loose.text,
    loose.content,
    loose.message,
    readPath(response._meta, "antigravity", "finalText"),
    readPath(response._meta, "antigravity", "text"),
    readPath(response._meta, "finalText"),
    readPath(response._meta, "text"),
  ];
  for (const candidate of candidates) {
    const extracted = extractTextFromContent(candidate);
    if (extracted !== undefined && extracted.length > 0) return extracted;
  }
  return undefined;
}

// ---------------------------------------------------------------------------
// Internal turn state
// ---------------------------------------------------------------------------

/** Bookkeeping for one in-flight prompt turn. */
interface ActiveTurn {
  sessionId: string;
  text: string;
  /** `messageId` of the current `agent_message_chunk` attempt, when advertised. */
  activeMessageId?: string;
  /** True after a tool_call/tool_call_update arrives since the last text chunk. */
  sawToolCallSinceText: boolean;
  /** Offset in `turn.text` where the current assistant message attempt started. */
  currentStepStartIndex: number;
  /** True right after a full reset so inter-step leading newlines are stripped once. */
  trimLeadingNewlinesOnNextChunk: boolean;
  settled: boolean;
  cancelRequested: boolean;
  onEvent?: (event: AcpTurnEvent) => void;
  onPermissionRequest?: SendPromptOptions["onPermissionRequest"];
  permissionTimeoutMs: number;
  signal?: AbortSignal;
  abortListener?: () => void;
  cancelTimer?: ReturnType<typeof setTimeout>;
  resolve?: (result: AcpTurnResult) => void;
  reject?: (err: AcpError) => void;
}

/** Exit information captured when the child process terminates. */
interface ExitInfo {
  code: number | null;
  signal: string | null;
}

/** How long a turn failure waits for child exit info before mapping as-is. */
const EXIT_INFO_WAIT_MS = 1_000;

/** Matches the SDK's generic rejection when the ACP stream/connection ends. */
function isConnectionClosedError(err: unknown): boolean {
  return err instanceof Error && /connection closed/i.test(err.message);
}

/**
 * Converts the public prompt form into wire content blocks (chat-ops spec
 * §3.6): a string stays a single text block; text blocks pass through; an
 * image path is read synchronously, size-checked against
 * MAX_IMAGE_PROMPT_BYTES and base64-encoded into an ACP `ImageContent` whose
 * mimeType comes from the file extension. Throws AcpError (missing file,
 * oversized image) BEFORE any request is sent.
 */
function toPromptContent(prompt: string | PromptBlock[]): acp.ContentBlock[] {
  if (typeof prompt === "string") {
    return [{ type: "text", text: prompt }];
  }
  return prompt.map((block): acp.ContentBlock => {
    if (block.type === "text") {
      return { type: "text", text: block.text };
    }
    // Size first, by stat: an oversized image is refused without reading its
    // bytes into memory (a 5 MB cap is pointless behind a multi-GB read).
    let size: number;
    try {
      const stats = statSync(block.path);
      // A FIFO or device stats as 0 bytes and would be read without bound.
      if (!stats.isFile()) {
        throw new AcpError(`Image attachment is not a regular file: ${block.path}`);
      }
      size = stats.size;
    } catch (err) {
      if (err instanceof AcpError) throw err;
      throw new AcpError(`Image attachment not found: ${block.path}`);
    }
    if (size > MAX_IMAGE_PROMPT_BYTES) {
      throw new AcpError(
        `Image ${block.path} is ${formatBytes(size)}; the limit for image prompts is 5 MB`,
      );
    }
    let bytes: Buffer;
    try {
      bytes = readFileSync(block.path);
    } catch {
      throw new AcpError(`Image attachment not found: ${block.path}`);
    }
    if (bytes.byteLength > MAX_IMAGE_PROMPT_BYTES) {
      // The file grew between stat and read: the byte count is what leaves the process.
      throw new AcpError(
        `Image ${block.path} is ${formatBytes(bytes.byteLength)}; the limit for image prompts is 5 MB`,
      );
    }
    // The SDK's ContentBlock adds the "image" discriminator to ImageContent.
    const image: acp.ContentBlock = {
      type: "image",
      data: bytes.toString("base64"),
      mimeType: guessMime(block.path),
    };
    return image;
  });
}

// ---------------------------------------------------------------------------
// AgyAcpRunner
// ---------------------------------------------------------------------------

/** One ACP child process (`agy acp --stdio` or a test mock) with session API. */
export class AgyAcpRunner implements AgentRunner {
  private readonly options: AgyAcpRunnerOptions;
  private guardrails: GuardrailsConfig;
  private workspaceRoot: string | undefined;
  private projectPaths: string[];
  private groupReadPaths: string[];
  private readonly scratchPaths: string[] | undefined;
  private readonly hubHomeDir: string | undefined;
  private sessionRules: PermissionRuleSpec[] = [];
  private secrets: string[];
  private readonly killGraceMs: number;
  private readonly cancelGraceMs: number;
  private readonly stderrTailBytes: number;

  private child: ChildProcess | undefined;
  private conn: acp.ClientConnection | undefined;
  private agent: acp.ClientContext | undefined;
  private agentCapabilities: acp.AgentCapabilities | undefined;
  private exitInfo: ExitInfo | undefined;
  private readonly exitWaiters: Array<() => void> = [];
  private stderrRaw = "";
  private readonly turns = new Map<string, ActiveTurn>();
  private readonly sessionModelMeta = new Map<string, { configOptions?: unknown; models?: unknown }>();
  private startPromise: Promise<acp.ClientContext> | undefined;
  private startDeferred: Deferred<acp.ClientContext> | undefined;
  private isClosedFlag = false;
  private closeStarted = false;
  private readonly closedDeferred = createDeferred<void>();

  /** Resolves once the child has exited or the runner was closed. */
  readonly closed: Promise<void> = this.closedDeferred.promise;

  constructor(options: AgyAcpRunnerOptions) {
    this.options = options;
    this.guardrails = options.guardrails;
    this.workspaceRoot = options.workspaceRoot;
    this.projectPaths = options.projectPaths ? [...options.projectPaths] : [];
    this.groupReadPaths = options.groupReadPaths ? [...options.groupReadPaths] : [];
    this.scratchPaths = options.scratchPaths ? [...options.scratchPaths] : undefined;
    this.hubHomeDir = options.hubHomeDir;
    this.secrets = options.secretValues ? [...options.secretValues] : [];
    this.killGraceMs = options.killGraceMs ?? DEFAULT_KILL_GRACE_MS;
    this.cancelGraceMs = options.cancelGraceMs ?? DEFAULT_CANCEL_GRACE_MS;
    this.stderrTailBytes = options.stderrTailBytes ?? DEFAULT_STDERR_TAIL_BYTES;
  }

  // -------------------------------------------------------------------------
  // Diagnostics
  // -------------------------------------------------------------------------

  /** Child pid once spawned. */
  get pid(): number | undefined {
    return this.child?.pid;
  }

  /** Whether the runner is closed (explicitly or because the child exited). */
  get isClosed(): boolean {
    return this.isClosedFlag;
  }

  /** Redacted tail of the child's stderr (ring buffer of stderrTailBytes). */
  get stderrTail(): string {
    return redactSecrets(this.stderrRaw, this.secrets);
  }

  // -------------------------------------------------------------------------
  // Sessions
  // -------------------------------------------------------------------------

  /** Creates a new agent session (spawns and initializes on first use). */
  async startSession(opts: StartSessionOptions): Promise<StartSessionResult> {
    this.assertOpen();
    const agent = await this.ensureConnection();
    const capabilities = this.agentCapabilities ?? {};
    const mcpServers = filterMcpServersByCapabilities(
      opts.mcpServers ?? [],
      capabilities,
      (msg) => this.emitWarning(msg),
    );
    const appendSupported = this.systemPromptAppendSupported();
    const params: acp.NewSessionRequest = { cwd: opts.cwd, mcpServers };
    if (opts.additionalDirectories !== undefined && opts.additionalDirectories.length > 0) {
      params.additionalDirectories = [...opts.additionalDirectories];
    }
    if (opts.systemPromptAppend !== undefined && appendSupported) {
      params._meta = { antigravity: { systemPrompt: { append: opts.systemPromptAppend } } };
    }
    try {
      const response = await this.requestSessionWithAuthRetry(() =>
        agent.request(acp.methods.agent.session.new, params),
      );
      // The real agent reports `models`/`configOptions` on session/new but
      // ignores `_meta.antigravity.model`; the hub model is applied through
      // session/set_config_option, whose response carries the new state.
      const advertisedConfigOptions = readPath(response, "configOptions");
      const advertisedModels = readPath(response, "models");
      const advertised = { configOptions: advertisedConfigOptions, models: advertisedModels };
      this.sessionModelMeta.set(response.sessionId, advertised);
      const applied = await this.applyModel(agent, response.sessionId, opts.model, advertised, {
        retryTransient: true,
      });
      return {
        sessionId: response.sessionId,
        modes: response.modes ?? undefined,
        meta: response._meta ?? undefined,
        models: advertisedModels,
        configOptions: applied.configOptions ?? advertisedConfigOptions,
        agentCapabilities: capabilities,
        loadSessionSupported: capabilities.loadSession === true,
        systemPromptAppendSupported: appendSupported,
      };
    } catch (err) {
      throw this.wrapAgentError(err);
    }
  }

  private async requestSessionWithAuthRetry<T>(fn: () => Promise<T>): Promise<T> {
    const delays = this.options.authRetryDelaysMs ?? [1_500, 3_000];
    let attempt = 0;
    while (true) {
      try {
        return await fn();
      } catch (err) {
        if (attempt >= delays.length || !isTransientAuthError(err)) {
          throw err;
        }
        const delayMs = delays[attempt] ?? 1_500;
        attempt += 1;
        const stillOpen = await this.sleepWhileOpen(delayMs);
        if (!stillOpen) throw err;
      }
    }
  }

  /** Resumes an existing agent session; requires the loadSession capability. */
  async loadSession(
    sessionId: string,
    cwd: string,
    opts: { systemPromptAppend?: string; model?: string; mcpServers?: acp.McpServer[] } = {},
  ): Promise<StartSessionResult> {
    this.assertOpen();
    const agent = await this.ensureConnection();
    const capabilities = this.agentCapabilities ?? {};
    if (capabilities.loadSession !== true) {
      throw new AcpError("Agent does not support session/load");
    }
    const mcpServers = filterMcpServersByCapabilities(
      opts.mcpServers ?? [],
      capabilities,
      (msg) => this.emitWarning(msg),
    );
    const appendSupported = this.systemPromptAppendSupported();
    const params: acp.LoadSessionRequest = { sessionId, cwd, mcpServers };
    // Only pass the append text when explicitly requested: re-sending a
    // different append stacks system-prompt fragments on the agent side.
    if (opts.systemPromptAppend !== undefined && appendSupported) {
      params._meta = { antigravity: { systemPrompt: { append: opts.systemPromptAppend } } };
    }
    try {
      // NOTE: the real agent replays the stored conversation as
      // `session/update` notifications BEFORE answering session/load. No turn
      // is registered at this point, so handleSessionUpdate drops them.
      const response = (await this.requestSessionWithAuthRetry(() =>
        agent.request(acp.methods.agent.session.load, params),
      )) as acp.LoadSessionResponse & {
        models?: unknown;
        configOptions?: unknown;
        modes?: unknown;
        _meta?: unknown;
      };
      const advertised = { configOptions: response.configOptions, models: response.models };
      this.sessionModelMeta.set(sessionId, advertised);
      const applied = await this.applyModel(agent, sessionId, opts.model, advertised, {
        retryTransient: true,
      });
      return {
        sessionId,
        modes: response.modes ?? undefined,
        meta: response._meta ?? undefined,
        models: response.models,
        configOptions: applied.configOptions ?? response.configOptions,
        agentCapabilities: capabilities,
        loadSessionSupported: true,
        systemPromptAppendSupported: appendSupported,
      };
    } catch (err) {
      throw this.wrapAgentError(err);
    }
  }

  /**
   * Switches the model of an active session via `session/set_config_option`.
   * Rejects with a redacted AcpError if the agent refuses the model ID.
   * Returns `{ applied: false, reason }` when the backend omits
   * `configOptions`/`models` or reports `session/set_config_option` unsupported.
   */
  async setModel(sessionId: string, model: string): Promise<{ applied: boolean; reason?: string }> {
    this.assertOpen();
    const trimmed = model.trim();
    if (trimmed.length === 0) {
      throw new AcpError("Model ID must not be empty");
    }
    const agent = await this.ensureConnection();
    try {
      const result = await this.applyModel(agent, sessionId, trimmed, this.sessionModelMeta.get(sessionId));
      if (!result.applied) {
        return { applied: false, reason: this.redact(result.reason ?? "model switch not applied") };
      }
      return { applied: true };
    } catch (err) {
      throw this.wrapAgentError(err);
    }
  }

  /**
   * Applies the hub model (session-level override, else runner default) via
   * `session/set_config_option`. Returns `{ applied, configOptions, reason }`.
   * Non-agy ACP backends that omit `configOptions`/`models` or do not support
   * `session/set_config_option` log a redacted warning instead of crashing.
   * When `configOptions` or `models` are advertised and the agent explicitly
   * rejects the model ID (e.g. JSON-RPC -32602 "Unknown model ID"), the error
   * propagates so the session fails instead of silently running another model.
   */
  private async sleepWhileOpen(ms: number): Promise<boolean> {
    if (this.isClosedFlag) return false;
    await new Promise<void>((resolve) => {
      const timer = setTimeout(() => {
        resolve();
      }, ms);
      void this.closed.then(() => {
        clearTimeout(timer);
        resolve();
      });
    });
    return !this.isClosedFlag;
  }

  private async applyModel(
    agent: acp.ClientContext,
    sessionId: string,
    sessionModel: string | undefined,
    advertised?: { configOptions?: unknown; models?: unknown },
    opts?: { retryTransient?: boolean },
  ): Promise<{ applied: boolean; configOptions?: unknown; reason?: string }> {
    const model = sessionModel ?? this.options.model;
    if (model === undefined || model.trim().length === 0) {
      return { applied: false, reason: "empty model ID" };
    }
    if (
      advertised !== undefined &&
      !hasAdvertisedConfigOptions(advertised.configOptions) &&
      !hasAdvertisedModels(advertised.models)
    ) {
      const reason = `ACP agent did not advertise configOptions or models; skipping model selection "${model}"`;
      this.emitWarning(reason);
      return { applied: false, reason };
    }
    const retryDelays =
      opts?.retryTransient === true
        ? (this.options.modelApplyRetryDelaysMs ?? DEFAULT_MODEL_APPLY_RETRY_DELAYS_MS)
        : [];
    let configOptions: unknown;
    for (const change of modelToSessionConfigChanges(model)) {
      const maxRetries =
        change.configId === "model"
          ? modelUnknownRetryCount(change.value, model.trim(), advertised, retryDelays.length)
          : 0;
      let attempt = 0;
      for (;;) {
        try {
          const response = (await agent.request(acp.methods.agent.session.setConfigOption, {
            sessionId,
            configId: change.configId,
            value: change.value,
          } satisfies acp.SetSessionConfigOptionRequest)) as acp.SetSessionConfigOptionResponse;
          if (response && typeof response === "object" && "configOptions" in response) {
            configOptions = readPath(response, "configOptions") ?? configOptions;
          }
          break;
        } catch (err) {
          if (isUnsupportedConfigOptionError(err)) {
            const detail = err instanceof Error ? err.message : String(err);
            const reason = `ACP agent does not support session/set_config_option (${change.configId}): ${detail}`;
            this.emitWarning(reason);
            return { applied: false, configOptions, reason };
          }
          if (attempt < maxRetries && isTransientUnknownModelError(err)) {
            const delayMs = retryDelays[attempt] ?? 1_500;
            attempt += 1;
            const stillOpen = await this.sleepWhileOpen(delayMs);
            if (!stillOpen) throw err;
            continue;
          }
          throw err;
        }
      }
    }
    return { applied: true, configOptions };
  }

  /** Best-effort ACP session/close when the agent advertises it; never throws. */
  async closeSession(sessionId: string): Promise<void> {
    this.sessionModelMeta.delete(sessionId);
    const capabilities = this.agentCapabilities;
    if (!capabilities || !capabilities.sessionCapabilities?.close) return;
    try {
      await this.agent?.request(acp.methods.agent.session.close, { sessionId });
    } catch {
      // Closing a session is best-effort; ignore protocol and shutdown errors.
    }
  }

  // -------------------------------------------------------------------------
  // Prompt turns
  // -------------------------------------------------------------------------

  /** Sends one prompt turn; exactly one turn may be active per session. */
  async sendPrompt(
    sessionId: string,
    prompt: string | PromptBlock[],
    opts: SendPromptOptions = {},
  ): Promise<AcpTurnResult> {
    this.assertOpen();
    const agent = await this.ensureConnection();
    if (this.turns.has(sessionId)) {
      throw new AcpError(`A turn is already active for session ${sessionId}`);
    }
    // Convert to wire content BEFORE registering the turn (spec §3.6): a
    // failed image read must leave the turn map clean and issue no request.
    const content = toPromptContent(prompt);

    const turn: ActiveTurn = {
      sessionId,
      text: "",
      sawToolCallSinceText: false,
      currentStepStartIndex: 0,
      trimLeadingNewlinesOnNextChunk: false,
      settled: false,
      cancelRequested: false,
      onEvent: opts.onEvent,
      onPermissionRequest: opts.onPermissionRequest,
      permissionTimeoutMs: opts.permissionTimeoutMs ?? this.options.permissionTimeoutMs ?? DEFAULT_PERMISSION_TIMEOUT_MS,
    };
    this.turns.set(sessionId, turn);

    if (opts.signal) {
      turn.signal = opts.signal;
      if (opts.signal.aborted) {
        turn.cancelRequested = true;
      } else {
        turn.abortListener = () => this.handleAbortSignal(turn);
        opts.signal.addEventListener("abort", turn.abortListener, { once: true });
      }
    }

    try {
      return await new Promise<AcpTurnResult>((resolve, reject) => {
        turn.resolve = resolve;
        turn.reject = reject;
        agent
          .request(acp.methods.agent.session.prompt, {
            sessionId,
            prompt: content,
          })
          .then(
            (response) => this.completeTurnFromResponse(turn, response),
            (err) => this.failTurnFromRequest(turn, err),
          );
        if (turn.cancelRequested) {
          // The caller's signal was already aborted before the turn started:
          // cancel cooperatively now instead of letting the prompt run.
          this.handleAbortSignal(turn);
        }
      });
    } finally {
      this.cleanupTurn(turn);
    }
  }

  /**
   * Cooperatively cancels the active turn via `session/cancel`. No-op when the
   * connection is down or the session has no active turn.
   */
  async cancel(sessionId: string): Promise<void> {
    const agent = this.agent;
    if (!agent || !this.turns.has(sessionId)) return;
    try {
      await agent.notify(acp.methods.agent.session.cancel, { sessionId });
    } catch {
      // Cancellation is best-effort; the abort path settles the turn anyway.
    }
  }

  /** Adds a session-scoped permission rule (deduplicated). */
  addSessionRule(rule: PermissionRuleSpec): void {
    const key = JSON.stringify(rule);
    if (this.sessionRules.some((existing) => JSON.stringify(existing) === key)) return;
    this.sessionRules.push(rule);
  }

  /** Clears all session-scoped permission rules (called when a task finishes/fails/cancels). */
  clearSessionRules(): void {
    this.sessionRules = [];
  }

  /** Replaces active guardrails for subsequent permission evaluations. */
  updateGuardrails(guardrails: GuardrailsConfig): void {
    this.guardrails = guardrails;
  }

  /** Updates the workspace root used for permission boundary checks. */
  setWorkspaceRoot(root: string): void {
    this.workspaceRoot = root;
  }

  /** Replaces registered project roots used by `auto` mode fast-path checks. */
  updateProjectPaths(paths: string[]): void {
    this.projectPaths = [...paths];
  }

  /** Replaces group sibling/umbrella read-only paths for subsequent permission evaluations. */
  updateGroupReadPaths(paths: string[]): void {
    this.groupReadPaths = [...paths];
  }

  /** Replaces the secret values redacted from previews, errors, and logs. */
  updateSecrets(secrets: string[]): void {
    this.secrets = [...secrets];
  }

  // -------------------------------------------------------------------------
  // Lifecycle
  // -------------------------------------------------------------------------

  /**
   * Closes the SDK connection, kills the child's whole process group
   * (SIGTERM, escalating to SIGKILL after killGraceMs), and resolves `closed`.
   * Idempotent; later startSession/sendPrompt calls reject with "Runner is closed".
   */
  async close(): Promise<void> {
    if (this.closeStarted) return this.closed;
    this.closeStarted = true;
    this.isClosedFlag = true;
    this.startPromise = undefined;
    this.sessionRules = [];

    try {
      this.conn?.close();
    } catch {
      // Already closed or never connected.
    }

    await this.terminateChild(this.killGraceMs);

    const turns = [...this.turns.values()];
    this.turns.clear();
    this.sessionModelMeta.clear();
    for (const turn of turns) {
      this.settleTurn(turn, () => {
        turn.reject?.(new AcpError("Runner is closed"));
      });
    }
    this.closedDeferred.resolve();
  }

  /**
   * Kills the child's whole process group: SIGTERM, escalating to SIGKILL
   * after `graceMs` (a hung or SIGTERM-ignoring child cannot outlive the
   * escalation), then waits at most 2 s more for the exit event. Children
   * spawned `detached` own their group, so grandchildren die with them.
   */
  private async terminateChild(graceMs: number): Promise<void> {
    const child = this.child;
    const pid = child?.pid;
    if (!child) return;
    if (pid === undefined || child.exitCode !== null || child.signalCode !== null) {
      await waitForExit(child, graceMs);
      return;
    }
    // Negative pid targets the whole process group (the child was spawned
    // detached, and any grandchildren share its group).
    try {
      process.kill(-pid, "SIGTERM");
    } catch {
      try {
        child.kill("SIGTERM");
      } catch {
        // Process already gone.
      }
    }
    await waitForExit(child, graceMs);
    if (child.exitCode === null && child.signalCode === null) {
      try {
        process.kill(-pid, "SIGKILL");
      } catch {
        try {
          child.kill("SIGKILL");
        } catch {
          // Process already gone.
        }
      }
      await waitForExit(child, 2_000);
    }
  }

  // -------------------------------------------------------------------------
  // Connection setup
  // -------------------------------------------------------------------------

  /** Returns the agent context, spawning + initializing on first use. */
  private ensureConnection(): Promise<acp.ClientContext> {
    this.assertOpen();
    if (!this.startPromise) {
      this.startDeferred = createDeferred<acp.ClientContext>();
      this.startPromise = this.startDeferred.promise;
      void this.spawnAndInitialize(this.startDeferred);
    }
    return this.startPromise;
  }

  /** Spawns the child, connects the ACP client, and runs the initialize handshake. */
  private async spawnAndInitialize(deferred: Deferred<acp.ClientContext>): Promise<void> {
    const rawCommand = this.options.command ?? DEFAULT_COMMAND;
    let command = rawCommand;
    if (this.options.sandbox?.mode === "os") {
      const wrapped = wrapCommandWithOsSandbox(rawCommand, this.options.sandbox);
      if (wrapped.warning) {
        this.options.onWarning?.(redactSecrets(wrapped.warning, this.options.secretValues ?? []));
      }
      command = wrapped.command;
    }
    try {
      const child = spawn(command[0]!, command.slice(1), {
        detached: true,
        stdio: ["pipe", "pipe", "pipe"],
        env: this.options.env ?? buildSafeAcpEnv(),
        cwd: this.options.cwd ?? process.cwd(),
      });
      this.child = child;
      child.on("error", (err: Error) => this.handleSpawnError(command[0]!, err));
      child.on("exit", (code: number | null, signal: NodeJS.Signals | null) => this.handleChildExit(code, signal));
      child.stderr?.on("data", (chunk: Buffer | string) => this.appendStderr(chunk));

      const stream = acp.ndJsonStream(
        Writable.toWeb(child.stdin!) as WritableStream<Uint8Array>,
        Readable.toWeb(child.stdout!) as ReadableStream<Uint8Array>,
      );
      const conn = acp
        .client({ name: this.options.name ?? "agy-acp" })
        .onRequest(acp.methods.client.session.requestPermission, (ctx) => this.handlePermissionRequest(ctx))
        .onNotification(acp.methods.client.session.update, (ctx) => this.handleSessionUpdate(ctx))
        .connect(stream);
      this.conn = conn;
      // The SDK connection can close while the child is still alive (stdout
      // EOF, an internal stream error). Without this hook in-flight turns
      // would wait forever for responses that can never arrive.
      void conn.closed.then(
        () => this.handleConnectionClosed(undefined),
        (err: unknown) => this.handleConnectionClosed(err),
      );

      const initializeTimeoutMs = this.options.initializeTimeoutMs ?? DEFAULT_INITIALIZE_TIMEOUT_MS;
      const clientInfo = this.options.clientInfo ?? { name: "herald", version: CLI_VERSION };
      const request = this.agentlessInitialize(conn.agent, clientInfo);
      const response = await withTimeout(
        request,
        initializeTimeoutMs,
        new AcpError(`ACP agent did not respond to initialize within ${initializeTimeoutMs} ms`, {
          stderrTail: this.stderrTail,
        }),
      );
      if (response.protocolVersion !== 1) {
        throw new AcpError(`ACP agent reported unsupported protocol version ${response.protocolVersion}`, {
          stderrTail: this.stderrTail,
        });
      }
      this.agentCapabilities = response.agentCapabilities ?? {};
      this.agent = conn.agent;
      deferred.resolve(conn.agent);
    } catch (err) {
      const acpErr =
        err instanceof AcpError
          ? err
          : new AcpError(this.describeFailure(err instanceof Error ? err.message : String(err)), {
              stderrTail: this.stderrTail,
            });
      deferred.reject(acpErr);
      await this.close();
    }
  }

  /** Sends the initialize request with the hub's client capabilities. */
  private agentlessInitialize(
    agent: acp.ClientContext,
    clientInfo: { name: string; version: string },
  ): Promise<acp.InitializeResponse> {
    const params: acp.InitializeRequest = {
      protocolVersion: acp.PROTOCOL_VERSION,
      clientCapabilities: { fs: { readTextFile: false, writeTextFile: false }, terminal: false },
      clientInfo,
    };
    return agent.request(acp.methods.agent.initialize, params);
  }

  // -------------------------------------------------------------------------
  // Child process events
  // -------------------------------------------------------------------------

  /** Spawn failure (e.g. ENOENT): surface a redacted spawn error and shut down. */
  private handleSpawnError(command: string, err: Error): void {
    this.exitInfo = undefined;
    this.isClosedFlag = true;
    try {
      this.conn?.close();
    } catch {
      // Nothing to tear down.
    }
    const error = new AcpError(this.redact(`Failed to spawn ${command}: ${err.message}`), {
      stderrTail: this.stderrTail,
    });
    this.failAllTurns(error);
    this.startDeferred?.reject(error);
    this.closedDeferred.resolve();
  }

  /** Child exit: close the connection and fail all in-flight turns. */
  private handleChildExit(code: number | null, signal: NodeJS.Signals | null): void {
    this.exitInfo = { code, signal: signal ?? null };
    this.isClosedFlag = true;
    this.startPromise = undefined;
    try {
      this.conn?.close();
    } catch {
      // Nothing to tear down.
    }
    this.failAllTurns(this.buildExitError());
    this.startDeferred?.reject(this.buildExitError());
    this.closedDeferred.resolve();
    // Release any turn failures waiting for exit information.
    const waiters = this.exitWaiters.splice(0);
    for (const waiter of waiters) waiter();
  }

  /**
   * SDK connection closed without the child exiting (stdout EOF, a stream
   * error, an unrecoverable read): fail every in-flight turn and kill the
   * child process group. A short grace lets the normal exit path win the race
   * (stdout usually hits EOF a few ms before the `exit` event lands), so a
   * crashing child is still reported as "ACP process exited (code N)".
   * No-op once close() started or the child already exited.
   */
  private handleConnectionClosed(err: unknown): void {
    if (this.closeStarted || this.isClosedFlag) return;
    const graceMs = this.options.connectionCloseGraceMs ?? DEFAULT_CONNECTION_CLOSE_GRACE_MS;
    setTimeout(() => {
      const child = this.child;
      if (this.closeStarted || this.isClosedFlag) return;
      if (child !== undefined && (child.exitCode !== null || child.signalCode !== null)) return;
      const detail = err instanceof Error && err.message.length > 0 ? `: ${this.redact(err.message)}` : "";
      const error = new AcpError(this.redact(`ACP connection closed before the agent exited${detail}`), {
        stderrTail: this.stderrTail,
      });
      this.isClosedFlag = true;
      this.startPromise = undefined;
      this.failAllTurns(error);
      this.startDeferred?.reject(error);
      this.closedDeferred.resolve();
      void this.terminateChild(this.killGraceMs);
    }, graceMs).unref?.();
  }

  /** Builds the "ACP process exited" error from the captured exit info. */
  private buildExitError(): AcpError {
    const info = this.exitInfo ?? { code: null, signal: null };
    const parts: string[] = [];
    if (info.code !== null) parts.push(`code ${info.code}`);
    if (info.signal !== null) parts.push(`signal ${info.signal}`);
    const suffix = parts.length > 0 ? ` (${parts.join(", ")})` : "";
    return new AcpError(this.redact(`ACP process exited${suffix}`), {
      code: info.code ?? undefined,
      stderrTail: this.stderrTail,
    });
  }

  /** Generic failure description that prefers exit information when present. */
  private describeFailure(message: string): string {
    if (this.exitInfo !== undefined) {
      return this.buildExitError().message;
    }
    return message;
  }

  /** Appends a stderr chunk to the ring buffer, dropping the oldest bytes. */
  private appendStderr(chunk: Buffer | string): void {
    this.stderrRaw += typeof chunk === "string" ? chunk : chunk.toString("utf8");
    if (this.stderrRaw.length > this.stderrTailBytes) {
      this.stderrRaw = this.stderrRaw.slice(this.stderrRaw.length - this.stderrTailBytes);
    }
  }

  // -------------------------------------------------------------------------
  // Session/update routing
  // -------------------------------------------------------------------------

  /** Resets the active turn's text buffer and notifies listeners when stale text was cleared. */
  private resetTurnText(turn: ActiveTurn, nextText: string, nextMessageId?: string): void {
    const changed = turn.text !== nextText;
    turn.text = nextText;
    turn.currentStepStartIndex = nextText.length;
    turn.activeMessageId = nextMessageId;
    turn.sawToolCallSinceText = false;
    turn.trimLeadingNewlinesOnNextChunk = nextText.length === 0;
    if (changed) {
      this.emitToTurn(turn, { type: "text_reset", sessionId: turn.sessionId, text: nextText });
    }
  }

  /** Routes an inbound session/update notification to the active turn. */
  private handleSessionUpdate(ctx: acp.ClientNotificationContext<acp.SessionNotification>): void {
    const { sessionId, update } = ctx.params;
    const turn = this.turns.get(sessionId);
    if (!turn) return;

    const updateType = update.sessionUpdate as string;

    if (update.sessionUpdate === "agent_thought_chunk") {
      const thoughtMessageId = readNonEmptyString(update.messageId);
      const explicitReset = hasExplicitResetMeta(update._meta);
      if (explicitReset && turn.text.length > 0) {
        this.resetTurnText(turn, "", thoughtMessageId);
      } else if (
        thoughtMessageId !== undefined &&
        turn.activeMessageId !== undefined &&
        thoughtMessageId !== turn.activeMessageId &&
        !turn.sawToolCallSinceText &&
        turn.text.length > turn.currentStepStartIndex
      ) {
        // A new planner step started thinking after partial assistant text with no
        // intervening tool call — the previous generation attempt was aborted and retried.
        this.resetTurnText(turn, turn.text.slice(0, turn.currentStepStartIndex), thoughtMessageId);
      }
      this.emitToTurn(turn, { type: "thought", sessionId });
      return;
    }

    if (update.sessionUpdate === "agent_message_chunk") {
      const content = update.content;
      if (content.type === "text") {
        const chunkMessageId = readNonEmptyString(update.messageId);
        const explicitReset = hasExplicitResetMeta(update._meta);
        if (explicitReset) {
          this.resetTurnText(turn, "", chunkMessageId);
        } else if (turn.sawToolCallSinceText) {
          // Legitimate multi-step continuation after a tool call: commit prior text.
          turn.currentStepStartIndex = turn.text.length;
          turn.activeMessageId = chunkMessageId ?? turn.activeMessageId;
          turn.sawToolCallSinceText = false;
        } else if (
          content.text.length > 0 &&
          chunkMessageId !== undefined &&
          turn.activeMessageId !== undefined &&
          chunkMessageId !== turn.activeMessageId &&
          turn.text.length > turn.currentStepStartIndex
        ) {
          // New messageId without an intervening tool call signals a mid-turn retry:
          // discard the aborted attempt instead of concatenating onto it.
          this.resetTurnText(turn, turn.text.slice(0, turn.currentStepStartIndex), chunkMessageId);
        } else if (chunkMessageId !== undefined && turn.text.length === turn.currentStepStartIndex) {
          turn.activeMessageId = chunkMessageId;
        }

        let delta = content.text;
        if (turn.trimLeadingNewlinesOnNextChunk && delta.length > 0) {
          delta = delta.replace(/^(?:\r?\n)+/, "");
          if (delta.length === 0) return;
          turn.trimLeadingNewlinesOnNextChunk = false;
        }
        if (delta.length === 0) return;
        turn.text += delta;
        this.emitToTurn(turn, { type: "text_delta", sessionId, text: delta });
      }
      return;
    }

    if (updateType === "agent_message") {
      const loose = update as unknown as { content?: unknown; messageId?: unknown };
      const replacement = extractTextFromContent(loose.content);
      if (replacement !== undefined) {
        const messageId = readNonEmptyString(loose.messageId);
        if (turn.text !== replacement) {
          this.resetTurnText(turn, replacement, messageId);
        } else if (messageId !== undefined) {
          turn.activeMessageId = messageId;
        }
      }
      return;
    }

    if (update.sessionUpdate === "notice") {
      if (hasExplicitResetMeta(update._meta) && turn.text.length > turn.currentStepStartIndex) {
        this.resetTurnText(turn, turn.text.slice(0, turn.currentStepStartIndex), undefined);
      }
      return;
    }

    if (update.sessionUpdate === "tool_call" || update.sessionUpdate === "tool_call_update") {
      if (turn.text.length > 0) {
        turn.sawToolCallSinceText = true;
      }
      const info: AcpToolCallInfo = {
        toolCallId: update.toolCallId,
        name: update.name ?? null,
        kind: update.kind ?? null,
        title: update.title ?? null,
        status: update.status ?? null,
        rawInput: update.rawInput,
        paths: extractPaths({
          paths: (update.locations ?? []).map((location) => location.path),
          rawInput: update.rawInput,
          toolName: update.name ?? null,
          toolKind: update.kind ?? null,
          title: update.title ?? null,
          toolCallId: update.toolCallId,
        }),
      };
      this.emitToTurn(turn, { type: "tool_call", sessionId, toolCall: info, update: update.sessionUpdate });
      return;
    }
    if (update.sessionUpdate === "usage_update") {
      // The real agent attaches `_meta.antigravity.turnUsage` to the final
      // usage_update of a turn (same object as the prompt response `usage`).
      this.emitToTurn(turn, {
        type: "usage",
        sessionId,
        used: update.used,
        size: update.size,
        turnUsage: readPath(update._meta, "antigravity", "turnUsage"),
        source: "usage_update",
      });
    }
  }

  // -------------------------------------------------------------------------
  // Permission handling
  // -------------------------------------------------------------------------

  /** Applies the guardrails policy to an inbound session/request_permission. */
  private handlePermissionRequest(
    ctx: acp.ClientRequestContext<acp.RequestPermissionRequest>,
  ): acp.RequestPermissionResponse | Promise<acp.RequestPermissionResponse> {
    const params = ctx.params;
    const toolCall = params.toolCall;
    const input: PermissionEvalInput = {
      toolCallId: toolCall.toolCallId,
      toolName: toolCall.name ?? null,
      toolKind: toolCall.kind ?? null,
      title: toolCall.title ?? null,
      rawInput: toolCall.rawInput,
      paths: (toolCall.locations ?? []).map((location) => location.path),
    };
    const options: AcpPermissionOptionView[] = params.options.map((option) => ({
      optionId: option.optionId,
      name: option.name,
      kind: option.kind,
    }));
    const kind: AcpPermissionKind = toolCall.toolCallId.startsWith("interaction_") ? "question" : "tool";
    // Every string that leaves the runner for a human is redacted here; the
    // ApprovalBroker and the channels redact again (defence in depth).
    const preview = formatPermissionPreview(input, this.secrets);
    const title = this.redact(toolCall.title ?? toolCall.name ?? "tool");
    const requestId: string | number | null = ctx.requestId ?? null;
    const turn = this.turns.get(params.sessionId);

    const emitEvent = (event: Extract<AcpTurnEvent, { type: "permission_request" }>): void => {
      if (turn) this.emitToTurn(turn, event);
    };

    if (this.options.permissionPolicy === "deny_all") {
      emitEvent({
        type: "permission_request",
        sessionId: params.sessionId,
        requestId,
        toolCallId: toolCall.toolCallId,
        kind,
        title,
        preview,
        options,
        decision: "deny",
        reason: "Denied by runner permission policy (deny_all)",
        autoResolved: "deny",
      });
      return this.responseForDecision(params.options, "deny");
    }

    if (this.options.permissionPolicy === "read_only") {
      const roResult = evaluateReadOnlyPermission(input, this.guardrails, {
        workspaceRoot: this.workspaceRoot,
        groupReadPaths: this.groupReadPaths,
        hubHomeDir: this.hubHomeDir,
      });
      const roDecision = roResult.decision === "allow" ? "allow" : "deny";
      emitEvent({
        type: "permission_request",
        sessionId: params.sessionId,
        requestId,
        toolCallId: toolCall.toolCallId,
        kind,
        title,
        preview,
        options,
        decision: roDecision,
        reason: this.redact(roResult.reason),
        autoResolved: roDecision,
      });
      return this.responseForDecision(params.options, roDecision);
    }

    const evalContext: PermissionEvalContext = {
      workspaceRoot: this.workspaceRoot,
      projectPaths: this.projectPaths,
      groupReadPaths: this.groupReadPaths,
      scratchPaths: this.scratchPaths,
      hubHomeDir: this.hubHomeDir,
      sessionRules: this.sessionRules,
    };
    const result = evaluatePermissionRequest(input, this.guardrails, evalContext);
    const suggestedRule =
      result.decision === "ask" ? suggestRuleForRequest(input, result, evalContext) : null;
    const supervisorEligible = isSupervisorEligible(input, result, this.guardrails, evalContext);
    const reason = this.redact(result.reason);

    // Policy decided without a human: answer immediately.
    if (result.decision === "allow" || result.decision === "deny") {
      emitEvent({
        type: "permission_request",
        sessionId: params.sessionId,
        requestId,
        toolCallId: toolCall.toolCallId,
        kind,
        title,
        preview,
        options,
        decision: result.decision,
        reason,
        autoResolved: result.decision,
      });
      return this.responseForDecision(params.options, result.decision);
    }

    // "ask": one first-call-wins deferred, raced against the permission
    // timeout and the agent's abort signal; the consumer callback and the
    // event's resolve() both feed the same deferred. The returned promise is
    // what the SDK awaits, so the JSON-RPC response stays pending until a
    // decision arrives.
    const deferred = createDeferred<"allow" | "deny" | "cancelled">();
    let settled = false;
    const timeoutMs = turn?.permissionTimeoutMs ?? DEFAULT_PERMISSION_TIMEOUT_MS;
    const detach = (): void => {
      clearTimeout(timer);
      ctx.signal.removeEventListener("abort", onAbort);
    };
    const settle = (decision: "allow" | "deny"): boolean => {
      if (settled) return false;
      settled = true;
      detach();
      deferred.resolve(decision);
      return true;
    };
    const settleCancelled = (): void => {
      if (settled) return;
      settled = true;
      detach();
      deferred.resolve("cancelled");
    };
    const timer = setTimeout(() => {
      settle("deny");
    }, timeoutMs);
    const onAbort = () => {
      // The agent cancelled the turn or the connection closed.
      settleCancelled();
    };
    ctx.signal.addEventListener("abort", onAbort, { once: true });

    emitEvent({
      type: "permission_request",
      sessionId: params.sessionId,
      requestId,
      toolCallId: toolCall.toolCallId,
      kind,
      title,
      preview,
      options,
      decision: "ask",
      reason,
      resolve: (decision) => settle(decision),
    });

    const handler = turn?.onPermissionRequest;
    if (!handler) {
      // No consumer registered: never let the agent hang on a human.
      settle("deny");
    } else {
      void (async () => {
        try {
          const decision = await handler({
            sessionId: params.sessionId,
            requestId,
            toolCallId: toolCall.toolCallId,
            kind,
            title,
            preview,
            options,
            reason,
            suggestedRule,
            supervisorEligible,
            signal: ctx.signal,
          });
          settle(decision);
        } catch {
          // A failing handler must not hang the agent; deny by default.
          settle("deny");
        }
      })();
    }

    return deferred.promise.then(
      (decision) =>
        decision === "cancelled"
          ? ({ outcome: { outcome: "cancelled" } } as acp.RequestPermissionResponse)
          : this.responseForDecision(params.options, decision),
      () => ({ outcome: { outcome: "cancelled" } }) as acp.RequestPermissionResponse,
    );
  }

  /** Maps a decision to a wire response, using "cancelled" when no option fits. */
  private responseForDecision(
    options: ReadonlyArray<acp.PermissionOption>,
    decision: "allow" | "deny",
  ): acp.RequestPermissionResponse {
    const optionId = pickPermissionOption(options, decision);
    return optionId === null
      ? { outcome: { outcome: "cancelled" } }
      : { outcome: { outcome: "selected", optionId } };
  }

  // -------------------------------------------------------------------------
  // Turn completion
  // -------------------------------------------------------------------------

  /** Completes a turn from a successful session/prompt response. */
  private completeTurnFromResponse(turn: ActiveTurn, response: acp.PromptResponse): void {
    if (turn.settled) return;
    // Antigravity attaches an unstable top-level `usage` object to prompt
    // results; the SDK does not parse it, so read it with a loose cast.
    const usageLoose = (response as acp.PromptResponse & { usage?: unknown }).usage;
    if (usageLoose !== undefined && usageLoose !== null) {
      this.emitToTurn(turn, {
        type: "usage",
        sessionId: turn.sessionId,
        turnUsage: usageLoose,
        source: "prompt_response",
      });
    }
    const authoritativeText = extractPromptResponseText(response);
    if (authoritativeText !== undefined && authoritativeText !== turn.text) {
      // Authoritative final text from session/prompt replaces any stale/partial
      // streamed chunks rather than concatenating onto them.
      this.resetTurnText(turn, authoritativeText, turn.activeMessageId);
    }
    if (isQuotaTurnText(turn.text)) {
      this.settleTurnWithError(
        turn,
        new AcpQuotaError(this.redact("Quota exhausted (RESOURCE_EXHAUSTED 429) reported in turn output"), {
          stderrTail: this.stderrTail,
        }),
      );
      return;
    }
    const cancelled = response.stopReason === "cancelled";
    const result: AcpTurnResult = {
      sessionId: turn.sessionId,
      stopReason: response.stopReason,
      text: turn.text,
      cancelled,
      usage: usageLoose,
    };
    this.settleTurn(turn, () => {
      this.emitToTurn(turn, {
        type: "completed",
        sessionId: turn.sessionId,
        stopReason: response.stopReason,
        text: turn.text,
        cancelled,
      });
      turn.resolve?.(result);
    });
  }

  /** Fails a turn from a rejected session/prompt request. */
  private async failTurnFromRequest(turn: ActiveTurn, err: unknown): Promise<void> {
    if (turn.settled) return;
    // The stdout stream can end (connection closes) a moment before the child
    // 'exit' event fires; wait briefly so a crash is reported as an exit
    // failure with code/signal instead of a generic connection error.
    if (this.exitInfo === undefined && isConnectionClosedError(err)) {
      await this.waitForExitInfo(EXIT_INFO_WAIT_MS);
    }
    if (turn.settled) return;
    // Prefer process-exit information over the generic "connection closed".
    const base =
      this.exitInfo !== undefined
        ? this.buildExitError()
        : err instanceof AcpError
          ? err
          : this.wrapAgentError(err);
    // isQuotaErrorValue covers AcpQuotaError, the -32003/429 codes and the
    // "429"/"rate limit"/"quota" signatures in message/data.
    const quota = isQuotaErrorValue(err);
    const mapped = quota
      ? new AcpQuotaError(this.redact(base.message), { code: base.code, data: base.data, stderrTail: this.stderrTail })
      : new AcpTurnError(this.redact(base.message), {
          code: base.code,
          data: base.data,
          cancelled: turn.cancelRequested,
          stderrTail: this.stderrTail,
        });
    this.settleTurnWithError(turn, mapped);
  }

  /** Resolves as soon as child exit info is captured, or after `ms`. */
  private waitForExitInfo(ms: number): Promise<void> {
    if (this.exitInfo !== undefined) return Promise.resolve();
    return new Promise((resolve) => {
      const timer = setTimeout(() => {
        const index = this.exitWaiters.indexOf(resolve);
        if (index >= 0) this.exitWaiters.splice(index, 1);
        resolve();
      }, ms);
      this.exitWaiters.push(() => {
        clearTimeout(timer);
        resolve();
      });
    });
  }

  /** Fails a turn externally (abort grace elapsed, runner closed, crash). */
  private failTurn(turn: ActiveTurn, error: AcpError): void {
    this.settleTurnWithError(turn, error);
  }

  /** Emits the error event, then settles the turn with the mapped error. */
  private settleTurnWithError(turn: ActiveTurn, error: AcpError): void {
    this.settleTurn(turn, () => {
      this.emitToTurn(turn, {
        type: "error",
        sessionId: turn.sessionId,
        message: error.message,
        isQuotaError: error.isQuotaError,
        code: error.code,
      });
      turn.reject?.(error);
    });
  }

  /** Single choke point for settling turns: guarded, cleaned up, then settled. */
  private settleTurn(turn: ActiveTurn, settle: () => void): void {
    if (turn.settled) return;
    turn.settled = true;
    this.cleanupTurn(turn);
    settle();
  }

  /** Removes the turn from the registry and detaches listeners/timers. */
  private cleanupTurn(turn: ActiveTurn): void {
    if (turn.cancelTimer !== undefined) {
      clearTimeout(turn.cancelTimer);
      turn.cancelTimer = undefined;
    }
    if (turn.signal && turn.abortListener) {
      turn.signal.removeEventListener("abort", turn.abortListener);
    }
    turn.abortListener = undefined;
    turn.signal = undefined;
    if (this.turns.get(turn.sessionId) === turn) {
      this.turns.delete(turn.sessionId);
    }
  }

  /** Rejects every in-flight turn with the given error (process exit / close). */
  private failAllTurns(error: AcpError): void {
    const turns = [...this.turns.values()];
    this.turns.clear();
    this.sessionModelMeta.clear();
    for (const turn of turns) {
      this.settleTurn(turn, () => {
        this.emitToTurn(turn, {
          type: "error",
          sessionId: turn.sessionId,
          message: error.message,
          isQuotaError: error.isQuotaError,
          code: error.code,
        });
        turn.reject?.(error);
      });
    }
  }

  /** Abort during a turn: send session/cancel once, wait cancelGraceMs. */
  private handleAbortSignal(turn: ActiveTurn): void {
    if (turn.settled) return;
    turn.cancelRequested = true;
    void this.cancel(turn.sessionId).catch(() => {});
    turn.cancelTimer = setTimeout(() => {
      this.failTurn(
        turn,
        new AcpTurnError(
          this.redact(
            `Turn cancelled: agent did not answer session/cancel within ${this.cancelGraceMs} ms`,
          ),
          { cancelled: true, stderrTail: this.stderrTail },
        ),
      );
    }, this.cancelGraceMs);
  }

  // -------------------------------------------------------------------------
  // Helpers
  // -------------------------------------------------------------------------

  /** Throws AcpError("Runner is closed") when the runner can no longer be used. */
  private assertOpen(): void {
    if (this.isClosedFlag) throw new AcpError("Runner is closed");
  }

  /** True when the agent advertised `_meta.antigravity.systemPrompt.append`. */
  private systemPromptAppendSupported(): boolean {
    return readPath(this.agentCapabilities, "_meta", "antigravity", "systemPrompt", "append") === true;
  }

  /** Wraps a thrown agent-side error into an AcpError with redacted code/data. */
  private wrapAgentError(err: unknown): AcpError {
    if (err instanceof AcpError) return err;
    const code = err instanceof acp.RequestError ? err.code : undefined;
    const rawData = err instanceof acp.RequestError ? err.data : undefined;
    const data = rawData === undefined ? undefined : redactSecretsDeep(rawData, this.secrets);
    const message = err instanceof Error ? err.message : String(err);
    return new AcpError(this.redact(message), { code, data, stderrTail: this.stderrTail });
  }

  /** Redacts configured secret values from any surfaced string. */
  private redact(text: string): string {
    return redactSecrets(text, this.secrets);
  }

  /** Emits a redacted non-fatal warning to options.onWarning, swallowing listener errors. */
  private emitWarning(msg: string): void {
    const handler = this.options.onWarning;
    if (!handler) return;
    try {
      handler(this.redact(msg));
    } catch {
      // A broken warning listener must never break session setup.
    }
  }

  /** Emits a turn event to the consumer, swallowing listener exceptions. */
  private emitToTurn(turn: ActiveTurn, event: AcpTurnEvent): void {
    const handler = turn.onEvent;
    if (!handler) return;
    try {
      handler(event);
    } catch {
      // A broken consumer listener must never break the agent turn.
    }
  }
}
