# Security Policy

## Supported Versions

Only the latest published release receives security fixes.

## Threat Model & Built-in Safeguards

`herald` runs locally under your OS user account and enforces these defaults:

- **No `--dangerously-skip-permissions`:** every ACP session runs with explicit guardrails (`auto`, `workspace`, `supervised-shell`, or `strict`).
- **Loopback-only control plane:** the HTTP/WebSocket API binds strictly to `127.0.0.1` and requires constant-time bearer auth against `~/.herald/daemon.token` (`0600`).
- **Secret isolation:** `.env` and `daemon.token` are enforced `0600`; hub secrets are stripped from worker/judge/cron child environments via `buildSafeAcpEnv()` and redacted from logs, transcripts, and audit views.
- **Worktree & symlink boundaries:** `worktreeSetup.symlinkFiles` rejects absolute paths and `..` traversal; `/api/media` resolves realpaths and rejects symlink escapes.
- **Safe native calls:** macOS desktop notifications invoke `osascript` using `on run argv` (never interpolating untrusted text into AppleScript).

## Reporting a Vulnerability

Please **do not** open a public GitHub issue for security vulnerabilities.

Instead, report vulnerabilities privately through GitHub's **Security Advisories** ("Report a vulnerability") tab on `domovikfuture/antigravity-herald`. Include:

1. Affected version and OS/architecture.
2. Steps to reproduce or a minimal proof of concept.
3. Expected vs. actual security impact.

We will acknowledge reports within 72 hours and coordinate a fix before public disclosure.
