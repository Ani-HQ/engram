# Edith Distribution & Release Guide

Operator guide for shipping Edith on iOS (TestFlight), macOS (signed/notarized
DMG + Sparkle 2 `appcast.xml`), remote SSH hosts, and headless cloud hosts.

Do not commit signing identities, `.p8` API keys, notarization passwords, or
Sparkle private keys to this repository.

## 1. iOS TestFlight Archive & Upload

The iOS target uses:

- Bundle ID: `computer.ani.edith.ios`
- Apple Developer Team ID: `3ST4L4QFU7`
- Export options: `packaging/ios/ExportOptions.plist` (`method: app-store-connect`,
  `destination: export`, `signingStyle: automatic`, `uploadSymbols: true`,
  `manageAppVersionAndBuildNumber: false`)

Build the Rust XCFramework first when protocol/FFI sources change:

```bash
./scripts/build-ios-ffi.sh
```

Preview the archive/export/upload plan without invoking `xcodebuild`:

```bash
scripts/build-ios-testflight.sh --dry-run --marketing-version 1.0 --build-number 1
```

Archive and export an `.ipa` locally:

```bash
scripts/build-ios-testflight.sh \
  --marketing-version 1.0 \
  --build-number 1 \
  --output-dir dist/ios
```

### App Store Connect Upload

Set these three environment variables (never hardcoded):

| Variable | Purpose |
| --- | --- |
| `APP_STORE_CONNECT_API_KEY_PATH` | Path to your `AuthKey_<KEY_ID>.p8` private key file. |
| `APP_STORE_CONNECT_API_KEY_ID` | App Store Connect API Key ID. |
| `APP_STORE_CONNECT_ISSUER_ID` | App Store Connect Issuer ID. |

Then pass `--upload`:

```bash
export APP_STORE_CONNECT_API_KEY_PATH=/path/to/AuthKey_XXXXXXXXXX.p8
export APP_STORE_CONNECT_API_KEY_ID=XXXXXXXXXX
export APP_STORE_CONNECT_ISSUER_ID=00000000-0000-0000-0000-000000000000

scripts/build-ios-testflight.sh \
  --marketing-version 1.0 \
  --build-number 1 \
  --output-dir dist/ios \
  --upload
```

If any required variable is missing, the script exits before starting the
archive.

## 2. macOS Signed/Notarized DMG & Sparkle 2 `appcast.xml`

`scripts/release-macos-dmg.sh` wraps `packaging/macos/build-dmg.sh` with
`BUILD_RELEASE_ASSETS=1` to emit:

- `<output-dir>/<dmg-name>.dmg`
- `<output-dir>/engram-darwin-aarch64.tar.gz`
- `<output-dir>/SHA256SUMS.txt`
- `<output-dir>/appcast.xml` (Sparkle 2 RSS feed via `packaging/macos/generate-appcast.ts`)

### Signing & Notarization Environment Variables

| Variable | Purpose |
| --- | --- |
| `APPLE_SIGNING_IDENTITY` | Developer ID Application identity for signing `engramd`, `engram-hook`, `EngramMenuBar`, `Edith.app`, and the `.dmg`. |
| `APPLE_NOTARY_PROFILE` | `xcrun notarytool store-credentials` Keychain profile name. |
| `APPLE_NOTARY_KEY` | Alternative to profile: path to App Store Connect notarization `.p8` key. |
| `APPLE_NOTARY_KEY_ID` | API Key ID paired with `APPLE_NOTARY_KEY`. |
| `APPLE_NOTARY_ISSUER` | Issuer ID paired with `APPLE_NOTARY_KEY`. |
| `SPARKLE_ED_SIGNATURE` | Optional EdDSA signature for the `.dmg` (`sparkle:edSignature` in `appcast.xml`). |

### Commands

Preview without building:

```bash
scripts/release-macos-dmg.sh \
  --dry-run \
  --dmg-url https://engram.ani.computer/downloads/Edith.dmg
```

Build, sign, notarize, and staple the DMG first, then sign the final stapled DMG with Sparkle's `sign_update` and emit `appcast.xml` with `--skip-build`:

```bash
export APPLE_SIGNING_IDENTITY="Developer ID Application: <Name> (3ST4L4QFU7)"
export APPLE_NOTARY_PROFILE="<keychain-profile>"

scripts/release-macos-dmg.sh \
  --version 0.2.1 \
  --build 5 \
  --dmg-url https://engram.ani.computer/downloads/Edith.dmg \
  --output-dir dist/macos \
  --notes "Release notes summary"

# Compute EdDSA signature over the final stapled DMG, then regenerate appcast.xml:
export SPARKLE_ED_SIGNATURE="<eddsa-signature-of-final-stapled-dmg>"
scripts/release-macos-dmg.sh \
  --skip-build \
  --version 0.2.1 \
  --build 5 \
  --dmg-url https://engram.ani.computer/downloads/Edith.dmg \
  --output-dir dist/macos \
  --notes "Release notes summary"
```

> Built-in update checker: `Edith.app` ships a zero-dependency Sparkle 2 appcast update checker (`apps/engram-menubar/Sources/EngramMenuBar/AppUpdateChecker.swift`) that reads `SUFeedURL` from `Info.plist` (`https://engram.ani.computer/appcast.xml`). Both `packaging/macos/build-dmg.sh` and `scripts/build-macos-app.sh` embed `SUFeedURL` and default to `EDITH_VERSION=0.2.2` / `EDITH_BUILD=6`.

### Gateway Distribution Redirects

The gateway exposes two `GET`/`HEAD` `302` redirect routes with `Cache-Control: no-store`:

| Route | Env Override | Default Target |
| --- | --- | --- |
| `/download/macos` | `EDITH_MACOS_DMG_URL` | `https://github.com/Ani-HQ/engram/releases/latest/download/Edith-macOS-arm64.dmg` |
| `/appcast.xml` | `EDITH_MACOS_APPCAST_URL` | `https://github.com/Ani-HQ/engram/releases/latest/download/appcast.xml` |

Both resolvers (`resolveMacosDownloadUrl` and `resolveMacosAppcastUrl` in `gateway/src/config.ts`) allow only credential-free `https://` URLs and fall back to the default GitHub Releases latest URL otherwise.

You can also regenerate `appcast.xml` standalone from an existing DMG:

```bash
bun packaging/macos/generate-appcast.ts \
  --version 0.2.2 \
  --build 6 \
  --dmg-url https://github.com/Ani-HQ/engram/releases/latest/download/Edith-macOS-arm64.dmg \
  --dmg-path dist/macos/Edith.dmg \
  --output dist/macos/appcast.xml
```

`generate-appcast.ts` requires an `https://` URL, computes byte length and
SHA-256 directly from `--dmg-path`, and XML-escapes every interpolated field.

## 3. Zero-Tailscale SSH Host Bootstrap

Add a Linux or macOS devbox without opening inbound ports or installing
Tailscale. The host runs `engramd host-serve` and maintains an outbound
Noise-IK encrypted bridge through `edith-relay`.

Using the shell helper:

```bash
scripts/edith-host-add.sh --dry-run <user@host> --label box-1 --relay wss://<relay-host>/ws
scripts/edith-host-add.sh <user@host> --label box-1 --relay wss://<relay-host>/ws
```

Using `engramd` directly:

```bash
engramd host-bootstrap <user@host> --label box-1 --relay wss://<relay-host>/ws --dry-run
engramd host-bootstrap <user@host> --label box-1 --relay wss://<relay-host>/ws
```

Both validate `<user@host>`, `--label`, and `--relay` (`wss://` or `https://`
only) without shell interpolation. Pair a phone or web client afterward via:

```bash
engramd pair --label "box-1" --qr-ascii
```

## 4. Cloud Computer Runner Contract & Manual Docker Fallback

The gateway fleet registry (`/api/remote/hosts`) checks two optional
environment variables:

| Variable | Purpose |
| --- | --- |
| `ENGRAM_CLOUD_HOST_RUNNER_URL` | Optional `https://` base URL of an external cloud-host runner service. When unset, no VM provisioning is claimed. |
| `ENGRAM_CLOUD_HOST_RUNNER_TOKEN` | Optional bearer token sent to the runner on provisioning/lifecycle calls. |

### Provisioning the Cloud Computer Runner

To deploy the Cloud Computer runner service and wire it to the gateway, run:

```bash
deploy/deploy-cloud-runner.sh
```

Once deployed, set `ENGRAM_CLOUD_HOST_RUNNER_URL` (and `ENGRAM_CLOUD_HOST_RUNNER_TOKEN`) on the gateway so `POST /api/remote/hosts` provisions managed Cloud Computers instead of falling back to manual Docker commands.

### Behavior When Runner Is Configured

When `ENGRAM_CLOUD_HOST_RUNNER_URL` is set, `POST /api/remote/hosts` (with
`provider: "cloudrun"`) calls the runner's `POST /hosts` endpoint with bearer
authentication (if `ENGRAM_CLOUD_HOST_RUNNER_TOKEN` is set) and persists the
returned lifecycle status (`error` on non-2xx or network failures).

### Manual Docker Fallback (Runner Unset)

When `ENGRAM_CLOUD_HOST_RUNNER_URL` is unset, the gateway truthfully records
`status: "stopped"` and returns `provisioningMode: "manual_docker"` (or
`"manual_ssh"` for `ssh_host`/`mac`/`linux`) with instructions to run the
container directly from `Dockerfile.host`:

```bash
docker build -f Dockerfile.host -t edith-host .

docker volume create edith-host-data
docker run -d \
  --name edith-host \
  --restart unless-stopped \
  -v edith-host-data:/home/edith/.local/share/engram \
  -e EDITH_HOST_KIND=cloud \
  -e ENGRAMD_RELAY_URL=wss://<relay-host>/ws \
  edith-host
```

See [CLOUD-HOST.md](CLOUD-HOST.md) for `engramd host-serve` flags, environment
variables, `/healthz`, and security boundaries.
