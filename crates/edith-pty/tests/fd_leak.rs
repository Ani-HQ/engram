use std::fs::{self, Permissions};
use std::os::unix::fs::PermissionsExt;
use std::path::PathBuf;
use std::time::{Duration, SystemTime, UNIX_EPOCH};

use edith_pty::{ControlMessage, PtyAttachClient, PtyConfig, PtySession};

fn count_open_fds() -> usize {
    fs::read_dir("/dev/fd").unwrap().count()
}

fn unique_state_dir() -> PathBuf {
    let nanos = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .unwrap()
        .as_nanos();
    let dir = PathBuf::from(format!("/tmp/ep-fd-{}-{nanos}", std::process::id()));
    fs::create_dir_all(&dir).unwrap();
    fs::set_permissions(&dir, Permissions::from_mode(0o700)).unwrap();
    dir
}

#[test]
fn zero_fd_leaks_across_spawn_attach_detach_and_exit() {
    // Warm up once so any one-time libc/dyld/thread-local descriptors stabilize.
    let warm_dir = unique_state_dir();
    let mut warm = PtySession::spawn(
        &warm_dir,
        "warm",
        PtyConfig {
            program: "/bin/sh".to_string(),
            args: vec!["-c".to_string(), "exit 0".to_string()],
            ..PtyConfig::default()
        },
    )
    .unwrap();
    let _ = warm.wait_for_exit(Duration::from_secs(3)).unwrap();
    let _ = warm.shutdown().unwrap();
    let _ = fs::remove_dir_all(&warm_dir);

    let baseline = count_open_fds();

    for i in 0..5 {
        let state = unique_state_dir();
        let sid = format!("fd-loop-{i}");
        let mut session = PtySession::spawn(
            &state,
            &sid,
            PtyConfig {
                program: "/bin/sh".to_string(),
                args: vec!["-c".to_string(), "echo ok; exit 0".to_string()],
                ..PtyConfig::default()
            },
        )
        .unwrap();

        let mut client = PtyAttachClient::connect(&state, &sid).unwrap();
        let _ = client.read_message().unwrap();
        client.detach().unwrap();

        let _ = session.wait_for_exit(Duration::from_secs(3)).unwrap();
        let _ = session.shutdown().unwrap();
        let _ = fs::remove_dir_all(&state);

        // Also test Raw exit notification via client staying attached until exit.
        let state2 = unique_state_dir();
        let sid2 = format!("fd-exit-{i}");
        let mut s2 = PtySession::spawn(
            &state2,
            &sid2,
            PtyConfig {
                program: "/bin/sh".to_string(),
                args: vec!["-c".to_string(), "echo done; exit 0".to_string()],
                ..PtyConfig::default()
            },
        )
        .unwrap();
        let mut c2 = PtyAttachClient::connect(&state2, &sid2).unwrap();
        c2.set_read_timeout(Some(Duration::from_secs(3))).unwrap();
        while let Ok(Some(msg)) = c2.read_message() {
            if matches!(msg, ControlMessage::Exited { .. }) {
                break;
            }
        }
        drop(c2);
        let _ = s2.shutdown().unwrap();
        let _ = fs::remove_dir_all(&state2);
    }

    let after = count_open_fds();
    assert_eq!(
        after, baseline,
        "file descriptor leak detected: baseline={baseline}, after={after}"
    );
}
