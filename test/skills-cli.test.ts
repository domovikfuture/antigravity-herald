// Task 14 step 5: the read-only `agy-hub skill` CLI (list / show / validate / log).
// Same style as test/cli.test.ts: runCli with a capturing fake io, temp hub
// homes via mkdtempSync, a minimal valid config.json per home.

import { afterAll, describe, expect, test } from "bun:test";
import { appendFileSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Readable } from "node:stream";
import { runCli, type CliIO } from "../src/cli";
import { proposalsDir, saveProposal } from "../src/skills/apply";
import { appendLedger, readLedger } from "../src/skills/ledger";
import { HUB_ROLES } from "../src/skills/roles";
import { readUsage, readUsageEvents, recordUsage, usageEventsPath } from "../src/skills/usage";
import { acquireCuratorLock, readCuratorState } from "../src/skills/curator";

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
    env: { HOME: makeTempDir("agyhub-skill-oshome-") },
    isTTY: false,
    uid: typeof process.getuid === "function" ? process.getuid() : 501,
    bunPath: "/fake/bun",
    cliScriptPath: "/fake/agy-hub/src/cli.ts",
    cwd: makeTempDir("agyhub-skill-cwd-"), // plain dir: no repo tier up the tree
    out: () => outChunks.join(""),
    err: () => errChunks.join(""),
  };
  Object.assign(io, overrides);
  return io;
}

/** Minimal valid config.json in a temp hub home (same shape as the `cron list` test). */
function writeConfig(home: string, extra: Record<string, unknown> = {}): void {
  mkdirSync(home, { recursive: true });
  writeFileSync(
    join(home, "config.json"),
    JSON.stringify({ profile: "default", wsPort: 47310, projects: [], ...extra }),
  );
}

/** Writes a valid SKILL.md into `<parent>/<name>/` and returns the skill dir. */
function writeSkill(parent: string, name: string, description = `Use when the ${name} skill applies.`, body = "Step one.\nStep two.\n"): string {
  const dir = join(parent, name);
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  writeFileSync(join(dir, "SKILL.md"), ["---", `name: ${name}`, `description: ${description}`, "---", "", body, ""].join("\n"), { mode: 0o600 });
  return dir;
}

// ---------------------------------------------------------------------------
// skill list
// ---------------------------------------------------------------------------

describe("skill list", () => {
  test("human output: every skill with scope, name, description, shadowed/disabled suffixes, then problems", async () => {
    const home = makeTempDir("agyhub-skill-list-");
    writeConfig(home, {
      skills: { disabled: ["alpha"] },
      projects: [{ slug: "web", paths: [join(home, "web")] }],
    });
    writeSkill(join(home, "skills"), "alpha", "Use when the profile alpha skill applies.");
    writeSkill(join(home, "skills"), "beta", "Use when the beta skill applies.");
    writeSkill(join(home, "projects", "web", "skills"), "alpha", "Use when the project alpha skill applies.");
    // A broken skill dir: listed as a problem, exit code stays 0.
    const brokenDir = join(home, "skills", "broken");
    mkdirSync(brokenDir, { mode: 0o700 });
    writeFileSync(join(brokenDir, "SKILL.md"), "no frontmatter here\n", { mode: 0o600 });

    const io = makeIO();
    expect(await runCli(["--home", home, "skill", "list", "--project", "web"], io)).toBe(0);
    expect(io.out().split("\n")).toEqual([
      `project\talpha\tUse when the project alpha skill applies. [disabled]`,
      `profile\talpha\tUse when the profile alpha skill applies. [shadowed by project/web/alpha] [disabled]`,
      `profile\tbeta\tUse when the beta skill applies.`,
      `problem: missing_frontmatter — ${brokenDir} — start SKILL.md with a --- line and close the frontmatter with a second --- line`,
      "",
    ]);
  });

  test("--json returns { skills, problems } records with the pinned shape", async () => {
    const home = makeTempDir("agyhub-skill-list-json-");
    writeConfig(home);
    writeSkill(join(home, "skills"), "solo", "Use when the solo skill applies.");
    const io = makeIO();
    expect(await runCli(["--home", home, "skill", "list", "--json"], io)).toBe(0);
    const payload = JSON.parse(io.out().trim()) as {
      skills: Array<Record<string, unknown>>;
      problems: unknown[];
    };
    expect(payload.problems).toEqual([]);
    expect(payload.skills).toHaveLength(1);
    expect(Object.keys(payload.skills[0]!).sort()).toEqual(
      ["description", "dir", "disabled", "files", "id", "name", "projectSlug", "scope", "shadowedBy"].sort(),
    );
    expect(payload.skills[0]).toMatchObject({
      id: "profile/solo",
      scope: "profile",
      projectSlug: null,
      name: "solo",
      shadowedBy: null,
      disabled: false,
    });
  });

  test("--scope filters skills and problems", async () => {
    const home = makeTempDir("agyhub-skill-list-scope-");
    writeConfig(home, { projects: [{ slug: "web", paths: [join(home, "web")] }] });
    writeSkill(join(home, "skills"), "pro", "Use when the profile skill applies.");
    writeSkill(join(home, "projects", "web", "skills"), "proj", "Use when the project skill applies.");
    const io = makeIO();
    expect(await runCli(["--home", home, "skill", "list", "--project", "web", "--scope", "profile"], io)).toBe(0);
    expect(io.out().split("\n")).toEqual([`profile\tpro\tUse when the profile skill applies.`, ""]);

    const jsonIo = makeIO();
    expect(await runCli(["--home", home, "skill", "list", "--project", "web", "--scope", "project", "--json"], jsonIo)).toBe(0);
    const payload = JSON.parse(jsonIo.out().trim()) as { skills: Array<{ id: string }> };
    expect(payload.skills.map((skill) => skill.id)).toEqual(["project/web/proj"]);
  });

  test("repo tier is discovered from io.cwd and hidden when skillsRepo is off", async () => {
    const home = makeTempDir("agyhub-skill-list-repo-");
    writeConfig(home);
    const repo = makeTempDir("agyhub-skill-repo-");
    mkdirSync(join(repo, ".agents", "skills"), { recursive: true });
    writeSkill(join(repo, ".agents", "skills"), "repo-only", "Use when the repo skill applies.");

    const io = makeIO({ cwd: repo });
    expect(await runCli(["--home", home, "skill", "list"], io)).toBe(0);
    expect(io.out()).toContain(`repo\trepo-only\tUse when the repo skill applies.\n`);

    writeConfig(home, { projects: [{ slug: "web", paths: [repo], skillsRepo: "off" }] });
    const gated = makeIO({ cwd: repo, env: { HOME: makeTempDir("agyhub-skill-oshome-"), AGY_HUB_PROJECT: "web" } });
    expect(await runCli(["--home", home, "skill", "list"], gated)).toBe(0);
    expect(gated.out()).toBe("No skills found.\n");
  });

  test("--project <slug> loads the cwd's repo tier only when cwd is inside that project (mirrors skill show)", async () => {
    const home = makeTempDir("agyhub-skill-list-explicit-");
    const projectPath = makeTempDir("agyhub-skill-project-");
    writeConfig(home, { projects: [{ slug: "web", paths: [projectPath] }, { slug: "other", paths: [join(home, "other")] }] });
    // A repo unrelated to the `web` project's configured paths.
    const strayRepo = makeTempDir("agyhub-skill-repo-");
    writeSkill(join(strayRepo, ".agents", "skills"), "stray", "Use when the stray repo skill applies.");
    // A repo inside the `web` project's paths.
    const webRepo = join(projectPath, "site");
    writeSkill(join(webRepo, ".agents", "skills"), "inside", "Use when the inside repo skill applies.");

    // cwd outside the project: --project web hides the cwd's repo tier …
    const outside = makeIO({ cwd: strayRepo });
    expect(await runCli(["--home", home, "skill", "list", "--project", "web"], outside)).toBe(0);
    expect(outside.out()).toBe("No skills found.\n");
    // … exactly like `skill show --project web` refuses to resolve it.
    const showOutside = makeIO({ cwd: strayRepo });
    expect(await runCli(["--home", home, "skill", "show", "stray", "--project", "web"], showOutside)).toBe(1);
    expect(showOutside.err()).toBe('error: skill "stray" not found\n');
    // `validate --project web` applies the same gate (no stray skill counted).
    const validateOutside = makeIO({ cwd: strayRepo });
    expect(await runCli(["--home", home, "skill", "validate", "--project", "web", "--json"], validateOutside)).toBe(0);
    expect(JSON.parse(validateOutside.out().trim())).toEqual({ ok: true, skills: [], problems: [] });

    // cwd inside the project: its repo tier is listed, and show resolves it.
    const inside = makeIO({ cwd: webRepo });
    expect(await runCli(["--home", home, "skill", "list", "--project", "web"], inside)).toBe(0);
    expect(inside.out()).toContain("repo\tinside\tUse when the inside repo skill applies.\n");
    const showInside = makeIO({ cwd: webRepo });
    expect(await runCli(["--home", home, "skill", "show", "inside", "--project", "web"], showInside)).toBe(0);

    // Without --project the cwd's repo tier is still discovered from io.cwd.
    const plain = makeIO({ cwd: strayRepo });
    expect(await runCli(["--home", home, "skill", "list"], plain)).toBe(0);
    expect(plain.out()).toContain("repo\tstray\tUse when the stray repo skill applies.\n");

    // An env-selected project ($AGY_HUB_PROJECT) does not gate the repo tier
    // by cwd — the same rule resolveSkill applies.
    const envIo = makeIO({ cwd: strayRepo, env: { HOME: makeTempDir("agyhub-skill-oshome-"), AGY_HUB_PROJECT: "web" } });
    expect(await runCli(["--home", home, "skill", "list"], envIo)).toBe(0);
    expect(envIo.out()).toContain("repo\tstray\tUse when the stray repo skill applies.\n");
  });

  test("AGY_HUB_PROJECT selects the project tier without --project", async () => {
    const home = makeTempDir("agyhub-skill-list-env-");
    writeConfig(home, { projects: [{ slug: "web", paths: [join(home, "web")] }] });
    writeSkill(join(home, "projects", "web", "skills"), "env-skill", "Use when the env-selected skill applies.");
    const io = makeIO({ env: { HOME: makeTempDir("agyhub-skill-oshome-"), AGY_HUB_PROJECT: "web" } });
    expect(await runCli(["--home", home, "skill", "list"], io)).toBe(0);
    expect(io.out()).toContain(`project\tenv-skill\tUse when the env-selected skill applies.\n`);
  });

  test("unknown project exits 1", async () => {
    const home = makeTempDir("agyhub-skill-list-ghost-");
    writeConfig(home, { projects: [{ slug: "web", paths: [join(home, "web")] }] });
    const io = makeIO();
    expect(await runCli(["--home", home, "skill", "list", "--project", "ghost"], io)).toBe(1);
    expect(io.err()).toContain(`error: unknown project "ghost" (known: web)`);
  });

  test("empty catalog prints No skills found. and exits 0", async () => {
    const home = makeTempDir("agyhub-skill-list-empty-");
    writeConfig(home);
    const io = makeIO();
    expect(await runCli(["--home", home, "skill", "list"], io)).toBe(0);
    expect(io.out()).toBe("No skills found.\n");
  });
});

// ---------------------------------------------------------------------------
// skill show
// ---------------------------------------------------------------------------

describe("skill show", () => {
  function setup(): { home: string; dir: string } {
    const home = makeTempDir("agyhub-skill-show-");
    writeConfig(home);
    const dir = writeSkill(join(home, "skills"), "deploy-checklist", "Use when finishing a task in gated mode.");
    writeFileSync(join(dir, "notes.md"), "notes\n", { mode: 0o600 });
    mkdirSync(join(dir, "refs"), { mode: 0o700 });
    writeFileSync(join(dir, "refs", "extra.md"), "extra\n", { mode: 0o600 });
    return { home, dir };
  }

  test("prints SKILL.md verbatim, Dir:, Files: and records a `view` event as user", async () => {
    const { home, dir } = setup();
    const io = makeIO();
    expect(await runCli(["--home", home, "skill", "show", "deploy-checklist"], io)).toBe(0);
    const skillMd = readFileSync(join(dir, "SKILL.md"), "utf8");
    expect(io.out().startsWith(skillMd)).toBe(true);
    expect(io.out()).toContain(`\nDir: ${dir}\n`);
    expect(io.out()).toContain("Files:\n");
    expect(io.out()).toContain(`${join(dir, "notes.md")}\n`);
    expect(io.out()).toContain(`${join(dir, "refs", "extra.md")}\n`);

    const { events, corruptLines } = readUsageEvents(home);
    expect(corruptLines).toBe(0);
    expect(events).toHaveLength(1);
    expect(events[0]!.type).toBe("view");
    expect(events[0]!.by).toBe("user");
    expect(events[0]!.id).toBe("profile/deploy-checklist");
  });

  test("AGY_HUB_ROLE=worker records the view event as agent", async () => {
    const { home } = setup();
    const io = makeIO({ env: { HOME: makeTempDir("agyhub-skill-oshome-"), AGY_HUB_ROLE: "worker" } });
    expect(await runCli(["--home", home, "skill", "show", "deploy-checklist"], io)).toBe(0);
    const { events } = readUsageEvents(home);
    expect(events[0]!.by).toBe("agent");
  });

  test("unknown skill exits 1", async () => {
    const { home } = setup();
    const io = makeIO();
    expect(await runCli(["--home", home, "skill", "show", "ghost"], io)).toBe(1);
    expect(io.err()).toBe(`error: skill "ghost" not found\n`);
  });

  test("missing name is a usage error", async () => {
    const { home } = setup();
    const io = makeIO();
    expect(await runCli(["--home", home, "skill", "show"], io)).toBe(1);
    expect(io.err()).toContain("missing skill name");
  });
});

// ---------------------------------------------------------------------------
// skill validate
// ---------------------------------------------------------------------------

describe("skill validate", () => {
  test("valid skills -> OK line, exit 0", async () => {
    const home = makeTempDir("agyhub-skill-validate-ok-");
    writeConfig(home);
    writeSkill(join(home, "skills"), "one", "Use when the one skill applies.");
    writeSkill(join(home, "skills"), "two", "Use when the two skill applies.");
    const io = makeIO();
    expect(await runCli(["--home", home, "skill", "validate"], io)).toBe(0);
    expect(io.out()).toBe("OK: 2 skill(s), no problems\n");
  });

  test("a broken skill -> problem lines on stdout, error on stderr, exit 1", async () => {
    const home = makeTempDir("agyhub-skill-validate-bad-");
    writeConfig(home);
    writeSkill(join(home, "skills"), "good", "Use when the good skill applies.");
    const badDir = join(home, "skills", "bad");
    mkdirSync(badDir, { mode: 0o700 });
    writeFileSync(join(badDir, "SKILL.md"), "no frontmatter\n", { mode: 0o600 });
    const io = makeIO();
    expect(await runCli(["--home", home, "skill", "validate"], io)).toBe(1);
    expect(io.out()).toContain(`missing_frontmatter — ${badDir} — start SKILL.md with a --- line`);
    expect(io.err()).toBe("error: 1 skill problem(s)\n");
  });

  test("--json carries ok, skill ids and problems", async () => {
    const home = makeTempDir("agyhub-skill-validate-json-");
    writeConfig(home);
    writeSkill(join(home, "skills"), "fine", "Use when the fine skill applies.");
    const okIo = makeIO();
    expect(await runCli(["--home", home, "skill", "validate", "--json"], okIo)).toBe(0);
    expect(JSON.parse(okIo.out().trim())).toEqual({ ok: true, skills: ["profile/fine"], problems: [] });

    const badDir = join(home, "skills", "bad");
    mkdirSync(badDir, { mode: 0o700 });
    writeFileSync(join(badDir, "SKILL.md"), "no frontmatter\n", { mode: 0o600 });
    const badIo = makeIO();
    expect(await runCli(["--home", home, "skill", "validate", "--json"], badIo)).toBe(1);
    const payload = JSON.parse(badIo.out().trim()) as { ok: boolean; skills: string[]; problems: Array<{ code: string }> };
    expect(payload.ok).toBe(false);
    expect(payload.skills).toEqual(["profile/fine"]);
    expect(payload.problems.map((problem) => problem.code)).toEqual(["missing_frontmatter"]);
  });

  test("corrupt usage telemetry lines become a synthetic problem", async () => {
    const home = makeTempDir("agyhub-skill-validate-corrupt-");
    writeConfig(home);
    writeSkill(join(home, "skills"), "fine", "Use when the fine skill applies.");
    mkdirSync(join(home, "skills"), { recursive: true, mode: 0o700 });
    appendFileSync(usageEventsPath(home), "not json at all\n", { mode: 0o600 });
    const io = makeIO();
    expect(await runCli(["--home", home, "skill", "validate"], io)).toBe(1);
    expect(io.out()).toContain(`corrupt_usage_lines — ${usageEventsPath(home)} — remove the unreadable lines`);
    expect(io.err()).toBe("error: 1 skill problem(s)\n");
  });
});

// ---------------------------------------------------------------------------
// skill log
// ---------------------------------------------------------------------------

describe("skill log", () => {
  test("empty ledger -> No skill ledger entries yet., exit 0", async () => {
    const home = makeTempDir("agyhub-skill-log-empty-");
    writeConfig(home);
    const io = makeIO();
    expect(await runCli(["--home", home, "skill", "log"], io)).toBe(0);
    expect(io.out()).toBe("No skill ledger entries yet.\n");
  });

  test("entries print oldest first with ISO ts and [task]/[backup] suffixes; --lines windows from the end", async () => {
    const home = makeTempDir("agyhub-skill-log-");
    writeConfig(home);
    appendLedger(home, { actor: "user", action: "create", skillId: "profile/alpha", summary: "created alpha", ts: 1_700_000_000 });
    appendLedger(home, {
      actor: "agent",
      action: "patch",
      skillId: "profile/alpha",
      summary: "added a lesson",
      taskId: "t-1",
      backup: ".backups/l_1.tar.gz",
      ts: 1_700_000_100,
    });
    appendLedger(home, { actor: "curator", action: "archive", skillId: "profile/beta", summary: "stale skill", ts: 1_700_000_200 });

    const io = makeIO();
    expect(await runCli(["--home", home, "skill", "log"], io)).toBe(0);
    expect(io.out().split("\n")).toEqual([
      `${new Date(1_700_000_000 * 1000).toISOString()}  user  create  profile/alpha  created alpha`,
      `${new Date(1_700_000_100 * 1000).toISOString()}  agent  patch  profile/alpha  added a lesson [task t-1] [backup .backups/l_1.tar.gz]`,
      `${new Date(1_700_000_200 * 1000).toISOString()}  curator  archive  profile/beta  stale skill`,
      "",
    ]);

    const windowed = makeIO();
    expect(await runCli(["--home", home, "skill", "log", "--lines", "2"], windowed)).toBe(0);
    expect(windowed.out().split("\n")).toEqual([
      `${new Date(1_700_000_100 * 1000).toISOString()}  agent  patch  profile/alpha  added a lesson [task t-1] [backup .backups/l_1.tar.gz]`,
      `${new Date(1_700_000_200 * 1000).toISOString()}  curator  archive  profile/beta  stale skill`,
      "",
    ]);
  });

  test("corrupt ledger lines are counted in a final note", async () => {
    const home = makeTempDir("agyhub-skill-log-corrupt-");
    writeConfig(home);
    mkdirSync(join(home, "skills"), { recursive: true, mode: 0o700 });
    appendFileSync(join(home, "skills", ".ledger.jsonl"), "garbage\n", { mode: 0o600 });
    appendLedger(home, { actor: "user", action: "create", skillId: "profile/alpha", summary: "created alpha", ts: 1_700_000_000 });
    const io = makeIO();
    expect(await runCli(["--home", home, "skill", "log"], io)).toBe(0);
    expect(io.out()).toContain("created alpha");
    expect(io.out()).toContain("(1 unreadable line(s) skipped)");
  });

  test("invalid --lines exits 1 with the shared error text", async () => {
    const home = makeTempDir("agyhub-skill-log-badlines-");
    writeConfig(home);
    const io = makeIO();
    expect(await runCli(["--home", home, "skill", "log", "--lines", "0"], io)).toBe(1);
    expect(io.err()).toBe(`error: invalid --lines "0" (expected an integer 1-10000)\n`);
  });
});

// ---------------------------------------------------------------------------
// dispatch
// ---------------------------------------------------------------------------

describe("skill dispatch", () => {
  test("unknown subcommand exits 1 with the known list", async () => {
    const home = makeTempDir("agyhub-skill-dispatch-");
    writeConfig(home);
    const io = makeIO();
    expect(await runCli(["--home", home, "skill", "bogus"], io)).toBe(1);
    expect(io.err()).toBe(
      `error: unknown skill subcommand "bogus". Known: list, show, validate, log, create, patch, enable, disable, move, export, import, rollback, proposals\n`,
    );

    const missing = makeIO();
    expect(await runCli(["--home", home, "skill"], missing)).toBe(1);
    expect(missing.err()).toBe(
      `error: unknown skill subcommand "". Known: list, show, validate, log, create, patch, enable, disable, move, export, import, rollback, proposals\n`,
    );
  });

  test("invalid --scope exits 1", async () => {
    const home = makeTempDir("agyhub-skill-scope-bad-");
    writeConfig(home);
    const io = makeIO();
    expect(await runCli(["--home", home, "skill", "list", "--scope", "everything"], io)).toBe(1);
    expect(io.err()).toBe(`error: invalid --scope "everything" (expected profile|project|repo)\n`);
  });

  test("--help contains the skill rows", async () => {
    const io = makeIO();
    expect(await runCli(["--help"], io)).toBe(0);
    expect(io.out()).toContain("skill show <name> [--project <slug>]");
    expect(io.out()).toContain("skill validate [--project <slug>] [--json]");
    expect(io.out()).toContain(`skill create --name <n> --description "<Use when …>" (--file <path> | --stdin)`);
    expect(io.out()).toContain("skill move <name> --to profile | --to project:<slug>");
    expect(io.out()).toContain("skill proposals list [--json] | apply <id> | drop <id>");
    expect(io.out()).toContain("is reserved for the hub session");
    expect(io.out()).not.toContain("(read-only)");
    // Task 25: the Hermes skill bridge rows.
    expect(io.out()).toContain("skill export <name> --to-repo <slug> | --to-dir <path> [--force]");
    expect(io.out()).toContain("skill import --from <path> [--all] [--force] [--dry-run] [--scope profile|project --project <slug>] [--shorten-description]");
    expect(io.out()).toContain("--shorten-description rewrites");
    expect(io.out()).toContain("imported | skipped (exists | invalid: <code> | no SKILL.md)");
  });

  test("a broken config.json surfaces as error: ... exit 1", async () => {
    const home = makeTempDir("agyhub-skill-badconfig-");
    mkdirSync(home, { recursive: true });
    writeFileSync(join(home, "config.json"), "{ not json");
    const io = makeIO();
    expect(await runCli(["--home", home, "skill", "list"], io)).toBe(1);
    expect(io.err()).toContain("error: Invalid JSON in");
    expect(io.err()).toContain("config.json");
  });

  test("unknown proposals subcommand exits 1", async () => {
    const home = makeTempDir("agyhub-skill-proposals-dispatch-");
    writeConfig(home);
    const io = makeIO();
    expect(await runCli(["--home", home, "skill", "proposals", "bogus"], io)).toBe(1);
    expect(io.err()).toBe(`error: unknown proposals subcommand "bogus" (expected list|apply|drop)\n`);

    const missing = makeIO();
    expect(await runCli(["--home", home, "skill", "proposals"], missing)).toBe(1);
    expect(missing.err()).toBe(`error: unknown proposals subcommand "" (expected list|apply|drop)\n`);
  });
});

// ---------------------------------------------------------------------------
// skill create
// ---------------------------------------------------------------------------

describe("skill create", () => {
  test("--file happy path: writes SKILL.md, ledger create entry, exact stdout line", async () => {
    const home = makeTempDir("agyhub-skill-create-");
    writeConfig(home);
    const bodyFile = join(home, "body.md");
    writeFileSync(bodyFile, "Say hello warmly.\n", { mode: 0o600 });

    const io = makeIO();
    expect(
      await runCli(
        ["--home", home, "skill", "create", "--name", "greet", "--description", "Use when a greeting is needed.", "--file", bodyFile],
        io,
      ),
    ).toBe(0);
    expect(io.out()).toMatch(/^created profile\/greet \(ledger l_\d+_[0-9a-f]{6}\)\n$/);
    expect(io.err()).toBe("");
    expect(readFileSync(join(home, "skills", "greet", "SKILL.md"), "utf8")).toBe(
      ["---", "name: greet", "description: Use when a greeting is needed.", "---", "", "Say hello warmly.", ""].join("\n"),
    );

    const { entries } = readLedger(home);
    expect(entries).toHaveLength(1);
    expect(entries[0]).toMatchObject({ actor: "user", action: "create", skillId: "profile/greet" });
  });

  test("--stdin reads the body from io.stdin", async () => {
    const home = makeTempDir("agyhub-skill-create-stdin-");
    writeConfig(home);
    const io = makeIO({ stdin: Readable.from(["Step A.\nStep B.\n"]) });
    expect(
      await runCli(["--home", home, "skill", "create", "--name", "std", "--description", "Use when stdin is the source.", "--stdin"], io),
    ).toBe(0);
    expect(io.out()).toMatch(/^created profile\/std \(ledger l_\d+_[0-9a-f]{6}\)\n$/);
    expect(readFileSync(join(home, "skills", "std", "SKILL.md"), "utf8")).toContain("Step B.");
  });

  test("create on an existing skill falls back to patch append", async () => {
    const home = makeTempDir("agyhub-skill-create-fallback-");
    writeConfig(home);
    writeSkill(join(home, "skills"), "greet");
    const io = makeIO({ stdin: Readable.from(["A late insight.\n"]) });
    expect(
      await runCli(
        ["--home", home, "skill", "create", "--name", "greet", "--description", "Use when a greeting is needed.", "--stdin"],
        io,
      ),
    ).toBe(0);
    expect(io.out()).toMatch(/^patched profile\/greet \(ledger l_\d+_[0-9a-f]{6}\)\n$/);
    const { entries } = readLedger(home);
    expect(entries[entries.length - 1]).toMatchObject({ action: "patch", skillId: "profile/greet" });
    expect(readFileSync(join(home, "skills", "greet", "SKILL.md"), "utf8")).toContain("A late insight.");
  });

  test("a rejected lesson prints error: <reason> and exits 1 (reject ledger entry was written)", async () => {
    const home = makeTempDir("agyhub-skill-create-reject-");
    writeConfig(home);
    const io = makeIO({ stdin: Readable.from(["body\n"]) });
    expect(
      await runCli(["--home", home, "skill", "create", "--name", "std", "--description", "too short", "--stdin"], io),
    ).toBe(1);
    expect(io.err()).toBe("error: description must be 10-200 characters\n");
    const { entries } = readLedger(home);
    expect(entries).toHaveLength(1);
    expect(entries[0]).toMatchObject({ action: "reject", skillId: "profile/std" });
  });

  test("--scope project --project <slug> writes into the project tier", async () => {
    const home = makeTempDir("agyhub-skill-create-project-");
    writeConfig(home, { projects: [{ slug: "web", paths: [join(home, "web")] }] });
    const io = makeIO({ stdin: Readable.from(["Do the web thing.\n"]) });
    expect(
      await runCli(
        ["--home", home, "skill", "create", "--name", "webby", "--description", "Use when working on the web.", "--stdin", "--scope", "project", "--project", "web"],
        io,
      ),
    ).toBe(0);
    expect(io.out()).toMatch(/^created project\/web\/webby \(ledger l_\d+_[0-9a-f]{6}\)\n$/);
    expect(existsSync(join(home, "projects", "web", "skills", "webby", "SKILL.md"))).toBe(true);
  });

  test("unknown project slug is rejected by the pipeline", async () => {
    const home = makeTempDir("agyhub-skill-create-ghost-");
    writeConfig(home);
    const io = makeIO({ stdin: Readable.from(["body\n"]) });
    expect(
      await runCli(
        ["--home", home, "skill", "create", "--name", "std", "--description", "Use when stdin is the source.", "--stdin", "--scope", "project", "--project", "ghost"],
        io,
      ),
    ).toBe(1);
    expect(io.err()).toBe(`error: unknown project "ghost"\n`);
  });

  test("usage errors", async () => {
    const home = makeTempDir("agyhub-skill-create-usage-");
    writeConfig(home);

    const noName = makeIO();
    expect(await runCli(["--home", home, "skill", "create", "--description", "Use when a greeting is needed.", "--stdin"], noName)).toBe(1);
    expect(noName.err()).toBe("error: --name <n> is required\n");

    const noDescription = makeIO({ stdin: Readable.from(["body\n"]) });
    expect(await runCli(["--home", home, "skill", "create", "--name", "std", "--stdin"], noDescription)).toBe(1);
    expect(noDescription.err()).toBe(`error: --description "<Use when …>" is required\n`);

    const both = makeIO({ stdin: Readable.from(["body\n"]) });
    expect(
      await runCli(
        ["--home", home, "skill", "create", "--name", "std", "--description", "Use when a greeting is needed.", "--stdin", "--file", join(home, "body.md")],
        both,
      ),
    ).toBe(1);
    expect(both.err()).toBe("error: pass exactly one of --file <path> | --stdin\n");

    const neither = makeIO();
    expect(
      await runCli(["--home", home, "skill", "create", "--name", "std", "--description", "Use when a greeting is needed."], neither),
    ).toBe(1);
    expect(neither.err()).toBe("error: pass exactly one of --file <path> | --stdin\n");

    const unreadable = makeIO();
    const missingPath = join(home, "missing.md");
    expect(
      await runCli(
        ["--home", home, "skill", "create", "--name", "std", "--description", "Use when a greeting is needed.", "--file", missingPath],
        unreadable,
      ),
    ).toBe(1);
    expect(unreadable.err().startsWith(`error: cannot read ${missingPath}: `)).toBe(true);

    const noProject = makeIO({ stdin: Readable.from(["body\n"]) });
    expect(
      await runCli(
        ["--home", home, "skill", "create", "--name", "std", "--description", "Use when a greeting is needed.", "--stdin", "--scope", "project"],
        noProject,
      ),
    ).toBe(1);
    expect(noProject.err()).toBe("error: --scope project requires --project <slug>\n");
  });
});

// ---------------------------------------------------------------------------
// skill patch
// ---------------------------------------------------------------------------

describe("skill patch", () => {
  test("append via --stdin: patched line, backup, patch ledger entry, usage event", async () => {
    const home = makeTempDir("agyhub-skill-patch-");
    writeConfig(home);
    writeSkill(join(home, "skills"), "notes", "Use when notes are needed.", "Base line.\n");

    const io = makeIO({ stdin: Readable.from(["Appended insight.\n"]) });
    expect(await runCli(["--home", home, "skill", "patch", "notes", "--stdin"], io)).toBe(0);
    expect(io.out()).toMatch(/^patched profile\/notes \(ledger l_\d+_[0-9a-f]{6}\)\n$/);
    const skillMd = readFileSync(join(home, "skills", "notes", "SKILL.md"), "utf8");
    expect(skillMd).toContain("Appended insight.");
    expect(skillMd).toContain("description: Use when notes are needed.");
    const { entries } = readLedger(home);
    const patchEntry = entries[entries.length - 1]!;
    expect(patchEntry).toMatchObject({ action: "patch", skillId: "profile/notes", actor: "user" });
    expect(patchEntry.backup).toBeDefined();
    expect(patchEntry.beforeHash).not.toBe(patchEntry.afterHash);
    expect(existsSync(join(home, "skills", patchEntry.backup!))).toBe(true);
    const { events } = readUsageEvents(home);
    expect(events.some((event) => event.type === "patch" && event.id === "profile/notes" && event.by === "user")).toBe(true);
  });

  test("--mode replace-section --heading replaces the section", async () => {
    const home = makeTempDir("agyhub-skill-patch-replace-");
    writeConfig(home);
    writeSkill(join(home, "skills"), "guide", "Use when guiding.", "## Setup\nDo setup.\n\n## Run\nRun it.\n");

    const io = makeIO({ stdin: Readable.from(["Run it now, carefully.\n"]) });
    expect(
      await runCli(["--home", home, "skill", "patch", "guide", "--stdin", "--mode", "replace-section", "--heading", "Run"], io),
    ).toBe(0);
    expect(io.out()).toMatch(/^patched profile\/guide \(ledger l_\d+_[0-9a-f]{6}\)\n$/);
    const skillMd = readFileSync(join(home, "skills", "guide", "SKILL.md"), "utf8");
    expect(skillMd).toContain("Run it now, carefully.");
    expect(skillMd).toContain("## Setup");
    expect(skillMd).not.toContain("Run it.\n");
  });

  test("patch on a missing skill rejects without creating it", async () => {
    const home = makeTempDir("agyhub-skill-patch-missing-");
    writeConfig(home);
    const io = makeIO({ stdin: Readable.from(["text\n"]) });
    expect(await runCli(["--home", home, "skill", "patch", "ghost", "--stdin"], io)).toBe(1);
    expect(io.err()).toBe(`error: skill "profile/ghost" not found\n`);
    expect(existsSync(join(home, "skills", "ghost"))).toBe(false);
  });

  test("replace-section without --heading surfaces the pipeline reason", async () => {
    const home = makeTempDir("agyhub-skill-patch-noheading-");
    writeConfig(home);
    writeSkill(join(home, "skills"), "notes");
    const io = makeIO({ stdin: Readable.from(["text\n"]) });
    expect(await runCli(["--home", home, "skill", "patch", "notes", "--stdin", "--mode", "replace-section"], io)).toBe(1);
    expect(io.err()).toBe("error: heading is required for replace_section\n");
  });

  test("usage errors: missing name, invalid --mode", async () => {
    const home = makeTempDir("agyhub-skill-patch-usage-");
    writeConfig(home);

    const noName = makeIO({ stdin: Readable.from(["text\n"]) });
    expect(await runCli(["--home", home, "skill", "patch", "--stdin"], noName)).toBe(1);
    expect(noName.err()).toBe("error: missing skill name (usage: skill patch <name>)\n");

    const badMode = makeIO({ stdin: Readable.from(["text\n"]) });
    expect(await runCli(["--home", home, "skill", "patch", "notes", "--stdin", "--mode", "merge"], badMode)).toBe(1);
    expect(badMode.err()).toBe(`error: invalid --mode "merge" (expected append|replace-section)\n`);
  });
});

// ---------------------------------------------------------------------------
// skill enable / disable
// ---------------------------------------------------------------------------

describe("skill enable|disable", () => {
  test("disable writes skills.disabled and records the usage event; enable clears it", async () => {
    const home = makeTempDir("agyhub-skill-disable-");
    writeConfig(home);
    writeSkill(join(home, "skills"), "guard");

    const io = makeIO();
    expect(await runCli(["--home", home, "skill", "disable", "guard"], io)).toBe(0);
    expect(io.out()).toBe("disabled profile/guard\n");
    const raw = JSON.parse(readFileSync(join(home, "config.json"), "utf8")) as { skills: { disabled: string[] }; profile: string };
    expect(raw.skills.disabled).toEqual(["profile/guard"]);
    expect(raw.profile).toBe("default"); // unknown keys survive the raw rewrite
    const { events } = readUsageEvents(home);
    expect(events.some((event) => event.type === "disable" && event.id === "profile/guard" && event.by === "user")).toBe(true);

    const enableIo = makeIO();
    expect(await runCli(["--home", home, "skill", "enable", "guard"], enableIo)).toBe(0);
    expect(enableIo.out()).toBe("enabled profile/guard\n");
    const rawAfter = JSON.parse(readFileSync(join(home, "config.json"), "utf8")) as { skills: { disabled: string[] } };
    expect(rawAfter.skills.disabled).toEqual([]);
  });

  test("--project <slug> resolves the project tier", async () => {
    const home = makeTempDir("agyhub-skill-disable-project-");
    writeConfig(home, { projects: [{ slug: "web", paths: [join(home, "web")] }] });
    writeSkill(join(home, "projects", "web", "skills"), "proj");
    const io = makeIO();
    expect(await runCli(["--home", home, "skill", "disable", "proj", "--project", "web"], io)).toBe(0);
    expect(io.out()).toBe("disabled project/web/proj\n");
    const raw = JSON.parse(readFileSync(join(home, "config.json"), "utf8")) as { skills: { disabled: string[] } };
    expect(raw.skills.disabled).toEqual(["project/web/proj"]);
  });

  test("unknown skill exits 1", async () => {
    const home = makeTempDir("agyhub-skill-disable-ghost-");
    writeConfig(home);
    const io = makeIO();
    expect(await runCli(["--home", home, "skill", "disable", "ghost"], io)).toBe(1);
    expect(io.err()).toBe(`error: skill "ghost" not found\n`);
  });

  test("repo skills cannot be disabled", async () => {
    const home = makeTempDir("agyhub-skill-disable-repo-");
    writeConfig(home);
    const repo = makeTempDir("agyhub-skill-repo-disable-");
    writeSkill(join(repo, ".agents", "skills"), "repo-only");
    const io = makeIO({ cwd: repo });
    expect(await runCli(["--home", home, "skill", "disable", "repo-only"], io)).toBe(1);
    expect(io.err()).toBe("error: repo skills cannot be disabled (edit the repo or move the skill first)\n");
  });

  test("missing name is a usage error", async () => {
    const home = makeTempDir("agyhub-skill-disable-noname-");
    writeConfig(home);
    const io = makeIO();
    expect(await runCli(["--home", home, "skill", "disable"], io)).toBe(1);
    expect(io.err()).toBe("error: missing skill name (usage: skill disable <name>)\n");
  });
});

// ---------------------------------------------------------------------------
// skill move
// ---------------------------------------------------------------------------

describe("skill move", () => {
  function setup(): string {
    const home = makeTempDir("agyhub-skill-move-");
    writeConfig(home, { projects: [{ slug: "web", paths: [join(home, "web")] }] });
    writeSkill(join(home, "skills"), "mover", "Use when moving things around.");
    return home;
  }

  test("profile -> project: source dir gone, bytes identical, move ledger entry", async () => {
    const home = setup();
    const before = readFileSync(join(home, "skills", "mover", "SKILL.md"), "utf8");
    const io = makeIO();
    expect(await runCli(["--home", home, "skill", "move", "mover", "--to", "project:web"], io)).toBe(0);
    expect(io.out()).toMatch(/^moved profile\/mover -> project\/web\/mover \(ledger l_\d+_[0-9a-f]{6}\)\n$/);
    expect(existsSync(join(home, "skills", "mover"))).toBe(false);
    expect(readFileSync(join(home, "projects", "web", "skills", "mover", "SKILL.md"), "utf8")).toBe(before);
    const { entries } = readLedger(home);
    expect(entries[entries.length - 1]).toMatchObject({ action: "move", skillId: "project/web/mover" });
  });

  test("project -> profile moves back", async () => {
    const home = setup();
    expect(await runCli(["--home", home, "skill", "move", "mover", "--to", "project:web"], makeIO())).toBe(0);
    const io = makeIO();
    expect(await runCli(["--home", home, "skill", "move", "mover", "--to", "profile"], io)).toBe(0);
    expect(io.out()).toMatch(/^moved project\/web\/mover -> profile\/mover \(ledger l_\d+_[0-9a-f]{6}\)\n$/);
    expect(existsSync(join(home, "projects", "web", "skills", "mover"))).toBe(false);
    expect(existsSync(join(home, "skills", "mover", "SKILL.md"))).toBe(true);
  });

  test("--to errors", async () => {
    const home = setup();
    const missing = makeIO();
    expect(await runCli(["--home", home, "skill", "move", "mover"], missing)).toBe(1);
    expect(missing.err()).toBe("error: --to profile | --to project:<slug> is required\n");

    const invalid = makeIO();
    expect(await runCli(["--home", home, "skill", "move", "mover", "--to", "nowhere"], invalid)).toBe(1);
    expect(invalid.err()).toBe(`error: invalid --to "nowhere" (expected profile | project:<slug>)\n`);
  });

  test("unknown project slug surfaces moveSkill's error", async () => {
    const home = setup();
    const io = makeIO();
    expect(await runCli(["--home", home, "skill", "move", "mover", "--to", "project:ghost"], io)).toBe(1);
    expect(io.err()).toContain("ghost");
    expect(io.err().startsWith("error: ")).toBe(true);
  });

  test("unknown skill exits 1", async () => {
    const home = setup();
    const io = makeIO();
    expect(await runCli(["--home", home, "skill", "move", "ghost", "--to", "profile"], io)).toBe(1);
    expect(io.err()).toBe(`error: skill "ghost" not found\n`);
  });
});

// ---------------------------------------------------------------------------
// skill export
// ---------------------------------------------------------------------------

describe("skill export", () => {
  test("copies the skill into <paths[0]>/.agents/skills/<name> and never overwrites", async () => {
    const home = makeTempDir("agyhub-skill-export-");
    const projPath = join(home, "web");
    mkdirSync(projPath, { recursive: true });
    writeConfig(home, { projects: [{ slug: "web", paths: [projPath] }] });
    writeSkill(join(home, "skills"), "shared", "Use when sharing is caring.");

    const io = makeIO();
    expect(await runCli(["--home", home, "skill", "export", "shared", "--to-repo", "web"], io)).toBe(0);
    expect(io.out()).toMatch(/^exported profile\/shared -> .+ \(ledger l_\d+_[0-9a-f]{6}\)\n$/);
    const dir = io.out().slice("exported profile/shared -> ".length).split(" (ledger")[0]!;
    expect(dir).toBe(join(projPath, ".agents", "skills", "shared"));
    expect(readFileSync(join(dir, "SKILL.md"), "utf8")).toContain("description: Use when sharing is caring.");
    expect(existsSync(join(projPath, ".git"))).toBe(false);
  });

  test("--to-repo or --to-dir is required (exactly one)", async () => {
    const home = makeTempDir("agyhub-skill-export-usage-");
    writeConfig(home);
    writeSkill(join(home, "skills"), "shared");
    const io = makeIO();
    expect(await runCli(["--home", home, "skill", "export", "shared"], io)).toBe(1);
    expect(io.err()).toBe("error: pass exactly one of --to-repo <slug> | --to-dir <path>\n");
    const both = makeIO();
    expect(await runCli(["--home", home, "skill", "export", "shared", "--to-repo", "web", "--to-dir", home], both)).toBe(1);
    expect(both.err()).toBe("error: pass exactly one of --to-repo <slug> | --to-dir <path>\n");
    expect(readLedger(home).entries).toHaveLength(0);
  });

  test("--to-dir copies into <dir>/<name>/, a dir already named <name> is used as is, never overwrites", async () => {
    const home = makeTempDir("agyhub-skill-export-dir-");
    writeConfig(home);
    const dir = writeSkill(join(home, "skills"), "shared", "Use when sharing is caring.", "Step one.\n");
    mkdirSync(join(dir, "references"));
    writeFileSync(join(dir, "references", "notes.md"), "Notes.\n");
    const target = makeTempDir("agyhub-skill-export-target-");

    const io = makeIO();
    expect(await runCli(["--home", home, "skill", "export", "shared", "--to-dir", join(target, "productivity")], io)).toBe(0);
    const dest = join(target, "productivity", "shared");
    expect(io.out()).toBe(`exported profile/shared -> ${dest} (ledger ${readLedger(home).entries[0]!.id})\n`);
    expect(readFileSync(join(dest, "SKILL.md"), "utf8")).toContain("description: Use when sharing is caring.");
    expect(readFileSync(join(dest, "references", "notes.md"), "utf8")).toBe("Notes.\n");
    expect(readLedger(home).entries.map((entry) => [entry.action, entry.skillId, entry.backup])).toEqual([["export", "profile/shared", undefined]]);

    // `…/<name>` as the target directory is the destination itself, not `<name>/<name>`.
    const io2 = makeIO();
    expect(await runCli(["--home", home, "skill", "export", "shared", "--to-dir", join(target, "productivity", "shared")], io2)).toBe(1);
    expect(io2.err()).toBe(`error: already exists: ${dest}\n`);
    expect(existsSync(join(dest, "shared"))).toBe(false);

    const io3 = makeIO();
    expect(await runCli(["--home", home, "skill", "export", "shared", "--to-dir", join(target, "flat")], io3)).toBe(0);
    expect(io3.out()).toContain(`exported profile/shared -> ${join(target, "flat", "shared")} (ledger `);
  });

  test("--force snapshots the previous copy into .backups/ before replacing it", async () => {
    const home = makeTempDir("agyhub-skill-export-force-");
    writeConfig(home);
    writeSkill(join(home, "skills"), "shared", "Use when sharing is caring.", "New body.\n");
    const target = makeTempDir("agyhub-skill-export-force-target-");
    const dest = join(target, "shared");
    mkdirSync(dest);
    writeFileSync(join(dest, "SKILL.md"), "---\nname: shared\ndescription: Use when the old copy is around.\n---\n\nOld body.\n");
    mkdirSync(join(dest, "references"));
    writeFileSync(join(dest, "references", "stale.md"), "stale\n");

    const io = makeIO();
    expect(await runCli(["--home", home, "skill", "export", "shared", "--to-dir", target, "--force"], io)).toBe(0);
    expect(io.out()).toMatch(
      /^exported profile\/shared -> .+\/shared \(ledger l_\d+_[0-9a-f]{6}; backup \.backups\/l_\d+_[0-9a-f]{6}-profile--shared\.tar\.gz\)\n$/,
    );
    // The destination holds exactly the hub's tree: the stale file is gone.
    expect(readFileSync(join(dest, "SKILL.md"), "utf8")).toContain("New body.");
    expect(existsSync(join(dest, "references"))).toBe(false);
    expect(readdirSync(target).sort()).toEqual(["shared"]);
    const entry = readLedger(home).entries[0]!;
    expect(entry.action).toBe("export");
    expect(entry.backup).toBe(`.backups/${entry.id}-profile--shared.tar.gz`);
    expect(entry.beforeHash).not.toBe(entry.afterHash);
    expect(existsSync(join(home, "skills", ".backups", `${entry.id}-profile--shared.tar.gz`))).toBe(true);
    const listed = Bun.spawnSync(["tar", "-tzf", join(home, "skills", ".backups", `${entry.id}-profile--shared.tar.gz`)]);
    expect(listed.exitCode).toBe(0);
    expect(listed.stdout.toString()).toContain("./references/stale.md");

    // `--to-repo` takes --force the same way.
    const repo = join(home, "web");
    mkdirSync(repo, { recursive: true });
    writeConfig(home, { projects: [{ slug: "web", paths: [repo] }] });
    const first = makeIO();
    expect(await runCli(["--home", home, "skill", "export", "shared", "--to-repo", "web"], first)).toBe(0);
    const again = makeIO();
    expect(await runCli(["--home", home, "skill", "export", "shared", "--to-repo", "web"], again)).toBe(1);
    expect(again.err()).toBe(`error: already exists: ${join(repo, ".agents", "skills", "shared")}\n`);
    const forced = makeIO();
    expect(await runCli(["--home", home, "skill", "export", "shared", "--to-repo", "web", "--force"], forced)).toBe(0);
    expect(forced.out()).toContain("; backup .backups/");

    // A same-named folder that is not a skill copy is never replaced, even with --force.
    const lookalike = makeTempDir("agyhub-skill-export-lookalike-");
    const folder = join(lookalike, "shared");
    mkdirSync(folder);
    writeFileSync(join(folder, "keep.txt"), "keep\n");
    const refused = makeIO();
    expect(await runCli(["--home", home, "skill", "export", "shared", "--to-dir", folder, "--force"], refused)).toBe(1);
    expect(refused.err()).toBe(`error: refusing to replace ${folder}: not a skill copy\n`);
    expect(readFileSync(join(folder, "keep.txt"), "utf8")).toBe("keep\n");
  });
});

// ---------------------------------------------------------------------------
// Task 25: skill import (Hermes skill bridge, chat-ops spec §9)
// ---------------------------------------------------------------------------

/** A Hermes-style skills tree: `skills/<category>/<name>/` plus flat dirs, one broken and one empty. */
function makeHermesRoot(): string {
  const root = makeTempDir("agyhub-hermes-skills-");
  const skill = (rel: string, lines: string[]): string => {
    const dir = join(root, ...rel.split("/"));
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, "SKILL.md"), lines.join("\n"));
    return dir;
  };
  skill("productivity/pdf", [
    "---",
    "name: pdf-tools",
    "description: Use when a PDF has to be split, merged or converted to text.",
    "version: 2",
    "tags:",
    "  - pdf",
    "---",
    "",
    "Run `pdftk` first; fall back to `qpdf`.",
    "",
  ]);
  skill("productivity/broken", ["no frontmatter here", ""]);
  skill("flat-skill", ["---", "name: flat-skill", "description: Use when a flat layout skill is needed for tests.", "---", "", "Flat body.", ""]);
  mkdirSync(join(root, "productivity", "empty"));
  writeFileSync(join(root, "notes.md"), "not a skill\n");
  skill(".hidden/secret", ["---", "name: secret", "description: Use when a dot-directory skill must stay invisible.", "---", "", "Hidden.", ""]);
  return root;
}

describe("skill import", () => {
  test("--dry-run lists every skill with the skip reasons and writes nothing", async () => {
    const home = makeTempDir("agyhub-skill-import-dry-");
    writeConfig(home);
    const root = makeHermesRoot();
    const io = makeIO();
    expect(await runCli(["--home", home, "skill", "import", "--from", root, "--dry-run"], io)).toBe(0);
    expect(io.out().split("\n")).toEqual([
      "Dry run — nothing was written.",
      "would import flat-skill (from flat-skill; 1 files)",
      'skipped broken (invalid: missing_frontmatter — "broken" has no complete --- frontmatter fence)',
      "skipped productivity/empty (no SKILL.md)",
      "would import pdf-tools (from productivity/pdf; 1 files)",
      "2 imported, 2 skipped",
      "",
    ]);
    expect(existsSync(join(home, "skills"))).toBe(false);
    expect(readLedger(home).entries).toHaveLength(0);
  });

  // Task 27: --shorten-description — an over-long Hermes description is cut to its leading sentences.
  test("--shorten-description cuts an over-long description before validation; without the flag the skill is skipped as before", async () => {
    const home = makeTempDir("agyhub-skill-import-shorten-");
    writeConfig(home);
    const FIRST = "Use when a release has to be rolled back to the previous tag.";
    const SECOND = `Triggers: ${'"rollback", '.repeat(14)}"revert".`;
    expect(FIRST.length + 1 + SECOND.length).toBeGreaterThan(200);
    const root = makeTempDir("agyhub-hermes-long-");
    const dir = join(root, "devops", "long-one");
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, "SKILL.md"), ["---", "name: long-one", `description: ${FIRST} ${SECOND}`, "version: 3", "---", "", "Body.", ""].join("\n"));
    // A dry run shows the shortened text and writes nothing.
    const dry = makeIO();
    expect(await runCli(["--home", home, "skill", "import", "--from", root, "--dry-run", "--shorten-description"], dry)).toBe(0);
    expect(dry.out().split("\n")).toEqual([
      "Dry run — nothing was written.",
      `would import long-one (from devops/long-one; 1 files; description shortened to ${FIRST.length} chars: "${FIRST}")`,
      "1 imported, 0 skipped",
      "",
    ]);
    expect(existsSync(join(home, "skills"))).toBe(false);
    expect(readLedger(home).entries).toEqual([]);
    // Without the flag the same skill keeps its skip line.
    const plain = makeIO();
    expect(await runCli(["--home", home, "skill", "import", "--from", root, "--dry-run"], plain)).toBe(0);
    expect(plain.out()).toContain('skipped long-one (invalid: bad_description — "long-one" needs a description of 10-200 characters)');
    // The real import writes the shortened description; the ledger entry carries the same detail.
    const real = makeIO();
    expect(await runCli(["--home", home, "skill", "import", "--from", root, "--shorten-description"], real)).toBe(0);
    const lines = real.out().split("\n");
    expect(lines).toHaveLength(3);
    expect(lines[0]).toMatch(new RegExp(`^imported long-one \\(from devops/long-one; 1 files; description shortened to ${FIRST.length} chars; ledger l_\\d+_[0-9a-f]{6}\\)$`));
    expect(lines[1]).toBe("1 imported, 0 skipped");
    expect(readFileSync(join(home, "skills", "long-one", "SKILL.md"), "utf8")).toBe(
      ["---", "name: long-one", `description: '${FIRST}'`, "version: 3", "---", "", "Body.", ""].join("\n"),
    );
    expect(readLedger(home).entries.map((entry) => [entry.action, entry.summary])).toEqual([
      ["import", `imported profile/long-one from devops/long-one (description shortened to ${FIRST.length} chars)`],
    ]);
    const list = makeIO();
    expect(await runCli(["--home", home, "skill", "list"], list)).toBe(0);
    expect(list.out()).toContain(`profile\tlong-one\t${FIRST}`);
  });

  test("the real import copies through the pipeline, ledgers each copy and lists the skills", async () => {
    const home = makeTempDir("agyhub-skill-import-real-");
    writeConfig(home);
    const root = makeHermesRoot();
    const io = makeIO();
    expect(await runCli(["--home", home, "skill", "import", "--from", root], io)).toBe(0);
    const lines = io.out().split("\n");
    expect(lines).toHaveLength(6);
    expect(lines[0]).toMatch(/^imported flat-skill \(from flat-skill; 1 files; ledger l_\d+_[0-9a-f]{6}\)$/);
    expect(lines[1]).toBe('skipped broken (invalid: missing_frontmatter — "broken" has no complete --- frontmatter fence)');
    expect(lines[2]).toBe("skipped productivity/empty (no SKILL.md)");
    expect(lines[3]).toMatch(/^imported pdf-tools \(from productivity\/pdf; 1 files; ledger l_\d+_[0-9a-f]{6}\)$/);
    expect(lines[4]).toBe("2 imported, 2 skipped");
    // Frontmatter copied as is (extra keys kept); the target dir carries the frontmatter name.
    const skillMd = readFileSync(join(home, "skills", "pdf-tools", "SKILL.md"), "utf8");
    expect(skillMd).toContain("version: 2");
    expect(skillMd).toContain("tags:");
    expect(existsSync(join(home, "skills", "pdf"))).toBe(false);
    expect(existsSync(join(home, "skills", "secret"))).toBe(false);
    expect(readLedger(home).entries.map((entry) => `${entry.action} ${entry.actor} ${entry.skillId}`).sort()).toEqual([
      "import user profile/flat-skill",
      "import user profile/pdf-tools",
      "reject user profile/broken",
    ]);
    const list = makeIO();
    expect(await runCli(["--home", home, "skill", "list"], list)).toBe(0);
    expect(list.out()).toContain("profile\tflat-skill\tUse when a flat layout skill is needed for tests.");
    expect(list.out()).toContain("profile\tpdf-tools\tUse when a PDF has to be split, merged or converted to text.");
  });

  test("an existing name is skipped; --force backs the old copy up first and rollback restores it", async () => {
    const home = makeTempDir("agyhub-skill-import-force-");
    writeConfig(home);
    writeSkill(join(home, "skills"), "flat-skill", "Use when the hub already knew this skill.");
    const root = makeHermesRoot();
    const io = makeIO();
    expect(await runCli(["--home", home, "skill", "import", "--from", root], io)).toBe(0);
    expect(io.out()).toContain("skipped flat-skill (exists)");
    expect(readFileSync(join(home, "skills", "flat-skill", "SKILL.md"), "utf8")).toContain("the hub already knew");

    const forced = makeIO();
    expect(await runCli(["--home", home, "skill", "import", "--from", root, "--force"], forced)).toBe(0);
    expect(forced.out()).toMatch(
      /imported flat-skill \(from flat-skill; 1 files; replaced existing; backup \.backups\/l_\d+_[0-9a-f]{6}-profile--flat-skill\.tar\.gz; ledger l_\d+_[0-9a-f]{6}\)/,
    );
    expect(readFileSync(join(home, "skills", "flat-skill", "SKILL.md"), "utf8")).toContain("Flat body.");
    const entry = readLedger(home).entries.find((candidate) => candidate.summary.startsWith("imported profile/flat-skill"))!;
    expect(entry.backup).toMatch(/^\.backups\/l_\d+_[0-9a-f]{6}-profile--flat-skill\.tar\.gz$/);
    expect(existsSync(join(home, "skills", entry.backup!))).toBe(true);
    // No leftovers from the temp-dir swap.
    expect(readdirSync(join(home, "skills")).filter((name) => name.startsWith(".import-") || name.includes(".old-"))).toEqual([]);

    const rolled = makeIO();
    expect(await runCli(["--home", home, "skill", "rollback", "flat-skill"], rolled)).toBe(0);
    expect(readFileSync(join(home, "skills", "flat-skill", "SKILL.md"), "utf8")).toContain("the hub already knew");
  });

  test("exit 1 when nothing was imported; a dry run never exits 1", async () => {
    const home = makeTempDir("agyhub-skill-import-none-");
    writeConfig(home);
    const root = makeHermesRoot();
    writeSkill(join(home, "skills"), "flat-skill");
    writeSkill(join(home, "skills"), "pdf-tools");
    const dry = makeIO();
    expect(await runCli(["--home", home, "skill", "import", "--from", root, "--dry-run"], dry)).toBe(0);
    expect(dry.out().split("\n")).toEqual([
      "Dry run — nothing was written.",
      "skipped flat-skill (exists)",
      'skipped broken (invalid: missing_frontmatter — "broken" has no complete --- frontmatter fence)',
      "skipped productivity/empty (no SKILL.md)",
      "skipped pdf-tools (exists)",
      "0 imported, 4 skipped",
      "",
    ]);
    expect(dry.err()).toBe("");
    const real = makeIO();
    expect(await runCli(["--home", home, "skill", "import", "--from", root], real)).toBe(1);
    expect(real.out().split("\n")).toEqual([
      "skipped flat-skill (exists)",
      'skipped broken (invalid: missing_frontmatter — "broken" has no complete --- frontmatter fence)',
      "skipped productivity/empty (no SKILL.md)",
      "skipped pdf-tools (exists)",
      "0 imported, 4 skipped",
      "",
    ]);
    expect(real.err()).toBe("error: nothing was imported\n");
  });

  test("the default --from (~/.hermes/skills) needs --all; --scope project selects the project tier; a single skill dir needs no --all", async () => {
    const home = makeTempDir("agyhub-skill-import-default-");
    writeConfig(home, { projects: [{ slug: "web", paths: [join(home, "web")] }] });
    const osHome = makeTempDir("agyhub-skill-import-oshome-");
    const guard = makeIO({ env: { HOME: osHome } });
    expect(await runCli(["--home", home, "skill", "import", "--dry-run"], guard)).toBe(1);
    expect(guard.err()).toBe(`error: --from defaults to ${join(osHome, ".hermes", "skills")}; pass --all to import every skill found there\n`);
    expect(guard.out()).toBe("");
    expect(existsSync(join(osHome, ".hermes"))).toBe(false);

    // One skill directory as --from needs no --all; its source label is the directory's basename.
    const skillDir = join(osHome, ".hermes", "skills", "productivity", "pdf");
    mkdirSync(skillDir, { recursive: true });
    writeFileSync(
      join(skillDir, "SKILL.md"),
      "---\nname: pdf-tools\ndescription: Use when a PDF has to be split, merged or converted to text.\n---\n\nRun `pdftk` first.\n",
    );
    const single = makeIO({ env: { HOME: osHome } });
    expect(await runCli(["--home", home, "skill", "import", "--from", skillDir, "--scope", "project", "--project", "web", "--dry-run"], single)).toBe(0);
    expect(single.out()).toMatch(/^Dry run — nothing was written\.\nwould import pdf-tools \(from pdf; 1 files\)\n1 imported, 0 skipped\n$/);

    // $HOME/.hermes/skills/<category>/<name>/SKILL.md with --all into a project tier.
    const all = makeIO({ env: { HOME: osHome } });
    expect(await runCli(["--home", home, "skill", "import", "--all", "--scope", "project", "--project", "web"], all)).toBe(0);
    expect(all.out()).toMatch(/^imported pdf-tools \(from productivity\/pdf; 1 files; ledger l_\d+_[0-9a-f]{6}\)\n1 imported, 0 skipped\n$/);
    expect(readFileSync(join(home, "projects", "web", "skills", "pdf-tools", "SKILL.md"), "utf8")).toContain("Run `pdftk` first.");
    expect(readLedger(home).entries[0]!.skillId).toBe("project/web/pdf-tools");

    const unknown = makeIO({ env: { HOME: osHome } });
    expect(await runCli(["--home", home, "skill", "import", "--from", skillDir, "--scope", "project", "--project", "nope"], unknown)).toBe(1);
    expect(unknown.err()).toBe('error: unknown project "nope"\n');
    expect(readLedger(home).entries).toHaveLength(1);

    const missing = makeIO({ env: { HOME: osHome } });
    expect(await runCli(["--home", home, "skill", "import", "--from", join(osHome, "nowhere")], missing)).toBe(1);
    expect(missing.err()).toBe(`error: not a directory: ${join(osHome, "nowhere")}\n`);
  });
});

// ---------------------------------------------------------------------------
// skill rollback
// ---------------------------------------------------------------------------

describe("skill rollback", () => {
  test("restores the previous bytes after two patches, newest backup by default", async () => {
    const home = makeTempDir("agyhub-skill-rollback-");
    writeConfig(home);
    writeSkill(join(home, "skills"), "rb", "Use when rolling back.", "Original body.\n");

    const first = makeIO({ stdin: Readable.from(["First change.\n"]) });
    expect(await runCli(["--home", home, "skill", "patch", "rb", "--stdin"], first)).toBe(0);
    const firstLedgerId = first.out().match(/\(ledger (l_\d+_[0-9a-f]{6})\)/)?.[1] ?? "";
    const afterFirst = readFileSync(join(home, "skills", "rb", "SKILL.md"), "utf8");

    const second = makeIO({ stdin: Readable.from(["Second change.\n"]) });
    expect(await runCli(["--home", home, "skill", "patch", "rb", "--stdin"], second)).toBe(0);
    const secondLedgerId = second.out().match(/\(ledger (l_\d+_[0-9a-f]{6})\)/)?.[1] ?? "";
    expect(readFileSync(join(home, "skills", "rb", "SKILL.md"), "utf8")).toContain("Second change.");

    const io = makeIO();
    expect(await runCli(["--home", home, "skill", "rollback", "rb"], io)).toBe(0);
    expect(io.out()).toMatch(new RegExp(`^rolled back profile/rb to \\.backups/${secondLedgerId}-profile--rb\\.tar\\.gz \\(ledger l_\\d+_[0-9a-f]{6}\\)\\n$`));
    expect(readFileSync(join(home, "skills", "rb", "SKILL.md"), "utf8")).toBe(afterFirst);
    expect(readFileSync(join(home, "skills", "rb", "SKILL.md"), "utf8")).not.toContain("Second change.");
    expect(firstLedgerId).not.toBe("");
  });

  test("--entry <ledger-id> restores exactly that snapshot", async () => {
    const home = makeTempDir("agyhub-skill-rollback-entry-");
    writeConfig(home);
    writeSkill(join(home, "skills"), "rb", "Use when rolling back.", "Original body.\n");
    const original = readFileSync(join(home, "skills", "rb", "SKILL.md"), "utf8");

    const first = makeIO({ stdin: Readable.from(["First change.\n"]) });
    expect(await runCli(["--home", home, "skill", "patch", "rb", "--stdin"], first)).toBe(0);
    const firstLedgerId = first.out().match(/\(ledger (l_\d+_[0-9a-f]{6})\)/)?.[1] ?? "";

    const second = makeIO({ stdin: Readable.from(["Second change.\n"]) });
    expect(await runCli(["--home", home, "skill", "patch", "rb", "--stdin"], second)).toBe(0);

    const io = makeIO();
    expect(await runCli(["--home", home, "skill", "rollback", "rb", "--entry", firstLedgerId], io)).toBe(0);
    expect(io.out()).toMatch(new RegExp(`^rolled back profile/rb to \\.backups/${firstLedgerId}-profile--rb\\.tar\\.gz \\(ledger l_\\d+_[0-9a-f]{6}\\)\\n$`));
    expect(readFileSync(join(home, "skills", "rb", "SKILL.md"), "utf8")).toBe(original);
  });

  test("no backup and unknown --entry surface the pipeline errors", async () => {
    const home = makeTempDir("agyhub-skill-rollback-none-");
    writeConfig(home);
    writeSkill(join(home, "skills"), "fresh");
    const none = makeIO();
    expect(await runCli(["--home", home, "skill", "rollback", "fresh"], none)).toBe(1);
    expect(none.err()).toBe('error: no backup to roll back to for "profile/fresh"\n');

    const seeded = makeTempDir("agyhub-skill-rollback-unknown-entry-");
    writeConfig(seeded);
    writeSkill(join(seeded, "skills"), "rb");
    const patchIo = makeIO({ stdin: Readable.from(["change\n"]) });
    expect(await runCli(["--home", seeded, "skill", "patch", "rb", "--stdin"], patchIo)).toBe(0);
    const unknown = makeIO();
    expect(await runCli(["--home", seeded, "skill", "rollback", "rb", "--entry", "l_missing"], unknown)).toBe(1);
    expect(unknown.err()).toBe("error: unknown ledger entry l_missing\n");
  });
});

// ---------------------------------------------------------------------------
// skill proposals
// ---------------------------------------------------------------------------

describe("skill proposals", () => {
  test("list is empty without proposals and works under any role", async () => {
    const home = makeTempDir("agyhub-skill-proposals-empty-");
    writeConfig(home);
    const io = makeIO();
    expect(await runCli(["--home", home, "skill", "proposals", "list"], io)).toBe(0);
    expect(io.out()).toBe("No skill proposals.\n");

    const roleIo = makeIO({ env: { HOME: makeTempDir("agyhub-skill-oshome-"), AGY_HUB_ROLE: "curator" } });
    expect(await runCli(["--home", home, "skill", "proposals", "list"], roleIo)).toBe(0);
    expect(roleIo.out()).toBe("No skill proposals.\n");
  });

  test("list prints one tab-separated line per proposal plus a skipped-file note", async () => {
    const home = makeTempDir("agyhub-skill-proposals-list-");
    writeConfig(home);
    const first = saveProposal(home, {
      lessons: [{ op: "create", name: "greet", description: "Use when greeting someone.", body: "Say hi." }],
      actor: "agent",
    });
    const second = saveProposal(home, {
      lessons: [
        { op: "patch", name: "greet", patch: { mode: "append", text: "more" } },
        { op: "create", name: "other", description: "Use when another lesson lands.", body: "Body." },
      ],
      actor: "curator",
    });
    writeFileSync(join(proposalsDir(home), "broken.json"), "not json", { mode: 0o600 });

    const io = makeIO();
    expect(await runCli(["--home", home, "skill", "proposals", "list"], io)).toBe(0);
    // listProposals sorts by ts (unix seconds) then id — same-second saves tie-break on id.
    const ordered = [first, second].sort((a, b) => a.ts - b.ts || (a.id < b.id ? -1 : 1));
    expect(io.out()).toBe(
      ordered.map((proposal) => `${proposal.id}\tpending\t${proposal.lessons.length} lesson(s)\t${proposal.lessons.map((lesson) => lesson.name).join(", ")}\n`).join("") +
      "(1 unreadable proposal file(s) skipped)\n",
    );
  });

  test("list --json prints { proposals, corruptFiles }", async () => {
    const home = makeTempDir("agyhub-skill-proposals-json-");
    writeConfig(home);
    const saved = saveProposal(home, {
      lessons: [{ op: "create", name: "greet", description: "Use when greeting someone.", body: "Say hi." }],
      actor: "agent",
    });
    const io = makeIO();
    expect(await runCli(["--home", home, "skill", "proposals", "list", "--json"], io)).toBe(0);
    const payload = JSON.parse(io.out().trim()) as { proposals: Array<{ id: string; status: string; lessons: Array<{ name: string }> }>; corruptFiles: number };
    expect(payload.corruptFiles).toBe(0);
    expect(payload.proposals).toHaveLength(1);
    expect(payload.proposals[0]).toMatchObject({ id: saved.id, status: "pending" });
    expect(payload.proposals[0].lessons[0].name).toBe("greet");
  });

  test("apply runs the lessons and marks the proposal applied; second apply refuses", async () => {
    const home = makeTempDir("agyhub-skill-proposals-apply-");
    writeConfig(home);
    const saved = saveProposal(home, {
      lessons: [{ op: "create", name: "greet", description: "Use when greeting someone.", body: "Say hi." }],
      actor: "agent",
    });

    const io = makeIO();
    expect(await runCli(["--home", home, "skill", "proposals", "apply", saved.id], io)).toBe(0);
    expect(io.out()).toMatch(/^create profile\/greet \(ledger l_\d+_[0-9a-f]{6}\)\n$/);
    const stored = JSON.parse(readFileSync(join(proposalsDir(home), `${saved.id}.json`), "utf8")) as { status: string };
    expect(stored.status).toBe("applied");
    const { entries } = readLedger(home);
    expect(entries[0]).toMatchObject({ proposalId: saved.id, actor: "user", skillId: "profile/greet" });

    const again = makeIO();
    expect(await runCli(["--home", home, "skill", "proposals", "apply", saved.id], again)).toBe(1);
    expect(again.err()).toBe(`error: proposal ${saved.id} is already applied\n`);
  });

  test("apply with mixed lessons: applied line on stdout, rejected line on stderr, exit 0", async () => {
    const home = makeTempDir("agyhub-skill-proposals-mixed-");
    writeConfig(home);
    const saved = saveProposal(home, {
      lessons: [
        { op: "create", name: "good-one", description: "Use when good things happen.", body: "Be good." },
        { op: "create", name: "bad-one", description: "short", body: "x" },
      ],
      actor: "agent",
    });
    const io = makeIO();
    expect(await runCli(["--home", home, "skill", "proposals", "apply", saved.id], io)).toBe(0);
    expect(io.out()).toMatch(/^create profile\/good-one \(ledger l_\d+_[0-9a-f]{6}\)\n$/);
    expect(io.err()).toBe("error: rejected bad-one: description must be 10-200 characters\n");
  });

  test("apply exits 1 only when every lesson was rejected", async () => {
    const home = makeTempDir("agyhub-skill-proposals-all-rejected-");
    writeConfig(home);
    const saved = saveProposal(home, {
      lessons: [{ op: "create", name: "bad-one", description: "short", body: "x" }],
      actor: "agent",
    });
    const io = makeIO();
    expect(await runCli(["--home", home, "skill", "proposals", "apply", saved.id], io)).toBe(1);
    expect(io.out()).toBe("");
    expect(io.err()).toBe("error: rejected bad-one: description must be 10-200 characters\n");
  });

  test("apply with an unknown id exits 1", async () => {
    const home = makeTempDir("agyhub-skill-proposals-apply-missing-");
    writeConfig(home);
    const io = makeIO();
    expect(await runCli(["--home", home, "skill", "proposals", "apply", "p_missing"], io)).toBe(1);
    expect(io.err()).toBe("error: proposal not found: p_missing\n");
  });

  test("drop marks the proposal dropped; second drop refuses", async () => {
    const home = makeTempDir("agyhub-skill-proposals-drop-");
    writeConfig(home);
    const saved = saveProposal(home, {
      lessons: [{ op: "create", name: "greet", description: "Use when greeting someone.", body: "Say hi." }],
      actor: "agent",
    });

    const io = makeIO();
    expect(await runCli(["--home", home, "skill", "proposals", "drop", saved.id], io)).toBe(0);
    expect(io.out()).toBe(`dropped proposal ${saved.id}\n`);
    const stored = JSON.parse(readFileSync(join(proposalsDir(home), `${saved.id}.json`), "utf8")) as { status: string };
    expect(stored.status).toBe("dropped");

    const again = makeIO();
    expect(await runCli(["--home", home, "skill", "proposals", "drop", saved.id], again)).toBe(1);
    expect(again.err()).toBe(`error: proposal ${saved.id} is already dropped\n`);
  });
});

// ---------------------------------------------------------------------------
// role refusal (spec §8/§12): mutating subcommands are hub-session-only
// ---------------------------------------------------------------------------

describe("skill writes refuse hub roles", () => {
  const MUTATING_ARGS: string[][] = [
    ["skill", "create", "--name", "guard", "--description", "Use when guarding runs.", "--stdin"],
    ["skill", "patch", "guard", "--stdin"],
    ["skill", "enable", "guard"],
    ["skill", "disable", "guard"],
    ["skill", "move", "guard", "--to", "project:web"],
    ["skill", "export", "guard", "--to-repo", "web"],
    ["skill", "export", "guard", "--to-dir", "/nonexistent/skills"],
    ["skill", "import", "--from", "/nonexistent/skills"],
    ["skill", "rollback", "guard"],
    ["skill", "proposals", "apply", "p_nope"],
    ["skill", "proposals", "drop", "p_nope"],
  ];

  for (const role of HUB_ROLES) {
    test(`every mutating subcommand refuses under AGY_HUB_ROLE=${role} before touching anything`, async () => {
      const home = makeTempDir(`agyhub-skill-refusal-${role}-`);
      writeConfig(home, { projects: [{ slug: "web", paths: [join(home, "web")] }] });
      writeSkill(join(home, "skills"), "guard", "Use when guarding runs.");

      for (const args of MUTATING_ARGS) {
        const io = makeIO({
          stdin: Readable.from(["body\n"]),
          env: { HOME: makeTempDir("agyhub-skill-oshome-"), AGY_HUB_ROLE: role },
        });
        expect(await runCli(["--home", home, ...args], io)).toBe(1);
        expect(io.err()).toBe(`error: skill writes are reserved for the hub session (AGY_HUB_ROLE=${role})\n`);
        expect(io.out()).toBe("");
        expect(readLedger(home).entries).toHaveLength(0);
      }

      // Read commands keep working under the role.
      const roleEnv = (): Record<string, string> => ({ HOME: makeTempDir("agyhub-skill-oshome-"), AGY_HUB_ROLE: role });
      const list = makeIO({ env: roleEnv() });
      expect(await runCli(["--home", home, "skill", "list"], list)).toBe(0);
      expect(list.out()).toContain("profile\tguard\tUse when guarding runs.");
      const show = makeIO({ env: roleEnv() });
      expect(await runCli(["--home", home, "skill", "show", "guard"], show)).toBe(0);
      const validate = makeIO({ env: roleEnv() });
      expect(await runCli(["--home", home, "skill", "validate"], validate)).toBe(0);
      expect(validate.out()).toContain("OK: 1 skill(s), no problems");
      const log = makeIO({ env: roleEnv() });
      expect(await runCli(["--home", home, "skill", "log"], log)).toBe(0);
      expect(log.out()).toBe("No skill ledger entries yet.\n");
      const proposalsList = makeIO({ env: roleEnv() });
      expect(await runCli(["--home", home, "skill", "proposals", "list"], proposalsList)).toBe(0);
      expect(proposalsList.out()).toBe("No skill proposals.\n");
    });
  }
});

// ---------------------------------------------------------------------------
// Task 15: mutating commands + the hub-role refusal
// ---------------------------------------------------------------------------

describe("skill write commands", () => {
  const refusal = (role: string): string => `error: skill writes are reserved for the hub session (AGY_HUB_ROLE=${role})\n`;
  const MUTATING: string[][] = [
    ["create", "--name", "alpha", "--description", "Use when the rule applies.", "--stdin"],
    ["patch", "alpha", "--stdin"],
    ["enable", "alpha"],
    ["disable", "alpha"],
    ["move", "alpha", "--to", "profile"],
    ["export", "alpha", "--to-repo", "web"],
    ["export", "alpha", "--to-dir", "/nonexistent/skills"],
    ["import", "--from", "/nonexistent/skills"],
    ["rollback", "alpha"],
    ["proposals", "apply", "p_1"],
    ["proposals", "drop", "p_1"],
  ];

  function homeWithProject(extra: Record<string, unknown> = {}): string {
    const home = makeTempDir("agyhub-skill-write-");
    writeConfig(home, { projects: [{ slug: "web", paths: [join(home, "web")] }], ...extra });
    return home;
  }

  function roleIO(role: string, overrides: Partial<CliIO> = {}): FakeIO {
    return makeIO({ env: { AGY_HUB_ROLE: role }, ...overrides });
  }

  function stdinIO(text: string): FakeIO {
    return makeIO({ stdin: Readable.from([text]) as unknown as NodeJS.ReadableStream });
  }

  test("every mutating command is refused for all four hub roles before anything is written", async () => {
    for (const role of HUB_ROLES) {
      for (const args of MUTATING) {
        const home = homeWithProject();
        const io = roleIO(role);
        expect(await runCli(["--home", home, "skill", ...args], io)).toBe(1);
        expect(io.err()).toBe(refusal(role));
        expect(io.out()).toBe("");
        expect(existsSync(join(home, "skills"))).toBe(false);
      }
    }
    // No role marker: the same argv is a normal (hub / terminal) session.
    const home = homeWithProject();
    writeSkill(join(home, "skills"), "alpha");
    const io = makeIO({ env: { AGY_HUB_ROLE: "something-else" } });
    expect(await runCli(["--home", home, "skill", "disable", "alpha"], io)).toBe(0);
  });

  test("list|show|validate|log|proposals list still work under every hub role", async () => {
    const home = homeWithProject();
    writeSkill(join(home, "skills"), "alpha");
    for (const role of HUB_ROLES) {
      for (const args of [["list"], ["show", "alpha"], ["validate"], ["log"], ["proposals", "list"]]) {
        const io = roleIO(role);
        expect(await runCli(["--home", home, "skill", ...args], io)).toBe(0);
        expect(io.err()).toBe("");
      }
    }
  });

  test("create --file / --stdin write the skill and print the ledger id; create on an existing name appends", async () => {
    const home = homeWithProject();
    const bodyFile = join(home, "body.md");
    writeFileSync(bodyFile, "Step one.\n");
    const io = makeIO();
    expect(await runCli(["--home", home, "skill", "create", "--name", "alpha", "--description", "Use when the alpha rule applies.", "--file", bodyFile], io)).toBe(0);
    expect(io.out()).toMatch(/^created profile\/alpha \(ledger l_\d+_[0-9a-f]{6}\)\n$/);
    const skillMd = join(home, "skills", "alpha", "SKILL.md");
    expect(readFileSync(skillMd, "utf8")).toBe('---\nname: alpha\ndescription: Use when the alpha rule applies.\n---\n\nStep one.\n');
    expect(readLedger(home).entries.map((entry) => [entry.action, entry.skillId, entry.actor])).toEqual([["create", "profile/alpha", "user"]]);
    expect(statSync(join(home, "skills", "alpha")).mode & 0o777).toBe(0o700);
    expect(statSync(skillMd).mode & 0o777).toBe(0o600);
    const io2 = stdinIO("Step two.\n");
    expect(await runCli(["--home", home, "skill", "create", "--name", "alpha", "--description", "Use when the alpha rule applies.", "--stdin"], io2)).toBe(0);
    expect(io2.out()).toMatch(/^patched profile\/alpha \(ledger l_\d+_[0-9a-f]{6}\)\n$/);
    expect(readFileSync(skillMd, "utf8")).toContain("Step one.\n\nStep two.\n");
    expect(existsSync(join(home, "skills", ".backups"))).toBe(true);
  });

  test("create --scope project --project <slug> lands in the project tier", async () => {
    const home = homeWithProject();
    const io = stdinIO("Rule.\n");
    expect(await runCli(["--home", home, "skill", "create", "--name", "alpha", "--description", "Use when the web rule applies.", "--scope", "project", "--project", "web", "--stdin"], io)).toBe(0);
    expect(io.out()).toMatch(/^created project\/web\/alpha \(ledger l_/);
    expect(existsSync(join(home, "projects", "web", "skills", "alpha", "SKILL.md"))).toBe(true);
  });

  test("create error paths end in `error: …` with exit 1 and write nothing but reject ledger lines", async () => {
    const home = homeWithProject();
    const desc = ["--description", "Use when the rule applies."];
    const name = ["--name", "alpha"];
    const cases: Array<[string[], string]> = [
      [["skill", "create", ...desc, "--stdin"], "error: --name <n> is required\n"],
      [["skill", "create", ...name, "--stdin"], 'error: --description "<Use when …>" is required\n'],
      [["skill", "create", ...name, ...desc], "error: pass exactly one of --file <path> | --stdin\n"],
      [["skill", "create", ...name, ...desc, "--file", "a.md", "--stdin"], "error: pass exactly one of --file <path> | --stdin\n"],
      [["skill", "create", ...name, ...desc, "--scope", "project"], "error: --scope project requires --project <slug>\n"],
      [["skill", "create", ...name, ...desc, "--scope", "team"], 'error: invalid --scope "team" (expected profile|project)\n'],
      [["skill", "create", ...name, ...desc, "--file", join(home, "missing.md")], `error: cannot read ${join(home, "missing.md")}: `],
      [["skill", "create", "--name", "Bad_Name", ...desc, "--stdin"], 'error: invalid skill name "Bad_Name"\n'],
      [["skill", "create", ...name, "--description", "Run this whenever a task fails.", "--stdin"], 'error: description must start with "Use when "\n'],
    ];
    for (const [args, expected] of cases) {
      const io = stdinIO("Body.\n");
      expect(await runCli(["--home", home, ...args], io)).toBe(1);
      expect(io.err().startsWith(expected)).toBe(true);
      expect(io.out()).toBe("");
    }
    expect(existsSync(join(home, "skills", "alpha"))).toBe(false);
    expect(readLedger(home).entries.map((entry) => entry.action)).toEqual(["reject", "reject"]);
  });

  test("patch: append (default) and replace-section; invalid mode; missing skill", async () => {
    const home = homeWithProject();
    const dir = writeSkill(join(home, "skills"), "alpha", undefined, "Intro.\n\n## Pitfalls\n\nOld trap.\n\n## Other\n\nKeep.\n");
    const skillMd = join(dir, "SKILL.md");
    const io = stdinIO("New rule.\n");
    expect(await runCli(["--home", home, "skill", "patch", "alpha", "--stdin"], io)).toBe(0);
    expect(io.out()).toMatch(/^patched profile\/alpha \(ledger l_\d+_[0-9a-f]{6}\)\n$/);
    expect(readFileSync(skillMd, "utf8").endsWith("Keep.\n\nNew rule.\n")).toBe(true);
    const io2 = stdinIO("Fresh trap.\n");
    expect(await runCli(["--home", home, "skill", "patch", "alpha", "--mode", "replace-section", "--heading", "Pitfalls", "--stdin"], io2)).toBe(0);
    const text = readFileSync(skillMd, "utf8");
    expect(text).toContain("## Pitfalls\n\nFresh trap.\n\n## Other");
    expect(text).not.toContain("Old trap");
    const io3 = stdinIO("x\n");
    expect(await runCli(["--home", home, "skill", "patch", "alpha", "--mode", "bogus", "--stdin"], io3)).toBe(1);
    expect(io3.err()).toBe('error: invalid --mode "bogus" (expected append|replace-section)\n');
    const io4 = stdinIO("x\n");
    expect(await runCli(["--home", home, "skill", "patch", "ghost", "--stdin"], io4)).toBe(1);
    expect(io4.err()).toBe('error: skill "profile/ghost" not found\n');
    const io5 = makeIO();
    expect(await runCli(["--home", home, "skill", "patch"], io5)).toBe(1);
    expect(io5.err()).toBe("error: missing skill name (usage: skill patch <name>)\n");
    expect(readLedger(home).entries.map((entry) => entry.action)).toEqual(["patch", "patch", "reject"]);
  });

  test("enable|disable rewrite skills.disabled, keep unknown config keys and record usage events", async () => {
    const home = homeWithProject({ customFlag: true });
    writeSkill(join(home, "skills"), "alpha");
    const io = makeIO();
    expect(await runCli(["--home", home, "skill", "disable", "alpha"], io)).toBe(0);
    expect(io.out()).toBe("disabled profile/alpha\n");
    let raw = JSON.parse(readFileSync(join(home, "config.json"), "utf8"));
    expect(raw.skills.disabled).toEqual(["profile/alpha"]);
    expect(raw.customFlag).toBe(true);
    const io2 = makeIO();
    expect(await runCli(["--home", home, "skill", "enable", "alpha"], io2)).toBe(0);
    expect(io2.out()).toBe("enabled profile/alpha\n");
    raw = JSON.parse(readFileSync(join(home, "config.json"), "utf8"));
    expect(raw.skills.disabled).toEqual([]);
    expect(readUsageEvents(home).events.map((event) => [event.id, event.type])).toEqual([["profile/alpha", "disable"], ["profile/alpha", "enable"]]);
    const io3 = makeIO();
    expect(await runCli(["--home", home, "skill", "disable", "ghost"], io3)).toBe(1);
    expect(io3.err()).toBe('error: skill "ghost" not found\n');
  });

  test("move profile -> project -> profile keeps the bytes, supporting files and the ledger", async () => {
    const home = homeWithProject();
    const dir = writeSkill(join(home, "skills"), "alpha");
    mkdirSync(join(dir, "references"));
    writeFileSync(join(dir, "references", "notes.md"), "Notes.\n");
    const before = readFileSync(join(dir, "SKILL.md"));
    const io = makeIO();
    expect(await runCli(["--home", home, "skill", "move", "alpha", "--to", "project:web"], io)).toBe(0);
    expect(io.out()).toMatch(/^moved profile\/alpha -> project\/web\/alpha \(ledger l_\d+_[0-9a-f]{6}\)\n$/);
    const dest = join(home, "projects", "web", "skills", "alpha");
    expect(existsSync(dir)).toBe(false);
    expect(readFileSync(join(dest, "SKILL.md")).equals(before)).toBe(true);
    expect(readFileSync(join(dest, "references", "notes.md"), "utf8")).toBe("Notes.\n");
    const io2 = makeIO();
    expect(await runCli(["--home", home, "skill", "move", "alpha", "--project", "web", "--to", "profile"], io2)).toBe(0);
    expect(io2.out()).toMatch(/^moved project\/web\/alpha -> profile\/alpha \(ledger l_\d+_[0-9a-f]{6}\)\n$/);
    expect(readLedger(home).entries.map((entry) => [entry.action, entry.skillId])).toEqual([
      ["move", "project/web/alpha"],
      ["move", "profile/alpha"],
    ]);
    const io3 = makeIO();
    expect(await runCli(["--home", home, "skill", "move", "alpha", "--to", "profile"], io3)).toBe(1);
    expect(io3.err()).toBe('error: skill "profile/alpha" is already in that scope\n');
    const io4 = makeIO();
    expect(await runCli(["--home", home, "skill", "move", "alpha", "--to", "nowhere"], io4)).toBe(1);
    expect(io4.err()).toBe('error: invalid --to "nowhere" (expected profile | project:<slug>)\n');
    const io5 = makeIO();
    expect(await runCli(["--home", home, "skill", "move", "alpha", "--to", "project:ghost"], io5)).toBe(1);
    expect(io5.err()).toBe('error: unknown project "ghost"\n');
  });

  test("export writes <repo>/.agents/skills/<name>/ uncommitted, never overwrites, respects skillsRepo off", async () => {
    const home = homeWithProject();
    const repo = join(home, "web");
    mkdirSync(repo, { recursive: true });
    writeSkill(join(home, "skills"), "alpha");
    const io = makeIO();
    expect(await runCli(["--home", home, "skill", "export", "alpha", "--to-repo", "web"], io)).toBe(0);
    const dest = join(repo, ".agents", "skills", "alpha");
    expect(io.out()).toMatch(/^exported profile\/alpha -> .*\/web\/\.agents\/skills\/alpha \(ledger l_\d+_[0-9a-f]{6}\)\n$/);
    expect(existsSync(join(dest, "SKILL.md"))).toBe(true);
    expect(existsSync(join(repo, ".git"))).toBe(false);
    const io2 = makeIO();
    expect(await runCli(["--home", home, "skill", "export", "alpha", "--to-repo", "web"], io2)).toBe(1);
    expect(io2.err()).toBe(`error: already exists: ${dest}\n`);
    const io3 = makeIO();
    expect(await runCli(["--home", home, "skill", "export", "alpha"], io3)).toBe(1);
    expect(io3.err()).toBe("error: pass exactly one of --to-repo <slug> | --to-dir <path>\n");
    const offHome = homeWithProject({ projects: [{ slug: "web", paths: [repo], skillsRepo: "off" }] });
    writeSkill(join(offHome, "skills"), "alpha");
    const io4 = makeIO();
    expect(await runCli(["--home", offHome, "skill", "export", "alpha", "--to-repo", "web"], io4)).toBe(1);
    expect(io4.err()).toBe('error: repo skills are off for project "web"\n');
    expect(readLedger(home).entries.map((entry) => entry.action)).toEqual(["export"]);
  });

  test("rollback restores the previous bytes after a patch; without a snapshot it is an error", async () => {
    const home = homeWithProject();
    const dir = writeSkill(join(home, "skills"), "alpha");
    const skillMd = join(dir, "SKILL.md");
    const original = readFileSync(skillMd);
    const io0 = makeIO();
    expect(await runCli(["--home", home, "skill", "rollback", "alpha"], io0)).toBe(1);
    expect(io0.err()).toBe('error: no backup to roll back to for "profile/alpha"\n');
    const io = stdinIO("Extra.\n");
    expect(await runCli(["--home", home, "skill", "patch", "alpha", "--stdin"], io)).toBe(0);
    expect(readFileSync(skillMd).equals(original)).toBe(false);
    const io2 = makeIO();
    expect(await runCli(["--home", home, "skill", "rollback", "alpha"], io2)).toBe(0);
    expect(io2.out()).toMatch(/^rolled back profile\/alpha to \.backups\/l_\d+_[0-9a-f]{6}-profile--alpha\.tar\.gz \(ledger l_\d+_[0-9a-f]{6}\)\n$/);
    expect(readFileSync(skillMd).equals(original)).toBe(true);
    const io3 = makeIO();
    expect(await runCli(["--home", home, "skill", "rollback", "ghost"], io3)).toBe(1);
    expect(io3.err()).toBe('error: skill "ghost" not found\n');
    expect(readLedger(home).entries.map((entry) => entry.action)).toEqual(["patch", "rollback"]);
  });

  test("proposals list | apply | drop", async () => {
    const home = homeWithProject();
    const io = makeIO();
    expect(await runCli(["--home", home, "skill", "proposals", "list"], io)).toBe(0);
    expect(io.out()).toBe("No skill proposals.\n");
    const proposal = saveProposal(home, {
      taskId: "t_1",
      lessons: [
        { op: "create", name: "alpha", description: "Use when the alpha rule applies.", body: "Rule one." },
        { op: "create", name: "Bad_Name", description: "Use when the rule applies.", body: "Nope." },
      ],
    });
    const io2 = makeIO();
    expect(await runCli(["--home", home, "skill", "proposals", "list"], io2)).toBe(0);
    expect(io2.out()).toBe(`${proposal.id}\tpending\t2 lesson(s)\talpha, Bad_Name\n`);
    const io3 = makeIO();
    expect(await runCli(["--home", home, "skill", "proposals", "apply", proposal.id], io3)).toBe(0);
    expect(io3.out()).toMatch(/^create profile\/alpha \(ledger l_\d+_[0-9a-f]{6}\)\n$/);
    expect(io3.err()).toBe('error: rejected Bad_Name: invalid skill name "Bad_Name"\n');
    expect(readLedger(home).entries.map((entry) => [entry.action, entry.actor, entry.proposalId, entry.taskId])).toEqual([
      ["create", "user", proposal.id, "t_1"],
      ["reject", "user", proposal.id, "t_1"],
    ]);
    const io4 = makeIO();
    expect(await runCli(["--home", home, "skill", "proposals", "apply", proposal.id], io4)).toBe(1);
    expect(io4.err()).toBe(`error: proposal ${proposal.id} is already applied\n`);
    const other = saveProposal(home, { lessons: [] });
    const io5 = makeIO();
    expect(await runCli(["--home", home, "skill", "proposals", "drop", other.id], io5)).toBe(0);
    expect(io5.out()).toBe(`dropped proposal ${other.id}\n`);
    expect(existsSync(join(proposalsDir(home), `${other.id}.json`))).toBe(true);
    const io6 = makeIO();
    expect(await runCli(["--home", home, "skill", "proposals", "drop", "p_nope"], io6)).toBe(1);
    expect(io6.err()).toBe("error: proposal not found: p_nope\n");
    const io7 = makeIO();
    expect(await runCli(["--home", home, "skill", "proposals", "bogus"], io7)).toBe(1);
    expect(io7.err()).toBe('error: unknown proposals subcommand "bogus" (expected list|apply|drop)\n');
    const io8 = makeIO();
    expect(await runCli(["--home", home, "skill", "proposals", "apply"], io8)).toBe(1);
    expect(io8.err()).toBe("error: missing proposal id (usage: skill proposals apply <id>)\n");
    const io9 = makeIO();
    expect(await runCli(["--home", home, "skill", "proposals", "list", "--json"], io9)).toBe(0);
    expect(JSON.parse(io9.out())).toMatchObject({ corruptFiles: 0, proposals: [{ id: proposal.id, status: "applied" }, { id: other.id, status: "dropped" }] });
  });
});

// ---------------------------------------------------------------------------
// Task 17: curator commands
// ---------------------------------------------------------------------------

describe("curator commands", () => {
  const DAY = 86400;

  /** A skill whose telemetry says who created it and when it was last active. */
  function seedSkill(home: string, name: string, daysAgo: number, createdBy: "agent" | "user" = "agent"): string {
    const dir = writeSkill(join(home, "skills"), name);
    recordUsage(home, { id: `profile/${name}`, type: "create", by: createdBy, ts: Math.floor(Date.now() / 1000) - daysAgo * DAY });
    return dir;
  }

  test("unknown subcommand -> exit 1 with the known list", async () => {
    const home = makeTempDir("agyhub-curator-unknown-");
    writeConfig(home);
    const io = makeIO();
    expect(await runCli(["--home", home, "curator", "tidy"], io)).toBe(1);
    expect(io.err()).toBe('error: unknown curator subcommand "tidy". Known: status, usage, run, pause, resume, pin, unpin, archive, restore, prune\n');
    expect(io.out()).toBe("");
  });

  for (const role of HUB_ROLES) {
    test(`every curator subcommand refuses under AGY_HUB_ROLE=${role} before touching anything`, async () => {
      const home = makeTempDir(`agyhub-curator-refusal-${role}-`);
      writeConfig(home);
      seedSkill(home, "guard", 100);
      const env = { HOME: makeTempDir("agyhub-skill-oshome-"), AGY_HUB_ROLE: role };
      for (const args of [
        ["status"],
        ["usage"],
        ["run"],
        ["run", "--no-consolidate"],
        ["pause"],
        ["resume"],
        ["pin", "guard"],
        ["unpin", "guard"],
        ["archive", "guard"],
        ["restore", "guard"],
        ["prune"],
      ]) {
        const io = makeIO({ env });
        expect(await runCli(["--home", home, "curator", ...args], io)).toBe(1);
        expect(io.err()).toBe(`error: curator commands are reserved for the hub session (AGY_HUB_ROLE=${role})\n`);
        expect(io.out()).toBe("");
      }
      expect(existsSync(join(home, "skills", ".curator.json"))).toBe(false);
      expect(readLedger(home).entries).toHaveLength(0);
      expect(existsSync(join(home, "skills", "guard"))).toBe(true);
    });
  }

  test("status: mode, last / next sweep, stale skills (to archive / pinned / user-created) and the archived list", async () => {
    const home = makeTempDir("agyhub-curator-status-");
    writeConfig(home);
    seedSkill(home, "old", 100);
    seedSkill(home, "mid", 40);
    seedSkill(home, "fresh", 3);
    seedSkill(home, "mine", 50, "user");
    seedSkill(home, "keeper", 100);
    recordUsage(home, { id: "profile/keeper", type: "pin", by: "user", ts: Math.floor(Date.now() / 1000) - 100 * DAY });
    // An archived skill shows up in the second block.
    mkdirSync(join(home, "skills", ".archive", "project--web--gone"), { recursive: true });

    const io = makeIO();
    expect(await runCli(["--home", home, "curator", "status"], io)).toBe(0);
    const lines = io.out().split("\n");
    expect(lines[0]).toBe("curator: enabled");
    expect(lines[1]).toMatch(/^last sweep: never, next sweep: due at the next idle window, runs: 0$/);
    expect(lines[2]).toContain("stale after 30d, archive after 90d");
    expect(lines.slice(3)).toEqual([
      "stale skills (4):",
      "  profile/keeper  100d inactive  [pinned]",
      "  profile/mid  40d inactive",
      "  profile/mine  50d inactive  [user-created]",
      "  profile/old  100d inactive  [to archive]",
      "archived skills (1):",
      "  project/web/gone",
      "",
    ]);
    expect(io.err()).toBe("");

    // pause -> the mode and the next sweep change; resume -> back.
    const paused = makeIO();
    expect(await runCli(["--home", home, "curator", "pause"], paused)).toBe(0);
    expect(paused.out()).toBe("curator paused: no automatic sweep runs until `agy-hub curator resume`\n");
    expect(readCuratorState(home).paused).toBe(true);
    const status2 = makeIO();
    expect(await runCli(["--home", home, "curator", "status"], status2)).toBe(0);
    expect(status2.out().split("\n")[0]).toBe("curator: paused");
    expect(status2.out().split("\n")[1]).toContain("next sweep: paused");
    const resumed = makeIO();
    expect(await runCli(["--home", home, "curator", "resume"], resumed)).toBe(0);
    expect(resumed.out()).toBe("curator resumed: the next sweep runs at the next idle window\n");
    expect(readCuratorState(home).paused).toBe(false);
  });

  test("usage: one row per skill with views, patches, state, last activity and flags", async () => {
    const home = makeTempDir("agyhub-curator-usage-");
    writeConfig(home);
    seedSkill(home, "mid", 40);
    recordUsage(home, { id: "profile/mid", type: "view", by: "agent", ts: Math.floor(Date.now() / 1000) - 2 * DAY });
    recordUsage(home, { id: "profile/mid", type: "view", by: "agent", ts: Math.floor(Date.now() / 1000) - DAY });
    recordUsage(home, { id: "profile/mid", type: "patch", by: "agent", ts: Math.floor(Date.now() / 1000) - DAY });
    seedSkill(home, "mine", 5, "user");
    recordUsage(home, { id: "profile/mine", type: "pin", by: "user", ts: Math.floor(Date.now() / 1000) });

    const io = makeIO();
    expect(await runCli(["--home", home, "curator", "usage"], io)).toBe(0);
    const lines = io.out().split("\n");
    expect(lines[0]).toMatch(/^skill\s+views\s+patches\s+state\s+last activity\s+flags$/);
    expect(lines[1]).toMatch(/^profile\/mid\s+2\s+1\s+active\s+1d ago\s+agent$/);
    expect(lines[2]).toMatch(/^profile\/mine\s+0\s+0\s+active\s+\d+m ago\s+pinned, user$/);
    expect(lines[3]).toBe("");
  });

  test("pin / unpin print the ledger id; the archive of a pinned skill is refused; archive + restore move the folder", async () => {
    const home = makeTempDir("agyhub-curator-pin-");
    writeConfig(home);
    const dir = seedSkill(home, "mid", 5);

    const pin = makeIO();
    expect(await runCli(["--home", home, "curator", "pin", "mid"], pin)).toBe(0);
    const pinLedgerId = readLedger(home).entries.at(-1)!.id;
    expect(pin.out()).toBe(`pinned profile/mid (ledger ${pinLedgerId})\n`);
    expect(readLedger(home).entries.at(-1)).toMatchObject({ actor: "user", action: "pin", skillId: "profile/mid" });
    expect(readUsage(home).skills["profile/mid"]!.pinned).toBe(true);

    const refused = makeIO();
    expect(await runCli(["--home", home, "curator", "archive", "mid"], refused)).toBe(1);
    expect(refused.err()).toBe('error: skill "profile/mid" is pinned; unpin it first\n');
    expect(existsSync(dir)).toBe(true);

    const unpin = makeIO();
    expect(await runCli(["--home", home, "curator", "unpin", "mid"], unpin)).toBe(0);
    expect(unpin.out()).toBe(`unpinned profile/mid (ledger ${readLedger(home).entries.at(-1)!.id})\n`);
    expect(readUsage(home).skills["profile/mid"]!.pinned).toBe(false);

    const archive = makeIO();
    expect(await runCli(["--home", home, "curator", "archive", "mid"], archive)).toBe(0);
    const archiveEntry = readLedger(home).entries.at(-1)!;
    expect(archive.out()).toBe(`archived profile/mid (ledger ${archiveEntry.id}, backup ${archiveEntry.backup})\n`);
    expect(archiveEntry).toMatchObject({ actor: "user", action: "archive", skillId: "profile/mid" });
    expect(existsSync(dir)).toBe(false);
    expect(existsSync(join(home, "skills", ".archive", "profile--mid"))).toBe(true);
    expect(existsSync(join(home, "skills", ".backups", archiveEntry.backup!.replace(".backups/", "")))).toBe(true);
    expect(readUsage(home).skills["profile/mid"]!.state).toBe("archived");

    const restore = makeIO();
    expect(await runCli(["--home", home, "curator", "restore", "mid"], restore)).toBe(0);
    expect(restore.out()).toBe(`restored profile/mid (ledger ${readLedger(home).entries.at(-1)!.id})\n`);
    expect(readLedger(home).entries.at(-1)).toMatchObject({ actor: "user", action: "restore", skillId: "profile/mid" });
    expect(existsSync(dir)).toBe(true);
    expect(existsSync(join(home, "skills", ".archive", "profile--mid"))).toBe(false);
    expect(readUsage(home).skills["profile/mid"]!.state).toBe("active");

    const missing = makeIO();
    expect(await runCli(["--home", home, "curator", "restore", "nope"], missing)).toBe(1);
    expect(missing.err()).toBe('error: no archived skill "nope"\n');
    const missingName = makeIO();
    expect(await runCli(["--home", home, "curator", "pin"], missingName)).toBe(1);
    expect(missingName.err()).toBe("error: missing skill name (usage: curator pin <name>)\n");
  });

  test("run --no-consolidate: archives an old agent skill, reports the stale ones, records the sweep", async () => {
    const home = makeTempDir("agyhub-curator-run-");
    writeConfig(home, { skills: { curator: { consolidate: true } } });
    seedSkill(home, "old", 200);
    seedSkill(home, "mid", 40);
    seedSkill(home, "mine", 200, "user");
    seedSkill(home, "keeper", 200);
    recordUsage(home, { id: "profile/keeper", type: "pin", by: "user", ts: Math.floor(Date.now() / 1000) - 200 * DAY });

    const io = makeIO();
    expect(await runCli(["--home", home, "curator", "run", "--no-consolidate"], io)).toBe(0);
    expect(io.out().split("\n")[0]).toBe("🧹 Curator: 4 stale, 1 archived, consolidation skipped");
    expect(io.out()).toContain("  stale profile/mid: 40d inactive\n");
    expect(io.out()).toContain("  stale profile/keeper: 200d inactive (pinned)\n");
    expect(io.out()).toContain("  stale profile/mine: 200d inactive (user-created)\n");
    const archiveEntry = readLedger(home).entries.find((entry) => entry.action === "archive")!;
    expect(io.out()).toContain(`  archived profile/old: 200d inactive (ledger ${archiveEntry.id}, backup ${archiveEntry.backup})\n`);
    expect(io.out()).toContain("  consolidation skipped (disabled)\n");
    expect(archiveEntry).toMatchObject({ actor: "curator", skillId: "profile/old" });
    expect(existsSync(join(home, "skills", "old"))).toBe(false);
    expect(existsSync(join(home, "skills", ".archive", "profile--old"))).toBe(true);
    for (const kept of ["mid", "mine", "keeper"]) expect(existsSync(join(home, "skills", kept))).toBe(true);
    const state = readCuratorState(home);
    expect(state.runs).toBe(1);
    expect(state.lastSweepAt).toBeGreaterThan(0);
    expect(existsSync(join(home, "skills", ".curator.lock"))).toBe(false);
  });

  test("run: consolidation off in config -> skipped without a runner; a lock held by another run refuses with its pid", async () => {
    const home = makeTempDir("agyhub-curator-lock-");
    writeConfig(home, { skills: { curator: { consolidate: false } } });
    seedSkill(home, "old", 200);

    const lock = acquireCuratorLock(home, process.pid);
    const refused = makeIO();
    expect(await runCli(["--home", home, "curator", "run"], refused)).toBe(1);
    expect(refused.err()).toBe(`error: curator run already in progress (pid ${process.pid})\n`);
    expect(refused.out()).toBe("");
    expect(existsSync(join(home, "skills", "old"))).toBe(true);
    lock.release();

    const io = makeIO();
    expect(await runCli(["--home", home, "curator", "run"], io)).toBe(0);
    expect(io.out().split("\n")[0]).toBe("🧹 Curator: 1 stale, 1 archived, consolidation skipped");
    expect(io.out()).toContain("  consolidation skipped (disabled)\n");
  });

  test("prune: deletes only backups older than 30 days and lists them", async () => {
    const home = makeTempDir("agyhub-curator-prune-");
    writeConfig(home);
    const backups = join(home, "skills", ".backups");
    mkdirSync(backups, { recursive: true });
    const nowMs = Date.now();
    const oldName = `l_${nowMs - 31 * DAY * 1000}_abcdef.tar.gz`;
    const freshName = `l_${nowMs}_abcdef.tar.gz`;
    writeFileSync(join(backups, oldName), "old");
    writeFileSync(join(backups, freshName), "fresh");
    const stray = join(home, "skills", "stray.txt");
    writeFileSync(stray, "keep");

    const io = makeIO();
    expect(await runCli(["--home", home, "curator", "prune"], io)).toBe(0);
    expect(io.out()).toBe(`pruned 1 backup(s) older than 30 days:\n  ${oldName}\n`);
    expect(existsSync(join(backups, oldName))).toBe(false);
    expect(existsSync(join(backups, freshName))).toBe(true);
    expect(existsSync(stray)).toBe(true);

    const again = makeIO();
    expect(await runCli(["--home", home, "curator", "prune"], again)).toBe(0);
    expect(again.out()).toBe("no backups older than 30 days\n");
  });
});
