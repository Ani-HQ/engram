//! Pure handheld state machine with Pocket Lock guard, haptic feedback,
//! and anti-ghosting e-paper refresh scheduling.

use alloc::string::String;
use edith_proto::{DecisionGate, project_gate_for_epaper};

use crate::{
    framebuffer::{Framebuffer, UpdateMode},
    haptics::{HapticDriver, Tacton},
    screens::{
        PocketLockView, QuestionView, QuotasView, Screen, SessionRow, StatusBar,
        render_fleet_home, render_permission_gate, render_pocket_lock, render_question_choices,
        render_quotas,
    },
};
use alloc::vec::Vec;

/// Physical handheld button events.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Button {
    Up,
    Down,
    Primary,
    Secondary,
    Back,
    HoldLock,
}

/// Logical actions emitted by [`HandheldState::handle_button`].
#[derive(Clone, Debug, PartialEq, Eq)]
pub enum ControllerAction {
    None,
    RequestApprove { gate_id: String },
    RequestDeny { gate_id: String },
    SelectSession(usize),
    AnswerQuestion { index: usize },
    ApprovalBlocked { gate_id: String },
    Locked,
    Unlocked,
}

/// Handheld firmware controller state.
pub struct HandheldState<H: HapticDriver> {
    pub screen: Screen,
    previous_screen: Screen,
    pub locked: bool,
    pub status: StatusBar,
    pub sessions: Vec<SessionRow>,
    pub selected_session: usize,
    pub active_gate: Option<DecisionGate>,
    pub question: Option<QuestionView>,
    pub quotas: QuotasView,
    pub haptics: H,
    pub last_update_mode: UpdateMode,
}

impl<H: HapticDriver> HandheldState<H> {
    /// Creates a new controller starting on [`Screen::FleetHome`].
    pub fn new(status: StatusBar, sessions: Vec<SessionRow>, quotas: QuotasView, haptics: H) -> Self {
        Self {
            screen: Screen::FleetHome,
            previous_screen: Screen::FleetHome,
            locked: false,
            status,
            sessions,
            selected_session: 0,
            active_gate: None,
            question: None,
            quotas,
            haptics,
            last_update_mode: UpdateMode::Partial,
        }
    }

    /// Switches screens (ignored while locked unless switching to `PocketLock`).
    pub fn set_screen(&mut self, next: Screen) {
        if next == Screen::PocketLock {
            if !self.locked {
                self.previous_screen = self.screen;
                self.locked = true;
            }
            self.screen = Screen::PocketLock;
            return;
        }
        if !self.locked {
            self.previous_screen = self.screen;
            self.screen = next;
        }
    }

    /// Loads a pending decision gate and triggers the matching haptic alert.
    pub fn present_gate(&mut self, gate: DecisionGate) {
        let view = project_gate_for_epaper(&gate);
        let tacton = if !view.taint.is_empty() || !view.allow_device_approve {
            Tacton::WarningTaint
        } else {
            Tacton::AlertAttention
        };
        self.haptics.play(tacton);
        self.active_gate = Some(gate);
        if self.locked {
            self.previous_screen = Screen::PermissionGate;
        } else {
            self.previous_screen = self.screen;
            self.screen = Screen::PermissionGate;
        }
    }

    /// Loads a question prompt with selectable choices and alerts the user.
    pub fn present_question(&mut self, question: QuestionView) {
        self.haptics.play(Tacton::AlertAttention);
        self.question = Some(question);
        if self.locked {
            self.previous_screen = Screen::QuestionChoices;
        } else {
            self.previous_screen = self.screen;
            self.screen = Screen::QuestionChoices;
        }
    }

    /// Processes one physical button event.
    ///
    /// While Pocket Lock is active, every button except [`Button::HoldLock`]
    /// is ignored so pocket presses can never approve or deny a gate.
    pub fn handle_button(&mut self, button: Button) -> ControllerAction {
        if self.locked {
            if button == Button::HoldLock {
                self.locked = false;
                self.screen = self.previous_screen;
                return ControllerAction::Unlocked;
            }
            return ControllerAction::Locked;
        }

        if button == Button::HoldLock {
            self.previous_screen = self.screen;
            self.locked = true;
            self.screen = Screen::PocketLock;
            return ControllerAction::Locked;
        }

        match self.screen {
            Screen::FleetHome => match button {
                Button::Up => {
                    if self.selected_session > 0 {
                        self.selected_session -= 1;
                    }
                    ControllerAction::None
                }
                Button::Down => {
                    if !self.sessions.is_empty() && self.selected_session + 1 < self.sessions.len() {
                        self.selected_session += 1;
                    }
                    ControllerAction::None
                }
                Button::Primary if !self.sessions.is_empty() => {
                    ControllerAction::SelectSession(self.selected_session)
                }
                Button::Secondary => {
                    self.screen = Screen::Quotas;
                    ControllerAction::None
                }
                _ => ControllerAction::None,
            },
            Screen::PermissionGate => {
                let Some(gate) = self.active_gate.clone() else {
                    self.screen = Screen::FleetHome;
                    return ControllerAction::None;
                };
                let view = project_gate_for_epaper(&gate);
                match button {
                    Button::Primary if view.allow_device_approve => {
                        self.haptics.play(Tacton::GateApproved);
                        ControllerAction::RequestApprove {
                            gate_id: gate.gate_id,
                        }
                    }
                    Button::Primary => {
                        // When device approve is blocked, the left soft-key maps to Deny
                        // rather than Approve; never emit RequestApprove.
                        self.haptics.play(Tacton::WarningTaint);
                        ControllerAction::ApprovalBlocked {
                            gate_id: gate.gate_id,
                        }
                    }
                    Button::Secondary => {
                        self.haptics.play(Tacton::GateDenied);
                        ControllerAction::RequestDeny {
                            gate_id: gate.gate_id,
                        }
                    }
                    Button::Back => {
                        self.screen = Screen::FleetHome;
                        ControllerAction::None
                    }
                    _ => ControllerAction::None,
                }
            }
            Screen::QuestionChoices => {
                let Some(q) = self.question.as_mut() else {
                    self.screen = Screen::FleetHome;
                    return ControllerAction::None;
                };
                let count = q.choices.len().min(4);
                match button {
                    Button::Up => {
                        if q.selected > 0 {
                            q.selected -= 1;
                        }
                        ControllerAction::None
                    }
                    Button::Down | Button::Secondary => {
                        if count > 0 {
                            q.selected = (q.selected + 1) % count;
                        }
                        ControllerAction::None
                    }
                    Button::Primary if count > 0 => {
                        self.haptics.play(Tacton::GateApproved);
                        ControllerAction::AnswerQuestion {
                            index: q.selected.min(count - 1),
                        }
                    }
                    Button::Back => {
                        self.screen = Screen::FleetHome;
                        ControllerAction::None
                    }
                    _ => ControllerAction::None,
                }
            }
            Screen::Quotas => match button {
                Button::Primary | Button::Secondary | Button::Back => {
                    self.screen = Screen::FleetHome;
                    ControllerAction::None
                }
                _ => ControllerAction::None,
            },
            Screen::PocketLock => ControllerAction::Locked,
        }
    }

    /// Renders the active screen into `fb` and commits the e-paper update.
    pub fn render(&mut self, fb: &mut Framebuffer) -> UpdateMode {
        fb.clear(false);
        match self.screen {
            Screen::FleetHome => {
                render_fleet_home(fb, &self.status, &self.sessions, self.selected_session);
            }
            Screen::PermissionGate => {
                if let Some(gate) = &self.active_gate {
                    render_permission_gate(fb, &self.status, gate);
                } else {
                    render_fleet_home(fb, &self.status, &self.sessions, self.selected_session);
                }
            }
            Screen::QuestionChoices => {
                if let Some(q) = &self.question {
                    render_question_choices(fb, &self.status, q);
                } else {
                    render_fleet_home(fb, &self.status, &self.sessions, self.selected_session);
                }
            }
            Screen::Quotas => {
                render_quotas(fb, &self.status, &self.quotas);
            }
            Screen::PocketLock => {
                let pending_gates = usize::from(self.active_gate.is_some());
                let view = PocketLockView {
                    clock: self.status.clock.clone(),
                    active_sessions: self.sessions.len(),
                    pending_gates,
                };
                render_pocket_lock(fb, &self.status, &view);
            }
        }
        let mode = fb.commit_update();
        self.last_update_mode = mode;
        mode
    }
}
