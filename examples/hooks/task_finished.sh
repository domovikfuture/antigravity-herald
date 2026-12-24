#!/bin/sh
# herald lifecycle hook: runs after every Kanban task settles (done, failed,
# blocked, stopped, quota retry). Copy it to ~/.herald/hooks/task_finished.sh
# and make it executable: chmod 755 ~/.herald/hooks/task_finished.sh
#
# Contract (README "Event hooks"): the redacted JSON payload arrives on stdin,
# the working directory is the hub home, and HERALD_EVENT / HERALD_HOME /
# HERALD_HOOK name the event, the home directory and this file. The last 2 KB
# of stdout and stderr go to daemon.log; a non-zero exit is only a log warning.
#
# Payload shape:
#   {"task":{"id":"t_123","title":"Fix the build","projectSlug":"demo","status":"done",
#            "resultSummary":"...","errorText":null,"failCount":0,
#            "startedAt":1797000000,"completedAt":1797000300},
#    "outcome":{"kind":"done","reason":null}}

set -u

payload="$(cat)"

# 1. Keep a local journal of every settled task (one JSON line per event).
#    $HERALD_HOME/logs/ is created by `herald init`.
printf '%s\n' "$payload" >>"$HERALD_HOME/logs/task-finished.jsonl"

# 2. A macOS notification with the outcome and the title. Plain sed is enough
#    here because the payload has exactly one "title" and one "status"; strip
#    the quotes AppleScript would choke on.
if command -v osascript >/dev/null 2>&1; then
  title="$(printf '%s' "$payload" | sed -n 's/.*"title":"\([^"]*\)".*/\1/p' | tr -d '"\\')"
  outcome="$(printf '%s' "$payload" | sed -n 's/.*"kind":"\([^"]*\)".*/\1/p')"
  osascript -e "display notification \"${outcome:-finished}: ${title:-task}\" with title \"herald\"" >/dev/null 2>&1 || true
fi

# Always exit 0: nothing in this hook is worth a daemon warning.
exit 0
