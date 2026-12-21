//! Bounded BLE GATT message chunker and reassembler.
//!
//! Frame header matches [`edith_proto::BLE_HEADER_BYTES`] (8 bytes):
//! `[msg_id: u32 LE][seq: u16 LE][total: u16 LE][payload...]`.

use alloc::{vec, vec::Vec};
use core::fmt;
use edith_proto::{BLE_HEADER_BYTES, HEADER_BYTES, MAX_EPAPER_FRAME_BYTES, ble_payload_limit};

/// Noise transport framing overhead (8-byte counter + 16-byte Poly1305 tag).
pub const NOISE_FRAME_OVERHEAD_BYTES: usize = 24;
/// Maximum assembled message size accepted over BLE (full encrypted e-paper frame + header + Noise overhead).
pub const MAX_BLE_MESSAGE_BYTES: usize = MAX_EPAPER_FRAME_BYTES + HEADER_BYTES + NOISE_FRAME_OVERHEAD_BYTES;
/// Maximum chunks permitted for a single message (covers `MAX_BLE_MESSAGE_BYTES` at MTU 23).
pub const MAX_BLE_CHUNKS: usize = 512;
/// Maximum simultaneous in-flight reassembly buffers on the handheld.
pub const MAX_CONCURRENT_ASSEMBLIES: usize = 4;
/// Stale assembly timeout in milliseconds.
pub const ASSEMBLY_TTL_MS: u64 = 10_000;

/// Errors returned by BLE fragmentation and reassembly.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum BleError {
    /// Negotiated ATT MTU leaves zero bytes for fragment payload.
    MtuTooSmall,
    /// Message exceeds [`MAX_BLE_MESSAGE_BYTES`].
    MessageTooLarge,
    /// Fragment count is zero or exceeds [`MAX_BLE_CHUNKS`].
    TooManyChunks,
    /// Frame is shorter than [`BLE_HEADER_BYTES`].
    ShortFrame,
    /// Frame header fields are inconsistent (`seq >= total`, `total == 0`, etc.).
    InvalidHeader,
    /// Chunk payload exceeds the MTU-derived limit.
    OversizedChunk,
    /// Duplicate fragment index or mismatched `total` for an active `msg_id`.
    DuplicateOrMismatchedChunk,
    /// All active reassembly slots are occupied by non-stale messages.
    BufferFull,
}

impl fmt::Display for BleError {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.write_str(match self {
            Self::MtuTooSmall => "BLE ATT MTU is too small",
            Self::MessageTooLarge => "BLE message exceeds handheld limit",
            Self::TooManyChunks => "BLE chunk count exceeds limit",
            Self::ShortFrame => "BLE frame shorter than header",
            Self::InvalidHeader => "invalid BLE fragment header",
            Self::OversizedChunk => "BLE fragment exceeds MTU payload limit",
            Self::DuplicateOrMismatchedChunk => "duplicate or mismatched BLE fragment",
            Self::BufferFull => "BLE reassembly buffer full",
        })
    }
}

impl core::error::Error for BleError {}

/// Splits `message` into bounded BLE GATT fragments sized for `att_mtu`.
pub fn chunk_message(msg_id: u32, message: &[u8], att_mtu: u16) -> Result<Vec<Vec<u8>>, BleError> {
    let payload_limit = ble_payload_limit(att_mtu);
    if payload_limit == 0 {
        return Err(BleError::MtuTooSmall);
    }
    if message.len() > MAX_BLE_MESSAGE_BYTES {
        return Err(BleError::MessageTooLarge);
    }
    let total = if message.is_empty() {
        1
    } else {
        message.len().div_ceil(payload_limit)
    };
    if total > MAX_BLE_CHUNKS || total > usize::from(u16::MAX) {
        return Err(BleError::TooManyChunks);
    }

    let total_u16 = total as u16;
    let mut frames = Vec::with_capacity(total);
    for seq in 0..total {
        let start = seq * payload_limit;
        let end = (start + payload_limit).min(message.len());
        let slice = if start < message.len() {
            &message[start..end]
        } else {
            &[]
        };
        let mut frame = Vec::with_capacity(BLE_HEADER_BYTES + slice.len());
        frame.extend_from_slice(&msg_id.to_le_bytes());
        frame.extend_from_slice(&(seq as u16).to_le_bytes());
        frame.extend_from_slice(&total_u16.to_le_bytes());
        frame.extend_from_slice(slice);
        frames.push(frame);
    }
    Ok(frames)
}

struct PendingMessage {
    msg_id: u32,
    total: u16,
    started_ms: u64,
    received_count: usize,
    received_bytes: usize,
    parts: Vec<Option<Vec<u8>>>,
}

impl PendingMessage {
    fn new(msg_id: u32, total: u16, now_ms: u64) -> Self {
        Self {
            msg_id,
            total,
            started_ms: now_ms,
            received_count: 0,
            received_bytes: 0,
            parts: vec![None; usize::from(total)],
        }
    }

    fn insert(&mut self, seq: u16, payload: &[u8]) -> Result<bool, BleError> {
        let idx = usize::from(seq);
        if self.parts[idx].is_some() {
            return Err(BleError::DuplicateOrMismatchedChunk);
        }
        let next_bytes = self
            .received_bytes
            .checked_add(payload.len())
            .ok_or(BleError::MessageTooLarge)?;
        if next_bytes > MAX_BLE_MESSAGE_BYTES {
            return Err(BleError::MessageTooLarge);
        }
        self.parts[idx] = Some(payload.to_vec());
        self.received_count += 1;
        self.received_bytes = next_bytes;
        Ok(self.received_count == usize::from(self.total))
    }

    fn assemble(self) -> Vec<u8> {
        let mut out = Vec::with_capacity(self.received_bytes);
        for part in self.parts {
            if let Some(bytes) = part {
                out.extend_from_slice(&bytes);
            }
        }
        out
    }
}

/// Bounded multi-slot BLE GATT fragment reassembler with TTL eviction.
pub struct BleReassembler {
    payload_limit: usize,
    pending: Vec<PendingMessage>,
}

impl BleReassembler {
    /// Creates a reassembler enforcing the payload limit for `att_mtu`.
    pub fn new(att_mtu: u16) -> Result<Self, BleError> {
        let payload_limit = ble_payload_limit(att_mtu);
        if payload_limit == 0 {
            return Err(BleError::MtuTooSmall);
        }
        Ok(Self {
            payload_limit,
            pending: Vec::new(),
        })
    }

    /// Returns the number of currently active incomplete assemblies.
    pub fn active_count(&self) -> usize {
        self.pending.len()
    }

    /// Discards any incomplete assemblies older than [`ASSEMBLY_TTL_MS`].
    pub fn evict_stale(&mut self, now_ms: u64) {
        self.pending
            .retain(|entry| now_ms.saturating_sub(entry.started_ms) < ASSEMBLY_TTL_MS);
    }

    /// Ingests one BLE GATT fragment frame.
    ///
    /// Returns `Ok(Some(message))` when all fragments for `msg_id` have arrived.
    /// Never panics on truncated, corrupted, duplicated, or oversized frames.
    pub fn push_frame(&mut self, frame: &[u8], now_ms: u64) -> Result<Option<Vec<u8>>, BleError> {
        self.evict_stale(now_ms);

        let (header, payload) = frame
            .split_first_chunk::<BLE_HEADER_BYTES>()
            .ok_or(BleError::ShortFrame)?;
        if payload.len() > self.payload_limit {
            return Err(BleError::OversizedChunk);
        }
        let msg_id = u32::from_le_bytes([header[0], header[1], header[2], header[3]]);
        let seq = u16::from_le_bytes([header[4], header[5]]);
        let total = u16::from_le_bytes([header[6], header[7]]);

        if total == 0 || usize::from(total) > MAX_BLE_CHUNKS || seq >= total {
            return Err(BleError::InvalidHeader);
        }

        if let Some(pos) = self.pending.iter().position(|e| e.msg_id == msg_id) {
            if self.pending[pos].total != total {
                self.pending.remove(pos);
                return Err(BleError::DuplicateOrMismatchedChunk);
            }
            let complete = match self.pending[pos].insert(seq, payload) {
                Ok(done) => done,
                Err(err) => {
                    if matches!(err, BleError::MessageTooLarge) {
                        self.pending.remove(pos);
                    }
                    return Err(err);
                }
            };
            if complete {
                let finished = self.pending.swap_remove(pos);
                return Ok(Some(finished.assemble()));
            }
            return Ok(None);
        }

        // Single-fragment messages need no assembly slot; handle them before
        // checking concurrent multi-fragment capacity so incomplete floods
        // cannot block single-PDU traffic (e.g. Noise handshakes or gate decisions).
        if total == 1 {
            if payload.len() > MAX_BLE_MESSAGE_BYTES {
                return Err(BleError::MessageTooLarge);
            }
            return Ok(Some(payload.to_vec()));
        }

        if self.pending.len() >= MAX_CONCURRENT_ASSEMBLIES {
            return Err(BleError::BufferFull);
        }

        let mut entry = PendingMessage::new(msg_id, total, now_ms);
        let _ = entry.insert(seq, payload)?;
        self.pending.push(entry);
        Ok(None)
    }
}
