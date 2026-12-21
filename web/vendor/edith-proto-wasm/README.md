# edith-proto

Shared implementation of the remote control specification, §2. The protocol
uses `core` and `alloc`. Bare-metal callers supply an allocator and a
`CryptoRngCore`. On hosted targets Cargo also builds the `cdylib` required
by wasm-pack, so the host links the standard allocator and panic runtime
even with the library's default features disabled.

The temporary `[workspace]` table isolates the crate until it joins the root
workspace. Remove that table when adding the member at the root.

## Interoperability

- Each decrypted frame contains an eight-byte little-endian header followed
  by one postcard `Envelope`. The profile limit applies to the declared body
  length. Tags 1 through 7 mean Event, Control, PairingOffer, ResumeFrom, Ack,
  Ping and Pong, in that order. The codec checks the outer tag against the
  inner discriminant. A well-framed unknown tag yields `Ok(None)`.
- BLE budgets reserve eight bytes for a 32-bit fragment group ID and two
  16-bit fields for part index and count. The relay's separate 49-byte
  header and message tags are documented in [relay_wire.rs](src/relay_wire.rs).
- Operation lists carry a little-endian u32 **byte length** of the encoded
  entries. Each string has its own byte length. Argument order is significant.
  Environment keys sort by UTF-8 bytes. Duplicate keys are invalid for gates.
  Gate tags 0, 1 and 2 mean Approve, Deny and Reply. Only Reply has a payload.
  Gate IDs are signed as 32 ASCII hex digits.
- Spawn messages allow 256 arguments and 128 sorted environment entries.
  Snapshot parts are zero-based, with at most 1,024 parts. Reserve envelope
  overhead when choosing the data budget. Keep one bounded assembler per
  session epoch and stream. Discard stale revisions and request a full
  snapshot on a base revision mismatch.
- The handheld projection budgets 96 UTF-8 bytes. Truncated executable and
  taint-clearing summaries also require approval on a larger device.
  Alert routing uses 0–100 urgency and defer-cost scores. The policy and
  zero-interaction convention are described in [metrics.rs](src/metrics.rs).

## Host and controller

[The public API test](tests/round_trip.rs) demonstrates an authenticated
resume and signed gate through the relay codec. Start a fresh IK handshake
on reconnect. Keep the previous host connection until `NoiseResponder::confirm`
authenticates an initiator transport frame. Treat relay fields as routing
metadata. Use the decrypted envelope for application sequencing.

The daemon owns paired device grants, command receipts, writer leases and
pending gates. Check the authenticated peer, current revocation status, tier,
capabilities and command ID under the dispatch lock. Keep one `ReplayCache`
per boot and call `observe_clock` on host clock observations, including gate
issuance. Rotate the boot epoch and invalidate outstanding gates on rollback.
Use the immutable operation at dispatch. Execute only on a successful
`GateState::Approved` transition. Never retry an uncertain PTY write.

## Browser

`WasmNoiseInitiator` generates a controller key or imports an existing X25519
secret. Use `start` with the paired host's X25519 public key, then `finish`
with the host response. Binary transport methods exchange `Uint8Array` values.
`decode_envelope_json` returns JSON `null` for a skipped type. Integers beyond
JavaScript's safe range use decimal strings in JSON.

`WasmGateDecision` uses the original authenticated plaintext frame and the
pinned host Ed25519 identity. Sign `signing_bytes()` via a non-extractable
WebCrypto key. Pass the raw 64-byte signature to `finish` for decision JSON.
Use SHA-256 with ECDSA P-256. The binding normalizes high-S signatures before
transmission. The host rejects high-S wire signatures.

## Local checks from the repository root

```sh
cargo test --manifest-path crates/edith-proto/Cargo.toml
cargo check --manifest-path crates/edith-proto/Cargo.toml --no-default-features
wasm-pack build crates/edith-proto --target web --out-dir /tmp/edith-proto-wasm-check -- --no-default-features --features wasm
node crates/edith-proto/tests/wasm.mjs /tmp/edith-proto-wasm-check
```
