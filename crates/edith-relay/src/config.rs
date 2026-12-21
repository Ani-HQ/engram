use std::{net::SocketAddr, time::Duration};

use tokio_tungstenite::tungstenite::protocol::WebSocketConfig;

use crate::{auth::Revocations, wire::MAX_RELAY_FRAME_BYTES};

pub const AUTH_TIMEOUT: Duration = Duration::from_secs(5);
pub const WRITE_TIMEOUT: Duration = Duration::from_secs(5);
pub const MAX_ROUTE_FRAMES: usize = 128;
pub const MAX_ROUTE_BYTES: usize = 512 * 1024;
pub const DEFAULT_MAX_BUFFERED_BYTES: usize = 64 * 1024 * 1024;

pub(crate) fn websocket_config() -> WebSocketConfig {
    WebSocketConfig::default()
        .read_buffer_size(4096)
        .write_buffer_size(0)
        .max_write_buffer_size(256_000)
        .max_message_size(Some(MAX_RELAY_FRAME_BYTES))
        .max_frame_size(Some(MAX_RELAY_FRAME_BYTES))
}

/// Keep a clone of `revocations` to revoke devices while the server is running.
pub struct RelayConfig {
    pub bind: SocketAddr,
    /// Dedicated HTTP listener. Set to `None` to disable health checks.
    pub health_addr: Option<SocketAddr>,
    pub relay_secret: Vec<u8>,
    pub aud: String,
    pub revocations: Revocations,
    pub max_connections: usize,
    pub max_connections_per_route: usize,
    pub max_buffered_bytes: usize,
}

impl RelayConfig {
    pub fn new(secret: impl AsRef<[u8]>, aud: impl Into<String>) -> Self {
        Self {
            bind: ([127, 0, 0, 1], 8787).into(),
            health_addr: Some(([127, 0, 0, 1], 8788).into()),
            relay_secret: secret.as_ref().to_vec(),
            aud: aud.into(),
            revocations: Revocations::default(),
            max_connections: 1024,
            max_connections_per_route: 16,
            max_buffered_bytes: DEFAULT_MAX_BUFFERED_BYTES,
        }
    }
}
