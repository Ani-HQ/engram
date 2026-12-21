//! Temporary codec. The coordinator replaces this with `edith_proto::relay_wire`
//! on Wave 1 merge. One WebSocket binary message carries one complete v1 frame.
//! All integers are fixed-width LE. Token and ciphertext blobs start with a u32 length.

pub const PROTOCOL_VERSION: u16 = 1;
pub const MAX_RELAY_FRAME_BYTES: usize = 66_000;
pub const MAX_RELAY_CIPHERTEXT_BYTES: usize = 8 + 65_519 + 16;
pub const RELAY_HEADER_BYTES: usize = 49;
const ENVELOPE_BYTES: usize = 8;

const AUTH: u16 = 1;
const PACKET: u16 = 2;
const RESUME: u16 = 3;
const PING: u16 = 4;
const PONG: u16 = 5;
const ERROR: u16 = 6;

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum RelayWireError {
    InvalidVersion,
    InvalidLength,
    InvalidUtf8,
    UnknownTag,
}

use RelayWireError::*;

impl std::fmt::Display for RelayWireError {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.write_str(match self {
            InvalidVersion => "unsupported relay version",
            InvalidLength => "invalid relay frame length",
            InvalidUtf8 => "invalid relay token encoding",
            UnknownTag => "unknown relay message type",
        })
    }
}

impl std::error::Error for RelayWireError {}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct RelayHeader {
    pub routing_id: [u8; 32],
    pub session_epoch: u64,
    pub seq: u64,
    pub flags: u8,
}

impl RelayHeader {
    pub fn encode(&self) -> [u8; RELAY_HEADER_BYTES] {
        let mut out = [0; RELAY_HEADER_BYTES];
        out[..32].copy_from_slice(&self.routing_id);
        out[32..40].copy_from_slice(&self.session_epoch.to_le_bytes());
        out[40..48].copy_from_slice(&self.seq.to_le_bytes());
        out[48] = self.flags;
        out
    }

    pub fn decode(mut input: &[u8]) -> Result<Self, RelayWireError> {
        if input.len() != RELAY_HEADER_BYTES {
            return Err(InvalidLength);
        }
        Ok(Self {
            routing_id: take(&mut input)?,
            session_epoch: u64::from_le_bytes(take(&mut input)?),
            seq: u64::from_le_bytes(take(&mut input)?),
            flags: take::<1>(&mut input)?[0],
        })
    }
}

#[derive(Clone, Debug, PartialEq, Eq)]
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

impl RelayClientMsg {
    pub fn encode(&self) -> Result<Vec<u8>, RelayWireError> {
        let mut out = vec![0; ENVELOPE_BYTES];
        let tag = match self {
            Self::Auth { token } => {
                put_blob(
                    &mut out,
                    token.as_bytes(),
                    MAX_RELAY_FRAME_BYTES - ENVELOPE_BYTES - 4,
                )?;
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
        let len = (out.len() - ENVELOPE_BYTES) as u32;
        out[..2].copy_from_slice(&PROTOCOL_VERSION.to_le_bytes());
        out[2..4].copy_from_slice(&tag.to_le_bytes());
        out[4..8].copy_from_slice(&len.to_le_bytes());
        Ok(out)
    }

    pub fn decode(mut input: &[u8]) -> Result<Self, RelayWireError> {
        if input.len() > MAX_RELAY_FRAME_BYTES {
            return Err(InvalidLength);
        }
        if u16::from_le_bytes(take(&mut input)?) != PROTOCOL_VERSION {
            return Err(InvalidVersion);
        }
        let tag = u16::from_le_bytes(take(&mut input)?);
        if u32::from_le_bytes(take(&mut input)?) as usize != input.len() {
            return Err(InvalidLength);
        }
        let msg = match tag {
            AUTH => Self::Auth {
                token: std::str::from_utf8(blob(&mut input, MAX_RELAY_FRAME_BYTES)?)
                    .map_err(|_| InvalidUtf8)?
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
            _ => return Err(UnknownTag),
        };
        if !input.is_empty() {
            return Err(InvalidLength);
        }
        Ok(msg)
    }
}

fn take<const N: usize>(input: &mut &[u8]) -> Result<[u8; N], RelayWireError> {
    let (bytes, rest) = input.split_first_chunk().ok_or(InvalidLength)?;
    *input = rest;
    Ok(*bytes)
}

fn put_blob(out: &mut Vec<u8>, data: &[u8], max: usize) -> Result<(), RelayWireError> {
    if data.is_empty() || data.len() > max {
        return Err(InvalidLength);
    }
    out.extend_from_slice(&(data.len() as u32).to_le_bytes());
    out.extend_from_slice(data);
    Ok(())
}

fn blob<'a>(input: &mut &'a [u8], max: usize) -> Result<&'a [u8], RelayWireError> {
    let len = u32::from_le_bytes(take(input)?) as usize;
    if len == 0 || len > max || len != input.len() {
        return Err(InvalidLength);
    }
    Ok(std::mem::take(input))
}
