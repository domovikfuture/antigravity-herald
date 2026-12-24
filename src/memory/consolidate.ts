// Memory-facts spec §3.3 — `herald memory consolidate`. When a memory fact
// file (user.md, memory.md or projects/<slug>/memory.md) is at its limit, one
// ephemeral READ-ONLY model session proposes a shorter entry list. Everything
// else here is deterministic: the proposal is validated against fixed rules
// (§6 — any failure leaves the file untouched), the previous text is backed up
// as a single-file record, the ledger entry is appended, and only then is the
// file rewritten atomically. The model never writes the file; a rollback
// (`skill rollback memory/<kind>`) restores from the backup.

import { readFileSync } from "node:fs";
import * as path from "node:path";
import type { AcpTurnResult, AgentRunner, StartSessionOptions, StartSessionResult } from "../acp/runner";
import { memoryContributionChars, memoryEntryLines, stripHtmlComments, writeMemoryFileAtomic } from "../memory";
import { redactSecrets } from "../redact";
import { raceAbort } from "../skills/learn";
import {
  appendLedger,
  hashSkillMd,
  newLedgerId,
  readFileBackup,
  readLedger,
  removeFileBackup,
  writeFileBackup,
  type LedgerEntry,
} from "../skills/ledger";
import { errorMessage } from "../util";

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
      actor: "user",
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
  opts: { cwd: string; model?: string; prompt: string; timeoutMs: number },
): Promise<string> {
  const controller = new AbortController();
  let timedOut = false;
  // setTimeout overflows to 1 ms above 2^31 - 1, so an absurd config value must not shorten the bound.
  const timeoutMs = Math.min(Math.max(1, Math.round(opts.timeoutMs)), 2_147_483_647);
  const timer = setTimeout(() => {
    timedOut = true;
    controller.abort();
  }, timeoutMs);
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
