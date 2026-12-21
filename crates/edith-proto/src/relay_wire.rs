//! Versioned binary framing for the blind relay.
//! One WebSocket binary message carries one complete frame:
//! `[ver: u16 LE = 1][msg_type: u16 LE][len: u32 LE][body]`
//!
//! All integers are little-endian and fixed width. Variable blobs are encoded
//! as a u32 byte length followed by exactly that many bytes.
//!
//! | msg_type | Body |
//! | --- | --- |
//! | 1 | Auth: UTF-8 token blob |
//! | 2 | Packet: 49-byte header, opaque ciphertext blob |
//! | 3 | Resume: routing ID (32B), u64 session epoch, u64 after-sequence |
//! | 4, 5 | Ping, Pong: empty |
//! | 6 | Error: u16 code |

use alloc::{string::String, vec, vec::Vec};
use core::fmt;

use crate::wire::PROTOCOL_VERSION;

pub const RELAY_ENVELOPE_BYTES: usize = 8;
pub const RELAY_HEADER_BYTES: usize = 32 + 8 + 8 + 1;
pub const MAX_RELAY_FRAME_BYTES: usize = 66_000;
pub const MAX_RELAY_CIPHERTEXT_BYTES: usize = crate::crypto::MAX_NOISE_FRAME_BYTES;
const MAX_TOKEN_BYTES: usize = MAX_RELAY_FRAME_BYTES - RELAY_ENVELOPE_BYTES - 4;

const AUTH: u16 = 1;
const PACKET: u16 = 2;
const RESUME: u16 = 3;
const PING: u16 = 4;
const PONG: u16 = 5;
const ERROR: u16 = 6;

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum RelayWireError {
    InvalidVersion,
    InvalidLength,
    InvalidUtf8,
    UnknownTag,
}

impl fmt::Display for RelayWireError {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.write_str(match self {
            Self::InvalidVersion => "unsupported relay version",
            Self::InvalidLength => "invalid relay frame length",
            Self::InvalidUtf8 => "invalid relay token encoding",
            Self::UnknownTag => "unknown relay message type",
        })
    }
}

impl core::error::Error for RelayWireError {}

/// Only routing metadata goes here. Direction comes from the authenticated role.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct RelayHeader {
    pub routing_id: [u8; 32],
    pub session_epoch: u64,
    pub seq: u64,
    pub flags: u8,
}

impl RelayHeader {
    pub fn encode(&self) -> [u8; RELAY_HEADER_BYTES] {
        let mut bytes = [0; RELAY_HEADER_BYTES];
        bytes[..32].copy_from_slice(&self.routing_id);
        bytes[32..40].copy_from_slice(&self.session_epoch.to_le_bytes());
        bytes[40..48].copy_from_slice(&self.seq.to_le_bytes());
        bytes[48] = self.flags;
        bytes
    }

    pub fn decode(mut input: &[u8]) -> Result<Self, RelayWireError> {
        if input.len() != RELAY_HEADER_BYTES {
            return Err(RelayWireError::InvalidLength);
        }
        Ok(Self {
            routing_id: take(&mut input)?,
            session_epoch: u64::from_le_bytes(take(&mut input)?),
            seq: u64::from_le_bytes(take(&mut input)?),
            flags: take::<1>(&mut input)?[0],
        })
    }
}

#[derive(Clone, PartialEq, Eq)]
pub enum RelayClientMsg {
    Auth {
        token: String,
    },
    Packet {
        header: RelayHeader,
        ciphertext: Vec<u8>,
    },
    Resume {
        routing_id: [u8; 32],
        session_epoch: u64,
        after_seq: u64,
    },
    Ping,
    Pong,
    Error {
        code: u16,
    },
}

// Keep bearer tokens, routes and packet contents out of diagnostic logs.
impl fmt::Debug for RelayClientMsg {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.write_str(match self {
            Self::Auth { .. } => "Auth { .. }",
            Self::Packet { .. } => "Packet { .. }",
            Self::Resume { .. } => "Resume { .. }",
            Self::Ping => "Ping",
            Self::Pong => "Pong",
            Self::Error { .. } => "Error { .. }",
        })
    }
}

impl RelayClientMsg {
    pub fn encode(&self) -> Result<Vec<u8>, RelayWireError> {
        let mut out = vec![0; RELAY_ENVELOPE_BYTES];
        let tag = match self {
            Self::Auth { token } => {
                put_blob(&mut out, token.as_bytes(), MAX_TOKEN_BYTES)?;
                AUTH
            }
            Self::Packet { header, ciphertext } => {
                out.extend_from_slice(&header.encode());
                put_blob(&mut out, ciphertext, MAX_RELAY_CIPHERTEXT_BYTES)?;
                PACKET
            }
            Self::Resume {
                routing_id,
                session_epoch,
                after_seq,
            } => {
                out.extend_from_slice(routing_id);
                out.extend_from_slice(&session_epoch.to_le_bytes());
                out.extend_from_slice(&after_seq.to_le_bytes());
                RESUME
            }
            Self::Ping => PING,
            Self::Pong => PONG,
            Self::Error { code } => {
                out.extend_from_slice(&code.to_le_bytes());
                ERROR
            }
        };
        let len = (out.len() - RELAY_ENVELOPE_BYTES) as u32;
        out[..2].copy_from_slice(&PROTOCOL_VERSION.to_le_bytes());
        out[2..4].copy_from_slice(&tag.to_le_bytes());
        out[4..8].copy_from_slice(&len.to_le_bytes());
        Ok(out)
    }

    pub fn decode(mut input: &[u8]) -> Result<Self, RelayWireError> {
        if input.len() > MAX_RELAY_FRAME_BYTES {
            return Err(RelayWireError::InvalidLength);
        }
        if u16::from_le_bytes(take(&mut input)?) != PROTOCOL_VERSION {
            return Err(RelayWireError::InvalidVersion);
        }
        let tag = u16::from_le_bytes(take(&mut input)?);
        if u32::from_le_bytes(take(&mut input)?) as usize != input.len() {
            return Err(RelayWireError::InvalidLength);
        }
        let msg = match tag {
            AUTH => Self::Auth {
                token: core::str::from_utf8(blob(&mut input, MAX_TOKEN_BYTES)?)
                    .map_err(|_| RelayWireError::InvalidUtf8)?
                    .into(),
            },
            PACKET => Self::Packet {
                header: RelayHeader::decode(&take::<RELAY_HEADER_BYTES>(&mut input)?)?,
                ciphertext: blob(&mut input, MAX_RELAY_CIPHERTEXT_BYTES)?.to_vec(),
            },
            RESUME => Self::Resume {
                routing_id: take(&mut input)?,
                session_epoch: u64::from_le_bytes(take(&mut input)?),
                after_seq: u64::from_le_bytes(take(&mut input)?),
            },
            PING => Self::Ping,
            PONG => Self::Pong,
            ERROR => Self::Error {
                code: u16::from_le_bytes(take(&mut input)?),
            },
            _ => return Err(RelayWireError::UnknownTag),
        };
        if !input.is_empty() {
            return Err(RelayWireError::InvalidLength);
        }
        Ok(msg)
    }
}

fn take<const N: usize>(input: &mut &[u8]) -> Result<[u8; N], RelayWireError> {
    let (bytes, rest) = input
        .split_first_chunk::<N>()
        .ok_or(RelayWireError::InvalidLength)?;
    *input = rest;
    Ok(*bytes)
}

fn put_blob(out: &mut Vec<u8>, bytes: &[u8], max: usize) -> Result<(), RelayWireError> {
    if bytes.is_empty() || bytes.len() > max {
        return Err(RelayWireError::InvalidLength);
    }
    out.extend_from_slice(&(bytes.len() as u32).to_le_bytes());
    out.extend_from_slice(bytes);
    Ok(())
}

// Blobs are always the last field. Check the entire remainder before allocating.
fn blob<'a>(input: &mut &'a [u8], max: usize) -> Result<&'a [u8], RelayWireError> {
    let len = u32::from_le_bytes(take(input)?) as usize;
    if len == 0 || len > max || len != input.len() {
        return Err(RelayWireError::InvalidLength);
    }
    Ok(core::mem::take(input))
}

#[cfg(test)]
mod tests {
    use super::*;

    const HEADER: RelayHeader = RelayHeader {
        routing_id: [0xab; 32],
        session_epoch: 0x0102_0304_0506_0708,
        seq: 0x1234,
        flags: 0xfe,
    };

    #[test]
    fn header_has_a_fixed_layout() {
        let bytes = HEADER.encode();
        assert_eq!(bytes.len(), 49);
        assert_eq!(&bytes[..32], &[0xab; 32]);
        assert_eq!(
            &bytes[32..],
            &[8, 7, 6, 5, 4, 3, 2, 1, 0x34, 0x12, 0, 0, 0, 0, 0, 0, 0xfe]
        );
        assert_eq!(RelayHeader::decode(&bytes), Ok(HEADER));
        assert!(RelayHeader::decode(&bytes[..48]).is_err());
        assert!(RelayHeader::decode(&[0; 50]).is_err());
    }

    #[test]
    fn messages_require_exactly_one_complete_versioned_frame() {
        let messages = [
            RelayClientMsg::Auth {
                token: "pair".into(),
            },
            RelayClientMsg::Packet {
                header: HEADER,
                ciphertext: vec![0x55; 96],
            },
            RelayClientMsg::Resume {
                routing_id: [1; 32],
                session_epoch: 9,
                after_seq: u64::MAX,
            },
            RelayClientMsg::Ping,
            RelayClientMsg::Pong,
            RelayClientMsg::Error { code: 404 },
        ];
        for (tag, message) in (1u16..).zip(messages) {
            let mut bytes = message.encode().unwrap();
            assert_eq!(&bytes[..2], &PROTOCOL_VERSION.to_le_bytes());
            assert_eq!(&bytes[2..4], &tag.to_le_bytes());
            let body_len = (bytes.len() - RELAY_ENVELOPE_BYTES) as u32;
            assert_eq!(&bytes[4..8], &body_len.to_le_bytes());
            assert_eq!(RelayClientMsg::decode(&bytes), Ok(message));
            for end in 0..bytes.len() {
                assert!(RelayClientMsg::decode(&bytes[..end]).is_err());
            }
            bytes.push(0);
            assert!(RelayClientMsg::decode(&bytes).is_err());
        }
    }

    #[test]
    fn rejects_malformed_versions_lengths_utf8_and_tags() {
        use RelayWireError::*;
        assert_eq!(
            RelayClientMsg::decode(&[2, 0, 4, 0, 0, 0, 0, 0]),
            Err(InvalidVersion)
        );
        assert_eq!(
            RelayClientMsg::decode(&[1, 0, 0xff, 0, 0, 0, 0, 0]),
            Err(UnknownTag)
        );
        assert_eq!(
            RelayClientMsg::decode(&[1, 0, 1, 0, 5, 0, 0, 0, 1, 0, 0, 0, 255]),
            Err(InvalidUtf8)
        );
        assert_eq!(
            RelayClientMsg::decode(&[1, 0, 1, 0, 4, 0, 0, 0, 0, 0, 0, 0]),
            Err(InvalidLength)
        );
        let too_large = RelayClientMsg::Auth {
            token: "t".repeat(MAX_TOKEN_BYTES + 1),
        };
        assert_eq!(too_large.encode(), Err(InvalidLength));
        let token = "t".repeat(MAX_TOKEN_BYTES);
        let mut auth = RelayClientMsg::Auth { token }.encode().unwrap();
        assert_eq!(auth.len(), MAX_RELAY_FRAME_BYTES);
        assert!(RelayClientMsg::decode(&auth).is_ok());
        auth.push(1);
        assert_eq!(RelayClientMsg::decode(&auth), Err(InvalidLength));
        let packet = |len| RelayClientMsg::Packet {
            header: HEADER,
            ciphertext: vec![0; len],
        };
        let bytes = packet(MAX_RELAY_CIPHERTEXT_BYTES).encode().unwrap();
        assert!(RelayClientMsg::decode(&bytes).is_ok());
        let over = MAX_RELAY_CIPHERTEXT_BYTES + 1;
        assert_eq!(packet(over).encode(), Err(InvalidLength));
        assert_eq!(packet(0).encode(), Err(InvalidLength));
    }
}
