//! High-contrast `296x128` e-paper screens.
//!
//! Security boundary: [`render_permission_gate`] calls
//! [`edith_proto::project_gate_for_epaper`] directly and never displays an
//! `Approve` action when `allow_device_approve` is `false`.

use alloc::{format, string::String, vec::Vec};
use edith_proto::{
    ControlTier, DecisionGate, FanOutMetrics, GateKind, SessionStatus, TaintFlags,
    project_gate_for_epaper,
};

use crate::{
    font::{FONT_HEIGHT, FONT_WIDTH, draw_text, draw_text_clipped, text_width, wrap_text},
    framebuffer::{EPAPER_HEIGHT, EPAPER_WIDTH, Framebuffer},
};

/// Active handheld transport link shown in the status bar.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum LinkState {
    Ble,
    Relay,
    Offline,
}

impl LinkState {
    const fn label(self) -> &'static str {
        match self {
            Self::Ble => "BLE",
            Self::Relay => "RLY",
            Self::Offline => "OFF",
        }
    }
}

/// Top status bar metadata rendered on all active screens.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct StatusBar {
    pub clock: String,
    pub battery_pct: u8,
    pub link: LinkState,
}

impl Default for StatusBar {
    fn default() -> Self {
        Self {
            clock: String::from("09:41"),
            battery_pct: 100,
            link: LinkState::Ble,
        }
    }
}

/// One row on the Fleet Home screen.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct SessionRow {
    pub name: String,
    pub repo: Option<String>,
    pub status: SessionStatus,
    pub tier: ControlTier,
}

/// Prompt and up to four selectable responses for the Question screen.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct QuestionView {
    pub prompt: String,
    pub choices: Vec<String>,
    pub selected: usize,
}

/// Remaining quota percentage for a single connected agent provider.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct QuotaRow {
    pub agent: String,
    pub remaining_pct: u8,
}

/// Quota overview paired with fan-out metrics from `edith-proto`.
#[derive(Clone, Debug, PartialEq)]
pub struct QuotasView {
    pub quotas: Vec<QuotaRow>,
    pub fan_out: FanOutMetrics,
}

/// Standby summary displayed while Pocket Lock is active.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct PocketLockView {
    pub clock: String,
    pub active_sessions: usize,
    pub pending_gates: usize,
}

/// Active screen displayed on the handheld.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Screen {
    FleetHome,
    PermissionGate,
    QuestionChoices,
    Quotas,
    PocketLock,
}

const STATUS_BAR_H: i32 = 14;
const LEGEND_Y: i32 = (EPAPER_HEIGHT as i32) - 14;
const MARGIN_X: i32 = 6;
const CONTENT_W: usize = EPAPER_WIDTH - 12;

fn status_glyph(status: SessionStatus) -> &'static str {
    match status {
        SessionStatus::WaitingPermission => "[!]",
        SessionStatus::WaitingQuestion => "[?]",
        SessionStatus::Running => "[>]",
        SessionStatus::Idle => "[.]",
        SessionStatus::Error => "[x]",
        SessionStatus::Exited => "[-]",
    }
}

fn tier_label(tier: ControlTier) -> &'static str {
    match tier {
        ControlTier::NativeRpc => "RPC",
        ControlTier::LivePty => "PTY",
        ControlTier::ObservedHook => "OBS",
    }
}

fn gate_kind_label(kind: GateKind) -> &'static str {
    match kind {
        GateKind::Permission => "PERM",
        GateKind::Question => "QUESTION",
        GateKind::Exec => "EXEC",
        GateKind::Destructive => "DESTRUCTIVE",
        GateKind::External => "EXTERNAL",
        GateKind::ClearTaint => "CLEAR TAINT",
    }
}

fn taint_summary(flags: TaintFlags) -> String {
    let mut parts: Vec<&str> = Vec::new();
    if flags.contains(TaintFlags::UNTRUSTED_INPUT) {
        parts.push("INPUT");
    }
    if flags.contains(TaintFlags::UNTRUSTED_FILE) {
        parts.push("FILE");
    }
    if flags.contains(TaintFlags::UNTRUSTED_NETWORK) {
        parts.push("NET");
    }
    if flags.contains(TaintFlags::UNTRUSTED_TOOL) {
        parts.push("TOOL");
    }
    if parts.is_empty() && !flags.is_empty() {
        String::from("UNKNOWN")
    } else {
        parts.join("+")
    }
}

/// Converts protocol display markers into crisp ASCII for the 6x8 bitmap font.
fn ascii_display_text(text: &str) -> String {
    let mut out = String::with_capacity(text.len());
    for ch in text.chars() {
        match ch {
            '\u{2026}' => out.push_str("..."),
            '\u{FFFD}' => out.push('?'),
            c => out.push(c),
        }
    }
    out
}

fn draw_status_bar(fb: &mut Framebuffer, status: &StatusBar) {
    fb.fill_rect(0, 0, EPAPER_WIDTH as i32, STATUS_BAR_H, true);

    // Link indicator dot (solid dot = connected, hollow outline = offline).
    if status.link == LinkState::Offline {
        fb.stroke_rect(MARGIN_X, 4, 6, 6, false);
    } else {
        fb.fill_rect(MARGIN_X, 4, 6, 6, false);
    }
    draw_text(fb, MARGIN_X + 10, 3, status.link.label(), false);

    // Centered clock.
    let clock_w = text_width(&status.clock) as i32;
    let clock_x = (EPAPER_WIDTH as i32 - clock_w) / 2;
    draw_text_clipped(fb, clock_x, 3, 60, &status.clock, false);

    // Battery percentage + compact icon on right edge.
    let pct = status.battery_pct.min(100);
    let bat_text = format!("{pct}%");
    let bat_w = text_width(&bat_text) as i32;
    let icon_x = (EPAPER_WIDTH as i32) - MARGIN_X - 18;
    let text_x = icon_x - bat_w - 4;
    draw_text(fb, text_x, 3, &bat_text, false);
    fb.stroke_rect(icon_x, 3, 15, 8, false);
    fb.fill_rect(icon_x + 15, 5, 2, 4, false);
    let fill_w = (i32::from(pct) * 11 + 50) / 100;
    if fill_w > 0 {
        fb.fill_rect(icon_x + 2, 5, fill_w, 4, false);
    }
}

fn draw_soft_keys(fb: &mut Framebuffer, left: &str, center: &str, right: &str) {
    fb.draw_hline(0, LEGEND_Y - 1, EPAPER_WIDTH as i32, true);
    fb.fill_rect(0, LEGEND_Y, EPAPER_WIDTH as i32, 14, false);

    draw_text_clipped(fb, MARGIN_X, LEGEND_Y + 3, 96, left, true);

    let center_w = text_width(center) as i32;
    let center_x = (EPAPER_WIDTH as i32 - center_w) / 2;
    draw_text_clipped(fb, center_x, LEGEND_Y + 3, 96, center, true);

    let right_w = text_width(right) as i32;
    let right_x = (EPAPER_WIDTH as i32) - MARGIN_X - right_w;
    draw_text_clipped(fb, right_x, LEGEND_Y + 3, 96, right, true);
}

fn draw_badge(fb: &mut Framebuffer, x: i32, y: i32, label: &str, inverted: bool) -> i32 {
    let w = text_width(label) as i32 + 8;
    if inverted {
        fb.fill_rect(x, y, w, 11, true);
        draw_text(fb, x + 4, y + 2, label, false);
    } else {
        fb.fill_rect(x, y, w, 11, false);
        fb.stroke_rect(x, y, w, 11, true);
        draw_text(fb, x + 4, y + 2, label, true);
    }
    w
}

/// Renders the Fleet Home session list screen.
pub fn render_fleet_home(
    fb: &mut Framebuffer,
    status: &StatusBar,
    sessions: &[SessionRow],
    selected: usize,
) {
    draw_status_bar(fb, status);

    if sessions.is_empty() {
        let msg = "No active sessions";
        let x = (EPAPER_WIDTH as i32 - text_width(msg) as i32) / 2;
        draw_text(fb, x, 56, msg, true);
    } else {
        let max_visible = 6usize;
        let selected_idx = selected.min(sessions.len() - 1);
        let start = if selected_idx >= max_visible {
            selected_idx - max_visible + 1
        } else {
            0
        };
        let row_h = 15i32;
        let start_y = 18i32;

        for (offset, row) in sessions.iter().skip(start).take(max_visible).enumerate() {
            let idx = start + offset;
            let y = start_y + (offset as i32) * row_h;
            let is_sel = idx == selected_idx;
            if is_sel {
                fb.fill_rect(4, y, (EPAPER_WIDTH as i32) - 8, 13, true);
            }
            let ink = !is_sel;
            let glyph = status_glyph(row.status);
            draw_text(fb, MARGIN_X + 2, y + 3, glyph, ink);

            let tier = tier_label(row.tier);
            let tier_x = (EPAPER_WIDTH as i32) - MARGIN_X - 2 - (text_width(tier) as i32);
            draw_text(fb, tier_x, y + 3, tier, ink);

            let label = match &row.repo {
                Some(repo) if !repo.is_empty() => format!("{} ({repo})", row.name),
                _ => row.name.clone(),
            };
            let max_label_w = (tier_x - (MARGIN_X + 24) - 6).max(0) as usize;
            draw_text_clipped(fb, MARGIN_X + 24, y + 3, max_label_w, &label, ink);
        }
    }

    draw_soft_keys(fb, "Select", "Quotas", "Lock");
}

/// Returns `true` only when `edith_proto::project_gate_for_epaper` permits
/// on-device approval AND every character in the rendered summary can be drawn
/// faithfully with the built-in printable ASCII `0x20..=0x7E` font (preventing
/// invisible blanks or homoglyph boxes from being approved on-device).
pub fn allow_handheld_approve(gate: &DecisionGate) -> bool {
    let view = project_gate_for_epaper(gate);
    if !view.allow_device_approve {
        return false;
    }
    let rendered = ascii_display_text(&view.summary);
    !rendered.trim().is_empty() && rendered.bytes().all(|b| (0x20..=0x7E).contains(&b))
}

/// Renders the Permission Gate confirmation screen using
/// [`edith_proto::project_gate_for_epaper`] and [`allow_handheld_approve`].
pub fn render_permission_gate(fb: &mut Framebuffer, status: &StatusBar, gate: &DecisionGate) {
    let view = project_gate_for_epaper(gate);
    let can_approve = allow_handheld_approve(gate);
    draw_status_bar(fb, status);

    let mut y = 17i32;
    let kind_w = draw_badge(fb, MARGIN_X, y, gate_kind_label(view.kind), true);
    let mut cursor_x = MARGIN_X + kind_w + 6;
    if view.is_truncated {
        let trunc_w = draw_badge(fb, cursor_x, y, "TRUNC", false);
        cursor_x += trunc_w + 6;
    }
    if let Some(repo) = &gate.repo {
        let avail = (EPAPER_WIDTH as i32 - MARGIN_X - cursor_x).max(0) as usize;
        draw_text_clipped(fb, cursor_x, y + 2, avail, repo, true);
    }
    y += 14;

    if !view.taint.is_empty() {
        fb.fill_rect(MARGIN_X, y, CONTENT_W as i32, 11, true);
        let warn = format!("! TAINT: {}", taint_summary(view.taint));
        draw_text_clipped(fb, MARGIN_X + 4, y + 2, CONTENT_W - 8, &warn, false);
        y += 14;
    }

    let max_lines = if !view.taint.is_empty() {
        if can_approve { 4 } else { 3 }
    } else if can_approve {
        5
    } else {
        4
    };
    let display_summary = ascii_display_text(&view.summary);
    let lines = wrap_text(&display_summary, CONTENT_W, max_lines);
    for line in &lines {
        draw_text_clipped(fb, MARGIN_X, y, CONTENT_W, line, true);
        y += FONT_HEIGHT as i32 + 1;
    }

    // Show SHA-256 operation digest prefix so the user can cross-check on host/phone.
    let digest_hex = hex::encode(&gate.operation_digest[..8]);
    let digest_line = format!("sha256:{digest_hex}...");
    let digest_y = if can_approve { 98 } else { 83 };
    draw_text_clipped(fb, MARGIN_X, digest_y, CONTENT_W, &digest_line, true);

    if can_approve {
        draw_soft_keys(fb, "Approve", "Deny", "Lock");
    } else {
        fb.fill_rect(MARGIN_X, 95, CONTENT_W as i32, 14, true);
        let banner = "APPROVE ON PHONE";
        let bx = (EPAPER_WIDTH as i32 - text_width(banner) as i32) / 2;
        draw_text(fb, bx, 98, banner, false);
        draw_soft_keys(fb, "Deny", "Back", "Lock");
    }
}

/// Renders a question prompt with up to four selectable choices.
pub fn render_question_choices(fb: &mut Framebuffer, status: &StatusBar, question: &QuestionView) {
    draw_status_bar(fb, status);

    let prompt_lines = wrap_text(&ascii_display_text(&question.prompt), CONTENT_W, 3);
    let mut y = 17i32;
    for line in &prompt_lines {
        draw_text_clipped(fb, MARGIN_X, y, CONTENT_W, line, true);
        y += FONT_HEIGHT as i32 + 1;
    }

    let choice_count = question.choices.len().min(4);
    let selected = if choice_count == 0 {
        0
    } else {
        question.selected.min(choice_count - 1)
    };
    let mut choice_y = y.max(46);
    for (idx, choice) in question.choices.iter().take(4).enumerate() {
        let is_sel = idx == selected;
        if is_sel {
            fb.fill_rect(MARGIN_X, choice_y, CONTENT_W as i32, 13, true);
        }
        let line = format!("{}. {}", idx + 1, choice);
        draw_text_clipped(fb, MARGIN_X + 4, choice_y + 3, CONTENT_W - 8, &line, !is_sel);
        choice_y += 15;
    }

    draw_soft_keys(fb, "Send", "Next", "Back");
}

/// Renders connected agent quota bars and fan-out metrics.
pub fn render_quotas(fb: &mut Framebuffer, status: &StatusBar, view: &QuotasView) {
    draw_status_bar(fb, status);

    let mut y = 20i32;
    for row in view.quotas.iter().take(3) {
        let pct = row.remaining_pct.min(100);
        draw_text_clipped(fb, MARGIN_X, y + 1, 78, &row.agent, true);

        let bar_x = 88i32;
        let bar_w = 162i32;
        let bar_h = 10i32;
        fb.stroke_rect(bar_x, y, bar_w, bar_h, true);
        let fill_w = (i32::from(pct) * (bar_w - 4) + 50) / 100;
        if fill_w > 0 {
            fb.fill_rect(bar_x + 2, y + 2, fill_w, bar_h - 4, true);
        }

        let pct_label = format!("{pct:>3}%");
        let pct_x = (EPAPER_WIDTH as i32) - MARGIN_X - (text_width(&pct_label) as i32);
        draw_text(fb, pct_x, y + 1, &pct_label, true);
        y += 23;
    }

    fb.draw_hline(MARGIN_X, 91, CONTENT_W as i32, true);
    let demand_pct = (view.fan_out.attention_demand * 100.0).clamp(0.0, 100.0) as u32;
    let metric_line = format!(
        "Max parallel: {:.1}x  Demand: {}%",
        view.fan_out.fan_out, demand_pct
    );
    draw_text_clipped(fb, MARGIN_X, 97, CONTENT_W, &metric_line, true);

    draw_soft_keys(fb, "Fleet", "Back", "Lock");
}

/// Renders the Pocket Lock standby screen.
pub fn render_pocket_lock(fb: &mut Framebuffer, status: &StatusBar, view: &PocketLockView) {
    draw_status_bar(fb, status);

    let box_x = 22i32;
    let box_y = 24i32;
    let box_w = (EPAPER_WIDTH as i32) - box_x * 2;
    let box_h = 76i32;
    fb.stroke_rect(box_x, box_y, box_w, box_h, true);
    fb.stroke_rect(box_x + 2, box_y + 2, box_w - 4, box_h - 4, true);

    let title = "POCKET LOCK";
    let tx = (EPAPER_WIDTH as i32 - text_width(title) as i32) / 2;
    draw_text(fb, tx, 34, title, true);

    // Draw clock with crisp horizontal bars flanking it.
    let cx = (EPAPER_WIDTH as i32 - text_width(&view.clock) as i32) / 2;
    draw_text(fb, cx, 49, &view.clock, true);
    fb.draw_hline(cx - 24, 52, 18, true);
    fb.draw_hline(cx + (text_width(&view.clock) as i32) + 6, 52, 18, true);

    let counts = format!(
        "{} active  |  {} pending",
        view.active_sessions, view.pending_gates
    );
    let cnt_x = (EPAPER_WIDTH as i32 - text_width(&counts) as i32) / 2;
    draw_text_clipped(fb, cnt_x, 65, (box_w - 16) as usize, &counts, true);

    let hint = "Hold side btn to unlock";
    let hx = (EPAPER_WIDTH as i32 - text_width(hint) as i32) / 2;
    draw_text(fb, hx, 82, hint, true);

    draw_soft_keys(fb, "Locked", "", "Hold:Unlock");

    // Subtle dot divider to visually keep bottom center calm.
    let _ = FONT_WIDTH;
}
