#!/bin/bash
# Builds the standalone herald executable and the directory that ships with it
# (distribution spec section 4.1):
#
#   <out>/herald      bun build --compile src/cli.ts — Bun itself, the CLI, the
#                     daemon and every bundled dependency in one file
#   <out>/examples/   read by `herald init` next to the binary (templates,
#                     workflows/, skills/)
#   <out>/README.md, LICENSE, CHANGELOG.md
#
# The output directory is what a release archive contains, so `tar` or `zip` it
# as is. Nothing under the repository is modified except the output directory.
#
# macOS: Bun writes its payload after the linker ad-hoc signed the Mach-O, so
# the signature Bun emits does not verify and macOS 27 kills the binary at
# exec (`Killed: 9`). Every Mach-O output is therefore signed again, ad hoc,
# with the system codesign and verified strictly. A Developer ID signature
# replaces it in the release workflow.
#
# bash 3.2 compatible.

set -euo pipefail

usage() {
  cat <<'USAGE'
usage: scripts/build-binary.sh [--target <t>] [--out <dir>]

Builds the standalone herald executable (bun build --compile) plus examples/
and the docs into one directory, and prints the file list and the sizes.

  --target <t>  bun-darwin-arm64 | bun-darwin-x64 | bun-linux-x64 | bun-linux-arm64
                (default: the machine running the script)
  --out <dir>   output directory (default: build/<target>, or build/native)
  --help        show this help

The native build is smoke-tested (`<out>/herald --version` must print the
package.json version). A cross build is only built: it cannot run here.
USAGE
}

fail() {
  echo "error: $*" >&2
  exit 1
}

TARGET=""
OUT=""
while [ $# -gt 0 ]; do
  case "$1" in
    --target)
      [ $# -ge 2 ] || fail "--target needs a value"
      TARGET="$2"
      shift 2
      ;;
    --target=*)
      TARGET="${1#--target=}"
      shift
      ;;
    --out)
      [ $# -ge 2 ] || fail "--out needs a value"
      OUT="$2"
      shift 2
      ;;
    --out=*)
      OUT="${1#--out=}"
      shift
      ;;
    --help|-h)
      usage
      exit 0
      ;;
    *)
      usage >&2
      fail "unknown argument \"$1\""
      ;;
  esac
done

case "$TARGET" in
  "") ;;
  bun-darwin-arm64|bun-darwin-x64|bun-linux-x64|bun-linux-arm64) ;;
  *) fail "unknown target \"$TARGET\" (expected bun-darwin-arm64, bun-darwin-x64, bun-linux-x64 or bun-linux-arm64)" ;;
esac
[ -n "$OUT" ] || OUT="build/${TARGET:-native}"

ROOT="$(cd "$(dirname "$0")/.." && pwd)"
cd "$ROOT" || fail "cannot enter $ROOT"

command -v bun >/dev/null 2>&1 || fail "bun is not on PATH"
for file in src/cli.ts package.json README.md LICENSE CHANGELOG.md; do
  [ -f "$file" ] || fail "missing $file (run from a complete checkout)"
done
[ -d examples ] || fail "missing examples/ (run from a complete checkout)"

mkdir -p "$OUT"
OUT_ABS="$(cd "$OUT" && pwd)"

# The native build gets no --target: Bun picks the machine it runs on.
BUILD_ARGS=(build --compile --minify)
[ -z "$TARGET" ] || BUILD_ARGS+=(--target "$TARGET")
BUILD_ARGS+=(--outfile "$OUT_ABS/herald" src/cli.ts)

echo "==> bun ${BUILD_ARGS[*]}"
STARTED=$SECONDS
bun "${BUILD_ARGS[@]}"

# Bun leaves a read-only copy of its own executable behind in the working
# directory on some setups; none of them belongs to the checkout.
shopt -s nullglob
for leftover in .*.bun-build; do
  [ -e "$leftover" ] || continue
  chmod u+w "$leftover"
  rm -f "$leftover"
done
shopt -u nullglob
echo "    built in $((SECONDS - STARTED))s"

# A Mach-O that Bun emitted carries an unverifiable signature (see the header).
if file "$OUT_ABS/herald" | grep -q "Mach-O"; then
  [ -x /usr/bin/codesign ] || fail "a macOS build must be signed again with /usr/bin/codesign; build it on macOS"
  echo "==> codesign --force --sign - (ad hoc)"
  codesign --force --sign - "$OUT_ABS/herald"
  codesign --verify --strict "$OUT_ABS/herald"
fi

echo "==> examples/ and docs"
rm -rf "$OUT_ABS/examples"
cp -R examples "$OUT_ABS/examples"
cp README.md LICENSE CHANGELOG.md "$OUT_ABS/"

# Native only: a cross-built binary cannot execute on this machine.
if [ -z "$TARGET" ]; then
  echo "==> smoke: herald --version"
  VERSION="$(sed -n 's/.*"version": *"\([^"]*\)".*/\1/p' package.json | head -n 1)"
  OUTPUT="$("$OUT_ABS/herald" --version)"
  case "$OUTPUT" in
    *"\"version\":\"$VERSION\""*) ;;
    *) fail "herald --version printed \"$OUTPUT\", expected version $VERSION" ;;
  esac
  echo "    $OUTPUT"
fi

echo "==> $OUT_ABS"
(
  cd "$OUT_ABS" || exit 1
  find . -type f | sort | while read -r file; do
    printf '%10s  %s\n' "$(wc -c < "$file" | tr -d ' ')" "${file#./}"
  done
)
echo "herald: $(wc -c < "$OUT_ABS/herald" | tr -d ' ') bytes; directory: $(du -sh "$OUT_ABS" | cut -f1)"
