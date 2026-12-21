//! Bounded causal history for reconnects. Only the daemon can resolve gates.

use alloc::{
    collections::{BTreeMap, BTreeSet},
    vec::Vec,
};
use core::fmt;
use serde::{Deserialize, Serialize};

use crate::wire::MAX_RICH_FRAME_BYTES;

pub const MAX_CAUSAL_PARENTS: usize = 64;

#[derive(Clone, Copy, Debug, PartialEq, Eq, PartialOrd, Ord, Hash, Serialize, Deserialize)]
pub struct EventId {
    pub device_id: [u8; 16],
    pub boot_epoch: u32,
    #[serde(with = "crate::wire::decimal")]
    pub counter: u64,
}

type Stream = ([u8; 16], u32);

impl EventId {
    fn stream(self) -> Stream {
        (self.device_id, self.boot_epoch)
    }
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
pub struct CausalEvent {
    pub id: EventId,
    #[serde(deserialize_with = "crate::wire::bounded_vec::<_, _, MAX_CAUSAL_PARENTS>")]
    pub parents: Vec<EventId>,
    pub payload: Vec<u8>,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum CausalError {
    WrongPeer,
    Oversized,
    ConflictingId,
    Cycle,
    Full,
    MissingParents,
}

impl fmt::Display for CausalError {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.write_str(match self {
            Self::WrongPeer => "event author differs from authenticated peer",
            Self::Oversized => "excessive event parents or payload size",
            Self::ConflictingId => "event ID already used for different content",
            Self::Cycle => "cyclic event dependency",
            Self::Full => "causal log is full",
            Self::MissingParents => "active events still need parents",
        })
    }
}

impl core::error::Error for CausalError {}

struct StreamState {
    last_seen_ms: u64,
    snapshot_counter: Option<u64>,
}

/// Each boot has an independent counter space, even when a device reboots
/// while old traffic is still in flight. Both maps are bounded by capacity.
pub struct CausalLog {
    capacity: usize,
    events: BTreeMap<EventId, CausalEvent>,
    streams: BTreeMap<Stream, StreamState>,
}

impl CausalLog {
    pub fn new(capacity: usize) -> Self {
        Self {
            capacity,
            events: BTreeMap::new(),
            streams: BTreeMap::new(),
        }
    }

    /// Includes events still waiting for parents.
    pub fn len(&self) -> usize {
        self.events.len()
    }

    pub fn is_empty(&self) -> bool {
        self.events.is_empty()
    }

    fn covered(&self, id: EventId) -> bool {
        self.streams
            .get(&id.stream())
            .and_then(|s| s.snapshot_counter)
            .is_some_and(|counter| id.counter <= counter)
    }

    /// Supply the device ID authenticated by Noise and a local monotonic clock.
    /// Returns false on replay. Full logs require a snapshot before retrying.
    pub fn merge(
        &mut self,
        authenticated_peer: [u8; 16],
        mut event: CausalEvent,
        now_ms: u64,
    ) -> Result<bool, CausalError> {
        let id = event.id;
        if authenticated_peer != id.device_id {
            return Err(CausalError::WrongPeer);
        }
        if event.parents.len() > MAX_CAUSAL_PARENTS || event.payload.len() > MAX_RICH_FRAME_BYTES {
            return Err(CausalError::Oversized);
        }
        if self.covered(id) {
            return Ok(false);
        }
        event.parents.sort_unstable();
        event.parents.dedup();
        if let Some(previous) = self.events.get(&id) {
            return if previous == &event {
                Ok(false)
            } else {
                Err(CausalError::ConflictingId)
            };
        }
        if self.events.len() >= self.capacity {
            return Err(CausalError::Full);
        }
        if self.streams.len() >= self.capacity && !self.streams.contains_key(&id.stream()) {
            // Evict the oldest inactive tombstone (without live queued events)
            // so expired stream watermarks never permanently exhaust capacity.
            let active_streams: BTreeSet<Stream> =
                self.events.keys().map(|e| e.stream()).collect();
            let evict_candidate = self
                .streams
                .iter()
                .filter(|(s, _)| !active_streams.contains(s))
                .min_by_key(|(_, st)| st.last_seen_ms)
                .map(|(s, _)| *s);
            if let Some(evict) = evict_candidate {
                self.streams.remove(&evict);
            } else {
                return Err(CausalError::Full);
            }
        }

        // A late parent can close a cycle through any of its ancestors.
        // Walk iteratively so even a long chain cannot exhaust the stack.
        let mut stack = event.parents.clone();
        let mut visited = BTreeSet::new();
        while let Some(ancestor) = stack.pop() {
            if ancestor == id {
                return Err(CausalError::Cycle);
            }
            if visited.insert(ancestor)
                && let Some(parent) = self.events.get(&ancestor)
            {
                stack.extend_from_slice(&parent.parents);
            }
        }

        self.streams
            .entry(id.stream())
            .and_modify(|s| s.last_seen_ms = s.last_seen_ms.max(now_ms))
            .or_insert(StreamState {
                last_seen_ms: now_ms,
                snapshot_counter: None,
            });
        self.events.insert(id, event);
        Ok(true)
    }

    /// Parent-first order with EventId as the tie-breaker. A missing parent
    /// withholds its entire subtree until it arrives or is in the snapshot.
    pub fn ordered(&self) -> Vec<&CausalEvent> {
        let mut ready = BTreeSet::new();
        let mut incoming = BTreeMap::new();
        let mut children: BTreeMap<EventId, Vec<EventId>> = BTreeMap::new();
        for event in self.events.values() {
            let mut count = 0usize;
            for &parent in &event.parents {
                if !self.covered(parent) {
                    children.entry(parent).or_default().push(event.id);
                    count += 1;
                }
            }
            if count == 0 {
                ready.insert(event.id);
            }
            incoming.insert(event.id, count);
        }
        let mut result = Vec::with_capacity(self.len());
        while let Some(id) = ready.pop_first() {
            result.push(&self.events[&id]);
            for child in children.remove(&id).unwrap_or_default() {
                let count = incoming.get_mut(&child).expect("indexed child");
                *count -= 1;
                if *count == 0 {
                    ready.insert(child);
                }
            }
        }
        result
    }

    /// Call after persisting an authoritative snapshot covering the ordered
    /// history through each peer's highest included counter. An expired peer
    /// must resynchronize from that snapshot before submitting new events.
    /// Live orphans block compaction rather than losing a pending dependency.
    pub fn compact(&mut self, now_ms: u64, peer_ttl_ms: u64) -> Result<usize, CausalError> {
        let active = |s: &StreamState| now_ms.saturating_sub(s.last_seen_ms) < peer_ttl_ms;
        let ready: BTreeSet<_> = self.ordered().iter().map(|event| event.id).collect();
        if self
            .events
            .keys()
            .any(|id| !ready.contains(id) && active(&self.streams[&id.stream()]))
        {
            return Err(CausalError::MissingParents);
        }
        // Advance snapshot_counter ONLY through contiguous ready counters per
        // stream so an out-of-order lower counter is never dropped as covered.
        let mut by_stream: BTreeMap<Stream, Vec<u64>> = BTreeMap::new();
        for id in &ready {
            by_stream.entry(id.stream()).or_default().push(id.counter);
        }
        let mut fully_covered_streams = BTreeSet::new();
        for (stream_id, mut counters) in by_stream {
            counters.sort_unstable();
            counters.dedup();
            if let Some(state) = self.streams.get_mut(&stream_id) {
                let mut watermark = state.snapshot_counter;
                let mut advanced_all = true;
                for c in counters {
                    let expected_next = match watermark {
                        None => 0,
                        Some(w) => match w.checked_add(1) {
                            Some(n) => n,
                            None => break,
                        },
                    };
                    if c <= expected_next {
                        watermark = Some(watermark.map_or(c, |w| w.max(c)));
                    } else {
                        advanced_all = false;
                        break;
                    }
                }
                state.snapshot_counter = watermark;
                if advanced_all {
                    fully_covered_streams.insert(stream_id);
                }
            }
        }
        // Retain expired stream watermark tombstones (so active peers referencing
        // snapshotted parents never stall). Capacity pressure evicts the oldest
        // inactive tombstone during merge().
        let before = self.events.len();
        self.events.retain(|id, _| {
            !ready.contains(id)
                && self
                    .streams
                    .get(&id.stream())
                    .is_some_and(|s| active(s))
                && !fully_covered_streams.contains(&id.stream())
        });
        let removed = before.saturating_sub(self.events.len());
        Ok(removed)
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use alloc::vec;

    fn id(device: u8, boot_epoch: u32, counter: u64) -> EventId {
        EventId {
            device_id: [device; 16],
            boot_epoch,
            counter,
        }
    }

    fn event(id: EventId, parents: &[EventId]) -> CausalEvent {
        CausalEvent {
            id,
            parents: parents.to_vec(),
            payload: vec![1],
        }
    }

    fn ids(log: &CausalLog) -> Vec<EventId> {
        log.ordered().iter().map(|e| e.id).collect()
    }

    #[test]
    fn parent_first_in_any_arrival_order_across_a_reboot() {
        let a = id(1, 99, 20);
        let b = id(1, 2, 0);
        let c = id(3, 3, 4);
        let d = id(2, 1, 0);
        let graph = [
            event(a, &[]),
            event(b, &[a]),
            event(c, &[a]),
            event(d, &[b, c]),
        ];
        for order in [[0, 1, 2, 3], [3, 2, 1, 0], [1, 3, 2, 0]] {
            let mut log = CausalLog::new(4);
            for index in order {
                let e = &graph[index];
                assert_eq!(log.merge(e.id.device_id, e.clone(), 1), Ok(true));
                if !log.events.contains_key(&a) {
                    assert!(log.ordered().is_empty());
                }
            }
            assert_eq!(ids(&log), [a, b, c, d]);
            assert_eq!(log.merge(b.device_id, graph[1].clone(), 2), Ok(false));
        }
    }

    #[test]
    fn rejects_forgery_conflicts_and_cycles_without_mutation() {
        let a = id(1, 1, 1);
        let b = id(2, 1, 1);
        let mut log = CausalLog::new(2);
        assert_eq!(
            log.merge(b.device_id, event(a, &[]), 1),
            Err(CausalError::WrongPeer)
        );
        assert_eq!(log.merge(a.device_id, event(a, &[b]), 1), Ok(true));
        assert_eq!(
            log.merge(a.device_id, event(a, &[]), 2),
            Err(CausalError::ConflictingId)
        );
        assert_eq!(
            log.merge(b.device_id, event(b, &[a]), 2),
            Err(CausalError::Cycle)
        );
        assert_eq!(log.len(), 1);
        assert_eq!(log.merge(b.device_id, event(b, &[]), 2), Ok(true));
        assert_eq!(ids(&log), [b, a]);
    }

    #[test]
    fn bounded_snapshot_remembers_parents_and_expires_peers() {
        let a = id(1, 1, 0);
        let b = id(1, 1, 1);
        let reboot = id(1, 2, 0);
        let mut log = CausalLog::new(2);
        log.merge(a.device_id, event(a, &[]), 1).unwrap();
        log.merge(b.device_id, event(b, &[a]), 2).unwrap();
        assert_eq!(
            log.merge(reboot.device_id, event(reboot, &[b]), 3),
            Err(CausalError::Full)
        );
        assert_eq!(log.compact(4, 10), Ok(2));
        assert_eq!(log.merge(a.device_id, event(a, &[]), 5), Ok(false));
        assert_eq!(
            log.merge(reboot.device_id, event(reboot, &[b]), 6),
            Ok(true)
        );
        assert_eq!(ids(&log), [reboot]);
        assert_eq!(log.compact(12, 10), Ok(1));
        assert!(log.streams.contains_key(&reboot.stream()));
        assert_eq!(log.streams.len(), 2); // expired tombstone preserved for active parent refs
        // A third stream can still join by evicting the oldest inactive tombstone.
        let third = id(2, 1, 0);
        assert_eq!(log.merge(third.device_id, event(third, &[]), 13), Ok(true));
        assert_eq!(log.streams.len(), 2);
        assert!(log.streams.contains_key(&third.stream()));
    }

    #[test]
    fn expired_orphans_do_not_permanently_fill_the_log() {
        let a = id(1, 1, 0);
        let b = id(1, 1, 1);
        let mut log = CausalLog::new(1);
        assert_eq!(
            log.merge(b.device_id, event(b, &[a; MAX_CAUSAL_PARENTS + 1]), 0),
            Err(CausalError::Oversized)
        );
        log.merge(b.device_id, event(b, &[a]), 1).unwrap();
        assert_eq!(log.compact(2, 10), Err(CausalError::MissingParents));
        assert_eq!(log.len(), 1);
        assert_eq!(log.compact(11, 10), Ok(1));
        assert!(log.is_empty());
        assert_eq!(log.merge(a.device_id, event(a, &[]), 12), Ok(true));
    }
}
