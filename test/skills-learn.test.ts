// Task 16: the reflector (src/skills/learn.ts) — spec §7.4 two-turn protocol
// with a scripted fake runner, parsing, the three modes, events / notices,
// failure isolation. Temp hub homes only; no model calls, no real ~/.agy-hub.

import { afterAll, describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Database } from "bun:sqlite";
import { appConfigSchema, ensureUserDirs, type AppConfig } from "../src/config";
import { openDatabase } from "../src/db";
import { completeTask, createTask, getTask, listMessagesSince, listTaskEvents, type TaskRecord } from "../src/kanban/state";
import type {
  AcpTurnResult,
  SendPromptOptions,
  StartSessionOptions,
  StartSessionResult,
} from "../src/acp/runner";
import {
  REFLECTOR_SYSTEM_PROMPT_APPEND,
  ReflectionParseError,
  WRITING_DISCIPLINE,
  buildReflectionPrompt,
  buildWritePrompt,
  describeReflection,
  extractJsonObject,
  parseCandidates,
  parseLessons,
  reflectOnTask,
  type ReflectionDeps,
  type ReflectionInput,
} from "../src/skills/learn";
import { listProposals, proposalsDir } from "../src/skills/apply";

const tempDirs: string[] = [];
afterAll(() => {
  for (const dir of tempDirs) rmSync(dir, { recursive: true, force: true });
});

const SECRET = ["hunter", "two", "value"].join("-"); // a planted .env value, built at runtime
const USE_WHEN = "Use when a worker turn times out. Retry the task once.";

// ---------------------------------------------------------------------------
// Fake runner
// ---------------------------------------------------------------------------

type Turn = string | { throw: string } | { hang: true };

class FakeRunner {
  readonly startCalls: StartSessionOptions[] = [];
  readonly prompts: { sessionId: string; prompt: string; opts?: SendPromptOptions }[] = [];
  readonly closedSessions: string[] = [];
  readonly signals: AbortSignal[] = [];
  closed = 0;

  constructor(
    private readonly turns: Turn[],
    private readonly startError?: string,
  ) {}

  async startSession(opts: StartSessionOptions): Promise<StartSessionResult> {
    this.startCalls.push(opts);
    if (this.startError !== undefined) throw new Error(this.startError);
    return { sessionId: "s_refl", agentCapabilities: {}, loadSessionSupported: false, systemPromptAppendSupported: false };
  }
  async loadSession(): Promise<StartSessionResult> {
    throw new Error("FakeRunner: no loadSession");
  }
  async sendPrompt(sessionId: string, prompt: string, opts?: SendPromptOptions): Promise<AcpTurnResult> {
    this.prompts.push({ sessionId, prompt, opts });
    if (opts?.signal) this.signals.push(opts.signal);
    const turn = this.turns[this.prompts.length - 1] ?? "ok";
    if (typeof turn === "string") return { sessionId, stopReason: "end_turn", text: turn, cancelled: false };
    if ("throw" in turn) throw new Error(turn.throw);
    return new Promise<AcpTurnResult>((resolve) => {
      const signal = opts?.signal;
      if (!signal || signal.aborted) {
        resolve({ sessionId, stopReason: "cancelled", text: "", cancelled: true });
        return;
      }
      signal.addEventListener(
        "abort",
        () => resolve({ sessionId, stopReason: "cancelled", text: "", cancelled: true }),
        { once: true },
      );
    });
  }
  async cancel(): Promise<void> {}
  async closeSession(sessionId: string): Promise<void> {
    this.closedSessions.push(sessionId);
  }
  async close(): Promise<void> {
    this.closed += 1;
  }
}

// ---------------------------------------------------------------------------
// Harness
// ---------------------------------------------------------------------------

interface Harness {
  home: string;
  config: AppConfig;
  db: Database;
  task: TaskRecord;
  deps: (runner: FakeRunner, extra?: Partial<ReflectionDeps>) => ReflectionDeps;
  input: (extra?: Partial<ReflectionInput>) => ReflectionInput;
  notices: string[];
}

function makeHome(configOverrides: Record<string, unknown> = {}): { home: string; config: AppConfig } {
  const home = mkdtempSync(join(tmpdir(), "agyhub-learn-"));
  tempDirs.push(home);
  ensureUserDirs(home);
  const raw = {
    profile: "test",
    wsPort: 47390,
    projects: [{ slug: "demo", paths: [join(home, "demo")] }],
    ...configOverrides,
  };
  writeFileSync(join(home, "config.json"), JSON.stringify(raw));
  return { home, config: appConfigSchema.parse(raw) };
}

function makeHarness(
  _runner: FakeRunner,
  options: { config?: Record<string, unknown>; projectSlug?: string | null; deps?: Partial<ReflectionDeps>; judgeText?: string } = {},
): Harness {
  const { home, config } = makeHome(options.config);
  const db = openDatabase(join(home, "hub.db"));
  const projectSlug = options.projectSlug === undefined ? "demo" : options.projectSlug;
  const task = createTask(
    db,
    { title: "Ship the retry helper", body: "Add a retry around worker turns.", projectSlug: "demo", workflow: "gated" },
    1000,
  );
  completeTask(db, task.id, "Worker text\nCommits:\nfeat: retry", 2000);
  const stored = getTask(db, task.id)!;
  const notices: string[] = [];
  return {
    home,
    config,
    db,
    task: stored,
    notices,
    deps: (r, extra) => ({
      homeDir: home,
      config,
      db,
      runner: r,
      secrets: [SECRET],
      now: () => 3000,
      notify: (text) => notices.push(text),
      ...extra,
    }),
    input: (extra) => ({
      taskId: stored.id,
      title: stored.title,
      body: stored.body,
      projectSlug,
      outcomeKind: "done",
      summary: stored.resultSummary,
      judgeText: options.judgeText ?? "Verdict: PASS\nNon-blocking notes: timeouts were transient here.",
      failCount: 0,
      events: listTaskEvents(db, stored.id).map((e) => ({ kind: e.kind, payload: e.payload, createdAt: e.createdAt })),
      ...extra,
    }),
  };
}

const CANDIDATES_NEW = JSON.stringify({
  candidates: [{ scope: "profile", target: "NEW", workingTitle: "Retry a worker once after a timeout" }],
  reason: "the judge noted timeouts are transient",
});
const LESSON_CREATE = {
  scope: "profile",
  op: "create",
  name: "retry-after-timeout",
  description: USE_WHEN,
  rationale: "timeouts are transient",
  body: "Retry the task once after a worker timeout before treating it as a failure.",
};
const LESSON_PATCH = {
  scope: "profile",
  op: "patch",
  name: "deploy-checklist",
  rationale: "a checklist without the timeout step is incomplete",
  patch: { mode: "append", text: "- Retry a timed-out worker turn once before failing the task." },
};
const lessonsJson = (...lessons: unknown[]): string => JSON.stringify({ lessons });

function existingSkill(home: string, name: string, body: string): void {
  const dir = join(home, "skills", name);
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  writeFileSync(
    join(dir, "SKILL.md"),
    `---\nname: ${name}\ndescription: Use when shipping a release to production.\n---\n\n${body}\n`,
    { mode: 0o600 },
  );
}

function eventsOf(h: Harness, kind?: string) {
  const all = listTaskEvents(h.db, h.task.id);
  return kind === undefined ? all : all.filter((e) => e.kind === kind);
}

function chatOf(h: Harness) {
  return listMessagesSince(h.db, 0).filter((m) => m.role === "system");
}

const skillFile = (home: string, name: string, project?: string): string =>
  join(home, ...(project ? ["projects", project, "skills"] : ["skills"]), name, "SKILL.md");

// ---------------------------------------------------------------------------
// Prompt builders
// ---------------------------------------------------------------------------

describe("buildReflectionPrompt", () => {
  const base: ReflectionInput = {
    taskId: "t_1",
    title: "Ship it",
    body: "Body text",
    projectSlug: "demo",
    outcomeKind: "done",
    summary: "Worker text",
    errorText: null,
    judgeText: "Verdict: PASS\nNon-blocking notes: be careful",
    failCount: 1,
    events: [
      { kind: "created", payload: { a: 1 }, createdAt: 1 },
      { kind: "waiting_approval", payload: { approvalId: "ap_1" }, createdAt: 2 },
    ],
  };

  test("is deterministic and renders task, outcome, judge text, events and the index", () => {
    const index = "Skills:\n- alpha — Use when alpha.";
    const prompt = buildReflectionPrompt(base, index, 2);
    expect(prompt).toBe(buildReflectionPrompt(base, index, 2));
    expect(prompt).toContain("Task t_1 — outcome: done");
    expect(prompt).toContain("Project: demo");
    expect(prompt).toContain("Title: Ship it");
    expect(prompt).toContain("Body:\nBody text");
    expect(prompt).toContain("Outcome summary / worker text:\nWorker text");
    expect(prompt).not.toContain("Error:");
    expect(prompt).toContain("Judge text:\nVerdict: PASS\nNon-blocking notes: be careful");
    expect(prompt).toContain("- created {\"a\":1}");
    expect(prompt).toContain("- waiting_approval {\"approvalId\":\"ap_1\"}");
    expect(prompt).toContain("Current skills index:\nSkills:\n- alpha — Use when alpha.");
    expect(prompt).toContain("Select at most 2 candidates");
    expect(prompt).toContain('"candidates":[{"scope":"profile|project","target":"<existing name>|NEW","workingTitle":"one line"}]');
    expect(prompt).toContain('Reply {"candidates":[]} when nothing generalises.');
    expect(prompt.endsWith("Reply with ONLY one JSON object — no prose, no code fences.")).toBe(true);
  });

  test("omits empty sections, prints (none) / (no skills yet), and truncates long fields", () => {
    const prompt = buildReflectionPrompt(
      { taskId: "t_2", title: "T", projectSlug: null, outcomeKind: "failed", body: "", summary: "", errorText: "boom", events: [] },
      "",
      3,
    );
    expect(prompt).toContain("outcome: failed");
    expect(prompt).toContain("Project: (none)");
    expect(prompt).not.toContain("Body:");
    expect(prompt).not.toContain("Outcome summary");
    expect(prompt).toContain("Error:\nboom");
    expect(prompt).not.toContain("Judge text:");
    expect(prompt).toContain("Task events:\n(none)");
    expect(prompt).toContain("Current skills index:\n(no skills yet)");
    expect(prompt).toContain("Select at most 3 candidates");

    const long = buildReflectionPrompt({ ...base, body: "x".repeat(5000), judgeText: "j".repeat(7000) }, "", 1);
    expect(long).toContain("x".repeat(4000));
    expect(long).not.toContain("x".repeat(4001));
    expect(long).toContain("j".repeat(6000));
    expect(long).not.toContain("j".repeat(6001));
  });

  test("carries the writing discipline", () => {
    const prompt = buildReflectionPrompt(base, "", 1);
    for (const phrase of [
      "Lessons, not logs",
      "Use when",
      "Never describe this task's specifics",
      "never become tasks",
      "never touch repositories",
      "Nothing worth remembering",
      "No secrets",
    ]) {
      expect(WRITING_DISCIPLINE).toContain(phrase);
      expect(prompt).toContain(phrase);
    }
  });
});

describe("buildWritePrompt", () => {
  test("renders every candidate with its current text or (new skill), the discipline and both lesson shapes", () => {
    const prompt = buildWritePrompt(
      [
        { scope: "profile", target: "deploy-checklist", workingTitle: "Add the retry step" },
        { scope: "project", target: "NEW", workingTitle: "Retry policy for demo" },
      ],
      ["---\nname: deploy-checklist\n---\nStep one.", null],
    );
    expect(prompt).toBe(
      buildWritePrompt(
        [
          { scope: "profile", target: "deploy-checklist", workingTitle: "Add the retry step" },
          { scope: "project", target: "NEW", workingTitle: "Retry policy for demo" },
        ],
        ["---\nname: deploy-checklist\n---\nStep one.", null],
      ),
    );
    expect(prompt).toContain("1. [profile] target=deploy-checklist — Add the retry step\nCurrent skill text:\n---\nname: deploy-checklist\n---\nStep one.");
    expect(prompt).toContain("2. [project] target=NEW — Retry policy for demo\nCurrent skill text:\n(new skill)");
    expect(prompt).toContain(WRITING_DISCIPLINE);
    expect(prompt).toContain('"lessons":[{"scope":"profile","op":"create","name":"<kebab-name>","description":"Use when <trigger>. <what it does>."');
    expect(prompt).toContain('"lessons":[{"scope":"profile","op":"patch","name":"<existing name>","rationale":"one line","patch":{"mode":"append","text":"…"}}]}');
    expect(prompt).toContain('"replace_section"');
    expect(prompt).toContain("patch.text");
    expect(prompt).toContain("Exactly one lesson per candidate");
  });

  test("a long skill text is truncated to 6000 characters", () => {
    const prompt = buildWritePrompt([{ scope: "profile", target: "big", workingTitle: "t" }], ["y".repeat(8000)]);
    expect(prompt).toContain("y".repeat(6000));
    expect(prompt).not.toContain("y".repeat(6001));
  });
});

// ---------------------------------------------------------------------------
// Parsing
// ---------------------------------------------------------------------------

describe("extractJsonObject", () => {
  test("returns the first balanced block from plain, fenced and prose-wrapped answers", () => {
    expect(extractJsonObject('{"a":1}')).toBe('{"a":1}');
    expect(extractJsonObject('Sure:\n```json\n{"a":{"b":2}}\n```\nDone.')).toBe('{"a":{"b":2}}');
    expect(extractJsonObject('text {"a":1} more {"b":2}')).toBe('{"a":1}');
  });

  test("ignores braces inside strings and returns null for none or truncated JSON", () => {
    expect(extractJsonObject('{"a":"}","b":{"c":"{\\"}"}}')).toBe('{"a":"}","b":{"c":"{\\"}"}}');
    expect(extractJsonObject("no json here")).toBeNull();
    expect(extractJsonObject('{"a":{"b":1}')).toBeNull();
  });
});

describe("parseCandidates / parseLessons", () => {
  test("parses fenced answers, strips extra keys, defaults scope, dedupes targets and slices to max", () => {
    const text = `Here you go:\n\`\`\`\n{"candidates":[
      {"scope":"profile","target":"retry-after-timeout","workingTitle":"a","extra":true},
      {"target":"retry-after-timeout","workingTitle":"dup"},
      {"scope":"project","target":"NEW","workingTitle":"b"}
    ],"reason":"r","note":"x"}\n\`\`\``;
    expect(parseCandidates(text)).toEqual([
      { scope: "profile", target: "retry-after-timeout", workingTitle: "a" },
      { scope: "project", target: "NEW", workingTitle: "b" },
    ]);
    expect(parseCandidates(text, 1)).toEqual([{ scope: "profile", target: "retry-after-timeout", workingTitle: "a" }]);
    expect(parseCandidates('{"candidates":[]}')).toEqual([]);

    const lessons = parseLessons(
      lessonsJson({ ...LESSON_CREATE, extra: 1 }, { ...LESSON_PATCH, heading: null }, { ...LESSON_CREATE, name: "third" }),
      2,
    );
    expect(lessons).toHaveLength(2);
    expect(lessons[0]).toEqual({
      scope: "profile",
      op: "create",
      name: "retry-after-timeout",
      description: USE_WHEN,
      rationale: "timeouts are transient",
      body: "Retry the task once after a worker timeout before treating it as a failure.",
    });
    expect(lessons[1]).toEqual({
      scope: "profile",
      op: "patch",
      name: "deploy-checklist",
      rationale: "a checklist without the timeout step is incomplete",
      patch: { mode: "append", text: "- Retry a timed-out worker turn once before failing the task." },
    });
    expect(parseLessons(lessonsJson({ ...LESSON_PATCH, patch: { mode: "replace_section", heading: "## Steps", text: "x" } }))[0]!.patch).toEqual({
      mode: "replace_section",
      heading: "## Steps",
      text: "x",
    });
  });

  test("throws ReflectionParseError for missing, invalid or mis-shaped JSON", () => {
    for (const bad of ["nothing", "```json\n{broken}\n```", '{"candidates":"no"}', '{"candidates":[{"target":"","workingTitle":"x"}]}', '{"other":1}']) {
      expect(() => parseCandidates(bad)).toThrow(ReflectionParseError);
    }
    // An array-wrapped answer still yields the first balanced object.
    expect(parseCandidates('[{"candidates":[]}]')).toEqual([]);
    for (const bad of ["nope", '{"lessons":"no"}', '{"lessons":[{"op":"delete","name":"x"}]}', '{"lessons":[{"op":"patch","name":"x","patch":{"mode":"append"}}]}', '{"lessons":[{"op":"create","name":""}]}']) {
      expect(() => parseLessons(bad)).toThrow(ReflectionParseError);
    }
    try {
      parseLessons('{"lessons":[{"op":"weird","name":"x"}]}');
    } catch (err) {
      expect(err).toBeInstanceOf(ReflectionParseError);
      expect((err as ReflectionParseError).text).toContain('"op":"weird"');
    }
  });
});

// ---------------------------------------------------------------------------
// reflectOnTask
// ---------------------------------------------------------------------------

describe("reflectOnTask", () => {
  test("auto mode: two turns in one session apply a create + a patch, record skill_learned and announce once", async () => {
    const runner = new FakeRunner([
      JSON.stringify({
        candidates: [
          { scope: "profile", target: "NEW", workingTitle: "Retry a worker once after a timeout" },
          { scope: "profile", target: "deploy-checklist", workingTitle: "Add the retry step" },
        ],
      }),
      lessonsJson(LESSON_PATCH, LESSON_CREATE),
    ]);
    const h = makeHarness(runner);
    existingSkill(h.home, "deploy-checklist", "1. Run the gates.");

    const outcome = await reflectOnTask(h.deps(runner), h.input());

    expect(outcome.kind).toBe("applied");
    if (outcome.kind !== "applied") return;
    expect(outcome.applied.map((l) => [l.op, l.name]).sort()).toEqual([
      ["create", "retry-after-timeout"],
      ["patch", "deploy-checklist"],
    ]);
    expect(outcome.rejected).toEqual([]);

    // One session, two prompts, closed once, with the reflector model and system prompt.
    expect(runner.startCalls).toHaveLength(1);
    expect(runner.startCalls[0]!.cwd).toBe(h.home);
    expect(runner.startCalls[0]!.model).toBe(h.config.models.reflector);
    expect(runner.startCalls[0]!.systemPromptAppend).toBe(REFLECTOR_SYSTEM_PROMPT_APPEND);
    expect(REFLECTOR_SYSTEM_PROMPT_APPEND).toContain("read-only");
    expect(REFLECTOR_SYSTEM_PROMPT_APPEND).toContain("exactly one JSON object");
    expect(runner.prompts).toHaveLength(2);
    expect(runner.prompts[0]!.sessionId).toBe("s_refl");
    expect(runner.prompts[0]!.prompt).toContain("Ship the retry helper");
    expect(runner.prompts[0]!.prompt).toContain("Non-blocking notes: timeouts were transient");
    expect(runner.prompts[0]!.prompt).toContain("- deploy-checklist — Use when shipping a release to production.");
    expect(runner.prompts[1]!.prompt).toContain("target=deploy-checklist");
    expect(runner.prompts[1]!.prompt).toContain("1. Run the gates.");
    expect(runner.prompts[1]!.prompt).toContain("(new skill)");
    expect(runner.signals).toHaveLength(2);
    expect(runner.closedSessions).toEqual(["s_refl"]);

    // Skills on disk.
    expect(existsSync(skillFile(h.home, "retry-after-timeout"))).toBe(true);
    expect(readFileSync(skillFile(h.home, "deploy-checklist"), "utf8")).toContain("Retry a timed-out worker turn once");

    // Events + one system chat message + one notice.
    const learned = eventsOf(h, "skill_learned");
    expect(learned).toHaveLength(1);
    expect(eventsOf(h, "skill_reflection_skipped")).toEqual([]);
    const payload = learned[0]!.payload as { lessons: Array<{ op: string; skillId: string; summary: string }>; rejected: unknown[] };
    expect(payload.lessons.map((l) => [l.op, l.skillId]).sort()).toEqual([
      ["create", "profile/retry-after-timeout"],
      ["patch", "profile/deploy-checklist"],
    ]);
    expect(payload.lessons.every((l) => typeof l.summary === "string")).toBe(true);
    expect(payload.rejected).toEqual([]);
    expect(learned[0]!.createdAt).toBe(3000);
    const chat = chatOf(h);
    expect(chat).toHaveLength(1);
    expect(chat[0]!.taskId).toBe(h.task.id);
    expect(chat[0]!.source).toBe("system");
    expect(chat[0]!.content).toContain(`🎓 Skills updated after ${h.task.id}: `);
    expect(chat[0]!.content).toContain("+ retry-after-timeout (created)");
    expect(chat[0]!.content).toMatch(/~ deploy-checklist \(\+\d+ lines\)/);
    expect(h.notices).toEqual([chat[0]!.content]);
  });

  test("an existing candidate is looked up by name AND scope: a same-name skill in another tier is never injected", async () => {
    // Profile and project skills with the same name; the project one shadows the profile one in the catalog.
    const seed = (home: string): void => {
      existingSkill(home, "deploy-checklist", "PROFILE-TIER-BODY: run the gates.");
      const projectDir = join(home, "projects", "demo", "skills", "deploy-checklist");
      mkdirSync(projectDir, { recursive: true, mode: 0o700 });
      writeFileSync(
        join(projectDir, "SKILL.md"),
        "---\nname: deploy-checklist\ndescription: Use when shipping a release to production.\n---\n\nPROJECT-TIER-BODY: run the gates.\n",
        { mode: 0o600 },
      );
    };

    const profileRunner = new FakeRunner([
      JSON.stringify({ candidates: [{ scope: "profile", target: "deploy-checklist", workingTitle: "Add the retry step" }] }),
      lessonsJson(LESSON_PATCH),
    ]);
    const hp = makeHarness(profileRunner);
    seed(hp.home);
    await reflectOnTask(hp.deps(profileRunner), hp.input());
    expect(profileRunner.prompts[1]!.prompt).toContain("PROFILE-TIER-BODY");
    expect(profileRunner.prompts[1]!.prompt).not.toContain("PROJECT-TIER-BODY");

    const projectRunner = new FakeRunner([
      JSON.stringify({ candidates: [{ scope: "project", target: "deploy-checklist", workingTitle: "Add the retry step" }] }),
      lessonsJson({ ...LESSON_PATCH, scope: "project" }),
    ]);
    const hj = makeHarness(projectRunner);
    seed(hj.home);
    await reflectOnTask(hj.deps(projectRunner), hj.input());
    expect(projectRunner.prompts[1]!.prompt).toContain("PROJECT-TIER-BODY");
    expect(projectRunner.prompts[1]!.prompt).not.toContain("PROFILE-TIER-BODY");

    // A candidate whose tier has no such skill is treated as new (no text from another tier leaks in).
    const freshRunner = new FakeRunner([
      JSON.stringify({ candidates: [{ scope: "project", target: "profile-only-skill", workingTitle: "t" }] }),
      lessonsJson({ ...LESSON_PATCH, scope: "project", name: "profile-only-skill" }),
    ]);
    const hf = makeHarness(freshRunner);
    existingSkill(hf.home, "profile-only-skill", "ONLY-IN-PROFILE-BODY");
    await reflectOnTask(hf.deps(freshRunner), hf.input());
    expect(freshRunner.prompts[1]!.prompt).toContain("(new skill)");
    expect(freshRunner.prompts[1]!.prompt).not.toContain("ONLY-IN-PROFILE-BODY");
  });

  test("the terminal task record is byte-identical before and after the reflection", async () => {
    const runner = new FakeRunner([CANDIDATES_NEW, lessonsJson(LESSON_CREATE)]);
    const h = makeHarness(runner);
    const before = getTask(h.db, h.task.id);
    await reflectOnTask(h.deps(runner), h.input());
    expect(getTask(h.db, h.task.id)).toEqual(before);
    expect(getTask(h.db, h.task.id)!.status).toBe("done");
  });

  test("propose mode stores a pending proposal, records skill_proposed and writes no skill", async () => {
    const runner = new FakeRunner([CANDIDATES_NEW, lessonsJson(LESSON_CREATE)]);
    const h = makeHarness(runner, { config: { skills: { autoLearn: "propose" } } });

    const outcome = await reflectOnTask(h.deps(runner), h.input());

    expect(outcome.kind).toBe("proposed");
    if (outcome.kind !== "proposed") return;
    expect(outcome.lessons.map((l) => l.name)).toEqual(["retry-after-timeout"]);
    expect(existsSync(join(proposalsDir(h.home), `${outcome.proposalId}.json`))).toBe(true);
    const stored = JSON.parse(readFileSync(join(proposalsDir(h.home), `${outcome.proposalId}.json`), "utf8")) as Record<string, unknown>;
    expect(stored.status).toBe("pending");
    expect(stored.taskId).toBe(h.task.id);
    expect(stored.actor).toBe("agent");
    expect(listProposals(h.home).proposals).toHaveLength(1);
    expect(existsSync(skillFile(h.home, "retry-after-timeout"))).toBe(false);
    const proposed = eventsOf(h, "skill_proposed");
    expect(proposed).toHaveLength(1);
    expect(proposed[0]!.payload).toMatchObject({
      proposalId: outcome.proposalId,
      lessons: [{ op: "create", scope: "profile", name: "retry-after-timeout" }],
    });
    expect(eventsOf(h, "skill_learned")).toEqual([]);
    expect(chatOf(h)).toHaveLength(1);
    expect(chatOf(h)[0]!.content).toContain(`🎓 Skill proposal ${outcome.proposalId}: retry-after-timeout (create)`);
    expect(chatOf(h)[0]!.content).toContain(`agy-hub skill proposals apply ${outcome.proposalId} | drop ${outcome.proposalId}`);
    expect(h.notices).toHaveLength(1);
  });

  test("off: no session at all, skipped(auto_learn_off) and the event", async () => {
    const runner = new FakeRunner([CANDIDATES_NEW, lessonsJson(LESSON_CREATE)]);
    const h = makeHarness(runner, { config: { skills: { autoLearn: "off" } } });
    const outcome = await reflectOnTask(h.deps(runner), h.input());
    expect(outcome).toEqual({ kind: "skipped", reason: "auto_learn_off" });
    expect(runner.startCalls).toHaveLength(0);
    expect(runner.prompts).toHaveLength(0);
    expect(eventsOf(h, "skill_reflection_skipped").map((e) => e.payload)).toEqual([{ reason: "auto_learn_off" }]);
    expect(chatOf(h)).toEqual([]);
    expect(existsSync(skillFile(h.home, "retry-after-timeout"))).toBe(false);
  });

  test("maxLessonsPerTask 0 skips without a session", async () => {
    const runner = new FakeRunner([]);
    const h = makeHarness(runner, { config: { skills: { maxLessonsPerTask: 0 } } });
    const outcome = await reflectOnTask(h.deps(runner), h.input());
    expect(outcome.kind).toBe("skipped");
    expect(outcome.kind === "skipped" && outcome.reason).toBe("auto_learn_off");
    expect(runner.startCalls).toHaveLength(0);
    expect(eventsOf(h, "skill_reflection_skipped")[0]!.payload).toMatchObject({ reason: "auto_learn_off" });
  });

  test('{"candidates":[]} -> nothing_to_learn after exactly one prompt, nothing written', async () => {
    const runner = new FakeRunner(['Here: {"candidates":[]} — routine task.']);
    const h = makeHarness(runner);
    const outcome = await reflectOnTask(h.deps(runner), h.input());
    expect(outcome).toEqual({ kind: "skipped", reason: "nothing_to_learn" });
    expect(runner.prompts).toHaveLength(1);
    expect(runner.closedSessions).toEqual(["s_refl"]);
    expect(eventsOf(h, "skill_reflection_skipped").map((e) => e.payload)).toEqual([{ reason: "nothing_to_learn" }]);
    expect(chatOf(h)).toEqual([]);
    expect(listProposals(h.home).proposals).toEqual([]);
    expect(existsSync(join(h.home, "skills", "retry-after-timeout"))).toBe(false);
  });

  test("invalid JSON on turn 1 or turn 2 -> parse_failed, nothing written, no proposal", async () => {
    const h1 = makeHarness(new FakeRunner(["I cannot decide."]));
    const o1 = await reflectOnTask(h1.deps(new FakeRunner([])), h1.input());
    expect(o1.kind).toBe("skipped");
    expect(o1.kind === "skipped" && o1.reason).toBe("parse_failed");

    const runner2 = new FakeRunner([CANDIDATES_NEW, '{"lessons":[{"op":"delete","name":"x"}]}']);
    const h2 = makeHarness(runner2);
    const o2 = await reflectOnTask(h2.deps(runner2), h2.input());
    expect(o2.kind).toBe("skipped");
    expect(o2.kind === "skipped" && o2.reason).toBe("parse_failed");
    expect(o2.kind === "skipped" && typeof o2.detail).toBe("string");
    expect(runner2.prompts).toHaveLength(2);
    expect(existsSync(skillFile(h2.home, "retry-after-timeout"))).toBe(false);
    expect(listProposals(h2.home).proposals).toEqual([]);
    expect(eventsOf(h2, "skill_reflection_skipped").map((e) => e.payload.reason)).toEqual(["parse_failed"]);
    expect(eventsOf(h2, "skill_learned")).toEqual([]);
    expect(chatOf(h2)).toEqual([]);
  });

  test("at most maxLessonsPerTask lessons are applied (candidates and lessons are sliced)", async () => {
    const three = JSON.stringify({
      candidates: [
        { scope: "profile", target: "NEW", workingTitle: "a" },
        { scope: "profile", target: "NEW", workingTitle: "b" },
        { scope: "profile", target: "NEW", workingTitle: "c" },
      ],
    });
    const runner = new FakeRunner([
      three,
      lessonsJson(LESSON_CREATE, { ...LESSON_CREATE, name: "second-skill" }, { ...LESSON_CREATE, name: "third-skill" }),
    ]);
    const h = makeHarness(runner, { config: { skills: { maxLessonsPerTask: 2 } } });
    const outcome = await reflectOnTask(h.deps(runner), h.input());
    expect(outcome.kind).toBe("applied");
    if (outcome.kind !== "applied") return;
    expect(outcome.applied).toHaveLength(2);
    expect(outcome.applied.map((l) => l.name).sort()).toEqual(["retry-after-timeout", "second-skill"]);
    expect(existsSync(skillFile(h.home, "third-skill"))).toBe(false);
    expect(runner.prompts[1]!.prompt).toContain("2. [profile] target=NEW");
    expect(runner.prompts[1]!.prompt).not.toContain("3. [profile] target=NEW");
  });

  test("model unavailable: startSession throws, sendPrompt throws, or quota text -> skipped(model_unavailable), nothing written", async () => {
    const notStarted = new FakeRunner([CANDIDATES_NEW, lessonsJson(LESSON_CREATE)], "FAILED_PRECONDITION (code 400): User location is not supported");
    const h1 = makeHarness(notStarted);
    const o1 = await reflectOnTask(h1.deps(notStarted), h1.input());
    expect(o1.kind).toBe("skipped");
    expect(o1.kind === "skipped" && o1.reason).toBe("model_unavailable");
    expect(o1.kind === "skipped" && o1.detail).toContain("FAILED_PRECONDITION");
    expect(notStarted.prompts).toHaveLength(0);
    expect(notStarted.closedSessions).toEqual([]);
    expect(eventsOf(h1, "skill_reflection_skipped").map((e) => e.payload.reason)).toEqual(["model_unavailable"]);
    expect(existsSync(skillFile(h1.home, "retry-after-timeout"))).toBe(false);

    const throwing = new FakeRunner([{ throw: "Connection error.: getaddrinfo ENOTFOUND api.z.ai" }, lessonsJson(LESSON_CREATE)]);
    const h2 = makeHarness(throwing);
    const o2 = await reflectOnTask(h2.deps(throwing), h2.input());
    expect(o2.kind === "skipped" && o2.reason).toBe("model_unavailable");
    expect(throwing.closedSessions).toEqual(["s_refl"]);
    expect(existsSync(skillFile(h2.home, "retry-after-timeout"))).toBe(false);

    const quota = new FakeRunner([CANDIDATES_NEW, "⚠ RESOURCE_EXHAUSTED (code 429)"]);
    const h3 = makeHarness(quota);
    const o3 = await reflectOnTask(h3.deps(quota), h3.input());
    expect(o3).toEqual({ kind: "skipped", reason: "model_unavailable", detail: "quota" });
    expect(existsSync(skillFile(h3.home, "retry-after-timeout"))).toBe(false);
    expect(chatOf(h3)).toEqual([]);
  });

  test("timeout: a hanging turn is aborted, the session closed, skipped(timeout) recorded", async () => {
    const runner = new FakeRunner([{ hang: true }, lessonsJson(LESSON_CREATE)]);
    const h = makeHarness(runner);
    const started = Date.now();
    const outcome = await reflectOnTask(h.deps(runner, { timeoutMs: 50 }), h.input());
    expect(Date.now() - started).toBeLessThan(2000);
    expect(outcome).toEqual({ kind: "skipped", reason: "timeout" });
    expect(runner.signals[0]!.aborted).toBe(true);
    expect(runner.closedSessions).toEqual(["s_refl"]);
    expect(eventsOf(h, "skill_reflection_skipped").map((e) => e.payload)).toEqual([{ reason: "timeout" }]);
    expect(existsSync(skillFile(h.home, "retry-after-timeout"))).toBe(false);
  });

  test("external abort: failed(aborted), session closed, no event written", async () => {
    const runner = new FakeRunner([{ hang: true }, lessonsJson(LESSON_CREATE)]);
    const h = makeHarness(runner);
    const controller = new AbortController();
    const pending = reflectOnTask(h.deps(runner, { signal: controller.signal }), h.input());
    await new Promise((resolve) => setTimeout(resolve, 20));
    controller.abort();
    const outcome = await pending;
    expect(outcome).toEqual({ kind: "failed", reason: "aborted" });
    expect(runner.closedSessions).toEqual(["s_refl"]);
    expect(eventsOf(h, "skill_reflection_skipped")).toEqual([]);
    expect(eventsOf(h, "skill_learned")).toEqual([]);
    expect(chatOf(h)).toEqual([]);
  });

  test("a project lesson needs input.projectSlug: without it nothing_to_learn-style skip (no_project); with it the project tier is written", async () => {
    const projectCandidate = JSON.stringify({ candidates: [{ scope: "project", target: "NEW", workingTitle: "demo retry policy" }] });
    const projectLesson = { ...LESSON_CREATE, scope: "project", name: "demo-retry-policy" };

    const runner1 = new FakeRunner([projectCandidate, lessonsJson(projectLesson)]);
    const h1 = makeHarness(runner1, { projectSlug: null });
    const o1 = await reflectOnTask(h1.deps(runner1), h1.input());
    expect(o1).toEqual({ kind: "skipped", reason: "no_project" });
    expect(existsSync(skillFile(h1.home, "demo-retry-policy"))).toBe(false);
    expect(existsSync(skillFile(h1.home, "demo-retry-policy", "demo"))).toBe(false);
    expect(eventsOf(h1, "skill_reflection_skipped").map((e) => e.payload)).toEqual([{ reason: "no_project" }]);

    const runner2 = new FakeRunner([projectCandidate, lessonsJson(projectLesson)]);
    const h2 = makeHarness(runner2);
    const o2 = await reflectOnTask(h2.deps(runner2), h2.input());
    expect(o2.kind).toBe("applied");
    expect(existsSync(skillFile(h2.home, "demo-retry-policy", "demo"))).toBe(true);
    expect(existsSync(skillFile(h2.home, "demo-retry-policy"))).toBe(false);
  });

  test("a project lesson mixed with a profile one keeps the profile lesson; the project one is dropped", async () => {
    const runner = new FakeRunner([
      JSON.stringify({
        candidates: [
          { scope: "project", target: "NEW", workingTitle: "demo only" },
          { scope: "profile", target: "NEW", workingTitle: "retry" },
        ],
      }),
      lessonsJson({ ...LESSON_CREATE, scope: "project", name: "demo-only" }, LESSON_CREATE),
    ]);
    const h = makeHarness(runner, { projectSlug: null });
    const outcome = await reflectOnTask(h.deps(runner), h.input());
    expect(outcome.kind).toBe("applied");
    if (outcome.kind !== "applied") return;
    expect(outcome.applied.map((l) => l.skillId)).toEqual(["profile/retry-after-timeout"]);
    expect(existsSync(skillFile(h.home, "demo-only"))).toBe(false);
  });

  test("all lessons rejected (forbidden pattern) -> failed with the reasons and skill_reflection_skipped { reason: 'failed' }", async () => {
    const runner = new FakeRunner([CANDIDATES_NEW, lessonsJson(LESSON_CREATE)]);
    const h = makeHarness(runner, { config: { skills: { forbiddenPatterns: ["^Retry the task once"] } } });
    const outcome = await reflectOnTask(h.deps(runner), h.input());
    expect(outcome.kind).toBe("failed");
    expect(outcome.kind === "failed" && outcome.reason.startsWith("all 1 lesson(s) rejected: retry-after-timeout: ")).toBe(true);
    expect(existsSync(skillFile(h.home, "retry-after-timeout"))).toBe(false);
    const skippedEvents = eventsOf(h, "skill_reflection_skipped");
    expect(skippedEvents).toHaveLength(1);
    expect(skippedEvents[0]!.payload.reason).toBe("failed");
    expect(String(skippedEvents[0]!.payload.error)).toContain("all 1 lesson(s) rejected");
    expect(chatOf(h)).toEqual([]);
  });

  test("secrets in lesson text are stored redacted; the notice and the prompt inputs are redacted", async () => {
    const runner = new FakeRunner([
      CANDIDATES_NEW,
      lessonsJson({ ...LESSON_CREATE, body: `Retry once; the password is ${SECRET}.`, rationale: `saw ${SECRET}` }),
    ]);
    const h = makeHarness(runner);
    // Secrets come from the hub home (.env) when deps.secrets is omitted.
    writeFileSync(join(h.home, ".env"), `SECRET_TOKEN=${SECRET}\n`);
    const outcome = await reflectOnTask(
      h.deps(runner, { secrets: undefined }),
      h.input({
        summary: `worker used ${SECRET}`,
        judgeText: `Verdict: PASS\nnote ${SECRET}`,
        events: [{ kind: "unblocked", payload: { answer: `the token is ${SECRET}`, nested: { x: SECRET } }, createdAt: 1 }],
      }),
    );
    expect(outcome.kind).toBe("applied");
    const text = readFileSync(skillFile(h.home, "retry-after-timeout"), "utf8");
    expect(text).not.toContain(SECRET);
    expect(text).toContain("[REDACTED]");
    expect(runner.prompts[0]!.prompt).not.toContain(SECRET);
    expect(runner.prompts[0]!.prompt).toContain("[REDACTED]");
    expect(runner.prompts[0]!.prompt).toContain("- unblocked ");
    for (const content of [...chatOf(h).map((m) => m.content), ...h.notices]) expect(content).not.toContain(SECRET);
  });

  test("failure isolation: a closed database never rejects; a throwing notify never rejects; a throwing apply never rejects", async () => {
    const runner = new FakeRunner([CANDIDATES_NEW, lessonsJson(LESSON_CREATE)]);
    const h = makeHarness(runner);
    const closedInput = h.input();
    h.db.close();
    // Never rejects; the skill write itself is filesystem-only and may well succeed.
    const outcome = await reflectOnTask(h.deps(runner), closedInput);
    expect(["applied", "failed"]).toContain(outcome.kind);
    expect(runner.closedSessions).toEqual(["s_refl"]);

    const runner2 = new FakeRunner([CANDIDATES_NEW, lessonsJson(LESSON_CREATE)]);
    const h2 = makeHarness(runner2);
    const o2 = await reflectOnTask(
      h2.deps(runner2, {
        notify: () => {
          throw new Error("telegram down");
        },
      }),
      h2.input(),
    );
    expect(o2.kind).toBe("applied");

    const runner3 = new FakeRunner([CANDIDATES_NEW, lessonsJson(LESSON_CREATE)]);
    const h3 = makeHarness(runner3);
    // `<home>/skills` is a regular file: every skill write must fail, never reject.
    rmSync(join(h3.home, "skills"), { recursive: true, force: true });
    writeFileSync(join(h3.home, "skills"), "not a directory");
    const o3 = await reflectOnTask(h3.deps(runner3), h3.input());
    expect(["applied", "failed"]).toContain(o3.kind);
    expect(runner3.closedSessions).toEqual(["s_refl"]);
    expect(existsSync(skillFile(h3.home, "retry-after-timeout"))).toBe(false);
  });
});

// ---------------------------------------------------------------------------

describe("describeReflection", () => {
  test("one line per outcome kind", () => {
    expect(describeReflection({ kind: "applied", applied: [{ op: "create", skillId: "profile/a", name: "a", summary: "s", ledgerId: "L1" }], rejected: [] })).toBe(
      "applied 1 skill(s): profile/a",
    );
    expect(
      describeReflection({
        kind: "applied",
        applied: [{ op: "create", skillId: "profile/a", name: "a", summary: "s", ledgerId: "L1" }],
        rejected: [{ name: "b", skillId: "profile/b", reason: "r", ledgerId: "L2" }],
      }),
    ).toBe("applied 1 skill(s): profile/a; rejected b");
    expect(describeReflection({ kind: "proposed", proposalId: "p_1", lessons: [{ op: "create", name: "a" }] })).toBe("proposed p_1 (1 lesson(s): a)");
    expect(describeReflection({ kind: "skipped", reason: "timeout" })).toBe("skipped (timeout)");
    expect(describeReflection({ kind: "skipped", reason: "parse_failed", detail: "unexpected" })).toBe("skipped (parse_failed: unexpected)");
    expect(describeReflection({ kind: "failed", reason: "boom" })).toBe("failed: boom");
  });
});
