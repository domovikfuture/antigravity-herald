# `agy-hub` Release Preparation Implementation Plan (Tasks 32–34)

*Renamed 2026-12-21: this project is now `herald` (npm package `antigravity-herald`); "agy-hub" below means herald.*

> **For agentic workers:** Execute one task per Kanban card, task-by-task, following TDD
> (`test` → `fail` → `implement` → `pass` → `commit`). Each task lands as one clean
> merge into local `main` and removes its worktree, so the next task branches from an
> updated `main`. Read the spec section named in the task before writing code.

**Goal:** Make agy-hub publishable as a clean snapshot: a reproducible release check, a publication
script that is the only code that ever pushes (one commit + one tag per release, never a force push),
CI gates for the public repository, and the docs that make the path obvious.

**Spec:** `docs/superpowers/specs/2026-12-17-agy-hub-release-design.md` (§ referenced below).

**Stack:** unchanged; `bash` + `git` + Bun for the scripts. No new dependency.

---

## Global Constraints (in addition to `AGENTS.md`)

- The private repository is **never pushed**; the publication script is the only code that pushes
  and only to the remote it is given at run time. No account, URL or personal path in tracked files.
- Scripts never write inside the repository checkout: everything happens under a temp directory
  (`mktemp -d`), removed unless `--keep`.
- Tests run offline against local bare repositories (`git init --bare` in a temp dir); the network
  is never touched by a test.
- The pinning tests (`test/cli.test.ts` help text + README rows) are extended only where the spec
  names it; a docs-only change touches no help text.

## File structure (new or touched)

```
CHANGELOG.md                      (new) Keep a Changelog; top version == package.json
README.md                         "Publishing a release", "Development" note, Install placeholder kept
AGENTS.md                         rule 4 rewritten (private repo never pushed; publish-snapshot only)
scripts/release-smoke.sh          (new) export → install → gates → init + doctor in a throwaway home
scripts/publish-snapshot.sh       (new) the only code that pushes; --init / release; dry run by default
package.json                      script "release:check": "scripts/release-smoke.sh"
.github/workflows/ci.yml          (new) gates on push / pull_request
test/release-scripts.test.ts      (new) the pins and the local-bare-repository runs described in spec §3.5
```

---

## Task 32: CHANGELOG + docs + AGENTS.md rule 4 (spec §3.4, §5)

**Steps:**
1. Failing test in `test/release-scripts.test.ts`: `CHANGELOG.md` exists and its top `## [x.y.z]`
   heading equals `package.json` `version`.
2. Write `CHANGELOG.md` (Keep a Changelog): `## [0.1.0] — 2026-12-17` with the feature list of
   spec §3.4 (one bullet per README top-level feature), an `## Unreleased` section on top.
3. `README.md`: add *Publishing a release* after *Development* (the two commands, what the public
   history looks like, "the private repository is never pushed"); in *Development* add one sentence
   that CI (`.github/workflows/ci.yml`, Tasks 33) runs the gates on every push. Keep the Install
   block as is.
4. `AGENTS.md` rule 4: rewrite to the spec §3.4 wording (private repo never pushed; releases only
   through `scripts/publish-snapshot.sh`; public history append-only). Do not touch rules 1–3, 5+.
5. Gates, commit `docs: CHANGELOG 0.1.0, publishing section, AGENTS.md rule 4 — release preparation`,
   merge `--no-ff` into local `main`, gates on `main`, remove worktree + branch.

**Acceptance:** the new test is green and the whole suite unchanged otherwise; no source file touched.
Cap `max_runtime_seconds: 3000`.

## Task 33: release check + CI (spec §3.1, §3.3)

**Steps:**
1. Failing tests: `scripts/release-smoke.sh` exists, is executable (`0o755`), `--help` exits 0 and
   prints usage; `.github/workflows/ci.yml` contains `bun install --frozen-lockfile`, `bun test`,
   both `tsc` lines and no `secrets.`; `package.json` has `release:check`.
2. `scripts/release-smoke.sh` per spec §3.1: `--ref <ref>` (default `HEAD`), `--keep`, `--help`;
   `set -euo pipefail`; one `ok`/`FAIL` line per step; stops at the first failure; the temp dirs
   are removed unless `--keep`; nothing is written inside the checkout. Steps: archive →
   `bun install --frozen-lockfile` → `bun test` → `bun x tsc --noEmit` → the unused-flags typecheck
   → `init --home <tmp> --template personal-direct --non-interactive` → `doctor --home <tmp>`
   (pass on `0 failed`) → `--version` equals `package.json`.
3. `package.json`: `"release:check": "scripts/release-smoke.sh"`.
4. `.github/workflows/ci.yml` per spec §3.3 (ubuntu-latest, `oven-sh/setup-bun`, no secrets).
5. Run `bun run release:check` once as the acceptance (needs `agy` signed in on this machine);
   paste the step lines into the handoff.
6. Gates, commit `feat: release check (bun run release:check) and CI gates for the public repository`,
   merge `--no-ff`, gates on `main`, remove worktree + branch.

**Acceptance:** `bun run release:check` prints `ok` for every step and exits 0; the tests are green.
Cap `max_runtime_seconds: 3600` (the smoke itself takes a few minutes; commit by ~T+30).

## Task 34: `scripts/publish-snapshot.sh` (spec §3.2, §3.5, §4)

**Steps:**
1. Failing tests in `test/release-scripts.test.ts` (extend): `--help` exits 0; the file is executable.
2. The script per spec §3.2: `--remote <url>` / `AGY_HUB_PUBLIC_REMOTE`, `--ref <ref>` (default
   `main`), `--init`, `--push` (dry run by default); version from `package.json`; CHANGELOG check;
   `git archive` snapshot → `bun install --frozen-lockfile` → `bun test ./test/examples.test.ts`
   inside the snapshot; `--init` → `git init` + remote, else `git clone`; tree replaced by the
   snapshot; one commit `agy-hub <version> — <headline>`; annotated tag `v<version>`; identity
   check; dry-run summary; `--push` → `git push public main` + `git push public v<version>`, never
   `--force`; exit `0/1/2` per spec. The script contains no account, URL or personal path.
3. Tests with a local bare repository (`git init --bare` in a temp dir as `--remote`): dry run
   `--init` → one commit, one annotated tag `v<version>`, `git ls-tree -r HEAD` equals
   `git ls-tree -r <ref>` of the private repository; `--push --init` to the bare repository →
   the bare repository has the branch and the tag; a second run without `--init` (after a docs
   change in a throwaway copy of the ref — use `--ref` pointing at a temporary commit made in a
   temporary clone, never in the private checkout) → two commits, two tags; a CHANGELOG/version
   mismatch → exit 1, nothing pushed; `--remote` missing → exit 2. Skip nothing: if the live-`git`
   parts are too slow for the unit run, keep them in the same file under a `describe` that the
   `bun test` default run includes — the whole file must stay under ~60 s.
4. README *Publishing a release*: the exact commands incl. `--init` for the first publication and
   the CHANGELOG-first rule; `AGENTS.md` unchanged (Task 32).
5. Gates, commit `feat: publish-snapshot.sh — clean-snapshot releases to the public remote (one commit + tag per release)`,
   merge `--no-ff`, gates on `main`, remove worktree + branch.

**Acceptance:** the local-bare-repository tests are green; a dry run against the real `main`
(`scripts/publish-snapshot.sh --ref main` without `--remote` is a usage error — so run it with
`--remote <a local bare path>` and no `--push`) prints the summary and exits 0; paste it into the
handoff. Cap `max_runtime_seconds: 3600`.
