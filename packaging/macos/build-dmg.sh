#!/usr/bin/env bash
# Build Engram.app (macOS menu-bar companion + engramd + engram-hook) and wrap in a .dmg.
# Set APPLE_SIGNING_IDENTITY for Developer ID signing, and APPLE_NOTARY_PROFILE
# (a `xcrun notarytool store-credentials` Keychain profile) for Apple notarization + stapling.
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

echo "== Bundling vendored provider brand logos"
bun scripts/build-macos-brands.ts "$APP/Contents/Resources/brands"

echo "== Generating macOS AppIcon.icns and Assets.car"
bun scripts/build-macos-icon.ts "$APP/Contents/Resources/AppIcon.icns" --assets-dir "$APP/Contents/Resources"

cat > "$APP/Contents/Info.plist" <<'PLIST'
<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>CFBundleDisplayName</key><string>Edith</string>
  <key>CFBundleExecutable</key><string>EngramMenuBar</string>
  <key>CFBundleIconFile</key><string>AppIcon</string>
  <key>CFBundleIconName</key><string>AppIcon</string>
  <key>CFBundleIdentifier</key><string>computer.ani.engram.menubar</string>
  <key>CFBundleInfoDictionaryVersion</key><string>6.0</string>
  <key>CFBundleName</key><string>Edith</string>
  <key>CFBundlePackageType</key><string>APPL</string>
  <key>CFBundleShortVersionString</key><string>0.1.0</string>
  <key>CFBundleVersion</key><string>3</string>
  <key>LSMinimumSystemVersion</key><string>14.0</string>
  <key>LSUIElement</key><true/>
  <key>NSHighResolutionCapable</key><true/>
</dict>
</plist>
PLIST

if [ -n "${APPLE_SIGNING_IDENTITY:-}" ]; then
  echo "== Signing inner binaries and $APP_NAME with $APPLE_SIGNING_IDENTITY"
  for bin in "$APP/Contents/MacOS/engramd" "$APP/Contents/MacOS/engram-hook" "$APP/Contents/MacOS/EngramMenuBar"; do
    codesign --force --options runtime --timestamp --sign "$APPLE_SIGNING_IDENTITY" "$bin"
  done
  codesign --force --options runtime --timestamp --sign "$APPLE_SIGNING_IDENTITY" "$APP"
  codesign --verify --deep --strict "$APP"

  if [ -n "${APPLE_NOTARY_PROFILE:-}" ]; then
    echo "== Notarizing and stapling $APP_NAME with profile $APPLE_NOTARY_PROFILE"
    APP_ZIP="$STAGE/Engram-app.zip"
    ditto -c -k --keepParent "$APP" "$APP_ZIP"
    xcrun notarytool submit "$APP_ZIP" --keychain-profile "$APPLE_NOTARY_PROFILE" --wait
    xcrun stapler staple "$APP"
    xcrun stapler validate "$APP"
    spctl -a -vv -t exec "$APP"
    rm -f "$APP_ZIP"
  fi
fi

DMG_STAGE="$STAGE/dmg-root"
mkdir -p "$DMG_STAGE" "$(dirname "$OUT_DMG")"
cp -R "$APP" "$DMG_STAGE/$APP_NAME"
ln -s /Applications "$DMG_STAGE/Applications"
rm -f "$OUT_DMG"
hdiutil create -volname "Engram" -srcfolder "$DMG_STAGE" -ov -format UDZO "$OUT_DMG" >/dev/null

if [ -n "${APPLE_SIGNING_IDENTITY:-}" ]; then
  echo "== Signing $OUT_DMG"
  codesign --force --timestamp --sign "$APPLE_SIGNING_IDENTITY" "$OUT_DMG"
  codesign --verify --strict "$OUT_DMG"

  if [ -n "${APPLE_NOTARY_PROFILE:-}" ]; then
    echo "== Notarizing and stapling $OUT_DMG with profile $APPLE_NOTARY_PROFILE"
    xcrun notarytool submit "$OUT_DMG" --keychain-profile "$APPLE_NOTARY_PROFILE" --wait
    xcrun stapler staple "$OUT_DMG"
    xcrun stapler validate "$OUT_DMG"
    spctl -a -vv -t open --context context:primary-signature "$OUT_DMG"
  fi
fi

if [ "${BUILD_RELEASE_ASSETS:-0}" = "1" ]; then
  OUT_DIR="$(cd "$(dirname "$OUT_DMG")" && pwd)"
  DMG_BASE="$(basename "$OUT_DMG")"
  TAR_BASE="engram-darwin-aarch64.tar.gz"
  COPYFILE_DISABLE=1 tar -C "$APP/Contents/MacOS" -czf "$OUT_DIR/$TAR_BASE" engramd engram-hook
  (cd "$OUT_DIR" && shasum -a 256 "$DMG_BASE" "$TAR_BASE" > SHA256SUMS.txt)
  echo "Built $OUT_DIR/$TAR_BASE and $OUT_DIR/SHA256SUMS.txt"
fi

echo "Built $OUT_DMG ($(wc -c < "$OUT_DMG" | tr -d ' ') bytes)"
