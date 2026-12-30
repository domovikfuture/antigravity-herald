---
name: ACP backend compatibility report
about: Report how an experimental ACP backend or adapter works with herald
title: "acp: "
labels: enhancement
---

## Backend
- Name (e.g. OpenCode, Gemini CLI, Claude Code ACP, Codex ACP, other):
- Exact `acp.command` in `~/.herald/config.json`:
- Backend version:

## Result
- [ ] `herald doctor` ACP handshake succeeded
- [ ] Chat turn (`herald chat`) succeeded
- [ ] Kanban task (`single-pass` or `gated`) succeeded
- [ ] Permission prompts (`Approve once` / `Deny`) worked
- [ ] Failed — details below

## Quirks or errors
Describe any protocol differences, missing `configOptions`/`models`, unexpected permission shapes, or errors.

## Environment
- herald version (`herald --version`):
- OS & architecture (e.g. macOS arm64, Ubuntu 24.04 x64):
- Node version (`node -v`):

## `herald doctor --json` output
Paste the `agy-acp` / `ACP handshake` check output (secrets are automatically omitted/redacted):

```json

```
