mod admin;
mod attention_reconciler;
mod catalog;
mod cloud;
mod config_patch;
pub mod desktop_bridge;
mod handoff;
mod host_catalog;
mod hub;
pub mod ide_bridge;
mod ide_bridge_install;
mod keychain;
pub mod live_control;
pub mod live_relay;
pub mod qr_ascii;
mod remote_control;
mod session_handoff;
mod store;
pub mod surface;
pub mod super_agent;
mod transcript_watch;
mod usage;
pub mod voice;
mod wrap;
#[cfg(test)]
mod e2e_live_loop;

use crate::config_patch::{patch_harness, supported_harnesses};
use crate::hub::{run_hub, HubState};
use crate::keychain::{load_or_create_hub_token, CredentialStore, RootCredential};
use crate::store::{now_ms, EncryptedLocalStore};
use engram_core::{git_verify::inspect_git_fast, url_policy::validate_engram_endpoint};
use serde_json::{json, Value};
use std::collections::HashMap;
use std::io::{self, BufRead, Write};
use std::path::PathBuf;
use std::sync::{
    atomic::{AtomicBool, AtomicI64},
    Arc, Mutex,
};

fn default_data_dir() -> PathBuf {
    if let Ok(explicit) = std::env::var("ENGRAMD_DATA_DIR") {
        if !explicit.trim().is_empty() {
            return PathBuf::from(explicit);
        }
    }
    let home = std::env::var("HOME").unwrap_or_else(|_| ".".into());
    PathBuf::from(home).join(".local/share/engram")
}

fn default_socket_path(data_dir: &PathBuf) -> PathBuf {
    if let Ok(explicit) = std::env::var("ENGRAMD_SOCKET") {
        if !explicit.trim().is_empty() {
            return PathBuf::from(explicit);
        }
    }
    data_dir.join("engramd.sock")
}

fn open_state(http_port: Option<u16>) -> Result<Arc<HubState>, String> {
    let data_dir = default_data_dir();
    let socket_path = default_socket_path(&data_dir);
    let credentials = CredentialStore::new(data_dir.clone());
    let key = credentials.local_db_key()?;
    let store = EncryptedLocalStore::open(&data_dir.join("cache.sqlite"), key)?;
    let local_secret = load_or_create_hub_token(&data_dir)?;
    let pending_permissions = crate::remote_control::load_persisted_alerts(&data_dir);
    Ok(Arc::new(HubState {
        data_dir,
        credentials,
        store,
        socket_path,
        http_port,
        local_secret,
        shutdown: AtomicBool::new(false),
        device_flow: Mutex::new(None),
        last_catalog_refresh_ms: AtomicI64::new(0),
        active_sessions: Mutex::new(HashMap::new()),
        pending_drains: Mutex::new(HashMap::new()),
        pending_permissions: Mutex::new(pending_permissions),
        attention_reconciler: Mutex::new(crate::attention_reconciler::AttentionReconciler::default()),
        pending_steers: Mutex::new(Vec::new()),
        cloud_overview: Mutex::new(Default::default()),
        pending_remote_offer: Mutex::new(None),
        connected_remote_routes: Mutex::new(std::collections::HashSet::new()),
    }))
}

fn print_usage() {
    println!(
        "engramd {} — Engram local companion hub\n\n\
         USAGE:\n  \
           engramd serve [--port <port>]          Start Unix-socket (+ optional loopback HTTP) hub\n  \
           engramd host-serve [--port <port>] [--health-port <port>]\n    \
             Run headless Cloud/Linux hub without Keychain + optional /healthz\n  \
           engramd stdio                          Bridge stdin/stdout MCP JSON-RPC through engramd\n  \
           engramd status                         Print daemon, Keychain, cache, and WAL status\n  \
           engramd run -- <cmd> [args...]         Run a command in a local PTY holder\n  \
           engramd run --detach -- <cmd> [args...]  Keep the PTY running after this terminal closes\n  \
           engramd attach <session-id>            Attach to a running PTY\n  \
           engramd pair [--label NAME] [--qr-ascii]\n    \
             Print a five-minute QR pairing invitation (optional UTF-8 terminal QR)\n  \
           engramd enroll --code <code> --device-json <json> --confirm\n    \
             Confirm the device keys and permissions for a pairing invitation\n  \
           engramd remote-bridge --relay <ws_url> --token <token> --routing-id <hex> --session <id>\n    \
             Connect a running PTY to a ws:// or wss:// relay until Ctrl-C\n  \
           engramd remote-status                  Show host public keys and remote session counts\n  \
           engramd wrap install [--agents a,b] [--shell-rc]\n    \
             Install ~/.edith/bin shims so interactive agent runs are visible on paired devices\n  \
           engramd wrap uninstall [--agents a,b] [--shell-rc]  Remove managed shims\n  \
           engramd wrap status                    Show shim and PATH status as JSON\n  \
           engramd ide-bridge status|install [--ide cursor|antigravity|vscode|all] [--dry-run]\n    \
             Inspect or install the local Edith IDE Bridge extension bundle\n  \
           engramd host-bootstrap <user@host> [--label <name>] [--relay <url>] [--dry-run]\n    \
             Validate and bootstrap a zero-Tailscale outbound host over SSH\n  \
           engramd handoff-status                 Show cross-machine session handoff status\n  \
           engramd auth set --host URL --token T  Save single root credential in OS Keychain\n  \
           engramd auth status                    Show configured host & Keychain backend\n  \
           engramd auth logout                    Remove root credential from OS Keychain\n  \
           engramd patch --harness H [--apply]    AST-safe config patch (dry-run by default)\n  \
           engramd sync                           Drain encrypted offline WAL to Engram Cloud\n  \
           engramd verify-git [dir]               Sub-2ms native git repository check",
        env!("CARGO_PKG_VERSION")
    );
}

fn run_stdio_bridge(state: Arc<HubState>, harness: Option<String>) -> Result<(), String> {
    let stdin = io::stdin();
    let mut stdout = io::stdout();
    for line in stdin.lock().lines() {
        let raw = line.map_err(|e| e.to_string())?;
        let trimmed = raw.trim();
        if trimmed.is_empty() {
            continue;
        }
        let (status, response) = state.handle_mcp_proxy(harness.as_deref(), trimmed.as_bytes());
        if status == 202 || response.is_null() {
            continue;
        }
        writeln!(stdout, "{response}").map_err(|e| e.to_string())?;
        stdout.flush().map_err(|e| e.to_string())?;
    }
    Ok(())
}

#[cfg(unix)]
static SIGNAL_SHUTDOWN: std::sync::atomic::AtomicBool = std::sync::atomic::AtomicBool::new(false);

#[cfg(unix)]
extern "C" fn handle_shutdown_signal(_sig: libc::c_int) {
    SIGNAL_SHUTDOWN.store(true, std::sync::atomic::Ordering::SeqCst);
}

#[cfg(unix)]
fn install_signal_handlers(state: Arc<HubState>) {
    SIGNAL_SHUTDOWN.store(false, std::sync::atomic::Ordering::SeqCst);
    unsafe {
        let mut sa: libc::sigaction = std::mem::zeroed();
        sa.sa_sigaction = handle_shutdown_signal as *const () as usize;
        libc::sigemptyset(&mut sa.sa_mask);
        sa.sa_flags = 0;
        libc::sigaction(libc::SIGTERM, &sa, std::ptr::null_mut());
        libc::sigaction(libc::SIGINT, &sa, std::ptr::null_mut());
    }
    std::thread::spawn(move || {
        while !state.shutdown.load(std::sync::atomic::Ordering::Relaxed) {
            if SIGNAL_SHUTDOWN.load(std::sync::atomic::Ordering::SeqCst) {
                state.shutdown.store(true, std::sync::atomic::Ordering::SeqCst);
                hub::wake_unix_socket(&state.socket_path);
                break;
            }
            std::thread::sleep(std::time::Duration::from_millis(100));
        }
    });
}

fn parse_health_bind(health_port: Option<u16>) -> Result<Option<std::net::SocketAddr>, String> {
    if let Ok(explicit) = std::env::var("EDITH_HEALTH_BIND") {
        let trimmed = explicit.trim();
        if !trimmed.is_empty() {
            return trimmed
                .parse::<std::net::SocketAddr>()
                .map(Some)
                .map_err(|_| format!("Invalid EDITH_HEALTH_BIND address: {trimmed}"));
        }
    }
    Ok(health_port.map(|p| std::net::SocketAddr::from(([127, 0, 0, 1], p))))
}

fn main() {
    host_catalog::init_daemon_uptime();
    let args: Vec<String> = std::env::args().skip(1).collect();
    if args.is_empty() || args[0] == "--help" || args[0] == "-h" {
        print_usage();
        return;
    }
    if args[0] == "claude-statusline" {
        if let Err(err) = usage::handle_claude_statusline(&default_data_dir()) {
            eprintln!("engramd error: {err}");
        }
        return;
    }
    if matches!(args[0].as_str(), "--version" | "-V" | "version") {
        println!("engramd {}", env!("CARGO_PKG_VERSION"));
        return;
    }

    let result: Result<(), String> = match args[0].as_str() {
        "run" | "__pty-holder" | "attach" | "pair" | "enroll" | "remote-bridge" | "remote-status" => {
            live_control::cli(&default_data_dir(), &args).map_err(|err| err.to_string())
        }
        "wrap" => wrap::cli(&default_data_dir(), &args).map_err(|err| err.to_string()),
        "ide-bridge" => ide_bridge_install::cli(&args),
        "host-bootstrap" => run_host_bootstrap(&args),
        "handoff-status" => {
            let data_dir = default_data_dir();
            let socket_path = default_socket_path(&data_dir);
            session_handoff::handoff_status_cli(&data_dir, &socket_path)
        }
        "serve" => {
            let mut port: Option<u16> = Some(41937);
            let mut i = 1;
            while i < args.len() {
                match args[i].as_str() {
                    "--port" => {
                        i += 1;
                        let parsed = args
                            .get(i)
                            .ok_or("Missing port value")
                            .and_then(|v| v.parse::<u16>().map_err(|_| "Invalid port"));
                        match parsed {
                            Ok(0) => port = None,
                            Ok(p) => port = Some(p),
                            Err(e) => {
                                eprintln!("error: {e}");
                                std::process::exit(2);
                            }
                        }
                    }
                    "--no-http" => port = None,
                    _ => {}
                }
                i += 1;
            }
            open_state(port).and_then(|state| {
                session_handoff::spawn_handoff_poller(Arc::clone(&state));
                run_hub(state)
            })
        }
        "host-serve" => {
            let mut port: Option<u16> = Some(41937);
            let mut health_port: Option<u16> = None;
            let mut i = 1;
            while i < args.len() {
                match args[i].as_str() {
                    "--port" => {
                        i += 1;
                        let parsed = args
                            .get(i)
                            .ok_or("Missing port value")
                            .and_then(|v| v.parse::<u16>().map_err(|_| "Invalid port"));
                        match parsed {
                            Ok(0) => port = None,
                            Ok(p) => port = Some(p),
                            Err(e) => {
                                eprintln!("error: {e}");
                                std::process::exit(2);
                            }
                        }
                    }
                    "--health-port" => {
                        i += 1;
                        let parsed = args
                            .get(i)
                            .ok_or("Missing health-port value")
                            .and_then(|v| v.parse::<u16>().map_err(|_| "Invalid health-port"));
                        match parsed {
                            Ok(0) => health_port = None,
                            Ok(p) => health_port = Some(p),
                            Err(e) => {
                                eprintln!("error: {e}");
                                std::process::exit(2);
                            }
                        }
                    }
                    "--no-http" => port = None,
                    other => {
                        eprintln!("error: unknown flag for host-serve: {other}");
                        std::process::exit(2);
                    }
                }
                i += 1;
            }
            let health_addr = parse_health_bind(health_port);
            open_state(port).and_then(|state| {
                #[cfg(unix)]
                install_signal_handlers(Arc::clone(&state));
                if let Some(addr) = health_addr? {
                    hub::spawn_healthz_listener(Arc::clone(&state), addr)?;
                }
                eprintln!(
                    "[engramd] host-serve starting (kind={}, os={}, arch={}, backend={})",
                    host_catalog::host_kind(),
                    std::env::consts::OS,
                    std::env::consts::ARCH,
                    state.credentials.backend().as_str()
                );
                session_handoff::spawn_handoff_poller(Arc::clone(&state));
                run_hub(state)
            })
        }
        "stdio" => {
            let mut harness: Option<String> = None;
            let mut i = 1;
            while i < args.len() {
                if args[i] == "--harness" {
                    i += 1;
                    harness = args.get(i).cloned();
                } else if let Some(h) = args[i].strip_prefix("--harness=") {
                    harness = Some(h.to_string());
                }
                i += 1;
            }
            open_state(None).and_then(|st| run_stdio_bridge(st, harness))
        }
        "status" => open_state(None).map(|state| {
            let (_code, body) = state.handle_request("GET", "/status", &[]);
            println!("{}", serde_json::to_string_pretty(&body).unwrap_or_default());
        }),
        "sync" => open_state(None).map(|state| {
            let (_code, body) = state.handle_request("POST", "/sync", &[]);
            println!("{}", serde_json::to_string_pretty(&body).unwrap_or_default());
        }),
        "verify-git" => {
            let dir = args
                .get(1)
                .map(PathBuf::from)
                .unwrap_or_else(|| std::env::current_dir().unwrap_or_else(|_| PathBuf::from(".")));
            let snap = inspect_git_fast(&dir);
            println!("{}", serde_json::to_string_pretty(&json!({ "ok": snap.is_some(), "git": snap })).unwrap());
            Ok(())
        }
        "auth" => {
            let data_dir = default_data_dir();
            let store = CredentialStore::new(data_dir);
            match args.get(1).map(String::as_str) {
                Some("set") => {
                    let mut host = String::new();
                    let mut token = String::new();
                    let mut workspace = None;
                    let mut i = 2;
                    while i < args.len() {
                        match args[i].as_str() {
                            "--host" => { i += 1; host = args.get(i).cloned().unwrap_or_default(); }
                            "--token" => { i += 1; token = args.get(i).cloned().unwrap_or_default(); }
                            "--workspace" => { i += 1; workspace = args.get(i).cloned(); }
                            _ => {}
                        }
                        i += 1;
                    }
                    validate_engram_endpoint(&host).and_then(|valid_host| {
                        let existing = store.load().ok().flatten().unwrap_or_default();
                        store.save(&RootCredential {
                            host: valid_host.clone(),
                            token,
                            workspace_slug: workspace.or(existing.workspace_slug),
                            workspace_id: existing.workspace_id,
                            workspace_name: existing.workspace_name,
                            companion_session: existing.companion_session,
                            harness_tokens: existing.harness_tokens,
                            runtime_approvals: existing.runtime_approvals,
                            updated_at_ms: now_ms() as u64,
                        })?;
                        println!("{}", json!({ "ok": true, "host": valid_host, "backend": store.backend().as_str() }));
                        Ok(())
                    })
                }
                Some("status") => store.load().map(|cred| {
                    println!(
                        "{}",
                        json!({
                            "ok": true,
                            "signedIn": cred.is_some(),
                            "host": cred.as_ref().map(|c| &c.host),
                            "workspace": cred.as_ref().and_then(|c| c.workspace_slug.as_ref()),
                            "backend": store.backend().as_str(),
                        })
                    );
                }),
                Some("logout") => store.delete().map(|_| {
                    println!("{}", json!({ "ok": true, "signedOut": true }));
                }),
                _ => Err("Usage: engramd auth <set|status|logout>".into()),
            }
        }
        "patch" => {
            let mut harness = String::new();
            let mut apply = false;
            let mut hub_url = "http://127.0.0.1:41937/mcp".to_string();
            let mut i = 1;
            while i < args.len() {
                match args[i].as_str() {
                    "--harness" => { i += 1; harness = args.get(i).cloned().unwrap_or_default(); }
                    "--url" => { i += 1; hub_url = args.get(i).cloned().unwrap_or(hub_url); }
                    "--apply" => apply = true,
                    "--list" => {
                        println!("{}", json!({ "harnesses": supported_harnesses() }));
                        return;
                    }
                    _ => {}
                }
                i += 1;
            }
            let home = PathBuf::from(std::env::var("HOME").unwrap_or_else(|_| ".".into()));
            patch_harness(&home, &harness, &hub_url, None, apply).map(|plan| {
                let output: Value = serde_json::to_value(plan).unwrap_or_else(|_| json!({}));
                println!("{}", serde_json::to_string_pretty(&output).unwrap());
            })
        }
        other => Err(format!("Unknown command '{other}'. Run `engramd --help`.")),
    };

    if let Err(err) = result {
        eprintln!("engramd error: {err}");
        std::process::exit(1);
    }
}

fn validate_ssh_target(raw: &str) -> Result<(String, String), String> {
    if raw.is_empty() || raw.starts_with('-') {
        return Err("Invalid SSH target: must not be empty or start with '-'".into());
    }
    if raw.chars().any(|c| c.is_whitespace() || c.is_control()) {
        return Err("Invalid SSH target: must not contain whitespace or control characters".into());
    }
    let mut parts = raw.split('@');
    let user = parts.next().unwrap_or("");
    let host = parts.next().unwrap_or("");
    if parts.next().is_some() || user.is_empty() || host.is_empty() {
        return Err("Invalid SSH target: expected exact <user@host> format".into());
    }
    if user.len() > 64
        || user.starts_with('-')
        || !user
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || matches!(b, b'.' | b'_' | b'-'))
    {
        return Err("Invalid SSH username: expected [A-Za-z0-9._-]{1,64} without leading '-'".into());
    }
    if host.len() > 253
        || host.starts_with('-')
        || host.starts_with('.')
        || host.ends_with('.')
        || host.contains("..")
        || !host
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || matches!(b, b'.' | b'-'))
    {
        return Err("Invalid SSH hostname: expected [A-Za-z0-9.-]{1,253} without leading '-'".into());
    }
    Ok((user.to_string(), host.to_string()))
}

fn validate_relay_url(raw: &str) -> Result<String, String> {
    let trimmed = raw.trim();
    if trimmed.is_empty() {
        return Err("Invalid --relay URL: must not be empty".into());
    }
    if trimmed.chars().any(|c| c.is_whitespace() || c.is_control()) {
        return Err("Invalid --relay URL: must not contain whitespace or control characters".into());
    }
    let rest = trimmed
        .strip_prefix("wss://")
        .or_else(|| trimmed.strip_prefix("https://"))
        .ok_or_else(|| "Invalid --relay URL: scheme must be wss:// or https://".to_string())?;
    let authority = rest.split(['/', '?', '#']).next().unwrap_or("");
    if authority.is_empty() {
        return Err("Invalid --relay URL: missing host".into());
    }
    if authority.contains('@') {
        return Err("Invalid --relay URL: embedded credentials are not allowed".into());
    }
    Ok(trimmed.to_string())
}

fn validate_host_label(raw: &str) -> Result<String, String> {
    if raw.is_empty() || raw.len() > 64 || raw.starts_with('-') {
        return Err("Invalid --label: expected 1..64 safe ASCII chars without leading '-'".into());
    }
    if !raw.bytes().all(|b| {
        b.is_ascii_alphanumeric() || matches!(b, b' ' | b'-' | b'.' | b'_')
    }) {
        return Err("Invalid --label: only ASCII alnum, space, '.', '-', '_' allowed".into());
    }
    if raw.trim().is_empty() {
        return Err("Invalid --label: must not be blank".into());
    }
    Ok(raw.to_string())
}

fn build_ssh_bootstrap_plan(
    target: &str,
    label: Option<&str>,
    relay: Option<&str>,
) -> Result<Value, String> {
    let (user, host) = validate_ssh_target(target)?;
    let default_label = host.split('.').next().unwrap_or(&host);
    let valid_label = match label {
        Some(l) => validate_host_label(l)?,
        None => validate_host_label(default_label)?,
    };
    let valid_relay = match relay {
        Some(r) => Some(validate_relay_url(r)?),
        None => None,
    };
    let remote_probe = "uname -s && uname -m && (command -v engramd || echo __ENGRAMD_MISSING__)";
    let ssh_argv = vec![
        "-o".to_string(),
        "BatchMode=yes".to_string(),
        "-o".to_string(),
        "ConnectTimeout=15".to_string(),
        "--".to_string(),
        target.to_string(),
        remote_probe.to_string(),
    ];
    let pairing_cmd = match &valid_relay {
        Some(r) => format!("ENGRAMD_RELAY_URL='{}' engramd pair --label '{}' --qr-ascii", r, valid_label),
        None => format!("engramd pair --label '{}' --qr-ascii", valid_label),
    };
    Ok(json!({
        "ok": true,
        "target": target,
        "user": user,
        "host": host,
        "label": valid_label,
        "relay": valid_relay,
        "zeroTailscale": true,
        "inboundPortsRequired": 0,
        "sshArgv": ssh_argv,
        "remoteCommand": remote_probe,
        "hostServeCommand": "engramd host-serve --no-http --health-port 41938",
        "pairingHint": pairing_cmd,
    }))
}

fn run_host_bootstrap(args: &[String]) -> Result<(), String> {
    let mut target: Option<String> = None;
    let mut label: Option<String> = None;
    let mut relay: Option<String> = None;
    let mut dry_run = false;
    let mut i = 1;
    while i < args.len() {
        match args[i].as_str() {
            "--dry-run" => dry_run = true,
            "--label" => {
                i += 1;
                label = Some(
                    args.get(i)
                        .cloned()
                        .ok_or_else(|| "Missing value for --label".to_string())?,
                );
            }
            "--relay" => {
                i += 1;
                relay = Some(
                    args.get(i)
                        .cloned()
                        .ok_or_else(|| "Missing value for --relay".to_string())?,
                );
            }
            "--" => {
                i += 1;
                if let Some(val) = args.get(i) {
                    if target.is_some() {
                        return Err("Unexpected extra target argument".into());
                    }
                    target = Some(val.clone());
                }
            }
            other => {
                if let Some(v) = other.strip_prefix("--label=") {
                    label = Some(v.to_string());
                } else if let Some(v) = other.strip_prefix("--relay=") {
                    relay = Some(v.to_string());
                } else if other.starts_with('-') {
                    return Err(format!("Unknown flag for host-bootstrap: {other}"));
                } else if target.is_none() {
                    target = Some(other.to_string());
                } else {
                    return Err(format!("Unexpected positional argument: {other}"));
                }
            }
        }
        i += 1;
    }

    let target = target.ok_or_else(|| {
        "Usage: engramd host-bootstrap <user@host> [--label <name>] [--relay <url>] [--dry-run]"
            .to_string()
    })?;
    let mut plan = build_ssh_bootstrap_plan(&target, label.as_deref(), relay.as_deref())?;
    plan["dryRun"] = json!(dry_run);
    if dry_run {
        println!("{}", serde_json::to_string_pretty(&plan).unwrap_or_default());
        return Ok(());
    }

    let ssh_argv: Vec<String> = plan["sshArgv"]
        .as_array()
        .map(|arr| {
            arr.iter()
                .filter_map(Value::as_str)
                .map(str::to_string)
                .collect()
        })
        .unwrap_or_default();
    let output = std::process::Command::new("ssh")
        .args(&ssh_argv)
        .output()
        .map_err(|e| format!("Failed to execute ssh: {e}"))?;
    if !output.status.success() {
        return Err(format!(
            "ssh probe failed with status {}",
            output.status.code().unwrap_or(-1)
        ));
    }
    let stdout = String::from_utf8_lossy(&output.stdout);
    let mut lines = stdout.lines();
    let remote_os = lines.next().unwrap_or("unknown");
    let remote_arch = lines.next().unwrap_or("unknown");
    let engramd_path = lines.next().filter(|s| *s != "__ENGRAMD_MISSING__" && !s.is_empty());
    plan["remoteOs"] = json!(remote_os);
    plan["remoteArch"] = json!(remote_arch);
    plan["engramdInstalled"] = json!(engramd_path.is_some());
    plan["engramdPath"] = json!(engramd_path);
    println!("{}", serde_json::to_string_pretty(&plan).unwrap_or_default());
    Ok(())
}

#[cfg(test)]
mod host_bootstrap_tests {
    use super::*;

    #[test]
    fn validates_ssh_target_relay_and_label() {
        assert_eq!(
            validate_ssh_target("ani@example-box.internal").unwrap(),
            ("ani".into(), "example-box.internal".into())
        );
        assert!(validate_ssh_target("-oProxyCommand=id@host").is_err());
        assert!(validate_ssh_target("ani@box;id").is_err());
        assert!(validate_ssh_target("ani@box name").is_err());
        assert!(validate_ssh_target("onlyhost").is_err());
        assert!(validate_ssh_target("a@b@c").is_err());
        assert!(validate_ssh_target("ani@-badhost").is_err());
        assert!(validate_ssh_target("ani@bad..host").is_err());

        assert!(validate_relay_url("wss://relay.edith.dev").is_ok());
        assert!(validate_relay_url("https://relay.edith.dev/ws").is_ok());
        assert!(validate_relay_url("ws://relay.edith.dev").is_err());
        assert!(validate_relay_url("http://relay.edith.dev").is_err());
        assert!(validate_relay_url("wss://user:pass@relay.edith.dev").is_err());
        assert!(validate_relay_url("wss://relay.edith.dev foo").is_err());

        assert!(validate_host_label("box-1").is_ok());
        assert!(validate_host_label("My Dev_Box.01").is_ok());
        assert!(validate_host_label("-bad").is_err());
        assert!(validate_host_label("box;rm").is_err());
        assert!(validate_host_label(&"a".repeat(65)).is_err());
        assert!(validate_host_label("   ").is_err());

        let plan = build_ssh_bootstrap_plan(
            "ani@example-box.internal",
            Some("box-1"),
            Some("wss://relay.edith.dev"),
        )
        .unwrap();
        let argv = plan["sshArgv"].as_array().unwrap();
        assert!(argv.iter().any(|v| v == "--"));
        assert_eq!(plan["zeroTailscale"], true);
        assert_eq!(plan["inboundPortsRequired"], 0);
    }
}
