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
/// Highest outer tag this build decodes. Higher tags are skipped as `Ok(None)`.
pub const MAX_KNOWN_MSG_TYPE: u16 = 10;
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
    InvalidTranscript,
    InvalidSurface,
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
            Self::Terminal(_) => 8,
            Self::Transcript(_) => 9,
            Self::Surface(_) => 10,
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
    if !(1..=MAX_KNOWN_MSG_TYPE).contains(&tag) {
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
            Terminal(ext) => ext.validate(),
            Transcript(ext) => ext.validate(),
            Surface(ext) => ext.validate(),
            _ => Ok(()),
        }
    }
}

/// `0` default, `1..=16` ANSI index + 1, `0x01_0000xx` indexed, `0x02rrggbb` RGB.
pub const fn valid_style_color(color: u32) -> bool {
    match color >> 24 {
        0 => color <= 16,
        1 => color & 0x00ff_ffff <= 0xff,
        2 => true,
        _ => false,
    }
}

fn validate_runs(runs: &[StyleRun]) -> Result<(), WireError> {
    if runs.len() > MAX_STYLE_RUNS {
        return Err(WireError::InvalidPatch);
    }
    let mut next_free = 0u32;
    for run in runs {
        let start = u32::from(run.start);
        let end = start + u32::from(run.len);
        if run.len == 0
            || start < next_free
            || end > 400
            || run.attrs & !STYLE_ATTR_MASK != 0
            || !valid_style_color(run.fg)
            || !valid_style_color(run.bg)
        {
            return Err(WireError::InvalidPatch);
        }
        next_free = end;
    }
    Ok(())
}

/// Scrollback text is rendered verbatim by clients, so it must be plain text:
/// no C0, DEL, or C1 controls (and therefore no escape sequences).
pub fn valid_scroll_text(text: &str) -> bool {
    text.len() <= MAX_SCROLL_LINE_BYTES
        && !text
            .chars()
            .any(|c| (c as u32) < 0x20 || (0x7f..=0x9f).contains(&(c as u32)))
}

fn validate_scroll_lines(lines: &[ScrollLine]) -> Result<(), WireError> {
    if lines.len() > MAX_SCROLL_LINES {
        return Err(WireError::InvalidPatch);
    }
    let mut previous: Option<u64> = None;
    for line in lines {
        if !valid_scroll_text(&line.text) || previous.is_some_and(|p| line.seq <= p) {
            return Err(WireError::InvalidPatch);
        }
        validate_runs(&line.runs)?;
        previous = Some(line.seq);
    }
    Ok(())
}

impl TerminalExt {
    pub fn validate(&self) -> Result<(), WireError> {
        match self {
            Self::Style(style) => {
                if !(1..=MAX_STYLE_PARTS).contains(&style.total)
                    || style.part >= style.total
                    || (style.part != 0 && !style.scrolled.is_empty())
                    || style.rows.len() > MAX_STYLE_ROWS
                {
                    return Err(WireError::InvalidPatch);
                }
                let mut seen = [false; MAX_STYLE_ROWS];
                for row in &style.rows {
                    let idx = usize::from(row.row);
                    if idx >= MAX_STYLE_ROWS || core::mem::replace(&mut seen[idx], true) {
                        return Err(WireError::InvalidPatch);
                    }
                    validate_runs(&row.runs)?;
                }
                validate_scroll_lines(&style.scrolled)
            }
            Self::ScrollbackPage(page) => {
                validate_scroll_lines(&page.lines)?;
                if page.lines.last().is_some_and(|l| l.seq >= page.before_seq) {
                    return Err(WireError::InvalidPatch);
                }
                Ok(())
            }
            Self::RequestScrollback { limit, .. } => {
                if (1..=MAX_SCROLL_LINES as u16).contains(limit) {
                    Ok(())
                } else {
                    Err(WireError::InvalidPatch)
                }
            }
        }
    }
}

impl TranscriptExt {
    pub fn validate(&self) -> Result<(), WireError> {
        match self {
            Self::Batch(batch) => {
                if batch.entries.len() > MAX_TRANSCRIPT_BATCH {
                    return Err(WireError::InvalidTranscript);
                }
                let mut seen: [&str; MAX_TRANSCRIPT_BATCH] = [""; MAX_TRANSCRIPT_BATCH];
                for (idx, entry) in batch.entries.iter().enumerate() {
                    if !(1..=MAX_TRANSCRIPT_ID_BYTES).contains(&entry.id.len())
                        || !entry.id.bytes().all(|b| (0x21..=0x7e).contains(&b))
                        || seen[..idx].contains(&entry.id.as_str())
                    {
                        return Err(WireError::InvalidTranscript);
                    }
                    seen[idx] = entry.id.as_str();
                    if let Some(title) = &entry.title {
                        if title.len() > MAX_TRANSCRIPT_TITLE_BYTES
                            || title.chars().any(|c| {
                                let cp = c as u32;
                                cp < 0x20 || (0x7f..=0x9f).contains(&cp)
                            })
                        {
                            return Err(WireError::InvalidTranscript);
                        }
                    }
                    if entry.body.len() > MAX_TRANSCRIPT_BODY_BYTES {
                        return Err(WireError::InvalidTranscript);
                    }
                }
                Ok(())
            }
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

    fn run(start: u16, len: u16, fg: u32) -> StyleRun {
        StyleRun {
            start,
            len,
            fg,
            bg: 0,
            attrs: STYLE_ATTR_BOLD | STYLE_ATTR_STRIKE,
        }
    }

    fn style_msg() -> Envelope {
        envelope(MessageBody::Terminal(TerminalExt::Style(TerminalStyle {
            rev: u64::MAX - 1,
            part: 0,
            total: 1,
            rows: vec![RowStyle {
                row: 3,
                runs: vec![
                    run(0, 5, 2),
                    run(5, 3, 0x0100_00c4),
                    run(10, 390, 0x02ff_8000),
                ],
            }],
            scrolled: vec![ScrollLine {
                seq: 41,
                text: "error: 🦀 failed".into(),
                runs: vec![run(0, 6, 2)],
            }],
        })))
    }

    #[test]
    fn terminal_ext_is_tag_8_and_round_trips_on_both_profiles() {
        let msg = style_msg();
        for profile in [RichMobile, Epaper296x128] {
            let frame = encode_envelope(&msg, profile).unwrap();
            assert_eq!(&frame[2..4], &[8, 0]);
            assert_eq!(decode_envelope(&frame, profile), Ok(Some(msg.clone())));
        }
        let page = envelope(MessageBody::Terminal(TerminalExt::ScrollbackPage(
            ScrollbackPage {
                before_seq: 100,
                has_more: true,
                lines: vec![
                    ScrollLine {
                        seq: 98,
                        text: "a".into(),
                        runs: vec![],
                    },
                    ScrollLine {
                        seq: 99,
                        text: "b".into(),
                        runs: vec![run(0, 1, 9)],
                    },
                ],
            },
        )));
        let request = envelope(MessageBody::Terminal(TerminalExt::RequestScrollback {
            command_id: [7; 16],
            before_seq: Some(98),
            limit: 200,
        }));
        for m in [page, request] {
            let frame = encode_envelope(&m, RichMobile).unwrap();
            assert_eq!(decode_envelope(&frame, RichMobile), Ok(Some(m)));
        }
    }

    #[test]
    fn decoders_skip_tags_beyond_their_schema() {
        use crate::surface::*;
        // A tag-11 frame from a future host is skipped, exactly as an old
        // (1..=9) decoder skips our tag-10 frames.
        let mut frame = encode_envelope(&style_msg(), RichMobile).unwrap();
        frame[2] = 11;
        assert_eq!(decode_envelope(&frame, RichMobile), Ok(None));
        let old_decoder_accepts = |tag: u16| (1..=9).contains(&tag);
        let s_msg = envelope(MessageBody::Surface(SurfaceExt::Dismiss {
            surface_id: "surf-1".into(),
        }));
        assert!(!old_decoder_accepts(s_msg.body.msg_type()));
        assert_eq!(s_msg.body.msg_type(), 10);
    }

    #[test]
    fn surface_ext_round_trips_all_blocks_and_enforces_bounds() {
        use crate::surface::*;
        let doc = SurfaceDoc {
            surface_id: "diff-review-1".into(),
            rev: u64::MAX - 2,
            title: "Review patch".into(),
            subtitle: Some("2 files changed".into()),
            kind: SurfaceKind::DiffReview,
            blocks: vec![
                SurfaceBlock::Markdown { text: "Summary line\nSecond line".into() },
                SurfaceBlock::Metrics {
                    items: vec![SurfaceMetric { label: "Added".into(), value: "+42".into(), tone: SurfaceTone::Success }],
                },
                SurfaceBlock::KeyValue {
                    rows: vec![SurfaceKeyValue { key: "Repo".into(), value: "engram".into() }],
                },
                SurfaceBlock::Diff {
                    path: "src/main.rs".into(),
                    additions: 2,
                    deletions: 1,
                    hunk: "@@ -1 +1,2 @@\n-old\n+new\n+line".into(),
                },
                SurfaceBlock::Choices {
                    group_id: "choice-1".into(),
                    prompt: "Next action?".into(),
                    multi: false,
                    options: vec![
                        SurfaceChoice { id: "ship".into(), label: "Ship".into(), description: None },
                        SurfaceChoice { id: "revise".into(), label: "Revise".into(), description: Some("Keep editing".into()) },
                    ],
                },
                SurfaceBlock::Checklist {
                    group_id: "checks".into(),
                    items: vec![SurfaceChecklistItem { id: "tests".into(), label: "Tests pass".into(), checked: true }],
                },
                SurfaceBlock::Timeline {
                    steps: vec![SurfaceTimelineStep { label: "Build".into(), detail: None, status: TimelineStatus::Done }],
                },
                SurfaceBlock::Code { language: Some("rust".into()), text: "fn main() {}".into() },
                SurfaceBlock::Notice { tone: SurfaceTone::Warning, text: "Check before deploy".into() },
                SurfaceBlock::Progress { label: "Suite".into(), current: 3, total: 5 },
            ],
            actions: vec![
                SurfaceAction { id: "apply".into(), label: "Apply".into(), style: ActionStyle::Primary, requires_confirm: true },
                SurfaceAction { id: "skip".into(), label: "Skip".into(), style: ActionStyle::Secondary, requires_confirm: false },
            ],
            timestamp_ms: 1_700_000_000_500,
        };
        let msg = envelope(MessageBody::Surface(SurfaceExt::Update(doc.clone())));
        let frame = encode_envelope(&msg, RichMobile).unwrap();
        assert_eq!(frame[2], 10);
        assert_eq!(decode_envelope(&frame, RichMobile), Ok(Some(msg)));

        let inter = envelope(MessageBody::Surface(SurfaceExt::Interact(SurfaceInteraction {
            command_id: [3; 16],
            surface_id: "diff-review-1".into(),
            rev: u64::MAX - 2,
            action_id: "apply".into(),
            selected_ids: vec!["ship".into()],
            note: Some("Looks good".into()),
        })));
        let iframe = encode_envelope(&inter, RichMobile).unwrap();
        assert_eq!(decode_envelope(&iframe, RichMobile), Ok(Some(inter)));

        let mut bad = doc;
        bad.blocks.push(SurfaceBlock::Progress { label: "Bad".into(), current: 6, total: 5 });
        assert_eq!(encode_envelope(&envelope(MessageBody::Surface(SurfaceExt::Update(bad))), RichMobile), Err(InvalidSurface));
        assert_eq!(
            encode_envelope(&envelope(MessageBody::Surface(SurfaceExt::Dismiss { surface_id: "bad id".into() })), RichMobile),
            Err(InvalidSurface)
        );
    }

    #[test]
    fn transcript_ext_round_trips_and_enforces_bounds() {
        let valid = envelope(MessageBody::Transcript(TranscriptExt::Batch(
            TranscriptBatch {
                cursor: u64::MAX - 1,
                entries: vec![
                    TranscriptEntry {
                        id: "msg-01".into(),
                        role: TranscriptRole::User,
                        title: None,
                        body: "Fix the failing test".into(),
                        is_error: false,
                        timestamp_ms: 1_700_000_000_001,
                    },
                    TranscriptEntry {
                        id: "msg-02".into(),
                        role: TranscriptRole::ToolUse,
                        title: Some("Bash".into()),
                        body: "cargo test".into(),
                        is_error: false,
                        timestamp_ms: 1_700_000_000_002,
                    },
                    TranscriptEntry {
                        id: "msg-03".into(),
                        role: TranscriptRole::ToolResult,
                        title: Some("Bash".into()),
                        body: "exit code 1".into(),
                        is_error: true,
                        timestamp_ms: 1_700_000_000_003,
                    },
                ],
            },
        )));
        let frame = encode_envelope(&valid, RichMobile).unwrap();
        assert_eq!(frame[2], 9);
        assert_eq!(decode_envelope(&frame, RichMobile), Ok(Some(valid.clone())));
        assert_eq!(encode_envelope(&valid, Epaper296x128), Ok(frame));

        let bad_entry = |f: &dyn Fn(&mut TranscriptEntry)| {
            let mut e = TranscriptEntry {
                id: "ok-1".into(),
                role: TranscriptRole::Assistant,
                title: Some("Title".into()),
                body: "Body".into(),
                is_error: false,
                timestamp_ms: 1,
            };
            f(&mut e);
            envelope(MessageBody::Transcript(TranscriptExt::Batch(
                TranscriptBatch {
                    cursor: 0,
                    entries: vec![e],
                },
            )))
        };
        assert_eq!(
            encode_envelope(&bad_entry(&|e| e.id = "".into()), RichMobile),
            Err(InvalidTranscript)
        );
        assert_eq!(
            encode_envelope(&bad_entry(&|e| e.id = "has space".into()), RichMobile),
            Err(InvalidTranscript)
        );
        assert_eq!(
            encode_envelope(&bad_entry(&|e| e.id = "x".repeat(65)), RichMobile),
            Err(InvalidTranscript)
        );
        assert_eq!(
            encode_envelope(&bad_entry(&|e| e.title = Some("a\nb".into())), RichMobile),
            Err(InvalidTranscript)
        );
        assert_eq!(
            encode_envelope(
                &bad_entry(&|e| e.title = Some("t".repeat(161))),
                RichMobile
            ),
            Err(InvalidTranscript)
        );
        assert_eq!(
            encode_envelope(&bad_entry(&|e| e.body = "b".repeat(8193)), RichMobile),
            Err(InvalidTranscript)
        );
        let dup = envelope(MessageBody::Transcript(TranscriptExt::Batch(
            TranscriptBatch {
                cursor: 0,
                entries: vec![
                    TranscriptEntry {
                        id: "dup".into(),
                        role: TranscriptRole::User,
                        title: None,
                        body: "a".into(),
                        is_error: false,
                        timestamp_ms: 1,
                    },
                    TranscriptEntry {
                        id: "dup".into(),
                        role: TranscriptRole::Assistant,
                        title: None,
                        body: "b".into(),
                        is_error: false,
                        timestamp_ms: 2,
                    },
                ],
            },
        )));
        assert_eq!(encode_envelope(&dup, RichMobile), Err(InvalidTranscript));
        let too_many = envelope(MessageBody::Transcript(TranscriptExt::Batch(
            TranscriptBatch {
                cursor: 0,
                entries: (0..33)
                    .map(|i| TranscriptEntry {
                        id: alloc::format!("e{i}"),
                        role: TranscriptRole::System,
                        title: None,
                        body: "x".into(),
                        is_error: false,
                        timestamp_ms: i,
                    })
                    .collect(),
            },
        )));
        assert_eq!(encode_envelope(&too_many, RichMobile), Err(InvalidTranscript));
    }

    #[cfg(feature = "serde_json")]
    #[test]
    fn terminal_ext_json_matches_locked_contract() {
        let json = serde_json::to_value(&style_msg().body).unwrap();
        let style = &json["Terminal"]["Style"];
        assert_eq!(style["rev"], "18446744073709551614");
        assert_eq!(style["rows"][0]["runs"][1]["fg"], 0x0100_00c4);
        assert_eq!(style["scrolled"][0]["seq"], 41);
        let request: MessageBody = serde_json::from_str(
            r#"{"Terminal":{"RequestScrollback":{"command_id":[1,2,3,4,5,6,7,8,9,10,11,12,13,14,15,16],"before_seq":"12","limit":100}}}"#,
        )
        .unwrap();
        assert_eq!(
            request,
            MessageBody::Terminal(TerminalExt::RequestScrollback {
                command_id: [1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12, 13, 14, 15, 16],
                before_seq: Some(12),
                limit: 100,
            })
        );
        let null_before: MessageBody = serde_json::from_str(
            r#"{"Terminal":{"RequestScrollback":{"command_id":[0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0],"before_seq":null,"limit":1}}}"#,
        )
        .unwrap();
        assert!(matches!(
            null_before,
            MessageBody::Terminal(TerminalExt::RequestScrollback {
                before_seq: None,
                ..
            })
        ));
        let page: MessageBody = serde_json::from_str(
            r#"{"Terminal":{"ScrollbackPage":{"before_seq":"5","has_more":false,"lines":[{"seq":"4","text":"x","runs":[]}]}}}"#,
        )
        .unwrap();
        assert!(matches!(
            page,
            MessageBody::Terminal(TerminalExt::ScrollbackPage(_))
        ));
        // `scrolled` may be omitted by JSON producers.
        let style: MessageBody = serde_json::from_str(
            r#"{"Terminal":{"Style":{"rev":1,"part":0,"total":1,"rows":[]}}}"#,
        )
        .unwrap();
        assert!(matches!(
            style,
            MessageBody::Terminal(TerminalExt::Style(_))
        ));
    }

    #[test]
    fn terminal_ext_validation_rejects_bad_runs_parts_and_control_text() {
        let check = |ext: TerminalExt| {
            let msg = envelope(MessageBody::Terminal(ext));
            assert_eq!(encode_envelope(&msg, RichMobile), Err(InvalidPatch));
            // Over-long sequences already fail in the bounded decoder.
            assert!(matches!(
                decode_envelope(&unchecked(&msg), RichMobile),
                Err(InvalidPatch | InvalidBody)
            ));
        };
        let MessageBody::Terminal(TerminalExt::Style(base)) = style_msg().body else {
            unreachable!()
        };
        let mutate = |f: &dyn Fn(&mut TerminalStyle)| {
            let mut s = base.clone();
            f(&mut s);
            TerminalExt::Style(s)
        };
        check(mutate(&|s| s.total = 0));
        check(mutate(&|s| s.total = 65));
        check(mutate(&|s| {
            s.total = 2;
            s.part = 2
        }));
        check(mutate(&|s| {
            s.total = 2;
            s.part = 1
        })); // scrolled only in part 0
        check(mutate(&|s| s.rows.push(s.rows[0].clone()))); // duplicate row
        check(mutate(&|s| s.rows[0].row = 200));
        check(mutate(&|s| s.rows[0].runs[0].len = 0));
        check(mutate(&|s| s.rows[0].runs[1].start = 4)); // overlap
        check(mutate(&|s| s.rows[0].runs[2].len = 391)); // past 400
        check(mutate(&|s| s.rows[0].runs[0].attrs = 0x20));
        check(mutate(&|s| s.rows[0].runs[0].fg = 17));
        check(mutate(&|s| s.rows[0].runs[0].bg = 0x0100_0100));
        check(mutate(&|s| s.rows[0].runs[0].fg = 0x0300_0000));
        check(mutate(&|s| {
            s.rows[0].runs = (0..129).map(|i| run(i, 1, 1)).collect()
        }));
        for bad in [
            "\x1b[31mred",
            "tab\there",
            "del\x7f",
            "c1\u{9b}31m",
            &"x".repeat(1601),
        ] {
            check(mutate(&|s| s.scrolled[0].text = bad.into()));
        }
        check(mutate(&|s| s.scrolled.push(s.scrolled[0].clone()))); // seq must increase
        check(TerminalExt::RequestScrollback {
            command_id: [0; 16],
            before_seq: None,
            limit: 0,
        });
        check(TerminalExt::RequestScrollback {
            command_id: [0; 16],
            before_seq: None,
            limit: 201,
        });
        check(TerminalExt::ScrollbackPage(ScrollbackPage {
            before_seq: 4,
            has_more: false,
            lines: vec![ScrollLine {
                seq: 4,
                text: "x".into(),
                runs: vec![],
            }],
        }));
        // Unicode text with wide glyphs and the full RGB range stays valid.
        assert!(valid_scroll_text("日本語 ✓ — ok"));
        assert!(
            valid_style_color(0x02ff_ffff)
                && valid_style_color(16)
                && !valid_style_color(0x0100_0100)
        );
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
