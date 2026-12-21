//! Canonical approval transcripts and single-use host-side gate verification.
//! The wire codec and its enum discriminants are independent of these bytes.

use alloc::{collections::BTreeMap, string::String, vec::Vec};
use core::fmt;
use ed25519_dalek::{self as ed25519, Signer, Verifier};
use p256::ecdsa;
use rand_core::CryptoRngCore;
use sha2::{Digest, Sha256};

use crate::types::{
    DecisionGate, DeviceCaps, GateDecision, GateKind, OperationSpec, SignatureAlgorithm,
    SignatureBytes, SignedGateDecision, TaintFlags,
};

pub const MAX_GATE_TTL_MS: i64 = 5 * 60_000;
pub const EPAPER_GATE_TTL_MS: i64 = 60_000;

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum GateError {
    InvalidContext,
    InvalidOperation,
    InvalidLifetime,
    RandomnessUnavailable,
    Unauthorized,
    NotPending,
    Expired,
    ClockRollback,
    GateMismatch,
    OperationMismatch,
    InvalidSignature,
    Replay,
    CacheFull,
}

impl fmt::Display for GateError {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.write_str(match self {
            Self::InvalidContext => "invalid gate host or session",
            Self::InvalidOperation => "duplicate environment key",
            Self::InvalidLifetime => "invalid gate lifetime",
            Self::RandomnessUnavailable => "secure randomness unavailable",
            Self::Unauthorized => "device is not authorized to decide this gate",
            Self::NotPending => "gate is no longer pending",
            Self::Expired => "gate has expired",
            Self::ClockRollback => "clock rollback invalidated pending gates",
            Self::GateMismatch => "gate identifier or expiry mismatch",
            Self::OperationMismatch => "pending operation changed",
            Self::InvalidSignature => "invalid gate signature",
            Self::Replay => "gate nonce already used",
            Self::CacheFull => "gate replay cache is full",
        })
    }
}

impl core::error::Error for GateError {}

fn byte_len(len: usize) -> [u8; 4] {
    // All decoded fields are bounded by the profile limit, well below 2^32.
    u32::try_from(len)
        .expect("field exceeds protocol length")
        .to_le_bytes()
}

fn field(out: &mut Vec<u8>, bytes: &[u8]) {
    out.extend_from_slice(&byte_len(bytes.len()));
    out.extend_from_slice(bytes);
}

fn optional(out: &mut Vec<u8>, text: Option<&str>) {
    out.push(u8::from(text.is_some()));
    if let Some(text) = text {
        field(out, text.as_bytes());
    }
}

// Lists carry their encoded byte length, including every inner string prefix.
fn list(out: &mut Vec<u8>, encode: impl FnOnce(&mut Vec<u8>)) {
    let start = out.len();
    out.extend_from_slice(&[0; 4]);
    encode(out);
    let len = byte_len(out.len() - start - 4);
    out[start..start + 4].copy_from_slice(&len);
}

/// Hash the exact UTF-8 arguments in execution order. Environment keys are
/// sorted by UTF-8 bytes on a separate index, preserving the supplied operation.
pub fn compute_operation_digest(op: &OperationSpec) -> [u8; 32] {
    digest_and_check_keys(op).0
}

fn checked_digest(op: &OperationSpec) -> Result<[u8; 32], GateError> {
    let (digest, unique) = digest_and_check_keys(op);
    unique.then_some(digest).ok_or(GateError::InvalidOperation)
}

fn digest_and_check_keys(op: &OperationSpec) -> ([u8; 32], bool) {
    let mut out = Vec::from(&b"edith-op-v1\0"[..]);
    field(&mut out, op.harness.as_bytes());
    field(&mut out, op.tool_name.as_bytes());
    list(&mut out, |out| {
        for arg in &op.argv {
            field(out, arg.as_bytes());
        }
    });
    optional(&mut out, op.cwd.as_deref());
    optional(&mut out, op.repo.as_deref());
    optional(&mut out, op.target_path.as_deref());
    out.push(u8::from(op.content_sha256.is_some()));
    if let Some(content) = &op.content_sha256 {
        out.extend_from_slice(content);
    }
    let mut env: Vec<_> = op.env_delta.iter().collect();
    env.sort_by(|a, b| a.0.cmp(&b.0));
    let unique = env.windows(2).all(|pair| pair[0].0 != pair[1].0);
    list(&mut out, |out| {
        for (key, value) in env {
            field(out, key.as_bytes());
            field(out, value.as_bytes());
        }
    });
    (Sha256::digest(out).into(), unique)
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct GateContext<'a> {
    pub host_ed25519_pub: &'a [u8; 32],
    pub boot_epoch: u64,
    pub session_id: &'a str,
    pub session_epoch: u64,
}

fn random_id(rng: &mut impl CryptoRngCore) -> Result<[u8; 16], GateError> {
    let mut bytes = [0; 16];
    rng.try_fill_bytes(&mut bytes)
        .map_err(|_| GateError::RandomnessUnavailable)?;
    Ok(bytes)
}

/// Prepare a signature from the full operation when the controller has it.
/// See [`DecisionGate::new_decision`] for the compact controller path.
pub fn new_gate_decision(
    gate_id: &str,
    operation: &OperationSpec,
    decision: GateDecision,
    gate_expires_at_ms: i64,
    device_id: [u8; 16],
    alg: SignatureAlgorithm,
    rng: &mut impl CryptoRngCore,
) -> Result<SignedGateDecision, GateError> {
    Ok(SignedGateDecision {
        gate_id: gate_id.into(),
        operation_digest: checked_digest(operation)?,
        decision,
        gate_expires_at_ms,
        repo: operation.repo.clone(),
        device_id,
        nonce: random_id(rng)?,
        signature: SignatureBytes {
            alg,
            bytes: Vec::new(),
        },
    })
}

impl DecisionGate {
    /// Prepare for a software, WebCrypto or hardware signature. Sign
    /// [`canonical_gate_signing_bytes`] with this gate's boot epoch and the
    /// enclosing session. Fill the empty signature bytes before transmitting.
    pub fn new_decision(
        &self,
        decision: GateDecision,
        device_id: [u8; 16],
        alg: SignatureAlgorithm,
        rng: &mut impl CryptoRngCore,
    ) -> Result<SignedGateDecision, GateError> {
        Ok(SignedGateDecision {
            gate_id: self.gate_id.clone(),
            operation_digest: self.operation_digest,
            decision,
            gate_expires_at_ms: self.expires_at_ms,
            repo: self.repo.clone(),
            device_id,
            nonce: random_id(rng)?,
            signature: SignatureBytes {
                alg,
                bytes: Vec::new(),
            },
        })
    }
}

/// The signature itself is excluded. Tags 0 and 1 have an empty payload,
/// and tag 2 carries an exact UTF-8 reply, including any whitespace.
pub fn canonical_gate_signing_bytes(ctx: &GateContext<'_>, d: &SignedGateDecision) -> Vec<u8> {
    let mut out = Vec::from(&b"edith-gate-v1\0"[..]);
    field(&mut out, ctx.host_ed25519_pub);
    out.extend_from_slice(&ctx.boot_epoch.to_le_bytes());
    field(&mut out, ctx.session_id.as_bytes());
    out.extend_from_slice(&ctx.session_epoch.to_le_bytes());
    field(&mut out, d.gate_id.as_bytes());
    out.extend_from_slice(&d.operation_digest);
    let (tag, payload): (u8, &[u8]) = match &d.decision {
        GateDecision::Approve => (0, &[]),
        GateDecision::Deny => (1, &[]),
        GateDecision::Reply(text) => (2, text.as_bytes()),
    };
    out.push(tag);
    field(&mut out, payload);
    out.extend_from_slice(&d.gate_expires_at_ms.to_le_bytes());
    optional(&mut out, d.repo.as_deref());
    out.extend_from_slice(&d.device_id);
    out.extend_from_slice(&d.nonce);
    out
}

pub fn sign_ed25519(key: &ed25519::SigningKey, message: &[u8]) -> SignatureBytes {
    SignatureBytes {
        alg: SignatureAlgorithm::Ed25519,
        bytes: key.sign(message).to_bytes().to_vec(),
    }
}

pub fn verify_ed25519(
    key: &ed25519::VerifyingKey,
    message: &[u8],
    signature: &SignatureBytes,
) -> Result<(), GateError> {
    if signature.alg != SignatureAlgorithm::Ed25519 {
        return Err(GateError::InvalidSignature);
    }
    let sig = ed25519::Signature::from_slice(&signature.bytes)
        .map_err(|_| GateError::InvalidSignature)?;
    key.verify_strict(message, &sig)
        .map_err(|_| GateError::InvalidSignature)
}

fn low_s(sig: ecdsa::Signature) -> SignatureBytes {
    SignatureBytes {
        alg: SignatureAlgorithm::EcdsaP256,
        bytes: sig.normalize_s().unwrap_or(sig).to_bytes().to_vec(),
    }
}

pub fn sign_p256(key: &ecdsa::SigningKey, message: &[u8]) -> SignatureBytes {
    low_s(key.sign(message))
}

/// Convert raw r||s from an external signer to canonical wire form before sending.
pub fn normalize_p256_signature(raw: &[u8]) -> Result<SignatureBytes, GateError> {
    ecdsa::Signature::from_slice(raw)
        .map(low_s)
        .map_err(|_| GateError::InvalidSignature)
}

pub fn verify_p256(
    key: &ecdsa::VerifyingKey,
    message: &[u8],
    signature: &SignatureBytes,
) -> Result<(), GateError> {
    let sig =
        ecdsa::Signature::from_slice(&signature.bytes).map_err(|_| GateError::InvalidSignature)?;
    if signature.alg != SignatureAlgorithm::EcdsaP256 || sig.normalize_s().is_some() {
        return Err(GateError::InvalidSignature);
    }
    key.verify(message, &sig)
        .map_err(|_| GateError::InvalidSignature)
}

/// One cache per daemon boot. Never evict live entries under load. On clock
/// rollback, invalidate pending gates and rotate the boot epoch before resetting.
pub struct ReplayCache {
    entries: BTreeMap<([u8; 16], [u8; 16]), i64>,
    capacity: usize,
    last_now_ms: i64,
    rolled_back: bool,
}

impl ReplayCache {
    pub fn new(capacity: usize) -> Self {
        Self {
            entries: BTreeMap::new(),
            capacity,
            last_now_ms: i64::MIN,
            rolled_back: false,
        }
    }

    pub fn observe_clock(&mut self, now_ms: i64) -> Result<(), GateError> {
        self.rolled_back |= now_ms < self.last_now_ms;
        if self.rolled_back {
            return Err(GateError::ClockRollback);
        }
        self.last_now_ms = now_ms;
        Ok(())
    }

    /// Call only after successful authentication. Expiry is inclusive.
    pub fn check_and_insert(
        &mut self,
        device_id: [u8; 16],
        nonce: [u8; 16],
        expires_at_ms: i64,
        now_ms: i64,
    ) -> Result<(), GateError> {
        self.observe_clock(now_ms)?;
        if now_ms > expires_at_ms {
            return Err(GateError::Expired);
        }
        if expires_at_ms.saturating_sub(now_ms) > MAX_GATE_TTL_MS {
            return Err(GateError::InvalidLifetime);
        }
        self.entries.retain(|_, expiry| *expiry >= now_ms);
        let key = (device_id, nonce);
        if self.entries.contains_key(&key) {
            return Err(GateError::Replay);
        }
        if self.entries.len() >= self.capacity {
            return Err(GateError::CacheFull);
        }
        self.entries.insert(key, expires_at_ms);
        Ok(())
    }
}

#[derive(Clone, Copy)]
pub enum DeviceVerifyingKey<'a> {
    Ed25519(&'a ed25519::VerifyingKey),
    EcdsaP256(&'a ecdsa::VerifyingKey),
}

/// Supplied by the host at dispatch from the authenticated Noise peer and
/// current trust store. None of these fields comes from the signed decision.
#[derive(Clone, Copy)]
pub struct GateAuthority<'a> {
    pub context: GateContext<'a>,
    pub device_id: [u8; 16],
    pub caps: DeviceCaps,
    pub revoked: bool,
    pub key: DeviceVerifyingKey<'a>,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum GateState {
    Pending,
    Approved,
    Denied,
    Replied,
    Expired,
}

/// Host-only state. Keep exactly one instance under the daemon's dispatch lock.
pub struct IssuedGate {
    host_ed25519_pub: [u8; 32],
    boot_epoch: u64,
    session_id: String,
    session_epoch: u64,
    gate_id: String,
    operation_digest: [u8; 32],
    repo: Option<String>,
    issued_at_ms: i64,
    expires_at_ms: i64,
    state: GateState,
    clear_taint_approved: bool,
}

impl IssuedGate {
    /// Use [`EPAPER_GATE_TTL_MS`] for the default handheld lifetime.
    pub fn issue(
        ctx: &GateContext<'_>,
        operation: &OperationSpec,
        now_ms: i64,
        ttl_ms: i64,
        rng: &mut impl CryptoRngCore,
    ) -> Result<Self, GateError> {
        if !(1..=96).contains(&ctx.session_id.len()) || !ctx.session_id.is_ascii() {
            return Err(GateError::InvalidContext);
        }
        if !(1..=MAX_GATE_TTL_MS).contains(&ttl_ms) {
            return Err(GateError::InvalidLifetime);
        }
        let expires_at_ms = now_ms
            .checked_add(ttl_ms)
            .ok_or(GateError::InvalidLifetime)?;
        Ok(Self {
            host_ed25519_pub: *ctx.host_ed25519_pub,
            boot_epoch: ctx.boot_epoch,
            session_id: ctx.session_id.into(),
            session_epoch: ctx.session_epoch,
            gate_id: hex::encode(random_id(rng)?),
            operation_digest: checked_digest(operation)?,
            repo: operation.repo.clone(),
            issued_at_ms: now_ms,
            expires_at_ms,
            state: GateState::Pending,
            clear_taint_approved: false,
        })
    }

    pub fn context(&self) -> GateContext<'_> {
        GateContext {
            host_ed25519_pub: &self.host_ed25519_pub,
            boot_epoch: self.boot_epoch,
            session_id: &self.session_id,
            session_epoch: self.session_epoch,
        }
    }

    /// Build the controller's view from the same immutable operation and expiry.
    pub fn to_decision_gate(
        &self,
        kind: GateKind,
        summary: String,
        taint: TaintFlags,
    ) -> DecisionGate {
        DecisionGate {
            gate_id: self.gate_id.clone(),
            boot_epoch: self.boot_epoch,
            operation_digest: self.operation_digest,
            expires_at_ms: self.expires_at_ms,
            repo: self.repo.clone(),
            kind,
            summary,
            taint,
        }
    }

    pub fn gate_id(&self) -> &str {
        &self.gate_id
    }
    pub fn operation_digest(&self) -> [u8; 32] {
        self.operation_digest
    }
    pub fn expires_at_ms(&self) -> i64 {
        self.expires_at_ms
    }
    pub fn state(&self) -> GateState {
        self.state
    }

    pub(crate) fn take_clear_taint_approval(&mut self) -> bool {
        core::mem::take(&mut self.clear_taint_approved)
    }

    /// Dispatch only on a successful transition. A reply never approves an
    /// operation. The host supplies the exact operation about to be executed.
    pub fn verify_and_resolve(
        &mut self,
        authority: &GateAuthority<'_>,
        operation: &OperationSpec,
        d: &SignedGateDecision,
        now_ms: i64,
        replay: &mut ReplayCache,
    ) -> Result<GateState, GateError> {
        if self.state != GateState::Pending {
            return Err(GateError::NotPending);
        }
        let ctx = &authority.context;
        // A rollback even on the first check invalidates this entire boot.
        replay.last_now_ms = replay.last_now_ms.max(self.issued_at_ms);
        if replay.observe_clock(now_ms).is_err() {
            self.state = GateState::Expired;
            return Err(GateError::ClockRollback);
        }
        if now_ms > self.expires_at_ms || self.boot_epoch != ctx.boot_epoch {
            self.state = GateState::Expired;
            return Err(GateError::Expired);
        }
        if self.context() != *ctx {
            return Err(GateError::InvalidContext);
        }
        if authority.revoked
            || authority.device_id != d.device_id
            || !authority.caps.contains(DeviceCaps::DECIDE)
        {
            return Err(GateError::Unauthorized);
        }
        if self.gate_id != d.gate_id || self.expires_at_ms != d.gate_expires_at_ms {
            return Err(GateError::GateMismatch);
        }
        if self.operation_digest != d.operation_digest
            || operation.repo != d.repo
            || checked_digest(operation)? != self.operation_digest
        {
            return Err(GateError::OperationMismatch);
        }
        let bytes = canonical_gate_signing_bytes(ctx, d);
        match authority.key {
            DeviceVerifyingKey::Ed25519(key) => verify_ed25519(key, &bytes, &d.signature)?,
            DeviceVerifyingKey::EcdsaP256(key) => verify_p256(key, &bytes, &d.signature)?,
        }
        replay.check_and_insert(d.device_id, d.nonce, self.expires_at_ms, now_ms)?;
        self.state = match d.decision {
            GateDecision::Approve => GateState::Approved,
            GateDecision::Deny => GateState::Denied,
            GateDecision::Reply(_) => GateState::Replied,
        };
        self.clear_taint_approved =
            self.state == GateState::Approved && *operation == clear_taint_operation();
        Ok(self.state)
    }
}

/// The reserved operation used for a signed ClearTaint gate.
pub fn clear_taint_operation() -> OperationSpec {
    OperationSpec {
        harness: "edith".into(),
        tool_name: "ClearTaint".into(),
        argv: Vec::new(),
        cwd: None,
        repo: None,
        target_path: None,
        content_sha256: None,
        env_delta: Vec::new(),
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use alloc::vec;
    use rand_chacha::ChaCha20Rng;
    use rand_core::SeedableRng;

    const CONTEXT: GateContext<'static> = GateContext {
        host_ed25519_pub: &[1; 32],
        boot_epoch: 2,
        session_id: "session",
        session_epoch: 3,
    };

    fn operation() -> OperationSpec {
        OperationSpec {
            harness: "codex".into(),
            tool_name: "exec".into(),
            argv: vec!["printf".into(), "%s".into(), "café".into()],
            cwd: Some("/tmp".into()),
            repo: Some("repo".into()),
            target_path: None,
            content_sha256: Some([5; 32]),
            env_delta: vec![("Z".into(), "0".into()), ("A".into(), "1".into())],
        }
    }

    fn vector() -> SignedGateDecision {
        SignedGateDecision {
            gate_id: "00112233445566778899aabbccddeeff".into(),
            operation_digest: compute_operation_digest(&operation()),
            decision: GateDecision::Reply("yes".into()),
            gate_expires_at_ms: 1_700_000_000_000,
            repo: Some("repo".into()),
            device_id: [4; 16],
            nonce: [5; 16],
            signature: SignatureBytes {
                alg: SignatureAlgorithm::Ed25519,
                bytes: Vec::new(),
            },
        }
    }

    #[test]
    fn canonical_vectors_match_node_and_openssl() {
        // Independent Buffer.writeUInt32LE and crypto.sign fixtures.
        let decision = vector();
        assert_eq!(
            hex::encode(decision.operation_digest),
            "d7d2dc49e331d4a4451f46a6c10e9570f47b28d2bc11a9e0df88af8b0d964442"
        );
        let message = canonical_gate_signing_bytes(&CONTEXT, &decision);
        assert_eq!(
            hex::encode(Sha256::digest(&message)),
            "672512cb6874436201bf610646b65a7d110dbe4056f45f43257d9b33eb094afb"
        );
        let key = ed25519::SigningKey::from_bytes(&[7; 32]);
        let signature = sign_ed25519(&key, &message);
        assert_eq!(
            hex::encode(&signature.bytes),
            concat!(
                "1411855b0b68c18c9c521e9cf14b3d9b2b27c5f7b9ac0cba068cfdc7a09ee3a6",
                "939ca7aebb4259be12f1f749cd73aa5556f677647c5379fec09ad950d23ab307"
            )
        );
        verify_ed25519(&key.verifying_key(), &message, &signature).unwrap();
    }

    #[test]
    fn unambiguous_fields_options_and_environment() {
        let mut op = operation();
        let original = compute_operation_digest(&op);
        assert_eq!(op.env_delta[0].0, "Z");
        op.env_delta.reverse();
        assert_eq!(compute_operation_digest(&op), original);
        op.target_path = Some(String::new());
        assert_ne!(compute_operation_digest(&op), original);
        op.argv = vec!["ab".into(), "c".into()];
        let first = compute_operation_digest(&op);
        op.argv = vec!["a".into(), "bc".into()];
        assert_ne!(compute_operation_digest(&op), first);
        op.env_delta.push(("A".into(), "2".into()));
        assert_eq!(checked_digest(&op), Err(GateError::InvalidOperation));
    }

    #[test]
    fn strict_ed25519_rejects_weak_keys_tampering_and_wrong_host() {
        let key = ed25519::SigningKey::from_bytes(&[7; 32]);
        let public = key.verifying_key();
        let mut d = vector();
        let bytes = canonical_gate_signing_bytes(&CONTEXT, &d);
        let sig = sign_ed25519(&key, &bytes);
        for ctx in [
            GateContext {
                host_ed25519_pub: &[8; 32],
                ..CONTEXT
            },
            GateContext {
                boot_epoch: 5,
                ..CONTEXT
            },
            GateContext {
                session_epoch: 5,
                ..CONTEXT
            },
            GateContext {
                session_id: "other",
                ..CONTEXT
            },
        ] {
            assert!(
                verify_ed25519(&public, &canonical_gate_signing_bytes(&ctx, &d), &sig).is_err()
            );
        }
        d.decision = GateDecision::Approve;
        assert!(
            verify_ed25519(&public, &canonical_gate_signing_bytes(&CONTEXT, &d), &sig).is_err()
        );
        let mut identity = [0; 32];
        identity[0] = 1;
        let weak = ed25519::VerifyingKey::from_bytes(&identity).unwrap();
        assert!(weak.is_weak());
        let mut invalid = SignatureBytes {
            alg: SignatureAlgorithm::Ed25519,
            bytes: vec![0; 64],
        };
        invalid.bytes[0] = 1;
        assert_eq!(
            verify_ed25519(&weak, &bytes, &invalid),
            Err(GateError::InvalidSignature)
        );
    }

    #[test]
    fn p256_requires_canonical_raw_signature_and_matching_algorithm() {
        let message = canonical_gate_signing_bytes(&CONTEXT, &vector());
        let key = ecdsa::SigningKey::from_slice(&[9; 32]).unwrap();
        let public = key.verifying_key();
        let mut sig = sign_p256(&key, &message);
        verify_p256(public, &message, &sig).unwrap();
        assert!(verify_p256(public, b"changed", &sig).is_err());
        sig.alg = SignatureAlgorithm::Ed25519;
        assert!(verify_p256(public, &message, &sig).is_err());
        // OpenSSL IEEE-P1363 fixture, converted at the external signer boundary.
        let raw = hex::decode(concat!(
            "e3df0b68f80da47677767e408830ae2b648087a5bda50f9a6bdbd2899d1d770b",
            "d16c6c329dedd7aaa2b67d1df9bc3e0ad6e055ba20a95e1a7b4e983b92a1330a"
        ))
        .unwrap();
        sig.alg = SignatureAlgorithm::EcdsaP256;
        sig.bytes = raw;
        assert!(verify_p256(public, &message, &sig).is_err());
        let normalized = normalize_p256_signature(&sig.bytes).unwrap();
        verify_p256(public, &message, &normalized).unwrap();
        assert!(normalize_p256_signature(&sig.bytes[..63]).is_err());
    }

    fn authority(key: &ed25519::VerifyingKey) -> GateAuthority<'_> {
        GateAuthority {
            context: CONTEXT,
            device_id: [4; 16],
            caps: DeviceCaps::DECIDE,
            revoked: false,
            key: DeviceVerifyingKey::Ed25519(key),
        }
    }

    fn request(
        rng: &mut ChaCha20Rng,
        op: &OperationSpec,
        decision: GateDecision,
    ) -> (IssuedGate, SignedGateDecision) {
        let gate = IssuedGate::issue(&CONTEXT, op, 100, 100, rng).unwrap();
        let mut d = new_gate_decision(
            gate.gate_id(),
            op,
            decision,
            gate.expires_at_ms(),
            [4; 16],
            SignatureAlgorithm::Ed25519,
            rng,
        )
        .unwrap();
        let key = ed25519::SigningKey::from_bytes(&[7; 32]);
        d.signature = sign_ed25519(&key, &canonical_gate_signing_bytes(&CONTEXT, &d));
        (gate, d)
    }

    #[test]
    fn only_trusted_exact_operation_can_transition_once() {
        let mut rng = ChaCha20Rng::from_seed([1; 32]);
        let op = operation();
        let (mut gate, d) = request(&mut rng, &op, GateDecision::Approve);
        let mut replay = ReplayCache::new(2);
        let public = ed25519::SigningKey::from_bytes(&[7; 32]).verifying_key();
        let auth = authority(&public);
        for bad in [
            GateAuthority {
                revoked: true,
                ..auth
            },
            GateAuthority {
                device_id: [0; 16],
                ..auth
            },
            GateAuthority {
                caps: DeviceCaps::VIEW,
                ..auth
            },
        ] {
            assert_eq!(
                gate.verify_and_resolve(&bad, &op, &d, 200, &mut replay),
                Err(GateError::Unauthorized)
            );
        }
        let mut changed = operation();
        changed.argv.push("other".into());
        assert_eq!(
            gate.verify_and_resolve(&auth, &changed, &d, 200, &mut replay),
            Err(GateError::OperationMismatch)
        );
        let mut wrong = d.clone();
        wrong.gate_expires_at_ms += 1;
        assert_eq!(
            gate.verify_and_resolve(&auth, &op, &wrong, 200, &mut replay),
            Err(GateError::GateMismatch)
        );
        wrong = d.clone();
        wrong.nonce[0] ^= 1;
        assert_eq!(
            gate.verify_and_resolve(&auth, &op, &wrong, 200, &mut replay),
            Err(GateError::InvalidSignature)
        );
        assert_eq!(gate.state(), GateState::Pending);
        assert_eq!(
            gate.verify_and_resolve(&auth, &op, &d, 200, &mut replay),
            Ok(GateState::Approved)
        );
        assert_eq!(
            gate.verify_and_resolve(&auth, &op, &d, 200, &mut replay),
            Err(GateError::NotPending)
        );
        assert!(!gate.take_clear_taint_approval());
    }

    #[test]
    fn p256_controller_gate_rejects_an_authenticated_reused_nonce() {
        let mut rng = ChaCha20Rng::from_seed([2; 32]);
        let op = operation();
        let mut gate = IssuedGate::issue(&CONTEXT, &op, 100, 100, &mut rng).unwrap();
        let view = gate.to_decision_gate(GateKind::Exec, op.tool_name.clone(), TaintFlags::empty());
        assert_eq!(view.boot_epoch, CONTEXT.boot_epoch);
        let mut d = view
            .new_decision(
                GateDecision::Deny,
                [4; 16],
                SignatureAlgorithm::EcdsaP256,
                &mut rng,
            )
            .unwrap();
        let key = ecdsa::SigningKey::from_slice(&[9; 32]).unwrap();
        d.signature = sign_p256(&key, &canonical_gate_signing_bytes(&CONTEXT, &d));
        let auth = GateAuthority {
            context: CONTEXT,
            device_id: d.device_id,
            caps: DeviceCaps::DECIDE,
            revoked: false,
            key: DeviceVerifyingKey::EcdsaP256(key.verifying_key()),
        };
        let mut cache = ReplayCache::new(2);
        cache
            .check_and_insert(d.device_id, d.nonce, 200, 100)
            .unwrap();
        assert_eq!(
            gate.verify_and_resolve(&auth, &op, &d, 110, &mut cache),
            Err(GateError::Replay)
        );
        assert_eq!(gate.state(), GateState::Pending);
    }

    #[test]
    fn rollback_before_first_decision_also_invalidates_other_pending_gates() {
        let op = operation();
        let mut rng = ChaCha20Rng::from_seed([3; 32]);
        let public = ed25519::SigningKey::from_bytes(&[7; 32]).verifying_key();
        let auth = authority(&public);
        let mut cache = ReplayCache::new(2);
        let (mut first, a) = request(&mut rng, &op, GateDecision::Approve);
        let (mut second, b) = request(&mut rng, &op, GateDecision::Approve);
        assert_eq!(first.context(), CONTEXT);
        assert_eq!(
            first.verify_and_resolve(&auth, &op, &a, 99, &mut cache),
            Err(GateError::ClockRollback)
        );
        assert_eq!(
            second.verify_and_resolve(&auth, &op, &b, 150, &mut cache),
            Err(GateError::ClockRollback)
        );
        assert_eq!(second.state(), GateState::Expired);
    }

    #[test]
    fn expiry_boot_and_clock_rollback_close_pending_gates() {
        let op = operation();
        let mut rng = ChaCha20Rng::from_seed([1; 32]);
        let public = ed25519::SigningKey::from_bytes(&[7; 32]).verifying_key();
        for ttl in [0, -1, MAX_GATE_TTL_MS + 1] {
            assert!(matches!(
                IssuedGate::issue(&CONTEXT, &op, 1, ttl, &mut rng),
                Err(GateError::InvalidLifetime)
            ));
        }
        for (now, boot, error) in [
            (201, 2, GateError::Expired),
            (100, 3, GateError::Expired),
            (99, 2, GateError::ClockRollback),
        ] {
            let (mut gate, d) = request(&mut rng, &op, GateDecision::Deny);
            let mut auth = authority(&public);
            auth.context.boot_epoch = boot;
            let result = gate.verify_and_resolve(&auth, &op, &d, now, &mut ReplayCache::new(1));
            assert_eq!(result, Err(error));
            assert_eq!(gate.state(), GateState::Expired);
        }
    }

    #[test]
    fn replay_cache_is_bounded_without_evicting_valid_nonces() {
        let mut cache = ReplayCache::new(1);
        let peer = [1; 16];
        let nonce = [2; 16];
        cache.check_and_insert(peer, nonce, 20, 10).unwrap();
        assert_eq!(
            cache.check_and_insert(peer, [3; 16], 30, 20),
            Err(GateError::CacheFull)
        );
        assert_eq!(
            cache.check_and_insert(peer, nonce, 20, 20),
            Err(GateError::Replay)
        );
        cache.check_and_insert(peer, [3; 16], 30, 21).unwrap();
        assert_eq!(cache.observe_clock(19), Err(GateError::ClockRollback));
        assert_eq!(cache.observe_clock(25), Err(GateError::ClockRollback));
    }

    #[test]
    fn taint_requires_a_dedicated_single_use_approval() {
        let mut rng = ChaCha20Rng::from_seed([1; 32]);
        let op = clear_taint_operation();
        let mut cache = ReplayCache::new(3);
        let public = ed25519::SigningKey::from_bytes(&[7; 32]).verifying_key();
        for choice in [
            GateDecision::Deny,
            GateDecision::Reply("yes".into()),
            GateDecision::Approve,
        ] {
            let (mut gate, d) = request(&mut rng, &op, choice);
            assert!(!gate.take_clear_taint_approval());
            gate.verify_and_resolve(&authority(&public), &op, &d, 150, &mut cache)
                .unwrap();
            assert_eq!(
                gate.take_clear_taint_approval(),
                d.decision == GateDecision::Approve
            );
            assert!(!gate.take_clear_taint_approval());
        }
    }
}
