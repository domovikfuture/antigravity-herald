# Changelog

All notable changes to herald are documented in this file.

The format is based on [Keep a Changelog](https://keepachangelog.com/en/1.1.0/),
and this project adheres to [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

## [Unreleased]

## [0.24.0] — 2027-01-02

Add hub AI-Supervisor in auto mode with `/status` session hints, `/retro` & `/doctor` chat commands, `memory.autoConsolidate`, battery-safe sleep floor, and permissions/retro/doctor fixes.

### Added

- **Hub AI-Supervisor in `auto` mode & `/status` session size/age hint (`src/hub/orchestrator.ts`, `src/daemon.ts`, `src/channels/{tui.ts,ws-server.ts}`, `README.md`, `test/{orchestrator,daemon,ws-server,cli}.test.ts`)**: wire the read-only AI Supervisor (with per-session `SupervisorApprovalCache`) into `HubOrchestrator` when `guardrails.mode = "auto"` so safe out-of-workspace reads and developer commands auto-approve without blocking the user, and add `/status` reporting live hub session message count, age, and a `/new` reset hint when sessions grow large or stale.
- **In-chat `/retro` & `/doctor` slash commands (`src/hub/orchestrator.ts`, `src/retro.ts`, `src/doctor.ts`, `src/daemon.ts`, `src/channels/{tui.ts,tui-banner.ts}`, `README.md`, `test/{orchestrator,retro,doctor,daemon,telegram,tui,cli}.test.ts`)**: run recent task/approval retrospectives (`/retro [days]`) and lightweight non-blocking health checks (`/doctor`, skipping live ACP handshakes and Telegram HTTP `getMe` probes) directly from Telegram, TUI, and Hub chat with concise, secret-free summaries (`formatRetroChatSummary`, `formatDoctorChatSummary`).
- **Automatic memory consolidation (`memory.autoConsolidate`) (`src/memory/consolidate.ts`, `src/skills/learn.ts`, `src/config.ts`, `src/daemon.ts`, `src/util.ts`, `README.md`, `test/{memory-consolidate,skills-learn,config,daemon,memory,cli}.test.ts`)**: automatically run the read-only curator to compact full or near-limit fact files with per-file locking, cooldown, and reflection retry so background reflection never silently drops new facts at file limits (enabled by default; set `memory.autoConsolidate: false` to disable).
- **Battery-aware sleep prevention floor (`runtime.lowBatterySleepPct`) & doctor warning (`src/service/sleep-inhibitor.ts`, `src/config.ts`, `src/daemon.ts`, `src/doctor.ts`, `src/hub/orchestrator.ts`, `README.md`, `test/{sleep-inhibitor,config,daemon,doctor}.test.ts`)**: pause `runtime.preventSleep` when running on battery at or below `runtime.lowBatterySleepPct` (default `15%`, range `0–50`, `0` disables) so laptops do not drain overnight, and add a `sleep-battery` warning in `herald doctor` when `preventSleep` is `"always"` on battery power.

### Fixed

- **Exclude shell descriptive metadata from pattern & path scans (`src/acp/permissions.ts`, `test/permissions-smart-auto.test.ts`)**: strip non-executable descriptive keys (`toolSummary`, `summary`, `description`, `explanation`) on shell tools when a concrete command field (`command`/`CommandLine`/`cmd`/`script`) is present—while staying fail-closed when no concrete command field exists—eliminating false guardrail hits on prose labels.
- **Tighten default `rm -rf` guardrail, `doctor --fix` migration & `skills/` chmod (`src/config.ts`, `src/acp/permissions.ts`, `src/doctor.ts`, `src/cli.ts`, `examples/**/*.config.json`, `README.md`, `test/{config,doctor,examples,permissions-smart-auto}.test.ts`)**: replace the overly broad legacy `rm -rf /` approval pattern with `DESTRUCTIVE_RM_RF_PATTERN` so benign `/tmp/...` and scratch cleanup is no longer hard-gated, add `migrateLegacyBroadRmRfGuardrails` in `herald doctor --fix`, and tighten overly permissive `skills/` directory/file modes (`0700`/`0600`, skipping symlinks) in `fixSkillsPermissions`.
- **Three `herald retro` suggestion bugs (`src/retro.ts`, `test/retro.test.ts`)**: block unsafe shell wrappers/builtins/escalators (`export`, `env`, `bash`, `sh`, `sudo`, `eval`, etc.) from ever being suggested as `herald permissions allow-cmd` prefixes, point supervisor escalation suggestions to `herald permissions list` instead of `audit`, and reference `runtime.approvalTimeoutSec` instead of the nonexistent `guardrails.approvalTimeoutSec`.

## [0.23.0] — 2027-01-02

Add worker inactivity stall watchdog paused during approvals and periodic Telegram typing heartbeat during active hub turns.

### Added

- **Worker inactivity stall watchdog (`runtime.workerInactivityTimeoutSec`) (`src/config.ts`, `src/acp/runner.ts`, `src/kanban/worker.ts`, `README.md`, `test/{acp-runner,config,worker-pipeline}.test.ts`)**: abort a hung worker, judge, or integrator ACP turn after `runtime.workerInactivityTimeoutSec` seconds with no inbound ACP activity (default `600`, set `0` to disable for long silent builds), automatically pausing the watchdog while waiting for human approval (`waiting_approval`) or AI supervisor review.
- **Periodic Telegram `typing` chat action heartbeat (`src/channels/telegram.ts`, `test/telegram.test.ts`)**: emit a best-effort, non-blocking `sendChatAction("typing")` heartbeat (every `4000` ms by default, configurable via `typingIntervalMs`) during active hub turns, pausing while hub approval prompts are pending and stopping cleanly on turn completion or channel shutdown.

## [0.22.0] — 2027-01-02

Add safe in-chat `/update` with Telegram inline install button, `POST /api/upgrade`, post-restart confirmation receipt, and deadlock-free macOS service reload.

### Added

- **Single `/update` / `/update now` chat command & Telegram inline install button (`src/hub/orchestrator.ts`, `src/channels/{telegram.ts,telegram-i18n.ts,tui.ts,tui-banner.ts}`, `src/cli.ts`, `README.md`, `test/{orchestrator,telegram,tui,cli}.test.ts`)**: add `/update` across Telegram, TUI, and Hub chat to check for newer releases and `/update now` to install and trigger a deferred daemon reload safely; in Telegram, attach an owner-gated inline install button (`upgrade_install`) localized across all 11 locales.
- **Authenticated `POST /api/upgrade` daemon endpoint (`src/daemon-api.ts`, `src/channels/{ws-api.ts,ws-server.ts}`, `src/daemon.ts`, `test/ws-api.test.ts`)**: run `runUpgrade` with `noRestart: true` while the daemon is still alive, record the upgrade receipt on success, and schedule a deferred service restart (`scheduleDeferredServiceRestart`, 1500 ms default) after the HTTP response and outbound chat notice flush.
- **Post-restart `upgrade-pending.json` confirmation notice (`src/upgrade.ts`, `src/daemon.ts`, `test/{upgrade,daemon}.test.ts`)**: atomically write `<homeDir>/upgrade-pending.json` (`0600`) before restarting and consume it on daemon startup once channels are ready to broadcast a clear `✅ Herald updated: v<from> -> v<to> (daemon restarted and ready)` confirmation (or version-mismatch warning) to Telegram and TUI.

### Fixed

- **Deadlock-free macOS `launchctl kickstart -k` reload & transient reloader (`src/service/launchd.ts`, `src/upgrade.ts`, `test/{launchd,upgrade}.test.ts`)**: detect unchanged launchd plists (`isLaunchdPlistUnchanged`) and reload via `launchctl kickstart -k` without `bootout` + `bootstrap`, preventing self-restart deadlocks (`Bootstrap failed: 5`) when upgrading from inside a running daemon; when the plist genuinely changes, hand off `bootout` + `bootstrap` to a detached transient launchd reloader job (`launchTransientLaunchdReloader`).
- **Protect sibling macOS user profiles during Homebrew upgrades (`src/upgrade.ts`, `test/upgrade.test.ts`)**: pass `HOMEBREW_NO_INSTALL_CLEANUP=1` (`HOMEBREW_UPGRADE_ENV`) to Homebrew upgrade commands so upgrading `herald` does not delete the previous Cellar version out from under another macOS profile's running daemon.

## [0.21.0] — 2027-01-02

Add explicit `--branch` task naming, autonomous `task_done` coordinator wake, and hardened macOS `launchctl` bootstrap retry.

### Added

- **Explicit `--branch <name>` task branch naming across CLI, waves, WS/daemon API, and MCP (`src/cli.ts`, `src/kanban/{state.ts,worktree.ts,integrator.ts}`, `src/channels/ws-server.ts`, `src/mcp-server.ts`, `README.md`, `test/{cli,kanban-state,worktree,ws-api}.test.ts`)**: allow pinning an explicit git branch name when queuing tasks (`herald task create --branch <name>`, wave JSON `branchName`, `task.create` WS/daemon API, and `herald_task_create` MCP tool) instead of the default `herald/<taskId>`, with strict validation (`validateExplicitBranchName`) rejecting empty values, invalid git ref names, and default-looking `main`/`master` branches.
- **Standalone `task_done` event in `hub.wakeOn` (`src/config.ts`, `src/hub/wake.ts`, `src/daemon.ts`, `README.md`, `test/{config,coordinator-wake,daemon}.test.ts`)**: add `task_done` to `HUB_WAKE_EVENTS` and `DEFAULT_HUB_WAKE_ON` so the autonomous coordinator wakes up when standalone tasks (`waveId === null`) complete — while wave-member completions stay consolidated under `wave_finished` — governed by the existing coalescing, cooldown, and consecutive-wake guardrails.

### Fixed

- **macOS `launchctl bootout` → `bootstrap` retry & safe Homebrew service reload (`src/service/launchd.ts`, `src/upgrade.ts`, `src/cli.ts`, `test/{launchd,upgrade}.test.ts`)**: harden `bootstrapWithRetry` with expanded backoff delays (`[250, 500, 1000, 1500, 2000]` ms) and `isTransientBootstrapError` classification (retrying transient exit 5 / 37 teardown races while failing fast on permanent plist or permission errors), and update `herald upgrade` for Homebrew installs to refresh installed login services via `herald service install` (forwarding `--home` and falling back to `service restart`).

## [0.20.0] — 2027-01-02

Add serialized per-repo Merge Queue and automatic conflict-resolving integrator subagent for single-pass worktree tasks.

### Added

- **Serialized per-repo Merge Queue (`RepoMergeQueue`) (`src/kanban/integrator.ts`, `src/daemon.ts`)**: add an async FIFO mutex keyed by canonical repository path (`canonicalRepoKey`) so concurrent `single-pass` workers (`runtime.maxInProgress > 1`) land branches into `defaultBranch` strictly one at a time.
- **Automatic `--no-ff` branch landing & worktree cleanup in `single-pass` mode (`src/kanban/integrator.ts`, `src/kanban/worker.ts`, `README.md`)**: for git worktree tasks with at least one commit ahead of `defaultBranch`, verify the main checkout is clean and on `defaultBranch` (emitting `merge_skipped` and leaving the branch intact if dirty or on another branch), land via `git merge --no-ff <task-branch>`, capture the redacted diff snapshot, remove the task worktree (`git worktree remove`) and merged branch (`git branch -d`), emit `branch_merged` with the merge SHA, and include the merged SHA in the completion summary. Skipped for `general` / non-git tasks, 0-commit tasks, and `gated` mode.
- **Conflict auto-resolution via dedicated `integrator` subagent with `git merge --abort` protection (`src/kanban/integrator.ts`, `src/kanban/worker.ts`, `src/daemon.ts`, `src/skills/roles.ts`, `src/channels/tui.ts`)**: on merge conflict, immediately run `git merge --abort` in the main checkout so `defaultBranch` stays spotless, merge `defaultBranch` into the task branch inside the isolated worktree, and launch one bounded `integrator` ACP turn (`HERALD_ROLE=integrator`) with conflicted files and task context before re-acquiring the lock for final landing. If resolution fails or conflicts remain, abort cleanly, leave `defaultBranch` spotless and the task branch untouched, and mark the task `blocked` with a clear conflict summary. Stream `integrator` activity phases to TUI, Web UI, and Telegram.
- **Merge queue & auto-integrator integration tests (`test/integrator.test.ts`, `test/daemon.test.ts`, `test/acp-env.test.ts`)**: cover concurrent FIFO queue serialization, clean landing & worktree/branch pruning, dirty/non-default checkout `merge_skipped` safety, conflict auto-resolution, abort/rollback protection on failed resolution, and `HERALD_ROLE=integrator` env markers.

## [0.19.0] — 2027-01-02

Add smart auto guardrails, rich/live Telegram task & wave cards, task-scoped approvals, autonomous `hub.wakeOn`, multi-repo project groups, `herald retro` & `doctor --network`, and reliability fixes.

### Added

- **Rich Telegram Markdown-HTML, expandable task cards, inline actions, and `/task` & `/wave` commands (`src/channels/telegram.ts`, `src/channels/telegram-i18n.ts`, `src/hub/orchestrator.ts`, `src/daemon.ts`, `README.md`)**: render assistant replies and task summaries as safe Telegram HTML (bold, italic, inline/fenced code, links, lists), add expandable task detail cards with inline action buttons, and expose `/task` and `/wave` commands in Telegram across all 11 locales.
- **Live editable task & wave progress cards in Telegram (`src/channels/telegram.ts`, `src/channels/telegram-i18n.ts`, `src/daemon.ts`)**: maintain throttled, in-place editable status cards tracking active task stages and wave progress instead of sending separate notices for every state transition.
- **Task-scoped approval grants & Supervisor reasoning (`src/acp/permissions.ts`, `src/acp/runner.ts`, `src/hub/orchestrator.ts`, `src/kanban/{dispatcher.ts,worker.ts}`, `src/channels/{telegram.ts,telegram-i18n.ts,tui.ts,cli-chat.ts,web-ui/script-workspace.ts}`)**: add an **Approve for this task** grant option alongside once/always/deny across Telegram, TUI, CLI chat, and Web UI, surface `supervisorReason` on escalated prompts, and improve `suggestRule` and approval preview formatting.
- **Autonomous `hub.wakeOn` coordinator & stale base-branch worktree cleanup (`src/hub/wake.ts`, `src/hub/orchestrator.ts`, `src/kanban/{worktree.ts,worker.ts}`, `src/config.ts`, `src/daemon.ts`, `README.md`)**: add configurable `hub.wakeOn` triggers so the Hub can autonomously wake up on task/wave completions, failures, or blockers, and automatically detect and clean stale worktrees holding the base branch during checkout and landing.
- **Multi-repo umbrella project groups & `--discover-subrepos` (`src/cli.ts`, `src/acp/{permissions.ts,runner.ts}`, `src/config.ts`, `src/daemon.ts`, `src/daemon-api.ts`, `src/channels/ws-api.ts`, `src/hub/prompt.ts`, `README.md`)**: support umbrella project groups spanning sibling sub-repositories with group-wide workspace boundary checks and `herald project add --discover-subrepos` for automatic sub-repo registration.
- **`herald retro` self-audit CLI & `herald doctor --network` diagnostics (`src/retro.ts`, `src/doctor.ts`, `src/cli.ts`, `README.md`)**: add `herald retro` to summarize recent task outcomes, failure patterns, approval friction, and retry causes from `hub.db`, and add `herald doctor --network` for upstream connectivity and API reachability diagnostics.

### Changed

- **Smart `auto` guardrails mode (`src/acp/{permissions.ts,supervisor.ts,runner.ts}`, `src/channels/{tui.ts,web-ui/script-core.ts}`, `src/daemon.ts`, `src/hub/orchestrator.ts`, `README.md`)**: rework `guardrails.mode = "auto"` with a Claude Code-style safe developer fast-path, hard-floor protections for credentials and secret files, and a Supervisor decision cache to eliminate redundant approval round-trips.

### Fixed

- **Cross-channel approval sync & TUI Enter grace guard (`src/channels/{tui.ts,telegram.ts,telegram-i18n.ts,cli-chat.ts,web-ui/script-workspace.ts}`, `src/hub/orchestrator.ts`, `src/kanban/{dispatcher.ts,worker.ts}`)**: reconcile resolved approvals across TUI, Telegram, and Web UI (clearing stale inline buttons when resolved from another channel) and add a brief Enter grace guard in TUI so an approval prompt arriving mid-typing cannot be confirmed accidentally.
- **Mid-turn retry stream reset & Telegram preview recovery (`src/acp/runner.ts`, `src/channels/{telegram.ts,tui.ts,cli-chat.ts,web-ui/script-workspace.ts}`, `src/hub/orchestrator.ts`, `src/kanban/worker.ts`, `src/cron/scheduler.ts`)**: reset streamed output buffers on mid-turn retries instead of concatenating duplicate fragments, and harden Telegram streaming preview recovery.
- **Burst config reload coalescing (`src/daemon.ts`)**: coalesce rapid consecutive `config.json` change events and debounce reload side-effects to avoid duplicate channel restarts and race conditions.
- **Empty-turn suppression, geo-block classification, webhook retry backoff, and `system` message role (`src/acp/runner.ts`, `src/channels/{webhooks.ts,tui.ts,tui-theme.ts,web-ui/script-core.ts,web-ui/script-workspace.ts}`, `src/hub/orchestrator.ts`, `src/kanban/{dispatcher.ts,state.ts,worker.ts}`, `src/search.ts`, `src/demo.ts`)**: suppress empty assistant turns and improve timeout handling, classify Gemini geo-block errors cleanly for fallback, add exponential backoff retries for outbound webhooks, and persist system notices with the `system` message role.
- **Regex slashes in quoted jest/vitest filter flags (`src/acp/permissions.ts`)**: ignore regex slashes inside quoted test filter arguments so workspace path extraction does not misclassify them as out-of-workspace filesystem paths.
- **Fail-fast on non-git project paths (`src/kanban/{worktree.ts,worker.ts}`, `src/cli.ts`)**: detect non-git directories before worktree creation and fail fast with an actionable hint instead of raw `git` errors.

## [0.18.1] — 2027-01-01

Stop scanning file-edit code bodies in `extractPaths()` (eliminating false out-of-workspace approval prompts) and increase cold-start `Unknown model ID` retry backoff.

### Fixed

- **File-edit false-positive approval prompts (`src/acp/permissions.ts`, `test/permissions.test.ts`)**: for file-write/edit/delete/move tools (not shell/execute), `extractPaths()` now checks only recognized file-target path keys (`Path`, `path`, `file_path`, `TargetFile`, etc.) instead of regex-scanning code-body fields (`Content`, `Target`, `Replacement`, `Edits`, `old_string`, `new_string`, etc.), while falling back fail-closed to the full scan on unknown schemas.
- **Cold-start `Unknown model ID` retries (`src/acp/runner.ts`, `test/acp-backend.test.ts`)**: increase `DEFAULT_MODEL_APPLY_RETRY_DELAYS_MS` from `[1200, 2500]` to `[1500, 3000, 5000, 8000]` ms (~17.5s total) while keeping immediate fail-fast behavior on unadvertised model typos.

## [0.18.0] — 2027-01-01

Add 11-locale Telegram i18n (`telegram.language`), `--feedback-file` without silent truncation, zero-commit false-`done` protection, gated no-`origin` skip-push, and approval card/guardrail fixes.

### Added

- **11-locale Telegram i18n (`src/channels/telegram-i18n.ts`, `src/config.ts`, `src/channels/telegram.ts`, `src/daemon.ts`, `README.md`, `test/config.test.ts`, `test/daemon.test.ts`, `test/telegram.test.ts`)**: add `telegram.language` supporting `en` (default), `ru`, `es`, `de`, `fr`, `it`, `pt`, `nl`, `pl`, `zh-cn`, and `zh-tw` for approval cards, buttons, resolution suffixes, toasts, and compact notices, with live config reload and full key/placeholder parity tests.
- **No-truncation retry feedback & `--feedback-file` (`src/cli.ts`, `src/channels/ws-server.ts`, `src/kanban/state.ts`, `src/kanban/worker.ts`, `README.md`)**: stop silently cutting long `herald task retry --feedback` payloads (e.g. SQL DDL) mid-string, emit an explicit marker when hard limits are exceeded, and add `--feedback-file <path>` and `--feedback -` (stdin).
- **Local-only repo support in `gated` mode (`src/kanban/worker.ts`, `src/kanban/worktree.ts`, `test/worker-pipeline.test.ts`, `test/worktree.test.ts`)**: when no `origin` remote is configured, skip `git push` after `Judge: PASS`, record a `push_skipped` event/note, and finish the task as `done` instead of failing with exit 128. Real push failures when `origin` exists still fail as `push_failed`.

### Fixed

- **False `done` on zero-commit blocked exits (`src/kanban/worker.ts`, `test/worker-pipeline.test.ts`)**: guard against workers exiting normally with 0 new commits and blocker/needs-input text (transitioning to `blocked` instead of cascading dependent waves), while keeping legitimate read-only/`general` tasks working.
- **Head-first `Task done` summary truncation (`src/kanban/worker.ts`, `test/worker-pipeline.test.ts`)**: keep the opening lines of long `done` summaries and append `…` instead of slicing off the start mid-word.
- **`editPromptMessage` `400 MESSAGE_TOO_LONG` & stuck inline keyboards (`src/channels/telegram.ts`, `test/telegram.test.ts`)**: safely HTML-truncate near-4096-char approval prompts (`truncateHtml`) before appending the resolution status line, and explicitly pass `reply_markup: { inline_keyboard: [] }` (including on plain-text fallback) so Telegram always clears the buttons.
- **False-positive guardrail matches & triple-repeated approval cards (`src/acp/permissions.ts`, `src/channels/telegram.ts`, `test/permissions.test.ts`, `test/telegram.test.ts`)**: strip quoted prose flags on local `herald task` commands (handling `\"`/`\'` backslash escapes to prevent quote desync) and ignore safe quoted `-m` / `--message` URL paths (such as `/places`) during workspace-boundary path scans, while keeping real destructive commands, `git -C /outside`, `cat /etc/passwd`, and command substitutions strictly gated. Also deduplicate repeated title/command JSON fields in Telegram approval cards (`dedupeApprovalPreview`).

## [0.17.2] — 2026-12-31

Add compact Telegram notification formatting with `telegram.verbosity` (`quiet` / `normal` / `verbose`) and stop duplicate plain-text `Approval needed` notices in Telegram.

### Added

- **Compact Telegram notifications & verbosity (`src/config.ts`, `src/channels/telegram.ts`, `src/daemon.ts`, `README.md`, `test/config.test.ts`, `test/daemon.test.ts`, `test/telegram.test.ts`)**: add `telegram.verbosity: "quiet" | "normal" | "verbose"` (default `"normal"`). Full details and task IDs stay in `hub.db`, Web UI, and CLI (`herald task show <id>`). In `normal`, suppress `task_started`, `recovered`, and background Curator/reflection notices, render compact `done`/`failed`/`blocked`/`wave` cards (capped at ~350 chars with a `Details: herald task show <id>` hint when truncated), and cap approval previews at ~300 chars. In `quiet`, also suppress `done` notices.

### Fixed

- **Duplicate plain-text approval notices in Telegram (`src/daemon.ts`, `src/kanban/worker.ts`, `test/daemon.test.ts`, `test/worker-pipeline.test.ts`)**: exclude `"telegram"` from the plain-text `Approval needed for ...` broadcast so Telegram receives only the interactive inline-button prompt while `hub.db`, Web UI, and CLI keep the text notice.

## [0.17.1] — 2026-12-31

Fix macOS Seatbelt sandbox PTY slave access (`/dev/ttys*`) and duplicate Telegram replies from a `previewMessageId` microtask race.

### Fixed

- **macOS Seatbelt PTY slave access (`src/acp/sandbox.ts`, `test/sandbox.test.ts`)**: allow `(allow file-write* (regex #"^/dev/ttys[0-9]+$"))` alongside `/dev/ptmx` in `buildSeatbeltProfile()` so workers running with `guardrails.sandbox = "os"` can allocate pseudo-terminals and run shell commands on macOS without opening arbitrary `/dev/*` devices.
- **Duplicate Telegram replies (`src/channels/telegram.ts`, `test/telegram.test.ts`)**: update `turn.previewMessageId`, `turn.lastSentText`, and `turn.dirty` synchronously inside the `enqueueTurnApi()` callback so `deliverTurnFinal()` / `deliverTurnError()` never race ahead and send a second message when `turn_completed` or `turn_error` arrives while the preview `sendMessage` is still in flight. Also claim approval prompt resolution synchronously before awaiting `answerCallbackQuery`.

## [0.17.0] — 2026-12-31

Add one-command `herald upgrade` (Homebrew & SHA-256-verified standalone), Web UI `Check for updates` button (`POST /api/update-check`), and an embedded 25s H.264 demo walkthrough video on the website.

### Added

- **One-command self-upgrade (`src/upgrade.ts`, `src/cli.ts`, `test/upgrade.test.ts`, `test/cli.test.ts`)**: `herald upgrade [--check] [--dry-run] [--force] [--no-restart] [--target-version <v>] [--json]` detects Homebrew, standalone GitHub Release archives (`herald-darwin-*.zip` / `herald-linux-*.tar.gz` verified against `SHA256SUMS`), and source checkouts (refusing to mutate git checkouts). Restarts the login service after upgrading unless `--no-restart` is set, prints actionable ownership hints on Homebrew permission errors, and refuses non-operator `HERALD_ROLE`.
- **`herald update --json` (`src/cli.ts`)**: outputs structured `UpdateCheckResult` JSON and recommends `herald upgrade` first.
- **Web UI `Check for updates` (`src/channels/ws-api.ts`, `src/daemon-api.ts`, `src/daemon.ts`, `src/demo.ts`, `src/channels/web-ui/markup.ts`, `src/channels/web-ui/script-studio.ts`)**: adds bearer-gated `POST /api/update-check`, a `Check for updates` button in Settings, and updates `#update-badge` click-to-copy to `herald upgrade`.
- **Website demo walkthrough video (`website/assets/herald-demo.mp4`, `website/index.html`)**: embedded 25.5s `1280×800` H.264 (`843 KB`, `yuv420p`, `+faststart`) walkthrough covering Workspace, Judge timeline (`JUDGE ROUNDS: 2`), Worktree diff, Settings (`/sleep` + `Check for updates`), and Analytics.

## [0.16.0] — 2026-12-30

Add `herald_stats` and `herald_sleep` MCP tools, fix demo task judge-round metrics (`ISSUE-006`), and improve Whisper default bilingual question punctuation prompts.

### Added

- **MCP server tool parity (`src/mcp-server.ts`, `test/mcp-server.test.ts`)**: expose `herald_stats` (`GET /api/analytics?days=...`) and `herald_sleep` (read/set `runtime.preventSleep`: `off` | `while-busy` | `always` via `/api/config`) to external MCP clients.

### Fixed

- **Demo task judge-round metrics (`src/demo.ts`, `test/demo.test.ts`)**: seed `worker_started` and two `judge_verdict` task events for the completed PKCE task so the Task Detail Drawer reports `JUDGE ROUNDS: 2` matching its two timeline judge attempts (`ISSUE-006`).
- **Voice question-mark punctuation hints (`src/stt.ts`, `test/stt.test.ts`)**: add natural punctuation and `?` question examples to `DEFAULT_BILINGUAL_TECH_PROMPT` and `DEFAULT_RU_BILINGUAL_TECH_PROMPT` so Whisper better preserves question marks on spoken questions.

## [0.15.0] — 2026-12-30

Add secret-free portable profile backup/restore (`herald backup`, `herald restore`) and PR/standup Markdown reports (`herald task show --markdown`, `herald wave report`).

### Added

- **Portable secret-free backup & restore (`src/backup.ts`, `src/cli.ts`, `test/backup.test.ts`, `test/cli.test.ts`)**: `herald backup [output-path] [--stdout] [--json]` exports a deterministic format-v1 JSON bundle with SHA-256 checksums per file containing `config.json` (inline `slackWebhookUrl`/`discordWebhookUrl` stripped and `.env` secret values scrubbed), `soul.md`, `user.md`, `memory.md`, `projects/*/memory.md`, and text files in `skills/`, `workflows/`, and `hooks/`. Strictly excludes `.env*`, `daemon.token`, `hub.db*`, `logs/`, `media/`, `uploads/`, `.worktrees/`, binaries, files > 1 MB, and symlinks. `herald restore <file> [--force] [--dry-run] [--json]` verifies SHA-256 checksums and rejects unsafe/forbidden paths before writing, refuses overwrites without `--force`, and refuses non-operator `HERALD_ROLE`.
- **Markdown task & wave reports (`src/kanban/report.ts`, `src/cli.ts`, `test/cli.test.ts`)**: `herald task show <id> --markdown` prints a copy-pasteable PR/standup summary (status, workflow, duration, judge rounds, attempts table, commits, summary/error), and `herald wave report <id> [--json]` renders a wave progress table with blocked/failed notes.

## [0.14.2] — 2026-12-30

Refresh the looping Workbench demo GIF (425 KB), analytics screenshot, and website OG metadata to match `v0.14.1`.

### Changed

- **Visual assets & website metadata (`docs/assets/herald-demo.gif`, `website/assets/herald-demo.gif`, `website/assets/workbench-analytics.png`, `website/index.html`)**: rebuild the 4-frame looping demo GIF (Workspace, Interactive Diff Review, OS sandbox + `/sleep`, and per-project/model analytics) and refresh website meta/OG/Twitter descriptions.

## [0.14.1] — 2026-12-30

Fix Web UI issues found by gstack QA: dynamic toast readability dwell floor with click-to-dismiss, mobile topbar/chat header wrapping, automatic task-drawer close on section switch, and duplicate quota reset wording.

### Fixed

- **Toast readability & dismissal (`src/channels/web-ui/script-core.ts`, `test/web-ui.regression-1.test.ts`)**: replace fixed `3600ms` timeout with `Math.max(4000, words * 400 + 2000)` and allow clicking any toast to dismiss it immediately (`ISSUE-001`).
- **Mobile 375px header wrapping (`src/channels/web-ui/styles.ts`)**: wrap `.topbar-left/.topbar-center/.topbar-right`, `.panel-header`, `.panel-title-group`, and `.panel-actions` inside `@media (max-width: 720px)` with ellipsis on `#badge-worker` so `Approval needed`, `Light`, and `Lock` never overlap or clip (`ISSUE-002`, `ISSUE-003`).
- **Drawer auto-close on navigation (`src/channels/web-ui/script-studio.ts`)**: close any open Task Detail Drawer in `setSection()` when switching away from Workspace (`ISSUE-004`).
- **Quota reset copy (`src/channels/web-ui/script-core.ts`)**: avoid `"resets resetting now"` when a quota bucket is resetting (`ISSUE-005`).

## [0.14.0] — 2026-12-30

Add cross-platform system sleep prevention (`runtime.preventSleep`: `off` | `while-busy` | `always`) via `caffeinate` (macOS) and `systemd-inhibit` (Linux), switchable live from TUI, Telegram (`/sleep`), and Web UI Settings.

### Added

- **Cross-platform sleep inhibitor (`src/service/sleep-inhibitor.ts`, `src/config.ts`, `test/sleep-inhibitor.test.ts`)**: add `runtime.preventSleep` (`"off"` default, zero overhead when off; `"while-busy"` keeps the machine awake during hub turns or active worker tasks; `"always"` prevents idle sleep while the daemon runs) backed by `/usr/bin/caffeinate -i -w <pid>` on macOS and `systemd-inhibit` on Linux.
- **Unified `/sleep` control across Telegram, TUI, and Web UI (`src/hub/orchestrator.ts`, `src/daemon.ts`, `src/channels/tui.ts`, `src/channels/ws-api.ts`, `src/daemon-api.ts`, `src/demo.ts`, `src/channels/web-ui/{markup.ts,script-studio.ts}`)**: switch between `off`, `while-busy`, and `always` (aliases `on`, `busy`) live from Telegram, TUI, or Web UI **Settings & Cron** with persisted config and active awake-lock indicator.

### Fixed

- **Doctor macOS sandbox test on Linux CI (`test/doctor.test.ts`)**: guard the real `/usr/bin/sandbox-exec` availability test with `test.skipIf(process.platform !== "darwin")` so Ubuntu CI runners pass cleanly.

## [0.13.0] — 2026-12-30

Add CLI parity for `permissions set-sandbox`, offline `stats`, and `webhooks test`, verify OS sandbox binary availability in `herald doctor`, and add Web UI webhook event-filter toggles.

### Added

- **CLI parity (`src/cli.ts`, `test/cli.test.ts`)**: add `herald permissions set-sandbox <off|os> [--project <slug>]` (plus `sandbox:` line in `permissions list`), offline `herald stats [--days <1..90>] [--json]` reading `hub.db` directly, and `herald webhooks test [--json]`.
- **Doctor OS-sandbox check (`src/acp/sandbox.ts`, `src/doctor.ts`, `test/doctor.test.ts`)**: export `detectOsSandboxBackend()` and check `sandbox-exec` / `bwrap` availability inside `checkGuardrails` whenever `sandbox: "os"` is enabled globally or per project (keeps total check count at 20).
- **Web UI webhook event-filter toggles (`src/channels/ws-api.ts`, `src/daemon-api.ts`, `src/demo.ts`, `src/channels/web-ui/{markup.ts,script-studio.ts}`)**: validate and persist `webhookEvents` via `PATCH /api/config` and expose toggle buttons (`done`, `failed`, `blocked`, `approval`, `wave`) in the **Slack & Discord webhooks** card.

## [0.12.0] — 2026-12-30

Add per-project and per-model operational analytics tables, `/sandbox` and `/budget` TUI slash commands, and one-click clipboard copy on the Web UI update badge including `herald service install`.

### Added

- **Per-project & per-model analytics (`src/kanban/state.ts`, `src/channels/web-ui/{markup.ts,script-studio.ts}`, `test/kanban-state.test.ts`)**: extend `getAnalyticsSnapshot()` with `byProject` (done/failed/blocked/PRs/avg duration) and `byModel` (attempts/OK/issues/avg duration from `task_attempts`), rendered side by side in the Web UI **Analytics & Health** view.
- **TUI slash command parity (`src/channels/tui.ts`, `test/tui.test.ts`)**: add `/sandbox [off|os]` and `/budget [0–1000]` backed by `GET`/`PATCH /api/config` and registered in `TUI_COMMAND_CATALOG`.

### Changed

- **Web UI update badge UX (`src/channels/web-ui/script-studio.ts`)**: clicking the update badge copies `brew update && brew upgrade herald && herald service install` to the clipboard with a clear confirmation toast.
- **Docs & website (`README.md`, `website/index.html`)**: document `/sandbox` and `/budget` and bump site version metadata to `v0.12.0`.

## [0.11.0] — 2026-12-30

Add daily task budget guardrail (`runtime.maxTasksPerDay`), Web UI Settings controls and API for OS-level sandbox, daily budget, and Slack/Discord webhooks with `POST /api/notifications/test`, and live Desktop/Mobile QA layout polish.

### Added

- **Daily task budget guardrail (`src/config.ts`, `src/kanban/state.ts`, `src/daemon.ts`)**: add `runtime.maxTasksPerDay` (`0..1000`, `0` = unlimited) and `countTasksStartedSince()` to pause dispatching once the daily limit of started tasks is reached, resuming automatically the next day or when raised.
- **Web UI Settings & webhook test API (`src/channels/ws-api.ts`, `src/daemon-api.ts`, `src/channels/webhooks.ts`, `src/channels/web-ui/{markup.ts,script-studio.ts}`, `src/demo.ts`)**: configure `maxTasksPerDay` (with live `started today` counter) and `guardrails.sandbox` (`off` / `os`) directly from Settings; view Slack/Discord webhook status badges (never exposing URLs to the browser) and send a live test via `POST /api/notifications/test` (`WebhookNotifier.sendTest()`).

### Fixed

- **Settings grid polish & stale badge cleanup (`src/channels/web-ui/markup.ts`, `website/index.html`)**: make `Worktree retention (hours)` span the full row below `Quota floor` / `Daily task budget` (removing the orphan grid cell), and remove the outdated `v0.9.3` label from the landing page Guardrails Engine card. Verified zero console errors, zero failed requests, and zero horizontal overflow on both Desktop (`1440×900`) and Mobile (`390×844`).

## [0.10.0] — 2026-12-30

Add optional OS-level worker sandbox (`sandbox-exec` / `bwrap`), Interactive Diff Review with inline comments and Request changes in the Web UI Task Detail Drawer, Slack & Discord outgoing webhook notifications, and ACP backend report issue template.

### Added

- **Optional OS-level worker sandbox (`src/acp/sandbox.ts`, `src/config.ts`, `src/acp/runner.ts`, `src/daemon.ts`, `test/sandbox.test.ts`)**: set `guardrails.sandbox: "os"` (global or monotonic per-project override) to wrap non-general coding workers in macOS Seatbelt (`/usr/bin/sandbox-exec`) or Linux `bwrap` — denying reads of `~/.ssh`, `~/.aws`, `~/.gnupg`, `~/.kube`, `~/.docker`, `~/.config/gcloud`, `~/.netrc`, and hub `.env`/`daemon.token`, while restricting writes to the task worktree, `.git`, temp dirs, and standard runtime caches. Verified live against the macOS Seatbelt kernel.
- **Interactive Diff Review in Web UI (`src/channels/web-ui/{script-core.ts,script-workspace.ts,script-studio.ts,styles.ts}`)**: changed-file summary pills with `+N -M` stats and jump-to-file links, per-line `+` inline comment buttons, queued review comment tray with focus preservation, and one-click **Request changes** submitting formatted feedback via `POST /api/tasks/:id/retry`.
- **Slack & Discord outgoing webhooks (`src/channels/webhooks.ts`, `src/config.ts`, `src/daemon.ts`, `test/webhooks.test.ts`)**: configure `notifications.slackWebhookUrl` / `discordWebhookUrl` (or `SLACK_WEBHOOK_URL` / `DISCORD_WEBHOOK_URL` in `.env`) and `notifications.webhookEvents` (`done`, `failed`, `blocked`, `approval`, `wave`). Webhook URLs and secrets are redacted from payloads and error logs; delivery failures never crash the daemon.
- **ACP Backend Report template (`.github/ISSUE_TEMPLATE/acp_backend_report.md`)**: structured issue template for community reports on OpenCode, Gemini CLI, Claude Code ACP, and Codex ACP.

### Changed

- **Docs & landing page (`README.md`, `website/index.html`)**: document `guardrails.sandbox`, Slack/Discord webhooks, and Interactive Diff Review; update website metadata to `v0.10.0`.

## [0.9.12] — 2026-12-30

Add experimental ACP backend configs with compatibility matrix, production recipes gallery, SHA-256-verified one-line installer, TUI daemon/CLI version mismatch warning, and animated Workbench demo GIF for README and website.

### Added

- **ACP backend templates & compatibility matrix (`examples/acp-backends/`, `README.md`)**: ready-to-copy schema-valid configs for OpenCode, Gemini CLI, Claude Code (`@agentclientprotocol/claude-agent-acp`), and Codex (`@agentclientprotocol/codex-acp`) with `models: {}` and a clear Verified (`agy`) vs Experimental matrix.
- **Recipes gallery (`examples/recipes/README.md`)**: 5 copy-pasteable setups covering GitHub Issues → Kanban PR bot, zero-cost uptime monitoring, automated PR conflict rebasing, weekly dependency audits, and parallel feature waves.
- **One-line standalone installer (`scripts/install.sh`, `test/install-script.test.ts`)**: POSIX `sh` installer for macOS and Linux downloading the matching GitHub Release archive, verifying `SHA256SUMS`, preserving `examples/`, and linking `herald` into `~/.local/bin` (with `--dry-run`, `--version`, `--install-dir`, `--bin-dir`).
- **TUI daemon/CLI version mismatch warning (`src/channels/tui.ts`)**: detect when the running daemon reports a different version than the CLI binary and print an actionable `herald service install` notice on startup and `/status`.
- **Animated demo GIF (`docs/assets/herald-demo.gif`, `website/assets/herald-demo.gif`)**: 596 KB dark-mode Workbench demo loop captured from `herald demo` (wave DAG, composer, Task Detail Drawer, live approval flow, Settings, Analytics & Health) featured at the top of `README.md`.

### Changed

- **Docs & website (`README.md`, `website/index.html`)**: add one-line installer tab and section, link recipes and ACP backend matrix, and update landing page version metadata to `v0.9.12`.

## [0.9.11] — 2026-12-30

Send rich task completion notices with project, title, branch, PR URL, commits, and redacted final summary tail; preserve final report tails in `result_summary`; branch new worktrees from updated `origin/<defaultBranch>` when local is behind or diverged; and keep workers on (and sync/push) the active feature branch.

### Fixed

- **Silent task completion notices (`src/kanban/worker.ts`)**: replace bare `Task <id> done` with `formatDoneNotice()`, keeping the `Task <id> done` prefix for TUI/Web UI notice detection while adding `(<projectSlug>): <title>`, `· branch: <branch>` (with `(pushed)` in gated mode), `· PR: <url>`, up to 5 commit bullets, and a redacted final summary excerpt across TUI, Web UI, and Telegram.
- **Truncated final reports in `result_summary` (`src/kanban/worker.ts`)**: add `extractFinalSummaryExcerpt()` and switch `buildSummary()` from head truncation to tail preservation so intermediate ACP waiting/progress chatter no longer pushes the final report out of `tasks.result_summary` or completion notifications.
- **Stale local default branch used as worktree base (`src/kanban/worktree.ts`)**: add `resolveDefaultBaseRef()` and use it in `ensureTaskWorktree()` after `git fetch origin <defaultBranch>`, so new worktrees start from `origin/<defaultBranch>` whenever local is behind or diverged while keeping local when it is at or ahead of origin.
- **Worker branch drift before gated push (`src/kanban/worker.ts`, `src/kanban/worktree.ts`)**: instruct workers to stay on the assigned branch unless requested otherwise, add `getCurrentWorktreeBranch()`, and sync `wt.branchName` + `tasks.branch_name` to the checked-out non-default branch before Stage 3 push and completion.

## [0.9.10] — 2026-12-30

Add Web UI Voice input (STT) settings card, prevent stale defaults flashing in Settings before `/api/config` loads, add `mobile-web-app-capable` PWA meta tag, and choose locale-aware bilingual voice prompts during `herald voice setup`.

### Added

- **Web UI Voice input (STT) card (`src/channels/web-ui/markup.ts`, `src/channels/web-ui/script-studio.ts`)**: configure `voice.language`, `voice.model`, and `voice.initialPrompt` directly from Settings & Automation with live backend status badge.
- **Locale-aware bilingual voice prompt (`src/stt.ts`, `src/cli.ts`)**: `defaultBilingualPromptForLanguage()` picks a Russian-lead bilingual prompt (`DEFAULT_RU_BILINGUAL_TECH_PROMPT`) for `ru` or `auto` under `ru_*` locales so Whisper auto-detect keeps Russian in Cyrillic while preserving English technical terms in Latin script.

### Fixed

- **Settings loading flash (`src/channels/web-ui/markup.ts`, `src/channels/web-ui/script-studio.ts`)**: show a loading placeholder until `/api/config` arrives instead of briefly rendering hardcoded defaults (`1 (sequential)`, `workspace`, `0` projects).
- **Deprecated PWA meta warning (`src/channels/web-ui/index.ts`)**: add `<meta name="mobile-web-app-capable" content="yes">` alongside the Apple tag to silence Chromium's deprecation warning.

## [0.9.9] — 2026-12-30

Strengthen hub coordinator-first guardrails and add root-cause, test, diff-hygiene, docs, and security checklists to worker and judge prompts.

### Changed

- **Coordinator-first hub system prompt (`src/hub/prompt.ts`)**: instruct the hub chat session to delegate bugfixes, features, refactors, and releases to Kanban tasks (`--complex` for tricky bugs, UI/TUI/terminal/concurrency, or architecture) instead of editing repositories ad-hoc on a lighter hub model, register unlisted repositories via `project add` first, and follow root-cause analysis + line-by-line `git diff` review whenever making explicitly requested inline edits.
- **Worker & judge quality checklists (`src/kanban/worker.ts`)**: require workers to trace root causes, check sibling call sites, add regression tests, and inspect their full `git diff` for stray edits / dead code / `--help` & README drift; give judges an explicit 5-point checklist (root cause, tests, diff hygiene, user surface & docs, security).

## [0.9.8] — 2026-12-30

Harden TUI dock rendering against glyph-width scroll jumps, add DECAWM auto-wrap protection and terminal mode recovery on `Ctrl+L`, expand Kitty/Cyrillic/Alt-Backspace key handling, finish voice gating across slash palette and `/help`, add multilingual voice language/prompt configuration (`auto`, `herald voice language`, `/voice lang`, `voice.initialPrompt`), fix `voice setup` stdin and `update_check` cache invalidation, and document voice CLI/options.

### Added

- **Multilingual voice language & mixed-language prompt (`src/config.ts`, `src/stt.ts`, `src/cli.ts`, `src/channels/ws-api.ts`, `src/daemon-api.ts`, `src/channels/tui.ts`)**: added `voice.initialPrompt` (passed as `--initial-prompt` / `--prompt` / `--initial_prompt`) to preserve English technical terms during mixed-language dictation, normalized `voice.language: "auto"` to auto-detection (omitting `--language` for `mlx_whisper`), added `herald voice language [auto|<code>] [--prompt <text> | --clear-prompt]`, interactive language/prompt setup in `herald voice setup`, `voice` support in `GET`/`PATCH /api/config`, and `/voice lang [auto|<code>]` in TUI.

### Fixed

- **TUI dock auto-wrap & glyph width protection (`src/channels/tui.ts`, `src/channels/tui-editor.ts`)**: wrap dock renders in DECAWM disable/enable (`\x1b[?7l` / `\x1b[?7h`, restored on exit), clamp every streaming line to terminal width, replace the ambiguous `🎙` recording indicator with `●`, treat VS16 emoji bases (`⚠️`, `▶️`, etc.) as width 2 in `stringDisplayWidth`, and expand raw `\t` characters to 2 spaces in `MultiLineEditor.renderViewport`.
- **Terminal mode recovery (`src/channels/tui.ts`)**: re-emit bracketed paste, Kitty keyboard, and `modifyOtherKeys` sequences on `Ctrl+L` and `/clear` so accidental iTerm2 `Cmd+R` (Reset) can be recovered without restarting `herald chat`; evaluate `terminalModesEnable()` lazily to avoid circular-import TDZ errors.
- **Kitty/iTerm2 key parsing (`src/channels/tui-editor.ts`)**: strip CapsLock/NumLock modifier bits (`64`/`128`) in CSI-u, navigation CSI, and `modifyOtherKeys` Enter sequences; support keypad Enter (`57414u`), modified Backspace (`127;2u`/`127;3u`/`127;5u`/`8;5u`), `\x1b\x7f` (Alt+Backspace), uppercase Cyrillic `Ctrl+К`, Cyrillic `Ctrl+О` (newline), and Cyrillic `Alt+Н`/`Alt+Т`.
- **Voice gating, `recordCommand`, and startup race (`src/channels/tui.ts`, `src/channels/tui-banner.ts`, `src/channels/cli-chat.ts`, `src/cli.ts`)**: propagate `voice.recordCommand` into `runCliChat`/`detectTuiRecorder`, probe `/api/voice/status` on connect/reconnect instead of every 5s poll, await voice status on early `Ctrl+R` instead of racing, and hide `/voice` in the slash palette and `/voice`/`Ctrl+R` in `/help` when voice is unavailable.
- **STT timeout & platform hint (`src/stt.ts`)**: honor explicit `platform`/`arch` options in `getVoiceStatus` and raise `DEFAULT_STT_TIMEOUT_MS` to 300s so first-time `mlx-community/whisper-large-v3-turbo` downloads do not time out.
- **`herald voice setup` stdin handling & help text (`src/cli.ts`)**: read prompts from `io.stdin` with EOF handling (`end`/`close`) instead of hardcoded `process.stdin`, offer `brew install uv` on Apple Silicon when neither `uv` nor `pipx` is installed, and place `voice` cleanly after `doctor` in `--help`.
- **Stale `update_check` cache (`src/update-check.ts`)**: invalidate the cached npm check immediately when `currentVersion` changes after an upgrade.

### Docs

- **Voice CLI & config (`README.md`)**: document `herald voice [status|setup|language]`, `voice.model`, `voice.language` (`auto` / ISO code), `voice.initialPrompt`, `/voice lang`, the `voice input` doctor check, and automatic hiding of TUI voice hints when unconfigured.

## [0.9.7] — 2026-12-30

Fix TUI dock overflow on streaming+queue redraws, footer hint width math, Kitty/iTerm2 navigation & Enter sequences, Cyrillic Ctrl+К mapping, and default `mlx_whisper` model selection.

### Added

- **Configurable STT model (`voice.model` in `src/config.ts`, `src/stt.ts`)**: optional `voice.model` passed via `--model` to `mlx_whisper` and `whisper`.

### Fixed

- **TUI dock height overflow (`src/channels/tui.ts`)**: reserve the queued-message row before sizing `streamingLines` and decrement `remaining` by `streamingLines.length` so the live dock never exceeds `maxDockRows` and scrolls the terminal on keypress.
- **TUI footer hint display width (`src/channels/tui.ts`)**: use `visibleWidth(hints)` instead of `hints.length` when computing footer padding so emoji hints like `🎙` cannot cause a line wrap.
- **Kitty/iTerm2 key parsing (`src/channels/tui-editor.ts`)**: handle modifier `1` and `:eventType` press suffixes on CSI navigation keys (`A`/`B`/`C`/`D`/`H`/`F`) and CSI-u sequences (`13;1:1u`), ignore `:3` key-release events, and map Cyrillic `к` (`1082`) to `Ctrl+R`.
- **`mlx_whisper` default model (`src/stt.ts`)**: pass `--model mlx-community/whisper-large-v3-turbo` by default instead of letting `mlx_whisper` fall back to `whisper-tiny`.

## [0.9.6] — 2026-12-30

Cleaner TUI footer & queue ordering, platform-aware voice setup/doctor checks, and macOS network volume TCC metadata.

### Added

- **`herald voice status` & `herald voice setup [--yes]` (`src/cli.ts`)**: checks local STT backend and microphone recorder availability and offers one-step installation on Apple Silicon (`uv tool install mlx-whisper` / `pipx install mlx-whisper` and `brew install ffmpeg`). Added `herald voice setup` to `herald init` `nextSteps`.
- **Voice input check in `herald doctor` (`src/doctor.ts`, `src/stt.ts`)**: reports `ok`, `skip` (when disabled), or `warn` with platform-aware install hints (`getVoiceInstallHint`, `getRecorderInstallHint`).
- **macOS network volume TCC description (`src/service/macos-launcher.ts`)**: added `NSNetworkVolumesUsageDescription` to `Herald.app` `Info.plist`.

### Changed

- **TUI footer & `/help` (`src/channels/tui.ts`, `src/channels/tui-banner.ts`)**: simplified the left status line to `● <profile>` (showing `active` / `ready` counts only when non-zero, and `reconnecting` / `disconnected` only on disconnect), replaced `Shift+Enter newline · Ctrl+O tools` with `Ctrl+R voice · /help` (hidden automatically when voice input is unavailable), gated `/voice` and `Ctrl+R` when voice is not configured, and documented `/voice` + `Ctrl+R` in `/help`.

### Fixed

- **TUI queued message ordering (`src/channels/tui.ts`)**: messages sent while a turn is active are now held in `pendingQueuedMessages` and committed to scrollback after the active turn finishes instead of appearing above its reply; the `queued (#N behind active turn · /stop to cancel)` notice now renders in the live dock and clears cleanly on `/stop`.

## [0.9.5] — 2026-12-29

Vibrant aurora & prismatic website upgrade with a scroll-morphing particle constellation canvas, live Patchbay architecture schematic with SMIL traveling light packets, pointer-tracking spotlights, safe DOM syntax highlighting, and tightened WCAG AA contrast.

### Added

- **Scroll-morphing particle constellation canvas (`website/index.html`, `website/app.js`, `website/styles.css`)**: deterministic seeded `mulberry32` 2D canvas (`#ambient-canvas`) transitioning smoothly across 5 scroll formations (orbital constellation → lattice → dimmed screenshot halo → flowing stream → beacon) with pointer repulsion, DPR capped at 2, `visibilitychange` pause, and single static frame under `prefers-reduced-motion`.
- **Live Patchbay architecture schematic (`#architecture`, `#patchbay-svg`)**: full-width topology diagram linking `Terminal TUI`, `Web PWA`, `Telegram Voice`, and `IDE MCP` through the glowing `Herald Daemon` hub to parallel worktrees, read-only judge, and PR/auto-prune delivery, with multi-hue SMIL `<animateMotion>` signal packets and interactive flow filters (`All Signals`, `Parallel Wave`, `Voice → PR`, `Approval Gate`). SMIL animations pause on `prefers-reduced-motion` and hidden tabs.

### Changed

- **Aurora dark & prismatic light themes + kinetic polish (`website/styles.css`, `website/app.js`)**: upgraded to a luminous cyan/sky/violet/coral palette on obsidian-indigo (`#070912`) with drifting ambient aurora layers (`0%`/`100%` identical keyframes), pointer-tracking spotlight sheens, GPU-composited waveform animation (`scaleY`), safe DOM-based JSON syntax highlighting in MCP Tool Explorer (zero `innerHTML`), scroll-reveal anchor safety, live `<meta name="theme-color">` sync, and tightened light-mode WCAG AA contrast (`#047857`, `#0f766e`, `#92400e`, `#475569`).
- **Website tests (`test/website.test.ts`)**: added assertions for `#ambient-canvas`, `#architecture`, `#patchbay-svg`, `<animateMotion`, and `pauseAnimations` reduced-motion handling.

## [0.9.4] — 2026-12-29

Interactive product website redesign with a live SVG Wave DAG simulator, Guardrails Sandbox, Voice → Wave demo, MCP Tool Explorer, macOS `Herald.app` architecture & Worktree GC visualizer, and updated example config guardrails.

### Changed

- **Interactive product website (`website/index.html`, `website/styles.css`, `website/app.js`)**: redesigned the static zero-CDN GitHub Pages landing page with an asymmetric split hero featuring a live 3-scenario simulator (`Parallel Wave`, `Rebase + Approval` with working **Approve once** / **Deny** controls, `Voice → Wave`), a 12-column interactive Bento grid (Guardrails Sandbox matching `v0.9.3` default regexes and `AUTO_REQUIRE_HUMAN_PATTERNS`, animated local `mlx_whisper` Voice → Wave demo, MCP Tool Explorer for 5 stdio JSON-RPC tools, inline SVG `launchd → Herald.app → /opt/homebrew/bin/herald` diagram + Worktree GC simulator), single-clock scroll-driven progress hairline and 5-step pipeline rail, JSON-LD `SoftwareApplication` metadata, accessible lightbox focus handling, and full mobile (`390px`) + light/dark + `prefers-reduced-motion` support.
- **Example config guardrails (`examples/personal-direct.config.json`, `examples/work-pr-gated.config.json`)**: updated `denyPatterns` and `requireApprovalPatterns` to match the `v0.9.3` defaults so `herald init --template ... && herald doctor` reports zero guardrail warnings.
- **Website tests (`test/website.test.ts`)**: added assertions for interactive section IDs, valid JSON-LD, zero bare `ease-in`, reduced-motion & light theme CSS, no `innerHTML` sinks, and zero external CDN URLs.

## [0.9.3] — 2026-12-29

Human-approved feature-branch force-push guardrails (with hard-denied `main`/`master` protection), upgrade-safe macOS LaunchAgent resolution with a persistent `Herald.app` TCC-stable launcher, `herald doctor --fix` auto-migration, and npm `homepage` pointing to the GitHub Pages site.

### Added

- **Persistent macOS `Herald.app` TCC launcher (`src/service/macos-launcher.ts`)**: compiles a minimal POSIX supervisor (`posix_spawn` + `waitpid` with signal-mask-safe `SIGTERM`/`SIGINT`/`SIGHUP` forwarding and `POSIX_SPAWN_SETSIGMASK`) once into `~/Library/Application Support/Herald/Herald.app` (`LSUIElement=true`, stable bundle ID and ABI stamp). Never recompiles when the ABI version matches, so macOS TCC permissions for `~/Desktop`, `~/Documents`, and `~/Downloads` survive `brew upgrade herald`. Gracefully skipped on Linux or when Xcode Command Line Tools are absent (`xcode-select -p` check avoids GUI prompts). Opt out with `--no-app-launcher`.
- **Upgrade-safe Homebrew binary resolution (`src/service/command.ts`)**: `resolveStableExecutablePath` maps versioned Cellar paths (`/opt/homebrew/Cellar/...`, `/usr/local/Cellar/...`) to stable symlinks (`/opt/homebrew/bin/...`, `/opt/homebrew/opt/...`) for both standalone and source installs.
- **`herald doctor` checks & `--fix` auto-migration (`src/doctor.ts`, `src/cli.ts`)**: adds `guardrails` and `macos-tcc` checks plus stale Cellar plist detection; `herald doctor --fix` atomically migrates legacy `git\s+push\s+.*--force` `denyPatterns` (preserving default `requireApprovalPatterns`) and repairs stale/unwrapped macOS launchd plists.
- **npm package `homepage`**: set `"homepage": "https://domovikfuture.github.io/antigravity-herald/"` in `package.json`.

### Changed

- **Force-push guardrails (`src/config.ts`, `src/acp/permissions.ts`, `src/hub/prompt.ts`)**: default `denyPatterns` now hard-deny `--no-verify` and force-pushes targeting `main`/`master` (including `--force`, `--force-with-lease`, `--force-if-includes`, bundled short flags like `-uf`, plus-refspecs like `+main`/`+HEAD:main`, global git flags like `git -C . push`, and backslash-escaped `\-f`/`-\f`). Feature-branch force-pushes move to `requireApprovalPatterns` and `AUTO_REQUIRE_HUMAN_PATTERNS` so they always require explicit human approval (never auto-approved, never delegated to the AI supervisor, never suggested as permanent allow rules). Hub system prompt updated accordingly.

### Fixed

- **Launchd plist helpers (`src/service/launchd.ts`)**: added optional `associatedBundleIdentifier`, `processType`, and `parseLaunchdProgramArguments` while keeping default rendered plists byte-identical.

## [0.9.2] — 2026-12-29

Static English product website hosted on GitHub Pages (`https://domovikfuture.github.io/antigravity-herald/`) with fresh `v0.9.1` Workbench screenshots and OpenGraph social preview card.

### Added

- **Product website (`website/`) & GitHub Pages workflow (`.github/workflows/pages.yml`)**: zero-dependency dark/light landing page in the Workbench visual system featuring an interactive 4-view screenshot switcher (`Workspace Dark`, `Workspace Light`, `Execution Timeline`, `Analytics & Health`) with lightbox zoom, 5-step task pipeline, feature grid, `herald mcp serve` JSON snippet, comparison table, tabbed install commands, `og-card.png` (1200×630), and automatic `Deploy Pages` workflow on `main`.
- **Website verification test (`test/website.test.ts`)**: checks asset presence, local `src`/`href` integrity, OpenGraph & canonical tags, absence of external CDN dependencies, and valid `app.js` syntax.

### Changed

- **Refreshed README screenshots (`docs/assets/web-ui-*.png`)**: updated with fresh `v0.9.1` captures showing SVG wave DAG, **Mic** button, **Open PR ↗**, and stepped **Execution timeline**, and linked the live website from `README.md`.

## [0.9.1] — 2026-12-29

Local voice input across Telegram, Web UI, and TUI, visual SVG wave dependency graphs, stepped attempt timelines in the Task Drawer, and installable mobile PWA support with a Tailscale Serve guide.

### Added

- **Voice input across Telegram, Web UI, and TUI** (`src/stt.ts`, `src/config.ts`, `src/channels/ws-api.ts`, `src/daemon-api.ts`, `src/channels/telegram.ts`, `src/channels/tui.ts`, `src/channels/web-ui/*`): shared local shell-free STT engine auto-detecting `mlx_whisper`, `whisper-cli`/`whisper-cpp` (with automatic `ffmpeg` WAV transcoding), `whisper`, or custom `voice.command` (`{file}`/`{lang}` placeholders, `buildSafeAcpEnv()`, secret redaction). Adds `GET /api/voice/status`, `POST /api/voice/transcribe`, inbound Telegram `voice`/`audio` transcription, Web UI **Mic** button (`MediaRecorder` with Web Speech API fallback), and TUI **`Ctrl+R`** / **`/voice`** recording (`rec`/`sox`/`ffmpeg`, live footer timer, `Esc` cancel).
- **Visual SVG wave DAG & stepped Execution Timeline** (`src/channels/web-ui/script-workspace.ts`, `src/channels/web-ui/styles.ts`): renders a cycle-safe, clickable inline SVG dependency graph above Kanban for waves with 2+ tasks, and upgrades the Task Detail Drawer attempts list into a vertical stepped **Execution timeline** showing stage, model, duration, verdict, and summary.
- **Installable Mobile PWA & Tailscale guide** (`src/channels/web-ui/pwa.ts`, `src/channels/web-ui/index.ts`, `src/channels/web-ui/styles.ts`, `src/channels/ws-server.ts`, `README.md`): serves `/manifest.webmanifest`, `/icon.svg`, and a minimal `/sw.js` (never caches `/api/*`, `/ws`, or `/health`), adds mobile safe-area inset styles and standalone meta tags, updates CSP to allow `wss:` and `media-src blob:`, and documents private `tailscale serve` access (with explicit warning against `tailscale funnel`).

## [0.9.0] — 2026-12-29

Safe git worktree GC with saved diff snapshots, PR/MR integration on task cards, operational analytics + attempt history, zero-dependency `herald mcp serve`, double-`Esc` TUI input clear, and an interactive `herald demo`.

### Added

- **Worktree GC & saved diff snapshots** (`src/kanban/worktree-gc.ts`, `src/db.ts`, `src/daemon.ts`, `src/cli.ts`, `src/channels/ws-api.ts`): adds DB Migration 7 (`tasks.pr_url`, `tasks.final_diff`, `tasks.final_commits_json`, `tasks.worktree_pruned_at`, `task_attempts`), `runtime.worktreeRetentionHours` (default `48`, `0` disables), periodic background sweep (60s startup + every 6h), `herald worktree list|prune [--dry-run] [--all] [--force] [--delete-branches] [--project <slug>] [--json]`, `GET /api/worktrees`, `POST /api/worktrees/prune`, Web UI retention input + **Prune completed** button, and automatic snapshot fallback in `GET /api/tasks/:id/diff` (`saved snapshot` badge). Never removes dirty or unpushed/unmerged worktrees unless `--force` is passed.
- **PR/MR integration** (`src/kanban/pr.ts`, `src/kanban/worker.ts`, `src/config.ts`, `src/channels/ws-server.ts`, `src/channels/web-ui/script-workspace.ts`): adds `projects[].prMode` (`none|draft|ready`) and `projects[].prCommand`, automatic PR URL extraction from worker output, optional post-push `gh pr create` (with `gh pr view` fallback when already open) or custom `prCommand`, strict `http:`/`https:` validation, `POST /api/tasks/:id/pr`, `--pr <url>` on `herald task complete|done`, and clickable `PR ↗` badges / **Open PR ↗** drawer buttons.
- **Operational analytics & attempt tracking** (`src/kanban/state.ts`, `src/channels/ws-api.ts`, `src/channels/web-ui/*`): records every worker turn, judge round, and finalizer run in `task_attempts`; adds `GET /api/analytics?days=7|30`, `GET /api/tasks/:id/attempts`, compact **Attempts** pills in Task Drawer, and renames the tab to **Analytics & Health** with 4 KPI tiles, a pure-CSS daily bar chart, and top approval triggers.
- **Herald as an MCP server (`herald mcp serve`)** (`src/mcp-server.ts`, `src/cli.ts`, `README.md`): zero-dependency stdio JSON-RPC 2.0 server proxying 10 tools (`herald_list_projects`, `herald_list_tasks`, `herald_get_task`, `herald_create_task`, `herald_create_wave`, `herald_list_waves`, `herald_cancel_task`, `herald_unblock_task`, `herald_search_memory`, `herald_get_usage`) to the running local daemon via `daemon.token`.
- **Double-`Esc` TUI input clear** (`src/channels/tui.ts`): pressing `Esc` twice within 1 second clears non-empty composer text, showing a `Press Esc again to clear input` footer hint after the first press; typing any character disarms it.

### Changed

- **Interactive `herald demo`** (`src/demo.ts`): approvals now resolve once and advance the task to `done` with a demo PR link & saved diff (preventing infinite Approve clicks), newly created/unblocked/retried tasks simulate `ready` → `in_progress` → `done`, and **Prune completed** updates the worktree list live.

## [0.8.1] — 2026-12-29

Public launch kit, upgraded README with live Workbench screenshots and honest ACP backend docs, and open-source community files (`SECURITY.md`, `CONTRIBUTING.md`, GitHub issue templates).

### Added

- **Demo Workbench screenshots** (`docs/assets/web-ui-dark.png`, `docs/assets/web-ui-light.png`, `docs/assets/web-ui-drawer.png`): captured directly from `herald demo` (dark/light workspace and task detail drawer).
- **Open-source community files**: added `SECURITY.md`, `CONTRIBUTING.md`, `.github/ISSUE_TEMPLATE/bug_report.md`, and `.github/ISSUE_TEMPLATE/feature_request.md`.

### Changed

- **README launch upgrade** (`README.md`): added hero Workbench screenshots, 10-second `herald demo` callout, **Why herald?** comparison table, clarified Prerequisites (Bun is not required for Homebrew/standalone binaries), honest **Custom ACP backends (experimental)** section (`acp.command`), and **Troubleshooting & FAQ**.

## [0.8.0] — 2026-12-29

60-second first impression (`herald demo`, `herald quickstart`, `herald doctor --fix`, `herald uninstall`) and Web UI 1.0 polish (Wave progress bar and in-UI Cron job creation/deletion).

### Added

- **Offline demo mode (`herald demo`)** (`src/demo.ts`, `src/cli.ts`): boots an ephemeral local Workbench Web UI backed by an isolated temp SQLite database, realistic seeded chat/wave/approval/blocked/quota/memory/skills/cron data, and an offline mock ACP runner (zero credentials, Telegram, or repositories needed). Cleans up automatically on exit.
- **One-step `herald quickstart`** (`src/cli.ts`): initializes `~/.herald`, detects the current git repository, auto-populates `worktreeSetup` and deduplicated project facts via `inspectProjectRepo()`, installs the background service, and opens the Web UI.
- **`herald doctor --fix` & `herald uninstall`** (`src/cli.ts`): `--fix` creates missing directories and tightens private file permissions (`0600`/`0700`) before running diagnostics; `uninstall` cleanly removes the `launchd`/`systemd` service and requires `--yes` with `--purge` before deleting `<home>`.
- **Wave progress bar in Web UI** (`src/channels/web-ui/markup.ts`, `styles.ts`, `script-workspace.ts`, `script-studio.ts`): renders `#waves-bar` above the Kanban board showing `done/total` progress and a **Cancel wave** button (`POST /api/waves/:id/cancel`) whenever wave tasks exist.
- **Cron creation & deletion in Web UI & API** (`src/channels/ws-api.ts`, `src/daemon-api.ts`, `src/channels/web-ui/markup.ts`, `script-studio.ts`): adds `POST /api/cron` and `DELETE /api/cron/:id` plus the `#add-cron-form` (`prompt` or `script` jobs) and **Delete** buttons in **Settings & Cron**.

### Fixed

- Ensure `<home>/projects/<slug>` directory exists before atomic `memory.md` writes during `herald quickstart` and `onboardProject` (`src/cli.ts`, `src/daemon-api.ts`).

## [0.7.0] — 2026-12-29

Deterministic project auto-onboarding, task waves with dependency DAG validation & completion rollups, and the `/intake` wave-planning command.

### Added

- **Deterministic project auto-onboarding** (`src/project-onboard.ts`, `src/cli.ts`, `src/channels/ws-api.ts`, `src/daemon-api.ts`, `src/channels/web-ui/script-studio.ts`): read-only repository inspector (never reads `.env*` contents) detecting lockfile/package manager (`bun`/`pnpm`/`yarn`/`npm`/`cargo`/`go`), root env filenames for `worktreeSetup.symlinkFiles`, `package.json` scripts, framework/doc markers (`next.config.*`, `playwright.config.*`, `docs/wiki`, `AGENTS.md`, `CLAUDE.md`), and default branch. Exposed via `herald project onboard <slug> [--write] [--force] [--json]`, `POST /api/projects/:slug/onboard`, and the **Auto-detect** button in Web UI **Settings & Cron**.
- **Task waves & dependency DAG delivery** (`src/db.ts`, `src/kanban/state.ts`, `src/daemon.ts`, `src/cli.ts`, `src/channels/ws-server.ts`, `src/channels/web-ui/script-workspace.ts`): adds DB Migration 6 (`tasks.wave_id` + index), atomic `createWaveTasks()` resolving symbolic `dependsOn` keys with cycle and unknown-reference detection, `getWaveSummary()` / `listWaves()` / `cancelWave()`, `herald wave create|list|show|cancel`, `--wave <id>` on `task create`/`list`, REST endpoints `GET /api/waves`, `POST /api/waves`, `POST /api/waves/:id/cancel`, `GET /api/tasks?wave=<id>`, deduplicated `🏁 Wave <id> finished` notice + desktop notification, and `wave:<id>` pills on Kanban cards and Task Detail Drawer.
- **`/intake` smart wave planner** (`src/hub/orchestrator.ts`, `src/hub/prompt.ts`, `src/channels/tui.ts`, `src/channels/tui-banner.ts`, `src/channels/web-ui/script-core.ts`): decomposes a goal into proposed tasks across configured projects (or `general`), specifies `complexity` and `dependsOn`, and outputs a `herald wave create` JSON spec for confirmation before queuing (following `plan-before-queue`). Updates the hub prompt with `herald wave` and `herald project onboard` commands.

## [0.6.1] — 2026-12-29

macOS desktop notifications, retry with feedback & Follow-up task creation, Web UI project & `worktreeSetup` management, chat noise filter, and non-blocking update check.

### Added

- **macOS desktop notifications** (`src/channels/desktop-notify.ts`, `src/config.ts`, `src/daemon.ts`, `src/channels/ws-api.ts`, `src/daemon-api.ts`, `src/channels/web-ui/*`): sends native macOS notifications via `osascript` `on run argv` (zero AppleScript interpolation, 15s per-key dedup, silent no-op on non-macOS or when `HERALD_DISABLE_DESKTOP_NOTIFY=1`) for approvals, blocks, completions, and failures. Controlled by `notifications.desktop` (default `true`) and `#setting-desktop-notify` in **Settings & Cron**.
- **Retry with feedback & Follow-up tasks** (`src/kanban/state.ts`, `src/channels/ws-server.ts`, `src/cli.ts`, `src/channels/web-ui/*`): adds optional `feedback` to `retryTask()`, `POST /api/tasks/:id/retry`, and `herald task retry <id> --feedback "..."` (appended to task instructions and recorded in the `retried` event). Adds `#retry-feedback-form` (with draft/focus preservation) and a **Follow-up** button in the Task Detail Drawer that pre-fills a linked new task.
- **Projects & `worktreeSetup` management in Web UI** (`src/channels/ws-api.ts`, `src/daemon-api.ts`, `src/channels/web-ui/*`): adds `POST /api/projects` and `PATCH /api/projects/:slug/setup` (rejecting `"general"`, duplicate slugs, missing directories, absolute paths, and `..` traversal) plus the **Projects & worktree setup** card in **Settings & Cron**.
- **Chat noise filter** (`src/channels/web-ui/markup.ts`, `src/channels/web-ui/script-core.ts`, `src/channels/web-ui/script-workspace.ts`, `src/channels/web-ui/script-studio.ts`): adds `All | Chat | Events` segmented filter (`#chat-filter-seg`, persisted in `localStorage`) to hide or isolate system notice chips in the Web UI transcript.
- **Non-blocking update check** (`src/update-check.ts`, `src/daemon.ts`, `src/channels/ws-server.ts`, `src/cli.ts`, `src/channels/tui.ts`, `src/channels/web-ui/*`): checks npm for newer `antigravity-herald` releases once per 24h (cached in SQLite `hub_state`), adds `herald update` CLI command, and surfaces subtle update badges in the Web UI topbar and TUI `/status` when a newer version is available.

## [0.6.0] — 2026-12-29

Autonomous workers (`worktreeSetup`, `complexWorker` routing, `workerFallback`), quota-budget guard (`runtime.quotaFloorPct`), warm AI supervisor pooling (`WarmSupervisorPool`), general non-git tasks (`projectSlug: "general"`), manual task completion (`herald task complete` + Web UI **Mark done**), and TUI queued-message visibility.

### Added

- **Declarative per-project `worktreeSetup`** (`src/config.ts`, `src/kanban/worktree.ts`, `src/kanban/worker.ts`): configure `symlinkFiles` (relative paths only; rejects absolute paths and `..` traversal), a one-time `setupCommand` guarded by `<git-dir>/.herald-setup-done`, and `timeoutSec` (default `300`) so fresh worktrees receive `.env*` files and dependencies before the worker starts.
- **`complexWorker` routing & `models.workerFallback`** (`src/db.ts`, `src/kanban/state.ts`, `src/daemon.ts`, `src/kanban/worker.ts`, `src/cli.ts`, `src/channels/ws-server.ts`, `src/channels/web-ui/*`): adds DB Migration 5 (`tasks.complexity: 'normal' | 'complex'`, safely guarded for partial legacy schemas), `--complexity normal|complex` / `--complex` CLI flags, Web UI selector & `complex` badge, routes `complex` tasks to `models.complexWorker` (falling back to `models.worker`), and switches worker sessions once per untried model in `models.workerFallback` via `setModel()` on quota errors before entering backoff.
- **Quota-budget guard (`runtime.quotaFloorPct`)** (`src/config.ts`, `src/kanban/dispatcher.ts`, `src/daemon.ts`, `src/daemon-api.ts`, `src/channels/ws-api.ts`, `src/channels/tui.ts`, `src/channels/tui-banner.ts`, `src/channels/web-ui/*`): integer `0..95` (`0` = disabled); pauses task dispatch with deduplicated pause/resume notices when remaining Gemini quota drops below the floor. Configurable in Web UI **Settings & Cron** (`#setting-quota-floor`), TUI (`/quota-floor [0–95]`), and `PATCH /api/config`.
- **Warm AI supervisor pool (`WarmSupervisorPool`)** (`src/acp/supervisor.ts`, `src/daemon.ts`): reuses one warm read-only ACP runner across supervisor evaluations while isolating every check in a fresh `startSession` + `closeSession`, serialized via a FIFO queue and automatically respawning on model change, timeout, abort, or runner failure.
- **General non-git tasks (`projectSlug: "general"`)** (`src/kanban/state.ts`, `src/kanban/worker.ts`, `src/daemon.ts`, `src/cli.ts`, `src/channels/ws-server.ts`, `src/channels/web-ui/*`): run non-repository operational tasks (`single-pass`, no git worktree/setup, hub MCP servers attached) in the hub home directory; selectable via `--project general` and Web UI **New task** (`general (no repo)`).
- **Manual task completion** (`src/kanban/state.ts`, `src/cli.ts`, `src/channels/ws-server.ts`, `src/channels/web-ui/script-workspace.ts`, `src/hub/prompt.ts`): adds `completeTaskManual()`, `herald task complete|done <id> [--summary <text>]`, `POST /api/tasks/:id/complete`, and the **Mark done** button in the Web UI Task Detail Drawer (cancels pending approvals and promotes ready dependents). Also teaches the hub system prompt to call `task complete` immediately after shipping a blocked task directly in chat and to delegate non-git multi-step work via `--project general`.

### Fixed

- **TUI queued-message off-by-one & visibility** (`src/channels/tui.ts`): fixes `queuedCount` calculation when a message is sent while `state.busy` is already true (previously subtracted `1`, hiding `q:1`) and emits a visible `⏳ queued (#N behind active turn · /stop to cancel)` notice so long turns never look frozen.

## [0.5.4] — 2026-12-29

Fix `Judge returned no verdict` blocks caused by `deny_all` aborting read-only judge checks, add smart `merge-base` diffing, and make blocked task notifications unmistakable with terminal bell alerts.

### Fixed

- **`read_only` permission policy for `judgeRunner`** (`src/acp/permissions.ts`, `src/acp/runner.ts`, `src/daemon.ts`): adds `evaluateReadOnlyPermission()` and `permissionPolicy: "read_only"` so the code-review judge can read/search files inside the task worktree while still denying all shell commands, edits, deletes, moves, outside-workspace paths, and `denyPatterns` (never prompting a human). Supervisor, curator, and reflector remain `deny_all`.
- **Judge prompt hardening & empty-verdict recovery** (`src/kanban/worker.ts`): explicitly instructs the judge not to invoke shell commands and, when a judge turn returns empty output (e.g. after a denied tool call aborts `agy acp`), retries once in a fresh tool-free session instead of burning a round on `Judge returned no verdict`.
- **Smart `merge-base` diffing via `preferredBaseRef`** (`src/kanban/worktree.ts`, `src/kanban/worker.ts`): `getDiffAndCommits()` advances the diff base to `merge-base(origin/<defaultBranch>, HEAD)` when it is a newer ancestor than `wt.baseCommit`, preventing bloated/truncated diffs when workers branch directly from updated `origin/master`.
- **Unmistakable blocked task alerts** (`src/kanban/worker.ts`, `src/channels/tui.ts`): prefixes exhausted judge block notices with `⏸ Task <id> (<project>) blocked — <title>:` and rings the terminal bell (`\x07`) alongside the `⏸ (N) herald · <profile>` OSC 0 tab title whenever `counts.blocked` increases.

## [0.5.3] — 2026-12-29

Fix silent `projects[0]` fallback, `herald task` prose & nvm `PATH` false-positive approvals, Telegram unbound-chat log spam, missing daemon log timestamps, noisy approval chat notices, and cold-wake `Authentication required` failures.

### Fixed

- **Eliminate silent `projects[0]` fallback** (`src/daemon.ts`): when a task references a `projectSlug` not yet in memory, the daemon automatically calls `reloadConfig()` once; if the slug is still missing, it fails the task explicitly (`Unknown project slug "..."`) instead of silently creating a worktree inside `projects[0]`.
- **Ignore prose flags on `herald task` & benign nvm `PATH` exports** (`src/acp/permissions.ts`, `src/kanban/worker.ts`): strips quoted `--question`/`--summary`/`--answer`/`--note`/`--title`/`--body` values on `herald task ...` commands (only when free of `$(` and backticks) and benign `export PATH="$HOME/.nvm/versions/node/.../bin:$PATH"` prefixes during path extraction only (`denyPatterns`/`requireApprovalPatterns` still inspect raw commands), plus documents in worker instructions that Node >= 24 is already on `PATH`.
- **Deduplicate unbound Telegram chat warnings** (`src/channels/telegram.ts`, `src/doctor.ts`): logs the missing `chat_id` warning once until `/start` binds a chat (instead of flooding `daemon.err.log` on every outbound message), resets once bound, and notes `; awaiting /start in Telegram to bind chat` in `herald doctor`.
- **ISO timestamps in daemon logs** (`src/daemon.ts`, `src/channels/telegram.ts`): prefixes default daemon stdout and Telegram stderr fallback log lines with ISO-8601 UTC timestamps.
- **Compact `Approval needed` chat transcript notices** (`src/kanban/worker.ts`): posts a concise single-line `Approval needed for <shortTitle>` notice into chat history instead of dumping the full 2000-character raw JSON preview (full details remain in Approval Cards and the `approvals` table).
- **Transient `Authentication required` retry** (`src/acp/runner.ts`): retries `session/new` and `session/load` with short backoff (`[1500, 3000]` ms) on transient wake-time `Authentication required` errors before failing.

## [0.5.2] — 2026-12-29

Instant SWR `/usage` quota card with startup pre-warm & live Refresh, active skills as first-class `/`-commands with autocomplete, `maxInProgress` parallel task controls in Web UI & TUI, readable Chat pane UX overhaul, `↑`/`↓` prompt history, `Ctrl+O` & Cyrillic/Kitty key fixes, and cold-start model retry.

### Added

- **Skills as first-class `/`-commands with autocomplete** (`src/hub/orchestrator.ts`, `src/daemon.ts`, `src/channels/ws-server.ts`, `src/channels/tui.ts`, `src/channels/web-ui/*`): resolves active skills from Herald's skill store (`~/.herald/skills/` and project/repo skills) inside `HubOrchestrator` with usage telemetry (`recordUsage`), clean chat display, typo suggestions (`Did you mean /<closest>?`) on unknown commands, and `/` autocomplete popovers (`skill` badge) in both TUI and Web UI.
- **Parallel task controls (`runtime.maxInProgress`)** (`src/channels/ws-api.ts`, `src/daemon-api.ts`, `src/channels/tui.ts`, `src/channels/tui-banner.ts`, `src/channels/web-ui/script-studio.ts`): exposes live concurrency control (`1..10`, validated server-side with `400 invalid_max_in_progress`) via **Max parallel tasks** in Web UI **Settings & Cron** and via `/parallel [N]` / `/concurrency` + interactive picker in TUI.
- **Prompt history (`↑`/`↓`) in Web UI & seeded TUI history** (`src/channels/web-ui/script-workspace.ts`, `src/channels/tui-editor.ts`, `src/channels/tui.ts`): restores previous user prompts in Web UI `#composer-input` (preserving current draft) and pre-seeds TUI editor history from `/api/messages` on startup.
- **Instant `/usage` with SWR cache & live refresh** (`src/daemon.ts`, `src/acp/usage.ts`, `src/channels/tui.ts`, `src/channels/tui-banner.ts`, `src/channels/web-ui/*`): pre-warms Antigravity quota on daemon startup and refreshes quietly after completed turns (at most once per minute). Because `agy usage --json` itself takes ~10–13s cold-booting the LS (and `agy acp` does not yet advertise a `quota/status` RPC), `/usage` now responds instantaneously from a 2m fresh / 15m stale-while-revalidate memory cache with cache age indicator and explicit `/usage refresh` + Quota Card `Refresh` button for live forced fetches.

### Changed

- **Web UI Chat pane UX & readability overhaul** (`src/channels/web-ui/styles.ts`, `src/channels/web-ui/markup.ts`, `src/channels/web-ui/script-workspace.ts`): wider chat split (`1.55fr` / `minmax(320px, 0.9fr)`), `14px` prose in a centered `780px` reading column, right-aligned tinted user bubbles (preserving `[telegram]` pill), borderless assistant replies with circular `◆` emblem and bottom action footer, quiet single-line notice chips, cohesive rounded `.composer-box`, floating `Latest ↓` pill, and automatic Quota Card rendering for legacy raw `agy usage` history rows.

### Fixed

- **Slash popover overlap & notice paragraph margins** (`src/channels/web-ui/styles.ts`): moved `.slash-popover` into flow directly above `.composer-box` (aligned to `780px`) so it never covers `#approvals-bar` (`Approve once` / `Deny`), and reset `<p>` margins inside `.notice-main` so leading glyphs align cleanly.
- **Cold-start `Unknown model ID` retry** (`src/acp/runner.ts`): retries transient `Unknown model ID` errors during `startSession`/`loadSession` with short backoff (`[1200, 2500]` ms) only when the requested model is advertised or the advertised list was empty (genuine unadvertised typos still fail immediately).
- **Permission path extraction false positives** (`src/acp/permissions.ts`): exempts the `/dev/null` sink from workspace boundary checks while keeping it visible to deny/ask patterns; switches path regexes to Unicode (`\p{L}\p{N}_`) so non-ASCII folders (e.g. Cyrillic) stay one intact path; skips relative Next.js App Router segments like `app/\[locale\]/\(auth\)/`; and strips non-path UI labels and source-code/content fields (`Target`, `Replacement`, `content`, etc.) before path scanning (keeping `target` scanned when no explicit file-path key is present).
- **Live guardrails propagation to active workers** (`src/daemon.ts`): tracks active Kanban worker runners and propagates `updateGuardrails()` on `reloadConfig()`, while reading `liveConfig` inside the AI supervisor callback instead of the stale startup closure.
- **AI supervisor timeout & lightweight model fallback** (`src/config.ts`, `src/daemon.ts`): raised default `guardrails.supervisor.timeoutSec` from `20` to `45` and switched the default fallback model preference to lightweight roles (`reflector` → `curator` → `hub` → `judge`) so cold-start ACP evaluations do not time out at 20s.
- **Web UI `#unblock-answer` draft & focus preservation** (`src/channels/web-ui/script-core.ts`, `src/channels/web-ui/script-workspace.ts`, `src/channels/web-ui/script-studio.ts`): stores drafts per task in `state.unblockDrafts`, patches Task Detail Drawer metrics/diff/activity in place while `#unblock-answer` has focus (zero wipe or blur during background refreshes), and refreshes open drawers without clearing `drawerDetail`.
- **Terminal & browser tab attention indicator** (`src/channels/tui.ts`, `src/channels/web-ui/script-workspace.ts`): updates terminal tab title via OSC 0 (`⚠ (N) herald · <profile>` + BEL on new pending approvals, `⏸ (N)` for blocked tasks, `▶` when busy, clean reset on exit) and mirrors pending/blocked counts in `document.title` in Web UI.
- **`Ctrl+O` feedback, `Ctrl+V` Kitty CSI-u & Russian JCuken layout** (`src/channels/tui.ts`, `src/channels/tui-editor.ts`, `src/channels/web-ui/script-core.ts`): gives immediate `Ctrl+O` feedback in TUI even before any tool call runs (and mirrors `tools: expanded` in footer), wires global `Ctrl+O` toggle for all tool groups in Web UI, supports Kitty CSI-u `base-layout-key` + Cyrillic fallback (`1097::111;5u` / `1097;5u` → `Ctrl+O`, `118;5u` → `Ctrl+V`), and ignores key-release events.

## [0.5.1] — 2026-12-29

Fix 10s Bun HTTP idle timeout on slow Control Plane endpoints (/api/usage, /api/doctor), TTY agy usage timestamp parsing, and doctor model suggestions.

### Fixed

- **HTTP idle timeout on slow Control Plane routes** (`src/channels/ws-server.ts`): raised `Bun.serve` `idleTimeout` from Bun's 10-second default to 120 seconds (`DEFAULT_HTTP_IDLE_TIMEOUT_SEC = 120`, configurable via `idleTimeoutSec`), fixing `Empty reply from server` disconnects when cold `GET /api/usage` (~10–12s), `GET /api/doctor`, `POST /api/memory/consolidate`, or `POST /api/cron/:id/run` calls take longer than 10 seconds.
- **TTY `agy usage` timestamp & spinner parsing** (`src/acp/usage.ts`): `parseAgyUsageOutput` now normalizes space-separated TTY reset timestamps (e.g. `2026-12-30 16:55 +03` → `2026-12-30T16:55:00+03:00`) in addition to ISO-8601 UTC strings, and strips carriage-return spinner frames before parsing.
- **Model suggestion ranking in `herald doctor`** (`src/doctor.ts`): `suggestModelId` now weights shared hyphenated tokens by character length so model family names beat single-digit version tokens (e.g. `gemini-4-helium-medium` suggests `gemini-helium-medium` instead of `gemini-4-neon-high`).

## [0.5.0] — 2026-12-29

Control Plane REST APIs, modular Workbench Web UI v3 (4 sections, Light/Dark themes, ⌘K global search, image uploads), TUI v3 interactive pickers & macOS clipboard image paste, and fast darwin-arm64 CI builds.

### Added

- **Bearer-authenticated Control Plane REST APIs** (`src/channels/ws-api.ts`, `src/daemon-api.ts`, `src/channels/ws-server.ts`): exposes full local workspace management over loopback behind the existing `daemon.token` gate — live config & model switching (`GET/PATCH /api/config`), permission rule CRUD (`POST/DELETE /api/permissions/rules`) and unified AI Supervisor / approval audit log (`GET /api/permissions/audit`), MCP server toggle (`POST /api/mcp/:name/toggle`), Cron inspection and manual run/pause/resume (`GET /api/cron`, `POST /api/cron/:id/{run,pause,resume}`), Memory file editor & consolidation (`GET/PUT /api/memory`, `POST /api/memory/consolidate`), Skills management & rollback (`GET /api/skills`, `POST /api/skills/:id/{pin,unpin,enable,disable,rollback}`), Global Search (`GET /api/search`), live Doctor diagnostics (`GET /api/doctor`), redacted Daemon Log viewer (`GET /api/logs`), image/file uploads (`POST /api/uploads`), and symlink-safe media streaming (`GET /api/media`). Also adds task metrics (`durationSec`, `judgeRounds`, supervisor decision counts) to `GET /api/tasks/:id` and `availableModels`/`guardrailsMode` to `GET /api/status`.
- **`herald permissions audit` CLI** (`src/cli.ts`): read-only, secret-redacted audit trail merging AI Supervisor evaluations and human approval decisions (`--task <id>`, `--limit <n>`, `--json`).
- **Modular Workbench Web UI v3** (`src/channels/web-ui/*`): refactored from a single 155 KB file into 6 clean modules (`styles.ts`, `markup.ts`, `script-core.ts`, `script-workspace.ts`, `script-studio.ts`, `index.ts`) with a zero-dependency, offline-ready Light & Dark Workbench token system:
  - 4 primary sections: **Workspace** (Chat + Kanban split/single views, inline image thumbnails + Lightbox, drag-and-drop / clipboard paste / file picker uploads, one-click message-to-task & code-block copy, Task Detail Drawer with metrics, live activity, and diff), **Memory & Skills Studio** (budgeted `soul.md`/`user.md`/`memory.md` editor, consolidation, skills filter/pin/enable/disable, and rollback ledger), **Settings & Cron** (visual Quota Card, role model editors, 4-mode guardrails selector + allowlist chips, AI Supervisor audit log, MCP toggles, and Cron controls), and **Health & Logs** (interactive `herald doctor` diagnostics table and filterable redacted daemon logs).
  - **`⌘K` / `Ctrl+K` Command Palette & Global Search** spanning quick actions, tasks, memory facts, and chat messages, plus responsive narrow/tablet layout support.
- **TUI v3 interactive pickers & macOS clipboard paste** (`src/channels/tui.ts`, `src/channels/tui-banner.ts`, `src/channels/tui-editor.ts`, `src/channels/tui-images.ts`, `src/channels/cli-chat.ts`):
  - Interactive arrow-key `/model` and `/permissions` pickers backed by live `GET/PATCH /api/config`.
  - `Ctrl+V` macOS clipboard image paste (`osascript` PNG/TIFF + `sips` → `~/.herald/inbox/clipboard-<ts>.png`), composer attachment chip strip (`📎 name (size) · Esc clear`), grouped bordered `/help` card, and cleaned relative tool paths (`shortenToolPaths()`).

### Changed

- **Fast `darwin-arm64` CI release builds** (`.github/workflows/release.yml`): `build darwin-arm64` now builds on `macos-15-intel` using Bun cross-compilation (`--target bun-darwin-arm64`) plus native macOS `/usr/bin/codesign` (~40s) instead of waiting on congested Apple Silicon runner queues.

### Fixed

- **Web UI literal `\uXXXX` escape bug**: replaced `String.raw` template literals in HTML/CSS modules (`markup.ts`, `styles.ts`) with standard template literals and converted the `📎` attachment regex in `script-core.ts` to surrogate pairs, fixing Bun's `String.raw` transpiler emitting literal `\u00B7` / `\u2318` / `\u{1f4ce}` characters into rendered UI markup.
- **Web UI header timer & drawer polish**: preserved active task ID/phase prefix on 1-second timer ticks in `#badge-worker`, prevented Event Timeline timestamp wrapping, and added optional guards on `orchestrator.getAvailableModels?.()` / `applyLiveHubModel` in `daemon.ts` and `daemon-api.ts`.

## [0.4.1] — 2026-12-29

Visual /usage Quota Card, clickable file links & inline terminal images in TUI, agent-default model config, and OIDC npm Trusted Publishing.

### Added

- **Structured `GET /api/usage` & visual Quota Card (TUI + Web UI)**: `src/acp/usage.ts` now parses `agy usage` output into structured quota buckets with local relative reset times (`in 1h 04m · 01:53`, `in 1d 15h · Dec 30 16:55`). Both TUI (`/usage`) and Web UI (`/usage`) show immediate loading feedback, deduplicate concurrent requests, and render a visual Quota Card with progress bars instead of raw tab-separated assistant bubbles.
- **Auto-attached pasted/dropped files & inline terminal images in TUI**: pasting or dropping local file paths (including `/var/folders/...` screenshots, quoted/escaped paths, spaces, and `file://` URLs) now auto-stages attachments instead of triggering `Unknown command`; pressing Enter sends staged attachments even with an empty composer; `📎` lines emit clickable OSC 8 `file://` links; and images render inline in scrollback via **Kitty Graphics Protocol** (Ghostty/Kitty/Konsole, with macOS `sips` transcoding) or **iTerm2 `OSC 1337`** (iTerm2/WezTerm/Warp/VS Code/Tabby), overridable via `HERALD_TUI_IMAGES`.

### Changed

- **Agent-default `models.*` configuration**: all six role model fields (`hub`, `worker`, `complexWorker`, `judge`, `reflector`, `curator`) now default to `""` (the ACP agent's active default model) instead of hardcoded `gemini-4-hydrogen-*` strings; `herald doctor` cleanly skips unset roles and TUI displays `default` when no override is set.
- **Tokenless npm Trusted Publishing (OIDC) & `macos-26` arm64 runner** (`.github/workflows/release.yml`): the `npm` job now publishes via GitHub Actions OIDC (`id-token: write`, Node 24) without a static `NPM_TOKEN`, and `build darwin-arm64` runs on `macos-26` to avoid `macos-15` queue timeouts.

### Fixed

- **TUI Markdown file/http links & bold inline code** (`src/channels/tui-markdown.ts`): `[config.ts](file:///.../config.ts#L12-L19)` now renders cleanly as `config.ts:12-19` with clickable OSC 8 hyperlinks (plain text under `NO_COLOR`), balanced-parenthesis URL parsing, unsafe scheme rejection, and OSC 8 preservation across line wrapping; inline `` `code` `` inside `**bold**` renders without raw backticks.
- **Duplicate `/usage` replies & legacy notice classification**: concurrent `/usage` calls in `HubOrchestrator` coalesce into a single `agy usage` invocation, legacy raw `agy usage` rows in history are classified as system notices instead of `●` assistant prose, and `/usage` slash help text now accurately describes Antigravity quota & reset times.

## [0.4.0] — 2026-12-29

Worker live activity & worktree diff viewer, 4-mode permissions with read-only AI supervisor, live /model & hot-reload, and configurable ACP backend.

### Added

- **Worker live activity stream & instant cancel**: `runTaskPipeline` now emits redacted `TaskActivityEvent` updates (stage transitions, worker/judge tool calls, throttled `text_delta` excerpts, and judge verdicts) buffered in `KanbanDispatcher` (100 events/task, 20 recent tasks) and broadcast over WebSocket (`task_activity`). `GET /api/status` includes live `phase`/`lastTool`/`lastActivityAt`, `GET /api/tasks/:id` returns recent `activity`, and `POST /api/tasks/:id/cancel` immediately aborts the in-flight worker without overwriting `cancelled` with `failed`.
- **Worktree diff viewer in Web UI & `/task watch` in TUI**: new bearer-authenticated `GET /api/tasks/:id/diff` endpoint (`getTaskDiffSnapshot`) with redacted, truncated unified diff, commits, and dirty files; Web UI task drawer renders live activity (updating in place) and syntax-highlighted XSS-safe worktree diffs; TUI footer displays live worker progress and adds `/task watch <id>` / `/task unwatch`.
- **Model validation in `herald doctor` & live `/model` switch**: 17th doctor check `models` validates all 6 configured role models (`hub`, `worker`, `complexWorker`, `judge`, `reflector`, `curator`) against the agent's advertised `availableModels` with closest-match suggestions (e.g. `gemini-4-hydrogen` → `gemini-4-hydrogen-low`); new `/model` chat command (in orchestrator, TUI palette, and Web UI `/` popover) inspects roles/available models and switches the hub model via ACP `session/set_config_option` before persisting to `config.json`.
- **Unified hot-reload (`POST /api/reload` & `herald reload`)**: atomically re-reads `config.json`, re-resolves MCP servers, and reloads `cronJobs` without dropping active chat sessions; updates live `models`, `projects`, `mcpCount`, and `GET /api/status` metadata; `herald mcp` mutations and `herald project add` now trigger best-effort `POST /api/reload`.
- **Configurable ACP backend (`acp.command`)**: supports running any stdio ACP agent command (default `["agy", "acp", "--stdio"]`), strictly rejecting `--dangerously-skip-permissions` anywhere in any argument, gracefully warning when non-`agy` backends omit `configOptions`/`session/set_config_option`, and validating the configured binary + handshake in `herald doctor`.
- **4-layer Permissions System & 4 Guardrail Modes (`auto`, `workspace`, `supervised-shell`, `strict`)**:
  - Per-project `guardrails` overrides (`mergeGuardrails` unions arrays so global `denyPatterns` can never be weakened).
  - External read allowlist (`allowedReadPaths`, symlink-safe and `~/`-expanded for read/search tools only), explicit command allowlist (`allowCommandPatterns`, never bypassing `denyPatterns` or `requireApprovalPatterns`), and `mcpPolicy` (`server:tool` > `server` > `*`).
  - **`auto` mode + read-only fail-closed AI Supervisor** (`src/acp/supervisor.ts`): grey-zone requests outside the workspace are evaluated by a fresh read-only runner (with `mcpServers: []`, tool permissions denied, explicit anti-prompt-injection delimiters, and fail-closed `escalate` on timeout/error/malformed JSON) and logged to `task_events` + live activity. A built-in hard floor (`AUTO_REQUIRE_HUMAN_PATTERNS`: `git push --delete`, refspec deletion, `npm publish`, `kubectl delete`, `terraform destroy`, `sudo`, `chmod -R 777`, dangerous `rm -rf`) ALWAYS routes straight to a human.
  - Scoped approvals (`Approve once` / `Allow for session` / `Always allow` / `Deny`) with exact `Reason:` and `Rule:` lines across TUI, Web UI, Telegram, and `/approve <id> [--session|--always]`.
  - New `herald permissions` CLI (`list`, `set-mode`, `allow-path`, `remove-path`, `allow-cmd`, `remove-cmd`, `mcp`).

### Changed

- **Release workflow resilience** (`.github/workflows/release.yml`): `build darwin-arm64` now uses `macos-15` instead of congested `macos-latest`, and `release` runs on `ubuntu-latest` (with a Darwin guard inside the signing step when Apple signing secrets are configured).
- `AgyAcpRunner` default `clientInfo.version` now uses `CLI_VERSION` instead of a hardcoded `"0.1.0"`.

### Fixed

- **macOS `launchd` reinstall race**: `herald service install` now polls `launchctl print` after `bootout` until the old job unloads, and `install` / `start` / `restart` share `bootstrapWithRetry` to retry transient `Bootstrap failed: 5: Input/output error` responses with backoff.
- **v0.4.0 review hardenings**: bounded streaming `git diff` reader with secret redaction *before* truncation and `base_branch_missing` detection; live secret/config propagation across `orchestrator`, `dispatcher`, `ApprovalBroker`, and `CronScheduler` on `POST /api/reload`; `setModel()` returns `{ applied, reason }`, rejects mid-turn switches, rolls back on persistence failure, and clears `sessionModelMeta` on close; cancelled tasks skip `worktree`/`session`/`push`/`finalizer` and `defaultRunFinalizer` honors `AbortSignal`; Web UI merges live activity on drawer open, evicts old activity buffers past 20 tasks, resets activity on lock, and guards diff loads with a monotonic request ID.
- **Final security review & Linux abort hardenings**: unconditional `permissionPolicy: "deny_all"` on `judgeRunner` and `supervisor` runners, dynamic `setWorkspaceRoot()` after worktree creation, expanded `SHELL_CHAIN_RE` (blocking standalone `&`, `>`, `<`, `<(`, `>(`) and unsafe command prefixes plus split-flag `rm` hard-floor patterns, monotonic `mcpPolicy` merge (`allow < ask < deny`), supervisor prompt delimiter neutralization & secret redaction before truncation, secret-safe diff tail trimming on truncation, live `updateSecrets()` propagation to `AgyAcpRunner` and `TelegramChannel` on reload, and process-group termination (`detached: true` + `process.kill(-pid, ...)` with `SIGKILL` escalation) in `defaultRunFinalizer` for Linux `dash` compatibility.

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
