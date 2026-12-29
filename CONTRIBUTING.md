# Contributing to herald

Thanks for helping improve **herald**!

## Development Setup

```bash
git clone https://github.com/domovikfuture/antigravity-herald.git
cd antigravity-herald
bun install
bun test            # offline test suite with mock ACP server
bun x tsc --noEmit  # typecheck
```

Requirements:
- [Bun](https://bun.sh) `>= 1.4`
- Node `>= 24` (only needed when running against a live `agy` CLI)

## Before Opening a Pull Request

1. Keep changes focused and small. Add or update unit tests under `test/`.
2. Run both strict checks and make sure they pass cleanly:
   ```bash
   bun test
   bun x tsc --noEmit
   bun x tsc --noEmit --noUnusedLocals --noUnusedParameters
   ```
3. Never commit secrets, `.env` files, SQLite databases, logs, or personal machine paths.
4. Use conventional commit messages (`feat:`, `fix:`, `docs:`, `test:`, `chore:`).
5. Never weaken permission guardrails or introduce `--dangerously-skip-permissions`.

## Reporting Bugs & Suggesting Features

Use the issue templates under `.github/ISSUE_TEMPLATE/`. Output from `herald doctor --json` (redacted automatically) is especially helpful for bug reports.
