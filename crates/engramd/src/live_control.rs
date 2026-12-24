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

const ALLOWED_SPAWN_BINARIES: &[&str] = &[
    "claude",
    "codex",
    "gemini",
    "agy",
    "opencode",
    "muse",
    "aider",
    "grokbot",
    "engramd",
];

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

fn validate_spawn_operation(op: &OperationSpec) -> LiveResult<()> {
    let Some(first) = op.argv.first() else {
        return Err("spawn operation requires a command".into());
    };
    if op
        .argv
        .iter()
        .any(|a| a.contains('\0') || a.chars().any(char::is_control))
    {
        return Err("spawn arguments contain invalid control characters".into());
    }
    let bin_name = Path::new(first)
        .file_name()
        .and_then(|n| n.to_str())
        .unwrap_or_default();
    if !ALLOWED_SPAWN_BINARIES.contains(&bin_name) {
        return Err(format!("spawn binary '{bin_name}' is not in the allowlist").into());
    }
    if let Some(cwd) = &op.cwd {
        if cwd.contains('\0') || cwd.chars().any(char::is_control) {
            return Err("spawn cwd contains invalid control characters".into());
        }
        let path = Path::new(cwd);
        if !path.is_absolute()
            || path
                .components()
                .any(|c| matches!(c, std::path::Component::ParentDir))
        {
            return Err("spawn cwd must be an absolute path without '..'".into());
        }
    }
    for (k, v) in &op.env_delta {
        if k.contains('\0') || v.contains('\0') || is_dangerous_env_key(k) {
            return Err(format!("disallowed environment variable '{k}'").into());
        }
    }
    Ok(())
}

fn is_spoofing_char(c: char) -> bool {
    c.is_control()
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

fn sanitize_summary(text: &str) -> String {
    text.chars()
        .map(|c| if is_spoofing_char(c) { '\u{FFFD}' } else { c })
        .collect()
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
/// particular STEER alone cannot inject VINTR into a terminal.
pub fn authorize_command(caps: DeviceCaps, tier: ControlTier, cmd: &ControlCmd) -> LiveResult<()> {
    use ControlCmd::*;
    use ControlTier::*;
    let supported = match cmd {
        PtyInput { .. } | Resize { .. } | RequestSnapshot { .. } => tier == LivePty,
        Interrupt { .. } => {
            tier == NativeRpc || (tier == LivePty && caps.contains(DeviceCaps::PTY_WRITE))
        }
        Decide { .. }
        | ClearTaint { .. }
        | Steer { .. }
        | SetAutonomy { .. }
        | Spawn { .. }
        | Handoff { .. } => tier == NativeRpc,
        RevokeDevice { .. } => true,
    };
    if !supported || !caps.contains(cmd.required_caps()) {
        return Err("command not permitted for this device and session tier".into());
    }
    Ok(())
}

pub fn terminal_patch(diff: pty::TerminalDiff) -> proto::TerminalPatch {
    proto::TerminalPatch {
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
    }
}

fn patch_body(patch: proto::TerminalPatch) -> MessageBody {
    MessageBody::Event(proto::AgentEvent::Output(
        proto::OutputPayload::TerminalPatch(patch),
    ))
}

#[derive(Clone, Debug, Serialize, Deserialize, PartialEq, Eq)]
pub struct LivePtyMeta {
    pub session_id: String,
    pub command: String,
    pub cwd: String,
    pub started_at_ms: i64,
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
    fn spawn(dir: &Path, id: &str, config: PtyConfig) -> LiveResult<Self> {
        use std::os::unix::fs::PermissionsExt;

        let meta = LivePtyMeta {
            session_id: id.into(),
            // Arguments and environment can contain credentials.
            command: config.program.clone(),
            cwd: std::path::absolute(config.cwd.as_deref().unwrap_or(Path::new(".")))?
                .to_string_lossy()
                .into_owned(),
            started_at_ms: now_ms(),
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
    updates: std::sync::mpsc::Receiver<pty::Result<proto::TerminalPatch>>,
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
                        Ok(Some(Error { .. })) => {
                            // The holder may rate-limit a resize or reject a write.
                            // Never retry uncertain input or forward local diagnostics.
                            eprintln!("engramd: PTY holder rejected a control request");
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
                    match tx.try_send(result.map(terminal_patch)) {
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
            resync,
            lease: None,
        })
    }

    fn take_patch(&self) -> LiveResult<Option<proto::TerminalPatch>> {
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

    fn snapshot(&self) -> LiveResult<proto::TerminalPatch> {
        // Discard queued initial/resize frames before requesting a fresh view.
        for update in self.updates.try_iter().take(Self::QUEUE_SIZE) {
            update?;
        }
        pty::write_frame(&mut &self.socket, &pty::ControlMessage::RequestSnapshot)?;
        let deadline = Instant::now() + Duration::from_secs(2);
        while Instant::now() < deadline {
            let patch = self
                .updates
                .recv_timeout(deadline.saturating_duration_since(Instant::now()))??;
            if patch.base_rev.is_none() {
                return Ok(patch);
            }
        }
        Err("PTY snapshot timed out".into())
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
        let pty = PtyHolder::spawn(dir, &id, config)?;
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
        match &self.adapter {
            Adapter::Attached(pty) => pty.take_patch(),
            _ => Ok(self.pty()?.take_diff().map(terminal_patch)),
        }
    }

    fn full_snapshot(&self) -> LiveResult<proto::TerminalPatch> {
        match &self.adapter {
            Adapter::Attached(pty) => pty.snapshot(),
            _ => Ok(terminal_patch(self.pty()?.take_full_snapshot())),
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
        let mut body = match request.body {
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
                let patch = self.full_snapshot()?;
                peer.last_patch_rev = Some(patch.rev);
                body = patch_body(patch);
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
            Steer { .. } | Interrupt { .. } if self.tier() == ControlTier::NativeRpc => {
                effect = Some(Effect::NativeInput(self.native_line(&cmd)?));
                ack
            }
            PtyInput { .. } | Resize { .. } | Interrupt { .. } => {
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

    fn patch_after(&self, previous: Option<u64>) -> LiveResult<Option<proto::TerminalPatch>> {
        match self.take_patch()? {
            Some(patch) if !patch.needs_snapshot(previous) => Ok(Some(patch)),
            None if previous.is_some() => Ok(None),
            _ => Ok(Some(self.full_snapshot()?)),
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
        let Some(patch) = self.patch_after(peer.last_patch_rev)? else {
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
        peer.last_patch_rev = Some(patch.rev);
        self.encrypt_response(transport, device.device.display_profile, patch_body(patch))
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

mod hub_mux {
    use super::*;
    use crate::handoff::{normalize_runtime_id, runtime_display_label};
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
    }

    // Status has no display fields. A record separator distinguishes this
    // display-only Text event from provider output without a new wire tag.
    fn descriptor(label: &str, agent: &str, repo: &str, read_only: bool) -> String {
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
        let data = json!({"label": label, "agent": clean(agent), "repo": clean(repo), "readOnly": read_only});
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
    }

    fn snapshot(
        hub: &HubState,
        device: &DeviceEnrollment,
        ids: &mut WireIds,
    ) -> LiveResult<Snapshot> {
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

        if device
            .caps
            .intersects(DeviceCaps::VIEW | DeviceCaps::PTY_WRITE)
        {
            for meta in discover_live_pty_sessions(&hub.data_dir) {
                let command = Path::new(&meta.command)
                    .file_name()
                    .and_then(|s| s.to_str())
                    .unwrap_or("Terminal");
                ids.owners.insert(meta.session_id.clone(), None);
                views.insert(
                    meta.session_id,
                    View {
                        source: Source::Pty(meta.started_at_ms),
                        tier: ControlTier::LivePty,
                        status: SessionStatus::Running,
                        descriptor: descriptor(
                            command,
                            "terminal",
                            &meta.cwd,
                            !device.caps.contains(DeviceCaps::PTY_WRITE),
                        ),
                        text: None,
                    },
                );
            }
        }
        active_sessions.sort_by(|a, b| a.0.cmp(&b.0));
        for (key, info) in active_sessions {
            let sid = info.session_id.as_deref().unwrap_or("");
            let runtime = normalize_runtime_id(&info.runtime);
            let id = ids.mac(sid, &runtime, &info.repo_key, &views)?;
            let tier = if !sid.is_empty() && matches!(runtime.as_str(), "claude-code" | "codex") {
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
            let output = info
                .last_summary
                .as_deref()
                .filter(|s| !s.trim().is_empty())
                .unwrap_or(&info.last_event);
            let mut text = redact_secrets(output);
            if text.starts_with('\u{1e}') {
                text.insert(0, '\u{1e}');
            }
            text.truncate(
                text.floor_char_boundary(
                    proto::max_frame_for_profile(device.display_profile) - 256,
                ),
            );
            views.insert(
                id,
                View {
                    tier,
                    status,
                    descriptor: descriptor(
                        &info.label,
                        &runtime,
                        &info.repo_key,
                        sid.is_empty() || !device.caps.contains(DeviceCaps::STEER),
                    ),
                    text: (!text.is_empty()).then_some(text),
                    source: Source::Mac {
                        key: Some(key),
                        runtime,
                        repo: info.repo_key,
                        sid: info.session_id,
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
                ),
                text: None,
            });
            view.tier = ControlTier::NativeRpc;
            view.status = status;
            pending.push((key, id, t));
        }
        Ok(Snapshot {
            views,
            tickets: pending,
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
        fn steer(&self, hub: &HubState, text: &str) -> LiveResult<()> {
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
            remote_control::enqueue_steer_note(
                hub,
                Some(runtime),
                Some(sid),
                Some(repo),
                None,
                text,
                false,
            )
            .ok_or("empty steering note")?;
            Ok(())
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
            let frames = engine.encrypt_sequenced(
                self.transport,
                self.device.display_profile,
                MessageBody::Event(event),
                &mut self.sent,
            )?;
            self.frames.extend(frames);
            Ok(())
        }
    }

    impl HubMux {
        pub(crate) fn new(hub: Arc<HubState>, expected_device: Option<DeviceId>) -> Self {
            Self {
                hub,
                expected_device,
                epoch: OsRng.next_u64(),
                sent: 0,
                sessions: HashMap::new(),
                ids: WireIds::default(),
                gates: HashMap::new(),
                last_scan: None,
                exited: HashMap::new(),
            }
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

        fn scan(
            &mut self,
            store: &mut DeviceTrustStore,
            output: &mut Output<'_>,
            mut snapshot: Snapshot,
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
                    if previous.as_ref().is_none_or(|v| v.status != view.status) {
                        output.event(&engine, engine.status(view.status))?;
                    }
                    if previous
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
                for s in old.values() {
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
                    match s.engine.patch_after(s.revision) {
                        Ok(Some(patch)) => patches.push((id.clone(), started, patch)),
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
                let state = snapshot(&self.hub, &device, &mut self.ids)?;
                self.scan(store, &mut output, state)?;
            }
            if device.caps.contains(DeviceCaps::VIEW) {
                for (id, started, patch) in patches {
                    let Some(s) = self.sessions.get_mut(&id) else {
                        continue;
                    };
                    if s.view.source != Source::Pty(started) || patch.needs_snapshot(s.revision) {
                        continue;
                    }
                    let rev = patch.rev;
                    if output
                        .event(
                            &s.engine,
                            Event::Output(OutputPayload::TerminalPatch(patch)),
                        )
                        .is_ok()
                    {
                        s.revision = Some(rev);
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
            let MessageBody::Control(cmd) = env.body else {
                return Err("expected a controller command".into());
            };
            if peer.last_received_seq == 0 || self.last_scan.is_none() {
                return Err("hub session list not confirmed".into());
            }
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
                ControlCmd::Steer { text, .. } => {
                    drop(lock);
                    session.steer(&self.hub, &text)?;
                    ack
                }
                ControlCmd::RequestSnapshot { .. } => {
                    drop(lock);
                    let patch = session.engine.full_snapshot()?;
                    session.revision = Some(patch.rev);
                    patch_body(patch)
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
            session
                .engine
                .encrypt_sequenced(transport, profile, response, &mut self.sent)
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

struct TerminalMode {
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

fn run_pty_holder(dir: &Path, id: &str, config: PtyConfig) -> LiveResult<()> {
    use std::os::unix::fs::PermissionsExt;
    use tokio::signal::unix::{SignalKind, signal};

    validate_pty_session_id(id)?;
    tokio::runtime::Builder::new_current_thread()
        .enable_all()
        .build()?
        .block_on(async {
            let mut terminate = signal(SignalKind::terminate())?;
            let mut interrupt = signal(SignalKind::interrupt())?;
            let mut holder = PtyHolder::spawn(dir, id, config)?;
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

fn spawn_detached_holder(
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
            let [_, id, sep, cmd, rest @ ..] = args else {
                return Err("invalid PTY holder arguments".into());
            };
            if sep != "--" || cmd.is_empty() {
                return Err("invalid PTY holder arguments".into());
            }
            run_pty_holder(
                dir,
                id,
                PtyConfig {
                    program: cmd.clone(),
                    args: rest.to_vec(),
                    ..PtyConfig::default()
                },
            )?;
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
            let [code, data, _] =
                required_flags(&args[1..], ["--code", "--device-json", "--confirm"])?;
            let device: DeviceEnrollment =
                serde_json::from_str(data).map_err(|_| "invalid device JSON")?;
            let id = hex::encode(device.device_id);
            DeviceTrustStore::open(dir)?.enroll_device(code, device, true)?;
            println!("{}", json!({"device_id": id, "enrolled": true}));
        }
        "pair" => {
            let label = match &args[1..] {
                [] => "engramd",
                [opt, label] if opt == "--label" && !label.trim().is_empty() => label,
                _ => return Err("usage: engramd pair [--label NAME]".into()),
            };
            let invitation = DeviceTrustStore::open(dir)?.create_pairing_offer(
                label,
                std::env::var("ENGRAMD_RELAY_URL").ok(),
                std::env::var("ENGRAMD_LAN_URL").ok(),
                300_000,
            )?;
            println!("{}", serde_json::to_string(&invitation)?);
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
        let patch = attached.take_patch().unwrap().unwrap();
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
            caps: DeviceCaps::all(),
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
                DeviceCaps::all(),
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
            assert_eq!(responses.len(), 1);
            let plain = self.transport.decrypt(&responses[0])?;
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
            DeviceCaps::DECIDE,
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
        c.send(
            &mut store,
            &mut s,
            ControlCmd::SetAutonomy {
                command_id: [1; 16],
                level: AutonomyLevel::Autopilot,
            },
        )
        .unwrap();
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
        assert_eq!(patch.base_rev, Some(first.rev));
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
                operation: op(),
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
        assert_eq!(c.executed, vec![Operation::Spawn(op())]);
    }

    #[test]
    fn spawn_rejects_shell_traversal_and_dangerous_env() {
        let bad_cases = [
            OperationSpec { argv: vec!["sh".into(), "-c".into(), "id".into()], ..op() },
            OperationSpec { cwd: Some("/tmp/../etc".into()), ..op() },
            OperationSpec { cwd: Some("relative/dir".into()), ..op() },
            OperationSpec { env_delta: vec![("DYLD_INSERT_LIBRARIES".into(), "/tmp/x.dylib".into())], ..op() },
            OperationSpec { env_delta: vec![("LD_PRELOAD".into(), "/tmp/x.so".into())], ..op() },
            OperationSpec { env_delta: vec![("NODE_OPTIONS".into(), "--require x".into())], ..op() },
        ];
        for bad in bad_cases {
            assert!(validate_spawn_operation(&bad).is_err(), "expected reject: {:?}", bad);
        }
        assert!(validate_spawn_operation(&op()).is_ok());
        assert_eq!(
            sanitize_summary("git \u{202E}status\u{200B} ok"),
            "git \u{FFFD}status\u{FFFD} ok"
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
}
