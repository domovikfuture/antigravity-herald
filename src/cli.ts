#!/usr/bin/env bun
// herald command line interface. Every logic path receives its I/O through
// `CliIO` (no process.* global reads inside the logic), so the whole CLI runs
// in-process under tests with fake streams/fetch/launchctl. Machine-readable
// commands print compact JSON to stdout; human errors go to stderr as
// `error: ...` and are reflected in the exit code.

import { spawn } from "node:child_process";
import { chmodSync, closeSync, copyFileSync, existsSync, mkdirSync, openSync, readFileSync, readdirSync, readSync, rmSync, statSync, writeFileSync, type Dirent } from "node:fs";
import * as readline from "node:readline";
import * as path from "node:path";
import {
  appConfigSchema,
  ConfigError,
  defaultHomeDir,
  ensureUserDirs,
  GUARDRAILS_MODES,
  loadConfig,
  loadSecrets,
  MCP_ROLES,
  mcpServerConfigSchema,
  mergeGuardrails,
  readDaemonToken,
  SANDBOX_MODES,
  type AppConfig,
  type GuardrailsMode,
  type McpPermissionDecision,
  type McpRole,
  type McpServerConfig,
  type ProjectConfig,
  type SandboxMode,
} from "./config";
import { openDatabase, withSqliteRetry } from "./db";
import { checkForUpdate } from "./update-check";
import { runUpgrade } from "./upgrade";
import { inspectProjectRepo } from "./project-onboard";
import { startDemoServer } from "./demo";
import { exportHeraldBackup, restoreHeraldBackup } from "./backup";
import { runHeraldMcpServer } from "./mcp-server";
import { assertGitRepository, checkGitRepository, runGit, validateExplicitBranchName } from "./kanban/worktree";
import { listManagedWorktrees, pruneEligibleWorktrees } from "./kanban/worktree-gc";
import { formatTaskMarkdownReport, formatWaveMarkdownReport } from "./kanban/report";
import { formatSearchHit, loadFactDocuments, SearchError, searchFacts, searchHub, type SearchHit } from "./search";
import {
  appendMessage,
  blockTask,
  cancelTask,
  cancelWave,
  completeTaskManual,
  computeTaskMetrics,
  countTasksStartedSince,
  createWaveTasks,
  GENERAL_PROJECT_SLUG,
  type AnalyticsSnapshot,
  type TaskComplexity,
  type TaskMetrics,
  type WaveTaskSpec,
  createTask,
  getAnalyticsSnapshot,
  getTask,
  getWaveSummary,
  listPermissionAudit,
  listTaskAttempts,
  listTaskEvents,
  listTasks,
  listWaves,
  MAX_WORKER_TASK_BODY_CHARS,
  retryTask,
  setTaskPrUrl,
  unblockTask,
  type TaskStatus,
  type TaskWorkflow,
} from "./kanban/state";
import { CronConfigError, readCronState, type CronChatSink } from "./cron/scheduler";
import { buildCronJob, jobKind } from "./cron/manager";
import { mutateConfig } from "./config-store";
import { AgyAcpRunner, type AgentRunner } from "./acp/runner";
import { HUB_SECRET_ENV_KEYS, resolveNode24BinDir } from "./acp/env";
import { formatMcpVarStatus, mergeMcpServers } from "./acp/mcp";
import { resolveProjectGroupScope } from "./acp/permissions";
import { runAgyUsage } from "./acp/usage";
import { redactSecrets, secretValuesOf } from "./redact";
import { errorMessage } from "./util";
import { CLI_VERSION } from "./version";
import { runCliChat } from "./channels/cli-chat";
import { WebhookNotifier } from "./channels/webhooks";
import {
  createRedactingLaunchctlRunner,
  installLaunchdService,
  launchAgentPath,
  launchctlServiceAction,
  parseLaunchdProgramArguments,
  readLaunchdServiceState,
  renderLaunchdPlist,
  uninstallLaunchdService,
  type LaunchctlResult,
  type LaunchctlRunner,
  type LaunchctlServiceAction,
} from "./service/launchd";
import {
  isStaleCellarPath,
  resolveStableExecutablePath,
  serviceStateName,
  sourceServiceCommand,
  standaloneServiceCommand,
  type ServiceCommand,
} from "./service/command";
import {
  ensureMacosLauncherApp,
  isMacosLauncherPath,
  wrapCommandWithMacosLauncher,
} from "./service/macos-launcher";
import {
  createRedactingSystemctlRunner,
  installSystemdService,
  readSystemdServiceState,
  renderSystemdUnit,
  systemctlServiceAction,
  systemdUnitName,
  systemdUnitPath,
  uninstallSystemdService,
  writeSystemdUnit,
  type SystemctlRunner,
  type SystemdUnitOptions,
} from "./service/systemd";
import { detectStandalone, examplesDir } from "./paths";
import { buildCronSchedulerForConfig, runDaemon } from "./daemon";
import {
  findMacosTccProtectedPaths,
  fixSkillsPermissions,
  formatDoctorReport,
  locateOnPath,
  migrateLegacyBroadRmRfGuardrails,
  migrateLegacyForcePushGuardrails,
  runDoctor,
  type DoctorOptions,
} from "./doctor";
import { analyzeRetro, formatRetroReport } from "./retro";
import {
  defaultBilingualPromptForLanguage,
  detectTuiRecorder,
  getRecorderInstallHint,
  getVoiceInstallHint,
  getVoiceStatus,
} from "./stt";
import { findProjectByPath, findRepoRoot, loadSkillCatalog, resolveSkill, type SkillRecord } from "./skills/store";
import { readLedger } from "./skills/ledger";
import { readUsage, readUsageEvents, recordUsage, usageEventsPath } from "./skills/usage";
import { usageActorFromEnv, currentRole, isHubRole, withRoleMarkers, withoutRoleMarkers } from "./skills/roles";
import {
  consolidateMemory,
  isMemorySkillId,
  rollbackMemoryFile,
  runConsolidateSession,
} from "./memory/consolidate";
import {
  appendMemoryFact,
  createProjectMemoryFile,
  isMemoryFileKind,
  loadMemoryFiles,
  loadProjectMemory,
  memoryContributionChars,
  memoryFileSpec,
  memoryFilePath,
  MEMORY_FILE_KINDS,
  MEMORY_FILE_SPECS,
  MEMORY_TEMPLATES,
  memoryLimit,
  patchMemoryLine,
  PROJECT_MEMORY_TEMPLATE,
  projectMemoryFileLabel,
  projectMemoryPath,
  removeMemoryLines,
  writeMemoryFileAtomic,
  writeMemoryTemplates,
  type MemoryFileKind,
  type MemoryFileStatus,
  type ProjectMemoryStatus,
} from "./memory";
import { exportMemoryFiles, hermesMemoriesDir, parseHermesProfile, runMemoryImport, type MemoryImportTargetResult } from "./memory/hermes";
import {
  archiveSkill,
  listArchivedSkills,
  pinSkill,
  planSweep,
  pruneBackups,
  readCuratorState,
  restoreSkill,
  runCuratorSweep,
  setCuratorPaused,
  summarizeSweep,
  unpinSkill,
} from "./skills/curator";
import { buildSafeAcpEnv } from "./acp/env";
import {
  applyLessons,
  applyProposal,
  dropProposal,
  exportSkill,
  exportSkillToDir,
  listProposals,
  moveSkill,
  rollbackSkill,
  setSkillDisabled,
  type ApplyReport,
  type Lesson,
} from "./skills/apply";
import { defaultHermesSkillsDir, formatImportLine, importSkills, type ImportResult } from "./skills/bridge";

// ---------------------------------------------------------------------------
// Constants & small pure helpers
// ---------------------------------------------------------------------------

/** Hub version (`herald --version`, the `daemon_started` hook payload). */
export { CLI_VERSION };

const TASK_STATUSES: readonly TaskStatus[] = [
  "todo",
  "ready",
  "in_progress",
  "waiting_approval",
  "blocked",
  "done",
  "failed",
  "cancelled",
] as const;

const WORKFLOWS: readonly TaskWorkflow[] = ["gated", "single-pass"] as const;

const SERVICE_ACTIONS = ["install", "uninstall", "start", "stop", "restart", "status", "print"] as const;
/** Service managers `herald service` works with; `--init` picks one, the default is the platform's own. */
const SERVICE_INITS = ["launchd", "systemd"] as const;
export type ServiceInit = (typeof SERVICE_INITS)[number];

/** The init system `service` uses without `--init`: launchd on macOS, the systemd user unit on Linux. */
export function defaultServiceInit(platform: string): ServiceInit {
  return platform === "linux" ? "systemd" : "launchd";
}

const PROJECT_SLUG_PATTERN = /^[a-z0-9][a-z0-9._-]*$/;

/** Expands a leading `~` using the given env's HOME (left untouched when HOME is unset). */
export function expandHome(target: string, env: Record<string, string | undefined>): string {
  const home = env.HOME;
  if (home === undefined || home.length === 0) return target;
  if (target === "~") return home;
  if (target.startsWith("~/")) return path.join(home, target.slice(2));
  return target;
}

/** Flattens repeated / comma-separated flag values into a clean list. */
function collectList(flags: Record<string, string[]>, name: string): string[] {
  const out: string[] = [];
  for (const raw of flags[name] ?? []) {
    for (const part of raw.split(",")) {
      const trimmed = part.trim();
      if (trimmed.length > 0) out.push(trimmed);
    }
  }
  return out;
}

function printJson(stdout: NodeJS.WriteStream, value: unknown): void {
  stdout.write(`${JSON.stringify(value)}\n`);
}

// ---------------------------------------------------------------------------
// Argument parsing (hand-written, no dependencies)
// ---------------------------------------------------------------------------

export interface ParsedArgs {
  /** Non-flag tokens, in order; the command chain is a prefix of this. */
  positionals: string[];
  /** Flag name -> accumulated values (`--flag` without a value gets "true"). */
  flags: Record<string, string[]>;
}

/** A malformed command line (missing flag value); rendered as `error: ...`. */
export class ArgError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "ArgError";
  }
}

export interface ParseArgsOptions {
  /** Flag names that take a value; when one is followed by nothing or by another
   * `--flag`, parseArgs throws ArgError instead of silently recording "true". */
  valueFlags?: ReadonlySet<string>;
}

function pushFlag(flags: Record<string, string[]>, name: string, value: string): void {
  const list = flags[name];
  if (list === undefined) {
    flags[name] = [value];
  } else {
    list.push(value);
  }
}

/**
 * Parses `subcommand positional --flag value --flag=value --repeat x --repeat y`.
 * `--` forces every following token to be a positional. A boolean flag (no
 * value available) becomes "true"; a flag listed in `options.valueFlags` with
 * no value throws ArgError (`--title --priority 5` no longer yields
 * `title="true"`). Values that start with `--` need the `--flag=<value>` form.
 */
export function parseArgs(argv: string[], options: ParseArgsOptions = {}): ParsedArgs {
  const positionals: string[] = [];
  const flags: Record<string, string[]> = {};
  let onlyPositionals = false;
  for (let i = 0; i < argv.length; i += 1) {
    const token = argv[i]!;
    if (onlyPositionals) {
      positionals.push(token);
      continue;
    }
    if (token === "--") {
      onlyPositionals = true;
      continue;
    }
    if (token.startsWith("--")) {
      const body = token.slice(2);
      const eq = body.indexOf("=");
      if (eq > 0) {
        pushFlag(flags, body.slice(0, eq), body.slice(eq + 1));
        continue;
      }
      if (body.length === 0) continue; // a bare "--" was handled above
      const next = argv[i + 1];
      if (next !== undefined && !next.startsWith("--")) {
        pushFlag(flags, body, next);
        i += 1;
        continue;
      }
      if (options.valueFlags?.has(body)) {
        throw new ArgError(
          `--${body} requires a value${next !== undefined ? ` (got ${next})` : ""}; use --${body}=<value> when the value starts with "--"`,
        );
      }
      pushFlag(flags, body, "true");
      continue;
    }
    if (token.startsWith("-") && token.length > 1) {
      // Short flag (e.g. -h); supports an attached value (-h=v) only.
      const body = token.slice(1);
      const eq = body.indexOf("=");
      if (eq > 0) {
        pushFlag(flags, body.slice(0, eq), body.slice(eq + 1));
      } else {
        pushFlag(flags, body, "true");
      }
      continue;
    }
    positionals.push(token);
  }
  return { positionals, flags };
}

// ---------------------------------------------------------------------------
// CliIO
// ---------------------------------------------------------------------------

export interface CliIO {
  stdin: NodeJS.ReadableStream;
  stdout: NodeJS.WriteStream;
  stderr: NodeJS.WriteStream;
  env: Record<string, string | undefined>;
  /** Default process.platform; picks the default `service` init system (launchd / systemd). */
  platform?: string;
  isTTY?: boolean;
  fetch?: typeof fetch;
  runLaunchctl?: LaunchctlRunner;
  /** Injectable `systemctl --user <args>` runner for `herald service` (`--init systemd`). */
  runSystemctl?: SystemctlRunner;
  /** Injectable `agy <args>` runner for the `usage` command. */
  runUsage?: (args: string[]) => Promise<LaunchctlResult>;
  /** Injectable URL opener for `herald ui` and TUI `/ui`; default spawns `open` (macOS) or `xdg-open` (Linux). */
  openUrl?: (url: string) => Promise<boolean>;
  /** Injectable clipboard writer for TUI `/copy`; default spawns `pbcopy` (macOS) or `wl-copy`/`xclip` (Linux). */
  copyText?: (text: string) => Promise<boolean>;
  now?: () => number;
  /** uid for launchd gui-domain targets; defaultCliIO fills it from process.getuid. */
  uid?: number;
  /** Bun executable for the launchd plist; defaultCliIO fills it from process.execPath. */
  bunPath?: string;
  /** Absolute CLI script path for the launchd plist; computed by defaultCliIO. */
  cliScriptPath?: string;
  /**
   * Injectable `herald init` template loader; default reads
   * `<examples dir>/<name>.config.json` (src/paths.ts `examplesDir`).
   */
  loadTemplate?: (name: string) => unknown;
  /**
   * Directory holding the example workflow files copied by `init`. A string,
   * or a thunk resolved when `init` runs: the default is `<examples
   * dir>/workflows`, found next to the standalone executable or in the source
   * tree, so it must not be resolved before `init` needs it.
   */
  exampleWorkflowsDir?: string | (() => string);
  /** Like `exampleWorkflowsDir`, for the example skills seeded into `<home>/skills`; default `<examples dir>/skills`. */
  exampleSkillsDir?: string | (() => string);
  /** Working directory used to discover the repo skill tier (`<repo>/.agents/skills`); default `process.cwd()`. */
  cwd?: string;
  /** Injected effects for `herald doctor` (handshake, Telegram, launchd, sqlite fakes). */
  doctorDeps?: Partial<DoctorOptions>;
  /**
   * Injectable runner for `herald memory consolidate` (tests script the
   * session); default: one ephemeral read-only agy runner on models.curator.
   */
  memoryRunnerFactory?: () => AgentRunner;
}

/**
 * Reads `examples/<name>.config.json` (the `init --template` loader) from the
 * examples directory `examplesDir(env)` resolves: `$HERALD_EXAMPLES_DIR`, the
 * source tree, or next to the standalone executable.
 */
function loadExampleTemplate(name: string, env: Record<string, string | undefined>): unknown {
  return JSON.parse(readFileSync(path.join(examplesDir(env), `${name}.config.json`), "utf8"));
}

/** Resolves a `string | (() => string)` CliIO directory field. */
function dirOf(value: string | (() => string) | undefined): string | undefined {
  return typeof value === "function" ? value() : value;
}

/** Builds the real process-backed CliIO. */
export function defaultCliIO(): CliIO {
  const env = process.env as Record<string, string | undefined>;
  return {
    stdin: process.stdin,
    stdout: process.stdout,
    stderr: process.stderr,
    env,
    isTTY: process.stdout.isTTY ?? false,
    uid: typeof process.getuid === "function" ? process.getuid() : undefined,
    bunPath: process.execPath,
    cliScriptPath: path.resolve(import.meta.dir, "cli.ts"),
    // The examples dir is resolved lazily (only `init` reads it): a standalone
    // executable must still run every other command when examples/ is missing.
    loadTemplate: (name) => loadExampleTemplate(name, env),
    exampleWorkflowsDir: () => path.join(examplesDir(env), "workflows"),
    exampleSkillsDir: () => path.join(examplesDir(env), "skills"),
    cwd: process.cwd(),
  };
}

// ---------------------------------------------------------------------------
// Help & version
// ---------------------------------------------------------------------------

export function helpText(): string {
  return [
    `herald ${CLI_VERSION} — orchestrator daemon and CLI backed by agy acp --stdio`,
    "",
    "Usage: herald [--home <dir>] <command> [args] [flags]",
    "",
    "Commands:",
    "  init [--non-interactive] [--force] [--profile <name>] [--mode gated|single-pass]",
    "       [--ws-port <n>] [--telegram-user <id>]... [--project <slug>=<path>]...",
    "       [--template personal-direct|work-pr-gated|none]",
    "      Create the hub home (config.json, .env, daemon.token, workflows/, scripts/, logs/, hooks/,",
    "      soul.md, user.md, memory.md as commented templates) and copy the example skills into skills/.",
    "      --template seeds config.json from examples/<name>.config.json (your flags win) and",
    "      copies the example workflow files into workflows/.",
    "  doctor [--json] [--fix] [--network]",
    "      Check Bun, Node >= 24, the agy CLI + live `agy acp` handshake, config.json,",
    "      .env/daemon.token permissions, Telegram getMe, hub.db integrity, configured models,",
    "      MCP servers, voice input, and the launchd service (the systemd user unit on Linux);",
    "      prints actionable fixes. --fix creates missing directories, tightens private file",
    "      and skills/ permissions, migrates legacy force-push and broad rm -rf patterns, and",
    "      repairs stale macOS launchd plists / TCC launcher wrapping. --network adds proxy env /",
    "      local listener conflict checks and GitHub SSH / `gh auth status` diagnostics. Exit 1 when any check fails.",
    "  voice [status|setup|language] [--yes] [--language <auto|code>] [--prompt <text>] [--clear-prompt]",
    "      Check local STT/recorder status, install dependencies (`mlx-whisper` + `ffmpeg`),",
    "      or configure recognition language (`auto` for multilingual EN+RU or an ISO code like `en`/`ru`)",
    "      and optional decoder prompt (`--prompt`) to preserve English technical terms.",
    "  demo [--port <n>] [--no-open]",
    "      Start an ephemeral offline demo Workbench with mock ACP data (no tokens or repos needed).",
    "  quickstart [--project-path <dir>] [--no-service] [--no-open] [--force]",
    "      One-step setup: initialize ~/.herald, detect and register the current repo with",
    "      worktreeSetup & facts, install the background service, and open the Web UI.",
    "  uninstall [--purge] [--yes]",
    "      Remove the background service (launchd/systemd). Pass --purge --yes to also delete <home>.",
    "  update [--json]",
    "      Check npm for a newer antigravity-herald release and print upgrade commands.",
    "  upgrade [--check] [--dry-run] [--force] [--no-restart] [--target-version <v>] [--json]",
    "      Detect install method (Homebrew or standalone release archive), verify SHA-256",
    "      checksums for standalone updates, upgrade Herald, and restart the login service.",
    "      Refuses to mutate source checkouts and refuses non-operator HERALD_ROLE.",
    "  reload",
    "      Ask the running daemon to atomically reload config.json (models, projects, MCP",
    "      servers, and cron jobs) without restarting. Prints the JSON response; exit 1 if",
    "      the daemon is unreachable or rejects the reload.",
    "  logs [--task <id>] [--lines <n>] [--json]",
    "      Tail logs/daemon.log + daemon.err.log (default 100 lines, secrets redacted),",
    "      or the event/message timeline of one task with --task.",
    "  daemon [--home <dir>]",
    "      Run the herald daemon (unified chat, kanban dispatcher, cron, ws server).",
    "  chat [--home <dir>] [--plain]",
    "      Connect the interactive terminal chat to the running daemon (inline scrollback TUI on a TTY;",
    "      --plain for the legacy readline REPL).",
    "  ui [--no-open]",
    "      Open the local Web UI served by the running daemon in your default browser.",
    "      Passes the token via URL hash fragment (never printed); --no-open prints the",
    "      base URL and daemon.token path instead.",
    "  task create --project <slug|general> --title <t> [--body <b>] [--workflow gated|single-pass]",
    "              [--complexity normal|complex|--complex] [--wave <id>] [--branch <name>] [--priority <n>] [--depends-on <a,b>]...",
    "  task list [--status <s>] [--project <slug>] [--wave <id>]",
    "  task show <id> [--markdown]",
    "  task complete|done <id> [--summary <text>] [--pr <url>]   manually mark a task done",
    "  task retry <id> [--feedback <text|-> | --feedback-file <path>]  failed|cancelled|blocked|done -> ready (previous run cleared)",
    "  task cancel <id>          todo|ready|in_progress|waiting_approval|blocked -> cancelled",
    "  task block <id> --question <q>",
    "  task unblock <id> --answer <a>",
    "  task approve <approval-id>",
    "  task deny <approval-id>",
    "      Resolve a pending permission prompt; <approval-id> is the id shown in",
    "      `herald chat` / Telegram (not the task id). Needs the running daemon.",
    "  wave create --id <id> --file <path|->   atomically create a dependency DAG wave",
    "  wave list | wave show <id> | wave report <id> [--json] | wave cancel <id>",
    "  worktree list [--project <slug>] [--json]",
    "  worktree prune [--dry-run] [--all] [--force] [--delete-branches] [--project <slug>] [--json]",
    "      Inspect or safely prune completed/cancelled git worktrees under .worktrees/ (saves diff snapshot first).",
    "  project add <slug> --path <p> [--name <n>] [--default-branch <b>] [--workflow-file <f>] [--group <g>] [--discover-subrepos] [--json]",
    "  project onboard <slug> [--write] [--force] [--json]",
    "  project list [--group <g>] [--json]",
    "  cron add --id <id> (--cron \"<expr>\" [--timezone <tz>] | --interval <N[s|m|h|d]>)",
    "               (--prompt \"<text>\" | --monitor-command \"<cmd>\" [--prompt \"<text>\"] | --script-command \"<cmd>\") [--deliver <mode>] [--paused] [--project <slug>]",
    "      Add a job to config.json atomically (validated first), then ask the running daemon to",
    "      hot-reload its cron jobs; with the daemon down: note: daemon not running — the change",
    "      applies on its next start. Ids match [a-z0-9][a-z0-9._-]*; intervals look like 10m, 2h, 1d.",
    "      --project names a configured project: its facts file reaches every prompt run of the job.",
    "  cron remove <id> | pause <id> | resume <id>",
    "      Remove a job or toggle its paused flag (same atomic rewrite + best-effort reload).",
    "  cron list",
    "      Job definitions with kind (prompt|monitor|script), paused flag, last run, status and next run.",
    "  cron run <id>",
    "      Trigger one cron job immediately (same code path as the scheduler).",
    "  mcp serve",
    "      Run Herald as a stdio MCP server exposing tasks, waves, memory, and quota to external IDE agents.",
    "  mcp list [--project <slug>] [--json]",
    "  mcp add <name> --transport stdio --command <cmd> [--arg <a>]... [--env KEY=VAL]...",
    "          [--role hub|worker|judge]... [--project <slug>] [--disabled]",
    '  mcp add <name> --transport http|sse --url <url> [--header "Name: Value"]...',
    "          [--role hub|worker|judge]... [--project <slug>] [--disabled]",
    "  mcp remove <name> [--project <slug>]",
    "  mcp enable|disable <name> [--project <slug>]",
    "      Manage profile- and project-level MCP servers in config.json (atomic rewrite;",
    "      use ${ENV_VAR} placeholders from .env, never literal secrets). Mutations refuse",
    "      under HERALD_ROLE=worker|judge|reflector|curator.",
    "  permissions list [--project <slug>] [--json]",
    "  permissions audit [--task <id>] [--limit <n>] [--json]",
    "  permissions set-mode <auto|workspace|supervised-shell|strict> [--project <slug>]",
    "  permissions set-sandbox <off|os> [--project <slug>]",
    "  permissions allow-path <path> [--project <slug>]",
    "  permissions remove-path <path> [--project <slug>]",
    "  permissions allow-cmd <regex> [--project <slug>]",
    "  permissions remove-cmd <regex> [--project <slug>]",
    "  permissions mcp <key> <allow|ask|deny> [--project <slug>]",
    "      Inspect or update profile- and project-level guardrails in config.json (atomic rewrite",
    "      + best-effort reload). Mutations refuse under HERALD_ROLE=worker|judge|reflector|curator.",
    "  memory show [--file soul|user|memory] [--project <slug>]",
    "      Print soul.md (persona), user.md and memory.md with their size and limit; --file picks one.",
    "      One line per existing project facts file follows; --project <slug> prints that project's file.",
    "  memory add \"<fact>\" [--to user|memory] [--project <slug>]",
    "      Append an entry to user.md or memory.md (default: memory), or with --project to",
    "      projects/<slug>/memory.md (created from a commented template, 0600): the facts every worker",
    "      and judge of that project gets. Exact duplicates and an entry that would exceed the file's",
    "      limit are refused with exit 1. Reserved for the hub session",
    "      (refused under HERALD_ROLE=worker|judge|reflector|curator).",
    "  memory patch \"<old>\" --with \"<new>\" [--to user|memory] [--project <slug>]",
    "      Replace the one entry of user.md or memory.md (default: memory) containing <old> with",
    "      `- <new>`; no match, 2+ matches, an already saved <new> and an over-limit result exit 1.",
    "      Reserved for the hub session like add (refused under HERALD_ROLE=worker|judge|reflector|curator).",
    "  memory remove \"<substring>\" [--to user|memory] [--project <slug>]",
    "      Remove every entry containing the substring (exit 1 when none matches).",
    "  memory consolidate [--to user|memory] [--project <slug>] [--dry-run]",
    "      Make room in user.md or memory.md (default: memory), or a project's facts file: one read-only",
    "      agy session rewrites the entries inside the limit; the CLI validates the result, backs the",
    "      file up, writes the ledger entry and the file atomically. Undo with",
    "      skill rollback memory/<kind> --entry <ledger-id> (kind: user, memory, project/<slug>).",
    "      --dry-run prints the result and writes nothing. Reserved for the hub session like add",
    "      (refused under HERALD_ROLE=worker|judge|reflector|curator).",
    "  memory path [--file soul|user|memory] [--project <slug>]",
    "      Print the file path(s) in the hub home; --project <slug> prints that project's facts file.",
    "  memory import --from-hermes [--hermes-profile <name>] [--to project:<slug>] [--dry-run]",
    "      Merge Hermes' memory into the fact files, never overwriting: USER.md -> user.md and",
    "      MEMORY.md -> memory.md from ~/.hermes/memories (or ~/.hermes/profiles/<name>/memories), or",
    "      with --to project:<slug> MEMORY.md -> that project's facts file. Entries land in source",
    "      order under the file's limit, duplicates are skipped, the first over-limit entry stops",
    "      that file; one ledger entry per changed file (undo: skill rollback memory/<kind>).",
    "      Exit 1 when something was not imported (limit) or the source is missing.",
    "  memory export --to-dir <dir> [--project <slug>] [--force]",
    "      Write the fact files in Hermes' format — USER.md and MEMORY.md (plus <slug>/MEMORY.md with",
    "      --project), entries joined by § lines — for ~/.hermes/memories; never overwrites without",
    "      --force and warns when a file exceeds Hermes' budget (USER.md 1375, MEMORY.md 2200 chars).",
    "      Both verbs are reserved for the hub session like add (refused under HERALD_ROLE=worker|judge|reflector|curator).",
    '  search "<query>" [--limit 20] [--tasks|--chat|--facts] [--since <YYYY-MM-DD>] [--json]',
    "      Full-text search over tasks and chat history, best match first:",
    "      one line per hit — date, kind, task id + status + title or message role + source, excerpt.",
    "      --facts scans the memory files instead (user.md, memory.md, every project's facts file):",
    "      facts  <id>  <title>  ·  <excerpt>; needs no hub.db; --since does not apply to facts.",
    '  send "<text>" [--ask] [--json]',
    "      Post a notice to the running daemon's chat (terminal + Telegram) without a model turn;",
    "      --ask posts it as a user turn instead. Exit 1 when the daemon is not running.",
    "  skill list [--scope profile|project|repo] [--project <slug>] [--json]",
    "  skill show <name> [--project <slug>]",
    "  skill validate [--project <slug>] [--json]",
    "  skill log [--lines <n>]",
    "  skill create --name <n> --description \"<Use when …>\" (--file <path> | --stdin)",
    "      [--scope profile|project --project <slug>]",
    "  skill patch <name> (--file <path> | --stdin) [--mode append|replace-section --heading \"<h>\"]",
    "      [--scope … --project <slug>]",
    "  skill enable|disable <name> [--scope … --project <slug>]",
    "  skill move <name> --to profile | --to project:<slug>",
    "  skill export <name> --to-repo <slug> | --to-dir <path> [--force]",
    "      Copy into <project>/.agents/skills/<name>/ or into <path>/<name>/ (for example",
    "      ~/.hermes/skills/<category>); never overwrites without --force, never runs git.",
    "  skill import --from <path> [--all] [--force] [--dry-run] [--scope profile|project --project <slug>] [--shorten-description]",
    "      Copy skills from a Hermes skills directory (--from defaults to ~/.hermes/skills and then",
    "      needs --all): one line per skill, imported | skipped (exists | invalid: <code> | no SKILL.md);",
    "      --dry-run writes nothing; exit 1 when nothing was imported. --shorten-description rewrites",
    "      a description over 200 characters (agy's limit) to the sentences that fit before validation.",
    "  skill proposals list [--json] | apply <id> | drop <id>",
    "  skill rollback <name> [--entry <ledger-id>] [--scope … --project <slug>]",
    "      Skills the hub has learned: index, full text, validation, ledger. Writing (create,",
    "      patch, enable|disable, move, export, import, rollback, proposals) is reserved for the hub session",
    "      (refused under HERALD_ROLE=worker|judge|reflector|curator).",
    "  curator status | usage | run [--no-consolidate] | pause | resume",
    "  curator pin <name> | unpin <name> | archive <name> | restore <name> [--project <slug>] | prune",
    "      Skills curator: stale report, telemetry, a manual sweep (archive + consolidation),",
    "      pin, archive / restore, backup pruning. Reserved for the hub session (refused under",
    "      HERALD_ROLE=worker|judge|reflector|curator).",
    "  usage",
    "      Show `agy usage` output (secrets redacted).",
    "  stats [--days <1..90>] [--json]",
    "      Show operational analytics (tasks, PRs, judge first-pass rate, durations, daily budget,",
    "      per-project and per-model breakdown) directly from hub.db.",
    "  retro [--days <1..90>] [--json]",
    "      Self-audit operational retrospective over hub.db and optional daemon logs (default 7 days):",
    "      task outcomes & longest durations, approval channel/wait friction & top escalation patterns",
    "      with guardrail suggestions, plus provider/runtime health (quota, geo-block, auth, restarts,",
    "      webhook bursts). Works offline with secrets redacted.",
    "  webhooks test [--json]",
    "      Send a test notification to configured Slack/Discord webhooks.",
    "  backup [output-path] [--stdout] [--json]",
    "      Export a portable, secret-free JSON backup bundle (config with inline webhook URLs and",
    "      .env secrets scrubbed, persona/memory files, skills, workflows, hooks; excludes .env*,",
    "      daemon.token, hub.db*, logs, media, symlinks). Refused under non-operator HERALD_ROLE.",
    "  restore <file> [--force] [--dry-run] [--json]",
    "      Validate SHA-256 checksums and restore a portable backup bundle into the hub home.",
    "      Refuses to overwrite existing files without --force and refuses non-operator HERALD_ROLE.",
    "  service install|uninstall|start|stop|restart|status|print [--profile <p>] [--bun <path>]",
    "         [--cli <path>] [--path <dir>]... [--init launchd|systemd] [--no-app-launcher]",
    "      Manage the login service: the macOS launchd user agent (default on macOS) or",
    "      the Linux systemd user unit (default on Linux; --init overrides). stop = bootout",
    "      on macOS (stays installed, status: \"stopped\"); start = kickstart when loaded,",
    "      bootstrap when not; systemd: systemctl --user start|stop|restart. print renders",
    "      the plist or unit `install` would write to stdout and writes nothing. A",
    "      standalone executable runs itself as the daemon; a source install runs",
    "      `<--bun> run <--cli> daemon`.",
    "",
    "Global flags:",
    "  --home <dir>   Hub home directory (default: $HERALD_HOME or ~/.herald)",
    "  --help, -h     Show this help",
    "  --version      Show version",
    "",
  ].join("\n");
}

// ---------------------------------------------------------------------------
// Shared command plumbing
// ---------------------------------------------------------------------------

/** `--home` flag > $HERALD_HOME > defaultHomeDir(). */
function resolveHubHome(io: CliIO, flags: Record<string, string[]>): string {
  const flag = flags.home?.[0]?.trim();
  if (flag !== undefined && flag.length > 0) return expandHome(flag, io.env);
  const envHome = io.env.HERALD_HOME?.trim();
  if (envHome !== undefined && envHome.length > 0) return envHome;
  return defaultHomeDir();
}

// ---------------------------------------------------------------------------
// init
// ---------------------------------------------------------------------------

interface ProjectPair {
  slug: string;
  rawPath: string;
}

function parseProjectPair(raw: string): ProjectPair {
  const eq = raw.indexOf("=");
  if (eq <= 0) {
    throw new ConfigError(`invalid --project "${raw}" (expected <slug>=<path>)`);
  }
  const slug = raw.slice(0, eq).trim();
  const rawPath = raw.slice(eq + 1).trim();
  if (slug.length === 0 || rawPath.length === 0) {
    throw new ConfigError(`invalid --project "${raw}" (expected <slug>=<path>)`);
  }
  return { slug, rawPath };
}

/** `herald init --template <name>` choices: shipped example configs. */
export const INIT_TEMPLATES = ["personal-direct", "work-pr-gated", "none"] as const;
export type InitTemplate = (typeof INIT_TEMPLATES)[number];

/** Placeholder hub home used inside examples/*.config.json; rewritten to the real hub home on init. */
export const TEMPLATE_HOME_PLACEHOLDER = "/Users/your-user/.herald";

function cloneJson<T>(value: T): T {
  return JSON.parse(JSON.stringify(value)) as T;
}

/** Rewrites every string under `value` that starts with the placeholder hub home. */
export function rewriteTemplatePaths<T>(value: T, hubHomeDir: string): T {
  if (typeof value === "string") {
    return (value.startsWith(TEMPLATE_HOME_PLACEHOLDER)
      ? `${hubHomeDir}${value.slice(TEMPLATE_HOME_PLACEHOLDER.length)}`
      : value) as unknown as T;
  }
  if (Array.isArray(value)) {
    return value.map((item) => rewriteTemplatePaths(item, hubHomeDir)) as unknown as T;
  }
  if (value !== null && typeof value === "object") {
    const out: Record<string, unknown> = {};
    for (const [key, item] of Object.entries(value as Record<string, unknown>)) {
      out[key] = rewriteTemplatePaths(item, hubHomeDir);
    }
    return out as T;
  }
  return value;
}

/**
 * Merges an example template with the user's answers. The user's profile,
 * port, Telegram allow-list, mode and projects always win; a `null` mode means
 * the user did not choose one, so the template's mode is kept. When the user
 * gave no projects the template's example projects are kept (a fresh install is
 * never left with an empty list, which the daemon refuses to start with).
 */
export function mergeInitTemplate(
  template: Record<string, unknown> | null,
  user: {
    profile: string;
    wsPort: number;
    telegramUserIds: number[];
    /** null = user did not choose; the template's execution.mode wins. */
    mode: string | null;
    projects: Array<{ slug: string; paths: string[]; defaultBranch: string }>;
  },
): Record<string, unknown> {
  const base = template !== null ? cloneJson(template) : {};
  const telegram = (base.telegram ?? {}) as Record<string, unknown>;
  const execution = (base.execution ?? {}) as Record<string, unknown>;
  const projects = (base.projects ?? []) as unknown[];
  const templateMode = typeof execution.mode === "string" ? execution.mode : "gated";
  return {
    ...base,
    profile: user.profile,
    wsPort: user.wsPort,
    telegram: { ...telegram, allowedUserIds: user.telegramUserIds },
    execution: { ...execution, mode: user.mode ?? templateMode },
    projects: user.projects.length > 0 ? user.projects : projects,
  };
}

/** Copies the example workflow files into `<home>/workflows` (never overwrites). Returns the new paths. */
function copyExampleWorkflows(sourceDir: string | undefined, home: string): string[] {
  if (sourceDir === undefined || !existsSync(sourceDir)) return [];
  const targetDir = path.join(home, "workflows");
  mkdirSync(targetDir, { recursive: true });
  const copied: string[] = [];
  for (const entry of readdirSync(sourceDir).sort()) {
    if (!entry.endsWith(".md")) continue;
    const target = path.join(targetDir, entry);
    if (existsSync(target)) continue;
    copyFileSync(path.join(sourceDir, entry), target);
    copied.push(target);
  }
  return copied;
}

/** True when `dir` holds a non-dot entry that is a directory with a SKILL.md (dot-entries ignored). */
function hasSeededSkill(dir: string): boolean {
  let entries: Dirent[];
  try {
    entries = readdirSync(dir, { withFileTypes: true });
  } catch {
    return false;
  }
  for (const entry of entries) {
    if (entry.name.startsWith(".") || !entry.isDirectory()) continue;
    if (existsSync(path.join(dir, entry.name, "SKILL.md"))) return true;
  }
  return false;
}

/** Recursive skill-tree copy that never overwrites; dirs land 0700, files 0600. */
function copySkillTree(sourceDir: string, targetDir: string): void {
  if (!existsSync(targetDir)) {
    mkdirSync(targetDir, { recursive: true });
  }
  chmodSync(targetDir, 0o700);
  for (const entry of readdirSync(sourceDir, { withFileTypes: true })) {
    const sourceEntry = path.join(sourceDir, entry.name);
    const targetEntry = path.join(targetDir, entry.name);
    if (entry.isDirectory()) {
      copySkillTree(sourceEntry, targetEntry);
      continue;
    }
    if (!entry.isFile() || existsSync(targetEntry)) continue;
    copyFileSync(sourceEntry, targetEntry);
    chmodSync(targetEntry, 0o600);
  }
}

/**
 * Seeds the example skills into `<home>/skills`: only when that directory holds NO entry
 * that is a directory with a SKILL.md (dot-entries ignored), every sub-directory of
 * `sourceDir` (default: `io.exampleSkillsDir`, thunk included) is copied recursively
 * (dirs 0700, files 0600, never overwriting).
 * Returns the seeded skill names sorted; [] when nothing was copied.
 */
export function seedExampleSkills(io: CliIO, home: string, sourceDir: string | undefined = dirOf(io.exampleSkillsDir)): string[] {
  if (sourceDir === undefined || !existsSync(sourceDir)) return [];
  const targetDir = path.join(home, "skills");
  if (hasSeededSkill(targetDir)) return [];
  let sourceEntries: Dirent[];
  try {
    sourceEntries = readdirSync(sourceDir, { withFileTypes: true });
  } catch {
    return [];
  }
  const seeded: string[] = [];
  for (const entry of sourceEntries) {
    if (entry.name.startsWith(".") || !entry.isDirectory()) continue;
    copySkillTree(path.join(sourceDir, entry.name), path.join(targetDir, entry.name));
    seeded.push(entry.name);
  }
  return seeded.sort();
}

/** `init`'s example sources with the CliIO defaults resolved (directory thunks called). */
interface InitExamples {
  /** `--template` loader: the injected one, else `<examples dir>/<name>.config.json` (resolved when called). */
  loadTemplate: (name: string) => unknown;
  /** Source directory of the workflow files; undefined copies nothing. */
  workflowsDir: string | undefined;
  /** Source directory of the example skills; undefined seeds nothing. */
  skillsDir: string | undefined;
}

function resolveInitExamples(io: CliIO): InitExamples {
  return {
    loadTemplate: io.loadTemplate ?? ((name) => loadExampleTemplate(name, io.env)),
    workflowsDir: dirOf(io.exampleWorkflowsDir),
    skillsDir: dirOf(io.exampleSkillsDir),
  };
}

async function cmdInit(io: CliIO, flags: Record<string, string[]>, home: string): Promise<number> {
  const force = flags.force !== undefined;
  const nonInteractive = flags["non-interactive"] !== undefined || io.isTTY !== true;

  const configPath = path.join(home, "config.json");
  let existingRaw: string | null = null;
  try {
    existingRaw = readFileSync(configPath, "utf8");
  } catch {
    existingRaw = null;
  }
  if (existingRaw !== null && !force) {
    io.stderr.write(`error: config already exists at ${configPath}; pass --force to overwrite it\n`);
    return 1;
  }

  const flagProfile = flags.profile?.[0]?.trim();
  const flagMode = flags.mode?.[0]?.trim();
  const flagPort = flags["ws-port"]?.[0];
  const flagTelegramUsers = flags["telegram-user"] ?? [];
  const flagProjects = flags.project ?? [];
  const flagTemplate = flags.template?.[0]?.trim();

  let profile: string;
  let mode: string;
  let wsPort: number;
  let telegramUserIds: number[];
  let projectPairs: ProjectPair[];
  let templateName: string;
  /** True when the user chose the mode (flag or wizard answer); otherwise a template's mode wins. */
  let modeExplicit: boolean;

  if (nonInteractive) {
    profile = flagProfile !== undefined && flagProfile.length > 0 ? flagProfile : "default";
    mode = flagMode ?? "gated";
    modeExplicit = flagMode !== undefined;
    wsPort = flagPort !== undefined ? Number.parseInt(flagPort, 10) : 47310;
    telegramUserIds = flagTelegramUsers.map((raw) => Number.parseInt(raw, 10));
    projectPairs = flagProjects.map(parseProjectPair);
    templateName = flagTemplate !== undefined && flagTemplate.length > 0 ? flagTemplate : "none";
  } else {
    const rl = readline.createInterface({ input: io.stdin, output: io.stdout });
    const ask = (question: string): Promise<string> =>
      new Promise<string>((resolve) => rl.question(question, resolve));
    try {
      profile = flagProfile ?? (await ask("Profile name [default]: ")).trim();
      if (profile.length === 0) profile = "default";
      const modeAnswer = flagMode ?? (await ask("Execution mode, gated or single-pass [gated]: ")).trim();
      modeExplicit = modeAnswer.length > 0;
      mode = modeExplicit ? modeAnswer : "gated";
      const portAnswer = flagPort ?? (await ask("Web service port [47310]: ")).trim();
      wsPort = portAnswer.length === 0 ? 47310 : Number.parseInt(portAnswer, 10);
      const telegramAnswer = (await ask("Telegram user ids, comma-separated []: ")).trim();
      const telegramRaw = telegramAnswer.length === 0 ? [] : telegramAnswer.split(/[\s,]+/);
      for (const raw of flagTelegramUsers) telegramRaw.push(raw);
      telegramUserIds = telegramRaw.filter((raw) => raw.length > 0).map((raw) => Number.parseInt(raw, 10));
      const projectsAnswer = (await ask("Projects, comma-separated slug=path pairs []: ")).trim();
      const projectRaw = projectsAnswer.length === 0 ? [] : projectsAnswer.split(",");
      for (const raw of flagProjects) projectRaw.push(raw);
      projectPairs = projectRaw.map((raw) => raw.trim()).filter((raw) => raw.length > 0).map(parseProjectPair);
      const templateAnswer = flagTemplate ?? (await ask("Example config template, personal-direct | work-pr-gated | none [none]: ")).trim();
      templateName = templateAnswer.length === 0 ? "none" : templateAnswer;
    } finally {
      rl.close();
    }
  }

  // Validate raw inputs with precise errors before touching the filesystem.
  if (!(INIT_TEMPLATES as readonly string[]).includes(templateName)) {
    io.stderr.write(`error: invalid --template "${templateName}" (expected ${INIT_TEMPLATES.join("|")})\n`);
    return 1;
  }
  if (modeExplicit && mode !== "gated" && mode !== "single-pass") {
    io.stderr.write(`error: invalid mode "${mode}" (expected "gated" or "single-pass")\n`);
    return 1;
  }
  if (!Number.isInteger(wsPort) || wsPort < 1 || wsPort > 65535) {
    io.stderr.write(`error: invalid --ws-port "${String(wsPort)}" (expected an integer 1-65535)\n`);
    return 1;
  }
  for (const id of telegramUserIds) {
    if (!Number.isInteger(id)) {
      io.stderr.write(`error: invalid --telegram-user "${String(id)}" (expected an integer)\n`);
      return 1;
    }
  }
  for (const pair of projectPairs) {
    if (!PROJECT_SLUG_PATTERN.test(pair.slug)) {
      io.stderr.write(
        `error: invalid project slug "${pair.slug}" (must match ${PROJECT_SLUG_PATTERN.source})\n`,
      );
      return 1;
    }
  }

  // The examples directory is resolved before anything is written: a standalone
  // executable without examples/ next to it fails here, naming the expected
  // directories, instead of after half of the home was created.
  let examples: InitExamples;
  try {
    examples = resolveInitExamples(io);
  } catch (err) {
    io.stderr.write(`error: cannot resolve the examples directory: ${errorMessage(err)}\n`);
    return 1;
  }

  ensureUserDirs(home);

  // Seed the example skills into the fresh skills/ directory (a home that
  // already has a skill keeps exactly what it has).
  const seededSkills = seedExampleSkills(io, home, examples.skillsDir);
  // Persona / user / memory files (chat-ops spec §7): commented templates, one
  // per missing file; a file the user already wrote is never touched.
  const memoryFiles = writeMemoryTemplates(home);

  // Optional example template: user answers win, placeholder hub paths are
  // rewritten to this hub home, and a user without --project keeps the
  // template's example projects (never an empty list).
  let templateRaw: Record<string, unknown> | null = null;
  if (templateName !== "none") {
    try {
      const loaded = examples.loadTemplate(templateName);
      if (loaded === null || typeof loaded !== "object" || Array.isArray(loaded)) {
        throw new Error("template is not a JSON object");
      }
      templateRaw = loaded as Record<string, unknown>;
    } catch (err) {
      io.stderr.write(`error: cannot load --template "${templateName}": ${errorMessage(err)}\n`);
      return 1;
    }
  }
  const userProjects = projectPairs.map((pair) => ({
    slug: pair.slug,
    paths: [expandHome(pair.rawPath, io.env)],
    defaultBranch: "main",
  }));
  const merged = rewriteTemplatePaths(
    mergeInitTemplate(templateRaw, {
      profile,
      wsPort,
      telegramUserIds,
      mode: modeExplicit ? mode : null,
      projects: userProjects,
    }),
    home,
  );
  const finalMode = (merged.execution as { mode?: unknown }).mode;
  if (finalMode !== "gated" && finalMode !== "single-pass") {
    io.stderr.write(`error: invalid execution mode ${JSON.stringify(finalMode)} in --template "${templateName}" (expected "gated" or "single-pass")\n`);
    return 1;
  }
  // Parse through the schema so every default is materialised and the file
  // is guaranteed valid; projects become { slug, paths, defaultBranch }.
  const parsed = appConfigSchema.parse(merged);
  writeFileSync(configPath, `${JSON.stringify(parsed, null, 2)}\n`);
  const copiedWorkflows = copyExampleWorkflows(examples.workflowsDir, home);
  const serviceInit = defaultServiceInit(io.platform ?? process.platform);

  printJson(io.stdout, {
    homeDir: home,
    configPath,
    template: templateName,
    profile: parsed.profile,
    mode: parsed.execution.mode,
    wsPort: parsed.wsPort,
    projects: parsed.projects,
    copiedWorkflows,
    seededSkills,
    memoryFiles,
    nextSteps: [
      `Run: herald doctor           (checks Bun, Node 24, agy acp handshake, config, .env permissions, Telegram, hub.db, ${serviceInit === "systemd" ? "systemd" : "launchd"})`,
      `Put TELEGRAM_BOT_TOKEN=<your-bot-token> into ${path.join(home, ".env")} (keep the file private, mode 0600).`,
      serviceInit === "systemd"
        ? "Run: herald service install   (register the systemd user unit)"
        : "Run: herald service install   (register the macOS launchd user agent)",
      "Run: herald voice setup      (optional: install local voice transcription)",
      "Run: herald chat              (open the terminal chat)",
    ],
  });
  return 0;
}

// ---------------------------------------------------------------------------
// chat
// ---------------------------------------------------------------------------

/** The daemon bearer token from `<home>/daemon.token`, or null with the "run init first" error printed. */
function requireDaemonToken(io: CliIO, home: string): string | null {
  const token = loadSecrets(home).DAEMON_TOKEN;
  if (token === undefined || token.length === 0) {
    io.stderr.write(
      `error: daemon token not found at ${path.join(home, "daemon.token")}; run "herald init" first\n`,
    );
    return null;
  }
  return token;
}

async function cmdChat(io: CliIO, flags: Record<string, string[]>, home: string): Promise<number> {
  const token = requireDaemonToken(io, home);
  if (token === null) return 1;
  const { config } = loadConfig(home); // a broken config surfaces through runCli's `error:` line
  const plainFlag = flags.plain?.at(-1);
  const plain = plainFlag !== undefined && plainFlag !== "false";
  const platform = io.platform ?? process.platform;
  // The chat client reports "daemon unreachable" through its exit code.
  return runCliChat({
    port: config.wsPort,
    token,
    host: "127.0.0.1",
    input: io.stdin,
    output: io.stdout,
    profile: config.profile,
    plain,
    ...(config.voice.recordCommand ? { voiceRecordCommand: config.voice.recordCommand } : {}),
    openUrl: io.openUrl ?? ((url: string) => defaultOpenUrl(url, platform)),
    copyText: io.copyText ?? ((text: string) => defaultCopyText(text, platform)),
  });
}

// ---------------------------------------------------------------------------
// ui
// ---------------------------------------------------------------------------

/**
 * Opens a local URL in the default browser via `open` (macOS) or `xdg-open`
 * (Linux) using an argv array with no shell interpolation. Returns `false` on
 * unsupported platforms, spawn errors, or non-zero exits.
 */
export function defaultOpenUrl(url: string, platform: string): Promise<boolean> {
  const cmd = platform === "darwin" ? "open" : platform === "linux" ? "xdg-open" : null;
  if (cmd === null) return Promise.resolve(false);
  return new Promise<boolean>((resolve) => {
    let settled = false;
    const done = (ok: boolean): void => {
      if (settled) return;
      settled = true;
      resolve(ok);
    };
    try {
      const child = spawn(cmd, [url], { stdio: "ignore", shell: false });
      child.once("error", () => done(false));
      child.once("close", (code) => done(code === 0));
    } catch {
      done(false);
    }
  });
}

function runClipboardCommand(cmd: string, args: string[], text: string): Promise<boolean> {
  return new Promise<boolean>((resolve) => {
    let settled = false;
    const done = (ok: boolean): void => {
      if (settled) return;
      settled = true;
      resolve(ok);
    };
    try {
      const child = spawn(cmd, args, { stdio: ["pipe", "ignore", "ignore"], shell: false });
      child.once("error", () => done(false));
      child.once("close", (code) => done(code === 0));
      child.stdin.once("error", () => done(false));
      child.stdin.end(text, "utf8");
    } catch {
      done(false);
    }
  });
}

/**
 * Copies plain text to the OS clipboard using argv-only `spawn(..., { shell: false })`:
 * `pbcopy` on macOS, `wl-copy` then `xclip -selection clipboard` on Linux.
 */
export async function defaultCopyText(text: string, platform: string): Promise<boolean> {
  if (platform === "darwin") {
    return runClipboardCommand("pbcopy", [], text);
  }
  if (platform === "linux") {
    if (await runClipboardCommand("wl-copy", [], text)) return true;
    return runClipboardCommand("xclip", ["-selection", "clipboard"], text);
  }
  return false;
}

async function cmdUi(io: CliIO, flags: Record<string, string[]>, home: string): Promise<number> {
  const { config } = loadConfig(home);
  const baseUrl = `http://127.0.0.1:${config.wsPort}/`;
  const healthUrl = `${baseUrl}health`;
  const doFetch = io.fetch ?? fetch;
  try {
    const response = await doFetch(healthUrl, { signal: AbortSignal.timeout(3_000) });
    if (!response.ok) {
      io.stderr.write("error: daemon is not running (try: herald service start)\n");
      return 1;
    }
  } catch {
    io.stderr.write("error: daemon is not running (try: herald service start)\n");
    return 1;
  }

  const token = requireDaemonToken(io, home);
  if (token === null) return 1;

  const tokenPath = path.join(home, "daemon.token");
  const noOpenFlag = flags["no-open"]?.at(-1);
  const noOpen = noOpenFlag !== undefined && noOpenFlag !== "false";

  if (noOpen) {
    io.stdout.write(`Web UI: ${baseUrl}\n(paste token from ${tokenPath})\n`);
    return 0;
  }

  const launchUrl = `${baseUrl}#token=${encodeURIComponent(token)}`;
  const openUrl = io.openUrl ?? ((url: string) => defaultOpenUrl(url, io.platform ?? process.platform));
  let opened = false;
  try {
    opened = await openUrl(launchUrl);
  } catch {
    opened = false;
  }
  io.stdout.write(`Web UI: ${baseUrl}\n`);
  if (!opened) {
    io.stdout.write(`(could not open browser; paste token from ${tokenPath})\n`);
  }
  return 0;
}

// ---------------------------------------------------------------------------
// task commands
// ---------------------------------------------------------------------------

async function cmdTaskApproval(
  io: CliIO,
  home: string,
  allow: boolean,
  id: string | undefined,
): Promise<number> {
  if (id === undefined || id.length === 0) {
    io.stderr.write(`error: missing approval id (usage: task ${allow ? "approve" : "deny"} <approval-id>; the id is the one shown in herald chat / Telegram)\n`);
    return 1;
  }
  const token = requireDaemonToken(io, home);
  if (token === null) return 1;
  const { config } = loadConfig(home);
  const port = config.wsPort;
  const url = `http://127.0.0.1:${port}/api/approvals/${encodeURIComponent(id)}`;
  const doFetch = io.fetch ?? fetch;
  let response: Response;
  try {
    response = await doFetch(url, {
      method: "POST",
      headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
      body: JSON.stringify({ allow, source: "cli" }),
      signal: AbortSignal.timeout(10_000),
    });
  } catch {
    io.stderr.write(
      `error: daemon unreachable at 127.0.0.1:${port} (is "herald daemon" running?)\n`,
    );
    return 1;
  }
  let body: unknown;
  try {
    body = await response.json();
  } catch {
    body = null;
  }
  const payload = body !== null && typeof body === "object" ? (body as { ok?: unknown }) : null;
  if (payload !== null && payload.ok === true) {
    printJson(io.stdout, { ok: true, id });
    return 0;
  }
  printJson(io.stdout, body ?? { error: `unexpected response (HTTP ${response.status})` });
  return 1;
}

async function cmdTask(
  io: CliIO,
  flags: Record<string, string[]>,
  positionals: string[],
  home: string,
): Promise<number> {
  const sub = positionals[1];

  // Cross-process approvals go through the running daemon's HTTP API: the
  // daemon owns the in-memory approval waiters.
  if (sub === "approve") return cmdTaskApproval(io, home, true, positionals[2]);
  if (sub === "deny") return cmdTaskApproval(io, home, false, positionals[2]);

  const { config } = loadConfig(home);
  const db = openDatabase(path.join(home, "hub.db"));
  try {
    switch (sub) {
      case "create": {
        const slug = flags.project?.[0]?.trim() ?? "";
        const title = flags.title?.[0] ?? "";
        if (slug.length === 0) {
          io.stderr.write("error: --project <slug> is required\n");
          return 1;
        }
        if (title.trim().length === 0) {
          io.stderr.write("error: --title must be a non-empty string\n");
          return 1;
        }
        const isGeneral = slug === GENERAL_PROJECT_SLUG;
        const project = isGeneral
          ? undefined
          : config.projects.find((candidate) => candidate.slug === slug);
        if (!isGeneral && project === undefined) {
          const known = config.projects.map((candidate) => candidate.slug).join(", ");
          io.stderr.write(
            `error: unknown project "${slug}" (known projects: ${known.length > 0 ? known : "(none configured)"}; or use "${GENERAL_PROJECT_SLUG}")\n`,
          );
          return 1;
        }
        // General tasks default to single-pass; git projects use profile default.
        const workflow = flags.workflow?.[0] ?? (isGeneral ? "single-pass" : config.execution.mode);
        if (workflow !== "gated" && workflow !== "single-pass") {
          io.stderr.write(
            `error: invalid --workflow "${workflow}" (expected one of: ${WORKFLOWS.join(", ")})\n`,
          );
          return 1;
        }
        const complexityRaw = flags.complexity?.[0] ?? (flags.complex !== undefined ? "complex" : "normal");
        if (complexityRaw !== "normal" && complexityRaw !== "complex") {
          io.stderr.write(`error: invalid --complexity "${complexityRaw}" (expected normal|complex)\n`);
          return 1;
        }
        const complexity: TaskComplexity = complexityRaw;
        const priorityRaw = flags.priority?.[0];
        let priority = 0;
        if (priorityRaw !== undefined) {
          priority = Number.parseInt(priorityRaw, 10);
          if (!Number.isInteger(priority)) {
            io.stderr.write(`error: invalid --priority "${priorityRaw}" (expected an integer)\n`);
            return 1;
          }
        }
        const dependsOn = collectList(flags, "depends-on");
        let branchName: string | undefined;
        if (flags.branch !== undefined) {
          const rawBranch = flags.branch[0] ?? "";
          try {
            branchName = validateExplicitBranchName(rawBranch);
          } catch (err) {
            io.stderr.write(`error: invalid --branch: ${errorMessage(err)}\n`);
            return 1;
          }
        }
        if (!isGeneral && project !== undefined) {
          const repoPath = project.paths[0];
          if (repoPath === undefined || repoPath.length === 0) {
            io.stderr.write(
              `error: project "${slug}" has no repository paths configured (or use "--project ${GENERAL_PROJECT_SLUG}")\n`,
            );
            return 1;
          }
          try {
            await assertGitRepository(slug, repoPath);
          } catch (err) {
            io.stderr.write(`error: ${errorMessage(err)}\n`);
            return 1;
          }
        }
        // The daemon may hold a write lock on hub.db: retry SQLITE_BUSY with backoff.
        const task = await withSqliteRetry(() =>
          createTask(db, {
            title,
            body: flags.body?.[0] ?? "",
            projectSlug: slug,
            workflow,
            complexity,
            waveId: flags.wave?.[0]?.trim() || undefined,
            branchName,
            priority,
            dependsOn,
          }),
        );
        printJson(io.stdout, task);
        return 0;
      }
      case "list": {
        const statusFlag = flags.status?.[0];
        let status: TaskStatus | undefined;
        if (statusFlag !== undefined) {
          if (!TASK_STATUSES.includes(statusFlag as TaskStatus)) {
            io.stderr.write(
              `error: invalid --status "${statusFlag}" (expected one of: ${TASK_STATUSES.join(", ")})\n`,
            );
            return 1;
          }
          status = statusFlag as TaskStatus;
        }
        const projectSlug = flags.project?.[0];
        if (projectSlug !== undefined) {
          const project = config.projects.find((candidate) => candidate.slug === projectSlug);
          if (project === undefined) {
            const known = config.projects.map((candidate) => candidate.slug).join(", ");
            io.stderr.write(
              `error: unknown project "${projectSlug}" (known projects: ${known.length > 0 ? known : "(none configured)"})\n`,
            );
            return 1;
          }
        }
        printJson(io.stdout, listTasks(db, { status, projectSlug, waveId: flags.wave?.[0]?.trim() || undefined }));
        return 0;
      }
      case "show": {
        const id = positionals[2];
        if (id === undefined || id.length === 0) {
          io.stderr.write("error: missing task id (usage: task show <id> [--markdown])\n");
          return 1;
        }
        const task = getTask(db, id);
        if (task === null) {
          io.stderr.write(`error: unknown task "${id}"\n`);
          return 1;
        }
        const events = listTaskEvents(db, id);
        if (flags.markdown !== undefined) {
          const attempts = listTaskAttempts(db, id);
          io.stdout.write(formatTaskMarkdownReport(task, events, attempts));
          return 0;
        }
        printJson(io.stdout, { task, events });
        return 0;
      }
      case "block": {
        const id = positionals[2];
        const question = flags.question?.[0] ?? "";
        if (id === undefined || id.length === 0) {
          io.stderr.write("error: missing task id (usage: task block <id> --question <q>)\n");
          return 1;
        }
        if (question.trim().length === 0) {
          io.stderr.write("error: --question must be a non-empty string\n");
          return 1;
        }
        const task = blockTask(db, id, question, null);
        printJson(io.stdout, task);
        return 0;
      }
      case "unblock": {
        const id = positionals[2];
        const answer = flags.answer?.[0] ?? "";
        if (id === undefined || id.length === 0) {
          io.stderr.write("error: missing task id (usage: task unblock <id> --answer <a>)\n");
          return 1;
        }
        if (answer.trim().length === 0) {
          io.stderr.write("error: --answer must be a non-empty string\n");
          return 1;
        }
        const task = unblockTask(db, id, answer, "cli");
        printJson(io.stdout, task);
        return 0;
      }
      case "complete":
      case "done": {
        if (isHubRole(io.env)) {
          io.stderr.write(`error: task complete is reserved for the hub/operator session (HERALD_ROLE=${currentRole(io.env)})\n`);
          return 1;
        }
        const id = positionals[2];
        if (id === undefined || id.length === 0) {
          io.stderr.write(`error: missing task id (usage: task ${sub} <id> [--summary <text>] [--pr <url>])\n`);
          return 1;
        }
        const summary = flags.summary?.[0]?.trim() || undefined;
        const prUrl = flags.pr?.[0]?.trim() || undefined;
        let token = "";
        try {
          token = loadSecrets(home).DAEMON_TOKEN ?? "";
        } catch {
          token = "";
        }
        if (token.length > 0) {
          try {
            const payloadBody: Record<string, string> = {};
            if (summary !== undefined) payloadBody.summary = summary;
            if (prUrl !== undefined) payloadBody.prUrl = prUrl;
            const res = await (io.fetch ?? fetch)(
              `http://127.0.0.1:${config.wsPort}/api/tasks/${encodeURIComponent(id)}/complete`,
              {
                method: "POST",
                headers: {
                  authorization: `Bearer ${token}`,
                  "content-type": "application/json",
                },
                body: JSON.stringify(payloadBody),
                signal: AbortSignal.timeout(5_000),
              },
            );
            if (res.ok) {
              const payload = (await res.json()) as { task?: unknown };
              printJson(io.stdout, payload.task ?? payload);
              return 0;
            }
          } catch {
            // Daemon unreachable; fall back to direct SQLite update below.
          }
        }
        const before = getTask(db, id);
        if (before === null) {
          io.stderr.write(`error: unknown task "${id}"\n`);
          return 1;
        }
        if (prUrl !== undefined) {
          try {
            setTaskPrUrl(db, id, prUrl);
          } catch (err) {
            io.stderr.write(`error: ${errorMessage(err)}\n`);
            return 1;
          }
        }
        const task = await withSqliteRetry(() => completeTaskManual(db, id, summary, "cli"));
        printJson(io.stdout, task);
        return 0;
      }
      case "retry":
      case "cancel": {
        const id = positionals[2];
        if (id === undefined || id.length === 0) {
          io.stderr.write(`error: missing task id (usage: task ${sub} <id>)\n`);
          return 1;
        }
        const before = getTask(db, id);
        if (before === null) {
          io.stderr.write(`error: unknown task "${id}"\n`);
          return 1;
        }
        // The daemon may hold the write lock: retry SQLITE_BUSY with backoff.
        let feedback: string | undefined;
        if (sub === "retry") {
          const loaded = await readRetryFeedback(io, flags);
          if (!loaded.ok) return 1;
          feedback = loaded.feedback;
        }
        const transition = () => (sub === "retry" ? retryTask(db, id, "cli", undefined, feedback) : cancelTask(db, id, "cli"));
        try {
          const task = await withSqliteRetry(transition);
          if (sub === "retry" && task.body.trim().length > MAX_WORKER_TASK_BODY_CHARS) {
            io.stderr.write(
              `warning: task body is ${task.body.trim().length} chars (exceeds worker prompt limit of ${MAX_WORKER_TASK_BODY_CHARS}); overflow will be truncated with a marker\n`,
            );
          }
          printJson(io.stdout, {
            ...task,
            note:
              sub === "retry"
                ? "queued as ready; the daemon picks it up on its next dispatcher tick"
              : before.status === "in_progress" || before.status === "waiting_approval"
                ? "a worker already running this task stops at the end of its current turn"
                : undefined,
          });
          return 0;
        } catch (err) {
          io.stderr.write(`error: ${errorMessage(err)}\n`);
          return 1;
        }
      }
      default: {
        io.stderr.write(
          `error: unknown task subcommand "${sub ?? ""}" (expected create|list|show|block|unblock|approve|deny|retry|cancel)\n`,
        );
        return 1;
      }
    }
  } finally {
    db.close();
  }
}

// ---------------------------------------------------------------------------
// project commands
// ---------------------------------------------------------------------------

export interface DiscoveredSubrepo {
  dirName: string;
  slugSuffix: string;
  repoPath: string;
  defaultBranch: string;
}

/** Sanitizes a child directory name into a valid project-slug suffix. */
export function sanitizeSubrepoSegment(dirName: string): string {
  return dirName
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9._-]+/g, "-")
    .replace(/^[^a-z0-9]+/, "")
    .replace(/[^a-z0-9]+$/, "");
}

/** Detects a git repository's real default branch (remote HEAD -> current branch -> local branches -> fallback). */
export async function detectRepoDefaultBranch(repoPath: string, fallback = "main"): Promise<string> {
  const remoteHead = await runGit(repoPath, ["symbolic-ref", "--short", "refs/remotes/origin/HEAD"]);
  if (remoteHead.exitCode === 0) {
    const trimmed = remoteHead.stdout.trim().replace(/^origin\//, "");
    if (trimmed.length > 0) return trimmed;
  }
  const symHead = await runGit(repoPath, ["symbolic-ref", "--short", "HEAD"]);
  if (symHead.exitCode === 0) {
    const trimmed = symHead.stdout.trim();
    if (trimmed.length > 0) return trimmed;
  }
  const refs = await runGit(repoPath, ["for-each-ref", "--format=%(refname:short)", "refs/heads/"]);
  if (refs.exitCode === 0) {
    const branches = refs.stdout
      .split(/\r?\n/)
      .map((line) => line.trim())
      .filter((line) => line.length > 0);
    for (const preferred of ["main", "master", "develop"]) {
      if (branches.includes(preferred)) return preferred;
    }
    if (branches.length === 1) return branches[0]!;
  }
  return fallback;
}

/** Scans immediate non-hidden child directories of `umbrellaDir` for valid git repositories. */
export async function discoverChildGitRepos(umbrellaDir: string): Promise<DiscoveredSubrepo[]> {
  let entries: Dirent[];
  try {
    entries = readdirSync(umbrellaDir, { withFileTypes: true });
  } catch {
    return [];
  }
  const sorted = [...entries].sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
  const discovered: DiscoveredSubrepo[] = [];
  for (const entry of sorted) {
    if (entry.name.startsWith(".") || entry.name === "node_modules") continue;
    const childPath = path.join(umbrellaDir, entry.name);
    let isDir = entry.isDirectory();
    if (!isDir && entry.isSymbolicLink()) {
      try {
        isDir = statSync(childPath).isDirectory();
      } catch {
        isDir = false;
      }
    }
    if (!isDir) continue;
    const check = await checkGitRepository(childPath);
    if (!check.ok) continue;
    const slugSuffix = sanitizeSubrepoSegment(entry.name);
    if (slugSuffix.length === 0) continue;
    const defaultBranch = await detectRepoDefaultBranch(childPath);
    discovered.push({
      dirName: entry.name,
      slugSuffix,
      repoPath: childPath,
      defaultBranch,
    });
  }
  return discovered;
}

function formatPlainTable(headers: ReadonlyArray<string>, rows: ReadonlyArray<ReadonlyArray<string>>): string {
  const widths = headers.map((header, idx) =>
    Math.max(header.length, ...rows.map((row) => (row[idx] ?? "").length)),
  );
  const renderRow = (cells: ReadonlyArray<string>): string =>
    cells
      .map((cell, idx) => (idx === cells.length - 1 ? cell : cell.padEnd(widths[idx]!)))
      .join("  ");
  return [renderRow(headers), ...rows.map(renderRow)].join("\n");
}

async function projectAdd(
  io: CliIO,
  flags: Record<string, string[]>,
  home: string,
  slug: string | undefined,
): Promise<number> {
  if (slug === undefined || slug.length === 0) {
    io.stderr.write("error: missing project slug (usage: project add <slug> --path <path>)\n");
    return 1;
  }
  if (!PROJECT_SLUG_PATTERN.test(slug)) {
    io.stderr.write(
      `error: invalid project slug "${slug}" (must match ${PROJECT_SLUG_PATTERN.source})\n`,
    );
    return 1;
  }
  const rawPath = flags.path?.[0];
  if (rawPath === undefined || rawPath.trim().length === 0) {
    io.stderr.write("error: --path <path> is required\n");
    return 1;
  }
  const hasGroupFlag = flags.group !== undefined;
  const rawGroup = flags.group?.[0]?.trim();
  if (hasGroupFlag && (!rawGroup || !PROJECT_SLUG_PATTERN.test(rawGroup))) {
    io.stderr.write(
      `error: invalid project group "${rawGroup ?? ""}" (must match ${PROJECT_SLUG_PATTERN.source})\n`,
    );
    return 1;
  }
  const expanded = expandHome(rawPath.trim(), io.env);
  let stat: ReturnType<typeof statSync> | null = null;
  try {
    stat = statSync(expanded);
  } catch {
    stat = null;
  }
  if (stat === null || !stat.isDirectory()) {
    io.stderr.write(`error: project path does not exist: ${expanded}\n`);
    return 1;
  }

  const configPath = path.join(home, "config.json");
  let rawText: string;
  try {
    rawText = readFileSync(configPath, "utf8");
  } catch {
    io.stderr.write(`error: config file not found: ${configPath}. Run herald init first.\n`);
    return 1;
  }
  let raw: unknown;
  try {
    raw = JSON.parse(rawText);
  } catch (err) {
    io.stderr.write(`error: invalid JSON in ${configPath}: ${errorMessage(err)}\n`);
    return 1;
  }
  if (raw === null || typeof raw !== "object" || Array.isArray(raw)) {
    io.stderr.write(`error: invalid config root in ${configPath} (expected a JSON object)\n`);
    return 1;
  }
  const root = raw as Record<string, unknown>;
  const existingProjects = Array.isArray(root.projects) ? (root.projects as unknown[]) : [];
  const existingSlugs = new Set<string>();
  for (const entry of existingProjects) {
    if (
      entry !== null &&
      typeof entry === "object" &&
      !Array.isArray(entry) &&
      typeof (entry as { slug?: unknown }).slug === "string"
    ) {
      existingSlugs.add((entry as { slug: string }).slug);
    }
  }

  const discoverExplicit = flags["discover-subrepos"] !== undefined;
  let discoveredSubrepos: DiscoveredSubrepo[] | null = null;
  if (discoverExplicit) {
    discoveredSubrepos = await discoverChildGitRepos(expanded);
    if (discoveredSubrepos.length === 0) {
      io.stderr.write(`error: no child git repositories found under ${expanded}\n`);
      return 1;
    }
  } else {
    const rootGitCheck = await checkGitRepository(expanded);
    if (!rootGitCheck.ok) {
      const children = await discoverChildGitRepos(expanded);
      if (children.length > 0) {
        discoveredSubrepos = children;
      }
    }
  }

  const workflowFile = flags["workflow-file"]?.[0]?.trim();
  const expandedWorkflowFile =
    workflowFile !== undefined && workflowFile.length > 0
      ? expandHome(workflowFile, io.env)
      : undefined;

  if (discoveredSubrepos !== null) {
    const groupName = rawGroup && rawGroup.length > 0 ? rawGroup : slug;
    const overrideBranch = flags["default-branch"]?.[0]?.trim();
    const addedEntries: Array<Record<string, unknown>> = [];
    const addedSlugs = new Set<string>();
    const skipped: Array<{ slug: string; path: string; defaultBranch: string; reason: string }> = [];

    for (const repo of discoveredSubrepos) {
      const childSlug = `${slug}-${repo.slugSuffix}`;
      const branch = overrideBranch && overrideBranch.length > 0 ? overrideBranch : repo.defaultBranch;
      if (!PROJECT_SLUG_PATTERN.test(childSlug)) {
        skipped.push({ slug: childSlug, path: repo.repoPath, defaultBranch: branch, reason: "invalid slug" });
        continue;
      }
      if (existingSlugs.has(childSlug) || addedSlugs.has(childSlug)) {
        skipped.push({ slug: childSlug, path: repo.repoPath, defaultBranch: branch, reason: "already exists" });
        continue;
      }
      const entry: Record<string, unknown> = {
        slug: childSlug,
        paths: [repo.repoPath],
        defaultBranch: branch,
        group: groupName,
      };
      if (expandedWorkflowFile !== undefined) entry.workflowFile = expandedWorkflowFile;
      addedEntries.push(entry);
      addedSlugs.add(childSlug);
    }

    if (addedEntries.length === 0) {
      const detail = skipped.map((item) => item.slug).join(", ");
      io.stderr.write(`error: all discovered sub-repositories already exist (${detail})\n`);
      return 1;
    }

    root.projects = [...existingProjects, ...addedEntries];
    const parsed = appConfigSchema.safeParse(root);
    if (!parsed.success) {
      io.stderr.write(`error: adding discovered projects for "${slug}" produced an invalid config\n`);
      return 1;
    }
    writeFileSync(configPath, `${JSON.stringify(root, null, 2)}\n`);
    const addedParsed = parsed.data.projects.filter((project) => addedSlugs.has(project.slug));

    if (flags.json !== undefined) {
      printJson(io.stdout, {
        group: groupName,
        umbrellaPath: expanded,
        added: addedParsed,
        skipped,
      });
    } else {
      const header = `Discovered ${discoveredSubrepos.length} git repo(s) in ${expanded} (group: ${groupName}):`;
      const hasSkipped = skipped.length > 0;
      const tableHeaders = hasSkipped
        ? ["SLUG", "GROUP", "BRANCH", "PATH", "STATUS"]
        : ["SLUG", "GROUP", "BRANCH", "PATH"];
      const tableRows: string[][] = [
        ...addedParsed.map((project) =>
          hasSkipped
            ? [project.slug, project.group ?? groupName, project.defaultBranch, project.paths[0] ?? "", "added"]
            : [project.slug, project.group ?? groupName, project.defaultBranch, project.paths[0] ?? ""],
        ),
        ...skipped.map((item) => [
          item.slug,
          groupName,
          item.defaultBranch,
          item.path,
          `skipped (${item.reason})`,
        ]),
      ];
      io.stdout.write(`${header}\n\n${formatPlainTable(tableHeaders, tableRows)}\n`);
    }
    return await notifyDaemonReload(io, home, parsed.data.wsPort, "/api/reload");
  }

  if (existingSlugs.has(slug)) {
    io.stderr.write(`error: project "${slug}" already exists\n`);
    return 1;
  }

  const newProject: Record<string, unknown> = {
    slug,
    paths: [expanded],
    defaultBranch: flags["default-branch"]?.[0]?.trim() || "main",
  };
  const name = flags.name?.[0]?.trim();
  if (name !== undefined && name.length > 0) newProject.name = name;
  if (rawGroup !== undefined && rawGroup.length > 0) newProject.group = rawGroup;
  if (expandedWorkflowFile !== undefined) {
    newProject.workflowFile = expandedWorkflowFile;
  }

  // Merge into the RAW object so unknown keys survive, then re-validate.
  root.projects = [...existingProjects, newProject];
  const parsed = appConfigSchema.safeParse(root);
  if (!parsed.success || !parsed.data.projects.some((project) => project.slug === slug)) {
    io.stderr.write(`error: adding project "${slug}" produced an invalid config\n`);
    return 1;
  }
  writeFileSync(configPath, `${JSON.stringify(root, null, 2)}\n`);
  printJson(io.stdout, parsed.data.projects.find((project) => project.slug === slug));
  return await notifyDaemonReload(io, home, parsed.data.wsPort, "/api/reload");
}

// ---------------------------------------------------------------------------
async function cmdVoice(
  io: CliIO,
  args: string[],
  flags: Record<string, string[]>,
  home: string,
): Promise<number> {
  const action = (args[0] ?? "status").toLowerCase();
  const autoYes = flags.yes !== undefined;
  const platform = io.platform ?? process.platform;
  const arch = process.arch;
  const env = io.env ?? process.env;
  const locateBin = (name: string): string | null => locateOnPath(name, env);
  let voiceCfg = appConfigSchema.parse({ projects: [] }).voice;
  let hasConfig = false;
  let wsPort = 47310;
  try {
    const loaded = loadConfig(home);
    voiceCfg = loaded.config.voice;
    wsPort = loaded.config.wsPort;
    hasConfig = true;
  } catch {
    // Fall back to default voice settings when config.json is absent/invalid.
  }

  const formatLangLabel = (raw?: string | null): string =>
    raw && raw.trim().length > 0 && raw.trim().toLowerCase() !== "auto"
      ? raw.trim().toLowerCase()
      : "auto (multilingual)";

  const normalizeVoiceLanguageArg = (
    raw: string,
  ): { ok: true; value: string | null } | { ok: false; error: string } => {
    const lower = raw.trim().toLowerCase();
    if (lower === "" || lower === "auto" || lower === "none") {
      return { ok: true, value: null };
    }
    if (/^[a-z]{2,3}$/.test(lower)) {
      return { ok: true, value: lower };
    }
    return {
      ok: false,
      error: `invalid language "${raw}" (use "auto" for multilingual or a 2–3 letter ISO code like "en", "ru")`,
    };
  };

  const applyVoiceConfigUpdate = async (update: {
    language?: string | null;
    initialPrompt?: string | null;
  }): Promise<number> => {
    mutateConfig(home, (root) => {
      const voice =
        root.voice !== null && typeof root.voice === "object" && !Array.isArray(root.voice)
          ? { ...(root.voice as Record<string, unknown>) }
          : {};
      if (update.language !== undefined) {
        if (update.language === null || update.language.trim() === "") delete voice.language;
        else voice.language = update.language.trim().toLowerCase();
      }
      if (update.initialPrompt !== undefined) {
        if (update.initialPrompt === null || update.initialPrompt.trim() === "") {
          delete voice.initialPrompt;
        } else {
          voice.initialPrompt = update.initialPrompt.trim();
        }
      }
      root.voice = voice;
    });
    return await notifyDaemonReload(io, home, wsPort, "/api/reload");
  };

  const stt = getVoiceStatus(voiceCfg, { homeDir: home, env, platform, arch, locateBin });
  const recorder = detectTuiRecorder(voiceCfg, { platform, locateBin });

  if (action === "status") {
    const lines = [
      `voice input: ${stt.enabled ? "enabled" : "disabled"}`,
      `  STT backend: ${stt.available ? stt.backend : "missing"}`,
      `  recorder:    ${recorder !== null ? recorder.kind : "missing"}`,
      `  language:    ${formatLangLabel(voiceCfg.language)}`,
      `  model:       ${voiceCfg.model ?? "mlx-community/whisper-large-v3-turbo (default for mlx_whisper)"}`,
    ];
    if (voiceCfg.initialPrompt) {
      lines.push(`  prompt:      ${voiceCfg.initialPrompt}`);
    }
    io.stdout.write(lines.join("\n") + "\n");
    if (!stt.available) io.stdout.write(`  install STT: ${getVoiceInstallHint(platform, arch)}\n`);
    if (recorder === null) io.stdout.write(`  install rec: ${getRecorderInstallHint(platform)}\n`);
    return 0;
  }

  if (action === "language" || action === "lang") {
    const rawLangArg = args[1] ?? flags.language?.at(-1);
    const hasPromptFlag = flags.prompt !== undefined;
    const clearPrompt = flags["clear-prompt"] !== undefined;
    if (rawLangArg === undefined && !hasPromptFlag && !clearPrompt) {
      io.stdout.write(`voice language: ${formatLangLabel(voiceCfg.language)}\n`);
      if (voiceCfg.initialPrompt) {
        io.stdout.write(`voice prompt:   ${voiceCfg.initialPrompt}\n`);
      }
      io.stdout.write("usage: herald voice language <auto|en|ru|...> [--prompt <text> | --clear-prompt]\n");
      return 0;
    }
    const update: { language?: string | null; initialPrompt?: string | null } = {};
    if (rawLangArg !== undefined) {
      const parsedLang = normalizeVoiceLanguageArg(rawLangArg);
      if (!parsedLang.ok) {
        io.stderr.write(`error: ${parsedLang.error}\n`);
        return 2;
      }
      update.language = parsedLang.value;
    }
    if (clearPrompt) {
      update.initialPrompt = null;
    } else if (hasPromptFlag) {
      const rawPrompt = (flags.prompt?.at(-1) ?? "").trim();
      if (rawPrompt.length === 0 || rawPrompt.length > 500) {
        io.stderr.write("error: invalid --prompt (expected 1–500 characters)\n");
        return 2;
      }
      update.initialPrompt = rawPrompt;
    }
    if (!hasConfig) {
      io.stderr.write(`error: config.json not found in ${home}; run "herald init" first\n`);
      return 1;
    }
    if (update.language !== undefined) {
      io.stdout.write(`set voice language to ${formatLangLabel(update.language)}\n`);
    }
    if (update.initialPrompt !== undefined) {
      io.stdout.write(
        update.initialPrompt === null
          ? "cleared voice initialPrompt\n"
          : `set voice initialPrompt\n`,
      );
    }
    return await applyVoiceConfigUpdate(update);
  }

  if (action !== "setup") {
    io.stderr.write(`error: unknown voice action "${action}" (expected status, setup, or language)\n`);
    return 2;
  }

  if (!stt.enabled) {
    io.stdout.write("Voice input is disabled in config.json (`voice.enabled: false`).\n");
    return 0;
  }

  const stdinStream = io.stdin as NodeJS.ReadableStream & { isTTY?: boolean };
  const stdoutStream = io.stdout as NodeJS.WriteStream & { isTTY?: boolean };
  const isTty = Boolean(stdinStream?.isTTY && stdoutStream?.isTTY);

  const askLine = async (question: string): Promise<string> => {
    io.stdout.write(question);
    return await new Promise<string>((resolve) => {
      let buf = "";
      let settled = false;
      const done = (val: string): void => {
        if (settled) return;
        settled = true;
        stdinStream.off?.("data", onData);
        stdinStream.off?.("end", onEnd);
        stdinStream.off?.("close", onEnd);
        stdinStream.pause?.();
        resolve(val);
      };
      const onData = (chunk: Buffer | string): void => {
        const s = typeof chunk === "string" ? chunk : chunk.toString("utf8");
        buf += s;
        if (buf.includes("\n") || buf.includes("\r")) {
          done(buf.trim());
        }
      };
      const onEnd = (): void => {
        done(buf.trim());
      };
      stdinStream.resume?.();
      stdinStream.on?.("data", onData);
      stdinStream.on?.("end", onEnd);
      stdinStream.on?.("close", onEnd);
    });
  };

  const askYesNo = async (question: string): Promise<boolean> => {
    if (autoYes) return true;
    if (!isTty) return false;
    const answer = await askLine(`${question} [y/N] `);
    return /^y(es)?$/i.test(answer);
  };

  const runInstall = (argv: string[]): number => {
    io.stdout.write(`Running: ${argv.join(" ")}\n`);
    const res = Bun.spawnSync(argv, { stdout: "inherit", stderr: "inherit", stdin: "inherit", env });
    return res.exitCode ?? 1;
  };

  if (stt.available) {
    io.stdout.write(`STT backend already installed: ${stt.backend}\n`);
  } else if (platform === "darwin" && arch === "arm64") {
    const uv = locateBin("uv");
    const pipx = locateBin("pipx");
    const brew = locateBin("brew");
    const cmd = uv
      ? [uv, "tool", "install", "mlx-whisper"]
      : pipx
        ? [pipx, "install", "mlx-whisper"]
        : null;
    if (cmd === null) {
      if (brew && (await askYesNo("Install `uv` via Homebrew and then `mlx-whisper` (~300 MB) for local voice transcription?"))) {
        const uvCode = runInstall([brew, "install", "uv"]);
        if (uvCode !== 0) {
          io.stderr.write(`error: Homebrew exited with code ${uvCode}\n`);
          return uvCode;
        }
        const uvBin = locateBin("uv") ?? "uv";
        const mlxCode = runInstall([uvBin, "tool", "install", "mlx-whisper"]);
        if (mlxCode !== 0) {
          io.stderr.write(`error: installer exited with code ${mlxCode}\n`);
          return mlxCode;
        }
      } else {
        io.stdout.write(`${getVoiceInstallHint(platform, arch)}\n`);
      }
    } else if (await askYesNo("Install local voice transcription (`mlx-whisper`, ~300 MB)?")) {
      const code = runInstall(cmd);
      if (code !== 0) {
        io.stderr.write(`error: installer exited with code ${code}\n`);
        return code;
      }
    } else {
      io.stdout.write(`Skipped. You can run later: ${cmd.join(" ")}\n`);
    }
  } else {
    io.stdout.write(`${getVoiceInstallHint(platform, arch)}\n`);
  }

  if (recorder !== null) {
    io.stdout.write(`Microphone recorder already installed: ${recorder.kind}\n`);
  } else if (platform === "darwin") {
    const brew = locateBin("brew");
    if (brew && (await askYesNo("Install `ffmpeg` via Homebrew for microphone recording?"))) {
      const code = runInstall([brew, "install", "ffmpeg"]);
      if (code !== 0) {
        io.stderr.write(`error: Homebrew exited with code ${code}\n`);
        return code;
      }
    } else {
      io.stdout.write(`${getRecorderInstallHint(platform)}\n`);
    }
  } else {
    io.stdout.write(`${getRecorderInstallHint(platform)}\n`);
  }

  // Language & mixed-language technical prompt configuration
  const flagLang = flags.language?.at(-1);
  const flagPrompt = flags.prompt?.at(-1);
  const clearPromptFlag = flags["clear-prompt"] !== undefined;
  if (flagLang !== undefined || flagPrompt !== undefined || clearPromptFlag) {
    const update: { language?: string | null; initialPrompt?: string | null } = {};
    if (flagLang !== undefined) {
      const parsedLang = normalizeVoiceLanguageArg(flagLang);
      if (!parsedLang.ok) {
        io.stderr.write(`error: ${parsedLang.error}\n`);
        return 2;
      }
      update.language = parsedLang.value;
    }
    if (clearPromptFlag) {
      update.initialPrompt = null;
    } else if (flagPrompt !== undefined) {
      const trimmed = flagPrompt.trim();
      if (trimmed.length === 0 || trimmed.length > 500) {
        io.stderr.write("error: invalid --prompt (expected 1–500 characters)\n");
        return 2;
      }
      update.initialPrompt = trimmed;
    }
    if (hasConfig) {
      return await applyVoiceConfigUpdate(update);
    }
  } else if (!autoYes && isTty && hasConfig) {
    const langAnswer = await askLine(
      "Voice language — press Enter for auto (multilingual, e.g. EN + RU) or enter an ISO code (en, ru, de, ...): ",
    );
    const update: { language?: string | null; initialPrompt?: string | null } = {};
    if (langAnswer.length > 0) {
      const parsedLang = normalizeVoiceLanguageArg(langAnswer);
      if (!parsedLang.ok) {
        io.stderr.write(`error: ${parsedLang.error}\n`);
        return 2;
      }
      update.language = parsedLang.value;
    } else {
      update.language = null;
    }
    if (await askYesNo("Keep English technical terms in English when dictating in another language?")) {
      update.initialPrompt = defaultBilingualPromptForLanguage(update.language, env);
    }
    return await applyVoiceConfigUpdate(update);
  } else {
    io.stdout.write(
      `Voice language: ${formatLangLabel(voiceCfg.language)}. Change anytime: herald voice language <auto|en|ru|...>\n`,
    );
  }

  return 0;
}

// logs & doctor
// ---------------------------------------------------------------------------

export const DEFAULT_LOG_LINES = 100;
export const MAX_LOG_LINES = 10_000;
const LOG_READ_WINDOW_BYTES = 2 * 1024 * 1024;

/**
 * Secret values for redaction from .env + daemon.token alone (config.json is
 * NOT read), so `logs`, `usage` and `service` keep redacting while the config
 * is broken or absent. Empty only when nothing loads (no files at all). A
 * malformed .env (which makes loadSecrets throw) still yields daemon.token, so
 * DAEMON_TOKEN stays redacted. Fails closed: an unreadable daemon.token throws
 * (runCli prints the error and exits 1) instead of printing unredacted output.
 */
export function loadRedactionSecrets(home: string): string[] {
  try {
    return secretValuesOf(loadSecrets(home));
  } catch {
    const token = readDaemonToken(home);
    return token === null ? [] : [token];
  }
}

/** Reads at most the last `maxBytes` of a file (bounded memory for big logs). */
export function readTailBytes(filePath: string, maxBytes: number): string {
  const size = statSync(filePath).size;
  const length = Math.min(size, maxBytes);
  const fd = openSync(filePath, "r");
  try {
    const buffer = Buffer.alloc(length);
    if (length > 0) readSync(fd, buffer, 0, length, size - length);
    return buffer.toString("utf8");
  } finally {
    closeSync(fd);
  }
}

/** Parses `--lines N` (integer 1..MAX_LOG_LINES, default 100); returns the error text when invalid. */
export function parseLinesFlag(raw: string | undefined): number | string {
  if (raw === undefined) return DEFAULT_LOG_LINES;
  const lines = Number.parseInt(raw, 10);
  if (!Number.isInteger(lines) || lines < 1 || lines > MAX_LOG_LINES) {
    return `invalid --lines "${raw}" (expected an integer 1-${MAX_LOG_LINES})`;
  }
  return lines;
}

export interface LogTail {
  path: string;
  lines: string[];
  /** True when older lines exist in the file but were not shown. */
  truncated: boolean;
}

/** Last `lines` lines of one log file, each redacted. */
export function tailLogFile(filePath: string, lines: number, secrets: string[]): LogTail {
  const all = readTailBytes(filePath, LOG_READ_WINDOW_BYTES).split("\n");
  if (all[all.length - 1] === "") all.pop(); // trailing newline
  const window = all.slice(Math.max(0, all.length - lines));
  return {
    path: filePath,
    lines: window.map((line) => redactSecrets(line, secrets)),
    truncated: all.length > window.length,
  };
}

export interface TimelineEntry {
  at: number;
  kind: string;
  text: string;
}

/** Chronological view of one task: its events (payload as JSON) and its chat messages. */
export function taskTimeline(db: Parameters<typeof getTask>[0], taskId: string): TimelineEntry[] {
  const events: TimelineEntry[] = listTaskEvents(db, taskId).map((event) => ({
    at: event.createdAt,
    kind: event.kind,
    text: JSON.stringify(event.payload),
  }));
  const messages = db
    .query<{ role: string; content: string; created_at: number }, [string]>(
      "SELECT role, content, created_at FROM messages WHERE task_id = ? ORDER BY id",
    )
    .all(taskId)
    .map((message): TimelineEntry => ({ at: message.created_at, kind: `msg:${message.role}`, text: message.content }));
  return [...events, ...messages].sort((a, b) => a.at - b.at);
}

const CURATOR_SUBCOMMANDS = [
  "status",
  "usage",
  "run",
  "pause",
  "resume",
  "pin",
  "unpin",
  "archive",
  "restore",
  "prune",
] as const;

/** `<n>d ago` / `<n>h ago` / `<n>m ago` for a unix-seconds timestamp; `never` for null. */
function agoText(seconds: number | null, now: number): string {
  if (seconds === null) return "never";
  const delta = Math.max(0, now - seconds);
  if (delta >= 86400) return `${Math.floor(delta / 86400)}d ago`;
  if (delta >= 3600) return `${Math.floor(delta / 3600)}h ago`;
  return `${Math.max(1, Math.floor(delta / 60))}m ago`;
}

/** The archived skill a `curator restore <name>` names: bare name + optional --project; refuses ambiguity. */
function resolveArchivedSkill(
  io: CliIO,
  home: string,
  flags: Record<string, string[]>,
  name: string,
): { skillId: string; dir: string } | null {
  const projectSlug = flags.project?.[0]?.trim();
  const matches = listArchivedSkills(home).filter(
    (entry) =>
      entry.skillId.slice(entry.skillId.lastIndexOf("/") + 1) === name &&
      (projectSlug === undefined || projectSlug.length === 0 || entry.skillId.startsWith(`project/${projectSlug}/`)),
  );
  if (matches.length === 0) {
    io.stderr.write(`error: no archived skill "${name}"${projectSlug ? ` in project ${projectSlug}` : ""}\n`);
    return null;
  }
  if (matches.length > 1) {
    io.stderr.write(`error: "${name}" is archived in several tiers: ${matches.map((entry) => entry.skillId).join(", ")} (use --project <slug>)\n`);
    return null;
  }
  return matches[0];
}

/**
 * `herald curator status | usage | run [--no-consolidate] | pause | resume |
 * pin <name> | unpin <name> | archive <name> | restore <name> | prune`
 * (spec §9, §12). Reserved for the user's terminal like the skill writes: under
 * a hub role nothing runs, not even the read-only reports, so the curator
 * model never drives its own sweep. `run` takes the same `mkdir` lock as the
 * daemon's sweep (a concurrent run is refused with the holder's pid).
 */
async function cmdCurator(
  io: CliIO,
  flags: Record<string, string[]>,
  positionals: string[],
  home: string,
): Promise<number> {
  const sub = positionals[1] ?? "status";
  if (!(CURATOR_SUBCOMMANDS as readonly string[]).includes(sub)) {
    io.stderr.write(`error: unknown curator subcommand "${sub}". Known: ${CURATOR_SUBCOMMANDS.join(", ")}\n`);
    return 1;
  }
  if (isHubRole(io.env)) {
    io.stderr.write(`error: curator commands are reserved for the hub session (HERALD_ROLE=${currentRole(io.env)})\n`);
    return 1;
  }
  const { config, secrets } = loadConfig(home);
  const values = secretValuesOf(secrets);
  const curator = config.skills.curator;
  const now = Math.floor(Date.now() / 1000);

  if (sub === "status" || sub === "usage") {
    const state = readCuratorState(home);
    const snapshot = readUsage(home);
    if (sub === "status") {
      const mode = !config.skills.enabled ? "skills disabled" : !curator.enabled ? "disabled" : state.paused ? "paused" : "enabled";
      let next = "due at the next idle window";
      if (state.paused) next = "paused";
      else if (state.lastSweepAt !== null) {
        const inSeconds = state.lastSweepAt + curator.intervalHours * 3600 - now;
        if (inSeconds > 0) next = `in ${Math.max(1, Math.ceil(inSeconds / 3600))}h`;
      }
      io.stdout.write(`curator: ${mode}\n`);
      io.stdout.write(`last sweep: ${agoText(state.lastSweepAt, now)}, next sweep: ${next}, runs: ${state.runs}\n`);
      io.stdout.write(
        `thresholds: stale after ${curator.staleAfterDays}d, archive after ${curator.archiveAfterDays}d (agent-created, unpinned only); consolidation ${curator.consolidate ? "on" : "off"} (every ${curator.intervalHours}h after ${curator.minIdleMinutes} idle minute(s))\n`,
      );
      const plan = planSweep(snapshot, config, now);
      io.stdout.write(`stale skills (${plan.stale.length}):\n`);
      for (const skill of plan.stale) {
        const flagsText = [
          skill.pinned ? "pinned" : "",
          skill.createdBy === "user" ? "user-created" : "",
          plan.archive.some((entry) => entry.skillId === skill.skillId) ? "to archive" : "",
        ].filter((entry) => entry.length > 0);
        io.stdout.write(`  ${skill.skillId}  ${skill.inactiveDays}d inactive${flagsText.length > 0 ? `  [${flagsText.join(", ")}]` : ""}\n`);
      }
      const archived = listArchivedSkills(home);
      io.stdout.write(`archived skills (${archived.length}):\n`);
      for (const entry of archived) io.stdout.write(`  ${entry.skillId}\n`);
      return 0;
    }
    const rows = Object.entries(snapshot.skills).sort(([a], [b]) => (a < b ? -1 : 1));
    io.stdout.write(`${"skill".padEnd(40)} ${"views".padStart(5)} ${"patches".padStart(8)} ${"state".padEnd(8)} ${"last activity".padEnd(14)} flags\n`);
    for (const [id, skill] of rows) {
      const flagText = [skill.pinned ? "pinned" : "", skill.createdBy === "user" ? "user" : "agent", skill.absorbedInto ? `absorbed into ${skill.absorbedInto}` : ""]
        .filter((entry) => entry.length > 0)
        .join(", ");
      io.stdout.write(
        `${id.padEnd(40)} ${String(skill.viewCount).padStart(5)} ${String(skill.patchCount).padStart(8)} ${skill.state.padEnd(8)} ${agoText(skill.lastActivityAt, now).padEnd(14)} ${flagText}\n`,
      );
    }
    return 0;
  }

  if (sub === "pause" || sub === "resume") {
    const state = setCuratorPaused(home, sub === "pause");
    io.stdout.write(
      sub === "pause"
        ? "curator paused: no automatic sweep runs until `herald curator resume`\n"
        : "curator resumed: the next sweep runs at the next idle window\n",
    );
    if (!curator.enabled) io.stdout.write("note: skills.curator.enabled is false in config.json — the scheduler stays off\n");
    return state.paused === (sub === "pause") ? 0 : 1;
  }

  if (sub === "pin" || sub === "unpin" || sub === "archive") {
    const name = positionals[2];
    if (name === undefined) {
      io.stderr.write(`error: missing skill name (usage: curator ${sub} <name>)\n`);
      return 1;
    }
    const skill = resolveSkillForWrite(io, home, config, flags, name);
    if (skill === null) return 1;
    if (sub === "pin" || sub === "unpin") {
      const result = sub === "pin" ? pinSkill(home, skill.id) : unpinSkill(home, skill.id);
      io.stdout.write(`${sub === "pin" ? "pinned" : "unpinned"} ${result.skillId} (ledger ${result.ledgerId})\n`);
      return 0;
    }
    if (skill.scope === "repo") {
      io.stderr.write(`error: repo skills are read-only for the hub (${skill.id})\n`);
      return 1;
    }
    const result = archiveSkill(home, config, { scope: skill.scope, projectSlug: skill.projectSlug, name: skill.name }, { secrets: values });
    io.stdout.write(`archived ${result.skillId} (ledger ${result.ledgerId}${result.backup ? `, backup ${result.backup}` : ""})\n`);
    return 0;
  }

  if (sub === "restore") {
    const name = positionals[2];
    if (name === undefined) {
      io.stderr.write("error: missing skill name (usage: curator restore <name>)\n");
      return 1;
    }
    const entry = resolveArchivedSkill(io, home, flags, name);
    if (entry === null) return 1;
    // `profile/<name>` or `project/<slug>/<name>`.
    const [scope, slugOrName, maybeName] = entry.skillId.split("/");
    const project = scope === "project" && maybeName !== undefined;
    const result = restoreSkill(
      home,
      config,
      project
        ? { scope: "project", projectSlug: slugOrName, name: maybeName }
        : { scope: "profile", projectSlug: null, name: slugOrName },
      { secrets: values },
    );
    io.stdout.write(`restored ${result.skillId} (ledger ${result.ledgerId})\n`);
    return 0;
  }

  if (sub === "prune") {
    const removed = pruneBackups(home);
    if (removed.length === 0) {
      io.stdout.write("no backups older than 30 days\n");
      return 0;
    }
    io.stdout.write(`pruned ${removed.length} backup(s) older than 30 days:\n`);
    for (const name of removed) io.stdout.write(`  ${name}\n`);
    return 0;
  }

  // run [--no-consolidate]
  const noConsolidate = flags["no-consolidate"] !== undefined;
  const consolidate = curator.consolidate && !noConsolidate;
  const runnerFactory = consolidate
    ? (): AgentRunner =>
        new AgyAcpRunner({
          command: config.acp.command,
          guardrails: config.guardrails,
          secretValues: values,
          cwd: home,
          model: config.models.curator,
          name: "curator",
          env: withoutRoleMarkers(buildSafeAcpEnv()),
        })
    : undefined;
  const result = await runCuratorSweep({ homeDir: home, config, runnerFactory, consolidate, secrets: values });
  io.stdout.write(`${summarizeSweep(result)}\n`);
  for (const skill of result.stale) {
    if (!result.archived.some((entry) => entry.skillId === skill.skillId)) {
      io.stdout.write(`  stale ${skill.skillId}: ${skill.inactiveDays}d inactive${skill.pinned ? " (pinned)" : skill.createdBy === "user" ? " (user-created)" : ""}\n`);
    }
  }
  for (const skill of result.archived) {
    io.stdout.write(`  archived ${skill.skillId}: ${skill.inactiveDays}d inactive (ledger ${skill.ledgerId}${skill.backup ? `, backup ${skill.backup}` : ""})\n`);
  }
  for (const failure of result.failed) io.stdout.write(`  not archived ${failure.skillId}: ${failure.reason}\n`);
  const consolidation = result.consolidation;
  if (consolidation.status === "skipped") {
    io.stdout.write(`  consolidation skipped (${consolidation.reason ?? "unknown"})\n`);
  } else {
    io.stdout.write(`  consolidation: ${consolidation.merges.length} merge(s) applied, ${consolidation.rejected.length} rejected\n`);
    for (const merge of consolidation.merges) {
      io.stdout.write(`    ${merge.umbrellaId} (${merge.op}, ledger ${merge.ledgerId}) <- ${merge.absorbed.map((entry) => entry.skillId).join(", ")}\n`);
    }
    for (const rejected of consolidation.rejected) io.stdout.write(`    rejected ${rejected.name}: ${rejected.reason}\n`);
  }
  return result.failed.length > 0 ? 1 : 0;
}

function formatTimelineLine(entry: TimelineEntry): string {
  return `${new Date(entry.at * 1000).toISOString()} ${entry.kind.padEnd(14)} ${entry.text}`;
}

/**
 * `herald logs [--task <id>] [--lines N] [--json]`
 * - without `--task`: tail of `logs/daemon.log` + `logs/daemon.err.log` (launchd output);
 * - with `--task`: the task's event/message timeline from hub.db.
 * Every emitted line is redacted with the configured secret values.
 */
async function cmdLogs(io: CliIO, flags: Record<string, string[]>, home: string): Promise<number> {
  const json = flags.json !== undefined;
  const linesOrError = parseLinesFlag(flags.lines?.[0]);
  if (typeof linesOrError === "string") {
    io.stderr.write(`error: ${linesOrError}\n`);
    return 1;
  }
  const lines = linesOrError;
  const taskId = flags.task?.[0]?.trim();
  const secrets = loadRedactionSecrets(home);

  if (taskId !== undefined && taskId.length > 0) {
    const dbPath = path.join(home, "hub.db");
    if (!existsSync(dbPath)) {
      io.stderr.write(`error: ${dbPath} does not exist (no daemon has run yet)\n`);
      return 1;
    }
    const db = openDatabase(dbPath);
    try {
      const task = getTask(db, taskId);
      if (task === null) {
        io.stderr.write(`error: unknown task "${taskId}"\n`);
        return 1;
      }
      const entries = taskTimeline(db, taskId).map((entry) => ({ ...entry, text: redactSecrets(entry.text, secrets) }));
      const window = entries.slice(Math.max(0, entries.length - lines));
      if (json) {
        printJson(io.stdout, {
          task: { id: task.id, title: redactSecrets(task.title, secrets), status: task.status, projectSlug: task.projectSlug },
          entries: window,
          truncated: entries.length > window.length,
        });
      } else {
        io.stdout.write(`task ${task.id} [${task.status}] ${redactSecrets(task.title, secrets)}\n`);
        for (const entry of window) io.stdout.write(`${formatTimelineLine(entry)}\n`);
      }
      return 0;
    } finally {
      db.close();
    }
  }

  const files = ["daemon.log", "daemon.err.log"]
    .map((name) => path.join(home, "logs", name))
    .filter((filePath) => existsSync(filePath));
  if (files.length === 0) {
    io.stderr.write(
      `error: no log files under ${path.join(home, "logs")} (launchd writes daemon.log/daemon.err.log there; run "herald service install", or start the daemon in the foreground with "herald daemon")\n`,
    );
    return 1;
  }
  const tails = files.map((filePath) => tailLogFile(filePath, lines, secrets));
  if (json) {
    printJson(io.stdout, { files: tails });
    return 0;
  }
  for (const tail of tails) {
    io.stdout.write(
      `==> ${tail.path} (${tail.lines.length} line${tail.lines.length === 1 ? "" : "s"}${tail.truncated ? `, older lines not shown` : ""}) <==\n`,
    );
    if (tail.lines.length > 0) io.stdout.write(`${tail.lines.join("\n")}\n`);
  }
  return 0;
}

/** `herald doctor [--json] [--fix] [--network]`: prints the health report; exit 1 when any check fails. */
async function cmdDoctor(io: CliIO, flags: Record<string, string[]>, home: string): Promise<number> {
  const fix = flags.fix !== undefined;
  const actions: string[] = [];
  if (fix) {
    const fixedSkills = fixSkillsPermissions(home);
    ensureUserDirs(home);
    actions.push("Ensured workspace directories and permissions.");
    if (fixedSkills > 0) {
      actions.push(`Tightened permissions on ${fixedSkills} skills/ path(s) (0700 dirs, 0600 files).`);
    }

    const configPath = path.join(home, "config.json");
    if (migrateLegacyForcePushGuardrails(configPath)) {
      actions.push("Migrated legacy force-push denyPattern to require human approval (main/master force-push remains denied).");
    }
    if (migrateLegacyBroadRmRfGuardrails(configPath)) {
      actions.push("Migrated legacy broad rm -rf / requireApprovalPattern to destructive root, home, and system targets.");
    }

    const platform = io.platform ?? process.platform;
    const osHome = io.env.HOME?.trim() ?? "";
    const canTouchRealLaunchd = io.doctorDeps === undefined || io.runLaunchctl !== undefined;
    if (platform === "darwin" && osHome.length > 0 && canTouchRealLaunchd) {
      try {
        const cfg = loadConfig(home).config;
        const plistPath = launchAgentPath(osHome, cfg.profile);
        if (existsSync(plistPath)) {
          const argv = parseLaunchdProgramArguments(readFileSync(plistPath, "utf8"));
          const hasStaleCellar = argv.some((arg) => isStaleCellarPath(arg));
          const hasTccPaths = findMacosTccProtectedPaths(
            cfg.projects.flatMap((p) => p.paths),
            osHome,
          ).length > 0;
          const missingLauncher = hasTccPaths && (argv[0] === undefined || !isMacosLauncherPath(argv[0]));
          if (hasStaleCellar || missingLauncher) {
            const baseCommand = resolveServiceCommand(io, flags, home);
            if (typeof baseCommand !== "string") {
              const useAppLauncher = flags["no-app-launcher"] === undefined && io.runLaunchctl === undefined;
              const launcher = useAppLauncher
                ? ensureMacosLauncherApp({ osHomeDir: osHome, platform })
                : null;
              if (!hasStaleCellar && missingLauncher && launcher === null) {
                actions.push(
                  "Skipped launchd reinstall: Herald.app launcher could not be built (install Xcode Command Line Tools or move repos out of Desktop/Documents/Downloads).",
                );
              } else {
                const command =
                  launcher !== null
                    ? wrapCommandWithMacosLauncher(baseCommand, launcher.executablePath)
                    : baseCommand;
                const redactionSecrets = loadRedactionSecrets(home);
                const runLaunchctl = io.runLaunchctl ?? createRedactingLaunchctlRunner(redactionSecrets);
                await installLaunchdService({
                  osHomeDir: osHome,
                  hubHomeDir: home,
                  profile: cfg.profile,
                  command,
                  nodeBinDir: resolveNode24BinDir(),
                  extraEnvPaths: resolveServiceExtraPaths(io, osHome, baseCommand, flags),
                  ...(launcher !== null
                    ? {
                        associatedBundleIdentifier: launcher.bundleId,
                        processType: "Interactive" as const,
                      }
                    : {}),
                  runLaunchctl,
                });
                actions.push(
                  launcher !== null
                    ? `Reinstalled launchd service with stable path and ${launcher.appPath} launcher.`
                    : "Reinstalled launchd service with upgrade-safe executable path.",
                );
              }
            }
          }
        }
      } catch (err) {
        const msg = `warning: failed to repair launchd service: ${errorMessage(err)}`;
        actions.push(msg);
        if (flags.json === undefined) {
          io.stderr.write(`${msg}\n`);
        }
      }
    }

    if (flags.json === undefined) {
      for (const line of actions) {
        io.stdout.write(`${line}\n`);
      }
    }
  }
  const result = await runDoctor({
    homeDir: home,
    env: io.env,
    ...(io.doctorDeps ?? {}),
    ...(flags.network !== undefined ? { network: true } : {}),
  });
  if (flags.json !== undefined) {
    printJson(io.stdout, fix ? { ...result, fixed: true, actions } : result);
  } else {
    io.stdout.write(formatDoctorReport(result));
  }
  return result.ok ? 0 : 1;
}

async function cmdDemo(io: CliIO, flags: Record<string, string[]>): Promise<number> {
  const portRaw = flags.port?.[0];
  let port = 0;
  if (portRaw !== undefined) {
    const parsed = Number.parseInt(portRaw, 10);
    if (!/^\d+$/.test(portRaw) || parsed < 0 || parsed > 65535) {
      io.stderr.write(`error: invalid --port "${portRaw}"\n`);
      return 1;
    }
    port = parsed;
  }
  const demo = await startDemoServer({ port });
  const noOpen = flags["no-open"]?.at(-1) !== undefined && flags["no-open"]?.at(-1) !== "false";
  if (!noOpen) {
    const openUrl = io.openUrl ?? ((url: string) => defaultOpenUrl(url, io.platform ?? process.platform));
    try {
      await openUrl(demo.openUrl);
    } catch {
      // Browser open failure is non-fatal.
    }
  }
  io.stdout.write(
    [
      `Herald demo ready (offline mock ACP, ephemeral temp DB):`,
      `  URL: ${demo.openUrl}`,
      `  Press Ctrl+C to stop.`,
      "",
    ].join("\n"),
  );
  await new Promise<void>((resolve) => {
    const stop = () => {
      process.off("SIGINT", stop);
      process.off("SIGTERM", stop);
      resolve();
    };
    process.on("SIGINT", stop);
    process.on("SIGTERM", stop);
  });
  await demo.close();
  return 0;
}

async function cmdQuickstart(io: CliIO, flags: Record<string, string[]>, home: string): Promise<number> {
  ensureUserDirs(home);
  const rawTarget = flags["project-path"]?.[0]?.trim() || io.cwd || process.cwd();
  const resolvedTarget = path.resolve(rawTarget);
  if (!existsSync(resolvedTarget) || !statSync(resolvedTarget).isDirectory()) {
    io.stderr.write(`error: project directory does not exist: ${resolvedTarget}\n`);
    return 1;
  }
  let repoDir = resolvedTarget;
  try {
    const proc = Bun.spawnSync(["git", "rev-parse", "--show-toplevel"], {
      cwd: resolvedTarget,
      stdout: "pipe",
      stderr: "ignore",
    });
    const top = proc.stdout.toString().trim();
    if (proc.exitCode === 0 && top.length > 0 && existsSync(top)) {
      repoDir = top;
    }
  } catch {
    // Non-git directory is allowed cleanly.
  }
  const baseSlug = path
    .basename(repoDir)
    .toLowerCase()
    .replace(/[^a-z0-9._-]+/g, "-")
    .replace(/^[^a-z0-9]+|[^a-z0-9]+$/g, "");
  const slug = baseSlug && baseSlug !== "general" ? baseSlug : "my-project";
  const report = await inspectProjectRepo(repoDir);
  const configPath = path.join(home, "config.json");
  const force = flags.force !== undefined;
  if (!existsSync(configPath) || force) {
    const starter = appConfigSchema.parse({
      profile: "default",
      execution: { mode: "gated" },
      projects: [
        {
          slug,
          name: slug,
          paths: [repoDir],
          defaultBranch: report.defaultBranch,
          worktreeSetup: report.suggestedWorktreeSetup,
        },
      ],
    });
    writeFileSync(configPath, `${JSON.stringify(starter, null, 2)}\n`, { mode: 0o600 });
  } else {
    mutateConfig(home, (root) => {
      const projects = Array.isArray(root.projects)
        ? [...(root.projects as Array<Record<string, unknown>>)]
        : [];
      const existing = projects.find((p) => p?.slug === slug);
      if (!existing) {
        projects.push({
          slug,
          name: slug,
          paths: [repoDir],
          defaultBranch: report.defaultBranch,
          worktreeSetup: report.suggestedWorktreeSetup,
        });
        root.projects = projects;
      } else if (!existing.worktreeSetup) {
        existing.worktreeSetup = report.suggestedWorktreeSetup;
        root.projects = projects;
      }
    });
  }
  let addedFacts = 0;
  if (report.suggestedFacts.length > 0) {
    const memPath = projectMemoryPath(home, slug);
    const existing = existsSync(memPath) ? readFileSync(memPath, "utf8") : "";
    const toAdd = report.suggestedFacts.filter((f) => !existing.includes(f));
    if (toAdd.length > 0) {
      mkdirSync(path.dirname(memPath), { recursive: true });
      const prefix = existing.length > 0 && !existing.endsWith("\n") ? "\n" : "";
      writeMemoryFileAtomic(memPath, `${existing}${prefix}${toAdd.map((f) => `- ${f}`).join("\n")}\n`);
      addedFacts = toAdd.length;
    }
  }
  io.stdout.write(
    [
      `Quickstart complete:`,
      `  home:           ${home}`,
      `  project:        ${slug} (${repoDir})`,
      `  defaultBranch:  ${report.defaultBranch}`,
      `  packageManager: ${report.packageManager}`,
      `  symlinkFiles:   ${report.suggestedWorktreeSetup.symlinkFiles.join(", ") || "(none)"}`,
      `  setupCommand:   ${report.suggestedWorktreeSetup.setupCommand || "(none)"}`,
      `  facts added:    ${addedFacts}`,
      "",
    ].join("\n"),
  );
  const noService = flags["no-service"] !== undefined;
  if (!noService) {
    try {
      await cmdService(io, flags, ["service", "install"], home);
    } catch {
      io.stdout.write("note: could not install background service automatically; run `herald daemon`.\n");
    }
  }
  const noOpen = flags["no-open"] !== undefined;
  if (!noService && !noOpen) {
    try {
      await cmdUi(io, flags, home);
    } catch {
      // Non-fatal if daemon hasn't finished booting.
    }
  }
  return 0;
}

async function cmdUninstall(io: CliIO, flags: Record<string, string[]>, home: string): Promise<number> {
  const purge = flags.purge !== undefined;
  const yes = flags.yes !== undefined;
  if (purge && !yes) {
    io.stderr.write(`error: pass --yes with --purge to delete ${home}\n`);
    return 1;
  }
  try {
    await cmdService(io, flags, ["service", "uninstall"], home);
  } catch {
    // Service may not be installed; continue cleanly.
  }
  if (purge && yes) {
    rmSync(home, { recursive: true, force: true });
    io.stdout.write(`Uninstalled service and deleted ${home}\n`);
  } else {
    io.stdout.write(`Background service removed.\nTo also delete your local data, run: rm -rf "${home}"\n`);
  }
  return 0;
}

// ---------------------------------------------------------------------------
// project commands
// ---------------------------------------------------------------------------

async function cmdProject(
  io: CliIO,
  flags: Record<string, string[]>,
  positionals: string[],
  home: string,
): Promise<number> {
  const sub = positionals[1];
  if (sub === "list") {
    const { config } = loadConfig(home);
    const groupFilter = flags.group?.[0]?.trim();
    const filtered =
      groupFilter !== undefined && groupFilter.length > 0
        ? config.projects.filter((project) => project.group === groupFilter)
        : config.projects;
    const wantJson = flags.json !== undefined || io.isTTY !== true;
    if (wantJson) {
      printJson(io.stdout, filtered);
      return 0;
    }
    if (filtered.length === 0) {
      io.stdout.write(
        groupFilter
          ? `No projects configured in group "${groupFilter}".\n`
          : "No projects configured.\n",
      );
      return 0;
    }
    const rows = filtered.map((project) => [
      project.slug,
      project.group ?? "-",
      project.defaultBranch,
      project.paths.join(", "),
    ]);
    io.stdout.write(`${formatPlainTable(["SLUG", "GROUP", "BRANCH", "PATH"], rows)}\n`);
    return 0;
  }
  if (sub === "add") {
    return await projectAdd(io, flags, home, positionals[2]);
  }
  if (sub === "onboard") {
    const slug = positionals[2]?.trim();
    if (!slug) {
      io.stderr.write("error: missing project slug (usage: project onboard <slug> [--write] [--force] [--json])\n");
      return 1;
    }
    const { config } = loadConfig(home);
    const project = config.projects.find((p) => p.slug === slug);
    if (!project || !project.paths[0]) {
      io.stderr.write(`error: unknown project "${slug}"\n`);
      return 1;
    }
    const report = await inspectProjectRepo(project.paths[0]);
    const write = flags.write !== undefined;
    const force = flags.force !== undefined;
    let addedFacts = 0;
    let reloaded = false;
    if (write) {
      mutateConfig(home, (root) => {
        const projects = Array.isArray(root.projects)
          ? (root.projects as Array<Record<string, unknown>>)
          : [];
        const idx = projects.findIndex((p) => p?.slug === slug);
        if (idx === -1) throw new ConfigError(`unknown project "${slug}"`);
        const next = { ...projects[idx]! };
        if (force || !next.worktreeSetup) {
          next.worktreeSetup = report.suggestedWorktreeSetup;
        }
        projects[idx] = next;
        root.projects = projects;
      });
      if (report.suggestedFacts.length > 0) {
        const memPath = projectMemoryPath(home, slug);
        const existing = existsSync(memPath) ? readFileSync(memPath, "utf8") : "";
        const toAdd = report.suggestedFacts.filter((fact) => !existing.includes(fact));
        if (toAdd.length > 0) {
          const prefix = existing.length > 0 && !existing.endsWith("\n") ? "\n" : "";
          writeMemoryFileAtomic(memPath, `${existing}${prefix}${toAdd.map((f) => `- ${f}`).join("\n")}\n`);
          addedFacts = toAdd.length;
        }
      }
      try {
        const token = readDaemonToken(home);
        if (token) {
          const res = await (io.fetch ?? fetch)(`http://127.0.0.1:${config.wsPort}/api/reload`, {
            method: "POST",
            headers: { authorization: `Bearer ${token}` },
          });
          reloaded = res.ok;
        }
      } catch {
        reloaded = false;
      }
    }
    if (flags.json !== undefined) {
      printJson(io.stdout, { ok: true, slug, write, addedFacts, reloaded, report });
    } else {
      io.stdout.write(
        [
          `Project: ${slug} (${report.repoPath})`,
          `  packageManager: ${report.packageManager}`,
          `  defaultBranch:  ${report.defaultBranch}`,
          `  symlinkFiles:   ${report.suggestedWorktreeSetup.symlinkFiles.join(", ") || "(none)"}`,
          `  setupCommand:   ${report.suggestedWorktreeSetup.setupCommand || "(none)"}`,
          `  facts (${report.suggestedFacts.length}):`,
          ...report.suggestedFacts.map((f) => `    - ${f}`),
          write ? `Applied: worktreeSetup updated, ${addedFacts} fact(s) appended${reloaded ? ", daemon reloaded" : ""}.` : "Dry run (pass --write to apply).",
          "",
        ].join("\n"),
      );
    }
    return 0;
  }
  io.stderr.write(`error: unknown project subcommand "${sub ?? ""}" (expected add|list|onboard)\n`);
  return 1;
}

async function cmdWave(
  io: CliIO,
  flags: Record<string, string[]>,
  positionals: string[],
  home: string,
): Promise<number> {
  const sub = positionals[1];
  const { config } = loadConfig(home);
  const db = openDatabase(path.join(home, "hub.db"));
  try {
    switch (sub) {
      case "list": {
        printJson(io.stdout, listWaves(db));
        return 0;
      }
      case "show": {
        const id = positionals[2]?.trim();
        if (!id) {
          io.stderr.write("error: missing wave id (usage: wave show <id>)\n");
          return 1;
        }
        printJson(io.stdout, getWaveSummary(db, id));
        return 0;
      }
      case "report": {
        const id = positionals[2]?.trim();
        if (!id) {
          io.stderr.write("error: missing wave id (usage: wave report <id> [--json])\n");
          return 1;
        }
        const wave = getWaveSummary(db, id);
        if (wave.total === 0) {
          io.stderr.write(`error: unknown wave "${id}"\n`);
          return 1;
        }
        const metrics: Record<string, TaskMetrics> = {};
        for (const t of wave.tasks) {
          metrics[t.id] = computeTaskMetrics(t, listTaskEvents(db, t.id));
        }
        if (flags.json !== undefined) {
          printJson(io.stdout, { wave, tasks: wave.tasks, metrics });
          return 0;
        }
        io.stdout.write(formatWaveMarkdownReport(wave, wave.tasks, metrics));
        return 0;
      }
      case "cancel": {
        const id = positionals[2]?.trim();
        if (!id) {
          io.stderr.write("error: missing wave id (usage: wave cancel <id>)\n");
          return 1;
        }
        const cancelled = await withSqliteRetry(() => cancelWave(db, id, "cli"));
        printJson(io.stdout, { wave: getWaveSummary(db, id), cancelledCount: cancelled.length });
        return 0;
      }
      case "create": {
        const id = flags.id?.[0]?.trim();
        const file = flags.file?.[0]?.trim();
        if (!id || !file) {
          io.stderr.write("error: usage: herald wave create --id <id> --file <path|->\n");
          return 1;
        }
        let rawJson = "";
        if (file === "-") {
          rawJson = await new Promise<string>((resolve, reject) => {
            let buf = "";
            io.stdin.on("data", (chunk: Buffer | string) => {
              buf += String(chunk);
            });
            io.stdin.on("end", () => resolve(buf));
            io.stdin.on("error", reject);
            if (typeof io.stdin.resume === "function") io.stdin.resume();
          });
        } else {
          rawJson = readFileSync(file, "utf8");
        }
        let parsed: unknown;
        try {
          parsed = JSON.parse(rawJson);
        } catch (err) {
          io.stderr.write(`error: invalid JSON: ${errorMessage(err)}\n`);
          return 1;
        }
        const items = Array.isArray(parsed)
          ? parsed
          : parsed !== null && typeof parsed === "object" && Array.isArray((parsed as { tasks?: unknown }).tasks)
            ? (parsed as { tasks: unknown[] }).tasks
            : null;
        if (items === null) {
          io.stderr.write("error: wave file must be a JSON array or { \"tasks\": [...] }\n");
          return 1;
        }
        const specs: WaveTaskSpec[] = items.map((entry) => {
          const rec = (entry ?? {}) as Record<string, unknown>;
          const slug = typeof rec.projectSlug === "string" ? rec.projectSlug.trim() : "";
          const workflow: TaskWorkflow =
            slug === GENERAL_PROJECT_SLUG
              ? "single-pass"
              : rec.workflow === "single-pass" || rec.workflow === "gated"
                ? rec.workflow
                : config.execution.mode;
          let branchName: string | undefined;
          if (rec.branchName !== undefined && rec.branchName !== null) {
            if (typeof rec.branchName !== "string") {
              throw new Error(`Task "${typeof rec.key === "string" ? rec.key : ""}" has invalid branchName (expected string)`);
            }
            branchName = rec.branchName;
          }
          return {
            key: typeof rec.key === "string" ? rec.key : "",
            title: typeof rec.title === "string" ? rec.title : "",
            body: typeof rec.body === "string" ? rec.body : "",
            projectSlug: slug,
            workflow,
            complexity: rec.complexity === "complex" ? "complex" : "normal",
            ...(branchName !== undefined ? { branchName } : {}),
            priority: typeof rec.priority === "number" && Number.isInteger(rec.priority) ? rec.priority : 0,
            dependsOn: Array.isArray(rec.dependsOn)
              ? rec.dependsOn.filter((d): d is string => typeof d === "string")
              : [],
          };
        });
        const tasks = await withSqliteRetry(() => createWaveTasks(db, id, specs));
        printJson(io.stdout, { wave: getWaveSummary(db, id), tasks });
        return 0;
      }
      default: {
        io.stderr.write(`error: unknown wave subcommand "${sub ?? ""}" (expected create|list|show|report|cancel)\n`);
        return 1;
      }
    }
  } catch (err) {
    io.stderr.write(`error: ${errorMessage(err)}\n`);
    return 1;
  } finally {
    db.close();
  }
}

// ---------------------------------------------------------------------------
// worktree commands (v0.9.0)
// ---------------------------------------------------------------------------

function formatApproxBytes(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  if (bytes < 1024 * 1024 * 1024) return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
  return `${(bytes / (1024 * 1024 * 1024)).toFixed(2)} GB`;
}

async function cmdWorktree(
  io: CliIO,
  flags: Record<string, string[]>,
  positionals: string[],
  home: string,
): Promise<number> {
  const sub = positionals[1];
  const { config, secrets } = loadConfig(home);
  const projectSlug = flags.project?.[0]?.trim() || undefined;
  const asJson = flags.json !== undefined;
  const db = openDatabase(path.join(home, "hub.db"));
  try {
    switch (sub) {
      case "list": {
        const entries = await listManagedWorktrees(db, config.projects, {
          projectSlug,
          retentionHours: config.runtime.worktreeRetentionHours,
        });
        if (asJson) {
          printJson(io.stdout, { retentionHours: config.runtime.worktreeRetentionHours, worktrees: entries });
          return 0;
        }
        if (entries.length === 0) {
          io.stdout.write("no managed worktrees found\n");
          return 0;
        }
        for (const e of entries) {
          const flagsList = [
            e.status,
            e.dirty ? "dirty" : "clean",
            e.pushedOrMerged ? "pushed/merged" : "unpushed",
            e.eligible ? "prunable" : e.reason,
          ].join(", ");
          io.stdout.write(
            `${e.taskId ?? "(orphan)"}\t${e.projectSlug}\t${formatApproxBytes(e.approxBytes)}\t[${flagsList}]\t${e.worktreePath}\n`,
          );
        }
        return 0;
      }
      case "prune": {
        if (isHubRole(io.env)) {
          io.stderr.write(`error: worktree prune is reserved for the operator session (HERALD_ROLE=${currentRole(io.env)})\n`);
          return 1;
        }
        const dryRun = flags["dry-run"] !== undefined;
        const all = flags.all !== undefined;
        const force = flags.force !== undefined;
        const deleteBranches = flags["delete-branches"] !== undefined;
        const res = await pruneEligibleWorktrees(db, config.projects, {
          projectSlug,
          retentionHours: config.runtime.worktreeRetentionHours,
          all,
          dryRun,
          force,
          deleteBranches,
          secrets: secretValuesOf(secrets),
        });
        if (asJson) {
          printJson(io.stdout, res);
          return 0;
        }
        const verb = dryRun ? "would prune" : "pruned";
        io.stdout.write(`${verb} ${res.pruned.length} worktree(s), skipped ${res.skipped.length}\n`);
        for (const p of res.pruned) {
          io.stdout.write(`  ${verb}: ${p.taskId ?? "(orphan)"} (${p.projectSlug}, ${formatApproxBytes(p.approxBytes)}) ${p.worktreePath}\n`);
        }
        return 0;
      }
      default: {
        io.stderr.write(`error: unknown worktree subcommand "${sub ?? ""}" (expected list|prune)\n`);
        return 1;
      }
    }
  } catch (err) {
    io.stderr.write(`error: ${errorMessage(err)}\n`);
    return 1;
  } finally {
    db.close();
  }
}

// ---------------------------------------------------------------------------
// cron commands
// ---------------------------------------------------------------------------

const CRON_DELIVER_MODES = ["always", "on-change", "non-empty", "failure"] as const;
const CRON_MUTATING_SUBS = new Set(["add", "remove", "pause", "resume"]);
const CRON_ADD_USAGE =
  'usage: herald cron add --id <id> (--cron "<expr>" [--timezone <tz>] | --interval <N[s|m|h|d]>) ' +
  '(--prompt "<text>" | --monitor-command "<cmd>" [--prompt "<text>"] | --script-command "<cmd>") [--deliver <mode>] [--paused] ' +
  '[--project <slug>]';

/** Raw `cronJobs[]` entries of the on-disk object (unknown keys survive rewrites). */
type RawCronJob = Record<string, unknown>;

function rawCronJobs(root: Record<string, unknown>): RawCronJob[] {
  return Array.isArray(root.cronJobs) ? (root.cronJobs as RawCronJob[]) : [];
}

/**
 * `--since <YYYY-MM-DD>` → unix seconds of that date's local midnight, or null
 * when the text is not a calendar date.
 */
function parseSinceDate(raw: string): number | null {
  const match = /^(\d{4})-(\d{2})-(\d{2})$/.exec(raw);
  if (match === null) return null;
  const year = Number(match[1]);
  const month = Number(match[2]);
  const day = Number(match[3]);
  const date = new Date(year, month - 1, day);
  if (date.getFullYear() !== year || date.getMonth() !== month - 1 || date.getDate() !== day) return null;
  return Math.floor(date.getTime() / 1000);
}

/**
 * `herald search "<query>" [--limit 20] [--tasks|--chat|--facts] [--since <YYYY-MM-DD>] [--json]`
 * — full-text search over tasks and chat history (chat-ops spec §8) through
 * the daemon's database (WAL, so it may be open elsewhere). One line per hit:
 * date, kind, task id + status + title or message role + source, excerpt;
 * `--json` prints `{ query, hits }`. `--facts` (memory-facts II spec §4.3)
 * scans the memory files instead — user.md, memory.md and every configured
 * project's facts file — and needs no database; `--since` does not apply to
 * facts (entries carry no timestamp). Exit 1 on a usage error, an empty query
 * or, without `--facts`, a hub home without a database yet.
 */
function cmdSearch(
  io: CliIO,
  flags: Record<string, string[]>,
  positionals: string[],
  home: string,
): number {
  const usage = 'usage: herald search "<query>" [--limit 20] [--tasks|--chat|--facts] [--since <YYYY-MM-DD>] [--json]';
  const query = positionals.slice(1).join(" ").trim();
  if (query.length === 0) {
    io.stderr.write(`error: missing query (${usage})\n`);
    return 1;
  }
  const tasksOnly = flags.tasks !== undefined;
  const chatOnly = flags.chat !== undefined;
  const factsOnly = flags.facts !== undefined;
  const kinds = [
    ["--tasks", tasksOnly],
    ["--chat", chatOnly],
    ["--facts", factsOnly],
  ]
    .filter(([, on]) => on)
    .map(([name]) => name);
  if (kinds.length > 1) {
    io.stderr.write(`error: ${kinds.slice(0, -1).join(", ")} and ${kinds.at(-1)} are exclusive\n`);
    return 1;
  }
  let limit = 20;
  if (flags.limit !== undefined) {
    const raw = flags.limit[flags.limit.length - 1]!;
    limit = /^\d{1,3}$/.test(raw) ? Number(raw) : Number.NaN;
    if (!Number.isInteger(limit) || limit < 1 || limit > 100) {
      io.stderr.write(`error: --limit must be an integer between 1 and 100 (got "${raw}")\n`);
      return 1;
    }
  }
  let since: number | undefined;
  if (flags.since !== undefined) {
    const raw = flags.since[flags.since.length - 1]!;
    since = parseSinceDate(raw) ?? undefined;
    if (since === undefined) {
      io.stderr.write(`error: --since must be a date YYYY-MM-DD (got "${raw}")\n`);
      return 1;
    }
  }
  const dbPath = path.join(home, "hub.db");
  // A facts-only search reads the memory files, not the database: it also works
  // in a home whose daemon never started (no hub.db yet) and creates nothing.
  if (!factsOnly && !existsSync(dbPath)) {
    io.stderr.write(`error: no hub database at ${dbPath} — nothing to search yet\n`);
    return 1;
  }
  // The project list comes from the config read afresh (a broken config surfaces through runCli's `error:` line).
  const facts = factsOnly ? loadFactDocuments(home, loadConfig(home).config) : undefined;

  let hits: SearchHit[];
  const db = existsSync(dbPath) ? openDatabase(dbPath) : null;
  try {
    hits =
      db === null
        ? searchFacts(facts ?? [], { query, limit })
        : searchHub(db, { query, limit, kinds: tasksOnly ? ["tasks"] : chatOnly ? ["messages"] : factsOnly ? ["facts"] : undefined, since }, { facts });
  } catch (err) {
    io.stderr.write(`error: ${err instanceof SearchError ? err.message : errorMessage(err)}\n`);
    return 1;
  } finally {
    db?.close();
  }

  if (flags.json !== undefined) {
    printJson(io.stdout, { query, hits });
    return 0;
  }
  if (hits.length === 0) {
    io.stdout.write(`No hits for "${query}".\n`);
    return 0;
  }
  io.stdout.write(`${hits.map((hit) => formatSearchHit(hit)).join("\n")}\n`);
  return 0;
}

async function cmdCron(
  io: CliIO,
  flags: Record<string, string[]>,
  positionals: string[],
  home: string,
): Promise<number> {
  const sub = positionals[1];
  if (sub !== "list" && sub !== "run" && !CRON_MUTATING_SUBS.has(sub ?? "")) {
    io.stderr.write(
      `error: unknown cron subcommand "${sub ?? ""}" (expected add|remove|pause|resume|list|run)\n`,
    );
    return 1;
  }
  const { config, secrets } = loadConfig(home);
  const values = secretValuesOf(secrets);

  // Mutating subcommands (chat-ops spec §5.1): atomic config rewrite through
  // mutateConfig, then a best-effort POST /api/cron/reload (exit 0 either way —
  // the config change already happened).
  if (CRON_MUTATING_SUBS.has(sub as string)) {
    let code: number;
    try {
      code = mutateCronJob(io, flags, positionals, sub as string, home, config.cronJobs, config.projects.map((project) => project.slug));
    } catch (err) {
      if (err instanceof ConfigError) {
        io.stderr.write(`error: ${errorMessage(err)}\n`);
        return 1;
      }
      throw err;
    }
    return code === 0 ? await notifyDaemonReload(io, home, config.wsPort, "/api/cron/reload") : code;
  }

  if (sub === "list") {
    const db = openDatabase(path.join(home, "hub.db"));
    try {
      printJson(
        io.stdout,
        config.cronJobs.map((job) => ({
          job,
          state: readCronState(db, job.id),
          kind: jobKind(job),
          paused: job.paused === true,
        })),
      );
    } finally {
      db.close();
    }
    return 0;
  }

  if (sub === "run") {
    const id = positionals[2];
    const job = id !== undefined ? config.cronJobs.find((candidate) => candidate.id === id) : undefined;
    if (id === undefined || job === undefined) {
      const known = config.cronJobs.map((candidate) => candidate.id).join(", ");
      io.stderr.write(
        `error: unknown cron job "${id ?? ""}" (configured jobs: ${known.length > 0 ? known : "(none)"})\n`,
      );
      return 1;
    }

    const db = openDatabase(path.join(home, "hub.db"));
    try {
      const runnerFactory = (): AgentRunner =>
        new AgyAcpRunner({
          command: config.acp.command,
          guardrails: config.guardrails,
          secretValues: values,
          cwd: home,
          model: config.models.hub,
          name: "cron",
        });
      const chat: CronChatSink = {
        postSystemMessage: (text: string) =>
          appendMessage(db, { taskId: null, role: "system", source: "cron", content: text }),
      };
      const scheduler = buildCronSchedulerForConfig({
        homeDir: home,
        config,
        db,
        secrets: values,
        runnerFactory,
        chat,
        cwd: home,
      });
      const result = await scheduler.tickJob(id);
      printJson(io.stdout, result);
      return 0;
    } catch (err) {
      if (err instanceof CronConfigError) {
        io.stderr.write(`error: ${errorMessage(err)}\n`);
        return 1;
      }
      throw err;
    } finally {
      db.close();
    }
  }

  io.stderr.write("error: unreachable cron subcommand\n");
  return 1;
}

/** First value of a flag, or undefined; `trim` for ids/enum-like flags only. */
function flagValue(flags: Record<string, string[]>, name: string, trim = false): string | undefined {
  const value = flags[name]?.[0];
  return value === undefined ? undefined : trim ? value.trim() : value;
}

/**
 * `cron add|remove|pause|resume`: validates the input with the shared rules
 * (`buildCronJob`), rewrites `config.json` atomically via `mutateConfig` (an
 * invalid result throws `ConfigError` and leaves the file untouched) and prints
 * the outcome as JSON on stdout. Returns 1 with `error: …` on stderr when the
 * input is rejected; the daemon reload is the caller's job.
 */
function mutateCronJob(
  io: CliIO,
  flags: Record<string, string[]>,
  positionals: string[],
  sub: string,
  home: string,
  existing: AppConfig["cronJobs"],
  /** Configured `projects[].slug` values: `--project` must name one of them (memory-facts II spec §4.2). */
  projectSlugs: readonly string[],
): number {
  const ids = existing.map((job) => job.id);

  if (sub === "add") {
    const id = flagValue(flags, "id", true);
    if (id === undefined || id.length === 0) {
      io.stderr.write(`error: missing --id (${CRON_ADD_USAGE})\n`);
      return 1;
    }
    const deliver = flagValue(flags, "deliver", true);
    if (deliver !== undefined && !(CRON_DELIVER_MODES as readonly string[]).includes(deliver)) {
      io.stderr.write(
        `error: invalid --deliver "${deliver}" (expected ${CRON_DELIVER_MODES.join("|")})\n`,
      );
      return 1;
    }
    const interval = flagValue(flags, "interval", true);
    const built = buildCronJob(
      {
        id,
        cron: flagValue(flags, "cron", true),
        timezone: flagValue(flags, "timezone", true),
        interval,
        project: flagValue(flags, "project", true),
        prompt: flagValue(flags, "prompt"),
        monitorCommand: flagValue(flags, "monitor-command"),
        scriptCommand: flagValue(flags, "script-command"),
        deliver: deliver as (typeof CRON_DELIVER_MODES)[number] | undefined,
        paused: flags.paused !== undefined,
      },
      ids,
      undefined,
      projectSlugs,
    );
    if (!built.ok) {
      io.stderr.write(`error: invalid cron job\n${built.problems.map((problem) => `- ${problem}`).join("\n")}\n`);
      return 1;
    }
    mutateConfig(home, (root) => {
      const jobs = rawCronJobs(root);
      // Uniqueness is re-checked against the list being written so a
      // concurrent writer cannot sneak the same id in between the
      // validation above and the rename (last writer wins, never duplicates).
      if (jobs.some((entry) => entry.id === id)) {
        throw new ConfigError(`job "${id}": id already exists`);
      }
      root.cronJobs = [...jobs, built.job];
    });
    printJson(io.stdout, built.job);
    return 0;
  }

  const id = positionals[2];
  const job = id !== undefined ? existing.find((candidate) => candidate.id === id) : undefined;
  if (id === undefined || job === undefined) {
    io.stderr.write(
      `error: unknown cron job "${id ?? ""}" (configured jobs: ${ids.length > 0 ? ids.join(", ") : "(none)"})\n`,
    );
    return 1;
  }
  if (sub === "remove") {
    mutateConfig(home, (root) => {
      root.cronJobs = rawCronJobs(root).filter((entry) => entry.id !== id);
    });
    printJson(io.stdout, { removed: id });
    return 0;
  }
  const paused = sub === "pause";
  mutateConfig(home, (root) => {
    for (const entry of rawCronJobs(root)) {
      if (entry.id === id) entry.paused = paused;
    }
  });
  printJson(io.stdout, { id, paused });
  return 0;
}

/**
 * The daemon token for the best-effort reload, or null (with the "not running"
 * note printed) when there is none or `.env` cannot be read — the config change
 * already happened, so even a broken secrets file must not fail the command.
 */
function readDaemonTokenOrNote(io: CliIO, home: string): string | null {
  let token: string | undefined;
  try {
    token = loadSecrets(home).DAEMON_TOKEN;
  } catch {
    token = undefined;
  }
  if (token === undefined || token.length === 0) {
    io.stderr.write("note: daemon not running — the change applies on its next start\n");
    return null;
  }
  return token;
}

/**
 * Best-effort `POST /api/cron/reload` or `POST /api/reload` after a config
 * rewrite. The change is already on disk, so every failure is a note on stderr
 * and the exit code stays 0: daemon down → "applies on its next start".
 */
async function notifyDaemonReload(
  io: CliIO,
  home: string,
  wsPort: number,
  endpoint: "/api/cron/reload" | "/api/reload",
): Promise<number> {
  const token = readDaemonTokenOrNote(io, home);
  if (token === null) return 0;
  const url = `http://127.0.0.1:${wsPort}${endpoint}`;
  let response: Response;
  try {
    response = await (io.fetch ?? fetch)(url, {
      method: "POST",
      headers: { authorization: `Bearer ${token}` },
      signal: AbortSignal.timeout(10_000),
    });
  } catch {
    io.stderr.write("note: daemon not running — the change applies on its next start\n");
    return 0;
  }
  let payload: {
    count?: unknown;
    mcpCount?: unknown;
    projectCount?: unknown;
    cron?: { count?: unknown };
    error?: unknown;
  } | null = null;
  try {
    payload = (await response.json()) as {
      count?: unknown;
      mcpCount?: unknown;
      projectCount?: unknown;
      cron?: { count?: unknown };
      error?: unknown;
    };
  } catch {
    payload = null;
  }
  if (!response.ok) {
    const detail = payload !== null && typeof payload.error === "string" ? `: ${payload.error}` : "";
    io.stderr.write(
      `note: daemon did not reload (HTTP ${response.status}${detail}) — the change applies on its next start\n`,
    );
    return 0;
  }
  if (endpoint === "/api/reload") {
    const parts: string[] = [];
    if (typeof payload?.projectCount === "number") parts.push(`${payload.projectCount} project(s)`);
    if (typeof payload?.mcpCount === "number") parts.push(`${payload.mcpCount} mcp`);
    if (typeof payload?.cron?.count === "number") parts.push(`${payload.cron.count} job(s)`);
    io.stderr.write(`daemon reloaded (${parts.length > 0 ? parts.join(", ") : "ok"})\n`);
    return 0;
  }
  const count = payload?.count;
  io.stderr.write(`daemon reloaded (${typeof count === "number" ? `${count} job(s)` : "ok"})\n`);
  return 0;
}

/**
 * `herald reload`: calls `POST /api/reload` on the running daemon using
 * `daemon.token`, prints the JSON response, and exits 1 if the daemon is
 * unreachable or rejects the reload.
 */
async function cmdReload(io: CliIO, home: string): Promise<number> {
  const { config, secrets } = loadConfig(home);
  const redactionValues = secretValuesOf(secrets);
  const token = secrets.DAEMON_TOKEN ?? "";
  if (token.length === 0) {
    io.stderr.write(
      `error: daemon token not found at ${path.join(home, "daemon.token")}; run "herald init" first\n`,
    );
    return 1;
  }
  const url = `http://127.0.0.1:${config.wsPort}/api/reload`;
  let response: Response;
  try {
    response = await (io.fetch ?? fetch)(url, {
      method: "POST",
      headers: { authorization: `Bearer ${token}` },
      signal: AbortSignal.timeout(10_000),
    });
  } catch (err) {
    io.stderr.write(
      `error: daemon not reachable at ${url} (${redactSecrets(errorMessage(err), redactionValues)})\n`,
    );
    return 1;
  }
  let payload: unknown = null;
  try {
    payload = await response.json();
  } catch {
    payload = { ok: false, error: `HTTP ${response.status}` };
  }
  const redacted = JSON.parse(redactSecrets(JSON.stringify(payload), redactionValues)) as unknown;
  printJson(io.stdout, redacted);
  if (!response.ok) {
    return 1;
  }
  if (
    redacted !== null &&
    typeof redacted === "object" &&
    (redacted as { ok?: unknown }).ok === false
  ) {
    return 1;
  }
  return 0;
}

// ---------------------------------------------------------------------------
// mcp commands
// ---------------------------------------------------------------------------

const MCP_SUBCOMMANDS = ["serve", "list", "add", "remove", "enable", "disable"] as const;
const MCP_MUTATING_SUBS: ReadonlySet<string> = new Set(["add", "remove", "enable", "disable"]);
const MCP_TRANSPORTS = ["stdio", "http", "sse"] as const;
const MCP_SECRET_LIKE_KEY_RE = /TOKEN|SECRET|KEY|PASSWORD|AUTH/i;
const MCP_ENV_PLACEHOLDER_RE = /\$\{[A-Za-z_][A-Za-z0-9_]*\}/;

function parseMcpEnvEntry(raw: string): { key: string; value: string } | null {
  const eq = raw.indexOf("=");
  if (eq <= 0) return null;
  const key = raw.slice(0, eq).trim();
  if (key.length === 0 || /\s/.test(key)) return null;
  return { key, value: raw.slice(eq + 1) };
}

function parseMcpHeaderEntry(raw: string): { name: string; value: string } | null {
  const colon = raw.indexOf(":");
  const eq = raw.indexOf("=");
  const candidates = [colon, eq].filter((idx) => idx >= 0);
  if (candidates.length === 0) return null;
  const sep = Math.min(...candidates);
  if (sep <= 0) return null;
  const name = raw.slice(0, sep).trim();
  if (name.length === 0 || /\s/.test(name)) return null;
  return { name, value: raw.slice(sep + 1).trim() };
}

function resolveMcpProject(
  config: AppConfig,
  flags: Record<string, string[]>,
  io: CliIO,
): ProjectConfig | undefined | null {
  if (flags.project === undefined) return undefined;
  const slug = flags.project[0]?.trim() ?? "";
  const project = config.projects.find((candidate) => candidate.slug === slug);
  if (slug.length === 0 || project === undefined) {
    const known = config.projects.map((candidate) => candidate.slug).join(", ");
    io.stderr.write(
      `error: unknown project "${slug}" (known projects: ${known.length > 0 ? known : "(none configured)"})\n`,
    );
    return null;
  }
  return project;
}

function rawProjectsList(root: Record<string, unknown>): Record<string, unknown>[] {
  return Array.isArray(root.projects) ? (root.projects as Record<string, unknown>[]) : [];
}

function rawMcpContainer(root: Record<string, unknown>, projectSlug: string | undefined): Record<string, unknown> {
  if (projectSlug === undefined) return root;
  const project = rawProjectsList(root).find((entry) => entry.slug === projectSlug);
  if (project === undefined) {
    throw new ConfigError(`unknown project "${projectSlug}"`);
  }
  return project;
}

function getRawMcpServers(container: Record<string, unknown>): Record<string, unknown>[] {
  if (container.mcpServers === undefined) return [];
  if (!Array.isArray(container.mcpServers)) {
    throw new ConfigError("mcpServers must be an array");
  }
  return container.mcpServers as Record<string, unknown>[];
}

function collectLiteralSecretWarnings(entries: Record<string, string>): string[] {
  const warnings: string[] = [];
  for (const [key, value] of Object.entries(entries)) {
    if (MCP_SECRET_LIKE_KEY_RE.test(key) && value.trim().length > 0 && !MCP_ENV_PLACEHOLDER_RE.test(value)) {
      warnings.push(
        `warning: "${key}" looks secret-like but uses a literal value; prefer \${ENV_VAR} stored in .env`,
      );
    }
  }
  return warnings;
}

function formatMcpListLine(
  entry: {
    name: string;
    type: McpServerConfig["type"];
    enabled: boolean;
    roles: McpRole[];
    source: "profile" | "project";
    command?: string;
    url?: string;
    vars: Array<{ name: string; status: "set" | "missing" | "blocked" }>;
  },
  showSource: boolean,
): string {
  const target = entry.type === "stdio" ? (entry.command ?? "") : (entry.url ?? "");
  const varsText = entry.vars.length > 0 ? entry.vars.map((v) => `${v.name}=${v.status}`).join(", ") : "-";
  const scopeTag = showSource ? `\t[${entry.source}]` : "";
  return `${entry.name}\t${entry.type}\t${entry.enabled ? "enabled" : "disabled"}\troles=${entry.roles.join(",")}${scopeTag}\t${target}\t${varsText}`;
}

async function cmdMcp(
  io: CliIO,
  flags: Record<string, string[]>,
  positionals: string[],
  home: string,
): Promise<number> {
  const sub = positionals[1];
  if (sub === undefined || !(MCP_SUBCOMMANDS as readonly string[]).includes(sub)) {
    io.stderr.write(
      `error: unknown mcp subcommand "${sub ?? ""}" (expected ${MCP_SUBCOMMANDS.join("|")})\n`,
    );
    return 1;
  }
  if (sub === "serve") {
    await runHeraldMcpServer({
      homeDir: home,
      input: io.stdin,
      output: io.stdout,
      fetchImpl: io.fetch,
      onError: (msg) => io.stderr.write(`${msg}\n`),
    });
    return 0;
  }
  if (MCP_MUTATING_SUBS.has(sub) && isHubRole(io.env)) {
    io.stderr.write(`error: mcp mutations are reserved for the hub session (HERALD_ROLE=${currentRole(io.env)})\n`);
    return 1;
  }

  const { config, secrets } = loadConfig(home);
  const project = resolveMcpProject(config, flags, io);
  if (project === null) return 1;

  if (sub === "list") {
    const redactionValues = secretValuesOf(secrets);
    const projectNames = new Set((project?.mcpServers ?? []).map((server) => server.name));
    const effective = project ? mergeMcpServers(config.mcpServers, project.mcpServers) : config.mcpServers;
    const entries = effective.map((server) => {
      const source: "profile" | "project" = projectNames.has(server.name) ? "project" : "profile";
      const vars = formatMcpVarStatus(server, secrets);
      if (server.type === "stdio") {
        return {
          name: server.name,
          type: server.type,
          enabled: server.enabled,
          roles: server.roles,
          source,
          command: redactSecrets(server.command, redactionValues),
          args: server.args.map((arg) => redactSecrets(arg, redactionValues)),
          envKeys: Object.keys(server.env),
          vars,
        };
      }
      return {
        name: server.name,
        type: server.type,
        enabled: server.enabled,
        roles: server.roles,
        source,
        url: redactSecrets(server.url, redactionValues),
        headerNames: Object.keys(server.headers),
        vars,
      };
    });
    if (flags.json !== undefined) {
      printJson(io.stdout, { project: project?.slug ?? null, servers: entries });
      return 0;
    }
    if (entries.length === 0) {
      io.stdout.write("No MCP servers configured.\n");
      return 0;
    }
    for (const entry of entries) {
      io.stdout.write(`${formatMcpListLine(entry, project !== undefined)}\n`);
    }
    return 0;
  }

  const name = positionals[2]?.trim() ?? "";
  if (name.length === 0) {
    io.stderr.write(`error: missing MCP server name (usage: herald mcp ${sub} <name>)\n`);
    return 1;
  }
  if (positionals[3] !== undefined) {
    io.stderr.write(`error: unexpected argument "${positionals[3]}"\n`);
    return 1;
  }

  const projectSlug = project?.slug;
  const scopeSuffix = projectSlug !== undefined ? ` in project "${projectSlug}"` : "";

  if (sub === "add") {
    const transport = flagValue(flags, "transport", true);
    if (transport === undefined || !(MCP_TRANSPORTS as readonly string[]).includes(transport)) {
      io.stderr.write(
        `error: invalid or missing --transport "${transport ?? ""}" (expected ${MCP_TRANSPORTS.join("|")})\n`,
      );
      return 1;
    }

    const rawRoles = collectList(flags, "role");
    if (flags.role !== undefined && rawRoles.length === 0) {
      io.stderr.write(`error: invalid --role (expected ${MCP_ROLES.join("|")})\n`);
      return 1;
    }
    const roles: McpRole[] = rawRoles.length === 0 ? ["hub", "worker"] : ([...new Set(rawRoles)] as McpRole[]);
    for (const role of roles) {
      if (!(MCP_ROLES as readonly string[]).includes(role)) {
        io.stderr.write(`error: invalid --role "${role}" (expected ${MCP_ROLES.join("|")})\n`);
        return 1;
      }
    }

    const disabledFlag = flags.disabled?.at(-1);
    const enabled = !(disabledFlag !== undefined && disabledFlag !== "false");
    const warnings: string[] = [];
    let candidate: Record<string, unknown>;

    if (transport === "stdio") {
      if (flags.url !== undefined || flags.header !== undefined) {
        io.stderr.write("error: --url and --header are only valid with --transport http|sse\n");
        return 1;
      }
      const command = flagValue(flags, "command");
      if (command === undefined || command.trim().length === 0) {
        io.stderr.write("error: --command <cmd> is required with --transport stdio\n");
        return 1;
      }
      const env: Record<string, string> = {};
      for (const raw of flags.env ?? []) {
        const parsedEnv = parseMcpEnvEntry(raw);
        if (parsedEnv === null) {
          io.stderr.write("error: invalid --env value (expected KEY=VALUE)\n");
          return 1;
        }
        env[parsedEnv.key] = parsedEnv.value;
      }
      if (!path.isAbsolute(command)) {
        warnings.push(`warning: stdio command "${command}" is not an absolute path; ACP prefers absolute paths`);
      }
      warnings.push(...collectLiteralSecretWarnings(env));
      candidate = { name, type: "stdio", command, args: flags.arg ?? [], env, roles, enabled };
    } else {
      if (flags.command !== undefined || flags.arg !== undefined || flags.env !== undefined) {
        io.stderr.write("error: --command, --arg, and --env are only valid with --transport stdio\n");
        return 1;
      }
      const url = flagValue(flags, "url", true);
      if (url === undefined || url.length === 0) {
        io.stderr.write(`error: --url <url> is required with --transport ${transport}\n`);
        return 1;
      }
      const headers: Record<string, string> = {};
      for (const raw of flags.header ?? []) {
        const parsedHeader = parseMcpHeaderEntry(raw);
        if (parsedHeader === null) {
          io.stderr.write('error: invalid --header value (expected "Name: Value" or "Name=Value")\n');
          return 1;
        }
        headers[parsedHeader.name] = parsedHeader.value;
      }
      if (transport === "sse") {
        warnings.push('warning: transport "sse" is deprecated and not advertised by agy acp; prefer --transport http');
      }
      warnings.push(...collectLiteralSecretWarnings(headers));
      candidate = { name, type: transport, url, headers, roles, enabled };
    }

    const parsedServer = mcpServerConfigSchema.safeParse(candidate);
    if (!parsedServer.success) {
      const detail = parsedServer.error.issues
        .map((issue) => `${issue.path.join(".") || "(server)"}: ${issue.message}`)
        .join("; ");
      io.stderr.write(`error: invalid MCP server config: ${detail}\n`);
      return 1;
    }
    const server = parsedServer.data;

    const blockedVars = new Set(
      formatMcpVarStatus(server, {})
        .filter((entry) => entry.status === "blocked")
        .map((entry) => entry.name),
    );
    if (server.type === "stdio") {
      for (const blockedKey of HUB_SECRET_ENV_KEYS) {
        if (server.command.includes(`\${${blockedKey}}`)) blockedVars.add(blockedKey);
      }
    }
    if (blockedVars.size > 0) {
      io.stderr.write(
        `error: blocked hub secret placeholder(s): ${[...blockedVars].map((key) => `\${${key}}`).join(", ")} (forbidden: ${HUB_SECRET_ENV_KEYS.join(", ")})\n`,
      );
      return 1;
    }

    mutateConfig(home, (root) => {
      const container = rawMcpContainer(root, projectSlug);
      const list = getRawMcpServers(container);
      if (list.some((entry) => entry.name === server.name)) {
        throw new ConfigError(`MCP server "${server.name}" already exists${scopeSuffix}`);
      }
      container.mcpServers = [...list, server];
    });

    for (const warning of warnings) {
      io.stderr.write(`${warning}\n`);
    }
    io.stdout.write(
      `added mcp server "${server.name}" (${server.type}, ${server.enabled ? "enabled" : "disabled"}, roles=${server.roles.join(",")}${projectSlug !== undefined ? `, project=${projectSlug}` : ""})\n`,
    );
    return await notifyDaemonReload(io, home, config.wsPort, "/api/reload");
  }

  if (sub === "remove") {
    mutateConfig(home, (root) => {
      const container = rawMcpContainer(root, projectSlug);
      const list = getRawMcpServers(container);
      if (!list.some((entry) => entry.name === name)) {
        throw new ConfigError(`MCP server "${name}" not found${scopeSuffix}`);
      }
      container.mcpServers = list.filter((entry) => entry.name !== name);
    });
    io.stdout.write(`removed mcp server "${name}"${projectSlug !== undefined ? ` (project=${projectSlug})` : ""}\n`);
    return await notifyDaemonReload(io, home, config.wsPort, "/api/reload");
  }

  const nextEnabled = sub === "enable";
  mutateConfig(home, (root) => {
    const container = rawMcpContainer(root, projectSlug);
    const list = getRawMcpServers(container);
    const target = list.find((entry) => entry.name === name);
    if (target !== undefined) {
      target.enabled = nextEnabled;
      container.mcpServers = list;
      return;
    }
    if (projectSlug !== undefined) {
      const profileEntry = getRawMcpServers(root).find((entry) => entry.name === name);
      if (profileEntry !== undefined) {
        const override = structuredClone(profileEntry);
        override.enabled = nextEnabled;
        container.mcpServers = [...list, override];
        return;
      }
    }
    throw new ConfigError(`MCP server "${name}" not found${scopeSuffix}`);
  });
  io.stdout.write(
    `${nextEnabled ? "enabled" : "disabled"} mcp server "${name}"${projectSlug !== undefined ? ` (project=${projectSlug})` : ""}\n`,
  );
  return await notifyDaemonReload(io, home, config.wsPort, "/api/reload");
}

// ---------------------------------------------------------------------------
// permissions
// ---------------------------------------------------------------------------

const PERMISSIONS_SUBCOMMANDS = [
  "list",
  "audit",
  "set-mode",
  "set-sandbox",
  "allow-path",
  "remove-path",
  "allow-cmd",
  "remove-cmd",
  "mcp",
] as const;

const PERMISSIONS_MUTATING_SUBS = new Set<string>([
  "set-mode",
  "set-sandbox",
  "allow-path",
  "remove-path",
  "allow-cmd",
  "remove-cmd",
  "mcp",
]);

function rawGuardrailsContainer(root: Record<string, unknown>, projectSlug?: string): Record<string, unknown> {
  if (projectSlug !== undefined) {
    const projects = Array.isArray(root.projects) ? (root.projects as Record<string, unknown>[]) : [];
    const target = projects.find((entry) => entry.slug === projectSlug);
    if (target === undefined) {
      throw new ConfigError(`unknown project "${projectSlug}"`);
    }
    if (
      target.guardrails === undefined ||
      target.guardrails === null ||
      typeof target.guardrails !== "object" ||
      Array.isArray(target.guardrails)
    ) {
      target.guardrails = {};
    }
    return target.guardrails as Record<string, unknown>;
  }
  if (
    root.guardrails === undefined ||
    root.guardrails === null ||
    typeof root.guardrails !== "object" ||
    Array.isArray(root.guardrails)
  ) {
    root.guardrails = {};
  }
  return root.guardrails as Record<string, unknown>;
}

function getRawStringArray(container: Record<string, unknown>, field: string): string[] {
  const value = container[field];
  if (!Array.isArray(value)) return [];
  return value.filter((item): item is string => typeof item === "string");
}

async function cmdPermissions(
  io: CliIO,
  flags: Record<string, string[]>,
  positionals: string[],
  home: string,
): Promise<number> {
  const sub = positionals[1];
  if (sub === undefined || !(PERMISSIONS_SUBCOMMANDS as readonly string[]).includes(sub)) {
    io.stderr.write(
      `error: unknown permissions subcommand "${sub ?? ""}" (expected ${PERMISSIONS_SUBCOMMANDS.join("|")})\n`,
    );
    return 1;
  }
  if (PERMISSIONS_MUTATING_SUBS.has(sub) && isHubRole(io.env)) {
    io.stderr.write(
      `error: permissions mutations are reserved for the hub session (HERALD_ROLE=${currentRole(io.env)})\n`,
    );
    return 1;
  }

  if (sub === "audit") {
    const dbPath = path.join(home, "hub.db");
    const taskId = flags.task?.at(-1)?.trim() || undefined;
    const rawLimit = flags.limit?.at(-1);
    let limit = 50;
    if (rawLimit !== undefined) {
      if (!/^\d+$/.test(rawLimit) || Number.parseInt(rawLimit, 10) <= 0) {
        io.stderr.write(`error: invalid --limit "${rawLimit}" (expected positive integer)\n`);
        return 1;
      }
      limit = Math.min(200, Number.parseInt(rawLimit, 10));
    }
    const secrets = loadRedactionSecrets(home);
    if (!existsSync(dbPath)) {
      if (flags.json !== undefined) {
        printJson(io.stdout, { entries: [] });
      } else {
        io.stdout.write("No permission audit entries yet.\n");
      }
      return 0;
    }
    const db = openDatabase(dbPath);
    try {
      const entries = listPermissionAudit(db, { taskId, limit }).map((entry) => ({
        ...entry,
        tool: redactSecrets(entry.tool, secrets),
        reason: redactSecrets(entry.reason, secrets),
      }));
      if (flags.json !== undefined) {
        printJson(io.stdout, { entries });
        return 0;
      }
      if (entries.length === 0) {
        io.stdout.write("No permission audit entries yet.\n");
        return 0;
      }
      for (const entry of entries) {
        const ts = new Date(entry.createdAt * 1000).toISOString().replace(/\.\d{3}Z$/, "Z");
        const scope = entry.taskId ?? "hub";
        const who = entry.resolvedBy ? ` by ${entry.resolvedBy}` : "";
        const reason = entry.reason ? ` — ${entry.reason}` : "";
        io.stdout.write(
          `${ts}  [${entry.source}:${entry.decision}]  ${scope}  ${entry.tool}${who}${reason}\n`,
        );
      }
      return 0;
    } finally {
      db.close();
    }
  }

  const { config } = loadConfig(home);
  const project = resolveMcpProject(config, flags, io);
  if (project === null) return 1;
  const projectSlug = project?.slug;
  const scopeTag = projectSlug !== undefined ? ` (project=${projectSlug})` : "";

  if (sub === "list") {
    const effective = project
      ? mergeGuardrails(config.guardrails, project.guardrails)
      : config.guardrails;
    const groupScope = project ? resolveProjectGroupScope(project, config.projects) : null;
    if (flags.json !== undefined) {
      printJson(io.stdout, {
        project: projectSlug ?? null,
        guardrails: effective,
        override: project?.guardrails ?? null,
        ...(project?.group !== undefined ? { group: project.group, groupReadPaths: groupScope?.allowedReadPaths ?? [] } : {}),
      });
      return 0;
    }
    io.stdout.write(`Permissions${scopeTag}:\n`);
    io.stdout.write(`  mode: ${effective.mode}\n`);
    io.stdout.write(`  sandbox: ${effective.sandbox}\n`);
    io.stdout.write(`  autoAllowReadInsideWorkspace: ${String(effective.autoAllowReadInsideWorkspace)}\n`);
    io.stdout.write(
      `  autoAllowSafeTools: ${effective.autoAllowSafeTools.length > 0 ? effective.autoAllowSafeTools.join(", ") : "(none)"}\n`,
    );
    io.stdout.write(
      `  allowedReadPaths: ${effective.allowedReadPaths.length > 0 ? effective.allowedReadPaths.join(", ") : "(none)"}\n`,
    );
    if (project?.group !== undefined) {
      const grpPaths = groupScope?.allowedReadPaths ?? [];
      io.stdout.write(
        `  groupReadPaths (${project.group}): ${grpPaths.length > 0 ? grpPaths.join(", ") : "(none)"}\n`,
      );
    }
    io.stdout.write(
      `  allowCommandPatterns: ${effective.allowCommandPatterns.length > 0 ? effective.allowCommandPatterns.join(", ") : "(none)"}\n`,
    );
    const mcpEntries = Object.entries(effective.mcpPolicy);
    io.stdout.write(
      `  mcpPolicy: ${mcpEntries.length > 0 ? mcpEntries.map(([k, v]) => `${k}=${v}`).join(", ") : "(none)"}\n`,
    );
    io.stdout.write(
      `  requireApprovalPatterns: ${effective.requireApprovalPatterns.length > 0 ? effective.requireApprovalPatterns.join(", ") : "(none)"}\n`,
    );
    io.stdout.write(
      `  denyPatterns: ${effective.denyPatterns.length > 0 ? effective.denyPatterns.join(", ") : "(none)"}\n`,
    );
    return 0;
  }

  if (sub === "set-mode") {
    const mode = positionals[2]?.trim() ?? "";
    if (!(GUARDRAILS_MODES as readonly string[]).includes(mode)) {
      io.stderr.write(
        `error: invalid mode "${mode}" (expected ${GUARDRAILS_MODES.join("|")})\n`,
      );
      return 1;
    }
    mutateConfig(home, (root) => {
      const container = rawGuardrailsContainer(root, projectSlug);
      container.mode = mode as GuardrailsMode;
    });
    io.stdout.write(`set guardrails mode to "${mode}"${scopeTag}\n`);
    return await notifyDaemonReload(io, home, config.wsPort, "/api/reload");
  }

  if (sub === "set-sandbox") {
    const sandbox = positionals[2]?.trim() ?? "";
    if (!(SANDBOX_MODES as readonly string[]).includes(sandbox)) {
      io.stderr.write(
        `error: invalid sandbox "${sandbox}" (expected ${SANDBOX_MODES.join("|")})\n`,
      );
      return 1;
    }
    mutateConfig(home, (root) => {
      const container = rawGuardrailsContainer(root, projectSlug);
      container.sandbox = sandbox as SandboxMode;
    });
    io.stdout.write(`set guardrails sandbox to "${sandbox}"${scopeTag}\n`);
    return await notifyDaemonReload(io, home, config.wsPort, "/api/reload");
  }

  if (sub === "allow-path") {
    const targetPath = positionals[2]?.trim() ?? "";
    if (targetPath.length === 0) {
      io.stderr.write("error: missing path (usage: herald permissions allow-path <path>)\n");
      return 1;
    }
    mutateConfig(home, (root) => {
      const container = rawGuardrailsContainer(root, projectSlug);
      const current = getRawStringArray(container, "allowedReadPaths");
      if (!current.includes(targetPath)) {
        container.allowedReadPaths = [...current, targetPath];
      }
    });
    io.stdout.write(`allowed read path "${targetPath}"${scopeTag}\n`);
    return await notifyDaemonReload(io, home, config.wsPort, "/api/reload");
  }

  if (sub === "remove-path") {
    const targetPath = positionals[2]?.trim() ?? "";
    if (targetPath.length === 0) {
      io.stderr.write("error: missing path (usage: herald permissions remove-path <path>)\n");
      return 1;
    }
    mutateConfig(home, (root) => {
      const container = rawGuardrailsContainer(root, projectSlug);
      const current = getRawStringArray(container, "allowedReadPaths");
      if (!current.includes(targetPath)) {
        throw new ConfigError(`allowed read path "${targetPath}" not found${scopeTag}`);
      }
      container.allowedReadPaths = current.filter((item) => item !== targetPath);
    });
    io.stdout.write(`removed read path "${targetPath}"${scopeTag}\n`);
    return await notifyDaemonReload(io, home, config.wsPort, "/api/reload");
  }

  if (sub === "allow-cmd") {
    const regex = positionals[2] ?? "";
    if (regex.trim().length === 0) {
      io.stderr.write("error: missing regex (usage: herald permissions allow-cmd <regex>)\n");
      return 1;
    }
    try {
      new RegExp(regex);
    } catch (err) {
      io.stderr.write(`error: invalid regex "${regex}": ${errorMessage(err)}\n`);
      return 1;
    }
    mutateConfig(home, (root) => {
      const container = rawGuardrailsContainer(root, projectSlug);
      const current = getRawStringArray(container, "allowCommandPatterns");
      if (!current.includes(regex)) {
        container.allowCommandPatterns = [...current, regex];
      }
    });
    io.stdout.write(`allowed command pattern "${regex}"${scopeTag}\n`);
    return await notifyDaemonReload(io, home, config.wsPort, "/api/reload");
  }

  if (sub === "remove-cmd") {
    const regex = positionals[2] ?? "";
    if (regex.trim().length === 0) {
      io.stderr.write("error: missing regex (usage: herald permissions remove-cmd <regex>)\n");
      return 1;
    }
    mutateConfig(home, (root) => {
      const container = rawGuardrailsContainer(root, projectSlug);
      const current = getRawStringArray(container, "allowCommandPatterns");
      if (!current.includes(regex)) {
        throw new ConfigError(`allowed command pattern "${regex}" not found${scopeTag}`);
      }
      container.allowCommandPatterns = current.filter((item) => item !== regex);
    });
    io.stdout.write(`removed command pattern "${regex}"${scopeTag}\n`);
    return await notifyDaemonReload(io, home, config.wsPort, "/api/reload");
  }

  // sub === "mcp"
  const key = positionals[2]?.trim() ?? "";
  const decision = positionals[3]?.trim() ?? "";
  if (key.length === 0 || (decision !== "allow" && decision !== "ask" && decision !== "deny")) {
    io.stderr.write(
      "error: usage: herald permissions mcp <key> <allow|ask|deny> [--project <slug>]\n",
    );
    return 1;
  }
  mutateConfig(home, (root) => {
    const container = rawGuardrailsContainer(root, projectSlug);
    const current =
      container.mcpPolicy !== null &&
      typeof container.mcpPolicy === "object" &&
      !Array.isArray(container.mcpPolicy)
        ? { ...(container.mcpPolicy as Record<string, unknown>) }
        : {};
    current[key] = decision as McpPermissionDecision;
    container.mcpPolicy = current;
  });
  io.stdout.write(`set mcp policy "${key}" = "${decision}"${scopeTag}\n`);
  return await notifyDaemonReload(io, home, config.wsPort, "/api/reload");
}

// ---------------------------------------------------------------------------
// send (chat-ops spec §4.2)
// ---------------------------------------------------------------------------

/**
 * `herald send "<text>" [--ask] [--json]` — posts to the running daemon:
 * default → POST /api/notice (a redacted system message, NO model turn);
 * `--ask` → POST /api/messages (a user turn from `cli`). Media directives are
 * never honoured by either path (spec §3.2).
 */
async function cmdSend(
  io: CliIO,
  flags: Record<string, string[]>,
  positionals: string[],
  home: string,
): Promise<number> {
  const text = positionals.slice(1).join(" ").trim();
  if (text.length === 0) {
    io.stderr.write('error: missing text (usage: herald send "<text>" [--ask] [--json])\n');
    return 1;
  }
  const token = requireDaemonToken(io, home);
  if (token === null) return 1;
  const { config } = loadConfig(home);
  const ask = flags.ask !== undefined;
  const asJson = flags.json !== undefined;
  const url = `http://127.0.0.1:${config.wsPort}${ask ? "/api/messages" : "/api/notice"}`;
  const body = ask ? { content: text, source: "cli" } : { text };

  const doFetch = io.fetch ?? fetch;
  let response: Response;
  try {
    response = await doFetch(url, {
      method: "POST",
      headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(10_000),
    });
  } catch {
    io.stderr.write("error: daemon is not running (try: herald service start)\n");
    return 1;
  }

  let parsedBody: unknown;
  try {
    parsedBody = await response.json();
  } catch {
    parsedBody = null;
  }
  const payload =
    parsedBody !== null && typeof parsedBody === "object"
      ? (parsedBody as { ok?: unknown; messageId?: unknown; queued?: unknown; error?: unknown })
      : null;

  if (!response.ok) {
    if (response.status === 401) {
      io.stderr.write("error: unauthorized: check daemon.token\n");
      return 1;
    }
    const serverError = payload !== null && typeof payload.error === "string" ? payload.error : undefined;
    io.stderr.write(`error: daemon answered HTTP ${response.status}: ${serverError ?? "unexpected response"}\n`);
    if (asJson) {
      printJson(io.stdout, parsedBody ?? { error: `unexpected response (HTTP ${response.status})` });
    }
    return 1;
  }

  if (payload !== null && payload.ok === true) {
    if (asJson) {
      printJson(io.stdout, parsedBody);
      return 0;
    }
    const queuedSuffix =
      ask && typeof payload.queued === "number" ? ` (queued ${payload.queued})` : "";
    io.stdout.write(`sent: message ${String(payload.messageId)}${queuedSuffix}\n`);
    return 0;
  }

  // A 2xx body without ok:true is a protocol surprise.
  io.stderr.write(`error: daemon answered HTTP ${response.status}: unexpected response\n`);
  if (asJson) printJson(io.stdout, parsedBody ?? { error: `unexpected response (HTTP ${response.status})` });
  return 1;
}

// ---------------------------------------------------------------------------
// skill commands (read-only, spec §12)
// ---------------------------------------------------------------------------

/** A `SkillProblem`-shaped row; `code` is widened so synthetic problems fit. */
interface SkillValidateProblem {
  id: string;
  dir: string;
  code: string;
  message: string;
  fix: string;
}

/** One human problem line shared by `skill list` and `skill validate`. */
function skillProblemLine(problem: { code: string; dir: string; fix: string }): string {
  return `${problem.code} — ${problem.dir} — ${problem.fix}`;
}

/** True when a problem belongs to the given scope (derived from its id prefix). */
function problemMatchesScope(problem: { id: string }, scope: string): boolean {
  return problem.id.startsWith(`${scope}/`);
}

/**
 * `--project <slug>` > a configured project named by $HERALD_PROJECT > undefined.
 * Prints the unknown-project error and returns null when --project names no configured slug.
 */
function resolveSkillProject(
  config: AppConfig,
  flags: Record<string, string[]>,
  io: CliIO,
): ProjectConfig | undefined | null {
  const slug = flags.project?.[0]?.trim();
  if (slug !== undefined && slug.length > 0) {
    const project = config.projects.find((candidate) => candidate.slug === slug);
    if (project === undefined) {
      const known = config.projects.map((candidate) => candidate.slug).join(", ");
      io.stderr.write(`error: unknown project "${slug}" (known: ${known.length > 0 ? known : "(none configured)"})\n`);
      return null;
    }
    return project;
  }
  const envSlug = io.env.HERALD_PROJECT?.trim() ?? "";
  if (envSlug.length > 0) {
    return config.projects.find((candidate) => candidate.slug === envSlug);
  }
  return undefined;
}

const SKILL_SUBCOMMANDS = ["list", "show", "validate", "log", "create", "patch", "enable", "disable", "move", "export", "import", "rollback", "proposals"] as const;
const SKILL_WRITE_SUBCOMMANDS: ReadonlySet<string> = new Set(["create", "patch", "enable", "disable", "move", "export", "import", "rollback"]);

/** Reads `io.stdin` to EOF as UTF-8 (`--stdin`). */
async function readStdinAll(io: CliIO): Promise<string> {
  let out = "";
  for await (const chunk of io.stdin as unknown as AsyncIterable<Buffer | string>) {
    out += typeof chunk === "string" ? chunk : Buffer.from(chunk).toString("utf8");
  }
  return out;
}

/** Reads optional feedback for `task retry` from `--feedback <text|->` or `--feedback-file <path>`. */
async function readRetryFeedback(
  io: CliIO,
  flags: Record<string, string[]>,
): Promise<{ ok: true; feedback?: string } | { ok: false }> {
  const hasInline = flags.feedback !== undefined;
  const hasFile = flags["feedback-file"] !== undefined;
  if (hasInline && hasFile) {
    io.stderr.write("error: pass at most one of --feedback <text|-> or --feedback-file <path>\n");
    return { ok: false };
  }
  if (hasFile) {
    const rawPath = flags["feedback-file"]?.[0]?.trim() ?? "";
    if (rawPath.length === 0) {
      io.stderr.write("error: --feedback-file requires a non-empty file path\n");
      return { ok: false };
    }
    const expanded = expandHome(rawPath, io.env);
    let content: string;
    try {
      content = readFileSync(expanded, "utf8");
    } catch (err) {
      io.stderr.write(`error: cannot read ${expanded}: ${errorMessage(err)}\n`);
      return { ok: false };
    }
    const trimmed = content.trim();
    if (trimmed.length === 0) {
      io.stderr.write(`error: feedback file "${expanded}" is empty\n`);
      return { ok: false };
    }
    return { ok: true, feedback: trimmed };
  }
  if (hasInline) {
    const raw = flags.feedback?.[0] ?? "";
    if (raw.trim() === "-") {
      const content = await readStdinAll(io);
      const trimmed = content.trim();
      if (trimmed.length === 0) {
        io.stderr.write("error: --feedback - received empty stdin\n");
        return { ok: false };
      }
      return { ok: true, feedback: trimmed };
    }
    return { ok: true, feedback: raw.trim() || undefined };
  }
  return { ok: true, feedback: undefined };
}

/** Body text for `skill create|patch`: exactly one of `--file <path>` | `--stdin`; null after printing the error. */
async function readSkillText(io: CliIO, flags: Record<string, string[]>): Promise<string | null> {
  const file = flags.file?.[0];
  const hasFile = file !== undefined && file.trim().length > 0;
  const useStdin = flags.stdin !== undefined;
  if (hasFile === useStdin) {
    io.stderr.write("error: pass exactly one of --file <path> | --stdin\n");
    return null;
  }
  if (useStdin) return readStdinAll(io);
  const expanded = expandHome(file!.trim(), io.env);
  try {
    return readFileSync(expanded, "utf8");
  } catch (err) {
    io.stderr.write(`error: cannot read ${expanded}: ${errorMessage(err)}\n`);
    return null;
  }
}

/** `--scope` (default: project when `--project` is given, else profile); null after printing the error. */
function resolveWriteScope(io: CliIO, flags: Record<string, string[]>): "profile" | "project" | null {
  const raw = flags.scope?.[0]?.trim();
  if (raw === undefined || raw.length === 0) return flags.project?.[0] !== undefined ? "project" : "profile";
  if (raw !== "profile" && raw !== "project") {
    io.stderr.write(`error: invalid --scope "${raw}" (expected profile|project)\n`);
    return null;
  }
  if (raw === "project" && flags.project?.[0] === undefined) {
    io.stderr.write("error: --scope project requires --project <slug>\n");
    return null;
  }
  return raw;
}

/** The skill a write command names: `--project` > `$HERALD_PROJECT` > repo tier (cwd) > profile > any project tier. */
function resolveSkillForWrite(io: CliIO, home: string, config: AppConfig, flags: Record<string, string[]>, name: string): SkillRecord | null {
  const projectSlug = flags.project?.[0]?.trim();
  const resolve = (project: string | undefined): SkillRecord | undefined =>
    resolveSkill({
      homeDir: home,
      config,
      name,
      ...(project !== undefined ? { project } : {}),
      cwd: io.cwd,
      env: io.env,
    });
  let skill = resolve(projectSlug !== undefined && projectSlug.length > 0 ? projectSlug : undefined);
  if (skill === undefined && (projectSlug === undefined || projectSlug.length === 0) && (io.env.HERALD_PROJECT ?? "").trim().length === 0) {
    // Not in the profile or cwd's repo tier: look through the project tiers so
    // `skill move <name> --to profile` finds a skill that lives in a project.
    for (const project of config.projects) {
      skill = resolve(project.slug);
      if (skill !== undefined && skill.scope === "project") break;
      skill = undefined;
    }
  }
  if (skill === undefined) {
    io.stderr.write(`error: skill "${name}" not found\n`);
    return null;
  }
  return skill;
}

/**
 * `skill create|patch|enable|disable|move|export|rollback` — the mutating half
 * of the skills surface (spec §12). Every write goes through apply.ts; the
 * hub-role refusal already happened in cmdSkill.
 */
async function cmdSkillWrite(io: CliIO, flags: Record<string, string[]>, positionals: string[], home: string, config: AppConfig, sub: string): Promise<number> {
  const secrets = loadRedactionSecrets(home);

  if (sub === "create" || sub === "patch") {
    let name = positionals[2]?.trim();
    if (sub === "create") name = flags.name?.[0]?.trim();
    if (name === undefined || name.length === 0) {
      io.stderr.write(sub === "create" ? "error: --name <n> is required\n" : "error: missing skill name (usage: skill patch <name>)\n");
      return 1;
    }
    const scope = resolveWriteScope(io, flags);
    if (scope === null) return 1;
    const projectSlug = scope === "project" ? flags.project?.[0]?.trim() : undefined;
    const text = await readSkillText(io, flags);
    if (text === null) return 1;
    let lesson: Lesson;
    if (sub === "create") {
      const description = flags.description?.[0];
      if (description === undefined || description.trim().length === 0) {
        io.stderr.write('error: --description "<Use when …>" is required\n');
        return 1;
      }
      lesson = { scope, projectSlug, op: "create", name, description, body: text };
    } else {
      const rawMode = flags.mode?.[0]?.trim() || "append";
      if (rawMode !== "append" && rawMode !== "replace-section") {
        io.stderr.write(`error: invalid --mode "${rawMode}" (expected append|replace-section)\n`);
        return 1;
      }
      const heading = flags.heading?.[0];
      lesson = {
        scope,
        projectSlug,
        op: "patch",
        name,
        patch: { mode: rawMode === "append" ? "append" : "replace_section", ...(heading !== undefined ? { heading } : {}), text },
      };
    }
    const report = applyLessons(home, config, [lesson], { actor: "user", secrets });
    const applied = report.applied[0];
    if (applied === undefined) {
      io.stderr.write(`error: ${report.rejected[0]?.reason ?? "lesson rejected"}\n`);
      return 1;
    }
    io.stdout.write(`${applied.op === "create" ? "created" : "patched"} ${applied.skillId} (ledger ${applied.ledgerId})\n`);
    return 0;
  }

  const name = positionals[2]?.trim();
  if (name === undefined || name.length === 0) {
    io.stderr.write(`error: missing skill name (usage: skill ${sub} <name>)\n`);
    return 1;
  }
  // `skill rollback memory/<kind>` undoes a `memory consolidate` (memory-facts
  // spec §3.3): the "skill" is a memory fact file, so the rollback goes through
  // the single-file backups instead of the skill catalog.
  if (sub === "rollback" && isMemorySkillId(name)) {
    const named = flags.entry?.[0]?.trim();
    try {
      const rolled = rollbackMemoryFile(home, name, named !== undefined && named.length > 0 ? named : undefined);
      io.stdout.write(`rolled back ${rolled.skillId} to ${rolled.backup} (ledger ${rolled.ledgerId})\n`);
      return 0;
    } catch (err) {
      io.stderr.write(`error: ${errorMessage(err)}\n`);
      return 1;
    }
  }
  const toRepo = flags["to-repo"]?.[0]?.trim() ?? "";
  const toDir = flags["to-dir"]?.[0]?.trim() ?? "";
  if (sub === "export" && (toRepo.length === 0) === (toDir.length === 0)) {
    io.stderr.write("error: pass exactly one of --to-repo <slug> | --to-dir <path>\n");
    return 1;
  }
  const skill = resolveSkillForWrite(io, home, config, flags, name);
  if (skill === null) return 1;

  if (sub === "enable" || sub === "disable") {
    if (skill.scope === "repo") {
      io.stderr.write("error: repo skills cannot be disabled (edit the repo or move the skill first)\n");
      return 1;
    }
    const disable = sub === "disable";
    try {
      setSkillDisabled(home, config, skill.id, disable);
    } catch (err) {
      io.stderr.write(`error: ${errorMessage(err)}\n`);
      return 1;
    }
    io.stdout.write(`${disable ? "disabled" : "enabled"} ${skill.id}\n`);
    return 0;
  }

  if (sub === "move") {
    const rawTo = flags.to?.[0]?.trim();
    if (rawTo === undefined || rawTo.length === 0) {
      io.stderr.write("error: --to profile | --to project:<slug> is required\n");
      return 1;
    }
    let target: { scope: "profile" } | { scope: "project"; slug: string };
    if (rawTo === "profile") target = { scope: "profile" };
    else if (rawTo.startsWith("project:") && rawTo.length > "project:".length) target = { scope: "project", slug: rawTo.slice("project:".length) };
    else {
      io.stderr.write(`error: invalid --to "${rawTo}" (expected profile | project:<slug>)\n`);
      return 1;
    }
    try {
      const moved = moveSkill(home, config, skill, target, { actor: "user", secrets });
      io.stdout.write(`moved ${skill.id} -> ${moved.skillId} (ledger ${moved.ledgerId})\n`);
      return 0;
    } catch (err) {
      io.stderr.write(`error: ${errorMessage(err)}\n`);
      return 1;
    }
  }

  if (sub === "export") {
    // `--to-repo` lands in a project checkout, `--to-dir` in any directory (a
    // Hermes skills folder, for example); `--force` lets either replace an
    // existing copy after snapshotting it into `.backups/`.
    const force = flags.force !== undefined;
    try {
      const exported =
        toRepo.length > 0
          ? exportSkill(home, config, skill, toRepo, { actor: "user", secrets, force })
          : exportSkillToDir(home, skill, expandHome(toDir, io.env), { actor: "user", secrets, force });
      const backup = exported.backup !== undefined ? `; backup ${exported.backup}` : "";
      io.stdout.write(`exported ${skill.id} -> ${exported.dir} (ledger ${exported.ledgerId}${backup})\n`);
      return 0;
    } catch (err) {
      io.stderr.write(`error: ${errorMessage(err)}\n`);
      return 1;
    }
  }
  // rollback
  const entry = flags.entry?.[0]?.trim();
  try {
    const rolled = rollbackSkill(home, config, skill, { ...(entry !== undefined && entry.length > 0 ? { entry } : {}), secrets });
    io.stdout.write(`rolled back ${rolled.skillId} to ${rolled.backup} (ledger ${rolled.ledgerId})\n`);
    return 0;
  } catch (err) {
    io.stderr.write(`error: ${errorMessage(err)}\n`);
    return 1;
  }
}

/** `skill proposals list | apply <id> | drop <id>` (propose mode; `apply` runs the pipeline as the user). */
function cmdSkillProposals(io: CliIO, flags: Record<string, string[]>, positionals: string[], home: string, config: AppConfig): number {
  const sub = positionals[2] ?? "";
  if (sub === "list") {
    const { proposals, corruptFiles } = listProposals(home);
    if (flags.json !== undefined) {
      printJson(io.stdout, { proposals, corruptFiles });
      return 0;
    }
    if (proposals.length === 0) io.stdout.write("No skill proposals.\n");
    for (const proposal of proposals) {
      const names = proposal.lessons.map((lesson) => lesson.name).join(", ");
      io.stdout.write(`${proposal.id}\t${proposal.status}\t${proposal.lessons.length} lesson(s)\t${names}\n`);
    }
    if (corruptFiles > 0) io.stdout.write(`(${corruptFiles} unreadable proposal file(s) skipped)\n`);
    return 0;
  }
  if (sub !== "apply" && sub !== "drop") {
    io.stderr.write(`error: unknown proposals subcommand "${sub}" (expected list|apply|drop)\n`);
    return 1;
  }
  const id = positionals[3]?.trim();
  if (id === undefined || id.length === 0) {
    io.stderr.write(`error: missing proposal id (usage: skill proposals ${sub} <id>)\n`);
    return 1;
  }
  if (sub === "apply") {
    let report: ApplyReport;
    try {
      report = applyProposal(home, config, id, { secrets: loadRedactionSecrets(home) });
    } catch (err) {
      io.stderr.write(`error: ${errorMessage(err)}\n`);
      return 1;
    }
    for (const rejected of report.rejected) io.stderr.write(`error: rejected ${rejected.name}: ${rejected.reason}\n`);
    for (const applied of report.applied) io.stdout.write(`${applied.op} ${applied.skillId} (ledger ${applied.ledgerId})\n`);
    if (report.applied.length === 0) return 1;
    return 0;
  }
  if (sub === "drop") {
    try {
      dropProposal(home, id);
    } catch (err) {
      io.stderr.write(`error: ${errorMessage(err)}\n`);
      return 1;
    }
    io.stdout.write(`dropped proposal ${id}\n`);
    return 0;
  }
  io.stderr.write(`error: unknown proposals subcommand "${sub}" (expected list|apply|drop)\n`);
  return 1;
}

// ---------------------------------------------------------------------------
// memory commands
// ---------------------------------------------------------------------------

const MEMORY_SUBCOMMANDS = ["show", "add", "patch", "remove", "consolidate", "import", "export", "path"] as const;
const MEMORY_WRITE_SUBCOMMANDS: ReadonlySet<string> = new Set(["add", "patch", "remove", "consolidate"]);
/** The verbs that refuse under a hub role before touching anything: the write verbs plus the Hermes import/export pair (memory-facts II spec §4.4). */
const MEMORY_HUB_ONLY_SUBCOMMANDS: ReadonlySet<string> = new Set([...MEMORY_WRITE_SUBCOMMANDS, "import", "export"]);

/** Usage line of `memory import` (memory-facts II spec §4.4), shared by its usage errors. */
const MEMORY_IMPORT_USAGE = "memory import --from-hermes [--hermes-profile <name>] [--to project:<slug>] [--dry-run]";

/** Usage line of `memory export`, shared by its usage errors. */
const MEMORY_EXPORT_USAGE = "memory export --to-dir <dir> [--project <slug>] [--force]";

/** The flags `memory import` takes (besides the global `--home`); any other flag is a usage error. */
const MEMORY_IMPORT_FLAGS: ReadonlySet<string> = new Set(["home", "from-hermes", "hermes-profile", "to", "dry-run"]);

/** The flags `memory export` takes; any other flag is a usage error. */
const MEMORY_EXPORT_FLAGS: ReadonlySet<string> = new Set(["home", "to-dir", "project", "force"]);

/** Usage line of a write verb (`add`, `patch`, `remove`, `consolidate`), shared by its usage errors. */
function memoryWriteUsage(sub: string): string {
  if (sub === "patch") return 'memory patch "<old>" --with "<new>" [--to user|memory] [--project <slug>]';
  if (sub === "consolidate") return "memory consolidate [--to user|memory] [--project <slug>] [--dry-run]";
  return `memory ${sub} "<${sub === "add" ? "fact" : "substring"}>" [--to user|memory] [--project <slug>]`;
}

/** Usage line of the read verbs (`show`, `path`), shared by their usage errors. */
function memoryReadUsage(sub: string): string {
  return `memory ${sub} [--file soul|user|memory] [--project <slug>]`;
}

/**
 * `--project <slug>` of a memory verb (memory-facts spec §3.2): the configured
 * project whose facts file the verb reads or writes instead of the global
 * files. Undefined without the flag; `error` text for a slug that is not in
 * `config.projects` (the message lists the configured slugs).
 */
function parseMemoryProject(
  value: string | undefined,
  config: AppConfig,
): { project?: ProjectConfig; error?: undefined } | { project?: undefined; error: string } {
  if (value === undefined || value.length === 0) return {};
  const project = config.projects.find((candidate) => candidate.slug === value);
  if (project === undefined) {
    const known = config.projects.map((candidate) => candidate.slug).join(", ");
    return { error: `error: unknown project "${value}" (configured: ${known.length > 0 ? known : "none"})` };
  }
  return { project };
}

/** Whether a value flag was given with a non-empty value. */
function hasFlagValue(value: string | undefined): boolean {
  return value !== undefined && value.length > 0;
}

/** Raw text of a memory file; undefined when it cannot be read (so a write never replaces unreadable content). */
function readMemoryRaw(filePath: string): string | undefined {
  try {
    return readFileSync(filePath, "utf8");
  } catch {
    return undefined;
  }
}

/** One line per file for `memory show`: `<file>  <chars>/<limit> chars (memory.<key>)` plus its state. */
function memoryShowHeader(status: MemoryFileStatus): string {
  const file = memoryFileSpec(status.kind).file;
  if (!status.exists) return `${file}  absent (herald init writes a commented template)`;
  if (status.unreadable) return `${file}  unreadable (check its permissions) — nothing is injected`;
  const base = `${file}  ${status.chars}/${status.limit} chars (memory.${memoryFileSpec(status.kind).limitKey})`;
  if (status.truncated) return `${base} — over the limit: the hub and cron prompts get only the first ${status.limit}`;
  if (status.chars === 0) return `${base} — comments only, nothing is injected`;
  return base;
}

/** The same line for a project facts file (`memory show` lists one per existing file). */
function memoryProjectShowHeader(status: ProjectMemoryStatus): string {
  const file = projectMemoryFileLabel(status.slug);
  if (!status.exists) return `${file}  absent (herald memory add "<fact>" --project ${status.slug} creates it)`;
  if (status.unreadable) return `${file}  unreadable (check its permissions) — nothing is injected`;
  const base = `${file}  ${status.chars}/${status.limit} chars (memory.projectMaxChars)`;
  if (status.truncated) return `${base} — over the limit: the worker and judge prompts get only the first ${status.limit}`;
  if (status.chars === 0) return `${base} — comments only, nothing is injected`;
  return base;
}

/** `<chars>/<limit> chars` for the success lines of add / remove / patch. */
function memorySizeText(raw: string, limit: number): string {
  return `${memoryContributionChars(raw)}/${limit} chars`;
}

/** The `memory show` block of one existing file: its header line and the raw text (`(unreadable)` / `(empty file)` placeholders). */
function memoryShowBlock(status: MemoryFileStatus | ProjectMemoryStatus, header: string): string {
  const text = status.exists ? (status.unreadable ? "(unreadable)" : (readMemoryRaw(status.path) ?? "(unreadable)") || "(empty file)") : "";
  return `${header}\n${text}`.trimEnd();
}

/**
 * `herald memory show|add|patch|remove|consolidate|path [--project <slug>]`
 * (chat-ops spec §7; memory-facts spec §3.1 for `patch`, §3.2 for the project
 * facts file `projects/<slug>/memory.md` every `--project` verb works on
 * instead, §3.3 for `consolidate`; the Hermes pair `import` / `export` goes
 * to its own parsers right after the role guard — memory-facts II spec §4.4).
 * `show` and `path` read from every session; `add`, `patch`, `remove`,
 * `consolidate`, `import` and `export` refuse to run under a hub role
 * (worker, judge, reflector, curator) before touching anything — with or
 * without `--project` — refuse `--file` (a flag of the read verbs; the file
 * is picked with `--to`) as a usage error, then rewrite the file atomically.
 * Exit 1 on every refusal and usage error.
 */
async function cmdMemory(
  io: CliIO,
  flags: Record<string, string[]>,
  positionals: string[],
  home: string,
): Promise<number> {
  const sub = positionals[1] ?? "show";
  if (!(MEMORY_SUBCOMMANDS as readonly string[]).includes(sub)) {
    io.stderr.write(`error: unknown memory subcommand "${sub}". Known: ${MEMORY_SUBCOMMANDS.join(", ")}\n`);
    return 1;
  }
  if (MEMORY_HUB_ONLY_SUBCOMMANDS.has(sub) && isHubRole(io.env)) {
    io.stderr.write(`error: memory writes are reserved for the hub session (HERALD_ROLE=${currentRole(io.env)})\n`);
    return 1;
  }
  // The Hermes pair parses its own flags (`--to project:<slug>` is not a
  // `--to user|memory` value, `--project` belongs to export only), so it runs
  // before the shared --project / --file / --to handling.
  if (sub === "import") return cmdMemoryImport(io, flags, positionals, home);
  if (sub === "export") return cmdMemoryExport(io, flags, positionals, home);
  const { config } = loadConfig(home); // a broken config surfaces through runCli's `error:` line
  const parsedProject = parseMemoryProject(flags.project?.[0], config);
  if (parsedProject.error !== undefined) {
    io.stderr.write(`${parsedProject.error}\n`);
    return 1;
  }
  const project = parsedProject.project;
  // --project picks the project's facts file: it stands alone, so the flags
  // that pick a global file (--file, --to) cannot be combined with it.
  if (project !== undefined && hasFlagValue(flags.file?.[0]) && (sub === "show" || sub === "path")) {
    io.stderr.write(`error: --file cannot be combined with --project (usage: ${memoryReadUsage(sub)})\n`);
    return 1;
  }
  if (project !== undefined && hasFlagValue(flags.to?.[0]) && MEMORY_WRITE_SUBCOMMANDS.has(sub)) {
    io.stderr.write(`error: --to cannot be combined with --project (usage: ${memoryWriteUsage(sub)})\n`);
    return 1;
  }
  // `--file` picks a file for `show` and `path` only. On a write verb it is
  // never silently ignored: on `consolidate` it would run a model session on
  // memory.md and rewrite that file instead, on `add` / `patch` / `remove` it
  // would write memory.md while the user named user.md — so it is a usage
  // error on every write verb (the file is picked with --to), before the
  // file is read.
  if (MEMORY_WRITE_SUBCOMMANDS.has(sub) && hasFlagValue(flags.file?.[0])) {
    io.stderr.write(`error: --file cannot be combined with ${sub} (usage: ${memoryWriteUsage(sub)})\n`);
    return 1;
  }

  if (sub === "path") {
    const parsed = parseMemoryKind("file", flags.file?.[0], "soul", MEMORY_FILE_KINDS);
    if (parsed.error !== undefined) {
      io.stderr.write(`${parsed.error}\n`);
      return 1;
    }
    const kind = parsed.kind;
    if (project !== undefined) {
      io.stdout.write(`${projectMemoryPath(home, project.slug)}\n`);
      return 0;
    }
    if (flags.file?.[0] !== undefined && flags.file[0].length > 0) {
      io.stdout.write(`${memoryFilePath(home, kind)}\n`);
      return 0;
    }
    for (const spec of MEMORY_FILE_SPECS) io.stdout.write(`${spec.kind}: ${memoryFilePath(home, spec.kind)}\n`);
    return 0;
  }

  if (sub === "show") {
    const parsed = parseMemoryKind("file", flags.file?.[0], "soul", MEMORY_FILE_KINDS);
    if (parsed.error !== undefined) {
      io.stderr.write(`${parsed.error}\n`);
      return 1;
    }
    const kind = parsed.kind;
    if (project !== undefined) {
      const status = loadProjectMemory(home, project.slug, config);
      io.stdout.write(`${memoryShowBlock(status, memoryProjectShowHeader(status))}\n`);
      return 0;
    }
    const single = flags.file?.[0] !== undefined && flags.file[0].length > 0;
    const memory = loadMemoryFiles(home, config);
    const selected = single ? memory.files.filter((status) => status.kind === kind) : memory.files;
    const blocks: string[] = [];
    for (const status of selected) blocks.push(memoryShowBlock(status, memoryShowHeader(status)));
    // One line per project facts file that exists (a project without one adds
    // nothing, so a home without project facts prints what it always did).
    const projectLines = config.projects
      .map((candidate) => loadProjectMemory(home, candidate.slug, config))
      .filter((status) => status.exists)
      .map((status) => memoryProjectShowHeader(status));
    if (projectLines.length > 0) blocks.push(projectLines.join("\n"));
    io.stdout.write(`${blocks.join("\n\n")}\n`);
    return 0;
  }

  if (sub === "consolidate") return cmdMemoryConsolidate(io, flags, positionals, home, config, project);

  // add / patch / remove: `--to` picks user.md or memory.md (default memory.md);
  // `--project <slug>` the project's facts file instead.
  const parsedTo = parseMemoryKind("to", flags.to?.[0], "memory", ["user", "memory"]);
  if (parsedTo.error !== undefined) {
    io.stderr.write(`${parsedTo.error}\n`);
    return 1;
  }
  const kind = parsedTo.kind;
  const argument = positionals[2];
  const missing = sub === "add" ? "fact" : sub === "patch" ? "old text" : "substring";
  if (argument === undefined || argument.trim().length === 0) {
    io.stderr.write(`error: missing ${missing} (usage: ${memoryWriteUsage(sub)})\n`);
    return 1;
  }
  // patch takes the replacement from --with; a blank value counts as missing.
  const newArgument = flags.with?.[0];
  if (sub === "patch" && (newArgument === undefined || newArgument.trim().length === 0)) {
    io.stderr.write(`error: missing --with "<new>" (usage: ${memoryWriteUsage("patch")})\n`);
    return 1;
  }
  const filePath = project === undefined ? memoryFilePath(home, kind) : projectMemoryPath(home, project.slug);
  const file = project === undefined ? memoryFileSpec(kind).file : projectMemoryFileLabel(project.slug);
  const limit = project === undefined ? memoryLimit(config, kind) : config.memory.projectMaxChars;
  // A missing file starts from the commented template, so the entry lands in
  // a file that still explains itself. A file that cannot be read is never
  // replaced: its content would be lost.
  let raw = project === undefined ? MEMORY_TEMPLATES[kind] : PROJECT_MEMORY_TEMPLATE;
  if (existsSync(filePath)) {
    const current = readMemoryRaw(filePath);
    if (current === undefined) {
      io.stderr.write(`error: cannot read ${file} (check its permissions; nothing was changed)\n`);
      return 1;
    }
    raw = current;
  }
  // The core messages of a project file name it instead of the global file.
  const fileLabel = project === undefined ? undefined : file;

  if (sub === "add") {
    const result = appendMemoryFact(raw, argument, kind, limit, fileLabel);
    if (result.error !== undefined || result.raw === undefined) {
      io.stderr.write(`error: ${result.error ?? "the fact was not saved"}\n`);
      return 1;
    }
    // The first fact of a project creates projects/<slug>/memory.md from the
    // template (parent directories created, mode 0600) — only once the entry
    // is accepted, so a refusal leaves no file behind.
    if (project !== undefined && !existsSync(filePath)) createProjectMemoryFile(home, project.slug);
    writeMemoryFileAtomic(filePath, result.raw);
    io.stdout.write(`saved to ${file} (${memorySizeText(result.raw, limit)})\n`);
    return 0;
  }

  if (sub === "patch") {
    // A hub file's over-limit refusal names its config key like `add` does.
    const patched = patchMemoryLine(raw, argument, newArgument ?? "", file, limit, project === undefined ? kind : undefined);
    if (patched.error !== undefined || patched.raw === undefined) {
      io.stderr.write(`error: ${patched.error ?? "nothing was patched"}\n`);
      return 1;
    }
    writeMemoryFileAtomic(filePath, patched.raw);
    io.stdout.write(`patched ${file}: "${argument}" → "${newArgument}" (${memorySizeText(patched.raw, limit)})\n`);
    return 0;
  }

  const removed = removeMemoryLines(raw, argument, kind, fileLabel);
  if (removed.error !== undefined || removed.raw === undefined) {
    io.stderr.write(`error: ${removed.error ?? "nothing was removed"}\n`);
    return 1;
  }
  writeMemoryFileAtomic(filePath, removed.raw);
  io.stdout.write(
    `removed ${removed.removed ?? 0} ${removed.removed === 1 ? "entry" : "entries"} from ${file} (${memorySizeText(removed.raw, limit)})\n`,
  );
  return 0;
}

/**
 * `herald memory consolidate [--to user|memory] [--project <slug>] [--dry-run]`
 * (memory-facts spec §3.3): when a fact file is at its limit, one ephemeral
 * read-only agy session proposes a shorter entry list; consolidateMemory
 * validates it with deterministic rules, backs the file up, writes the ledger
 * entry and only then the file atomically. The hub-role refusal and the
 * `--project` / `--to` combination checks already happened in cmdMemory.
 * `--to soul` is refused here: soul.md is persona prose, not entries. The
 * session is the reflector's setup with the curator model and role
 * (models.curator, HERALD_ROLE=curator, cwd = the hub home, no tools) and is
 * bounded by memory.consolidateTimeoutSec; the runner is closed in every case,
 * and its failures reach the user as `consolidate: session failed: <error>`
 * with the file untouched.
 */
async function cmdMemoryConsolidate(
  io: CliIO,
  flags: Record<string, string[]>,
  positionals: string[],
  home: string,
  config: AppConfig,
  project: ProjectConfig | undefined,
): Promise<number> {
  // The file is picked by flags only: `memory consolidate user` (a forgotten
  // --to) must not silently consolidate memory.md.
  const stray = positionals[2];
  if (stray !== undefined) {
    io.stderr.write(`error: unexpected argument "${stray}" (usage: ${memoryWriteUsage("consolidate")})\n`);
    return 1;
  }
  if (project === undefined && flags.to?.[0] === "soul") {
    io.stderr.write("error: consolidate works on entry files (user, memory, project facts)\n");
    return 1;
  }
  const parsedTo = parseMemoryKind("to", flags.to?.[0], "memory", ["user", "memory"]);
  if (parsedTo.error !== undefined) {
    io.stderr.write(`${parsedTo.error}\n`);
    return 1;
  }
  const kind = parsedTo.kind;
  const filePath = project === undefined ? memoryFilePath(home, kind) : projectMemoryPath(home, project.slug);
  const kindLabel = project === undefined ? memoryFileSpec(kind).file : projectMemoryFileLabel(project.slug);
  const limit = project === undefined ? memoryLimit(config, kind) : config.memory.projectMaxChars;
  const secrets = loadRedactionSecrets(home);
  const runner =
    io.memoryRunnerFactory !== undefined
      ? io.memoryRunnerFactory()
      : new AgyAcpRunner({
          command: config.acp.command,
          guardrails: config.guardrails,
          secretValues: secrets,
          cwd: home,
          model: config.models.curator,
          name: "curator",
          env: withRoleMarkers(buildSafeAcpEnv(), { role: "curator", project: null }),
        });
  try {
    const outcome = await consolidateMemory({
      homeDir: home,
      path: filePath,
      kindLabel,
      limit,
      secrets,
      dryRun: flags["dry-run"] !== undefined,
      runSession: (prompt) =>
        runConsolidateSession(runner, { cwd: home, model: config.models.curator, prompt, timeoutMs: config.memory.consolidateTimeoutSec * 1000 }),
    });
    if (!outcome.ok) {
      io.stderr.write(`error: ${outcome.error}\n`);
      return 1;
    }
    io.stdout.write(`${outcome.line}\n`);
    return 0;
  } finally {
    await runner.close();
  }
}

/** The flags of a Hermes-pair verb that it does not take (every other flag of the command is a usage error). */
function unexpectedMemoryFlags(flags: Record<string, string[]>, allowed: ReadonlySet<string>): string | undefined {
  return Object.keys(flags).find((name) => !allowed.has(name));
}

/** `herald memory consolidate --to <kind>` or `--project <slug>`, whichever makes room in the file a label names. */
function memoryConsolidateFix(label: string): string {
  const project = label.match(/^projects\/([^/]+)\/memory\.md$/);
  return project === null ? `--to ${label === "user.md" ? "user" : "memory"}` : `--project ${project[1]}`;
}

/** The report line of one import target (stdout, dry run and real run alike); the per-entry lines follow separately. */
function memoryImportLine(result: MemoryImportTargetResult, dryRun: boolean): string {
  switch (result.status) {
    case "missing":
      return `${result.label}: source not found — ${result.sourcePath}`;
    case "unreadable":
      return `${result.label}: source unreadable — ${result.sourcePath}`;
    case "target-unreadable":
      return `${result.label}: not imported — ${result.path} cannot be read (check its permissions; nothing was changed)`;
    default:
      break;
  }
  if (result.added.length === 0 && result.notAdded.length === 0) {
    return `${result.label}: nothing to add (duplicates ${result.skippedDuplicates}) — from ${result.sourcePath}`;
  }
  const counts =
    `${result.added.length} added (${result.beforeChars} → ${result.afterChars} chars of ${result.limit}), ` +
    `duplicates ${result.skippedDuplicates}, not added ${result.notAdded.length}`;
  if (result.error !== undefined) return `${result.label}: ${counts} — from ${result.sourcePath}`;
  if (dryRun) return `would import into ${result.label}: ${counts} — from ${result.sourcePath}`;
  // A real run that landed nothing (the very first entry did not fit): no ledger id, no "would".
  if (result.ledgerId === undefined) return `${result.label}: nothing imported (${counts}) — from ${result.sourcePath}`;
  return `imported into ${result.label}: ${counts} — from ${result.sourcePath}, ledger ${result.ledgerId}`;
}

/**
 * `herald memory import --from-hermes [--hermes-profile <name>] [--to project:<slug>] [--dry-run]`
 * (memory-facts II spec §4.4): merge Hermes' memory files into the fact files
 * — `USER.md` → `user.md`, `MEMORY.md` → `memory.md` or, with `--to
 * project:<slug>`, that project's facts file. Merge-only: every entry goes
 * through `appendMemoryFact` with the limits of `memory add`, duplicates are
 * skipped, the first over-limit entry stops its file and the rest is
 * reported; one ledger entry + single-file backup per changed file, so
 * `skill rollback memory/<kind> --entry <id>` restores the pre-import text.
 * The hub-role refusal already happened in cmdMemory. Every flag other than
 * the four of the verb is a usage error (`--project` would otherwise import
 * into `memory.md` while the user meant a project). Per target one report
 * line on stdout plus `  + <fact>` / `  not added: <fact>` lines, and an
 * `error:` line on stderr for a missing source, a limit or a write failure.
 * Exit 0 when everything landed or was a duplicate, else 1 — a dry run
 * predicts the same exit code and writes nothing.
 */
function cmdMemoryImport(io: CliIO, flags: Record<string, string[]>, positionals: string[], home: string): number {
  const usage = MEMORY_IMPORT_USAGE;
  const stray = positionals[2];
  if (stray !== undefined) {
    io.stderr.write(`error: unexpected argument "${stray}" (usage: ${usage})\n`);
    return 1;
  }
  // A boolean flag: a value means parseArgs swallowed the next token (`--from-hermes extra`).
  const fromHermes = flags["from-hermes"]?.[0];
  if (fromHermes === undefined) {
    io.stderr.write(`error: memory import needs --from-hermes (usage: ${usage})\n`);
    return 1;
  }
  if (fromHermes !== "true") {
    io.stderr.write(`error: --from-hermes takes no value (usage: ${usage})\n`);
    return 1;
  }
  const unexpected = unexpectedMemoryFlags(flags, MEMORY_IMPORT_FLAGS);
  if (unexpected !== undefined) {
    io.stderr.write(`error: unexpected --${unexpected} (usage: ${usage})\n`);
    return 1;
  }
  const parsedProfile = parseHermesProfile(flags["hermes-profile"]?.[0]);
  if (parsedProfile.error !== undefined) {
    io.stderr.write(`error: ${parsedProfile.error}\n`);
    return 1;
  }
  let toProject: string | undefined;
  const rawTo = flags.to?.[0];
  if (rawTo !== undefined) {
    const slug = rawTo.startsWith("project:") ? rawTo.slice("project:".length) : "";
    if (slug.length === 0) {
      io.stderr.write(`error: --to takes project:<slug> (usage: ${usage})\n`);
      return 1;
    }
    toProject = slug;
  }
  const { config } = loadConfig(home);
  const parsedProject = parseMemoryProject(toProject, config);
  if (parsedProject.error !== undefined) {
    io.stderr.write(`${parsedProject.error}\n`);
    return 1;
  }
  const dryRun = flags["dry-run"] !== undefined;
  const results = runMemoryImport({
    homeDir: home,
    config,
    sourceDir: hermesMemoriesDir(io.env, parsedProfile.profile),
    ...(toProject === undefined ? {} : { toProject }),
    dryRun,
  });
  let ok = true;
  for (const result of results) {
    io.stdout.write(`${memoryImportLine(result, dryRun)}\n`);
    for (const fact of result.added) io.stdout.write(`  + ${fact}\n`);
    for (const fact of result.notAdded) io.stdout.write(`  not added: ${fact}\n`);
    if (result.status === "missing") {
      io.stderr.write(`error: Hermes memory file not found: ${result.sourcePath}\n`);
      ok = false;
    } else if (result.status === "unreadable") {
      io.stderr.write(`error: cannot read ${result.sourcePath} (check its permissions)\n`);
      ok = false;
    } else if (result.status === "target-unreadable") {
      io.stderr.write(`error: cannot read ${result.path} (check its permissions; nothing was changed)\n`);
      ok = false;
    } else if (result.error !== undefined) {
      io.stderr.write(`error: import into ${result.label} failed: ${result.error}\n`);
      ok = false;
    } else if (result.notAdded.length > 0) {
      const count = result.notAdded.length;
      io.stderr.write(
        `error: ${result.label} is at its limit: ${count} ${count === 1 ? "entry" : "entries"} not imported — ` +
          `run "herald memory consolidate ${memoryConsolidateFix(result.label)}" and import again\n`,
      );
      ok = false;
    }
  }
  return ok ? 0 : 1;
}

/**
 * `herald memory export --to-dir <dir> [--project <slug>] [--force]`
 * (memory-facts II spec §4.4): write the fact files in Hermes' format —
 * `user.md` → `<dir>/USER.md`, `memory.md` → `<dir>/MEMORY.md`, and with
 * `--project` that project's facts file → `<dir>/<slug>/MEMORY.md` — with the
 * entries comment-stripped and joined by `§` lines, ready to be copied into
 * `~/.hermes/memories/` (Hermes has no import command). A file with no
 * entries is not written; an existing target is refused without `--force`
 * (nothing is written when any target exists); a file over Hermes' budget
 * (USER.md 1375, MEMORY.md 2200 chars) gets a `warning:` line with its char
 * count. One line per file on stdout; exit 1 only for a refusal or a write
 * failure. The hub-role refusal already happened in cmdMemory.
 */
function cmdMemoryExport(io: CliIO, flags: Record<string, string[]>, positionals: string[], home: string): number {
  const usage = MEMORY_EXPORT_USAGE;
  const stray = positionals[2];
  if (stray !== undefined) {
    io.stderr.write(`error: unexpected argument "${stray}" (usage: ${usage})\n`);
    return 1;
  }
  const unexpected = unexpectedMemoryFlags(flags, MEMORY_EXPORT_FLAGS);
  if (unexpected !== undefined) {
    io.stderr.write(`error: unexpected --${unexpected} (usage: ${usage})\n`);
    return 1;
  }
  const rawDir = flags["to-dir"]?.[0]?.trim() ?? "";
  if (rawDir.length === 0) {
    io.stderr.write(`error: memory export needs --to-dir <dir> (usage: ${usage})\n`);
    return 1;
  }
  const { config } = loadConfig(home);
  const parsedProject = parseMemoryProject(flags.project?.[0], config);
  if (parsedProject.error !== undefined) {
    io.stderr.write(`${parsedProject.error}\n`);
    return 1;
  }
  const project = parsedProject.project;
  const results = exportMemoryFiles({
    homeDir: home,
    config,
    toDir: expandHome(rawDir, io.env),
    ...(project === undefined ? {} : { project: project.slug }),
    force: flags.force !== undefined,
  });
  let ok = true;
  for (const result of results) {
    const target = path.resolve(result.target);
    switch (result.status) {
      case "exported":
        io.stdout.write(
          `exported ${result.sourceLabel} → ${target} (${result.entries} ${result.entries === 1 ? "entry" : "entries"}, ${result.chars} chars)\n`,
        );
        if (result.overBudget) {
          io.stderr.write(
            `warning: ${target} is ${result.chars} chars, over Hermes' budget of ${result.budget} — ` +
              `shorten ${result.sourceLabel} (herald memory consolidate ${memoryConsolidateFix(result.sourceLabel)}) ` +
              `before copying the file into ~/.hermes/memories/\n`,
          );
        }
        break;
      case "empty":
        io.stdout.write(`nothing to export from ${result.sourceLabel} (${result.reason}) — ${target} not written\n`);
        break;
      case "blocked":
        io.stdout.write(`${result.sourceLabel} → ${target} not written: the export was refused (pass --force to overwrite)\n`);
        break;
      case "exists":
        io.stderr.write(`error: ${target} exists — pass --force to overwrite\n`);
        ok = false;
        break;
      case "error":
        io.stderr.write(`error: export of ${result.sourceLabel} to ${target} failed: ${result.error}\n`);
        ok = false;
        break;
    }
  }
  return ok ? 0 : 1;
}

/** `--file` / `--to` value resolved against the allowed kinds; `error` text on a bad value. */
function parseMemoryKind(
  flag: string,
  value: string | undefined,
  fallback: MemoryFileKind,
  allowed: readonly MemoryFileKind[],
): { kind: MemoryFileKind; error?: undefined } | { kind?: undefined; error: string } {
  if (value === undefined || value.length === 0) return { kind: fallback };
  if (!isMemoryFileKind(value) || !allowed.includes(value)) {
    return { error: `error: unknown --${flag} "${value}" (expected ${allowed.join("|")})` };
  }
  return { kind: value };
}

// ---------------------------------------------------------------------------
// skills commands
// ---------------------------------------------------------------------------

/**
 * `skill import --from <path> [--all] [--force] [--dry-run] [--scope … --project <slug>] [--shorten-description]`
 * (chat-ops spec §9): copy skills from a Hermes skills directory into a hub
 * tier through the bridge — the same redaction / validation / snapshot /
 * ledger path as every other skill write. `--from` defaults to
 * `~/.hermes/skills`, and that path — given or implied — needs `--all`, so a
 * whole Hermes skills tree is never imported by accident. One report line per
 * skill; a real run that imports nothing exits 1 (a dry run never does).
 * `--shorten-description` rewrites a description over 200 characters to the
 * sentences that fit before validation (a dry-run line prints the text).
 */
function cmdSkillImport(io: CliIO, flags: Record<string, string[]>, home: string, config: AppConfig): number {
  const defaultDir = defaultHermesSkillsDir(io.env);
  const rawFrom = flags.from?.[0]?.trim() ?? "";
  const from = rawFrom.length > 0 ? expandHome(rawFrom, io.env) : defaultDir;
  if (flags.all === undefined && path.resolve(from) === path.resolve(defaultDir)) {
    io.stderr.write(`error: --from defaults to ${defaultDir}; pass --all to import every skill found there\n`);
    return 1;
  }
  const scope = resolveWriteScope(io, flags);
  if (scope === null) return 1;
  const projectSlug = scope === "project" ? flags.project?.[0]?.trim() : undefined;
  const dryRun = flags["dry-run"] !== undefined;
  let result: ImportResult;
  try {
    result = importSkills(home, config, {
      from,
      all: flags.all !== undefined,
      force: flags.force !== undefined,
      dryRun,
      scope,
      ...(projectSlug !== undefined ? { projectSlug } : {}),
      secrets: loadRedactionSecrets(home),
      shortenDescription: flags["shorten-description"] !== undefined,
    });
  } catch (err) {
    io.stderr.write(`error: ${errorMessage(err)}\n`);
    return 1;
  }
  if (dryRun) io.stdout.write("Dry run — nothing was written.\n");
  for (const line of result.lines) io.stdout.write(`${formatImportLine(line, dryRun)}\n`);
  io.stdout.write(`${result.imported} imported, ${result.skipped} skipped\n`);
  if (!dryRun && result.imported === 0) {
    io.stderr.write("error: nothing was imported\n");
    return 1;
  }
  return 0;
}

/**
 * `herald skill …`: `list|show|validate|log|proposals list` read from every
 * session; every mutating subcommand (`create|patch|enable|disable|move|
 * export|import|rollback|proposals apply|drop`) refuses to run under a hub role
 * (spec §8 "Roles") before touching anything. The repo tier is discovered from
 * `io.cwd` and only loaded when the selected project keeps `skillsRepo !== "off"`.
 */
async function cmdSkill(
  io: CliIO,
  flags: Record<string, string[]>,
  positionals: string[],
  home: string,
): Promise<number> {
  const sub = positionals[1] ?? "";
  const proposalsSub = sub === "proposals" ? (positionals[2] ?? "") : undefined;
  if (!(SKILL_SUBCOMMANDS as readonly string[]).includes(sub)) {
    io.stderr.write(`error: unknown skill subcommand "${sub}". Known: ${SKILL_SUBCOMMANDS.join(", ")}\n`);
    return 1;
  }
  const mutating = SKILL_WRITE_SUBCOMMANDS.has(sub) || (proposalsSub !== undefined && proposalsSub !== "list" && proposalsSub !== "");
  if (mutating && isHubRole(io.env)) {
    io.stderr.write(`error: skill writes are reserved for the hub session (HERALD_ROLE=${currentRole(io.env)})\n`);
    return 1;
  }
  const { config } = loadConfig(home); // a broken config surfaces through runCli's `error:` line

  if (sub === "proposals") return cmdSkillProposals(io, flags, positionals, home, config);
  if (sub === "import") return cmdSkillImport(io, flags, home, config);
  if (SKILL_WRITE_SUBCOMMANDS.has(sub)) return cmdSkillWrite(io, flags, positionals, home, config, sub);

  if (sub === "log") {
    const linesOrError = parseLinesFlag(flags.lines?.[0]);
    if (typeof linesOrError === "string") {
      io.stderr.write(`error: ${linesOrError}\n`);
      return 1;
    }
    const { entries, corruptLines } = readLedger(home);
    const window = entries.slice(Math.max(0, entries.length - linesOrError));
    if (window.length === 0) {
      io.stdout.write("No skill ledger entries yet.\n");
    } else {
      for (const entry of window) {
        let line = `${new Date(entry.ts * 1000).toISOString()}  ${entry.actor}  ${entry.action}  ${entry.skillId}  ${entry.summary}`;
        if (entry.taskId !== undefined) line += ` [task ${entry.taskId}]`;
        if (entry.backup !== undefined) line += ` [backup ${entry.backup}]`;
        io.stdout.write(`${line}\n`);
      }
    }
    if (corruptLines > 0) io.stdout.write(`(${corruptLines} unreadable line(s) skipped)\n`);
    return 0;
  }

  const project = resolveSkillProject(config, flags, io);
  if (project === null) return 1;

  if (sub === "show") {
    const name = positionals[2];
    if (name === undefined || name.length === 0) {
      io.stderr.write("error: missing skill name (usage: skill show <name>)\n");
      return 1;
    }
    const projectSlug = flags.project?.[0]?.trim();
    const skill = resolveSkill({
      homeDir: home,
      config,
      name,
      ...(projectSlug !== undefined && projectSlug.length > 0 ? { project: projectSlug } : {}),
      cwd: io.cwd,
      env: io.env,
    });
    if (skill === undefined) {
      io.stderr.write(`error: skill "${name}" not found\n`);
      return 1;
    }
    let content: string;
    try {
      content = readFileSync(skill.skillMd, "utf8");
    } catch (err) {
      io.stderr.write(`error: cannot read ${skill.skillMd}: ${errorMessage(err)}\n`);
      return 1;
    }
    io.stdout.write(content);
    if (!content.endsWith("\n")) io.stdout.write("\n");
    io.stdout.write("\n");
    io.stdout.write(`Dir: ${skill.dir}\n`);
    if (skill.files.length > 0) {
      io.stdout.write("Files:\n");
      for (const file of skill.files) io.stdout.write(`${path.join(skill.dir, file)}\n`);
    }
    recordUsage(home, { id: skill.id, type: "view", by: usageActorFromEnv(io.env) });
    return 0;
  }

  // list + validate share one catalog load.
  // Repo tier gate (mirrors resolveSkill, so `list`/`validate` hide repo
  // skills exactly when `show` does): the project tier is the explicit/env
  // project or the one owning cwd; with an explicit --project the cwd's repo
  // tier is only loaded when cwd is inside that project's paths.
  const cwd = io.cwd ?? ".";
  const cwdProject = findProjectByPath(config, cwd);
  const explicitSlug = flags.project?.[0]?.trim();
  const cwdInsideExplicit = explicitSlug === undefined || explicitSlug.length === 0 || cwdProject === project;
  const gateProject = project ?? cwdProject;
  const repoPath = cwdInsideExplicit && (gateProject?.skillsRepo ?? "read") !== "off" ? findRepoRoot(cwd) : undefined;
  const catalog = loadSkillCatalog({
    homeDir: home,
    config,
    ...(project !== null && project !== undefined ? { project } : {}),
    repoPath,
  });

  const scopeRaw = flags.scope?.[0]?.trim();
  let scope: string | undefined;
  if (scopeRaw !== undefined && scopeRaw.length > 0) {
    if (scopeRaw !== "profile" && scopeRaw !== "project" && scopeRaw !== "repo") {
      io.stderr.write(`error: invalid --scope "${scopeRaw}" (expected profile|project|repo)\n`);
      return 1;
    }
    scope = scopeRaw;
  }
  const skills = scope === undefined ? catalog.skills : catalog.skills.filter((skill) => skill.scope === scope);
  const problems =
    scope === undefined ? catalog.problems : catalog.problems.filter((problem) => problemMatchesScope(problem, scope));

  if (sub === "list") {
    if (flags.json !== undefined) {
      printJson(io.stdout, {
        skills: skills.map((skill) => ({
          id: skill.id,
          scope: skill.scope,
          projectSlug: skill.projectSlug,
          name: skill.name,
          description: skill.description,
          dir: skill.dir,
          files: skill.files,
          shadowedBy: skill.shadowedBy,
          disabled: skill.disabled,
        })),
        problems,
      });
      return 0;
    }
    if (skills.length === 0) {
      io.stdout.write("No skills found.\n");
    } else {
      for (const skill of skills) {
        let line = `${skill.scope}\t${skill.name}\t${skill.description}`;
        if (skill.shadowedBy !== null) line += ` [shadowed by ${skill.shadowedBy}]`;
        if (skill.disabled) line += " [disabled]";
        io.stdout.write(`${line}\n`);
      }
    }
    for (const problem of problems) {
      io.stdout.write(`problem: ${skillProblemLine(problem)}\n`);
    }
    return 0;
  }

  // validate: catalog problems + unreadable usage-telemetry lines.
  const validateProblems: SkillValidateProblem[] = [...problems];
  const usage = readUsageEvents(home);
  if (usage.corruptLines > 0) {
    validateProblems.push({
      id: "",
      dir: usageEventsPath(home),
      code: "corrupt_usage_lines",
      message: `${usage.corruptLines} unreadable line(s) in the usage telemetry`,
      fix: "remove the unreadable lines",
    });
  }
  if (flags.json !== undefined) {
    printJson(io.stdout, {
      ok: validateProblems.length === 0,
      skills: skills.map((skill) => skill.id),
      problems: validateProblems,
    });
    return validateProblems.length === 0 ? 0 : 1;
  }
  if (validateProblems.length === 0) {
    io.stdout.write(`OK: ${skills.length} skill(s), no problems\n`);
    return 0;
  }
  for (const problem of validateProblems) {
    io.stdout.write(`${skillProblemLine(problem)}\n`);
  }
  io.stderr.write(`error: ${validateProblems.length} skill problem(s)\n`);
  return 1;
}

// ---------------------------------------------------------------------------
// usage
// ---------------------------------------------------------------------------

async function cmdUsage(io: CliIO, home: string): Promise<number> {
  const values = loadRedactionSecrets(home);
  const run = io.runUsage ?? runAgyUsage;
  let result: LaunchctlResult;
  try {
    result = await run(["usage"]);
  } catch (err) {
    io.stderr.write(
      `error: failed to spawn "agy usage" (${errorMessage(err)}); is the agy CLI installed and on PATH?\n`,
    );
    return 1;
  }
  const stdoutText = redactSecrets(result.stdout, values);
  const stderrText = redactSecrets(result.stderr, values);
  if (stdoutText.length > 0) io.stdout.write(stdoutText.endsWith("\n") ? stdoutText : `${stdoutText}\n`);
  if (result.code !== 0 && stderrText.trim().length > 0) {
    io.stderr.write(stderrText.endsWith("\n") ? stderrText : `${stderrText}\n`);
  }
  return result.code;
}

// ---------------------------------------------------------------------------
// service commands
// ---------------------------------------------------------------------------

async function cmdService(
  io: CliIO,
  flags: Record<string, string[]>,
  positionals: string[],
  home: string,
): Promise<number> {
  const action: string | undefined = positionals[1];
  if (action === undefined || !(SERVICE_ACTIONS as readonly string[]).includes(action)) {
    io.stderr.write(
      `error: unknown service action "${positionals[1] ?? ""}" (expected ${SERVICE_ACTIONS.join("|")})\n`,
    );
    return 1;
  }

  // `--init` names the service manager for every action; without it the
  // platform decides (launchd on macOS, systemd on Linux).
  const init = flags.init?.[0]?.trim() || defaultServiceInit(io.platform ?? process.platform);
  if (!(SERVICE_INITS as readonly string[]).includes(init)) {
    io.stderr.write(`error: --init must be ${SERVICE_INITS.join(" or ")}\n`);
    return 1;
  }

  const osHome = io.env.HOME?.trim();
  if (osHome === undefined || osHome.length === 0) {
    io.stderr.write("error: cannot determine the OS home directory (set $HOME)\n");
    return 1;
  }

  // `--profile` skips config loading (works before init); otherwise the
  // profile comes from config.json (required for install).
  const profileFlag = flags.profile?.[0]?.trim();
  let profile: string;
  if (profileFlag !== undefined && profileFlag.length > 0) {
    profile = profileFlag;
  } else {
    try {
      profile = loadConfig(home).config.profile;
    } catch (err) {
      io.stderr.write(`error: ${errorMessage(err)}\n`);
      return 1;
    }
  }

  // `print` renders what `install` would write and stops: no launchctl, no
  // systemctl, no file, nothing under either home.
  if (action === "print") {
    const command = resolveServiceCommand(io, flags, home);
    if (typeof command === "string") {
      io.stderr.write(`error: ${command}\n`);
      return 1;
    }
    if (init === "systemd") {
      io.stdout.write(
        renderSystemdUnit({
          osHomeDir: osHome,
          hubHomeDir: home,
          profile,
          nodeBinDir: resolveNode24BinDir(),
          extraEnvPaths: resolveServiceExtraPaths(io, osHome, command, flags),
          env: io.env,
          command,
        }),
      );
      return 0;
    }
    io.stdout.write(
      renderLaunchdPlist({
        osHomeDir: osHome,
        hubHomeDir: home,
        profile,
        nodeBinDir: resolveNode24BinDir(),
        extraEnvPaths: resolveServiceExtraPaths(io, osHome, command, flags),
        command,
      }),
    );
    return 0;
  }

  if (init === "systemd") {
    return cmdSystemdService(io, action as SystemdServiceAction, osHome, profile, home, flags);
  }

  // Secrets are redacted from every launchctl byte. They come from .env +
  // daemon.token alone, so redaction keeps working while config.json is
  // broken and before `init` wrote one (`--profile` may be used that early).
  const redactionSecrets = loadRedactionSecrets(home);
  const runLaunchctl = io.runLaunchctl ?? createRedactingLaunchctlRunner(redactionSecrets);

  if (action === "install") {
    const baseCommand = resolveServiceCommand(io, flags, home);
    if (typeof baseCommand === "string") {
      io.stderr.write(`error: ${baseCommand}\n`);
      return 1;
    }
    const useAppLauncher = flags["no-app-launcher"] === undefined && io.runLaunchctl === undefined;
    const platform = (io.platform ?? process.platform) as NodeJS.Platform;
    const launcher = useAppLauncher
      ? ensureMacosLauncherApp({
          osHomeDir: osHome,
          platform,
        })
      : null;
    const command =
      launcher !== null
        ? wrapCommandWithMacosLauncher(baseCommand, launcher.executablePath)
        : baseCommand;
    const result = await installLaunchdService({
      osHomeDir: osHome,
      hubHomeDir: home,
      profile,
      command,
      nodeBinDir: resolveNode24BinDir(),
      extraEnvPaths: resolveServiceExtraPaths(io, osHome, baseCommand, flags),
      ...(launcher !== null
        ? {
            associatedBundleIdentifier: launcher.bundleId,
            processType: "Interactive" as const,
          }
        : {}),
      ...(runLaunchctl !== undefined ? { runLaunchctl } : {}),
    });
    printJson(io.stdout, {
      installed: true,
      label: result.label,
      plistPath: result.plistPath,
      launcherApp: launcher?.appPath ?? null,
      method: result.method,
      plistUnchanged: result.plistUnchanged,
      bootout: result.bootout,
      bootstrap: result.bootstrap,
    });
    return 0;
  }

  if (action === "uninstall") {
    const result = await uninstallLaunchdService({
      osHomeDir: osHome,
      profile,
      ...(runLaunchctl !== undefined ? { runLaunchctl } : {}),
    });
    printJson(io.stdout, {
      uninstalled: true,
      label: result.label,
      plistPath: result.plistPath,
      bootout: result.bootout,
      removed: result.removed,
    });
    return 0;
  }

  // `osHomeDir` lets start/restart bootstrap an unloaded (booted out) agent
  // and lets status report whether the plist is installed.
  if (action === "status") {
    // Distinguishes "installed but stopped (booted out)" from "running": the
    // plist can exist on disk while launchd has no loaded agent for it.
    const state = await readLaunchdServiceState({
      profile,
      osHomeDir: osHome,
      ...(runLaunchctl !== undefined ? { runLaunchctl } : {}),
    });
    printJson(io.stdout, {
      state: serviceStateName(state),
      installed: state.installed,
      loaded: state.loaded,
      running: state.running,
      pid: state.pid,
      lastExitCode: state.lastExitCode,
      plistPath: state.plistPath,
      stdout: state.print.stdout,
      stderr: state.print.stderr,
    });
    return 0;
  }

  const result = await launchctlServiceAction(action as LaunchctlServiceAction, {
    profile,
    osHomeDir: osHome,
    ...(runLaunchctl !== undefined ? { runLaunchctl } : {}),
  });
  printJson(io.stdout, {
    ok: result.code === 0,
    action,
    method: result.method,
    loaded: result.loaded,
    stdout: result.stdout,
    stderr: result.stderr,
  });
  return result.code === 0 ? 0 : 1;
}

/** Every `service` action but `print`: each needs the platform tool. */
type SystemdServiceAction = Exclude<(typeof SERVICE_ACTIONS)[number], "print">;

/**
 * The daemon command `service print` / `install` writes: a standalone
 * executable starts itself, a source install runs `bun run cli.ts`. The
 * executable is `io.bunPath` (process.execPath; `--bun` only names the
 * program of a source install). Returns the error text when a path is missing.
 */
function resolveServiceCommand(io: CliIO, flags: Record<string, string[]>, home: string): ServiceCommand | string {
  const execPath = io.bunPath ?? process.execPath;
  if (detectStandalone(execPath)) return standaloneServiceCommand(execPath, home);
  const bunPath = flags.bun?.[0]?.trim() || io.bunPath;
  if (bunPath === undefined || bunPath.length === 0) {
    return "cannot determine the bun executable (pass --bun <path>)";
  }
  const cliScriptPath = flags.cli?.[0]?.trim() || io.cliScriptPath;
  if (cliScriptPath === undefined || cliScriptPath.length === 0) {
    return "cannot determine the CLI script path (pass --cli <path>)";
  }
  return sourceServiceCommand(bunPath, cliScriptPath, home);
}

/**
 * Resolves extra PATH entries for generated launchd/systemd service files:
 * the `agy` bin directory (from `PATH`, else `~/.local/bin` when `agy` lives
 * there), the `herald` bin directory, the standalone executable's directory,
 * and any `--path` flags, deduplicated in order.
 */
function resolveServiceExtraPaths(
  io: CliIO,
  osHome: string,
  command: ServiceCommand,
  flags: Record<string, string[]>,
): string[] {
  const extra: string[] = [];
  const agyPath = locateOnPath("agy", io.env);
  if (agyPath !== null) {
    extra.push(path.dirname(agyPath));
  } else if (existsSync(path.join(osHome, ".local", "bin", "agy"))) {
    extra.push(path.join(osHome, ".local", "bin"));
  }
  const heraldPath = locateOnPath("herald", io.env);
  if (heraldPath !== null) {
    extra.push(path.dirname(heraldPath));
  }
  if (detectStandalone(command.program)) {
    extra.push(path.dirname(resolveStableExecutablePath(command.program)));
  }
  extra.push(...collectList(flags, "path"));
  return [...new Set(extra.filter((dir) => dir.length > 0))];
}

/**
 * The systemd half of `herald service`: the default on Linux, everywhere
 * with `--init systemd`. The same verbs as the launchd half over a user unit
 * (`~/.config/systemd/user/herald-<profile>.service`, or under
 * `$XDG_CONFIG_HOME`). Every systemctl byte goes through the redacting
 * runner. Without `systemctl` on PATH only `print` works: `install` still
 * writes the unit file (so it can be reviewed or copied to a Linux box) and
 * every action refuses with the unit path and the command to run by hand.
 */
async function cmdSystemdService(
  io: CliIO,
  action: SystemdServiceAction,
  osHome: string,
  profile: string,
  home: string,
  flags: Record<string, string[]>,
): Promise<number> {
  const redactionSecrets = loadRedactionSecrets(home);
  const runSystemctl =
    io.runSystemctl ??
    (locateOnPath("systemctl", io.env) !== null ? createRedactingSystemctlRunner(redactionSecrets) : undefined);
  const unit = systemdUnitName(profile);
  const unitPath = systemdUnitPath(osHome, profile, io.env);
  const refuse = (fix: string): number => {
    io.stderr.write(
      `error: systemctl --user is not available on this machine — the unit file is at ${unitPath}; run: ${fix}\n`,
    );
    return 1;
  };

  if (action === "install") {
    const command = resolveServiceCommand(io, flags, home);
    if (typeof command === "string") {
      io.stderr.write(`error: ${command}\n`);
      return 1;
    }
    const definition: SystemdUnitOptions = {
      osHomeDir: osHome,
      hubHomeDir: home,
      profile,
      nodeBinDir: resolveNode24BinDir(),
      extraEnvPaths: resolveServiceExtraPaths(io, osHome, command, flags),
      env: io.env,
      command,
    };
    if (runSystemctl === undefined) {
      writeSystemdUnit(definition);
      return refuse(`systemctl --user daemon-reload && systemctl --user enable --now ${unit}`);
    }
    const result = await installSystemdService({ ...definition, runSystemctl });
    printJson(io.stdout, {
      installed: true,
      unit: result.unit,
      unitPath: result.unitPath,
      daemonReload: result.daemonReload,
      enable: result.enable,
      restart: result.restart,
    });
    // A daemon that was running keeps its old definition until the restart
    // lands (`enable --now` does not restart an active unit): report it.
    return result.restart !== null && result.restart.code !== 0 ? 1 : 0;
  }

  if (runSystemctl === undefined) {
    return refuse(action === "uninstall" ? `systemctl --user disable --now ${unit}` : `systemctl --user ${action} ${unit}`);
  }

  if (action === "uninstall") {
    const result = await uninstallSystemdService({ osHomeDir: osHome, profile, env: io.env, runSystemctl });
    printJson(io.stdout, {
      uninstalled: true,
      unit: result.unit,
      unitPath: result.unitPath,
      disable: result.disable,
      removed: result.removed,
      daemonReload: result.daemonReload,
    });
    return 0;
  }

  if (action === "status") {
    const state = await readSystemdServiceState({ profile, osHomeDir: osHome, env: io.env, runSystemctl });
    printJson(io.stdout, {
      state: state.state,
      installed: state.installed,
      loaded: state.loaded,
      running: state.running,
      pid: state.pid,
      enabled: state.enabled,
      activeState: state.activeState,
      unitPath: state.unitPath,
      isEnabled: { code: state.isEnabled.code, stdout: state.isEnabled.stdout, stderr: state.isEnabled.stderr },
      isActive: { code: state.isActive.code, stdout: state.isActive.stdout, stderr: state.isActive.stderr },
    });
    return 0;
  }

  const result = await systemctlServiceAction(action, { profile, runSystemctl });
  printJson(io.stdout, {
    ok: result.code === 0,
    action,
    method: result.method,
    loaded: result.loaded,
    stdout: result.stdout,
    stderr: result.stderr,
  });
  return result.code === 0 ? 0 : 1;
}
// ---------------------------------------------------------------------------
// runCli
// ---------------------------------------------------------------------------

/** Flags that take a value everywhere they are used; a missing value is a usage error. */
export const VALUE_FLAGS: ReadonlySet<string> = new Set([
  "home",
  "profile",
  "mode",
  "ws-port",
  "telegram-user",
  "project",
  "template",
  "title",
  "body",
  "workflow",
  "branch",
  "priority",
  "depends-on",
  "question",
  "answer",
  "feedback",
  "feedback-file",
  "path",
  "name",
  "default-branch",
  "workflow-file",
  "group",
  "status",
  "scope",
  "bun",
  "cli",
  "init",
  "lines",
  "task",
  "description",
  "file",
  "heading",
  "to",
  "to-repo",
  "to-dir",
  "with",
  "from",
  "entry",
  "limit",
  "since",
  "transport",
  "command",
  "arg",
  "env",
  "url",
  "header",
  "role",
  "pr",
  "days",
]);

/**
 * Runs one CLI invocation and returns the process exit code. Never reads
 * process.* globals: everything comes from `argv` and `io`.
 */
export async function runCli(argv: string[], io: CliIO): Promise<number> {
  let parsed: ParsedArgs;
  try {
    parsed = parseArgs(argv, { valueFlags: VALUE_FLAGS });
  } catch (err) {
    if (err instanceof ArgError) {
      io.stderr.write(`error: ${err.message}\n`);
      return 1;
    }
    throw err;
  }
  const { flags } = parsed;

  if (flags.version !== undefined) {
    printJson(io.stdout, { name: "antigravity-herald", version: CLI_VERSION });
    return 0;
  }
  if (parsed.positionals.length === 0 || flags.help !== undefined || flags.h !== undefined) {
    io.stdout.write(helpText());
    return 0;
  }

  const command = parsed.positionals[0]!;
  const home = resolveHubHome(io, flags);

  try {
    switch (command) {
      case "init":
        return await cmdInit(io, flags, home);
      case "doctor":
        return await cmdDoctor(io, flags, home);
      case "voice":
        return await cmdVoice(io, parsed.positionals.slice(1), flags, home);
      case "demo":
        return await cmdDemo(io, flags);
      case "quickstart":
        return await cmdQuickstart(io, flags, home);
      case "uninstall":
        return await cmdUninstall(io, flags, home);
      case "update": {
        const res = await checkForUpdate({ currentVersion: CLI_VERSION, fetch: io.fetch, force: true });
        if (res === null) {
          if (flags.json !== undefined) {
            printJson(io.stdout, { ok: false, error: "registry_unreachable" });
          } else {
            io.stderr.write("error: could not reach npm registry to check for updates\n");
          }
          return 1;
        }
        if (flags.json !== undefined) {
          printJson(io.stdout, res);
          return 0;
        }
        if (res.updateAvailable) {
          io.stdout.write(
            [
              `Update available: v${res.current} -> v${res.latest}`,
              "  Upgrade:  herald upgrade",
              "  Homebrew: brew update && brew upgrade domovikfuture/tap/herald",
              "  npm:      npm install -g antigravity-herald@latest",
              "  Then restart your daemon: herald service restart",
              "",
            ].join("\n"),
          );
        } else {
          io.stdout.write(`herald is up to date (v${res.current})\n`);
        }
        return 0;
      }
      case "upgrade": {
        if (isHubRole(io.env)) {
          io.stderr.write(`error: upgrade is reserved for the operator session (HERALD_ROLE=${currentRole(io.env)})\n`);
          return 1;
        }
        const upgradePlatform = io.platform ?? process.platform;
        const upgradeOsHome = io.env.HOME?.trim() ?? "";
        let serviceInstalled: boolean | undefined;
        if (upgradeOsHome.length > 0) {
          let profile: string | null = null;
          try {
            profile = loadConfig(home).config.profile;
          } catch {
            try {
              const raw = JSON.parse(readFileSync(path.join(home, "config.json"), "utf8")) as {
                profile?: unknown;
              };
              if (typeof raw.profile === "string" && raw.profile.trim().length > 0) {
                profile = raw.profile.trim();
              }
            } catch {
              profile = null;
            }
          }
          if (profile !== null) {
            const unitPath =
              defaultServiceInit(upgradePlatform) === "systemd"
                ? systemdUnitPath(upgradeOsHome, profile, io.env)
                : launchAgentPath(upgradeOsHome, profile);
            serviceInstalled = existsSync(unitPath);
          } else {
            serviceInstalled = false;
          }
        }
        const res = await runUpgrade({
          currentVersion: CLI_VERSION,
          targetVersion: flags["target-version"]?.at(-1)?.trim() || undefined,
          execPath: io.bunPath,
          homeDir: flags.home !== undefined ? home : undefined,
          receiptHomeDir: home,
          platform: upgradePlatform,
          dryRun: flags["dry-run"] !== undefined,
          checkOnly: flags.check !== undefined,
          force: flags.force !== undefined,
          noRestart: flags["no-restart"] !== undefined,
          serviceInstalled,
          fetch: io.fetch,
          secrets: loadRedactionSecrets(home),
        });
        if (flags.json !== undefined) {
          printJson(io.stdout, res);
          return res.ok ? 0 : 1;
        }
        if (!res.ok) {
          io.stderr.write(`error: ${res.message}\n`);
          if (res.hint) io.stderr.write(`hint: ${res.hint}\n`);
          return 1;
        }
        io.stdout.write(`${res.message}\n`);
        if (res.plannedCommands && res.status === "dry-run") {
          for (const cmd of res.plannedCommands) {
            io.stdout.write(`  plan: ${cmd.join(" ")}\n`);
          }
        }
        if (res.hint) io.stdout.write(`hint: ${res.hint}\n`);
        return 0;
      }
      case "reload":
        return await cmdReload(io, home);
      case "logs":
        return await cmdLogs(io, flags, home);
      case "daemon":
        await runDaemon({ homeDir: home });
        return 0;
      case "chat":
        return await cmdChat(io, flags, home);
      case "ui":
        return await cmdUi(io, flags, home);
      case "task":
        return await cmdTask(io, flags, parsed.positionals, home);
      case "wave":
        return await cmdWave(io, flags, parsed.positionals, home);
      case "worktree":
        return await cmdWorktree(io, flags, parsed.positionals, home);
      case "project":
        return await cmdProject(io, flags, parsed.positionals, home);
      case "cron":
        return await cmdCron(io, parsed.flags, parsed.positionals, home);
      case "mcp":
        return await cmdMcp(io, parsed.flags, parsed.positionals, home);
      case "permissions":
        return await cmdPermissions(io, parsed.flags, parsed.positionals, home);
      case "send":
        return await cmdSend(io, flags, parsed.positionals, home);
      case "skill":
        return await cmdSkill(io, parsed.flags, parsed.positionals, home);
      case "memory":
        return await cmdMemory(io, parsed.flags, parsed.positionals, home);
      case "search":
        return cmdSearch(io, flags, parsed.positionals, home);
      case "curator":
        return await cmdCurator(io, parsed.flags, parsed.positionals, home);
      case "usage":
        return await cmdUsage(io, home);
      case "stats":
        return cmdStats(io, flags, home);
      case "retro":
        return cmdRetro(io, flags, home);
      case "backup":
        return cmdBackup(io, flags, parsed.positionals, home);
      case "restore":
        return cmdRestore(io, flags, parsed.positionals, home);
      case "webhooks":
        return await cmdWebhooks(io, flags, parsed.positionals, home);
      case "service":
        return await cmdService(io, flags, parsed.positionals, home);
      default:
        io.stderr.write(
          `error: unknown command "${command}" (run "herald --help" for the command list)\n`,
        );
        return 1;
    }
  } catch (err) {
    // ConfigError / CronConfigError are the expected user-facing failures;
    // anything unexpected is reported the same way (error: ... + exit 1).
    io.stderr.write(`error: ${errorMessage(err)}\n`);
    return 1;
  }
}

// ---------------------------------------------------------------------------
// stats
// ---------------------------------------------------------------------------

function formatStatsDuration(sec: number | null): string {
  if (sec === null || !Number.isFinite(sec)) return "n/a";
  if (sec < 60) return `${Math.round(sec)}s`;
  const mins = Math.floor(sec / 60);
  const rem = Math.round(sec % 60);
  if (mins < 60) return rem > 0 ? `${mins}m ${rem}s` : `${mins}m`;
  const hrs = Math.floor(mins / 60);
  const remMins = mins % 60;
  return remMins > 0 ? `${hrs}h ${remMins}m` : `${hrs}h`;
}

function emptyAnalyticsSnapshot(days: number, nowSec: number): AnalyticsSnapshot {
  const todayUtcMs = Date.UTC(
    new Date(nowSec * 1000).getUTCFullYear(),
    new Date(nowSec * 1000).getUTCMonth(),
    new Date(nowSec * 1000).getUTCDate(),
  );
  return {
    days,
    since: Math.floor(todayUtcMs / 1000) - (days - 1) * 86_400,
    totals: {
      total: 0,
      done: 0,
      failed: 0,
      blocked: 0,
      cancelled: 0,
      inProgress: 0,
      ready: 0,
      prCount: 0,
    },
    daily: [],
    waves: { total: 0, completed: 0, active: 0 },
    judge: {
      totalTasksJudged: 0,
      firstPassCount: 0,
      firstPassRatePct: null,
      totalJudgeRounds: 0,
      avgRounds: null,
    },
    durations: { avgTaskSec: null, medianTaskSec: null, sampleCount: 0 },
    approvals: { total: 0, approved: 0, denied: 0, topReasons: [] },
    byProject: [],
    byModel: [],
  };
}

function cmdStats(
  io: CliIO,
  flags: Record<string, string[]>,
  home: string,
): number {
  const rawDays = flags.days?.at(-1);
  let days = 30;
  if (rawDays !== undefined) {
    if (!/^\d+$/.test(rawDays)) {
      io.stderr.write(`error: invalid --days "${rawDays}" (expected integer 1..90)\n`);
      return 1;
    }
    const parsedDays = Number.parseInt(rawDays, 10);
    if (parsedDays < 1 || parsedDays > 90) {
      io.stderr.write(`error: invalid --days "${rawDays}" (expected integer 1..90)\n`);
      return 1;
    }
    days = parsedDays;
  }

  let maxTasksPerDay = 0;
  try {
    maxTasksPerDay = loadConfig(home).config.runtime.maxTasksPerDay;
  } catch {
    // Allow running stats offline even if config.json is absent or incomplete.
  }

  const nowDate = new Date();
  const nowSec = Math.floor(nowDate.getTime() / 1000);
  const startOfDaySec = Math.floor(
    new Date(nowDate.getFullYear(), nowDate.getMonth(), nowDate.getDate()).getTime() / 1000,
  );
  const dbPath = path.join(home, "hub.db");

  let snapshot: AnalyticsSnapshot;
  let startedToday = 0;
  if (existsSync(dbPath)) {
    const db = openDatabase(dbPath);
    try {
      snapshot = getAnalyticsSnapshot(db, { days, now: nowSec });
      startedToday = countTasksStartedSince(db, startOfDaySec);
    } finally {
      db.close();
    }
  } else {
    snapshot = emptyAnalyticsSnapshot(days, nowSec);
  }

  if (flags.json !== undefined) {
    printJson(io.stdout, {
      ...snapshot,
      dailyBudget: { startedToday, maxTasksPerDay },
    });
    return 0;
  }

  const { totals, judge, durations, byProject, byModel } = snapshot;
  io.stdout.write(`Herald stats (last ${days}d):\n`);
  io.stdout.write(
    `  tasks: done=${totals.done}  failed=${totals.failed}  blocked=${totals.blocked}  prs=${totals.prCount}\n`,
  );
  const judgeLine =
    judge.firstPassRatePct !== null
      ? `${judge.firstPassRatePct}% (${judge.firstPassCount}/${judge.totalTasksJudged})`
      : "n/a";
  io.stdout.write(`  judge first-pass: ${judgeLine}\n`);
  io.stdout.write(
    `  duration: avg=${formatStatsDuration(durations.avgTaskSec)}  median=${formatStatsDuration(durations.medianTaskSec)}\n`,
  );
  io.stdout.write(
    `  daily budget: ${startedToday} started today${maxTasksPerDay > 0 ? ` / ${maxTasksPerDay} max` : " (unlimited)"}\n`,
  );
  if (byProject.length > 0) {
    io.stdout.write("  by project:\n");
    for (const row of byProject.slice(0, 10)) {
      io.stdout.write(
        `    ${row.projectSlug}: done=${row.done} failed=${row.failed} blocked=${row.blocked} prs=${row.prCount} avg=${formatStatsDuration(row.avgDurationSec)}\n`,
      );
    }
  }
  if (byModel.length > 0) {
    io.stdout.write("  by model:\n");
    for (const row of byModel.slice(0, 10)) {
      io.stdout.write(
        `    ${row.model}: attempts=${row.attempts} ok=${row.okCount} fail=${row.failCount} avg=${formatStatsDuration(row.avgDurationSec)}\n`,
      );
    }
  }
  return 0;
}

// ---------------------------------------------------------------------------
// retro
// ---------------------------------------------------------------------------

function cmdRetro(
  io: CliIO,
  flags: Record<string, string[]>,
  home: string,
): number {
  const rawDays = flags.days?.at(-1);
  let days = 7;
  if (rawDays !== undefined) {
    if (!/^\d+$/.test(rawDays)) {
      io.stderr.write(`error: invalid --days "${rawDays}" (expected integer 1..90)\n`);
      return 1;
    }
    const parsedDays = Number.parseInt(rawDays, 10);
    if (parsedDays < 1 || parsedDays > 90) {
      io.stderr.write(`error: invalid --days "${rawDays}" (expected integer 1..90)\n`);
      return 1;
    }
    days = parsedDays;
  }

  const nowFn =
    io.now !== undefined
      ? () => {
          const raw = io.now!();
          return raw > 1e11 ? Math.floor(raw / 1000) : Math.floor(raw);
        }
      : undefined;

  const report = analyzeRetro({
    homeDir: home,
    days,
    ...(nowFn !== undefined ? { now: nowFn } : {}),
  });

  if (flags.json !== undefined) {
    printJson(io.stdout, report);
    return 0;
  }

  io.stdout.write(formatRetroReport(report));
  return 0;
}

// ---------------------------------------------------------------------------
// backup / restore (v0.15.0)
// ---------------------------------------------------------------------------

function formatBackupTimestamp(d = new Date()): string {
  const pad = (n: number): string => String(n).padStart(2, "0");
  return `${d.getUTCFullYear()}${pad(d.getUTCMonth() + 1)}${pad(d.getUTCDate())}-${pad(d.getUTCHours())}${pad(d.getUTCMinutes())}${pad(d.getUTCSeconds())}`;
}

function cmdBackup(
  io: CliIO,
  flags: Record<string, string[]>,
  positionals: string[],
  home: string,
): number {
  if (isHubRole(io.env)) {
    io.stderr.write(`error: backup is reserved for the operator session (HERALD_ROLE=${currentRole(io.env)})\n`);
    return 1;
  }
  const bundle = exportHeraldBackup(home);
  const serialized = `${JSON.stringify(bundle, null, 2)}\n`;
  if (flags.stdout !== undefined) {
    io.stdout.write(serialized);
    return 0;
  }
  const cwd = io.cwd ?? process.cwd();
  const safeProfile = bundle.profile.replace(/[^a-z0-9._-]+/gi, "-") || "default";
  const outArg = positionals[1]?.trim();
  const outPath = outArg
    ? path.resolve(cwd, outArg)
    : path.resolve(cwd, `herald-backup-${safeProfile}-${formatBackupTimestamp()}.json`);
  mkdirSync(path.dirname(outPath), { recursive: true });
  writeFileSync(outPath, serialized, { encoding: "utf8", mode: 0o600 });

  if (flags.json !== undefined) {
    printJson(io.stdout, {
      ok: true,
      path: outPath,
      profile: bundle.profile,
      fileCount: Object.keys(bundle.files).length,
      redactedFields: bundle.redactedFields,
    });
    return 0;
  }
  io.stdout.write(
    `Backup written to ${outPath} (${Object.keys(bundle.files).length} file(s), ${bundle.redactedFields.length} redacted field(s)).\n`,
  );
  return 0;
}

function cmdRestore(
  io: CliIO,
  flags: Record<string, string[]>,
  positionals: string[],
  home: string,
): number {
  if (isHubRole(io.env)) {
    io.stderr.write(`error: restore is reserved for the operator session (HERALD_ROLE=${currentRole(io.env)})\n`);
    return 1;
  }
  const fileArg = positionals[1]?.trim();
  if (!fileArg) {
    io.stderr.write("error: missing backup file path (usage: herald restore <file> [--force] [--dry-run] [--json])\n");
    return 1;
  }
  const cwd = io.cwd ?? process.cwd();
  const inPath = path.resolve(cwd, fileArg);
  if (!existsSync(inPath)) {
    io.stderr.write(`error: backup file not found: "${inPath}"\n`);
    return 1;
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(readFileSync(inPath, "utf8"));
  } catch (err) {
    io.stderr.write(`error: invalid backup JSON: ${errorMessage(err)}\n`);
    return 1;
  }
  const result = restoreHeraldBackup(home, parsed, {
    force: flags.force !== undefined,
    dryRun: flags["dry-run"] !== undefined,
  });
  if (!result.ok) {
    if (flags.json !== undefined) {
      printJson(io.stdout, result);
    } else {
      io.stderr.write(`error: ${result.error}\n`);
    }
    return 1;
  }
  if (flags.json !== undefined) {
    printJson(io.stdout, result);
    return 0;
  }
  if (result.dryRun) {
    io.stdout.write(
      `Dry run: would create ${result.wouldCreate.length} file(s), overwrite ${result.wouldOverwrite.length} file(s).\n`,
    );
    return 0;
  }
  io.stdout.write(
    `Restored ${result.created.length} new file(s) and overwritten ${result.overwritten.length} file(s) in ${home}.\n`,
  );
  return 0;
}

// ---------------------------------------------------------------------------
// webhooks
// ---------------------------------------------------------------------------

async function cmdWebhooks(
  io: CliIO,
  flags: Record<string, string[]>,
  positionals: string[],
  home: string,
): Promise<number> {
  const sub = positionals[1];
  if (sub !== "test") {
    io.stderr.write(`error: unknown webhooks subcommand "${sub ?? ""}" (expected test)\n`);
    return 1;
  }
  const { config } = loadConfig(home);
  const envSecrets = loadSecrets(home);
  const slackWebhookUrl =
    config.notifications.slackWebhookUrl ?? (envSecrets.SLACK_WEBHOOK_URL?.trim() || undefined);
  const discordWebhookUrl =
    config.notifications.discordWebhookUrl ?? (envSecrets.DISCORD_WEBHOOK_URL?.trim() || undefined);
  const doFetch = io.fetch ?? fetch;
  const notifier = new WebhookNotifier({
    slackWebhookUrl,
    discordWebhookUrl,
    events: config.notifications.webhookEvents,
    secrets: loadRedactionSecrets(home),
    fetchImpl: (input, init) => doFetch(input, init),
  });
  if (!notifier.enabled) {
    if (flags.json !== undefined) {
      printJson(io.stdout, { ok: false, error: "no_webhooks_configured" });
    } else {
      io.stderr.write(
        "error: no Slack or Discord webhooks configured (set SLACK_WEBHOOK_URL or DISCORD_WEBHOOK_URL in ~/.herald/.env or notifications.slackWebhookUrl/discordWebhookUrl in config.json)\n",
      );
    }
    return 1;
  }
  const result = await notifier.sendTest();
  if (flags.json !== undefined) {
    printJson(io.stdout, result);
    return result.ok ? 0 : 1;
  }
  if (!result.ok) {
    io.stderr.write(`error: webhook test failed: ${result.error}\n`);
    return 1;
  }
  io.stdout.write(`sent test webhook to: ${result.sent.join(", ")}\n`);
  return 0;
}

// ---------------------------------------------------------------------------
// Entry point
// ---------------------------------------------------------------------------

if (import.meta.main) {
  process.exitCode = await runCli(process.argv.slice(2), defaultCliIO());
}
