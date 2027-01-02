import { describe, expect, test } from "bun:test";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import {
  evaluatePermissionRequest,
  isSupervisorEligible,
  type PermissionEvalInput,
} from "../src/acp/permissions";
import { appConfigSchema, type GuardrailsConfig } from "../src/config";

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

  test("ignores non-executable shell metadata keys (toolSummary/description/explanation/summary) when a concrete command field exists", () => {
    const defaultAutoGuardrails: GuardrailsConfig = {
      ...appConfigSchema.parse({}).guardrails,
      mode: "auto",
    };

    // Real false-positive observed in v0.22/v0.23: `gh run view ... --log` with toolSummary mentioning `npm publish`.
    const ghLogRawInput = {
      CommandLine: "gh run view 123456789 --log",
      WaitMsBeforeAsync: 5000,
      toolSummary: "Check npm publish job log",
    };
    const ghLogInput: PermissionEvalInput = {
      toolCallId: "call-gh-log",
      toolName: "run_command",
      toolKind: "execute",
      title: "gh run view 123456789 --log",
      rawInput: ghLogRawInput,
    };
    const ghLogRes = evaluatePermissionRequest(ghLogInput, defaultAutoGuardrails, autoCtx);
    expect(ghLogRes.decision).toBe("allow");
    // Original rawInput must not be mutated.
    expect(ghLogRawInput.toolSummary).toBe("Check npm publish job log");

    // Also allowed when an ACP backend echoes toolSummary into toolCall.title or uses other metadata keys.
    const allMetaInput: PermissionEvalInput = {
      toolCallId: "call-gh-meta",
      toolName: "run_command",
      toolKind: "execute",
      title: "Check npm publish job log",
      rawInput: {
        CommandLine: "gh run view 123456789 --log",
        toolSummary: "Check npm publish job log",
        description: "Inspect git push --force and --no-verify history",
        Description: "Check DROP TABLE migration logs",
        explanation: "Review sudo rm -rf / incident notes",
        Explanation: "Audit terraform destroy job",
        summary: "Inspect kubectl delete logs",
        Summary: "Check npm publish workflow",
      },
    };
    expect(evaluatePermissionRequest(allMetaInput, defaultAutoGuardrails, autoCtx).decision).toBe("allow");

    // Array cmd/command variants also strip descriptive metadata keys.
    const arrayCmdInput: PermissionEvalInput = {
      toolCallId: "call-arr",
      toolName: "run_shell_command",
      toolKind: "execute",
      title: "git status",
      rawInput: {
        cmd: ["git", "status"],
        description: "Check before npm publish",
      },
    };
    expect(evaluatePermissionRequest(arrayCmdInput, defaultAutoGuardrails, autoCtx).decision).toBe("allow");

    // Real `npm publish` in CommandLine MUST still escalate to human approval without supervisor eligibility.
    const realPublishInput: PermissionEvalInput = {
      toolCallId: "call-real-publish",
      toolName: "run_command",
      toolKind: "execute",
      title: "npm publish --access public",
      rawInput: {
        CommandLine: "npm publish --access public",
        toolSummary: "Run harmless check",
      },
    };
    const realPublishRes = evaluatePermissionRequest(realPublishInput, defaultAutoGuardrails, autoCtx);
    expect(realPublishRes.decision).toBe("ask");
    expect(realPublishRes.matchedPattern).toBe("\\bnpm\\s+publish\\b");
    expect(isSupervisorEligible(realPublishInput, realPublishRes, defaultAutoGuardrails, autoCtx)).toBe(false);

    // Fail-closed: if no concrete command field exists (or it is empty/whitespace), keep scanning full rawInput.
    for (const noCmdRawInput of [
      { toolSummary: "npm publish" },
      { CommandLine: "", toolSummary: "npm publish" },
      { CommandLine: "   ", description: "npm publish" },
      { cmd: [], explanation: "npm publish" },
    ]) {
      const noCmdInput: PermissionEvalInput = {
        toolCallId: "call-no-cmd",
        toolName: "run_command",
        toolKind: "execute",
        rawInput: noCmdRawInput,
      };
      const noCmdRes = evaluatePermissionRequest(noCmdInput, defaultAutoGuardrails, autoCtx);
      expect(noCmdRes.decision).toBe("ask");
      expect(noCmdRes.matchedPattern).toBe("\\bnpm\\s+publish\\b");
      expect(isSupervisorEligible(noCmdInput, noCmdRes, defaultAutoGuardrails, autoCtx)).toBe(false);
    }
  });

  test("default config guardrails in auto mode allow benign /tmp and scratch rm -rf while escalating destructive targets", () => {
    const defaultAutoGuardrails: GuardrailsConfig = {
      ...appConfigSchema.parse({}).guardrails,
      mode: "auto",
    };
    const scratchDir = "/Users/your-user/.gemini/antigravity-cli/brain/conv-1/scratch";
    const ctxWithScratch = { ...autoCtx, scratchPaths: [scratchDir] };

    for (const benignCmd of [
      "rm -rf /tmp/demo-build",
      "rm -rf /private/tmp/herald-test-dir",
      `rm -rf ${scratchDir}/out`,
      `rm -rf ${WORKSPACE}/dist`,
    ]) {
      const res = evaluatePermissionRequest(shellInput(benignCmd), defaultAutoGuardrails, ctxWithScratch);
      expect(res.decision).toBe("allow");
    }

    for (const destructiveCmd of [
      "rm -rf /",
      "rm -rf /*",
      "rm -rf /etc",
      "rm -rf /usr",
      "rm -rf /System",
      "rm -rf /Users",
      "rm -rf /Users/someone",
      "rm -rf ~",
      "rm -rf $HOME",
    ]) {
      const input = shellInput(destructiveCmd);
      const res = evaluatePermissionRequest(input, defaultAutoGuardrails, ctxWithScratch);
      expect(res.decision).toBe("ask");
      expect(isSupervisorEligible(input, res, defaultAutoGuardrails, ctxWithScratch)).toBe(false);
    }
  });
});
