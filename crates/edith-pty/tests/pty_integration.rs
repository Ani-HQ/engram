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
