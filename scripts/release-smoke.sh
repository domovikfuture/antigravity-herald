#!/usr/bin/env bash
# Release check (release spec §3.1): reproduce "a stranger clones this and
# runs it" without touching the working tree. A fresh `git archive` export of
# <ref> — no .git, no node_modules, no untracked files — is installed and put
# through the gates, then through `init` + `doctor` in a throwaway home:
#
#   1. git archive <ref>                          -> <tmp>/src
#   2. bun install --frozen-lockfile
#   3. bun test
#   4. bun x tsc --noEmit
#   5. bun x tsc --noEmit --noUnusedLocals --noUnusedParameters
#   6. agy-hub init --home <tmp>/hub-home --template personal-direct --non-interactive
#   7. agy-hub doctor --home <tmp>/hub-home         (passes on "0 failed")
#   8. agy-hub --version == package.json "version"
#
# One `ok` / `FAIL` line per step; the first failure stops the run (exit 1).
# Everything happens under one temp directory (mktemp -d), removed at exit
# unless --keep. Nothing is written inside the checkout; the script never
# pushes and never tags. Step 7 needs `agy` installed and signed in (the
# doctor's live ACP probe) — CI runs the gates only.
#
#   bun run release:check [--ref <ref>] [--keep]
#
# Exit codes: 0 every step passed, 1 a step failed, 2 usage error.
# Compatible with bash 3.2 (the macOS system shell).
set -euo pipefail

usage() {
  cat <<'USAGE'
usage: scripts/release-smoke.sh [--ref <ref>] [--keep] [--help]

Release check (bun run release:check): a fresh git archive export of <ref> is
installed and put through the gates, then through init + doctor in a
throwaway home — "a stranger clones this and runs it", without touching the
working tree.

Steps:
  1. git archive <ref>                      the tracked files of <ref> -> <tmp>/src
  2. bun install --frozen-lockfile
  3. bun test
  4. bun x tsc --noEmit
  5. bun x tsc --noEmit --noUnusedLocals --noUnusedParameters
  6. agy-hub init --home <tmp>/hub-home --template personal-direct --non-interactive
  7. agy-hub doctor --home <tmp>/hub-home   passes on "0 failed" (needs agy installed and signed in)
  8. agy-hub --version                      must equal the "version" of package.json

Options:
  --ref <ref>   commit, tag or branch to export (default: HEAD)
  --keep        keep the temp directory for inspection (its path is printed)
  --help, -h    show this help

One `ok` / `FAIL` line per step; the first failure stops the run.
Nothing is written inside the checkout; the script never pushes or tags.
Exit codes: 0 every step passed, 1 a step failed, 2 usage error.
USAGE
}

# --------------------------------------------------------------------------- #
# Arguments
# --------------------------------------------------------------------------- #

REF="HEAD"
KEEP=0

while [[ $# -gt 0 ]]; do
  case "$1" in
    --ref)
      if [[ $# -lt 2 || -z "$2" ]]; then
        echo "error: --ref needs a value" >&2
        exit 2
      fi
      REF="$2"
      shift 2
      ;;
    --keep)
      KEEP=1
      shift
      ;;
    --help|-h)
      usage
      exit 0
      ;;
    *)
      echo "error: unknown argument $1" >&2
      usage >&2
      exit 2
      ;;
  esac
done

# --------------------------------------------------------------------------- #
# Temp directories: the export (src/), the throwaway agy-hub home (hub-home/)
# and one log per step (logs/) all live under one mktemp directory.
# --------------------------------------------------------------------------- #

ROOT="$(cd "$(dirname -- "$0")/.." && pwd -P)"
WORK="$(mktemp -d "${TMPDIR:-/tmp}/agy-hub-release-check.XXXXXX")"
SRC="$WORK/src"
HUB_HOME="$WORK/hub-home"
LOGS="$WORK/logs"
mkdir -p "$SRC" "$LOGS"

cleanup() {
  local status="$?"
  if [[ -d "$WORK" ]]; then
    if [[ "$KEEP" == "1" ]]; then
      echo "kept: $WORK"
    else
      rm -rf -- "$WORK" || echo "warning: could not remove $WORK" >&2
    fi
  fi
  exit "$status"
}
trap cleanup EXIT
trap 'exit 130' INT
trap 'exit 143' TERM

# --------------------------------------------------------------------------- #
# Step machinery: begin "<title>" opens a step, then `if <command>; then
# passed; else failed; fi`. The command's output goes to the step log.
# --------------------------------------------------------------------------- #

STEP=0
STEP_TITLE=""
STEP_LOG=""
STEP_STARTED=0

begin() {
  STEP=$((STEP + 1))
  STEP_TITLE="$1"
  STEP_LOG="$LOGS/$STEP.log"
  STEP_STARTED="$SECONDS"
}

# Runs the command inside the export.
in_export() {
  ( cd "$SRC" && "$@" )
}

# Prints `ok   <n>. <title>` with an optional ` — <detail>` and the elapsed seconds.
passed() {
  echo "ok   $STEP. $STEP_TITLE${1:+ — $1} ($((SECONDS - STEP_STARTED))s)"
}

# Prints the FAIL line and why: bun's failing-test blocks when the log has
# any, else the log's tail. Exits 1 (cleanup still runs).
failed() {
  echo "FAIL $STEP. $STEP_TITLE"
  if [[ $# -ge 1 ]]; then
    echo "     $1"
  fi
  if grep -q '^(fail)' "$STEP_LOG"; then
    grep -B 15 '^(fail)' "$STEP_LOG" | head -n 80
  else
    tail -n 60 "$STEP_LOG"
  fi | sed 's/^/     /'
  if [[ "$KEEP" == "1" ]]; then
    echo "     full log: $STEP_LOG"
  else
    echo "     rerun with --keep to keep the step logs"
  fi
  exit 1
}

# bun test's final counters on one line, e.g. `1259 pass, 0 fail`.
bun_summary() {
  grep -E '^[[:space:]]*[0-9]+ (pass|fail|skip|todo)[[:space:]]*$' "$STEP_LOG" \
    | sed -E 's/^[[:space:]]+//; s/[[:space:]]+$//' \
    | paste -s -d, - \
    | sed 's/,/, /g' || true
}

# --------------------------------------------------------------------------- #
# Steps (release spec §3.1)
# --------------------------------------------------------------------------- #

# 1. The export: exactly the tracked files of <ref>, nothing else.
begin "git archive $REF"
if git -C "$ROOT" archive --format=tar "$REF" 2>"$STEP_LOG" | tar -x -C "$SRC" >>"$STEP_LOG" 2>&1; then
  passed "$REF is $(git -C "$ROOT" rev-parse --short "$REF")"
else
  failed
fi

# 2–5. The gates, inside the export.
begin "bun install --frozen-lockfile"
if in_export bun install --frozen-lockfile >"$STEP_LOG" 2>&1; then
  passed
else
  failed
fi

begin "bun test"
if in_export bun test >"$STEP_LOG" 2>&1; then
  passed "$(bun_summary)"
else
  failed
fi

begin "bun x tsc --noEmit"
if in_export bun x tsc --noEmit >"$STEP_LOG" 2>&1; then
  passed
else
  failed
fi

begin "bun x tsc --noEmit --noUnusedLocals --noUnusedParameters"
if in_export bun x tsc --noEmit --noUnusedLocals --noUnusedParameters >"$STEP_LOG" 2>&1; then
  passed
else
  failed
fi

# 6–7. A throwaway home: the documented smoke (init from the template, then
# the doctor). The doctor report is printed; the step passes on `0 failed`.
begin "init --home <throwaway home> --template personal-direct --non-interactive"
if in_export bun run src/cli.ts init --home "$HUB_HOME" --template personal-direct --non-interactive >"$STEP_LOG" 2>&1; then
  passed
else
  failed
fi

begin "doctor --home <throwaway home>"
if in_export bun run src/cli.ts doctor --home "$HUB_HOME" >"$STEP_LOG" 2>&1 \
  && grep -Eq 'check\(s\): [0-9]+ ok, [0-9]+ warning\(s\), 0 failed, [0-9]+ skipped' "$STEP_LOG"; then
  passed "0 failed; the doctor lines follow"
  sed 's/^/     /' "$STEP_LOG"
else
  failed
fi

# 8. The version the CLI prints is the version package.json names.
begin "--version == package.json version"
if in_export bun run src/cli.ts --version >"$STEP_LOG" 2>&1; then
  PRINTED="$(tr -d '\n' < "$STEP_LOG")"
  EXPECTED="$(sed -nE 's/^ *"version": *"([^"]+)".*$/\1/p' "$SRC/package.json")"
  VERSION_RE='"version":"([^"]+)"'
  if [[ -n "$EXPECTED" && "$PRINTED" =~ $VERSION_RE && "${BASH_REMATCH[1]}" == "$EXPECTED" ]]; then
    passed "$PRINTED"
  else
    failed "the CLI prints ${PRINTED:-nothing}; package.json names ${EXPECTED:-no version}"
  fi
else
  failed
fi

echo "release check passed: $REF, $STEP steps, ${SECONDS}s"
