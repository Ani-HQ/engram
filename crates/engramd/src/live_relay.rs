//! One pairwise relay route for one session or the whole hub. The relay sees only
//! routing headers. Enrollment, Noise confirmation and command grants stay local.

use crate::cloud::{bearer_request, console_request};
use crate::hub::HubState;
use crate::live_control::{
    DeviceId, DeviceTrustStore, HubMux, LiveResult, LiveSessionEngine, Operation, RemotePeer,
};
use crate::voice::{self, Transcriber, VoiceTranscriptEvent};
use edith_proto::{self as proto, DeviceCaps, RelayClientMsg, RelayHeader};
use hex::FromHex;
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};
use std::collections::{HashMap, HashSet};
use std::fs::{self, File, OpenOptions};
use std::io::{self, Read, Write};
use std::net::{Shutdown, TcpStream};
use std::os::unix::fs::{MetadataExt, OpenOptionsExt};
use std::path::Path;
use std::sync::Arc;
use std::sync::atomic::Ordering;
use std::time::{Duration, Instant};
use tokio::sync::watch;
use tokio::time::{sleep, timeout};
use tokio_tungstenite::tungstenite::{
    Error as WsError, Message, client::client_with_config, protocol::WebSocketConfig,
};
use ureq::rustls::{
    self,
    pki_types::{CertificateDer, ServerName, pem::PemObject},
};

/// The account mirror can only remove grants. Ignore malformed and unknown
/// IDs independently so one bad entry cannot prevent a later revocation.
pub fn sync_account_revocations(
    store: &mut DeviceTrustStore,
    revoked_ids: &[String],
) -> LiveResult<usize> {
    store.refresh()?;
    let mut count = 0;
    for raw in revoked_ids {
        let Ok(id) = DeviceId::from_hex(raw) else {
            continue;
        };
        if store
            .devices()
            .iter()
            .any(|d| d.device.device_id == id && !d.revoked)
            && store.revoke_device(id)?
        {
            count += 1;
        }
    }
    Ok(count)
}

pub async fn route_voice_audio_to_session(
    session: &mut LiveSessionEngine,
    device_caps: DeviceCaps,
    command_id: [u8; 16],
    audio: Vec<u8>,
    ext: String,
    transcriber: Arc<dyn Transcriber + Send + Sync>,
) -> LiveResult<VoiceTranscriptEvent> {
    let id = session.session_id().to_owned();
    let tier = session.tier();
    let (event, cmd) = tokio::task::spawn_blocking(move || {
        voice::transcribe_and_build_steer(
            &id,
            command_id,
            &audio,
            &ext,
            device_caps,
            tier,
            transcriber.as_ref(),
        )
    })
    .await??;
    session.apply_voice_steer(device_caps, cmd).await?;
    Ok(event)
}

const IO_TIMEOUT: Duration = Duration::from_secs(5);
const PATCH_INTERVAL: Duration = Duration::from_millis(25);
const MIN_RETRY: Duration = Duration::from_millis(100);
const MAX_RETRY: Duration = Duration::from_secs(5);
const TOKEN_ROTATE_INTERVAL: Duration = Duration::from_secs(480);

/// Supplies a fresh short-lived relay token on every connect/reconnect and
/// proactive rotation before the 600s server expiry.
pub trait RelayTokenProvider: Send + Sync {
    fn fetch_token(&self) -> LiveResult<String>;
}

pub struct StaticTokenProvider {
    token: String,
}

impl StaticTokenProvider {
    pub fn new(token: &str) -> LiveResult<Self> {
        if token.is_empty() || !token.bytes().all(|b| b.is_ascii_graphic()) {
            return Err("invalid relay token".into());
        }
        Ok(Self {
            token: token.to_owned(),
        })
    }
}

impl RelayTokenProvider for StaticTokenProvider {
    fn fetch_token(&self) -> LiveResult<String> {
        Ok(self.token.clone())
    }
}

/// Fetches a host-role relay JWT from the Gateway using the paired host bearer token.
pub struct GatewayTokenProvider {
    host: String,
    bearer_token: String,
    workspace_id: Option<i64>,
    device_id: String,
    routing_id_hex: String,
}

impl GatewayTokenProvider {
    pub fn new(
        host: String,
        bearer_token: String,
        workspace_id: Option<i64>,
        device_id: String,
        routing_id: [u8; 32],
    ) -> Self {
        Self {
            host,
            bearer_token,
            workspace_id,
            device_id,
            routing_id_hex: hex::encode(routing_id),
        }
    }
}

impl RelayTokenProvider for GatewayTokenProvider {
    fn fetch_token(&self) -> LiveResult<String> {
        let body = serde_json::json!({
            "deviceId": self.device_id,
            "role": "host",
            "routingId": self.routing_id_hex,
        });
        let resp = bearer_request(
            &self.host,
            &self.bearer_token,
            self.workspace_id,
            "POST",
            "/api/remote/relay-token",
            Some(&body),
        )
        .map_err(|e| format!("relay token request failed: {e}"))?;
        if resp.status >= 300 {
            return Err(format!("relay token denied ({})", resp.status).into());
        }
        let token = resp
            .body
            .get("token")
            .and_then(serde_json::Value::as_str)
            .filter(|t| !t.is_empty() && t.bytes().all(|b| b.is_ascii_graphic()))
            .ok_or("missing or invalid token in gateway response")?;
        Ok(token.to_owned())
    }
}

/// Deterministic routing ID derived locally from the pairing code.
/// Matches `web/remote-control-client.js` (`SHA-256("edith-route-v1:" + code)`).
pub fn derive_pairing_routing_id(code: &str) -> [u8; 32] {
    Sha256::digest(format!("edith-route-v1:{code}").as_bytes()).into()
}

/// Resolves the relay WebSocket URL from env or known deployment host.
pub fn default_relay_url(host: &str) -> String {
    if let Ok(raw) = std::env::var("ENGRAMD_RELAY_URL") {
        let trimmed = raw.trim();
        if !trimmed.is_empty() && relay_url(trimmed).is_ok() {
            return trimmed.to_string();
        }
    }
    if host.trim().trim_end_matches('/').eq_ignore_ascii_case("https://engram.ani.computer") {
        return "wss://edith-relay-l4ewh6u7va-uc.a.run.app/ws".to_string();
    }
    String::new()
}

const ROUTES_FILE: &str = "remote-routes.json";

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct RemoteRouteEntry {
    pub device_id: String,
    pub relay_url: String,
    pub routing_id_hex: String,
    pub host_id: String,
    #[serde(default)]
    pub label: String,
}

pub fn load_remote_routes(dir: &Path) -> Vec<RemoteRouteEntry> {
    let path = dir.join(ROUTES_FILE);
    let Ok(meta) = path.symlink_metadata() else {
        return Vec::new();
    };
    if !meta.is_file() || meta.uid() != edith_pty::current_euid() || meta.mode() & 0o777 != 0o600 {
        return Vec::new();
    }
    let Ok(file) = File::open(path) else {
        return Vec::new();
    };
    serde_json::from_reader(io::BufReader::new(file)).unwrap_or_default()
}

pub fn save_remote_routes(dir: &Path, routes: &[RemoteRouteEntry]) -> LiveResult<()> {
    let mut nonce = [0u8; 8];
    rand::RngCore::fill_bytes(&mut rand::rngs::OsRng, &mut nonce);
    let tmp = dir.join(format!(".routes-{}.tmp", hex::encode(nonce)));
    let mut file = OpenOptions::new()
        .write(true)
        .create_new(true)
        .mode(0o600)
        .open(&tmp)?;
    let result = (|| -> LiveResult<()> {
        file.write_all(&serde_json::to_vec(routes)?)?;
        file.sync_all()?;
        fs::rename(&tmp, dir.join(ROUTES_FILE))?;
        if let Ok(d) = File::open(dir) {
            let _ = d.sync_all();
        }
        Ok(())
    })();
    if result.is_err() {
        let _ = fs::remove_file(tmp);
    }
    result
}

pub fn upsert_remote_route(dir: &Path, entry: RemoteRouteEntry) -> LiveResult<()> {
    let mut routes = load_remote_routes(dir);
    routes.retain(|r| r.device_id != entry.device_id);
    routes.push(entry);
    save_remote_routes(dir, &routes)
}

pub fn remove_remote_route(dir: &Path, device_id: &str) -> LiveResult<()> {
    let mut routes = load_remote_routes(dir);
    let before = routes.len();
    routes.retain(|r| r.device_id != device_id);
    if routes.len() != before {
        save_remote_routes(dir, &routes)?;
    }
    Ok(())
}

pub fn parse_revoked_device_ids(body: &serde_json::Value) -> Vec<String> {
    body.get("revokedDeviceIds")
        .or_else(|| body.get("revokedIds"))
        .or_else(|| body.get("deviceIds"))
        .and_then(serde_json::Value::as_array)
        .map(|arr| {
            arr.iter()
                .filter_map(|v| {
                    v.as_str().map(str::to_owned).or_else(|| {
                        v.get("deviceId")
                            .and_then(serde_json::Value::as_str)
                            .map(str::to_owned)
                    })
                })
                .collect()
        })
        .unwrap_or_default()
}

/// Pulls revoked device IDs from `GET /api/remote/revocations` and applies them
/// monotonically to the local host trust store.
pub fn poll_gateway_revocations(state: &HubState, store: &mut DeviceTrustStore) -> LiveResult<usize> {
    let Some(cred) = state.credentials.load()? else {
        return Ok(0);
    };
    let resp = if let Some(tok) = cred.token_for_harness(None) {
        bearer_request(
            &cred.host,
            tok,
            cred.workspace_id,
            "GET",
            "/api/remote/revocations",
            None,
        )
    } else if let Some(session) = cred.companion_session.as_deref().filter(|s| !s.is_empty()) {
        console_request(
            &cred.host,
            session,
            cred.workspace_id,
            "GET",
            "/api/remote/revocations",
            None,
        )
    } else {
        return Ok(0);
    }
    .map_err(|e| format!("revocation poll failed: {e}"))?;
    if resp.status >= 300 {
        return Err(format!("revocation poll denied ({})", resp.status).into());
    }
    let ids = parse_revoked_device_ids(&resp.body);
    sync_account_revocations(store, &ids)
}

struct HubPresenceGuard(Option<(Arc<HubState>, String)>);

impl HubPresenceGuard {
    fn new(presence: Option<&(Arc<HubState>, String)>) -> Self {
        let cloned = presence.cloned();
        if let Some((ref st, ref dev_id)) = cloned {
            if let Ok(mut guard) = st.connected_remote_routes.lock() {
                guard.insert(dev_id.clone());
            }
        }
        Self(cloned)
    }
}

impl Drop for HubPresenceGuard {
    fn drop(&mut self) {
        if let Some((ref st, ref dev_id)) = self.0 {
            if let Ok(mut guard) = st.connected_remote_routes.lock() {
                guard.remove(dev_id);
            }
        }
    }
}

/// Manages background `edith-relay` WebSocket bridges for all active paired routes
/// saved in `<data_dir>/remote-routes.json`, and polls account revocations every 30s.
pub fn spawn_hub_relay_manager(state: Arc<HubState>) {
    let _ = std::thread::Builder::new()
        .name("edith-relay-mgr".into())
        .spawn(move || {
            let Ok(rt) = tokio::runtime::Builder::new_current_thread()
                .enable_all()
                .build()
            else {
                return;
            };
            rt.block_on(async move {
                struct ActiveRoute {
                    stop: watch::Sender<bool>,
                    relay_url: String,
                    routing_id_hex: String,
                    cred_key: String,
                }
                let mut active: HashMap<String, ActiveRoute> = HashMap::new();
                let mut last_revocation_poll: Option<Instant> = None;
                let mut ticks: u64 = 0;

                while !state.shutdown.load(Ordering::Relaxed) {
                    if ticks % 5 == 0 {
                        let cred = state.credentials.load().ok().flatten();
                        let bearer = cred
                            .as_ref()
                            .and_then(|c| c.token_for_harness(None).map(str::to_owned));

                        if let Some(ref c) = cred {
                            let should_poll = last_revocation_poll
                                .map(|t| t.elapsed() >= Duration::from_secs(30))
                                .unwrap_or(true);
                            if should_poll && (bearer.is_some() || c.companion_session.is_some()) {
                                last_revocation_poll = Some(Instant::now());
                                let st_poll = Arc::clone(&state);
                                let _ = tokio::task::spawn_blocking(move || {
                                    if let Ok(Some(mut store)) =
                                        DeviceTrustStore::open_readonly(&st_poll.data_dir)
                                    {
                                        let _ = poll_gateway_revocations(&st_poll, &mut store);
                                    }
                                })
                                .await;
                            }
                        }

                        let (desired_routes, active_device_ids) =
                            if let (Some(c), Some(tok)) = (cred.as_ref(), bearer.as_deref()) {
                                let routes = load_remote_routes(&state.data_dir);
                                let trust_active: HashSet<String> =
                                    DeviceTrustStore::open_readonly(&state.data_dir)
                                        .ok()
                                        .flatten()
                                        .map(|s| {
                                            s.devices()
                                                .iter()
                                                .filter(|d| !d.revoked)
                                                .map(|d| hex::encode(d.device.device_id))
                                                .collect()
                                        })
                                        .unwrap_or_default();
                                let cred_key = format!(
                                    "{}:{}:{}",
                                    c.host,
                                    c.workspace_id.unwrap_or_default(),
                                    &tok.len()
                                );
                                let filtered: Vec<RemoteRouteEntry> = routes
                                    .into_iter()
                                    .filter(|r| trust_active.contains(&r.device_id))
                                    .collect();
                                let ids: HashSet<String> =
                                    filtered.iter().map(|r| r.device_id.clone()).collect();
                                (Some((c.clone(), tok.to_owned(), cred_key, filtered)), ids)
                            } else {
                                (None, HashSet::new())
                            };

                        let cred_key_now = desired_routes
                            .as_ref()
                            .map(|(_, _, k, _)| k.as_str())
                            .unwrap_or("");
                        let mut to_stop = Vec::new();
                        for (id, entry) in &active {
                            if entry.stop.is_closed()
                                || !active_device_ids.contains(id)
                                || entry.cred_key != cred_key_now
                                || desired_routes
                                    .as_ref()
                                    .and_then(|(_, _, _, list)| {
                                        list.iter().find(|r| &r.device_id == id)
                                    })
                                    .map(|r| {
                                        r.relay_url != entry.relay_url
                                            || r.routing_id_hex != entry.routing_id_hex
                                    })
                                    .unwrap_or(true)
                            {
                                to_stop.push(id.clone());
                            }
                        }
                        for id in to_stop {
                            if let Some(entry) = active.remove(&id) {
                                let _ = entry.stop.send(true);
                            }
                            if let Ok(mut guard) = state.connected_remote_routes.lock() {
                                guard.remove(&id);
                            }
                        }

                        if let Some((c, tok, cred_key, list)) = desired_routes {
                            for route in list {
                                if active.contains_key(&route.device_id) {
                                    continue;
                                }
                                let Ok(routing_id) =
                                    <[u8; 32]>::from_hex(&route.routing_id_hex)
                                else {
                                    continue;
                                };
                                let provider = Arc::new(GatewayTokenProvider::new(
                                    c.host.clone(),
                                    tok.clone(),
                                    c.workspace_id,
                                    route.device_id.clone(),
                                    routing_id,
                                ));
                                let relay_url_str = route.relay_url.clone();
                                let bridge_res = tokio::task::spawn_blocking(move || {
                                    LiveRelayBridge::with_token_provider(
                                        &relay_url_str,
                                        provider,
                                        routing_id,
                                    )
                                })
                                .await;
                                let Ok(Ok(mut bridge)) = bridge_res else {
                                    continue;
                                };
                                let Ok(store) = DeviceTrustStore::open(&state.data_dir) else {
                                    continue;
                                };
                                let (stop_tx, mut stop_rx) = watch::channel(false);
                                let dev_id = route.device_id.clone();
                                let dev_id_presence = dev_id.clone();
                                let presence_state = Arc::clone(&state);
                                bridge.presence = Some((presence_state, dev_id_presence));
                                let hub = Arc::clone(&state);
                                active.insert(
                                    dev_id.clone(),
                                    ActiveRoute {
                                        stop: stop_tx,
                                        relay_url: route.relay_url,
                                        routing_id_hex: route.routing_id_hex,
                                        cred_key: cred_key.clone(),
                                    },
                                );
                                tokio::spawn(async move {
                                    let _ = bridge
                                        .run_hub_mux(store, hub, async move {
                                            while !*stop_rx.borrow() {
                                                if stop_rx.changed().await.is_err() {
                                                    break;
                                                }
                                            }
                                        })
                                        .await;
                                });
                            }
                        }
                    }
                    sleep(Duration::from_secs(1)).await;
                    ticks = ticks.wrapping_add(1);
                }

                for (_, entry) in active.drain() {
                    let _ = entry.stop.send(true);
                }
            });
        });
}

pub type OperationExecutor = Arc<dyn Fn(Operation) -> LiveResult<()> + Send + Sync>;

fn is_loopback_host(host: &str) -> bool {
    let lower = host.to_ascii_lowercase();
    lower == "localhost" || lower == "127.0.0.1" || lower == "[::1]"
}

fn relay_url(raw: &str) -> LiveResult<ureq::RequestUrl> {
    const INVALID: &str = "expected a wss:// relay URL (or ws:// localhost) without credentials, query, or fragment";
    let (scheme, rest) = raw.split_once("://").ok_or(INVALID)?;
    if !scheme.eq_ignore_ascii_case("ws") && !scheme.eq_ignore_ascii_case("wss") {
        return Err(INVALID.into());
    }
    let authority = rest.split(['/', '?', '#']).next().ok_or(INVALID)?;
    if authority.is_empty()
        || authority.contains('@')
        || authority.ends_with(':')
        || raw.contains(['\\', '?', '#'])
        || raw.chars().any(|c| c.is_whitespace() || c.is_control())
    {
        return Err(INVALID.into());
    }
    // Parse only, without issuing an HTTP request. Use the same canonical URL
    // for DNS, certificate verification and the WebSocket upgrade.
    let parsed = ureq::get(raw).request_url().map_err(|_| INVALID)?;
    let url = parsed.as_url();
    if !matches!(url.scheme(), "ws" | "wss")
        || !url.username().is_empty()
        || url.password().is_some()
        || url.port() == Some(0)
    {
        return Err(INVALID.into());
    }
    if url.scheme() == "ws" && !url.host_str().is_some_and(is_loopback_host) {
        return Err("relay URL must use wss:// outside localhost".into());
    }
    Ok(parsed)
}

// The daemon already ships Rustls via ureq. Use the system's PEM trust
// bundle and normal hostname verification. Never downgrade wss to ws.
fn tls_config() -> LiveResult<Arc<rustls::ClientConfig>> {
    let mut roots = rustls::RootCertStore::empty();
    for path in [
        "/etc/ssl/cert.pem",
        "/etc/ssl/certs/ca-certificates.crt",
        "/etc/pki/tls/certs/ca-bundle.crt",
    ] {
        if let Ok(certs) = CertificateDer::pem_file_iter(path) {
            roots.add_parsable_certificates(certs.filter_map(Result::ok));
            if !roots.is_empty() {
                break;
            }
        }
    }
    if roots.is_empty() {
        return Err("no system TLS trust bundle available for wss".into());
    }
    Ok(Arc::new(
        rustls::ClientConfig::builder()
            .with_root_certificates(roots)
            .with_no_client_auth(),
    ))
}

pub struct LiveRelayBridge {
    url: ureq::RequestUrl,
    auth: Vec<u8>,
    token_provider: Option<Arc<dyn RelayTokenProvider>>,
    routing_id: [u8; 32],
    seq: u64,
    presence: Option<(Arc<HubState>, String)>,
}

impl LiveRelayBridge {
    pub fn new(url: &str, token: &str, routing_id: [u8; 32]) -> LiveResult<Self> {
        let _ = StaticTokenProvider::new(token)?;
        Ok(Self {
            url: relay_url(url)?,
            auth: RelayClientMsg::Auth {
                token: token.into(),
            }
            .encode()?,
            token_provider: None,
            routing_id,
            seq: 0,
            presence: None,
        })
    }

    pub fn with_token_provider(
        url: &str,
        provider: Arc<dyn RelayTokenProvider>,
        routing_id: [u8; 32],
    ) -> LiveResult<Self> {
        let initial = provider.fetch_token()?;
        if initial.is_empty() || !initial.bytes().all(|b| b.is_ascii_graphic()) {
            return Err("invalid relay token".into());
        }
        Ok(Self {
            url: relay_url(url)?,
            auth: RelayClientMsg::Auth { token: initial }.encode()?,
            token_provider: Some(provider),
            routing_id,
            seq: 0,
            presence: None,
        })
    }

    fn refresh_auth(&mut self) -> LiveResult<()> {
        if let Some(ref provider) = self.token_provider {
            let fresh = provider.fetch_token()?;
            if fresh.is_empty() || !fresh.bytes().all(|b| b.is_ascii_graphic()) {
                return Err("invalid relay token".into());
            }
            self.auth = RelayClientMsg::Auth { token: fresh }.encode()?;
        }
        Ok(())
    }

    /// Keep the session epoch, sequence and command receipts across transient
    /// disconnects. Each WebSocket starts with fresh Noise handshake state.
    pub async fn run(
        self,
        store: DeviceTrustStore,
        session: LiveSessionEngine,
        shutdown: impl Future<Output = ()>,
    ) -> LiveResult<()> {
        self.run_with_executor(store, session, None, shutdown).await
    }

    /// Same as `run`, but routes approved `NativeRpc` operations to `executor`.
    pub async fn run_with_executor(
        self,
        store: DeviceTrustStore,
        session: LiveSessionEngine,
        executor: Option<OperationExecutor>,
        shutdown: impl Future<Output = ()>,
    ) -> LiveResult<()> {
        self.run_route(store, session, executor, shutdown).await
    }

    /// Every session on this pairwise route shares a confirmed Noise transport.
    /// Session identifiers and commands are only read from authenticated envelopes.
    pub async fn run_hub_mux(
        self,
        store: DeviceTrustStore,
        hub_state: Arc<HubState>,
        shutdown: impl Future<Output = ()>,
    ) -> LiveResult<()> {
        let expected_device = self
            .presence
            .as_ref()
            .map(|(_, id)| DeviceId::from_hex(id))
            .transpose()?;
        self.run_route(
            store,
            HubMux::new(hub_state, expected_device),
            None,
            shutdown,
        )
        .await
    }

    async fn run_route(
        self,
        store: DeviceTrustStore,
        session: impl RelaySource,
        executor: Option<OperationExecutor>,
        shutdown: impl Future<Output = ()>,
    ) -> LiveResult<()> {
        let host = self.url.host().trim_matches(['[', ']']).to_owned();
        let port = self
            .url
            .as_url()
            .port_or_known_default()
            .ok_or("invalid relay port")?;
        let tls = if self.url.scheme() == "wss" {
            Some(tokio::task::spawn_blocking(tls_config).await??)
        } else {
            None
        };
        let mut state = Host {
            bridge: self,
            store,
            session,
            executor,
        };
        let mut delay = MIN_RETRY;
        tokio::pin!(shutdown);
        loop {
            let connect = tokio::net::TcpStream::connect((host.as_str(), port));
            let result = tokio::select! {
                biased;
                _ = &mut shutdown => return Ok(()),
                result = timeout(IO_TIMEOUT, connect) => result,
            };
            if let Ok(Ok(tcp)) = result {
                let tcp = tcp.into_std()?;
                tcp.set_nonblocking(false)?;
                tcp.set_nodelay(true)?;
                tcp.set_read_timeout(Some(IO_TIMEOUT))?;
                tcp.set_write_timeout(Some(IO_TIMEOUT))?;
                let cancel = CancelSocket(tcp.try_clone()?);
                let tls = tls.clone();
                let start = Instant::now();
                // Rustls, the trust-store file lock, fsync and local socket
                // writes are synchronous. Keep them all off Tokio workers.
                let mut task = tokio::task::spawn_blocking(move || {
                    let result = state.exchange(tcp, tls);
                    (state, result)
                });
                let result;
                (state, result) = tokio::select! {
                    biased;
                    _ = &mut shutdown => {
                        drop(cancel);
                        let _ = task.await?;
                        return Ok(());
                    }
                    result = &mut task => result?,
                };
                match result {
                    Ok(()) => return Ok(()),
                    Err(err)
                        if err.is::<WsError>()
                            || err.is::<edith_proto::RelayWireError>()
                            || err.is::<io::Error>() => {}
                    Err(err) => return Err(err),
                }
                if start.elapsed() >= MAX_RETRY {
                    delay = MIN_RETRY;
                }
            }
            tokio::select! {
                _ = &mut shutdown => return Ok(()),
                _ = sleep(delay) => delay = (delay * 2).min(MAX_RETRY),
            }
        }
    }
}

// Closing the shared socket also interrupts a blocked read/write or upgrade
// when the future is cancelled without an explicit shutdown signal.
struct CancelSocket(TcpStream);

impl Drop for CancelSocket {
    fn drop(&mut self) {
        let _ = self.0.shutdown(Shutdown::Both);
    }
}

/// Share reconnects, Noise confirmation and transport framing with the CLI.
pub(crate) trait RelaySource: Send + 'static {
    fn epoch(&self) -> u64;
    fn updates(
        &mut self,
        store: &mut DeviceTrustStore,
        peer: &mut RemotePeer,
    ) -> LiveResult<Vec<Vec<u8>>>;
    fn command(
        &mut self,
        store: &mut DeviceTrustStore,
        peer: &mut RemotePeer,
        frame: &[u8],
        executor: Option<&OperationExecutor>,
    ) -> LiveResult<Vec<Vec<u8>>>;
}

impl RelaySource for LiveSessionEngine {
    fn epoch(&self) -> u64 {
        self.session_epoch()
    }

    fn updates(
        &mut self,
        store: &mut DeviceTrustStore,
        peer: &mut RemotePeer,
    ) -> LiveResult<Vec<Vec<u8>>> {
        self.encrypted_patch(store, peer)
    }

    fn command(
        &mut self,
        store: &mut DeviceTrustStore,
        peer: &mut RemotePeer,
        frame: &[u8],
        executor: Option<&OperationExecutor>,
    ) -> LiveResult<Vec<Vec<u8>>> {
        self.handle_encrypted_command(store, peer, frame, |op| match executor {
            Some(exec) => exec(op),
            None => Err("relay has no local operation executor".into()),
        })
    }
}

struct Host<S = LiveSessionEngine> {
    bridge: LiveRelayBridge,
    store: DeviceTrustStore,
    session: S,
    executor: Option<OperationExecutor>,
}

#[derive(Default)]
struct Peers {
    pending: Option<RemotePeer>,
    active: Option<RemotePeer>,
}

impl<S: RelaySource> Host<S> {
    fn exchange(
        &mut self,
        tcp: TcpStream,
        tls: Option<Arc<rustls::ClientConfig>>,
    ) -> LiveResult<()> {
        let control = tcp.try_clone()?;
        if let Some(config) = tls {
            let host = self.bridge.url.host().trim_matches(['[', ']']);
            let name = ServerName::try_from(host.to_owned())?;
            let conn = rustls::ClientConnection::new(config, name)?;
            self.pump(rustls::StreamOwned::new(conn, tcp), control)
        } else {
            self.pump(tcp, control)
        }
    }

    fn pump(&mut self, stream: impl Read + Write, control: TcpStream) -> LiveResult<()> {
        let config = WebSocketConfig::default()
            .read_buffer_size(4096)
            .write_buffer_size(0)
            .max_write_buffer_size(256_000)
            .max_frame_size(Some(proto::MAX_RELAY_FRAME_BYTES))
            .max_message_size(Some(proto::MAX_RELAY_FRAME_BYTES));
        let (mut ws, _) =
            client_with_config(self.bridge.url.as_url().as_str(), stream, Some(config)).map_err(
                |error| -> Box<dyn std::error::Error + Send + Sync> {
                    use tokio_tungstenite::tungstenite::HandshakeError::Failure;
                    match error {
                        Failure(WsError::Io(e)) if e.kind() == io::ErrorKind::InvalidData => {
                            "relay TLS verification or handshake failed".into()
                        }
                        Failure(WsError::Http(response)) if response.status().is_client_error() => {
                            "relay denied WebSocket upgrade".into()
                        }
                        _ => WsError::ConnectionClosed.into(),
                    }
                },
            )?;
        let _ = self.bridge.refresh_auth();
        ws.send(Message::binary(self.bridge.auth.clone()))?;
        let _hub_guard = HubPresenceGuard::new(self.bridge.presence.as_ref());
        let auth_started = Instant::now();
        control.set_read_timeout(Some(PATCH_INTERVAL))?;
        let mut peers = Peers::default();
        let mut tick = Instant::now();
        loop {
            if self.bridge.token_provider.is_some() && auth_started.elapsed() >= TOKEN_ROTATE_INTERVAL {
                return Err(WsError::ConnectionClosed.into());
            }
            let mut frames = Vec::new();
            if tick.elapsed() >= PATCH_INTERVAL {
                tick = Instant::now();
                if let Some(peer) = &mut peers.active {
                    match self.session.updates(&mut self.store, peer) {
                        Ok(output) => frames = output,
                        Err(err)
                            if matches!(
                                err.downcast_ref(),
                                Some(edith_pty::PtyError::SessionClosed)
                            ) =>
                        {
                            return Ok(());
                        }
                        // Transient snapshot timeout must not permanently kill the bridge.
                        Err(_) => {}
                    }
                }
            }
            // Always give inbound control frames (e.g. Interrupt / Ping) a turn
            // so continuous PTY output can never starve them.
            match ws.read() {
                Ok(Message::Binary(bytes)) => {
                    match RelayClientMsg::decode(&bytes) {
                        Ok(RelayClientMsg::Ping) => {
                            ws.send(Message::binary(RelayClientMsg::Pong.encode()?))?;
                        }
                        Ok(RelayClientMsg::Packet { header, ciphertext })
                            if header.routing_id == self.bridge.routing_id =>
                        {
                            frames.extend(self.packet(&mut peers, header, &ciphertext));
                        }
                        Ok(RelayClientMsg::Error { .. }) => {
                            return Err("relay authentication or routing denied".into());
                        }
                        // An unknown tag must not discard already-encrypted updates.
                        Ok(_) | Err(edith_proto::RelayWireError::UnknownTag) => {}
                        Err(err) => return Err(err.into()),
                    }
                }
                Ok(Message::Ping(_)) => {
                    ws.flush()?; // Tungstenite queues the matching WebSocket pong.
                }
                Ok(Message::Close(_)) => return Err(WsError::ConnectionClosed.into()),
                Ok(_) => {}
                Err(WsError::Io(e))
                    if matches!(
                        e.kind(),
                        io::ErrorKind::WouldBlock | io::ErrorKind::TimedOut
                    ) => {}
                Err(e) => return Err(e.into()),
            }
            for ciphertext in frames {
                self.bridge.seq = self
                    .bridge
                    .seq
                    .checked_add(1)
                    .ok_or("relay sequence exhausted")?;
                let header = RelayHeader {
                    routing_id: self.bridge.routing_id,
                    session_epoch: self.session.epoch(),
                    seq: self.bridge.seq,
                    flags: 0,
                };
                ws.send(Message::binary(
                    RelayClientMsg::Packet { header, ciphertext }.encode()?,
                ))?;
            }
        }
    }

    fn packet(&mut self, peers: &mut Peers, header: RelayHeader, frame: &[u8]) -> Vec<Vec<u8>> {
        // The relay header is only a routing hint. The engine independently
        // verifies the encrypted epoch, session ID, sequence and device grants.
        if peers.active.as_ref().is_some_and(RemotePeer::is_closed) {
            peers.active = None;
        }
        if header.session_epoch == self.session.epoch() {
            if let Some(active) = &mut peers.active {
                match self
                    .session
                    .command(&mut self.store, active, frame, self.executor.as_ref())
                {
                    Ok(output) => return output,
                    Err(err) if err.is::<proto::CryptoError>() => {}
                    Err(_) => return Vec::new(),
                }
            }
            if let Some(mut pending) = peers.pending.take() {
                match self.session.command(
                    &mut self.store,
                    &mut pending,
                    frame,
                    self.executor.as_ref(),
                ) {
                    Ok(output) if !output.is_empty() => {
                        peers.active = Some(pending);
                        return output;
                    }
                    _ => {
                        // Preserve the pending handshake on stray/garbage frames.
                        if !pending.is_closed() {
                            peers.pending = Some(pending);
                        }
                    }
                }
            }
        }
        // A controller can reconnect with zero or an old epoch. Never displace
        // a confirmed peer on msg1 alone, even if the Noise static key is known.
        if let Ok((candidate, msg2)) = self.store.respond(frame) {
            peers.pending = Some(candidate);
            return vec![msg2];
        }
        Vec::new()
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::live_control::{self, DeviceEnrollment, Harness};
    use crate::store::now_ms;
    use crate::voice::{TempAudioGuard, VoiceError};
    use edith_proto::{ControlCmd, DisplayProfile, Envelope, GateState, MessageBody, TaintFlags};
    use edith_pty::{PtyConfig, PtySession};
    use edith_relay::{
        auth::{Claims, Role, mint_routing_token},
        config::RelayConfig,
        server::RelayServer,
    };
    use futures_util::{SinkExt, StreamExt};
    use rand::rngs::OsRng;
    use std::{fs, os::unix::fs::DirBuilderExt, path::PathBuf};
    use tokio::sync::oneshot;
    use tokio_tungstenite::{MaybeTlsStream, WebSocketStream, connect_async};

    const ROUTE: [u8; 32] = [0xaa; 32];
    const ID: DeviceId = [0xbc; 16];
    const PROFILE: DisplayProfile = DisplayProfile::RichMobile;
    const SECRET: &[u8] = b"loopback relay test signing secret";

    struct Dir(PathBuf);

    impl Dir {
        fn new() -> Self {
            let path = PathBuf::from(format!("/tmp/s10-{}", rand::random::<u64>()));
            fs::DirBuilder::new().mode(0o700).create(&path).unwrap();
            Self(path)
        }

        fn store(&self) -> DeviceTrustStore {
            DeviceTrustStore::open(&self.0).unwrap()
        }

        fn enroll(&self, id: DeviceId, caps: DeviceCaps) -> proto::StaticSecret {
            let key = proto::generate_static_secret(&mut OsRng).unwrap();
            let device = DeviceEnrollment {
                device_id: id,
                label: "controller".into(),
                display_profile: PROFILE,
                sig_alg: proto::SignatureAlgorithm::Ed25519,
                verify_key_bytes: ed25519_dalek::SigningKey::generate(&mut OsRng)
                    .verifying_key()
                    .to_bytes()
                    .to_vec(),
                x25519_pub: proto::PublicKey::from(&key).to_bytes(),
                caps,
            };
            let code = self
                .store()
                .create_pairing_offer("host", None, None, 60_000)
                .unwrap()
                .offer
                .pairing_code;
            let mut args = vec![
                "enroll".into(),
                "--code".into(),
                code,
                "--device-json".into(),
                serde_json::to_string(&device).unwrap(),
            ];
            assert!(live_control::cli(&self.0, &args).is_err());
            assert!(
                !self
                    .store()
                    .devices()
                    .iter()
                    .any(|d| d.device.device_id == id)
            );
            args.push("--confirm".into());
            live_control::cli(&self.0, &args).unwrap();
            key
        }
    }

    impl Drop for Dir {
        fn drop(&mut self) {
            let _ = fs::remove_dir_all(&self.0);
        }
    }

    #[test]
    fn validates_relay_url_token_and_flags_before_connecting() {
        for raw in [
            "",
            "https://host",
            "ws://",
            "ws:///path",
            "ws:/host/x://y",
            "ws://@host",
            "wss://user:secret@host/",
            "ws://host:0",
            "ws://host:65536",
            "ws://bad host/",
            "ws://host/#fragment",
            "ws://host\\x",
            "ws://\nhost",
        ] {
            assert!(
                LiveRelayBridge::new(raw, "token", ROUTE).is_err(),
                "{raw:?}"
            );
        }
        for url in [
            "ws://127.0.0.1:8787/",
            "wss://relay.example/path",
            "ws://[::1]",
        ] {
            assert!(LiveRelayBridge::new(url, "token", ROUTE).is_ok());
        }
        for token in ["", " ", "two words", "bad\n"] {
            assert!(LiveRelayBridge::new("ws://host", token, ROUTE).is_err());
        }
        let dir = Dir::new();
        let mut args: Vec<String> = [
            "remote-bridge",
            "--session",
            &hex::encode(ID),
            "--relay",
            "ws://host",
            "--token",
            "token",
            "--routing-id",
            "abc",
        ]
        .into_iter()
        .map(String::from)
        .collect();
        let error = |args: &[String]| live_control::cli(&dir.0, args).unwrap_err().to_string();
        assert!(error(&args).contains("routing ID"));
        args.pop();
        assert!(error(&args).contains("missing value"));
        args.extend([hex::encode(ROUTE), "--token".into(), "second".into()]);
        assert!(error(&args).contains("duplicate"));
        args[9] = "--unexpected".into();
        assert!(error(&args).contains("unexpected"));
    }

    #[test]
    fn account_revocation_denies_gates_once_and_ignores_malformed_ids() {
        let dir = Dir::new();
        let mut stale = dir.store();
        let secret = dir.enroll(ID, DeviceCaps::VIEW | DeviceCaps::DECIDE);
        let mut store = dir.store();
        let session = LiveSessionEngine::native("thread", Harness::Codex, io::sink()).unwrap();
        let gate = store.request_clear_taint(&session, ID).unwrap();
        assert_eq!(
            store.gate_state(&gate.gate_id).unwrap(),
            Some(GateState::Pending)
        );
        let mut ids = vec![
            "".into(),
            "ab".repeat(15),
            "00".repeat(17),
            "zz".repeat(16),
            "é".repeat(16),
            hex::encode([0; 16]),
            format!(" {} ", hex::encode(ID)),
        ];
        assert_eq!(sync_account_revocations(&mut store, &ids).unwrap(), 0);
        ids.extend([hex::encode_upper(ID), hex::encode(ID)]);
        assert_eq!(sync_account_revocations(&mut store, &ids).unwrap(), 1);
        assert_eq!(
            store.gate_state(&gate.gate_id).unwrap(),
            Some(GateState::Denied)
        );
        assert_eq!(sync_account_revocations(&mut stale, &ids).unwrap(), 0);
        assert!(stale.devices()[0].revoked);
        let (_, msg1) =
            proto::NoiseInitiator::start(&secret, store.host_public_keys().1, &mut OsRng).unwrap();
        assert!(store.respond(&msg1).is_err());
    }

    struct LocalVoice(std::thread::ThreadId);

    impl Transcriber for LocalVoice {
        fn engine(&self) -> &'static str {
            "local-test"
        }

        fn transcribe(&self, audio: &TempAudioGuard) -> Result<String, VoiceError> {
            assert_ne!(std::thread::current().id(), self.0);
            assert_eq!(fs::read(audio.path())?, b"recording");
            Ok(" review\nchanges ".into())
        }
    }

    #[tokio::test(flavor = "current_thread")]
    async fn voice_runs_off_worker_and_steers_only_authorized_native_sessions() {
        let dir = Dir::new();
        let path = dir.0.join("input");
        let mut session =
            LiveSessionEngine::native("thread", Harness::Codex, fs::File::create(&path).unwrap())
                .unwrap();
        session
            .native_events(
                r#"{"method":"turn/started","params":{"threadId":"thread","turn":{"id":"t"}}}"#,
            )
            .unwrap();
        let mut observed =
            LiveSessionEngine::observe_transcript("observed", &path, Harness::Codex).unwrap();
        let engine = Arc::new(LocalVoice(std::thread::current().id()));
        for (target, caps) in [
            (&mut session, DeviceCaps::VIEW),
            (&mut observed, DeviceCaps::STEER),
        ] {
            let err = route_voice_audio_to_session(
                target,
                caps,
                ID,
                vec![],
                "wav".into(),
                engine.clone(),
            )
            .await
            .unwrap_err();
            assert_eq!(
                err.downcast_ref::<VoiceError>(),
                Some(&VoiceError::Unauthorized)
            );
            assert!(target.taint().is_empty());
        }
        assert!(fs::read(&path).unwrap().is_empty());
        let event = route_voice_audio_to_session(
            &mut session,
            DeviceCaps::STEER,
            ID,
            b"recording".to_vec(),
            "wav".into(),
            engine,
        )
        .await
        .unwrap();
        assert_eq!(event.session_id, "thread");
        assert_eq!(event.transcript, "review changes");
        assert!(event.local_only);
        assert!(session.taint().contains(TaintFlags::UNTRUSTED_INPUT));
        let sent: serde_json::Value = serde_json::from_slice(&fs::read(path).unwrap()).unwrap();
        assert_eq!(sent["id"], hex::encode(ID));
        assert_eq!(sent["method"], "turn/steer");
        assert_eq!(sent["params"]["expectedTurnId"], "t");
        assert_eq!(sent["params"]["input"][0]["text"], event.transcript);
    }

    type Client = WebSocketStream<MaybeTlsStream<tokio::net::TcpStream>>;

    fn token(role: Role) -> String {
        mint_routing_token(
            SECRET,
            &Claims {
                role,
                routing_id: ROUTE,
                host_id: "host".into(),
                device_id: hex::encode(ID),
                org_id: "org".into(),
                aud: "test".into(),
                exp_unix_s: (now_ms() / 1000) as u64 + 60,
            },
        )
        .unwrap()
    }

    async fn send(ws: &mut Client, message: RelayClientMsg) {
        ws.send(Message::binary(message.encode().unwrap()))
            .await
            .unwrap();
    }

    fn header(session_epoch: u64, seq: u64) -> RelayHeader {
        RelayHeader {
            session_epoch,
            routing_id: ROUTE,
            seq,
            flags: 0,
        }
    }

    fn packet(epoch: u64, seq: u64, ciphertext: Vec<u8>) -> RelayClientMsg {
        RelayClientMsg::Packet {
            header: header(epoch, seq),
            ciphertext,
        }
    }

    async fn receive(ws: &mut Client) -> (RelayHeader, Vec<u8>) {
        let data = ws.next().await.unwrap().unwrap().into_data();
        let RelayClientMsg::Packet { header, ciphertext } = RelayClientMsg::decode(&data).unwrap()
        else {
            panic!("expected relay packet")
        };
        assert_eq!(header.routing_id, ROUTE);
        (header, ciphertext)
    }

    fn encrypt(
        session_id: &str,
        epoch: u64,
        seq: u64,
        body: MessageBody,
        transport: &mut proto::Transport,
    ) -> Vec<u8> {
        let env = Envelope {
            session_id: session_id.into(),
            session_epoch: epoch,
            seq,
            timestamp_ms: now_ms(),
            body,
        };
        transport
            .encrypt(&proto::encode_envelope(&env, PROFILE).unwrap())
            .unwrap()
    }

    #[test]
    fn replacement_requires_confirmation_and_revocation_stops_unsolicited_output() {
        let dir = Dir::new();
        let viewer = dir.enroll(ID, DeviceCaps::VIEW);
        let writer = dir.enroll([2; 16], DeviceCaps::VIEW | DeviceCaps::PTY_WRITE);
        let mut host = Host {
            bridge: LiveRelayBridge::new("ws://localhost", "test", ROUTE).unwrap(),
            store: dir.store(),
            session: LiveSessionEngine::run_wrapped_session(
                &dir.0,
                PtyConfig {
                    program: "/bin/sh".into(),
                    args: vec!["-c".into(), "read line".into()],
                    ..PtyConfig::default()
                },
            )
            .unwrap(),
            executor: None,
        };
        let id = host.session.session_id().to_owned();
        let epoch = host.session.session_epoch();
        let key = host.store.host_public_keys().1;
        let mut peers = Peers::default();
        let start = |host: &mut Host, peers: &mut Peers, secret: &proto::StaticSecret| {
            let (init, msg1) = proto::NoiseInitiator::start(secret, key, &mut OsRng).unwrap();
            let response = host.packet(peers, header(0, 1), &msg1);
            init.finish(&response[0]).unwrap()
        };
        let mut first = start(&mut host, &mut peers, &viewer);
        assert!(peers.active.is_none());
        let ping = encrypt(&id, epoch, 1, MessageBody::Ping, &mut first);
        assert_eq!(host.packet(&mut peers, header(epoch, 2), &ping).len(), 1);
        let mut second = start(&mut host, &mut peers, &writer);
        let ping = encrypt(&id, epoch, 2, MessageBody::Ping, &mut first);
        assert_eq!(host.packet(&mut peers, header(epoch, 3), &ping).len(), 1);
        assert!(dir.store().revoke_device(ID).unwrap());
        let peer = peers.active.as_mut().unwrap();
        assert!(
            host.session
                .encrypted_patch(&mut host.store, peer)
                .unwrap()
                .is_empty()
        );
        assert!(peer.is_closed());
        let ping = encrypt(&id, epoch, 1, MessageBody::Ping, &mut second);
        assert_eq!(host.packet(&mut peers, header(epoch, 2), &ping).len(), 1);
        let resume = MessageBody::ResumeFrom {
            session_epoch: epoch,
            last_seq: 0,
            display_profile: PROFILE,
        };
        let frame = encrypt(&id, epoch, 2, resume, &mut second);
        // Every grant includes VIEW, so the replacement gets a fresh snapshot
        // (plus its style overlay) and then nothing unsolicited.
        assert!(!host.packet(&mut peers, header(epoch, 3), &frame).is_empty());
        assert!(
            host.session
                .encrypted_patch(&mut host.store, peers.active.as_mut().unwrap())
                .unwrap()
                .is_empty()
        );
    }

    #[tokio::test]
    async fn reconnect_authenticates_again_answers_pings_and_stops() {
        let dir = Dir::new();
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let url = format!("ws://{}", listener.local_addr().unwrap());
        let bridge = LiveRelayBridge::new(&url, "test", ROUTE).unwrap();
        let session = LiveSessionEngine::native("thread", Harness::Codex, io::sink()).unwrap();
        let (stop, stopped) = oneshot::channel();
        let task = tokio::spawn(bridge.run(dir.store(), session, async {
            let _ = stopped.await;
        }));
        timeout(IO_TIMEOUT, async {
            for attempt in 0..2 {
                let (tcp, _) = listener.accept().await.unwrap();
                let mut ws = tokio_tungstenite::accept_async(tcp).await.unwrap();
                let auth = ws.next().await.unwrap().unwrap().into_data();
                assert_eq!(
                    RelayClientMsg::decode(&auth).unwrap(),
                    RelayClientMsg::Auth {
                        token: "test".into()
                    }
                );
                if attempt == 0 {
                    continue; // Abruptly drop this connection.
                }
                ws.send(Message::binary(RelayClientMsg::Ping.encode().unwrap()))
                    .await
                    .unwrap();
                let pong = ws.next().await.unwrap().unwrap().into_data();
                assert_eq!(RelayClientMsg::decode(&pong).unwrap(), RelayClientMsg::Pong);
                ws.send(Message::Ping(vec![7].into())).await.unwrap();
                assert_eq!(
                    ws.next().await.unwrap().unwrap(),
                    Message::Pong(vec![7].into())
                );
            }
            stop.send(()).unwrap();
            task.await.unwrap().unwrap();
        })
        .await
        .unwrap();
    }

    #[tokio::test]
    async fn real_bridge_relays_encrypted_shell_input_and_dirty_rows() {
        let dir = Dir::new();
        let secret = dir.enroll(ID, DeviceCaps::VIEW | DeviceCaps::PTY_WRITE);
        let store = dir.store();
        let host_key = store.host_public_keys().1;
        let id = hex::encode(rand::random::<[u8; 16]>());
        let holder = PtySession::spawn(
            &dir.0,
            &id,
            PtyConfig {
                program: "/bin/sh".into(),
                args: vec![
                    "-c".into(),
                    "read line; echo LIVE_BRIDGE_${line}; read finish".into(),
                ],
                ..PtyConfig::default()
            },
        )
        .unwrap();
        // Exercise the same attach path as remote-bridge, in a separate engine
        // from the holder. The controller never accesses the PTY directly.
        let session = LiveSessionEngine::bridge_session(&dir.0, &id).unwrap();
        let epoch = session.session_epoch();
        let mut cfg = RelayConfig::new(SECRET, "test");
        cfg.bind = ([127, 0, 0, 1], 0).into();
        cfg.health_addr = None;
        let relay = RelayServer::bind(cfg).await.unwrap();
        let url = format!("ws://{}/", relay.local_addr());
        let server = tokio::spawn(relay.run());
        let bridge = LiveRelayBridge::new(&url, &token(Role::Host), ROUTE).unwrap();
        let (stop, stopped) = oneshot::channel();
        let bridge_task = tokio::spawn(bridge.run(store, session, async {
            let _ = stopped.await;
        }));
        timeout(IO_TIMEOUT, async {
            let (mut ws, _) = connect_async(&url).await.unwrap();
            send(
                &mut ws,
                RelayClientMsg::Auth {
                    token: token(Role::Controller),
                },
            )
            .await;
            // The relay has no Auth ACK. Retry only msg1 until the host joins.
            let (init, msg1) = proto::NoiseInitiator::start(&secret, host_key, &mut OsRng).unwrap();
            let (header, msg2) = loop {
                send(&mut ws, packet(0, 1, msg1.clone())).await;
                if let Ok(reply) = timeout(Duration::from_millis(300), receive(&mut ws)).await {
                    break reply;
                }
            };
            assert_eq!(header.session_epoch, epoch);
            let mut transport = init.finish(&msg2).unwrap();
            let ping = encrypt(
                &id,
                header.session_epoch,
                1,
                MessageBody::Ping,
                &mut transport,
            );
            send(&mut ws, packet(epoch, 2, ping)).await;
            let mut seq = header.seq;
            let mut rev = None;
            let mut pong = false;
            let mut ack = false;
            loop {
                let (header, frame) = receive(&mut ws).await;
                assert_eq!(header.session_epoch, epoch);
                assert!(header.seq > seq);
                seq = header.seq;
                let plain = transport.decrypt(&frame).unwrap();
                let reply = proto::decode_envelope(&plain, PROFILE).unwrap().unwrap();
                assert_eq!(reply.session_id, id);
                assert_eq!(reply.session_epoch, epoch);
                match reply.body {
                    MessageBody::Pong => pong = true,
                    MessageBody::Ack { seq: 2 } => ack = true,
                    MessageBody::Event(proto::AgentEvent::Output(
                        proto::OutputPayload::TerminalPatch(patch),
                    )) => {
                        patch.validate().unwrap();
                        assert_eq!(patch.base_rev, rev);
                        if rev.is_none() {
                            assert!(pong);
                            let input = MessageBody::Control(ControlCmd::PtyInput {
                                command_id: [1; 16],
                                data: b"OK\n".to_vec(),
                            });
                            send(
                                &mut ws,
                                packet(epoch, 3, encrypt(&id, epoch, 2, input, &mut transport)),
                            )
                            .await;
                        } else if patch
                            .dirty_rows
                            .iter()
                            .any(|row| row.text.contains("LIVE_BRIDGE_OK"))
                        {
                            assert!(ack);
                            break;
                        }
                        rev = Some(patch.rev);
                    }
                    MessageBody::Terminal(proto::TerminalExt::Style(style)) => {
                        assert!(style.total >= 1 && Some(style.rev) >= rev);
                    }
                    _ => panic!("unexpected response"),
                }
            }
        })
        .await
        .expect("timed out waiting for LIVE_BRIDGE_OK");
        stop.send(()).unwrap();
        timeout(IO_TIMEOUT, bridge_task)
            .await
            .unwrap()
            .unwrap()
            .unwrap();
        assert!(!holder.is_exited());
        server.abort();
    }

    #[test]
    fn token_provider_refreshes_auth_frame_and_rejects_empty_tokens() {
        use std::sync::atomic::{AtomicUsize, Ordering};
        struct CountingProvider(AtomicUsize);
        impl RelayTokenProvider for CountingProvider {
            fn fetch_token(&self) -> LiveResult<String> {
                let n = self.0.fetch_add(1, Ordering::SeqCst) + 1;
                Ok(format!("tok-{n}"))
            }
        }
        let provider = Arc::new(CountingProvider(AtomicUsize::new(0)));
        let mut bridge = LiveRelayBridge::with_token_provider(
            "ws://127.0.0.1:8787/ws",
            provider.clone(),
            [7u8; 32],
        )
        .unwrap();
        assert_eq!(
            RelayClientMsg::decode(&bridge.auth).unwrap(),
            RelayClientMsg::Auth { token: "tok-1".into() }
        );
        bridge.refresh_auth().unwrap();
        assert_eq!(
            RelayClientMsg::decode(&bridge.auth).unwrap(),
            RelayClientMsg::Auth { token: "tok-2".into() }
        );
        assert!(StaticTokenProvider::new("").is_err());
        assert!(StaticTokenProvider::new("bad token").is_err());
    }

    #[test]
    fn poll_gateway_revocations_is_noop_without_credentials() {
        let dir = tempfile_dir("poll-rev-noop");
        let credentials = crate::keychain::CredentialStore::new_isolated_for_test(dir.clone());
        let store_db = crate::store::EncryptedLocalStore::open(&dir.join("cache.sqlite"), [11u8; 32]).unwrap();
        let state = crate::hub::HubState {
            data_dir: dir.clone(),
            credentials,
            store: store_db,
            socket_path: dir.join("engramd.sock"),
            http_port: None,
            local_secret: "secret".into(),
            shutdown: std::sync::atomic::AtomicBool::new(false),
            device_flow: std::sync::Mutex::new(None),
            last_catalog_refresh_ms: std::sync::atomic::AtomicI64::new(0),
            active_sessions: std::sync::Mutex::new(std::collections::HashMap::new()),
            pending_drains: std::sync::Mutex::new(std::collections::HashMap::new()),
            pending_permissions: std::sync::Mutex::new(std::collections::HashMap::new()),
            attention_reconciler: std::sync::Mutex::new(Default::default()),
            pending_steers: std::sync::Mutex::new(Vec::new()),
            cloud_overview: std::sync::Mutex::new(Default::default()),
            pending_remote_offer: std::sync::Mutex::new(None),
            connected_remote_routes: std::sync::Mutex::new(std::collections::HashSet::new()),
        };
        let mut trust = DeviceTrustStore::open(&dir.join("trust")).unwrap();
        assert_eq!(poll_gateway_revocations(&state, &mut trust).unwrap(), 0);
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn derive_pairing_routing_id_matches_sha256_vector() {
        let code = "test-pair-code-42";
        let expected: [u8; 32] = Sha256::digest(format!("edith-route-v1:{code}").as_bytes()).into();
        assert_eq!(derive_pairing_routing_id(code), expected);
        assert_ne!(derive_pairing_routing_id("other"), expected);
    }

    #[test]
    fn parse_revoked_device_ids_prefers_revoked_device_ids_field() {
        let body = serde_json::json!({
            "revokedDeviceIds": ["aa", "bb"],
            "revokedIds": ["wrong"]
        });
        assert_eq!(parse_revoked_device_ids(&body), vec!["aa", "bb"]);
        let fallback = serde_json::json!({ "revokedIds": ["cc"] });
        assert_eq!(parse_revoked_device_ids(&fallback), vec!["cc"]);
    }

    #[test]
    fn remote_routes_persist_with_0600_mode_and_round_trip() {
        use std::os::unix::fs::PermissionsExt;
        let dir = tempfile_dir("routes-0600");
        let entry = RemoteRouteEntry {
            device_id: "aa".repeat(16),
            relay_url: "wss://edith-relay-l4ewh6u7va-uc.a.run.app/ws".into(),
            routing_id_hex: "bb".repeat(32),
            host_id: "mac-1".into(),
            label: "iPhone".into(),
        };
        upsert_remote_route(&dir, entry.clone()).unwrap();
        let mode = std::fs::metadata(dir.join(ROUTES_FILE)).unwrap().permissions().mode() & 0o777;
        assert_eq!(mode, 0o600);
        assert_eq!(load_remote_routes(&dir), vec![entry]);
        remove_remote_route(&dir, &"aa".repeat(16)).unwrap();
        assert!(load_remote_routes(&dir).is_empty());
        let _ = std::fs::remove_dir_all(&dir);
    }

    fn tempfile_dir(label: &str) -> std::path::PathBuf {
        let dir = std::env::temp_dir().join(format!("engram-relay-{label}-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(&dir).unwrap();
        dir
    }
}
