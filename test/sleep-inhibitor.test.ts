import { describe, expect, test } from "bun:test";
import { existsSync } from "node:fs";
import {
  parsePreventSleepArg,
  SleepInhibitor,
  type SleepInhibitorChild,
} from "../src/service/sleep-inhibitor";

function makeFakeSpawner() {
  const spawns: Array<{ cmd: string; args: string[]; killed: Array<NodeJS.Signals | number | undefined>; unrefd: boolean }> = [];
  const spawnFn = (cmd: string, args: string[]): SleepInhibitorChild => {
    const entry = { cmd, args, killed: [] as Array<NodeJS.Signals | number | undefined>, unrefd: false };
    spawns.push(entry);
    return {
      kill: (sig) => {
        entry.killed.push(sig);
        return true;
      },
      unref: () => {
        entry.unrefd = true;
      },
      on: () => {},
    };
  };
  return { spawns, spawnFn };
}

describe("parsePreventSleepArg", () => {
  test("parses canonical modes, aliases, and rejects invalid strings", () => {
    expect(parsePreventSleepArg("off")).toBe("off");
    expect(parsePreventSleepArg("NONE")).toBe("off");
    expect(parsePreventSleepArg("0")).toBe("off");
    expect(parsePreventSleepArg("false")).toBe("off");
    expect(parsePreventSleepArg("never")).toBe("off");

    expect(parsePreventSleepArg("while-busy")).toBe("while-busy");
    expect(parsePreventSleepArg(" busy ")).toBe("while-busy");
    expect(parsePreventSleepArg("active")).toBe("while-busy");

    expect(parsePreventSleepArg("always")).toBe("always");
    expect(parsePreventSleepArg("ON")).toBe("always");
    expect(parsePreventSleepArg("awake")).toBe("always");
    expect(parsePreventSleepArg("true")).toBe("always");
    expect(parsePreventSleepArg("1")).toBe("always");

    expect(parsePreventSleepArg("maybe")).toBeNull();
    expect(parsePreventSleepArg("")).toBeNull();
  });
});

describe("SleepInhibitor", () => {
  test("mode off never spawns even when hub or workers are busy", () => {
    const { spawns, spawnFn } = makeFakeSpawner();
    const inh = new SleepInhibitor({
      mode: "off",
      platform: "darwin",
      pid: 1234,
      existsSyncFn: () => true,
      spawnFn,
    });
    inh.setHubBusy(true);
    inh.setActiveTasks(3);
    expect(spawns.length).toBe(0);
    expect(inh.getStatus()).toEqual({ mode: "off", active: false, backend: "none" });
  });

  test("mode while-busy spawns caffeinate on hub/task activity and releases when idle", () => {
    const { spawns, spawnFn } = makeFakeSpawner();
    const inh = new SleepInhibitor({
      mode: "while-busy",
      platform: "darwin",
      pid: 4242,
      existsSyncFn: () => true,
      spawnFn,
    });
    expect(spawns.length).toBe(0);
    expect(inh.getStatus()).toEqual({ mode: "while-busy", active: false, backend: "none" });

    inh.setHubBusy(true);
    expect(spawns.length).toBe(1);
    expect(spawns[0]?.cmd).toBe("/usr/bin/caffeinate");
    expect(spawns[0]?.args).toEqual(["-i", "-w", "4242"]);
    expect(spawns[0]?.unrefd).toBe(true);
    expect(inh.getStatus()).toEqual({ mode: "while-busy", active: true, backend: "caffeinate" });

    // Adding active tasks keeps the same child running
    inh.setActiveTasks(2);
    expect(spawns.length).toBe(1);

    // Hub finishes, tasks still running -> stays inhibited
    inh.setHubBusy(false);
    expect(spawns[0]?.killed.length).toBe(0);
    expect(inh.getStatus().active).toBe(true);

    // Last task finishes -> released
    inh.setActiveTasks(0);
    expect(spawns[0]?.killed).toEqual(["SIGTERM"]);
    expect(inh.getStatus()).toEqual({ mode: "while-busy", active: false, backend: "none" });
  });

  test("mode always spawns immediately, stays alive when idle, and stops cleanly", () => {
    const { spawns, spawnFn } = makeFakeSpawner();
    const inh = new SleepInhibitor({
      mode: "off",
      platform: "darwin",
      pid: 99,
      existsSyncFn: () => true,
      spawnFn,
    });
    inh.setMode("always");
    expect(spawns.length).toBe(1);
    expect(inh.getStatus()).toEqual({ mode: "always", active: true, backend: "caffeinate" });

    inh.setHubBusy(false);
    inh.setActiveTasks(0);
    expect(spawns[0]?.killed.length).toBe(0);

    inh.setMode("off");
    expect(spawns[0]?.killed).toEqual(["SIGTERM"]);
    expect(inh.getStatus()).toEqual({ mode: "off", active: false, backend: "none" });

    inh.setMode("always");
    expect(spawns.length).toBe(2);
    inh.stop();
    expect(spawns[1]?.killed).toEqual(["SIGTERM"]);
    expect(inh.getStatus().active).toBe(false);

    // After stop(), mode changes do not respawn.
    inh.setMode("always");
    expect(spawns.length).toBe(2);
  });

  test("Linux uses systemd-inhibit and warns once if missing", () => {
    const { spawns, spawnFn } = makeFakeSpawner();
    const inh = new SleepInhibitor({
      mode: "always",
      platform: "linux",
      whichFn: (bin) => (bin === "systemd-inhibit" ? "/usr/bin/systemd-inhibit" : null),
      existsSyncFn: (p) => p === "/usr/bin/systemd-inhibit",
      spawnFn,
    });
    expect(spawns.length).toBe(1);
    expect(spawns[0]?.cmd).toBe("/usr/bin/systemd-inhibit");
    expect(spawns[0]?.args).toEqual([
      "--what=idle:sleep",
      "--who=Herald",
      "--why=Herald daemon active",
      "--mode=block",
      "sleep",
      "infinity",
    ]);
    expect(inh.getStatus()).toEqual({ mode: "always", active: true, backend: "systemd-inhibit" });
    inh.stop();

    const warnings: string[] = [];
    const missing = new SleepInhibitor({
      mode: "always",
      platform: "linux",
      whichFn: () => null,
      existsSyncFn: () => false,
      spawnFn,
      log: (msg) => warnings.push(msg),
    });
    missing.setHubBusy(true);
    expect(missing.getStatus().active).toBe(false);
    expect(warnings.length).toBe(1);
    expect(warnings[0]).toContain("no sleep inhibitor binary");
  });

  test.skipIf(!(process.platform === "darwin" && existsSync("/usr/bin/caffeinate")))(
    "live macOS caffeinate starts and stops cleanly",
    () => {
      const inh = new SleepInhibitor({ mode: "always" });
      try {
        expect(inh.getStatus()).toEqual({ mode: "always", active: true, backend: "caffeinate" });
      } finally {
        inh.stop();
      }
      expect(inh.getStatus().active).toBe(false);
    },
  );
});
