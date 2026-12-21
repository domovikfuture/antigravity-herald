// Skill catalog store (spec §4, §5, §6.1, §16): tier roots, SKILL.md loading
// and validation, precedence/ambiguity, disabled filtering, and repo/project
// discovery used by resolveSkill. This is a pure loader: it never throws for a
// broken filesystem (unreadable dirs are treated as missing/empty) and it
// ignores config.skills.enabled on purpose — the injection layer decides.

import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import type { AppConfig, ProjectConfig, SkillsRepoMode } from "../config";
import { parseFrontmatter } from "./frontmatter";

export type SkillScope = "profile" | "project" | "repo";

export interface SkillRecord {
  id: string;
  scope: SkillScope;
  projectSlug: string | null;
  name: string;
  description: string;
  dir: string;
  skillMd: string;
  body: string;
  files: string[];
  bytes: number;
  shadowedBy: string | null;
  disabled: boolean;
}

export type SkillProblemCode =
  | "missing_frontmatter"
  | "missing_name"
  | "bad_name"
  | "name_mismatch"
  | "bad_description"
  | "empty_body"
  | "too_large"
  | "symlink_escape"
  | "ambiguous";

export interface SkillProblem {
  id: string;
  dir: string;
  code: SkillProblemCode;
  message: string;
  fix: string;
}

export interface SkillRoot {
  scope: SkillScope;
  projectSlug: string | null;
  dir: string;
  exists: boolean;
}

export interface SkillCatalog {
  skills: SkillRecord[];
  problems: SkillProblem[];
  roots: SkillRoot[];
}

export const SKILL_NAME_RE = /^[a-z0-9][a-z0-9-]{1,48}$/;
export const SKILL_MD = "SKILL.md";
export const DESCRIPTION_MIN_CHARS = 10;
export const DESCRIPTION_MAX_CHARS = 200;

export const SCOPE_RANK: Record<SkillScope, number> = { repo: 0, project: 1, profile: 2 };

const PROBLEM_FIXES: Record<SkillProblemCode, string> = {
  missing_frontmatter: "start SKILL.md with a --- line and close the frontmatter with a second --- line",
  missing_name: "add a top-level `name:` field to the SKILL.md frontmatter",
  bad_name:
    "use a name matching /^[a-z0-9][a-z0-9-]{1,48}$/ (lowercase letters, digits and hyphens, 2-49 chars)",
  name_mismatch: "rename the skill directory to match the frontmatter name (or vice versa)",
  bad_description: "write a top-level `description:` of 10-200 characters starting with \"Use when \"",
  empty_body: "add instructions after the frontmatter (the body must not be empty)",
  too_large: "shrink the skill directory below skills.maxDirBytes (move big assets out or link them)",
  symlink_escape: "remove the symlink or move the target inside this tier's skills directory",
  ambiguous: "rename one of the same-name skills or make same-name copies byte-identical",
};

// ---------------------------------------------------------------------------
// Path + id helpers
// ---------------------------------------------------------------------------

export function profileSkillsDir(homeDir: string): string {
  return path.join(homeDir, "skills");
}

export function projectSkillsDir(homeDir: string, slug: string): string {
  return path.join(homeDir, "projects", slug, "skills");
}

export function repoSkillsDir(repoRoot: string): string {
  return path.join(repoRoot, ".agents", "skills");
}

export function skillId(scope: SkillScope, projectSlug: string | null, name: string): string {
  if (scope === "profile") return `profile/${name}`;
  if (scope === "project") return `project/${projectSlug}/${name}`;
  return `repo/${name}`;
}

export function compareSkills(a: SkillRecord, b: SkillRecord): number {
  const rank = SCOPE_RANK[a.scope] - SCOPE_RANK[b.scope];
  if (rank !== 0) return rank;
  if (a.name !== b.name) return a.name < b.name ? -1 : 1;
  if (a.id !== b.id) return a.id < b.id ? -1 : 1;
  return 0;
}

export function isSkillDisabled(skill: Pick<SkillRecord, "id" | "name">, disabled: readonly string[]): boolean {
  for (const entry of disabled) {
    const trimmed = entry.trim();
    if (trimmed.length === 0) continue;
    if (trimmed === skill.id || trimmed === skill.name) return true;
  }
  return false;
}

export function activeSkills(catalog: SkillCatalog): SkillRecord[] {
  return catalog.skills.filter((skill) => skill.shadowedBy === null && !skill.disabled);
}

// ---------------------------------------------------------------------------
// Filesystem helpers (all fall back to safe defaults instead of throwing)
// ---------------------------------------------------------------------------

function statOrNull(target: string): fs.Stats | null {
  try {
    return fs.statSync(target);
  } catch {
    return null;
  }
}

function lstatOrNull(target: string): fs.Stats | null {
  try {
    return fs.lstatSync(target);
  } catch {
    return null;
  }
}

function realpathOrNull(target: string): string | null {
  try {
    return fs.realpathSync(target);
  } catch {
    return null;
  }
}

function realIfExists(target: string): string {
  return realpathOrNull(target) ?? target;
}

function isDirectory(target: string): boolean {
  const stat = statOrNull(target);
  return stat !== null && stat.isDirectory();
}

/** Component-wise prefix test: `child` is inside (or equal to) `parent`. */
function isInside(parent: string, child: string): boolean {
  if (parent === child) return true;
  const prefix = parent.endsWith(path.sep) ? parent : parent + path.sep;
  return child.startsWith(prefix);
}

// ---------------------------------------------------------------------------
// Tier scanning
// ---------------------------------------------------------------------------

interface PrelimSkill {
  scope: SkillScope;
  projectSlug: string | null;
  dir: string;
  name: string;
  description: string;
  body: string;
  skillMd: string;
  files: string[];
  bytes: number;
}

interface WalkResult {
  files: string[];
  bytes: number;
  escaped: boolean;
}

/**
 * Walk one skill directory: byte sizes of SKILL.md + supporting files,
 * relative POSIX paths of supporting files (dot-entries excluded, root
 * SKILL.md excluded), and whether any symlink resolves outside `rootReal`.
 * A symlinked skill directory resolving inside the tier is followed through
 * its real target; nested symlinked directories are never descended into
 * (cycle safety); symlinked regular files inside the tier are followed.
 */
function walkSkillDir(dirAbs: string, rootReal: string): WalkResult {
  const files: string[] = [];
  let bytes = 0;
  let escaped = false;

  const visit = (abs: string, rel: string): void => {
    const lstat = lstatOrNull(abs);
    if (lstat === null) return;
    if (lstat.isSymbolicLink()) {
      const real = realpathOrNull(abs);
      const target = statOrNull(abs);
      if (real === null || target === null || !isInside(rootReal, real)) {
        escaped = true;
        return;
      }
      if (target.isDirectory()) {
        // Only the skill directory itself (rel === "") is followed so a
        // symlinked skill still reports real bytes and supporting files;
        // nested symlinked directories are never descended into (cycle safety).
        if (rel.length === 0) visit(real, "");
        return;
      }
      bytes += target.size;
      if (rel.length > 0 && rel !== SKILL_MD) files.push(rel);
      return;
    }
    if (lstat.isDirectory()) {
      let entries: fs.Dirent[];
      try {
        entries = fs.readdirSync(abs, { withFileTypes: true });
      } catch {
        return;
      }
      for (const entry of entries) {
        if (entry.name.startsWith(".")) continue;
        const childRel = rel.length === 0 ? entry.name : `${rel}/${entry.name}`;
        visit(path.join(abs, entry.name), childRel);
      }
      return;
    }
    if (lstat.isFile()) {
      bytes += lstat.size;
      if (rel.length > 0 && rel !== SKILL_MD) files.push(rel);
    }
  };

  visit(dirAbs, "");
  files.sort();
  return { files, bytes, escaped };
}

interface ResolvedRoot {
  scope: SkillScope;
  projectSlug: string | null;
  dir: string;
  exists: boolean;
}

function makeProblem(root: ResolvedRoot, dirName: string, entryPath: string, code: SkillProblemCode, message: string): SkillProblem {
  return { id: skillId(root.scope, root.projectSlug, dirName), dir: entryPath, code, message, fix: PROBLEM_FIXES[code] };
}

/** Scan one tier root: at most one problem per entry directory. */
function scanTierRoot(root: ResolvedRoot, maxDirBytes: number): { prelims: PrelimSkill[]; problems: SkillProblem[] } {
  const prelims: PrelimSkill[] = [];
  const problems: SkillProblem[] = [];
  let entries: fs.Dirent[];
  try {
    entries = fs.readdirSync(root.dir, { withFileTypes: true });
  } catch {
    return { prelims, problems };
  }
  const rootReal = realpathOrNull(root.dir);
  if (rootReal === null) return { prelims, problems };

  const names = entries.map((entry) => entry.name).sort();
  for (const dirName of names) {
    if (dirName.startsWith(".")) continue;
    const entryPath = path.join(root.dir, dirName);
    const lstat = lstatOrNull(entryPath);
    if (lstat === null) continue;
    if (!lstat.isDirectory() && !lstat.isSymbolicLink()) continue;
    // A symlink is a skill candidate only when it resolves to a directory;
    // a symlink to a plain file is a non-directory entry and is skipped.
    if (lstat.isSymbolicLink() && !(statOrNull(entryPath)?.isDirectory() ?? false)) continue;

    const walk = walkSkillDir(entryPath, rootReal);
    if (walk.escaped) {
      problems.push(
        makeProblem(root, dirName, entryPath, "symlink_escape", `"${dirName}" resolves outside the ${root.scope} skills directory`),
      );
      continue;
    }
    if (walk.bytes > maxDirBytes) {
      problems.push(
        makeProblem(root, dirName, entryPath, "too_large", `"${dirName}" is ${walk.bytes} bytes, above the ${maxDirBytes} byte limit`),
      );
      continue;
    }

    const skillMdPath = path.join(entryPath, SKILL_MD);
    let raw: Buffer | null;
    try {
      raw = fs.readFileSync(skillMdPath);
    } catch {
      raw = null;
    }
    if (raw === null) {
      problems.push(makeProblem(root, dirName, entryPath, "missing_frontmatter", `"${dirName}" has no readable ${SKILL_MD}`));
      continue;
    }
    const parsed = parseFrontmatter(raw.toString("utf8"));
    if (!parsed.ok) {
      problems.push(makeProblem(root, dirName, entryPath, "missing_frontmatter", `"${dirName}" has no complete --- frontmatter fence`));
      continue;
    }
    if (!parsed.name) {
      problems.push(makeProblem(root, dirName, entryPath, "missing_name", `"${dirName}" has no top-level name in its frontmatter`));
      continue;
    }
    if (!SKILL_NAME_RE.test(parsed.name)) {
      problems.push(makeProblem(root, dirName, entryPath, "bad_name", `"${parsed.name}" does not match the skill name pattern`));
      continue;
    }
    if (parsed.name !== dirName) {
      problems.push(
        makeProblem(root, dirName, entryPath, "name_mismatch", `frontmatter name "${parsed.name}" differs from directory "${dirName}"`),
      );
      continue;
    }
    const description = parsed.description;
    const descriptionLength = description?.trim().length ?? 0;
    if (description === null || descriptionLength < DESCRIPTION_MIN_CHARS || descriptionLength > DESCRIPTION_MAX_CHARS) {
      problems.push(
        makeProblem(
          root,
          dirName,
          entryPath,
          "bad_description",
          `"${dirName}" needs a description of ${DESCRIPTION_MIN_CHARS}-${DESCRIPTION_MAX_CHARS} characters`,
        ),
      );
      continue;
    }
    if (parsed.body.trim().length === 0) {
      problems.push(makeProblem(root, dirName, entryPath, "empty_body", `"${dirName}" has no instructions after the frontmatter`));
      continue;
    }

    prelims.push({
      scope: root.scope,
      projectSlug: root.projectSlug,
      dir: entryPath,
      name: parsed.name,
      description,
      body: parsed.body,
      skillMd: skillMdPath,
      files: walk.files,
      bytes: walk.bytes,
    });
  }
  return { prelims, problems };
}

/**
 * Ambiguity (per tier, after validation): same name from different
 * directories. Byte-identical SKILL.md copies collapse into the first root's
 * record; differing copies all get an `ambiguous` problem and none loads.
 */
function resolveAmbiguity(tierRoot: ResolvedRoot, prelims: PrelimSkill[]): { kept: PrelimSkill[]; problems: SkillProblem[] } {
  const byName = new Map<string, PrelimSkill[]>();
  for (const prelim of prelims) {
    const group = byName.get(prelim.name) ?? [];
    group.push(prelim);
    byName.set(prelim.name, group);
  }
  const kept: PrelimSkill[] = [];
  const problems: SkillProblem[] = [];
  for (const [name, group] of byName) {
    if (group.length === 1) {
      kept.push(group[0]!);
      continue;
    }
    const contents = group.map((prelim) => {
      try {
        return fs.readFileSync(prelim.skillMd);
      } catch {
        return null;
      }
    });
    const first = contents[0];
    const identical = first !== null && contents.every((content) => content !== null && content.equals(first));
    if (identical) {
      kept.push(group[0]!);
      continue;
    }
    for (const entry of group) {
      const others = group.filter((other) => other !== entry).map((other) => other.dir);
      problems.push(
        makeProblem(
          tierRoot,
          name,
          entry.dir,
          "ambiguous",
          `skill name "${name}" exists with different content in: ${others.join(", ")}`,
        ),
      );
    }
  }
  return { kept, problems };
}

export interface LoadSkillCatalogOptions {
  homeDir: string;
  config: AppConfig;
  project?: ProjectConfig;
  repoPath?: string | string[];
}

export function loadSkillCatalog(options: LoadSkillCatalogOptions): SkillCatalog {
  const roots: ResolvedRoot[] = [
    { scope: "profile", projectSlug: null, dir: profileSkillsDir(options.homeDir), exists: false },
  ];
  if (options.project !== undefined) {
    roots.push({
      scope: "project",
      projectSlug: options.project.slug,
      dir: projectSkillsDir(options.homeDir, options.project.slug),
      exists: false,
    });
  }
  const repoGate: SkillsRepoMode = options.project?.skillsRepo ?? "read";
  if (options.repoPath !== undefined && repoGate !== "off") {
    const repoPaths = Array.isArray(options.repoPath) ? options.repoPath : [options.repoPath];
    for (const repoRoot of repoPaths) {
      roots.push({
        scope: "repo",
        projectSlug: options.project?.slug ?? null,
        dir: repoSkillsDir(repoRoot),
        exists: false,
      });
    }
  }
  for (const root of roots) {
    root.exists = isDirectory(root.dir);
  }

  const maxDirBytes = options.config.skills.maxDirBytes;
  const skills: SkillRecord[] = [];
  const problems: SkillProblem[] = [];
  // Group roots into tiers (profile / project / repo*) — ambiguity is resolved
  // per tier across all of its roots, not per root.
  const tiers = new Map<string, ResolvedRoot[]>();
  for (const root of roots) {
    const tierKey = root.scope === "project" ? `project:${root.projectSlug}` : root.scope;
    const tier = tiers.get(tierKey) ?? [];
    tier.push(root);
    tiers.set(tierKey, tier);
  }
  for (const tier of tiers.values()) {
    const existing = tier.filter((root) => root.exists);
    if (existing.length === 0) continue;
    try {
      const prelims: PrelimSkill[] = [];
      for (const root of existing) {
        const { prelims: rootPrelims, problems: scanProblems } = scanTierRoot(root, maxDirBytes);
        problems.push(...scanProblems);
        prelims.push(...rootPrelims);
      }
      const { kept, problems: ambiguityProblems } = resolveAmbiguity(existing[0]!, prelims);
      problems.push(...ambiguityProblems);
      for (const prelim of kept) {
        skills.push({
          id: skillId(prelim.scope, prelim.projectSlug, prelim.name),
          scope: prelim.scope,
          projectSlug: prelim.projectSlug,
          name: prelim.name,
          description: prelim.description,
          dir: prelim.dir,
          skillMd: prelim.skillMd,
          body: prelim.body,
          files: prelim.files,
          bytes: prelim.bytes,
          shadowedBy: null,
          disabled: false,
        });
      }
    } catch {
      // A broken filesystem must never throw out of the loader.
    }
  }

  skills.sort(compareSkills);
  const firstByName = new Map<string, SkillRecord>();
  for (const skill of skills) {
    const first = firstByName.get(skill.name);
    if (first === undefined) {
      firstByName.set(skill.name, skill);
    } else {
      skill.shadowedBy = first.id;
    }
  }
  for (const skill of skills) {
    skill.disabled = isSkillDisabled(skill, options.config.skills.disabled);
  }
  return { skills, problems, roots };
}

// ---------------------------------------------------------------------------
// Project + repo discovery
// ---------------------------------------------------------------------------

/** First project whose paths contain `cwd` (component-wise prefix, both sides realpath'd when they exist). */
export function findProjectByPath(config: AppConfig, cwd: string): ProjectConfig | undefined {
  const cwdReal = realIfExists(path.resolve(cwd));
  for (const project of config.projects) {
    for (const projectPath of project.paths) {
      if (isInside(realIfExists(path.resolve(projectPath)), cwdReal)) return project;
    }
  }
  return undefined;
}

/**
 * Walk up from `cwd`: the first directory that has `.agents/skills`. Stop
 * (return undefined) at the first directory that has `.git` but no
 * `.agents/skills`; never go above the filesystem root or the user's home
 * directory.
 */
export function findRepoRoot(cwd: string): string | undefined {
  let dir = realIfExists(path.resolve(cwd));
  const home = realIfExists(os.homedir());
  for (;;) {
    if (isDirectory(path.join(dir, ".agents", "skills"))) return dir;
    if (fs.existsSync(path.join(dir, ".git"))) return undefined;
    if (dir === home || isInside(dir, home)) return undefined;
    const parent = path.dirname(dir);
    if (parent === dir) return undefined;
    dir = parent;
  }
}

// ---------------------------------------------------------------------------
// resolveSkill (spec §6.4, used by `skill show`)
// ---------------------------------------------------------------------------

export interface ResolveSkillOptions {
  homeDir: string;
  config: AppConfig;
  name: string;
  project?: string;
  cwd?: string;
  env?: NodeJS.ProcessEnv;
}

export function resolveSkill(options: ResolveSkillOptions): SkillRecord | undefined {
  const cwd = options.cwd ?? process.cwd();
  const env = options.env ?? process.env;

  let explicit: ProjectConfig | undefined;
  if (options.project !== undefined) {
    explicit = options.config.projects.find((project) => project.slug === options.project);
    if (explicit === undefined) return undefined;
  }
  const envSlug = env.AGY_HUB_PROJECT?.trim() ?? "";
  const envProject =
    envSlug.length > 0 ? options.config.projects.find((project) => project.slug === envSlug) : undefined;
  const tierProject = explicit ?? envProject;

  let repoPath: string | undefined;
  const repoRoot = findRepoRoot(cwd);
  if (repoRoot !== undefined) {
    const gateProject = tierProject ?? findProjectByPath(options.config, cwd);
    // With an explicit --project the repo tier is only loaded when cwd is
    // inside that project's paths.
    const cwdInsideExplicit = explicit === undefined || findProjectByPath(options.config, cwd) === explicit;
    if ((gateProject?.skillsRepo ?? "read") !== "off" && cwdInsideExplicit) {
      repoPath = repoRoot;
    }
  }

  const catalog = loadSkillCatalog({
    homeDir: options.homeDir,
    config: options.config,
    project: tierProject,
    repoPath,
  });
  return catalog.skills.find((skill) => skill.name === options.name);
}
