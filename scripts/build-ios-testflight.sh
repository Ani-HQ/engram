#!/usr/bin/env bash
# Build, archive, export, and optionally upload Edith for iOS to TestFlight.
# Set APP_STORE_CONNECT_API_KEY_PATH, APP_STORE_CONNECT_API_KEY_ID, and
# APP_STORE_CONNECT_ISSUER_ID when passing --upload.
set -euo pipefail

CALLER_PWD="$PWD"
REPO_ROOT="$(cd "$(dirname "$0")/.." && pwd)"
APP_DIR="$REPO_ROOT/apps/edith-ios"
PROJECT_YML="$APP_DIR/project.yml"
EXPORT_OPTIONS_PLIST="$REPO_ROOT/packaging/ios/ExportOptions.plist"
EXPECTED_BUNDLE_ID="computer.ani.edith.ios"
EXPECTED_TEAM_ID="3ST4L4QFU7"

usage() {
  cat <<'USAGE'
Usage: scripts/build-ios-testflight.sh [options]
  --dry-run                Print the build/export/upload plan without running xcodebuild.
  --build-number <N>       Override CURRENT_PROJECT_VERSION for the archive.
  --marketing-version <V>  Override MARKETING_VERSION for the archive.
  --output-dir <DIR>       Directory for Edith.xcarchive and exported IPA (default: dist/ios).
  --upload                 Upload the exported IPA to App Store Connect / TestFlight.
  -h, --help               Show this help text.

Required env vars when --upload is set (not required for --dry-run):
  APP_STORE_CONNECT_API_KEY_PATH  Path to AuthKey_<KEY_ID>.p8 file
  APP_STORE_CONNECT_API_KEY_ID    App Store Connect API Key ID
  APP_STORE_CONNECT_ISSUER_ID     App Store Connect Issuer ID
USAGE
}

DRY_RUN=false
UPLOAD=false
BUILD_NUMBER=""
MARKETING_VERSION=""
OUTPUT_DIR="dist/ios"

while (($#)); do
  case "$1" in
    --dry-run)
      DRY_RUN=true
      ;;
    --upload)
      UPLOAD=true
      ;;
    --build-number)
      if [[ -z "${2:-}" || "$2" == -* ]]; then
        echo "Error: --build-number requires a value." >&2
        exit 2
      fi
      BUILD_NUMBER="$2"
      shift
      ;;
    --marketing-version)
      if [[ -z "${2:-}" || "$2" == -* ]]; then
        echo "Error: --marketing-version requires a value." >&2
        exit 2
      fi
      MARKETING_VERSION="$2"
      shift
      ;;
    --output-dir)
      if [[ -z "${2:-}" || "$2" == -* ]]; then
        echo "Error: --output-dir requires a value." >&2
        exit 2
      fi
      OUTPUT_DIR="$2"
      shift
      ;;
    -h|--help)
      usage
      exit 0
      ;;
    *)
      echo "Error: unknown argument: $1" >&2
      usage >&2
      exit 2
      ;;
  esac
  shift
done

if [[ -n "$BUILD_NUMBER" && ! "$BUILD_NUMBER" =~ ^[0-9]+(\.[0-9]+)*$ ]]; then
  echo "Error: invalid --build-number '$BUILD_NUMBER' (expected digits, optionally dot-separated)." >&2
  exit 2
fi

if [[ -n "$MARKETING_VERSION" && ! "$MARKETING_VERSION" =~ ^[0-9]+(\.[0-9]+){0,2}$ ]]; then
  echo "Error: invalid --marketing-version '$MARKETING_VERSION' (expected semver like 1.0 or 1.2.3)." >&2
  exit 2
fi

if [[ "$OUTPUT_DIR" != /* ]]; then
  OUTPUT_DIR="$CALLER_PWD/$OUTPUT_DIR"
fi
OUTPUT_DIR="${OUTPUT_DIR%/}"
ARCHIVE_PATH="$OUTPUT_DIR/Edith.xcarchive"
EXPORT_DIR="$OUTPUT_DIR/export"

if [[ ! -f "$PROJECT_YML" ]]; then
  echo "Error: missing iOS project spec at $PROJECT_YML" >&2
  exit 1
fi

if ! grep -Fq "PRODUCT_BUNDLE_IDENTIFIER: $EXPECTED_BUNDLE_ID" "$PROJECT_YML"; then
  echo "Error: expected bundle ID '$EXPECTED_BUNDLE_ID' not found in $PROJECT_YML" >&2
  exit 1
fi

if ! grep -Fq "DEVELOPMENT_TEAM: \"$EXPECTED_TEAM_ID\"" "$PROJECT_YML" \
  && ! grep -Fq "DEVELOPMENT_TEAM: $EXPECTED_TEAM_ID" "$PROJECT_YML"; then
  echo "Error: expected team ID '$EXPECTED_TEAM_ID' not found in $PROJECT_YML" >&2
  exit 1
fi

if [[ ! -f "$EXPORT_OPTIONS_PLIST" ]]; then
  echo "Error: missing ExportOptions plist at $EXPORT_OPTIONS_PLIST" >&2
  exit 1
fi

if ! grep -Fq "<string>$EXPECTED_TEAM_ID</string>" "$EXPORT_OPTIONS_PLIST"; then
  echo "Error: expected team ID '$EXPECTED_TEAM_ID' not found in $EXPORT_OPTIONS_PLIST" >&2
  exit 1
fi

ARCHIVE_CMD=(
  xcodebuild archive
  -project "$APP_DIR/Edith.xcodeproj"
  -scheme Edith
  -destination "generic/platform=iOS"
  -configuration Release
  -archivePath "$ARCHIVE_PATH"
)

if [[ -n "$BUILD_NUMBER" ]]; then
  ARCHIVE_CMD+=("CURRENT_PROJECT_VERSION=$BUILD_NUMBER")
fi

if [[ -n "$MARKETING_VERSION" ]]; then
  ARCHIVE_CMD+=("MARKETING_VERSION=$MARKETING_VERSION")
fi

EXPORT_CMD=(
  xcodebuild -exportArchive
  -archivePath "$ARCHIVE_PATH"
  -exportOptionsPlist "$EXPORT_OPTIONS_PLIST"
  -exportPath "$EXPORT_DIR"
)

if $DRY_RUN; then
  echo "Dry run: Edith iOS TestFlight build"
  echo "  Bundle ID:     $EXPECTED_BUNDLE_ID"
  echo "  Team ID:       $EXPECTED_TEAM_ID"
  echo "  Export plist:  $EXPORT_OPTIONS_PLIST"
  echo "  Output dir:    $OUTPUT_DIR"
  echo "  Archive path:  $ARCHIVE_PATH"
  echo "  Export dir:    $EXPORT_DIR"
  [[ -n "$MARKETING_VERSION" ]] && echo "  Marketing ver: $MARKETING_VERSION"
  [[ -n "$BUILD_NUMBER" ]] && echo "  Build number:  $BUILD_NUMBER"
  echo "Plan:"
  echo "  1. (cd apps/edith-ios && xcodegen generate)  # if xcodegen is installed"
  echo "  2. ${ARCHIVE_CMD[*]}"
  echo "  3. ${EXPORT_CMD[*]}"
  if $UPLOAD; then
    echo "  4. xcrun altool --upload-app --type ios --file \"$EXPORT_DIR/<App>.ipa\" --apiKey \"\$APP_STORE_CONNECT_API_KEY_ID\" --apiIssuer \"\$APP_STORE_CONNECT_ISSUER_ID\""
  else
    echo "  4. Skip upload (pass --upload with APP_STORE_CONNECT_API_KEY_PATH, APP_STORE_CONNECT_API_KEY_ID, APP_STORE_CONNECT_ISSUER_ID)"
  fi
  exit 0
fi

# Fail fast before archiving if --upload is requested without App Store Connect credentials.
if $UPLOAD; then
  missing=()
  [[ -z "${APP_STORE_CONNECT_API_KEY_PATH:-}" ]] && missing+=("APP_STORE_CONNECT_API_KEY_PATH")
  [[ -z "${APP_STORE_CONNECT_API_KEY_ID:-}" ]] && missing+=("APP_STORE_CONNECT_API_KEY_ID")
  [[ -z "${APP_STORE_CONNECT_ISSUER_ID:-}" ]] && missing+=("APP_STORE_CONNECT_ISSUER_ID")
  if ((${#missing[@]} > 0)); then
    echo "Error: --upload requires missing environment variable(s): ${missing[*]}" >&2
    exit 1
  fi
  if [[ ! -f "$APP_STORE_CONNECT_API_KEY_PATH" ]]; then
    echo "Error: APP_STORE_CONNECT_API_KEY_PATH does not exist: $APP_STORE_CONNECT_API_KEY_PATH" >&2
    exit 1
  fi
  ARCHIVE_CMD+=(
    -allowProvisioningUpdates
    -authenticationKeyPath "$APP_STORE_CONNECT_API_KEY_PATH"
    -authenticationKeyID "$APP_STORE_CONNECT_API_KEY_ID"
    -authenticationKeyIssuerID "$APP_STORE_CONNECT_ISSUER_ID"
  )
  EXPORT_CMD+=(
    -allowProvisioningUpdates
    -authenticationKeyPath "$APP_STORE_CONNECT_API_KEY_PATH"
    -authenticationKeyID "$APP_STORE_CONNECT_API_KEY_ID"
    -authenticationKeyIssuerID "$APP_STORE_CONNECT_ISSUER_ID"
  )
fi

if [[ ! -d "$APP_DIR/Frameworks/EdithMobileFFI.xcframework" ]]; then
  echo "Error: missing $APP_DIR/Frameworks/EdithMobileFFI.xcframework — run ./scripts/build-ios-ffi.sh first." >&2
  exit 1
fi

if command -v xcodegen >/dev/null 2>&1; then
  echo "== Generating Xcode project with xcodegen"
  (cd "$APP_DIR" && xcodegen generate)
elif [[ ! -d "$APP_DIR/Edith.xcodeproj" ]]; then
  echo "Error: xcodegen is not installed and $APP_DIR/Edith.xcodeproj is missing." >&2
  exit 1
else
  echo "== xcodegen not installed; reusing existing $APP_DIR/Edith.xcodeproj"
fi

mkdir -p "$OUTPUT_DIR"
rm -rf "$ARCHIVE_PATH" "$EXPORT_DIR"

echo "== Archiving Edith ($EXPECTED_BUNDLE_ID, team $EXPECTED_TEAM_ID)"
"${ARCHIVE_CMD[@]}"

echo "== Exporting IPA using $EXPORT_OPTIONS_PLIST"
"${EXPORT_CMD[@]}"

IPA_PATH="$(find "$EXPORT_DIR" -maxdepth 1 -type f -name '*.ipa' | head -n 1 || true)"
if [[ -z "$IPA_PATH" ]]; then
  echo "Error: no .ipa produced in $EXPORT_DIR" >&2
  exit 1
fi
echo "Exported $IPA_PATH ($(wc -c < "$IPA_PATH" | tr -d ' ') bytes)"

if $UPLOAD; then
  echo "== Uploading IPA to App Store Connect / TestFlight"
  KEY_ABS="$(cd "$(dirname "$APP_STORE_CONNECT_API_KEY_PATH")" && pwd)/$(basename "$APP_STORE_CONNECT_API_KEY_PATH")"
  KEY_DIR="$(mktemp -d)"
  trap 'rm -rf "$KEY_DIR"' EXIT
  ln -s "$KEY_ABS" "$KEY_DIR/AuthKey_${APP_STORE_CONNECT_API_KEY_ID}.p8"
  API_PRIVATE_KEYS_DIR="$KEY_DIR" xcrun altool --upload-app \
    --type ios \
    --file "$IPA_PATH" \
    --apiKey "$APP_STORE_CONNECT_API_KEY_ID" \
    --apiIssuer "$APP_STORE_CONNECT_ISSUER_ID"
  echo "Upload submitted to App Store Connect."
fi
