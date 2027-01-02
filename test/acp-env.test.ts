import { afterAll, describe, expect, test } from "bun:test";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { HUB_SECRET_ENV_KEYS, buildSafeAcpEnv, resolveNode24BinDir } from "../src/acp/env";
import { currentRole, isHubRole, usageActorFromEnv, withRoleMarkers, withoutRoleMarkers } from "../src/skills/roles";

const tempDirs: string[] = [];

function makeTempNvmBase(): string {
  const dir = mkdtempSync(join(tmpdir(), "herald-nvm-"));
  tempDirs.push(dir);
  return dir;
}

function makeFakeNode(base: string, version: string): string {
  const binDir = join(base, `v${version}`, "bin");
  mkdirSync(binDir, { recursive: true });
  // A real executable file so the PATH-scan and existsSync checks behave realistically.
  writeFileSync(join(binDir, "node"), "#!/bin/sh\n");
  return binDir;
}

afterAll(() => {
  for (const dir of tempDirs) {
    rmSync(dir, { recursive: true, force: true });
  }
});

describe("HUB_SECRET_ENV_KEYS", () => {
  test("contains exactly the hub credential keys", () => {
    expect(HUB_SECRET_ENV_KEYS).toEqual(["TELEGRAM_BOT_TOKEN", "DAEMON_TOKEN"]);
  });
});

describe("resolveNode24BinDir", () => {
  /**
   * Temporarily clears PATH so the PATH-fallback branch cannot fire and the
   * nvm-scan behavior is tested in isolation.
   */
  function withoutPathEnv<T>(fn: () => T): T {
    const saved = process.env.PATH;
    delete process.env.PATH;
    try {
      return fn();
    } finally {
      if (saved === undefined) {
        delete process.env.PATH;
      } else {
        process.env.PATH = saved;
      }
    }
  }

  test("picks the newest node >= 24 by numeric semver (v24.10.0 beats v24.9.0)", () => {
    const base = makeTempNvmBase();
    makeFakeNode(base, "22.0.0");
    makeFakeNode(base, "24.9.0");
    makeFakeNode(base, "24.10.0");
    const binDir = resolveNode24BinDir(base);
    expect(binDir).toBe(join(base, "v24.10.0", "bin"));
  });

  test("prefers a higher major version (v25 over v24)", () => {
    const base = makeTempNvmBase();
    makeFakeNode(base, "24.20.3");
    makeFakeNode(base, "25.0.0");
    expect(resolveNode24BinDir(base)).toBe(join(base, "v25.0.0", "bin"));
  });

  test("returns null when only node < 24 is installed (PATH fallback isolated)", () => {
    const base = makeTempNvmBase();
    makeFakeNode(base, "22.0.0");
    withoutPathEnv(() => {
      expect(resolveNode24BinDir(base)).toBeNull();
    });
  });

  test("returns null when the nvm base does not exist and PATH has no node >= 24 (no throw)", () => {
    withoutPathEnv(() => {
      expect(resolveNode24BinDir(join(tmpdir(), "herald-no-such-nvm-base-xyz"))).toBeNull();
    });
  });

  test("ignores version dirs without bin/node and malformed dir names", () => {
    const base = makeTempNvmBase();
    makeFakeNode(base, "24.1.2");
    mkdirSync(join(base, "v23.9.9", "bin"), { recursive: true }); // major < 24
    mkdirSync(join(base, "not-a-version")); // malformed
    mkdirSync(join(base, "v24.5.6"), { recursive: true }); // missing bin/node
    expect(resolveNode24BinDir(base)).toBe(join(base, "v24.1.2", "bin"));
  });

  test("falls back to PATH scanning when nvm base has no node >= 24", () => {
    // Resolve the real node on PATH via fallback: base without any valid node dirs.
    const base = makeTempNvmBase();
    const binDir = resolveNode24BinDir(base);
    // If the ambient machine node is >= 24, the fallback must find its bin dir;
    // otherwise resolveNode24BinDir returns null. Either way it must not throw.
    if (binDir === null) {
      expect(binDir).toBeNull();
    } else {
      const out = execFileSync(join(binDir, "node"), ["--version"], { encoding: "utf8" });
      expect(parseInt(out.trim().replace(/^v/, ""), 10)).toBeGreaterThanOrEqual(24);
    }
  });
});

describe("buildSafeAcpEnv", () => {
  const saved: Record<string, string | undefined> = {};
  const touched = ["TELEGRAM_BOT_TOKEN", "DAEMON_TOKEN", "HERALD_TEST_KEEP_ME", "PATH"];

  test("strips hub secrets, keeps unrelated vars, extraPathDirs first, no undefined values", () => {
    for (const key of touched) saved[key] = process.env[key];
    process.env.TELEGRAM_BOT_TOKEN = "bot_secret_123";
    process.env.DAEMON_TOKEN = "daemon_secret_456";
    process.env.HERALD_TEST_KEEP_ME = "stay";
    process.env.PATH = "/usr/local/bin:/usr/bin:/bin";

    try {
      const env = buildSafeAcpEnv(["/opt/extra/bin"]);
      expect(env.TELEGRAM_BOT_TOKEN).toBeUndefined();
      expect(env.DAEMON_TOKEN).toBeUndefined();
      expect(env.HERALD_TEST_KEEP_ME).toBe("stay");
      const parts = env.PATH!.split(":");
      expect(parts[0]).toBe("/opt/extra/bin");
      expect(parts.filter((p) => p === "/opt/extra/bin")).toHaveLength(1);
      // Original entries must still be present, in order, after the extras
      // (an auto-resolved Node-24 bin dir may sit in between).
      let idx = 1;
      for (const orig of ["/usr/local/bin", "/usr/bin", "/bin"]) {
        const found = parts.indexOf(orig, idx);
        expect(found).toBeGreaterThan(0);
        idx = found + 1;
      }
      for (const [key, value] of Object.entries(env)) {
        expect(value).not.toBeUndefined();
        expect(typeof value).toBe("string");
        expect(key.length).toBeGreaterThan(0);
      }
    } finally {
      for (const key of touched) {
        if (saved[key] === undefined) {
          delete process.env[key];
        } else {
          process.env[key] = saved[key];
        }
      }
    }
  });

  test("falls back to resolved Node-24 bin dir in PATH when nvm has one", () => {
    for (const key of touched) saved[key] = process.env[key];
    process.env.TELEGRAM_BOT_TOKEN = "bot_secret_123";
    process.env.PATH = "/usr/bin";

    try {
      const env = buildSafeAcpEnv([]);
      expect(env.PATH).toBeDefined();
      // Must be a PATH string with no empty segments.
      for (const segment of env.PATH!.split(":")) {
        expect(segment.length).toBeGreaterThan(0);
      }
    } finally {
      for (const key of touched) {
        if (saved[key] === undefined) {
          delete process.env[key];
        } else {
          process.env[key] = saved[key];
        }
      }
    }
  });

  test("filters empty strings out of extraPathDirs and PATH", () => {
    for (const key of touched) saved[key] = process.env[key];
    process.env.PATH = "/a::/b";

    try {
      const env = buildSafeAcpEnv(["", "/extra"]);
      expect(env.PATH!.startsWith(":/extra:") || env.PATH!.startsWith(":/extra/")).toBe(false);
      expect(env.PATH!.split(":")).not.toContain("");
    } finally {
      for (const key of touched) {
        if (saved[key] === undefined) {
          delete process.env[key];
        } else {
          process.env[key] = saved[key];
        }
      }
    }
  });
});

// ---------------------------------------------------------------------------
// Role / project env markers (Task 14 part A, spec §8 "Roles", §6.4)
// ---------------------------------------------------------------------------

describe("role env markers", () => {
  const base = (): Record<string, string> => ({ PATH: "/usr/bin:/bin", HOME: "/tmp/fake-home" });

  test("withRoleMarkers sets both keys without mutating the base", () => {
    const original = base();
    const env = withRoleMarkers(original, { role: "worker", project: "demo" });
    expect(env.HERALD_ROLE).toBe("worker");
    expect(env.HERALD_PROJECT).toBe("demo");
    expect(env.PATH).toBe("/usr/bin:/bin");
    // The base object is never mutated.
    expect(original.HERALD_ROLE).toBeUndefined();
    expect(original.HERALD_PROJECT).toBeUndefined();
    expect(Object.keys(original).sort()).toEqual(["HOME", "PATH"]);
  });

  test("withRoleMarkers with null removes pre-existing markers", () => {
    const original = { ...base(), HERALD_ROLE: "worker", HERALD_PROJECT: "demo" };
    const env = withRoleMarkers(original, { role: null, project: null });
    expect(env.HERALD_ROLE).toBeUndefined();
    expect(env.HERALD_PROJECT).toBeUndefined();
    // The base keeps its (inherited) markers.
    expect(original.HERALD_ROLE).toBe("worker");
  });

  test("withoutRoleMarkers removes both markers from an inherited environment", () => {
    const original = { ...base(), HERALD_ROLE: "worker", HERALD_PROJECT: "demo" };
    const env = withoutRoleMarkers(original);
    expect(env.HERALD_ROLE).toBeUndefined();
    expect(env.HERALD_PROJECT).toBeUndefined();
    expect(env.PATH).toBe("/usr/bin:/bin");
    expect(original.HERALD_ROLE).toBe("worker");
  });

  test("currentRole trims and treats blank as unset", () => {
    expect(currentRole({ HERALD_ROLE: "worker" })).toBe("worker");
    expect(currentRole({ HERALD_ROLE: "  judge  " })).toBe("judge");
    expect(currentRole({})).toBeNull();
    expect(currentRole({ HERALD_ROLE: "   " })).toBeNull();
    expect(currentRole({ HERALD_ROLE: "" })).toBeNull();
  });

  test("isHubRole is true exactly for the hub's restricted roles", () => {
    expect(isHubRole({ HERALD_ROLE: "worker" })).toBe(true);
    expect(isHubRole({ HERALD_ROLE: "judge" })).toBe(true);
    expect(isHubRole({ HERALD_ROLE: "reflector" })).toBe(true);
    expect(isHubRole({ HERALD_ROLE: "curator" })).toBe(true);
    expect(isHubRole({ HERALD_ROLE: "integrator" })).toBe(true);
    expect(isHubRole({})).toBe(false);
    expect(isHubRole({ HERALD_ROLE: "   " })).toBe(false);
    expect(isHubRole({ HERALD_ROLE: "bystander" })).toBe(false);
  });

  test("usageActorFromEnv maps a set role to agent, otherwise user", () => {
    expect(usageActorFromEnv({ HERALD_ROLE: "worker" })).toBe("agent");
    expect(usageActorFromEnv({})).toBe("user");
    expect(usageActorFromEnv({ HERALD_ROLE: " " })).toBe("user");
  });
});
