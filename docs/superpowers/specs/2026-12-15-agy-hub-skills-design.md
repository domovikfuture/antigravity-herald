# `agy-hub` Skills — Self-Learning Skills Design Spec

*Renamed 2026-12-21: this project is now `herald` (npm package `antigravity-herald`); "agy-hub" below means herald.*

**Date:** 2026-12-15
**Status:** approved (product decisions by the maintainer, 2026-12-15)
**Parent spec:** `docs/superpowers/specs/2026-12-14-agy-hub-design.md` (MVP, Tasks 1–12)
**Plan:** `docs/superpowers/plans/2026-12-15-agy-hub-skills.md` (Tasks 13–18)

---

## 1. Summary

`agy-hub` learns from its own work the way Hermes Agent does: reusable procedures and
pitfalls are saved as **skills** (`SKILL.md` + supporting files), an **index** of skills is
injected into every agent session, the full text is loaded **on demand**, new lessons are
captured **automatically after each task** (and on request from chat), and a **curator**
keeps the skill set healthy (usage telemetry, stale → archive, consolidation of
overlapping skills, backups, rollback).

Everything lives under the user's hub home (`~/.agy-hub/`). The public repository ships
only code, tests, docs and generic example skills.

## 2. Goals / Non-Goals

### Goals
1. **Hermes-compatible skill format** so skills can be shared with Hermes and are
   understood natively by the coders (`agy`, `pi`).
2. **Zero-effort learning:** after every finished / failed / blocked task the hub distils
   lessons into skills (`auto` mode by default), with a ledger, backups and rollback.
3. **Learning on request:** the chat assistant saves or updates a skill when the user asks
   or corrects how work should be done.
4. **Repo-level skills:** workers can record repository-specific lessons inside the repo
   (`.agents/skills/`), versioned and reviewed with the task.
5. **Curator:** telemetry, deterministic stale/archive sweep, pin, backup/rollback and
   model-assisted consolidation of overlapping skills.
6. **Safety:** skills are prompt content that persists across sessions — every write is
   secret-redacted, validated, size-capped, logged and reversible; worker/judge sessions
   can never write hub skills.

### Non-Goals (this iteration)
- A general "memory" store for facts (Hermes `memory`/`user` targets) — skills carry
  procedures only. May follow later.
- A non-`agy` runner (e.g. a Pi-backed `AgentRunner`) — the reflector and the curator's
  consolidation call need the `agy` model API; when it is unavailable they are skipped
  and logged.
- Remote sync / marketplace / sharing of skills between machines.
- Automatic writes into project repositories (the hub never commits skills to a project
  on its own; see §7.1 and `skill export`).

---

## 3. Verified facts this design relies on

### 3.1 Hermes Agent (source `~/.hermes/hermes-agent`, `agent/skill_utils.py`, `tools/skill_usage.py`, skill reference `background-systems.md`)
- Skills are directories with a `SKILL.md` (YAML frontmatter `name`, `description`) plus
  optional `references/`, `scripts/`, `templates/`, `assets/`. Only the index
  (name + description) is injected into the prompt; the body is loaded on demand.
- Search roots: profile dir `~/.hermes/skills/` first, then extra configured dirs.
- **Project-local skills** live in `<root>/.hermes/skills` or `<root>/.agents/skills`
  (`root` = nearest `.git` ancestor of the session cwd, worktree-aware). They are treated
  as a prompt-injection vector: loaded only when the root is in
  `skills.trusted_project_dirs`, can be switched off with `skills.project_discovery`,
  and **override same-named profile skills**. Two different skills sharing one name inside
  a tier are *ambiguous* and are not loaded (an `<root>/evil` copy cannot shadow the
  real one). The index is fixed per session.
- Writing discipline: "lessons, not logs" — imperative rule + why, one rule per lesson,
  no incident narration; description reads `Use when <trigger>. <behavior>.`; extend an
  existing skill before adding a new one.
- Curator: sidecar telemetry (`use_count`, `view_count`, `patch_count`,
  `last_activity_at`, `state`, `pinned`), deterministic sweep marking idle skills stale
  and archiving stale ones (never deletes; tar.gz backup first; pinned skills exempt),
  an **opt-in** aux-model pass that consolidates overlapping skills into umbrellas
  (`absorbed_into`), a ledger with before/after manifests, and `only touches skills
  with created_by: "agent"`.

### 3.2 `agy` 1.5.31 (strings of the installed binary; live probing was impossible — model API geo-blocked)
- Skill discovery: `<workspace>/.agents/skills/<name>/SKILL.md`,
  `~/.gemini/config/skills/<name>/`, `~/.agents/skills`, plus `.agents/skills.json`
  pointing at a shared directory.
- A `SKILL.md` without frontmatter or `name` is dropped; `description` must be
  10–200 characters; a skill scope may not exceed 1.5 MiB.
- Print mode / ACP disable the agent's own memory ("Print mode: disabling agent memory
  for this session") — nothing else carries lessons between hub tasks today.

### 3.3 `pi` (package docs: `docs/settings.md`, `docs/cli.md`, `docs/extensions.md`)
- Skills come from settings `skills: string[]` (files or directories), explicit
  `--skill <path>`, and project `.agents/skills/` (after project trust); `--no-skills`
  disables discovered and configured skills.

### 3.4 `agy-hub` hook points (as of `main` `2c711bb`)
- `src/hub/prompt.ts` `buildHubSystemPrompt(config, cliBinPath, { workflowTexts })` —
  the chat assistant's system-prompt appendix (session cwd = hub home).
- `src/kanban/worker.ts` `startSession / loadSession({ systemPromptAppend: workflowText })`
  (L747–750) — the worker's appendix; `buildTaskPrompt` (L113) — the task prompt.
- `src/cron/scheduler.ts` `systemPromptAppend` dependency (L122, L483, L816).
- `src/kanban/dispatcher.ts` `runOne` emits `task_finished` with the pipeline outcome;
  `src/daemon.ts` `dispatcher.onEvent` (L217) consumes it.
- `src/acp/runner.ts` `StartSessionOptions.model` (per-session model via
  `session/set_config_option`), `AgyAcpRunnerOptions.env` (sanitized child env from
  `src/acp/env.ts` `buildSafeAcpEnv`).
- `src/acp/permissions.ts` `evaluatePermissionRequest`: rule 3 asks for any path outside
  the workspace (reads, writes and commands), rule 5 allows everything else.
- `src/config.ts` `ensureUserDirs` (creates `workflows/`, `scripts/`, `logs/`),
  `appConfigSchema`, `projectSchema`.
- `src/cli.ts` `runCli` switch (L1436–1455), `helpText()`, `VALUE_FLAGS`;
  `src/doctor.ts` `DoctorCheck` + `runDoctor`.
- `test/cli.test.ts` binds README to the help text and pins the slash-command lists.

---

## 4. Scopes, layout, precedence

```
~/.agy-hub/
  skills/                         PROFILE tier — applies to every session of this hub
    <name>/SKILL.md               (+ optional references/, scripts/, templates/, assets/)
    .usage.jsonl                  telemetry events, all tiers (append-only)
    .usage.json                   derived snapshot (cache of the fold over .usage.jsonl)
    .ledger.jsonl                 every create/patch/move/archive/… with hashes + backup ref
    .backups/                     tar.gz snapshots taken BEFORE any change to an existing skill
    .archive/                     archived skills: profile/<name>, project/<slug>/<name>
    .proposals/                   propose mode: <id>.json
    .curator.json                 { paused, lastSweepAt, lastConsolidateAt, runs }
    .curator.lock/                mkdir lock while a sweep runs
  projects/<slug>/skills/         PROJECT tier — only for tasks of that project
    <name>/SKILL.md
<repo>/.agents/skills/<name>/     REPO tier — committed in the project repository,
                                 read from the worker's worktree (or project checkout)
```

| Scope | Who writes it | Applies to |
|---|---|---|
| `profile` | reflector (auto), chat assistant, user CLI | all sessions: hub chat, cron, workers of every project |
| `project` | reflector (auto, lessons classified as project-specific), chat assistant, user CLI | workers and tasks of that project only |
| `repo` | the **worker inside its worktree** when `project.skillsRepo === "write"` (committed with the task, reviewed like code), or the user via `skill export` + git | sessions whose cwd is inside that repository |

Rules (mirroring Hermes):
- **Precedence by name:** `repo` > `project` > `profile`. A lower-tier skill with the same
  name is shadowed and reported as `shadowed` by `skill list`.
- **Ambiguity:** two different skills with the same name inside one tier (possible only in
  the repo tier when several roots are configured) are **not loaded** and reported as a
  problem (`ambiguous`). Byte-identical copies are treated as one.
- Dot-entries (`.usage.json`, `.backups/`, …) are never skills.
- **Trust:** projects are registered explicitly by the user, so repo skills of a
  registered project are trusted by default; `project.skillsRepo: "off"` disables the
  repo tier for that project, `"read"` (default) loads without writing, `"write"` lets
  workers add/update them.
- Symlinks are followed, but a skill directory or file that resolves outside its tier
  root is a problem (`symlink_escape`) and is not loaded.
- The hub **never writes into a repository by itself**. `agy-hub skill export` writes a
  skill into the project checkout as an uncommitted file for the user to commit.

### Skill id
`profile/<name>`, `project/<slug>/<name>`, `repo/<name>`.

---

## 5. `SKILL.md` contract

Frontmatter is YAML between two `---` lines. The hub parses **only** top-level `name` and
`description` (plain, single- or double-quoted, or block scalars `|` / `>`); every other
key is ignored (Hermes skills carry `version`, `tags`, `metadata`, …). No YAML dependency
is added.

Validation (each violation is a `SkillProblem`, the skill is not loaded):
- `missing_frontmatter` — file does not start with `---`.
- `missing_name` — no top-level `name`.
- `bad_name` — `name` must match `/^[a-z0-9][a-z0-9-]{1,48}$/`.
- `name_mismatch` — `name` differs from the directory name.
- `bad_description` — `description` missing or not 10–200 characters (agy's rule).
- `empty_body` — nothing but frontmatter.
- `too_large` — directory exceeds 1 MiB (`skills.maxDirBytes`).
- `symlink_escape` — resolves outside its tier root.
- `ambiguous` — same name, different content, same tier.

Skills written **by the hub** additionally follow: description starts with `Use when `,
body ≤ `skills.maxSkillBytes` (default 16 KiB), no secrets (§8), frontmatter contains
only `name` and `description`.

---

## 6. Loading

### 6.1 Catalog
`loadSkillCatalog({ homeDir, config, project?, repoPath? }) → SkillCatalog` (§16).
Reads profile tier, the project tier of `project` (when given), and the repo tier under
`repoPath/.agents/skills` (when `project.skillsRepo !== "off"`). Applies precedence,
ambiguity and `skills.disabled`. Never throws for a broken filesystem; problems are
returned.

### 6.2 Index
`renderSkillsIndex(catalog, { cliBinPath, maxChars })` renders, deterministic and sorted
by scope precedence then name:

```
Skills (procedures this hub has learned — load the full text on demand with `agy-hub skill show <name>` when one matches):
- pr-gated-handoff — Use when finishing a task in gated mode. Push the branch, never main, then stop.
```

Truncated to `skills.maxIndexChars` (default 6000) with a final line
`… and N more (agy-hub skill list)`. Empty catalog → the block is omitted entirely.

### 6.3 Injection points
| Session | What is appended |
|---|---|
| Hub chat (`buildHubSystemPrompt`) | index (profile tier) + **chat protocol** (§7.3) |
| Worker (`startSession` / `loadSession`) | index (all three tiers for the task's project) + **worker protocol** (§7.2) |
| Cron prompt sessions | index (profile tier) |
| Judge | nothing (the reviewer stays independent) |

The hub chat and cron sessions receive a **provider** (`() => string`) so every new
session renders a fresh index; a worker renders it once per task at session start. When
`skills.enabled` is false nothing is appended.

### 6.4 On-demand loading
`agy-hub skill show <name>` prints the full `SKILL.md` (frontmatter included) and lists
supporting files with absolute paths. Resolution without `--project`: repo tier by the
process cwd, then the project named by env `AGY_HUB_PROJECT`, then profile. The daemon
sets `AGY_HUB_PROJECT=<slug>` and `AGY_HUB_ROLE=worker` for worker sessions. A `view`
telemetry event is recorded (`by: "agent"` when `AGY_HUB_ROLE` is set, else `"user"`).

The permission engine needs no change: `agy-hub skill show <name>` contains no path
outside the workspace (rule 5 allows it) and a direct read of `~/.agy-hub/skills/...`
from a worktree is stopped by rule 3 — covered by tests.

---

## 7. Learning — three sources

### 7.1 In-task (worker → repo tier)
With `project.skillsRepo === "write"` the worker appendix says: when the task teaches a
procedure or pitfall **specific to this repository**, add or update
`.agents/skills/<name>/SKILL.md` in the worktree (≤ 60 lines, lessons not logs, no
secrets) and commit it with the task. The judge sees it in the diff; it reaches the
default branch and future worktrees through the normal pipeline.

### 7.2 Worker protocol (text appended to worker sessions)
```
Skills:
<index>
Before starting, load every skill whose description matches the task: agy-hub skill show <name>.
[only when skillsRepo === "write"]
If the task teaches a procedure or pitfall specific to this repository, add or update
`.agents/skills/<name>/SKILL.md` in this worktree (frontmatter: name, description starting
with "Use when"; at most 60 lines; lessons, not logs; no secrets or personal paths) and
commit it with the task.
```

### 7.3 Chat (the user asks or corrects)
Chat protocol appended to the hub system prompt when skills are enabled:
```
Skills:
- The skills index below lists procedures this hub has learned. When one matches the
  request, load it first: agy-hub skill show <name>.
- When the user asks to remember or save a procedure, or corrects how a piece of work
  should be done, save it immediately as a skill — profile scope unless it is specific to
  one project (then `--scope project --project <slug>`):
    new:     agy-hub skill create --name <kebab-name> --description "Use when <trigger>. <what it does>." --file <path of a file you wrote in this directory>
    extend:  agy-hub skill patch <name> --mode append --file <path>
  Confirm in one line with the skill name. Lessons, not logs: imperative rules with the
  reason; no dates, task ids or incident narration; no secrets; personal paths only when
  essential.
```
`/skills` is a new hub slash command (next to `/tasks`): replies with the index.

### 7.4 Reflector (automatic, after a task)
Trigger: `dispatcher.onEvent` → `task_finished` with outcome kind in `skills.reflectOn`
(default `done`, `failed`, `blocked`), `skills.autoLearn !== "off"`, `skills.enabled`.
Runs fire-and-forget from the daemon (never blocks the dispatcher), bounded by
`skills.reflectorTimeoutSec` (default 180).

One ephemeral read-only ACP session (`AgyAcpRunner`, cwd = hub home,
`model: config.models.reflector`, env `AGY_HUB_ROLE=reflector`), **two turns**:

1. **Select.** Input: task title/body (≤ 4000 chars), outcome kind + redacted summary or
   error, the redacted judge text (the non-blocking notes live there), the worker's final
   text (≤ 4000 chars), the task's stage events (`fail_count`, judge rounds, approvals),
   the current skills index, the writing discipline. Output JSON:
   `{"candidates":[{"scope":"profile"|"project","target":"<existing name>"|"NEW","workingTitle":"…"}],"reason":"…"}`
   — at most `skills.maxLessonsPerTask` candidates, or `{"candidates":[]}` when nothing
   generalises ("nothing worth remembering" is the expected answer for routine tasks).
2. **Write.** The hub injects the current text of every existing candidate skill; the
   model returns final lessons:
   `{"lessons":[{"scope","op":"create"|"patch","name","description","rationale","body"?,"patch"?}]}`
   where `patch` is `{"mode":"append"|"replace_section","heading"?,"text"}`.

Parsing: first balanced `{…}` block, then zod validation; any failure → event
`skill_reflection_skipped` and nothing is written.

**Lessons never become tasks and never touch repositories** (no feedback loops): the
reflector writes only the profile and project tiers through the apply pipeline (§8).

---

## 8. Apply pipeline, modes, safety

All writes — reflector, chat CLI, `proposals apply`, consolidation — go through
`applyLesson()` / `applyOps()` in `src/skills/apply.ts`:

1. **Redact:** `redactSecrets(text, loadSecrets(homeDir))` plus a built-in pattern set
   for token-shaped strings (`sk-…`, `ghp_…`, `xox…`, JWT-like, 32+ char hex/base64 runs)
   → `[REDACTED]`.
2. **Forbidden patterns:** `skills.forbiddenPatterns` (regexes) — a hit rejects the
   lesson with a clear message.
3. **Validate:** name, description, size caps (§5); `create` on an existing name becomes
   `patch: append`; `replace_section` whose heading is missing falls back to `append`
   under a `## Lessons` heading (created when absent).
4. **Snapshot:** before changing an existing skill, `tar -czf .backups/<ledgerId>-<id>.tar.gz`.
5. **Write atomically:** temp file in the same directory + rename; dirs `0700`, files
   `0600`; `~/.agy-hub/skills` and `~/.agy-hub/projects/<slug>/skills` are created `0700`.
6. **Ledger + telemetry:** one `LedgerEntry` (§10) and usage events
   (`create`/`patch`, `by: agent|user|curator`).
7. **Report:** on the task: event `skill_learned { lessons: [{ op, skillId, summary }] }`;
   in chat: one system message + Telegram notice per task,
   e.g. `🎓 Skills updated after <task-id>: + pr-gated-handoff (created) · ~ retry-after-timeout (+6 lines)`.
   Rejections are logged in the ledger with `action: "reject"` and surfaced in
   `agy-hub skill log`.

Modes (`skills.autoLearn`, default `"auto"`):
- `auto` — apply immediately.
- `propose` — store `.proposals/<id>.json` (task, lessons, status `pending`) and post
  `🎓 Skill proposal <id>: …  — agy-hub skill proposals apply <id> | drop <id>`;
  `apply` runs the same pipeline with `by: "user"`.
- `off` — no reflector; chat and manual CLI keep working.

**Roles.** The daemon sets `AGY_HUB_ROLE` in the child env of every non-hub runner
(`worker`, `judge`, `reflector`, `curator`) and removes it for the hub chat runner.
Mutating CLI commands (`skill create|patch|move|export|rollback|proposals apply|drop`,
`curator …`) refuse to run when `AGY_HUB_ROLE` is one of those values
(`error: skill writes are reserved for the hub session`). Read commands
(`list|show|validate|log`, `proposals list`) work everywhere.

---

## 9. Curator

Scope of automatic transitions: skills **created by the agent** (reflector or
consolidation) in the profile and project tiers. User-created skills and the repo tier
are never archived automatically; pinned skills are exempt from every transition.

**Telemetry** → §10. `lastActivityAt` = max(last view, last patch). As built, every
recorded event refreshes it (pin, unpin, archive, restore, absorb, enable, disable
included), so a restored skill starts with a fresh inactivity clock instead of being
re-archived by the next sweep; the difference from the formula above is deliberate.

**Sweep (deterministic, zero tokens)** — `runCuratorSweep(homeDir, config, { now })`:
1. Takes the `mkdir` lock `.curator.lock` (stale when the pid inside is gone); holds it
   for the whole run.
2. Folds telemetry → snapshot. A skill is **stale** when
   `now - lastActivityAt > staleAfterDays` — derived at read time (`curator status`,
   `curator usage`, `planSweep`), never stored. For each agent-created, unpinned, active
   skill whose inactivity exceeds `archiveAfterDays` → **archive**: tar.gz snapshot to
   `.backups/`, move the directory to `.archive/<id>/`, ledger `archive`, usage event
   `archive`. Never deletes.
3. `restore <name>` moves it back (ledger `restore`).
4. Writes `.curator.json` (`lastSweepAt`, `runs`).

**Consolidation (model-assisted)** when `curator.consolidate` and at least
`consolidateMinSkills` agent-created active skills exist in profile + project tiers:
one ephemeral read-only ACP session (`model: config.models.curator`,
`AGY_HUB_ROLE=curator`) receives the full texts (≤ 60 KiB) and returns
`{"merges":[{"name","description","body","absorbs":["profile/<name>", …]}]}`. Each merge
is applied through §8 as a `create` (or `patch` with `replace_section` on the whole body
when the umbrella already exists); absorbed skills must be agent-created and unpinned,
are archived with `absorbedInto` set (ledger `absorb`). Invalid merges are rejected
lesson-by-lesson. A model/API failure skips consolidation with a log line; the sweep
itself still completes.

**Scheduling in the daemon:** `CuratorScheduler` (`src/skills/curator.ts`) checks every
60 s; a run starts when `curator.enabled`, not paused, `intervalHours` elapsed since the
last sweep, the dispatcher has nothing in flight and no pending approval, and the hub
has been idle for `minIdleMinutes`. Stopped with the daemon.

**CLI:** `agy-hub curator status | usage | run [--no-consolidate] | pause | resume |
pin <name> | unpin <name> | archive <name> | restore <name> | prune` — `prune` deletes
`.backups` entries older than 30 days (the only deletion anywhere, and only of backups).
Undoing a change to a skill is `agy-hub skill rollback <name>` (§12).

---

## 10. Telemetry, ledger, backups

```ts
// src/skills/usage.ts
type UsageEventType = "view" | "create" | "patch" | "archive" | "restore" | "pin" | "unpin" | "absorb" | "enable" | "disable";
interface UsageEvent { ts: number; id: string; type: UsageEventType; by: "agent" | "user" | "curator"; detail?: string }
interface UsageSnapshot {                       // pure fold over the events, cached in .usage.json
  version: 1;
  skills: Record<string, {                       // key = skill id
    viewCount: number; patchCount: number; createdAt: number | null; lastActivityAt: number | null;
    state: "active" | "archived";  // "stale" is derived from lastActivityAt, never stored
    pinned: boolean;
    createdBy: "agent" | "user"; absorbedInto: string | null; disabled: boolean;
  }>;
}
```
`recordUsage(homeDir, event)` appends one JSON line (atomic append) and rewrites the
snapshot; `foldUsage(events)` is pure. `disabled` mirrors `skills.disabled`.

```ts
// src/skills/ledger.ts
interface LedgerEntry {
  id: string;                 // "l_<unix-ms>_<6 hex>"
  ts: number;                 // unix seconds
  actor: "agent" | "user" | "curator";
  action: "create" | "patch" | "move" | "export" | "reject" | "archive" | "restore" | "absorb" | "rollback";
  skillId: string; taskId?: string; proposalId?: string;
  backup?: string;            // relative path under .backups
  beforeHash?: string; afterHash?: string;   // sha256 of SKILL.md
  summary: string;            // one line, redacted
}
```

---

## 11. Config schema (additions to `appConfigSchema`)

```jsonc
{
  "models": {
    // existing: hub, worker, complexWorker, judge
    "reflector": "gemini-4-hydrogen-low",   // new
    "curator":   "gemini-4-hydrogen-low"    // new
  },
  "skills": {
    "enabled": true,
    "autoLearn": "auto",                    // "off" | "propose" | "auto"
    "reflectOn": ["done", "failed", "blocked"],
    "reflectorTimeoutSec": 180,
    "maxLessonsPerTask": 2,
    "maxIndexChars": 6000,
    "maxSkillBytes": 16384,
    "maxDirBytes": 1048576,
    "disabled": [],                         // skill ids ("profile/<name>") or bare names
    "forbiddenPatterns": [],
    "curator": {
      "enabled": true, "intervalHours": 24, "minIdleMinutes": 10,
      "staleAfterDays": 30, "archiveAfterDays": 90,
      "consolidate": true, "consolidateMinSkills": 4
    }
  },
  "projects": [{ "slug": "…", "paths": ["…"], "skillsRepo": "read" /* "off" | "read" | "write" */ }]
}
```
Every key has a default; existing configs load unchanged. `skills.forbiddenPatterns` uses
the existing `patternSchema` (must compile). `init` creates `skills/` (0700) via
`ensureUserDirs` and copies `examples/skills/*` into it when the directory is empty.

---

## 12. CLI surface

```
agy-hub skill list [--scope profile|project|repo] [--project <slug>] [--json]
agy-hub skill show <name> [--project <slug>]
agy-hub skill validate [--project <slug>] [--json]            # exit 1 when any problem
agy-hub skill create --name <n> --description "<Use when …>" (--file <path> | --stdin) [--scope profile|project --project <slug>]
agy-hub skill patch <name> (--file <path> | --stdin) [--mode append|replace-section --heading "<h>"] [--scope … --project <slug>]
agy-hub skill enable|disable <name> [--scope … --project <slug>]        # edits skills.disabled in config.json
agy-hub skill move <name> --to profile | --to project:<slug>
agy-hub skill export <name> --to-repo <slug>                 # writes <paths[0]>/.agents/skills/<name>/ (uncommitted); refuses to overwrite
agy-hub skill proposals list | apply <id> | drop <id>
agy-hub skill rollback <name> [--entry <ledger-id>] [--scope … --project <slug>]
agy-hub skill log [--lines N]
agy-hub curator status | usage | run [--no-consolidate] | pause | resume | pin <name> | unpin <name> | archive <name> | restore <name> | prune
```
Read commands print human text by default; `--json` where marked. Every mutating command
prints the ledger id it created. `--home` works as for every command. All of this is
documented in `README.md` (the README ↔ help consistency test extends to the new
commands) and respects the role refusal of §8.

---

## 13. Doctor

New checks (redacted like the others):
- `skills` — tier roots and permissions (0700/0600), loaded / shadowed / disabled counts,
  every `SkillProblem` as a warning with its fix hint; **failed** when the profile tier
  root exists with group/other bits set and cannot be tightened, or when `skills.enabled`
  and every skill is invalid.
- `curator` — enabled/paused, last sweep, next sweep, pending proposals count (warning
  when paused or when proposals are older than 7 days).

---

## 14. Permissions & roles (summary)

| Actor | Can read skills | Can write hub skills | Can write repo skills |
|---|---|---|---|
| Hub chat session | yes (`skill show`, files in hub home) | yes (CLI, validated) | no (outside workspace → approval) |
| Worker | yes (`skill show`) | **no** (CLI role refusal; direct write → rule 3 asks) | only when `project.skillsRepo === "write"`, inside its worktree |
| Judge / reflector / curator-model | — (instructed not to) | **no** (CLI role refusal) | no |
| User (terminal) | yes | yes | yes via `skill export` + git |

---

## 15. Task events and chat notices

| Event / message | When |
|---|---|
| task event `skill_learned { lessons: [{ op, skillId, summary }] }` | lessons applied after a task |
| task event `skill_reflection_skipped { reason }` | no lesson, autoLearn off, empty task, model unavailable, parse failure |
| task event `skill_proposed { proposalId, lessons }` | propose mode |
| chat system message + Telegram notice (one per task) | lessons applied or proposed |

---

## 16. Data model (TypeScript)

```ts
export type SkillScope = "profile" | "project" | "repo";
export interface SkillRecord {
  id: string; scope: SkillScope; projectSlug: string | null;
  name: string; description: string;
  dir: string; skillMd: string; body: string;
  files: string[];            // relative paths of supporting files
  bytes: number;              // SKILL.md + supporting files
  shadowedBy: string | null;  // id of the higher-tier skill with the same name
  disabled: boolean;
}
export type SkillProblemCode = "missing_frontmatter" | "missing_name" | "bad_name" | "name_mismatch"
  | "bad_description" | "empty_body" | "too_large" | "symlink_escape" | "ambiguous";
export interface SkillProblem { id: string; dir: string; code: SkillProblemCode; message: string; fix: string }
export interface SkillRoot { scope: SkillScope; projectSlug: string | null; dir: string; exists: boolean }
export interface SkillCatalog { skills: SkillRecord[]; problems: SkillProblem[]; roots: SkillRoot[] }
```

---

## 17. Failure modes

- Reflector model unavailable (geo-block, quota, auth) → skipped + logged, task outcome
  untouched; retried on the next task, never on the same one.
- Reflector returns invalid JSON or an invalid lesson → whole reflection skipped; a
  single invalid lesson among valid ones rejects only that lesson (ledger `reject`).
- Two tasks settle at the same time (`maxInProgress > 1`) → each reflection runs in its
  own session; writes are atomic renames; telemetry appends are line-atomic.
- Daemon stops during a reflection → the session dies with the runner; no partial write
  (atomic rename), at most a stale `.backups` entry.
- Curator CLI run while the daemon sweeps → lock refused with a clear message.
- `.usage.jsonl` corrupt line → skipped on fold, reported by `skill validate`.
- A skill becomes invalid after a manual edit → not loaded, problem shown by
  `skill validate` and `doctor`; `skill rollback` restores the last snapshot.
- Lesson contains a secret → redacted; matches `forbiddenPatterns` → rejected.

---

## 18. Testing strategy

Offline only (`bun test`), no live `agy`, filesystem under temp dirs:
- `test/skills-store.test.ts` — frontmatter parser, validation codes, precedence,
  ambiguity, symlinks, disabled, dot-entries, repo tier on/off.
- `test/skills-render.test.ts` — index rendering, ordering, truncation, empty catalog.
- `test/skills-usage.test.ts` — fold, append, snapshot, concurrent writers.
- `test/skills-apply.test.ts` — redaction, forbidden patterns, fallbacks, atomicity,
  permissions, ledger, backups, rollback, roles.
- `test/skills-learn.test.ts` — reflector prompts, two-turn protocol with a scripted fake
  runner, modes, events, notices, failure isolation.
- `test/skills-curator.test.ts` — sweep state machine with fake clocks, pin, archive /
  restore, consolidation with a fake runner, lock, scheduling decision.
- `test/skills-cli.test.ts`, `test/doctor.test.ts`, `test/permissions*.test.ts`,
  `test/cli.test.ts` (README/help binding, `/skills`), `test/examples.test.ts`
  (example skills validate, hygiene).

---

## 19. Decisions (maintainer, 2026-12-15) and future work

- Learning sources: task outcomes + judge notes **and** the chat command — both.
- Default mode **`auto`** (with ledger, backups, chat notice, rollback); `propose` and
  `off` remain available.
- All scopes: profile, project and repo tier (repo tier per Hermes: in-repo, trusted
  project), adapted with a hub-side project tier because hub tasks run in throwaway
  worktrees and bot-authored skill files must not appear in work-profile pull requests.
- Curator shipped complete in this iteration (telemetry, sweep, consolidation, pin,
  backup/rollback, CLI, daemon scheduling).

Future (as written 2026-12-15; status 2026-12-17): a memory store for facts — shipped in Tasks 20 and 28–30 (patch, consolidation, project facts; `2026-12-17-agy-hub-memory-facts-design.md`); a non-`agy` runner — rejected by the maintainer on 2026-12-17, `agy` is the only backend; `agy-hub skill import` from a Hermes skills directory — shipped in Task 25.
