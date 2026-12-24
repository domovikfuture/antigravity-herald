# herald — memory facts II: the reflector learns project facts, cron jobs carry project facts, facts are searchable, Hermes memory import/export

Date: 2026-12-21. Status: approved by the maintainer (decisions in §9). Supersedes the
"Out of scope" list of `2026-12-17-agy-hub-memory-facts-design.md` §9.

## 1. Summary

Four additions around the memory fact files that Task 23 / 28–30 shipped:

1. **The reflector learns facts.** After a task finishes, the reflection session that
   today proposes skill lessons may also return one short durable fact about the
   repository (a command, a convention, a constraint, a pitfall). In `auto` mode it is
   appended to the project's facts file through the same ledger/backup/rollback path as
   everything else that writes memory; in `propose` mode it is posted to chat with the
   exact `herald memory add` command.
2. **Cron jobs carry project facts.** A cron job may name a project; its prompt jobs get
   the same "Project facts" appendix that every Kanban worker and judge already receive.
3. **Facts are searchable.** `herald search "<q>" --facts` (and `/search facts <q>`) covers
   the profile memory files and every project's facts file — a plain scan, no new FTS table.
4. **Hermes memory import/export.** `herald memory import --from-hermes` reads Hermes'
   `USER.md` / `MEMORY.md`; `herald memory export --to-dir <dir>` writes them back in
   Hermes' format. Merge-only, deduplicated, ledger-backed, never overwriting.

## 2. Goals / Non-goals

Goals: facts stay curated (dedupe, limits, rollback, notices); no behaviour change for
tasks, judges, skills or existing memory commands; everything testable offline with a
temp home.

Non-goals: a facts editor; automatic import on daemon start; changing Hermes itself;
FTS indexing of facts (files are small); facts for script/monitor cron jobs (no prompt).

## 3. Verified facts (as of `main` `2ede4e9`)

- Reflector: `src/skills/learn.ts` — `ReflectionInput` has `projectSlug?: string | null`
  (line 44); `buildReflectionPrompt(input, skillsIndex, maxCandidates)` (145) builds the
  one-shot reflection prompt; `parseCandidates` / `parseLessons` (311 / 330) parse the
  answer's JSON; `reflectOnTask(deps, input)` (437) runs the session and applies lessons;
  `describeReflection(outcome)` (349) renders the chat notice; mode comes from
  `skills.autoLearn` = `off | propose | auto`, default `auto` (`src/config.ts:158`).
- Memory: `src/memory.ts` — `memoryEntryLines(raw)` (383) splits a memory file into
  entries on `§` lines; `appendMemoryFact(raw, fact, kind, limit, fileLabel?)` (242)
  appends with limit enforcement; `projectMemoryPath(homeDir, slug)` (448),
  `createProjectMemoryFile` (578), `loadProjectMemory(homeDir, slug, config)` (475) →
  `ProjectMemoryStatus { slug, path, exists, unreadable, text, … }` (452);
  `renderProjectFactsAppendix(status)` (504) renders the appendix; the limit of a project
  facts file is `memory.projectMaxChars` (doctor).
- Facts injection today: `src/kanban/worker.ts:744` renders the appendix for Kanban
  workers; nothing else injects it.
- Rollback: `skill rollback memory/<kind> --entry <ledger-id>` with kind
  `user | memory | project/<slug>` is intercepted in `cmdSkillWrite` (`src/cli.ts:2194`)
  and restores the single-file backup written by `writeFileBackup` (`src/skills/ledger.ts`).
- Role guard: `memory add|patch|remove|consolidate` are refused under
  `HERALD_ROLE=worker|judge|reflector|curator`; the daemon itself writes (the session only
  proposes).
- Cron: `CronJobInput` (`src/cron/manager.ts:106`) = `{ id, cron?, timezone?, interval?,
  prompt?, monitorCommand?, scriptCommand?, deliver?, paused? }` — no project;
  `CronSchedulerDeps` (`src/cron/scheduler.ts:128`) has no home/config; prompt jobs run in
  `runAgentOutcome` (967) → `startSession({ cwd, systemPromptAppend })` (1181) with
  `systemPromptAppend` from deps or `DEFAULT_CRON_SYSTEM_PROMPT_APPEND`; the daemon builds
  the deps in `buildCronSchedulerDeps` (`src/daemon.ts:118`).
- Search: `SearchKind = "tasks" | "messages"` (`src/search.ts:12`), `SEARCH_KINDS` (45);
  `searchHub` serves `/search` (`src/daemon.ts:697`); CLI
  `search "<query>" [--limit 20] [--tasks|--chat] [--since <YYYY-MM-DD>] [--json]`
  (`src/cli.ts:403`).
- Hermes memory: file-backed, `~/.hermes/memories/USER.md` and `MEMORY.md` for the default
  profile (`get_hermes_home() / "memories"`, `~/.hermes/hermes-agent/tools/memory_tool.py:38`),
  entries joined by `"\n§\n"`, budgets 2200 / 1375 chars
  (`tools/memory_tool_store.py`). herald's `memoryEntryLines` already splits on the same
  `§` lines.

## 4. Design

### 4.1 The reflector learns facts (`src/skills/learn.ts`)

Prompt. `buildReflectionPrompt` gains a block, only when `input.projectSlug` is set:

```
Project facts (<slug>) — what is true about this repository today:
<comment-stripped facts text, clamped to 4 000 chars, or "(none yet)">

Facts are one-line truths about the repository — a command, a convention, a constraint, a
pitfall — not procedures (those are skills). If the task outcome shows exactly one durable
fact that is missing above, return it in "facts" as ONE line of at most 240 characters;
otherwise return "facts": [].
```

Answer contract. The existing JSON gains `"facts": string[]` (optional; 0–3 entries
after parsing — the prompt asks for one; each trimmed, single line (newlines become
spaces), ≤ 240 chars). `parseFactCandidates(text)` sits next to `parseCandidates` /
`parseLessons` and tolerates a missing key (older models) → `[]`.

Application, in `reflectOnTask` after the lesson stage, when `projectSlug` is set and
`skills.autoLearn !== "off"`:

1. Load `loadProjectMemory(homeDir, slug, config)`; when the file is unreadable → record
   `fact_skipped { reason: "unreadable" }`, done.
2. Dedupe: normalize (lower-case, collapse whitespace, strip trailing `.`) the candidate and
   every `memoryEntryLines(raw)` entry; skip when either contains the other.
3. `auto`: `writeFileBackup(path)` → `appendMemoryFact(raw, fact, <kind and limit exactly as
   `memory add --project <slug>` uses>, projectMemoryFileLabel(slug))` → atomic write →
   ledger entry `{ action: "learn", kind: "project/<slug>", entry: <id>, taskId, fact }`.
   An over-limit refusal is not an error: nothing is written, `fact_skipped
   { reason: "full" }`, the notice names `herald memory consolidate --project <slug>`.
   Success → `fact_learned { entry, fact }` and the chat notice gains one line
   (`Project fact learned (<slug>): «…» — undo: herald skill rollback memory/project/<slug> --entry <id>`).
4. `propose`: nothing written; `fact_proposed { fact }`; the notice posts the fact and the
   exact command `herald memory add "<fact>" --project <slug>`.
5. `off`: no prompt block, no parsing, no events.

The CLI role guard is untouched: the daemon writes, the session proposes.

### 4.2 Cron jobs carry project facts (`src/cron/*`, `src/config.ts`, `src/daemon.ts`)

- `CronJobInput.project?: string` and `cronJobs[].project: z.string().optional()` in the
  config schema; `cron add … [--project <slug>]`; `/cron add` accepts `--project <slug>`
  (same parser); `cron list [--json]` shows `project`; `jobBodyProblems` rejects a `project`
  that names no configured `projects[].slug` (message: `project "<slug>" is not configured —
  herald project add it first, or drop --project`).
- `CronSchedulerDeps` gains `homeDir?: string` and `config?: AppConfig` (the daemon passes
  both in `buildCronSchedulerDeps`). In `runAgentOutcome`, for a job with `project`, the
  appendix `renderProjectFactsAppendix(loadProjectMemory(homeDir, job.project, config))` is
  appended to the effective `systemPromptAppend` (after the base text; `""` when the file
  is absent or unreadable, exactly as for Kanban workers). Script and monitor jobs are
  unchanged.
- Doctor: a cron job whose `project` names no configured project → warning with the fix.

### 4.3 Facts search (`src/search.ts`, `src/cli.ts`, `src/daemon.ts`)

- `SearchKind` gains `"facts"`; `SEARCH_KINDS` = tasks, messages, facts. The default
  search (no kind flag) stays tasks + messages.
- Strategy: scan, no FTS table. Documents: every entry of `user.md` and `memory.md`
  (`memoryEntryLines(stripHtmlComments(raw))`) and of every configured project's facts file
  (`loadProjectMemory`); id = `user#<n>` | `memory#<n>` | `project/<slug>#<n>`; title =
  `user.md` | `memory.md` | `project <slug> facts`. A document matches when every query
  token (the existing token rule: at least one letter, digit or underscore) is a
  case-insensitive substring; rank by matched token count, then file order, then entry
  order; excerpt = the entry clamped to the existing excerpt length with the existing
  highlight markers.
- CLI: `search "<query>" [--facts]` (mutually exclusive with `--tasks|--chat`); `--json`
  rows `{ kind: "facts", id, title, excerpt }`. Chat: `/search facts <query>`.

### 4.4 Hermes memory import/export (`src/memory.ts`, `src/cli.ts`)

```
herald memory import --from-hermes [--hermes-profile <name>] [--to project:<slug>] [--dry-run]
herald memory export --to-dir <dir> [--project <slug>] [--force]
```

Import. Source dir: `~/.hermes/memories` (default profile) or
`~/.hermes/profiles/<name>/memories`. `USER.md` entries → agy `user.md`; `MEMORY.md`
entries → agy `memory.md`, or — with `--to project:<slug>` — the project's facts file
(created with `createProjectMemoryFile` when absent; `USER.md` still goes to `user.md`).
Entries are appended in source order through `appendMemoryFact` (same limits and labels as
`memory add`), skipping duplicates (normalized containment, as in §4.1) against the
target's existing entries; the first entry that would exceed the file's limit stops that
file's import (the rest is reported, nothing is lost). One ledger entry per target file,
`{ action: "import", kind, entry: <id>, source, added, skippedDuplicates, notAdded }`,
with a `writeFileBackup` taken before the first write → `skill rollback memory/<kind>
--entry <id>` restores the pre-import file. `--dry-run` prints the plan per target
(file, chars before → after, entries to add, duplicates skipped) and writes nothing.
Exit 0 when every entry landed or was a duplicate; exit 1 when something was not added
(limit) or the source is missing — with the per-file report either way.

Export. Writes `<dir>/USER.md` and `<dir>/MEMORY.md` from the profile files (entries
comment-stripped, joined by `"\n§\n"`, trailing newline); with `--project <slug>` also
`<dir>/<slug>/MEMORY.md` from that project's facts file. Warns when a file exceeds Hermes'
budget (2200 / 1375 chars) with the file's char count. Refuses to overwrite an existing
file without `--force`. Hermes has no import command: the README says to copy the files
into `~/.hermes/memories/` (default profile) — that is the import.

Both verbs are hub-session-only: refused under the worker/judge/reflector/curator roles,
like `memory add`.

## 5. Config / data model

- `cronJobs[].project?: string` (new, optional).
- No new memory file kinds; the project facts file stays a single file with `§` entries.
- Ledger actions added: `learn` (reflector fact), `import`. Event names added:
  `fact_learned`, `fact_proposed`, `fact_skipped`.

## 6. CLI surface (new lines; README + the help pins change in the same commit)

```
  memory import --from-hermes [--hermes-profile <name>] [--to project:<slug>] [--dry-run]
  memory export --to-dir <dir> [--project <slug>] [--force]
  search "<query>" [--limit 20] [--tasks|--chat|--facts] [--since <YYYY-MM-DD>] [--json]
  cron add --id <id> (--cron "<expr>" [--timezone <tz>] | --interval <N[s|m|h|d]) … [--project <slug>]
```

## 7. Failure modes

| Situation | Behaviour |
|---|---|
| reflection answer has no `facts` / malformed | parsed as `[]`; nothing written; the notice says so when the key was present but invalid |
| candidate duplicates an existing entry | skipped, `fact_skipped { reason: "duplicate" }`, not an error |
| project facts file over its limit | nothing written, `fact_skipped { reason: "full" }`, notice names `memory consolidate --project <slug>` |
| project facts file unreadable | `fact_skipped { reason: "unreadable" }`; nothing injected anywhere |
| `autoLearn: "propose"` | nothing written; chat notice with the exact `memory add` command |
| `cron add --project <unknown>` | refused with the fix; `cron list` unchanged |
| cron job's project removed later | the job still runs; the appendix is `""`; doctor warns |
| import source missing | exit 1, names the path |
| import hits a file limit | partial: earlier entries landed (ledger-backed), the rest reported, exit 1 |
| export target exists | refused without `--force` |

## 8. Tests (`bun test`, offline, temp homes)

- learn: prompt block present only with `projectSlug` and `autoLearn !== "off"`;
  `parseFactCandidates` (missing key → `[]`, over-long → cut/refused per §4.1, newline → space);
  auto → file gains the entry, ledger entry written, rollback restores the previous file;
  duplicate → skipped; full → skipped with the consolidate hint; propose → nothing written,
  notice carries the command; off → nothing.
- cron: `jobBodyProblems` rejects an unknown project; a prompt job with `project` gets the
  appendix in `systemPromptAppend` (fake runner captures `startSession`), without → unchanged;
  script job with `project` → no appendix; `cron list --json` shows `project`; doctor warns.
- search: facts kind finds in user/memory/project files with the id/title shape; default
  search unchanged (pin); `--facts` with `--tasks` is a usage error; `/search facts` works.
- import/export: round trip export → import into a fresh home reproduces the entries;
  `--to project:<slug>` routing; duplicates skipped; limit stops and reports; ledger +
  rollback; `--dry-run` writes nothing (find-diff); export refuses to overwrite without
  `--force`; role guard refuses both verbs.

## 9. Decisions (maintainer, 2026-12-21)

- Reflector facts follow `skills.autoLearn` (default `auto`), ledger and rollback included.
- Hermes import maps `USER.md → user.md`, `MEMORY.md → memory.md`, with optional
  `--to project:<slug>` for the memory entries. Export is the mirror image.

## 10. Out of scope

Automatic import on daemon start; a facts editor; facts search over FTS5; facts for
script/monitor jobs; changing Hermes.
