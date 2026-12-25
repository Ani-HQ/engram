mod admin;
mod catalog;
mod cloud;
mod config_patch;
mod handoff;
mod host_catalog;
mod hub;
pub mod ide_bridge;
mod keychain;
pub mod live_control;
pub mod live_relay;
pub mod qr_ascii;
mod remote_control;
mod store;
pub mod surface;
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
        pending_permissions: Mutex::new(HashMap::new()),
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
            open_state(port).and_then(run_hub)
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
