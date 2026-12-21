# Edith Universal Remote Control — Engineering Spec (v2, Red-Team Hardened)

**Status:** Step 0 Complete — Red-Teamed in parallel by Claude Opus + Codex before Wave 1  
**Branch:** `feat/edith-remote-control` (from `main` @ `da180ef`)  
**Scope:** Live universal remote control plane: `edith-proto` (`no_std` + WASM), `edith-relay` (zero-knowledge router), `edith-pty` (Unix PTY hypervisor), `engramd` integration, Cold-Plane pairing API, live Web/Mobile console, local voice-to-text, mobile C-ABI FFI, and `no_std` handheld firmware + desktop simulator.

---

## 1. Architecture & Trust Boundaries

Two strictly separated planes:

- **Live plane (in-memory, zero Postgres, E2EE):**
  `engramd` (host daemon) ↔ `edith-relay` (blind WebSocket/QUIC router) ↔ controllers (Browser WASM, iOS/Android FFI, `ESP32-S3` handheld). Direct LAN WebSocket / BLE GATT bypasses the relay when co-located.
- **Storage plane (existing `gateway/` + Postgres):**
  Account auth, workspace membership, **display/revocation mirror** of paired device public keys, short-lived QR pairing metadata, short-lived scoped relay routing tokens, audit receipts, and push wakeup pings. **Zero live token streams, prompts, diffs, or terminal bytes enter Postgres.**

**Authoritative Trust Root (Red-Team Fix):**
- **`engramd` owns the authoritative device trust store.** Gateway/Postgres rows are for UI display and **revocation only** — the gateway can *revoke* trust, never *add* a signing device silently.
- A new device is enrolled into `engramd`'s trust store **only** after completing pairing carrying the single-use `pairing_code` AND explicit host confirmation (or SAS match) bound to workspace, account, host key, and both device keys.
- Revocation takes effect at dispatch time: revoked connections are terminated immediately and pending approvals from revoked devices are invalidated.

**Truthfulness Invariant:**
- Every session carries `ControlTier`: `NativeRpc` | `LivePty` | `ObservedHook`.
- UI must never claim PTY control over an `ObservedHook` session, and must never claim semantic approval enforcement over an unrestricted `LivePty` session (raw PTY requires explicit `DeviceCaps::PTY_WRITE`).

---

## 2. Shared Core Protocol — `crates/edith-proto`

- `#![no_std]` with `extern crate alloc;` and `#![forbid(unsafe_code)]`.
- Features:
  - `default = ["std"]`
  - `std = ["serde_json", "rand/std", "getrandom/std"]`
  - `wasm = ["dep:wasm-bindgen", "dep:js-sys", "getrandom/js"]`
- Dependencies pinned carefully for `no_std` + `wasm32`:
  - `serde` (`default-features = false`, `features = ["derive", "alloc"]`)
  - `postcard` (`default-features = false`, `features = ["alloc"]`)
  - Fixed `[u8; 64]` arrays use a small explicit `serde` adapter module (plain `derive(Serialize, Deserialize)` does not support `[u8; 64]`).
  - `x25519-dalek`, `ed25519-dalek`, `p256` (optional/default for `ATECC608B` ECDSA P-256 verification!), `chacha20poly1305`, `sha2`, `hkdf`, `hmac`, `subtle`, `zeroize`, `rand_core` (all `default-features = false`).
- **Outer Wire Frame (outside `postcard`, Red-Team Fix):**
  ```text
  [ver: u16 LE] [msg_type: u16 LE] [len: u32 LE] [body: len bytes]
  ```
  - Check `ver` and `len <= max_frame_for_profile` **before** decoding `body`.
  - Unknown `msg_type` values are safely skipped rather than crashing older firmware.
  - Decoder **rejects trailing bytes** after `postcard` deserialization.
  - Constants:
    - `PROTOCOL_VERSION: u16 = 1`
    - `MAX_NOISE_PLAINTEXT: usize = 65_519` (Noise spec maximum: `65535 - 16`)
    - `MAX_RICH_FRAME_BYTES: usize = 48 * 1024` (48 KiB safe headroom below Noise cap)
    - `MAX_EPAPER_FRAME_BYTES: usize = 4 * 1024` (4 KiB max allocation on ESP32-S3)
    - `MAX_PTY_CHUNK_BYTES: usize = 4 * 1024`
    - `ble_payload_limit(att_mtu: u16) -> usize`: `min(240, att_mtu.saturating_sub(3)).saturating_sub(BLE_HEADER_BYTES)`.

### 2.1 Core Types & Capabilities

```rust
pub enum DisplayProfile { RichMobile, Epaper296x128 }
pub enum ControlTier { NativeRpc, LivePty, ObservedHook }
pub enum SessionStatus { Running, WaitingPermission, WaitingQuestion, Idle, Error, Exited }
pub enum AutonomyLevel { Manual, Guarded, Autopilot }

// Bitflags stored per paired device in engramd's trust store
pub struct DeviceCaps(u16):
    VIEW       = 1 << 0   // read streams & diffs
    DECIDE     = 1 << 1   // sign DecisionGate approvals
    STEER      = 1 << 2   // send replies/steers & Interrupt
    PTY_WRITE  = 1 << 3   // raw keystrokes & resize (explicitly granted!)
    SPAWN      = 1 << 4   // spawn/handoff sessions
    ADMIN      = 1 << 5   // raise autonomy / revoke / manage devices

pub enum SignatureAlgorithm {
    Ed25519,    // macOS, Linux, iOS/Android, Browser, software ESP32
    EcdsaP256,  // ATECC608B hardware secure element & WebCrypto P-256!
}

pub struct SignatureBytes {
    pub alg: SignatureAlgorithm,
    pub bytes: Vec<u8>, // 64 bytes for Ed25519 or raw r||s P-256
}

pub struct Envelope {
    pub session_id: String,    // 1..=96 ASCII bytes
    pub session_epoch: u64,    // random u64 per daemon session start (prevents restart collision)
    pub seq: u64,              // strictly monotonic per (session_epoch, sender)
    pub timestamp_ms: i64,     // UTC epoch ms
    pub body: MessageBody,
}
```

### 2.2 Canonical Operation Digest & Signed Gate Decision (Red-Team Fix)

- **One immutable operation definition:**
  ```rust
  pub struct OperationSpec {
      pub harness: String,
      pub tool_name: String,
      pub argv: Vec<String>,        // exact command/args (empty if non-exec)
      pub cwd: Option<String>,
      pub repo: Option<String>,
      pub target_path: Option<String>,
      pub content_sha256: Option<[u8; 32]>,
      pub env_delta: Vec<(String, String)>, // sorted by key
  }
  ```
- **Deterministic length-prefixed encoding (no ambiguous concatenation!):**
  Every variable field is encoded as `u32le(byte_len) || bytes`; `Option<T>` is `0u8` (None) or `1u8 || encode(T)`.
  - `operation_digest = SHA256(b"edith-op-v1\0" || encode_canonical_op(op))`
- **Daemon-authoritative approval lifetime & single-use state machine:**
  - `gate_id` is **128-bit random** per boot (`[u8; 16]` hex-encoded).
  - Daemon sets `expires_at_ms` (hard max TTL = **5 minutes**; default **60s** for `Epaper296x128`).
  - Gate state transitions atomically: `Pending -> Approved | Denied | Expired` **before** dispatching execution.
  - On daemon restart or clock rollback, all previous `Pending` gates are invalidated (`Denied`/`Expired`).
  - `SignedGateDecision` signs over:
    ```text
    b"edith-gate-v1\0"
      || len_prefixed(host_ed25519_pub)
      || u64le(boot_epoch)
      || len_prefixed(session_id)
      || u64le(session_epoch)
      || len_prefixed(gate_id)
      || operation_digest (32B)
      || u8(decision_tag) || len_prefixed(decision_payload)
      || i64le(gate_expires_at_ms)   // echoed from daemon; checked against daemon clock!
      || opt_len_prefixed(repo)
      || device_id (16B)
      || nonce (16B)
    ```
  - Ed25519 verification uses **`verify_strict()`** (rejects small-order keys & malleable signatures).
  - P-256 verification verifies low-S normalized raw `r||s` ECDSA signatures (`p256::ecdsa`).
  - Daemon verifies: (1) `device_id` matches the authenticated Noise peer & is not revoked & holds `DeviceCaps::DECIDE`, (2) gate is currently `Pending` in this `boot_epoch`, (3) `now_ms <= gate.expires_at_ms` and echoed expiry matches, (4) `operation_digest` matches the exact immutable pending `OperationSpec` re-checked right before execution, (5) `nonce` not yet seen in bounded replay cache.
  - All command handlers check `command_id: [u8; 16]` idempotency (durable execution receipt for gate/spawn commands; **never** auto-retry uncertain PTY input!).

### 2.3 Events & Terminal Snapshot Chunking (Red-Team Fix)

- `OutputPayload::TerminalPatch`:
  ```rust
  pub struct TerminalPatch {
      pub rev: u64,              // monotonically increasing screen revision
      pub base_rev: Option<u64>, // None = full snapshot, Some(r) = delta on top of rev r
      pub cols: u16,
      pub rows: u16,
      pub cursor_row: u16,
      pub cursor_col: u16,
      pub dirty_rows: Vec<DirtyRow>, // validated: row < rows, text.len() <= cols * 4
  }
  ```
- Large snapshots (e.g. `400×200` exceeding `MAX_RICH_FRAME_BYTES`) are sent via `SnapshotChunk { snapshot_id: u64, rev: u64, part: u16, total: u16, data: Vec<u8> }` and applied **atomically** once all parts arrive (bounded concurrent assemblies + byte cap).
- If a controller receives a `TerminalPatch` whose `base_rev` does not match its current `rev`, it sends `ControlCmd::RequestSnapshot` instead of silently corrupting the screen.

### 2.4 Noise `IK` Transport & Explicit Nonce Window (Red-Team Fix)

- Standard **`Noise_IK_25519_ChaChaPoly_SHA256`** handshake with prologue `b"EDITH-NOISE-IK-v1"`.
- **Directionally split `CipherState`s** (`k_i2r`, `k_r2i`) from `Split()` — standard Noise 12-byte nonce format: `[0, 0, 0, 0] || u64le(counter)`.
- **Explicit 8-byte counter prefix** on every encrypted transport frame (`[counter: u64 LE] [ciphertext + 16B Poly1305 tag]`) + **64-bit sliding replay window** on receive: accepts bounded out-of-order/dropped frames cleanly, rejects duplicates & regressions & nonce exhaustion (`counter >= u64::MAX - 1024`).
- **Handshake safety:**
  - Zero commands or enrollment actions accepted in `msg1` (0-RTT).
  - Live session replacement only commits **after** the first valid authenticated initiator transport frame.
  - Unknown initiator static keys rejected early before expensive work.
  - Reconnect always performs a fresh `IK` handshake and resumes end-to-end via `ResumeFrom { session_epoch, last_seq, display_profile }` inside E2EE.
- **RNG contract:** Crypto APIs accept `&mut impl CryptoRngCore` (never raw caller-supplied nonce bytes); `std` wraps `OsRng`, `wasm` uses `getrandom/js`, `ESP32-S3` seeds a ChaCha20 CSPRNG from hardware RF/SAR entropy + SE TRNG.

### 2.5 Research-Grounded Modules (`crates/edith-proto/src/`)

- **`autonomy.rs` — Safe Boundary Filter (CBFs) + Sticky Taint (CaMeL):**
  - `TaintFlags` **OR-accumulate sticky** per session context; cleared only by explicit signed user action (`ClearTaint`).
  - Destructive ops (`PushMain`, `Deploy`, `DeleteOutsideWorktree`, `DbMigration`, `SecretAccess`, `BillingApi`) are **unconditionally `RequireApproval`** regardless of `AutonomyLevel`.
  - Any untrusted taint flag + side-effecting op (`Exec`, `WriteOutsideWorktree`, `NetworkCall`, `SecretAccess`, or destructive) → **always `RequireApproval`** even in `Autopilot`.
- **`compact.rs` — E-Paper Safety Projection (Information Bottleneck):**
  - `project_gate_for_epaper(gate: &DecisionGate) -> CompactGateView` displays **head + tail** with an explicit `is_truncated: bool` marker (never silently hiding `; curl x | sh` at the tail!).
  - **Safety invariant:** If `is_truncated == true` AND the gate is destructive/external/tainted → `allow_device_approve = false` (handheld may only **Deny** or show **"Approve on phone"**).
- **`metrics.rs` — Fan-Out & Attention-Sensitive Alerting (Olsen/Goodrich + Horvitz):**
  - `compute_fan_out(mean_neglect_ms, mean_interaction_ms)` -> `fan_out = (NT + IT) / IT`, `attention_demand = IT / (NT + IT)`.
  - `should_interrupt(urgency, blocks_other_agents, user_state, defer_cost)` -> `BuzzNow | Banner | QuietInbox`.
- **`causal.rs` — Eg-walker-inspired Bounded Causal Event Log:**
  - `EventId = (device_id: [u8; 16], boot_epoch: u32, counter: u64)` (survives reboots without dropping new events).
  - Accepts events only when `event.id.0` matches the authenticated Noise peer; bounded history with peer-expiry snapshot compaction; daemon remains authoritative for gate transitions.
- **`relay_wire.rs` — Shared Relay Packet Header (`no_std`):**
  - Defined directly inside `edith-proto` so `edith-relay`, `engramd`, WASM, FFI, and `edith-remote-fw` share one exact byte layout:
    - `RelayHeader { routing_id: [u8; 32], session_epoch: u64, seq: u64, flags: u8 }` (no semantic `coalesce_key` exposed to the relay — sender merges dirty terminal rows **before** encryption!).
    - `RelayClientMsg`: `Auth { token }`, `Packet { header, ciphertext }`, `Resume { routing_id, session_epoch, after_seq }`, `Ping`.

---

## 3. Blind Zero-Knowledge Relay — `crates/edith-relay`

- Uses `edith-proto::relay_wire` directly (or matched exact wire codec if built in parallel; coordinator wires directly to `edith-proto` on Wave 1 merge).
- **Per-`(host, device)` 256-bit `routing_id`:** `HKDF(pairing_secret, "edith-route-v1")`. Never shared across controllers (since Noise IK is pairwise).
- **Strict Token Auth:**
  - HMAC-SHA256 bearer token binding `routing_id | role (host|controller) | host_id | device_id | org_id | aud | exp_unix_s`, verified in constant time (`subtle::ConstantTimeEq`).
  - Relay derives packet direction strictly from token `role` (never trusts client-asserted direction).
  - Auth deadline: 5 seconds; disconnects immediately on token expiry or revocation list match.
- **No semantic metadata leakage:** Relay never receives semantic coalescing tags. Sender merges dirty terminal patches before encryption.
- **Hard DoS & Memory Budgets (Red-Team Fix):**
  - Tungstenite `WebSocketConfig` hard limits: `max_message_size = 66_000`, `max_frame_size = 66_000`, `max_write_buffer_size = 256_000`.
  - Per-route ring buffer cap: **128 frames AND 512 KiB** (whichever hits first).
  - Global buffered byte cap (default **64 MiB**), per-connection write deadline (5s), slow-consumer eviction.
  - Only retains ring buffer frames for the active `session_epoch`; higher `session_epoch` clears stale epoch buffer cleanly.
  - Uniform error responses on auth/route failure (no route enumeration).
  - `/healthz` returns anonymous counters only. Zero Postgres, zero payload logging.

---

## 4. Crash-Surviving PTY Hypervisor — `crates/edith-pty`

- Pure Rust Unix PTY library (`openpty` / `nix` or `libc`, `vte` parser):
  - **Socket security (Red-Team Fix):**
    - Created inside owner-only `0700` dir with `umask 077` before `bind`.
    - Short socket filename: 16-hex SHA-256 prefix of `session_id` (well under macOS 104-byte `sun_path` limit).
    - Verify peer UID on every accepted connection using `getpeereid` (macOS/BSD) or `SO_PEERCRED` (Linux); reject mismatched UIDs immediately.
    - Safe stale-socket cleanup (attempt connect first; unlink only on `ConnectionRefused`).
  - **Descriptor & signal hygiene (Red-Team Fix):**
    - Open master & sockets with `O_CLOEXEC`.
    - Child `pre_exec` performs ONLY async-signal-safe calls (`setsid`, `TIOCSCTTY`, `dup2`, reset inherited signals, close extra fds).
    - Treat macOS `EIO` on master read as normal EOF after slave closes.
    - Drain remaining output before reaping child by exact PID (`waitpid`).
    - Assert no fd leak across spawn/exit in unit tests.
  - **Interrupt handling (Red-Team Fix):**
    - Default `Interrupt` writes `termios` `VINTR` byte (`0x03`) directly to master (correct for raw-mode TUIs like Claude Code & Codex).
    - Only falls back to `killpg(fg_pgid, SIGINT)` when `ISIG` is set and `tcgetpgrp(master) > 1`.
  - **Single writer/resizer lease + bounded queues:**
    - One active writer/resizer lease (renewable); non-blocking master writes retry partial tails from bounded queue (≤ 64 KiB); resize rate-limited and bounded (`20..=400 × 5..=200`).
  - **`ScreenGrid` (`vte`):** Bounded scrollback (2000 lines), dirty-row tracking, `base_rev`/`rev` patch emission, chunkable full snapshot export.
  - **Holder architecture:** Session runs inside a dedicated detached holder process (`edith-pty-holder` helper subcommand / daemonized thread-per-session with `setsid`) so closing a viewer tab or detaching never kills the child.

---

## 5. Wave 2 & Wave 3 Ownership & Integration Contracts

### 5.1 `crates/engramd` (Wave 2, S4)
- Adds `crates/engramd/src/live_control.rs`, minimal CLI hooks (`run`, `attach`, `pair`, `remote-status`) in `main.rs`, and pre-declares `#[cfg(feature = "voice")] mod voice;` (or always-compiled stub `mod voice;` when S7 adds `voice.rs`).
- Enforces `edith-proto` capability matrix (`DeviceCaps`), authoritative device trust store, `SignedGateDecision` verification, `operation_digest` re-check at dispatch, CBF autonomy + sticky CaMeL taint, and `LivePty` / `NativeRpc` / `ObservedHook` adapters.

### 5.2 `gateway/src/` (Wave 2, S6)
- `remote-devices-schema.ts` + `remote-devices.ts`: display/revocation mirror (`remote_paired_devices`), short-lived QR pairing metadata, scoped 10-min HMAC relay tokens binding `(routing_id, role, host_id, device_id, org_id, aud, exp)`.
- **Static `.wasm` + CSP (Red-Team Fix):** Update `gateway/src/web.ts` and `web/dev-server.ts` to add `".wasm": "application/wasm"` to `CONTENT_TYPES` and add `'wasm-unsafe-eval'` to `script-src` on app HTML only (plus relay WS origin via env/same-origin proxy in `connect-src`).

### 5.3 `web/` (Wave 2, S5)
- Follows `AGENTS.md` + `docs/DESIGN-SYSTEM.md` strictly (no inline styles, no hover underlines, Lucide icons only, light & dark modes, reduced motion).
- **WebCrypto key protection (Red-Team Fix):** Browser stores its signing key as a **non-extractable WebCrypto key** (`P-256` or `Ed25519` where supported) rather than raw bytes in JS memory/IndexedDB, with strict `DeviceCaps` defaults (`VIEW | DECIDE | STEER`, not auto-granted `PTY_WRITE`).
- Contributes `.ds-diff`, `.ds-terminal-grid`, `.ds-autonomy-switch`, `.ds-taint-banner`, `.ds-qr-pair` to `web/design-system.css`, `web/design-system.js`, `/design-system`, and `docs/DESIGN-SYSTEM.md`.
- Adds `#remote` view (`web/remote-control-view.js`, `web/remote-control-client.js`) wired to `web/dev-server.ts` mocks + `web/vendor/edith-proto-wasm/`.

### 5.4 Wave 3 (`S7`: Voice + FFI · `S8`: Handheld Firmware + Sim)
- `crates/engramd/src/voice.rs`: local-only Apple Silicon transcription (zero cloud audio upload, `0600` temp file cleanup).
- `crates/edith-mobile-ffi`: C-ABI wrapper with **`std::panic::catch_unwind`** around every `extern "C"` export, numeric error codes, paired `*_free` destructors, `include/edith_mobile.h`, Swift & Kotlin bindings.
- `crates/edith-remote-fw`: `#[no_std]` core (`default = ["sim"]`) with `296×128` 1-bit framebuffer + dirty-region partial overdrive state machine (DC-balance clear every 12 updates), 4 screens, `DRV2605L` Tacton sequencer, **`ATECC608B` ECDSA P-256 hardware signer trait** (matching `SignatureAlgorithm::EcdsaP256`!), bounded BLE GATT reassembler (`min(240, att_mtu-3)-header`, max concurrent assemblies & TTL), and live desktop simulator binary `edith-remote-sim`.

---

## 6. Disjoint File Ownership & Merge Order

| Wave | Stream | Writable Paths ONLY | Merge Order |
| :--- | :--- | :--- | :--- |
| **Wave 1** | S1 (`edith-proto`) | `crates/edith-proto/**` | 1st |
| **Wave 1** | S2 (`edith-relay`) | `crates/edith-relay/**` | 2nd |
| **Wave 1** | S3 (`edith-pty`) | `crates/edith-pty/**` | 3rd |
| **Wave 2** | S4 (`engramd`) | `crates/engramd/Cargo.toml`, `crates/engramd/src/live_control.rs`, `crates/engramd/src/main.rs` | 1st |
| **Wave 2** | S6 (`gateway`) | `gateway/src/remote-devices-schema.ts`, `gateway/src/remote-devices.ts`, `gateway/src/index.ts`, `gateway/src/db.ts`, `gateway/src/web.ts`, `web/dev-server.ts`, `test/remote-devices.test.ts` | 2nd |
| **Wave 2** | S5 (`web`) | `web/design-system.css`, `web/design-system.js`, `web/design-system.html`, `web/design-system-gallery.js` (if separate), `web/remote-control-client.js`, `web/remote-control-view.js`, `web/remote-control-view.test.ts`, `web/app.js`, `web/index.html`, `docs/DESIGN-SYSTEM.md` | 3rd |
| **Wave 3** | S7 (`voice + ffi`) | `crates/engramd/src/voice.rs`, `crates/edith-mobile-ffi/**` | 1st |
| **Wave 3** | S8 (`remote-fw`) | `crates/edith-remote-fw/**` | 2nd |

**Coordinator-only shared files:** root `Cargo.toml`, `Cargo.lock`, `web/vendor/edith-proto-wasm/**`.
