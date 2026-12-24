# Edith for iOS

Edith is an iOS 17 SwiftUI controller. The app uses the checked-in Rust protocol through the static `EdithMobileFFI` XCFramework. The Xcode project, native asset catalog and libraries are generated locally.

## Build and test

Install Xcode, XcodeGen and Rust with the `aarch64-apple-ios` and `aarch64-apple-ios-sim` targets. From the repository root, run

```sh
./scripts/build-ios-ffi.sh
cd apps/edith-ios
xcodegen generate
xcodebuild test -project Edith.xcodeproj -scheme Edith \
  -destination 'platform=iOS Simulator,id=29FC0611-F0BB-4EF0-BDC9-54AE029B4465'
```

For an arm64 simulator-only build, use `./scripts/build-ios-ffi.sh --sim-only`. Regenerate the project after adding files. XcodeGen runs `prepare-assets.sh` to package the local Edith mark, app icon and Lucide artwork. Simulator signing uses Xcode defaults.

## Connect

1. Choose **Pair a Mac**. Check the gateway address before entering credentials. The default is `https://engram.ani.computer`.
2. Use the same human account and workspace as your Mac. Request a sign-in link, then copy it from Mail and paste it into the secure field. An existing gateway session value also works.
3. Choose **Pair Phone** in the Mac menu bar. Enter the one-time code on your phone and choose **Confirm & Connect** on the Mac.
4. Switch Macs, revoke a device, enable notifications or change the appearance in Settings.

The gateway handles sign-in, pairing, short-lived routing tokens and workspace attention requests. The client tries `/api/execution-attention` and recognizes the current gateway’s `/api/attention` mount after a GET returns 404. It preserves native option IDs, choices and operation digests. Decision submissions never retry automatically.

The relay uses a separate Noise IK connection pinned to the paired host. Each pairing has its own Keychain identity. The hub confirms the connection with authenticated traffic. An idle connection can have zero sessions. The Mac controls which sessions appear and which commands it accepts. A terminal needs an explicit PTY write grant for input. The current menu-bar pairing grants view, decide and steer.

When the Mac changes this iPhone's grants, the app picks them up on the open connection (from the host's session descriptors and catalog, or from the gateway's device list on refresh) without re-pairing. With Terminal keyboard granted, the terminal shows a key pad and a composer that submits each line with Enter; the phone also fits the Mac terminal to its screen unless a terminal on the Mac controls the size. With Start sessions granted, **New session** starts an installed agent in a repository on the Mac through the reserved `edith-host` channel. Spawn requests are never retried automatically.

Hold the microphone to dictate, release to edit and tap Send to submit. If on-device speech recognition is unavailable, type instead. Alerts use local notifications for requests received while the app can run. This project has no APNs registration or background delivery service.
