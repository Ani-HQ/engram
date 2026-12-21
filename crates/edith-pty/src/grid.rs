//! VT-backed terminal screen grid with dirty-row tracking and chunkable snapshots.

use std::collections::{BTreeMap, VecDeque};

use serde::{Deserialize, Serialize};
use vte::{Params, Parser, Perform};

use crate::{PtyError, Result};

pub const MIN_COLS: u16 = 20;
pub const MAX_COLS: u16 = 400;
pub const MIN_ROWS: u16 = 5;
pub const MAX_ROWS: u16 = 200;
pub const DEFAULT_SCROLLBACK_LIMIT: usize = 2000;
pub const MAX_RICH_SNAPSHOT_CHUNK: usize = 48 * 1024;
pub const MAX_EPAPER_SNAPSHOT_CHUNK: usize = 4 * 1024;

/// Validate terminal grid dimensions (`20..=400` × `5..=200`).
pub fn validate_dimensions(cols: u16, rows: u16) -> Result<()> {
    if !(MIN_COLS..=MAX_COLS).contains(&cols) || !(MIN_ROWS..=MAX_ROWS).contains(&rows) {
        return Err(PtyError::InvalidDimensions { cols, rows });
    }
    Ok(())
}

/// One changed row inside a [`TerminalDiff`].
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
pub struct DirtyRow {
    pub row: u16,
    pub text: String,
}

/// Revisioned screen patch or full snapshot (SGR-free clean UTF-8 text).
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
pub struct TerminalDiff {
    pub rev: u64,
    pub base_rev: Option<u64>,
    pub cols: u16,
    pub rows: u16,
    pub cursor_row: u16,
    pub cursor_col: u16,
    pub dirty_rows: Vec<DirtyRow>,
}

/// A chunked portion of a serialized full [`TerminalDiff`] snapshot.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
pub struct SnapshotChunk {
    pub snapshot_id: u64,
    pub rev: u64,
    pub part: u16,
    pub total: u16,
    pub data: Vec<u8>,
}

/// Split serialized snapshot bytes into contiguous chunks each `<= max_chunk_bytes`.
pub fn chunk_snapshot_bytes(bytes: &[u8], max_chunk_bytes: usize) -> Result<Vec<Vec<u8>>> {
    if max_chunk_bytes == 0 {
        return Err(PtyError::SnapshotError(
            "max_chunk_bytes must be greater than zero".to_string(),
        ));
    }
    if bytes.is_empty() {
        return Ok(Vec::new());
    }
    Ok(bytes
        .chunks(max_chunk_bytes)
        .map(|chunk| chunk.to_vec())
        .collect())
}

/// Serialize a full [`TerminalDiff`] snapshot into bounded [`SnapshotChunk`] frames.
pub fn chunk_snapshot(
    snapshot: &TerminalDiff,
    snapshot_id: u64,
    max_chunk_bytes: usize,
) -> Result<Vec<SnapshotChunk>> {
    let bytes = serde_json::to_vec(snapshot)?;
    let raw_chunks = chunk_snapshot_bytes(&bytes, max_chunk_bytes)?;
    if raw_chunks.len() > u16::MAX as usize {
        return Err(PtyError::SnapshotError(format!(
            "snapshot requires {} chunks (max {})",
            raw_chunks.len(),
            u16::MAX
        )));
    }
    let total = raw_chunks.len() as u16;
    Ok(raw_chunks
        .into_iter()
        .enumerate()
        .map(|(idx, data)| SnapshotChunk {
            snapshot_id,
            rev: snapshot.rev,
            part: idx as u16,
            total,
            data,
        })
        .collect())
}

/// Bounded assembler for reassembling [`SnapshotChunk`] frames atomically.
#[derive(Debug)]
pub struct SnapshotAssembler {
    snapshot_id: Option<u64>,
    rev: u64,
    total: u16,
    parts: BTreeMap<u16, Vec<u8>>,
    total_bytes: usize,
    max_total_bytes: usize,
}

impl SnapshotAssembler {
    pub fn new(max_total_bytes: usize) -> Self {
        Self {
            snapshot_id: None,
            rev: 0,
            total: 0,
            parts: BTreeMap::new(),
            total_bytes: 0,
            max_total_bytes,
        }
    }

    pub fn push(&mut self, chunk: SnapshotChunk) -> Result<Option<TerminalDiff>> {
        if chunk.total == 0 || chunk.part >= chunk.total {
            return Err(PtyError::SnapshotError("invalid chunk index or total".into()));
        }
        if self.snapshot_id != Some(chunk.snapshot_id) {
            self.reset();
            self.snapshot_id = Some(chunk.snapshot_id);
            self.rev = chunk.rev;
            self.total = chunk.total;
        } else if self.total != chunk.total || self.rev != chunk.rev {
            return Err(PtyError::SnapshotError(
                "mismatched chunk metadata for active snapshot".into(),
            ));
        }

        if let Some(prev) = self.parts.get(&chunk.part) {
            self.total_bytes = self.total_bytes.saturating_sub(prev.len());
        }
        if self.total_bytes.saturating_add(chunk.data.len()) > self.max_total_bytes {
            self.reset();
            return Err(PtyError::SnapshotError(
                "snapshot exceeds assembler byte cap".into(),
            ));
        }
        self.total_bytes += chunk.data.len();
        self.parts.insert(chunk.part, chunk.data);

        if self.parts.len() == self.total as usize {
            let mut combined = Vec::with_capacity(self.total_bytes);
            for part_idx in 0..self.total {
                let Some(part) = self.parts.get(&part_idx) else {
                    return Err(PtyError::SnapshotError("missing snapshot chunk".into()));
                };
                combined.extend_from_slice(part);
            }
            self.reset();
            let diff: TerminalDiff = serde_json::from_slice(&combined)?;
            return Ok(Some(diff));
        }
        Ok(None)
    }

    pub fn reset(&mut self) {
        self.snapshot_id = None;
        self.rev = 0;
        self.total = 0;
        self.parts.clear();
        self.total_bytes = 0;
    }
}

#[derive(Clone, Debug)]
struct SavedScreen {
    cells: Vec<Vec<char>>,
    cursor_row: usize,
    cursor_col: usize,
    saved_cursor: (usize, usize),
    wrap_pending: bool,
}

#[derive(Debug)]
struct GridState {
    cols: usize,
    rows: usize,
    cells: Vec<Vec<char>>,
    dirty: Vec<bool>,
    cursor_row: usize,
    cursor_col: usize,
    saved_cursor: (usize, usize),
    cursor_dirty: bool,
    wrap_pending: bool,
    scrollback: VecDeque<String>,
    scrollback_limit: usize,
    alt_saved: Option<SavedScreen>,
    in_alt_screen: bool,
}

impl GridState {
    fn new(cols: usize, rows: usize, scrollback_limit: usize) -> Self {
        Self {
            cols,
            rows,
            cells: vec![vec![' '; cols]; rows],
            dirty: vec![true; rows],
            cursor_row: 0,
            cursor_col: 0,
            saved_cursor: (0, 0),
            cursor_dirty: true,
            wrap_pending: false,
            scrollback: VecDeque::new(),
            scrollback_limit,
            alt_saved: None,
            in_alt_screen: false,
        }
    }

    fn mark_all_dirty(&mut self) {
        for flag in &mut self.dirty {
            *flag = true;
        }
        self.cursor_dirty = true;
    }

    fn format_row(row: &[char], cols: usize) -> String {
        let end = row
            .iter()
            .rposition(|ch| *ch != ' ')
            .map(|idx| idx + 1)
            .unwrap_or(0);
        let max_bytes = cols.saturating_mul(4);
        let mut out = String::with_capacity(end.min(max_bytes));
        for &ch in &row[..end] {
            let mut buf = [0u8; 4];
            let encoded = ch.encode_utf8(&mut buf);
            if out.len() + encoded.len() > max_bytes {
                break;
            }
            out.push_str(encoded);
        }
        out
    }

    fn row_text(&self, row: usize) -> Option<String> {
        self.cells
            .get(row)
            .map(|cells| Self::format_row(cells, self.cols))
    }

    fn push_scrollback(&mut self, line: String) {
        if self.in_alt_screen || self.scrollback_limit == 0 {
            return;
        }
        while self.scrollback.len() >= self.scrollback_limit {
            self.scrollback.pop_front();
        }
        self.scrollback.push_back(line);
    }

    fn scroll_up(&mut self) {
        if self.rows == 0 {
            return;
        }
        let evicted = self.cells.remove(0);
        if !self.in_alt_screen {
            let line = Self::format_row(&evicted, self.cols);
            self.push_scrollback(line);
        }
        self.cells.push(vec![' '; self.cols]);
        self.mark_all_dirty();
    }

    fn line_feed(&mut self) {
        self.wrap_pending = false;
        if self.cursor_row + 1 >= self.rows {
            self.scroll_up();
        } else {
            self.cursor_row += 1;
            self.cursor_dirty = true;
        }
    }

    fn reverse_index(&mut self) {
        self.wrap_pending = false;
        if self.cursor_row == 0 {
            if self.rows > 0 {
                self.cells.pop();
                self.cells.insert(0, vec![' '; self.cols]);
                self.mark_all_dirty();
            }
        } else {
            self.cursor_row -= 1;
            self.cursor_dirty = true;
        }
    }

    fn carriage_return(&mut self) {
        self.wrap_pending = false;
        if self.cursor_col != 0 {
            self.cursor_col = 0;
            self.cursor_dirty = true;
        }
    }

    fn backspace(&mut self) {
        self.wrap_pending = false;
        let next = self.cursor_col.saturating_sub(1);
        if next != self.cursor_col {
            self.cursor_col = next;
            self.cursor_dirty = true;
        }
    }

    fn tab(&mut self) {
        self.wrap_pending = false;
        let next = ((self.cursor_col / 8) + 1) * 8;
        let clamped = next.min(self.cols.saturating_sub(1));
        if clamped != self.cursor_col {
            self.cursor_col = clamped;
            self.cursor_dirty = true;
        }
    }

    fn put_char(&mut self, ch: char) {
        if self.rows == 0 || self.cols == 0 || ch.is_control() {
            return;
        }
        if self.wrap_pending {
            self.cursor_col = 0;
            self.line_feed();
            self.wrap_pending = false;
        }
        self.cells[self.cursor_row][self.cursor_col] = ch;
        self.dirty[self.cursor_row] = true;
        self.cursor_dirty = true;
        if self.cursor_col + 1 >= self.cols {
            self.wrap_pending = true;
        } else {
            self.cursor_col += 1;
        }
    }

    fn clear_row_range(&mut self, row: usize, start_col: usize, end_col_excl: usize) {
        if row >= self.rows {
            return;
        }
        let s = start_col.min(self.cols);
        let e = end_col_excl.min(self.cols);
        if s >= e {
            return;
        }
        let mut changed = false;
        for cell in &mut self.cells[row][s..e] {
            if *cell != ' ' {
                *cell = ' ';
                changed = true;
            }
        }
        if changed {
            self.dirty[row] = true;
        }
    }

    fn erase_display(&mut self, mode: u16) {
        match mode {
            0 => {
                self.clear_row_range(self.cursor_row, self.cursor_col, self.cols);
                for r in (self.cursor_row + 1)..self.rows {
                    self.clear_row_range(r, 0, self.cols);
                }
            }
            1 => {
                for r in 0..self.cursor_row {
                    self.clear_row_range(r, 0, self.cols);
                }
                self.clear_row_range(self.cursor_row, 0, self.cursor_col + 1);
            }
            2 | 3 => {
                for r in 0..self.rows {
                    self.clear_row_range(r, 0, self.cols);
                }
                if mode == 3 {
                    self.scrollback.clear();
                }
            }
            _ => {}
        }
    }

    fn erase_line(&mut self, mode: u16) {
        match mode {
            0 => self.clear_row_range(self.cursor_row, self.cursor_col, self.cols),
            1 => self.clear_row_range(self.cursor_row, 0, self.cursor_col + 1),
            2 => self.clear_row_range(self.cursor_row, 0, self.cols),
            _ => {}
        }
    }

    fn enter_alt_screen(&mut self, save_cursor: bool) {
        if self.in_alt_screen {
            return;
        }
        let saved = SavedScreen {
            cells: self.cells.clone(),
            cursor_row: self.cursor_row,
            cursor_col: self.cursor_col,
            saved_cursor: if save_cursor {
                (self.cursor_row, self.cursor_col)
            } else {
                self.saved_cursor
            },
            wrap_pending: self.wrap_pending,
        };
        self.alt_saved = Some(saved);
        self.in_alt_screen = true;
        self.cells = vec![vec![' '; self.cols]; self.rows];
        self.cursor_row = 0;
        self.cursor_col = 0;
        self.wrap_pending = false;
        self.mark_all_dirty();
    }

    fn leave_alt_screen(&mut self) {
        if !self.in_alt_screen {
            return;
        }
        if let Some(mut saved) = self.alt_saved.take() {
            // Resize saved primary screen cleanly if terminal was resized during alt mode.
            if saved.cells.len() != self.rows
                || saved.cells.first().map(|r| r.len()).unwrap_or(0) != self.cols
            {
                let mut resized = vec![vec![' '; self.cols]; self.rows];
                let copy_rows = saved.cells.len().min(self.rows);
                for r in 0..copy_rows {
                    let copy_cols = saved.cells[r].len().min(self.cols);
                    resized[r][..copy_cols].copy_from_slice(&saved.cells[r][..copy_cols]);
                }
                saved.cells = resized;
                saved.cursor_row = saved.cursor_row.min(self.rows.saturating_sub(1));
                saved.cursor_col = saved.cursor_col.min(self.cols.saturating_sub(1));
                saved.saved_cursor.0 = saved.saved_cursor.0.min(self.rows.saturating_sub(1));
                saved.saved_cursor.1 = saved.saved_cursor.1.min(self.cols.saturating_sub(1));
            }
            self.cells = saved.cells;
            self.cursor_row = saved.cursor_row;
            self.cursor_col = saved.cursor_col;
            self.saved_cursor = saved.saved_cursor;
            self.wrap_pending = saved.wrap_pending;
        }
        self.in_alt_screen = false;
        self.mark_all_dirty();
    }

    fn resize(&mut self, new_cols: usize, new_rows: usize) {
        if new_cols == self.cols && new_rows == self.rows {
            return;
        }
        let mut resized = vec![vec![' '; new_cols]; new_rows];
        let copy_rows = self.rows.min(new_rows);
        let copy_cols = self.cols.min(new_cols);
        for r in 0..copy_rows {
            resized[r][..copy_cols].copy_from_slice(&self.cells[r][..copy_cols]);
        }
        self.cells = resized;
        self.cols = new_cols;
        self.rows = new_rows;
        self.dirty = vec![true; new_rows];
        self.cursor_row = self.cursor_row.min(new_rows.saturating_sub(1));
        self.cursor_col = self.cursor_col.min(new_cols.saturating_sub(1));
        self.saved_cursor.0 = self.saved_cursor.0.min(new_rows.saturating_sub(1));
        self.saved_cursor.1 = self.saved_cursor.1.min(new_cols.saturating_sub(1));
        self.cursor_dirty = true;
        self.wrap_pending = false;
    }

    fn reset(&mut self) {
        self.in_alt_screen = false;
        self.alt_saved = None;
        self.cells = vec![vec![' '; self.cols]; self.rows];
        self.cursor_row = 0;
        self.cursor_col = 0;
        self.saved_cursor = (0, 0);
        self.wrap_pending = false;
        self.scrollback.clear();
        self.mark_all_dirty();
    }

    fn first_param(params: &Params, default: u16, zero_is_default: bool) -> u16 {
        match params.iter().next().and_then(|p| p.first()).copied() {
            Some(0) if zero_is_default => default,
            Some(v) => v,
            None => default,
        }
    }

    fn nth_param(params: &Params, index: usize, default: u16, zero_is_default: bool) -> u16 {
        match params.iter().nth(index).and_then(|p| p.first()).copied() {
            Some(0) if zero_is_default => default,
            Some(v) => v,
            None => default,
        }
    }
}

impl Perform for GridState {
    fn print(&mut self, c: char) {
        self.put_char(c);
    }

    fn execute(&mut self, byte: u8) {
        match byte {
            b'\r' => self.carriage_return(),
            b'\n' | 0x0b | 0x0c => self.line_feed(),
            0x08 => self.backspace(),
            b'\t' => self.tab(),
            _ => {}
        }
    }

    fn csi_dispatch(&mut self, params: &Params, intermediates: &[u8], _ignore: bool, action: char) {
        let is_private = intermediates == [b'?'];
        match (is_private, action) {
            (false, 'A') => {
                let n = Self::first_param(params, 1, true) as usize;
                self.wrap_pending = false;
                let next = self.cursor_row.saturating_sub(n);
                if next != self.cursor_row {
                    self.cursor_row = next;
                    self.cursor_dirty = true;
                }
            }
            (false, 'B') => {
                let n = Self::first_param(params, 1, true) as usize;
                self.wrap_pending = false;
                let next = self
                    .cursor_row
                    .saturating_add(n)
                    .min(self.rows.saturating_sub(1));
                if next != self.cursor_row {
                    self.cursor_row = next;
                    self.cursor_dirty = true;
                }
            }
            (false, 'C') => {
                let n = Self::first_param(params, 1, true) as usize;
                self.wrap_pending = false;
                let next = self
                    .cursor_col
                    .saturating_add(n)
                    .min(self.cols.saturating_sub(1));
                if next != self.cursor_col {
                    self.cursor_col = next;
                    self.cursor_dirty = true;
                }
            }
            (false, 'D') => {
                let n = Self::first_param(params, 1, true) as usize;
                self.wrap_pending = false;
                let next = self.cursor_col.saturating_sub(n);
                if next != self.cursor_col {
                    self.cursor_col = next;
                    self.cursor_dirty = true;
                }
            }
            (false, 'E') => {
                let n = Self::first_param(params, 1, true) as usize;
                self.wrap_pending = false;
                self.cursor_row = self
                    .cursor_row
                    .saturating_add(n)
                    .min(self.rows.saturating_sub(1));
                self.cursor_col = 0;
                self.cursor_dirty = true;
            }
            (false, 'F') => {
                let n = Self::first_param(params, 1, true) as usize;
                self.wrap_pending = false;
                self.cursor_row = self.cursor_row.saturating_sub(n);
                self.cursor_col = 0;
                self.cursor_dirty = true;
            }
            (false, 'G') => {
                let col = Self::first_param(params, 1, true).saturating_sub(1) as usize;
                self.wrap_pending = false;
                let next = col.min(self.cols.saturating_sub(1));
                if next != self.cursor_col {
                    self.cursor_col = next;
                    self.cursor_dirty = true;
                }
            }
            (false, 'd') => {
                let row = Self::first_param(params, 1, true).saturating_sub(1) as usize;
                self.wrap_pending = false;
                let next = row.min(self.rows.saturating_sub(1));
                if next != self.cursor_row {
                    self.cursor_row = next;
                    self.cursor_dirty = true;
                }
            }
            (false, 'H') | (false, 'f') => {
                let row = Self::nth_param(params, 0, 1, true).saturating_sub(1) as usize;
                let col = Self::nth_param(params, 1, 1, true).saturating_sub(1) as usize;
                self.wrap_pending = false;
                let next_r = row.min(self.rows.saturating_sub(1));
                let next_c = col.min(self.cols.saturating_sub(1));
                if next_r != self.cursor_row || next_c != self.cursor_col {
                    self.cursor_row = next_r;
                    self.cursor_col = next_c;
                    self.cursor_dirty = true;
                }
            }
            (false, 'J') => {
                let mode = Self::first_param(params, 0, false);
                self.erase_display(mode);
            }
            (false, 'K') => {
                let mode = Self::first_param(params, 0, false);
                self.erase_line(mode);
            }
            (false, 'P') => {
                let n = Self::first_param(params, 1, true) as usize;
                let row = &mut self.cells[self.cursor_row];
                let count = n.min(self.cols.saturating_sub(self.cursor_col));
                for c in self.cursor_col..(self.cols - count) {
                    row[c] = row[c + count];
                }
                for c in (self.cols - count)..self.cols {
                    row[c] = ' ';
                }
                self.dirty[self.cursor_row] = true;
            }
            (false, '@') => {
                let n = Self::first_param(params, 1, true) as usize;
                let row = &mut self.cells[self.cursor_row];
                let count = n.min(self.cols.saturating_sub(self.cursor_col));
                for c in ((self.cursor_col + count)..self.cols).rev() {
                    row[c] = row[c - count];
                }
                for c in self.cursor_col..(self.cursor_col + count) {
                    row[c] = ' ';
                }
                self.dirty[self.cursor_row] = true;
            }
            (false, 'L') => {
                let n = (Self::first_param(params, 1, true) as usize)
                    .min(self.rows.saturating_sub(self.cursor_row));
                for _ in 0..n {
                    if self.cursor_row < self.rows {
                        self.cells.pop();
                        self.cells.insert(self.cursor_row, vec![' '; self.cols]);
                    }
                }
                for r in self.cursor_row..self.rows {
                    self.dirty[r] = true;
                }
            }
            (false, 'M') => {
                let n = (Self::first_param(params, 1, true) as usize)
                    .min(self.rows.saturating_sub(self.cursor_row));
                for _ in 0..n {
                    if self.cursor_row < self.rows {
                        self.cells.remove(self.cursor_row);
                        self.cells.push(vec![' '; self.cols]);
                    }
                }
                for r in self.cursor_row..self.rows {
                    self.dirty[r] = true;
                }
            }
            (false, 's') => {
                self.saved_cursor = (self.cursor_row, self.cursor_col);
            }
            (false, 'u') => {
                self.cursor_row = self.saved_cursor.0.min(self.rows.saturating_sub(1));
                self.cursor_col = self.saved_cursor.1.min(self.cols.saturating_sub(1));
                self.wrap_pending = false;
                self.cursor_dirty = true;
            }
            (true, 'h') => {
                for param in params.iter() {
                    match param.first().copied() {
                        Some(1049) => self.enter_alt_screen(true),
                        Some(1047) | Some(47) => self.enter_alt_screen(false),
                        _ => {}
                    }
                }
            }
            (true, 'l') => {
                for param in params.iter() {
                    match param.first().copied() {
                        Some(1049) | Some(1047) | Some(47) => self.leave_alt_screen(),
                        _ => {}
                    }
                }
            }
            // SGR ('m') and unrecognized private/control modes are intentionally ignored
            // so exported row text remains clean, SGR-free UTF-8.
            _ => {}
        }
    }

    fn esc_dispatch(&mut self, _intermediates: &[u8], _ignore: bool, byte: u8) {
        match byte {
            b'7' => self.saved_cursor = (self.cursor_row, self.cursor_col),
            b'8' => {
                self.cursor_row = self.saved_cursor.0.min(self.rows.saturating_sub(1));
                self.cursor_col = self.saved_cursor.1.min(self.cols.saturating_sub(1));
                self.wrap_pending = false;
                self.cursor_dirty = true;
            }
            b'M' => self.reverse_index(),
            b'c' => self.reset(),
            _ => {}
        }
    }
}

/// Terminal screen buffer backed by `vte::Parser`.
pub struct ScreenGrid {
    parser: Parser,
    state: GridState,
    rev: u64,
    last_emitted_rev: Option<u64>,
}

impl ScreenGrid {
    /// Create a new screen grid with validated dimensions and default 2000-line scrollback.
    pub fn new(cols: u16, rows: u16) -> Result<Self> {
        Self::with_scrollback(cols, rows, DEFAULT_SCROLLBACK_LIMIT)
    }

    /// Create a new screen grid with a custom scrollback line cap.
    pub fn with_scrollback(cols: u16, rows: u16, scrollback_limit: usize) -> Result<Self> {
        validate_dimensions(cols, rows)?;
        Ok(Self {
            parser: Parser::new(),
            state: GridState::new(cols as usize, rows as usize, scrollback_limit),
            rev: 0,
            last_emitted_rev: None,
        })
    }

    /// Feed raw PTY output bytes into the VT parser.
    pub fn advance(&mut self, bytes: &[u8]) {
        self.parser.advance(&mut self.state, bytes);
    }

    /// Resize the grid, preserving overlapping text and marking all rows dirty.
    pub fn resize(&mut self, cols: u16, rows: u16) -> Result<()> {
        validate_dimensions(cols, rows)?;
        self.state.resize(cols as usize, rows as usize);
        Ok(())
    }

    pub fn cols(&self) -> u16 {
        self.state.cols as u16
    }

    pub fn rows(&self) -> u16 {
        self.state.rows as u16
    }

    pub fn cursor(&self) -> (u16, u16) {
        (self.state.cursor_row as u16, self.state.cursor_col as u16)
    }

    pub fn rev(&self) -> u64 {
        self.rev
    }

    pub fn in_alt_screen(&self) -> bool {
        self.state.in_alt_screen
    }

    /// Clean, trimmed UTF-8 text for a single row (`text.len() <= cols * 4`).
    pub fn row_text(&self, row: u16) -> Option<String> {
        self.state.row_text(row as usize)
    }

    /// All visible rows as clean trimmed UTF-8 lines.
    pub fn visible_lines(&self) -> Vec<String> {
        (0..self.state.rows)
            .map(|r| GridState::format_row(&self.state.cells[r], self.state.cols))
            .collect()
    }

    /// Bounded scrollback history from the primary screen.
    pub fn scrollback(&self) -> &VecDeque<String> {
        &self.state.scrollback
    }

    /// Emit a delta [`TerminalDiff`] containing only rows modified since the last flush.
    ///
    /// Returns `None` if neither rows nor cursor changed since the previous emission.
    pub fn take_diff(&mut self) -> Option<TerminalDiff> {
        let any_dirty_row = self.state.dirty.iter().any(|&d| d);
        if !any_dirty_row && !self.state.cursor_dirty && self.last_emitted_rev.is_some() {
            return None;
        }
        self.rev = self.rev.saturating_add(1);
        let base_rev = self.last_emitted_rev;
        let mut dirty_rows = Vec::new();
        for (idx, is_dirty) in self.state.dirty.iter_mut().enumerate() {
            if *is_dirty || base_rev.is_none() {
                dirty_rows.push(DirtyRow {
                    row: idx as u16,
                    text: GridState::format_row(&self.state.cells[idx], self.state.cols),
                });
                *is_dirty = false;
            }
        }
        self.state.cursor_dirty = false;
        self.last_emitted_rev = Some(self.rev);
        Some(TerminalDiff {
            rev: self.rev,
            base_rev,
            cols: self.state.cols as u16,
            rows: self.state.rows as u16,
            cursor_row: self.state.cursor_row as u16,
            cursor_col: self.state.cursor_col as u16,
            dirty_rows,
        })
    }

    /// Non-mutating full snapshot (`base_rev: None`) for late-joining or
    /// resyncing viewers so existing subscribers never lose dirty rows.
    pub fn snapshot(&self) -> TerminalDiff {
        let mut dirty_rows = Vec::with_capacity(self.state.rows);
        for r in 0..self.state.rows {
            dirty_rows.push(DirtyRow {
                row: r as u16,
                text: GridState::format_row(&self.state.cells[r], self.state.cols),
            });
        }
        TerminalDiff {
            rev: self.rev,
            base_rev: None,
            cols: self.state.cols as u16,
            rows: self.state.rows as u16,
            cursor_row: self.state.cursor_row as u16,
            cursor_col: self.state.cursor_col as u16,
            dirty_rows,
        }
    }

    /// Emit a full snapshot (`base_rev: None`) containing every visible row.
    pub fn take_full_snapshot(&mut self) -> TerminalDiff {
        self.rev = self.rev.saturating_add(1);
        let mut dirty_rows = Vec::with_capacity(self.state.rows);
        for r in 0..self.state.rows {
            dirty_rows.push(DirtyRow {
                row: r as u16,
                text: GridState::format_row(&self.state.cells[r], self.state.cols),
            });
            self.state.dirty[r] = false;
        }
        self.state.cursor_dirty = false;
        self.last_emitted_rev = Some(self.rev);
        TerminalDiff {
            rev: self.rev,
            base_rev: None,
            cols: self.state.cols as u16,
            rows: self.state.rows as u16,
            cursor_row: self.state.cursor_row as u16,
            cursor_col: self.state.cursor_col as u16,
            dirty_rows,
        }
    }

    /// Export a JSON-encoded full snapshot suitable for [`chunk_snapshot_bytes`].
    pub fn export_snapshot_bytes(&mut self) -> Result<Vec<u8>> {
        let snapshot = self.take_full_snapshot();
        Ok(serde_json::to_vec(&snapshot)?)
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn validates_dimension_bounds() {
        assert!(ScreenGrid::new(MIN_COLS, MIN_ROWS).is_ok());
        assert!(ScreenGrid::new(MAX_COLS, MAX_ROWS).is_ok());
        assert!(ScreenGrid::new(MIN_COLS - 1, MIN_ROWS).is_err());
        assert!(ScreenGrid::new(MAX_COLS + 1, MIN_ROWS).is_err());
        assert!(ScreenGrid::new(MIN_COLS, MIN_ROWS - 1).is_err());
        assert!(ScreenGrid::new(MIN_COLS, MAX_ROWS + 1).is_err());
    }

    #[test]
    fn dirty_row_diff_emits_only_changed_rows() {
        let mut grid = ScreenGrid::new(40, 10).unwrap();
        let initial = grid.take_diff().expect("initial snapshot");
        assert_eq!(initial.base_rev, None);
        assert_eq!(initial.rev, 1);
        assert_eq!(initial.dirty_rows.len(), 10);
        assert!(grid.take_diff().is_none());

        // Move to row 3 (1-based: 4), col 1 and write colored text (SGR stripped).
        grid.advance(b"\x1b[4;1H\x1b[32mhello world\x1b[0m");
        let patch = grid.take_diff().expect("delta patch");
        assert_eq!(patch.base_rev, Some(1));
        assert_eq!(patch.rev, 2);
        assert_eq!(
            patch.dirty_rows,
            vec![DirtyRow {
                row: 3,
                text: "hello world".to_string()
            }]
        );
        assert_eq!(patch.cursor_row, 3);
        assert_eq!(patch.cursor_col, 11);
        assert!(grid.take_diff().is_none());
    }

    #[test]
    fn cursor_moves_and_erase_sequences() {
        let mut grid = ScreenGrid::new(30, 8).unwrap();
        let _ = grid.take_full_snapshot();
        grid.advance(b"abcdef");
        grid.advance(b"\x1b[3DXY"); // move left 3, overwrite 'd','e'
        assert_eq!(grid.row_text(0).as_deref(), Some("abcXYf"));
        grid.advance(b"\x1b[1G\x1b[K"); // col 1, erase line to end
        assert_eq!(grid.row_text(0).as_deref(), Some(""));

        grid.advance(b"line0\r\nline1\r\nline2");
        grid.advance(b"\x1b[2;3H\x1b[0J"); // erase from row 1 col 2 to end
        assert_eq!(grid.row_text(0).as_deref(), Some("line0"));
        assert_eq!(grid.row_text(1).as_deref(), Some("li"));
        assert_eq!(grid.row_text(2).as_deref(), Some(""));

        grid.advance(b"\x1b[2J");
        assert_eq!(grid.row_text(0).as_deref(), Some(""));
        assert_eq!(grid.row_text(1).as_deref(), Some(""));
    }

    #[test]
    fn alt_screen_swap_preserves_primary_without_scrollback_pollution() {
        let mut grid = ScreenGrid::new(30, 5).unwrap();
        grid.advance(b"primary-line");
        assert!(!grid.in_alt_screen());
        grid.advance(b"\x1b[?1049h");
        assert!(grid.in_alt_screen());
        assert_eq!(grid.row_text(0).as_deref(), Some(""));
        grid.advance(b"alt0\r\nalt1\r\nalt2\r\nalt3\r\nalt4\r\nalt5\r\nalt6");
        assert!(grid.scrollback().is_empty());
        grid.advance(b"\x1b[?1049l");
        assert!(!grid.in_alt_screen());
        assert_eq!(grid.row_text(0).as_deref(), Some("primary-line"));
    }

    #[test]
    fn scrollback_cap_enforced() {
        let mut grid = ScreenGrid::with_scrollback(20, 5, 10).unwrap();
        for i in 0..30 {
            grid.advance(format!("line-{i}\r\n").as_bytes());
        }
        assert_eq!(grid.scrollback().len(), 10);
        assert_eq!(grid.scrollback().front().map(String::as_str), Some("line-16"));
        assert_eq!(grid.scrollback().back().map(String::as_str), Some("line-25"));
    }

    #[test]
    fn control_chars_cr_bs_tab() {
        let mut grid = ScreenGrid::new(30, 5).unwrap();
        grid.advance(b"ab\x08c\td\rZ");
        assert_eq!(grid.row_text(0).as_deref(), Some("Zc      d"));
    }

    #[test]
    fn large_400x200_snapshot_chunks_under_48k_and_4k() {
        let mut grid = ScreenGrid::new(400, 200).unwrap();
        let line = "X".repeat(380);
        for r in 0..200u16 {
            let seq = format!("\x1b[{};1H{line}", r + 1);
            grid.advance(seq.as_bytes());
        }
        let snap = grid.take_full_snapshot();
        assert_eq!(snap.dirty_rows.len(), 200);
        for dr in &snap.dirty_rows {
            assert!(dr.text.len() <= 400 * 4);
        }

        let bytes = serde_json::to_vec(&snap).unwrap();
        assert!(bytes.len() > MAX_RICH_SNAPSHOT_CHUNK);

        let rich_chunks = chunk_snapshot_bytes(&bytes, MAX_RICH_SNAPSHOT_CHUNK).unwrap();
        assert!(rich_chunks.iter().all(|c| c.len() <= MAX_RICH_SNAPSHOT_CHUNK));
        assert_eq!(rich_chunks.concat(), bytes);

        let epaper_chunks = chunk_snapshot_bytes(&bytes, MAX_EPAPER_SNAPSHOT_CHUNK).unwrap();
        assert!(epaper_chunks.iter().all(|c| c.len() <= MAX_EPAPER_SNAPSHOT_CHUNK));
        assert_eq!(epaper_chunks.concat(), bytes);

        let framed = chunk_snapshot(&snap, 42, MAX_EPAPER_SNAPSHOT_CHUNK).unwrap();
        let mut asm = SnapshotAssembler::new(bytes.len() + 1024);
        let mut assembled = None;
        for chunk in framed {
            if let Some(done) = asm.push(chunk).unwrap() {
                assembled = Some(done);
            }
        }
        assert_eq!(assembled.unwrap(), snap);
    }
}
