// Task 13 step 3 + Task 14 part A: deterministic index rendering, the worker
// appendix (index + protocol), the compose rule and the profile-tier index.
// Pure unit tests over handcrafted catalogs; filesystem interaction only via
// mkdtemp homes — nothing touches the real ~/.agy-hub.

import { afterAll, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { appConfigSchema, type AppConfig } from "../src/config";
import {
  composeWorkerSystemPromptAppend,
  DEFAULT_MAX_INDEX_CHARS,
  renderChatSkillsProtocol,
  renderProfileSkillsIndex,
  renderSkillsIndex,
  renderWorkerSkillsAppendix,
} from "../src/skills/render";
import type { SkillCatalog, SkillRecord, SkillScope } from "../src/skills/store";

const tempDirs: string[] = [];

function makeTempHome(): string {
  const dir = mkdtempSync(join(tmpdir(), "agyhub-skills-render-"));
  tempDirs.push(dir);
  return dir;
}

afterAll(() => {
  for (const dir of tempDirs) {
    rmSync(dir, { recursive: true, force: true });
  }
});

function writeProfileSkill(homeDir: string, name: string, description: string): void {
  const dir = join(homeDir, "skills", name);
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, "SKILL.md"), ["---", `name: ${name}`, `description: ${description}`, "---", "", "Step one.", ""].join("\n"));
}

function configFor(skills: Record<string, unknown> = {}): AppConfig {
  return appConfigSchema.parse({ skills, projects: [] });
}

function rec(id: string, scope: SkillScope, name: string, description: string, extra: Partial<SkillRecord> = {}): SkillRecord {
  return {
    id,
    scope,
    projectSlug: scope === "project" ? "alpha" : null,
    name,
    description,
    dir: `/tmp/skills/${name}`,
    skillMd: `/tmp/skills/${name}/SKILL.md`,
    body: "Body.",
    files: [],
    bytes: 32,
    shadowedBy: null,
    disabled: false,
    ...extra,
  };
}

function catalogOf(skills: SkillRecord[]): SkillCatalog {
  return { skills, problems: [], roots: [] };
}

const HEADER = "Skills (procedures this hub has learned — load the full text on demand with `agy-hub skill show <name>` when one matches):";

describe("renderSkillsIndex", () => {
  test("an empty or fully shadowed/disabled catalog renders an empty string", () => {
    expect(renderSkillsIndex(catalogOf([]))).toBe("");
    expect(
      renderSkillsIndex(
        catalogOf([rec("profile/a", "profile", "a", "Use when a is active.", { disabled: true })]),
      ),
    ).toBe("");
    expect(
      renderSkillsIndex(
        catalogOf([rec("profile/a", "profile", "a", "Use when a is active.", { shadowedBy: "repo/a" })]),
      ),
    ).toBe("");
  });

  test("renders the exact header plus one line per active skill", () => {
    const rendered = renderSkillsIndex(
      catalogOf([rec("profile/hello", "profile", "hello", "Use when saying hello politely.")]),
    );
    expect(rendered).toBe(HEADER + "\n- hello — Use when saying hello politely.");
    expect(rendered.endsWith("\n")).toBe(false);
  });

  test("orders repo, project, profile and sorts profile skills by name", () => {
    const rendered = renderSkillsIndex(
      catalogOf([
        rec("profile/b", "profile", "b", "Use when b is the right procedure."),
        rec("profile/a", "profile", "a", "Use when a is the right procedure."),
        rec("project/alpha/z", "project", "z", "Use when z applies to project alpha."),
        rec("repo/r", "repo", "r", "Use when r applies inside its repository."),
      ]),
    );
    expect(rendered).toBe(
      [
        HEADER,
        "- r — Use when r applies inside its repository.",
        "- z — Use when z applies to project alpha.",
        "- a — Use when a is the right procedure.",
        "- b — Use when b is the right procedure.",
      ].join("\n"),
    );
  });

  test("the default header names agy-hub and a custom cliBinPath appears in header and trailer", () => {
    const rendered = renderSkillsIndex(catalogOf([rec("profile/hello", "profile", "hello", "Use when saying hello politely.")]));
    expect(rendered).toContain("`agy-hub skill show <name>`");

    const custom = renderSkillsIndex(
      catalogOf([
        rec("profile/hello", "profile", "hello", "Use when saying hello politely."),
        rec("profile/extra", "profile", "extra", "Use when an extra skill stays out of the budget."),
      ]),
      { cliBinPath: "hub-cli", maxChars: 200 },
    );
    expect(custom).toContain("`hub-cli skill show <name>`");
    expect(custom.endsWith("… and 1 more (hub-cli skill list)")).toBe(true);
  });

  test("collapses whitespace runs from block-scalar descriptions onto one line", () => {
    const rendered = renderSkillsIndex(
      catalogOf([rec("profile/multi", "profile", "multi", "First  line\nand\tmore.")]),
    );
    expect(rendered).toBe(HEADER + "\n- multi — First line and more.");
  });

  test("truncates to whole lines with the exact trailer and stays within maxChars", () => {
    const skills = [
      rec("profile/one", "profile", "one", "First skill with a reasonably long description."),
      rec("profile/two", "profile", "two", "Second skill with a reasonably long description."),
      rec("profile/three", "profile", "three", "Third skill with a reasonably long description."),
    ];
    const first = "- one — First skill with a reasonably long description.";
    const trailer = "… and 2 more (agy-hub skill list)";
    const maxChars = HEADER.length + 1 + first.length + 1 + trailer.length;
    const rendered = renderSkillsIndex(catalogOf(skills), { maxChars });
    expect(rendered).toBe(`${HEADER}\n${first}\n${trailer}`);
    expect(rendered.length).toBe(maxChars);
    expect(rendered.length).toBeLessThanOrEqual(DEFAULT_MAX_INDEX_CHARS);
  });

  test("a tiny maxChars returns an empty string", () => {
    const rendered = renderSkillsIndex(
      catalogOf([rec("profile/hello", "profile", "hello", "Use when saying hello politely.")]),
      { maxChars: 20 },
    );
    expect(rendered).toBe("");
  });

  test("a single description longer than the budget is omitted and counted", () => {
    const longDescription = "x".repeat(600);
    const rendered = renderSkillsIndex(
      catalogOf([
        rec("profile/huge", "profile", "huge", longDescription),
        rec("profile/tiny", "profile", "tiny", "Use when the tiny skill fits."),
      ]),
      { maxChars: 300 },
    );
    expect(rendered).toContain("- tiny — Use when the tiny skill fits.");
    expect(rendered.endsWith("… and 1 more (agy-hub skill list)")).toBe(true);
    expect(rendered.length).toBeLessThanOrEqual(300);
    expect(rendered).not.toContain("huge");
  });
});

// ---------------------------------------------------------------------------
// Worker appendix + compose + profile index (Task 14 part A, spec §6.3, §7.2)
// ---------------------------------------------------------------------------

const ONE_SKILL_CATALOG = catalogOf([
  rec("profile/hello", "profile", "hello", "Use when saying hello politely."),
]);

const LOAD_LINE = "Before starting, load every skill whose description matches the task: agy-hub skill show <name>.";

const WRITE_LINE = 'If the task teaches a procedure or pitfall specific to this repository, add or update `.agents/skills/<name>/SKILL.md` in this worktree (frontmatter: name, description starting with "Use when"; at most 60 lines; lessons, not logs; no secrets or personal paths) and commit it with the task.';

describe("renderWorkerSkillsAppendix", () => {
  test("an empty catalog renders an empty string", () => {
    expect(renderWorkerSkillsAppendix(catalogOf([]))).toBe("");
  });

  test("renders exactly Skills:, the index and the loading line (no trailing newline)", () => {
    const rendered = renderWorkerSkillsAppendix(ONE_SKILL_CATALOG);
    expect(rendered).toBe(
      ["Skills:", `${HEADER}\n- hello — Use when saying hello politely.`, LOAD_LINE].join("\n"),
    );
    expect(rendered.endsWith("\n")).toBe(false);
    expect(rendered).not.toContain(".agents/skills");
  });

  test("skillsRepo write adds exactly one more line; read/undefined do not", () => {
    const write = renderWorkerSkillsAppendix(ONE_SKILL_CATALOG, { skillsRepo: "write" });
    const read = renderWorkerSkillsAppendix(ONE_SKILL_CATALOG, { skillsRepo: "read" });
    const base = renderWorkerSkillsAppendix(ONE_SKILL_CATALOG);
    expect(write).toBe([base, WRITE_LINE].join("\n"));
    expect(read).toBe(base);
    expect(renderWorkerSkillsAppendix(ONE_SKILL_CATALOG, { skillsRepo: "off" })).toBe(base);
  });

  test("cliBinPath and maxChars are passed through to the index", () => {
    const rendered = renderWorkerSkillsAppendix(ONE_SKILL_CATALOG, { cliBinPath: "hub-cli", maxChars: 400 });
    expect(rendered).toContain("hub-cli skill show <name>");
    expect(rendered.split("\n")[2]).toMatch(/^- hello — /); // "Skills:", index header, then the skill line
  });

  test("a cap too small for even the index header omits the whole appendix", () => {
    // No bare "Skills:" line followed by nothing: without an index there is
    // nothing to announce, so the worker appendix is byte-for-byte absent.
    expect(renderWorkerSkillsAppendix(ONE_SKILL_CATALOG, { cliBinPath: "hub-cli", maxChars: 40 })).toBe("");
  });
});

describe("composeWorkerSystemPromptAppend", () => {
  const workflowText = "Work only inside the assigned workspace.";
  const skills = renderWorkerSkillsAppendix(ONE_SKILL_CATALOG);
  const facts = "Project facts (web) — what is true about this repository in every task:\n- Release is `bun release`";

  test("no project facts and no skills keep the workflow text byte-identical", () => {
    expect(composeWorkerSystemPromptAppend(workflowText, "", "")).toBe(workflowText);
  });

  test("a non-empty skills appendix alone is joined with exactly one blank line (byte-identical to the 2-part prompt)", () => {
    expect(composeWorkerSystemPromptAppend(workflowText, "", skills)).toBe(`${workflowText}\n\n${skills}`);
  });

  test("project facts alone sit right after the workflow text", () => {
    expect(composeWorkerSystemPromptAppend(workflowText, facts, "")).toBe(`${workflowText}\n\n${facts}`);
  });

  test("the order is workflow → project facts → skills, one blank line between the parts", () => {
    expect(composeWorkerSystemPromptAppend(workflowText, facts, skills)).toBe([workflowText, facts, skills].join("\n\n"));
  });

  test("a blank-only part is skipped like an empty one", () => {
    expect(composeWorkerSystemPromptAppend(workflowText, "  \n", skills)).toBe(`${workflowText}\n\n${skills}`);
  });
});

describe("renderProfileSkillsIndex", () => {
  test("renders the profile tier of a temp home; empty home and disabled skills yield empty strings", () => {
    const home = makeTempHome();
    writeProfileSkill(home, "deploy-checklist", "Use when shipping a release to production.");
    const rendered = renderProfileSkillsIndex({ homeDir: home, config: configFor() });
    expect(rendered).toBe(`${HEADER}\n- deploy-checklist — Use when shipping a release to production.`);

    const empty = makeTempHome();
    expect(renderProfileSkillsIndex({ homeDir: empty, config: configFor() })).toBe("");

    const disabled = renderProfileSkillsIndex({ homeDir: home, config: configFor({ enabled: false }) });
    expect(disabled).toBe("");
  });

  test("only the profile tier is read: project and repo tiers are out of scope", () => {
    const home = makeTempHome();
    mkdirSync(join(home, "projects", "alpha", "skills"), { recursive: true });
    writeProfileSkill(join(home, "projects", "alpha"), "stray", "Use when the project tier leaks into the profile.");
    const config = appConfigSchema.parse({
      projects: [{ slug: "alpha", paths: [makeTempHome()] }],
    });
    expect(renderProfileSkillsIndex({ homeDir: home, config })).toBe("");
  });
});

// ---------------------------------------------------------------------------
// Chat protocol (Task 16, spec §7.3)
// ---------------------------------------------------------------------------

describe("renderChatSkillsProtocol", () => {
  test("names the loading line, skill create --name and skill patch <name> --mode append with the writing rules", () => {
    const text = renderChatSkillsProtocol();
    expect(text.startsWith("Skills protocol:")).toBe(true);
    expect(text).toContain("agy-hub skill show <name>");
    expect(text).toContain('agy-hub skill create --name <kebab-name> --description "Use when <trigger>. <what it does>." --file <path');
    expect(text).toContain("agy-hub skill patch <name> --mode append --file <path>");
    expect(text).toContain("--scope project --project <slug>");
    expect(text).toContain("Lessons, not logs");
    expect(text).toContain("no dates, task ids or incident narration");
    expect(text).toContain("No secrets");
    expect(text).toContain("Confirm in one line with the skill name");
    // Deterministic, single blank-line-free block without a trailing newline.
    expect(text).toBe(renderChatSkillsProtocol());
    expect(text.endsWith("\n")).toBe(false);
    expect(text).not.toContain("autoLearn");
  });

  test("a custom cliBinPath replaces every agy-hub mention", () => {
    const text = renderChatSkillsProtocol({ cliBinPath: "/usr/local/bin/agy-hub" });
    expect(text).not.toContain(" agy-hub ");
    expect(text).toContain("/usr/local/bin/agy-hub skill create --name <kebab-name>");
    expect(text).toContain("/usr/local/bin/agy-hub skill patch <name> --mode append");
  });
});
