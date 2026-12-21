//! One short critical section orders admission, epoch changes and fan-out.
//! No socket I/O or waiting on a consumer while holding the routing lock.

use std::{
    collections::{BTreeMap, HashMap, VecDeque},
    sync::{
        Arc, Mutex,
        atomic::{AtomicU64, Ordering},
    },
};

use bytes::Bytes;
use serde::Serialize;
use tokio::sync::{OwnedSemaphorePermit, Semaphore, mpsc};

use crate::{
    auth::{AuthError, Claims, Role},
    config::{MAX_ROUTE_BYTES, MAX_ROUTE_FRAMES, RelayConfig},
    wire::RelayHeader,
};

type RouteId = [u8; 32];

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct Health {
    active_connections: usize,
    active_routes: usize,
    buffered_bytes: usize,
    frames_relayed: u64,
}

// Charge the entire wire frame once, even across many recipients. Eviction
// cannot free the budget early if a pending write still holds the bytes.
struct Storage {
    data: Box<[u8]>,
    _permit: OwnedSemaphorePermit,
}

impl AsRef<[u8]> for Storage {
    fn as_ref(&self) -> &[u8] {
        &self.data
    }
}

#[derive(Clone)]
pub(crate) struct Delivery {
    epoch: u64,
    bytes: Bytes,
}

struct Frame {
    order: u64,
    sender: Role,
    seq: u64,
    delivery: Delivery,
}

struct Peer {
    claims: Arc<Claims>,
    tx: Option<mpsc::Sender<Delivery>>,
}

#[derive(Default)]
struct Route {
    peers: Vec<Peer>,
    // Writers advance the epoch under the routing lock. Queued deliveries
    // can check it without reacquiring that lock for each recipient.
    epoch: Arc<AtomicU64>,
    ring: VecDeque<Frame>,
    bytes: usize,
}

impl Route {
    fn evict(&mut self, by_age: &mut BTreeMap<u64, RouteId>) {
        if let Some(old) = self.ring.pop_front() {
            by_age.remove(&old.order);
            self.bytes -= old.delivery.bytes.len();
        }
    }

    fn clear(&mut self, by_age: &mut BTreeMap<u64, RouteId>) {
        while !self.ring.is_empty() {
            self.evict(by_age);
        }
    }
}

#[derive(Default)]
struct State {
    routes: HashMap<RouteId, Route>,
    // Unlike a FIFO of eviction hints this index never retains stale entries.
    by_age: BTreeMap<u64, RouteId>,
    next_order: u64,
}

pub(crate) struct Router {
    pub config: RelayConfig,
    state: Mutex<State>,
    budget: Arc<Semaphore>,
    delivered: AtomicU64,
}

impl Router {
    pub fn new(config: RelayConfig) -> Arc<Self> {
        Arc::new(Self {
            budget: Arc::new(Semaphore::new(config.max_buffered_bytes)),
            state: Mutex::default(),
            delivered: AtomicU64::new(0),
            config,
        })
    }

    pub fn health(&self) -> Health {
        let state = self.state.lock().unwrap();
        Health {
            active_connections: state.routes.values().map(|r| r.peers.len()).sum(),
            active_routes: state.routes.len(),
            buffered_bytes: self.config.max_buffered_bytes - self.budget.available_permits(),
            frames_relayed: self.delivered.load(Ordering::Relaxed),
        }
    }

    pub fn subscribe(self: &Arc<Self>, claims: Claims) -> Result<Session, AuthError> {
        let mut state = self.state.lock().unwrap();
        let route = state.routes.entry(claims.routing_id).or_default();
        if route.peers.len() >= self.config.max_connections_per_route {
            return Err(AuthError);
        }
        // A routing ID is pairwise. Even a valid token cannot join another
        // tenant or device's session by reusing an existing ID.
        if let Some(peer) = route.peers.first() {
            let owner = &peer.claims;
            if owner.host_id != claims.host_id
                || owner.device_id != claims.device_id
                || owner.org_id != claims.org_id
            {
                return Err(AuthError);
            }
        }
        let claims = Arc::new(claims);
        let (tx, rx) = mpsc::channel(MAX_ROUTE_FRAMES);
        route.peers.push(Peer {
            claims: claims.clone(),
            tx: Some(tx),
        });
        Ok(Session {
            router: self.clone(),
            claims,
            epoch: route.epoch.clone(),
            rx,
        })
    }
}

pub(crate) struct Session {
    router: Arc<Router>,
    epoch: Arc<AtomicU64>,
    pub claims: Arc<Claims>,
    pub rx: mpsc::Receiver<Delivery>,
}

impl Session {
    pub fn check_access(&self) -> Result<(), AuthError> {
        if self.claims.is_expired()
            || self
                .router
                .config
                .revocations
                .is_revoked(&self.claims.device_id)
            || self.rx.is_closed()
        {
            return Err(AuthError);
        }
        Ok(())
    }

    pub fn publish(&self, header: RelayHeader, raw: &[u8]) -> Result<(), AuthError> {
        self.claims.check_route(&header.routing_id)?;
        if raw.len() > self.router.config.max_buffered_bytes.min(MAX_ROUTE_BYTES) {
            return Err(AuthError);
        }
        let mut state = self.router.state.lock().unwrap();
        self.check_access()?;
        let State {
            routes,
            by_age,
            next_order,
        } = &mut *state;
        let route = routes.get_mut(&header.routing_id).ok_or(AuthError)?;
        let current = route.epoch.load(Ordering::Relaxed);
        let epoch_changed = header.session_epoch != current;
        if epoch_changed && self.claims.role == Role::Host {
            // Host owns the random session_epoch. Clear stale-epoch frames
            // BEFORE acquiring budget so old frames cannot block rotation.
            route.epoch.store(header.session_epoch, Ordering::Release);
            route.clear(by_age);
        }
        // Only admit into the replay ring when this packet belongs to the
        // route's active epoch. Controller handshake packets (e.g. Noise msg1)
        // arriving with epoch 0 or a pre-rotation epoch are STILL delivered
        // live to Host peers so initial handshakes and reconnects never deadlock.
        let store_in_ring = !epoch_changed || self.claims.role == Role::Host;
        if store_in_ring {
            while route.ring.len() >= MAX_ROUTE_FRAMES || route.bytes + raw.len() > MAX_ROUTE_BYTES
            {
                route.evict(by_age);
            }
        }
        // Shed load cleanly if the global byte budget is full — never evict
        // unrelated tenants' rings or disconnect an innocent publisher.
        let Ok(permit) = self
            .router
            .budget
            .clone()
            .try_acquire_many_owned(raw.len() as u32)
        else {
            return Ok(());
        };
        // Detach from the potentially much larger WebSocket receive buffer.
        let bytes = Bytes::from_owner(Storage {
            data: raw.into(),
            _permit: permit,
        });
        let route = routes.get_mut(&header.routing_id).unwrap();
        let active_epoch = if store_in_ring {
            header.session_epoch
        } else {
            current
        };
        let delivery = Delivery {
            epoch: active_epoch,
            bytes,
        };
        if store_in_ring {
            let order = *next_order;
            *next_order += 1;
            by_age.insert(order, header.routing_id);
            route.bytes += delivery.bytes.len();
            route.ring.push_back(Frame {
                order,
                sender: self.claims.role,
                seq: header.seq,
                delivery: delivery.clone(),
            });
        }

        for peer in &mut route.peers {
            if peer.claims.role != self.claims.role
                && let Some(tx) = &peer.tx
                && tx.try_send(delivery.clone()).is_err()
            {
                // Closing the sole sender wakes this peer and skips its backlog.
                peer.tx = None;
            }
        }
        Ok(())
    }

    pub fn resume(
        &self,
        id: &RouteId,
        epoch: u64,
        after_seq: u64,
    ) -> Result<Vec<Delivery>, AuthError> {
        self.claims.check_route(id)?;
        let state = self.router.state.lock().unwrap();
        self.check_access()?;
        let route = state.routes.get(id).ok_or(AuthError)?;
        if route.epoch.load(Ordering::Relaxed) != epoch {
            return Ok(Vec::new());
        }
        Ok(route
            .ring
            .iter()
            .filter(|f| f.sender != self.claims.role && f.seq > after_seq)
            .map(|f| f.delivery.clone())
            .collect())
    }

    /// A new epoch can start while a replay or a live packet is queued.
    pub fn current_bytes(&self, frame: Delivery) -> Option<Bytes> {
        (frame.epoch == self.epoch.load(Ordering::Acquire)).then_some(frame.bytes)
    }

    pub fn delivered(&self) {
        self.router.delivered.fetch_add(1, Ordering::Relaxed);
    }
}

impl Drop for Session {
    fn drop(&mut self) {
        let mut state = self.router.state.lock().unwrap();
        let State { routes, by_age, .. } = &mut *state;
        let id = &self.claims.routing_id;
        if let Some(route) = routes.get_mut(id) {
            route
                .peers
                .retain(|p| !Arc::ptr_eq(&p.claims, &self.claims));
            if route.peers.is_empty() {
                route.clear(by_age);
                routes.remove(id);
            }
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn peer(router: &Arc<Router>, role: Role) -> Session {
        router
            .subscribe(Claims {
                routing_id: [1; 32],
                role,
                host_id: "h".into(),
                device_id: "d".into(),
                org_id: "o".into(),
                aud: "relay".into(),
                exp_unix_s: 4_102_444_800,
            })
            .unwrap()
    }

    fn header(session_epoch: u64, seq: u64) -> RelayHeader {
        RelayHeader {
            routing_id: [1; 32],
            session_epoch,
            seq,
            flags: 0,
        }
    }

    #[test]
    fn queued_and_replaying_frames_share_the_budget_and_expire_together() {
        let mut config = RelayConfig::new(b"secret", "relay");
        config.max_buffered_bytes = 200;
        let router = Router::new(config);
        let host = peer(&router, Role::Host);
        let mut controller = peer(&router, Role::Controller);
        host.publish(header(1, 1), &[1; 100]).unwrap();
        let replay = controller.resume(&[1; 32], 1, 0).unwrap().pop().unwrap();
        let queued = controller.rx.try_recv().unwrap();
        assert_eq!(router.health().buffered_bytes, 100);

        host.publish(header(2, 1), &[2; 100]).unwrap();
        assert!(controller.current_bytes(queued).is_none());
        assert_eq!(router.health().buffered_bytes, 200);
        assert!(controller.current_bytes(replay).is_none());
        assert_eq!(router.health().buffered_bytes, 100);
        let next = controller.rx.try_recv().unwrap();
        assert!(controller.current_bytes(next).is_some());
        drop(controller);
        drop(host);
        let stats = router.health();
        assert_eq!(
            (
                stats.active_routes,
                stats.active_connections,
                stats.buffered_bytes
            ),
            (0, 0, 0)
        );
        assert!(router.state.lock().unwrap().by_age.is_empty());
    }

    #[test]
    fn a_saturated_peer_is_cut_off_without_blocking_other_consumers() {
        let router = Router::new(RelayConfig::new(b"secret", "relay"));
        let host = peer(&router, Role::Host);
        let slow = peer(&router, Role::Controller);
        let mut fast = peer(&router, Role::Controller);
        for seq in 1..=MAX_ROUTE_FRAMES as u64 + 1 {
            host.publish(header(1, seq), &[0; 100]).unwrap();
            fast.rx.try_recv().unwrap();
        }
        assert!(slow.check_access().is_err());
        assert!(fast.check_access().is_ok());
        drop(slow);
        assert_eq!(router.health().buffered_bytes, MAX_ROUTE_FRAMES * 100);
    }
}
