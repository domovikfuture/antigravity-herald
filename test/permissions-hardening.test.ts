// Adversarial hardening tests for the permission policy engine (Task 10):
// symlink escapes, `git -C` / `cd` targets, shell-quoting evasions of the
// deny/ask patterns, unknown tool shapes, and secret leakage in previews.

import { afterEach, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, symlinkSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import type { GuardrailsConfig } from "../src/config";
import {
  evaluatePermissionRequest,
  extractPaths,
  extractRelativeCommandTargets,
  formatPermissionPreview,
  isPathInsideWorkspace,
  normalizeForPatterns,
  type PermissionEvalInput,
} from "../src/acp/permissions";

const guardrails: GuardrailsConfig = {
  mode: "workspace",
  sandbox: "off",
  autoAllowReadInsideWorkspace: true,
  autoAllowSafeTools: ["read_file", "grep_search", "find_by_name"],
  allowedReadPaths: [],
  allowCommandPatterns: [],
  mcpPolicy: {},
  requireApprovalPatterns: ["git\\s+push.*\\b(main|master)\\b", "DROP\\s+(TABLE|DATABASE)"],
  denyPatterns: ["--no-verify", "git\\s+push\\s+.*--force"],
  supervisor: { timeoutSec: 20 },
};

function shell(command: string, extra: Partial<PermissionEvalInput> = {}): PermissionEvalInput {
  return {
    toolCallId: "call-1",
    toolName: "run_command",
    toolKind: "execute",
    title: `Running: ${command}`,
    rawInput: { CommandLine: command },
    ...extra,
  };
}

const WORKSPACE = "/work/repo";
const CTX = { workspaceRoot: WORKSPACE };

const tempDirs: string[] = [];
afterEach(() => {
  for (const dir of tempDirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function tempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

// ---------------------------------------------------------------------------
// Filesystem-aware boundary
// ---------------------------------------------------------------------------

describe("isPathInsideWorkspace — symlinks and canonical paths", () => {
  test("a symlink inside the worktree that points outside it is reported as outside", () => {
    const base = tempDir("herald-perm-");
    const worktree = join(base, "wt");
    const outside = join(base, "outside");
    mkdirSync(worktree);
    mkdirSync(outside);
    symlinkSync(outside, join(worktree, "escape"), "dir");
    // Pre-existing pure-string semantics still hold for the link's own path text.
    expect(isPathInsideWorkspace(join(worktree, "escape"), worktree)).toBe(false);
    expect(isPathInsideWorkspace(join(worktree, "escape", "secret.txt"), worktree)).toBe(false);
    expect(isPathInsideWorkspace(join(worktree, "src", "a.ts"), worktree)).toBe(true);
  });

  test("a worktree reached through a symlinked directory does not produce spurious 'outside'", () => {
    const base = tempDir("herald-perm-");
    const real = join(base, "real-wt");
    mkdirSync(real);
    const link = join(base, "linked-wt");
    symlinkSync(real, link, "dir");
    // Root given through the link, path reported canonicalised (what the real agent does).
    expect(isPathInsideWorkspace(join(real, "src", "a.ts"), link)).toBe(true);
    expect(isPathInsideWorkspace(join(real, "src", "a.ts"), real)).toBe(true);
    expect(isPathInsideWorkspace(join(base, "other", "a.ts"), link)).toBe(false);
  });

  test("a to-be-created file under an existing symlinked worktree dir stays inside", () => {
    const base = tempDir("herald-perm-");
    const real = join(base, "real-wt");
    mkdirSync(join(real, "src"), { recursive: true });
    const link = join(base, "linked-wt");
    symlinkSync(real, link, "dir");
    expect(isPathInsideWorkspace(join(link, "src", "new-file.ts"), real)).toBe(true);
  });

  test("edit through an escaping symlink asks, even when the link target does not exist yet", () => {
    const base = tempDir("herald-perm-");
    const worktree = join(base, "wt");
    const outside = join(base, "outside");
    mkdirSync(worktree);
    mkdirSync(outside);
    symlinkSync(outside, join(worktree, "escape"), "dir");
    const result = evaluatePermissionRequest(
      {
        toolCallId: "c",
        toolName: "replace_file_content",
        toolKind: "edit",
        rawInput: { targetFile: join(worktree, "escape", "new.txt") },
        paths: [join(worktree, "escape", "new.txt")],
      },
      guardrails,
      { workspaceRoot: worktree },
    );
    expect(result.decision).toBe("ask");
    expect(result.reason).toContain("Path outside workspace");
  });

  test("a DANGLING symlink inside the worktree (missing outside target) is still outside", () => {
    const base = tempDir("herald-perm-");
    const worktree = join(base, "wt");
    mkdirSync(worktree);
    const missingOutside = join(base, "not-created-yet");
    symlinkSync(missingOutside, join(worktree, "dangling"), "dir");
    symlinkSync(join("..", "not-created-yet"), join(worktree, "dangling-rel"), "dir");
    expect(isPathInsideWorkspace(join(worktree, "dangling"), worktree)).toBe(false);
    expect(isPathInsideWorkspace(join(worktree, "dangling", "new.txt"), worktree)).toBe(false);
    expect(isPathInsideWorkspace(join(worktree, "dangling-rel", "new.txt"), worktree)).toBe(false);
    // A dangling symlink whose target is INSIDE the worktree stays inside.
    symlinkSync(join(worktree, "missing-dir"), join(worktree, "dangling-inside"), "dir");
    expect(isPathInsideWorkspace(join(worktree, "dangling-inside", "new.txt"), worktree)).toBe(true);
    // A symlink loop terminates (bounded hops) and never throws.
    symlinkSync(join(worktree, "loop"), join(worktree, "loop"), "dir");
    expect(() => isPathInsideWorkspace(join(worktree, "loop", "x"), worktree)).not.toThrow();
    expect(evaluatePermissionRequest(
      { toolCallId: "c", toolName: "write_file", toolKind: "edit", paths: [join(worktree, "dangling", "new.txt")] },
      guardrails,
      { workspaceRoot: worktree },
    ).decision).toBe("ask");
  });

  test("a `..` PREFIX alone is not an escape: a sibling named `..notes` inside the worktree stays inside", () => {
    const worktree = tempDir("herald-perm-dotdot-");
    // Non-existent paths canonicalise through the deepest existing ancestor.
    expect(isPathInsideWorkspace(join(worktree, "..notes"), worktree)).toBe(true);
    expect(isPathInsideWorkspace(join(worktree, "..notes", "x.txt"), worktree)).toBe(true);
    // The parent directory and a real sibling stay outside.
    expect(isPathInsideWorkspace(join(worktree, ".."), worktree)).toBe(false);
    expect(isPathInsideWorkspace(join(worktree, "..", "elsewhere"), worktree)).toBe(false);
    // And through the policy: reading such a path is a safe in-workspace read.
    expect(
      evaluatePermissionRequest(
        { toolCallId: "c", toolName: "read_file", toolKind: "read", paths: [join(worktree, "..notes", "x.txt")] },
        guardrails,
        { workspaceRoot: worktree },
      ).decision,
    ).toBe("allow");
  });
});

// ---------------------------------------------------------------------------
// Directory-target hardening
// ---------------------------------------------------------------------------

describe("evaluatePermissionRequest — git -C / cd directory targets", () => {
  test("git -C <absolute outside> asks", () => {
    const result = evaluatePermissionRequest(shell("git -C /other/repo log"), guardrails, CTX);
    expect(result.decision).toBe("ask");
    expect(result.reason).toContain("/other/repo");
  });

  test("git -C <inside> is allowed", () => {
    const result = evaluatePermissionRequest(shell(`git -C ${WORKSPACE}/packages/api log`), guardrails, CTX);
    expect(result.decision).toBe("allow");
  });

  test("git -C ../.. and git -C ~ ask (resolved against the agent's cwd)", () => {
    expect(evaluatePermissionRequest(shell("git -C ../.. status"), guardrails, CTX).decision).toBe("ask");
    expect(evaluatePermissionRequest(shell("git -C ~/other-repo status"), guardrails, CTX).decision).toBe("ask");
    expect(evaluatePermissionRequest(shell("git -C ~ status"), guardrails, CTX).decision).toBe("ask");
    expect(evaluatePermissionRequest(shell(`git -C ${WORKSPACE}/../repo status`), guardrails, CTX).decision).toBe("allow");
  });

  test("git -C . and in-worktree relative targets are allowed", () => {
    expect(evaluatePermissionRequest(shell("git -C . status"), guardrails, CTX).decision).toBe("allow");
    expect(evaluatePermissionRequest(shell("git -C packages/api status"), guardrails, CTX).decision).toBe("allow");
  });

  test("quoted and --git-dir / --work-tree / cd variants are recognised", () => {
    const targets = extractRelativeCommandTargets(
      shell(`git -C "../other repo" status && cd ~ && git --git-dir=../../.git --work-tree='..' log`),
    );
    expect(targets).toEqual(["../other repo", "~", "../../.git", ".."]);
    expect(evaluatePermissionRequest(shell(`cd ~ && rm -rf .cache`), guardrails, CTX).decision).toBe("ask");
    expect(evaluatePermissionRequest(shell(`cd ${WORKSPACE}/tmp && ls`), guardrails, CTX).decision).toBe("allow");
  });

  test("a tool with no kind but a command field still respects the boundary", () => {
    const result = evaluatePermissionRequest(
      shell("rm -rf /Users/someone/Downloads/*", { toolKind: null, toolName: "custom_tool" }),
      guardrails,
      CTX,
    );
    expect(result.decision).toBe("ask");
  });

  test("non-filesystem kinds (fetch/think) are not boundary-checked", () => {
    const result = evaluatePermissionRequest(
      {
        toolCallId: "c",
        toolName: "web_fetch",
        toolKind: "fetch",
        rawInput: { url: "https://example.com/some/path" },
      },
      guardrails,
      CTX,
    );
    expect(result.decision).toBe("allow");
  });

  test("no workspaceRoot in context keeps the hub behaviour (no boundary check)", () => {
    expect(evaluatePermissionRequest(shell("git -C /other/repo log"), guardrails, {}).decision).toBe("allow");
  });
});

// ---------------------------------------------------------------------------
// Shell-quoting evasions of deny / ask patterns
// ---------------------------------------------------------------------------

describe("evaluatePermissionRequest — subshell, eval and quoting evasions", () => {
  const denyCases: Array<[string, string]> = [
    ["sh -c 'git push --force origin feature'", "--force"],
    ['bash -c "git push --force origin feature"', "--force"],
    ["$(git push --force origin feature)", "--force"],
    ["`git push --force origin feature`", "--force"],
    ["git commit --no-verify && git push", "--no-verify"],
    ['git commit "--no-verify"', "--no-verify"],
    ["git push --f''orce origin feature", "--force"],
    ['git push --f"orce" origin feature', "--force"],
    ["git push --f\\orce origin feature", "--force"],
    ["git push --\\\nforce origin feature", "--force"],
    ["eval 'git push --force'", "--force"],
    ["xargs -I{} sh -c 'git push --force {}'", "--force"],
    ["GIT    PUSH   --FORCE origin feature", "--force"],
  ];
  test("deny patterns survive subshell / eval / quoting wrappers", () => {
    for (const [command, pattern] of denyCases) {
      const result = evaluatePermissionRequest(shell(command), guardrails, CTX);
      expect(result.decision).toBe("deny");
      expect(result.reason).toContain(pattern);
    }
  });

  const askCases = [
    "sh -c 'git push origin main'",
    "$(git push origin master)",
    "`git push origin main`",
    'git "push" origin main',
    "git 'push' origin main",
    "git push origin m''ain",
    "bash -c \"cd repo && git push origin main\"",
  ];
  test("ask patterns survive subshell / eval / quoting wrappers", () => {
    for (const command of askCases) {
      const result = evaluatePermissionRequest(shell(command), guardrails, CTX);
      expect(result.decision).toBe("ask");
      expect(result.reason).toContain("git");
    }
  });

  test("benign commands with quotes stay allowed (no new false positives)", () => {
    for (const command of [
      'echo "hello world"',
      "git commit -m 'fix: nothing dangerous'",
      'bun test --test-name-pattern "push"',
      "git status",
    ]) {
      expect(evaluatePermissionRequest(shell(command), guardrails, CTX).decision).toBe("allow");
    }
  });

  test("normalizeForPatterns only removes shell-equivalent noise", () => {
    expect(normalizeForPatterns('git push --f""orce')).toBe("git push --force");
    expect(normalizeForPatterns("git push --f'orce'")).toBe("git push --force");
    expect(normalizeForPatterns("git push --f\\\\orce")).toBe("git push --force");
    expect(normalizeForPatterns("git push --\\\\\\nforce")).toBe("git push --force");
    expect(normalizeForPatterns("git status")).toBe("git status");
  });
});

// ---------------------------------------------------------------------------
// Secret leakage
// ---------------------------------------------------------------------------

describe("formatPermissionPreview — secrets never leak", () => {
  test("a secret containing JSON-escaped characters is redacted", () => {
    const secret = 'p@ss"word\\with\nnewline';
    const preview = formatPermissionPreview(
      {
        toolCallId: "c",
        toolName: "run_command",
        toolKind: "execute",
        title: `Running: export TOKEN=${secret}`,
        rawInput: { command: `curl -H "X-Token: ${secret}" https://example.com`, nested: { token: [secret] } },
        paths: [`/tmp/${secret}`],
      },
      [secret],
    );
    expect(preview).toContain("[REDACTED]");
    expect(preview).not.toContain(secret);
    // Nor any escaped/serialised variant of it.
    for (const variant of [JSON.stringify(secret).slice(1, -1), secret.replace(/\n/g, "\\n"), 'p@ss\\"word']) {
      expect(preview).not.toContain(variant);
    }
    expect(preview).toContain("X-Token: [REDACTED]");
  });

  test("the policy reason names the offending path (the runner redacts it before display)", () => {
    const secret = "sk-live-abcdef123456";
    const result = evaluatePermissionRequest(
      shell(`cat /outside/${secret}/file`, { title: `Read ${secret}` }),
      guardrails,
      CTX,
    );
    expect(result.decision).toBe("ask");
    expect(result.reason).toContain("/outside/");
    expect(result.matchedPattern).toBeUndefined();
  });

  test("circular rawInput with a secret is handled and redacted", () => {
    const secret = "hunter2-secret";
    const input: Record<string, unknown> = { command: `echo ${secret}` };
    input.self = input;
    const preview = formatPermissionPreview(
      { toolCallId: "c", toolName: "run_command", toolKind: "execute", title: "x", rawInput: input },
      [secret],
    );
    expect(preview).not.toContain(secret);
    expect(preview).toContain("[circular]");
  });
});

// ---------------------------------------------------------------------------
// Pure helpers
// ---------------------------------------------------------------------------

describe("extractRelativeCommandTargets / resolveCommandTarget", () => {
  test("extractPaths no longer mistakes relative paths, ../segments or URLs for absolute paths", () => {
    expect(extractPaths({ rawInput: { command: "cat src/index.ts" } })).toEqual([]);
    expect(extractPaths({ rawInput: { command: "ls ../x && npm run build --dir packages/api" } })).toEqual([]);
    expect(extractPaths({ rawInput: { command: "curl https://example.com/some/path" } })).toEqual([]);
    expect(extractPaths({ rawInput: { command: "cat /etc/hosts ./x ../../y" } })).toEqual(["/etc/hosts"]);
    // The bare root (`cd /`) is an absolute path outside every worktree.
    expect(extractPaths({ rawInput: { command: "cd / && ls" } })).toEqual(["/"]);
    expect(extractPaths({ rawInput: { command: "curl https://example.com/" } })).toEqual([]);
    expect(evaluatePermissionRequest(shell("cd / && rm -rf tmp"), guardrails, CTX).decision).toBe("ask");
  });

  test("extractPaths still catches hidden absolute paths ($IFS) and home-relative paths", () => {
    expect(extractPaths({ rawInput: { command: "cat$IFS/etc/passwd" } })).toEqual(["/etc/passwd"]);
    expect(extractPaths({ rawInput: { command: "cat ${IFS}/etc/passwd" } })).toEqual(["/etc/passwd"]);
    expect(extractPaths({ rawInput: { command: "cat ~/secrets.txt" } })).toEqual(["~/secrets.txt"]);
    expect(extractPaths({ rawInput: { command: "cat ~other/secrets.txt" } })).toEqual(["~other/secrets.txt"]);
    const result = evaluatePermissionRequest(shell("cat ~/secrets.txt"), guardrails, CTX);
    expect(result.decision).toBe("ask");
    expect(evaluatePermissionRequest(shell("cat $HOME/secrets.txt"), guardrails, CTX).decision).toBe("ask");
  });

  test("absolute targets are left to extractPaths; relative ones are returned in order without duplicates", () => {
    expect(extractRelativeCommandTargets(shell("git -C /abs/repo log"))).toEqual([]);
    expect(extractRelativeCommandTargets(shell("git -C .. log && git -C .. diff"))).toEqual([".."]);
    expect(extractRelativeCommandTargets(shell("cd - && ls"))).toEqual([]);
    expect(extractRelativeCommandTargets(shell("echo cd .. is a shell builtin"))).toEqual([".."]);
    expect(extractRelativeCommandTargets({ rawInput: ["git", "-C", "../x", "log"] })).toEqual(["../x"]);
    expect(extractRelativeCommandTargets({ rawInput: undefined })).toEqual([]);
  });

  test("~ expands against homedir()", () => {
    const home = homedir();
    const result = evaluatePermissionRequest(shell("git -C ~/repo log"), guardrails, {
      workspaceRoot: join(home, "work"),
    });
    // ~/repo is a sibling of ~/work → outside.
    expect(result.decision).toBe("ask");
    const inside = evaluatePermissionRequest(shell("git -C ~/work/sub log"), guardrails, {
      workspaceRoot: join(home, "work"),
    });
    expect(inside.decision).toBe("allow");
  });

  test("v0.5.2 path extraction fixes: /dev/null sink, Unicode paths, Next.js relative routes, content stripping", () => {
    // 1. Safe virtual device sink /dev/null never triggers Path outside workspace,
    //    while deny/ask patterns and mkfs /dev/null still see it.
    expect(
      evaluatePermissionRequest(shell('git grep -n "permanent" next.config.* 2>/dev/null || true'), guardrails, CTX),
    ).toMatchObject({ decision: "allow" });
    expect(
      evaluatePermissionRequest(shell("echo hi >/dev/null && cat </dev/null"), guardrails, CTX),
    ).toMatchObject({ decision: "allow" });
    expect(
      evaluatePermissionRequest(
        shell("mkfs /dev/null"),
        { ...guardrails, requireApprovalPatterns: ["\\bmkfs\\b"] },
        CTX,
      ),
    ).toMatchObject({ decision: "ask" });

    // 2. Unicode (Cyrillic) folder path stays one intact path and resolves inside workspace.
    const cyrillicRoot = "/Users/example/Desktop/Работа/repo/.worktrees/t_1";
    const cyrillicFile = `${cyrillicRoot}/next.config.mjs`;
    expect(extractPaths({ toolName: "edit_file", rawInput: { Path: cyrillicFile } })).toEqual([cyrillicFile]);
    expect(
      evaluatePermissionRequest(
        {
          toolName: "edit_file",
          toolKind: "edit",
          rawInput: {
            Path: cyrillicFile,
            Target: "source: '/temporary-numbers/united-states'",
            Replacement: "source: '/en/temporary-numbers/italy', destination: '/temporary-numbers'",
          },
        },
        guardrails,
        { workspaceRoot: cyrillicRoot },
      ),
    ).toMatchObject({ decision: "allow" });

    // 3. Move/copy tools without an explicit file-path key still scan `target`.
    expect(
      extractPaths({
        toolName: "move_file",
        toolKind: "move",
        rawInput: { source: "/work/a", target: "/etc/b" },
      }),
    ).toEqual(["/work/a", "/etc/b"]);

    // 4. Next.js App Router relative segments are skipped, while dynamic command substitution is still caught.
    expect(
      extractPaths(
        shell('git grep -i -n "italy" app/\\[locale\\]/\\(auth-verification\\)/\\(for-unauthorized\\)/temporary-numbers/ 2>/dev/null || true'),
      ),
    ).toEqual(["/dev/null"]);
    expect(extractPaths(shell("cat $(echo /tmp)/etc/passwd"))).toContain("/etc/passwd");
    expect(extractPaths(shell("cat $HOME/secret"))).toContain("/secret");
    expect(extractPaths(shell("foo=/etc/passwd"))).toContain("/etc/passwd");
    expect(extractPaths(shell("cat 2>/etc/passwd"))).toContain("/etc/passwd");

    // 5. Shell toolSummary labels do not introduce false-positive paths, while command args still do.
    expect(
      extractPaths({
        toolName: "run_command",
        toolKind: "execute",
        rawInput: { CommandLine: "git status", toolSummary: "Check /etc/fake label" },
      }),
    ).toEqual([]);
    expect(
      extractPaths({
        toolName: "run_command",
        toolKind: "execute",
        rawInput: { CommandLine: "cat /etc/passwd", toolSummary: "Read file" },
      }),
    ).toEqual(["/etc/passwd"]);
  });

  test("v0.5.3 path scan ignores herald task prose flags and benign nvm PATH exports (fail-closed)", () => {
    // 1. Prose flags on `herald task block` do not trigger false-positive paths.
    expect(
      extractPaths(shell('herald task block t_123 --question "Repo missing in ~/Desktop/Работа/ — please clone"')),
    ).toEqual([]);
    expect(
      evaluatePermissionRequest(
        shell('herald task block t_123 --question "Repo missing in ~/Desktop/Работа/ — please clone"'),
        guardrails,
        CTX,
      ),
    ).toMatchObject({ decision: "allow" });

    // 2. Command substitution inside prose flags is STILL scanned.
    expect(
      extractPaths(shell('herald task block t_123 --question "$(cat /etc/passwd)"')),
    ).toContain("/etc/passwd");

    // 3. Benign nvm PATH export is skipped, while real ~/.nvm file reads are STILL caught.
    expect(
      extractPaths(shell('export PATH="$HOME/.nvm/versions/node/v24.22.2/bin:$PATH" && node -v')),
    ).toEqual([]);
    expect(
      extractPaths(shell("cat ~/.nvm/versions/node/v24.22.2/bin/node")),
    ).toEqual(["~/.nvm/versions/node/v24.22.2/bin/node"]);
  });
});
