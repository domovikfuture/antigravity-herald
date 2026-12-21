// Task 13 step 4: telemetry events, pure fold and the derived snapshot.
// All interaction happens under mkdtemp homes; nothing touches ~/.agy-hub.

import { afterAll, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  emptySnapshot,
  foldUsage,
  parseUsageEvent,
  readUsage,
  readUsageEvents,
  recordUsage,
  usageEventsPath,
  usageSnapshotPath,
  type UsageEvent,
  type UsageSnapshot,
} from "../src/skills/usage";

const tempDirs: string[] = [];

function makeTempHome(): string {
  const dir = mkdtempSync(join(tmpdir(), "agyhub-usage-"));
  tempDirs.push(dir);
  return dir;
}

afterAll(() => {
  for (const dir of tempDirs) {
    rmSync(dir, { recursive: true, force: true });
  }
});

describe("parseUsageEvent", () => {
  test("accepts a well-shaped event with optional detail", () => {
    expect(parseUsageEvent({ ts: 1, id: "profile/x", type: "view", by: "user" })).toEqual({
      ts: 1,
      id: "profile/x",
      type: "view",
      by: "user",
    });
    expect(parseUsageEvent({ ts: 1, id: "repo/x", type: "absorb", by: "curator", detail: "profile/y" })).toEqual({
      ts: 1,
      id: "repo/x",
      type: "absorb",
      by: "curator",
      detail: "profile/y",
    });
  });

  test("rejects wrong shapes and unknown enum values", () => {
    expect(parseUsageEvent(null)).toBeNull();
    expect(parseUsageEvent("event")).toBeNull();
    expect(parseUsageEvent(["event"])).toBeNull();
    expect(parseUsageEvent({ id: "x", type: "view", by: "user" })).toBeNull(); // ts missing
    expect(parseUsageEvent({ ts: Number.NaN, id: "x", type: "view", by: "user" })).toBeNull();
    expect(parseUsageEvent({ ts: 1, type: "view", by: "user" })).toBeNull(); // id missing
    expect(parseUsageEvent({ ts: 1, id: "", type: "view", by: "user" })).toBeNull();
    expect(parseUsageEvent({ ts: 1, id: "x", type: "explode", by: "user" })).toBeNull();
    expect(parseUsageEvent({ ts: 1, id: "x", type: "view", by: "robot" })).toBeNull();
    expect(parseUsageEvent({ ts: 1, id: "x", type: "view", by: "user", detail: 5 })).toBeNull();
  });
});

describe("foldUsage", () => {
  test("applies the full event alphabet to a single skill", () => {
    const events: UsageEvent[] = [
      { ts: 1, id: "profile/alpha", type: "create", by: "agent" },
      { ts: 2, id: "profile/alpha", type: "view", by: "user" },
      { ts: 3, id: "profile/alpha", type: "view", by: "agent" },
      { ts: 4, id: "profile/alpha", type: "patch", by: "curator" },
      { ts: 5, id: "profile/alpha", type: "pin", by: "user" },
      { ts: 6, id: "profile/alpha", type: "unpin", by: "user" },
      { ts: 7, id: "profile/alpha", type: "pin", by: "user" },
      { ts: 8, id: "profile/alpha", type: "archive", by: "curator" },
      { ts: 9, id: "profile/alpha", type: "restore", by: "user" },
      { ts: 10, id: "profile/alpha", type: "absorb", by: "curator", detail: "profile/beta" },
    ];
    const snapshot = foldUsage(events);
    expect(snapshot.version).toBe(1);
    expect(snapshot.skills["profile/alpha"]).toEqual({
      viewCount: 2,
      patchCount: 1,
      createdAt: 1,
      lastActivityAt: 10,
      state: "active",
      pinned: true,
      createdBy: "agent",
      absorbedInto: "profile/beta",
      disabled: false,
    });
  });

  test("disable/enable flip the flag; absorb without detail stores null; user-created skills remember the actor", () => {
    const snapshot = foldUsage([
      { ts: 1, id: "profile/alpha", type: "create", by: "user" },
      { ts: 2, id: "profile/alpha", type: "disable", by: "curator" },
      { ts: 3, id: "repo/beta", type: "create", by: "agent" },
      { ts: 4, id: "repo/beta", type: "absorb", by: "curator" },
      { ts: 5, id: "profile/alpha", type: "enable", by: "curator" },
    ]);
    expect(snapshot.skills["profile/alpha"]).toMatchObject({ disabled: false, createdBy: "user" });
    expect(snapshot.skills["repo/beta"]).toMatchObject({ absorbedInto: null, createdBy: "agent" });
  });

  test("out-of-order input is folded by ts", () => {
    const snapshot = foldUsage([
      { ts: 5, id: "profile/x", type: "view", by: "user" },
      { ts: 1, id: "profile/x", type: "create", by: "agent" },
      { ts: 3, id: "profile/x", type: "view", by: "user" },
    ]);
    expect(snapshot.skills["profile/x"]).toMatchObject({
      createdAt: 1,
      lastActivityAt: 5,
      viewCount: 2,
      patchCount: 0,
    });
  });

  test("skill keys are inserted in first-seen ts order", () => {
    const snapshot = foldUsage([
      { ts: 1, id: "profile/b", type: "create", by: "agent" },
      { ts: 2, id: "profile/a", type: "create", by: "agent" },
      { ts: 3, id: "profile/b", type: "view", by: "user" },
    ]);
    expect(Object.keys(snapshot.skills)).toEqual(["profile/b", "profile/a"]);
  });

  test("the disabled list mirrors ids and bare names onto the event flag", () => {
    const events: UsageEvent[] = [
      { ts: 1, id: "profile/alpha", type: "create", by: "agent" },
      { ts: 2, id: "repo/alpha", type: "create", by: "agent" },
      { ts: 3, id: "project/p/gamma", type: "create", by: "agent" },
    ];
    const byId = foldUsage(events, ["profile/alpha"]);
    expect(byId.skills["profile/alpha"]?.disabled).toBe(true);
    expect(byId.skills["repo/alpha"]?.disabled).toBe(false);
    const byBareName = foldUsage(events, [" alpha "]);
    expect(byBareName.skills["profile/alpha"]?.disabled).toBe(true);
    expect(byBareName.skills["repo/alpha"]?.disabled).toBe(true);
    expect(byBareName.skills["project/p/gamma"]?.disabled).toBe(false);
  });

  test("emptySnapshot is a version-1 snapshot with no skills", () => {
    expect(emptySnapshot()).toEqual({ version: 1, skills: {} });
  });
});

describe("recordUsage + readUsageEvents", () => {
  test("appends exactly one JSON line per call and rewrites the snapshot compactly with 0600 modes", () => {
    const home = makeTempHome();
    const first = recordUsage(home, { id: "profile/alpha", type: "create", by: "agent" });
    expect(first.ts).toBeGreaterThan(0);
    const second = recordUsage(home, { id: "profile/alpha", type: "view", by: "user", ts: 1234 });
    expect(second.ts).toBe(1234);

    const eventsFile = usageEventsPath(home);
    expect(eventsFile).toBe(join(home, "skills", ".usage.jsonl"));
    expect(statSync(eventsFile).mode & 0o777).toBe(0o600);
    const raw = readFileSync(eventsFile, "utf8");
    expect(raw.endsWith("\n")).toBe(true);
    const lines = raw.split("\n");
    expect(lines).toHaveLength(3);
    expect(lines[2]).toBe("");
    expect(lines[0]).toBe(JSON.stringify(first));
    expect(lines[1]).toBe(JSON.stringify(second));

    const snapshotFile = usageSnapshotPath(home);
    expect(snapshotFile).toBe(join(home, "skills", ".usage.json"));
    expect(statSync(snapshotFile).mode & 0o777).toBe(0o600);
    const { events } = readUsageEvents(home);
    expect(readFileSync(snapshotFile, "utf8")).toBe(`${JSON.stringify(foldUsage(events))}\n`);
  });

  test("counts corrupt lines, ignores blank lines and never throws", () => {
    const home = makeTempHome();
    const eventsFile = usageEventsPath(home);
    mkdirSync(join(home, "skills"), { recursive: true, mode: 0o700 });
    writeFileSync(
      eventsFile,
      [
        JSON.stringify({ ts: 1, id: "profile/ok", type: "create", by: "agent" }),
        "{not json",
        '{"foo":1}',
        "",
        JSON.stringify({ ts: 2, id: "profile/ok", type: "view", by: "user" }),
        "   ",
      ].join("\n") + "\n",
    );
    const { events, corruptLines } = readUsageEvents(home);
    expect(corruptLines).toBe(2);
    expect(events).toHaveLength(2);

    // foldUsage fed through the same parser ignores the corrupt shapes too.
    const snapshot = foldUsage(events.map((event) => parseUsageEvent(event)).filter((event) => event !== null));
    expect(Object.keys(snapshot.skills)).toEqual(["profile/ok"]);

    expect(readUsageEvents(join(home, "does-not-exist"))).toEqual({ events: [], corruptLines: 0 });
  });

  test("readUsage prefers a valid .usage.json and re-folds a missing or corrupt one", () => {
    const home = makeTempHome();
    const snapshotFile = usageSnapshotPath(home);
    mkdirSync(join(home, "skills"), { recursive: true, mode: 0o700 });
    recordUsage(home, { id: "profile/alpha", type: "create", by: "agent", ts: 7 });
    recordUsage(home, { id: "profile/alpha", type: "view", by: "user", ts: 8 });

    const cached = JSON.parse(readFileSync(snapshotFile, "utf8")) as UsageSnapshot;
    expect(readUsage(home)).toEqual(cached);

    // Corrupt snapshot -> re-fold from the events file.
    writeFileSync(snapshotFile, "{broken");
    expect(readUsage(home)).toEqual(foldUsage(readUsageEvents(home).events));
    expect(readUsage(home)).toMatchObject({ version: 1 });

    // Wrong shape (version !== 1) -> re-fold.
    writeFileSync(snapshotFile, JSON.stringify({ version: 2, skills: {} }));
    expect(readUsage(home)).toMatchObject({ version: 1 });

    // Missing snapshot -> re-fold.
    rmSync(snapshotFile);
    expect(readUsage(home)).toMatchObject({ version: 1 });

    // Missing everything -> empty snapshot.
    expect(readUsage(join(home, "empty-home"))).toEqual(emptySnapshot());
  });

  test("an explicit ts is stored verbatim and the disabled mirror is applied", () => {
    const home = makeTempHome();
    recordUsage(home, { id: "profile/alpha", type: "create", by: "agent" }, { disabled: ["alpha"] });
    expect(readUsage(home).skills["profile/alpha"]?.disabled).toBe(true);
  });

  test("ten concurrent recordUsage processes append 20 events without loss", async () => {
    const home = makeTempHome();
    const fixture = join(import.meta.dir, "fixtures", "usage-append.ts");
    const procs = Array.from({ length: 10 }, (_, index) =>
      Bun.spawn(["bun", "run", fixture, home, `profile/stress-${index}`], { stdout: "pipe", stderr: "pipe" }),
    );
    const exitCodes = await Promise.all(procs.map((proc) => proc.exited));
    for (const code of exitCodes) {
      expect(code).toBe(0);
    }
    const { events, corruptLines } = readUsageEvents(home);
    expect(corruptLines).toBe(0);
    expect(events).toHaveLength(20);

    recordUsage(home, { id: "profile/final", type: "view", by: "agent" });
    const reread = readUsageEvents(home);
    expect(reread.events).toHaveLength(21);
    expect(readUsage(home)).toEqual(foldUsage(reread.events));
  }, 60_000);
});
