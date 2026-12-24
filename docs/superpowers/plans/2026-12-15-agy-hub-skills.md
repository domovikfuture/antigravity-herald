# `agy-hub` Skills Implementation Plan (Tasks 13–18)

*Renamed 2026-12-21: this project is now `herald` (npm package `antigravity-herald`); "agy-hub" below means herald.*

> **For agentic workers:** Execute one task per Kanban card, task-by-task, following TDD
> (`test` → `fail` → `implement` → `pass` → `commit`). Each task lands as one clean
> merge into local `main` and removes its worktree, so the next task branches from an
> updated `main`. Read the spec section named in the task before writing code.

**Goal:** Add Hermes-style self-learning skills to `/Users/Shared/agy-hub`: a skill store
(profile / project / repo tiers), an index injected into every agent session with
on-demand loading, automatic lesson capture after each task plus chat-command capture,
and a curator (telemetry, stale → archive, consolidation, pin, backup/rollback).

**Spec:** `docs/superpowers/specs/2026-12-15-agy-hub-skills-design.md` (sections are
referenced as §n below). Parent MVP spec: `docs/superpowers/specs/2026-12-14-agy-hub-design.md`.

**Stack:** unchanged — Bun, TypeScript, `zod`, `bun:sqlite`, `@agentclientprotocol/sdk`.
No new runtime dependency (frontmatter is parsed by a small in-repo parser).

---

## Global Constraints (in addition to `AGENTS.md`)

- Public repo hygiene: no secrets, tokens, private identifiers, employer names or
  personal machine paths in tracked files. The three example skills in `examples/skills/`
  are generic procedures only.
- All tests run offline; every filesystem interaction happens under a temp hub home
  (`AGY_HUB_HOME` / `homeDir`), never under the real `~/.agy-hub`. Model calls go through
  a scripted fake `AgentRunner` (see `test/worker-pipeline.test.ts` for the existing
  fakes).
- Skills are prompt content: every write path goes through `src/skills/apply.ts`
  (redaction → forbidden patterns → validation → snapshot → atomic write → ledger →
  telemetry). No other module writes `SKILL.md` files.
- The hub never commits to a project repository. `skill export` only writes an
  uncommitted file into the project checkout.
- Mutating CLI commands refuse to run when `AGY_HUB_ROLE` ∈
  {`worker`, `judge`, `reflector`, `curator`}.
- Existing behaviour must not change for users who never configure skills: with an empty
  `~/.agy-hub/skills/` nothing is appended to any prompt and all existing tests stay
  green unchanged (except the tests that pin the slash-command list, the help text and
  the README — extend them deliberately and say so in the handoff).
- Gates: `bun test && bun x tsc --noEmit` (also clean with `--noUnusedLocals
  --noUnusedParameters`). No `.skip/.only/.todo`.

## File Structure (new and touched)

- `src/skills/frontmatter.ts` — minimal frontmatter parser (`name`, `description`).
- `src/skills/store.ts` — tier roots, `loadSkillCatalog`, `resolveSkill` (for `show`),
  `skillDirs` helpers, validation.
- `src/skills/render.ts` — `renderSkillsIndex`, worker / chat protocol texts.
- `src/skills/usage.ts` — telemetry events, pure fold, snapshot.
- `src/skills/ledger.ts` — append-only ledger + backups (`tar.gz`) helpers.
- `src/skills/apply.ts` — the single write path (`applyLessons`, `applyOps`), proposals.
- `src/skills/learn.ts` — reflector (two-turn protocol), `reflectOnTask`.
- `src/skills/curator.ts` — sweep, archive/restore, pin, consolidation, `CuratorScheduler`.
- `src/skills/roles.ts` — `AGY_HUB_ROLE` / `AGY_HUB_PROJECT` constants and checks.
- `src/config.ts`, `src/hub/prompt.ts`, `src/kanban/worker.ts`, `src/cron/scheduler.ts`,
  `src/hub/orchestrator.ts`, `src/daemon.ts`, `src/cli.ts`, `src/doctor.ts`,
  `src/channels/telegram.ts` (only if a new notice shape is needed) — touched.
- `examples/skills/<name>/SKILL.md` — three generic seed skills.
- `README.md` — new "Skills" section + CLI/config reference rows.
- Tests: `test/skills-*.test.ts` (store, render, usage, apply, learn, curator, cli) and
  extensions of `test/cli.test.ts`, `test/config.test.ts`, `test/doctor.test.ts`,
  `test/permissions*.test.ts`, `test/examples.test.ts`, `test/orchestrator.test.ts`,
  `test/worker-pipeline.test.ts`, `test/cron.test.ts`, `test/daemon.test.ts`.

---

### Task 13: Skills core library — store, validation, index rendering, telemetry, ledger, config

**Spec:** §4, §5, §6.1–6.2, §10, §11, §16. **No CLI, no prompt injection, no daemon
changes in this task.**

**Steps**
1. `config.test.ts` (failing): `skills` and `project.skillsRepo` defaults, `models.reflector`
   / `models.curator` defaults, invalid `forbiddenPatterns` rejected, existing fixture
   configs (including both `examples/*.config.json`) still parse; `ensureUserDirs`
   creates `skills/` with mode `0700`.
2. `config.ts`: add the schemas of §11 (`skillsSchema`, `curatorSchema`, extend
   `modelsSchema`, `projectSchema.skillsRepo`, `skills.disabled`, `reflectOn`), new
   `skills/` dir in `ensureUserDirs` (`recursive: true, mode: 0o700`).
3. `skills-store.test.ts` (failing) then `src/skills/frontmatter.ts` + `src/skills/store.ts`:
   frontmatter: missing frontmatter, plain / quoted / block-scalar description, unknown
   keys and nested `metadata:` ignored, `description` 10–200 rule; catalog: profile,
   project and repo tiers, `skillsRepo: off|read|write`, precedence (`repo` > `project` >
   `profile`, lower tier reported as `shadowedBy`), ambiguity (different content →
   problem, byte-identical → one skill), dot-entries skipped, `disabled` by id and by
   bare name, symlink escape, `too_large`, missing roots reported in `roots`; `resolveSkill`
   order for `show` (repo by cwd → `AGY_HUB_PROJECT` → profile → explicit `--project`).
4. `skills-render.test.ts` (failing) then `src/skills/render.ts`: ordering (repo, project,
   profile; then name), `maxIndexChars` truncation with the `… and N more` line, empty
   catalog → empty string, the header line names `agy-hub skill show <name>`.
5. `skills-usage.test.ts` (failing) then `src/skills/usage.ts`: `foldUsage` (create, view,
   patch, pin/unpin, archive/restore, absorb, disable), `recordUsage` appends one line and
   rewrites `.usage.json`, corrupt lines skipped, 20 concurrent appends produce 20 events.
6. `skills-ledger.test.ts` (failing) then `src/skills/ledger.ts`: `appendLedger` /
   `readLedger`, `createBackup` (tar.gz under `.backups/<ledgerId>-<id>.tar.gz`, id path
   separators replaced by `--`), `restoreBackup`.
7. Gates, commit (`feat: add skills store, index rendering, telemetry and ledger`).

**Acceptance:** all new tests green; `bun test && bun x tsc --noEmit` green on `main`
after the merge; no behaviour change without skills.

---

### Task 14: Loading — index injection, worker and chat protocols, `/skills`, read-only CLI, example skills

**Spec:** §6.3–6.4, §7.1–7.3 (index part only), §8 "Roles" (env markers), §12 (read
commands), §13 (`skills` check), §11 (`init` copy).

**Steps**
1. `orchestrator.test.ts` / `hub-prompt` tests (failing): `buildHubSystemPrompt` gains
   `skillsIndex?: string` (omitted when empty/undefined); `HubOrchestratorDeps` gains
   `skillsIndex?: () => string` evaluated at every `ensureSession`; new command `/skills`
   (`HubCommand` union, `CHAT_COMMANDS = ["new","stop","usage","tasks","skills"]`,
   reply = the rendered index or `No skills yet.`); update the tests that pin the command
   list and README.
2. `worker-pipeline.test.ts` (failing): both `startSession` and `loadSession` receive
   `systemPromptAppend` = workflow text + `renderWorkerSkillsAppendix(catalog, project)`
   (index + §7.2 protocol; the "write to `.agents/skills`" paragraph only when
   `project.skillsRepo === "write"`); an empty catalog appends the workflow text only
   (byte-identical to today); the catalog is loaded once per task with
   `repoPath = worktree path` (or the `dir` workspace path).
3. `cron.test.ts` (failing): `systemPromptAppend` accepts a provider function; each new
   session gets the current profile-tier index appended to the cron appendix.
4. `src/skills/roles.ts` + `daemon.ts`: workers get `AGY_HUB_ROLE=worker` and
   `AGY_HUB_PROJECT=<slug>`, judge `AGY_HUB_ROLE=judge`, hub chat runner has no
   `AGY_HUB_ROLE` (removed even when the daemon inherited one); `acp-env` test for the
   removal. Wire the hub and cron index providers.
5. `skills-cli.test.ts` (failing) then `cli.ts`: `skill list` (with `--scope`, `--project`,
   `--json`), `skill show <name>` (prints SKILL.md + supporting files, records a `view`
   event with `by` from `AGY_HUB_ROLE`), `skill validate` (exit 1 on problems, prints
   `code — dir — fix`), `skill log`; `helpText()` rows; `VALUE_FLAGS` additions;
   `runCli` cases.
6. `permissions.test.ts`: `agy-hub skill show deploy-checklist` and `agy-hub skill list`
   are allowed for a worktree-rooted session; reading `~/.agy-hub/skills/x/SKILL.md`
   directly and `cat > ~/.agy-hub/skills/x/SKILL.md` both ask.
7. `doctor.test.ts` (failing) then `doctor.ts`: `skills` check per §13 (ok/warn/failed
   semantics; fix hints).
8. `examples/skills/`: `agy-geo-block-fallback`, `retry-after-timeout`,
   `time-budget-under-40-min` — generic `SKILL.md` files (frontmatter `name` +
   `description` starting with `Use when`, ≤ 40 lines each, lessons not logs, no private
   data). `examples.test.ts`: every example skill validates in the catalog and the
   hygiene scan still passes. `init` copies them into `<home>/skills/` only when that
   directory has no skill (`cli.test.ts`).
9. `README.md`: "Skills" section (what, scopes, how loading works, the read commands,
   config keys) + CLI/config reference rows; keep the README ↔ help test green.
10. Gates, commit (`feat: inject skills index into hub, worker and cron sessions; add skill read CLI`).

**Acceptance:** a hub/worker/cron session started with skills present contains the index
and the protocol text; without skills the appendix is unchanged; `/skills` works in
`agy-hub chat`; `agy-hub skill validate` exits 0 on the example skills.

---

### Task 15: Write path — apply pipeline, mutating CLI, proposals, role refusal

**Spec:** §5 (hub-written rules), §8, §10, §12 (mutating commands), §13, §14.

**Steps**
1. `skills-apply.test.ts` (failing) then `src/skills/apply.ts`:
   `applyLessons(homeDir, config, lessons, { actor, taskId?, proposalId?, secrets })`
   implementing §8 steps 1–7 exactly: redaction with `loadSecrets` values **and** the
   built-in token-shaped pattern set; `forbiddenPatterns`; validation (name regex,
   `description` 10–200 and starting with `Use when `, size caps); `create` on an existing
   name → `patch: append`; `replace_section` with a missing heading → append under
   `## Lessons`; backup before every change to an existing skill; atomic write with
   `0700` dirs / `0600` files; ledger entries (incl. `reject` with the reason); usage
   events; returned report `{ applied: [...], rejected: [{ name, reason }] }`.
   `enable/disable` toggle `skills.disabled` in `config.json` (rewrite via the existing
   config-writing helper used by `project add`).
2. `skills-cli.test.ts` (extend, failing) then `cli.ts`: `skill create|patch|enable|
   disable|move|export|rollback`, `skill proposals list|apply|drop`, help rows, README rows.
   `move` keeps the ledger (`action: "move"`) and telemetry; `export` writes
   `<paths[0]>/.agents/skills/<name>/` (never overwrites, never runs git, refuses when
   `project.skillsRepo === "off"`); `rollback` restores the newest backup of the skill
   (or `--entry <ledger-id>`), ledger `rollback`.
3. `roles.ts` / `skills-cli.test.ts`: every mutating command exits 1 with
   `error: skill writes are reserved for the hub session (AGY_HUB_ROLE=<role>)` for the
   four roles; read commands unaffected.
4. `applyOps` export used later by the reflector and the curator: takes already-validated
   ops (`create` / `patch` / `archive` / `restore`) so both callers share one path.
5. `doctor.ts`: extend `skills` with pending-proposal count (warn) and hub-written skills
   whose frontmatter carries extra keys or whose description does not start with
   `Use when` (warn).
6. README: "Writing skills" (CLI, chat, safety rules, rollback). Gates, commit
   (`feat: add skills apply pipeline with redaction, ledger, backups and rollback; skill write CLI`).

**Acceptance:** every write is redacted, validated, snapshotted, ledgered and reversible;
a worker-role process cannot write; README documents it.

---

### Task 16: Reflector — automatic lesson capture after each task, chat protocol

**Spec:** §7.3, §7.4, §8 (modes), §15, §17.

**Steps**
1. `skills-learn.test.ts` (failing) then `src/skills/learn.ts`:
   `buildReflectionPrompt(input)` (turn 1) and `buildWritePrompt(candidates, texts)`
   (turn 2) per §7.4 with the writing discipline in the prompt; `parseCandidates` /
   `parseLessons` (first balanced `{…}`, zod schemas: `scope`, `op`, `name`, `description`,
   `rationale`, `body` for create, `patch { mode, heading?, text }` for patch);
   `reflectOnTask(deps, input)` with a scripted fake runner: two turns in one ephemeral
   session (`startSession({ cwd: homeDir, model: config.models.reflector,
   systemPromptAppend })` → `sendPrompt` ×2 → `closeSession`), timeout
   `reflectorTimeoutSec`, abort on stop; outcomes: `applied`, `proposed`, `skipped`
   (with reason: `auto_learn_off`, `nothing_to_learn`, `model_unavailable`, `parse_failed`,
   `timeout`), `failed`.
2. Modes: `auto` → `applyLessons(actor "agent", taskId)`; `propose` → write
   `.proposals/<id>.json`, event `skill_proposed`; `off` → no session at all. Lessons with
   `scope: "project"` require `input.projectSlug` (else rejected `no_project`).
3. Events and notices per §15: task events `skill_learned` / `skill_proposed` /
   `skill_reflection_skipped` through `insertTaskEvent`; one system chat message via
   `appendMessage` with `taskId`, plus the Telegram notice through the existing
   `notify` path; the notice text is redacted.
4. Failure isolation: a throwing runner, a rejecting promise, an abort — `reflectOnTask`
   never rejects; the task record is already terminal and is never modified except for
   the new events.
5. `daemon.test.ts` (failing) then `daemon.ts`: on `task_finished` with kind ∈
   `skills.reflectOn` and `autoLearn !== "off"` start `reflectOnTask` fire-and-forget
   with a dedicated `AgyAcpRunner` (`AGY_HUB_ROLE=reflector`, `model: models.reflector`,
   cwd = hub home); pass `judgeText`, worker summary (`task.resultSummary` /
   `errorText`), task events (`listTaskEvents`) and `projectSlug`; the dispatcher listener
   returns immediately. Teardown aborts a running reflection.
6. `hub/prompt.ts`: add the chat protocol of §7.3 under the index (only when
   `skills.enabled`); test that the protocol names `skill create --name` and
   `skill patch <name> --mode append`.
7. README: "Automatic learning" (sources, modes, what a lesson looks like). Gates, commit
   (`feat: reflect on finished tasks and save lessons as skills (auto/propose/off)`).

**Acceptance:** a finished task with judge notes produces at most `maxLessonsPerTask`
validated lessons or a `skill_reflection_skipped` event; nothing is written when the
model is unavailable; the dispatcher is never blocked.

---

### Task 17: Curator — sweep, archive/restore, pin, consolidation, scheduling, CLI

**Spec:** §9, §10, §12 (`curator …`), §13 (`curator` check).

**Steps**
1. `skills-curator.test.ts` (failing) then `src/skills/curator.ts`:
   `planSweep(snapshot, config, now)` (pure: returns `archive` transitions for
   agent-created, unpinned, active skills whose inactivity exceeds `archiveAfterDays`;
   user-created and repo-tier skills never transition; a skill inactive for more than
   `staleAfterDays` but less than `archiveAfterDays` is only reported as stale) and
   `runCuratorSweep({ homeDir, config, now, runnerFactory? })` executing the plan:
   backup → move to `.archive/<id>/` → ledger `archive` → usage event → `.curator.json`;
   `archive`/`restore`/`pin`/`unpin` operations; `prune` deletes only `.backups` entries
   older than 30 days.
2. Lock: `mkdir .curator.lock` with the pid inside; a live pid refuses a second run
   (`error: curator run already in progress (pid N)`), a dead pid is removed first.
3. Consolidation: `buildConsolidationPrompt(skills)` and `parseMerges` (zod: `name`,
   `description`, `body`, `absorbs[]`); runs only when `curator.consolidate` and ≥
   `consolidateMinSkills` agent-created active skills exist; one ephemeral session
   (`model: models.curator`, `AGY_HUB_ROLE=curator`); merges go through `applyOps`
   (umbrella create, or whole-body `replace_section` when it exists), absorbed skills
   archived with `absorbedInto`; invalid merges rejected one by one; runner failure →
   `consolidation: skipped` in the result, sweep still reported.
4. `CuratorScheduler`: `start()` / `stop()` / `runNow()`; ticks every 60 s; a run needs
   `curator.enabled`, not paused, `intervalHours` since `lastSweepAt`, `isIdle()`
   (dispatcher `inProgress === 0`, no pending approvals) and `minIdleMinutes` of
   idleness; results logged and summarized in the chat (`🧹 Curator: N stale, M archived,
   consolidation applied|skipped`).
5. `skills-cli.test.ts` (extend) then `cli.ts`: `curator status | usage | run
   [--no-consolidate] | pause | resume | pin | unpin | archive | restore | prune`,
   help rows, README rows; `status` shows enabled/paused, last sweep, next sweep and the
   stale skills.
6. `doctor.ts`: `curator` check per §13. `daemon.ts`: start the scheduler after the
   dispatcher, stop it in the shutdown path (order: scheduler before dispatcher).
7. README: "Curator". Gates, commit
   (`feat: add skills curator — telemetry sweep, archive, pin, consolidation and CLI`).

**Acceptance:** with fake clocks the full lifecycle active → stale → archived → restored
works and is ledgered; pinned and user-created skills are untouched; concurrent runs are
refused; the daemon starts and stops the scheduler cleanly.

---

### Task 18: Final review of the skills feature, live smoke in an isolated home, docs sync, report

**Steps**
1. Audit Tasks 13–17 against the spec: every §4–§15 rule implemented, no dead code, no
   duplicated helpers, prompts deterministic, no secret or private string in tracked
   files, README ↔ CLI ↔ config in sync (tests), `examples/` valid.
2. Fix findings with tests (orchestrator-coded or a small Pi pass), judge once.
3. Live smoke on `main` in an isolated home (`AGY_HUB_HOME` under a temp dir):
   `init --template personal-direct` → `skill list` / `skill validate` → `skill create`
   from stdin → `skill show` → `skill patch` → `skill rollback` → `doctor` (0 failed) →
   `curator status`. Remove the temp home afterwards. The reflector and consolidation
   need the live `agy` model API: record whether it ran or was skipped (geo-block) —
   do not fake a result.
4. Merge, re-run gates on `main`, remove the worktree, and write a concise Russian
   summary: what was built, total tests, the smoke output, judge caveat (cross-family
   judge or same-family fallback), and the exact commands for the maintainer to seed the
   first skills from tonight's lessons.

**Acceptance:** `bun test && bun x tsc --noEmit` green on `main`; spec ↔ code gaps closed
or listed explicitly in the handoff.
