//! Crash-surviving Unix PTY hypervisor for Edith Universal Remote Control.
//!
//! Provides:
//! - [`grid`]: VT-backed [`ScreenGrid`] with dirty-row revision tracking,
//!   alternate screen buffer, bounded scrollback, and chunkable snapshots.
//! - [`socket`]: Owner-only `0700` Unix domain socket setup, 16-hex SHA-256
//!   short filenames, peer UID verification (`getpeereid` / `SO_PEERCRED`),
//!   safe stale-socket cleanup, and bounded length-prefixed JSON control frames.
//! - [`pty`]: Safe non-blocking Unix PTY spawn (`openpty` + async-signal-safe
//!   `pre_exec`), bounded input write queue, `VINTR`-first interrupt handling,
//!   single writer/resizer lease, rate-limited resize, and exact-PID reaping.
//! - [`session`]: [`PtySession`] owning child, I/O coalescing loop, and local
//!   attach/detach socket server, plus [`PtyAttachClient`].

pub mod grid;
pub mod pty;
pub mod session;
pub mod socket;

use std::fmt;
use std::io;
use std::path::PathBuf;

pub use grid::{
    ATTR_BOLD, ATTR_DIM, ATTR_INVERSE, ATTR_STRIKE, ATTR_UNDERLINE, DEFAULT_SCROLLBACK_LIMIT,
    DirtyRow, MAX_COLS, MAX_EPAPER_SNAPSHOT_CHUNK, MAX_RICH_SNAPSHOT_CHUNK, MAX_ROWS,
    MAX_SCROLLBACK_BYTES, MAX_SCROLLBACK_PAGE_LINES, MAX_SCROLLED_PER_DIFF,
    MAX_STYLE_RUNS_PER_ROW, MIN_COLS, MIN_ROWS, Pen, RowStyle, ScreenGrid, ScrollLine,
    ScrollbackPage, SnapshotAssembler, SnapshotChunk, StyleRun, TerminalDiff, chunk_snapshot,
    chunk_snapshot_bytes, validate_dimensions,
};
pub use pty::{
    DEFAULT_RESIZE_MIN_INTERVAL, InterruptMethod, MAX_INPUT_QUEUE_BYTES, PtyConfig, RawPty,
    ReadOutcome,
};
pub use session::{DEFAULT_COALESCE_INTERVAL, PtyAttachClient, PtySession};
pub use socket::{
    ControlMessage, FrameReader, MAX_CONTROL_FRAME_BYTES, MAX_INPUT_BYTES, MAX_RAW_OUTPUT_BYTES,
    SIZE_LOCKED, SOCKET_HASH_HEX_LEN, UNIX_PATH_MAX_PORTABLE, bind_secure_listener, current_euid,
    ensure_secure_dir, pty_socket_dir, read_frame, set_cloexec, socket_filename, socket_path,
    socket_path_in_dir, verify_peer_uid, write_frame,
};

/// Holder control-protocol version. `2` = understands `AttachRaw`,
/// `RawOutput`, `RequestScrollback`/`Scrollback`, size lock and styled diffs.
pub const HOLDER_PROTO_VERSION: u16 = 2;

/// Result alias for `edith-pty` operations.
pub type Result<T> = std::result::Result<T, PtyError>;

/// Errors produced by `edith-pty`.
#[derive(Debug)]
pub enum PtyError {
    /// Underlying OS / I/O error.
    Io(io::Error),
    /// JSON serialization or deserialization error.
    Json(serde_json::Error),
    /// Terminal dimensions outside `20..=400` × `5..=200`.
    InvalidDimensions { cols: u16, rows: u16 },
    /// Unix socket path exceeds platform `sun_path` limit.
    SocketPathTooLong { path: PathBuf, len: usize, max: usize },
    /// Socket directory or path has unsafe ownership, type, or permissions.
    InsecurePath { path: PathBuf, reason: String },
    /// Socket is currently bound to a live listener.
    SocketInUse(PathBuf),
    /// Peer UID did not match expected UID.
    UnauthorizedPeer { expected: u32, actual: u32 },
    /// Control frame or payload exceeded protocol limit.
    FrameTooLarge { len: usize, max: usize },
    /// Malformed or invalid control frame.
    InvalidFrame(String),
    /// Non-blocking PTY write queue reached its 64 KiB cap.
    WriteQueueFull { queued: usize, incoming: usize, max: usize },
    /// Resize requested faster than minimum interval.
    RateLimited(String),
    /// Another client holds the active writer/resizer lease.
    LeaseConflict { holder: String },
    /// Provided lease token or holder does not match the active lease.
    InvalidLease,
    /// Snapshot exceeded chunk limit or assembly failed.
    SnapshotError(String),
    /// Session has already exited or been shut down.
    SessionClosed,
    /// Child process error (e.g. spawn or wait failure).
    Process(String),
}

impl fmt::Display for PtyError {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        match self {
            Self::Io(err) => write!(f, "I/O error: {err}"),
            Self::Json(err) => write!(f, "JSON error: {err}"),
            Self::InvalidDimensions { cols, rows } => {
                write!(
                    f,
                    "invalid terminal dimensions {cols}x{rows} (allowed: {MIN_COLS}..={MAX_COLS} x {MIN_ROWS}..={MAX_ROWS})"
                )
            }
            Self::SocketPathTooLong { path, len, max } => {
                write!(
                    f,
                    "socket path too long ({len} bytes, max < {max}): {}",
                    path.display()
                )
            }
            Self::InsecurePath { path, reason } => {
                write!(f, "insecure path {}: {reason}", path.display())
            }
            Self::SocketInUse(path) => {
                write!(f, "socket already in use: {}", path.display())
            }
            Self::UnauthorizedPeer { expected, actual } => {
                write!(
                    f,
                    "unauthorized socket peer uid {actual} (expected {expected})"
                )
            }
            Self::FrameTooLarge { len, max } => {
                write!(f, "control frame too large ({len} bytes, max {max})")
            }
            Self::InvalidFrame(msg) => write!(f, "invalid control frame: {msg}"),
            Self::WriteQueueFull {
                queued,
                incoming,
                max,
            } => write!(
                f,
                "PTY write queue full (queued {queued} + incoming {incoming} > max {max})"
            ),
            Self::RateLimited(msg) => write!(f, "rate limited: {msg}"),
            Self::LeaseConflict { holder } => {
                write!(f, "writer/resizer lease held by '{holder}'")
            }
            Self::InvalidLease => write!(f, "invalid or expired lease"),
            Self::SnapshotError(msg) => write!(f, "snapshot error: {msg}"),
            Self::SessionClosed => write!(f, "PTY session is closed"),
            Self::Process(msg) => write!(f, "process error: {msg}"),
        }
    }
}

impl std::error::Error for PtyError {
    fn source(&self) -> Option<&(dyn std::error::Error + 'static)> {
        match self {
            Self::Io(err) => Some(err),
            Self::Json(err) => Some(err),
            _ => None,
        }
    }
}

impl From<io::Error> for PtyError {
    fn from(err: io::Error) -> Self {
        Self::Io(err)
    }
}

impl From<serde_json::Error> for PtyError {
    fn from(err: serde_json::Error) -> Self {
        Self::Json(err)
    }
}
