//! Managed PTY session with dirty-row coalescing and UID-verified attach/detach socket.

use std::fs;
use std::io::{self, ErrorKind};
use std::os::fd::{AsRawFd, FromRawFd, OwnedFd, RawFd};
use std::os::unix::net::{UnixListener, UnixStream};
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::sync::mpsc::{self, SyncSender, TrySendError};
use std::sync::{Arc, Condvar, Mutex};
use std::thread::{self, JoinHandle};
use std::time::{Duration, Instant};

use crate::grid::{
    MAX_RICH_SNAPSHOT_CHUNK, ScreenGrid, ScrollbackPage, TerminalDiff, chunk_snapshot,
};
use crate::pty::{InterruptMethod, PtyConfig, RawPty, ReadOutcome};
use crate::socket::{
    ControlMessage, FrameReader, MAX_CONTROL_FRAME_BYTES, MAX_RAW_OUTPUT_BYTES, SIZE_LOCKED,
    bind_secure_listener, current_euid, set_cloexec, socket_path, verify_peer_uid, write_frame,
};
use crate::{PtyError, Result};

/// Default coalescing window for dirty-row terminal patch emission (~60 Hz).
pub const DEFAULT_COALESCE_INTERVAL: Duration = Duration::from_millis(16);
const CLIENT_QUEUE_CAP: usize = 128;
/// Per-client frame queue for raw (`AttachRaw`) subscribers.
const RAW_QUEUE_CAP: usize = 1024;
/// Raw PTY bytes retained since spawn for the first raw attach (dropped once exceeded).
const RAW_PRELUDE_CAP: usize = 256 * 1024;

/// Non-blocking `CLOEXEC` self-pipe used to wake `poll(2)` loops immediately.
struct WakePipe {
    read_fd: OwnedFd,
    write_fd: OwnedFd,
}

impl WakePipe {
    fn new() -> Result<Self> {
        let mut fds = [0 as libc::c_int; 2];
        let rc = unsafe { libc::pipe(fds.as_mut_ptr()) };
        if rc != 0 {
            return Err(PtyError::Io(io::Error::last_os_error()));
        }
        let read_fd = unsafe { OwnedFd::from_raw_fd(fds[0]) };
        let write_fd = unsafe { OwnedFd::from_raw_fd(fds[1]) };
        set_cloexec(read_fd.as_raw_fd())?;
        set_cloexec(write_fd.as_raw_fd())?;
        for fd in [read_fd.as_raw_fd(), write_fd.as_raw_fd()] {
            let flags = unsafe { libc::fcntl(fd, libc::F_GETFL) };
            if flags >= 0 {
                let _ = unsafe { libc::fcntl(fd, libc::F_SETFL, flags | libc::O_NONBLOCK) };
            }
        }
        Ok(Self { read_fd, write_fd })
    }

    fn read_raw(&self) -> RawFd {
        self.read_fd.as_raw_fd()
    }

    fn wake(&self) {
        let byte = [1u8];
        let _ = unsafe { libc::write(self.write_fd.as_raw_fd(), byte.as_ptr().cast(), 1) };
    }

    fn drain(&self) {
        let mut buf = [0u8; 64];
        loop {
            let n = unsafe {
                libc::read(
                    self.read_fd.as_raw_fd(),
                    buf.as_mut_ptr().cast(),
                    buf.len(),
                )
            };
            if n <= 0 {
                break;
            }
        }
    }
}

struct Subscriber {
    id: u64,
    tx: SyncSender<ControlMessage>,
}

/// Local raw-byte subscriber (`AttachRaw`). `stale` = a frame was dropped on a
/// full queue, so the next broadcast sends a full `render_ansi` repaint instead.
struct RawSubscriber {
    id: u64,
    tx: SyncSender<ControlMessage>,
    stale: bool,
}

/// Send `bytes` as `<= MAX_RAW_OUTPUT_BYTES` `RawOutput` frames.
fn send_raw_chunks(
    tx: &SyncSender<ControlMessage>,
    bytes: &[u8],
) -> std::result::Result<(), TrySendError<()>> {
    for chunk in bytes.chunks(MAX_RAW_OUTPUT_BYTES) {
        tx.try_send(ControlMessage::RawOutput {
            bytes: chunk.to_vec(),
        })
        .map_err(|err| match err {
            TrySendError::Full(_) => TrySendError::Full(()),
            TrySendError::Disconnected(_) => TrySendError::Disconnected(()),
        })?;
    }
    Ok(())
}

/// Drop the oldest lines of a scrollback page until it fits in one control frame.
fn fit_scrollback_page(mut page: ScrollbackPage) -> ScrollbackPage {
    const BUDGET: usize = MAX_CONTROL_FRAME_BYTES - 1024;
    let sizes: Vec<usize> = page
        .lines
        .iter()
        .map(|line| {
            serde_json::to_vec(line)
                .map(|v| v.len() + 1)
                .unwrap_or(BUDGET)
        })
        .collect();
    let mut total = sizes.iter().fold(0usize, |acc, n| acc.saturating_add(*n));
    let mut drop_n = 0usize;
    while total > BUDGET && drop_n + 1 < page.lines.len() {
        total -= sizes[drop_n];
        drop_n += 1;
    }
    if drop_n > 0 {
        page.lines.drain(..drop_n);
        page.has_more = true;
    }
    page
}

struct SessionState {
    pty: RawPty,
    grid: ScreenGrid,
    subscribers: Vec<Subscriber>,
    raw_subscribers: Vec<RawSubscriber>,
    /// All PTY bytes since spawn (capped); `None` once exceeded or after the first raw attach.
    raw_prelude: Option<Vec<u8>>,
    exit_code: Option<i32>,
    exited: bool,
    next_sub_id: u64,
    next_snapshot_id: u64,
}

impl SessionState {
    /// Feed PTY output into the grid, the raw prelude and every raw subscriber.
    fn ingest_pty_bytes(&mut self, bytes: &[u8]) {
        if bytes.is_empty() {
            return;
        }
        self.grid.advance(bytes);
        if let Some(prelude) = self.raw_prelude.as_mut() {
            if prelude.len() + bytes.len() > RAW_PRELUDE_CAP {
                self.raw_prelude = None;
            } else {
                prelude.extend_from_slice(bytes);
            }
        }
        if self.raw_subscribers.is_empty() {
            return;
        }
        let grid = &self.grid;
        let mut repaint: Option<Vec<u8>> = None;
        self.raw_subscribers.retain_mut(|sub| {
            let payload: &[u8] = if sub.stale {
                repaint.get_or_insert_with(|| grid.render_ansi())
            } else {
                bytes
            };
            match send_raw_chunks(&sub.tx, payload) {
                Ok(()) => {
                    sub.stale = false;
                    true
                }
                Err(TrySendError::Full(())) => {
                    sub.stale = true;
                    true
                }
                Err(TrySendError::Disconnected(())) => false,
            }
        });
    }

    /// Deliver `Exited` to both diff and raw subscribers.
    fn broadcast_exit(&mut self, code: Option<i32>) {
        let msg = ControlMessage::Exited { code };
        self.broadcast(msg.clone());
        self.raw_subscribers.retain(|sub| {
            !matches!(sub.tx.try_send(msg.clone()), Err(TrySendError::Disconnected(_)))
        });
    }

    /// Take and broadcast a pending diff immediately (no-op without subscribers).
    fn flush_diff(&mut self) {
        if !self.subscribers.is_empty()
            && let Some(diff) = self.grid.take_diff()
        {
            self.broadcast_diff(diff);
        }
    }
    fn broadcast(&mut self, msg: ControlMessage) {
        self.subscribers.retain(|sub| match sub.tx.try_send(msg.clone()) {
            Ok(()) => true,
            Err(TrySendError::Full(_)) => true, // slow client drops patch; can request snapshot
            Err(TrySendError::Disconnected(_)) => false,
        });
    }

    fn broadcast_diff(&mut self, diff: TerminalDiff) {
        if let Ok(frames) = self.snapshot_messages(diff) {
            for frame in frames {
                self.broadcast(frame);
            }
        }
    }

    fn snapshot_messages(&mut self, diff: TerminalDiff) -> Result<Vec<ControlMessage>> {
        let single = ControlMessage::Output { diff: diff.clone() };
        let encoded = serde_json::to_vec(&single)?;
        if encoded.len() <= MAX_CONTROL_FRAME_BYTES {
            return Ok(vec![single]);
        }
        let snapshot_id = self.next_snapshot_id;
        self.next_snapshot_id = self.next_snapshot_id.saturating_add(1);
        // Raw socket chunks are capped at 16_000 bytes so worst-case JSON
        // escaping stays comfortably under MAX_CONTROL_FRAME_BYTES (65_536).
        let chunk_cap = MAX_RICH_SNAPSHOT_CHUNK.min(16_000);
        let chunks = chunk_snapshot(&diff, snapshot_id, chunk_cap)?;
        Ok(chunks
            .into_iter()
            .map(|chunk| ControlMessage::SnapshotChunk { chunk })
            .collect())
    }
}

struct Shared {
    state: Mutex<SessionState>,
    exit_cv: Condvar,
    stop: AtomicBool,
    io_wake: WakePipe,
    accept_wake: WakePipe,
    client_handles: Mutex<Vec<JoinHandle<()>>>,
}

impl Shared {
    fn push_client_handle(&self, handle: JoinHandle<()>) {
        let mut handles = self.client_handles.lock().unwrap_or_else(|e| e.into_inner());
        // Reap already-finished handles so long-running sessions don't accumulate JoinHandles.
        let mut remaining = Vec::with_capacity(handles.len() + 1);
        for h in handles.drain(..) {
            if h.is_finished() {
                let _ = h.join();
            } else {
                remaining.push(h);
            }
        }
        remaining.push(handle);
        *handles = remaining;
    }

    fn join_all_clients(&self) {
        let handles: Vec<JoinHandle<()>> = {
            let mut guard = self.client_handles.lock().unwrap_or_else(|e| e.into_inner());
            std::mem::take(&mut *guard)
        };
        for h in handles {
            let _ = h.join();
        }
    }
}

/// Active Unix PTY session with background reader/coalescer and local attach socket.
pub struct PtySession {
    session_id: String,
    sock_path: PathBuf,
    child_pid: libc::pid_t,
    shared: Arc<Shared>,
    io_thread: Option<JoinHandle<()>>,
    accept_thread: Option<JoinHandle<()>>,
    shut_down: bool,
}

impl PtySession {
    /// Spawn a new managed PTY session and bind `<state_dir>/pty/<16-hex>.sock`.
    pub fn spawn(state_dir: &Path, session_id: &str, config: PtyConfig) -> Result<Self> {
        Self::spawn_with_coalesce(state_dir, session_id, config, DEFAULT_COALESCE_INTERVAL)
    }

    /// Spawn a managed PTY session with a custom dirty-row coalescing interval.
    pub fn spawn_with_coalesce(
        state_dir: &Path,
        session_id: &str,
        config: PtyConfig,
        coalesce_interval: Duration,
    ) -> Result<Self> {
        let sock_path = socket_path(state_dir, session_id)?;
        let listener = bind_secure_listener(&sock_path)?;
        set_nonblocking_listener(&listener)?;

        let pty = RawPty::spawn(&config)?;
        let child_pid = pty.child_pid();
        let grid = ScreenGrid::new(config.cols, config.rows)?;

        let shared = Arc::new(Shared {
            state: Mutex::new(SessionState {
                pty,
                grid,
                subscribers: Vec::new(),
                raw_subscribers: Vec::new(),
                raw_prelude: Some(Vec::new()),
                exit_code: None,
                exited: false,
                next_sub_id: 1,
                next_snapshot_id: 1,
            }),
            exit_cv: Condvar::new(),
            stop: AtomicBool::new(false),
            io_wake: WakePipe::new()?,
            accept_wake: WakePipe::new()?,
            client_handles: Mutex::new(Vec::new()),
        });

        let io_shared = Arc::clone(&shared);
        let io_thread = thread::Builder::new()
            .name("edith-pty-io".to_string())
            .spawn(move || run_io_loop(io_shared, coalesce_interval))
            .map_err(|err| PtyError::Process(format!("failed to start PTY I/O thread: {err}")))?;

        let accept_shared = Arc::clone(&shared);
        let accept_thread = thread::Builder::new()
            .name("edith-pty-accept".to_string())
            .spawn(move || run_accept_loop(accept_shared, listener))
            .map_err(|err| PtyError::Process(format!("failed to start PTY accept thread: {err}")))?;

        Ok(Self {
            session_id: session_id.to_string(),
            sock_path,
            child_pid,
            shared,
            io_thread: Some(io_thread),
            accept_thread: Some(accept_thread),
            shut_down: false,
        })
    }

    pub fn session_id(&self) -> &str {
        &self.session_id
    }

    pub fn socket_path(&self) -> &Path {
        &self.sock_path
    }

    pub fn child_pid(&self) -> libc::pid_t {
        self.child_pid
    }

    /// Write raw bytes to the child PTY through the bounded write queue.
    pub fn send_input(&self, bytes: &[u8]) -> Result<()> {
        let mut st = self.shared.state.lock().unwrap_or_else(|e| e.into_inner());
        if st.exited {
            return Err(PtyError::SessionClosed);
        }
        st.pty.enqueue_input(bytes)?;
        drop(st);
        self.shared.io_wake.wake();
        Ok(())
    }

    /// Resize the PTY and backing [`ScreenGrid`] (validated & rate-limited).
    ///
    /// The resulting full frame is broadcast to diff subscribers immediately.
    pub fn resize(&self, cols: u16, rows: u16) -> Result<()> {
        let mut st = self.shared.state.lock().unwrap_or_else(|e| e.into_inner());
        if st.exited {
            return Err(PtyError::SessionClosed);
        }
        st.pty.resize(cols, rows)?;
        st.grid.resize(cols, rows)?;
        st.flush_diff();
        drop(st);
        self.shared.io_wake.wake();
        Ok(())
    }

    /// Send an interrupt (`VINTR` byte first; `killpg` fallback only when `ISIG` & `fg_pgid > 1`).
    pub fn interrupt(&self) -> Result<InterruptMethod> {
        let mut st = self.shared.state.lock().unwrap_or_else(|e| e.into_inner());
        if st.exited {
            return Err(PtyError::SessionClosed);
        }
        let method = st.pty.interrupt()?;
        drop(st);
        self.shared.io_wake.wake();
        Ok(method)
    }

    /// Export a non-mutating full snapshot of the current [`ScreenGrid`].
    pub fn take_full_snapshot(&self) -> TerminalDiff {
        let st = self.shared.state.lock().unwrap_or_else(|e| e.into_inner());
        st.grid.snapshot()
    }

    /// Take an incremental dirty-row diff from the backing [`ScreenGrid`].
    pub fn take_diff(&self) -> Option<TerminalDiff> {
        let mut st = self.shared.state.lock().unwrap_or_else(|e| e.into_inner());
        st.grid.take_diff()
    }

    /// Acquire or renew the single active writer/resizer lease.
    pub fn acquire_lease(&self, holder_id: &str, ttl: Duration) -> Result<u64> {
        let mut st = self.shared.state.lock().unwrap_or_else(|e| e.into_inner());
        st.pty.acquire_lease(holder_id, ttl)
    }

    /// Renew an active writer/resizer lease.
    pub fn renew_lease(&self, holder_id: &str, token: u64, ttl: Duration) -> Result<()> {
        let mut st = self.shared.state.lock().unwrap_or_else(|e| e.into_inner());
        st.pty.renew_lease(holder_id, token, ttl)
    }

    /// Release an active writer/resizer lease.
    pub fn release_lease(&self, holder_id: &str, token: u64) -> Result<()> {
        let mut st = self.shared.state.lock().unwrap_or_else(|e| e.into_inner());
        st.pty.release_lease(holder_id, token)
    }

    pub fn is_exited(&self) -> bool {
        let st = self.shared.state.lock().unwrap_or_else(|e| e.into_inner());
        st.exited
    }

    pub fn exit_code(&self) -> Option<i32> {
        let st = self.shared.state.lock().unwrap_or_else(|e| e.into_inner());
        st.exit_code
    }

    /// Wait up to `timeout` for the child process to exit and be reaped.
    pub fn wait_for_exit(&self, timeout: Duration) -> Result<Option<i32>> {
        let deadline = Instant::now() + timeout;
        let mut st = self.shared.state.lock().unwrap_or_else(|e| e.into_inner());
        while !st.exited {
            let remaining = deadline.saturating_duration_since(Instant::now());
            if remaining.is_zero() {
                return Ok(None);
            }
            let (guard, _) = self
                .shared
                .exit_cv
                .wait_timeout(st, remaining)
                .unwrap_or_else(|e| e.into_inner());
            st = guard;
        }
        Ok(st.exit_code)
    }

    /// Run in holder mode until the child exits naturally, then clean up and return exit code.
    pub fn run_holder_until_exit(mut self) -> Result<Option<i32>> {
        let code = {
            let mut st = self.shared.state.lock().unwrap_or_else(|e| e.into_inner());
            while !st.exited {
                st = self
                    .shared
                    .exit_cv
                    .wait(st)
                    .unwrap_or_else(|e| e.into_inner());
            }
            st.exit_code
        };
        let _ = self.shutdown();
        Ok(code)
    }

    /// Cleanly stop the session, terminate/reap the child if still running, join threads,
    /// and remove the session socket file.
    pub fn shutdown(&mut self) -> Result<Option<i32>> {
        if self.shut_down {
            return Ok(self.exit_code());
        }
        self.shut_down = true;
        self.shared.stop.store(true, Ordering::SeqCst);
        self.shared.accept_wake.wake();
        self.shared.io_wake.wake();

        if let Some(h) = self.accept_thread.take() {
            let _ = h.join();
        }
        if let Some(h) = self.io_thread.take() {
            let _ = h.join();
        }

        // Disconnect any remaining client writer queues so client threads exit promptly.
        let exit_code = {
            let mut st = self.shared.state.lock().unwrap_or_else(|e| e.into_inner());
            st.subscribers.clear();
            st.raw_subscribers.clear();
            let code = if !st.pty.is_reaped() {
                st.pty.terminate(Duration::from_millis(500)).ok().flatten()
            } else {
                st.pty.exit_code()
            };
            st.exited = true;
            st.exit_code = code.or(st.exit_code);
            st.exit_code
        };
        self.shared.exit_cv.notify_all();
        self.shared.join_all_clients();

        let _ = fs::remove_file(&self.sock_path);
        Ok(exit_code)
    }
}

impl Drop for PtySession {
    fn drop(&mut self) {
        let _ = self.shutdown();
    }
}

fn set_nonblocking_listener(listener: &UnixListener) -> Result<()> {
    listener.set_nonblocking(true)?;
    Ok(())
}

fn run_io_loop(shared: Arc<Shared>, coalesce_interval: Duration) {
    let mut read_buf = [0u8; 4096];
    let mut pending_flush_at: Option<Instant> = None;
    let mut master_eof = false;

    loop {
        if shared.stop.load(Ordering::SeqCst) {
            break;
        }

        let (master_fd, need_pollout) = {
            let st = shared.state.lock().unwrap_or_else(|e| e.into_inner());
            (st.pty.master_fd(), st.pty.has_pending_writes())
        };
        if master_fd < 0 {
            break;
        }

        let mut events = libc::POLLIN;
        if need_pollout {
            events |= libc::POLLOUT;
        }
        let mut fds = [
            libc::pollfd {
                fd: master_fd,
                events,
                revents: 0,
            },
            libc::pollfd {
                fd: shared.io_wake.read_raw(),
                events: libc::POLLIN,
                revents: 0,
            },
        ];

        let timeout_ms: libc::c_int = match pending_flush_at {
            Some(at) => at
                .saturating_duration_since(Instant::now())
                .as_millis()
                .min(500) as libc::c_int,
            None => 200,
        };

        let rc = unsafe { libc::poll(fds.as_mut_ptr(), fds.len() as libc::nfds_t, timeout_ms) };
        if rc < 0 {
            let err = io::Error::last_os_error();
            if err.raw_os_error() == Some(libc::EINTR) {
                continue;
            }
            break;
        }

        if (fds[1].revents & libc::POLLIN) != 0 {
            shared.io_wake.drain();
        }

        let mut st = shared.state.lock().unwrap_or_else(|e| e.into_inner());

        // Retry pending partial tails in the bounded write queue.
        if st.pty.has_pending_writes() {
            let _ = st.pty.flush_write_queue();
        }

        // Drain up to a bounded batch of PTY output so continuous floods never
        // starve shutdown checks or control socket clients.
        let mut got_bytes = false;
        const MAX_READ_ITERS_PER_TICK: usize = 64;
        for _ in 0..MAX_READ_ITERS_PER_TICK {
            match st.pty.read_nonblocking(&mut read_buf) {
                Ok(ReadOutcome::Bytes(n)) => {
                    st.ingest_pty_bytes(&read_buf[..n]);
                    got_bytes = true;
                }
                Ok(ReadOutcome::WouldBlock) => break,
                Ok(ReadOutcome::Eof) => {
                    master_eof = true;
                    break;
                }
                Err(_) => {
                    master_eof = true;
                    break;
                }
            }
        }

        if got_bytes && pending_flush_at.is_none() {
            pending_flush_at = Some(Instant::now() + coalesce_interval);
        }

        // Flush coalesced dirty-row diffs when subscribers exist; always clear
        // the deadline once due so we never spin in a zero-timeout poll loop.
        let flush_due = pending_flush_at.is_some_and(|at| Instant::now() >= at);
        if flush_due || master_eof {
            st.flush_diff();
            pending_flush_at = None;
        }

        // Check for child exit after draining available PTY output without
        // blocking on waitpid() while holding the session mutex.
        if master_eof {
            let mut extra = Vec::new();
            let _ = st.pty.drain_remaining(&mut extra);
            if !extra.is_empty() {
                st.ingest_pty_bytes(&extra);
                st.flush_diff();
            }
            if let Ok(Some(code)) = st.pty.try_reap() {
                st.exited = true;
                st.exit_code = Some(code);
                st.broadcast_exit(Some(code));
                shared.exit_cv.notify_all();
                break;
            }
            drop(st);
            thread::sleep(Duration::from_millis(20));
            continue;
        } else if let Ok(Some(code)) = st.pty.try_reap() {
            // Child exited before master returned EOF: drain any trailing bytes first.
            let mut extra = Vec::new();
            let _ = st.pty.drain_remaining(&mut extra);
            st.ingest_pty_bytes(&extra);
            st.flush_diff();
            st.exited = true;
            st.exit_code = Some(code);
            st.broadcast_exit(Some(code));
            shared.exit_cv.notify_all();
            break;
        }
    }
}

fn run_accept_loop(shared: Arc<Shared>, listener: UnixListener) {
    let expected_uid = current_euid();
    let listener_fd = listener.as_raw_fd();

    loop {
        if shared.stop.load(Ordering::SeqCst) {
            break;
        }
        let mut fds = [
            libc::pollfd {
                fd: listener_fd,
                events: libc::POLLIN,
                revents: 0,
            },
            libc::pollfd {
                fd: shared.accept_wake.read_raw(),
                events: libc::POLLIN,
                revents: 0,
            },
        ];

        let rc = unsafe { libc::poll(fds.as_mut_ptr(), fds.len() as libc::nfds_t, 250) };
        if rc < 0 {
            let err = io::Error::last_os_error();
            if err.raw_os_error() == Some(libc::EINTR) {
                continue;
            }
            break;
        }
        if (fds[1].revents & libc::POLLIN) != 0 {
            shared.accept_wake.drain();
            if shared.stop.load(Ordering::SeqCst) {
                break;
            }
        }
        if (fds[0].revents & libc::POLLIN) == 0 {
            continue;
        }

        loop {
            match listener.accept() {
                Ok((stream, _addr)) => {
                    let _ = set_cloexec(stream.as_raw_fd());
                    // macOS/BSD inherits O_NONBLOCK from the listener; switch back to blocking
                    // so SO_RCVTIMEO/SO_SNDTIMEO work cleanly in the client thread.
                    let _ = stream.set_nonblocking(false);
                    if verify_peer_uid(&stream, expected_uid).is_err() {
                        drop(stream);
                        continue;
                    }
                    let client_shared = Arc::clone(&shared);
                    if let Ok(handle) = thread::Builder::new()
                        .name("edith-pty-client".to_string())
                        .spawn(move || handle_client(client_shared, stream))
                    {
                        shared.push_client_handle(handle);
                    }
                }
                Err(err) if err.kind() == ErrorKind::WouldBlock => break,
                Err(err) if err.kind() == ErrorKind::Interrupted => continue,
                Err(_) => break,
            }
        }
    }
}

/// Lazily-started per-client writer thread. The queue capacity is fixed by the
/// first frame that needs a reply (`AttachRaw` => 1024, otherwise 128).
struct ClientWriter {
    stream: Option<UnixStream>,
    closed: Arc<AtomicBool>,
    tx: Option<SyncSender<ControlMessage>>,
    handle: Option<JoinHandle<()>>,
}

impl ClientWriter {
    fn new(stream: UnixStream, closed: Arc<AtomicBool>) -> Self {
        Self {
            stream: Some(stream),
            closed,
            tx: None,
            handle: None,
        }
    }

    fn tx(&mut self, cap: usize) -> Option<SyncSender<ControlMessage>> {
        if self.tx.is_none() {
            let mut writer_stream = self.stream.take()?;
            let (tx, rx) = mpsc::sync_channel::<ControlMessage>(cap);
            let writer_closed = Arc::clone(&self.closed);
            let handle = thread::Builder::new()
                .name("edith-pty-cwrite".to_string())
                .spawn(move || {
                    while let Ok(msg) = rx.recv() {
                        if write_frame(&mut writer_stream, &msg).is_err() {
                            break;
                        }
                        if writer_closed.load(Ordering::SeqCst) {
                            break;
                        }
                    }
                    let _ = writer_stream.shutdown(std::net::Shutdown::Both);
                })
                .ok()?;
            self.handle = Some(handle);
            self.tx = Some(tx);
        }
        self.tx.clone()
    }

    fn finish(mut self) {
        self.closed.store(true, Ordering::SeqCst);
        self.tx = None;
        if let Some(stream) = self.stream.take() {
            let _ = stream.shutdown(std::net::Shutdown::Both);
        }
        if let Some(h) = self.handle.take() {
            let _ = h.join();
        }
    }
}

fn send_error(tx: &SyncSender<ControlMessage>, message: impl Into<String>) {
    let _ = tx.try_send(ControlMessage::Error {
        message: message.into(),
    });
}

fn handle_client(shared: Arc<Shared>, stream: UnixStream) {
    let _ = stream.set_read_timeout(Some(Duration::from_millis(200)));
    let _ = stream.set_write_timeout(Some(Duration::from_secs(2)));
    let Ok(mut reader) = stream.try_clone() else {
        return;
    };
    let mut writer = ClientWriter::new(stream, Arc::new(AtomicBool::new(false)));

    let mut sub_id: Option<u64> = None;
    let mut raw_id: Option<u64> = None;
    let mut frame_reader = FrameReader::new();
    let client_label = format!("sock-client-{}", NEXT_CLIENT_LABEL.fetch_add(1, Ordering::Relaxed));

    loop {
        if shared.stop.load(Ordering::SeqCst) {
            break;
        }
        let msg = match frame_reader.read_frame(&mut reader) {
            Ok(Some(msg)) => msg,
            Ok(None) => break,
            Err(PtyError::Io(err))
                if err.kind() == ErrorKind::WouldBlock || err.kind() == ErrorKind::TimedOut =>
            {
                continue;
            }
            Err(_) => break,
        };
        let cap = if matches!(msg, ControlMessage::AttachRaw) {
            RAW_QUEUE_CAP
        } else {
            CLIENT_QUEUE_CAP
        };
        let Some(tx) = writer.tx(cap) else {
            break;
        };
        // The local raw terminal is the authority: it bypasses the writer lease.
        let is_raw = raw_id.is_some();
        match msg {
            ControlMessage::Attach => {
                let mut st = shared.state.lock().unwrap_or_else(|e| e.into_inner());
                if let Some(id) = raw_id.take() {
                    st.raw_subscribers.retain(|sub| sub.id != id);
                }
                let had_subscribers = !st.subscribers.is_empty();
                if had_subscribers && let Some(diff) = st.grid.take_diff() {
                    st.broadcast_diff(diff);
                }
                let snap = if had_subscribers {
                    st.grid.snapshot()
                } else {
                    st.grid.take_full_snapshot()
                };
                if sub_id.is_none() {
                    let id = st.next_sub_id;
                    st.next_sub_id = st.next_sub_id.saturating_add(1);
                    st.subscribers.push(Subscriber {
                        id,
                        tx: tx.clone(),
                    });
                    sub_id = Some(id);
                }
                if let Ok(frames) = st.snapshot_messages(snap) {
                    for frame in frames {
                        let _ = tx.try_send(frame);
                    }
                }
                if st.exited {
                    let _ = tx.try_send(ControlMessage::Exited { code: st.exit_code });
                }
            }
            ControlMessage::AttachRaw => {
                // Repaint + register atomically w.r.t. the io thread (same lock),
                // so no PTY byte is lost or duplicated between them.
                let mut st = shared.state.lock().unwrap_or_else(|e| e.into_inner());
                if let Some(id) = sub_id.take() {
                    st.subscribers.retain(|sub| sub.id != id);
                }
                if let Some(id) = raw_id.take() {
                    st.raw_subscribers.retain(|sub| sub.id != id);
                }
                let repaint = match st.raw_prelude.take() {
                    Some(prelude) => prelude,
                    None => st.grid.render_ansi(),
                };
                let stale = send_raw_chunks(&tx, &repaint).is_err();
                let id = st.next_sub_id;
                st.next_sub_id = st.next_sub_id.saturating_add(1);
                st.raw_subscribers.push(RawSubscriber {
                    id,
                    tx: tx.clone(),
                    stale,
                });
                raw_id = Some(id);
                if st.exited {
                    let _ = tx.try_send(ControlMessage::Exited { code: st.exit_code });
                }
            }
            ControlMessage::Input { bytes } => {
                let mut st = shared.state.lock().unwrap_or_else(|e| e.into_inner());
                if st.exited {
                    let _ = tx.try_send(ControlMessage::Exited { code: st.exit_code });
                    continue;
                }
                if !is_raw && let Err(err) = st.pty.check_writer_authorized(Some(&client_label)) {
                    send_error(&tx, err.to_string());
                    continue;
                }
                if let Err(err) = st.pty.enqueue_input(&bytes) {
                    send_error(&tx, err.to_string());
                } else {
                    drop(st);
                    shared.io_wake.wake();
                }
            }
            ControlMessage::Resize { cols, rows } => {
                let mut st = shared.state.lock().unwrap_or_else(|e| e.into_inner());
                if st.exited {
                    continue;
                }
                if !is_raw {
                    if !st.raw_subscribers.is_empty() {
                        send_error(&tx, SIZE_LOCKED);
                        continue;
                    }
                    if let Err(err) = st.pty.check_writer_authorized(Some(&client_label)) {
                        send_error(&tx, err.to_string());
                        continue;
                    }
                }
                match st.pty.resize(cols, rows) {
                    Ok(()) => {
                        if let Err(err) = st.grid.resize(cols, rows) {
                            send_error(&tx, err.to_string());
                        } else {
                            st.flush_diff();
                            drop(st);
                            shared.io_wake.wake();
                        }
                    }
                    Err(err) => send_error(&tx, err.to_string()),
                }
            }
            ControlMessage::Interrupt => {
                let mut st = shared.state.lock().unwrap_or_else(|e| e.into_inner());
                if !st.exited {
                    if !is_raw
                        && let Err(err) = st.pty.check_writer_authorized(Some(&client_label))
                    {
                        send_error(&tx, err.to_string());
                        continue;
                    }
                    if let Err(err) = st.pty.interrupt() {
                        send_error(&tx, err.to_string());
                    } else {
                        drop(st);
                        shared.io_wake.wake();
                    }
                }
            }
            ControlMessage::RequestSnapshot => {
                let mut st = shared.state.lock().unwrap_or_else(|e| e.into_inner());
                let snap = st.grid.snapshot();
                if let Ok(frames) = st.snapshot_messages(snap) {
                    for frame in frames {
                        let _ = tx.try_send(frame);
                    }
                }
            }
            ControlMessage::RequestScrollback { before_seq, limit } => {
                let page = {
                    let st = shared.state.lock().unwrap_or_else(|e| e.into_inner());
                    st.grid.scrollback_page(before_seq, limit)
                };
                let _ = tx.try_send(ControlMessage::Scrollback {
                    page: fit_scrollback_page(page),
                });
            }
            ControlMessage::Detach => {
                break;
            }
            _ => send_error(&tx, "unexpected control message from client"),
        }
    }

    {
        let mut st = shared.state.lock().unwrap_or_else(|e| e.into_inner());
        if let Some(id) = sub_id {
            st.subscribers.retain(|sub| sub.id != id);
        }
        if let Some(id) = raw_id {
            st.raw_subscribers.retain(|sub| sub.id != id);
        }
    }
    drop(reader);
    writer.finish();
}

static NEXT_CLIENT_LABEL: AtomicU64 = AtomicU64::new(1);

/// Local client attached to a running [`PtySession`] over its Unix domain socket.
pub struct PtyAttachClient {
    stream: UnixStream,
    reader: FrameReader,
}

impl PtyAttachClient {
    /// Connect to `<state_dir>/pty/<16-hex>.sock`, verify host UID, and send `Attach`.
    pub fn connect(state_dir: &Path, session_id: &str) -> Result<Self> {
        let path = socket_path(state_dir, session_id)?;
        Self::connect_path(&path)
    }

    /// Connect to an explicit Unix socket path, verify host UID, and send `Attach`.
    pub fn connect_path(path: &Path) -> Result<Self> {
        Self::connect_with(path, &ControlMessage::Attach)
    }

    /// Connect to `<state_dir>/pty/<16-hex>.sock` as a local raw terminal
    /// (`AttachRaw`): receives an ANSI repaint, then live `RawOutput` bytes.
    /// Requires a holder with [`crate::HOLDER_PROTO_VERSION`] `>= 2`.
    pub fn connect_raw(state_dir: &Path, session_id: &str) -> Result<Self> {
        let path = socket_path(state_dir, session_id)?;
        Self::connect_raw_path(&path)
    }

    /// Connect to an explicit Unix socket path and send `AttachRaw`.
    pub fn connect_raw_path(path: &Path) -> Result<Self> {
        Self::connect_with(path, &ControlMessage::AttachRaw)
    }

    fn connect_with(path: &Path, hello: &ControlMessage) -> Result<Self> {
        let mut stream = UnixStream::connect(path)?;
        set_cloexec(stream.as_raw_fd())?;
        verify_peer_uid(&stream, current_euid())?;
        stream.set_read_timeout(Some(Duration::from_secs(5)))?;
        stream.set_write_timeout(Some(Duration::from_secs(2)))?;
        write_frame(&mut stream, hello)?;
        Ok(Self {
            stream,
            reader: FrameReader::new(),
        })
    }

    /// Clone the underlying socket (e.g. one handle for reading, one for writing).
    /// Socket options such as read timeouts are shared between clones.
    pub fn try_clone(&self) -> Result<Self> {
        Ok(Self {
            stream: self.stream.try_clone()?,
            reader: FrameReader::new(),
        })
    }

    /// Raw file descriptor of the control socket (for `poll(2)` loops).
    pub fn raw_fd(&self) -> RawFd {
        self.stream.as_raw_fd()
    }

    /// Request up to `limit` (1..=200) scrollback lines older than `before_seq`;
    /// the holder replies with `Scrollback { page }` to this client only.
    pub fn request_scrollback(&mut self, before_seq: Option<u64>, limit: u16) -> Result<()> {
        write_frame(
            &mut self.stream,
            &ControlMessage::RequestScrollback { before_seq, limit },
        )
    }

    pub fn set_read_timeout(&self, timeout: Option<Duration>) -> Result<()> {
        self.stream.set_read_timeout(timeout)?;
        Ok(())
    }

    pub fn send_input(&mut self, bytes: &[u8]) -> Result<()> {
        write_frame(
            &mut self.stream,
            &ControlMessage::Input {
                bytes: bytes.to_vec(),
            },
        )
    }

    pub fn resize(&mut self, cols: u16, rows: u16) -> Result<()> {
        write_frame(&mut self.stream, &ControlMessage::Resize { cols, rows })
    }

    pub fn interrupt(&mut self) -> Result<()> {
        write_frame(&mut self.stream, &ControlMessage::Interrupt)
    }

    pub fn request_snapshot(&mut self) -> Result<()> {
        write_frame(&mut self.stream, &ControlMessage::RequestSnapshot)
    }

    pub fn read_message(&mut self) -> Result<Option<ControlMessage>> {
        self.reader.read_frame(&mut self.stream)
    }

    /// Detach cleanly without killing or stopping the remote PTY session.
    pub fn detach(mut self) -> Result<()> {
        let _ = write_frame(&mut self.stream, &ControlMessage::Detach);
        let _ = self.stream.shutdown(std::net::Shutdown::Both);
        Ok(())
    }
}
