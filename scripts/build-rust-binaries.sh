#!/usr/bin/env bash
# Build release Rust binaries (engramd, engram-hook) and native FFI library (engram_core_ffi).
set -euo pipefail
cd "$(dirname "$0")/.."

cargo build --release --workspace
ls -lh target/release/engramd target/release/engram-hook target/release/libengram_core_ffi.* 2>/dev/null || true
