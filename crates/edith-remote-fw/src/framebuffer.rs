//! `296x128` 1-bit monochrome e-paper framebuffer with dirty-region tracking
//! and automatic full-clean anti-ghosting refreshes.

/// Display width in pixels.
pub const EPAPER_WIDTH: usize = 296;
/// Display height in pixels.
pub const EPAPER_HEIGHT: usize = 128;
/// Bytes per packed row (`296 / 8 = 37`).
pub const ROW_BYTES: usize = EPAPER_WIDTH / 8;
/// Total framebuffer size in bytes (`296 * 128 / 8 = 4736`).
pub const FRAME_BYTES: usize = ROW_BYTES * EPAPER_HEIGHT;
/// Number of partial updates before triggering a full DC-balance clear cycle.
pub const FULL_REFRESH_INTERVAL: u32 = 12;

/// Axis-aligned dirty bounding rectangle in display coordinates.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct DirtyRect {
    pub x: u16,
    pub y: u16,
    pub w: u16,
    pub h: u16,
}

impl DirtyRect {
    /// Creates a dirty rectangle covering a single pixel.
    pub const fn from_pixel(x: usize, y: usize) -> Self {
        Self {
            x: x as u16,
            y: y as u16,
            w: 1,
            h: 1,
        }
    }

    /// Returns the smallest rectangle containing both `self` and `other`.
    pub fn union(self, other: Self) -> Self {
        let x0 = self.x.min(other.x);
        let y0 = self.y.min(other.y);
        let x1 = self
            .x
            .saturating_add(self.w)
            .max(other.x.saturating_add(other.w));
        let y1 = self
            .y
            .saturating_add(self.h)
            .max(other.y.saturating_add(other.h));
        Self {
            x: x0,
            y: y0,
            w: x1.saturating_sub(x0),
            h: y1.saturating_sub(y0),
        }
    }

    /// Returns `true` when the rectangle encloses zero pixels.
    pub const fn is_empty(&self) -> bool {
        self.w == 0 || self.h == 0
    }
}

/// E-paper waveform refresh mode emitted when committing a frame.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum UpdateMode {
    /// Fast partial LUT update covering only the dirty region.
    Partial,
    /// Full DC-balanced black/white clear cycle to eliminate ghosting.
    FullClean,
}

/// Packed 1-bit monochrome framebuffer (`1` = dark ink, `0` = paper background).
#[derive(Clone)]
pub struct Framebuffer {
    pixels: [u8; FRAME_BYTES],
    dirty: Option<DirtyRect>,
    partial_count: u32,
}

impl Default for Framebuffer {
    fn default() -> Self {
        Self::new()
    }
}

impl Framebuffer {
    /// Creates a blank (all-paper) framebuffer.
    pub const fn new() -> Self {
        Self {
            pixels: [0u8; FRAME_BYTES],
            dirty: None,
            partial_count: 0,
        }
    }

    /// Fills the entire framebuffer with paper (`false`) or ink (`true`).
    pub fn clear(&mut self, ink: bool) {
        let fill = if ink { 0xFF } else { 0x00 };
        self.pixels.fill(fill);
        self.dirty = Some(DirtyRect {
            x: 0,
            y: 0,
            w: EPAPER_WIDTH as u16,
            h: EPAPER_HEIGHT as u16,
        });
    }

    /// Returns the raw packed pixel buffer (`MSB` is leftmost pixel in each byte).
    pub const fn as_bytes(&self) -> &[u8; FRAME_BYTES] {
        &self.pixels
    }

    /// Returns the accumulated dirty bounding box since the last commit.
    pub const fn dirty_rect(&self) -> Option<DirtyRect> {
        self.dirty
    }

    /// Returns the number of consecutive partial updates since the last full clean.
    pub const fn partial_updates(&self) -> u32 {
        self.partial_count
    }

    /// Merges a rectangle into the dirty tracker, clipped to display bounds.
    pub fn mark_dirty(&mut self, rect: DirtyRect) {
        if rect.is_empty() {
            return;
        }
        let x0 = usize::from(rect.x).min(EPAPER_WIDTH);
        let y0 = usize::from(rect.y).min(EPAPER_HEIGHT);
        let x1 = usize::from(rect.x)
            .saturating_add(usize::from(rect.w))
            .min(EPAPER_WIDTH);
        let y1 = usize::from(rect.y)
            .saturating_add(usize::from(rect.h))
            .min(EPAPER_HEIGHT);
        if x1 <= x0 || y1 <= y0 {
            return;
        }
        let clipped = DirtyRect {
            x: x0 as u16,
            y: y0 as u16,
            w: (x1 - x0) as u16,
            h: (y1 - y0) as u16,
        };
        self.dirty = Some(match self.dirty {
            Some(existing) => existing.union(clipped),
            None => clipped,
        });
    }

    /// Reads a pixel value (`true` = ink). Returns `false` if out of bounds.
    pub fn get_pixel(&self, x: usize, y: usize) -> bool {
        if x >= EPAPER_WIDTH || y >= EPAPER_HEIGHT {
            return false;
        }
        let byte_idx = y * ROW_BYTES + (x >> 3);
        let mask = 1u8 << (7 - (x & 7));
        (self.pixels[byte_idx] & mask) != 0
    }

    /// Sets a single pixel with bounds clipping. Never panics on invalid coordinates.
    pub fn set_pixel(&mut self, x: i32, y: i32, ink: bool) {
        if x < 0 || y < 0 {
            return;
        }
        let (ux, uy) = (x as usize, y as usize);
        if ux >= EPAPER_WIDTH || uy >= EPAPER_HEIGHT {
            return;
        }
        let byte_idx = uy * ROW_BYTES + (ux >> 3);
        let mask = 1u8 << (7 - (ux & 7));
        let prev = (self.pixels[byte_idx] & mask) != 0;
        if ink {
            self.pixels[byte_idx] |= mask;
        } else {
            self.pixels[byte_idx] &= !mask;
        }
        if prev != ink {
            self.mark_dirty(DirtyRect::from_pixel(ux, uy));
        }
    }

    /// Draws a horizontal line starting at `(x, y)`.
    pub fn draw_hline(&mut self, x: i32, y: i32, len: i32, ink: bool) {
        if len <= 0 || y < 0 || y >= EPAPER_HEIGHT as i32 {
            return;
        }
        let x0 = x.max(0);
        let x1 = x.saturating_add(len).min(EPAPER_WIDTH as i32);
        if x1 <= x0 {
            return;
        }
        for px in x0..x1 {
            self.set_pixel(px, y, ink);
        }
    }

    /// Draws a vertical line starting at `(x, y)`.
    pub fn draw_vline(&mut self, x: i32, y: i32, len: i32, ink: bool) {
        if len <= 0 || x < 0 || x >= EPAPER_WIDTH as i32 {
            return;
        }
        let y0 = y.max(0);
        let y1 = y.saturating_add(len).min(EPAPER_HEIGHT as i32);
        if y1 <= y0 {
            return;
        }
        for py in y0..y1 {
            self.set_pixel(x, py, ink);
        }
    }

    /// Draws a line between two endpoints using Bresenham's integer algorithm.
    pub fn draw_line(&mut self, x0: i32, y0: i32, x1: i32, y1: i32, ink: bool) {
        let mut cx = x0;
        let mut cy = y0;
        let dx = i64::from(x1) - i64::from(x0);
        let dy = i64::from(y1) - i64::from(y0);
        let sx: i32 = if dx >= 0 { 1 } else { -1 };
        let sy: i32 = if dy >= 0 { 1 } else { -1 };
        let abs_dx = dx.abs();
        let abs_dy = -dy.abs();
        let mut err = abs_dx + abs_dy;
        // Hard iteration cap keeps arbitrary coordinates bounded.
        let mut remaining = abs_dx.saturating_add(-abs_dy).saturating_add(1).min(4096);
        while remaining > 0 {
            self.set_pixel(cx, cy, ink);
            if cx == x1 && cy == y1 {
                break;
            }
            let e2 = err.saturating_mul(2);
            if e2 >= abs_dy {
                err += abs_dy;
                cx = cx.saturating_add(sx);
            }
            if e2 <= abs_dx {
                err += abs_dx;
                cy = cy.saturating_add(sy);
            }
            remaining -= 1;
        }
    }

    /// Draws a filled rectangle clipped to display bounds.
    pub fn fill_rect(&mut self, x: i32, y: i32, w: i32, h: i32, ink: bool) {
        if w <= 0 || h <= 0 {
            return;
        }
        let x0 = x.max(0);
        let y0 = y.max(0);
        let x1 = x.saturating_add(w).min(EPAPER_WIDTH as i32);
        let y1 = y.saturating_add(h).min(EPAPER_HEIGHT as i32);
        if x1 <= x0 || y1 <= y0 {
            return;
        }
        for py in y0..y1 {
            for px in x0..x1 {
                self.set_pixel(px, py, ink);
            }
        }
    }

    /// Draws a 1px rectangle outline clipped to display bounds.
    pub fn stroke_rect(&mut self, x: i32, y: i32, w: i32, h: i32, ink: bool) {
        if w <= 0 || h <= 0 {
            return;
        }
        let x_end = x.saturating_add(w).saturating_sub(1);
        let y_end = y.saturating_add(h).saturating_sub(1);
        self.draw_hline(x, y, w, ink);
        self.draw_hline(x, y_end, w, ink);
        self.draw_vline(x, y, h, ink);
        self.draw_vline(x_end, y, h, ink);
    }

    /// Inverts all pixels inside a rectangle clipped to display bounds.
    pub fn invert_rect(&mut self, x: i32, y: i32, w: i32, h: i32) {
        if w <= 0 || h <= 0 {
            return;
        }
        let x0 = x.max(0);
        let y0 = y.max(0);
        let x1 = x.saturating_add(w).min(EPAPER_WIDTH as i32);
        let y1 = y.saturating_add(h).min(EPAPER_HEIGHT as i32);
        if x1 <= x0 || y1 <= y0 {
            return;
        }
        for py in y0..y1 {
            for px in x0..x1 {
                let current = self.get_pixel(px as usize, py as usize);
                self.set_pixel(px, py, !current);
            }
        }
    }

    /// Commits pending frame changes and selects the refresh waveform.
    ///
    /// Returns [`UpdateMode::FullClean`] on every [`FULL_REFRESH_INTERVAL`]th
    /// partial update to prevent e-paper ghosting and DC imbalance.
    pub fn commit_update(&mut self) -> UpdateMode {
        self.dirty = None;
        self.partial_count = self.partial_count.saturating_add(1);
        if self.partial_count >= FULL_REFRESH_INTERVAL {
            self.partial_count = 0;
            UpdateMode::FullClean
        } else {
            UpdateMode::Partial
        }
    }

    /// Forces a full anti-ghosting clear cycle and resets the partial counter.
    pub fn force_full_refresh(&mut self) -> UpdateMode {
        self.dirty = None;
        self.partial_count = 0;
        UpdateMode::FullClean
    }
}
