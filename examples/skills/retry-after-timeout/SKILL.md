---
name: retry-after-timeout
description: Use when a Kanban worker card comes back timed_out or is reclaimed mid-task.
---

## Rules

- Inspect the worktree before relaunching anything: run `git log` and `git status` first.
  The previous attempt's commit is usually already there and only needs verification.
- Run `pgrep` for detached coders and judges left over from the dead attempt, and read
  their logs (look for `*_EXIT=` lines) to learn where they stopped before you decide
  what still has to run.
- Reuse a still-valid judge verdict when `HEAD` is unchanged since the timed-out attempt;
  do not spend a second review on an identical tree.
- Restart only what is actually missing: verify first, redo last.
