// .github/workflows/release.yml (distribution spec §4.2, §4.3): a GitHub Actions
// workflow cannot run offline, so it is pinned as a contract — the trigger
// (a `v*` tag push and nothing else), `permissions: contents: write`, the five
// jobs and their order, the four matrix entries, the gate lines, the signing
// step's guard, the npm job (pack, Node, publish with provenance), the
// Homebrew tap job (download the archives, hash them, render Formula/herald.rb,
// commit and push), and where secrets may appear (those three steps only). A structural check stands
// in for a YAML parser (the tree has none): no tabs, even indentation,
// balanced `${{ }}`, one shape per step — and no `if:` that reads a secret,
// here or in ci.yml.
//
// ci.yml's other pins live in test/release-scripts.test.ts.

import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";

const repoRoot = join(import.meta.dir, "..");
const workflowPath = join(repoRoot, ".github", "workflows", "release.yml");
const workflow = readFileSync(workflowPath, "utf8");
const lines = workflow.split("\n");

/** The text of one top-level key (`on`, `permissions`, `jobs`, ...): its line and the more-indented ones that follow. */
function topLevelBlock(key: string): string {
  const start = lines.indexOf(`${key}:`);
  if (start === -1) throw new Error(`release.yml has no top-level "${key}:"`);
  let end = lines.length;
  for (let index = start + 1; index < lines.length; index++) {
    if (/^\S/.test(lines[index]!)) {
      end = index;
      break;
    }
  }
  // The block ends before the next top-level key; the blank line that follows
  // it is not part of it.
  while (end > start && lines[end - 1] === "") end--;
  return lines.slice(start, end).join("\n");
}

/** Every top-level key, in file order. */
function topLevelKeys(): string[] {
  return lines.flatMap((line) => /^([A-Za-z][A-Za-z0-9_-]*):$/.exec(line)?.slice(1) ?? []);
}

/** The text of one job: its line and the lines that follow it up to the next job. */
function jobBlock(name: string): string {
  const jobs = lines.indexOf("jobs:");
  const start = lines.indexOf(`  ${name}:`, jobs);
  if (jobs === -1 || start === -1) throw new Error(`release.yml has no job "${name}"`);
  let end = lines.length;
  for (let index = start + 1; index < lines.length; index++) {
    if (/^ {2}\S/.test(lines[index]!)) {
      end = index;
      break;
    }
  }
  return lines.slice(start, end).join("\n");
}

/** The job names under `jobs:`, in file order. */
function jobNames(): string[] {
  const jobs = lines.indexOf("jobs:");
  return lines.slice(jobs + 1).flatMap((line) => /^ {2}([A-Za-z][A-Za-z0-9_-]*):$/.exec(line)?.slice(1) ?? []);
}

/** The `steps:` entries of a job, each from its `      - ` line up to the next one. */
function stepsOf(job: string): string[] {
  const jobLines = job.split("\n");
  const starts: number[] = [];
  jobLines.forEach((line, index) => {
    if (/^ {6}- /.test(line)) starts.push(index);
  });
  return starts.map((start, index) => jobLines.slice(start, starts[index + 1] ?? jobLines.length).join("\n"));
}

/** The single step whose first line carries `name: <name>`. */
function stepNamed(job: string, name: string): string {
  const matches = stepsOf(job).filter((step) => step.split("\n")[0] === `      - name: ${name}`);
  if (matches.length !== 1) throw new Error(`expected exactly one step named "${name}", found ${matches.length}`);
  return matches[0]!;
}

/** The tap job's checkout of the tap repository: the one step that starts with those lines. */
function tapCheckoutStep(): string {
  const matches = stepsOf(jobBlock("tap")).filter((step) => step.startsWith(TAP_CHECKOUT));
  if (matches.length !== 1) throw new Error(`expected exactly one checkout of the tap repository, found ${matches.length}`);
  return matches[0]!;
}

/**
 * The secrets the workflow reads, with their offsets in the file: `secrets.<NAME>`
 * in any spelling a runner would resolve (GitHub matches secret names without
 * regard to case, and `secrets["NAME"]` is the same reference).
 */
function secretReferences(text: string): { index: number; name: string }[] {
  return [...text.matchAll(/\bsecrets(?:\.([A-Za-z0-9_]+)|\[\s*["']([^"']+)["']\s*\])/gi)].map((match) => ({
    index: match.index,
    name: (match[1] ?? match[2])!,
  }));
}

interface MatrixEntry {
  runner: string;
  target: string;
  asset: string;
}

/** The `matrix.include` entries: runner, target and asset of each, in order. */
function matrixEntries(job: string): MatrixEntry[] {
  return [...job.matchAll(/- runner: ([^\n]+)\n +target: ([^\n]+)\n +asset: ([^\n]+)/g)].map((match) => ({
    runner: match[1]!.trim(),
    target: match[2]!.trim(),
    asset: match[3]!.trim(),
  }));
}

/** The four targets of spec §4.2: one native GitHub runner per Bun target. */
const MATRIX: MatrixEntry[] = [
  { runner: "macos-15", target: "bun-darwin-arm64", asset: "darwin-arm64" },
  { runner: "macos-15-intel", target: "bun-darwin-x64", asset: "darwin-x64" },
  { runner: "ubuntu-latest", target: "bun-linux-x64", asset: "linux-x64" },
  { runner: "ubuntu-24.04-arm", target: "bun-linux-arm64", asset: "linux-arm64" },
];

/** The release archive of every asset: a zip on macOS, a tarball on Linux. */
const ARCHIVES = [
  "herald-darwin-arm64.zip",
  "herald-darwin-x64.zip",
  "herald-linux-x64.tar.gz",
  "herald-linux-arm64.tar.gz",
];

/** The six optional Apple secrets of spec §4.2, by their exact names. */
const APPLE_SECRETS = [
  "APPLE_CERTIFICATE_BASE64",
  "APPLE_CERTIFICATE_PASSWORD",
  "APPLE_SIGNING_IDENTITY",
  "APPLE_TEAM_ID",
  "APPLE_ID",
  "APPLE_APP_SPECIFIC_PASSWORD",
];

const SIGNING_STEP_NAME = "Sign and notarize the macOS archives (only when the Apple secrets are configured)";

/**
 * The signing step's guard, the first line of its script. A step `if:` cannot
 * make this decision: GitHub's context availability lists for a step condition
 * `github, needs, strategy, matrix, job, runner, env, vars, steps, inputs` —
 * no `secrets` — and says "the listed contexts are only available for the given
 * workflow key, and may not be used anywhere else". A workflow whose `if:` reads
 * a secret is refused as a workflow file issue before any job starts. Inside
 * the script the certificate is an environment variable: empty, the step
 * prints its line and leaves with 0, so the job goes on and publishes the
 * macOS archives as built.
 */
const SIGNING_GUARD =
  '[ -n "$APPLE_CERTIFICATE_BASE64" ] || { echo "Apple secrets not configured — the macOS archives are published as built"; exit 0; }';
const SIGNING_GUARD_NOTE = "Apple secrets not configured — the macOS archives are published as built";
const DARWIN_SIGNING_GUARD =
  '[ "$(uname -s)" = "Darwin" ] || { echo "error: Apple signing secrets are configured, so the release job requires a macOS runner (switch runs-on to macos-15)" >&2; exit 1; }';

/** A job or step condition: the `if:` key, at any indentation, alone on its line or first in a `- ` item. */
const IF_LINE = /^\s*(?:-\s*)?if:/;

/** `text` as a regular expression matching a line that holds exactly `text` (any indentation). */
const literal = (text: string): RegExp => new RegExp(`^ *${text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}$`);

/** The npm job (distribution spec §4.3): its pack step, its publish step and the one secret that step reads. */
const NPM_PACK_STEP_NAME = "Pack the tarball (its file list is printed)";
const NPM_PUBLISH_STEP_NAME = "Publish to npm (with provenance)";
const NPM_TOKEN_SECRET = "NPM_TOKEN";
const NPM_TOKEN_ENV = "          NODE_AUTH_TOKEN: ${{ secrets." + NPM_TOKEN_SECRET + " }}";

/**
 * The npm job's own permissions: the provenance signature is made with the
 * OIDC token of the run (`id-token: write`), and a job-level block replaces the
 * workflow-level one — so the checkout's `contents: read` is spelled out too.
 */
const NPM_PERMISSIONS = ["    permissions:", "      contents: read", "      id-token: write"].join("\n");

/** The npm job's steps, by their first line, in order. */
const NPM_STEPS = [
  "      - uses: actions/checkout@v7",
  "      - uses: oven-sh/setup-bun@v2",
  "      - run: bun install --frozen-lockfile",
  `      - name: ${NPM_PACK_STEP_NAME}`,
  "      - uses: actions/setup-node@v7",
  `      - name: ${NPM_PUBLISH_STEP_NAME}`,
];

/**
 * The Homebrew tap job (distribution spec §4.5): after the Release exists its
 * four archives are hashed into the tap's Formula/herald.rb, which is committed
 * to the tap repository under the tap token.
 */
const TAP_DOWNLOAD_STEP_NAME = "Download the release archives";
const TAP_RENDER_STEP_NAME = "Render Formula/herald.rb";
const TAP_PUSH_STEP_NAME = "Commit and push the formula";
const TAP_REPOSITORY = "domovikfuture/homebrew-tap";
const TAP_TOKEN_SECRET = "HOMEBREW_TAP_TOKEN";
const TAP_TOKEN_LINE = "          token: ${{ secrets." + TAP_TOKEN_SECRET + " }}";

/** The job's checkout of the tap repository: its seven lines exactly (it has no `name`). */
const TAP_CHECKOUT = [
  "      - uses: actions/checkout@v7",
  "        id: tap",
  "        with:",
  `          repository: ${TAP_REPOSITORY}`,
  TAP_TOKEN_LINE,
  "          path: tap",
].join("\n");

/** The commit identity of the tap job: GitHub's Actions bot, so the tap's history shows who pushed. */
const TAP_COMMIT_NAME = '          git config user.name "github-actions[bot]"';
const TAP_COMMIT_EMAIL = '          git config user.email "41898282+github-actions[bot]@users.noreply.github.com"';

/** The tap job's steps, by their first line, in order. */
const TAP_STEPS = [
  "      - uses: actions/checkout@v7",
  "      - uses: oven-sh/setup-bun@v2",
  `      - name: ${TAP_DOWNLOAD_STEP_NAME}`,
  "      - uses: actions/checkout@v7",
  `      - name: ${TAP_RENDER_STEP_NAME}`,
  `      - name: ${TAP_PUSH_STEP_NAME}`,
];

describe("release.yml — structure (the YAML parses)", () => {
  test("exists, uses spaces only, indents by two, closes every expression and has each top-level key and job once", () => {
    expect(workflow.endsWith("\n")).toBe(true);
    expect(workflow).not.toContain("\t");
    for (const line of lines) {
      const indent = /^ */.exec(line)![0].length;
      expect(indent % 2).toBe(0);
      const opens = (line.match(/\$\{\{/g) ?? []).length;
      expect((line.match(/\}\}/g) ?? []).length).toBe(opens);
    }
    const keys = topLevelKeys();
    expect(new Set(keys).size).toBe(keys.length);
    for (const key of ["on", "permissions", "jobs"]) expect(keys).toContain(key);
    for (const key of keys) expect(["name", "on", "permissions", "defaults", "jobs"]).toContain(key);

    const names = jobNames();
    expect(new Set(names).size).toBe(names.length);
    for (const name of names) {
      for (const step of stepsOf(jobBlock(name))) {
        expect(/^ {6}- (uses|name|run): /.test(step)).toBe(true);
      }
    }
  });

  test("runs its steps with bash -eo pipefail", () => {
    expect(topLevelBlock("defaults")).toBe("defaults:\n  run:\n    shell: bash");
  });
});

describe("release.yml — trigger and permissions", () => {
  test("triggers on a `v*` tag push and on nothing else (no branch push, pull request, schedule or manual run)", () => {
    expect(topLevelBlock("on")).toBe(['on:', "  push:", "    tags:", '      - "v*"'].join("\n"));
    for (const other of ["pull_request", "workflow_dispatch", "schedule", "workflow_run", "branches"]) {
      expect(workflow).not.toContain(other);
    }
  });

  test("asks for contents: write — the one permission `gh release create` needs", () => {
    expect(topLevelBlock("permissions")).toBe("permissions:\n  contents: write");
    expect(workflow.match(/^permissions:/gm)?.length).toBe(1);
  });
});

describe("release.yml — jobs", () => {
  test("exactly gates, build, release, npm and tap, in that order", () => {
    expect(jobNames()).toEqual(["gates", "build", "release", "npm", "tap"]);
  });

  test("gates: ubuntu-latest, the tag check first, then the ci.yml steps in order, and no secret", () => {
    const gates = jobBlock("gates");
    expect(gates).toContain("    runs-on: ubuntu-latest\n");
    const steps = stepsOf(gates);
    expect(steps.map((step) => step.split("\n")[0])).toEqual([
      "      - uses: actions/checkout@v7",
      "      - name: The tag names the package.json version",
      "      - uses: oven-sh/setup-bun@v2",
      "      - run: bun install --frozen-lockfile",
      "      - run: bun test",
      "      - run: bun x tsc --noEmit",
      "      - run: bun x tsc --noEmit --noUnusedLocals --noUnusedParameters",
    ]);
    expect(steps[1]).toContain('run: test "${GITHUB_REF_NAME}" = "v$(jq -r .version package.json)"');
    expect(secretReferences(gates)).toEqual([]);
  });

  test("build: needs gates; four matrix entries, one native runner per target", () => {
    const build = jobBlock("build");
    expect(build).toContain("    needs: gates\n");
    expect(matrixEntries(build)).toEqual(MATRIX);
    expect(build).toContain("    runs-on: ${{ matrix.runner }}\n");
    // Every entry points at the runner-images list, for the day a label is retired.
    expect(build).toContain("https://github.com/actions/runner-images");
  });

  test("build: build-binary.sh --target into herald-<asset>/, the --version smoke test, the archive, upload-artifact@v4", () => {
    const build = jobBlock("build");
    const buildStep = stepsOf(build).find((step) => step.startsWith("      - name: Build herald-"));
    expect(buildStep).toBeDefined();
    expect(buildStep).toContain('scripts/build-binary.sh --target "${{ matrix.target }}" --out "herald-${{ matrix.asset }}"');

    const smoke = stepNamed(build, "Smoke test (the binary answers --version where it runs natively)");
    // The runner's CPU word is normalised (Linux says aarch64, macOS arm64)
    // and compared with the target's: on a runner of another CPU the step
    // leaves with 0; on a native one — all four entries — the binary must run.
    expect(smoke).toContain('machine="$(uname -m)"');
    expect(smoke).toContain("aarch64) machine=arm64 ;;");
    expect(smoke).toContain("*-arm64) expected=arm64 ;;");
    expect(smoke).toContain("*-x64) expected=x86_64 ;;");
    expect(smoke).toContain('if [ "$machine" != "$expected" ]; then');
    expect(smoke).toContain("            exit 0");
    expect(smoke).toContain('output="$(./herald-${{ matrix.asset }}/herald --version)"');
    expect(smoke).toContain('grep -F "\\"version\\":\\"$version\\""');

    // The mapping itself: for every entry the target's CPU word is what the
    // smoke step expects from a native runner of that target.
    for (const entry of MATRIX) {
      const [system, cpuWord] = entry.asset.split("-");
      expect(smoke).toContain(`*-${cpuWord}) expected=${cpuWord === "x64" ? "x86_64" : cpuWord} ;;`);
      expect(system === "darwin" || system === "linux").toBe(true);
    }

    const archive = stepNamed(build, "Archive");
    expect(archive).toContain('darwin-*) ditto -c -k --norsrc --keepParent "herald-${{ matrix.asset }}" "herald-${{ matrix.asset }}.zip" ;;');
    expect(archive).toContain('linux-*) tar -czf "herald-${{ matrix.asset }}.tar.gz" "herald-${{ matrix.asset }}" ;;');

    const upload = build.split("\n").find((line) => line === "      - uses: actions/upload-artifact@v4");
    expect(upload).toBeDefined();
    const uploadIndex = build.split("\n").indexOf(upload!);
    const withBlock = build.split("\n").slice(uploadIndex + 1, uploadIndex + 5).join("\n");
    expect(withBlock).toBe(
      ["        with:", "          name: herald-${{ matrix.asset }}", "          path: herald-${{ matrix.asset }}.*", "          if-no-files-found: error"].join("\n"),
    );
  });

  test("release: needs gates and build, runs on ubuntu-latest, downloads the archives with download-artifact@v4", () => {
    const release = jobBlock("release");
    expect(release).toContain("    needs: [gates, build]\n");
    expect(release).toContain("    runs-on: ubuntu-latest\n");
    expect(release).toContain("      - uses: actions/download-artifact@v4\n        with:\n          pattern: herald-*\n          path: dist\n          merge-multiple: true\n");
  });

  test("release: the step order — archives, signing, checksums, notes, the Release", () => {
    const release = jobBlock("release");
    const firstLines = stepsOf(release).map((step) => step.split("\n")[0]);
    expect(firstLines).toEqual([
      "      - uses: actions/checkout@v7",
      "      - uses: actions/download-artifact@v4",
      `      - name: ${SIGNING_STEP_NAME}`,
      "      - name: Checksums",
      "      - name: Release notes (the tag's CHANGELOG section)",
      "      - name: GitHub Release",
    ]);
  });

  test("release: SHA256SUMS over the four archives, the notes from release-notes.sh, one `gh release create` with the title from --subject", () => {
    const release = jobBlock("release");

    const checksums = stepNamed(release, "Checksums");
    expect(checksums).toContain("        working-directory: dist\n        run: shasum -a 256 herald-*.zip herald-*.tar.gz > SHA256SUMS");

    const notes = stepNamed(release, "Release notes (the tag's CHANGELOG section)");
    expect(notes).toContain('run: >-\n          "$GITHUB_WORKSPACE/scripts/release-notes.sh" "${GITHUB_REF_NAME#v}" > notes.md');

    const publish = stepNamed(release, "GitHub Release");
    expect(publish).toContain("          GH_TOKEN: ${{ github.token }}");
    expect(publish).toContain("gh release create \"$GITHUB_REF_NAME\" --verify-tag");
    expect(publish).toContain('--title "$("$GITHUB_WORKSPACE/scripts/release-notes.sh" --subject "${GITHUB_REF_NAME#v}")"');
    expect(publish).toContain("--notes-file notes.md herald-*.zip herald-*.tar.gz SHA256SUMS");

    // The release globs match exactly the four archives: two zips, two tarballs.
    const zipped = ARCHIVES.filter((name) => /^herald-.*\.zip$/.test(name));
    const tarred = ARCHIVES.filter((name) => /^herald-.*\.tar\.gz$/.test(name));
    expect([zipped.length, tarred.length]).toEqual([2, 2]);
    expect(zipped.concat(tarred).sort()).toEqual([...ARCHIVES].sort());
    expect(ARCHIVES).toEqual(MATRIX.map((entry) => `herald-${entry.asset}.${entry.asset.startsWith("darwin-") ? "zip" : "tar.gz"}`));

    // Nothing else in the workflow publishes: one `gh release create`, one
    // `npm publish` — the npm job's publish step — and one `git push` — the
    // tap job's push to the Homebrew tap repository (both pinned below).
    expect(workflow.match(/gh release create/g)?.length).toBe(1);
    expect(workflow.match(/npm publish/g)?.length).toBe(1);
    expect(stepNamed(jobBlock("npm"), NPM_PUBLISH_STEP_NAME)).toContain("npm publish --access public --provenance");
    expect(workflow.match(/git push/g)?.length).toBe(1);
    expect(stepNamed(jobBlock("tap"), TAP_PUSH_STEP_NAME)).toContain('git push origin "HEAD:$TAP_REF"');
    for (const forbidden of ["gh release delete", "git tag", "push --force", "push -f"]) {
      expect(workflow).not.toContain(forbidden);
    }
  });

  test("npm: needs gates only (it runs beside `release`) on ubuntu-latest; checkout, Bun, install, pack, Node, publish — in that order", () => {
    const npm = jobBlock("npm");
    expect(npm).toContain("    needs: gates\n");
    expect(npm).toContain("    runs-on: ubuntu-latest\n");
    const steps = stepsOf(npm);
    expect(steps.map((step) => step.split("\n")[0])).toEqual(NPM_STEPS);
    expect(steps[2]).toBe("      - run: bun install --frozen-lockfile");

    // The packer of the tarball pin in test/package-json.test.ts: the file
    // list of the `files` whitelist is printed into the log of the release.
    expect(steps[3]).toContain("        run: bun pm pack\n");
  });

  test("npm: setup-node with Node 24 and the npm registry (it writes the .npmrc that reads NODE_AUTH_TOKEN); `npm publish --access public --provenance`", () => {
    const npm = jobBlock("npm");
    const npmLines = npm.split("\n");
    const setupIndex = npmLines.indexOf("      - uses: actions/setup-node@v7");
    expect(setupIndex).toBeGreaterThan(0);
    expect(npmLines.slice(setupIndex + 1, setupIndex + 4).join("\n")).toBe(
      ["        with:", "          node-version: 24", "          registry-url: https://registry.npmjs.org"].join("\n"),
    );

    const publish = stepNamed(npm, NPM_PUBLISH_STEP_NAME);
    expect(publish).toContain(`${NPM_TOKEN_ENV}\n`);
    expect(publish).toContain("        run: npm publish --access public --provenance\n");
    // The token is scoped to the publish step: no other step of the job gets it.
    expect(stepsOf(npm).filter((step) => step.includes("NODE_AUTH_TOKEN"))).toEqual([publish]);
  });

  test("npm: grants `id-token: write` for the provenance signature and `contents: read` for its checkout — one of the two jobs with its own permissions", () => {
    expect(jobBlock("npm")).toContain(`${NPM_PERMISSIONS}\n`);
    // A job-level block replaces the workflow-level one, so it is spelled out
    // for the one job that needs the OIDC token — and for the tap job, which
    // narrows the run token down to `contents: read` (pinned in its block).
    expect(jobNames().filter((name) => jobBlock(name).includes("\n    permissions:"))).toEqual(["npm", "tap"]);
    expect(topLevelBlock("permissions")).toBe("permissions:\n  contents: write");
  });
});

describe("release.yml — signing and secrets", () => {
  test("the signing step reads exactly the six Apple secrets through its env and carries no `if:` — a step condition has no secrets context", () => {
    const signing = stepNamed(jobBlock("release"), SIGNING_STEP_NAME);
    expect(signing).not.toMatch(/^ {8}if: /m);

    const referenced = secretReferences(workflow).map((reference) => reference.name).sort();
    expect(referenced).toEqual([...APPLE_SECRETS, NPM_TOKEN_SECRET, TAP_TOKEN_SECRET].sort());

    const envBlock = signing.split("\n").slice(1, 8).join("\n");
    expect(envBlock).toBe(
      ["        env:", ...APPLE_SECRETS.map((name) => "          " + name + ": ${{ secrets." + name + " }}")].join("\n"),
    );
  });

  test("the signing step: a temporary keychain, the p12 import, codesign with the hardened runtime, notarytool --wait", () => {
    const signing = stepNamed(jobBlock("release"), SIGNING_STEP_NAME);
    for (const line of [
      'trap restore EXIT',
      'security create-keychain -p "$password" "$keychain"',
      'security unlock-keychain -p "$password" "$keychain"',
      'security list-keychains -d user -s "$keychain" $before',
      'security delete-keychain "$keychain" >/dev/null 2>&1 || true',
      'security list-keychains -d user -s $before >/dev/null 2>&1 || true',
      'security import "$certificate" -k "$keychain" -P "$APPLE_CERTIFICATE_PASSWORD" -T /usr/bin/codesign',
      'codesign --force --options runtime --timestamp --sign "$APPLE_SIGNING_IDENTITY" "$dir/herald"',
      'codesign --verify --strict "$dir/herald"',
      'ditto -c -k --norsrc --keepParent "$dir" "$archive"',
      'xcrun notarytool submit "$archive" --wait \\\n',
      '--apple-id "$APPLE_ID" --password "$APPLE_APP_SPECIFIC_PASSWORD" --team-id "$APPLE_TEAM_ID"',
    ]) {
      expect(signing).toContain(`${line}`);
    }
    // Every macOS archive goes through the same loop.
    expect(signing).toContain("for archive in dist/herald-darwin-*.zip; do");
  });

  test("secret names appear in their steps only — the Apple secrets in the signing step, the npm token in the publish step, the tap token in the tap checkout; never in another step, job or comment", () => {
    const blocks = [
      stepNamed(jobBlock("release"), SIGNING_STEP_NAME),
      stepNamed(jobBlock("npm"), NPM_PUBLISH_STEP_NAME),
      tapCheckoutStep(),
    ].map((step) => {
      const start = workflow.indexOf(step);
      expect(start).toBeGreaterThan(0);
      return { start, end: start + step.length, text: step };
    });
    const inside = (index: number) => blocks.some(({ start, end }) => start <= index && index < end);

    // Every reference to the secrets context — dotted or bracketed, any case —
    // and every APPLE_, NPM_TOKEN or HOMEBREW_TAP_TOKEN name, wherever it sits
    // in the file: inside one of the three steps.
    const occurrences = [...workflow.matchAll(/\bsecrets[.[]|APPLE_[A-Z0-9_]+|NPM_TOKEN|HOMEBREW_TAP_TOKEN/gi)];
    expect(occurrences.length).toBeGreaterThan(7);
    for (const occurrence of occurrences) expect(inside(occurrence.index)).toBe(true);

    // Each step reads exactly its own secrets, and the npm token's and the tap
    // token's names are written once each in the file: in their step's one
    // reference to them.
    const namesIn = (step: string) => secretReferences(step).map((reference) => reference.name);
    expect(namesIn(blocks[0]!.text).sort()).toEqual([...APPLE_SECRETS].sort());
    expect(namesIn(blocks[1]!.text)).toEqual([NPM_TOKEN_SECRET]);
    expect(namesIn(blocks[2]!.text)).toEqual([TAP_TOKEN_SECRET]);
    expect(workflow.match(/NPM_TOKEN/g)).toEqual([NPM_TOKEN_SECRET]);
    expect(workflow.match(/HOMEBREW_TAP_TOKEN/g)).toEqual([TAP_TOKEN_SECRET]);

    // The pins above are only as good as this: each block is the step it
    // claims to be.
    expect(inside(workflow.indexOf(SIGNING_GUARD))).toBe(true);
    expect(inside(workflow.indexOf(NPM_TOKEN_ENV))).toBe(true);
    expect(inside(workflow.indexOf(TAP_TOKEN_LINE))).toBe(true);
  });

  test("the npm token is never echoed: it reaches npm through NODE_AUTH_TOKEN only, and no step of the npm job traces or prints anything", () => {
    const npm = jobBlock("npm");
    const code = npm.split("\n").filter((line) => !/^\s*#/.test(line));
    expect(code.join("\n")).not.toMatch(/\bset -[a-z]*x/);
    // The one line that names the token variable is the publish step's env line.
    expect(code.filter((line) => line.includes("NODE_AUTH_TOKEN"))).toEqual([NPM_TOKEN_ENV]);
    // The job's run lines are the three commands it is made of: nothing else
    // runs between them — no echo, printf, cat, env or printenv.
    const commands = code.flatMap((line) => {
      const command = /^ {6}- run: (.+)$|^ {8}run: (.+)$/.exec(line);
      return command ? [command[1] ?? command[2]] : [];
    });
    expect(commands).toEqual(["bun install --frozen-lockfile", "bun pm pack", "npm publish --access public --provenance"]);
    // (`env:` is the key that hands the token over; a command named env is not allowed.)
    expect(code.filter((line) => /\b(echo|printf|cat|printenv|tee)\b|\benv(?!:)/.test(line))).toEqual([]);
  });

  test("no secret is echoed: no `set -x`, and a secret value reaches only the tools that need it", () => {
    const signing = stepNamed(jobBlock("release"), SIGNING_STEP_NAME);
    const code = signing.split("\n").filter((line) => !/^\s*#/.test(line));
    expect(code.join("\n")).not.toMatch(/\bset -[a-z]*x/);

    // The commands a secret value may appear in: the import, the signature,
    // the notarization, the one printf (which decodes the certificate into a
    // file — its output never reaches the log) and the guard, which tests the
    // certificate for emptiness and prints a fixed line.
    const allowed = [
      /^ *security import "\$certificate" -k "\$keychain" -P "\$APPLE_CERTIFICATE_PASSWORD" -T \/usr\/bin\/codesign$/,
      /^ *codesign --force --options runtime --timestamp --sign "\$APPLE_SIGNING_IDENTITY" "\$dir\/herald"$/,
      /^ *--apple-id "\$APPLE_ID" --password "\$APPLE_APP_SPECIFIC_PASSWORD" --team-id "\$APPLE_TEAM_ID"$/,
      /^ *printf '%s' "\$APPLE_CERTIFICATE_BASE64" \| base64 --decode > "\$certificate"$/,
      literal(SIGNING_GUARD),
    ];
    const usesSecret = code.filter((line) => /\$APPLE_/.test(line));
    expect(usesSecret.length).toBe(5);
    for (const line of usesSecret) {
      expect(allowed.some((pattern) => pattern.test(line))).toBe(true);
    }

    // The password of the temporary keychain is generated, not a secret, and
    // is never printed either.
    expect(signing).toContain('password="$(uuidgen)"');
    for (const line of code) {
      if (usesSecret.includes(line)) continue;
      expect(/^(echo|printf) .*\$(password|APPLE_)/.test(line.trim())).toBe(false);
    }
  });

  test("without the secrets the release is still published: no step is conditional, and the signing step's guard leaves with 0 before anything else runs", () => {
    // No `if:` anywhere in the workflow. The npm job is unconditional on
    // purpose: without the npm token the publish step fails, the GitHub
    // Release exists, and the job is re-run alone (distribution spec §7). The
    // signing step decides inside its script.
    expect(lines.filter((line) => IF_LINE.test(line))).toEqual([]);

    const signing = stepNamed(jobBlock("release"), SIGNING_STEP_NAME);
    const script = signing.slice(signing.indexOf("        run: |\n") + "        run: |\n".length);
    const code = script.split("\n").filter((line) => !/^\s*(#|$)/.test(line));
    expect(code[0]).toBe(`          ${SIGNING_GUARD}`);
    expect(code[1]).toBe(`          ${DARWIN_SIGNING_GUARD}`);

    // The guard as the workflow runs it (`defaults.run.shell: bash` is
    // `bash --noprofile --norc -eo pipefail`): without the certificate it
    // prints its line and leaves with 0 — nothing after it runs, and the step
    // is a success, so the checksums and the Release follow; with the
    // certificate the script goes on.
    const guard = code[0]!.trim();
    for (const [certificate, outcome] of [
      ["", { printed: SIGNING_GUARD_NOTE, goesOn: false }],
      ["certificate", { printed: "", goesOn: true }],
    ] as const) {
      const run = Bun.spawnSync(["bash", "--noprofile", "--norc", "-eo", "pipefail", "-c", `${guard}\necho after the guard`], {
        env: { ...process.env, APPLE_CERTIFICATE_BASE64: certificate },
        stdout: "pipe",
        stderr: "pipe",
      });
      expect(run.exitCode).toBe(0);
      expect(run.stderr.toString()).toBe("");
      expect(run.stdout.toString()).toBe(
        (outcome.printed ? `${outcome.printed}\n` : "") + (outcome.goesOn ? "after the guard\n" : ""),
      );
    }
  });
});

describe("release.yml and ci.yml — no condition reads the secrets context", () => {
  // GitHub's rule (Contexts reference › Context availability): a job's `if:`
  // gets `github, needs, vars, inputs` and a step's `if:` gets `github, needs,
  // strategy, matrix, job, runner, env, vars, steps, inputs` — "the listed
  // contexts are only available for the given workflow key, and may not be
  // used anywhere else", and the `secrets` context is not listed for either. A
  // workflow that reads a secret there anyway is refused as a workflow file
  // issue on every push: no job starts and no message names the line. A secret
  // reaches a step through its `env:` and the script decides.
  test("no `if:` of either workflow references a secret, in any spelling — and the check sees the rejected form", () => {
    // The condition release.yml carried while GitHub refused its every push:
    // the key is recognised and its one reference is found.
    const rejected = "if: ${{ secrets.APPLE_CERTIFICATE_BASE64 != '' }}";
    expect(IF_LINE.test(rejected)).toBe(true);
    expect(secretReferences(rejected).map((reference) => reference.name)).toEqual([APPLE_SECRETS[0]]);
    expect(rejected).toMatch(/\bsecrets[.[]/i);

    for (const name of ["ci.yml", "release.yml"]) {
      const text = readFileSync(join(repoRoot, ".github", "workflows", name), "utf8");
      // Every `if:` line, comment or not: none of them names the secrets
      // context — dotted, bracketed or bare.
      const conditions = text.split("\n").filter((line) => IF_LINE.test(line));
      for (const condition of conditions) {
        expect(secretReferences(condition)).toEqual([]);
        expect(condition).not.toMatch(/\bsecrets\b/i);
      }
    }
  });
});

describe("release.yml — the Homebrew tap job", () => {
  test("tap: needs release (it hashes the archives as published, signed or not) on ubuntu-latest; checkout, Bun, download, tap checkout, render, commit and push — in that order, nothing installed", () => {
    const tap = jobBlock("tap");
    expect(tap).toContain("    needs: release\n");
    expect(tap).toContain("    runs-on: ubuntu-latest\n");
    // Least privilege: the job reads this repository (its checkout) and the
    // Release (the download) with the run token and writes nothing with it — the
    // push to the tap is authenticated by the tap token. A job-level block
    // replaces the workflow-level `contents: write`.
    expect(tap).toContain("    permissions:\n      contents: read\n");
    expect(tap).not.toContain("contents: write");
    expect(stepsOf(tap).map((step) => step.split("\n")[0])).toEqual(TAP_STEPS);
    // scripts/render-formula.ts uses Node's built-ins only: the job runs it
    // straight after Bun is set up, without `bun install`.
    expect(tap).not.toContain("bun install");
    // Unconditional on purpose: without the tap token the push fails, the
    // Release and the npm package exist, and the job is re-run alone
    // (distribution spec §7).
    expect(tap).not.toMatch(/^\s+if: /m);
  });

  test("tap: downloads the Release's archives with the run's own token, into archives/", () => {
    const download = stepNamed(jobBlock("tap"), TAP_DOWNLOAD_STEP_NAME);
    expect(download).toBe(
      `      - name: ${TAP_DOWNLOAD_STEP_NAME}\n`
        + "        env:\n"
        + "          GH_TOKEN: ${{ github.token }}\n"
        + '        run: gh release download "$GITHUB_REF_NAME" --pattern \'herald-*\' --dir archives',
    );
    // The archives are taken from the published Release — never from a local
    // build, whose macOS hashes would not be the signed ones.
    expect(stepsOf(jobBlock("tap")).some((step) => step.includes("download-artifact"))).toBe(false);
    expect(secretReferences(download)).toEqual([]);
  });

  test("tap: checks out domovikfuture/homebrew-tap with the tap token into tap/ — the token's only line in the workflow", () => {
    expect(tapCheckoutStep()).toBe(TAP_CHECKOUT);
    expect(TAP_CHECKOUT).toContain(`          repository: ${TAP_REPOSITORY}\n`);
    expect(TAP_CHECKOUT.split("\n")).toContain(TAP_TOKEN_LINE);
    expect(TAP_CHECKOUT).toContain("          path: tap");
    expect(TAP_CHECKOUT).not.toMatch(/^\s+persist-credentials:/m);
  });

  test("tap: renders Formula/herald.rb with scripts/render-formula.ts — the tag's version and the sha256 of each of the four archives", () => {
    const render = stepNamed(jobBlock("tap"), TAP_RENDER_STEP_NAME);
    expect(render).toContain('version="${GITHUB_REF_NAME#v}"\n');
    expect(render).toContain("sha256() { shasum -a 256 \"archives/$1\" | awk '{print $1}'; }\n");
    expect(render).toContain("mkdir -p tap/Formula\n");
    expect(render).toContain('bun run scripts/render-formula.ts --version "$version"');
    // One flag per archive of the Release (release.yml pins their names): each
    // carries the digest of exactly that file.
    for (const archive of ARCHIVES) {
      const asset = archive.replace(/^herald-/, "").replace(/\.(zip|tar\.gz)$/, "");
      expect(render).toContain(`--${asset} "$(sha256 ${archive})"`);
    }
    expect(render).toContain("> tap/Formula/herald.rb");
  });

  test("tap: commits `herald <version>` when the formula changed, pushes to the checked-out branch, and never echoes the token", () => {
    const push = stepNamed(jobBlock("tap"), TAP_PUSH_STEP_NAME);
    expect(push).toContain("        working-directory: tap\n");
    // The push goes back to the branch the checkout took (its `ref` output,
    // refs/heads/<default branch>), whatever the tap names it.
    expect(push).toContain("          TAP_REF: ${{ steps.tap.outputs.ref }}\n");
    expect(push).toContain('version="${GITHUB_REF_NAME#v}"\n');
    expect(push).toContain(`${TAP_COMMIT_NAME}\n`);
    expect(push).toContain(`${TAP_COMMIT_EMAIL}\n`);
    expect(push).toContain("git add Formula/herald.rb\n");
    // Idempotent: a tap that already carries this version's formula is not
    // committed again (re-running the job after a failed push succeeds).
    expect(push).toContain("if ! git diff --cached --quiet; then\n            git commit -m \"herald $version\"\n          fi\n");
    expect(push).toContain('git push origin "HEAD:$TAP_REF"\n');
    expect(workflow.match(/git commit/g)?.length).toBe(1);
    expect(workflow.match(/git push/g)?.length).toBe(1);

    // Token hygiene over the job's code (comments dropped): no `set -x`, no
    // echo/printf/cat/printenv/tee, no `env` command, and nothing reads the
    // git config the checkout stored the token in for the push.
    const code = jobBlock("tap").split("\n").filter((line) => !/^\s*#/.test(line));
    expect(code.join("\n")).not.toMatch(/\bset -[a-z]*x/);
    expect(
      code.filter((line) =>
        /\b(echo|printf|cat|printenv|tee)\b|\benv(?!:)|\.git\/config|extraheader|\bgit config( --global)? (-l|--list|--get|--get-all|--get-regexp)\b/.test(
          line,
        ),
      ),
    ).toEqual([]);
    // The job's `git config` lines set the commit identity and nothing else.
    expect(code.filter((line) => line.includes("git config"))).toEqual([TAP_COMMIT_NAME, TAP_COMMIT_EMAIL]);
    // The token is handed over in the checkout's `with:` only: no env of any
    // step carries it, and the job names it exactly once.
    expect(secretReferences(jobBlock("tap")).map((reference) => reference.name)).toEqual([TAP_TOKEN_SECRET]);
  });
});
