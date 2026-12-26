//! Ephemeral Live Visual Surfaces (`MessageBody::Surface`, outer tag 10).
//!
//! Provides:
//! - Safe, secret-redacted auto-synthesis from `TranscriptEntry` slices into
//!   bounded `edith_proto::SurfaceDoc` cards (`DiffReview`, `Progress`).
//! - Process-global `SurfaceStore` (via `LazyLock<Mutex<_>>`) tracking explicit
//!   and auto-synthesized surfaces, monotonic revisions, dismissal tombstones,
//!   and bounded per-session `SurfaceInteraction` queues with `command_id`
//!   idempotency.
//! - Local-auth HTTP/Unix-socket handler for `/remote/surface`.
//! - Metadata-only audit logging (`remote-audit.jsonl`, action `"surface_interact"`).

use crate::remote_control::redact_secrets;
use crate::store::now_ms;
use edith_proto::{
    MAX_SURFACE_DIFF_BYTES, MAX_SURFACE_ID_BYTES, MAX_SURFACE_LABEL_BYTES,
    MAX_SURFACE_SUBTITLE_BYTES, MAX_SURFACE_TIMELINE, MAX_SURFACE_TITLE_BYTES, SurfaceBlock,
    SurfaceDoc, SurfaceExt, SurfaceInteraction, SurfaceKind, SurfaceMetric, SurfaceTimelineStep,
    SurfaceTone, TimelineStatus, TranscriptEntry, TranscriptRole, WireError,
};
use serde_json::{Value, json};
use sha2::{Digest, Sha256};
use std::collections::{HashMap, HashSet, VecDeque};
use std::sync::{LazyLock, Mutex};

pub const MAX_SURFACES_PER_SESSION: usize = 16;
pub const MAX_SESSIONS: usize = 64;
pub const MAX_INTERACTIONS_PER_SESSION: usize = 64;
pub const MAX_COMMAND_IDS_PER_SESSION: usize = 256;
pub const MAX_DISMISSED_PER_SESSION: usize = 32;
pub const MAX_SYNTH_DIFF_BLOCKS: usize = 4;
pub const MAX_HISTORY_ENTRIES: usize = 48;

pub const AUTO_DIFF_SURFACE_ID: &str = "auto-diff-review";
pub const AUTO_PROGRESS_SURFACE_ID: &str = "auto-progress";

const SURFACE_AUDIT_ROTATE_BYTES: u64 = 1024 * 1024;

static SURFACE_STORE: LazyLock<Mutex<SurfaceStore>> = LazyLock::new(|| Mutex::new(SurfaceStore::new()));

/// Process-global thread-safe surface store.
pub fn global_surface_store() -> &'static Mutex<SurfaceStore> {
    &SURFACE_STORE
}

/// Validate a session ID accepted by `/remote/surface` and `SurfaceStore`.
pub fn is_valid_session_id(id: &str) -> bool {
    (1..=96).contains(&id.len())
        && id != "."
        && id != ".."
        && !id.contains("..")
        && id
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || matches!(b, b'-' | b'_' | b'.' | b':'))
}

/// Validate a surface ID matching `edith_proto::surface` plus URL-segment safety.
pub fn is_valid_surface_id(id: &str) -> bool {
    (1..=MAX_SURFACE_ID_BYTES).contains(&id.len())
        && id != "."
        && id != ".."
        && id
            .bytes()
            .all(|b| (0x21..=0x7e).contains(&b) && !matches!(b, b'/' | b'\\' | b'?' | b'#'))
}

fn truncate_utf8(s: &str, max_bytes: usize) -> String {
    if s.len() <= max_bytes {
        return s.to_string();
    }
    s[..s.floor_char_boundary(max_bytes)].to_string()
}

fn sanitize_single_line(raw: &str, max_bytes: usize) -> String {
    let first_pass = redact_secrets(raw);
    let mut cleaned = String::with_capacity(first_pass.len().min(max_bytes));
    let mut last_space = false;
    let mut chars = first_pass.chars().peekable();
    while let Some(ch) = chars.next() {
        let cp = ch as u32;
        if ch == '\x1b' {
            if chars.peek() == Some(&'[') {
                chars.next();
                for next in chars.by_ref() {
                    if ('@'..='~').contains(&next) {
                        break;
                    }
                }
            }
            if !last_space && !cleaned.is_empty() {
                cleaned.push(' ');
                last_space = true;
            }
            continue;
        }
        if matches!(ch, '\n' | '\r' | '\t') {
            if !last_space && !cleaned.is_empty() {
                cleaned.push(' ');
                last_space = true;
            }
            continue;
        }
        if cp < 0x20 || (0x7f..=0x9f).contains(&cp) {
            continue;
        }
        cleaned.push(ch);
        last_space = ch == ' ';
    }
    let second_pass = redact_secrets(&cleaned);
    let trimmed = second_pass.trim();
    let truncated = truncate_utf8(trimmed, max_bytes);
    truncated.trim().to_string()
}

fn sanitize_multi_line(raw: &str, max_bytes: usize) -> String {
    let first_pass = redact_secrets(raw);
    let mut cleaned = String::with_capacity(first_pass.len().min(max_bytes));
    for ch in first_pass.chars() {
        let cp = ch as u32;
        if (cp < 0x20 && !matches!(ch, '\n' | '\r' | '\t')) || (0x7f..=0x9f).contains(&cp) {
            continue;
        }
        cleaned.push(ch);
    }
    let second_pass = redact_secrets(&cleaned);
    truncate_utf8(&second_pass, max_bytes)
}

fn extract_diff_path(entry: &TranscriptEntry) -> String {
    for line in entry.body.lines() {
        if let Some(rest) = line.strip_prefix("+++ ") {
            let trimmed = rest.trim();
            let path = trimmed.strip_prefix("b/").unwrap_or(trimmed);
            let clean = sanitize_single_line(path, MAX_SURFACE_SUBTITLE_BYTES);
            if !clean.is_empty() && clean != "/dev/null" {
                return clean;
            }
        }
    }
    if let Some(title) = entry.title.as_deref() {
        let stripped = title
            .strip_prefix("Edit ")
            .or_else(|| title.strip_prefix("Write "))
            .or_else(|| title.strip_prefix("MultiEdit "))
            .or_else(|| title.strip_prefix("Patch "))
            .unwrap_or(title);
        let clean = sanitize_single_line(stripped, MAX_SURFACE_SUBTITLE_BYTES);
        if !clean.is_empty() {
            return clean;
        }
    }
    "diff".to_string()
}

fn count_diff_lines(hunk: &str) -> (u32, u32) {
    let mut additions: u32 = 0;
    let mut deletions: u32 = 0;
    for line in hunk.lines() {
        if line.starts_with("+++") || line.starts_with("---") {
            continue;
        }
        if line.starts_with('+') {
            additions = additions.saturating_add(1);
        } else if line.starts_with('-') {
            deletions = deletions.saturating_add(1);
        }
    }
    (additions, deletions)
}

fn synthesize_diff_surface(
    entries: &[TranscriptEntry],
    rev: u64,
    timestamp_ms: i64,
) -> Option<SurfaceDoc> {
    let diff_entries: Vec<&TranscriptEntry> = entries
        .iter()
        .filter(|e| e.role == TranscriptRole::Diff)
        .collect();
    if diff_entries.is_empty() {
        return None;
    }

    let mut total_add: u32 = 0;
    let mut total_del: u32 = 0;
    let mut distinct_paths: HashSet<String> = HashSet::new();
    let mut parsed_diffs = Vec::with_capacity(diff_entries.len());
    for entry in &diff_entries {
        let path = extract_diff_path(entry);
        // Count additions/deletions on the full diff body before display truncation.
        let (add, del) = count_diff_lines(&entry.body);
        let hunk = sanitize_multi_line(&entry.body, MAX_SURFACE_DIFF_BYTES);
        total_add = total_add.saturating_add(add);
        total_del = total_del.saturating_add(del);
        distinct_paths.insert(path.clone());
        parsed_diffs.push((path, add, del, hunk));
    }

    let total_files = distinct_paths.len() as u32;
    let mut blocks = Vec::with_capacity(1 + MAX_SYNTH_DIFF_BLOCKS);
    blocks.push(SurfaceBlock::Metrics {
        items: vec![
            SurfaceMetric {
                label: "Files".to_string(),
                value: total_files.to_string(),
                tone: SurfaceTone::Neutral,
            },
            SurfaceMetric {
                label: "Additions".to_string(),
                value: format!("+{total_add}"),
                tone: SurfaceTone::Success,
            },
            SurfaceMetric {
                label: "Deletions".to_string(),
                value: format!("-{total_del}"),
                tone: SurfaceTone::Danger,
            },
        ],
    });

    let start = parsed_diffs.len().saturating_sub(MAX_SYNTH_DIFF_BLOCKS);
    for (path, additions, deletions, hunk) in parsed_diffs.into_iter().skip(start) {
        blocks.push(SurfaceBlock::Diff {
            path,
            additions,
            deletions,
            hunk,
        });
    }

    let title = sanitize_single_line(
        &format!(
            "Diff Review ({total_files} {})",
            if total_files == 1 { "file" } else { "files" }
        ),
        MAX_SURFACE_TITLE_BYTES,
    );
    let subtitle = if total_files > MAX_SYNTH_DIFF_BLOCKS as u32 {
        Some(sanitize_single_line(
            &format!("Showing latest {MAX_SYNTH_DIFF_BLOCKS} of {total_files} diffs"),
            MAX_SURFACE_SUBTITLE_BYTES,
        ))
    } else {
        Some(sanitize_single_line(
            &format!("+{total_add} / -{total_del} across {total_files} change(s)"),
            MAX_SURFACE_SUBTITLE_BYTES,
        ))
    };

    let doc = SurfaceDoc {
        surface_id: AUTO_DIFF_SURFACE_ID.to_string(),
        rev,
        title,
        subtitle,
        kind: SurfaceKind::DiffReview,
        blocks,
        actions: Vec::new(),
        timestamp_ms,
    };
    SurfaceExt::Update(doc.clone()).validate().ok()?;
    Some(doc)
}

fn first_non_empty_line(text: &str) -> Option<String> {
    text.lines()
        .map(str::trim)
        .find(|line| !line.is_empty())
        .map(|line| sanitize_single_line(line, MAX_SURFACE_SUBTITLE_BYTES))
        .filter(|s| !s.is_empty())
}

fn synthesize_progress_surface(
    entries: &[TranscriptEntry],
    rev: u64,
    timestamp_ms: i64,
) -> Option<SurfaceDoc> {
    let tool_entries: Vec<&TranscriptEntry> = entries
        .iter()
        .filter(|e| matches!(e.role, TranscriptRole::ToolUse | TranscriptRole::ToolResult))
        .collect();
    if tool_entries.len() < 2 {
        return None;
    }

    let mut steps: Vec<SurfaceTimelineStep> = Vec::with_capacity(tool_entries.len());
    let mut step_call_ids: Vec<Option<String>> = Vec::with_capacity(tool_entries.len());
    let mut step_base_names: Vec<String> = Vec::with_capacity(tool_entries.len());
    let extract_call_id = |id: &str| -> Option<String> {
        let suffix = id
            .strip_prefix("tu:")
            .or_else(|| id.strip_prefix("tr:"))
            .or_else(|| id.strip_prefix("tool-use:"))
            .or_else(|| id.strip_prefix("tool-result:"))
            .or_else(|| id.strip_prefix("call:"))
            .or_else(|| id.strip_prefix("result:"));
        suffix.filter(|s| !s.is_empty()).map(str::to_string)
    };
    let base_tool_name = |label: &str| -> String {
        label
            .split_whitespace()
            .next()
            .unwrap_or(label)
            .to_ascii_lowercase()
    };
    for entry in &tool_entries {
        let label_raw = entry
            .title
            .as_deref()
            .filter(|s| !s.trim().is_empty())
            .unwrap_or(match entry.role {
                TranscriptRole::ToolUse => "Tool",
                TranscriptRole::ToolResult => "Result",
                _ => "Step",
            });
        let label = sanitize_single_line(label_raw, MAX_SURFACE_LABEL_BYTES);
        let label = if label.is_empty() {
            "Step".to_string()
        } else {
            label
        };
        let detail = first_non_empty_line(&entry.body);
        let call_id = extract_call_id(&entry.id);
        let base_name = base_tool_name(&label);

        match entry.role {
            TranscriptRole::ToolUse => {
                steps.push(SurfaceTimelineStep {
                    label,
                    detail,
                    status: TimelineStatus::Active,
                });
                step_call_ids.push(call_id);
                step_base_names.push(base_name);
            }
            TranscriptRole::ToolResult => {
                let status = if entry.is_error {
                    TimelineStatus::Failed
                } else {
                    TimelineStatus::Done
                };
                // Correlate by (1) shared tool-call ID suffix, (2) base tool name
                // (e.g. "Read file.rs" <-> "Read"), then (3) exact label match.
                let match_idx = call_id
                    .as_deref()
                    .and_then(|cid| {
                        steps.iter().enumerate().position(|(i, s)| {
                            s.status == TimelineStatus::Active
                                && step_call_ids[i].as_deref() == Some(cid)
                        })
                    })
                    .or_else(|| {
                        steps.iter().enumerate().position(|(i, s)| {
                            s.status == TimelineStatus::Active
                                && !base_name.is_empty()
                                && step_base_names[i] == base_name
                        })
                    })
                    .or_else(|| {
                        steps
                            .iter()
                            .position(|s| s.status == TimelineStatus::Active && s.label == label)
                    });
                if let Some(idx) = match_idx {
                    steps[idx].status = status;
                    if let Some(d) = detail {
                        steps[idx].detail = Some(d);
                    }
                } else {
                    steps.push(SurfaceTimelineStep {
                        label,
                        detail,
                        status,
                    });
                    step_call_ids.push(call_id);
                    step_base_names.push(base_name);
                }
            }
            _ => {}
        }
    }

    if steps.is_empty() {
        return None;
    }

    let total = steps.len() as u32;
    let completed = steps
        .iter()
        .filter(|s| matches!(s.status, TimelineStatus::Done | TimelineStatus::Failed))
        .count() as u32;
    let failed = steps
        .iter()
        .filter(|s| s.status == TimelineStatus::Failed)
        .count() as u32;

    let start = steps.len().saturating_sub(MAX_SURFACE_TIMELINE);
    let visible_steps: Vec<SurfaceTimelineStep> = steps.into_iter().skip(start).collect();

    let title = sanitize_single_line("Tool Run Progress", MAX_SURFACE_TITLE_BYTES);
    let subtitle = Some(sanitize_single_line(
        &if failed > 0 {
            format!("{completed}/{total} completed ({failed} failed)")
        } else {
            format!("{completed}/{total} completed")
        },
        MAX_SURFACE_SUBTITLE_BYTES,
    ));
    let progress_label = sanitize_single_line(
        &format!("{completed} of {total} steps"),
        MAX_SURFACE_LABEL_BYTES,
    );

    let doc = SurfaceDoc {
        surface_id: AUTO_PROGRESS_SURFACE_ID.to_string(),
        rev,
        title,
        subtitle,
        kind: SurfaceKind::Progress,
        blocks: vec![
            SurfaceBlock::Progress {
                label: progress_label,
                current: completed.min(total),
                total,
            },
            SurfaceBlock::Timeline {
                steps: visible_steps,
            },
        ],
        actions: Vec::new(),
        timestamp_ms,
    };
    SurfaceExt::Update(doc.clone()).validate().ok()?;
    Some(doc)
}

/// Auto-synthesize bounded, secret-redacted `SurfaceDoc` items from recent
/// transcript entries:
/// - `TranscriptRole::Diff` entries -> `DiffReview` surface (`Metrics` + up to 4 `Diff` blocks)
/// - >= 2 `ToolUse` / `ToolResult` entries -> `Progress` surface (`Progress` + `Timeline` blocks)
///
/// Every returned document is validated via `SurfaceExt::Update(doc).validate()`.
pub fn synthesize_surfaces_from_transcript(
    entries: &[TranscriptEntry],
    base_rev: u64,
    now_ms: i64,
) -> Vec<SurfaceDoc> {
    let rev = base_rev.max(1);
    let mut out = Vec::new();
    if let Some(diff_doc) = synthesize_diff_surface(entries, rev, now_ms) {
        out.push(diff_doc);
    }
    if let Some(progress_doc) = synthesize_progress_surface(entries, rev, now_ms) {
        out.push(progress_doc);
    }
    out
}

fn content_hash(doc: &SurfaceDoc) -> [u8; 32] {
    let payload = json!({
        "surface_id": doc.surface_id,
        "title": doc.title,
        "subtitle": doc.subtitle,
        "kind": doc.kind,
        "blocks": doc.blocks,
        "actions": doc.actions,
    });
    let bytes = serde_json::to_vec(&payload).unwrap_or_default();
    Sha256::digest(&bytes).into()
}

struct StoredSurface {
    doc: SurfaceDoc,
    hash: [u8; 32],
    touch_seq: u64,
}

const MAX_HIGHEST_REV_TRACKED: usize = 256;

#[derive(Default)]
struct SessionSurfaces {
    touch_seq: u64,
    highest_rev: HashMap<String, u64>,
    highest_rev_order: VecDeque<String>,
    explicit: HashMap<String, StoredSurface>,
    auto: HashMap<String, StoredSurface>,
    dismissed: HashSet<String>,
    dismissed_order: VecDeque<String>,
    history: VecDeque<TranscriptEntry>,
    history_ids: HashSet<String>,
    interactions: VecDeque<SurfaceInteraction>,
    seen_commands: HashSet<([u8; 16], [u8; 16])>,
    seen_command_order: VecDeque<([u8; 16], [u8; 16])>,
}

impl SessionSurfaces {
    fn total_surfaces(&self) -> usize {
        self.explicit.len() + self.auto.len()
    }

    fn next_rev_for(&mut self, surface_id: &str, requested: u64) -> Result<u64, WireError> {
        let prev = self.highest_rev.get(surface_id).copied().unwrap_or(0);
        if prev == u64::MAX {
            return Err(WireError::InvalidSurface);
        }
        let next = if prev == 0 {
            requested.max(1)
        } else {
            requested.max(prev + 1)
        };
        if !self.highest_rev.contains_key(surface_id) {
            self.highest_rev_order.push_back(surface_id.to_string());
            while self.highest_rev.len() >= MAX_HIGHEST_REV_TRACKED {
                let mut evicted_any = false;
                let len = self.highest_rev_order.len();
                for _ in 0..len {
                    if let Some(candidate) = self.highest_rev_order.pop_front() {
                        if self.explicit.contains_key(&candidate)
                            || self.auto.contains_key(&candidate)
                        {
                            self.highest_rev_order.push_back(candidate);
                        } else {
                            self.highest_rev.remove(&candidate);
                            evicted_any = true;
                            break;
                        }
                    }
                }
                if !evicted_any {
                    break;
                }
            }
        }
        self.highest_rev.insert(surface_id.to_string(), next);
        Ok(next)
    }

    fn record_dismissed(&mut self, surface_id: &str) {
        if self.dismissed.insert(surface_id.to_string()) {
            self.dismissed_order.push_back(surface_id.to_string());
            while self.dismissed_order.len() > MAX_DISMISSED_PER_SESSION {
                if let Some(evicted) = self.dismissed_order.pop_front() {
                    self.dismissed.remove(&evicted);
                }
            }
        }
    }

    fn clear_dismissed(&mut self, surface_id: &str) {
        if self.dismissed.remove(surface_id) {
            self.dismissed_order.retain(|id| id != surface_id);
        }
    }

    fn evict_for_capacity(&mut self, inserting_id: &str) {
        if self.explicit.contains_key(inserting_id) || self.auto.contains_key(inserting_id) {
            return;
        }
        while self.total_surfaces() >= MAX_SURFACES_PER_SESSION {
            if let Some(auto_key) = self
                .auto
                .iter()
                .min_by_key(|(_, v)| v.touch_seq)
                .map(|(k, _)| k.clone())
            {
                self.auto.remove(&auto_key);
            } else if let Some(exp_key) = self
                .explicit
                .iter()
                .min_by_key(|(_, v)| v.touch_seq)
                .map(|(k, _)| k.clone())
            {
                self.explicit.remove(&exp_key);
            } else {
                break;
            }
        }
    }

    fn active_docs(&self) -> Vec<SurfaceDoc> {
        let mut by_id: HashMap<&str, &SurfaceDoc> = HashMap::new();
        for (id, stored) in &self.auto {
            if !self.dismissed.contains(id) {
                by_id.insert(id.as_str(), &stored.doc);
            }
        }
        for (id, stored) in &self.explicit {
            if !self.dismissed.contains(id) {
                by_id.insert(id.as_str(), &stored.doc);
            }
        }
        let mut docs: Vec<SurfaceDoc> = by_id.into_values().cloned().collect();
        docs.sort_by(|a, b| a.surface_id.cmp(&b.surface_id));
        docs
    }
}

/// Active surface snapshot for a session.
#[derive(Clone, Debug, Default)]
pub struct SurfaceSnapshot {
    pub docs: Vec<SurfaceDoc>,
}

/// Bounded, thread-safe in-memory store for ephemeral surfaces and interactions.
#[derive(Default)]
pub struct SurfaceStore {
    clock: u64,
    sessions: HashMap<String, SessionSurfaces>,
}

impl SurfaceStore {
    pub fn new() -> Self {
        Self::default()
    }

    fn tick(&mut self) -> u64 {
        self.clock = self.clock.saturating_add(1);
        self.clock
    }

    fn ensure_session_mut(&mut self, session_id: &str) -> &mut SessionSurfaces {
        let seq = self.tick();
        if !self.sessions.contains_key(session_id) {
            while self.sessions.len() >= MAX_SESSIONS {
                if let Some(evict_key) = self
                    .sessions
                    .iter()
                    .min_by_key(|(_, s)| s.touch_seq)
                    .map(|(k, _)| k.clone())
                {
                    self.sessions.remove(&evict_key);
                } else {
                    break;
                }
            }
            self.sessions
                .insert(session_id.to_string(), SessionSurfaces::default());
        }
        let session = self.sessions.get_mut(session_id).expect("session inserted");
        session.touch_seq = seq;
        session
    }

    /// Publish or update an explicit surface, overriding any auto-synthesized
    /// surface with the same `surface_id` and enforcing a strictly monotonic `rev`.
    pub fn publish_surface(
        &mut self,
        session_id: &str,
        mut doc: SurfaceDoc,
    ) -> Result<SurfaceDoc, WireError> {
        if !is_valid_session_id(session_id) || !is_valid_surface_id(&doc.surface_id) {
            return Err(WireError::InvalidSurface);
        }
        SurfaceExt::Update(doc.clone()).validate()?;

        let touch = self.tick();
        let session = self.ensure_session_mut(session_id);
        session.clear_dismissed(&doc.surface_id);
        // Removing auto copy before checking capacity ensures an override never
        // double-counts the same surface_id against MAX_SURFACES_PER_SESSION.
        session.auto.remove(&doc.surface_id);
        session.evict_for_capacity(&doc.surface_id);

        doc.rev = session.next_rev_for(&doc.surface_id, doc.rev)?;
        if doc.timestamp_ms == 0 {
            doc.timestamp_ms = now_ms();
        }
        SurfaceExt::Update(doc.clone()).validate()?;
        // Preflight exact encoded envelope size against MAX_RICH_FRAME_BYTES so
        // undeliverable documents (e.g. 12x 4 KiB Code blocks) are rejected at POST.
        let probe = edith_proto::Envelope {
            session_id: if session_id.len() <= 96 && session_id.is_ascii() && !session_id.is_empty() {
                session_id.to_string()
            } else {
                "surface-probe".to_string()
            },
            session_epoch: u64::MAX,
            seq: u64::MAX,
            timestamp_ms: doc.timestamp_ms,
            body: edith_proto::MessageBody::Surface(SurfaceExt::Update(doc.clone())),
        };
        if edith_proto::encode_envelope(&probe, edith_proto::DisplayProfile::RichMobile).is_err() {
            return Err(WireError::FrameTooLarge);
        }
        let hash = content_hash(&doc);
        session.explicit.insert(
            doc.surface_id.clone(),
            StoredSurface {
                doc: doc.clone(),
                hash,
                touch_seq: touch,
            },
        );
        Ok(doc)
    }

    /// Mark a surface as dismissed for `session_id`, suppressing auto-synthesized
    /// surfaces with the same `surface_id` until explicitly re-published.
    pub fn dismiss_surface(
        &mut self,
        session_id: &str,
        surface_id: &str,
    ) -> Result<bool, WireError> {
        if !is_valid_session_id(session_id) || !is_valid_surface_id(surface_id) {
            return Err(WireError::InvalidSurface);
        }
        SurfaceExt::Dismiss {
            surface_id: surface_id.to_string(),
        }
        .validate()?;

        let session = self.ensure_session_mut(session_id);
        let removed_exp = session.explicit.remove(surface_id).is_some();
        let removed_auto = session.auto.remove(surface_id).is_some();
        session.record_dismissed(surface_id);
        Ok(removed_exp || removed_auto)
    }

    /// Ingest newly observed transcript entries for `session_id` and refresh
    /// auto-synthesized surfaces (skipping dismissed or explicitly overridden IDs).
    pub fn ingest_transcript_entries(
        &mut self,
        session_id: &str,
        entries: &[TranscriptEntry],
        timestamp_ms: i64,
    ) {
        if !is_valid_session_id(session_id) || entries.is_empty() {
            return;
        }
        let touch = self.tick();
        let session = self.ensure_session_mut(session_id);
        let mut added = false;
        for entry in entries {
            if !session.history_ids.insert(entry.id.clone()) {
                continue;
            }
            session.history.push_back(entry.clone());
            added = true;
            while session.history.len() > MAX_HISTORY_ENTRIES {
                if let Some(old) = session.history.pop_front() {
                    session.history_ids.remove(&old.id);
                }
            }
        }
        if !added {
            return;
        }
        let history_vec: Vec<TranscriptEntry> = session.history.iter().cloned().collect();
        let synthesized = synthesize_surfaces_from_transcript(&history_vec, 1, timestamp_ms);
        for mut doc in synthesized {
            if session.dismissed.contains(&doc.surface_id)
                || session.explicit.contains_key(&doc.surface_id)
            {
                continue;
            }
            let hash = content_hash(&doc);
            let existing_state = session
                .auto
                .get(&doc.surface_id)
                .map(|existing| (existing.hash, existing.doc.rev));
            match existing_state {
                Some((prev_hash, _)) if prev_hash == hash => continue,
                Some((_, prev_rev)) => {
                    let Ok(next_rev) =
                        session.next_rev_for(&doc.surface_id, prev_rev.saturating_add(1))
                    else {
                        continue;
                    };
                    doc.rev = next_rev;
                    if let Some(existing) = session.auto.get_mut(&doc.surface_id) {
                        existing.doc = doc;
                        existing.hash = hash;
                        existing.touch_seq = touch;
                    }
                }
                None => {
                    session.evict_for_capacity(&doc.surface_id);
                    let Ok(next_rev) = session.next_rev_for(&doc.surface_id, 1) else {
                        continue;
                    };
                    doc.rev = next_rev;
                    session.auto.insert(
                        doc.surface_id.clone(),
                        StoredSurface {
                            doc,
                            hash,
                            touch_seq: touch,
                        },
                    );
                }
            }
        }
    }

    /// Return all active surfaces for `session_id` (explicit overrides auto).
    pub fn snapshot(&self, session_id: &str) -> SurfaceSnapshot {
        let Some(session) = self.sessions.get(session_id) else {
            return SurfaceSnapshot::default();
        };
        SurfaceSnapshot {
            docs: session.active_docs(),
        }
    }

    /// Return merged active surfaces for a wire session ID and optional provider `sid`.
    /// Surfaces published under `sid` override auto surfaces under `wire_id`.
    pub fn snapshot_merged(&self, wire_id: &str, provider_sid: Option<&str>) -> SurfaceSnapshot {
        let mut by_id: HashMap<String, SurfaceDoc> = HashMap::new();
        for doc in self.snapshot(wire_id).docs {
            by_id.insert(doc.surface_id.clone(), doc);
        }
        if let Some(sid) = provider_sid
            && sid != wire_id
        {
            for doc in self.snapshot(sid).docs {
                by_id.insert(doc.surface_id.clone(), doc);
            }
        }
        let mut docs: Vec<SurfaceDoc> = by_id.into_values().collect();
        docs.sort_by(|a, b| a.surface_id.cmp(&b.surface_id));
        docs.truncate(MAX_SURFACES_PER_SESSION);
        SurfaceSnapshot { docs }
    }

    /// Returns `true` if `session_id` currently owns an active or explicit surface with `surface_id`.
    pub fn has_surface(&self, session_id: &str, surface_id: &str) -> bool {
        self.sessions.get(session_id).is_some_and(|s| {
            !s.dismissed.contains(surface_id)
                && (s.explicit.contains_key(surface_id) || s.auto.contains_key(surface_id))
        })
    }

    /// Queue a validated `SurfaceInteraction` for `session_id` scoped by `device_id`.
    /// Validates the active surface document, exact revision, action ID, and selected IDs
    /// atomically before enqueuing. Returns `Ok(false)` on duplicate `(device_id, command_id)`.
    pub fn record_device_interaction(
        &mut self,
        session_id: &str,
        device_id: [u8; 16],
        inter: SurfaceInteraction,
    ) -> Result<bool, WireError> {
        if !is_valid_session_id(session_id) {
            return Err(WireError::InvalidSurface);
        }
        SurfaceExt::Interact(inter.clone()).validate()?;

        let session = self.ensure_session_mut(session_id);
        let active_doc = session
            .explicit
            .get(&inter.surface_id)
            .or_else(|| session.auto.get(&inter.surface_id))
            .filter(|_| !session.dismissed.contains(&inter.surface_id))
            .map(|s| &s.doc)
            .ok_or(WireError::InvalidSurface)?;
        if active_doc.rev != inter.rev {
            return Err(WireError::InvalidSurface);
        }
        if !active_doc.actions.iter().any(|a| a.id == inter.action_id) {
            return Err(WireError::InvalidSurface);
        }
        if !inter.selected_ids.is_empty() {
            let mut valid_ids = HashSet::new();
            for block in &active_doc.blocks {
                match block {
                    SurfaceBlock::Choices { options, .. } => {
                        for opt in options {
                            valid_ids.insert(opt.id.as_str());
                        }
                    }
                    SurfaceBlock::Checklist { items, .. } => {
                        for item in items {
                            valid_ids.insert(item.id.as_str());
                        }
                    }
                    _ => {}
                }
            }
            if inter
                .selected_ids
                .iter()
                .any(|id| !valid_ids.contains(id.as_str()))
            {
                return Err(WireError::InvalidSurface);
            }
        }

        let dedup_key = (device_id, inter.command_id);
        if !session.seen_commands.insert(dedup_key) {
            return Ok(false);
        }
        session.seen_command_order.push_back(dedup_key);
        while session.seen_command_order.len() > MAX_COMMAND_IDS_PER_SESSION {
            if let Some(old_id) = session.seen_command_order.pop_front() {
                session.seen_commands.remove(&old_id);
            }
        }

        if session.interactions.len() >= MAX_INTERACTIONS_PER_SESSION {
            session.interactions.pop_front();
        }
        session.interactions.push_back(inter);
        Ok(true)
    }

    /// Back-compat helper keyed under the local device ID (`[0; 16]`).
    #[allow(dead_code)]
    pub fn record_interaction(
        &mut self,
        session_id: &str,
        inter: SurfaceInteraction,
    ) -> Result<bool, WireError> {
        self.record_device_interaction(session_id, [0u8; 16], inter)
    }

    /// Drain and return all queued interactions for `session_id` in FIFO order.
    pub fn drain_interactions(&mut self, session_id: &str) -> Vec<SurfaceInteraction> {
        let Some(session) = self.sessions.get_mut(session_id) else {
            return Vec::new();
        };
        session.interactions.drain(..).collect()
    }
}

/// Handle local-auth `/remote/surface` HTTP/Unix-socket routes.
/// Caller MUST verify local auth and reject browser `Origin` headers first.
pub fn handle_http_request(method: &str, path: &str, body_bytes: &[u8]) -> (u16, Value) {
    let mut store = match global_surface_store().lock() {
        Ok(guard) => guard,
        Err(poisoned) => poisoned.into_inner(),
    };
    handle_http_request_with_store(&mut store, method, path, body_bytes)
}

pub fn handle_http_request_with_store(
    store: &mut SurfaceStore,
    method: &str,
    path: &str,
    body_bytes: &[u8],
) -> (u16, Value) {
    if path == "/remote/surface" {
        if method != "POST" {
            return (405, json!({ "error": "method_not_allowed" }));
        }
        let Ok(payload) = serde_json::from_slice::<Value>(body_bytes) else {
            return (400, json!({ "error": "invalid_json" }));
        };
        let Some(session_id) = payload.get("sessionId").and_then(Value::as_str) else {
            return (400, json!({ "error": "missing_session_id" }));
        };
        if !is_valid_session_id(session_id) {
            return (400, json!({ "error": "invalid_session_id" }));
        }
        let Some(surface_val) = payload.get("surface") else {
            return (400, json!({ "error": "missing_surface" }));
        };
        let Ok(doc) = serde_json::from_value::<SurfaceDoc>(surface_val.clone()) else {
            return (400, json!({ "error": "invalid_surface" }));
        };
        if SurfaceExt::Update(doc.clone()).validate().is_err() {
            return (400, json!({ "error": "invalid_surface" }));
        }
        return match store.publish_surface(session_id, doc) {
            Ok(stored) => (
                200,
                json!({
                    "ok": true,
                    "surfaceId": stored.surface_id,
                    "rev": stored.rev,
                }),
            ),
            Err(_) => (400, json!({ "error": "invalid_surface" })),
        };
    }

    let Some(rest) = path.strip_prefix("/remote/surface/") else {
        return (404, json!({ "error": "not_found" }));
    };
    let segments: Vec<&str> = rest.split('/').collect();
    if segments.len() != 2 || segments[0].is_empty() || segments[1].is_empty() {
        return (404, json!({ "error": "not_found" }));
    }
    let session_id = segments[0];
    let second = segments[1];

    match method {
        "GET" if second == "interactions" => {
            if !is_valid_session_id(session_id) {
                return (400, json!({ "error": "invalid_session_id" }));
            }
            let interactions = store.drain_interactions(session_id);
            (
                200,
                json!({
                    "ok": true,
                    "interactions": interactions,
                }),
            )
        }
        "DELETE" => {
            if !is_valid_session_id(session_id) || !is_valid_surface_id(second) {
                return (400, json!({ "error": "invalid_id" }));
            }
            match store.dismiss_surface(session_id, second) {
                Ok(_) => (200, json!({ "ok": true })),
                Err(_) => (400, json!({ "error": "invalid_id" })),
            }
        }
        "GET" | "POST" => (405, json!({ "error": "method_not_allowed" })),
        _ => (405, json!({ "error": "method_not_allowed" })),
    }
}

/// Append a metadata-only audit entry to `remote-audit.jsonl` with `O_NOFOLLOW`
/// and `0600` owner-only permissions. Never logs `note` or `selected_ids` text.
pub fn audit_surface_interaction(
    data_dir: &std::path::Path,
    device_id: &[u8; 16],
    session_id: &str,
    inter: &SurfaceInteraction,
    result: &str,
) {
    use std::fs::{self, OpenOptions};
    use std::io::Write;
    use std::os::unix::fs::{MetadataExt, OpenOptionsExt};

    let path = data_dir.join(crate::host_catalog::AUDIT_FILE);
    if let Ok(meta) = path.symlink_metadata()
        && meta.is_file()
        && meta.len() > SURFACE_AUDIT_ROTATE_BYTES
    {
        let _ = fs::rename(
            &path,
            data_dir.join(format!("{}.1", crate::host_catalog::AUDIT_FILE)),
        );
    }
    let line = json!({
        "ts": now_ms(),
        "action": "surface_interact",
        "deviceId": hex::encode(device_id),
        "sessionId": session_id,
        "surfaceId": inter.surface_id,
        "actionId": inter.action_id,
        "rev": inter.rev,
        "selectedCount": inter.selected_ids.len(),
        "hasNote": inter.note.as_deref().is_some_and(|n| !n.is_empty()),
        "result": result,
    });
    let file = OpenOptions::new()
        .append(true)
        .create(true)
        .mode(0o600)
        .custom_flags(libc::O_NOFOLLOW)
        .open(&path);
    if let Ok(mut file) = file
        && file
            .metadata()
            .is_ok_and(|m| m.is_file() && m.uid() == edith_pty::current_euid())
    {
        let _ = writeln!(file, "{line}");
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use edith_proto::{ActionStyle, SurfaceAction};

    fn make_entry(id: &str, role: TranscriptRole, title: Option<&str>, body: &str, is_error: bool) -> TranscriptEntry {
        TranscriptEntry {
            id: id.to_string(),
            role,
            title: title.map(str::to_string),
            body: body.to_string(),
            is_error,
            timestamp_ms: 1_700_000_000_000,
        }
    }

    fn make_doc(id: &str, rev: u64, title: &str) -> SurfaceDoc {
        SurfaceDoc {
            surface_id: id.to_string(),
            rev,
            title: title.to_string(),
            subtitle: None,
            kind: SurfaceKind::Summary,
            blocks: vec![SurfaceBlock::Notice {
                tone: SurfaceTone::Neutral,
                text: "hello".to_string(),
            }],
            actions: vec![SurfaceAction {
                id: "ack".to_string(),
                label: "Acknowledge".to_string(),
                style: ActionStyle::Primary,
                requires_confirm: false,
            }],
            timestamp_ms: 1_700_000_000_000,
        }
    }

    #[test]
    fn synthesize_diff_review_and_cap_to_four_blocks_with_redaction() {
        let mut entries = Vec::new();
        for i in 0..6 {
            let body = format!(
                "--- a/src/file_{i}.rs\n+++ b/src/file_{i}.rs\n-let key = \"sk-proj-1234567890abcdefghijklmnop\";\n+let key = \"ok_{i}\";\n+let extra = {i};\n"
            );
            entries.push(make_entry(
                &format!("d{i}"),
                TranscriptRole::Diff,
                Some(&format!("Edit src/file_{i}.rs")),
                &body,
                false,
            ));
        }
        let docs = synthesize_surfaces_from_transcript(&entries, 3, 1_700_000_000_123);
        assert_eq!(docs.len(), 1);
        let doc = &docs[0];
        assert_eq!(doc.surface_id, AUTO_DIFF_SURFACE_ID);
        assert_eq!(doc.kind, SurfaceKind::DiffReview);
        assert_eq!(doc.rev, 3);
        assert!(SurfaceExt::Update(doc.clone()).validate().is_ok());

        // 1 Metrics block + 4 Diff blocks (latest 4 of 6)
        assert_eq!(doc.blocks.len(), 5);
        match &doc.blocks[0] {
            SurfaceBlock::Metrics { items } => {
                assert_eq!(items.len(), 3);
                assert_eq!(items[0].value, "6");
                assert_eq!(items[1].value, "+12");
                assert_eq!(items[2].value, "-6");
            }
            other => panic!("expected Metrics block, got {other:?}"),
        }
        let rendered = serde_json::to_string(doc).unwrap();
        assert!(
            !rendered.contains("sk-proj-1234567890abcdefghijklmnop"),
            "secret must be redacted from diff surface"
        );
        match &doc.blocks[1] {
            SurfaceBlock::Diff { path, .. } => assert_eq!(path, "src/file_2.rs"),
            other => panic!("expected Diff block, got {other:?}"),
        }
    }

    #[test]
    fn synthesize_progress_requires_two_tool_entries_and_redacts_secrets() {
        let single = vec![make_entry(
            "t1",
            TranscriptRole::ToolUse,
            Some("Bash"),
            "echo hi",
            false,
        )];
        assert!(synthesize_surfaces_from_transcript(&single, 1, 10).is_empty());

        let entries = vec![
            make_entry(
                "t1",
                TranscriptRole::ToolUse,
                Some("Bash"),
                "TOKEN=ghp_1234567890abcdefghijklmnopqrstuvwx",
                false,
            ),
            make_entry("t2", TranscriptRole::ToolResult, Some("Bash"), "ok", false),
            make_entry("t3", TranscriptRole::ToolUse, Some("Test"), "cargo test", false),
            make_entry(
                "t4",
                TranscriptRole::ToolResult,
                Some("Test"),
                "failed: assertion",
                true,
            ),
            make_entry("t5", TranscriptRole::ToolUse, Some("Build"), "cargo build", false),
        ];
        let docs = synthesize_surfaces_from_transcript(&entries, 1, 99);
        assert_eq!(docs.len(), 1);
        let doc = &docs[0];
        assert_eq!(doc.surface_id, AUTO_PROGRESS_SURFACE_ID);
        assert_eq!(doc.kind, SurfaceKind::Progress);
        assert!(SurfaceExt::Update(doc.clone()).validate().is_ok());
        assert!(
            !serde_json::to_string(doc)
                .unwrap()
                .contains("ghp_1234567890abcdefghijklmnopqrstuvwx")
        );
        match &doc.blocks[0] {
            SurfaceBlock::Progress { current, total, .. } => {
                assert_eq!(*current, 2);
                assert_eq!(*total, 3);
            }
            other => panic!("expected Progress block, got {other:?}"),
        }
        match &doc.blocks[1] {
            SurfaceBlock::Timeline { steps } => {
                assert_eq!(steps.len(), 3);
                assert_eq!(steps[0].status, TimelineStatus::Done);
                assert_eq!(steps[1].status, TimelineStatus::Failed);
                assert_eq!(steps[2].status, TimelineStatus::Active);
            }
            other => panic!("expected Timeline block, got {other:?}"),
        }
    }

    #[test]
    fn explicit_surface_overrides_auto_and_dismiss_suppresses_until_republish() {
        let mut store = SurfaceStore::new();
        let diffs = vec![make_entry(
            "d1",
            TranscriptRole::Diff,
            Some("Edit a.rs"),
            "--- a/a.rs\n+++ b/a.rs\n-old\n+new\n",
            false,
        )];
        store.ingest_transcript_entries("sess-1", &diffs, 100);
        let snap1 = store.snapshot("sess-1");
        assert_eq!(snap1.docs.len(), 1);
        assert_eq!(snap1.docs[0].surface_id, AUTO_DIFF_SURFACE_ID);
        assert_eq!(snap1.docs[0].rev, 1);

        // Explicit surface overrides auto surface with same ID and advances rev.
        let override_doc = make_doc(AUTO_DIFF_SURFACE_ID, 1, "Custom Diff Summary");
        let stored = store.publish_surface("sess-1", override_doc).unwrap();
        assert_eq!(stored.rev, 2);
        let snap2 = store.snapshot("sess-1");
        assert_eq!(snap2.docs.len(), 1);
        assert_eq!(snap2.docs[0].title, "Custom Diff Summary");
        assert_eq!(snap2.docs[0].rev, 2);

        // Dismiss removes it and suppresses subsequent auto-synthesis for that ID.
        assert!(store.dismiss_surface("sess-1", AUTO_DIFF_SURFACE_ID).unwrap());
        assert!(store.snapshot("sess-1").docs.is_empty());
        let diffs2 = vec![make_entry(
            "d2",
            TranscriptRole::Diff,
            Some("Edit b.rs"),
            "--- a/b.rs\n+++ b/b.rs\n+hello\n",
            false,
        )];
        store.ingest_transcript_entries("sess-1", &diffs2, 200);
        assert!(store.snapshot("sess-1").docs.is_empty());

        // Re-publishing explicitly clears tombstone with strictly higher rev.
        let republished = store
            .publish_surface("sess-1", make_doc(AUTO_DIFF_SURFACE_ID, 1, "Restored"))
            .unwrap();
        assert_eq!(republished.rev, 3);
        assert_eq!(store.snapshot("sess-1").docs[0].title, "Restored");
    }

    #[test]
    fn interaction_idempotency_and_bounds() {
        let mut store = SurfaceStore::new();
        let mut doc = make_doc("card-1", 1, "Choice card");
        doc.blocks.push(SurfaceBlock::Choices {
            group_id: "g1".to_string(),
            prompt: "Pick".to_string(),
            multi: false,
            options: vec![edith_proto::SurfaceChoice {
                id: "opt-a".to_string(),
                label: "Option A".to_string(),
                description: None,
            }],
        });
        store.publish_surface("s1", doc).unwrap();

        let inter = SurfaceInteraction {
            command_id: [7; 16],
            surface_id: "card-1".to_string(),
            rev: 1,
            action_id: "ack".to_string(),
            selected_ids: vec!["opt-a".to_string()],
            note: Some("note".to_string()),
        };
        assert!(store.record_device_interaction("s1", [1; 16], inter.clone()).unwrap());
        assert!(!store.record_device_interaction("s1", [1; 16], inter.clone()).unwrap());
        // Distinct device with same command_id is accepted independently.
        assert!(store.record_device_interaction("s1", [2; 16], inter.clone()).unwrap());
        // Stale rev / unknown action / invalid selection rejected.
        let mut bad_rev = inter.clone();
        bad_rev.command_id = [8; 16];
        bad_rev.rev = 99;
        assert!(store.record_device_interaction("s1", [1; 16], bad_rev).is_err());
        let mut bad_sel = inter.clone();
        bad_sel.command_id = [9; 16];
        bad_sel.selected_ids = vec!["nonexistent".to_string()];
        assert!(store.record_device_interaction("s1", [1; 16], bad_sel).is_err());
        let drained = store.drain_interactions("s1");
        assert_eq!(drained.len(), 2);
        assert!(store.drain_interactions("s1").is_empty());

        // Oversized document exceeding MAX_RICH_FRAME_BYTES rejected at publish.
        let mut huge = make_doc("huge", 1, "Too big");
        huge.blocks = (0..14)
            .map(|_| SurfaceBlock::Code {
                language: Some("txt".to_string()),
                text: "a".repeat(4000),
            })
            .collect();
        assert_eq!(store.publish_surface("s1", huge), Err(WireError::FrameTooLarge));

        // Cap at MAX_INTERACTIONS_PER_SESSION
        for i in 0..(MAX_INTERACTIONS_PER_SESSION + 10) {
            let mut cid = [0u8; 16];
            cid[..8].copy_from_slice(&(i as u64).to_le_bytes());
            let item = SurfaceInteraction {
                command_id: cid,
                surface_id: "card-1".to_string(),
                rev: 1,
                action_id: "ack".to_string(),
                selected_ids: vec![],
                note: None,
            };
            assert!(store.record_interaction("s1", item).unwrap());
        }
        let drained = store.drain_interactions("s1");
        assert_eq!(drained.len(), MAX_INTERACTIONS_PER_SESSION);
    }

    #[test]
    fn http_handler_validates_publish_dismiss_and_interactions() {
        let mut store = SurfaceStore::new();
        let valid_doc = make_doc("card-1", 1, "Deploy Ready");
        let body = serde_json::to_vec(&json!({
            "sessionId": "sess-http-1",
            "surface": valid_doc,
        }))
        .unwrap();
        let (code, resp) =
            handle_http_request_with_store(&mut store, "POST", "/remote/surface", &body);
        assert_eq!(code, 200);
        assert_eq!(resp["ok"], true);
        assert_eq!(resp["surfaceId"], "card-1");
        assert_eq!(resp["rev"], 1);

        // Invalid surface ID -> 400
        let bad_doc = make_doc("bad id with spaces", 1, "Nope");
        let bad_body = serde_json::to_vec(&json!({
            "sessionId": "sess-http-1",
            "surface": bad_doc,
        }))
        .unwrap();
        let (code, _) =
            handle_http_request_with_store(&mut store, "POST", "/remote/surface", &bad_body);
        assert_eq!(code, 400);

        // Interactions drain
        store
            .record_interaction(
                "sess-http-1",
                SurfaceInteraction {
                    command_id: [1; 16],
                    surface_id: "card-1".to_string(),
                    rev: 1,
                    action_id: "ack".to_string(),
                    selected_ids: vec![],
                    note: None,
                },
            )
            .unwrap();
        let (code, resp) = handle_http_request_with_store(
            &mut store,
            "GET",
            "/remote/surface/sess-http-1/interactions",
            &[],
        );
        assert_eq!(code, 200);
        assert_eq!(resp["interactions"].as_array().unwrap().len(), 1);

        // Dismiss
        let (code, resp) = handle_http_request_with_store(
            &mut store,
            "DELETE",
            "/remote/surface/sess-http-1/card-1",
            &[],
        );
        assert_eq!(code, 200);
        assert_eq!(resp["ok"], true);
        assert!(store.snapshot("sess-http-1").docs.is_empty());
    }

    #[test]
    fn diff_counts_distinct_paths_before_truncation_and_progress_correlates_tools() {
        let big_body = format!(
            "--- a/src/foo.rs\n+++ b/src/foo.rs\n{}",
            "+line\n".repeat(1200)
        );
        let diffs = vec![
            make_entry("d1", TranscriptRole::Diff, Some("src/foo.rs"), &big_body, false),
            make_entry(
                "d2",
                TranscriptRole::Diff,
                Some("src/foo.rs"),
                "--- a/src/foo.rs\n+++ b/src/foo.rs\n-old\n+new\n",
                false,
            ),
        ];
        let diff_doc = synthesize_diff_surface(&diffs, 1, 100).unwrap();
        match &diff_doc.blocks[0] {
            SurfaceBlock::Metrics { items } => {
                assert_eq!(items[0].value, "1", "distinct path count should be 1");
                assert_eq!(items[1].value, "+1201", "additions counted before truncation");
                assert_eq!(items[2].value, "-1");
            }
            _ => panic!("expected metrics block"),
        }

        let tools = vec![
            make_entry("tu:1", TranscriptRole::ToolUse, Some("Read src/main.rs"), "", false),
            make_entry("tr:1", TranscriptRole::ToolResult, Some("Read"), "ok", false),
            make_entry("tu:2", TranscriptRole::ToolUse, Some("Bash cargo test"), "", false),
            make_entry("tr:2", TranscriptRole::ToolResult, Some("Bash"), "passed", false),
        ];
        let prog_doc = synthesize_progress_surface(&tools, 1, 200).unwrap();
        assert_eq!(prog_doc.subtitle.as_deref(), Some("2/2 completed"));
    }

    #[test]
    fn rev_exhaustion_rejected_and_history_bounded() {
        let mut session = SessionSurfaces::default();
        session.highest_rev.insert("exhausted".to_string(), u64::MAX);
        assert_eq!(
            session.next_rev_for("exhausted", 1),
            Err(WireError::InvalidSurface)
        );
        for i in 0..320 {
            let id = format!("s-{i}");
            assert!(session.next_rev_for(&id, 1).is_ok());
        }
        assert!(session.highest_rev.len() <= MAX_HIGHEST_REV_TRACKED);
    }
}
