// Pure permission-policy engine for ACP `session/request_permission` calls.
//
// Maps one incoming tool-call permission request to an allow / deny / ask
// decision according to the hub's guardrails (see spec section 5.4). The module
// performs no I/O and never talks to the agent or the user; the ACP runner
// (src/acp/runner.ts) feeds it wire data and acts on the result.

import * as nodePath from "node:path";
import { realpathSync, lstatSync, readlinkSync, statSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { fileURLToPath } from "node:url";
import {
  DESTRUCTIVE_RM_RF_PATTERN,
  DESTRUCTIVE_RM_TARGET,
  FORCE_PUSH_ANY_PATTERN,
  RM_ARGS_GAP,
  type GuardrailsConfig,
  type ProjectConfig,
} from "../config";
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
  | { kind: "read_path"; path: string; sessionOnly?: true }
  | { kind: "command_prefix"; pattern: string; label: string; sessionOnly?: true }
  | { kind: "mcp_tool"; key: string; sessionOnly?: true }
  | { kind: "tool_name"; name: string; sessionOnly?: true };

/** Context the caller adds to the evaluation. */
export interface PermissionEvalContext {
  /** Absolute path of the assigned worktree/hub workspace. */
  workspaceRoot?: string;
  /** Registered project roots (from `config.projects[].paths`); used by `auto` mode fast-path only. */
  projectPaths?: ReadonlyArray<string>;
  /**
   * Read-only sibling project roots and shared parent umbrella directory for
   * projects belonging to the same `group`. Always read-only outside `auto`
   * mode (never bypassing hard-floor secret protections), and included in
   * `auto` mode fast-path read/inspection scope.
   */
  groupReadPaths?: ReadonlyArray<string>;
  /** Extra allowed temp/scratch roots for `auto` mode (defaults include os.tmpdir(), /tmp, /private/tmp, agent scratch dirs). */
  scratchPaths?: ReadonlyArray<string>;
  /** Hub home directory (e.g. `~/.herald`) used for guardrail self-protection (`config.json`, `daemon.token`, `hub.db`). */
  hubHomeDir?: string;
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

/** File-mutation tool kinds (write/edit/delete/move — excludes shell `execute`). */
const FILE_WRITE_TOOL_KINDS = new Set(["edit", "delete", "move"]);

/** Tool names that mutate files directly (used when `toolKind` is omitted or `"other"`). */
const FILE_WRITE_TOOL_NAME_RE =
  /^(?:write_file|write_to_file|edit_file|replace_file_content|multi_replace_file_content|create_file|update_file|patch_file|apply_patch|delete_file|remove_file|move_file|rename_file|copy_file|write|edit|multiedit|notebook_?edit|str_replace_editor|str_replace_based_edit_tool)$/i;

/** Tool names where `target` / `from` / `to` represent filesystem paths rather than code snippets. */
const MOVE_TOOL_NAME_RE = /^(?:move_file|rename_file|copy_file|move|rename|copy)$/i;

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
  if (!isShellLikeTool(input) && (isFileWriteTool(input) || isReadToolKind(input.toolKind))) {
    return [];
  }
  const text = sanitizedCommandTextForTargetScan(input);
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

/** Non-executable descriptive metadata keys omitted on shell tool rawInput when a concrete command field is present. */
const SHELL_LABEL_KEYS = new Set([
  "toolSummary",
  "summary",
  "Summary",
  "description",
  "Description",
  "explanation",
  "Explanation",
]);

/** Shell command keys checked when deciding whether rawInput carries a concrete executable command. */
const COMMAND_FIELD_KEYS = ["command", "CommandLine", "cmd", "script"] as const;

/** True when a rawInput record carries a non-empty string or string-array command field. */
function hasConcreteCommandField(record: Record<string, unknown>): boolean {
  for (const key of COMMAND_FIELD_KEYS) {
    const value = record[key];
    if (typeof value === "string" && value.trim().length > 0) return true;
    if (
      Array.isArray(value) &&
      value.length > 0 &&
      value.every((item) => typeof item === "string") &&
      value.some((item) => item.trim().length > 0)
    ) {
      return true;
    }
  }
  return false;
}

/**
 * Known file-target path keys on `rawInput` for file-write/edit/delete/move tools.
 * Code-body keys (`Content`, `Target`, `Replacement`, `Edits`, `old_string`,
 * `new_string`, `oldText`, `newText`, `patch`, `diff`, `text`, etc.) are
 * intentionally excluded so code strings inside edited files are never mistaken
 * for out-of-workspace filesystem targets.
 */
const FILE_WRITE_PATH_KEYS = new Set([
  "Path",
  "path",
  "paths",
  "Paths",
  "file_path",
  "filePath",
  "filepath",
  "FilePath",
  "file_paths",
  "filePaths",
  "AbsolutePath",
  "absolutePath",
  "absolute_path",
  "TargetFile",
  "targetFile",
  "target_file",
  "TargetPath",
  "targetPath",
  "target_path",
  "TargetDirectory",
  "targetDirectory",
  "target_directory",
  "DirectoryPath",
  "directoryPath",
  "directory_path",
  "notebook_path",
  "notebookPath",
  "NotebookPath",
  "file",
  "File",
  "files",
  "Files",
  "filename",
  "fileName",
  "file_name",
  "FileName",
  "source",
  "Source",
  "source_path",
  "sourcePath",
  "SourcePath",
  "destination",
  "Destination",
  "destination_path",
  "destinationPath",
  "DestinationPath",
  "old_path",
  "oldPath",
  "OldPath",
  "new_path",
  "newPath",
  "NewPath",
]);

/** Extra path keys only recognized on move/rename/copy tools (never on code-edit tools). */
const MOVE_EXTRA_PATH_KEYS = new Set(["target", "Target", "src", "dest", "Dest", "from", "to"]);

const EXPLICIT_FILE_PATH_KEYS = new Set([
  ...FILE_WRITE_PATH_KEYS,
  "SearchPath",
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

interface ShellToken {
  text: string;
  start: number;
  end: number;
}

const SHELL_SEPARATOR_CHARS = new Set(["\n", ";", "&", "|", "(", ")"]);
const ENV_ASSIGNMENT_RE = /^[A-Za-z_][A-Za-z0-9_]*=/;
const GIT_GLOBAL_VALUE_FLAGS = new Set([
  "-C",
  "-c",
  "--git-dir",
  "--work-tree",
  "--namespace",
  "--super-prefix",
  "--config-env",
  "--attr-source",
]);
const GIT_GLOBAL_BOOL_FLAGS = new Set([
  "-p",
  "-P",
  "--paginate",
  "--no-pager",
  "--bare",
  "--no-replace-objects",
  "--literal-pathspecs",
  "--glob-pathspecs",
  "--noglob-pathspecs",
  "--icase-pathspecs",
  "--no-optional-locks",
  "--no-advice",
  "--no-lazy-fetch",
]);
const GIT_GLOBAL_EQ_PREFIXES = [
  "--git-dir=",
  "--work-tree=",
  "--namespace=",
  "--super-prefix=",
  "--config-env=",
  "--exec-path=",
  "--list-cmds=",
  "--attr-source=",
];
const GIT_COMMIT_SHORT_VALUE_FLAGS = new Set(["F", "t", "c", "C"]);
const GIT_COMMIT_LONG_VALUE_FLAGS = new Set([
  "--file",
  "--template",
  "--reedit-message",
  "--reuse-message",
  "--fixup",
  "--squash",
  "--author",
  "--date",
  "--cleanup",
  "--untracked-files",
  "--trailer",
  "--pathspec-from-file",
]);

/** Splits shell command text into per-command token arrays with exact offsets. */
function tokenizeShellSegments(cmd: string): ShellToken[][] {
  const segments: ShellToken[][] = [];
  let current: ShellToken[] = [];
  let i = 0;

  while (i < cmd.length) {
    const ch = cmd[i]!;
    if (ch === " " || ch === "\t" || ch === "\r" || ch === "\f" || ch === "\v") {
      i += 1;
      continue;
    }
    if (SHELL_SEPARATOR_CHARS.has(ch)) {
      if (current.length > 0) {
        segments.push(current);
        current = [];
      }
      if ((ch === "&" || ch === "|") && cmd[i + 1] === ch) {
        i += 2;
      } else {
        i += 1;
      }
      continue;
    }
    if (ch === "#") {
      // Comment runs to end of line; do not parse prose inside it as commands.
      while (i < cmd.length && cmd[i] !== "\n") i += 1;
      continue;
    }

    const start = i;
    while (i < cmd.length) {
      const c = cmd[i]!;
      if (
        c === " " ||
        c === "\t" ||
        c === "\r" ||
        c === "\f" ||
        c === "\v" ||
        SHELL_SEPARATOR_CHARS.has(c)
      ) {
        break;
      }
      if (c === "\\") {
        i += i + 1 < cmd.length ? 2 : 1;
      } else if (c === "'") {
        i += 1;
        while (i < cmd.length && cmd[i] !== "'") i += 1;
        if (i < cmd.length) i += 1;
      } else if (c === '"') {
        if (cmd.startsWith('"$(', i)) {
          const hdEnd = scanSafeHeredocCatSub(cmd, i);
          if (hdEnd !== -1) {
            i = hdEnd;
            continue;
          }
        }
        i += 1;
        while (i < cmd.length) {
          if (cmd[i] === "\\" && i + 1 < cmd.length) {
            i += 2;
            continue;
          }
          if (cmd[i] === '"') {
            i += 1;
            break;
          }
          i += 1;
        }
      } else {
        i += 1;
      }
    }
    current.push({ text: cmd.slice(start, i), start, end: i });
  }
  if (current.length > 0) segments.push(current);
  return segments;
}

/**
 * Recognizes a pure double-quoted heredoc command substitution of the form
 * `"$(cat <<'EOF'\n<literal prose>\nEOF\n)"` (also `<<-'EOF'`, `<<"EOF"`,
 * `<<\EOF`, or unquoted `<<EOF` when the body contains no `$(` or backticks).
 * Returns the exclusive end index right after `)"`, or -1 if malformed or unsafe.
 * Fail-closed: rejects any extra tokens on the header line or between the
 * closing delimiter and `)"`.
 */
function scanSafeHeredocCatSub(cmd: string, start: number): number {
  if (!cmd.startsWith('"$(', start)) return -1;
  const headerSlice = cmd.slice(start);
  const headerMatch = /^"\$\([ \t]*cat[ \t]+<<(-?)[ \t]*(?:'([A-Za-z_][A-Za-z0-9_-]*)'|"([A-Za-z_][A-Za-z0-9_-]*)"|\\([A-Za-z_][A-Za-z0-9_-]*)|([A-Za-z_][A-Za-z0-9_-]*))[ \t]*\r?\n/.exec(
    headerSlice,
  );
  if (!headerMatch) return -1;

  const stripTabs = headerMatch[1] === "-";
  const quotedDelim = headerMatch[2] ?? headerMatch[3] ?? headerMatch[4];
  const unquotedDelim = headerMatch[5];
  const delimiter = quotedDelim ?? unquotedDelim;
  if (!delimiter) return -1;
  const isQuotedDelim = quotedDelim !== undefined;

  let pos = start + headerMatch[0].length;
  const bodyStart = pos;
  let bodyEnd = -1;
  let afterClosingLine = -1;

  while (pos < cmd.length) {
    const nl = cmd.indexOf("\n", pos);
    const lineEnd = nl === -1 ? cmd.length : nl;
    const rawLine = cmd.slice(pos, lineEnd).replace(/\r$/, "");
    const candidate = stripTabs ? rawLine.replace(/^\t+/, "") : rawLine;
    if (candidate === delimiter) {
      bodyEnd = pos;
      afterClosingLine = nl === -1 ? cmd.length : nl + 1;
      break;
    }
    if (nl === -1) break;
    pos = nl + 1;
  }
  if (bodyEnd === -1 || afterClosingLine === -1) return -1;

  if (!isQuotedDelim) {
    const body = cmd.slice(bodyStart, bodyEnd);
    if (body.includes("$(") || body.includes("`")) return -1;
  }

  let tail = afterClosingLine;
  while (tail < cmd.length && (cmd[tail] === " " || cmd[tail] === "\t" || cmd[tail] === "\r" || cmd[tail] === "\n")) {
    tail += 1;
  }
  if (cmd[tail] === ")" && cmd[tail + 1] === '"') {
    return tail + 2;
  }
  return -1;
}

/**
 * True only when `text` is a single closed `'...'` or `"..."` literal with no
 * trailing characters and no command substitution (`$(` or backticks).
 */
function isSafeQuotedLiteral(text: string): boolean {
  if (text.length < 2) return false;
  const quote = text[0];
  if (quote === "'") {
    if (text.indexOf("'", 1) !== text.length - 1) return false;
  } else if (quote === '"') {
    let i = 1;
    let closedAt = -1;
    while (i < text.length) {
      if (text[i] === "\\" && i + 1 < text.length) {
        i += 2;
        continue;
      }
      if (text[i] === '"') {
        closedAt = i;
        break;
      }
      i += 1;
    }
    if (closedAt !== text.length - 1) return false;
  } else {
    return false;
  }
  return !text.includes("$(") && !text.includes("`");
}

/** True when `text` is a safe quoted literal OR a safe `"$(cat <<'DELIM'\n...\nDELIM\n)"` prose heredoc. */
function isSafeProseToken(text: string): boolean {
  return isSafeQuotedLiteral(text) || scanSafeHeredocCatSub(text, 0) === text.length;
}

/**
 * Blanks out literal heredoc bodies passed on stdin to `git commit -F - <<'EOF'`
 * / `git commit --file - <<'EOF'` / `git commit --file=- <<'EOF'`, leaving the
 * command line and any commands following the closing delimiter intact.
 */
function stripGitCommitStdinHeredoc(cmd: string): string {
  if (!cmd.includes("git") || !cmd.includes("<<")) return cmd;
  const replacements: Array<{ start: number; end: number; text: string }> = [];
  let pos = 0;

  while (pos < cmd.length) {
    const nl = cmd.indexOf("\n", pos);
    const lineEnd = nl === -1 ? cmd.length : nl;
    const line = cmd.slice(pos, lineEnd).replace(/\r$/, "");
    if (nl === -1) break;

    const hdHeader =
      /\bgit\s+(?:-[^\s]+(?:\s+[^\s-]+)?\s+)*commit\b[^;\n]*(?:(?:-F\s*-|-F-|--file\s*-|--file=-))[^;\n]*<<(-?)[ \t]*(?:'([A-Za-z_][A-Za-z0-9_-]*)'|"([A-Za-z_][A-Za-z0-9_-]*)"|\\([A-Za-z_][A-Za-z0-9_-]*)|([A-Za-z_][A-Za-z0-9_-]*))[ \t]*$/.exec(
        line,
      );
    if (!hdHeader) {
      pos = nl + 1;
      continue;
    }

    const stripTabs = hdHeader[1] === "-";
    const quotedDelim = hdHeader[2] ?? hdHeader[3] ?? hdHeader[4];
    const unquotedDelim = hdHeader[5];
    const delimiter = quotedDelim ?? unquotedDelim;
    const isQuotedDelim = quotedDelim !== undefined;
    if (!delimiter) {
      pos = nl + 1;
      continue;
    }

    const bodyStart = nl + 1;
    let scan = bodyStart;
    let bodyEnd = -1;
    let nextPos = -1;
    while (scan < cmd.length) {
      const innerNl = cmd.indexOf("\n", scan);
      const innerEnd = innerNl === -1 ? cmd.length : innerNl;
      const rawLine = cmd.slice(scan, innerEnd).replace(/\r$/, "");
      const candidate = stripTabs ? rawLine.replace(/^\t+/, "") : rawLine;
      if (candidate === delimiter) {
        bodyEnd = scan;
        nextPos = innerNl === -1 ? cmd.length : innerNl + 1;
        break;
      }
      if (innerNl === -1) break;
      scan = innerNl + 1;
    }

    if (bodyEnd !== -1 && nextPos !== -1) {
      const body = cmd.slice(bodyStart, bodyEnd);
      if (isQuotedDelim || (!body.includes("$(") && !body.includes("`"))) {
        replacements.push({ start: bodyStart, end: bodyEnd, text: "" });
      }
      pos = nextPos;
      continue;
    }
    pos = nl + 1;
  }
  return applyReplacements(cmd, replacements);
}

/**
 * Blanks out safe quoted message arguments (`-m <msg>`, `-am <msg>`,
 * `-m<msg>`, `--message <msg>`, `--message=<msg>`) and safe `"$(cat <<'EOF'...)"`
 * heredoc messages of `git commit` segments so non-executable prose inside
 * commit messages does not trigger false-positive path or destructive-command
 * pattern hits.
 *
 * Non-message flags (`-C`, `-F <file>`, `--template`, positional pathspecs after
 * `--`), unquoted values, and substitutions containing `$(` or backticks
 * outside a safe heredoc are left intact (fail-closed).
 */
function stripGitCommitMessages(cmd: string): string {
  if (!cmd.includes("git")) return cmd;
  const replacements: Array<{ start: number; end: number }> = [];

  for (const tokens of tokenizeShellSegments(cmd)) {
    let idx = 0;
    while (idx < tokens.length && ENV_ASSIGNMENT_RE.test(tokens[idx]!.text)) {
      idx += 1;
    }
    if (idx >= tokens.length || tokens[idx]!.text !== "git") continue;
    idx += 1;

    while (idx < tokens.length) {
      const text = tokens[idx]!.text;
      if (GIT_GLOBAL_VALUE_FLAGS.has(text)) {
        idx += 2;
        continue;
      }
      if (GIT_GLOBAL_BOOL_FLAGS.has(text) || GIT_GLOBAL_EQ_PREFIXES.some((p) => text.startsWith(p))) {
        idx += 1;
        continue;
      }
      break;
    }

    if (idx >= tokens.length || tokens[idx]!.text !== "commit") continue;
    idx += 1;

    while (idx < tokens.length) {
      const tok = tokens[idx]!;
      const text = tok.text;
      if (text === "--") break;

      if (text.startsWith("--message=")) {
        const valueOffset = "--message=".length;
        if (isSafeProseToken(text.slice(valueOffset))) {
          replacements.push({ start: tok.start + valueOffset, end: tok.end });
        }
        idx += 1;
        continue;
      }
      if (text === "--message") {
        const next = tokens[idx + 1];
        if (next && isSafeProseToken(next.text)) {
          replacements.push({ start: next.start, end: next.end });
          idx += 2;
          continue;
        }
        idx += 1;
        continue;
      }
      if (GIT_COMMIT_LONG_VALUE_FLAGS.has(text)) {
        idx += 2;
        continue;
      }
      if (text.startsWith("-") && !text.startsWith("--") && text.length >= 2) {
        let consumedNext = false;
        for (let c = 1; c < text.length; c += 1) {
          const flag = text[c]!;
          if (GIT_COMMIT_SHORT_VALUE_FLAGS.has(flag)) {
            if (c === text.length - 1) consumedNext = true;
            break;
          }
          if (flag === "m") {
            if (c === text.length - 1) {
              const next = tokens[idx + 1];
              if (next && isSafeProseToken(next.text)) {
                replacements.push({ start: next.start, end: next.end });
                consumedNext = true;
              }
            } else if (isSafeProseToken(text.slice(c + 1))) {
              replacements.push({ start: tok.start + c + 1, end: tok.end });
            }
            break;
          }
        }
        idx += consumedNext ? 2 : 1;
        continue;
      }
      idx += 1;
    }
  }

  if (replacements.length === 0) return cmd;
  let out = "";
  let cursor = 0;
  for (const rep of replacements) {
    out += cmd.slice(cursor, rep.start) + '""';
    cursor = rep.end;
  }
  out += cmd.slice(cursor);
  return out;
}

/**
 * Safe local `herald task` subcommands whose quoted prose flag values are
 * database text payloads, never executed by the shell.
 */
const HERALD_TASK_SUBCOMMANDS = new Set([
  "create",
  "add",
  "update",
  "block",
  "unblock",
  "complete",
  "done",
  "retry",
  "comment",
  "cancel",
  "status",
  "show",
  "list",
]);

/** Prose text flags on `herald task <subcmd>` whose quoted values may be blanked during pattern/path scans. */
const HERALD_TASK_PROSE_FLAGS = new Set([
  "--question",
  "--summary",
  "--answer",
  "--note",
  "--title",
  "--body",
  "--feedback",
]);

/** Reads a single- or double-quoted shell token starting at `start`; returns its exclusive end index or -1 if unclosed. */
function scanQuotedToken(cmd: string, start: number): number {
  const quote = cmd[start];
  if (quote !== '"' && quote !== "'") return -1;
  let i = start + 1;
  while (i < cmd.length) {
    const ch = cmd[i]!;
    if (quote === '"' && ch === "\\") {
      i += 2;
      continue;
    }
    if (ch === quote) return i + 1;
    i += 1;
  }
  return -1;
}

/** Skips horizontal whitespace and backslash-newline line continuations. */
function skipShellSpaces(cmd: string, index: number): number {
  let i = index;
  while (i < cmd.length) {
    const ch = cmd[i]!;
    if (ch === " " || ch === "\t") {
      i += 1;
    } else if (ch === "\\" && cmd[i + 1] === "\n") {
      i += 2;
    } else if (ch === "\\" && cmd[i + 1] === "\r" && cmd[i + 2] === "\n") {
      i += 3;
    } else {
      break;
    }
  }
  return i;
}

/** Reads an unquoted shell word stopping at whitespace or shell metacharacters. */
function scanUnquotedWord(cmd: string, start: number): number {
  let i = start;
  while (i < cmd.length) {
    const ch = cmd[i]!;
    if (ch === "\\") {
      i = Math.min(i + 2, cmd.length);
      continue;
    }
    if (/\s/.test(ch) || `;&|<>\`"'()`.includes(ch)) break;
    if (ch === "$" && cmd[i + 1] === "(") break;
    i += 1;
  }
  return i;
}

/** Whether `start` sits at a shell command boundary (start of string or after `;`, `&`, `|`, newline). */
function isAtCommandBoundary(cmd: string, start: number): boolean {
  let i = start - 1;
  while (i >= 0) {
    const ch = cmd[i]!;
    if (ch === " " || ch === "\t") {
      i -= 1;
      continue;
    }
    if (ch === "\n" && cmd[i - 1] === "\\") {
      i -= 2;
      continue;
    }
    return ch === ";" || ch === "&" || ch === "|" || ch === "\n" || ch === "\r";
  }
  return true;
}

/** Whether a token names the `herald` binary (bare `herald` or a clean path ending in `/herald`). */
function isHeraldBinaryToken(word: string): boolean {
  return /^(?:\.?\/(?:[A-Za-z0-9._@+-]+\/)*)?herald$/i.test(word);
}

function applyReplacements(
  source: string,
  replacements: ReadonlyArray<{ start: number; end: number; text: string }>,
): string {
  if (replacements.length === 0) return source;
  let out = "";
  let pos = 0;
  for (const rep of replacements) {
    out += source.slice(pos, rep.start) + rep.text;
    pos = rep.end;
  }
  out += source.slice(pos);
  return out;
}

/**
 * Blanks out quoted prose flag values on local `herald task <subcmd>` commands
 * (e.g. `--question "... ~/Desktop/foo ..."` or `--body "... 'git push': foo ..."`),
 * ONLY when the quoted value contains no command substitution (`$(` or backticks)
 * and ONLY for flags inside that single command (stops at unquoted `;`, `&`, `|`,
 * newline, `(`, `)`, `` ` ``, or `$(`).
 */
export function stripHeraldTaskProseFlags(cmd: string): string {
  if (!/herald/i.test(cmd)) return cmd;
  const replacements: Array<{ start: number; end: number; text: string }> = [];
  let i = 0;

  while (i < cmd.length) {
    const ch = cmd[i]!;
    if (ch === '"' || ch === "'") {
      const end = scanQuotedToken(cmd, i);
      if (end === -1) break;
      i = end;
      continue;
    }
    if (ch === "\\") {
      i += 2;
      continue;
    }

    const wordEnd = scanUnquotedWord(cmd, i);
    if (wordEnd === i) {
      i += 1;
      continue;
    }
    const word = cmd.slice(i, wordEnd);
    if (!isHeraldBinaryToken(word) || !isAtCommandBoundary(cmd, i)) {
      i = wordEnd;
      continue;
    }

    // Optional leading `--home <dir>` / `--home=<dir>` before `task`.
    let cursor = skipShellSpaces(cmd, wordEnd);
    const maybeHomeEnd = scanUnquotedWord(cmd, cursor);
    const maybeHome = cmd.slice(cursor, maybeHomeEnd);
    if (maybeHome === "--home") {
      cursor = skipShellSpaces(cmd, maybeHomeEnd);
      const q = cmd[cursor];
      if (q === '"' || q === "'") {
        const qEnd = scanQuotedToken(cmd, cursor);
        if (qEnd === -1) break;
        cursor = skipShellSpaces(cmd, qEnd);
      } else {
        const valEnd = scanUnquotedWord(cmd, cursor);
        if (valEnd === cursor) {
          i = cursor;
          continue;
        }
        cursor = skipShellSpaces(cmd, valEnd);
      }
    } else if (maybeHome.startsWith("--home=")) {
      const afterEq = cursor + "--home=".length;
      if (cmd[afterEq] === '"' || cmd[afterEq] === "'") {
        const qEnd = scanQuotedToken(cmd, afterEq);
        if (qEnd === -1) break;
        cursor = skipShellSpaces(cmd, qEnd);
      } else {
        cursor = skipShellSpaces(cmd, maybeHomeEnd);
      }
    }

    const taskWordEnd = scanUnquotedWord(cmd, cursor);
    if (cmd.slice(cursor, taskWordEnd).toLowerCase() !== "task") {
      i = wordEnd;
      continue;
    }
    cursor = skipShellSpaces(cmd, taskWordEnd);
    const subWordEnd = scanUnquotedWord(cmd, cursor);
    const sub = cmd.slice(cursor, subWordEnd).toLowerCase();
    if (!HERALD_TASK_SUBCOMMANDS.has(sub)) {
      i = subWordEnd > wordEnd ? subWordEnd : wordEnd;
      continue;
    }
    cursor = skipShellSpaces(cmd, subWordEnd);

    // Scan arguments of this single `herald task <subcmd>` invocation.
    while (cursor < cmd.length) {
      cursor = skipShellSpaces(cmd, cursor);
      if (cursor >= cmd.length) break;
      const cur = cmd[cursor]!;
      if (
        cur === ";" ||
        cur === "&" ||
        cur === "|" ||
        cur === "\n" ||
        cur === "\r" ||
        cur === "`" ||
        cur === "(" ||
        cur === ")"
      ) {
        break;
      }
      if (cur === "$" && cmd[cursor + 1] === "(") {
        break;
      }
      if (cur === '"' || cur === "'") {
        const qEnd = scanQuotedToken(cmd, cursor);
        if (qEnd === -1) return applyReplacements(cmd, replacements);
        cursor = qEnd;
        continue;
      }
      const tokEnd = scanUnquotedWord(cmd, cursor);
      if (tokEnd === cursor) {
        cursor += 1;
        continue;
      }
      const tok = cmd.slice(cursor, tokEnd);
      const eqIdx = tok.indexOf("=");
      if (eqIdx > 0) {
        const flagName = tok.slice(0, eqIdx).toLowerCase();
        const afterEq = cursor + eqIdx + 1;
        const q = cmd[afterEq];
        if (q === '"' || q === "'") {
          if (HERALD_TASK_PROSE_FLAGS.has(flagName) && cmd.startsWith('"$(', afterEq)) {
            const hdEnd = scanSafeHeredocCatSub(cmd, afterEq);
            if (hdEnd !== -1) {
              replacements.push({ start: afterEq, end: hdEnd, text: '""' });
              cursor = hdEnd;
              continue;
            }
          }
          const qEnd = scanQuotedToken(cmd, afterEq);
          if (qEnd === -1) return applyReplacements(cmd, replacements);
          if (HERALD_TASK_PROSE_FLAGS.has(flagName)) {
            const quoted = cmd.slice(afterEq, qEnd);
            if (!quoted.includes("$(") && !quoted.includes("`")) {
              replacements.push({ start: afterEq, end: qEnd, text: '""' });
            }
          }
          cursor = qEnd;
          continue;
        }
        cursor = tokEnd;
        continue;
      }
      if (HERALD_TASK_PROSE_FLAGS.has(tok.toLowerCase())) {
        const valStart = skipShellSpaces(cmd, tokEnd);
        const q = cmd[valStart];
        if (q === '"' || q === "'") {
          if (cmd.startsWith('"$(', valStart)) {
            const hdEnd = scanSafeHeredocCatSub(cmd, valStart);
            if (hdEnd !== -1) {
              replacements.push({ start: valStart, end: hdEnd, text: '""' });
              cursor = hdEnd;
              continue;
            }
          }
          const qEnd = scanQuotedToken(cmd, valStart);
          if (qEnd === -1) return applyReplacements(cmd, replacements);
          const quoted = cmd.slice(valStart, qEnd);
          if (!quoted.includes("$(") && !quoted.includes("`")) {
            replacements.push({ start: valStart, end: qEnd, text: '""' });
          }
          cursor = qEnd;
          continue;
        }
      }
      cursor = tokEnd;
    }

    i = cursor;
  }

  return applyReplacements(cmd, replacements);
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

const TEST_RUNNER_BIN_RE = /^(?:\/|\.\/)?(?:[\p{L}\p{N}_.@+-]+\/)*(?:jest|vitest)$/u;
const JS_PKG_RUNNER_BOOL_FLAGS = new Set([
  "-y",
  "--yes",
  "--no",
  "-q",
  "--quiet",
  "--no-install",
  "--prefer-offline",
  "--offline",
]);
const JS_PKG_RUNNER_VALUE_FLAGS = new Set(["-p", "--package"]);
const JS_PKG_RUNNER_EQ_PREFIXES = ["--package="];
const TEST_RUNNER_PATTERN_LONG_FLAGS = new Set([
  "--testPathPatterns",
  "--testPathPattern",
  "--testPathIgnorePatterns",
  "--testNamePattern",
]);

function skipPkgRunnerFlags(tokens: ReadonlyArray<string>, start: number): number {
  let idx = start;
  while (idx < tokens.length) {
    const text = tokens[idx]!;
    if (JS_PKG_RUNNER_VALUE_FLAGS.has(text)) {
      idx += 2;
      continue;
    }
    if (JS_PKG_RUNNER_BOOL_FLAGS.has(text) || JS_PKG_RUNNER_EQ_PREFIXES.some((p) => text.startsWith(p))) {
      idx += 1;
      continue;
    }
    break;
  }
  return idx;
}

/**
 * Returns the index of the first flag/arg token after a `jest` or `vitest`
 * invocation (direct or via `npx`/`bunx`/`pnpx`/`npm exec`/`pnpm exec`/`pnpm dlx`/
 * `bun x`/`yarn`/`yarn exec`), or -1 when the command is not a recognised runner.
 */
function findTestRunnerArgStart(tokens: ReadonlyArray<string>): number {
  let idx = 0;
  while (idx < tokens.length && ENV_ASSIGNMENT_RE.test(tokens[idx]!)) {
    idx += 1;
  }
  if (idx >= tokens.length) return -1;

  const cmd = tokens[idx]!;
  if (TEST_RUNNER_BIN_RE.test(cmd)) {
    return idx + 1;
  }
  if (cmd === "npx" || cmd === "bunx" || cmd === "pnpx") {
    idx = skipPkgRunnerFlags(tokens, idx + 1);
    return idx < tokens.length && TEST_RUNNER_BIN_RE.test(tokens[idx]!) ? idx + 1 : -1;
  }
  if (cmd === "npm" && tokens[idx + 1] === "exec") {
    idx = skipPkgRunnerFlags(tokens, idx + 2);
    if (idx < tokens.length && tokens[idx] === "--") idx += 1;
    return idx < tokens.length && TEST_RUNNER_BIN_RE.test(tokens[idx]!) ? idx + 1 : -1;
  }
  if (cmd === "pnpm" && (tokens[idx + 1] === "exec" || tokens[idx + 1] === "dlx")) {
    idx = skipPkgRunnerFlags(tokens, idx + 2);
    if (idx < tokens.length && tokens[idx] === "--") idx += 1;
    return idx < tokens.length && TEST_RUNNER_BIN_RE.test(tokens[idx]!) ? idx + 1 : -1;
  }
  if (cmd === "bun" && tokens[idx + 1] === "x") {
    idx = skipPkgRunnerFlags(tokens, idx + 2);
    return idx < tokens.length && TEST_RUNNER_BIN_RE.test(tokens[idx]!) ? idx + 1 : -1;
  }
  if (cmd === "yarn") {
    idx = tokens[idx + 1] === "exec" ? idx + 2 : idx + 1;
    return idx < tokens.length && TEST_RUNNER_BIN_RE.test(tokens[idx]!) ? idx + 1 : -1;
  }
  return -1;
}

/**
 * Blanks out safe quoted regex filter arguments (`--testPathPatterns`,
 * `--testPathPattern`, `--testPathIgnorePatterns`, `--testNamePattern`, `-t`)
 * of `jest`/`vitest` segments before path extraction, so regex slashes such as
 * `src/domain/(a|b)/` do not trigger false-positive workspace-boundary prompts.
 *
 * Unquoted values, values containing `$(` or backticks, binary paths
 * (e.g. `/usr/local/bin/jest`), positional paths after `--`, and non-filter
 * flags (e.g. `--config`) are left intact (fail-closed). Never used by
 * `buildHaystack()`.
 */
function stripTestRunnerPatternFlags(cmd: string): string {
  if (!cmd.includes("jest") && !cmd.includes("vitest")) return cmd;
  const replacements: Array<{ start: number; end: number }> = [];

  for (const tokens of tokenizeShellSegments(cmd)) {
    const argStart = findTestRunnerArgStart(tokens.map((t) => t.text));
    if (argStart === -1) continue;

    let idx = argStart;
    while (idx < tokens.length) {
      const tok = tokens[idx]!;
      const text = tok.text;
      if (text === "--") break;

      const eqIdx = text.indexOf("=");
      if (eqIdx > 0 && text.startsWith("--")) {
        const flagName = text.slice(0, eqIdx);
        if (TEST_RUNNER_PATTERN_LONG_FLAGS.has(flagName)) {
          const valueOffset = eqIdx + 1;
          if (isSafeQuotedLiteral(text.slice(valueOffset))) {
            replacements.push({ start: tok.start + valueOffset, end: tok.end });
          }
        }
        idx += 1;
        continue;
      }

      if (TEST_RUNNER_PATTERN_LONG_FLAGS.has(text) || text === "-t") {
        const next = tokens[idx + 1];
        if (next && isSafeQuotedLiteral(next.text)) {
          replacements.push({ start: next.start, end: next.end });
          idx += 2;
          continue;
        }
        idx += 1;
        continue;
      }

      if (text.startsWith("-t=")) {
        const valueOffset = "-t=".length;
        if (isSafeQuotedLiteral(text.slice(valueOffset))) {
          replacements.push({ start: tok.start + valueOffset, end: tok.end });
        }
        idx += 1;
        continue;
      }

      if (text.startsWith("-t") && text.length > 2) {
        if (isSafeQuotedLiteral(text.slice(2))) {
          replacements.push({ start: tok.start + 2, end: tok.end });
        }
        idx += 1;
        continue;
      }

      idx += 1;
    }
  }

  if (replacements.length === 0) return cmd;
  let out = "";
  let cursor = 0;
  for (const rep of replacements) {
    out += cmd.slice(cursor, rep.start) + '""';
    cursor = rep.end;
  }
  out += cmd.slice(cursor);
  return out;
}

/**
 * Argv-array counterpart of `stripTestRunnerPatternFlags`: blanks safe
 * `--testPathPatterns`, `--testPathPattern`, `--testPathIgnorePatterns`,
 * `--testNamePattern`, and `-t` values without touching binary paths, `--`
 * positionals, or values containing command substitution (`$(` or backticks).
 */
function stripTestRunnerPatternFlagsFromArgv(argv: ReadonlyArray<string>): string[] {
  if (!argv.some((tok) => tok.includes("jest") || tok.includes("vitest"))) return argv as string[];
  const argStart = findTestRunnerArgStart(argv);
  if (argStart === -1) return argv as string[];

  const isSafeArgvValue = (val: string): boolean => !val.includes("$(") && !val.includes("`");
  let out: string[] | null = null;
  const setAt = (index: number, value: string): void => {
    if (out === null) out = [...argv];
    out[index] = value;
  };

  let idx = argStart;
  while (idx < argv.length) {
    const text = argv[idx]!;
    if (text === "--") break;

    const eqIdx = text.indexOf("=");
    if (eqIdx > 0 && text.startsWith("--")) {
      const flagName = text.slice(0, eqIdx);
      if (TEST_RUNNER_PATTERN_LONG_FLAGS.has(flagName) && isSafeArgvValue(text.slice(eqIdx + 1))) {
        setAt(idx, `${flagName}=`);
      }
      idx += 1;
      continue;
    }

    if (TEST_RUNNER_PATTERN_LONG_FLAGS.has(text) || text === "-t") {
      const next = argv[idx + 1];
      if (next !== undefined && isSafeArgvValue(next)) {
        setAt(idx + 1, "");
        idx += 2;
        continue;
      }
      idx += 1;
      continue;
    }

    if (text.startsWith("-t=")) {
      if (isSafeArgvValue(text.slice(3))) setAt(idx, "-t=");
      idx += 1;
      continue;
    }

    if (text.startsWith("-t") && text.length > 2) {
      if (isSafeArgvValue(text.slice(2))) setAt(idx, "-t");
      idx += 1;
      continue;
    }

    idx += 1;
  }

  return out ?? (argv as string[]);
}

/**
 * Returns the shell command string with safe `git commit` message arguments
 * (and internal herald prose flags / test-runner regex filters / benign nvm
 * PATH exports) blanked out, supporting string, argv-array, and object-field
 * `rawInput` shapes.
 */
function sanitizedCommandTextForTargetScan(input: PermissionEvalInput): string {
  const raw = input.rawInput;
  if (typeof raw === "string") return sanitizeCommandStringForPathScan(raw);
  if (Array.isArray(raw) && raw.every((item) => typeof item === "string")) {
    return sanitizeCommandArgvForPathScan(raw as string[]).join(" ");
  }
  if (raw !== null && typeof raw === "object") {
    for (const key of ["command", "CommandLine", "cmd", "script"]) {
      const value = (raw as Record<string, unknown>)[key];
      if (typeof value === "string") return sanitizeCommandStringForPathScan(value);
      if (Array.isArray(value) && value.every((item) => typeof item === "string")) {
        return sanitizeCommandArgvForPathScan(value as string[]).join(" ");
      }
    }
  }
  return commandText(input);
}

/**
 * Argv-array counterpart of `stripGitCommitMessages`: blanks safe `-m`,
 * `-am`, `-m<msg>`, `--message`, and `--message=<msg>` values in a
 * `["git", "commit", ...]` array without touching `-C`, `-F`, `--`, or
 * values containing command substitution (`$(` or backticks).
 */
function stripGitCommitMessagesFromArgv(argv: ReadonlyArray<string>): string[] {
  let idx = 0;
  while (idx < argv.length && ENV_ASSIGNMENT_RE.test(argv[idx]!)) idx += 1;
  if (idx >= argv.length || argv[idx] !== "git") return argv as string[];
  idx += 1;

  while (idx < argv.length) {
    const text = argv[idx]!;
    if (GIT_GLOBAL_VALUE_FLAGS.has(text)) {
      idx += 2;
      continue;
    }
    if (GIT_GLOBAL_BOOL_FLAGS.has(text) || GIT_GLOBAL_EQ_PREFIXES.some((p) => text.startsWith(p))) {
      idx += 1;
      continue;
    }
    break;
  }

  if (idx >= argv.length || argv[idx] !== "commit") return argv as string[];
  idx += 1;

  const isSafeArgvValue = (val: string): boolean => !val.includes("$(") && !val.includes("`");
  let out: string[] | null = null;
  const setAt = (index: number, value: string): void => {
    if (out === null) out = [...argv];
    out[index] = value;
  };

  while (idx < argv.length) {
    const text = argv[idx]!;
    if (text === "--") break;

    if (text.startsWith("--message=")) {
      if (isSafeArgvValue(text.slice("--message=".length))) setAt(idx, "--message=");
      idx += 1;
      continue;
    }
    if (text === "--message") {
      const next = argv[idx + 1];
      if (next !== undefined && isSafeArgvValue(next)) {
        setAt(idx + 1, "");
        idx += 2;
        continue;
      }
      idx += 1;
      continue;
    }
    if (GIT_COMMIT_LONG_VALUE_FLAGS.has(text)) {
      idx += 2;
      continue;
    }
    if (text.startsWith("-") && !text.startsWith("--") && text.length >= 2) {
      let consumedNext = false;
      for (let c = 1; c < text.length; c += 1) {
        const flag = text[c]!;
        if (GIT_COMMIT_SHORT_VALUE_FLAGS.has(flag)) {
          if (c === text.length - 1) consumedNext = true;
          break;
        }
        if (flag === "m") {
          if (c === text.length - 1) {
            const next = argv[idx + 1];
            if (next !== undefined && isSafeArgvValue(next)) {
              setAt(idx + 1, "");
              consumedNext = true;
            }
          } else if (isSafeArgvValue(text.slice(c + 1))) {
            setAt(idx, text.slice(0, c + 1));
          }
          break;
        }
      }
      idx += consumedNext ? 2 : 1;
      continue;
    }
    idx += 1;
  }

  return out ?? (argv as string[]);
}

/**
 * Argv-array counterpart of `stripHeraldTaskProseFlags`: blanks safe prose
 * flag values (`--body`, `--question`, `--summary`, etc.) on local
 * `herald task <subcmd>` argv arrays without touching values containing `$(` or
 * backticks.
 */
function stripHeraldTaskProseFlagsFromArgv(argv: ReadonlyArray<string>): string[] {
  let idx = 0;
  while (idx < argv.length && ENV_ASSIGNMENT_RE.test(argv[idx]!)) idx += 1;
  if (idx >= argv.length || !isHeraldBinaryToken(argv[idx]!)) return argv as string[];
  idx += 1;

  if (idx < argv.length && argv[idx] === "--home") {
    idx += 2;
  } else if (idx < argv.length && argv[idx]!.startsWith("--home=")) {
    idx += 1;
  }

  if (idx >= argv.length || argv[idx]!.toLowerCase() !== "task") return argv as string[];
  idx += 1;
  if (idx >= argv.length || !HERALD_TASK_SUBCOMMANDS.has(argv[idx]!.toLowerCase())) {
    return argv as string[];
  }
  idx += 1;

  const isSafeArgvValue = (val: string): boolean => !val.includes("$(") && !val.includes("`");
  let out: string[] | null = null;
  const setAt = (index: number, value: string): void => {
    if (out === null) out = [...argv];
    out[index] = value;
  };

  while (idx < argv.length) {
    const text = argv[idx]!;
    const eqIdx = text.indexOf("=");
    if (eqIdx > 0) {
      const flagName = text.slice(0, eqIdx).toLowerCase();
      if (HERALD_TASK_PROSE_FLAGS.has(flagName) && isSafeArgvValue(text.slice(eqIdx + 1))) {
        setAt(idx, `${text.slice(0, eqIdx)}=`);
      }
      idx += 1;
      continue;
    }
    if (HERALD_TASK_PROSE_FLAGS.has(text.toLowerCase())) {
      const next = argv[idx + 1];
      if (next !== undefined && isSafeArgvValue(next)) {
        setAt(idx + 1, "");
        idx += 2;
        continue;
      }
    }
    idx += 1;
  }

  return out ?? (argv as string[]);
}

/** Strips non-executable prose values and literal heredocs of safe metadata commands. */
function stripSafeMetadataProse(value: string): string {
  return stripHeraldTaskProseFlags(stripGitCommitMessages(stripGitCommitStdinHeredoc(value)));
}

function stripSafeMetadataProseFromArgv(argv: ReadonlyArray<string>): string[] {
  return stripHeraldTaskProseFlagsFromArgv(stripGitCommitMessagesFromArgv(argv));
}

function sanitizeCommandStringForPathScan(value: string): string {
  return stripNvmPathExport(stripTestRunnerPatternFlags(stripSafeMetadataProse(value)));
}

function sanitizeCommandArgvForPathScan(argv: ReadonlyArray<string>): string[] {
  return stripTestRunnerPatternFlagsFromArgv(stripSafeMetadataProseFromArgv(argv));
}

/**
 * Strips non-path descriptive metadata keys (for shell tools carrying a concrete
 * command field) or source-code/content/query fields (for non-shell tools)
 * before scanning `rawInput` for paths. Fail-closed: if a shell tool has no
 * concrete command field, all keys remain intact.
 */
function sanitizeRawInputForPathScan(input: PermissionEvalInput): unknown {
  const raw = input.rawInput;
  if (typeof raw === "string") {
    return isShellLikeTool(input) ? sanitizeCommandStringForPathScan(raw) : raw;
  }
  if (Array.isArray(raw)) {
    if (isShellLikeTool(input) && raw.every((item) => typeof item === "string")) {
      return sanitizeCommandArgvForPathScan(raw as string[]);
    }
    return raw;
  }
  if (raw === null || typeof raw !== "object") {
    return raw;
  }
  const record = raw as Record<string, unknown>;
  if (isShellLikeTool(input)) {
    const hasConcreteCmd = hasConcreteCommandField(record);
    const out: Record<string, unknown> = {};
    for (const [key, value] of Object.entries(record)) {
      if (hasConcreteCmd && SHELL_LABEL_KEYS.has(key)) continue;
      if (key === "command" || key === "CommandLine" || key === "cmd" || key === "script") {
        if (typeof value === "string") {
          out[key] = sanitizeCommandStringForPathScan(value);
          continue;
        }
        if (Array.isArray(value) && value.every((item) => typeof item === "string")) {
          out[key] = sanitizeCommandArgvForPathScan(value as string[]);
          continue;
        }
      }
      out[key] = value;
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
 * Whether a tool call is a file-write/edit/delete/move tool (NOT a shell/execute tool).
 * Always returns false for shell-like tools so command strings are never skipped.
 */
function isFileWriteTool(input: PermissionEvalInput): boolean {
  if (isShellLikeTool(input)) return false;
  if (input.toolKind !== null && input.toolKind !== undefined && FILE_WRITE_TOOL_KINDS.has(input.toolKind)) {
    return true;
  }
  if (isReadToolKind(input.toolKind)) return false;
  return FILE_WRITE_TOOL_NAME_RE.test(input.toolName ?? "");
}

function isMoveLikeTool(input: PermissionEvalInput): boolean {
  return input.toolKind === "move" || MOVE_TOOL_NAME_RE.test(input.toolName ?? "");
}

function normalizeExplicitFilePath(value: string): string {
  const trimmed = value.trim();
  if (trimmed.startsWith("file://")) {
    try {
      return fileURLToPath(trimmed);
    } catch {
      return trimmed.slice("file://".length);
    }
  }
  return trimmed;
}

/**
 * Extracts target file paths ONLY from recognized path keys on a file-write/edit
 * tool's `rawInput` object, completely skipping code-body fields (`Content`,
 * `Target`, `Replacement`, `Edits`, etc.).
 *
 * Returns:
 * - `string[]` when `rawInput` is empty/nullish or carries at least one recognized
 *   non-empty path field (string or string[]);
 * - `null` when `rawInput` has an unknown shape (no recognized path field, or an
 *   unexpected non-string value in a path key) so the caller fails closed by
 *   falling back to scanning `rawInput`.
 */
function extractFileWritePaths(input: PermissionEvalInput): string[] | null {
  const raw = input.rawInput;
  if (raw === undefined || raw === null) return [];
  if (typeof raw !== "object" || Array.isArray(raw)) return null;

  const record = raw as Record<string, unknown>;
  if (Object.keys(record).length === 0) return [];

  const allowMoveKeys = isMoveLikeTool(input);
  const extracted: string[] = [];
  let foundRecognizedPath = false;

  for (const [key, value] of Object.entries(record)) {
    const isPathKey = FILE_WRITE_PATH_KEYS.has(key) || (allowMoveKeys && MOVE_EXTRA_PATH_KEYS.has(key));
    if (!isPathKey) continue;
    if (value === undefined || value === null) continue;

    if (typeof value === "string") {
      const normalized = normalizeExplicitFilePath(value);
      if (normalized.length > 0) {
        extracted.push(normalized);
        foundRecognizedPath = true;
      }
      continue;
    }

    if (Array.isArray(value)) {
      let arrayHadPath = false;
      for (const item of value) {
        if (typeof item !== "string") return null;
        const normalized = normalizeExplicitFilePath(item);
        if (normalized.length > 0) {
          extracted.push(normalized);
          arrayHadPath = true;
        }
      }
      if (arrayHadPath) foundRecognizedPath = true;
      continue;
    }

    return null;
  }

  return foundRecognizedPath ? extracted : null;
}

/**
 * Extracts the paths relevant for the policy check:
 * - every entry of `input.paths` (toolCall.locations plus caller-supplied ones),
 * - for file-write/edit/delete/move tools (NOT shell/execute tools), ONLY values
 *   from recognized file-target path keys on `rawInput` — never regex-scanning
 *   code-body fields — falling back to a full rawInput scan if no recognized
 *   path field is present (fail-closed),
 * - for shell and other tools, every absolute or `~`-relative path-like token
 *   found in the JSON-serialised rawInput (shell `$IFS` is normalised to
 *   whitespace first so `cat$IFS/etc/x` cannot hide a path; `/x` inside `src/x`,
 *   `../x`, Next.js relative route segments, or a URL is NOT a path),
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

  let scanTarget: unknown;
  if (isFileWriteTool(input)) {
    const explicitPaths = extractFileWritePaths(input);
    if (explicitPaths !== null) {
      for (const p of explicitPaths) push(p);
      return out;
    }
    // Fail closed: unknown write/edit schema with no recognized path field
    // falls back to scanning the full unstripped rawInput.
    scanTarget = input.rawInput;
  } else {
    scanTarget = sanitizeRawInputForPathScan(input);
  }

  let serialized = "";
  if (scanTarget !== undefined && scanTarget !== null) {
    try {
      serialized = JSON.stringify(scanTarget) ?? "";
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

const GIT_PUSH_CMD_PREFIX = "git\\s+(?:-[^\\s]+(?:\\s+[^\\s-]+)?\\s+)*push\\b";

/**
 * Hard floor of destructive/external patterns for `auto` mode. Matches ALWAYS
 * require human approval and NEVER delegate to the AI supervisor.
 */
export const AUTO_REQUIRE_HUMAN_PATTERNS: readonly string[] = [
  FORCE_PUSH_ANY_PATTERN,
  `${GIT_PUSH_CMD_PREFIX}[^;&|\\n]*\\s(?:--delete|-d)\\b`,
  `${GIT_PUSH_CMD_PREFIX}[^;&|\\n]*\\s:[^\\s;&|)'"}\\]]+`,
  "\\bnpm\\s+publish\\b",
  "\\bkubectl\\s+delete\\b",
  "\\bterraform\\s+destroy\\b",
  "(?:^|[\\s;&|])sudo\\s+",
  "\\bchmod\\s+-R\\s+777\\b",
  DESTRUCTIVE_RM_RF_PATTERN,
  `\\brm\\s+-(?!-)[a-zA-Z]*f[a-zA-Z]*r[a-zA-Z]*\\s+${RM_ARGS_GAP}(?:${DESTRUCTIVE_RM_TARGET})`,
  `\\brm\\s+${RM_ARGS_GAP}(?:-r|--recursive)\\b[^;&|\\n]*\\s(?:-f|--force)\\b\\s+${RM_ARGS_GAP}(?:${DESTRUCTIVE_RM_TARGET})`,
  `\\brm\\s+${RM_ARGS_GAP}(?:-f|--force)\\b[^;&|\\n]*\\s(?:-r|--recursive)\\b\\s+${RM_ARGS_GAP}(?:${DESTRUCTIVE_RM_TARGET})`,
];

/**
 * Blanks quoted prose flag values and safe literal heredocs of local metadata
 * commands (`herald task <subcmd>`, `git commit -m`/`-F -`) and strips
 * non-executable descriptive metadata keys (`toolSummary`, `description`,
 * `explanation`, `summary`, and capitalized variants) from shell tool objects
 * that carry a concrete command field before building the pattern-matching
 * haystack. Fail-closed: shell payloads without a concrete command field keep
 * their full `rawInput`, and all other commands, shell chains, substitutions,
 * and non-metadata fields stay intact.
 */
function sanitizeForPatternMatch(input: PermissionEvalInput): {
  title: string | null;
  cmd: string | null;
  rawInput: unknown;
} {
  const rawTitle = input.title ?? null;
  const raw = input.rawInput;
  if (!isShellLikeTool(input)) {
    if (
      isFileWriteTool(input) &&
      extractFileWritePaths(input) !== null &&
      raw !== null &&
      typeof raw === "object" &&
      !Array.isArray(raw)
    ) {
      const record = raw as Record<string, unknown>;
      const allowMove = isMoveLikeTool(input);
      const out: Record<string, unknown> = {};
      for (const [key, value] of Object.entries(record)) {
        if (NON_PATH_CONTENT_KEYS.has(key)) continue;
        if (!allowMove && (key === "target" || key === "Target")) continue;
        out[key] = value;
      }
      return {
        title: rawTitle,
        cmd: null,
        rawInput: out,
      };
    }
    return {
      title: rawTitle,
      cmd: hasCommandField(raw) ? commandText(input) : null,
      rawInput: raw,
    };
  }

  let rawCmd: string | null = null;
  let strippedCmd: string | null = null;
  let nextRawInput: unknown = raw;
  const strippedMetadataValues = new Set<string>();

  if (typeof raw === "string") {
    rawCmd = raw;
    strippedCmd = stripSafeMetadataProse(raw);
    nextRawInput = strippedCmd;
  } else if (Array.isArray(raw) && raw.every((item) => typeof item === "string")) {
    const argv = raw as string[];
    const stripped = stripSafeMetadataProseFromArgv(argv);
    rawCmd = argv.join(" ");
    strippedCmd = stripped.join(" ");
    nextRawInput = stripped;
  } else if (raw !== null && typeof raw === "object" && !Array.isArray(raw)) {
    const record = raw as Record<string, unknown>;
    const hasConcreteCmd = hasConcreteCommandField(record);
    let changed = false;
    const out: Record<string, unknown> = { ...record };
    for (const key of COMMAND_FIELD_KEYS) {
      const value = record[key];
      if (typeof value === "string") {
        const stripped = stripSafeMetadataProse(value);
        if (rawCmd === null) {
          rawCmd = value;
          strippedCmd = stripped;
        }
        if (stripped !== value) {
          out[key] = stripped;
          changed = true;
        }
      } else if (Array.isArray(value) && value.every((item) => typeof item === "string")) {
        const argv = value as string[];
        const stripped = stripSafeMetadataProseFromArgv(argv);
        if (rawCmd === null) {
          rawCmd = argv.join(" ");
          strippedCmd = stripped.join(" ");
        }
        if (stripped !== argv) {
          out[key] = stripped;
          changed = true;
        }
      }
    }
    if (hasConcreteCmd) {
      for (const metaKey of SHELL_LABEL_KEYS) {
        if (Object.prototype.hasOwnProperty.call(out, metaKey)) {
          const metaVal = out[metaKey];
          if (typeof metaVal === "string" && metaVal.trim().length > 0) {
            strippedMetadataValues.add(metaVal.trim());
          }
          delete out[metaKey];
          changed = true;
        }
      }
    }
    if (changed) nextRawInput = out;
  }

  let nextTitle =
    rawTitle !== null && rawCmd !== null && strippedCmd !== null && strippedCmd !== rawCmd
      ? rawTitle.replaceAll(rawCmd, strippedCmd)
      : rawTitle;
  if (nextTitle !== null && strippedMetadataValues.has(nextTitle.trim())) {
    nextTitle = null;
  }
  const nextCmd = hasCommandField(nextRawInput) ? commandText({ ...input, rawInput: nextRawInput }) : null;

  return { title: nextTitle, cmd: nextCmd, rawInput: nextRawInput };
}

/** Builds the haystack that deny/ask patterns are matched against. */
function buildHaystack(input: PermissionEvalInput): string {
  const sanitized = sanitizeForPatternMatch(input);
  let serialized = "";
  if (sanitized.rawInput !== undefined && sanitized.rawInput !== null) {
    try {
      serialized = JSON.stringify(sanitized.rawInput) ?? "";
    } catch {
      serialized = "";
    }
  }
  return [input.toolName ?? null, sanitized.title, sanitized.cmd, serialized, ...(input.paths ?? [])]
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

/** Resolved sibling + umbrella read-only paths for a project in a shared `group`. */
export interface ProjectGroupScope {
  /** Normalized absolute roots of sibling projects in the same `group` (excluding the project itself). */
  siblingPaths: string[];
  /**
   * Shared immediate parent umbrella directory when at least one sibling shares
   * the same parent directory and that parent is not a broad system/home root.
   */
  umbrellaParent: string | null;
  /** Deduplicated union of `siblingPaths` and `umbrellaParent` (when present). */
  allowedReadPaths: string[];
}

/**
 * Resolves the sibling project roots and shared parent umbrella directory for
 * a project declaring `group`. Never returns broad system/home roots (`/`,
 * `~`, `/tmp`, `/Users`, `/home`, etc.) as `umbrellaParent`.
 */
export function resolveProjectGroupScope(
  project: Pick<ProjectConfig, "slug" | "paths" | "group">,
  allProjects: ReadonlyArray<Pick<ProjectConfig, "slug" | "paths" | "group">>,
): ProjectGroupScope {
  const group = typeof project.group === "string" ? project.group.trim() : "";
  if (group.length === 0) {
    return { siblingPaths: [], umbrellaParent: null, allowedReadPaths: [] };
  }

  const siblingPaths: string[] = [];
  const seenSiblings = new Set<string>();
  const siblingCanonicalParents = new Set<string>();

  for (const candidate of allProjects) {
    if (candidate.slug === project.slug) continue;
    const candidateGroup = typeof candidate.group === "string" ? candidate.group.trim() : "";
    if (candidateGroup !== group) continue;
    for (const rawPath of candidate.paths) {
      const trimmed = rawPath.trim();
      if (trimmed.length === 0) continue;
      const expanded = expandHomePath(trimmed);
      if (!nodePath.isAbsolute(expanded)) continue;
      const resolved = nodePath.resolve(expanded);
      const canonical = realPathBestEffort(resolved);
      if (!seenSiblings.has(canonical)) {
        seenSiblings.add(canonical);
        siblingPaths.push(resolved);
      }
      siblingCanonicalParents.add(nodePath.dirname(canonical));
    }
  }

  let umbrellaParent: string | null = null;
  for (const rawPath of project.paths) {
    const trimmed = rawPath.trim();
    if (trimmed.length === 0) continue;
    const expanded = expandHomePath(trimmed);
    if (!nodePath.isAbsolute(expanded)) continue;
    const resolved = nodePath.resolve(expanded);
    const parent = nodePath.dirname(resolved);
    const canonicalParent = nodePath.dirname(realPathBestEffort(resolved));
    if (
      siblingCanonicalParents.has(canonicalParent) &&
      !isBroadPath(parent) &&
      !isBroadPath(canonicalParent)
    ) {
      umbrellaParent = parent;
      break;
    }
  }

  const allowedReadPaths: string[] = [...siblingPaths];
  if (umbrellaParent !== null) {
    const canonicalUmbrella = realPathBestEffort(umbrellaParent);
    if (!seenSiblings.has(canonicalUmbrella)) {
      allowedReadPaths.push(umbrellaParent);
    }
  }

  return { siblingPaths, umbrellaParent, allowedReadPaths };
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

// ---------------------------------------------------------------------------
// Shell boilerplate unwrapping & scoped command rule extraction
// ---------------------------------------------------------------------------

/** SSH/SFTP flags that take a separate value argument. */
const SSH_VALUE_FLAGS = new Set([
  "-b", "-B", "-c", "-D", "-E", "-e", "-F", "-I", "-i", "-J",
  "-L", "-l", "-m", "-O", "-o", "-p", "-Q", "-R", "-S", "-W", "-w",
]);

/** SCP flags that take a separate value argument. */
const SCP_VALUE_FLAGS = new Set(["-c", "-F", "-i", "-J", "-l", "-o", "-P", "-S"]);

/** Docker global flags (before subcommand) that take a value argument. */
const DOCKER_GLOBAL_VALUE_FLAGS = new Set(["-H", "--host", "--context", "-c", "--config", "-l", "--log-level"]);

/** Docker exec flags that take a value argument. */
const DOCKER_EXEC_VALUE_FLAGS = new Set(["-e", "--env", "--env-file", "-u", "--user", "-w", "--workdir", "--detach-keys"]);

/** Docker compose global flags (before compose subcommand) that take a value argument. */
const DOCKER_COMPOSE_VALUE_FLAGS = new Set(["-f", "--file", "-p", "--project-name", "--env-file", "--profile", "--project-directory"]);

/** Docker compose exec flags that take a value argument. */
const DOCKER_COMPOSE_EXEC_VALUE_FLAGS = new Set(["-e", "--env", "-u", "--user", "-w", "--workdir", "--index"]);

/** Valid concrete hostname or `user@host` token (no shell metacharacters). */
const CONCRETE_HOST_TARGET_RE = /^(?:[a-z0-9._-]+@)?[a-z0-9][a-z0-9._:-]*$/i;

/** Valid concrete container/service/db identifier token. */
const CONCRETE_IDENT_RE = /^[a-z0-9][a-z0-9._-]*$/i;

/** Valid shell variable identifier. */
const SHELL_IDENT_RE = /^[A-Za-z_][A-Za-z0-9_]*$/;

/** Safe `set` option flags allowed as shell header boilerplate (`set -euo pipefail`, etc.). */
const SAFE_SET_FLAG_RE = /^[-+][abefhkmnoptuvxBCEHPT]+$/;

/** Shell option value token used inside generated option-aware regexes. */
const REGEX_OPT_VAL = `(?:"[^"]*"|'[^']*'|[^\\s;&|]+)`;

/** Matches optional SSH/SFTP flags before the destination host. */
const REGEX_SSH_OPTS = `(?:\\s+(?:-[bBcDEeFIiJLlmoOpQRSWw](?:\\s+${REGEX_OPT_VAL}|${REGEX_OPT_VAL})|-[46AaCfGgKkMNnqsTtVvXxYy]+))*`;

/** Matches optional non-privileged `docker` global flags before `exec` / `compose`. */
const REGEX_DOCKER_GLOBAL_OPTS = `(?:\\s+(?:(?:-H|--host|--context|-c|--config|-l|--log-level)(?:\\s+${REGEX_OPT_VAL}|=${REGEX_OPT_VAL})|--tls|--tlsverify|-D))*`;

/** Matches optional non-privileged `docker exec` flags before the container name. */
const REGEX_DOCKER_EXEC_OPTS = `(?:\\s+(?:(?:-e|--env|--env-file|-u|--user|-w|--workdir|--detach-keys)(?:\\s+${REGEX_OPT_VAL}|=${REGEX_OPT_VAL})|-[ditT]+|--detach|--interactive|--tty))*`;

/** Matches optional `docker compose` global flags before `exec`. */
const REGEX_DOCKER_COMPOSE_OPTS = `(?:\\s+(?:(?:-f|--file|-p|--project-name|--env-file|--profile|--project-directory)(?:\\s+${REGEX_OPT_VAL}|=${REGEX_OPT_VAL})))*`;

/** Matches optional non-privileged `docker compose exec` flags before the service name. */
const REGEX_DOCKER_COMPOSE_EXEC_OPTS = `(?:\\s+(?:(?:-e|--env|-u|--user|-w|--workdir|--index)(?:\\s+${REGEX_OPT_VAL}|=${REGEX_OPT_VAL})|-[ditT]+|--detach|--no-tty|--interactive))*`;

/**
 * Quote-aware shell statement tokenizer for boilerplate unwrapping.
 * Splits top-level statements on unquoted `\n`, `;`, and `&&`, while:
 * - recognizing bash array assignments `VAR=(...)` as single statements
 * - stripping `# ...` comments at token boundaries
 * - failing closed (`null`) on unclosed quotes, pipes (`|`), `||`, standalone `&`,
 *   process substitutions (`<(` / `>(`), redirections (other than `2>&1` / `2>/dev/null`),
 *   subshells `(...)` outside array assignments, or command substitutions (`$(` / `` ` ``)
 *   outside single-quoted strings.
 */
function parseSafeShellStatements(cmd: string): string[][] | null {
  const statements: string[][] = [];
  let current: string[] = [];
  let i = 0;
  const len = cmd.length;

  const pushStatement = (): void => {
    if (current.length > 0) {
      statements.push(current);
      current = [];
    }
  };

  while (i < len) {
    const ch = cmd[i]!;
    if (ch === " " || ch === "\t" || ch === "\r" || ch === "\f" || ch === "\v") {
      i += 1;
      continue;
    }
    // Backslash-newline line continuation outside quotes.
    if (ch === "\\" && cmd[i + 1] === "\n") {
      i += 2;
      continue;
    }
    if (ch === "\n" || ch === ";") {
      pushStatement();
      i += 1;
      continue;
    }
    if (ch === "&") {
      if (cmd[i + 1] === "&") {
        pushStatement();
        i += 2;
        continue;
      }
      // Standalone background `&` or `&>` is rejected fail-closed.
      return null;
    }
    if (ch === "|") {
      // Pipes `|` and `||` are rejected fail-closed.
      return null;
    }
    if (ch === "#") {
      while (i < len && cmd[i] !== "\n") i += 1;
      continue;
    }
    if (ch === "(" || ch === ")" || ch === "`") {
      return null;
    }
    if (ch === "<" || ch === ">") {
      return null;
    }

    // Check for bash array assignment at start of statement: `VAR=(...)`
    if (current.length === 0) {
      const rest = cmd.slice(i);
      const arrMatch = /^([A-Za-z_][A-Za-z0-9_]*)=\(/.exec(rest);
      if (arrMatch !== null) {
        const varName = arrMatch[1]!;
        let j = i + arrMatch[0].length;
        const elems: string[] = [];
        let closed = false;
        while (j < len) {
          const c = cmd[j]!;
          if (c === " " || c === "\t" || c === "\r" || c === "\n") {
            j += 1;
            continue;
          }
          if (c === ")") {
            closed = true;
            j += 1;
            break;
          }
          if (c === ";" || c === "|" || c === "&" || c === "<" || c === ">" || c === "`" || c === "(") {
            return null;
          }
          const tokStart = j;
          while (j < len) {
            const tc = cmd[j]!;
            if (tc === " " || tc === "\t" || tc === "\r" || tc === "\n" || tc === ")") break;
            if (tc === ";" || tc === "|" || tc === "&" || tc === "<" || tc === ">" || tc === "`" || tc === "(") {
              return null;
            }
            if (tc === "\\") {
              j += j + 1 < len ? 2 : 1;
            } else if (tc === "'") {
              j += 1;
              while (j < len && cmd[j] !== "'") j += 1;
              if (j >= len) return null;
              j += 1;
            } else if (tc === '"') {
              j += 1;
              while (j < len) {
                if (cmd[j] === "\\" && j + 1 < len) {
                  j += 2;
                  continue;
                }
                if (cmd[j] === "`") return null;
                if (cmd[j] === "$" && cmd[j + 1] === "(") return null;
                if (cmd[j] === '"') {
                  j += 1;
                  break;
                }
                j += 1;
              }
            } else {
              if (tc === "$" && cmd[j + 1] === "(") return null;
              j += 1;
            }
          }
          elems.push(cmd.slice(tokStart, j));
        }
        if (!closed || elems.length === 0) return null;
        // Trailing whitespace before separator required.
        if (j < len && !/[\s;&\n]/.test(cmd[j]!)) return null;
        statements.push([`__ARRAY_ASSIGN__:${varName}`, ...elems]);
        i = j;
        continue;
      }
    }

    // Harmless stderr redirections `2>&1` and `2>/dev/null`
    if (cmd.startsWith("2>&1", i) && (i + 4 >= len || /[\s;&\n]/.test(cmd[i + 4]!))) {
      i += 4;
      continue;
    }
    if (cmd.startsWith("2>/dev/null", i) && (i + 11 >= len || /[\s;&\n]/.test(cmd[i + 11]!))) {
      i += 11;
      continue;
    }

    const tokStart = i;
    while (i < len) {
      const c = cmd[i]!;
      if (
        c === " " ||
        c === "\t" ||
        c === "\r" ||
        c === "\f" ||
        c === "\v" ||
        c === "\n" ||
        c === ";" ||
        c === "&" ||
        c === "|"
      ) {
        break;
      }
      if (c === "`" || c === "<" || c === ">" || c === "(" || c === ")") {
        return null;
      }
      if (c === "$" && cmd[i + 1] === "(") {
        return null;
      }
      if (c === "\\") {
        i += i + 1 < len ? 2 : 1;
      } else if (c === "'") {
        i += 1;
        while (i < len && cmd[i] !== "'") i += 1;
        if (i >= len) return null;
        i += 1;
      } else if (c === '"') {
        i += 1;
        let closed = false;
        while (i < len) {
          if (cmd[i] === "\\" && i + 1 < len) {
            i += 2;
            continue;
          }
          if (cmd[i] === "`") return null;
          if (cmd[i] === "$" && cmd[i + 1] === "(") return null;
          if (cmd[i] === '"') {
            i += 1;
            closed = true;
            break;
          }
          i += 1;
        }
        if (!closed) return null;
      } else {
        i += 1;
      }
    }
    current.push(cmd.slice(tokStart, i));
  }

  pushStatement();
  return statements;
}

/** Expands simple `$VAR` / `${VAR}` / `"$VAR"` / `"${VAR}"` references from known scalar assignments. */
function expandSimpleScalarToken(token: string, scalarVars: ReadonlyMap<string, string>): string {
  const unquoted = stripOuterQuotes(token);
  const direct = /^\$(?:([A-Za-z_][A-Za-z0-9_]*)|\{([A-Za-z_][A-Za-z0-9_]*)\})$/.exec(unquoted);
  if (direct !== null) {
    const name = direct[1] ?? direct[2] ?? "";
    const val = scalarVars.get(name);
    if (val !== undefined) return val;
  }
  return token;
}

/** Matches `"${VAR[@]}"`, `${VAR[@]}`, `"${VAR[*]}"`, `${VAR[*]}` and returns `VAR` or null. */
function extractArrayExpansionVar(token: string): string | null {
  const unquoted = stripOuterQuotes(token);
  const m = /^\$\{([A-Za-z_][A-Za-z0-9_]*)\[[@*]\]\}$/.exec(unquoted);
  return m ? m[1]! : null;
}

/**
 * Unwraps common safe shell boilerplate around executable commands:
 * - Leading/inline `#` comments & blank lines
 * - `set -e` / `set -euo pipefail` / `set -o pipefail`
 * - `export VAR=val` and scalar `VAR=val` assignments
 * - Bash command-array wrappers `VAR=(ssh -i ... user@host)` + `"${VAR[@]}" ...`
 * - `cd <dir> && <cmd>` (when followed by another command)
 * - `for <var> in <items>; do <cmd>; done`
 *
 * Fail-closed: returns `null` if any unsafe operator, unclosed quote, command
 * substitution, pipe, redirection, or unbalanced loop is encountered.
 */
export function unwrapShellBoilerplateCommands(
  rawCmd: string,
): { commands: string[]; unwrapped: boolean } | null {
  const trimmed = rawCmd.trim();
  if (trimmed.length === 0) return null;

  const statements = parseSafeShellStatements(trimmed);
  if (statements === null || statements.length === 0) return null;

  const scalarVars = new Map<string, string>();
  const arrayVars = new Map<string, string[]>();
  const commands: string[] = [];
  let unwrapped = trimmed.includes("\n") || /^\s*#/.test(rawCmd);
  let openForLoops = 0;
  let expectingDo = false;

  for (let stmt of statements) {
    if (stmt.length === 0) continue;

    // `for <var> in <items...>` header
    if (stmt[0] === "for") {
      if (stmt.length < 4 || !SHELL_IDENT_RE.test(stmt[1]!) || stmt[2] !== "in") {
        return null;
      }
      for (const item of stmt.slice(3)) {
        if (item.includes("$(") || item.includes("`")) return null;
      }
      openForLoops += 1;
      expectingDo = true;
      unwrapped = true;
      continue;
    }

    // Standalone `do` or `do <cmd...>`
    if (stmt[0] === "do") {
      if (openForLoops <= 0) return null;
      expectingDo = false;
      unwrapped = true;
      stmt = stmt.slice(1);
      if (stmt.length === 0) continue;
    } else if (expectingDo) {
      // `for` must be followed by `do`.
      return null;
    }

    // Standalone `done`
    if (stmt[0] === "done") {
      if (stmt.length !== 1 || openForLoops <= 0) return null;
      openForLoops -= 1;
      unwrapped = true;
      continue;
    }

    // Array assignment `VAR=(...)`
    if (stmt[0]!.startsWith("__ARRAY_ASSIGN__:")) {
      const varName = stmt[0]!.slice("__ARRAY_ASSIGN__:".length);
      const elems = stmt.slice(1).map((tok) => expandSimpleScalarToken(tok, scalarVars));
      arrayVars.set(varName, elems);
      unwrapped = true;
      continue;
    }

    // Safe shell option boilerplate: `set -e`, `set -euo pipefail`, `set -o pipefail`
    if (stmt[0] === "set") {
      let okSet = stmt.length >= 2;
      for (let k = 1; k < stmt.length && okSet; k += 1) {
        const tok = stmt[k]!;
        if (tok === "-o" || tok === "+o" || (SAFE_SET_FLAG_RE.test(tok) && tok.endsWith("o"))) {
          const optName = stmt[k + 1];
          if (!optName || !/^[a-z]+$/.test(optName)) {
            okSet = false;
          } else {
            k += 1;
          }
        } else if (!SAFE_SET_FLAG_RE.test(tok)) {
          okSet = false;
        }
      }
      if (!okSet) return null;
      unwrapped = true;
      continue;
    }

    // `export VAR=val ...`
    if (stmt[0] === "export") {
      if (stmt.length < 2) return null;
      for (const arg of stmt.slice(1)) {
        const eq = arg.indexOf("=");
        if (eq > 0 && SHELL_IDENT_RE.test(arg.slice(0, eq))) {
          const key = arg.slice(0, eq);
          const rawVal = arg.slice(eq + 1);
          const expandedVal = expandSimpleScalarToken(rawVal, scalarVars);
          scalarVars.set(key, stripOuterQuotes(expandedVal));
        } else if (!SHELL_IDENT_RE.test(arg)) {
          return null;
        }
      }
      unwrapped = true;
      continue;
    }

    // Pure scalar assignment statement: `FOO=bar BAZ=qux`
    if (stmt.every((tok) => ENV_ASSIGNMENT_RE.test(tok))) {
      for (const tok of stmt) {
        const eq = tok.indexOf("=");
        const key = tok.slice(0, eq);
        const rawVal = tok.slice(eq + 1);
        const expandedVal = expandSimpleScalarToken(rawVal, scalarVars);
        scalarVars.set(key, stripOuterQuotes(expandedVal));
      }
      unwrapped = true;
      continue;
    }

    // Leading `cd <dir>`
    if (stmt[0] === "cd" && stmt.length === 2) {
      const target = stripOuterQuotes(expandSimpleScalarToken(stmt[1]!, scalarVars));
      if (target.length === 0 || target.includes("$") || target.includes("`")) return null;
      unwrapped = true;
      continue;
    }

    // Expand array wrapper `"${SSH[@]}" ...` or scalar command var `$SSH ...`
    let expandedTokens: string[] = [];
    const arrVar = extractArrayExpansionVar(stmt[0]!);
    if (arrVar !== null) {
      const arrElems = arrayVars.get(arrVar);
      if (!arrElems || arrElems.length === 0) return null;
      expandedTokens = [...arrElems, ...stmt.slice(1).map((t) => expandSimpleScalarToken(t, scalarVars))];
      unwrapped = true;
    } else {
      const firstExpanded = expandSimpleScalarToken(stmt[0]!, scalarVars);
      if (firstExpanded !== stmt[0]!) {
        const splitFirst = parseSafeShellStatements(firstExpanded);
        if (splitFirst === null || splitFirst.length !== 1) return null;
        expandedTokens = [...splitFirst[0]!, ...stmt.slice(1).map((t) => expandSimpleScalarToken(t, scalarVars))];
        unwrapped = true;
      } else {
        expandedTokens = stmt.map((t) => {
          const exp = expandSimpleScalarToken(t, scalarVars);
          if (exp !== t) unwrapped = true;
          return exp;
        });
      }
    }

    if (expandedTokens.length === 0) return null;
    commands.push(expandedTokens.join(" "));
  }

  if (openForLoops !== 0 || expectingDo || commands.length === 0) return null;
  return { commands, unwrapped };
}

/** Extracts a concrete `ssh`/`sftp` rule scoped to `[user@]host` (always `sessionOnly: true`). */
function suggestSshFamilyRule(exeBase: "ssh" | "sftp", cmdTokens: ReadonlyArray<string>): PermissionRuleSpec | null {
  let idx = 1;
  let explicitUser: string | null = null;
  while (idx < cmdTokens.length) {
    const raw = cmdTokens[idx]!;
    const tok = stripOuterQuotes(raw);
    if (tok === "--") {
      idx += 1;
      break;
    }
    if (!tok.startsWith("-") || tok === "-") break;
    if (SSH_VALUE_FLAGS.has(tok)) {
      const val = cmdTokens[idx + 1];
      if (val === undefined) return null;
      if (tok === "-l") {
        const cleanedUser = stripOuterQuotes(val);
        if (/^[a-z0-9._-]+$/i.test(cleanedUser)) explicitUser = cleanedUser;
      }
      idx += 2;
      continue;
    }
    // Attached flag value like `-oStrictHostKeyChecking=no`, `-p2222`, `-i~/.ssh/key`, `-lroot`
    if (tok.length > 2 && SSH_VALUE_FLAGS.has(tok.slice(0, 2))) {
      if (tok.startsWith("-l")) {
        const cleanedUser = tok.slice(2);
        if (/^[a-z0-9._-]+$/i.test(cleanedUser)) explicitUser = cleanedUser;
      }
      idx += 1;
      continue;
    }
    // Pure boolean flags like `-T`, `-N`, `-NT`
    if (/^-[46AaCfGgKkMNnqsTtVvXxYy]+$/.test(tok)) {
      idx += 1;
      continue;
    }
    return null;
  }

  const destRaw = cmdTokens[idx];
  if (destRaw === undefined) return null;
  const dest = stripOuterQuotes(destRaw);
  if (dest.length < 2 || !CONCRETE_HOST_TARGET_RE.test(dest)) return null;

  const labelDest = !dest.includes("@") && explicitUser !== null ? `${explicitUser}@${dest}` : dest;
  const pattern = `^${escapeRegExp(exeBase)}${REGEX_SSH_OPTS}\\s+${escapeRegExp(dest)}(?:\\s|$)`;
  return {
    kind: "command_prefix",
    pattern,
    label: `${exeBase} ${labelDest}`,
    sessionOnly: true,
  };
}

/** Extracts a concrete `scp` rule scoped to `[user@]host` (always `sessionOnly: true`), refusing sensitive source/dest paths. */
function suggestScpRule(cmdTokens: ReadonlyArray<string>): PermissionRuleSpec | null {
  let idx = 1;
  const positionals: string[] = [];
  while (idx < cmdTokens.length) {
    const tok = stripOuterQuotes(cmdTokens[idx]!);
    if (tok === "--") {
      idx += 1;
      while (idx < cmdTokens.length) {
        positionals.push(stripOuterQuotes(cmdTokens[idx]!));
        idx += 1;
      }
      break;
    }
    if (tok.startsWith("-") && tok !== "-") {
      if (SCP_VALUE_FLAGS.has(tok)) {
        if (cmdTokens[idx + 1] === undefined) return null;
        idx += 2;
        continue;
      }
      if (tok.length > 2 && SCP_VALUE_FLAGS.has(tok.slice(0, 2))) {
        idx += 1;
        continue;
      }
      if (/^-[346ABCOpqrTv]+$/.test(tok)) {
        idx += 1;
        continue;
      }
      return null;
    }
    positionals.push(tok);
    idx += 1;
  }

  if (positionals.length < 2) return null;
  let remoteHost: string | null = null;
  for (const arg of positionals) {
    const remoteMatch = /^((?:[a-z0-9._-]+@)?[a-z0-9][a-z0-9._-]*):/i.exec(arg);
    if (remoteMatch !== null) {
      const host = remoteMatch[1]!;
      if (remoteHost !== null && remoteHost !== host) return null;
      remoteHost = host;
    } else {
      // Refuse suggesting a rule if a local transfer path points at sensitive credentials or env files.
      if (matchSensitiveHomePath(arg, null) !== null) return null;
      const base = nodePath.basename(arg);
      if (base.toLowerCase() === "daemon.token" || isSensitiveEnvBasename(base)) return null;
    }
  }
  if (remoteHost === null || remoteHost.length < 2 || !CONCRETE_HOST_TARGET_RE.test(remoteHost)) {
    return null;
  }
  const pattern = `^scp\\b(?=[^\\n]*(?:^|\\s)${escapeRegExp(remoteHost)}:)`;
  return {
    kind: "command_prefix",
    pattern,
    label: `scp ${remoteHost}`,
    sessionOnly: true,
  };
}

/** Extracts a concrete `docker exec <container>` or `docker compose exec <service>` rule (always `sessionOnly: true`). */
function suggestDockerExecRule(cmdTokens: ReadonlyArray<string>): PermissionRuleSpec | null {
  if (cmdTokens.some((t) => stripOuterQuotes(t) === "--privileged")) return null;
  let idx = 1;
  while (idx < cmdTokens.length) {
    const tok = stripOuterQuotes(cmdTokens[idx]!);
    if (!tok.startsWith("-")) break;
    if (DOCKER_GLOBAL_VALUE_FLAGS.has(tok)) {
      if (cmdTokens[idx + 1] === undefined) return null;
      idx += 2;
      continue;
    }
    if (
      tok.startsWith("--host=") ||
      tok.startsWith("--context=") ||
      tok.startsWith("--config=") ||
      tok.startsWith("--log-level=") ||
      tok === "--tls" ||
      tok === "--tlsverify" ||
      tok === "-D"
    ) {
      idx += 1;
      continue;
    }
    return null;
  }

  const sub = stripOuterQuotes(cmdTokens[idx] ?? "").toLowerCase();
  if (sub === "exec") {
    idx += 1;
    while (idx < cmdTokens.length) {
      const tok = stripOuterQuotes(cmdTokens[idx]!);
      if (!tok.startsWith("-")) break;
      if (DOCKER_EXEC_VALUE_FLAGS.has(tok)) {
        if (cmdTokens[idx + 1] === undefined) return null;
        idx += 2;
        continue;
      }
      if (
        tok.startsWith("--env=") ||
        tok.startsWith("--env-file=") ||
        tok.startsWith("--user=") ||
        tok.startsWith("--workdir=") ||
        tok.startsWith("--detach-keys=") ||
        /^-[ditT]+$/.test(tok) ||
        tok === "--detach" ||
        tok === "--interactive" ||
        tok === "--tty"
      ) {
        idx += 1;
        continue;
      }
      return null;
    }
    const container = stripOuterQuotes(cmdTokens[idx] ?? "");
    if (!CONCRETE_IDENT_RE.test(container)) return null;
    const pattern = `^docker${REGEX_DOCKER_GLOBAL_OPTS}\\s+exec${REGEX_DOCKER_EXEC_OPTS}\\s+${escapeRegExp(container)}(?:\\s|$)`;
    return {
      kind: "command_prefix",
      pattern,
      label: `docker exec ${container}`,
      sessionOnly: true,
    };
  }

  if (sub === "compose") {
    idx += 1;
    while (idx < cmdTokens.length) {
      const tok = stripOuterQuotes(cmdTokens[idx]!);
      if (!tok.startsWith("-")) break;
      if (DOCKER_COMPOSE_VALUE_FLAGS.has(tok)) {
        if (cmdTokens[idx + 1] === undefined) return null;
        idx += 2;
        continue;
      }
      if (
        tok.startsWith("--file=") ||
        tok.startsWith("--project-name=") ||
        tok.startsWith("--env-file=") ||
        tok.startsWith("--profile=") ||
        tok.startsWith("--project-directory=")
      ) {
        idx += 1;
        continue;
      }
      return null;
    }
    if (stripOuterQuotes(cmdTokens[idx] ?? "").toLowerCase() !== "exec") return null;
    idx += 1;
    while (idx < cmdTokens.length) {
      const tok = stripOuterQuotes(cmdTokens[idx]!);
      if (!tok.startsWith("-")) break;
      if (DOCKER_COMPOSE_EXEC_VALUE_FLAGS.has(tok)) {
        if (cmdTokens[idx + 1] === undefined) return null;
        idx += 2;
        continue;
      }
      if (
        tok.startsWith("--env=") ||
        tok.startsWith("--user=") ||
        tok.startsWith("--workdir=") ||
        tok.startsWith("--index=") ||
        /^-[ditT]+$/.test(tok) ||
        tok === "--detach" ||
        tok === "--no-tty" ||
        tok === "--interactive"
      ) {
        idx += 1;
        continue;
      }
      return null;
    }
    const service = stripOuterQuotes(cmdTokens[idx] ?? "");
    if (!CONCRETE_IDENT_RE.test(service)) return null;
    const pattern = `^docker${REGEX_DOCKER_GLOBAL_OPTS}\\s+compose${REGEX_DOCKER_COMPOSE_OPTS}\\s+exec${REGEX_DOCKER_COMPOSE_EXEC_OPTS}\\s+${escapeRegExp(service)}(?:\\s|$)`;
    return {
      kind: "command_prefix",
      pattern,
      label: `docker compose exec ${service}`,
      sessionOnly: true,
    };
  }

  return null;
}

/** Extracts a concrete `psql` rule scoped to `-h <host>` or `-d <db>` when present (always `sessionOnly: true`). */
function suggestPsqlRule(cmdTokens: ReadonlyArray<string>): PermissionRuleSpec {
  let host: string | null = null;
  let db: string | null = null;
  for (let idx = 1; idx < cmdTokens.length; idx += 1) {
    const tok = stripOuterQuotes(cmdTokens[idx]!);
    if (tok === "-h" || tok === "--host") {
      const next = cmdTokens[idx + 1];
      if (next !== undefined) {
        const val = stripOuterQuotes(next);
        if (CONCRETE_HOST_TARGET_RE.test(val)) host = val;
        idx += 1;
      }
      continue;
    }
    if (tok.startsWith("--host=")) {
      const val = stripOuterQuotes(tok.slice("--host=".length));
      if (CONCRETE_HOST_TARGET_RE.test(val)) host = val;
      continue;
    }
    if (tok === "-d" || tok === "--dbname") {
      const next = cmdTokens[idx + 1];
      if (next !== undefined) {
        const val = stripOuterQuotes(next);
        if (CONCRETE_IDENT_RE.test(val)) db = val;
        idx += 1;
      }
      continue;
    }
    if (tok.startsWith("--dbname=")) {
      const val = stripOuterQuotes(tok.slice("--dbname=".length));
      if (CONCRETE_IDENT_RE.test(val)) db = val;
      continue;
    }
  }
  if (host !== null) {
    return {
      kind: "command_prefix",
      pattern: `^psql\\b(?=[^\\n]*(?:(?:-h\\s+|--host(?:=|\\s+))${escapeRegExp(host)}(?:\\s|$)))`,
      label: `psql -h ${host}`,
      sessionOnly: true,
    };
  }
  if (db !== null) {
    return {
      kind: "command_prefix",
      pattern: `^psql\\b(?=[^\\n]*(?:(?:-d\\s+|--dbname(?:=|\\s+))${escapeRegExp(db)}(?:\\s|$)))`,
      label: `psql -d ${db}`,
      sessionOnly: true,
    };
  }
  return {
    kind: "command_prefix",
    pattern: "^psql(?:\\s|$)",
    label: "psql",
    sessionOnly: true,
  };
}

/** Derives a safe `command_prefix` rule for a single unwrapped executable command, or null when unsafe. */
function suggestSingleCommandRule(
  cmd: string,
  forceSessionOnly: boolean,
): Extract<PermissionRuleSpec, { kind: "command_prefix" }> | null {
  const parsed = parseSafeShellStatements(cmd);
  if (parsed === null || parsed.length !== 1) return null;
  const cmdTokens = unwrapLeadingCommandTokens(parsed[0]!);
  if (cmdTokens.length === 0) return null;

  const exe = stripOuterQuotes(cmdTokens[0]!);
  if (!SAFE_EXECUTABLE_TOKEN_RE.test(exe)) return null;
  const exeBase = nodePath.basename(exe).toLowerCase();

  // Scoped ops commands (always session/task-only, never persistent `always`).
  if (exeBase === "ssh" || exeBase === "sftp") {
    return suggestSshFamilyRule(exeBase, cmdTokens) as Extract<PermissionRuleSpec, { kind: "command_prefix" }> | null;
  }
  if (exeBase === "scp") {
    return suggestScpRule(cmdTokens) as Extract<PermissionRuleSpec, { kind: "command_prefix" }> | null;
  }
  if (exeBase === "docker") {
    return suggestDockerExecRule(cmdTokens) as Extract<PermissionRuleSpec, { kind: "command_prefix" }> | null;
  }
  if (exeBase === "psql") {
    return suggestPsqlRule(cmdTokens) as Extract<PermissionRuleSpec, { kind: "command_prefix" }>;
  }

  if (UNSAFE_COMMAND_PREFIXES.has(exeBase)) return null;

  const gatedSubcommands = SAFE_SUBCOMMANDS_BY_EXE[exeBase];
  const second = cmdTokens[1];
  if (gatedSubcommands !== undefined) {
    if (second === undefined || !SAFE_SUBCOMMAND_TOKEN_RE.test(second)) return null;
    if (!gatedSubcommands.has(second.toLowerCase())) return null;
    const label = `${exe} ${second}`;
    const pattern = `^${escapeRegExp(exe)}\\s+${escapeRegExp(second)}(?:\\s|$)`;
    return forceSessionOnly
      ? { kind: "command_prefix", pattern, label, sessionOnly: true }
      : { kind: "command_prefix", pattern, label };
  }

  if (second !== undefined && SAFE_SUBCOMMAND_TOKEN_RE.test(second)) {
    const label = `${exe} ${second}`;
    const pattern = `^${escapeRegExp(exe)}\\s+${escapeRegExp(second)}(?:\\s|$)`;
    return forceSessionOnly
      ? { kind: "command_prefix", pattern, label, sessionOnly: true }
      : { kind: "command_prefix", pattern, label };
  }

  const label = exe;
  const pattern = `^${escapeRegExp(exe)}(?:\\s|$)`;
  return forceSessionOnly
    ? { kind: "command_prefix", pattern, label, sessionOnly: true }
    : { kind: "command_prefix", pattern, label };
}

/**
 * Checks whether a shell command matches a session/task-scoped `command_prefix`
 * rule — supporting both direct commands and safely unwrapped boilerplate
 * (`export ...`, `VAR=(ssh ...)`, `cd ... && ...`, `for ...; do ...; done`).
 * Fail-closed: EVERY unwrapped executable command must match a session rule.
 */
function commandMatchesSessionRules(
  sessionRules: ReadonlyArray<PermissionRuleSpec>,
  input: PermissionEvalInput,
  opts?: { sshFamilyOnly?: boolean },
): string | undefined {
  const cmdRules = sessionRules.filter(
    (rule): rule is Extract<PermissionRuleSpec, { kind: "command_prefix" }> => rule.kind === "command_prefix",
  );
  if (cmdRules.length === 0) return undefined;

  const patterns = cmdRules.map((r) => r.pattern);
  if (!opts?.sshFamilyOnly) {
    const direct = commandMatchesAllowPatterns(patterns, input);
    if (direct !== undefined) return direct;
  }

  const unwrapped = unwrapShellBoilerplateCommands(commandText(input));
  if (unwrapped === null || unwrapped.commands.length === 0) return undefined;

  let matchedLabel: string | undefined;
  for (const seg of unwrapped.commands) {
    const parsed = parseSafeShellStatements(seg);
    if (parsed === null || parsed.length !== 1) return undefined;
    const unwrappedToks = unwrapLeadingCommandTokens(parsed[0]!);
    if (unwrappedToks.length === 0) return undefined;
    const cleanSeg = unwrappedToks.join(" ");
    if (opts?.sshFamilyOnly) {
      const exeBase = nodePath.basename(stripOuterQuotes(unwrappedToks[0]!)).toLowerCase();
      if (exeBase !== "ssh" && exeBase !== "sftp" && exeBase !== "scp") return undefined;
      if (exeBase === "scp" && suggestScpRule(unwrappedToks) === null) return undefined;
    }
    const normalized = normalizeForPatterns(cleanSeg);
    let segMatched: string | undefined;
    for (const rule of cmdRules) {
      const regex = compilePattern(rule.pattern);
      if (regex === null) continue;
      if (regex.test(cleanSeg) && regex.test(normalized)) {
        segMatched = rule.label || rule.pattern;
        break;
      }
    }
    if (segMatched === undefined) return undefined;
    if (matchedLabel === undefined) matchedLabel = segMatched;
  }
  return matchedLabel;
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

/** Derives a safe `command_prefix` rule for a shell command (unwrapping safe boilerplate), or null when unsafe. */
function suggestCommandPrefixRule(
  input: PermissionEvalInput,
  opts?: { forceSessionOnly?: boolean; sshFamilyOnly?: boolean },
): PermissionRuleSpec | null {
  const raw = commandText(input).trim();
  if (raw.length === 0) return null;

  const unwrapped = unwrapShellBoilerplateCommands(raw);
  if (unwrapped === null || unwrapped.commands.length === 0) return null;

  const forceSessionOnly = opts?.forceSessionOnly === true || unwrapped.unwrapped;
  let common: Extract<PermissionRuleSpec, { kind: "command_prefix" }> | null = null;
  for (const seg of unwrapped.commands) {
    const rule = suggestSingleCommandRule(seg, forceSessionOnly);
    if (rule === null) return null;
    if (opts?.sshFamilyOnly) {
      const prefix = rule.label.split(/\s+/)[0]?.toLowerCase() ?? "";
      if (prefix !== "ssh" && prefix !== "scp" && prefix !== "sftp") return null;
    }
    if (common === null) {
      common = rule;
    } else if (common.pattern !== rule.pattern || common.label !== rule.label) {
      return null;
    }
  }
  return common;
}

/**
 * Derives a safe auto-allow rule suggestion for an `ask` permission request.
 * Never suggests rules for `interaction_*` questions, `deny` decisions, or
 * `requireApprovalPatterns` / `AUTO_REQUIRE_HUMAN_PATTERNS` hits.
 * For hard-floor credential/env patterns (`hard-floor:sensitive-home` on SSH/SCP/SFTP,
 * `hard-floor:env-file`), only `sessionOnly: true` (task/session scope) rules are
 * ever suggested — never persistent `always` rules.
 */
export function suggestRuleForRequest(
  input: PermissionEvalInput,
  evalResult: PermissionEvalResult,
  context: PermissionEvalContext = {},
): PermissionRuleSpec | null {
  if (typeof input.toolCallId === "string" && input.toolCallId.startsWith("interaction_")) {
    return null;
  }
  if (evalResult.decision !== "ask") return null;

  if (evalResult.matchedPattern !== undefined) {
    if (evalResult.matchedPattern === "hard-floor:sensitive-home") {
      if (!isShellLikeTool(input)) return null;
      return suggestCommandPrefixRule(input, { forceSessionOnly: true, sshFamilyOnly: true });
    }
    if (evalResult.matchedPattern === "hard-floor:env-file") {
      if (isShellLikeTool(input)) {
        return suggestCommandPrefixRule(input, { forceSessionOnly: true });
      }
      if (!isWriteToolKind(input.toolKind)) {
        const root =
          typeof context.workspaceRoot === "string" && context.workspaceRoot.length > 0
            ? context.workspaceRoot
            : null;
        const candidates = collectCandidatePathsForSensitiveCheck(input);
        const envPath = candidates.find((p) => isSensitiveEnvBasename(nodePath.basename(p)));
        if (envPath !== undefined) {
          const expanded = expandHomePath(envPath);
          const resolved = nodePath.isAbsolute(expanded)
            ? nodePath.resolve(expanded)
            : root !== null
              ? nodePath.resolve(root, expanded)
              : null;
          if (resolved !== null && !isBroadPath(resolved)) {
            return { kind: "read_path", path: resolved, sessionOnly: true };
          }
        }
      }
      return null;
    }
    return null;
  }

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
// Auto-mode hard-floor secret & guardrail protection + smart fast-path
// ---------------------------------------------------------------------------

/** Sensitive directories directly under a user's home directory. */
const SENSITIVE_HOME_DIRS = new Set([".ssh", ".aws", ".gnupg", ".kube"]);

/** Sensitive files directly under a user's home directory. */
const SENSITIVE_HOME_FILES = new Set([".netrc", ".npmrc"]);

/** Safe `.env.*` template basenames that never hold real secrets. */
const SAFE_ENV_TEMPLATE_BASENAMES = new Set([".env.example", ".env.sample", ".env.template"]);

/** macOS Keychain secret-dump commands that must always require human approval. */
const KEYCHAIN_DUMP_RE =
  /\bsecurity\s+(?:-[a-zA-Z]+\s+)*(?:find-(?:generic|internet)-password|dump-keychain)\b/i;

/** Shell regex catching `~/.ssh`, `$HOME/.aws`, `${HOME}/.netrc`, `/Users/x/.kube`, `/root/.gnupg`, etc. */
const SENSITIVE_HOME_SHELL_RE =
  /(?:^|[\s"'=<>:,;&|()])(?:(?:\$HOME|\$\{HOME\}|~)|\/(?:Users|home)\/[^/\s"';&|()]+|\/root)\/(?:(?:\.ssh|\.aws|\.gnupg|\.kube)(?:\/|$|[\s"'`;&|<>)}\]])|(?:\.netrc|\.npmrc)(?=$|[\s"'`;&|<>)}\]]))/i;

/** Read-only shell commands permitted to inspect Herald's `config.json` without triggering guardrail-edit escalation. */
const READ_ONLY_CONFIG_CMDS = new Set([
  "cat",
  "head",
  "tail",
  "less",
  "more",
  "grep",
  "egrep",
  "fgrep",
  "rg",
  "jq",
  "ls",
  "stat",
  "wc",
  "file",
  "diff",
]);

/** Read-only shell stat commands permitted on `hub.db`. */
const READ_ONLY_DB_STAT_CMDS = new Set(["ls", "stat", "file", "du", "wc"]);

/** Mutating SQL keywords rejected on `hub.db` even when `sqlite3 -readonly` is passed. */
const SQLITE_WRITE_SQL_RE =
  /\b(?:INSERT|UPDATE|DELETE|DROP|ALTER|CREATE|REPLACE|VACUUM|ATTACH|DETACH|REINDEX|WRITABLE_SCHEMA)\b/i;

/** Shell redirection operator that writes/appends to a file (`>`, `>>`, `1>`, `&>`, `>|`), ignoring `2>/dev/null` / `>&2`. */
const SHELL_FILE_WRITE_REDIRECT_RE = /(?:^|[^<>&])(?:[0-9]*>>?|[&]>>?)\|?\s*(?!&\d)(?!\/dev\/null(?:$|[\s;&|)]))/;

interface HardFloorHit {
  code: string;
  reason: string;
}

function isSensitiveEnvBasename(basename: string): boolean {
  const lower = basename.toLowerCase();
  if (lower === ".env") return true;
  if (!lower.startsWith(".env.")) return false;
  return !SAFE_ENV_TEMPLATE_BASENAMES.has(lower);
}

function isHubDbBasename(basename: string): boolean {
  const lower = basename.toLowerCase();
  return lower === "hub.db" || lower === "hub.db-wal" || lower === "hub.db-shm";
}

function stripOuterQuotes(token: string): string {
  if (
    token.length >= 2 &&
    ((token.startsWith('"') && token.endsWith('"')) || (token.startsWith("'") && token.endsWith("'")))
  ) {
    return token.slice(1, -1);
  }
  return token;
}

/** Strips leading env-var assignment (`FOO=bar`), flag prefix (`--file=`), or redirection (`<`, `>>`, `2>`). */
function stripShellTokenPrefix(rawToken: string): string {
  let tok = rawToken;
  tok = tok.replace(/^[0-9]*[<>]+/, "");
  const eq = tok.indexOf("=");
  if (eq > 0 && (/^--?[A-Za-z0-9_-]+$/.test(tok.slice(0, eq)) || /^[A-Za-z_][A-Za-z0-9_]*$/.test(tok.slice(0, eq)))) {
    tok = tok.slice(eq + 1);
  }
  return stripOuterQuotes(tok);
}

/** Whether an absolute (or home-relative) path points to `~/.ssh`, `~/.aws`, `~/.gnupg`, `~/.kube`, `~/.netrc`, or `~/.npmrc`. */
function matchSensitiveHomePath(rawPath: string, root: string | null): string | null {
  const expanded = expandHomePath(rawPath.trim());
  const candidates = new Set<string>();
  if (nodePath.isAbsolute(expanded)) {
    candidates.add(nodePath.resolve(expanded));
    candidates.add(realPathBestEffort(expanded));
  } else if (root !== null) {
    const resolved = nodePath.resolve(root, expanded);
    candidates.add(resolved);
    candidates.add(realPathBestEffort(resolved));
  }

  const home = homedir();
  for (const dir of SENSITIVE_HOME_DIRS) {
    const targetDir = nodePath.join(home, dir);
    for (const candidate of candidates) {
      if (isPathInsideWorkspace(candidate, targetDir)) return `~/${dir}`;
    }
  }
  for (const file of SENSITIVE_HOME_FILES) {
    const targetResolved = nodePath.resolve(nodePath.join(home, file));
    const targetCanonical = realPathBestEffort(targetResolved);
    for (const candidate of candidates) {
      if (candidate === targetResolved || candidate === targetCanonical) return `~/${file}`;
    }
  }

  for (const candidate of [rawPath.trim(), ...candidates]) {
    const dirMatch = /(?:^|\/)(?:(?:Users|home)\/[^/\s]+|root)\/(\.(?:ssh|aws|gnupg|kube))(?:\/|$)/i.exec(candidate);
    if (dirMatch) return `~/${dirMatch[1]}`;
    const fileMatch = /(?:^|\/)(?:(?:Users|home)\/[^/\s]+|root)\/(\.(?:netrc|npmrc))$/i.exec(candidate);
    if (fileMatch) return `~/${fileMatch[1]}`;
  }
  return null;
}

/** Whether a path refers to Herald's own `config.json`. */
function isHeraldConfigPath(rawPath: string, context: PermissionEvalContext): boolean {
  const trimmed = rawPath.trim();
  if (trimmed.length === 0) return false;
  const expanded = expandHomePath(trimmed);
  const root = typeof context.workspaceRoot === "string" && context.workspaceRoot.length > 0
    ? context.workspaceRoot
    : null;
  const candidates = new Set<string>();
  if (nodePath.isAbsolute(expanded)) {
    candidates.add(nodePath.resolve(expanded));
    candidates.add(realPathBestEffort(expanded));
  } else if (root !== null) {
    const resolved = nodePath.resolve(root, expanded);
    candidates.add(resolved);
    candidates.add(realPathBestEffort(resolved));
  }

  const heraldHomes: string[] = [nodePath.join(homedir(), ".herald")];
  const envHome = process.env.HERALD_HOME?.trim();
  if (envHome && envHome.length > 0) heraldHomes.push(envHome);
  if (typeof context.hubHomeDir === "string" && context.hubHomeDir.trim().length > 0) {
    heraldHomes.push(context.hubHomeDir.trim());
  }

  for (const h of heraldHomes) {
    const cfgResolved = nodePath.resolve(nodePath.join(h, "config.json"));
    const cfgCanonical = realPathBestEffort(cfgResolved);
    for (const candidate of candidates) {
      if (candidate === cfgResolved || candidate === cfgCanonical) return true;
    }
  }

  for (const candidate of [trimmed, ...candidates]) {
    if (/(?:^|\/)\.herald\/config\.json$/i.test(candidate)) return true;
  }
  return false;
}

/** Collects every explicit file path (including relative paths) from `input` for sensitive-target checks. */
function collectCandidatePathsForSensitiveCheck(input: PermissionEvalInput): string[] {
  const out: string[] = [];
  const seen = new Set<string>();
  const push = (val: string): void => {
    const trimmed = val.trim();
    if (trimmed.length > 0 && !seen.has(trimmed)) {
      seen.add(trimmed);
      out.push(trimmed);
    }
  };

  for (const p of extractPaths(input)) push(p);

  const raw = input.rawInput;
  if (raw !== null && typeof raw === "object" && !Array.isArray(raw)) {
    const record = raw as Record<string, unknown>;
    const allowMove = isMoveLikeTool(input);
    for (const [key, value] of Object.entries(record)) {
      if (!EXPLICIT_FILE_PATH_KEYS.has(key) && !(allowMove && MOVE_EXTRA_PATH_KEYS.has(key))) continue;
      if (typeof value === "string") {
        push(normalizeExplicitFilePath(value));
      } else if (Array.isArray(value)) {
        for (const item of value) {
          if (typeof item === "string") push(normalizeExplicitFilePath(item));
        }
      }
    }
  }
  return out;
}

/** Unwraps env assignments and leading wrappers (`command`, `time`, `nice`, `env`, `timeout <dur>`, `nohup`, `caffeinate`). */
function unwrapLeadingCommandTokens(tokens: ReadonlyArray<string>): string[] {
  let idx = 0;
  while (idx < tokens.length) {
    const tok = tokens[idx]!;
    if (ENV_ASSIGNMENT_RE.test(tok)) {
      idx += 1;
      continue;
    }
    if (tok === "command" || tok === "builtin" || tok === "nohup" || tok === "time" || tok === "caffeinate") {
      idx += 1;
      while (idx < tokens.length && tokens[idx]!.startsWith("-")) idx += 1;
      continue;
    }
    if (tok === "env") {
      idx += 1;
      while (idx < tokens.length) {
        const next = tokens[idx]!;
        if (next === "-u" || next === "-C" || next === "--chdir") {
          idx += 2;
          continue;
        }
        if (next.startsWith("-") || ENV_ASSIGNMENT_RE.test(next)) {
          idx += 1;
          continue;
        }
        break;
      }
      continue;
    }
    if (tok === "nice") {
      idx += 1;
      if (idx < tokens.length && (tokens[idx] === "-n" || tokens[idx] === "--adjustment")) {
        idx += 2;
      } else if (idx < tokens.length && /^-\d+$/.test(tokens[idx]!)) {
        idx += 1;
      }
      continue;
    }
    if (tok === "timeout") {
      idx += 1;
      while (idx < tokens.length && tokens[idx]!.startsWith("-")) {
        const fl = tokens[idx]!;
        idx += fl === "-k" || fl === "-s" || fl === "--signal" || fl === "--kill-after" ? 2 : 1;
      }
      // Duration argument.
      if (idx < tokens.length) idx += 1;
      continue;
    }
    break;
  }
  return tokens.slice(idx);
}

/** Checks whether a single shell segment referencing `hub.db` is strictly read-only. */
function isReadOnlyHubDbSegment(segmentText: string, tokens: ReadonlyArray<string>): boolean {
  if (SHELL_FILE_WRITE_REDIRECT_RE.test(segmentText)) return false;
  const cmdTokens = unwrapLeadingCommandTokens(tokens);
  if (cmdTokens.length === 0) return false;
  const exe = nodePath.basename(stripOuterQuotes(cmdTokens[0]!)).toLowerCase();
  if (READ_ONLY_DB_STAT_CMDS.has(exe)) return true;
  if (exe === "sqlite3") {
    const hasReadonly = cmdTokens.some((t) => t === "-readonly" || t === "--readonly");
    if (!hasReadonly) return false;
    return !SQLITE_WRITE_SQL_RE.test(segmentText);
  }
  return false;
}

/** Checks whether a single shell segment referencing Herald's `config.json` is strictly read-only. */
function isReadOnlyHeraldConfigSegment(segmentText: string, tokens: ReadonlyArray<string>): boolean {
  if (SHELL_FILE_WRITE_REDIRECT_RE.test(segmentText)) return false;
  const cmdTokens = unwrapLeadingCommandTokens(tokens);
  if (cmdTokens.length === 0) return false;
  const exe = nodePath.basename(stripOuterQuotes(cmdTokens[0]!)).toLowerCase();
  if (!READ_ONLY_CONFIG_CMDS.has(exe)) return false;
  if (cmdTokens.some((t) => t === "-i" || t === "--in-place" || t.startsWith("-i"))) {
    // Allow `grep -i` (case-insensitive) since grep never modifies files.
    if (exe !== "grep" && exe !== "egrep" && exe !== "fgrep" && exe !== "rg") return false;
  }
  return true;
}

/**
 * Hard-floor secret & guardrail self-protection check for `auto` mode.
 * Always runs BEFORE any `auto` fast-path allow or AI supervisor delegation.
 * Returns a `HardFloorHit` when the request touches:
 * - `~/.ssh`, `~/.aws`, `~/.gnupg`, `~/.kube`, `~/.netrc`, `~/.npmrc`
 * - macOS Keychain dumps (`security find-generic-password` / `find-internet-password` / `dump-keychain`)
 * - `.env`, `.env.*` (except `.env.example`, `.env.sample`, `.env.template`)
 * - `daemon.token`
 * - direct `hub.db` write tampering outside CLI
 * - Herald's own `config.json` edits
 */
export function checkAutoSensitiveHardFloor(
  input: PermissionEvalInput,
  context: PermissionEvalContext = {},
): HardFloorHit | null {
  const root =
    typeof context.workspaceRoot === "string" && context.workspaceRoot.length > 0
      ? context.workspaceRoot
      : null;
  const shellLike = isShellLikeTool(input);
  const writeLike = isFileWriteTool(input) || isWriteToolKind(input.toolKind);

  // 1. Check all extracted / explicit paths (symlink-safe).
  const candidatePaths = collectCandidatePathsForSensitiveCheck(input);
  for (const p of candidatePaths) {
    const homeHit = matchSensitiveHomePath(p, root);
    if (homeHit !== null) {
      return {
        code: "hard-floor:sensitive-home",
        reason: `Requires human approval (sensitive credential path ${homeHit})`,
      };
    }

    const expanded = expandHomePath(p);
    const resolved = nodePath.isAbsolute(expanded)
      ? nodePath.resolve(expanded)
      : root !== null
        ? nodePath.resolve(root, expanded)
        : expanded;
    const canonical = nodePath.isAbsolute(resolved) ? realPathBestEffort(resolved) : resolved;

    for (const candidate of [p, resolved, canonical]) {
      const base = nodePath.basename(candidate);
      if (base.toLowerCase() === "daemon.token") {
        return {
          code: "hard-floor:daemon-token",
          reason: "Requires human approval (access to Herald daemon.token)",
        };
      }
      if (isSensitiveEnvBasename(base)) {
        return {
          code: "hard-floor:env-file",
          reason: `Requires human approval (sensitive environment file ${base})`,
        };
      }
      if (!shellLike && writeLike && isHubDbBasename(base)) {
        return {
          code: "hard-floor:hub-db-write",
          reason: `Requires human approval (direct write to ${base} outside CLI)`,
        };
      }
    }

    if (!shellLike && (writeLike || !isReadToolKind(input.toolKind)) && isHeraldConfigPath(p, context)) {
      return {
        code: "hard-floor:herald-config-edit",
        reason: "Requires human approval (editing Herald config.json guardrails)",
      };
    }
  }

  // 2. Shell command inspection (using prose-stripped command so commit messages / herald task --body do not false-positive).
  if (shellLike) {
    const sanitized = sanitizeForPatternMatch(input);
    const rawCmd = sanitized.cmd ?? "";
    const normCmd = normalizeForPatterns(rawCmd);

    if (KEYCHAIN_DUMP_RE.test(rawCmd) || KEYCHAIN_DUMP_RE.test(normCmd)) {
      return {
        code: "hard-floor:keychain",
        reason: "Requires human approval (macOS Keychain secret access)",
      };
    }

    if (SENSITIVE_HOME_SHELL_RE.test(rawCmd) || SENSITIVE_HOME_SHELL_RE.test(normCmd)) {
      return {
        code: "hard-floor:sensitive-home",
        reason: "Requires human approval (sensitive credential path)",
      };
    }

    for (const cmdVariant of rawCmd === normCmd ? [rawCmd] : [rawCmd, normCmd]) {
      for (const segTokens of tokenizeShellSegments(cmdVariant)) {
        const rawTokens = segTokens.map((t) => t.text);
        const segStart = segTokens[0]!.start;
        const segEnd = segTokens[segTokens.length - 1]!.end;
        const segText = cmdVariant.slice(segStart, segEnd);

        let touchesHubDb = false;
        let touchesHeraldConfig = false;

        for (const rawTok of rawTokens) {
          const cleaned = stripShellTokenPrefix(rawTok);
          if (cleaned.length === 0) continue;

          // Check home paths (handles `$HOME` / `~` / symlinked relative paths).
          const homeHit = matchSensitiveHomePath(cleaned, root);
          if (homeHit !== null) {
            return {
              code: "hard-floor:sensitive-home",
              reason: `Requires human approval (sensitive credential path ${homeHit})`,
            };
          }

          const expanded = expandHomePath(cleaned);
          const resolved = nodePath.isAbsolute(expanded)
            ? nodePath.resolve(expanded)
            : root !== null
              ? nodePath.resolve(root, expanded)
              : expanded;
          const canonical = nodePath.isAbsolute(resolved) ? realPathBestEffort(resolved) : resolved;

          for (const candidate of [cleaned, resolved, canonical]) {
            const base = nodePath.basename(candidate);
            if (base.toLowerCase() === "daemon.token") {
              return {
                code: "hard-floor:daemon-token",
                reason: "Requires human approval (access to Herald daemon.token)",
              };
            }
            if (isSensitiveEnvBasename(base)) {
              return {
                code: "hard-floor:env-file",
                reason: `Requires human approval (sensitive environment file ${base})`,
              };
            }
            if (isHubDbBasename(base)) {
              touchesHubDb = true;
            }
          }

          if (
            isHeraldConfigPath(cleaned, context) ||
            /(?:\$HOME|\$\{HOME\}|~)\/\.herald\/config\.json$/i.test(cleaned)
          ) {
            touchesHeraldConfig = true;
          }
        }

        // Also catch embedded references inside inline scripts (e.g. `node -e 'fs.writeFileSync("...config.json"...)'`).
        if (!touchesHubDb && /\bhub\.db(?:-(?:wal|shm))?\b/i.test(segText)) {
          touchesHubDb = true;
        }
        if (
          !touchesHeraldConfig &&
          /(?:\.herald\/config\.json)/i.test(segText)
        ) {
          touchesHeraldConfig = true;
        }
        if (/\bdaemon\.token\b/i.test(segText)) {
          return {
            code: "hard-floor:daemon-token",
            reason: "Requires human approval (access to Herald daemon.token)",
          };
        }

        if (touchesHubDb && !isReadOnlyHubDbSegment(segText, rawTokens)) {
          return {
            code: "hard-floor:hub-db-write",
            reason: "Requires human approval (direct hub.db write tampering outside CLI)",
          };
        }
        if (touchesHeraldConfig && !isReadOnlyHeraldConfigSegment(segText, rawTokens)) {
          return {
            code: "hard-floor:herald-config-edit",
            reason: "Requires human approval (editing Herald config.json guardrails)",
          };
        }
      }
    }
  }

  return null;
}

/**
 * Whether `absolutePath` lies inside an allowed temp/scratch directory for `auto` mode:
 * `os.tmpdir()`, `/tmp`, `/private/tmp`, `/var/tmp`, `/private/var/tmp`,
 * `<hubHomeDir>/tmp`, `~/.gemini/antigravity-cli/brain/<id>/scratch`, and any
 * caller-supplied `context.scratchPaths`. Always symlink-safe.
 */
export function isPathInsideAutoScratch(
  absolutePath: string,
  context: PermissionEvalContext = {},
): boolean {
  const scratchRoots: string[] = [
    tmpdir(),
    "/tmp",
    "/private/tmp",
    "/var/tmp",
    "/private/var/tmp",
  ];
  if (typeof context.hubHomeDir === "string" && context.hubHomeDir.trim().length > 0) {
    scratchRoots.push(nodePath.join(context.hubHomeDir.trim(), "tmp"));
  }
  for (const extra of context.scratchPaths ?? []) {
    const expanded = expandHomePath(extra.trim());
    if (expanded.length > 0 && nodePath.isAbsolute(expanded)) {
      scratchRoots.push(expanded);
    }
  }
  for (const root of scratchRoots) {
    if (isPathInsideWorkspace(absolutePath, root)) return true;
  }

  // Agent scratch directories: ~/.gemini/antigravity-cli/brain/<conversation-id>/scratch
  const canonicalPath = realPathBestEffort(nodePath.resolve(absolutePath));
  const brainRoot = realPathBestEffort(nodePath.join(homedir(), ".gemini", "antigravity-cli", "brain"));
  const rel = nodePath.relative(brainRoot, canonicalPath);
  if (rel.length > 0 && !rel.startsWith("..") && !nodePath.isAbsolute(rel)) {
    const parts = rel.split(nodePath.sep);
    if (parts.length >= 2 && parts[0]!.length > 0 && parts[0] !== "." && parts[1] === "scratch") {
      return true;
    }
  }

  return false;
}

/**
 * Whether `absolutePath` lies inside the `auto` mode fast-path boundary:
 * (a) active `workspaceRoot`, (b) any registered `context.projectPaths` root,
 * or (c) an allowed temp/scratch directory. Always symlink-safe.
 */
export function isPathInsideAutoBoundary(
  absolutePath: string,
  context: PermissionEvalContext = {},
): boolean {
  if (
    typeof context.workspaceRoot === "string" &&
    context.workspaceRoot.length > 0 &&
    isPathInsideWorkspace(absolutePath, context.workspaceRoot)
  ) {
    return true;
  }
  for (const projectPath of context.projectPaths ?? []) {
    const expanded = expandHomePath(projectPath.trim());
    if (expanded.length > 0 && nodePath.isAbsolute(expanded) && isPathInsideWorkspace(absolutePath, expanded)) {
      return true;
    }
  }
  return isPathInsideAutoScratch(absolutePath, context);
}

// ---------------------------------------------------------------------------
// Auto-mode shell classifier (0ms fast-path vs AI supervisor routing)
// ---------------------------------------------------------------------------

/** Remote-access / raw-socket executables always routed to the AI supervisor in `auto` mode. */
const AUTO_SUPERVISOR_REMOTE_EXES = new Set([
  "ssh",
  "scp",
  "sftp",
  "telnet",
  "nc",
  "netcat",
  "ncat",
  "socat",
  "ftp",
  "mosh",
  "rsh",
  "rcp",
]);

/** Non-trivial system / OS / privilege / cloud / cluster executables routed to the AI supervisor in `auto` mode. */
const AUTO_SUPERVISOR_SYSTEM_EXES = new Set([
  "su",
  "doas",
  "passwd",
  "visudo",
  "dscl",
  "security",
  "launchctl",
  "systemctl",
  "service",
  "crontab",
  "at",
  "shutdown",
  "reboot",
  "halt",
  "poweroff",
  "pmset",
  "osascript",
  "open",
  "spctl",
  "csrutil",
  "networksetup",
  "pfctl",
  "iptables",
  "ip6tables",
  "ufw",
  "firewall-cmd",
  "sysctl",
  "diskutil",
  "fdisk",
  "mkfs",
  "mount",
  "umount",
  "pkgutil",
  "installer",
  "softwareupdate",
  "scutil",
  "chown",
  "chgrp",
  "useradd",
  "userdel",
  "usermod",
  "apt",
  "apt-get",
  "dpkg",
  "yum",
  "dnf",
  "rpm",
  "pacman",
  "apk",
  "port",
  "mas",
  "kubectl",
  "helm",
  "terraform",
  "tofu",
  "pulumi",
  "aws",
  "gcloud",
  "gsutil",
  "az",
  "doctl",
  "fly",
  "flyctl",
  "vercel",
  "netlify",
  "heroku",
  "railway",
  "wrangler",
  "firebase",
  "supabase",
  "stripe",
  "ansible",
  "ansible-playbook",
  "vagrant",
  "twine",
]);

/** HTTP client executables fast-pathed ONLY for loopback URLs (otherwise routed to AI supervisor). */
const AUTO_HTTP_CLIENT_EXES = new Set(["curl", "wget", "http", "xh", "aria2c"]);

/** Shell / interpreter executables that make `curl ... | <exe>` risky. */
const SHELL_PIPE_TARGETS = new Set([
  "sh",
  "bash",
  "zsh",
  "fish",
  "dash",
  "ksh",
  "python",
  "python3",
  "node",
  "bun",
  "deno",
  "perl",
  "ruby",
  "php",
]);

/** Subshell wrappers whose literal `-c "..."` command can be recursively classified. */
const SUBSHELL_WRAPPER_EXES = new Set(["sh", "bash", "zsh", "dash", "ksh", "fish"]);

/** Local safe `docker` subcommands allowed on the 0ms fast-path. */
const AUTO_SAFE_DOCKER_SUBCMDS = new Set([
  "ps",
  "logs",
  "exec",
  "inspect",
  "images",
  "stats",
  "port",
  "top",
  "version",
  "info",
  "wait",
  "diff",
  "history",
  "events",
  "cp",
]);

/** Local safe `docker compose` subcommands allowed on the 0ms fast-path. */
const AUTO_SAFE_DOCKER_COMPOSE_SUBCMDS = new Set([
  "ps",
  "logs",
  "exec",
  "up",
  "down",
  "start",
  "stop",
  "restart",
  "build",
  "config",
  "images",
  "top",
  "port",
]);

/** Flags on `curl`/`wget` that consume a following non-URL value token. */
const HTTP_CLIENT_VALUE_FLAGS = new Set([
  "-H",
  "--header",
  "-X",
  "--request",
  "-d",
  "--data",
  "--data-raw",
  "--data-binary",
  "--data-urlencode",
  "--json",
  "-o",
  "--output",
  "-u",
  "--user",
  "-A",
  "--user-agent",
  "-e",
  "--referer",
  "-b",
  "--cookie",
  "-c",
  "--cookie-jar",
  "-m",
  "--max-time",
  "--connect-timeout",
  "-w",
  "--write-out",
  "-F",
  "--form",
  "-T",
  "--upload-file",
  "--resolve",
  "--retry",
  "--retry-delay",
  "-t",
  "--tries",
  "--timeout",
]);

/** Strictly matches loopback HTTP(S) URLs (rejects `localhost.evil.com`, `localhost@evil.com`, etc.). */
const LOOPBACK_URL_RE = /^(?:https?:\/\/)?(?:localhost|127\.0\.0\.1|\[::1\]|0\.0\.0\.0)(?::\d+)?(?:[/?#].*)?$/i;

/** Matches any HTTP(S) URL inside an inline script/command to detect unknown external URLs. */
const ANY_HTTP_URL_RE = /https?:\/\/[^\s"'`<>)}\]]+/gi;

const INLINE_SCRIPT_EXES = new Set(["python", "python2", "python3", "node", "bun", "deno", "ruby", "perl", "php"]);

function isLoopbackHttpClientSegment(exe: string, cmdTokens: ReadonlyArray<string>): boolean {
  const urls: string[] = [];
  let idx = 1;
  while (idx < cmdTokens.length) {
    const rawTok = cmdTokens[idx]!;
    const tok = stripOuterQuotes(rawTok);
    // Proxies or external config files could redirect requests off-host -> fail-closed to supervisor.
    if (
      tok === "-x" ||
      tok === "--proxy" ||
      tok.startsWith("--proxy=") ||
      tok === "-K" ||
      tok === "--config" ||
      tok.startsWith("--config=")
    ) {
      return false;
    }
    if (HTTP_CLIENT_VALUE_FLAGS.has(tok) || (exe === "wget" && tok === "-O")) {
      idx += 2;
      continue;
    }
    if (tok.startsWith("--url=")) {
      const val = stripOuterQuotes(tok.slice("--url=".length));
      if (val.includes("$") || val.includes("`")) return false;
      urls.push(val);
      idx += 1;
      continue;
    }
    if (tok === "--url") {
      const next = cmdTokens[idx + 1];
      if (next === undefined) return false;
      const val = stripOuterQuotes(next);
      if (val.includes("$") || val.includes("`")) return false;
      urls.push(val);
      idx += 2;
      continue;
    }
    if (tok.startsWith("-")) {
      idx += 1;
      continue;
    }
    if (tok.includes("$") || tok.includes("`")) return false;
    urls.push(tok);
    idx += 1;
  }

  if (urls.length === 0) return false;
  return urls.every((u) => LOOPBACK_URL_RE.test(u));
}

function isSafeLocalDockerSegment(exe: string, cmdTokens: ReadonlyArray<string>): boolean {
  if (cmdTokens.some((t) => t === "-H" || t === "--host" || t.startsWith("--host=") || t === "--context" || t.startsWith("--context=") || t === "--privileged")) {
    return false;
  }
  let idx = 1;
  while (idx < cmdTokens.length && cmdTokens[idx]!.startsWith("-")) {
    idx += 1;
  }
  if (exe === "docker-compose") {
    const sub = (cmdTokens[idx] ?? "").toLowerCase();
    return AUTO_SAFE_DOCKER_COMPOSE_SUBCMDS.has(sub);
  }
  const sub = (cmdTokens[idx] ?? "").toLowerCase();
  if (AUTO_SAFE_DOCKER_SUBCMDS.has(sub)) return true;
  if (sub === "compose") {
    let subIdx = idx + 1;
    while (subIdx < cmdTokens.length && cmdTokens[subIdx]!.startsWith("-")) {
      const fl = cmdTokens[subIdx]!;
      subIdx += fl === "-f" || fl === "--file" || fl === "-p" || fl === "--project-name" ? 2 : 1;
    }
    const composeSub = (cmdTokens[subIdx] ?? "").toLowerCase();
    return AUTO_SAFE_DOCKER_COMPOSE_SUBCMDS.has(composeSub);
  }
  if (sub === "network" || sub === "volume") {
    const action = (cmdTokens[idx + 1] ?? "").toLowerCase();
    return action === "ls" || action === "inspect";
  }
  return false;
}

function isSafeReadOnlyGhSegment(cmdTokens: ReadonlyArray<string>): boolean {
  const args = cmdTokens.slice(1).map((t) => stripOuterQuotes(t).toLowerCase());
  if (args.length === 0) return true;
  const first = args[0]!;
  const second = args[1] ?? "";
  if (first === "status" || first === "--version" || first === "version") return true;
  if (first === "auth" && second === "status") return true;
  if (
    (first === "pr" || first === "issue") &&
    (second === "view" || second === "list" || second === "diff" || second === "checks" || second === "status")
  ) {
    return true;
  }
  if (
    (first === "repo" || first === "run" || first === "workflow" || first === "release") &&
    (second === "view" || second === "list" || second === "watch")
  ) {
    return true;
  }
  return false;
}

function hasExternalHttpUrl(text: string): boolean {
  for (const match of text.matchAll(ANY_HTTP_URL_RE)) {
    if (!LOOPBACK_URL_RE.test(match[0]!)) return true;
  }
  return false;
}

/**
 * Classifies a prose-stripped shell command in `auto` mode.
 * Returns `{ fastPathAllow: true }` for routine local dev commands (git, bun/npm/pnpm/yarn/pytest/go/cargo,
 * linters/typecheckers, loopback curls, local docker ps/logs/exec, local file/text tools),
 * or `{ fastPathAllow: false, reason }` for ambiguous/external/remote/system commands that should
 * be routed to the AI supervisor.
 */
function classifyAutoShellCommand(cmd: string, depth = 0): { fastPathAllow: boolean; reason?: string } {
  const trimmed = cmd.trim();
  if (trimmed.length === 0) return { fastPathAllow: true };
  if (depth > 3) {
    return { fastPathAllow: false, reason: "Nested subshell requires supervisor review" };
  }

  const segments = tokenizeShellSegments(trimmed);
  let sawHttpClient = false;

  for (const segTokens of segments) {
    const rawTokens = segTokens.map((t) => t.text);
    const cmdTokens = unwrapLeadingCommandTokens(rawTokens);
    if (cmdTokens.length === 0) continue;

    const firstRaw = cmdTokens[0]!;
    const firstClean = stripOuterQuotes(firstRaw);
    if (firstClean.includes("$") || firstClean.includes("`")) {
      return { fastPathAllow: false, reason: "Dynamic shell command requires supervisor review" };
    }
    const exe = nodePath.basename(firstClean).toLowerCase();

    // Detect `curl ... | sh` / `wget ... | bash` (even from localhost).
    if (sawHttpClient && SHELL_PIPE_TARGETS.has(exe)) {
      return { fastPathAllow: false, reason: `Piping network output into ${exe} requires supervisor review` };
    }

    if (exe === "eval") {
      return { fastPathAllow: false, reason: "Shell eval requires supervisor review" };
    }

    if (SUBSHELL_WRAPPER_EXES.has(exe)) {
      const cIdx = cmdTokens.findIndex((t, i) => i > 0 && (t === "-c" || t === "-lc" || t === "-ec"));
      if (cIdx !== -1) {
        const scriptArg = cmdTokens[cIdx + 1];
        if (!scriptArg || !isSafeQuotedLiteral(scriptArg)) {
          return { fastPathAllow: false, reason: `Dynamic ${exe} -c command requires supervisor review` };
        }
        const inner = stripOuterQuotes(scriptArg);
        const innerVerdict = classifyAutoShellCommand(inner, depth + 1);
        if (!innerVerdict.fastPathAllow) return innerVerdict;
        continue;
      }
      // Running a local script file (already boundary-checked) is fine.
      continue;
    }

    if (AUTO_SUPERVISOR_REMOTE_EXES.has(exe)) {
      return { fastPathAllow: false, reason: `Remote/network command (${exe}) requires supervisor review` };
    }

    if (exe === "rsync") {
      const hasRemote = cmdTokens.slice(1).some((t) => {
        const v = stripOuterQuotes(t);
        if (v.startsWith("-")) return false;
        return v.startsWith("rsync://") || /^[^/\s]+:/.test(v);
      });
      if (hasRemote) {
        return { fastPathAllow: false, reason: "Remote rsync command requires supervisor review" };
      }
      continue;
    }

    if (AUTO_HTTP_CLIENT_EXES.has(exe)) {
      sawHttpClient = true;
      if (!isLoopbackHttpClientSegment(exe, cmdTokens)) {
        return { fastPathAllow: false, reason: `External network request (${exe}) requires supervisor review` };
      }
      continue;
    }

    if (exe === "docker" || exe === "docker-compose" || exe === "podman") {
      if (!isSafeLocalDockerSegment(exe, cmdTokens)) {
        return { fastPathAllow: false, reason: `Non-local or privileged ${exe} command requires supervisor review` };
      }
      continue;
    }

    if (exe === "brew") {
      const sub = (cmdTokens[1] ?? "").toLowerCase();
      if (sub === "--prefix" || sub === "--version" || sub === "list" || sub === "info" || sub === "deps") {
        continue;
      }
      return { fastPathAllow: false, reason: "System package manager (brew) requires supervisor review" };
    }

    if (exe === "defaults") {
      const sub = (cmdTokens[1] ?? "").toLowerCase();
      if (sub === "read" || sub === "domains") continue;
      return { fastPathAllow: false, reason: "macOS defaults modification requires supervisor review" };
    }

    if (exe === "gh" || exe === "glab") {
      if (!isSafeReadOnlyGhSegment(cmdTokens)) {
        return { fastPathAllow: false, reason: `Remote forge mutation (${exe}) requires supervisor review` };
      }
      continue;
    }

    if (
      (exe === "yarn" || exe === "pnpm" || exe === "bun" || exe === "cargo" || exe === "poetry") &&
      cmdTokens.slice(1).some((t) => stripOuterQuotes(t).toLowerCase() === "publish")
    ) {
      return { fastPathAllow: false, reason: `Package publish (${exe} publish) requires supervisor review` };
    }

    if (exe === "gem" && cmdTokens.slice(1).some((t) => stripOuterQuotes(t).toLowerCase() === "push")) {
      return { fastPathAllow: false, reason: "Package publish (gem push) requires supervisor review" };
    }

    if (AUTO_SUPERVISOR_SYSTEM_EXES.has(exe)) {
      return { fastPathAllow: false, reason: `System/external command (${exe}) requires supervisor review` };
    }

    if (INLINE_SCRIPT_EXES.has(exe)) {
      const segText = trimmed.slice(segTokens[0]!.start, segTokens[segTokens.length - 1]!.end);
      if (hasExternalHttpUrl(segText)) {
        return { fastPathAllow: false, reason: `External network URL in ${exe} command requires supervisor review` };
      }
    }
  }

  return { fastPathAllow: true };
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
 *    In `auto` mode, `AUTO_REQUIRE_HUMAN_PATTERNS` and hard-floor secret/guardrail
 *    protections (`checkAutoSensitiveHardFloor`) are checked right after and also
 *    force human `ask` (never delegated to AI supervisor).
 * 3. MCP tool policy: explicit `mcpPolicy` `deny` -> deny; sessionRules `mcp_tool` -> allow;
 *    else `mcpPolicy` in order `server:tool` -> `server` -> `*` (`deny` / `ask` / `allow`).
 * 4. Explicit allowed shell commands (`allowCommandPatterns` or sessionRules `command_prefix`) -> allow.
 * 5. Workspace boundary (in `auto` mode, covers `workspaceRoot`, registered `projectPaths`,
 *    and temp/scratch dirs; in other modes, strictly `workspaceRoot` + read-only `allowedReadPaths`).
 * 6. Mode check (`strict`, `supervised-shell`, `auto` smart fast-path, or default `workspace`).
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

  const mode = guardrails.mode ?? "workspace";
  const sessionRules = context.sessionRules ?? [];
  const shellLike = isShellLikeTool(input);

  // 2b. In auto mode, hard-floor destructive/external patterns ALWAYS require a human.
  if (mode === "auto") {
    const autoHit = firstPatternMatch(AUTO_REQUIRE_HUMAN_PATTERNS, haystack);
    if (autoHit !== undefined) {
      return {
        decision: "ask",
        reason: `Requires human approval (destructive/external pattern ${autoHit})`,
        matchedPattern: autoHit,
      };
    }

    // 2c. In auto mode, hard-floor secret & guardrail self-protection ALWAYS requires a human
    //     first (never delegated to AI supervisor). Once a human explicitly approves a
    //     task/session-scoped rule for SSH/SCP/SFTP or a specific `.env` read, matching
    //     subsequent calls in the SAME task/session are allowed (never `always`, and
    //     never for `daemon.token`, `hub.db`, `config.json`, or Keychain).
    const sensitiveHit = checkAutoSensitiveHardFloor(input, context);
    if (sensitiveHit !== null) {
      if (sensitiveHit.code === "hard-floor:sensitive-home" && shellLike && sessionRules.length > 0) {
        const matchedSession = commandMatchesSessionRules(sessionRules, input, { sshFamilyOnly: true });
        if (matchedSession !== undefined) {
          return {
            decision: "allow",
            reason: `Allowed by task/session rule (${matchedSession})`,
          };
        }
      } else if (sensitiveHit.code === "hard-floor:env-file" && sessionRules.length > 0) {
        if (shellLike) {
          const matchedSession = commandMatchesSessionRules(sessionRules, input);
          if (matchedSession !== undefined) {
            return {
              decision: "allow",
              reason: `Allowed by task/session rule (${matchedSession})`,
            };
          }
        } else if (!isWriteToolKind(input.toolKind)) {
          const rootForEnv =
            typeof context.workspaceRoot === "string" && context.workspaceRoot.length > 0
              ? context.workspaceRoot
              : null;
          const sessionReadFiles = sessionRules
            .filter((r): r is Extract<PermissionRuleSpec, { kind: "read_path" }> => r.kind === "read_path")
            .map((r) => realPathBestEffort(nodePath.resolve(expandHomePath(r.path))));
          if (sessionReadFiles.length > 0) {
            const envTargets = collectCandidatePathsForSensitiveCheck(input).filter((p) =>
              isSensitiveEnvBasename(nodePath.basename(p)),
            );
            const allApproved =
              envTargets.length > 0 &&
              envTargets.every((p) => {
                const expanded = expandHomePath(p);
                const resolved = nodePath.isAbsolute(expanded)
                  ? nodePath.resolve(expanded)
                  : rootForEnv !== null
                    ? nodePath.resolve(rootForEnv, expanded)
                    : null;
                if (resolved === null) return false;
                const canonical = realPathBestEffort(resolved);
                return sessionReadFiles.includes(canonical);
              });
            if (allApproved) {
              return {
                decision: "allow",
                reason: "Allowed env file read by task/session rule",
              };
            }
          }
        }
      }
      return {
        decision: "ask",
        reason: sensitiveHit.reason,
        matchedPattern: sensitiveHit.code,
      };
    }
  }

  const mcpPolicy = guardrails.mcpPolicy ?? {};
  const allowedReadPaths = [
    ...(guardrails.allowedReadPaths ?? []),
    ...sessionRules
      .filter((rule): rule is Extract<PermissionRuleSpec, { kind: "read_path" }> => rule.kind === "read_path")
      .map((rule) => rule.path),
  ];
  const groupReadPaths = context.groupReadPaths ?? [];
  const allowCommandPatterns = guardrails.allowCommandPatterns ?? [];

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
  if (shellLike && sessionRules.length > 0) {
    const allowedSessionCmd = commandMatchesSessionRules(sessionRules, input);
    if (allowedSessionCmd !== undefined) {
      return {
        decision: "allow",
        reason: `Allowed by task/session rule (${allowedSessionCmd})`,
      };
    }
  }

  const paths = extractPaths(input);
  const safeToolName =
    typeof input.toolName === "string" && guardrails.autoAllowSafeTools.includes(input.toolName);
  const root = typeof context.workspaceRoot === "string" && context.workspaceRoot.length > 0
    ? context.workspaceRoot
    : null;
  const fileWriteTool = isFileWriteTool(input);
  const canUseAllowedReadPaths =
    !isWriteToolKind(input.toolKind) &&
    !fileWriteTool &&
    !shellLike &&
    (isReadToolKind(input.toolKind) || safeToolName);

  const isPathAllowed = (absolute: string): boolean => {
    if (mode === "auto") {
      if (isPathInsideAutoBoundary(absolute, context)) return true;
      // Group sibling/umbrella paths extend auto-mode fast-path for reads and
      // local inspection commands, while keeping umbrella parent read-only for
      // direct file-write tools (sibling project roots remain in projectPaths).
      if (!fileWriteTool && groupReadPaths.length > 0 && isInsideAllowedReadPath(absolute, groupReadPaths)) {
        return true;
      }
      return false;
    }
    return root !== null && isPathInsideWorkspace(absolute, root);
  };

  // 5. Reads, writes and commands outside the allowed boundary must be approved
  //    (in `auto` mode, outside workspace/registered projects/group/temp routes
  //    to the AI supervisor; in `workspace`/`strict`/`supervised-shell`, stays
  //    confined to `workspaceRoot` + read-only `allowedReadPaths` + read-only
  //    `groupReadPaths` with hard-floor secret checks intact).
  if (root !== null && isBoundaryChecked(input, safeToolName)) {
    for (const p of paths) {
      const absolute = resolveCommandTarget(p, root);
      if (SAFE_DEVICE_PATHS.has(absolute)) continue;
      if (nodePath.isAbsolute(absolute) && !isPathAllowed(absolute)) {
        if (canUseAllowedReadPaths && isInsideAllowedReadPath(absolute, allowedReadPaths)) {
          continue;
        }
        if (canUseAllowedReadPaths && groupReadPaths.length > 0 && isInsideAllowedReadPath(absolute, groupReadPaths)) {
          const sensitiveHit = checkAutoSensitiveHardFloor(input, context);
          if (sensitiveHit !== null) {
            return {
              decision: "ask",
              reason: sensitiveHit.reason,
              matchedPattern: sensitiveHit.code,
            };
          }
          continue;
        }
        return { decision: "ask", reason: `Path outside workspace: ${p}` };
      }
    }
    for (const target of extractRelativeCommandTargets(input)) {
      const absolute = resolveCommandTarget(target, root);
      if (!isPathAllowed(absolute)) {
        return { decision: "ask", reason: `Command targets a directory outside workspace: ${target}` };
      }
    }
  }

  // 6. Mode check.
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

  if (mode === "auto") {
    if (shellLike) {
      const sanitizedCmd = sanitizeCommandStringForPathScan(commandText(input));
      const classification = classifyAutoShellCommand(sanitizedCmd);
      if (!classification.fastPathAllow) {
        return {
          decision: "ask",
          reason: classification.reason ?? `Command requires supervisor review (${toolLabel})`,
        };
      }
      return {
        decision: "allow",
        reason: `Auto fast-path allowed local dev command (${toolLabel})`,
      };
    }

    if (isReadToolKind(input.toolKind) || safeToolName) {
      if (guardrails.autoAllowReadInsideWorkspace) {
        return { decision: "allow", reason: `Auto fast-path allowed read tool ${toolLabel}` };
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

    return {
      decision: "allow",
      reason: `Auto fast-path allowed ${toolLabel} inside allowed workspace/project/scratch boundary`,
    };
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
  const groupReadPaths = context.groupReadPaths ?? [];
  if (root !== null) {
    for (const p of extractPaths(input)) {
      const absolute = resolveCommandTarget(p, root);
      if (SAFE_DEVICE_PATHS.has(absolute)) continue;
      if (nodePath.isAbsolute(absolute) && !isPathInsideWorkspace(absolute, root)) {
        if (
          groupReadPaths.length > 0 &&
          isInsideAllowedReadPath(absolute, groupReadPaths) &&
          checkAutoSensitiveHardFloor(input, context) === null
        ) {
          continue;
        }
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
 * `interaction_*` user questions, any hit carrying `matchedPattern`, any
 * match against `denyPatterns`, `requireApprovalPatterns`, or
 * `AUTO_REQUIRE_HUMAN_PATTERNS`, and any hard-floor sensitive secret/guardrail hit.
 */
export function isSupervisorEligible(
  input: PermissionEvalInput,
  evalResult: PermissionEvalResult,
  guardrails: GuardrailsConfig,
  context: PermissionEvalContext = {},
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
  if (checkAutoSensitiveHardFloor(input, context) !== null) return false;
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
 * Trims leading blank lines and pure `# ...` shell comment lines from a
 * multi-line shell script preview while preserving every executable line
 * (never hides dangerous commands). Single-line strings are returned verbatim.
 */
export function formatSmartCommandPreview(text: string): string {
  if (!text.includes("\n") && !text.includes("\r")) return text;
  const lines = text.replace(/\r\n/g, "\n").replace(/\r/g, "\n").split("\n");
  let start = 0;
  while (start < lines.length) {
    const trimmed = lines[start]!.trim();
    if (trimmed.length === 0 || trimmed.startsWith("#")) {
      start += 1;
      continue;
    }
    break;
  }
  if (start >= lines.length) return text.trim();
  const body: string[] = [];
  let prevBlank = false;
  for (let i = start; i < lines.length; i += 1) {
    const line = lines[i]!;
    const isBlank = line.trim().length === 0;
    if (isBlank) {
      if (!prevBlank) body.push("");
      prevBlank = true;
    } else {
      body.push(line);
      prevBlank = false;
    }
  }
  while (body.length > 0 && body[body.length - 1]!.trim().length === 0) {
    body.pop();
  }
  return body.length > 0 ? body.join("\n") : text.trim();
}

/** Applies smart multi-line trimming to command-like fields of a redacted rawInput value. */
function cleanRedactedRawInputForPreview(raw: unknown): unknown {
  if (typeof raw === "string") {
    return formatSmartCommandPreview(raw);
  }
  if (raw !== null && typeof raw === "object" && !Array.isArray(raw)) {
    const record = raw as Record<string, unknown>;
    let changed = false;
    const out: Record<string, unknown> = { ...record };
    for (const key of ["command", "CommandLine", "cmd", "script"]) {
      const value = record[key];
      if (typeof value === "string" && (value.includes("\n") || value.includes("\r"))) {
        const cleaned = formatSmartCommandPreview(value);
        if (cleaned !== value) {
          out[key] = cleaned;
          changed = true;
        }
      }
    }
    return changed ? out : raw;
  }
  return raw;
}

/** Formats a multi-line header cleanly while preserving any `"Running: "` prefix. */
function cleanHeaderForPreview(header: string): string {
  if (!header.includes("\n") && !header.includes("\r")) return header;
  if (/^Running:\s+/i.test(header)) {
    const prefix = header.slice(0, header.indexOf(":") + 2);
    const body = header.slice(prefix.length);
    return `${prefix}${formatSmartCommandPreview(body)}`;
  }
  return formatSmartCommandPreview(header);
}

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
  const rawHeader = redactSecrets(input.title ?? input.toolName ?? "tool", secretValues);
  const header = cleanHeaderForPreview(rawHeader);
  let serialized = "";
  if (input.rawInput !== undefined && input.rawInput !== null) {
    try {
      const redactedRaw = redactSecretsDeep(input.rawInput, secretValues);
      const cleanedRaw = isShellLikeTool(input) ? cleanRedactedRawInputForPreview(redactedRaw) : redactedRaw;
      serialized = JSON.stringify(cleanedRaw, null, 2) ?? "";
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
