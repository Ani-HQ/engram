//! Universal IDE Bridge: lets external IDE extensions (Antigravity, Cursor,
//! VS Code, Windsurf) register live sessions over the local-auth hub API,
//! stream redacted transcript entries and ephemeral visual surfaces into the
//! paired Noise-IK stream, and drain authorized `Steer`, `Interrupt`, and
//! `SurfaceInteraction` commands.
//!
//! Truthfulness invariant: an IDE-bridged session upgrades from `ObservedHook`
//! to `NativeRpc` in `HubMux` **only** while its heartbeat is fresh
//! (`now - last_heartbeat_ms <= HEARTBEAT_TTL_MS`). Stale or unregistered
//! sessions truthfully degrade back to `ObservedHook` and reject steers.

use crate::hub::{ActiveSessionInfo, HubState};
use crate::remote_control::redact_secrets;
use crate::store::now_ms;
use crate::surface::{global_surface_store, is_valid_session_id};
use edith_proto::{
    MAX_SURFACE_LABEL_BYTES, MAX_SURFACE_SUBTITLE_BYTES, MAX_SURFACE_TITLE_BYTES,
    MAX_TRANSCRIPT_BATCH, MAX_TRANSCRIPT_BODY_BYTES, MAX_TRANSCRIPT_ID_BYTES,
    MAX_TRANSCRIPT_TITLE_BYTES, SurfaceBlock, SurfaceDoc, SurfaceExt, SurfaceInteraction,
    TranscriptEntry,
};
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};
use std::collections::{HashMap, HashSet, VecDeque};
use std::sync::{LazyLock, Mutex};

pub const ALLOWED_IDES: &[&str] = &["antigravity", "cursor", "vscode", "windsurf"];
pub const MAX_IDE_SESSIONS: usize = 32;
pub const HEARTBEAT_TTL_MS: i64 = 30_000;
pub const MAX_COMMANDS_PER_SESSION: usize = 64;
pub const MAX_COMMAND_DRAIN_BYTES: usize = 2 * 1024 * 1024;
pub const MAX_COMMAND_IDS_PER_SESSION: usize = 256;
pub const MAX_TRANSCRIPT_HISTORY: usize = 128;
pub const MAX_REPO_BYTES: usize = 256;
pub const MAX_CWD_BYTES: usize = 1024;
pub const MAX_TITLE_BYTES: usize = 160;
pub const MAX_CAPABILITIES: usize = 16;
pub const MAX_CAPABILITY_BYTES: usize = 32;

static IDE_BRIDGE_STORE: LazyLock<Mutex<IdeBridgeStore>> =
    LazyLock::new(|| Mutex::new(IdeBridgeStore::new()));

pub fn global_ide_bridge() -> &'static Mutex<IdeBridgeStore> {
    &IDE_BRIDGE_STORE
}

pub fn is_allowed_ide(ide: &str) -> bool {
    ALLOWED_IDES.contains(&ide)
}

fn truncate_utf8(s: &str, max_bytes: usize) -> String {
    if s.len() <= max_bytes {
        return s.to_string();
    }
    s[..s.floor_char_boundary(max_bytes)].to_string()
}

fn sanitize_line(raw: &str, max_bytes: usize) -> String {
    let redacted = redact_secrets(raw);
    let mut out = String::with_capacity(redacted.len().min(max_bytes));
    let mut last_space = false;
    for ch in redacted.chars() {
        let cp = ch as u32;
        if matches!(ch, '\n' | '\r' | '\t') {
            if !last_space && !out.is_empty() {
                out.push(' ');
                last_space = true;
            }
            continue;
        }
        if cp < 0x20 || (0x7f..=0x9f).contains(&cp) {
            continue;
        }
        out.push(ch);
        last_space = ch == ' ';
    }
    let second = redact_secrets(&out);
    truncate_utf8(second.trim(), max_bytes).trim().to_string()
}

fn sanitize_multiline(raw: &str, max_bytes: usize) -> String {
    let redacted = redact_secrets(raw);
    let mut out = String::with_capacity(redacted.len().min(max_bytes));
    for ch in redacted.chars() {
        let cp = ch as u32;
        if (cp < 0x20 && !matches!(ch, '\n' | '\r' | '\t')) || (0x7f..=0x9f).contains(&cp) {
            continue;
        }
        out.push(ch);
    }
    let second = redact_secrets(&out);
    truncate_utf8(&second, max_bytes)
}

fn is_valid_status(status: &str) -> bool {
    matches!(
        status,
        "working" | "running" | "waiting" | "idle" | "blocked" | "error" | "failed" | "completed"
    )
}

fn normalize_status_for_hub(status: &str) -> &'static str {
    match status {
        "blocked" => "blocked",
        "waiting" | "idle" | "completed" => "waiting",
        "error" | "failed" => "error",
        _ => "working",
    }
}

fn is_valid_entry_id(id: &str) -> bool {
    (1..=MAX_TRANSCRIPT_ID_BYTES).contains(&id.len())
        && id.bytes().all(|b| b.is_ascii_graphic())
}

fn sanitize_transcript_entry(mut entry: TranscriptEntry) -> Result<TranscriptEntry, &'static str> {
    if !is_valid_entry_id(&entry.id) {
        return Err("invalid_transcript_entry_id");
    }
    entry.title = entry
        .title
        .as_deref()
        .map(|t| sanitize_line(t, MAX_TRANSCRIPT_TITLE_BYTES))
        .filter(|t| !t.is_empty());
    entry.body = sanitize_multiline(&entry.body, MAX_TRANSCRIPT_BODY_BYTES);
    Ok(entry)
}

fn sanitize_surface_doc(mut doc: SurfaceDoc) -> SurfaceDoc {
    doc.title = sanitize_line(&doc.title, MAX_SURFACE_TITLE_BYTES);
    doc.subtitle = doc
        .subtitle
        .as_deref()
        .map(|s| sanitize_line(s, MAX_SURFACE_SUBTITLE_BYTES))
        .filter(|s| !s.is_empty());
    for block in &mut doc.blocks {
        match block {
            SurfaceBlock::Markdown { text } => {
                *text = sanitize_multiline(text, edith_proto::MAX_SURFACE_MARKDOWN_BYTES);
            }
            SurfaceBlock::Notice { text, .. } => {
                *text = sanitize_line(text, edith_proto::MAX_SURFACE_TEXT_BYTES);
            }
            SurfaceBlock::Metrics { items } => {
                for item in items {
                    item.label = sanitize_line(&item.label, MAX_SURFACE_LABEL_BYTES);
                    item.value = sanitize_line(&item.value, MAX_SURFACE_LABEL_BYTES);
                }
            }
            SurfaceBlock::KeyValue { rows } => {
                for row in rows {
                    row.key = sanitize_line(&row.key, MAX_SURFACE_LABEL_BYTES);
                    row.value = sanitize_line(&row.value, edith_proto::MAX_SURFACE_TEXT_BYTES);
                }
            }
            SurfaceBlock::Diff { path, hunk, .. } => {
                *path = sanitize_line(path, MAX_SURFACE_SUBTITLE_BYTES);
                *hunk = sanitize_multiline(hunk, edith_proto::MAX_SURFACE_DIFF_BYTES);
            }
            SurfaceBlock::Code { language, text } => {
                *language = language
                    .as_deref()
                    .map(|l| sanitize_line(l, 32))
                    .filter(|l| !l.is_empty());
                *text = sanitize_multiline(text, edith_proto::MAX_SURFACE_CODE_BYTES);
            }
            SurfaceBlock::Progress { label, .. } => {
                *label = sanitize_line(label, MAX_SURFACE_LABEL_BYTES);
            }
            SurfaceBlock::Timeline { steps } => {
                for step in steps {
                    step.label = sanitize_line(&step.label, MAX_SURFACE_LABEL_BYTES);
                    step.detail = step
                        .detail
                        .as_deref()
                        .map(|d| sanitize_line(d, MAX_SURFACE_SUBTITLE_BYTES))
                        .filter(|d| !d.is_empty());
                }
            }
            SurfaceBlock::Choices {
                prompt, options, ..
            } => {
                *prompt = sanitize_line(prompt, MAX_SURFACE_SUBTITLE_BYTES);
                for opt in options {
                    opt.label = sanitize_line(&opt.label, MAX_SURFACE_LABEL_BYTES);
                    opt.description = opt
                        .description
                        .as_deref()
                        .map(|d| sanitize_line(d, MAX_SURFACE_SUBTITLE_BYTES))
                        .filter(|d| !d.is_empty());
                }
            }
            SurfaceBlock::Checklist { items, .. } => {
                for item in items {
                    item.label = sanitize_line(&item.label, MAX_SURFACE_SUBTITLE_BYTES);
                }
            }
        }
    }
    for action in &mut doc.actions {
        action.label = sanitize_line(&action.label, edith_proto::surface::MAX_SURFACE_ACTION_LABEL_BYTES);
    }
    doc
}

/// Authorized inbound command queued for an IDE extension to drain.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(tag = "kind", rename_all = "camelCase")]
pub enum IdeCommand {
    #[serde(rename_all = "camelCase")]
    Steer {
        command_id: String,
        text: String,
        timestamp_ms: i64,
    },
    #[serde(rename_all = "camelCase")]
    Interrupt {
        command_id: String,
        timestamp_ms: i64,
    },
    #[serde(rename_all = "camelCase")]
    SurfaceInteraction {
        command_id: String,
        surface_id: String,
        rev: u64,
        action_id: String,
        selected_ids: Vec<String>,
        note: Option<String>,
        timestamp_ms: i64,
    },
}

/// Public snapshot of a registered IDE session for `HubMux`.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct IdeSessionSnapshot {
    pub ide: String,
    pub session_id: String,
    pub repo: String,
    pub cwd: String,
    pub title: String,
    pub capabilities: Vec<String>,
    pub status: String,
    pub last_heartbeat_ms: i64,
    pub unregistered: bool,
}

impl IdeSessionSnapshot {
    pub fn is_fresh(&self, now: i64) -> bool {
        !self.unregistered && now.saturating_sub(self.last_heartbeat_ms) <= HEARTBEAT_TTL_MS
    }
}

struct IdeSessionEntry {
    ide: String,
    session_id: String,
    repo: String,
    cwd: String,
    title: String,
    capabilities: Vec<String>,
    status: String,
    last_heartbeat_ms: i64,
    unregistered: bool,
    commands: VecDeque<IdeCommand>,
    seen_cmd_order: VecDeque<([u8; 16], [u8; 16])>,
    seen_cmd_set: HashSet<([u8; 16], [u8; 16])>,
    transcript_seq: u64,
    transcripts: VecDeque<(u64, TranscriptEntry)>,
}

impl IdeSessionEntry {
    fn is_fresh(&self, now: i64) -> bool {
        !self.unregistered && now.saturating_sub(self.last_heartbeat_ms) <= HEARTBEAT_TTL_MS
    }

    fn snapshot(&self) -> IdeSessionSnapshot {
        IdeSessionSnapshot {
            ide: self.ide.clone(),
            session_id: self.session_id.clone(),
            repo: self.repo.clone(),
            cwd: self.cwd.clone(),
            title: self.title.clone(),
            capabilities: self.capabilities.clone(),
            status: self.status.clone(),
            last_heartbeat_ms: self.last_heartbeat_ms,
            unregistered: self.unregistered,
        }
    }

    fn supports_capability(&self, required: &[&str]) -> bool {
        if self.capabilities.is_empty() {
            return false;
        }
        required
            .iter()
            .any(|req| self.capabilities.iter().any(|c| c == req))
    }

    fn record_command_id(&mut self, device_id: [u8; 16], command_id: [u8; 16]) -> bool {
        let key = (device_id, command_id);
        if !self.seen_cmd_set.insert(key) {
            return false;
        }
        self.seen_cmd_order.push_back(key);
        while self.seen_cmd_order.len() > MAX_COMMAND_IDS_PER_SESSION {
            if let Some(old) = self.seen_cmd_order.pop_front() {
                self.seen_cmd_set.remove(&old);
            }
        }
        true
    }

    fn push_command(
        &mut self,
        device_id: [u8; 16],
        command_id: [u8; 16],
        cmd: IdeCommand,
    ) -> Result<bool, &'static str> {
        let key = (device_id, command_id);
        if self.seen_cmd_set.contains(&key) {
            return Ok(false);
        }
        if self.commands.len() >= MAX_COMMANDS_PER_SESSION {
            return Err("command_queue_full");
        }
        self.record_command_id(device_id, command_id);
        self.commands.push_back(cmd);
        Ok(true)
    }

    fn push_transcript(&mut self, entry: TranscriptEntry) {
        self.transcript_seq = self.transcript_seq.saturating_add(1);
        self.transcripts.push_back((self.transcript_seq, entry));
        while self.transcripts.len() > MAX_TRANSCRIPT_HISTORY {
            self.transcripts.pop_front();
        }
    }
}

pub struct IdeBridgeStore {
    sessions: HashMap<String, IdeSessionEntry>,
}

impl Default for IdeBridgeStore {
    fn default() -> Self {
        Self::new()
    }
}

impl IdeBridgeStore {
    pub fn new() -> Self {
        Self {
            sessions: HashMap::new(),
        }
    }

    #[cfg(test)]
    pub fn clear(&mut self) {
        self.sessions.clear();
    }

    pub fn register(
        &mut self,
        ide: &str,
        session_id: &str,
        repo: &str,
        cwd: &str,
        title: &str,
        capabilities: Vec<String>,
        now: i64,
    ) -> Result<IdeSessionSnapshot, &'static str> {
        if !is_allowed_ide(ide) {
            return Err("invalid_ide");
        }
        if !is_valid_session_id(session_id) {
            return Err("invalid_session_id");
        }
        if repo.len() > MAX_REPO_BYTES || repo.chars().any(|c| (c as u32) < 0x20 || c == '\u{7f}') {
            return Err("invalid_repo");
        }
        if cwd.len() > MAX_CWD_BYTES || cwd.chars().any(|c| (c as u32) < 0x20 || c == '\u{7f}') {
            return Err("invalid_cwd");
        }
        let clean_title = sanitize_line(title, MAX_TITLE_BYTES);
        if capabilities.len() > MAX_CAPABILITIES {
            return Err("too_many_capabilities");
        }
        let mut clean_caps = Vec::with_capacity(capabilities.len());
        for cap in capabilities {
            let trimmed = cap.trim();
            if trimmed.is_empty()
                || trimmed.len() > MAX_CAPABILITY_BYTES
                || !trimmed
                    .bytes()
                    .all(|b| b.is_ascii_alphanumeric() || matches!(b, b'-' | b'_' | b'.' | b':'))
            {
                return Err("invalid_capability");
            }
            clean_caps.push(trimmed.to_string());
        }

        if !self.sessions.contains_key(session_id) && self.sessions.len() >= MAX_IDE_SESSIONS {
            // Reclaim stale or unregistered slots before refusing.
            self.sessions.retain(|_, s| s.is_fresh(now));
            if self.sessions.len() >= MAX_IDE_SESSIONS {
                return Err("session_limit_reached");
            }
        }

        let entry = self
            .sessions
            .entry(session_id.to_string())
            .or_insert_with(|| IdeSessionEntry {
                ide: ide.to_string(),
                session_id: session_id.to_string(),
                repo: repo.to_string(),
                cwd: cwd.to_string(),
                title: clean_title.clone(),
                capabilities: clean_caps.clone(),
                status: "working".to_string(),
                last_heartbeat_ms: now,
                unregistered: false,
                commands: VecDeque::new(),
                seen_cmd_order: VecDeque::new(),
                seen_cmd_set: HashSet::new(),
                transcript_seq: 0,
                transcripts: VecDeque::new(),
            });
        entry.ide = ide.to_string();
        entry.repo = repo.to_string();
        entry.cwd = cwd.to_string();
        entry.title = clean_title;
        entry.capabilities = clean_caps;
        entry.last_heartbeat_ms = now;
        entry.unregistered = false;
        Ok(entry.snapshot())
    }

    pub fn heartbeat(&mut self, session_id: &str, now: i64) -> Result<i64, &'static str> {
        if !is_valid_session_id(session_id) {
            return Err("invalid_session_id");
        }
        let Some(entry) = self.sessions.get_mut(session_id) else {
            return Err("session_not_found");
        };
        if entry.unregistered {
            return Err("session_unregistered");
        }
        entry.last_heartbeat_ms = now;
        Ok(entry.last_heartbeat_ms)
    }

    pub fn unregister(&mut self, session_id: &str) -> Result<(), &'static str> {
        if !is_valid_session_id(session_id) {
            return Err("invalid_session_id");
        }
        let Some(entry) = self.sessions.get_mut(session_id) else {
            return Err("session_not_found");
        };
        entry.unregistered = true;
        entry.commands.clear();
        Ok(())
    }

    pub fn ingest_events(
        &mut self,
        session_id: &str,
        status: Option<&str>,
        transcript: Option<Vec<TranscriptEntry>>,
        now: i64,
    ) -> Result<(Option<String>, usize), &'static str> {
        if !is_valid_session_id(session_id) {
            return Err("invalid_session_id");
        }
        let Some(entry) = self.sessions.get_mut(session_id) else {
            return Err("session_not_found");
        };
        if entry.unregistered {
            return Err("session_unregistered");
        }
        if let Some(st) = status {
            if !is_valid_status(st) {
                return Err("invalid_status");
            }
            entry.status = st.to_string();
        }
        let mut accepted = 0usize;
        if let Some(items) = transcript {
            if items.len() > MAX_TRANSCRIPT_BATCH {
                return Err("transcript_batch_too_large");
            }
            let mut sanitized = Vec::with_capacity(items.len());
            for item in items {
                sanitized.push(sanitize_transcript_entry(item)?);
            }
            for item in sanitized {
                entry.push_transcript(item);
                accepted += 1;
            }
        }
        entry.last_heartbeat_ms = now;
        Ok((status.map(str::to_string), accepted))
    }

    pub fn queue_steer(
        &mut self,
        session_id: &str,
        device_id: [u8; 16],
        command_id: [u8; 16],
        text: &str,
        now: i64,
    ) -> Result<bool, &'static str> {
        let Some(entry) = self.sessions.get_mut(session_id) else {
            return Err("session_not_found");
        };
        if !entry.is_fresh(now) {
            return Err("ide_bridge_stale");
        }
        if !entry.supports_capability(&["steer"]) {
            return Err("capability_not_supported");
        }
        let clean_text = redact_secrets(text);
        let cmd = IdeCommand::Steer {
            command_id: hex::encode(command_id),
            text: clean_text,
            timestamp_ms: now,
        };
        entry.push_command(device_id, command_id, cmd)
    }

    pub fn cancel_queued_steer(&mut self, session_id: &str, command_id_hex: &str) -> Option<String> {
        let entry = self.sessions.get_mut(session_id)?;
        let pos = entry.commands.iter().position(|c| {
            matches!(c, IdeCommand::Steer { command_id, .. } if command_id == command_id_hex)
        })?;
        match entry.commands.remove(pos) {
            Some(IdeCommand::Steer { text, .. }) => Some(text),
            _ => None,
        }
    }

    pub fn queue_interrupt(
        &mut self,
        session_id: &str,
        device_id: [u8; 16],
        command_id: [u8; 16],
        now: i64,
    ) -> Result<bool, &'static str> {
        let Some(entry) = self.sessions.get_mut(session_id) else {
            return Err("session_not_found");
        };
        if !entry.is_fresh(now) {
            return Err("ide_bridge_stale");
        }
        if !entry.supports_capability(&["interrupt"]) {
            return Err("capability_not_supported");
        }
        let cmd = IdeCommand::Interrupt {
            command_id: hex::encode(command_id),
            timestamp_ms: now,
        };
        entry.push_command(device_id, command_id, cmd)
    }

    pub fn queue_surface_interaction(
        &mut self,
        session_id: &str,
        device_id: [u8; 16],
        inter: &SurfaceInteraction,
        now: i64,
    ) -> Result<bool, &'static str> {
        let Some(entry) = self.sessions.get_mut(session_id) else {
            return Err("session_not_found");
        };
        if !entry.is_fresh(now) {
            return Err("ide_bridge_stale");
        }
        if !entry.supports_capability(&["surface", "surfaces", "steer"]) {
            return Err("capability_not_supported");
        }
        let cmd = IdeCommand::SurfaceInteraction {
            command_id: hex::encode(inter.command_id),
            surface_id: inter.surface_id.clone(),
            rev: inter.rev,
            action_id: inter.action_id.clone(),
            selected_ids: inter.selected_ids.clone(),
            note: inter.note.as_deref().map(redact_secrets),
            timestamp_ms: now,
        };
        entry.push_command(device_id, inter.command_id, cmd)
    }

    pub fn drain_commands(&mut self, session_id: &str) -> Result<Vec<IdeCommand>, &'static str> {
        if !is_valid_session_id(session_id) {
            return Err("invalid_session_id");
        }
        let Some(entry) = self.sessions.get_mut(session_id) else {
            return Err("session_not_found");
        };
        let mut out = Vec::new();
        let mut total_bytes = 0usize;
        while let Some(front) = entry.commands.front() {
            let cmd_bytes = serde_json::to_vec(front).map(|b| b.len()).unwrap_or(0) + 1;
            if !out.is_empty() && total_bytes.saturating_add(cmd_bytes) > MAX_COMMAND_DRAIN_BYTES {
                break;
            }
            if let Some(cmd) = entry.commands.pop_front() {
                total_bytes = total_bytes.saturating_add(cmd_bytes);
                out.push(cmd);
            }
        }
        Ok(out)
    }

    /// Returns new transcript entries strictly after `after_seq`, plus the
    /// latest cursor value for the session.
    pub fn transcripts_after(
        &self,
        session_id: &str,
        after_seq: u64,
    ) -> (u64, Vec<TranscriptEntry>) {
        let Some(entry) = self.sessions.get(session_id) else {
            return (after_seq, Vec::new());
        };
        let mut out = Vec::new();
        let mut latest = after_seq;
        for (seq, item) in &entry.transcripts {
            if *seq > after_seq {
                out.push(item.clone());
                latest = *seq;
            }
        }
        (latest, out)
    }

    pub fn is_fresh_at(&self, session_id: &str, now: i64) -> bool {
        self.sessions
            .get(session_id)
            .is_some_and(|s| s.is_fresh(now))
    }

    pub fn get(&self, session_id: &str) -> Option<IdeSessionSnapshot> {
        self.sessions.get(session_id).map(IdeSessionEntry::snapshot)
    }

    pub fn list_fresh(&self, now: i64) -> Vec<IdeSessionSnapshot> {
        let mut out: Vec<IdeSessionSnapshot> = self
            .sessions
            .values()
            .filter(|s| s.is_fresh(now))
            .map(IdeSessionEntry::snapshot)
            .collect();
        out.sort_by(|a, b| a.session_id.cmp(&b.session_id));
        out
    }

    #[cfg(test)]
    pub fn set_last_heartbeat_for_test(&mut self, session_id: &str, ts_ms: i64) {
        if let Some(entry) = self.sessions.get_mut(session_id) {
            entry.last_heartbeat_ms = ts_ms;
        }
    }
}

fn sync_hub_active_session(state: &HubState, snap: &IdeSessionSnapshot, now: i64) {
    let Ok(mut sessions) = state.active_sessions.lock() else {
        return;
    };
    let repo_key = if snap.repo.is_empty() {
        snap.cwd.clone()
    } else {
        snap.repo.clone()
    };
    let hub_state = normalize_status_for_hub(&snap.status).to_string();
    let label = if snap.title.is_empty() {
        snap.ide.clone()
    } else {
        snap.title.clone()
    };
    // Merge into an existing hook session with the same canonical (runtime, repo, sid)
    // instead of creating a duplicate entry.
    if let Some(existing) = sessions.values_mut().find(|info| {
        crate::handoff::normalize_runtime_id(&info.runtime) == snap.ide
            && info.repo_key == repo_key
            && info.session_id.as_deref() == Some(snap.session_id.as_str())
    }) {
        existing.session_state = hub_state;
        existing.last_seen_ms = now;
        if !snap.title.is_empty() {
            existing.last_summary = Some(snap.title.clone());
        }
        return;
    }
    let key = format!("ide:{}:{}", snap.ide, snap.session_id);
    sessions.insert(
        key,
        ActiveSessionInfo {
            repo_key,
            cwd: snap.cwd.clone(),
            runtime: snap.ide.clone(),
            label,
            session_id: Some(snap.session_id.clone()),
            last_event: "IdeBridge".to_string(),
            last_seen_ms: now,
            recent_tools: Vec::new(),
            last_head_sha: None,
            terminal: None,
            session_state: hub_state,
            last_summary: (!snap.title.is_empty()).then(|| snap.title.clone()),
            subagent_count: 0,
            dismissed_at_ms: None,
        },
    );
}

fn mark_hub_session_unregistered(state: &HubState, session_id: &str) {
    if let Ok(mut sessions) = state.active_sessions.lock() {
        for info in sessions.values_mut() {
            if info.session_id.as_deref() == Some(session_id) && info.last_event == "IdeBridge" {
                info.last_event = "SessionEnd".to_string();
            }
        }
    }
}

fn update_hub_session_status(state: &HubState, session_id: &str, status: &str, now: i64) {
    let hub_status = normalize_status_for_hub(status);
    if let Ok(mut sessions) = state.active_sessions.lock() {
        for info in sessions.values_mut() {
            if info.session_id.as_deref() == Some(session_id) {
                info.session_state = hub_status.to_string();
                info.last_seen_ms = now;
            }
        }
    }
}

fn touch_hub_session(state: &HubState, session_id: &str, now: i64) {
    if let Ok(mut sessions) = state.active_sessions.lock() {
        for info in sessions.values_mut() {
            if info.session_id.as_deref() == Some(session_id) {
                info.last_seen_ms = now;
            }
        }
    }
}

/// Handle local-auth `/ide/sessions/*` HTTP/Unix-socket routes.
/// Caller MUST verify local auth and reject browser `Origin` headers first.
pub fn handle_http_request(
    state: &HubState,
    method: &str,
    path: &str,
    body_bytes: &[u8],
) -> (u16, Value) {
    let now = now_ms();
    if path == "/ide/sessions/register" {
        if method != "POST" {
            return (405, json!({ "error": "method_not_allowed" }));
        }
        let Ok(payload) = serde_json::from_slice::<Value>(body_bytes) else {
            return (400, json!({ "error": "invalid_json" }));
        };
        let Some(ide) = payload.get("ide").and_then(Value::as_str) else {
            return (400, json!({ "error": "missing_ide" }));
        };
        let Some(session_id) = payload.get("sessionId").and_then(Value::as_str) else {
            return (400, json!({ "error": "missing_session_id" }));
        };
        let repo = payload
            .get("repo")
            .and_then(Value::as_str)
            .unwrap_or_default();
        let cwd = payload
            .get("cwd")
            .and_then(Value::as_str)
            .unwrap_or_default();
        let title = payload
            .get("title")
            .and_then(Value::as_str)
            .unwrap_or_default();
        let capabilities: Vec<String> = match payload.get("capabilities") {
            None | Some(Value::Null) => Vec::new(),
            Some(Value::Array(arr)) => {
                let mut caps = Vec::with_capacity(arr.len());
                for item in arr {
                    let Some(s) = item.as_str() else {
                        return (400, json!({ "error": "invalid_capability" }));
                    };
                    caps.push(s.to_string());
                }
                caps
            }
            Some(_) => return (400, json!({ "error": "invalid_capabilities" })),
        };

        let mut store = global_ide_bridge()
            .lock()
            .unwrap_or_else(|p| p.into_inner());
        return match store.register(ide, session_id, repo, cwd, title, capabilities, now) {
            Ok(snap) => {
                drop(store);
                sync_hub_active_session(state, &snap, now);
                (
                    200,
                    json!({
                        "ok": true,
                        "sessionId": snap.session_id,
                        "ide": snap.ide,
                        "heartbeatTtlMs": HEARTBEAT_TTL_MS,
                        "ttlMs": HEARTBEAT_TTL_MS,
                        "lastHeartbeatMs": snap.last_heartbeat_ms,
                    }),
                )
            }
            Err("session_limit_reached") => (429, json!({ "error": "session_limit_reached" })),
            Err(code) => (400, json!({ "error": code })),
        };
    }

    let Some(rest) = path.strip_prefix("/ide/sessions/") else {
        return (404, json!({ "error": "not_found" }));
    };
    let segments: Vec<&str> = rest.split('/').collect();
    if segments.len() != 2 || segments[0].is_empty() || segments[1].is_empty() {
        return (404, json!({ "error": "not_found" }));
    }
    let session_id = segments[0];
    let action = segments[1];
    if !is_valid_session_id(session_id) {
        return (400, json!({ "error": "invalid_session_id" }));
    }

    match (method, action) {
        ("POST", "heartbeat") => {
            let mut store = global_ide_bridge()
                .lock()
                .unwrap_or_else(|p| p.into_inner());
            match store.heartbeat(session_id, now) {
                Ok(ts) => {
                    drop(store);
                    touch_hub_session(state, session_id, now);
                    (
                        200,
                        json!({
                            "ok": true,
                            "sessionId": session_id,
                            "lastHeartbeatMs": ts,
                            "heartbeatTtlMs": HEARTBEAT_TTL_MS,
                        }),
                    )
                }
                Err("session_not_found") => (404, json!({ "error": "session_not_found" })),
                Err("session_unregistered") => (409, json!({ "error": "session_unregistered" })),
                Err(code) => (400, json!({ "error": code })),
            }
        }
        ("POST", "events") => {
            let Ok(payload) = serde_json::from_slice::<Value>(body_bytes) else {
                return (400, json!({ "error": "invalid_json" }));
            };
            let status = match payload.get("status") {
                None | Some(Value::Null) => None,
                Some(Value::String(s)) => Some(s.as_str()),
                Some(_) => return (400, json!({ "error": "invalid_status" })),
            };
            let transcript: Option<Vec<TranscriptEntry>> = match payload.get("transcript") {
                None | Some(Value::Null) => None,
                Some(v) => match serde_json::from_value::<Vec<TranscriptEntry>>(v.clone()) {
                    Ok(items) => Some(items),
                    Err(_) => return (400, json!({ "error": "invalid_transcript" })),
                },
            };
            let surface_doc: Option<SurfaceDoc> = match payload.get("surface") {
                None | Some(Value::Null) => None,
                Some(v) => match serde_json::from_value::<SurfaceDoc>(v.clone()) {
                    Ok(doc) => {
                        let cleaned = sanitize_surface_doc(doc);
                        if SurfaceExt::Update(cleaned.clone()).validate().is_err() {
                            return (400, json!({ "error": "invalid_surface" }));
                        }
                        // Preflight wire-size encoding BEFORE mutating IdeBridgeStore.
                        let probe = edith_proto::Envelope {
                            session_id: if session_id.len() <= 96
                                && session_id.is_ascii()
                                && !session_id.is_empty()
                            {
                                session_id.to_string()
                            } else {
                                "surface-probe".to_string()
                            },
                            session_epoch: u64::MAX,
                            seq: u64::MAX,
                            timestamp_ms: if cleaned.timestamp_ms == 0 {
                                now
                            } else {
                                cleaned.timestamp_ms
                            },
                            body: edith_proto::MessageBody::Surface(SurfaceExt::Update(
                                cleaned.clone(),
                            )),
                        };
                        if edith_proto::encode_envelope(&probe, edith_proto::DisplayProfile::RichMobile)
                            .is_err()
                        {
                            return (400, json!({ "error": "surface_too_large" }));
                        }
                        Some(cleaned)
                    }
                    Err(_) => return (400, json!({ "error": "invalid_surface" })),
                },
            };

            // Validate status & transcript batch BEFORE mutating session state.
            if let Some(st) = status
                && !is_valid_status(st)
            {
                return (400, json!({ "error": "invalid_status" }));
            }
            let sanitized_transcript = if let Some(items) = transcript {
                if items.len() > MAX_TRANSCRIPT_BATCH {
                    return (400, json!({ "error": "transcript_batch_too_large" }));
                }
                let mut clean = Vec::with_capacity(items.len());
                for item in items {
                    match sanitize_transcript_entry(item) {
                        Ok(c) => clean.push(c),
                        Err(code) => return (400, json!({ "error": code })),
                    }
                }
                Some(clean)
            } else {
                None
            };

            let mut store = global_ide_bridge()
                .lock()
                .unwrap_or_else(|p| p.into_inner());
            let (updated_status, accepted_transcript) =
                match store.ingest_events(session_id, status, sanitized_transcript, now) {
                    Ok(res) => res,
                    Err("session_not_found") => return (404, json!({ "error": "session_not_found" })),
                    Err("session_unregistered") => {
                        return (409, json!({ "error": "session_unregistered" }))
                    }
                    Err(code) => return (400, json!({ "error": code })),
                };
            drop(store);

            let mut surface_rev: Option<u64> = None;
            if let Some(doc) = surface_doc {
                let mut sstore = global_surface_store()
                    .lock()
                    .unwrap_or_else(|p| p.into_inner());
                match sstore.publish_surface(session_id, doc) {
                    Ok(stored) => surface_rev = Some(stored.rev),
                    Err(_) => return (400, json!({ "error": "invalid_surface" })),
                }
            }

            if let Some(st) = updated_status.as_deref() {
                update_hub_session_status(state, session_id, st, now);
            } else {
                touch_hub_session(state, session_id, now);
            }
            (
                200,
                json!({
                    "ok": true,
                    "sessionId": session_id,
                    "transcriptAccepted": accepted_transcript,
                    "surfaceRev": surface_rev,
                }),
            )
        }
        ("GET", "commands") => {
            let mut store = global_ide_bridge()
                .lock()
                .unwrap_or_else(|p| p.into_inner());
            match store.drain_commands(session_id) {
                Ok(commands) => (200, json!({ "ok": true, "commands": commands })),
                Err("session_not_found") => (404, json!({ "error": "session_not_found" })),
                Err(code) => (400, json!({ "error": code })),
            }
        }
        ("POST", "unregister") => {
            let mut store = global_ide_bridge()
                .lock()
                .unwrap_or_else(|p| p.into_inner());
            match store.unregister(session_id) {
                Ok(()) => {
                    drop(store);
                    mark_hub_session_unregistered(state, session_id);
                    (200, json!({ "ok": true, "sessionId": session_id, "unregistered": true }))
                }
                Err("session_not_found") => (404, json!({ "error": "session_not_found" })),
                Err(code) => (400, json!({ "error": code })),
            }
        }
        (_, "heartbeat" | "events" | "commands" | "unregister") => {
            (405, json!({ "error": "method_not_allowed" }))
        }
        _ => (404, json!({ "error": "not_found" })),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn device_scoped_dedup_overflow_capability_and_byte_bounded_drain() {
        let mut store = IdeBridgeStore::new();
        let now = 1_000;
        store
            .register(
                "cursor",
                "ide:sess:1",
                "/repo",
                "/repo",
                "Cursor",
                vec!["steer".into()],
                now,
            )
            .unwrap();

        // Device-scoped dedup: same command_id from two devices both enqueue.
        assert!(store.queue_steer("ide:sess:1", [1; 16], [9; 16], "a", now).unwrap());
        assert!(!store.queue_steer("ide:sess:1", [1; 16], [9; 16], "a", now).unwrap());
        assert!(store.queue_steer("ide:sess:1", [2; 16], [9; 16], "b", now).unwrap());

        // Capability enforcement: interrupt not advertised -> rejected.
        assert_eq!(
            store.queue_interrupt("ide:sess:1", [1; 16], [8; 16], now),
            Err("capability_not_supported")
        );

        // Overflow protection: 65th command returns error without burning dedup ID.
        for i in 2..MAX_COMMANDS_PER_SESSION {
            let mut cid = [0u8; 16];
            cid[0] = i as u8;
            assert!(store.queue_steer("ide:sess:1", [1; 16], cid, "msg", now).unwrap());
        }
        let overflow_id = [0xff; 16];
        assert_eq!(
            store.queue_steer("ide:sess:1", [1; 16], overflow_id, "overflow", now),
            Err("command_queue_full")
        );

        let drained = store.drain_commands("ide:sess:1").unwrap();
        assert_eq!(drained.len(), MAX_COMMANDS_PER_SESSION);
        // After draining, the previously rejected command_id is accepted.
        assert!(store.queue_steer("ide:sess:1", [1; 16], overflow_id, "now-fits", now).unwrap());

        // Byte-bounded drain: queue 4 large (~700 KiB) steers, first drain stays <= ~2 MiB.
        let _ = store.drain_commands("ide:sess:1").unwrap();
        let big = "x".repeat(700 * 1024);
        for i in 0..4u8 {
            assert!(store.queue_steer("ide:sess:1", [3; 16], [i; 16], &big, now).unwrap());
        }
        let batch1 = store.drain_commands("ide:sess:1").unwrap();
        assert!(!batch1.is_empty() && batch1.len() < 4);
        let batch2 = store.drain_commands("ide:sess:1").unwrap();
        assert_eq!(batch1.len() + batch2.len(), 4);
    }
}
