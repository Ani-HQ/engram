//! Local authority for remote control. Provider transcripts are observations,
//! never grants. Only the host can enroll keys or issue an executable gate.

use crate::store::now_ms;
use edith_proto::{
    self as proto, AutonomyLevel, ControlCmd, ControlTier, DeviceCaps, DisplayProfile,
    GateDecision, GateKind, GateState, MessageBody, OperationClass, OperationSpec,
    SignatureAlgorithm, TaintFlags,
};
use edith_pty::{self as pty, PtyAttachClient, PtyConfig, PtySession};
use rand::{RngCore, rngs::OsRng};
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};
use sha2::{Digest, Sha256};
use std::collections::{HashMap, HashSet, VecDeque};
use std::fs::{self, File, OpenOptions};
use std::io::{self, IsTerminal, Read, Write};
use std::os::unix::fs::{DirBuilderExt, FileTypeExt, MetadataExt, OpenOptionsExt};
use std::os::unix::net::UnixStream;
use std::path::{Path, PathBuf};
use std::process::{Command, Stdio};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};

pub type LiveResult<T> = Result<T, Box<dyn std::error::Error + Send + Sync>>;
pub type DeviceId = [u8; 16];
const DEFAULT_AUTONOMY: AutonomyLevel = AutonomyLevel::Guarded;
const TRUST_FILE: &str = "remote-devices.json";
/// Reserved envelope session id for host-level records (catalog, spawn
/// results) and commands. Never a provider session and never given a Status.
pub const HOST_SESSION_ID: &str = "edith-host";

/// Everything a remote device may ever hold. ADMIN (32) is never grantable:
/// administration happens only through the local daemon and CLI.
pub const REMOTE_GRANTABLE: DeviceCaps = DeviceCaps::VIEW
    .union(DeviceCaps::DECIDE)
    .union(DeviceCaps::STEER)
    .union(DeviceCaps::PTY_WRITE)
    .union(DeviceCaps::SPAWN);
pub const DEFAULT_REMOTE_CAPS: DeviceCaps = DeviceCaps::VIEW
    .union(DeviceCaps::DECIDE)
    .union(DeviceCaps::STEER);
pub const EPAPER_MAX_CAPS: DeviceCaps = DEFAULT_REMOTE_CAPS;
/// Display order for `caps[]` in admin JSON.
pub const CAP_NAMES: [(DeviceCaps, &str); 5] = [
    (DeviceCaps::VIEW, "VIEW"),
    (DeviceCaps::DECIDE, "DECIDE"),
    (DeviceCaps::STEER, "STEER"),
    (DeviceCaps::PTY_WRITE, "PTY_WRITE"),
    (DeviceCaps::SPAWN, "SPAWN"),
];

/// Fixed admin error codes for a grant that may not be stored.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum GrantError {
    InvalidCapsMask,
    UnsupportedCaps,
    ViewRequired,
    ProfileDisallowsCaps,
}

impl GrantError {
    pub fn code(self) -> &'static str {
        match self {
            Self::InvalidCapsMask => "invalid_caps_mask",
            Self::UnsupportedCaps => "unsupported_caps",
            Self::ViewRequired => "view_required",
            Self::ProfileDisallowsCaps => "profile_disallows_caps",
        }
    }
}

impl std::fmt::Display for GrantError {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.write_str(self.code())
    }
}

impl std::error::Error for GrantError {}

/// Parse an untrusted JSON mask. Unknown bits are rejected, never truncated.
pub fn caps_from_mask(mask: &Value) -> Result<DeviceCaps, GrantError> {
    let n = mask
        .as_u64()
        .filter(|n| *n <= u64::from(u16::MAX))
        .ok_or(GrantError::InvalidCapsMask)?;
    DeviceCaps::from_bits(n as u16).ok_or(GrantError::UnsupportedCaps)
}

/// The single rule for every stored grant (enrollment and later changes).
pub fn validate_grant(caps: DeviceCaps, profile: DisplayProfile) -> Result<(), GrantError> {
    if caps.bits() & !REMOTE_GRANTABLE.bits() != 0 {
        return Err(GrantError::UnsupportedCaps);
    }
    if !caps.contains(DeviceCaps::VIEW) {
        return Err(GrantError::ViewRequired);
    }
    if profile == DisplayProfile::Epaper296x128 && !EPAPER_MAX_CAPS.contains(caps) {
        return Err(GrantError::ProfileDisallowsCaps);
    }
    Ok(())
}

pub fn cap_names(caps: DeviceCaps) -> Vec<&'static str> {
    CAP_NAMES
        .iter()
        .filter(|(cap, _)| caps.contains(*cap))
        .map(|(_, name)| *name)
        .collect()
}

fn random_id() -> String {
    let mut bytes = [0; 16];
    OsRng.fill_bytes(&mut bytes);
    hex::encode(bytes)
}

#[derive(Clone, Serialize, Deserialize)]
pub struct DeviceEnrollment {
    pub device_id: DeviceId,
    pub label: String,
    pub display_profile: DisplayProfile,
    pub sig_alg: SignatureAlgorithm,
    pub verify_key_bytes: Vec<u8>,
    pub x25519_pub: [u8; 32],
    pub caps: DeviceCaps,
}

enum VerifyKey {
    Ed(ed25519_dalek::VerifyingKey),
    P256(p256::ecdsa::VerifyingKey),
}

impl DeviceEnrollment {
    fn key(&self) -> LiveResult<VerifyKey> {
        Ok(match self.sig_alg {
            SignatureAlgorithm::Ed25519 => {
                let key = ed25519_dalek::VerifyingKey::from_bytes(
                    self.verify_key_bytes.as_slice().try_into()?,
                )
                .map_err(|_| "invalid Ed25519 key")?;
                if key.is_weak() {
                    return Err("weak signing key".into());
                }
                VerifyKey::Ed(key)
            }
            SignatureAlgorithm::EcdsaP256 => VerifyKey::P256(
                p256::ecdsa::VerifyingKey::from_sec1_bytes(&self.verify_key_bytes)
                    .map_err(|_| "invalid P-256 key")?,
            ),
        })
    }
}

#[derive(Serialize, Deserialize)]
pub struct PairedDevice {
    #[serde(flatten)]
    pub device: DeviceEnrollment,
    pub revoked: bool,
    pub paired_at_ms: i64,
    pub last_seen_ms: Option<i64>,
}

// The wire offer already contains the one-time code. These discovery hints
// are QR metadata and never participate in deciding who is trusted.
#[derive(Serialize)]
pub struct PairingInvitation {
    #[serde(flatten)]
    pub offer: proto::PairingOffer,
    pub host_label: String,
    pub relay_url: Option<String>,
    pub lan_url: Option<String>,
}

#[derive(Serialize, Deserialize)]
struct PendingPair {
    code_hash: [u8; 32],
    issued_at_ms: i64,
    expires_at_ms: i64,
}

#[derive(Serialize, Deserialize)]
struct TrustData {
    workspace_id: String,
    account_id: String,
    ed25519_seed: [u8; 32],
    x25519_secret: [u8; 32],
    devices: Vec<PairedDevice>,
    pending: Option<PendingPair>,
    // Durable idempotency receipts contain no prompts, commands, or terminal bytes.
    receipts: VecDeque<(DeviceId, [u8; 16])>,
}

impl TrustData {
    fn record_receipt(&mut self, key: (DeviceId, [u8; 16])) {
        if self.receipts.len() == 4096 {
            self.receipts.pop_front();
        }
        self.receipts.push_back(key);
    }

    fn public_keys(&self) -> ([u8; 32], [u8; 32]) {
        (
            ed25519_dalek::SigningKey::from_bytes(&self.ed25519_seed)
                .verifying_key()
                .to_bytes(),
            proto::PublicKey::from(&proto::StaticSecret::from(self.x25519_secret)).to_bytes(),
        )
    }

    fn active(&self, id: DeviceId) -> LiveResult<&DeviceEnrollment> {
        self.devices
            .iter()
            .find(|d| d.device.device_id == id && !d.revoked)
            .map(|d| &d.device)
            .ok_or_else(|| "unknown or revoked device".into())
    }

    fn read(path: &Path) -> LiveResult<Self> {
        let meta = path.symlink_metadata()?;
        if !meta.is_file() || meta.uid() != pty::current_euid() || meta.mode() & 0o777 != 0o600 {
            return Err("remote trust file must be a private, owner-only 0600 file".into());
        }
        serde_json::from_reader(io::BufReader::new(File::open(path)?))
            .map_err(|_| "invalid remote trust file".into())
    }

    fn save(&self, dir: &Path) -> LiveResult<()> {
        let tmp = dir.join(format!(".remote-{}.tmp", random_id()));
        let mut file = OpenOptions::new()
            .write(true)
            .create_new(true)
            .mode(0o600)
            .open(&tmp)?;
        let result = (|| -> LiveResult<()> {
            file.write_all(&serde_json::to_vec(self)?)?;
            file.sync_all()?;
            fs::rename(&tmp, dir.join(TRUST_FILE))?;
            File::open(dir)?.sync_all()?;
            Ok(())
        })();
        if result.is_err() {
            let _ = fs::remove_file(tmp);
        }
        result
    }
}

/// One per daemon. A directory lock also serializes short-lived CLI processes
/// across atomic replacements of the data file (its inode changes on rename).
pub struct DeviceTrustStore {
    dir: PathBuf,
    public_keys: ([u8; 32], [u8; 32]),
    data: TrustData,
    gates: GateRegistry,
}

impl DeviceTrustStore {
    pub fn open_readonly(dir: &Path) -> LiveResult<Option<Self>> {
        let workspace = std::env::var("ENGRAM_WORKSPACE_ID").unwrap_or_else(|_| "local".into());
        let account = std::env::var("ENGRAM_ACCOUNT_ID")
            .unwrap_or_else(|_| format!("uid-{}", pty::current_euid()));
        match dir.symlink_metadata() {
            Err(err) if err.kind() == io::ErrorKind::NotFound => return Ok(None),
            Err(err) => return Err(err.into()),
            Ok(meta) => {
                if !meta.is_dir() || meta.uid() != pty::current_euid() || meta.mode() & 0o022 != 0
                {
                    return Err("unsafe remote data directory".into());
                }
            }
        }
        let path = dir.join(TRUST_FILE);
        match path.symlink_metadata() {
            Err(err) if err.kind() == io::ErrorKind::NotFound => return Ok(None),
            Err(err) => return Err(err.into()),
            Ok(_) => {}
        }
        let data = TrustData::read(&path)?;
        if data.workspace_id != workspace || data.account_id != account {
            return Err("remote account or workspace mismatch".into());
        }
        Ok(Some(Self {
            dir: dir.into(),
            public_keys: data.public_keys(),
            data,
            gates: GateRegistry::new(),
        }))
    }

    pub fn open(dir: &Path) -> LiveResult<Self> {
        let workspace = std::env::var("ENGRAM_WORKSPACE_ID").unwrap_or_else(|_| "local".into());
        let account = std::env::var("ENGRAM_ACCOUNT_ID")
            .unwrap_or_else(|_| format!("uid-{}", pty::current_euid()));
        Self::open_scoped(dir, &workspace, &account)
    }

    pub fn open_scoped(dir: &Path, workspace: &str, account: &str) -> LiveResult<Self> {
        if workspace.trim().is_empty() || account.trim().is_empty() {
            return Err("missing pairing scope".into());
        }
        fs::DirBuilder::new()
            .recursive(true)
            .mode(0o700)
            .create(dir)?;
        let meta = dir.symlink_metadata()?;
        if !meta.is_dir() || meta.uid() != pty::current_euid() || meta.mode() & 0o022 != 0 {
            return Err("unsafe remote data directory".into());
        }
        let lock = File::open(dir)?;
        lock.lock()?;
        let path = dir.join(TRUST_FILE);
        let data = match path.symlink_metadata() {
            Err(err) if err.kind() == io::ErrorKind::NotFound => {
                let data = TrustData {
                    workspace_id: workspace.into(),
                    account_id: account.into(),
                    ed25519_seed: ed25519_dalek::SigningKey::generate(&mut OsRng).to_bytes(),
                    x25519_secret: proto::generate_static_secret(&mut OsRng)?.to_bytes(),
                    devices: Vec::new(),
                    pending: None,
                    receipts: VecDeque::new(),
                };
                data.save(dir)?;
                data
            }
            _ => TrustData::read(&path)?,
        };
        if data.workspace_id != workspace || data.account_id != account {
            return Err("remote account or workspace mismatch".into());
        }
        Ok(Self {
            dir: dir.into(),
            public_keys: data.public_keys(),
            data,
            gates: GateRegistry::new(),
        })
    }

    fn refresh_locked(&mut self) -> LiveResult<File> {
        let lock = File::open(&self.dir)?;
        lock.lock()?;
        let data = TrustData::read(&self.dir.join(TRUST_FILE))?;
        if data.workspace_id != self.data.workspace_id
            || data.account_id != self.data.account_id
            || data.ed25519_seed != self.data.ed25519_seed
            || data.x25519_secret != self.data.x25519_secret
        {
            return Err("remote trust root changed".into());
        }
        for device in &data.devices {
            if device.revoked {
                self.gates.revoke(device.device.device_id);
            } else if !device.device.caps.contains(DeviceCaps::DECIDE) {
                // A grant downgraded by another process expires this
                // process's pending gates for the device too.
                let id = device.device.device_id;
                self.gates
                    .invalidate(GateState::Expired, |g| g.device_id == id);
            }
        }
        self.data = data;
        Ok(lock)
    }

    pub fn host_public_keys(&self) -> ([u8; 32], [u8; 32]) {
        self.public_keys
    }

    pub fn devices(&self) -> &[PairedDevice] {
        &self.data.devices
    }

    pub(crate) fn refresh(&mut self) -> LiveResult<()> {
        drop(self.refresh_locked()?);
        Ok(())
    }

    pub fn create_pairing_offer(
        &mut self,
        host_label: &str,
        relay_url: Option<String>,
        lan_url: Option<String>,
        ttl_ms: i64,
    ) -> LiveResult<PairingInvitation> {
        if !(1..=proto::MAX_GATE_TTL_MS).contains(&ttl_ms) {
            return Err("invalid pairing lifetime".into());
        }
        let _lock = self.refresh_locked()?;
        let now = now_ms();
        let pairing_code = random_id();
        let expires_at_ms = now + ttl_ms;
        self.data.pending = Some(PendingPair {
            code_hash: Sha256::digest(pairing_code.as_bytes()).into(),
            issued_at_ms: now,
            expires_at_ms,
        });
        self.data.save(&self.dir)?;
        let (host_ed25519_pub, host_x25519_pub) = self.host_public_keys();
        Ok(PairingInvitation {
            offer: proto::PairingOffer {
                workspace_id: self.data.workspace_id.clone(),
                account_id: self.data.account_id.clone(),
                host_ed25519_pub,
                host_x25519_pub,
                pairing_code,
                expires_at_ms,
            },
            host_label: host_label.into(),
            relay_url,
            lan_url,
        })
    }

    pub fn has_live_pending_offer(&self, pairing_code: &str) -> bool {
        let now = now_ms();
        let hash: [u8; 32] = Sha256::digest(pairing_code.as_bytes()).into();
        self.data.pending.as_ref().is_some_and(|p| {
            (p.issued_at_ms..p.expires_at_ms).contains(&now) && hash == p.code_hash
        })
    }

    /// Only a local host confirmation of this exact key pair and grants may
    /// set confirm_pair. This API is deliberately absent from ControlCmd.
    pub fn enroll_device(
        &mut self,
        pairing_code: &str,
        device: DeviceEnrollment,
        confirm_pair: bool,
    ) -> LiveResult<()> {
        let _lock = self.refresh_locked()?;
        let now = now_ms();
        let hash: [u8; 32] = Sha256::digest(pairing_code.as_bytes()).into();
        if !confirm_pair
            || !self.data.pending.as_ref().is_some_and(|p| {
                (p.issued_at_ms..p.expires_at_ms).contains(&now) && hash == p.code_hash
            })
        {
            return Err("pairing requires a live invitation and host confirmation".into());
        }
        validate_grant(device.caps, device.display_profile)?;
        device.key()?;
        if !proto::StaticSecret::from(self.data.x25519_secret)
            .diffie_hellman(&proto::PublicKey::from(device.x25519_pub))
            .was_contributory()
            || self.data.devices.iter().any(|d| {
                d.device.device_id == device.device_id || d.device.x25519_pub == device.x25519_pub
            })
        {
            return Err("invalid or duplicate device identity".into());
        }
        self.data.pending = None;
        self.data.devices.push(PairedDevice {
            device,
            revoked: false,
            paired_at_ms: now,
            last_seen_ms: None,
        });
        self.data.save(&self.dir)
    }

    /// Returns true only for the process that newly revoked this device.
    pub fn revoke_device(&mut self, id: DeviceId) -> LiveResult<bool> {
        let _lock = self.refresh_locked()?;
        self.revoke_locked(id)
    }

    /// Local-only grant change (hub-token admin API). Returns the previous
    /// grant. Removing DECIDE expires that device's pending gates now.
    pub fn set_device_caps(&mut self, id: DeviceId, caps: DeviceCaps) -> LiveResult<DeviceCaps> {
        let _lock = self.refresh_locked()?;
        let device = self
            .data
            .devices
            .iter_mut()
            .find(|d| d.device.device_id == id && !d.revoked)
            .ok_or("unknown device")?;
        validate_grant(caps, device.device.display_profile)?;
        let previous = device.device.caps;
        device.device.caps = caps;
        if previous.contains(DeviceCaps::DECIDE) && !caps.contains(DeviceCaps::DECIDE) {
            self.gates
                .invalidate(GateState::Expired, |g| g.device_id == id);
        }
        self.data.save(&self.dir)?;
        Ok(previous)
    }

    fn revoke_locked(&mut self, id: DeviceId) -> LiveResult<bool> {
        let device = self
            .data
            .devices
            .iter_mut()
            .find(|d| d.device.device_id == id)
            .ok_or("unknown device")?;
        if device.revoked {
            return Ok(false);
        }
        device.revoked = true;
        self.gates.revoke(id);
        self.data.save(&self.dir)?;
        Ok(true)
    }

    pub fn respond(&mut self, msg1: &[u8]) -> LiveResult<(RemotePeer, Vec<u8>)> {
        let _lock = self.refresh_locked()?;
        let (pending, msg2) = proto::NoiseResponder::respond(
            &proto::StaticSecret::from(self.data.x25519_secret),
            msg1,
            |key| {
                self.data
                    .devices
                    .iter()
                    .any(|d| !d.revoked && &d.device.x25519_pub == key)
            },
            &mut OsRng,
        )?;
        Ok((
            RemotePeer {
                host: self.host_public_keys().1,
                connection: Connection::Pending(Some(pending)),
                last_received_seq: 0,
                last_patch_rev: None,
                can_view: false,
            },
            msg2,
        ))
    }
}

enum Connection {
    Pending(Option<proto::NoiseResponder>),
    Active(proto::Transport),
    Closed,
}

/// Only a successful IK confirmation can produce the authenticated transport.
pub struct RemotePeer {
    host: [u8; 32],
    connection: Connection,
    last_received_seq: u64,
    last_patch_rev: Option<u64>,
    can_view: bool,
}

impl RemotePeer {
    pub(crate) fn is_closed(&self) -> bool {
        matches!(self.connection, Connection::Closed)
    }

    fn receive(&mut self, frame: &[u8]) -> LiveResult<Vec<u8>> {
        let body = match &mut self.connection {
            Connection::Pending(pending) => {
                let (transport, body) =
                    pending.take().ok_or("connection closed")?.confirm(frame)?;
                self.connection = Connection::Active(transport);
                body
            }
            Connection::Active(transport) => transport.decrypt(frame)?,
            Connection::Closed => return Err("connection closed".into()),
        };
        Ok(body)
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Harness {
    ClaudeCode,
    Codex,
    Antigravity,
    GrokBot,
}

impl Harness {
    pub fn native_args(self) -> LiveResult<&'static [&'static str]> {
        match self {
            Self::ClaudeCode => Ok(&[
                "--verbose",
                "--input-format",
                "stream-json",
                "--output-format",
                "stream-json",
                "--permission-prompt-tool",
                "stdio",
            ]),
            Self::Codex => Ok(&["app-server", "--stdio"]),
            _ => Err("observed harness has no native transport".into()),
        }
    }
}

/// Untrusted provider events. A request ID here is for the provider's RPC
/// response only. The daemon issues its own gate and verifies its decision.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum AgentEvent {
    AssistantText(String),
    Thinking(String),
    ToolStart {
        id: String,
        name: String,
        input: Value,
    },
    ToolEnd {
        id: String,
        output: Value,
    },
    DecisionGate {
        request_id: Value,
        request: Value,
    },
}

fn content_block(block: &Value) -> Option<AgentEvent> {
    use AgentEvent::*;
    Some(match block["type"].as_str()? {
        "text" | "output_text" | "text_delta" => AssistantText(block["text"].as_str()?.into()),
        "thinking" | "thinking_delta" => Thinking(block["thinking"].as_str()?.into()),
        "tool_use" => ToolStart {
            id: block["id"].as_str()?.into(),
            name: block["name"].as_str()?.into(),
            input: block["input"].clone(),
        },
        "tool_result" => ToolEnd {
            id: block["tool_use_id"].as_str()?.into(),
            output: block["content"].clone(),
        },
        _ => return None,
    })
}

fn assistant_content(value: &Value) -> Vec<AgentEvent> {
    match value {
        Value::String(text) => vec![AgentEvent::AssistantText(text.clone())],
        Value::Array(blocks) => blocks.iter().filter_map(content_block).collect(),
        _ => Vec::new(),
    }
}

fn provider_events(harness: Harness, record: &Value) -> Vec<AgentEvent> {
    use AgentEvent::*;
    let kind = record["type"].as_str().unwrap_or_default();
    let payload = &record["payload"];
    let params = &record["params"];
    let method = record["method"].as_str().unwrap_or_default();
    let mut events = Vec::new();
    match harness {
        Harness::ClaudeCode => match kind {
            "assistant" => return assistant_content(&record["message"]["content"]),
            "user" => {
                if let Some(blocks) = record["message"]["content"].as_array() {
                    events.extend(
                        blocks
                            .iter()
                            .filter(|b| b["type"] == "tool_result")
                            .filter_map(content_block),
                    );
                }
            }
            "stream_event" => events.extend(content_block(&record["event"]["delta"])),
            "control_request"
                if record["request"]["subtype"] == "can_use_tool"
                    && record["request_id"].is_string() =>
            {
                events.push(DecisionGate {
                    request_id: record["request_id"].clone(),
                    request: record["request"].clone(),
                });
            }
            _ => {}
        },
        Harness::Codex => match method {
            "item/agentMessage/delta" => return assistant_content(&params["delta"]),
            "item/reasoning/summaryTextDelta" | "item/reasoning/textDelta" => {
                if let Some(delta) = params["delta"].as_str() {
                    events.push(Thinking(delta.into()));
                }
            }
            "item/started" | "item/completed" => {
                let item = &params["item"];
                let name = item["type"].as_str().unwrap_or_default();
                if matches!(
                    name,
                    "commandExecution"
                        | "fileChange"
                        | "mcpToolCall"
                        | "dynamicToolCall"
                        | "webSearch"
                ) {
                    let id = item["id"].as_str().unwrap_or_default().into();
                    events.push(if method == "item/started" {
                        ToolStart {
                            id,
                            name: name.into(),
                            input: item.clone(),
                        }
                    } else {
                        ToolEnd {
                            id,
                            output: item.clone(),
                        }
                    });
                }
            }
            "item/commandExecution/requestApproval"
            | "item/fileChange/requestApproval"
            | "item/permissions/requestApproval"
            | "item/tool/requestUserInput"
                if record["id"].is_number() || record["id"].is_string() =>
            {
                events.push(DecisionGate {
                    request_id: record["id"].clone(),
                    request: record.clone(),
                });
            }
            "" if kind == "response_item" && payload["role"] == "assistant" => {
                return assistant_content(&payload["content"]);
            }
            "" if kind == "event_msg" && payload["type"] == "agent_message" => {
                return assistant_content(&payload["message"]);
            }
            "" if kind == "event_msg" && payload["type"] == "task_complete" => {
                return assistant_content(&payload["last_agent_message"]);
            }
            _ => {}
        },
        Harness::Antigravity if kind == "PLANNER_RESPONSE" => {
            events = assistant_content(&record["content"]);
            if let Some(tools) = record["tool_calls"].as_array() {
                for tool in tools {
                    if let Some(name) = tool["name"].as_str() {
                        events.push(ToolStart {
                            id: tool["id"].as_str().unwrap_or_default().into(),
                            name: name.into(),
                            input: tool["arguments"].clone(),
                        });
                    }
                }
            }
        }
        Harness::GrokBot => {
            let msg = record.get("message").unwrap_or(record);
            if msg["role"] == "assistant" || record["role"] == "assistant" || kind == "assistant" {
                return assistant_content(
                    msg.get("content")
                        .or_else(|| msg.get("text"))
                        .unwrap_or(msg),
                );
            }
        }
        _ => {}
    }
    events
}

const TRANSCRIPT_CHUNK: u64 = 64 * 1024;

fn native_record(line: &str) -> LiveResult<Value> {
    if line.len() > TRANSCRIPT_CHUNK as usize {
        return Err("native record too large".into());
    }
    Ok(serde_json::from_str(line)?)
}

pub fn parse_native_event(harness: Harness, line: &str) -> LiveResult<Vec<AgentEvent>> {
    harness.native_args()?;
    Ok(provider_events(harness, &native_record(line)?))
}

/// Format steering only. Approval replies belong to the verified gate path.
pub fn format_native_command(
    harness: Harness,
    thread_id: &str,
    turn_id: Option<&str>,
    cmd: &proto::ControlCmd,
) -> LiveResult<String> {
    use proto::ControlCmd::{Interrupt, Steer};
    let id = hex::encode(cmd.command_id());
    let msg = match (harness, cmd) {
        (Harness::ClaudeCode, Steer { text, .. }) => json!({
            "type": "user", "session_id": thread_id, "parent_tool_use_id": null,
            "message": { "role": "user", "content": text }
        }),
        (Harness::ClaudeCode, Interrupt { .. }) => json!({
            "type": "control_request", "request_id": id, "request": {"subtype":"interrupt"}
        }),
        (Harness::Codex, Steer { text, .. }) => {
            let mut params = json!({"threadId":thread_id, "input":[{"type":"text","text":text}]});
            let method = if let Some(turn) = turn_id {
                params["expectedTurnId"] = json!(turn);
                "turn/steer"
            } else {
                "turn/start"
            };
            json!({"jsonrpc":"2.0","id":id,"method":method,"params":params})
        }
        (Harness::Codex, Interrupt { .. }) => {
            let turn = turn_id.ok_or("interrupt requires an active turn")?;
            json!({"jsonrpc":"2.0","id":id,"method":"turn/interrupt",
                   "params":{"threadId":thread_id,"turnId":turn}})
        }
        _ => return Err("unsupported native command".into()),
    };
    Ok(format!("{msg}\n"))
}

pub struct TranscriptTail {
    path: PathBuf,
    harness: Harness,
    file_id: Option<(u64, u64)>,
    offset: u64,
    skipping: bool,
}

impl TranscriptTail {
    pub fn new(path: impl Into<PathBuf>, harness: Harness) -> Self {
        Self {
            path: path.into(),
            harness,
            file_id: None,
            offset: 0,
            skipping: false,
        }
    }

    /// Start near EOF. Reopen each poll to detect rotation, reading at most
    /// one chunk even if an untrusted transcript contains no line breaks.
    pub fn poll(&mut self) -> LiveResult<(proto::ControlTier, Vec<AgentEvent>)> {
        use std::io::{Read, Seek, SeekFrom};
        use std::os::unix::fs::MetadataExt;
        let mut file = OpenOptions::new()
            .read(true)
            .custom_flags(libc::O_NOFOLLOW | libc::O_NONBLOCK)
            .open(&self.path)?;
        let meta = file.metadata()?;
        if !meta.is_file() {
            return Err("expected a regular transcript file".into());
        }
        let id = Some((meta.dev(), meta.ino()));
        if id != self.file_id || meta.len() < self.offset {
            self.file_id = id;
            self.offset = meta.len().saturating_sub(TRANSCRIPT_CHUNK);
            self.skipping = self.offset != 0;
        }
        file.seek(SeekFrom::Start(self.offset))?;
        let mut data = Vec::new();
        file.take(TRANSCRIPT_CHUNK).read_to_end(&mut data)?;
        let mut events = Vec::new();
        for line in data.split_inclusive(|b| *b == b'\n') {
            let complete = line.ends_with(b"\n");
            if !complete && !self.skipping && line.len() < TRANSCRIPT_CHUNK as usize {
                break; // Read an incomplete line again after the next append.
            }
            self.offset += line.len() as u64;
            if self.skipping || !complete {
                self.skipping = !complete;
                continue;
            }
            if let Ok(record) = serde_json::from_slice(line) {
                events.extend(
                    provider_events(self.harness, &record)
                        .into_iter()
                        .filter(|e| !matches!(e, AgentEvent::DecisionGate { .. })),
                );
            }
        }
        Ok((proto::ControlTier::ObservedHook, events))
    }
}

/// The exact operation the host will dispatch. A network-supplied Spawn
/// never selects the native permission path, even if its tool name matches.
#[derive(Debug, PartialEq, Eq)]
pub enum Operation {
    Native(OperationSpec),
    Spawn(OperationSpec),
    Handoff(OperationSpec),
    ClearTaint,
}

impl Operation {
    fn spec(&self) -> std::borrow::Cow<'_, OperationSpec> {
        use std::borrow::Cow;
        match self {
            Self::Native(op) | Self::Spawn(op) | Self::Handoff(op) => Cow::Borrowed(op),
            Self::ClearTaint => Cow::Owned(proto::clear_taint_operation()),
        }
    }
}

pub enum OperationRoute {
    Allowed(Operation),
    Pending(proto::DecisionGate),
}

enum GateSource {
    Operation(Option<i64>),
    LocalTicket(i64),
}

struct PendingGate {
    gate: proto::IssuedGate,
    opened: Instant,
    device_id: DeviceId,
    kind: GateKind,
    action: Operation,
    taint_revision: u64,
    epaper_approve: bool,
}

const MAX_GATES: usize = 1024;
const MAX_COMMANDS_PER_DEVICE: usize = 4096;

fn is_dangerous_env_key(key: &str) -> bool {
    let upper = key.to_ascii_uppercase();
    upper.starts_with("LD_")
        || upper.starts_with("DYLD_")
        || upper.starts_with("PYTHON")
        || matches!(
            upper.as_str(),
            "BASH_ENV"
                | "ENV"
                | "NODE_OPTIONS"
                | "GIT_SSH_COMMAND"
                | "GIT_EXEC_PATH"
                | "GIT_CONFIG_PARAMETERS"
                | "PATH"
                | "IFS"
                | "SHELLOPTS"
                | "PS4"
        )
}

/// Session-tier Spawn uses the same fixed agent table and exact shape as the
/// host channel: argv is exactly `[agent id]`, no environment, no paths in
/// argv. The id is matched exactly, never by `file_name`.
fn validate_spawn_operation(op: &OperationSpec) -> LiveResult<()> {
    crate::host_catalog::validate_spawn_shape(op)?;
    Ok(())
}

fn is_spoofing_char(c: char) -> bool {
    (c.is_control() && !matches!(c, '\n' | '\r' | '\t'))
        || matches!(
            c,
            '\u{00AD}'
                | '\u{034F}'
                | '\u{061C}'
                | '\u{200B}'..='\u{200F}'
                | '\u{2028}'..='\u{202E}'
                | '\u{2060}'..='\u{206F}'
                | '\u{FEFF}'
                | '\u{FFF9}'..='\u{FFFB}'
                | '\u{E0000}'..='\u{E007F}'
        )
}

pub(crate) fn sanitize_summary(text: &str) -> String {
    let mut out = String::with_capacity(text.len());
    let mut prev_space = false;
    for c in text.chars() {
        if matches!(c, '\n' | '\r' | '\t') {
            if !out.is_empty() && !prev_space {
                out.push(' ');
                prev_space = true;
            }
        } else if is_spoofing_char(c) {
            out.push('\u{FFFD}');
            prev_space = false;
        } else if c == ' ' {
            if !prev_space {
                out.push(' ');
                prev_space = true;
            }
        } else {
            out.push(c);
            prev_space = false;
        }
    }
    out.trim().to_string()
}

fn resolve_trusted_binary(candidates: &[&'static str], fallback_name: &str) -> LiveResult<&'static str> {
    for &path in candidates {
        if Path::new(path).is_file() {
            return Ok(path);
        }
    }
    Err(format!("trusted binary for '{fallback_name}' not found").into())
}

/// Retain only small status receipts once an operation leaves Pending.
pub struct GateRegistry {
    boot_epoch: u64,
    replay: proto::ReplayCache,
    pending: HashMap<String, PendingGate>,
    finished: VecDeque<(String, GateState)>,
}

impl GateRegistry {
    fn new() -> Self {
        Self {
            boot_epoch: OsRng.next_u64(),
            replay: proto::ReplayCache::new(4096),
            pending: HashMap::new(),
            finished: VecDeque::new(),
        }
    }

    fn finish(&mut self, id: &str, state: GateState) -> PendingGate {
        let resolved = self
            .pending
            .remove(id)
            .expect("gate under exclusive dispatch");
        if self.finished.len() == MAX_GATES {
            self.finished.pop_front();
        }
        self.finished.push_back((id.into(), state));
        resolved
    }

    fn invalidate(&mut self, state: GateState, matches: impl Fn(&PendingGate) -> bool) {
        let ids: Vec<_> = self
            .pending
            .iter()
            .filter(|(_, g)| matches(g))
            .map(|(id, _)| id.clone())
            .collect();
        for id in ids {
            self.finish(&id, state);
        }
    }

    fn revoke(&mut self, device_id: DeviceId) {
        self.invalidate(GateState::Denied, |g| g.device_id == device_id);
    }

    fn observe_clock(&mut self, now: i64) -> LiveResult<()> {
        let rollback = self.replay.observe_clock(now).is_err();
        self.invalidate(GateState::Expired, |g| {
            rollback || now > g.gate.expires_at_ms()
        });
        if rollback {
            self.boot_epoch = OsRng.next_u64();
            self.replay = proto::ReplayCache::new(4096);
            return Err(proto::GateError::ClockRollback.into());
        }
        Ok(())
    }

    pub fn state(&mut self, id: &str) -> Option<GateState> {
        let _ = self.observe_clock(now_ms());
        if self.pending.contains_key(id) {
            return Some(GateState::Pending);
        }
        self.finished
            .iter()
            .rev()
            .find(|(key, _)| key == id)
            .map(|(_, state)| *state)
    }

    fn issue(
        &mut self,
        session: &LiveSessionEngine,
        host: &[u8; 32],
        device: &DeviceEnrollment,
        action: Operation,
        kind: GateKind,
        source: GateSource,
    ) -> LiveResult<proto::DecisionGate> {
        let now = now_ms();
        self.observe_clock(now)?;
        if !device.caps.contains(DeviceCaps::DECIDE) || self.pending.len() >= MAX_GATES {
            return Err("cannot issue gate to this device".into());
        }
        let default_ttl = match device.display_profile {
            DisplayProfile::Epaper296x128 => proto::EPAPER_GATE_TTL_MS,
            DisplayProfile::RichMobile => proto::MAX_GATE_TTL_MS,
        };
        let op = action.spec();
        let gate = proto::IssuedGate::issue(
            &session.context(host, self.boot_epoch),
            &op,
            now,
            match source {
                GateSource::Operation(ttl) => ttl.unwrap_or(default_ttl),
                GateSource::LocalTicket(deadline) => deadline.saturating_sub(now).min(default_ttl),
            },
            &mut OsRng,
        )?;
        let summary = if matches!(source, GateSource::LocalTicket(_)) {
            // The signed content hash binds the local hook's private payload.
            // Present its actual command or question, never the raw hook input.
            sanitize_summary(&format!("{} · {}", op.tool_name, op.argv.join(" ")))
        } else if kind == GateKind::ClearTaint {
            "Clear session taint".into()
        } else {
            let mut fields = serde_json::to_value(op.as_ref())?;
            if let Some(obj) = fields.as_object_mut() {
                if let Some(Value::Array(env_items)) = obj.get_mut("env_delta") {
                    for entry in env_items.iter_mut() {
                        if let Some(pair) = entry.as_array_mut()
                            && pair.len() == 2
                        {
                            pair[1] = Value::String("<redacted>".into());
                        }
                    }
                }
                obj.retain(|_, v| !v.is_null() && !v.as_array().is_some_and(Vec::is_empty));
            }
            sanitize_summary(&fields.to_string())
        };
        let view = gate.to_decision_gate(kind, summary, session.taint);
        // A large Spawn can fit on the wire while its escaped description
        // cannot. Do not leave a gate pending if it cannot be presented.
        proto::encode_envelope(
            &proto::Envelope {
                session_id: session.id.clone(),
                session_epoch: session.epoch,
                seq: u64::MAX,
                timestamp_ms: now,
                body: MessageBody::Event(proto::AgentEvent::DecisionGate(view.clone())),
            },
            device.display_profile,
        )?;
        let epaper_approve = proto::project_gate_for_epaper(&view).allow_device_approve;
        self.pending.insert(
            view.gate_id.clone(),
            PendingGate {
                gate,
                opened: Instant::now(),
                device_id: device.device_id,
                kind,
                action,
                taint_revision: session.taint_revision,
                epaper_approve,
            },
        );
        Ok(view)
    }

    fn resolve(
        &mut self,
        session: &mut LiveSessionEngine,
        host: &[u8; 32],
        device: &DeviceEnrollment,
        decision: &proto::SignedGateDecision,
        clearing: bool,
    ) -> LiveResult<Option<Operation>> {
        let now = now_ms();
        self.observe_clock(now)?;
        let id = &decision.gate_id;
        let pending = self
            .pending
            .get_mut(id)
            .ok_or(proto::GateError::NotPending)?;
        let is_reply = matches!(decision.decision, GateDecision::Reply(_));
        if clearing != (pending.action == Operation::ClearTaint)
            || (decision.decision == GateDecision::Approve
                && device.display_profile == DisplayProfile::Epaper296x128
                && !pending.epaper_approve)
            || (is_reply && pending.kind != GateKind::Question)
            || (!device.caps.contains(DeviceCaps::DECIDE))
        {
            return Err(proto::GateError::Unauthorized.into());
        }
        if pending.taint_revision != session.taint_revision
            && decision.decision == GateDecision::Approve
        {
            self.finish(id, GateState::Denied);
            return Err("session taint changed, request a new gate".into());
        }
        let key = device.key()?;
        let authority = proto::GateAuthority {
            context: session.context(host, self.boot_epoch),
            device_id: device.device_id,
            caps: device.caps,
            revoked: false, // Only an active record from the locked store reaches here.
            key: match &key {
                VerifyKey::Ed(k) => proto::DeviceVerifyingKey::Ed25519(k),
                VerifyKey::P256(k) => proto::DeviceVerifyingKey::EcdsaP256(k),
            },
        };
        // verify_and_resolve recomputes the digest from the retained operation,
        // checks the peer, context, expiry and signature, then consumes the nonce.
        let state = pending.gate.verify_and_resolve(
            &authority,
            &pending.action.spec(),
            decision,
            now,
            &mut self.replay,
        )?;
        let mut resolved = self.finish(id, state);
        if clearing && state == GateState::Approved {
            let mut taint = proto::SessionTaint::new(authority.context);
            taint.observe(session.taint);
            if !taint.clear(&mut resolved.gate) {
                return Err("invalid taint approval".into());
            }
            session.taint = taint.flags();
            session.taint_revision += 1;
        }
        session.attention.gate_resolved(resolved.opened);
        Ok((state == GateState::Approved && !clearing).then_some(resolved.action))
    }
}

impl DeviceTrustStore {
    /// Keep the directory lock until the caller finishes authorization and
    /// records any durable receipt. Only the Noise identity selects a grant.
    fn receive_request(
        &mut self,
        peer: &mut RemotePeer,
        frame: &[u8],
    ) -> LiveResult<Option<(File, DeviceEnrollment, proto::Envelope)>> {
        if peer.host != self.host_public_keys().1 {
            return Err("wrong Noise host".into());
        }
        let plaintext = peer.receive(frame)?;
        let lock = self.refresh_locked()?;
        let device = self.peer_device(peer)?;
        Ok(proto::decode_envelope(&plaintext, device.display_profile)?
            .map(|request| (lock, device, request)))
    }

    fn peer_device(&self, peer: &mut RemotePeer) -> LiveResult<DeviceEnrollment> {
        let Connection::Active(transport) = &peer.connection else {
            return Err("unconfirmed peer".into());
        };
        let Some(paired) = self
            .data
            .devices
            .iter()
            .find(|d| !d.revoked && &d.device.x25519_pub == transport.peer_static())
        else {
            peer.connection = Connection::Closed;
            return Err("unknown or revoked peer".into());
        };
        Ok(paired.device.clone())
    }

    fn mark_seen(&mut self, id: DeviceId) -> LiveResult<bool> {
        let now = now_ms();
        self.gates.observe_clock(now)?;
        let paired = self
            .data
            .devices
            .iter_mut()
            .find(|d| d.device.device_id == id)
            .ok_or("unknown device")?;
        let update = paired
            .last_seen_ms
            .is_none_or(|last| now.saturating_sub(last) >= 30_000);
        if update {
            paired.last_seen_ms = Some(now);
        }
        Ok(update)
    }

    pub fn gate_state(&mut self, id: &str) -> LiveResult<Option<GateState>> {
        let _lock = self.refresh_locked()?;
        Ok(self.gates.state(id))
    }

    /// Class and containment come from the local harness/worktree resolver.
    /// A controller cannot supply either of them on the wire.
    pub fn route_operation(
        &mut self,
        session: &LiveSessionEngine,
        device_id: DeviceId,
        op: OperationSpec,
        class: OperationClass,
        in_worktree: bool,
        ttl_ms: Option<i64>,
    ) -> LiveResult<OperationRoute> {
        if session.tier() != ControlTier::NativeRpc || op == proto::clear_taint_operation() {
            return Err("expected a native operation".into());
        }
        let _lock = self.refresh_locked()?;
        let device = self.data.active(device_id)?;
        let action = Operation::Native(op);
        if session.evaluate(class, in_worktree) == proto::GateEvaluation::Allow {
            return Ok(OperationRoute::Allowed(action));
        }
        let kind = match class {
            OperationClass::Exec => GateKind::Exec,
            OperationClass::NetworkCall | OperationClass::WriteOutsideWorktree => {
                GateKind::External
            }
            OperationClass::ReadOnly | OperationClass::WriteInWorktree => GateKind::Permission,
            _ => GateKind::Destructive,
        };
        Ok(OperationRoute::Pending(self.gates.issue(
            session,
            &self.public_keys.0,
            device,
            action,
            kind,
            GateSource::Operation(ttl_ms),
        )?))
    }

    pub fn request_clear_taint(
        &mut self,
        session: &LiveSessionEngine,
        device_id: DeviceId,
    ) -> LiveResult<proto::DecisionGate> {
        let _lock = self.refresh_locked()?;
        let device = self.data.active(device_id)?;
        if session.tier() != ControlTier::NativeRpc {
            return Err("not a semantic session".into());
        }
        self.gates.issue(
            session,
            &self.public_keys.0,
            device,
            Operation::ClearTaint,
            GateKind::ClearTaint,
            GateSource::Operation(None),
        )
    }
}

/// Combine the protocol's minimum grants with the actual adapter. In
/// particular STEER alone cannot inject VINTR or raw PTY input into a terminal.
pub fn authorize_command(caps: DeviceCaps, tier: ControlTier, cmd: &ControlCmd) -> LiveResult<()> {
    use ControlCmd::*;
    use ControlTier::*;
    let supported = match cmd {
        PtyInput { .. } | Resize { .. } | RequestSnapshot { .. } => tier == LivePty,
        Interrupt { .. } | Steer { .. } => {
            tier == NativeRpc || (tier == LivePty && caps.contains(DeviceCaps::PTY_WRITE))
        }
        Handoff { .. } => tier == NativeRpc || tier == LivePty,
        Decide { .. } | ClearTaint { .. } | SetAutonomy { .. } | Spawn { .. } => tier == NativeRpc,
        RevokeDevice { .. } => true,
    };
    if !supported || !caps.contains(cmd.required_caps()) {
        return Err("command not permitted for this device and session tier".into());
    }
    Ok(())
}

/// Sanitize a steering prompt before writing it to a live PTY holder's stdin.
/// Strips control/escape bytes, collapses newlines/tabs to spaces, caps length,
/// and appends a single `\r` to submit the prompt.
pub(crate) fn sanitize_pty_steer_input(text: &str) -> LiveResult<Vec<u8>> {
    const MAX_PTY_STEER_BYTES: usize = 4096;
    let mut cleaned = String::with_capacity(text.len().min(MAX_PTY_STEER_BYTES));
    let mut prev_space = true;
    for ch in text.chars() {
        if ch == '\r' || ch == '\n' || ch == '\t' {
            if !prev_space {
                cleaned.push(' ');
                prev_space = true;
            }
            continue;
        }
        if ch.is_control() {
            continue;
        }
        if ch == ' ' && prev_space {
            continue;
        }
        if cleaned.len() + ch.len_utf8() > MAX_PTY_STEER_BYTES {
            break;
        }
        prev_space = ch == ' ';
        cleaned.push(ch);
    }
    let trimmed = cleaned.trim();
    if trimmed.is_empty() {
        return Err("empty steering text".into());
    }
    let mut bytes = trimmed.as_bytes().to_vec();
    bytes.push(b'\r');
    Ok(bytes)
}

/// Deliver a sanitized resume prompt directly to a live PTY holder socket.
/// Waits briefly for the detached holder to bind its socket, verifies peer UID,
/// and writes a single `ControlMessage::Input` frame ending in `\r`.
pub(crate) fn send_pty_prompt(data_dir: &Path, session_id: &str, text: &str) -> LiveResult<()> {
    validate_pty_session_id(session_id)?;
    let bytes = sanitize_pty_steer_input(text)?;
    pty::ensure_secure_dir(&pty::pty_socket_dir(data_dir))?;
    let sock_path = pty::socket_path(data_dir, session_id)?;
    let deadline = Instant::now() + Duration::from_secs(5);
    let mut socket = loop {
        match UnixStream::connect(&sock_path) {
            Ok(s) => break s,
            Err(e) if Instant::now() < deadline => {
                if !matches!(
                    e.kind(),
                    io::ErrorKind::NotFound | io::ErrorKind::ConnectionRefused
                ) {
                    return Err(e.into());
                }
                std::thread::sleep(Duration::from_millis(100));
            }
            Err(e) => return Err(e.into()),
        }
    };
    pty::verify_peer_uid(&socket, pty::current_euid())?;
    socket.set_write_timeout(Some(Duration::from_secs(2)))?;
    socket.set_read_timeout(Some(Duration::from_secs(2)))?;
    pty::write_frame(&mut socket, &pty::ControlMessage::Attach)?;
    // Give the interactive agent a short moment to initialize stdin before injecting.
    std::thread::sleep(Duration::from_millis(250));
    pty::write_frame(&mut socket, &pty::ControlMessage::Input { bytes })?;
    let _ = socket.shutdown(std::net::Shutdown::Both);
    Ok(())
}

/// Deliver raw confirmation keystrokes (e.g. `\r` to accept option 1 or `\x1b` to cancel)
/// directly to a live `edith-pty` holder socket without subscribing or disturbing screen diffs.
/// Waits briefly for an immediate `Exited` or `Error` frame so callers never falsely report success.
pub(crate) fn send_pty_raw_bytes(
    data_dir: &Path,
    session_id: &str,
    bytes: Vec<u8>,
) -> Result<(), String> {
    if bytes.is_empty() || bytes.len() > 64 {
        return Err("invalid terminal keystroke payload".into());
    }
    validate_pty_session_id(session_id).map_err(|e| e.to_string())?;
    pty::ensure_secure_dir(&pty::pty_socket_dir(data_dir)).map_err(|e| e.to_string())?;
    let sock_path = pty::socket_path(data_dir, session_id).map_err(|e| e.to_string())?;
    let mut socket = UnixStream::connect(&sock_path)
        .map_err(|e| format!("terminal session is no longer reachable ({e})"))?;
    pty::verify_peer_uid(&socket, pty::current_euid()).map_err(|e| e.to_string())?;
    socket
        .set_write_timeout(Some(Duration::from_secs(2)))
        .map_err(|e| e.to_string())?;
    socket
        .set_read_timeout(Some(Duration::from_millis(120)))
        .map_err(|e| e.to_string())?;
    pty::write_frame(&mut socket, &pty::ControlMessage::Input { bytes })
        .map_err(|e| format!("failed to write keystroke to terminal ({e})"))?;
    match pty::read_frame(&mut socket) {
        Ok(Some(pty::ControlMessage::Exited { .. })) => {
            let _ = socket.shutdown(std::net::Shutdown::Both);
            return Err("terminal session has already exited".into());
        }
        Ok(Some(pty::ControlMessage::Error { message })) => {
            let _ = socket.shutdown(std::net::Shutdown::Both);
            return Err(message);
        }
        Ok(_) => {}
        Err(pty::PtyError::Io(ref io_err))
            if matches!(
                io_err.kind(),
                io::ErrorKind::WouldBlock | io::ErrorKind::TimedOut
            ) => {}
        Err(e) => {
            let _ = socket.shutdown(std::net::Shutdown::Both);
            return Err(e.to_string());
        }
    }
    let _ = socket.shutdown(std::net::Shutdown::Both);
    Ok(())
}

/// Style overlay for one `TerminalPatch`. Sent only to RichMobile devices as
/// `MessageBody::Terminal(TerminalExt::Style)`; e-paper never receives it.
#[derive(Clone, Debug, Default, PartialEq, Eq)]
pub struct StyleData {
    pub rows: Vec<proto::RowStyle>,
    pub scrolled: Vec<proto::ScrollLine>,
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub struct TerminalFrame {
    pub patch: proto::TerminalPatch,
    pub style: StyleData,
}

/// Drop (rather than forward) any run a holder should never have produced.
fn proto_runs(runs: &[pty::StyleRun]) -> Vec<proto::StyleRun> {
    let mut out = Vec::with_capacity(runs.len().min(proto::MAX_STYLE_RUNS));
    let mut next_free = 0u32;
    for r in runs {
        let start = u32::from(r.start);
        let end = start + u32::from(r.len);
        if out.len() == proto::MAX_STYLE_RUNS {
            break;
        }
        if r.len == 0
            || start < next_free
            || end > 400
            || r.attrs & !proto::STYLE_ATTR_MASK != 0
            || !proto::valid_style_color(r.fg)
            || !proto::valid_style_color(r.bg)
        {
            continue;
        }
        next_free = end;
        out.push(proto::StyleRun {
            start: r.start,
            len: r.len,
            fg: r.fg,
            bg: r.bg,
            attrs: r.attrs,
        });
    }
    out
}

/// Scrollback text must be plain: replace any control character and bound it.
fn scroll_text(text: &str) -> String {
    let mut out: String = text
        .chars()
        .map(|c| {
            if (c as u32) < 0x20 || (0x7f..=0x9f).contains(&(c as u32)) {
                '\u{FFFD}'
            } else {
                c
            }
        })
        .collect();
    out.truncate(out.floor_char_boundary(proto::MAX_SCROLL_LINE_BYTES));
    out
}

fn proto_scroll_lines(lines: &[pty::ScrollLine]) -> Vec<proto::ScrollLine> {
    let mut out: Vec<proto::ScrollLine> = Vec::with_capacity(lines.len());
    for line in lines {
        if out.last().is_some_and(|l| l.seq >= line.seq) {
            continue;
        }
        out.push(proto::ScrollLine {
            seq: line.seq,
            text: scroll_text(&line.text),
            runs: proto_runs(&line.runs),
        });
    }
    out
}

pub fn terminal_frame(diff: pty::TerminalDiff) -> TerminalFrame {
    let rows = diff.rows;
    let style = StyleData {
        rows: diff
            .styles
            .iter()
            .filter(|s| s.row < rows && usize::from(s.row) < proto::MAX_STYLE_ROWS)
            .map(|s| proto::RowStyle {
                row: s.row,
                runs: proto_runs(&s.runs),
            })
            .filter(|s| !s.runs.is_empty())
            .fold(Vec::new(), |mut acc: Vec<proto::RowStyle>, row| {
                if !acc.iter().any(|r| r.row == row.row) {
                    acc.push(row);
                }
                acc
            }),
        scrolled: proto_scroll_lines(&diff.scrolled),
    };
    let patch = proto::TerminalPatch {
        rev: diff.rev,
        base_rev: diff.base_rev,
        cols: diff.cols,
        rows: diff.rows,
        cursor_row: diff.cursor_row,
        cursor_col: diff.cursor_col,
        dirty_rows: diff
            .dirty_rows
            .into_iter()
            .map(|d| proto::DirtyRow {
                row: d.row,
                text: d.text,
            })
            .collect(),
    };
    TerminalFrame { patch, style }
}

pub fn terminal_patch(diff: pty::TerminalDiff) -> proto::TerminalPatch {
    terminal_frame(diff).patch
}

// Conservative postcard sizes (varints at their maximum width).
const STYLE_RUN_COST: usize = 20;
const STYLE_BUDGET: usize = proto::MAX_RICH_FRAME_BYTES - 1024;

fn row_cost(row: &proto::RowStyle) -> usize {
    8 + row.runs.len() * STYLE_RUN_COST
}

fn line_cost(line: &proto::ScrollLine) -> usize {
    16 + line.text.len() + line.runs.len() * STYLE_RUN_COST
}

/// Split a style overlay into `Terminal(Style)` parts that each fit one rich
/// frame. A full snapshot always gets at least one (possibly empty) part,
/// which also tells the controller this host speaks tag 8.
pub(crate) fn style_bodies(rev: u64, style: &StyleData, full: bool) -> Vec<MessageBody> {
    if style.rows.is_empty() && style.scrolled.is_empty() && !full {
        return Vec::new();
    }
    let mut scrolled = Vec::new();
    let mut used = 0;
    for line in style.scrolled.iter().rev().take(proto::MAX_SCROLL_LINES) {
        let cost = line_cost(line);
        if used + cost > STYLE_BUDGET / 2 {
            break; // The controller sees the seq gap and pages instead.
        }
        used += cost;
        scrolled.push(line.clone());
    }
    scrolled.reverse();
    let mut parts: Vec<Vec<proto::RowStyle>> = vec![Vec::new()];
    for row in &style.rows {
        let cost = row_cost(row);
        if used + cost > STYLE_BUDGET && !parts.last().is_some_and(Vec::is_empty) {
            if parts.len() == usize::from(proto::MAX_STYLE_PARTS) {
                break;
            }
            parts.push(Vec::new());
            used = 0;
        }
        used += cost;
        if let Some(last) = parts.last_mut() {
            last.push(row.clone());
        }
    }
    let total = parts.len() as u16;
    parts
        .into_iter()
        .enumerate()
        .map(|(i, rows)| {
            MessageBody::Terminal(proto::TerminalExt::Style(proto::TerminalStyle {
                rev,
                part: i as u16,
                total,
                rows,
                scrolled: if i == 0 { std::mem::take(&mut scrolled) } else { Vec::new() },
            }))
        })
        .collect()
}

/// Convert a holder page, dropping the oldest lines until it fits one frame.
pub(crate) fn scrollback_body(page: &pty::ScrollbackPage) -> MessageBody {
    let mut lines = proto_scroll_lines(&page.lines);
    lines.retain(|l| l.seq < page.before_seq);
    let mut has_more = page.has_more;
    if lines.len() > proto::MAX_SCROLL_LINES {
        lines.drain(..lines.len() - proto::MAX_SCROLL_LINES);
        has_more = true;
    }
    while lines.iter().map(line_cost).sum::<usize>() > STYLE_BUDGET && !lines.is_empty() {
        lines.remove(0);
        has_more = true;
    }
    MessageBody::Terminal(proto::TerminalExt::ScrollbackPage(proto::ScrollbackPage {
        before_seq: page.before_seq,
        has_more,
        lines,
    }))
}

fn patch_body(patch: proto::TerminalPatch) -> MessageBody {
    MessageBody::Event(proto::AgentEvent::Output(
        proto::OutputPayload::TerminalPatch(patch),
    ))
}

/// Truthful session origin for descriptors: started on this Mac (`local`),
/// started through an `engramd wrap` shim (`wrapped`), or started from a
/// paired device (`remote`).
pub const ORIGINS: [&str; 3] = ["local", "wrapped", "remote"];

fn legacy_holder_proto() -> u16 {
    1
}

#[derive(Clone, Debug, Serialize, Deserialize, PartialEq, Eq)]
pub struct LivePtyMeta {
    pub session_id: String,
    pub command: String,
    pub cwd: String,
    pub started_at_ms: i64,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub origin: Option<String>,
    /// Hex device id for remote spawns. Counts toward the remote limit.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub spawned_by: Option<String>,
    /// Absent in old sidecars, which means protocol 1 (no AttachRaw or
    /// RequestScrollback frames).
    #[serde(default = "legacy_holder_proto")]
    pub holder_proto: u16,
}

impl LivePtyMeta {
    pub fn origin(&self) -> &'static str {
        let origin = self.origin.as_deref().unwrap_or("local");
        ORIGINS.into_iter().find(|o| *o == origin).unwrap_or("local")
    }
}

struct PtySidecar(PathBuf);

impl Drop for PtySidecar {
    fn drop(&mut self) {
        let _ = fs::remove_file(&self.0);
    }
}

struct PtyHolder {
    sidecar: PtySidecar,
    session: PtySession,
}

impl PtyHolder {
    fn spawn(
        dir: &Path,
        id: &str,
        config: PtyConfig,
        origin: &str,
        spawned_by: Option<String>,
    ) -> LiveResult<Self> {
        use std::os::unix::fs::PermissionsExt;

        if !ORIGINS.contains(&origin) {
            return Err("invalid session origin".into());
        }
        let meta = LivePtyMeta {
            session_id: id.into(),
            // Arguments and environment can contain credentials.
            command: config.program.clone(),
            cwd: std::path::absolute(config.cwd.as_deref().unwrap_or(Path::new(".")))?
                .to_string_lossy()
                .into_owned(),
            started_at_ms: now_ms(),
            origin: Some(origin.into()),
            spawned_by,
            holder_proto: pty::HOLDER_PROTO_VERSION,
        };
        let session = PtySession::spawn(dir, id, config)?;
        let path = session.socket_path().with_extension("meta.json");
        let tmp = path.with_extension(format!("{}.tmp", random_id()));
        let mut file = OpenOptions::new()
            .write(true)
            .create_new(true)
            .mode(0o600)
            .open(&tmp)?;
        // The same guard cleans up partial writes and the published file.
        let mut sidecar = PtySidecar(tmp);
        file.set_permissions(fs::Permissions::from_mode(0o600))?;
        file.write_all(&serde_json::to_vec(&meta)?)?;
        fs::rename(&sidecar.0, &path)?;
        sidecar.0 = path;
        Ok(Self { sidecar, session })
    }
}

/// A sidecar is only a discovery hint. Bind its session ID back to the
/// exact socket name and authenticate the live peer before returning it.
pub fn discover_live_pty_sessions(dir: &Path) -> Vec<LivePtyMeta> {
    let root = pty::pty_socket_dir(dir);
    if !root.is_dir() || pty::ensure_secure_dir(&root).is_err() {
        return Vec::new();
    }
    let Ok(entries) = fs::read_dir(root) else {
        return Vec::new();
    };
    let uid = pty::current_euid();
    entries
        .flatten()
        .filter_map(|entry| {
            if !entry.file_name().to_str()?.ends_with(".meta.json")
                || !entry.file_type().ok()?.is_file()
            {
                return None;
            }
            let path = entry.path();
            let file = OpenOptions::new()
                .read(true)
                .custom_flags(libc::O_NOFOLLOW | libc::O_NONBLOCK)
                .open(&path)
                .ok()?;
            let stat = file.metadata().ok()?;
            if !stat.is_file() || stat.uid() != uid || stat.mode() & 0o7777 != 0o600 {
                return None;
            }
            let meta: LivePtyMeta =
                serde_json::from_reader(io::BufReader::new(file.take(64 * 1024))).ok()?;
            validate_pty_session_id(&meta.session_id).ok()?;
            let socket = pty::socket_path(dir, &meta.session_id).ok()?;
            if socket.with_extension("meta.json") != path {
                return None;
            }
            let stat = socket.symlink_metadata().ok()?;
            if !stat.file_type().is_socket() || stat.uid() != uid || stat.mode() & 0o077 != 0 {
                return None;
            }
            // Do not send Attach: a probe must not consume a pending screen diff.
            let stream = UnixStream::connect(socket).ok()?;
            pty::verify_peer_uid(&stream, uid).ok()?;
            Some(meta)
        })
        .collect()
}

/// A bridge attaches to an existing holder. Dropping it disconnects only this
/// subscriber. Keep blocking frame reads (including partial frames) off the
/// relay loop, and bound the number of queued screen updates.
struct AttachedPty {
    socket: UnixStream,
    updates: std::sync::mpsc::Receiver<pty::Result<TerminalFrame>>,
    pages: std::sync::mpsc::Receiver<pty::ScrollbackPage>,
    resync: Arc<AtomicBool>,
    lease: Option<(DeviceId, Instant)>,
}

impl AttachedPty {
    const QUEUE_SIZE: usize = 8;

    fn connect(dir: &Path, id: &str) -> LiveResult<Self> {
        validate_pty_session_id(id)?;
        pty::ensure_secure_dir(&pty::pty_socket_dir(dir))?;
        let mut socket = UnixStream::connect(pty::socket_path(dir, id)?)?;
        pty::verify_peer_uid(&socket, pty::current_euid())?;
        socket.set_write_timeout(Some(Duration::from_secs(2)))?;
        pty::write_frame(&mut socket, &pty::ControlMessage::Attach)?;
        let mut reader = socket.try_clone()?;
        let (tx, updates) = std::sync::mpsc::sync_channel(Self::QUEUE_SIZE);
        let (page_tx, pages) = std::sync::mpsc::sync_channel(2);
        let resync = Arc::new(AtomicBool::new(false));
        let overflow = Arc::clone(&resync);
        std::thread::Builder::new()
            .name("engramd-pty-reader".into())
            .spawn(move || {
                use pty::ControlMessage::*;
                use std::sync::mpsc::TrySendError;
                let mut assembler = pty::SnapshotAssembler::new(1024 * 1024);
                loop {
                    let result = match pty::read_frame(&mut reader) {
                        Ok(Some(Output { diff })) => Ok(diff),
                        Ok(Some(SnapshotChunk { chunk })) => match assembler.push(chunk) {
                            Ok(Some(diff)) => Ok(diff),
                            Ok(None) => continue,
                            Err(err) => Err(err),
                        },
                        Ok(Some(Exited { .. }) | None) => break,
                        Ok(Some(Scrollback { page })) => {
                            // Answers go only to the requester; a stale page is dropped.
                            let _ = page_tx.try_send(page);
                            continue;
                        }
                        Ok(Some(Error { message })) => {
                            // The holder may rate-limit a resize, hold a local size
                            // lock, or reject a write. Never retry uncertain input
                            // or forward local diagnostics.
                            if message != pty::SIZE_LOCKED {
                                eprintln!("engramd: PTY holder rejected a control request");
                            }
                            continue;
                        }
                        Ok(_) => Err(pty::PtyError::InvalidFrame(
                            "unexpected holder message".into(),
                        )),
                        Err(err) => Err(err),
                    };
                    let failed = result.is_err();
                    // Keep draining the holder even while the relay is offline.
                    // A lost delta (including the last one) requires a full view.
                    match tx.try_send(result.map(terminal_frame)) {
                        Err(TrySendError::Full(_)) => overflow.store(true, Ordering::Release),
                        Err(TrySendError::Disconnected(_)) => break,
                        Ok(()) => {}
                    }
                    if failed {
                        break;
                    }
                }
            })?;
        Ok(Self {
            socket,
            updates,
            pages,
            resync,
            lease: None,
        })
    }

    fn take_frame(&self) -> LiveResult<Option<TerminalFrame>> {
        use std::sync::mpsc::TryRecvError;
        if self.resync.swap(false, Ordering::AcqRel) {
            return Ok(Some(self.snapshot()?));
        }
        match self.updates.try_recv() {
            Ok(result) => Ok(Some(result?)),
            Err(TryRecvError::Empty) => Ok(None),
            Err(TryRecvError::Disconnected) => Err(pty::PtyError::SessionClosed.into()),
        }
    }

    fn snapshot(&self) -> LiveResult<TerminalFrame> {
        // Discard queued initial/resize frames before requesting a fresh view.
        for update in self.updates.try_iter().take(Self::QUEUE_SIZE) {
            update?;
        }
        pty::write_frame(&mut &self.socket, &pty::ControlMessage::RequestSnapshot)?;
        let deadline = Instant::now() + Duration::from_secs(2);
        while Instant::now() < deadline {
            let frame = self
                .updates
                .recv_timeout(deadline.saturating_duration_since(Instant::now()))??;
            if frame.patch.base_rev.is_none() {
                return Ok(frame);
            }
        }
        Err("PTY snapshot timed out".into())
    }

    /// Only call for holders whose sidecar reports `holder_proto >= 2`; an
    /// older holder would reject the frame and drop this subscriber.
    fn scrollback(&self, before_seq: Option<u64>, limit: u16) -> LiveResult<pty::ScrollbackPage> {
        for _ in self.pages.try_iter() {}
        pty::write_frame(
            &mut &self.socket,
            &pty::ControlMessage::RequestScrollback { before_seq, limit },
        )?;
        Ok(self.pages.recv_timeout(Duration::from_secs(2))?)
    }

    fn write(&mut self, id: DeviceId, cmd: &ControlCmd) -> LiveResult<()> {
        use pty::ControlMessage;
        let message = match cmd {
            ControlCmd::PtyInput { data, .. } => ControlMessage::Input {
                bytes: data.clone(),
            },
            ControlCmd::Resize { cols, rows, .. } => ControlMessage::Resize {
                cols: *cols,
                rows: *rows,
            },
            ControlCmd::Interrupt { .. } => {
                return Ok(pty::write_frame(
                    &mut self.socket,
                    &ControlMessage::Interrupt,
                )?);
            }
            _ => return Err("expected a PTY write".into()),
        };
        // Different Noise peers may attach in succession over one local socket.
        let now = Instant::now();
        if let Some((other, until)) = self.lease
            && id != other
            && now < until
        {
            return Err("PTY writer lease held by another device".into());
        }
        pty::write_frame(&mut self.socket, &message)?;
        self.lease = Some((id, now + Duration::from_secs(5)));
        if matches!(message, ControlMessage::Resize { .. }) {
            pty::write_frame(&mut self.socket, &ControlMessage::RequestSnapshot)?;
        }
        Ok(())
    }
}

impl Drop for AttachedPty {
    fn drop(&mut self) {
        let _ = self.socket.shutdown(std::net::Shutdown::Both);
    }
}

enum Adapter {
    Hub(ControlTier),
    Native {
        harness: Harness,
        turn_id: Option<String>,
        input: Arc<Mutex<dyn Write + Send>>,
    },
    Pty(PtyHolder),
    Attached(AttachedPty),
    Observed(TranscriptTail),
}

enum Effect {
    Execute(Operation),
    NativeInput(String),
    Snapshot,
    PtyWrite(DeviceId, ControlCmd),
}

fn send_native_line(input: &Mutex<dyn Write + Send>, line: String) -> LiveResult<()> {
    let mut writer = input.lock().map_err(|_| "native input unavailable")?;
    writer.write_all(line.as_bytes())?;
    writer.flush()?;
    Ok(())
}

#[derive(Default)]
struct CommandHistory {
    order: VecDeque<[u8; 16]>,
    seen: HashSet<[u8; 16]>,
}

/// Each instance is a single session. The adapter fixes its tier for life.
pub struct LiveSessionEngine {
    id: String,
    epoch: u64,
    adapter: Adapter,
    autonomy: AutonomyLevel,
    taint: TaintFlags,
    taint_revision: u64,
    seq: u64,
    // Local voice commands have no Noise peer. Keep their receipts separate.
    commands: HashMap<Option<DeviceId>, CommandHistory>,
    pub attention: AttentionTracker,
}

impl LiveSessionEngine {
    fn new(id: String, adapter: Adapter) -> LiveResult<Self> {
        if !(1..=96).contains(&id.len()) || !id.is_ascii() {
            return Err("invalid session id".into());
        }
        Ok(Self {
            id,
            epoch: OsRng.next_u64(),
            adapter,
            autonomy: DEFAULT_AUTONOMY,
            taint: TaintFlags::empty(),
            taint_revision: 0,
            seq: 0,
            commands: HashMap::new(),
            attention: AttentionTracker::default(),
        })
    }

    fn record_command(&mut self, device_id: Option<DeviceId>, cmd_id: [u8; 16]) -> bool {
        let CommandHistory { order, seen } = self.commands.entry(device_id).or_default();
        if seen.contains(&cmd_id) {
            return false;
        }
        if order.len() >= MAX_COMMANDS_PER_DEVICE
            && let Some(oldest) = order.pop_front()
        {
            seen.remove(&oldest);
        }
        order.push_back(cmd_id);
        seen.insert(cmd_id);
        true
    }

    pub fn native(
        id: &str,
        harness: Harness,
        input: impl Write + Send + 'static,
    ) -> LiveResult<Self> {
        harness.native_args()?;
        Self::new(
            id.into(),
            Adapter::Native {
                harness,
                turn_id: None,
                input: Arc::new(Mutex::new(input)),
            },
        )
    }

    pub fn observe_transcript(id: &str, path: &Path, harness: Harness) -> LiveResult<Self> {
        Self::new(
            id.into(),
            Adapter::Observed(TranscriptTail::new(path, harness)),
        )
    }

    pub fn run_wrapped_session(dir: &Path, config: PtyConfig) -> LiveResult<Self> {
        let id = random_id();
        let pty = PtyHolder::spawn(dir, &id, config, "local", None)?;
        Self::new(id, Adapter::Pty(pty))
    }

    pub fn attach_session(dir: &Path, id: &str) -> LiveResult<PtyAttachClient> {
        Ok(PtyAttachClient::connect(dir, id)?)
    }

    pub fn bridge_session(dir: &Path, id: &str) -> LiveResult<Self> {
        Self::new(id.into(), Adapter::Attached(AttachedPty::connect(dir, id)?))
    }

    pub fn session_id(&self) -> &str {
        &self.id
    }
    pub fn session_epoch(&self) -> u64 {
        self.epoch
    }
    pub fn tier(&self) -> ControlTier {
        match self.adapter {
            Adapter::Hub(tier) => tier,
            Adapter::Native { .. } => ControlTier::NativeRpc,
            Adapter::Pty(_) | Adapter::Attached(_) => ControlTier::LivePty,
            Adapter::Observed(_) => ControlTier::ObservedHook,
        }
    }

    pub fn status(&self, status: proto::SessionStatus) -> proto::AgentEvent {
        proto::AgentEvent::Status {
            tier: self.tier(),
            status,
        }
    }

    pub fn native_events(&mut self, line: &str) -> LiveResult<Vec<AgentEvent>> {
        let Adapter::Native {
            harness, turn_id, ..
        } = &mut self.adapter
        else {
            return Err("expected native session".into());
        };
        let record = native_record(line)?;
        if *harness == Harness::Codex {
            if let Some(thread) = record["params"]["threadId"].as_str()
                && thread != self.id
            {
                return Err("wrong Codex thread".into());
            }
            match record["method"].as_str() {
                Some("turn/started") => {
                    *turn_id = record["params"]["turn"]["id"].as_str().map(str::to_owned)
                }
                Some("turn/completed") => *turn_id = None,
                _ => {}
            }
        }
        let events = provider_events(*harness, &record);
        if events
            .iter()
            .any(|e| matches!(e, AgentEvent::ToolEnd { .. }))
        {
            self.observe_taint(TaintFlags::UNTRUSTED_TOOL);
        }
        Ok(events)
    }

    pub fn poll_transcript(&mut self) -> LiveResult<(ControlTier, Vec<AgentEvent>)> {
        let Adapter::Observed(tail) = &mut self.adapter else {
            return Err("expected transcript session".into());
        };
        let batch = tail.poll()?;
        if !batch.1.is_empty() {
            self.observe_taint(TaintFlags::UNTRUSTED_FILE);
        }
        Ok(batch)
    }

    fn pty(&self) -> LiveResult<&PtySession> {
        match &self.adapter {
            Adapter::Pty(holder) => Ok(&holder.session),
            _ => Err("expected live PTY".into()),
        }
    }

    pub fn take_patch(&self) -> LiveResult<Option<proto::TerminalPatch>> {
        Ok(self.take_frame()?.map(|f| f.patch))
    }

    fn take_frame(&self) -> LiveResult<Option<TerminalFrame>> {
        match &self.adapter {
            Adapter::Attached(pty) => pty.take_frame(),
            _ => Ok(self.pty()?.take_diff().map(terminal_frame)),
        }
    }

    fn full_snapshot(&self) -> LiveResult<proto::TerminalPatch> {
        Ok(self.full_frame()?.patch)
    }

    fn full_frame(&self) -> LiveResult<TerminalFrame> {
        match &self.adapter {
            Adapter::Attached(pty) => pty.snapshot(),
            _ => Ok(terminal_frame(self.pty()?.take_full_snapshot())),
        }
    }

    fn scrollback(&self, before_seq: Option<u64>, limit: u16) -> LiveResult<pty::ScrollbackPage> {
        match &self.adapter {
            Adapter::Attached(pty) => pty.scrollback(before_seq, limit),
            _ => Err("scrollback requires an attached PTY".into()),
        }
    }

    fn write_pty(&mut self, device_id: DeviceId, cmd: &ControlCmd) -> LiveResult<()> {
        if let Adapter::Attached(pty) = &mut self.adapter {
            return pty.write(device_id, cmd);
        }
        let pty = self.pty()?;
        match cmd {
            ControlCmd::PtyInput { data, .. } => {
                pty.acquire_lease(&hex::encode(device_id), Duration::from_secs(5))?;
                pty.send_input(data)?;
            }
            ControlCmd::Resize { cols, rows, .. } => {
                pty.acquire_lease(&hex::encode(device_id), Duration::from_secs(5))?;
                pty.resize(*cols, *rows)?;
            }
            ControlCmd::Interrupt { .. } => {
                // Emergency interrupts bypass the exclusive writer/resizer lease.
                pty.interrupt()?;
            }
            _ => return Err("expected a PTY write".into()),
        }
        Ok(())
    }

    fn context<'a>(&'a self, host: &'a [u8; 32], boot_epoch: u64) -> proto::GateContext<'a> {
        proto::GateContext {
            host_ed25519_pub: host,
            boot_epoch,
            session_id: &self.id,
            session_epoch: self.epoch,
        }
    }

    pub fn observe_taint(&mut self, flags: TaintFlags) {
        self.taint |= flags;
        if !flags.is_empty() {
            self.taint_revision += 1;
        }
    }

    pub fn taint(&self) -> TaintFlags {
        self.taint
    }

    fn native_line(&mut self, cmd: &ControlCmd) -> LiveResult<String> {
        let Adapter::Native {
            harness, turn_id, ..
        } = &self.adapter
        else {
            return Err("expected native session".into());
        };
        let line = format_native_command(*harness, &self.id, turn_id.as_deref(), cmd)?;
        if matches!(cmd, ControlCmd::Steer { .. }) {
            self.observe_taint(TaintFlags::UNTRUSTED_INPUT);
        }
        Ok(line)
    }

    pub(crate) async fn apply_voice_steer(
        &mut self,
        caps: DeviceCaps,
        cmd: ControlCmd,
    ) -> LiveResult<()> {
        authorize_command(caps, self.tier(), &cmd)?;
        let ControlCmd::Steer { command_id, .. } = cmd else {
            return Err("expected voice steering".into());
        };
        if !self.record_command(None, command_id) {
            return Err("duplicate command".into());
        }
        let line = self.native_line(&cmd)?;
        let Adapter::Native { input, .. } = &self.adapter else {
            unreachable!()
        };
        let input = Arc::clone(input);
        tokio::task::spawn_blocking(move || send_native_line(&input, line)).await?
    }

    pub fn evaluate(&self, class: OperationClass, in_worktree: bool) -> proto::GateEvaluation {
        proto::autonomy::evaluate_gate(self.autonomy, &class, self.taint, in_worktree)
    }

    /// Pass exactly the approved, immutable operation to the local executor.
    /// The caller owns the harness/process lifecycle. A response may span
    /// several encrypted envelopes for a large terminal snapshot.
    pub fn handle_encrypted_command(
        &mut self,
        store: &mut DeviceTrustStore,
        peer: &mut RemotePeer,
        frame: &[u8],
        execute: impl FnOnce(Operation) -> LiveResult<()>,
    ) -> LiveResult<Vec<Vec<u8>>> {
        let Some((lock, device, request)) = store.receive_request(peer, frame)? else {
            return Ok(Vec::new());
        };
        let Connection::Active(transport) = &mut peer.connection else {
            unreachable!()
        };
        let profile = device.display_profile;
        let id = device.device_id;
        if request.session_id != self.id
            || request.session_epoch != self.epoch
            || request.seq <= peer.last_received_seq
        {
            return Err("stale or misdirected envelope".into());
        }
        peer.last_received_seq = request.seq;
        peer.can_view = device.caps.contains(DeviceCaps::VIEW);
        let update_seen = store.mark_seen(id)?;
        let mut effect = None;
        let mut durable = false;
        let body = match request.body {
            MessageBody::Ping => MessageBody::Pong,
            MessageBody::ResumeFrom { .. } => {
                if self.tier() == ControlTier::LivePty {
                    if !device.caps.contains(DeviceCaps::VIEW) {
                        return Err("terminal view not permitted".into());
                    }
                    effect = Some(Effect::Snapshot);
                }
                MessageBody::Ack { seq: request.seq }
            }
            MessageBody::Control(cmd) => {
                authorize_command(device.caps, self.tier(), &cmd)?;
                let key = (id, cmd.command_id());
                if store.data.receipts.contains(&key)
                    || !self.record_command(Some(id), cmd.command_id())
                {
                    return Err("duplicate command".into());
                }
                durable = matches!(
                    cmd,
                    ControlCmd::Decide { .. }
                        | ControlCmd::ClearTaint { .. }
                        | ControlCmd::Spawn { .. }
                        | ControlCmd::Handoff { .. }
                );
                let (body, action) = self.dispatch(store, &device, cmd, request.seq)?;
                effect = action;
                if durable {
                    store.data.record_receipt(key);
                }
                body
            }
            _ => return Err("expected a controller command".into()),
        };
        if durable || update_seen {
            store.data.save(&store.dir)?;
        }
        drop(lock);
        // Never hold the trust file lock across potentially blocking harness I/O.
        match effect {
            Some(Effect::Execute(op)) => execute(op)?,
            Some(Effect::NativeInput(line)) => {
                let Adapter::Native { input, .. } = &self.adapter else {
                    unreachable!()
                };
                send_native_line(input, line)?;
            }
            Some(Effect::PtyWrite(id, cmd)) => self.write_pty(id, &cmd)?,
            Some(Effect::Snapshot) => {
                let frame = self.full_frame()?;
                peer.last_patch_rev = Some(frame.patch.rev);
                let mut frames = self.encrypt_response(transport, profile, patch_body(frame.patch.clone()))?;
                if profile == DisplayProfile::RichMobile {
                    for body in style_bodies(frame.patch.rev, &frame.style, true) {
                        frames.extend(self.encrypt_response(transport, profile, body)?);
                    }
                }
                return Ok(frames);
            }
            None => {}
        }
        self.encrypt_response(transport, profile, body)
    }

    fn dispatch(
        &mut self,
        store: &mut DeviceTrustStore,
        device: &DeviceEnrollment,
        cmd: ControlCmd,
        seq: u64,
    ) -> LiveResult<(MessageBody, Option<Effect>)> {
        use ControlCmd::*;
        use proto::AgentEvent as Event;
        let mut effect = None;
        let ack = MessageBody::Ack { seq };
        let body = match &cmd {
            Decide { decision, .. } | ClearTaint { decision, .. } => {
                let clearing = matches!(cmd, ClearTaint { .. });
                effect = store
                    .gates
                    .resolve(self, &store.public_keys.0, device, decision, clearing)?
                    .map(Effect::Execute);
                MessageBody::Event(Event::GateResolved {
                    gate_id: decision.gate_id.clone(),
                    decision: decision.decision.clone(),
                })
            }
            SetAutonomy { level, .. } => {
                self.autonomy = *level;
                MessageBody::Event(Event::AutonomyChanged(*level))
            }
            RevokeDevice { device_id, .. } => {
                store.revoke_locked(*device_id)?;
                ack
            }
            RequestSnapshot { .. } => {
                effect = Some(Effect::Snapshot);
                ack
            }
            Steer { text, command_id } if self.tier() == ControlTier::LivePty => {
                let data = sanitize_pty_steer_input(text)?;
                effect = Some(Effect::PtyWrite(
                    device.device_id,
                    PtyInput {
                        command_id: *command_id,
                        data,
                    },
                ));
                ack
            }
            Steer { .. } | Interrupt { .. } if self.tier() == ControlTier::NativeRpc => {
                effect = Some(Effect::NativeInput(self.native_line(&cmd)?));
                ack
            }
            PtyInput { .. } | Resize { .. } | Interrupt { .. } => {
                if matches!(cmd, Resize { .. })
                    && !crate::host_catalog::RESIZE_LIMITER.try_acquire(device.device_id)
                {
                    return Err("resize rate limited".into());
                }
                effect = Some(Effect::PtyWrite(device.device_id, cmd));
                ack
            }
            Spawn { .. } | Handoff { .. } => {
                // Neither a remote argv nor a handoff target establishes local
                // containment. Validate at ingress and treat as unresolved, including in Autopilot.
                let action = match cmd {
                    Spawn { operation, .. } => {
                        validate_spawn_operation(&operation)?;
                        Operation::Spawn(operation)
                    }
                    Handoff { target, .. } => Operation::Handoff(OperationSpec {
                        harness: "edith".into(),
                        tool_name: "Handoff".into(),
                        argv: vec![target],
                        cwd: None,
                        repo: None,
                        target_path: None,
                        content_sha256: None,
                        env_delta: Vec::new(),
                    }),
                    _ => unreachable!(),
                };
                if self.evaluate(OperationClass::Exec, false)
                    == proto::GateEvaluation::RequireApproval
                {
                    let gate = store.gates.issue(
                        self,
                        &store.public_keys.0,
                        device,
                        action,
                        GateKind::Exec,
                        GateSource::Operation(None),
                    )?;
                    MessageBody::Event(Event::DecisionGate(gate))
                } else {
                    effect = Some(Effect::Execute(action));
                    ack
                }
            }
            Steer { .. } => return Err("steer requires native RPC".into()),
        };
        Ok((body, effect))
    }

    fn frame_after(&self, previous: Option<u64>) -> LiveResult<Option<TerminalFrame>> {
        match self.take_frame()? {
            Some(frame) if !frame.patch.needs_snapshot(previous) => Ok(Some(frame)),
            None if previous.is_some() => Ok(None),
            _ => Ok(Some(self.full_frame()?)),
        }
    }

    /// Stream only after the first authenticated command. A quiet controller
    /// can still be revoked by another process while terminal output continues.
    pub(crate) fn encrypted_patch(
        &mut self,
        store: &mut DeviceTrustStore,
        peer: &mut RemotePeer,
    ) -> LiveResult<Vec<Vec<u8>>> {
        let Connection::Active(transport) = &mut peer.connection else {
            return Ok(Vec::new());
        };
        if !peer.can_view || self.tier() != ControlTier::LivePty {
            return Ok(Vec::new());
        }
        let Some(frame) = self.frame_after(peer.last_patch_rev)? else {
            return Ok(Vec::new());
        };
        store.refresh()?;
        let Some(device) = store.devices().iter().find(|d| {
            !d.revoked
                && d.device.caps.contains(DeviceCaps::VIEW)
                && &d.device.x25519_pub == transport.peer_static()
        }) else {
            peer.connection = Connection::Closed;
            return Ok(Vec::new());
        };
        let profile = device.device.display_profile;
        let rev = frame.patch.rev;
        let full = frame.patch.base_rev.is_none();
        peer.last_patch_rev = Some(rev);
        let mut frames = self.encrypt_response(transport, profile, patch_body(frame.patch))?;
        // e-paper never receives Terminal(*): its text stays SGR-free and small.
        if profile == DisplayProfile::RichMobile {
            for body in style_bodies(rev, &frame.style, full) {
                frames.extend(self.encrypt_response(transport, profile, body)?);
            }
        }
        Ok(frames)
    }

    fn encrypt_response(
        &mut self,
        transport: &mut proto::Transport,
        profile: DisplayProfile,
        body: MessageBody,
    ) -> LiveResult<Vec<Vec<u8>>> {
        let mut seq = self.seq;
        let result = self.encrypt_sequenced(transport, profile, body, &mut seq);
        self.seq = seq;
        result
    }

    // In multiplexed mode the entire route shares a sender sequence,
    // including the individual chunks of a large snapshot.
    fn encrypt_sequenced(
        &self,
        transport: &mut proto::Transport,
        profile: DisplayProfile,
        body: MessageBody,
        seq: &mut u64,
    ) -> LiveResult<Vec<Vec<u8>>> {
        use proto::{AgentEvent::Output, OutputPayload};
        let mut response = proto::Envelope {
            session_id: self.id.clone(),
            session_epoch: self.epoch,
            seq: seq.checked_add(1).ok_or("sequence exhausted")?,
            timestamp_ms: now_ms(),
            body,
        };
        match proto::encode_envelope(&response, profile) {
            Ok(plain) => {
                *seq = response.seq;
                Ok(vec![transport.encrypt(&plain)?])
            }
            Err(proto::WireError::FrameTooLarge) => {
                let MessageBody::Event(Output(OutputPayload::TerminalPatch(ref patch))) =
                    response.body
                else {
                    return Err(proto::WireError::FrameTooLarge.into());
                };
                // Only full snapshots are chunkable, even for an oversized delta.
                let full;
                let patch = if patch.base_rev.is_some() {
                    full = self.full_snapshot()?;
                    &full
                } else {
                    patch
                };
                let chunks = proto::split_snapshot(
                    patch,
                    OsRng.next_u64(),
                    proto::max_frame_for_profile(profile) - 256,
                )?;
                chunks
                    .into_iter()
                    .map(|chunk| {
                        *seq = seq.checked_add(1).ok_or("sequence exhausted")?;
                        response.seq = *seq;
                        response.body =
                            MessageBody::Event(Output(OutputPayload::SnapshotChunk(chunk)));
                        Ok(transport.encrypt(&proto::encode_envelope(&response, profile)?)?)
                    })
                    .collect()
            }
            Err(e) => Err(e.into()),
        }
    }
}

pub(crate) use hub_mux::HubMux;
pub(crate) use hub_mux::{check_spawn_capacity_gated, spawn_remote_holder_gated};

mod hub_mux {
    use super::*;
    use crate::handoff::{normalize_runtime_id, runtime_display_label};
    use crate::host_catalog::{self, SpawnError, SpawnPlan};
    use crate::hub::{ActiveSessionInfo, HubState};
    use crate::live_relay::{OperationExecutor, RelaySource};
    use crate::remote_control::{self, LocalPermissionTicket};
    use engram_core::redact::redact_secrets;
    use proto::{AgentEvent as Event, OutputPayload, SessionStatus};

    const POLL: Duration = Duration::from_millis(500);

    // Keep the original hub key for dispatch. A provider ID may be absent,
    // longer than the wire limit, or in use in another repository.
    #[derive(PartialEq, Eq)]
    enum Source {
        Pty(i64),
        Mac {
            // A permission hook may arrive before an activity record exists.
            key: Option<String>,
            runtime: String,
            repo: String,
            sid: Option<String>,
        },
    }

    struct View {
        source: Source,
        tier: ControlTier,
        status: SessionStatus,
        descriptor: String,
        text: Option<String>,
        /// PTY holders only: >= 2 understands RequestScrollback.
        holder_proto: u16,
    }

    struct Session {
        engine: LiveSessionEngine,
        view: View,
        revision: Option<u64>,
    }

    struct Binding {
        session_id: String,
        gate: proto::DecisionGate,
    }

    /// Launches an already-planned remote spawn and returns the new session id.
    pub(crate) type SpawnLauncher =
        Arc<dyn Fn(&Path, &SpawnPlan, &DeviceId) -> LiveResult<String> + Send + Sync>;

    pub(crate) struct HubMux {
        hub: Arc<HubState>,
        expected_device: Option<DeviceId>,
        epoch: u64,
        sent: u64,
        sessions: HashMap<String, Session>,
        ids: WireIds,
        // Local map key -> exact signed challenge. Never accept a local ID
        // from a controller, including in a signed reply.
        gates: HashMap<String, Binding>,
        last_scan: Option<Instant>,
        // A holder can keep its socket open briefly after reporting child exit.
        exited: HashMap<String, i64>,
        // Reserved `edith-host` channel: never a session, never a Status.
        host: LiveSessionEngine,
        last_caps: Option<DeviceCaps>,
        catalog_hash: Option<[u8; 32]>,
        catalog_checked: Option<Instant>,
        home: Option<PathBuf>,
        spawn_launcher: SpawnLauncher,
        transcript_watcher: crate::transcript_watch::TranscriptWatcher,
        sent_surfaces: HashMap<(String, String), u64>,
        ide_transcript_cursors: HashMap<String, u64>,
        desktop_transcript_cursors: HashMap<String, u64>,
        sent_activity: HashMap<String, String>,
        pty_feed: HashMap<String, (VecDeque<String>, i64)>,
        emitted_steer_failures: HashSet<String>,
        emitted_handoff_notices: HashSet<String>,
    }

    // Status has no display fields. A record separator distinguishes this
    // display-only Text event from provider output without a new wire tag.
    fn descriptor(
        label: &str,
        agent: &str,
        repo: &str,
        read_only: bool,
        origin: Option<&str>,
        caps: DeviceCaps,
        read_only_reason: Option<&str>,
    ) -> String {
        let clean = |s: &str| {
            sanitize_summary(&redact_secrets(s))
                .chars()
                .take(160)
                .collect::<String>()
        };
        let repo = Path::new(repo)
            .file_name()
            .and_then(|s| s.to_str())
            .unwrap_or(repo);
        let label = if label.trim().is_empty() {
            clean(&runtime_display_label(agent))
        } else {
            clean(label)
        };
        let mut data = json!({"label": label, "agent": clean(agent), "repo": clean(repo), "readOnly": read_only, "caps": caps.bits()});
        if let Some(origin) = origin {
            data["origin"] = json!(origin);
        }
        if read_only
            && let Some(reason) = read_only_reason
            && !reason.trim().is_empty()
        {
            data["readOnlyReason"] = json!(clean(reason));
        }
        format!("\u{1e}edith-session:{data}")
    }

    fn active(info: &ActiveSessionInfo, now: i64) -> bool {
        // Same visibility window as handoff::list_active_sessions_json,
        // without running process discovery or collapsing sibling sessions.
        now.saturating_sub(info.last_seen_ms) <= 10 * 60_000
            && info.last_event != "SessionEnd"
            && !info.dismissed_at_ms.is_some_and(|t| info.last_seen_ms <= t)
    }

    // A late command or a saved console draft must never move to a sibling
    // repository when a session disappears or the scan order changes. Keep
    // each wire ID bound for this epoch. PTY IDs are fixed by their holders.
    #[derive(Default)]
    struct WireIds {
        owners: HashMap<String, Option<[u8; 32]>>,
    }

    impl WireIds {
        fn mac(
            &mut self,
            sid: &str,
            runtime: &str,
            repo: &str,
            taken: &HashMap<String, View>,
        ) -> LiveResult<String> {
            let owner: [u8; 32] = Sha256::digest(serde_json::to_vec(&(runtime, repo, sid))?).into();
            let available = |id: &str| {
                !taken.contains_key(id) && self.owners.get(id).is_none_or(|v| *v == Some(owner))
            };
            let id = if !sid.is_empty()
                && sid.len() <= 96
                && sid.bytes().all(|b| b.is_ascii_graphic())
                && available(sid)
            {
                sid.to_owned()
            } else {
                let mut id = format!("mac-{}", hex::encode(owner));
                while !available(&id) {
                    id = format!("mac-{}", hex::encode(Sha256::digest(id.as_bytes())));
                }
                id
            };
            self.owners.insert(id.clone(), Some(owner));
            Ok(id)
        }
    }

    #[test]
    fn wire_ids_stay_bound_when_sibling_repositories_come_and_go() {
        let mut ids = WireIds::default();
        let views = HashMap::new();
        let assign = |ids: &mut WireIds, repo| ids.mac("shared", "codex", repo, &views).unwrap();
        assert_eq!(assign(&mut ids, "b"), "shared");
        // Repository a now sorts first, then b drops out of the next scan.
        let sibling = assign(&mut ids, "a");
        assert_ne!(sibling, "shared");
        assert_eq!(assign(&mut ids, "b"), "shared");
        assert_eq!(assign(&mut ids, "a"), sibling);
        assert_ne!(ids.mac(&sibling, "codex", "c", &views).unwrap(), sibling);
    }

    struct Snapshot {
        views: HashMap<String, View>,
        tickets: Vec<(String, String, LocalPermissionTicket)>,
        /// Directories seen in use, as catalog repository candidates.
        cwds: Vec<(String, i64)>,
    }

    fn snapshot(
        hub: &Arc<HubState>,
        device: &DeviceEnrollment,
        ids: &mut WireIds,
        home_override: Option<&Path>,
    ) -> LiveResult<Snapshot> {
        crate::handoff::sync_live_os_sessions_if_due(hub);
        let now = now_ms();
        let mut views = HashMap::new();
        let mut active_sessions: Vec<_> = hub
            .active_sessions
            .lock()
            .map_err(|_| "sessions unavailable")?
            .iter()
            .filter(|(_, s)| active(s, now))
            .map(|(k, s)| (k.clone(), s.clone()))
            .collect();
        let mut tickets: Vec<_> = hub
            .pending_permissions
            .lock()
            .map_err(|_| "permissions unavailable")?
            .iter()
            .filter(|(_, t)| t.status == "pending" && t.expires_at_ms > now)
            .map(|(key, t)| (key.clone(), t.clone()))
            .collect();

        let mut cwds: Vec<(String, i64)> = active_sessions
            .iter()
            .map(|(_, s)| (s.cwd.clone(), s.last_seen_ms))
            .collect();
        let metas = discover_live_pty_sessions(&hub.data_dir);
        cwds.extend(metas.iter().map(|m| (m.cwd.clone(), m.started_at_ms)));
        if device
            .caps
            .intersects(DeviceCaps::VIEW | DeviceCaps::PTY_WRITE)
        {
            for meta in metas {
                let command = Path::new(&meta.command)
                    .file_name()
                    .and_then(|s| s.to_str())
                    .unwrap_or("Terminal");
                ids.owners.insert(meta.session_id.clone(), None);
                let origin = meta.origin();
                views.insert(
                    meta.session_id.clone(),
                    View {
                        source: Source::Pty(meta.started_at_ms),
                        tier: ControlTier::LivePty,
                        status: SessionStatus::Running,
                        descriptor: descriptor(
                            command,
                            "terminal",
                            &meta.cwd,
                            !device.caps.contains(DeviceCaps::PTY_WRITE),
                            Some(origin),
                            device.caps,
                            None,
                        ),
                        text: None,
                        holder_proto: meta.holder_proto,
                    },
                );
            }
        }
        let ide_fresh: HashMap<(String, String, String), crate::ide_bridge::IdeSessionSnapshot> =
            crate::ide_bridge::global_ide_bridge()
                .lock()
                .map(|s| {
                    s.list_fresh(now)
                        .into_iter()
                        .map(|snap| {
                            let rk = if snap.repo.is_empty() {
                                snap.cwd.clone()
                            } else {
                                snap.repo.clone()
                            };
                            ((snap.ide.clone(), rk, snap.session_id.clone()), snap)
                        })
                        .collect()
                })
                .unwrap_or_default();
        let (desktop_apps, desktop_screen_locked, desktop_controllable): (
            Vec<crate::desktop_bridge::DesktopAppInfo>,
            bool,
            HashSet<String>,
        ) = crate::desktop_bridge::with_desktop_bridge(|db| {
            let apps = db.running_apps(now);
            let locked = db.is_screen_locked_fresh(now);
            let controllable: HashSet<String> = apps
                .iter()
                .filter(|a| db.can_control_runtime(&a.runtime, now))
                .map(|a| a.runtime.clone())
                .collect();
            (apps, locked, controllable)
        });
        let mut seen_desktop_runtimes: HashSet<String> = HashSet::new();
        let effective_home = home_override
            .map(Path::to_path_buf)
            .or_else(host_catalog::home_dir);
        let mut seen_ide_keys: HashSet<(String, String, String)> = HashSet::new();
        active_sessions.sort_by(|a, b| a.0.cmp(&b.0));
        for (key, info) in active_sessions {
            let sid = info.session_id.as_deref().unwrap_or("");
            let runtime = normalize_runtime_id(&info.runtime);
            let is_desktop_target = match runtime.as_str() {
                "claude-desktop" | "chatgpt" => true,
                "antigravity" => !effective_home
                    .as_deref()
                    .is_some_and(|h| remote_control::can_idle_steer_antigravity(h, sid)),
                // Never redirect `cursor-agent` CLI sessions (which have a session ID) to Cursor.app.
                "cursor" => sid.is_empty(),
                _ => false,
            };
            if is_desktop_target {
                seen_desktop_runtimes.insert(runtime.clone());
            }
            let can_desktop_steer = is_desktop_target && desktop_controllable.contains(&runtime);
            let id = ids.mac(sid, &runtime, &info.repo_key, &views)?;
            let tier = if !sid.is_empty()
                && (matches!(runtime.as_str(), "claude-code" | "codex")
                    || (runtime == "t3-code"
                        && crate::handoff::t3_thread_binary(hub, sid, &info.repo_key).is_some()))
            {
                ControlTier::NativeRpc
            } else if !sid.is_empty() && crate::ide_bridge::is_allowed_ide(&runtime) {
                let ide_key = (runtime.clone(), info.repo_key.clone(), sid.to_owned());
                // Truthfulness invariant: IDE sessions upgrade from ObservedHook to NativeRpc
                // ONLY while the bridge heartbeat is fresh (<= 30 s TTL) for the canonical
                // (runtime, repo, session_id) identity, OR for Antigravity CLI sessions that
                // have a validated local CLI brain dir and installed `agy` binary, OR while the
                // macOS Accessibility Desktop Bridge is enabled, trusted, unlocked, and fresh.
                if ide_fresh.contains_key(&ide_key) {
                    seen_ide_keys.insert(ide_key);
                    ControlTier::NativeRpc
                } else if runtime == "antigravity"
                    && effective_home
                        .as_deref()
                        .is_some_and(|h| remote_control::can_idle_steer_antigravity(h, sid))
                {
                    ControlTier::NativeRpc
                } else if can_desktop_steer {
                    ControlTier::NativeRpc
                } else {
                    ControlTier::ObservedHook
                }
            } else if can_desktop_steer {
                ControlTier::NativeRpc
            } else {
                ControlTier::ObservedHook
            };
            let status = match info.session_state.as_str() {
                "blocked" => SessionStatus::WaitingPermission,
                "waiting" | "idle" => SessionStatus::Idle,
                "error" | "failed" => SessionStatus::Error,
                _ => SessionStatus::Running,
            };
            let mut text = sanitize_observed_summary(info.last_summary.as_deref())
                .map(|s| redact_secrets(&s))
                .unwrap_or_default();
            if text.starts_with('\u{1e}') {
                text.insert(0, '\u{1e}');
            }
            text.truncate(
                text.floor_char_boundary(
                    proto::max_frame_for_profile(device.display_profile) - 256,
                ),
            );
            let read_only = tier != ControlTier::NativeRpc
                || (sid.is_empty() && !can_desktop_steer)
                || !device.caps.contains(DeviceCaps::STEER);
            let read_only_reason = if read_only
                && desktop_screen_locked
                && crate::desktop_bridge::is_allowed_desktop_runtime(&runtime)
            {
                Some(crate::desktop_bridge::SCREEN_LOCKED_REASON)
            } else {
                None
            };
            views.insert(
                id,
                View {
                    tier,
                    status,
                    descriptor: descriptor(
                        &info.label,
                        &runtime,
                        &info.repo_key,
                        read_only,
                        None,
                        device.caps,
                        read_only_reason,
                    ),
                    text: (!text.is_empty()).then_some(text),
                    holder_proto: 0,
                    source: Source::Mac {
                        key: Some(key),
                        runtime,
                        repo: info.repo_key,
                        sid: info.session_id,
                    },
                },
            );
        }
        // Surface any fresh IDE-bridged sessions not yet mirrored into active_sessions.
        for (ide_key, snap) in ide_fresh {
            if seen_ide_keys.contains(&ide_key) {
                continue;
            }
            let (_, repo_key, sid) = ide_key;
            if crate::desktop_bridge::is_allowed_desktop_runtime(&snap.ide) {
                seen_desktop_runtimes.insert(snap.ide.clone());
            }
            let id = ids.mac(&sid, &snap.ide, &repo_key, &views)?;
            let status = match snap.status.as_str() {
                "blocked" => SessionStatus::WaitingPermission,
                "waiting" | "idle" | "completed" => SessionStatus::Idle,
                "error" | "failed" => SessionStatus::Error,
                _ => SessionStatus::Running,
            };
            let label = if snap.title.is_empty() {
                snap.ide.clone()
            } else {
                snap.title.clone()
            };
            views.insert(
                id,
                View {
                    tier: ControlTier::NativeRpc,
                    status,
                    descriptor: descriptor(
                        &label,
                        &snap.ide,
                        &repo_key,
                        !device.caps.contains(DeviceCaps::STEER),
                        None,
                        device.caps,
                        None,
                    ),
                    text: (!snap.title.is_empty()).then_some(snap.title),
                    holder_proto: 0,
                    source: Source::Mac {
                        key: None,
                        runtime: snap.ide,
                        repo: repo_key,
                        sid: Some(sid),
                    },
                },
            );
        }
        // Surface running Desktop apps reported by the macOS Accessibility Bridge
        // when no live session row already exists (e.g. Claude Desktop, ChatGPT).
        // Use a constant repo identity (`label`) in `ids.mac` so window title changes
        // never churn session IDs or spawn duplicate sessions.
        for app in desktop_apps {
            if seen_desktop_runtimes.contains(&app.runtime) {
                continue;
            }
            let syn_sid = format!("desktop:{}", app.runtime);
            let label = crate::desktop_bridge::desktop_runtime_label(&app.runtime);
            let id = ids.mac(&syn_sid, &app.runtime, label, &views)?;
            let can_desktop_steer = desktop_controllable.contains(&app.runtime);
            let tier = if can_desktop_steer {
                ControlTier::NativeRpc
            } else {
                ControlTier::ObservedHook
            };
            let read_only = !can_desktop_steer || !device.caps.contains(DeviceCaps::STEER);
            let read_only_reason = if read_only && desktop_screen_locked {
                Some(crate::desktop_bridge::SCREEN_LOCKED_REASON)
            } else {
                None
            };
            let repo_display = app.window_title.clone().unwrap_or_else(|| label.to_string());
            views.insert(
                id,
                View {
                    tier,
                    status: SessionStatus::Idle,
                    descriptor: descriptor(
                        label,
                        &app.runtime,
                        &repo_display,
                        read_only,
                        Some("desktop"),
                        device.caps,
                        read_only_reason,
                    ),
                    text: app.window_title.clone(),
                    holder_proto: 0,
                    source: Source::Mac {
                        key: None,
                        runtime: app.runtime,
                        repo: repo_display,
                        sid: Some(syn_sid),
                    },
                },
            );
        }

        // A hook can block before the first activity record arrives. It still
        // needs a session and an independently verifiable challenge.
        let mut pending = Vec::new();
        tickets.sort_by(|a, b| a.0.cmp(&b.0));
        for (key, t) in tickets {
            let runtime = normalize_runtime_id(&t.runtime);
            let mut matches = views
                .iter()
                .filter(|(_, v)| {
                    matches!(&v.source,
                        Source::Mac { runtime: rt, repo, sid, .. } if rt == &runtime
                            && sid.as_deref() == Some(&t.session_id)
                            && t.repo_key.as_ref().is_none_or(|r| repo == r)
                    )
                })
                .map(|(id, _)| id.clone());
            // An unscoped hook must never select an arbitrary sibling repository.
            let id = match (matches.next(), matches.next()) {
                (Some(id), None) => id,
                _ => ids.mac(
                    &t.session_id,
                    &runtime,
                    t.repo_key.as_deref().unwrap_or_default(),
                    &views,
                )?,
            };
            let status = if t.kind == "question" {
                SessionStatus::WaitingQuestion
            } else {
                SessionStatus::WaitingPermission
            };
            let view = views.entry(id.clone()).or_insert_with(|| View {
                source: Source::Mac {
                    key: None,
                    runtime: runtime.clone(),
                    repo: t.repo_key.clone().unwrap_or_default(),
                    sid: Some(t.session_id.clone()),
                },
                tier: ControlTier::NativeRpc,
                status,
                descriptor: descriptor(
                    &t.agent_label,
                    &runtime,
                    t.repo_key.as_deref().unwrap_or(""),
                    true,
                    None,
                    device.caps,
                    None,
                ),
                text: None,
                holder_proto: 0,
            });
            // Preserve freshness-derived ObservedHook tier on stale/unregistered IDE sessions.
            if !crate::ide_bridge::is_allowed_ide(&runtime) {
                view.tier = ControlTier::NativeRpc;
            }
            view.status = status;
            pending.push((key, id, t));
        }
        Ok(Snapshot {
            views,
            tickets: pending,
            cwds,
        })
    }

    // The hook's canonical JSON digest and Edith's typed operation digest
    // cover different representations. Bind both, plus the particular wait
    // and its deadline. Rebuild this from the locked ticket at dispatch.
    fn operation(t: &LocalPermissionTicket) -> LiveResult<Operation> {
        if remote_control::compute_operation_digest(&t.operation) != t.operation_digest {
            return Err("stale or changed local permission".into());
        }
        let scope = serde_json::to_vec(&(
            &t.local_id,
            &t.native_request_id,
            &t.session_id,
            &t.kind,
            t.created_at_ms,
            t.expires_at_ms,
            &t.operation_digest,
            &t.raw_tool_input,
            t.interactive_answer,
            &t.interactive_question_key,
        ))?;
        let target_path = t
            .raw_tool_input
            .as_ref()
            .and_then(|input| {
                ["file_path", "path", "notebook_path", "url"]
                    .iter()
                    .find_map(|k| input.get(*k).and_then(Value::as_str))
            })
            .filter(|s| !s.trim().is_empty())
            .map(redact_secrets);
        let summary_text = if let Some(cmd) = t.command.as_deref() {
            redact_secrets(cmd)
        } else if let Some(ref tp) = target_path {
            format!("{} ({tp})", t.summary)
        } else {
            redact_secrets(&t.summary)
        };
        Ok(Operation::Native(OperationSpec {
            harness: t.runtime.clone(),
            tool_name: t.tool_name.clone(),
            argv: vec![summary_text],
            cwd: t.cwd.clone(),
            repo: t.repo_key.clone(),
            target_path,
            content_sha256: Some(Sha256::digest(scope).into()),
            env_delta: vec![],
        }))
    }

    impl DeviceTrustStore {
        fn expire_ticket(&mut self, binding: &Binding) {
            let id = &binding.gate.gate_id;
            if self.gates.pending.contains_key(id) {
                self.gates.finish(id, GateState::Expired);
            }
        }

        fn issue_ticket(
            &mut self,
            engine: &LiveSessionEngine,
            device: &DeviceEnrollment,
            ticket: &LocalPermissionTicket,
            action: Operation,
        ) -> LiveResult<proto::DecisionGate> {
            let kind = if ticket.kind == "question" && ticket.interactive_answer {
                GateKind::Question
            } else {
                // Non-interactive gates (including ExitPlanMode) are yes/no approvals.
                GateKind::Permission
            };
            self.gates.issue(
                engine,
                &self.public_keys.0,
                device,
                action,
                kind,
                GateSource::LocalTicket(ticket.expires_at_ms),
            )
        }

        fn resolve_ticket(
            &mut self,
            engine: &mut LiveSessionEngine,
            device: &DeviceEnrollment,
            command_id: [u8; 16],
            decision: &proto::SignedGateDecision,
            ticket: &mut LocalPermissionTicket,
        ) -> LiveResult<()> {
            if ticket.status != "pending" || ticket.expires_at_ms <= now_ms() {
                return Err(proto::GateError::NotPending.into());
            }
            let pending = self
                .gates
                .pending
                .get(&decision.gate_id)
                .ok_or(proto::GateError::NotPending)?;
            if pending.device_id != device.device_id || pending.action != operation(ticket)? {
                return Err(proto::GateError::OperationMismatch.into());
            }
            let mut answer = None;
            let choice = match &decision.decision {
                GateDecision::Approve if ticket.kind == "question" && ticket.interactive_answer => {
                    return Err("interactive question requires a reply".into());
                }
                GateDecision::Approve => "approve",
                GateDecision::Deny => "deny",
                GateDecision::Reply(text)
                    if ticket.kind == "question" && ticket.interactive_answer =>
                {
                    let value = remote_control::sanitize_question_text(text, 1000);
                    if value.trim().is_empty() {
                        return Err("empty answer".into());
                    }
                    answer = Some(value);
                    "approve"
                }
                GateDecision::Reply(text)
                    if ticket.kind == "question"
                        && device.caps.contains(DeviceCaps::STEER)
                        && !text.trim().is_empty() =>
                {
                    "reply"
                }
                GateDecision::Reply(_) => return Err("reply not permitted".into()),
            };
            // Verification consumes the nonce only on a valid signed decision
            // for this exact gate, context, device and retained operation.
            self.gates
                .resolve(engine, &self.public_keys.0, device, decision, false)?;
            self.data.record_receipt((device.device_id, command_id));
            self.data.save(&self.dir)?;
            let now = now_ms();
            if now >= ticket.expires_at_ms || now >= decision.gate_expires_at_ms {
                return Err(proto::GateError::Expired.into());
            }
            // The waiting hook reads this state while holding the same mutex.
            // Never fall through to a cloud request if a local wait disappeared.
            ticket.selected_option_id = answer.as_ref().map(|_| "custom".into());
            ticket.custom_answer_text = answer;
            ticket.steering_note = None;
            ticket.remember_rule = false;
            ticket.decision = Some(choice.into());
            ticket.decided_at_ms = Some(now);
            ticket.status = if choice == "reply" {
                "answered_elsewhere"
            } else {
                "decided"
            }
            .into();
            Ok(())
        }
    }

    impl Session {
        fn steer(
            &self,
            hub: &HubState,
            text: &str,
            command_id_hex: Option<&str>,
        ) -> LiveResult<remote_control::SteerDispatchResult> {
            self.steer_inner(hub, text, command_id_hex, false)
        }

        fn force_steer(
            &self,
            hub: &HubState,
            text: &str,
            command_id_hex: &str,
        ) -> LiveResult<remote_control::SteerDispatchResult> {
            self.steer_inner(hub, text, Some(command_id_hex), true)
        }

        fn steer_inner(
            &self,
            hub: &HubState,
            text: &str,
            command_id_hex: Option<&str>,
            force_immediate: bool,
        ) -> LiveResult<remote_control::SteerDispatchResult> {
            let Source::Mac {
                key: Some(key),
                runtime,
                repo,
                sid: Some(sid),
            } = &self.view.source
            else {
                return Err("no active steering target".into());
            };
            // Revalidate against live state, then release the lock before
            // enqueue_steer_note (which may itself look up the Codex thread).
            if !hub
                .active_sessions
                .lock()
                .map_err(|_| "sessions unavailable")?
                .get(key)
                .is_some_and(|info| {
                    active(info, now_ms())
                        && info.session_id.as_ref() == Some(sid)
                        && &info.repo_key == repo
                        && normalize_runtime_id(&info.runtime) == *runtime
                })
            {
                return Err("steering target changed".into());
            }
            if force_immediate {
                remote_control::force_deliver_queued_steer(
                    hub,
                    Some(runtime),
                    Some(sid),
                    Some(repo),
                    None,
                    text,
                    !self.engine.taint().is_empty(),
                    command_id_hex,
                )
            } else {
                remote_control::enqueue_steer_note_detailed(
                    hub,
                    Some(runtime),
                    Some(sid),
                    Some(repo),
                    None,
                    text,
                    false,
                    !self.engine.taint().is_empty(),
                    command_id_hex,
                )
            }
            .ok_or_else(|| {
                if runtime == "t3-code" {
                    crate::admin::T3_UNAVAILABLE.into()
                } else {
                    "empty steering note".into()
                }
            })
        }
    }

    // A single transport encrypts the batch in send order. Each PTY keeps its
    // own base revision and snapshot/chunk handling in its session engine.
    struct Output<'a> {
        transport: &'a mut proto::Transport,
        device: &'a DeviceEnrollment,
        frames: Vec<Vec<u8>>,
        sent: u64,
    }

    impl Output<'_> {
        fn event(&mut self, engine: &LiveSessionEngine, event: Event) -> LiveResult<()> {
            self.body(engine, MessageBody::Event(event))
        }

        fn body(&mut self, engine: &LiveSessionEngine, body: MessageBody) -> LiveResult<()> {
            let frames = engine.encrypt_sequenced(
                self.transport,
                self.device.display_profile,
                body,
                &mut self.sent,
            )?;
            self.frames.extend(frames);
            Ok(())
        }

        /// Style overlays go only to RichMobile viewers, never to e-paper.
        fn styles(&mut self, engine: &LiveSessionEngine, frame: &TerminalFrame) -> LiveResult<()> {
            if self.device.display_profile != DisplayProfile::RichMobile
                || !self.device.caps.contains(DeviceCaps::VIEW)
            {
                return Ok(());
            }
            for body in style_bodies(frame.patch.rev, &frame.style, frame.patch.base_rev.is_none()) {
                self.body(engine, body)?;
            }
            Ok(())
        }
    }

    fn catalog_eligible(device: &DeviceEnrollment) -> bool {
        device.display_profile == DisplayProfile::RichMobile
            && device.caps.contains(DeviceCaps::VIEW | DeviceCaps::SPAWN)
    }

    /// Process-wide gate serializing remote session count checks with holder launch
    /// so concurrent `Spawn` commands cannot exceed `MAX_TOTAL_SESSIONS` / `MAX_REMOTE_SESSIONS`.
    static SPAWN_GATE: Mutex<()> = Mutex::new(());

    /// Preflight capacity check under the shared `SPAWN_GATE`.
    pub(crate) fn check_spawn_capacity_gated(data_dir: &Path) -> Result<(), SpawnError> {
        let _gate = SPAWN_GATE.lock().unwrap_or_else(|e| e.into_inner());
        let live = discover_live_pty_sessions(data_dir);
        if live.len() >= host_catalog::MAX_TOTAL_SESSIONS
            || live.iter().filter(|m| m.spawned_by.is_some()).count()
                >= host_catalog::MAX_REMOTE_SESSIONS
        {
            return Err(SpawnError::LimitReached);
        }
        Ok(())
    }

    /// Atomically check capacity and launch a detached remote PTY holder under `SPAWN_GATE`.
    pub(crate) fn spawn_remote_holder_gated(
        data_dir: &Path,
        plan: &SpawnPlan,
        device_id: &DeviceId,
    ) -> Result<String, SpawnError> {
        let _gate = SPAWN_GATE.lock().unwrap_or_else(|e| e.into_inner());
        let live = discover_live_pty_sessions(data_dir);
        if live.len() >= host_catalog::MAX_TOTAL_SESSIONS
            || live.iter().filter(|m| m.spawned_by.is_some()).count()
                >= host_catalog::MAX_REMOTE_SESSIONS
        {
            return Err(SpawnError::LimitReached);
        }
        launch_remote_holder(data_dir, plan, device_id).map_err(|_| SpawnError::SpawnFailed)
    }

    /// Production launcher: a detached `__pty-holder` running the vetted
    /// absolute binary in the canonical cwd. No shell, no inherited loader or
    /// interpreter hooks, and never `~/.edith/bin` on PATH.
    pub(crate) fn launch_remote_holder(
        data_dir: &Path,
        plan: &SpawnPlan,
        device_id: &DeviceId,
    ) -> LiveResult<String> {
        let home = host_catalog::home_dir().ok_or("HOME is not set")?;
        let id = random_id();
        let mut holder = Command::new(std::env::current_exe()?);
        holder
            .args([
                "__pty-holder",
                &id,
                "--origin",
                "remote",
                "--spawned-by",
                &hex::encode(device_id),
                "--",
            ])
            .arg(&plan.binary)
            .current_dir(&plan.cwd)
            .env("EDITH_WRAPPED", "1")
            .env("EDITH_SESSION_ID", &id)
            .env("PATH", host_catalog::sanitized_path(&home, &plan.binary));
        for (key, _) in std::env::vars_os() {
            if let Some(key) = key.to_str()
                && key != "PATH"
                && is_dangerous_env_key(key)
            {
                holder.env_remove(key);
            }
        }
        let (mut child, _) = spawn_detached_holder(data_dir, &id, holder)?;
        // Reap the detached holder when it eventually exits so `engramd` never
        // accumulates zombie children across remote spawns.
        let _ = std::thread::Builder::new()
            .name("edith-holder-reap".into())
            .spawn(move || {
                let _ = child.wait();
            });
        Ok(id)
    }

    impl HubMux {
        pub(crate) fn new(hub: Arc<HubState>, expected_device: Option<DeviceId>) -> Self {
            Self::with_launcher(hub, expected_device, Arc::new(launch_remote_holder))
        }

        pub(crate) fn with_launcher(
            hub: Arc<HubState>,
            expected_device: Option<DeviceId>,
            spawn_launcher: SpawnLauncher,
        ) -> Self {
            let epoch = OsRng.next_u64();
            let mut ids = WireIds::default();
            // No provider session can ever be assigned the host channel id.
            ids.owners.insert(HOST_SESSION_ID.into(), None);
            let mut host = LiveSessionEngine::new(
                HOST_SESSION_ID.into(),
                Adapter::Hub(ControlTier::NativeRpc),
            )
            .expect("valid host channel id");
            host.epoch = epoch;
            Self {
                hub,
                expected_device,
                epoch,
                sent: 0,
                sessions: HashMap::new(),
                ids,
                gates: HashMap::new(),
                last_scan: None,
                exited: HashMap::new(),
                host,
                last_caps: None,
                catalog_hash: None,
                catalog_checked: None,
                home: host_catalog::home_dir(),
                spawn_launcher,
                transcript_watcher: crate::transcript_watch::TranscriptWatcher::new(),
                sent_surfaces: HashMap::new(),
                ide_transcript_cursors: HashMap::new(),
                desktop_transcript_cursors: HashMap::new(),
                sent_activity: HashMap::new(),
                pty_feed: HashMap::new(),
                emitted_steer_failures: HashSet::new(),
                emitted_handoff_notices: HashSet::new(),
            }
        }

        #[cfg(test)]
        pub(crate) fn set_home(&mut self, home: PathBuf) {
            self.home = Some(home);
        }

        #[cfg(test)]
        pub(crate) fn session_tier(&self, id: &str) -> Option<ControlTier> {
            self.sessions.get(id).map(|s| s.engine.tier())
        }

        /// Emit the host catalog on `edith-host` when it is new, changed
        /// (checked at most every 5 s) or explicitly requested.
        /// For `RichMobile + VIEW` devices without `SPAWN`, emits a stripped
        /// catalog carrying only `caps` (empty `agents`/`repos`) so live cap
        /// revocations propagate even when zero sessions are active.
        fn strip_uptime_sec(record: &str) -> String {
            let Some(pos) = record.find("\"uptimeSec\":") else {
                return record.to_owned();
            };
            let after = &record[pos + "\"uptimeSec\":".len()..];
            let digits = after
                .bytes()
                .take_while(|b| b.is_ascii_digit())
                .count();
            let mut out = String::with_capacity(record.len());
            out.push_str(&record[..pos + "\"uptimeSec\":".len()]);
            out.push('0');
            out.push_str(&after[digits..]);
            out
        }

        fn emit_catalog(
            &mut self,
            output: &mut Output<'_>,
            cwds: &[(String, i64)],
            force: bool,
        ) -> LiveResult<()> {
            if output.device.display_profile != DisplayProfile::RichMobile
                || !output.device.caps.contains(DeviceCaps::VIEW)
            {
                self.catalog_hash = None;
                return Ok(());
            }
            if !force
                && self
                    .catalog_checked
                    .is_some_and(|t| t.elapsed() < Duration::from_secs(5))
            {
                return Ok(());
            }
            self.catalog_checked = Some(Instant::now());
            if !catalog_eligible(output.device) {
                let record = host_catalog::catalog_record(
                    &crate::admin::friendly_computer_name(),
                    output.device.caps.bits(),
                    &[],
                    Vec::new(),
                    proto::MAX_RICH_FRAME_BYTES - 512,
                );
                let hash: [u8; 32] = Sha256::digest(record.as_bytes()).into();
                if force || self.catalog_hash != Some(hash) {
                    output.event(&self.host, Event::Output(OutputPayload::Text(record)))?;
                    self.catalog_hash = Some(hash);
                }
                return Ok(());
            }
            let Some(home) = self.home.clone() else {
                return Ok(());
            };
            let data_dir = &self.hub.data_dir;
            for (cwd, ms) in cwds {
                if let Some(path) = host_catalog::check_repo_dir(Path::new(cwd), &home, data_dir) {
                    let _ = host_catalog::touch_repo(data_dir, &path, *ms);
                }
            }
            let repos = host_catalog::collect_repos(&home, data_dir, cwds.iter().cloned());
            let agents = host_catalog::catalog_agents(&home);
            let record = host_catalog::catalog_record(
                &crate::admin::friendly_computer_name(),
                output.device.caps.bits(),
                &agents,
                repos,
                proto::MAX_RICH_FRAME_BYTES - 512,
            );
            let stable_for_hash = Self::strip_uptime_sec(&record);
            let hash: [u8; 32] = Sha256::digest(stable_for_hash.as_bytes()).into();
            if force || self.catalog_hash != Some(hash) {
                output.event(&self.host, Event::Output(OutputPayload::Text(record)))?;
                self.catalog_hash = Some(hash);
            }
            Ok(())
        }

        fn repo_candidates(&self) -> Vec<(String, i64)> {
            let mut cwds: Vec<(String, i64)> = self
                .hub
                .active_sessions
                .lock()
                .map(|m| m.values().map(|s| (s.cwd.clone(), s.last_seen_ms)).collect())
                .unwrap_or_default();
            cwds.extend(
                discover_live_pty_sessions(&self.hub.data_dir)
                    .into_iter()
                    .map(|m| (m.cwd, m.started_at_ms)),
            );
            cwds
        }

        /// Plan, cap-check under `SPAWN_GATE`, and launch. Caller has already
        /// validated `validate_spawn_shape` and acquired `SPAWN_LIMITER`.
        fn run_spawn(
            &mut self,
            device: &DeviceEnrollment,
            op: &OperationSpec,
        ) -> Result<(String, SpawnPlan), SpawnError> {
            let home = self.home.clone().ok_or(SpawnError::SpawnFailed)?;
            let data_dir = self.hub.data_dir.clone();
            let repos: Vec<_> =
                host_catalog::collect_repos(&home, &data_dir, self.repo_candidates())
                    .into_iter()
                    .map(|r| host_catalog::RepoEntry {
                        path: r.path,
                        last_active_ms: r.last_active_ms,
                    })
                    .collect();
            let plan = host_catalog::plan_remote_spawn(
                op,
                &host_catalog::SpawnContext::new(&home, &data_dir, &repos),
            )?;
            let session = {
                let _gate = SPAWN_GATE.lock().unwrap_or_else(|e| e.into_inner());
                let live = discover_live_pty_sessions(&data_dir);
                if live.len() >= host_catalog::MAX_TOTAL_SESSIONS
                    || live.iter().filter(|m| m.spawned_by.is_some()).count()
                        >= host_catalog::MAX_REMOTE_SESSIONS
                {
                    return Err(SpawnError::LimitReached);
                }
                (self.spawn_launcher)(&data_dir, &plan, &device.device_id)
                    .map_err(|_| SpawnError::SpawnFailed)?
            };
            let _ = host_catalog::touch_repo(&data_dir, &plan.cwd, now_ms());
            // Surface the new PTY on the next update without a full re-sync.
            self.last_scan = self
                .last_scan
                .and_then(|t| t.checked_sub(POLL))
                .or(self.last_scan);
            self.catalog_checked = None;
            Ok((session, plan))
        }

        /// Commands addressed to the reserved `edith-host` channel.
        fn host_command(
            &mut self,
            store: &mut DeviceTrustStore,
            lock: File,
            device: &DeviceEnrollment,
            transport: &mut proto::Transport,
            seq: u64,
            body: MessageBody,
        ) -> LiveResult<Vec<Vec<u8>>> {
            let id = device.device_id;
            let mut output = Output {
                transport,
                device,
                frames: Vec::new(),
                sent: self.sent,
            };
            match body {
                MessageBody::Control(ControlCmd::Spawn {
                    command_id,
                    operation,
                }) => {
                    // A duplicate gets no result record: no replay oracle.
                    if store.data.receipts.contains(&(id, command_id))
                        || !self.host.record_command(Some(id), command_id)
                    {
                        return Err("duplicate host command".into());
                    }
                    let result = if !catalog_eligible(device) {
                        drop(lock);
                        Err(SpawnError::NotPermitted)
                    } else if let Err(err) = host_catalog::validate_spawn_shape(&operation) {
                        drop(lock);
                        Err(err)
                    } else if !host_catalog::SPAWN_LIMITER.try_acquire(id) {
                        drop(lock);
                        Err(SpawnError::RateLimited)
                    } else {
                        // Persist the receipt BEFORE anything can run.
                        store.data.record_receipt((id, command_id));
                        store.data.save(&store.dir)?;
                        drop(lock);
                        self.run_spawn(device, &operation)
                    };
                    let (agent, repo_id, session) = match &result {
                        Ok((session, plan)) => (
                            Some(plan.agent.id),
                            plan.repo_id.as_deref(),
                            Some(session.as_str()),
                        ),
                        Err(_) => (
                            host_catalog::spawn_agent(&operation.harness).map(|a| a.id),
                            None,
                            None,
                        ),
                    };
                    host_catalog::audit(
                        &self.hub.data_dir,
                        &id,
                        agent,
                        repo_id,
                        session,
                        result.as_ref().map(|_| "ok").unwrap_or_else(|e| e.code()),
                    );
                    let record = host_catalog::spawn_result_record(
                        &command_id,
                        result.as_ref().map(|(s, _)| s.as_str()).map_err(|e| *e),
                    );
                    output.body(&self.host, MessageBody::Ack { seq })?;
                    output.event(&self.host, Event::Output(OutputPayload::Text(record)))?;
                }
                MessageBody::Control(ControlCmd::RequestSnapshot { command_id }) => {
                    if !device.caps.contains(DeviceCaps::VIEW)
                        || !self.host.record_command(Some(id), command_id)
                    {
                        return Err("host snapshot not permitted".into());
                    }
                    drop(lock);
                    output.body(&self.host, MessageBody::Ack { seq })?;
                    let cwds = self.repo_candidates();
                    self.emit_catalog(&mut output, &cwds, true)?;
                }
                _ => return Err("unsupported host command".into()),
            }
            self.sent = output.sent;
            Ok(output.frames)
        }

        fn external_decision(&self, key: &str, binding: &Binding) -> Option<GateDecision> {
            let tickets = self.hub.pending_permissions.lock().ok()?;
            let ticket = tickets.get(key)?;
            if !matches!(ticket.status.as_str(), "decided" | "returned")
                || proto::compute_operation_digest(&operation(ticket).ok()?.spec())
                    != binding.gate.operation_digest
            {
                return None;
            }
            match ticket.decision.as_deref()? {
                "approve" if ticket.interactive_answer => {
                    if let Some(text) = ticket.custom_answer_text.clone() {
                        Some(GateDecision::Reply(text))
                    } else if let Some(opt_id) = ticket.selected_option_id.as_deref() {
                        let label = ticket
                            .native_options
                            .iter()
                            .find(|o| o.id == opt_id)
                            .map(|o| o.label.clone())
                            .unwrap_or_else(|| opt_id.to_string());
                        Some(GateDecision::Reply(label))
                    } else {
                        Some(GateDecision::Approve)
                    }
                }
                "approve" => Some(GateDecision::Approve),
                "deny" => Some(GateDecision::Deny),
                _ => None,
            }
        }

        /// Emit async `claude --resume` steer failure notices ONLY to `RichMobile`
        /// peers with `DeviceCaps::VIEW`. Never emitted or drained for `Epaper296x128`.
        fn emit_steer_failures(&mut self, output: &mut Output<'_>) {
            if output.device.display_profile != DisplayProfile::RichMobile
                || !output.device.caps.contains(DeviceCaps::VIEW)
            {
                return;
            }
            let mut active_keys: HashSet<String> = HashSet::new();
            for (wire_id, session) in &self.sessions {
                active_keys.insert(wire_id.clone());
                if let Source::Mac { key, sid, .. } = &session.view.source {
                    if let Some(k) = key {
                        active_keys.insert(k.clone());
                    }
                    if let Some(s) = sid {
                        active_keys.insert(s.clone());
                    }
                }
            }
            let notices = remote_control::peek_steer_failures_matching(&active_keys);
            for notice in notices {
                let dedup_key = format!("{}::{}", notice.session_id, notice.command_id_hex);
                if self.emitted_steer_failures.contains(&dedup_key) {
                    continue;
                }
                let target = self.sessions.iter().find(|(wire_id, session)| {
                    match &session.view.source {
                        Source::Mac { key, sid, repo, .. } => {
                            let repo_ok = notice
                                .repo_key
                                .as_deref()
                                .map(|rk| rk == repo.as_str())
                                .unwrap_or(true);
                            repo_ok
                                && (sid.as_deref() == Some(notice.session_id.as_str())
                                    || key.as_deref() == Some(notice.session_id.as_str())
                                    || wire_id.as_str() == notice.session_id.as_str())
                        }
                        _ => wire_id.as_str() == notice.session_id.as_str(),
                    }
                });
                if let Some((_wire_id, session)) = target {
                    let batch = proto::TranscriptBatch {
                        cursor: 0,
                        entries: vec![proto::TranscriptEntry {
                            id: format!("steer-fail-{}", notice.command_id_hex),
                            role: proto::TranscriptRole::System,
                            title: None,
                            body: notice.message,
                            is_error: true,
                            timestamp_ms: now_ms(),
                        }],
                    };
                    if output
                        .body(
                            &session.engine,
                            MessageBody::Transcript(proto::TranscriptExt::Batch(batch)),
                        )
                        .is_ok()
                    {
                        if self.emitted_steer_failures.len() >= 256 {
                            self.emitted_steer_failures.clear();
                        }
                        self.emitted_steer_failures.insert(dedup_key);
                    }
                }
            }
        }

        /// Emit handoff status notices ONLY to `RichMobile` peers with `DeviceCaps::VIEW`.
        /// Never emitted to `Epaper296x128`.
        fn emit_handoff_notices(&mut self, output: &mut Output<'_>) {
            if output.device.display_profile != DisplayProfile::RichMobile
                || !output.device.caps.contains(DeviceCaps::VIEW)
            {
                return;
            }
            let mut active_keys: HashSet<String> = HashSet::new();
            for (wire_id, session) in &self.sessions {
                active_keys.insert(wire_id.clone());
                if let Source::Mac { key, sid, .. } = &session.view.source {
                    if let Some(k) = key {
                        active_keys.insert(k.clone());
                    }
                    if let Some(s) = sid {
                        active_keys.insert(s.clone());
                    }
                }
            }
            for notice in remote_control::peek_handoff_notices_matching(&active_keys) {
                let dedup_key = format!("{}::{}", notice.session_id, notice.notice_id);
                if self.emitted_handoff_notices.contains(&dedup_key) {
                    continue;
                }
                let target = self.sessions.iter().find(|(wire_id, session)| {
                    match &session.view.source {
                        Source::Mac { key, sid, .. } => {
                            sid.as_deref() == Some(notice.session_id.as_str())
                                || key.as_deref() == Some(notice.session_id.as_str())
                                || wire_id.as_str() == notice.session_id.as_str()
                        }
                        _ => wire_id.as_str() == notice.session_id.as_str(),
                    }
                });
                if let Some((_wire_id, session)) = target {
                    let batch = proto::TranscriptBatch {
                        cursor: 0,
                        entries: vec![proto::TranscriptEntry {
                            id: format!("handoff-{}", notice.notice_id),
                            role: proto::TranscriptRole::System,
                            title: None,
                            body: notice.message,
                            is_error: notice.is_error,
                            timestamp_ms: now_ms(),
                        }],
                    };
                    if output
                        .body(
                            &session.engine,
                            MessageBody::Transcript(proto::TranscriptExt::Batch(batch)),
                        )
                        .is_ok()
                    {
                        if self.emitted_handoff_notices.len() >= 256 {
                            self.emitted_handoff_notices.clear();
                        }
                        self.emitted_handoff_notices.insert(dedup_key);
                    }
                }
            }
        }

        fn emit_transcripts(
            &mut self,
            output: &mut Output<'_>,
            fresh: bool,
            new_ids: &HashSet<String>,
        ) {
            if output.device.display_profile != DisplayProfile::RichMobile
                || !output.device.caps.contains(DeviceCaps::VIEW)
            {
                return;
            }
            let active_ids: HashSet<String> = self.sessions.keys().cloned().collect();
            self.transcript_watcher.retain_sessions(&active_ids);
            if fresh {
                // Reconnects clear client session state; replay IDE & desktop transcripts from seq 0.
                self.ide_transcript_cursors.clear();
                self.desktop_transcript_cursors.clear();
                self.sent_activity.clear();
            } else {
                self.ide_transcript_cursors
                    .retain(|k, _| active_ids.contains(k));
                self.desktop_transcript_cursors
                    .retain(|k, _| active_ids.contains(k));
                self.sent_activity.retain(|k, _| active_ids.contains(k));
            }
            self.pty_feed.retain(|k, _| active_ids.contains(k));
            let home = self.home.clone();
            for (id, session) in &self.sessions {
                let Source::Mac {
                    runtime,
                    repo,
                    sid: Some(sid),
                    ..
                } = &session.view.source
                else {
                    continue;
                };
                let mut synth_entries = Vec::new();
                if let Some(ref home) = home {
                    let initial = fresh || new_ids.contains(id);
                    let batches =
                        self.transcript_watcher
                            .poll(home, id, runtime, repo, sid, initial);
                    for batch in batches {
                        synth_entries.extend(batch.entries.iter().cloned());
                        let _ = output.body(
                            &session.engine,
                            MessageBody::Transcript(proto::TranscriptExt::Batch(batch)),
                        );
                    }
                }
                if crate::ide_bridge::is_allowed_ide(runtime) {
                    let prev_cursor = self.ide_transcript_cursors.get(id).copied().unwrap_or(0);
                    let (new_cursor, ide_entries) = crate::ide_bridge::global_ide_bridge()
                        .lock()
                        .map(|s| s.transcripts_after(sid, prev_cursor))
                        .unwrap_or((prev_cursor, Vec::new()));
                    if !ide_entries.is_empty() {
                        self.ide_transcript_cursors.insert(id.clone(), new_cursor);
                        synth_entries.extend(ide_entries.iter().cloned());
                        for batch in crate::transcript_watch::split_into_batches(
                            new_cursor,
                            ide_entries,
                        ) {
                            let _ = output.body(
                                &session.engine,
                                MessageBody::Transcript(proto::TranscriptExt::Batch(batch)),
                            );
                        }
                    }
                }
                let is_synthetic_desktop = repo.starts_with("desktop::") || sid.starts_with("desktop-");
                if is_synthetic_desktop && crate::desktop_bridge::is_allowed_desktop_runtime(runtime) {
                    let prev_cursor = self
                        .desktop_transcript_cursors
                        .get(id)
                        .copied()
                        .unwrap_or(0);
                    let now_ts = now_ms();
                    let (new_cursor, desk_entries) = crate::desktop_bridge::global_desktop_bridge()
                        .lock()
                        .map(|s| s.transcripts_after(runtime, prev_cursor, now_ts))
                        .unwrap_or((prev_cursor, Vec::new()));
                    if !desk_entries.is_empty() {
                        self.desktop_transcript_cursors
                            .insert(id.clone(), new_cursor);
                        synth_entries.extend(desk_entries.iter().cloned());
                        for batch in crate::transcript_watch::split_into_batches(
                            new_cursor,
                            desk_entries,
                        ) {
                            let _ = output.body(
                                &session.engine,
                                MessageBody::Transcript(proto::TranscriptExt::Batch(batch)),
                            );
                        }
                    }
                }
                if !synth_entries.is_empty()
                    && let Ok(mut store) = crate::surface::global_surface_store().lock()
                {
                    store.ingest_transcript_entries(id, &synth_entries, now_ms());
                }
            }
        }

        /// Compute and emit `\u{1e}edith-activity:{json}` control records whenever a session's
        /// live activity phase, detail, tool, or latest feed snippet changes.
        /// Also publishes into `super_agent::global_live_activity()` for `/admin/overview`.
        fn emit_live_activity(&mut self, output: &mut Output<'_>, fresh: bool) {
            if output.device.display_profile != DisplayProfile::RichMobile
                || !output.device.caps.contains(DeviceCaps::VIEW)
            {
                return;
            }
            let now = now_ms();
            let desk_apps: HashMap<String, crate::desktop_bridge::DesktopAppInfo> =
                crate::desktop_bridge::global_desktop_bridge()
                    .lock()
                    .map(|s| {
                        s.running_apps(now)
                            .into_iter()
                            .map(|a| (a.runtime.clone(), a))
                            .collect()
                    })
                    .unwrap_or_default();

            let active_terminals: HashMap<String, crate::hub::TerminalFocusContext> = self
                .hub
                .active_sessions
                .lock()
                .map(|g| {
                    g.iter()
                        .filter_map(|(k, info)| info.terminal.clone().map(|t| (k.clone(), t)))
                        .collect()
                })
                .unwrap_or_default();

            for (id, session) in &self.sessions {
                let (runtime, repo, sid_opt, mac_key_opt) = match &session.view.source {
                    Source::Mac {
                        key,
                        runtime,
                        repo,
                        sid,
                    } => (runtime.clone(), repo.clone(), sid.clone(), key.clone()),
                    Source::Pty { .. } => {
                        let clean_repo = session
                            .view
                            .descriptor
                            .strip_prefix("\u{1e}edith-session:")
                            .and_then(|raw| serde_json::from_str::<Value>(raw).ok())
                            .and_then(|v| {
                                v.get("repo")
                                    .and_then(Value::as_str)
                                    .map(str::trim)
                                    .filter(|s| !s.is_empty())
                                    .map(str::to_string)
                            })
                            .unwrap_or_else(|| "terminal".to_string());
                        ("pty".to_string(), clean_repo, None, None)
                    }
                };
                let recent_entries = self.transcript_watcher.recent_entries(id, 8);
                let mut feed: Vec<crate::super_agent::LiveFeedLine> = Vec::new();
                let mut phase = match session.view.status {
                    SessionStatus::WaitingPermission | SessionStatus::WaitingQuestion => {
                        "waiting".to_string()
                    }
                    SessionStatus::Running => "thinking".to_string(),
                    SessionStatus::Error => "idle".to_string(),
                    SessionStatus::Exited => "idle".to_string(),
                    SessionStatus::Idle => "idle".to_string(),
                };
                let mut detail: Option<String> = None;
                let mut tool: Option<String> = None;
                let mut since_ms = now;

                let is_synthetic_desktop = repo.starts_with("desktop::")
                    || sid_opt.as_deref().is_some_and(|s| s.starts_with("desktop-"));
                if is_synthetic_desktop && let Some(app) = desk_apps.get(&runtime) {
                    if let Some(ref p) = app.activity_phase {
                        if app.is_generating || p == "waiting" {
                            phase = p.clone();
                        }
                    } else if app.is_generating {
                        phase = "generating".to_string();
                    }
                    if let Some(ref d) = app.activity_detail {
                        detail = Some(crate::super_agent::sanitize_activity_text(
                            d,
                            crate::super_agent::MAX_ACTIVITY_DETAIL_BYTES,
                        ));
                    }
                    for line in &app.feed_lines {
                        let text = crate::super_agent::sanitize_activity_text(
                            line,
                            crate::super_agent::MAX_ACTIVITY_FEED_TEXT_BYTES,
                        );
                        if !text.is_empty() && !crate::super_agent::is_trivial_feed_text(&text) {
                            feed.push(crate::super_agent::LiveFeedLine {
                                role: "assistant".to_string(),
                                title: Some(crate::desktop_bridge::desktop_runtime_label(&runtime).to_string()),
                                text,
                                timestamp_ms: now,
                            });
                        }
                    }
                }

                if feed.is_empty() && !recent_entries.is_empty() {
                    let start = recent_entries
                        .len()
                        .saturating_sub(crate::super_agent::MAX_ACTIVITY_FEED_LINES);
                    for entry in recent_entries.iter().skip(start) {
                        let role = match entry.role {
                            proto::TranscriptRole::User => "user",
                            proto::TranscriptRole::Assistant => "assistant",
                            proto::TranscriptRole::ToolUse => "tool_use",
                            proto::TranscriptRole::ToolResult => "tool_result",
                            proto::TranscriptRole::Thinking => "thinking",
                            proto::TranscriptRole::Diff => "diff",
                            proto::TranscriptRole::System => "system",
                        };
                        let raw = if !entry.body.trim().is_empty() {
                            entry.body.as_str()
                        } else {
                            entry.title.as_deref().unwrap_or("")
                        };
                        let text = crate::super_agent::sanitize_activity_text(
                            raw,
                            crate::super_agent::MAX_ACTIVITY_FEED_TEXT_BYTES,
                        );
                        if !text.is_empty() && !crate::super_agent::is_trivial_feed_text(&text) {
                            feed.push(crate::super_agent::LiveFeedLine {
                                role: role.to_string(),
                                title: entry.title.clone(),
                                text,
                                timestamp_ms: entry.timestamp_ms,
                            });
                        }
                    }
                    if let Some(last) = recent_entries.last() {
                        since_ms = last.timestamp_ms.max(0);
                        match last.role {
                            proto::TranscriptRole::ToolUse => {
                                phase = "running_tool".to_string();
                                tool = last.title.clone();
                                detail = Some(
                                    last.title
                                        .clone()
                                        .map(|t| format!("Running {t}"))
                                        .unwrap_or_else(|| "Running tool…".to_string()),
                                );
                            }
                            proto::TranscriptRole::Thinking => {
                                if session.view.status == SessionStatus::Running {
                                    phase = "thinking".to_string();
                                    detail = Some("Thinking…".to_string());
                                }
                            }
                            proto::TranscriptRole::Assistant => {
                                let clean = crate::super_agent::sanitize_activity_text(
                                    &last.body,
                                    crate::super_agent::MAX_ACTIVITY_DETAIL_BYTES,
                                );
                                if !clean.is_empty() {
                                    if session.view.status == SessionStatus::Running {
                                        phase = "responding".to_string();
                                    }
                                    detail = Some(clean);
                                }
                            }
                            proto::TranscriptRole::ToolResult => {
                                if session.view.status == SessionStatus::Running {
                                    phase = "thinking".to_string();
                                    detail = Some("Analyzing tool output…".to_string());
                                }
                            }
                            _ => {}
                        }
                    }
                }

                let pty_tail: Vec<String> = if matches!(session.view.source, Source::Pty { .. }) {
                    self.pty_feed
                        .get(id)
                        .map(|(lines, _)| lines.iter().cloned().collect())
                        .unwrap_or_default()
                } else {
                    Vec::new()
                };

                if feed.is_empty()
                    && matches!(session.view.source, Source::Pty { .. })
                    && let Some((lines, last_ts)) = self.pty_feed.get(id)
                    && !lines.is_empty()
                {
                    since_ms = (*last_ts).max(0);
                    let skip = lines
                        .len()
                        .saturating_sub(crate::super_agent::MAX_ACTIVITY_FEED_LINES);
                    for line in lines.iter().skip(skip) {
                        feed.push(crate::super_agent::LiveFeedLine {
                            role: "tool_result".to_string(),
                            title: Some("Terminal".to_string()),
                            text: line.clone(),
                            timestamp_ms: *last_ts,
                        });
                    }
                    if session.view.status == SessionStatus::Running {
                        phase = if now.saturating_sub(*last_ts) < 5_000 {
                            "responding".to_string()
                        } else {
                            "thinking".to_string()
                        };
                    }
                    if let Some(last) = lines.back() {
                        detail = Some(crate::super_agent::sanitize_activity_text(
                            last,
                            crate::super_agent::MAX_ACTIVITY_DETAIL_BYTES,
                        ));
                    }
                }

                if detail.is_none()
                    && matches!(phase.as_str(), "thinking" | "generating" | "running_tool" | "responding")
                {
                    detail = Some(match phase.as_str() {
                        "running_tool" => "Running tool…".to_string(),
                        "generating" => "Generating…".to_string(),
                        "responding" => "Responding…".to_string(),
                        _ => "Thinking…".to_string(),
                    });
                }

                let latest_feed = feed.last().map(|f| f.text.clone());
                let repo_key = if repo.starts_with('/') {
                    crate::handoff::canonical_repo_key(Path::new(&repo))
                } else {
                    repo.clone()
                };
                let store_key = format!(
                    "{runtime}::{repo_key}::{}",
                    sid_opt.as_deref().unwrap_or(id.as_str())
                );
                let mac_focused = {
                    let term_ref = mac_key_opt.as_deref().and_then(|k| active_terminals.get(k));
                    crate::desktop_bridge::with_desktop_bridge(|db| {
                        db.is_agent_focused(&runtime, None, Some(repo.as_str()), term_ref, now)
                    })
                };
                let mut snapshot = crate::super_agent::LiveActivitySnapshot {
                    phase,
                    detail,
                    tool,
                    since_ms,
                    latest_feed,
                    mac_focused,
                };

                if let Ok(mut store) = crate::super_agent::global_live_activity().lock() {
                    if let Some(prev) = store.lookup(&runtime, &repo_key, sid_opt.as_deref())
                        && prev.snapshot.phase == snapshot.phase
                        && prev.snapshot.since_ms > 0
                    {
                        snapshot.since_ms = prev.snapshot.since_ms;
                    }
                    store.record_with_pty_tail(
                        store_key,
                        runtime.clone(),
                        repo_key,
                        sid_opt.clone(),
                        snapshot.clone(),
                        feed,
                        pty_tail,
                        now,
                    );
                }

                // Change detection excludes `since_ms` so idle/desktop sessions never spam 2 frames/s.
                let fingerprint = serde_json::to_string(&json!({
                    "phase": snapshot.phase,
                    "detail": snapshot.detail,
                    "tool": snapshot.tool,
                    "latestFeed": snapshot.latest_feed,
                    "macFocused": snapshot.mac_focused,
                }))
                .unwrap_or_default();
                let changed =
                    fresh || self.sent_activity.get(id).map(String::as_str) != Some(&fingerprint);
                if changed && !fingerprint.is_empty() {
                    self.sent_activity.insert(id.clone(), fingerprint);
                    let encoded = serde_json::to_string(&snapshot).unwrap_or_default();
                    if !encoded.is_empty() {
                        let _ = output.event(
                            &session.engine,
                            Event::Output(OutputPayload::Text(format!(
                                "\u{1e}edith-activity:{encoded}"
                            ))),
                        );
                    }
                }
            }
            if let Ok(mut store) = crate::super_agent::global_live_activity().lock() {
                store.prune_stale(now, 15 * 60_000);
            }
        }

        /// Emit ephemeral visual surfaces (`MessageBody::Surface`, tag 10) ONLY
        /// to `RichMobile` peers with `DeviceCaps::VIEW`. Never emitted to `Epaper296x128`.
        fn emit_surfaces(&mut self, output: &mut Output<'_>, fresh: bool) {
            if output.device.display_profile != DisplayProfile::RichMobile
                || !output.device.caps.contains(DeviceCaps::VIEW)
            {
                self.sent_surfaces.clear();
                return;
            }
            if fresh {
                self.sent_surfaces.clear();
            }
            let mut active_keys: HashSet<(String, String)> = HashSet::new();
            // Count raw provider sids across active sessions so a bare `sid` lookup
            // is only allowed when strictly unique (never leaking across repos).
            let mut sid_counts: HashMap<String, usize> = HashMap::new();
            for session in self.sessions.values() {
                if let Source::Mac { sid: Some(sid), .. } = &session.view.source {
                    *sid_counts.entry(sid.clone()).or_insert(0) += 1;
                }
            }
            for (wire_id, session) in &self.sessions {
                let provider_sid = match &session.view.source {
                    Source::Mac { sid: Some(sid), .. }
                        if sid_counts.get(sid).copied().unwrap_or(0) == 1 =>
                    {
                        Some(sid.as_str())
                    }
                    _ => None,
                };
                let docs = crate::surface::global_surface_store()
                    .lock()
                    .map(|s| s.snapshot_merged(wire_id, provider_sid).docs)
                    .unwrap_or_default();
                for doc in docs {
                    let key = (wire_id.clone(), doc.surface_id.clone());
                    active_keys.insert(key.clone());
                }
            }
            // Emit dismissals BEFORE updates so a 16-surface cap never evicts a live card.
            let removed: Vec<(String, String)> = self
                .sent_surfaces
                .keys()
                .filter(|k| !active_keys.contains(*k))
                .cloned()
                .collect();
            for (wire_id, surface_id) in removed {
                self.sent_surfaces
                    .remove(&(wire_id.clone(), surface_id.clone()));
                if let Some(session) = self.sessions.get(&wire_id) {
                    let _ = output.body(
                        &session.engine,
                        MessageBody::Surface(proto::SurfaceExt::Dismiss { surface_id }),
                    );
                }
            }
            for (wire_id, session) in &self.sessions {
                let provider_sid = match &session.view.source {
                    Source::Mac { sid: Some(sid), .. }
                        if sid_counts.get(sid).copied().unwrap_or(0) == 1 =>
                    {
                        Some(sid.as_str())
                    }
                    _ => None,
                };
                let docs = crate::surface::global_surface_store()
                    .lock()
                    .map(|s| s.snapshot_merged(wire_id, provider_sid).docs)
                    .unwrap_or_default();
                for doc in docs {
                    let key = (wire_id.clone(), doc.surface_id.clone());
                    if self.sent_surfaces.get(&key) != Some(&doc.rev) {
                        let rev = doc.rev;
                        if output
                            .body(
                                &session.engine,
                                MessageBody::Surface(proto::SurfaceExt::Update(doc)),
                            )
                            .is_ok()
                        {
                            self.sent_surfaces.insert(key, rev);
                        }
                    }
                }
            }
        }

        fn scan(
            &mut self,
            store: &mut DeviceTrustStore,
            output: &mut Output<'_>,
            mut snapshot: Snapshot,
            caps_changed: bool,
        ) -> LiveResult<()> {
            self.exited.retain(|id, started| {
                if snapshot
                    .views
                    .get(id)
                    .is_some_and(|v| v.source == Source::Pty(*started))
                {
                    snapshot.views.remove(id);
                    true
                } else {
                    false
                }
            });
            let fresh = self.last_scan.is_none();
            let can_view = output.device.caps.contains(DeviceCaps::VIEW);
            let mut old = std::mem::take(&mut self.sessions);
            let mut new_ids: HashSet<String> = HashSet::new();
            for (id, view) in snapshot.views {
                let existing = old.remove(&id);
                let (engine, previous, revision) = match existing {
                    Some(s) if s.view.source == view.source && s.view.tier == view.tier => {
                        if fresh {
                            (s.engine, None, None)
                        } else {
                            (s.engine, Some(s.view), s.revision)
                        }
                    }
                    other => {
                        new_ids.insert(id.clone());
                        if let Some(s) = other
                            && can_view
                            && !fresh
                            && s.view.tier == ControlTier::LivePty
                        {
                            output.event(&s.engine, s.engine.status(SessionStatus::Exited))?;
                        }
                        let mut engine = if view.tier == ControlTier::LivePty {
                            let Ok(engine) =
                                LiveSessionEngine::bridge_session(&self.hub.data_dir, &id)
                            else {
                                continue;
                            };
                            engine
                        } else {
                            LiveSessionEngine::new(id.clone(), Adapter::Hub(view.tier))?
                        };
                        engine.epoch = self.epoch;
                        (engine, None, None)
                    }
                };
                if can_view {
                    if previous
                        .as_ref()
                        .is_none_or(|v| v.status != view.status || v.tier != view.tier)
                    {
                        output.event(&engine, engine.status(view.status))?;
                    }
                    if caps_changed
                        || previous
                            .as_ref()
                            .is_none_or(|v| v.descriptor != view.descriptor)
                    {
                        output.event(
                            &engine,
                            Event::Output(OutputPayload::Text(view.descriptor.clone())),
                        )?;
                    }
                    if previous.as_ref().is_none_or(|v| v.text != view.text)
                        && let Some(text) = &view.text
                    {
                        output.event(&engine, Event::Output(OutputPayload::Text(text.clone())))?;
                    }
                }
                self.sessions.insert(
                    id,
                    Session {
                        engine,
                        view,
                        revision,
                    },
                );
            }
            if !fresh && can_view {
                for (id, s) in &old {
                    let is_ide = matches!(
                        &s.view.source,
                        Source::Mac { runtime, .. } if crate::ide_bridge::is_allowed_ide(runtime)
                    );
                    if is_ide && s.view.tier == ControlTier::NativeRpc {
                        // Emit a truthful downgraded tier descriptor before Exited so clients
                        // do not retain stale NativeRpc state after unregister/timeout.
                        if let Ok(mut downgraded) =
                            LiveSessionEngine::new(id.clone(), Adapter::Hub(ControlTier::ObservedHook))
                        {
                            downgraded.epoch = self.epoch;
                            let _ = output.event(
                                &downgraded,
                                Event::Output(OutputPayload::Text(s.view.descriptor.clone())),
                            );
                            output.event(&downgraded, downgraded.status(SessionStatus::Exited))?;
                            continue;
                        }
                    }
                    output.event(&s.engine, s.engine.status(SessionStatus::Exited))?;
                }
            }

            let mut old_gates = std::mem::take(&mut self.gates);
            if output.device.caps.contains(DeviceCaps::DECIDE) {
                for (key, id, ticket) in snapshot.tickets {
                    let Some(session) = self.sessions.get(&id) else {
                        continue;
                    };
                    let Ok(action) = operation(&ticket) else {
                        continue;
                    };
                    if let Some(binding) = old_gates.remove(&key) {
                        let current =
                            binding.session_id == id
                                && binding.gate.expires_at_ms > now_ms()
                                && store.gates.pending.get(&binding.gate.gate_id).is_some_and(
                                    |p| {
                                        p.device_id == output.device.device_id && p.action == action
                                    },
                                );
                        if current {
                            if fresh {
                                output.event(
                                    &session.engine,
                                    Event::DecisionGate(binding.gate.clone()),
                                )?;
                            }
                            self.gates.insert(key, binding);
                            continue;
                        }
                        store.expire_ticket(&binding);
                    }
                    if let Ok(gate) =
                        store.issue_ticket(&session.engine, output.device, &ticket, action)
                    {
                        output.event(&session.engine, Event::DecisionGate(gate.clone()))?;
                        self.gates.insert(
                            key,
                            Binding {
                                session_id: id,
                                gate,
                            },
                        );
                    }
                }
            }
            for (key, binding) in old_gates {
                // Another route or the local UI may have answered first.
                // Never manufacture a verdict for an expired or removed wait.
                if !fresh
                    && output.device.caps.contains(DeviceCaps::DECIDE)
                    && let Some(s) = self
                        .sessions
                        .get(&binding.session_id)
                        .or_else(|| old.get(&binding.session_id))
                    && let Some(decision) = self.external_decision(&key, &binding)
                {
                    output.event(
                        &s.engine,
                        Event::GateResolved {
                            gate_id: binding.gate.gate_id.clone(),
                            decision,
                        },
                    )?;
                }
                store.expire_ticket(&binding);
            }
            self.emit_transcripts(output, fresh, &new_ids);
            self.emit_live_activity(output, fresh);
            self.emit_steer_failures(output);
            self.emit_handoff_notices(output);
            self.emit_surfaces(output, fresh);
            self.emit_catalog(output, &snapshot.cwds, fresh || caps_changed)?;
            self.last_scan = Some(Instant::now());
            Ok(())
        }
    }

    impl RelaySource for HubMux {
        fn epoch(&self) -> u64 {
            self.epoch
        }

        fn updates(
            &mut self,
            store: &mut DeviceTrustStore,
            peer: &mut RemotePeer,
        ) -> LiveResult<Vec<Vec<u8>>> {
            let mut due = self.last_scan.is_none_or(|t| t.elapsed() >= POLL);
            let mut patches = Vec::new();
            if peer.can_view && self.last_scan.is_some() {
                for (id, s) in &self.sessions {
                    let Source::Pty(started) = s.view.source else {
                        continue;
                    };
                    match s.engine.frame_after(s.revision) {
                        Ok(Some(frame)) => patches.push((id.clone(), started, frame)),
                        Err(err)
                            if matches!(err.downcast_ref(), Some(pty::PtyError::SessionClosed)) =>
                        {
                            self.exited.insert(id.clone(), started);
                            due = true;
                        }
                        // A slow or closed holder must never stop its peers.
                        _ => {}
                    }
                }
            }
            if !due && patches.is_empty() {
                return Ok(Vec::new());
            }
            // Refresh once for the entire batch, after all blocking PTY I/O.
            store.refresh()?;
            let device = store.peer_device(peer)?;
            // Grants change without a reconnect: commands re-read them per
            // frame; pushed views re-emit descriptors and catalog here without
            // resetting `last_scan` (which would hide session exits or duplicate
            // unchanged text).
            peer.can_view = device.caps.contains(DeviceCaps::VIEW);
            let mut caps_changed = false;
            if self.last_caps != Some(device.caps) {
                if self.last_caps.is_some() {
                    caps_changed = true;
                    self.catalog_hash = None;
                    self.catalog_checked = None;
                    due = true;
                }
                self.last_caps = Some(device.caps);
            }
            let Connection::Active(transport) = &mut peer.connection else {
                unreachable!()
            };
            let mut output = Output {
                transport,
                device: &device,
                frames: Vec::new(),
                sent: self.sent,
            };
            if due {
                store.gates.observe_clock(now_ms())?;
                let state = snapshot(&self.hub, &device, &mut self.ids, self.home.as_deref())?;
                self.scan(store, &mut output, state, caps_changed)?;
            }
            if device.caps.contains(DeviceCaps::VIEW) {
                for (id, started, frame) in patches {
                    let Some(s) = self.sessions.get_mut(&id) else {
                        continue;
                    };
                    if s.view.source != Source::Pty(started)
                        || frame.patch.needs_snapshot(s.revision)
                    {
                        continue;
                    }
                    let rev = frame.patch.rev;
                    if output
                        .event(
                            &s.engine,
                            Event::Output(OutputPayload::TerminalPatch(frame.patch.clone())),
                        )
                        .is_ok()
                    {
                        s.revision = Some(rev);
                        // Capture last non-empty ANSI-free redacted terminal lines for live feed loaders.
                        let ts = now_ms();
                        let entry = self
                            .pty_feed
                            .entry(id.clone())
                            .or_insert_with(|| (VecDeque::new(), ts));
                        for dirty in &frame.patch.dirty_rows {
                            let clean = crate::super_agent::sanitize_activity_text(
                                &dirty.text,
                                crate::super_agent::MAX_ACTIVITY_FEED_TEXT_BYTES,
                            );
                            if clean.is_empty() || crate::super_agent::is_trivial_feed_text(&clean) {
                                continue;
                            }
                            if entry.0.back().map(String::as_str) == Some(clean.as_str()) {
                                continue;
                            }
                            if entry.0.len() >= 16 {
                                entry.0.pop_front();
                            }
                            entry.0.push_back(clean);
                            entry.1 = ts;
                        }
                        // Best effort: a lost overlay never corrupts the text.
                        let _ = output.styles(&s.engine, &frame);
                    } else {
                        s.revision = None;
                    }
                }
            }
            self.sent = output.sent;
            Ok(output.frames)
        }

        fn command(
            &mut self,
            store: &mut DeviceTrustStore,
            peer: &mut RemotePeer,
            frame: &[u8],
            _executor: Option<&OperationExecutor>,
        ) -> LiveResult<Vec<Vec<u8>>> {
            let Some((lock, device, env)) = store.receive_request(peer, frame)? else {
                return Ok(Vec::new());
            };
            if self
                .expected_device
                .is_some_and(|id| id != device.device_id)
            {
                peer.connection = Connection::Closed;
                return Err("wrong device for hub route".into());
            }
            if env.session_epoch != self.epoch || env.seq <= peer.last_received_seq {
                return Err("stale hub envelope".into());
            }
            let Connection::Active(transport) = &mut peer.connection else {
                unreachable!()
            };
            let profile = device.display_profile;
            let seen = store.mark_seen(device.device_id)?;
            if seen {
                store.data.save(&store.dir)?;
            }
            // Controllers confirm IK with Ping or ResumeFrom, before they know
            // which sessions exist. Only a confirmed peer resets the snapshot.
            if matches!(env.body, MessageBody::Ping | MessageBody::ResumeFrom { .. }) {
                self.sent = self.sent.checked_add(1).ok_or("sequence exhausted")?;
                let resume = matches!(env.body, MessageBody::ResumeFrom { .. });
                let body = if resume {
                    MessageBody::Ack { seq: env.seq }
                } else {
                    MessageBody::Pong
                };
                let plain = proto::encode_envelope(
                    &proto::Envelope {
                        seq: self.sent,
                        timestamp_ms: now_ms(),
                        body,
                        ..env
                    },
                    profile,
                )?;
                let response = transport.encrypt(&plain)?;
                if peer.last_received_seq == 0 || resume {
                    self.last_scan = None;
                }
                peer.last_received_seq = env.seq;
                peer.can_view = device.caps.contains(DeviceCaps::VIEW);
                return Ok(vec![response]);
            }
            if peer.last_received_seq == 0 || self.last_scan.is_none() {
                return Err("hub session list not confirmed".into());
            }
            if env.session_id == HOST_SESSION_ID {
                peer.last_received_seq = env.seq;
                return self.host_command(store, lock, &device, transport, env.seq, env.body);
            }
            if let MessageBody::Terminal(proto::TerminalExt::RequestScrollback {
                command_id,
                before_seq,
                limit,
            }) = env.body
            {
                let session = self
                    .sessions
                    .get_mut(&env.session_id)
                    .ok_or("unknown hub session")?;
                peer.last_received_seq = env.seq;
                if !device.caps.contains(DeviceCaps::VIEW)
                    || profile != DisplayProfile::RichMobile
                    || session.engine.tier() != ControlTier::LivePty
                {
                    return Err("scrollback not permitted".into());
                }
                if !session
                    .engine
                    .record_command(Some(device.device_id), command_id)
                {
                    return Err("duplicate hub command".into());
                }
                drop(lock);
                // Reply with an empty page on legacy holders (`has_more: false`)
                // or rate-limit (`has_more: true`) so iOS never hangs on
                // "Loading earlier output…".
                if session.view.holder_proto < 2 {
                    let empty = MessageBody::Terminal(proto::TerminalExt::ScrollbackPage(
                        proto::ScrollbackPage {
                            before_seq: before_seq.unwrap_or(0),
                            has_more: false,
                            lines: Vec::new(),
                        },
                    ));
                    return session
                        .engine
                        .encrypt_sequenced(transport, profile, empty, &mut self.sent);
                }
                if !host_catalog::SCROLLBACK_LIMITER.try_acquire(device.device_id) {
                    let empty = MessageBody::Terminal(proto::TerminalExt::ScrollbackPage(
                        proto::ScrollbackPage {
                            before_seq: before_seq.unwrap_or(0),
                            has_more: true,
                            lines: Vec::new(),
                        },
                    ));
                    return session
                        .engine
                        .encrypt_sequenced(transport, profile, empty, &mut self.sent);
                }
                let page = session.engine.scrollback(before_seq, limit)?;
                return session.engine.encrypt_sequenced(
                    transport,
                    profile,
                    scrollback_body(&page),
                    &mut self.sent,
                );
            }
            if let MessageBody::Surface(ext) = env.body {
                let proto::SurfaceExt::Interact(inter) = ext else {
                    return Err("unsupported surface command".into());
                };
                peer.last_received_seq = env.seq;
                proto::SurfaceExt::Interact(inter.clone()).validate()?;
                if profile != DisplayProfile::RichMobile
                    || !device.caps.contains(DeviceCaps::STEER)
                {
                    return Err("surface interaction not permitted".into());
                }
                let target_sid = self.sessions.get(&env.session_id).and_then(|s| match &s.view.source {
                    Source::Mac { sid: Some(sid), .. } => Some(sid.clone()),
                    _ => None,
                });
                let provider_sid_unique = target_sid.filter(|sid| {
                    self.sessions
                        .values()
                        .filter(|other| {
                            matches!(
                                &other.view.source,
                                Source::Mac { sid: Some(osid), .. } if osid == sid
                            )
                        })
                        .count()
                        == 1
                });
                let session = self
                    .sessions
                    .get_mut(&env.session_id)
                    .ok_or("unknown hub session")?;
                if store
                    .data
                    .receipts
                    .contains(&(device.device_id, inter.command_id))
                    || !session
                        .engine
                        .record_command(Some(device.device_id), inter.command_id)
                {
                    return Ok(Vec::new());
                }
                let provider_target = match &session.view.source {
                    Source::Mac {
                        key: Some(mac_key),
                        runtime,
                        repo,
                        sid: Some(sid),
                    } => {
                        let active_now = self
                            .hub
                            .active_sessions
                            .lock()
                            .ok()
                            .is_some_and(|g| {
                                g.get(mac_key).is_some_and(|info| active(info, now_ms()))
                            });
                        active_now.then(|| (runtime.clone(), repo.clone(), sid.clone()))
                    }
                    _ => None,
                };
                let store_key = provider_sid_unique
                    .as_deref()
                    .and_then(|sid| {
                        crate::surface::global_surface_store()
                            .lock()
                            .ok()
                            .filter(|s| s.has_surface(sid, &inter.surface_id))
                            .map(|_| sid.to_string())
                    })
                    .unwrap_or_else(|| env.session_id.clone());
                let recorded = crate::surface::global_surface_store()
                    .lock()
                    .map_err(|_| "surface store unavailable")?
                    .record_device_interaction(&store_key, device.device_id, inter.clone())?;
                if !recorded {
                    return Ok(Vec::new());
                }
                let can_steer = session.engine.tier() == ControlTier::NativeRpc
                    && session.engine.taint().is_empty();
                let is_ide_target = can_steer
                    && matches!(
                        &provider_target,
                        Some((runtime, _, _)) if crate::ide_bridge::is_allowed_ide(runtime)
                    );
                if is_ide_target
                    && let Some((_, _, sid)) = &provider_target
                {
                    // Mutually exclusive routing for IDE-bridged sessions: validate and enqueue
                    // into IdeBridgeStore BEFORE acknowledging delivery to the controller.
                    crate::ide_bridge::global_ide_bridge()
                        .lock()
                        .map_err(|_| "ide bridge unavailable")?
                        .queue_surface_interaction(sid, device.device_id, &inter, now_ms())
                        .map_err(|e| -> Box<dyn std::error::Error + Send + Sync> { e.into() })?;
                }
                let data_dir = self.hub.data_dir.clone();
                let ack = MessageBody::Ack { seq: env.seq };
                let frames = session.engine.encrypt_sequenced(
                    transport,
                    profile,
                    ack,
                    &mut self.sent,
                )?;
                drop(lock);
                crate::surface::audit_surface_interaction(
                    &data_dir,
                    &device.device_id,
                    &store_key,
                    &inter,
                    "ok",
                );
                if can_steer
                    && !is_ide_target
                    && let Some((runtime, repo, sid)) = provider_target
                {
                    let mut steer_note = format!(
                        "surface:{} action:{}",
                        inter.surface_id, inter.action_id
                    );
                    if !inter.selected_ids.is_empty() {
                        steer_note.push_str(" selected:");
                        steer_note.push_str(&inter.selected_ids.join(","));
                    }
                    if let Some(extra) = inter
                        .note
                        .as_deref()
                        .map(str::trim)
                        .filter(|s| !s.is_empty())
                    {
                        const MAX_STEER_CHARS: usize = 1000;
                        let prefix = " note:";
                        let header_len = steer_note.chars().count();
                        if header_len + prefix.len() < MAX_STEER_CHARS {
                            let budget = MAX_STEER_CHARS - header_len - prefix.len();
                            steer_note.push_str(prefix);
                            let extra_chars = extra.chars().count();
                            if extra_chars <= budget {
                                steer_note.push_str(extra);
                            } else if budget > 1 {
                                steer_note.extend(extra.chars().take(budget - 1));
                                steer_note.push('…');
                            }
                        }
                    }
                    let _ = remote_control::enqueue_steer_note_with_taint(
                        &self.hub,
                        Some(&runtime),
                        Some(&sid),
                        Some(&repo),
                        None,
                        &steer_note,
                        false,
                        false,
                    );
                }
                return Ok(frames);
            }
            let MessageBody::Control(cmd) = env.body else {
                return Err("expected a controller command".into());
            };
            let session = self
                .sessions
                .get_mut(&env.session_id)
                .ok_or("unknown hub session")?;
            peer.last_received_seq = env.seq;
            authorize_command(device.caps, session.engine.tier(), &cmd)?;
            let command_id = cmd.command_id();
            if store
                .data
                .receipts
                .contains(&(device.device_id, command_id))
                || !session
                    .engine
                    .record_command(Some(device.device_id), command_id)
            {
                return Err("duplicate hub command".into());
            }
            let ack = MessageBody::Ack { seq: env.seq };
            let mut style = None;
            let mut extra_transcript: Option<proto::TranscriptBatch> = None;
            let response = match cmd {
                ControlCmd::Decide { decision, .. } => {
                    let key = self
                        .gates
                        .iter()
                        .find(|(_, b)| {
                            b.session_id == env.session_id && b.gate.gate_id == decision.gate_id
                        })
                        .map(|(k, _)| k.clone())
                        .ok_or(proto::GateError::NotPending)?;
                    let mut tickets = self
                        .hub
                        .pending_permissions
                        .lock()
                        .map_err(|_| "permissions unavailable")?;
                    let ticket = tickets.get_mut(&key).ok_or(proto::GateError::NotPending)?;
                    store.resolve_ticket(
                        &mut session.engine,
                        &device,
                        command_id,
                        &decision,
                        ticket,
                    )?;
                    self.gates.remove(&key);
                    // An alert without a waiting native input accepts a steering
                    // reply only. It cannot turn a Reply into a tool approval.
                    if let GateDecision::Reply(text) = &decision.decision
                        && !ticket.interactive_answer
                    {
                        let target = ticket.clone();
                        drop(tickets);
                        drop(lock);
                        remote_control::enqueue_steer_note(
                            &self.hub,
                            Some(&target.runtime),
                            Some(&target.session_id),
                            target.repo_key.as_deref(),
                            target.project.as_deref(),
                            text,
                            false,
                        );
                    }
                    MessageBody::Event(Event::GateResolved {
                        gate_id: decision.gate_id,
                        decision: decision.decision,
                    })
                }
                ControlCmd::Steer { text, command_id } => {
                    drop(lock);
                    let is_valid_cmd_hex = |s: &str| {
                        s.len() == 32 && s.bytes().all(|b| matches!(b, b'0'..=b'9' | b'a'..=b'f'))
                    };
                    if let Some(orig_hex) = text.strip_prefix("\u{1e}edith-steer-cancel:").map(str::trim) {
                        if !is_valid_cmd_hex(orig_hex) {
                            return Err("invalid steer command id".into());
                        }
                        if let Source::Mac { runtime, sid, .. } = &session.view.source {
                            let _ = remote_control::cancel_queued_steer(
                                &self.hub,
                                Some(runtime),
                                sid.as_deref(),
                                orig_hex,
                            );
                            if let Some(sid_str) = sid.as_deref()
                                && crate::ide_bridge::is_allowed_ide(runtime)
                                && let Ok(mut ib) = crate::ide_bridge::global_ide_bridge().lock()
                            {
                                let _ = ib.cancel_queued_steer(sid_str, orig_hex);
                            }
                        }
                        extra_transcript = Some(proto::TranscriptBatch {
                            cursor: 0,
                            entries: vec![proto::TranscriptEntry {
                                id: format!("steer-status-{orig_hex}"),
                                role: proto::TranscriptRole::System,
                                title: Some("cancelled".to_string()),
                                body: "Cancelled".to_string(),
                                is_error: false,
                                timestamp_ms: now_ms(),
                            }],
                        });
                        ack
                    } else if let Some(rest) = text.strip_prefix("\u{1e}edith-steer-now:") {
                        let (orig_hex, fallback_text) = match rest.split_once(':') {
                            Some((h, body)) => (h.trim(), body.trim()),
                            None => (rest.trim(), ""),
                        };
                        if !is_valid_cmd_hex(orig_hex) {
                            return Err("invalid steer command id".into());
                        }
                        let mut queued_note: Option<String> = None;
                        if let Source::Mac { runtime, sid, .. } = &session.view.source {
                            queued_note = remote_control::cancel_queued_steer(
                                &self.hub,
                                Some(runtime),
                                sid.as_deref(),
                                orig_hex,
                            );
                            if let Some(sid_str) = sid.as_deref()
                                && crate::ide_bridge::is_allowed_ide(runtime)
                                && let Ok(mut ib) = crate::ide_bridge::global_ide_bridge().lock()
                            {
                                if let Some(ide_note) = ib.cancel_queued_steer(sid_str, orig_hex) {
                                    queued_note = queued_note.or(Some(ide_note));
                                }
                            }
                        }
                        let deliver_text = queued_note
                            .filter(|s| !s.trim().is_empty())
                            .or_else(|| (!fallback_text.is_empty()).then(|| fallback_text.to_string()))
                            .ok_or("no queued message to send")?;

                        let status_msg = if session.engine.tier() == ControlTier::LivePty {
                            let data = sanitize_pty_steer_input(&deliver_text)?;
                            session.engine.write_pty(
                                device.device_id,
                                &ControlCmd::PtyInput { command_id, data },
                            )?;
                            "Sent now to live terminal"
                        } else if let Source::Mac {
                            key,
                            runtime,
                            repo,
                            sid,
                        } = &session.view.source
                            && crate::desktop_bridge::is_allowed_desktop_runtime(runtime)
                            && match runtime.as_str() {
                                "claude-desktop" | "chatgpt" => true,
                                // Only route Antigravity to desktop AX when it is NOT an Antigravity CLI session.
                                "antigravity" => key.is_none()
                                    || !sid.as_deref().is_some_and(|s| {
                                        self.home
                                            .clone()
                                            .or_else(host_catalog::home_dir)
                                            .is_some_and(|h| {
                                                remote_control::can_idle_steer_antigravity(&h, s)
                                            })
                                    }),
                                "cursor" => true,
                                _ => false,
                            }
                            && crate::desktop_bridge::with_desktop_bridge(|db| {
                                db.can_control_runtime(runtime, now_ms())
                            })
                        {
                            let dev_hex = hex::encode(device.device_id);
                            let repo_hint = (!repo.is_empty()).then(|| {
                                Path::new(repo.as_str())
                                    .file_name()
                                    .and_then(|s| s.to_str())
                                    .unwrap_or(repo.as_str())
                            });
                            crate::desktop_bridge::with_desktop_bridge_mut(|db| {
                                db.enqueue_steer(
                                    &dev_hex,
                                    orig_hex,
                                    runtime,
                                    sid.as_deref().unwrap_or(""),
                                    repo_hint,
                                    None,
                                    &deliver_text,
                                    now_ms(),
                                )
                            })
                            .map_err(|e| -> Box<dyn std::error::Error + Send + Sync> {
                                crate::desktop_bridge::desktop_error_message(Some(e)).into()
                            })?;
                            match runtime.as_str() {
                                "antigravity" => "Sent now to Antigravity on your Mac",
                                "cursor" => "Sent now to Cursor on your Mac",
                                "claude-desktop" => "Sent now to Claude Desktop on your Mac",
                                "chatgpt" => "Sent now to ChatGPT on your Mac",
                                _ => "Sent now to desktop app on your Mac",
                            }
                        } else {
                            match session.force_steer(&self.hub, &deliver_text, orig_hex)?.mode {
                                remote_control::SteerDispatchMode::DispatchedClaudeResume => {
                                    "Sent now — delivering to Claude Code…"
                                }
                                remote_control::SteerDispatchMode::DispatchedAgyResume => {
                                    "Sent now — delivering to Antigravity…"
                                }
                                remote_control::SteerDispatchMode::DispatchedCodexQueue => {
                                    "Sent now to Codex"
                                }
                                remote_control::SteerDispatchMode::DispatchedT3Send => {
                                    "Delivering to T3 Code…"
                                }
                                remote_control::SteerDispatchMode::QueuedForNextHook => {
                                    "Still queued — waiting for active turn or approval"
                                }
                            }
                        };
                        extra_transcript = Some(proto::TranscriptBatch {
                            cursor: 0,
                            entries: vec![proto::TranscriptEntry {
                                id: format!("steer-status-{orig_hex}"),
                                role: proto::TranscriptRole::System,
                                title: None,
                                body: status_msg.to_string(),
                                is_error: false,
                                timestamp_ms: now_ms(),
                            }],
                        });
                        ack
                    } else {
                    let cmd_hex = hex::encode(command_id);
                    let status_msg = if session.engine.tier() == ControlTier::LivePty {
                        let data = sanitize_pty_steer_input(&text)?;
                        session.engine.write_pty(
                            device.device_id,
                            &ControlCmd::PtyInput { command_id, data },
                        )?;
                        "Sent to live terminal session"
                    } else if let Source::Mac {
                        runtime,
                        repo,
                        sid: Some(sid),
                        ..
                    } = &session.view.source
                        && crate::ide_bridge::is_allowed_ide(runtime)
                        && crate::ide_bridge::global_ide_bridge()
                            .lock()
                            .ok()
                            .is_some_and(|s| {
                                s.list_fresh(now_ms()).iter().any(|snap| {
                                    let rk = if snap.repo.is_empty() {
                                        snap.cwd.as_str()
                                    } else {
                                        snap.repo.as_str()
                                    };
                                    snap.ide == *runtime && rk == *repo && snap.session_id == *sid
                                })
                            })
                    {
                        crate::ide_bridge::global_ide_bridge()
                            .lock()
                            .map_err(|_| "ide bridge unavailable")?
                            .queue_steer(sid, device.device_id, command_id, &text, now_ms())
                            .map_err(|e| -> Box<dyn std::error::Error + Send + Sync> { e.into() })?;
                        "Queued for agent’s next tool turn"
                    } else if let Source::Mac {
                        key,
                        runtime,
                        repo,
                        sid,
                    } = &session.view.source
                        && crate::desktop_bridge::is_allowed_desktop_runtime(runtime)
                        && match runtime.as_str() {
                            "claude-desktop" | "chatgpt" => true,
                            "antigravity" => key.is_none()
                                || !sid.as_deref().is_some_and(|s| {
                                    self.home
                                        .clone()
                                        .or_else(host_catalog::home_dir)
                                        .is_some_and(|h| {
                                            remote_control::can_idle_steer_antigravity(&h, s)
                                        })
                                }),
                            "cursor" => {
                                key.is_none()
                                    || sid.as_deref().is_none_or(|s| s.is_empty() || s.starts_with("desktop:"))
                            }
                            _ => false,
                        }
                        && crate::desktop_bridge::with_desktop_bridge(|db| {
                            db.can_control_runtime(runtime, now_ms())
                        })
                    {
                        let dev_hex = hex::encode(device.device_id);
                        let repo_hint = (!repo.is_empty()).then(|| {
                            Path::new(repo.as_str())
                                .file_name()
                                .and_then(|s| s.to_str())
                                .unwrap_or(repo.as_str())
                        });
                        crate::desktop_bridge::with_desktop_bridge_mut(|db| {
                            db.enqueue_steer(
                                &dev_hex,
                                &cmd_hex,
                                runtime,
                                sid.as_deref().unwrap_or(""),
                                repo_hint,
                                None,
                                &text,
                                now_ms(),
                            )
                        })
                        .map_err(|e| -> Box<dyn std::error::Error + Send + Sync> {
                            crate::desktop_bridge::desktop_error_message(Some(e)).into()
                        })?;
                        match runtime.as_str() {
                            "antigravity" => "Sent to Antigravity on your Mac",
                            "cursor" => "Sent to Cursor on your Mac",
                            "claude-desktop" => "Sent to Claude Desktop on your Mac",
                            "chatgpt" => "Sent to ChatGPT on your Mac",
                            _ => "Sent to desktop app on your Mac",
                        }
                    } else {
                        match session.steer(&self.hub, &text, Some(&cmd_hex))?.mode {
                            remote_control::SteerDispatchMode::DispatchedClaudeResume => {
                                "Sent to Claude Code — resuming session…"
                            }
                            remote_control::SteerDispatchMode::DispatchedAgyResume => {
                                "Sent to Antigravity — resuming session…"
                            }
                            remote_control::SteerDispatchMode::DispatchedCodexQueue => {
                                "Sent to Codex"
                            }
                            remote_control::SteerDispatchMode::DispatchedT3Send => {
                                "Delivering to T3 Code…"
                            }
                            remote_control::SteerDispatchMode::QueuedForNextHook => {
                                "Queued for agent’s next tool turn"
                            }
                        }
                    };
                    let ts = now_ms();
                    let user_body = crate::transcript_watch::truncate_utf8(
                        &remote_control::redact_secrets(text.trim()),
                        proto::MAX_TRANSCRIPT_BODY_BYTES,
                    );
                    if !user_body.is_empty() {
                        extra_transcript = Some(proto::TranscriptBatch {
                            cursor: 0,
                            entries: vec![
                                proto::TranscriptEntry {
                                    id: format!("steer-{cmd_hex}"),
                                    role: proto::TranscriptRole::User,
                                    title: None,
                                    body: user_body,
                                    is_error: false,
                                    timestamp_ms: ts,
                                },
                                proto::TranscriptEntry {
                                    id: format!("steer-status-{cmd_hex}"),
                                    role: proto::TranscriptRole::System,
                                    title: None,
                                    body: status_msg.to_string(),
                                    is_error: false,
                                    timestamp_ms: ts,
                                },
                            ],
                        });
                    }
                    ack
                    }
                }
                ControlCmd::Interrupt { command_id, .. }
                    if session.engine.tier() == ControlTier::NativeRpc
                        && matches!(
                            &session.view.source,
                            Source::Mac { runtime, sid: Some(_), .. }
                                if crate::ide_bridge::is_allowed_ide(runtime)
                        ) =>
                {
                    drop(lock);
                    let Source::Mac { sid: Some(sid), .. } = &session.view.source else {
                        unreachable!()
                    };
                    crate::ide_bridge::global_ide_bridge()
                        .lock()
                        .map_err(|_| "ide bridge unavailable")?
                        .queue_interrupt(sid, device.device_id, command_id, now_ms())
                        .map_err(|e| -> Box<dyn std::error::Error + Send + Sync> { e.into() })?;
                    ack
                }
                ControlCmd::RequestSnapshot { .. } => {
                    drop(lock);
                    let frame = session.engine.full_frame()?;
                    session.revision = Some(frame.patch.rev);
                    let body = patch_body(frame.patch.clone());
                    style = Some(frame);
                    body
                }
                ControlCmd::Resize { .. }
                    if session.engine.tier() == ControlTier::LivePty
                        && !host_catalog::RESIZE_LIMITER.try_acquire(device.device_id) =>
                {
                    // Excess resizes are dropped; clients debounce >= 250 ms.
                    return Err("resize rate limited".into());
                }
                ControlCmd::Handoff { command_id, target } => {
                    let target_host_id = crate::session_handoff::validate_target_host_id(&target)
                        .map_err(|e| -> Box<dyn std::error::Error + Send + Sync> { e.into() })?;
                    store.data.record_receipt((device.device_id, command_id));
                    store.data.save(&store.dir)?;
                    drop(lock);

                    let cmd_hex = hex::encode(command_id);
                    let (harness, source_session_id, repo_dir) = match &session.view.source {
                        Source::Mac { key, runtime, sid, .. } => {
                            let cwd = key.as_ref().and_then(|k| {
                                self.hub
                                    .active_sessions
                                    .lock()
                                    .ok()
                                    .and_then(|m| m.get(k).map(|s| PathBuf::from(&s.cwd)))
                            });
                            (runtime.clone(), sid.clone(), cwd)
                        }
                        Source::Pty(_) => {
                            let meta = discover_live_pty_sessions(&self.hub.data_dir)
                                .into_iter()
                                .find(|m| m.session_id == env.session_id);
                            match meta {
                                Some(m) => {
                                    let bin = Path::new(&m.command)
                                        .file_name()
                                        .and_then(|n| n.to_str())
                                        .unwrap_or(&m.command)
                                        .to_ascii_lowercase();
                                    let h = match bin.as_str() {
                                        "claude" | "claude-code" => "claude-code".to_string(),
                                        "codex" => "codex".to_string(),
                                        "gemini" | "gemini-cli" => "gemini-cli".to_string(),
                                        other => other.to_string(),
                                    };
                                    (h, Some(m.session_id), Some(PathBuf::from(m.cwd)))
                                }
                                None => {
                                    return Err("live PTY session metadata unavailable".into());
                                }
                            }
                        }
                    };
                    let hub_bg = Arc::clone(&self.hub);
                    let notice_sid = source_session_id
                        .clone()
                        .unwrap_or_else(|| env.session_id.clone());
                    let target_bg = target_host_id.clone();
                    let cmd_bg = cmd_hex.clone();
                    std::thread::spawn(move || {
                        let req = crate::session_handoff::HandoffDispatchRequest {
                            target_host_id: target_bg.clone(),
                            source_session_id,
                            harness,
                            repo_dir,
                            repo_name: None,
                            context_summary: None,
                            resume_prompt: None,
                        };
                        match crate::session_handoff::dispatch_handoff(&hub_bg, req) {
                            Ok(_) => remote_control::push_handoff_status_notice(
                                &notice_sid,
                                &format!("{cmd_bg}-done"),
                                &format!("Handoff queued for {target_bg}"),
                                false,
                            ),
                            Err(err) => remote_control::push_handoff_status_notice(
                                &notice_sid,
                                &format!("{cmd_bg}-err"),
                                &format!("Handoff failed: {err}"),
                                true,
                            ),
                        }
                    });
                    if profile == DisplayProfile::RichMobile
                        && device.caps.contains(DeviceCaps::VIEW)
                    {
                        extra_transcript = Some(proto::TranscriptBatch {
                            cursor: 0,
                            entries: vec![proto::TranscriptEntry {
                                id: format!("handoff-init-{cmd_hex}"),
                                role: proto::TranscriptRole::System,
                                title: None,
                                body: format!("Dispatching handoff to {target_host_id}…"),
                                is_error: false,
                                timestamp_ms: now_ms(),
                            }],
                        });
                    }
                    ack
                }
                ControlCmd::PtyInput { .. }
                | ControlCmd::Resize { .. }
                | ControlCmd::Interrupt { .. }
                    if session.engine.tier() == ControlTier::LivePty =>
                {
                    drop(lock);
                    session.engine.write_pty(device.device_id, &cmd)?;
                    ack
                }
                _ => return Err("unsupported hub command".into()),
            };
            let mut frames =
                session
                    .engine
                    .encrypt_sequenced(transport, profile, response, &mut self.sent)?;
            if let Some(frame) = style
                && profile == DisplayProfile::RichMobile
                && device.caps.contains(DeviceCaps::VIEW)
            {
                for body in style_bodies(frame.patch.rev, &frame.style, true) {
                    frames.extend(session.engine.encrypt_sequenced(
                        transport,
                        profile,
                        body,
                        &mut self.sent,
                    )?);
                }
            }
            if let Some(batch) = extra_transcript
                && profile == DisplayProfile::RichMobile
                && device.caps.contains(DeviceCaps::VIEW)
            {
                frames.extend(session.engine.encrypt_sequenced(
                    transport,
                    profile,
                    MessageBody::Transcript(proto::TranscriptExt::Batch(batch)),
                    &mut self.sent,
                )?);
            }
            Ok(frames)
        }
    }
}

#[derive(Default)]
pub struct AttentionTracker {
    samples: VecDeque<(u64, u64)>,
    last_response: Option<Instant>,
}

impl AttentionTracker {
    // Estimate a complete cycle only when two decisions do not overlap.
    // Interaction time here includes the wait for the controller's reply.
    fn gate_resolved(&mut self, opened: Instant) {
        let now = Instant::now();
        if let Some(previous) = self.last_response.replace(now)
            && let Some(neglect) = opened.checked_duration_since(previous)
        {
            self.record(
                neglect.as_millis() as u64,
                now.duration_since(opened).as_millis() as u64,
            );
        }
    }

    pub fn record(&mut self, neglect_ms: u64, interaction_ms: u64) {
        if self.samples.len() == 128 {
            self.samples.pop_front();
        }
        self.samples.push_back((neglect_ms, interaction_ms));
    }

    pub fn fan_out(&self) -> proto::FanOutMetrics {
        let n = self.samples.len().max(1) as u128;
        let (nt, it) = self.samples.iter().fold((0u128, 0u128), |(a, b), &(x, y)| {
            (a + x as u128, b + y as u128)
        });
        proto::metrics::compute_fan_out((nt / n) as u64, (it / n) as u64)
    }

    pub fn should_interrupt(
        &self,
        urgency: u8,
        blocks: bool,
        state: proto::UserAttentionState,
        defer_cost: u8,
    ) -> proto::AlertRoute {
        proto::metrics::should_interrupt(urgency, blocks, state, defer_cost)
    }
}

pub const MAX_DIFF_BYTES: usize = 32 * 1024;

pub fn live_git_diff(dir: &Path) -> LiveResult<String> {
    let git_bin = resolve_trusted_binary(
        &["/usr/bin/git", "/opt/homebrew/bin/git", "/usr/local/bin/git"],
        "git",
    )?;
    // Refuse to run git diff if repo config defines any local clean filter that could execute arbitrary code.
    let filter_check = Command::new(git_bin)
        .args(["config", "--local", "--get-regexp", r"^filter\..*\.clean$"])
        .current_dir(dir)
        .env("GIT_CONFIG_NOSYSTEM", "1")
        .env("GIT_CONFIG_GLOBAL", "/dev/null")
        .stdin(Stdio::null())
        .stderr(Stdio::null())
        .stdout(Stdio::piped())
        .output()?;
    if filter_check.status.success() && !filter_check.stdout.is_empty() {
        return Err("refusing git diff on repository with local clean filters".into());
    }
    let mut child = Command::new(git_bin)
        .args([
            "-c",
            "core.fsmonitor=false",
            "-c",
            "core.hooksPath=/dev/null",
            "-c",
            "diff.external=",
            "-c",
            "filter.lfs.clean=",
            "-c",
            "filter.lfs.smudge=",
            "diff",
            "--no-ext-diff",
            "-U3",
            "--no-textconv",
            "--",
        ])
        .current_dir(dir)
        .env("GIT_CONFIG_NOSYSTEM", "1")
        .env("GIT_CONFIG_GLOBAL", "/dev/null")
        .stdin(Stdio::null())
        .stderr(Stdio::null())
        .stdout(Stdio::piped())
        .spawn()?;
    let mut buf = Vec::new();
    let read = child
        .stdout
        .take()
        .expect("piped git stdout")
        .take(MAX_DIFF_BYTES as u64 + 1)
        .read_to_end(&mut buf);
    let truncated = buf.len() > MAX_DIFF_BYTES;
    if truncated || read.is_err() {
        let _ = child.kill();
    }
    let status = child.wait()?;
    read?;
    if !truncated && !status.success() {
        return Err("git diff failed. Check that the directory is a Git working tree.".into());
    }
    let mut text = String::from_utf8_lossy(&buf).into_owned();
    text.truncate(text.floor_char_boundary(MAX_DIFF_BYTES));
    Ok(text)
}

fn active_pty_sessions(dir: &Path) -> LiveResult<usize> {
    let path = pty::pty_socket_dir(dir);
    if !path.try_exists()? {
        return Ok(0);
    }
    pty::ensure_secure_dir(&path)?;
    let mut count = 0;
    for entry in fs::read_dir(path)? {
        let entry = entry?;
        if entry.file_type()?.is_socket()
            && entry
                .file_name()
                .to_string_lossy()
                .strip_suffix(".sock")
                .is_some_and(|s| {
                    s.len() == pty::SOCKET_HASH_HEX_LEN && s.bytes().all(|b| b.is_ascii_hexdigit())
                })
            && let Ok(stream) = UnixStream::connect(entry.path())
            && pty::verify_peer_uid(&stream, pty::current_euid()).is_ok()
        {
            count += 1;
        }
    }
    Ok(count)
}

pub(crate) struct TerminalMode {
    stty: &'static str,
    state: String,
}
impl TerminalMode {
    fn raw() -> LiveResult<Self> {
        let stty = resolve_trusted_binary(&["/bin/stty", "/usr/bin/stty"], "stty")?;
        let state = Command::new(stty)
            .arg("-g")
            .stdin(Stdio::inherit())
            .output()?;
        if !state.status.success() {
            return Err("cannot read terminal mode".into());
        }
        let guard = Self {
            stty,
            state: String::from_utf8(state.stdout)?.trim().into(),
        };
        if !Command::new(stty)
            .args(["raw", "-echo"])
            .status()?
            .success()
        {
            return Err("cannot set terminal mode".into());
        }
        Ok(guard)
    }
}

impl Drop for TerminalMode {
    fn drop(&mut self) {
        let _ = Command::new(self.stty).arg(&self.state).status();
    }
}

fn attach_cli(dir: &Path, id: &str) -> LiveResult<()> {
    use pty::ControlMessage::*;
    let mut client = LiveSessionEngine::attach_session(dir, id)?;
    let interactive = io::stdin().is_terminal() && io::stdout().is_terminal();
    if interactive {
        eprintln!("Attached. Press Ctrl-] to detach.");
    }
    let _mode = interactive.then(TerminalMode::raw).transpose()?;
    let (tx, rx) = std::sync::mpsc::sync_channel(8);
    std::thread::spawn(move || {
        let mut stdin = io::stdin().lock();
        let mut buf = [0; pty::MAX_INPUT_BYTES];
        while let Ok(n) = stdin.read(&mut buf) {
            if n == 0 || tx.send(buf[..n].to_vec()).is_err() {
                break;
            }
        }
    });
    client.set_read_timeout(Some(Duration::from_millis(30)))?;
    let mut assembler = pty::SnapshotAssembler::new(1024 * 1024);
    let mut rev = None;
    let mut out = io::stdout().lock();
    loop {
        for bytes in rx.try_iter().take(8) {
            if interactive && bytes.contains(&0x1d) {
                client.detach()?;
                return Ok(());
            }
            client.send_input(&bytes)?;
        }
        let diff = match client.read_message() {
            Ok(Some(Output { diff })) => diff,
            Ok(Some(SnapshotChunk { chunk })) => match assembler.push(chunk)? {
                Some(diff) => diff,
                None => continue,
            },
            Ok(Some(Exited { .. })) | Ok(None) => return Ok(()),
            Ok(Some(Error { message })) => {
                eprintln!("warning: {message}");
                continue;
            }
            Err(pty::PtyError::Io(e))
                if matches!(
                    e.kind(),
                    io::ErrorKind::WouldBlock | io::ErrorKind::TimedOut
                ) =>
            {
                continue;
            }
            Err(e) => return Err(e.into()),
            _ => continue,
        };
        let patch = terminal_patch(diff);
        patch.validate()?;
        if patch.needs_snapshot(rev) {
            client.request_snapshot()?;
            continue;
        }
        rev = Some(patch.rev);
        if interactive && patch.base_rev.is_none() {
            write!(out, "\x1b[2J")?;
        }
        for row in patch.dirty_rows {
            if interactive {
                write!(out, "\x1b[{};1H\x1b[2K{}", row.row + 1, row.text)?;
            } else if !row.text.trim().is_empty() {
                writeln!(out, "{}", row.text)?;
            }
        }
        if interactive {
            write!(
                out,
                "\x1b[{};{}H",
                patch.cursor_row + 1,
                patch.cursor_col + 1
            )?;
        }
        out.flush()?;
    }
}

pub(crate) fn validate_pty_session_id(id: &str) -> LiveResult<()> {
    if id.len() != 32 || !id.bytes().all(|b| b.is_ascii_hexdigit()) {
        return Err("expected a 32-digit hexadecimal PTY session ID".into());
    }
    Ok(())
}

/// Where `wrap_and_attach` failed: before the holder owns the agent (so the
/// caller can safely exec the real binary instead) or after.
#[derive(Debug)]
pub enum WrapAttachError {
    BeforeAttach(String),
    AfterAttach(String),
}

static WRAP_WINCH: AtomicBool = AtomicBool::new(false);
static WRAP_HANGUP: AtomicBool = AtomicBool::new(false);

extern "C" fn wrap_on_winch(_: libc::c_int) {
    WRAP_WINCH.store(true, Ordering::Relaxed);
}

extern "C" fn wrap_on_hangup(_: libc::c_int) {
    WRAP_HANGUP.store(true, Ordering::Relaxed);
}

fn local_window_size() -> Option<(u16, u16)> {
    let mut ws: libc::winsize = unsafe { std::mem::zeroed() };
    // SAFETY: TIOCGWINSZ fills the provided winsize.
    if unsafe { libc::ioctl(libc::STDOUT_FILENO, libc::TIOCGWINSZ, &mut ws) } != 0 {
        return None;
    }
    Some(crate::wrap::clamp_size((ws.ws_col, ws.ws_row)))
}

/// `engramd wrap exec`: start the real agent in a detached holder (so a
/// paired phone can see it) and connect this terminal to it with a raw,
/// UID-verified local attach. Raw bytes never leave the local socket.
pub fn wrap_and_attach(
    dir: &Path,
    real: &str,
    args: &[String],
    (cols, rows): (u16, u16),
) -> Result<i32, WrapAttachError> {
    let before = |e: &dyn std::fmt::Display| WrapAttachError::BeforeAttach(e.to_string());
    let id = random_id();
    let exe = std::env::current_exe().map_err(|e| before(&e))?;
    let size = format!("{cols}x{rows}");
    let mut holder = Command::new(exe);
    holder
        .args(["__pty-holder", &id, "--size", &size, "--origin", "wrapped", "--", real])
        .args(args)
        .env("EDITH_SESSION_ID", &id);
    if let Ok(cwd) = std::env::current_dir() {
        holder.current_dir(cwd);
    }
    let (mut child, _) = spawn_detached_holder(dir, &id, holder).map_err(|e| before(&e))?;
    let client = match PtyAttachClient::connect_raw(dir, &id) {
        Ok(client) => client,
        Err(err) => {
            // Never leave a second copy of the agent running unattended.
            // SAFETY: signalling the holder child we just spawned.
            unsafe { libc::kill(child.id() as libc::pid_t, libc::SIGTERM) };
            let _ = child.wait();
            return Err(before(&err));
        }
    };
    let after = |e: &dyn std::fmt::Display| WrapAttachError::AfterAttach(e.to_string());
    let mode = TerminalMode::raw().map_err(|e| after(&e))?;
    // SAFETY: async-signal-safe handlers that only store to atomics.
    unsafe {
        libc::signal(libc::SIGWINCH, wrap_on_winch as *const () as libc::sighandler_t);
        libc::signal(libc::SIGHUP, wrap_on_hangup as *const () as libc::sighandler_t);
    }
    let writer = Arc::new(Mutex::new(Some(client.try_clone().map_err(|e| after(&e))?)));
    let stdin_writer = Arc::clone(&writer);
    let stdin_eof = Arc::new(AtomicBool::new(false));
    let eof_flag = Arc::clone(&stdin_eof);
    std::thread::spawn(move || {
        let mut stdin = io::stdin().lock();
        let mut buf = [0; pty::MAX_INPUT_BYTES];
        loop {
            match stdin.read(&mut buf) {
                Ok(0) | Err(_) => break,
                Ok(n) => {
                    let mut guard = stdin_writer.lock().unwrap_or_else(|e| e.into_inner());
                    let Some(w) = guard.as_mut() else { break };
                    if w.send_input(&buf[..n]).is_err() {
                        break;
                    }
                }
            }
        }
        eof_flag.store(true, Ordering::Relaxed);
    });
    let mut client = client;
    let _ = client.set_read_timeout(Some(Duration::from_millis(50)));
    let mut out = io::stdout().lock();
    let mut pending_size: Option<(u16, u16)> = None;
    let mut last_resize = Instant::now() - Duration::from_secs(1);
    let detach = |writer: &Mutex<Option<PtyAttachClient>>| {
        if let Some(w) = writer.lock().unwrap_or_else(|e| e.into_inner()).take() {
            let _ = w.detach();
        }
    };
    let code = loop {
        if WRAP_HANGUP.load(Ordering::Relaxed) || stdin_eof.load(Ordering::Relaxed) {
            // The terminal went away; the holder keeps the agent running.
            detach(&writer);
            break 129;
        }
        if WRAP_WINCH.swap(false, Ordering::Relaxed) {
            pending_size = local_window_size();
        }
        // The holder rate-limits resizes, so debounce and send the final size.
        if let Some((c, r)) = pending_size
            && last_resize.elapsed() >= Duration::from_millis(60)
        {
            if let Some(w) = writer.lock().unwrap_or_else(|e| e.into_inner()).as_mut() {
                let _ = w.resize(c, r);
            }
            last_resize = Instant::now();
            pending_size = None;
        }
        match client.read_message() {
            Ok(Some(pty::ControlMessage::RawOutput { bytes })) => {
                if out.write_all(&bytes).and_then(|_| out.flush()).is_err() {
                    detach(&writer);
                    break 1;
                }
            }
            Ok(Some(pty::ControlMessage::Exited { code })) => break code.unwrap_or(1),
            Ok(Some(_)) => {}
            Ok(None) => break 1,
            Err(pty::PtyError::Io(e))
                if matches!(e.kind(), io::ErrorKind::WouldBlock | io::ErrorKind::TimedOut) => {}
            Err(_) => break 1,
        }
    };
    let _ = out.flush();
    drop(mode);
    Ok(code)
}

fn run_pty_holder(
    dir: &Path,
    id: &str,
    config: PtyConfig,
    origin: &str,
    spawned_by: Option<String>,
) -> LiveResult<()> {
    use std::os::unix::fs::PermissionsExt;
    use tokio::signal::unix::{SignalKind, signal};

    validate_pty_session_id(id)?;
    tokio::runtime::Builder::new_current_thread()
        .enable_all()
        .build()?
        .block_on(async {
            let mut terminate = signal(SignalKind::terminate())?;
            let mut interrupt = signal(SignalKind::interrupt())?;
            let mut holder = PtyHolder::spawn(dir, id, config, origin, spawned_by)?;
            // edith-pty binds with 0600 before spawning the command. Publish
            // the detached socket as 0700 only after startup succeeds.
            fs::set_permissions(
                holder.session.socket_path(),
                fs::Permissions::from_mode(0o700),
            )?;
            while !holder.session.is_exited() {
                tokio::select! {
                    _ = terminate.recv() => break,
                    _ = interrupt.recv() => break,
                    _ = tokio::time::sleep(Duration::from_millis(100)) => {}
                }
            }
            drop(holder.sidecar);
            holder.session.shutdown()?;
            Ok(())
        })
}

fn wait_for_holder(child: &mut std::process::Child, path: &Path) -> LiveResult<()> {
    let deadline = Instant::now() + Duration::from_secs(3);
    while Instant::now() < deadline {
        if let Some(status) = child.try_wait()? {
            return Err(format!("PTY holder exited before becoming ready ({status})").into());
        }
        if let Ok(meta) = path.symlink_metadata()
            && meta.file_type().is_socket()
            && meta.uid() == pty::current_euid()
            && meta.mode() & 0o777 == 0o700
        {
            // connect_path verifies the peer UID. An initial frame proves the
            // accept loop is running, even if we observed the bind mid-setup.
            let mut client = match PtyAttachClient::connect_path(path) {
                Err(pty::PtyError::Io(e)) if e.kind() == io::ErrorKind::ConnectionRefused => {
                    std::thread::sleep(Duration::from_millis(10));
                    continue;
                }
                result => result?,
            };
            client.set_read_timeout(Some(deadline.saturating_duration_since(Instant::now())))?;
            if matches!(
                client.read_message()?,
                Some(
                    pty::ControlMessage::Output { .. } | pty::ControlMessage::SnapshotChunk { .. }
                )
            ) {
                return Ok(());
            }
            return Err("PTY holder closed during startup".into());
        }
        std::thread::sleep(Duration::from_millis(10));
    }
    Err("timed out waiting for the detached PTY holder".into())
}

pub(crate) fn spawn_detached_holder(
    dir: &Path,
    id: &str,
    mut holder: Command,
) -> LiveResult<(std::process::Child, PathBuf)> {
    use std::os::unix::process::CommandExt;

    let path = pty::socket_path(dir, id)?;
    pty::ensure_secure_dir(&pty::pty_socket_dir(dir))?;
    if path.try_exists()? {
        return Err("PTY socket already exists".into());
    }
    holder
        .env("ENGRAMD_DATA_DIR", dir)
        .stdin(Stdio::null())
        .stdout(Stdio::null())
        .stderr(Stdio::null());
    // SAFETY: setsid is async-signal-safe and touches only the forked child.
    unsafe {
        holder.pre_exec(|| {
            if libc::setsid() < 0 {
                return Err(io::Error::last_os_error());
            }
            Ok(())
        });
    }
    let mut child = holder.spawn()?;
    if let Err(err) = wait_for_holder(&mut child, &path) {
        let _ = child.kill();
        let _ = child.wait();
        // A failed exec can leave a bound socket behind. Never unlink a
        // non-socket or a listener that another process is serving.
        if path
            .symlink_metadata()
            .is_ok_and(|m| m.file_type().is_socket() && m.uid() == pty::current_euid())
            && UnixStream::connect(&path)
                .is_err_and(|e| e.kind() == io::ErrorKind::ConnectionRefused)
        {
            let _ = fs::remove_file(path.with_extension("meta.json"));
            let _ = fs::remove_file(&path);
        }
        return Err(err);
    }
    Ok((child, path))
}

struct HolderOpts {
    size: Option<(u16, u16)>,
    origin: &'static str,
    spawned_by: Option<String>,
}

/// `__pty-holder <id> [--size CxR] [--origin local|wrapped|remote]
/// [--spawned-by <32hex>] -- <cmd> [args...]`. Each flag at most once; the
/// legacy `__pty-holder <id> -- <cmd>` form still parses.
fn parse_holder_args(args: &[String]) -> LiveResult<(&str, HolderOpts, &String, &[String])> {
    const INVALID: &str = "invalid PTY holder arguments";
    let [id, rest @ ..] = args else {
        return Err(INVALID.into());
    };
    let mut opts = HolderOpts {
        size: None,
        origin: "local",
        spawned_by: None,
    };
    let mut seen = HashSet::new();
    let mut i = 0;
    loop {
        let flag = rest.get(i).ok_or(INVALID)?;
        if flag == "--" {
            i += 1;
            break;
        }
        if !seen.insert(flag.as_str()) {
            return Err(format!("duplicate {flag}").into());
        }
        let value = rest.get(i + 1).ok_or(INVALID)?;
        match flag.as_str() {
            "--size" => {
                let (c, r) = value.split_once('x').ok_or(INVALID)?;
                let (cols, rows): (u16, u16) = (c.parse()?, r.parse()?);
                pty::validate_dimensions(cols, rows)?;
                opts.size = Some((cols, rows));
            }
            "--origin" => {
                opts.origin = ORIGINS
                    .into_iter()
                    .find(|o| o == value)
                    .ok_or("invalid session origin")?;
            }
            "--spawned-by" => {
                if value.len() != 32
                    || !value
                        .bytes()
                        .all(|b| b.is_ascii_digit() || (b'a'..=b'f').contains(&b))
                {
                    return Err("invalid --spawned-by".into());
                }
                opts.spawned_by = Some(value.clone());
            }
            _ => return Err(INVALID.into()),
        }
        i += 2;
    }
    let [cmd, cmd_args @ ..] = &rest[i..] else {
        return Err(INVALID.into());
    };
    if cmd.is_empty() {
        return Err(INVALID.into());
    }
    Ok((id, opts, cmd, cmd_args))
}

fn required_flags<'a, const N: usize>(
    args: &'a [String],
    names: [&str; N],
) -> LiveResult<[&'a str; N]> {
    let mut values = [""; N];
    let mut args = args.iter();
    while let Some(name) = args.next() {
        let i = names
            .iter()
            .position(|&n| n == name)
            .ok_or("unexpected flag")?;
        if !values[i].is_empty() {
            return Err(format!("duplicate {name}").into());
        }
        values[i] = if name == "--confirm" {
            "true"
        } else {
            args.next()
                .filter(|v| !v.trim().is_empty() && !v.starts_with("--"))
                .ok_or_else(|| format!("missing value for {name}"))?
        };
    }
    for (name, value) in names.into_iter().zip(values) {
        if value.is_empty() {
            return Err(format!("missing required {name}").into());
        }
    }
    Ok(values)
}

fn remote_bridge(dir: &Path, args: &[String]) -> LiveResult<()> {
    use hex::FromHex;
    use tokio::signal::unix::{SignalKind, signal};

    let [url, token, route, id] =
        required_flags(args, ["--relay", "--token", "--routing-id", "--session"])?;
    let routing_id =
        <[u8; 32]>::from_hex(route).map_err(|_| "expected a 64-digit hexadecimal routing ID")?;
    let bridge = crate::live_relay::LiveRelayBridge::new(url, token, routing_id)?;
    validate_pty_session_id(id)?;
    let store = DeviceTrustStore::open_readonly(dir)?
        .ok_or("pair a device before starting the relay bridge")?;
    let session = LiveSessionEngine::bridge_session(dir, id)?;
    tokio::runtime::Builder::new_current_thread()
        .enable_all()
        .build()?
        .block_on(async {
            let mut terminate = signal(SignalKind::terminate())?;
            let mut interrupt = signal(SignalKind::interrupt())?;
            bridge
                .run(store, session, async {
                    tokio::select! {
                        _ = terminate.recv() => {}
                        _ = interrupt.recv() => {}
                    }
                })
                .await
        })
}

fn pct_encode_query(raw: &str) -> String {
    let mut out = String::with_capacity(raw.len());
    for b in raw.bytes() {
        if b.is_ascii_alphanumeric() || matches!(b, b'-' | b'_' | b'.' | b'~') {
            out.push(b as char);
        } else {
            out.push_str(&format!("%{b:02X}"));
        }
    }
    out
}

fn format_pairing_url(inv: &PairingInvitation) -> String {
    let mut url = format!(
        "edith://pair?code={}&host={}",
        pct_encode_query(&inv.offer.pairing_code),
        hex::encode(inv.offer.host_x25519_pub),
    );
    if let Some(relay) = inv.relay_url.as_deref().filter(|s| !s.trim().is_empty()) {
        url.push_str("&relay=");
        url.push_str(&pct_encode_query(relay));
    } else if let Some(lan) = inv.lan_url.as_deref().filter(|s| !s.trim().is_empty()) {
        url.push_str("&lan=");
        url.push_str(&pct_encode_query(lan));
    }
    url
}

pub(crate) fn cli(dir: &Path, args: &[String]) -> LiveResult<()> {
    match args[0].as_str() {
        "run" if args.get(1).is_some_and(|arg| arg == "--detach") => {
            let [_, _, sep, cmd, rest @ ..] = args else {
                return Err("usage: engramd run --detach -- <cmd> [args...]".into());
            };
            if sep != "--" || cmd.is_empty() {
                return Err("usage: engramd run --detach -- <cmd> [args...]".into());
            }
            let id = random_id();
            let mut holder = Command::new(std::env::current_exe()?);
            holder.args(["__pty-holder", &id, "--", cmd]).args(rest);
            let (_child, path) = spawn_detached_holder(dir, &id, holder)?;
            println!(
                "{}",
                json!({"session_id": id, "socket_path": path, "detached": true})
            );
        }
        "__pty-holder" => {
            let (id, opts, cmd, rest) = parse_holder_args(&args[1..])?;
            let mut config = PtyConfig {
                program: cmd.clone(),
                args: rest.to_vec(),
                ..PtyConfig::default()
            };
            if let Some((cols, rows)) = opts.size {
                config.cols = cols;
                config.rows = rows;
            }
            // A wrapped session keeps the user's terminal type.
            if let Ok(term) = std::env::var("TERM")
                && !term.is_empty()
                && term.len() <= 64
                && term
                    .bytes()
                    .all(|b| b.is_ascii_alphanumeric() || b"-_.+".contains(&b))
            {
                config.term = term;
            }
            run_pty_holder(dir, id, config, opts.origin, opts.spawned_by)?;
        }
        "run" => {
            let [_, sep, cmd, rest @ ..] = args else {
                return Err("usage: engramd run -- <cmd> [args...]".into());
            };
            if sep != "--" {
                return Err("usage: engramd run -- <cmd> [args...]".into());
            }
            let engine = LiveSessionEngine::run_wrapped_session(
                dir,
                PtyConfig {
                    program: cmd.clone(),
                    args: rest.to_vec(),
                    ..PtyConfig::default()
                },
            )?;
            let Adapter::Pty(PtyHolder { session, sidecar }) = engine.adapter else {
                unreachable!()
            };
            println!(
                "{}",
                json!({"session_id": session.session_id(), "socket_path":session.socket_path()})
            );
            io::stdout().flush()?;
            let code = session.run_holder_until_exit()?;
            // process::exit skips destructors.
            drop(sidecar);
            if let Some(code) = code
                && code != 0
            {
                std::process::exit(code);
            }
        }
        "attach" if args.len() == 2 => attach_cli(dir, &args[1])?,
        "remote-bridge" => remote_bridge(dir, &args[1..])?,
        "enroll" => {
            let mut code: Option<String> = None;
            let mut data: Option<String> = None;
            let mut confirm = false;
            let mut relay_url: Option<String> = std::env::var("ENGRAMD_RELAY_URL")
                .ok()
                .map(|s| s.trim().to_string())
                .filter(|s| !s.is_empty());
            let mut host_id: Option<String> = None;
            let mut i = 1;
            while i < args.len() {
                match args[i].as_str() {
                    "--code" => {
                        i += 1;
                        code = args.get(i).cloned();
                    }
                    "--device-json" => {
                        i += 1;
                        data = args.get(i).cloned();
                    }
                    "--confirm" => confirm = true,
                    "--relay-url" => {
                        i += 1;
                        relay_url = args
                            .get(i)
                            .map(|s| s.trim().to_string())
                            .filter(|s| !s.is_empty());
                    }
                    "--host-id" => {
                        i += 1;
                        host_id = args
                            .get(i)
                            .map(|s| s.trim().to_string())
                            .filter(|s| !s.is_empty());
                    }
                    _ => return Err("usage: engramd enroll --code CODE --device-json JSON --confirm [--relay-url URL] [--host-id NAME]".into()),
                }
                i += 1;
            }
            let (Some(code), Some(data), true) = (code, data, confirm) else {
                return Err("usage: engramd enroll --code CODE --device-json JSON --confirm [--relay-url URL] [--host-id NAME]".into());
            };
            let device: DeviceEnrollment =
                serde_json::from_str(&data).map_err(|_| "invalid device JSON")?;
            let id = hex::encode(device.device_id);
            let label = device.label.clone();
            DeviceTrustStore::open(dir)?.enroll_device(&code, device, true)?;
            let mut route_saved = false;
            if let Some(ref relay) = relay_url {
                let routing_id = crate::live_relay::derive_pairing_routing_id(&code);
                let resolved_host = host_id.unwrap_or_else(crate::admin::computer_name);
                let route = crate::live_relay::RemoteRouteEntry {
                    device_id: id.clone(),
                    relay_url: relay.clone(),
                    routing_id_hex: hex::encode(routing_id),
                    host_id: resolved_host,
                    label,
                };
                crate::live_relay::upsert_remote_route(dir, route)?;
                route_saved = true;
            }
            println!(
                "{}",
                json!({"device_id": id, "enrolled": true, "routeSaved": route_saved})
            );
        }
        "pair" => {
            let mut label = "engramd".to_string();
            let mut qr_ascii = false;
            let mut local_only = false;
            let mut i = 1;
            while i < args.len() {
                match args[i].as_str() {
                    "--label" => {
                        i += 1;
                        let val = args
                            .get(i)
                            .map(String::as_str)
                            .filter(|s| !s.trim().is_empty())
                            .ok_or("usage: engramd pair [--label NAME] [--qr-ascii] [--local-only]")?;
                        label = val.to_string();
                    }
                    "--qr-ascii" => qr_ascii = true,
                    "--local-only" => local_only = true,
                    _ => return Err("usage: engramd pair [--label NAME] [--qr-ascii] [--local-only]".into()),
                }
                i += 1;
            }
            let relay_url = std::env::var("ENGRAMD_RELAY_URL")
                .ok()
                .map(|s| s.trim().to_string())
                .filter(|s| !s.is_empty());
            let mut lan_url = std::env::var("ENGRAMD_LAN_URL")
                .ok()
                .map(|s| s.trim().to_string())
                .filter(|s| !s.is_empty());
            // Preflight QR URL byte length (271-byte V10-L ceiling) BEFORE mutating trust store.
            if qr_ascii {
                let probe_code = "0".repeat(32);
                let probe_host = "0".repeat(64);
                let make_probe_url = |r: Option<&str>, l: Option<&str>| {
                    let mut u = format!("edith://pair?code={probe_code}&host={probe_host}");
                    if let Some(rv) = r {
                        u.push_str("&relay=");
                        u.push_str(&pct_encode_query(rv));
                    } else if let Some(lv) = l {
                        u.push_str("&lan=");
                        u.push_str(&pct_encode_query(lv));
                    }
                    u
                };
                if make_probe_url(relay_url.as_deref(), lan_url.as_deref()).len() > 271 {
                    if relay_url.is_none() && lan_url.is_some() {
                        lan_url = None;
                    }
                    if make_probe_url(relay_url.as_deref(), lan_url.as_deref()).len() > 271 {
                        return Err("pairing URL exceeds 271-byte QR limit; shorten ENGRAMD_RELAY_URL or omit --qr-ascii".into());
                    }
                }
            }
            let invitation = DeviceTrustStore::open(dir)?.create_pairing_offer(
                &label,
                relay_url.clone(),
                lan_url,
                300_000,
            )?;
            let mut out = serde_json::to_value(&invitation)?;
            let gateway_offer = if local_only {
                None
            } else {
                match crate::admin::publish_gateway_pairing_offer_cli(
                    dir,
                    &invitation,
                    &label,
                    relay_url.as_deref(),
                ) {
                    Ok(opt) => opt,
                    Err(e) => {
                        eprintln!("[engramd] warning: gateway offer publish failed ({e}); keeping local invitation");
                        None
                    }
                }
            };
            if let Some(obj) = out.as_object_mut() {
                obj.insert("gatewayPublished".into(), json!(gateway_offer.is_some()));
                if let Some(gw) = gateway_offer {
                    if let Some(id) = gw.get("offerId") {
                        obj.insert("offerId".into(), id.clone());
                    }
                }
            }
            println!("{}", serde_json::to_string(&out)?);
            if qr_ascii {
                let pairing_url = format_pairing_url(&invitation);
                let qr = crate::qr_ascii::render_qr_utf8(&pairing_url)
                    .map_err(|e| e.to_string())?;
                println!("\n{qr}\n");
                println!("Pairing URL:  {pairing_url}");
                println!("Pairing Code: {}", invitation.offer.pairing_code);
            }
        }
        "remote-status" if args.len() == 1 => {
            let trust = DeviceTrustStore::open_readonly(dir)?;
            let (ed_hex, x_hex, paired_devices) = match trust {
                Some(store) => {
                    let (ed, x) = store.host_public_keys();
                    (
                        Some(hex::encode(ed)),
                        Some(hex::encode(x)),
                        store.devices().iter().filter(|d| !d.revoked).count(),
                    )
                }
                None => (None, None, 0),
            };
            println!(
                "{}",
                json!({"host_ed25519_pub": ed_hex, "host_x25519_pub": x_hex,
                "paired_devices": paired_devices,
                "active_pty_sessions": active_pty_sessions(dir)?, "autonomy_default": DEFAULT_AUTONOMY})
            );
        }
        _ => return Err("invalid arguments. See engramd --help".into()),
    }
    Ok(())
}

/// Internal lifecycle / hook event names that must never be displayed as
/// user-facing session activity summaries.
pub(crate) fn is_internal_hook_event_name(s: &str) -> bool {
    let trimmed = s.trim();
    if trimmed.is_empty() {
        return false;
    }
    matches!(
        trimmed.to_ascii_lowercase().as_str(),
        "liveprocess"
            | "preinvocation"
            | "posttooluse"
            | "posttoolusefailure"
            | "pretooluse"
            | "sessionstart"
            | "sessionend"
            | "idebridge"
            | "stop"
            | "userpromptsubmit"
            | "notification"
            | "subagentstop"
    )
}

fn sanitize_observed_summary(summary: Option<&str>) -> Option<String> {
    let raw = summary?.trim();
    if raw.is_empty() || is_internal_hook_event_name(raw) {
        return None;
    }
    Some(raw.to_string())
}

#[cfg(test)]
mod tests {
    use super::*;
    use proto::{DecisionGate, GateEvaluation::*, SignatureAlgorithm::*, SignedGateDecision};

    struct TestDir(PathBuf);

    impl TestDir {
        fn new() -> Self {
            // Leave space for the hashed socket name on macOS.
            let path = PathBuf::from(format!("/tmp/engram-s4-{}", random_id()));
            fs::DirBuilder::new().mode(0o700).create(&path).unwrap();
            Self(path)
        }

        fn store(&self) -> DeviceTrustStore {
            DeviceTrustStore::open_scoped(&self.0, "ws", "tester").unwrap()
        }
    }

    impl Drop for TestDir {
        fn drop(&mut self) {
            let _ = fs::remove_dir_all(&self.0);
        }
    }

    #[test]
    fn detached_holder_survives_launch_and_cleans_up_on_sigterm() {
        const CHILD_ID: &str = "ENGRAMD_TEST_PTY_HOLDER_ID";
        // Unit tests re-exec the test harness, so dispatch the same internal
        // command here that the installed binary receives through main.
        if let Ok(id) = std::env::var(CHILD_ID) {
            assert_eq!(
                unsafe { libc::getsid(0) },
                std::process::id() as libc::pid_t
            );
            cli(
                &crate::default_data_dir(),
                &[
                    "__pty-holder".into(),
                    id,
                    "--".into(),
                    "/bin/sleep".into(),
                    "10".into(),
                ],
            )
            .unwrap();
            return;
        }
        let dir = TestDir::new();
        let id = random_id();
        let mut holder = Command::new(std::env::current_exe().unwrap());
        holder
            .args([
                "--exact",
                "live_control::tests::detached_holder_survives_launch_and_cleans_up_on_sigterm",
            ])
            .env(CHILD_ID, &id);
        let (mut child, path) = spawn_detached_holder(&dir.0, &id, holder).unwrap();
        let pid = child.id() as libc::pid_t;
        assert_eq!(path.symlink_metadata().unwrap().mode() & 0o777, 0o700);
        let sidecar = path.with_extension("meta.json");
        assert_eq!(sidecar.symlink_metadata().unwrap().mode() & 0o777, 0o600);
        let sessions = discover_live_pty_sessions(&dir.0);
        assert_eq!(sessions.len(), 1);
        assert_eq!(sessions[0].session_id, id);
        assert_eq!(sessions[0].command, "/bin/sleep");
        let peer = UnixStream::connect(&path).unwrap();
        pty::verify_peer_uid(&peer, pty::current_euid()).unwrap();
        drop(peer);
        assert!(child.try_wait().unwrap().is_none());
        // SAFETY: this is the unreaped child we just spawned.
        assert_eq!(unsafe { libc::kill(pid, libc::SIGTERM) }, 0);
        let deadline = Instant::now() + Duration::from_secs(3);
        while child.try_wait().unwrap().is_none() {
            assert!(Instant::now() < deadline, "holder failed to stop");
            std::thread::sleep(Duration::from_millis(10));
        }
        assert!(child.wait().unwrap().success());
        assert!(!path.exists());
        assert!(!sidecar.exists());
    }

    #[test]
    fn wrapped_pty_discovery_requires_private_matching_metadata_and_live_socket() {
        use std::os::unix::fs::{PermissionsExt, symlink};

        let dir = TestDir::new();
        let holder = LiveSessionEngine::run_wrapped_session(
            &dir.0,
            PtyConfig {
                program: "/bin/sh".into(),
                args: vec!["-c".into(), "read line".into()],
                cwd: Some(dir.0.clone()),
                ..PtyConfig::default()
            },
        )
        .unwrap();
        let socket = pty::socket_path(&dir.0, holder.session_id()).unwrap();
        let path = socket.with_extension("meta.json");
        let stat = path.symlink_metadata().unwrap();
        assert!(stat.is_file());
        assert_eq!(stat.uid(), pty::current_euid());
        assert_eq!(stat.mode() & 0o7777, 0o600);
        let entries = discover_live_pty_sessions(&dir.0);
        assert_eq!(entries.len(), 1);
        let meta = &entries[0];
        assert_eq!(meta.session_id, holder.session_id());
        assert_eq!(meta.command, "/bin/sh");
        assert_eq!(meta.cwd, dir.0.to_string_lossy());
        assert!(meta.started_at_ms > 0);
        assert_eq!(
            serde_json::from_slice::<Value>(&fs::read(&path).unwrap()).unwrap(),
            json!(meta)
        );

        fs::set_permissions(&path, fs::Permissions::from_mode(0o644)).unwrap();
        assert!(discover_live_pty_sessions(&dir.0).is_empty());
        fs::set_permissions(&path, fs::Permissions::from_mode(0o600)).unwrap();
        let other = socket.with_file_name("0000000000000000.meta.json");
        fs::rename(&path, &other).unwrap();
        symlink(&other, &path).unwrap();
        assert!(discover_live_pty_sessions(&dir.0).is_empty());
        fs::rename(&other, &path).unwrap();
        drop(holder);
        assert!(!path.exists() && !socket.exists());

        // A crashed holder can leave both files behind.
        drop(pty::bind_secure_listener(&socket).unwrap());
        fs::write(&path, serde_json::to_vec(meta).unwrap()).unwrap();
        fs::set_permissions(&path, fs::Permissions::from_mode(0o600)).unwrap();
        assert!(discover_live_pty_sessions(&dir.0).is_empty());
    }

    #[test]
    fn attached_bridge_resyncs_after_viewer_backpressure() {
        let dir = TestDir::new();
        let id = random_id();
        let _holder = PtySession::spawn(
            &dir.0,
            &id,
            PtyConfig {
                program: "/bin/sh".into(),
                args: vec!["-c".into(), "read line".into()],
                ..PtyConfig::default()
            },
        )
        .unwrap();
        let mut attached = AttachedPty::connect(&dir.0, &id).unwrap();
        for _ in 0..AttachedPty::QUEUE_SIZE {
            pty::write_frame(&mut attached.socket, &pty::ControlMessage::RequestSnapshot).unwrap();
        }
        let deadline = Instant::now() + Duration::from_secs(3);
        while !attached.resync.load(Ordering::Acquire) {
            assert!(Instant::now() < deadline);
            std::thread::sleep(Duration::from_millis(5));
        }
        let patch = attached.take_frame().unwrap().unwrap().patch;
        patch.validate().unwrap();
        assert_eq!(patch.base_rev, None);
        assert!(!attached.resync.load(Ordering::Acquire));
    }

    #[test]
    fn holder_requires_a_generated_session_id() {
        for invalid in ["", "../", &"1".repeat(31), &"x".repeat(32), &"0".repeat(33)] {
            assert!(validate_pty_session_id(invalid).is_err());
        }
        assert!(validate_pty_session_id(&random_id()).is_ok());
    }

    fn enrollment(secret: &proto::StaticSecret, alg: SignatureAlgorithm) -> DeviceEnrollment {
        let verify_key_bytes = match alg {
            Ed25519 => ed25519_dalek::SigningKey::from_bytes(&[11; 32])
                .verifying_key()
                .to_bytes()
                .to_vec(),
            EcdsaP256 => p256::ecdsa::SigningKey::from_slice(&[12; 32])
                .unwrap()
                .verifying_key()
                .to_encoded_point(true)
                .as_bytes()
                .to_vec(),
        };
        DeviceEnrollment {
            device_id: rand::random(),
            label: "phone".into(),
            display_profile: DisplayProfile::RichMobile,
            sig_alg: alg,
            verify_key_bytes,
            x25519_pub: proto::PublicKey::from(secret).to_bytes(),
            caps: REMOTE_GRANTABLE,
        }
    }

    fn offer(store: &mut DeviceTrustStore) -> String {
        store
            .create_pairing_offer("laptop", None, None, 300_000)
            .unwrap()
            .offer
            .pairing_code
    }

    fn op() -> OperationSpec {
        OperationSpec {
            harness: "codex".into(),
            tool_name: "exec".into(),
            argv: vec!["codex".into(), "app-server".into()],
            cwd: None,
            repo: Some("project".into()),
            target_path: None,
            content_sha256: None,
            env_delta: vec![],
        }
    }

    fn spawn_op() -> OperationSpec {
        OperationSpec {
            harness: "codex".into(),
            tool_name: "Spawn".into(),
            argv: vec!["codex".into()],
            cwd: Some("/Users/dev/project".into()),
            repo: None,
            target_path: None,
            content_sha256: None,
            env_delta: vec![],
        }
    }

    fn native() -> LiveSessionEngine {
        LiveSessionEngine::native("thread", Harness::Codex, io::sink()).unwrap()
    }

    struct Controller {
        device: DeviceEnrollment,
        secret: proto::StaticSecret,
        peer: RemotePeer,
        transport: proto::Transport,
        seq: u64,
        host: [u8; 32],
        executed: Vec<Operation>,
    }

    impl Controller {
        fn pair(
            store: &mut DeviceTrustStore,
            alg: SignatureAlgorithm,
            caps: DeviceCaps,
            profile: DisplayProfile,
        ) -> Self {
            let secret = proto::generate_static_secret(&mut OsRng).unwrap();
            let mut device = enrollment(&secret, alg);
            device.caps = caps;
            device.display_profile = profile;
            let code = offer(store);
            store.enroll_device(&code, device.clone(), true).unwrap();
            let (host, x) = store.host_public_keys();
            let (init, msg1) = proto::NoiseInitiator::start(&secret, x, &mut OsRng).unwrap();
            let (peer, msg2) = store.respond(&msg1).unwrap();
            let transport = init.finish(&msg2).unwrap();
            Self {
                device,
                secret,
                peer,
                transport,
                host,
                seq: 0,
                executed: vec![],
            }
        }

        fn phone(store: &mut DeviceTrustStore) -> Self {
            Self::pair(
                store,
                Ed25519,
                REMOTE_GRANTABLE,
                DisplayProfile::RichMobile,
            )
        }

        fn gate(
            &self,
            store: &mut DeviceTrustStore,
            s: &LiveSessionEngine,
            ttl: Option<i64>,
        ) -> DecisionGate {
            let route = store
                .route_operation(
                    s,
                    self.device.device_id,
                    op(),
                    OperationClass::Deploy,
                    true,
                    ttl,
                )
                .unwrap();
            let OperationRoute::Pending(gate) = route else {
                panic!("deploy must be gated");
            };
            gate
        }

        fn sign(
            &self,
            s: &LiveSessionEngine,
            gate: &DecisionGate,
            decision: GateDecision,
            nonce: Option<[u8; 16]>,
        ) -> SignedGateDecision {
            let mut d = gate
                .new_decision(
                    decision,
                    self.device.device_id,
                    self.device.sig_alg,
                    &mut OsRng,
                )
                .unwrap();
            if let Some(nonce) = nonce {
                d.nonce = nonce;
            }
            let bytes =
                proto::canonical_gate_signing_bytes(&s.context(&self.host, gate.boot_epoch), &d);
            d.signature = match self.device.sig_alg {
                Ed25519 => {
                    proto::sign_ed25519(&ed25519_dalek::SigningKey::from_bytes(&[11; 32]), &bytes)
                }
                EcdsaP256 => proto::sign_p256(
                    &p256::ecdsa::SigningKey::from_slice(&[12; 32]).unwrap(),
                    &bytes,
                ),
            };
            d
        }

        fn frame(&mut self, s: &LiveSessionEngine, cmd: ControlCmd) -> Vec<u8> {
            self.seq += 1;
            let envelope = proto::Envelope {
                session_id: s.id.clone(),
                session_epoch: s.epoch,
                seq: self.seq,
                timestamp_ms: 0,
                body: MessageBody::Control(cmd),
            };
            self.transport
                .encrypt(&proto::encode_envelope(&envelope, self.device.display_profile).unwrap())
                .unwrap()
        }

        fn send(
            &mut self,
            store: &mut DeviceTrustStore,
            s: &mut LiveSessionEngine,
            cmd: ControlCmd,
        ) -> LiveResult<MessageBody> {
            let frame = self.frame(s, cmd);
            let responses =
                s.handle_encrypted_command(store, &mut self.peer, &frame, |action| {
                    self.executed.push(action);
                    Ok(())
                })?;
            // RichMobile snapshots are followed by Terminal(Style) overlays.
            assert!(!responses.is_empty());
            let plain = self.transport.decrypt(&responses[0])?;
            for extra in &responses[1..] {
                let plain = self.transport.decrypt(extra)?;
                let env = proto::decode_envelope(&plain, self.device.display_profile)?.unwrap();
                assert!(matches!(env.body, MessageBody::Terminal(proto::TerminalExt::Style(_))));
                assert_eq!(self.device.display_profile, DisplayProfile::RichMobile);
            }
            let reply = proto::decode_envelope(&plain, self.device.display_profile)?.unwrap();
            assert_eq!((&reply.session_id, reply.session_epoch), (&s.id, s.epoch));
            Ok(reply.body)
        }
    }

    fn decide(d: &SignedGateDecision) -> ControlCmd {
        ControlCmd::Decide {
            command_id: rand::random(),
            decision: d.clone(),
        }
    }

    fn clear(d: &SignedGateDecision) -> ControlCmd {
        ControlCmd::ClearTaint {
            command_id: rand::random(),
            decision: d.clone(),
        }
    }

    #[test]
    fn private_pairing_is_scoped_confirmed_and_single_use_across_processes() {
        let dir = TestDir::new();
        let mut first = dir.store();
        let host = first.host_public_keys();
        let mut second = dir.store();
        assert!(DeviceTrustStore::open_scoped(&dir.0, "other", "tester").is_err());
        let secret = proto::generate_static_secret(&mut OsRng).unwrap();
        let device = enrollment(&secret, Ed25519);
        let (_, msg1) = proto::NoiseInitiator::start(&secret, host.1, &mut OsRng).unwrap();
        assert!(second.respond(&msg1).is_err());
        let code = offer(&mut first);
        let path = dir.0.join(TRUST_FILE);
        assert!(!fs::read_to_string(&path).unwrap().contains(&code));
        assert!(second.enroll_device(&code, device.clone(), false).is_err());
        assert!(second.enroll_device("wrong", device.clone(), true).is_err());
        second.enroll_device(&code, device.clone(), true).unwrap();
        let other = enrollment(
            &proto::generate_static_secret(&mut OsRng).unwrap(),
            EcdsaP256,
        );
        assert!(first.enroll_device(&code, other.clone(), true).is_err());
        let duplicate = DeviceEnrollment {
            x25519_pub: device.x25519_pub,
            ..other
        };
        let new_code = offer(&mut first);
        assert!(first.enroll_device(&new_code, duplicate, true).is_err());
        let reopened = dir.store();
        assert_eq!(reopened.host_public_keys(), host);
        assert_eq!(reopened.devices().len(), 1);
        assert_eq!(reopened.devices()[0].device.device_id, device.device_id);
        assert_eq!(path.metadata().unwrap().mode() & 0o777, 0o600);
        first.revoke_device(device.device_id).unwrap();
        assert!(dir.store().devices()[0].revoked);
        assert!(second.respond(&msg1).is_err());
    }

    #[test]
    fn capabilities_and_tiers_both_restrict_commands() {
        use ControlTier::*;
        let command_id = [1; 16];
        let input = ControlCmd::PtyInput {
            command_id,
            data: vec![1],
        };
        let resize = ControlCmd::Resize {
            command_id,
            cols: 80,
            rows: 25,
        };
        let interrupt = ControlCmd::Interrupt { command_id };
        for cmd in [&input, &resize] {
            assert!(authorize_command(DeviceCaps::STEER, LivePty, cmd).is_err());
            assert!(authorize_command(DeviceCaps::PTY_WRITE, LivePty, cmd).is_ok());
            assert!(authorize_command(DeviceCaps::all(), ObservedHook, cmd).is_err());
            assert!(authorize_command(DeviceCaps::all(), NativeRpc, cmd).is_err());
        }
        assert!(authorize_command(DeviceCaps::STEER, LivePty, &interrupt).is_err());
        assert!(authorize_command(DeviceCaps::STEER, NativeRpc, &interrupt).is_ok());
        assert!(authorize_command(DeviceCaps::all(), ObservedHook, &interrupt).is_err());
        for (cap, cmd) in [
            (
                DeviceCaps::ADMIN,
                ControlCmd::SetAutonomy {
                    command_id,
                    level: AutonomyLevel::Autopilot,
                },
            ),
            (
                DeviceCaps::SPAWN,
                ControlCmd::Spawn {
                    command_id,
                    operation: op(),
                },
            ),
            (
                DeviceCaps::SPAWN,
                ControlCmd::Handoff {
                    command_id,
                    target: "agent".into(),
                },
            ),
            (
                DeviceCaps::STEER,
                ControlCmd::Steer {
                    command_id,
                    text: "hello".into(),
                },
            ),
        ] {
            assert!(authorize_command(DeviceCaps::all() - cap, NativeRpc, &cmd).is_err());
            assert!(authorize_command(cap, NativeRpc, &cmd).is_ok());
        }
        assert!(authorize_command(DeviceCaps::all() - DeviceCaps::SPAWN, LivePty, &ControlCmd::Handoff { command_id, target: "host".into() }).is_err());
        assert!(authorize_command(DeviceCaps::SPAWN, LivePty, &ControlCmd::Handoff { command_id, target: "host".into() }).is_ok());
        assert!(authorize_command(DeviceCaps::STEER, LivePty, &ControlCmd::Steer { command_id, text: "hello".into() }).is_err());
        assert!(authorize_command(DeviceCaps::PTY_WRITE, LivePty, &ControlCmd::Steer { command_id, text: "hello".into() }).is_err());
        assert!(authorize_command(DeviceCaps::STEER | DeviceCaps::PTY_WRITE, LivePty, &ControlCmd::Steer { command_id, text: "hello".into() }).is_ok());
        assert_eq!(
            sanitize_pty_steer_input("  fix\nthe\x1b[31m\tbug\r\n  ").unwrap(),
            b"fix the[31m bug\r".to_vec()
        );
        assert!(sanitize_pty_steer_input("   \r\n\x00  ").is_err());
    }

    #[test]
    fn noise_ik_binds_peer_signature_operation_and_nonce_before_dispatch() {
        let dir = TestDir::new();
        let mut store = dir.store();
        let mut a = Controller::phone(&mut store);
        let mut b = Controller::phone(&mut store);
        let mut s = native();
        let gate = a.gate(&mut store, &s, None);
        let d = a.sign(&s, &gate, GateDecision::Approve, None);
        assert_eq!(gate.gate_id.len(), 32);
        assert!(b.send(&mut store, &mut s, decide(&d)).is_err());
        assert!(a.send(&mut store, &mut s, clear(&d)).is_err());
        let mut bad = d.clone();
        bad.signature.bytes[0] ^= 1;
        assert!(a.send(&mut store, &mut s, decide(&bad)).is_err());
        let mut bad = d.clone();
        bad.operation_digest[0] ^= 1;
        assert!(a.send(&mut store, &mut s, decide(&bad)).is_err());
        let mut bad = d.clone();
        bad.gate_expires_at_ms += 10000;
        assert!(a.send(&mut store, &mut s, decide(&bad)).is_err());
        assert_eq!(
            store.gate_state(&gate.gate_id).unwrap(),
            Some(GateState::Pending)
        );
        assert!(a.executed.is_empty() && b.executed.is_empty());
        let cmd = decide(&d);
        let response = a.send(&mut store, &mut s, cmd.clone()).unwrap();
        assert!(matches!(
            response,
            MessageBody::Event(proto::AgentEvent::GateResolved {
                decision: GateDecision::Approve,
                ..
            })
        ));
        assert_eq!(
            store.gate_state(&gate.gate_id).unwrap(),
            Some(GateState::Approved)
        );
        assert!(a.send(&mut store, &mut s, cmd).is_err());
        assert!(a.send(&mut store, &mut s, decide(&d)).is_err());
        let next = a.gate(&mut store, &s, None);
        let replay = a.sign(&s, &next, GateDecision::Approve, Some(d.nonce));
        let err = a.send(&mut store, &mut s, decide(&replay)).unwrap_err();
        assert_eq!(
            err.downcast_ref::<proto::GateError>(),
            Some(&proto::GateError::Replay)
        );
        let deny = a.sign(&s, &next, GateDecision::Deny, None);
        a.send(&mut store, &mut s, decide(&deny)).unwrap();
        assert_eq!(
            store.gate_state(&next.gate_id).unwrap(),
            Some(GateState::Denied)
        );
        assert_eq!(a.executed, vec![Operation::Native(op())]);
    }

    #[test]
    fn p256_approval_and_rollback_invalidate_all_pending_gates() {
        let dir = TestDir::new();
        let mut store = dir.store();
        let mut c = Controller::pair(
            &mut store,
            EcdsaP256,
            DeviceCaps::VIEW | DeviceCaps::DECIDE,
            DisplayProfile::Epaper296x128,
        );
        let mut s = native();
        let before = now_ms();
        let gate = c.gate(&mut store, &s, None);
        assert!((before + 60_000..=now_ms() + 60_000).contains(&gate.expires_at_ms));
        let d = c.sign(&s, &gate, GateDecision::Approve, None);
        c.send(&mut store, &mut s, decide(&d)).unwrap();
        assert_eq!(c.executed.len(), 1);
        let g1 = c.gate(&mut store, &s, None);
        let g2 = c.gate(&mut store, &native(), None);
        let old = c.sign(&s, &g1, GateDecision::Approve, None);
        assert!(store.gates.observe_clock(before - 1).is_err());
        for id in [&g1.gate_id, &g2.gate_id] {
            assert_eq!(store.gate_state(id).unwrap(), Some(GateState::Expired));
        }
        assert_ne!(c.gate(&mut store, &s, None).boot_epoch, g1.boot_epoch);
        assert!(c.send(&mut store, &mut s, decide(&old)).is_err());
    }

    #[test]
    fn deadline_and_revocation_are_authoritative_even_on_active_transport() {
        let dir = TestDir::new();
        let mut store = dir.store();
        let mut c = Controller::phone(&mut store);
        let mut s = native();
        assert!(
            store
                .route_operation(
                    &s,
                    c.device.device_id,
                    op(),
                    OperationClass::Exec,
                    true,
                    Some(300_001)
                )
                .is_err()
        );
        let expired = c.gate(&mut store, &s, Some(1));
        let d = c.sign(&s, &expired, GateDecision::Approve, None);
        std::thread::sleep(Duration::from_millis(3));
        assert!(c.send(&mut store, &mut s, decide(&d)).is_err());
        assert_eq!(
            store.gate_state(&expired.gate_id).unwrap(),
            Some(GateState::Expired)
        );
        let live = c.gate(&mut store, &s, None);
        let approve = c.sign(&s, &live, GateDecision::Approve, None);
        dir.store().revoke_device(c.device.device_id).unwrap();
        assert!(c.send(&mut store, &mut s, decide(&approve)).is_err());
        assert_eq!(
            store.gate_state(&live.gate_id).unwrap(),
            Some(GateState::Denied)
        );
        assert!(matches!(c.peer.connection, Connection::Closed));
        assert!(c.executed.is_empty());
    }

    #[test]
    fn sticky_taint_requires_a_fresh_explicit_clear_approval() {
        let dir = TestDir::new();
        let mut store = dir.store();
        let mut c = Controller::phone(&mut store);
        let mut s = native();
        // ADMIN is never grantable, so autonomy can only change locally.
        assert!(
            c.send(
                &mut store,
                &mut s,
                ControlCmd::SetAutonomy {
                    command_id: [1; 16],
                    level: AutonomyLevel::Autopilot,
                },
            )
            .is_err()
        );
        s.autonomy = AutonomyLevel::Autopilot;
        assert_eq!(s.evaluate(OperationClass::Exec, true), Allow);
        s.observe_taint(TaintFlags::UNTRUSTED_FILE);
        s.observe_taint(TaintFlags::UNTRUSTED_NETWORK);
        s.observe_taint(TaintFlags::empty());
        let flags = TaintFlags::UNTRUSTED_FILE | TaintFlags::UNTRUSTED_NETWORK;
        assert_eq!(s.taint(), flags);
        assert_eq!(s.evaluate(OperationClass::Exec, true), RequireApproval);
        let normal = c.gate(&mut store, &s, None);
        let approve = c.sign(&s, &normal, GateDecision::Approve, None);
        c.send(&mut store, &mut s, decide(&approve)).unwrap();
        assert_eq!(s.taint(), flags);
        let gate = store.request_clear_taint(&s, c.device.device_id).unwrap();
        let d = c.sign(&s, &gate, GateDecision::Approve, None);
        assert!(c.send(&mut store, &mut s, decide(&d)).is_err());
        let mut forged = d.clone();
        forged.signature.bytes.fill(0);
        assert!(c.send(&mut store, &mut s, clear(&forged)).is_err());
        s.observe_taint(TaintFlags::UNTRUSTED_FILE);
        assert!(c.send(&mut store, &mut s, clear(&d)).is_err());
        assert_eq!(s.taint(), flags);
        let fresh = store.request_clear_taint(&s, c.device.device_id).unwrap();
        let d = c.sign(&s, &fresh, GateDecision::Approve, None);
        c.send(&mut store, &mut s, clear(&d)).unwrap();
        assert_eq!(s.taint(), TaintFlags::empty());
        assert_eq!(s.evaluate(OperationClass::Exec, true), Allow);
        assert_eq!(s.evaluate(OperationClass::Deploy, true), RequireApproval);
        assert_eq!(c.executed.len(), 1);
    }

    #[test]
    fn encrypted_pty_rejects_viewer_writes_and_emits_real_shell_patch() {
        let dir = TestDir::new();
        let mut store = dir.store();
        let mut viewer = Controller::pair(
            &mut store,
            Ed25519,
            DeviceCaps::VIEW,
            DisplayProfile::RichMobile,
        );
        let mut writer = Controller::phone(&mut store);
        let mut s = LiveSessionEngine::run_wrapped_session(
            &dir.0,
            PtyConfig {
                program: "/bin/sh".into(),
                args: vec!["-c".into(), "read n; echo ANSWER_$((n+2))".into()],
                ..PtyConfig::default()
            },
        )
        .unwrap();
        assert_eq!(s.tier(), ControlTier::LivePty);
        assert_eq!(active_pty_sessions(&dir.0).unwrap(), 1);
        let first = s.take_patch().unwrap().unwrap();
        assert!(first.base_rev.is_none());
        let input = ControlCmd::PtyInput {
            command_id: [3; 16],
            data: b"40\n".to_vec(),
        };
        assert!(viewer.send(&mut store, &mut s, input.clone()).is_err());
        let resize = ControlCmd::Resize {
            command_id: [4; 16],
            cols: 100,
            rows: 30,
        };
        writer.send(&mut store, &mut s, resize).unwrap();
        let snap = viewer
            .send(
                &mut store,
                &mut s,
                ControlCmd::RequestSnapshot {
                    command_id: [5; 16],
                },
            )
            .unwrap();
        assert!(
            matches!(snap,MessageBody::Event(proto::AgentEvent::Output(proto::OutputPayload::TerminalPatch(p))) if p.cols==100 && p.base_rev.is_none())
        );
        writer.send(&mut store, &mut s, input.clone()).unwrap();
        assert!(writer.send(&mut store, &mut s, input).is_err());
        assert_eq!(
            s.pty()
                .unwrap()
                .wait_for_exit(Duration::from_secs(5))
                .unwrap(),
            Some(0)
        );
        let patch = s.take_patch().unwrap().unwrap();
        patch.validate().unwrap();
        // A resize always yields a full frame at a fresh revision, so a
        // viewer never drops it as stale or applies a cols-changing delta.
        assert_eq!(patch.base_rev, None);
        assert!(patch.rev > first.rev);
        assert_eq!(patch.cols, 100);
        assert!(
            patch
                .dirty_rows
                .iter()
                .any(|r| r.text.contains("ANSWER_42"))
        );
    }

    #[test]
    fn encrypted_spawn_requires_gate_and_ignores_transport_replay() {
        let dir = TestDir::new();
        let mut store = dir.store();
        let mut c = Controller::phone(&mut store);
        let mut s = native();
        let frame = c.frame(
            &s,
            ControlCmd::Spawn {
                command_id: [1; 16],
                operation: spawn_op(),
            },
        );
        let response = s
            .handle_encrypted_command(&mut store, &mut c.peer, &frame, |_| panic!("not approved"))
            .unwrap();
        let msg = proto::decode_envelope(
            &c.transport.decrypt(&response[0]).unwrap(),
            DisplayProfile::RichMobile,
        )
        .unwrap()
        .unwrap();
        let MessageBody::Event(proto::AgentEvent::DecisionGate(gate)) = msg.body else {
            panic!("missing gate");
        };
        assert!(
            s.handle_encrypted_command(&mut store, &mut c.peer, &frame, |_| panic!())
                .is_err()
        );
        let decision = c.sign(&s, &gate, GateDecision::Approve, None);
        c.send(&mut store, &mut s, decide(&decision)).unwrap();
        assert_eq!(c.executed, vec![Operation::Spawn(spawn_op())]);
    }

    #[test]
    fn spawn_rejects_shell_traversal_and_dangerous_env() {
        let engramd = |argv: Vec<String>| OperationSpec {
            harness: argv[0].clone(),
            argv,
            ..spawn_op()
        };
        let bad_cases = [
            OperationSpec { argv: vec!["sh".into(), "-c".into(), "id".into()], ..spawn_op() },
            // The daemon itself can never be spawned remotely (enroll/auth/pair).
            engramd(vec!["engramd".into()]),
            engramd(vec!["engramd".into(), "enroll".into(), "--confirm".into()]),
            engramd(vec!["/tmp/x/engramd".into()]),
            engramd(vec!["muse".into()]),
            engramd(vec!["grokbot".into()]),
            // Paths are not agent ids, even with an allowlisted file name.
            engramd(vec!["/tmp/x/claude".into()]),
            OperationSpec { argv: vec!["codex".into(), "--dangerously-bypass-approvals-and-sandbox".into()], ..spawn_op() },
            OperationSpec { cwd: Some("/tmp/../etc".into()), ..spawn_op() },
            OperationSpec { cwd: Some("relative/dir".into()), ..spawn_op() },
            OperationSpec { env_delta: vec![("DYLD_INSERT_LIBRARIES".into(), "/tmp/x.dylib".into())], ..spawn_op() },
            OperationSpec { env_delta: vec![("LD_PRELOAD".into(), "/tmp/x.so".into())], ..spawn_op() },
            OperationSpec { env_delta: vec![("NODE_OPTIONS".into(), "--require x".into())], ..spawn_op() },
            op(),
        ];
        for bad in bad_cases {
            assert!(validate_spawn_operation(&bad).is_err(), "expected reject: {:?}", bad);
        }
        assert!(validate_spawn_operation(&spawn_op()).is_ok());
        assert!(is_dangerous_env_key("DYLD_INSERT_LIBRARIES") && is_dangerous_env_key("PYTHONPATH"));
        assert_eq!(
            sanitize_summary("git \u{202E}status\u{200B} ok"),
            "git \u{FFFD}status\u{FFFD} ok"
        );
        assert_eq!(
            sanitize_summary("Updated message for the thread:\n> since the india switch\r\n\tnow"),
            "Updated message for the thread: > since the india switch now"
        );
        assert_eq!(
            sanitize_summary("bad\u{0000}ctrl\u{001B}[31m"),
            "bad\u{FFFD}ctrl\u{FFFD}[31m"
        );
    }

    #[test]
    fn open_readonly_does_not_create_trust_store() {
        let dir = TestDir::new();
        let nested = dir.0.join("missing");
        assert!(DeviceTrustStore::open_readonly(&nested).unwrap().is_none());
        assert!(!nested.exists());
    }

    #[test]
    fn native_steering_is_bound_to_host_thread_epoch_and_command_id_across_reconnect() {
        let dir = TestDir::new();
        let mut store = dir.store();
        let mut c = Controller::phone(&mut store);
        let path = dir.0.join("input.ndjson");
        let mut s =
            LiveSessionEngine::native("thread", Harness::Codex, File::create_new(&path).unwrap())
                .unwrap();
        let cmd = ControlCmd::Steer {
            command_id: [7; 16],
            text: "continue".into(),
        };
        let wrong_epoch = c.frame(&native(), cmd.clone());
        assert!(
            s.handle_encrypted_command(&mut store, &mut c.peer, &wrong_epoch, |_| panic!())
                .is_err()
        );
        assert!(
            s.native_events(
                r#"{"method":"turn/started","params":{"threadId":"other","turn":{"id":"bad"}}}"#
            )
            .is_err()
        );
        s.native_events(
            r#"{"method":"turn/started","params":{"threadId":"thread","turn":{"id":"t"}}}"#,
        )
        .unwrap();

        let other = TestDir::new();
        let mut other_store = other.store();
        let code = offer(&mut other_store);
        other_store
            .enroll_device(&code, c.device.clone(), true)
            .unwrap();
        assert!(c.send(&mut other_store, &mut s, cmd.clone()).is_err());
        c.send(&mut store, &mut s, cmd.clone()).unwrap();
        assert!(s.taint().contains(TaintFlags::UNTRUSTED_INPUT));

        let (init, msg1) =
            proto::NoiseInitiator::start(&c.secret, store.host_public_keys().1, &mut OsRng)
                .unwrap();
        let (peer, msg2) = store.respond(&msg1).unwrap();
        c.peer = peer;
        c.transport = init.finish(&msg2).unwrap();
        assert!(c.send(&mut store, &mut s, cmd).is_err());
        let sent: Value = serde_json::from_slice(&fs::read(path).unwrap()).unwrap();
        assert_eq!(sent["method"], "turn/steer");
        assert_eq!(sent["params"]["expectedTurnId"], "t");
    }

    #[test]
    fn large_epaper_snapshot_round_trips_as_encrypted_chunks() {
        let dir = TestDir::new();
        let mut store = dir.store();
        let profile = DisplayProfile::Epaper296x128;
        let mut c = Controller::pair(&mut store, Ed25519, DeviceCaps::VIEW, profile);
        let mut s = LiveSessionEngine::run_wrapped_session(
            &dir.0,
            PtyConfig {
                program: "/bin/sh".into(),
                args: vec!["-c".into(), "printf '%06000d' 0".into()],
                cols: 100,
                rows: 80,
                ..PtyConfig::default()
            },
        )
        .unwrap();
        assert_eq!(
            s.pty()
                .unwrap()
                .wait_for_exit(Duration::from_secs(5))
                .unwrap(),
            Some(0)
        );
        let expected = terminal_patch(s.pty().unwrap().take_full_snapshot());
        let frame = c.frame(
            &s,
            ControlCmd::RequestSnapshot {
                command_id: [1; 16],
            },
        );
        let frames = s
            .handle_encrypted_command(&mut store, &mut c.peer, &frame, |_| panic!())
            .unwrap();
        assert!(frames.len() > 1);
        let mut assembler = proto::SnapshotAssembler::new(1, 32 * 1024);
        let mut result = None;
        for frame in frames.into_iter().rev() {
            let plain = c.transport.decrypt(&frame).unwrap();
            let msg = proto::decode_envelope(&plain, profile).unwrap().unwrap();
            let MessageBody::Event(proto::AgentEvent::Output(proto::OutputPayload::SnapshotChunk(
                chunk,
            ))) = msg.body
            else {
                panic!("expected chunk");
            };
            result = assembler.push(chunk).unwrap();
        }
        assert_eq!(result, Some(expected));
    }

    #[test]
    fn bounded_git_diff_handles_non_repo_and_large_changes() {
        let dir = TestDir::new();
        assert!(live_git_diff(&dir.0).is_err());
        let git = |args: &[&str]| {
            assert!(
                Command::new("git")
                    .current_dir(&dir.0)
                    .args(args)
                    .status()
                    .unwrap()
                    .success()
            )
        };
        git(&["init", "-q"]);
        assert_eq!(live_git_diff(&dir.0).unwrap(), "");
        fs::write(dir.0.join("data"), "abc\n".repeat(MAX_DIFF_BYTES)).unwrap();
        git(&["add", "-N", "data"]);
        let diff = live_git_diff(&dir.0).unwrap();
        assert!(diff.starts_with("diff --git") && diff.contains("+abc"));
        assert_eq!(diff.len(), MAX_DIFF_BYTES);
    }

    #[test]
    fn attention_uses_recent_interactions_and_respects_focus() {
        let mut tracker = AttentionTracker::default();
        tracker.record(1000, 500);
        tracker.record(2000, 500);
        assert_eq!(tracker.fan_out().fan_out, 4.0);
        assert_eq!(tracker.fan_out().attention_demand, 0.25);
        assert_eq!(
            tracker.should_interrupt(80, true, proto::UserAttentionState::Available, 5),
            proto::AlertRoute::BuzzNow
        );
        assert_eq!(
            tracker.should_interrupt(80, true, proto::UserAttentionState::DoNotDisturb, 5),
            proto::AlertRoute::QuietInbox
        );
    }

    #[test]
    fn grant_validation_rejects_admin_missing_view_and_epaper_escalation_and_expires_gates() {
        let dir = TestDir::new();
        let mut store = dir.store();
        // ADMIN bit (32) can never be enrolled or set.
        assert_eq!(
            validate_grant(DeviceCaps::all(), DisplayProfile::RichMobile),
            Err(GrantError::UnsupportedCaps)
        );
        assert_eq!(
            validate_grant(DeviceCaps::VIEW | DeviceCaps::ADMIN, DisplayProfile::RichMobile),
            Err(GrantError::UnsupportedCaps)
        );
        assert_eq!(
            validate_grant(DeviceCaps::DECIDE, DisplayProfile::RichMobile),
            Err(GrantError::ViewRequired)
        );
        assert_eq!(
            validate_grant(
                DeviceCaps::VIEW | DeviceCaps::PTY_WRITE,
                DisplayProfile::Epaper296x128
            ),
            Err(GrantError::ProfileDisallowsCaps)
        );
        assert_eq!(
            validate_grant(
                DeviceCaps::VIEW | DeviceCaps::SPAWN,
                DisplayProfile::Epaper296x128
            ),
            Err(GrantError::ProfileDisallowsCaps)
        );
        assert!(validate_grant(REMOTE_GRANTABLE, DisplayProfile::RichMobile).is_ok());
        assert!(validate_grant(EPAPER_MAX_CAPS, DisplayProfile::Epaper296x128).is_ok());

        // enroll_device refuses ADMIN even if deserialized from JSON.
        let secret = proto::generate_static_secret(&mut OsRng).unwrap();
        let mut admin_dev = enrollment(&secret, Ed25519);
        admin_dev.caps = DeviceCaps::all();
        let code = offer(&mut store);
        assert!(store.enroll_device(&code, admin_dev, true).is_err());

        // set_device_caps expires pending gates immediately when DECIDE is removed.
        let mut phone = Controller::phone(&mut store);
        let s = native();
        let gate = phone.gate(&mut store, &s, None);
        assert_eq!(store.gate_state(&gate.gate_id).unwrap(), Some(GateState::Pending));
        assert!(
            store
                .set_device_caps(phone.device.device_id, DeviceCaps::all())
                .is_err()
        );
        let prev = store
            .set_device_caps(phone.device.device_id, DeviceCaps::VIEW | DeviceCaps::STEER)
            .unwrap();
        assert_eq!(prev, REMOTE_GRANTABLE);
        assert_eq!(store.gate_state(&gate.gate_id).unwrap(), Some(GateState::Expired));

        // Another store process also expires its pending gates on refresh_locked.
        let mut s2 = native();
        store
            .set_device_caps(phone.device.device_id, REMOTE_GRANTABLE)
            .unwrap();
        let gate2 = phone.gate(&mut store, &s2, None);
        let mut other_proc = dir.store();
        other_proc
            .set_device_caps(phone.device.device_id, DeviceCaps::VIEW)
            .unwrap();
        let decision = phone.sign(&s2, &gate2, GateDecision::Approve, None);
        assert!(phone.send(&mut store, &mut s2, decide(&decision)).is_err());
        assert_eq!(store.gate_state(&gate2.gate_id).unwrap(), Some(GateState::Expired));
    }

    #[test]
    fn holder_args_grammar_supports_legacy_and_validates_new_flags() {
        let s = |v: &[&str]| v.iter().map(|x| x.to_string()).collect::<Vec<_>>();
        let id = "0123456789abcdef0123456789abcdef";
        let dev = "fedcba9876543210fedcba9876543210";

        // Legacy form still parses.
        let legacy = s(&[id, "--", "/bin/sh", "-c", "echo hi"]);
        let (pid, opts, cmd, rest) = parse_holder_args(&legacy).unwrap();
        assert_eq!(pid, id);
        assert_eq!(opts.origin, "local");
        assert_eq!(opts.size, None);
        assert_eq!(opts.spawned_by, None);
        assert_eq!(cmd, "/bin/sh");
        assert_eq!(rest, &["-c", "echo hi"]);

        // Full new form.
        let full = s(&[
            id,
            "--size",
            "120x40",
            "--origin",
            "remote",
            "--spawned-by",
            dev,
            "--",
            "/opt/bin/claude",
        ]);
        let (_, opts, cmd, rest) = parse_holder_args(&full).unwrap();
        assert_eq!(opts.size, Some((120, 40)));
        assert_eq!(opts.origin, "remote");
        assert_eq!(opts.spawned_by.as_deref(), Some(dev));
        assert_eq!(cmd, "/opt/bin/claude");
        assert!(rest.is_empty());

        // Invalid cases: duplicate flag, bad size, bad origin, uppercase hex, missing --.
        for bad in [
            s(&[id, "--origin", "local", "--origin", "remote", "--", "/bin/sh"]),
            s(&[id, "--size", "10x24", "--", "/bin/sh"]),
            s(&[id, "--size", "80x999", "--", "/bin/sh"]),
            s(&[id, "--origin", "cloud", "--", "/bin/sh"]),
            s(&[id, "--spawned-by", &dev.to_uppercase(), "--", "/bin/sh"]),
            s(&[id, "--spawned-by", "short", "--", "/bin/sh"]),
            s(&[id, "--", ""]),
            s(&[id, "/bin/sh"]),
        ] {
            assert!(parse_holder_args(&bad).is_err(), "expected reject: {bad:?}");
        }

        // Legacy sidecar without origin/spawned_by/holder_proto parses cleanly.
        let legacy_meta: LivePtyMeta = serde_json::from_str(
            r#"{"session_id":"0123456789abcdef0123456789abcdef","command":"/bin/sh","cwd":"/tmp","started_at_ms":1}"#,
        )
        .unwrap();
        assert_eq!(legacy_meta.holder_proto, 1);
        assert_eq!(legacy_meta.origin(), "local");
        assert_eq!(legacy_meta.spawned_by, None);
    }

    #[test]
    fn epaper_never_receives_style_overlay_and_stays_sgr_free() {
        let dir = TestDir::new();
        let mut store = dir.store();
        let mut epaper = Controller::pair(
            &mut store,
            Ed25519,
            EPAPER_MAX_CAPS,
            DisplayProfile::Epaper296x128,
        );
        let mut phone = Controller::phone(&mut store);
        let mut s = LiveSessionEngine::run_wrapped_session(
            &dir.0,
            PtyConfig {
                program: "/bin/sh".into(),
                args: vec![
                    "-c".into(),
                    "printf '\\033[1;31mCOLORED\\033[0m\\r\\n'; sleep 10".into(),
                ],
                ..PtyConfig::default()
            },
        )
        .unwrap();
        // Wait for shell output to reach the grid.
        let deadline = Instant::now() + Duration::from_secs(3);
        while !s
            .pty()
            .unwrap()
            .take_full_snapshot()
            .dirty_rows
            .iter()
            .any(|r| r.text.contains("COLORED"))
        {
            assert!(Instant::now() < deadline);
            std::thread::sleep(Duration::from_millis(20));
        }

        // E-paper snapshot: strictly SGR-free TerminalPatch and ZERO TerminalExt frames.
        let epaper_req = epaper.frame(
            &s,
            ControlCmd::RequestSnapshot {
                command_id: [10; 16],
            },
        );
        let epaper_frames = s
            .handle_encrypted_command(&mut store, &mut epaper.peer, &epaper_req, |_| Ok(()))
            .unwrap();
        assert_eq!(epaper_frames.len(), 1);
        let plain = epaper.transport.decrypt(&epaper_frames[0]).unwrap();
        let env = proto::decode_envelope(&plain, DisplayProfile::Epaper296x128)
            .unwrap()
            .unwrap();
        let MessageBody::Event(proto::AgentEvent::Output(proto::OutputPayload::TerminalPatch(p))) =
            env.body
        else {
            panic!("expected TerminalPatch for e-paper");
        };
        assert!(p.dirty_rows.iter().all(|r| !r.text.contains('\x1b')));
        assert!(p.dirty_rows.iter().any(|r| r.text == "COLORED"));

        // RichMobile snapshot: SGR-free TerminalPatch + TerminalExt::Style with red+bold run.
        let phone_req = phone.frame(
            &s,
            ControlCmd::RequestSnapshot {
                command_id: [11; 16],
            },
        );
        let phone_frames = s
            .handle_encrypted_command(&mut store, &mut phone.peer, &phone_req, |_| Ok(()))
            .unwrap();
        assert_eq!(phone_frames.len(), 2);
        let patch_env = proto::decode_envelope(
            &phone.transport.decrypt(&phone_frames[0]).unwrap(),
            DisplayProfile::RichMobile,
        )
        .unwrap()
        .unwrap();
        let style_env = proto::decode_envelope(
            &phone.transport.decrypt(&phone_frames[1]).unwrap(),
            DisplayProfile::RichMobile,
        )
        .unwrap()
        .unwrap();
        let MessageBody::Event(proto::AgentEvent::Output(proto::OutputPayload::TerminalPatch(p))) =
            patch_env.body
        else {
            panic!("expected patch");
        };
        assert!(p.dirty_rows.iter().all(|r| !r.text.contains('\x1b')));
        let MessageBody::Terminal(proto::TerminalExt::Style(st)) = style_env.body else {
            panic!("expected Style overlay");
        };
        assert_eq!(st.rev, p.rev);
        assert!(st.rows.iter().any(|r| {
            r.runs
                .iter()
                .any(|run| run.fg == 2 && (run.attrs & proto::STYLE_ATTR_BOLD) != 0)
        }));
    }

    #[test]
    fn attach_raw_locks_size_against_remote_resize() {
        let dir = TestDir::new();
        let id = random_id();
        let _holder = PtySession::spawn(
            &dir.0,
            &id,
            PtyConfig {
                program: "/bin/sh".into(),
                args: vec!["-c".into(), "echo READY; sleep 10".into()],
                cols: 80,
                rows: 24,
                ..PtyConfig::default()
            },
        )
        .unwrap();
        let mut raw = PtyAttachClient::connect_raw(&dir.0, &id).unwrap();
        // Consume initial raw repaint so AttachRaw is registered on the holder.
        assert!(matches!(
            raw.read_message().unwrap(),
            Some(pty::ControlMessage::RawOutput { .. })
        ));
        let mut attached = AttachedPty::connect(&dir.0, &id).unwrap();
        attached
            .write(
                [0x55; 16],
                &ControlCmd::Resize {
                    command_id: [1; 16],
                    cols: 120,
                    rows: 40,
                },
            )
            .unwrap();
        // Holder rejects remote resize with size_locked; snapshot stays 80x24.
        let snap = attached.snapshot().unwrap();
        assert_eq!((snap.patch.cols, snap.patch.rows), (80, 24));
        // Once the local raw client detaches, remote resize succeeds.
        raw.detach().unwrap();
        std::thread::sleep(Duration::from_millis(80));
        attached
            .write(
                [0x55; 16],
                &ControlCmd::Resize {
                    command_id: [2; 16],
                    cols: 120,
                    rows: 40,
                },
            )
            .unwrap();
        let deadline = Instant::now() + Duration::from_secs(2);
        loop {
            let snap = attached.snapshot().unwrap();
            if (snap.patch.cols, snap.patch.rows) == (120, 40) {
                break;
            }
            assert!(Instant::now() < deadline, "resize did not apply after detach");
            std::thread::sleep(Duration::from_millis(50));
        }
    }

    #[test]
    fn hub_mux_never_sends_transcript_to_epaper_and_streams_to_rich_mobile() {
        use crate::live_relay::RelaySource;
        let dir = TestDir::new();
        let home = TestDir::new();
        let proj = home.0.join(".claude/projects/-tmp-repo");
        fs::create_dir_all(&proj).unwrap();
        let transcript = proj.join("cc-sid-1.jsonl");
        fs::write(
            &transcript,
            "{\"type\":\"assistant\",\"message\":{\"content\":\"hello from jsonl\"}}\n",
        )
        .unwrap();

        let hub = Arc::new(crate::hub::HubState {
            data_dir: dir.0.clone(),
            credentials: crate::keychain::CredentialStore::new_isolated_for_test(dir.0.clone()),
            store: crate::store::EncryptedLocalStore::open(
                &dir.0.join("cache.sqlite"),
                rand::random(),
            )
            .unwrap(),
            socket_path: dir.0.join("engramd.sock"),
            http_port: None,
            local_secret: String::new(),
            shutdown: Default::default(),
            device_flow: Default::default(),
            last_catalog_refresh_ms: Default::default(),
            active_sessions: Mutex::new(HashMap::from([(
                "k1".to_string(),
                crate::hub::ActiveSessionInfo {
                    repo_key: "/tmp/repo".into(),
                    cwd: "/tmp/repo".into(),
                    runtime: "claude-code".into(),
                    label: "Claude".into(),
                    session_id: Some("cc-sid-1".into()),
                    last_event: "PostToolUse".into(),
                    last_seen_ms: now_ms(),
                    recent_tools: vec![],
                    last_head_sha: None,
                    terminal: None,
                    session_state: "working".into(),
                    last_summary: None,
                    subagent_count: 0,
                    dismissed_at_ms: None,
                },
            )])),
            pending_drains: Default::default(),
            pending_permissions: Default::default(),
            attention_reconciler: Default::default(),
            pending_steers: Default::default(),
            cloud_overview: Default::default(),
            pending_remote_offer: Default::default(),
            connected_remote_routes: Default::default(),
        });

        let mut store = dir.store();
        let mut epaper = Controller::pair(
            &mut store,
            Ed25519,
            EPAPER_MAX_CAPS,
            DisplayProfile::Epaper296x128,
        );
        let mut phone = Controller::phone(&mut store);

        // Confirm Ping and poll updates on e-paper: zero tag-9 frames.
        let mut epaper_mux = HubMux::new(hub.clone(), Some(epaper.device.device_id));
        epaper_mux.set_home(home.0.clone());
        let ping_env = proto::Envelope {
            session_id: "control".into(),
            session_epoch: epaper_mux.epoch(),
            seq: 1,
            timestamp_ms: now_ms(),
            body: MessageBody::Ping,
        };
        let ping_ct = epaper
            .transport
            .encrypt(&proto::encode_envelope(&ping_env, DisplayProfile::Epaper296x128).unwrap())
            .unwrap();
        epaper_mux
            .command(&mut store, &mut epaper.peer, &ping_ct, None)
            .unwrap();
        let epaper_frames = epaper_mux.updates(&mut store, &mut epaper.peer).unwrap();
        for ct in epaper_frames {
            let plain = epaper.transport.decrypt(&ct).unwrap();
            let env = proto::decode_envelope(&plain, DisplayProfile::Epaper296x128)
                .unwrap()
                .unwrap();
            assert!(
                !matches!(env.body, MessageBody::Transcript(_)),
                "Epaper296x128 must never receive tag 9 transcript frames"
            );
        }

        // Confirm Ping and poll updates on RichMobile + VIEW: receives initial batch.
        let mut phone_mux = HubMux::new(hub.clone(), Some(phone.device.device_id));
        phone_mux.set_home(home.0.clone());
        let ping_env = proto::Envelope {
            session_id: "control".into(),
            session_epoch: phone_mux.epoch(),
            seq: 1,
            timestamp_ms: now_ms(),
            body: MessageBody::Ping,
        };
        let ping_ct = phone
            .transport
            .encrypt(&proto::encode_envelope(&ping_env, DisplayProfile::RichMobile).unwrap())
            .unwrap();
        phone_mux
            .command(&mut store, &mut phone.peer, &ping_ct, None)
            .unwrap();
        let phone_frames = phone_mux.updates(&mut store, &mut phone.peer).unwrap();
        let initial_bodies: Vec<_> = phone_frames
            .into_iter()
            .filter_map(|ct| {
                let plain = phone.transport.decrypt(&ct).unwrap();
                let env = proto::decode_envelope(&plain, DisplayProfile::RichMobile)
                    .unwrap()
                    .unwrap();
                match env.body {
                    MessageBody::Transcript(proto::TranscriptExt::Batch(b)) => Some(b),
                    _ => None,
                }
            })
            .collect();
        assert_eq!(initial_bodies.len(), 1);
        assert_eq!(initial_bodies[0].entries.len(), 1);
        assert_eq!(initial_bodies[0].entries[0].body, "hello from jsonl");

        // Append a new JSONL line and wait past POLL (500ms) -> incremental batch arrives.
        let mut f = OpenOptions::new().append(true).open(&transcript).unwrap();
        writeln!(
            f,
            "{{\"type\":\"assistant\",\"message\":{{\"content\":\"second line\"}}}}"
        )
        .unwrap();
        drop(f);
        std::thread::sleep(Duration::from_millis(550));
        let inc_frames = phone_mux.updates(&mut store, &mut phone.peer).unwrap();
        let inc_bodies: Vec<_> = inc_frames
            .into_iter()
            .filter_map(|ct| {
                let plain = phone.transport.decrypt(&ct).unwrap();
                let env = proto::decode_envelope(&plain, DisplayProfile::RichMobile)
                    .unwrap()
                    .unwrap();
                match env.body {
                    MessageBody::Transcript(proto::TranscriptExt::Batch(b)) => Some(b),
                    _ => None,
                }
            })
            .collect();
        assert_eq!(inc_bodies.len(), 1);
        assert_eq!(inc_bodies[0].entries.len(), 1);
        assert_eq!(inc_bodies[0].entries[0].body, "second line");
        assert!(inc_bodies[0].cursor > initial_bodies[0].cursor);
    }

    #[test]
    fn hub_mux_surface_broadcast_epaper_guard_and_interact_security() {
        use crate::live_relay::RelaySource;
        let dir = TestDir::new();
        let unique_sid = format!("cc-surf-{}", rand::random::<u32>());
        let hub = Arc::new(crate::hub::HubState {
            data_dir: dir.0.clone(),
            credentials: crate::keychain::CredentialStore::new_isolated_for_test(dir.0.clone()),
            store: crate::store::EncryptedLocalStore::open(
                &dir.0.join("cache.sqlite"),
                rand::random(),
            )
            .unwrap(),
            socket_path: dir.0.join("engramd.sock"),
            http_port: None,
            local_secret: "tok".into(),
            shutdown: Default::default(),
            device_flow: Default::default(),
            last_catalog_refresh_ms: Default::default(),
            active_sessions: Mutex::new(HashMap::from([(
                "k-surf".to_string(),
                crate::hub::ActiveSessionInfo {
                    repo_key: "/tmp/repo".into(),
                    cwd: "/tmp/repo".into(),
                    runtime: "claude-code".into(),
                    label: "Claude".into(),
                    session_id: Some(unique_sid.clone()),
                    last_event: "PostToolUse".into(),
                    last_seen_ms: now_ms(),
                    recent_tools: vec![],
                    last_head_sha: None,
                    terminal: None,
                    session_state: "idle".into(),
                    last_summary: None,
                    subagent_count: 0,
                    dismissed_at_ms: None,
                },
            )])),
            pending_drains: Default::default(),
            pending_permissions: Default::default(),
            attention_reconciler: Default::default(),
            pending_steers: Default::default(),
            cloud_overview: Default::default(),
            pending_remote_offer: Default::default(),
            connected_remote_routes: Default::default(),
        });

        let mut store = dir.store();
        let mut epaper = Controller::pair(
            &mut store,
            Ed25519,
            EPAPER_MAX_CAPS,
            DisplayProfile::Epaper296x128,
        );
        let mut viewer = Controller::pair(
            &mut store,
            Ed25519,
            DeviceCaps::VIEW,
            DisplayProfile::RichMobile,
        );
        let mut phone = Controller::phone(&mut store);

        // Publish an explicit surface for the session.
        let doc = proto::SurfaceDoc {
            surface_id: "surf-1".into(),
            rev: 1,
            title: "Plan Ready".into(),
            subtitle: None,
            kind: proto::SurfaceKind::Decision,
            blocks: vec![
                proto::SurfaceBlock::Notice {
                    tone: proto::SurfaceTone::Accent,
                    text: "Choose strategy".into(),
                },
                proto::SurfaceBlock::Choices {
                    group_id: "strategy".into(),
                    prompt: "Strategy".into(),
                    multi: false,
                    options: vec![proto::SurfaceChoice {
                        id: "opt-1".into(),
                        label: "Option 1".into(),
                        description: None,
                    }],
                },
            ],
            actions: vec![proto::SurfaceAction {
                id: "pick".into(),
                label: "Pick".into(),
                style: proto::ActionStyle::Primary,
                requires_confirm: false,
            }],
            timestamp_ms: now_ms(),
        };
        crate::surface::global_surface_store()
            .lock()
            .unwrap()
            .publish_surface(&unique_sid, doc)
            .unwrap();

        let confirm = |mux: &mut HubMux,
                       store: &mut DeviceTrustStore,
                       ctrl: &mut Controller,
                       profile: DisplayProfile| {
            let ping_env = proto::Envelope {
                session_id: "control".into(),
                session_epoch: mux.epoch(),
                seq: 1,
                timestamp_ms: now_ms(),
                body: MessageBody::Ping,
            };
            let ping_ct = ctrl
                .transport
                .encrypt(&proto::encode_envelope(&ping_env, profile).unwrap())
                .unwrap();
            mux.command(store, &mut ctrl.peer, &ping_ct, None).unwrap();
        };

        // Epaper296x128 must NEVER receive tag 10 frames.
        let mut epaper_mux = HubMux::new(hub.clone(), Some(epaper.device.device_id));
        confirm(&mut epaper_mux, &mut store, &mut epaper, DisplayProfile::Epaper296x128);
        for ct in epaper_mux.updates(&mut store, &mut epaper.peer).unwrap() {
            let plain = epaper.transport.decrypt(&ct).unwrap();
            let env = proto::decode_envelope(&plain, DisplayProfile::Epaper296x128)
                .unwrap()
                .unwrap();
            assert!(
                !matches!(env.body, MessageBody::Surface(_)),
                "Epaper296x128 must never receive tag 10 surface frames"
            );
        }

        // RichMobile + VIEW receives SurfaceExt::Update.
        let mut phone_mux = HubMux::new(hub.clone(), Some(phone.device.device_id));
        confirm(&mut phone_mux, &mut store, &mut phone, DisplayProfile::RichMobile);
        let phone_frames = phone_mux.updates(&mut store, &mut phone.peer).unwrap();
        let (wire_sid, updates): (String, Vec<_>) = {
            let mut found_sid = String::new();
            let mut docs = Vec::new();
            for ct in phone_frames {
                let plain = phone.transport.decrypt(&ct).unwrap();
                let env = proto::decode_envelope(&plain, DisplayProfile::RichMobile)
                    .unwrap()
                    .unwrap();
                if let MessageBody::Surface(proto::SurfaceExt::Update(d)) = env.body {
                    found_sid = env.session_id;
                    docs.push(d);
                }
            }
            (found_sid, docs)
        };
        assert_eq!(updates.len(), 1);
        assert_eq!(updates[0].surface_id, "surf-1");

        // VIEW-only RichMobile peer must be rejected on SurfaceExt::Interact.
        let mut viewer_mux = HubMux::new(hub.clone(), Some(viewer.device.device_id));
        confirm(&mut viewer_mux, &mut store, &mut viewer, DisplayProfile::RichMobile);
        let _ = viewer_mux.updates(&mut store, &mut viewer.peer).unwrap();
        let secret_note = "top-secret-user-note-xyz";
        let inter = proto::SurfaceInteraction {
            command_id: [42; 16],
            surface_id: "surf-1".into(),
            rev: 1,
            action_id: "pick".into(),
            selected_ids: vec!["opt-1".into()],
            note: Some(secret_note.into()),
        };
        let env_view = proto::Envelope {
            session_id: wire_sid.clone(),
            session_epoch: viewer_mux.epoch(),
            seq: 2,
            timestamp_ms: now_ms(),
            body: MessageBody::Surface(proto::SurfaceExt::Interact(inter.clone())),
        };
        let ct_view = viewer
            .transport
            .encrypt(&proto::encode_envelope(&env_view, DisplayProfile::RichMobile).unwrap())
            .unwrap();
        assert!(
            viewer_mux
                .command(&mut store, &mut viewer.peer, &ct_view, None)
                .is_err()
        );

        // STEER-capable peer succeeds once; duplicate command_id is ignored cleanly.
        let env_steer = proto::Envelope {
            session_id: wire_sid.clone(),
            session_epoch: phone_mux.epoch(),
            seq: 2,
            timestamp_ms: now_ms(),
            body: MessageBody::Surface(proto::SurfaceExt::Interact(inter.clone())),
        };
        let ct_steer = phone
            .transport
            .encrypt(&proto::encode_envelope(&env_steer, DisplayProfile::RichMobile).unwrap())
            .unwrap();
        let resp = phone_mux
            .command(&mut store, &mut phone.peer, &ct_steer, None)
            .unwrap();
        assert_eq!(resp.len(), 1);
        let ack_env = proto::decode_envelope(
            &phone.transport.decrypt(&resp[0]).unwrap(),
            DisplayProfile::RichMobile,
        )
        .unwrap()
        .unwrap();
        assert!(matches!(ack_env.body, MessageBody::Ack { seq: 2 }));

        // Duplicate command_id ignored cleanly.
        let env_dup = proto::Envelope {
            session_id: wire_sid.clone(),
            session_epoch: phone_mux.epoch(),
            seq: 3,
            timestamp_ms: now_ms(),
            body: MessageBody::Surface(proto::SurfaceExt::Interact(inter)),
        };
        let ct_dup = phone
            .transport
            .encrypt(&proto::encode_envelope(&env_dup, DisplayProfile::RichMobile).unwrap())
            .unwrap();
        let dup_resp = phone_mux
            .command(&mut store, &mut phone.peer, &ct_dup, None)
            .unwrap();
        assert!(dup_resp.is_empty());

        // Queue received exactly one interaction under unique_sid.
        let queued = crate::surface::global_surface_store()
            .lock()
            .unwrap()
            .drain_interactions(&unique_sid);
        assert_eq!(queued.len(), 1);
        assert_eq!(queued[0].action_id, "pick");

        // Audit file is metadata-only (no note text or selected_ids text).
        let audit_path = dir.0.join(crate::host_catalog::AUDIT_FILE);
        let audit_raw = std::fs::read_to_string(&audit_path).unwrap();
        assert_eq!(audit_raw.lines().count(), 1);
        assert!(audit_raw.contains("\"action\":\"surface_interact\""));
        assert!(!audit_raw.contains(secret_note));
        assert!(!audit_raw.contains("opt-1"));

        // Dismiss emits SurfaceExt::Dismiss to RichMobile peer.
        crate::surface::global_surface_store()
            .lock()
            .unwrap()
            .dismiss_surface(&unique_sid, "surf-1")
            .unwrap();
        std::thread::sleep(Duration::from_millis(550));
        let dismiss_frames = phone_mux.updates(&mut store, &mut phone.peer).unwrap();
        let dismissed: Vec<_> = dismiss_frames
            .into_iter()
            .filter_map(|ct| {
                let plain = phone.transport.decrypt(&ct).unwrap();
                let env = proto::decode_envelope(&plain, DisplayProfile::RichMobile)
                    .unwrap()
                    .unwrap();
                match env.body {
                    MessageBody::Surface(proto::SurfaceExt::Dismiss { surface_id }) => {
                        Some(surface_id)
                    }
                    _ => None,
                }
            })
            .collect();
        assert_eq!(dismissed, vec!["surf-1".to_string()]);
    }

    #[test]
    fn ide_bridge_register_upgrade_events_command_drain_and_stale_downgrade() {
        use crate::hub::{ActiveSessionInfo, HubState};
        use crate::live_relay::RelaySource;
        let dir = TestDir::new();
        let unique_sid = format!("ide-mux-{}", random_id());
        let repo = dir.0.join("repo-ide");
        std::fs::create_dir_all(&repo).unwrap();
        let now = now_ms();

        let hub = Arc::new(HubState {
            data_dir: dir.0.clone(),
            credentials: crate::keychain::CredentialStore::new_isolated_for_test(dir.0.clone()),
            store: crate::store::EncryptedLocalStore::open(
                &dir.0.join("cache.sqlite"),
                [9u8; 32],
            )
            .unwrap(),
            socket_path: dir.0.join("engramd.sock"),
            http_port: None,
            local_secret: "secret".into(),
            shutdown: AtomicBool::new(false),
            device_flow: Default::default(),
            last_catalog_refresh_ms: std::sync::atomic::AtomicI64::new(0),
            active_sessions: Mutex::new(HashMap::from([(
                format!("cursor:{unique_sid}"),
                ActiveSessionInfo {
                    repo_key: repo.to_string_lossy().into_owned(),
                    cwd: repo.to_string_lossy().into_owned(),
                    runtime: "cursor".into(),
                    label: "Cursor".into(),
                    session_id: Some(unique_sid.clone()),
                    last_event: "PostToolUse".into(),
                    last_seen_ms: now,
                    recent_tools: vec![],
                    last_head_sha: None,
                    terminal: None,
                    session_state: "working".into(),
                    last_summary: Some("editing".into()),
                    subagent_count: 0,
                    dismissed_at_ms: None,
                },
            )])),
            pending_drains: Default::default(),
            pending_permissions: Default::default(),
            attention_reconciler: Default::default(),
            pending_steers: Default::default(),
            cloud_overview: Default::default(),
            pending_remote_offer: Default::default(),
            connected_remote_routes: Default::default(),
        });

        let mut store = dir.store();
        let mut phone = Controller::phone(&mut store);
        let mut epaper = Controller::pair(
            &mut store,
            Ed25519,
            EPAPER_MAX_CAPS,
            DisplayProfile::Epaper296x128,
        );

        let confirm = |mux: &mut HubMux,
                       store: &mut DeviceTrustStore,
                       ctrl: &mut Controller,
                       profile: DisplayProfile| {
            let ping_env = proto::Envelope {
                session_id: "control".into(),
                session_epoch: mux.epoch(),
                seq: 1,
                timestamp_ms: now_ms(),
                body: MessageBody::Ping,
            };
            let ping_ct = ctrl
                .transport
                .encrypt(&proto::encode_envelope(&ping_env, profile).unwrap())
                .unwrap();
            mux.command(store, &mut ctrl.peer, &ping_ct, None).unwrap();
        };

        // 1. Without a bridge registration, "cursor" is ObservedHook and rejects Steer.
        let mut mux = HubMux::new(hub.clone(), Some(phone.device.device_id));
        confirm(&mut mux, &mut store, &mut phone, DisplayProfile::RichMobile);
        let _ = mux.updates(&mut store, &mut phone.peer).unwrap();
        assert_eq!(
            mux.session_tier(&unique_sid),
            Some(ControlTier::ObservedHook)
        );
        let steer_env = proto::Envelope {
            session_id: unique_sid.clone(),
            session_epoch: mux.epoch(),
            seq: 2,
            timestamp_ms: now_ms(),
            body: MessageBody::Control(ControlCmd::Steer {
                command_id: [1; 16],
                text: "should fail".into(),
            }),
        };
        let steer_ct = phone
            .transport
            .encrypt(&proto::encode_envelope(&steer_env, DisplayProfile::RichMobile).unwrap())
            .unwrap();
        assert!(
            mux.command(&mut store, &mut phone.peer, &steer_ct, None)
                .is_err(),
            "ObservedHook IDE session must reject remote steer"
        );

        // 2. Register IDE bridge session -> truthfully upgrades to NativeRpc.
        let reg_body = json!({
            "ide": "cursor",
            "sessionId": unique_sid,
            "repo": repo.to_string_lossy(),
            "cwd": repo.to_string_lossy(),
            "title": "Bridge Active",
            "capabilities": ["steer", "interrupt", "surface", "transcript"]
        })
        .to_string();
        let (code, _) = crate::ide_bridge::handle_http_request(
            &hub,
            "POST",
            "/ide/sessions/register",
            reg_body.as_bytes(),
        );
        assert_eq!(code, 200);

        std::thread::sleep(Duration::from_millis(550));
        let _ = mux.updates(&mut store, &mut phone.peer).unwrap();
        assert_eq!(
            mux.session_tier(&unique_sid),
            Some(ControlTier::NativeRpc)
        );

        // 3. Push redacted transcript + surface event -> streams to RichMobile, never Epaper.
        let ev_body = json!({
            "status": "working",
            "transcript": [{
                "id": "ide-t1",
                "role": "Assistant",
                "title": "Summary",
                "body": "Token sk-1234567890abcdefghijklmnop applied",
                "is_error": false,
                "timestamp_ms": now_ms()
            }],
            "surface": {
                "surface_id": "ide-card-1",
                "rev": 1,
                "title": "IDE Status",
                "subtitle": null,
                "kind": "Summary",
                "blocks": [{ "Notice": { "tone": "Accent", "text": "Ready" } }],
                "actions": [],
                "timestamp_ms": now_ms()
            }
        })
        .to_string();
        let (code, ev_res) = crate::ide_bridge::handle_http_request(
            &hub,
            "POST",
            &format!("/ide/sessions/{unique_sid}/events"),
            ev_body.as_bytes(),
        );
        assert_eq!(code, 200);
        assert_eq!(ev_res["transcriptAccepted"], 1);
        assert_eq!(ev_res["surfaceRev"], 1);

        let mut epaper_mux = HubMux::new(hub.clone(), Some(epaper.device.device_id));
        confirm(
            &mut epaper_mux,
            &mut store,
            &mut epaper,
            DisplayProfile::Epaper296x128,
        );
        for ct in epaper_mux.updates(&mut store, &mut epaper.peer).unwrap() {
            let plain = epaper.transport.decrypt(&ct).unwrap();
            let env = proto::decode_envelope(&plain, DisplayProfile::Epaper296x128)
                .unwrap()
                .unwrap();
            assert!(!matches!(
                env.body,
                MessageBody::Transcript(_) | MessageBody::Surface(_)
            ));
        }

        std::thread::sleep(Duration::from_millis(550));
        let frames = mux.updates(&mut store, &mut phone.peer).unwrap();
        let mut got_transcript = false;
        let mut got_surface = false;
        for ct in frames {
            let plain = phone.transport.decrypt(&ct).unwrap();
            let env = proto::decode_envelope(&plain, DisplayProfile::RichMobile)
                .unwrap()
                .unwrap();
            match env.body {
                MessageBody::Transcript(proto::TranscriptExt::Batch(b)) => {
                    assert!(b.entries.iter().any(|e| {
                        e.id == "ide-t1" && !e.body.contains("sk-1234567890abcdefghijklmnop")
                    }));
                    got_transcript = true;
                }
                MessageBody::Surface(proto::SurfaceExt::Update(d)) => {
                    if d.surface_id == "ide-card-1" {
                        got_surface = true;
                    }
                }
                _ => {}
            }
        }
        assert!(got_transcript, "RichMobile should receive IDE transcript");
        assert!(got_surface, "RichMobile should receive IDE surface");

        // 4. Steer + duplicate Steer + Interrupt -> drained once each.
        let steer_ok = proto::Envelope {
            session_id: unique_sid.clone(),
            session_epoch: mux.epoch(),
            seq: 3,
            timestamp_ms: now_ms(),
            body: MessageBody::Control(ControlCmd::Steer {
                command_id: [10; 16],
                text: "run tests".into(),
            }),
        };
        let ct_ok = phone
            .transport
            .encrypt(&proto::encode_envelope(&steer_ok, DisplayProfile::RichMobile).unwrap())
            .unwrap();
        assert!(mux.command(&mut store, &mut phone.peer, &ct_ok, None).is_ok());

        let steer_dup = proto::Envelope {
            session_id: unique_sid.clone(),
            session_epoch: mux.epoch(),
            seq: 4,
            timestamp_ms: now_ms(),
            body: MessageBody::Control(ControlCmd::Steer {
                command_id: [10; 16],
                text: "run tests".into(),
            }),
        };
        let ct_dup = phone
            .transport
            .encrypt(&proto::encode_envelope(&steer_dup, DisplayProfile::RichMobile).unwrap())
            .unwrap();
        assert!(
            mux.command(&mut store, &mut phone.peer, &ct_dup, None)
                .is_err(),
            "duplicate command_id must be rejected"
        );

        let interrupt = proto::Envelope {
            session_id: unique_sid.clone(),
            session_epoch: mux.epoch(),
            seq: 5,
            timestamp_ms: now_ms(),
            body: MessageBody::Control(ControlCmd::Interrupt {
                command_id: [11; 16],
            }),
        };
        let ct_int = phone
            .transport
            .encrypt(&proto::encode_envelope(&interrupt, DisplayProfile::RichMobile).unwrap())
            .unwrap();
        assert!(mux.command(&mut store, &mut phone.peer, &ct_int, None).is_ok());

        let (code, drained) = crate::ide_bridge::handle_http_request(
            &hub,
            "GET",
            &format!("/ide/sessions/{unique_sid}/commands"),
            &[],
        );
        assert_eq!(code, 200);
        let cmds = drained["commands"].as_array().unwrap();
        assert_eq!(cmds.len(), 2);
        assert_eq!(cmds[0]["kind"], "steer");
        assert_eq!(cmds[0]["text"], "run tests");
        assert_eq!(cmds[1]["kind"], "interrupt");

        // 5. Backdate heartbeat past 30s TTL -> truthful downgrade back to ObservedHook.
        crate::ide_bridge::global_ide_bridge()
            .lock()
            .unwrap()
            .set_last_heartbeat_for_test(&unique_sid, now_ms() - 31_000);
        std::thread::sleep(Duration::from_millis(550));
        let _ = mux.updates(&mut store, &mut phone.peer).unwrap();
        assert_eq!(
            mux.session_tier(&unique_sid),
            Some(ControlTier::ObservedHook)
        );
        let steer_stale = proto::Envelope {
            session_id: unique_sid.clone(),
            session_epoch: mux.epoch(),
            seq: 6,
            timestamp_ms: now_ms(),
            body: MessageBody::Control(ControlCmd::Steer {
                command_id: [12; 16],
                text: "must be rejected".into(),
            }),
        };
        let ct_stale = phone
            .transport
            .encrypt(&proto::encode_envelope(&steer_stale, DisplayProfile::RichMobile).unwrap())
            .unwrap();
        assert!(
            mux.command(&mut store, &mut phone.peer, &ct_stale, None)
                .is_err(),
            "stale IDE session must reject steer after downgrade"
        );

        // Clean up global store entry.
        let _ = crate::ide_bridge::handle_http_request(
            &hub,
            "POST",
            &format!("/ide/sessions/{unique_sid}/unregister"),
            &[],
        );
    }

    #[test]
    fn steer_failure_notice_emits_to_rich_mobile_only_and_never_epaper() {
        use crate::hub::{ActiveSessionInfo, HubState};
        use crate::live_relay::RelaySource;
        let _guard = crate::remote_control::TEST_STEER_FAILURE_LOCK
            .lock()
            .unwrap_or_else(|e| e.into_inner());
        let dir = TestDir::new();
        let mut store = dir.store();
        let mut phone = Controller::phone(&mut store);
        let mut epaper = Controller::pair(
            &mut store,
            Ed25519,
            EPAPER_MAX_CAPS,
            DisplayProfile::Epaper296x128,
        );

        let sid = format!("steer-fail-sid-{}", random_id());
        let cmd_hex = "aabbccdd11223344";
        let hub = Arc::new(HubState {
            data_dir: dir.0.clone(),
            credentials: crate::keychain::CredentialStore::new_isolated_for_test(dir.0.clone()),
            store: crate::store::EncryptedLocalStore::open(
                &dir.0.join("cache.sqlite"),
                [9u8; 32],
            )
            .unwrap(),
            socket_path: dir.0.join("engramd.sock"),
            http_port: None,
            local_secret: "tok".into(),
            shutdown: Default::default(),
            device_flow: Default::default(),
            last_catalog_refresh_ms: Default::default(),
            active_sessions: Mutex::new(HashMap::from([(
                format!("claude:{sid}"),
                ActiveSessionInfo {
                    repo_key: "org/repo".into(),
                    cwd: dir.0.to_string_lossy().to_string(),
                    runtime: "claude-code".into(),
                    label: "Claude Code".into(),
                    session_id: Some(sid.clone()),
                    last_event: "Stop".into(),
                    last_seen_ms: now_ms(),
                    recent_tools: Vec::new(),
                    last_head_sha: None,
                    terminal: None,
                    session_state: "idle".into(),
                    last_summary: None,
                    subagent_count: 0,
                    dismissed_at_ms: None,
                },
            )])),
            pending_drains: Default::default(),
            pending_permissions: Default::default(),
            attention_reconciler: Default::default(),
            pending_steers: Default::default(),
            cloud_overview: Default::default(),
            pending_remote_offer: Default::default(),
            connected_remote_routes: Default::default(),
        });

        let confirm = |mux: &mut HubMux,
                       store: &mut DeviceTrustStore,
                       ctrl: &mut Controller,
                       profile: DisplayProfile| {
            let ping_env = proto::Envelope {
                session_id: HOST_SESSION_ID.into(),
                session_epoch: mux.epoch(),
                seq: 1,
                timestamp_ms: now_ms(),
                body: MessageBody::Ping,
            };
            let ping_ct = ctrl
                .transport
                .encrypt(&proto::encode_envelope(&ping_env, profile).unwrap())
                .unwrap();
            mux.command(store, &mut ctrl.peer, &ping_ct, None).unwrap();
        };

        crate::remote_control::push_steer_failure_for_test(
            sid.clone(),
            cmd_hex.into(),
            "Claude Code steering turn failed — queued for next tool turn",
        );

        // E-paper must never receive or drain steer failure transcript notices.
        let mut epaper_mux = HubMux::new(hub.clone(), Some(epaper.device.device_id));
        confirm(
            &mut epaper_mux,
            &mut store,
            &mut epaper,
            DisplayProfile::Epaper296x128,
        );
        for ct in epaper_mux.updates(&mut store, &mut epaper.peer).unwrap() {
            let plain = epaper.transport.decrypt(&ct).unwrap();
            let env = proto::decode_envelope(&plain, DisplayProfile::Epaper296x128)
                .unwrap()
                .unwrap();
            assert!(!matches!(env.body, MessageBody::Transcript(_)));
        }

        // RichMobile peer receives the exact Transcript::Batch error notice.
        let mut phone_mux = HubMux::new(hub.clone(), Some(phone.device.device_id));
        confirm(
            &mut phone_mux,
            &mut store,
            &mut phone,
            DisplayProfile::RichMobile,
        );
        let mut found = false;
        for ct in phone_mux.updates(&mut store, &mut phone.peer).unwrap() {
            let plain = phone.transport.decrypt(&ct).unwrap();
            let env = proto::decode_envelope(&plain, DisplayProfile::RichMobile)
                .unwrap()
                .unwrap();
            if let MessageBody::Transcript(proto::TranscriptExt::Batch(batch)) = env.body {
                assert_eq!(batch.cursor, 0);
                for entry in batch.entries {
                    if entry.id == format!("steer-fail-{cmd_hex}") {
                        assert_eq!(entry.role, proto::TranscriptRole::System);
                        assert!(entry.is_error);
                        assert_eq!(
                            entry.body,
                            "Claude Code steering turn failed — queued for next tool turn"
                        );
                        found = true;
                    }
                }
            }
        }
        assert!(found, "expected RichMobile peer to receive steer failure notice");
    }
    #[test]
    fn antigravity_cli_upgrades_to_native_rpc_while_desktop_stays_observed_hook() {
        use crate::live_relay::RelaySource;
        use std::os::unix::fs::PermissionsExt;
        let dir = TestDir::new();
        let home = TestDir::new();
        let brain_cli = home.0.join(".gemini/antigravity-cli/brain/agy-cli-conv");
        let brain_desktop = home.0.join(".gemini/antigravity/brain/agy-desktop-conv");
        let mock_bin_dir = home.0.join(".local/bin");
        std::fs::create_dir_all(&brain_cli).unwrap();
        std::fs::create_dir_all(&brain_desktop).unwrap();
        std::fs::create_dir_all(&mock_bin_dir).unwrap();
        let mock_agy = mock_bin_dir.join("agy");
        std::fs::write(&mock_agy, "#!/bin/sh\nexit 0\n").unwrap();
        std::fs::set_permissions(&mock_agy, std::fs::Permissions::from_mode(0o755)).unwrap();

        let hub = Arc::new(crate::hub::HubState {
            data_dir: dir.0.clone(),
            credentials: crate::keychain::CredentialStore::new(dir.0.clone()),
            store: crate::store::EncryptedLocalStore::open(
                &dir.0.join("cache.sqlite"),
                rand::random(),
            )
            .unwrap(),
            socket_path: dir.0.join("engramd.sock"),
            http_port: None,
            local_secret: String::new(),
            shutdown: Default::default(),
            device_flow: Default::default(),
            last_catalog_refresh_ms: Default::default(),
            active_sessions: Mutex::new(HashMap::from([
                (
                    "cli-key".to_string(),
                    crate::hub::ActiveSessionInfo {
                        repo_key: "/tmp/repo-a".into(),
                        cwd: "/tmp/repo-a".into(),
                        runtime: "antigravity".into(),
                        label: "Antigravity".into(),
                        session_id: Some("agy-cli-conv".into()),
                        last_event: "LiveProcess".into(),
                        last_seen_ms: now_ms(),
                        recent_tools: vec![],
                        last_head_sha: None,
                        terminal: None,
                        session_state: "idle".into(),
                        last_summary: None,
                        subagent_count: 0,
                        dismissed_at_ms: None,
                    },
                ),
                (
                    "desktop-key".to_string(),
                    crate::hub::ActiveSessionInfo {
                        repo_key: "/tmp/repo-b".into(),
                        cwd: "/tmp/repo-b".into(),
                        runtime: "antigravity".into(),
                        label: "Antigravity".into(),
                        session_id: Some("agy-desktop-conv".into()),
                        last_event: "LiveProcess".into(),
                        last_seen_ms: now_ms(),
                        recent_tools: vec![],
                        last_head_sha: None,
                        terminal: None,
                        session_state: "idle".into(),
                        last_summary: None,
                        subagent_count: 0,
                        dismissed_at_ms: None,
                    },
                ),
            ])),
            pending_drains: Default::default(),
            pending_permissions: Default::default(),
            attention_reconciler: Default::default(),
            pending_steers: Default::default(),
            cloud_overview: Default::default(),
            pending_remote_offer: Default::default(),
            connected_remote_routes: Default::default(),
        });

        let mut store = dir.store();
        let mut phone = Controller::phone(&mut store);
        let mut mux = HubMux::new(hub, Some(phone.device.device_id));
        mux.set_home(home.0.clone());
        let ping_env = proto::Envelope {
            session_id: "control".into(),
            session_epoch: mux.epoch(),
            seq: 1,
            timestamp_ms: now_ms(),
            body: MessageBody::Ping,
        };
        let ping_ct = phone
            .transport
            .encrypt(&proto::encode_envelope(&ping_env, DisplayProfile::RichMobile).unwrap())
            .unwrap();
        mux.command(&mut store, &mut phone.peer, &ping_ct, None).unwrap();
        let frames = mux.updates(&mut store, &mut phone.peer).unwrap();

        let mut tiers_by_sid: HashMap<String, ControlTier> = HashMap::new();
        let mut meta_by_sid: HashMap<String, (String, bool)> = HashMap::new();
        for ct in frames {
            let plain = phone.transport.decrypt(&ct).unwrap();
            let env = proto::decode_envelope(&plain, DisplayProfile::RichMobile).unwrap().unwrap();
            match env.body {
                MessageBody::Event(proto::AgentEvent::Status { tier, .. }) => {
                    tiers_by_sid.insert(env.session_id, tier);
                }
                MessageBody::Event(proto::AgentEvent::Output(proto::OutputPayload::Text(text))) => {
                    if let Some(meta) = text.strip_prefix("\u{1e}edith-session:") {
                        let v: Value = serde_json::from_str(meta).unwrap();
                        let ro = v["readOnly"].as_bool().unwrap_or(true);
                        let repo = v["repo"].as_str().unwrap_or("").to_string();
                        meta_by_sid.insert(env.session_id, (repo, ro));
                    }
                }
                _ => {}
            }
        }
        let (cli_id, (_, cli_ro)) = meta_by_sid
            .iter()
            .find(|(_, (r, _))| r == "repo-a")
            .expect("cli session meta emitted");
        let (desktop_id, (_, desktop_ro)) = meta_by_sid
            .iter()
            .find(|(_, (r, _))| r == "repo-b")
            .expect("desktop session meta emitted");
        assert_eq!(tiers_by_sid.get(cli_id), Some(&ControlTier::NativeRpc));
        assert!(!*cli_ro);
        assert_eq!(tiers_by_sid.get(desktop_id), Some(&ControlTier::ObservedHook));
        assert!(*desktop_ro);
    }

    #[test]
    fn desktop_bridge_upgrades_desktop_apps_and_degrades_on_lock_screen() {
        use crate::live_relay::RelaySource;
        let dir = TestDir::new();
        let home = TestDir::new();
        let hub = Arc::new(crate::hub::HubState {
            data_dir: dir.0.clone(),
            credentials: crate::keychain::CredentialStore::new(dir.0.clone()),
            store: crate::store::EncryptedLocalStore::open(
                &dir.0.join("cache.sqlite"),
                rand::random(),
            )
            .unwrap(),
            socket_path: dir.0.join("engramd.sock"),
            http_port: None,
            local_secret: String::new(),
            shutdown: Default::default(),
            device_flow: Default::default(),
            last_catalog_refresh_ms: Default::default(),
            active_sessions: Mutex::new(HashMap::from([(
                "ag-desk".to_string(),
                crate::hub::ActiveSessionInfo {
                    repo_key: "/tmp/repo-desk".into(),
                    cwd: "/tmp/repo-desk".into(),
                    runtime: "antigravity".into(),
                    label: "Antigravity".into(),
                    session_id: Some("agy-desk-conv-99".into()),
                    last_event: "LiveProcess".into(),
                    last_seen_ms: now_ms(),
                    recent_tools: vec![],
                    last_head_sha: None,
                    terminal: None,
                    session_state: "idle".into(),
                    last_summary: None,
                    subagent_count: 0,
                    dismissed_at_ms: None,
                },
            )])),
            pending_drains: Default::default(),
            pending_permissions: Default::default(),
            attention_reconciler: Default::default(),
            pending_steers: Default::default(),
            cloud_overview: Default::default(),
            pending_remote_offer: Default::default(),
            connected_remote_routes: Default::default(),
        });

        let hb = |locked: bool| {
            json!({
                "enabled": true,
                "accessibilityTrusted": true,
                "screenLocked": locked,
                "apps": [
                    {
                        "runtime": "antigravity",
                        "bundleId": "com.google.antigravity",
                        "pid": 111,
                        "windowTitle": "repo-desk",
                        "hasComposer": true
                    },
                    {
                        "runtime": "claude-desktop",
                        "bundleId": "com.anthropic.claudefordesktop",
                        "pid": 222,
                        "windowTitle": "Claude",
                        "hasComposer": true
                    }
                ]
            })
        };

        // 1. Unlocked + trusted -> upgrades Antigravity Desktop & surfaces Claude Desktop as NativeRpc.
        let mut override_store = crate::desktop_bridge::DesktopBridgeStore::new();
        override_store.record_heartbeat(&hb(false), now_ms()).unwrap();
        crate::desktop_bridge::set_test_override(Some(override_store));

        let mut store = dir.store();
        let mut phone = Controller::phone(&mut store);
        let mut mux = HubMux::new(hub.clone(), Some(phone.device.device_id));
        mux.set_home(home.0.clone());
        let ping_env = proto::Envelope {
            session_id: "control".into(),
            session_epoch: mux.epoch(),
            seq: 1,
            timestamp_ms: now_ms(),
            body: MessageBody::Ping,
        };
        let ping_ct = phone
            .transport
            .encrypt(&proto::encode_envelope(&ping_env, DisplayProfile::RichMobile).unwrap())
            .unwrap();
        mux.command(&mut store, &mut phone.peer, &ping_ct, None).unwrap();
        let frames = mux.updates(&mut store, &mut phone.peer).unwrap();

        let mut tiers: HashMap<String, ControlTier> = HashMap::new();
        let mut meta: HashMap<String, Value> = HashMap::new();
        for ct in frames {
            let plain = phone.transport.decrypt(&ct).unwrap();
            let env = proto::decode_envelope(&plain, DisplayProfile::RichMobile).unwrap().unwrap();
            match env.body {
                MessageBody::Event(proto::AgentEvent::Status { tier, .. }) => {
                    tiers.insert(env.session_id, tier);
                }
                MessageBody::Event(proto::AgentEvent::Output(proto::OutputPayload::Text(text))) => {
                    if let Some(m) = text.strip_prefix("\u{1e}edith-session:") {
                        meta.insert(env.session_id, serde_json::from_str(m).unwrap());
                    }
                }
                _ => {}
            }
        }
        let ag_id = meta.iter().find(|(_, v)| v["agent"] == "antigravity").unwrap().0.clone();
        let claude_id = meta.iter().find(|(_, v)| v["agent"] == "claude-desktop").unwrap().0.clone();
        assert_eq!(tiers.get(&ag_id), Some(&ControlTier::NativeRpc));
        assert_eq!(meta[&ag_id]["readOnly"], false);
        assert_eq!(tiers.get(&claude_id), Some(&ControlTier::NativeRpc));
        assert_eq!(meta[&claude_id]["readOnly"], false);

        // 2. Locked -> both truthfully degrade to ObservedHook with readOnlyReason.
        crate::desktop_bridge::with_desktop_bridge_mut(|db| {
            db.record_heartbeat(&hb(true), now_ms()).unwrap();
        });
        std::thread::sleep(Duration::from_millis(600));
        let locked_frames = mux.updates(&mut store, &mut phone.peer).unwrap();
        let mut locked_tiers: HashMap<String, ControlTier> = HashMap::new();
        let mut locked_meta: HashMap<String, Value> = HashMap::new();
        for ct in locked_frames {
            let plain = phone.transport.decrypt(&ct).unwrap();
            let env = proto::decode_envelope(&plain, DisplayProfile::RichMobile).unwrap().unwrap();
            match env.body {
                MessageBody::Event(proto::AgentEvent::Status { tier, .. }) => {
                    locked_tiers.insert(env.session_id, tier);
                }
                MessageBody::Event(proto::AgentEvent::Output(proto::OutputPayload::Text(text))) => {
                    if let Some(m) = text.strip_prefix("\u{1e}edith-session:") {
                        locked_meta.insert(env.session_id, serde_json::from_str(m).unwrap());
                    }
                }
                _ => {}
            }
        }
        assert_eq!(locked_tiers.get(&ag_id), Some(&ControlTier::ObservedHook));
        assert_eq!(locked_meta[&ag_id]["readOnly"], true);
        assert_eq!(
            locked_meta[&ag_id]["readOnlyReason"].as_str(),
            Some(crate::desktop_bridge::SCREEN_LOCKED_REASON)
        );
        assert_eq!(locked_tiers.get(&claude_id), Some(&ControlTier::ObservedHook));
        assert_eq!(locked_meta[&claude_id]["readOnly"], true);
        assert_eq!(
            locked_meta[&claude_id]["readOnlyReason"].as_str(),
            Some(crate::desktop_bridge::SCREEN_LOCKED_REASON)
        );

        crate::desktop_bridge::set_test_override(None);
    }
}

#[cfg(test)]
mod adapter_tests {
    use super::*;

    #[test]
    fn native_records_and_commands() {
        use AgentEvent::*;
        use Harness::*;
        let events = parse_native_event(ClaudeCode, r#"{"type":"assistant","message":{"content":[{"type":"thinking","thinking":"check"},{"type":"text","text":"ok"},{"type":"tool_use","id":"u","name":"Read","input":{}}]}}"#).unwrap();
        assert!(
            matches!(&events[..], [Thinking(_), AssistantText(t), ToolStart { .. }] if t == "ok")
        );
        let result = parse_native_event(ClaudeCode, r#"{"type":"user","message":{"content":[{"type":"tool_result","tool_use_id":"u","content":"ok"}]}}"#).unwrap();
        assert!(matches!(&result[..], [ToolEnd { id, .. }] if id == "u"));
        let gate = parse_native_event(Codex, r#"{"id":7,"method":"item/commandExecution/requestApproval","params":{"command":"ls"}}"#).unwrap();
        assert!(matches!(&gate[..], [DecisionGate{request_id,..}] if request_id == &json!(7)));
        assert_eq!(
            parse_native_event(
                Codex,
                r#"{"method":"item/agentMessage/delta","params":{"delta":"hi"}}"#
            )
            .unwrap(),
            vec![AssistantText("hi".into())]
        );
        let cmd = proto::ControlCmd::Steer {
            command_id: [9; 16],
            text: "x\n\"".into(),
        };
        for h in [ClaudeCode, Codex] {
            let line = format_native_command(h, "s", Some("t"), &cmd).unwrap();
            assert_eq!(line.lines().count(), 1);
            let v: Value = serde_json::from_str(&line).unwrap();
            if h == ClaudeCode {
                assert_eq!(v["message"]["content"], "x\n\"");
            } else {
                assert_eq!(v["method"], "turn/steer");
                assert_eq!(v["params"]["expectedTurnId"], "t");
            }
        }
        assert!(format_native_command(GrokBot, "s", None, &cmd).is_err());
    }

    #[test]
    fn observed_tail_handles_partial_appends_and_skips_gates() {
        use std::io::Write;
        let path = std::env::temp_dir().join(format!("tail-{}", rand::random::<u64>()));
        let mut f = std::fs::File::create_new(&path).unwrap();
        let mut tail = TranscriptTail::new(&path, Harness::ClaudeCode);
        writeln!(f, r#"{{"type":"control_request","request_id":"x","request":{{"subtype":"can_use_tool"}}}}"#).unwrap();
        f.write_all(br#"{"type":"assistant","message":{"content":[{"type":"text","text":"hi"}]}}"#)
            .unwrap();
        assert!(tail.poll().unwrap().1.is_empty());
        f.write_all(b"\n").unwrap();
        assert_eq!(
            tail.poll().unwrap(),
            (
                proto::ControlTier::ObservedHook,
                vec![AgentEvent::AssistantText("hi".into())]
            )
        );
        assert!(tail.poll().unwrap().1.is_empty());
        for (harness, line) in [
            (
                Harness::Codex,
                r#"{"type":"response_item","payload":{"role":"assistant","content":[{"type":"output_text","text":"hi"}]}}"#,
            ),
            (
                Harness::Antigravity,
                r#"{"type":"PLANNER_RESPONSE","content":"hi"}"#,
            ),
            (Harness::GrokBot, r#"{"role":"assistant","content":"hi"}"#),
        ] {
            std::fs::write(&path, format!("{}\n{line}\n", "x".repeat(128 * 1024))).unwrap();
            let mut tail = TranscriptTail::new(&path, harness);
            assert_eq!(
                tail.poll().unwrap(),
                (
                    proto::ControlTier::ObservedHook,
                    vec![AgentEvent::AssistantText("hi".into())]
                )
            );
        }
        std::fs::remove_file(path).unwrap();
    }

    #[test]
    fn sanitize_observed_summary_filters_internal_hook_event_names() {
        for tag in [
            "LiveProcess",
            "liveprocess",
            "PreInvocation",
            "PostToolUse",
            "PostToolUseFailure",
            "PreToolUse",
            "SessionStart",
            "SessionEnd",
            "IdeBridge",
            "Stop",
            "UserPromptSubmit",
            "Notification",
            "SubagentStop",
            "   ",
            "",
        ] {
            assert_eq!(sanitize_observed_summary(Some(tag)), None, "should filter {tag:?}");
        }
        assert_eq!(sanitize_observed_summary(None), None);
        assert_eq!(
            sanitize_observed_summary(Some("Factory OS Vision")),
            Some("Factory OS Vision".into())
        );
    }
}
