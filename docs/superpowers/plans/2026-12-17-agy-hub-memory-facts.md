# `agy-hub` Memory Facts Implementation Plan (Tasks 28–31)

*Renamed 2026-12-21: this project is now `herald` (npm package `antigravity-herald`); "agy-hub" below means herald.*

> **For agentic workers:** Execute one task per Kanban card, task-by-task, following TDD
> (`test` → `fail` → `implement` → `pass` → `commit`). Each task lands as one clean
> merge into local `main` and removes its worktree, so the next task branches from an
> updated `main`. Read the spec section named in the task before writing code.

**Goal:** Close the three gaps of the fact files: `memory patch` (correct one entry), project
facts (`~/.agy-hub/projects/<slug>/memory.md`) injected into every worker and judge prompt of that
project, and `memory consolidate` — a CLI-validated ephemeral `agy` session that rewrites a full
file inside its limit, with backup, ledger and `skill rollback` as the undo path.

**Spec:** `docs/superpowers/specs/2026-12-17-agy-hub-memory-facts-design.md` (§ referenced below).
**Parent plan style:** `docs/superpowers/plans/2026-12-15-agy-hub-skills.md`.

**Stack:** unchanged — Bun, TypeScript, `zod`, `bun:sqlite`, `@agentclientprotocol/sdk`. No new dependency.

---

## Global Constraints (in addition to `AGENTS.md`)

- Public repo hygiene: no secrets, tokens, private identifiers, employer names or personal
  machine paths in tracked files (the hygiene test scans every commit).
- All tests run offline under a temp hub home (`AGY_HUB_HOME` / `homeDir`), never under the
  real `~/.agy-hub`. Model calls go through a scripted fake `AgentRunner`
  (`test/worker-pipeline.test.ts`, `test/daemon.test.ts` show the existing fakes).
- Mutating `memory` commands (`add`, `patch`, `remove`, `consolidate`) refuse under
  `AGY_HUB_ROLE` ∈ {`worker`, `judge`, `reflector`, `curator`} — one shared guard in `src/cli.ts`.
- No behaviour change for a home without project facts: no `projects/<slug>/memory.md` → nothing
  appended to any prompt; the worker/judge prompts are byte-identical to today.
- The pinning tests (`test/cli.test.ts` help text + README rows, slash-command lists) are
  extended deliberately in the same commit and the handoff says so.
- `agy` is the only backend. The consolidation session is an `AgyAcpRunner` exactly like the
  reflector; no alternative runner, no fallback.

## File structure (new or touched)

```
src/memory.ts                      patchMemoryLine, projectMemoryPath, loadProjectMemory,
                                   PROJECT_MEMORY_TEMPLATE, renderProjectFactsAppendix
src/memory/consolidate.ts          (new) the consolidation procedure: prompt, validate, backup, write
src/skills/render.ts               composeWorkerSystemPromptAppend(workflowText, projectFacts, skills)
src/hub/prompt.ts                  renderMemoryProtocolLine: patch, consolidate, --project
src/kanban/worker.ts               project facts appendix for the worker and the judge
src/daemon.ts                      judge runner gets the appendix; nothing else
src/skills/ledger.ts               op "memory_consolidate", skillId "memory/<kind>"
src/cli.ts                         memory patch|consolidate, --project on every memory verb
src/doctor.ts                      project files, ≥ 90 % warnings
src/config.ts                      memory.projectMaxChars, memory.consolidateTimeoutSec
README.md                          CLI reference rows, Configuration reference, Memory and persona
test/memory.test.ts, test/memory-consolidate.test.ts (new), test/cli.test.ts,
test/config.test.ts, test/worker-pipeline.test.ts, test/orchestrator.test.ts,
test/doctor.test.ts, test/ledger.test.ts
```

---

## Task 28: `memory patch` — correct one entry (spec §3.1, §5)

**Files:** `src/memory.ts`, `src/cli.ts`, `src/hub/prompt.ts`, `README.md`, `test/memory.test.ts`,
`test/cli.test.ts`, the prompt test that pins the protocol line.

**Steps:**
1. Failing tests for `patchMemoryLine(raw, oldText, newText, fileLabel, limit)`: unique match rewrites the
   line as `- <new>`; leading `- ` in `newText` not doubled; missing → error `no entry containing`;
   two matches → `ambiguous: 2 entries contain`; `newText` already present elsewhere → `already saved`;
   empty old/new → error; over the limit → the `appendMemoryFact` refusal text; comment blocks
   kept, inline comment on the patched line dropped, result ends with `\n`, CRLF input normalised.
2. Implement `patchMemoryLine` in `src/memory.ts` on top of `lineScan` / `memoryEntryLines`.
3. Failing CLI tests: `memory patch "<old>" --with "<new>" [--to user|memory]` → exit 0, the
   `patched <file>: "<old>" → "<new>" (<chars>/<limit> chars)` line, the file written atomically;
   refusals exit 1 with the core error and leave the file untouched; `--with` missing → usage error;
   role guard. Extend the help text and the README `memory` rows; update the pinning assertions.
4. Implement the verb in `runMemoryCommand` (same read → core → `writeMemoryFileAtomic` path as `add`).
5. Protocol line: add the `patch` sentence (`src/hub/prompt.ts`), pin it in the prompt test.
6. Gates (`bun test && bun x tsc --noEmit`), commit `feat: memory patch — correct one entry`,
   merge `--no-ff` into local `main`, gates on `main`, remove worktree + branch.

**Acceptance:** all steps green; `agy-hub memory patch "port 47310" --with "port 47311"` on a
temp home rewrites exactly one line; the handoff lists the new help-text rows and the test files
extended. Cap `max_runtime_seconds: 3000`.

## Task 29: project facts for workers and judges (spec §3.2, §4, §5)

**Files:** `src/memory.ts`, `src/skills/render.ts`, `src/kanban/worker.ts`, `src/daemon.ts`,
`src/cli.ts`, `src/doctor.ts`, `src/config.ts`, `src/hub/prompt.ts`, `README.md`, tests listed above.

**Steps:**
1. Failing tests: `projectMemoryPath(homeDir, slug)`; `PROJECT_MEMORY_TEMPLATE` is comment-only;
   `loadProjectMemory` for missing / comment-only / unreadable / over-limit files;
   `renderProjectFactsAppendix` → `""` for the first three, `Project facts (<slug>) — what is true
   about this repository in every task:\n<text>` otherwise.
2. Config: `memory.projectMaxChars` (1500) with a `config.test.ts` default/bound test.
3. `composeWorkerSystemPromptAppend(workflowText, projectFactsAppendix, skillsAppendix)` — order
   workflow → project facts → skills; a pipeline test asserts the worker `systemPromptAppend` and
   the judge runner's `systemPromptAppend` carry the appendix for a task of a configured project
   and are byte-identical to today's when the file is absent.
4. CLI: `--project <slug>` on `show | add | remove | patch | path`; unknown slug → exit 1 with the
   configured list; `add --project` creates `projects/<slug>/memory.md` from the template (0600,
   parents created) before appending; `show` without `--project` lists existing project files;
   `path --project` prints the file. Writes under `--project` go through the same role guard.
   Help text + README rows + pinning tests.
5. Doctor: the `memory` check walks `config.projects` (unreadable / truncated) — tests.
6. Protocol line: one sentence for `--project` facts; pin it.
7. Gates, commit `feat: project facts — ~/.agy-hub/projects/<slug>/memory.md reaches workers and judges`,
   merge `--no-ff`, gates on `main`, remove worktree + branch.

**Acceptance:** a task of project X whose `projects/X/memory.md` has one fact shows
`Project facts (X)` in both the worker and the judge prompt; a home without the file shows no
difference (byte-identical prompts). Cap `max_runtime_seconds: 3600` (coder + one judge round;
commit by ~T+30, judge right after).

## Task 30: `memory consolidate` — make room inside the limit (spec §3.3, §4, §6)

**Files:** `src/memory/consolidate.ts` (new), `src/skills/ledger.ts`, `src/cli.ts`, `src/doctor.ts`,
`src/config.ts`, `src/hub/prompt.ts`, `README.md`, `test/memory-consolidate.test.ts` (new),
`test/cli.test.ts`, `test/config.test.ts`, `test/doctor.test.ts`, `test/ledger.test.ts`.

**Steps:**
1. Config: `memory.consolidateTimeoutSec` (120) + test.
2. Ledger: `op: "memory_consolidate"` with `skillId: "memory/<kind>"` (kind = `user`, `memory`,
   `project/<slug>`); `skill log` lists it; `skill rollback memory/<kind> --entry <id>` restores
   the backup — tests in `test/ledger.test.ts` / the CLI test.
3. `src/memory/consolidate.ts`: `buildConsolidatePrompt(entries, limit, label)`,
   `validateConsolidatedMemory(original, output, limit): { raw } | { error }` (markers, every
   non-blank line `- `, ≥ 1 entry, ≤ limit, differs from the original visible text, entry count
   did not grow, no secret via `src/redact.ts`, comments re-applied), and
   `consolidateMemory({ homeDir, path, kind, runSession, dryRun })` where `runSession` is an
   injected `(prompt) => Promise<string>` so the tests script it; the CLI wires an ephemeral
   read-only `AgyAcpRunner` (`models.curator`, `AGY_HUB_ROLE=curator`, cwd = hub home, no tools,
   timeout from config) exactly like the reflector.
4. Failing tests with the fake runner: valid body → backup, ledger entry, atomic write, the
   `consolidated <file>: <before> → <after> chars (<limit>), entries <n1> → <n2>, backup <id>` line;
   `--dry-run` prints `would …` and writes nothing; each invalid-output class (no markers, prose
   line, over limit, grew, identical, secret) → exit 1 naming the rule, file untouched; runner
   throws (geo-block text) → exit 1 `consolidate: session failed: …`, file untouched; `--to soul`
   refused; empty file refused.
5. Doctor: ≥ 90 % warning per file (global and project) with the `consolidate` fix line — tests.
6. Help text + README (`memory consolidate` row, the "when the file is full" paragraph in
   *Memory and persona*); protocol line sentence; pinning tests.
7. Gates, commit `feat: memory consolidate — a read-only agy session rewrites a full fact file inside its limit`,
   merge `--no-ff`, gates on `main`, remove worktree + branch.

**Acceptance:** with a scripted fake session, a 2 500-char `user.md` becomes ≤ 2 500 chars with
one more fact addable afterwards; `agy-hub skill rollback memory/user --entry <id>` restores the
previous text byte-for-byte. Cap `max_runtime_seconds: 3600`.

## Task 31: final review of Tasks 28–30 (spec §3–§7)

**Steps:**
1. Audit time-box ≤ 12 min: read the three diffs as one (`git log`/`git diff` over the three
   merge commits) against spec §3, §5, §6; check the README against the help text; check that no
   prompt changed for a home without project facts; check the role guard covers every new verb.
2. Fix what the audit finds (small, in the worktree); gates.
3. Start the judge by T+25 with the three diffs; apply non-blocking notes that change behaviour;
   one delta round.
4. Merge `--no-ff`, gates on `main`, remove worktree + branch; handoff lists every change made.

**Acceptance:** `Verdict: PASS` on the final diff; findings not fixed go to the handoff.
Cap `max_runtime_seconds: 3600`.
