# Plan — herald memory facts II (2026-12-21)

Spec: `docs/superpowers/specs/2026-12-21-herald-memory-facts-2-design.md`. Four cards,
sequential (all touch `src/cli.ts`, README and the help pins). Every card: TDD, gates
`bun test && bun x tsc --noEmit` (+ `--noUnusedLocals --noUnusedParameters`), no
`.skip/.only/.todo`, hygiene clean, ONE GLM judge round, merge `--no-ff` into local `main`,
gates on `main`, worktree and branch removed. README and the pin tests
(`test/cli.test.ts` documents every command/flag; the slash-command list) change in the
same commit as the CLI.

## Global constraints

- Memory writes go through `appendMemoryFact` + `writeFileBackup` + the ledger; the CLI
  role guard is not loosened.
- `skills.autoLearn` is the only mode switch; no new config key besides
  `cronJobs[].project`.
- Search default behaviour (no kind flag) must not change.

## Task 39 — the reflector learns project facts

Files: `src/skills/learn.ts`, `src/config.ts` (none), `src/daemon.ts` (wiring if a dep is
missing), `test/skills-learn*.test.ts` (or the existing learn test file), README
(*Skills → Reflector* + *Memory*), CHANGELOG `[Unreleased]`.

1. RED: `buildReflectionPrompt` with `projectSlug` contains the "Project facts (<slug>)"
   block and the current facts text; without `projectSlug` or with `autoLearn: "off"` it
   does not.
2. RED: `parseFactCandidates` — missing key → `[]`; one entry → trimmed; newline → space;
   > 240 chars → dropped (reported); 4 entries → the first 3.
3. RED (reflectOnTask with a fake runner returning `{"facts": ["…"]}`): `auto` → the
   project facts file gains the entry, a ledger entry `{ action: "learn", kind:
   "project/<slug>" }` exists, `skill rollback memory/project/<slug> --entry <id>`
   restores the previous file; duplicate → skipped with `fact_skipped { reason:
   "duplicate" }`; file over its limit → `fact_skipped { reason: "full" }` and the notice
   names `herald memory consolidate --project <slug>`; `propose` → no write, the notice
   carries `herald memory add "<fact>" --project <slug>`; `off` → no prompt block, no
   events.
4. GREEN: implement §4.1. Notice line in `describeReflection`; events `fact_learned`,
   `fact_proposed`, `fact_skipped`.
5. README + CHANGELOG. Gates, judge, merge.

Handoff: the ledger `action` name, the event names, the exact notice lines.

## Task 40 — cron jobs carry project facts

Files: `src/cron/manager.ts`, `src/cron/scheduler.ts`, `src/config.ts`, `src/daemon.ts`,
`src/doctor.ts`, `src/cli.ts` (+ the `/cron add` parser), `test/cron*.test.ts`,
`test/config*.test.ts`, `test/doctor*.test.ts`, `test/cli.test.ts`, README (*Cron*),
CHANGELOG.

1. RED: `jobBodyProblems({ …, project: "nope" })` names the fix; a configured slug passes.
2. RED: config schema accepts `cronJobs[].project` and rejects a non-string.
3. RED (scheduler with a fake runner): a prompt job with `project` gets the appendix
   appended to `systemPromptAppend` (captured via `startSession`); without `project` the
   append is byte-identical to today; a script job with `project` gets no appendix; the
   appendix is `""` when the facts file is absent.
4. RED: `cron list --json` includes `project`; `/cron add … --project <slug>` round-trips
   through the chat parser; doctor warns for a job whose project is not configured.
5. GREEN: `CronSchedulerDeps.homeDir?/config?`, `buildCronSchedulerDeps` passes both.
6. README + CHANGELOG + help pins. Gates, judge, merge.

## Task 41 — facts search

Files: `src/search.ts`, `src/cli.ts`, `src/daemon.ts` (`/search`), `test/search*.test.ts`,
`test/cli.test.ts`, README (*Search*), CHANGELOG.

1. RED: `searchHub(…, { kind: "facts" })` returns entries from `user.md`, `memory.md` and a
   project facts file with ids `user#n` / `memory#n` / `project/<slug>#n`, titles per §4.3,
   ranked as specified; the default search (no kind) returns the same rows as before (pin).
2. RED: `search "<q>" --facts` CLI + `--json` shape; `--facts` with `--tasks` → usage error;
   `/search facts <q>` → chat output lists the hits.
3. GREEN: the scan strategy (no FTS table; reuse the token rule, excerpt and highlight).
4. README + CHANGELOG + help/slash pins. Gates, judge, merge.

## Task 42 — Hermes memory import/export

Files: `src/memory.ts` (parsing helpers if needed), `src/cli.ts` (`memory import|export`),
`test/memory-hermes*.test.ts`, `test/cli.test.ts`, README (*Memory*), CHANGELOG.

1. RED: `export --to-dir` writes `USER.md` / `MEMORY.md` in Hermes format (entries joined by
   `"\n§\n"`, trailing newline; comments stripped); `--project <slug>` adds
   `<dir>/<slug>/MEMORY.md`; an existing target without `--force` → refusal; a file over
   Hermes' budget → warning with the char count.
2. RED: `import --from-hermes` from a fixture `memories/` dir (`--hermes-profile` → the
   profile path) lands every entry in `user.md` / `memory.md`; `--to project:<slug>` routes
   `MEMORY.md` entries into the project facts file (created when absent) while `USER.md`
   still goes to `user.md`; duplicates skipped; a limit stops the file's import and the
   report lists the rest, exit 1; one ledger entry per target with `writeFileBackup`, and
   `skill rollback memory/<kind> --entry <id>` restores the pre-import file; `--dry-run`
   writes nothing (find-diff of the home); a missing source → exit 1 with the path.
3. RED: both verbs refused under `HERALD_ROLE=worker|judge|reflector|curator`.
4. GREEN. README (the Hermes copy-into-`~/.hermes/memories/` sentence) + CHANGELOG + help
   pins. Gates, judge, merge.
