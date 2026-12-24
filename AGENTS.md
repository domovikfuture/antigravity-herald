# Repository Guidelines (`herald`)

## Overview
- `herald` (npm package `antigravity-herald`, formerly `agy-hub`) is a public MIT open-source TypeScript + Bun orchestrator daemon and CLI backed by `agy acp --stdio` (`@agentclientprotocol/sdk`).
- **Public repo hygiene:** Never commit secrets, `.env*` files, tokens, SQLite databases, logs, private company/employer identifiers, internal URLs, or personal machine paths.

## Spec & Plan
- Design spec: `docs/superpowers/specs/2026-12-14-agy-hub-design.md`
- MVP implementation plan: `docs/superpowers/plans/2026-12-14-agy-hub-mvp.md`

## Commands
- Install deps: `bun install`
- Tests (offline with mock ACP stdio server): `bun test`
- Typecheck: `bun x tsc --noEmit`

## Coding & Verification Workflow
1. Work inside your isolated `git worktree` (if `node_modules` is absent in a new worktree, run `bun install` or symlink the main checkout's `node_modules`).
2. Follow TDD per the implementation plan (`bun test` + `bun x tsc --noEmit`).
3. Use `pi-agy-orchestrator`: routine implementation via `Pi` (`zai/glm-5.3-flash`) or heavy implementation, followed by Stage 1 checks and 1 read-only cross-family judge review (`agy --mode plan --model gemini-4-hydrogen-medium` for GLM-coded work, or `pi --no-tools --model zai/glm-5.4` for Gemini-coded work).
4. **Sequential Task Delivery (the private repository is never pushed):** Once `bun test`, `bun x tsc --noEmit`, and the final judge return `PASS`, merge the verified feature branch cleanly into local `main` (`git merge --no-ff <branch>`), re-run `bun test && bun x tsc --noEmit` on `main`, and remove the temporary worktree so the next dependent task branches from updated `main`. Releases go through `scripts/publish-snapshot.sh` only: it publishes a clean snapshot to the public remote, the public history is append-only (one commit + one tag per release, never rewritten, never force-pushed), and the private history stays private.
5. Commit messages in English (`feat:`, `fix:`, `chore:`, `test:`). Never use `--no-verify` or `git push --force`.
