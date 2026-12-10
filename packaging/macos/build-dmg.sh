#!/usr/bin/env bash
# Build Engram.app (macOS menu-bar companion + engramd + engram-hook) and wrap in a .dmg.
# Set APPLE_SIGNING_IDENTITY for Developer ID signing.
set -euo pipefail
cd "$(dirname "$0")/../.."

OUT_DMG="${1:-Engram-macOS-arm64.dmg}"
APP_NAME="Engram.app"

echo "== Building release Rust binaries (engramd, engram-hook)"
cargo build --release -p engramd -p engram-hook

echo "== Building SwiftUI macOS menu-bar companion"
(cd apps/engram-menubar && swift build -c release)

STAGE="$(mktemp -d)"
trap 'rm -rf "$STAGE"' EXIT
APP="$STAGE/$APP_NAME"
mkdir -p "$APP/Contents/MacOS" "$APP/Contents/Resources"

cp apps/engram-menubar/.build/release/EngramMenuBar "$APP/Contents/MacOS/EngramMenuBar"
cp target/release/engramd "$APP/Contents/MacOS/engramd"
cp target/release/engram-hook "$APP/Contents/MacOS/engram-hook"
chmod 0755 "$APP/Contents/MacOS/"*

cat > "$APP/Contents/Info.plist" <<'PLIST'
<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>CFBundleExecutable</key><string>EngramMenuBar</string>
  <key>CFBundleIdentifier</key><string>computer.ani.engram.menubar</string>
  <key>CFBundleName</key><string>Engram</string>
  <key>CFBundleShortVersionString</key><string>0.1.0</string>
  <key>CFBundleVersion</key><string>1</string>
  <key>LSMinimumSystemVersion</key><string>14.0</string>
  <key>LSUIElement</key><true/>
</dict>
</plist>
PLIST

if [ -n "${APPLE_SIGNING_IDENTITY:-}" ]; then
  echo "== Signing $APP_NAME with $APPLE_SIGNING_IDENTITY"
  codesign --deep --force --options runtime --sign "$APPLE_SIGNING_IDENTITY" "$APP"
fi

rm -f "$OUT_DMG"
hdiutil create -volname "Engram" -srcfolder "$APP" -ov -format UDZO "$OUT_DMG" >/dev/null
echo "Built $OUT_DMG ($(wc -c < "$OUT_DMG" | tr -d ' ') bytes)"
