# `agy-hub` Memory Facts: Patch, Consolidation at the Limit, Project Facts — Design

**Date:** 2026-12-17
**Repository:** `/Users/Shared/agy-hub` (Bun + TypeScript, MIT)
**Parent specs:** `2026-12-14-agy-hub-design.md` (MVP), `2026-12-15-agy-hub-chat-ops-design.md` §7 (memory and persona), `2026-12-15-agy-hub-skills-design.md` (ledger, backups, reflector pattern)
**Status:** approved scope (maintainer, 2026-12-17): a + b + c — consolidation when a fact file is at its limit, a `patch` operation, project-scoped facts for task workers.

---

## 1. Intent

The three fact files (`soul.md`, `user.md`, `memory.md`) shipped with chat-ops (Task 20). In use, three gaps show up:

1. **A full file refuses new facts.** `appendMemoryFact` returns `adding it would make … exceed its limit` and the fact is lost unless the user shortens the file by hand. Nothing helps the user make room.
2. **Corrections are remove + add.** A fact that is still true but wrong in a detail (a port, a name) has to be removed and re-added; the chat protocol only knows `add` and `remove`.
3. **Facts are global only.** Workers and judges get the workflow text and the skills appendix, never the facts that hold for one repository (`release is `bun release`, never `npm``), because `user.md` / `memory.md` are the hub assistant's and cron's, not a project's.

This design adds: `agy-hub memory patch`, `agy-hub memory consolidate` (an ephemeral read-only `agy` session rewrites the file inside the limit; the CLI validates, backs up and writes atomically), and project facts (`~/.agy-hub/projects/<slug>/memory.md`) that reach every task worker and judge of that project.

## 2. Verified facts (code, 2026-12-17)

- `src/memory.ts`: `MEMORY_FILE_SPECS` (soul/user/memory, limit keys `soulMaxChars` 1500, `userMaxChars` 2500, `memoryMaxChars` 2500 — `src/config.ts` `memorySchema`); `appendMemoryFact(raw, fact, kind, limit)` refuses a duplicate and an over-limit result (`memory.ts:231-253`); `removeMemoryLines(raw, substring, kind)` removes every visible entry line containing the substring (`memory.ts:271-291`); `memoryEntryLines`, `lineScan` (per-line visibility under HTML comments); `writeMemoryFileAtomic` (tmp + rename, keeps mode); `loadMemoryFiles` clamps each text to its limit and emits `memoryFileWarning` per truncated file.
- `src/hub/prompt.ts:19-24` `renderMemoryProtocolLine` — the chat protocol: save with `memory add`, replace or remove with `memory remove`, keep within limits (`memory show`). Injected always (`prompt.ts:157-159`).
- `src/cli.ts:2294-2380` — `memory show|add|remove|path`; writes refuse under `AGY_HUB_ROLE` ∈ {worker, judge, reflector, curator} (`cli.ts:2358`).
- `src/doctor.ts:484-514` — the `memory` check: unreadable / truncated files with the fix line.
- Workers: `src/kanban/worker.ts:703-720` `renderTaskSkillsAppendix` → `composeWorkerSystemPromptAppend(workflowText, skillsAppendix)` (`src/skills/render.ts:103-105`) → `runner.startSession({ cwd, systemPromptAppend })` / `loadSession(…, { systemPromptAppend })` (`worker.ts:816-820`). No facts reach the worker.
- Judge: a separate `judgeRunner` (`src/daemon.ts:548`) with its own `systemPromptAppend` over the diff — no facts either.
- Reflector: one ephemeral read-only `AgyAcpRunner` per reflection, `models.reflector`, cwd = hub home, `AGY_HUB_ROLE=reflector` (`src/daemon.ts:588-600`), fire-and-forget, bounded by `skills.reflectorTimeoutSec`. The pattern to reuse for consolidation.
- Ledger and backups: `src/skills/ledger.ts` — `appendLedger(homeDir, entry)`, `createBackup`, `restoreBackup`, `listBackups`, `newLedgerId`; `agy-hub skill log` and `skill rollback <name> --entry <id>` read them.
- Project home layout: project skills live in `~/.agy-hub/projects/<slug>/skills/` (`src/skills/store.ts:90-92`); `findProjectByPath(config, cwd)` resolves the project of a path (`store.ts:512`).
- Pinning tests: `test/cli.test.ts` asserts the README documents every help-text command and flag; `test/examples.test.ts` runs every example config through `loadConfig`.

## 3. Design

### 3.1 `memory patch` (gap 2)

CLI: `agy-hub memory patch "<old>" --with "<new>" [--to user|memory] [--project <slug>]`.

Core (`src/memory.ts`): `patchMemoryLine(raw, oldText, newText, fileLabel, limit): MemoryPatchResult` (`{ raw, patched: 1 } | { error }`; `fileLabel` is the display name used in errors — `user.md`, `memory.md` or `projects/<slug>/memory.md`):

- `oldText` empty / `newText` empty → error.
- Candidate lines = visible entry lines (`lineScan`) whose comment-stripped text contains `oldText` (plain `includes`, case-sensitive — same semantics as `remove`).
- 0 candidates → `no entry containing "<old>" in <file>`; ≥ 2 → `ambiguous: <n> entries contain "<old>" — name a longer span`.
- Exactly one → the line is replaced by `- <newText.trim()>` (the `- ` prefix is written by the function, so a `newText` that already starts with `- ` is normalised, not doubled).
- Duplicate check: if another visible entry equals `- <newText>` or `<newText>` → `already saved: <newText>`.
- Inline comments on the patched line are dropped (the line is rewritten); comment blocks and blank lines elsewhere are kept; the result ends with `\n`.
- Limit: `memoryContributionChars(result) > limit` → the same refusal text as `appendMemoryFact`.

CLI exit 0 prints `patched <file>: "<old>" → "<new>" (<chars>/<limit> chars)`; refusals exit 1 and leave the file untouched. Role guard as for `add`.

Chat protocol (`renderMemoryProtocolLine`): `Correct an entry with <cli> memory patch "<old words>" --with "<new text>"; remove entries that are no longer true (<cli> memory remove "<substring>").`

### 3.2 Project facts (gap 3)

**File:** `~/.agy-hub/projects/<slug>/memory.md` — `projectMemoryPath(homeDir, slug)`. Created lazily by the first `memory add … --project <slug>` from a comment-only template (`PROJECT_MEMORY_TEMPLATE`: `<!-- projects/<slug>/memory.md: what is true about this repository in every task … -->`), mode 0600, parent directories created. `init` does not create it (a project without facts has no file, and nothing is appended to any prompt).

**Loader:** `loadProjectMemory(homeDir, slug, config): ProjectMemoryStatus` — `{ slug, path, exists, unreadable, text, chars, limit, truncated }` with `limit = config.memory.projectMaxChars` (new key, default 1500). Never throws, same semantics as `loadMemoryFiles` for one file (missing → `exists false`, unreadable → `exists true, unreadable true`, text `""`; comment-stripped and clamped).

**Where it reaches:**

- Every **worker** session of a task that belongs to project `<slug>`: `renderProjectFactsAppendix(status)` → `Project facts (<slug>) — what is true about this repository in every task:\n<text>`; `""` when the file is missing, unreadable or only comments, so a home without project facts changes no prompt. `composeWorkerSystemPromptAppend(workflowText, projectFactsAppendix, skillsAppendix)` — order: workflow → project facts → skills (the skills index and protocol stay last).
- Every **judge** session of the same task: the same appendix in the judge runner's `systemPromptAppend` (the judge checks the diff against the project's conventions).
- **Not** the hub chat prompt (the hub session is project-agnostic) and **not** cron prompt jobs (a job may name several projects). The hub assistant reads them on demand with `memory show --project <slug>` and writes them with `memory add|patch|remove … --project <slug>`.
- Workers, judges, the reflector and the curator never write facts: the existing role guard covers `--project` writes (same code path).

**CLI:** `memory show | add | remove | patch | path | consolidate` all take `[--project <slug>]`. `--project` must be a configured project slug (`config.projects[].slug`); otherwise `error: unknown project "<slug>" (configured: a, b)` exit 1. `memory show` without `--project` prints the three global files and then one line per project file that exists: `projects/<slug>/memory.md  <chars>/<limit> chars (memory.projectMaxChars)`. `memory path --project <slug>` prints the project file path.

**Doctor:** the `memory` check also walks `config.projects`, reporting unreadable and truncated project files with the same fix lines (`run "agy-hub memory show --project <slug>" and shorten it`), and — new, for every file including the global ones — a warning at ≥ 90 % of the limit: `<file> is at <chars>/<limit> chars; run "agy-hub memory consolidate --to <kind> [--project <slug>]" before it fills up`.

### 3.3 `memory consolidate` (gap 1)

CLI: `agy-hub memory consolidate [--to user|memory] [--project <slug>] [--dry-run]`. Neither flag → the global `memory.md`; `--project <slug>` → that project's file (then `--to` is a usage error). (`soul.md` is persona prose, not entries — `--to soul` is refused: `error: consolidate works on entry files (user, memory, project facts)`.)

Procedure (CLI, deterministic parts in `src/memory.ts` / a new `src/memory/consolidate.ts`):

1. **Inputs.** Read the file; entries = `memoryEntryLines(raw)`; comments = the raw text's comment blocks (kept verbatim). Empty entry list → exit 1 `nothing to consolidate`.
2. **Session.** One ephemeral read-only `AgyAcpRunner`, the reflector's setup (`src/daemon.ts:588-600`) with `AGY_HUB_ROLE=curator`, `models.curator`, cwd = hub home, no tools, timeout `memory.consolidateTimeoutSec` (new, default 120). The prompt carries: the file's purpose line (from the spec label), the entries numbered, the limit, and the rule — *merge what overlaps, reword what is verbose, drop nothing that is still true; short declarative entries, one fact per line, same language as the entries; output the new file between `<<<MEMORY` and `MEMORY>>>`, nothing else*. The assistant's own instruction is to run it when `add` refuses because of the limit, then retry the add.
3. **Validation** (any failure → exit 1, file untouched, the model output is not written): the output has both markers; the body, after `stripHtmlComments`, has at least one entry line and every non-blank line starts with `- `; `memoryContributionChars(result) ≤ limit`; the result differs from the current visible text; no redacted secret in the result (`src/redact.ts` — the same check every skill write passes); the number of entries did not grow (a consolidation makes room, it does not add facts). *As built (Task 30):* a repeated entry is refused too (`memory add` refuses an exact duplicate), and a proposal that only reorders the entries or changes blank lines is refused as "the same as the current one".
4. **Backup + ledger + write.** `appendLedger(homeDir, { op: "memory_consolidate", skillId: "memory/<kind>" | "memory/project/<slug>", … })` after `createBackup` of the current file (`~/.agy-hub/backups/<ledgerId>-memory-<kind>.md`, through the existing helpers with `skillId = memory/<kind>` so `skill rollback memory/<kind> --entry <ledgerId>` restores it); then `writeMemoryFileAtomic(path, result)`. *As built (Task 30):* a memory file is ONE file, so the backup is a single-file record (JSON, mode 0600) under `<home>/skills/.backups/` written through the ledger's file-backup helpers with `skillId = memory/<kind>`; the rollback command is exactly as specified.
5. **Output.** `consolidated <file>: <before> → <after> chars (<limit>), entries <n1> → <n2>, backup <ledgerId>`; `--dry-run` prints the same line prefixed `would ` and writes nothing (no ledger, no backup).

Failure isolation: a model that cannot be reached (geo-block, quota, auth), a timeout, a daemon-less machine, invalid output — the file is never touched; the error names the step. The hub chat sees the exit code and can tell the user; the next `add` retry is the assistant's job (protocol line).

Chat protocol (`renderMemoryProtocolLine`) gains: `When memory add refuses because the file is at its limit, run <cli> memory consolidate [--to <file>] [--project <slug>] and retry.`

## 4. Config

| Key | Default | Meaning |
| --- | --- | --- |
| `memory.projectMaxChars` | `1500` | Limit of one project facts file, chars after comments. |
| `memory.consolidateTimeoutSec` | `120` | Bound of the consolidation session. |

No new model key: consolidation uses `models.curator` (`gemini-4-hydrogen-low` by default) under `AGY_HUB_ROLE=curator`.

## 5. CLI surface (help text, README table and `test/cli.test.ts` change together)

```
memory show [--file soul|user|memory] [--project <slug>]
memory add "<fact>" [--to user|memory] [--project <slug>]
memory patch "<old>" --with "<new>" [--to user|memory] [--project <slug>]
memory remove "<substring>" [--to user|memory] [--project <slug>]
memory consolidate [--to user|memory] [--project <slug>] [--dry-run]
memory path [--file soul|user|memory] [--project <slug>]
```

## 6. Failure modes

| Case | Behaviour |
| --- | --- |
| `patch` span in 0 or ≥ 2 entries | exit 1, file untouched |
| `patch` result over the limit | exit 1 with the numbers, file untouched |
| `--project` slug not configured | exit 1, lists the configured slugs |
| project file unreadable | `exists/unreadable`, nothing appended to prompts, doctor warning |
| consolidation model unreachable / timeout | exit 1 `consolidate: <step> failed: <error>`, file untouched |
| consolidation output invalid (no markers, prose lines, over limit, grows, secret) | exit 1 naming the rule, file untouched |
| ledger append fails after the backup was written | the write is skipped, the orphan backup file is removed, exit 1 — nothing changed |
| write fails after the ledger entry | exit 1; `skill rollback memory/<kind> --entry <id>` restores the identical previous content |

## 7. Test strategy (offline, temp hub home, fake `AgentRunner`)

- `test/memory.test.ts`: `patchMemoryLine` (unique / missing / ambiguous / duplicate / limit / comment preservation / CR / trailing newline), `projectMemoryPath`, `PROJECT_MEMORY_TEMPLATE` contributes nothing, `loadProjectMemory` states, `renderProjectFactsAppendix` empty when absent.
- `test/cli.test.ts`: help text pins + README rows for `patch`, `consolidate`, `--project`, `--dry-run`; `memory patch` end-to-end on a temp home; role guard for `patch` and `--project` writes; `--project` with an unknown slug.
- `test/config.test.ts`: `projectMaxChars`, `consolidateTimeoutSec` defaults and bounds.
- `test/worker-pipeline.test.ts`: the worker prompt append carries `Project facts (<slug>)` for a task of a configured project and nothing for a project without a file; the judge runner receives it too.
- `test/orchestrator.test.ts` (or `prompt` test file): the protocol line names `patch`, `consolidate` and `--project`.
- `test/doctor.test.ts`: project file unreadable / truncated / ≥ 90 % warnings.
- `test/ledger.test.ts` + a new `test/memory-consolidate.test.ts`: scripted fake runner returns a valid body → backup, ledger `memory_consolidate`, atomic write, output line; each invalid-output class refused; `skill rollback memory/<kind> --entry <id>` restores.

## 8. Decisions (maintainer, 2026-12-17)

- Scope: a (consolidation) + b (patch) + c (project facts). No other backend than `agy`; consolidation is an `agy` session like the reflector.
- Consolidation is **model-driven but CLI-validated**: the model never writes the file; every rule in §3.3 step 3 is deterministic.
- Project facts live in the hub home (`projects/<slug>/memory.md`), never in the repository, so bot-authored files never appear in a pull request (same reason as the project skills tier).
- Reuse the skills ledger/backups with `skillId = memory/<kind>` so `skill rollback` is the one undo path.

## 9. Out of scope

- A reflector that learns project facts automatically (the reflector writes skills only).
- Facts for cron jobs per project; facts search (`agy-hub search` stays over tasks and chat).
- Import/export of facts from Hermes memory files.
