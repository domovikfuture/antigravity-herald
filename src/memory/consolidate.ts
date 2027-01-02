// Memory-facts spec §3.3 — `herald memory consolidate`. When a memory fact
// file (user.md, memory.md or projects/<slug>/memory.md) is at its limit, one
// ephemeral READ-ONLY model session proposes a shorter entry list. Everything
// else here is deterministic: the proposal is validated against fixed rules
// (§6 — any failure leaves the file untouched), the previous text is backed up
// as a single-file record, the ledger entry is appended, and only then is the
// file rewritten atomically. The model never writes the file; a rollback
// (`skill rollback memory/<kind>`) restores from the backup.

import { existsSync, mkdirSync, readFileSync, unlinkSync } from "node:fs";
import * as path from "node:path";
import type { AcpTurnResult, AgentRunner, StartSessionOptions, StartSessionResult } from "../acp/runner";
import type { AppConfig } from "../config";
import {
  MEMORY_TEMPLATES,
  PROJECT_MEMORY_TEMPLATE,
  appendMemoryFact,
  createProjectMemoryFile,
  isDuplicateMemoryFact,
  isMemoryNearlyFull,
  memoryContributionChars,
  memoryEntryLines,
  memoryFilePath,
  memoryLimit,
  projectMemoryFileLabel,
  projectMemoryPath,
  stripHtmlComments,
  writeMemoryFileAtomic,
  type MemoryFileKind,
} from "../memory";
import { redactSecrets } from "../redact";
import {
  appendLedger,
  hashSkillMd,
  newLedgerId,
  readFileBackup,
  readLedger,
  removeFileBackup,
  writeFileBackup,
  type LedgerActor,
  type LedgerEntry,
} from "../skills/ledger";
import { errorMessage, raceAbort } from "../util";

/** The model must wrap its proposed entry list in these two markers; everything outside them is ignored prose. */
export const CONSOLIDATE_START = "<<<MEMORY";
export const CONSOLIDATE_END = "MEMORY>>>";

/**
 * System-prompt appendix of the consolidation session. The session is
 * deliberately read-only: the model only sees the entries in the user message
 * and answers with the new list between the markers — it never runs tools or
 * touches files, so a confused model cannot damage the hub home.
 */
export const CONSOLIDATE_SYSTEM_PROMPT_APPEND = [
  "You are the herald curator consolidating one memory fact file.",
  "This session is read-only: do not run tools, do not read or write files, do not run herald commands — everything you need is in the user message.",
  "Answer with the new entry list between <<<MEMORY and MEMORY>>> and nothing else: no prose, no Markdown fences, no comments.",
].join("\n");

/** The display label of a fact file, or null for anything else. */
function parseMemoryLabel(kindLabel: string): { kind: "user" | "memory" | "project"; slug?: string } | null {
  if (kindLabel === "user.md") return { kind: "user" };
  if (kindLabel === "memory.md") return { kind: "memory" };
  const project = kindLabel.match(/^projects\/([^/]+)\/memory\.md$/);
  if (project !== null) return { kind: "project", slug: project[1] };
  return null;
}

/**
 * Display name of a fact file -> ledger skill id, so backups and rollback
 * commands reuse the existing skill ledger ("user.md" -> "memory/user",
 * "memory.md" -> "memory/memory", "projects/<slug>/memory.md" ->
 * "memory/project/<slug>"). Throws for anything else — soul.md is persona
 * prose, not entries, and is never consolidated.
 */
export function memorySkillIdFromLabel(kindLabel: string): string {
  const label = parseMemoryLabel(kindLabel);
  if (label === null) throw new Error(`unknown memory file label: ${kindLabel}`);
  return label.kind === "project" ? `memory/project/${label.slug}` : `memory/${label.kind}`;
}

/** True for a ledger skill id that names a fact file (the inverse of memorySkillIdFromLabel's outputs). */
export function isMemorySkillId(value: string): boolean {
  if (value === "memory/user" || value === "memory/memory") return true;
  return /^memory\/project\/[^/]+$/.test(value);
}

/**
 * The ledger actions whose entry carries a single-file backup of a fact file
 * that `skill rollback memory/<kind>` restores: `memory_consolidate` (before
 * a consolidation), `learn` (before the reflector appends a project fact),
 * `import` (before `memory import --from-hermes` appends entries) and
 * `rollback` (before a rollback rewrites the file). A skill `import` never
 * matches: its skill id is a skill id, never `memory/…`.
 */
const RESTORABLE_MEMORY_ACTIONS: ReadonlySet<string> = new Set(["memory_consolidate", "learn", "import", "rollback"]);

/** The "what the file is for" line of the prompt — it tells the model which facts may be dropped and which must stay. */
export function consolidatePurpose(kindLabel: string): string {
  const label = parseMemoryLabel(kindLabel);
  if (label === null) throw new Error(`unknown memory file label: ${kindLabel}`);
  if (label.kind === "user") return "the user — role, preferences, standing conventions";
  if (label.kind === "memory") return "environment facts and conventions that hold in every session";
  return `what is true about the repository ${label.slug} in every task — build, test and release commands, conventions, pitfalls`;
}

/**
 * One entry as listed to the model: inline comments stripped (they are the
 * user's own notes, not facts), trimmed, and ONE leading "- " removed — the
 * model rewrites bare facts, so the dash and any comment are not echoed back.
 */
function listedEntry(entry: string): string {
  const text = stripHtmlComments(entry.replace(/\r$/, "")).trim();
  return text.startsWith("- ") ? text.slice(2).trim() : text;
}

/** The exact prompt of the consolidation session. Deterministic: identical inputs give an identical prompt. */
export function buildConsolidatePrompt(entries: readonly string[], limit: number, label: string): string {
  const purpose = consolidatePurpose(label);
  const lines = [
    `Rewrite the entries of the fact file ${label} so it fits its limit again.`,
    `What the file is for: ${purpose}`,
    "Rules:",
    "- Merge entries that overlap and reword verbose ones; drop nothing that is still true.",
    '- One fact per line: short declarative entries, every line starting with "- ".',
    "- Same language as the entries. No comments, no blank lines, no other text.",
    `- At most ${limit} characters in total (the entry lines together), and no more entries than the ${entries.length} listed now.`,
    `Output only the new entries between the markers ${CONSOLIDATE_START} and ${CONSOLIDATE_END}.`,
    "",
    `Current entries (${entries.length}):`,
    ...entries.map((entry, index) => `${index + 1}. ${listedEntry(entry)}`),
    "",
    CONSOLIDATE_START,
    CONSOLIDATE_END,
  ];
  return `${lines.join("\n")}\n`;
}

export type ConsolidateValidation = { raw: string; error?: undefined } | { raw?: undefined; error: string };

/** The closed comment blocks of `raw`, each trimmed — the prompt header a consolidation must preserve. */
function originalCommentBlocks(originalRaw: string): string {
  return (originalRaw.match(/<!--[\s\S]*?-->/g) ?? []).map((block) => block.trim()).join("\n\n");
}

/** The entry text of one validated line: the dash removed, then trimmed. */
function entryText(line: string): string {
  return line.startsWith("- ") ? line.slice(2).trim() : line;
}

/**
 * Deterministic validation of the model's proposal (spec §3.3 step 3, §6).
 * Every refusal names the rule it broke; the file is never touched on a
 * refusal. The returned `raw` keeps the original's closed comment blocks as a
 * header, then the new entry lines — so its contribution chars are exactly the
 * entry lines joined with "\n".
 */
export function validateConsolidatedMemory(
  originalRaw: string,
  output: string,
  limit: number,
  secrets: readonly string[] = [],
): ConsolidateValidation {
  // Mid-edit guard FIRST: an unterminated `<!--` would hide the rest of the
  // file from every rule below, so the user closes it and retries.
  if (originalRaw.replace(/<!--[\s\S]*?-->/g, "").includes("<!--")) {
    return { error: "the file has an unterminated comment (<!-- without -->); close it and retry" };
  }
  // Every marker pair in order. Text around the markers (prose, Markdown
  // fences) is ignored, not an error. The answer is the FIRST block that
  // holds anything: a model may echo the prompt's empty answer frame before
  // its real answer, and an echoed frame must not shadow it.
  const blocks: string[] = [];
  let at = output.indexOf(CONSOLIDATE_START);
  while (at !== -1) {
    const from = at + CONSOLIDATE_START.length;
    const close = output.indexOf(CONSOLIDATE_END, from);
    if (close === -1) break;
    blocks.push(output.slice(from, close).replace(/\r\n/g, "\n"));
    at = output.indexOf(CONSOLIDATE_START, close + CONSOLIDATE_END.length);
  }
  if (blocks.length === 0) {
    return { error: `the session output has no ${CONSOLIDATE_START} ... ${CONSOLIDATE_END} block` };
  }
  const body = blocks.find((block) => stripHtmlComments(block).trim() !== "") ?? blocks[0]!;
  const visible = stripHtmlComments(body);
  const lines = visible.split("\n");
  for (let index = 0; index < lines.length; index++) {
    const line = lines[index]!.trim();
    if (line === "") continue;
    if (!line.startsWith("- ") || line.slice(2).trim() === "") {
      const offender = line.length > 80 ? line.slice(0, 80) : line;
      return { error: `line ${index + 1} of the consolidated entries does not start with "- ": ${offender}` };
    }
  }
  const entries = lines.map((line) => entryText(line.trim())).filter((text) => text !== "");
  if (entries.length === 0) return { error: "the consolidated file has no entries" };
  const header = originalCommentBlocks(originalRaw);
  const raw = `${header === "" ? "" : `${header}\n\n`}${entries.map((text) => `- ${text}`).join("\n")}\n`;
  const afterChars = memoryContributionChars(raw);
  if (afterChars > limit) return { error: `the consolidated file would be ${afterChars} chars, over the limit of ${limit}` };
  // A consolidation makes room; reshuffling the same facts (order or blank
  // lines only) would change nothing and must not wear out the ledger.
  const originalTexts = stripHtmlComments(originalRaw)
    .split("\n")
    .map((line) => entryText(line.trim()))
    .filter((text) => text !== "")
    .sort();
  if ([...entries].sort().join("\n") === originalTexts.join("\n")) {
    return { error: "the consolidated file is the same as the current one" };
  }
  const originalCount = memoryEntryLines(originalRaw).length;
  if (entries.length > originalCount) {
    return { error: `the consolidated file has more entries than before (${entries.length} > ${originalCount})` };
  }
  // One fact per line: `memory add` refuses an exact duplicate, so a proposal
  // that repeats itself is refused the same way (Stage 1 note).
  const seen = new Set<string>();
  for (const text of entries) {
    if (seen.has(text)) return { error: `the consolidated file has a duplicate entry: ${text}` };
    seen.add(text);
  }
  if (redactSecrets(raw, [...secrets]) !== raw) return { error: "the consolidated file contains a secret" };
  return { raw };
}

export type ConsolidateStep = "read" | "empty" | "session" | "validate" | "backup" | "ledger" | "write";

export interface ConsolidateInput {
  homeDir: string;
  /** Absolute path of the fact file. */
  path: string;
  /** Display name used in every message: "user.md", "memory.md" or "projects/<slug>/memory.md". */
  kindLabel: string;
  limit: number;
  /** The model session; the tests script it. Receives buildConsolidatePrompt(...) output, returns the raw model output. */
  runSession: (prompt: string) => Promise<string>;
  dryRun?: boolean;
  nowMs?: number;
  /** Secret values the result must not contain (.env + daemon.token); default []. */
  secrets?: readonly string[];
  /** Ledger actor recorded on write; default "user" (auto-consolidation passes "curator"). */
  actor?: LedgerActor;
}

export interface ConsolidateSuccess {
  ok: true;
  line: string;
  dryRun: boolean;
  raw: string;
  /** memoryContributionChars of the file before / after the consolidation. */
  before: number;
  after: number;
  entriesBefore: number;
  entriesAfter: number;
  /** undefined for a dry run. */
  ledgerId?: string;
  /** ".backups/<file>"; undefined for a dry run. */
  backup?: string;
}

export interface ConsolidateFailure {
  ok: false;
  step: ConsolidateStep;
  /** The user-facing message WITHOUT the "error: " prefix; the CLI prints it verbatim and exits 1. */
  error: string;
  /** Set when the ledger entry was written and only the file write failed. */
  ledgerId?: string;
}

export type ConsolidateOutcome = ConsolidateSuccess | ConsolidateFailure;

/**
 * The whole consolidation procedure (spec §3.3). Ordered so the file is the
 * LAST thing touched: a failure at any step leaves it byte-identical, and the
 * error names the step. A ledger failure removes the backup it already wrote
 * (§6 — nothing changed); a write failure keeps both and the error advertises
 * the `skill rollback` command that restores the previous text.
 */
export async function consolidateMemory(input: ConsolidateInput): Promise<ConsolidateOutcome> {
  const nowMs = input.nowMs ?? Date.now();
  let raw = "";
  try {
    raw = readFileSync(input.path, "utf8");
  } catch (err) {
    // A missing file is an empty entry list (the "empty" step reports it);
    // anything else (permissions, a directory in its place) is a read failure.
    if ((err as NodeJS.ErrnoException | null)?.code !== "ENOENT") {
      return { ok: false, step: "read", error: `cannot read ${input.kindLabel} (check its permissions; nothing was changed)` };
    }
  }
  const entries = memoryEntryLines(raw);
  if (entries.length === 0) return { ok: false, step: "empty", error: "nothing to consolidate" };
  const prompt = buildConsolidatePrompt(entries, input.limit, input.kindLabel);
  let output: string;
  try {
    output = await input.runSession(prompt);
  } catch (err) {
    return { ok: false, step: "session", error: `consolidate: session failed: ${errorMessage(err)}` };
  }
  const validation = validateConsolidatedMemory(raw, output, input.limit, input.secrets ?? []);
  if (validation.error !== undefined) return { ok: false, step: "validate", error: validation.error };
  const result = validation.raw;
  const before = memoryContributionChars(raw);
  const after = memoryContributionChars(result);
  const entriesAfter = memoryEntryLines(result).length;
  if (input.dryRun === true) {
    return {
      ok: true,
      line: `would consolidate ${input.kindLabel}: ${before} → ${after} chars (${input.limit}), entries ${entries.length} → ${entriesAfter}`,
      dryRun: true,
      raw: result,
      before,
      after,
      entriesBefore: entries.length,
      entriesAfter,
    };
  }
  const skillId = memorySkillIdFromLabel(input.kindLabel);
  const ledgerId = newLedgerId(nowMs);
  let backup: string;
  try {
    backup = writeFileBackup(input.homeDir, skillId, ledgerId, {
      version: 1,
      kind: "memory_consolidate",
      skillId,
      target: input.path,
      label: input.kindLabel,
      content: raw,
    });
  } catch (err) {
    return { ok: false, step: "backup", error: `consolidate: backup failed: ${errorMessage(err)}` };
  }
  try {
    appendLedger(input.homeDir, {
      id: ledgerId,
      ts: Math.floor(nowMs / 1000),
      actor: input.actor ?? "user",
      action: "memory_consolidate",
      skillId,
      backup,
      beforeHash: hashSkillMd(raw),
      afterHash: hashSkillMd(result),
      summary: `consolidated ${input.kindLabel}: ${before} → ${after} chars (${input.limit}), entries ${entries.length} → ${entriesAfter}`,
    });
  } catch (err) {
    // §6: the ledger append failed, so the just-written backup is an orphan —
    // remove it and leave the world exactly as it was. A cleanup that fails
    // itself must not hide the ledger error.
    try {
      removeFileBackup(input.homeDir, backup);
    } catch {
      // The orphan stays in `.backups`; `curator prune` removes it with the old backups.
    }
    return { ok: false, step: "ledger", error: `consolidate: ledger failed: ${errorMessage(err)}` };
  }
  try {
    writeMemoryFileAtomic(input.path, result);
  } catch (err) {
    return {
      ok: false,
      step: "write",
      ledgerId,
      error:
        `consolidate: write failed: ${errorMessage(err)} — the previous text is in its backup; ` +
        `run "herald skill rollback ${skillId} --entry ${ledgerId}" to restore it`,
    };
  }
  return {
    ok: true,
    line: `consolidated ${input.kindLabel}: ${before} → ${after} chars (${input.limit}), entries ${entries.length} → ${entriesAfter}, backup ${ledgerId}`,
    dryRun: false,
    raw: result,
    before,
    after,
    entriesBefore: entries.length,
    entriesAfter,
    ledgerId,
    backup,
  };
}

/**
 * One ephemeral read-only session: startSession -> sendPrompt -> closeSession,
 * bounded by timeoutMs via raceAbort — a runner that ignores the abort signal
 * cannot hang the consolidation. closeSession runs even when the turn throws;
 * a timeout replaces whatever error raced it with a plain "timed out" message.
 */
export async function runConsolidateSession(
  runner: Pick<AgentRunner, "startSession" | "sendPrompt" | "closeSession">,
  opts: { cwd: string; model?: string; prompt: string; timeoutMs: number; signal?: AbortSignal },
): Promise<string> {
  const controller = new AbortController();
  let timedOut = false;
  // setTimeout overflows to 1 ms above 2^31 - 1, so an absurd config value must not shorten the bound.
  const timeoutMs = Math.min(Math.max(1, Math.round(opts.timeoutMs)), 2_147_483_647);
  const timer = setTimeout(() => {
    timedOut = true;
    controller.abort();
  }, timeoutMs);
  const external = opts.signal;
  const onExternalAbort = (): void => controller.abort();
  if (external !== undefined) {
    if (external.aborted) onExternalAbort();
    else external.addEventListener("abort", onExternalAbort, { once: true });
  }
  try {
    const startOpts: StartSessionOptions = { cwd: opts.cwd, systemPromptAppend: CONSOLIDATE_SYSTEM_PROMPT_APPEND };
    if (opts.model !== undefined) startOpts.model = opts.model;
    const aborted = "consolidation aborted";
    const started: StartSessionResult = await raceAbort(runner.startSession(startOpts), controller.signal, aborted);
    let turn: AcpTurnResult;
    try {
      turn = await raceAbort(runner.sendPrompt(started.sessionId, opts.prompt, { signal: controller.signal }), controller.signal, aborted);
      if (turn.cancelled) throw new Error("consolidation session cancelled");
    } finally {
      // Always close, also on a throw — one ephemeral session per consolidation.
      await runner.closeSession(started.sessionId);
    }
    return turn.text;
  } catch (err) {
    // Whatever else went wrong, when the timer fired the timeout is the cause worth reporting.
    if (timedOut) throw new Error(`timed out after ${timeoutMs / 1000} s`);
    throw err;
  } finally {
    clearTimeout(timer);
    external?.removeEventListener("abort", onExternalAbort);
  }
}

/**
 * `herald skill rollback memory/<kind> [--entry <id>]`: restore a single-file
 * backup of a fact file — the snapshot taken before a `memory consolidate`,
 * before the reflector appended a project fact (`learn`) or before
 * `memory import --from-hermes` appended entries (`import`). The backup record
 * carries the target path, so no path is re-derived here. Before overwriting,
 * the CURRENT text is snapshotted as a
 * `rollback` backup, so a rollback can itself be rolled back; a missing file
 * (or unreadable) has nothing to snapshot and its rollback has no `backup`.
 * Throws on every refusal — the CLI turns that into exit 1.
 */
export function rollbackMemoryFile(
  homeDir: string,
  skillId: string,
  entryId?: string,
  nowMs: number = Date.now(),
): { skillId: string; backup: string; ledgerId: string; target: string } {
  if (!isMemorySkillId(skillId)) {
    throw new Error(`not a memory file: "${skillId}" (expected memory/user, memory/memory or memory/project/<slug>)`);
  }
  const { entries } = readLedger(homeDir);
  const restorable = (entry: LedgerEntry): boolean =>
    entry.skillId === skillId && entry.backup !== undefined && RESTORABLE_MEMORY_ACTIONS.has(entry.action);
  let entry: LedgerEntry | undefined;
  if (entryId !== undefined) {
    entry = entries.find((candidate) => candidate.id === entryId);
    if (entry === undefined) throw new Error(`unknown ledger entry ${entryId}`);
    if (!restorable(entry)) throw new Error(`ledger entry ${entryId} has no backup for ${skillId}`);
  } else {
    // readLedger returns ts order, so the last restorable entry is the newest.
    entry = entries.findLast((candidate) => restorable(candidate));
    if (entry === undefined) throw new Error(`no backup to roll back to for "${skillId}"`);
  }
  const backupPath = entry.backup as string;
  const record = readFileBackup(homeDir, backupPath);
  // The record decides where the text lands, but only within the file it
  // belongs to and inside this hub home (a home copied from another machine
  // would otherwise write into the old one).
  if (record.skillId !== skillId) throw new Error(`backup ${backupPath} does not belong to ${skillId}`);
  const homeRoot = path.resolve(homeDir);
  const targetPath = path.resolve(record.target);
  if (targetPath !== homeRoot && !targetPath.startsWith(homeRoot + path.sep)) {
    throw new Error(`backup ${backupPath} restores outside the hub home: ${record.target}`);
  }
  const ledgerId = newLedgerId(nowMs);
  let current: string | null = null;
  try {
    current = readFileSync(record.target, "utf8");
  } catch {
    // Missing (or unreadable) target: nothing to snapshot, the entry gets no backup.
  }
  let snapshot: string | undefined;
  if (current !== null) {
    snapshot = writeFileBackup(homeDir, skillId, ledgerId, {
      version: 1,
      kind: "rollback",
      skillId,
      target: record.target,
      label: record.label,
      content: current,
    });
  }
  try {
    writeMemoryFileAtomic(record.target, record.content);
  } catch (err) {
    // The file is untouched, so the snapshot of the text that was about to
    // be replaced is an orphan: remove it, and never hide the write error.
    if (snapshot !== undefined) {
      try {
        removeFileBackup(homeDir, snapshot);
      } catch {
        // The orphan stays in `.backups`; `curator prune` removes it with the old backups.
      }
    }
    throw err;
  }
  appendLedger(homeDir, {
    id: ledgerId,
    ts: Math.floor(nowMs / 1000),
    actor: "user",
    action: "rollback",
    skillId,
    ...(snapshot !== undefined ? { backup: snapshot } : {}),
    // No before-hash for a file that did not exist: there was no text to hash.
    ...(current !== null ? { beforeHash: hashSkillMd(current) } : {}),
    afterHash: hashSkillMd(record.content),
    summary: `rolled back ${skillId} to ${backupPath}`,
  });
  return { skillId, backup: backupPath, ledgerId, target: record.target };
}

// ---------------------------------------------------------------------------
// Automatic consolidation (memory.autoConsolidate)
// ---------------------------------------------------------------------------

/** Default per-file cooldown between automatic consolidation attempts (5 minutes). */
export const DEFAULT_AUTO_CONSOLIDATE_COOLDOWN_MS = 5 * 60 * 1000;

export interface AutoConsolidateTarget {
  homeDir: string;
  /** Absolute path of the target fact file. */
  path: string;
  /** Display name: "user.md", "memory.md", or "projects/<slug>/memory.md". */
  kindLabel: string;
  /** Character limit for the file (`memory.projectMaxChars` / `memoryMaxChars` / `userMaxChars`). */
  limit: number;
  /** Secret values for validation redaction; default []. */
  secrets?: readonly string[];
  /** Timeout for the consolidation session in ms. */
  timeoutMs: number;
  /** Optional model id (typically `config.models.curator || undefined`). */
  model?: string;
  /** Optional abort signal (e.g. daemon teardown). */
  signal?: AbortSignal;
}

export type AutoConsolidateResult =
  | { status: "consolidated"; outcome: ConsolidateSuccess; joinedInFlight: boolean }
  | { status: "skipped"; reason: "cooldown" | "empty" | "aborted" }
  | { status: "failed"; outcome: ConsolidateFailure };

export interface MemoryAutoConsolidatorOptions {
  /** Runs one read-only consolidation session and returns the raw model output. */
  runSession: (args: {
    prompt: string;
    cwd: string;
    model?: string;
    timeoutMs: number;
    signal?: AbortSignal;
  }) => Promise<string>;
  /** Per-file cooldown in ms after a consolidation attempt; default 5 minutes. */
  cooldownMs?: number;
  /** Clock in ms; default `Date.now`. */
  nowMs?: () => number;
}

export interface MemoryAutoConsolidator {
  /**
   * Runs at most one consolidation pass for `target.path` with per-file
   * in-flight deduplication and cooldown. Never throws.
   */
  consolidate(target: AutoConsolidateTarget): Promise<AutoConsolidateResult>;
  /**
   * If a consolidation is currently in flight for `filePath`, waits for it to
   * settle (respecting `signal`) and returns its result; otherwise returns null.
   */
  waitForIdle(filePath: string, signal?: AbortSignal): Promise<AutoConsolidateResult | null>;
  /** True when a consolidation pass is currently running for `filePath`. */
  isInFlight(filePath: string): boolean;
  /** Clears per-file cooldown state (intended for tests). */
  reset(): void;
}

/**
 * Coordinates automatic memory consolidation across concurrent and rapid
 * reflections:
 * - Per-file in-flight lock ensures at most one consolidation session runs at a
 *   time for a given target file; concurrent callers join the active pass.
 * - Per-file cooldown prevents rapid consecutive reflections from looping on
 *   consolidation when a file stays near/at its budget or when the curator
 *   session fails.
 */
export function createMemoryAutoConsolidator(options: MemoryAutoConsolidatorOptions): MemoryAutoConsolidator {
  const cooldownMs = Math.max(0, options.cooldownMs ?? DEFAULT_AUTO_CONSOLIDATE_COOLDOWN_MS);
  const nowMs = options.nowMs ?? Date.now;
  const inFlight = new Map<string, Promise<AutoConsolidateResult>>();
  const lastAttemptAtMs = new Map<string, number>();

  const waitForPromise = async (
    promise: Promise<AutoConsolidateResult>,
    signal?: AbortSignal,
  ): Promise<AutoConsolidateResult> => {
    if (signal === undefined) return await promise;
    try {
      return await raceAbort(promise, signal, "consolidation aborted");
    } catch {
      return { status: "skipped", reason: "aborted" };
    }
  };

  return {
    async consolidate(target: AutoConsolidateTarget): Promise<AutoConsolidateResult> {
      const key = path.resolve(target.path);
      if (target.signal?.aborted) return { status: "skipped", reason: "aborted" };
      const existing = inFlight.get(key);
      if (existing !== undefined) {
        const res = await waitForPromise(existing, target.signal);
        return res.status === "consolidated" ? { ...res, joinedInFlight: true } : res;
      }
      const now = nowMs();
      const last = lastAttemptAtMs.get(key);
      if (last !== undefined && now - last < cooldownMs) {
        return { status: "skipped", reason: "cooldown" };
      }
      const runPromise = (async (): Promise<AutoConsolidateResult> => {
        try {
          const outcome = await consolidateMemory({
            homeDir: target.homeDir,
            path: target.path,
            kindLabel: target.kindLabel,
            limit: target.limit,
            secrets: target.secrets,
            nowMs: now,
            actor: "curator",
            runSession: (prompt) =>
              options.runSession({
                prompt,
                cwd: target.homeDir,
                model: target.model,
                timeoutMs: target.timeoutMs,
                signal: target.signal,
              }),
          });
          if (!outcome.ok && outcome.step === "empty") {
            return { status: "skipped", reason: "empty" };
          }
          if (target.signal?.aborted && !outcome.ok) {
            return { status: "skipped", reason: "aborted" };
          }
          lastAttemptAtMs.set(key, nowMs());
          if (outcome.ok) {
            return { status: "consolidated", outcome, joinedInFlight: false };
          }
          return { status: "failed", outcome };
        } catch (err) {
          if (target.signal?.aborted) {
            return { status: "skipped", reason: "aborted" };
          }
          lastAttemptAtMs.set(key, nowMs());
          return {
            status: "failed",
            outcome: { ok: false, step: "session", error: `consolidate: session failed: ${errorMessage(err)}` },
          };
        }
      })();
      inFlight.set(key, runPromise);
      try {
        return await runPromise;
      } finally {
        if (inFlight.get(key) === runPromise) {
          inFlight.delete(key);
        }
      }
    },
    async waitForIdle(filePath: string, signal?: AbortSignal): Promise<AutoConsolidateResult | null> {
      const existing = inFlight.get(path.resolve(filePath));
      if (existing === undefined) return null;
      return await waitForPromise(existing, signal);
    },
    isInFlight(filePath: string): boolean {
      return inFlight.has(path.resolve(filePath));
    },
    reset(): void {
      lastAttemptAtMs.clear();
    },
  };
}

/**
 * Convenience wrapper over `createMemoryAutoConsolidator` backed by a fresh
 * read-only curator `AgentRunner` per session (always closed in `finally`).
 */
export function createRunnerAutoConsolidator(args: {
  runnerFactory: () => AgentRunner;
  cooldownMs?: number;
  nowMs?: () => number;
}): MemoryAutoConsolidator {
  return createMemoryAutoConsolidator({
    cooldownMs: args.cooldownMs,
    nowMs: args.nowMs,
    runSession: async ({ prompt, cwd, model, timeoutMs, signal }) => {
      const runner = args.runnerFactory();
      try {
        return await runConsolidateSession(runner, { cwd, model, prompt, timeoutMs, signal });
      } finally {
        try {
          await runner.close();
        } catch {
          // Best-effort process cleanup.
        }
      }
    },
  });
}

export type MemoryFactTarget = "memory" | "user" | { project: string };

export type SaveMemoryFactSkipReason = "unreadable" | "duplicate" | "full" | "error";

export interface AutoConsolidateSummary {
  trigger: "overflow" | "near_limit";
  before: number;
  after: number;
  limit: number;
  entriesBefore: number;
  entriesAfter: number;
  ledgerId?: string;
}

export type SaveMemoryFactResult =
  | { kind: "saved"; entry: string; fact: string; autoConsolidated?: AutoConsolidateSummary }
  | { kind: "skipped"; reason: SaveMemoryFactSkipReason; fact: string; detail?: string };

export interface SaveMemoryFactArgs {
  homeDir: string;
  config: AppConfig;
  target: MemoryFactTarget;
  /** Already redacted and trimmed fact text (without leading `- `). */
  fact: string;
  taskId?: string;
  secrets?: readonly string[];
  /** Unix seconds; default `Math.floor(Date.now() / 1000)`. */
  now?: () => number;
  /** Shared auto-consolidator (when omitted, auto-consolidation is skipped). */
  autoConsolidator?: MemoryAutoConsolidator;
  /** External abort signal (e.g. daemon teardown). */
  signal?: AbortSignal;
  log?: (message: string) => void;
}

function resolveMemoryFactTarget(
  homeDir: string,
  config: AppConfig,
  target: MemoryFactTarget,
): {
  filePath: string;
  label: string;
  fileLabel: string | undefined;
  appendKind: MemoryFileKind;
  limit: number;
  template: string;
  skillId: string;
  projectSlug: string | null;
} {
  if (typeof target === "string") {
    const label = target === "user" ? "user.md" : "memory.md";
    return {
      filePath: memoryFilePath(homeDir, target),
      label,
      fileLabel: undefined,
      appendKind: target,
      limit: memoryLimit(config, target),
      template: MEMORY_TEMPLATES[target],
      skillId: memorySkillIdFromLabel(label),
      projectSlug: null,
    };
  }
  const label = projectMemoryFileLabel(target.project);
  return {
    filePath: projectMemoryPath(homeDir, target.project),
    label,
    fileLabel: label,
    appendKind: "memory",
    limit: config.memory.projectMaxChars,
    template: PROJECT_MEMORY_TEMPLATE,
    skillId: memorySkillIdFromLabel(label),
    projectSlug: target.project,
  };
}

/**
 * Persists one learned fact into `memory.md`, `user.md`, or
 * `projects/<slug>/memory.md` with backup → atomic write → `learn` ledger
 * entry. When `config.memory.autoConsolidate === true` and `autoConsolidator`
 * is provided:
 * - If adding the fact would exceed the file's char budget, runs at most ONE
 *   consolidation pass (respecting per-file in-flight lock + cooldown) and
 *   retries saving the fact once.
 * - If the write succeeds and leaves usage at >= 90% of the limit, runs at
 *   most ONE proactive consolidation pass to reclaim headroom (without failing
 *   the already-saved fact).
 * Never throws.
 */
export async function saveMemoryFactWithAutoConsolidate(args: SaveMemoryFactArgs): Promise<SaveMemoryFactResult> {
  const { homeDir, config, fact, taskId, secrets, autoConsolidator, signal, log } = args;
  const now = args.now ?? (() => Math.floor(Date.now() / 1000));
  const meta = resolveMemoryFactTarget(homeDir, config, args.target);

  try {
    // Serialize behind any in-flight consolidation on the same file so we never
    // read stale pre-consolidation text or have our write overwritten when the
    // consolidation finishes.
    let awaitedInFlight: AutoConsolidateResult | null = null;
    if (autoConsolidator?.isInFlight(meta.filePath)) {
      awaitedInFlight = await autoConsolidator.waitForIdle(meta.filePath, signal);
      if (signal?.aborted) {
        return { kind: "skipped", reason: "error", fact, detail: "aborted" };
      }
    }

    const readTarget = (): { ok: true; existed: boolean; raw: string } | { ok: false } => {
      try {
        const existed = existsSync(meta.filePath);
        const raw = existed ? readFileSync(meta.filePath, "utf8") : meta.template;
        return { ok: true, existed, raw };
      } catch {
        return { ok: false };
      }
    };

    const initial = readTarget();
    if (!initial.ok) return { kind: "skipped", reason: "unreadable", fact };
    let { existed, raw } = initial;

    if (isDuplicateMemoryFact(fact, raw)) {
      return { kind: "skipped", reason: "duplicate", fact };
    }

    let appended = appendMemoryFact(raw, fact, meta.appendKind, meta.limit, meta.fileLabel);
    let autoConsolidated: AutoConsolidateSummary | undefined;
    let consolidatedInThisCall = false;

    if (appended.error !== undefined || appended.raw === undefined) {
      const message = appended.error ?? "the fact was not saved";
      if (message.startsWith("already saved")) return { kind: "skipped", reason: "duplicate", fact };
      if (!message.includes("exceed its limit")) {
        return { kind: "skipped", reason: "error", fact, detail: message };
      }

      if (
        !config.memory.autoConsolidate ||
        autoConsolidator === undefined ||
        signal?.aborted ||
        !existed ||
        memoryEntryLines(raw).length === 0
      ) {
        return { kind: "skipped", reason: "full", fact };
      }

      const consolidated = await autoConsolidator.consolidate({
        homeDir,
        path: meta.filePath,
        kindLabel: meta.label,
        limit: meta.limit,
        secrets,
        timeoutMs: config.memory.consolidateTimeoutSec * 1000,
        model: config.models.curator || undefined,
        signal,
      });
      if (consolidated.status !== "consolidated") {
        if (consolidated.status === "failed") {
          log?.(`auto-consolidate ${meta.label} failed: ${consolidated.outcome.error}`);
        } else if (consolidated.reason === "cooldown") {
          log?.(`auto-consolidate ${meta.label} skipped (cooldown active)`);
        }
        return { kind: "skipped", reason: "full", fact };
      }

      consolidatedInThisCall = true;
      autoConsolidated = {
        trigger: "overflow",
        before: consolidated.outcome.before,
        after: consolidated.outcome.after,
        limit: meta.limit,
        entriesBefore: consolidated.outcome.entriesBefore,
        entriesAfter: consolidated.outcome.entriesAfter,
        ...(consolidated.outcome.ledgerId === undefined ? {} : { ledgerId: consolidated.outcome.ledgerId }),
      };

      const refreshed = readTarget();
      if (!refreshed.ok) return { kind: "skipped", reason: "unreadable", fact };
      existed = refreshed.existed;
      raw = refreshed.raw;

      if (isDuplicateMemoryFact(fact, raw)) {
        return { kind: "skipped", reason: "duplicate", fact };
      }

      appended = appendMemoryFact(raw, fact, meta.appendKind, meta.limit, meta.fileLabel);
      if (appended.error !== undefined || appended.raw === undefined) {
        const retryMessage = appended.error ?? "the fact was not saved";
        if (retryMessage.startsWith("already saved")) return { kind: "skipped", reason: "duplicate", fact };
        if (retryMessage.includes("exceed its limit")) {
          log?.(
            `auto-consolidate ${meta.label} freed space (${consolidated.outcome.before} → ${consolidated.outcome.after}/${meta.limit} chars), but fact still exceeds limit`,
          );
          return { kind: "skipped", reason: "full", fact };
        }
        return { kind: "skipped", reason: "error", fact, detail: retryMessage };
      }
    }

    const ledgerId = newLedgerId(now() * 1000);
    let backup: string;
    try {
      backup = writeFileBackup(homeDir, meta.skillId, ledgerId, {
        version: 1,
        kind: "learn",
        skillId: meta.skillId,
        target: meta.filePath,
        label: meta.label,
        content: raw,
      });
    } catch (err) {
      return { kind: "skipped", reason: "error", fact, detail: `backup failed: ${errorMessage(err)}; nothing was written` };
    }
    try {
      if (!existed) {
        if (meta.projectSlug !== null) createProjectMemoryFile(homeDir, meta.projectSlug);
        else mkdirSync(path.dirname(meta.filePath), { recursive: true });
      }
      writeMemoryFileAtomic(meta.filePath, appended.raw);
    } catch (err) {
      if (!existed) {
        try {
          unlinkSync(meta.filePath);
        } catch {
          // Best effort: the just-created template file stays behind.
        }
      }
      try {
        removeFileBackup(homeDir, backup);
      } catch {
        // Best effort: the orphan stays in `.backups`.
      }
      return { kind: "skipped", reason: "error", fact, detail: `write failed: ${errorMessage(err)}; nothing was written` };
    }
    try {
      appendLedger(homeDir, {
        id: ledgerId,
        ts: now(),
        actor: "agent",
        action: "learn",
        skillId: meta.skillId,
        backup,
        beforeHash: hashSkillMd(raw),
        afterHash: hashSkillMd(appended.raw),
        ...(taskId === undefined ? {} : { taskId }),
        summary: fact,
      });
    } catch (err) {
      let restored = false;
      try {
        if (existed) writeMemoryFileAtomic(meta.filePath, raw);
        else unlinkSync(meta.filePath);
        restored = true;
      } catch {
        // Best effort; the backup keeps the previous text.
      }
      if (restored) {
        try {
          removeFileBackup(homeDir, backup);
        } catch {
          // Best effort: the orphan stays in `.backups`.
        }
      }
      return {
        kind: "skipped",
        reason: "error",
        fact,
        detail: restored
          ? `ledger append failed: ${errorMessage(err)}; nothing was written`
          : `ledger append failed: ${errorMessage(err)}; the fact IS in ${meta.label}, its previous text is in ${backup} — run herald skill rollback ${meta.skillId} --entry ${ledgerId} is NOT possible (no ledger entry); restore by hand from ${backup}`,
      };
    }

    // Proactive consolidation: if this write succeeded without a prior
    // consolidation pass and pushed usage to >= 90% of the limit, run at most
    // ONE consolidation pass to keep headroom for future reflections. Any
    // failure here never invalidates the already-persisted fact.
    if (
      !consolidatedInThisCall &&
      awaitedInFlight?.status !== "consolidated" &&
      config.memory.autoConsolidate &&
      autoConsolidator !== undefined &&
      !signal?.aborted
    ) {
      const afterChars = memoryContributionChars(appended.raw);
      if (isMemoryNearlyFull(afterChars, meta.limit)) {
        const proactive = await autoConsolidator.consolidate({
          homeDir,
          path: meta.filePath,
          kindLabel: meta.label,
          limit: meta.limit,
          secrets,
          timeoutMs: config.memory.consolidateTimeoutSec * 1000,
          model: config.models.curator || undefined,
          signal,
        });
        if (proactive.status === "consolidated") {
          autoConsolidated = {
            trigger: "near_limit",
            before: proactive.outcome.before,
            after: proactive.outcome.after,
            limit: meta.limit,
            entriesBefore: proactive.outcome.entriesBefore,
            entriesAfter: proactive.outcome.entriesAfter,
            ...(proactive.outcome.ledgerId === undefined ? {} : { ledgerId: proactive.outcome.ledgerId }),
          };
        } else if (proactive.status === "failed") {
          log?.(`auto-consolidate ${meta.label} (near limit) failed: ${proactive.outcome.error}`);
        }
      }
    }

    return autoConsolidated === undefined
      ? { kind: "saved", entry: ledgerId, fact }
      : { kind: "saved", entry: ledgerId, fact, autoConsolidated };
  } catch (err) {
    return {
      kind: "skipped",
      reason: "error",
      fact,
      detail: errorMessage(err).slice(0, 300),
    };
  }
}
