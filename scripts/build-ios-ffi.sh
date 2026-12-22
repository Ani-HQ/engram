#!/usr/bin/env bash
set -euo pipefail

cd "$(dirname "$0")/.."
app="$PWD/apps/edith-ios"
export CARGO_TARGET_DIR="$app/.build/cargo"
export IPHONEOS_DEPLOYMENT_TARGET=17.0

targets=(aarch64-apple-ios-sim)
if [[ $# == 0 ]]; then
    targets+=(aarch64-apple-ios)
elif [[ $# != 1 || $1 != --sim-only ]]; then
    echo "Usage: $0 [--sim-only]" >&2
    exit 2
fi

mkdir -p "$app/.build" "$app/Frameworks"
stage="$(mktemp -d "$app/.build/ffi.XXXXXX")"
trap 'rm -rf "$stage"' EXIT
mkdir "$stage/Headers"
cp crates/edith-mobile-ffi/include/edith_mobile.h "$stage/Headers/"
cat > "$stage/Headers/module.modulemap" <<'MODULE'
module EdithMobileFFI {
    header "edith_mobile.h"
    export *
}
MODULE

libraries=()
for target in "${targets[@]}"; do
    cargo build --locked --release --package edith-mobile-ffi --target "$target"
    libraries+=(-library "$CARGO_TARGET_DIR/$target/release/libedith_mobile_ffi.a" -headers "$stage/Headers")
done

# Leave the last working framework in place until every slice is ready.
name=EdithMobileFFI.xcframework
xcodebuild -create-xcframework "${libraries[@]}" -output "$stage/$name"
if [[ -e "$app/Frameworks/$name" ]]; then
    mv "$app/Frameworks/$name" "$stage/previous"
fi
mv "$stage/$name" "$app/Frameworks/$name"
echo "Built $app/Frameworks/$name"
