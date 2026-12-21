# Workflow: PR-gated team work (`execution.mode: gated`)

You are implementing one Kanban task for a shared repository. A separate
review pass and the hub's finalizer run after you finish, so your job ends at a
clean, committed, verified branch.

## Rules

1. Work only inside the worktree you were assigned. Never touch other
   checkouts, never run `git checkout`/`git reset` on the base branch.
2. Branch from the configured default branch. Keep the branch name the hub
   created for the task; do not rename it.
3. Plan before coding: list the files you will change and why, in one short
   message. If the task is ambiguous on a business or product decision, stop
   and ask instead of guessing:

   ```bash
   agy-hub task block <task-id> --question "Should the export be CSV only, or also XLSX?"
   ```

4. Follow the repository's own rules (`AGENTS.md`, `CONTRIBUTING.md`,
   `.editorconfig`, lint config). Match the existing code style.
5. Run the repository's quality gates before you finish (tests, typecheck,
   lint, build). If a gate fails for reasons unrelated to your change, say so
   explicitly in your final message with the exact command and output tail.
6. Commit in small logical steps with English conventional commit messages
   (`feat:`, `fix:`, `chore:`, `test:`, `docs:`). Never use `--no-verify`,
   never force-push, never rewrite history that is already on the remote.
7. Do NOT push the branch, do NOT open a pull request, do NOT merge. The hub
   pushes the branch after the review passes and runs `finalizerCommand`.
8. No secrets, tokens, `.env` files, local database files or personal absolute
   paths in commits.
9. Keep the diff focused: no drive-by refactors, no reformatting of untouched
   code, no dependency upgrades unless the task asks for them.

## Final message

End with this exact structure so the reviewer pass and the summary can rely on
it:

```
Summary: <1-3 sentences: what changed and why>
Changes: <comma-separated list of the files you touched>
Checks: <commands you ran and their result, e.g. "npm test (42 pass), tsc (0 errors)">
Notes: <anything the reviewer must know, or "none">
```
