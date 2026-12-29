import { describe, expect, test } from "bun:test";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import * as os from "node:os";
import * as path from "node:path";

import {
  appConfigSchema,
  DEFAULT_REQUIRE_APPROVAL_PATTERNS,
  FORCE_PUSH_ANY_PATTERN,
  FORCE_PUSH_DEFAULT_BRANCH_DENY_PATTERNS,
  LEGACY_FORCE_PUSH_DENY_PATTERN,
} from "../src/config";
import {
  evaluatePermissionRequest,
  isSupervisorEligible,
  suggestRuleForRequest,
  type PermissionEvalInput,
} from "../src/acp/permissions";
import { findMacosTccProtectedPaths, migrateLegacyForcePushGuardrails, runDoctor } from "../src/doctor";
import { launchAgentPath, renderLaunchdPlist } from "../src/service/launchd";
import { buildHubSystemPrompt } from "../src/hub/prompt";

const shellInput = (cmd: string): PermissionEvalInput => ({
  toolName: "run_command",
  toolKind: "execute",
  title: cmd,
  rawInput: { CommandLine: cmd },
});

describe("v0.9.3 force-push guardrails", () => {
  const defaultGuardrails = appConfigSchema.parse({
    projects: [{ slug: "app", paths: ["/tmp/app"] }],
  }).guardrails;

  test("default config denies main/master force-push and asks human on feature branch", () => {
    expect(defaultGuardrails.denyPatterns).toContain("--no-verify");
    for (const p of FORCE_PUSH_DEFAULT_BRANCH_DENY_PATTERNS) {
      expect(defaultGuardrails.denyPatterns).toContain(p);
    }
    expect(defaultGuardrails.denyPatterns).not.toContain(LEGACY_FORCE_PUSH_DENY_PATTERN);
    expect(defaultGuardrails.requireApprovalPatterns).toContain(FORCE_PUSH_ANY_PATTERN);
  });

  test.each([
    "git push --force origin feat/foo",
    "git push --force-with-lease origin feat/foo",
    "git push --force-if-includes origin feat/foo",
    "git push -f origin feat/foo",
    "git push -uf origin feat/foo",
    "git push origin +feat/foo",
    "git push origin feat/foo --force-with-lease",
    "git -C . push --force-with-lease origin feat/foo",
    "git push --f''orce origin feat/foo",
    "git push \\-f origin feat/foo",
  ])("asks human (never denies, never supervisor-delegates, never suggests allow rule) for: %s", (cmd) => {
    for (const mode of ["workspace", "auto"] as const) {
      const g = { ...defaultGuardrails, mode };
      const res = evaluatePermissionRequest(shellInput(cmd), g, { workspaceRoot: "/tmp/app" });
      expect(res.decision).toBe("ask");
      expect(res.matchedPattern).toBe(FORCE_PUSH_ANY_PATTERN);
      expect(isSupervisorEligible(shellInput(cmd), res, g)).toBe(false);
      expect(suggestRuleForRequest(shellInput(cmd), res)).toBeNull();
    }
  });

  test.each([
    "git push --force origin main",
    "git push --force-with-lease origin master",
    "git push -f origin main",
    "git push -uf origin main",
    "git push origin +main",
    "git push origin +HEAD:main",
    "git -C . push --force origin main",
    "git -c core.hooksPath=/dev/null push -f origin master",
    "git push origin master --force",
    "git push origin main --force-with-lease",
    "git push --f\"\"orce origin main",
    "git push \\-f origin main",
    "git push -\\f origin master",
  ])("hard-denies force-push to default branch in all modes: %s", (cmd) => {
    for (const mode of ["workspace", "auto"] as const) {
      const g = { ...defaultGuardrails, mode };
      const res = evaluatePermissionRequest(shellInput(cmd), g, { workspaceRoot: "/tmp/app" });
      expect(res.decision).toBe("deny");
    }
  });

  test("hub prompt allows feature-branch --force-with-lease only after explicit user request/approval", () => {
    const cfg = appConfigSchema.parse({ projects: [{ slug: "app", paths: ["/tmp/app"] }] });
    const prompt = buildHubSystemPrompt(cfg, "herald");
    expect(prompt).toContain("never force push to main/master");
    expect(prompt).toContain("--force-with-lease");
  });
});

describe("migrateLegacyForcePushGuardrails & doctor checks", () => {
  test("migrates legacy denyPattern atomically and is idempotent", () => {
    const tmp = mkdtempSync(path.join(os.tmpdir(), "herald-migrate-test-"));
    try {
      const cfgPath = path.join(tmp, "config.json");
      writeFileSync(
        cfgPath,
        JSON.stringify({
          profile: "work",
          projects: [{ slug: "app", paths: [tmp] }],
          guardrails: {
            mode: "auto",
            requireApprovalPatterns: ["git\\s+push.*\\b(main|master)\\b"],
            denyPatterns: ["--no-verify", LEGACY_FORCE_PUSH_DENY_PATTERN],
          },
        }),
      );

      expect(migrateLegacyForcePushGuardrails(cfgPath)).toBe(true);
      const updated = JSON.parse(readFileSync(cfgPath, "utf8"));
      expect(updated.guardrails.denyPatterns).toEqual(["--no-verify", ...FORCE_PUSH_DEFAULT_BRANCH_DENY_PATTERNS]);
      expect(updated.guardrails.requireApprovalPatterns).toContain(FORCE_PUSH_ANY_PATTERN);

      // Second call is a no-op.
      expect(migrateLegacyForcePushGuardrails(cfgPath)).toBe(false);

      // When requireApprovalPatterns is omitted in raw JSON, defaults are preserved.
      writeFileSync(
        cfgPath,
        JSON.stringify({
          profile: "work",
          projects: [{ slug: "app", paths: [tmp] }],
          guardrails: {
            mode: "auto",
            denyPatterns: ["--no-verify", LEGACY_FORCE_PUSH_DENY_PATTERN],
          },
        }),
      );
      expect(migrateLegacyForcePushGuardrails(cfgPath)).toBe(true);
      const migratedDefaults = JSON.parse(readFileSync(cfgPath, "utf8"));
      expect(migratedDefaults.guardrails.requireApprovalPatterns).toEqual([...DEFAULT_REQUIRE_APPROVAL_PATTERNS]);
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  });

  test("findMacosTccProtectedPaths matches Desktop, Documents, Downloads only", () => {
    const home = "/Users/someone";
    expect(
      findMacosTccProtectedPaths(
        [
          "/Users/someone/Desktop/work/repo",
          "/Users/someone/Documents/code",
          "/Users/someone/Downloads/tmp",
          "/Users/someone/dev/repo",
          "/Users/someone/DesktopCopy/repo",
        ],
        home,
      ),
    ).toEqual([
      "/Users/someone/Desktop/work/repo",
      "/Users/someone/Documents/code",
      "/Users/someone/Downloads/tmp",
    ]);
  });

  test("doctor warns on legacy denyPattern, stale Cellar plist, and raw-binary launchd over Desktop", async () => {
    const tmp = mkdtempSync(path.join(os.tmpdir(), "herald-doc-v093-"));
    const fakeOsHome = path.join(tmp, "home");
    const desktopRepo = path.join(fakeOsHome, "Desktop", "repo");
    const hubHome = path.join(fakeOsHome, ".herald");
    const plistPath = launchAgentPath(fakeOsHome, "work");
    try {
      const fs = await import("node:fs");
      fs.mkdirSync(desktopRepo, { recursive: true });
      fs.mkdirSync(hubHome, { recursive: true });
      fs.mkdirSync(path.dirname(plistPath), { recursive: true });
      writeFileSync(
        path.join(hubHome, "config.json"),
        JSON.stringify({
          profile: "work",
          projects: [{ slug: "repo", paths: [desktopRepo] }],
          guardrails: {
            mode: "auto",
            denyPatterns: ["--no-verify", LEGACY_FORCE_PUSH_DENY_PATTERN],
          },
        }),
      );
      writeFileSync(
        plistPath,
        renderLaunchdPlist({
          osHomeDir: fakeOsHome,
          hubHomeDir: hubHome,
          profile: "work",
          nodeBinDir: "/opt/node/bin",
          command: {
            program: "/opt/homebrew/Cellar/herald/0.8.1/bin/herald",
            args: ["daemon", "--home", hubHome],
          },
        }),
      );

      const report = await runDoctor({
        homeDir: hubHome,
        platform: "darwin",
        env: { HOME: fakeOsHome, PATH: "/usr/bin:/bin" },
        runAcpHandshake: async () => ({ ok: true }),
        readLaunchdState: async () => ({
          installed: true,
          loaded: true,
          running: true,
          pid: 1234,
          lastExitCode: 0,
          plistPath,
          print: { code: 0, stdout: "state = running\npid = 1234\n", stderr: "" },
        }),
      });

      const guardrailsCheck = report.checks.find((c) => c.id === "guardrails");
      expect(guardrailsCheck?.status).toBe("warn");

      const launchdCheck = report.checks.find((c) => c.id === "launchd");
      expect(launchdCheck?.status).toBe("fail"); // missing Cellar path on disk
      expect(launchdCheck?.summary).toContain("Cellar");

      const tccCheck = report.checks.find((c) => c.id === "macos-tcc");
      expect(tccCheck?.status).toBe("warn");
      expect(tccCheck?.summary).toContain("TCC-protected");
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  });
});
