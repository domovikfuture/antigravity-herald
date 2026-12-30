#!/bin/sh
# One-line installer for herald standalone release archives (macOS & Linux).
#
#   curl -fsSL https://raw.githubusercontent.com/domovikfuture/antigravity-herald/main/scripts/install.sh | sh
#
# Downloads the matching archive from GitHub Releases, verifies SHA-256 against
# SHA256SUMS, keeps examples/ alongside the binary, and links `herald` into
# $HOME/.local/bin (override with --bin-dir or HERALD_BIN_DIR).
#
# POSIX sh compatible.

set -eu

REPO="domovikfuture/antigravity-herald"
VERSION="${HERALD_VERSION:-latest}"
INSTALL_DIR="${HERALD_INSTALL_DIR:-$HOME/.local/share/herald}"
BIN_DIR="${HERALD_BIN_DIR:-$HOME/.local/bin}"
DRY_RUN=0

usage() {
  cat <<'USAGE'
usage: scripts/install.sh [options]

Download and install the standalone herald release binary for macOS or Linux.

Options:
  --version <vX.Y.Z|latest>  Release tag to install (default: latest)
  --install-dir <dir>        Directory holding the binary + examples/
                             (default: ~/.local/share/herald)
  --bin-dir <dir>            Directory for the `herald` symlink
                             (default: ~/.local/bin)
  --dry-run                  Print resolved release URL and paths without installing
  --help, -h                 Show this help
USAGE
}

fail() {
  echo "error: $*" >&2
  exit 1
}

while [ $# -gt 0 ]; do
  case "$1" in
    --version)
      [ $# -ge 2 ] || fail "--version needs a value"
      VERSION="$2"
      shift 2
      ;;
    --version=*)
      VERSION="${1#--version=}"
      shift
      ;;
    --install-dir)
      [ $# -ge 2 ] || fail "--install-dir needs a value"
      INSTALL_DIR="$2"
      shift 2
      ;;
    --install-dir=*)
      INSTALL_DIR="${1#--install-dir=}"
      shift
      ;;
    --bin-dir)
      [ $# -ge 2 ] || fail "--bin-dir needs a value"
      BIN_DIR="$2"
      shift 2
      ;;
    --bin-dir=*)
      BIN_DIR="${1#--bin-dir=}"
      shift
      ;;
    --dry-run)
      DRY_RUN=1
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

detect_os() {
  case "$(uname -s)" in
    Darwin) echo "darwin" ;;
    Linux) echo "linux" ;;
    *) fail "unsupported OS: $(uname -s) (herald supports macOS and Linux; use WSL2 on Windows)" ;;
  esac
}

detect_arch() {
  case "$(uname -m)" in
    arm64|aarch64) echo "arm64" ;;
    x86_64|amd64) echo "x64" ;;
    *) fail "unsupported architecture: $(uname -m)" ;;
  esac
}

normalize_tag() {
  raw="$1"
  case "$raw" in
    latest) echo "latest" ;;
    v*) echo "$raw" ;;
    *) echo "v$raw" ;;
  esac
}

resolve_latest_tag() {
  command -v curl >/dev/null 2>&1 || fail "curl is required to fetch the latest release"
  tag="$(
    curl -fsSL "https://api.github.com/repos/${REPO}/releases/latest" \
      | grep '"tag_name"' \
      | head -n 1 \
      | sed -E 's/.*"tag_name"[[:space:]]*:[[:space:]]*"([^"]+)".*/\1/'
  )"
  [ -n "$tag" ] || fail "could not determine latest release tag from GitHub API"
  echo "$tag"
}

verify_sha256() {
  sums_file="$1"
  archive_name="$2"
  expected="$(grep "[[:space:]]${archive_name}\$" "$sums_file" | head -n 1 | awk '{print $1}')"
  [ -n "$expected" ] || fail "checksum entry for ${archive_name} not found in SHA256SUMS"
  if command -v shasum >/dev/null 2>&1; then
    actual="$(shasum -a 256 "$archive_name" | awk '{print $1}')"
  elif command -v sha256sum >/dev/null 2>&1; then
    actual="$(sha256sum "$archive_name" | awk '{print $1}')"
  else
    fail "neither shasum nor sha256sum is available to verify download integrity"
  fi
  [ "$expected" = "$actual" ] || fail "SHA-256 mismatch for ${archive_name} (expected ${expected}, got ${actual})"
}

OS="$(detect_os)"
ARCH="$(detect_arch)"
TARGET="${OS}-${ARCH}"
if [ "$OS" = "darwin" ]; then
  ARCHIVE="herald-${TARGET}.zip"
else
  ARCHIVE="herald-${TARGET}.tar.gz"
fi

TAG="$(normalize_tag "$VERSION")"
if [ "$TAG" = "latest" ]; then
  if [ "$DRY_RUN" -eq 1 ]; then
    TAG="latest"
  else
    TAG="$(resolve_latest_tag)"
  fi
fi

BASE_URL="https://github.com/${REPO}/releases/download/${TAG}"
URL="${BASE_URL}/${ARCHIVE}"
CHECKSUMS_URL="${BASE_URL}/SHA256SUMS"

if [ "$DRY_RUN" -eq 1 ]; then
  cat <<EOF
tag=${TAG}
target=${TARGET}
archive=${ARCHIVE}
url=${URL}
checksums_url=${CHECKSUMS_URL}
install_dir=${INSTALL_DIR}
bin_dir=${BIN_DIR}
EOF
  exit 0
fi

command -v curl >/dev/null 2>&1 || fail "curl is required"
if [ "$OS" = "darwin" ]; then
  command -v unzip >/dev/null 2>&1 || fail "unzip is required on macOS"
else
  command -v tar >/dev/null 2>&1 || fail "tar is required on Linux"
fi

TMPDIR="$(mktemp -d)"
trap 'rm -rf "$TMPDIR"' EXIT

echo "Downloading ${ARCHIVE} (${TAG})..."
curl -fsSL "$URL" -o "${TMPDIR}/${ARCHIVE}"
curl -fsSL "$CHECKSUMS_URL" -o "${TMPDIR}/SHA256SUMS"

(
  cd "$TMPDIR"
  verify_sha256 "SHA256SUMS" "$ARCHIVE"
)
echo "SHA-256 verified."

if [ "$OS" = "darwin" ]; then
  unzip -q "${TMPDIR}/${ARCHIVE}" -d "$TMPDIR"
else
  tar -xzf "${TMPDIR}/${ARCHIVE}" -C "$TMPDIR"
fi

SRC_DIR="${TMPDIR}/herald-${TARGET}"
[ -x "${SRC_DIR}/herald" ] || fail "extracted archive missing herald executable at ${SRC_DIR}/herald"

mkdir -p "$(dirname "$INSTALL_DIR")" "$BIN_DIR"
rm -rf "$INSTALL_DIR"
mv "$SRC_DIR" "$INSTALL_DIR"

if [ "$OS" = "darwin" ] && command -v xattr >/dev/null 2>&1; then
  xattr -dr com.apple.quarantine "$INSTALL_DIR" >/dev/null 2>&1 || true
fi

ln -sf "${INSTALL_DIR}/herald" "${BIN_DIR}/herald"
echo "Installed: $("${BIN_DIR}/herald" --version)"

case ":${PATH}:" in
  *":${BIN_DIR}:"*) ;;
  *)
    echo ""
    echo "Add ${BIN_DIR} to your PATH to run \`herald\` directly:"
    echo "  export PATH=\"${BIN_DIR}:\$PATH\""
    ;;
esac

cat <<'EOF'

Next steps:
  herald demo         # try the full Workbench offline with zero tokens
  herald quickstart   # connect a repository and start the background service
EOF
