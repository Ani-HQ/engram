#!/usr/bin/env bash
# Build signed/notarized Edith macOS DMG release assets and emit Sparkle 2 appcast.xml.
# Reuses packaging/macos/build-dmg.sh with BUILD_RELEASE_ASSETS=1.
set -euo pipefail

CALLER_PWD="$PWD"
REPO_ROOT="$(cd "$(dirname "$0")/.." && pwd)"
BUILD_DMG_SCRIPT="$REPO_ROOT/packaging/macos/build-dmg.sh"
APPCAST_SCRIPT="$REPO_ROOT/packaging/macos/generate-appcast.ts"

usage() {
  cat <<'USAGE'
Usage: scripts/release-macos-dmg.sh [options]
  --dry-run             Print the build and appcast plan without executing builds.
  --version <V>         Marketing version (CFBundleShortVersionString). Default: read from build-dmg.sh.
  --build <N>           Build number (CFBundleVersion). Default: read from build-dmg.sh.
  --dmg-url <HTTPS_URL> Public HTTPS download URL for the DMG (required).
  --output-dir <DIR>    Output directory for .dmg, .tar.gz, SHA256SUMS.txt, and appcast.xml (default: dist/macos).
  --min-os <VERSION>    Minimum macOS version for appcast.xml (default: 14.0).
  --notes <TEXT>        Optional release notes for appcast.xml.
  --ed-signature <SIG>  Optional Sparkle EdDSA signature (or SPARKLE_ED_SIGNATURE env).
  -h, --help            Show this help text.

Optional signing/notarization env vars (passed through to packaging/macos/build-dmg.sh):
  APPLE_SIGNING_IDENTITY
  APPLE_NOTARY_PROFILE  (or APPLE_NOTARY_KEY, APPLE_NOTARY_KEY_ID, APPLE_NOTARY_ISSUER)
  SPARKLE_ED_SIGNATURE
USAGE
}

extract_plist_default() {
  local key="$1"
  local fallback="$2"
  local val
  val="$(sed -n "s/.*<key>${key}<\/key><string>\([^<]*\)<\/string>.*/\1/p" "$BUILD_DMG_SCRIPT" | head -n 1 || true)"
  if [[ "$val" =~ ^\$\{[A-Za-z_][A-Za-z0-9_]*:-([^}]+)\}$ ]]; then
    printf '%s' "${BASH_REMATCH[1]}"
  elif [[ -n "$val" && "$val" != *'$'* ]]; then
    printf '%s' "$val"
  else
    printf '%s' "$fallback"
  fi
}

DRY_RUN=false
SKIP_BUILD=false
VERSION=""
BUILD=""
DMG_URL=""
OUTPUT_DIR="dist/macos"
MIN_OS="14.0"
NOTES=""
ED_SIGNATURE="${SPARKLE_ED_SIGNATURE:-}"

while (($#)); do
  case "$1" in
    --dry-run)
      DRY_RUN=true
      ;;
    --skip-build)
      SKIP_BUILD=true
      ;;
    --version)
      if [[ -z "${2:-}" || "$2" == -* ]]; then
        echo "Error: --version requires a value." >&2
        exit 2
      fi
      VERSION="$2"
      shift
      ;;
    --build)
      if [[ -z "${2:-}" || "$2" == -* ]]; then
        echo "Error: --build requires a value." >&2
        exit 2
      fi
      BUILD="$2"
      shift
      ;;
    --dmg-url)
      if [[ -z "${2:-}" || "$2" == -* ]]; then
        echo "Error: --dmg-url requires a value." >&2
        exit 2
      fi
      DMG_URL="$2"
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
    --min-os)
      if [[ -z "${2:-}" || "$2" == -* ]]; then
        echo "Error: --min-os requires a value." >&2
        exit 2
      fi
      MIN_OS="$2"
      shift
      ;;
    --notes)
      if [[ -z "${2:-}" ]]; then
        echo "Error: --notes requires a value." >&2
        exit 2
      fi
      NOTES="$2"
      shift
      ;;
    --ed-signature)
      if [[ -z "${2:-}" || "$2" == -* ]]; then
        echo "Error: --ed-signature requires a value." >&2
        exit 2
      fi
      ED_SIGNATURE="$2"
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

if [[ -z "$DMG_URL" ]]; then
  echo "Error: --dmg-url is required." >&2
  usage >&2
  exit 2
fi

if [[ "$DMG_URL" != https://* ]]; then
  echo "Error: --dmg-url must start with https:// (got '$DMG_URL')." >&2
  exit 2
fi

if [[ -z "$VERSION" ]]; then
  VERSION="$(extract_plist_default "CFBundleShortVersionString" "0.2.1")"
fi

if [[ -z "$BUILD" ]]; then
  BUILD="$(extract_plist_default "CFBundleVersion" "5")"
fi

if [[ "$OUTPUT_DIR" != /* ]]; then
  OUTPUT_DIR="$CALLER_PWD/$OUTPUT_DIR"
fi
OUTPUT_DIR="${OUTPUT_DIR%/}"

URL_PATH="${DMG_URL%%\?*}"
URL_PATH="${URL_PATH%%#*}"
URL_BASE="$(basename "$URL_PATH")"
if [[ "$URL_BASE" == *.dmg ]]; then
  DMG_NAME="$URL_BASE"
else
  DMG_NAME="Edith-macOS-arm64.dmg"
fi

DMG_PATH="$OUTPUT_DIR/$DMG_NAME"
APPCAST_PATH="$OUTPUT_DIR/appcast.xml"

APPCAST_CMD=(
  bun "$APPCAST_SCRIPT"
  --version "$VERSION"
  --build "$BUILD"
  --dmg-url "$DMG_URL"
  --dmg-path "$DMG_PATH"
  --output "$APPCAST_PATH"
  --min-os "$MIN_OS"
)

if [[ -n "$NOTES" ]]; then
  APPCAST_CMD+=(--notes "$NOTES")
fi

if $DRY_RUN; then
  echo "Dry run: Edith macOS DMG + Sparkle 2 appcast release"
  echo "  Version:       $VERSION ($BUILD)"
  echo "  Min macOS:     $MIN_OS"
  echo "  DMG URL:       $DMG_URL"
  echo "  Output dir:    $OUTPUT_DIR"
  echo "  DMG path:      $DMG_PATH"
  echo "  Tarball path:  $OUTPUT_DIR/engram-darwin-aarch64.tar.gz"
  echo "  Checksums:     $OUTPUT_DIR/SHA256SUMS.txt"
  echo "  Appcast path:  $APPCAST_PATH"
  echo "  Signing ID:    ${APPLE_SIGNING_IDENTITY:+configured}${APPLE_SIGNING_IDENTITY:-unset (unsigned)}"
  echo "  EdDSA sig:     ${ED_SIGNATURE:+configured}${ED_SIGNATURE:-unset (omitted)}"
  echo "Plan:"
  if $SKIP_BUILD; then
    echo "  1. (skipped) reuse existing DMG at \"$DMG_PATH\""
  else
    echo "  1. EDITH_VERSION=\"$VERSION\" EDITH_BUILD=\"$BUILD\" BUILD_RELEASE_ASSETS=1 bash packaging/macos/build-dmg.sh \"$DMG_PATH\""
  fi
  if [[ -n "$ED_SIGNATURE" ]]; then
    echo "  2. ${APPCAST_CMD[*]} --ed-signature <redacted>"
  else
    echo "  2. ${APPCAST_CMD[*]}"
  fi
  exit 0
fi

mkdir -p "$OUTPUT_DIR"

if ! $SKIP_BUILD; then
  echo "== Building Edith DMG, tarball, and SHA256SUMS.txt"
  EDITH_VERSION="$VERSION" EDITH_BUILD="$BUILD" BUILD_RELEASE_ASSETS=1 bash "$BUILD_DMG_SCRIPT" "$DMG_PATH"
fi

if [[ -n "$ED_SIGNATURE" ]]; then
  APPCAST_CMD+=(--ed-signature "$ED_SIGNATURE")
fi

echo "== Generating Sparkle 2 appcast.xml"
"${APPCAST_CMD[@]}"

echo "Release assets ready in $OUTPUT_DIR:"
echo "  - $DMG_PATH"
echo "  - $OUTPUT_DIR/engram-darwin-aarch64.tar.gz"
echo "  - $OUTPUT_DIR/SHA256SUMS.txt"
echo "  - $APPCAST_PATH"
