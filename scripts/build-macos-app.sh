#!/usr/bin/env bash
# Requires the Rust and Swift toolchains and `bun install --frozen-lockfile`.
set -euo pipefail

usage() {
  cat <<'USAGE'
Usage: scripts/build-macos-app.sh [--dry-run] [--output-dir DIR]
  Installs /Applications/Edith.app and the two CLI tools in ~/.local/bin.
  --output-dir DIR   Put Edith.app and bin/ in DIR for an isolated build.
  --dry-run          Print the plan without building, signing or installing.
  EDITH_CODESIGN_IDENTITY overrides the Developer ID. Use "-" with
  --output-dir for an ad hoc local test build.
USAGE
}

dry_run=false
output_dir=
while (($#)); do
  case "$1" in
    --dry-run) dry_run=true ;;
    --output-dir)
      if [[ -z "${2:-}" || "$2" == -* ]]; then usage >&2; exit 2; fi
      output_dir=$2
      shift ;;
    -h|--help) usage; exit 0 ;;
    *) usage >&2; exit 2 ;;
  esac
  shift
done

identity=${EDITH_CODESIGN_IDENTITY:-"Developer ID Application: Anirudh Madhavan (3ST4L4QFU7)"}
timestamp=--timestamp
if [[ -n "$output_dir" ]]; then
  [[ "$output_dir" == /* ]] || output_dir="$PWD/$output_dir"
  cli_dir="${output_dir%/}/bin"
  if [[ "$identity" == - ]]; then timestamp=--timestamp=none; fi
else
  if [[ "$identity" == - ]]; then
    echo "Ad hoc signing requires --output-dir." >&2
    exit 2
  fi
  output_dir=/Applications
  cli_dir="$HOME/.local/bin"
fi
destination="${output_dir%/}/Edith.app"
rust_build=(cargo build --release --locked -p engramd -p engram-hook)
swift_build=(swift build -c release --package-path apps/engram-menubar --product EngramMenuBar)
if $dry_run; then
  printf '%s\n' "Dry run" "${rust_build[*]}" "${swift_build[*]}" \
    "Assemble $destination with Info.plist, AppIcon.icns and brand PNGs" \
    "Sign the tools and app with $identity" \
    "codesign --verify --deep --strict $destination" \
    "Install engramd and engram-hook in $cli_dir"
  exit 0
fi

cd "$(dirname "$0")/.."
"${rust_build[@]}"
"${swift_build[@]}"

# Keep the current app in place until the replacement passes verification.
mkdir -p "$output_dir" "$cli_dir"
stage=$(mktemp -d "${output_dir%/}/.edith.XXXXXXXX")
cleanup() {
  if [[ -d "$stage/previous.app" && ! -e "$destination" ]]; then
    mv "$stage/previous.app" "$destination" || return 1
  fi
  rm -rf "$stage"
}
trap cleanup EXIT
app="$stage/Edith.app"
macos="$app/Contents/MacOS"
release="${CARGO_TARGET_DIR:-target}/release"
mkdir -p "$macos" "$app/Contents/Resources"
install -m 0755 "$release/engramd" "$release/engram-hook" \
  apps/engram-menubar/.build/release/EngramMenuBar "$macos/"
bun scripts/build-macos-icon.ts --app-path "$app"
bun scripts/build-macos-brands.ts --app-path "$app"
if [[ -d packages/edith-ide-bridge/extension ]]; then
  mkdir -p "$app/Contents/Resources/ide-bridge-extension"
  cp -R packages/edith-ide-bridge/extension/. "$app/Contents/Resources/ide-bridge-extension/"
fi

cat > "$app/Contents/Info.plist" <<PLIST
<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>CFBundleName</key><string>Edith</string>
  <key>CFBundleDisplayName</key><string>Edith</string>
  <key>CFBundleIdentifier</key><string>computer.ani.edith.menubar</string>
  <key>CFBundleExecutable</key><string>EngramMenuBar</string>
  <key>CFBundleIconFile</key><string>AppIcon.icns</string>
  <key>CFBundlePackageType</key><string>APPL</string>
  <key>CFBundleInfoDictionaryVersion</key><string>6.0</string>
  <key>CFBundleShortVersionString</key><string>${EDITH_VERSION:-0.2.2}</string>
  <key>CFBundleVersion</key><string>${EDITH_BUILD:-6}</string>
  <key>SUFeedURL</key><string>https://engram.ani.computer/appcast.xml</string>
  <key>LSMinimumSystemVersion</key><string>14.0</string>
  <key>LSUIElement</key><true/>
  <key>NSHighResolutionCapable</key><true/>
</dict>
</plist>
PLIST
plutil -lint "$app/Contents/Info.plist"

# Signing the outer bundle signs its main executable, EngramMenuBar.
for item in "$macos/engramd" "$macos/engram-hook" "$app"; do
  codesign --force --options runtime "$timestamp" --sign "$identity" "$item"
done
codesign --verify --deep --strict "$app"

if [[ -e "$destination" || -L "$destination" ]]; then
  if [[ -L "$destination" ||
        "$(plutil -extract CFBundleIdentifier raw "$destination/Contents/Info.plist")" != computer.ani.edith.menubar ]]; then
    echo "Refusing to replace an unrelated app or link at $destination." >&2
    exit 1
  fi
  mv "$destination" "$stage/previous.app"
fi
mv "$app" "$destination"
install -m 0755 "$destination/Contents/MacOS/engramd" "$destination/Contents/MacOS/engram-hook" "$cli_dir/"
echo "Installed $destination and CLI tools in $cli_dir."
