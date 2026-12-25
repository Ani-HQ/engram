#!/usr/bin/env bash
# Build a native catalog from the checked-in design system. No network assets.
set -euo pipefail
cd "$(dirname "$0")"
web=../../web
catalog=.build/Assets.xcassets
mkdir -p "$catalog/AppIcon.appiconset"
mkdir -p "$catalog/engram-mark.imageset"
cp "$web/brand/engram-mark.png" "$catalog/engram-mark.imageset/"
cat > "$catalog/engram-mark.imageset/Contents.json" <<'JSON'
{"images":[{"idiom":"universal","filename":"engram-mark.png","scale":"1x"}],"info":{"author":"xcode","version":1}}
JSON
echo '{"info":{"author":"xcode","version":1}}' > "$catalog/Contents.json"
sips -z 1024 1024 "$web/brand/engram-512-maskable.png" --out "$catalog/AppIcon.appiconset/AppIcon.png" >/dev/null
cat > "$catalog/AppIcon.appiconset/Contents.json" <<'JSON'
{"images":[{"idiom":"universal","platform":"ios","size":"1024x1024","filename":"AppIcon.png"}],"info":{"author":"xcode","version":1}}
JSON
for icon in arrow-down arrow-up bell brain check chevron-down chevron-right circle-alert circle-check circle-x cloud command copy external-link eye file-text inbox info link lock mic plus settings-2 shield-check square terminal triangle-alert user x; do
    dest="$catalog/$icon.imageset"
    mkdir -p "$dest"
    sed 's/stroke="currentColor"/stroke="black"/' "$web/vendor/lucide/$icon.svg" > "$dest/icon.svg"
    cat > "$dest/Contents.json" <<'JSON'
{"images":[{"idiom":"universal","filename":"icon.svg"}],"info":{"author":"xcode","version":1},"properties":{"preserves-vector-representation":true,"template-rendering-intent":"template"}}
JSON
done
bun ../../scripts/build-ios-brands.ts "$catalog"

# Resolve the shared CSS palette at generation time. No web engine is
# needed at runtime. The iOS accent is specified separately in Theme.swift.
components() {
    [[ $1 =~ ^[0-9a-fA-F]{6}$ ]] || { echo "Expected an RGB token" >&2; return 1; }
    printf '{"color-space":"srgb","components":{"red":"0x%s","green":"0x%s","blue":"0x%s","alpha":"1.0"}}' \
        "${1:0:2}" "${1:2:2}" "${1:4:2}"
}
for token in paper surface surface-sunken ink muted line success warning danger accent-ink; do
    dest="$catalog/ds-$token.colorset"
    mkdir -p "$dest"
    read -r dark light < <(awk -v name="--ds-$token:" -v light="html[data-theme='light']" '
        $2 == "{" { selector = $1 }
        $1 == name { rgb[selector] = substr($2, 2, 6) }
        END { print rgb[":root"], rgb[light] }
    ' "$web/design-system.css")
    day=$(components "$light")
    night=$(components "$dark")
    cat > "$dest/Contents.json" <<JSON
{"info":{"author":"xcode","version":1},"colors":[
    {"idiom":"universal","color":$day},
    {"idiom":"universal","appearances":[{"appearance":"luminosity","value":"dark"}],"color":$night}
]}
JSON
done
