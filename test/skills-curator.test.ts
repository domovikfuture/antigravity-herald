// Curator (spec §9, §10, §13, §17; Task 17): the sweep state machine with fake
// clocks, archive / restore, pin, the mkdir lock, consolidation with a scripted
// fake runner, prune and the scheduler's gate decisions. Offline; every path is
// under a temp hub home.

import { afterAll, describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { AcpTurnResult, SendPromptOptions, StartSessionOptions, StartSessionResult } from "../src/acp/runner";
import { appConfigSchema, ensureUserDirs, type AppConfig } from "../src/config";
import { formatSkillMd, writeSkillFiles } from "../src/skills/apply";
import {
  ConsolidationParseError,
  CuratorLockedError,
  CuratorScheduler,
  acquireCuratorLock,
  archiveSkill,
  buildConsolidationPrompt,
  curatorLockPath,
  curatorStatePath,
  listArchivedSkills,
  parseMerges,
  pinSkill,
  planSweep,
  pruneBackups,
  readCuratorState,
  restoreSkill,
  runCuratorSweep,
  setCuratorPaused,
  summarizeSweep,
  unpinSkill,
  type SweepOptions,
  type SweepResult,
} from "../src/skills/curator";
import { readLedger } from "../src/skills/ledger";
import { readUsage, recordUsage, type UsageSnapshot } from "../src/skills/usage";
import type { SkillHealth } from "../src/skills/curator";

// ---------------------------------------------------------------------------
// Fake runner
// ---------------------------------------------------------------------------

type Turn = string | { throw: string } | { hang: true };

class FakeRunner implements AgentRunnerLike {
  readonly startCalls: StartSessionOptions[] = [];
  readonly prompts: { sessionId: string; prompt: string; opts?: SendPromptOptions }[] = [];
  readonly closedSessions: string[] = [];
  closed = 0;

  constructor(
    private readonly turns: Turn[],
    private readonly startError?: string,
  ) {}

  async startSession(opts: StartSessionOptions): Promise<StartSessionResult> {
    this.startCalls.push(opts);
    if (this.startError !== undefined) throw new Error(this.startError);
    return { sessionId: "s_cur", agentCapabilities: {}, loadSessionSupported: false, systemPromptAppendSupported: false };
  }
  async loadSession(): Promise<StartSessionResult> {
    throw new Error("FakeRunner: no loadSession");
  }
  async sendPrompt(sessionId: string, prompt: string, opts?: SendPromptOptions): Promise<AcpTurnResult> {
    this.prompts.push({ sessionId, prompt, opts });
    const turn = this.turns[this.prompts.length - 1] ?? "ok";
    if (typeof turn === "string") return { sessionId, stopReason: "end_turn", text: turn, cancelled: false };
    if ("throw" in turn) throw new Error(turn.throw);
    return new Promise<AcpTurnResult>((resolve) => {
      const signal = opts?.signal;
      if (!signal || signal.aborted) {
        resolve({ sessionId, stopReason: "cancelled", text: "", cancelled: true });
        return;
      }
      signal.addEventListener("abort", () => resolve({ sessionId, stopReason: "cancelled", text: "", cancelled: true }), { once: true });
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

interface AgentRunnerLike {
  startSession(opts: StartSessionOptions): Promise<StartSessionResult>;
  loadSession(sessionId: string, cwd: string, opts?: { systemPromptAppend?: string; model?: string }): Promise<StartSessionResult>;
  sendPrompt(sessionId: string, prompt: string, opts?: SendPromptOptions): Promise<AcpTurnResult>;
  cancel(sessionId: string): Promise<void>;
  closeSession(sessionId: string): Promise<void>;
  close(): Promise<void>;
}

// ---------------------------------------------------------------------------
// Harness
// ---------------------------------------------------------------------------

const DAY = 86_400;
const T0 = 1_800_000_000; // a fixed "now" in unix seconds

const tempDirs: string[] = [];
afterAll(() => {
  for (const dir of tempDirs) rmSync(dir, { recursive: true, force: true });
});

function makeHome(configOverrides: Record<string, unknown> = {}): { home: string; config: AppConfig } {
  const home = mkdtempSync(join(tmpdir(), "agyhub-curator-"));
  tempDirs.push(home);
  ensureUserDirs(home);
  const raw = {
    profile: "test",
    wsPort: 47910,
    projects: [{ slug: "demo", paths: [join(home, "demo")] }],
    ...configOverrides,
  };
  writeFileSync(join(home, "config.json"), JSON.stringify(raw));
  return { home, config: appConfigSchema.parse(raw) };
}

/**
 * Writes a valid skill (`profile` or `project:<slug>`) and records its
 * `create` event `daysAgo` before T0 — by the user for `createdBy: "user"`,
 * by the agent otherwise.
 */
function seedSkill(
  home: string,
  name: string,
  options: { daysAgo?: number; createdBy?: "agent" | "user"; project?: string; body?: string } = {},
): string {
  const scopeDir = options.project === undefined ? join(home, "skills") : join(home, "projects", options.project, "skills");
  const dir = writeSkillFiles(scopeDir, name, { "SKILL.md": formatSkillMd(name, `Use when the ${name} skill applies.`, options.body ?? "Step one.\n") });
  const id = options.project === undefined ? `profile/${name}` : `project/${options.project}/${name}`;
  recordUsage(home, { id, type: "create", by: options.createdBy ?? "agent", ts: T0 - (options.daysAgo ?? 1) * DAY });
  return dir;
}

function health(skillId: string, inactiveDays: number, extra: Partial<SkillHealth> = {}): SkillHealth {
  const [scope, slugOrName, maybeName] = skillId.split("/");
  const project = scope === "project" && maybeName !== undefined;
  return {
    skillId,
    name: project ? maybeName : slugOrName,
    scope: scope as SkillHealth["scope"],
    projectSlug: project ? slugOrName : null,
    lastActivityAt: T0 - inactiveDays * DAY,
    inactiveDays,
    createdBy: "agent",
    pinned: false,
    ...extra,
  };
}

function stateOf(_skillId: string, extra: Partial<UsageSnapshot["skills"][string]> = {}): UsageSnapshot["skills"][string] {
  return {
    viewCount: 0,
    patchCount: 0,
    createdAt: T0 - 400 * DAY,
    lastActivityAt: T0 - 100 * DAY,
    state: "active",
    pinned: false,
    createdBy: "agent",
    absorbedInto: null,
    disabled: false,
    ...extra,
  };
}

const MERGE_ANSWER = JSON.stringify({
  merges: [
    {
      name: "umbrella-x",
      description: "Use when testing the curator consolidation flow end to end.",
      body: "- Rule one.\n- Rule two.\n",
      absorbs: ["profile/alpha", "profile/beta"],
    },
  ],
});

// ---------------------------------------------------------------------------
// planSweep (pure)
// ---------------------------------------------------------------------------

describe("planSweep", () => {
  test("stale is a report over every active skill; archive is the agent-created, unpinned, hub-tier subset beyond archiveAfterDays", () => {
    const { config } = makeHome();
    const snapshot: UsageSnapshot = {
      version: 1,
      skills: {
        "profile/old": stateOf("profile/old", { lastActivityAt: T0 - 100 * DAY }),
        "profile/mid": stateOf("profile/mid", { lastActivityAt: T0 - 40 * DAY }),
        "profile/mine": stateOf("profile/mine", { lastActivityAt: T0 - 200 * DAY, createdBy: "user" }),
        "profile/keeper": stateOf("profile/keeper", { lastActivityAt: T0 - 200 * DAY, pinned: true }),
        "repo/legacy": stateOf("repo/legacy", { lastActivityAt: T0 - 400 * DAY }),
        "profile/gone": stateOf("profile/gone", { lastActivityAt: T0 - 400 * DAY, state: "archived" }),
        "profile/never": stateOf("profile/never", { lastActivityAt: null }),
        "profile/edge": stateOf("profile/edge", { lastActivityAt: T0 - 90 * DAY }),
        "profile/fresh": stateOf("profile/fresh", { lastActivityAt: T0 - 30 * DAY }),
      },
    };
    const plan = planSweep(snapshot, config, T0);
    expect(plan.stale.map((skill) => skill.skillId)).toEqual(["profile/edge", "profile/keeper", "profile/mid", "profile/mine", "profile/old", "repo/legacy"]);
    expect(plan.stale.find((skill) => skill.skillId === "profile/mine")).toMatchObject({ createdBy: "user", inactiveDays: 200 });
    expect(plan.stale.find((skill) => skill.skillId === "repo/legacy")).toMatchObject({ scope: "repo", inactiveDays: 400 });
    expect(plan.archive.map((skill) => skill.skillId)).toEqual(["profile/old"]);
    expect(plan.archive[0]).toMatchObject({ name: "old", scope: "profile", inactiveDays: 100 });
  });

  test("project-tier skills carry their slug and are archived like profile ones", () => {
    const { config } = makeHome();
    const plan = planSweep(
      { version: 1, skills: { "project/demo/old": stateOf("project/demo/old", { lastActivityAt: T0 - 120 * DAY }) } },
      config,
      T0,
    );
    expect(plan.archive).toEqual([health("project/demo/old", 120)]);
  });
});

// ---------------------------------------------------------------------------
// Sweep lifecycle with a fake clock
// ---------------------------------------------------------------------------

describe("runCuratorSweep", () => {
  test("active -> stale (reported only) -> archived (backup, .archive, ledger, usage) -> restored; every step is ledgered", async () => {
    const { home, config } = makeHome();
    const dir = seedSkill(home, "lesson", { daysAgo: 40 });

    // 40 idle days: stale, nothing archived, the sweep is recorded.
    const first = await runCuratorSweep({ homeDir: home, config, now: T0 });
    expect(first.stale.map((skill) => skill.skillId)).toEqual(["profile/lesson"]);
    expect(first.archived).toEqual([]);
    expect(first.failed).toEqual([]);
    expect(existsSync(dir)).toBe(true);
    expect(readCuratorState(home)).toEqual({ version: 1, lastSweepAt: T0, runs: 1, paused: false });
    expect(existsSync(join(home, "skills", ".curator.lock"))).toBe(false);

    // 200 idle days: archived.
    const second = await runCuratorSweep({ homeDir: home, config, now: T0 + 200 * DAY });
    expect(second.archived).toHaveLength(1);
    expect(second.archived[0]).toMatchObject({ skillId: "profile/lesson", name: "lesson", inactiveDays: 240 });
    expect(second.archived[0]!.backup).toMatch(/^\.backups\/l_\d+_[0-9a-f]{6}-profile--lesson\.tar\.gz$/);
    expect(existsSync(dir)).toBe(false);
    expect(existsSync(join(home, "skills", ".archive", "profile--lesson", "SKILL.md"))).toBe(true);
    expect(existsSync(join(home, "skills", second.archived[0]!.backup!))).toBe(true);
    const archiveEntry = readLedger(home).entries.find((entry) => entry.action === "archive")!;
    expect(archiveEntry).toMatchObject({ id: second.archived[0]!.ledgerId, actor: "curator", skillId: "profile/lesson", backup: second.archived[0]!.backup });
    expect(archiveEntry.summary).toBe("archived by curator: inactive for 240 days");
    expect(readUsage(home).skills["profile/lesson"]!.state).toBe("archived");
    expect(readCuratorState(home)).toMatchObject({ lastSweepAt: T0 + 200 * DAY, runs: 2 });

    // restore -> back, ledgered, archive slot gone.
    const restored = restoreSkill(home, config, { scope: "profile", projectSlug: null, name: "lesson" });
    expect(restored.skillId).toBe("profile/lesson");
    expect(existsSync(dir)).toBe(true);
    expect(existsSync(join(home, "skills", ".archive", "profile--lesson"))).toBe(false);
    expect(readLedger(home).entries.at(-1)).toMatchObject({ id: restored.ledgerId, actor: "user", action: "restore", skillId: "profile/lesson" });
    expect(readUsage(home).skills["profile/lesson"]!.state).toBe("active");
    expect(summarizeSweep(second)).toBe("🧹 Curator: 1 stale, 1 archived, consolidation skipped");
  });

  test("pinned and user-created skills are never archived; a missing directory lands in `failed` and the sweep still completes", async () => {
    const { home, config } = makeHome();
    seedSkill(home, "keeper", { daysAgo: 200 });
    recordUsage(home, { id: "profile/keeper", type: "pin", by: "user", ts: T0 - 100 * DAY });
    seedSkill(home, "mine", { daysAgo: 200, createdBy: "user" });
    const gone = seedSkill(home, "gone", { daysAgo: 200 });
    rmSync(gone, { recursive: true, force: true });
    seedSkill(home, "old", { daysAgo: 200 });

    const result = await runCuratorSweep({ homeDir: home, config, now: T0 });
    expect(result.stale.map((skill) => skill.skillId)).toEqual(["profile/gone", "profile/keeper", "profile/mine", "profile/old"]);
    expect(result.archived.map((skill) => skill.skillId)).toEqual(["profile/old"]);
    expect(result.failed).toEqual([{ skillId: "profile/gone", reason: 'skill "profile/gone" not found' }]);
    expect(existsSync(join(home, "skills", "keeper"))).toBe(true);
    expect(existsSync(join(home, "skills", "mine"))).toBe(true);
    expect(readCuratorState(home).runs).toBe(1);
  });

  test("an unknown project slug is reported, not attempted", async () => {
    const { home, config } = makeHome();
    recordUsage(home, { id: "project/ghost/old", type: "create", by: "agent", ts: T0 - 200 * DAY });
    const result = await runCuratorSweep({ homeDir: home, config, now: T0 });
    expect(result.archived).toEqual([]);
    expect(result.failed).toEqual([{ skillId: "project/ghost/old", reason: 'unknown project "ghost"' }]);
  });
});

// ---------------------------------------------------------------------------
// Lock
// ---------------------------------------------------------------------------

describe("curator lock", () => {
  test("a live pid refuses a second run; a dead pid is removed first; the lock is gone after a sweep", async () => {
    const { home, config } = makeHome();
    const lock = acquireCuratorLock(home, process.pid);
    expect(existsSync(curatorLockPath(home))).toBe(true);
    expect(readFileSync(join(curatorLockPath(home), "pid"), "utf8").trim()).toBe(String(process.pid));
    expect(() => acquireCuratorLock(home, process.pid)).toThrow(CuratorLockedError);
    try {
      acquireCuratorLock(home, process.pid);
    } catch (err) {
      expect((err as CuratorLockedError).message).toBe(`curator run already in progress (pid ${process.pid})`);
      expect((err as CuratorLockedError).pid).toBe(process.pid);
    }
    // A sweep under the lock is refused and writes nothing.
    let refused: unknown = null;
    try {
      await runCuratorSweep({ homeDir: home, config, now: T0 });
    } catch (err) {
      refused = err;
    }
    expect(refused).toBeInstanceOf(CuratorLockedError);
    expect(existsSync(curatorStatePath(home))).toBe(false);
    lock.release();
    expect(existsSync(curatorLockPath(home))).toBe(false);

    // A dead pid: find one that does not exist.
    let deadPid = 2 ** 22 - 7;
    while (deadPid > 0 && processAlive(deadPid)) deadPid -= 1;
    mkdirSync(curatorLockPath(home), { recursive: true });
    writeFileSync(join(curatorLockPath(home), "pid"), `${deadPid}\n`);
    const recovered = acquireCuratorLock(home, process.pid);
    expect(readFileSync(join(curatorLockPath(home), "pid"), "utf8").trim()).toBe(String(process.pid));
    recovered.release();

    // A lock directory without a pid file: young -> treated as held (the mkdir →
    // pid-write window of a live process), old -> a leftover, recovered.
    mkdirSync(curatorLockPath(home), { recursive: true });
    let young: unknown = null;
    try {
      acquireCuratorLock(home, process.pid);
    } catch (err) {
      young = err;
    }
    expect(young).toBeInstanceOf(CuratorLockedError);
    expect((young as CuratorLockedError).pid).toBe(0);
    const past = new Date(Date.now() - 10_000);
    utimesSync(curatorLockPath(home), past, past);
    acquireCuratorLock(home, process.pid).release();

    // Two concurrent sweeps (a consolidation session keeps the first one in flight):
    // the second is refused, the lock is released afterwards.
    seedSkill(home, "old", { daysAgo: 200 });
    const firstRun = runCuratorSweep({ homeDir: home, config, now: T0, runnerFactory: () => new FakeRunner(["not json"]) });
    await expect(runCuratorSweep({ homeDir: home, config, now: T0, runnerFactory: () => new FakeRunner(["not json"]) })).rejects.toBeInstanceOf(CuratorLockedError);
    expect((await firstRun).consolidation.status).toBe("skipped");
    expect(existsSync(curatorLockPath(home))).toBe(false);
  });
});

function processAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

// ---------------------------------------------------------------------------
// Consolidation
// ---------------------------------------------------------------------------

describe("consolidation", () => {
  test("a scripted runner merges two skills into one umbrella and archives them with absorbedInto", async () => {
    const { home, config } = makeHome({ skills: { curator: { consolidateMinSkills: 2 } } });
    seedSkill(home, "alpha");
    seedSkill(home, "beta");
    seedSkill(home, "gamma", { body: "Keep me.\n" });
    const runner = new FakeRunner([MERGE_ANSWER]);

    const result = await runCuratorSweep({ homeDir: home, config, now: T0, runnerFactory: () => runner });
    const consolidation = result.consolidation;
    expect(consolidation.status).toBe("applied");
    expect(consolidation.candidates).toBe(3);
    expect(consolidation.merges).toHaveLength(1);
    const merge = consolidation.merges[0]!;
    expect(merge.op).toBe("create");
    expect(merge.umbrellaId).toBe("profile/umbrella-x");
    expect(merge.absorbed.map((entry) => entry.skillId).sort()).toEqual(["profile/alpha", "profile/beta"]);

    // The umbrella exists with the proposed body; alpha and beta are archived; gamma stays.
    expect(readFileSync(join(home, "skills", "umbrella-x", "SKILL.md"), "utf8")).toContain("- Rule one.\n- Rule two.");
    expect(existsSync(join(home, "skills", "alpha"))).toBe(false);
    expect(existsSync(join(home, "skills", "beta"))).toBe(false);
    expect(existsSync(join(home, "skills", ".archive", "profile--alpha"))).toBe(true);
    expect(existsSync(join(home, "skills", "gamma"))).toBe(true);

    // Ledger: create (umbrella), archive + absorb for each absorbed skill.
    const actions = readLedger(home).entries.map((entry) => `${entry.action}:${entry.skillId}`);
    expect(actions).toEqual([
      "create:profile/umbrella-x",
      "archive:profile/alpha",
      "absorb:profile/alpha",
      "archive:profile/beta",
      "absorb:profile/beta",
    ]);
    const absorbA = readLedger(home).entries.find((entry) => entry.action === "absorb" && entry.skillId === "profile/alpha")!;
    expect(absorbA).toMatchObject({ id: merge.absorbed.find((entry) => entry.skillId === "profile/alpha")!.ledgerId, actor: "curator", summary: "absorbed into profile/umbrella-x" });

    // Usage snapshot: archived + absorbedInto; the umbrella was created by "curator" -> createdBy agent.
    const skills = readUsage(home).skills;
    expect(skills["profile/alpha"]).toMatchObject({ state: "archived", absorbedInto: "profile/umbrella-x" });
    expect(skills["profile/beta"]).toMatchObject({ state: "archived", absorbedInto: "profile/umbrella-x" });
    expect(skills["profile/umbrella-x"]).toMatchObject({ state: "active", createdBy: "agent" });

    // The session: curator model, hub home cwd, one prompt with both texts and ids, closed afterwards.
    expect(runner.startCalls).toHaveLength(1);
    expect(runner.startCalls[0]).toMatchObject({ cwd: home, model: config.models.curator });
    expect(runner.startCalls[0]!.systemPromptAppend).toContain("ONE JSON object");
    expect(runner.prompts).toHaveLength(1);
    expect(runner.prompts[0]!.prompt).toContain("### profile/alpha\n");
    expect(runner.prompts[0]!.prompt).toContain("### profile/beta\n");
    expect(runner.prompts[0]!.prompt).toContain("Step one.");
    expect(runner.closedSessions).toEqual(["s_cur"]);
    expect(runner.closed).toBe(1);
    expect(summarizeSweep(result)).toBe("🧹 Curator: 0 stale, 0 archived, consolidation applied");
  });

  test("an existing umbrella gets its body replaced (patch); a pinned absorb is dropped; an all-pinned merge is rejected", async () => {
    const { home, config } = makeHome({ skills: { curator: { consolidateMinSkills: 2 } } });
    seedSkill(home, "alpha");
    seedSkill(home, "beta", { body: "Old B rule.\n" });
    seedSkill(home, "umbrella-x", { createdBy: "user", body: "Stale umbrella body.\n" });
    seedSkill(home, "gamma");
    recordUsage(home, { id: "profile/beta", type: "pin", by: "user", ts: T0 - DAY });
    const answer = JSON.stringify({
      merges: [
        { name: "umbrella-x", description: "Use when testing the existing umbrella replacement path.", body: "- Fresh rule.\n", absorbs: ["profile/alpha", "profile/beta"] },
        { name: "all-dropped", description: "Use when testing that a merge whose absorbs are all unusable is rejected.", body: "- Never lands.\n", absorbs: ["profile/beta", "profile/nope"] },
        { name: "single-absorb", description: "Use when testing that a one-skill merge is rejected as a rename.", body: "- Never lands.\n", absorbs: ["profile/alpha"] },
        { name: "Not Valid", description: "Use when testing that an invalid name is rejected outright.", body: "- Never lands.\n", absorbs: ["profile/alpha"] },
        { name: "short", description: "too short", body: "- Never lands.\n", absorbs: ["profile/alpha"] },
      ],
    });
    const result = await runCuratorSweep({ homeDir: home, config, now: T0, runnerFactory: () => new FakeRunner([answer]) });
    expect(result.consolidation.status).toBe("applied");
    expect(result.consolidation.merges).toHaveLength(1);
    expect(result.consolidation.merges[0]).toMatchObject({ op: "patch", umbrellaId: "profile/umbrella-x", absorbed: [expect.objectContaining({ skillId: "profile/alpha" })] });
    const umbrellaText = readFileSync(join(home, "skills", "umbrella-x", "SKILL.md"), "utf8");
    expect(umbrellaText).toContain("- Fresh rule.");
    expect(umbrellaText).not.toContain("Stale umbrella body.");
    // A user-written umbrella keeps its own description (only the body is replaced).
    expect(umbrellaText).toContain("Use when the umbrella-x skill applies.");
    expect(existsSync(join(home, "skills", "beta"))).toBe(true);
    expect(readUsage(home).skills["profile/beta"]!.pinned).toBe(true);
    expect(result.consolidation.rejected.map((entry) => entry.name)).toEqual(["all-dropped", "single-absorb", "Not Valid", "short"]);
    expect(result.consolidation.rejected[0]!.reason).toContain("no absorbable skill");
    expect(result.consolidation.rejected[1]!.reason).toBe("a merge must absorb at least two skills");
    expect(result.consolidation.rejected[2]!.reason).toContain("invalid skill name");
    expect(result.consolidation.rejected[3]!.reason).toContain("description must be");
    expect(readLedger(home).entries.filter((entry) => entry.action === "reject")).toHaveLength(4);
    expect(existsSync(join(home, "skills", "single-absorb"))).toBe(false);
  });

  test("gates and failures: below the minimum, disabled, no runner, empty answer, garbage, throwing runner, start failure", async () => {
    const { home, config } = makeHome({ skills: { curator: { consolidateMinSkills: 2 } } });
    seedSkill(home, "old", { daysAgo: 200 });
    seedSkill(home, "alpha");

    // Below the minimum: the runner is never started.
    const below = new FakeRunner([MERGE_ANSWER]);
    const r1 = await runCuratorSweep({ homeDir: home, config, now: T0, runnerFactory: () => below });
    expect(r1.consolidation).toEqual({ status: "skipped", reason: "below_min_skills", candidates: 1, merges: [], rejected: [] });
    expect(below.startCalls).toHaveLength(0);
    // The deterministic part still ran: the old skill is archived.
    expect(r1.archived.map((skill) => skill.skillId)).toEqual(["profile/old"]);

    const r2 = await runCuratorSweep({ homeDir: home, config, now: T0, runnerFactory: () => new FakeRunner([MERGE_ANSWER]), consolidate: false });
    expect(r2.consolidation).toMatchObject({ status: "skipped", reason: "disabled" });
    const r3 = await runCuratorSweep({ homeDir: home, config, now: T0, consolidate: true });
    expect(r3.consolidation).toMatchObject({ status: "skipped", reason: "no_runner" });

    seedSkill(home, "beta");
    const empty = new FakeRunner(['{"merges":[]}']);
    const r4 = await runCuratorSweep({ homeDir: home, config, now: T0, runnerFactory: () => empty });
    expect(r4.consolidation).toMatchObject({ status: "noop", candidates: 2, merges: [], rejected: [] });
    expect(empty.closed).toBe(1);

    const garbage = new FakeRunner(["I would rather not merge anything today."]);
    const r5 = await runCuratorSweep({ homeDir: home, config, now: T0, runnerFactory: () => garbage });
    expect(r5.consolidation.status).toBe("skipped");
    expect(r5.consolidation.reason).toMatch(/^parse_failed: /);

    // A throwing runner leaves the sweep result intact.
    const throwing = new FakeRunner([{ throw: "Connection error.: getaddrinfo ENOTFOUND api.z.ai" }]);
    const r6 = await runCuratorSweep({ homeDir: home, config, now: T0, runnerFactory: () => throwing });
    expect(r6.consolidation).toMatchObject({ status: "skipped" });
    expect(r6.consolidation.reason).toContain("ENOTFOUND");
    expect(r6.stale).toEqual(r5.stale);
    expect(r6.archived).toEqual([]);
    expect(readCuratorState(home).runs).toBe(6);
    expect(existsSync(curatorLockPath(home))).toBe(false);

    const startFail = new FakeRunner([], "spawn agy ENOENT");
    const r7 = await runCuratorSweep({ homeDir: home, config, now: T0, runnerFactory: () => startFail });
    expect(r7.consolidation).toMatchObject({ status: "skipped", reason: "spawn agy ENOENT" });
    expect(startFail.prompts).toHaveLength(0);
  });

  test("a forbidden pattern rejects the merge before anything is written; a secret in the body is redacted", async () => {
    const { home, config } = makeHome({
      skills: { curator: { consolidateMinSkills: 2 }, forbiddenPatterns: ["^forbidden-umbrella$"] },
    });
    seedSkill(home, "alpha");
    seedSkill(home, "beta");
    const sk = ["sk", "abcdefghijklmnopqrstuvwxyz0123"].join("-");
    const answer = JSON.stringify({
      merges: [
        { name: "forbidden-umbrella", description: "Use when testing the forbidden pattern rejection.", body: "- x\n", absorbs: ["profile/alpha"] },
        {
          name: "redacted-umbrella",
          description: "Use when testing that secrets never reach an umbrella.",
          body: `- Call ${sk} before anything else.\n`,
          absorbs: ["profile/alpha", "profile/beta"],
        },
      ],
    });
    const result = await runCuratorSweep({ homeDir: home, config, now: T0, runnerFactory: () => new FakeRunner([answer]) });
    expect(result.consolidation.rejected[0]).toMatchObject({ name: "forbidden-umbrella", reason: "forbidden pattern: ^forbidden-umbrella$" });
    expect(result.consolidation.merges.map((merge) => merge.umbrellaId)).toEqual(["profile/redacted-umbrella"]);
    expect(readFileSync(join(home, "skills", "redacted-umbrella", "SKILL.md"), "utf8")).not.toContain(sk);
    expect(existsSync(join(home, "skills", "forbidden-umbrella"))).toBe(false);
    expect(existsSync(join(home, "skills", ".archive", "profile--alpha"))).toBe(true);
  });

  test("a hanging session is aborted by the external signal and reported as skipped", async () => {
    const { home, config } = makeHome({ skills: { curator: { consolidateMinSkills: 2 } } });
    seedSkill(home, "alpha");
    seedSkill(home, "beta");
    const controller = new AbortController();
    const hanging = new FakeRunner([{ hang: true }]);
    const run = runCuratorSweep({ homeDir: home, config, now: T0, runnerFactory: () => hanging, signal: controller.signal, timeoutMs: 60_000 });
    await new Promise((resolve) => setTimeout(resolve, 20));
    controller.abort();
    const result = await run;
    expect(result.consolidation).toMatchObject({ status: "skipped", reason: "aborted" });
    expect(hanging.prompts[0]!.opts!.signal!.aborted).toBe(true);
  });
});

describe("buildConsolidationPrompt / parseMerges", () => {
  const skills = [
    { skillId: "profile/alpha", name: "a", scope: "profile" as const, projectSlug: null, text: "---\nname: a\n---\n\nBody A.\n" },
    { skillId: "project/demo/b", name: "b", scope: "project" as const, projectSlug: "demo", text: "Body B.\n" },
  ];

  test("the prompt carries the rules, every skill as a heading + text, and drops whole skills to fit the budget", () => {
    const prompt = buildConsolidationPrompt(skills);
    expect(prompt).toContain('"merges"');
    expect(prompt).toContain("### profile/alpha\n---\nname: a\n---\n\nBody A.\n");
    expect(prompt).toContain("### project/demo/b\nBody B.\n");
    expect(prompt).toContain("Lessons, not logs");
    const small = buildConsolidationPrompt(skills, buildConsolidationPrompt(skills).length - 12);
    expect(small).toContain("### profile/alpha\n");
    expect(small).not.toContain("### project/demo/b\n");
    // A budget that cannot hold a single skill yields the header alone.
    const headerOnly = buildConsolidationPrompt([]);
    expect(headerOnly).not.toContain("### ");
    expect(buildConsolidationPrompt(skills, headerOnly.length)).toBe(headerOnly);
  });

  test("parseMerges: prose around the JSON, unknown keys stripped, empty absorbs filtered, missing merges -> [], no JSON -> error", () => {
    const parsed = parseMerges(`Sure, here it is:\n${MERGE_ANSWER.replace('"absorbs":["profile/alpha","profile/beta"]', '"absorbs":["profile/alpha","","profile/beta"],"extra":true')}\nThanks!`);
    expect(parsed).toEqual([
      { name: "umbrella-x", description: "Use when testing the curator consolidation flow end to end.", body: "- Rule one.\n- Rule two.\n", absorbs: ["profile/alpha", "profile/beta"] },
    ]);
    expect(parseMerges('{"note":"nothing"}')).toEqual([]);
    expect(parseMerges('```json\n{"merges":[]}\n```')).toEqual([]);
    expect(() => parseMerges("no json here")).toThrow(ConsolidationParseError);
    expect(() => parseMerges('{"merges":[{"name":1}]}')).toThrow(ConsolidationParseError);
  });
});

// ---------------------------------------------------------------------------
// pin / unpin / archive / restore / prune
// ---------------------------------------------------------------------------

describe("operations", () => {
  test("pin / unpin are ledgered and toggled; archiveSkill refuses a pinned skill; listArchivedSkills maps the directory names", () => {
    const { home, config } = makeHome();
    const dir = seedSkill(home, "mid");
    seedSkill(home, "demo-skill", { project: "demo" });

    const pinned = pinSkill(home, "profile/mid");
    expect(pinned).toMatchObject({ skillId: "profile/mid", name: "mid" });
    expect(readLedger(home).entries.at(-1)).toMatchObject({ id: pinned.ledgerId, actor: "user", action: "pin", skillId: "profile/mid" });
    expect(readUsage(home).skills["profile/mid"]!.pinned).toBe(true);
    expect(() => archiveSkill(home, config, { scope: "profile", projectSlug: null, name: "mid" })).toThrow('skill "profile/mid" is pinned; unpin it first');
    expect(existsSync(dir)).toBe(true);

    const unpinned = unpinSkill(home, "profile/mid");
    expect(readLedger(home).entries.at(-1)).toMatchObject({ id: unpinned.ledgerId, action: "unpin" });
    expect(readUsage(home).skills["profile/mid"]!.pinned).toBe(false);
    // A pinned skill is reported stale but never planned for archive.
    recordUsage(home, { id: "profile/mid", type: "pin", by: "user", ts: T0 - 200 * DAY });
    expect(planSweep(readUsage(home), config, T0).archive).toEqual([]);
    unpinSkill(home, "profile/mid");

    const archived = archiveSkill(home, config, { scope: "profile", projectSlug: null, name: "mid" });
    expect(archived.backup).toBeDefined();
    expect(readLedger(home).entries.at(-1)).toMatchObject({ actor: "user", action: "archive", skillId: "profile/mid" });
    archiveSkill(home, config, { scope: "project", projectSlug: "demo", name: "demo-skill" });
    expect(listArchivedSkills(home)).toEqual([
      { skillId: "profile/mid", dir: join(home, "skills", ".archive", "profile--mid") },
      { skillId: "project/demo/demo-skill", dir: join(home, "skills", ".archive", "project--demo--demo-skill") },
    ]);
    expect(() => archiveSkill(home, config, { scope: "profile", projectSlug: null, name: "missing" })).toThrow('skill "profile/missing" not found');
    expect(() => restoreSkill(home, config, { scope: "profile", projectSlug: null, name: "missing" })).toThrow('no archived copy of "profile/missing"');
  });

  test("setCuratorPaused toggles the state file and keeps the other fields", () => {
    const { home } = makeHome();
    expect(readCuratorState(home)).toEqual({ version: 1, lastSweepAt: null, runs: 0, paused: false });
    writeFileSync(curatorStatePath(home), "{not json");
    expect(readCuratorState(home).runs).toBe(0);
    expect(setCuratorPaused(home, true)).toEqual({ version: 1, lastSweepAt: null, runs: 0, paused: true });
    expect(setCuratorPaused(home, false).paused).toBe(false);
    expect(statSync(curatorStatePath(home)).mode & 0o777).toBe(0o600);
  });

  test("pruneBackups removes only entries older than 30 days (ledger timestamp, else mtime) and nothing outside .backups", () => {
    const { home } = makeHome();
    const backups = join(home, "skills", ".backups");
    mkdirSync(backups, { recursive: true });
    const now = T0;
    const oldName = `l_${(now - 31 * DAY) * 1000}_abcdef.tar.gz`;
    const freshName = `l_${(now - 29 * DAY) * 1000}_abcdef.tar.gz`;
    writeFileSync(join(backups, oldName), "old");
    writeFileSync(join(backups, freshName), "fresh");
    const stray = join(backups, ".l_x.tmp-1");
    mkdirSync(stray, { recursive: true });
    const old = new Date((now - 40 * DAY) * 1000);
    utimesSync(stray, old, old);
    const outside = join(home, "skills", "keep.txt");
    writeFileSync(outside, "keep");

    expect(pruneBackups(home, now)).toEqual([".l_x.tmp-1", oldName]);
    expect(readdirSync(backups)).toEqual([freshName]);
    expect(existsSync(outside)).toBe(true);
    expect(pruneBackups(home, now)).toEqual([]);
    expect(pruneBackups(join(home, "nope"), now)).toEqual([]);
    // Custom max age still applies to the same rules.
    expect(pruneBackups(home, now + 60 * DAY)).toEqual([freshName]);
  });
});

// ---------------------------------------------------------------------------
// Scheduler
// ---------------------------------------------------------------------------

describe("CuratorScheduler", () => {
  function makeScheduler(home: string, config: AppConfig, options: { idle?: boolean; runSweep?: (opts: SweepOptions) => Promise<SweepResult> } = {}) {
    let idle = options.idle ?? true;
    const results: SweepResult[] = [];
    const summaries: string[] = [];
    const logs: string[] = [];
    const runSweep =
      options.runSweep ??
      (async (): Promise<SweepResult> => ({
        ranAt: T0,
        stale: [],
        archived: [],
        failed: [],
        consolidation: { status: "skipped", reason: "no_runner", candidates: 0, merges: [], rejected: [] },
      }));
    const scheduler = new CuratorScheduler({
      homeDir: home,
      config,
      isIdle: () => idle,
      now: () => T0,
      runSweep: async (opts) => {
        const result = await runSweep(opts);
        results.push(result);
        return result;
      },
      onResult: (summary) => summaries.push(summary),
      log: (message) => logs.push(message),
    });
    return { scheduler, results, summaries, logs, setIdle: (value: boolean) => (idle = value) };
  }

  test("gate: disabled, paused, busy (not idle / not idle long enough), too soon, run", async () => {
    const { home, config } = makeHome();
    const disabled = makeScheduler(home, { ...config, skills: { ...config.skills, curator: { ...config.skills.curator, enabled: false } } });
    expect(disabled.scheduler.gate()).toBe("disabled");
    expect(await disabled.scheduler.runNow()).toBeNull();
    expect(await disabled.scheduler.tick()).toBeNull();

    const { scheduler, setIdle } = makeScheduler(home, config);
    setCuratorPaused(home, true);
    expect(scheduler.gate()).toBe("paused");
    setCuratorPaused(home, false);

    setIdle(false);
    expect(scheduler.gate(T0)).toBe("busy");
    setIdle(true);
    // First idle observation starts the idle tracker; 10 idle minutes are required.
    expect(scheduler.gate(T0)).toBe("busy");
    expect(scheduler.gate(T0 + 9 * 60)).toBe("busy");
    expect(scheduler.gate(T0 + 10 * 60)).toBe("run");

    // A recorded sweep inside the interval -> too soon; after it -> run.
    writeFileSync(curatorStatePath(home), JSON.stringify({ version: 1, lastSweepAt: T0 + 10 * 60, runs: 1, paused: false }));
    expect(scheduler.gate(T0 + 11 * 60)).toBe("too_soon");
    expect(scheduler.gate(T0 + 10 * 60 + 24 * 3600 - 1)).toBe("too_soon");
    expect(scheduler.gate(T0 + 10 * 60 + 24 * 3600)).toBe("run");

    // Not disabled by a paused state file with garbage: it reads as not paused.
    writeFileSync(curatorStatePath(home), "garbage");
    expect(scheduler.gate(T0 + 10 * 60)).toBe("run");
  });

  test("tick runs only when the gate says run and reports through onResult; runNow ignores the cadence gates; stop aborts a hanging sweep", async () => {
    const { home, config } = makeHome();
    setCuratorPaused(home, true);
    const h = makeScheduler(home, config);
    expect(await h.scheduler.tick()).toBeNull();
    expect(h.results).toHaveLength(0);

    const first = await h.scheduler.runNow();
    expect(first).not.toBeNull();
    expect(h.summaries).toEqual(["🧹 Curator: 0 stale, 0 archived, consolidation skipped"]);
    expect(h.results[0]!.ranAt).toBe(T0);
    expect(h.scheduler.running).toBe(false);
    setCuratorPaused(home, false);

    // start() is idempotent and stop() resolves with nothing in flight.
    h.scheduler.start();
    h.scheduler.start();
    await h.scheduler.stop();
    await h.scheduler.stop();

    // A sweep that never settles is aborted by stop(), which still resolves (bounded).
    const hanging = makeScheduler(home, config, {
      runSweep: (opts) =>
        new Promise<SweepResult>((resolve) => {
          opts.signal?.addEventListener("abort", () => resolve({ ranAt: 0, stale: [], archived: [], failed: [], consolidation: { status: "skipped", reason: "aborted", candidates: 0, merges: [], rejected: [] } }), { once: true });
        }),
    });
    const running = hanging.scheduler.runNow();
    expect(hanging.scheduler.running).toBe(true);
    expect(hanging.scheduler.gate(T0)).toBe("in_flight");
    expect(await hanging.scheduler.runNow()).toBeNull();
    const started = Date.now();
    await hanging.scheduler.stop();
    expect(Date.now() - started).toBeLessThan(1500);
    expect(await running).not.toBeNull();
    expect(hanging.scheduler.running).toBe(false);
  });

  test("a lock refusal and a throwing sweep are logged, never thrown; a broken onResult does not break the tick", async () => {
    const { home, config } = makeHome();
    const lock = acquireCuratorLock(home, process.pid);
    const logs: string[] = [];
    const scheduler = new CuratorScheduler({ homeDir: home, config, now: () => T0, log: (message) => logs.push(message) });
    const refused = await scheduler.runNow();
    expect(refused).toBeNull();
    expect(logs).toEqual([`curator sweep skipped: curator run already in progress (pid ${process.pid})`]);
    lock.release();

    const failing = new CuratorScheduler({
      homeDir: home,
      config,
      now: () => T0,
      log: (message) => logs.push(message),
      runSweep: async () => {
        throw new Error("disk on fire");
      },
    });
    expect(await failing.runNow()).toBeNull();
    expect(logs.at(-1)).toBe("curator sweep failed: disk on fire");

    const broken = new CuratorScheduler({
      homeDir: home,
      config,
      now: () => T0,
      runSweep: async () => ({ ranAt: T0, stale: [], archived: [], failed: [], consolidation: { status: "noop", candidates: 0, merges: [], rejected: [] } }),
      onResult: () => {
        throw new Error("chat closed");
      },
    });
    expect(await broken.runNow()).not.toBeNull();
  });

  test("the default sweep path archives through runCuratorSweep with the injected runner factory", async () => {
    const { home, config } = makeHome({ skills: { curator: { consolidateMinSkills: 2 } } });
    seedSkill(home, "old", { daysAgo: 200 });
    seedSkill(home, "alpha");
    seedSkill(home, "beta");
    const runner = new FakeRunner([MERGE_ANSWER]);
    const summaries: string[] = [];
    const scheduler = new CuratorScheduler({ homeDir: home, config, now: () => T0, runnerFactory: () => runner, onResult: (summary) => summaries.push(summary) });
    const result = await scheduler.runNow();
    expect(result!.archived.map((skill) => skill.skillId)).toEqual(["profile/old"]);
    expect(result!.consolidation.status).toBe("applied");
    expect(summaries).toEqual(["🧹 Curator: 1 stale, 1 archived, consolidation applied"]);
    expect(readCuratorState(home)).toMatchObject({ lastSweepAt: T0, runs: 1 });
  });
});
