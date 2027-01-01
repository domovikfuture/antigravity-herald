import { describe, expect, test } from "bun:test";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import {
  evaluatePermissionRequest,
  isSupervisorEligible,
  type PermissionEvalInput,
} from "../src/acp/permissions";
import type { GuardrailsConfig } from "../src/config";

const WORKSPACE = "/tmp/herald-smart-auto-ws";
const PROJECT_A = "/opt/herald-test-proj-a";
const PROJECT_B = "/opt/herald-test-proj-b";
const HUB_HOME = "/tmp/herald-smart-auto-home";

const baseGuardrails: GuardrailsConfig = {
  mode: "workspace",
  sandbox: "off",
  autoAllowReadInsideWorkspace: true,
  autoAllowSafeTools: ["read_file", "grep_search", "find_by_name"],
  allowedReadPaths: [],
  allowCommandPatterns: [],
  mcpPolicy: {},
  requireApprovalPatterns: [],
  denyPatterns: [],
  supervisor: { timeoutSec: 45 },
};

const autoGuardrails: GuardrailsConfig = {
  ...baseGuardrails,
  mode: "auto",
};

const autoCtx = {
  workspaceRoot: WORKSPACE,
  projectPaths: [PROJECT_A, PROJECT_B],
  hubHomeDir: HUB_HOME,
};

function shellInput(cmd: string): PermissionEvalInput {
  return {
    toolCallId: "call-shell",
    toolName: "run_shell_command",
    toolKind: "execute",
    title: cmd,
    rawInput: { command: cmd },
  };
}

describe("v0.19.0 smart auto mode", () => {
  test("allows benign temp/worktree recursive removal and non-delete push refspecs", () => {
    for (const cmd of [
      "rm -r -f /tmp/demo-build",
      `rm --recursive --force ${join(tmpdir(), "demo-cache")}`,
      `rm -r -f ${WORKSPACE}/dist`,
      "git push origin HEAD:feature-branch",
      "git push origin HEAD:refs/heads/feat/demo",
    ]) {
      const res = evaluatePermissionRequest(shellInput(cmd), autoGuardrails, autoCtx);
      expect(res.decision).toBe("allow");
    }
  });

  test("escalates remote branch deletion and system-root removal without supervisor eligibility", () => {
    for (const cmd of [
      "git push origin :old-branch",
      "git push origin --delete old-branch",
      "git push -d origin old-branch",
      "rm -r -f /etc/demo",
      "rm --recursive --force /var/log",
    ]) {
      const input = shellInput(cmd);
      const res = evaluatePermissionRequest(input, autoGuardrails, autoCtx);
      expect(res.decision).toBe("ask");
      expect(isSupervisorEligible(input, res, autoGuardrails, autoCtx)).toBe(false);
    }
  });

  test("enforces hard-floor human approval for secrets, credentials, and herald config", () => {
    const sensitiveInputs: PermissionEvalInput[] = [
      { toolName: "read_file", toolKind: "read", paths: [join(homedir(), ".ssh", "id_ed25519")] },
      { toolName: "read_file", toolKind: "read", paths: [join(homedir(), ".aws", "credentials")] },
      { toolName: "read_file", toolKind: "read", paths: [`${WORKSPACE}/.env`] },
      { toolName: "read_file", toolKind: "read", paths: [`${HUB_HOME}/daemon.token`] },
      { toolName: "edit_file", toolKind: "edit", paths: [`${HUB_HOME}/config.json`] },
      shellInput("security find-generic-password -s demo"),
    ];

    for (const input of sensitiveInputs) {
      const res = evaluatePermissionRequest(input, autoGuardrails, autoCtx);
      expect(res.decision).toBe("ask");
      expect(isSupervisorEligible(input, res, autoGuardrails, autoCtx)).toBe(false);
    }

    // Example env templates remain allowed inside workspace.
    const envExample = evaluatePermissionRequest(
      { toolName: "read_file", toolKind: "read", paths: [`${WORKSPACE}/.env.example`] },
      autoGuardrails,
      autoCtx,
    );
    expect(envExample.decision).toBe("allow");
  });

  test("auto fast-path allows registered projectPaths and local dev commands while workspace mode stays strict", () => {
    const crossProjectRead: PermissionEvalInput = {
      toolName: "read_file",
      toolKind: "read",
      paths: [`${PROJECT_B}/src/index.ts`],
    };
    expect(evaluatePermissionRequest(crossProjectRead, autoGuardrails, autoCtx).decision).toBe("allow");
    expect(evaluatePermissionRequest(crossProjectRead, baseGuardrails, autoCtx).decision).toBe("ask");

    expect(
      evaluatePermissionRequest(shellInput("curl -s http://127.0.0.1:3000/health"), autoGuardrails, autoCtx).decision,
    ).toBe("allow");
  });

  test("ignores shell deny/require patterns inside edit_file and write_file body fields", () => {
    const guardrailsWithPatterns: GuardrailsConfig = {
      ...autoGuardrails,
      denyPatterns: ["forbidden-edit-token"],
      requireApprovalPatterns: ["forbidden-ask-token"],
    };
    const editInput: PermissionEvalInput = {
      toolCallId: "edit-body-safe",
      toolName: "edit_file",
      toolKind: "edit",
      paths: [`${WORKSPACE}/test/sample.test.ts`],
      rawInput: {
        Path: `${WORKSPACE}/test/sample.test.ts`,
        Target: 'const a = "old";',
        Replacement: 'const a = "forbidden-edit-token && forbidden-ask-token";',
      },
    };
    expect(evaluatePermissionRequest(editInput, guardrailsWithPatterns, autoCtx).decision).toBe("allow");
  });
});
