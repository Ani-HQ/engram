#!/usr/bin/env bash
# Headless Engram local hub installer for macOS, Linux, and remote devboxes.
# Installs static `engramd` and `engram-hook` binaries into ~/.local/bin with zero Node/Bun requirement.
set -euo pipefail

VERSION="${ENGRAM_VERSION:-latest}"
BIN_DIR="${ENGRAM_BIN_DIR:-$HOME/.local/bin}"
REPO="${ENGRAM_REPO:-Ani-HQ/engram}"

OS="$(uname -s | tr '[:upper:]' '[:lower:]')"
ARCH="$(uname -m)"
case "$ARCH" in
  x86_64|amd64) ARCH="x86_64" ;;
  arm64|aarch64) ARCH="aarch64" ;;
  *) echo "Unsupported architecture: $ARCH" >&2; exit 1 ;;
esac

case "$OS" in
  darwin|linux) ;;
  *) echo "Unsupported OS: $OS (Windows binaries available in GitHub Releases)" >&2; exit 1 ;;
esac

ASSET="engram-${OS}-${ARCH}.tar.gz"
if [ "$VERSION" = "latest" ]; then
  BASE_URL="https://github.com/${REPO}/releases/latest/download"
else
  BASE_URL="https://github.com/${REPO}/releases/download/${VERSION}"
fi

TMP="$(mktemp -d)"
trap 'rm -rf "$TMP"' EXIT

echo "Downloading ${ASSET} from ${BASE_URL}..."
curl -fsSL "${BASE_URL}/${ASSET}" -o "${TMP}/${ASSET}"
curl -fsSL "${BASE_URL}/SHA256SUMS.txt" -o "${TMP}/SHA256SUMS.txt"

EXPECTED="$(grep "  ${ASSET}\$" "${TMP}/SHA256SUMS.txt" | awk '{print $1}')"
if [ -z "$EXPECTED" ]; then
  echo "Checksum entry for ${ASSET} not found in SHA256SUMS.txt" >&2
  exit 1
fi
if command -v sha256sum >/dev/null 2>&1; then
  ACTUAL="$(sha256sum "${TMP}/${ASSET}" | awk '{print $1}')"
else
  ACTUAL="$(shasum -a 256 "${TMP}/${ASSET}" | awk '{print $1}')"
fi
if [ "$ACTUAL" != "$EXPECTED" ]; then
  echo "Checksum mismatch for ${ASSET}: expected ${EXPECTED}, got ${ACTUAL}" >&2
  exit 1
fi

mkdir -p "$BIN_DIR"
tar -xzf "${TMP}/${ASSET}" -C "$TMP"
install -m 0755 "${TMP}/engramd" "${BIN_DIR}/engramd"
install -m 0755 "${TMP}/engram-hook" "${BIN_DIR}/engram-hook"

echo "Installed engramd and engram-hook to ${BIN_DIR}."
echo "Next steps:"
echo "  1) engramd auth set --host https://engram.ani.computer --token <your-key>"
echo "  2) engramd patch --harness codex --apply   # or claude-code / cursor / vscode / windsurf"
echo "  3) engramd serve"
