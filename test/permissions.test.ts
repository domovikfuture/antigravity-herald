import { afterAll, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { GuardrailsConfig } from "../src/config";
import {
  evaluatePermissionRequest,
  extractPaths,
  formatPermissionPreview,
  isPathInsideWorkspace,
  isReadToolKind,
  isWriteToolKind,
  pickPermissionOption,
  type PermissionEvalInput,
} from "../src/acp/permissions";

// ---------------------------------------------------------------------------
// Fixtures
// ---------------------------------------------------------------------------

/** Guardrails used by every test; clone/override per test as needed. */
const baseGuardrails: GuardrailsConfig = {
  autoAllowReadInsideWorkspace: true,
  autoAllowSafeTools: ["read_file", "grep_search", "find_by_name"],
  requireApprovalPatterns: [
    "git\\s+push.*\\b(main|master)\\b",
    "prisma\\s+migrate\\s+reset",
    "DROP\\s+(TABLE|DATABASE)",
  ],
  denyPatterns: ["--no-verify", "git\\s+push\\s+.*--force"],
};

const WORKSPACE = "/work/repo";

/** Builds an eval input with sensible defaults for shell commands. */
function shellInput(command: string, extra: Partial<PermissionEvalInput> = {}): PermissionEvalInput {
  return {
    toolCallId: "call-1",
    toolName: "run_shell_command",
    toolKind: "execute",
    title: `Running: ${command}`,
    rawInput: { command },
    ...extra,
  };
}

describe("evaluatePermissionRequest — deny", () => {
  test("denies --no-verify in rawInput.command", () => {
    const result = evaluatePermissionRequest(shellInput("git commit --no-verify -m x"), baseGuardrails, {
      workspaceRoot: WORKSPACE,
    });
    expect(result.decision).toBe("deny");
    expect(result.matchedPattern).toBe("--no-verify");
    expect(result.reason).toContain("--no-verify");
  });

  test("denies git push --force", () => {
    const result = evaluatePermissionRequest(shellInput("git push --force origin feat"), baseGuardrails, {
      workspaceRoot: WORKSPACE,
    });
    expect(result.decision).toBe("deny");
    expect(result.matchedPattern).toBe("git\\s+push\\s+.*--force");
  });

  test("deny patterns are case-insensitive", () => {
    const result = evaluatePermissionRequest(shellInput("GIT PUSH --FORCE"), baseGuardrails, {
      workspaceRoot: WORKSPACE,
    });
    expect(result.decision).toBe("deny");
  });

  test("deny wins over ask when both patterns match", () => {
    const result = evaluatePermissionRequest(shellInput("git push --force origin main"), baseGuardrails, {
      workspaceRoot: WORKSPACE,
    });
    expect(result.decision).toBe("deny");
    expect(result.matchedPattern).toBe("git\\s+push\\s+.*--force");
  });
});

describe("evaluatePermissionRequest — ask", () => {
  test("asks for git push origin main (approval pattern)", () => {
    const result = evaluatePermissionRequest(shellInput("git push origin main"), baseGuardrails, {
      workspaceRoot: WORKSPACE,
    });
    expect(result.decision).toBe("ask");
    expect(result.reason).toContain("approval");
    expect(result.matchedPattern).toBe("git\\s+push.*\\b(main|master)\\b");
  });

  test("asks for prisma migrate reset", () => {
    const result = evaluatePermissionRequest(shellInput("prisma migrate reset"), baseGuardrails, {
      workspaceRoot: WORKSPACE,
    });
    expect(result.decision).toBe("ask");
  });

  test("asks for DROP TABLE users (case-insensitive)", () => {
    for (const command of ["DROP TABLE users", "drop table users"]) {
      const result = evaluatePermissionRequest(shellInput(command), baseGuardrails, {
        workspaceRoot: WORKSPACE,
      });
      expect(result.decision).toBe("ask");
    }
  });

  test("asks when a write tool touches a path outside the workspace", () => {
    const result = evaluatePermissionRequest(
      { toolKind: "edit", toolName: "edit_file", title: "Edit hosts", rawInput: {}, paths: ["/etc/hosts"] },
      baseGuardrails,
      { workspaceRoot: WORKSPACE },
    );
    expect(result.decision).toBe("ask");
    expect(result.reason).toContain("/etc/hosts");
  });

  test("asks when an execute command targets an absolute path outside the workspace", () => {
    const result = evaluatePermissionRequest(shellInput("rm -rf /tmp/x"), baseGuardrails, {
      workspaceRoot: WORKSPACE,
    });
    expect(result.decision).toBe("ask");
    expect(result.reason).toContain("/tmp/x");
  });

  test("asks when a read tool touches a sensitive path outside the workspace", () => {
    const result = evaluatePermissionRequest(
      {
        toolKind: "read",
        toolName: "read_file",
        title: "Read key",
        rawInput: {},
        paths: ["/Users/x/.ssh/id_rsa"],
      },
      baseGuardrails,
      { workspaceRoot: WORKSPACE },
    );
    expect(result.decision).toBe("ask");
  });

  test("interaction_* tool calls always ask, even when a deny pattern matches", () => {
    const result = evaluatePermissionRequest(
      shellInput("git push --force origin main", { toolCallId: "interaction_1" }),
      baseGuardrails,
      { workspaceRoot: WORKSPACE },
    );
    expect(result.decision).toBe("ask");
    expect(result.reason).toContain("interaction_");
  });
});

describe("evaluatePermissionRequest — allow", () => {
  test("allows a safe read tool inside the workspace", () => {
    const result = evaluatePermissionRequest(
      {
        toolKind: "read",
        toolName: "read_file",
        title: "Read src/index.ts",
        rawInput: { path: `${WORKSPACE}/src/index.ts` },
        paths: [`${WORKSPACE}/src/index.ts`],
      },
      baseGuardrails,
      { workspaceRoot: WORKSPACE },
    );
    expect(result.decision).toBe("allow");
    expect(result.reason).toContain("read_file");
  });

  test("allows grep_search inside the workspace", () => {
    const result = evaluatePermissionRequest(
      {
        toolKind: "search",
        toolName: "grep_search",
        title: "Search",
        rawInput: { pattern: "TODO" },
        paths: [],
      },
      baseGuardrails,
      { workspaceRoot: WORKSPACE },
    );
    expect(result.decision).toBe("allow");
  });

  test("allows npm test execute with in-workspace paths only", () => {
    const result = evaluatePermissionRequest(
      shellInput("npm test", { paths: [`${WORKSPACE}/bun.lock`] }),
      baseGuardrails,
      { workspaceRoot: WORKSPACE },
    );
    expect(result.decision).toBe("allow");
  });

  test("allows an edit inside the workspace", () => {
    const result = evaluatePermissionRequest(
      {
        toolKind: "edit",
        toolName: "edit_file",
        title: "Edit README",
        rawInput: { path: `${WORKSPACE}/README.md` },
        paths: [`${WORKSPACE}/README.md`],
      },
      baseGuardrails,
      { workspaceRoot: WORKSPACE },
    );
    expect(result.decision).toBe("allow");
  });

  test("allows an execute tool with no paths (git status)", () => {
    const result = evaluatePermissionRequest(shellInput("git status"), baseGuardrails, {
      workspaceRoot: WORKSPACE,
    });
    expect(result.decision).toBe("allow");
  });

  test("allows a nameless tool with a harmless title", () => {
    const result = evaluatePermissionRequest(
      { toolName: null, toolKind: "other", title: "Thinking", rawInput: {} },
      baseGuardrails,
      { workspaceRoot: WORKSPACE },
    );
    expect(result.decision).toBe("allow");
  });
});

describe("evaluatePermissionRequest — autoAllowReadInsideWorkspace=false", () => {
  test("asks for a read tool inside the workspace", () => {
    const guardrails: GuardrailsConfig = { ...baseGuardrails, autoAllowReadInsideWorkspace: false };
    const result = evaluatePermissionRequest(
      {
        toolKind: "read",
        toolName: "read_file",
        title: "Read file",
        rawInput: { path: `${WORKSPACE}/a.ts` },
        paths: [`${WORKSPACE}/a.ts`],
      },
      guardrails,
      { workspaceRoot: WORKSPACE },
    );
    expect(result.decision).toBe("ask");
    expect(result.reason).toContain("autoAllowReadInsideWorkspace=false");
  });
});

describe("evaluatePermissionRequest — no workspaceRoot in context", () => {
  test("path rule is skipped when workspaceRoot is absent", () => {
    const result = evaluatePermissionRequest(
      { toolKind: "edit", toolName: "edit_file", title: "Edit hosts", rawInput: {}, paths: ["/etc/hosts"] },
      baseGuardrails,
      {},
    );
    expect(result.decision).toBe("allow");
  });
});

describe("isWriteToolKind / isReadToolKind", () => {
  test("write kinds are edit, delete, move, execute", () => {
    for (const kind of ["edit", "delete", "move", "execute"]) {
      expect(isWriteToolKind(kind)).toBe(true);
    }
    for (const kind of ["read", "search", "think", "fetch", "other", null, undefined]) {
      expect(isWriteToolKind(kind)).toBe(false);
    }
  });

  test("read kinds are read and search", () => {
    for (const kind of ["read", "search"]) {
      expect(isReadToolKind(kind)).toBe(true);
    }
    for (const kind of ["edit", "execute", null, undefined]) {
      expect(isReadToolKind(kind)).toBe(false);
    }
  });
});

describe("isPathInsideWorkspace", () => {
  test("accepts paths inside the workspace root", () => {
    expect(isPathInsideWorkspace("/work/repo/src/a.ts", "/work/repo")).toBe(true);
    expect(isPathInsideWorkspace("/work/repo/", "/work/repo")).toBe(true);
    expect(isPathInsideWorkspace("/work/repo", "/work/repo")).toBe(true);
  });

  test("rejects sibling and parent paths", () => {
    expect(isPathInsideWorkspace("/work/other/a.ts", "/work/repo")).toBe(false);
    expect(isPathInsideWorkspace("/work/repo/../secret", "/work/repo")).toBe(false);
    expect(isPathInsideWorkspace("/etc/hosts", "/work/repo")).toBe(false);
  });
});

describe("pickPermissionOption", () => {
  const options = [
    { optionId: "allow-always", kind: "allow_always" },
    { optionId: "allow-once", kind: "allow_once" },
    { optionId: "reject-once", kind: "reject_once" },
    { optionId: "reject-always", kind: "reject_always" },
  ];

  test("allow prefers allow_once, then allow_always", () => {
    expect(pickPermissionOption(options, "allow")).toBe("allow-once");
    expect(
      pickPermissionOption(
        options.filter((o) => o.kind !== "allow_once"),
        "allow",
      ),
    ).toBe("allow-always");
  });

  test("deny prefers reject_once, then reject_always", () => {
    expect(pickPermissionOption(options, "deny")).toBe("reject-once");
    expect(
      pickPermissionOption(
        options.filter((o) => o.kind !== "reject_once"),
        "deny",
      ),
    ).toBe("reject-always");
  });

  test("falls back to any option whose kind starts with the prefix", () => {
    const weird = [
      { optionId: "ok-1", kind: "allow_forever" },
      { optionId: "no-1", kind: "reject_forever" },
    ];
    expect(pickPermissionOption(weird, "allow")).toBe("ok-1");
    expect(pickPermissionOption(weird, "deny")).toBe("no-1");
  });

  test("returns null when nothing matches", () => {
    expect(pickPermissionOption([], "allow")).toBeNull();
    expect(pickPermissionOption([{ optionId: "x", kind: "other" }], "deny")).toBeNull();
  });
});

describe("formatPermissionPreview", () => {
  test("redacts secret values", () => {
    const preview = formatPermissionPreview(
      shellInput('curl -H "Authorization: Bearer s3cr3t-token" https://example.com'),
      ["s3cr3t-token"],
    );
    expect(preview).toContain("[REDACTED]");
    expect(preview).not.toContain("s3cr3t-token");
  });

  test("includes title and pretty-printed rawInput", () => {
    const preview = formatPermissionPreview(shellInput("bun test"), []);
    expect(preview).toContain("Running: bun test");
    expect(preview).toContain('"command": "bun test"');
  });

  test("truncates long output and marks the truncation", () => {
    const preview = formatPermissionPreview(
      shellInput("echo " + "a".repeat(5000)),
      [],
      100,
    );
    expect(preview.length).toBeLessThanOrEqual(100 + "… [truncated]".length);
    expect(preview.endsWith("… [truncated]")).toBe(true);
  });
});

describe("extractPaths", () => {
  test("combines input.paths with absolute paths found in rawInput and dedupes", () => {
    const paths = extractPaths({
      paths: ["/work/repo/a.ts", "/work/repo/a.ts"],
      rawInput: { command: "cat /work/repo/a.ts /etc/hosts" },
    });
    expect(paths).toContain("/work/repo/a.ts");
    expect(paths).toContain("/etc/hosts");
    expect(paths.filter((p) => p === "/work/repo/a.ts")).toHaveLength(1);
  });

  test("returns input.paths when rawInput has no path-like strings", () => {
    const paths = extractPaths({ paths: ["/work/repo/b.ts"], rawInput: { command: "echo hello" } });
    expect(paths).toEqual(["/work/repo/b.ts"]);
  });

  test("handles circular rawInput without throwing", () => {
    const circular: Record<string, unknown> = { name: "x" };
    circular.self = circular;
    expect(extractPaths({ paths: ["/tmp/a"], rawInput: circular })).toEqual(["/tmp/a"]);
  });
});

// ---------------------------------------------------------------------------
// Skills surface (skills spec §6.4): the read-only `agy-hub skill` commands
// carry no path and are allowed for a worktree-rooted session, while a direct
// read or write of a hub-home skill file stays outside the workspace and asks.
// No permission-rule change is needed — this pins the existing behaviour.
// ---------------------------------------------------------------------------

describe("skill CLI permission surface", () => {
  const tempDirs: string[] = [];

  afterAll(() => {
    for (const dir of tempDirs) {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("skill show/list are allowed; reading or writing a hub skill file directly asks", () => {
    const worktree = mkdtempSync(join(tmpdir(), "agyhub-perm-worktree-"));
    tempDirs.push(worktree);
    const hubHome = mkdtempSync(join(tmpdir(), "agyhub-perm-hubhome-"));
    tempDirs.push(hubHome);
    const skillPath = join(hubHome, "skills", "x", "SKILL.md");

    for (const command of ["agy-hub skill show deploy-checklist", "agy-hub skill list"]) {
      const result = evaluatePermissionRequest(shellInput(command), baseGuardrails, { workspaceRoot: worktree });
      expect(result.decision).toBe("allow");
    }

    const read = evaluatePermissionRequest(shellInput(`cat ${skillPath}`), baseGuardrails, { workspaceRoot: worktree });
    expect(read.decision).toBe("ask");
    expect(read.reason).toContain(skillPath);

    const write = evaluatePermissionRequest(shellInput(`cat > ${skillPath}`), baseGuardrails, { workspaceRoot: worktree });
    expect(write.decision).toBe("ask");
  });
});
