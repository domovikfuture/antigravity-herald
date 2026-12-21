#!/usr/bin/env bash
# Publish a clean snapshot (release spec §3.2) — the only code that pushes.
#
# The public repository is a list of release snapshots: every run adds one
# commit `agy-hub <version> — <CHANGELOG headline>` and one annotated tag
# `v<version>` on top of its main. The private history is never pushed, the
# public history is never rewritten (no force push, ever).
#
#   1. version = package.json "version" at <ref>; the top released `## [x.y.z]`
#      heading of CHANGELOG.md must name the same version (else: refused)
#   2. snapshot = git archive <ref> -> <tmp>/snap; bun install --frozen-lockfile;
#      bun test ./test/examples.test.ts there — the hygiene scan runs on the
#      exact bytes that will be published; a red test stops everything
#   3. <tmp>/repo: --init -> git init + git remote add public <remote> (first
#      publication); else git clone <remote> (it must already have main) and
#      its tree is replaced by the snapshot
#   4. one commit + one annotated tag, made with the user's git identity
#   5. --push: git push public main, then git push public v<version> — never
#      forced; a rejected push is reported (exit 1). Without --push: a dry run
#      that prints a summary and keeps <tmp> (its path is printed)
#
# Nothing is written inside the private checkout: it is only read (rev-parse,
# show, archive). The script contains no account, URL or personal path.
#
# Exit codes: 0 pushed (or dry run ok), 1 refused, 2 usage error.
# Compatible with bash 3.2 (the macOS system shell).
set -euo pipefail

usage() {
  cat <<'USAGE'
usage: scripts/publish-snapshot.sh --remote <url> [--ref <ref>] [--init] [--push] [--help]

Publish a clean snapshot of <ref> to the public repository — the only code
that pushes (release spec §3.2). The public history is a list of release
snapshots: one commit `agy-hub <version> — <CHANGELOG headline>` and one
annotated tag `v<version>` per release, append-only, never force-pushed.

Procedure:
  1. version = package.json "version" at <ref>; the top released `## [x.y.z]`
     heading of CHANGELOG.md must name the same version (else refused)
  2. snapshot = git archive <ref> -> <tmp>/snap; bun install --frozen-lockfile;
     bun test ./test/examples.test.ts there — the hygiene scan of the exact
     bytes to be published (a red test stops everything)
  3. <tmp>/repo: --init -> git init + git remote add public <remote> (first
     publication); otherwise git clone <remote> — the remote must already
     have main — and its tree is replaced by the snapshot
  4. one commit + one annotated tag v<version>, made with your git identity
     (user.name / user.email; refused when they are unset)
  5. --push: git push public main, then git push public v<version> — never
     forced; a rejected push is reported (exit 1). Without --push: a dry run
     that prints a summary and keeps <tmp> (its path is printed)

Options:
  --remote <url>   the public repository; or the AGY_HUB_PUBLIC_REMOTE variable.
                   It is never stored in the repository.
  --ref <ref>      commit, tag or branch to publish (default: main)
  --init           first publication: the public repository is still empty
  --push           push; without it nothing leaves the machine
  --help, -h       show this help

Nothing is written inside the private checkout; the private history is never pushed.
Exit codes: 0 pushed (or dry run ok), 1 refused, 2 usage error.
USAGE
}

refuse() {
  echo "error: $*" >&2
  exit 1
}

usage_error() {
  echo "error: $*" >&2
  usage >&2
  exit 2
}

# --------------------------------------------------------------------------- #
# Arguments
# --------------------------------------------------------------------------- #

REMOTE="${AGY_HUB_PUBLIC_REMOTE:-}"
REF="main"
INIT=0
PUSH=0

while [[ $# -gt 0 ]]; do
  case "$1" in
    --remote)
      if [[ $# -lt 2 || -z "$2" ]]; then
        echo "error: --remote needs a value" >&2
        exit 2
      fi
      REMOTE="$2"
      shift 2
      ;;
    --ref)
      if [[ $# -lt 2 || -z "$2" ]]; then
        echo "error: --ref needs a value" >&2
        exit 2
      fi
      REF="$2"
      shift 2
      ;;
    --init)
      INIT=1
      shift
      ;;
    --push)
      PUSH=1
      shift
      ;;
    --help|-h)
      usage
      exit 0
      ;;
    *)
      usage_error "unknown argument $1"
      ;;
  esac
done

[[ -n "$REMOTE" ]] || usage_error "--remote <url> is required (or set AGY_HUB_PUBLIC_REMOTE)"

ROOT="$(cd "$(dirname -- "$0")/.." && pwd -P)"

# --------------------------------------------------------------------------- #
# 1. The commit, its version and its CHANGELOG entry. This is all that is read
#    from the private checkout; nothing below writes there.
# --------------------------------------------------------------------------- #

if ! COMMIT="$(git -C "$ROOT" rev-parse --verify --quiet "$REF^{commit}" 2>/dev/null)"; then
  refuse "unknown ref: $REF"
fi
SHORT="$(git -C "$ROOT" rev-parse --short "$COMMIT")"

if ! PACKAGE="$(git -C "$ROOT" show "$COMMIT:package.json" 2>/dev/null)"; then
  refuse "package.json is missing at $REF"
fi
if ! CHANGELOG="$(git -C "$ROOT" show "$COMMIT:CHANGELOG.md" 2>/dev/null)"; then
  refuse "CHANGELOG.md is missing at $REF"
fi

VERSION="$(printf '%s\n' "$PACKAGE" | sed -nE 's/^ *"version": *"([^"]+)".*$/\1/p' | sed -n '1p')"
[[ -n "$VERSION" ]] || refuse "package.json at $REF names no version"

# The top released entry: the first `## [...]` heading that is not Unreleased.
HEADING="$(printf '%s\n' "$CHANGELOG" | awk '/^## \[Unreleased\]/ {next} /^## \[/ {print; exit}')"
HEADING_RE='^## \[([^]]+)\](.*)$'
if [[ ! "$HEADING" =~ $HEADING_RE ]]; then
  refuse "CHANGELOG.md at $REF has no released \`## [x.y.z]\` entry — add one for $VERSION first"
fi
TOP_VERSION="${BASH_REMATCH[1]}"
if [[ "$TOP_VERSION" != "$VERSION" ]]; then
  refuse "CHANGELOG.md names $TOP_VERSION but package.json is $VERSION — add a CHANGELOG entry for $VERSION first"
fi

# The headline is the heading without its `[version]` part (`## [0.1.0] —
# 2026-12-17` -> `2026-12-17`); the commit and the tag carry the same subject.
HEADLINE="$(printf '%s' "${BASH_REMATCH[2]}" | sed -E 's/^[[:space:]]*(-|—|–)[[:space:]]*//; s/[[:space:]]+$//')"
SUBJECT="agy-hub $VERSION"
if [[ -n "$HEADLINE" ]]; then
  SUBJECT="$SUBJECT — $HEADLINE"
fi
TAG="v$VERSION"

# --------------------------------------------------------------------------- #
# Temp directories: the snapshot (snap/), the release repository (repo/) and
# one log per step (logs/) all live under one mktemp directory — never inside
# the checkout. A dry run keeps it (path printed); every other exit removes it.
# --------------------------------------------------------------------------- #

TMP_ROOT="${TMPDIR:-/tmp}"
TMP_ROOT="${TMP_ROOT%/}"
WORK="$(mktemp -d "$TMP_ROOT/agy-hub-publish.XXXXXX")"
SNAP="$WORK/snap"
REPO="$WORK/repo"
LOGS="$WORK/logs"
mkdir -p "$SNAP" "$REPO" "$LOGS"

KEEP=0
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
# An unexpected failure of any kind is a refusal (exit 1), never git's 128.
trap 'echo "error: unexpected failure (exit $?) — nothing was pushed" >&2; exit 1' ERR

# The release is committed under the user's git identity, in the release
# repository (a fresh clone or init, so only the global/system config counts).
GIT_NAME="$(git -C "$WORK" config user.name || true)"
GIT_EMAIL="$(git -C "$WORK" config user.email || true)"
if [[ -z "$GIT_NAME" || -z "$GIT_EMAIL" ]]; then
  refuse "user.name and user.email are not set — a release is committed under your git identity"
fi

# --------------------------------------------------------------------------- #
# Step machinery: run_step "<dir>" "<title>" <command...> runs the command in
# <dir> with its output in logs/<n>.log; `ok [<detail>]` prints the step's ok
# line, `fail` prints the FAIL line with the relevant log lines and exits 1.
# --------------------------------------------------------------------------- #

STEP=0
STEP_TITLE=""
STEP_LOG=""

run_step() {
  local dir="$1" title="$2"
  shift 2
  STEP=$((STEP + 1))
  STEP_TITLE="$title"
  STEP_LOG="$LOGS/$STEP.log"
  ( cd "$dir" && "$@" ) >"$STEP_LOG" 2>&1
}

ok() {
  echo "ok   $STEP. $STEP_TITLE${1:+ — $1}"
}

fail() {
  echo "FAIL $STEP. $STEP_TITLE"
  # bun's failing-test blocks when the log has any, else the log's tail.
  if grep -q '^(fail)' "$STEP_LOG"; then
    grep -B 15 '^(fail)' "$STEP_LOG" | sed -n '1,80p'
  else
    tail -n 60 "$STEP_LOG"
  fi | sed 's/^/     /'
  exit 1
}

# bun test's final counters on one line, e.g. `16 pass, 0 fail`.
bun_summary() {
  grep -E '^[[:space:]]*[0-9]+ (pass|fail|skip|todo)[[:space:]]*$' "$STEP_LOG" \
    | sed -E 's/^[[:space:]]+//; s/[[:space:]]+$//' \
    | paste -s -d, - \
    | sed 's/,/, /g' || true
}

# --------------------------------------------------------------------------- #
# 2. The snapshot: exactly the tracked files of the commit — no .git, no
#    node_modules, no untracked files — installed and scanned there. The
#    hygiene test must pass on the bytes that will be published.
# --------------------------------------------------------------------------- #

# A plain pipeline (not a process substitution) so that pipefail sees a
# failing archive as well as a failing extraction.
STEP=$((STEP + 1))
STEP_TITLE="git archive $REF"
STEP_LOG="$LOGS/$STEP.log"
if git -C "$ROOT" archive --format=tar "$COMMIT" 2>>"$STEP_LOG" | tar -x -C "$SNAP" >>"$STEP_LOG" 2>&1; then
  ok "$SHORT"
else
  fail
fi
run_step "$SNAP" "bun install --frozen-lockfile" bun install --frozen-lockfile && ok || fail
run_step "$SNAP" "bun test ./test/examples.test.ts" bun test ./test/examples.test.ts && ok "$(bun_summary)" || fail

# --------------------------------------------------------------------------- #
# 3. The release repository. First publication (--init): an empty repository
#    on main whose remote is `public`. Otherwise a clone of the remote, on its
#    main — the history the new commit is appended to.
# --------------------------------------------------------------------------- #

if [[ "$INIT" == "1" ]]; then
  run_step "$REPO" "git init (first publication)" git init --quiet && ok || fail
  # The release branch is main whatever the local default is (`git init -b`
  # needs git >= 2.28; symbolic-ref works everywhere).
  git -C "$REPO" symbolic-ref HEAD refs/heads/main
  run_step "$REPO" "git remote add public <remote>" git remote add public "$REMOTE" && ok || fail
else
  run_step "$REPO" "git clone <remote>" git clone --quiet --origin public "$REMOTE" . && ok || fail
  if ! git -C "$REPO" rev-parse -q --verify refs/remotes/public/main >/dev/null; then
    refuse "the remote has no main branch — a public repository without history is published with --init"
  fi
  # The release history lives on main, whatever branch the remote's HEAD names.
  run_step "$REPO" "git checkout main" git checkout -q -B main public/main && ok "$(git -C "$REPO" rev-parse --short HEAD)" || fail
fi

# --------------------------------------------------------------------------- #
# 4. One commit, one annotated tag.
# --------------------------------------------------------------------------- #

if git -C "$REPO" rev-parse -q --verify "refs/tags/$TAG" >/dev/null; then
  refuse "$TAG is already published — bump the version in package.json and add a CHANGELOG entry for the new one first"
fi

# The working tree is replaced by the snapshot: empty the index, drop every
# file but .git, extract the same commit again (the snapshot's tree, without
# what bun install added) and stage everything. The .gitignore comes with it.
git -C "$REPO" rm -r -q --cached --ignore-unmatch -- .
[[ "$REPO" == "$WORK/repo" && -d "$REPO/.git" ]] || refuse "internal error: $REPO is not the release repository"
( cd "$REPO" && find . -mindepth 1 -depth ! -path ./.git ! -path './.git/*' -delete )
git -C "$ROOT" archive --format=tar "$COMMIT" | tar -x -C "$REPO"
git -C "$REPO" add -A

# `git add -A` honours the snapshot's own .gitignore, so a file the private
# tree tracks despite its rules would vanish from the release. The staged tree
# must be exactly the commit's tree.
if ! diff <(git -C "$REPO" ls-files | sort) <(git -C "$ROOT" ls-tree -r --name-only "$COMMIT" | sort) >/dev/null; then
  refuse "the staged tree is not the tree of $SHORT — a tracked file is hidden by the snapshot's .gitignore"
fi

# The public main already carries this tree: a commit whose push was cut off
# before its tag. It is tagged where it is, not committed again.
UNCHANGED=0
if git -C "$REPO" diff --cached --quiet; then
  UNCHANGED=1
else
  run_step "$REPO" "commit" git commit --quiet -m "$SUBJECT" && ok "$(git -C "$REPO" rev-parse --short HEAD)" || fail
fi
COMMIT_ID="$(git -C "$REPO" rev-parse HEAD)"

run_step "$REPO" "tag $TAG" git tag -a "$TAG" -m "$SUBJECT" && ok || fail
TAG_ID="$(git -C "$REPO" rev-parse "$TAG")"

# --------------------------------------------------------------------------- #
# 5. Push (never forced: a rejected push is reported by git and ends the run)
#    or the dry-run summary.
# --------------------------------------------------------------------------- #

if [[ "$PUSH" == "1" ]]; then
  run_step "$REPO" "git push public main" git push public main && ok || fail
  run_step "$REPO" "git push public $TAG" git push public "$TAG" && ok || fail
  echo "pushed main and $TAG to $REMOTE"
else
  KEEP=1
  echo "dry run — nothing was pushed"
fi

read -r FILES BYTES <<<"$(git -C "$REPO" ls-tree -r -l HEAD | awk '{files += 1; bytes += $4} END {print files, bytes}')"
echo "  remote:  $REMOTE"
echo "  ref:     $REF ($COMMIT)"
echo "  version: $VERSION"
echo "  tree:    $FILES files, $BYTES bytes"
echo "  commit:  $COMMIT_ID $SUBJECT"
echo "  tag:     $TAG ($TAG_ID)"
if [[ "$UNCHANGED" == "1" ]]; then
  echo "  note:    the public main already carried this tree — its commit was tagged, not committed again"
fi
