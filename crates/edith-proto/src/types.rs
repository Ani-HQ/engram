//! Shared application types. Postcard enum discriminants are positional.
//! Add new variants at the end, and allocate a new outer tag for a new schema.

use alloc::{string::String, vec::Vec};
use bitflags::bitflags;
use serde::{Deserialize, Serialize};

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
pub enum DisplayProfile {
    RichMobile,
    Epaper296x128,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
pub enum ControlTier {
    NativeRpc,
    LivePty,
    ObservedHook,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
pub enum SessionStatus {
    Running,
    WaitingPermission,
    WaitingQuestion,
    Idle,
    Error,
    Exited,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
pub enum AutonomyLevel {
    Manual,
    Guarded,
    Autopilot,
}

bitflags! {
    /// Authoritative grants come from the daemon's paired device record.
    #[derive(Clone, Copy, Debug, Default, PartialEq, Eq, Serialize, Deserialize)]
    pub struct DeviceCaps: u16 {
        const VIEW = 1 << 0;
        const DECIDE = 1 << 1;
        const STEER = 1 << 2;
        const PTY_WRITE = 1 << 3;
        const SPAWN = 1 << 4;
        const ADMIN = 1 << 5;
    }

    /// Every flag represents untrusted input. Unknown bits are also unsafe.
    #[derive(Clone, Copy, Debug, Default, PartialEq, Eq, Serialize, Deserialize)]
    pub struct TaintFlags: u16 {
        const UNTRUSTED_INPUT = 1 << 0;
        const UNTRUSTED_FILE = 1 << 1;
        const UNTRUSTED_NETWORK = 1 << 2;
        const UNTRUSTED_TOOL = 1 << 3;
    }
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
pub enum SignatureAlgorithm {
    Ed25519,
    EcdsaP256,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
pub struct SignatureBytes {
    pub alg: SignatureAlgorithm,
    /// Ed25519 signature or low-S P-256 r || s, fixed at 64 bytes on the wire.
    #[serde(with = "crate::wire::signature_bytes")]
    pub bytes: Vec<u8>,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
pub struct Envelope {
    pub session_id: String,
    #[serde(with = "crate::wire::decimal")]
    pub session_epoch: u64,
    #[serde(with = "crate::wire::decimal")]
    pub seq: u64,
    #[serde(with = "crate::wire::decimal")]
    pub timestamp_ms: i64,
    pub body: MessageBody,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
pub enum MessageBody {
    Event(AgentEvent),
    Control(ControlCmd),
    PairingOffer(PairingOffer),
    ResumeFrom {
        #[serde(with = "crate::wire::decimal")]
        session_epoch: u64,
        #[serde(with = "crate::wire::decimal")]
        last_seq: u64,
        display_profile: DisplayProfile,
    },
    Ack {
        #[serde(with = "crate::wire::decimal")]
        seq: u64,
    },
    Ping,
    Pong,
    /// Appended in Phase 1 (outer tag 8). Old decoders skip it via `Ok(None)`.
    /// Hosts send it only to RichMobile controllers, never to e-paper.
    Terminal(TerminalExt),
    /// Appended in Phase 2 (outer tag 9). Old decoders skip it via `Ok(None)`.
    /// Hosts send it only to RichMobile controllers, never to e-paper.
    Transcript(TranscriptExt),
    /// Appended in Phase 3 (outer tag 10). Old decoders skip it via `Ok(None)`.
    /// Declarative ephemeral visual surfaces; RichMobile only, never e-paper.
    Surface(crate::surface::SurfaceExt),
}

pub const MAX_TRANSCRIPT_BATCH: usize = 32;
pub const MAX_TRANSCRIPT_ID_BYTES: usize = 64;
pub const MAX_TRANSCRIPT_TITLE_BYTES: usize = 160;
pub const MAX_TRANSCRIPT_BODY_BYTES: usize = 8 * 1024;

/// Structured live transcript extensions for unwrapped CLI sessions.
/// Append-only: never reorder variants.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
pub enum TranscriptExt {
    /// Host to controller: incremental or initial batch of structured entries.
    Batch(TranscriptBatch),
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
pub struct TranscriptBatch {
    /// Byte offset cursor in the host's local transcript source after this batch.
    #[serde(with = "crate::wire::decimal")]
    pub cursor: u64,
    #[serde(deserialize_with = "crate::wire::bounded_vec::<_, _, 32>")]
    pub entries: Vec<TranscriptEntry>,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
pub enum TranscriptRole {
    User,
    Assistant,
    ToolUse,
    ToolResult,
    Thinking,
    Diff,
    System,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
pub struct TranscriptEntry {
    pub id: String,
    pub role: TranscriptRole,
    pub title: Option<String>,
    pub body: String,
    pub is_error: bool,
    #[serde(with = "crate::wire::decimal")]
    pub timestamp_ms: i64,
}

/// Structured terminal extensions layered on top of `TerminalPatch`.
/// `TerminalPatch` text stays SGR-free; color arrives only as runs here.
/// Append-only: never reorder variants.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
pub enum TerminalExt {
    /// Host to controller: style overlay for the `TerminalPatch` with `rev`.
    Style(TerminalStyle),
    /// Host to controller: answer to `RequestScrollback`.
    ScrollbackPage(ScrollbackPage),
    /// Controller to host: page of scrollback lines older than `before_seq`.
    RequestScrollback {
        command_id: [u8; 16],
        #[serde(default, with = "crate::wire::decimal::option")]
        before_seq: Option<u64>,
        limit: u16,
    },
}

/// Style color encoding: `0` default, `1..=16` ANSI index + 1,
/// `0x0100_0000 | idx` 256-color, `0x0200_0000 | rgb` truecolor.
pub const STYLE_COLOR_DEFAULT: u32 = 0;
pub const STYLE_COLOR_INDEXED: u32 = 0x0100_0000;
pub const STYLE_COLOR_RGB: u32 = 0x0200_0000;
pub const STYLE_ATTR_BOLD: u8 = 1;
pub const STYLE_ATTR_DIM: u8 = 2;
pub const STYLE_ATTR_UNDERLINE: u8 = 4;
pub const STYLE_ATTR_INVERSE: u8 = 8;
pub const STYLE_ATTR_STRIKE: u8 = 16;
pub const STYLE_ATTR_MASK: u8 = 0x1f;
pub const MAX_STYLE_RUNS: usize = 128;
pub const MAX_STYLE_ROWS: usize = 200;
pub const MAX_STYLE_PARTS: u16 = 64;
pub const MAX_SCROLL_LINES: usize = 200;
pub const MAX_SCROLL_LINE_BYTES: usize = 1600;

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
pub struct TerminalStyle {
    /// Equals the `TerminalPatch.rev` this overlays.
    #[serde(with = "crate::wire::decimal")]
    pub rev: u64,
    /// Zero-based part index of `total` (1..=64) parts for this rev.
    pub part: u16,
    pub total: u16,
    #[serde(deserialize_with = "crate::wire::bounded_vec::<_, _, 200>")]
    pub rows: Vec<RowStyle>,
    /// Lines pushed into scrollback since the previous patch (part 0 only).
    #[serde(default, deserialize_with = "crate::wire::bounded_vec::<_, _, 200>")]
    pub scrolled: Vec<ScrollLine>,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
pub struct RowStyle {
    pub row: u16,
    #[serde(deserialize_with = "crate::wire::bounded_vec::<_, _, 128>")]
    pub runs: Vec<StyleRun>,
}

/// Offsets are Unicode-scalar (cell) indexes; runs may extend past the text.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
pub struct StyleRun {
    pub start: u16,
    pub len: u16,
    pub fg: u32,
    pub bg: u32,
    pub attrs: u8,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
pub struct ScrollLine {
    #[serde(with = "crate::wire::decimal")]
    pub seq: u64,
    pub text: String,
    #[serde(deserialize_with = "crate::wire::bounded_vec::<_, _, 128>")]
    pub runs: Vec<StyleRun>,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
pub struct ScrollbackPage {
    /// Exclusive upper bound the page was taken from.
    #[serde(with = "crate::wire::decimal")]
    pub before_seq: u64,
    pub has_more: bool,
    #[serde(deserialize_with = "crate::wire::bounded_vec::<_, _, 200>")]
    pub lines: Vec<ScrollLine>,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
pub enum AgentEvent {
    Status {
        tier: ControlTier,
        status: SessionStatus,
    },
    Output(OutputPayload),
    DecisionGate(DecisionGate),
    GateResolved {
        gate_id: String,
        decision: GateDecision,
    },
    TaintChanged(TaintFlags),
    AutonomyChanged(AutonomyLevel),
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
pub enum OutputPayload {
    Text(String),
    Diff(String),
    PtyChunk(Vec<u8>),
    TerminalPatch(TerminalPatch),
    SnapshotChunk(SnapshotChunk),
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
pub struct TerminalPatch {
    #[serde(with = "crate::wire::decimal")]
    pub rev: u64,
    #[serde(default, with = "crate::wire::decimal::option")]
    pub base_rev: Option<u64>,
    pub cols: u16,
    pub rows: u16,
    pub cursor_row: u16,
    pub cursor_col: u16,
    #[serde(deserialize_with = "crate::wire::bounded_vec::<_, _, 200>")]
    pub dirty_rows: Vec<DirtyRow>,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
pub struct DirtyRow {
    pub row: u16,
    pub text: String,
}

/// Zero-based parts of a serialized full TerminalPatch.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
pub struct SnapshotChunk {
    #[serde(with = "crate::wire::decimal")]
    pub snapshot_id: u64,
    #[serde(with = "crate::wire::decimal")]
    pub rev: u64,
    pub part: u16,
    pub total: u16,
    pub data: Vec<u8>,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
pub struct DecisionGate {
    #[serde(with = "crate::wire::decimal")]
    pub boot_epoch: u64,
    pub gate_id: String,
    pub operation_digest: [u8; 32],
    #[serde(with = "crate::wire::decimal")]
    pub expires_at_ms: i64,
    pub repo: Option<String>,
    pub kind: GateKind,
    /// Authoritative description including the actual command, when applicable.
    pub summary: String,
    pub taint: TaintFlags,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
pub enum GateKind {
    Permission,
    Question,
    Exec,
    Destructive,
    External,
    ClearTaint,
}

/// Idempotency keys belong to the sender. Persist gate and spawn receipts
/// before acknowledging. An unacknowledged PTY write cannot be safely retried.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
pub enum ControlCmd {
    Decide {
        command_id: [u8; 16],
        decision: SignedGateDecision,
    },
    Steer {
        command_id: [u8; 16],
        text: String,
    },
    Interrupt {
        command_id: [u8; 16],
    },
    PtyInput {
        command_id: [u8; 16],
        data: Vec<u8>,
    },
    Resize {
        command_id: [u8; 16],
        cols: u16,
        rows: u16,
    },
    RequestSnapshot {
        command_id: [u8; 16],
    },
    Spawn {
        command_id: [u8; 16],
        operation: OperationSpec,
    },
    Handoff {
        command_id: [u8; 16],
        target: String,
    },
    SetAutonomy {
        command_id: [u8; 16],
        level: AutonomyLevel,
    },
    ClearTaint {
        command_id: [u8; 16],
        decision: SignedGateDecision,
    },
    RevokeDevice {
        command_id: [u8; 16],
        device_id: [u8; 16],
    },
}

impl ControlCmd {
    pub fn command_id(&self) -> [u8; 16] {
        match self {
            Self::Decide { command_id, .. }
            | Self::Steer { command_id, .. }
            | Self::Interrupt { command_id }
            | Self::PtyInput { command_id, .. }
            | Self::Resize { command_id, .. }
            | Self::RequestSnapshot { command_id }
            | Self::Spawn { command_id, .. }
            | Self::Handoff { command_id, .. }
            | Self::SetAutonomy { command_id, .. }
            | Self::ClearTaint { command_id, .. }
            | Self::RevokeDevice { command_id, .. } => *command_id,
        }
    }

    /// Minimum grants. The host must also check session tier, lease, peer,
    /// revocation, and any required gate signature at dispatch time.
    pub fn required_caps(&self) -> DeviceCaps {
        match self {
            Self::Decide { .. } | Self::ClearTaint { .. } => DeviceCaps::DECIDE,
            Self::Steer { .. } | Self::Interrupt { .. } => DeviceCaps::STEER,
            Self::PtyInput { .. } | Self::Resize { .. } => DeviceCaps::PTY_WRITE,
            Self::RequestSnapshot { .. } => DeviceCaps::VIEW,
            Self::Spawn { .. } | Self::Handoff { .. } => DeviceCaps::SPAWN,
            Self::SetAutonomy { .. } | Self::RevokeDevice { .. } => DeviceCaps::ADMIN,
        }
    }
}

/// Separate sequence limits prevent arrays of empty strings from expanding
/// beyond a single 4 KiB allocation on a 32-bit handheld.
pub const MAX_SPAWN_ARGS: usize = 256;
pub const MAX_ENV_VARS: usize = 128;

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
pub struct OperationSpec {
    pub harness: String,
    pub tool_name: String,
    #[serde(deserialize_with = "crate::wire::bounded_vec::<_, _, MAX_SPAWN_ARGS>")]
    pub argv: Vec<String>,
    pub cwd: Option<String>,
    pub repo: Option<String>,
    pub target_path: Option<String>,
    pub content_sha256: Option<[u8; 32]>,
    #[serde(deserialize_with = "crate::wire::bounded_vec::<_, _, MAX_ENV_VARS>")]
    pub env_delta: Vec<(String, String)>,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
pub struct SignedGateDecision {
    pub gate_id: String,
    pub operation_digest: [u8; 32],
    pub decision: GateDecision,
    #[serde(with = "crate::wire::decimal")]
    pub gate_expires_at_ms: i64,
    pub repo: Option<String>,
    pub device_id: [u8; 16],
    pub nonce: [u8; 16],
    pub signature: SignatureBytes,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
pub enum GateDecision {
    Approve,
    Deny,
    Reply(String),
}

/// Pairing metadata is an invitation only. Enrollment requires separate
/// single-use code verification and confirmation by the host or SAS match.
#[derive(Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct PairingOffer {
    pub workspace_id: String,
    pub account_id: String,
    pub host_ed25519_pub: [u8; 32],
    pub host_x25519_pub: [u8; 32],
    pub pairing_code: String,
    #[serde(with = "crate::wire::decimal")]
    pub expires_at_ms: i64,
}

impl core::fmt::Debug for PairingOffer {
    fn fmt(&self, f: &mut core::fmt::Formatter<'_>) -> core::fmt::Result {
        f.debug_struct("PairingOffer")
            .field("expires_at_ms", &self.expires_at_ms)
            .finish_non_exhaustive()
    }
}

#[derive(Clone, Copy, Debug, PartialEq, Serialize, Deserialize)]
pub struct FanOutMetrics {
    pub fan_out: f64,
    pub attention_demand: f64,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
pub enum UserAttentionState {
    Available,
    Focused,
    Away,
    DoNotDisturb,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
pub enum AlertRoute {
    BuzzNow,
    Banner,
    QuietInbox,
}
