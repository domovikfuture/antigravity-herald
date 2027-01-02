// Tests for memory-facts spec §3.3 (`memory consolidate`) and §6 (failure
// isolation): the read-only curator session proposes a shorter entry list,
// the deterministic validation decides, and only then backup → ledger →
// atomic write happen. The model never touches the file. All offline, each
// test in its own temp hub home.

import { afterAll, describe, expect, test } from "bun:test";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { AgentRunner, AcpTurnResult, SendPromptOptions, StartSessionOptions, StartSessionResult } from "../src/acp/runner";
import { appConfigSchema } from "../src/config";
import { appendMemoryFact, memoryContributionChars, memoryEntryLines } from "../src/memory";
import {
  CONSOLIDATE_END,
  CONSOLIDATE_START,
  CONSOLIDATE_SYSTEM_PROMPT_APPEND,
  buildConsolidatePrompt,
  consolidateMemory,
  consolidatePurpose,
  createMemoryAutoConsolidator,
  isMemorySkillId,
  memorySkillIdFromLabel,
  rollbackMemoryFile,
  runConsolidateSession,
  saveMemoryFactWithAutoConsolidate,
  validateConsolidatedMemory,
} from "../src/memory/consolidate";
import { appendLedger, hashSkillMd, readFileBackup, readLedger, writeFileBackup } from "../src/skills/ledger";

const tempDirs: string[] = [];

function makeTempHome(): string {
  const dir = mkdtempSync(join(tmpdir(), "herald-consolidate-"));
  tempDirs.push(dir);
  return dir;
}

afterAll(() => {
  while (tempDirs.length > 0) {
    rmSync(tempDirs.pop()!, { recursive: true, force: true });
  }
});

const ORIGINAL =
  "<!--\nuser.md: the user.\n-->\n\n- Uses two monitors\n- Prefers short answers\n- Works in a team of five <!-- note -->\n";
const VALID_OUTPUT_TEXT = "<<<MEMORY\n- Uses two monitors\n- Prefers short answers\nMEMORY>>>\n";

/** Writes a user.md with the standard fixture content (mode 0600 like every hub home file). */
function writeUserFile(home: string, content: string = ORIGINAL): string {
  const path = join(home, "user.md");
  writeFileSync(path, content, { encoding: "utf8", mode: 0o600 });
  return path;
}

/** The consolidated raw both the valid-output tests and the end-to-end tests expect: BOTH closed comment blocks of the original (the header one and the inline `<!-- note -->`) are kept verbatim as the header. */
const CONSOLIDATED_RAW = "<!--\nuser.md: the user.\n-->\n\n<!-- note -->\n\n- Uses two monitors\n- Prefers short answers\n";

describe("memorySkillIdFromLabel / isMemorySkillId", () => {
  test("the three fact file labels map to their ledger skill ids", () => {
    expect(memorySkillIdFromLabel("user.md")).toBe("memory/user");
    expect(memorySkillIdFromLabel("memory.md")).toBe("memory/memory");
    expect(memorySkillIdFromLabel("projects/web/memory.md")).toBe("memory/project/web");
  });

  test("anything else is refused", () => {
    expect(() => memorySkillIdFromLabel("soul.md")).toThrow("unknown memory file label: soul.md");
    expect(() => memorySkillIdFromLabel("")).toThrow("unknown memory file label: ");
    expect(() => memorySkillIdFromLabel("projects/a/b/memory.md")).toThrow("unknown memory file label: projects/a/b/memory.md");
  });

  test("isMemorySkillId accepts exactly the fact file ids", () => {
    expect(isMemorySkillId("memory/user")).toBe(true);
    expect(isMemorySkillId("memory/memory")).toBe(true);
    expect(isMemorySkillId("memory/project/web")).toBe(true);
    expect(isMemorySkillId("memory/soul")).toBe(false);
    expect(isMemorySkillId("profile/x")).toBe(false);
    expect(isMemorySkillId("memory/project/a/b")).toBe(false);
  });
});

describe("consolidatePurpose", () => {
  test("the three what-the-file-is-for lines", () => {
    expect(consolidatePurpose("user.md")).toBe("the user — role, preferences, standing conventions");
    expect(consolidatePurpose("memory.md")).toBe("environment facts and conventions that hold in every session");
    expect(consolidatePurpose("projects/web/memory.md")).toBe(
      "what is true about the repository web in every task — build, test and release commands, conventions, pitfalls",
    );
  });

  test("an unknown label throws", () => {
    expect(() => consolidatePurpose("soul.md")).toThrow("unknown memory file label: soul.md");
  });
});

describe("buildConsolidatePrompt", () => {
  test("label, purpose, limit, entry count, numbered entries, markers, one trailing newline", () => {
    const prompt = buildConsolidatePrompt(memoryEntryLines(ORIGINAL), 2500, "user.md");
    expect(prompt).toContain("the fact file user.md so it fits its limit again");
    expect(prompt).toContain("What the file is for: the user — role, preferences, standing conventions");
    expect(prompt).toContain("At most 2500 characters in total");
    expect(prompt).toContain("no more entries than the 3 listed now");
    expect(prompt).toContain("Current entries (3):");
    expect(prompt).toContain("1. Uses two monitors");
    expect(prompt).toContain("2. Prefers short answers");
    // No leading dash repeated, and the inline comment is not shown to the model.
    expect(prompt).toContain("3. Works in a team of five");
    expect(prompt).not.toContain("<!-- note -->");
    expect(prompt).not.toContain("1. - Uses");
    expect(prompt).toContain(CONSOLIDATE_START);
    expect(prompt).toContain(CONSOLIDATE_END);
    // Exactly one trailing newline.
    expect(prompt.endsWith("\n")).toBe(true);
    expect(prompt.endsWith("\n\n")).toBe(false);
    // Deterministic: two calls, one text.
    expect(prompt).toBe(buildConsolidatePrompt(memoryEntryLines(ORIGINAL), 2500, "user.md"));
  });
});

describe("validateConsolidatedMemory", () => {
  test("valid output keeps the comment blocks verbatim as the header", () => {
    const result = validateConsolidatedMemory(ORIGINAL, VALID_OUTPUT_TEXT, 2500);
    expect(result.error).toBeUndefined();
    expect(result.raw).toBe(CONSOLIDATED_RAW);
  });

  test("an original without comments produces a raw that starts with the first entry", () => {
    const original = "- Prefers short answers\n- Uses two monitors\n";
    const output = "<<<MEMORY\n- Prefers brief answers\n- Uses two monitors\nMEMORY>>>\n";
    const result = validateConsolidatedMemory(original, output, 2500);
    expect(result.error).toBeUndefined();
    expect(result.raw).toBe("- Prefers brief answers\n- Uses two monitors\n");
  });

  test("a missing marker is refused", () => {
    expect(validateConsolidatedMemory(ORIGINAL, "Here it is: - a", 2500).error).toBe(
      `the session output has no ${CONSOLIDATE_START} ... ${CONSOLIDATE_END} block`,
    );
    expect(validateConsolidatedMemory(ORIGINAL, "<<<MEMORY\n- Uses two monitors", 2500).error).toBe(
      `the session output has no ${CONSOLIDATE_START} ... ${CONSOLIDATE_END} block`,
    );
  });

  test("prose around the markers and a Markdown fence are ignored", () => {
    const output = "Here is my proposal:\n\n```\n<<<MEMORY\n- Uses two monitors\n- Prefers short answers\nMEMORY>>>\n```\nHope that helps.";
    const result = validateConsolidatedMemory(ORIGINAL, output, 2500);
    expect(result.error).toBeUndefined();
    expect(result.raw).toBe(CONSOLIDATED_RAW);
  });

  test("an echoed empty answer frame before the real answer does not shadow it; frames that are all empty have no entries", () => {
    const echoed = `<<<MEMORY\nMEMORY>>>\n${VALID_OUTPUT_TEXT}`;
    const result = validateConsolidatedMemory(ORIGINAL, echoed, 2500);
    expect(result.error).toBeUndefined();
    expect(result.raw).toBe(CONSOLIDATED_RAW);
    expect(validateConsolidatedMemory(ORIGINAL, "<<<MEMORY\nMEMORY>>>\n<<<MEMORY\n\nMEMORY>>>", 2500).error).toBe(
      "the consolidated file has no entries",
    );
    // A start marker repeated INSIDE the block is prose, refused like any other non-entry line.
    expect(validateConsolidatedMemory(ORIGINAL, `<<<MEMORY\n${VALID_OUTPUT_TEXT}`, 2500).error).toBe(
      'line 1 of the consolidated entries does not start with "- ": <<<MEMORY',
    );
  });

  test("a prose line is refused with its 1-based body line number", () => {
    expect(validateConsolidatedMemory(ORIGINAL, "<<<MEMORY\n- Uses two monitors\nPrefers short answers\nMEMORY>>>", 2500).error).toBe(
      'line 2 of the consolidated entries does not start with "- ": Prefers short answers',
    );
    // A bare `-` and a dash with no text fail the same way (trimmed to "-").
    expect(validateConsolidatedMemory(ORIGINAL, "<<<MEMORY\n- Uses two monitors\n-\nMEMORY>>>", 2500).error).toBe(
      'line 2 of the consolidated entries does not start with "- ": -',
    );
    expect(validateConsolidatedMemory(ORIGINAL, "<<<MEMORY\n- Uses two monitors\n- \nMEMORY>>>", 2500).error).toBe(
      'line 2 of the consolidated entries does not start with "- ": -',
    );
  });

  test("CRLF output gives the same raw as LF", () => {
    const crlf = "<<<MEMORY\r\n- Uses two monitors\r\n- Prefers short answers\r\nMEMORY>>>\r\n";
    const result = validateConsolidatedMemory(ORIGINAL, crlf, 2500);
    expect(result.error).toBeUndefined();
    expect(result.raw).toBe(CONSOLIDATED_RAW);
  });

  test("an empty body and a comments-only body have no entries", () => {
    expect(validateConsolidatedMemory(ORIGINAL, "<<<MEMORY\n\nMEMORY>>>", 2500).error).toBe("the consolidated file has no entries");
    expect(validateConsolidatedMemory(ORIGINAL, "<<<MEMORY\n<!-- scratch only -->\nMEMORY>>>", 2500).error).toBe(
      "the consolidated file has no entries",
    );
  });

  test("an output over the limit is refused with the numbers", () => {
    // The two kept entries are 43 chars after comments ("19 + \n + 23"), over the limit of 20.
    expect(validateConsolidatedMemory(ORIGINAL, VALID_OUTPUT_TEXT, 20).error).toBe(
      "the consolidated file would be 43 chars, over the limit of 20",
    );
  });

  test("reordered entries and extra blank lines alone are a no-op refusal", () => {
    // The SAME three entry texts, reordered and padded with blank lines.
    const output = "<<<MEMORY\n\n- Prefers short answers\n\n- Works in a team of five\n\n- Uses two monitors\n\nMEMORY>>>";
    expect(validateConsolidatedMemory(ORIGINAL, output, 2500).error).toBe("the consolidated file is the same as the current one");
  });

  test("growing the entry list is refused", () => {
    const output = "<<<MEMORY\n- Uses two monitors\n- Prefers short answers\n- Works in a team of five\n- Likes concise replies\nMEMORY>>>";
    expect(validateConsolidatedMemory(ORIGINAL, output, 2500).error).toBe(
      "the consolidated file has more entries than before (4 > 3)",
    );
  });

  test("a duplicated entry is refused: one fact per line, as `memory add` refuses an exact duplicate", () => {
    // Three lines for three entries, so neither the same-file nor the grew rule fires: only the repetition is wrong.
    const output = "<<<MEMORY\n- Uses two monitors\n- Uses two monitors\n- Prefers short answers\nMEMORY>>>";
    expect(validateConsolidatedMemory(ORIGINAL, output, 2500).error).toBe(
      "the consolidated file has a duplicate entry: Uses two monitors",
    );
  });

  test("a secret value in the result is refused; without it the same output passes", () => {
    const original = `${ORIGINAL}- Stores hunter2_password in the team vault\n`;
    const output = "<<<MEMORY\n- Uses two monitors\n- Stores hunter2_password in the team vault\nMEMORY>>>\n";
    expect(validateConsolidatedMemory(original, output, 2500, ["hunter2_password"]).error).toBe(
      "the consolidated file contains a secret",
    );
    const withoutSecrets = validateConsolidatedMemory(original, output, 2500, []);
    expect(withoutSecrets.error).toBeUndefined();
    expect(withoutSecrets.raw).toBe(
      "<!--\nuser.md: the user.\n-->\n\n<!-- note -->\n\n- Uses two monitors\n- Stores hunter2_password in the team vault\n",
    );
  });

  test("an unterminated comment in the original is a mid-edit refusal; model comments in the body are dropped", () => {
    expect(validateConsolidatedMemory(`${ORIGINAL}\n<!-- mid-edit`, VALID_OUTPUT_TEXT, 2500).error).toBe(
      "the file has an unterminated comment (<!-- without -->); close it and retry",
    );
    const result = validateConsolidatedMemory(ORIGINAL, "<<<MEMORY\n<!-- scratch -->\n- Uses two monitors\nMEMORY>>>", 2500);
    expect(result.error).toBeUndefined();
    expect(result.raw).toBe("<!--\nuser.md: the user.\n-->\n\n<!-- note -->\n\n- Uses two monitors\n");
  });
});

describe("consolidateMemory", () => {
  test("happy path: validate, backup, ledger, atomic write — in that order, with room made", async () => {
    const home = makeTempHome();
    const path = writeUserFile(home);
    let receivedPrompt: string | undefined;
    const outcome = await consolidateMemory({
      homeDir: home,
      path,
      kindLabel: "user.md",
      limit: 2500,
      runSession: async (prompt) => {
        receivedPrompt = prompt;
        return VALID_OUTPUT_TEXT;
      },
      nowMs: 1_700_000_000_000,
    });
    expect(outcome.ok).toBe(true);
    if (!outcome.ok) return;
    const before = memoryContributionChars(ORIGINAL);
    const after = memoryContributionChars(outcome.raw);
    expect(outcome.before).toBe(before);
    expect(outcome.after).toBe(after);
    expect(outcome.entriesBefore).toBe(3);
    expect(outcome.entriesAfter).toBe(2);
    expect(outcome.dryRun).toBe(false);
    expect(after).toBeLessThan(before);
    expect(outcome.ledgerId).toMatch(/^l_1700000000000_[0-9a-f]{6}$/);
    expect(outcome.backup).toBe(`.backups/${outcome.ledgerId}-memory--user.json`);
    expect(outcome.line).toBe(
      `consolidated user.md: ${before} → ${after} chars (2500), entries 3 → 2, backup ${outcome.ledgerId}`,
    );
    // The session got exactly the deterministic prompt.
    expect(receivedPrompt).toBe(buildConsolidatePrompt(memoryEntryLines(ORIGINAL), 2500, "user.md"));
    // The file now holds the validated raw; mode kept; no stray temp file.
    expect(readFileSync(path, "utf8")).toBe(outcome.raw);
    expect(statSync(path).mode & 0o777).toBe(0o600);
    expect(readdirSync(home).filter((name) => name.includes(".tmp-"))).toEqual([]);
    // The backup record carries the ORIGINAL byte-for-byte and where it restores to.
    const record = readFileBackup(home, outcome.backup!);
    expect(record.version).toBe(1);
    expect(record.kind).toBe("memory_consolidate");
    expect(record.skillId).toBe("memory/user");
    expect(record.target).toBe(path);
    expect(record.label).toBe("user.md");
    expect(record.content).toBe(ORIGINAL);
    // One ledger entry with both hashes and the summary line.
    const { entries } = readLedger(home);
    expect(entries).toHaveLength(1);
    expect(entries[0]!.id).toBe(outcome.ledgerId!);
    expect(entries[0]!.action).toBe("memory_consolidate");
    expect(entries[0]!.actor).toBe("user");
    expect(entries[0]!.skillId).toBe("memory/user");
    expect(entries[0]!.backup).toBe(outcome.backup);
    expect(entries[0]!.beforeHash).toBe(hashSkillMd(ORIGINAL));
    expect(entries[0]!.afterHash).toBe(hashSkillMd(outcome.raw));
    expect(entries[0]!.ts).toBe(1_700_000_000); // Math.floor(1_700_000_000_000 ms / 1000)
    expect(entries[0]!.summary).toBe(`consolidated user.md: ${before} → ${after} chars (2500), entries 3 → 2`);
    // The consolidation made room: an add now succeeds on the result.
    const added = appendMemoryFact(outcome.raw, "A new fact", "user", 2500);
    expect(added.error).toBeUndefined();
    expect(added.raw).not.toBeUndefined();
  });

  test("dry run: the line is printed, nothing is written anywhere", async () => {
    const home = makeTempHome();
    const path = writeUserFile(home);
    const outcome = await consolidateMemory({
      homeDir: home,
      path,
      kindLabel: "user.md",
      limit: 2500,
      runSession: async () => VALID_OUTPUT_TEXT,
      dryRun: true,
      nowMs: 1_700_000_000_000,
    });
    expect(outcome.ok).toBe(true);
    if (!outcome.ok) return;
    const before = memoryContributionChars(ORIGINAL);
    const after = memoryContributionChars(outcome.raw);
    expect(outcome.line).toBe(`would consolidate user.md: ${before} → ${after} chars (2500), entries 3 → 2`);
    expect(outcome.line).not.toContain("backup");
    expect(outcome.dryRun).toBe(true);
    expect(outcome.ledgerId).toBeUndefined();
    expect(outcome.backup).toBeUndefined();
    expect(readFileSync(path, "utf8")).toBe(ORIGINAL);
    expect(existsSync(join(home, "skills"))).toBe(false);
  });

  test("a failing session leaves the file untouched", async () => {
    const home = makeTempHome();
    const path = writeUserFile(home);
    const outcome = await consolidateMemory({
      homeDir: home,
      path,
      kindLabel: "user.md",
      limit: 2500,
      runSession: async () => {
        throw new Error("FAILED_PRECONDITION (code 400): User location is not supported");
      },
    });
    expect(outcome).toEqual({
      ok: false,
      step: "session",
      error: "consolidate: session failed: FAILED_PRECONDITION (code 400): User location is not supported",
    });
    expect(readFileSync(path, "utf8")).toBe(ORIGINAL);
    expect(existsSync(join(home, "skills"))).toBe(false);
  });

  test("invalid model output refuses at the validate step", async () => {
    const home = makeTempHome();
    const path = writeUserFile(home);
    const outcome = await consolidateMemory({
      homeDir: home,
      path,
      kindLabel: "user.md",
      limit: 2500,
      runSession: async () => "Sure, here it is:\n- Uses two monitors\n- Prefers short answers\n",
    });
    expect(outcome).toEqual({
      ok: false,
      step: "validate",
      error: `the session output has no ${CONSOLIDATE_START} ... ${CONSOLIDATE_END} block`,
    });
    expect(readFileSync(path, "utf8")).toBe(ORIGINAL);
    expect(existsSync(join(home, "skills"))).toBe(false);
  });

  test("a comment-only file and a missing file have nothing to consolidate; the session is not started", async () => {
    for (const setup of ["comment-only", "missing"] as const) {
      const home = makeTempHome();
      let sessionCalls = 0;
      let path: string | undefined;
      if (setup === "comment-only") {
        path = writeUserFile(home, "<!--\nuser.md: the user.\n-->\n");
      }
      const outcome = await consolidateMemory({
        homeDir: home,
        path: path ?? join(home, "user.md"),
        kindLabel: "user.md",
        limit: 2500,
        runSession: async () => {
          sessionCalls += 1;
          return VALID_OUTPUT_TEXT;
        },
      });
      expect(outcome).toEqual({ ok: false, step: "empty", error: "nothing to consolidate" });
      expect(sessionCalls).toBe(0);
    }
  });

  test("an unreadable fact file (a directory in its place) fails at the read step", async () => {
    const home = makeTempHome();
    const path = join(home, "user.md");
    mkdirSync(path);
    const outcome = await consolidateMemory({
      homeDir: home,
      path,
      kindLabel: "user.md",
      limit: 2500,
      runSession: async () => VALID_OUTPUT_TEXT,
    });
    expect(outcome).toEqual({
      ok: false,
      step: "read",
      error: "cannot read user.md (check its permissions; nothing was changed)",
    });
  });

  test("a failing ledger append removes the orphan backup and leaves the file alone", async () => {
    const home = makeTempHome();
    const path = writeUserFile(home);
    // The ledger append fails because its file is a directory.
    mkdirSync(join(home, "skills", ".ledger.jsonl"), { recursive: true });
    const outcome = await consolidateMemory({
      homeDir: home,
      path,
      kindLabel: "user.md",
      limit: 2500,
      runSession: async () => VALID_OUTPUT_TEXT,
      nowMs: 1_700_000_000_000,
    });
    expect(outcome.ok).toBe(false);
    if (outcome.ok) return;
    expect(outcome.step).toBe("ledger");
    expect(outcome.error.startsWith("consolidate: ledger failed:")).toBe(true);
    const backups = readdirSync(join(home, "skills", ".backups"));
    expect(backups.filter((name) => name.endsWith(".json"))).toEqual([]);
    expect(readFileSync(path, "utf8")).toBe(ORIGINAL);
  });

  test("a failing backup refuses at the backup step before any ledger entry: the file is alone", async () => {
    const home = makeTempHome();
    const path = writeUserFile(home);
    // The backup fails because .backups is a plain file, not a directory.
    mkdirSync(join(home, "skills"));
    writeFileSync(join(home, "skills", ".backups"), "not a directory\n");
    const outcome = await consolidateMemory({
      homeDir: home,
      path,
      kindLabel: "user.md",
      limit: 2500,
      runSession: async () => VALID_OUTPUT_TEXT,
      nowMs: 1_700_000_000_000,
    });
    expect(outcome.ok).toBe(false);
    if (outcome.ok) return;
    expect(outcome.step).toBe("backup");
    expect(outcome.error.startsWith("consolidate: backup failed:")).toBe(true);
    expect(outcome.ledgerId).toBeUndefined();
    expect(existsSync(join(home, "skills", ".ledger.jsonl"))).toBe(false);
    expect(readFileSync(path, "utf8")).toBe(ORIGINAL);
  });

  test("a failing write reports the ledger id and the rollback command", async () => {
    const home = makeTempHome();
    const path = writeUserFile(home);
    // Pre-create the skills dirs so backup + ledger succeed under the read-only home;
    // only the final write into `home` then fails.
    mkdirSync(join(home, "skills", ".backups"), { recursive: true });
    chmodSync(home, 0o500);
    let outcome;
    try {
      outcome = await consolidateMemory({
        homeDir: home,
        path,
        kindLabel: "user.md",
        limit: 2500,
        runSession: async () => VALID_OUTPUT_TEXT,
        nowMs: 1_700_000_000_000,
      });
    } finally {
      chmodSync(home, 0o700);
    }
    expect(outcome.ok).toBe(false);
    if (outcome.ok) return;
    expect(outcome.step).toBe("write");
    expect(readFileSync(path, "utf8")).toBe(ORIGINAL); // the failed write left the file byte-identical
    expect(outcome.ledgerId).toMatch(/^l_1700000000000_[0-9a-f]{6}$/);
    expect(outcome.error).toContain("consolidate: write failed:");
    expect(outcome.error).toContain(`herald skill rollback memory/user --entry ${outcome.ledgerId}`);
    const { entries } = readLedger(home);
    expect(entries).toHaveLength(1);
    expect(entries[0]!.action).toBe("memory_consolidate");
    expect(entries[0]!.id).toBe(outcome.ledgerId!);
    // The backup survived: it is the restore path the error advertises.
    expect(readFileBackup(home, entries[0]!.backup!).content).toBe(ORIGINAL);
  });
});

describe("runConsolidateSession", () => {
  function recordingRunner(controls: {
    start: StartSessionOptions[];
    prompts: Array<{ sessionId: string; prompt: string; opts?: SendPromptOptions }>;
    closed: string[];
    turnText?: string;
    sendPromptImpl?: () => Promise<AcpTurnResult>;
    startThrows?: Error;
  }): Pick<AgentRunner, "startSession" | "sendPrompt" | "closeSession"> {
    return {
      startSession: async (opts) => {
        if (controls.startThrows !== undefined) throw controls.startThrows;
        controls.start.push(opts);
        return { sessionId: "s-1" } as unknown as StartSessionResult;
      },
      sendPrompt: async (sessionId, prompt, opts) => {
        if (controls.sendPromptImpl !== undefined) return controls.sendPromptImpl();
        controls.prompts.push({ sessionId, prompt: prompt as string, opts });
        return { sessionId, stopReason: "end_turn", text: controls.turnText ?? "turn text", cancelled: false };
      },
      closeSession: async (sessionId) => {
        controls.closed.push(sessionId);
      },
    };
  }

  test("start → prompt → close, with the system-prompt appendix and the model", async () => {
    const controls = { start: [] as StartSessionOptions[], prompts: [] as Array<{ sessionId: string; prompt: string; opts?: SendPromptOptions }>, closed: [] as string[] };
    const home = makeTempHome();
    const runner = recordingRunner(controls);
    const text = await runConsolidateSession(runner, { cwd: home, model: "gemini-4-hydrogen-low", prompt: "the prompt", timeoutMs: 5_000 });
    expect(text).toBe("turn text");
    expect(controls.start).toEqual([
      { cwd: home, model: "gemini-4-hydrogen-low", systemPromptAppend: CONSOLIDATE_SYSTEM_PROMPT_APPEND },
    ]);
    expect(controls.prompts).toHaveLength(1);
    expect(controls.prompts[0]!.sessionId).toBe("s-1");
    expect(controls.prompts[0]!.prompt).toBe("the prompt");
    expect(controls.prompts[0]!.opts?.signal).toBeInstanceOf(AbortSignal);
    expect(controls.closed).toEqual(["s-1"]);
    // Without a model the option is absent, not undefined.
    await runConsolidateSession(runner, { cwd: home, prompt: "second", timeoutMs: 5_000 });
    expect(controls.start).toHaveLength(2);
    expect("model" in controls.start[1]!).toBe(false);
  });

  test("a stuck session is cut off by the timeout, but the session is still closed", async () => {
    const controls = { start: [] as StartSessionOptions[], prompts: [] as Array<{ sessionId: string; prompt: string; opts?: SendPromptOptions }>, closed: [] as string[] };
    const runner = recordingRunner({ ...controls, sendPromptImpl: () => new Promise<AcpTurnResult>(() => {}) });
    await expect(
      runConsolidateSession(runner, { cwd: "/tmp", prompt: "p", timeoutMs: 20 }),
    ).rejects.toThrow("timed out after 0.02 s");
    expect(controls.closed).toEqual(["s-1"]);
  });

  test("a failing startSession propagates and never closes a session", async () => {
    const controls = { start: [] as StartSessionOptions[], prompts: [] as Array<{ sessionId: string; prompt: string; opts?: SendPromptOptions }>, closed: [] as string[] };
    const runner = recordingRunner({ ...controls, startThrows: new Error("runner is offline") });
    await expect(
      runConsolidateSession(runner, { cwd: "/tmp", prompt: "p", timeoutMs: 5_000 }),
    ).rejects.toThrow("runner is offline");
    expect(controls.closed).toEqual([]);
  });
});

describe("rollbackMemoryFile", () => {
  test("refuses a snapshot of another file and one that restores outside the hub home; the file is untouched", async () => {
    const home = makeTempHome();
    const path = writeUserFile(home);
    const outcome = await consolidateMemory({
      homeDir: home,
      path,
      kindLabel: "user.md",
      limit: 2500,
      runSession: async () => VALID_OUTPUT_TEXT,
      nowMs: 1_700_000_000_000,
    });
    expect(outcome.ok).toBe(true);
    if (!outcome.ok) return;
    const recordFile = join(home, "skills", outcome.backup!);
    const record = JSON.parse(readFileSync(recordFile, "utf8")) as Record<string, string>;
    writeFileSync(recordFile, JSON.stringify({ ...record, skillId: "memory/memory" }));
    expect(() => rollbackMemoryFile(home, "memory/user", outcome.ledgerId)).toThrow(
      `backup ${outcome.backup} does not belong to memory/user`,
    );
    writeFileSync(recordFile, JSON.stringify({ ...record, target: "/somewhere-else/user.md" }));
    expect(() => rollbackMemoryFile(home, "memory/user", outcome.ledgerId)).toThrow(
      `backup ${outcome.backup} restores outside the hub home: /somewhere-else/user.md`,
    );
    expect(readFileSync(path, "utf8")).toBe(outcome.raw);
    expect(readdirSync(join(home, "skills", ".backups"))).toEqual([`${outcome.ledgerId}-memory--user.json`]);
    expect(readLedger(home).entries).toHaveLength(1);
  });

  test("a failing rollback write leaves the file alone, removes the snapshot it just took and writes no ledger entry", async () => {
    const home = makeTempHome();
    const path = writeUserFile(home);
    const outcome = await consolidateMemory({
      homeDir: home,
      path,
      kindLabel: "user.md",
      limit: 2500,
      runSession: async () => VALID_OUTPUT_TEXT,
      nowMs: 1_700_000_000_000,
    });
    expect(outcome.ok).toBe(true);
    if (!outcome.ok) return;
    // The skills dirs exist, so the snapshot succeeds; only the write into the read-only home fails.
    chmodSync(home, 0o500);
    let thrown: unknown;
    try {
      rollbackMemoryFile(home, "memory/user", outcome.ledgerId);
    } catch (err) {
      thrown = err;
    } finally {
      chmodSync(home, 0o700);
    }
    expect(thrown).toBeInstanceOf(Error);
    expect(readFileSync(path, "utf8")).toBe(outcome.raw);
    expect(readdirSync(join(home, "skills", ".backups"))).toEqual([`${outcome.ledgerId}-memory--user.json`]);
    expect(readLedger(home).entries).toHaveLength(1);
  });

  test("restores the consolidated file to its backup, and a second rollback rolls the rollback back", async () => {
    const home = makeTempHome();
    const path = writeUserFile(home);
    const outcome = await consolidateMemory({
      homeDir: home,
      path,
      kindLabel: "user.md",
      limit: 2500,
      runSession: async () => VALID_OUTPUT_TEXT,
      nowMs: 1_700_000_000_000,
    });
    expect(outcome.ok).toBe(true);
    if (!outcome.ok) return;
    const consolidated = readFileSync(path, "utf8");
    expect(consolidated).toBe(outcome.raw);

    const first = rollbackMemoryFile(home, "memory/user", outcome.ledgerId, 1_700_000_060_000);
    expect(first.skillId).toBe("memory/user");
    expect(first.backup).toBe(outcome.backup!);
    expect(first.target).toBe(path);
    expect(first.ledgerId).toMatch(/^l_1700000060000_[0-9a-f]{6}$/);
    expect(readFileSync(path, "utf8")).toBe(ORIGINAL);
    const entries = readLedger(home).entries;
    expect(entries).toHaveLength(2);
    expect(entries[1]!.action).toBe("rollback");
    expect(entries[1]!.actor).toBe("user");
    expect(entries[1]!.skillId).toBe("memory/user");
    expect(entries[1]!.id).toBe(first.ledgerId);
    expect(entries[1]!.backup).not.toBeUndefined();
    expect(entries[1]!.summary).toBe(`rolled back memory/user to ${outcome.backup}`);
    expect(entries[1]!.beforeHash).toBe(hashSkillMd(consolidated));
    expect(entries[1]!.afterHash).toBe(hashSkillMd(ORIGINAL));
    // The rollback's own backup snapshots the text it replaced, so it can be undone.
    const snapshot = readFileBackup(home, entries[1]!.backup!);
    expect(snapshot.kind).toBe("rollback");
    expect(snapshot.content).toBe(consolidated);

    // Newest restorable entry wins: the rollback's snapshot brings the consolidated text back.
    const second = rollbackMemoryFile(home, "memory/user", undefined, 1_700_000_120_000);
    expect(second.backup).toBe(entries[1]!.backup!);
    expect(readFileSync(path, "utf8")).toBe(consolidated);
    expect(readLedger(home).entries).toHaveLength(3);
  });

  test("refuses non-memory ids, unknown entries, and entries without a usable backup", () => {
    const home = makeTempHome();
    expect(() => rollbackMemoryFile(home, "profile/x")).toThrow(
      'not a memory file: "profile/x" (expected memory/user, memory/memory or memory/project/<slug>)',
    );
    expect(() => rollbackMemoryFile(home, "memory/project/web")).toThrow('no backup to roll back to for "memory/project/web"');
    const other = makeTempHome();
    const entry = appendLedger(other, {
      actor: "user",
      action: "memory_consolidate",
      skillId: "memory/user",
      backup: ".backups/l_x-memory--user.json",
      summary: "consolidated elsewhere",
    });
    expect(() => rollbackMemoryFile(other, "memory/user", "l_missing")).toThrow("unknown ledger entry l_missing");
    expect(() => rollbackMemoryFile(other, "memory/project/web", entry.id)).toThrow(
      `ledger entry ${entry.id} has no backup for memory/project/web`,
    );
  });

  test("a learn entry (a fact the reflector appended) is restorable: the rollback brings the previous facts file back", () => {
    const home = makeTempHome();
    const path = join(home, "projects", "web", "memory.md");
    mkdirSync(join(home, "projects", "web"), { recursive: true });
    const previous = "<!-- note -->\n";
    writeFileSync(path, `${previous}\n- Run bun test before every commit.\n`, { encoding: "utf8", mode: 0o600 });
    const skillId = "memory/project/web";
    const backup = writeFileBackup(home, skillId, "l_1700000050_abcdef", {
      version: 1,
      kind: "learn",
      skillId,
      target: path,
      label: "projects/web/memory.md",
      content: previous,
    });
    appendLedger(home, {
      id: "l_1700000050_abcdef",
      ts: 1_700_000_050,
      actor: "agent",
      action: "learn",
      skillId,
      taskId: "t_1",
      backup,
      beforeHash: hashSkillMd(previous),
      afterHash: hashSkillMd(readFileSync(path, "utf8")),
      summary: "Run bun test before every commit.",
    });

    const rolled = rollbackMemoryFile(home, skillId, "l_1700000050_abcdef", 1_700_000_060_000);
    expect(rolled.backup).toBe(backup);
    expect(readFileSync(path, "utf8")).toBe(previous);
    expect(readLedger(home).entries.map((entry) => entry.action)).toEqual(["learn", "rollback"]);
    // Without --entry the newest restorable entry is the rollback's own snapshot: this redoes the learn.
    rollbackMemoryFile(home, skillId, undefined, 1_700_000_070_000);
    expect(readFileSync(path, "utf8")).toBe(`${previous}\n- Run bun test before every commit.\n`);
  });

  test("recreates a deleted fact file and records the rollback without a current snapshot", async () => {
    const home = makeTempHome();
    const path = writeUserFile(home);
    const outcome = await consolidateMemory({
      homeDir: home,
      path,
      kindLabel: "user.md",
      limit: 2500,
      runSession: async () => VALID_OUTPUT_TEXT,
      nowMs: 1_700_000_000_000,
    });
    expect(outcome.ok).toBe(true);
    if (!outcome.ok) return;
    rmSync(path);
    const result = rollbackMemoryFile(home, "memory/user", outcome.ledgerId, 1_700_000_060_000);
    expect(result.target).toBe(path);
    expect(readFileSync(path, "utf8")).toBe(ORIGINAL);
    expect(result.backup).toBe(outcome.backup!);
    const entries = readLedger(home).entries;
    expect(entries).toHaveLength(2);
    expect(entries[1]!.action).toBe("rollback");
    // The deleted file had no text to snapshot, so this rollback has nothing to undo.
    expect(entries[1]!.backup).toBeUndefined();
    expect(entries[1]!.summary).toBe(`rolled back memory/user to ${outcome.backup}`);
  });

  test("a project facts file round-trips end to end", async () => {
    const home = makeTempHome();
    mkdirSync(join(home, "projects", "web"), { recursive: true });
    const path = join(home, "projects", "web", "memory.md");
    const original = "<!--\nweb facts.\n-->\n\n- bun test\n- bun x tsc --noEmit\n";
    writeFileSync(path, original, { encoding: "utf8", mode: 0o600 });
    const outcome = await consolidateMemory({
      homeDir: home,
      path,
      kindLabel: "projects/web/memory.md",
      limit: 2500,
      runSession: async () => "<<<MEMORY\n- bun test\nMEMORY>>>\n",
      nowMs: 1_700_000_000_000,
    });
    expect(outcome.ok).toBe(true);
    if (!outcome.ok) return;
    expect(outcome.ledgerId).toMatch(/^l_1700000000000_[0-9a-f]{6}$/);
    expect(outcome.backup).toBe(`.backups/${outcome.ledgerId}-memory--project--web.json`);
    expect(readLedger(home).entries[0]!.skillId).toBe("memory/project/web");
    expect(readFileSync(path, "utf8")).toBe(outcome.raw);
    const result = rollbackMemoryFile(home, "memory/project/web", outcome.ledgerId, 1_700_000_060_000);
    expect(result.target).toBe(path);
    expect(readFileSync(path, "utf8")).toBe(original);
    expect(readLedger(home).entries[1]!.skillId).toBe("memory/project/web");
  });
});

describe("memory.autoConsolidate — auto-consolidator & saveMemoryFactWithAutoConsolidate", () => {
  test("runConsolidateSession aborts promptly on external signal and still closes the session", async () => {
    const closed: string[] = [];
    const runner: Pick<AgentRunner, "startSession" | "sendPrompt" | "closeSession"> = {
      startSession: async () => ({ sessionId: "s-abort" }) as unknown as StartSessionResult,
      sendPrompt: async () => new Promise<AcpTurnResult>(() => {}),
      closeSession: async (sid) => {
        closed.push(sid);
      },
    };
    const ac = new AbortController();
    setTimeout(() => ac.abort(), 15);
    await expect(
      runConsolidateSession(runner, { cwd: "/tmp", prompt: "p", timeoutMs: 10_000, signal: ac.signal }),
    ).rejects.toThrow("consolidation aborted");
    expect(closed).toEqual(["s-abort"]);
  });

  test("auto-consolidates on overflow and retries saving the fact once for projects/<slug>/memory.md and memory.md", async () => {
    const home = makeTempHome();
    const projPath = join(home, "projects", "demo", "memory.md");
    mkdirSync(join(home, "projects", "demo"), { recursive: true });
    const initialProj =
      "<!-- demo facts -->\n- Always run bun test before committing any change to the repository.\n- Always run bun x tsc --noEmit before committing any change to the repository.\n";
    writeFileSync(projPath, initialProj, { encoding: "utf8", mode: 0o600 });

    const memPath = join(home, "memory.md");
    const initialMem =
      "<!-- hub memory -->\n- Staging environment listens on port 47311 with hot reload enabled.\n- Production environment listens on port 47310 behind local loopback.\n";
    writeFileSync(memPath, initialMem, { encoding: "utf8", mode: 0o600 });

    const config = appConfigSchema.parse({
      memory: { projectMaxChars: 160, memoryMaxChars: 155, autoConsolidate: true },
    });

    let calls = 0;
    const consolidator = createMemoryAutoConsolidator({
      cooldownMs: 60_000,
      nowMs: () => 1_700_000_000_000,
      runSession: async ({ prompt }) => {
        calls += 1;
        if (prompt.includes("projects/demo/memory.md")) {
          return "<<<MEMORY\n- Run bun test and tsc --noEmit before commit.\nMEMORY>>>\n";
        }
        return "<<<MEMORY\n- Ports: prod 47310, staging 47311.\nMEMORY>>>\n";
      },
    });

    const projRes = await saveMemoryFactWithAutoConsolidate({
      homeDir: home,
      config,
      target: { project: "demo" },
      fact: "Use temp git fixtures in tests.",
      taskId: "t_1",
      now: () => 1_700_000_000,
      autoConsolidator: consolidator,
    });
    expect(projRes.kind).toBe("saved");
    if (projRes.kind === "saved") {
      expect(projRes.autoConsolidated?.trigger).toBe("overflow");
      expect(projRes.autoConsolidated!.after).toBeLessThan(projRes.autoConsolidated!.before);
    }
    expect(readFileSync(projPath, "utf8")).toContain("- Use temp git fixtures in tests.");
    expect(readFileSync(projPath, "utf8")).toContain("- Run bun test and tsc --noEmit before commit.");

    const memRes = await saveMemoryFactWithAutoConsolidate({
      homeDir: home,
      config,
      target: "memory",
      fact: "Node >= 24 is on PATH.",
      now: () => 1_700_000_001,
      autoConsolidator: consolidator,
    });
    expect(memRes.kind).toBe("saved");
    if (memRes.kind === "saved") {
      expect(memRes.autoConsolidated?.trigger).toBe("overflow");
    }
    expect(readFileSync(memPath, "utf8")).toContain("- Node >= 24 is on PATH.");
    expect(calls).toBe(2);

    const ledger = readLedger(home).entries;
    expect(ledger.filter((e) => e.action === "memory_consolidate").map((e) => e.actor)).toEqual(["curator", "curator"]);
    expect(ledger.filter((e) => e.action === "learn").map((e) => e.skillId)).toEqual([
      "memory/project/demo",
      "memory/memory",
    ]);
  });

  test("proactive consolidation runs once when usage reaches >=90% after a successful write", async () => {
    const home = makeTempHome();
    const userPath = join(home, "user.md");
    // 84 chars initially; adding "- Prefers bun." (+15 chars) -> 99/105 = 94.2% >= 90%.
    writeFileSync(
      userPath,
      "- Prefers concise technical replies with exact file paths.\n- Uses macOS arm64 daily.\n",
      { encoding: "utf8", mode: 0o600 },
    );
    const config = appConfigSchema.parse({ memory: { userMaxChars: 105, autoConsolidate: true } });
    let calls = 0;
    const consolidator = createMemoryAutoConsolidator({
      cooldownMs: 60_000,
      nowMs: () => 1_700_000_000_000,
      runSession: async () => {
        calls += 1;
        return "<<<MEMORY\n- Concise replies with paths; macOS arm64.\n- Prefers bun.\nMEMORY>>>\n";
      },
    });
    const res = await saveMemoryFactWithAutoConsolidate({
      homeDir: home,
      config,
      target: "user",
      fact: "Prefers bun.",
      now: () => 1_700_000_000,
      autoConsolidator: consolidator,
    });
    expect(calls).toBe(1);
    expect(res.kind).toBe("saved");
    if (res.kind === "saved") {
      expect(res.autoConsolidated?.trigger).toBe("near_limit");
      expect(res.autoConsolidated!.after).toBeLessThan(res.autoConsolidated!.before);
    }
    const finalText = readFileSync(userPath, "utf8");
    expect(finalText).toContain("- Prefers bun.");
    expect(memoryContributionChars(finalText)).toBeLessThan(80);
  });

  test("cooldown prevents infinite consolidation loops on rapid consecutive saves, then allows again after expiry", async () => {
    const home = makeTempHome();
    const memPath = join(home, "memory.md");
    writeFileSync(
      memPath,
      "- First long fact taking up almost all of the available character budget here.\n",
      { encoding: "utf8", mode: 0o600 },
    );
    const config = appConfigSchema.parse({ memory: { memoryMaxChars: 90, autoConsolidate: true } });
    let clockMs = 1_700_000_000_000;
    let calls = 0;
    const consolidator = createMemoryAutoConsolidator({
      cooldownMs: 60_000,
      nowMs: () => clockMs,
      runSession: async () => {
        calls += 1;
        if (calls === 1) {
          // Frees a small amount, but not enough for a huge fact.
          return "<<<MEMORY\n- First long fact still taking up almost all of the available budget.\nMEMORY>>>\n";
        }
        return "<<<MEMORY\n- Short fact.\nMEMORY>>>\n";
      },
    });

    // Attempt 1: runs consolidation once, still doesn't fit -> falls back cleanly to full.
    const r1 = await saveMemoryFactWithAutoConsolidate({
      homeDir: home,
      config,
      target: "memory",
      fact: "A second fact that is way too long to fit yet.",
      now: () => Math.floor(clockMs / 1000),
      autoConsolidator: consolidator,
    });
    expect(r1).toEqual({ kind: "skipped", reason: "full", fact: "A second fact that is way too long to fit yet." });
    expect(calls).toBe(1);

    // Attempt 2 (10 s later, still inside 60 s cooldown): does NOT run consolidation again.
    clockMs += 10_000;
    const r2 = await saveMemoryFactWithAutoConsolidate({
      homeDir: home,
      config,
      target: "memory",
      fact: "Another fact during cooldown window.",
      now: () => Math.floor(clockMs / 1000),
      autoConsolidator: consolidator,
    });
    expect(r2).toEqual({ kind: "skipped", reason: "full", fact: "Another fact during cooldown window." });
    expect(calls).toBe(1);

    // Attempt 3 (after cooldown expires): consolidates again and persists the fact!
    clockMs += 60_000;
    const r3 = await saveMemoryFactWithAutoConsolidate({
      homeDir: home,
      config,
      target: "memory",
      fact: "Another fact after cooldown expires.",
      now: () => Math.floor(clockMs / 1000),
      autoConsolidator: consolidator,
    });
    expect(calls).toBe(2);
    expect(r3.kind).toBe("saved");
    expect(readFileSync(memPath, "utf8")).toContain("- Another fact after cooldown expires.");
  });

  test("per-file in-flight lock deduplicates concurrent consolidations and avoids lost writes", async () => {
    const home = makeTempHome();
    const projPath = join(home, "projects", "demo", "memory.md");
    mkdirSync(join(home, "projects", "demo"), { recursive: true });
    writeFileSync(
      projPath,
      "- Verbose entry number one filling up the project memory file budget completely.\n- Verbose entry number two also filling up the project memory file budget.\n",
      { encoding: "utf8", mode: 0o600 },
    );
    const config = appConfigSchema.parse({ memory: { projectMaxChars: 165, autoConsolidate: true } });

    let sessionCalls = 0;
    let releaseSession!: (output: string) => void;
    let markStarted!: () => void;
    const startedPromise = new Promise<void>((resolve) => {
      markStarted = resolve;
    });

    const consolidator = createMemoryAutoConsolidator({
      cooldownMs: 60_000,
      nowMs: () => 1_700_000_000_000,
      runSession: async () => {
        sessionCalls += 1;
        markStarted();
        return await new Promise<string>((resolve) => {
          releaseSession = resolve;
        });
      },
    });

    const p1 = saveMemoryFactWithAutoConsolidate({
      homeDir: home,
      config,
      target: { project: "demo" },
      fact: "Fact A from reflection 1.",
      taskId: "t_1",
      now: () => 1_700_000_000,
      autoConsolidator: consolidator,
    });
    await startedPromise;
    expect(consolidator.isInFlight(projPath)).toBe(true);

    // Concurrent second save while consolidation is in flight waits for the active pass.
    const p2 = saveMemoryFactWithAutoConsolidate({
      homeDir: home,
      config,
      target: { project: "demo" },
      fact: "Fact B from reflection 2.",
      taskId: "t_2",
      now: () => 1_700_000_001,
      autoConsolidator: consolidator,
    });

    releaseSession("<<<MEMORY\n- Compacted base entries.\nMEMORY>>>\n");
    const [r1, r2] = await Promise.all([p1, p2]);
    expect(sessionCalls).toBe(1);
    expect(consolidator.isInFlight(projPath)).toBe(false);
    expect(r1.kind).toBe("saved");
    expect(r2.kind).toBe("saved");
    const finalRaw = readFileSync(projPath, "utf8");
    expect(finalRaw).toContain("- Compacted base entries.");
    expect(finalRaw).toContain("- Fact A from reflection 1.");
    expect(finalRaw).toContain("- Fact B from reflection 2.");
  });

  test("autoConsolidate: false preserves legacy skip behavior without starting a session", async () => {
    const home = makeTempHome();
    const memPath = join(home, "memory.md");
    const original = "- Existing fact taking up almost all available space here.\n";
    writeFileSync(memPath, original, { encoding: "utf8", mode: 0o600 });
    const config = appConfigSchema.parse({ memory: { memoryMaxChars: 65, autoConsolidate: false } });
    let calls = 0;
    const consolidator = createMemoryAutoConsolidator({
      runSession: async () => {
        calls += 1;
        return "<<<MEMORY\n- Short.\nMEMORY>>>\n";
      },
    });
    const res = await saveMemoryFactWithAutoConsolidate({
      homeDir: home,
      config,
      target: "memory",
      fact: "New fact that exceeds limit.",
      autoConsolidator: consolidator,
    });
    expect(calls).toBe(0);
    expect(res).toEqual({ kind: "skipped", reason: "full", fact: "New fact that exceeds limit." });
    expect(readFileSync(memPath, "utf8")).toBe(original);
  });

  test("consolidation failure falls back cleanly to full without throwing", async () => {
    const home = makeTempHome();
    const memPath = join(home, "memory.md");
    const original = "- Existing fact taking up almost all available space here.\n";
    writeFileSync(memPath, original, { encoding: "utf8", mode: 0o600 });
    const config = appConfigSchema.parse({ memory: { memoryMaxChars: 65, autoConsolidate: true } });
    const logs: string[] = [];
    const consolidator = createMemoryAutoConsolidator({
      runSession: async () => {
        throw new Error("curator offline");
      },
    });
    const res = await saveMemoryFactWithAutoConsolidate({
      homeDir: home,
      config,
      target: "memory",
      fact: "New fact that exceeds limit.",
      autoConsolidator: consolidator,
      log: (msg) => logs.push(msg),
    });
    expect(res).toEqual({ kind: "skipped", reason: "full", fact: "New fact that exceeds limit." });
    expect(readFileSync(memPath, "utf8")).toBe(original);
    expect(logs.some((line) => line.includes("auto-consolidate memory.md failed") && line.includes("curator offline"))).toBe(true);
  });
});
