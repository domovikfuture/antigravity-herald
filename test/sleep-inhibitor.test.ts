import { describe, expect, test } from "bun:test";
import { existsSync } from "node:fs";
import {
  parsePmsetBatteryOutput,
  parsePreventSleepArg,
  readBatteryStatus,
  SleepInhibitor,
  type BatteryStatus,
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

describe("parsePmsetBatteryOutput & readBatteryStatus", () => {
  test("parses macOS AC power outputs (charging, charged, AC attached not charging)", () => {
    expect(
      parsePmsetBatteryOutput(
        "Now drawing from 'AC Power'\n -InternalBattery-0 (id=12345678)\t82%; charging; 0:45 remaining present: true\n",
      ),
    ).toEqual({ onBattery: false, percent: 82 });

    expect(
      parsePmsetBatteryOutput(
        "Now drawing from 'AC Power'\n -InternalBattery-0 (id=12345678)\t100%; charged; 0:00 remaining present: true\n",
      ),
    ).toEqual({ onBattery: false, percent: 100 });

    expect(
      parsePmsetBatteryOutput(
        "Now drawing from 'AC Power'\n -InternalBattery-0 (id=12345678)\t80%; AC attached; not charging present: true\n",
      ),
    ).toEqual({ onBattery: false, percent: 80 });
  });

  test("parses macOS discharging battery outputs", () => {
    expect(
      parsePmsetBatteryOutput(
        "Now drawing from 'Battery Power'\n -InternalBattery-0 (id=12345678)\t14%; discharging; 1:12 remaining present: true\n",
      ),
    ).toEqual({ onBattery: true, percent: 14 });

    expect(
      parsePmsetBatteryOutput(
        "Now drawing from 'Battery Power'\n -InternalBattery-0 (id=12345678)\t0%; discharging; (no estimate) present: true\n",
      ),
    ).toEqual({ onBattery: true, percent: 0 });
  });

  test("returns null for desktops without a battery, absent battery, or empty/malformed output", () => {
    expect(parsePmsetBatteryOutput("Now drawing from 'AC Power'\n")).toBeNull();
    expect(
      parsePmsetBatteryOutput(
        "Now drawing from 'AC Power'\n -InternalBattery-0 (id=12345678)\t0%; charging; present: false\n",
      ),
    ).toBeNull();
    expect(parsePmsetBatteryOutput("")).toBeNull();
    expect(parsePmsetBatteryOutput("garbage output without battery info")).toBeNull();
  });

  test("readBatteryStatus returns null cleanly on Linux/non-darwin without calling pmset", () => {
    let called = false;
    expect(
      readBatteryStatus({
        platform: "linux",
        execPmset: () => {
          called = true;
          return "Now drawing from 'Battery Power'\n -InternalBattery-0\t10%; discharging; present: true\n";
        },
      }),
    ).toBeNull();
    expect(called).toBe(false);

    expect(
      readBatteryStatus({
        platform: "darwin",
        execPmset: () =>
          "Now drawing from 'Battery Power'\n -InternalBattery-0 (id=99)\t12%; discharging; 0:40 remaining present: true\n",
      }),
    ).toEqual({ onBattery: true, percent: 12 });

    expect(
      readBatteryStatus({
        platform: "darwin",
        execPmset: () => {
          throw new Error("pmset unavailable");
        },
      }),
    ).toBeNull();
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
      readBatteryStatus: () => null,
      spawnFn,
    });
    inh.setHubBusy(true);
    inh.setActiveTasks(3);
    expect(spawns.length).toBe(0);
    expect(inh.getStatus()).toEqual({ mode: "off", active: false, backend: "none", pausedForLowBattery: false });
  });

  test("mode while-busy spawns caffeinate on hub/task activity and releases when idle", () => {
    const { spawns, spawnFn } = makeFakeSpawner();
    const inh = new SleepInhibitor({
      mode: "while-busy",
      platform: "darwin",
      pid: 4242,
      existsSyncFn: () => true,
      readBatteryStatus: () => null,
      spawnFn,
    });
    expect(spawns.length).toBe(0);
    expect(inh.getStatus()).toEqual({ mode: "while-busy", active: false, backend: "none", pausedForLowBattery: false });

    inh.setHubBusy(true);
    expect(spawns.length).toBe(1);
    expect(spawns[0]?.cmd).toBe("/usr/bin/caffeinate");
    expect(spawns[0]?.args).toEqual(["-i", "-w", "4242"]);
    expect(spawns[0]?.unrefd).toBe(true);
    expect(inh.getStatus()).toEqual({ mode: "while-busy", active: true, backend: "caffeinate", pausedForLowBattery: false });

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
    expect(inh.getStatus()).toEqual({ mode: "while-busy", active: false, backend: "none", pausedForLowBattery: false });
    inh.stop();
  });

  test("mode always spawns immediately, stays alive when idle, and stops cleanly", () => {
    const { spawns, spawnFn } = makeFakeSpawner();
    const inh = new SleepInhibitor({
      mode: "off",
      platform: "darwin",
      pid: 99,
      existsSyncFn: () => true,
      readBatteryStatus: () => null,
      spawnFn,
    });
    inh.setMode("always");
    expect(spawns.length).toBe(1);
    expect(inh.getStatus()).toEqual({ mode: "always", active: true, backend: "caffeinate", pausedForLowBattery: false });

    inh.setHubBusy(false);
    inh.setActiveTasks(0);
    expect(spawns[0]?.killed.length).toBe(0);

    inh.setMode("off");
    expect(spawns[0]?.killed).toEqual(["SIGTERM"]);
    expect(inh.getStatus()).toEqual({ mode: "off", active: false, backend: "none", pausedForLowBattery: false });

    inh.setMode("always");
    expect(spawns.length).toBe(2);
    inh.stop();
    expect(spawns[1]?.killed).toEqual(["SIGTERM"]);
    expect(inh.getStatus().active).toBe(false);

    // After stop(), mode changes do not respawn.
    inh.setMode("always");
    expect(spawns.length).toBe(2);
  });

  test("battery floor auto-releases caffeinate, emits single pause callback, respects hysteresis, and resumes on AC or floor+5", async () => {
    const { spawns, spawnFn } = makeFakeSpawner();
    let battery: BatteryStatus | null = { onBattery: true, percent: 40 };
    const pauses: BatteryStatus[] = [];

    const inh = new SleepInhibitor({
      mode: "always",
      lowBatterySleepPct: 15,
      batteryPollIntervalMs: 15,
      platform: "darwin",
      pid: 777,
      existsSyncFn: () => true,
      readBatteryStatus: () => battery,
      onLowBatteryPause: (st) => pauses.push(st),
      spawnFn,
    });

    try {
      expect(spawns.length).toBe(1);
      expect(inh.getStatus()).toEqual({
        mode: "always",
        active: true,
        backend: "caffeinate",
        pausedForLowBattery: false,
      });

      // Drop to floor (15% on battery) -> timer poll releases caffeinate and fires callback once
      battery = { onBattery: true, percent: 15 };
      await Bun.sleep(45);
      expect(spawns[0]?.killed).toEqual(["SIGTERM"]);
      expect(inh.getStatus()).toEqual({
        mode: "always",
        active: false,
        backend: "none",
        pausedForLowBattery: true,
        batteryPercent: 15,
      });
      expect(pauses).toEqual([{ onBattery: true, percent: 15 }]);

      // Further drops while paused do NOT re-fire callback
      battery = { onBattery: true, percent: 11 };
      inh.checkBattery();
      inh.checkBattery();
      expect(pauses.length).toBe(1);
      expect(inh.getStatus().batteryPercent).toBe(11);
      expect(inh.getStatus().active).toBe(false);

      // Rising to lowBatterySleepPct + 5 (20%) on battery stays paused (hysteresis)
      battery = { onBattery: true, percent: 20 };
      inh.checkBattery();
      expect(inh.getStatus().pausedForLowBattery).toBe(true);
      expect(inh.getStatus().active).toBe(false);

      // Plugged into AC even while below floor -> resumes immediately
      battery = { onBattery: false, percent: 12 };
      inh.checkBattery();
      expect(spawns.length).toBe(2);
      expect(inh.getStatus()).toEqual({
        mode: "always",
        active: true,
        backend: "caffeinate",
        pausedForLowBattery: false,
      });

      // Second low-battery episode fires callback once again, then resumes when > floor + 5 (21%)
      battery = { onBattery: true, percent: 10 };
      inh.checkBattery();
      expect(spawns[1]?.killed).toEqual(["SIGTERM"]);
      expect(pauses.length).toBe(2);
      expect(pauses[1]).toEqual({ onBattery: true, percent: 10 });
      expect(inh.getStatus().pausedForLowBattery).toBe(true);

      battery = { onBattery: true, percent: 21 };
      inh.checkBattery();
      expect(spawns.length).toBe(3);
      expect(inh.getStatus()).toEqual({
        mode: "always",
        active: true,
        backend: "caffeinate",
        pausedForLowBattery: false,
      });
    } finally {
      inh.stop();
    }
  });

  test("lowBatterySleepPct: 0 disables battery floor monitoring and pause completely", async () => {
    const { spawns, spawnFn } = makeFakeSpawner();
    let polls = 0;
    const pauses: BatteryStatus[] = [];

    const inh = new SleepInhibitor({
      mode: "always",
      lowBatterySleepPct: 0,
      batteryPollIntervalMs: 10,
      platform: "darwin",
      pid: 555,
      existsSyncFn: () => true,
      readBatteryStatus: () => {
        polls += 1;
        return { onBattery: true, percent: 3 };
      },
      onLowBatteryPause: (st) => pauses.push(st),
      spawnFn,
    });

    try {
      await Bun.sleep(35);
      expect(polls).toBe(0);
      expect(pauses).toEqual([]);
      expect(spawns.length).toBe(1);
      expect(spawns[0]?.killed).toEqual([]);
      expect(inh.getStatus()).toEqual({
        mode: "always",
        active: true,
        backend: "caffeinate",
        pausedForLowBattery: false,
      });
    } finally {
      inh.stop();
    }
  });

  test("setLowBatterySleepPct hot-reload pauses or resumes immediately and stop() clears all timers", async () => {
    const { spawns, spawnFn } = makeFakeSpawner();
    let battery: BatteryStatus = { onBattery: true, percent: 18 };
    let polls = 0;
    const pauses: BatteryStatus[] = [];

    const inh = new SleepInhibitor({
      mode: "always",
      lowBatterySleepPct: 15,
      batteryPollIntervalMs: 10,
      platform: "darwin",
      pid: 888,
      existsSyncFn: () => true,
      readBatteryStatus: () => {
        polls += 1;
        return battery;
      },
      onLowBatteryPause: (st) => pauses.push(st),
      spawnFn,
    });

    expect(spawns.length).toBe(1);
    expect(inh.getStatus().active).toBe(true);

    // Raise threshold above current 18% -> pauses immediately
    inh.setLowBatterySleepPct(20);
    expect(spawns[0]?.killed).toEqual(["SIGTERM"]);
    expect(inh.getStatus().pausedForLowBattery).toBe(true);
    expect(pauses).toEqual([{ onBattery: true, percent: 18 }]);

    // Disable threshold (0) -> resumes immediately and stops polling
    inh.setLowBatterySleepPct(0);
    expect(spawns.length).toBe(2);
    expect(inh.getStatus().pausedForLowBattery).toBe(false);
    expect(inh.getStatus().active).toBe(true);

    // Re-enable threshold and then verify stop() leaks zero timers
    battery = { onBattery: true, percent: 50 };
    inh.setLowBatterySleepPct(15);
    await Bun.sleep(25);
    inh.stop();
    const pollsAtStop = polls;
    await Bun.sleep(40);
    expect(polls).toBe(pollsAtStop);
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
    expect(inh.getStatus()).toEqual({ mode: "always", active: true, backend: "systemd-inhibit", pausedForLowBattery: false });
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
    missing.stop();
  });

  test.skipIf(!(process.platform === "darwin" && existsSync("/usr/bin/caffeinate")))(
    "live macOS caffeinate starts and stops cleanly",
    () => {
      const inh = new SleepInhibitor({ mode: "always", lowBatterySleepPct: 0 });
      try {
        expect(inh.getStatus()).toEqual({
          mode: "always",
          active: true,
          backend: "caffeinate",
          pausedForLowBattery: false,
        });
      } finally {
        inh.stop();
      }
      expect(inh.getStatus().active).toBe(false);
    },
  );
});
