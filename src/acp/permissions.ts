// Pure permission-policy engine for ACP `session/request_permission` calls.
//
// Maps one incoming tool-call permission request to an allow / deny / ask
// decision according to the hub's guardrails (see spec section 5.4). The module
// performs no I/O and never talks to the agent or the user; the ACP runner
// (src/acp/runner.ts) feeds it wire data and acts on the result.

import * as nodePath from "node:path";
import { realpathSync, lstatSync, readlinkSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { FORCE_PUSH_ANY_PATTERN, type GuardrailsConfig } from "../config";
import { redactSecrets, redactSecretsDeep } from "../redact";

// ---------------------------------------------------------------------------
// Types
// ---------------------------------------------------------------------------

/** The three possible policy outcomes for a permission request. */
export type PermissionDecision = "allow" | "deny" | "ask";

/** Normalised view of one ACP `session/request_permission` tool call. */
export interface PermissionEvalInput {
  /** ACP toolCall.toolCallId; `interaction_*` ids mark Antigravity user questions. */
  toolCallId?: string;
  /** ACP toolCall.name (e.g. "read_file", "run_shell_command"). */
  toolName?: string | null;
  /** ACP toolCall.kind (read|edit|delete|move|search|execute|think|fetch|switch_mode|other). */
  toolKind?: string | null;
  /** ACP toolCall.title. */
  title?: string | null;
  /** ACP toolCall.rawInput (often `{ command: "..." }`). */
  rawInput?: unknown;
  /** Absolute paths from toolCall.locations plus path-like strings found in rawInput. */
  paths?: string[];
}

/** Scope of a human approval decision. */
export type ApprovalScope = "once" | "session" | "always";

/** Safe auto-allow rule derived from an approval request. */
export type PermissionRuleSpec =
  | { kind: "read_path"; path: string }
  | { kind: "command_prefix"; pattern: string; label: string }
  | { kind: "mcp_tool"; key: string }
  | { kind: "tool_name"; name: string };

/** Context the caller adds to the evaluation. */
export interface PermissionEvalContext {
  /** Absolute path of the assigned worktree/hub workspace. */
  workspaceRoot?: string;
  /** Session-scoped rules approved during the current runner session. */
  sessionRules?: ReadonlyArray<PermissionRuleSpec>;
}

/** Result of a policy evaluation, with a human-readable explanation. */
export interface PermissionEvalResult {
  /** The policy decision. */
  decision: PermissionDecision;
  /** Human-readable reason naming the matched pattern or rule. */
  reason: string;
  /** The regex source that fired (deny/ask pattern hits only). */
  matchedPattern?: string;
}

// ---------------------------------------------------------------------------
// Tool-kind classification
// ---------------------------------------------------------------------------

/** Tool kinds that mutate state or run commands. */
const WRITE_TOOL_KINDS = new Set(["edit", "delete", "move", "execute"]);

/** Tool kinds that only inspect state. */
const READ_TOOL_KINDS = new Set(["read", "search"]);

/**
 * Whether an ACP tool kind is a write/execute kind (edit|delete|move|execute).
 * Unknown, null, or undefined kinds are not write kinds.
 */
export function isWriteToolKind(kind: string | null | undefined): boolean {
  return kind !== null && kind !== undefined && WRITE_TOOL_KINDS.has(kind);
}

/**
 * Whether an ACP tool kind is a read kind (read|search).
 * Unknown, null, or undefined kinds are not read kinds.
 */
export function isReadToolKind(kind: string | null | undefined): boolean {
  return kind !== null && kind !== undefined && READ_TOOL_KINDS.has(kind);
}

// ---------------------------------------------------------------------------
// Path helpers
// ---------------------------------------------------------------------------

/**
 * Best-effort canonical path: resolves every symlink that exists on disk.
 * For a path that does not exist yet (a file about to be created) the deepest
 * existing ancestor is canonicalised and the missing tail is re-appended, so
 * `root/new/file.ts` stays "inside" while `root/link-to-etc/passwd` (a symlink
 * pointing outside the worktree) canonicalises to `/etc/passwd`. The real
 * agent reports symlink-resolved paths (`/private/var/...` on macOS), so both
 * sides of every comparison go through this. Never throws.
 */
export function realPathBestEffort(path: string, hops = 40): string {
  try {
    return realpathSync.native(path);
  } catch {
    // Missing path (or a dangling symlink): resolve segment by segment below.
  }
  let current = nodePath.resolve(path);
  const tail: string[] = [];
  while (true) {
    // A dangling symlink (target missing): follow its possibly-relative
    // target manually and canonicalise THAT path, so a link pointing outside
    // the worktree is still reported as outside even if its target is absent.
    try {
      if (hops > 0 && lstatSync(current).isSymbolicLink()) {
        const target = nodePath.resolve(nodePath.dirname(current), readlinkSync(current));
        return realPathBestEffort(nodePath.join(target, ...tail), hops - 1);
      }
    } catch {
      // lstat failed: the segment itself is missing; keep walking up.
    }
    try {
      return nodePath.join(realpathSync.native(current), ...tail);
    } catch {
      // Keep walking up.
    }
    const parent = nodePath.dirname(current);
    if (parent === current) return nodePath.resolve(path);
    tail.unshift(nodePath.basename(current));
    current = parent;
  }
}

/**
 * Whether `path` (absolute) lies inside `workspaceRoot` (absolute).
 * Both sides are resolved with node:path (so trailing slashes and "../"
 * segments are normalised) AND canonicalised through the filesystem, so a
 * symlink inside the worktree that points outside it is reported as outside
 * and a worktree reached through a symlinked directory does not produce
 * spurious "outside" decisions. Equality counts as inside.
 */
export function isPathInsideWorkspace(path: string, workspaceRoot: string): boolean {
  const resolvedPath = realPathBestEffort(nodePath.resolve(path));
  const resolvedRoot = realPathBestEffort(nodePath.resolve(workspaceRoot));
  const rel = nodePath.relative(resolvedRoot, resolvedPath);
  // `..` and `../x` are outside; a mere `..` PREFIX (a sibling named `..x`)
  // is not an escape.
  const parentPrefix = `..${nodePath.sep}`;
  return rel === "" || (rel !== ".." && !rel.startsWith(parentPrefix) && !nodePath.isAbsolute(rel));
}

/**
 * The shell text of a tool call: the first string-valued command-like field of
 * rawInput (`command`, `CommandLine`, `cmd`, `script`), a string rawInput, or
 * the JSON-serialised rawInput as a fallback. Never throws.
 */
export function commandText(input: PermissionEvalInput): string {
  const raw = input.rawInput;
  if (typeof raw === "string") return raw;
  if (Array.isArray(raw) && raw.every((item) => typeof item === "string")) {
    return (raw as string[]).join(" ");
  }
  if (raw !== null && typeof raw === "object") {
    for (const key of ["command", "CommandLine", "cmd", "script"]) {
      const value = (raw as Record<string, unknown>)[key];
      if (typeof value === "string") return value;
      if (Array.isArray(value) && value.every((item) => typeof item === "string")) {
        return (value as string[]).join(" ");
      }
    }
  }
  try {
    return JSON.stringify(raw) ?? "";
  } catch {
    return "";
  }
}

/** Quoted-or-plain shell word used by the directory-target scanners below. */
const SHELL_WORD = `(?:"([^"]*)"|'([^']*)'|((?:\\\\ |[^\\s"'&|;])+))`;
/** One pass over the command text so targets keep their command order. */
const DIR_TARGET_RE = new RegExp(
  `(?:^|[\\s;&|])(?:(?:-C|--git-dir=|--work-tree=|--cwd=)\\s*|cd\\s+)${SHELL_WORD}`,
  "g",
);

/**
 * Directory targets that change where a shell command operates (`git -C`,
 * `--git-dir=`, `--work-tree=`, `cd`) and are NOT absolute: `~`, `~/x`,
 * `../..`, `.`. Absolute targets are already covered by extractPaths; these
 * must be resolved against the workspace root (the agent's cwd) to decide.
 */
export function extractRelativeCommandTargets(input: PermissionEvalInput): string[] {
  const text = commandText(input);
  if (text.length === 0) return [];
  const seen = new Set<string>();
  const out: string[] = [];
  for (const match of text.matchAll(DIR_TARGET_RE)) {
    const target = match[1] ?? match[2] ?? match[3] ?? "";
    if (target.length === 0 || target === "-" || target === "--") continue;
    if (nodePath.isAbsolute(target) || seen.has(target)) continue;
    seen.add(target);
    out.push(target);
  }
  return out;
}

/**
 * Resolves a relative / home-relative directory target to an absolute path
 * against `cwd` (`~` and `~user` go through homedir()). Never throws.
 */
export function resolveCommandTarget(target: string, cwd: string): string {
  if (target === "~") return homedir();
  if (target.startsWith("~/")) return nodePath.join(homedir(), target.slice(2));
  if (target.startsWith("~")) return `/${target}`; // ~user: never inside a worktree
  return nodePath.resolve(cwd, target);
}

/**
 * Absolute path token: a `/` at a token boundary (not a continuation of a
 * relative path such as `src/index.ts`, a `../x` segment, a URL host or a
 * `~`-relative path, which have their own scanners below). Uses Unicode
 * property escapes so non-ASCII folders (e.g. Cyrillic) stay one intact path.
 */
const ABSOLUTE_PATH_RE = /(?<![\p{L}\p{N}_.~/])(\/(?:[\p{L}\p{N}_.\-@+]+\/)*[\p{L}\p{N}_.\-@+]+|\/(?=[\s"'&|;)]|$))/gu;

/** Home-relative path token (`~/x`, `~user/x`): outside every worktree. */
const TILDE_PATH_RE = /(?<![\p{L}\p{N}_.~/])(~(?:[\p{L}\p{N}_.\-@+]+)?(?:\/[\p{L}\p{N}_.\-@+]+)+)/gu;

/** Virtual device sinks that are safe as shell redirection targets during workspace boundary checks. */
const SAFE_DEVICE_PATHS = new Set(["/dev/null"]);

/** UI label and non-path content/query fields omitted when scanning rawInput for filesystem paths. */
const SHELL_LABEL_KEYS = new Set(["toolSummary", "summary", "Summary", "description", "Description"]);
const EXPLICIT_FILE_PATH_KEYS = new Set([
  "Path",
  "path",
  "TargetFile",
  "file_path",
  "filePath",
  "filepath",
  "AbsolutePath",
  "DirectoryPath",
  "SearchPath",
  "TargetDirectory",
  "target_file",
]);
const NON_PATH_CONTENT_KEYS = new Set([
  "content",
  "Content",
  "replacement",
  "Replacement",
  "ReplacementContent",
  "TargetContent",
  "old_string",
  "new_string",
  "oldString",
  "newString",
  "OldString",
  "NewString",
  "old_str",
  "new_str",
  "oldText",
  "newText",
  "patch",
  "diff",
  "text",
  "body",
  "code",
  "Edits",
  "edits",
  "ReplacementChunks",
  "query",
  "Query",
  "pattern",
  "Pattern",
  "regex",
  "Regex",
  "toolSummary",
  "summary",
  "Summary",
  "description",
  "Description",
  "Instruction",
  "instruction",
]);

/**
 * Returns true only when `matchIndex` sits inside a plain relative path token
 * such as `app/\[locale\]/\(auth\)/page.tsx` (starts with a relative segment
 * ending in `/` and contains no shell substitution/wildcard characters).
 */
function isMidRelativePathSegment(scanText: string, matchIndex: number): boolean {
  let start = matchIndex;
  while (start > 0) {
    const ch = scanText[start - 1]!;
    if (/\s/.test(ch) || `"'&|;<>=:,{`.includes(ch)) break;
    start -= 1;
  }
  const prefix = scanText.slice(start, matchIndex);
  if (!prefix.includes("/")) return false;
  if (prefix.includes("$") || prefix.includes("`") || prefix.includes("*")) return false;
  return /^[\p{L}\p{N}_.-]+\//u.test(prefix);
}

/**
 * Blanks out quoted prose flag values on internal `herald task ...` commands
 * (e.g. `--question "... ~/Desktop/foo ..."`), ONLY when the quoted value
 * contains no command substitution (`$(` or backticks).
 */
const HERALD_TASK_PROSE_FLAG_RE =
  /(herald\s+task\s+(?:block|comment|status|show|list|unblock|create|add)\b[^;&|\n]*?)(--(?:question|summary|answer|note|title|body)(?:=|\s+))("(?:\\.|[^"])*"|'[^']*')/gi;

function stripHeraldTaskProseFlags(cmd: string): string {
  return cmd.replace(HERALD_TASK_PROSE_FLAG_RE, (full, prefix: string, flag: string, quoted: string) => {
    if (quoted.includes("$(") || quoted.includes("`")) return full;
    return `${prefix}${flag}""`;
  });
}

/**
 * Blanks out benign `export PATH="$HOME/.nvm/versions/node/<ver>/bin:$PATH"`
 * (or `~/.nvm/...`) prefixes that contain no command substitution, redirects,
 * or chaining operators inside the quotes.
 */
const NVM_PATH_EXPORT_RE =
  /(^|[;&|]\s*)export\s+PATH=(["'])(?:\$HOME|\$\{HOME\}|~)\/\.nvm\/versions\/node\/v?[0-9A-Za-z._-]+\/bin:\$(?:PATH|\{PATH\})\2(?=\s*(?:$|[;&|]))/g;

function stripNvmPathExport(cmd: string): string {
  return cmd.replace(NVM_PATH_EXPORT_RE, "$1");
}

/**
 * Strips non-path UI labels (for shell tools) or source-code/content/query
 * fields (for non-shell tools) before scanning `rawInput` for paths. Never
 * used by `buildHaystack()`, so deny/ask patterns still inspect everything.
 */
function sanitizeRawInputForPathScan(input: PermissionEvalInput): unknown {
  const raw = input.rawInput;
  if (raw === null || typeof raw !== "object" || Array.isArray(raw)) {
    return raw;
  }
  const record = raw as Record<string, unknown>;
  if (isShellLikeTool(input)) {
    const out: Record<string, unknown> = {};
    for (const [key, value] of Object.entries(record)) {
      if (SHELL_LABEL_KEYS.has(key)) continue;
      if (
        typeof value === "string" &&
        (key === "command" || key === "CommandLine" || key === "cmd" || key === "script")
      ) {
        out[key] = stripNvmPathExport(stripHeraldTaskProseFlags(value));
      } else {
        out[key] = value;
      }
    }
    return out;
  }
  const hasExplicitFilePathKey = Object.keys(record).some((key) => EXPLICIT_FILE_PATH_KEYS.has(key));
  const out: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(record)) {
    if (NON_PATH_CONTENT_KEYS.has(key)) continue;
    if (hasExplicitFilePathKey && (key === "target" || key === "Target")) continue;
    out[key] = value;
  }
  return out;
}

/**
 * Extracts the paths relevant for the policy check:
 * - every entry of `input.paths` (toolCall.locations plus caller-supplied ones),
 * - every absolute or `~`-relative path-like token found in the JSON-serialised
 *   rawInput (shell `$IFS` is normalised to whitespace first so `cat$IFS/etc/x`
 *   cannot hide a path; `/x` inside `src/x`, `../x`, Next.js relative route
 *   segments, or a URL is NOT a path),
 * deduplicated in first-seen order. Circular rawInput values are tolerated and
 * contribute no matches.
 */
export function extractPaths(input: PermissionEvalInput): string[] {
  const out: string[] = [];
  const seen = new Set<string>();
  const push = (value: string): void => {
    if (!seen.has(value)) {
      seen.add(value);
      out.push(value);
    }
  };

  for (const p of input.paths ?? []) {
    if (typeof p === "string" && p.length > 0) push(p);
  }

  let serialized = "";
  if (input.rawInput !== undefined && input.rawInput !== null) {
    try {
      serialized = JSON.stringify(sanitizeRawInputForPathScan(input)) ?? "";
    } catch {
      serialized = "";
    }
  }
  if (serialized.length > 0) {
    // `$IFS` expands to whitespace; any other `$VAR`/`${VAR}` becomes `*` so the
    // path that follows it (`$HOME/x`, `${DIR}/etc/y`) is still scanned.
    const scanText = serialized
      .replaceAll("${IFS}", " ")
      .replaceAll("$IFS", " ")
      .replace(/\$\{?\w+\}?/g, "*");
    for (const match of scanText.matchAll(ABSOLUTE_PATH_RE)) {
      if (match.index !== undefined && isMidRelativePathSegment(scanText, match.index)) continue;
      push(match[1]!);
    }
    for (const match of scanText.matchAll(TILDE_PATH_RE)) push(match[1]!);
  }

  return out;
}

// ---------------------------------------------------------------------------
// Pattern matching
// ---------------------------------------------------------------------------

/** Compiles one guardrail pattern with the "i" flag; broken patterns are skipped. */
function compilePattern(pattern: string): RegExp | null {
  try {
    return new RegExp(pattern, "i");
  } catch {
    return null;
  }
}

/**
 * Evasion-aware variant of the haystack. User deny/ask patterns are matched
 * against BOTH the raw haystack and this normalised form (fail-closed: a hit on
 * either wins). Every rewrite below is a no-op for the shell:
 * - JSON-escaped quotes (`\"`) and empty quote pairs (`""`, `''`) vanish:
 *   `--f""orce`, `--f'orce'`, `--f"orce"` all mean `--force`;
 * - a backslash-newline continuation (JSON-escaped as `\\n`) vanishes: a
 *   command split across lines is one command;
 * - a backslash escaping a word character (`--f\\orce`) vanishes;
 * - remaining quote characters and backticks are dropped, so `git "push"`,
 *   `git 'push'` and `` `git push` `` are seen as `git push`.
 * Only used for pattern matching — never for display.
 */
export function normalizeForPatterns(haystack: string): string {
  return haystack
    .replaceAll('\\"', "")
    .replaceAll('""', "")
    .replaceAll("''", "")
    .replaceAll("\\\\\\n", "")
    .replace(/(?<=\w)\\\\(?=\w)/g, "")
    .replace(/(?<=\s)\\+(?=-)|(?<=-)\\+(?=\w)/g, "")
    .replace(/["'`]/g, "");
}

/**
 * Hard floor of destructive/external patterns for `auto` mode. Matches ALWAYS
 * require human approval and NEVER delegate to the AI supervisor.
 */
export const AUTO_REQUIRE_HUMAN_PATTERNS: readonly string[] = [
  FORCE_PUSH_ANY_PATTERN,
  "git\\s+push\\b.*--delete\\b",
  "git\\s+push\\b.*:[^\\s]+",
  "\\bnpm\\s+publish\\b",
  "\\bkubectl\\s+delete\\b",
  "\\bterraform\\s+destroy\\b",
  "(?:^|[\\s;&|])sudo\\s+",
  "\\bchmod\\s+-R\\s+777\\b",
  "\\brm\\s+-[^\\s]*r[^\\s]*f[^\\s]*\\s+(?:/|~|\\$HOME|\\.\\.)",
  "\\brm\\s+-[^\\s]*f[^\\s]*r[^\\s]*\\s+(?:/|~|\\$HOME|\\.\\.)",
  "\\brm\\s+(?:[^\\n]*\\s)?(?:-r|--recursive)\\b[^\\n]*\\s(?:-f|--force)\\b\\s+(?:/|~|\\$HOME|\\.\\.)",
  "\\brm\\s+(?:[^\\n]*\\s)?(?:-f|--force)\\b[^\\n]*\\s(?:-r|--recursive)\\b\\s+(?:/|~|\\$HOME|\\.\\.)",
];

/** Builds the haystack that deny/ask patterns are matched against. */
function buildHaystack(input: PermissionEvalInput): string {
  let serialized = "";
  if (input.rawInput !== undefined && input.rawInput !== null) {
    try {
      serialized = JSON.stringify(input.rawInput) ?? "";
    } catch {
      serialized = "";
    }
  }
  const cmd = hasCommandField(input.rawInput) ? commandText(input) : null;
  return [input.toolName ?? null, input.title ?? null, cmd, serialized, ...(input.paths ?? [])]
    .filter((part) => typeof part === "string" && part.length > 0)
    .join("\n");
}

/**
 * Finds the first pattern from `patterns` matching the haystack, if any. The
 * pattern is tested against the raw haystack first and then against its
 * normalised (quote/continuation-stripped) form, so shell quoting cannot
 * split a forbidden token. The returned string is the pattern source.
 */
function firstPatternMatch(patterns: ReadonlyArray<string>, haystack: string): string | undefined {
  const normalized = normalizeForPatterns(haystack);
  for (const pattern of patterns) {
    const regex = compilePattern(pattern);
    if (regex === null) continue;
    if (regex.test(haystack)) return pattern;
    if (normalized !== haystack && regex.test(normalized)) return pattern;
  }
  return undefined;
}

// ---------------------------------------------------------------------------
// Tool-shape helpers
// ---------------------------------------------------------------------------

/** Tool names that run shell commands regardless of the reported kind. */
const SHELL_TOOL_NAME_RE = /^(run_command|run_shell_command|shell|bash|sh|zsh|exec|terminal|execute_command|execute_shell_command)$/i;

/** Kinds that are known NOT to touch the filesystem or run commands. */
const NON_FILESYSTEM_KINDS = new Set(["fetch", "think", "switch_mode"]);

/** Non-MCP plain tool names that may contain `:` only in unusual payloads. */
const PLAIN_TOOL_NAME_DENYLIST = new Set(["http", "https", "file", "ftp", "ssh", "git"]);

/** Shell chaining, redirection, and substitution operators disallowed in rule suggestions & allow-prefix bypass checks. */
const SHELL_CHAIN_RE = /[;&|<>`]|(?:\$\()|\r|\n/;

/** Executables for which we never suggest a bare `command_prefix` auto-allow rule. */
const UNSAFE_COMMAND_PREFIXES = new Set([
  "sh",
  "bash",
  "zsh",
  "fish",
  "dash",
  "ash",
  "csh",
  "tcsh",
  "ksh",
  "rm",
  "rmdir",
  "sudo",
  "su",
  "doas",
  "eval",
  "exec",
  "curl",
  "wget",
  "dd",
  "chmod",
  "chown",
  "chgrp",
  "mkfs",
  "fdisk",
  "diskutil",
  "find",
  "npx",
  "bunx",
  "make",
  "docker",
  "kubectl",
  "terraform",
  "kill",
  "pkill",
  "killall",
  "nc",
  "netcat",
  "socat",
  "ssh",
  "scp",
  "rsync",
  "sftp",
  "osascript",
  "env",
  "xargs",
  "nohup",
  "screen",
  "tmux",
  "source",
  "python",
  "python2",
  "python3",
  "node",
  "deno",
  "ruby",
  "perl",
  "php",
  "awk",
  "sed",
  "cat",
  "head",
  "tail",
  "less",
  "more",
  "cp",
  "mv",
  "ln",
  "tee",
  "touch",
  "mkdir",
  "open",
  "tar",
  "zip",
  "unzip",
  "vi",
  "vim",
  "nano",
  "emacs",
]);

/** Subcommand allowlists for tools whose bare invocation is too broad or dangerous. */
const SAFE_SUBCOMMANDS_BY_EXE: Record<string, ReadonlySet<string>> = {
  bun: new Set(["test", "run", "build", "check", "lint", "fmt", "typecheck", "info"]),
  npm: new Set(["test", "run", "build", "check", "lint", "typecheck", "ci", "audit", "list", "ls", "info", "view", "outdated"]),
  yarn: new Set(["test", "run", "build", "check", "lint", "typecheck", "audit", "list", "info", "outdated"]),
  pnpm: new Set(["test", "run", "build", "check", "lint", "typecheck", "audit", "list", "ls", "info", "outdated"]),
  git: new Set([
    "status",
    "diff",
    "log",
    "show",
    "branch",
    "tag",
    "stash",
    "fetch",
    "pull",
    "add",
    "commit",
    "blame",
    "rev-parse",
    "ls-files",
    "grep",
    "describe",
    "shortlog",
    "config",
    "remote",
  ]),
};

/** Safe subcommand token pattern (plain identifier, no flags or paths). */
const SAFE_SUBCOMMAND_TOKEN_RE = /^[a-z][a-z0-9_-]*$/i;

/** Executable token pattern (rejects quotes, globs, expansions, redirects). */
const SAFE_EXECUTABLE_TOKEN_RE = /^[a-z0-9._/@+\-]+$/i;

/** Explicit overly broad directory roots we refuse to suggest as `allowedReadPaths`. */
const BROAD_PATH_ROOTS = new Set([
  "/",
  "/Users",
  "/home",
  "/root",
  "/etc",
  "/usr",
  "/var",
  "/private/var",
  "/tmp",
  "/private/tmp",
  "/opt",
  "/System",
  "/Library",
]);

function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

function expandHomePath(filePath: string): string {
  if (filePath === "~") return homedir();
  if (filePath.startsWith("~/")) return nodePath.join(homedir(), filePath.slice(2));
  return filePath;
}

function isBroadPath(absPath: string): boolean {
  const resolved = nodePath.resolve(absPath);
  const canonical = realPathBestEffort(resolved);
  const home = nodePath.resolve(homedir());
  const homeCanonical = realPathBestEffort(home);
  for (const candidate of [resolved, canonical]) {
    if (BROAD_PATH_ROOTS.has(candidate)) return true;
    if (candidate === home || candidate === homeCanonical) return true;
    if (candidate === nodePath.dirname(home) || candidate === nodePath.dirname(homeCanonical)) return true;
  }
  return false;
}

/** Whether a tool call represents a shell/command execution regardless of kind. */
function isShellLikeTool(input: PermissionEvalInput): boolean {
  return (
    input.toolKind === "execute" ||
    hasCommandField(input.rawInput) ||
    SHELL_TOOL_NAME_RE.test(input.toolName ?? "")
  );
}

/** Human-readable single-line label for a PermissionRuleSpec (used across TUI, Web UI, Telegram). */
export function formatPermissionRuleLabel(rule: PermissionRuleSpec): string {
  switch (rule.kind) {
    case "read_path":
      return `read ${rule.path}`;
    case "command_prefix":
      return `cmd ${rule.label}`;
    case "mcp_tool":
      return `mcp ${rule.key}`;
    case "tool_name":
      return `tool ${rule.name}`;
  }
}

/**
 * Extracts normalized MCP identity from a tool call name:
 * - `mcp__<server>__<tool>` -> `{ server, tool, key: "${server}:${tool}" }`
 * - `<server>:<tool>` (no whitespace or `/`, not a plain shell/fs/URI prefix) -> `{ server, tool, key }`
 */
export function extractMcpToolKey(
  input: PermissionEvalInput,
): { server: string; tool: string; key: string } | null {
  const name = typeof input.toolName === "string" ? input.toolName.trim() : "";
  if (name.length === 0) return null;

  if (name.startsWith("mcp__")) {
    const rest = name.slice("mcp__".length);
    const sep = rest.indexOf("__");
    if (sep <= 0 || sep + 2 >= rest.length) return null;
    const server = rest.slice(0, sep);
    const tool = rest.slice(sep + 2);
    if (/\s/.test(server) || /\s/.test(tool) || server.includes("/") || tool.includes("/")) {
      return null;
    }
    return { server, tool, key: `${server}:${tool}` };
  }

  const colon = name.indexOf(":");
  if (colon <= 0 || colon + 1 >= name.length) return null;
  if (name.indexOf(":", colon + 1) !== -1) return null;
  const server = name.slice(0, colon);
  const tool = name.slice(colon + 1);
  if (
    /\s/.test(server) ||
    /\s/.test(tool) ||
    server.includes("/") ||
    tool.includes("/") ||
    server.includes("\\") ||
    tool.includes("\\")
  ) {
    return null;
  }
  const lowerServer = server.toLowerCase();
  if (
    server.length < 2 ||
    SHELL_TOOL_NAME_RE.test(server) ||
    PLAIN_TOOL_NAME_DENYLIST.has(lowerServer)
  ) {
    return null;
  }
  return { server, tool, key: `${server}:${tool}` };
}

/**
 * Checks whether a shell command safely matches any explicit allow regex.
 * Fail-closed against chaining/subshell injection and quote evasion:
 * - Commands containing shell chaining/subshell operators (`;`, `&&`, `||`, `|`, `` ` ``, `$(`, newlines) never auto-match.
 * - Both raw command text and `normalizeForPatterns(cmd)` must match the pattern.
 */
function commandMatchesAllowPatterns(
  patterns: ReadonlyArray<string>,
  input: PermissionEvalInput,
): string | undefined {
  const raw = commandText(input).trim();
  if (raw.length === 0) return undefined;
  if (SHELL_CHAIN_RE.test(raw)) return undefined;
  const normalized = normalizeForPatterns(raw);
  for (const pattern of patterns) {
    const regex = compilePattern(pattern);
    if (regex === null) continue;
    if (regex.test(raw) && regex.test(normalized)) return pattern;
  }
  return undefined;
}

/** Whether `absolutePath` lies inside any entry of `allowedPaths` (symlink-safe, `~/`-expanded). */
function isInsideAllowedReadPath(
  absolutePath: string,
  allowedPaths: ReadonlyArray<string>,
): boolean {
  for (const entry of allowedPaths) {
    const trimmed = entry.trim();
    if (trimmed.length === 0) continue;
    const expanded = expandHomePath(trimmed);
    if (!nodePath.isAbsolute(expanded)) continue;
    if (isPathInsideWorkspace(absolutePath, expanded)) return true;
  }
  return false;
}

/** Derives a safe `command_prefix` rule for a shell command, or null when unsafe. */
function suggestCommandPrefixRule(input: PermissionEvalInput): PermissionRuleSpec | null {
  const raw = commandText(input).trim();
  if (raw.length === 0 || SHELL_CHAIN_RE.test(raw)) return null;
  const tokens = raw.split(/\s+/).filter((token) => token.length > 0);
  if (tokens.length === 0) return null;

  const exe = tokens[0]!;
  if (!SAFE_EXECUTABLE_TOKEN_RE.test(exe)) return null;
  const exeBase = nodePath.basename(exe).toLowerCase();
  if (UNSAFE_COMMAND_PREFIXES.has(exeBase)) return null;

  const gatedSubcommands = SAFE_SUBCOMMANDS_BY_EXE[exeBase];
  const second = tokens[1];
  if (gatedSubcommands !== undefined) {
    if (second === undefined || !SAFE_SUBCOMMAND_TOKEN_RE.test(second)) return null;
    if (!gatedSubcommands.has(second.toLowerCase())) return null;
    const label = `${exe} ${second}`;
    const pattern = `^${escapeRegExp(exe)}\\s+${escapeRegExp(second)}(?:\\s|$)`;
    return { kind: "command_prefix", pattern, label };
  }

  if (second !== undefined && SAFE_SUBCOMMAND_TOKEN_RE.test(second)) {
    const label = `${exe} ${second}`;
    const pattern = `^${escapeRegExp(exe)}\\s+${escapeRegExp(second)}(?:\\s|$)`;
    return { kind: "command_prefix", pattern, label };
  }

  const label = exe;
  const pattern = `^${escapeRegExp(exe)}(?:\\s|$)`;
  return { kind: "command_prefix", pattern, label };
}

/**
 * Derives a safe auto-allow rule suggestion for an `ask` permission request.
 * Never suggests rules for `interaction_*` questions, `deny` decisions, or
 * `requireApprovalPatterns` hits. Returns null when no safe rule applies.
 */
export function suggestRuleForRequest(
  input: PermissionEvalInput,
  evalResult: PermissionEvalResult,
  _context: PermissionEvalContext = {},
): PermissionRuleSpec | null {
  if (typeof input.toolCallId === "string" && input.toolCallId.startsWith("interaction_")) {
    return null;
  }
  if (evalResult.decision !== "ask") return null;
  if (evalResult.matchedPattern !== undefined) return null;

  const mcp = extractMcpToolKey(input);
  if (mcp !== null) {
    return { kind: "mcp_tool", key: mcp.key };
  }

  if (
    evalResult.reason.startsWith("Path outside workspace: ") &&
    !isWriteToolKind(input.toolKind) &&
    !isShellLikeTool(input)
  ) {
    const rawPath = evalResult.reason.slice("Path outside workspace: ".length).trim();
    const expanded = expandHomePath(rawPath);
    if (!nodePath.isAbsolute(expanded)) return null;
    let suggestedDir = expanded;
    try {
      const stats = statSync(expanded);
      suggestedDir = stats.isDirectory() ? expanded : nodePath.dirname(expanded);
    } catch {
      suggestedDir = nodePath.dirname(expanded);
    }
    const normalizedDir = nodePath.resolve(suggestedDir);
    if (isBroadPath(normalizedDir)) return null;
    return { kind: "read_path", path: normalizedDir };
  }

  if (isShellLikeTool(input)) {
    return suggestCommandPrefixRule(input);
  }

  if (
    evalResult.reason.startsWith("Strict mode") &&
    typeof input.toolName === "string" &&
    input.toolName.trim().length > 0
  ) {
    return { kind: "tool_name", name: input.toolName.trim() };
  }

  return null;
}

/** Whether rawInput carries a command-like string field. */
function hasCommandField(rawInput: unknown): boolean {
  if (typeof rawInput === "string") return rawInput.length > 0;
  if (rawInput === null || typeof rawInput !== "object") return false;
  for (const key of ["command", "CommandLine", "cmd", "script"]) {
    const value = (rawInput as Record<string, unknown>)[key];
    if (typeof value === "string" && value.length > 0) return true;
    if (Array.isArray(value) && value.length > 0) return true;
  }
  return false;
}

/**
 * Whether a tool call must respect the workspace boundary. True for write,
 * read and safe tools; for tools that carry a shell command; and for any tool
 * whose kind is missing, empty or "other" (unknown shape → fail-closed). Only
 * the known non-filesystem kinds (fetch/think/switch_mode) without a command
 * field are exempt.
 */
function isBoundaryChecked(input: PermissionEvalInput, safeToolName: boolean): boolean {
  if (isWriteToolKind(input.toolKind) || isReadToolKind(input.toolKind) || safeToolName) return true;
  if (hasCommandField(input.rawInput) || SHELL_TOOL_NAME_RE.test(input.toolName ?? "")) return true;
  const kind = input.toolKind;
  return kind === null || kind === undefined || kind === "" || !NON_FILESYSTEM_KINDS.has(kind);
}

// ---------------------------------------------------------------------------
// Evaluation
// ---------------------------------------------------------------------------

/**
 * Evaluates one permission request against the guardrails. Evaluation order
 * (fail-closed, first hit wins):
 * 0. `interaction_*` tool-call ids are Antigravity user questions and always ask.
 * 1. `denyPatterns` -> deny (ALWAYS wins over all modes, allow lists, mcpPolicy, sessionRules).
 * 2. `requireApprovalPatterns` -> ask (ALWAYS wins over allow lists, mcpPolicy, mode).
 *    In `auto` mode, `AUTO_REQUIRE_HUMAN_PATTERNS` is checked right after and also forces ask.
 * 3. MCP tool policy: explicit `mcpPolicy` `deny` -> deny; sessionRules `mcp_tool` -> allow;
 *    else `mcpPolicy` in order `server:tool` -> `server` -> `*` (`deny` / `ask` / `allow`).
 * 4. Explicit allowed shell commands (`allowCommandPatterns` or sessionRules `command_prefix`) -> allow.
 * 5. Workspace boundary (outside read paths allowed only for non-write read/search tools when
 *    inside `allowedReadPaths` or sessionRules `read_path`, symlink-safe).
 * 6. Mode check (`strict`, `supervised-shell`, or default `workspace` / `auto`).
 */
export function evaluatePermissionRequest(
  input: PermissionEvalInput,
  guardrails: GuardrailsConfig,
  context: PermissionEvalContext = {},
): PermissionEvalResult {
  // 0. Antigravity fixed-choice user questions must reach a human.
  if (typeof input.toolCallId === "string" && input.toolCallId.startsWith("interaction_")) {
    return {
      decision: "ask",
      reason: "Antigravity user question (interaction_*) requires a human answer",
    };
  }

  const haystack = buildHaystack(input);

  // 1. Deny guardrails are evaluated first and win over everything.
  const denyHit = firstPatternMatch(guardrails.denyPatterns, haystack);
  if (denyHit !== undefined) {
    return { decision: "deny", reason: `Denied by guardrail pattern ${denyHit}`, matchedPattern: denyHit };
  }

  // 2. Approval guardrails force a human decision.
  const askHit = firstPatternMatch(guardrails.requireApprovalPatterns, haystack);
  if (askHit !== undefined) {
    return { decision: "ask", reason: `Requires approval (pattern ${askHit})`, matchedPattern: askHit };
  }

  // 2b. In auto mode, hard-floor destructive/external patterns ALWAYS require a human.
  if (guardrails.mode === "auto") {
    const autoHit = firstPatternMatch(AUTO_REQUIRE_HUMAN_PATTERNS, haystack);
    if (autoHit !== undefined) {
      return {
        decision: "ask",
        reason: `Requires human approval (destructive/external pattern ${autoHit})`,
        matchedPattern: autoHit,
      };
    }
  }

  const sessionRules = context.sessionRules ?? [];
  const mcpPolicy = guardrails.mcpPolicy ?? {};
  const allowedReadPaths = [
    ...(guardrails.allowedReadPaths ?? []),
    ...sessionRules
      .filter((rule): rule is Extract<PermissionRuleSpec, { kind: "read_path" }> => rule.kind === "read_path")
      .map((rule) => rule.path),
  ];
  const allowCommandPatterns = [
    ...(guardrails.allowCommandPatterns ?? []),
    ...sessionRules
      .filter((rule): rule is Extract<PermissionRuleSpec, { kind: "command_prefix" }> => rule.kind === "command_prefix")
      .map((rule) => rule.pattern),
  ];

  // 3. MCP tool policy (after denyPatterns & requireApprovalPatterns).
  const mcp = extractMcpToolKey(input);
  if (mcp !== null) {
    const matchedKey =
      Object.prototype.hasOwnProperty.call(mcpPolicy, mcp.key)
        ? mcp.key
        : Object.prototype.hasOwnProperty.call(mcpPolicy, mcp.server)
          ? mcp.server
          : Object.prototype.hasOwnProperty.call(mcpPolicy, "*")
            ? "*"
            : null;
    const configuredDecision = matchedKey !== null ? mcpPolicy[matchedKey] : undefined;
    if (configuredDecision === "deny") {
      return { decision: "deny", reason: `Denied by MCP policy (${matchedKey})` };
    }
    const sessionMcpMatch = sessionRules.some(
      (rule) => rule.kind === "mcp_tool" && rule.key === mcp.key,
    );
    if (sessionMcpMatch) {
      return { decision: "allow", reason: `Allowed MCP tool ${mcp.key} for session` };
    }
    if (configuredDecision === "ask") {
      return { decision: "ask", reason: `MCP policy requires approval (${matchedKey})` };
    }
    if (configuredDecision === "allow") {
      return { decision: "allow", reason: `Allowed by MCP policy (${matchedKey})` };
    }
  }

  const shellLike = isShellLikeTool(input);

  // 4. Explicit allowed commands (still AFTER denyPatterns & requireApprovalPatterns).
  if (shellLike && allowCommandPatterns.length > 0) {
    const allowedCmdPattern = commandMatchesAllowPatterns(allowCommandPatterns, input);
    if (allowedCmdPattern !== undefined) {
      return {
        decision: "allow",
        reason: `Allowed command pattern ${allowedCmdPattern}`,
      };
    }
  }

  const paths = extractPaths(input);
  const safeToolName =
    typeof input.toolName === "string" && guardrails.autoAllowSafeTools.includes(input.toolName);
  const root = typeof context.workspaceRoot === "string" && context.workspaceRoot.length > 0
    ? context.workspaceRoot
    : null;
  const canUseAllowedReadPaths =
    !isWriteToolKind(input.toolKind) &&
    !shellLike &&
    (isReadToolKind(input.toolKind) || safeToolName);

  // 5. Reads, writes and commands outside the workspace must be approved by a
  //    human, unless the tool is a non-write read/search tool and the path
  //    lies inside an explicit allowedReadPaths / session read_path entry.
  if (root !== null && isBoundaryChecked(input, safeToolName)) {
    for (const p of paths) {
      const absolute = p.startsWith("~") ? resolveCommandTarget(p, root) : p;
      if (SAFE_DEVICE_PATHS.has(absolute)) continue;
      if (nodePath.isAbsolute(absolute) && !isPathInsideWorkspace(absolute, root)) {
        if (canUseAllowedReadPaths && isInsideAllowedReadPath(absolute, allowedReadPaths)) {
          continue;
        }
        return { decision: "ask", reason: `Path outside workspace: ${p}` };
      }
    }
    for (const target of extractRelativeCommandTargets(input)) {
      const absolute = resolveCommandTarget(target, root);
      if (!isPathInsideWorkspace(absolute, root)) {
        return { decision: "ask", reason: `Command targets a directory outside workspace: ${target}` };
      }
    }
  }

  // 6. Mode check.
  const mode = guardrails.mode ?? "workspace";
  const toolLabel = typeof input.toolName === "string" && input.toolName.length > 0
    ? input.toolName
    : (input.toolKind ?? "tool");
  const sessionToolMatch =
    typeof input.toolName === "string" &&
    sessionRules.some((rule) => rule.kind === "tool_name" && rule.name === input.toolName);

  if (mode === "strict") {
    if (isReadToolKind(input.toolKind) || safeToolName) {
      if (guardrails.autoAllowReadInsideWorkspace) {
        return { decision: "allow", reason: `Safe read tool ${toolLabel} inside workspace` };
      }
      if (sessionToolMatch) {
        return { decision: "allow", reason: `Allowed tool ${toolLabel} for session` };
      }
      return {
        decision: "ask",
        reason: "Read tools require approval (autoAllowReadInsideWorkspace=false)",
      };
    }
    if (sessionToolMatch) {
      return { decision: "allow", reason: `Allowed tool ${toolLabel} for session` };
    }
    if (shellLike) {
      return { decision: "ask", reason: `Strict mode requires approval for command (${toolLabel})` };
    }
    return { decision: "ask", reason: `Strict mode requires approval for tool ${toolLabel}` };
  }

  if (mode === "supervised-shell") {
    if (shellLike) {
      return { decision: "ask", reason: `Supervised-shell mode requires approval for command (${toolLabel})` };
    }
    if (isReadToolKind(input.toolKind) && !guardrails.autoAllowReadInsideWorkspace && !sessionToolMatch) {
      return {
        decision: "ask",
        reason: "Read tools require approval (autoAllowReadInsideWorkspace=false)",
      };
    }
    return { decision: "allow", reason: `Allowed ${toolLabel} inside workspace (supervised-shell)` };
  }

  // Default "workspace" mode: exact existing behavior.
  if (isReadToolKind(input.toolKind) || safeToolName) {
    if (guardrails.autoAllowReadInsideWorkspace) {
      return { decision: "allow", reason: `Safe read tool ${toolLabel} inside workspace` };
    }
    if (isReadToolKind(input.toolKind)) {
      if (sessionToolMatch) {
        return { decision: "allow", reason: `Allowed tool ${toolLabel} for session` };
      }
      return {
        decision: "ask",
        reason: "Read tools require approval (autoAllowReadInsideWorkspace=false)",
      };
    }
  }

  return { decision: "allow", reason: "No guardrail pattern matched; tool runs inside the workspace" };
}

/**
 * Strict read-only permission policy for code-review runners (e.g. judge).
 * Never returns `"ask"`: allows ONLY non-write read/search/safe-read tools
 * inside `context.workspaceRoot` that do not match `denyPatterns`; denies all
 * shell commands, writes, edits, moves, deletes, user questions, and paths
 * outside the workspace.
 */
export function evaluateReadOnlyPermission(
  input: PermissionEvalInput,
  guardrails: GuardrailsConfig,
  context: PermissionEvalContext = {},
): PermissionEvalResult {
  if (typeof input.toolCallId === "string" && input.toolCallId.startsWith("interaction_")) {
    return { decision: "deny", reason: "Denied by runner permission policy (read_only)" };
  }
  const haystack = buildHaystack(input);
  const denyHit = firstPatternMatch(guardrails.denyPatterns, haystack);
  if (denyHit !== undefined) {
    return { decision: "deny", reason: `Denied by guardrail pattern ${denyHit}`, matchedPattern: denyHit };
  }
  if (isShellLikeTool(input) || isWriteToolKind(input.toolKind)) {
    return { decision: "deny", reason: "Denied by runner permission policy (read_only)" };
  }
  const safeToolName =
    typeof input.toolName === "string" && guardrails.autoAllowSafeTools.includes(input.toolName);
  if (!isReadToolKind(input.toolKind) && !safeToolName) {
    return { decision: "deny", reason: "Denied by runner permission policy (read_only)" };
  }
  const root =
    typeof context.workspaceRoot === "string" && context.workspaceRoot.length > 0
      ? context.workspaceRoot
      : null;
  if (root !== null) {
    for (const p of extractPaths(input)) {
      const absolute = p.startsWith("~") ? resolveCommandTarget(p, root) : p;
      if (SAFE_DEVICE_PATHS.has(absolute)) continue;
      if (nodePath.isAbsolute(absolute) && !isPathInsideWorkspace(absolute, root)) {
        return { decision: "deny", reason: `Path outside workspace (read_only): ${p}` };
      }
    }
  }
  const toolLabel =
    typeof input.toolName === "string" && input.toolName.length > 0
      ? input.toolName
      : (input.toolKind ?? "tool");
  return { decision: "allow", reason: `Allowed read-only tool ${toolLabel} inside workspace` };
}

/**
 * Whether an `ask` permission request may be delegated to the AI supervisor
 * in `auto` mode. Returns false for non-`auto` modes, non-`ask` decisions,
 * `interaction_*` user questions, any hit carrying `matchedPattern`, and any
 * match against `denyPatterns`, `requireApprovalPatterns`, or
 * `AUTO_REQUIRE_HUMAN_PATTERNS`.
 */
export function isSupervisorEligible(
  input: PermissionEvalInput,
  evalResult: PermissionEvalResult,
  guardrails: GuardrailsConfig,
): boolean {
  if (guardrails.mode !== "auto") return false;
  if (evalResult.decision !== "ask") return false;
  if (typeof input.toolCallId === "string" && input.toolCallId.startsWith("interaction_")) {
    return false;
  }
  if (evalResult.matchedPattern !== undefined) return false;
  const haystack = buildHaystack(input);
  if (firstPatternMatch(guardrails.denyPatterns, haystack) !== undefined) return false;
  if (firstPatternMatch(guardrails.requireApprovalPatterns, haystack) !== undefined) return false;
  if (firstPatternMatch(AUTO_REQUIRE_HUMAN_PATTERNS, haystack) !== undefined) return false;
  return true;
}

// ---------------------------------------------------------------------------
// Option selection
// ---------------------------------------------------------------------------

/**
 * Picks the option id to send back for an auto-resolved decision.
 * "allow" prefers allow_once, then allow_always, then any kind starting with
 * "allow"; "deny" prefers reject_once, then reject_always, then any kind
 * starting with "reject". Returns null when no option matches, which callers
 * must translate into a `cancelled` outcome.
 */
export function pickPermissionOption(
  options: ReadonlyArray<{ optionId: string; kind: string }>,
  decision: "allow" | "deny",
): string | null {
  const prefix = decision === "allow" ? "allow" : "reject";
  const preferredKinds = decision === "allow" ? ["allow_once", "allow_always"] : ["reject_once", "reject_always"];
  for (const kind of preferredKinds) {
    const hit = options.find((option) => option.kind === kind);
    if (hit) return hit.optionId;
  }
  const fallback = options.find((option) => option.kind.startsWith(prefix));
  return fallback ? fallback.optionId : null;
}

// ---------------------------------------------------------------------------
// Preview formatting
// ---------------------------------------------------------------------------

/**
 * Builds a single human-readable preview block for a permission request:
 * title line, pretty-printed rawInput, and a paths line. Secrets are redacted
 * on every string leaf BEFORE serialisation (JSON escaping cannot hide them;
 * see redactSecretsDeep) and once more on the joined block; the result is
 * then hard-truncated to `maxLength` characters, appending a visible
 * truncation marker when cut.
 */
export function formatPermissionPreview(
  input: PermissionEvalInput,
  secretValues: string[] = [],
  maxLength = 2000,
): string {
  const header = input.title ?? input.toolName ?? "tool";
  let serialized = "";
  if (input.rawInput !== undefined && input.rawInput !== null) {
    try {
      serialized = JSON.stringify(redactSecretsDeep(input.rawInput, secretValues), null, 2) ?? "";
    } catch {
      serialized = "";
    }
  }
  const paths = extractPaths(input);
  const parts = [header, serialized.length > 0 ? serialized : "(no input)"];
  if (paths.length > 0) {
    parts.push(`paths: ${paths.join(", ")}`);
  }
  const redacted = redactSecrets(parts.join("\n"), secretValues);
  if (redacted.length <= maxLength) return redacted;
  return `${redacted.slice(0, maxLength)}… [truncated]`;
}
