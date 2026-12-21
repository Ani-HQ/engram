//! [Noise IK](https://noiseprotocol.org/noise.html) with empty handshake
//! payloads. Each connection needs a fresh handshake, including on resume.
//! Keep the old connection until [`NoiseResponder::confirm`] succeeds.

use alloc::vec::Vec;
use chacha20poly1305::{ChaCha20Poly1305, KeyInit, Nonce, aead::AeadInPlace};
use core::fmt;
use hkdf::Hkdf;
use rand_core::CryptoRngCore;
use sha2::{Digest, Sha256};
pub use x25519_dalek::{PublicKey, StaticSecret};
use zeroize::{Zeroize, ZeroizeOnDrop, Zeroizing};

use crate::wire::MAX_NOISE_PLAINTEXT;

// Exactly HASHLEN bytes, so InitializeSymmetric uses the name verbatim.
const PROTOCOL_NAME: &[u8; 32] = b"Noise_IK_25519_ChaChaPoly_SHA256";
pub const NOISE_PROLOGUE: &[u8] = b"EDITH-NOISE-IK-v1";
const TAG_BYTES: usize = 16;
const COUNTER_BYTES: usize = 8;
const MSG1_BYTES: usize = 32 + 32 + TAG_BYTES + TAG_BYTES;
const MSG2_BYTES: usize = 32 + TAG_BYTES;
pub const MAX_NOISE_FRAME_BYTES: usize = COUNTER_BYTES + MAX_NOISE_PLAINTEXT + TAG_BYTES;
/// Exclusive limit in either direction. Reconnect before reaching this value.
pub const NONCE_LIMIT: u64 = u64::MAX - 1024;

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum CryptoError {
    InvalidLength,
    Authentication,
    Replay,
    NonceExhausted,
    Randomness,
}

impl fmt::Display for CryptoError {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.write_str(match self {
            Self::InvalidLength => "invalid Noise message length",
            Self::Authentication => "Noise authentication failed",
            Self::Replay => "duplicate or stale Noise frame",
            Self::NonceExhausted => "a fresh Noise handshake is required",
            Self::Randomness => "secure randomness unavailable",
        })
    }
}

impl core::error::Error for CryptoError {}

pub fn derive_routing_id(pairing_secret: &[u8; 32]) -> [u8; 32] {
    let mut id = [0; 32];
    Hkdf::<Sha256>::new(None, pairing_secret)
        .expand(b"edith-route-v1", &mut id)
        .expect("32 bytes fit in one HKDF block");
    id
}

pub fn generate_static_secret(rng: &mut impl CryptoRngCore) -> Result<StaticSecret, CryptoError> {
    let mut bytes = Zeroizing::new([0; 32]);
    rng.try_fill_bytes(bytes.as_mut())
        .map_err(|_| CryptoError::Randomness)?;
    Ok(StaticSecret::from(*bytes))
}

fn public_key(bytes: &[u8]) -> Result<PublicKey, CryptoError> {
    <[u8; 32]>::try_from(bytes)
        .map(PublicKey::from)
        .map_err(|_| CryptoError::InvalidLength)
}

fn nonce(counter: u64) -> Nonce {
    let mut bytes = [0; 12];
    bytes[4..].copy_from_slice(&counter.to_le_bytes());
    bytes.into()
}

#[derive(Zeroize, ZeroizeOnDrop)]
struct CipherState {
    key: [u8; 32],
}

impl CipherState {
    fn append_encrypted(
        &self,
        counter: u64,
        ad: &[u8],
        plaintext: &[u8],
        out: &mut Vec<u8>,
    ) -> Result<(), CryptoError> {
        let start = out.len();
        out.extend_from_slice(plaintext);
        let tag = ChaCha20Poly1305::new((&self.key).into())
            .encrypt_in_place_detached(&nonce(counter), ad, &mut out[start..])
            .map_err(|_| CryptoError::Authentication)?;
        out.extend_from_slice(&tag);
        Ok(())
    }

    fn open(&self, counter: u64, ad: &[u8], ciphertext: &[u8]) -> Result<Vec<u8>, CryptoError> {
        let mut buf = ciphertext.to_vec();
        ChaCha20Poly1305::new((&self.key).into())
            .decrypt_in_place(&nonce(counter), ad, &mut buf)
            .map_err(|_| CryptoError::Authentication)?;
        Ok(buf)
    }
}

#[derive(ZeroizeOnDrop)]
struct SymmetricState {
    hash: [u8; 32],
    chaining_key: [u8; 32],
    cipher: CipherState,
}

impl SymmetricState {
    fn new(host: &PublicKey) -> Self {
        let mut state = Self {
            hash: *PROTOCOL_NAME,
            chaining_key: *PROTOCOL_NAME,
            cipher: CipherState { key: [0; 32] },
        };
        state.mix_hash(NOISE_PROLOGUE);
        state.mix_hash(host.as_bytes()); // <- s (pre-message)
        state
    }

    fn mix_hash(&mut self, bytes: &[u8]) {
        self.hash = Sha256::new()
            .chain_update(self.hash)
            .chain_update(bytes)
            .finalize()
            .into();
    }

    fn hkdf2(&self, input: &[u8]) -> Zeroizing<[u8; 64]> {
        let mut output = Zeroizing::new([0; 64]);
        Hkdf::<Sha256>::new(Some(&self.chaining_key), input)
            .expand(&[], output.as_mut())
            .expect("64 bytes fit in two HKDF blocks");
        output
    }

    fn mix_dh(&mut self, local: &StaticSecret, remote: &PublicKey) -> Result<(), CryptoError> {
        let dh = local.diffie_hellman(remote);
        if !dh.was_contributory() {
            return Err(CryptoError::Authentication);
        }
        let keys = self.hkdf2(dh.as_bytes());
        self.chaining_key.copy_from_slice(&keys[..32]);
        self.cipher.key.copy_from_slice(&keys[32..]);
        Ok(())
    }

    // IK always runs MixKey between successive encrypted fields, so each
    // handshake key is used at most once, with nonce zero.
    fn encrypt_and_hash(&mut self, plaintext: &[u8], out: &mut Vec<u8>) -> Result<(), CryptoError> {
        let start = out.len();
        self.cipher
            .append_encrypted(0, &self.hash, plaintext, out)?;
        self.mix_hash(&out[start..]);
        Ok(())
    }

    fn decrypt_and_hash(&mut self, ciphertext: &[u8]) -> Result<Vec<u8>, CryptoError> {
        let plaintext = self.cipher.open(0, &self.hash, ciphertext)?;
        self.mix_hash(ciphertext);
        Ok(plaintext)
    }

    fn split(self, peer: PublicKey, initiator: bool) -> Transport {
        let keys = self.hkdf2(&[]);
        let (i2r, r2i) = keys.split_at(32);
        let (tx, rx) = if initiator { (i2r, r2i) } else { (r2i, i2r) };
        let mut send = CipherState { key: [0; 32] };
        let mut recv = CipherState { key: [0; 32] };
        send.key.copy_from_slice(tx);
        recv.key.copy_from_slice(rx);
        Transport {
            send,
            recv,
            next_send: 0,
            received: ReplayWindow::default(),
            peer_static: peer.to_bytes(),
            handshake_hash: self.hash,
        }
    }
}

/// Controller waiting for the host's authenticated reply.
pub struct NoiseInitiator {
    local: StaticSecret,
    ephemeral: StaticSecret,
    host: PublicKey,
    state: SymmetricState,
}

impl NoiseInitiator {
    /// Pin the host's paired X25519 static key. Message 1 carries no commands.
    pub fn start(
        local: &StaticSecret,
        host: [u8; 32],
        rng: &mut impl CryptoRngCore,
    ) -> Result<(Self, Vec<u8>), CryptoError> {
        let host = PublicKey::from(host);
        let mut state = SymmetricState::new(&host);
        let ephemeral = generate_static_secret(rng)?;
        let mut msg1 = Vec::with_capacity(MSG1_BYTES);
        // -> e, es, s, ss, empty payload
        msg1.extend_from_slice(PublicKey::from(&ephemeral).as_bytes());
        state.mix_hash(&msg1);
        state.mix_dh(&ephemeral, &host)?;
        state.encrypt_and_hash(PublicKey::from(local).as_bytes(), &mut msg1)?;
        state.mix_dh(local, &host)?;
        state.encrypt_and_hash(&[], &mut msg1)?;
        Ok((
            Self {
                local: local.clone(),
                ephemeral,
                host,
                state,
            },
            msg1,
        ))
    }

    pub fn finish(mut self, msg2: &[u8]) -> Result<Transport, CryptoError> {
        if msg2.len() != MSG2_BYTES {
            return Err(CryptoError::InvalidLength);
        }
        // <- e, ee, se, empty payload
        let remote = public_key(&msg2[..32])?;
        self.state.mix_hash(remote.as_bytes());
        self.state.mix_dh(&self.ephemeral, &remote)?;
        self.state.mix_dh(&self.local, &remote)?;
        self.state.decrypt_and_hash(&msg2[32..])?;
        Ok(self.state.split(self.host, true))
    }
}

/// Pending host-side transport. A replayed message 1 cannot activate it.
pub struct NoiseResponder(Transport);

impl NoiseResponder {
    /// `allowed` is a lookup in the host trust store. Its input is still
    /// unverified at lookup time. Never enroll keys or change sessions here.
    pub fn respond(
        local: &StaticSecret,
        msg1: &[u8],
        allowed: impl FnOnce(&[u8; 32]) -> bool,
        rng: &mut impl CryptoRngCore,
    ) -> Result<(Self, Vec<u8>), CryptoError> {
        if msg1.len() != MSG1_BYTES {
            return Err(CryptoError::InvalidLength);
        }
        let mut state = SymmetricState::new(&PublicKey::from(local));
        // -> e, es, s, ss, empty payload
        let remote = public_key(&msg1[..32])?;
        state.mix_hash(remote.as_bytes());
        state.mix_dh(local, &remote)?;
        let peer = public_key(&state.decrypt_and_hash(&msg1[32..80])?)?;
        if !allowed(peer.as_bytes()) {
            return Err(CryptoError::Authentication);
        }
        state.mix_dh(local, &peer)?;
        state.decrypt_and_hash(&msg1[80..])?;

        // <- e, ee, se, empty payload
        let ephemeral = generate_static_secret(rng)?;
        let mut msg2 = Vec::with_capacity(MSG2_BYTES);
        msg2.extend_from_slice(PublicKey::from(&ephemeral).as_bytes());
        state.mix_hash(&msg2);
        state.mix_dh(&ephemeral, &remote)?;
        state.mix_dh(&ephemeral, &peer)?;
        state.encrypt_and_hash(&[], &mut msg2)?;
        Ok((Self(state.split(peer, false)), msg2))
    }

    /// Authenticate the first initiator transport frame before releasing the
    /// session for use. Recheck peer revocation before dispatching commands.
    pub fn confirm(mut self, frame: &[u8]) -> Result<(Transport, Vec<u8>), CryptoError> {
        let first = self.0.decrypt(frame)?;
        Ok((self.0, first))
    }
}

#[derive(Default)]
struct ReplayWindow {
    highest: u64,
    // Bit i marks highest - i. Zero means no frames authenticated yet.
    seen: u64,
}

impl ReplayWindow {
    fn candidate(&self, counter: u64) -> Result<Self, CryptoError> {
        if counter >= NONCE_LIMIT {
            return Err(CryptoError::NonceExhausted);
        }
        if counter > self.highest {
            let delta = counter - self.highest;
            let retained = if delta >= 64 { 0 } else { self.seen << delta };
            Ok(Self {
                highest: counter,
                seen: retained | 1,
            })
        } else {
            let age = self.highest - counter;
            if age >= 64 || self.seen & (1 << age) != 0 {
                return Err(CryptoError::Replay);
            }
            Ok(Self {
                highest: self.highest,
                seen: self.seen | (1 << age),
            })
        }
    }
}

/// Established duplex session. Keys, counters and replay state stay together
/// and cannot be cloned, rewound or transferred to a new connection.
pub struct Transport {
    send: CipherState,
    recv: CipherState,
    next_send: u64,
    received: ReplayWindow,
    peer_static: [u8; 32],
    handshake_hash: [u8; 32],
}

impl Transport {
    pub fn peer_static(&self) -> &[u8; 32] {
        &self.peer_static
    }

    pub fn handshake_hash(&self) -> &[u8; 32] {
        &self.handshake_hash
    }

    /// Prefix the standard Noise transport message with its little-endian
    /// counter. This counter is authenticated by its use as the AEAD nonce.
    pub fn encrypt(&mut self, plaintext: &[u8]) -> Result<Vec<u8>, CryptoError> {
        if plaintext.len() > MAX_NOISE_PLAINTEXT {
            return Err(CryptoError::InvalidLength);
        }
        if self.next_send >= NONCE_LIMIT {
            return Err(CryptoError::NonceExhausted);
        }
        let mut frame = Vec::with_capacity(COUNTER_BYTES + plaintext.len() + TAG_BYTES);
        frame.extend_from_slice(&self.next_send.to_le_bytes());
        self.send
            .append_encrypted(self.next_send, &[], plaintext, &mut frame)?;
        self.next_send += 1;
        Ok(frame)
    }

    pub fn decrypt(&mut self, frame: &[u8]) -> Result<Vec<u8>, CryptoError> {
        if !(COUNTER_BYTES + TAG_BYTES..=MAX_NOISE_FRAME_BYTES).contains(&frame.len()) {
            return Err(CryptoError::InvalidLength);
        }
        let (prefix, ciphertext) = frame.split_at(COUNTER_BYTES);
        let counter = u64::from_le_bytes(prefix.try_into().expect("eight-byte prefix"));
        let candidate = self.received.candidate(counter)?;
        let plaintext = self.recv.open(counter, &[], ciphertext)?;
        // A forged counter or tag must never advance or poison the window.
        self.received = candidate;
        Ok(plaintext)
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use alloc::vec;
    use rand_chacha::ChaCha20Rng;
    use rand_core::SeedableRng;

    fn keys() -> (ChaCha20Rng, StaticSecret, StaticSecret) {
        let mut rng = ChaCha20Rng::from_seed([42; 32]);
        let device = generate_static_secret(&mut rng).unwrap();
        let host = generate_static_secret(&mut rng).unwrap();
        (rng, device, host)
    }

    fn pending() -> (Transport, NoiseResponder) {
        let (mut rng, device, host) = keys();
        let host_pub = PublicKey::from(&host);
        let (init, first) = NoiseInitiator::start(&device, host_pub.to_bytes(), &mut rng).unwrap();
        assert_eq!(first.len(), 96);
        let allowed = |peer: &[u8; 32]| peer == PublicKey::from(&device).as_bytes();
        let (pending, reply) = NoiseResponder::respond(&host, &first, allowed, &mut rng).unwrap();
        assert_eq!(reply.len(), 48);
        let controller = init.finish(&reply).unwrap();
        assert_eq!(controller.peer_static(), host_pub.as_bytes());
        (controller, pending)
    }

    fn connected() -> (Transport, Transport) {
        let (mut device, pending) = pending();
        let hello = device.encrypt(b"resume").unwrap();
        let (host, plaintext) = pending.confirm(&hello).unwrap();
        assert_eq!(plaintext, b"resume");
        (device, host)
    }

    #[test]
    fn ik_authenticates_both_peers_and_splits_keys() {
        let (mut device, pending) = pending();
        let frame = device.encrypt(b"same").unwrap();
        assert_eq!(&frame[..8], &[0; 8]);
        assert_eq!(device.decrypt(&frame), Err(CryptoError::Authentication));
        let (mut host, first) = pending.confirm(&frame).unwrap();
        assert_eq!(first, b"same");
        assert_eq!(device.handshake_hash(), host.handshake_hash());
        assert_eq!(host.peer_static(), PublicKey::from(&keys().1).as_bytes());
        assert_eq!(host.decrypt(&frame), Err(CryptoError::Replay));
        let response = host.encrypt(b"same").unwrap();
        assert_ne!(frame, response);
        assert_eq!(device.decrypt(&response).unwrap(), b"same");
    }

    #[test]
    fn interoperates_with_snow_in_both_directions() {
        let (mut rng, device, host) = keys();
        let params = "Noise_IK_25519_ChaChaPoly_SHA256".parse().unwrap();
        let mut snow = snow::Builder::new(params)
            .prologue(b"EDITH-NOISE-IK-v1")
            .local_private_key(host.as_bytes())
            .build_responder()
            .unwrap();
        let host_pub = PublicKey::from(&host).to_bytes();
        let (init, msg1) = NoiseInitiator::start(&device, host_pub, &mut rng).unwrap();
        let mut buf = [0; 128];
        assert_eq!(snow.read_message(&msg1, &mut buf).unwrap(), 0);
        let len = snow.write_message(&[], &mut buf).unwrap();
        let mut transport = init.finish(&buf[..len]).unwrap();
        assert_eq!(snow.get_handshake_hash(), transport.handshake_hash());
        let mut snow = snow.into_transport_mode().unwrap();
        for i in 0u64..3 {
            let frame = transport.encrypt(b"hello").unwrap();
            assert_eq!(&frame[..8], &i.to_le_bytes());
            let len = snow.read_message(&frame[8..], &mut buf).unwrap();
            assert_eq!(&buf[..len], b"hello");
            let len = snow.write_message(b"world", &mut buf[8..]).unwrap();
            buf[..8].copy_from_slice(&i.to_le_bytes());
            assert_eq!(transport.decrypt(&buf[..8 + len]).unwrap(), b"world");
        }
    }

    #[test]
    fn rejects_wrong_static_keys_untrusted_peers_and_early_data() {
        let (mut rng, device, host) = keys();
        let wrong = generate_static_secret(&mut rng).unwrap();
        let host_pub = PublicKey::from(&host).to_bytes();
        assert!(NoiseInitiator::start(&device, [0; 32], &mut rng).is_err());
        let (init, mut msg1) = NoiseInitiator::start(&device, host_pub, &mut rng).unwrap();
        assert!(NoiseResponder::respond(&wrong, &msg1, |_| true, &mut rng).is_err());
        assert!(NoiseResponder::respond(&host, &msg1, |_| false, &mut rng).is_err());
        let (_, mut reply) = NoiseResponder::respond(&host, &msg1, |_| true, &mut rng).unwrap();
        reply[47] ^= 1;
        assert!(init.finish(&reply).is_err());
        msg1[95] ^= 1;
        assert!(NoiseResponder::respond(&host, &msg1, |_| true, &mut rng).is_err());
        msg1[95] ^= 1;
        msg1.push(1);
        assert!(matches!(
            NoiseResponder::respond(
                &host,
                &msg1,
                |_| panic!("must reject before lookup"),
                &mut rng
            ),
            Err(CryptoError::InvalidLength)
        ));
    }

    #[test]
    fn replaying_handshake_cannot_activate_a_replacement_connection() {
        let (mut rng, device, host) = keys();
        let host_pub = PublicKey::from(&host).to_bytes();
        let (init, msg1) = NoiseInitiator::start(&device, host_pub, &mut rng).unwrap();
        let (pending, msg2) = NoiseResponder::respond(&host, &msg1, |_| true, &mut rng).unwrap();
        let (replacement, fresh) =
            NoiseResponder::respond(&host, &msg1, |_| true, &mut rng).unwrap();
        assert_ne!(msg2, fresh);
        let mut device = init.finish(&msg2).unwrap();
        let frame = device.encrypt(b"resume").unwrap();
        assert!(pending.confirm(&frame).is_ok());
        assert!(replacement.confirm(&frame).is_err());
    }

    #[test]
    fn receive_window_handles_loss_reordering_duplicates_and_large_jumps() {
        let (mut device, mut host) = connected();
        let frames: Vec<_> = (1u8..=130).map(|n| device.encrypt(&[n]).unwrap()).collect();
        assert_eq!(host.decrypt(&frames[64]).unwrap(), [65]);
        assert_eq!(host.decrypt(&frames[1]).unwrap(), [2]); // 63 behind
        assert_eq!(host.decrypt(&frames[0]), Err(CryptoError::Replay)); // 64 behind
        assert_eq!(host.decrypt(&frames[1]), Err(CryptoError::Replay));
        assert_eq!(host.decrypt(&frames[63]).unwrap(), [64]);
        assert_eq!(host.decrypt(&frames[65]).unwrap(), [66]);
        assert_eq!(host.decrypt(&frames[63]), Err(CryptoError::Replay));
        assert_eq!(host.decrypt(&frames[129]).unwrap(), [130]);
        assert_eq!(host.decrypt(&frames[128]).unwrap(), [129]);
    }

    #[test]
    fn forged_prefix_and_bad_tag_do_not_advance_the_window() {
        let (mut device, mut host) = connected();
        let frame = device.encrypt(b"ok").unwrap();
        let mut forged = frame.clone();
        forged[..8].copy_from_slice(&(NONCE_LIMIT - 1).to_le_bytes());
        assert_eq!(host.decrypt(&forged), Err(CryptoError::Authentication));
        forged[..8].copy_from_slice(&frame[..8]);
        forged[8] ^= 1;
        assert_eq!(host.decrypt(&forged), Err(CryptoError::Authentication));
        assert_eq!(host.decrypt(&frame).unwrap(), b"ok");
    }

    #[test]
    fn length_and_nonce_limits_are_checked_in_both_directions() {
        let (mut device, mut host) = connected();
        let max = vec![0; MAX_NOISE_PLAINTEXT];
        assert_eq!(
            device.encrypt(&vec![0; max.len() + 1]),
            Err(CryptoError::InvalidLength)
        );
        let mut frame = device.encrypt(&max).unwrap();
        assert_eq!(frame.len(), MAX_NOISE_FRAME_BYTES);
        assert_eq!(host.decrypt(&frame).unwrap(), max);
        frame.push(0);
        assert_eq!(host.decrypt(&frame), Err(CryptoError::InvalidLength));
        assert_eq!(host.decrypt(&frame[..23]), Err(CryptoError::InvalidLength));
        device.next_send = NONCE_LIMIT - 1;
        let mut frame = device.encrypt(&[]).unwrap();
        assert!(host.decrypt(&frame).unwrap().is_empty());
        assert_eq!(device.encrypt(&[]), Err(CryptoError::NonceExhausted));
        frame[..8].copy_from_slice(&NONCE_LIMIT.to_le_bytes());
        assert_eq!(host.decrypt(&frame), Err(CryptoError::NonceExhausted));
    }

    #[test]
    fn routing_id_hkdf_vector() {
        let secret = core::array::from_fn(|i| i as u8);
        assert_eq!(
            derive_routing_id(&secret),
            [
                57, 103, 52, 92, 54, 72, 23, 96, 101, 71, 47, 247, 217, 121, 45, 126, 97, 31, 217,
                130, 14, 116, 189, 248, 40, 239, 188, 226, 216, 172, 148, 194,
            ]
        );
    }
}
