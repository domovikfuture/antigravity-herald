// Pure permission-policy engine for ACP `session/request_permission` calls.
//
// Maps one incoming tool-call permission request to an allow / deny / ask
// decision according to the hub's guardrails (see spec section 5.4). The module
// performs no I/O and never talks to the agent or the user; the ACP runner
// (src/acp/runner.ts) feeds it wire data and acts on the result.

import * as nodePath from "node:path";
import { realpathSync, lstatSync, readlinkSync } from "node:fs";
import { homedir } from "node:os";
import type { GuardrailsConfig } from "../config";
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

/** Context the caller adds to the evaluation (currently only the workspace root). */
export interface PermissionEvalContext {
  /** Absolute path of the assigned worktree/hub workspace. */
  workspaceRoot?: string;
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
 * `~`-relative path, which have their own scanners below).
 */
const ABSOLUTE_PATH_RE = /(?<![\w.~/])(\/(?:[\w.\-@+]+\/)*[\w.\-@+]+|\/(?=[\s"'&|;)]|$))/g;

/** Home-relative path token (`~/x`, `~user/x`): outside every worktree. */
const TILDE_PATH_RE = /(?<![\w.~/])(~(?:[\w.\-@+]+)?(?:\/[\w.\-@+]+)+)/g;

/**
 * Extracts the paths relevant for the policy check:
 * - every entry of `input.paths` (toolCall.locations plus caller-supplied ones),
 * - every absolute or `~`-relative path-like token found in the JSON-serialised
 *   rawInput (shell `$IFS` is normalised to whitespace first so `cat$IFS/etc/x`
 *   cannot hide a path; `/x` inside `src/x`, `../x` or a URL is NOT a path),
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
      serialized = JSON.stringify(input.rawInput) ?? "";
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
    for (const match of scanText.matchAll(ABSOLUTE_PATH_RE)) push(match[1]!);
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
    .replace(/["'`]/g, "");
}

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
  return [input.toolName ?? null, input.title ?? null, serialized, ...(input.paths ?? [])]
    .filter((part) => typeof part === "string" && part.length > 0)
    .join("\n");
}

/**
 * Finds the first pattern from `patterns` matching the haystack, if any. The
 * pattern is tested against the raw haystack first and then against its
 * normalised (quote/continuation-stripped) form, so shell quoting cannot
 * split a forbidden token. The returned string is the pattern source.
 */
function firstPatternMatch(patterns: string[], haystack: string): string | undefined {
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
 * (first hit wins):
 * 0. `interaction_*` tool-call ids are Antigravity user questions and always ask.
 * 1. denyPatterns → deny.
 * 2. requireApprovalPatterns → ask.
 * 3. a path outside the workspace reached by a read/write/safe tool → ask.
 * 4. safe read tools inside the workspace → allow (or ask when
 *    autoAllowReadInsideWorkspace is false).
 * 5. everything else → allow (default-inside-workspace).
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

  // 1. Deny guardrails are evaluated first and win over approval patterns.
  const denyHit = firstPatternMatch(guardrails.denyPatterns, haystack);
  if (denyHit !== undefined) {
    return { decision: "deny", reason: `Denied by guardrail pattern ${denyHit}`, matchedPattern: denyHit };
  }

  // 2. Approval guardrails force a human decision.
  const askHit = firstPatternMatch(guardrails.requireApprovalPatterns, haystack);
  if (askHit !== undefined) {
    return { decision: "ask", reason: `Requires approval (pattern ${askHit})`, matchedPattern: askHit };
  }

  const paths = extractPaths(input);
  const safeToolName =
    typeof input.toolName === "string" && guardrails.autoAllowSafeTools.includes(input.toolName);
  const root = typeof context.workspaceRoot === "string" && context.workspaceRoot.length > 0
    ? context.workspaceRoot
    : null;

  // 3. Reads, writes and commands outside the workspace must be approved by a
  //    human. This covers absolute paths anywhere in the input (including
  //    `git -C /outside`), paths reached through a symlink that escapes the
  //    worktree, and relative / home-relative directory targets (`git -C ..`,
  //    `cd ~/other`) resolved against the agent's cwd.
  if (root !== null && isBoundaryChecked(input, safeToolName)) {
    for (const p of paths) {
      const absolute = p.startsWith("~") ? resolveCommandTarget(p, root) : p;
      if (nodePath.isAbsolute(absolute) && !isPathInsideWorkspace(absolute, root)) {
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

  // 4. Safe read/search tools are auto-allowed inside the workspace when the
  //    guardrails say so; otherwise they need approval.
  if (isReadToolKind(input.toolKind) || safeToolName) {
    if (guardrails.autoAllowReadInsideWorkspace) {
      const label = typeof input.toolName === "string" && input.toolName.length > 0
        ? input.toolName
        : (input.toolKind ?? "tool");
      return { decision: "allow", reason: `Safe read tool ${label} inside workspace` };
    }
    if (isReadToolKind(input.toolKind)) {
      return {
        decision: "ask",
        reason: "Read tools require approval (autoAllowReadInsideWorkspace=false)",
      };
    }
  }

  // 5. Default: no pattern fired and the tool runs inside the workspace.
  return { decision: "allow", reason: "No guardrail pattern matched; tool runs inside the workspace" };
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
