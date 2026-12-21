//! `DRV2605L` Tacton haptic waveform sequencer.
//!
//! Effect IDs reference the standard TI DRV2605L ROM effect library
//! (1-123; 0 marks end of sequence).

use alloc::vec::Vec;

/// One step in a multi-step DRV2605L waveform sequence.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct HapticStep {
    /// TI DRV2605L ROM library effect ID.
    pub effect_id: u8,
    /// Inter-effect pause in milliseconds after triggering `effect_id`.
    pub delay_ms: u16,
}

/// Distinct handheld tactile cues mapped to remote-control events.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Tacton {
    /// Two-pulse crisp attention alert for a new pending gate or question.
    AlertAttention,
    /// Single firm confirmation click when an approval is signed.
    GateApproved,
    /// Descending double-bump when a gate is denied or cancelled.
    GateDenied,
    /// Urgent triple buzz when untrusted taint or a blocked gate is active.
    WarningTaint,
}

// Standard DRV2605L ROM effect IDs:
// 1  = Strong Click 100%
// 10 = Double Click 100%
// 14 = Strong Buzz 100%
// 47 = Buzz 1 100%
// 52 = Pulsing Strong 1 100%
// 70 = Transition Ramp Down Long Smooth 1
const ALERT_ATTENTION: &[HapticStep] = &[
    HapticStep {
        effect_id: 10,
        delay_ms: 80,
    },
    HapticStep {
        effect_id: 47,
        delay_ms: 120,
    },
];

const GATE_APPROVED: &[HapticStep] = &[
    HapticStep {
        effect_id: 1,
        delay_ms: 40,
    },
    HapticStep {
        effect_id: 1,
        delay_ms: 0,
    },
];

const GATE_DENIED: &[HapticStep] = &[
    HapticStep {
        effect_id: 70,
        delay_ms: 60,
    },
    HapticStep {
        effect_id: 14,
        delay_ms: 90,
    },
];

const WARNING_TAINT: &[HapticStep] = &[
    HapticStep {
        effect_id: 52,
        delay_ms: 70,
    },
    HapticStep {
        effect_id: 52,
        delay_ms: 70,
    },
    HapticStep {
        effect_id: 47,
        delay_ms: 140,
    },
];

impl Tacton {
    /// Returns the static DRV2605L waveform sequence for this cue.
    pub const fn sequence(self) -> &'static [HapticStep] {
        match self {
            Self::AlertAttention => ALERT_ATTENTION,
            Self::GateApproved => GATE_APPROVED,
            Self::GateDenied => GATE_DENIED,
            Self::WarningTaint => WARNING_TAINT,
        }
    }
}

/// Hardware abstraction for a DRV2605L haptic driver.
pub trait HapticDriver {
    /// Triggers a single ROM waveform effect by ID.
    fn play_effect(&mut self, effect_id: u8);
    /// Waits for `ms` milliseconds between chained effects.
    fn delay_ms(&mut self, ms: u16);

    /// Plays every step in `tacton`'s waveform sequence.
    fn play(&mut self, tacton: Tacton) {
        for step in tacton.sequence() {
            self.play_effect(step.effect_id);
            if step.delay_ms > 0 {
                self.delay_ms(step.delay_ms);
            }
        }
    }
}

/// In-memory recorder used in tests and the desktop simulator.
#[derive(Clone, Debug, Default, PartialEq, Eq)]
pub struct RecordingHapticDriver {
    pub tactons: Vec<Tacton>,
    pub steps: Vec<HapticStep>,
}

impl RecordingHapticDriver {
    /// Creates an empty recording driver.
    pub const fn new() -> Self {
        Self {
            tactons: Vec::new(),
            steps: Vec::new(),
        }
    }

    /// Clears all recorded tactons and effect steps.
    pub fn clear(&mut self) {
        self.tactons.clear();
        self.steps.clear();
    }
}

impl HapticDriver for RecordingHapticDriver {
    fn play_effect(&mut self, effect_id: u8) {
        self.steps.push(HapticStep {
            effect_id,
            delay_ms: 0,
        });
    }

    fn delay_ms(&mut self, ms: u16) {
        if let Some(last) = self.steps.last_mut() {
            last.delay_ms = ms;
        }
    }

    fn play(&mut self, tacton: Tacton) {
        self.tactons.push(tacton);
        for step in tacton.sequence() {
            self.play_effect(step.effect_id);
            if step.delay_ms > 0 {
                self.delay_ms(step.delay_ms);
            }
        }
    }
}
