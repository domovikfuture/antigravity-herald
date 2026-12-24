# Plan — herald distribution (2026-12-21)

Spec: `docs/superpowers/specs/2026-12-21-herald-distribution-design.md`. Five cards,
sequential (43 → 44 → 45 → 46 → 47). Every card: TDD, gates `bun test && bun x tsc
--noEmit` (+ `--noUnusedLocals --noUnusedParameters`), no `.skip/.only/.todo`, hygiene
clean (no personal names, emails, machine paths; the public account name is allowed),
ONE GLM judge round, merge `--no-ff` into local `main`, gates on `main`, worktree and
branch removed. No card publishes, tags or bumps the version. Shell scripts stay bash 3.2
compatible under `set -euo pipefail`; the hygiene test must keep passing inside a
`git archive` export (`bun run release:check --ref <branch>` before the merge on cards
that touch `scripts/`, `release.yml` or `package.json`).

## Global constraints

- The private history is never pushed; `scripts/publish-snapshot.sh` stays the only code
  that pushes to the public remote and stays remote-agnostic (no `gh` inside it).
- `ci.yml` stays secret-free; secrets live only in `release.yml` and only in the steps
  the spec names.
- Every new CLI flag/line changes README and the help pins in the same commit.

## Task 43 — standalone executable: `isStandalone`, `examplesDir`, `ServiceCommand`, `scripts/build-binary.sh`

Files: `src/paths.ts` (new), `src/service/command.ts` (new), `src/service/launchd.ts`,
`src/cli.ts` (`init` loaders, `service print`), `scripts/build-binary.sh` (new),
`test/paths*.test.ts`, `test/service-command*.test.ts`, `test/launchd*.test.ts` (unchanged
for the source path), `test/cli*.test.ts`, README (*Install* → "prebuilt archive"
paragraph; *Service* → `print`), CHANGELOG.

1. RED: `detectStandalone("/x/bin/bun")` → false, `("/x/herald")` → true;
   `resolveExamplesDir` for the five cases of spec §4.1 (source, standalone `examples/`,
   Homebrew `share/herald/examples`, `HERALD_EXAMPLES_DIR`, none → error naming both).
2. RED: `serviceCommandFor` source vs standalone; `renderLaunchdPlist` with `command` uses
   it; without `command` the plist is byte-identical to today (pin).
3. RED: `service print [--init launchd]` prints the plist and writes nothing (find-diff of
   the home); `init --template` resolves `examples/` through `examplesDir()` (a fixture
   `HERALD_EXAMPLES_DIR` with one template works; the default still finds the repo's).
4. GREEN: implement; add `scripts/build-binary.sh` (prints the file list; `--target`,
   `--out`); `package.json` script `"build:binary": "scripts/build-binary.sh"`.
5. Spike verification on this Mac (record in the handoff, verbatim outputs): build native;
   `./herald --version`; `./herald init --home <tmp> --template personal-direct
   --non-interactive` from a copy of only the built files; `./herald doctor --home <tmp>`
   → 0 failed and `hub.db` exists; `./herald service print` shows the binary as
   `ProgramArguments`. If `bun:sqlite` or the bundled deps fail inside the executable,
   stop after the helpers, write `standalone: false` with the error in the handoff — Tasks
   44/47 read it.
6. README + CHANGELOG. Gates, judge, merge.

Handoff: `standalone: true|false`, the build command and size per target, the exact
`examplesDir` resolution rules, the `ServiceCommand` shape.

## Task 44 — `.github/workflows/release.yml` + `scripts/release-notes.sh`

Files: `.github/workflows/release.yml` (new), `scripts/release-notes.sh` (new),
`test/release-notes.test.ts` (new), `test/ci*.test.ts` or the existing workflow pin test,
README (*Publishing a release* → the automatic release; *Install* → Gatekeeper note when
unsigned), CHANGELOG.

1. RED: `release-notes.sh --subject 0.1.0` → `herald 0.1.0 — First public release.` (after
   the rename; use the real CHANGELOG), `<version>` → the section body (lead + `###`
   groups, up to the next `## [`), unknown version → exit 1; CRLF fixture; `--help` exit 0.
2. RED (workflow pins): the file triggers only on `v*` tags; `permissions: contents: write`;
   jobs `gates`, `build` (four matrix entries), `release`; the signing step carries
   `if: ${{ secrets.APPLE_CERTIFICATE_BASE64 != '' }}`; `ci.yml` unchanged (no secrets).
3. GREEN: write the workflow per spec §4.2 (use `gh release create`, `actions/upload/
   download-artifact@v4`; runner labels per spec with a comment pointing at runner-images).
4. README + CHANGELOG. `bun run release:check --ref <branch>`, gates, judge, merge.

Handoff: the job names, the secret names, the asset names, the signing step's condition.

## Task 45 — npm package `antigravity-herald`

Files: `package.json` (`name`, `bin`, `files`, `keywords`), `bun.lock` (regenerated),
`.github/workflows/release.yml` (`npm` job), `src/cli.ts` (shebang check only), README
(*Install* → npm; *Publishing a release* → npm is automatic; *Maintainers* → manual
fallback), `test/package*.test.ts` (new), the help/README pins, CHANGELOG.

1. RED: `package.json` `name` = `antigravity-herald`, `bin.herald` = `src/cli.ts` with a
   `bun` shebang, `files` ⊇ `src`, `examples`, README, LICENSE, CHANGELOG and ∌ `test`,
   `docs`, `scripts`; `keywords` contains `antigravity`, `agy`, `hermes`, `kanban`.
2. RED: `bun pm pack --dry-run` (or `npm pack --dry-run`) from the checkout lists only
   files inside `files` (+ `package.json`); the tarball would contain `examples/` (so `init`
   works from a global install).
3. RED (workflow pin): the `npm` job needs `gates`, uses `actions/setup-node` with the
   registry URL, `npm publish --access public --provenance`, `NODE_AUTH_TOKEN` from
   `secrets.NPM_TOKEN`, and never prints the token.
4. GREEN. README + CHANGELOG. `bun install` to refresh `bun.lock`; gates, judge, merge.

## Task 46 — Linux systemd user unit

Files: `src/service/systemd.ts` (new), `src/service/command.ts` (reuse), `src/cli.ts`
(`service … --init`, `service print`), `src/doctor.ts`, `test/systemd*.test.ts` (new,
fake `systemctl` on `PATH`), `test/doctor*.test.ts`, `test/cli*.test.ts`, README (*Install*
→ Linux; *Service* → systemd), CHANGELOG.

1. RED: `renderSystemdUnit` golden text (source and standalone; the `PATH` line; profile
   in the description); `systemdUnitPath` honours `XDG_CONFIG_HOME`; install → the unit
   file + `daemon-reload` + `enable --now` (fake systemctl records the calls); uninstall;
   actions; `readSystemdServiceState` parses `is-enabled`/`is-active`/MainPID into the
   launchd-shaped result.
2. RED: `service install --init systemd` writes the unit on macOS too (no systemctl calls
   without the tool: actions refuse with the fix); `--init launchd|systemd` validation;
   default by platform; doctor on Linux reports the systemd state (inject the platform).
3. GREEN. README + CHANGELOG + help pins. Gates, judge, merge.

## Task 47 — Homebrew tap formula + `tap` job

Files: `scripts/herald.rb.tmpl` (new), `scripts/render-formula.ts` (new),
`test/render-formula*.test.ts` (new, golden text with fixture checksums),
`.github/workflows/release.yml` (`tap` job), README (*Install* → Homebrew first;
*Publishing a release* → the tap is automatic; *Maintainers* → the tap repo + token),
CHANGELOG. Skipped (card completed as "not applicable", with the reason) when Task 43's
handoff says `standalone: false`.

1. RED: the rendered formula with fixture checksums equals the golden text: class
   `Herald`, four `url`/`sha256` branches, `def install` (`bin.install "herald"`,
   `(share/"herald").install "examples"`), `test do`, `caveats`.
2. RED (workflow pin): the `tap` job needs `release`, checks out the tap with
   `secrets.HOMEBREW_TAP_TOKEN`, downloads the four assets, commits `herald <version>`.
3. GREEN. README + CHANGELOG. `bun run release:check --ref <branch>`, gates, judge, merge.

Handoff: the exact `brew install` line, the tap repository URL, the token permission
scope, the formula path.
