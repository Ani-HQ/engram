use std::net::SocketAddr;
use std::time::{Duration, Instant, SystemTime, UNIX_EPOCH};

use edith_relay::{
    auth::{Claims, Role, admin_bearer_token, mint_routing_token},
    config::RelayConfig,
    server::RelayServer,
    wire::{RelayClientMsg as Msg, RelayHeader},
};
use futures_util::{SinkExt, StreamExt};
use tokio::{
    io::{AsyncReadExt, AsyncWriteExt},
    net::TcpStream,
    task::JoinHandle,
    time::timeout,
};
use tokio_tungstenite::{MaybeTlsStream, WebSocketStream, connect_async, tungstenite::Message};

type Socket = WebSocketStream<MaybeTlsStream<TcpStream>>;
const SECRET: &[u8] = &[0x71; 32];
const AUD: &str = "relay-test";
const ROUTE: [u8; 32] = [0x82; 32];

fn config() -> RelayConfig {
    let mut config = RelayConfig::new(SECRET, AUD);
    config.bind = "127.0.0.1:0".parse().unwrap();
    config.health_addr = Some(config.bind);
    config
}

fn now() -> u64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .unwrap()
        .as_secs()
}

fn claims(role: Role) -> Claims {
    Claims {
        routing_id: ROUTE,
        role,
        host_id: "host-one".into(),
        device_id: "device-one".into(),
        org_id: "org-one".into(),
        aud: AUD.into(),
        exp_unix_s: now() + 60,
    }
}

fn packet(session_epoch: u64, seq: u64) -> Msg {
    Msg::Packet {
        header: RelayHeader {
            routing_id: ROUTE,
            session_epoch,
            seq,
            flags: 0xff,
        },
        ciphertext: vec![0, 255, seq as u8, 128, 0, 0xfe],
    }
}

fn resume(session_epoch: u64, after_seq: u64) -> Msg {
    Msg::Resume {
        routing_id: ROUTE,
        session_epoch,
        after_seq,
    }
}

async fn bounded<F: Future>(future: F) -> F::Output {
    timeout(Duration::from_secs(8), future)
        .await
        .expect("relay timed out")
}

struct Relay {
    url: String,
    health: SocketAddr,
    task: JoinHandle<std::io::Result<()>>,
}

impl Drop for Relay {
    fn drop(&mut self) {
        self.task.abort();
    }
}

impl Relay {
    async fn start(config: RelayConfig) -> Self {
        let server = RelayServer::bind(config).await.unwrap();
        Self {
            url: format!("ws://{}/", server.local_addr()),
            health: server.health_addr().unwrap(),
            task: tokio::spawn(server.run()),
        }
    }

    async fn socket(&self) -> Socket {
        bounded(connect_async(&self.url)).await.unwrap().0
    }

    async fn login(&self, claims: Claims) -> Socket {
        let mut socket = self.socket().await;
        let token = mint_routing_token(SECRET, &claims).unwrap();
        send(&mut socket, Msg::Auth { token }).await;
        sync(&mut socket).await;
        socket
    }

    async fn health(&self) -> serde_json::Value {
        let mut stream = bounded(TcpStream::connect(self.health)).await.unwrap();
        bounded(
            stream.write_all(
                b"GET /healthz HTTP/1.1\r\nHost: localhost\r\nConnection: close\r\n\r\n",
            ),
        )
        .await
        .unwrap();
        let mut response = String::new();
        bounded(stream.read_to_string(&mut response)).await.unwrap();
        assert!(response.starts_with("HTTP/1.1 200 "));
        serde_json::from_str(response.split_once("\r\n\r\n").unwrap().1).unwrap()
    }

    async fn post_revocation(&self, auth_header: Option<&str>, body: &str) -> String {
        let mut stream = bounded(TcpStream::connect(self.health)).await.unwrap();
        let auth_line = auth_header
            .map(|h| format!("Authorization: {h}\r\n"))
            .unwrap_or_default();
        let req = format!(
            "POST /admin/revocations HTTP/1.1\r\nHost: localhost\r\nContent-Type: application/json\r\n{auth_line}Content-Length: {}\r\nConnection: close\r\n\r\n{body}",
            body.len()
        );
        bounded(stream.write_all(req.as_bytes())).await.unwrap();
        let mut response = String::new();
        bounded(stream.read_to_string(&mut response)).await.unwrap();
        response
    }
}

async fn send(socket: &mut Socket, msg: Msg) {
    bounded(socket.send(Message::binary(msg.encode().unwrap())))
        .await
        .unwrap();
}

async fn next(socket: &mut Socket) -> Message {
    bounded(socket.next()).await.expect("disconnected").unwrap()
}

async fn expect(socket: &mut Socket, msg: Msg) {
    // Compare the complete frame, including all flags and opaque ciphertext.
    assert!(next(socket).await == Message::binary(msg.encode().unwrap()));
}

// A response also proves there were no unexpected frames ahead of the pong.
async fn sync(socket: &mut Socket) {
    send(socket, Msg::Ping).await;
    expect(socket, Msg::Pong).await;
}

async fn denied(socket: &mut Socket, msg: Msg) -> u16 {
    send(socket, msg).await;
    let Message::Binary(bytes) = next(socket).await else {
        panic!("expected a binary denial");
    };
    let Msg::Error { code } = Msg::decode(&bytes).unwrap() else {
        panic!("expected a uniform error");
    };
    code
}

async fn disconnected(socket: &mut Socket) {
    let mut result = bounded(socket.next()).await;
    if let Some(Ok(Message::Binary(bytes))) = result {
        assert!(matches!(Msg::decode(&bytes), Ok(Msg::Error { .. })));
        result = bounded(socket.next()).await;
    }
    assert!(matches!(
        result,
        None | Some(Err(_) | Ok(Message::Close(_)))
    ));
}

#[tokio::test]
async fn only_opposite_roles_on_the_signed_route_receive_identical_bytes() {
    let relay = Relay::start(config()).await;
    let mut host = relay.login(claims(Role::Host)).await;
    let mut other_host = relay.login(claims(Role::Host)).await;
    let mut controller = relay.login(claims(Role::Controller)).await;
    let mut separate = relay
        .login(Claims {
            routing_id: [0xcc; 32],
            device_id: "device-two".into(),
            ..claims(Role::Controller)
        })
        .await;

    send(&mut host, packet(10, 1)).await;
    expect(&mut controller, packet(10, 1)).await;
    send(&mut controller, packet(10, 2)).await;
    expect(&mut host, packet(10, 2)).await;
    expect(&mut other_host, packet(10, 2)).await;
    sync(&mut controller).await;
    sync(&mut separate).await;

    let stats = relay.health().await;
    assert_eq!(stats.as_object().unwrap().len(), 4);
    assert_eq!(stats["activeConnections"], 4);
    assert_eq!(stats["activeRoutes"], 2);
    assert!(stats["bufferedBytes"].as_u64().unwrap() > 0);
    assert!(stats["framesRelayed"].as_u64().unwrap() >= 2);
}

#[tokio::test]
async fn resume_is_exclusive_directional_and_limited_to_the_active_epoch() {
    let relay = Relay::start(config()).await;
    let mut host = relay.login(claims(Role::Host)).await;
    let mut controller = relay.login(claims(Role::Controller)).await;
    send(&mut host, packet(11, 1)).await;
    expect(&mut controller, packet(11, 1)).await;
    send(&mut controller, packet(11, 7)).await;
    expect(&mut host, packet(11, 7)).await;
    drop(controller);

    send(&mut host, packet(11, 2)).await;
    send(&mut host, packet(11, 3)).await;
    sync(&mut host).await;
    let mut controller = relay.login(claims(Role::Controller)).await;
    send(&mut controller, resume(11, 1)).await;
    expect(&mut controller, packet(11, 2)).await;
    expect(&mut controller, packet(11, 3)).await;
    sync(&mut controller).await;

    send(&mut host, packet(12, 1)).await;
    expect(&mut controller, packet(12, 1)).await;
    // A controller packet or speculative Resume with a mismatched epoch must
    // not rotate the host-owned random session_epoch.
    send(&mut controller, packet(13, 50)).await;
    send(&mut controller, resume(13, 0)).await;
    send(&mut controller, resume(11, 0)).await;
    sync(&mut controller).await;
    send(&mut controller, resume(12, 0)).await;
    expect(&mut controller, packet(12, 1)).await;
    sync(&mut controller).await;

    // A host restart picks a fresh random session_epoch that may be lower than
    // the previous one; the relay must accept the host's new epoch and clear
    // the stale epoch buffer.
    send(&mut host, packet(5, 1)).await;
    expect(&mut controller, packet(5, 1)).await;
    send(&mut controller, resume(12, 0)).await;
    sync(&mut controller).await;
    send(&mut controller, resume(5, 0)).await;
    expect(&mut controller, packet(5, 1)).await;
    sync(&mut controller).await;

    // A controller handshake packet (e.g. Noise msg1) arriving with epoch 0
    // or a stale epoch must STILL be delivered live to Host without rotating
    // the route's active epoch. (Drain packet(13, 50) sent above first.)
    expect(&mut host, packet(13, 50)).await;
    send(&mut controller, packet(0, 1)).await;
    expect(&mut host, packet(0, 1)).await;
    send(&mut controller, resume(5, 0)).await;
    expect(&mut controller, packet(5, 1)).await;
    sync(&mut controller).await;
}

#[tokio::test]
async fn auth_and_cross_route_failures_are_indistinguishable() {
    let config = config();
    config.revocations.revoke("revoked");
    let relay = Relay::start(config).await;
    let mut host = relay.login(claims(Role::Host)).await;
    let valid = || claims(Role::Controller);
    let signed = |claims| mint_routing_token(SECRET, &claims).unwrap();
    let code = denied(
        &mut relay.socket().await,
        Msg::Auth {
            token: "!.!".into(),
        },
    )
    .await;
    for token in [
        signed(Claims {
            exp_unix_s: now() - 1,
            ..valid()
        }),
        signed(Claims {
            aud: "elsewhere".into(),
            ..valid()
        }),
        signed(Claims {
            device_id: "revoked".into(),
            routing_id: [0xee; 32],
            ..valid()
        }),
        signed(Claims {
            device_id: "other".into(),
            ..valid()
        }),
        signed(Claims {
            org_id: "other".into(),
            ..valid()
        }),
        signed(Claims {
            host_id: "other".into(),
            ..valid()
        }),
        mint_routing_token(&[0xaa; 32], &valid()).unwrap(),
    ] {
        assert_eq!(
            denied(&mut relay.socket().await, Msg::Auth { token }).await,
            code
        );
    }
    for msg in [packet(1, 1), resume(1, 0)] {
        let mut client = relay
            .login(Claims {
                routing_id: [0xcc; 32],
                ..valid()
            })
            .await;
        assert_eq!(denied(&mut client, msg).await, code);
    }
    sync(&mut host).await;
}

#[tokio::test]
async fn revocation_disconnects_idle_peers() {
    let config = config();
    let revoked = config.revocations.clone();
    let relay = Relay::start(config).await;
    let mut host = relay.login(claims(Role::Host)).await;
    let mut controller = relay.login(claims(Role::Controller)).await;
    let mut separate = relay
        .login(Claims {
            routing_id: [0x55; 32],
            device_id: "device-two".into(),
            ..claims(Role::Host)
        })
        .await;
    revoked.revoke("device-one");
    timeout(Duration::from_secs(1), async {
        disconnected(&mut controller).await;
        disconnected(&mut host).await;
    })
    .await
    .unwrap();
    sync(&mut separate).await;
}

#[tokio::test]
async fn admin_revocation_endpoint_requires_bearer_and_disconnects_live_session() {
    let relay = Relay::start(config()).await;
    let mut host = relay.login(claims(Role::Host)).await;
    let mut controller = relay.login(claims(Role::Controller)).await;
    let mut separate = relay
        .login(Claims {
            routing_id: [0x55; 32],
            device_id: "device-two".into(),
            ..claims(Role::Host)
        })
        .await;

    let valid_auth = format!("Bearer {}", admin_bearer_token(SECRET));
    let payload = r#"{"device_id":"device-one"}"#;

    for bad_auth in [None, Some("Bearer deadbeef"), Some("Basic deadbeef")] {
        let resp = relay.post_revocation(bad_auth, payload).await;
        assert!(resp.starts_with("HTTP/1.1 401 "), "unexpected response: {resp}");
        assert!(resp.to_ascii_lowercase().contains("cache-control: no-store"));
    }
    sync(&mut host).await;
    sync(&mut controller).await;

    for bad_body in [
        "not-json",
        r#"{"device_id":""}"#,
        r#"{"device_id":"bad\nid"}"#,
        r#"{"device_id":"ok","extra":true}"#,
    ] {
        let resp = relay.post_revocation(Some(&valid_auth), bad_body).await;
        assert!(resp.starts_with("HTTP/1.1 400 "), "unexpected response for {bad_body}: {resp}");
    }
    let oversized = format!(r#"{{"device_id":"{}"}}"#, "a".repeat(4097));
    let oversized_resp = relay.post_revocation(Some(&valid_auth), &oversized).await;
    assert!(oversized_resp.starts_with("HTTP/1.1 413 "));

    let ok_resp = relay.post_revocation(Some(&valid_auth), payload).await;
    assert!(ok_resp.starts_with("HTTP/1.1 200 "), "unexpected response: {ok_resp}");
    assert!(ok_resp.to_ascii_lowercase().contains("cache-control: no-store"));
    assert_eq!(ok_resp.split_once("\r\n\r\n").unwrap().1, r#"{"ok":true}"#);

    timeout(Duration::from_secs(1), async {
        disconnected(&mut controller).await;
        disconnected(&mut host).await;
    })
    .await
    .unwrap();

    let token = mint_routing_token(SECRET, &claims(Role::Controller)).unwrap();
    assert_eq!(denied(&mut relay.socket().await, Msg::Auth { token }).await, 401);
    sync(&mut separate).await;
}

#[tokio::test]
async fn expiry_disconnects_an_idle_peer() {
    let relay = Relay::start(config()).await;
    let exp_unix_s = now() + 2;
    let mut host = relay
        .login(Claims {
            exp_unix_s,
            ..claims(Role::Host)
        })
        .await;
    disconnected(&mut host).await;
    assert!((exp_unix_s..=exp_unix_s + 1).contains(&now()));
}

#[tokio::test]
async fn incomplete_auth_frame_has_a_five_second_deadline() {
    let relay = Relay::start(config()).await;
    let start = Instant::now();
    let mut socket = relay.socket().await;
    // Masked binary frame declaring a 100-byte body that never arrives.
    bounded(socket.get_mut().write_all(&[0x82, 0x80 | 100, 1, 2, 3, 4]))
        .await
        .unwrap();
    disconnected(&mut socket).await;
    assert!((4.5..6.5).contains(&start.elapsed().as_secs_f64()));
}

#[tokio::test]
async fn oversized_websocket_frame_disconnects_the_sender() {
    let relay = Relay::start(config()).await;
    let mut host = relay.login(claims(Role::Host)).await;
    // Reject the declared length before the client even sends the body.
    // This catches an implementation that relies solely on the wire codec.
    let mut header = vec![0x82, 0xff];
    header.extend_from_slice(&66_001_u64.to_be_bytes());
    header.extend_from_slice(&[1, 2, 3, 4]);
    bounded(host.get_mut().write_all(&header)).await.unwrap();
    timeout(Duration::from_secs(1), disconnected(&mut host))
        .await
        .unwrap();
}

#[tokio::test]
async fn connection_limits_apply_to_the_route_and_to_pending_authentication() {
    let mut config = config();
    config.max_connections_per_route = 1;
    config.max_connections = 2;
    let relay = Relay::start(config).await;
    let mut host = relay.login(claims(Role::Host)).await;
    let mut pending = relay.socket().await;
    assert!(bounded(connect_async(&relay.url)).await.is_err());
    let token = mint_routing_token(SECRET, &claims(Role::Controller)).unwrap();
    denied(&mut pending, Msg::Auth { token }).await;
    sync(&mut host).await;
}

#[tokio::test]
async fn replay_evicts_the_oldest_at_both_exact_route_limits() {
    for (limit, frame_size) in [(128, 100), (8, 65_536)] {
        let relay = Relay::start(config()).await;
        let mut host = relay.login(claims(Role::Host)).await;
        let sized_packet = |seq| {
            let mut msg = packet(42, seq);
            // 8-byte envelope, 49-byte header, 4-byte blob length.
            if let Msg::Packet { ciphertext, .. } = &mut msg {
                ciphertext.resize(frame_size - 61, 0xf7);
            }
            msg
        };
        for seq in 1..=limit + 1 {
            send(&mut host, sized_packet(seq)).await;
        }
        sync(&mut host).await;
        assert_eq!(
            relay.health().await["bufferedBytes"],
            limit * frame_size as u64
        );

        let mut controller = relay.login(claims(Role::Controller)).await;
        send(&mut controller, resume(42, 0)).await;
        for seq in 2..=limit + 1 {
            expect(&mut controller, sized_packet(seq)).await;
        }
        sync(&mut controller).await;
    }
}

#[tokio::test]
async fn global_cap_sheds_load_without_evicting_other_tenants() {
    let mut config = config();
    let budget = packet(1, 1).encode().unwrap().len() * 2;
    config.max_buffered_bytes = budget;
    let relay = Relay::start(config).await;
    let mut host = relay.login(claims(Role::Host)).await;
    let mut other = relay
        .login(Claims {
            routing_id: [0x11; 32],
            ..claims(Role::Host)
        })
        .await;
    send(&mut host, packet(1, 1)).await;
    sync(&mut host).await;
    let mut other_msg = packet(1, 2);
    if let Msg::Packet { header, .. } = &mut other_msg {
        header.routing_id = [0x11; 32];
    }
    send(&mut other, other_msg).await;
    sync(&mut other).await;
    // Global budget is full: this packet is shed cleanly without disconnecting
    // the sender and without evicting the other tenant's buffered frame.
    send(&mut host, packet(1, 3)).await;
    sync(&mut host).await;
    assert_eq!(relay.health().await["bufferedBytes"], budget);

    let mut controller = relay.login(claims(Role::Controller)).await;
    send(&mut controller, resume(1, 0)).await;
    expect(&mut controller, packet(1, 1)).await;
    sync(&mut controller).await;
}

#[tokio::test]
async fn message_limit_applies_to_fragmented_websocket_frames() {
    let relay = Relay::start(config()).await;
    let mut host = relay.login(claims(Role::Host)).await;
    // Two masked fragments, each well below the limit. The combined message
    // must fail at the transport layer, before the binary protocol is parsed.
    for (opcode, len) in [(0x02, 33_000u16), (0x80, 33_001)] {
        let mut chunk = vec![opcode, 0x80 | 126];
        chunk.extend_from_slice(&len.to_be_bytes());
        chunk.extend_from_slice(&[1, 2, 3, 4]);
        chunk.resize(8 + usize::from(len), 0);
        bounded(host.get_mut().write_all(&chunk)).await.unwrap();
    }
    assert!(matches!(
        bounded(host.next()).await,
        None | Some(Err(_) | Ok(Message::Close(_)))
    ));
}
