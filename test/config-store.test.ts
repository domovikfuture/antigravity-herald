// Tests for `mutateConfig` (src/config-store.ts) — the atomic config.json
// rewrite used by chat-ops cron commands (chat-ops spec §5.1).
//
// Coverage:
// - in-place edits and replacement objects round-trip through loadConfig
// - unknown top-level keys and unknown keys inside cronJobs[] survive
// - validation happens BEFORE any write: invalid results and throwing mutators
//   leave the file byte-identical and never leave a *.tmp behind
// - the write is a rename (inode changes) of a 0600 temp file
// - key order of untouched keys is preserved

import { afterEach, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ConfigError, loadConfig } from "../src/config";
import { mutateConfig } from "../src/config-store";

const tempDirs: string[] = [];

function makeTempHome(): string {
  const dir = mkdtempSync(join(tmpdir(), "agyhub-cfg-store-"));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  for (const dir of tempDirs.splice(0)) {
    rmSync(dir, { recursive: true, force: true });
  }
});

/** Writes a minimal valid config.json (the fixture shape from test/config.test.ts). */
function writeMinimalConfig(dir: string, extra: Record<string, unknown> = {}): void {
  writeFileSync(
    join(dir, "config.json"),
    JSON.stringify({
      profile: "work",
      projects: [{ slug: "demo", paths: ["/tmp/demo"] }],
      ...extra,
    }),
  );
}

function configPath(dir: string): string {
  return join(dir, "config.json");
}

function tmpFiles(dir: string): string[] {
  return readdirSync(dir).filter((name) => name.endsWith(".tmp"));
}

describe("mutateConfig", () => {
  test("in-place edit round-trips through loadConfig; rename + 0600 + trailing newline + 2-space indent", () => {
    const dir = makeTempHome();
    writeMinimalConfig(dir);
    const inoBefore = statSync(configPath(dir)).ino;

    const config = mutateConfig(dir, (root) => {
      root.profile = "edited";
    });

    expect(config.profile).toBe("edited");
    const reloaded = loadConfig(dir);
    expect(reloaded.config.profile).toBe("edited");

    const raw = readFileSync(configPath(dir), "utf8");
    expect(raw.endsWith("\n")).toBe(true);
    expect(raw).toContain('\n  "profile"'); // 2-space indent
    expect(statSync(configPath(dir)).ino).not.toBe(inoBefore); // renamed, not rewritten in place
    expect(statSync(configPath(dir)).mode & 0o777).toBe(0o600);
    expect(tmpFiles(dir)).toEqual([]);
  });

  test("a returned replacement object is written instead of the original", () => {
    const dir = makeTempHome();
    writeMinimalConfig(dir);

    const config = mutateConfig(dir, (root) => {
      return {
        profile: "replaced",
        projects: [{ slug: "other", paths: ["/tmp/other"] }],
        note: root.profile, // replacement may still reference the old root
      };
    });

    expect(config.profile).toBe("replaced");
    expect(config.projects).toHaveLength(1);
    expect(config.projects[0]?.slug).toBe("other");
    expect(config.projects[0]?.name).toBe("other"); // slug default applied by the schema transform
    expect(loadConfig(dir).config.profile).toBe("replaced");
  });

  test("unknown top-level keys and unknown keys inside cronJobs[] survive the rewrite", () => {
    const dir = makeTempHome();
    writeMinimalConfig(dir, {
      customTopLevel: { keepMe: true, nested: [1, 2] },
      cronJobs: [{ id: "legacy", intervalSec: 60, prompt: "hi", customJobKey: "preserve" }],
    });

    mutateConfig(dir, (root) => {
      root.profile = "still-works";
    });

    const raw = readFileSync(configPath(dir), "utf8");
    expect(raw).toContain('"customTopLevel"');
    expect(raw).toContain('"customJobKey"');
    const { config } = loadConfig(dir);
    expect(config.profile).toBe("still-works");
    expect(config.cronJobs).toHaveLength(1);
    expect(config.cronJobs[0]?.id).toBe("legacy");
    const rawParsed = JSON.parse(raw) as Record<string, unknown>;
    const legacy = (rawParsed.cronJobs as Record<string, unknown>[])[0];
    expect(legacy.customJobKey).toBe("preserve");
    expect((rawParsed.customTopLevel as Record<string, unknown>).keepMe).toBe(true);
  });

  test("an invalid mutation result throws ConfigError, leaves the file byte-identical, no *.tmp", () => {
    const dir = makeTempHome();
    writeMinimalConfig(dir);
    const before = readFileSync(configPath(dir), "utf8");

    expect(() =>
      mutateConfig(dir, (root) => {
        root.wsPort = "abc";
      }),
    ).toThrow(ConfigError);

    expect(readFileSync(configPath(dir), "utf8")).toBe(before);
    expect(tmpFiles(dir)).toEqual([]);
  });

  test("a throwing mutator propagates its error, file unchanged, no *.tmp", () => {
    const dir = makeTempHome();
    writeMinimalConfig(dir);
    const before = readFileSync(configPath(dir), "utf8");

    expect(() =>
      mutateConfig(dir, () => {
        throw new Error("mutator exploded");
      }),
    ).toThrow("mutator exploded");

    expect(readFileSync(configPath(dir), "utf8")).toBe(before);
    expect(tmpFiles(dir)).toEqual([]);
  });

  test("missing config.json surfaces the readConfigData ConfigError naming the path", () => {
    const dir = makeTempHome();
    let message = "";
    try {
      mutateConfig(dir, (root) => {
        root.profile = "x";
      });
      throw new Error("should have thrown");
    } catch (err) {
      expect(err).toBeInstanceOf(ConfigError);
      message = (err as ConfigError).message;
    }
    expect(message).toContain(join(dir, "config.json"));
    expect(message).toContain("Config file not found");
    expect(tmpFiles(dir)).toEqual([]);
  });

  test("mutating cronJobs from absent to one entry yields exactly that job", () => {
    const dir = makeTempHome();
    writeMinimalConfig(dir);

    const config = mutateConfig(dir, (root) => {
      root.cronJobs = [{ id: "solo", intervalSec: 60, prompt: "run" }];
    });

    expect(config.cronJobs).toEqual([{ id: "solo", intervalSec: 60, prompt: "run" }]);
    expect(loadConfig(dir).config.cronJobs).toEqual([{ id: "solo", intervalSec: 60, prompt: "run" }]);
  });

  test("key order of untouched keys is preserved", () => {
    const dir = makeTempHome();
    // Deliberately odd key order.
    writeFileSync(
      configPath(dir),
      JSON.stringify({
        zz_custom: 1,
        profile: "work",
        another: { b: 2, a: 1 },
        projects: [{ slug: "demo", paths: ["/tmp/demo"] }],
      }),
    );

    mutateConfig(dir, (root) => {
      root.profile = "reordered";
    });

    const rawParsed = JSON.parse(readFileSync(configPath(dir), "utf8")) as Record<string, unknown>;
    expect(Object.keys(rawParsed)).toEqual(["zz_custom", "profile", "another", "projects"]);
    expect(Object.keys(rawParsed.another as Record<string, unknown>)).toEqual(["b", "a"]);
    expect(rawParsed.profile).toBe("reordered");
  });

  test("a non-object config file (e.g. an array) throws ConfigError before any write", () => {
    const dir = makeTempHome();
    writeFileSync(configPath(dir), "[]");
    const before = readFileSync(configPath(dir), "utf8");

    expect(() =>
      mutateConfig(dir, (root) => {
        root.profile = "x";
      }),
    ).toThrow(ConfigError);

    expect(readFileSync(configPath(dir), "utf8")).toBe(before);
    expect(tmpFiles(dir)).toEqual([]);
  });

  test("an invalid result leaves the original config byte-identical and no tmp file", () => {
    const dir = makeTempHome();
    mkdirSync(dir, { recursive: true });
    writeMinimalConfig(dir);
    const before = readFileSync(configPath(dir), "utf8");
    // Failure paths must never leave stray files in the home dir.
    expect(() =>
      mutateConfig(dir, (root) => {
        root.projects = "not-an-array";
      }),
    ).toThrow(ConfigError);
    expect(readFileSync(configPath(dir), "utf8")).toBe(before);
    expect(tmpFiles(dir)).toEqual([]);
  });
});
