#!/usr/bin/env bash
# Release notes and release title from CHANGELOG.md (the GitHub Release helper).
#
# A `v<version>` tag push needs two strings from the version's CHANGELOG
# section, and this script prints them (and nothing else):
#
#   --subject <version>   the release title, by the same rule as the release
#                         commit subject of scripts/publish-snapshot.sh:
#                         `herald <version> — <headline>`. The headline is the
#                         first line of the section body — after its heading,
#                         before the first `###` subsection — with a leading
#                         `- ` stripped and trimmed; a section with no such
#                         line keeps the heading text after its dash
#                         (`## [0.1.0] — 2026-12-17` -> `2026-12-17`)
#   <version>             the release notes: every line after the
#                         `## [<version>]` heading, up to (not including) the
#                         next `## [` heading (the last section ends at the
#                         end of the file), trailing blank lines dropped;
#                         leading and interior blank lines are kept exactly
#
# The version heading is the first line that starts with `## [<version>]` —
# the `]` right after the version, so `0.1.1` does not match `## [0.1.10]`;
# the dash and the date after it are free. `Unreleased` is refused.
#
# The changelog is located from the script's own path, so the script works
# from any current directory. It reads CHANGELOG.md only: it writes nothing,
# runs nothing and never touches git.
#
# The changelog is read by path inside awk — never piped into awk: under
# `set -o pipefail` an awk that exits early (the headline rules `exit` as soon
# as they have their answer) could SIGPIPE the writer and fail the script once
# the file outgrows the pipe buffer. Plain `[ \t]` classes and `index()` only:
# the awk must run on macOS's awk and on mawk alike. `{ sub(/\r$/, "") }`
# strips a carriage return from every line, so a changelog kept with Windows
# line ends never leaks a `\r` into the output.
#
# Exit codes: 0 ok, 1 refused, 2 usage error.
# Compatible with bash 3.2 (the macOS system shell).
set -euo pipefail

usage() {
  cat <<'USAGE'
usage: scripts/release-notes.sh (--subject <version> | <version>) [--help]

Print, from the CHANGELOG.md of the repository this script lives in:

  --subject <version>   the release title of <version>, by the same rule as
                        the release commit subject of
                        scripts/publish-snapshot.sh: `herald <version> —
                        <headline>` — the headline is the first line of the
                        version's section body before its first `###`
                        subsection, leading `- ` stripped; a section with no
                        such line keeps the heading text after its dash
  <version>             the release notes of <version>: every line after the
                        `## [<version>]` heading up to the next `## [` heading,
                        trailing blank lines dropped (`Unreleased` is refused)

Options:
  --subject <version>   the release title (also --subject=<version>)
  --help, -h            show this help

The changelog is found next to scripts/, from the script's own path; the
script never writes anything and never runs git.
Exit codes: 0 ok, 1 refused, 2 usage error.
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

WANT_SUBJECT=0
VERSION=""

while [[ $# -gt 0 ]]; do
  case "$1" in
    --subject)
      if [[ -n "$VERSION" ]]; then
        usage_error "unexpected argument $1"
      fi
      if [[ $# -lt 2 || -z "$2" ]]; then
        echo "error: --subject needs a value" >&2
        exit 2
      fi
      WANT_SUBJECT=1
      VERSION="$2"
      shift 2
      ;;
    --subject=*)
      if [[ -n "$VERSION" ]]; then
        usage_error "unexpected argument $1"
      fi
      VERSION="${1#--subject=}"
      if [[ -z "$VERSION" ]]; then
        echo "error: --subject needs a value" >&2
        exit 2
      fi
      WANT_SUBJECT=1
      shift
      ;;
    --help|-h)
      usage
      exit 0
      ;;
    --*)
      usage_error "unknown argument $1"
      ;;
    -*)
      usage_error "unknown argument $1"
      ;;
    *)
      if [[ -n "$VERSION" ]]; then
        usage_error "unexpected argument $1"
      fi
      VERSION="$1"
      shift
      ;;
  esac
done

if [[ -z "$VERSION" ]]; then
  usage_error "a version is required (--subject <version> or <version>)"
fi

ROOT="$(cd "$(dirname -- "$0")/.." && pwd -P)"
CHANGELOG="$ROOT/CHANGELOG.md"

# --------------------------------------------------------------------------- #
# Refusals: a complete checkout, a released version, a section that exists.
# --------------------------------------------------------------------------- #

if [[ ! -f "$CHANGELOG" ]]; then
  refuse "CHANGELOG.md is missing next to scripts/ (run from a complete checkout)"
fi
if [[ "$VERSION" == "Unreleased" ]]; then
  refuse "Unreleased is not a released version — name the version of a ## [x.y.z] heading"
fi

# The heading line itself: the first line that starts with `## [<version>]`.
# `index(...) == 1` pins the closing bracket to the version, so `0.1.1` does
# not match `## [0.1.10]`; the dash and the date after it are free.
HEADING="$(awk -v version="$VERSION" '
  { sub(/\r$/, "") }
  index($0, "## [" version "]") == 1 { print; exit }
' "$CHANGELOG")"
HEADING_RE='^## \[([^]]+)\](.*)$'
if [[ ! "$HEADING" =~ $HEADING_RE ]]; then
  refuse "CHANGELOG.md has no ## [$VERSION] section"
fi

if [[ "$WANT_SUBJECT" == "1" ]]; then
  # The headline is the first line of the section body — after its heading,
  # before the first `###` subsection (a list under a `### Added` is not a
  # headline) — with a leading `- ` stripped and trimmed. A section with no
  # such line keeps the heading text after its dash
  # (`## [0.1.0] — 2026-12-17` -> `2026-12-17`). Same rule, same awk, as
  # scripts/publish-snapshot.sh.
  HEADLINE="$(awk -v version="$VERSION" '
    { sub(/\r$/, "") }
    index($0, "## [" version "]") == 1 { in_section = 1; next }
    in_section && /^## \[/ { exit }
    in_section && /^###/ { exit }
    in_section && /[^ \t]/ { print; exit }
  ' "$CHANGELOG")"
  HEADLINE="$(printf '%s\n' "$HEADLINE" | sed -E 's/^[[:space:]]*-[[:space:]]+//; s/^[[:space:]]+//; s/[[:space:]]+$//')"
  if [[ -z "$HEADLINE" ]]; then
    HEADLINE="$(printf '%s' "${BASH_REMATCH[2]}" | sed -E 's/^[[:space:]]*(-|—|–)[[:space:]]*//; s/[[:space:]]+$//')"
  fi
  SUBJECT="herald $VERSION"
  if [[ -n "$HEADLINE" ]]; then
    SUBJECT="$SUBJECT — $HEADLINE"
  fi
  printf '%s\n' "$SUBJECT"
  exit 0
fi

# The section body: every line after the heading, up to (not including) the
# next `## [` heading; the last section ends at the end of the file. Trailing
# blank lines are dropped inside awk: blank lines are held back in `pending`
# and printed only when a non-blank line follows, so they never survive the
# end of the section; leading and interior blank lines are kept exactly.
if ! BODY="$(awk -v version="$VERSION" '
  { sub(/\r$/, "") }
  index($0, "## [" version "]") == 1 { found = 1; next }
  found && /^## \[/ { exit }
  found && /^[ \t]*$/ { pending = pending $0 "\n"; next }
  found {
    printf "%s", pending
    pending = ""
    print
  }
  END { if (!found) exit 1 }
' "$CHANGELOG")"; then
  refuse "CHANGELOG.md has no ## [$VERSION] section"
fi
if [[ -n "$BODY" ]]; then
  printf '%s\n' "$BODY"
fi
