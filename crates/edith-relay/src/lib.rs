//! In-memory relay for opaque, pairwise encrypted WebSocket traffic.

#![forbid(unsafe_code)]

pub mod auth;
pub mod config;
mod router;
pub mod server;
pub mod wire;
