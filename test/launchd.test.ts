import { afterAll, describe, expect, test } from "bun:test";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  createRedactingLaunchctlRunner,
  DEFAULT_BOOTSTRAP_RETRY_DELAYS_MS,
  defaultLaunchctlRunner,
  installLaunchdService,
  isLaunchdPlistUnchanged,
  isTransientBootstrapError,
  launchAgentPath,
  launchctlServiceAction,
  launchdLabel,
  launchTransientLaunchdReloader,
  readLaunchdServiceState,
  renderLaunchdPlist,
  renderTransientLaunchdReloaderPlist,
  uninstallLaunchdService,
  type LaunchctlResult,
  type LaunchctlRunner,
} from "../src/service/launchd";

const tempDirs: string[] = [];

function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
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

function plistOptions(overrides: Partial<Parameters<typeof renderLaunchdPlist>[0]> = {}) {
  return {
    osHomeDir: "/Users/someone",
    hubHomeDir: "/Users/someone/.herald",
    profile: "work",
    bunPath: "/opt/homebrew/bin/bun",
    cliScriptPath: "/opt/homebrew/lib/herald/src/cli.ts",
    nodeBinDir: "/Users/someone/.nvm/versions/node/v24.22.2/bin",
    ...overrides,
  };
}

function recordingRunner(results: Array<{ code: number; stdout: string; stderr: string }> = []): {
  calls: string[][];
  runner: LaunchctlRunner;
} {
  const calls: string[][] = [];
  let index = 0;
  const runner: LaunchctlRunner = async (args) => {
    calls.push(args);
    const next = results[index];
    index += 1;
    return next ?? { code: 0, stdout: "", stderr: "" };
  };
  return { calls, runner };
}

// ---------------------------------------------------------------------------
// renderLaunchdPlist
// ---------------------------------------------------------------------------

describe("renderLaunchdPlist", () => {
  test("contains Label, KeepAlive, RunAtLoad, ProcessType, ThrottleInterval", () => {
    const plist = renderLaunchdPlist(plistOptions());
    expect(plist).toContain("<key>Label</key>");
    expect(plist).toContain("<string>com.herald.work</string>");
    expect(plist).toContain("<key>KeepAlive</key>");
    expect(plist).toContain("<true/>");
    expect(plist).toContain("<key>RunAtLoad</key>");
    expect(plist).toContain("<key>ProcessType</key>");
    expect(plist).toContain("<string>Background</string>");
    expect(plist).toContain("<key>ThrottleInterval</key>");
    expect(plist).toContain("<integer>5</integer>");
  });

  test("ProgramArguments runs `bun run cli.ts daemon --home <hubHome>`", () => {
    const plist = renderLaunchdPlist(plistOptions());
    expect(plist).toContain("<string>/opt/homebrew/bin/bun</string>");
    expect(plist).toContain("<string>run</string>");
    expect(plist).toContain("<string>/opt/homebrew/lib/herald/src/cli.ts</string>");
    expect(plist).toContain("<string>daemon</string>");
    expect(plist).toContain("<string>--home</string>");
    expect(plist).toContain("<string>/Users/someone/.herald</string>");
    expect(plist).toContain("<key>WorkingDirectory</key>");
  });

  test("PATH starts with the given nodeBinDir then sane defaults, HERALD_HOME is set", () => {
    const plist = renderLaunchdPlist(plistOptions({ extraEnvPaths: ["/usr/local/opt/foo/bin"] }));
    const pathLine = plist
      .split("\n")
      .find((_line, index, lines) => lines[index - 1]?.trim() === "<key>PATH</key>");
    expect(pathLine).toBeDefined();
    const value = pathLine!.replace(/^\s*<string>/, "").replace(/<\/string>\s*$/, "");
    expect(value.startsWith("/Users/someone/.nvm/versions/node/v24.22.2/bin:")).toBe(true);
    expect(value).toContain("/opt/homebrew/bin:/usr/local/bin:/usr/bin:/bin:/usr/sbin:/sbin");
    expect(value.endsWith(":/usr/local/opt/foo/bin")).toBe(true);
    expect(plist).toContain("<key>HERALD_HOME</key>");
  });

  test("PATH deduplicates entries while preserving first-occurrence order", () => {
    const plist = renderLaunchdPlist(
      plistOptions({ extraEnvPaths: ["/opt/homebrew/bin", "/custom/bin", "/custom/bin", ""] }),
    );
    const pathLine = plist
      .split("\n")
      .find((_line, index, lines) => lines[index - 1]?.trim() === "<key>PATH</key>");
    expect(pathLine).toBeDefined();
    const value = pathLine!.replace(/^\s*<string>/, "").replace(/<\/string>\s*$/, "");
    expect(value).toBe(
      "/Users/someone/.nvm/versions/node/v24.22.2/bin:/opt/homebrew/bin:/usr/local/bin:/usr/bin:/bin:/usr/sbin:/sbin:/custom/bin",
    );
  });

  test("omits the node bin dir when null", () => {
    const plist = renderLaunchdPlist(plistOptions({ nodeBinDir: null }));
    expect(plist.startsWith("/opt/homebrew/bin")).toBe(false);
    expect(plist).toContain("/opt/homebrew/bin:/usr/local/bin:/usr/bin:/bin:/usr/sbin:/sbin");
  });

  test("stdout/stderr logs live under the hub home logs dir", () => {
    const plist = renderLaunchdPlist(plistOptions());
    expect(plist).toContain("<string>/Users/someone/.herald/logs/daemon.log</string>");
    expect(plist).toContain("<string>/Users/someone/.herald/logs/daemon.err.log</string>");
  });

  test("XML-escapes every interpolated value", () => {
    const tricky = `a&b<c>"d'${"&"}`;
    const plist = renderLaunchdPlist(
      plistOptions({ hubHomeDir: `/tmp/${tricky}`, profile: "w&e<r>" }),
    );
    expect(plist).toContain("com.herald.w-e-r-");
    expect(plist).toContain(`&quot;d&apos;`);
    expect(plist).not.toContain(`<string>/tmp/a&b<c>`);
    expect(plist).toContain("<string>/tmp/a&amp;b&lt;c&gt;&quot;d&apos;&amp;</string>");
  });

  test("contains zero tokens or secrets (never reads daemon.token)", () => {
    const plist = renderLaunchdPlist(plistOptions());
    expect(plist.toLowerCase()).not.toContain("token");
    expect(plist.toLowerCase()).not.toContain("secret");
  });
});

// ---------------------------------------------------------------------------
// launchdLabel / launchAgentPath
// ---------------------------------------------------------------------------

describe("launchdLabel", () => {
  test("sanitizes the profile into com.herald.<sanitized>", () => {
    expect(launchdLabel("work")).toBe("com.herald.work");
    expect(launchdLabel("My Profile!")).toBe("com.herald.My-Profile-");
    // Only [A-Za-z0-9.-] is kept; everything else (incl. _) becomes "-".
    expect(launchdLabel("a_b/c.d")).toBe("com.herald.a-b-c.d");
    expect(launchdLabel("w&e<r>")).toBe("com.herald.w-e-r-");
    expect(launchdLabel("ünïcode")).toBe("com.herald.-n-code");
  });

  test("throws on an empty sanitized result", () => {
    expect(() => launchdLabel("")).toThrow();
  });
});

describe("launchAgentPath", () => {
  test("places the plist under <osHome>/Library/LaunchAgents", () => {
    expect(launchAgentPath("/Users/someone", "work")).toBe(
      "/Users/someone/Library/LaunchAgents/com.herald.work.plist",
    );
  });
});

// ---------------------------------------------------------------------------
// install / uninstall
// ---------------------------------------------------------------------------

describe("installLaunchdService", () => {
  test("writes the plist with 0600 into a temp LaunchAgents dir and bootstraps gui/<uid>/<label>", async () => {
    const osHome = makeTempDir("herald-launchd-install-");
    const { calls, runner } = recordingRunner();
    const result = await installLaunchdService({
      ...plistOptions({ osHomeDir: osHome, hubHomeDir: join(osHome, ".herald") }),
      runLaunchctl: runner,
    });

    const plistPath = join(osHome, "Library", "LaunchAgents", "com.herald.work.plist");
    expect(result.plistPath).toBe(plistPath);
    expect(existsSync(plistPath)).toBe(true);
    expect(statSync(plistPath).mode & 0o777).toBe(0o600);
    expect(result.bootstrap.code).toBe(0);
    const uid = process.getuid?.() ?? -1;
    expect(calls).toEqual([["bootstrap", `gui/${uid}`, plistPath]]);
    // The LaunchAgents dir itself is private.
    expect(statSync(join(osHome, "Library", "LaunchAgents")).mode & 0o777).toBe(0o700);
  });

  test("bootouts the old service first when a plist already exists and polls print until unloaded", async () => {
    const osHome = makeTempDir("herald-launchd-reinstall-");
    const agentsDir = join(osHome, "Library", "LaunchAgents");
    mkdirSync(agentsDir, { recursive: true });
    const plistPath = join(agentsDir, "com.herald.work.plist");
    writeFileSync(plistPath, "<plist><old/></plist>", { mode: 0o600 });

    const sleeps: number[] = [];
    const { calls, runner } = recordingRunner([
      { code: 0, stdout: "", stderr: "" }, // bootout
      { code: 0, stdout: "state = running", stderr: "" }, // print poll 1 (still loaded)
      { code: 0, stdout: "state = running", stderr: "" }, // print poll 2 (still loaded)
      { code: 113, stdout: "", stderr: "Could not find service" }, // print poll 3 (unloaded)
      { code: 0, stdout: "", stderr: "" }, // bootstrap
    ]);
    await installLaunchdService({
      ...plistOptions({ osHomeDir: osHome }),
      runLaunchctl: runner,
      sleep: async (ms) => {
        sleeps.push(ms);
      },
    });

    const uid = process.getuid?.() ?? -1;
    expect(calls).toEqual([
      ["bootout", `gui/${uid}/com.herald.work`],
      ["print", `gui/${uid}/com.herald.work`],
      ["print", `gui/${uid}/com.herald.work`],
      ["print", `gui/${uid}/com.herald.work`],
      ["bootstrap", `gui/${uid}`, plistPath],
    ]);
    expect(sleeps).toEqual([100, 100]);
  });

  test("caps bootout print polling at 20 attempts when launchd keeps reporting loaded", async () => {
    const osHome = makeTempDir("herald-launchd-poll-cap-");
    const agentsDir = join(osHome, "Library", "LaunchAgents");
    mkdirSync(agentsDir, { recursive: true });
    const plistPath = join(agentsDir, "com.herald.work.plist");
    writeFileSync(plistPath, "<plist><old/></plist>", { mode: 0o600 });

    const sleeps: number[] = [];
    const { calls, runner } = recordingRunner(); // always code 0
    await installLaunchdService({
      ...plistOptions({ osHomeDir: osHome }),
      runLaunchctl: runner,
      sleep: async (ms) => {
        sleeps.push(ms);
      },
    });

    const uid = process.getuid?.() ?? -1;
    expect(calls[0]).toEqual(["bootout", `gui/${uid}/com.herald.work`]);
    expect(calls.filter((args) => args[0] === "print")).toHaveLength(20);
    expect(sleeps).toHaveLength(19);
    expect(sleeps.every((ms) => ms === 100)).toBe(true);
    expect(calls[calls.length - 1]).toEqual(["bootstrap", `gui/${uid}`, plistPath]);
  });

  test("retries transient bootstrap code 5 / Input/output error with backoff and succeeds", async () => {
    const osHome = makeTempDir("herald-launchd-retry-ok-");
    const sleeps: number[] = [];
    const { calls, runner } = recordingRunner([
      { code: 5, stdout: "", stderr: "Bootstrap failed: 5: Input/output error" },
      { code: 1, stdout: "", stderr: "Bootstrap failed: 5: Input/output error" },
      { code: 0, stdout: "", stderr: "" },
    ]);
    const result = await installLaunchdService({
      ...plistOptions({ osHomeDir: osHome }),
      runLaunchctl: runner,
      sleep: async (ms) => {
        sleeps.push(ms);
      },
    });

    const plistPath = join(osHome, "Library", "LaunchAgents", "com.herald.work.plist");
    const uid = process.getuid?.() ?? -1;
    expect(result.bootstrap.code).toBe(0);
    expect(calls).toEqual([
      ["bootstrap", `gui/${uid}`, plistPath],
      ["bootstrap", `gui/${uid}`, plistPath],
      ["bootstrap", `gui/${uid}`, plistPath],
    ]);
    expect(sleeps).toEqual([250, 500]);
  });

  test("reinstall after bootout retries transient exit 5 across full backoff schedule until bootstrap succeeds", async () => {
    const osHome = makeTempDir("herald-launchd-bootout-race-");
    const agentsDir = join(osHome, "Library", "LaunchAgents");
    mkdirSync(agentsDir, { recursive: true });
    const plistPath = join(agentsDir, "com.herald.work.plist");
    writeFileSync(plistPath, "<plist><old/></plist>", { mode: 0o600 });

    const sleeps: number[] = [];
    const { calls, runner } = recordingRunner([
      { code: 0, stdout: "", stderr: "" }, // bootout
      { code: 113, stdout: "", stderr: "Could not find service" }, // print returns unloaded early while launchd still tears down
      { code: 5, stdout: "", stderr: "Bootstrap failed: 5: Input/output error" },
      { code: 5, stdout: "", stderr: "Bootstrap failed: 5: Input/output error" },
      { code: 5, stdout: "", stderr: "Bootstrap failed: 5: Input/output error" },
      { code: 5, stdout: "", stderr: "Bootstrap failed: 5: Input/output error" },
      { code: 5, stdout: "", stderr: "Bootstrap failed: 5: Input/output error" },
      { code: 0, stdout: "", stderr: "" }, // succeeds on final retry
    ]);
    const result = await installLaunchdService({
      ...plistOptions({ osHomeDir: osHome }),
      runLaunchctl: runner,
      sleep: async (ms) => {
        sleeps.push(ms);
      },
    });

    const uid = process.getuid?.() ?? -1;
    expect(result.bootstrap.code).toBe(0);
    expect(calls[0]).toEqual(["bootout", `gui/${uid}/com.herald.work`]);
    expect(calls[1]).toEqual(["print", `gui/${uid}/com.herald.work`]);
    expect(calls.slice(2)).toHaveLength(6);
    expect(sleeps).toEqual([...DEFAULT_BOOTSTRAP_RETRY_DELAYS_MS]);
  });

  test("exhausts all retries on persistent transient bootstrap error and throws redacted detail", async () => {
    const SECRET = "123456:TELEGRAM-TOKEN-retry";
    const osHome = makeTempDir("herald-launchd-retry-fail-");
    const sleeps: number[] = [];
    const calls: string[][] = [];
    const inner: LaunchctlRunner = async (args) => {
      calls.push(args);
      return { code: 5, stdout: "", stderr: `Bootstrap failed: 5: Input/output error (${SECRET})` };
    };
    const runner = createRedactingLaunchctlRunner([SECRET], inner);

    let thrown: unknown = null;
    try {
      await installLaunchdService({
        ...plistOptions({ osHomeDir: osHome }),
        runLaunchctl: runner,
        sleep: async (ms) => {
          sleeps.push(ms);
        },
      });
    } catch (err) {
      thrown = err;
    }

    expect(calls).toHaveLength(1 + DEFAULT_BOOTSTRAP_RETRY_DELAYS_MS.length);
    expect(sleeps).toEqual([250, 500, 1000, 1500, 2000]);
    expect(thrown).toBeInstanceOf(Error);
    expect((thrown as Error).message).toContain("Bootstrap failed: 5: Input/output error");
    expect((thrown as Error).message).not.toContain(SECRET);
    expect((thrown as Error).message).toContain("[REDACTED]");
  });

  test("does not retry permanent bootstrap errors (missing plist, invalid syntax, permission denied)", async () => {
    const cases: Array<{ name: string; result: LaunchctlResult; expectedFragment: string }> = [
      {
        name: "missing plist",
        result: { code: 2, stdout: "", stderr: "Bootstrap failed: 2: No such file or directory" },
        expectedFragment: "Bootstrap failed: 2",
      },
      {
        name: "invalid plist syntax (even with exit code 5)",
        result: { code: 5, stdout: "", stderr: "Invalid property list: syntax error on line 4" },
        expectedFragment: "Invalid property list",
      },
      {
        name: "permission denied (code 13)",
        result: { code: 13, stdout: "", stderr: "Bootstrap failed: 13: Permission denied" },
        expectedFragment: "Permission denied",
      },
      {
        name: "permission denied (even with exit code 5)",
        result: { code: 5, stdout: "", stderr: "Bootstrap failed: 5: Permission denied" },
        expectedFragment: "Permission denied",
      },
      {
        name: "operation not permitted",
        result: { code: 1, stdout: "", stderr: "Bootstrap failed: 1: Operation not permitted" },
        expectedFragment: "Operation not permitted",
      },
    ];

    for (const tc of cases) {
      const osHome = makeTempDir("herald-launchd-no-retry-");
      const sleeps: number[] = [];
      const { calls, runner } = recordingRunner([tc.result]);
      let thrown: unknown = null;
      try {
        await installLaunchdService({
          ...plistOptions({ osHomeDir: osHome }),
          runLaunchctl: runner,
          sleep: async (ms) => {
            sleeps.push(ms);
          },
        });
      } catch (err) {
        thrown = err;
      }
      expect(calls, tc.name).toHaveLength(1);
      expect(sleeps, tc.name).toEqual([]);
      expect(thrown, tc.name).toBeInstanceOf(Error);
      expect((thrown as Error).message, tc.name).toContain(tc.expectedFragment);
    }
  });

  test("isTransientBootstrapError classifies transient vs permanent errors", () => {
    expect(isTransientBootstrapError({ code: 0, stdout: "", stderr: "" })).toBe(false);
    expect(isTransientBootstrapError({ code: 5, stdout: "", stderr: "Bootstrap failed: 5: Input/output error" })).toBe(true);
    expect(isTransientBootstrapError({ code: 1, stdout: "", stderr: "Bootstrap failed: 5: Input/output error" })).toBe(true);
    expect(isTransientBootstrapError({ code: 37, stdout: "", stderr: "Bootstrap failed: 37: Operation already in progress" })).toBe(true);
    expect(isTransientBootstrapError({ code: 1, stdout: "", stderr: "Service is still unloading" })).toBe(true);
    expect(isTransientBootstrapError({ code: 2, stdout: "", stderr: "Bootstrap failed: 2: No such file or directory" })).toBe(false);
    expect(isTransientBootstrapError({ code: 5, stdout: "", stderr: "Invalid property list" })).toBe(false);
    expect(isTransientBootstrapError({ code: 13, stdout: "", stderr: "Bootstrap failed: 13: Permission denied" })).toBe(false);
    expect(isTransientBootstrapError({ code: 1, stdout: "", stderr: "Bootstrap failed: 50: not transient" })).toBe(false);
  });

  test("throws with stderr when bootstrap fails", async () => {
    const osHome = makeTempDir("herald-launchd-fail-");
    const { runner } = recordingRunner([
      { code: 9, stdout: "", stderr: "Bootstrap failed: 9" },
    ]);
    let thrown: unknown = null;
    try {
      await installLaunchdService({
        ...plistOptions({ osHomeDir: osHome }),
        runLaunchctl: runner,
      });
    } catch (err) {
      thrown = err;
    }
    expect(thrown).toBeInstanceOf(Error);
    expect((thrown as Error).message).toContain("Bootstrap failed: 9");
  });

  test("unchanged plist on disk skips bootout/bootstrap and runs kickstart -k directly when loaded", async () => {
    const osHome = makeTempDir("herald-launchd-unchanged-");
    const opts = plistOptions({
      osHomeDir: osHome,
      hubHomeDir: join(osHome, ".herald"),
      command: { program: "/opt/homebrew/bin/herald", args: ["daemon", "--home", join(osHome, ".herald")] },
    });
    const plistPath = launchAgentPath(osHome, opts.profile);
    mkdirSync(join(osHome, "Library", "LaunchAgents"), { recursive: true });
    const rendered = renderLaunchdPlist(opts);
    writeFileSync(plistPath, rendered, { mode: 0o644 });
    chmodSync(plistPath, 0o644);
    expect(isLaunchdPlistUnchanged(plistPath, rendered)).toBe(true);

    const { calls, runner } = recordingRunner([
      { code: 0, stdout: "state = running\npid = 999\n", stderr: "" }, // print (loaded)
      { code: 0, stdout: "", stderr: "" }, // kickstart -k
    ]);
    const result = await installLaunchdService({ ...opts, runLaunchctl: runner });
    const uid = process.getuid?.() ?? -1;
    expect(calls).toEqual([
      ["print", `gui/${uid}/com.herald.work`],
      ["kickstart", "-k", `gui/${uid}/com.herald.work`],
    ]);
    expect(result.bootout).toBeNull();
    expect(result.method).toBe("kickstart-k");
    expect(result.plistUnchanged).toBe(true);
    expect(statSync(plistPath).mode & 0o777).toBe(0o600);
  });

  test("unchanged plist on disk bootstraps without bootout when service is not loaded", async () => {
    const osHome = makeTempDir("herald-launchd-unchanged-unloaded-");
    const opts = plistOptions({
      osHomeDir: osHome,
      hubHomeDir: join(osHome, ".herald"),
      command: { program: "/opt/homebrew/bin/herald", args: ["daemon", "--home", join(osHome, ".herald")] },
    });
    const plistPath = launchAgentPath(osHome, opts.profile);
    mkdirSync(join(osHome, "Library", "LaunchAgents"), { recursive: true });
    writeFileSync(plistPath, renderLaunchdPlist(opts), { mode: 0o600 });

    const { calls, runner } = recordingRunner([
      { code: 113, stdout: "", stderr: "Could not find service" }, // print (not loaded)
      { code: 0, stdout: "", stderr: "" }, // bootstrap
    ]);
    const result = await installLaunchdService({ ...opts, runLaunchctl: runner });
    const uid = process.getuid?.() ?? -1;
    expect(calls).toEqual([
      ["print", `gui/${uid}/com.herald.work`],
      ["bootstrap", `gui/${uid}`, plistPath],
    ]);
    expect(result.bootout).toBeNull();
    expect(result.method).toBe("bootstrap");
    expect(result.plistUnchanged).toBe(true);
  });

  test("transient launchd reloader writes 0600 one-shot plist outside daemon service group and bootstraps it", async () => {
    const tempDir = makeTempDir("herald-launchd-reloader-");
    const { calls, runner } = recordingRunner([{ code: 0, stdout: "", stderr: "" }]);
    const res = await launchTransientLaunchdReloader({
      profile: "work",
      hubHomeDir: "/Users/someone/.herald",
      heraldBin: "/opt/homebrew/bin/herald",
      action: "install",
      delayMs: 1500,
      tempDir,
      nonce: "test-123",
      runLaunchctl: runner,
    });

    const uid = process.getuid?.() ?? -1;
    expect(res.reloaderLabel).toBe("com.herald.work.reloader.test-123");
    expect(existsSync(res.reloaderPlistPath)).toBe(true);
    expect(statSync(res.reloaderPlistPath).mode & 0o777).toBe(0o600);
    expect(calls).toEqual([["bootstrap", `gui/${uid}`, res.reloaderPlistPath]]);

    const xml = renderTransientLaunchdReloaderPlist({
      reloaderLabel: res.reloaderLabel,
      reloaderPlistPath: res.reloaderPlistPath,
      uid,
      heraldBin: "/opt/homebrew/bin/herald",
      hubHomeDir: "/Users/someone/.herald",
      action: "install",
      delayMs: 1500,
    });
    expect(xml).toContain("<key>RunAtLoad</key>\n  <true/>");
    expect(xml).toContain("<key>KeepAlive</key>\n  <false/>");
    expect(xml).toContain("<string>1.5</string>");
    expect(xml).toContain("<string>/opt/homebrew/bin/herald</string>");
    expect(xml).toContain("<string>install</string>");

    // Failed bootstrap cleans up the temp plist immediately.
    const failDir = makeTempDir("herald-launchd-reloader-fail-");
    const failRec = recordingRunner([{ code: 5, stdout: "", stderr: "failed" }]);
    const failRes = await launchTransientLaunchdReloader({
      profile: "work",
      hubHomeDir: "/Users/someone/.herald",
      heraldBin: "/opt/homebrew/bin/herald",
      action: "install",
      tempDir: failDir,
      nonce: "fail-1",
      runLaunchctl: failRec.runner,
    });
    expect(failRes.bootstrap.code).toBe(5);
    expect(existsSync(failRes.reloaderPlistPath)).toBe(false);
  });
});

describe("uninstallLaunchdService", () => {
  test("bootouts and unlinks the plist", async () => {
    const osHome = makeTempDir("herald-launchd-uninstall-");
    const agentsDir = join(osHome, "Library", "LaunchAgents");
    mkdirSync(agentsDir, { recursive: true });
    const plistPath = join(agentsDir, "com.herald.work.plist");
    writeFileSync(plistPath, "<plist/>", { mode: 0o600 });

    const { calls, runner } = recordingRunner();
    const result = await uninstallLaunchdService({ osHomeDir: osHome, profile: "work", runLaunchctl: runner });

    const uid = process.getuid?.() ?? -1;
    expect(calls).toEqual([["bootout", `gui/${uid}/com.herald.work`]]);
    expect(result.removed).toBe(true);
    expect(existsSync(plistPath)).toBe(false);
  });

  test("tolerates a missing plist and bootout failures", async () => {
    const osHome = makeTempDir("herald-launchd-missing-");
    const { calls, runner } = recordingRunner([
      { code: 3, stdout: "", stderr: "Could not find service" },
    ]);
    const result = await uninstallLaunchdService({ osHomeDir: osHome, profile: "work", runLaunchctl: runner });
    expect(result.removed).toBe(false);
    expect(calls).toHaveLength(1);
  });
});

// ---------------------------------------------------------------------------
// launchctlServiceAction
// ---------------------------------------------------------------------------

describe("launchctlServiceAction", () => {
  const uid = process.getuid?.() ?? -1;
  const target = `gui/${uid}/com.herald.work`;
  const LOADED_PRINT = {
    code: 0,
    stdout: `com.herald.work @ ${target} => file://~/Library/LaunchAgents/com.herald.work.plist\n\tstate = running\n\tpid = 4321\n`,
    stderr: "",
  };
  const NOT_LOADED_PRINT = {
    code: 3,
    stdout: "",
    stderr: `Could not find service "${target}": 3`,
  };

  test("status maps to launchctl print and reports loaded", async () => {
    const { calls, runner } = recordingRunner([{ code: 0, stdout: "state = running", stderr: "" }]);
    const result = await launchctlServiceAction("status", { profile: "work", runLaunchctl: runner });
    expect(calls).toEqual([["print", target]]);
    expect(result.loaded).toBe(true);
    expect(result.stdout).toBe("state = running");
    expect(result.method).toBe("print");
  });

  test("status reports loaded=false on a non-zero exit", async () => {
    const { runner } = recordingRunner([NOT_LOADED_PRINT]);
    const result = await launchctlServiceAction("status", { profile: "work", runLaunchctl: runner });
    expect(result.loaded).toBe(false);
    expect(result.code).toBe(3);
    expect(result.method).toBe("print");
  });

  test("status with osHomeDir: installed mirrors plist existence", async () => {
    const osHome = makeTempDir("herald-launchd-status-");
    const agentsDir = join(osHome, "Library", "LaunchAgents");

    const missing = recordingRunner([NOT_LOADED_PRINT]);
    const missingResult = await launchctlServiceAction("status", {
      profile: "work",
      osHomeDir: osHome,
      runLaunchctl: missing.runner,
    });
    expect(missingResult.installed).toBe(false);
    expect(missingResult.loaded).toBe(false);
    expect(missingResult.method).toBe("print");

    mkdirSync(agentsDir, { recursive: true });
    writeFileSync(join(agentsDir, "com.herald.work.plist"), "<plist/>", { mode: 0o600 });
    const present = recordingRunner([LOADED_PRINT]);
    const presentResult = await launchctlServiceAction("status", {
      profile: "work",
      osHomeDir: osHome,
      runLaunchctl: present.runner,
    });
    expect(presentResult.installed).toBe(true);
    expect(presentResult.loaded).toBe(true);
    expect(presentResult.method).toBe("print");
  });

  test("status without osHomeDir leaves installed undefined", async () => {
    const { runner } = recordingRunner([LOADED_PRINT]);
    const result = await launchctlServiceAction("status", { profile: "work", runLaunchctl: runner });
    expect(result.installed).toBeUndefined();
  });

  test("stop when loaded boots the service out (print then bootout)", async () => {
    const { calls, runner } = recordingRunner([LOADED_PRINT, { code: 0, stdout: "", stderr: "" }]);
    const result = await launchctlServiceAction("stop", { profile: "work", runLaunchctl: runner });
    expect(calls).toEqual([["print", target], ["bootout", target]]);
    expect(result.code).toBe(0);
    expect(result.loaded).toBe(false);
    expect(result.method).toBe("bootout");
  });

  test("stop when already booted out is a no-op success (no bootout call)", async () => {
    const { calls, runner } = recordingRunner([NOT_LOADED_PRINT]);
    const result = await launchctlServiceAction("stop", { profile: "work", runLaunchctl: runner });
    expect(calls).toEqual([["print", target]]);
    expect(result).toEqual({ code: 0, stdout: "", stderr: "", loaded: false, method: "print" });
  });

  test("a failed bootout reports the service as still loaded", async () => {
    const { calls, runner } = recordingRunner([
      LOADED_PRINT,
      { code: 5, stdout: "", stderr: "Operation not permitted" },
    ]);
    const result = await launchctlServiceAction("stop", { profile: "work", runLaunchctl: runner });
    expect(calls).toEqual([["print", target], ["bootout", target]]);
    expect(result.code).toBe(5);
    expect(result.loaded).toBe(true);
    expect(result.method).toBe("bootout");
  });

  test("start when loaded kickstarts (no bootstrap)", async () => {
    const { calls, runner } = recordingRunner([LOADED_PRINT, { code: 0, stdout: "", stderr: "" }]);
    const result = await launchctlServiceAction("start", { profile: "work", runLaunchctl: runner });
    expect(calls).toEqual([["print", target], ["kickstart", target]]);
    expect(result.code).toBe(0);
    expect(result.loaded).toBe(true);
    expect(result.method).toBe("kickstart");
  });

  test("start when booted out bootstraps the plist path under osHomeDir", async () => {
    const osHome = makeTempDir("herald-launchd-start-");
    const plistPath = join(osHome, "Library", "LaunchAgents", "com.herald.work.plist");
    const { calls, runner } = recordingRunner([NOT_LOADED_PRINT, { code: 0, stdout: "", stderr: "" }]);
    const result = await launchctlServiceAction("start", {
      profile: "work",
      osHomeDir: osHome,
      runLaunchctl: runner,
    });
    expect(calls).toEqual([["print", target], ["bootstrap", `gui/${uid}`, plistPath]]);
    expect(result.code).toBe(0);
    expect(result.loaded).toBe(true);
    expect(result.method).toBe("bootstrap");
  });

  test("start when booted out without osHomeDir fails with a hint instead of running launchctl", async () => {
    const { calls, runner } = recordingRunner([NOT_LOADED_PRINT]);
    const result = await launchctlServiceAction("start", { profile: "work", runLaunchctl: runner });
    expect(calls).toEqual([["print", target]]);
    expect(result.code).toBe(1);
    expect(result.stdout).toBe("");
    expect(result.stderr).toContain("osHomeDir");
    expect(result.loaded).toBe(false);
    expect(result.method).toBe("bootstrap");
  });

  test("restart when loaded kickstarts -k", async () => {
    const { calls, runner } = recordingRunner([LOADED_PRINT, { code: 0, stdout: "", stderr: "" }]);
    const result = await launchctlServiceAction("restart", { profile: "work", runLaunchctl: runner });
    expect(calls).toEqual([["print", target], ["kickstart", "-k", target]]);
    expect(result.code).toBe(0);
    expect(result.loaded).toBe(true);
    expect(result.method).toBe("kickstart-k");
  });

  test("restart when booted out bootstraps like start", async () => {
    const osHome = makeTempDir("herald-launchd-restart-");
    const plistPath = join(osHome, "Library", "LaunchAgents", "com.herald.work.plist");
    const { calls, runner } = recordingRunner([NOT_LOADED_PRINT, { code: 0, stdout: "", stderr: "" }]);
    const result = await launchctlServiceAction("restart", {
      profile: "work",
      osHomeDir: osHome,
      runLaunchctl: runner,
    });
    expect(calls).toEqual([["print", target], ["bootstrap", `gui/${uid}`, plistPath]]);
    expect(result.loaded).toBe(true);
    expect(result.method).toBe("bootstrap");
  });

  test("start and restart retry transient bootstrap code 5 / IO error and do not match Bootstrap failed: 50", async () => {
    const osHome = makeTempDir("herald-launchd-retry-");
    const plistPath = join(osHome, "Library", "LaunchAgents", "com.herald.work.plist");
    const delays: number[] = [];
    const sleep = async (ms: number) => {
      delays.push(ms);
    };

    const startRec = recordingRunner([
      NOT_LOADED_PRINT,
      { code: 1, stdout: "", stderr: "Bootstrap failed: 5: unknown error" },
      { code: 0, stdout: "", stderr: "" },
    ]);
    const startRes = await launchctlServiceAction("start", {
      profile: "work",
      osHomeDir: osHome,
      runLaunchctl: startRec.runner,
      sleep,
    });
    expect(startRes.code).toBe(0);
    expect(startRes.loaded).toBe(true);
    expect(startRec.calls).toEqual([
      ["print", target],
      ["bootstrap", `gui/${uid}`, plistPath],
      ["bootstrap", `gui/${uid}`, plistPath],
    ]);
    expect(delays).toEqual([250]);

    delays.length = 0;
    const restartRec = recordingRunner([
      NOT_LOADED_PRINT,
      { code: 1, stdout: "", stderr: "Bootstrap failed: 50: not transient" },
    ]);
    const restartRes = await launchctlServiceAction("restart", {
      profile: "work",
      osHomeDir: osHome,
      runLaunchctl: restartRec.runner,
      sleep,
    });
    expect(restartRes.code).toBe(1);
    expect(restartRes.loaded).toBe(false);
    expect(restartRec.calls).toEqual([["print", target], ["bootstrap", `gui/${uid}`, plistPath]]);
    expect(delays).toEqual([]);
  });

  test("every launchctl call goes through the injected runner (redaction is not bypassed)", async () => {
    const SECRET = "123456:TELEGRAM-TOKEN-abcdef";
    const inner: LaunchctlRunner = async (args) =>
      args[0] === "print"
        ? LOADED_PRINT
        : { code: 0, stdout: "", stderr: `booted out ${SECRET}` };
    const runner = createRedactingLaunchctlRunner([SECRET], inner);
    const result = await launchctlServiceAction("stop", { profile: "work", runLaunchctl: runner });
    expect(result.method).toBe("bootout");
    expect(result.stderr).not.toContain(SECRET);
    expect(result.stderr).toContain("[REDACTED]");
  });
});

// ---------------------------------------------------------------------------
// readLaunchdServiceState
// ---------------------------------------------------------------------------

describe("readLaunchdServiceState", () => {
  const uid = process.getuid?.() ?? -1;
  const target = `gui/${uid}/com.herald.work`;
  // A realistic (trimmed) `launchctl print gui/<uid>/<label>` body: tab-indented
  // key = value lines.
  const RUNNING_PRINT_BODY = [
    `com.herald.work @ ${target} => file:///Users/someone/Library/LaunchAgents/com.herald.work.plist`,
    "",
    "\tprogram = /opt/homebrew/bin/bun run /opt/homebrew/lib/herald/src/cli.ts daemon",
    "\tstate = running",
    "\tpid = 4321",
    "",
    "\tentity = com.herald.work",
    "\trestarts = 0",
    "\tlast exit code = 0",
    "",
  ].join("\n");

  test("parses a loaded+running print body (running, pid, lastExitCode)", async () => {
    const { calls, runner } = recordingRunner([{ code: 0, stdout: RUNNING_PRINT_BODY, stderr: "" }]);
    const state = await readLaunchdServiceState({ profile: "work", runLaunchctl: runner });
    expect(calls).toEqual([["print", target]]);
    expect(state.loaded).toBe(true);
    expect(state.running).toBe(true);
    expect(state.pid).toBe(4321);
    expect(state.lastExitCode).toBe(0);
    expect(state.installed).toBeNull();
    expect(state.plistPath).toBeNull();
    expect(state.print.code).toBe(0);
    expect(state.print.stdout).toBe(RUNNING_PRINT_BODY);
  });

  test("not loaded: running=false and pid/lastExitCode null", async () => {
    const { runner } = recordingRunner([
      { code: 3, stdout: "", stderr: `Could not find service "${target}": 3` },
    ]);
    const state = await readLaunchdServiceState({ profile: "work", runLaunchctl: runner });
    expect(state.loaded).toBe(false);
    expect(state.running).toBe(false);
    expect(state.pid).toBeNull();
    expect(state.lastExitCode).toBeNull();
  });

  test("loaded but exited: running=false, lastExitCode parsed, no pid line", async () => {
    const stdout = "\tstate = not running\n\tlast exit code = 78\n";
    const { runner } = recordingRunner([{ code: 0, stdout, stderr: "" }]);
    const state = await readLaunchdServiceState({ profile: "work", runLaunchctl: runner });
    expect(state.loaded).toBe(true);
    expect(state.running).toBe(false);
    expect(state.pid).toBeNull();
    expect(state.lastExitCode).toBe(78);
  });

  test("with osHomeDir: installed follows plist existence and plistPath is set", async () => {
    const osHome = makeTempDir("herald-launchd-state-");
    const plistPath = join(osHome, "Library", "LaunchAgents", "com.herald.work.plist");

    const before = await readLaunchdServiceState({
      profile: "work",
      osHomeDir: osHome,
      runLaunchctl: recordingRunner([{ code: 0, stdout: RUNNING_PRINT_BODY, stderr: "" }]).runner,
    });
    expect(before.installed).toBe(false);
    expect(before.plistPath).toBe(plistPath);

    mkdirSync(join(osHome, "Library", "LaunchAgents"), { recursive: true });
    writeFileSync(plistPath, "<plist/>", { mode: 0o600 });
    const after = await readLaunchdServiceState({
      profile: "work",
      osHomeDir: osHome,
      runLaunchctl: recordingRunner([{ code: 0, stdout: RUNNING_PRINT_BODY, stderr: "" }]).runner,
    });
    expect(after.installed).toBe(true);
    expect(after.plistPath).toBe(plistPath);
  });
});

// ---------------------------------------------------------------------------
// defaultLaunchctlRunner type shape (never invoked: tests must stay offline)
// ---------------------------------------------------------------------------

describe("defaultLaunchctlRunner", () => {
  test("is a LaunchctlRunner (structural typing) and is never called by tests", () => {
    const runner: LaunchctlRunner = defaultLaunchctlRunner;
    expect(typeof runner).toBe("function");
    const probe: LaunchctlResult = { code: 0, stdout: "", stderr: "" };
    expect(probe).toBeDefined();
  });

  test("chmod-tightening helper: plist stays 0600 even if pre-created loose", async () => {
    // installLaunchdService overwrites the file with mode 0600; verify a
    // loose pre-created plist is replaced (not left writable by group/other).
    const osHome = makeTempDir("herald-launchd-loose-");
    const agentsDir = join(osHome, "Library", "LaunchAgents");
    mkdirSync(agentsDir, { recursive: true });
    const plistPath = join(agentsDir, "com.herald.work.plist");
    writeFileSync(plistPath, "<plist/>", { mode: 0o666 });
    chmodSync(plistPath, 0o666);
    const { runner } = recordingRunner([
      { code: 0, stdout: "", stderr: "" }, // bootout
      { code: 113, stdout: "", stderr: "Could not find service" }, // print
      { code: 0, stdout: "", stderr: "" }, // bootstrap
    ]);
    await installLaunchdService({
      ...plistOptions({ osHomeDir: osHome }),
      runLaunchctl: runner,
    });
    expect(statSync(plistPath).mode & 0o777).toBe(0o600);
  });
});

// ---------------------------------------------------------------------------
// Secret redaction of launchctl output (Task 10 handoff from Task 8)
// ---------------------------------------------------------------------------

describe("createRedactingLaunchctlRunner", () => {
  const SECRET = "123456:TELEGRAM-TOKEN-abcdef";

  test("redacts secrets from stdout and stderr and preserves the exit code", async () => {
    const inner: LaunchctlRunner = async () => ({
      code: 5,
      stdout: `loaded ${SECRET}\n`,
      stderr: `Bootstrap failed: ${SECRET} : 5\n`,
    });
    const result = await createRedactingLaunchctlRunner([SECRET], inner)(["print", "gui/501/x"]);
    expect(result.code).toBe(5);
    expect(result.stdout).toBe("loaded [REDACTED]\n");
    expect(result.stderr).not.toContain(SECRET);
    expect(result.stderr).toContain("Bootstrap failed: [REDACTED] : 5");
  });

  test("install failure text is built from redacted stderr", async () => {
    const dir = mkdtempSync(join(tmpdir(), "herald-launchd-redact-"));
    tempDirs.push(dir);
    const runner = createRedactingLaunchctlRunner([SECRET], async () => ({
      code: 113,
      stdout: "",
      stderr: `Could not find service ${SECRET}`,
    }));
    let caught: unknown;
    try {
      await installLaunchdService({
        osHomeDir: dir,
        hubHomeDir: join(dir, "hub"),
        profile: "redact",
        bunPath: "/bin/bun",
        cliScriptPath: "/bin/herald",
        nodeBinDir: "/bin",
        extraEnvPaths: [],
        runLaunchctl: runner,
      });
    } catch (err) {
      caught = err;
    }
    expect(caught).toBeInstanceOf(Error);
    expect((caught as Error).message).toContain("launchctl bootstrap failed");
    expect((caught as Error).message).not.toContain(SECRET);
    expect((caught as Error).message).toContain("[REDACTED]");
  });
});
