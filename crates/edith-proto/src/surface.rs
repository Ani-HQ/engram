//! Declarative ephemeral visual surfaces (`MessageBody::Surface`, outer tag 10).
//! Pure data AST — zero scripts, zero HTML execution, strictly bounded for
//! `RichMobile` controllers. Hosts never emit tag 10 to `Epaper296x128`.

use alloc::{string::String, vec::Vec};
use serde::{Deserialize, Serialize};

use crate::wire::WireError;

pub const MAX_SURFACE_ID_BYTES: usize = 64;
pub const MAX_SURFACE_TITLE_BYTES: usize = 160;
pub const MAX_SURFACE_SUBTITLE_BYTES: usize = 240;
pub const MAX_SURFACE_BLOCKS: usize = 24;
pub const MAX_SURFACE_ACTIONS: usize = 6;
pub const MAX_SURFACE_ACTION_LABEL_BYTES: usize = 48;
pub const MAX_SURFACE_MARKDOWN_BYTES: usize = 2048;
pub const MAX_SURFACE_DIFF_BYTES: usize = 4096;
pub const MAX_SURFACE_CODE_BYTES: usize = 4096;
pub const MAX_SURFACE_METRICS: usize = 6;
pub const MAX_SURFACE_KV_ROWS: usize = 12;
pub const MAX_SURFACE_CHOICES: usize = 8;
pub const MAX_SURFACE_CHECKLIST: usize = 12;
pub const MAX_SURFACE_TIMELINE: usize = 12;
pub const MAX_SURFACE_SELECTED_IDS: usize = 16;
pub const MAX_SURFACE_NOTE_BYTES: usize = 1024;
pub const MAX_SURFACE_LABEL_BYTES: usize = 160;
pub const MAX_SURFACE_TEXT_BYTES: usize = 512;

/// Append-only: never reorder variants.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
pub enum SurfaceExt {
    Update(SurfaceDoc),
    Dismiss {
        surface_id: String,
    },
    Interact(SurfaceInteraction),
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
pub enum SurfaceKind {
    Summary,
    DiffReview,
    Decision,
    Progress,
    Comparison,
    Custom,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
pub enum SurfaceTone {
    Neutral,
    Accent,
    Warning,
    Danger,
    Success,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
pub enum ActionStyle {
    Primary,
    Secondary,
    Destructive,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
pub enum TimelineStatus {
    Pending,
    Active,
    Done,
    Failed,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
pub struct SurfaceMetric {
    pub label: String,
    pub value: String,
    pub tone: SurfaceTone,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
pub struct SurfaceKeyValue {
    pub key: String,
    pub value: String,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
pub struct SurfaceChoice {
    pub id: String,
    pub label: String,
    pub description: Option<String>,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
pub struct SurfaceChecklistItem {
    pub id: String,
    pub label: String,
    pub checked: bool,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
pub struct SurfaceTimelineStep {
    pub label: String,
    pub detail: Option<String>,
    pub status: TimelineStatus,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
pub enum SurfaceBlock {
    Markdown {
        text: String,
    },
    Metrics {
        #[serde(deserialize_with = "crate::wire::bounded_vec::<_, _, 6>")]
        items: Vec<SurfaceMetric>,
    },
    KeyValue {
        #[serde(deserialize_with = "crate::wire::bounded_vec::<_, _, 12>")]
        rows: Vec<SurfaceKeyValue>,
    },
    Diff {
        path: String,
        additions: u32,
        deletions: u32,
        hunk: String,
    },
    Choices {
        group_id: String,
        prompt: String,
        multi: bool,
        #[serde(deserialize_with = "crate::wire::bounded_vec::<_, _, 8>")]
        options: Vec<SurfaceChoice>,
    },
    Checklist {
        group_id: String,
        #[serde(deserialize_with = "crate::wire::bounded_vec::<_, _, 12>")]
        items: Vec<SurfaceChecklistItem>,
    },
    Timeline {
        #[serde(deserialize_with = "crate::wire::bounded_vec::<_, _, 12>")]
        steps: Vec<SurfaceTimelineStep>,
    },
    Code {
        language: Option<String>,
        text: String,
    },
    Notice {
        tone: SurfaceTone,
        text: String,
    },
    Progress {
        label: String,
        current: u32,
        total: u32,
    },
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
pub struct SurfaceAction {
    pub id: String,
    pub label: String,
    pub style: ActionStyle,
    pub requires_confirm: bool,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
pub struct SurfaceDoc {
    pub surface_id: String,
    #[serde(with = "crate::wire::decimal")]
    pub rev: u64,
    pub title: String,
    pub subtitle: Option<String>,
    pub kind: SurfaceKind,
    #[serde(deserialize_with = "crate::wire::bounded_vec::<_, _, 24>")]
    pub blocks: Vec<SurfaceBlock>,
    #[serde(deserialize_with = "crate::wire::bounded_vec::<_, _, 6>")]
    pub actions: Vec<SurfaceAction>,
    #[serde(with = "crate::wire::decimal")]
    pub timestamp_ms: i64,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
pub struct SurfaceInteraction {
    pub command_id: [u8; 16],
    pub surface_id: String,
    #[serde(with = "crate::wire::decimal")]
    pub rev: u64,
    pub action_id: String,
    #[serde(deserialize_with = "crate::wire::bounded_vec::<_, _, 16>")]
    pub selected_ids: Vec<String>,
    pub note: Option<String>,
}

fn valid_id(id: &str) -> bool {
    (1..=MAX_SURFACE_ID_BYTES).contains(&id.len())
        && id.bytes().all(|b| (0x21..=0x7e).contains(&b))
}

fn has_control(s: &str) -> bool {
    s.chars().any(|c| {
        let cp = c as u32;
        cp < 0x20 || (0x7f..=0x9f).contains(&cp)
    })
}

fn has_bad_multiline_control(s: &str) -> bool {
    s.chars().any(|c| {
        let cp = c as u32;
        (cp < 0x20 && !matches!(c, '\n' | '\r' | '\t')) || (0x7f..=0x9f).contains(&cp)
    })
}

fn valid_single_line(s: &str, max_bytes: usize) -> bool {
    s.len() <= max_bytes && !has_control(s)
}

fn valid_multi_line(s: &str, max_bytes: usize) -> bool {
    s.len() <= max_bytes && !has_bad_multiline_control(s)
}

fn validate_block(block: &SurfaceBlock) -> Result<(), WireError> {
    match block {
        SurfaceBlock::Markdown { text } => {
            if !valid_multi_line(text, MAX_SURFACE_MARKDOWN_BYTES) {
                return Err(WireError::InvalidSurface);
            }
        }
        SurfaceBlock::Metrics { items } => {
            if items.is_empty() || items.len() > MAX_SURFACE_METRICS {
                return Err(WireError::InvalidSurface);
            }
            for item in items {
                if item.label.is_empty()
                    || !valid_single_line(&item.label, MAX_SURFACE_LABEL_BYTES)
                    || !valid_single_line(&item.value, MAX_SURFACE_LABEL_BYTES)
                {
                    return Err(WireError::InvalidSurface);
                }
            }
        }
        SurfaceBlock::KeyValue { rows } => {
            if rows.is_empty() || rows.len() > MAX_SURFACE_KV_ROWS {
                return Err(WireError::InvalidSurface);
            }
            for row in rows {
                if row.key.is_empty()
                    || !valid_single_line(&row.key, MAX_SURFACE_LABEL_BYTES)
                    || !valid_single_line(&row.value, MAX_SURFACE_TEXT_BYTES)
                {
                    return Err(WireError::InvalidSurface);
                }
            }
        }
        SurfaceBlock::Diff { path, hunk, .. } => {
            if path.is_empty()
                || !valid_single_line(path, MAX_SURFACE_SUBTITLE_BYTES)
                || !valid_multi_line(hunk, MAX_SURFACE_DIFF_BYTES)
            {
                return Err(WireError::InvalidSurface);
            }
        }
        SurfaceBlock::Choices {
            group_id,
            prompt,
            options,
            ..
        } => {
            if !valid_id(group_id)
                || !valid_single_line(prompt, MAX_SURFACE_SUBTITLE_BYTES)
                || options.is_empty()
                || options.len() > MAX_SURFACE_CHOICES
            {
                return Err(WireError::InvalidSurface);
            }
            let mut seen: [&str; MAX_SURFACE_CHOICES] = [""; MAX_SURFACE_CHOICES];
            for (idx, opt) in options.iter().enumerate() {
                if !valid_id(&opt.id)
                    || seen[..idx].contains(&opt.id.as_str())
                    || opt.label.is_empty()
                    || !valid_single_line(&opt.label, MAX_SURFACE_LABEL_BYTES)
                    || opt
                        .description
                        .as_deref()
                        .is_some_and(|d| !valid_single_line(d, MAX_SURFACE_SUBTITLE_BYTES))
                {
                    return Err(WireError::InvalidSurface);
                }
                seen[idx] = opt.id.as_str();
            }
        }
        SurfaceBlock::Checklist { group_id, items } => {
            if !valid_id(group_id) || items.is_empty() || items.len() > MAX_SURFACE_CHECKLIST {
                return Err(WireError::InvalidSurface);
            }
            let mut seen: [&str; MAX_SURFACE_CHECKLIST] = [""; MAX_SURFACE_CHECKLIST];
            for (idx, item) in items.iter().enumerate() {
                if !valid_id(&item.id)
                    || seen[..idx].contains(&item.id.as_str())
                    || item.label.is_empty()
                    || !valid_single_line(&item.label, MAX_SURFACE_SUBTITLE_BYTES)
                {
                    return Err(WireError::InvalidSurface);
                }
                seen[idx] = item.id.as_str();
            }
        }
        SurfaceBlock::Timeline { steps } => {
            if steps.is_empty() || steps.len() > MAX_SURFACE_TIMELINE {
                return Err(WireError::InvalidSurface);
            }
            for step in steps {
                if step.label.is_empty()
                    || !valid_single_line(&step.label, MAX_SURFACE_LABEL_BYTES)
                    || step
                        .detail
                        .as_deref()
                        .is_some_and(|d| !valid_single_line(d, MAX_SURFACE_SUBTITLE_BYTES))
                {
                    return Err(WireError::InvalidSurface);
                }
            }
        }
        SurfaceBlock::Code { language, text } => {
            if language
                .as_deref()
                .is_some_and(|l| !valid_single_line(l, 32))
                || !valid_multi_line(text, MAX_SURFACE_CODE_BYTES)
            {
                return Err(WireError::InvalidSurface);
            }
        }
        SurfaceBlock::Notice { text, .. } => {
            if text.is_empty() || !valid_single_line(text, MAX_SURFACE_TEXT_BYTES) {
                return Err(WireError::InvalidSurface);
            }
        }
        SurfaceBlock::Progress {
            label,
            current,
            total,
        } => {
            if label.is_empty()
                || !valid_single_line(label, MAX_SURFACE_LABEL_BYTES)
                || *total == 0
                || *current > *total
            {
                return Err(WireError::InvalidSurface);
            }
        }
    }
    Ok(())
}

impl SurfaceExt {
    pub fn validate(&self) -> Result<(), WireError> {
        match self {
            Self::Update(doc) => {
                if !valid_id(&doc.surface_id)
                    || doc.title.is_empty()
                    || !valid_single_line(&doc.title, MAX_SURFACE_TITLE_BYTES)
                    || doc
                        .subtitle
                        .as_deref()
                        .is_some_and(|s| !valid_single_line(s, MAX_SURFACE_SUBTITLE_BYTES))
                    || doc.blocks.len() > MAX_SURFACE_BLOCKS
                    || doc.actions.len() > MAX_SURFACE_ACTIONS
                {
                    return Err(WireError::InvalidSurface);
                }
                let mut seen_groups: [&str; MAX_SURFACE_BLOCKS] = [""; MAX_SURFACE_BLOCKS];
                let mut group_count = 0usize;
                let mut seen_selectables: [&str; MAX_SURFACE_BLOCKS * MAX_SURFACE_CHECKLIST] =
                    [""; MAX_SURFACE_BLOCKS * MAX_SURFACE_CHECKLIST];
                let mut selectable_count = 0usize;
                for block in &doc.blocks {
                    validate_block(block)?;
                    match block {
                        SurfaceBlock::Choices {
                            group_id, options, ..
                        } => {
                            if seen_groups[..group_count].contains(&group_id.as_str()) {
                                return Err(WireError::InvalidSurface);
                            }
                            seen_groups[group_count] = group_id.as_str();
                            group_count += 1;
                            for opt in options {
                                if seen_selectables[..selectable_count].contains(&opt.id.as_str()) {
                                    return Err(WireError::InvalidSurface);
                                }
                                seen_selectables[selectable_count] = opt.id.as_str();
                                selectable_count += 1;
                            }
                        }
                        SurfaceBlock::Checklist { group_id, items } => {
                            if seen_groups[..group_count].contains(&group_id.as_str()) {
                                return Err(WireError::InvalidSurface);
                            }
                            seen_groups[group_count] = group_id.as_str();
                            group_count += 1;
                            for item in items {
                                if seen_selectables[..selectable_count].contains(&item.id.as_str())
                                {
                                    return Err(WireError::InvalidSurface);
                                }
                                seen_selectables[selectable_count] = item.id.as_str();
                                selectable_count += 1;
                            }
                        }
                        _ => {}
                    }
                }
                let mut seen: [&str; MAX_SURFACE_ACTIONS] = [""; MAX_SURFACE_ACTIONS];
                for (idx, action) in doc.actions.iter().enumerate() {
                    if !valid_id(&action.id)
                        || seen[..idx].contains(&action.id.as_str())
                        || action.label.is_empty()
                        || !valid_single_line(&action.label, MAX_SURFACE_ACTION_LABEL_BYTES)
                    {
                        return Err(WireError::InvalidSurface);
                    }
                    seen[idx] = action.id.as_str();
                }
                Ok(())
            }
            Self::Dismiss { surface_id } => {
                if valid_id(surface_id) {
                    Ok(())
                } else {
                    Err(WireError::InvalidSurface)
                }
            }
            Self::Interact(inter) => {
                if !valid_id(&inter.surface_id)
                    || !valid_id(&inter.action_id)
                    || inter.selected_ids.len() > MAX_SURFACE_SELECTED_IDS
                    || inter.selected_ids.iter().any(|id| !valid_id(id))
                    || inter
                        .note
                        .as_deref()
                        .is_some_and(|n| !valid_multi_line(n, MAX_SURFACE_NOTE_BYTES))
                {
                    return Err(WireError::InvalidSurface);
                }
                Ok(())
            }
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use alloc::vec;

    #[test]
    fn rejects_duplicate_group_and_selectable_ids_across_blocks() {
        let base = SurfaceDoc {
            surface_id: "s1".into(),
            rev: 1,
            title: "Choices".into(),
            subtitle: None,
            kind: SurfaceKind::Decision,
            blocks: vec![
                SurfaceBlock::Choices {
                    group_id: "g1".into(),
                    prompt: "First".into(),
                    multi: false,
                    options: vec![SurfaceChoice {
                        id: "opt-1".into(),
                        label: "One".into(),
                        description: None,
                    }],
                },
                SurfaceBlock::Choices {
                    group_id: "g1".into(),
                    prompt: "Second".into(),
                    multi: false,
                    options: vec![SurfaceChoice {
                        id: "opt-2".into(),
                        label: "Two".into(),
                        description: None,
                    }],
                },
            ],
            actions: vec![],
            timestamp_ms: 1,
        };
        assert_eq!(
            SurfaceExt::Update(base.clone()).validate(),
            Err(WireError::InvalidSurface)
        );

        let mut dup_opt = base;
        dup_opt.blocks[1] = SurfaceBlock::Checklist {
            group_id: "g2".into(),
            items: vec![SurfaceChecklistItem {
                id: "opt-1".into(),
                label: "Duplicate".into(),
                checked: false,
            }],
        };
        assert_eq!(
            SurfaceExt::Update(dup_opt).validate(),
            Err(WireError::InvalidSurface)
        );
    }
}
