import { describe, expect, test } from "bun:test";
import { createOrFindPullRequest, extractAnyHttpUrl, extractPrUrl } from "../src/kanban/pr";
import type { TaskRecord } from "../src/kanban/state";

function makeTask(overrides: Partial<TaskRecord> = {}): TaskRecord {
  return {
    id: "t_pr001",
    title: "Add OAuth PKCE support",
    body: "",
    projectSlug: "demo",
    workflow: "gated",
    complexity: "normal",
    waveId: null,
    status: "in_progress",
    priority: 0,
    dependsOn: [],
    acpSessionId: null,
    retryAfter: null,
    failCount: 0,
    resultSummary: null,
    errorText: null,
    workspacePath: "/tmp/ws",
    branchName: "herald/t_pr001",
    baseCommit: null,
    prUrl: null,
    finalDiff: null,
    finalCommits: [],
    worktreePrunedAt: null,
    createdAt: 1000,
    updatedAt: 1000,
    startedAt: 1000,
    completedAt: null,
    ...overrides,
  };
}

describe("pr integration", () => {
  test("extractPrUrl matches GitHub, Bitbucket, and GitLab PR/MR URLs and strips trailing punctuation", () => {
    expect(extractPrUrl("Opened https://github.com/org/repo/pull/42.")).toBe("https://github.com/org/repo/pull/42");
    expect(extractPrUrl("(https://bitbucket.org/org/repo/pull-requests/19)")).toBe("https://bitbucket.org/org/repo/pull-requests/19");
    expect(extractPrUrl("MR: https://gitlab.com/org/repo/-/merge_requests/7,")).toBe("https://gitlab.com/org/repo/-/merge_requests/7");
    expect(extractPrUrl("No PR link here https://example.com/docs")).toBeNull();
    expect(extractPrUrl("javascript:alert(1)/pull/1")).toBeNull();
    expect(extractAnyHttpUrl("PR created: https://example.com/custom/123!")).toBe("https://example.com/custom/123");
  });

  test("uses custom prCommand when configured and passes HERALD_* env", async () => {
    let seenCmd: string[] = [];
    let seenEnv: Record<string, string> = {};
    const res = await createOrFindPullRequest({
      project: {
        slug: "demo",
        name: "demo",
        paths: ["/tmp/repo"],
        defaultBranch: "main",
        skillsRepo: "read",
        prMode: "draft",
        prCommand: "echo https://github.com/org/repo/pull/99",
      },
      task: makeTask(),
      worktreePath: "/tmp/ws",
      branchName: "herald/t_pr001",
      summary: "All tests pass",
      env: { PATH: "/usr/bin" },
      secrets: ["secret-tok"],
      runCommand: async (cmd, opts) => {
        seenCmd = cmd;
        seenEnv = opts.env;
        return { exitCode: 0, stdout: "https://github.com/org/repo/pull/99\n", stderr: "" };
      },
    });
    expect(res.url).toBe("https://github.com/org/repo/pull/99");
    expect(seenCmd).toEqual(["sh", "-c", "echo https://github.com/org/repo/pull/99"]);
    expect(seenEnv.HERALD_TASK_ID).toBe("t_pr001");
    expect(seenEnv.HERALD_BRANCH).toBe("herald/t_pr001");
    expect(seenEnv.HERALD_PR_MODE).toBe("draft");
  });

  test("falls back to gh pr view when PR already exists", async () => {
    const calls: string[][] = [];
    const res = await createOrFindPullRequest({
      project: {
        slug: "demo",
        name: "demo",
        paths: ["/tmp/repo"],
        defaultBranch: "main",
        skillsRepo: "read",
        prMode: "ready",
      },
      task: makeTask(),
      worktreePath: "/tmp/ws",
      branchName: "herald/t_pr001",
      summary: "summary",
      env: {},
      secrets: [],
      runCommand: async (cmd) => {
        calls.push(cmd);
        if (cmd[2] === "create") {
          return { exitCode: 1, stdout: "", stderr: "a pull request for branch already exists" };
        }
        return { exitCode: 0, stdout: "https://github.com/org/repo/pull/101\n", stderr: "" };
      },
    });
    expect(res.url).toBe("https://github.com/org/repo/pull/101");
    expect(calls.length).toBe(2);
    expect(calls[0]?.includes("--draft")).toBe(false);
    expect(calls[1]?.slice(0, 4)).toEqual(["gh", "pr", "view", "herald/t_pr001"]);
  });

  test("redacts secrets and never throws on command failure", async () => {
    const res = await createOrFindPullRequest({
      project: {
        slug: "demo",
        name: "demo",
        paths: ["/tmp/repo"],
        defaultBranch: "main",
        skillsRepo: "read",
        prMode: "draft",
      },
      task: makeTask(),
      worktreePath: "/tmp/ws",
      branchName: "herald/t_pr001",
      summary: "summary",
      env: {},
      secrets: ["SUPER_SECRET_123"],
      runCommand: async () => ({ exitCode: 1, stdout: "", stderr: "auth failed: SUPER_SECRET_123" }),
    });
    expect(res.url).toBeNull();
    expect(res.warning).toBeDefined();
    expect(res.warning).not.toContain("SUPER_SECRET_123");
  });
});
