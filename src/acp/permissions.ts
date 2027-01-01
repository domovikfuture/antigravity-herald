// Pure permission-policy engine for ACP `session/request_permission` calls.
//
// Maps one incoming tool-call permission request to an allow / deny / ask
// decision according to the hub's guardrails (see spec section 5.4). The module
// performs no I/O and never talks to the agent or the user; the ACP runner
// (src/acp/runner.ts) feeds it wire data and acts on the result.

import * as nodePath from "node:path";
import { realpathSync, lstatSync, readlinkSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { fileURLToPath } from "node:url";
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

/** UI label and non-path content/query fields omitted when scanning rawInput for filesystem paths. */
const SHELL_LABEL_KEYS = new Set(["toolSummary", "summary", "Summary", "description", "Description"]);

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

/**
 * Blanks out safe quoted message arguments (`-m <msg>`, `-am <msg>`,
 * `-m<msg>`, `--message <msg>`, `--message=<msg>`) of `git commit` segments
 * before path extraction, so URL/prose tokens like `/places` inside commit
 * messages do not trigger false-positive workspace-boundary prompts.
 *
 * Non-message flags (`-C`, `-F`, `--template`, positional pathspecs after
 * `--`), unquoted values, and quoted strings containing `$(` or backticks
 * are left intact (fail-closed). Never used by `buildHaystack()`.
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
        if (isSafeQuotedLiteral(text.slice(valueOffset))) {
          replacements.push({ start: tok.start + valueOffset, end: tok.end });
        }
        idx += 1;
        continue;
      }
      if (text === "--message") {
        const next = tokens[idx + 1];
        if (next && isSafeQuotedLiteral(next.text)) {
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
              if (next && isSafeQuotedLiteral(next.text)) {
                replacements.push({ start: next.start, end: next.end });
                consumedNext = true;
              }
            } else if (isSafeQuotedLiteral(text.slice(c + 1))) {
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

/**
 * Returns the shell command string with safe `git commit` message arguments
 * (and internal herald prose flags / benign nvm PATH exports) blanked out,
 * supporting string, argv-array, and object-field `rawInput` shapes.
 */
function sanitizedCommandTextForTargetScan(input: PermissionEvalInput): string {
  const raw = input.rawInput;
  if (typeof raw === "string") return sanitizeCommandStringForPathScan(raw);
  if (Array.isArray(raw) && raw.every((item) => typeof item === "string")) {
    return stripGitCommitMessagesFromArgv(raw as string[]).join(" ");
  }
  if (raw !== null && typeof raw === "object") {
    for (const key of ["command", "CommandLine", "cmd", "script"]) {
      const value = (raw as Record<string, unknown>)[key];
      if (typeof value === "string") return sanitizeCommandStringForPathScan(value);
      if (Array.isArray(value) && value.every((item) => typeof item === "string")) {
        return stripGitCommitMessagesFromArgv(value as string[]).join(" ");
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

function sanitizeCommandStringForPathScan(value: string): string {
  return stripNvmPathExport(stripHeraldTaskProseFlags(stripGitCommitMessages(value)));
}

/**
 * Strips non-path UI labels (for shell tools) or source-code/content/query
 * fields (for non-shell tools) before scanning `rawInput` for paths. Pattern
 * matching uses `sanitizeForPatternMatch()` instead so UI labels remain visible.
 */
function sanitizeRawInputForPathScan(input: PermissionEvalInput): unknown {
  const raw = input.rawInput;
  if (typeof raw === "string") {
    return isShellLikeTool(input) ? sanitizeCommandStringForPathScan(raw) : raw;
  }
  if (Array.isArray(raw)) {
    if (isShellLikeTool(input) && raw.every((item) => typeof item === "string")) {
      return stripGitCommitMessagesFromArgv(raw as string[]);
    }
    return raw;
  }
  if (raw === null || typeof raw !== "object") {
    return raw;
  }
  const record = raw as Record<string, unknown>;
  if (isShellLikeTool(input)) {
    const out: Record<string, unknown> = {};
    for (const [key, value] of Object.entries(record)) {
      if (SHELL_LABEL_KEYS.has(key)) continue;
      if (key === "command" || key === "CommandLine" || key === "cmd" || key === "script") {
        if (typeof value === "string") {
          out[key] = sanitizeCommandStringForPathScan(value);
          continue;
        }
        if (Array.isArray(value) && value.every((item) => typeof item === "string")) {
          out[key] = stripGitCommitMessagesFromArgv(value as string[]);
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

/**
 * Blanks quoted prose flag values of safe local `herald task <subcmd>` commands
 * before building the pattern-matching haystack, while keeping all other
 * commands, shell chains, substitutions, and non-command fields untouched.
 */
function sanitizeForPatternMatch(input: PermissionEvalInput): {
  title: string | null;
  cmd: string | null;
  rawInput: unknown;
} {
  const rawTitle = input.title ?? null;
  const raw = input.rawInput;
  if (!isShellLikeTool(input)) {
    return {
      title: rawTitle,
      cmd: hasCommandField(raw) ? commandText(input) : null,
      rawInput: raw,
    };
  }

  let rawCmd: string | null = null;
  let strippedCmd: string | null = null;
  let nextRawInput: unknown = raw;

  if (typeof raw === "string") {
    rawCmd = raw;
    strippedCmd = stripHeraldTaskProseFlags(raw);
    nextRawInput = strippedCmd;
  } else if (raw !== null && typeof raw === "object" && !Array.isArray(raw)) {
    const record = raw as Record<string, unknown>;
    let changed = false;
    const out: Record<string, unknown> = { ...record };
    for (const key of ["command", "CommandLine", "cmd", "script"]) {
      const value = record[key];
      if (typeof value === "string") {
        const stripped = stripHeraldTaskProseFlags(value);
        if (rawCmd === null) {
          rawCmd = value;
          strippedCmd = stripped;
        }
        if (stripped !== value) {
          out[key] = stripped;
          changed = true;
        }
      }
    }
    if (changed) nextRawInput = out;
  }

  const nextTitle =
    rawTitle !== null && rawCmd !== null && strippedCmd !== null && strippedCmd !== rawCmd
      ? rawTitle.replaceAll(rawCmd, strippedCmd)
      : rawTitle;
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
      const absolute = resolveCommandTarget(p, root);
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
      const absolute = resolveCommandTarget(p, root);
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
