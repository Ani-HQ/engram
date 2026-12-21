//! Low-level safe Unix PTY spawn, non-blocking I/O, interrupt, resize, and reaping.

use std::collections::VecDeque;
use std::io;
use std::os::fd::{AsRawFd, FromRawFd, OwnedFd, RawFd};
use std::os::unix::process::CommandExt;
use std::path::PathBuf;
use std::process::{Command, Stdio};
use std::ptr;
use std::time::{Duration, Instant};

use crate::grid::validate_dimensions;
use crate::socket::set_cloexec;
use crate::{PtyError, Result};

/// Maximum queued outbound bytes waiting for non-blocking PTY master writes (`64 KiB`).
pub const MAX_INPUT_QUEUE_BYTES: usize = 64 * 1024;
/// Default minimum interval between consecutive `TIOCSWINSZ` resizes.
pub const DEFAULT_RESIZE_MIN_INTERVAL: Duration = Duration::from_millis(50);

/// Configuration for spawning a PTY child process.
#[derive(Clone, Debug)]
pub struct PtyConfig {
    pub program: String,
    pub args: Vec<String>,
    pub cwd: Option<PathBuf>,
    pub env: Vec<(String, String)>,
    pub cols: u16,
    pub rows: u16,
    pub term: String,
    pub resize_min_interval: Duration,
}

impl Default for PtyConfig {
    fn default() -> Self {
        Self {
            program: "/bin/sh".to_string(),
            args: Vec::new(),
            cwd: None,
            env: Vec::new(),
            cols: 80,
            rows: 24,
            term: "xterm-256color".to_string(),
            resize_min_interval: DEFAULT_RESIZE_MIN_INTERVAL,
        }
    }
}

/// Outcome of a single non-blocking read from the PTY master.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum ReadOutcome {
    Bytes(usize),
    WouldBlock,
    Eof,
}

/// Method used to deliver an interrupt request to the PTY child.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum InterruptMethod {
    /// Wrote `termios` `VINTR` byte (default `0x03`) directly to master.
    VintrByte(u8),
    /// Fell back to `killpg(fg_pgid, SIGINT)` with `ISIG` enabled and `fg_pgid > 1`.
    KillPg(libc::pid_t),
}

#[derive(Clone, Debug)]
struct LeaseState {
    holder_id: String,
    token: u64,
    expires_at: Instant,
}

/// Low-level Unix PTY owning the master fd, child PID, write queue, and writer lease.
pub struct RawPty {
    master: Option<OwnedFd>,
    child_pid: libc::pid_t,
    reaped: bool,
    exit_code: Option<i32>,
    write_queue: VecDeque<u8>,
    cols: u16,
    rows: u16,
    last_resize: Option<Instant>,
    resize_min_interval: Duration,
    lease: Option<LeaseState>,
    next_lease_token: u64,
}

fn is_would_block(errno: Option<i32>) -> bool {
    errno == Some(libc::EAGAIN) || errno == Some(libc::EWOULDBLOCK)
}

fn set_nonblocking(fd: RawFd) -> Result<()> {
    let flags = unsafe { libc::fcntl(fd, libc::F_GETFL) };
    if flags < 0 {
        return Err(PtyError::Io(io::Error::last_os_error()));
    }
    if (flags & libc::O_NONBLOCK) == 0 {
        let rc = unsafe { libc::fcntl(fd, libc::F_SETFL, flags | libc::O_NONBLOCK) };
        if rc < 0 {
            return Err(PtyError::Io(io::Error::last_os_error()));
        }
    }
    Ok(())
}

fn decode_wait_status(status: libc::c_int) -> i32 {
    if libc::WIFEXITED(status) {
        libc::WEXITSTATUS(status)
    } else if libc::WIFSIGNALED(status) {
        128 + libc::WTERMSIG(status)
    } else {
        status
    }
}

/// Reset a signal handler to `SIG_DFL` using async-signal-safe `sigaction`.
///
/// # Safety
/// Must only be called with a valid signal number.
unsafe fn reset_signal_default(sig: libc::c_int) {
    let mut act: libc::sigaction = unsafe { std::mem::zeroed() };
    act.sa_sigaction = libc::SIG_DFL;
    act.sa_flags = 0;
    unsafe {
        libc::sigemptyset(&mut act.sa_mask);
        libc::sigaction(sig, &act, ptr::null_mut());
    }
}

impl RawPty {
    /// Spawn a child process attached to a newly allocated Unix PTY.
    pub fn spawn(config: &PtyConfig) -> Result<Self> {
        validate_dimensions(config.cols, config.rows)?;

        let mut master_raw: libc::c_int = -1;
        let mut slave_raw: libc::c_int = -1;
        let ws = libc::winsize {
            ws_row: config.rows,
            ws_col: config.cols,
            ws_xpixel: 0,
            ws_ypixel: 0,
        };

        let rc = unsafe {
            libc::openpty(
                &mut master_raw,
                &mut slave_raw,
                ptr::null_mut(),
                ptr::null_mut(),
                &ws as *const libc::winsize as *mut libc::winsize,
            )
        };
        if rc != 0 {
            return Err(PtyError::Io(io::Error::last_os_error()));
        }

        // Immediately wrap both descriptors in OwnedFd so every error path closes them.
        let master = unsafe { OwnedFd::from_raw_fd(master_raw) };
        let slave = unsafe { OwnedFd::from_raw_fd(slave_raw) };

        set_cloexec(master.as_raw_fd())?;
        set_cloexec(slave.as_raw_fd())?;
        set_nonblocking(master.as_raw_fd())?;

        let master_fd_for_child = master.as_raw_fd();
        let slave_fd_for_child = slave.as_raw_fd();

        let mut cmd = Command::new(&config.program);
        cmd.args(&config.args)
            .stdin(Stdio::null())
            .stdout(Stdio::null())
            .stderr(Stdio::null())
            .env("TERM", &config.term);

        if let Some(cwd) = &config.cwd {
            cmd.current_dir(cwd);
        }
        for (k, v) in &config.env {
            cmd.env(k, v);
        }

        // SAFETY: Closure performs strictly async-signal-safe syscalls only.
        unsafe {
            cmd.pre_exec(move || {
                if libc::setsid() < 0 {
                    return Err(io::Error::last_os_error());
                }
                if libc::ioctl(slave_fd_for_child, libc::TIOCSCTTY as _, 0) < 0 {
                    return Err(io::Error::last_os_error());
                }
                for target_fd in [libc::STDIN_FILENO, libc::STDOUT_FILENO, libc::STDERR_FILENO] {
                    if slave_fd_for_child == target_fd {
                        // POSIX dup2(fd, fd) is a no-op and preserves FD_CLOEXEC.
                        if libc::fcntl(target_fd, libc::F_SETFD, 0) < 0 {
                            return Err(io::Error::last_os_error());
                        }
                    } else if libc::dup2(slave_fd_for_child, target_fd) < 0 {
                        return Err(io::Error::last_os_error());
                    }
                }
                reset_signal_default(libc::SIGINT);
                reset_signal_default(libc::SIGPIPE);
                reset_signal_default(libc::SIGQUIT);
                reset_signal_default(libc::SIGHUP);
                reset_signal_default(libc::SIGTSTP);

                if slave_fd_for_child > libc::STDERR_FILENO {
                    libc::close(slave_fd_for_child);
                }
                if master_fd_for_child > libc::STDERR_FILENO {
                    libc::close(master_fd_for_child);
                }
                Ok(())
            });
        }

        let child = cmd
            .spawn()
            .map_err(|err| PtyError::Process(format!("failed to spawn '{}': {err}", config.program)))?;
        let child_pid = child.id() as libc::pid_t;

        // Close slave end in parent immediately so master observes EOF/EIO when child exits.
        drop(slave);
        drop(child);

        Ok(Self {
            master: Some(master),
            child_pid,
            reaped: false,
            exit_code: None,
            write_queue: VecDeque::new(),
            cols: config.cols,
            rows: config.rows,
            last_resize: None,
            resize_min_interval: config.resize_min_interval,
            lease: None,
            next_lease_token: 1,
        })
    }

    pub fn master_fd(&self) -> RawFd {
        self.master.as_ref().map(|m| m.as_raw_fd()).unwrap_or(-1)
    }

    pub fn child_pid(&self) -> libc::pid_t {
        self.child_pid
    }

    pub fn size(&self) -> (u16, u16) {
        (self.cols, self.rows)
    }

    pub fn is_reaped(&self) -> bool {
        self.reaped
    }

    pub fn exit_code(&self) -> Option<i32> {
        self.exit_code
    }

    pub fn has_pending_writes(&self) -> bool {
        !self.write_queue.is_empty()
    }

    pub fn queued_write_bytes(&self) -> usize {
        self.write_queue.len()
    }

    /// Perform a single non-blocking read from the PTY master.
    ///
    /// On macOS/BSD, `EIO` after the slave closes is normalized to [`ReadOutcome::Eof`].
    pub fn read_nonblocking(&mut self, buf: &mut [u8]) -> Result<ReadOutcome> {
        let fd = self.master_fd();
        if fd < 0 {
            return Ok(ReadOutcome::Eof);
        }
        loop {
            let n = unsafe { libc::read(fd, buf.as_mut_ptr().cast(), buf.len()) };
            if n > 0 {
                return Ok(ReadOutcome::Bytes(n as usize));
            }
            if n == 0 {
                return Ok(ReadOutcome::Eof);
            }
            let err = io::Error::last_os_error();
            let code = err.raw_os_error();
            if code == Some(libc::EINTR) {
                continue;
            }
            if is_would_block(code) {
                return Ok(ReadOutcome::WouldBlock);
            }
            if code == Some(libc::EIO) {
                return Ok(ReadOutcome::Eof);
            }
            return Err(PtyError::Io(err));
        }
    }

    /// Enqueue input bytes into the bounded write queue (`<= 64 KiB`) and flush non-blocking.
    pub fn enqueue_input(&mut self, bytes: &[u8]) -> Result<usize> {
        let queued = self.write_queue.len();
        if queued.saturating_add(bytes.len()) > MAX_INPUT_QUEUE_BYTES {
            return Err(PtyError::WriteQueueFull {
                queued,
                incoming: bytes.len(),
                max: MAX_INPUT_QUEUE_BYTES,
            });
        }
        self.write_queue.extend(bytes);
        self.flush_write_queue()
    }

    /// Retry pending partial tails in the bounded write queue without blocking.
    pub fn flush_write_queue(&mut self) -> Result<usize> {
        let fd = self.master_fd();
        if fd < 0 {
            return Err(PtyError::SessionClosed);
        }
        let mut total_written = 0usize;
        while !self.write_queue.is_empty() {
            let (first, _) = self.write_queue.as_slices();
            if first.is_empty() {
                self.write_queue.make_contiguous();
                continue;
            }
            let n = unsafe { libc::write(fd, first.as_ptr().cast(), first.len()) };
            if n > 0 {
                let written = n as usize;
                self.write_queue.drain(..written);
                total_written += written;
                continue;
            }
            if n == 0 {
                break;
            }
            let err = io::Error::last_os_error();
            let code = err.raw_os_error();
            if code == Some(libc::EINTR) {
                continue;
            }
            if is_would_block(code) {
                break;
            }
            return Err(PtyError::Io(err));
        }
        Ok(total_written)
    }

    /// Read current `termios` `VINTR` byte (default `0x03`) and write it to the master.
    ///
    /// Only falls back to `killpg(fg_pgid, SIGINT)` if writing `VINTR` fails, `ISIG` is
    /// set in `c_lflag`, and `tcgetpgrp(master) > 1`.
    pub fn interrupt(&mut self) -> Result<InterruptMethod> {
        let fd = self.master_fd();
        if fd < 0 {
            return Err(PtyError::SessionClosed);
        }
        let mut termios: libc::termios = unsafe { std::mem::zeroed() };
        let have_termios = unsafe { libc::tcgetattr(fd, &mut termios) } == 0;
        let vintr = if have_termios {
            let raw = termios.c_cc[libc::VINTR];
            // 0xFF (_POSIX_VDISABLE on BSD/macOS) or 0 means disabled; default to Ctrl-C.
            if raw == 0 || raw == 0xFF { 0x03 } else { raw }
        } else {
            0x03
        };

        // Write VINTR directly when the write queue is empty so it never gets
        // stuck behind blocked input; only report VintrByte if the single byte
        // was actually accepted by the kernel tty line discipline.
        if !self.has_pending_writes() {
            loop {
                let rc = unsafe { libc::write(fd, (&vintr as *const u8).cast(), 1) };
                if rc == 1 {
                    return Ok(InterruptMethod::VintrByte(vintr));
                }
                if rc < 0 {
                    let err = io::Error::last_os_error();
                    if err.kind() == io::ErrorKind::Interrupted {
                        continue;
                    }
                }
                break;
            }
        }

        if have_termios && (termios.c_lflag & libc::ISIG) != 0 {
            let mut fg_pgid = unsafe { libc::tcgetpgrp(fd) };
            let self_pgid = unsafe { libc::getpgrp() };
            // On macOS/BSD tcgetpgrp(master_fd) can return -1 (ENOTTY) because
            // the master is not the daemon's controlling tty; fall back to child_pid.
            if fg_pgid <= 1 && !self.reaped {
                fg_pgid = self.child_pid;
            }
            if fg_pgid > 1 && fg_pgid != self_pgid {
                let rc = unsafe { libc::killpg(fg_pgid, libc::SIGINT) };
                if rc == 0 {
                    return Ok(InterruptMethod::KillPg(fg_pgid));
                }
                return Err(PtyError::Io(io::Error::last_os_error()));
            }
        }

        Err(PtyError::Process(
            "failed to deliver VINTR and ISIG killpg fallback unavailable".to_string(),
        ))
    }

    /// Validate and rate-limit a PTY resize (`TIOCSWINSZ`).
    pub fn resize(&mut self, cols: u16, rows: u16) -> Result<()> {
        validate_dimensions(cols, rows)?;
        let fd = self.master_fd();
        if fd < 0 {
            return Err(PtyError::SessionClosed);
        }
        let now = Instant::now();
        if let Some(last) = self.last_resize
            && now.duration_since(last) < self.resize_min_interval
        {
            return Err(PtyError::RateLimited(format!(
                "resize called within {:?}",
                self.resize_min_interval
            )));
        }
        let ws = libc::winsize {
            ws_row: rows,
            ws_col: cols,
            ws_xpixel: 0,
            ws_ypixel: 0,
        };
        let rc = unsafe { libc::ioctl(fd, libc::TIOCSWINSZ as _, &ws) };
        if rc != 0 {
            return Err(PtyError::Io(io::Error::last_os_error()));
        }
        self.cols = cols;
        self.rows = rows;
        self.last_resize = Some(now);
        Ok(())
    }

    fn clear_expired_lease(&mut self) {
        if let Some(lease) = &self.lease
            && Instant::now() >= lease.expires_at
        {
            self.lease = None;
        }
    }

    /// Acquire or renew the single active writer/resizer lease.
    pub fn acquire_lease(&mut self, holder_id: impl Into<String>, ttl: Duration) -> Result<u64> {
        self.clear_expired_lease();
        let expires_at = Instant::now()
            .checked_add(ttl)
            .ok_or_else(|| PtyError::InvalidLease)?;
        let holder = holder_id.into();
        if let Some(active) = &mut self.lease {
            if active.holder_id == holder {
                active.expires_at = expires_at;
                return Ok(active.token);
            }
            return Err(PtyError::LeaseConflict {
                holder: active.holder_id.clone(),
            });
        }
        let token = self.next_lease_token;
        self.next_lease_token = self.next_lease_token.saturating_add(1);
        self.lease = Some(LeaseState {
            holder_id: holder,
            token,
            expires_at,
        });
        Ok(token)
    }

    /// Renew an existing active writer/resizer lease.
    pub fn renew_lease(&mut self, holder_id: &str, token: u64, ttl: Duration) -> Result<()> {
        self.clear_expired_lease();
        let expires_at = Instant::now()
            .checked_add(ttl)
            .ok_or_else(|| PtyError::InvalidLease)?;
        let Some(active) = &mut self.lease else {
            return Err(PtyError::InvalidLease);
        };
        if active.holder_id != holder_id || active.token != token {
            return Err(PtyError::InvalidLease);
        }
        active.expires_at = expires_at;
        Ok(())
    }

    /// Release an existing active writer/resizer lease.
    pub fn release_lease(&mut self, holder_id: &str, token: u64) -> Result<()> {
        self.clear_expired_lease();
        let Some(active) = &self.lease else {
            return Err(PtyError::InvalidLease);
        };
        if active.holder_id != holder_id || active.token != token {
            return Err(PtyError::InvalidLease);
        }
        self.lease = None;
        Ok(())
    }

    /// Current active non-expired lease holder, if any.
    pub fn active_lease(&mut self) -> Option<String> {
        self.clear_expired_lease();
        self.lease.as_ref().map(|l| l.holder_id.clone())
    }

    /// Verify whether `caller_id` is authorized to write/resize right now.
    pub fn check_writer_authorized(&mut self, caller_id: Option<&str>) -> Result<()> {
        self.clear_expired_lease();
        if let Some(active) = &self.lease
            && caller_id != Some(active.holder_id.as_str())
        {
            return Err(PtyError::LeaseConflict {
                holder: active.holder_id.clone(),
            });
        }
        Ok(())
    }

    /// Drain up to a bounded batch of buffered output bytes from the PTY master
    /// so a chatty grandchild holding the slave open cannot stall shutdown or OOM.
    pub fn drain_remaining(&mut self, out: &mut Vec<u8>) -> Result<usize> {
        const MAX_DRAIN_ITERS: usize = 64;
        let mut buf = [0u8; 4096];
        let mut total = 0usize;
        for _ in 0..MAX_DRAIN_ITERS {
            match self.read_nonblocking(&mut buf)? {
                ReadOutcome::Bytes(n) => {
                    out.extend_from_slice(&buf[..n]);
                    total += n;
                }
                ReadOutcome::WouldBlock | ReadOutcome::Eof => break,
            }
        }
        Ok(total)
    }

    fn discard_remaining(&mut self) {
        const MAX_DISCARD_ITERS: usize = 64;
        let mut buf = [0u8; 4096];
        for _ in 0..MAX_DISCARD_ITERS {
            match self.read_nonblocking(&mut buf) {
                Ok(ReadOutcome::Bytes(_)) => continue,
                _ => break,
            }
        }
    }

    /// Non-blocking `waitpid(child_pid, WNOHANG)`.
    pub fn try_reap(&mut self) -> Result<Option<i32>> {
        if self.reaped {
            return Ok(self.exit_code);
        }
        let mut status: libc::c_int = 0;
        let rc = unsafe { libc::waitpid(self.child_pid, &mut status, libc::WNOHANG) };
        if rc == 0 {
            return Ok(None);
        }
        if rc < 0 {
            let err = io::Error::last_os_error();
            if err.raw_os_error() == Some(libc::ECHILD) {
                self.reaped = true;
                return Ok(self.exit_code);
            }
            return Err(PtyError::Io(err));
        }
        let code = decode_wait_status(status);
        self.reaped = true;
        self.exit_code = Some(code);
        Ok(Some(code))
    }

    /// Blocking `waitpid(child_pid, 0)` retrying on `EINTR`.
    pub fn reap_blocking(&mut self) -> Result<Option<i32>> {
        if self.reaped {
            return Ok(self.exit_code);
        }
        loop {
            let mut status: libc::c_int = 0;
            let rc = unsafe { libc::waitpid(self.child_pid, &mut status, 0) };
            if rc < 0 {
                let err = io::Error::last_os_error();
                if err.raw_os_error() == Some(libc::EINTR) {
                    continue;
                }
                if err.raw_os_error() == Some(libc::ECHILD) {
                    self.reaped = true;
                    return Ok(self.exit_code);
                }
                return Err(PtyError::Io(err));
            }
            let code = decode_wait_status(status);
            self.reaped = true;
            self.exit_code = Some(code);
            return Ok(Some(code));
        }
    }

    /// Send a signal to the foreground process group (if distinct) and child process group.
    pub fn signal(&self, sig: libc::c_int) -> Result<()> {
        if self.reaped {
            return Ok(());
        }
        let self_pgid = unsafe { libc::getpgrp() };
        let fd = self.master_fd();
        if fd >= 0 {
            let fg_pgid = unsafe { libc::tcgetpgrp(fd) };
            if fg_pgid > 1 && fg_pgid != self_pgid && fg_pgid != self.child_pid {
                let _ = unsafe { libc::killpg(fg_pgid, sig) };
            }
        }
        let rc = unsafe { libc::killpg(self.child_pid, sig) };
        if rc == 0 {
            return Ok(());
        }
        let err = io::Error::last_os_error();
        if err.raw_os_error() == Some(libc::ESRCH) {
            return Ok(());
        }
        let rc_pid = unsafe { libc::kill(self.child_pid, sig) };
        if rc_pid == 0 {
            Ok(())
        } else {
            let err2 = io::Error::last_os_error();
            if err2.raw_os_error() == Some(libc::ESRCH) {
                Ok(())
            } else {
                Err(PtyError::Io(err2))
            }
        }
    }

    /// Terminate the child cleanly (SIGHUP/SIGTERM, draining output, SIGKILL fallback) and reap.
    pub fn terminate(&mut self, grace: Duration) -> Result<Option<i32>> {
        if let Some(code) = self.try_reap()? {
            return Ok(Some(code));
        }
        let _ = self.signal(libc::SIGHUP);
        let _ = self.signal(libc::SIGTERM);
        let deadline = Instant::now() + grace;
        while Instant::now() < deadline {
            self.discard_remaining();
            if let Some(code) = self.try_reap()? {
                return Ok(Some(code));
            }
            std::thread::sleep(Duration::from_millis(10));
        }
        let _ = self.signal(libc::SIGKILL);
        let fd = self.master_fd();
        if fd >= 0 {
            unsafe {
                libc::tcflush(fd, libc::TCIOFLUSH);
            }
        }
        // Close master before blocking waitpid so macOS ttywait() never stalls exit.
        self.discard_remaining();
        drop(self.master.take());
        self.reap_blocking()
    }
}

impl Drop for RawPty {
    fn drop(&mut self) {
        // Close master before reaping so a live child receives SIGHUP/EOF.
        drop(self.master.take());
        if !self.reaped {
            let _ = self.try_reap();
        }
    }
}
