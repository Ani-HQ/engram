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
/// Upper bound on the UTF-8 text bytes retained in scrollback.
pub const MAX_SCROLLBACK_BYTES: usize = 2 * 1024 * 1024;
/// Maximum number of [`StyleRun`]s emitted per row (extra runs are truncated).
pub const MAX_STYLE_RUNS_PER_ROW: usize = 128;
/// Maximum number of lines returned by a single [`ScreenGrid::scrollback_page`].
pub const MAX_SCROLLBACK_PAGE_LINES: u16 = 200;
/// Maximum number of [`TerminalDiff::scrolled`] lines carried by one diff.
pub const MAX_SCROLLED_PER_DIFF: usize = 200;

pub const ATTR_BOLD: u8 = 1;
pub const ATTR_DIM: u8 = 2;
pub const ATTR_UNDERLINE: u8 = 4;
pub const ATTR_INVERSE: u8 = 8;
pub const ATTR_STRIKE: u8 = 16;

const COLOR_256_TAG: u32 = 0x0100_0000;
const COLOR_RGB_TAG: u32 = 0x0200_0000;
const COLOR_TAG_MASK: u32 = 0xFF00_0000;

/// Graphic rendition state stamped onto each cell.
///
/// Colors: `0` = default, `1..=16` = ANSI palette index `0..15` (+1),
/// `0x0100_0000 | n` = 256-color index `n >= 16`,
/// `0x0200_0000 | (r << 16) | (g << 8) | b` = truecolor.
#[derive(Clone, Copy, Debug, Default, PartialEq, Eq, Hash, Serialize, Deserialize)]
pub struct Pen {
    pub fg: u32,
    pub bg: u32,
    pub attrs: u8,
}

impl Pen {
    pub const DEFAULT: Pen = Pen {
        fg: 0,
        bg: 0,
        attrs: 0,
    };

    pub fn is_default(&self) -> bool {
        *self == Self::DEFAULT
    }
}

/// A run of identically styled cells within one row (cell/char index offsets).
#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
pub struct StyleRun {
    pub start: u16,
    pub len: u16,
    pub fg: u32,
    pub bg: u32,
    pub attrs: u8,
}

/// Non-default style runs for one visible row.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
pub struct RowStyle {
    pub row: u16,
    pub runs: Vec<StyleRun>,
}

/// One line evicted from the primary screen into scrollback.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
pub struct ScrollLine {
    pub seq: u64,
    pub text: String,
    pub runs: Vec<StyleRun>,
}

/// A page of scrollback lines (oldest-first) strictly older than `before_seq`.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
pub struct ScrollbackPage {
    pub before_seq: u64,
    pub has_more: bool,
    pub lines: Vec<ScrollLine>,
}

/// One terminal cell: a character plus the pen it was written with.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
struct Cell {
    ch: char,
    pen: Pen,
}

impl Cell {
    const BLANK: Cell = Cell {
        ch: ' ',
        pen: Pen::DEFAULT,
    };
}

/// Coalesce non-default pens of `cells` into sorted, non-overlapping runs.
fn compute_runs(cells: &[Cell]) -> Vec<StyleRun> {
    let mut runs: Vec<StyleRun> = Vec::new();
    let mut idx = 0usize;
    let max = cells.len().min(u16::MAX as usize);
    while idx < max {
        let pen = cells[idx].pen;
        let start = idx;
        while idx < max && cells[idx].pen == pen {
            idx += 1;
        }
        if pen.is_default() {
            continue;
        }
        if runs.len() >= MAX_STYLE_RUNS_PER_ROW {
            break;
        }
        runs.push(StyleRun {
            start: start as u16,
            len: (idx - start) as u16,
            fg: pen.fg,
            bg: pen.bg,
            attrs: pen.attrs,
        });
    }
    runs
}

fn push_color_sgr(out: &mut String, color: u32, background: bool) {
    use std::fmt::Write as _;
    let (base, bright, ext) = if background {
        (40, 100, 48)
    } else {
        (30, 90, 38)
    };
    match color & COLOR_TAG_MASK {
        0 if color == 0 => {}
        0 if color <= 8 => {
            let _ = write!(out, ";{}", base + color - 1);
        }
        0 if color <= 16 => {
            let _ = write!(out, ";{}", bright + color - 9);
        }
        COLOR_256_TAG => {
            let _ = write!(out, ";{ext};5;{}", color & 0xFF);
        }
        COLOR_RGB_TAG => {
            let _ = write!(
                out,
                ";{ext};2;{};{};{}",
                (color >> 16) & 0xFF,
                (color >> 8) & 0xFF,
                color & 0xFF
            );
        }
        _ => {}
    }
}

/// Full-state SGR sequence (`ESC[0;...m`) selecting `pen` from any prior state.
fn pen_sgr(pen: Pen) -> String {
    let mut out = String::from("\x1b[0");
    for (bit, code) in [
        (ATTR_BOLD, "1"),
        (ATTR_DIM, "2"),
        (ATTR_UNDERLINE, "4"),
        (ATTR_INVERSE, "7"),
        (ATTR_STRIKE, "9"),
    ] {
        if pen.attrs & bit != 0 {
            out.push(';');
            out.push_str(code);
        }
    }
    push_color_sgr(&mut out, pen.fg, false);
    push_color_sgr(&mut out, pen.bg, true);
    out.push('m');
    out
}

/// Map a 0..=255 palette index to the wire color encoding.
fn indexed_color(n: u16) -> Option<u32> {
    match n {
        0..=15 => Some(n as u32 + 1),
        16..=255 => Some(COLOR_256_TAG | n as u32),
        _ => None,
    }
}

fn rgb_color(r: u16, g: u16, b: u16) -> Option<u32> {
    if r > 255 || g > 255 || b > 255 {
        return None;
    }
    Some(COLOR_RGB_TAG | ((r as u32) << 16) | ((g as u32) << 8) | b as u32)
}

/// Parse colon sub-parameters following 38/48 (e.g. `[5, n]`, `[2, cs, r, g, b]`, `[2, r, g, b]`).
fn parse_colon_color(sub: &[u16]) -> Option<u32> {
    match sub.first().copied()? {
        5 => indexed_color(*sub.get(1)?),
        2 => {
            if sub.len() >= 5 {
                // `2:cs:r:g:b` (colorspace id ignored).
                rgb_color(sub[2], sub[3], sub[4])
            } else if sub.len() == 4 {
                // `2:r:g:b`.
                rgb_color(sub[1], sub[2], sub[3])
            } else {
                None
            }
        }
        _ => None,
    }
}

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
    /// Non-default style runs for emitted rows (one entry per styled row).
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub styles: Vec<RowStyle>,
    /// Lines pushed into scrollback since the previous `take_diff` (last <= 200).
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub scrolled: Vec<ScrollLine>,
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
    cells: Vec<Vec<Cell>>,
    cursor_row: usize,
    cursor_col: usize,
    saved_cursor: (usize, usize),
    wrap_pending: bool,
}

#[derive(Debug)]
struct GridState {
    cols: usize,
    rows: usize,
    cells: Vec<Vec<Cell>>,
    dirty: Vec<bool>,
    cursor_row: usize,
    cursor_col: usize,
    saved_cursor: (usize, usize),
    cursor_dirty: bool,
    wrap_pending: bool,
    pen: Pen,
    saved_pen: Pen,
    scrollback: VecDeque<ScrollLine>,
    scrollback_bytes: usize,
    next_scroll_seq: u64,
    pending_scrolled: VecDeque<ScrollLine>,
    scrollback_limit: usize,
    alt_saved: Option<SavedScreen>,
    in_alt_screen: bool,
}

impl GridState {
    fn new(cols: usize, rows: usize, scrollback_limit: usize) -> Self {
        Self {
            cols,
            rows,
            cells: vec![vec![Cell::BLANK; cols]; rows],
            dirty: vec![true; rows],
            cursor_row: 0,
            cursor_col: 0,
            saved_cursor: (0, 0),
            cursor_dirty: true,
            wrap_pending: false,
            pen: Pen::DEFAULT,
            saved_pen: Pen::DEFAULT,
            scrollback: VecDeque::new(),
            scrollback_bytes: 0,
            next_scroll_seq: 0,
            pending_scrolled: VecDeque::new(),
            scrollback_limit,
            alt_saved: None,
            in_alt_screen: false,
        }
    }

    fn mark_all_dirty(&mut self) {
        self.dirty.fill(true);
        self.cursor_dirty = true;
    }

    fn format_row(row: &[Cell], cols: usize) -> String {
        let end = row
            .iter()
            .rposition(|cell| cell.ch != ' ')
            .map(|idx| idx + 1)
            .unwrap_or(0);
        let max_bytes = cols.saturating_mul(4);
        let mut out = String::with_capacity(end.min(max_bytes));
        for ch in row[..end].iter().map(|cell| cell.ch) {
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

    fn push_scrollback(&mut self, row: &[Cell]) {
        if self.in_alt_screen || self.scrollback_limit == 0 {
            return;
        }
        let text = Self::format_row(row, self.cols);
        let line = ScrollLine {
            seq: self.next_scroll_seq,
            runs: compute_runs(row),
            text,
        };
        self.next_scroll_seq = self.next_scroll_seq.saturating_add(1);
        while !self.scrollback.is_empty()
            && (self.scrollback.len() >= self.scrollback_limit
                || self.scrollback_bytes + line.text.len() > MAX_SCROLLBACK_BYTES)
        {
            if let Some(old) = self.scrollback.pop_front() {
                self.scrollback_bytes -= old.text.len();
            }
        }
        while self.pending_scrolled.len() >= MAX_SCROLLED_PER_DIFF {
            self.pending_scrolled.pop_front();
        }
        self.pending_scrolled.push_back(line.clone());
        self.scrollback_bytes += line.text.len();
        self.scrollback.push_back(line);
    }

    fn clear_scrollback(&mut self) {
        self.scrollback.clear();
        self.scrollback_bytes = 0;
        self.pending_scrolled.clear();
    }

    fn scroll_up(&mut self) {
        if self.rows == 0 {
            return;
        }
        let evicted = self.cells.remove(0);
        if !self.in_alt_screen {
            self.push_scrollback(&evicted);
        }
        self.cells.push(vec![Cell::BLANK; self.cols]);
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
                self.cells.insert(0, vec![Cell::BLANK; self.cols]);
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
        self.cells[self.cursor_row][self.cursor_col] = Cell { ch, pen: self.pen };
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
            if *cell != Cell::BLANK {
                *cell = Cell::BLANK;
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
                    self.clear_scrollback();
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
        self.cells = vec![vec![Cell::BLANK; self.cols]; self.rows];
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
                let mut resized = vec![vec![Cell::BLANK; self.cols]; self.rows];
                let copy_rows = saved.cells.len().min(self.rows);
                for (dst, src) in resized.iter_mut().zip(saved.cells.iter()).take(copy_rows) {
                    let copy_cols = src.len().min(self.cols);
                    dst[..copy_cols].copy_from_slice(&src[..copy_cols]);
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

    /// Returns `true` when the dimensions actually changed.
    fn resize(&mut self, new_cols: usize, new_rows: usize) -> bool {
        if new_cols == self.cols && new_rows == self.rows {
            return false;
        }
        let mut resized = vec![vec![Cell::BLANK; new_cols]; new_rows];
        let copy_rows = self.rows.min(new_rows);
        let copy_cols = self.cols.min(new_cols);
        for (dst, src) in resized.iter_mut().zip(self.cells.iter()).take(copy_rows) {
            dst[..copy_cols].copy_from_slice(&src[..copy_cols]);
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
        true
    }

    fn reset(&mut self) {
        self.pen = Pen::DEFAULT;
        self.saved_pen = Pen::DEFAULT;
        self.in_alt_screen = false;
        self.alt_saved = None;
        self.cells = vec![vec![Cell::BLANK; self.cols]; self.rows];
        self.cursor_row = 0;
        self.cursor_col = 0;
        self.saved_cursor = (0, 0);
        self.wrap_pending = false;
        self.clear_scrollback();
        self.mark_all_dirty();
    }

    /// Apply an SGR (`CSI ... m`) parameter list to the current pen. Never panics.
    fn apply_sgr(&mut self, params: &Params) {
        let groups: Vec<&[u16]> = params.iter().collect();
        if groups.is_empty() {
            self.pen = Pen::DEFAULT;
            return;
        }
        let mut i = 0usize;
        while i < groups.len() {
            let group = groups[i];
            let code = group.first().copied().unwrap_or(0);
            let pen = &mut self.pen;
            match code {
                0 => *pen = Pen::DEFAULT,
                1 => pen.attrs |= ATTR_BOLD,
                2 => pen.attrs |= ATTR_DIM,
                4 => pen.attrs |= ATTR_UNDERLINE,
                7 => pen.attrs |= ATTR_INVERSE,
                9 => pen.attrs |= ATTR_STRIKE,
                21 | 22 => pen.attrs &= !(ATTR_BOLD | ATTR_DIM),
                24 => pen.attrs &= !ATTR_UNDERLINE,
                27 => pen.attrs &= !ATTR_INVERSE,
                29 => pen.attrs &= !ATTR_STRIKE,
                30..=37 => pen.fg = (code - 30) as u32 + 1,
                39 => pen.fg = 0,
                40..=47 => pen.bg = (code - 40) as u32 + 1,
                49 => pen.bg = 0,
                90..=97 => pen.fg = (code - 90) as u32 + 9,
                100..=107 => pen.bg = (code - 100) as u32 + 9,
                38 | 48 => {
                    let color = if group.len() > 1 {
                        parse_colon_color(&group[1..])
                    } else {
                        let base = i;
                        let next =
                            |k: usize| groups.get(base + k).and_then(|g| g.first().copied());
                        match next(1) {
                            Some(5) => {
                                let c = next(2).and_then(indexed_color);
                                i += 2;
                                c
                            }
                            Some(2) => {
                                let c = match (next(2), next(3), next(4)) {
                                    (Some(r), Some(g), Some(b)) => rgb_color(r, g, b),
                                    _ => None,
                                };
                                i += 4;
                                c
                            }
                            Some(_) => {
                                i += 1;
                                None
                            }
                            None => None,
                        }
                    };
                    if let Some(color) = color {
                        if code == 38 {
                            self.pen.fg = color;
                        } else {
                            self.pen.bg = color;
                        }
                    }
                }
                _ => {}
            }
            i += 1;
        }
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
        let is_private = intermediates == *b"?";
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
                row[(self.cols - count)..self.cols].fill(Cell::BLANK);
                self.dirty[self.cursor_row] = true;
            }
            (false, '@') => {
                let n = Self::first_param(params, 1, true) as usize;
                let row = &mut self.cells[self.cursor_row];
                let count = n.min(self.cols.saturating_sub(self.cursor_col));
                for c in ((self.cursor_col + count)..self.cols).rev() {
                    row[c] = row[c - count];
                }
                row[self.cursor_col..(self.cursor_col + count)].fill(Cell::BLANK);
                self.dirty[self.cursor_row] = true;
            }
            (false, 'L') => {
                let n = (Self::first_param(params, 1, true) as usize)
                    .min(self.rows.saturating_sub(self.cursor_row));
                for _ in 0..n {
                    if self.cursor_row < self.rows {
                        self.cells.pop();
                        self.cells.insert(self.cursor_row, vec![Cell::BLANK; self.cols]);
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
                        self.cells.push(vec![Cell::BLANK; self.cols]);
                    }
                }
                for r in self.cursor_row..self.rows {
                    self.dirty[r] = true;
                }
            }
            (false, 's') => {
                self.saved_cursor = (self.cursor_row, self.cursor_col);
                self.saved_pen = self.pen;
            }
            (false, 'm') if intermediates.is_empty() => self.apply_sgr(params),
            (false, 'u') => {
                self.pen = self.saved_pen;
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
            // Unrecognized private/control modes are intentionally ignored; SGR only
            // updates the pen so exported row text remains clean, SGR-free UTF-8.
            _ => {}
        }
    }

    fn esc_dispatch(&mut self, _intermediates: &[u8], _ignore: bool, byte: u8) {
        match byte {
            b'7' => {
                self.saved_cursor = (self.cursor_row, self.cursor_col);
                self.saved_pen = self.pen;
            }
            b'8' => {
                self.pen = self.saved_pen;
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
    ///
    /// When the dimensions actually change, `rev` is bumped and the next
    /// [`take_diff`](Self::take_diff) is a full frame (`base_rev: None`) at a fresh
    /// rev, so no snapshot ever reuses a pre-resize rev.
    pub fn resize(&mut self, cols: u16, rows: u16) -> Result<()> {
        validate_dimensions(cols, rows)?;
        if self.state.resize(cols as usize, rows as usize) {
            self.rev = self.rev.saturating_add(1);
            self.last_emitted_rev = None;
        }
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

    /// Bounded scrollback history from the primary screen (oldest first).
    pub fn scrollback_lines(&self) -> &VecDeque<ScrollLine> {
        &self.state.scrollback
    }

    /// Sequence number the next line pushed into scrollback will receive.
    pub fn scrollback_end_seq(&self) -> u64 {
        self.state.next_scroll_seq
    }

    /// Up to `limit.clamp(1, 200)` scrollback lines with `seq < before_seq`
    /// (`None` = newest end), oldest-first.
    pub fn scrollback_page(&self, before_seq: Option<u64>, limit: u16) -> ScrollbackPage {
        let limit = limit.clamp(1, MAX_SCROLLBACK_PAGE_LINES) as usize;
        let end_seq = self.state.next_scroll_seq;
        let bound = before_seq.map_or(end_seq, |seq| seq.min(end_seq));
        let sb = &self.state.scrollback;
        let end_idx = sb.partition_point(|line| line.seq < bound);
        let start_idx = end_idx.saturating_sub(limit);
        ScrollbackPage {
            before_seq: bound,
            has_more: start_idx > 0,
            lines: sb.range(start_idx..end_idx).cloned().collect(),
        }
    }

    /// Non-default style runs for a visible row (empty if out of range or unstyled).
    pub fn row_runs(&self, row: u16) -> Vec<StyleRun> {
        self.state
            .cells
            .get(row as usize)
            .map(|cells| compute_runs(cells))
            .unwrap_or_default()
    }

    fn styles_for_rows(&self, rows: impl Iterator<Item = usize>) -> Vec<RowStyle> {
        rows.filter_map(|r| {
            let runs = compute_runs(&self.state.cells[r]);
            (!runs.is_empty()).then_some(RowStyle {
                row: r as u16,
                runs,
            })
        })
        .collect()
    }

    /// Render the current screen as an ANSI byte stream that repaints a local
    /// terminal from any prior state. Local-only (never sent to remote viewers).
    pub fn render_ansi(&self) -> Vec<u8> {
        use std::fmt::Write as _;
        let mut out = String::from("\x1b[0m");
        if self.state.in_alt_screen {
            out.push_str("\x1b[?1049h");
        }
        out.push_str("\x1b[H\x1b[2J");
        for (r, row) in self.state.cells.iter().enumerate() {
            let end = row
                .iter()
                .rposition(|cell| *cell != Cell::BLANK)
                .map_or(0, |idx| idx + 1);
            if end == 0 {
                continue;
            }
            let _ = write!(out, "\x1b[{};1H", r + 1);
            let mut current = Pen::DEFAULT;
            for cell in &row[..end] {
                if cell.pen != current {
                    if cell.pen.is_default() {
                        out.push_str("\x1b[0m");
                    } else {
                        out.push_str(&pen_sgr(cell.pen));
                    }
                    current = cell.pen;
                }
                out.push(cell.ch);
            }
            if !current.is_default() {
                out.push_str("\x1b[0m");
            }
        }
        out.push_str("\x1b[0m");
        let _ = write!(
            out,
            "\x1b[{};{}H",
            self.state.cursor_row + 1,
            self.state.cursor_col + 1
        );
        out.into_bytes()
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
        let styles = self.styles_for_rows(dirty_rows.iter().map(|dr| dr.row as usize));
        let scrolled = std::mem::take(&mut self.state.pending_scrolled).into();
        Some(TerminalDiff {
            rev: self.rev,
            base_rev,
            cols: self.state.cols as u16,
            rows: self.state.rows as u16,
            cursor_row: self.state.cursor_row as u16,
            cursor_col: self.state.cursor_col as u16,
            dirty_rows,
            styles,
            scrolled,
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
            styles: self.styles_for_rows(0..self.state.rows),
            scrolled: Vec::new(),
        }
    }

    /// Emit a full snapshot (`base_rev: None`) containing every visible row.
    ///
    /// Pending `scrolled` lines are discarded: the snapshot supersedes them and
    /// viewers fetch history via [`scrollback_page`](Self::scrollback_page).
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
        self.state.pending_scrolled.clear();
        self.last_emitted_rev = Some(self.rev);
        TerminalDiff {
            rev: self.rev,
            base_rev: None,
            cols: self.state.cols as u16,
            rows: self.state.rows as u16,
            cursor_row: self.state.cursor_row as u16,
            cursor_col: self.state.cursor_col as u16,
            dirty_rows,
            styles: self.styles_for_rows(0..self.state.rows),
            scrolled: Vec::new(),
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
        assert!(grid.scrollback_lines().is_empty());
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
        assert_eq!(grid.scrollback_lines().len(), 10);
        assert_eq!(
            grid.scrollback_lines().front().map(|l| l.text.as_str()),
            Some("line-16")
        );
        assert_eq!(
            grid.scrollback_lines().back().map(|l| l.text.as_str()),
            Some("line-25")
        );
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

    fn run(start: u16, len: u16, fg: u32, bg: u32, attrs: u8) -> StyleRun {
        StyleRun {
            start,
            len,
            fg,
            bg,
            attrs,
        }
    }

    #[test]
    fn sgr_16_color_and_attrs_produce_runs() {
        let mut grid = ScreenGrid::new(40, 5).unwrap();
        grid.advance(b"\x1b[31mab\x1b[1;44mcd\x1b[0mef\x1b[92;101;4;7;9mg\x1b[22;24;27;29;39;49mh");
        assert_eq!(grid.row_text(0).as_deref(), Some("abcdefgh"));
        assert_eq!(
            grid.row_runs(0),
            vec![
                run(0, 2, 2, 0, 0),
                run(2, 2, 2, 5, ATTR_BOLD),
                run(6, 1, 11, 10, ATTR_UNDERLINE | ATTR_INVERSE | ATTR_STRIKE),
            ]
        );
        // dim + 21 clears bold & dim; empty SGR resets.
        grid.advance(b"\r\n\x1b[1;2mA\x1b[21mB\x1b[33mC\x1b[mD");
        assert_eq!(
            grid.row_runs(1),
            vec![run(0, 1, 0, 0, ATTR_BOLD | ATTR_DIM), run(2, 1, 4, 0, 0)]
        );
    }

    #[test]
    fn sgr_256_and_truecolor_semicolon_and_colon_forms() {
        let mut grid = ScreenGrid::new(40, 5).unwrap();
        grid.advance(b"\x1b[38;5;9ma\x1b[38;5;200mb\x1b[48;5;16mc\x1b[0m");
        grid.advance(b"\x1b[38;2;1;2;3md\x1b[48:2::10:20:30me\x1b[38:5:3mf\x1b[38:2:7:8:9mg\x1b[0m");
        assert_eq!(
            grid.row_runs(0),
            vec![
                run(0, 1, 10, 0, 0),
                run(1, 1, 0x0100_0000 | 200, 0, 0),
                run(2, 1, 0x0100_0000 | 200, 0x0100_0000 | 16, 0),
                run(3, 1, 0x0201_0203, 0, 0),
                run(4, 1, 0x0201_0203, 0x020A_141E, 0),
                run(5, 1, 4, 0x020A_141E, 0),
                run(6, 1, 0x0207_0809, 0x020A_141E, 0),
            ]
        );
    }

    #[test]
    fn malformed_sgr_never_panics_and_ignores_unknown() {
        let mut grid = ScreenGrid::new(40, 5).unwrap();
        for seq in [
            &b"\x1b[38m"[..],
            b"\x1b[38;5m",
            b"\x1b[38;2;1m",
            b"\x1b[48;5;999m",
            b"\x1b[38;2;300;1;1m",
            b"\x1b[38:2m",
            b"\x1b[3;5;8;23;28m",
            b"\x1b[65535;65535m",
            b"\x1b[>4;2m",
        ] {
            grid.advance(seq);
        }
        grid.advance(b"x");
        assert_eq!(grid.row_text(0).as_deref(), Some("x"));
        assert!(grid.row_runs(0).is_empty());
        // Malformed 38;7 consumes only the sub-selector; following 31 still applies.
        grid.advance(b"\x1b[38;7;31my");
        assert_eq!(grid.row_runs(0), vec![run(1, 1, 2, 0, 0)]);
    }

    #[test]
    fn colored_text_is_byte_identical_and_esc_free() {
        let mut plain = ScreenGrid::new(40, 5).unwrap();
        let mut colored = ScreenGrid::new(40, 5).unwrap();
        plain.advance(b"hello world\r\nsecond  line\r\n");
        colored.advance(
            b"\x1b[1;31mhello\x1b[0m \x1b[38;2;9;9;9;48;5;100mworld\x1b[m\r\n\x1b[4msecond\x1b[44m  \x1b[0mline\r\n",
        );
        let p = plain.take_diff().unwrap();
        let c = colored.take_diff().unwrap();
        assert_eq!(p.dirty_rows, c.dirty_rows);
        assert!(p.styles.is_empty());
        assert!(!c.styles.is_empty());
        for row in &c.dirty_rows {
            assert!(!row.text.contains('\x1b'));
        }
        // Force scrollback with colored lines.
        for i in 0..10 {
            colored.advance(format!("\x1b[3{}mline{i}\x1b[0m\r\n", i % 8).as_bytes());
        }
        assert!(!colored.scrollback_lines().is_empty());
        for line in colored.scrollback_lines() {
            assert!(!line.text.contains('\x1b'));
        }
        // Default-only grids serialize exactly like the legacy schema.
        let json = serde_json::to_string(&p).unwrap();
        assert!(!json.contains("styles") && !json.contains("scrolled"));
    }

    #[test]
    fn runs_coalesce_and_cap_at_128() {
        let mut grid = ScreenGrid::new(400, 5).unwrap();
        grid.advance(b"\x1b[31mab\x1b[31mcd\x1b[0m");
        assert_eq!(grid.row_runs(0), vec![run(0, 4, 2, 0, 0)]);

        let mut seq = Vec::new();
        for i in 0..300u32 {
            seq.extend_from_slice(format!("\x1b[38;5;{}mx", 16 + (i % 2)).as_bytes());
        }
        grid.advance(b"\r\n");
        grid.advance(&seq);
        let runs = grid.row_runs(1);
        assert_eq!(runs.len(), MAX_STYLE_RUNS_PER_ROW);
        for (i, r) in runs.iter().enumerate() {
            assert_eq!(r.start as usize, i);
            assert_eq!(r.len, 1);
        }
        // Styled trailing spaces extend runs past trimmed text.
        grid.advance(b"\x1b[0m\r\n\x1b[44mab   \x1b[0m");
        assert_eq!(grid.row_text(2).as_deref(), Some("ab"));
        assert_eq!(grid.row_runs(2), vec![run(0, 5, 0, 5, 0)]);
    }

    #[test]
    fn erase_writes_default_cells_without_bce() {
        let mut grid = ScreenGrid::new(30, 5).unwrap();
        grid.advance(b"\x1b[41mabcdef\x1b[3D\x1b[K");
        assert_eq!(grid.row_text(0).as_deref(), Some("abc"));
        assert_eq!(grid.row_runs(0), vec![run(0, 3, 0, 2, 0)]);
        grid.advance(b"\x1b[2J");
        assert!(grid.row_runs(0).is_empty());
    }

    #[test]
    fn scrollback_seq_monotonic_and_paged() {
        let mut grid = ScreenGrid::with_scrollback(20, 5, 10).unwrap();
        for i in 0..30 {
            grid.advance(format!("line-{i}\r\n").as_bytes());
        }
        let seqs: Vec<u64> = grid.scrollback_lines().iter().map(|l| l.seq).collect();
        assert_eq!(seqs, (16..26).collect::<Vec<u64>>());
        assert_eq!(grid.scrollback_end_seq(), 26);

        let page = grid.scrollback_page(None, 4);
        assert_eq!(page.before_seq, 26);
        assert!(page.has_more);
        let texts: Vec<&str> = page.lines.iter().map(|l| l.text.as_str()).collect();
        assert_eq!(texts, vec!["line-22", "line-23", "line-24", "line-25"]);

        let older = grid.scrollback_page(Some(page.lines[0].seq), 200);
        assert_eq!(older.before_seq, 22);
        assert!(!older.has_more);
        assert_eq!(older.lines.len(), 6);
        assert_eq!(older.lines[0].seq, 16);

        let limit0 = grid.scrollback_page(Some(18), 0);
        assert_eq!(limit0.lines.len(), 1);
        assert_eq!(limit0.lines[0].seq, 17);
        assert!(limit0.has_more);

        // Clear (ED 3) and full reset never reuse seqs.
        grid.advance(b"\x1b[3J");
        assert!(grid.scrollback_lines().is_empty());
        grid.advance(b"\x1bc");
        for i in 0..6 {
            grid.advance(format!("again-{i}\r\n").as_bytes());
        }
        assert_eq!(grid.scrollback_lines().front().unwrap().seq, 26);
        let empty = ScreenGrid::new(20, 5).unwrap().scrollback_page(None, 10);
        assert_eq!(empty.before_seq, 0);
        assert!(!empty.has_more && empty.lines.is_empty());
    }

    #[test]
    fn scrollback_byte_cap_enforced() {
        let mut grid = ScreenGrid::with_scrollback(400, 5, 100_000).unwrap();
        let line = "W".repeat(400);
        // 400 cols with autowrap: each 400-char write + CRLF evicts one full line.
        for _ in 0..6000 {
            grid.advance(line.as_bytes());
            grid.advance(b"\r\n");
        }
        let total: usize = grid.scrollback_lines().iter().map(|l| l.text.len()).sum();
        assert!(total <= MAX_SCROLLBACK_BYTES, "{total}");
        assert!(total > MAX_SCROLLBACK_BYTES - 400);
        assert_eq!(grid.scrollback_lines().len(), MAX_SCROLLBACK_BYTES / 400);
    }

    #[test]
    fn diff_carries_scrolled_lines_with_runs() {
        let mut grid = ScreenGrid::new(20, 5).unwrap();
        let _ = grid.take_diff();
        grid.advance(b"\x1b[32mgreen\x1b[0m\r\n1\r\n2\r\n3\r\n4\r\n5");
        let diff = grid.take_diff().unwrap();
        assert_eq!(diff.scrolled.len(), 1);
        assert_eq!(diff.scrolled[0].text, "green");
        assert_eq!(diff.scrolled[0].runs, vec![run(0, 5, 3, 0, 0)]);
        assert_eq!(diff.scrolled[0].seq, 0);
        grid.advance(b"x");
        assert!(grid.take_diff().unwrap().scrolled.is_empty());

        for i in 0..500 {
            grid.advance(format!("\r\nl{i}").as_bytes());
        }
        let diff = grid.take_diff().unwrap();
        assert_eq!(diff.scrolled.len(), MAX_SCROLLED_PER_DIFF);
        assert_eq!(diff.scrolled.last().unwrap().seq + 1, grid.scrollback_end_seq());
        assert!(grid.snapshot().scrolled.is_empty());
        // Alt screen never pushes scrollback.
        let end = grid.scrollback_end_seq();
        grid.advance(b"\x1b[?1049h");
        for i in 0..20 {
            grid.advance(format!("alt{i}\r\n").as_bytes());
        }
        assert_eq!(grid.scrollback_end_seq(), end);
    }

    #[test]
    fn resize_forces_full_frame_at_fresh_rev() {
        let mut grid = ScreenGrid::new(40, 10).unwrap();
        grid.advance(b"\x1b[35mhi");
        let first = grid.take_diff().unwrap();
        let snap_before = grid.snapshot();
        assert_eq!(snap_before.rev, first.rev);
        assert_eq!(snap_before.styles, vec![RowStyle { row: 0, runs: vec![run(0, 2, 6, 0, 0)] }]);

        grid.resize(40, 10).unwrap();
        assert_eq!(grid.snapshot().rev, first.rev, "no-op resize keeps rev");

        grid.resize(50, 12).unwrap();
        let snap_after = grid.snapshot();
        assert!(snap_after.rev > first.rev);
        assert_eq!(snap_after.cols, 50);
        let full = grid.take_diff().expect("full frame after resize");
        assert_eq!(full.base_rev, None);
        assert!(full.rev > snap_after.rev);
        assert_eq!(full.dirty_rows.len(), 12);
        assert_eq!(full.styles.len(), 1);
        let next = grid.take_diff();
        assert!(next.is_none());
        grid.advance(b"!");
        assert_eq!(grid.take_diff().unwrap().base_rev, Some(full.rev));
    }

    #[test]
    fn render_ansi_repaints_text_sgr_and_cursor() {
        let mut grid = ScreenGrid::new(30, 5).unwrap();
        grid.advance(b"plain\r\n\x1b[1;31mred\x1b[0m tail\x1b[3;4H");
        let out = String::from_utf8(grid.render_ansi()).unwrap();
        assert!(out.starts_with("\x1b[0m\x1b[H\x1b[2J"));
        assert!(out.contains("\x1b[1;1Hplain"));
        assert!(out.contains("\x1b[2;1H\x1b[0;1;31mred\x1b[0m tail"));
        assert!(out.ends_with("\x1b[0m\x1b[3;4H"));
        assert!(!out.contains("?1049h"));

        grid.advance(b"\x1b[?1049h\x1b[38;5;200;48;2;1;2;3;4mA");
        let alt = String::from_utf8(grid.render_ansi()).unwrap();
        assert!(alt.starts_with("\x1b[0m\x1b[?1049h\x1b[H\x1b[2J"));
        assert!(alt.contains("\x1b[0;4;38;5;200;48;2;1;2;3mA"));
    }
}
