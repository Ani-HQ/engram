//! Binary WebSocket listener and a separately bounded HTTP health listener.

use std::{convert::Infallible, io, net::SocketAddr, sync::Arc, time::Duration};

use bytes::Bytes;
use futures_util::{SinkExt, StreamExt};
use http_body_util::{BodyExt, Full, Limited, LengthLimitError};
use hyper::{
    Method, Request, Response, StatusCode, body::Incoming, header::AUTHORIZATION,
    server::conn::http1, service::service_fn,
};
use hyper_util::rt::TokioIo;
use tokio::{
    io::{AsyncRead, AsyncWrite},
    net::{TcpListener, TcpStream},
    sync::Semaphore,
    task::JoinSet,
    time::{Instant, sleep, timeout, timeout_at},
};
use tokio_tungstenite::{WebSocketStream, accept_async_with_config, tungstenite::Message};

use crate::{
    auth::{AuthError, MAX_ID_BYTES, verify_admin_bearer, verify_routing_token},
    config::{AUTH_TIMEOUT, RelayConfig, WRITE_TIMEOUT, websocket_config},
    router::{Delivery, Router, Session},
    wire::{RelayClientMsg as Msg, RelayWireError},
};

const MAX_HEALTH_CONNECTIONS: usize = 32;
const MAX_ADMIN_BODY_BYTES: usize = 4096;
pub const AUTH_ERROR_CODE: u16 = 401;

#[derive(serde::Deserialize)]
#[serde(deny_unknown_fields)]
struct RevokeRequest {
    device_id: String,
}

pub struct RelayServer {
    ws: TcpListener,
    health: Option<TcpListener>,
    router: Arc<Router>,
}

impl RelayServer {
    pub async fn bind(config: RelayConfig) -> io::Result<Self> {
        if config.relay_secret.is_empty()
            || config.aud.trim().is_empty()
            || config.max_connections == 0
            || config.max_connections_per_route == 0
            || !(1..=Semaphore::MAX_PERMITS).contains(&config.max_buffered_bytes)
        {
            return Err(io::Error::new(
                io::ErrorKind::InvalidInput,
                "invalid relay configuration",
            ));
        }
        let ws = TcpListener::bind(config.bind).await?;
        let health = match config.health_addr {
            Some(addr) => Some(TcpListener::bind(addr).await?),
            None => None,
        };
        Ok(Self {
            ws,
            health,
            router: Router::new(config),
        })
    }

    pub fn local_addr(&self) -> SocketAddr {
        self.ws.local_addr().expect("bound WebSocket listener")
    }

    pub fn health_addr(&self) -> Option<SocketAddr> {
        self.health
            .as_ref()
            .map(|s| s.local_addr().expect("bound health listener"))
    }

    /// Dropping this future also aborts outstanding upgrades and sessions.
    pub async fn run(self) -> io::Result<()> {
        let ws = listen(self.ws, self.router.config.max_connections, |stream| {
            connection(stream, self.router.clone(), Instant::now() + AUTH_TIMEOUT)
        });
        if let Some(health) = self.health {
            let http = listen(health, MAX_HEALTH_CONNECTIONS, |stream| {
                health_connection(stream, self.router.clone())
            });
            tokio::try_join!(ws, http)?;
        } else {
            ws.await?;
        }
        Ok(())
    }
}

// Count sockets before upgrade/authentication and reap tasks as they finish.
async fn listen<F: Future<Output = ()> + Send + 'static>(
    listener: TcpListener,
    limit: usize,
    handle: impl Fn(TcpStream) -> F,
) -> io::Result<()> {
    let mut tasks = JoinSet::new();
    loop {
        tokio::select! {
            biased;
            Some(_) = tasks.join_next(), if !tasks.is_empty() => {}
            accepted = listener.accept() => {
                match accepted {
                    Ok((stream, _)) if tasks.len() < limit => { tasks.spawn(handle(stream)); }
                    Ok(_) => {} // Drop excess sockets before starting a handshake.
                    Err(e) if matches!(e.kind(), io::ErrorKind::PermissionDenied | io::ErrorKind::InvalidInput) => return Err(e),
                    // A reset during accept or transient descriptor exhaustion
                    // must not bring down the other sessions or spin the CPU.
                    Err(_) => sleep(Duration::from_millis(100)).await,
                }
            }
        }
    }
}

fn json_response(status: StatusCode, body: impl Into<Bytes>) -> Response<Full<Bytes>> {
    let mut response = Response::new(Full::new(body.into()));
    *response.status_mut() = status;
    response
        .headers_mut()
        .insert("content-type", "application/json".parse().unwrap());
    response
        .headers_mut()
        .insert("cache-control", "no-store".parse().unwrap());
    response
}

fn empty_response(status: StatusCode) -> Response<Full<Bytes>> {
    let mut response = Response::new(Full::new(Bytes::new()));
    *response.status_mut() = status;
    response
        .headers_mut()
        .insert("cache-control", "no-store".parse().unwrap());
    response
}

async fn handle_admin_revocation(req: Request<Incoming>, router: Arc<Router>) -> Response<Full<Bytes>> {
    let mut auth_headers = req.headers().get_all(AUTHORIZATION).iter();
    let auth_header = match (auth_headers.next(), auth_headers.next()) {
        (Some(value), None) => value.to_str().ok(),
        _ => None,
    };
    if !verify_admin_bearer(&router.config.relay_secret, auth_header) {
        return empty_response(StatusCode::UNAUTHORIZED);
    }

    let collected = match Limited::new(req.into_body(), MAX_ADMIN_BODY_BYTES).collect().await {
        Ok(body) => body.to_bytes(),
        Err(err) => {
            let status = if err.downcast_ref::<LengthLimitError>().is_some() {
                StatusCode::PAYLOAD_TOO_LARGE
            } else {
                StatusCode::BAD_REQUEST
            };
            return empty_response(status);
        }
    };

    let Ok(payload) = serde_json::from_slice::<RevokeRequest>(&collected) else {
        return empty_response(StatusCode::BAD_REQUEST);
    };
    if payload.device_id.len() > MAX_ID_BYTES
        || payload.device_id.trim().is_empty()
        || payload.device_id.contains(char::is_control)
    {
        return empty_response(StatusCode::BAD_REQUEST);
    }

    router.config.revocations.revoke(&payload.device_id);
    json_response(StatusCode::OK, Bytes::from_static(br#"{"ok":true}"#))
}

async fn health_connection(stream: TcpStream, router: Arc<Router>) {
    let service = service_fn(move |req: Request<Incoming>| {
        let router = router.clone();
        async move {
            let response = if req.method() == Method::GET && req.uri().path() == "/healthz" {
                let body = serde_json::to_vec(&router.health()).expect("integer counters");
                json_response(StatusCode::OK, body)
            } else if req.method() == Method::POST && req.uri().path() == "/admin/revocations" {
                handle_admin_revocation(req, router).await
            } else {
                empty_response(StatusCode::NOT_FOUND)
            };
            Ok::<_, Infallible>(response)
        }
    });
    let http = http1::Builder::new()
        .keep_alive(false)
        .max_buf_size(8192)
        .serve_connection(TokioIo::new(stream), service);
    let _ = timeout(WRITE_TIMEOUT, http).await;
}

type Socket = WebSocketStream<TcpStream>;

async fn connection(stream: TcpStream, router: Arc<Router>, deadline: Instant) {
    let _ = stream.set_nodelay(true);
    let upgrade = accept_async_with_config(stream, Some(websocket_config()));
    let Ok(Ok(mut socket)) = timeout_at(deadline, upgrade).await else {
        return;
    };
    let Ok(Some(Ok(first))) = timeout_at(deadline, socket.next()).await else {
        return;
    };
    let Ok(mut session) = authenticate(&router, first) else {
        deny(&mut socket).await;
        return;
    };
    if Instant::now() >= deadline {
        return;
    }
    let claims = session.claims.clone();
    // Cancellation encloses *all* writes, including a blocked replay or pong.
    tokio::select! {
        biased;
        _ = sleep(claims.remaining()) => {}
        _ = router.config.revocations.revoked(&claims.device_id) => {}
        _ = async {
            if let Err(End::Denied) = exchange(&mut socket, &mut session).await {
                deny(&mut socket).await;
            }
        } => {}
    }
}

fn authenticate(router: &Arc<Router>, first: Message) -> Result<Session, AuthError> {
    let Message::Binary(raw) = first else {
        return Err(AuthError);
    };
    let Ok(Msg::Auth { token }) = Msg::decode(&raw) else {
        return Err(AuthError);
    };
    let config = &router.config;
    let claims = verify_routing_token(
        &config.relay_secret,
        &token,
        &config.aud,
        &config.revocations,
    )?;
    router.subscribe(claims)
}

#[derive(Debug)]
enum End {
    Closed,
    Denied,
}

impl From<AuthError> for End {
    fn from(_: AuthError) -> Self {
        Self::Denied
    }
}

async fn write(
    socket: &mut WebSocketStream<impl AsyncRead + AsyncWrite + Unpin>,
    message: Message,
) -> Result<(), End> {
    match timeout(WRITE_TIMEOUT, socket.send(message)).await {
        Ok(Ok(())) => Ok(()),
        _ => Err(End::Closed),
    }
}

async fn deny(socket: &mut Socket) {
    let error = Msg::Error {
        code: AUTH_ERROR_CODE,
    }
    .encode()
    .expect("fixed error frame");
    let _ = write(socket, Message::binary(error)).await;
}

async fn deliver(socket: &mut Socket, session: &Session, frame: Delivery) -> Result<(), End> {
    session.check_access().map_err(|_| End::Closed)?;
    if let Some(bytes) = session.current_bytes(frame) {
        // Keep the reservation until flush even if the WebSocket codec
        // copies the bytes into its own write buffer and drops the message.
        write(socket, Message::Binary(bytes.clone())).await?;
        session.delivered();
    }
    Ok(())
}

async fn exchange(socket: &mut Socket, session: &mut Session) -> Result<(), End> {
    loop {
        let incoming = tokio::select! {
            frame = session.rx.recv() => {
                deliver(socket, session, frame.ok_or(End::Closed)?).await?;
                continue;
            }
            message = socket.next() => message,
        };
        session.check_access().map_err(|_| End::Closed)?;
        let raw = match incoming {
            Some(Ok(Message::Binary(raw))) => raw,
            Some(Ok(Message::Ping(data))) => {
                write(socket, Message::Pong(data)).await?;
                continue;
            }
            Some(Ok(Message::Pong(_))) => continue,
            Some(Ok(Message::Close(_))) => {
                // Tungstenite has already queued the close reply.
                let _ = timeout(WRITE_TIMEOUT, socket.flush()).await;
                return Ok(());
            }
            Some(Ok(Message::Text(_))) => return Err(End::Denied),
            _ => return Ok(()),
        };
        match Msg::decode(&raw) {
            Ok(Msg::Packet { header, .. }) => session.publish(header, &raw)?,
            Ok(Msg::Resume {
                routing_id,
                session_epoch,
                after_seq,
            }) => {
                for frame in session.resume(&routing_id, session_epoch, after_seq)? {
                    deliver(socket, session, frame).await?;
                }
            }
            Ok(Msg::Ping) => {
                write(
                    socket,
                    Message::binary(Msg::Pong.encode().expect("fixed pong")),
                )
                .await?;
            }
            Ok(Msg::Pong) | Err(RelayWireError::UnknownTag) => {}
            _ => return Err(End::Denied),
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use tokio_tungstenite::tungstenite::protocol::Role;

    #[tokio::test(start_paused = true)]
    async fn stalled_websocket_write_has_a_five_second_deadline() {
        let (stream, _non_reader) = tokio::io::duplex(1);
        let mut socket =
            WebSocketStream::from_raw_socket(stream, Role::Server, Some(websocket_config())).await;
        let start = Instant::now();
        let result = write(&mut socket, Message::binary(vec![0; 4096])).await;
        assert!(matches!(result, Err(End::Closed)));
        assert_eq!(start.elapsed(), std::time::Duration::from_secs(5));
    }
}
