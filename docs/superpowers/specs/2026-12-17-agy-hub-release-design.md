# `herald` Release Preparation — Clean-Snapshot Publication Design

**Date:** 2026-12-17
**Repository:** `antigravity-herald` (Bun + TypeScript, MIT)
**Status:** approved direction (maintainer, 2026-12-17): publish as a **public GitHub repository built from a clean snapshot** of the private `main` — the detailed task history stays private.

---

## 1. Intent

27 tasks of work live in the private repository with a full merge history. The maintainer wants herald usable by strangers: a public repository, a README that works on a clean Mac, a reproducible release check, and a publication path that cannot leak anything from the private history or the private machine.

Three pieces: a **release check** (`bun run release:check` — fresh export, install, gates, `init` + `doctor` in a throwaway home), a **publication script** (`scripts/publish-snapshot.sh` — the only code that ever pushes: a clean snapshot to the public remote, one commit per release, a tag per release), and the **docs that make them obvious** (README *Publishing*, `CHANGELOG.md`, `AGENTS.md` rule 4). Plus a CI workflow for the public repository that runs the gates on every push.

## 2. Verified facts (2026-12-17)

- The repository has **no remote** (`git remote -v` empty); `AGENTS.md` rule 4 says "No remote push yet", rule 5 forbids `--no-verify` and `git push --force`.
- `package.json`: `"name": "antigravity-herald"`, `"version": "0.1.0"`, `"bin"` wired, scripts `test` (`bun test`) and `typecheck` (`bun x tsc --noEmit`); `bun.lock` present; `.gitignore` covers `node_modules`, `.env*`, `*.db*`, `logs/`, `*.log`, `.worktrees/`, `.DS_Store`.
- `herald --version` prints `{"name":"antigravity-herald","version":"0.1.0"}` from `src/version.ts`; the help text pins it (`src/cli.ts:415`).
- `README.md` (652 lines) already documents Prerequisites (Bun ≥ 1.4, Node ≥ 24 with the nvm lookup, `agy login`, optional Telegram, macOS/launchd), Install (`git clone <repository-url>`, `bun install`, `bun link`), the init wizard, launchd, the CLI reference, configuration reference, execution modes, skills, cron, hooks, memory, search, security notes.
- The hygiene test lives in `test/examples.test.ts` (13 tests): it scans tracked files for secrets, real-looking tokens, private identifiers, employer names and personal machine paths — current tree only, not history.
- `scripts/` holds `verify-live-acp.ts` only. `examples/` holds two config templates, two workflows, hooks and three generic skills; `test/examples.test.ts` runs every example config through `loadConfig`.
- `doctor` on a fresh `init --home <tmp> --template personal-direct` reports `0 failed` and two warnings (template placeholder project path, launchd not installed) — the repository skill's smoke recipe.
- The daemon and `init`/`doctor` run without network; the gates run offline with a mock ACP server. `agy` is needed only by `doctor`'s live ACP probe and by the daemon.

## 3. Design

### 3.1 Release check — `scripts/release-smoke.sh` (`bun run release:check`)

Reproduces "a stranger clones this and runs it" without touching the working tree:

1. `REF` = `--ref <ref>` (default `HEAD`); `git archive --format=tar "$REF" | tar -x -C "$TMP"` → a tree with no `.git`, no `node_modules`, no untracked files.
2. In `$TMP`: `bun install --frozen-lockfile` → `bun test` → `bun x tsc --noEmit` → `bun x tsc --noEmit --noUnusedLocals --noUnusedParameters`.
3. `bun run src/cli.ts init --home "$TMP_HOME" --template personal-direct --non-interactive` → `bun run src/cli.ts doctor --home "$TMP_HOME"`; the check passes when the doctor reports `0 failed` (warnings are listed, not fatal).
4. `bun run src/cli.ts --version` must equal `"version"` of `package.json`.
5. Output: one `ok`/`FAIL` line per step; exit non-zero at the first failure; `--keep` leaves `$TMP` for inspection (path printed); otherwise the temp dirs are removed. `--help` prints usage.

The check needs `agy` installed and signed in (the doctor's live probe); CI runs the gates only (§3.3). It never pushes, never tags, never writes inside the repository.

### 3.2 Publication — `scripts/publish-snapshot.sh`

The **only** code that pushes. Two modes, selected by the state of the public remote:

- **First publication (`--init`)**: the public repository is empty or does not exist locally → the snapshot becomes the initial commit.
- **Release (`--init` absent)**: the public repository has history → the snapshot replaces the tree as one new commit on top (the public history is a list of release snapshots; it is never rewritten — no force push, ever).

Procedure:

1. `--remote <url>` (or `HERALD_PUBLIC_REMOTE`), `--ref <ref>` (default `main`), `--identity "<Name <email>>"` (or `HERALD_PUBLIC_IDENTITY`; the flag wins), `--push` (absent → dry run). The remote and the identity are never stored in the repository; a malformed identity is a usage error before anything is built. With `--push` the public identity is **required**: a missing one is a usage error too (exit 2, before anything is built — a release is never pushed under a git-config identity); the malformed check runs first.
2. Version = `package.json` `version`; the `CHANGELOG.md` top entry must name the same version (refuse otherwise: "add a CHANGELOG entry for x.y.z first").
3. Snapshot = `git archive --format=tar <ref>` into `$TMP/snap` → `bun install --frozen-lockfile` → `bun test ./test/examples.test.ts` inside the snapshot (the hygiene scan runs on the exact bytes that will be published; a red test stops the publication).
4. Repository under `$TMP/repo`: `--init` → `git init` + `git remote add public <remote>`; else `git clone --quiet <remote> .`. The working tree is replaced by the snapshot (`git rm -r --cached` of everything tracked, then copy the snapshot, `git add -A`; the `.gitignore` comes with the snapshot).
5. One commit `herald <version> — <CHANGELOG headline>`; an annotated tag `v<version>`. The headline is the first non-blank line of that version's `CHANGELOG.md` section body (after its heading, before the next `## [` heading and before the first `###` subsection), with a leading `- ` stripped and trimmed — `herald 0.1.0 — First public release.` — and falls back to the heading text after its dash when the section has no such line. The committer is exactly the public identity (`--identity "<Name <email>>"` / `HERALD_PUBLIC_IDENTITY`; required for `--push`): it is the commit's author and committer and the tag's tagger, passed through the git environment (`GIT_AUTHOR_*`, `GIT_COMMITTER_*`) inside the temp repository only — never written to any git config. Only a dry run may fall back to the user's git identity (`user.name`/`user.email`; the script refuses when they are unset), and its summary then carries a note that a push needs the public identity; the summary names the identity either way.
6. Dry run prints the summary (files, bytes, commit and tag ids, the remote) and leaves `$TMP` for inspection; `--push` runs `git push public main` and `git push public v<version>` (never `--force`; a rejected non-fast-forward is reported, never overridden).
7. Exit codes: `0` pushed (or dry run ok), `1` refused (hygiene, CHANGELOG, identity, remote problems), `2` usage.

Nothing is written inside the private repository; the private history is never pushed; the script contains no account or URL.

### 3.3 CI — `.github/workflows/ci.yml`

On `push` and `pull_request`: `oven-sh/setup-bun` (Bun ≥ 1.4), `bun install --frozen-lockfile`, `bun test`, `bun x tsc --noEmit`, `bun x tsc --noEmit --noUnusedLocals --noUnusedParameters`; `ubuntu-latest`; no secrets, no `agy`, no network beyond the install. Node is not required by the gates (the Node 24 lookup is exercised only by `doctor`/the daemon). The file is tracked in the private repository too (harmless; GitHub reads it only from the public one).

### 3.4 Docs

- `CHANGELOG.md` — Keep a Changelog format; `## [0.1.0] — 2026-12-17` with the feature list (daemon + CLI, chat Terminal ↔ Telegram, Kanban with worktrees, gated / single-pass, ACP guardrails, cron, skills + curator + Hermes bridge, search, hooks, memory and persona). A test pins "the top CHANGELOG version equals `package.json` version".
- `README.md`: a *Publishing a release* section (the two commands: `bun run release:check`, then `scripts/publish-snapshot.sh --remote <url> [--init] --push`; what the public history looks like; that the private repository is never pushed), a *Contributing / development* note that CI runs the gates, and the Install block pointing at the public clone URL (added in a one-line docs commit right before the first publication, so the published README is complete).
- `AGENTS.md` rule 4 rewritten: the private repository is never pushed; releases go through `scripts/publish-snapshot.sh` only; the public history is append-only (one commit + one tag per release).
- Publication history — one-time maintainer exception (2026-12-21): the first `v0.1.0` commit and tag had carried a git-config email in their author/committer/tagger fields. The public repository was deleted and re-created, and `v0.1.0` (private commit `39066d2`) and `v0.1.1` (`eb06352`) were re-published through the script under the public identity with unchanged trees — no force push; from here the public history is append-only again, and a push without a public identity is a usage error.

### 3.5 Tests (`test/release-scripts.test.ts`, offline, temp dirs)

- `CHANGELOG.md` top version == `package.json` version.
- `scripts/release-smoke.sh --help` and `scripts/publish-snapshot.sh --help` exit 0 and print usage; both files are executable (`0o755`).
- `ci.yml` contains `bun install --frozen-lockfile`, `bun test`, both `tsc` lines, and no `secrets.` reference.
- `publish-snapshot.sh` dry run against a **local bare repository** (`git init --bare` in a temp dir as `--remote`, `--init`): the temp repository gets exactly one commit, one annotated tag `v<version>`, and `git ls-tree -r HEAD` equals `git ls-tree -r <ref>` of the private repository; with a second run (no `--init`) against the same bare repository the public history has two commits and two tags; `--push` to the bare repository is exercised in the test (a local path, no network); a CHANGELOG/version mismatch refuses with exit 1 and pushes nothing.
- The release headline comes from the CHANGELOG section body: the real `CHANGELOG.md` (a one-line lead), a fixture release with a lead line, a fixture section of `###` lists only (fallback to the heading text), a fixture bullet lead (the `- ` stripped) and a fixture CRLF changelog (the `\r` of a blank line is not the lead); the public identity (`--identity` and `HERALD_PUBLIC_IDENTITY`) is the commit's author, committer and the tag's tagger, needs no git config identity, is written to no config file, and a malformed value is a usage error; `--push` without a public identity is a usage error too (exit 2, before anything is built, the remote untouched), while a dry run without one names the git identity and notes that a push needs the public one.

## 4. Failure modes

| Case | Behaviour |
| --- | --- |
| gate red in the export | `release-smoke.sh` stops at that step, exit 1 |
| doctor reports a failure | smoke exits 1 and prints the doctor lines |
| CHANGELOG version ≠ package.json | publish refuses, exit 1 |
| hygiene test red in the snapshot | publish refuses, exit 1, nothing committed |
| git identity unset (dry run without a public identity) | publish refuses, exit 1 (not needed when a public identity is given) |
| public identity malformed | usage error, exit 2, before anything is built |
| `--push` without `--identity` | usage error, exit 2, before anything is built |
| non-fast-forward push rejected | publish reports it, exit 1, never `--force` |
| `--remote` missing and env unset | usage error, exit 2 |

## 5. Decisions (maintainer, 2026-12-17)

- Clean snapshot: the public history contains release snapshots only (one commit + tag per release), the private history stays private.
- No npm package in this iteration; install stays `git clone` + `bun install` (+ `bun link`).
- The public remote's URL and account never appear in tracked files; the README gets the clone URL in a one-line docs commit after the first publication.

## 6. Out of scope

- npm/Bun registry package, Homebrew tap, signed releases, Linux `systemd` unit generation (the daemon runs on Linux manually; the README says so).
- Squashing or rewriting the private history.
