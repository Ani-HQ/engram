# Edith relay

The binary requires `EDITH_RELAY_SECRET`. The issuer and relay use the exact
UTF-8 bytes of this value as the HMAC key. The default listeners are local
plain WebSocket and HTTP sockets. Terminate TLS before exposing the WebSocket
listener to remote clients so bearer tokens are protected in transit.

| Setting | Default |
| --- | --- |
| `EDITH_RELAY_BIND` | `127.0.0.1:8787` |
| `EDITH_RELAY_HEALTH_BIND` | `127.0.0.1:8788` |
| `EDITH_RELAY_AUD` | `edith-relay` |

Use `auth::mint_routing_token` with a pair's routing ID and device ID for
both roles. The signature covers the unpadded base64url JSON segment as
ASCII. Keep a clone of `RelayConfig::revocations` to call `revoke(device_id)`
while the server runs. Revocations live in memory.

## Connection contract

Send one binary frame per WebSocket message. Send `Auth` first, within five
seconds of TCP acceptance. Successful authentication is silent. Send `Ping`
and wait for `Pong` to confirm readiness. An authentication or route denial
returns `Error { code: 401 }` and ends the connection.

Each route belongs to one signed organization, host and device tuple. Only
opposite roles receive a packet. A reconnecting peer can send `Resume` for
the active epoch to receive retained packets with `seq > after_seq` in arrival
order. A higher packet epoch discards older history. The last disconnect
releases the route and its history.

The default global limit is 1,024 WebSocket connections, including pending
upgrades and authentication. `GET /healthz` counts authenticated connections
and their routes, buffered wire bytes shared by history and pending writes,
and completed packet deliveries including replay. The health listener is
separately bounded.

## Wave 1 merge

The local v1 envelope is `u16le(version) | u16le(type) | u32le(body_len) | body`.
Types 1 through 6 are Auth, Packet, Resume, Ping, Pong and Error. The draft
shared codec used a single tag byte in place of this envelope. Preserve the
envelope when switching to `edith_proto::relay_wire` and run the fixed byte
vectors in `tests/wire.rs` against the merged codec.

Run the standalone suite with `cargo test --manifest-path crates/edith-relay/Cargo.toml`
from the repository root. The live tests use ephemeral loopback ports.
