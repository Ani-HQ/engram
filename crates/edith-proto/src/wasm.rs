//! Browser bindings. Binary transport methods use Uint8Array. Hex helpers
//! operate on the complete framed plaintext, including the outer header.

use alloc::{
    string::{String, ToString},
    vec::Vec,
};
use core::fmt::Display;
use rand_core::OsRng;
use wasm_bindgen::prelude::*;
use zeroize::Zeroizing;

use crate::{
    AgentEvent, DisplayProfile, Envelope, GateContext, HEADER_BYTES, MessageBody, NoiseInitiator,
    OperationSpec, PublicKey, SignatureAlgorithm, SignedGateDecision, StaticSecret, Transport,
    canonical_gate_signing_bytes, compute_fan_out, compute_operation_digest, decode_envelope,
    derive_routing_id, encode_envelope, generate_static_secret, max_frame_for_profile,
    normalize_p256_signature, snapshot::{SnapshotAssembler, MAX_SNAPSHOT_PARTS}, types::SnapshotChunk,
};

fn error(message: impl Display) -> JsValue {
    js_sys::Error::new(&message.to_string()).into()
}

fn profile(name: Option<String>) -> Result<DisplayProfile, JsValue> {
    match name.as_deref() {
        Some("RichMobile") | None => Ok(DisplayProfile::RichMobile),
        Some("Epaper296x128") => Ok(DisplayProfile::Epaper296x128),
        _ => Err(error("unknown display profile")),
    }
}

fn parse<T: serde::de::DeserializeOwned>(input: &str) -> Result<T, JsValue> {
    // Allow JSON byte arrays and escaped UTF-8, while bounding input to the
    // browser-facing API independently of the binary frame checks.
    if input.len() > 8 * crate::MAX_RICH_FRAME_BYTES {
        return Err(error("oversized JSON input"));
    }
    serde_json::from_str(input).map_err(|_| error("invalid protocol JSON"))
}

fn read_frame(frame_hex: &str, profile: DisplayProfile) -> Result<Option<Envelope>, JsValue> {
    if frame_hex.len() > 2 * (HEADER_BYTES + max_frame_for_profile(profile)) {
        return Err(error("frame too large"));
    }
    let frame = hex::decode(frame_hex).map_err(|_| error("invalid hex frame"))?;
    decode_envelope(&frame, profile).map_err(error)
}

#[wasm_bindgen]
pub fn derive_routing_id_hex(pairing_secret_hex: &str) -> Result<String, JsValue> {
    let mut secret = Zeroizing::new([0; 32]);
    hex::decode_to_slice(pairing_secret_hex, secret.as_mut())
        .map_err(|_| error("expected 32-byte pairing secret in hex"))?;
    Ok(hex::encode(derive_routing_id(&secret)))
}

#[wasm_bindgen]
pub fn compute_op_digest_hex(operation_json: &str) -> Result<String, JsValue> {
    let op: OperationSpec = parse(operation_json)?;
    Ok(hex::encode(compute_operation_digest(&op)))
}

/// Optional display profile is RichMobile or Epaper296x128.
#[wasm_bindgen]
pub fn encode_envelope_hex(
    envelope_json: &str,
    display_profile: Option<String>,
) -> Result<String, JsValue> {
    let envelope: Envelope = parse(envelope_json)?;
    encode_envelope(&envelope, profile(display_profile)?)
        .map(hex::encode)
        .map_err(error)
}

/// An unknown message type returns the JSON literal null.
#[wasm_bindgen]
pub fn decode_envelope_json(
    frame_hex: &str,
    display_profile: Option<String>,
) -> Result<String, JsValue> {
    let envelope = read_frame(frame_hex, profile(display_profile)?)?;
    serde_json::to_string(&envelope).map_err(error)
}

fn js_safe_u64(val: f64, label: &str) -> Result<u64, JsValue> {
    if !val.is_finite() || val < 0.0 || val.fract() != 0.0 || val > 9_007_199_254_740_991.0 {
        return Err(error(alloc::format!("{label} must be a non-negative safe integer")));
    }
    Ok(val as u64)
}

#[wasm_bindgen]
pub fn compute_fan_out_json(
    mean_neglect_ms: f64,
    mean_interaction_ms: f64,
) -> Result<String, JsValue> {
    let neglect = js_safe_u64(mean_neglect_ms, "mean_neglect_ms")?;
    let interaction = js_safe_u64(mean_interaction_ms, "mean_interaction_ms")?;
    serde_json::to_string(&compute_fan_out(neglect, interaction)).map_err(error)
}

/// Keep the paired X25519 key in this object across reconnects. Signing
/// keys remain in WebCrypto. Call free() when the device disconnects.
#[wasm_bindgen]
pub struct WasmNoiseInitiator {
    local: StaticSecret,
    pending: Option<NoiseInitiator>,
    transport: Option<Transport>,
}

#[wasm_bindgen]
impl WasmNoiseInitiator {
    /// Generate a local static key for a new pairing.
    #[wasm_bindgen(constructor)]
    pub fn new() -> Result<Self, JsValue> {
        Ok(Self {
            local: generate_static_secret(&mut OsRng).map_err(error)?,
            pending: None,
            transport: None,
        })
    }

    /// Import an existing controller's X25519 static secret, never a nonce.
    pub fn from_static_secret(secret: &[u8]) -> Result<Self, JsValue> {
        let bytes = Zeroizing::new(
            <[u8; 32]>::try_from(secret).map_err(|_| error("invalid X25519 secret length"))?,
        );
        Ok(Self {
            local: StaticSecret::from(*bytes),
            pending: None,
            transport: None,
        })
    }

    pub fn static_public_key(&self) -> Vec<u8> {
        PublicKey::from(&self.local).as_bytes().to_vec()
    }

    /// Returns the empty-payload IK message 1 for the pinned host.
    pub fn start(&mut self, host_public: &[u8]) -> Result<Vec<u8>, JsValue> {
        let host = host_public
            .try_into()
            .map_err(|_| error("invalid X25519 public key length"))?;
        let (handshake, first) =
            NoiseInitiator::start(&self.local, host, &mut OsRng).map_err(error)?;
        self.pending = Some(handshake);
        Ok(first)
    }

    /// After authenticating message 2, send a first encrypted transport
    /// frame (e.g. ResumeFrom) to let the host commit the live session.
    pub fn finish(&mut self, response: &[u8]) -> Result<(), JsValue> {
        let pending = self
            .pending
            .take()
            .ok_or_else(|| error("no pending handshake"))?;
        self.transport = Some(pending.finish(response).map_err(error)?);
        Ok(())
    }

    pub fn encrypt(&mut self, plaintext: &[u8]) -> Result<Vec<u8>, JsValue> {
        self.transport
            .as_mut()
            .ok_or_else(|| error("handshake incomplete"))?
            .encrypt(plaintext)
            .map_err(error)
    }

    pub fn decrypt(&mut self, frame: &[u8]) -> Result<Vec<u8>, JsValue> {
        self.transport
            .as_mut()
            .ok_or_else(|| error("handshake incomplete"))?
            .decrypt(frame)
            .map_err(error)
    }
}

/// Prepare a single WebCrypto signature from an authenticated gate frame.
/// The caller supplies the pinned Ed25519 host identity from pairing.
#[wasm_bindgen]
pub struct WasmGateDecision {
    decision: SignedGateDecision,
    bytes: Vec<u8>,
}

#[wasm_bindgen]
impl WasmGateDecision {
    #[wasm_bindgen(constructor)]
    pub fn new(
        frame_hex: &str,
        host_public: &[u8],
        device_id: &[u8],
        decision_json: &str,
        algorithm: &str,
    ) -> Result<Self, JsValue> {
        let Some(Envelope {
            session_id,
            session_epoch,
            body: MessageBody::Event(AgentEvent::DecisionGate(gate)),
            ..
        }) = read_frame(frame_hex, DisplayProfile::RichMobile)?
        else {
            return Err(error("expected decision gate"));
        };
        let alg = match algorithm {
            "Ed25519" => SignatureAlgorithm::Ed25519,
            "EcdsaP256" => SignatureAlgorithm::EcdsaP256,
            _ => return Err(error("unknown signature algorithm")),
        };
        let ctx = GateContext {
            host_ed25519_pub: host_public
                .try_into()
                .map_err(|_| error("expected 32-byte host identity"))?,
            session_id: &session_id,
            session_epoch,
            boot_epoch: gate.boot_epoch,
        };
        let device_id = device_id
            .try_into()
            .map_err(|_| error("expected 16-byte device ID"))?;
        let decision = gate
            .new_decision(parse(decision_json)?, device_id, alg, &mut OsRng)
            .map_err(error)?;
        let bytes = canonical_gate_signing_bytes(&ctx, &decision);
        Ok(Self { decision, bytes })
    }

    pub fn signing_bytes(&self) -> Vec<u8> {
        self.bytes.clone()
    }

    /// Consume the challenge and return SignedGateDecision JSON for Decide
    /// or ClearTaint. WebCrypto ECDSA must use SHA-256 and raw r || s.
    pub fn finish(mut self, signature: &[u8]) -> Result<String, JsValue> {
        if signature.len() != 64 {
            return Err(error("expected 64-byte signature"));
        }
        match self.decision.signature.alg {
            SignatureAlgorithm::Ed25519 => self.decision.signature.bytes = signature.to_vec(),
            SignatureAlgorithm::EcdsaP256 => {
                self.decision.signature = normalize_p256_signature(signature).map_err(error)?
            }
        }
        serde_json::to_string(&self.decision).map_err(error)
    }
}

/// Bounded multi-chunk terminal snapshot assembler for browser consoles.
/// Feed each decoded `SnapshotChunk` as JSON; returns `TerminalPatch` JSON once complete.
#[wasm_bindgen]
pub struct WasmSnapshotAssembler {
    inner: SnapshotAssembler,
}

#[wasm_bindgen]
impl WasmSnapshotAssembler {
    #[wasm_bindgen(constructor)]
    pub fn new(max_concurrent: Option<usize>, max_bytes: Option<usize>) -> Self {
        let concurrent = max_concurrent.unwrap_or(4).clamp(1, 16);
        let bytes = max_bytes.unwrap_or(2 * 1024 * 1024).clamp(1024, 8 * 1024 * 1024);
        Self {
            inner: SnapshotAssembler::new(concurrent, bytes),
        }
    }

    pub fn push_chunk_json(&mut self, chunk_json: &str) -> Result<Option<String>, JsValue> {
        let chunk: SnapshotChunk = parse(chunk_json)?;
        if chunk.total > MAX_SNAPSHOT_PARTS {
            return Err(error("snapshot part count exceeds protocol limit"));
        }
        match self.inner.push(chunk).map_err(error)? {
            Some(patch) => Ok(Some(serde_json::to_string(&patch).map_err(error)?)),
            None => Ok(None),
        }
    }

    pub fn discard(&mut self, snapshot_id_str: &str) -> Result<(), JsValue> {
        let id = snapshot_id_str
            .trim()
            .parse::<u64>()
            .map_err(|_| error("invalid snapshot_id"))?;
        self.inner.discard(id);
        Ok(())
    }

    pub fn clear(&mut self) {
        self.inner = SnapshotAssembler::new(4, 2 * 1024 * 1024);
    }
}
