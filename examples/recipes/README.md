# Herald Recipes

Practical, copy-pasteable setups for `herald`. All examples use generic placeholders — replace `/Users/your-user/...` and repo names with your own.

---

## 1. GitHub Issues → Kanban PR Bot

Turn any GitHub issue labeled `herald` into an isolated worktree task (`worker` → read-only `judge` → PR) using a **diff-gated cron job** — zero agent tokens are spent while the issue list is unchanged.

Add to `~/.herald/config.json`:

```json
{
  "cronJobs": [
    {
      "id": "gh-issues-watcher",
      "project": "my-project",
      "intervalSec": 300,
      "monitorCommand": "gh issue list --repo owner/repo --label herald --state open --json number,title,url",
      "prompt": "The open issues labeled 'herald' changed. For any NEW issue number not yet queued, run `herald task create --project my-project --title \"#<n>: <title>\" --body \"Resolve <url>. Run tests/lint/typecheck before finishing.\"` and post a one-line summary."
    }
  ]
}
```

Pair with `"execution": { "mode": "gated" }` and your `prCommand` (or a custom `finalizerCommand`) so the judge reviews the diff before anything is pushed.

---

## 2. Zero-Cost Uptime & Error Monitor

Monitor an endpoint or filtered log output on a schedule. `CronScheduler` hashes stdout and **only wakes an agent session when the output changes**.

```json
{
  "cronJobs": [
    {
      "id": "health-watch",
      "intervalSec": 300,
      "monitorCommand": "curl -fsS --max-time 10 https://example.com/health || echo HEALTH_CHECK_FAILED",
      "prompt": "The health check output changed. Compare with the expected healthy state, summarize in two sentences, and flag if it looks like an outage."
    }
  ]
}
```

---

## 3. Automated PR Conflict Rebaser

Queue a focused rebase task whenever a PR branch falls behind `origin/main`:

```bash
herald task create \
  --project my-project \
  --complex \
  --title "Rebase PR #42 onto origin/main and resolve conflicts" \
  --body "Fetch origin/main, rebase branch feat/my-pr onto origin/main, resolve all conflicts semantically (do not drop main changes), verify with git range-diff, and run lint/typecheck/tests."
```

In `gated` mode, the worker runs inside an isolated `.worktrees/<task-id>` checkout and the judge checks the full diff before pushing.

---

## 4. Weekly Dependency & Security Audit

Check production advisories once a week — wake the agent only when the advisory list changes:

```json
{
  "cronJobs": [
    {
      "id": "weekly-audit",
      "project": "my-project",
      "intervalSec": 604800,
      "monitorCommand": "npm audit --omit=dev --json 2>/dev/null || true",
      "prompt": "The npm audit output changed. Summarize new high/critical advisories, check whether any affect code we actually call, and propose a minimal upgrade plan."
    }
  ]
}
```

---

## 5. Parallel Feature Wave from Phone

Break a multi-part goal into a dependency wave from TUI, Web UI, or Telegram:

```text
/intake Split the OAuth login change into: (1) backend PKCE verifier + tests, (2) frontend callback handler + E2E, (3) README docs update.
```

Or queue it explicitly with `--depends-on`:

```bash
herald task create --project my-project --title "Add PKCE verifier" --body "Implement and unit-test verifyPkce()."
# Note the returned task id, e.g. t_abc123
herald task create --project my-project --depends-on t_abc123 --title "Wire OAuth callback" --body "Use verifyPkce() in callback handler."
```

Set `runtime.maxInProgress` to `2` (or run `/parallel 2`) to execute independent branches concurrently, approve risky commands straight from Telegram, and receive the final commit summary and PR link when each task finishes.
