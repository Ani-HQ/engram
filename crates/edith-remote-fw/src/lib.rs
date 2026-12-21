#![cfg_attr(not(feature = "std"), no_std)]
#![forbid(unsafe_code)]

//! Handheld remote control firmware core (`296x128` 1-bit e-paper).
//!
//! All security boundaries mirror `edith-proto`:
//! - Gate approval UI strictly follows [`edith_proto::project_gate_for_epaper`].
//! - [`signer::sign_gate_decision`] refuses `GateDecision::Approve` when
//!   `allow_device_approve` is `false` and always normalizes P-256 signatures
//!   to canonical low-S form.
//! - Pocket Lock blocks accidental button approvals while locked.
//! - BLE chunking uses [`edith_proto::ble_payload_limit`] and bounded reassembly.

extern crate alloc;

pub mod ble;
pub mod controller;
pub mod font;
pub mod framebuffer;
pub mod haptics;
pub mod screens;
pub mod signer;
#[cfg(feature = "sim")]
pub mod sim_png;

pub use ble::{
    ASSEMBLY_TTL_MS, BleError, BleReassembler, MAX_BLE_CHUNKS, MAX_BLE_MESSAGE_BYTES,
    MAX_CONCURRENT_ASSEMBLIES, chunk_message,
};
pub use controller::{Button, ControllerAction, HandheldState};
pub use font::{FONT_HEIGHT, FONT_WIDTH, draw_char, draw_text, draw_text_clipped, text_width, wrap_text};
pub use framebuffer::{
    DirtyRect, EPAPER_HEIGHT, EPAPER_WIDTH, FRAME_BYTES, FULL_REFRESH_INTERVAL, Framebuffer,
    UpdateMode,
};
pub use haptics::{HapticDriver, HapticStep, RecordingHapticDriver, Tacton};
pub use screens::{
    LinkState, PocketLockView, QuestionView, QuotaRow, QuotasView, Screen, SessionRow, StatusBar,
    render_fleet_home, render_permission_gate, render_pocket_lock, render_question_choices,
    render_quotas,
};
pub use signer::{HardwareSigner, SignerError, SoftwareP256Signer, sign_gate_decision};
