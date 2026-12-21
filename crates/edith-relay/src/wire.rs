//! Re-export the single canonical versioned relay wire codec from `edith-proto`.
pub use edith_proto::relay_wire::{
    MAX_RELAY_CIPHERTEXT_BYTES, MAX_RELAY_FRAME_BYTES, RELAY_ENVELOPE_BYTES,
    RELAY_HEADER_BYTES, RelayClientMsg, RelayHeader, RelayWireError,
};
pub use edith_proto::wire::PROTOCOL_VERSION;
