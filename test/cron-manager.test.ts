// Tests for the cron manager (src/cron/manager.ts) — the shared validation /
// normalisation helpers and the daemon-side CronControl (chat-ops spec §5.1,
// §5.3).
//
// Coverage:
// - parseInterval / formatInterval grammar tables
// - jobKind classification
// - buildCronJob happy paths and every failure message
// - the project rule (memory-facts II spec §4.2): the shape check is shared
//   with the daemon's config validation, the configured-slug check only on add
// - createCronControl: add/remove rewrite config.json via mutateConfig and
//   trigger exactly one reload; list() re-reads the config and joins cron_state

import { afterEach, describe, expect, test } from "bun:test";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Database } from "bun:sqlite";
import { openDatabase } from "../src/db";
import { loadConfig } from "../src/config";
import { collectJobProblems, type CronJobDefinition } from "../src/cron/scheduler";
import {
  buildCronJob,
  createCronControl,
  CRON_JOB_ID_PATTERN,
  formatInterval,
  jobBodyProblems,
  jobKind,
  parseInterval,
  type CronControl,
} from "../src/cron/manager";

const tempDirs: string[] = [];
const activeDbs: Database[] = [];

function makeTempHome(): string {
  const dir = mkdtempSync(join(tmpdir(), "herald-cron-mgr-"));
  tempDirs.push(dir);
  return dir;
}

function writeMinimalConfig(dir: string): void {
  writeFileSync(
    join(dir, "config.json"),
    JSON.stringify({
      profile: "work",
      projects: [{ slug: "demo", paths: ["/tmp/demo"] }],
    }),
  );
}

function makeControl(homeDir: string): { control: CronControl; reloadCalls: CronJobDefinition[][] } {
  const reloadCalls: CronJobDefinition[][] = [];
  const control = createCronControl({
    homeDir,
    db: openDatabase(":memory:"),
    reload: (jobs) => {
      reloadCalls.push(jobs);
      return { ok: true, count: jobs.length };
    },
  });
  return { control, reloadCalls };
}

afterEach(() => {
  for (const db of activeDbs.splice(0)) {
    db.close();
  }
  for (const dir of tempDirs.splice(0)) {
    rmSync(dir, { recursive: true, force: true });
  }
});

describe("parseInterval / formatInterval", () => {
  test("parseInterval accepts the N[s|m|h|d] grammar", () => {
    expect(parseInterval("10m")).toBe(600);
    expect(parseInterval("30s")).toBe(30);
    expect(parseInterval("2h")).toBe(7200);
    expect(parseInterval("1d")).toBe(86400);
    expect(parseInterval("7s")).toBe(7);
  });

  test("parseInterval rejects malformed or zero specs", () => {
    expect(parseInterval(" 10m")).toBeNull(); // no surrounding whitespace
    expect(parseInterval("10m ")).toBeNull();
    expect(parseInterval("m")).toBeNull();
    expect(parseInterval("")).toBeNull();
    expect(parseInterval("1.5h")).toBeNull();
    expect(parseInterval("-5m")).toBeNull();
    expect(parseInterval("1w")).toBeNull();
    expect(parseInterval("10")).toBeNull(); // missing unit
    expect(parseInterval("0s")).toBeNull(); // zero value
    expect(parseInterval("0m")).toBeNull();
    expect(parseInterval("0d")).toBeNull();
  });

  test("formatInterval is the inverse for exact multiples, else seconds", () => {
    expect(formatInterval(1)).toBe("1s");
    expect(formatInterval(7)).toBe("7s");
    expect(formatInterval(60)).toBe("1m");
    expect(formatInterval(600)).toBe("10m");
    expect(formatInterval(3600)).toBe("1h");
    expect(formatInterval(7200)).toBe("2h");
    expect(formatInterval(86400)).toBe("1d");
    expect(formatInterval(172800)).toBe("2d");
    expect(formatInterval(5400)).toBe("90m"); // 1.5h is not an exact hour multiple
    expect(formatInterval(86401)).toBe("86401s");
  });
});

describe("jobKind", () => {
  test("classifies script, monitor (with or without prompt), and prompt", () => {
    expect(jobKind({ id: "s", intervalSec: 60, scriptCommand: "echo hi" })).toBe("script");
    expect(jobKind({ id: "m", intervalSec: 60, monitorCommand: "./probe" })).toBe("monitor");
    expect(jobKind({ id: "mp", intervalSec: 60, monitorCommand: "./probe", prompt: "look" })).toBe("monitor");
    expect(jobKind({ id: "p", intervalSec: 60, prompt: "hello" })).toBe("prompt");
  });
});

describe("CRON_JOB_ID_PATTERN", () => {
  test("accepts lowercase ids with dots, dashes, underscores; rejects the rest", () => {
    expect(CRON_JOB_ID_PATTERN.test("watch-1")).toBe(true);
    expect(CRON_JOB_ID_PATTERN.test("a.b_c-d0")).toBe(true);
    expect(CRON_JOB_ID_PATTERN.test("0start")).toBe(true);
    expect(CRON_JOB_ID_PATTERN.test("Bad")).toBe(false);
    expect(CRON_JOB_ID_PATTERN.test("-x")).toBe(false);
    expect(CRON_JOB_ID_PATTERN.test(".x")).toBe(false);
    expect(CRON_JOB_ID_PATTERN.test("")).toBe(false);
    expect(CRON_JOB_ID_PATTERN.test("has space")).toBe(false);
  });
});

describe("buildCronJob", () => {
  test("interval happy path normalises to intervalSec with the documented key order", () => {
    const result = buildCronJob({ id: "job-a", interval: "10m", prompt: "hi" }, []);
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.job).toEqual({ id: "job-a", intervalSec: 600, prompt: "hi" });
    expect(Object.keys(result.job)).toEqual(["id", "intervalSec", "prompt"]);
  });

  test("cron + timezone happy path", () => {
    const result = buildCronJob({ id: "job-b", cron: "0 9 * * *", timezone: "Europe/Minsk", prompt: "go" }, []);
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.job).toEqual({ id: "job-b", cron: "0 9 * * *", timezone: "Europe/Minsk", prompt: "go" });
    expect(Object.keys(result.job)).toEqual(["id", "cron", "timezone", "prompt"]);
  });

  test("script + deliver happy path", () => {
    const result = buildCronJob({ id: "job-c", interval: "30s", scriptCommand: "echo hi", deliver: "on-change" }, []);
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.job).toEqual({ id: "job-c", intervalSec: 30, scriptCommand: "echo hi", deliver: "on-change" });
    expect(Object.keys(result.job)).toEqual(["id", "intervalSec", "scriptCommand", "deliver"]);
  });

  test("paused is written only when true", () => {
    const paused = buildCronJob({ id: "p1", interval: "1m", prompt: "x", paused: true }, []);
    expect(paused.ok).toBe(true);
    if (paused.ok) {
      expect(paused.job.paused).toBe(true);
      expect(Object.keys(paused.job)).toEqual(["id", "intervalSec", "prompt", "paused"]);
    }
    const unpaused = buildCronJob({ id: "p2", interval: "1m", prompt: "x", paused: false }, []);
    expect(unpaused.ok).toBe(true);
    if (unpaused.ok) {
      expect("paused" in unpaused.job).toBe(false);
      expect(Object.keys(unpaused.job)).toEqual(["id", "intervalSec", "prompt"]);
    }
  });

  test("rejects a duplicate id", () => {
    const result = buildCronJob({ id: "dup", interval: "1m", prompt: "x" }, ["dup"]);
    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.problems).toContain('job "dup": id already exists');
  });

  test("rejects ids violating the pattern (uppercase, leading - or ., empty)", () => {
    for (const id of ["Bad", "-x", ".x", ""]) {
      const result = buildCronJob({ id, interval: "1m", prompt: "x" }, []);
      expect(result.ok).toBe(false);
      if (result.ok) return;
      expect(result.problems).toContain(`job "${id}": id must match /^[a-z0-9][a-z0-9._-]*$/`);
    }
  });

  test("rejects both schedules and no schedule with the same message", () => {
    const both = buildCronJob({ id: "both", cron: "0 9 * * *", interval: "1m", prompt: "x" }, []);
    expect(both.ok).toBe(false);
    if (!both.ok) expect(both.problems).toContain('job "both": specify exactly one of cron or interval');

    const none = buildCronJob({ id: "none", prompt: "x" }, []);
    expect(none.ok).toBe(false);
    if (!none.ok) expect(none.problems).toContain('job "none": specify exactly one of cron or interval');
  });

  test("rejects interval specs that fail the grammar, including 0s", () => {
    for (const spec of ["abc", " 10m", "1.5h", "1w", "0s"]) {
      const result = buildCronJob({ id: "grammar", interval: spec, prompt: "x" }, []);
      expect(result.ok).toBe(false);
      if (result.ok) return;
      expect(result.problems).toContain(`job "grammar": interval "${spec}" must look like 10m, 2h, 1d or 30s`);
    }
  });

  test("rejects zero bodies and scriptCommand combined with another body", () => {
    const zeroBodies = buildCronJob({ id: "empty", interval: "1m" }, []);
    expect(zeroBodies.ok).toBe(false);
    if (!zeroBodies.ok) {
      expect(zeroBodies.problems).toContain('job "empty": specify monitorCommand, prompt or scriptCommand');
    }

    const scriptPlusPrompt = buildCronJob({ id: "two", interval: "1m", prompt: "x", scriptCommand: "run" }, []);
    expect(scriptPlusPrompt.ok).toBe(false);
    if (!scriptPlusPrompt.ok) {
      expect(scriptPlusPrompt.problems).toContain('job "two": scriptCommand cannot be combined with monitorCommand or prompt');
    }

    const scriptPlusMonitor = buildCronJob({ id: "three", interval: "1m", monitorCommand: "probe", scriptCommand: "run" }, []);
    expect(scriptPlusMonitor.ok).toBe(false);
    if (!scriptPlusMonitor.ok) {
      expect(scriptPlusMonitor.problems).toContain('job "three": scriptCommand cannot be combined with monitorCommand or prompt');
    }
  });

  test("monitorCommand may carry the prompt of the changed-output turn (spec §4.1)", () => {
    const result = buildCronJob(
      { id: "ci", cron: "0 7 * * 1-5", monitorCommand: "scripts/ci.sh", prompt: "Summarize the diff." },
      [],
    );
    expect(result).toEqual({
      ok: true,
      job: { id: "ci", cron: "0 7 * * 1-5", prompt: "Summarize the diff.", monitorCommand: "scripts/ci.sh" },
    });
  });

  test("rejects deliver without scriptCommand", () => {
    const result = buildCronJob({ id: "deliv", interval: "1m", prompt: "x", deliver: "always" }, []);
    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.problems).toContain('job "deliv": deliver is only valid together with scriptCommand');
  });

  test("the §4.1 body-kind rule is one shared function: cron add and the daemon's config validation report the same lines", () => {
    const cases: Array<{ name: string; body: Record<string, string>; expected: string[] }> = [
      { name: "no body", body: {}, expected: ["specify monitorCommand, prompt or scriptCommand"] },
      { name: "script + prompt", body: { scriptCommand: "run", prompt: "x" }, expected: ["scriptCommand cannot be combined with monitorCommand or prompt"] },
      { name: "script + monitor", body: { scriptCommand: "run", monitorCommand: "probe" }, expected: ["scriptCommand cannot be combined with monitorCommand or prompt"] },
      { name: "script + monitor + deliver", body: { scriptCommand: "run", monitorCommand: "probe", deliver: "always" }, expected: ["scriptCommand cannot be combined with monitorCommand or prompt"] },
      { name: "deliver + prompt", body: { prompt: "x", deliver: "always" }, expected: ["deliver is only valid together with scriptCommand"] },
      { name: "deliver + monitor", body: { monitorCommand: "probe", deliver: "on-change" }, expected: ["deliver is only valid together with scriptCommand"] },
      { name: "monitor + prompt", body: { monitorCommand: "probe", prompt: "Summarise the diff." }, expected: [] },
      { name: "script + deliver", body: { scriptCommand: "run", deliver: "on-change" }, expected: [] },
      { name: "prompt alone", body: { prompt: "x" }, expected: [] },
    ];
    for (const c of cases) {
      const viaCli = buildCronJob({ id: "shared", interval: "1m", ...c.body } as never, []);
      const viaConfig = collectJobProblems([{ id: "shared", intervalSec: 60, ...c.body } as CronJobDefinition]);
      const cliLines = viaCli.ok ? [] : viaCli.problems;
      expect(cliLines).toEqual(c.expected.map((line) => `job "shared": ${line}`));
      expect(viaConfig).toEqual(cliLines);
    }
  });

  test("the project rule is one shared function: the shape check runs on both sides, the configured-slug check only on cron add", () => {
    expect(collectJobProblems([{ id: "shared", intervalSec: 60, project: "  ", prompt: "hi" }]))
      .toEqual(['job "shared": project must be non-empty when present']);
    expect(collectJobProblems([{ id: "shared", intervalSec: 60, project: "ghost", prompt: "hi" }])).toEqual([]);
    expect(collectJobProblems([{ id: "shared", intervalSec: 60, project: "demo", prompt: "hi" }])).toEqual([]);
  });

  test("rejects timezone without cron (i.e. with interval)", () => {
    const result = buildCronJob({ id: "tzless", interval: "1m", prompt: "x", timezone: "Europe/Minsk" }, []);
    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.problems).toContain('job "tzless": timezone is only valid together with cron');
  });

  test("shared collectJobProblems messages apply (invalid cron pattern, whitespace prompt)", () => {
    const badCron = buildCronJob({ id: "badcron", cron: "not a cron", prompt: "x" }, []);
    expect(badCron.ok).toBe(false);
    if (!badCron.ok) {
      expect(badCron.problems.some((p) => p.includes('job "badcron": invalid cron pattern "not a cron"'))).toBe(true);
    }

    const blankPrompt = buildCronJob({ id: "blank", interval: "1m", prompt: "   " }, []);
    expect(blankPrompt.ok).toBe(false);
    if (!blankPrompt.ok) {
      expect(blankPrompt.problems).toContain('job "blank": prompt must be non-empty when present');
    }
  });

  test("never throws for garbage input", () => {
    const garbage = buildCronJob({ id: "g", cron: "!!!", interval: "!!", prompt: "  ", scriptCommand: "", deliver: "sometimes" as never }, []);
    expect(garbage.ok).toBe(false);
    if (!garbage.ok) expect(garbage.problems.length).toBeGreaterThan(0);
  });
});

describe("createCronControl", () => {
  test("add rewrites config.json, reloads once with the new list, and returns the reload outcome", () => {
    const dir = makeTempHome();
    writeMinimalConfig(dir);
    const { control, reloadCalls } = makeControl(dir);

    const result = control.add({ id: "added", interval: "10m", prompt: "hi" });
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.job).toEqual({ id: "added", intervalSec: 600, prompt: "hi" });
    expect(result.reload).toEqual({ ok: true, count: 1 });

    // Reload got the FULL new list, exactly once.
    expect(reloadCalls).toHaveLength(1);
    expect(reloadCalls[0]?.map((job) => job.id)).toEqual(["added"]);

    // The job is persisted in config.json.
    const persisted = loadConfig(dir).config.cronJobs;
    expect(persisted).toEqual([{ id: "added", intervalSec: 600, prompt: "hi" }]);
  });

  test("add passes the reload outcome through even when the reload fails", () => {
    const dir = makeTempHome();
    writeMinimalConfig(dir);
    const control = createCronControl({
      homeDir: dir,
      db: openDatabase(":memory:"),
      reload: () => ({ ok: false, error: "reload exploded" }),
    });
    const result = control.add({ id: "added", interval: "1m", prompt: "x" });
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.reload).toEqual({ ok: false, error: "reload exploded" });
    // The rewrite itself still happened (reload failure is reported, not rolled back).
    expect(loadConfig(dir).config.cronJobs).toHaveLength(1);
  });

  test("a duplicate add fails without rewriting the file or calling reload", () => {
    const dir = makeTempHome();
    writeMinimalConfig(dir);
    const { control, reloadCalls } = makeControl(dir);
    expect(control.add({ id: "job", interval: "1m", prompt: "x" }).ok).toBe(true);
    const before = readFileSync(join(dir, "config.json"), "utf8");
    expect(reloadCalls).toHaveLength(1);

    const second = control.add({ id: "job", interval: "2m", prompt: "y" });
    expect(second.ok).toBe(false);
    if (second.ok) return;
    expect(second.problems).toContain('job "job": id already exists');
    expect(readFileSync(join(dir, "config.json"), "utf8")).toBe(before);
    expect(reloadCalls).toHaveLength(1); // no second reload
  });

  test("remove of an unknown id reports removed:false, reload:null, no reload call", () => {
    const dir = makeTempHome();
    writeMinimalConfig(dir);
    const { control, reloadCalls } = makeControl(dir);

    const result = control.remove("ghost");
    expect(result).toEqual({ removed: false, reload: null });
    expect(reloadCalls).toHaveLength(0);
  });

  test("remove of a known id rewrites config.json and reloads with the shortened list", () => {
    const dir = makeTempHome();
    writeMinimalConfig(dir);
    const { control, reloadCalls } = makeControl(dir);
    control.add({ id: "keep", interval: "1m", prompt: "x" });
    control.add({ id: "drop", interval: "2m", prompt: "y" });
    expect(reloadCalls).toHaveLength(2);

    const result = control.remove("drop");
    expect(result.removed).toBe(true);
    expect(result.reload).toEqual({ ok: true, count: 1 });
    expect(reloadCalls).toHaveLength(3);
    expect(reloadCalls[2]?.map((job) => job.id)).toEqual(["keep"]);
    expect(loadConfig(dir).config.cronJobs.map((job) => job.id)).toEqual(["keep"]);
  });

  test("list re-reads the config each call and joins persisted cron_state rows", () => {
    const dir = makeTempHome();
    writeMinimalConfig(dir);
    const db = openDatabase(":memory:");
    activeDbs.push(db);
    const control = createCronControl({
      homeDir: dir,
      db,
      reload: (jobs) => ({ ok: true, count: jobs.length }),
    });

    control.add({ id: "watched", interval: "1m", prompt: "x" });
    const before = control.list();
    expect(before).toHaveLength(1);
    expect(before[0]?.job.id).toBe("watched");
    expect(before[0]?.state).toBeNull();

    db.run("INSERT INTO cron_state (job_id, last_run_at, next_run_at) VALUES (?, ?, ?)", ["watched", 1234, 1300]);
    const after = control.list();
    expect(after[0]?.state?.lastRunAt).toBe(1234);
    expect(after[0]?.state?.nextRunAt).toBe(1300);

    control.remove("watched");
    expect(control.list()).toEqual([]);
  });

  test("an invalid add reports problems and leaves config.json untouched", () => {
    const dir = makeTempHome();
    writeMinimalConfig(dir);
    const { control, reloadCalls } = makeControl(dir);
    const before = readFileSync(join(dir, "config.json"), "utf8");

    const result = control.add({ id: "Bad Id", interval: "1m", prompt: "x" });
    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.problems.some((p) => p.includes("id must match"))).toBe(true);
    expect(readFileSync(join(dir, "config.json"), "utf8")).toBe(before);
    expect(reloadCalls).toHaveLength(0);
  });
});

describe("jobBodyProblems: project (memory-facts II spec §4.2)", () => {
  test("an unknown slug is refused when the configured slugs are given", () => {
    expect(jobBodyProblems({ prompt: "hi", project: "nope" }, 'job "x": ', ["demo"]))
      .toEqual(['job "x": project "nope" is not configured — herald project add it first, or drop --project']);
  });

  test("a configured slug passes", () => {
    expect(jobBodyProblems({ prompt: "hi", project: "demo" }, 'job "x": ', ["demo", "other"])).toEqual([]);
  });

  test("without the slugs argument an unknown slug passes (the daemon's validation)", () => {
    expect(jobBodyProblems({ prompt: "hi", project: "ghost" }, 'job "x": ')).toEqual([]);
  });

  test("an empty or whitespace-only project is exactly one shape line, with and without slugs", () => {
    expect(jobBodyProblems({ prompt: "hi", project: "  " }, 'job "x": ', ["demo"]))
      .toEqual(['job "x": project must be non-empty when present']);
    expect(jobBodyProblems({ prompt: "hi", project: "" }, 'job "x": ', ["demo"]))
      .toEqual(['job "x": project must be non-empty when present']);
    expect(jobBodyProblems({ prompt: "hi", project: "  " }, 'job "x": '))
      .toEqual(['job "x": project must be non-empty when present']);
  });

  test("a job without project is unchanged", () => {
    expect(jobBodyProblems({ prompt: "hi" }, 'job "x": ', ["demo"])).toEqual([]);
  });
});

describe("buildCronJob: project", () => {
  test("an unknown slug with projectSlugs is refused", () => {
    const result = buildCronJob({ id: "brief", interval: "10m", project: "nope", prompt: "hi" }, [], undefined, ["demo"]);
    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.problems)
      .toEqual(['job "brief": project "nope" is not configured — herald project add it first, or drop --project']);
  });

  test("a configured slug is kept, keyed between intervalSec and prompt", () => {
    const result = buildCronJob({ id: "brief", interval: "10m", project: "demo", prompt: "hi" }, [], undefined, ["demo"]);
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.job.project).toBe("demo");
    expect(Object.keys(result.job)).toEqual(["id", "intervalSec", "project", "prompt"]);
  });

  test("without the 4th argument an unknown slug passes (shape only)", () => {
    const result = buildCronJob({ id: "g", interval: "10m", project: "ghost", prompt: "hi" }, []);
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.job.project).toBe("ghost");
  });

  test("an empty project is refused with the shape line", () => {
    const result = buildCronJob({ id: "e", interval: "10m", project: "  ", prompt: "hi" }, [], undefined, ["demo"]);
    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.problems).toEqual(['job "e": project must be non-empty when present']);
  });

  test("a job without project keeps the documented key order", () => {
    const result = buildCronJob({ id: "job-a", interval: "10m", prompt: "hi" }, [], undefined, ["demo"]);
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(Object.keys(result.job)).toEqual(["id", "intervalSec", "prompt"]);
  });
});

describe("createCronControl: project", () => {
  test("add persists a configured project, reloads once with the new list, and list() shows it", () => {
    const dir = makeTempHome();
    writeMinimalConfig(dir);
    const { control, reloadCalls } = makeControl(dir);

    const result = control.add({ id: "brief", interval: "10m", project: "demo", prompt: "hi" });
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(JSON.parse(readFileSync(join(dir, "config.json"), "utf8")).cronJobs)
      .toEqual([{ id: "brief", intervalSec: 600, project: "demo", prompt: "hi" }]);
    expect(reloadCalls).toHaveLength(1);
    expect(reloadCalls[0]).toEqual([{ id: "brief", intervalSec: 600, project: "demo", prompt: "hi" }]);
    expect(control.list()[0]?.job.project).toBe("demo");
  });

  test("add refuses a project that is not configured, without writing or reloading", () => {
    const dir = makeTempHome();
    writeMinimalConfig(dir);
    const { control, reloadCalls } = makeControl(dir);
    const before = readFileSync(join(dir, "config.json"), "utf8");

    const result = control.add({ id: "brief", interval: "10m", project: "ghost", prompt: "hi" });
    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.problems)
      .toEqual(['job "brief": project "ghost" is not configured — herald project add it first, or drop --project']);
    expect(readFileSync(join(dir, "config.json"), "utf8")).toBe(before);
    expect(reloadCalls).toHaveLength(0);
  });
});
