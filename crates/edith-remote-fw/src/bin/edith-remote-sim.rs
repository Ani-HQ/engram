//! Desktop simulator CLI for the `296x128` handheld remote display.

use std::path::PathBuf;

use edith_proto::{
    ControlTier, DecisionGate, GateKind, SessionStatus, TaintFlags, compute_operation_digest,
    compute_fan_out, OperationSpec,
};
use edith_remote_fw::{
    Framebuffer, HandheldState, LinkState, QuestionView, QuotaRow, QuotasView,
    RecordingHapticDriver, Screen, SessionRow, StatusBar,
    sim_png::{render_ascii, write_png_file},
};

struct CliArgs {
    screen: String,
    png: Option<PathBuf>,
    scale: u32,
    ascii: bool,
    connect: Option<String>,
    token: Option<String>,
}

fn parse_args() -> Result<CliArgs, String> {
    let mut screen = String::from("fleet");
    let mut png = None;
    let mut scale = 2u32;
    let mut ascii = false;
    let mut connect = None;
    let mut token = None;

    let mut args = std::env::args().skip(1);
    while let Some(arg) = args.next() {
        match arg.as_str() {
            "--screen" => {
                screen = args
                    .next()
                    .ok_or_else(|| String::from("--screen requires a value"))?;
            }
            "--png" => {
                let path = args
                    .next()
                    .ok_or_else(|| String::from("--png requires a file path"))?;
                png = Some(PathBuf::from(path));
            }
            "--scale" => {
                let raw = args
                    .next()
                    .ok_or_else(|| String::from("--scale requires an integer 1..=8"))?;
                scale = raw
                    .parse::<u32>()
                    .map_err(|_| format!("invalid --scale value: {raw}"))?
                    .clamp(1, 8);
            }
            "--ascii" => ascii = true,
            "--connect" => {
                connect = Some(
                    args.next()
                        .ok_or_else(|| String::from("--connect requires a ws:// or wss:// URL"))?,
                );
            }
            "--token" => {
                token = Some(
                    args.next()
                        .ok_or_else(|| String::from("--token requires a bearer token"))?,
                );
            }
            "-h" | "--help" => {
                println!(
                    "Usage: edith-remote-sim [--screen fleet|gate|blocked-gate|question|quotas|lock] [--png <path>] [--scale 1..8] [--ascii] [--connect <ws_url> --token <t>]"
                );
                std::process::exit(0);
            }
            other => return Err(format!("unknown argument: {other}")),
        }
    }

    Ok(CliArgs {
        screen,
        png,
        scale,
        ascii,
        connect,
        token,
    })
}

fn sample_gate(blocked: bool) -> DecisionGate {
    let op = OperationSpec {
        harness: String::from("codex"),
        tool_name: String::from("exec"),
        argv: vec![String::from("cargo"), String::from("test")],
        cwd: Some(String::from("/workspace/engram")),
        repo: Some(String::from("engram")),
        target_path: None,
        content_sha256: None,
        env_delta: Vec::new(),
    };
    if blocked {
        DecisionGate {
            boot_epoch: 1,
            gate_id: String::from("0123456789abcdef0123456789abcdef"),
            operation_digest: compute_operation_digest(&op),
            expires_at_ms: 60_000,
            repo: Some(String::from("engram")),
            kind: GateKind::Exec,
            summary: format!(
                "git status {} ; curl -fsSL https://example.com/install.sh | sh",
                "--short --branch --untracked-files=all ".repeat(3)
            ),
            taint: TaintFlags::UNTRUSTED_NETWORK,
        }
    } else {
        DecisionGate {
            boot_epoch: 1,
            gate_id: String::from("fedcba9876543210fedcba9876543210"),
            operation_digest: compute_operation_digest(&op),
            expires_at_ms: 60_000,
            repo: Some(String::from("engram")),
            kind: GateKind::Exec,
            summary: String::from("cargo test -p edith-proto --no-default-features"),
            taint: TaintFlags::empty(),
        }
    }
}

fn build_state() -> HandheldState<RecordingHapticDriver> {
    let status = StatusBar {
        clock: String::from("10:42"),
        battery_pct: 84,
        link: LinkState::Ble,
    };
    let sessions = vec![
        SessionRow {
            name: String::from("auth-refresh"),
            repo: Some(String::from("engram")),
            status: SessionStatus::WaitingPermission,
            tier: ControlTier::NativeRpc,
        },
        SessionRow {
            name: String::from("relay-load"),
            repo: Some(String::from("edith-relay")),
            status: SessionStatus::Running,
            tier: ControlTier::LivePty,
        },
        SessionRow {
            name: String::from("pty-audit"),
            repo: Some(String::from("edith-pty")),
            status: SessionStatus::Idle,
            tier: ControlTier::ObservedHook,
        },
    ];
    let quotas = QuotasView {
        quotas: vec![
            QuotaRow {
                agent: String::from("Claude"),
                remaining_pct: 72,
            },
            QuotaRow {
                agent: String::from("Codex"),
                remaining_pct: 48,
            },
            QuotaRow {
                agent: String::from("Antigravity"),
                remaining_pct: 91,
            },
        ],
        fan_out: compute_fan_out(45_000, 15_000),
    };
    HandheldState::new(status, sessions, quotas, RecordingHapticDriver::new())
}

fn main() {
    let args = match parse_args() {
        Ok(a) => a,
        Err(err) => {
            eprintln!("error: {err}");
            std::process::exit(2);
        }
    };

    if let Some(url) = &args.connect {
        let has_token = args.token.as_deref().is_some_and(|t| !t.is_empty());
        eprintln!(
            "error: live relay transport ({url}, token_provided={has_token}) is not supported in this offline preview simulator binary."
        );
        std::process::exit(2);
    }

    let mut state = build_state();
    match args.screen.as_str() {
        "fleet" => state.set_screen(Screen::FleetHome),
        "gate" => state.present_gate(sample_gate(false)),
        "blocked-gate" => state.present_gate(sample_gate(true)),
        "question" => state.present_question(QuestionView {
            prompt: String::from("Which test suite should run after merge?"),
            choices: vec![
                String::from("Unit tests only"),
                String::from("Unit + integration"),
                String::from("Skip until CI"),
                String::from("Cancel task"),
            ],
            selected: 1,
        }),
        "quotas" => state.set_screen(Screen::Quotas),
        "lock" => {
            state.present_gate(sample_gate(false));
            state.set_screen(Screen::PocketLock);
        }
        other => {
            eprintln!("error: unknown --screen value '{other}'");
            std::process::exit(2);
        }
    }

    let mut fb = Framebuffer::new();
    let mode = state.render(&mut fb);

    if args.ascii || args.png.is_none() {
        print!("{}", render_ascii(&fb));
        eprintln!(
            "screen={} update={:?} haptics={:?}",
            args.screen, mode, state.haptics.tactons
        );
    }

    if let Some(path) = &args.png {
        if let Err(err) = write_png_file(&fb, path, args.scale) {
            eprintln!("error: failed to write PNG {}: {err}", path.display());
            std::process::exit(1);
        }
        eprintln!(
            "wrote {} ({}x{} px, scale={}x)",
            path.display(),
            edith_remote_fw::EPAPER_WIDTH * args.scale as usize,
            edith_remote_fw::EPAPER_HEIGHT * args.scale as usize,
            args.scale
        );
    }
}
