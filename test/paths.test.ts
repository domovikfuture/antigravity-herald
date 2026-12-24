import { afterAll, describe, expect, test } from "bun:test";
import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { detectStandalone, examplesDir, isStandalone, resolveExamplesDir } from "../src/paths";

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
// detectStandalone
// ---------------------------------------------------------------------------

describe("detectStandalone", () => {
  test("returns false for the bun runtime executables", () => {
    expect(detectStandalone("/opt/homebrew/bin/bun")).toBe(false);
    expect(detectStandalone("/x/bin/bun-debug")).toBe(false);
  });

  test("returns true for anything that is not bun or bun-debug", () => {
    expect(detectStandalone("/usr/local/bin/herald")).toBe(true);
    expect(detectStandalone("/opt/homebrew/Cellar/herald/0.2.0/bin/herald")).toBe(true);
    expect(detectStandalone("herald")).toBe(true);
    expect(detectStandalone("/x/Bun")).toBe(true);
  });
});

// ---------------------------------------------------------------------------
// resolveExamplesDir
// ---------------------------------------------------------------------------

describe("resolveExamplesDir", () => {
  test("a defined env override wins in standalone mode even when nothing exists", () => {
    const dir = resolveExamplesDir({
      execPath: "/usr/local/bin/herald",
      sourceDir: "/repo/src",
      exists: () => false,
      envOverride: "/fixtures/examples",
    });
    expect(dir).toBe("/fixtures/examples");
  });

  test("a defined env override wins in source mode and relative values are resolved", () => {
    const dir = resolveExamplesDir({
      execPath: "/opt/homebrew/bin/bun",
      sourceDir: "/repo/src",
      exists: () => false,
      envOverride: "relative/examples",
    });
    expect(dir).toBe(resolve("relative/examples"));
  });

  test("source mode returns <sourceDir>/../examples and never probes the disk", () => {
    const dir = resolveExamplesDir({
      execPath: "/opt/homebrew/bin/bun",
      sourceDir: "/repo/src",
      exists: () => {
        throw new Error("must not probe");
      },
    });
    expect(dir).toBe("/repo/examples");
  });

  test("standalone prefers examples/ next to the binary", () => {
    const dir = resolveExamplesDir({
      execPath: "/opt/herald/bin/herald",
      sourceDir: "/repo/src",
      exists: (candidate) => candidate === "/opt/herald/bin/examples",
    });
    expect(dir).toBe("/opt/herald/bin/examples");
  });

  test("standalone falls back to the Homebrew share layout", () => {
    const dir = resolveExamplesDir({
      execPath: "/opt/homebrew/Cellar/herald/0.2.0/bin/herald",
      sourceDir: "/repo/src",
      exists: (candidate) => candidate === "/opt/homebrew/Cellar/herald/0.2.0/share/herald/examples",
    });
    expect(dir).toBe("/opt/homebrew/Cellar/herald/0.2.0/share/herald/examples");
  });

  test("standalone prefers examples/ next to the binary when both exist and probes candidates in order", () => {
    const bothExist = resolveExamplesDir({
      execPath: "/opt/homebrew/Cellar/herald/0.2.0/bin/herald",
      sourceDir: "/repo/src",
      exists: () => true,
    });
    expect(bothExist).toBe("/opt/homebrew/Cellar/herald/0.2.0/bin/examples");

    const probed: string[] = [];
    resolveExamplesDir({
      execPath: "/opt/homebrew/Cellar/herald/0.2.0/bin/herald",
      sourceDir: "/repo/src",
      exists: (candidate) => {
        probed.push(candidate);
        return candidate === "/opt/homebrew/Cellar/herald/0.2.0/share/herald/examples";
      },
    });
    expect(probed).toEqual([
      "/opt/homebrew/Cellar/herald/0.2.0/bin/examples",
      "/opt/homebrew/Cellar/herald/0.2.0/share/herald/examples",
    ]);
  });

  test("throws naming both candidates and HERALD_EXAMPLES_DIR when nothing exists", () => {
    const attempt = () =>
      resolveExamplesDir({
        execPath: "/usr/local/bin/herald",
        sourceDir: "/repo/src",
        exists: () => false,
      });
    expect(attempt).toThrow("/usr/local/bin/examples");
    expect(attempt).toThrow("/usr/local/share/herald/examples");
    expect(attempt).toThrow(/HERALD_EXAMPLES_DIR/);
  });

  test("a blank env override is ignored", () => {
    const dir = resolveExamplesDir({
      execPath: "/opt/homebrew/bin/bun",
      sourceDir: "/repo/src",
      exists: () => false,
      envOverride: "   ",
    });
    expect(dir).toBe("/repo/examples");
  });

  test("examplesDir() resolves the source layout of this checkout", () => {
    const dir = examplesDir();
    expect(dir).toBe(resolve(import.meta.dir, "..", "examples"));
    expect(existsSync(dir)).toBe(true);
  });

  test("examplesDir honors HERALD_EXAMPLES_DIR and isStandalone is false under the test runner", () => {
    const dir = makeTempDir("herald-paths-examples-");
    expect(examplesDir({ HERALD_EXAMPLES_DIR: dir })).toBe(dir);
    expect(isStandalone()).toBe(false);
  });
});
