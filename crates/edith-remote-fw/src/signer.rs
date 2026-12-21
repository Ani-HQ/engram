//! `ATECC608B`-compatible ECDSA P-256 hardware signer abstraction and
//! firmware-side gate approval enforcement.

use alloc::vec::Vec;
use core::fmt;
use edith_proto::{
    DecisionGate, GateContext, GateDecision, GateError, SignatureAlgorithm, SignatureBytes,
    SignedGateDecision, canonical_gate_signing_bytes, normalize_p256_signature, sign_p256,
};
use crate::screens::allow_handheld_approve;
use p256::ecdsa::{SigningKey, VerifyingKey};

/// Errors produced when signing a gate decision on the handheld.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum SignerError {
    /// Secret key bytes are not a valid P-256 scalar.
    InvalidKey,
    /// Secure element or signer failed to produce a valid 64-byte signature.
    SigningFailed,
    /// On-device approval is blocked by [`project_gate_for_epaper`].
    DeviceApprovalBlocked,
    /// Gate identifier is not valid 32-character ASCII hex.
    InvalidGateId,
    /// Signing context boot epoch does not match the gate's boot epoch.
    ContextMismatch,
    /// Underlying protocol signature validation failed.
    Protocol(GateError),
}

impl fmt::Display for SignerError {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.write_str(match self {
            Self::InvalidKey => "invalid P-256 signing key",
            Self::SigningFailed => "signer failed to produce signature",
            Self::DeviceApprovalBlocked => "gate cannot be approved on handheld display",
            Self::InvalidGateId => "invalid gate identifier",
            Self::ContextMismatch => "gate boot epoch does not match signing context",
            Self::Protocol(_) => "signature normalization failed",
        })
    }
}

impl core::error::Error for SignerError {}

/// Hardware secure element interface (e.g., Microchip `ATECC608B`).
pub trait HardwareSigner {
    /// Returns the compressed SEC1 P-256 public key (33 bytes).
    fn public_key_sec1(&self) -> [u8; 33];

    /// Signs `msg` using ECDSA P-256 over SHA-256 and returns raw `r || s`.
    fn sign_gate_bytes(&mut self, msg: &[u8]) -> Result<[u8; 64], SignerError>;
}

/// Software ECDSA P-256 signer for simulator and unit tests.
///
/// Always emits canonical low-S signatures via [`edith_proto::sign_p256`].
pub struct SoftwareP256Signer {
    key: SigningKey,
}

impl SoftwareP256Signer {
    /// Loads a signer from a raw 32-byte P-256 scalar.
    pub fn from_bytes(secret: &[u8; 32]) -> Result<Self, SignerError> {
        let key = SigningKey::from_slice(secret).map_err(|_| SignerError::InvalidKey)?;
        Ok(Self { key })
    }

    /// Generates a fresh random P-256 signing key from the OS CSPRNG.
    #[cfg(feature = "std")]
    pub fn generate() -> Self {
        Self {
            key: SigningKey::random(&mut rand::rngs::OsRng),
        }
    }

    /// Returns the matching P-256 verifying key for host-side verification.
    pub fn verifying_key(&self) -> &VerifyingKey {
        self.key.verifying_key()
    }
}

impl HardwareSigner for SoftwareP256Signer {
    fn public_key_sec1(&self) -> [u8; 33] {
        let encoded = self.key.verifying_key().to_encoded_point(true);
        let bytes = encoded.as_bytes();
        let mut out = [0u8; 33];
        out.copy_from_slice(bytes);
        out
    }

    fn sign_gate_bytes(&mut self, msg: &[u8]) -> Result<[u8; 64], SignerError> {
        let sig = sign_p256(&self.key, msg);
        sig.bytes
            .as_slice()
            .try_into()
            .map_err(|_| SignerError::SigningFailed)
    }
}

fn is_valid_gate_id(id: &str) -> bool {
    id.len() == 32 && id.bytes().all(|b| b.is_ascii_hexdigit())
}

/// Builds and signs a [`SignedGateDecision`] using `signer`.
///
/// Safety invariants enforced inside firmware:
/// 1. Refuses [`GateDecision::Approve`] whenever
///    [`project_gate_for_epaper(gate).allow_device_approve`] is `false`.
/// 2. Normalizes the returned raw `r || s` bytes to canonical low-S via
///    [`edith_proto::normalize_p256_signature`] so even high-S hardware outputs
///    cannot produce malleable wire signatures.
pub fn sign_gate_decision(
    ctx: &GateContext<'_>,
    gate: &DecisionGate,
    decision: GateDecision,
    device_id: [u8; 16],
    nonce: [u8; 16],
    signer: &mut impl HardwareSigner,
) -> Result<SignedGateDecision, SignerError> {
    if !is_valid_gate_id(&gate.gate_id) {
        return Err(SignerError::InvalidGateId);
    }
    if ctx.boot_epoch != gate.boot_epoch {
        return Err(SignerError::ContextMismatch);
    }
    if matches!(decision, GateDecision::Approve) && !allow_handheld_approve(gate) {
        return Err(SignerError::DeviceApprovalBlocked);
    }

    let mut signed = SignedGateDecision {
        gate_id: gate.gate_id.clone(),
        operation_digest: gate.operation_digest,
        decision,
        gate_expires_at_ms: gate.expires_at_ms,
        repo: gate.repo.clone(),
        device_id,
        nonce,
        signature: SignatureBytes {
            alg: SignatureAlgorithm::EcdsaP256,
            bytes: Vec::new(),
        },
    };
    let transcript = canonical_gate_signing_bytes(ctx, &signed);
    let raw_sig = signer.sign_gate_bytes(&transcript)?;
    signed.signature = normalize_p256_signature(&raw_sig).map_err(SignerError::Protocol)?;
    Ok(signed)
}
