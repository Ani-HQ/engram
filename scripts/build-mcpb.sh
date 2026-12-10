#!/usr/bin/env bash
# Package Engram's Claude Desktop .mcpb bundle (packaging/mcpb/manifest.json + engramd binary + icon).
set -euo pipefail
cd "$(dirname "$0")/.."

OUT="${1:-engram.mcpb}"
case "$OUT" in
  /*) OUT_ABS="$OUT" ;;
  *) OUT_ABS="$PWD/$OUT" ;;
esac
BIN="${ENGRAMD_BIN:-target/release/engramd}"
ICON="web/brand/engram-mark.png"

if [ ! -x "$BIN" ]; then
  echo "Building release engramd binary..."
  cargo build --release -p engramd
fi

STAGE="$(mktemp -d)"
trap 'rm -rf "$STAGE"' EXIT

mkdir -p "$STAGE/bin"
cp packaging/mcpb/manifest.json "$STAGE/manifest.json"
cp "$BIN" "$STAGE/bin/engramd"
chmod 0755 "$STAGE/bin/engramd"
if [ -f "$ICON" ]; then
  cp "$ICON" "$STAGE/icon.png"
fi

rm -f "$OUT_ABS"
(cd "$STAGE" && zip -q -r "$OUT_ABS" .)
echo "Built $OUT ($(wc -c < "$OUT_ABS" | tr -d ' ') bytes)"
