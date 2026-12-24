#!/usr/bin/env bash
# Publish a clean snapshot (release spec §3.2) — the only code that pushes.
#
# The public repository is a list of release snapshots: every run adds one
# commit `herald <version> — <CHANGELOG headline>` and one annotated tag
# `v<version>` on top of its main. The headline is the first line of the
# version's CHANGELOG section body (`First public release.` for 0.1.0). The
# private history is never pushed, the public history is never rewritten (no
# force push, ever).
#
#   1. version = package.json "version" at <ref>; the top released `## [x.y.z]`
#      heading of CHANGELOG.md must name the same version (else: refused)
#   2. snapshot = git archive <ref> -> <tmp>/snap; bun install --frozen-lockfile;
#      bun test ./test/examples.test.ts there — the hygiene scan runs on the
#      exact bytes that will be published; a red test stops everything
#   3. <tmp>/repo: --init -> git init + git remote add public <remote> (first
#      publication); else git clone <remote> (it must already have main) and
#      its tree is replaced by the snapshot
#   4. one commit + one annotated tag, made with the public identity
#      (--identity / HERALD_PUBLIC_IDENTITY) — required for --push: without
#      one a push is a usage error before anything is built, so no release is
#      ever published under a git-config identity. Only a dry run may fall
#      back to the user's git identity, and its summary says so. The identity
#      reaches the commit and the tag through the git environment of the temp
#      repository only and is never written to any git config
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
usage: scripts/publish-snapshot.sh --remote <url> [--ref <ref>] [--identity "<Name <email>>"] [--init] [--push] [--help]

Publish a clean snapshot of <ref> to the public repository — the only code
that pushes (release spec §3.2). The public history is a list of release
snapshots: one commit `herald <version> — <CHANGELOG headline>` and one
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
  4. one commit + one annotated tag v<version>, made with the public identity
     (--identity / HERALD_PUBLIC_IDENTITY) — required for --push: without
     one a push is a usage error before anything is built. A dry run falls
     back to your git identity (user.name / user.email; refused when they are
     unset) and its summary notes that a push needs the public identity
  5. --push: git push public main, then git push public v<version> — never
     forced; a rejected push is reported (exit 1). Without --push: a dry run
     that prints a summary and keeps <tmp> (its path is printed)

The headline of the release commit (and of its tag) is the first line of the
version's CHANGELOG section body — after its `## [x.y.z]` heading, before the
first `###` subsection — with a leading `- ` stripped (`First public release.`
for 0.1.0); when the section has no such line, it is the heading text after
the dash (`## [0.1.0] — 2026-12-17` -> `2026-12-17`).

Options:
  --remote <url>   the public repository; or the HERALD_PUBLIC_REMOTE variable.
                   It is never stored in the repository.
  --ref <ref>      commit, tag or branch to publish (default: main)
  --identity "<Name <email>>"
                   the name and email the release commit and tag are made with
                   — required for --push, so no release is ever published under
                   a git-config identity (a GitHub noreply address,
                   <ID>+<login>@users.noreply.github.com, keeps any real email
                   out of the public metadata); or the
                   HERALD_PUBLIC_IDENTITY variable (the flag wins). A dry run
                   may use your git identity instead — its summary says so.
                   Used inside the temp repository only: never written to a
                   git config, never stored in the repository. Anything but
                   `Name <email>` is a usage error.
  --init           first publication: the public repository is still empty
  --push           push (needs the public identity); without it nothing
                   leaves the machine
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

REMOTE="${HERALD_PUBLIC_REMOTE:-}"
REF="main"
# The public identity of the release commit and tag: --identity wins over the
# HERALD_PUBLIC_IDENTITY variable; empty means "the user's git identity".
IDENTITY="${HERALD_PUBLIC_IDENTITY:-}"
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
    --identity)
      if [[ $# -lt 2 || -z "$2" ]]; then
        echo "error: --identity needs a value" >&2
        exit 2
      fi
      IDENTITY="$2"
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

[[ -n "$REMOTE" ]] || usage_error "--remote <url> is required (or set HERALD_PUBLIC_REMOTE)"

# The public identity, when one is given, is validated here — before anything
# is built. `Name <email>`: a non-empty name without angle brackets, an email
# with exactly one `@` and nothing around it but the brackets. Surrounding
# whitespace of the whole value is tolerated (a trailing newline from an env
# file), everything else is a usage error.
PUBLIC_NAME=""
PUBLIC_EMAIL=""
if [[ -n "$IDENTITY" ]]; then
  IDENTITY="$(printf '%s' "$IDENTITY" | sed -E 's/^[[:space:]]+//; s/[[:space:]]+$//')"
  IDENTITY_RE='^([^<>]+)<([^<>@[:space:]]+@[^<>@[:space:]]+)>$'
  if [[ ! "$IDENTITY" =~ $IDENTITY_RE ]]; then
    usage_error "the public identity must look like \"Name <email>\" (got: $IDENTITY)"
  fi
  PUBLIC_NAME="$(printf '%s' "${BASH_REMATCH[1]}" | sed -E 's/^[[:space:]]+//; s/[[:space:]]+$//')"
  PUBLIC_EMAIL="${BASH_REMATCH[2]}"
  if [[ -z "$PUBLIC_NAME" ]]; then
    usage_error "the public identity must look like \"Name <email>\" — the name is empty (got: $IDENTITY)"
  fi
fi

# A push is made under the public identity, always — never under a git-config
# one, so nothing from a local configuration reaches the public history. The
# check sits with the argument checks, before anything is built: a dry run may
# still preview the release under the git identity (its summary says so below).
if [[ "$PUSH" == "1" && -z "$PUBLIC_NAME" ]]; then
  usage_error "--push needs a public identity — give --identity \"<Name <email>>\" (or set HERALD_PUBLIC_IDENTITY); the release commit and tag are published under it"
fi

ROOT="$(cd "$(dirname -- "$0")/.." && pwd -P)"

# --------------------------------------------------------------------------- #
# Temp directories: the snapshot (snap/), the release repository (repo/), one
# log per step (logs/), the CHANGELOG of the commit (changelog.md) and the tree
# listing of the release (tree.txt) all live under one mktemp directory — never
# inside the checkout. A dry run keeps it (path printed); every other exit
# removes it.
# --------------------------------------------------------------------------- #

TMP_ROOT="${TMPDIR:-/tmp}"
TMP_ROOT="${TMP_ROOT%/}"
WORK="$(mktemp -d "$TMP_ROOT/herald-publish.XXXXXX")"
SNAP="$WORK/snap"
REPO="$WORK/repo"
LOGS="$WORK/logs"
CHANGELOG_FILE="$WORK/changelog.md"
TREE_FILE="$WORK/tree.txt"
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

# The changelog of the commit is written to the work directory and read by
# path inside awk — never piped into it: under `set -o pipefail` an awk that
# exits early (both rules below do, at the version's heading) SIGPIPEs its
# writer as soon as the history below that heading is larger than the pipe
# buffer, and the publication would fail. A dry run keeps the file with its
# work directory, so the bytes the rules read can be inspected.
if ! git -C "$ROOT" show "$COMMIT:CHANGELOG.md" >"$CHANGELOG_FILE" 2>/dev/null; then
  refuse "CHANGELOG.md is missing at $REF"
fi

VERSION="$(printf '%s\n' "$PACKAGE" | sed -nE 's/^ *"version": *"([^"]+)".*$/\1/p' | sed -n '1p')"
[[ -n "$VERSION" ]] || refuse "package.json at $REF names no version"

# The top released entry: the first `## [...]` heading that is not Unreleased.
HEADING="$(awk '/^## \[Unreleased\]/ {next} /^## \[/ {print; exit}' "$CHANGELOG_FILE")"
HEADING_RE='^## \[([^]]+)\](.*)$'
if [[ ! "$HEADING" =~ $HEADING_RE ]]; then
  refuse "CHANGELOG.md at $REF has no released \`## [x.y.z]\` entry — add one for $VERSION first"
fi
TOP_VERSION="${BASH_REMATCH[1]}"
if [[ "$TOP_VERSION" != "$VERSION" ]]; then
  refuse "CHANGELOG.md names $TOP_VERSION but package.json is $VERSION — add a CHANGELOG entry for $VERSION first"
fi

# The headline is the first line of the version's CHANGELOG section body —
# after its heading, before the next `## [` heading — that comes before the
# first `###` subsection (a list under a `### Added` is not a headline), with a
# leading `- ` stripped and trimmed (`First public release.` for 0.1.0). A
# section with no such line keeps the heading text after its dash
# (`## [0.1.0] — 2026-12-17` -> `2026-12-17`). A CRLF changelog (an editor
# that keeps Windows line ends) loses its `\r` first — otherwise a "blank"
# `\r` line reads as the section's lead. Plain `[ \t]` classes and
# `index()`: the awk must run on macOS's awk and on mawk alike.
HEADLINE="$(awk -v version="$VERSION" '
  { sub(/\r$/, "") }
  index($0, "## [" version "]") == 1 { in_section = 1; next }
  in_section && /^## \[/ { exit }
  in_section && /^###/ { exit }
  in_section && /[^ \t]/ { print; exit }
' "$CHANGELOG_FILE")"
HEADLINE="$(printf '%s\n' "$HEADLINE" | sed -E 's/^[[:space:]]*-[[:space:]]+//; s/^[[:space:]]+//; s/[[:space:]]+$//')"
if [[ -z "$HEADLINE" ]]; then
  HEADLINE="$(printf '%s' "${BASH_REMATCH[2]}" | sed -E 's/^[[:space:]]*(-|—|–)[[:space:]]*//; s/[[:space:]]+$//')"
fi
SUBJECT="herald $VERSION"
if [[ -n "$HEADLINE" ]]; then
  SUBJECT="$SUBJECT — $HEADLINE"
fi
TAG="v$VERSION"

# The release is committed under the public identity when one is given;
# otherwise — a dry run only, since a push without one was refused at the
# arguments — under the user's git identity, read in the release repository
# (a fresh clone or init, so only the global/system config counts). The
# summary names the identity either way, so a dry run shows what a push would
# publish — and, under the git identity, that a push needs the public one.
if [[ -n "$PUBLIC_NAME" ]]; then
  GIT_NAME="$PUBLIC_NAME"
  GIT_EMAIL="$PUBLIC_EMAIL"
else
  GIT_NAME="$(git -C "$WORK" config user.name || true)"
  GIT_EMAIL="$(git -C "$WORK" config user.email || true)"
  if [[ -z "$GIT_NAME" || -z "$GIT_EMAIL" ]]; then
    refuse "user.name and user.email are not set — a release is committed under your git identity (or give --identity \"Name <email>\" / HERALD_PUBLIC_IDENTITY)"
  fi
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

# The public identity reaches the commit (its author and committer) and the
# tag (its tagger) through the git environment of this process only — from
# here on every git call targets the release repository or reads the private
# checkout — and is never written to a git config: not the caller's, not the
# release repository's.
if [[ -n "$PUBLIC_NAME" ]]; then
  export GIT_AUTHOR_NAME="$PUBLIC_NAME" GIT_AUTHOR_EMAIL="$PUBLIC_EMAIL"
  export GIT_COMMITTER_NAME="$PUBLIC_NAME" GIT_COMMITTER_EMAIL="$PUBLIC_EMAIL"
fi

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

# The tree of the release for the summary: its listing is written to the work
# directory and read by path — no awk in this script is ever piped into.
git -C "$REPO" ls-tree -r -l HEAD >"$TREE_FILE"
read -r FILES BYTES <<<"$(awk '{files += 1; bytes += $4} END {print files, bytes}' "$TREE_FILE")"
echo "  remote:  $REMOTE"
echo "  ref:     $REF ($COMMIT)"
echo "  version: $VERSION"
echo "  tree:    $FILES files, $BYTES bytes"
echo "  commit:  $COMMIT_ID $SUBJECT"
echo "  tag:     $TAG ($TAG_ID)"
echo "  identity: $GIT_NAME <$GIT_EMAIL>"
# A push never carries this note: the gate above already refused a push without an identity.
if [[ "$PUSH" == "0" && -z "$PUBLIC_NAME" ]]; then
  echo "  note:    dry run only — a push needs --identity \"<Name <email>>\" or HERALD_PUBLIC_IDENTITY"
fi
if [[ "$UNCHANGED" == "1" ]]; then
  echo "  note:    the public main already carried this tree — its commit was tagged, not committed again"
fi
