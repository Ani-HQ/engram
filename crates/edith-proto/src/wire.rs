//! One outer header and one postcard Envelope per Noise plaintext.
//! The length covers the body only. The outer tag must match the inner
//! discriminant, so a filter and the application cannot disagree on type.

use alloc::{vec, vec::Vec};
use core::{fmt, marker::PhantomData};
use serde::{
    Deserialize, Deserializer,
    de::{self, SeqAccess, Visitor},
};

use crate::types::*;

pub const PROTOCOL_VERSION: u16 = 1;
pub const MAX_NOISE_PLAINTEXT: usize = 65_519;
pub const MAX_RICH_FRAME_BYTES: usize = 48 * 1024;
pub const MAX_EPAPER_FRAME_BYTES: usize = 4 * 1024;
pub const MAX_PTY_CHUNK_BYTES: usize = 4 * 1024;
pub const HEADER_BYTES: usize = 8;
/// BLE fragment ID (u32), part (u16), and part count (u16).
pub const BLE_HEADER_BYTES: usize = 8;

pub fn ble_payload_limit(att_mtu: u16) -> usize {
    usize::from(att_mtu.saturating_sub(3).min(240)).saturating_sub(BLE_HEADER_BYTES)
}

pub const fn max_frame_for_profile(profile: DisplayProfile) -> usize {
    match profile {
        DisplayProfile::RichMobile => MAX_RICH_FRAME_BYTES,
        DisplayProfile::Epaper296x128 => MAX_EPAPER_FRAME_BYTES,
    }
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum WireError {
    ShortHeader,
    UnsupportedVersion,
    FrameTooLarge,
    LengthMismatch,
    InvalidBody,
    TrailingBytes,
    TypeMismatch,
    InvalidSessionId,
    InvalidGateId,
    InvalidPatch,
    InvalidChunk,
    InvalidOperation,
}

impl fmt::Display for WireError {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        write!(f, "invalid protocol frame ({self:?})")
    }
}

impl core::error::Error for WireError {}

impl MessageBody {
    pub const fn msg_type(&self) -> u16 {
        match self {
            Self::Event(_) => 1,
            Self::Control(_) => 2,
            Self::PairingOffer(_) => 3,
            Self::ResumeFrom { .. } => 4,
            Self::Ack { .. } => 5,
            Self::Ping => 6,
            Self::Pong => 7,
        }
    }
}

pub fn encode_envelope(envelope: &Envelope, profile: DisplayProfile) -> Result<Vec<u8>, WireError> {
    envelope.validate()?;
    let len =
        postcard::experimental::serialized_size(envelope).map_err(|_| WireError::InvalidBody)?;
    if len > max_frame_for_profile(profile) {
        return Err(WireError::FrameTooLarge);
    }
    let mut frame = vec![0; HEADER_BYTES + len];
    frame[..2].copy_from_slice(&PROTOCOL_VERSION.to_le_bytes());
    frame[2..4].copy_from_slice(&envelope.body.msg_type().to_le_bytes());
    frame[4..8].copy_from_slice(&(len as u32).to_le_bytes());
    postcard::to_slice(envelope, &mut frame[HEADER_BYTES..]).map_err(|_| WireError::InvalidBody)?;
    Ok(frame)
}

/// Ok(None) skips an unknown, correctly framed message without parsing it.
pub fn decode_envelope(
    frame: &[u8],
    profile: DisplayProfile,
) -> Result<Option<Envelope>, WireError> {
    let (header, body) = frame
        .split_first_chunk::<HEADER_BYTES>()
        .ok_or(WireError::ShortHeader)?;
    let [v0, v1, t0, t1, l0, l1, l2, l3] = *header;
    if u16::from_le_bytes([v0, v1]) != PROTOCOL_VERSION {
        return Err(WireError::UnsupportedVersion);
    }
    let len = u32::from_le_bytes([l0, l1, l2, l3]) as usize;
    if len > max_frame_for_profile(profile) {
        return Err(WireError::FrameTooLarge);
    }
    if len != body.len() {
        return Err(WireError::LengthMismatch);
    }
    let tag = u16::from_le_bytes([t0, t1]);
    if !(1..=7).contains(&tag) {
        return Ok(None);
    }
    let (envelope, rest) =
        postcard::take_from_bytes::<Envelope>(body).map_err(|_| WireError::InvalidBody)?;
    if !rest.is_empty() {
        return Err(WireError::TrailingBytes);
    }
    if envelope.body.msg_type() != tag {
        return Err(WireError::TypeMismatch);
    }
    envelope.validate()?;
    Ok(Some(envelope))
}

fn validate_gate_id(id: &str) -> Result<(), WireError> {
    if id.len() == 32 && id.bytes().all(|b| b.is_ascii_hexdigit()) {
        Ok(())
    } else {
        Err(WireError::InvalidGateId)
    }
}

impl Envelope {
    pub fn validate(&self) -> Result<(), WireError> {
        use AgentEvent::*;
        use ControlCmd::*;
        use MessageBody::*;
        use OutputPayload::*;
        if !(1..=96).contains(&self.session_id.len()) || !self.session_id.is_ascii() {
            return Err(WireError::InvalidSessionId);
        }
        match &self.body {
            Event(Output(TerminalPatch(patch))) => patch.validate(),
            Event(Output(PtyChunk(data))) | Control(PtyInput { data, .. })
                if data.len() > MAX_PTY_CHUNK_BYTES =>
            {
                Err(WireError::InvalidChunk)
            }
            Event(Output(SnapshotChunk(c))) if !c.valid_part() => Err(WireError::InvalidChunk),
            Event(DecisionGate(gate)) => validate_gate_id(&gate.gate_id),
            Event(GateResolved { gate_id, .. }) => validate_gate_id(gate_id),
            Control(Decide { decision, .. } | ClearTaint { decision, .. }) => {
                validate_gate_id(&decision.gate_id)
            }
            Control(Resize { cols, rows, .. })
                if !(20..=400).contains(cols) || !(5..=200).contains(rows) =>
            {
                Err(WireError::InvalidPatch)
            }
            Control(Spawn { operation: op, .. })
                if op.argv.len() > MAX_SPAWN_ARGS
                    || op.env_delta.len() > MAX_ENV_VARS
                    || !op.env_delta.windows(2).all(|pair| pair[0].0 < pair[1].0) =>
            {
                Err(WireError::InvalidOperation)
            }
            _ => Ok(()),
        }
    }
}

impl TerminalPatch {
    pub fn validate(&self) -> Result<(), WireError> {
        if !(1..=400).contains(&self.cols)
            || !(1..=200).contains(&self.rows)
            || self.cursor_row >= self.rows
            || self.cursor_col >= self.cols
            || self.base_rev.is_some_and(|base| self.rev <= base)
            || self.dirty_rows.len() > usize::from(self.rows)
        {
            return Err(WireError::InvalidPatch);
        }
        let mut seen = [false; 200];
        for row in &self.dirty_rows {
            if row.row >= self.rows
                || row.text.len() > usize::from(self.cols) * 4
                || core::mem::replace(&mut seen[usize::from(row.row)], true)
            {
                return Err(WireError::InvalidPatch);
            }
        }
        Ok(())
    }

    /// Discard stale revisions before calling. On a gap send RequestSnapshot
    /// instead of applying a delta to the wrong screen.
    pub fn needs_snapshot(&self, current_rev: Option<u64>) -> bool {
        self.base_rev.is_some() && self.base_rev != current_rev
    }
}

// A short array of empty strings can expand to many times its byte length.
// Do not preallocate from an untrusted sequence size hint.
pub(crate) fn bounded_vec<'de, D, T, const MAX: usize>(d: D) -> Result<Vec<T>, D::Error>
where
    D: Deserializer<'de>,
    T: Deserialize<'de>,
{
    struct Bounded<T, const MAX: usize>(PhantomData<T>);
    impl<'de, T: Deserialize<'de>, const MAX: usize> Visitor<'de> for Bounded<T, MAX> {
        type Value = Vec<T>;
        fn expecting(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
            write!(f, "at most {MAX} elements")
        }
        fn visit_seq<A: SeqAccess<'de>>(self, mut seq: A) -> Result<Vec<T>, A::Error> {
            if seq.size_hint().is_some_and(|n| n > MAX) {
                return Err(de::Error::invalid_length(MAX + 1, &self));
            }
            let mut out = Vec::new();
            while let Some(element) = seq.next_element()? {
                if out.len() == MAX {
                    return Err(de::Error::invalid_length(MAX + 1, &self));
                }
                out.push(element);
            }
            Ok(out)
        }
    }
    d.deserialize_seq(Bounded::<T, MAX>(PhantomData))
}

/// A flat, fixed 64-byte tuple. There is no length byte on the binary wire.
pub(crate) mod signature_bytes {
    use super::*;
    use serde::{Serializer, ser::SerializeTuple};

    pub fn serialize<S: Serializer>(bytes: &[u8], s: S) -> Result<S::Ok, S::Error> {
        let fixed: &[u8; 64] = bytes
            .try_into()
            .map_err(|_| serde::ser::Error::custom("expected 64 bytes"))?;
        let mut tuple = s.serialize_tuple(64)?;
        for byte in fixed {
            tuple.serialize_element(byte)?;
        }
        tuple.end()
    }

    pub fn deserialize<'de, D: Deserializer<'de>>(d: D) -> Result<Vec<u8>, D::Error> {
        struct Fixed;
        impl<'de> Visitor<'de> for Fixed {
            type Value = [u8; 64];
            fn expecting(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
                f.write_str("a 64-byte signature")
            }
            fn visit_seq<A: SeqAccess<'de>>(self, mut seq: A) -> Result<Self::Value, A::Error> {
                let mut bytes = [0; 64];
                for (i, byte) in bytes.iter_mut().enumerate() {
                    *byte = seq
                        .next_element()?
                        .ok_or_else(|| de::Error::invalid_length(i, &self))?;
                }
                Ok(bytes)
            }
        }
        d.deserialize_tuple(64, Fixed).map(|bytes| bytes.to_vec())
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use DisplayProfile::*;
    use WireError::*;

    fn envelope(body: MessageBody) -> Envelope {
        Envelope {
            session_id: "s".into(),
            session_epoch: 2,
            seq: 3,
            timestamp_ms: 4,
            body,
        }
    }

    fn output(payload: OutputPayload) -> Envelope {
        envelope(MessageBody::Event(AgentEvent::Output(payload)))
    }

    // Bypass the sender's semantic checks to test untrusted plaintext.
    fn unchecked(msg: &Envelope) -> Vec<u8> {
        let mut frame = vec![1, 0, 0, 0, 0, 0, 0, 0];
        let body = postcard::to_allocvec(msg).unwrap();
        frame[2..4].copy_from_slice(&msg.body.msg_type().to_le_bytes());
        frame[4..8].copy_from_slice(&(body.len() as u32).to_le_bytes());
        frame.extend(body);
        frame
    }

    #[test]
    fn fixed_header_golden_length_and_inner_trailing_checks() {
        let msg = envelope(MessageBody::Ping);
        let mut frame = encode_envelope(&msg, RichMobile).unwrap();
        assert_eq!(frame, [1, 0, 6, 0, 6, 0, 0, 0, 1, b's', 2, 3, 8, 5]);
        assert_eq!(decode_envelope(&frame, Epaper296x128), Ok(Some(msg)));
        for i in 0..frame.len() {
            assert!(decode_envelope(&frame[..i], RichMobile).is_err());
        }
        frame[2] = 7;
        assert_eq!(decode_envelope(&frame, RichMobile), Err(TypeMismatch));
        frame[2] = 6;
        frame.push(0);
        assert_eq!(decode_envelope(&frame, RichMobile), Err(LengthMismatch));
        frame[4] += 1;
        assert_eq!(decode_envelope(&frame, RichMobile), Err(TrailingBytes));
    }

    #[test]
    fn unknown_tags_skip_only_after_validating_header_and_extent() {
        let mut frame = [1, 0, 0xff, 0x80, 1, 0, 0, 0, 0xff];
        assert_eq!(decode_envelope(&frame, RichMobile), Ok(None));
        frame[4] = 2;
        assert_eq!(decode_envelope(&frame, RichMobile), Err(LengthMismatch));
        frame[4..8].fill(0xff);
        assert_eq!(decode_envelope(&frame, Epaper296x128), Err(FrameTooLarge));
        frame[0] = 2;
        assert_eq!(decode_envelope(&frame, RichMobile), Err(UnsupportedVersion));
    }

    #[test]
    fn exact_body_limits_apply_to_both_directions() {
        for profile in [RichMobile, Epaper296x128] {
            let limit = max_frame_for_profile(profile);
            let text = |n| output(OutputPayload::Text("x".repeat(n)));
            let overhead = unchecked(&text(limit)).len() - HEADER_BYTES - limit;
            let exact = text(limit - overhead);
            let frame = encode_envelope(&exact, profile).unwrap();
            assert_eq!(frame.len(), HEADER_BYTES + limit);
            assert_eq!(decode_envelope(&frame, profile), Ok(Some(exact)));
            let too_big = text(limit - overhead + 1);
            assert_eq!(encode_envelope(&too_big, profile), Err(FrameTooLarge));
            assert_eq!(
                decode_envelope(&unchecked(&too_big), profile),
                Err(FrameTooLarge)
            );
        }
        assert_eq!(ble_payload_limit(0), 0);
        assert_eq!(ble_payload_limit(3), 0);
        assert_eq!(ble_payload_limit(23), 20 - BLE_HEADER_BYTES);
        assert_eq!(ble_payload_limit(u16::MAX), 240 - BLE_HEADER_BYTES);
    }

    #[test]
    fn session_and_pty_limits_also_apply_to_remote_input() {
        let mut msg = output(OutputPayload::PtyChunk(vec![0; MAX_PTY_CHUNK_BYTES]));
        msg.session_id = "s".repeat(96);
        assert!(encode_envelope(&msg, RichMobile).is_ok());
        for invalid in ["".into(), "s".repeat(97), "é".into()] {
            msg.session_id = invalid;
            assert_eq!(
                decode_envelope(&unchecked(&msg), RichMobile),
                Err(InvalidSessionId)
            );
        }
        for msg in [
            output(OutputPayload::PtyChunk(vec![0; MAX_PTY_CHUNK_BYTES + 1])),
            envelope(MessageBody::Control(ControlCmd::PtyInput {
                command_id: [0; 16],
                data: vec![0; MAX_PTY_CHUNK_BYTES + 1],
            })),
            output(OutputPayload::SnapshotChunk(SnapshotChunk {
                snapshot_id: 3,
                rev: 1,
                part: 2,
                total: 2,
                data: vec![0],
            })),
        ] {
            assert_eq!(encode_envelope(&msg, RichMobile), Err(InvalidChunk));
            assert_eq!(
                decode_envelope(&unchecked(&msg), RichMobile),
                Err(InvalidChunk)
            );
        }
    }

    #[test]
    fn patch_revisions_dimensions_and_utf8_byte_limits() {
        let mut patch = TerminalPatch {
            rev: 3,
            base_rev: Some(2),
            cols: 1,
            rows: 2,
            cursor_row: 0,
            cursor_col: 0,
            dirty_rows: vec![DirtyRow {
                row: 1,
                text: "🦀".into(),
            }],
        };
        assert!(!patch.needs_snapshot(Some(2)));
        assert!(patch.needs_snapshot(Some(1)));
        assert!(patch.needs_snapshot(None));
        let receive = |p: &TerminalPatch| {
            decode_envelope(
                &unchecked(&output(OutputPayload::TerminalPatch(p.clone()))),
                RichMobile,
            )
        };
        assert!(receive(&patch).is_ok());
        patch.dirty_rows[0].text.push('a');
        assert_eq!(receive(&patch), Err(InvalidPatch));
        patch.dirty_rows[0].text.clear();
        patch.dirty_rows[0].row = 2;
        assert_eq!(receive(&patch), Err(InvalidPatch));
        patch.dirty_rows[0].row = 1;
        patch.dirty_rows.push(patch.dirty_rows[0].clone());
        assert_eq!(receive(&patch), Err(InvalidPatch));
        patch.dirty_rows.clear();
        patch.base_rev = Some(3);
        assert_eq!(receive(&patch), Err(InvalidPatch));
        patch.base_rev = None;
        assert!(!patch.needs_snapshot(None));
        patch.cursor_col = 1;
        assert_eq!(receive(&patch), Err(InvalidPatch));
    }

    #[test]
    fn signature_codec_is_a_fixed_tuple() {
        let mut sig = SignatureBytes {
            alg: SignatureAlgorithm::EcdsaP256,
            bytes: vec![123; 64],
        };
        let raw = postcard::to_allocvec(&sig).unwrap();
        assert_eq!(raw.len(), 65);
        assert_eq!(&raw[1..], sig.bytes.as_slice());
        assert_eq!(
            postcard::from_bytes::<SignatureBytes>(&raw),
            Ok(sig.clone())
        );
        assert!(postcard::from_bytes::<SignatureBytes>(&raw[..64]).is_err());
        sig.bytes.push(0);
        assert!(postcard::to_allocvec(&sig).is_err());
    }

    #[test]
    fn oversized_nested_sequences_are_rejected() {
        let mut op = crate::clear_taint_operation();
        op.argv = vec![alloc::string::String::new(); 257];
        let msg = envelope(MessageBody::Control(ControlCmd::Spawn {
            command_id: [1; 16],
            operation: op,
        }));
        assert_eq!(encode_envelope(&msg, Epaper296x128), Err(InvalidOperation));
        assert_eq!(
            decode_envelope(&unchecked(&msg), Epaper296x128),
            Err(InvalidBody)
        );
    }
}

// A random u64 epoch rarely fits in a JavaScript Number. Accept decimal
// strings in human-readable input and emit them outside the safe range.
// Binary codecs still use native postcard integers and Option tags.
pub(crate) mod decimal {
    use core::{fmt::Display, str::FromStr};
    use serde::{Deserialize, Deserializer, Serialize, Serializer, de};

    pub fn serialize<S, T>(n: &T, s: S) -> Result<S::Ok, S::Error>
    where
        S: Serializer,
        T: Serialize + Display + Copy + Into<i128>,
    {
        if s.is_human_readable() && (*n).into().unsigned_abs() >= 1 << 53 {
            s.collect_str(n)
        } else {
            n.serialize(s)
        }
    }

    pub fn deserialize<'de, D, T>(d: D) -> Result<T, D::Error>
    where
        D: Deserializer<'de>,
        T: Deserialize<'de> + FromStr,
    {
        if !d.is_human_readable() {
            return T::deserialize(d);
        }
        #[derive(Deserialize)]
        #[serde(untagged)]
        enum Input<T> {
            Number(T),
            Text(alloc::string::String),
        }
        match Input::deserialize(d)? {
            Input::Number(n) => Ok(n),
            Input::Text(s) => s
                .parse()
                .map_err(|_| de::Error::custom("invalid decimal integer")),
        }
    }

    pub mod option {
        use super::*;
        #[derive(Serialize, Deserialize)]
        #[serde(transparent)]
        struct Revision(#[serde(with = "super")] u64);
        pub fn serialize<S: Serializer>(n: &Option<u64>, s: S) -> Result<S::Ok, S::Error> {
            n.map(Revision).serialize(s)
        }
        pub fn deserialize<'de, D: Deserializer<'de>>(d: D) -> Result<Option<u64>, D::Error> {
            Ok(Option::<Revision>::deserialize(d)?.map(|n| n.0))
        }
    }
}
