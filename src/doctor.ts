// `herald doctor` (Task 11): one command that tells a user whether their
// herald installation can work, and what to do when it cannot.
//
// Guarantees:
// - Every check receives its I/O through `DoctorOptions` (no process.* reads
//   inside the logic), so the whole report is reproducible under tests.
// - Every line that leaves this module goes through secret redaction: token
//   values never appear in summaries, details, fixes, error tails or URLs.
// - `ok` is false only for `fail` checks; `warn` (installed-but-stopped,
//   missing project paths, unreachable Telegram) still exits 0 with hints.

import { chmodSync, existsSync, lstatSync, readdirSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from "node:fs";
import * as net from "node:net";
import * as path from "node:path";
import { Database } from "bun:sqlite";
import {
  appConfigSchema,
  ConfigError,
  DEFAULT_ACP_COMMAND,
  DEFAULT_REQUIRE_APPROVAL_PATTERNS,
  DESTRUCTIVE_RM_RF_PATTERN,
  FORCE_PUSH_ANY_PATTERN,
  FORCE_PUSH_DEFAULT_BRANCH_DENY_PATTERNS,
  LEGACY_BROAD_RM_RF_PATTERN,
  LEGACY_FORCE_PUSH_DENY_PATTERN,
  loadConfig,
  loadSecrets,
  type AppConfig,
  type McpServerConfig,
} from "./config";
import { compareSemver, resolveNode24BinDir } from "./acp/env";
import { formatMcpVarStatus, mergeMcpServers } from "./acp/mcp";
import { AgyAcpRunner, extractAvailableModelIds, type AgyAcpRunnerOptions } from "./acp/runner";
import { detectOsSandboxBackend } from "./acp/sandbox";

export { extractAvailableModelIds };
import { isStaleCellarPath } from "./service/command";
import {
  createRedactingLaunchctlRunner,
  launchAgentPath,
  parseLaunchdProgramArguments,
  readLaunchdServiceState,
  type LaunchdServiceState,
} from "./service/launchd";
import { isMacosLauncherPath, macosLauncherAppPath } from "./service/macos-launcher";
import { createRedactingSystemctlRunner, readSystemdServiceState, type SystemdServiceState } from "./service/systemd";
import { readBatteryStatus, type BatteryStatus } from "./service/sleep-inhibitor";
import { redactSecrets, secretValuesOf } from "./redact";
import { errorMessage } from "./util";
import { HOOK_DIR_NAME, HOOK_EVENT_NAMES, inspectHookFiles, type HookFileProblem } from "./hooks";
import {
  isMemoryNearlyFull,
  loadMemoryFiles,
  loadProjectMemory,
  memoryFileSpec,
  memoryFileWarning,
  memoryNearlyFullWarning,
  projectMemoryFileLabel,
  projectMemoryNearlyFullWarning,
  projectMemoryWarning,
  soulNearlyFullWarning,
} from "./memory";
import { listProposals, proposalsDir } from "./skills/apply";
import { jobKind } from "./cron/manager";
import { readCuratorState } from "./skills/curator";
import { listFrontmatterKeys } from "./skills/frontmatter";
import { readLedger } from "./skills/ledger";
import { loadSkillCatalog, type SkillProblem, type SkillRecord, type SkillRoot } from "./skills/store";
import { detectTuiRecorder, getRecorderInstallHint, getVoiceInstallHint, getVoiceStatus } from "./stt";

// ---------------------------------------------------------------------------
// Types
// ---------------------------------------------------------------------------

export type CheckStatus = "ok" | "warn" | "fail" | "skip";

export interface DoctorCheck {
  /** Stable machine id (bun, node24, agy-binary, agy-acp, config, projects, cron, env-perms, hooks, memory, skills, curator, telegram, sqlite, launchd|systemd, mcp, models). */
  id: string;
  /** Human label. */
  label: string;
  status: CheckStatus;
  /** One-line, secret-free summary. */
  summary: string;
  /** Optional multi-line detail (paths, versions, stderr tail); secret-free. */
  detail?: string;
  /** Actionable hint for warn/fail checks. */
  fix?: string;
}

export interface DoctorResult {
  checks: DoctorCheck[];
  /** True iff no check failed (warnings allowed). */
  ok: boolean;
}

export interface AcpHandshakeResult {
  ok: boolean;
  loadSession?: boolean;
  systemPromptAppend?: boolean;
  /** Agent-advertised MCP transport capabilities from `initialize`. */
  mcpCapabilities?: { http?: boolean; sse?: boolean };
  /** Agent's model list as reported on session/new (opaque, redacted). */
  models?: unknown;
  error?: string;
  /** Redacted stderr tail of the ACP child when the handshake failed. */
  stderrTail?: string;
}

export type TelegramGetMeResult =
  | { ok: true; id: number; username: string }
  | { ok: false; unauthorized: boolean; error: string };

export interface SqliteQuickCheck {
  ok: boolean;
  detail: string;
}

export interface LocalProxyProbeTarget {
  host: string;
  port: number;
  label: string;
}

export interface LocalProxyListener {
  host: string;
  port: number;
  open: boolean;
  label: string;
}

export interface GitHubProbeResult {
  ssh: {
    ok: boolean;
    available: boolean;
    detail: string;
  };
  gh: {
    ok: boolean;
    available: boolean;
    detail: string;
  };
}

export interface DoctorOptions {
  homeDir: string;
  env: Record<string, string | undefined>;
  /** Default process.platform. */
  platform?: string;
  /** Default Bun.version. */
  bunVersion?: string;
  /** Default resolveNode24BinDir(). */
  node24BinDir?: string | null;
  /** Default: first `agy` executable found on env.PATH. */
  locateAgy?: (env: Record<string, string | undefined>) => string | null;
  /** Default: live `agy acp --stdio` initialize + session/new through AgyAcpRunner. */
  runAcpHandshake?: (opts: { cwd: string; secretValues: string[]; command?: string[] }) => Promise<AcpHandshakeResult>;
  /** Overrides the ACP spawn command of the default handshake (tests: mock server). */
  acpCommand?: string[];
  /** Default: GET https://api.telegram.org/bot<token>/getMe. */
  telegramGetMe?: (token: string) => Promise<TelegramGetMeResult>;
  /** Default readLaunchdServiceState with a redacting launchctl runner. */
  readLaunchdState?: (opts: { profile: string; osHomeDir: string; secretValues: string[] }) => Promise<LaunchdServiceState>;
  /** Default readSystemdServiceState with a redacting systemctl runner (Linux only). */
  readSystemdState?: (opts: { profile: string; osHomeDir: string; secretValues: string[]; env: Record<string, string | undefined> }) => Promise<SystemdServiceState>;
  /** Default: PRAGMA quick_check on <homeDir>/hub.db (no migrations, no writes). */
  quickCheck?: (dbPath: string) => SqliteQuickCheck;
  fetch?: typeof fetch;
  /** Default Date.now()/1000 (unix seconds); tests inject a fixed clock for the curator check. */
  now?: () => number;
  /** When true (`herald doctor --network`), run proxy and GitHub connectivity diagnostics. */
  network?: boolean;
  /** Injectable local loopback port probe for `herald doctor --network`. */
  probeLocalProxyPorts?: (targets: LocalProxyProbeTarget[]) => Promise<LocalProxyListener[]>;
  /** Injectable non-destructive GitHub SSH + `gh auth status` probe for `herald doctor --network`. */
  probeGitHub?: (opts: { env: Record<string, string | undefined>; secretValues: string[] }) => Promise<GitHubProbeResult>;
  /**
   * Lightweight non-blocking mode for in-chat `/doctor`: skips spawning a live
   * `agy acp --stdio` handshake and skips external Telegram HTTP `getMe` probes
   * (checks token presence & bound chat locally instead).
   */
  lightweight?: boolean;
  /** Optional cached ACP available model IDs used in lightweight mode to validate configured models. */
  cachedAvailableModels?: readonly string[];
  /** Injectable battery status probe (default: `readBatteryStatus({ platform })`). */
  readBatteryStatus?: () => BatteryStatus | null;
}

// ---------------------------------------------------------------------------
// Pure helpers
// ---------------------------------------------------------------------------

/** Minimum Bun version from package.json `engines.bun`. */
export const MIN_BUN_VERSION = "1.4.0";

/** True iff `version` (e.g. "1.4.0") satisfies `>= minimum`. */
export function satisfiesMinVersion(version: string, minimum: string): boolean {
  const cleaned = version.trim().replace(/^v/, "");
  if (!/^\d+\.\d+\.\d+/.test(cleaned)) return false;
  return compareSemver(cleaned, minimum) >= 0;
}

/** First executable `name` found directly inside one of env.PATH's directories. */
export function locateOnPath(name: string, env: Record<string, string | undefined>): string | null {
  const search = env.PATH ?? "";
  for (const dir of search.split(path.delimiter)) {
    if (dir.length === 0) continue;
    const candidate = path.join(dir, name);
    try {
      const st = statSync(candidate);
      if (st.isFile()) return candidate;
    } catch {
      // Not here.
    }
  }
  return null;
}

/** "0600" for a mode number; never wider than 4 octal digits. */
export function formatMode(mode: number): string {
  return `0${(mode & 0o777).toString(8)}`;
}

/** Worst-of two statuses (fail > warn > ok > skip). */
function worst(a: CheckStatus, b: CheckStatus): CheckStatus {
  const rank: Record<CheckStatus, number> = { fail: 3, warn: 2, ok: 1, skip: 0 };
  return rank[a] >= rank[b] ? a : b;
}

// ---------------------------------------------------------------------------
// Defaults for the injected effects
// ---------------------------------------------------------------------------

export async function defaultAcpHandshake(
  opts: { cwd: string; secretValues: string[]; command?: string[] },
  runnerFactory: (options: AgyAcpRunnerOptions) => AgyAcpRunner = (options) => new AgyAcpRunner(options),
): Promise<AcpHandshakeResult> {
  const runner = runnerFactory({
    guardrails: appConfigSchema.parse({}).guardrails,
    cwd: opts.cwd,
    secretValues: opts.secretValues,
    name: "doctor",
    initializeTimeoutMs: 20_000,
    ...(opts.command !== undefined ? { command: opts.command } : {}),
  });
  try {
    const session = await runner.startSession({ cwd: opts.cwd });
    await runner.closeSession(session.sessionId);
    const mcpCaps = session.agentCapabilities?.mcpCapabilities;
    return {
      ok: true,
      loadSession: session.loadSessionSupported,
      systemPromptAppend: session.systemPromptAppendSupported,
      mcpCapabilities: {
        ...(mcpCaps?.http !== undefined ? { http: mcpCaps.http } : {}),
        ...(mcpCaps?.sse !== undefined ? { sse: mcpCaps.sse } : {}),
      },
      models: session.models,
    };
  } catch (err) {
    return {
      ok: false,
      error: errorMessage(err),
      stderrTail: runner.stderrTail.slice(-600),
    };
  } finally {
    await runner.close();
  }
}

export function defaultTelegramGetMe(fetchImpl: typeof fetch = fetch) {
  return async (token: string): Promise<TelegramGetMeResult> => {
    let response: Response;
    try {
      response = await fetchImpl(`https://api.telegram.org/bot${token}/getMe`, {
        signal: AbortSignal.timeout(10_000),
      });
    } catch (err) {
      // The URL carries the token: only the error class is reported.
      return { ok: false, unauthorized: false, error: `api.telegram.org unreachable (${err instanceof Error ? err.name : "network error"})` };
    }
    let body: unknown = null;
    try {
      body = await response.json();
    } catch {
      body = null;
    }
    const payload = body !== null && typeof body === "object" ? (body as { ok?: unknown; result?: unknown }) : null;
    const result = payload?.result;
    if (response.status === 401 || response.status === 403 || payload?.ok !== true) {
      return { ok: false, unauthorized: response.status === 401 || response.status === 403, error: `HTTP ${response.status}` };
    }
    const user = result !== null && typeof result === "object" ? (result as { id?: unknown; username?: unknown }) : null;
    if (user === null || typeof user.id !== "number" || typeof user.username !== "string") {
      return { ok: false, unauthorized: false, error: "unexpected getMe response" };
    }
    return { ok: true, id: user.id, username: user.username };
  };
}

/** PRAGMA quick_check on an existing hub.db. Opens read-write (WAL needs the
 * shm), runs no migrations, writes nothing; closes before returning. */
export function defaultQuickCheck(dbPath: string): SqliteQuickCheck {
  let db: Database | null = null;
  try {
    // create:false + readwrite — doctor must never materialise an empty hub.db by
    // looking at it (Bun needs the explicit readwrite flag once create is false).
    db = new Database(dbPath, { readwrite: true, create: false });
    db.exec("PRAGMA busy_timeout = 2000;");
    const row = db.query<{ quick_check: string }, []>("PRAGMA quick_check").get();
    const verdict = row?.quick_check ?? "no result";
    const version = db.query<{ user_version: number }, []>("PRAGMA user_version").get()?.user_version ?? 0;
    return {
      ok: verdict === "ok",
      detail: `quick_check: ${verdict}; schema version ${version}`,
    };
  } catch (err) {
    return { ok: false, detail: errorMessage(err) };
  } finally {
    try {
      db?.close();
    } catch {
      // Already closed.
    }
  }
}

// ---------------------------------------------------------------------------
// Individual checks
// ---------------------------------------------------------------------------

function checkBun(opts: DoctorOptions): DoctorCheck {
  const version = (opts.bunVersion ?? Bun.version).trim();
  const ok = satisfiesMinVersion(version, MIN_BUN_VERSION);
  return {
    id: "bun",
    label: "Bun runtime",
    status: ok ? "ok" : "fail",
    summary: ok ? `Bun ${version} (>= ${MIN_BUN_VERSION})` : `Bun ${version} is older than ${MIN_BUN_VERSION}`,
    ...(ok ? {} : { fix: "Upgrade Bun: `bun upgrade` (or reinstall from https://bun.sh)" }),
  };
}

function checkNode24(opts: DoctorOptions): DoctorCheck {
  const binDir = opts.node24BinDir === undefined ? resolveNode24BinDir() : opts.node24BinDir;
  if (binDir === null) {
    return {
      id: "node24",
      label: "Node >= 24",
      status: "fail",
      summary: "no Node.js >= 24 found (nvm dirs and PATH were scanned)",
      fix: "Install Node 24 (`nvm install 24` or https://nodejs.org); the agy and pi CLIs refuse to start on older Node.",
    };
  }
  return { id: "node24", label: "Node >= 24", status: "ok", summary: `Node >= 24 resolved to ${binDir}` };
}

function isDefaultAcpCommand(command: readonly string[]): boolean {
  return (
    command.length === DEFAULT_ACP_COMMAND.length &&
    command.every((part, idx) => part === DEFAULT_ACP_COMMAND[idx])
  );
}

function checkAgyBinary(
  opts: DoctorOptions,
  acpCommand: readonly string[] = DEFAULT_ACP_COMMAND,
): { check: DoctorCheck; agyPath: string | null } {
  const bin = acpCommand[0] ?? "agy";
  const isCustom = bin !== "agy";
  const label = isCustom ? `ACP binary (${bin})` : "agy CLI";
  let agyPath: string | null = null;
  if (path.isAbsolute(bin)) {
    try {
      const st = statSync(bin);
      agyPath = st.isFile() ? bin : null;
    } catch {
      agyPath = null;
    }
  } else if (bin === "agy" && opts.locateAgy !== undefined) {
    agyPath = opts.locateAgy(opts.env);
  } else {
    agyPath = locateOnPath(bin, opts.env);
  }
  if (agyPath === null) {
    return {
      check: {
        id: "agy-binary",
        label,
        status: "fail",
        summary: path.isAbsolute(bin)
          ? `\`${bin}\` was not found or is not a file`
          : `\`${bin}\` was not found on PATH`,
        fix: isCustom
          ? `Check \`acp.command\` in config.json and make sure \`${bin}\` exists and is executable.`
          : "Install the Antigravity CLI and make sure `agy` is on PATH (verify with `which agy`).",
      },
      agyPath: null,
    };
  }
  return { check: { id: "agy-binary", label, status: "ok", summary: `${bin} found at ${agyPath}` }, agyPath };
}

const PROXY_ENV_KEYS = [
  "HTTP_PROXY",
  "http_proxy",
  "HTTPS_PROXY",
  "https_proxy",
  "ALL_PROXY",
  "all_proxy",
  "NO_PROXY",
  "no_proxy",
] as const;

export const COMMON_LOCAL_PROXY_TARGETS: readonly LocalProxyProbeTarget[] = [
  { host: "127.0.0.1", port: 7890, label: "Clash/Mihomo" },
  { host: "127.0.0.1", port: 7897, label: "Clash Verge" },
  { host: "127.0.0.1", port: 1080, label: "SOCKS5" },
  { host: "127.0.0.1", port: 10808, label: "V2Ray/Xray SOCKS" },
  { host: "127.0.0.1", port: 10809, label: "V2Ray/Xray HTTP" },
  { host: "127.0.0.1", port: 8080, label: "HTTP proxy" },
  { host: "127.0.0.1", port: 8118, label: "Privoxy/HTTP proxy" },
  { host: "127.0.0.1", port: 2080, label: "sing-box/Nekoray" },
] as const;

const GEO_BLOCK_TEXT_RE =
  /user\s+location\s+is\s+not\s+supported|not\s+available\s+in\s+your\s+(?:location|country|region)|geo[- ]?block(?:ed)?|region\s+restrictions?|FAILED_PRECONDITION.*location/i;

const MACOS_TCC_TEXT_RE =
  /\bEPERM\b|\bEACCES\b|operation\s+not\s+permitted|\bTCC\b|not\s+authorized\s+to\s+(?:access|open|read)|full\s+disk\s+access/i;

/** True when an error or stderr tail indicates a provider geo-block / region restriction. */
export function isGeoBlockErrorText(text: string): boolean {
  return GEO_BLOCK_TEXT_RE.test(text);
}

/** True when an error or stderr tail indicates a macOS TCC / folder permission denial. */
export function isMacosTccErrorText(text: string): boolean {
  return MACOS_TCC_TEXT_RE.test(text);
}

/** Redacts embedded credentials (`user:pass@`) in proxy URLs so secrets never leak. */
export function sanitizeProxyUrl(raw: string): string {
  const trimmed = raw.trim();
  if (trimmed.length === 0) return "";
  try {
    const parsed = new URL(trimmed);
    if (parsed.username.length > 0 || parsed.password.length > 0) {
      const hostPort = parsed.port ? `${parsed.hostname}:${parsed.port}` : parsed.hostname;
      return `${parsed.protocol}//[REDACTED]@${hostPort}${parsed.pathname === "/" ? "" : parsed.pathname}`;
    }
    return trimmed;
  } catch {
    return trimmed.replace(/([a-zA-Z][a-zA-Z0-9+.-]*:\/\/)([^/@\s]+)@/g, "$1[REDACTED]@");
  }
}

export interface ProxyEnvSummary {
  /** Set env vars with sanitized values. */
  vars: Array<{ key: string; value: string }>;
  /** True when any of HTTP_PROXY / HTTPS_PROXY / ALL_PROXY (any case) is set. */
  hasActiveProxy: boolean;
  /** Case-variant mismatches like HTTP_PROXY !== http_proxy. */
  caseMismatches: string[];
  /** Invalid proxy URL entries. */
  invalidUrls: Array<{ key: string; value: string }>;
  /** Loopback host:port endpoints explicitly referenced by active proxy vars. */
  configuredLoopbackPorts: Array<{ key: string; host: string; port: number }>;
  /** True when a proxy is configured but NO_PROXY does not bypass localhost/127.0.0.1. */
  missingLoopbackNoProxy: boolean;
}

const VALID_PROXY_PROTOCOLS = new Set(["http:", "https:", "socks:", "socks4:", "socks4a:", "socks5:", "socks5h:"]);

/** Inspects proxy environment variables without exposing credentials. */
export function inspectProxyEnv(env: Record<string, string | undefined>): ProxyEnvSummary {
  const vars: Array<{ key: string; value: string }> = [];
  const rawByKey = new Map<string, string>();
  for (const key of PROXY_ENV_KEYS) {
    const val = env[key]?.trim();
    if (val !== undefined && val.length > 0) {
      rawByKey.set(key, val);
      const isNoProxy = key.toLowerCase() === "no_proxy";
      vars.push({ key, value: isNoProxy ? val : sanitizeProxyUrl(val) });
    }
  }

  const caseMismatches: string[] = [];
  for (const [upper, lower] of [
    ["HTTP_PROXY", "http_proxy"],
    ["HTTPS_PROXY", "https_proxy"],
    ["ALL_PROXY", "all_proxy"],
    ["NO_PROXY", "no_proxy"],
  ] as const) {
    const u = rawByKey.get(upper);
    const l = rawByKey.get(lower);
    if (u !== undefined && l !== undefined && u !== l) {
      caseMismatches.push(`${upper} != ${lower}`);
    }
  }

  const invalidUrls: Array<{ key: string; value: string }> = [];
  const configuredLoopbackPorts: Array<{ key: string; host: string; port: number }> = [];
  let hasActiveProxy = false;

  for (const key of ["HTTP_PROXY", "http_proxy", "HTTPS_PROXY", "https_proxy", "ALL_PROXY", "all_proxy"] as const) {
    const raw = rawByKey.get(key);
    if (raw === undefined) continue;
    hasActiveProxy = true;
    const candidate = raw.includes("://") ? raw : `http://${raw}`;
    let parsed: URL;
    try {
      parsed = new URL(candidate);
    } catch {
      invalidUrls.push({ key, value: sanitizeProxyUrl(raw) });
      continue;
    }
    if (!VALID_PROXY_PROTOCOLS.has(parsed.protocol) || parsed.hostname.length === 0) {
      invalidUrls.push({ key, value: sanitizeProxyUrl(raw) });
      continue;
    }
    const host = parsed.hostname.toLowerCase();
    if (host === "127.0.0.1" || host === "localhost" || host === "::1" || host === "[::1]") {
      const port = parsed.port.length > 0
        ? Number.parseInt(parsed.port, 10)
        : parsed.protocol === "https:"
          ? 443
          : parsed.protocol.startsWith("socks")
            ? 1080
            : 80;
      if (Number.isInteger(port) && port > 0 && port <= 65535) {
        configuredLoopbackPorts.push({ key, host: "127.0.0.1", port });
      }
    }
  }

  let missingLoopbackNoProxy = false;
  if (hasActiveProxy) {
    const noProxyRaw = rawByKey.get("NO_PROXY") ?? rawByKey.get("no_proxy") ?? "";
    const tokens = new Set(
      noProxyRaw
        .split(",")
        .map((t) => t.trim().toLowerCase())
        .filter((t) => t.length > 0),
    );
    const hasLocalhost = tokens.has("localhost") || tokens.has("*");
    const hasLoopbackIp = tokens.has("127.0.0.1") || tokens.has("127.0.0.0/8") || tokens.has("*");
    missingLoopbackNoProxy = !hasLocalhost || !hasLoopbackIp;
  }

  return {
    vars,
    hasActiveProxy,
    caseMismatches,
    invalidUrls,
    configuredLoopbackPorts,
    missingLoopbackNoProxy,
  };
}

function formatCompactProxyHint(summary: ProxyEnvSummary): string {
  const active = summary.vars.filter((v) => v.key.toLowerCase() !== "no_proxy");
  if (active.length === 0) return "";
  return active.map((v) => `${v.key}=${v.value}`).join(", ");
}

/** Fast, non-destructive TCP loopback probe (250ms timeout per port). */
export async function defaultProbeLocalProxyPorts(
  targets: LocalProxyProbeTarget[],
  timeoutMs = 250,
): Promise<LocalProxyListener[]> {
  const probeOne = (target: LocalProxyProbeTarget): Promise<LocalProxyListener> =>
    new Promise((resolve) => {
      let settled = false;
      const done = (open: boolean): void => {
        if (settled) return;
        settled = true;
        try {
          socket.destroy();
        } catch {
          // Ignore close errors.
        }
        resolve({ ...target, open });
      };
      const socket = net.createConnection({ host: target.host, port: target.port });
      socket.setTimeout(timeoutMs);
      socket.once("connect", () => done(true));
      socket.once("timeout", () => done(false));
      socket.once("error", () => done(false));
    });
  return Promise.all(targets.map((target) => probeOne(target)));
}

async function runBoundedCommand(
  cmd: string[],
  env: Record<string, string | undefined>,
  timeoutMs = 7_000,
): Promise<{ code: number; stdout: string; stderr: string; timedOut: boolean }> {
  const proc = Bun.spawn(cmd, {
    env,
    stdin: "ignore",
    stdout: "pipe",
    stderr: "pipe",
  });
  let timedOut = false;
  const timer = setTimeout(() => {
    timedOut = true;
    try {
      proc.kill();
    } catch {
      // Already exited.
    }
  }, timeoutMs);
  try {
    const [stdout, stderr, code] = await Promise.all([
      new Response(proc.stdout).text(),
      new Response(proc.stderr).text(),
      proc.exited,
    ]);
    return { code, stdout, stderr, timedOut };
  } finally {
    clearTimeout(timer);
  }
}

/** Non-destructive GitHub SSH (`ssh -T git@github.com`) and `gh auth status` probe. */
export async function defaultProbeGitHub(opts: {
  env: Record<string, string | undefined>;
  secretValues: string[];
}): Promise<GitHubProbeResult> {
  const redact = (text: string): string => redactSecrets(text, opts.secretValues);

  let sshResult: GitHubProbeResult["ssh"];
  const sshBin = locateOnPath("ssh", opts.env);
  if (sshBin === null) {
    sshResult = { ok: false, available: false, detail: "ssh not found on PATH" };
  } else {
    try {
      const res = await runBoundedCommand(
        [
          sshBin,
          "-T",
          "-o",
          "BatchMode=yes",
          "-o",
          "ConnectTimeout=5",
          "-o",
          "StrictHostKeyChecking=accept-new",
          "git@github.com",
        ],
        opts.env,
        7_000,
      );
      const combined = redact(`${res.stdout}\n${res.stderr}`).trim();
      const firstLine = combined.split(/\r?\n/).map((l) => l.trim()).find((l) => l.length > 0) ?? "";
      if (res.timedOut) {
        sshResult = { ok: false, available: true, detail: "timed out connecting to github.com:22" };
      } else if (/successfully authenticated/i.test(combined)) {
        sshResult = { ok: true, available: true, detail: firstLine || "authenticated" };
      } else {
        sshResult = {
          ok: false,
          available: true,
          detail: firstLine || `exit code ${res.code}`,
        };
      }
    } catch (err) {
      sshResult = { ok: false, available: true, detail: redact(errorMessage(err)) };
    }
  }

  let ghResult: GitHubProbeResult["gh"];
  const ghBin = locateOnPath("gh", opts.env);
  if (ghBin === null) {
    ghResult = { ok: false, available: false, detail: "gh CLI not installed" };
  } else {
    try {
      const res = await runBoundedCommand([ghBin, "auth", "status"], opts.env, 7_000);
      const combined = redact(`${res.stdout}\n${res.stderr}`).trim();
      const summaryLine =
        combined
          .split(/\r?\n/)
          .map((l) => l.trim())
          .find((l) => /logged in to|not logged in|failed|token/i.test(l)) ??
        combined.split(/\r?\n/).map((l) => l.trim()).find((l) => l.length > 0) ??
        "";
      if (res.timedOut) {
        ghResult = { ok: false, available: true, detail: "gh auth status timed out" };
      } else if (res.code === 0) {
        ghResult = { ok: true, available: true, detail: summaryLine || "authenticated" };
      } else {
        ghResult = { ok: false, available: true, detail: summaryLine || `exit code ${res.code}` };
      }
    } catch (err) {
      ghResult = { ok: false, available: true, detail: redact(errorMessage(err)) };
    }
  }

  return { ssh: sshResult, gh: ghResult };
}

async function checkAcpHandshake(
  opts: DoctorOptions,
  secretValues: string[],
  agyAvailable: boolean,
  acpCommand: readonly string[] = DEFAULT_ACP_COMMAND,
): Promise<{
  check: DoctorCheck;
  mcpCapabilities?: { http?: boolean; sse?: boolean };
  models?: unknown;
  geoBlocked?: boolean;
}> {
  const effectiveCommand = opts.acpCommand ?? [...acpCommand];
  const commandDisplay = effectiveCommand.join(" ");
  const isDefault = isDefaultAcpCommand(effectiveCommand);
  const label = isDefault ? "agy acp handshake" : `ACP handshake (${effectiveCommand[0] ?? "acp"})`;
  if (!agyAvailable) {
    const missingLabel = isDefaultAcpCommand(acpCommand) ? "agy CLI" : `ACP binary (${acpCommand[0] ?? "acp"})`;
    return { check: { id: "agy-acp", label, status: "skip", summary: `skipped: ${missingLabel} not found` } };
  }
  const run = opts.runAcpHandshake ?? ((inner) => defaultAcpHandshake(inner));
  let result: AcpHandshakeResult;
  try {
    result = await run({ cwd: opts.homeDir, secretValues, command: effectiveCommand });
  } catch (err) {
    result = { ok: false, error: errorMessage(err) };
  }
  const proxySummary = inspectProxyEnv(opts.env);
  const compactProxy = formatCompactProxyHint(proxySummary);
  if (result.ok) {
    const detailLines = [
      `initialize + session/new OK; loadSession: ${result.loadSession === true ? "yes" : "no"}; systemPrompt.append: ${result.systemPromptAppend === true ? "yes" : "no"}`,
      result.models !== undefined ? `models: ${JSON.stringify(result.models).slice(0, 400)}` : "models: (not reported)",
    ];
    if (compactProxy.length > 0) {
      detailLines.push(`proxy env active: ${compactProxy} (run \`herald doctor --network\` for full proxy diagnostics)`);
    }
    return {
      check: {
        id: "agy-acp",
        label,
        status: "ok",
        summary: `live \`${commandDisplay}\` initialize + session/new succeeded`,
        detail: detailLines.join("\n"),
      },
      ...(result.mcpCapabilities !== undefined ? { mcpCapabilities: result.mcpCapabilities } : {}),
      ...(result.models !== undefined ? { models: result.models } : {}),
    };
  }
  const combinedErr = `${result.error ?? ""}\n${result.stderrTail ?? ""}`;
  const geoBlocked = isGeoBlockErrorText(combinedErr);
  const tccBlocked = (opts.platform ?? process.platform) === "darwin" && isMacosTccErrorText(combinedErr);
  const detailLines = [
    result.error !== undefined ? `error: ${result.error}` : "",
    result.stderrTail !== undefined && result.stderrTail.trim().length > 0 ? `stderr tail: ${result.stderrTail.trim()}` : "",
    compactProxy.length > 0 ? `active proxy env: ${compactProxy}` : "",
  ].filter((line) => line.length > 0);
  const detail = detailLines.join("\n");

  let fix: string;
  if (geoBlocked) {
    fix =
      "Region/geo-block restriction detected. Route `agy` through a supported region via VPN or proxy (HTTP_PROXY / HTTPS_PROXY / ALL_PROXY), then run `herald doctor --network` to verify proxy routing and local proxy listeners.";
  } else if (tccBlocked) {
    fix =
      "macOS TCC permission denied (EPERM/EACCES). Grant Files & Folders (or Full Disk Access) in System Settings -> Privacy & Security to Terminal / Herald.app, run `herald doctor --fix`, or move repositories out of ~/Desktop, ~/Documents, and ~/Downloads.";
  } else if (isDefault) {
    fix =
      "Run `agy` once in a terminal to finish first-run setup/login, then try `agy acp --stdio` by hand and re-run `herald doctor`." +
      (compactProxy.length > 0 ? " Run `herald doctor --network` to verify your active proxy settings." : "");
  } else {
    fix = `Verify \`${commandDisplay}\` starts over stdio and speaks ACP protocol version 1, then re-run \`herald doctor\`.`;
  }

  return {
    check: {
      id: "agy-acp",
      label,
      status: "fail",
      summary: geoBlocked
        ? `\`${commandDisplay}\` blocked by region/geo-block restriction`
        : tccBlocked
          ? `\`${commandDisplay}\` failed with macOS TCC permission error`
          : `\`${commandDisplay}\` did not complete the initialize/session handshake`,
      ...(detail.length > 0 ? { detail } : {}),
      fix,
    },
    geoBlocked,
  };
}

function checkConfig(opts: DoctorOptions): { check: DoctorCheck; config: ReturnType<typeof loadConfig> | null } {
  try {
    const loaded = loadConfig(opts.homeDir);
    const summary = `config.json valid (profile ${loaded.config.profile}, mode ${loaded.config.execution.mode}, ws port ${loaded.config.wsPort})`;
    return { check: { id: "config", label: "config.json", status: "ok", summary }, config: loaded };
  } catch (err) {
    const message = err instanceof ConfigError ? err.message : errorMessage(err);
    return {
      check: {
        id: "config",
        label: "config.json",
        status: "fail",
        summary: "config.json could not be loaded",
        detail: message,
        fix: `Run \`herald init\` (add --force to overwrite) or fix the lines listed above in ${path.join(opts.homeDir, "config.json")}.`,
      },
      config: null,
    };
  }
}

function checkProjects(config: ReturnType<typeof loadConfig> | null): DoctorCheck {
  if (config === null) {
    return { id: "projects", label: "projects", status: "skip", summary: "skipped: config.json invalid" };
  }
  const projects = config.config.projects;
  if (projects.length === 0) {
    // The daemon refuses to start with zero projects (runDaemon fails fast),
    // so this is blocking, not a warning.
    return {
      id: "projects",
      label: "projects",
      status: "fail",
      summary: "no projects configured (the daemon refuses to start without at least one)",
      fix: "Add one: `herald project add <slug> --path <repo-dir>`, then start the daemon.",
    };
  }
  const missing = projects.flatMap((project) => project.paths.filter((p) => !existsSync(p)).map((p) => `${project.slug}: ${p}`));
  const detail = projects.map((project) => `${project.slug} -> ${project.paths.join(", ")} (base ${project.defaultBranch})`).join("\n");
  if (missing.length > 0) {
    return {
      id: "projects",
      label: "projects",
      status: "warn",
      summary: `${projects.length} project(s), ${missing.length} path(s) do not exist`,
      detail: `${detail}\nmissing: ${missing.join("; ")}`,
      fix: "Fix the paths in config.json (or `herald project add` again after --force) so every listed directory exists.",
    };
  }
  return { id: "projects", label: "projects", status: "ok", summary: `${projects.length} project(s), all paths exist`, detail };
}

/**
 * Cron jobs (memory-facts II spec §4.2): a job may name a `project`, and its
 * prompt runs then get that project's facts appendix. `cron add` refuses an
 * unknown slug, but a project can leave the config afterwards — such a job
 * still runs (without its facts), so this is a warning naming the job and both
 * ways out. No jobs → ok without a detail; an invalid config.json → skip.
 */
function checkCronJobs(config: ReturnType<typeof loadConfig> | null): DoctorCheck {
  if (config === null) {
    return { id: "cron", label: "cron jobs", status: "skip", summary: "skipped: config.json invalid" };
  }
  const jobs = config.config.cronJobs;
  const line = (job: AppConfig["cronJobs"][number]): string =>
    `${job.id} -> ${jobKind(job)}${job.project === undefined ? "" : `, project "${job.project}"`}`;
  if (jobs.length === 0) {
    return { id: "cron", label: "cron jobs", status: "ok", summary: "no cron jobs" };
  }
  const slugs = new Set(config.config.projects.map((project) => project.slug));
  const stale = jobs.filter((job) => job.project !== undefined && !slugs.has(job.project));
  if (stale.length > 0) {
    return {
      id: "cron",
      label: "cron jobs",
      status: "warn",
      summary: `${jobs.length} job(s), ${stale.length} with a project that is not configured (they still run, without their facts)`,
      detail: stale.map(line).join("\n"),
      fix: 'Drop --project from a job (remove its "project" key in config.json, or `herald cron remove <id>` and add it again without --project) or add the project: `herald project add <slug> --path <repo-dir>`.',
    };
  }
  return {
    id: "cron",
    label: "cron jobs",
    status: "ok",
    summary: `${jobs.length} job(s), every project they name is configured`,
    detail: jobs.map(line).join("\n"),
  };
}

function checkPrivateFiles(opts: DoctorOptions): DoctorCheck {
  const lines: string[] = [];
  let status: CheckStatus = "ok";
  const fixes: string[] = [];
  for (const name of [".env", "daemon.token"]) {
    const filePath = path.join(opts.homeDir, name);
    let mode: number | null = null;
    try {
      const st = statSync(filePath);
      mode = st.mode;
    } catch {
      mode = null;
    }
    if (mode === null) {
      lines.push(name === ".env" ? `${name}: absent (optional; add TELEGRAM_BOT_TOKEN here)` : `${name}: absent (created by herald init)`);
      if (name === "daemon.token") {
        status = worst(status, "warn");
        fixes.push("Run `herald init` to create daemon.token.");
      }
      continue;
    }
    if ((mode & 0o077) !== 0) {
      lines.push(`${name}: mode ${formatMode(mode)} — readable by other users`);
      status = worst(status, "fail");
      fixes.push(`chmod 600 ${filePath}`);
    } else {
      lines.push(`${name}: mode ${formatMode(mode)}`);
    }
  }
  const check: DoctorCheck = {
    id: "env-perms",
    label: "private files",
    status,
    summary: status === "fail" ? "secrets are readable by other users" : status === "warn" ? "daemon.token missing" : ".env and daemon.token are private (0600)",
    detail: lines.join("\n"),
  };
  if (fixes.length > 0) check.fix = fixes.join("; ");
  return check;
}

// ---------------------------------------------------------------------------
// Event hooks (chat-ops spec §6)
// ---------------------------------------------------------------------------

/** Hint per hook-file problem (text for the detail line, fix for the hint). */
function hookProblemText(problem: HookFileProblem): { text: string; fix: (filePath: string) => string } {
  switch (problem) {
    case "not_a_regular_file":
      return { text: "not a regular file (directories, sockets and the like never run)", fix: (filePath) => `remove ${filePath}` };
    case "not_owned_by_user":
      return { text: "owned by another user — skipped by the daemon", fix: (filePath) => `remove ${filePath} (or: sudo chown $(whoami) ${filePath})` };
    case "writable_by_group_or_other":
      return { text: "writable by group/others — skipped by the daemon", fix: (filePath) => `chmod go-w ${filePath}` };
    case "not_executable":
      return { text: "not executable — skipped by the daemon", fix: (filePath) => `chmod +x ${filePath}` };
  }
}

/**
 * Reports every file in `hooks/`: the daemon runs only executables owned by
 * the current user, not writable by group/others, and named `<event>` or
 * `<event>.<ext>`. A file that fails any of these is a `warn` (the daemon
 * skips it silently apart from its log line); an empty or absent directory is
 * fine. `hooks.enabled: false` downgrades the check to `skip`.
 */
function checkHooks(opts: DoctorOptions, config: AppConfig | null): DoctorCheck {
  const hooksDir = path.join(opts.homeDir, HOOK_DIR_NAME);
  if (!existsSync(hooksDir)) {
    return {
      id: "hooks",
      label: "event hooks",
      status: "skip",
      summary: "hooks/ absent (created by herald init)",
      detail: `no directory at ${hooksDir}`,
    };
  }
  const files = inspectHookFiles(hooksDir, process.getuid?.() ?? null);
  const disabled = config !== null && config.hooks.enabled === false;
  const lines: string[] = [];
  const fixes: string[] = [];
  let problems = 0;
  if (files.length === 0) {
    lines.push("hooks/ is empty — no lifecycle hooks installed");
  }
  for (const file of files) {
    const problem = file.ok ? null : (file.problem ?? "not_a_regular_file");
    if (problem !== null) {
      const { text, fix } = hookProblemText(problem);
      problems += 1;
      lines.push(`${file.name}: ${text}`);
      fixes.push(fix(file.path));
    } else if (file.event === null) {
      problems += 1;
      lines.push(`${file.name}: never runs — not named after a known event (${HOOK_EVENT_NAMES.join(", ")})`);
      fixes.push(`rename ${file.path} to <event> or <event>.<ext>`);
    } else {
      lines.push(`${file.name}: ok (fires on ${file.event})`);
    }
  }
  const check: DoctorCheck = {
    id: "hooks",
    label: "event hooks",
    status: disabled ? "skip" : problems > 0 ? "warn" : "ok",
    summary: disabled
      ? `event hooks are disabled in config.json (hooks.enabled: false)`
      : problems > 0
        ? `${problems} hook file(s) need attention`
        : `${files.length} hook file(s) ready`,
    detail: lines.join("\n"),
  };
  if (problems > 0) check.fix = fixes.join("; ");
  return check;
}

/**
 * Persona and memory files (chat-ops spec §7): soul.md / user.md / memory.md
 * in the hub home. A file over its `memory.*MaxChars` limit is cut when
 * injected into the prompt, so each one warns with the numbers and the fix;
 * absent files (a home from before `init` wrote templates) and untouched
 * templates are fine — they simply contribute nothing. The check then walks
 * the project facts files (memory-facts spec §3.2), `projects/<slug>/memory.md`
 * of every configured project: unreadable and over-limit files warn with a
 * fix that names `--project <slug>`. A project without a file (the file is
 * created lazily by the first `memory add … --project`) adds no line, so a
 * home without project facts keeps the report byte-identical. A file that is
 * still within its limit but at ≥ 90 % of it (memory-facts spec §3.2) warns
 * with `memory consolidate` as the fix — `--to <kind>` for user.md / memory.md,
 * `--project <slug>` for a project file; soul.md is persona prose, so its fix
 * is to shorten it by hand. A home with no such file keeps the report
 * byte-identical.
 */
function checkMemory(opts: DoctorOptions, config: AppConfig | null): DoctorCheck {
  if (config === null) {
    return { id: "memory", label: "persona and memory files", status: "skip", summary: "skipped: config.json invalid" };
  }
  const memory = loadMemoryFiles(opts.homeDir, config);
  const lines: string[] = [];
  const fixes: string[] = [];
  let problems = 0;
  let present = 0;
  let near = 0;
  for (const status of memory.files) {
    const file = memoryFileSpec(status.kind).file;
    if (!status.exists) {
      lines.push(`${file}: absent (herald init writes a commented template)`);
    } else if (status.unreadable) {
      present += 1;
      problems += 1;
      lines.push(`${file}: unreadable (check its permissions) — nothing is injected`);
      fixes.push(`chmod 600 ${file}`);
    } else if (status.chars === 0) {
      present += 1;
      lines.push(`${file}: comments only — nothing is injected`);
    } else if (status.truncated) {
      present += 1;
      problems += 1;
      lines.push(memoryFileWarning(status));
      fixes.push(`shorten ${file}: herald memory show --file ${status.kind}, then memory remove "<substring>"`);
    } else if (isMemoryNearlyFull(status.chars, status.limit)) {
      present += 1;
      near += 1;
      if (status.kind === "soul") {
        lines.push(soulNearlyFullWarning(status));
        fixes.push(`shorten soul.md: herald memory show --file soul`);
      } else {
        lines.push(memoryNearlyFullWarning(status));
        fixes.push(`run "herald memory consolidate --to ${status.kind}"`);
      }
    } else {
      present += 1;
      lines.push(`${file}: ${status.chars}/${status.limit} chars (memory.${memoryFileSpec(status.kind).limitKey})`);
    }
  }
  let projectPresent = 0;
  for (const project of config.projects) {
    const status = loadProjectMemory(opts.homeDir, project.slug, config);
    const file = projectMemoryFileLabel(project.slug);
    if (!status.exists) continue;
    projectPresent += 1;
    if (status.unreadable) {
      problems += 1;
      lines.push(`${file}: unreadable (check its permissions) — nothing is injected`);
      fixes.push(`chmod 600 ${file}`);
    } else if (status.chars === 0) {
      lines.push(`${file}: comments only — nothing is injected`);
    } else if (status.truncated) {
      problems += 1;
      lines.push(projectMemoryWarning(status));
      fixes.push(`shorten ${file}: herald memory show --project ${project.slug}, then memory remove "<substring>" --project ${project.slug}`);
    } else if (isMemoryNearlyFull(status.chars, status.limit)) {
      near += 1;
      lines.push(projectMemoryNearlyFullWarning(status));
      fixes.push(`run "herald memory consolidate --project ${project.slug}"`);
    } else {
      lines.push(`${file}: ${status.chars}/${status.limit} chars (memory.projectMaxChars)`);
    }
  }
  const nearNote = near > 0 ? `; ${near} near ${near === 1 ? "its" : "their"} limit (at least 90 %)` : "";
  const check: DoctorCheck = {
    id: "memory",
    label: "persona and memory files",
    status: problems > 0 || near > 0 ? "warn" : "ok",
    summary:
      problems > 0
        ? `${problems} memory file(s) need attention (unreadable or over their limit)${nearNote}`
        : `${present} of 3 memory file(s) present, all within their limits` +
          (projectPresent > 0 ? `; ${projectPresent} project fact file(s) within their limits` : "") +
          nearNote,
    detail: lines.join("\n"),
  };
  if (problems > 0 || near > 0) check.fix = fixes.join("; ");
  return check;
}

/** Non-dot directory entries under one tier root (candidates even when broken). */
function skillDirCount(dir: string): number {
  let entries;
  try {
    entries = readdirSync(dir, { withFileTypes: true });
  } catch {
    return 0;
  }
  let count = 0;
  for (const entry of entries) {
    if (entry.name.startsWith(".")) continue;
    if (entry.isDirectory() || entry.isSymbolicLink()) count += 1;
  }
  return count;
}

function statMode(target: string): number | null {
  try {
    return statSync(target).mode;
  } catch {
    return null;
  }
}

/**
 * `skills` check (spec §13): tier roots + permissions, loaded / shadowed /
 * disabled counts, every SkillProblem as a warning with its fix hint. Read-only:
 * never chmods, only reports. Fails when the profile tier root exists with
 * group/other bits, or when (enabled) the tiers hold skill directories but not
 * a single valid skill loaded.
 */
function checkSkills(opts: DoctorOptions, config: AppConfig | null): DoctorCheck {
  if (config === null) {
    return { id: "skills", label: "skills", status: "skip", summary: "skipped: config.json invalid" };
  }
  if (!config.skills.enabled) {
    return { id: "skills", label: "skills", status: "skip", summary: "skipped: skills disabled in config" };
  }

  // Profile tier + every configured project tier; the repo tier is a
  // per-worktree fact, not a hub-home one, so it is not scanned here.
  // loadSkillCatalog always includes the profile tier, so per-project loads
  // overlap with the profile-only load: merge with last-wins dedupe (skill
  // id / root scope+slug / problem code+dir) so nothing is counted twice and
  // shadowing comes from the most complete catalog.
  const catalogs = [loadSkillCatalog({ homeDir: opts.homeDir, config })];
  for (const project of config.projects) {
    catalogs.push(loadSkillCatalog({ homeDir: opts.homeDir, config, project }));
  }
  const skillsById = new Map<string, SkillRecord>();
  const rootsByKey = new Map<string, SkillRoot>();
  const problemByKey = new Map<string, SkillProblem>();
  for (const catalog of catalogs) {
    for (const skill of catalog.skills) {
      // Per-project catalogs recompute `shadowedBy` for the shared profile tier:
      // never let a later project's view clear a shadowing that an earlier one saw.
      const existing = skillsById.get(skill.id);
      if (existing !== undefined && existing.shadowedBy !== null && skill.shadowedBy === null) continue;
      skillsById.set(skill.id, skill);
    }
    for (const root of catalog.roots) rootsByKey.set(`${root.scope}|${root.projectSlug ?? ""}`, root);
    for (const problem of catalog.problems) problemByKey.set(`${problem.code}|${problem.dir}`, problem);
  }
  const skills = [...skillsById.values()];
  const roots = [...rootsByKey.values()];
  const problems = [...problemByKey.values()];

  const detailLines: string[] = [];
  const fixes: string[] = [];
  let status: CheckStatus = "ok";

  for (const root of roots) {
    const mode = root.exists ? statMode(root.dir) : null;
    const modeText = mode !== null ? `mode ${formatMode(mode)}` : "absent";
    const tierLabel = root.scope === "profile" ? "profile" : root.scope === "project" ? `project ${root.projectSlug}` : "repo";
    detailLines.push(`${tierLabel}: ${root.dir} (${modeText})`);
  }

  // Profile tier root must stay private (0700): group/other bits fail the check.
  const profileRoot = roots.find((root) => root.scope === "profile");
  let profileRootLoose = false;
  if (profileRoot !== undefined && profileRoot.exists) {
    const mode = statMode(profileRoot.dir);
    if (mode !== null && (mode & 0o077) !== 0) {
      profileRootLoose = true;
      status = worst(status, "fail");
      fixes.push(`chmod 700 ${profileRoot.dir}`);
    }
  }

  // Every SkillProblem is a warning with its fix hint.
  for (const problem of problems) {
    detailLines.push(`${problem.code} — ${problem.dir} — ${problem.fix}`);
    fixes.push(problem.fix);
    status = worst(status, "warn");
  }

  // Loaded skills whose directory or SKILL.md carries group/other bits.
  for (const skill of skills) {
    for (const target of [skill.dir, skill.skillMd]) {
      const mode = statMode(target);
      if (mode === null || (mode & 0o077) === 0) continue;
      detailLines.push(`loose permissions: ${target} mode ${formatMode(mode)}`);
      fixes.push(`chmod ${target === skill.dir ? "700" : "600"} ${target}`);
      status = worst(status, "warn");
    }
  }

  let skillDirTotal = 0;
  for (const root of roots) {
    if (root.exists) skillDirTotal += skillDirCount(root.dir);
  }
  const everySkillInvalid = skillDirTotal > 0 && skills.length === 0;
  if (everySkillInvalid) status = worst(status, "fail");

  // Hub-written skills (named by a create/patch/move ledger entry) must keep
  // the hub contract (spec §5): only name + description in the frontmatter and
  // a description that starts with "Use when ". Hand-written skills (the
  // example seeds, folders the user dropped in) are not held to it.
  const hubWritten = new Set(
    readLedger(opts.homeDir)
      .entries.filter((entry) => entry.action === "create" || entry.action === "patch" || entry.action === "move")
      .map((entry) => entry.skillId),
  );
  for (const skill of skills) {
    if (!hubWritten.has(skill.id)) continue;
    let text: string | null = null;
    try {
      text = readFileSync(skill.skillMd, "utf8");
    } catch {
      text = null;
    }
    const extraKeys = text === null ? [] : listFrontmatterKeys(text).filter((key) => key !== "name" && key !== "description");
    if (extraKeys.length > 0) {
      detailLines.push(`hub-written skill ${skill.id}: extra frontmatter key(s): ${extraKeys.join(", ")}`);
      fixes.push(`edit ${skill.skillMd}: keep only name and description in the frontmatter`);
      status = worst(status, "warn");
    }
    if (!skill.description.startsWith("Use when ")) {
      detailLines.push(`hub-written skill ${skill.id}: description does not start with "Use when "`);
      fixes.push(`edit ${skill.skillMd}: start the description with "Use when "`);
      status = worst(status, "warn");
    }
  }

  // Proposals waiting for the user (propose mode) and unreadable proposal files.
  const { proposals, corruptFiles } = listProposals(opts.homeDir);
  const pending = proposals.filter((proposal) => proposal.status === "pending");
  if (pending.length > 0) {
    detailLines.push(`pending skill proposals: ${pending.map((proposal) => proposal.id).join(", ")}`);
    fixes.push("herald skill proposals list, then herald skill proposals apply <id> | drop <id>");
    status = worst(status, "warn");
  }
  if (corruptFiles > 0) {
    detailLines.push(`${corruptFiles} unreadable proposal file(s) under ${proposalsDir(opts.homeDir)}`);
    fixes.push("remove or fix the unreadable proposal file(s)");
    status = worst(status, "warn");
  }

  const active = skills.filter((skill) => skill.shadowedBy === null && !skill.disabled).length;
  const shadowed = skills.filter((skill) => skill.shadowedBy !== null).length;
  const disabled = skills.filter((skill) => skill.disabled).length;
  let summary = `${active} active, ${shadowed} shadowed, ${disabled} disabled, ${problems.length} problem(s)`;
  if (pending.length > 0) summary += `, ${pending.length} pending proposal(s)`;
  if (profileRootLoose) summary = "the profile skills directory is readable by other users";
  else if (everySkillInvalid) summary = "every skill is invalid";

  const check: DoctorCheck = {
    id: "skills",
    label: "skills",
    status,
    summary,
    detail: detailLines.join("\n"),
  };
  if (fixes.length > 0) {
    check.fix = [...new Set(fixes)].join("; ");
  }
  return check;
}

/** `<n>d ago` / `<n>h ago` / `<n>m ago` for a unix-seconds timestamp; `never` for null. */
function agoText(seconds: number | null, now: number): string {
  if (seconds === null) return "never";
  const delta = Math.max(0, now - seconds);
  if (delta >= 86400) return `${Math.floor(delta / 86400)}d ago`;
  if (delta >= 3600) return `${Math.floor(delta / 3600)}h ago`;
  return `${Math.max(1, Math.floor(delta / 60))}m ago`;
}

const PROPOSAL_STALE_SECONDS = 7 * 86400;

/**
 * `curator` check (spec §13): enabled / paused, last sweep, next sweep, the
 * pending proposal count. Warns when the curator is paused, when a pending
 * proposal is older than 7 days, or when the configured thresholds cannot
 * produce a stale report (staleAfterDays not below archiveAfterDays). Read-only.
 */
function checkCurator(opts: DoctorOptions, config: AppConfig | null, now: number): DoctorCheck {
  if (config === null) {
    return { id: "curator", label: "skills curator", status: "skip", summary: "skipped: config.json invalid" };
  }
  if (!config.skills.enabled) {
    return { id: "curator", label: "skills curator", status: "skip", summary: "skipped: skills disabled in config" };
  }
  const curator = config.skills.curator;
  if (!curator.enabled) {
    return { id: "curator", label: "skills curator", status: "skip", summary: "skipped: curator disabled in config" };
  }
  const state = readCuratorState(opts.homeDir);
  const detailLines: string[] = [];
  const fixes: string[] = [];
  let status: CheckStatus = "ok";

  const pending = listProposals(opts.homeDir).proposals.filter((proposal) => proposal.status === "pending");
  const staleProposals = pending.filter((proposal) => now - proposal.ts > PROPOSAL_STALE_SECONDS);
  if (state.paused) {
    detailLines.push("the curator is paused: no automatic sweep runs");
    fixes.push("herald curator resume");
    status = worst(status, "warn");
  }
  if (staleProposals.length > 0) {
    detailLines.push(`pending skill proposals older than 7 days: ${staleProposals.map((proposal) => proposal.id).join(", ")}`);
    fixes.push("herald skill proposals list, then herald skill proposals apply <id> | drop <id>");
    status = worst(status, "warn");
  }
  if (curator.staleAfterDays >= curator.archiveAfterDays) {
    detailLines.push(`staleAfterDays (${curator.staleAfterDays}) is not below archiveAfterDays (${curator.archiveAfterDays}): skills are archived before they are ever reported stale`);
    fixes.push("set skills.curator.staleAfterDays below skills.curator.archiveAfterDays in config.json");
    status = worst(status, "warn");
  }

  let next = "due at the next idle window";
  if (state.paused) next = "paused";
  else if (state.lastSweepAt !== null) {
    const inSeconds = state.lastSweepAt + curator.intervalHours * 3600 - now;
    if (inSeconds > 0) next = `in ${Math.max(1, Math.ceil(inSeconds / 3600))}h`;
  }
  let summary = `${state.paused ? "paused" : "enabled"}, last sweep ${agoText(state.lastSweepAt, now)}, next sweep ${next}, ${state.runs} run(s)`;
  if (pending.length > 0) summary += `, ${pending.length} pending proposal(s)`;
  detailLines.push(
    `sweep every ${curator.intervalHours}h after ${curator.minIdleMinutes} idle minute(s); stale after ${curator.staleAfterDays}d, archive after ${curator.archiveAfterDays}d`,
  );
  detailLines.push(
    `consolidation ${curator.consolidate ? `on (from ${curator.consolidateMinSkills} agent skills)` : "off"}`,
  );

  const check: DoctorCheck = {
    id: "curator",
    label: "skills curator",
    status,
    summary,
    detail: detailLines.join("\n"),
  };
  if (fixes.length > 0) check.fix = [...new Set(fixes)].join("; ");
  return check;
}

async function checkTelegram(
  opts: DoctorOptions,
  secrets: Record<string, string>,
): Promise<{ check: DoctorCheck; token: string | null }> {
  // The token comes from .env (loadSecrets), independent of config.json validity.
  const token = secrets.TELEGRAM_BOT_TOKEN?.trim() ?? "";
  if (token.length === 0) {
    return {
      check: { id: "telegram", label: "Telegram bot", status: "skip", summary: "TELEGRAM_BOT_TOKEN not set; Telegram channel disabled" },
      token: null,
    };
  }
  if (opts.lightweight === true && opts.telegramGetMe === undefined) {
    let bound = false;
    const dbPath = path.join(opts.homeDir, "hub.db");
    if (existsSync(dbPath)) {
      try {
        const probeDb = new Database(dbPath, { readonly: true });
        try {
          const row = probeDb
            .query<{ value: string }, [string]>("SELECT value FROM hub_state WHERE key = ?")
            .get("telegram_chat_id");
          bound = Boolean(row?.value && row.value.trim().length > 0);
        } finally {
          probeDb.close();
        }
      } catch {
        // Best-effort check only; do not fail Telegram doctor check on DB read issues.
      }
    }
    return {
      check: {
        id: "telegram",
        label: "Telegram bot",
        status: "ok",
        summary: bound
          ? "token configured and chat bound (live getMe skipped in lightweight check)"
          : "token configured; awaiting /start in Telegram to bind chat (live getMe skipped in lightweight check)",
      },
      token,
    };
  }
  const getMe = opts.telegramGetMe ?? defaultTelegramGetMe(opts.fetch);
  let result: TelegramGetMeResult;
  try {
    result = await getMe(token);
  } catch (err) {
    result = { ok: false, unauthorized: false, error: err instanceof Error ? err.name : "error" };
  }
  if (result.ok) {
    let summary = `getMe OK: @${result.username} (id ${result.id})`;
    const dbPath = path.join(opts.homeDir, "hub.db");
    if (existsSync(dbPath)) {
      try {
        const probeDb = new Database(dbPath, { readonly: true });
        try {
          const row = probeDb
            .query<{ value: string }, [string]>("SELECT value FROM hub_state WHERE key = ?")
            .get("telegram_chat_id");
          if (!row || !row.value || row.value.trim().length === 0) {
            summary += "; awaiting /start in Telegram to bind chat";
          }
        } finally {
          probeDb.close();
        }
      } catch {
        // Best-effort check only; do not fail Telegram doctor check on DB read issues.
      }
    }
    return {
      check: { id: "telegram", label: "Telegram bot", status: "ok", summary },
      token,
    };
  }
  if (result.unauthorized) {
    return {
      check: {
        id: "telegram",
        label: "Telegram bot",
        status: "fail",
        summary: `Telegram rejected the bot token (${result.error})`,
        detail: "The token value is never printed; it is only redacted.",
        fix: "Check TELEGRAM_BOT_TOKEN in .env (copy it again from @BotFather) and restart the daemon.",
      },
      token,
    };
  }
  const proxySummary = inspectProxyEnv(opts.env);
  const compactProxy = formatCompactProxyHint(proxySummary);
  return {
    check: {
      id: "telegram",
      label: "Telegram bot",
      status: "warn",
      summary: `Telegram API check failed (${result.error})`,
      ...(compactProxy.length > 0 ? { detail: `active proxy env: ${compactProxy}` } : {}),
      fix:
        "Check the network connection; the daemon retries automatically when api.telegram.org is reachable." +
        (compactProxy.length > 0 ? " Run `herald doctor --network` to verify proxy routing." : ""),
    },
    token,
  };
}

function checkSqlite(opts: DoctorOptions): DoctorCheck {
  const dbPath = path.join(opts.homeDir, "hub.db");
  if (!existsSync(dbPath)) {
    return { id: "sqlite", label: "SQLite hub.db", status: "ok", summary: "hub.db not created yet (the daemon creates it on first start)" };
  }
  const run = opts.quickCheck ?? defaultQuickCheck;
  let result: SqliteQuickCheck;
  try {
    result = run(dbPath);
  } catch (err) {
    result = { ok: false, detail: errorMessage(err) };
  }
  return result.ok
    ? { id: "sqlite", label: "SQLite hub.db", status: "ok", summary: "hub.db integrity OK", detail: result.detail }
    : {
        id: "sqlite",
        label: "SQLite hub.db",
        status: "fail",
        summary: "hub.db failed the integrity check",
        detail: result.detail,
        fix: "Stop the daemon (`herald service stop`), back up and remove hub.db*, then start again (an empty database is created).",
      };
}

export function describeLaunchdState(state: LaunchdServiceState): { status: CheckStatus; state: string; summary: string; fix?: string } {
  if (state.installed === false) {
    return { status: "warn", state: "not-installed", summary: "launchd agent not installed (daemon must be started by hand with `herald daemon`)", fix: "Run `herald service install` to register the login agent." };
  }
  if (!state.loaded) {
    return { status: "warn", state: "stopped", summary: "installed but stopped (booted out)", fix: "Run `herald service start`." };
  }
  if (state.running) {
    return { status: "ok", state: "running", summary: `running${state.pid !== null ? ` (pid ${state.pid})` : ""}` };
  }
  return {
    status: "fail",
    state: "loaded-not-running",
    summary: `loaded but not running${state.lastExitCode !== null ? ` (last exit code ${state.lastExitCode})` : ""}`,
    fix: "Inspect `herald logs --lines 200`, fix the cause, then `herald service restart`.",
  };
}

async function checkLaunchd(
  opts: DoctorOptions,
  config: ReturnType<typeof loadConfig> | null,
  secretValues: string[],
): Promise<DoctorCheck> {
  if ((opts.platform ?? process.platform) !== "darwin") {
    return { id: "launchd", label: "launchd service", status: "skip", summary: "skipped: not macOS" };
  }
  const osHomeDir = opts.env.HOME?.trim() ?? "";
  if (osHomeDir.length === 0) {
    return { id: "launchd", label: "launchd service", status: "warn", summary: "$HOME is not set; cannot locate the LaunchAgents plist", fix: "Set $HOME and re-run `herald doctor`." };
  }
  const profile = config?.config.profile ?? "default";
  const read = opts.readLaunchdState ?? (async (inner) => readLaunchdServiceState({ profile: inner.profile, osHomeDir: inner.osHomeDir, runLaunchctl: createRedactingLaunchctlRunner(inner.secretValues) }));
  let state: LaunchdServiceState;
  try {
    state = await read({ profile, osHomeDir, secretValues });
  } catch (err) {
    return { id: "launchd", label: "launchd service", status: "warn", summary: `launchctl query failed (${errorMessage(err)})`, fix: "Check that `launchctl` works (`launchctl print gui/$(id -u)`)." };
  }
  const described = describeLaunchdState(state);
  let status = described.status;
  let summary = described.summary;
  let fix = described.fix;
  const detailLines = [
    `profile ${profile}${state.plistPath !== null ? `, plist ${state.plistPath}` : ""}`,
    state.print.stderr.trim().length > 0 ? `launchctl: ${state.print.stderr.trim()}` : "",
  ].filter((line) => line.length > 0);

  if (state.installed === true && state.plistPath !== null && existsSync(state.plistPath)) {
    try {
      const plistXml = readFileSync(state.plistPath, "utf8");
      const argv = parseLaunchdProgramArguments(plistXml);
      const staleArg = argv.find((arg) => isStaleCellarPath(arg));
      if (staleArg !== undefined) {
        const missing = !existsSync(staleArg);
        if (missing) {
          status = "fail";
          summary = `plist pins missing Homebrew Cellar path (${staleArg})`;
        } else if (status === "ok") {
          status = "warn";
          summary = `${described.summary}; plist pins stale Homebrew Cellar path (${staleArg})`;
        } else {
          detailLines.push(`stale Cellar path: ${staleArg}`);
        }
        fix = "Run `herald doctor --fix` or `herald service install` to switch to an upgrade-safe path.";
      }
    } catch {
      // Ignore unreadable plist here; private-files / launchctl already cover it.
    }
  }

  const detail = detailLines.join("\n");
  return {
    id: "launchd",
    label: "launchd service",
    status,
    summary,
    ...(detail.length > 0 ? { detail } : {}),
    ...(fix !== undefined ? { fix } : {}),
  };
}

/**
 * Returns configured project paths living under macOS TCC-protected folders
 * (`~/Desktop`, `~/Documents`, `~/Downloads`).
 */
export function findMacosTccProtectedPaths(projectPaths: string[], osHomeDir: string): string[] {
  const base = path.resolve(osHomeDir);
  const protectedRoots = ["Desktop", "Documents", "Downloads"].map((name) => path.join(base, name));
  const hits: string[] = [];
  for (const raw of projectPaths) {
    const resolved = path.resolve(raw);
    const matched = protectedRoots.some((root) => resolved === root || resolved.startsWith(`${root}${path.sep}`));
    if (matched) hits.push(raw);
  }
  return [...new Set(hits)];
}

/**
 * Migrates a legacy `guardrails.denyPatterns` entry (`git\s+push\s+.*--force`)
 * to default-branch-only force-push denies while ensuring feature-branch force
 * push stays gated by human approval (`requireApprovalPatterns`).
 * Returns true when `config.json` was modified.
 */
export function migrateLegacyForcePushGuardrails(configPath: string): boolean {
  if (!existsSync(configPath)) return false;
  let parsed: unknown;
  try {
    parsed = JSON.parse(readFileSync(configPath, "utf8"));
  } catch {
    return false;
  }
  if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed)) return false;
  const root = parsed as Record<string, unknown>;
  const guardrails = root.guardrails;
  if (guardrails === null || typeof guardrails !== "object" || Array.isArray(guardrails)) return false;
  const g = guardrails as Record<string, unknown>;
  if (!Array.isArray(g.denyPatterns) || !g.denyPatterns.includes(LEGACY_FORCE_PUSH_DENY_PATTERN)) {
    return false;
  }

  const nextDeny: string[] = [];
  for (const entry of g.denyPatterns) {
    if (typeof entry !== "string") continue;
    if (entry === LEGACY_FORCE_PUSH_DENY_PATTERN) {
      for (const replacement of FORCE_PUSH_DEFAULT_BRANCH_DENY_PATTERNS) {
        if (!nextDeny.includes(replacement)) nextDeny.push(replacement);
      }
    } else if (!nextDeny.includes(entry)) {
      nextDeny.push(entry);
    }
  }
  for (const replacement of FORCE_PUSH_DEFAULT_BRANCH_DENY_PATTERNS) {
    if (!nextDeny.includes(replacement)) nextDeny.push(replacement);
  }
  g.denyPatterns = nextDeny;

  const existingAsk = Array.isArray(g.requireApprovalPatterns)
    ? g.requireApprovalPatterns.filter((entry): entry is string => typeof entry === "string")
    : [...DEFAULT_REQUIRE_APPROVAL_PATTERNS];
  const nextAsk = [...existingAsk];
  if (!nextAsk.includes(FORCE_PUSH_ANY_PATTERN)) {
    nextAsk.push(FORCE_PUSH_ANY_PATTERN);
  }
  g.requireApprovalPatterns = nextAsk;

  const tmpPath = `${configPath}.tmp.${process.pid}.${Date.now()}`;
  try {
    writeFileSync(tmpPath, `${JSON.stringify(root, null, 2)}\n`, { mode: 0o600 });
    chmodSync(tmpPath, 0o600);
    renameSync(tmpPath, configPath);
  } catch (err) {
    rmSync(tmpPath, { force: true });
    throw err;
  }
  return true;
}

function replaceLegacyBroadRmRf(patterns: unknown): { changed: boolean; next: string[] } {
  if (!Array.isArray(patterns) || !patterns.includes(LEGACY_BROAD_RM_RF_PATTERN)) {
    return { changed: false, next: [] };
  }
  const next: string[] = [];
  for (const entry of patterns) {
    if (typeof entry !== "string") continue;
    const value = entry === LEGACY_BROAD_RM_RF_PATTERN ? DESTRUCTIVE_RM_RF_PATTERN : entry;
    if (!next.includes(value)) next.push(value);
  }
  return { changed: true, next };
}

/**
 * Migrates the legacy broad `rm\\s+-rf\\s+/` entry in
 * `guardrails.requireApprovalPatterns` (and any per-project
 * `projects[].guardrails.requireApprovalPatterns`) to the tightened
 * `DESTRUCTIVE_RM_RF_PATTERN` so benign `/tmp/...` and `scratch/` cleanup is
 * no longer hard-blocked without calling the supervisor.
 * Returns true when `config.json` was modified.
 */
export function migrateLegacyBroadRmRfGuardrails(configPath: string): boolean {
  if (!existsSync(configPath)) return false;
  let parsed: unknown;
  try {
    parsed = JSON.parse(readFileSync(configPath, "utf8"));
  } catch {
    return false;
  }
  if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed)) return false;
  const root = parsed as Record<string, unknown>;
  let changed = false;

  const guardrails = root.guardrails;
  if (guardrails !== null && typeof guardrails === "object" && !Array.isArray(guardrails)) {
    const g = guardrails as Record<string, unknown>;
    const res = replaceLegacyBroadRmRf(g.requireApprovalPatterns);
    if (res.changed) {
      g.requireApprovalPatterns = res.next;
      changed = true;
    }
  }

  if (Array.isArray(root.projects)) {
    for (const proj of root.projects) {
      if (proj === null || typeof proj !== "object" || Array.isArray(proj)) continue;
      const pg = (proj as Record<string, unknown>).guardrails;
      if (pg === null || typeof pg !== "object" || Array.isArray(pg)) continue;
      const pgRecord = pg as Record<string, unknown>;
      const res = replaceLegacyBroadRmRf(pgRecord.requireApprovalPatterns);
      if (res.changed) {
        pgRecord.requireApprovalPatterns = res.next;
        changed = true;
      }
    }
  }

  if (!changed) return false;

  const tmpPath = `${configPath}.tmp.${process.pid}.${Date.now()}`;
  try {
    writeFileSync(tmpPath, `${JSON.stringify(root, null, 2)}\n`, { mode: 0o600 });
    chmodSync(tmpPath, 0o600);
    renameSync(tmpPath, configPath);
  } catch (err) {
    rmSync(tmpPath, { force: true });
    throw err;
  }
  return true;
}

/**
 * Tightens permissive group/other permission bits on `<homeDir>/skills/` and
 * any `<homeDir>/projects/<slug>/skills/` trees (directories -> 0700, regular
 * files -> 0600; symlinks are skipped so targets outside `skills/` are never
 * modified). Returns the number of paths tightened.
 */
export function fixSkillsPermissions(homeDir: string): number {
  const roots: string[] = [path.join(homeDir, "skills")];
  const projectsDir = path.join(homeDir, "projects");
  try {
    const entries = readdirSync(projectsDir, { withFileTypes: true });
    for (const entry of entries) {
      if (entry.name.startsWith(".") || entry.isSymbolicLink() || !entry.isDirectory()) continue;
      roots.push(path.join(projectsDir, entry.name, "skills"));
    }
  } catch {
    // No projects/ directory yet.
  }

  let fixed = 0;
  const visit = (target: string): void => {
    let st: ReturnType<typeof lstatSync>;
    try {
      st = lstatSync(target);
    } catch {
      return;
    }
    if (st.isSymbolicLink()) return;
    if (st.isDirectory()) {
      if ((st.mode & 0o077) !== 0) {
        chmodSync(target, 0o700);
        fixed += 1;
      }
      let children: string[];
      try {
        children = readdirSync(target);
      } catch {
        return;
      }
      for (const name of children) {
        visit(path.join(target, name));
      }
    } else if (st.isFile()) {
      if ((st.mode & 0o077) !== 0) {
        chmodSync(target, 0o600);
        fixed += 1;
      }
    }
  };

  for (const root of roots) {
    visit(root);
  }
  return fixed;
}

function checkGuardrails(opts: DoctorOptions, config: ReturnType<typeof loadConfig> | null): DoctorCheck {
  if (config === null) {
    return { id: "guardrails", label: "guardrails", status: "skip", summary: "skipped: config.json invalid" };
  }
  const { mode, sandbox, denyPatterns, requireApprovalPatterns } = config.config.guardrails;
  const hasLegacyForcePush = denyPatterns.includes(LEGACY_FORCE_PUSH_DENY_PATTERN);
  const hasLegacyBroadRmRf =
    requireApprovalPatterns.includes(LEGACY_BROAD_RM_RF_PATTERN) ||
    config.config.projects.some(
      (project) => project.guardrails?.requireApprovalPatterns?.includes(LEGACY_BROAD_RM_RF_PATTERN) === true,
    );
  if (hasLegacyForcePush && hasLegacyBroadRmRf) {
    return {
      id: "guardrails",
      label: "guardrails",
      status: "warn",
      summary:
        "legacy force-push denyPattern and broad `rm\\s+-rf\\s+/` requireApprovalPattern block feature-branch pushes and benign /tmp or scratch cleanup",
      fix: "Run `herald doctor --fix` to migrate legacy force-push and rm -rf guardrail patterns.",
    };
  }
  if (hasLegacyForcePush) {
    return {
      id: "guardrails",
      label: "guardrails",
      status: "warn",
      summary: "legacy denyPattern hard-blocks feature-branch git push --force/--force-with-lease even after approval",
      fix: "Run `herald doctor --fix` to migrate force-push to human approval (keeping main/master force-push denied).",
    };
  }
  if (hasLegacyBroadRmRf) {
    return {
      id: "guardrails",
      label: "guardrails",
      status: "warn",
      summary:
        "legacy requireApprovalPattern `rm\\s+-rf\\s+/` blocks benign /tmp and scratch cleanup without calling the supervisor",
      fix: "Run `herald doctor --fix` to tighten the rm -rf pattern to destructive root, home, and system targets.",
    };
  }
  const defaultBranchDenied = FORCE_PUSH_DEFAULT_BRANCH_DENY_PATTERNS.every((p) => denyPatterns.includes(p));
  const featureAskGated = requireApprovalPatterns.includes(FORCE_PUSH_ANY_PATTERN);
  const policyNote =
    defaultBranchDenied && featureAskGated
      ? "main/master force-push denied, feature-branch force-push requires human approval"
      : `${denyPatterns.length} deny pattern(s), ${requireApprovalPatterns.length} approval pattern(s)`;

  const osSandboxRequested =
    sandbox === "os" || config.config.projects.some((project) => project.guardrails?.sandbox === "os");
  if (osSandboxRequested) {
    const avail = detectOsSandboxBackend({
      platform: (opts.platform ?? process.platform) as NodeJS.Platform,
      whichFn: (bin) => locateOnPath(bin, opts.env),
    });
    if (!avail.available) {
      return {
        id: "guardrails",
        label: "guardrails",
        status: "warn",
        summary: `mode ${mode}; OS sandbox enabled but unavailable (${avail.detail})`,
        fix: "Install bubblewrap (bwrap) on Linux or run `herald permissions set-sandbox off` to disable OS sandboxing.",
      };
    }
    return {
      id: "guardrails",
      label: "guardrails",
      status: "ok",
      summary: `mode ${mode}; ${policyNote}; sandbox os (${avail.backend})`,
    };
  }

  return {
    id: "guardrails",
    label: "guardrails",
    status: "ok",
    summary: `mode ${mode}; ${policyNote}`,
  };
}

function checkMacosTcc(opts: DoctorOptions, config: ReturnType<typeof loadConfig> | null): DoctorCheck {
  if ((opts.platform ?? process.platform) !== "darwin") {
    return { id: "macos-tcc", label: "macOS folder access", status: "skip", summary: "skipped: not macOS" };
  }
  if (config === null) {
    return { id: "macos-tcc", label: "macOS folder access", status: "skip", summary: "skipped: config.json invalid" };
  }
  const osHomeDir = opts.env.HOME?.trim() ?? "";
  if (osHomeDir.length === 0) {
    return { id: "macos-tcc", label: "macOS folder access", status: "skip", summary: "skipped: $HOME not set" };
  }
  const allPaths = config.config.projects.flatMap((project) => project.paths);
  const protectedPaths = findMacosTccProtectedPaths(allPaths, osHomeDir);
  if (protectedPaths.length === 0) {
    return { id: "macos-tcc", label: "macOS folder access", status: "ok", summary: "no projects in TCC-protected folders (Desktop/Documents/Downloads)" };
  }

  const blocked: string[] = [];
  for (const dir of protectedPaths) {
    if (!existsSync(dir)) continue;
    try {
      readdirSync(dir);
    } catch (err) {
      const code = (err as NodeJS.ErrnoException).code;
      if (code === "EPERM" || code === "EACCES") blocked.push(dir);
    }
  }
  if (blocked.length > 0) {
    const appPath = macosLauncherAppPath(osHomeDir);
    return {
      id: "macos-tcc",
      label: "macOS folder access",
      status: "fail",
      summary: `${blocked.length} project folder(s) blocked by macOS TCC (EPERM/EACCES)`,
      detail: blocked.join("\n"),
      fix: `Grant Files & Folders (or Full Disk Access) to ${appPath} (or run \`herald service install\` to set up Herald.app), or move repositories out of Desktop/Documents/Downloads.`,
    };
  }

  const plistPath = launchAgentPath(osHomeDir, config.config.profile);
  if (existsSync(plistPath)) {
    try {
      const argv = parseLaunchdProgramArguments(readFileSync(plistPath, "utf8"));
      if (argv[0] !== undefined && !isMacosLauncherPath(argv[0])) {
        return {
          id: "macos-tcc",
          label: "macOS folder access",
          status: "warn",
          summary: `${protectedPaths.length} project(s) live in macOS TCC-protected folder(s) while launchd runs a raw binary whose TCC grants reset on brew upgrade`,
          detail: protectedPaths.join("\n"),
          fix: "Run `herald doctor --fix` or `herald service install` to wrap the daemon in the persistent Herald.app launcher (or move repos out of Desktop/Documents/Downloads).",
        };
      }
    } catch {
      // Unreadable plist is surfaced by launchd/private-files checks.
    }
  }

  return {
    id: "macos-tcc",
    label: "macOS folder access",
    status: "ok",
    summary: `${protectedPaths.length} project(s) in TCC-protected folder(s), accessible`,
  };
}

// ---------------------------------------------------------------------------
// Runner
// ---------------------------------------------------------------------------

/** Redacts every text field of a check (defense in depth: nothing here should
 * ever carry a secret, but error tails come from external processes). */
function redactCheck(check: DoctorCheck, secrets: string[]): DoctorCheck {
  const out: DoctorCheck = { ...check, summary: redactSecrets(check.summary, secrets) };
  if (check.detail !== undefined) out.detail = redactSecrets(check.detail, secrets);
  if (check.fix !== undefined) out.fix = redactSecrets(check.fix, secrets);
  return out;
}

/**
 * `systemd service` check (Linux): the same four states and wording pattern as
 * `describeLaunchdState`, over `readSystemdServiceState`. A unit that is
 * enabled but inactive (stopped on purpose) is `stopped`; a unit in any other
 * non-active state (`failed`, `activating` in a crash loop) is
 * `loaded-not-running` and fails like a loaded-but-exited launchd agent.
 */
export function describeSystemdState(state: SystemdServiceState): { status: CheckStatus; state: string; summary: string; fix?: string } {
  if (state.installed === false) {
    return {
      status: "warn",
      state: "not-installed",
      summary: "systemd user unit not installed (daemon must be started by hand with `herald daemon`)",
      fix: "Run `herald service install` to register the login unit.",
    };
  }
  if (!state.loaded) {
    return { status: "warn", state: "stopped", summary: "installed but stopped (inactive)", fix: "Run `herald service start`." };
  }
  if (state.running) {
    return { status: "ok", state: "running", summary: `running${state.pid !== null ? ` (pid ${state.pid})` : ""}` };
  }
  return {
    status: "fail",
    state: "loaded-not-running",
    summary: `loaded but not running (state ${state.activeState})`,
    fix: `Inspect \`journalctl --user -u ${state.unit}\` and \`herald logs --lines 200\`, fix the cause, then \`herald service restart\`.`,
  };
}

async function checkSystemd(
  opts: DoctorOptions,
  config: ReturnType<typeof loadConfig> | null,
  secretValues: string[],
): Promise<DoctorCheck> {
  const osHomeDir = opts.env.HOME?.trim() ?? "";
  if (osHomeDir.length === 0) {
    return { id: "systemd", label: "systemd service", status: "warn", summary: "$HOME is not set; cannot locate the systemd user unit", fix: "Set $HOME and re-run `herald doctor`." };
  }
  const profile = config?.config.profile ?? "default";
  // An injected reader is the tool itself; otherwise `systemctl` must be on PATH.
  if (opts.readSystemdState === undefined && locateOnPath("systemctl", opts.env) === null) {
    return {
      id: "systemd",
      label: "systemd service",
      status: "warn",
      summary: "`systemctl` was not found on PATH; the systemd user unit cannot be managed here",
      fix: "Install systemd, or run the daemon in the foreground with `herald daemon`.",
    };
  }
  const read =
    opts.readSystemdState ??
    (async (inner) =>
      readSystemdServiceState({
        profile: inner.profile,
        osHomeDir: inner.osHomeDir,
        env: inner.env,
        runSystemctl: createRedactingSystemctlRunner(inner.secretValues),
      }));
  let state: SystemdServiceState;
  try {
    state = await read({ profile, osHomeDir, secretValues, env: opts.env });
  } catch (err) {
    return { id: "systemd", label: "systemd service", status: "warn", summary: `systemctl query failed (${errorMessage(err)})`, fix: "Check that `systemctl --user` works (`systemctl --user status`)." };
  }
  const described = describeSystemdState(state);
  const detail = [
    `profile ${profile}${state.unitPath !== null ? `, unit ${state.unitPath}` : ""}${state.enabled ? ", enabled at login" : ", not enabled"}`,
    state.isActive.stderr.trim().length > 0 ? `systemctl: ${state.isActive.stderr.trim()}` : "",
  ]
    .filter((line) => line.length > 0)
    .join("\n");
  return {
    id: "systemd",
    label: "systemd service",
    status: described.status,
    summary: described.summary,
    ...(detail.length > 0 ? { detail } : {}),
    ...(described.fix !== undefined ? { fix: described.fix } : {}),
  };
}

/**
 * Check #16 (`mcp`): validates profile- and project-scoped MCP servers in
 * `config.json` without ever printing resolved secret values. Only enabled
 * servers are validated; identical project overrides cloned from the profile
 * are skipped so errors are never reported twice.
 */
function checkMcp(
  opts: DoctorOptions,
  config: AppConfig | null,
  secretRecord: Record<string, string>,
  mcpCapabilities: { http?: boolean; sse?: boolean } | undefined,
): DoctorCheck {
  if (config === null) {
    return { id: "mcp", label: "MCP servers", status: "skip", summary: "skipped: config.json invalid" };
  }

  const hasProjectServers = config.projects.some((project) => (project.mcpServers?.length ?? 0) > 0);
  if (config.mcpServers.length === 0 && !hasProjectServers) {
    return { id: "mcp", label: "MCP servers", status: "ok", summary: "no MCP servers configured" };
  }

  const entries: Array<{ scope: "profile" | "project"; projectSlug?: string; server: McpServerConfig }> = [];
  const profileSerializedByName = new Map<string, string>();
  for (const server of config.mcpServers) {
    profileSerializedByName.set(server.name, JSON.stringify(server));
    entries.push({ scope: "profile", server });
  }
  for (const project of config.projects) {
    if (project.mcpServers === undefined || project.mcpServers.length === 0) continue;
    const projectNames = new Set(project.mcpServers.map((server) => server.name));
    const merged = mergeMcpServers(config.mcpServers, project.mcpServers);
    for (const server of merged) {
      if (!projectNames.has(server.name)) continue;
      if (profileSerializedByName.get(server.name) === JSON.stringify(server)) continue;
      entries.push({ scope: "project", projectSlug: project.slug, server });
    }
  }

  const detailLines: string[] = [];
  const fixes: string[] = [];
  const reportedIssues = new Set<string>();
  let enabledCount = 0;
  let disabledCount = 0;
  let issueCount = 0;

  for (const entry of entries) {
    const { server } = entry;
    const label = entry.scope === "profile" ? server.name : `${server.name} (project ${entry.projectSlug})`;
    if (!server.enabled) {
      disabledCount += 1;
      detailLines.push(`${label} (${server.type}): disabled`);
      continue;
    }
    enabledCount += 1;
    let serverIssues = 0;
    let emittedIssues = 0;
    const addIssue = (issue: string, fix: string): void => {
      serverIssues += 1;
      const dedupeKey = `${server.name}|${issue}`;
      if (reportedIssues.has(dedupeKey)) return;
      reportedIssues.add(dedupeKey);
      emittedIssues += 1;
      issueCount += 1;
      detailLines.push(`${label} (${server.type}): ${issue}`);
      fixes.push(fix);
    };

    if (server.type === "stdio") {
      if (path.isAbsolute(server.command)) {
        let st: ReturnType<typeof statSync> | null = null;
        try {
          st = statSync(server.command);
        } catch {
          st = null;
        }
        if (st === null || !st.isFile()) {
          addIssue(
            `stdio command "${server.command}" not found`,
            `install the MCP server binary or update "${server.name}" in config.json`,
          );
        } else if ((st.mode & 0o111) === 0) {
          addIssue(
            `stdio command "${server.command}" is not executable`,
            `chmod +x ${server.command}`,
          );
        }
      } else if (!server.command.includes("/")) {
        const resolved = locateOnPath(server.command, opts.env);
        if (resolved !== null) {
          addIssue(
            `bare stdio command "${server.command}" resolved to ${resolved} — ACP prefers absolute paths`,
            `use the absolute path ${resolved} for MCP server "${server.name}"`,
          );
        } else {
          addIssue(
            `bare stdio command "${server.command}" not found on PATH (and ACP prefers absolute paths)`,
            `install "${server.command}" or configure an absolute command path for MCP server "${server.name}"`,
          );
        }
      } else {
        addIssue(
          `stdio command "${server.command}" is not an absolute path; ACP prefers absolute paths`,
          `use an absolute command path for MCP server "${server.name}"`,
        );
      }
    } else if (server.type === "http") {
      if (mcpCapabilities !== undefined && mcpCapabilities.http !== true) {
        addIssue(
          "agent did not advertise http MCP capability",
          `upgrade agy or switch MCP server "${server.name}" to stdio transport`,
        );
      }
    } else if (server.type === "sse") {
      if (mcpCapabilities === undefined) {
        addIssue(
          'transport "sse" is not advertised by typical ACP agents (handshake capabilities unavailable)',
          `switch MCP server "${server.name}" to --transport http or --transport stdio`,
        );
      } else if (mcpCapabilities.sse !== true) {
        addIssue(
          'transport "sse" is not advertised by the ACP agent (agy acp --stdio typically supports stdio and http only)',
          `switch MCP server "${server.name}" to --transport http or --transport stdio`,
        );
      }
    }

    const vars = formatMcpVarStatus(server, secretRecord);
    for (const v of vars) {
      if (v.status === "missing") {
        addIssue(
          `missing env var ${v.name} (not set in .env)`,
          `add ${v.name}=... to ${path.join(opts.homeDir, ".env")}`,
        );
      } else if (v.status === "blocked") {
        addIssue(
          `blocked hub secret placeholder \${${v.name}} (forbidden in MCP servers)`,
          `remove \${${v.name}} from MCP server "${server.name}" in config.json`,
        );
      }
    }

    if (serverIssues === 0) {
      const varsText = vars.length > 0 ? `; vars: ${vars.map((v) => `${v.name}=${v.status}`).join(", ")}` : "";
      detailLines.push(`${label} (${server.type}): ok${varsText}`);
    } else if (emittedIssues === 0) {
      detailLines.push(`${label} (${server.type}): same issue(s) reported above`);
    }
  }

  let summary: string;
  if (issueCount > 0) {
    summary = `${issueCount} issue(s) across ${enabledCount} enabled MCP server(s)${disabledCount > 0 ? ` (${disabledCount} disabled)` : ""}`;
  } else if (enabledCount === 0) {
    summary = `${disabledCount} MCP server(s) configured, all disabled`;
  } else {
    summary = `${enabledCount} enabled MCP server(s) ready${disabledCount > 0 ? `, ${disabledCount} disabled` : ""}`;
  }

  const check: DoctorCheck = {
    id: "mcp",
    label: "MCP servers",
    status: issueCount > 0 ? "warn" : "ok",
    summary,
    detail: detailLines.join("\n"),
  };
  if (fixes.length > 0) {
    check.fix = [...new Set(fixes)].join("; ");
  }
  return check;
}

const MODEL_ROLES = ["hub", "worker", "complexWorker", "judge", "reflector", "curator"] as const;

/** Picks the closest available model ID for an unknown configured model ID. */
function suggestModelId(configured: string, available: readonly string[]): string | null {
  const target = configured.trim();
  if (target.length === 0 || available.length === 0) return null;
  const lower = target.toLowerCase();

  const exactVariant = available.find((id) => id.startsWith(`${target}-`));
  if (exactVariant !== undefined) return exactVariant;

  const lowerVariant = available.find((id) => id.toLowerCase().startsWith(`${lower}-`));
  if (lowerVariant !== undefined) return lowerVariant;

  const prefixMatch = available.find((id) => id.toLowerCase().startsWith(lower));
  if (prefixMatch !== undefined) return prefixMatch;

  const reversePrefix = available.find((id) => lower.startsWith(`${id.toLowerCase()}-`));
  if (reversePrefix !== undefined) return reversePrefix;

  const substringMatch = available.find((id) => {
    const candidate = id.toLowerCase();
    return candidate.includes(lower) || lower.includes(candidate);
  });
  if (substringMatch !== undefined) return substringMatch;

  const targetParts = lower.split("-").filter((part) => part.length > 0);
  const targetSet = new Set(targetParts);
  let best: string | null = null;
  let bestCharScore = 0;
  let bestTokenScore = 0;
  let bestPrefix = 0;
  let bestExtra = Number.POSITIVE_INFINITY;
  for (const id of available) {
    const parts = id.toLowerCase().split("-").filter((part) => part.length > 0);
    let prefix = 0;
    while (prefix < targetParts.length && prefix < parts.length && targetParts[prefix] === parts[prefix]) {
      prefix += 1;
    }
    const partSet = new Set(parts);
    let sharedTokens = 0;
    let sharedChars = 0;
    for (const part of targetSet) {
      if (partSet.has(part)) {
        sharedTokens += 1;
        sharedChars += part.length;
      }
    }
    const extra = Math.abs(parts.length - targetParts.length);
    // Weight shared hyphen tokens by character length so substantive family names
    // ("helium", 6 chars) beat single-digit version tokens ("4", 1 char), e.g.
    // `gemini-4-helium-medium` -> `gemini-helium-medium` over `gemini-4-neon-medium`.
    if (
      sharedChars > bestCharScore ||
      (sharedChars === bestCharScore && sharedTokens > bestTokenScore) ||
      (sharedChars === bestCharScore && sharedTokens === bestTokenScore && prefix > bestPrefix) ||
      (sharedChars === bestCharScore && sharedTokens === bestTokenScore && prefix === bestPrefix && extra < bestExtra)
    ) {
      bestCharScore = sharedChars;
      bestTokenScore = sharedTokens;
      bestPrefix = prefix;
      bestExtra = extra;
      best = id;
    }
  }
  if (best !== null && (bestTokenScore >= 2 || (bestPrefix === 1 && targetParts[0]!.length >= 3))) {
    return best;
  }
  return null;
}

/**
 * Check #17 (`models`): validates all 6 configured model roles against the
 * model list reported by the ACP handshake.
 */
/** Checks local STT backend and TUI microphone recorder availability. */
export function checkVoice(opts: DoctorOptions, config: AppConfig | null): DoctorCheck {
  if (config === null) {
    return { id: "voice", label: "voice input", status: "skip", summary: "skipped: config.json invalid" };
  }
  if (!config.voice.enabled) {
    return { id: "voice", label: "voice input", status: "skip", summary: "disabled in config.json" };
  }
  const platform = opts.platform ?? process.platform;
  const arch = process.arch;
  const env = opts.env ?? process.env;
  const locateBin = (name: string) => locateOnPath(name, env);
  const stt = getVoiceStatus(config.voice, { homeDir: opts.homeDir, env, locateBin });
  const recorder = detectTuiRecorder(config.voice, { platform, locateBin });

  if (stt.available && recorder !== null) {
    return {
      id: "voice",
      label: "voice input",
      status: "ok",
      summary: `STT: ${stt.backend}, recorder: ${recorder.kind}`,
    };
  }

  const missing: string[] = [];
  const fixes: string[] = [];
  if (!stt.available) {
    missing.push("no local STT backend");
    fixes.push(getVoiceInstallHint(platform, arch));
  }
  if (recorder === null) {
    missing.push("no microphone recorder");
    fixes.push(getRecorderInstallHint(platform));
  }
  return {
    id: "voice",
    label: "voice input",
    status: "warn",
    summary: missing.join("; "),
    fix: fixes.join(" "),
  };
}

export function checkModels(config: AppConfig | null, acpModels: unknown): DoctorCheck {
  if (config === null) {
    return { id: "models", label: "configured models", status: "skip", summary: "skipped: config.json invalid" };
  }
  const available = extractAvailableModelIds(acpModels);
  if (available.length === 0) {
    return {
      id: "models",
      label: "configured models",
      status: "skip",
      summary: "skipped: ACP handshake did not report available models",
    };
  }
  const availableSet = new Set(available);
  const unknown: Array<{ role: (typeof MODEL_ROLES)[number]; configured: string; suggestion: string | null }> = [];
  let configuredCount = 0;
  let defaultCount = 0;
  for (const role of MODEL_ROLES) {
    const configured = config.models[role].trim();
    if (configured.length === 0) {
      defaultCount += 1;
      continue;
    }
    configuredCount += 1;
    if (!availableSet.has(configured)) {
      unknown.push({ role, configured, suggestion: suggestModelId(configured, available) });
    }
  }
  if (unknown.length === 0) {
    const summary =
      configuredCount === 0
        ? `using ACP agent defaults (${available.length} available)`
        : defaultCount === 0
          ? `all ${MODEL_ROLES.length} model roles valid (${available.length} available)`
          : `${configuredCount} configured model role(s) valid, ${defaultCount} using agent default (${available.length} available)`;
    return {
      id: "models",
      label: "configured models",
      status: "ok",
      summary,
    };
  }
  const detailLines = unknown.map((entry) =>
    entry.suggestion !== null
      ? `models.${entry.role}: "${entry.configured}" is not available (did you mean "${entry.suggestion}"?)`
      : `models.${entry.role}: "${entry.configured}" is not available`,
  );
  const fixes = unknown.map((entry) =>
    entry.suggestion !== null
      ? `set models.${entry.role} to "${entry.suggestion}" in config.json`
      : `set models.${entry.role} in config.json to one of: ${available.slice(0, 8).join(", ")}`,
  );
  return {
    id: "models",
    label: "configured models",
    status: "warn",
    summary: `${unknown.length} of ${MODEL_ROLES.length} model role(s) not in ACP availableModels`,
    detail: `${detailLines.join("\n")}\navailable: ${available.join(", ")}`,
    fix: [...new Set(fixes)].join("; "),
  };
}

export async function checkNetworkProxy(
  opts: DoctorOptions,
  context: { geoBlocked?: boolean } = {},
): Promise<DoctorCheck> {
  const proxySummary = inspectProxyEnv(opts.env);

  // Deduplicate probe targets (common local proxies + any configured loopback proxy ports).
  const targetByPort = new Map<number, LocalProxyProbeTarget>();
  for (const target of COMMON_LOCAL_PROXY_TARGETS) {
    targetByPort.set(target.port, target);
  }
  for (const cfg of proxySummary.configuredLoopbackPorts) {
    if (!targetByPort.has(cfg.port)) {
      targetByPort.set(cfg.port, { host: cfg.host, port: cfg.port, label: `configured (${cfg.key})` });
    }
  }
  const probe = opts.probeLocalProxyPorts ?? defaultProbeLocalProxyPorts;
  const probed = await probe([...targetByPort.values()]);
  const openListeners = probed.filter((item) => item.open);
  const openPorts = new Set(openListeners.map((item) => item.port));

  const detailLines: string[] = [];
  const fixes: string[] = [];
  let status: CheckStatus = "ok";

  if (proxySummary.vars.length > 0) {
    detailLines.push(`env: ${proxySummary.vars.map((v) => `${v.key}=${v.value}`).join("; ")}`);
  } else {
    detailLines.push("env: no HTTP_PROXY/HTTPS_PROXY/ALL_PROXY/NO_PROXY variables set");
  }

  if (openListeners.length > 0) {
    detailLines.push(
      `local proxy listeners: ${openListeners.map((l) => `${l.host}:${l.port} (${l.label})`).join(", ")}`,
    );
  } else {
    detailLines.push("local proxy listeners: none detected on common ports");
  }

  const issues: string[] = [];

  for (const bad of proxySummary.invalidUrls) {
    status = worst(status, "warn");
    issues.push(`invalid proxy URL in ${bad.key}`);
    detailLines.push(`invalid URL: ${bad.key}=${bad.value}`);
    fixes.push(`Fix or unset ${bad.key} (expected e.g. http://127.0.0.1:7890 or socks5://127.0.0.1:1080).`);
  }

  for (const mismatch of proxySummary.caseMismatches) {
    status = worst(status, "warn");
    issues.push(`case mismatch (${mismatch})`);
    detailLines.push(`conflict: ${mismatch} have different values`);
    fixes.push("Set matching values for uppercase and lowercase proxy variables (e.g. HTTPS_PROXY and https_proxy) or unset the unused one.");
  }

  const deadConfigured = proxySummary.configuredLoopbackPorts.filter((cfg) => !openPorts.has(cfg.port));
  if (deadConfigured.length > 0) {
    status = worst(status, "warn");
    const desc = deadConfigured.map((c) => `${c.key} -> ${c.host}:${c.port}`).join(", ");
    issues.push(`configured local proxy not listening (${desc})`);
    detailLines.push(`unreachable local proxy: ${desc}`);
    fixes.push(
      openListeners.length > 0
        ? `Point your proxy env vars to an active listener (${openListeners.map((l) => `${l.host}:${l.port}`).join(", ")}) or start the configured proxy.`
        : "Start your local proxy service or unset stale HTTP_PROXY/HTTPS_PROXY/ALL_PROXY variables.",
    );
  }

  if (proxySummary.missingLoopbackNoProxy) {
    status = worst(status, "warn");
    issues.push("NO_PROXY does not bypass localhost/127.0.0.1");
    detailLines.push("warning: NO_PROXY should include localhost and 127.0.0.1 so local herald CLI/Web UI traffic bypasses the proxy");
    fixes.push('Export NO_PROXY="localhost,127.0.0.1" alongside your proxy variables.');
  }

  if (openListeners.length >= 2) {
    status = worst(status, "warn");
    issues.push(`${openListeners.length} local proxy listeners active (possible conflict)`);
    fixes.push(
      "Multiple local proxies are listening simultaneously — verify which port routes traffic out of geo-blocked regions and stop unused proxy daemons.",
    );
  }

  if (context.geoBlocked === true && !proxySummary.hasActiveProxy) {
    status = worst(status, "warn");
    issues.push("agy reported a geo-block error with no proxy configured");
    if (openListeners.length > 0) {
      const first = openListeners[0]!;
      fixes.push(
        `A local proxy is listening on ${first.host}:${first.port} (${first.label}) — try \`export HTTPS_PROXY=http://${first.host}:${first.port} HTTP_PROXY=http://${first.host}:${first.port} NO_PROXY=localhost,127.0.0.1\` and re-run \`herald doctor --network\`.`,
      );
    } else {
      fixes.push(
        "Connect a VPN or start a local proxy routing to a supported region, set HTTP_PROXY/HTTPS_PROXY (plus NO_PROXY=localhost,127.0.0.1), and re-run `herald doctor --network`.",
      );
    }
  }

  let summary: string;
  if (issues.length > 0) {
    summary = issues.join("; ");
  } else if (proxySummary.hasActiveProxy) {
    summary = `proxy configured (${formatCompactProxyHint(proxySummary)})${openListeners.length > 0 ? `, ${openListeners.length} local listener(s) active` : ""}`;
  } else if (openListeners.length === 1) {
    const only = openListeners[0]!;
    summary = `direct env (no proxy vars); local proxy listener detected on ${only.host}:${only.port} (${only.label})`;
  } else {
    summary = "direct connection (no proxy env vars or local proxy listeners detected)";
  }

  return {
    id: "network-proxy",
    label: "network proxy",
    status,
    summary,
    detail: detailLines.join("\n"),
    ...(fixes.length > 0 ? { fix: [...new Set(fixes)].join(" ") } : {}),
  };
}

export async function checkNetworkGitHub(
  opts: DoctorOptions,
  secretValues: string[],
): Promise<DoctorCheck> {
  const probe = opts.probeGitHub ?? defaultProbeGitHub;
  const res = await probe({ env: opts.env, secretValues });
  const detailLines = [
    `SSH (git@github.com): ${res.ssh.ok ? "ok" : res.ssh.available ? "failed" : "unavailable"} — ${res.ssh.detail}`,
    `gh auth status: ${res.gh.ok ? "ok" : res.gh.available ? "not authenticated" : "not installed"} — ${res.gh.detail}`,
  ];

  if (res.ssh.ok && res.gh.ok) {
    return {
      id: "network-github",
      label: "GitHub connectivity",
      status: "ok",
      summary: "GitHub SSH and gh CLI authenticated",
      detail: detailLines.join("\n"),
    };
  }
  if (res.ssh.ok && !res.gh.available) {
    return {
      id: "network-github",
      label: "GitHub connectivity",
      status: "ok",
      summary: "GitHub SSH authenticated (gh CLI not installed)",
      detail: detailLines.join("\n"),
    };
  }
  if (res.gh.ok && !res.ssh.available) {
    return {
      id: "network-github",
      label: "GitHub connectivity",
      status: "ok",
      summary: "gh CLI authenticated (ssh not installed)",
      detail: detailLines.join("\n"),
    };
  }
  if (res.ssh.ok && res.gh.available && !res.gh.ok) {
    return {
      id: "network-github",
      label: "GitHub connectivity",
      status: "warn",
      summary: "GitHub SSH OK; gh CLI not authenticated",
      detail: detailLines.join("\n"),
      fix: "Run `gh auth login` if you want Herald workflows to create or comment on GitHub PRs.",
    };
  }
  if (res.gh.ok && res.ssh.available && !res.ssh.ok) {
    return {
      id: "network-github",
      label: "GitHub connectivity",
      status: "warn",
      summary: "gh CLI authenticated; GitHub SSH failed",
      detail: detailLines.join("\n"),
      fix: "Verify your SSH key (`ssh-add -l`) or configure ssh.github.com:443 if port 22 is blocked by a firewall/proxy.",
    };
  }
  return {
    id: "network-github",
    label: "GitHub connectivity",
    status: "warn",
    summary: "GitHub SSH and gh CLI unavailable or unauthenticated",
    detail: detailLines.join("\n"),
    fix: "Configure GitHub SSH (`ssh-keygen` / `ssh-add`) and/or run `gh auth login`. If behind a firewall or VPN, check proxy settings.",
  };
}

export function checkPreventSleepBattery(
  opts: DoctorOptions,
  config: AppConfig | null,
): DoctorCheck | null {
  if (config === null || config.runtime.preventSleep !== "always") {
    return null;
  }
  const platform = (opts.platform ?? process.platform) as NodeJS.Platform;
  const probe = opts.readBatteryStatus ?? (() => readBatteryStatus({ platform }));
  let battery: BatteryStatus | null = null;
  try {
    battery = probe();
  } catch {
    battery = null;
  }
  if (battery === null || !battery.onBattery) {
    return null;
  }
  const floorNote =
    config.runtime.lowBatterySleepPct > 0
      ? `runtime.lowBatterySleepPct is ${config.runtime.lowBatterySleepPct}% (auto-pause floor)`
      : "runtime.lowBatterySleepPct is 0 (battery-floor auto-pause disabled)";
  return {
    id: "sleep-battery",
    label: "sleep prevention",
    status: "warn",
    summary: `runtime.preventSleep is "always" while running on battery (${battery.percent}%)`,
    detail: floorNote,
    fix: 'Set `runtime.preventSleep` to `"while-busy"` (e.g. `/sleep while-busy`) or plug in AC power so the laptop does not drain overnight.',
  };
}

/** Runs every check in order; never throws (a throwing check becomes a fail). */
export async function runDoctor(opts: DoctorOptions): Promise<DoctorResult> {
  // Secrets come from .env + daemon.token independently of config.json, so
  // redaction keeps working while the config is broken (exactly when doctor
  // is needed). A malformed .env yields no secrets; nothing here throws.
  let secretValues: string[] = [];
  let secretRecord: Record<string, string> = {};
  let config: ReturnType<typeof loadConfig> | null = null;
  try {
    secretRecord = loadSecrets(opts.homeDir);
    secretValues = secretValuesOf(secretRecord);
  } catch {
    secretRecord = {};
    secretValues = [];
  }
  try {
    config = loadConfig(opts.homeDir);
  } catch {
    config = null;
  }

  const checks: DoctorCheck[] = [];
  const add = (check: DoctorCheck): void => {
    checks.push(redactCheck(check, secretValues));
  };
  /** One check; a crash inside it becomes a `fail` instead of aborting the report. */
  const guarded = async (id: string, label: string, fn: () => DoctorCheck | Promise<DoctorCheck>): Promise<DoctorCheck> => {
    try {
      return await fn();
    } catch (err) {
      return { id, label, status: "fail", summary: `check crashed (${errorMessage(err)})` };
    }
  };

  add(await guarded("bun", "Bun runtime", () => checkBun(opts)));
  add(await guarded("node24", "Node >= 24", () => checkNode24(opts)));
  const acpCommand = config?.config.acp.command ?? [...DEFAULT_ACP_COMMAND];
  const agyLabel = acpCommand[0] !== undefined && acpCommand[0] !== "agy" ? `ACP binary (${acpCommand[0]})` : "agy CLI";
  const agy = await guarded("agy-binary", agyLabel, () => checkAgyBinary(opts, acpCommand).check);
  add(agy);
  let acpMcpCapabilities: { http?: boolean; sse?: boolean } | undefined;
  let acpModels: unknown;
  let acpGeoBlocked = false;
  const effectiveAcpCommand = opts.acpCommand ?? acpCommand;
  const acpLabel = isDefaultAcpCommand(effectiveAcpCommand)
    ? "agy acp handshake"
    : `ACP handshake (${effectiveAcpCommand[0] ?? "acp"})`;
  add(
    await guarded("agy-acp", acpLabel, async () => {
      if (opts.lightweight === true && opts.runAcpHandshake === undefined) {
        if (opts.cachedAvailableModels !== undefined && opts.cachedAvailableModels.length > 0) {
          acpModels = [...opts.cachedAvailableModels];
        }
        return {
          id: "agy-acp",
          label: acpLabel,
          status: "skip",
          summary: "skipped in lightweight chat check (run `herald doctor` in terminal for live ACP handshake)",
        };
      }
      const acpCheck = await checkAcpHandshake(opts, secretValues, agy.status === "ok", acpCommand);
      acpMcpCapabilities = acpCheck.mcpCapabilities;
      acpModels = acpCheck.models;
      acpGeoBlocked = acpCheck.geoBlocked === true;
      return acpCheck.check;
    }),
  );
  add(await guarded("config", "config.json", () => checkConfig(opts).check));
  add(await guarded("guardrails", "guardrails", () => checkGuardrails(opts, config)));
  add(await guarded("projects", "projects", () => checkProjects(config)));
  add(await guarded("macos-tcc", "macOS folder access", () => checkMacosTcc(opts, config)));
  add(await guarded("cron", "cron jobs", () => checkCronJobs(config)));
  add(await guarded("env-perms", "private files", () => checkPrivateFiles(opts)));
  add(await guarded("hooks", "event hooks", () => checkHooks(opts, config?.config ?? null)));
  add(await guarded("memory", "persona and memory files", () => checkMemory(opts, config?.config ?? null)));
  add(await guarded("skills", "skills", () => checkSkills(opts, config?.config ?? null)));
  add(
    await guarded("curator", "skills curator", () =>
      checkCurator(opts, config?.config ?? null, Math.floor((opts.now ?? (() => Date.now() / 1000))())),
    ),
  );
  add(await guarded("telegram", "Telegram bot", async () => (await checkTelegram(opts, secretRecord)).check));
  add(await guarded("sqlite", "SQLite hub.db", () => checkSqlite(opts)));
  // The login service check follows the platform: the launchd agent on macOS,
  // the systemd user unit on Linux (replaces the launchd check there).
  if ((opts.platform ?? process.platform) === "linux") {
    add(await guarded("systemd", "systemd service", () => checkSystemd(opts, config, secretValues)));
  } else {
    add(await guarded("launchd", "launchd service", () => checkLaunchd(opts, config, secretValues)));
  }
  add(
    await guarded("mcp", "MCP servers", () =>
      checkMcp(opts, config?.config ?? null, secretRecord, acpMcpCapabilities),
    ),
  );
  add(
    await guarded("voice", "voice input", () => checkVoice(opts, config?.config ?? null)),
  );
  add(
    await guarded("models", "configured models", () => checkModels(config?.config ?? null, acpModels)),
  );
  if (config !== null && config.config.runtime.preventSleep === "always") {
    const sleepBattery = checkPreventSleepBattery(opts, config.config);
    if (sleepBattery !== null) {
      add(sleepBattery);
    }
  }

  if (opts.network === true) {
    add(
      await guarded("network-proxy", "network proxy", () =>
        checkNetworkProxy(opts, { geoBlocked: acpGeoBlocked }),
      ),
    );
    add(
      await guarded("network-github", "GitHub connectivity", () =>
        checkNetworkGitHub(opts, secretValues),
      ),
    );
  }

  return { checks, ok: checks.every((check) => check.status !== "fail") };
}

// ---------------------------------------------------------------------------
// Report formatting
// ---------------------------------------------------------------------------

const STATUS_MARK: Record<CheckStatus, string> = { ok: "ok", warn: "WARN", fail: "FAIL", skip: "skip" };

/** Human-readable report; every line is already secret-free. */
export function formatDoctorReport(result: DoctorResult): string {
  const lines: string[] = [`herald doctor — ${result.ok ? "no blocking issues" : "problems found"}`, ""];
  for (const check of result.checks) {
    lines.push(`[${STATUS_MARK[check.status].padEnd(4)}] ${check.label}: ${check.summary}`);
    if (check.detail !== undefined) {
      for (const detailLine of check.detail.split("\n")) lines.push(`        ${detailLine}`);
    }
    if (check.fix !== undefined) lines.push(`        fix: ${check.fix}`);
  }
  const count = (status: CheckStatus): number => result.checks.filter((check) => check.status === status).length;
  lines.push("", `${result.checks.length} check(s): ${count("ok")} ok, ${count("warn")} warning(s), ${count("fail")} failed, ${count("skip")} skipped`);
  return `${lines.join("\n")}\n`;
}

/** Concise, secret-free doctor summary formatted for Telegram / TUI chat. */
export function formatDoctorChatSummary(result: DoctorResult): string {
  const fails = result.checks.filter((check) => check.status === "fail");
  const warns = result.checks.filter((check) => check.status === "warn");
  const oks = result.checks.filter((check) => check.status === "ok");
  const skips = result.checks.filter((check) => check.status === "skip");

  const header =
    fails.length > 0
      ? `❌ Herald doctor — ${fails.length} failed, ${warns.length} warning(s) (${oks.length} ok, ${skips.length} skipped)`
      : warns.length > 0
        ? `⚠️ Herald doctor — ${warns.length} warning(s) (${oks.length} ok, ${skips.length} skipped)`
        : `✅ Herald doctor — all checks healthy (${oks.length} ok, ${skips.length} skipped)`;

  const lines: string[] = [header];
  for (const check of fails) {
    lines.push(`❌ ${check.label}: ${check.summary}`);
    if (check.fix) lines.push(`   fix: ${check.fix}`);
  }
  for (const check of warns) {
    lines.push(`⚠️ ${check.label}: ${check.summary}`);
    if (check.fix) lines.push(`   fix: ${check.fix}`);
  }
  if (oks.length > 0) {
    lines.push(`✓ OK (${oks.length}): ${oks.map((check) => check.id).join(", ")}`);
  }
  if (skips.length > 0) {
    lines.push(`· Skipped (${skips.length}): ${skips.map((check) => check.id).join(", ")}`);
  }
  const lightweightSkipped = skips.some(
    (check) => check.id === "agy-acp" && check.summary.includes("lightweight"),
  );
  if (lightweightSkipped) {
    lines.push("Tip: run `herald doctor` in a terminal for a live ACP handshake & Telegram probe.");
  }

  return lines.join("\n");
}
