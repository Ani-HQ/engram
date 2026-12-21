//! Chunked full terminal snapshots. Use a separate assembler per authenticated
//! stream and session epoch. Apply a patch only after `push` returns `Some`.

use alloc::{boxed::Box, collections::BTreeMap, vec::Vec};
use core::fmt;

use crate::{
    types::{SnapshotChunk, TerminalPatch},
    wire::MAX_RICH_FRAME_BYTES,
};

/// Limit per-part bookkeeping even if a peer sends one byte at a time.
/// At 512 bytes per part this fits a 400 × 200 screen of four-byte scalars.
pub const MAX_SNAPSHOT_PARTS: u16 = 1024;

impl SnapshotChunk {
    pub(crate) fn valid_part(&self) -> bool {
        self.part < self.total
            && self.total <= MAX_SNAPSHOT_PARTS
            && (1..=MAX_RICH_FRAME_BYTES).contains(&self.data.len())
    }
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum SnapshotError {
    InvalidPart,
    Conflict,
    Capacity,
    InvalidSnapshot,
}

impl fmt::Display for SnapshotError {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.write_str(match self {
            Self::InvalidPart => "invalid snapshot part index or size",
            Self::Conflict => "inconsistent snapshot metadata or payload",
            Self::Capacity => "snapshot assembly limit exceeded",
            Self::InvalidSnapshot => "invalid full terminal snapshot",
        })
    }
}

impl core::error::Error for SnapshotError {}

/// `data_budget` is the number of bytes available after reserving space for
/// the wire header, envelope and chunk metadata on the selected profile.
pub fn split_snapshot(
    patch: &TerminalPatch,
    snapshot_id: u64,
    data_budget: usize,
) -> Result<Vec<SnapshotChunk>, SnapshotError> {
    if !(1..=MAX_RICH_FRAME_BYTES).contains(&data_budget) {
        return Err(SnapshotError::InvalidPart);
    }
    if patch.base_rev.is_some() || patch.validate().is_err() {
        return Err(SnapshotError::InvalidSnapshot);
    }
    let bytes = postcard::to_allocvec(patch).map_err(|_| SnapshotError::InvalidSnapshot)?;
    let total =
        u16::try_from(bytes.len().div_ceil(data_budget)).map_err(|_| SnapshotError::Capacity)?;
    if total > MAX_SNAPSHOT_PARTS {
        return Err(SnapshotError::Capacity);
    }
    Ok(bytes
        .chunks(data_budget)
        .enumerate()
        .map(|(part, data)| SnapshotChunk {
            snapshot_id,
            rev: patch.rev,
            part: part as u16,
            total,
            data: data.to_vec(),
        })
        .collect())
}

struct Pending {
    rev: u64,
    total: u16,
    bytes: usize,
    // Allocate only for nonempty received parts, never the advertised total.
    parts: BTreeMap<u16, Box<[u8]>>,
}

impl Pending {
    fn finish(self) -> Result<TerminalPatch, SnapshotError> {
        let mut bytes = Vec::with_capacity(self.bytes);
        for part in self.parts.into_values() {
            bytes.extend_from_slice(&part);
        }
        let (patch, rest) = postcard::take_from_bytes::<TerminalPatch>(&bytes)
            .map_err(|_| SnapshotError::InvalidSnapshot)?;
        if !rest.is_empty()
            || patch.rev != self.rev
            || patch.base_rev.is_some()
            || patch.validate().is_err()
        {
            return Err(SnapshotError::InvalidSnapshot);
        }
        Ok(patch)
    }
}

pub struct SnapshotAssembler {
    max_concurrent: usize,
    max_bytes: usize,
    buffered: usize,
    completed_rev: Option<u64>,
    pending: BTreeMap<u64, Pending>,
}

impl SnapshotAssembler {
    /// The payload byte budget is shared across all incomplete snapshots.
    pub fn new(max_concurrent: usize, max_bytes: usize) -> Self {
        Self {
            max_concurrent,
            max_bytes,
            buffered: 0,
            completed_rev: None,
            pending: BTreeMap::new(),
        }
    }

    /// Release an abandoned or timed-out snapshot.
    pub fn discard(&mut self, snapshot_id: u64) {
        if let Some(old) = self.pending.remove(&snapshot_id) {
            self.buffered -= old.bytes;
        }
    }

    /// Out-of-order parts are fine. Identical duplicates and superseded
    /// revisions are ignored. Conflicts leave the earlier parts unchanged.
    pub fn push(&mut self, chunk: SnapshotChunk) -> Result<Option<TerminalPatch>, SnapshotError> {
        let id = chunk.snapshot_id;
        let len = chunk.data.len();
        if !chunk.valid_part() {
            return Err(SnapshotError::InvalidPart);
        }
        if self.completed_rev.is_some_and(|rev| chunk.rev <= rev) {
            return Ok(None);
        }
        if let Some(existing) = self.pending.get(&id) {
            if (existing.rev, existing.total) != (chunk.rev, chunk.total) {
                return Err(SnapshotError::Conflict);
            }
            if let Some(part) = existing.parts.get(&chunk.part) {
                return if part.as_ref() == chunk.data.as_slice() {
                    Ok(None)
                } else {
                    Err(SnapshotError::Conflict)
                };
            }
        } else if self.pending.len() >= self.max_concurrent {
            return Err(SnapshotError::Capacity);
        }
        if len > self.max_bytes - self.buffered || usize::from(chunk.total) > self.max_bytes {
            return Err(SnapshotError::Capacity);
        }
        let snapshot = self.pending.entry(id).or_insert_with(|| Pending {
            rev: chunk.rev,
            total: chunk.total,
            bytes: 0,
            parts: BTreeMap::new(),
        });
        snapshot
            .parts
            .insert(chunk.part, chunk.data.into_boxed_slice());
        snapshot.bytes += len;
        self.buffered += len;
        if snapshot.parts.len() < usize::from(snapshot.total) {
            return Ok(None);
        }

        let complete = self.pending.remove(&id).expect("inserted above");
        self.buffered -= complete.bytes;
        let patch = complete.finish()?;
        self.completed_rev = Some(patch.rev);
        self.pending.retain(|_, older| {
            if older.rev <= patch.rev {
                self.buffered -= older.bytes;
                return false;
            }
            true
        });
        Ok(Some(patch))
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::types::DirtyRow;

    fn screen(rows: u16) -> TerminalPatch {
        TerminalPatch {
            rev: 10,
            base_rev: None,
            cols: 400,
            rows,
            cursor_row: 0,
            cursor_col: 0,
            dirty_rows: (0..rows)
                .map(|row| DirtyRow {
                    row,
                    text: "x".repeat(400),
                })
                .collect(),
        }
    }

    #[test]
    fn full_screen_completes_once_in_reverse_order() {
        let patch = screen(200);
        let mut chunks = split_snapshot(&patch, 7, 4096).unwrap();
        assert!(chunks.iter().map(|part| part.data.len()).sum::<usize>() > MAX_RICH_FRAME_BYTES);
        let mut assembler = SnapshotAssembler::new(2, 100_000);
        let first = chunks.remove(0);
        for part in chunks.into_iter().rev() {
            assert!(assembler.push(part.clone()).unwrap().is_none());
            assert!(assembler.push(part).unwrap().is_none());
        }
        assert_eq!(assembler.push(first.clone()).unwrap(), Some(patch));
        assert!(assembler.push(first).unwrap().is_none());
        assert_eq!(assembler.buffered, 0);
    }

    #[test]
    fn duplicate_conflicts_and_resource_limits_do_not_corrupt_pending_data() {
        let mut chunks = split_snapshot(&screen(5), 7, 1024).unwrap();
        let a = chunks.remove(0);
        let mut b = a.clone();
        b.snapshot_id += 1;
        let mut assembler = SnapshotAssembler::new(1, 1024);
        assembler.push(a.clone()).unwrap();
        assembler.push(a.clone()).unwrap();
        let mut conflict = a.clone();
        conflict.data[0] ^= 1;
        assert_eq!(assembler.push(conflict), Err(SnapshotError::Conflict));
        let mut conflict = a.clone();
        conflict.total += 1;
        assert_eq!(assembler.push(conflict), Err(SnapshotError::Conflict));
        assert_eq!(
            assembler.push(chunks.remove(0)),
            Err(SnapshotError::Capacity)
        );
        assembler.discard(a.snapshot_id);
        assert_eq!(assembler.push(b.clone()), Ok(None));
        let mut assembler = SnapshotAssembler::new(1, 4096);
        assembler.push(a).unwrap();
        assert_eq!(assembler.push(b), Err(SnapshotError::Capacity));
    }

    #[test]
    fn rejects_wrong_revision_deltas_invalid_parts_and_trailing_bytes() {
        let mut patch = screen(5);
        assert_eq!(split_snapshot(&patch, 7, 1), Err(SnapshotError::Capacity));
        let part = split_snapshot(&patch, 7, 4096).unwrap().remove(0);
        let mut assembler = SnapshotAssembler::new(1, 4096);
        let mut fragmented = part.clone();
        fragmented.total = MAX_SNAPSHOT_PARTS + 1;
        assert_eq!(assembler.push(fragmented), Err(SnapshotError::InvalidPart));
        let mut bad = part.clone();
        bad.part = bad.total;
        assert_eq!(assembler.push(bad), Err(SnapshotError::InvalidPart));
        let mut bad = part.clone();
        bad.rev += 1;
        assert_eq!(assembler.push(bad), Err(SnapshotError::InvalidSnapshot));
        let mut bad = part.clone();
        bad.data.push(0);
        assert_eq!(assembler.push(bad), Err(SnapshotError::InvalidSnapshot));
        patch.base_rev = Some(9);
        assert!(split_snapshot(&patch, 7, 4096).is_err());
        let mut bad = part.clone();
        bad.data = postcard::to_allocvec(&patch).unwrap();
        assert_eq!(assembler.push(bad), Err(SnapshotError::InvalidSnapshot));
        assert_eq!(assembler.push(part).unwrap(), Some(screen(5)));
    }
}
