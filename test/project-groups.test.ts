import { afterAll, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import {
  evaluatePermissionRequest,
  evaluateReadOnlyPermission,
  isSupervisorEligible,
  resolveProjectGroupScope,
  type PermissionEvalInput,
} from "../src/acp/permissions";
import type { AgentRunner, AgyAcpRunner, AgyAcpRunnerOptions, StartSessionOptions, StartSessionResult } from "../src/acp/runner";
import { appConfigSchema, type GuardrailsConfig } from "../src/config";
import { runCli, type CliIO } from "../src/cli";
import { runDaemon } from "../src/daemon";
import { openDatabase } from "../src/db";
import { buildHubSystemPrompt } from "../src/hub/prompt";
import { createTask } from "../src/kanban/state";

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

function git(cwd: string, args: string[]): void {
  const res = Bun.spawnSync(["git", ...args], {
    cwd,
    stdout: "pipe",
    stderr: "pipe",
    env: {
      ...process.env,
      GIT_AUTHOR_NAME: "Test",
      GIT_AUTHOR_EMAIL: "test@example.com",
      GIT_COMMITTER_NAME: "Test",
      GIT_COMMITTER_EMAIL: "test@example.com",
    },
  });
  if (res.exitCode !== 0) {
    throw new Error(`git ${args.join(" ")} failed in ${cwd}: ${res.stderr.toString()}`);
  }
}

function initGitRepo(dir: string, branch = "main", withCommit = true): void {
  mkdirSync(dir, { recursive: true });
  git(dir, ["init", "-q", "-b", branch]);
  if (withCommit) {
    writeFileSync(join(dir, "README.md"), `# ${branch}\n`);
    git(dir, ["add", "README.md"]);
    git(dir, ["commit", "-q", "-m", "chore: init"]);
  }
}

interface FakeIO extends CliIO {
  out(): string;
  err(): string;
}

function makeIO(overrides: Partial<CliIO> = {}): FakeIO {
  const outChunks: string[] = [];
  const errChunks: string[] = [];
  const stream = (chunks: string[]): NodeJS.WriteStream =>
    ({
      write: (chunk: string | Uint8Array): boolean => {
        chunks.push(String(chunk));
        return true;
      },
      columns: 200,
    }) as unknown as NodeJS.WriteStream;

  const io: FakeIO = {
    stdin: process.stdin,
    stdout: stream(outChunks),
    stderr: stream(errChunks),
    env: { HOME: makeTempDir("herald-grp-oshome-") },
    isTTY: false,
    uid: 501,
    bunPath: "/fake/bun",
    cliScriptPath: "/fake/herald/src/cli.ts",
    out: () => outChunks.join(""),
    err: () => errChunks.join(""),
  };
  Object.assign(io, overrides);
  return io;
}

function writeConfig(home: string, extra: Record<string, unknown> = {}): void {
  mkdirSync(home, { recursive: true });
  writeFileSync(
    join(home, "config.json"),
    JSON.stringify({ profile: "default", wsPort: 47310, projects: [], ...extra }),
  );
}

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

function shellInput(cmd: string): PermissionEvalInput {
  return {
    toolCallId: "call-shell",
    toolName: "run_shell_command",
    toolKind: "execute",
    title: cmd,
    rawInput: { command: cmd },
  };
}

// ---------------------------------------------------------------------------
// resolveProjectGroupScope & group-aware permission evaluation
// ---------------------------------------------------------------------------

describe("project group permission scope", () => {
  test("resolveProjectGroupScope includes sibling roots and shared umbrella parent, excluding unrelated projects", () => {
    const umbrella = makeTempDir("herald-umb-scope-");
    const backend = join(umbrella, "backend");
    const frontend = join(umbrella, "frontend");
    const admin = join(umbrella, "admin");
    const other = makeTempDir("herald-other-proj-");
    mkdirSync(backend);
    mkdirSync(frontend);
    mkdirSync(admin);

    const projects = [
      { slug: "app-backend", paths: [backend], group: "app" },
      { slug: "app-frontend", paths: [frontend], group: "app" },
      { slug: "app-admin", paths: [admin], group: "app" },
      { slug: "other", paths: [other], group: "different" },
      { slug: "solo", paths: [join(other, "solo")] },
    ];

    const scope = resolveProjectGroupScope(projects[0]!, projects);
    expect(scope.siblingPaths).toEqual([frontend, admin]);
    expect(scope.umbrellaParent).toBe(umbrella);
    expect(scope.allowedReadPaths).toEqual([frontend, admin, umbrella]);

    // Ungrouped project receives an empty scope.
    expect(resolveProjectGroupScope(projects[4]!, projects)).toEqual({
      siblingPaths: [],
      umbrellaParent: null,
      allowedReadPaths: [],
    });

    // Solo project in a group has no siblings, so parent is not exposed.
    expect(resolveProjectGroupScope(projects[3]!, projects)).toEqual({
      siblingPaths: [],
      umbrellaParent: null,
      allowedReadPaths: [],
    });
  });

  test("resolveProjectGroupScope never exposes broad roots (/tmp, homedir, /) as umbrellaParent", () => {
    const home = homedir();
    const homeProjects = [
      { slug: "a", paths: [join(home, "repo-a")], group: "g" },
      { slug: "b", paths: [join(home, "repo-b")], group: "g" },
    ];
    const homeScope = resolveProjectGroupScope(homeProjects[0]!, homeProjects);
    expect(homeScope.siblingPaths).toEqual([join(home, "repo-b")]);
    expect(homeScope.umbrellaParent).toBeNull();
    expect(homeScope.allowedReadPaths).toEqual([join(home, "repo-b")]);

    const tmpProjects = [
      { slug: "a", paths: ["/tmp/grp-a"], group: "g" },
      { slug: "b", paths: ["/tmp/grp-b"], group: "g" },
    ];
    const tmpScope = resolveProjectGroupScope(tmpProjects[0]!, tmpProjects);
    expect(tmpScope.siblingPaths).toEqual(["/tmp/grp-b"]);
    expect(tmpScope.umbrellaParent).toBeNull();
  });

  test("workspace mode allows read-only access to sibling repos and umbrella docs while blocking writes, shell, symlinks, and secrets", () => {
    const umbrella = makeTempDir("herald-grp-perm-");
    const backend = join(umbrella, "backend");
    const worktree = join(backend, ".worktrees", "t_1");
    const frontend = join(umbrella, "frontend");
    const docs = join(umbrella, "docs");
    const unrelated = makeTempDir("herald-grp-unrelated-");
    const hubHome = makeTempDir("herald-grp-hub-");

    mkdirSync(worktree, { recursive: true });
    mkdirSync(join(frontend, "src"), { recursive: true });
    mkdirSync(docs, { recursive: true });
    writeFileSync(join(frontend, "src", "App.tsx"), "export {};\n");
    writeFileSync(join(frontend, ".env"), "SECRET=1\n");
    writeFileSync(join(frontend, ".env.example"), "SECRET=\n");
    writeFileSync(join(umbrella, ".env"), "ROOT_SECRET=1\n");
    writeFileSync(join(docs, "spec.md"), "# Spec\n");
    writeFileSync(join(unrelated, "file.ts"), "export {};\n");
    symlinkSync("/etc/hosts", join(frontend, "escape-link"));

    const scope = resolveProjectGroupScope(
      { slug: "app-backend", paths: [backend], group: "app" },
      [
        { slug: "app-backend", paths: [backend], group: "app" },
        { slug: "app-frontend", paths: [frontend], group: "app" },
        { slug: "unrelated", paths: [unrelated] },
      ],
    );

    const ctx = {
      workspaceRoot: worktree,
      projectPaths: [backend, frontend, unrelated],
      groupReadPaths: scope.allowedReadPaths,
      hubHomeDir: hubHome,
    };

    // Sibling repo and umbrella parent docs are readable.
    expect(
      evaluatePermissionRequest(
        { toolName: "read_file", toolKind: "read", paths: [join(frontend, "src", "App.tsx")] },
        baseGuardrails,
        ctx,
      ).decision,
    ).toBe("allow");
    expect(
      evaluatePermissionRequest(
        { toolName: "grep_search", toolKind: "search", paths: [join(docs, "spec.md")] },
        baseGuardrails,
        ctx,
      ).decision,
    ).toBe("allow");

    // Safe .env.example template stays readable.
    expect(
      evaluatePermissionRequest(
        { toolName: "read_file", toolKind: "read", paths: [join(frontend, ".env.example")] },
        baseGuardrails,
        ctx,
      ).decision,
    ).toBe("allow");

    // Hard-floor secret files in sibling repo or umbrella parent still require approval.
    for (const secretFile of [join(frontend, ".env"), join(umbrella, ".env")]) {
      const res = evaluatePermissionRequest(
        { toolName: "read_file", toolKind: "read", paths: [secretFile] },
        baseGuardrails,
        ctx,
      );
      expect(res.decision).toBe("ask");
      expect(res.matchedPattern).toBe("hard-floor:env-file");
    }

    // Symlink escaping sibling repo is rejected.
    expect(
      evaluatePermissionRequest(
        { toolName: "read_file", toolKind: "read", paths: [join(frontend, "escape-link")] },
        baseGuardrails,
        ctx,
      ).decision,
    ).toBe("ask");

    // Unrelated project outside group still asks in workspace mode.
    expect(
      evaluatePermissionRequest(
        { toolName: "read_file", toolKind: "read", paths: [join(unrelated, "file.ts")] },
        baseGuardrails,
        ctx,
      ).decision,
    ).toBe("ask");

    // Writes and shell commands targeting sibling repo or umbrella parent still ask in workspace mode.
    expect(
      evaluatePermissionRequest(
        { toolName: "edit_file", toolKind: "edit", paths: [join(frontend, "src", "App.tsx")] },
        baseGuardrails,
        ctx,
      ).decision,
    ).toBe("ask");
    expect(
      evaluatePermissionRequest(
        { toolName: "write_file", toolKind: "other", paths: [join(docs, "spec.md")] },
        baseGuardrails,
        ctx,
      ).decision,
    ).toBe("ask");
    expect(
      evaluatePermissionRequest(shellInput(`cat ${join(docs, "spec.md")}`), baseGuardrails, ctx).decision,
    ).toBe("ask");
  });

  test("auto mode fast-paths sibling repos and umbrella inspection while preserving read-only umbrella writes and hard-floor secrets", () => {
    // Use non-tmpdir paths so isPathInsideAutoScratch() does not mask umbrella boundary checks.
    const umbrella = "/opt/herald-grp-auto-umb";
    const backend = join(umbrella, "backend");
    const worktree = join(backend, ".worktrees", "t_2");
    const frontend = join(umbrella, "frontend");
    const docs = join(umbrella, "docs");
    const hubHome = "/opt/herald-grp-auto-hub";

    const scope = resolveProjectGroupScope(
      { slug: "app-backend", paths: [backend], group: "app" },
      [
        { slug: "app-backend", paths: [backend], group: "app" },
        { slug: "app-frontend", paths: [frontend], group: "app" },
      ],
    );

    const ctx = {
      workspaceRoot: worktree,
      projectPaths: [backend, frontend],
      groupReadPaths: scope.allowedReadPaths,
      hubHomeDir: hubHome,
    };

    // Fast-path reads and local dev inspection commands across sibling repo and umbrella docs.
    expect(
      evaluatePermissionRequest(
        { toolName: "read_file", toolKind: "read", paths: [join(docs, "spec.md")] },
        autoGuardrails,
        ctx,
      ).decision,
    ).toBe("allow");
    expect(
      evaluatePermissionRequest(shellInput(`cat ${join(docs, "spec.md")}`), autoGuardrails, ctx).decision,
    ).toBe("allow");
    expect(
      evaluatePermissionRequest(shellInput(`git -C ${frontend} status`), autoGuardrails, ctx).decision,
    ).toBe("allow");

    // Editing a sibling project root is allowed in auto mode (part of projectPaths).
    expect(
      evaluatePermissionRequest(
        { toolName: "edit_file", toolKind: "edit", paths: [join(frontend, "src", "App.tsx")] },
        autoGuardrails,
        ctx,
      ).decision,
    ).toBe("allow");

    // Direct file-write on the umbrella parent (outside sibling project roots) still asks.
    expect(
      evaluatePermissionRequest(
        { toolName: "edit_file", toolKind: "edit", paths: [join(docs, "spec.md")] },
        autoGuardrails,
        ctx,
      ).decision,
    ).toBe("ask");

    // Hard-floor secret protections remain non-delegable to AI supervisor.
    for (const input of [
      { toolName: "read_file", toolKind: "read", paths: [join(frontend, ".env")] } as PermissionEvalInput,
      { toolName: "read_file", toolKind: "read", paths: [join(umbrella, ".env.local")] } as PermissionEvalInput,
      shellInput(`cat ${join(umbrella, ".env.local")}`),
      { toolName: "read_file", toolKind: "read", paths: [join(hubHome, "daemon.token")] } as PermissionEvalInput,
    ]) {
      const res = evaluatePermissionRequest(input, autoGuardrails, ctx);
      expect(res.decision).toBe("ask");
      expect(isSupervisorEligible(input, res, autoGuardrails, ctx)).toBe(false);
    }
  });

  test("evaluateReadOnlyPermission (judge) allows groupReadPaths reads but denies secrets, writes, and shell", () => {
    const umbrella = makeTempDir("herald-grp-judge-");
    const backend = join(umbrella, "backend");
    const worktree = join(backend, ".worktrees", "t_3");
    const frontend = join(umbrella, "frontend");
    const docs = join(umbrella, "docs");
    mkdirSync(worktree, { recursive: true });
    mkdirSync(frontend, { recursive: true });
    mkdirSync(docs, { recursive: true });

    const ctx = {
      workspaceRoot: worktree,
      groupReadPaths: [frontend, umbrella],
    };

    expect(
      evaluateReadOnlyPermission(
        { toolName: "read_file", toolKind: "read", paths: [join(frontend, "api.ts")] },
        baseGuardrails,
        ctx,
      ).decision,
    ).toBe("allow");
    expect(
      evaluateReadOnlyPermission(
        { toolName: "read_file", toolKind: "read", paths: [join(docs, "spec.md")] },
        baseGuardrails,
        ctx,
      ).decision,
    ).toBe("allow");
    expect(
      evaluateReadOnlyPermission(
        { toolName: "read_file", toolKind: "read", paths: [join(frontend, ".env")] },
        baseGuardrails,
        ctx,
      ).decision,
    ).toBe("deny");
    expect(
      evaluateReadOnlyPermission(
        { toolName: "edit_file", toolKind: "edit", paths: [join(frontend, "api.ts")] },
        baseGuardrails,
        ctx,
      ).decision,
    ).toBe("deny");
  });
});

// ---------------------------------------------------------------------------
// CLI --discover-subrepos, auto-discovery, --group, project list
// ---------------------------------------------------------------------------

describe("CLI multi-repo umbrella discovery & project list", () => {
  test("--discover-subrepos registers child git repos with group, preserves real default branches, and prints summary table", async () => {
    const home = makeTempDir("herald-disc-home-");
    const umbrella = makeTempDir("herald-disc-umb-");
    writeConfig(home);

    // Three real child git repos with distinct default branches + ignored non-git/hidden dirs.
    initGitRepo(join(umbrella, "backend"), "main");
    initGitRepo(join(umbrella, "frontend"), "develop");
    initGitRepo(join(umbrella, "admin"), "master");
    mkdirSync(join(umbrella, "docs"), { recursive: true });
    writeFileSync(join(umbrella, "docs", "README.md"), "# Umbrella docs\n");
    initGitRepo(join(umbrella, ".hidden-repo"), "main");
    initGitRepo(join(umbrella, "node_modules", "pkg"), "main");

    // Also verify remote origin/HEAD takes precedence even if local repo is on a feature branch.
    const bareRemote = makeTempDir("herald-disc-remote-");
    git(bareRemote, ["init", "-q", "--bare", "-b", "trunk"]);
    const liquibase = join(umbrella, "liquibase");
    initGitRepo(liquibase, "trunk");
    git(liquibase, ["remote", "add", "origin", bareRemote]);
    git(liquibase, ["push", "-q", "-u", "origin", "trunk"]);
    git(liquibase, ["remote", "set-head", "origin", "trunk"]);
    git(liquibase, ["checkout", "-q", "-b", "feature/wip"]);

    const io = makeIO();
    const code = await runCli(
      ["--home", home, "project", "add", "pets", "--path", umbrella, "--discover-subrepos"],
      io,
    );
    expect(code).toBe(0);

    const out = io.out();
    expect(out).toContain("Discovered 4 git repo(s)");
    expect(out).toContain("SLUG");
    expect(out).toContain("GROUP");
    expect(out).toContain("BRANCH");
    expect(out).toContain("pets-admin");
    expect(out).toContain("pets-backend");
    expect(out).toContain("pets-frontend");
    expect(out).toContain("pets-liquibase");

    const parsed = appConfigSchema.parse(JSON.parse(readFileSync(join(home, "config.json"), "utf8")));
    expect(
      parsed.projects.map((p) => ({
        slug: p.slug,
        group: p.group,
        defaultBranch: p.defaultBranch,
        path: p.paths[0],
      })),
    ).toEqual([
      { slug: "pets-admin", group: "pets", defaultBranch: "master", path: join(umbrella, "admin") },
      { slug: "pets-backend", group: "pets", defaultBranch: "main", path: join(umbrella, "backend") },
      { slug: "pets-frontend", group: "pets", defaultBranch: "develop", path: join(umbrella, "frontend") },
      { slug: "pets-liquibase", group: "pets", defaultBranch: "trunk", path: join(umbrella, "liquibase") },
    ]);

    // Re-running after adding a 5th subrepo skips existing entries and adds only the new one.
    initGitRepo(join(umbrella, "mobile"), "main");
    const io2 = makeIO();
    expect(
      await runCli(
        ["--home", home, "project", "add", "pets", "--path", umbrella, "--discover-subrepos", "--json"],
        io2,
      ),
    ).toBe(0);
    const jsonRes = JSON.parse(io2.out().trim()) as {
      group: string;
      added: Array<{ slug: string; group: string }>;
      skipped: Array<{ slug: string; reason: string }>;
    };
    expect(jsonRes.group).toBe("pets");
    expect(jsonRes.added.map((p) => p.slug)).toEqual(["pets-mobile"]);
    expect(jsonRes.skipped.map((s) => s.slug)).toEqual([
      "pets-admin",
      "pets-backend",
      "pets-frontend",
      "pets-liquibase",
    ]);

    // Re-running when all subrepos already exist fails cleanly without mutating config.
    const ioDup = makeIO();
    expect(
      await runCli(["--home", home, "project", "add", "pets", "--path", umbrella, "--discover-subrepos"], ioDup),
    ).toBe(1);
    expect(ioDup.err()).toContain("all discovered sub-repositories already exist");
  }, 30_000);

  test("project add auto-discovers child git repos when target dir is not a git repo itself", async () => {
    const home = makeTempDir("herald-autodisc-home-");
    const umbrella = makeTempDir("herald-autodisc-umb-");
    writeConfig(home);

    initGitRepo(join(umbrella, "api"), "main");
    initGitRepo(join(umbrella, "web"), "develop");

    const io = makeIO();
    expect(await runCli(["--home", home, "project", "add", "shop", "--path", umbrella], io)).toBe(0);
    expect(io.out()).toContain("shop-api");
    expect(io.out()).toContain("shop-web");

    const parsed = appConfigSchema.parse(JSON.parse(readFileSync(join(home, "config.json"), "utf8")));
    expect(parsed.projects.map((p) => [p.slug, p.group, p.defaultBranch])).toEqual([
      ["shop-api", "shop", "main"],
      ["shop-web", "shop", "develop"],
    ]);
  }, 30_000);

  test("--discover-subrepos fails cleanly when no child git repos exist", async () => {
    const home = makeTempDir("herald-empty-disc-home-");
    const emptyDir = makeTempDir("herald-empty-disc-dir-");
    mkdirSync(join(emptyDir, "docs"));
    writeConfig(home);

    const io = makeIO();
    expect(
      await runCli(["--home", home, "project", "add", "none", "--path", emptyDir, "--discover-subrepos"], io),
    ).toBe(1);
    expect(io.err()).toContain("no child git repositories found");
  });

  test("project add --group and project list display group membership cleanly in TTY table and JSON", async () => {
    const home = makeTempDir("herald-list-home-");
    const umbrella = makeTempDir("herald-list-umb-");
    const repoA = join(umbrella, "api");
    const repoB = join(umbrella, "web");
    const solo = makeTempDir("herald-list-solo-");
    initGitRepo(repoA, "main");
    initGitRepo(repoB, "develop");
    initGitRepo(solo, "main");
    writeConfig(home);

    expect(
      await runCli(["--home", home, "project", "add", "core-api", "--path", repoA, "--group", "core"], makeIO()),
    ).toBe(0);
    expect(
      await runCli(
        ["--home", home, "project", "add", "core-web", "--path", repoB, "--default-branch", "develop", "--group", "core"],
        makeIO(),
      ),
    ).toBe(0);
    expect(await runCli(["--home", home, "project", "add", "solo", "--path", solo], makeIO())).toBe(0);

    // Invalid or empty group flag is rejected.
    const badGroup = makeIO();
    expect(
      await runCli(["--home", home, "project", "add", "bad", "--path", solo, "--group", "Bad Group!"], badGroup),
    ).toBe(1);
    expect(badGroup.err()).toContain("invalid project group");
    const emptyGroup = makeIO();
    expect(
      await runCli(["--home", home, "project", "add", "bad", "--path", solo, "--group="], emptyGroup),
    ).toBe(1);
    expect(emptyGroup.err()).toContain("invalid project group");

    // TTY output prints an aligned table with GROUP column.
    const ttyIo = makeIO({ isTTY: true });
    expect(await runCli(["--home", home, "project", "list"], ttyIo)).toBe(0);
    const ttyOut = ttyIo.out();
    expect(ttyOut).toContain("SLUG");
    expect(ttyOut).toContain("GROUP");
    expect(ttyOut).toMatch(/core-api\s+core\s+main/);
    expect(ttyOut).toMatch(/core-web\s+core\s+develop/);
    expect(ttyOut).toMatch(/solo\s+-\s+main/);

    // --group filters both TTY and JSON outputs.
    const filteredJson = makeIO({ isTTY: true });
    expect(await runCli(["--home", home, "project", "list", "--group", "core", "--json"], filteredJson)).toBe(0);
    const rows = JSON.parse(filteredJson.out().trim()) as Array<{ slug: string; group?: string }>;
    expect(rows.map((r) => [r.slug, r.group])).toEqual([
      ["core-api", "core"],
      ["core-web", "core"],
    ]);

    // permissions list --project surfaces resolved groupReadPaths.
    const permIo = makeIO();
    expect(await runCli(["--home", home, "permissions", "list", "--project", "core-api"], permIo)).toBe(0);
    expect(permIo.out()).toContain(`groupReadPaths (core): ${repoB}, ${umbrella}`);

    // Hub system prompt includes group=<name> for grouped projects only.
    const cfg = appConfigSchema.parse(JSON.parse(readFileSync(join(home, "config.json"), "utf8")));
    const prompt = buildHubSystemPrompt(cfg, "herald");
    expect(prompt).toContain("- core-api (core-api) branch=main group=core");
    expect(prompt).toContain("- solo (solo) branch=main paths=");
  }, 30_000);
});

// ---------------------------------------------------------------------------
// Daemon worker & judge wiring for grouped projects
// ---------------------------------------------------------------------------

describe("daemon groupReadPaths wiring", () => {
  test("runDaemon passes sibling roots and umbrella parent as groupReadPaths to worker and judge runners", async () => {
    const home = makeTempDir("herald-daemon-grp-home-");
    const umbrella = makeTempDir("herald-daemon-grp-umb-");
    const backend = join(umbrella, "backend");
    const frontend = join(umbrella, "frontend");
    initGitRepo(backend, "main");
    initGitRepo(frontend, "main");

    writeConfig(home, {
      execution: { mode: "gated", maxJudgeRounds: 1 },
      projects: [
        { slug: "pets-backend", paths: [backend], defaultBranch: "main", group: "pets" },
        { slug: "pets-frontend", paths: [frontend], defaultBranch: "main", group: "pets" },
      ],
    });
    writeFileSync(join(home, "daemon.token"), "a".repeat(64), { mode: 0o600 });

    const db = openDatabase(join(home, "hub.db"));
    createTask(db, { title: "Check cross-repo contract", projectSlug: "pets-backend", workflow: "gated" });
    db.close();

    const captured: Array<{ name?: string; options: AgyAcpRunnerOptions }> = [];
    let workerStartedResolve!: () => void;
    const workerStarted = new Promise<void>((resolve) => {
      workerStartedResolve = resolve;
    });

    let judgeStartedResolve!: () => void;
    const judgeStarted = new Promise<void>((resolve) => {
      judgeStartedResolve = resolve;
    });
    const logs: string[] = [];

    class CapturingRunner implements AgentRunner {
      readonly options: AgyAcpRunnerOptions;
      constructor(options: AgyAcpRunnerOptions) {
        this.options = options;
        captured.push({ name: options.name, options });
        if (options.name === "worker") workerStartedResolve();
        if (options.name === "judge") judgeStartedResolve();
      }
      async startSession(_opts: StartSessionOptions): Promise<StartSessionResult> {
        return {
          sessionId: `sess_${this.options.name ?? "x"}`,
          agentCapabilities: {},
          loadSessionSupported: false,
          systemPromptAppendSupported: false,
        };
      }
      async loadSession(): Promise<StartSessionResult> {
        return {
          sessionId: "sess_loaded",
          agentCapabilities: {},
          loadSessionSupported: false,
          systemPromptAppendSupported: false,
        };
      }
      async sendPrompt(sessionId: string) {
        return {
          sessionId,
          text: this.options.name === "judge" ? "Verdict: PASS" : "Done.",
          stopReason: "end_turn" as const,
          cancelled: false,
        };
      }
      async cancel(): Promise<void> {}
      async closeSession(): Promise<void> {}
      async close(): Promise<void> {}
    }

    const daemonPromise = runDaemon({
      homeDir: home,
      deps: {
        log: (msg) => {
          logs.push(msg);
        },
        AgyAcpRunner: CapturingRunner as unknown as typeof AgyAcpRunner,
        startWsServer: (async () => ({
          port: 47310,
          url: "http://127.0.0.1:47310",
          close: async () => {},
        })) as unknown as Parameters<typeof runDaemon>[0]["deps"] extends { startWsServer?: infer T } ? T : never,
      },
    });

    try {
      await Promise.race([
        Promise.all([workerStarted, judgeStarted]),
        new Promise<never>((_, reject) => setTimeout(() => reject(new Error("worker/judge did not start")), 10_000)),
      ]);
      // Wait for daemon ready before emitting SIGTERM so signal handler is attached.
      const deadline = Date.now() + 5_000;
      while (!logs.some((line) => line.includes("daemon ready")) && Date.now() < deadline) {
        await new Promise((resolve) => setTimeout(resolve, 10));
      }
      const worker = captured.find((c) => c.name === "worker");
      const judge = captured.find((c) => c.name === "judge");
      expect(worker).toBeDefined();
      expect(judge).toBeDefined();
      expect(worker!.options.groupReadPaths).toEqual([frontend, umbrella]);
      expect(judge!.options.groupReadPaths).toEqual([frontend, umbrella]);
      expect(worker!.options.projectPaths).toEqual([backend, frontend]);
    } finally {
      process.emit("SIGTERM", "SIGTERM");
      await daemonPromise;
    }
  }, 30_000);
});
