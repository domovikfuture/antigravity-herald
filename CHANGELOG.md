# Changelog

All notable changes to herald are documented in this file.

The format is based on [Keep a Changelog](https://keepachangelog.com/en/1.1.0/),
and this project adheres to [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

## [Unreleased]

## [0.3.0] — 2026-12-28

Inline scrollback Terminal TUI, embedded local Web UI, MCP server management, and Kanban lifecycle fixes.

### Added

- **Inline scrollback Terminal TUI** (`herald chat`): Arctic Slate & Indigo inline scrollback workspace on TTYs (`src/channels/tui.ts`, `src/channels/tui-editor.ts`, `src/channels/tui-theme.ts`, `src/channels/tui-banner.ts`, `src/channels/tui-markdown.ts`) with a synchronized bottom live dock (zero alternate screen and zero mouse tracking, preserving native trackpad scrolling and text selection), Hermes-style welcome banner (with 24-bit/256/16-color and `NO_COLOR` fallback), multi-line composer (`Shift+Enter` via Kitty keyboard protocol and xterm `modifyOtherKeys`, `Alt+Enter`, `Ctrl+J`, and `\`+`Enter` continuation for macOS Terminal.app, plus bracketed paste and `Ctrl+A`/`E`/`K`/`U`/`W` line editing), interactive `/` slash palette (`↑/↓`, `Tab`, `Enter`, `Esc`), local commands (`/tasks`, `/ui`, `/status`, `/copy`, `/clear`, `/help`), `Ctrl+O` tool call details toggle with elapsed durations, interactive bordered Approval Card (`↑/↓` + `Enter`, `1`/`y`, `2`/`n`/`Esc`, plus `Alt+Y`/`Alt+N`), and ANSI sanitization.
- **Embedded local Web UI v2** (`herald ui [--no-open]`): zero-dependency, offline-ready Arctic Slate & Indigo single-page Chat + Kanban workspace served by `herald daemon` at `GET /` (`src/channels/web-ui.ts`), featuring a collapsible Hermes-style overview card, clean message layout without `You`/`Herald` labels, Markdown pipe table rendering, interactive `/` command popover (7 daemon commands + `/help`), `waiting_approval` tasks grouped under Needs Attention, instant debounced Kanban board sync, and a ticking active worker timer — plus the `herald ui` launcher checking `GET /health`, opening the browser with `#token=…` (scrubbed into `sessionStorage`), and falling back cleanly with `--no-open`.
- **`GET /api/status` metadata**: returns `skillsCount`, `activeTasks` (`id`, `title`, `projectSlug`, `startedAt`), and `mcpCount` for live TUI and Web UI status displays (`src/channels/ws-server.ts`).
- **MCP server management** (`mcpServers`, `projects[].mcpServers`, `herald mcp`, `herald doctor` `mcp` check): Zod-validated `stdio` / `http` / `sse` MCP server configuration with single-pass `${ENV_VAR}` expansion strictly from `.env` (hub secrets `TELEGRAM_BOT_TOKEN` and `DAEMON_TOKEN` blocked), role scoping (`hub`, `worker`, `judge`), project-level overrides merged by `name`, capability-gated attachment on ACP `session/new` and `session/load`, CLI commands (`herald mcp list|add|remove|enable|disable`), status API counts, and `herald doctor` diagnostics (`mcpCapabilities` extraction from the live ACP handshake, `stdio` command checks, transport capability warnings, and secret-free `${VAR}` status checks).

### Changed

- `herald chat` now launches the inline scrollback TUI on interactive TTYs and keeps the legacy readline REPL behind `--plain` (and automatically when stdin/stdout is not a TTY).

### Fixed

- `herald chat` now enables bracketed paste mode on TTYs, buffers multi-line pastes (and single trailing `\` line continuations) until Enter instead of splitting them into separate messages on every newline, allows clearing a pending draft with `Ctrl+C`, and clears/redraws the prompt cleanly when asynchronous output arrives. Multi-line messages whose first line starts with `/` are no longer misclassified as slash commands.
- `herald chat` now deduplicates repeated `turn_tool_call` updates by `toolCallId` within a turn and collapses each `🔧` line to a single compact summary (≤ 100 chars), separated cleanly from the assistant reply.
- Kanban task lifecycle notices (`started`, `done`, `failed`, `timeout`, `blocked`, `recovered`) now broadcast through the hub chat to terminal chat and Web UI clients in addition to Telegram, with deduplicated Telegram delivery on `blocked`.
- Kanban worker and judge ACP runner processes are now always closed in a `finally` block after each task finishes or fails, preventing completed `agy acp --stdio` and MCP child processes from accumulating under `herald daemon`.
- `herald chat` (both inline scrollback TUI and `--plain` readline REPL) now pauses and unrefs `stdin` and aborts in-flight HTTP requests on exit (`/exit`, `/quit`, `/q`, `Ctrl+C`, `Ctrl+D`), fixing a hang on real TTYs where Bun's event loop stayed open after closing the WebSocket.

## [0.2.2] — 2026-12-28

Include agy and herald bin directories in launchd/systemd service PATH.

### Fixed

- `herald service install` and `herald service print` (launchd and systemd) now include the resolved `agy` bin directory (from `PATH`, or `~/.local/bin` when `agy` exists there), the `herald` bin directory, and (for standalone installs on macOS) the executable's directory in the service `PATH`, deduplicated in order. Previously, a service launched without a login shell could miss `agy` (for example under `~/.local/bin`) and fail on the first turn.

## [0.2.1] — 2026-12-24

Standalone executable with GitHub Releases, npm and Homebrew installs; Linux systemd unit; Hermes memory import/export.

0.2.0 was tagged but never released: GitHub refused the release workflow on its first run (see Fixed) and the tag was removed, so this section carries the 0.2.0 notes.

### Added

- **Homebrew tap**: `brew tap domovikfuture/tap && brew install herald` installs the standalone executable of the latest release on macOS and Linux. The formula has one `url`/`sha256` branch per platform, puts the binary in `bin/` and the `examples/` that `herald init` reads in `share/herald/examples/` (the second place the executable looks), and names the runtime prerequisites in its caveats (`agy` signed in, Node `>= 24`; `herald service install` again after `brew upgrade`). New `scripts/render-formula.ts` renders the tap's `Formula/herald.rb` from `scripts/herald.rb.tmpl` for a version and the four archive digests — a missing, repeated or unknown flag, a version that is not `x.y.z` (a leading `v` is dropped) or a digest that is not 64 hex characters is a usage error (exit 2). The release workflow's `tap` job runs it after every Release: it downloads the published archives, hashes them, commits `Formula/herald.rb` as `herald <version>` and pushes it to `domovikfuture/homebrew-tap` under the repository secret `HOMEBREW_TAP_TOKEN` (Contents: read/write on the tap only, never echoed); a failed push leaves the Release and the npm package in place, and the job is re-run alone. New `test/render-formula.test.ts` pins the rendered formula (valid Ruby, every platform branch selects its own archive) and the usage errors; `test/release-workflow.test.ts` pins the job.
- **Linux systemd user unit**: `herald service` manages a second init system. On Linux the default is the systemd user unit (`--init launchd|systemd` overrides; macOS keeps launchd): `install` writes `~/.config/systemd/user/herald-<profile>.service` (under `$XDG_CONFIG_HOME` when set; mode 0600), runs `systemctl --user daemon-reload` and `enable --now`, and restarts a daemon that was already running onto the new unit; `uninstall` is `disable --now`, the file removed, `daemon-reload`; `start|stop|restart|status` wrap the same `systemctl --user` verbs with the same JSON and the same four states (`loaded-not-running` covers a `failed` unit and the `Restart=on-failure` restart loop). The unit text is pinned: `After=`/`Wants=network-online.target`, `ExecStart` = the standalone binary or `<bun> run <cli.ts> daemon --home <dir>` under systemd's quoting rules (`$` and `%` escaped, whitespace quoted), `Environment=PATH` = the program's directory, the Node `>= 24` bin directory, `/usr/local/bin:/usr/bin:/bin` and the `--path` extras, `Restart=on-failure`, `RestartSec=5`, `WantedBy=default.target`; it contains no secrets, and every systemctl byte is redacted like launchctl's. `herald service print [--init launchd|systemd]` renders either definition without writing, and on a machine without `systemctl` `install --init systemd` still writes the unit file and then refuses with the commands to run by hand (`error: --init must be launchd or systemd` for anything else). `herald doctor` reports the systemd state on Linux in place of the launchd check (macOS unchanged). New `test/systemd.test.ts` pins the unit text, the path, the command lines and the state mapping, with a fake `systemctl` on `PATH` for the default runner.
- **npm package `antigravity-herald`**: `package.json` names what the package ships (`files`: `src`, `examples`, `README.md`, `LICENSE`, `CHANGELOG.md` — tests, docs and scripts stay out), so `npm install -g antigravity-herald` installs the `herald` command with the `examples/` its `init` reads next to it; Bun `>= 1.4` stays on `PATH` because the command is the TypeScript source. The release workflow publishes the package with every Release: the `npm` job packs the tarball with Bun (`bun pm pack` prints the file list) and uploads it with `npm publish --access public --provenance` under the repository secret `NPM_TOKEN`; a failed npm publish leaves the Release in place and the job is re-run alone. `package.json` also carries the `repository` the provenance statement is checked against. New `test/package-json.test.ts` pins the metadata, the shebang, the `repository` and the real tarball listing.
- **GitHub Release from CI**: `.github/workflows/release.yml` turns every pushed `v<version>` tag into one GitHub Release. `gates` runs the CI gates and refuses a tag that is not `v<package.json version>`; `build` runs `scripts/build-binary.sh` for `darwin-arm64`, `darwin-x64`, `linux-x64` and `linux-arm64`, each on a runner of that CPU, smoke-tests the binary with `--version` and archives it as `herald-<target>.zip` (macOS) or `herald-<target>.tar.gz` (Linux); `release` publishes the four archives with `SHA256SUMS`, titled `herald <version> — <CHANGELOG headline>` and noted with the version's `CHANGELOG.md` section. The macOS archives are signed with a Developer ID and notarized when the six optional `APPLE_*` secrets are configured on the repository, and published as built otherwise. New `scripts/release-notes.sh <version>` prints a version's CHANGELOG section and `--subject <version>` the release title — the publication script's headline rule, available to the workflow.
- **Standalone executable**: `scripts/build-binary.sh` (`bun run build:binary`) builds the self-contained `herald` with `bun build --compile --minify` — Bun, the CLI, the daemon and every bundled dependency in one file — together with `examples/` and the docs into `build/native/` (or `build/<target>/` with `--target bun-darwin-arm64|bun-darwin-x64|bun-linux-x64|bun-linux-arm64`, built but not run). On macOS the binary is signed again ad hoc: Bun appends its payload after the linker signed the Mach-O, so the signature `bun build --compile` emits does not verify and macOS 27 kills the binary at launch (`Killed: 9`). `herald init` finds `examples/` next to the executable, then in `../share/herald/examples/` (the Homebrew layout), or wherever `HERALD_EXAMPLES_DIR` points; a missing directory is reported with both expected paths before anything is written, and a source install reads the checkout as before. The launchd plist of a standalone executable runs the binary itself (`<herald> daemon --home <dir>`) instead of `bun run cli.ts`. New `herald service print [--profile <p>] [--init launchd] [--path <dir>]...` renders the plist `install` would write to stdout and writes nothing. The version reaches the executable as a bundled JSON module instead of a `package.json` read from disk at run time.
- **Hermes memory import/export**: `herald memory import --from-hermes [--hermes-profile <name>] [--to project:<slug>] [--dry-run]` merges Hermes' memory files (`~/.hermes/memories/USER.md` + `MEMORY.md`, or a named profile's under `~/.hermes/profiles/<name>/memories/`) into the fact files — `USER.md` → `user.md`, `MEMORY.md` → `memory.md` or, with `--to project:<slug>`, that project's facts file — entry by entry through the same limit and atomic-write rules as `memory add`, in source order. Duplicates (case, whitespace, bullet and trailing dot ignored, containment either way) are skipped; the first over-limit entry stops its file and the rest is reported with exit 1; every changed file is backed up with one `import` ledger entry, so `herald skill rollback memory/<kind> --entry <ledger-id>` restores the pre-import text. `--dry-run` prints the plan per file and writes nothing. `herald memory export --to-dir <dir> [--project <slug>] [--force]` writes the fact files back in Hermes' format (`USER.md`, `MEMORY.md`, plus `<slug>/MEMORY.md`), never overwrites without `--force` and warns when a file exceeds Hermes' budgets (USER.md 1375, MEMORY.md 2200 chars) — Hermes has no import command: the exported files are copied into `~/.hermes/memories/`. Both verbs are reserved for the hub session like `memory add`.
- **Facts are searchable**: `herald search "<query>" --facts` (from chat `/search facts <query>`) scans every entry of `user.md`, `memory.md` and every configured project's facts file — a plain case-insensitive scan, no new index and no schema change, so the default search is exactly what it was. Every word of the query must appear in the entry; hits with more words matched come first, then file order and entry order. One line per hit, `facts  <id>  <title>  ·  <excerpt>`, with the ids `user#<n>` / `memory#<n>` / `project/<slug>#<n>` and the titles `user.md` / `memory.md` / `project <slug> facts`; `--json` rows are `{ kind: "facts", id, title, excerpt }`. `--facts` is exclusive with `--tasks` / `--chat`, `--since` does not apply (entries carry no date), and it works in a home without `hub.db`.
- Cron jobs carry **project facts**: `herald cron add … [--project <slug>]` (the chat's `cron add` protocol line included) names a configured project, and every prompt run of that job gets that project's facts appendix after the regular cron system prompt — the same text every worker and judge of the project receives, read afresh at each session start. An unknown slug is refused (`project "<slug>" is not configured — herald project add it first, or drop --project`); `herald cron list` shows `project`; script and monitor jobs are unchanged. A job whose project later leaves the config keeps running without its facts, and `herald doctor` (new `cron` check) warns with the fix.
- The reflector learns **project facts**: after a task of a project finishes, its answer may carry one durable fact about the repository (`"facts": ["…"]`, at most 240 characters). `skills.autoLearn: "auto"` appends it to `projects/<slug>/memory.md` through the same backup → ledger (`learn`) → atomic write path as `memory consolidate` (undo: `herald skill rollback memory/project/<slug> --entry <ledger-id>`); `propose` posts the exact `herald memory add "<fact>" --project <slug>` instead; duplicates, over-long and over-limit candidates are skipped, never an error. New task events: `fact_learned`, `fact_proposed`, `fact_skipped`.

### Changed

- `scripts/publish-snapshot.sh`: the dry-run note of the summary is keyed on the dry run itself, not only on the missing identity — a push never carries it, whatever a future edit does to the identity gate.
- Renamed: the project is **herald** — npm package `antigravity-herald`, command `herald`, environment `HERALD_*`, hub home `~/.herald`, launchd labels `com.herald.*` (formerly `agy-hub`). No compat aliases: no install existed.

### Fixed

- `scripts/publish-snapshot.sh` reads the committed `CHANGELOG.md` by path: the top released heading and the headline were extracted through `printf … | awk`, and under `set -o pipefail` an awk that exits early — as both rules do at the version's heading — SIGPIPEs its writer once the released history below that heading outgrows the pipe buffer, so every publication of a long changelog stopped with exit 141 and no message. The file is written to the temp work directory first and every awk of the script reads a file; the headline rules are unchanged, and a dry run keeps `changelog.md` next to `snap/` and `repo/` for inspection.
- `.github/workflows/release.yml`: the signing step's `if:` read the `secrets` context, which GitHub does not make available to a step condition — the workflow file was refused on every push, so no `v*` tag reached its gates, build or Release. The step is unconditional now and decides inside its script: without `APPLE_CERTIFICATE_BASE64` it prints a line and exits 0, and the macOS archives are published as built. `test/release-workflow.test.ts` pins that no `if:` of `release.yml` or `ci.yml` references a secret.
- The launchd `herald service` tests of `test/cli.test.ts` and `test/build-binary.test.ts` passed no `--init` and followed the platform default — the systemd unit on Linux — while asserting the launchd plist; they pass `--init launchd` explicitly (tests only, no production change).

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
