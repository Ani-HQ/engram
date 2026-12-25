#![no_std]
#![forbid(unsafe_code)]

//! Shared Edith remote control messages, authenticated transport, and policy.
//! Decode application data with [`decode_envelope`] after Noise authentication.
//! Gate state and device grants are authoritative only on the host.

extern crate alloc;
// wasm-pack requires a cdylib alongside the rlib. Hosted cdylibs need a
// global allocator and panic runtime even with all library features off.
// Bare-metal firmware supplies both in its final executable.
#[cfg(not(target_os = "none"))]
extern crate std as _;

pub mod autonomy;
pub mod causal;
pub mod compact;
pub mod crypto;
pub mod metrics;
pub mod relay_wire;
pub mod signing;
pub mod snapshot;
pub mod surface;
pub mod types;
#[cfg(feature = "wasm")]
pub mod wasm;
pub mod wire;

pub use autonomy::*;
pub use causal::*;
pub use compact::*;
pub use crypto::*;
pub use metrics::*;
pub use relay_wire::*;
pub use signing::*;
pub use snapshot::*;
pub use surface::*;
pub use types::*;
#[cfg(feature = "wasm")]
pub use wasm::*;
pub use wire::*;

#[cfg(feature = "std")]
pub use rand::rngs::OsRng;
