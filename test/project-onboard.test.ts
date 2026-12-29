import { describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync, mkdirSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { inspectProjectRepo } from "../src/project-onboard";

describe("inspectProjectRepo (v0.7.0)", () => {
  test("detects package manager, env symlink files (without reading contents), scripts, and markers", async () => {
    const dir = mkdtempSync(join(tmpdir(), "herald-onboard-"));
    try {
      writeFileSync(join(dir, "pnpm-lock.yaml"), "lockfileVersion: '9.0'\n");
      writeFileSync(join(dir, ".env"), "SECRET=DO_NOT_LEAK_123\n");
      writeFileSync(join(dir, ".env.local"), "OTHER=DO_NOT_LEAK_456\n");
      writeFileSync(
        join(dir, "package.json"),
        JSON.stringify({
          name: "sample-app",
          scripts: { test: "vitest", typecheck: "tsc --noEmit", lint: "eslint ." },
        }),
      );
      writeFileSync(join(dir, "next.config.mjs"), "export default {};\n");
      writeFileSync(join(dir, "AGENTS.md"), "# Agents\n");
      mkdirSync(join(dir, "docs", "wiki"), { recursive: true });

      const report = await inspectProjectRepo(dir);
      expect(report.packageManager).toBe("pnpm");
      expect(report.suggestedWorktreeSetup.setupCommand).toBe("pnpm install --frozen-lockfile");
      expect(report.suggestedWorktreeSetup.symlinkFiles).toEqual([".env", ".env.local"]);
      expect(report.markers).toContain("nextjs");
      expect(report.markers).toContain("docs/wiki");
      expect(report.markers).toContain("AGENTS.md");
      expect(report.suggestedFacts.join("\n")).toContain("pnpm typecheck");
      expect(JSON.stringify(report)).not.toContain("DO_NOT_LEAK");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
