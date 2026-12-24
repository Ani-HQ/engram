use std::fs::{self, Permissions};
use std::os::unix::fs::PermissionsExt;
use std::path::PathBuf;
use std::time::{Duration, Instant, SystemTime, UNIX_EPOCH};

use edith_pty::{
    ControlMessage, InterruptMethod, MAX_INPUT_QUEUE_BYTES, PtyAttachClient, PtyConfig, PtyError,
    PtySession, RawPty, TerminalDiff,
};

fn unique_state_dir(label: &str) -> PathBuf {
    let nanos = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .unwrap()
        .as_nanos();
    let dir = PathBuf::from(format!("/tmp/ep-{label}-{}-{nanos}", std::process::id()));
    fs::create_dir_all(&dir).unwrap();
    fs::set_permissions(&dir, Permissions::from_mode(0o700)).unwrap();
    dir
}

fn collect_output_until(
    client: &mut PtyAttachClient,
    needle: &str,
    timeout: Duration,
) -> (Vec<TerminalDiff>, String) {
    client
        .set_read_timeout(Some(Duration::from_millis(200)))
        .unwrap();
    let deadline = Instant::now() + timeout;
    let mut diffs = Vec::new();
    let mut screen = Vec::<String>::new();

    while Instant::now() < deadline {
        match client.read_message() {
            Ok(Some(ControlMessage::Output { diff })) => {
                if screen.len() < diff.rows as usize {
                    screen.resize(diff.rows as usize, String::new());
                } else if screen.len() > diff.rows as usize {
                    screen.truncate(diff.rows as usize);
                }
                for dr in &diff.dirty_rows {
                    let idx = dr.row as usize;
                    if idx < screen.len() {
                        screen[idx] = dr.text.clone();
                    }
                }
                diffs.push(diff);
                let joined = screen.join("\n");
                if joined.contains(needle) {
                    return (diffs, joined);
                }
            }
            Ok(Some(ControlMessage::Exited { .. })) => break,
            Ok(Some(_)) => {}
            Ok(None) => break,
            Err(PtyError::Io(err))
                if err.kind() == std::io::ErrorKind::WouldBlock
                    || err.kind() == std::io::ErrorKind::TimedOut =>
            {
                continue;
            }
            Err(err) => panic!("unexpected client read error: {err}"),
        }
    }
    let joined = screen.join("\n");
    panic!("timed out waiting for '{needle}' in screen:\n{joined}");
}

fn sh_config(cols: u16, rows: u16) -> PtyConfig {
    PtyConfig {
        program: "/bin/sh".to_string(),
        args: vec!["-i".to_string()],
        cols,
        rows,
        resize_min_interval: Duration::from_millis(40),
        ..PtyConfig::default()
    }
}

#[test]
fn spawn_echo_captures_exact_terminal_diff() {
    let state = unique_state_dir("echo");
    let mut session = PtySession::spawn(&state, "sess-echo-1", sh_config(80, 24)).unwrap();
    let mut client = PtyAttachClient::connect(&state, "sess-echo-1").unwrap();

    // Receive initial full snapshot first.
    let first = client.read_message().unwrap().unwrap();
    assert!(matches!(first, ControlMessage::Output { diff } if diff.base_rev.is_none()));

    client
        .send_input(b"echo EDITH_MARKER_12345\n")
        .unwrap();
    let (diffs, screen) = collect_output_until(&mut client, "EDITH_MARKER_12345", Duration::from_secs(5));
    assert!(screen.contains("EDITH_MARKER_12345"));
    assert!(diffs.iter().any(|d| d.base_rev.is_some()));

    client.detach().unwrap();
    let _ = session.shutdown().unwrap();
    let _ = fs::remove_dir_all(&state);
}

#[test]
fn resize_updates_stty_size_and_rate_limits() {
    let state = unique_state_dir("rsz");
    let mut session = PtySession::spawn(&state, "sess-resize", sh_config(80, 24)).unwrap();
    let mut client = PtyAttachClient::connect(&state, "sess-resize").unwrap();

    let _ = client.read_message().unwrap().unwrap();

    session.resize(112, 37).unwrap();
    // Immediate second resize within 40ms must be rate-limited.
    assert!(matches!(
        session.resize(90, 25),
        Err(PtyError::RateLimited(_))
    ));

    client
        .send_input(b"stty size; echo RESIZE_DONE\n")
        .unwrap();
    let (_, screen) = collect_output_until(&mut client, "RESIZE_DONE", Duration::from_secs(5));
    assert!(
        screen.contains("37 112"),
        "expected '37 112' from stty size, got:\n{screen}"
    );

    client.detach().unwrap();
    let _ = session.shutdown().unwrap();
    let _ = fs::remove_dir_all(&state);
}

#[test]
fn interrupt_sends_vintr_and_stops_sleep() {
    let state = unique_state_dir("int");
    let mut session = PtySession::spawn(&state, "sess-interrupt", sh_config(80, 24)).unwrap();
    let mut client = PtyAttachClient::connect(&state, "sess-interrupt").unwrap();
    let _ = client.read_message().unwrap().unwrap();

    client
        .send_input(b"sleep 30; echo AFTER_INT:$?\n")
        .unwrap();
    std::thread::sleep(Duration::from_millis(250));

    let method = session.interrupt().unwrap();
    assert_eq!(method, InterruptMethod::VintrByte(0x03));

    let start = Instant::now();
    let (_, screen) = collect_output_until(&mut client, "AFTER_INT:", Duration::from_secs(5));
    assert!(
        start.elapsed() < Duration::from_secs(5),
        "sleep 30 was not interrupted promptly"
    );
    assert!(screen.contains("AFTER_INT:"));

    client.detach().unwrap();
    let _ = session.shutdown().unwrap();
    let _ = fs::remove_dir_all(&state);
}

#[test]
fn detach_and_reattach_preserves_running_shell_state() {
    let state = unique_state_dir("reatt");
    let mut session = PtySession::spawn(&state, "sess-detach", sh_config(80, 24)).unwrap();

    let mut c1 = PtyAttachClient::connect(&state, "sess-detach").unwrap();
    let _ = c1.read_message().unwrap().unwrap();
    c1.send_input(b"MY_PERSIST=edith_alive_99; echo SET_OK\n")
        .unwrap();
    collect_output_until(&mut c1, "SET_OK", Duration::from_secs(5));
    c1.detach().unwrap();

    assert!(!session.is_exited());
    std::thread::sleep(Duration::from_millis(100));

    let mut c2 = PtyAttachClient::connect(&state, "sess-detach").unwrap();
    let snap = c2.read_message().unwrap().unwrap();
    assert!(matches!(snap, ControlMessage::Output { diff } if diff.base_rev.is_none()));
    c2.send_input(b"echo GOT:$MY_PERSIST\n").unwrap();
    let (_, screen) = collect_output_until(&mut c2, "GOT:edith_alive_99", Duration::from_secs(5));
    assert!(screen.contains("GOT:edith_alive_99"));

    c2.detach().unwrap();
    let _ = session.shutdown().unwrap();
    let _ = fs::remove_dir_all(&state);
}

#[test]
fn clean_exit_reaps_exact_exit_code() {
    let state = unique_state_dir("exit");
    let mut session = PtySession::spawn(
        &state,
        "sess-exit",
        PtyConfig {
            program: "/bin/sh".to_string(),
            args: vec!["-c".to_string(), "echo BYE_WORLD; exit 42".to_string()],
            ..PtyConfig::default()
        },
    )
    .unwrap();

    let code = session.wait_for_exit(Duration::from_secs(5)).unwrap();
    assert_eq!(code, Some(42));
    assert!(session.is_exited());

    let snap = session.take_full_snapshot();
    let text = snap
        .dirty_rows
        .iter()
        .map(|r| r.text.as_str())
        .collect::<Vec<_>>()
        .join("\n");
    assert!(text.contains("BYE_WORLD"), "snapshot missing output:\n{text}");

    let _ = session.shutdown().unwrap();
    let _ = fs::remove_dir_all(&state);
}

#[test]
fn writer_lease_and_queue_limit_enforced() {
    let mut raw = RawPty::spawn(&PtyConfig {
        program: "/bin/sh".to_string(),
        args: vec!["-c".to_string(), "sleep 2".to_string()],
        ..PtyConfig::default()
    })
    .unwrap();

    let tok = raw
        .acquire_lease("owner-a", Duration::from_millis(200))
        .unwrap();
    assert!(matches!(
        raw.acquire_lease("owner-b", Duration::from_millis(200)),
        Err(PtyError::LeaseConflict { holder }) if holder == "owner-a"
    ));
    assert!(matches!(
        raw.check_writer_authorized(Some("owner-b")),
        Err(PtyError::LeaseConflict { .. })
    ));
    raw.check_writer_authorized(Some("owner-a")).unwrap();
    raw.renew_lease("owner-a", tok, Duration::from_millis(200))
        .unwrap();
    assert!(matches!(
        raw.release_lease("owner-b", tok),
        Err(PtyError::InvalidLease)
    ));
    raw.release_lease("owner-a", tok).unwrap();
    assert!(raw.active_lease().is_none());

    // Bounded write queue rejects oversized batch cleanly.
    let huge = vec![b'x'; MAX_INPUT_QUEUE_BYTES + 1];
    assert!(matches!(
        raw.enqueue_input(&huge),
        Err(PtyError::WriteQueueFull { .. })
    ));

    let _ = raw.terminate(Duration::from_millis(500)).unwrap();
}

fn is_timeout(err: &PtyError) -> bool {
    matches!(err, PtyError::Io(e) if e.kind() == std::io::ErrorKind::WouldBlock
        || e.kind() == std::io::ErrorKind::TimedOut)
}

fn contains_bytes(haystack: &[u8], needle: &[u8]) -> bool {
    haystack.windows(needle.len()).any(|w| w == needle)
}

/// Accumulate `RawOutput` bytes until `needle` appears. Raw clients must never
/// receive `Output` diffs or snapshot chunks.
fn read_raw_until(client: &mut PtyAttachClient, needle: &[u8], timeout: Duration) -> Vec<u8> {
    client
        .set_read_timeout(Some(Duration::from_millis(200)))
        .unwrap();
    let deadline = Instant::now() + timeout;
    let mut buf = Vec::new();
    while Instant::now() < deadline {
        match client.read_message() {
            Ok(Some(ControlMessage::RawOutput { bytes })) => {
                assert!(bytes.len() <= edith_pty::MAX_RAW_OUTPUT_BYTES);
                buf.extend_from_slice(&bytes);
                if contains_bytes(&buf, needle) {
                    return buf;
                }
            }
            Ok(Some(ControlMessage::Output { .. } | ControlMessage::SnapshotChunk { .. })) => {
                panic!("raw client received a diff frame")
            }
            Ok(Some(_)) => {}
            Ok(None) => break,
            Err(err) if is_timeout(&err) => continue,
            Err(err) => panic!("unexpected raw read error: {err}"),
        }
    }
    panic!(
        "timed out waiting for {:?} in raw stream:\n{}",
        String::from_utf8_lossy(needle),
        String::from_utf8_lossy(&buf)
    );
}

/// Read frames until `pred` matches one (returning it), skipping others.
fn read_until_msg(
    client: &mut PtyAttachClient,
    timeout: Duration,
    mut pred: impl FnMut(&ControlMessage) -> bool,
) -> Option<ControlMessage> {
    client
        .set_read_timeout(Some(Duration::from_millis(100)))
        .unwrap();
    let deadline = Instant::now() + timeout;
    while Instant::now() < deadline {
        match client.read_message() {
            Ok(Some(msg)) if pred(&msg) => return Some(msg),
            Ok(Some(_)) => {}
            Ok(None) => return None,
            Err(err) if is_timeout(&err) => continue,
            Err(err) => panic!("unexpected read error: {err}"),
        }
    }
    None
}

fn snapshot_text(session: &PtySession) -> String {
    session
        .take_full_snapshot()
        .dirty_rows
        .iter()
        .map(|r| r.text.as_str())
        .collect::<Vec<_>>()
        .join("\n")
}

#[test]
fn attach_raw_replays_prelude_then_streams_live_bytes() {
    let state = unique_state_dir("raw");
    let mut session = PtySession::spawn(
        &state,
        "sess-raw",
        PtyConfig {
            program: "/bin/sh".to_string(),
            args: vec![
                "-c".to_string(),
                "printf 'PRE\\033[?2004hLUDE\\n'; read line; echo LIVE_$line; sleep 5".to_string(),
            ],
            ..PtyConfig::default()
        },
    )
    .unwrap();
    let deadline = Instant::now() + Duration::from_secs(5);
    while !snapshot_text(&session).contains("PRELUDE") {
        assert!(Instant::now() < deadline, "child never printed prelude");
        std::thread::sleep(Duration::from_millis(20));
    }

    let mut raw = PtyAttachClient::connect_raw(&state, "sess-raw").unwrap();
    // First raw attach replays the exact PTY bytes (mode toggles preserved).
    let prelude = read_raw_until(&mut raw, b"PRE\x1b[?2004hLUDE", Duration::from_secs(5));
    assert!(!prelude.starts_with(b"\x1b[0m"), "expected prelude, got repaint");

    raw.send_input(b"xyz\n").unwrap();
    read_raw_until(&mut raw, b"LIVE_xyz", Duration::from_secs(5));

    // Later raw attaches get a render_ansi repaint of the grid.
    let mut raw2 = PtyAttachClient::connect_raw(&state, "sess-raw").unwrap();
    let repaint = read_raw_until(&mut raw2, b"LIVE_xyz", Duration::from_secs(5));
    assert!(repaint.starts_with(b"\x1b[0m"));
    assert!(contains_bytes(&repaint, b"\x1b[H\x1b[2J"));
    assert!(contains_bytes(&repaint, b"PRELUDE"));

    raw.detach().unwrap();
    raw2.detach().unwrap();
    let _ = session.shutdown().unwrap();
    let _ = fs::remove_dir_all(&state);
}

#[test]
fn raw_attach_locks_size_for_non_raw_clients() {
    let state = unique_state_dir("lock");
    let mut session = PtySession::spawn(&state, "sess-lock", sh_config(80, 24)).unwrap();
    let mut viewer = PtyAttachClient::connect(&state, "sess-lock").unwrap();
    let _ = viewer.read_message().unwrap().unwrap();
    let mut raw = PtyAttachClient::connect_raw(&state, "sess-lock").unwrap();
    // Round-trip through the raw client so AttachRaw is known to be processed
    // (the first raw attach replays the prelude rather than a repaint).
    raw.send_input(b"echo LOCK$((1+1))SYNC\n").unwrap();
    read_raw_until(&mut raw, b"LOCK2SYNC", Duration::from_secs(5));

    viewer.resize(100, 30).unwrap();
    let err = read_until_msg(&mut viewer, Duration::from_secs(3), |m| {
        matches!(m, ControlMessage::Error { .. })
    });
    assert_eq!(
        err,
        Some(ControlMessage::Error {
            message: edith_pty::SIZE_LOCKED.to_string()
        })
    );
    let snap = session.take_full_snapshot();
    assert_eq!((snap.cols, snap.rows), (80, 24));
    let rev_before = snap.rev;

    // The raw (local) client controls the size; viewers get a full frame at once.
    raw.resize(120, 40).unwrap();
    let full = read_until_msg(&mut viewer, Duration::from_secs(3), |m| {
        matches!(m, ControlMessage::Output { diff } if diff.cols == 120)
    });
    match full {
        Some(ControlMessage::Output { diff }) => {
            assert_eq!(diff.base_rev, None);
            assert_eq!(diff.rows, 40);
            assert!(diff.rev > rev_before);
            assert_eq!(diff.dirty_rows.len(), 40);
        }
        other => panic!("expected full frame after raw resize, got {other:?}"),
    }
    let snap = session.take_full_snapshot();
    assert_eq!((snap.cols, snap.rows), (120, 40));

    // Detaching the raw client lifts the lock.
    raw.detach().unwrap();
    let deadline = Instant::now() + Duration::from_secs(5);
    loop {
        std::thread::sleep(Duration::from_millis(60));
        viewer.resize(90, 25).unwrap();
        let reply = read_until_msg(&mut viewer, Duration::from_millis(400), |m| {
            matches!(m, ControlMessage::Error { .. })
                || matches!(m, ControlMessage::Output { diff } if diff.cols == 90)
        });
        if matches!(reply, Some(ControlMessage::Output { .. })) {
            break;
        }
        assert!(Instant::now() < deadline, "size lock never released: {reply:?}");
    }

    viewer.detach().unwrap();
    let _ = session.shutdown().unwrap();
    let _ = fs::remove_dir_all(&state);
}

#[test]
fn raw_client_input_bypasses_writer_lease() {
    let state = unique_state_dir("lease");
    let mut session = PtySession::spawn(&state, "sess-lease", sh_config(80, 24)).unwrap();
    let _token = session
        .acquire_lease("remote-phone", Duration::from_secs(30))
        .unwrap();

    let mut viewer = PtyAttachClient::connect(&state, "sess-lease").unwrap();
    let _ = viewer.read_message().unwrap().unwrap();
    viewer.send_input(b"echo VIEWER_SHOULD_FAIL\n").unwrap();
    let err = read_until_msg(&mut viewer, Duration::from_secs(3), |m| {
        matches!(m, ControlMessage::Error { .. })
    });
    assert!(
        matches!(&err, Some(ControlMessage::Error { message }) if message.contains("remote-phone")),
        "{err:?}"
    );

    let mut raw = PtyAttachClient::connect_raw(&state, "sess-lease").unwrap();
    raw.send_input(b"echo RAWIN_$((40+2))\n").unwrap();
    read_raw_until(&mut raw, b"RAWIN_42", Duration::from_secs(5));
    raw.interrupt().unwrap();

    raw.detach().unwrap();
    viewer.detach().unwrap();
    let _ = session.shutdown().unwrap();
    let _ = fs::remove_dir_all(&state);
}

#[test]
fn request_scrollback_answers_only_requester() {
    let state = unique_state_dir("sb");
    let mut session = PtySession::spawn(
        &state,
        "sess-sb",
        PtyConfig {
            program: "/bin/sh".to_string(),
            args: vec![
                "-c".to_string(),
                "i=0; while [ $i -lt 60 ]; do printf '\\033[3%dmSBLINE_%d\\033[0m\\n' $((i % 8)) $i; i=$((i+1)); done; sleep 5"
                    .to_string(),
            ],
            cols: 80,
            rows: 24,
            ..PtyConfig::default()
        },
    )
    .unwrap();
    let deadline = Instant::now() + Duration::from_secs(5);
    while !snapshot_text(&session).contains("SBLINE_59") {
        assert!(Instant::now() < deadline, "child never finished printing");
        std::thread::sleep(Duration::from_millis(20));
    }

    let mut requester = PtyAttachClient::connect(&state, "sess-sb").unwrap();
    let mut other = PtyAttachClient::connect(&state, "sess-sb").unwrap();
    let _ = requester.read_message().unwrap().unwrap();
    let _ = other.read_message().unwrap().unwrap();

    requester.request_scrollback(None, 10).unwrap();
    let page = match read_until_msg(&mut requester, Duration::from_secs(3), |m| {
        matches!(m, ControlMessage::Scrollback { .. })
    }) {
        Some(ControlMessage::Scrollback { page }) => page,
        other => panic!("expected scrollback page, got {other:?}"),
    };
    assert_eq!(page.lines.len(), 10);
    assert!(page.has_more);
    assert!(page.lines.windows(2).all(|w| w[0].seq + 1 == w[1].seq));
    assert!(page.lines.iter().all(|l| l.text.starts_with("SBLINE_") && !l.text.contains('\x1b')));
    assert!(page.lines.iter().all(|l| l.runs.len() == 1 || l.text.ends_with(['0', '8'])));

    requester
        .request_scrollback(Some(page.lines[0].seq), 200)
        .unwrap();
    let older = match read_until_msg(&mut requester, Duration::from_secs(3), |m| {
        matches!(m, ControlMessage::Scrollback { .. })
    }) {
        Some(ControlMessage::Scrollback { page }) => page,
        other => panic!("expected older page, got {other:?}"),
    };
    assert_eq!(older.before_seq, page.lines[0].seq);
    assert!(!older.has_more);
    assert_eq!(older.lines.first().map(|l| l.seq), Some(0));
    assert_eq!(older.lines.last().unwrap().seq + 1, page.lines[0].seq);

    assert!(
        read_until_msg(&mut other, Duration::from_millis(400), |m| {
            matches!(m, ControlMessage::Scrollback { .. })
        })
        .is_none(),
        "scrollback page leaked to a non-requesting client"
    );

    requester.detach().unwrap();
    other.detach().unwrap();
    let _ = session.shutdown().unwrap();
    let _ = fs::remove_dir_all(&state);
}
