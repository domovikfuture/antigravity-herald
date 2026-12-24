// package.json (distribution spec): the package is published to npm as
// `antigravity-herald` from a release tag, so the metadata and the real
// tarball listing are pinned as a contract. `herald init` reads its templates
// (`examples/<name>.config.json`), workflows (`examples/workflows/`) and
// skills (`examples/skills/`) from the `examples/` directory next to `src/`,
// so a tarball without `examples/` would install a CLI whose `init` cannot
// work; the `files` whitelist keeps `test/`, `docs/`, `scripts/`, `.github/`
// and `AGENTS.md` out of what a global install downloads.
//
// Pack tool: `bun pm pack --dry-run` (not `npm pack --dry-run`). Bun is the one
// runtime the project's gates require, so the listing works offline everywhere
// `bun test` runs — CI (`oven-sh/setup-bun`), the `git archive` export of the
// release check (no `.git`) and a bare checkout — without a second toolchain
// (Node/npm) that the tests otherwise never need. It is also the same packer
// the release workflow runs right before `npm publish`, so the list pinned
// here is the list that job prints.

import { describe, expect, test } from "bun:test";
import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { join, relative, sep } from "node:path";

const repoRoot = join(import.meta.dir, "..");

const pkg = JSON.parse(readFileSync(join(repoRoot, "package.json"), "utf8")) as {
  name: string;
  version: string;
  bin: Record<string, string>;
  files?: string[];
  keywords: string[];
};

/** One file the packer would ship: its path relative to the package root, forward slashes. */
function walkRelative(dir: string): string[] {
  const found: string[] = [];
  for (const entry of readdirSync(dir)) {
    if (entry.startsWith(".")) continue; // a developer's .DS_Store is not part of the package
    const full = join(dir, entry);
    if (statSync(full).isDirectory()) found.push(...walkRelative(full));
    else found.push(relative(repoRoot, full).split(sep).join("/"));
  }
  return found;
}

/** The dry-run listing, computed once per test-file run, never at import time. */
let listingCache: { packedPaths: string[]; tarballName: string; totalFiles: number } | undefined;

function packListing(): { packedPaths: string[]; tarballName: string; totalFiles: number } {
  if (listingCache !== undefined) return listingCache;
  const run = Bun.spawnSync([process.execPath, "pm", "pack", "--dry-run"], {
    cwd: repoRoot,
    env: { ...process.env, NO_COLOR: "1" },
    stdout: "pipe",
    stderr: "pipe",
  });
  expect(run.exitCode, "bun pm pack --dry-run must exit 0").toBe(0);
  expect(run.stderr.toString(), "bun pm pack --dry-run must write nothing to stderr").toBe("");
  const stdout = run.stdout.toString();
  const packedPaths = [...stdout.matchAll(/^packed \S+ (.+)$/gm)].map((match) => match[1]!);
  const tarballName = stdout
    .split("\n")
    .find((line) => /^[^\s/]+\.tgz$/.test(line));
  expect(tarballName, "stdout must contain the <name>-<version>.tgz line").toBeString();
  const totalFiles = /^Total files: (\d+)$/m.exec(stdout)?.[1];
  expect(totalFiles, "stdout must contain the Total files: <n> line").toBeString();
  listingCache = { packedPaths, tarballName: tarballName!, totalFiles: Number(totalFiles) };
  return listingCache;
}

describe("package.json — the npm package antigravity-herald", () => {
  test("has the published name and a release-shaped version", () => {
    expect(pkg.name).toBe("antigravity-herald");
    expect(pkg.version).toMatch(/^\d+\.\d+\.\d+$/);
  });

  test("bin points at the runnable CLI", () => {
    expect(pkg.bin.herald).toBe("src/cli.ts");
    const cliPath = join(repoRoot, pkg.bin.herald);
    expect(existsSync(cliPath), `bin target ${pkg.bin.herald} must exist in the checkout`).toBe(true);
    expect(readFileSync(cliPath, "utf8").split("\n")[0]).toBe("#!/usr/bin/env bun");
    expect(packListing().packedPaths).toContain(pkg.bin.herald);
  });

  test("files whitelist ships exactly what a global install needs", () => {
    expect(Array.isArray(pkg.files)).toBe(true);
    const files = pkg.files ?? [];
    // Exactly these five: a global install needs nothing else, and an entry
    // added later is a deliberate edit of this list — tests, docs, scripts,
    // .github and AGENTS.md never ship.
    const required = ["src", "examples", "README.md", "LICENSE", "CHANGELOG.md"];
    expect([...files].sort(), "files is exactly the five shipped entries").toEqual([...required].sort());
    for (const entry of ["test", "docs", "scripts", ".github", "AGENTS.md"]) {
      expect(files, `files must not contain "${entry}"`).not.toContain(entry);
    }
    expect(new Set(files).size, "files must have no duplicate entry").toBe(files.length);
    for (const entry of files) {
      expect(existsSync(join(repoRoot, entry)), `files entry "${entry}" must exist in the checkout`).toBe(true);
    }
  });

  test("repository names the public repository the README clones from — npm provenance refuses a package without it", () => {
    const repository = (pkg as { repository?: { type?: string; url?: string } }).repository;
    const cloneUrl = /^git clone (\S+)$/m.exec(readFileSync(join(repoRoot, "README.md"), "utf8"))?.[1];
    expect(cloneUrl, "README Install names the clone URL").toBeString();
    expect(repository).toEqual({ type: "git", url: cloneUrl });
  });

  test("keywords cover what users search for, without duplicates", () => {
    for (const keyword of ["antigravity", "agy", "hermes", "kanban"]) {
      expect(pkg.keywords).toContain(keyword);
    }
    expect(new Set(pkg.keywords).size).toBe(pkg.keywords.length);
  });

  test("the tarball lists only whitelisted files", () => {
    const { packedPaths } = packListing();
    const files = pkg.files ?? [];
    const allowedFiles = new Set<string>(["package.json"]);
    const allowedPrefixes: string[] = [];
    for (const entry of files) {
      if (statSync(join(repoRoot, entry)).isDirectory()) allowedPrefixes.push(`${entry}/`);
      else allowedFiles.add(entry);
    }
    const isAllowed = (path: string): boolean =>
      allowedFiles.has(path) || allowedPrefixes.some((prefix) => path.startsWith(prefix));
    const leaked = packedPaths.filter((path) => !isAllowed(path));
    expect(leaked, "every packed path must be allowed by the files whitelist (plus package.json)").toEqual([]);
    for (const prefix of ["test/", "docs/", "scripts/", ".github/"]) {
      const offenders = packedPaths.filter((path) => path.startsWith(prefix));
      expect(offenders, `the package must not ship anything under ${prefix}`).toEqual([]);
    }
    expect(packedPaths, "the package must not ship AGENTS.md").not.toContain("AGENTS.md");
  });

  test("the tarball carries every file under src/ and examples/", () => {
    const { packedPaths } = packListing();
    const shipped = new Set(packedPaths);
    for (const path of [...walkRelative(join(repoRoot, "src")), ...walkRelative(join(repoRoot, "examples"))]) {
      expect(shipped.has(path), `${path} exists in the checkout but is not packed`).toBe(true);
    }
    expect(packedPaths, "herald init reads examples/personal-direct.config.json as a template").toContain(
      "examples/personal-direct.config.json",
    );
    expect(
      packedPaths.some((path) => path.startsWith("examples/workflows/")),
      "herald init reads its workflows from examples/workflows/",
    ).toBe(true);
    expect(
      packedPaths.some((path) => path.startsWith("examples/skills/")),
      "herald init reads its skills from examples/skills/",
    ).toBe(true);
  });

  test("the listing is read whole", () => {
    const { packedPaths, tarballName, totalFiles } = packListing();
    expect(packedPaths.length, "every packed line is accounted for").toBe(totalFiles);
    expect(tarballName).toBe(`antigravity-herald-${pkg.version}.tgz`);
  });
});
