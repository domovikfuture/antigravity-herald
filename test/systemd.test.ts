import { afterAll, describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  createRedactingSystemctlRunner,
  defaultSystemctlRunner,
  installSystemdService,
  readSystemdServiceState,
  renderSystemdUnit,
  systemctlServiceAction,
  systemdUnitName,
  systemdUnitPath,
  uninstallSystemdService,
  writeSystemdUnit,
  type SystemctlResult,
  type SystemctlRunner,
} from "../src/service/systemd";

const tempDirs: string[] = [];

function makeTempDir(kind: string): string {
  const dir = mkdtempSync(join(tmpdir(), `herald-systemd-${kind}-`));
  tempDirs.push(dir);
  return dir;
}

afterAll(() => {
  for (const dir of tempDirs) {
    rmSync(dir, { recursive: true, force: true });
  }
});

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

/** Golden unit text for a source install (spec section 4.4, pinned byte for byte). */
const GOLDEN_UNIT = [
  "[Unit]",
  "Description=herald daemon (profile: work)",
  "After=network-online.target",
  "Wants=network-online.target",
  "",
  "[Service]",
  "ExecStart=/opt/homebrew/bin/bun run /opt/homebrew/lib/herald/src/cli.ts daemon --home /home/someone/.herald",
  "Environment=PATH=/opt/homebrew/bin:/home/someone/.nvm/versions/node/v24.22.2/bin:/usr/local/bin:/usr/bin:/bin",
  "Restart=on-failure",
  "RestartSec=5",
  "",
  "[Install]",
  "WantedBy=default.target",
  "",
].join("\n");

function unitOptions(overrides: Partial<Parameters<typeof renderSystemdUnit>[0]> = {}) {
  return {
    osHomeDir: "/home/someone",
    hubHomeDir: "/home/someone/.herald",
    profile: "work",
    bunPath: "/opt/homebrew/bin/bun",
    cliScriptPath: "/opt/homebrew/lib/herald/src/cli.ts",
    nodeBinDir: "/home/someone/.nvm/versions/node/v24.22.2/bin",
    ...overrides,
  };
}

/** Ordered-results runner: results are consumed positionally, then a zero result. */
function recordingRunner(results: SystemctlResult[] = []): {
  calls: string[][];
  runner: SystemctlRunner;
} {
  const calls: string[][] = [];
  let index = 0;
  const runner: SystemctlRunner = async (args) => {
    calls.push(args);
    const next = results[index];
    index += 1;
    return next ?? { code: 0, stdout: "", stderr: "" };
  };
  return { calls, runner };
}

/** Scripted runner keyed by the joined args; realistic systemctl defaults. */
function fakeSystemctl(script: Record<string, SystemctlResult> = {}): {
  calls: string[][];
  runner: SystemctlRunner;
} {
  const calls: string[][] = [];
  const runner: SystemctlRunner = async (args) => {
    calls.push(args);
    const key = args.join(" ");
    const hit = script[key];
    if (hit !== undefined) return hit;
    // Realistic defaults: enabled + active + pid 4321.
    if (args[0] === "is-enabled") return { code: 0, stdout: "enabled\n", stderr: "" };
    if (args[0] === "is-active") return { code: 0, stdout: "active\n", stderr: "" };
    if (args[0] === "show") return { code: 0, stdout: "4321\n", stderr: "" };
    return { code: 0, stdout: "", stderr: "" };
  };
  return { calls, runner };
}

function pathLine(unit: string): string {
  const line = unit.split("\n").find((candidate) => candidate.startsWith("Environment=PATH="));
  if (line === undefined) throw new Error("unit has no Environment=PATH= line");
  return line;
}

function execStartLine(unit: string): string {
  const line = unit.split("\n").find((candidate) => candidate.startsWith("ExecStart="));
  if (line === undefined) throw new Error("unit has no ExecStart= line");
  return line;
}

// ---------------------------------------------------------------------------
// systemdUnitName
// ---------------------------------------------------------------------------

describe("systemdUnitName", () => {
  test("sanitizes the profile into herald-<sanitized>.service", () => {
    expect(systemdUnitName("work")).toBe("herald-work.service");
    expect(systemdUnitName("My Profile!")).toBe("herald-My-Profile-.service");
    // Only [A-Za-z0-9.-] is kept; everything else (incl. _) becomes "-".
    expect(systemdUnitName("a_b/c.d")).toBe("herald-a-b-c.d.service");
    expect(systemdUnitName("ünïcode")).toBe("herald--n-code.service");
  });

  test("throws on an empty sanitized result", () => {
    expect(() => systemdUnitName("")).toThrow();
  });
});

// ---------------------------------------------------------------------------
// systemdUnitPath
// ---------------------------------------------------------------------------

describe("systemdUnitPath", () => {
  test("defaults to <osHome>/.config/systemd/user when no XDG_CONFIG_HOME is set", () => {
    expect(systemdUnitPath("/home/someone", "work", {})).toBe(
      "/home/someone/.config/systemd/user/herald-work.service",
    );
  });

  test("honours an absolute XDG_CONFIG_HOME", () => {
    expect(systemdUnitPath("/home/someone", "work", { XDG_CONFIG_HOME: "/home/someone/.xdg-config" })).toBe(
      "/home/someone/.xdg-config/systemd/user/herald-work.service",
    );
  });

  test("falls back to <osHome>/.config on an empty or relative XDG_CONFIG_HOME", () => {
    expect(systemdUnitPath("/home/someone", "work", { XDG_CONFIG_HOME: "" })).toBe(
      "/home/someone/.config/systemd/user/herald-work.service",
    );
    expect(systemdUnitPath("/home/someone", "work", { XDG_CONFIG_HOME: "rel/conf" })).toBe(
      "/home/someone/.config/systemd/user/herald-work.service",
    );
  });
});

// ---------------------------------------------------------------------------
// renderSystemdUnit
// ---------------------------------------------------------------------------

describe("renderSystemdUnit", () => {
  test("renders the exact golden unit text for a source install", () => {
    expect(renderSystemdUnit(unitOptions())).toBe(GOLDEN_UNIT);
  });

  test("PATH: program dir, nodeBinDir, sane defaults, extra paths; duplicates dropped", () => {
    expect(pathLine(renderSystemdUnit(unitOptions()))).toBe(
      "Environment=PATH=/opt/homebrew/bin:/home/someone/.nvm/versions/node/v24.22.2/bin:/usr/local/bin:/usr/bin:/bin",
    );
    expect(pathLine(renderSystemdUnit(unitOptions({ extraEnvPaths: ["/usr/local/opt/foo/bin"] })))).toBe(
      "Environment=PATH=/opt/homebrew/bin:/home/someone/.nvm/versions/node/v24.22.2/bin:/usr/local/bin:/usr/bin:/bin:/usr/local/opt/foo/bin",
    );
    // An extra path that duplicates an earlier segment is dropped (first wins).
    expect(pathLine(renderSystemdUnit(unitOptions({ extraEnvPaths: ["/usr/local/bin"] })))).toBe(
      "Environment=PATH=/opt/homebrew/bin:/home/someone/.nvm/versions/node/v24.22.2/bin:/usr/local/bin:/usr/bin:/bin",
    );
  });

  test("PATH omits the node bin dir when nodeBinDir is null", () => {
    expect(pathLine(renderSystemdUnit(unitOptions({ nodeBinDir: null })))).toBe(
      "Environment=PATH=/opt/homebrew/bin:/usr/local/bin:/usr/bin:/bin",
    );
  });

  test("standalone command: the binary leads PATH and the default duplicate is dropped", () => {
    const unit = renderSystemdUnit(
      unitOptions({
        command: { program: "/usr/local/bin/herald", args: ["daemon", "--home", "/home/someone/.herald"] },
      }),
    );
    expect(execStartLine(unit)).toBe("ExecStart=/usr/local/bin/herald daemon --home /home/someone/.herald");
    expect(pathLine(unit)).toBe(
      "Environment=PATH=/usr/local/bin:/home/someone/.nvm/versions/node/v24.22.2/bin:/usr/bin:/bin",
    );
  });

  test("throws when neither command nor bunPath + cliScriptPath is given", () => {
    expect(() =>
      renderSystemdUnit({
        osHomeDir: "/home/someone",
        hubHomeDir: "/home/someone/.herald",
        profile: "work",
        nodeBinDir: null,
      }),
    ).toThrow();
  });

  test("quotes a hub home containing whitespace, plain tokens stay unquoted", () => {
    const unit = renderSystemdUnit(unitOptions({ hubHomeDir: "/home/someone/a herald home" }));
    expect(execStartLine(unit)).toBe(
      'ExecStart=/opt/homebrew/bin/bun run /opt/homebrew/lib/herald/src/cli.ts daemon --home "/home/someone/a herald home"',
    );
  });

  test("doubles systemd specifiers ($ and %) inside ExecStart tokens", () => {
    expect(execStartLine(renderSystemdUnit(unitOptions({ hubHomeDir: "/home/someone/a$b" })))).toContain("/home/someone/a$$b");
    expect(execStartLine(renderSystemdUnit(unitOptions({ hubHomeDir: "/home/someone/100%" })))).toContain("/home/someone/100%%");
  });

  test("quotes tokens with systemd special characters and empty tokens", () => {
    const unit = renderSystemdUnit(
      unitOptions({ command: { program: "/bin/run", args: ["a;b", "c&d", ""] } }),
    );
    expect(execStartLine(unit)).toBe('ExecStart=/bin/run "a;b" "c&d" ""');
  });

  test("escapes backslash, double quote and backtick inside quoted tokens", () => {
    const unit = renderSystemdUnit(
      unitOptions({ command: { program: "/bin/run", args: ['a"b', "a\\b", "a`b"] } }),
    );
    expect(execStartLine(unit)).toBe('ExecStart=/bin/run "a\\"b" "a\\\\b" "a\\`b"');
  });

  test("profile appears raw in the description; backslashes doubled, newlines become spaces", () => {
    expect(renderSystemdUnit(unitOptions({ profile: "My Profile!" }))).toContain(
      "Description=herald daemon (profile: My Profile!)",
    );
    expect(renderSystemdUnit(unitOptions({ profile: "a\\b" }))).toContain("profile: a\\\\b");
    expect(renderSystemdUnit(unitOptions({ profile: "a\nb" }))).toContain("profile: a b");
  });

  test("contains zero tokens or secrets (never reads daemon credentials)", () => {
    const unit = renderSystemdUnit(unitOptions()).toLowerCase();
    expect(unit).not.toContain("token");
    expect(unit).not.toContain("secret");
  });
});

// ---------------------------------------------------------------------------
// writeSystemdUnit
// ---------------------------------------------------------------------------

describe("writeSystemdUnit", () => {
  test("writes the rendered unit 0600 into a 0700 systemd/user dir and returns unit + path", () => {
    const osHome = makeTempDir("write");
    const opts = unitOptions({ osHomeDir: osHome, env: {} });
    const { unit, unitPath } = writeSystemdUnit(opts);
    expect(unit).toBe("herald-work.service");
    expect(unitPath).toBe(join(osHome, ".config", "systemd", "user", "herald-work.service"));
    expect(readFileSync(unitPath, "utf8")).toBe(GOLDEN_UNIT);
    expect(statSync(unitPath).mode & 0o777).toBe(0o600);
    expect(statSync(join(osHome, ".config", "systemd", "user")).mode & 0o777).toBe(0o700);
  });
});

// ---------------------------------------------------------------------------
// installSystemdService
// ---------------------------------------------------------------------------

describe("installSystemdService", () => {
  test("fresh install: probe, daemon-reload, enable --now (no --user); writes the golden unit 0600", async () => {
    const osHome = makeTempDir("install");
    const { calls, runner } = recordingRunner([{ code: 3, stdout: "inactive\n", stderr: "" }]);
    const result = await installSystemdService({
      ...unitOptions({ osHomeDir: osHome, env: {} }),
      runSystemctl: runner,
    });

    // The injected runner receives args WITHOUT --user (the default runner adds it).
    expect(calls).toEqual([
      ["is-active", "herald-work.service"],
      ["daemon-reload"],
      ["enable", "--now", "herald-work.service"],
    ]);
    const unitPath = join(osHome, ".config", "systemd", "user", "herald-work.service");
    expect(result.unit).toBe("herald-work.service");
    expect(result.unitPath).toBe(unitPath);
    expect(result.isActive.code).toBe(3);
    expect(result.daemonReload.code).toBe(0);
    expect(result.enable.code).toBe(0);
    expect(result.restart).toBeNull();
    expect(readFileSync(unitPath, "utf8")).toBe(GOLDEN_UNIT);
    expect(statSync(unitPath).mode & 0o777).toBe(0o600);
    expect(statSync(join(osHome, ".config", "systemd", "user")).mode & 0o777).toBe(0o700);
  });

  test("an already-running service is restarted after enable --now", async () => {
    const osHome = makeTempDir("install-restart");
    const { calls, runner } = recordingRunner([{ code: 0, stdout: "active\n", stderr: "" }]);
    const result = await installSystemdService({
      ...unitOptions({ osHomeDir: osHome, env: {} }),
      runSystemctl: runner,
    });
    expect(calls).toEqual([
      ["is-active", "herald-work.service"],
      ["daemon-reload"],
      ["enable", "--now", "herald-work.service"],
      ["restart", "herald-work.service"],
    ]);
    expect(result.restart?.code).toBe(0);
  });

  test("throws with the redacted-safe stderr when daemon-reload fails", async () => {
    const osHome = makeTempDir("install-reload-fail");
    const { calls, runner } = recordingRunner([
      { code: 3, stdout: "inactive\n", stderr: "" },
      { code: 1, stdout: "", stderr: "boom" },
    ]);
    let thrown: unknown = null;
    try {
      await installSystemdService({
        ...unitOptions({ osHomeDir: osHome, env: {} }),
        runSystemctl: runner,
      });
    } catch (err) {
      thrown = err;
    }
    expect(thrown).toBeInstanceOf(Error);
    expect((thrown as Error).message).toContain("daemon-reload failed");
    expect((thrown as Error).message).toContain("boom");
    expect(calls).toEqual([["is-active", "herald-work.service"], ["daemon-reload"]]);
  });

  test("throws when enable --now fails", async () => {
    const osHome = makeTempDir("install-enable-fail");
    const { calls, runner } = recordingRunner([
      { code: 3, stdout: "inactive\n", stderr: "" },
      { code: 0, stdout: "", stderr: "" },
      { code: 5, stdout: "", stderr: "No such file or directory" },
    ]);
    let thrown: unknown = null;
    try {
      await installSystemdService({
        ...unitOptions({ osHomeDir: osHome, env: {} }),
        runSystemctl: runner,
      });
    } catch (err) {
      thrown = err;
    }
    expect(thrown).toBeInstanceOf(Error);
    expect((thrown as Error).message).toContain("enable failed for herald-work.service");
    expect((thrown as Error).message).toContain("No such file");
    expect(calls).toEqual([
      ["is-active", "herald-work.service"],
      ["daemon-reload"],
      ["enable", "--now", "herald-work.service"],
    ]);
  });

  test("env.XDG_CONFIG_HOME moves the unit file under <xdg>/systemd/user", async () => {
    const osHome = makeTempDir("install-xdg");
    const xdg = join(osHome, "xdg-config");
    const { runner } = recordingRunner([{ code: 3, stdout: "inactive\n", stderr: "" }]);
    const result = await installSystemdService({
      ...unitOptions({ osHomeDir: osHome, env: { XDG_CONFIG_HOME: xdg } }),
      runSystemctl: runner,
    });
    expect(result.unitPath).toBe(join(xdg, "systemd", "user", "herald-work.service"));
    expect(existsSync(join(xdg, "systemd", "user", "herald-work.service"))).toBe(true);
  });
});

// ---------------------------------------------------------------------------
// uninstallSystemdService
// ---------------------------------------------------------------------------

describe("uninstallSystemdService", () => {
  test("disables --now, removes the unit file and reloads the daemon", async () => {
    const osHome = makeTempDir("uninstall");
    const unitPath = join(osHome, ".config", "systemd", "user", "herald-work.service");
    mkdirSync(join(osHome, ".config", "systemd", "user"), { recursive: true });
    writeFileSync(unitPath, GOLDEN_UNIT, { mode: 0o600 });

    const { calls, runner } = fakeSystemctl();
    const result = await uninstallSystemdService({
      osHomeDir: osHome,
      profile: "work",
      env: {},
      runSystemctl: runner,
    });

    expect(calls).toEqual([["disable", "--now", "herald-work.service"], ["daemon-reload"]]);
    expect(result.unit).toBe("herald-work.service");
    expect(result.unitPath).toBe(unitPath);
    expect(result.removed).toBe(true);
    expect(existsSync(unitPath)).toBe(false);
    expect(result.daemonReload.code).toBe(0);
  });

  test("tolerates a missing unit file (both calls still made, removed=false)", async () => {
    const osHome = makeTempDir("uninstall-missing");
    const { calls, runner } = fakeSystemctl();
    const result = await uninstallSystemdService({
      osHomeDir: osHome,
      profile: "work",
      env: {},
      runSystemctl: runner,
    });
    expect(calls).toEqual([["disable", "--now", "herald-work.service"], ["daemon-reload"]]);
    expect(result.removed).toBe(false);
  });

  test("tolerates a disable failure (no throw, daemon-reload still runs)", async () => {
    const osHome = makeTempDir("uninstall-fail");
    const { calls, runner } = fakeSystemctl({
      "disable --now herald-work.service": { code: 5, stdout: "", stderr: "No such file" },
    });
    const result = await uninstallSystemdService({
      osHomeDir: osHome,
      profile: "work",
      env: {},
      runSystemctl: runner,
    });
    expect(calls).toEqual([["disable", "--now", "herald-work.service"], ["daemon-reload"]]);
    expect(result.disable.code).toBe(5);
    expect(result.daemonReload.code).toBe(0);
  });
});

// ---------------------------------------------------------------------------
// systemctlServiceAction
// ---------------------------------------------------------------------------

describe("systemctlServiceAction", () => {
  for (const action of ["start", "stop", "restart"] as const) {
    test(`${action}: one [action, unit] call; loaded follows the exit code (stop inverts)`, async () => {
      const { calls, runner } = recordingRunner([{ code: 0, stdout: "ok\n", stderr: "" }]);
      const result = await systemctlServiceAction(action, { profile: "work", runSystemctl: runner });
      expect(calls).toEqual([[action, "herald-work.service"]]);
      expect(result.method).toBe(action);
      expect(result.code).toBe(0);
      expect(result.stdout).toBe("ok\n");
      expect(result.loaded).toBe(action !== "stop");
    });
  }

  test("a failed start reports loaded=false", async () => {
    const { runner } = recordingRunner([{ code: 5, stdout: "", stderr: "boom" }]);
    const result = await systemctlServiceAction("start", { profile: "work", runSystemctl: runner });
    expect(result.method).toBe("start");
    expect(result.code).toBe(5);
    expect(result.stderr).toBe("boom");
    expect(result.loaded).toBe(false);
  });

  test("a failed stop reports loaded=true (the service is still loaded)", async () => {
    const { runner } = recordingRunner([{ code: 5, stdout: "", stderr: "boom" }]);
    const result = await systemctlServiceAction("stop", { profile: "work", runSystemctl: runner });
    expect(result.method).toBe("stop");
    expect(result.code).toBe(5);
    expect(result.loaded).toBe(true);
  });
});

// ---------------------------------------------------------------------------
// readSystemdServiceState
// ---------------------------------------------------------------------------

describe("readSystemdServiceState", () => {
  const unit = "herald-work.service";

  test("running: is-enabled, is-active and show -p MainPID --value, pid parsed", async () => {
    const { calls, runner } = fakeSystemctl();
    const state = await readSystemdServiceState({ profile: "work", runSystemctl: runner });
    expect(calls).toEqual([
      ["is-enabled", unit],
      ["is-active", unit],
      ["show", "-p", "MainPID", "--value", unit],
    ]);
    expect(state.unit).toBe(unit);
    expect(state.state).toBe("running");
    expect(state.installed).toBeNull();
    expect(state.unitPath).toBeNull();
    expect(state.loaded).toBe(true);
    expect(state.running).toBe(true);
    expect(state.pid).toBe(4321);
    expect(state.enabled).toBe(true);
    expect(state.activeState).toBe("active");
    expect(state.isEnabled.code).toBe(0);
    expect(state.isEnabled.stdout).toBe("enabled\n");
    expect(state.isActive.code).toBe(0);
    expect(state.isActive.stdout).toBe("active\n");
  });

  test("stopped: enabled=false, inactive; only two calls (no show); installed from the unit file", async () => {
    const osHome = makeTempDir("state-stopped");
    const unitPath = join(osHome, ".config", "systemd", "user", "herald-work.service");
    mkdirSync(join(osHome, ".config", "systemd", "user"), { recursive: true });
    writeFileSync(unitPath, GOLDEN_UNIT, { mode: 0o600 });

    const { calls, runner } = recordingRunner([
      { code: 1, stdout: "disabled\n", stderr: "" },
      { code: 3, stdout: "inactive\n", stderr: "" },
    ]);
    const state = await readSystemdServiceState({
      profile: "work",
      osHomeDir: osHome,
      env: {},
      runSystemctl: runner,
    });

    expect(calls).toEqual([["is-enabled", unit], ["is-active", unit]]);
    expect(state.state).toBe("stopped");
    expect(state.loaded).toBe(false);
    expect(state.running).toBe(false);
    expect(state.pid).toBeNull();
    expect(state.enabled).toBe(false);
    expect(state.activeState).toBe("inactive");
    expect(state.installed).toBe(true);
    expect(state.unitPath).toBe(unitPath);
    expect(state.isEnabled.code).toBe(1);
    expect(state.isActive.code).toBe(3);
  });

  test("not-installed: no unit file on disk flips the state", async () => {
    const osHome = makeTempDir("state-missing");
    const { calls, runner } = recordingRunner([
      { code: 1, stdout: "disabled\n", stderr: "" },
      { code: 3, stdout: "inactive\n", stderr: "" },
    ]);
    const state = await readSystemdServiceState({
      profile: "work",
      osHomeDir: osHome,
      env: {},
      runSystemctl: runner,
    });
    expect(calls).toEqual([["is-enabled", unit], ["is-active", unit]]);
    expect(state.state).toBe("not-installed");
    expect(state.installed).toBe(false);
    expect(state.unitPath).toBe(join(osHome, ".config", "systemd", "user", "herald-work.service"));
    expect(state.loaded).toBe(false);
  });

  test("loaded-not-running: an is-active 'failed' unit is loaded but not running (no show call)", async () => {
    const { calls, runner } = recordingRunner([
      { code: 0, stdout: "enabled\n", stderr: "" },
      { code: 3, stdout: "failed\n", stderr: "" },
    ]);
    const state = await readSystemdServiceState({ profile: "work", runSystemctl: runner });
    expect(calls).toEqual([["is-enabled", unit], ["is-active", unit]]);
    expect(state.state).toBe("loaded-not-running");
    expect(state.loaded).toBe(true);
    expect(state.running).toBe(false);
    expect(state.pid).toBeNull();
    expect(state.enabled).toBe(true);
    expect(state.activeState).toBe("failed");
  });

  test("is-active 'unknown' is treated like inactive", async () => {
    const osHome = makeTempDir("state-unknown");
    mkdirSync(join(osHome, ".config", "systemd", "user"), { recursive: true });
    writeFileSync(join(osHome, ".config", "systemd", "user", unit), GOLDEN_UNIT, { mode: 0o600 });

    const { calls, runner } = recordingRunner([
      { code: 0, stdout: "enabled\n", stderr: "" },
      { code: 3, stdout: "unknown\n", stderr: "" },
    ]);
    const state = await readSystemdServiceState({
      profile: "work",
      osHomeDir: osHome,
      env: {},
      runSystemctl: runner,
    });
    expect(calls).toEqual([["is-enabled", unit], ["is-active", unit]]);
    expect(state.loaded).toBe(false);
    expect(state.running).toBe(false);
    expect(state.state).toBe("stopped");
    expect(state.installed).toBe(true);
  });

  test("MainPID 0 means no pid while the unit still counts as running", async () => {
    const { calls, runner } = recordingRunner([
      { code: 0, stdout: "enabled\n", stderr: "" },
      { code: 0, stdout: "active\n", stderr: "" },
      { code: 0, stdout: "0\n", stderr: "" },
    ]);
    const state = await readSystemdServiceState({ profile: "work", runSystemctl: runner });
    expect(calls).toEqual([
      ["is-enabled", unit],
      ["is-active", unit],
      ["show", "-p", "MainPID", "--value", unit],
    ]);
    expect(state.running).toBe(true);
    expect(state.pid).toBeNull();
    expect(state.state).toBe("running");
  });
});

// ---------------------------------------------------------------------------
// Secret redaction of systemctl output
// ---------------------------------------------------------------------------

describe("createRedactingSystemctlRunner", () => {
  const SECRET = "123456:TELEGRAM-TOKEN-abcdef";

  test("redacts secrets from stdout and stderr and preserves the exit code", async () => {
    const inner: SystemctlRunner = async () => ({
      code: 5,
      stdout: `pid ${SECRET}\n`,
      stderr: `Failed with ${SECRET}\n`,
    });
    const result = await createRedactingSystemctlRunner([SECRET], inner)(["is-active", "x"]);
    expect(result.code).toBe(5);
    expect(result.stdout).not.toContain(SECRET);
    expect(result.stdout).toContain("[REDACTED]");
    expect(result.stderr).not.toContain(SECRET);
    expect(result.stderr).toContain("[REDACTED]");
  });

  test("install failure text is built from the redacted stderr", async () => {
    const osHome = makeTempDir("redact-install");
    const inner: SystemctlRunner = async (args) => {
      if (args[0] === "is-active") return { code: 3, stdout: "inactive\n", stderr: "" };
      if (args[0] === "enable") return { code: 5, stdout: "", stderr: `No such file ${SECRET}` };
      return { code: 0, stdout: "", stderr: "" };
    };
    let caught: unknown;
    try {
      await installSystemdService({
        ...unitOptions({ osHomeDir: osHome, env: {} }),
        runSystemctl: createRedactingSystemctlRunner([SECRET], inner),
      });
    } catch (err) {
      caught = err;
    }
    expect(caught).toBeInstanceOf(Error);
    expect((caught as Error).message).toContain("enable failed for herald-work.service");
    expect((caught as Error).message).not.toContain(SECRET);
    expect((caught as Error).message).toContain("[REDACTED]");
  });

  test("every action call goes through the injected runner (redaction is not bypassed)", async () => {
    const innerCalls: string[][] = [];
    const inner: SystemctlRunner = async (args) => {
      innerCalls.push(args);
      return { code: 0, stdout: "", stderr: `stopped with ${SECRET}` };
    };
    const result = await systemctlServiceAction("stop", {
      profile: "work",
      runSystemctl: createRedactingSystemctlRunner([SECRET], inner),
    });
    expect(innerCalls).toEqual([["stop", "herald-work.service"]]);
    expect(result.stderr).not.toContain(SECRET);
    expect(result.stderr).toContain("[REDACTED]");
  });
});

// ---------------------------------------------------------------------------
// defaultSystemctlRunner type shape (never invoked: tests must stay offline)
// ---------------------------------------------------------------------------

describe("defaultSystemctlRunner", () => {
  test("is a SystemctlRunner (structural typing) and is never called by tests", () => {
    const runner: SystemctlRunner = defaultSystemctlRunner;
    expect(typeof runner).toBe("function");
  });

  test("spawns `systemctl --user <args>` from PATH and returns its exit code, stdout and stderr (fake systemctl on PATH)", async () => {
    const binDir = makeTempDir("fake-bin");
    const log = join(binDir, "calls.log");
    // A fake systemctl: records its argv, echoes the first two args, exits 7.
    writeFileSync(
      join(binDir, "systemctl"),
      ['#!/bin/sh', `echo "$@" >> "${log}"`, 'echo "stdout:$1"', 'echo "stderr:$2" 1>&2', "exit 7", ""].join("\n"),
      { mode: 0o755 },
    );
    const savedPath = process.env.PATH;
    process.env.PATH = `${binDir}:${savedPath ?? ""}`;
    try {
      const result = await defaultSystemctlRunner(["is-active", "herald-work.service"]);
      expect(result).toEqual({ code: 7, stdout: "stdout:--user\n", stderr: "stderr:is-active\n" });
      expect(readFileSync(log, "utf8")).toBe("--user is-active herald-work.service\n");
    } finally {
      process.env.PATH = savedPath;
    }
  });
});
