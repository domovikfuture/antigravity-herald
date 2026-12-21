# Changelog

All notable changes to agy-hub are documented in this file.

The format is based on [Keep a Changelog](https://keepachangelog.com/en/1.1.0/),
and this project adheres to [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

## [Unreleased]

## [0.1.2] — 2026-12-21

Release pushes require a public identity.

### Changed

- `scripts/publish-snapshot.sh --push` requires the public identity (`--identity "<Name <email>>"` or the `AGY_HUB_PUBLIC_IDENTITY` variable): without one it is a usage error before anything is built, so no release is ever pushed under a git-config identity (a GitHub noreply address keeps any real email out of the public metadata). A dry run still works without one — its summary names the git identity and notes that a push needs the public one.

## [0.1.1] — 2026-12-18

Release tooling and docs.

### Changed

- **Docs** — the skills spec records the status of its former future-work items (memory facts shipped, non-agy runner rejected, skill import shipped).
- `scripts/publish-snapshot.sh`: the release commit and its tag are titled with the first line of the version's `CHANGELOG.md` section body instead of the heading date (`agy-hub 0.1.0 — First public release.` for a section that opens with that line; the heading text when the section has none), and the optional public identity — `--identity "<Name <email>>"` or the `AGY_HUB_PUBLIC_IDENTITY` variable — keeps a personal email out of the public commit and tag metadata (used inside the temp release repository only, never written to a git config).

### Fixed

- `agy-hub --version` (and the `daemon_started` hook payload) reads the version from `package.json` instead of a second copy in `src/version.ts` — the release check caught the two disagreeing on a bump; a test now pins them equal.

## [0.1.0] — 2026-12-17

First public release.

### Added

- **Daemon and CLI** — one `agy-hub daemon` process per OS user drives the agent (`agy acp --stdio`); the `agy-hub` command covers setup (`init`, `doctor`), logs, chat, tasks, cron, memory, skills, usage and service management (macOS `launchd`).
- **One unified chat** — the terminal (`agy-hub chat`) and a Telegram DM are two synchronized views of the same conversation with the agent; files and photos can be handed over in both directions.
- **Kanban task queue with `git worktree` isolation** — a task queued from chat or the terminal is checked out into its own worktree, run by a worker agent and reported back in chat; with dependencies, retries, cancellation and approvals.
- **Two execution modes** — `gated` (worker, read-only judge, deterministic finalizer) for shared repositories and `single-pass` (the worker codes, verifies, self-reviews and completes the git handoff in one session) for repositories you own; per-project workflow files carry the instructions.
- **ACP permission guardrails** — safe reads are auto-allowed, dangerous patterns are denied and everything in between pauses for an approval in Telegram or the terminal; `--dangerously-skip-permissions` is never used.
- **Cron jobs** — scheduled shell commands whose unchanged output costs nothing (an agent session starts only when the output changes), recurring prompts, and script jobs that run without a model; manageable from chat.
- **Skills** — Hermes-compatible skills in three scopes (profile, project, repository), learned automatically from finished tasks and kept tidy by a curator; the Hermes skill bridge imports existing skill folders and exports skills back.
- **Search** — full-text search over tasks and the whole chat history (`agy-hub search`, `/search` in chat).
- **Event hooks** — executables in the hub home run on lifecycle events (task started and finished, approvals, cron ticks, learned skills) with a secret-free JSON payload.
- **Memory and persona** — persona, user profile, environment facts and per-project facts files shape the hub chat, cron, worker and judge sessions; maintained with `agy-hub memory`.
- **Release check, CI and publication** — `bun run release:check` installs a fresh export of `HEAD` and puts it through the gates plus `init` + `doctor` in a throwaway home; `.github/workflows/ci.yml` runs the gates on every push; `scripts/publish-snapshot.sh` publishes a clean snapshot to the public repository as one commit + one annotated tag per release (dry run by default, never a force push).

### Fixed

- `agy-hub memory add|patch|remove --file <kind>` is a usage error (`error: --file cannot be combined with <verb>`, exit 1, nothing written) instead of a silently ignored flag: `--file` picks a file for `show` and `path` only, the write verbs take `--to` (as `consolidate` already refused it).
