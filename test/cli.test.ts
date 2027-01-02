import { afterAll, describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { appConfigSchema } from "../src/config";
import { ensureUserDirs } from "../src/config";
import { CHAT_SLASH_COMMANDS } from "../src/channels/cli-chat";
import { HubOrchestrator } from "../src/hub/orchestrator";
import { examplesDir } from "../src/paths";
import {
  ArgError,
  defaultCopyText,
  defaultOpenUrl,
  helpText,
  INIT_TEMPLATES,
  loadRedactionSecrets,
  mergeInitTemplate,
  parseArgs,
  parseLinesFlag,
  rewriteTemplatePaths,
  runCli,
  tailLogFile,
  TEMPLATE_HOME_PLACEHOLDER,
  type CliIO,
} from "../src/cli";
import type { LaunchctlRunner } from "../src/service/launchd";
import { createRedactingSystemctlRunner, type SystemctlRunner } from "../src/service/systemd";
import { openDatabase } from "../src/db";
import { appendMessage, createTask, createWaveTasks, failTask, insertTaskEvent, listTaskEvents, MAX_WORKER_TASK_BODY_CHARS, startTask } from "../src/kanban/state";
import { appendMemoryFact, MEMORY_TEMPLATES, memoryContributionChars, memoryEntryLines, PROJECT_MEMORY_TEMPLATE, removeMemoryLines, type MemoryFileKind } from "../src/memory";
import { CONSOLIDATE_SYSTEM_PROMPT_APPEND } from "../src/memory/consolidate";
import type { AgentRunner, StartSessionOptions } from "../src/acp/runner";
import { readFileBackup, readLedger } from "../src/skills/ledger";

// ---------------------------------------------------------------------------
// Temp dirs & fake IO
// ---------------------------------------------------------------------------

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
    env: { HOME: makeTempDir("herald-oshome-") },
    isTTY: false,
    uid: typeof process.getuid === "function" ? process.getuid() : 501,
    bunPath: "/fake/bun",
    cliScriptPath: "/fake/herald/src/cli.ts",
    out: () => outChunks.join(""),
    err: () => errChunks.join(""),
  };
  Object.assign(io, overrides);
  return io;
}

/** Minimal valid config.json in a temp hub home. */
function writeConfig(home: string, extra: Record<string, unknown> = {}): void {
  mkdirSync(home, { recursive: true });
  writeFileSync(
    join(home, "config.json"),
    JSON.stringify({ profile: "default", wsPort: 47310, projects: [], ...extra }),
  );
}

function writeToken(home: string, token = "test_daemon_token_123"): void {
  writeFileSync(join(home, "daemon.token"), token, { mode: 0o600 });
}

function lastJsonLine(text: string): unknown {
  const lines = text.trim().split("\n");
  return JSON.parse(lines[lines.length - 1]!);
}

function fileMode(filePath: string): number {
  return statSync(filePath).mode & 0o777;
}

// ---------------------------------------------------------------------------
// parseArgs
// ---------------------------------------------------------------------------

describe("parseArgs", () => {
  test("splits positionals and --flag value pairs", () => {
    const parsed = parseArgs(["task", "create", "--project", "web", "--title", "Fix bug"]);
    expect(parsed.positionals).toEqual(["task", "create"]);
    expect(parsed.flags.project).toEqual(["web"]);
    expect(parsed.flags.title).toEqual(["Fix bug"]);
  });

  test("supports --flag=value and short -h", () => {
    const parsed = parseArgs(["init", "--profile=work", "-h"]);
    expect(parsed.flags.profile).toEqual(["work"]);
    expect(parsed.flags.h).toEqual(["true"]);
  });

  test("repeated flags accumulate", () => {
    const parsed = parseArgs(["init", "--telegram-user", "1", "--telegram-user", "2"]);
    expect(parsed.flags["telegram-user"]).toEqual(["1", "2"]);
  });

  test("a trailing flag without a value becomes true", () => {
    const parsed = parseArgs(["init", "--force"]);
    expect(parsed.flags.force).toEqual(["true"]);
  });

  test("-- forces the rest to be positionals", () => {
    const parsed = parseArgs(["task", "create", "--", "--weird", "--title"]);
    expect(parsed.positionals).toEqual(["task", "create", "--weird", "--title"]);
    expect(Object.keys(parsed.flags)).toEqual([]);
  });
});

// ---------------------------------------------------------------------------
// help / version / unknown command
// ---------------------------------------------------------------------------

describe("runCli help & dispatch", () => {
  test("--help lists every subcommand and mentions daemon", async () => {
    const io = makeIO();
    const code = await runCli(["--help"], io);
    expect(code).toBe(0);
    const text = io.out();
    for (const word of ["init", "daemon", "chat", "task", "project", "cron", "usage", "service"]) {
      expect(text).toContain(word);
    }
  });

  test("no arguments prints help and exits 0", async () => {
    const io = makeIO();
    expect(await runCli([], io)).toBe(0);
    expect(io.out()).toContain("Usage:");
  });

  test("--version prints the version", async () => {
    const io = makeIO();
    expect(await runCli(["--version"], io)).toBe(0);
    const pkg = JSON.parse(readFileSync(join(import.meta.dir, "..", "package.json"), "utf8")) as { version: string };
    expect(io.out()).toContain(`"version":"${pkg.version}"`);
  });

  test("unknown command exits 1 with a hint", async () => {
    const io = makeIO();
    const code = await runCli(["bogus"], io);
    expect(code).toBe(1);
    expect(io.err()).toContain('unknown command "bogus"');
  });
});

// ---------------------------------------------------------------------------
// init
// ---------------------------------------------------------------------------

describe("runCli init", () => {
  test("--non-interactive creates config.json, dirs, 0600 .env + daemon.token and a JSON summary", async () => {
    const home = makeTempDir("herald-init-");
    const io = makeIO();
    const code = await runCli(
      ["--home", home, "init", "--non-interactive", "--profile", "work", "--mode", "single-pass", "--ws-port", "47311"],
      io,
    );
    expect(code).toBe(0);

    const config = appConfigSchema.parse(JSON.parse(readFileSync(join(home, "config.json"), "utf8")));
    expect(config.profile).toBe("work");
    expect(config.execution.mode).toBe("single-pass");
    expect(config.wsPort).toBe(47311);
    expect(config.telegram.allowedUserIds).toEqual([]);
    expect(config.projects).toEqual([]);

    for (const dir of ["workflows", "scripts", "logs"]) {
      expect(existsSync(join(home, dir))).toBe(true);
    }
    expect(fileMode(join(home, ".env"))).toBe(0o600);
    expect(fileMode(join(home, "daemon.token"))).toBe(0o600);
    expect(readFileSync(join(home, "daemon.token"), "utf8").trim().length).toBe(64);

    const summary = lastJsonLine(io.out()) as {
      homeDir: string;
      configPath: string;
      profile: string;
      mode: string;
      wsPort: number;
      projects: unknown[];
      nextSteps: string[];
    };
    expect(summary.homeDir).toBe(home);
    expect(summary.configPath).toBe(join(home, "config.json"));
    expect(summary.mode).toBe("single-pass");
    expect(summary.wsPort).toBe(47311);
    expect(summary.projects).toEqual([]);
    const steps = summary.nextSteps.join(" ");
    expect(steps).toContain("TELEGRAM_BOT_TOKEN");
    expect(steps).toContain(".env");
    expect(steps).toContain("herald service install");
    expect(steps).toContain("herald chat");
  });

  test("init writes soul.md, user.md and memory.md as commented templates and never touches existing ones (spec §7)", async () => {
    const home = makeTempDir("herald-init-memory-");
    const io = makeIO();
    const code = await runCli(["--home", home, "init", "--non-interactive"], io);
    expect(code).toBe(0);
    const summary = lastJsonLine(io.out()) as { memoryFiles: string[] };
    expect(summary.memoryFiles).toEqual([join(home, "soul.md"), join(home, "user.md"), join(home, "memory.md")]);
    for (const file of ["soul.md", "user.md", "memory.md"]) {
      expect(readFileSync(join(home, file), "utf8")).toBe(MEMORY_TEMPLATES[file.slice(0, -3) as MemoryFileKind]);
      // An untouched template contributes nothing.
      expect(memoryContributionChars(readFileSync(join(home, file), "utf8"))).toBe(0);
    }

    // A second init (--force) keeps the files the user wrote and recreates only the missing one.
    writeFileSync(join(home, "user.md"), "- Prefers short answers\n");
    writeFileSync(join(home, "memory.md"), "- Prod on 47310\n");
    rmSync(join(home, "soul.md"));
    const io2 = makeIO();
    expect(await runCli(["--home", home, "init", "--non-interactive", "--force"], io2)).toBe(0);
    const summary2 = lastJsonLine(io2.out()) as { memoryFiles: string[] };
    expect(summary2.memoryFiles).toEqual([join(home, "soul.md")]);
    expect(readFileSync(join(home, "user.md"), "utf8")).toBe("- Prefers short answers\n");
    expect(readFileSync(join(home, "memory.md"), "utf8")).toBe("- Prod on 47310\n");
    expect(existsSync(join(home, "soul.md"))).toBe(true);
  });

  test("init with --telegram-user/--project flags materialises defaults", async () => {
    const home = makeTempDir("herald-init2-");
    const osHome = makeTempDir("herald-oshome2-");
    const io = makeIO({ env: { HOME: osHome } });
    const code = await runCli(
      [
        "--home", home,
        "init",
        "--telegram-user", "111",
        "--telegram-user", "222",
        `--project=web=${join(home, "repos", "web")}`,
      ],
      io,
    );
    expect(code).toBe(0);

    const raw = JSON.parse(readFileSync(join(home, "config.json"), "utf8"));
    const config = appConfigSchema.parse(raw);
    expect(config.profile).toBe("default");
    expect(config.execution.mode).toBe("gated");
    expect(config.wsPort).toBe(47310);
    expect(config.telegram.allowedUserIds).toEqual([111, 222]);
    expect(config.projects).toEqual([
      { slug: "web", name: "web", paths: [join(home, "repos", "web")], defaultBranch: "main", skillsRepo: "read" },
    ]);
  });

  test("init seeds the three example skills into a fresh home (0700 dirs, 0600 files)", async () => {
    const home = makeTempDir("herald-init-seed-");
    const io = makeIO({ exampleSkillsDir: join(import.meta.dir, "..", "examples", "skills") });
    expect(await runCli(["--home", home, "init", "--non-interactive"], io)).toBe(0);
    const summary = lastJsonLine(io.out()) as { seededSkills: string[] };
    expect(summary.seededSkills).toEqual(["agy-geo-block-fallback", "retry-after-timeout", "time-budget-under-40-min"]);
    for (const name of summary.seededSkills) {
      expect(fileMode(join(home, "skills", name))).toBe(0o700);
      expect(fileMode(join(home, "skills", name, "SKILL.md"))).toBe(0o600);
      expect(readFileSync(join(home, "skills", name, "SKILL.md"), "utf8")).toContain(`name: ${name}`);
    }
  });

  test("init --force over a home that already has a skill copies nothing", async () => {
    const home = makeTempDir("herald-init-seed2-");
    mkdirSync(join(home, "skills", "mine"), { recursive: true, mode: 0o700 });
    writeFileSync(join(home, "skills", "mine", "SKILL.md"), "---\nname: mine\ndescription: Use when the mine skill applies.\n---\n\nDo it.\n", { mode: 0o600 });
    const io = makeIO({ exampleSkillsDir: join(import.meta.dir, "..", "examples", "skills") });
    expect(await runCli(["--home", home, "init", "--non-interactive", "--force"], io)).toBe(0);
    expect((lastJsonLine(io.out()) as { seededSkills: string[] }).seededSkills).toEqual([]);
    expect(existsSync(join(home, "skills", "agy-geo-block-fallback"))).toBe(false);
    expect(readFileSync(join(home, "skills", "mine", "SKILL.md"), "utf8")).toContain("name: mine");
  });

  test("a skills/ dir with only dot-entries still gets seeded", async () => {
    const home = makeTempDir("herald-init-seed3-");
    mkdirSync(join(home, "skills"), { recursive: true, mode: 0o700 });
    writeFileSync(join(home, "skills", ".usage.jsonl"), "", { mode: 0o600 });
    const io = makeIO({ exampleSkillsDir: join(import.meta.dir, "..", "examples", "skills") });
    expect(await runCli(["--home", home, "init", "--non-interactive"], io)).toBe(0);
    expect((lastJsonLine(io.out()) as { seededSkills: string[] }).seededSkills).toEqual([
      "agy-geo-block-fallback",
      "retry-after-timeout",
      "time-budget-under-40-min",
    ]);
  });

  test("expands ~ in --project paths using the given HOME", async () => {
    const home = makeTempDir("herald-init3-");
    const osHome = makeTempDir("herald-oshome3-");
    const io = makeIO({ env: { HOME: osHome } });
    const code = await runCli(
      ["--home", home, "init", "--project", "side=~/src/side"],
      io,
    );
    expect(code).toBe(0);
    const config = appConfigSchema.parse(JSON.parse(readFileSync(join(home, "config.json"), "utf8")));
    expect(config.projects[0]!.paths[0]).toBe(join(osHome, "src", "side"));
  });

  test("refuses to clobber an existing config without --force and leaves the file untouched", async () => {
    const home = makeTempDir("herald-init4-");
    const io = makeIO();
    expect(await runCli(["--home", home, "init", "--non-interactive"], io)).toBe(0);
    const before = readFileSync(join(home, "config.json"), "utf8");

    const second = makeIO();
    const code = await runCli(["--home", home, "init", "--non-interactive"], second);
    expect(code).toBe(1);
    expect(second.err()).toContain("--force");
    expect(readFileSync(join(home, "config.json"), "utf8")).toBe(before);
  });

  test("--force overwrites the existing config", async () => {
    const home = makeTempDir("herald-init5-");
    expect(await runCli(["--home", home, "init", "--non-interactive"], makeIO())).toBe(0);
    const io = makeIO();
    const code = await runCli(["--home", home, "init", "--non-interactive", "--force", "--profile", "other"], io);
    expect(code).toBe(0);
    const config = appConfigSchema.parse(JSON.parse(readFileSync(join(home, "config.json"), "utf8")));
    expect(config.profile).toBe("other");
  });

  test("rejects an invalid --mode", async () => {
    const home = makeTempDir("herald-init6-");
    const io = makeIO();
    const code = await runCli(["--home", home, "init", "--mode", "yolo"], io);
    expect(code).toBe(1);
    expect(io.err()).toContain('invalid mode "yolo"');
    expect(existsSync(join(home, "config.json"))).toBe(false);
  });
});

// ---------------------------------------------------------------------------
// task commands
// ---------------------------------------------------------------------------

describe("runCli task", () => {
  function makeGitRepoDir(prefix: string): string {
    const dir = makeTempDir(prefix);
    const proc = Bun.spawnSync(["git", "init", "--initial-branch=main", dir], {
      stdout: "ignore",
      stderr: "ignore",
    });
    if (proc.exitCode !== 0) throw new Error(`git init failed for ${dir}`);
    return dir;
  }

  function taskHome(): { home: string; repo: string; io: FakeIO } {
    const home = makeTempDir("herald-task-");
    const repo = makeGitRepoDir("herald-task-repo-");
    writeConfig(home, { projects: [{ slug: "web", paths: [repo] }] });
    const io = makeIO();
    return { home, repo, io };
  }

  test("task create prints the task JSON (default workflow gated)", async () => {
    const { home, io } = taskHome();
    const code = await runCli(
      ["--home", home, "task", "create", "--project", "web", "--title", "Fix the bug", "--body", "details"],
      io,
    );
    expect(code).toBe(0);
    const task = lastJsonLine(io.out()) as { id: string; title: string; workflow: string; status: string; body: string };
    expect(task.id).toMatch(/^t_[0-9a-f]{12}$/);
    expect(task.title).toBe("Fix the bug");
    expect(task.body).toBe("details");
    expect(task.workflow).toBe("gated");
    expect(task.status).toBe("ready");
  });

  test("task create without --workflow inherits execution.mode from the profile", async () => {
    const home = makeTempDir("herald-task-mode-");
    const repo = makeGitRepoDir("herald-task-mode-repo-");
    writeConfig(home, { execution: { mode: "single-pass" }, projects: [{ slug: "web", paths: [repo] }] });
    const io = makeIO();
    const code = await runCli(["--home", home, "task", "create", "--project", "web", "--title", "t"], io);
    expect(code).toBe(0);
    expect((lastJsonLine(io.out()) as { workflow: string }).workflow).toBe("single-pass");
    const explicit = makeIO();
    const code2 = await runCli(
      ["--home", home, "task", "create", "--project", "web", "--title", "t", "--workflow", "gated"],
      explicit,
    );
    expect(code2).toBe(0);
    expect((lastJsonLine(explicit.out()) as { workflow: string }).workflow).toBe("gated");
  });

  test("task create --workflow single-pass", async () => {
    const { home, io } = taskHome();
    const code = await runCli(
      ["--home", home, "task", "create", "--project", "web", "--title", "t", "--workflow", "single-pass"],
      io,
    );
    expect(code).toBe(0);
    expect((lastJsonLine(io.out()) as { workflow: string }).workflow).toBe("single-pass");
  });

  test("task create with --depends-on lands in todo until the dependencies are done", async () => {
    const { home, io } = taskHome();
    await runCli(
      ["--home", home, "task", "create", "--project", "web", "--title", "parent"],
      io,
    );
    const parent = lastJsonLine(io.out()) as { id: string };
    await runCli(
      ["--home", home, "task", "create", "--project", "web", "--title", "parent2"],
      io,
    );
    const parent2 = lastJsonLine(io.out()) as { id: string };

    const code = await runCli(
      [
        "--home", home, "task", "create",
        "--project", "web",
        "--title", "child",
        "--depends-on", `${parent.id}, ${parent2.id}`,
        "--depends-on", parent.id,
      ],
      io,
    );
    expect(code).toBe(0);
    const child = lastJsonLine(io.out()) as { status: string; dependsOn: string[] };
    expect(child.status).toBe("todo");
    expect([...child.dependsOn].sort()).toEqual([parent.id, parent2.id].sort());

    // An unknown dependency id fails with a clear error.
    const badIo = makeIO();
    const badCode = await runCli(
      ["--home", home, "task", "create", "--project", "web", "--title", "bad", "--depends-on", "t_missing"],
      badIo,
    );
    expect(badCode).toBe(1);
    expect(badIo.err()).toContain("Unknown dependency task");
  });

  test("task create with an unknown project exits 1 and lists known slugs", async () => {
    const { home } = taskHome();
    const io = makeIO();
    const code = await runCli(
      ["--home", home, "task", "create", "--project", "nope", "--title", "t"],
      io,
    );
    expect(code).toBe(1);
    expect(io.err()).toContain('unknown project "nope"');
    expect(io.err()).toContain("web");
  });

  test("task create with an empty title exits 1", async () => {
    const { home } = taskHome();
    const io = makeIO();
    const code = await runCli(
      ["--home", home, "task", "create", "--project", "web", "--title", "   "],
      io,
    );
    expect(code).toBe(1);
    expect(io.err()).toContain("--title");
  });

  test("task create fails fast with actionable hint when project path is not a git repo, while --project general still works", async () => {
    const home = makeTempDir("herald-task-nongit-");
    const umbrella = makeTempDir("herald-umbrella-pets-");
    writeConfig(home, { projects: [{ slug: "pets", paths: [umbrella] }] });

    const badIo = makeIO();
    const badCode = await runCli(
      ["--home", home, "task", "create", "--project", "pets", "--title", "Fix app"],
      badIo,
    );
    expect(badCode).toBe(1);
    expect(badIo.err()).toContain('Project "pets" path is not a git repository');
    expect(badIo.err()).toContain(umbrella);
    expect(badIo.err()).toContain("git sub-repo");
    expect(badIo.err()).toContain("--project general");
    expect(badIo.err()).not.toContain("exit 128");
    expect(badIo.out()).toBe("");

    // Verify no task was persisted for the rejected repo project.
    const listIo = makeIO();
    expect(await runCli(["--home", home, "task", "list"], listIo)).toBe(0);
    expect(JSON.parse(listIo.out().trim())).toEqual([]);

    // Non-git operational tasks via --project general must keep working cleanly.
    const genIo = makeIO();
    const genCode = await runCli(
      ["--home", home, "task", "create", "--project", "general", "--title", "Operational check"],
      genIo,
    );
    expect(genCode).toBe(0);
    const created = lastJsonLine(genIo.out()) as { projectSlug: string; workflow: string; status: string };
    expect(created.projectSlug).toBe("general");
    expect(created.workflow).toBe("single-pass");
    expect(created.status).toBe("ready");
  });

  test("task create supports --branch <name>, omits branchName by default, and rejects blank or default-looking branches", async () => {
    const { home } = taskHome();

    const explicitIo = makeIO();
    expect(
      await runCli(
        [
          "--home", home, "task", "create",
          "--project", "web",
          "--title", "Fix auth forms",
          "--branch", "PROJ-123_fix/auth-forms-method-post",
        ],
        explicitIo,
      ),
    ).toBe(0);
    const explicit = lastJsonLine(explicitIo.out()) as { id: string; branchName: string | null };
    expect(explicit.branchName).toBe("PROJ-123_fix/auth-forms-method-post");

    const showIo = makeIO();
    expect(await runCli(["--home", home, "task", "show", explicit.id], showIo)).toBe(0);
    const shown = JSON.parse(showIo.out().trim()) as {
      task: { branchName: string | null };
      events: Array<{ kind: string; payload: Record<string, unknown> }>;
    };
    expect(shown.task.branchName).toBe("PROJ-123_fix/auth-forms-method-post");
    expect(shown.events.find((e) => e.kind === "created")?.payload.branchName).toBe(
      "PROJ-123_fix/auth-forms-method-post",
    );

    const defaultIo = makeIO();
    expect(
      await runCli(["--home", home, "task", "create", "--project", "web", "--title", "Default branch"], defaultIo),
    ).toBe(0);
    expect((lastJsonLine(defaultIo.out()) as { branchName: string | null }).branchName).toBeNull();

    for (const badBranch of ["", "   ", "main", "master", "MAIN", "origin/main", "refs/heads/master"]) {
      const badIo = makeIO();
      const code = await runCli(
        ["--home", home, "task", "create", "--project", "web", "--title", "Bad branch", "--branch", badBranch],
        badIo,
      );
      expect(code).toBe(1);
      expect(badIo.err()).toContain("invalid --branch");
    }

    // Bare --branch without a value is rejected by VALUE_FLAGS.
    const missingValIo = makeIO();
    expect(
      await runCli(["--home", home, "task", "create", "--project", "web", "--title", "Missing val", "--branch"], missingValIo),
    ).toBe(1);
    expect(missingValIo.err()).toContain("--branch requires a value");
  });

  test("wave create accepts optional branchName in JSON specs and rejects default-looking branches", async () => {
    const { home } = taskHome();
    const okWavePath = join(home, "wave-ok.json");
    writeFileSync(
      okWavePath,
      JSON.stringify([
        {
          key: "a",
          projectSlug: "web",
          title: "First with explicit branch",
          branchName: "PROJ-123_fix/auth-forms-method-post",
        },
        {
          key: "b",
          projectSlug: "web",
          title: "Second with default branch",
          dependsOn: ["a"],
        },
      ]),
    );
    const okIo = makeIO();
    expect(await runCli(["--home", home, "wave", "create", "--id", "w-branch-ok", "--file", okWavePath], okIo)).toBe(0);
    const okRes = JSON.parse(okIo.out().trim()) as { tasks: Array<{ title: string; branchName: string | null }> };
    expect(okRes.tasks.find((t) => t.title === "First with explicit branch")?.branchName).toBe(
      "PROJ-123_fix/auth-forms-method-post",
    );
    expect(okRes.tasks.find((t) => t.title === "Second with default branch")?.branchName).toBeNull();

    const badWavePath = join(home, "wave-bad.json");
    writeFileSync(
      badWavePath,
      JSON.stringify([{ key: "a", projectSlug: "web", title: "Bad", branchName: "origin/main" }]),
    );
    const badIo = makeIO();
    expect(await runCli(["--home", home, "wave", "create", "--id", "w-branch-bad", "--file", badWavePath], badIo)).toBe(1);
    expect(badIo.err()).toMatch(/default-looking/i);
  });

  test("task list prints a JSON array and filters by --status and --project", async () => {
    const { home, repo, io } = taskHome();
    writeConfig(home, {
      projects: [
        { slug: "web", paths: [repo] },
        { slug: "api", paths: [repo] },
      ],
    });
    await runCli(["--home", home, "task", "create", "--project", "web", "--title", "a"], io);
    await runCli(["--home", home, "task", "create", "--project", "api", "--title", "b"], io);
    const first = lastJsonLine(io.out()) as { id: string };

    const listIo = makeIO();
    expect(await runCli(["--home", home, "task", "list"], listIo)).toBe(0);
    const all = JSON.parse(listIo.out().trim()) as Array<{ id: string }>;
    expect(all).toHaveLength(2);

    const filterIo = makeIO();
    expect(await runCli(["--home", home, "task", "list", "--status", "ready", "--project", "api"], filterIo)).toBe(0);
    const filtered = JSON.parse(filterIo.out().trim()) as Array<{ id: string }>;
    expect(filtered).toHaveLength(1);
    expect(filtered[0]!.id).toBe(first.id);

    const badIo = makeIO();
    expect(await runCli(["--home", home, "task", "list", "--status", "nope"], badIo)).toBe(1);
    expect(badIo.err()).toContain("invalid --status");
  });

  test("task show returns task + events; unknown id exits 1", async () => {
    const { home, io } = taskHome();
    await runCli(["--home", home, "task", "create", "--project", "web", "--title", "a"], io);
    const created = lastJsonLine(io.out()) as { id: string };

    const showIo = makeIO();
    expect(await runCli(["--home", home, "task", "show", created.id], showIo)).toBe(0);
    const shown = JSON.parse(showIo.out().trim()) as {
      task: { id: string };
      events: Array<{ kind: string }>;
    };
    expect(shown.task.id).toBe(created.id);
    expect(shown.events.some((event) => event.kind === "created")).toBe(true);

    const missing = makeIO();
    expect(await runCli(["--home", home, "task", "show", "t_doesnotexist"], missing)).toBe(1);
    expect(missing.err()).toContain('unknown task "t_doesnotexist"');
  });

  test("task block then unblock round-trips blocked -> ready", async () => {
    const { home, io } = taskHome();
    await runCli(["--home", home, "task", "create", "--project", "web", "--title", "a"], io);
    const created = lastJsonLine(io.out()) as { id: string };

    const blockIo = makeIO();
    const blockCode = await runCli(
      ["--home", home, "task", "block", created.id, "--question", "Which API should we use?"],
      blockIo,
    );
    expect(blockCode).toBe(0);
    const blocked = JSON.parse(blockIo.out().trim()) as { status: string; resultSummary: string | null };
    expect(blocked.status).toBe("blocked");
    expect(blocked.resultSummary).toBe("Which API should we use?");

    const unblockIo = makeIO();
    const unblockCode = await runCli(
      ["--home", home, "task", "unblock", created.id, "--answer", "Use the REST API"],
      unblockIo,
    );
    expect(unblockCode).toBe(0);
    const unblocked = JSON.parse(unblockIo.out().trim()) as { status: string };
    expect(unblocked.status).toBe("ready");

    const eventsIo = makeIO();
    await runCli(["--home", home, "task", "show", created.id], eventsIo);
    const shown = JSON.parse(eventsIo.out().trim()) as { events: Array<{ kind: string }> };
    expect(shown.events.map((event) => event.kind)).toEqual(
      expect.arrayContaining(["blocked", "unblocked"]),
    );
  });

  test("task block without --question exits 1", async () => {
    const { home, io } = taskHome();
    await runCli(["--home", home, "task", "create", "--project", "web", "--title", "a"], io);
    const created = lastJsonLine(io.out()) as { id: string };
    const blockIo = makeIO();
    expect(await runCli(["--home", home, "task", "block", created.id], blockIo)).toBe(1);
    expect(blockIo.err()).toContain("--question");
  });
});

// ---------------------------------------------------------------------------
// task approve / deny (cross-process via the daemon HTTP API)
// ---------------------------------------------------------------------------

describe("runCli task approve/deny", () => {
  function approvalHome(): string {
    const home = makeTempDir("herald-approval-");
    writeConfig(home);
    writeToken(home, "test_daemon_token_abc");
    return home;
  }

  function fakeFetch(handler: (input: string | Request | URL, init?: RequestInit) => Promise<Response>): typeof fetch {
    return (async (input: string | Request | URL, init?: RequestInit) => handler(input, init)) as unknown as typeof fetch;
  }

  test("approve POSTs to /api/approvals/<id> with the bearer token and prints { ok, id }", async () => {
    const home = approvalHome();
    const captured: Array<{ url: string; init: RequestInit }> = [];
    const fetcher = fakeFetch(async (input, init) => {
      captured.push({ url: String(input), init: init ?? {} });
      return new Response(JSON.stringify({ ok: true }), { status: 200 });
    });
    const io = makeIO({ fetch: fetcher });
    const code = await runCli(["--home", home, "task", "approve", "a_123"], io);

    expect(code).toBe(0);
    expect(captured).toHaveLength(1);
    expect(captured[0]!.url).toBe("http://127.0.0.1:47310/api/approvals/a_123");
    expect(captured[0]!.init.method).toBe("POST");
    const headers = new Headers(captured[0]!.init.headers);
    expect(headers.get("authorization")).toBe("Bearer test_daemon_token_abc");
    expect(JSON.parse(String(captured[0]!.init.body))).toEqual({ allow: true, source: "cli" });
    expect(lastJsonLine(io.out())).toEqual({ ok: true, id: "a_123" });
    // The token must never leak to stdout/stderr.
    expect(io.out()).not.toContain("test_daemon_token_abc");
    expect(io.err()).not.toContain("test_daemon_token_abc");
  });

  test("deny sends allow=false", async () => {
    const home = approvalHome();
    const bodies: unknown[] = [];
    const fetcher = fakeFetch(async (_input, init) => {
      bodies.push(JSON.parse(String(init?.body)));
      return new Response(JSON.stringify({ ok: true }), { status: 200 });
    });
    const io = makeIO({ fetch: fetcher });
    expect(await runCli(["--home", home, "task", "deny", "a_9"], io)).toBe(0);
    expect(bodies[0]).toEqual({ allow: false, source: "cli" });
  });

  test("a not_found server response prints the server JSON and exits 1", async () => {
    const home = approvalHome();
    const io = makeIO({
      fetch: fakeFetch(async () => new Response(JSON.stringify({ ok: false, reason: "not_found" }), { status: 200 })),
    });
    const code = await runCli(["--home", home, "task", "approve", "a_404"], io);
    expect(code).toBe(1);
    expect(JSON.parse(io.out().trim())).toEqual({ ok: false, reason: "not_found" });
  });

  test("a network failure reports the daemon as unreachable", async () => {
    const home = approvalHome();
    const io = makeIO({
      fetch: fakeFetch(async () => {
        throw new Error("connection refused");
      }),
    });
    const code = await runCli(["--home", home, "task", "approve", "a_1"], io);
    expect(code).toBe(1);
    expect(io.err()).toContain("daemon unreachable at 127.0.0.1:47310");
    expect(io.err()).toContain('"herald daemon"');
  });

  test("a missing daemon token exits 1 before any fetch", async () => {
    const home = makeTempDir("herald-approval-notoken-");
    writeConfig(home);
    let fetchCalled = false;
    const io = makeIO({
      fetch: fakeFetch(async () => {
        fetchCalled = true;
        return new Response("{}", { status: 200 });
      }),
    });
    const code = await runCli(["--home", home, "task", "approve", "a_1"], io);
    expect(code).toBe(1);
    expect(io.err()).toContain("daemon token not found");
    expect(fetchCalled).toBe(false);
  });
});

// ---------------------------------------------------------------------------
// send (cross-process notice via the daemon HTTP API, chat-ops spec §4.2)
// ---------------------------------------------------------------------------

describe("runCli send", () => {
  function sendHome(): string {
    const home = makeTempDir("herald-send-");
    writeConfig(home, { wsPort: 47311 });
    writeToken(home, "test_daemon_token_send");
    return home;
  }

  function fakeFetch(handler: (input: string | Request | URL, init?: RequestInit) => Promise<Response>): typeof fetch {
    return (async (input: string | Request | URL, init?: RequestInit) => handler(input, init)) as unknown as typeof fetch;
  }

  test("posts the text to /api/notice and prints sent: message <id>", async () => {
    const home = sendHome();
    const captured: Array<{ url: string; init: RequestInit }> = [];
    const fetcher = fakeFetch(async (input, init) => {
      captured.push({ url: String(input), init: init ?? {} });
      return new Response(JSON.stringify({ ok: true, messageId: 7 }), { status: 200 });
    });
    const io = makeIO({ fetch: fetcher });
    const code = await runCli(["--home", home, "send", "deploy done"], io);

    expect(code).toBe(0);
    expect(captured).toHaveLength(1);
    expect(captured[0]!.url).toBe("http://127.0.0.1:47311/api/notice");
    expect(captured[0]!.init.method).toBe("POST");
    const headers = new Headers(captured[0]!.init.headers);
    expect(headers.get("authorization")).toBe("Bearer test_daemon_token_send");
    expect(JSON.parse(String(captured[0]!.init.body))).toEqual({ text: "deploy done" });
    expect(io.out()).toBe("sent: message 7\n");
  });

  test("--json prints the raw response body", async () => {
    const home = sendHome();
    const io = makeIO({
      fetch: fakeFetch(async () => new Response(JSON.stringify({ ok: true, messageId: 9 }), { status: 200 })),
    });
    expect(await runCli(["--home", home, "send", "deploy done", "--json"], io)).toBe(0);
    expect(io.out().trim()).toBe('{"ok":true,"messageId":9}');
  });

  test("--ask POSTs to /api/messages as a cli user turn and prints the queued depth", async () => {
    const home = sendHome();
    const captured: Array<{ url: string; body: unknown }> = [];
    const fetcher = fakeFetch(async (input, init) => {
      captured.push({ url: String(input), body: JSON.parse(String(init?.body)) });
      return new Response(JSON.stringify({ ok: true, messageId: 12, queued: 3 }), { status: 202 });
    });
    const io = makeIO({ fetch: fetcher });
    const code = await runCli(["--home", home, "send", "fix it", "--ask"], io);

    expect(code).toBe(0);
    expect(captured[0]!.url).toBe("http://127.0.0.1:47311/api/messages");
    expect(captured[0]!.body).toEqual({ content: "fix it", source: "cli" });
    expect(io.out()).toBe("sent: message 12 (queued 3)\n");
  });

  test("a fetch failure prints the daemon-not-running hint on stderr and nothing on stdout", async () => {
    const home = sendHome();
    const io = makeIO({
      fetch: fakeFetch(async () => {
        throw new Error("connection refused");
      }),
    });
    const code = await runCli(["--home", home, "send", "deploy done"], io);
    expect(code).toBe(1);
    expect(io.err()).toBe("error: daemon is not running (try: herald service start)\n");
    expect(io.out()).toBe("");

    // Same in --json mode.
    const jsonIo = makeIO({
      fetch: fakeFetch(async () => {
        throw new Error("connection refused");
      }),
    });
    const jsonCode = await runCli(["--home", home, "send", "deploy done", "--json"], jsonIo);
    expect(jsonCode).toBe(1);
    expect(jsonIo.err()).toBe("error: daemon is not running (try: herald service start)\n");
    expect(jsonIo.out()).toBe("");
  });

  test("missing text exits 1 with the usage error; 401 reports the token problem", async () => {
    const home = sendHome();
    const empty = makeIO();
    expect(await runCli(["--home", home, "send", "   "], empty)).toBe(1);
    expect(empty.err()).toContain('error: missing text (usage: herald send "<text>" [--ask] [--json])');

    const io = makeIO({
      fetch: fakeFetch(async () => new Response(JSON.stringify({ error: "unauthorized" }), { status: 401 })),
    });
    const code = await runCli(["--home", home, "send", "deploy done"], io);
    expect(code).toBe(1);
    expect(io.err()).toBe("error: unauthorized: check daemon.token\n");
  });

  test("other non-ok statuses report the HTTP status and the server error", async () => {
    const home = sendHome();
    const io = makeIO({
      fetch: fakeFetch(async () => new Response(JSON.stringify({ error: "invalid_body" }), { status: 400 })),
    });
    const code = await runCli(["--home", home, "send", "deploy done"], io);
    expect(code).toBe(1);
    expect(io.err()).toBe("error: daemon answered HTTP 400: invalid_body\n");
  });
});

// ---------------------------------------------------------------------------
// project add / list
// ---------------------------------------------------------------------------

describe("runCli project", () => {
  test("project add appends a project, keeps unknown keys, and stays schema-valid", async () => {
    const home = makeTempDir("herald-proj-");
    const repo = makeTempDir("herald-repo-");
    writeConfig(home, { unknownTopLevelKey: { keep: true } });
    // Pre-seed one project + an unknown per-project key.
    const raw = JSON.parse(readFileSync(join(home, "config.json"), "utf8")) as Record<string, unknown>;
    raw.projects = [{ slug: "first", paths: [repo], customProjectKey: "keep-me" }];
    writeFileSync(join(home, "config.json"), JSON.stringify(raw));

    const io = makeIO();
    const code = await runCli(
      ["--home", home, "project", "add", "second", "--path", repo, "--name", "Second repo", "--default-branch", "develop"],
      io,
    );
    expect(code).toBe(0);
    const added = lastJsonLine(io.out()) as { slug: string; name: string; defaultBranch: string; paths: string[]; skillsRepo: string };
    expect(added).toEqual({ slug: "second", name: "Second repo", paths: [repo], defaultBranch: "develop", skillsRepo: "read" });

    const text = readFileSync(join(home, "config.json"), "utf8");
    expect(text.endsWith("\n")).toBe(true);
    const after = JSON.parse(text) as Record<string, unknown>;
    expect(after.unknownTopLevelKey).toEqual({ keep: true });
    const parsed = appConfigSchema.safeParse(after);
    expect(parsed.success).toBe(true);
    expect(parsed.success && parsed.data.projects.map((project) => project.slug)).toEqual(["first", "second"]);
  });

  test("project add validates slug, path existence and duplicates", async () => {
    const home = makeTempDir("herald-proj2-");
    const repo = makeTempDir("herald-repo2-");
    writeConfig(home, { projects: [{ slug: "web", paths: [repo] }] });

    const badSlug = makeIO();
    expect(await runCli(["--home", home, "project", "add", "Bad_Slug", "--path", repo], badSlug)).toBe(1);
    expect(badSlug.err()).toContain("invalid project slug");

    const badPath = makeIO();
    expect(await runCli(["--home", home, "project", "add", "ok", "--path", "/definitely/not/here"], badPath)).toBe(1);
    expect(badPath.err()).toContain("project path does not exist");

    const dup = makeIO();
    expect(await runCli(["--home", home, "project", "add", "web", "--path", repo], dup)).toBe(1);
    expect(dup.err()).toContain('project "web" already exists');

    const missingPathFlag = makeIO();
    expect(await runCli(["--home", home, "project", "add", "ok"], missingPathFlag)).toBe(1);
    expect(missingPathFlag.err()).toContain("--path");
  });

  test("project list prints config.projects", async () => {
    const home = makeTempDir("herald-proj3-");
    const repo = makeTempDir("herald-repo3-");
    writeConfig(home, { projects: [{ slug: "web", paths: [repo] }] });
    const io = makeIO();
    expect(await runCli(["--home", home, "project", "list"], io)).toBe(0);
    const projects = JSON.parse(io.out().trim()) as Array<{ slug: string }>;
    expect(projects.map((project) => project.slug)).toEqual(["web"]);
  });
});

// ---------------------------------------------------------------------------
// cron list / run
// ---------------------------------------------------------------------------

describe("runCli cron", () => {
  test("cron list returns { job, state } pairs ([] when there are no jobs)", async () => {
    const home = makeTempDir("herald-cron1-");
    writeConfig(home);
    const emptyIo = makeIO();
    expect(await runCli(["--home", home, "cron", "list"], emptyIo)).toBe(0);
    expect(JSON.parse(emptyIo.out().trim())).toEqual([]);

    writeConfig(home, {
      cronJobs: [{ id: "nightly", intervalSec: 60, prompt: "check" }],
    });
    const io = makeIO();
    expect(await runCli(["--home", home, "cron", "list"], io)).toBe(0);
    const rows = JSON.parse(io.out().trim()) as Array<{ job: { id: string }; state: unknown }>;
    expect(rows).toHaveLength(1);
    expect(rows[0]!.job.id).toBe("nightly");
    expect(rows[0]!.state).toBeNull();
  });

  test("cron run with an unknown id exits 1", async () => {
    const home = makeTempDir("herald-cron2-");
    writeConfig(home, { cronJobs: [{ id: "real", intervalSec: 60 }] });
    const io = makeIO();
    const code = await runCli(["--home", home, "cron", "run", "ghost"], io);
    expect(code).toBe(1);
    expect(io.err()).toContain('unknown cron job "ghost"');
    expect(io.err()).toContain("real");
  });

  test("cron with an unknown subcommand exits 1", async () => {
    const home = makeTempDir("herald-cron3-");
    writeConfig(home);
    const io = makeIO();
    expect(await runCli(["--home", home, "cron", "bogus"], io)).toBe(1);
    expect(io.err()).toContain("unknown cron subcommand");
  });
});

// ---------------------------------------------------------------------------
// usage
// ---------------------------------------------------------------------------

const USAGE_SECRET = "usage_secret_for_tests_7731";

describe("runCli memory", () => {
  function memoryHome(extra: Record<string, unknown> = {}): string {
    const home = makeTempDir("herald-memory-");
    writeConfig(home, extra);
    return home;
  }

  test("memory path prints the three paths, or just one with --file", async () => {
    const home = memoryHome();
    const io = makeIO();
    expect(await runCli(["--home", home, "memory", "path"], io)).toBe(0);
    expect(io.out()).toBe(`soul: ${join(home, "soul.md")}\nuser: ${join(home, "user.md")}\nmemory: ${join(home, "memory.md")}\n`);
    const io2 = makeIO();
    expect(await runCli(["--home", home, "memory", "path", "--file", "soul"], io2)).toBe(0);
    expect(io2.out()).toBe(`${join(home, "soul.md")}\n`);
    expect(io2.err()).toBe("");
  });

  test("memory path/show reject an unknown --file; add/remove reject --to soul and an unknown kind", async () => {
    const home = memoryHome();
    for (const argv of [
      ["memory", "path", "--file", "nope"],
      ["memory", "show", "--file", "nope"],
      ["memory", "add", "x", "--to", "soul"],
      ["memory", "remove", "x", "--to", "nope"],
    ]) {
      const io = makeIO();
      expect(await runCli(["--home", home, ...argv], io)).toBe(1);
      expect(io.err()).toMatch(/^error: unknown --(file|to) "nope"|^error: unknown --to "soul" \(expected user\|memory\)\n$/);
      expect(io.out()).toBe("");
    }
    expect(existsSync(join(home, "memory.md"))).toBe(false);
  });

  test("memory with an unknown subcommand exits 1 and lists the known ones", async () => {
    const io = makeIO();
    expect(await runCli(["--home", memoryHome(), "memory", "forget", "x"], io)).toBe(1);
    expect(io.err()).toBe('error: unknown memory subcommand "forget". Known: show, add, patch, remove, consolidate, import, export, path\n');
  });

  test("memory add appends `- <fact>` to memory.md by default (created from the template, 0600) and to user.md with --to", async () => {
    const home = memoryHome();
    const io = makeIO();
    expect(await runCli(["--home", home, "memory", "add", "Prod runs on port 47310"], io)).toBe(0);
    expect(io.out()).toMatch(/^saved to memory\.md \(25\/2500 chars\)\n$/);
    expect(io.err()).toBe("");
    const raw = readFileSync(join(home, "memory.md"), "utf8");
    // The commented template stays on top, the entry sits on its own line.
    expect(raw.startsWith(MEMORY_TEMPLATES.memory.trimEnd())).toBe(true);
    expect(raw.endsWith("\n- Prod runs on port 47310\n")).toBe(true);
    expect(memoryEntryLines(raw)).toEqual(["- Prod runs on port 47310"]);
    expect(fileMode(join(home, "memory.md"))).toBe(0o600);
    expect(readdirSync(home).filter((entry) => entry.includes(".tmp-"))).toEqual([]);

    // --to user lands in user.md; memory.md is untouched.
    const io2 = makeIO();
    expect(await runCli(["--home", home, "memory", "add", "Prefers short answers", "--to", "user"], io2)).toBe(0);
    expect(io2.out()).toMatch(/^saved to user\.md \(23\/2500 chars\)\n$/);
    expect(memoryEntryLines(readFileSync(join(home, "user.md"), "utf8"))).toEqual(["- Prefers short answers"]);
    expect(memoryEntryLines(readFileSync(join(home, "memory.md"), "utf8"))).toEqual(["- Prod runs on port 47310"]);
  });

  test("memory add refuses an exact duplicate and leaves the file untouched", async () => {
    const home = memoryHome();
    expect(await runCli(["--home", home, "memory", "add", "Prod runs on port 47310"], makeIO())).toBe(0);
    const before = readFileSync(join(home, "memory.md"), "utf8");
    const io = makeIO();
    expect(await runCli(["--home", home, "memory", "add", "Prod runs on port 47310"], io)).toBe(1);
    expect(io.err()).toBe("error: already saved: Prod runs on port 47310\n");
    expect(io.out()).toBe("");
    expect(readFileSync(join(home, "memory.md"), "utf8")).toBe(before);
  });

  test("memory add exits 1 with the limit when the entry would overflow the file (file untouched)", async () => {
    const home = memoryHome({ memory: { memoryMaxChars: 40 } });
    expect(await runCli(["--home", home, "memory", "add", "Prod runs on port 47310"], makeIO())).toBe(0); // 25
    const before = readFileSync(join(home, "memory.md"), "utf8");
    const io = makeIO();
    expect(await runCli(["--home", home, "memory", "add", "Staging runs on port 47311"], io)).toBe(1); // 25 + 1 + 28 -> 54
    expect(io.err()).toBe(
      "error: adding it would make memory.md exceed its limit (memory.memoryMaxChars = 40 chars after comments; it would be 54)\n",
    );
    expect(io.out()).toBe("");
    expect(readFileSync(join(home, "memory.md"), "utf8")).toBe(before);
  });

  test("memory add refuses a missing or blank fact; memory remove a missing or blank substring", async () => {
    const home = memoryHome();
    // Blank arguments are "missing" at the CLI level (the usage line is printed); the module refuses them too.
    const cases: [string[], string][] = [
      [['memory', "add"], 'error: missing fact (usage: memory add "<fact>" [--to user|memory] [--project <slug>])\n'],
      [['memory', "add", "   "], 'error: missing fact (usage: memory add "<fact>" [--to user|memory] [--project <slug>])\n'],
      [["memory", "remove"], 'error: missing substring (usage: memory remove "<substring>" [--to user|memory] [--project <slug>])\n'],
      [["memory", "remove", " "], 'error: missing substring (usage: memory remove "<substring>" [--to user|memory] [--project <slug>])\n'],
    ];
    for (const [argv, error] of cases) {
      const io = makeIO();
      expect(await runCli(["--home", home, ...argv], io)).toBe(1);
      expect(io.err()).toBe(error);
    }
    expect(existsSync(join(home, "memory.md"))).toBe(false);
    // The pure functions refuse blanks independently of the CLI.
    expect(appendMemoryFact("", "  ", "memory", 2500).error).toBe("the fact is empty");
    expect(removeMemoryLines("- x\n", " ", "memory").error).toBe("the substring is empty");
  });

  test("memory remove deletes every entry containing the substring, keeps the comments, exits 1 without a match", async () => {
    const home = memoryHome();
    const io = makeIO();
    expect(await runCli(["--home", home, "memory", "add", "Prod runs on port 47310"], io)).toBe(0);
    expect(await runCli(["--home", home, "memory", "add", "Staging runs on port 47311"], io)).toBe(0);
    expect(await runCli(["--home", home, "memory", "add", "Prefers short answers"], io)).toBe(0);
    const io2 = makeIO();
    expect(await runCli(["--home", home, "memory", "remove", "runs on port"], io2)).toBe(0);
    expect(io2.out()).toMatch(/^removed 2 entries from memory\.md \(23\/2500 chars\)\n$/);
    const raw = readFileSync(join(home, "memory.md"), "utf8");
    expect(memoryEntryLines(raw)).toEqual(["- Prefers short answers"]);
    expect(raw).toContain(MEMORY_TEMPLATES.memory.trimEnd());

    const io3 = makeIO();
    expect(await runCli(["--home", home, "memory", "remove", "nope"], io3)).toBe(1);
    expect(io3.err()).toBe('error: no entry containing "nope" in memory.md\n');
    // --to user
    expect(await runCli(["--home", home, "memory", "add", "Prefers short answers", "--to", "user"], makeIO())).toBe(0);
    const io4 = makeIO();
    expect(await runCli(["--home", home, "memory", "remove", "short answers", "--to", "user"], io4)).toBe(0);
    expect(io4.out()).toMatch(/^removed 1 entry from user\.md \(0\/2500 chars\)\n$/);
    expect(existsSync(join(home, "user.md"))).toBe(true);
  });

  test("memory patch rewrites the one entry containing <old> as `- <new>` and prints the patched line", async () => {
    const home = memoryHome();
    expect(await runCli(["--home", home, "memory", "add", "Prod runs on port 47310"], makeIO())).toBe(0);
    expect(await runCli(["--home", home, "memory", "add", "Prefers short answers"], makeIO())).toBe(0);
    const before = readFileSync(join(home, "memory.md"), "utf8");
    const io = makeIO();
    expect(await runCli(["--home", home, "memory", "patch", "Prod runs on port 47310", "--with", "Prod runs on port 47311"], io)).toBe(0);
    expect(io.out()).toBe('patched memory.md: "Prod runs on port 47310" → "Prod runs on port 47311" (49/2500 chars)\n');
    expect(io.err()).toBe("");
    const raw = readFileSync(join(home, "memory.md"), "utf8");
    // Only the matched line changes: the template comment and the other entry stay byte-for-byte.
    expect(raw).toBe(before.replace("- Prod runs on port 47310", "- Prod runs on port 47311"));
    expect(memoryEntryLines(raw)).toEqual(["- Prod runs on port 47311", "- Prefers short answers"]);
    expect(fileMode(join(home, "memory.md"))).toBe(0o600);
    expect(readdirSync(home).filter((entry) => entry.includes(".tmp-"))).toEqual([]);

    // The matched line becomes `- <new text>` as a whole; a leading "- " in --with is not doubled
    // and the echoed texts are the arguments as given.
    const io2 = makeIO();
    expect(await runCli(["--home", home, "memory", "patch", "Prefers", "--with", "- Prefers short answers, in Russian"], io2)).toBe(0);
    const patched = readFileSync(join(home, "memory.md"), "utf8");
    expect(io2.out()).toBe(
      `patched memory.md: "Prefers" → "- Prefers short answers, in Russian" (${memoryContributionChars(patched)}/2500 chars)\n`,
    );
    expect(memoryEntryLines(patched)).toEqual(["- Prod runs on port 47311", "- Prefers short answers, in Russian"]);

    // --to user patches user.md; memory.md is untouched.
    expect(await runCli(["--home", home, "memory", "add", "Prefers short answers", "--to", "user"], makeIO())).toBe(0);
    const io3 = makeIO();
    expect(await runCli(["--home", home, "memory", "patch", "Prefers", "--with", "Wants short answers", "--to", "user"], io3)).toBe(0);
    expect(io3.out()).toBe(
      `patched user.md: "Prefers" → "Wants short answers" (${memoryContributionChars(readFileSync(join(home, "user.md"), "utf8"))}/2500 chars)\n`,
    );
    expect(memoryEntryLines(readFileSync(join(home, "user.md"), "utf8"))).toEqual(["- Wants short answers"]);
    expect(readFileSync(join(home, "memory.md"), "utf8")).toBe(patched);
  });

  test("memory patch refuses without a match, with an ambiguous span, with an already saved text and over the limit — the file untouched", async () => {
    const home = memoryHome({ memory: { memoryMaxChars: 60 } });
    expect(await runCli(["--home", home, "memory", "add", "Prod runs on port 47310"], makeIO())).toBe(0);
    expect(await runCli(["--home", home, "memory", "add", "Staging runs on port 47311"], makeIO())).toBe(0);
    const before = readFileSync(join(home, "memory.md"), "utf8");
    const cases: [string[], string][] = [
      [["memory", "patch", "nope", "--with", "x"], 'error: no entry containing "nope" in memory.md\n'],
      [["memory", "patch", "runs on port", "--with", "x"], 'error: ambiguous: 2 entries contain "runs on port" — name a longer span\n'],
      [["memory", "patch", "Prod", "--with", "Staging runs on port 47311"], "error: already saved: Staging runs on port 47311\n"],
      [
        ["memory", "patch", "Prod runs on port 47310", "--with", "- Production runs on port 47312 and staging on 47313"],
        // The same refusal text as `add` (spec §3.1): a hub file names its config key.
        "error: patching it would make memory.md exceed its limit (memory.memoryMaxChars = 60 chars after comments; it would be 81)\n",
      ],
    ];
    for (const [argv, error] of cases) {
      const io = makeIO();
      expect(await runCli(["--home", home, ...argv], io)).toBe(1);
      expect(io.err()).toBe(error);
      expect(io.out()).toBe("");
      expect(readFileSync(join(home, "memory.md"), "utf8")).toBe(before);
    }
    // A home without the file has nothing to patch: exit 1 and no file is created.
    const bare = memoryHome();
    const io = makeIO();
    expect(await runCli(["--home", bare, "memory", "patch", "fact", "--with", "other"], io)).toBe(1);
    expect(io.err()).toBe('error: no entry containing "fact" in memory.md\n');
    expect(existsSync(join(bare, "memory.md"))).toBe(false);
  });

  test("memory patch without --with, without the old text, with --to soul or with --file is a usage error (nothing is written)", async () => {
    const home = memoryHome();
    const usage = ' (usage: memory patch "<old>" --with "<new>" [--to user|memory] [--project <slug>])\n';
    const cases: [string[], string][] = [
      [["memory", "patch", "old"], `error: missing --with "<new>"${usage}`],
      [["memory", "patch", "old", "--with", "  "], `error: missing --with "<new>"${usage}`],
      // A `--with` without a value is caught by the argument parser (it is a value flag), never taken as the text "true".
      [["memory", "patch", "old", "--with"], 'error: --with requires a value; use --with=<value> when the value starts with "--"\n'],
      [["memory", "patch"], `error: missing old text${usage}`],
      [["memory", "patch", " "], `error: missing old text${usage}`],
      [["memory", "patch", "old", "--with", "new", "--to", "soul"], 'error: unknown --to "soul" (expected user|memory)\n'],
      // --file picks a file for show and path only: on a write verb it is a usage error, never ignored (the file is picked with --to).
      [["memory", "patch", "old", "--with", "new", "--file", "user"], `error: --file cannot be combined with patch${usage}`],
      [["memory", "patch", "old", "--with", "new", "--file=user"], `error: --file cannot be combined with patch${usage}`],
    ];
    for (const [argv, error] of cases) {
      const io = makeIO();
      expect(await runCli(["--home", home, ...argv], io)).toBe(1);
      expect(io.err()).toBe(error);
      expect(io.out()).toBe("");
    }
    expect(existsSync(join(home, "memory.md"))).toBe(false);
  });

  test("memory add/patch/remove refuse --file as a usage error (--file user, --file=user) before touching the files; show and path keep it", async () => {
    const usage: Record<string, string> = {
      add: 'memory add "<fact>" [--to user|memory] [--project <slug>]',
      patch: 'memory patch "<old>" --with "<new>" [--to user|memory] [--project <slug>]',
      remove: 'memory remove "<substring>" [--to user|memory] [--project <slug>]',
    };
    // --file picks a file for show and path only; ignored on a write verb it would append to / patch / remove from memory.md.
    const argvs: [string, string[]][] = [
      ["add", ["memory", "add", "Staging runs on port 47311", "--file", "user"]],
      ["add", ["memory", "add", "Staging runs on port 47311", "--file=user"]],
      ["patch", ["memory", "patch", "Prod", "--with", "Demo", "--file", "user"]],
      ["patch", ["memory", "patch", "Prod", "--with", "Demo", "--file=user"]],
      ["remove", ["memory", "remove", "Prod", "--file", "user"]],
      ["remove", ["memory", "remove", "Prod", "--file=user"]],
    ];
    // A home with the files: byte-identical afterwards.
    const home = memoryHome();
    writeFileSync(join(home, "memory.md"), "- Prod runs on port 47310\n");
    writeFileSync(join(home, "user.md"), "- Prefers short answers\n");
    for (const [verb, argv] of argvs) {
      const io = makeIO();
      expect(await runCli(["--home", home, ...argv], io)).toBe(1);
      expect(io.err()).toBe(`error: --file cannot be combined with ${verb} (usage: ${usage[verb]})\n`);
      expect(io.out()).toBe("");
    }
    expect(readFileSync(join(home, "memory.md"), "utf8")).toBe("- Prod runs on port 47310\n");
    expect(readFileSync(join(home, "user.md"), "utf8")).toBe("- Prefers short answers\n");
    expect(readdirSync(home).filter((entry) => entry.includes(".tmp-"))).toEqual([]);
    // A home without the files: none is created.
    const bare = memoryHome();
    for (const [verb, argv] of argvs) {
      const io = makeIO();
      expect(await runCli(["--home", bare, ...argv], io)).toBe(1);
      expect(io.err()).toBe(`error: --file cannot be combined with ${verb} (usage: ${usage[verb]})\n`);
      expect(io.out()).toBe("");
    }
    expect(existsSync(join(bare, "memory.md"))).toBe(false);
    expect(existsSync(join(bare, "user.md"))).toBe(false);
    // Before anything is read: a file that cannot be read is not what gets reported.
    const blind = memoryHome();
    mkdirSync(join(blind, "memory.md"));
    const unreadable = makeIO();
    expect(await runCli(["--home", blind, "memory", "add", "fact", "--file", "user"], unreadable)).toBe(1);
    expect(unreadable.err()).toBe(`error: --file cannot be combined with add (usage: ${usage.add})\n`);
    // The role refusal still comes first.
    for (const role of ["worker", "judge", "reflector", "curator"]) {
      const io = makeIO({ env: { HOME: home, HERALD_ROLE: role } });
      expect(await runCli(["--home", home, "memory", "add", "fact", "--file", "user"], io)).toBe(1);
      expect(io.err()).toBe(`error: memory writes are reserved for the hub session (HERALD_ROLE=${role})\n`);
    }
    // show and path keep --file: it picks the file to print.
    const one = makeIO();
    expect(await runCli(["--home", home, "memory", "show", "--file=user"], one)).toBe(0);
    expect(one.out()).toMatch(/^user\.md {2}\d+\/2500 chars \(memory\.userMaxChars\)\n- Prefers short answers\n$/);
    const pathIO = makeIO();
    expect(await runCli(["--home", home, "memory", "path", "--file=user"], pathIO)).toBe(0);
    expect(pathIO.out()).toBe(`${join(home, "user.md")}\n`);
  });

  test("memory show prints every file with <chars>/<limit> and its state; --file prints one", async () => {
    const home = memoryHome({ memory: { memoryMaxChars: 10 } });
    writeFileSync(join(home, "soul.md"), MEMORY_TEMPLATES.soul);
    writeFileSync(join(home, "user.md"), `<!-- profile -->\n- Prefers short answers\n`);
    writeFileSync(join(home, "memory.md"), `- ${"x".repeat(20)}\n`);
    const io = makeIO();
    expect(await runCli(["--home", home, "memory", "show"], io)).toBe(0);
    expect(io.out()).toBe(
      [
        `soul.md  0/1500 chars (memory.soulMaxChars) — comments only, nothing is injected\n${MEMORY_TEMPLATES.soul.trimEnd()}`,
        `user.md  23/2500 chars (memory.userMaxChars)\n<!-- profile -->\n- Prefers short answers`,
        `memory.md  22/10 chars (memory.memoryMaxChars) — over the limit: the hub and cron prompts get only the first 10\n- ${"x".repeat(20)}`,
      ].join("\n\n") + "\n",
    );
    const io2 = makeIO();
    expect(await runCli(["--home", home, "memory", "show", "--file", "user"], io2)).toBe(0);
    expect(io2.out()).toBe(`user.md  23/2500 chars (memory.userMaxChars)\n<!-- profile -->\n- Prefers short answers\n`);
    // A home without the files says so per file.
    const bare = memoryHome();
    const io3 = makeIO();
    expect(await runCli(["--home", bare, "memory", "show"], io3)).toBe(0);
    expect(io3.out()).toBe(
      [
        "soul.md  absent (herald init writes a commented template)",
        "user.md  absent (herald init writes a commented template)",
        "memory.md  absent (herald init writes a commented template)",
      ].join("\n\n") + "\n",
    );
  });

  test("memory add/remove/patch never replace a file they cannot read; memory show says unreadable", async () => {
    const home = memoryHome();
    mkdirSync(join(home, "memory.md")); // a directory with the file's name: exists, cannot be read
    const io = makeIO();
    expect(await runCli(["--home", home, "memory", "add", "fact"], io)).toBe(1);
    expect(io.err()).toBe("error: cannot read memory.md (check its permissions; nothing was changed)\n");
    const io2 = makeIO();
    expect(await runCli(["--home", home, "memory", "remove", "fact"], io2)).toBe(1);
    expect(io2.err()).toBe("error: cannot read memory.md (check its permissions; nothing was changed)\n");
    const io4 = makeIO();
    expect(await runCli(["--home", home, "memory", "patch", "fact", "--with", "other"], io4)).toBe(1);
    expect(io4.err()).toBe("error: cannot read memory.md (check its permissions; nothing was changed)\n");
    expect(statSync(join(home, "memory.md")).isDirectory()).toBe(true);
    const io3 = makeIO();
    expect(await runCli(["--home", home, "memory", "show", "--file", "memory"], io3)).toBe(0);
    expect(io3.out()).toBe("memory.md  unreadable (check its permissions) — nothing is injected\n(unreadable)\n");
  });

  test("memory add/remove/patch refuse a hub role before touching anything; show and path still work", async () => {
    const home = memoryHome();
    for (const role of ["worker", "judge", "reflector", "curator"]) {
      const io = makeIO({ env: { HOME: home, HERALD_ROLE: role } });
      expect(await runCli(["--home", home, "memory", "add", "fact"], io)).toBe(1);
      expect(io.err()).toBe(`error: memory writes are reserved for the hub session (HERALD_ROLE=${role})\n`);
      const io2 = makeIO({ env: { HOME: home, HERALD_ROLE: role } });
      expect(await runCli(["--home", home, "memory", "remove", "fact"], io2)).toBe(1);
      expect(io2.err()).toBe(`error: memory writes are reserved for the hub session (HERALD_ROLE=${role})\n`);
      const io3 = makeIO({ env: { HOME: home, HERALD_ROLE: role } });
      expect(await runCli(["--home", home, "memory", "patch", "fact", "--with", "other"], io3)).toBe(1);
      expect(io3.err()).toBe(`error: memory writes are reserved for the hub session (HERALD_ROLE=${role})\n`);
    }
    expect(existsSync(join(home, "memory.md"))).toBe(false);
    const reader = makeIO({ env: { HOME: home, HERALD_ROLE: "worker" } });
    expect(await runCli(["--home", home, "memory", "show"], reader)).toBe(0);
    expect(await runCli(["--home", home, "memory", "path"], reader)).toBe(0);
    expect(reader.err()).toBe("");
  });

  // ---- project facts (--project <slug>, memory-facts spec §3.2) ----

  /** A hub home with the projects `web` and `api` configured and a temp repo path for them. */
  function projectHome(extra: Record<string, unknown> = {}): string {
    const repo = makeTempDir("herald-memory-repo-");
    return memoryHome({ projects: [{ slug: "web", paths: [repo] }, { slug: "api", paths: [repo] }], ...extra });
  }

  const WEB_FILE = "projects/web/memory.md";

  test("memory --project with an unknown slug exits 1 on every verb and lists the configured projects; nothing is written", async () => {
    const home = projectHome();
    for (const argv of [
      ["memory", "show", "--project", "nope"],
      ["memory", "path", "--project", "nope"],
      ["memory", "add", "fact", "--project", "nope"],
      ["memory", "patch", "old", "--with", "new", "--project", "nope"],
      ["memory", "remove", "fact", "--project", "nope"],
      ["memory", "consolidate", "--project", "nope"],
    ]) {
      const io = makeIO();
      expect(await runCli(["--home", home, ...argv], io)).toBe(1);
      expect(io.err()).toBe('error: unknown project "nope" (configured: web, api)\n');
      expect(io.out()).toBe("");
    }
    expect(existsSync(join(home, "projects"))).toBe(false);
    // Without a configured project the message says so.
    const empty = makeIO();
    expect(await runCli(["--home", memoryHome(), "memory", "show", "--project", "nope"], empty)).toBe(1);
    expect(empty.err()).toBe('error: unknown project "nope" (configured: none)\n');
  });

  test("memory path --project <slug> prints the project facts file; --file and --project cannot be combined", async () => {
    const home = projectHome();
    const io = makeIO();
    expect(await runCli(["--home", home, "memory", "path", "--project", "web"], io)).toBe(0);
    expect(io.out()).toBe(`${join(home, WEB_FILE)}\n`);
    expect(io.err()).toBe("");
    // Nothing is created by a read.
    expect(existsSync(join(home, "projects"))).toBe(false);
    for (const argv of [["memory", "path", "--file", "soul", "--project", "web"], ["memory", "show", "--file", "user", "--project", "web"]]) {
      const io2 = makeIO();
      expect(await runCli(["--home", home, ...argv], io2)).toBe(1);
      expect(io2.err()).toBe(
        `error: --file cannot be combined with --project (usage: memory ${argv[1]} [--file soul|user|memory] [--project <slug>])\n`,
      );
      expect(io2.out()).toBe("");
    }
  });

  test("memory add --project creates projects/<slug>/memory.md from the template (0600, parents created) and appends; the global files stay untouched", async () => {
    const home = projectHome();
    const io = makeIO();
    expect(await runCli(["--home", home, "memory", "add", "Release is bun release", "--project", "web"], io)).toBe(0);
    expect(io.out()).toBe("saved to projects/web/memory.md (24/1500 chars)\n");
    expect(io.err()).toBe("");
    const file = join(home, WEB_FILE);
    const raw = readFileSync(file, "utf8");
    expect(raw).toBe(`${PROJECT_MEMORY_TEMPLATE}\n- Release is bun release\n`);
    expect(statSync(file).mode & 0o777).toBe(0o600);
    expect(existsSync(join(home, "projects", "api"))).toBe(false); // only the named project gets a directory
    expect(existsSync(join(home, "memory.md"))).toBe(false); // the global files are not touched

    // A second fact appends to the same file; the size line counts chars after comments.
    const io2 = makeIO();
    expect(await runCli(["--home", home, "memory", "add", "Never npm", "--project", "web"], io2)).toBe(0);
    const after = readFileSync(file, "utf8");
    expect(after).toBe(`${raw}- Never npm\n`);
    expect(io2.out()).toBe(`saved to projects/web/memory.md (${memoryContributionChars(after)}/1500 chars)\n`);

    // The core refusals name the project file.
    const dup = makeIO();
    expect(await runCli(["--home", home, "memory", "add", "Never npm", "--project", "web"], dup)).toBe(1);
    expect(dup.err()).toBe("error: already saved: Never npm\n");
    const missing = makeIO();
    expect(await runCli(["--home", home, "memory", "add", "--project", "web"], missing)).toBe(1);
    expect(missing.err()).toBe('error: missing fact (usage: memory add "<fact>" [--to user|memory] [--project <slug>])\n');
    const conflict = makeIO();
    expect(await runCli(["--home", home, "memory", "add", "fact", "--to", "user", "--project", "web"], conflict)).toBe(1);
    expect(conflict.err()).toBe('error: --to cannot be combined with --project (usage: memory add "<fact>" [--to user|memory] [--project <slug>])\n');
    expect(readFileSync(file, "utf8")).toBe(after);
  });

  test("memory add --project over the project limit exits 1 with the numbers and creates nothing", async () => {
    const home = projectHome({ memory: { projectMaxChars: 24 } });
    const io = makeIO();
    expect(await runCli(["--home", home, "memory", "add", "Release is bun release", "--project", "web"], io)).toBe(0);
    const io2 = makeIO();
    expect(await runCli(["--home", home, "memory", "add", "Never npm", "--project", "web"], io2)).toBe(1);
    expect(io2.err()).toBe(
      `error: adding it would make projects/web/memory.md exceed its limit (24 chars after comments; it would be ${24 + "- Never npm\n".length})\n`,
    );
    // A refused FIRST fact leaves no file and no directory behind.
    const tight = projectHome({ memory: { projectMaxChars: 5 } });
    const io3 = makeIO();
    expect(await runCli(["--home", tight, "memory", "add", "Release is bun release", "--project", "web"], io3)).toBe(1);
    expect(io3.err()).toMatch(/^error: adding it would make projects\/web\/memory\.md exceed its limit \(5 chars after comments; it would be 24\)\n$/);
    expect(existsSync(join(tight, "projects"))).toBe(false);
  });

  test("memory patch/remove --project work on the project file under its label; a file that cannot be read is never replaced", async () => {
    const home = projectHome();
    expect(await runCli(["--home", home, "memory", "add", "Release is bun release", "--project", "web"], makeIO())).toBe(0);
    expect(await runCli(["--home", home, "memory", "add", "Never npm", "--project", "web"], makeIO())).toBe(0);
    const file = join(home, WEB_FILE);

    const patched = makeIO();
    expect(await runCli(["--home", home, "memory", "patch", "bun release", "--with", "bun run release", "--project", "web"], patched)).toBe(0);
    const patchedRaw = readFileSync(file, "utf8");
    expect(patchedRaw).toContain("- bun run release\n");
    expect(patched.out()).toBe(
      `patched projects/web/memory.md: "bun release" → "bun run release" (${memoryContributionChars(patchedRaw)}/1500 chars)\n`,
    );

    const removed = makeIO();
    expect(await runCli(["--home", home, "memory", "remove", "npm", "--project", "web"], removed)).toBe(0);
    const removedRaw = readFileSync(file, "utf8");
    expect(removedRaw).not.toContain("npm");
    expect(removedRaw).toContain("- bun run release\n");
    expect(removed.out()).toBe(`removed 1 entry from projects/web/memory.md (${memoryContributionChars(removedRaw)}/1500 chars)\n`);

    for (const [argv, error] of [
      [["memory", "remove", "zzz", "--project", "web"], 'error: no entry containing "zzz" in projects/web/memory.md\n'],
      [["memory", "patch", "zzz", "--with", "new", "--project", "web"], 'error: no entry containing "zzz" in projects/web/memory.md\n'],
      [["memory", "remove", "zzz", "--to", "memory", "--project", "web"], 'error: --to cannot be combined with --project (usage: memory remove "<substring>" [--to user|memory] [--project <slug>])\n'],
      // --file is no write-verb flag, with or without --project.
      [["memory", "remove", "zzz", "--file", "user", "--project", "web"], 'error: --file cannot be combined with remove (usage: memory remove "<substring>" [--to user|memory] [--project <slug>])\n'],
    ] as [string[], string][]) {
      const io = makeIO();
      expect(await runCli(["--home", home, ...argv], io)).toBe(1);
      expect(io.err()).toBe(error);
    }
    expect(readFileSync(file, "utf8")).toBe(removedRaw);

    // A project file that cannot be read (a directory with its name) is refused, never replaced.
    const blind = projectHome();
    mkdirSync(join(blind, "projects", "web"), { recursive: true });
    mkdirSync(join(blind, WEB_FILE));
    for (const argv of [
      ["memory", "add", "fact", "--project", "web"],
      ["memory", "remove", "fact", "--project", "web"],
      ["memory", "patch", "fact", "--with", "other", "--project", "web"],
    ]) {
      const io = makeIO();
      expect(await runCli(["--home", blind, ...argv], io)).toBe(1);
      expect(io.err()).toBe("error: cannot read projects/web/memory.md (check its permissions; nothing was changed)\n");
    }
    expect(statSync(join(blind, WEB_FILE)).isDirectory()).toBe(true);
  });

  test("memory show lists every existing project facts file, one line each, after the three global files; --project prints one", async () => {
    const home = projectHome({ projects: [{ slug: "web", paths: ["/tmp/herald-web"] }, { slug: "api", paths: ["/tmp/herald-api"] }, { slug: "ghost", paths: ["/tmp/herald-ghost"] }] });
    writeFileSync(join(home, "soul.md"), MEMORY_TEMPLATES.soul);
    expect(await runCli(["--home", home, "memory", "add", "Release is bun release", "--project", "web"], makeIO())).toBe(0);
    mkdirSync(join(home, "projects", "api"), { recursive: true });
    writeFileSync(join(home, "projects", "api", "memory.md"), PROJECT_MEMORY_TEMPLATE); // comments only
    // ghost has no file: no line for it.

    const io = makeIO();
    expect(await runCli(["--home", home, "memory", "show"], io)).toBe(0);
    expect(io.out()).toBe(
      [
        `soul.md  0/1500 chars (memory.soulMaxChars) — comments only, nothing is injected\n${MEMORY_TEMPLATES.soul.trimEnd()}`,
        "user.md  absent (herald init writes a commented template)",
        "memory.md  absent (herald init writes a commented template)",
        [
          "projects/web/memory.md  24/1500 chars (memory.projectMaxChars)",
          "projects/api/memory.md  0/1500 chars (memory.projectMaxChars) — comments only, nothing is injected",
        ].join("\n"),
      ].join("\n\n") + "\n",
    );

    // --project prints that file with its text; a missing or unreadable one says so.
    const one = makeIO();
    expect(await runCli(["--home", home, "memory", "show", "--project", "web"], one)).toBe(0);
    expect(one.out()).toBe(`projects/web/memory.md  24/1500 chars (memory.projectMaxChars)\n${readFileSync(join(home, WEB_FILE), "utf8").trimEnd()}\n`);
    const absent = makeIO();
    expect(await runCli(["--home", home, "memory", "show", "--project", "ghost"], absent)).toBe(0);
    expect(absent.out()).toBe('projects/ghost/memory.md  absent (herald memory add "<fact>" --project ghost creates it)\n');

    // A file over its limit and an unreadable one get the same states as the global files.
    const tight = projectHome({ memory: { projectMaxChars: 10 } });
    mkdirSync(join(tight, "projects", "web"), { recursive: true });
    writeFileSync(join(tight, WEB_FILE), `- ${"x".repeat(20)}\n`); // 22 chars after comments against 10
    const over = makeIO();
    expect(await runCli(["--home", tight, "memory", "show", "--project", "web"], over)).toBe(0);
    expect(over.out()).toMatch(/^projects\/web\/memory\.md  22\/10 chars \(memory\.projectMaxChars\) — over the limit: the worker and judge prompts get only the first 10\n/);
    const blind = projectHome();
    mkdirSync(join(blind, "projects", "api", "memory.md"), { recursive: true });
    const unreadable = makeIO();
    expect(await runCli(["--home", blind, "memory", "show"], unreadable)).toBe(0);
    expect(unreadable.out()).toMatch(/\n\nprojects\/api\/memory\.md  unreadable \(check its permissions\) — nothing is injected\n$/);
    const unreadableOne = makeIO();
    expect(await runCli(["--home", blind, "memory", "show", "--project", "api"], unreadableOne)).toBe(0);
    expect(unreadableOne.out()).toBe("projects/api/memory.md  unreadable (check its permissions) — nothing is injected\n(unreadable)\n");
  });

  test("memory --project writes refuse a hub role before touching anything; show and path under --project still work", async () => {
    const home = projectHome();
    for (const role of ["worker", "judge", "reflector", "curator"]) {
      for (const argv of [
        ["memory", "add", "fact", "--project", "web"],
        ["memory", "remove", "fact", "--project", "web"],
        ["memory", "patch", "fact", "--with", "other", "--project", "web"],
        ["memory", "consolidate", "--project", "web"],
      ]) {
        const io = makeIO({ env: { HOME: home, HERALD_ROLE: role } });
        expect(await runCli(["--home", home, ...argv], io)).toBe(1);
        expect(io.err()).toBe(`error: memory writes are reserved for the hub session (HERALD_ROLE=${role})\n`);
      }
    }
    expect(existsSync(join(home, "projects"))).toBe(false);
    const reader = makeIO({ env: { HOME: home, HERALD_ROLE: "worker" } });
    expect(await runCli(["--home", home, "memory", "show", "--project", "web"], reader)).toBe(0);
    expect(await runCli(["--home", home, "memory", "path", "--project", "web"], reader)).toBe(0);
    expect(reader.err()).toBe("");
    expect(reader.out()).toContain(`${join(home, WEB_FILE)}\n`);
  });

  // ---- consolidate (Task 30, memory-facts spec §3.3) ----

  const CONSOLIDATE_ORIGINAL = `${MEMORY_TEMPLATES.memory.trimEnd()}\n\n- Prod runs on port 47310\n- Staging runs on port 47311\n`;
  const CONSOLIDATE_REPLY = "<<<MEMORY\n- Prod: port 47310; staging: port 47311\nMEMORY>>>\n";
  const CONSOLIDATED = `${MEMORY_TEMPLATES.memory.trimEnd()}\n\n- Prod: port 47310; staging: port 47311\n`;

  interface SessionCalls {
    start: StartSessionOptions[];
    prompts: string[];
    closedSessions: string[];
    closed: number;
  }

  /** A scripted consolidation session: answers `reply` (a string) or throws it (an Error); records what the CLI asked. */
  function scriptedSession(reply: string | Error): { factory: () => AgentRunner; runner: AgentRunner; calls: SessionCalls } {
    const calls: SessionCalls = { start: [], prompts: [], closedSessions: [], closed: 0 };
    const runner: AgentRunner = {
      startSession: async (opts) => {
        calls.start.push(opts);
        return { sessionId: "s-consolidate", agentCapabilities: {}, loadSessionSupported: false, systemPromptAppendSupported: true };
      },
      loadSession: async () => {
        throw new Error("consolidate never loads a session");
      },
      sendPrompt: async (_sessionId, prompt) => {
        calls.prompts.push(typeof prompt === "string" ? prompt : JSON.stringify(prompt));
        if (reply instanceof Error) throw reply;
        return { sessionId: "s-consolidate", stopReason: "end_turn", text: reply, cancelled: false };
      },
      cancel: async () => {},
      closeSession: async (sessionId) => {
        calls.closedSessions.push(sessionId);
      },
      close: async () => {
        calls.closed += 1;
      },
    };
    return { factory: () => runner, runner, calls };
  }

  /** A runner whose session must never start (the factory itself may be called: building a runner spawns nothing). */
  function neverSession(): AgentRunner {
    return {
      ...scriptedSession("").runner,
      startSession: async () => {
        throw new Error("the session must not start");
      },
    };
  }

  test("memory consolidate rewrites memory.md from the session's proposal: backup, ledger entry, atomic write, the output line", async () => {
    const home = memoryHome();
    writeFileSync(join(home, "memory.md"), CONSOLIDATE_ORIGINAL, { mode: 0o600 });
    const session = scriptedSession(CONSOLIDATE_REPLY);
    const io = makeIO({ memoryRunnerFactory: session.factory });
    expect(await runCli(["--home", home, "memory", "consolidate"], io)).toBe(0);
    expect(io.err()).toBe("");
    const before = memoryContributionChars(CONSOLIDATE_ORIGINAL);
    const after = memoryContributionChars(CONSOLIDATED);
    expect(after).toBeLessThan(before);
    expect(io.out()).toMatch(new RegExp(`^consolidated memory\\.md: ${before} → ${after} chars \\(2500\\), entries 2 → 1, backup (l_\\d+_[0-9a-f]{6})\\n$`));
    const ledgerId = /backup (l_\d+_[0-9a-f]{6})\n$/.exec(io.out())![1]!;
    // The file: the proposal behind the original comments, written atomically, mode kept.
    expect(readFileSync(join(home, "memory.md"), "utf8")).toBe(CONSOLIDATED);
    expect(fileMode(join(home, "memory.md"))).toBe(0o600);
    expect(readdirSync(home).filter((entry) => entry.includes(".tmp-"))).toEqual([]);
    // The backup holds the previous text byte-for-byte and the ledger names it.
    expect(readFileBackup(home, `.backups/${ledgerId}-memory--memory.json`)).toMatchObject({
      kind: "memory_consolidate",
      skillId: "memory/memory",
      target: join(home, "memory.md"),
      label: "memory.md",
      content: CONSOLIDATE_ORIGINAL,
    });
    const { entries } = readLedger(home);
    expect(entries).toHaveLength(1);
    expect(entries[0]).toMatchObject({
      id: ledgerId,
      action: "memory_consolidate",
      actor: "user",
      skillId: "memory/memory",
      backup: `.backups/${ledgerId}-memory--memory.json`,
    });
    expect(entries[0]!.summary).toBe(`consolidated memory.md: ${before} → ${after} chars (2500), entries 2 → 1`);
    // The session: the reflector's setup with the curator model and cwd = the hub home; closed afterwards.
    expect(session.calls.start).toEqual([{ cwd: home, model: "", systemPromptAppend: CONSOLIDATE_SYSTEM_PROMPT_APPEND }]);
    expect(session.calls.prompts[0]).toContain("Rewrite the entries of the fact file memory.md so it fits its limit again.");
    expect(session.calls.closedSessions).toEqual(["s-consolidate"]);
    expect(session.calls.closed).toBe(1);
  });

  test("memory consolidate --to user works on user.md and --project on that project's facts file; --to + --project and an unknown project are errors", async () => {
    const home = projectHome();
    const userOriginal = `<!-- me -->\n- Uses two monitors\n- Prefers short answers\n`;
    const userConsolidated = `<!-- me -->\n\n- Uses two monitors; prefers short answers\n`;
    writeFileSync(join(home, "user.md"), userOriginal);
    const user = scriptedSession("<<<MEMORY\n- Uses two monitors; prefers short answers\nMEMORY>>>");
    const io = makeIO({ memoryRunnerFactory: user.factory });
    expect(await runCli(["--home", home, "memory", "consolidate", "--to", "user"], io)).toBe(0);
    expect(io.out()).toBe(
      `consolidated user.md: ${memoryContributionChars(userOriginal)} → ${memoryContributionChars(userConsolidated)} chars (2500), entries 2 → 1, backup ${/backup (\S+)/.exec(io.out())![1]}\n`,
    );
    expect(readFileSync(join(home, "user.md"), "utf8")).toBe(userConsolidated);

    mkdirSync(join(home, "projects", "web"), { recursive: true });
    const webOriginal = `${PROJECT_MEMORY_TEMPLATE.trimEnd()}\n\n- Release is bun release\n- Tests run with bun test\n`;
    const webConsolidated = `${PROJECT_MEMORY_TEMPLATE.trimEnd()}\n\n- Release is bun release; tests run with bun test\n`;
    writeFileSync(join(home, WEB_FILE), webOriginal);
    const web = scriptedSession("<<<MEMORY\n- Release is bun release; tests run with bun test\nMEMORY>>>");
    const io2 = makeIO({ memoryRunnerFactory: web.factory });
    expect(await runCli(["--home", home, "memory", "consolidate", "--project", "web"], io2)).toBe(0);
    const webLine = new RegExp(
      `^consolidated projects/web/memory\\.md: ${memoryContributionChars(webOriginal)} → ${memoryContributionChars(webConsolidated)} chars \\(1500\\), entries 2 → 1, backup (l_\\d+_[0-9a-f]{6})\\n$`,
    );
    expect(io2.out()).toMatch(webLine);
    expect(readFileSync(join(home, WEB_FILE), "utf8")).toBe(webConsolidated);
    const webLedgerId = webLine.exec(io2.out())![1]!;
    expect(readLedger(home).entries.map((entry) => [entry.skillId, entry.backup])).toEqual([
      ["memory/user", `.backups/${/backup (\S+)/.exec(io.out())![1]}-memory--user.json`],
      ["memory/project/web", `.backups/${webLedgerId}-memory--project--web.json`],
    ]);
    expect(web.calls.start[0]!.cwd).toBe(home);

    // --to picks a global file, --project a project file: together they are a usage error before any session.
    const both = makeIO({ memoryRunnerFactory: neverSession });
    expect(await runCli(["--home", home, "memory", "consolidate", "--to", "user", "--project", "web"], both)).toBe(1);
    expect(both.err()).toBe(
      "error: --to cannot be combined with --project (usage: memory consolidate [--to user|memory] [--project <slug>] [--dry-run])\n",
    );
    const unknown = makeIO({ memoryRunnerFactory: neverSession });
    expect(await runCli(["--home", home, "memory", "consolidate", "--project", "nope"], unknown)).toBe(1);
    expect(unknown.err()).toBe('error: unknown project "nope" (configured: web, api)\n');
  });

  test("memory consolidate --dry-run prints `would consolidate …` and writes nothing", async () => {
    const home = memoryHome();
    writeFileSync(join(home, "memory.md"), CONSOLIDATE_ORIGINAL);
    const session = scriptedSession(CONSOLIDATE_REPLY);
    const io = makeIO({ memoryRunnerFactory: session.factory });
    expect(await runCli(["--home", home, "memory", "consolidate", "--dry-run"], io)).toBe(0);
    expect(io.out()).toBe(
      `would consolidate memory.md: ${memoryContributionChars(CONSOLIDATE_ORIGINAL)} → ${memoryContributionChars(CONSOLIDATED)} chars (2500), entries 2 → 1\n`,
    );
    // The session ran (the preview is the real proposal); the file, the ledger and the backups are untouched.
    expect(session.calls.prompts).toHaveLength(1);
    expect(session.calls.closed).toBe(1);
    expect(readFileSync(join(home, "memory.md"), "utf8")).toBe(CONSOLIDATE_ORIGINAL);
    expect(existsSync(join(home, "skills"))).toBe(false);
  });

  test("memory consolidate refuses --to soul and an unknown --to, and refuses under a hub role before any session starts", async () => {
    const home = memoryHome();
    writeFileSync(join(home, "memory.md"), CONSOLIDATE_ORIGINAL);
    const cases: [string[], string][] = [
      [["memory", "consolidate", "--to", "soul"], "error: consolidate works on entry files (user, memory, project facts)\n"],
      [["memory", "consolidate", "--to", "nope"], 'error: unknown --to "nope" (expected user|memory)\n'],
      // A forgotten --to is a usage error, never a silent run on memory.md.
      [["memory", "consolidate", "user"], 'error: unexpected argument "user" (usage: memory consolidate [--to user|memory] [--project <slug>] [--dry-run])\n'],
      // --file picks a file for show and path only: ignored here it would consolidate memory.md instead of user.md.
      [["memory", "consolidate", "--file", "user"], 'error: --file cannot be combined with consolidate (usage: memory consolidate [--to user|memory] [--project <slug>] [--dry-run])\n'],
      [["memory", "consolidate", "--file=user"], 'error: --file cannot be combined with consolidate (usage: memory consolidate [--to user|memory] [--project <slug>] [--dry-run])\n'],
    ];
    for (const [argv, error] of cases) {
      const io = makeIO({ memoryRunnerFactory: neverSession });
      expect(await runCli(["--home", home, ...argv], io)).toBe(1);
      expect(io.err()).toBe(error);
      expect(io.out()).toBe("");
    }
    for (const role of ["worker", "judge", "reflector", "curator"]) {
      const io = makeIO({ env: { HOME: home, HERALD_ROLE: role }, memoryRunnerFactory: neverSession });
      expect(await runCli(["--home", home, "memory", "consolidate"], io)).toBe(1);
      expect(io.err()).toBe(`error: memory writes are reserved for the hub session (HERALD_ROLE=${role})\n`);
    }
    expect(readFileSync(join(home, "memory.md"), "utf8")).toBe(CONSOLIDATE_ORIGINAL);
  });

  test("memory consolidate exits 1 with the file byte-identical on every refusal: nothing to consolidate, a failed session, an invalid proposal", async () => {
    // No file (or a comment-only one): nothing to consolidate, and no session is started.
    const empty = memoryHome();
    const quiet = makeIO({ memoryRunnerFactory: neverSession });
    expect(await runCli(["--home", empty, "memory", "consolidate"], quiet)).toBe(1);
    expect(quiet.err()).toBe("error: nothing to consolidate\n");
    expect(quiet.out()).toBe("");
    expect(existsSync(join(empty, "memory.md"))).toBe(false);

    const home = memoryHome();
    writeFileSync(join(home, "memory.md"), CONSOLIDATE_ORIGINAL);
    const cases: [string | Error, RegExp][] = [
      // The model cannot be reached (geo-block, quota, auth): the step is named.
      [new Error("FAILED_PRECONDITION (code 400): User location is not supported for the API use"), /^error: consolidate: session failed: FAILED_PRECONDITION \(code 400\): User location is not supported for the API use\n$/],
      // No markers.
      ["Here is a shorter version:\n- Prod: port 47310\n", /^error: the session output has no <<<MEMORY \.\.\. MEMORY>>> block\n$/],
      // A prose line.
      ["<<<MEMORY\n- Prod: port 47310\nStaging: port 47311\nMEMORY>>>", /^error: line 2 of the consolidated entries does not start with "- ": Staging: port 47311\n$/],
      // Grows.
      ["<<<MEMORY\n- Prod runs on port 47310\n- Staging runs on port 47311\n- Demo runs on port 47312\nMEMORY>>>", /^error: the consolidated file has more entries than before \(3 > 2\)\n$/],
      // Identical.
      ["<<<MEMORY\n- Prod runs on port 47310\n- Staging runs on port 47311\nMEMORY>>>", /^error: the consolidated file is the same as the current one\n$/],
    ];
    for (const [reply, error] of cases) {
      const session = scriptedSession(reply);
      const io = makeIO({ memoryRunnerFactory: session.factory });
      expect(await runCli(["--home", home, "memory", "consolidate"], io)).toBe(1);
      expect(io.err()).toMatch(error);
      expect(io.out()).toBe("");
      expect(readFileSync(join(home, "memory.md"), "utf8")).toBe(CONSOLIDATE_ORIGINAL);
      expect(session.calls.closed).toBe(1); // the runner is closed on every path
    }
    expect(existsSync(join(home, "skills"))).toBe(false);

    // Over the limit: the numbers, the file untouched.
    const tight = memoryHome({ memory: { memoryMaxChars: 20 } });
    const tightOriginal = "- Prod runs on port 47310\n- Staging runs on port 47311\n";
    writeFileSync(join(tight, "memory.md"), tightOriginal);
    const over = scriptedSession("<<<MEMORY\n- Prod runs on port 47310\nMEMORY>>>");
    const overIo = makeIO({ memoryRunnerFactory: over.factory });
    expect(await runCli(["--home", tight, "memory", "consolidate"], overIo)).toBe(1);
    expect(overIo.err()).toBe("error: the consolidated file would be 25 chars, over the limit of 20\n");
    expect(readFileSync(join(tight, "memory.md"), "utf8")).toBe(tightOriginal);

    // A secret (a value of the hub home's .env) in the proposal is refused too.
    const leaky = memoryHome();
    writeFileSync(join(leaky, ".env"), "TELEGRAM_BOT_TOKEN=hunter2_password\n", { mode: 0o600 });
    writeFileSync(join(leaky, "memory.md"), CONSOLIDATE_ORIGINAL);
    const leak = scriptedSession("<<<MEMORY\n- Prod runs on port 47310 (hunter2_password)\nMEMORY>>>");
    const leakIo = makeIO({ memoryRunnerFactory: leak.factory });
    expect(await runCli(["--home", leaky, "memory", "consolidate"], leakIo)).toBe(1);
    expect(leakIo.err()).toBe("error: the consolidated file contains a secret\n");
    expect(readFileSync(join(leaky, "memory.md"), "utf8")).toBe(CONSOLIDATE_ORIGINAL);
  });

  test("skill log lists the memory_consolidate entry; skill rollback memory/<kind> --entry <id> restores the previous text byte-for-byte", async () => {
    const home = memoryHome();
    writeFileSync(join(home, "memory.md"), CONSOLIDATE_ORIGINAL);
    const io = makeIO({ memoryRunnerFactory: scriptedSession(CONSOLIDATE_REPLY).factory });
    expect(await runCli(["--home", home, "memory", "consolidate"], io)).toBe(0);
    const ledgerId = /backup (l_\d+_[0-9a-f]{6})\n$/.exec(io.out())![1]!;
    const before = memoryContributionChars(CONSOLIDATE_ORIGINAL);
    const after = memoryContributionChars(CONSOLIDATED);

    const log = makeIO();
    expect(await runCli(["--home", home, "skill", "log"], log)).toBe(0);
    expect(log.out()).toMatch(
      new RegExp(
        `^\\S+  user  memory_consolidate  memory/memory  consolidated memory\\.md: ${before} → ${after} chars \\(2500\\), entries 2 → 1 \\[backup \\.backups/${ledgerId}-memory--memory\\.json\\]\\n$`,
      ),
    );

    // The undo path: the ledger id of the output line names the snapshot; the text comes back byte-for-byte.
    const back = makeIO();
    expect(await runCli(["--home", home, "skill", "rollback", "memory/memory", "--entry", ledgerId], back)).toBe(0);
    expect(back.out()).toMatch(new RegExp(`^rolled back memory/memory to \\.backups/${ledgerId}-memory--memory\\.json \\(ledger l_\\d+_[0-9a-f]{6}\\)\\n$`));
    expect(readFileSync(join(home, "memory.md"), "utf8")).toBe(CONSOLIDATE_ORIGINAL);
    // The rollback is itself in the ledger, with a snapshot of the text it replaced.
    const entries = readLedger(home).entries;
    expect(entries.map((entry) => entry.action)).toEqual(["memory_consolidate", "rollback"]);
    expect(entries[1]).toMatchObject({ id: /\(ledger (\S+)\)/.exec(back.out())![1]!, actor: "user", skillId: "memory/memory", backup: `.backups/${/\(ledger (\S+)\)/.exec(back.out())![1]}-memory--memory.json` });
    expect(readFileBackup(home, entries[1]!.backup!).content).toBe(CONSOLIDATED);
    expect(entries[1]!.summary).toBe(`rolled back memory/memory to .backups/${ledgerId}-memory--memory.json`);
    // Without --entry the newest restorable snapshot is the rollback's own, so this redoes the consolidation.
    const redo = makeIO();
    expect(await runCli(["--home", home, "skill", "rollback", "memory/memory"], redo)).toBe(0);
    expect(readFileSync(join(home, "memory.md"), "utf8")).toBe(CONSOLIDATED);
  });

  test("skill rollback memory/<kind> refuses a file without a snapshot, an unknown entry, a non-memory name and a hub role", async () => {
    const home = memoryHome();
    const none = makeIO();
    expect(await runCli(["--home", home, "skill", "rollback", "memory/user"], none)).toBe(1);
    expect(none.err()).toBe('error: no backup to roll back to for "memory/user"\n');
    // Not a fact file id: the ordinary skill lookup answers.
    const notMemory = makeIO();
    expect(await runCli(["--home", home, "skill", "rollback", "memory/soul"], notMemory)).toBe(1);
    expect(notMemory.err()).toBe('error: skill "memory/soul" not found\n');

    writeFileSync(join(home, "memory.md"), CONSOLIDATE_ORIGINAL);
    expect(await runCli(["--home", home, "memory", "consolidate"], makeIO({ memoryRunnerFactory: scriptedSession(CONSOLIDATE_REPLY).factory }))).toBe(0);
    const unknown = makeIO();
    expect(await runCli(["--home", home, "skill", "rollback", "memory/memory", "--entry", "l_1_abcdef"], unknown)).toBe(1);
    expect(unknown.err()).toBe("error: unknown ledger entry l_1_abcdef\n");
    const otherFile = makeIO();
    expect(await runCli(["--home", home, "skill", "rollback", "memory/user", "--entry", readLedger(home).entries[0]!.id], otherFile)).toBe(1);
    expect(otherFile.err()).toBe(`error: ledger entry ${readLedger(home).entries[0]!.id} has no backup for memory/user\n`);
    const worker = makeIO({ env: { HOME: home, HERALD_ROLE: "worker" } });
    expect(await runCli(["--home", home, "skill", "rollback", "memory/memory"], worker)).toBe(1);
    expect(worker.err()).toBe("error: skill writes are reserved for the hub session (HERALD_ROLE=worker)\n");
    expect(readFileSync(join(home, "memory.md"), "utf8")).toBe(CONSOLIDATED);
  });

  test("a broken config.json is reported as an error line, not a stack trace", async () => {
    const home = makeTempDir("herald-memory-bad-");
    writeFileSync(join(home, "config.json"), "{ not json");
    const io = makeIO();
    expect(await runCli(["--home", home, "memory", "show"], io)).toBe(1);
    expect(io.err()).toMatch(/^error: /);
  });
});

// ---------------------------------------------------------------------------
// memory import / export (Task 42, memory-facts II spec §4.4)
// ---------------------------------------------------------------------------

describe("runCli memory import/export", () => {
  const IMPORT_USAGE = "memory import --from-hermes [--hermes-profile <name>] [--to project:<slug>] [--dry-run]";
  const EXPORT_USAGE = "memory export --to-dir <dir> [--project <slug>] [--force]";

  function importHome(extra: Record<string, unknown> = {}): string {
    const repo = makeTempDir("herald-hermes-repo-");
    const home = makeTempDir("herald-hermes-home-");
    writeConfig(home, { projects: [{ slug: "web", paths: [repo] }], ...extra });
    return home;
  }

  /** A Hermes memory store under a fake OS home: `<HOME>/.hermes/memories` (default profile) or `<HOME>/.hermes/profiles/<name>/memories`. */
  function hermesStore(osHome: string, files: Record<string, string>, profile?: string): string {
    const dir = profile === undefined ? join(osHome, ".hermes", "memories") : join(osHome, ".hermes", "profiles", profile, "memories");
    mkdirSync(dir, { recursive: true });
    for (const [name, text] of Object.entries(files)) writeFileSync(join(dir, name), text);
    return dir;
  }

  /** Every file under `home` as `relative path + content` (the find-diff of a dry run). */
  function homeSnapshot(home: string): string[] {
    const out: string[] = [];
    const walk = (dir: string, prefix: string): void => {
      for (const entry of readdirSync(dir, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name))) {
        const relative = prefix === "" ? entry.name : `${prefix}/${entry.name}`;
        if (entry.isDirectory()) walk(join(dir, entry.name), relative);
        else out.push(`${relative}\n${readFileSync(join(dir, entry.name), "utf8")}`);
      }
    };
    walk(home, "");
    return out;
  }

  test("both verbs refuse under every hub role before touching anything", async () => {
    const home = importHome();
    const osHome = makeTempDir("hermes-oshome-");
    hermesStore(osHome, { "USER.md": "u1", "MEMORY.md": "m1" });
    const before = homeSnapshot(home);
    for (const role of ["worker", "judge", "reflector", "curator"]) {
      const refused = 'error: memory writes are reserved for the hub session (HERALD_ROLE=' + role + ")\n";
      const importIO = makeIO({ env: { HOME: osHome, HERALD_ROLE: role } });
      expect(await runCli(["--home", home, "memory", "import", "--from-hermes"], importIO)).toBe(1);
      expect(importIO.err()).toBe(refused);
      const exportIO = makeIO({ env: { HOME: osHome, HERALD_ROLE: role } });
      expect(await runCli(["--home", home, "memory", "export", "--to-dir", join(osHome, "out")], exportIO)).toBe(1);
      expect(exportIO.err()).toBe(refused);
    }
    expect(homeSnapshot(home)).toEqual(before);
    expect(existsSync(join(osHome, "out"))).toBe(false);
  });

  test("usage errors: a missing source flag, a stray argument, a wrong --to, an unknown project, a flag of the other verb, an unsafe profile", async () => {
    const home = importHome();
    const osHome = makeTempDir("hermes-oshome-");
    hermesStore(osHome, { "USER.md": "u1", "MEMORY.md": "m1" });
    const out = join(osHome, "out");
    for (const [argv, error] of [
      [["memory", "import"], `error: memory import needs --from-hermes (usage: ${IMPORT_USAGE})\n`],
      [["memory", "import", "--from-hermes", "extra"], `error: --from-hermes takes no value (usage: ${IMPORT_USAGE})\n`],
      [["memory", "import", "--from-hermes", "--to", "memory"], `error: --to takes project:<slug> (usage: ${IMPORT_USAGE})\n`],
      [["memory", "import", "--from-hermes", "--to", "project:"], `error: --to takes project:<slug> (usage: ${IMPORT_USAGE})\n`],
      [["memory", "import", "--from-hermes", "--to", "project:nope"], 'error: unknown project "nope" (configured: web)\n'],
      [["memory", "import", "--from-hermes", "--project", "web"], `error: unexpected --project (usage: ${IMPORT_USAGE})\n`],
      [["memory", "import", "--from-hermes", "--file", "user"], `error: unexpected --file (usage: ${IMPORT_USAGE})\n`],
      [["memory", "import", "--from-hermes", "--force"], `error: unexpected --force (usage: ${IMPORT_USAGE})\n`],
      [["memory", "import", "--from-hermes", "--hermes-profile", "../x"], 'error: invalid --hermes-profile "../x" (lowercase letters, numbers, - or _, starting with a letter or number)\n'],
      [["memory", "export"], `error: memory export needs --to-dir <dir> (usage: ${EXPORT_USAGE})\n`],
      [["memory", "export", "--to-dir", out, "--to", "user"], `error: unexpected --to (usage: ${EXPORT_USAGE})\n`],
      [["memory", "export", "--to-dir", out, "--dry-run"], `error: unexpected --dry-run (usage: ${EXPORT_USAGE})\n`],
      [["memory", "export", "--to-dir", out, "--project", "nope"], 'error: unknown project "nope" (configured: web)\n'],
      [["memory", "export", "extra", "--to-dir", out], `error: unexpected argument "extra" (usage: ${EXPORT_USAGE})\n`],
      [["memory", "export", "--to-dir", "   "], `error: memory export needs --to-dir <dir> (usage: ${EXPORT_USAGE})\n`],
    ] as Array<[string[], string]>) {
      const io = makeIO({ env: { HOME: osHome } });
      expect(await runCli(["--home", home, ...argv], io)).toBe(1);
      expect(io.err()).toBe(error);
    }
    expect(homeSnapshot(home)).toEqual(["config.json\n" + readFileSync(join(home, "config.json"), "utf8")]);
    expect(existsSync(out)).toBe(false);
  });

  test("import lands every entry of a Hermes store in source order; a multi-line entry is one fact; the ledger and rollback restore the previous text", async () => {
    const home = importHome();
    const existing = `${MEMORY_TEMPLATES.user}<!-- my notes -->\n- Already here\n`;
    writeFileSync(join(home, "user.md"), existing);
    const osHome = makeTempDir("hermes-oshome-");
    const store = hermesStore(osHome, { "USER.md": "u1\n§\nline one\nline two\n§\nu3", "MEMORY.md": "- m1" });
    const io = makeIO({ env: { HOME: osHome } });
    expect(await runCli(["--home", home, "memory", "import", "--from-hermes"], io)).toBe(0);
    const userAfter = readFileSync(join(home, "user.md"), "utf8");
    const userChars = memoryContributionChars(userAfter);
    const memoryAfter = readFileSync(join(home, "memory.md"), "utf8");
    const userLine = /imported into user\.md: 3 added \(\d+ → \d+ chars of 2500\), duplicates 0, not added 0 — from \S+, ledger (l_\d+_[0-9a-f]{6})\n/.exec(io.out())!;
    const memoryLine = /imported into memory\.md: 1 added \(0 → \d+ chars of 2500\), duplicates 0, not added 0 — from \S+, ledger (l_\d+_[0-9a-f]{6})\n/.exec(io.out())!;
    expect(io.out()).toBe(
      `imported into user.md: 3 added (${memoryContributionChars(existing)} → ${userChars} chars of 2500), duplicates 0, not added 0 — from ${join(store, "USER.md")}, ledger ${userLine[1]}\n` +
        "  + u1\n  + line one line two\n  + u3\n" +
        `imported into memory.md: 1 added (0 → ${memoryContributionChars(memoryAfter)} chars of 2500), duplicates 0, not added 0 — from ${join(store, "MEMORY.md")}, ledger ${memoryLine[1]}\n` +
        "  + m1\n",
    );
    expect(io.err()).toBe("");
    // Comments stay, entries follow in source order.
    expect(userAfter.startsWith(`${MEMORY_TEMPLATES.user}<!-- my notes -->\n`)).toBe(true);
    expect(memoryEntryLines(userAfter)).toEqual(["- Already here", "- u1", "- line one line two", "- u3"]);
    expect(memoryEntryLines(memoryAfter)).toEqual(["- m1"]);
    expect(fileMode(join(home, "memory.md"))).toBe(0o600);
    // One ledger entry per changed target, each with its single-file backup.
    const { entries } = readLedger(home);
    expect(entries.map((entry) => [entry.action, entry.skillId])).toEqual([
      ["import", "memory/user"],
      ["import", "memory/memory"],
    ]);
    expect(entries[0]!.id).toBe(userLine[1]);
    expect(entries[0]!.summary).toBe(`imported into user.md from ${join(store, "USER.md")}: added 3, skippedDuplicates 0, notAdded 0`);
    expect(readFileBackup(home, entries[0]!.backup!).content).toBe(existing);
    expect(readFileBackup(home, entries[0]!.backup!)).toMatchObject({ version: 1, kind: "import", skillId: "memory/user", target: join(home, "user.md"), label: "user.md" });
    // Undo: the pre-import text comes back byte-for-byte.
    const back = makeIO();
    expect(await runCli(["--home", home, "skill", "rollback", "memory/user", "--entry", entries[0]!.id], back)).toBe(0);
    expect(readFileSync(join(home, "user.md"), "utf8")).toBe(existing);
    expect(memoryEntryLines(readFileSync(join(home, "memory.md"), "utf8"))).toEqual(["- m1"]);
  });

  test("--hermes-profile reads the profile's store and --to project:<slug> routes MEMORY.md into the project facts file (created when absent); USER.md still goes to user.md", async () => {
    const home = importHome();
    const osHome = makeTempDir("hermes-oshome-");
    // The fixture sits under the lower-cased name, as Hermes stores it; the flag may be mixed-case.
    const store = hermesStore(osHome, { "USER.md": "u1", "MEMORY.md": "p1\n§\np2" }, "backup");
    const io = makeIO({ env: { HOME: osHome } });
    expect(await runCli(["--home", home, "memory", "import", "--from-hermes", "--hermes-profile", "Backup", "--to", "project:web"], io)).toBe(0);
    expect(io.err()).toBe("");
    expect(memoryEntryLines(readFileSync(join(home, "user.md"), "utf8"))).toEqual(["- u1"]);
    const facts = readFileSync(join(home, "projects/web/memory.md"), "utf8");
    expect(facts.startsWith(PROJECT_MEMORY_TEMPLATE.trimEnd())).toBe(true);
    expect(memoryEntryLines(facts)).toEqual(["- p1", "- p2"]);
    expect(fileMode(join(home, "projects/web/memory.md"))).toBe(0o600);
    expect(existsSync(join(home, "memory.md"))).toBe(false);
    expect(io.out()).toContain(`imported into projects/web/memory.md: 2 added (0 → ${memoryContributionChars(facts)} chars of 1500), duplicates 0, not added 0 — from ${join(store, "MEMORY.md")}, ledger `);
    expect(readLedger(home).entries.map((entry) => [entry.action, entry.skillId])).toEqual([
      ["import", "memory/user"],
      ["import", "memory/project/web"],
    ]);
  });

  test("duplicates are skipped (case, bullet, trailing dot, containment), counted per file, and leave no ledger entry for a file with nothing to add", async () => {
    const home = importHome();
    const userBefore = `${MEMORY_TEMPLATES.user}- U1.\n- Prefers short answers and code as-is\n`;
    writeFileSync(join(home, "user.md"), userBefore);
    writeFileSync(join(home, "memory.md"), `${MEMORY_TEMPLATES.memory}- m1\n`);
    const osHome = makeTempDir("hermes-oshome-");
    const store = hermesStore(osHome, { "USER.md": "u1\n§\nprefers short answers\n§\n- u2", "MEMORY.md": "m1\n§\nM1" });
    const io = makeIO({ env: { HOME: osHome } });
    expect(await runCli(["--home", home, "memory", "import", "--from-hermes"], io)).toBe(0);
    const userAfter = readFileSync(join(home, "user.md"), "utf8");
    const ledgerId = /, ledger (l_\d+_[0-9a-f]{6})\n/.exec(io.out())![1];
    expect(io.out()).toBe(
      `imported into user.md: 1 added (${memoryContributionChars(userBefore)} → ${memoryContributionChars(userAfter)} chars of 2500), duplicates 2, not added 0 — from ${join(store, "USER.md")}, ledger ${ledgerId}\n` +
        "  + u2\n" +
        `memory.md: nothing to add (duplicates 2) — from ${join(store, "MEMORY.md")}\n`,
    );
    expect(io.err()).toBe("");
    expect(memoryEntryLines(userAfter)).toEqual(["- U1.", "- Prefers short answers and code as-is", "- u2"]);
    expect(readFileSync(join(home, "memory.md"), "utf8")).toBe(`${MEMORY_TEMPLATES.memory}- m1\n`);
    expect(readLedger(home).entries.map((entry) => entry.skillId)).toEqual(["memory/user"]);
  });

  test("the first over-limit entry stops that file's import: the rest is reported, exit 1, the earlier entries are ledger-backed", async () => {
    const limit = memoryContributionChars(MEMORY_TEMPLATES.memory) + 10; // room for `- m1` only
    const home = importHome({ memory: { memoryMaxChars: limit } });
    const osHome = makeTempDir("hermes-oshome-");
    const store = hermesStore(osHome, { "USER.md": "u1", "MEMORY.md": "m1\n§\nsecond entry\n§\nthird" });
    const io = makeIO({ env: { HOME: osHome } });
    expect(await runCli(["--home", home, "memory", "import", "--from-hermes"], io)).toBe(1);
    const memoryAfter = readFileSync(join(home, "memory.md"), "utf8");
    expect(memoryEntryLines(memoryAfter)).toEqual(["- m1"]);
    expect(memoryEntryLines(readFileSync(join(home, "user.md"), "utf8"))).toEqual(["- u1"]);
    expect(io.out()).toMatch(/^imported into user\.md: 1 added \(0 → \d+ chars of 2500\), duplicates 0, not added 0 — from \S+, ledger l_\d+_[0-9a-f]{6}\n  \+ u1\n/);
    expect(io.out()).toMatch(
      new RegExp(
        `^imported into memory\\.md: 1 added \\(0 → ${memoryContributionChars(memoryAfter)} chars of ${limit}\\), duplicates 0, not added 2 — from \\S+, ledger (l_\\d+_[0-9a-f]{6})\\n  \\+ m1\\n  not added: second entry\\n  not added: third\\n$`,
        "m",
      ),
    );
    expect(io.err()).toBe(`error: memory.md is at its limit: 2 entries not imported — run "herald memory consolidate --to memory" and import again\n`);
    const { entries } = readLedger(home);
    expect(entries.map((entry) => entry.action)).toEqual(["import", "import"]);
    expect(entries[1]!.summary).toBe(`imported into memory.md from ${join(store, "MEMORY.md")}: added 1, skippedDuplicates 0, notAdded 2`);
  });

  test("a limit on a project facts file names the project's consolidate command", async () => {
    const limit = memoryContributionChars(PROJECT_MEMORY_TEMPLATE) + 10;
    const home = importHome({ memory: { projectMaxChars: limit } });
    const osHome = makeTempDir("hermes-oshome-");
    hermesStore(osHome, { "USER.md": "u1", "MEMORY.md": "p1\n§\nsecond entry" });
    const io = makeIO({ env: { HOME: osHome } });
    expect(await runCli(["--home", home, "memory", "import", "--from-hermes", "--to", "project:web"], io)).toBe(1);
    expect(io.err()).toBe('error: projects/web/memory.md is at its limit: 1 entry not imported — run "herald memory consolidate --project web" and import again\n');
  });

  test("when the very first entry does not fit, a real run lands nothing and says so (no file, no ledger, no `would` line)", async () => {
    const limit = memoryContributionChars(MEMORY_TEMPLATES.memory) + 2; // `- m1` alone needs 4
    const home = importHome({ memory: { memoryMaxChars: limit } });
    const osHome = makeTempDir("hermes-oshome-");
    const store = hermesStore(osHome, { "USER.md": "u1", "MEMORY.md": "m1\n§\nm2" });
    const io = makeIO({ env: { HOME: osHome } });
    expect(await runCli(["--home", home, "memory", "import", "--from-hermes"], io)).toBe(1);
    expect(io.out()).toMatch(new RegExp(`^imported into user\\.md: 1 added \\(0 → 4 chars of 2500\\), duplicates 0, not added 0 — from \\S+, ledger l_\\d+_[0-9a-f]{6}\\n  \\+ u1\\nmemory\\.md: nothing imported \\(0 added \\(0 → 0 chars of ${limit}\\), duplicates 0, not added 2\\) — from ${join(store, "MEMORY.md")}\\n  not added: m1\\n  not added: m2\\n$`));
    expect(io.err()).toBe('error: memory.md is at its limit: 2 entries not imported — run "herald memory consolidate --to memory" and import again\n');
    expect(existsSync(join(home, "memory.md"))).toBe(false);
    expect(readLedger(home).entries.map((entry) => entry.skillId)).toEqual(["memory/user"]);
  });

  test("a missing source exits 1 naming the path per file and writes nothing; the other file still imports", async () => {
    const home = importHome();
    const osHome = makeTempDir("hermes-oshome-");
    const store = hermesStore(osHome, { "MEMORY.md": "m1" });
    const io = makeIO({ env: { HOME: osHome } });
    expect(await runCli(["--home", home, "memory", "import", "--from-hermes"], io)).toBe(1);
    expect(io.out()).toBe(
      `user.md: source not found — ${join(store, "USER.md")}\n` +
        `imported into memory.md: 1 added (0 → ${memoryContributionChars(readFileSync(join(home, "memory.md"), "utf8"))} chars of 2500), duplicates 0, not added 0 — from ${join(store, "MEMORY.md")}, ledger ${/ledger (\S+)/.exec(io.out())![1]}\n  + m1\n`,
    );
    expect(io.err()).toBe(`error: Hermes memory file not found: ${join(store, "USER.md")}\n`);
    expect(existsSync(join(home, "user.md"))).toBe(false);

    // No Hermes store at all: both files are reported, the home stays as it was.
    const bare = importHome();
    const emptyOs = makeTempDir("hermes-oshome-");
    const none = makeIO({ env: { HOME: emptyOs } });
    expect(await runCli(["--home", bare, "memory", "import", "--from-hermes"], none)).toBe(1);
    expect(none.out()).toBe(`user.md: source not found — ${join(emptyOs, ".hermes", "memories", "USER.md")}\nmemory.md: source not found — ${join(emptyOs, ".hermes", "memories", "MEMORY.md")}\n`);
    expect(none.err()).toBe(
      `error: Hermes memory file not found: ${join(emptyOs, ".hermes", "memories", "USER.md")}\nerror: Hermes memory file not found: ${join(emptyOs, ".hermes", "memories", "MEMORY.md")}\n`,
    );
    expect(readdirSync(bare)).toEqual(["config.json"]);
  });

  test("--dry-run prints the plan per target and writes nothing (find-diff of the home)", async () => {
    const home = importHome();
    const osHome = makeTempDir("hermes-oshome-");
    const store = hermesStore(osHome, { "USER.md": "u1\n§\nu2", "MEMORY.md": "m1" });
    const before = homeSnapshot(home);
    const io = makeIO({ env: { HOME: osHome } });
    expect(await runCli(["--home", home, "memory", "import", "--from-hermes", "--dry-run"], io)).toBe(0);
    expect(io.err()).toBe("");
    expect(io.out()).toMatch(
      new RegExp(
        `^would import into user\\.md: 2 added \\(0 → (\\d+) chars of 2500\\), duplicates 0, not added 0 — from ${join(store, "USER.md")}\\n  \\+ u1\\n  \\+ u2\\n` +
          `would import into memory\\.md: 1 added \\(0 → (\\d+) chars of 2500\\), duplicates 0, not added 0 — from ${join(store, "MEMORY.md")}\\n  \\+ m1\\n$`,
      ),
    );
    // The planned sizes are what the real run produces.
    const real = importHome();
    expect(await runCli(["--home", real, "memory", "import", "--from-hermes"], makeIO({ env: { HOME: osHome } }))).toBe(0);
    const sizes = /\(0 → (\d+) chars of 2500\), duplicates 0, not added 0 — from \S+USER\.md/.exec(io.out())!;
    expect(sizes[1]).toBe(String(memoryContributionChars(readFileSync(join(real, "user.md"), "utf8"))));
    expect(homeSnapshot(home)).toEqual(before);
    // A dry run predicts the exit code of a partial import too.
    const limit = memoryContributionChars(MEMORY_TEMPLATES.memory) + 10;
    const tight = importHome({ memory: { memoryMaxChars: limit } });
    hermesStore(osHome, { "MEMORY.md": "m1\n§\nsecond entry" });
    const dryTight = makeIO({ env: { HOME: osHome } });
    expect(await runCli(["--home", tight, "memory", "import", "--from-hermes", "--dry-run"], dryTight)).toBe(1);
    expect(dryTight.out()).toMatch(/would import into memory\.md: 1 added .*not added 1 — from \S+\n  \+ m1\n  not added: second entry\n$/);
    expect(readdirSync(tight)).toEqual(["config.json"]);
  });

  test("export writes Hermes-format USER.md / MEMORY.md (comments stripped, §-joined) and <slug>/MEMORY.md for a project; a second run refuses to overwrite without --force", async () => {
    const home = importHome();
    writeFileSync(join(home, "user.md"), `${MEMORY_TEMPLATES.user}<!-- a note -->\n- Prefers short answers\n- Works in Russian\n`);
    writeFileSync(join(home, "memory.md"), `${MEMORY_TEMPLATES.memory}- Prod runs on port 47310\n`);
    mkdirSync(join(home, "projects", "web"), { recursive: true });
    writeFileSync(join(home, "projects/web/memory.md"), `${PROJECT_MEMORY_TEMPLATE}- Release is bun release, never npm\n`);
    const out = join(makeTempDir("hermes-export-"), "memories");
    const io = makeIO();
    expect(await runCli(["--home", home, "memory", "export", "--to-dir", out, "--project", "web"], io)).toBe(0);
    expect(io.err()).toBe("");
    expect(readFileSync(join(out, "USER.md"), "utf8")).toBe("- Prefers short answers\n§\n- Works in Russian\n");
    expect(readFileSync(join(out, "MEMORY.md"), "utf8")).toBe("- Prod runs on port 47310\n");
    expect(readFileSync(join(out, "web", "MEMORY.md"), "utf8")).toBe("- Release is bun release, never npm\n");
    expect(fileMode(join(out, "USER.md"))).toBe(0o600);
    expect(io.out()).toBe(
      `exported user.md → ${join(out, "USER.md")} (2 entries, ${"- Prefers short answers\n§\n- Works in Russian".length} chars)\n` +
        `exported memory.md → ${join(out, "MEMORY.md")} (1 entry, ${"- Prod runs on port 47310".length} chars)\n` +
        `exported projects/web/memory.md → ${join(out, "web", "MEMORY.md")} (1 entry, ${"- Release is bun release, never npm".length} chars)\n`,
    );
    // Refuses to overwrite: nothing is written, the files stay byte-identical. A target that does not
    // exist yet is only blocked by the ones that do.
    writeFileSync(join(home, "memory.md"), `${MEMORY_TEMPLATES.memory}- Staging runs on port 47311\n`);
    rmSync(join(out, "MEMORY.md"));
    rmSync(join(out, "web", "MEMORY.md"));
    const partial = makeIO();
    expect(await runCli(["--home", home, "memory", "export", "--to-dir", out, "--project", "web"], partial)).toBe(1);
    expect(partial.err()).toBe(`error: ${join(out, "USER.md")} exists — pass --force to overwrite\n`);
    expect(partial.out()).toBe(
      `memory.md → ${join(out, "MEMORY.md")} not written: the export was refused (pass --force to overwrite)\n` +
        `projects/web/memory.md → ${join(out, "web", "MEMORY.md")} not written: the export was refused (pass --force to overwrite)\n`,
    );
    expect(existsSync(join(out, "MEMORY.md"))).toBe(false);
    expect(readdirSync(join(out, "web"))).toEqual([]); // the earlier export left the directory, the refusal writes no file into it
    const again = makeIO();
    writeFileSync(join(out, "MEMORY.md"), "- Prod runs on port 47310\n");
    writeFileSync(join(out, "web", "MEMORY.md"), "- Release is bun release, never npm\n");
    expect(await runCli(["--home", home, "memory", "export", "--to-dir", out, "--project", "web"], again)).toBe(1);
    expect(again.err()).toBe(
      `error: ${join(out, "USER.md")} exists — pass --force to overwrite\n` +
        `error: ${join(out, "MEMORY.md")} exists — pass --force to overwrite\n` +
        `error: ${join(out, "web", "MEMORY.md")} exists — pass --force to overwrite\n`,
    );
    expect(again.out()).toBe("");
    writeFileSync(join(home, "memory.md"), `${MEMORY_TEMPLATES.memory}- Staging runs on port 47311\n`);
    const forced = makeIO();
    expect(await runCli(["--home", home, "memory", "export", "--to-dir", out, "--force"], forced)).toBe(0);
    expect(readFileSync(join(out, "MEMORY.md"), "utf8")).toBe("- Staging runs on port 47311\n");
    expect(readFileSync(join(out, "USER.md"), "utf8")).toBe("- Prefers short answers\n§\n- Works in Russian\n");
    expect(existsSync(join(out, "web", "MEMORY.md"))).toBe(true);
  });

  test("export skips files with nothing to export and warns over Hermes' budgets with the char count", async () => {
    const home = importHome({ memory: { userMaxChars: 5000, memoryMaxChars: 5000 } });
    const long = Array.from({ length: 20 }, (_, index) => `- fact number ${index} ${"x".repeat(50)}`);
    writeFileSync(join(home, "user.md"), `${MEMORY_TEMPLATES.user}${long.join("\n")}\n`);
    const out = join(makeTempDir("hermes-export-"), "memories");
    const io = makeIO();
    expect(await runCli(["--home", home, "memory", "export", "--to-dir", out, "--project", "web"], io)).toBe(0);
    const body = long.join("\n§\n");
    expect(io.out()).toBe(
      `exported user.md → ${join(out, "USER.md")} (20 entries, ${body.length} chars)\n` +
        `nothing to export from memory.md (no file) — ${join(out, "MEMORY.md")} not written\n` +
        `nothing to export from projects/web/memory.md (no file) — ${join(out, "web", "MEMORY.md")} not written\n`,
    );
    expect(io.err()).toBe(
      `warning: ${join(out, "USER.md")} is ${body.length} chars, over Hermes' budget of 1375 — shorten user.md (herald memory consolidate --to user) before copying the file into ~/.hermes/memories/\n`,
    );
    expect(readFileSync(join(out, "USER.md"), "utf8")).toBe(`${body}\n`);
    expect(existsSync(join(out, "MEMORY.md"))).toBe(false);
    expect(existsSync(join(out, "web"))).toBe(false);
  });

  test("round trip: an export imported into a fresh home reproduces the entries", async () => {
    const source = importHome();
    writeFileSync(join(source, "user.md"), `${MEMORY_TEMPLATES.user}- Prefers short answers\n- Works in Russian\n`);
    writeFileSync(join(source, "memory.md"), `${MEMORY_TEMPLATES.memory}- Prod runs on port 47310\n`);
    const out = join(makeTempDir("hermes-export-"), "memories");
    expect(await runCli(["--home", source, "memory", "export", "--to-dir", out], makeIO())).toBe(0);
    // Hermes reads the exported files; a new herald home imports them from the default profile store.
    const target = importHome();
    const osHome = makeTempDir("hermes-oshome-");
    hermesStore(osHome, { "USER.md": readFileSync(join(out, "USER.md"), "utf8"), "MEMORY.md": readFileSync(join(out, "MEMORY.md"), "utf8") });
    const io = makeIO({ env: { HOME: osHome } });
    expect(await runCli(["--home", target, "memory", "import", "--from-hermes"], io)).toBe(0);
    expect(memoryEntryLines(readFileSync(join(target, "user.md"), "utf8"))).toEqual(["- Prefers short answers", "- Works in Russian"]);
    expect(memoryEntryLines(readFileSync(join(target, "memory.md"), "utf8"))).toEqual(["- Prod runs on port 47310"]);
    // Re-exporting from the new home gives the same Hermes files.
    const again = join(makeTempDir("hermes-export-"), "memories");
    expect(await runCli(["--home", target, "memory", "export", "--to-dir", again], makeIO())).toBe(0);
    expect(readFileSync(join(again, "USER.md"), "utf8")).toBe(readFileSync(join(out, "USER.md"), "utf8"));
    expect(readFileSync(join(again, "MEMORY.md"), "utf8")).toBe(readFileSync(join(out, "MEMORY.md"), "utf8"));
  });

  test("the help text documents both verbs", () => {
    expect(helpText()).toContain(IMPORT_USAGE);
    expect(helpText()).toContain(EXPORT_USAGE);
  });
});

describe("runCli search", () => {
  const DAY = (day: number): number => Date.UTC(2026, 11, day, 12) / 1000; // noon UTC: the same calendar date in every test timezone

  /** A hub home whose hub.db has two tasks and two messages, dated 10–15 December 2026. */
  function searchHome(): { home: string; geoTask: string } {
    const home = makeTempDir("herald-search-");
    writeConfig(home);
    const db = openDatabase(join(home, "hub.db"));
    try {
      const geo = createTask(db, { title: "Fix the judge probe", body: "the agy judge is geo-blocked today", projectSlug: "demo", workflow: "single-pass" }, DAY(10));
      createTask(db, { title: "Cron from chat", body: "hot reload of cron jobs", projectSlug: "demo", workflow: "single-pass" }, DAY(14));
      appendMessage(db, { role: "assistant", source: "cli", content: "The judge was geo-blocked again", taskId: geo.id }, DAY(14));
      appendMessage(db, { role: "user", source: "telegram", content: "Геоблок судьи" }, DAY(15));
      return { home, geoTask: geo.id };
    } finally {
      db.close();
    }
  }

  test("prints one line per hit: date, kind, task id + status + title or message role + source, excerpt", async () => {
    const { home, geoTask } = searchHome();
    const io = makeIO();
    expect(await runCli(["--home", home, "search", "geo-block"], io)).toBe(0);
    expect(io.err()).toBe("");
    const lines = io.out().trimEnd().split("\n");
    expect(lines).toHaveLength(2);
    // "geo-block" is searched as a word prefix, so "geo-blocked" is found; the match is marked in the excerpt.
    const byKind = new Map(lines.map((line) => [line.split("  ")[1], line]));
    expect([...byKind.keys()].sort()).toEqual(["chat", "task"]);
    expect(byKind.get("task")).toMatch(new RegExp(`^2026-12-10  task  ${geoTask}  ready  Fix the judge probe  ·  the agy judge is «geo-?blocked» today$`));
    expect(byKind.get("chat")).toMatch(new RegExp(`^2026-12-14  chat  assistant cli \\(${geoTask}\\)  ·  The judge was «geo-?blocked» again$`));
  });

  test("Cyrillic queries work and match case-insensitively", async () => {
    const { home } = searchHome();
    const io = makeIO();
    expect(await runCli(["--home", home, "search", "ГЕОБЛОК"], io)).toBe(0);
    expect(io.out()).toBe("2026-12-15  chat  user telegram  ·  «Геоблок» судьи\n");
  });

  test("every query word must appear (AND)", async () => {
    const { home } = searchHome();
    const io = makeIO();
    expect(await runCli(["--home", home, "search", "judge cron"], io)).toBe(0);
    expect(io.out()).toBe('No hits for "judge cron".\n');
    const both = makeIO();
    expect(await runCli(["--home", home, "search", "judge", "geo"], both)).toBe(0);
    expect(both.out().split("\n").filter((line) => line.includes("judge"))).toHaveLength(2);
  });

  test("--tasks and --chat narrow the kinds and are exclusive together", async () => {
    const { home } = searchHome();
    const tasks = makeIO();
    expect(await runCli(["--home", home, "search", "geo", "--tasks"], tasks)).toBe(0);
    expect(tasks.out().split("\n").filter(Boolean)).toHaveLength(1); // geo-blocked task; "geo" is also in "Геоблок"? no — only one task mentions geo
    expect(tasks.out()).toContain("  task  ");
    expect(tasks.out()).not.toContain("  chat  ");
    const chat = makeIO();
    expect(await runCli(["--home", home, "search", "geo", "--chat"], chat)).toBe(0);
    expect(chat.out()).toContain("  chat  ");
    expect(chat.out()).not.toContain("  task  ");
    const both = makeIO();
    expect(await runCli(["--home", home, "search", "geo", "--tasks", "--chat"], both)).toBe(1);
    expect(both.err()).toBe("error: --tasks and --chat are exclusive\n");
    expect(both.out()).toBe("");
  });

  test("--limit bounds the number of lines", async () => {
    const { home } = searchHome();
    const one = makeIO();
    expect(await runCli(["--home", home, "search", "geo-block", "--limit", "1"], one)).toBe(0);
    expect(one.out().trimEnd().split("\n")).toHaveLength(1);
    const ceiling = makeIO();
    expect(await runCli(["--home", home, "search", "geo", "--limit", "100"], ceiling)).toBe(0); // the upper bound is inclusive
    for (const bad of ["0", "abc", "101", "2.5", "0x10", "1e2", " 5 "]) {
      const io = makeIO();
      expect(await runCli(["--home", home, "search", "geo", "--limit", bad], io)).toBe(1);
      expect(io.err()).toBe(`error: --limit must be an integer between 1 and 100 (got "${bad}")\n`);
    }
  });

  test("--since keeps hits from that local date on", async () => {
    const { home } = searchHome();
    const io = makeIO();
    expect(await runCli(["--home", home, "search", "geo", "--since", "2026-12-12"], io)).toBe(0);
    expect(io.out()).not.toContain("2026-12-10");
    expect(io.out()).toContain("2026-12-14");
    const bad = makeIO();
    expect(await runCli(["--home", home, "search", "geo", "--since", "2026-13-01"], bad)).toBe(1);
    expect(bad.err()).toBe('error: --since must be a date YYYY-MM-DD (got "2026-13-01")\n');
    const text = makeIO();
    expect(await runCli(["--home", home, "search", "geo", "--since", "yesterday"], text)).toBe(1);
    expect(text.err()).toBe('error: --since must be a date YYYY-MM-DD (got "yesterday")\n');
  });

  test("--json prints { query, hits } with the hit records", async () => {
    const { home, geoTask } = searchHome();
    const io = makeIO();
    expect(await runCli(["--home", home, "search", "geo-block", "--tasks", "--json"], io)).toBe(0);
    const parsed = JSON.parse(io.out()) as { query: string; hits: Array<Record<string, unknown>> };
    expect(parsed.query).toBe("geo-block");
    expect(parsed.hits).toHaveLength(1);
    expect(parsed.hits[0]).toMatchObject({ kind: "tasks", id: geoTask, status: "ready", title: "Fix the judge probe" });
    expect(typeof parsed.hits[0]!.score).toBe("number");
    expect(String(parsed.hits[0]!.excerpt)).toContain("«geo-blocked»");
    expect(Number(parsed.hits[0]!.createdAt)).toBe(Date.UTC(2026, 11, 10, 12) / 1000);
  });

  test("usage errors: missing query, a query without words, --limit without a value", async () => {
    const { home } = searchHome();
    const missing = makeIO();
    expect(await runCli(["--home", home, "search"], missing)).toBe(1);
    expect(missing.err()).toContain('error: missing query (usage: herald search "<query>"');
    const punct = makeIO();
    expect(await runCli(["--home", home, "search", "...", '""'], punct)).toBe(1);
    expect(punct.err()).toBe("error: search: empty query\n");
    const noValue = makeIO();
    expect(await runCli(["--home", home, "search", "geo", "--limit", "--json"], noValue)).toBe(1);
    expect(noValue.err()).toContain("--limit requires a value");
  });

  test("a hub home without hub.db is refused instead of creating an empty database", async () => {
    const home = makeTempDir("herald-search-empty-");
    const io = makeIO();
    expect(await runCli(["--home", home, "search", "geo"], io)).toBe(1);
    expect(io.err()).toBe(`error: no hub database at ${join(home, "hub.db")} — nothing to search yet\n`);
    expect(existsSync(join(home, "hub.db"))).toBe(false);
  });

  /** Memory files with facts: user.md, memory.md and the facts file of the configured project `herald` (one entry each after the comments). */
  function writeFacts(home: string): void {
    writeConfig(home, { projects: [{ slug: "herald", paths: [home] }] });
    writeFileSync(join(home, "user.md"), "<!-- profile -->\nПользователь: отвечает на русском\n\nPrefers concise answers\n");
    writeFileSync(join(home, "memory.md"), "Work projects live in ~/Desktop/Работа/\nТесты: bun test && bun x tsc --noEmit\n");
    mkdirSync(join(home, "projects", "herald"), { recursive: true });
    writeFileSync(join(home, "projects", "herald", "memory.md"), "<!-- facts -->\nRun gates: bun test before every merge\n");
  }

  test("--facts scans user.md, memory.md and every project's facts file instead of the database (memory-facts II spec §4.3)", async () => {
    const { home } = searchHome(); // the database has a geo-block task and messages: none of them is a facts hit
    writeFacts(home);
    const io = makeIO();
    expect(await runCli(["--home", home, "search", "bun", "--facts"], io)).toBe(0);
    expect(io.err()).toBe("");
    expect(io.out()).toBe(
      [
        "facts  memory#2  memory.md  ·  Тесты: «bun» test && «bun» x tsc --noEmit",
        "facts  project/herald#1  project herald facts  ·  Run gates: «bun» test before every merge",
      ].join("\n") + "\n",
    );
    const none = makeIO();
    expect(await runCli(["--home", home, "search", "bun nothing", "--facts"], none)).toBe(0); // every word must appear
    expect(none.out()).toBe('No hits for "bun nothing".\n');
    const cyrillic = makeIO();
    expect(await runCli(["--home", home, "search", "РУССКОМ", "--facts", "--limit", "1"], cyrillic)).toBe(0);
    expect(cyrillic.out()).toBe("facts  user#1  user.md  ·  Пользователь: отвечает на «русском»\n");
  });

  test("--facts --json prints { query, hits } with facts rows of exactly kind, id, title, excerpt", async () => {
    const { home } = searchHome();
    writeFacts(home);
    const io = makeIO();
    expect(await runCli(["--home", home, "search", "gates", "--facts", "--json"], io)).toBe(0);
    const parsed = JSON.parse(io.out()) as { query: string; hits: Array<Record<string, unknown>> };
    expect(parsed.query).toBe("gates");
    expect(parsed.hits).toHaveLength(1);
    expect(Object.keys(parsed.hits[0]!)).toEqual(["kind", "id", "title", "excerpt"]);
    expect(parsed.hits[0]).toEqual({ kind: "facts", id: "project/herald#1", title: "project herald facts", excerpt: "Run «gates»: bun test before every merge" });
  });

  test("--facts is exclusive with --tasks and --chat (the --tasks/--chat message is unchanged)", async () => {
    const { home } = searchHome();
    const cases: Array<[string[], string]> = [
      [["--facts", "--tasks"], "--tasks and --facts"],
      [["--chat", "--facts"], "--chat and --facts"],
      [["--tasks", "--chat", "--facts"], "--tasks, --chat and --facts"],
    ];
    for (const [flags, names] of cases) {
      const io = makeIO();
      expect(await runCli(["--home", home, "search", "geo", ...flags], io)).toBe(1);
      expect(io.err()).toBe(`error: ${names} are exclusive\n`);
      expect(io.out()).toBe("");
    }
  });

  test("--facts needs no hub database: a home whose daemon never started is searchable and nothing is created", async () => {
    const home = makeTempDir("herald-search-facts-");
    writeFacts(home);
    const io = makeIO();
    expect(await runCli(["--home", home, "search", "gates", "--facts"], io)).toBe(0);
    expect(io.err()).toBe("");
    expect(io.out()).toBe("facts  project/herald#1  project herald facts  ·  Run «gates»: bun test before every merge\n");
    expect(existsSync(join(home, "hub.db"))).toBe(false);
    // Without --facts the same home is still refused.
    const plain = makeIO();
    expect(await runCli(["--home", home, "search", "gates"], plain)).toBe(1);
    expect(plain.err()).toBe(`error: no hub database at ${join(home, "hub.db")} — nothing to search yet\n`);
  });

  test("--since does not filter facts (entries carry no timestamp); an empty facts query is still an error", async () => {
    const { home } = searchHome();
    writeFacts(home);
    const io = makeIO();
    expect(await runCli(["--home", home, "search", "gates", "--facts", "--since", "2999-01-01"], io)).toBe(0);
    expect(io.out()).toContain("facts  project/herald#1  ");
    const empty = makeIO();
    expect(await runCli(["--home", home, "search", "...", "--facts"], empty)).toBe(1);
    expect(empty.err()).toBe("error: search: empty query\n");
  });

  test("without --facts the memory files are not searched: the default search is unchanged", async () => {
    const { home, geoTask } = searchHome();
    writeFacts(home);
    writeFileSync(join(home, "memory.md"), "the judge is geo-blocked in memory.md too\n");
    const io = makeIO();
    expect(await runCli(["--home", home, "search", "geo-block", "--tasks"], io)).toBe(0);
    expect(io.out().trimEnd().split("\n")).toHaveLength(1);
    expect(io.out()).toContain(`task  ${geoTask}`);
    expect(io.out()).not.toContain("facts  ");
    const all = makeIO();
    expect(await runCli(["--home", home, "search", "Работа"], all)).toBe(0); // a word only the memory files carry
    expect(all.out()).toBe('No hits for "Работа".\n');
  });

  test("the help text documents the command", () => {
    expect(helpText()).toContain('search "<query>" [--limit 20] [--tasks|--chat|--facts] [--since <YYYY-MM-DD>] [--json]');
  });
});

describe("runCli usage", () => {
  test("prints redacted output through the injected runUsage", async () => {
    const home = makeTempDir("herald-usage-");
    writeConfig(home);
    writeFileSync(join(home, ".env"), "TELEGRAM_BOT_TOKEN=supersecrettoken123\n");
    const io = makeIO({
      runUsage: async () => ({ code: 0, stdout: "usage: 42 tokens supersecrettoken123", stderr: "" }),
    });
    const code = await runCli(["--home", home, "usage"], io);
    expect(code).toBe(0);
    expect(io.out()).toContain("[REDACTED]");
    expect(io.out()).toContain("42 tokens");
    expect(io.out()).not.toContain("supersecrettoken123");
  });

  test("propagates a non-zero exit code and stderr", async () => {
    const home = makeTempDir("herald-usage2-");
    writeConfig(home);
    const io = makeIO({
      runUsage: async () => ({ code: 3, stdout: "", stderr: "agy exploded" }),
    });
    const code = await runCli(["--home", home, "usage"], io);
    expect(code).toBe(3);
    expect(io.err()).toContain("agy exploded");
  });

  test("a spawn failure reports the agy CLI as missing", async () => {
    const home = makeTempDir("herald-usage3-");
    writeConfig(home);
    const io = makeIO({
      runUsage: async () => {
        throw new Error("spawn ENOENT");
      },
    });
    const code = await runCli(["--home", home, "usage"], io);
    expect(code).toBe(1);
    expect(io.err()).toContain("agy usage");
    expect(io.err()).toContain("installed");
  });

  test("redacts .env secrets even without a config.json (usage needs no config)", async () => {
    const home = makeTempDir("herald-usage4-");
    mkdirSync(home, { recursive: true });
    writeFileSync(join(home, ".env"), `TELEGRAM_BOT_TOKEN=${USAGE_SECRET}\n`, { mode: 0o600 });
    const io = makeIO({
      runUsage: async () => ({ code: 0, stdout: `usage: 1 token ${USAGE_SECRET}`, stderr: "" }),
    });
    expect(await runCli(["--home", home, "usage"], io)).toBe(0);
    expect(io.out()).toContain("usage: 1 token [REDACTED]");
    expect(io.out()).not.toContain(USAGE_SECRET);
  });
});

describe("loadRedactionSecrets", () => {
  test("reads .env + daemon.token without touching config.json; malformed .env still yields daemon.token; nothing at all yields []", () => {
    const home = makeTempDir("herald-reduction-");
    mkdirSync(home, { recursive: true });
    writeFileSync(join(home, ".env"), `TELEGRAM_BOT_TOKEN=${USAGE_SECRET}\nCUSTOM=other-value\n`, { mode: 0o600 });
    writeToken(home, "daemon_tok_for_reduction");
    // No config.json at all, then a broken one: both must give the same secrets.
    expect(loadRedactionSecrets(home).sort()).toEqual(["daemon_tok_for_reduction", "other-value", USAGE_SECRET].sort());
    writeFileSync(join(home, "config.json"), "{ broken config", "utf8");
    expect(loadRedactionSecrets(home).sort()).toEqual(["daemon_tok_for_reduction", "other-value", USAGE_SECRET].sort());
    // A malformed .env (no `=` on a line) throws inside loadSecrets: the .env
    // values are lost, but daemon.token is read independently so DAEMON_TOKEN
    // stays redacted. Fail closed: an unreadable daemon.token throws (runCli
    // prints the error and exits 1) rather than printing unredacted output.
    writeFileSync(join(home, ".env"), "no equals sign on this line\n", "utf8");
    expect(loadRedactionSecrets(home)).toEqual(["daemon_tok_for_reduction"]);
    rmSync(join(home, "daemon.token"));
    expect(loadRedactionSecrets(home)).toEqual([]);
    expect(loadRedactionSecrets(join(home, "missing"))).toEqual([]);
  });
});

// ---------------------------------------------------------------------------
// chat exit code
// ---------------------------------------------------------------------------

describe("runCli chat", () => {
  test("exits 1 (not 0) when the daemon is unreachable; the token is required first", async () => {
    const home = makeTempDir("herald-chat-");
    writeConfig(home, { wsPort: 47401 });
    const noToken = makeIO();
    expect(await runCli(["--home", home, "chat"], noToken)).toBe(1);
    expect(noToken.err()).toContain("daemon token not found");

    writeToken(home);
    const io = makeIO();
    expect(await runCli(["--home", home, "chat"], io)).toBe(1);
    expect(io.out()).toContain("Cannot connect to ws://127.0.0.1:47401");
    expect(io.out()).toContain("is `herald daemon` running?");
  }, 20_000);

  test("a broken config.json is reported as an error line, not a stack trace", async () => {
    const home = makeTempDir("herald-chat2-");
    writeConfig(home);
    writeToken(home);
    writeFileSync(join(home, "config.json"), "{ broken config", "utf8");
    const io = makeIO();
    expect(await runCli(["--home", home, "chat"], io)).toBe(1);
    expect(io.err()).toContain("error: Invalid JSON in");
  });
});

// ---------------------------------------------------------------------------
// README <-> help text consistency
// ---------------------------------------------------------------------------

describe("README CLI reference", () => {
  const readme = readFileSync(join(import.meta.dir, "..", "README.md"), "utf8");

  test("every top-level command and Task 11/12 flag of the help text is documented in README", () => {
    const help = helpText();
    // Top-level commands from the help's command list.
    const commands = ["init", "doctor", "logs", "daemon", "chat", "ui", "task", "project", "cron", "memory", "send", "skill", "curator", "usage", "stats", "retro", "service"];
    for (const command of commands) {
      // Each command starts its own line in the help text (with or without flags).
      expect(help).toMatch(new RegExp(`\\n  ${command}(?: |\\n)`));
      expect(readme).toContain(`\`herald ${command}`);
    }
    for (const needle of [
      // Markdown tables escape `|` inside inline code as `\|`.
      "--template personal-direct\\|work-pr-gated\\|none",
      "task retry <id>",
      "task cancel <id>",
      "task approve",
      "task deny",
      "--lines <n>",
      "--json",
      "service install",
      "skill validate",
      "skill create --name <n> --description",
      "skill patch <name>",
      "--mode append",
      "skill enable",
      "skill move <name> --to profile",
      "skill export <name> --to-repo <slug>",
      "skill proposals list [--json]",
      "skill rollback <name> [--entry <ledger-id>]",
      "--scope profile\\|project\\|repo",
      // Task 17: the curator command family (help rows + README rows).
      "curator status",
      "curator usage",
      "curator run [--no-consolidate]",
      "curator pause",
      "curator resume",
      "curator pin <name>",
      "curator unpin <name>",
      "curator archive <name>",
      "curator restore <name>",
      "curator prune",
      // Task 19: the "Files and photos" section and its key facts.
      "## Files and photos",
      "MEDIA:/absolute/path/to/report.pdf",
      "telegram.maxAttachmentBytes",
      "telegram.maxInboundBytes",
      "telegram.longMessages",
      "/attach <path>",
      "⚠️ attachment not sent",
      // Task 20: send + cron jobs without a model.
      'send "<text>" [--ask] [--json]',
      "Cron jobs without a model",
      // Task 21: cron from chat — add|remove|pause|resume, hot reload, /loop.
      "cron add --id <id>",
      "cron remove <id>",
      "cron pause <id>",
      "cron resume <id>",
      "note: daemon not running — the change applies on its next start",
      "Cron from chat",
      "POST /api/cron/reload",
      "/loop stop <id>",
      "/loop list",
      // Task 40: cron jobs carry project facts — the flag, the paragraph, the doctor warning.
      "[--paused] [--project <slug>]",
      "`--project <slug>` names a configured project",
      "`project` (when set), last run, status and next run",
      "warns on a cron job whose `project` is no longer configured",
      "Never in the hub chat prompt or in cron jobs without `--project`",
      "--project herald --prompt",
      // Task 24: search over tasks and chat history — the section, the CLI row, /search.
      // Task 41: `--facts` scans the memory files; `/search facts <query>` from chat.
      "## Search",
      'search "<query>" [--limit 20] [--tasks\\|--chat\\|--facts] [--since <YYYY-MM-DD>] [--json]',
      "/search <query>",
      "/search facts <query>",
      "search: empty query",
      // Task 22: event hooks — the section, every event name and the contract facts.
      "## Event hooks",
      "`daemon_started`",
      "`task_started`",
      "`task_finished`",
      "`task_recovered`",
      "`approval_needed`",
      "`approval_resolved`",
      "`cron_fired`",
      "`skill_proposed`",
      "`skill_learned`",
      "HERALD_EVENT",
      "HERALD_HOME",
      "HERALD_HOOK",
      "hooks.enabled",
      "hooks.timeoutSec",
      "examples/hooks/task_finished.sh",
      "#!/bin/sh",
      // Task 23: memory and persona — the section, the files, the limits and the CLI rows.
      "## Memory and persona",
      // Task 29: every row gained [--project <slug>].
      "`herald memory show [--file soul\\|user\\|memory] [--project <slug>]`",
      "`herald memory add \"<fact>\" [--to user\\|memory] [--project <slug>]`",
      // Task 28: memory patch — the CLI row, its output line and the section sentence.
      "`herald memory patch \"<old>\" --with \"<new>\" [--to user\\|memory] [--project <slug>]`",
      "`patched <file>: \"<old>\" → \"<new>\" (<chars>/<limit> chars)`",
      "`herald memory patch \"<old words>\" --with \"<new text>\"`",
      "`herald memory remove \"<substring>\" [--to user\\|memory] [--project <slug>]`",
      // Task 30: memory consolidate — the CLI row, its output line, the config key, the undo path and the "full file" paragraph.
      "`herald memory consolidate [--to user\\|memory] [--project <slug>] [--dry-run]`",
      "`consolidated <file>: <before> → <after> chars (<limit>), entries <n1> → <n2>, backup <ledger-id>`",
      "`would consolidate <file>: …`",
      "`memory.consolidateTimeoutSec`",
      "`memory.autoConsolidate`",
      "**When the file is full.**",
      "`herald skill rollback memory/<kind> --entry <ledger-id>`",
      "When memory add refuses because the file is at its limit",
      "`run \"herald memory consolidate --to <kind> [--project <slug>]\"`",
      "`herald memory path [--file soul\\|user\\|memory] [--project <slug>]`",
      // Task 42: Hermes memory import/export — the two rows, the report lines, the paragraph and the copy sentence.
      "`herald memory import --from-hermes [--hermes-profile <name>] [--to project:<slug>] [--dry-run]`",
      "`herald memory export --to-dir <dir> [--project <slug>] [--force]`",
      "`imported into <file>: <n> added (<before> → <after> chars of <limit>), duplicates <n>, not added <n> — from <source>, ledger <id>`",
      "`would import into <file>: …`",
      "`exported <file> → <path> (<n> entries, <chars> chars)`",
      "**Hermes memory in and out.**",
      "Hermes has no import command",
      "`~/.hermes/memories/`",
      // Task 29: project facts — the config key, the file, the appendix header and the error text.
      "`memory.projectMaxChars`",
      "`~/.herald/projects/<slug>/memory.md`",
      "`Project facts (<slug>) — what is true about this repository in every task:`",
      "`error: unknown project \"<slug>\" (configured: a, b)`",
      "`--project <slug>`",
      "`memory.soulMaxChars`",
      "`memory.userMaxChars`",
      "`memory.memoryMaxChars`",
      "`~/.herald/soul.md`",
      "`~/.herald/user.md`",
      "`~/.herald/memory.md`",
      "`~/.herald/workflows/*.md`",
      "`soul.md`, `user.md` and `memory.md` as commented templates",
      // Task 25: the Hermes skill bridge — import, export --to-dir and the README section.
      "skill import --from <path> [--all] [--force] [--dry-run] [--scope profile\\|project --project <slug>] [--shorten-description]",
      "**Long descriptions.**",
      "description shortened to <n> chars",
      "skill export <name> --to-repo <slug> \\| --to-dir <path> [--force]",
      "### Using Hermes skills in herald",
      "**What transfers unchanged.**",
      "**What needs adaptation.**",
      "`skill_manage`",
      "`memory`",
      "`kanban_*`",
      "would import",
      // Multi-repo umbrella groups & --discover-subrepos
      "--discover-subrepos",
      "[--group <g>]",
      "projects[].group",
      // Explicit task branch flag
      "--branch <name>",
    ]) {
      expect(readme).toContain(needle);
    }
    expect(help).toContain("--branch <name>");
    // The new section sits between Files and photos and Security notes.
    const filesSection = readme.indexOf("## Files and photos");
    const cronSection = readme.indexOf("## Cron jobs");
    const securitySection = readme.indexOf("## Security notes");
    expect(filesSection).toBeGreaterThan(cronSection);
    expect(filesSection).toBeLessThan(securitySection);
    const hooksSection = readme.indexOf("## Event hooks");
    expect(hooksSection).toBeGreaterThan(filesSection);
    expect(hooksSection).toBeLessThan(securitySection);
    const memorySection = readme.indexOf("## Memory and persona");
    expect(memorySection).toBeGreaterThan(hooksSection);
    expect(memorySection).toBeLessThan(securitySection);
  });

  test("documents every slash command the chat client and the hub actually implement", () => {
    // Derived from the implementations, so docs and code cannot drift apart
    // silently: client-side tokens (exit/approve/deny aliases) come from
    // parseChatInput's tables, hub-side ones from HubOrchestrator.handleCommand.
    expect([...CHAT_SLASH_COMMANDS].sort()).toEqual([
      "/a",
      "/approve",
      "/attach",
      "/d",
      "/deny",
      "/exit",
      "/q",
      "/quit",
    ]);
    for (const slash of CHAT_SLASH_COMMANDS) {
      expect(readme).toContain(slash);
    }
    // Bare "/a", "/d", "/q" are substrings of "/approve", "/deny", "/quit":
    // pin the exact alias phrases so an undocumented alias cannot slip through.
    expect(readme).toContain("(aliases `/a`, `/d`)");
    expect(readme).toContain("(`/quit`, `/q`)");
    expect([...HubOrchestrator.CHAT_COMMANDS]).toEqual([
      "new",
      "stop",
      "usage",
      "status",
      "tasks",
      "skills",
      "loop",
      "search",
      "model",
      "intake",
      "sleep",
      "task",
      "wave",
      "update",
      "retro",
      "doctor",
    ]);
    expect(HubOrchestrator.CHAT_COMMANDS).not.toContain("upgrade");
    expect(CHAT_SLASH_COMMANDS.has("/upgrade")).toBe(false);
    for (const name of HubOrchestrator.CHAT_COMMANDS) {
      expect(readme).toContain(`/${name}`);
    }
  });
});

// ---------------------------------------------------------------------------
// service (launchd) — every invocation passes `--init launchd`: without it the
// platform decides (launchd on macOS, systemd on Linux), and these tests
// assert the plist and the launchctl calls
// ---------------------------------------------------------------------------

describe("runCli service", () => {
  function fakeLaunchctl(results?: Array<{ code: number; stdout: string; stderr: string }>): {
    calls: string[][];
    runner: LaunchctlRunner;
  } {
    const calls: string[][] = [];
    let index = 0;
    const runner: LaunchctlRunner = async (args) => {
      calls.push(args);
      const next = results?.[index];
      index += 1;
      return next ?? { code: 0, stdout: "", stderr: "" };
    };
    return { calls, runner };
  }

  test("install writes the plist under the temp OS home and bootstraps gui/<uid>", async () => {
    const osHome = makeTempDir("herald-svc-os-");
    const hubHome = makeTempDir("herald-svc-hub-");
    writeConfig(hubHome, { profile: "work" });
    const { calls, runner } = fakeLaunchctl();
    const io = makeIO({
      env: { HOME: osHome },
      runLaunchctl: runner,
      bunPath: "/fake/bun",
      cliScriptPath: "/fake/herald/src/cli.ts",
    });

    const code = await runCli(["--home", hubHome, "service", "install", "--init", "launchd"], io);
    expect(code).toBe(0);

    const plistPath = join(osHome, "Library", "LaunchAgents", "com.herald.work.plist");
    expect(existsSync(plistPath)).toBe(true);
    expect(fileMode(plistPath)).toBe(0o600);
    const uid = typeof process.getuid === "function" ? process.getuid() : 501;
    expect(calls.some((args) => args[0] === "bootstrap" && args[1] === `gui/${uid}` && args[2] === plistPath)).toBe(true);

    const plist = readFileSync(plistPath, "utf8");
    expect(plist).toContain("<string>daemon</string>");
    expect(plist).toContain(`<string>--home</string>`);
    expect(plist).toContain(`<string>${hubHome}</string>`);
    expect(plist).toContain("HERALD_HOME");
    expect(plist).not.toContain("test_daemon_token");

    const summary = lastJsonLine(io.out()) as { installed: boolean; label: string; plistPath: string };
    expect(summary.installed).toBe(true);
    expect(summary.label).toBe("com.herald.work");
    expect(summary.plistPath).toBe(plistPath);
  });

  test("status reports loaded via launchctl print and never touches the real home", async () => {
    const osHome = makeTempDir("herald-svc-os2-");
    const hubHome = makeTempDir("herald-svc-hub2-");
    writeConfig(hubHome, { profile: "my profile" });
    const { calls, runner } = fakeLaunchctl([{ code: 0, stdout: "state = running", stderr: "" }]);
    const io = makeIO({ env: { HOME: osHome }, runLaunchctl: runner });

    const code = await runCli(["--home", hubHome, "service", "status", "--init", "launchd"], io);
    expect(code).toBe(0);
    const uid = typeof process.getuid === "function" ? process.getuid() : 501;
    expect(calls).toEqual([["print", `gui/${uid}/com.herald.my-profile`]]);
    const summary = JSON.parse(io.out().trim()) as { loaded: boolean };
    expect(summary.loaded).toBe(true);
    expect(existsSync(join(osHome, "Library", "LaunchAgents"))).toBe(false);
  });

  test("status with a non-zero launchctl exit reports loaded=false and state=not-installed", async () => {
    const osHome = makeTempDir("herald-svc-os3-");
    const hubHome = makeTempDir("herald-svc-hub3-");
    writeConfig(hubHome);
    const { runner } = fakeLaunchctl([{ code: 3, stdout: "", stderr: "Could not find service" }]);
    const io = makeIO({ env: { HOME: osHome }, runLaunchctl: runner });
    expect(await runCli(["--home", hubHome, "service", "status", "--init", "launchd"], io)).toBe(0);
    const status = JSON.parse(io.out().trim()) as { loaded: boolean; installed: boolean; state: string; running: boolean };
    expect(status.loaded).toBe(false);
    expect(status.installed).toBe(false);
    expect(status.state).toBe("not-installed");
    expect(status.running).toBe(false);
  });

  test("status distinguishes installed-but-stopped (booted out) from running", async () => {
    const osHome = makeTempDir("herald-svc-os7-");
    const hubHome = makeTempDir("herald-svc-hub7-");
    writeConfig(hubHome, { profile: "work" });
    await runCli(
      ["--home", hubHome, "service", "install", "--init", "launchd"],
      makeIO({ env: { HOME: osHome }, runLaunchctl: fakeLaunchctl().runner }),
    );

    const bootedOut = fakeLaunchctl([{ code: 113, stdout: "", stderr: "Could not find service" }]);
    const stoppedIo = makeIO({ env: { HOME: osHome }, runLaunchctl: bootedOut.runner });
    expect(await runCli(["--home", hubHome, "service", "status", "--init", "launchd"], stoppedIo)).toBe(0);
    const stopped = JSON.parse(stoppedIo.out().trim()) as { state: string; installed: boolean; loaded: boolean; pid: unknown };
    expect(stopped.state).toBe("stopped");
    expect(stopped.installed).toBe(true);
    expect(stopped.loaded).toBe(false);
    expect(stopped.pid).toBeNull();

    const running = fakeLaunchctl([
      { code: 0, stdout: "com.herald.work = {\n\tstate = running\n\tpid = 4321\n\tlast exit code = 0\n}\n", stderr: "" },
    ]);
    const runningIo = makeIO({ env: { HOME: osHome }, runLaunchctl: running.runner });
    expect(await runCli(["--home", hubHome, "service", "status", "--init", "launchd"], runningIo)).toBe(0);
    const live = JSON.parse(runningIo.out().trim()) as { state: string; running: boolean; pid: number; lastExitCode: number };
    expect(live.state).toBe("running");
    expect(live.running).toBe(true);
    expect(live.pid).toBe(4321);
    expect(live.lastExitCode).toBe(0);
  });

  test("uninstall bootouts and removes the plist", async () => {
    const osHome = makeTempDir("herald-svc-os4-");
    const hubHome = makeTempDir("herald-svc-hub4-");
    writeConfig(hubHome, { profile: "work" });
    // Install first (fake launchctl), then uninstall.
    const install = fakeLaunchctl();
    await runCli(
      ["--home", hubHome, "service", "install", "--init", "launchd"],
      makeIO({ env: { HOME: osHome }, runLaunchctl: install.runner }),
    );
    const plistPath = join(osHome, "Library", "LaunchAgents", "com.herald.work.plist");
    expect(existsSync(plistPath)).toBe(true);

    const { calls, runner } = fakeLaunchctl();
    const io = makeIO({ env: { HOME: osHome }, runLaunchctl: runner });
    const code = await runCli(["--home", hubHome, "service", "uninstall", "--init", "launchd"], io);
    expect(code).toBe(0);
    const uid = typeof process.getuid === "function" ? process.getuid() : 501;
    expect(calls).toEqual([["bootout", `gui/${uid}/com.herald.work`]]);
    expect(existsSync(plistPath)).toBe(false);
  });

  test("start/stop/restart detect the loaded state first (print) and use kickstart/bootout; failures exit 1", async () => {
    const osHome = makeTempDir("herald-svc-os5-");
    const hubHome = makeTempDir("herald-svc-hub5-");
    writeConfig(hubHome, { profile: "work" });
    const uid = typeof process.getuid === "function" ? process.getuid() : 501;
    const target = `gui/${uid}/com.herald.work`;

    // Default fake: every launchctl call succeeds, so `print` reports loaded.
    const start = fakeLaunchctl();
    const startIo = makeIO({ env: { HOME: osHome }, runLaunchctl: start.runner });
    expect(await runCli(["--home", hubHome, "service", "start", "--init", "launchd"], startIo)).toBe(0);
    expect(start.calls).toEqual([["print", target], ["kickstart", target]]);
    expect((JSON.parse(startIo.out().trim()) as { method: string; loaded: boolean }).method).toBe("kickstart");

    const stop = fakeLaunchctl();
    const stopIo = makeIO({ env: { HOME: osHome }, runLaunchctl: stop.runner });
    expect(await runCli(["--home", hubHome, "service", "stop", "--init", "launchd"], stopIo)).toBe(0);
    expect(stop.calls).toEqual([["print", target], ["bootout", target]]);
    expect(JSON.parse(stopIo.out().trim()) as { loaded: boolean }).toMatchObject({ loaded: false, method: "bootout" });

    const restart = fakeLaunchctl();
    const restartIo = makeIO({ env: { HOME: osHome }, runLaunchctl: restart.runner });
    expect(await runCli(["--home", hubHome, "service", "restart", "--init", "launchd"], restartIo)).toBe(0);
    expect(restart.calls).toEqual([["print", target], ["kickstart", "-k", target]]);

    // Booted out (print fails): start bootstraps the plist again; a failing bootstrap exits 1.
    const plistPath = join(osHome, "Library", "LaunchAgents", "com.herald.work.plist");
    const failing = fakeLaunchctl([
      { code: 113, stdout: "", stderr: "Could not find service" },
      { code: 2, stdout: "", stderr: "boom" },
    ]);
    const failingIo = makeIO({ env: { HOME: osHome }, runLaunchctl: failing.runner });
    expect(await runCli(["--home", hubHome, "service", "start", "--init", "launchd"], failingIo)).toBe(1);
    expect(failing.calls).toEqual([["print", target], ["bootstrap", `gui/${uid}`, plistPath]]);
    expect(failingIo.out()).toContain("\"stderr\":\"boom\"");
  });

  test("stop on an already-booted-out service succeeds without touching launchctl again", async () => {
    const osHome = makeTempDir("herald-svc-os8-");
    const hubHome = makeTempDir("herald-svc-hub8-");
    writeConfig(hubHome, { profile: "work" });
    const uid = typeof process.getuid === "function" ? process.getuid() : 501;
    const { calls, runner } = fakeLaunchctl([{ code: 113, stdout: "", stderr: "Could not find service" }]);
    const io = makeIO({ env: { HOME: osHome }, runLaunchctl: runner });
    expect(await runCli(["--home", hubHome, "service", "stop", "--init", "launchd"], io)).toBe(0);
    expect(calls).toEqual([["print", `gui/${uid}/com.herald.work`]]);
    expect(JSON.parse(io.out().trim()) as { ok: boolean; loaded: boolean }).toMatchObject({ ok: true, loaded: false });
  });

  test("--profile skips config loading; unknown actions exit 1", async () => {
    const osHome = makeTempDir("herald-svc-os6-");
    const emptyHome = makeTempDir("herald-svc-empty-");
    const { calls, runner } = fakeLaunchctl();
    const io = makeIO({ env: { HOME: osHome }, runLaunchctl: runner });
    const code = await runCli(["--home", emptyHome, "service", "status", "--init", "launchd", "--profile", "solo"], io);
    expect(code).toBe(0);
    const uid = typeof process.getuid === "function" ? process.getuid() : 501;
    expect(calls).toEqual([["print", `gui/${uid}/com.herald.solo`]]);

    const badIo = makeIO({ env: { HOME: osHome }, runLaunchctl: runner });
    expect(await runCli(["--home", emptyHome, "service", "explode", "--init", "launchd"], badIo)).toBe(1);
    expect(badIo.err()).toContain("unknown service action");
  });

  // ---- systemd (Task 46): `--init systemd` everywhere, the default on Linux ----

  /** Like fakeLaunchctl, with realistic systemctl defaults (enabled + active + pid 4321). */
  function fakeSystemctl(results?: Array<{ code: number; stdout: string; stderr: string }>): {
    calls: string[][];
    runner: SystemctlRunner;
  } {
    const calls: string[][] = [];
    let index = 0;
    const runner: SystemctlRunner = async (args) => {
      calls.push(args);
      const next = results?.[index];
      index += 1;
      if (next !== undefined) return next;
      if (args[0] === "is-enabled") return { code: 0, stdout: "enabled\n", stderr: "" };
      if (args[0] === "is-active") return { code: 0, stdout: "active\n", stderr: "" };
      if (args[0] === "show") return { code: 0, stdout: "4321\n", stderr: "" };
      return { code: 0, stdout: "", stderr: "" };
    };
    return { calls, runner };
  }

  const UNIT = "herald-work.service";

  test("the default init follows the platform: Linux manages the systemd unit, macOS the launchd agent", async () => {
    const osHome = makeTempDir("herald-svc-os-linux-");
    const hubHome = makeTempDir("herald-svc-hub-linux-");
    writeConfig(hubHome, { profile: "work" });
    const systemd = fakeSystemctl();
    // The unit file exists (install wrote it), so the state is read from systemctl.
    mkdirSync(join(osHome, ".config", "systemd", "user"), { recursive: true });
    writeFileSync(join(osHome, ".config", "systemd", "user", "herald-work.service"), "[Unit]\n", { mode: 0o600 });
    const linuxIo = makeIO({ env: { HOME: osHome }, platform: "linux", runSystemctl: systemd.runner });
    expect(await runCli(["--home", hubHome, "service", "status"], linuxIo)).toBe(0);
    expect(systemd.calls).toEqual([["is-enabled", UNIT], ["is-active", UNIT], ["show", "-p", "MainPID", "--value", UNIT]]);
    expect(JSON.parse(linuxIo.out().trim())).toMatchObject({
      state: "running",
      installed: true,
      loaded: true,
      running: true,
      pid: 4321,
      enabled: true,
      activeState: "active",
      unitPath: join(osHome, ".config", "systemd", "user", UNIT),
    });

    // macOS keeps the launchd path: the systemd runner is never touched.
    const uid = typeof process.getuid === "function" ? process.getuid() : 501;
    const macSystemd = fakeSystemctl();
    const macLaunchctl = fakeLaunchctl([{ code: 0, stdout: "state = running", stderr: "" }]);
    const macIo = makeIO({
      env: { HOME: osHome },
      platform: "darwin",
      runSystemctl: macSystemd.runner,
      runLaunchctl: macLaunchctl.runner,
    });
    expect(await runCli(["--home", hubHome, "service", "status"], macIo)).toBe(0);
    expect(macSystemd.calls).toEqual([]);
    expect(macLaunchctl.calls).toEqual([["print", `gui/${uid}/com.herald.work`]]);
    expect(JSON.parse(macIo.out().trim())).toMatchObject({ state: "not-installed", loaded: true, running: true });
  });

  test("--init is validated on every action before anything runs", async () => {
    const osHome = makeTempDir("herald-svc-os-init-");
    const hubHome = makeTempDir("herald-svc-hub-init-");
    writeConfig(hubHome, { profile: "work" });
    const { calls, runner } = fakeSystemctl();
    for (const action of ["status", "install", "start", "print"]) {
      const io = makeIO({ env: { HOME: osHome }, platform: "linux", runSystemctl: runner });
      expect(await runCli(["--home", hubHome, "service", action, "--init", "openrc"], io)).toBe(1);
      expect(io.err()).toBe("error: --init must be launchd or systemd\n");
      expect(io.out()).toBe("");
    }
    expect(calls).toEqual([]);
    expect(existsSync(join(osHome, ".config"))).toBe(false);
  });

  test("print --init systemd renders the unit to stdout on macOS too, calls no tool and writes nothing", async () => {
    const osHome = makeTempDir("herald-svc-os-print-sd-");
    const hubHome = makeTempDir("herald-svc-hub-print-sd-");
    writeConfig(hubHome, { profile: "work" });
    const before = [...treeSnapshot(osHome), ...treeSnapshot(hubHome)];
    const systemd = fakeSystemctl();
    const launchctl = fakeLaunchctl();
    const io = makeIO({
      env: { HOME: osHome },
      platform: "darwin",
      runSystemctl: systemd.runner,
      runLaunchctl: launchctl.runner,
      bunPath: "/fake/bun",
      cliScriptPath: "/fake/herald/src/cli.ts",
    });
    expect(await runCli(["--home", hubHome, "service", "print", "--init", "systemd"], io)).toBe(0);
    const out = io.out();
    expect(out.startsWith("[Unit]\nDescription=herald daemon (profile: work)\nAfter=network-online.target\nWants=network-online.target\n\n[Service]\n")).toBe(true);
    expect(out).toContain(`ExecStart=/fake/bun run /fake/herald/src/cli.ts daemon --home ${hubHome}\n`);
    expect(out).toContain("\nRestart=on-failure\nRestartSec=5\n\n[Install]\nWantedBy=default.target\n");
    // The PATH line starts with bun's dir; the Node-24 dir depends on the machine running the test.
    expect(out).toMatch(/\nEnvironment=PATH=\/fake:([^:]*:)?\/usr\/local\/bin:\/usr\/bin:\/bin\n/);
    expect(io.err()).toBe("");
    expect(systemd.calls).toEqual([]);
    expect(launchctl.calls).toEqual([]);
    expect([...treeSnapshot(osHome), ...treeSnapshot(hubHome)]).toEqual(before);
  });

  test("print --path <dir> appends the dir to the unit PATH like install", async () => {
    const osHome = makeTempDir("herald-svc-os-print-path-");
    const hubHome = makeTempDir("herald-svc-hub-print-path-");
    const io = makeIO({ env: { HOME: osHome }, platform: "linux", bunPath: "/fake/bun", cliScriptPath: "/fake/herald/src/cli.ts" });
    expect(await runCli(["--home", hubHome, "service", "print", "--profile", "work", "--path", "/usr/local/opt/foo/bin"], io)).toBe(0);
    expect(io.out()).toContain(":/usr/local/opt/foo/bin\n");
  });

  test("a standalone executable prints and installs itself as ExecStart (no bun run cli.ts)", async () => {
    const osHome = makeTempDir("herald-svc-os-bin-sd-");
    const hubHome = makeTempDir("herald-svc-hub-bin-sd-");
    writeConfig(hubHome, { profile: "work" });
    // The unit is not running yet (first is-active probe), so no restart follows.
    const { calls, runner } = fakeSystemctl([{ code: 3, stdout: "inactive\n", stderr: "" }]);
    const io = makeIO({
      env: { HOME: osHome },
      platform: "linux",
      runSystemctl: runner,
      bunPath: "/usr/local/bin/herald",
      cliScriptPath: undefined,
    });
    expect(await runCli(["--home", hubHome, "service", "print"], io)).toBe(0);
    expect(io.out()).toContain(`ExecStart=/usr/local/bin/herald daemon --home ${hubHome}\n`);
    expect(io.out()).not.toContain(" run ");
    expect(await runCli(["--home", hubHome, "service", "install"], io)).toBe(0);
    const unit = readFileSync(join(osHome, ".config", "systemd", "user", UNIT), "utf8");
    expect(unit).toContain(`ExecStart=/usr/local/bin/herald daemon --home ${hubHome}\n`);
    expect(calls).toEqual([["is-active", UNIT], ["daemon-reload"], ["enable", "--now", UNIT]]);
  });

  test("install --init systemd writes the unit 0600, reloads the manager and enables --now; XDG_CONFIG_HOME moves it", async () => {
    const osHome = makeTempDir("herald-svc-os-inst-sd-");
    const xdg = makeTempDir("herald-svc-xdg-");
    const hubHome = makeTempDir("herald-svc-hub-inst-sd-");
    writeConfig(hubHome, { profile: "work" });
    writeToken(hubHome);
    const { calls, runner } = fakeSystemctl([{ code: 3, stdout: "inactive\n", stderr: "" }]);
    const io = makeIO({
      env: { HOME: osHome, XDG_CONFIG_HOME: xdg },
      platform: "linux",
      runSystemctl: runner,
      bunPath: "/fake/bun",
      cliScriptPath: "/fake/herald/src/cli.ts",
    });
    expect(await runCli(["--home", hubHome, "service", "install"], io)).toBe(0);
    const unitPath = join(xdg, "systemd", "user", UNIT);
    expect(existsSync(unitPath)).toBe(true);
    expect(fileMode(unitPath)).toBe(0o600);
    expect(existsSync(join(osHome, ".config"))).toBe(false);
    expect(calls).toEqual([["is-active", UNIT], ["daemon-reload"], ["enable", "--now", UNIT]]);
    const summary = lastJsonLine(io.out()) as { installed: boolean; unit: string; unitPath: string; restart: unknown };
    expect(summary.installed).toBe(true);
    expect(summary.unit).toBe(UNIT);
    expect(summary.unitPath).toBe(unitPath);
    expect(summary.restart).toBeNull();
    const unit = readFileSync(unitPath, "utf8");
    expect(unit).toContain(`--home ${hubHome}\n`);
    expect(unit).not.toContain("test_daemon_token");
  });

  test("install --init systemd restarts a running daemon onto the new unit", async () => {
    const osHome = makeTempDir("herald-svc-os-rest-sd-");
    const hubHome = makeTempDir("herald-svc-hub-rest-sd-");
    writeConfig(hubHome, { profile: "work" });
    const { calls, runner } = fakeSystemctl();
    const io = makeIO({ env: { HOME: osHome }, platform: "linux", runSystemctl: runner, bunPath: "/fake/bun", cliScriptPath: "/fake/herald/src/cli.ts" });
    expect(await runCli(["--home", hubHome, "service", "install"], io)).toBe(0);
    expect(calls).toEqual([["is-active", UNIT], ["daemon-reload"], ["enable", "--now", UNIT], ["restart", UNIT]]);
    expect((lastJsonLine(io.out()) as { restart: { code: number } }).restart.code).toBe(0);

    // The unit is written and enabled, but the old daemon could not be restarted onto it: exit 1.
    const failing = fakeSystemctl([{ code: 0, stdout: "active\n", stderr: "" }, { code: 0, stdout: "", stderr: "" }, { code: 0, stdout: "", stderr: "" }, { code: 5, stdout: "", stderr: "restart failed" }]);
    const failingIo = makeIO({ env: { HOME: osHome }, platform: "linux", runSystemctl: failing.runner, bunPath: "/fake/bun", cliScriptPath: "/fake/herald/src/cli.ts" });
    expect(await runCli(["--home", hubHome, "service", "install"], failingIo)).toBe(1);
    expect(JSON.parse(failingIo.out().trim())).toMatchObject({ installed: true, restart: { code: 5, stderr: "restart failed" } });
    expect(failingIo.err()).toBe("");
  });

  test("a machine without systemctl: install writes the unit file and every action refuses with the fix", async () => {
    const osHome = makeTempDir("herald-svc-os-nosys-");
    const hubHome = makeTempDir("herald-svc-hub-nosys-");
    writeConfig(hubHome, { profile: "work" });
    // The env names no systemctl (PATH holds only the fake dir).
    const io = makeIO({ env: { HOME: osHome, PATH: "/fake/bin" }, platform: "darwin", bunPath: "/fake/bun", cliScriptPath: "/fake/herald/src/cli.ts" });
    expect(await runCli(["--home", hubHome, "service", "install", "--init", "systemd"], io)).toBe(1);
    const unitPath = join(osHome, ".config", "systemd", "user", UNIT);
    expect(existsSync(unitPath)).toBe(true);
    expect(io.out()).toBe("");
    expect(io.err()).toBe(
      `error: systemctl --user is not available on this machine — the unit file is at ${unitPath}; run: systemctl --user daemon-reload && systemctl --user enable --now ${UNIT}\n`,
    );

    const fixes: Array<[string, string]> = [
      ["status", `systemctl --user status ${UNIT}`],
      ["start", `systemctl --user start ${UNIT}`],
      ["stop", `systemctl --user stop ${UNIT}`],
      ["restart", `systemctl --user restart ${UNIT}`],
      ["uninstall", `systemctl --user disable --now ${UNIT}`],
    ];
    for (const [action, fix] of fixes) {
      const actionIo = makeIO({ env: { HOME: osHome, PATH: "/fake/bin" }, platform: "linux" });
      expect(await runCli(["--home", hubHome, "service", action, "--profile", "work"], actionIo)).toBe(1);
      expect(actionIo.err()).toBe(`error: systemctl --user is not available on this machine — the unit file is at ${unitPath}; run: ${fix}\n`);
      expect(actionIo.out()).toBe("");
    }
    // Nothing was removed behind the refusal.
    expect(existsSync(unitPath)).toBe(true);
  });

  test("status --init systemd: stopped (installed, inactive), loaded-not-running (failed), not-installed", async () => {
    const osHome = makeTempDir("herald-svc-os-status-sd-");
    const hubHome = makeTempDir("herald-svc-hub-status-sd-");
    writeConfig(hubHome, { profile: "work" });
    const unitDir = join(osHome, ".config", "systemd", "user");
    mkdirSync(unitDir, { recursive: true });
    writeFileSync(join(unitDir, UNIT), "[Unit]\n", { mode: 0o600 });

    const stopped = fakeSystemctl([
      { code: 1, stdout: "disabled\n", stderr: "" },
      { code: 3, stdout: "inactive\n", stderr: "" },
    ]);
    const stoppedIo = makeIO({ env: { HOME: osHome }, platform: "linux", runSystemctl: stopped.runner });
    expect(await runCli(["--home", hubHome, "service", "status"], stoppedIo)).toBe(0);
    expect(stopped.calls).toEqual([["is-enabled", UNIT], ["is-active", UNIT]]);
    expect(JSON.parse(stoppedIo.out().trim())).toMatchObject({
      state: "stopped",
      installed: true,
      loaded: false,
      running: false,
      pid: null,
      enabled: false,
      activeState: "inactive",
      unitPath: join(unitDir, UNIT),
    });

    const failed = fakeSystemctl([
      { code: 0, stdout: "enabled\n", stderr: "" },
      { code: 3, stdout: "failed\n", stderr: "Unit failed" },
    ]);
    const failedIo = makeIO({ env: { HOME: osHome }, platform: "linux", runSystemctl: failed.runner });
    expect(await runCli(["--home", hubHome, "service", "status"], failedIo)).toBe(0);
    expect(JSON.parse(failedIo.out().trim())).toMatchObject({
      state: "loaded-not-running",
      installed: true,
      loaded: true,
      running: false,
      pid: null,
      activeState: "failed",
      isActive: { code: 3, stdout: "failed\n", stderr: "Unit failed" },
    });

    rmSync(join(unitDir, UNIT));
    const gone = fakeSystemctl([
      { code: 1, stdout: "not-found\n", stderr: "" },
      { code: 3, stdout: "inactive\n", stderr: "" },
    ]);
    const goneIo = makeIO({ env: { HOME: osHome }, platform: "linux", runSystemctl: gone.runner });
    expect(await runCli(["--home", hubHome, "service", "status"], goneIo)).toBe(0);
    expect(JSON.parse(goneIo.out().trim())).toMatchObject({ state: "not-installed", installed: false, loaded: false, running: false });
  });

  test("start/stop/restart/uninstall --init systemd run the systemctl verbs; a failure exits 1", async () => {
    const osHome = makeTempDir("herald-svc-os-act-sd-");
    const hubHome = makeTempDir("herald-svc-hub-act-sd-");
    writeConfig(hubHome, { profile: "work" });
    for (const action of ["start", "stop", "restart"] as const) {
      const fake = fakeSystemctl();
      const io = makeIO({ env: { HOME: osHome }, platform: "linux", runSystemctl: fake.runner });
      expect(await runCli(["--home", hubHome, "service", action], io)).toBe(0);
      expect(fake.calls).toEqual([[action, UNIT]]);
      expect(JSON.parse(io.out().trim())).toMatchObject({ ok: true, action, method: action, loaded: action !== "stop" });
    }
    const failing = fakeSystemctl([{ code: 5, stdout: "", stderr: "boom" }]);
    const failingIo = makeIO({ env: { HOME: osHome }, platform: "linux", runSystemctl: failing.runner });
    expect(await runCli(["--home", hubHome, "service", "start", "--profile", "work"], failingIo)).toBe(1);
    expect(JSON.parse(failingIo.out().trim())).toMatchObject({ ok: false, loaded: false, stderr: "boom" });

    const unitDir = join(osHome, ".config", "systemd", "user");
    mkdirSync(unitDir, { recursive: true });
    writeFileSync(join(unitDir, UNIT), "[Unit]\n", { mode: 0o600 });
    const uninstall = fakeSystemctl([{ code: 5, stdout: "", stderr: "Unit not loaded" }]);
    const uninstallIo = makeIO({ env: { HOME: osHome }, platform: "linux", runSystemctl: uninstall.runner });
    expect(await runCli(["--home", hubHome, "service", "uninstall"], uninstallIo)).toBe(0);
    expect(uninstall.calls).toEqual([["disable", "--now", UNIT], ["daemon-reload"]]);
    expect(existsSync(join(unitDir, UNIT))).toBe(false);
    expect(JSON.parse(uninstallIo.out().trim())).toMatchObject({ uninstalled: true, unit: UNIT, removed: true });
  });

  test("status prints what the redacting runner returns: a token leaked by systemctl never reaches stdout", async () => {
    const osHome = makeTempDir("herald-svc-os-redact-sd-");
    const hubHome = makeTempDir("herald-svc-hub-redact-sd-");
    writeConfig(hubHome, { profile: "work" });
    writeToken(hubHome);
    const TOKEN = "test_daemon_token_123";
    // The CLI's default runner is this decorator around the real systemctl; here it wraps a fake that leaks the token.
    const io = makeIO({
      env: { HOME: osHome },
      platform: "linux",
      runSystemctl: createRedactingSystemctlRunner([TOKEN], async () => ({ code: 3, stdout: "", stderr: `failed for ${TOKEN}` })),
    });
    expect(await runCli(["--home", hubHome, "service", "status"], io)).toBe(0);
    expect(io.out()).not.toContain(TOKEN);
    expect(io.out()).toContain("failed for [REDACTED]");
  });

  test("init's next steps name the platform's login service", async () => {
    for (const [platform, service, hint] of [
      ["linux", "systemd", "register the systemd user unit"],
      ["darwin", "launchd", "register the macOS launchd user agent"],
    ] as const) {
      const home = makeTempDir(`herald-init-${platform}-`);
      const io = makeIO({ platform });
      expect(await runCli(["--home", home, "init", "--non-interactive"], io)).toBe(0);
      const steps = (lastJsonLine(io.out()) as { nextSteps: string[] }).nextSteps.join(" ");
      expect(steps).toContain(`hub.db, ${service})`);
      expect(steps).toContain(`herald service install   (${hint})`);
    }
  });

  /** Every entry under `root`: type, relative path, size and mode — a `find` listing for write-nothing proofs. */
  function treeSnapshot(root: string): string[] {
    const rows: string[] = [];
    const walk = (dir: string, rel: string): void => {
      const entries = readdirSync(dir, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name));
      for (const entry of entries) {
        const relPath = rel === "" ? entry.name : `${rel}/${entry.name}`;
        if (entry.isDirectory()) {
          rows.push(`d ${relPath}`);
          walk(join(dir, entry.name), relPath);
        } else {
          const st = statSync(join(dir, entry.name));
          rows.push(`f ${relPath} ${st.size} ${fileMode(join(dir, entry.name)).toString(8)}`);
        }
      }
    };
    walk(root, "");
    return rows;
  }

  const sourceProgramArguments = (bunPath: string, cliScriptPath: string, hubHome: string): string =>
    [
      "  <array>",
      `    <string>${bunPath}</string>`,
      `    <string>run</string>`,
      `    <string>${cliScriptPath}</string>`,
      `    <string>daemon</string>`,
      `    <string>--home</string>`,
      `    <string>${hubHome}</string>`,
      "  </array>",
    ].join("\n");

  const standaloneProgramArguments = (binary: string, hubHome: string): string =>
    ["  <array>", `    <string>${binary}</string>`, `    <string>daemon</string>`, `    <string>--home</string>`, `    <string>${hubHome}</string>`, "  </array>"].join(
      "\n",
    );

  test("print renders the launchd plist to stdout, calls no launchctl and writes nothing (find-diff of both homes)", async () => {
    const osHome = makeTempDir("herald-svc-os-print-");
    const hubHome = makeTempDir("herald-svc-hub-print-");
    writeConfig(hubHome, { profile: "work" });
    const before = [...treeSnapshot(osHome), ...treeSnapshot(hubHome)];
    const { calls, runner } = fakeLaunchctl();
    const io = makeIO({ env: { HOME: osHome }, runLaunchctl: runner, bunPath: "/fake/bun", cliScriptPath: "/fake/herald/src/cli.ts" });

    expect(await runCli(["--home", hubHome, "service", "print", "--init", "launchd"], io)).toBe(0);

    const out = io.out();
    expect(out.startsWith("<?xml version=\"1.0\" encoding=\"UTF-8\"?>\n")).toBe(true);
    expect(out.endsWith("</plist>\n")).toBe(true);
    expect(out).toContain("  <string>com.herald.work</string>");
    expect(out).toContain(sourceProgramArguments("/fake/bun", "/fake/herald/src/cli.ts", hubHome));
    expect(out).toContain("  <string>/fake/bun</string>\n    <string>run</string>");
    expect(io.err()).toBe("");
    expect(calls).toEqual([]);
    expect(existsSync(join(osHome, "Library", "LaunchAgents"))).toBe(false);
    expect([...treeSnapshot(osHome), ...treeSnapshot(hubHome)]).toEqual(before);
  });

  test("print --init launchd is the same text; --profile works before init wrote a config.json", async () => {
    const osHome = makeTempDir("herald-svc-os-print2-");
    const hubHome = makeTempDir("herald-svc-hub-print2-");
    const before = treeSnapshot(hubHome);
    const io = makeIO({ env: { HOME: osHome }, bunPath: "/fake/bun", cliScriptPath: "/fake/herald/src/cli.ts" });
    expect(await runCli(["--home", hubHome, "service", "print", "--profile", "solo", "--init", "launchd"], io)).toBe(0);
    expect(io.out()).toContain("  <string>com.herald.solo</string>");
    expect(io.out()).toContain(sourceProgramArguments("/fake/bun", "/fake/herald/src/cli.ts", hubHome));
    expect(treeSnapshot(hubHome)).toEqual(before);
  });

  test("print refuses an unknown --init value and still writes nothing", async () => {
    const osHome = makeTempDir("herald-svc-os-print3-");
    const hubHome = makeTempDir("herald-svc-hub-print3-");
    writeConfig(hubHome);
    const before = treeSnapshot(hubHome);
    const io = makeIO({ env: { HOME: osHome }, bunPath: "/fake/bun", cliScriptPath: "/fake/herald/src/cli.ts" });
    expect(await runCli(["--home", hubHome, "service", "print", "--init", "openrc"], io)).toBe(1);
    expect(io.err()).toBe("error: --init must be launchd or systemd\n");
    expect(io.out()).toBe("");
    expect(treeSnapshot(hubHome)).toEqual(before);
  });

  test("print --path <dir> appends the dir to the plist PATH like install", async () => {
    const osHome = makeTempDir("herald-svc-os-print4-");
    const hubHome = makeTempDir("herald-svc-hub-print4-");
    const io = makeIO({ env: { HOME: osHome }, bunPath: "/fake/bun", cliScriptPath: "/fake/herald/src/cli.ts" });
    expect(await runCli(["--home", hubHome, "service", "print", "--init", "launchd", "--profile", "work", "--path", "/usr/local/opt/foo/bin"], io)).toBe(0);
    expect(io.out()).toContain(":/usr/local/opt/foo/bin</string>");
  });

  test("service print/install include agy and herald bin dirs on PATH without duplicates", async () => {
    const osHome = makeTempDir("herald-svc-os-bins-");
    const hubHome = makeTempDir("herald-svc-hub-bins-");
    const agyBin = makeTempDir("herald-agy-bin-");
    const heraldBin = makeTempDir("herald-cli-bin-");
    writeFileSync(join(agyBin, "agy"), "#!/bin/sh\n");
    writeFileSync(join(heraldBin, "herald"), "#!/bin/sh\n");
    writeConfig(hubHome, { profile: "work" });

    const envPath = `${agyBin}:${heraldBin}:/opt/homebrew/bin`;
    const launchdIo = makeIO({
      env: { HOME: osHome, PATH: envPath },
      bunPath: "/fake/bun",
      cliScriptPath: "/fake/herald/src/cli.ts",
    });
    expect(await runCli(["--home", hubHome, "service", "print", "--init", "launchd"], launchdIo)).toBe(0);
    const plistPathLine = launchdIo
      .out()
      .split("\n")
      .find((_line, index, lines) => lines[index - 1]?.trim() === "<key>PATH</key>");
    expect(plistPathLine).toBeDefined();
    const plistSegments = plistPathLine!.replace(/^\s*<string>/, "").replace(/<\/string>\s*$/, "").split(":");
    expect(plistSegments).toContain(agyBin);
    expect(plistSegments).toContain(heraldBin);
    expect(plistSegments.filter((seg) => seg === "/opt/homebrew/bin")).toHaveLength(1);
    expect(new Set(plistSegments).size).toBe(plistSegments.length);

    const systemdIo = makeIO({
      env: { HOME: osHome, PATH: envPath },
      platform: "linux",
      bunPath: "/fake/bun",
      cliScriptPath: "/fake/herald/src/cli.ts",
    });
    expect(await runCli(["--home", hubHome, "service", "print", "--init", "systemd"], systemdIo)).toBe(0);
    const unitPathLine = systemdIo
      .out()
      .split("\n")
      .find((line) => line.startsWith("Environment=PATH="));
    expect(unitPathLine).toBeDefined();
    const unitSegments = unitPathLine!.slice("Environment=PATH=".length).split(":");
    expect(unitSegments).toContain(agyBin);
    expect(unitSegments).toContain(heraldBin);
    expect(new Set(unitSegments).size).toBe(unitSegments.length);

    const { runner } = fakeLaunchctl();
    const installIo = makeIO({
      env: { HOME: osHome, PATH: envPath },
      runLaunchctl: runner,
      bunPath: "/fake/bun",
      cliScriptPath: "/fake/herald/src/cli.ts",
    });
    expect(await runCli(["--home", hubHome, "service", "install", "--init", "launchd"], installIo)).toBe(0);
    const installedPlist = readFileSync(join(osHome, "Library", "LaunchAgents", "com.herald.work.plist"), "utf8");
    expect(installedPlist).toContain(agyBin);
    expect(installedPlist).toContain(heraldBin);
  });

  test("service print falls back to <HOME>/.local/bin when agy is absent from PATH", async () => {
    const osHome = makeTempDir("herald-svc-os-fallback-");
    const hubHome = makeTempDir("herald-svc-hub-fallback-");
    const localBin = join(osHome, ".local", "bin");
    mkdirSync(localBin, { recursive: true });
    writeFileSync(join(localBin, "agy"), "#!/bin/sh\n");
    writeConfig(hubHome, { profile: "work" });

    const launchdIo = makeIO({
      env: { HOME: osHome },
      bunPath: "/fake/bun",
      cliScriptPath: "/fake/herald/src/cli.ts",
    });
    expect(await runCli(["--home", hubHome, "service", "print", "--init", "launchd"], launchdIo)).toBe(0);
    expect(launchdIo.out()).toContain(localBin);

    const systemdIo = makeIO({
      env: { HOME: osHome },
      platform: "linux",
      bunPath: "/fake/bun",
      cliScriptPath: "/fake/herald/src/cli.ts",
    });
    expect(await runCli(["--home", hubHome, "service", "print", "--init", "systemd"], systemdIo)).toBe(0);
    expect(systemdIo.out()).toContain(localBin);
  });

  test("a standalone executable in a non-default dir includes its own dir in launchd PATH", async () => {
    const osHome = makeTempDir("herald-svc-os-bin-path-");
    const hubHome = makeTempDir("herald-svc-hub-bin-path-");
    writeConfig(hubHome, { profile: "work" });
    const printIo = makeIO({
      env: { HOME: osHome },
      bunPath: "/custom/herald-dir/herald",
      cliScriptPath: undefined,
    });
    expect(await runCli(["--home", hubHome, "service", "print", "--init", "launchd"], printIo)).toBe(0);
    const plistPathLine = printIo
      .out()
      .split("\n")
      .find((_line, index, lines) => lines[index - 1]?.trim() === "<key>PATH</key>");
    expect(plistPathLine).toBeDefined();
    const segments = plistPathLine!.replace(/^\s*<string>/, "").replace(/<\/string>\s*$/, "").split(":");
    expect(segments).toContain("/custom/herald-dir");
  });

  test("a standalone executable prints and installs itself as ProgramArguments (no bun run cli.ts)", async () => {
    const osHome = makeTempDir("herald-svc-os-bin-");
    const hubHome = makeTempDir("herald-svc-hub-bin-");
    writeConfig(hubHome, { profile: "work" });
    const printIo = makeIO({ env: { HOME: osHome }, bunPath: "/usr/local/bin/herald", cliScriptPath: undefined });
    expect(await runCli(["--home", hubHome, "service", "print", "--init", "launchd"], printIo)).toBe(0);
    expect(printIo.out()).toContain(standaloneProgramArguments("/usr/local/bin/herald", hubHome));
    expect(printIo.out()).not.toContain("<string>run</string>");

    // Install needs neither bun nor the CLI script path: --bun/--cli stay source-install flags.
    const { calls, runner } = fakeLaunchctl();
    const io = makeIO({ env: { HOME: osHome }, runLaunchctl: runner, bunPath: "/usr/local/bin/herald", cliScriptPath: undefined });
    expect(await runCli(["--home", hubHome, "service", "install", "--init", "launchd"], io)).toBe(0);
    const plist = readFileSync(join(osHome, "Library", "LaunchAgents", "com.herald.work.plist"), "utf8");
    expect(plist).toContain(standaloneProgramArguments("/usr/local/bin/herald", hubHome));
    expect(plist).not.toContain("<string>run</string>");
    const uid = typeof process.getuid === "function" ? process.getuid() : 501;
    expect(calls.some((args) => args[0] === "bootstrap" && args[1] === `gui/${uid}`)).toBe(true);
  });

  test("a source install without bun/cli paths still fails with the --bun hint (standalone does not)", async () => {
    const osHome = makeTempDir("herald-svc-os-nobun-");
    const hubHome = makeTempDir("herald-svc-hub-nobun-");
    writeConfig(hubHome);
    const io = makeIO({ env: { HOME: osHome }, bunPath: undefined, cliScriptPath: "/fake/herald/src/cli.ts" });
    // process.execPath under the test runner is bun, so this is a source install without --bun.
    expect(await runCli(["--home", hubHome, "service", "install"], io)).toBe(1);
    expect(io.err()).toContain("cannot determine the bun executable (pass --bun <path>)");
  });
});

// ---------------------------------------------------------------------------
// examples (orchestrator-owned files; validated here)
// ---------------------------------------------------------------------------

describe("examples configs", () => {
  const repoExamplesDir = join(import.meta.dir, "..", "examples");

  test("personal-direct.config.json parses and is single-pass", () => {
    const raw = JSON.parse(readFileSync(join(repoExamplesDir, "personal-direct.config.json"), "utf8")) as unknown;
    const parsed = appConfigSchema.parse(raw);
    expect(parsed.execution.mode).toBe("single-pass");
    expect(parsed.profile).toBe("personal");
  });

  test("work-pr-gated.config.json parses and is gated", () => {
    const raw = JSON.parse(readFileSync(join(repoExamplesDir, "work-pr-gated.config.json"), "utf8")) as unknown;
    const parsed = appConfigSchema.parse(raw);
    expect(parsed.execution.mode).toBe("gated");
    expect(parsed.profile).toBe("work");
    expect(parsed.execution.finalizerCommand.length).toBeGreaterThan(0);
  });
});

// ---------------------------------------------------------------------------
// ensureUserDirs stays consistent with init expectations
// ---------------------------------------------------------------------------

describe("init home layout", () => {
  test("ensureUserDirs creates exactly the dirs init relies on", () => {
    const home = makeTempDir("herald-layout-");
    ensureUserDirs(home);
    for (const entry of ["workflows", "scripts", "logs", ".env", "daemon.token"]) {
      expect(existsSync(join(home, entry))).toBe(true);
    }
  });
});

// ---------------------------------------------------------------------------
// Task 8 handoff #2: value flags never swallow a missing value
// ---------------------------------------------------------------------------

describe("parseArgs value flags", () => {
  const valueFlags = new Set(["title", "project"]);

  test("a value flag followed by another flag (or nothing) throws ArgError", () => {
    expect(() => parseArgs(["task", "create", "--title", "--priority", "5"], { valueFlags })).toThrow(ArgError);
    try {
      parseArgs(["task", "create", "--title", "--priority", "5"], { valueFlags });
    } catch (err) {
      expect((err as Error).message).toBe(
        '--title requires a value (got --priority); use --title=<value> when the value starts with "--"',
      );
    }
    expect(() => parseArgs(["task", "create", "--project"], { valueFlags })).toThrow(/--project requires a value; use --project=<value>/);
  });

  test("single-dash values and --flag=<value> still work; boolean flags stay boolean", () => {
    const parsed = parseArgs(["task", "create", "--priority", "-5", "--title=--weird", "--force"], { valueFlags });
    expect(parsed.flags.priority).toEqual(["-5"]);
    expect(parsed.flags.title).toEqual(["--weird"]);
    expect(parsed.flags.force).toEqual(["true"]);
    expect(parsed.positionals).toEqual(["task", "create"]);
  });

  test("without valueFlags the legacy behaviour is unchanged", () => {
    expect(parseArgs(["init", "--force", "--profile"]).flags).toEqual({ force: ["true"], profile: ["true"] });
  });

  test("runCli exits 1 with `error: --title requires a value` instead of creating a task titled \"true\"", async () => {
    const home = makeTempDir("herald-args-");
    writeConfig(home, { projects: [{ slug: "demo", paths: [home] }] });
    const io = makeIO();
    expect(await runCli(["--home", home, "task", "create", "--project", "demo", "--title", "--priority", "5"], io)).toBe(1);
    expect(io.err()).toContain("error: --title requires a value");
    expect(io.out()).toBe("");
    const listIo = makeIO();
    expect(await runCli(["--home", home, "task", "list"], listIo)).toBe(0);
    expect(JSON.parse(listIo.out())).toEqual([]);
  });
});

// ---------------------------------------------------------------------------
// Task 11: doctor
// ---------------------------------------------------------------------------

describe("doctor command", () => {
  const healthyDeps = {
    platform: "darwin" as const,
    bunVersion: "1.4.0",
    node24BinDir: "/fake/node/bin",
    locateAgy: () => "/fake/bin/agy",
    runAcpHandshake: async () => ({ ok: true, loadSession: true }),
    telegramGetMe: async () => ({ ok: true as const, id: 7, username: "hub_bot" }),
    readLaunchdState: async () => ({
      installed: true,
      loaded: true,
      running: true,
      pid: 1,
      lastExitCode: 0,
      plistPath: "/tmp/com.herald.plist",
      print: { code: 0, stdout: "", stderr: "" },
    }),
    quickCheck: () => ({ ok: true, detail: "quick_check: ok" }),
  };

  test("prints the text report and exits 0 when nothing fails", async () => {
    const home = makeTempDir("herald-doctor-cli-");
    writeConfig(home, { projects: [{ slug: "demo", paths: [home] }] });
    writeToken(home);
    const io = makeIO({ doctorDeps: healthyDeps });
    expect(await runCli(["--home", home, "doctor"], io)).toBe(0);
    expect(io.out()).toContain("[ok  ] Bun runtime: Bun 1.4.0");
    expect(io.out()).toContain("launchd service: running (pid 1)");
    expect(io.out()).toContain("20 check(s):");
  });

  test("--json prints the structured report; a failing check exits 1", async () => {
    const home = makeTempDir("herald-doctor-cli2-");
    writeConfig(home, { projects: [{ slug: "demo", paths: [home] }] });
    writeToken(home);
    const io = makeIO({ doctorDeps: { ...healthyDeps, node24BinDir: null } });
    expect(await runCli(["--home", home, "doctor", "--json"], io)).toBe(1);
    const report = JSON.parse(io.out().trim()) as { ok: boolean; checks: Array<{ id: string; status: string; fix?: string }> };
    expect(report.ok).toBe(false);
    expect(report.checks.find((check) => check.id === "node24")?.status).toBe("fail");
    expect(report.checks.find((check) => check.id === "node24")?.fix).toContain("nvm install 24");
  });
});

// ---------------------------------------------------------------------------
// Task 11: logs
// ---------------------------------------------------------------------------

describe("logs command", () => {
  // Deliberately not token-shaped (the hygiene test forbids real-looking tokens in tracked files).
  const TOKEN = "123456789:FAKE_TOKEN_FOR_TESTS_ONLY";

  function writeLogs(home: string): void {
    mkdirSync(join(home, "logs"), { recursive: true });
    writeFileSync(join(home, "logs", "daemon.log"), `line one\ndaemon ready token=${TOKEN}\nline three\n`);
    writeFileSync(join(home, "logs", "daemon.err.log"), "err one\n");
  }

  test("tails daemon.log + daemon.err.log with headers and redacted secrets", async () => {
    const home = makeTempDir("herald-logs-");
    writeConfig(home);
    writeFileSync(join(home, ".env"), `TELEGRAM_BOT_TOKEN=${TOKEN}\n`, { mode: 0o600 });
    writeLogs(home);
    const io = makeIO();
    expect(await runCli(["--home", home, "logs"], io)).toBe(0);
    const out = io.out();
    expect(out).toContain(`==> ${join(home, "logs", "daemon.log")} (3 lines) <==`);
    expect(out).toContain(`==> ${join(home, "logs", "daemon.err.log")} (1 line) <==`);
    expect(out).toContain("line three");
    expect(out).toContain("token=[REDACTED]");
    expect(out).not.toContain(TOKEN);
  });

  test("--lines N keeps the last N lines and marks truncation; --json returns files", async () => {
    const home = makeTempDir("herald-logs2-");
    writeConfig(home);
    writeLogs(home);
    const io = makeIO();
    expect(await runCli(["--home", home, "logs", "--lines", "1"], io)).toBe(0);
    expect(io.out()).toContain(`(1 line, older lines not shown) <==`);
    expect(io.out()).not.toContain("line one");
    expect(io.out()).toContain("line three");
    const jsonIo = makeIO();
    expect(await runCli(["--home", home, "logs", "--json", "--lines", "2"], jsonIo)).toBe(0);
    const payload = JSON.parse(jsonIo.out().trim()) as { files: Array<{ path: string; lines: string[]; truncated: boolean }> };
    expect(payload.files.map((file) => file.path)).toEqual([join(home, "logs", "daemon.log"), join(home, "logs", "daemon.err.log")]);
    expect(payload.files[0]!.lines).toEqual([`daemon ready token=${TOKEN}`, "line three"]);
    expect(payload.files[0]!.truncated).toBe(true);
    expect(payload.files[1]!.truncated).toBe(false);
  });

  test("tailLogFile drops the trailing newline, windows from the end and redacts each line", () => {
    const dir = makeTempDir("herald-tail-");
    const file = join(dir, "x.log");
    writeFileSync(file, "a\nb\nc\n");
    expect(tailLogFile(file, 2, ["b"])).toEqual({ path: file, lines: ["[REDACTED]", "c"], truncated: true });
    expect(tailLogFile(file, 10, [])).toEqual({ path: file, lines: ["a", "b", "c"], truncated: false });
  });

  test("invalid --lines, missing logs and unknown tasks exit 1 with an error", async () => {
    const home = makeTempDir("herald-logs3-");
    writeConfig(home);
    const badIo = makeIO();
    expect(await runCli(["--home", home, "logs", "--lines", "0"], badIo)).toBe(1);
    expect(badIo.err()).toContain('invalid --lines "0"');
    const noneIo = makeIO();
    expect(await runCli(["--home", home, "logs"], noneIo)).toBe(1);
    expect(noneIo.err()).toContain("no log files under");
    expect(parseLinesFlag(undefined)).toBe(100);
    expect(parseLinesFlag("10001")).toMatch(/invalid --lines "10001"/);
  });

  test("redaction still works when config.json is broken (secrets come from .env/daemon.token alone)", async () => {
    const home = makeTempDir("herald-logs5-");
    writeConfig(home);
    writeFileSync(join(home, "config.json"), "{ broken config", "utf8");
    writeFileSync(join(home, ".env"), `TELEGRAM_BOT_TOKEN=${TOKEN}\n`, { mode: 0o600 });
    writeToken(home, "daemon_tok_for_logs_test");
    writeLogs(home);
    const io = makeIO();
    expect(await runCli(["--home", home, "logs", "--json"], io)).toBe(0);
    expect(io.out()).toContain("token=[REDACTED]");
    expect(io.out()).not.toContain(TOKEN);
  });

  test("--task <id> prints the task's event/message timeline, redacted, oldest first", async () => {
    const home = makeTempDir("herald-logs4-");
    writeConfig(home, { projects: [{ slug: "demo", paths: [home] }] });
    writeFileSync(join(home, ".env"), "DAEMON_TOKEN=sekret_daemon_token\n", { mode: 0o600 });
    const db = openDatabase(join(home, "hub.db"));
    const task = createTask(db, { title: "deploy with sekret_daemon_token", projectSlug: "demo", workflow: "single-pass" }, 1_000);
    startTask(db, task.id, { acpSessionId: "s" }, 1_001);
    failTask(db, task.id, "failed with sekret_daemon_token", 1_002);
    db.close();

    const io = makeIO();
    expect(await runCli(["--home", home, "logs", "--task", task.id, "--json"], io)).toBe(0);
    const payload = JSON.parse(io.out().trim()) as { task: { id: string; status: string; title: string }; entries: Array<{ kind: string; text: string }> };
    expect(payload.task.status).toBe("failed");
    expect(payload.task.title).toBe("deploy with [REDACTED]"); // JSON output redacts the title too
    expect(payload.entries.map((entry) => entry.kind)).toEqual(["created", "started", "failed"]);
    expect(payload.entries[2]!.text).toContain("[REDACTED]");
    expect(io.out()).not.toContain("sekret_daemon_token");

    const textIo = makeIO();
    expect(await runCli(["--home", home, "logs", "--task", task.id], textIo)).toBe(0);
    expect(textIo.out()).toContain(`task ${task.id} [failed] deploy with [REDACTED]`);

    const unknownIo = makeIO();
    expect(await runCli(["--home", home, "logs", "--task", "nope"], unknownIo)).toBe(1);
    expect(unknownIo.err()).toContain('unknown task "nope"');
  });
});

// ---------------------------------------------------------------------------
// Task 11: task retry / task cancel
// ---------------------------------------------------------------------------

describe("task retry / task cancel", () => {
  function homeWithTask(failed: boolean): { home: string; id: string } {
    const home = makeTempDir("herald-taskctl-");
    writeConfig(home, { projects: [{ slug: "demo", paths: [home] }] });
    const db = openDatabase(join(home, "hub.db"));
    const task = createTask(db, { title: "t", projectSlug: "demo", workflow: "single-pass" });
    if (failed) {
      startTask(db, task.id, { acpSessionId: "s" });
      failTask(db, task.id, "boom");
    }
    db.close();
    return { home, id: task.id };
  }

  test("cancel -> cancelled, retry -> ready, retry again -> usage error", async () => {
    const { home, id } = homeWithTask(false);
    const cancelIo = makeIO();
    expect(await runCli(["--home", home, "task", "cancel", id], cancelIo)).toBe(0);
    expect(JSON.parse(cancelIo.out()) as { status: string }).toMatchObject({ status: "cancelled" });

    const retryIo = makeIO();
    expect(await runCli(["--home", home, "task", "retry", id], retryIo)).toBe(0);
    const retried = JSON.parse(retryIo.out()) as { status: string; note?: string };
    expect(retried.status).toBe("ready");
    expect(retried.note).toContain("ready");

    const againIo = makeIO();
    expect(await runCli(["--home", home, "task", "retry", id], againIo)).toBe(1);
    expect(againIo.err()).toMatch(/error: Task .* is ready and cannot be retried/);
  });

  test("failed task -> retry clears the error; bad ids and unknown subcommands exit 1", async () => {
    const { home, id } = homeWithTask(true);
    const retryIo = makeIO();
    expect(await runCli(["--home", home, "task", "retry", id], retryIo)).toBe(0);
    const retried = JSON.parse(retryIo.out()) as { status: string; errorText: string | null };
    expect(retried.status).toBe("ready");
    expect(retried.errorText).toBeNull();

    const cancelDoneIo = makeIO();
    expect(await runCli(["--home", home, "task", "cancel", id, "--json"], cancelDoneIo)).toBe(0);

    const unknownIo = makeIO();
    expect(await runCli(["--home", home, "task", "cancel", "nope"], unknownIo)).toBe(1);
    expect(unknownIo.err()).toContain('error: unknown task "nope"');
    const missingIo = makeIO();
    expect(await runCli(["--home", home, "task", "retry"], missingIo)).toBe(1);
    expect(missingIo.err()).toContain("missing task id");
    const subIo = makeIO();
    expect(await runCli(["--home", home, "task", "explode"], subIo)).toBe(1);
    expect(subIo.err()).toContain("approve|deny|retry|cancel");
  });

  test("task retry preserves long SQL DDL via --feedback=, --feedback-file, and --feedback -", async () => {
    const ddl = [
      "-- DDL migration header (starts with double dash)",
      ...Array.from({ length: 30 }, (_, idx) => {
        const n = String(idx).padStart(2, "0");
        return `CREATE TABLE retry_tbl_${n} (\n  id BIGSERIAL PRIMARY KEY,\n  owner_id UUID NOT NULL,\n  marker TEXT NOT NULL DEFAULT 'tbl_${n}_ok',\n  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()\n);\nCREATE INDEX idx_retry_tbl_${n}_owner ON retry_tbl_${n}(owner_id);`;
      }),
      "-- DDL_END_MARKER",
    ].join("\n\n");
    expect(ddl.length).toBeGreaterThan(6_000);

    // 1. Inline --feedback=<ddl> (leading `--` must not be swallowed as a flag).
    {
      const { home, id } = homeWithTask(true);
      const io = makeIO();
      expect(await runCli(["--home", home, "task", "retry", id, `--feedback=${ddl}`], io)).toBe(0);
      const parsed = JSON.parse(io.out()) as { body: string };
      expect(parsed.body).toContain(ddl);
      const db = openDatabase(join(home, "hub.db"));
      const ev = listTaskEvents(db, id).find((e) => e.kind === "retried");
      db.close();
      expect(ev?.payload.feedback).toBe(ddl);
    }

    // 2. Bare --feedback followed by a `--` token must error instead of recording "true".
    {
      const { home, id } = homeWithTask(true);
      const io = makeIO();
      expect(await runCli(["--home", home, "task", "retry", id, "--feedback", ddl], io)).toBe(1);
      expect(io.err()).toContain("--feedback requires a value");
    }

    // 3. --feedback-file <path> reads multi-line DDL verbatim without escaping issues.
    {
      const { home, id } = homeWithTask(true);
      const ddlPath = join(home, "migration.sql");
      writeFileSync(ddlPath, `${ddl}\n`, "utf8");
      const io = makeIO();
      expect(await runCli(["--home", home, "task", "retry", id, "--feedback-file", ddlPath], io)).toBe(0);
      const parsed = JSON.parse(io.out()) as { body: string };
      expect(parsed.body).toContain(ddl);
      const db = openDatabase(join(home, "hub.db"));
      const ev = listTaskEvents(db, id).find((e) => e.kind === "retried");
      db.close();
      expect(ev?.payload.feedback).toBe(ddl);
    }

    // 4. --feedback - reads stdin verbatim.
    {
      const { PassThrough } = await import("node:stream");
      const { home, id } = homeWithTask(true);
      const stdin = new PassThrough();
      stdin.end(`${ddl}\n`);
      const io = makeIO({ stdin });
      expect(await runCli(["--home", home, "task", "retry", id, "--feedback", "-"], io)).toBe(0);
      const parsed = JSON.parse(io.out()) as { body: string };
      expect(parsed.body).toContain(ddl);
      const db = openDatabase(join(home, "hub.db"));
      const ev = listTaskEvents(db, id).find((e) => e.kind === "retried");
      db.close();
      expect(ev?.payload.feedback).toBe(ddl);
    }

    // 5. Validation errors: both flags, missing file, empty file, empty stdin.
    {
      const { PassThrough } = await import("node:stream");
      const { home, id } = homeWithTask(true);
      const emptyFile = join(home, "empty.sql");
      writeFileSync(emptyFile, "   \n", "utf8");

      const bothIo = makeIO();
      expect(await runCli(["--home", home, "task", "retry", id, "--feedback", "x", "--feedback-file", emptyFile], bothIo)).toBe(1);
      expect(bothIo.err()).toContain("at most one of");

      const missingIo = makeIO();
      expect(await runCli(["--home", home, "task", "retry", id, "--feedback-file", join(home, "missing.sql")], missingIo)).toBe(1);
      expect(missingIo.err()).toContain("cannot read");

      const emptyFileIo = makeIO();
      expect(await runCli(["--home", home, "task", "retry", id, "--feedback-file", emptyFile], emptyFileIo)).toBe(1);
      expect(emptyFileIo.err()).toContain("is empty");

      const emptyStdin = new PassThrough();
      emptyStdin.end("  \n");
      const emptyStdinIo = makeIO({ stdin: emptyStdin });
      expect(await runCli(["--home", home, "task", "retry", id, "--feedback", "-"], emptyStdinIo)).toBe(1);
      expect(emptyStdinIo.err()).toContain("empty stdin");
    }

    // 6. Body exceeding MAX_WORKER_TASK_BODY_CHARS succeeds with full persistence and warns on stderr.
    {
      const { home, id } = homeWithTask(true);
      const hugeFile = join(home, "huge.sql");
      const hugeDdl = `-- huge\n${"X".repeat(MAX_WORKER_TASK_BODY_CHARS + 100)}`;
      writeFileSync(hugeFile, hugeDdl, "utf8");
      const io = makeIO();
      expect(await runCli(["--home", home, "task", "retry", id, "--feedback-file", hugeFile], io)).toBe(0);
      const parsed = JSON.parse(io.out()) as { body: string };
      expect(parsed.body).toContain(hugeDdl);
      expect(io.err()).toContain("warning: task body is");
      expect(io.err()).toContain(String(MAX_WORKER_TASK_BODY_CHARS));
    }
  });
});

// ---------------------------------------------------------------------------
// Task 11: init --template
// ---------------------------------------------------------------------------

describe("init --template", () => {
  test("work-pr-gated: user flags win, template projects/cron kept with rewritten paths", async () => {
    const home = makeTempDir("herald-tpl-");
    const io = makeIO();
    expect(await runCli(["--home", home, "init", "--non-interactive", "--template", "work-pr-gated", "--profile", "mine"], io)).toBe(0);
    const result = lastJsonLine(io.out()) as {
      template: string;
      profile: string;
      mode: string;
      projects: Array<{ slug: string; workflowFile?: string }>;
      nextSteps: string[];
    };
    expect(result.template).toBe("work-pr-gated");
    expect(result.profile).toBe("mine");
    expect(result.mode).toBe("gated");
    expect(result.projects.map((project) => project.slug)).toEqual(["backend", "web"]);
    expect(result.projects[0]!.workflowFile).toBe(join(home, "workflows", "pr-gated.md"));
    expect(result.nextSteps[0]).toContain("herald doctor");

    const written = JSON.parse(readFileSync(join(home, "config.json"), "utf8")) as {
      cronJobs: Array<{ id: string; monitorCommand?: string }>;
      execution: { finalizerCommand: string };
      telegram: { allowedUserIds: number[] };
    };
    expect(written.cronJobs.map((job) => job.id)).toEqual(["ci-nightly", "deps-audit"]);
    expect(written.cronJobs[0]!.monitorCommand).toBe(join(home, "scripts", "ci-status.sh"));
    expect(written.execution.finalizerCommand).toBe(join(home, "scripts", "open-pr.sh"));
    expect(written.telegram.allowedUserIds).toEqual([]);
  });

  test("--project replaces the template projects; --template none keeps the plain output", async () => {
    const home = makeTempDir("herald-tpl2-");
    const io = makeIO();
    expect(await runCli(["--home", home, "init", "--non-interactive", "--template", "personal-direct", "--project", `demo=${home}`], io)).toBe(0);
    const result = lastJsonLine(io.out()) as { projects: Array<{ slug: string }>; mode: string };
    expect(result.projects.map((project) => project.slug)).toEqual(["demo"]);
    // The template's execution mode wins when the user did not pass --mode.
    expect(result.mode).toBe("single-pass");

    const plainHome = makeTempDir("herald-tpl3-");
    const plainIo = makeIO();
    expect(await runCli(["--home", plainHome, "init", "--non-interactive", "--template", "none"], plainIo)).toBe(0);
    expect((lastJsonLine(plainIo.out()) as { projects: unknown[] }).projects).toEqual([]);
  });

  test("unknown templates and broken loaders exit 1 before writing config.json", async () => {
    const home = makeTempDir("herald-tpl4-");
    const io = makeIO();
    expect(await runCli(["--home", home, "init", "--non-interactive", "--template", "enterprise"], io)).toBe(1);
    expect(io.err()).toContain(`invalid --template "enterprise" (expected ${INIT_TEMPLATES.join("|")})`);
    expect(existsSync(join(home, "config.json"))).toBe(false);

    const brokenIo = makeIO({
      loadTemplate: () => {
        throw new Error("ENOENT");
      },
    });
    expect(await runCli(["--home", home, "init", "--non-interactive", "--template", "personal-direct"], brokenIo)).toBe(1);
    expect(brokenIo.err()).toContain('cannot load --template "personal-direct": ENOENT');
    expect(existsSync(join(home, "config.json"))).toBe(false);
  });

  test("--template resolves examples/ through HERALD_EXAMPLES_DIR (one fixture template replaces the repo's)", async () => {
    // One template with values the repo's templates do not have, plus one workflow and one skill.
    const fixture = makeTempDir("herald-examples-env-");
    writeFileSync(
      join(fixture, "personal-direct.config.json"),
      JSON.stringify({ profile: "from-env", wsPort: 47901, execution: { mode: "gated" }, projects: [] }),
    );
    mkdirSync(join(fixture, "workflows"));
    writeFileSync(join(fixture, "workflows", "env-only.md"), "# env\n");
    mkdirSync(join(fixture, "skills", "env-only-skill"), { recursive: true });
    writeFileSync(join(fixture, "skills", "env-only-skill", "SKILL.md"), "---\nname: env-only-skill\ndescription: fixture\n---\n# fixture\n");
    const home = makeTempDir("herald-tpl-env-");
    // The template loader falls back to the resolved examples dir (io.env); the two dir thunks
    // are what defaultCliIO builds from it.
    const env = { HOME: home, HERALD_EXAMPLES_DIR: fixture };
    const io = makeIO({
      env,
      exampleWorkflowsDir: () => join(examplesDir(env), "workflows"),
      exampleSkillsDir: () => join(examplesDir(env), "skills"),
    });
    expect(await runCli(["--home", home, "init", "--non-interactive", "--template", "personal-direct"], io)).toBe(0);

    const result = lastJsonLine(io.out()) as { template: string; mode: string; seededSkills: string[]; copiedWorkflows: string[] };
    // The fixture's execution mode reaches config.json (the repo's template is single-pass).
    expect(result.template).toBe("personal-direct");
    expect(result.mode).toBe("gated");
    expect(result.seededSkills).toEqual(["env-only-skill"]);
    expect(result.copiedWorkflows).toEqual([join(home, "workflows", "env-only.md")]);
    expect(existsSync(join(home, "skills", "env-only-skill", "SKILL.md"))).toBe(true);
    expect(readdirSync(join(home, "workflows"))).toEqual(["env-only.md"]);
  });

  test("init fails before writing anything when the examples directory cannot be resolved (standalone without examples/)", async () => {
    const home = makeTempDir("herald-tpl-noexamples-");
    const missing = (): string => {
      throw new Error(
        "examples directory not found for /usr/local/bin/herald: expected /usr/local/bin/examples or /usr/local/share/herald/examples (set HERALD_EXAMPLES_DIR to point at one)",
      );
    };
    const io = makeIO({ exampleSkillsDir: missing, exampleWorkflowsDir: missing });
    expect(await runCli(["--home", home, "init", "--non-interactive", "--template", "personal-direct"], io)).toBe(1);
    expect(io.err()).toContain("error: cannot resolve the examples directory: ");
    expect(io.err()).toContain("/usr/local/bin/examples or /usr/local/share/herald/examples");
    expect(io.err()).toContain("HERALD_EXAMPLES_DIR");
    expect(io.out()).toBe("");
    expect(readdirSync(home)).toEqual([]);
  });

  test("example workflows are copied into workflows/ without overwriting existing files", async () => {
    const home = makeTempDir("herald-tpl5-");
    const source = makeTempDir("herald-tpl-src-");
    writeFileSync(join(source, "a.md"), "# a\n");
    writeFileSync(join(source, "b.txt"), "ignored");
    const io = makeIO({ exampleWorkflowsDir: source });
    expect(await runCli(["--home", home, "init", "--non-interactive"], io)).toBe(0);
    expect(existsSync(join(home, "workflows", "a.md"))).toBe(true);
    expect(existsSync(join(home, "workflows", "b.txt"))).toBe(false);
    expect((lastJsonLine(io.out()) as { copiedWorkflows: string[] }).copiedWorkflows).toEqual([
      join(home, "workflows", "a.md"),
    ]);

    writeFileSync(join(home, "workflows", "a.md"), "mine\n");
    const again = makeIO({ exampleWorkflowsDir: source });
    expect(await runCli(["--home", home, "init", "--non-interactive", "--force"], again)).toBe(0);
    expect(readFileSync(join(home, "workflows", "a.md"), "utf8")).toBe("mine\n");
  });

  test("mergeInitTemplate and rewriteTemplatePaths are pure", () => {
    const template = {
      profile: "work",
      wsPort: 1,
      telegram: { allowedUserIds: [9] },
      execution: { mode: "gated", maxJudgeRounds: 2 },
      projects: [{ slug: "a" }],
      cronJobs: [{ id: "j", monitorCommand: `${TEMPLATE_HOME_PLACEHOLDER}/scripts/x.sh` }],
    };
    const merged = mergeInitTemplate(template, { profile: "p", wsPort: 2, telegramUserIds: [1], mode: "single-pass", projects: [] });
    expect(merged).toMatchObject({
      profile: "p",
      wsPort: 2,
      telegram: { allowedUserIds: [1] },
      execution: { mode: "single-pass", maxJudgeRounds: 2 },
      projects: [{ slug: "a" }],
    });
    expect(template.profile).toBe("work"); // input not mutated
    const rewritten = rewriteTemplatePaths(merged, "/hub");
    expect((rewritten.cronJobs as Array<{ monitorCommand: string }>)[0]!.monitorCommand).toBe("/hub/scripts/x.sh");
    expect(rewriteTemplatePaths({ a: ["x", `${TEMPLATE_HOME_PLACEHOLDER}/y`] }, "/hub")).toEqual({ a: ["x", "/hub/y"] });
  });
});

describe("help text", () => {
  test("lists the Task 11 commands and flags", () => {
    const text = helpText();
    for (const needle of [
      "doctor [--json] [--fix] [--network]",
      "retro [--days <1..90>] [--json]",
      "logs [--task <id>] [--lines <n>] [--json]",
      "task retry <id>",
      "task cancel <id>",
      "--template personal-direct|work-pr-gated|none",
      "stop = bootout",
      // Task 20: the send command.
      'send "<text>" [--ask] [--json]',
      // Task 29: --project on every memory verb.
      "memory show [--file soul|user|memory] [--project <slug>]",
      'memory add "<fact>" [--to user|memory] [--project <slug>]',
      'memory patch "<old>" --with "<new>" [--to user|memory] [--project <slug>]',
      'memory remove "<substring>" [--to user|memory] [--project <slug>]',
      // Task 30: memory consolidate.
      "memory consolidate [--to user|memory] [--project <slug>] [--dry-run]",
      "skill rollback memory/<kind> --entry <ledger-id>",
      "memory path [--file soul|user|memory] [--project <slug>]",
      // Task 43: service print + --init, the standalone executable build.
      "service install|uninstall|start|stop|restart|status|print [--profile <p>]",
      "[--init launchd|systemd]",
      "      the Linux systemd user unit (default on Linux; --init overrides). stop = bootout",
      // Task 5: ui command and chat --plain.
      "chat [--home <dir>] [--plain]",
      "ui [--no-open]",
    ]) {
      expect(text).toContain(needle);
    }
  });
});

// ---------------------------------------------------------------------------
// ui
// ---------------------------------------------------------------------------

describe("runCli ui", () => {
  function uiHome(wsPort = 47315, token = "secret+token/abc=123"): string {
    const home = makeTempDir("herald-ui-");
    writeConfig(home, { wsPort });
    if (token.length > 0) writeToken(home, token);
    return home;
  }

  function fakeFetch(handler: (input: string | Request | URL, init?: RequestInit) => Promise<Response>): typeof fetch {
    return (async (input: string | Request | URL, init?: RequestInit) => handler(input, init)) as unknown as typeof fetch;
  }

  test("exits 1 when daemon /health is unreachable", async () => {
    const home = uiHome();
    let openCalled = false;
    const io = makeIO({
      fetch: fakeFetch(async () => {
        throw new Error("connection refused");
      }),
      openUrl: async () => {
        openCalled = true;
        return true;
      },
    });
    const code = await runCli(["--home", home, "ui"], io);
    expect(code).toBe(1);
    expect(io.err()).toBe("error: daemon is not running (try: herald service start)\n");
    expect(io.out()).toBe("");
    expect(openCalled).toBe(false);
  });

  test("exits 1 when daemon /health returns non-OK status", async () => {
    const home = uiHome();
    let openCalled = false;
    const io = makeIO({
      fetch: fakeFetch(async () => new Response("unavailable", { status: 503 })),
      openUrl: async () => {
        openCalled = true;
        return true;
      },
    });
    const code = await runCli(["--home", home, "ui"], io);
    expect(code).toBe(1);
    expect(io.err()).toBe("error: daemon is not running (try: herald service start)\n");
    expect(io.out()).toBe("");
    expect(openCalled).toBe(false);
  });

  test("opens browser with encoded hash token, prints base URL only, and never leaks token", async () => {
    const token = "secret+token/abc=123";
    const encoded = encodeURIComponent(token);
    const home = uiHome(47315, token);
    const fetchedUrls: string[] = [];
    const openedUrls: string[] = [];
    const io = makeIO({
      fetch: fakeFetch(async (input) => {
        fetchedUrls.push(String(input));
        return new Response(JSON.stringify({ ok: true }), { status: 200 });
      }),
      openUrl: async (url) => {
        openedUrls.push(url);
        return true;
      },
    });
    const code = await runCli(["--home", home, "ui"], io);
    expect(code).toBe(0);
    expect(fetchedUrls).toEqual(["http://127.0.0.1:47315/health"]);
    expect(openedUrls).toEqual([`http://127.0.0.1:47315/#token=${encoded}`]);
    expect(io.out()).toBe("Web UI: http://127.0.0.1:47315/\n");
    expect(io.err()).toBe("");
    expect(io.out()).not.toContain(token);
    expect(io.out()).not.toContain(encoded);
    expect(io.err()).not.toContain(token);
    expect(io.err()).not.toContain(encoded);
  });

  test("prints fallback hint and exits 0 when openUrl returns false without leaking token", async () => {
    const token = "secret+token/xyz=789";
    const encoded = encodeURIComponent(token);
    const home = uiHome(47316, token);
    const io = makeIO({
      fetch: fakeFetch(async () => new Response(JSON.stringify({ ok: true }), { status: 200 })),
      openUrl: async () => false,
    });
    const code = await runCli(["--home", home, "ui"], io);
    expect(code).toBe(0);
    expect(io.out()).toBe(
      `Web UI: http://127.0.0.1:47316/\n(could not open browser; paste token from ${join(home, "daemon.token")})\n`,
    );
    expect(io.err()).toBe("");
    expect(io.out()).not.toContain(token);
    expect(io.out()).not.toContain(encoded);
    expect(io.err()).not.toContain(token);
    expect(io.err()).not.toContain(encoded);
  });

  test("--no-open skips openUrl, prints base URL and token path hint, and never leaks token", async () => {
    const token = "secret+token/noopen=456";
    const encoded = encodeURIComponent(token);
    const home = uiHome(47317, token);
    let openCalled = false;
    const io = makeIO({
      fetch: fakeFetch(async () => new Response(JSON.stringify({ ok: true }), { status: 200 })),
      openUrl: async () => {
        openCalled = true;
        return true;
      },
    });
    const code = await runCli(["--home", home, "ui", "--no-open"], io);
    expect(code).toBe(0);
    expect(openCalled).toBe(false);
    expect(io.out()).toBe(
      `Web UI: http://127.0.0.1:47317/\n(paste token from ${join(home, "daemon.token")})\n`,
    );
    expect(io.err()).toBe("");
    expect(io.out()).not.toContain(token);
    expect(io.out()).not.toContain(encoded);
    expect(io.err()).not.toContain(token);
    expect(io.err()).not.toContain(encoded);
  });

  test("falls back cleanly on unsupported platform when openUrl is not injected", async () => {
    const token = "secret+token/win=321";
    const encoded = encodeURIComponent(token);
    const home = uiHome(47318, token);
    const io = makeIO({
      platform: "win32",
      fetch: fakeFetch(async () => new Response(JSON.stringify({ ok: true }), { status: 200 })),
    });
    const code = await runCli(["--home", home, "ui"], io);
    expect(code).toBe(0);
    expect(io.out()).toBe(
      `Web UI: http://127.0.0.1:47318/\n(could not open browser; paste token from ${join(home, "daemon.token")})\n`,
    );
    expect(io.out()).not.toContain(token);
    expect(io.out()).not.toContain(encoded);
  });

  test("exits 1 when daemon /health is 200 but daemon.token is missing", async () => {
    const home = uiHome(47319, "");
    let openCalled = false;
    const io = makeIO({
      fetch: fakeFetch(async () => new Response(JSON.stringify({ ok: true }), { status: 200 })),
      openUrl: async () => {
        openCalled = true;
        return true;
      },
    });
    const code = await runCli(["--home", home, "ui"], io);
    expect(code).toBe(1);
    expect(io.err()).toContain("daemon token not found");
    expect(openCalled).toBe(false);
  });

  test("herald --help, herald ui --help, and herald chat --help mention ui, inline scrollback TUI, and --plain", async () => {
    for (const args of [["--help"], ["ui", "--help"], ["chat", "--help"]]) {
      const io = makeIO();
      const code = await runCli(args, io);
      expect(code).toBe(0);
      expect(io.out()).toContain("ui");
      expect(io.out()).toContain("inline scrollback TUI");
      expect(io.out()).toContain("--plain");
    }
  });

  test("defaultOpenUrl and defaultCopyText fail gracefully on unsupported platforms", async () => {
    expect(await defaultOpenUrl("http://127.0.0.1:47310/", "win32")).toBe(false);
    expect(await defaultCopyText("hello", "win32")).toBe(false);
  });

  test("cmdChat wires openUrl and copyText through runCliChat to TUI /ui and /copy", async () => {
    const { PassThrough } = await import("node:stream");
    const { openDatabase } = await import("../src/db");
    const { appendMessage } = await import("../src/kanban/state");
    const { startWsServer } = await import("../src/channels/ws-server");

    const db = openDatabase(":memory:");
    const config = appConfigSchema.parse({
      profile: "wire-test",
      projects: [{ slug: "demo", paths: ["/tmp/demo"] }],
    });
    const orch = new HubOrchestrator({
      db,
      config,
      secrets: ["tok"],
      runnerFactory: () => ({
        startSession: async () => ({
          sessionId: "s_wire",
          agentCapabilities: {},
          loadSessionSupported: true,
          systemPromptAppendSupported: true,
        }),
        loadSession: async (sessionId: string) => ({
          sessionId,
          agentCapabilities: {},
          loadSessionSupported: true,
          systemPromptAppendSupported: true,
        }),
        sendPrompt: async (sessionId: string) => ({
          sessionId,
          stopReason: "end_turn" as const,
          text: "ok",
          cancelled: false,
        }),
        cancel: async () => {},
        closeSession: async () => {},
        close: async () => {},
      }),
      cwd: "/tmp/herald-cli-wire",
      timeouts: { acpIdleTimeoutMs: 60, approvalTimeoutMs: 5000 },
    });
    appendMessage(db, { taskId: null, role: "assistant", source: "cli", content: "copy-me-via-cli" });
    const token = "cli-wire-token+abc";
    const handle = await startWsServer({ port: 0, token, orchestrator: orch, db });
    const home = uiHome(handle.port, token);

    const stdin = new PassThrough() as unknown as NodeJS.ReadStream & {
      isTTY: boolean;
      setRawMode: (mode: boolean) => unknown;
    };
    stdin.isTTY = true;
    stdin.setRawMode = () => stdin;
    const stdout = new PassThrough() as unknown as NodeJS.WriteStream & {
      isTTY: boolean;
      columns: number;
      rows: number;
    };
    stdout.isTTY = true;
    stdout.columns = 80;
    stdout.rows = 24;
    let out = "";
    stdout.on("data", (c: Buffer) => {
      out += c.toString("utf8");
    });
    const stderr = new PassThrough() as unknown as NodeJS.WriteStream;

    const opened: string[] = [];
    const copied: string[] = [];
    const runPromise = runCli(["--home", home, "chat"], {
      stdin,
      stdout,
      stderr,
      env: {},
      isTTY: true,
      openUrl: async (url) => {
        opened.push(url);
        return true;
      },
      copyText: async (text) => {
        copied.push(text);
        return true;
      },
    });

    try {
      const waitFor = async (pred: () => boolean) => {
        const end = Date.now() + 3000;
        while (Date.now() < end) {
          if (pred()) return;
          await new Promise((r) => setTimeout(r, 10));
        }
        throw new Error("timed out waiting for CLI TUI output");
      };
      await waitFor(() => out.includes("copy-me-via-cli"));
      stdin.write("/ui\r");
      await waitFor(() => opened.length === 1);
      expect(opened).toEqual([`http://127.0.0.1:${handle.port}/#token=${encodeURIComponent(token)}`]);
      expect(out).not.toContain(token);
      expect(out).not.toContain(encodeURIComponent(token));

      stdin.write("/copy\r");
      await waitFor(() => copied.length === 1);
      expect(copied).toEqual(["copy-me-via-cli"]);

      stdin.write("/exit\r");
      expect(await runPromise).toBe(0);
    } finally {
      await handle.close();
      db.close();
    }
  });
});

describe("runCli reload", () => {
  test("herald reload posts to /api/reload and prints JSON response on success", async () => {
    const home = makeTempDir("herald-reload-cli-");
    writeConfig(home, { wsPort: 47888 });
    writeToken(home);
    const seen: Array<{ url: string; method?: string; auth?: string | null }> = [];
    const io = makeIO({
      fetch: (async (input: string | URL | Request, init?: RequestInit) => {
        const headers = new Headers(init?.headers);
        seen.push({ url: String(input), method: init?.method, auth: headers.get("authorization") });
        return new Response(
          JSON.stringify({
            ok: true,
            reloaded: ["config", "models", "projects", "mcp", "cron"],
            mcpCount: 2,
            projectCount: 1,
            cron: { ok: true, count: 0, added: [], removed: [], updated: [] },
          }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      }) as typeof fetch,
    });
    expect(await runCli(["--home", home, "reload"], io)).toBe(0);
    expect(seen).toHaveLength(1);
    expect(seen[0]!.url).toBe("http://127.0.0.1:47888/api/reload");
    expect(seen[0]!.method).toBe("POST");
    expect(seen[0]!.auth).toMatch(/^Bearer /);
    expect(JSON.parse(io.out())).toMatchObject({ ok: true, mcpCount: 2, projectCount: 1 });
  });

  test("herald reload exits 1 when daemon rejects reload, is unreachable, or token is missing", async () => {
    const home = makeTempDir("herald-reload-fail-");
    writeConfig(home, { wsPort: 47889 });

    const noTokenIO = makeIO();
    expect(await runCli(["--home", home, "reload"], noTokenIO)).toBe(1);
    expect(noTokenIO.err()).toContain("daemon token not found");

    writeToken(home);
    const downIO = makeIO({
      fetch: (async () => {
        throw new Error("ECONNREFUSED");
      }) as unknown as typeof fetch,
    });
    expect(await runCli(["--home", home, "reload"], downIO)).toBe(1);
    expect(downIO.err()).toContain("daemon not reachable");

    const rejectIO = makeIO({
      fetch: (async () =>
        new Response(JSON.stringify({ ok: false, error: "bad config" }), {
          status: 400,
          headers: { "content-type": "application/json" },
        })) as unknown as typeof fetch,
    });
    expect(await runCli(["--home", home, "reload"], rejectIO)).toBe(1);
    expect(JSON.parse(rejectIO.out())).toEqual({ ok: false, error: "bad config" });
  });

  test("herald project add triggers best-effort POST /api/reload", async () => {
    const home = makeTempDir("herald-proj-reload-");
    const repo = makeTempDir("herald-proj-reload-repo-");
    writeConfig(home, { wsPort: 47890, projects: [] });
    writeToken(home);
    const urls: string[] = [];
    const io = makeIO({
      fetch: (async (input: string | URL | Request) => {
        urls.push(String(input));
        return new Response(
          JSON.stringify({
            ok: true,
            reloaded: ["config", "models", "projects", "mcp", "cron"],
            mcpCount: 0,
            projectCount: 1,
            cron: { ok: true, count: 0, added: [], removed: [], updated: [] },
          }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      }) as typeof fetch,
    });
    expect(await runCli(["--home", home, "project", "add", "demo", "--path", repo], io)).toBe(0);
    expect(urls).toEqual(["http://127.0.0.1:47890/api/reload"]);
    expect(io.err()).toContain("daemon reloaded");
    expect(lastJsonLine(io.out())).toMatchObject({ slug: "demo" });
  });
});

describe("herald permissions", () => {
  test("list, set-mode, allow-path/remove-path, allow-cmd/remove-cmd, mcp, --project, and role guard", async () => {
    const home = makeTempDir("herald-perms-cli-");
    const repo = makeTempDir("herald-perms-repo-");
    writeConfig(home, {
      wsPort: 47891,
      projects: [{ slug: "alpha", paths: [repo], defaultBranch: "main" }],
    });
    writeToken(home);
    const urls: string[] = [];
    const makeOkIO = (env?: NodeJS.ProcessEnv) =>
      makeIO({
        env: { HOME: home, ...(env ?? {}) },
        fetch: (async (input: string | URL | Request) => {
          urls.push(String(input));
          return new Response(
            JSON.stringify({
              ok: true,
              reloaded: ["config", "models", "projects", "mcp", "cron"],
              mcpCount: 0,
              projectCount: 1,
              cron: { ok: true, count: 0, added: [], removed: [], updated: [] },
            }),
            { status: 200, headers: { "content-type": "application/json" } },
          );
        }) as unknown as typeof fetch,
      });

    // Role guard blocks mutations under HERALD_ROLE=worker.
    const workerIO = makeOkIO({ HERALD_ROLE: "worker" });
    expect(await runCli(["--home", home, "permissions", "set-mode", "strict"], workerIO)).toBe(1);
    expect(workerIO.err()).toContain("reserved for the hub session");
    // Read-only list still works for worker.
    const workerListIO = makeOkIO({ HERALD_ROLE: "worker" });
    expect(await runCli(["--home", home, "permissions", "list", "--json"], workerListIO)).toBe(0);
    expect(JSON.parse(workerListIO.out()).guardrails.mode).toBe("workspace");

    // Profile-level set-mode supports auto and supervised-shell.
    expect(await runCli(["--home", home, "permissions", "set-mode", "auto"], makeOkIO())).toBe(0);
    const autoListIO = makeOkIO();
    expect(await runCli(["--home", home, "permissions", "list", "--json"], autoListIO)).toBe(0);
    expect(JSON.parse(autoListIO.out()).guardrails.mode).toBe("auto");

    expect(await runCli(["--home", home, "permissions", "set-mode", "supervised-shell"], makeOkIO())).toBe(0);

    // Invalid regex rejected before writing config.
    const badRegexIO = makeOkIO();
    expect(await runCli(["--home", home, "permissions", "allow-cmd", "[unclosed"], badRegexIO)).toBe(1);
    expect(badRegexIO.err()).toContain("invalid regex");

    // Project-scoped allow/remove path, allow/remove cmd, and mcp policy.
    expect(await runCli(["--home", home, "permissions", "allow-path", "/shared/docs", "--project", "alpha"], makeOkIO())).toBe(0);
    expect(await runCli(["--home", home, "permissions", "allow-cmd", "^bun\\s+test(?:\\s|$)", "--project", "alpha"], makeOkIO())).toBe(0);
    expect(await runCli(["--home", home, "permissions", "mcp", "docs:search", "allow", "--project", "alpha"], makeOkIO())).toBe(0);

    const listProjIO = makeOkIO();
    expect(await runCli(["--home", home, "permissions", "list", "--project", "alpha", "--json"], listProjIO)).toBe(0);
    const listed = JSON.parse(listProjIO.out()) as {
      project: string;
      guardrails: {
        mode: string;
        allowedReadPaths: string[];
        allowCommandPatterns: string[];
        mcpPolicy: Record<string, string>;
      };
    };
    expect(listed.project).toBe("alpha");
    expect(listed.guardrails.mode).toBe("supervised-shell");
    expect(listed.guardrails.allowedReadPaths).toEqual(["/shared/docs"]);
    expect(listed.guardrails.allowCommandPatterns).toEqual(["^bun\\s+test(?:\\s|$)"]);
    expect(listed.guardrails.mcpPolicy).toEqual({ "docs:search": "allow" });

    // Remove path & cmd cleanly.
    expect(await runCli(["--home", home, "permissions", "remove-path", "/shared/docs", "--project", "alpha"], makeOkIO())).toBe(0);
    expect(await runCli(["--home", home, "permissions", "remove-cmd", "^bun\\s+test(?:\\s|$)", "--project", "alpha"], makeOkIO())).toBe(0);

    // Removing missing entry exits 1.
    const missIO = makeOkIO();
    expect(await runCli(["--home", home, "permissions", "remove-path", "/shared/docs", "--project", "alpha"], missIO)).toBe(1);
    expect(missIO.err()).toContain("not found");

    // Reload endpoint was called for every successful mutation (7 total).
    expect(urls.length).toBe(7);
    expect(urls.every((u) => u === "http://127.0.0.1:47891/api/reload")).toBe(true);
  });
});

// ---------------------------------------------------------------------------
// voice subcommand
// ---------------------------------------------------------------------------

describe("voice command", () => {
  test("voice status reports STT and recorder availability, unknown action exits 2", async () => {
    const home = makeTempDir("herald-voice-cli-");
    writeConfig(home, { projects: [{ slug: "demo", paths: [home] }] });
    const io = makeIO({ env: { PATH: "" }, platform: "darwin" });
    expect(await runCli(["--home", home, "voice", "status"], io)).toBe(0);
    expect(io.out()).toContain("voice input: enabled");
    expect(io.out()).toContain("STT backend: missing");
    expect(io.out()).toContain("recorder:    missing");
    expect(io.out()).toContain("language:    auto (multilingual)");
    expect(io.out()).toContain("model:       mlx-community/whisper-large-v3-turbo");
    expect(io.out()).toContain("install STT:");
    expect(io.out()).toContain("install rec:");

    const badIo = makeIO();
    expect(await runCli(["--home", home, "voice", "bogus"], badIo)).toBe(2);
    expect(badIo.err()).toContain('unknown voice action "bogus"');
  });

  test("voice language validates codes, sets ru + prompt, and resets to auto", async () => {
    const home = makeTempDir("herald-voice-lang-");
    writeConfig(home, { projects: [{ slug: "demo", paths: [home] }] });

    const setRuIo = makeIO({ env: { PATH: "" }, platform: "darwin" });
    expect(await runCli(["--home", home, "voice", "language", "ru", "--prompt", "Keep API in English"], setRuIo)).toBe(0);
    expect(setRuIo.out()).toContain("set voice language to ru");
    expect(setRuIo.out()).toContain("set voice initialPrompt");

    const statusIo = makeIO({ env: { PATH: "" }, platform: "darwin" });
    expect(await runCli(["--home", home, "voice", "status"], statusIo)).toBe(0);
    expect(statusIo.out()).toContain("language:    ru");
    expect(statusIo.out()).toContain("prompt:      Keep API in English");

    const setAutoIo = makeIO({ env: { PATH: "" }, platform: "darwin" });
    expect(await runCli(["--home", home, "voice", "language", "auto", "--clear-prompt"], setAutoIo)).toBe(0);
    expect(setAutoIo.out()).toContain("set voice language to auto (multilingual)");
    expect(setAutoIo.out()).toContain("cleared voice initialPrompt");

    const badLangIo = makeIO();
    expect(await runCli(["--home", home, "voice", "language", "invalid-lang"], badLangIo)).toBe(2);
    expect(badLangIo.err()).toContain("invalid language");
  });

  test("voice setup respects disabled config and prints hints without hanging on non-TTY stdin", async () => {
    const home = makeTempDir("herald-voice-setup-");
    writeConfig(home, { projects: [{ slug: "demo", paths: [home] }], voice: { enabled: false } });
    const disabledIo = makeIO({ env: { PATH: "" }, platform: "darwin" });
    expect(await runCli(["--home", home, "voice", "setup"], disabledIo)).toBe(0);
    expect(disabledIo.out()).toContain("disabled in config.json");

    writeConfig(home, { projects: [{ slug: "demo", paths: [home] }], voice: { enabled: true } });
    const nonTtyIo = makeIO({ env: { PATH: "" }, platform: "darwin" });
    expect(await runCli(["--home", home, "voice", "setup"], nonTtyIo)).toBe(0);
    expect(nonTtyIo.out()).toContain("voice.command");
    expect(nonTtyIo.out()).toContain("voice.recordCommand");
  });
});

describe("v0.13.0 CLI parity: permissions set-sandbox, stats, webhooks test", () => {
  test("permissions set-sandbox updates global & project scope, validates values, and refuses worker role", async () => {
    const home = makeTempDir("herald-cli-sandbox-");
    writeConfig(home, { projects: [{ slug: "alpha", paths: [home] }] });

    const setGlobal = makeIO();
    expect(await runCli(["--home", home, "permissions", "set-sandbox", "os"], setGlobal)).toBe(0);
    expect(setGlobal.out()).toContain('set guardrails sandbox to "os"');

    const listGlobal = makeIO();
    expect(await runCli(["--home", home, "permissions", "list"], listGlobal)).toBe(0);
    expect(listGlobal.out()).toContain("sandbox: os");

    const setProject = makeIO();
    expect(await runCli(["--home", home, "permissions", "set-sandbox", "off", "--project", "alpha"], setProject)).toBe(0);
    expect(setProject.out()).toContain("(project=alpha)");

    const listProjectJson = makeIO();
    expect(await runCli(["--home", home, "permissions", "list", "--project", "alpha", "--json"], listProjectJson)).toBe(0);
    const parsed = JSON.parse(listProjectJson.out()) as { guardrails: { sandbox: string } };
    // Monotonic merge: global "os" cannot be weakened by project "off"
    expect(parsed.guardrails.sandbox).toBe("os");

    const invalid = makeIO();
    expect(await runCli(["--home", home, "permissions", "set-sandbox", "bogus"], invalid)).toBe(1);
    expect(invalid.err()).toContain("invalid sandbox");

    const workerRefused = makeIO({ env: { HERALD_ROLE: "worker" } });
    expect(await runCli(["--home", home, "permissions", "set-sandbox", "off"], workerRefused)).toBe(1);
    expect(workerRefused.err()).toContain("reserved for the hub session");
  });

  test("stats prints operational analytics offline (human & --json) and validates --days", async () => {
    const home = makeTempDir("herald-cli-stats-");
    writeConfig(home, {
      projects: [{ slug: "web", paths: [home] }],
      runtime: { maxTasksPerDay: 5 },
    });

    // Empty db path still succeeds cleanly
    const emptyIo = makeIO();
    expect(await runCli(["--home", home, "stats", "--days", "7"], emptyIo)).toBe(0);
    expect(emptyIo.out()).toContain("Herald stats (last 7d):");
    expect(emptyIo.out()).toContain("0 started today / 5 max");

    // Seed tasks directly into hub.db
    const db = openDatabase(join(home, "hub.db"));
    try {
      const nowSec = Math.floor(Date.now() / 1000);
      const t1 = createTask(db, { title: "Ship feature", projectSlug: "web", workflow: "single-pass" }, nowSec - 120);
      startTask(db, t1.id, { workspacePath: home, branchName: "feat/a" }, nowSec - 100);
      db.query("UPDATE tasks SET status = 'done', completed_at = ?, updated_at = ? WHERE id = ?").run(
        nowSec - 40,
        nowSec - 40,
        t1.id,
      );
      const t2 = createTask(db, { title: "Fix lint", projectSlug: "web", workflow: "single-pass" }, nowSec - 60);
      startTask(db, t2.id, { workspacePath: home, branchName: "feat/b" }, nowSec - 50);
      failTask(db, t2.id, "lint failed", nowSec - 10);
    } finally {
      db.close();
    }

    const jsonIo = makeIO();
    expect(await runCli(["--home", home, "stats", "--days", "14", "--json"], jsonIo)).toBe(0);
    const data = JSON.parse(jsonIo.out()) as {
      days: number;
      totals: { done: number; failed: number };
      dailyBudget: { startedToday: number; maxTasksPerDay: number };
      byProject: Array<{ projectSlug: string; done: number }>;
    };
    expect(data.days).toBe(14);
    expect(data.totals.done).toBe(1);
    expect(data.totals.failed).toBe(1);
    expect(data.dailyBudget.startedToday).toBe(2);
    expect(data.dailyBudget.maxTasksPerDay).toBe(5);
    expect(data.byProject[0]?.projectSlug).toBe("web");

    const textIo = makeIO();
    expect(await runCli(["--home", home, "stats", "--days", "14"], textIo)).toBe(0);
    expect(textIo.out()).toContain("done=1");
    expect(textIo.out()).toContain("by project:");
    expect(textIo.out()).toContain("web:");

    const badLow = makeIO();
    expect(await runCli(["--home", home, "stats", "--days", "0"], badLow)).toBe(1);
    expect(badLow.err()).toContain("invalid --days");

    const badHigh = makeIO();
    expect(await runCli(["--home", home, "stats", "--days", "91"], badHigh)).toBe(1);
    expect(badHigh.err()).toContain("invalid --days");
  });

  test("webhooks test errors when unconfigured and delivers to local Slack webhook endpoint", async () => {
    const home = makeTempDir("herald-cli-webhooks-");
    writeConfig(home, { projects: [{ slug: "demo", paths: [home] }] });

    const uncfgIo = makeIO();
    expect(await runCli(["--home", home, "webhooks", "test"], uncfgIo)).toBe(1);
    expect(uncfgIo.err()).toContain("no Slack or Discord webhooks configured");

    const uncfgJson = makeIO();
    expect(await runCli(["--home", home, "webhooks", "test", "--json"], uncfgJson)).toBe(1);
    expect(JSON.parse(uncfgJson.out())).toEqual({ ok: false, error: "no_webhooks_configured" });

    let received = 0;
    const server = Bun.serve({
      hostname: "127.0.0.1",
      port: 0,
      fetch() {
        received += 1;
        return new Response("ok", { status: 200 });
      },
    });
    try {
      const hookUrl = `http://127.0.0.1:${server.port}/slack`;
      writeConfig(home, {
        projects: [{ slug: "demo", paths: [home] }],
        notifications: { slackWebhookUrl: hookUrl },
      });
      const okIo = makeIO();
      expect(await runCli(["--home", home, "webhooks", "test", "--json"], okIo)).toBe(0);
      expect(JSON.parse(okIo.out())).toEqual({ ok: true, sent: ["slack"] });
      expect(received).toBe(1);

      const textIo = makeIO();
      expect(await runCli(["--home", home, "webhooks", "test"], textIo)).toBe(0);
      expect(textIo.out()).toContain("sent test webhook to: slack");
      expect(received).toBe(2);
    } finally {
      server.stop(true);
    }

    const badSub = makeIO();
    expect(await runCli(["--home", home, "webhooks", "bogus"], badSub)).toBe(1);
    expect(badSub.err()).toContain('unknown webhooks subcommand "bogus"');
  });

  test("backup and restore export/restore secret-free bundles and refuse non-operator roles", async () => {
    const src = makeTempDir("herald-cli-bk-src-");
    const dst = makeTempDir("herald-cli-bk-dst-");
    writeConfig(src, {
      profile: "ops",
      projects: [{ slug: "demo", paths: [src] }],
      notifications: { slackWebhookUrl: "https://hooks.slack.com/services/T1/B1/SECRET" },
    });
    writeFileSync(join(src, ".env"), "TELEGRAM_BOT_TOKEN=tok_secret_999\n");
    writeFileSync(join(src, "soul.md"), "# Operator Soul\n");

    const workerBk = makeIO({ env: { HERALD_ROLE: "worker" } });
    expect(await runCli(["--home", src, "backup"], workerBk)).toBe(1);
    expect(workerBk.err()).toContain("reserved for the operator session");

    const backupPath = join(dst, "bundle.json");
    const bkIo = makeIO();
    expect(await runCli(["--home", src, "backup", backupPath, "--json"], bkIo)).toBe(0);
    const bkMeta = JSON.parse(bkIo.out());
    expect(bkMeta.ok).toBe(true);
    expect(bkMeta.redactedFields).toContain("config.json:notifications.slackWebhookUrl");
    const rawBundle = readFileSync(backupPath, "utf8");
    expect(rawBundle).not.toContain("tok_secret_999");
    expect(rawBundle).not.toContain("hooks.slack.com");

    const workerRs = makeIO({ env: { HERALD_ROLE: "judge" } });
    expect(await runCli(["--home", dst, "restore", backupPath], workerRs)).toBe(1);
    expect(workerRs.err()).toContain("reserved for the operator session");

    const dryIo = makeIO();
    expect(await runCli(["--home", dst, "restore", backupPath, "--dry-run", "--json"], dryIo)).toBe(0);
    expect(JSON.parse(dryIo.out()).dryRun).toBe(true);

    const rsIo = makeIO();
    expect(await runCli(["--home", dst, "restore", backupPath, "--json"], rsIo)).toBe(0);
    expect(JSON.parse(rsIo.out()).ok).toBe(true);
    expect(readFileSync(join(dst, "soul.md"), "utf8")).toBe("# Operator Soul\n");

    const conflictIo = makeIO();
    expect(await runCli(["--home", dst, "restore", backupPath], conflictIo)).toBe(1);
    expect(conflictIo.err()).toContain("--force");
  });

  test("task show --markdown and wave report produce clean Markdown summaries", async () => {
    const home = makeTempDir("herald-cli-md-");
    writeConfig(home, { projects: [{ slug: "web", paths: [home] }] });
    const db = openDatabase(join(home, "hub.db"));
    let taskId = "";
    try {
      const [t] = createWaveTasks(db, "wave-md", [
        { key: "api", projectSlug: "web", title: "Build report endpoint", workflow: "gated" },
      ]);
      taskId = t!.id;
      insertTaskEvent(db, taskId, "judge_verdict", { round: 1, verdict: "PASS" }, Math.floor(Date.now() / 1000));
    } finally {
      db.close();
    }

    const taskIo = makeIO();
    expect(await runCli(["--home", home, "task", "show", taskId, "--markdown"], taskIo)).toBe(0);
    expect(taskIo.out()).toContain("# Build report endpoint");
    expect(taskIo.out()).toContain("**Judge rounds:** 1");

    const waveIo = makeIO();
    expect(await runCli(["--home", home, "wave", "report", "wave-md"], waveIo)).toBe(0);
    expect(waveIo.out()).toContain("# Wave `wave-md`");
    expect(waveIo.out()).toContain("Build report endpoint");

    const waveJson = makeIO();
    expect(await runCli(["--home", home, "wave", "report", "wave-md", "--json"], waveJson)).toBe(0);
    expect(JSON.parse(waveJson.out()).wave.waveId).toBe("wave-md");

    const missingWave = makeIO();
    expect(await runCli(["--home", home, "wave", "report", "no-such-wave"], missingWave)).toBe(1);
    expect(missingWave.err()).toContain('unknown wave "no-such-wave"');
  });

  test("upgrade supports --dry-run --json and refuses non-operator roles; update --json prints check payload", async () => {
    const home = makeTempDir("herald-cli-upg-");
    writeConfig(home, { projects: [{ slug: "web", paths: [home] }] });

    const workerIo = makeIO({ env: { HERALD_ROLE: "worker" } });
    expect(await runCli(["--home", home, "upgrade"], workerIo)).toBe(1);
    expect(workerIo.err()).toContain("reserved for the operator session");

    const fakeFetch = (async () =>
      new Response(JSON.stringify({ version: "99.0.0" }), {
        status: 200,
        headers: { "content-type": "application/json" },
      })) as unknown as typeof fetch;

    const updIo = makeIO({ fetch: fakeFetch });
    expect(await runCli(["--home", home, "update", "--json"], updIo)).toBe(0);
    const upd = JSON.parse(updIo.out());
    expect(upd.latest).toBe("99.0.0");
    expect(upd.updateAvailable).toBe(true);

    const dryIo = makeIO({ fetch: fakeFetch });
    expect(await runCli(["--home", home, "upgrade", "--dry-run", "--json"], dryIo)).toBe(0);
    const dry = JSON.parse(dryIo.out());
    expect(dry.ok).toBe(true);
    expect(dry.target).toBe("99.0.0");
  });

  test("retro runs offline (text + --json) and validates --days; doctor --network runs mocked network probes", async () => {
    const home = makeTempDir("herald-cli-retro-");
    writeConfig(home, { projects: [{ slug: "app", paths: [home] }] });

    // Empty home (no hub.db) succeeds cleanly
    const emptyText = makeIO();
    expect(await runCli(["--home", home, "retro"], emptyText)).toBe(0);
    expect(emptyText.out()).toContain("Herald retro (last 7d) [no hub.db]");

    // Seed a task + approval and verify --json & text
    const nowSec = Math.floor(Date.now() / 1000);
    const db = openDatabase(join(home, "hub.db"));
    try {
      const t = createTask(db, { title: "Audit pipeline", projectSlug: "app", workflow: "single-pass" }, nowSec - 200);
      startTask(db, t.id, { workspacePath: home, branchName: "feat/audit" }, nowSec - 180);
      db.query("UPDATE tasks SET status = 'done', completed_at = ?, updated_at = ? WHERE id = ?").run(
        nowSec - 60,
        nowSec - 60,
        t.id,
      );
      db.query(
        "INSERT INTO approvals (id, task_id, preview, status, resolved_by, created_at, resolved_at) VALUES (?, ?, ?, 'approved', 'telegram', ?, ?)",
      ).run("ap_cli_1", t.id, "bun test", nowSec - 150, nowSec - 110);
    } finally {
      db.close();
    }

    const retroJson = makeIO({ now: () => nowSec });
    expect(await runCli(["--home", home, "retro", "--days", "14", "--json"], retroJson)).toBe(0);
    const parsed = JSON.parse(retroJson.out()) as {
      days: number;
      tasks: { done: number; longestDurationSec: number | null };
      approvals: { total: number; byChannel: { telegram: number }; waitTime: { totalSec: number; medianSec: number | null } };
    };
    expect(parsed.days).toBe(14);
    expect(parsed.tasks.done).toBe(1);
    expect(parsed.tasks.longestDurationSec).toBe(120);
    expect(parsed.approvals.total).toBe(1);
    expect(parsed.approvals.byChannel.telegram).toBe(1);
    expect(parsed.approvals.waitTime.totalSec).toBe(40);
    expect(parsed.approvals.waitTime.medianSec).toBe(40);

    const badLow = makeIO();
    expect(await runCli(["--home", home, "retro", "--days", "0"], badLow)).toBe(1);
    expect(badLow.err()).toContain("invalid --days");

    const badHigh = makeIO();
    expect(await runCli(["--home", home, "retro", "--days", "91"], badHigh)).toBe(1);
    expect(badHigh.err()).toContain("invalid --days");

    const badAlpha = makeIO();
    expect(await runCli(["--home", home, "retro", "--days", "abc"], badAlpha)).toBe(1);
    expect(badAlpha.err()).toContain("invalid --days");

    // doctor --network via mocked doctorDeps (100% offline)
    const netIo = makeIO({
      doctorDeps: {
        platform: "darwin",
        bunVersion: "1.4.0",
        node24BinDir: "/fake/nvm/v24.0.0/bin",
        locateAgy: () => "/fake/bin/agy",
        runAcpHandshake: async () => ({ ok: true, loadSession: true, systemPromptAppend: true }),
        telegramGetMe: async () => ({ ok: true, id: 1, username: "bot" }),
        readLaunchdState: async () => ({
          installed: true,
          loaded: true,
          running: true,
          pid: 123,
          lastExitCode: 0,
          plistPath: "/Users/someone/Library/LaunchAgents/com.herald.default.plist",
          print: { code: 0, stdout: "", stderr: "" },
        }),
        quickCheck: () => ({ ok: true, detail: "quick_check: ok" }),
        probeLocalProxyPorts: async (targets) => targets.map((t) => ({ ...t, open: false })),
        probeGitHub: async () => ({
          ssh: { ok: true, available: true, detail: "Hi octocat! You've successfully authenticated" },
          gh: { ok: true, available: true, detail: "Logged in to github.com" },
        }),
      },
    });
    expect(await runCli(["--home", home, "doctor", "--network", "--json"], netIo)).toBe(0);
    const doctorPayload = JSON.parse(netIo.out()) as { ok: boolean; checks: Array<{ id: string; status: string }> };
    expect(doctorPayload.ok).toBe(true);
    expect(doctorPayload.checks.map((c) => c.id)).toContain("network-proxy");
    expect(doctorPayload.checks.map((c) => c.id)).toContain("network-github");
  });
});
