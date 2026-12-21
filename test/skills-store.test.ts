// Task 13 step 2: frontmatter parsing + the skill catalog store.
// All filesystem interaction happens under mkdtemp homes; nothing touches the
// real ~/.agy-hub and no personal paths appear in this file.

import { afterAll, describe, expect, test } from "bun:test";
import {
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { appConfigSchema, type AppConfig, type ProjectConfig } from "../src/config";
import { parseFrontmatter } from "../src/skills/frontmatter";
import {
  activeSkills,
  compareSkills,
  findProjectByPath,
  findRepoRoot,
  isSkillDisabled,
  loadSkillCatalog,
  projectSkillsDir,
  repoSkillsDir,
  resolveSkill,
  SKILL_MD,
  SKILL_NAME_RE,
  skillId,
  SCOPE_RANK,
} from "../src/skills/store";

const tempDirs: string[] = [];

function makeTempHome(): string {
  const dir = mkdtempSync(join(tmpdir(), "agyhub-skills-"));
  tempDirs.push(dir);
  return dir;
}

afterAll(() => {
  for (const dir of tempDirs) {
    rmSync(dir, { recursive: true, force: true });
  }
});

interface SkillFields {
  name?: string;
  description?: string;
}

function skillContent(dirName: string, fields: SkillFields, body: string): string {
  const name = fields.name ?? dirName;
  const description = fields.description ?? `Use when testing the ${dirName} skill end to end.`;
  return ["---", `name: ${name}`, `description: ${description}`, "---", "", body.trimEnd(), ""].join("\n");
}

function writeRawSkill(parentDir: string, dirName: string, content: string): string {
  const dir = join(parentDir, dirName);
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, SKILL_MD), content);
  return dir;
}

function writeSkill(parentDir: string, dirName: string, fields: SkillFields = {}, body = "Step one.\nStep two.\n"): string {
  return writeRawSkill(parentDir, dirName, skillContent(dirName, fields, body));
}

function configFor(skills: Record<string, unknown> = {}, projects: Record<string, unknown>[] = []): AppConfig {
  return appConfigSchema.parse({ skills, projects });
}

// ---------------------------------------------------------------------------
// frontmatter
// ---------------------------------------------------------------------------

describe("parseFrontmatter", () => {
  test("text without a frontmatter fence is not ok and body is the whole text", () => {
    const result = parseFrontmatter("just text\nno frontmatter here\n");
    expect(result.ok).toBe(false);
    expect(result.name).toBeNull();
    expect(result.description).toBeNull();
    expect(result.body).toBe("just text\nno frontmatter here");
  });

  test("parses plain name and description and trims the body", () => {
    const text = [
      "---",
      "name: my-skill",
      "description: Use when running the plain parsing test.",
      "---",
      "",
      "Body line one.",
      "Body line two.",
      "",
    ].join("\n");
    const result = parseFrontmatter(text);
    expect(result.ok).toBe(true);
    expect(result.name).toBe("my-skill");
    expect(result.description).toBe("Use when running the plain parsing test.");
    expect(result.body).toBe("Body line one.\nBody line two.");
  });

  test("tolerates a BOM before the opening fence", () => {
    const text = `\uFEFF---\nname: bom-skill\ndescription: Use when a BOM precedes the fence.\n---\nBody.`;
    const result = parseFrontmatter(text);
    expect(result.ok).toBe(true);
    expect(result.name).toBe("bom-skill");
    expect(result.body).toBe("Body.");
  });

  test("unquotes single-quoted values ('' escapes to ')", () => {
    const text = "---\nname: 'sq-name'\ndescription: 'Use when it''s single quoted.'\n---\nBody.";
    const result = parseFrontmatter(text);
    expect(result.name).toBe("sq-name");
    expect(result.description).toBe("Use when it's single quoted.");
  });

  test("unquotes double-quoted values (\\\" and \\\\ escapes)", () => {
    const text = String.raw`---
name: "dq-name"
description: "Use when \"quotes\" and \\ backslashes appear."
---
Body.`;
    const result = parseFrontmatter(text);
    expect(result.name).toBe("dq-name");
    expect(result.description).toBe(String.raw`Use when "quotes" and \ backslashes appear.`);
  });

  test("folds '>' block scalars: single breaks become spaces, blank lines become \\n", () => {
    const text = [
      "---",
      "name: folded-desc",
      "description: >",
      "  Folded line one",
      "  folded line two",
      "",
      "  new paragraph",
      "---",
      "",
      "Body.",
    ].join("\n");
    const result = parseFrontmatter(text);
    expect(result.description).toBe("Folded line one folded line two\nnew paragraph");
  });

  test("keeps line breaks in '|' block scalars and strips the common indent", () => {
    const text = [
      "---",
      "name: literal-desc",
      "description: |",
      "  Literal line one",
      "  literal line two",
      "---",
      "",
      "Body.",
    ].join("\n");
    const result = parseFrontmatter(text);
    expect(result.description).toBe("Literal line one\nliteral line two");
  });

  test("accepts chomping indicators like '|-' and '>-', stripping them", () => {
    const stripped = parseFrontmatter(
      ["---", "name: strip-name", "description: |-", "  Kept", "  verbatim", "---", "Body."].join("\n"),
    );
    expect(stripped.description).toBe("Kept\nverbatim");
    const foldedKeep = parseFrontmatter(
      ["---", "name: keep-name", "description: >-", "  One", "  two", "---", "Body."].join("\n"),
    );
    expect(foldedKeep.description).toBe("One two");
  });

  test("strips quotes from name values", () => {
    const result = parseFrontmatter('---\nname: "quoted-name"\ndescription: Use when names are quoted.\n---\nBody.');
    expect(result.name).toBe("quoted-name");
  });

  test("ignores unknown top-level keys and nested metadata blocks", () => {
    const text = [
      "---",
      "version: 2",
      "tags:",
      "  - one",
      "metadata:",
      "  name: nested-name",
      "  description: nested description text",
      "name: real-name",
      "description: Use when ignoring nested metadata blocks.",
      "---",
      "Body.",
    ].join("\n");
    const result = parseFrontmatter(text);
    expect(result.name).toBe("real-name");
    expect(result.description).toBe("Use when ignoring nested metadata blocks.");
  });

  test("unterminated frontmatter is not ok and body is the whole text", () => {
    const text = "---\nname: never-closed\ndescription: Use when the fence never closes.\n\nBody text here.";
    const result = parseFrontmatter(text);
    expect(result.ok).toBe(false);
    expect(result.name).toBeNull();
    expect(result.description).toBeNull();
    expect(result.body).toBe(text);
  });

  test("an empty description value yields null", () => {
    const result = parseFrontmatter("---\nname: empty-desc\ndescription:\n---\nBody.");
    expect(result.ok).toBe(true);
    expect(result.name).toBe("empty-desc");
    expect(result.description).toBeNull();
  });
});

// ---------------------------------------------------------------------------
// store: naming, ids, ordering helpers
// ---------------------------------------------------------------------------

describe("skill ids and ordering", () => {
  test("SKILL_NAME_RE accepts kebab names and rejects bad ones", () => {
    expect(SKILL_NAME_RE.test("pr-gated-handoff")).toBe(true);
    expect(SKILL_NAME_RE.test("a1")).toBe(true);
    expect(SKILL_NAME_RE.test("Bad_Name")).toBe(false);
    expect(SKILL_NAME_RE.test("a")).toBe(false);
    expect(SKILL_NAME_RE.test("x".repeat(50))).toBe(false);
    expect(SKILL_NAME_RE.test("-leading")).toBe(false);
  });

  test("skillId builds tier-prefixed ids and SCOPE_RANK orders repo < project < profile", () => {
    expect(skillId("profile", null, "x")).toBe("profile/x");
    expect(skillId("project", "alpha", "x")).toBe("project/alpha/x");
    expect(skillId("repo", null, "x")).toBe("repo/x");
    expect(skillId("repo", "alpha", "x")).toBe("repo/x");
    expect(SCOPE_RANK).toEqual({ repo: 0, project: 1, profile: 2 });
  });

  test("compareSkills sorts by scope rank, then name, then id", () => {
    const base = {
      projectSlug: null,
      description: "d",
      dir: "/d",
      skillMd: "/d/SKILL.md",
      body: "b",
      files: [],
      bytes: 1,
      shadowedBy: null,
      disabled: false,
    };
    const profileB = { ...base, id: "profile/b", scope: "profile" as const, name: "b" };
    const repoA = { ...base, id: "repo/a", scope: "repo" as const, name: "a" };
    const projectA = { ...base, id: "project/p/a", scope: "project" as const, projectSlug: "p", name: "a" };
    const profileA = { ...base, id: "profile/a", scope: "profile" as const, name: "a" };
    const sorted = [profileB, profileA, repoA, projectA].sort(compareSkills);
    expect(sorted.map((skill) => skill.id)).toEqual(["repo/a", "project/p/a", "profile/a", "profile/b"]);
  });

  test("isSkillDisabled matches trimmed ids and bare names", () => {
    expect(isSkillDisabled({ id: "profile/x", name: "x" }, [" profile/x "])).toBe(true);
    expect(isSkillDisabled({ id: "repo/x", name: "x" }, ["x"])).toBe(true);
    expect(isSkillDisabled({ id: "profile/x", name: "x" }, ["profile/y", "  "])).toBe(false);
  });
});

// ---------------------------------------------------------------------------
// store: catalog loading and validation
// ---------------------------------------------------------------------------

describe("loadSkillCatalog", () => {
  test("a fresh home reports the profile root as missing with empty skills and problems", () => {
    const home = makeTempHome();
    const catalog = loadSkillCatalog({ homeDir: home, config: configFor() });
    expect(catalog.roots).toEqual([
      { scope: "profile", projectSlug: null, dir: join(home, "skills"), exists: false },
    ]);
    expect(catalog.skills).toEqual([]);
    expect(catalog.problems).toEqual([]);
  });

  test("roots are reported in profile, project, repo order with exists flags", () => {
    const home = makeTempHome();
    mkdirSync(join(home, "skills"), { recursive: true });
    const repo = makeTempHome();
    const config = configFor({}, [{ slug: "alpha", paths: [repo] }]);

    const onlyProfile = loadSkillCatalog({ homeDir: home, config });
    expect(onlyProfile.roots.map((root) => [root.scope, root.projectSlug, root.exists])).toEqual([
      ["profile", null, true],
    ]);

    mkdirSync(projectSkillsDir(home, "alpha"), { recursive: true });
    const withProject = loadSkillCatalog({ homeDir: home, config, project: config.projects[0] as ProjectConfig });
    expect(withProject.roots.map((root) => root.scope)).toEqual(["profile", "project"]);
    expect(withProject.roots[1]?.projectSlug).toBe("alpha");

    const withRepo = loadSkillCatalog({
      homeDir: home,
      config,
      project: config.projects[0] as ProjectConfig,
      repoPath: repo,
    });
    expect(withRepo.roots.map((root) => root.scope)).toEqual(["profile", "project", "repo"]);
    expect(withRepo.roots[2]?.dir).toBe(join(repo, ".agents", "skills"));
    expect(withRepo.roots[2]?.exists).toBe(false);
  });

  test("repoPath without a project still loads the repo tier with projectSlug null", () => {
    const home = makeTempHome();
    const repo = makeTempHome();
    writeSkill(repoSkillsDir(repo), "repo-skill", {});
    const catalog = loadSkillCatalog({ homeDir: home, config: configFor(), repoPath: repo });
    expect(catalog.roots.map((root) => [root.scope, root.projectSlug])).toEqual([["profile", null], ["repo", null]]);
    expect(catalog.skills.map((skill) => skill.id)).toEqual(["repo/repo-skill"]);
  });

  test("skillsRepo off omits the repo root; read and write both load it", () => {
    const repo = makeTempHome();
    writeSkill(repoSkillsDir(repo), "repo-skill", {});

    const homeOff = makeTempHome();
    const offConfig = configFor({}, [{ slug: "alpha", paths: [repo], skillsRepo: "off" }]);
    const off = loadSkillCatalog({
      homeDir: homeOff,
      config: offConfig,
      project: offConfig.projects[0] as ProjectConfig,
      repoPath: repo,
    });
    expect(off.roots.map((root) => root.scope)).toEqual(["profile", "project"]);
    expect(off.skills).toEqual([]);
    expect(off.problems).toEqual([]);

    for (const skillsRepo of ["read", "write"] as const) {
      const home = makeTempHome();
      const config = configFor({}, [{ slug: "alpha", paths: [repo], skillsRepo }]);
      const catalog = loadSkillCatalog({
        homeDir: home,
        config,
        project: config.projects[0] as ProjectConfig,
        repoPath: repo,
      });
      expect(catalog.roots.at(-1)?.scope).toBe("repo");
      expect(catalog.roots.at(-1)?.exists).toBe(true);
      expect(catalog.skills.map((skill) => skill.id)).toEqual(["repo/repo-skill"]);
    }
  });

  test("reports every validation problem code with actionable message and fix", () => {
    const home = makeTempHome();
    const skills = join(home, "skills");
    mkdirSync(skills, { recursive: true });

    writeRawSkill(skills, "no-fence", "Just text, no frontmatter.\n");
    mkdirSync(join(skills, "empty-dir"), { recursive: true });
    writeRawSkill(skills, "no-name", "---\ndescription: Use when a name is missing entirely.\n---\n\nBody here.\n");
    writeRawSkill(skills, "bad-name", "---\nname: Bad_Name\ndescription: Use when the name fails the pattern.\n---\nBody.\n");
    writeRawSkill(skills, "one-char", "---\nname: a\ndescription: Use when the name is one character.\n---\nBody.\n");
    writeRawSkill(skills, "fifty", `---\nname: ${"x".repeat(50)}\ndescription: Use when the name is fifty characters long.\n---\nBody.\n`);
    writeRawSkill(skills, "mismatch", "---\nname: different-name\ndescription: Use when the name differs from the directory.\n---\nBody.\n");
    writeRawSkill(skills, "short-desc", "---\nname: short-desc\ndescription: 123456789\n---\nBody.\n");
    writeRawSkill(skills, "long-desc", `---\nname: long-desc\ndescription: ${"x".repeat(201)}\n---\nBody.\n`);
    writeRawSkill(skills, "empty-body", "---\nname: empty-body\ndescription: Use when the body is whitespace only.\n---\n   \n\t\n");

    // too_large: supporting file pushes the tree over the lowered limit (300).
    const bigDir = writeSkill(skills, "big-skill");
    writeFileSync(join(bigDir, "data.bin"), "y".repeat(400));

    // symlink_escape: skill dir symlinked to a directory OUTSIDE the tier root.
    const outside = join(home, "outside");
    mkdirSync(join(outside, "real-skill"), { recursive: true });
    writeFileSync(join(outside, "real-skill", SKILL_MD), skillContent("escaped", {}, "Body outside."));
    symlinkSync(join(outside, "real-skill"), join(skills, "escaped"));
    // symlink_escape: SKILL.md inside the tier pointing outside.
    const linkMd = join(skills, "link-md");
    mkdirSync(linkMd, { recursive: true });
    writeFileSync(join(outside, "plain.md"), "outside content");
    symlinkSync(join(outside, "plain.md"), join(linkMd, SKILL_MD));

    const config = configFor({ maxDirBytes: 300 });
    const catalog = loadSkillCatalog({ homeDir: home, config });
    const problems = catalog.problems;

    const codeOf = (id: string): string | undefined => problems.find((p) => p.id === id)?.code;
    expect(codeOf("profile/no-fence")).toBe("missing_frontmatter");
    expect(codeOf("profile/empty-dir")).toBe("missing_frontmatter");
    expect(codeOf("profile/no-name")).toBe("missing_name");
    expect(codeOf("profile/bad-name")).toBe("bad_name");
    expect(codeOf("profile/one-char")).toBe("bad_name");
    expect(codeOf("profile/fifty")).toBe("bad_name");
    expect(codeOf("profile/mismatch")).toBe("name_mismatch");
    expect(codeOf("profile/short-desc")).toBe("bad_description");
    expect(codeOf("profile/long-desc")).toBe("bad_description");
    expect(codeOf("profile/empty-body")).toBe("empty_body");
    expect(codeOf("profile/big-skill")).toBe("too_large");
    expect(codeOf("profile/escaped")).toBe("symlink_escape");
    expect(codeOf("profile/link-md")).toBe("symlink_escape");

    expect(problems.find((p) => p.code === "missing_frontmatter")).toBeDefined();
    expect(problems.find((p) => p.code === "missing_name")).toBeDefined();
    expect(problems.find((p) => p.code === "bad_name")).toBeDefined();
    expect(problems.find((p) => p.code === "name_mismatch")).toBeDefined();
    expect(problems.find((p) => p.code === "bad_description")).toBeDefined();
    expect(problems.find((p) => p.code === "empty_body")).toBeDefined();
    expect(problems.find((p) => p.code === "too_large")).toBeDefined();
    expect(problems.find((p) => p.code === "symlink_escape")).toBeDefined();

    for (const problem of problems) {
      expect(problem.message.length).toBeGreaterThan(0);
      expect(problem.fix.length).toBeGreaterThan(0);
      expect(problem.dir.startsWith(skills)).toBe(true);
    }
    // Nothing broken was loaded.
    expect(catalog.skills).toEqual([]);
  });

  test("supporting files are listed relative, sorted, and counted in bytes", () => {
    const home = makeTempHome();
    const skills = join(home, "skills");
    writeSkill(skills, "with-files");
    const skillDir = join(skills, "with-files");
    mkdirSync(join(skillDir, "references"), { recursive: true });
    writeFileSync(join(skillDir, "references", "notes.md"), "notes content\n");
    mkdirSync(join(skillDir, "assets"), { recursive: true });
    writeFileSync(join(skillDir, "assets", "logo.txt"), "x".repeat(10));

    const catalog = loadSkillCatalog({ homeDir: home, config: configFor() });
    const skill = catalog.skills[0];
    expect(skill?.files).toEqual(["assets/logo.txt", "references/notes.md"]);
    const skillMdBytes = readFileSync(join(skillDir, SKILL_MD)).byteLength;
    expect(skill?.bytes).toBe(skillMdBytes + "notes content\n".length + 10);
    expect(skill?.skillMd).toBe(join(skillDir, SKILL_MD));
    expect(skill?.description).toBe("Use when testing the with-files skill end to end.");
    expect(skill?.body).toBe("Step one.\nStep two.");
    expect(skill?.shadowedBy).toBeNull();
    expect(skill?.disabled).toBe(false);
    expect(catalog.problems).toEqual([]);
  });

  test("dot-entries and plain files are never skills", () => {
    const home = makeTempHome();
    const skills = join(home, "skills");
    writeSkill(skills, "real-one");
    writeFileSync(join(skills, ".usage.jsonl"), "");
    mkdirSync(join(skills, ".backups"), { recursive: true });
    writeFileSync(join(skills, ".backups", "snap.tar.gz"), "bytes");
    writeRawSkill(join(skills, ".hidden"), SKILL_MD, skillContent("hidden", {}, "Body of the hidden one."));
    writeFileSync(join(skills, "notes.md"), "not a skill");
    // A symlink to a plain file is a non-directory entry too (judge note).
    symlinkSync(join(skills, "notes.md"), join(skills, "file-link"));

    const catalog = loadSkillCatalog({ homeDir: home, config: configFor() });
    expect(catalog.skills.map((skill) => skill.name)).toEqual(["real-one"]);
    expect(catalog.problems).toEqual([]);
  });

  test("a skill directory symlinked inside the tier is followed with real bytes and files", () => {
    const home = makeTempHome();
    const skills = join(home, "skills");
    const target = writeRawSkill(join(skills, ".drafts"), "alias-target", skillContent("aliased", {}, "Body of the aliased skill."));
    writeFileSync(join(target, "notes.md"), "12345");
    symlinkSync(target, join(skills, "aliased"));

    const catalog = loadSkillCatalog({ homeDir: home, config: configFor() });
    const skill = catalog.skills.find((entry) => entry.name === "aliased");
    expect(skill?.dir).toBe(join(skills, "aliased"));
    expect(skill?.skillMd).toBe(join(skills, "aliased", SKILL_MD));
    expect(skill?.files).toEqual(["notes.md"]);
    expect(skill?.bytes).toBe(readFileSync(join(target, SKILL_MD)).byteLength + 5);
    expect(catalog.problems).toEqual([]);

    // The same symlinked tree is still subject to the size cap.
    const capped = loadSkillCatalog({ homeDir: home, config: configFor({ maxDirBytes: (skill?.bytes ?? 0) - 1 }) });
    expect(capped.skills.some((entry) => entry.name === "aliased")).toBe(false);
    expect(capped.problems.find((problem) => problem.id === "profile/aliased")?.code).toBe("too_large");
  });

  test("ambiguous same-name repo skills are reported, identical copies collapse", () => {
    const home = makeTempHome();
    const config = configFor();

    const rootA = makeTempHome();
    const rootB = makeTempHome();
    writeSkill(repoSkillsDir(rootA), "shared", { description: "Use when the shared skill comes from root A." });
    writeSkill(repoSkillsDir(rootB), "shared", { description: "Use when the shared skill comes from root B." });
    const ambiguous = loadSkillCatalog({ homeDir: home, config, repoPath: [rootA, rootB] });
    const ambProblems = ambiguous.problems.filter((problem) => problem.code === "ambiguous");
    expect(ambProblems).toHaveLength(2);
    for (const problem of ambProblems) {
      expect(problem.id).toBe("repo/shared");
      expect(problem.message).toContain("shared");
    }
    expect(ambProblems[0]?.message).toContain(repoSkillsDir(rootB));
    expect(ambProblems[1]?.message).toContain(repoSkillsDir(rootA));
    expect(ambiguous.skills.some((skill) => skill.id === "repo/shared")).toBe(false);

    const rootC = makeTempHome();
    const rootD = makeTempHome();
    writeSkill(repoSkillsDir(rootC), "twin");
    writeSkill(repoSkillsDir(rootD), "twin");
    const identical = loadSkillCatalog({ homeDir: home, config, repoPath: [rootC, rootD] });
    expect(identical.problems).toEqual([]);
    const twins = identical.skills.filter((skill) => skill.name === "twin");
    expect(twins).toHaveLength(1);
    expect(twins[0]?.id).toBe("repo/twin");
    expect(twins[0]?.dir).toBe(join(repoSkillsDir(rootC), "twin"));
  });

  test("precedence: repo beats project beats profile and lower tiers are shadowed", () => {
    const home = makeTempHome();
    writeSkill(join(home, "skills"), "dup");
    writeSkill(projectSkillsDir(home, "alpha"), "dup");
    const repo = makeTempHome();
    writeSkill(repoSkillsDir(repo), "dup");
    const config = configFor({}, [{ slug: "alpha", paths: [repo] }]);
    const catalog = loadSkillCatalog({
      homeDir: home,
      config,
      project: config.projects[0] as ProjectConfig,
      repoPath: repo,
    });
    const dups = catalog.skills.filter((skill) => skill.name === "dup");
    expect(dups).toHaveLength(3);
    expect(dups[0]?.id).toBe("repo/dup");
    expect(dups[0]?.shadowedBy).toBeNull();
    expect(dups[1]?.shadowedBy).toBe("repo/dup");
    expect(dups[2]?.shadowedBy).toBe("repo/dup");
    expect(dups.map((skill) => skill.scope)).toEqual(["repo", "project", "profile"]);
    expect(activeSkills(catalog).map((skill) => skill.id)).toEqual(["repo/dup"]);
  });

  test("disabled entries work by id and bare name; records stay in the catalog", () => {
    const home = makeTempHome();
    writeSkill(join(home, "skills"), "alpha");
    writeSkill(join(home, "skills"), "beta");
    const repo = makeTempHome();
    writeSkill(repoSkillsDir(repo), "beta");
    const config = appConfigSchema.parse({
      skills: { disabled: ["profile/alpha", " beta "] },
      projects: [{ slug: "p", paths: [repo] }],
    });
    const catalog = loadSkillCatalog({ homeDir: home, config, repoPath: repo });
    expect(catalog.skills).toHaveLength(3);
    expect(catalog.skills.find((skill) => skill.id === "profile/alpha")?.disabled).toBe(true);
    const betaProfile = catalog.skills.find((skill) => skill.id === "profile/beta");
    const betaRepo = catalog.skills.find((skill) => skill.id === "repo/beta");
    expect(betaProfile?.disabled).toBe(true);
    expect(betaRepo?.disabled).toBe(true);
    // Shadowing is by name only and does not depend on disabled.
    expect(betaRepo?.shadowedBy).toBeNull();
    expect(betaProfile?.shadowedBy).toBe("repo/beta");
    expect(activeSkills(catalog)).toEqual([]);
  });
});

// ---------------------------------------------------------------------------
// project + repo discovery
// ---------------------------------------------------------------------------

describe("findProjectByPath / findRepoRoot", () => {
  test("findProjectByPath matches component-wise prefixes only", () => {
    const repo = makeTempHome();
    mkdirSync(join(repo, "sub", "deep"), { recursive: true });
    const config = configFor({}, [{ slug: "alpha", paths: [repo] }]);
    expect(findProjectByPath(config, repo)?.slug).toBe("alpha");
    expect(findProjectByPath(config, join(repo, "sub", "deep"))?.slug).toBe("alpha");
    expect(findProjectByPath(config, `${repo}-sibling`)).toBeUndefined();
    expect(findProjectByPath(config, join(tmpdir(), "agyhub-skills-nowhere"))).toBeUndefined();
  });

  test("findRepoRoot walks up to .agents/skills, stops at .git, gives up at the root", () => {
    const repo = makeTempHome();
    writeSkill(repoSkillsDir(repo), "in-repo");
    mkdirSync(join(repo, "pkg", "src"), { recursive: true });
    expect(findRepoRoot(join(repo, "pkg", "src"))).toBe(realpathSync(repo));

    const plain = makeTempHome();
    mkdirSync(join(plain, ".git"), { recursive: true });
    mkdirSync(join(plain, "sub"), { recursive: true });
    expect(findRepoRoot(join(plain, "sub"))).toBeUndefined();

    const deep = makeTempHome();
    mkdirSync(join(deep, "a", "b"), { recursive: true });
    expect(findRepoRoot(join(deep, "a", "b"))).toBeUndefined();
  });
});

// ---------------------------------------------------------------------------
// resolveSkill
// ---------------------------------------------------------------------------

describe("resolveSkill", () => {
  test("without env or project the profile skill wins", () => {
    const home = makeTempHome();
    writeSkill(join(home, "skills"), "target");
    const otherRepo = makeTempHome();
    const config = configFor({}, [{ slug: "alpha", paths: [otherRepo] }]);
    const skill = resolveSkill({ homeDir: home, config, name: "target", env: {} });
    expect(skill?.scope).toBe("profile");
    expect(skill?.id).toBe("profile/target");
  });

  test("env.AGY_HUB_PROJECT selects the project tier; unset falls back to profile", () => {
    const home = makeTempHome();
    writeSkill(join(home, "skills"), "target");
    const repo = makeTempHome();
    writeSkill(projectSkillsDir(home, "alpha"), "target");
    const config = configFor({}, [{ slug: "alpha", paths: [repo] }]);

    const viaEnv = resolveSkill({ homeDir: home, config, name: "target", env: { AGY_HUB_PROJECT: " alpha " } });
    expect(viaEnv?.scope).toBe("project");
    expect(viaEnv?.projectSlug).toBe("alpha");
    expect(viaEnv?.id).toBe("project/alpha/target");

    const noEnv = resolveSkill({ homeDir: home, config, name: "target", env: {} });
    expect(noEnv?.scope).toBe("profile");
  });

  test("a repo checkout wins from its root and sub-directories; skillsRepo off hides it", () => {
    const home = makeTempHome();
    writeSkill(join(home, "skills"), "target");
    const repo = makeTempHome();
    writeSkill(repoSkillsDir(repo), "target");
    mkdirSync(join(repo, "src", "deep"), { recursive: true });
    const config = configFor({}, [{ slug: "alpha", paths: [repo] }]);

    const fromRoot = resolveSkill({ homeDir: home, config, name: "target", cwd: repo, env: {} });
    expect(fromRoot?.scope).toBe("repo");
    expect(fromRoot?.id).toBe("repo/target");

    const fromDeep = resolveSkill({
      homeDir: home,
      config,
      name: "target",
      cwd: join(repo, "src", "deep"),
      env: {},
    });
    expect(fromDeep?.scope).toBe("repo");

    const offConfig = configFor({}, [{ slug: "alpha", paths: [repo], skillsRepo: "off" }]);
    const hidden = resolveSkill({ homeDir: home, config: offConfig, name: "target", cwd: repo, env: {} });
    expect(hidden?.scope).toBe("profile");
  });

  test("an explicit project beats AGY_HUB_PROJECT", () => {
    const home = makeTempHome();
    writeSkill(projectSkillsDir(home, "alpha"), "target");
    writeSkill(projectSkillsDir(home, "beta"), "target");
    const repoA = makeTempHome();
    const repoB = makeTempHome();
    const config = configFor({}, [
      { slug: "alpha", paths: [repoA] },
      { slug: "beta", paths: [repoB] },
    ]);
    const skill = resolveSkill({
      homeDir: home,
      config,
      name: "target",
      project: "beta",
      env: { AGY_HUB_PROJECT: "alpha" },
    });
    expect(skill?.projectSlug).toBe("beta");
    expect(skill?.id).toBe("project/beta/target");
  });

  test("unknown name or unknown explicit project yield undefined", () => {
    const home = makeTempHome();
    const config = configFor();
    expect(resolveSkill({ homeDir: home, config, name: "missing", env: {} })).toBeUndefined();
    expect(resolveSkill({ homeDir: home, config, name: "target", project: "ghost", env: {} })).toBeUndefined();
  });

  test("with an explicit project whose paths exclude cwd the repo tier is omitted", () => {
    const home = makeTempHome();
    writeSkill(join(home, "skills"), "target");
    const projectRepo = makeTempHome();
    const cwdRepo = makeTempHome();
    writeSkill(repoSkillsDir(cwdRepo), "target");
    const config = configFor({}, [{ slug: "beta", paths: [projectRepo] }]);
    const skill = resolveSkill({
      homeDir: home,
      config,
      name: "target",
      project: "beta",
      cwd: cwdRepo,
      env: {},
    });
    expect(skill?.scope).toBe("profile");
  });
});
