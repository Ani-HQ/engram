//! Zero-dependency pure-Rust QR code encoder (Byte mode, Versions 1–10, ECC-L)
//! with compact UTF-8 half-block terminal rendering (`▀`, `▄`, `█`, ` `).

use std::fmt;

/// Quiet zone width (in modules) on every side of the QR matrix (ISO 4-module spec).
pub const QUIET_ZONE: usize = 4;
/// Maximum supported QR version.
pub const MAX_VERSION: u8 = 10;

/// Errors returned by [`encode_qr`].
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum QrError {
    /// Payload exceeds Version 10 ECC-L Byte-mode capacity (271 bytes).
    PayloadTooLarge { len: usize, max: usize },
}

impl fmt::Display for QrError {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        match self {
            Self::PayloadTooLarge { len, max } => {
                write!(f, "QR payload too large ({len} bytes > {max} byte max)")
            }
        }
    }
}

impl std::error::Error for QrError {}

/// Rendered QR matrix (without quiet zone).
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct QrMatrix {
    pub version: u8,
    pub size: usize,
    /// Row-major modules (`true` = dark, `false` = light).
    pub modules: Vec<bool>,
}

impl QrMatrix {
    #[inline]
    pub fn get(&self, row: usize, col: usize) -> bool {
        self.modules[row * self.size + col]
    }

    /// Render the matrix with a [`QUIET_ZONE`]-module light border using
    /// UTF-8 half-block characters (`█`, `▀`, `▄`, ` `).
    pub fn render_utf8(&self) -> String {
        let padded = self.size + 2 * QUIET_ZONE;
        let is_dark = |r: usize, c: usize| -> bool {
            if r < QUIET_ZONE
                || c < QUIET_ZONE
                || r >= QUIET_ZONE + self.size
                || c >= QUIET_ZONE + self.size
            {
                false
            } else {
                self.get(r - QUIET_ZONE, c - QUIET_ZONE)
            }
        };

        let mut out = String::new();
        let mut r = 0;
        while r < padded {
            for c in 0..padded {
                let top = is_dark(r, c);
                let bot = if r + 1 < padded {
                    is_dark(r + 1, c)
                } else {
                    false
                };
                out.push(match (top, bot) {
                    (true, true) => '█',
                    (true, false) => '▀',
                    (false, true) => '▄',
                    (false, false) => ' ',
                });
            }
            if r + 2 < padded {
                out.push('\n');
            }
            r += 2;
        }
        out
    }
}

/// ISO/IEC 18004 ECC-L parameters for versions 1..=10.
struct VersionSpec {
    version: u8,
    data_codewords: usize,
    ec_per_block: usize,
    g1_blocks: usize,
    g1_data: usize,
    g2_blocks: usize,
    g2_data: usize,
    align_coords: &'static [usize],
}

const VERSIONS: [VersionSpec; 10] = [
    VersionSpec {
        version: 1,
        data_codewords: 19,
        ec_per_block: 7,
        g1_blocks: 1,
        g1_data: 19,
        g2_blocks: 0,
        g2_data: 0,
        align_coords: &[],
    },
    VersionSpec {
        version: 2,
        data_codewords: 34,
        ec_per_block: 10,
        g1_blocks: 1,
        g1_data: 34,
        g2_blocks: 0,
        g2_data: 0,
        align_coords: &[6, 18],
    },
    VersionSpec {
        version: 3,
        data_codewords: 55,
        ec_per_block: 15,
        g1_blocks: 1,
        g1_data: 55,
        g2_blocks: 0,
        g2_data: 0,
        align_coords: &[6, 22],
    },
    VersionSpec {
        version: 4,
        data_codewords: 80,
        ec_per_block: 20,
        g1_blocks: 1,
        g1_data: 80,
        g2_blocks: 0,
        g2_data: 0,
        align_coords: &[6, 26],
    },
    VersionSpec {
        version: 5,
        data_codewords: 108,
        ec_per_block: 26,
        g1_blocks: 1,
        g1_data: 108,
        g2_blocks: 0,
        g2_data: 0,
        align_coords: &[6, 30],
    },
    VersionSpec {
        version: 6,
        data_codewords: 136,
        ec_per_block: 18,
        g1_blocks: 2,
        g1_data: 68,
        g2_blocks: 0,
        g2_data: 0,
        align_coords: &[6, 34],
    },
    VersionSpec {
        version: 7,
        data_codewords: 156,
        ec_per_block: 20,
        g1_blocks: 2,
        g1_data: 78,
        g2_blocks: 0,
        g2_data: 0,
        align_coords: &[6, 22, 38],
    },
    VersionSpec {
        version: 8,
        data_codewords: 194,
        ec_per_block: 24,
        g1_blocks: 2,
        g1_data: 97,
        g2_blocks: 0,
        g2_data: 0,
        align_coords: &[6, 24, 42],
    },
    VersionSpec {
        version: 9,
        data_codewords: 232,
        ec_per_block: 30,
        g1_blocks: 2,
        g1_data: 116,
        g2_blocks: 0,
        g2_data: 0,
        align_coords: &[6, 26, 46],
    },
    VersionSpec {
        version: 10,
        data_codewords: 274,
        ec_per_block: 18,
        g1_blocks: 2,
        g1_data: 68,
        g2_blocks: 2,
        g2_data: 69,
        align_coords: &[6, 28, 50],
    },
];

/// Maximum Byte-mode payload length (in bytes) for a given version (ECC-L).
pub fn max_byte_capacity(version: u8) -> usize {
    let spec = &VERSIONS[(version - 1) as usize];
    let count_bits = if version <= 9 { 8 } else { 16 };
    let header_bits = 4 + count_bits;
    (spec.data_codewords * 8 - header_bits) / 8
}

/// Encode arbitrary bytes into a QR matrix (Byte mode, ECC-L, Versions 1–10).
pub fn encode_qr(data: &[u8]) -> Result<QrMatrix, QrError> {
    let spec = VERSIONS
        .iter()
        .find(|s| data.len() <= max_byte_capacity(s.version))
        .ok_or_else(|| QrError::PayloadTooLarge {
            len: data.len(),
            max: max_byte_capacity(MAX_VERSION),
        })?;

    let codewords = build_data_codewords(data, spec);
    let stream = interleave_with_ec(&codewords, spec);
    let size = 17 + 4 * usize::from(spec.version);

    let mut base = vec![false; size * size];
    let mut reserved = vec![false; size * size];

    place_finder(&mut base, &mut reserved, size, 0, 0);
    place_finder(&mut base, &mut reserved, size, 0, size - 7);
    place_finder(&mut base, &mut reserved, size, size - 7, 0);
    place_separators(&mut base, &mut reserved, size);
    place_alignment(&mut base, &mut reserved, size, spec.align_coords);
    place_timing(&mut base, &mut reserved, size);

    // Dark module at (4 * version + 9, 8).
    let dark_r = 4 * usize::from(spec.version) + 9;
    base[dark_r * size + 8] = true;
    reserved[dark_r * size + 8] = true;

    // Reserve format information strips.
    reserve_format(&mut reserved, size);

    // Place version information for versions >= 7.
    if spec.version >= 7 {
        place_version_info(&mut base, &mut reserved, size, spec.version);
    }

    // Place data + EC bits in standard zig-zag order.
    place_data(&mut base, &reserved, size, &stream);

    // Evaluate all 8 mask patterns and select the lowest-penalty matrix.
    let mut best_modules = Vec::new();
    let mut best_penalty = u32::MAX;
    for mask in 0..8u8 {
        let mut candidate = base.clone();
        for r in 0..size {
            for c in 0..size {
                if !reserved[r * size + c] && mask_bit(mask, r, c) {
                    candidate[r * size + c] = !candidate[r * size + c];
                }
            }
        }
        place_format_info(&mut candidate, size, mask);
        let penalty = compute_penalty(&candidate, size);
        if penalty < best_penalty {
            best_penalty = penalty;
            best_modules = candidate;
        }
    }

    Ok(QrMatrix {
        version: spec.version,
        size,
        modules: best_modules,
    })
}

/// Encode `payload` and render it as a compact UTF-8 half-block QR string.
pub fn render_qr_utf8(payload: &str) -> Result<String, QrError> {
    Ok(encode_qr(payload.as_bytes())?.render_utf8())
}

struct BitWriter {
    bits: Vec<bool>,
}

impl BitWriter {
    fn new() -> Self {
        Self { bits: Vec::new() }
    }

    fn push(&mut self, value: u32, count: usize) {
        for i in (0..count).rev() {
            self.bits.push(((value >> i) & 1) == 1);
        }
    }

    fn into_bytes(mut self, target_bytes: usize) -> Vec<u8> {
        let target_bits = target_bytes * 8;
        let term = target_bits.saturating_sub(self.bits.len()).min(4);
        self.bits.resize(self.bits.len() + term, false);
        while self.bits.len() % 8 != 0 {
            self.bits.push(false);
        }
        let mut out = Vec::with_capacity(target_bytes);
        for chunk in self.bits.chunks_exact(8) {
            let mut b = 0u8;
            for &bit in chunk {
                b = (b << 1) | u8::from(bit);
            }
            out.push(b);
        }
        let pads = [0xECu8, 0x11u8];
        let mut pad_idx = 0;
        while out.len() < target_bytes {
            out.push(pads[pad_idx % 2]);
            pad_idx += 1;
        }
        out
    }
}

fn build_data_codewords(data: &[u8], spec: &VersionSpec) -> Vec<u8> {
    let mut bw = BitWriter::new();
    // Byte mode indicator: 0100.
    bw.push(0b0100, 4);
    let count_bits = if spec.version <= 9 { 8 } else { 16 };
    bw.push(data.len() as u32, count_bits);
    for &b in data {
        bw.push(u32::from(b), 8);
    }
    bw.into_bytes(spec.data_codewords)
}

// --- GF(256) with primitive polynomial 0x11D ---

fn gf_mul(mut a: u8, mut b: u8) -> u8 {
    let mut p = 0u8;
    for _ in 0..8 {
        if (b & 1) != 0 {
            p ^= a;
        }
        let hi = (a & 0x80) != 0;
        a <<= 1;
        if hi {
            a ^= 0x1D;
        }
        b >>= 1;
    }
    p
}

fn gf_exp(power: usize) -> u8 {
    let mut val = 1u8;
    for _ in 0..(power % 255) {
        val = gf_mul(val, 2);
    }
    val
}

fn rs_generator(degree: usize) -> Vec<u8> {
    let mut poly = vec![1u8];
    for i in 0..degree {
        let root = gf_exp(i);
        let mut next = vec![0u8; poly.len() + 1];
        for (j, &coeff) in poly.iter().enumerate() {
            next[j] ^= coeff;
            next[j + 1] ^= gf_mul(coeff, root);
        }
        poly = next;
    }
    poly
}

fn rs_remainder(data: &[u8], ec_len: usize) -> Vec<u8> {
    let generator = rs_generator(ec_len);
    let mut rem = vec![0u8; ec_len];
    for &byte in data {
        let factor = byte ^ rem[0];
        rem.rotate_left(1);
        rem[ec_len - 1] = 0;
        for j in 0..ec_len {
            rem[j] ^= gf_mul(generator[j + 1], factor);
        }
    }
    rem
}

fn interleave_with_ec(codewords: &[u8], spec: &VersionSpec) -> Vec<u8> {
    let mut data_blocks: Vec<Vec<u8>> = Vec::with_capacity(spec.g1_blocks + spec.g2_blocks);
    let mut ec_blocks: Vec<Vec<u8>> = Vec::with_capacity(spec.g1_blocks + spec.g2_blocks);
    let mut offset = 0;

    for _ in 0..spec.g1_blocks {
        let blk = codewords[offset..offset + spec.g1_data].to_vec();
        ec_blocks.push(rs_remainder(&blk, spec.ec_per_block));
        data_blocks.push(blk);
        offset += spec.g1_data;
    }
    for _ in 0..spec.g2_blocks {
        let blk = codewords[offset..offset + spec.g2_data].to_vec();
        ec_blocks.push(rs_remainder(&blk, spec.ec_per_block));
        data_blocks.push(blk);
        offset += spec.g2_data;
    }

    let max_data_len = data_blocks.iter().map(Vec::len).max().unwrap_or(0);
    let mut out = Vec::with_capacity(codewords.len() + ec_blocks.len() * spec.ec_per_block);
    for i in 0..max_data_len {
        for blk in &data_blocks {
            if let Some(&b) = blk.get(i) {
                out.push(b);
            }
        }
    }
    for i in 0..spec.ec_per_block {
        for blk in &ec_blocks {
            out.push(blk[i]);
        }
    }
    out
}

// --- Matrix layout helpers ---

fn place_finder(base: &mut [bool], reserved: &mut [bool], size: usize, top: usize, left: usize) {
    for r in 0..7 {
        for c in 0..7 {
            let dark = r == 0 || r == 6 || c == 0 || c == 6 || ((2..=4).contains(&r) && (2..=4).contains(&c));
            let idx = (top + r) * size + (left + c);
            base[idx] = dark;
            reserved[idx] = true;
        }
    }
}

fn place_separators(base: &mut [bool], reserved: &mut [bool], size: usize) {
    let set = |b: &mut [bool], res: &mut [bool], r: usize, c: usize| {
        let idx = r * size + c;
        b[idx] = false;
        res[idx] = true;
    };
    for i in 0..8 {
        // Top-left
        set(base, reserved, 7, i);
        set(base, reserved, i, 7);
        // Top-right
        set(base, reserved, 7, size - 1 - i);
        set(base, reserved, i, size - 8);
        // Bottom-left
        set(base, reserved, size - 8, i);
        set(base, reserved, size - 1 - i, 7);
    }
}

fn place_alignment(base: &mut [bool], reserved: &mut [bool], size: usize, coords: &[usize]) {
    for &cr in coords {
        for &cc in coords {
            // Skip finder pattern corners.
            let overlaps_tl = cr <= 8 && cc <= 8;
            let overlaps_tr = cr <= 8 && cc >= size - 9;
            let overlaps_bl = cr >= size - 9 && cc <= 8;
            if overlaps_tl || overlaps_tr || overlaps_bl {
                continue;
            }
            for dr in 0..5 {
                for dc in 0..5 {
                    let r = cr - 2 + dr;
                    let c = cc - 2 + dc;
                    let dark = dr == 0 || dr == 4 || dc == 0 || dc == 4 || (dr == 2 && dc == 2);
                    let idx = r * size + c;
                    base[idx] = dark;
                    reserved[idx] = true;
                }
            }
        }
    }
}

fn place_timing(base: &mut [bool], reserved: &mut [bool], size: usize) {
    for i in 8..(size - 8) {
        let dark = i % 2 == 0;
        let h_idx = 6 * size + i;
        if !reserved[h_idx] {
            base[h_idx] = dark;
            reserved[h_idx] = true;
        }
        let v_idx = i * size + 6;
        if !reserved[v_idx] {
            base[v_idx] = dark;
            reserved[v_idx] = true;
        }
    }
}

fn reserve_format(reserved: &mut [bool], size: usize) {
    for i in 0..9 {
        if i != 6 {
            reserved[8 * size + i] = true;
            reserved[i * size + 8] = true;
        }
    }
    for i in 0..8 {
        reserved[8 * size + (size - 1 - i)] = true;
    }
    for i in 0..7 {
        reserved[(size - 1 - i) * size + 8] = true;
    }
}

fn bch_remainder(mut data: u32, generator: u32, gen_bits: usize) -> u32 {
    let shift = gen_bits - 1;
    data <<= shift;
    for i in (0..=18).rev() {
        if i >= shift && ((data >> i) & 1) == 1 {
            data ^= generator << (i - shift);
        }
    }
    data
}

fn format_bits_ecc_l(mask: u8) -> u16 {
    // ECC level L indicator = 0b01.
    let info = (0b01u32 << 3) | u32::from(mask & 7);
    let rem = bch_remainder(info, 0x537, 11);
    let raw = (info << 10) | rem;
    (raw ^ 0x5412) as u16
}

fn place_format_info(modules: &mut [bool], size: usize, mask: u8) {
    let bits = format_bits_ecc_l(mask);
    let bit = |idx: usize| -> bool { ((bits >> idx) & 1) == 1 };

    // Copy 1 around top-left finder.
    for i in 0..6 {
        modules[8 * size + i] = bit(14 - i);
    }
    modules[8 * size + 7] = bit(8);
    modules[8 * size + 8] = bit(7);
    modules[7 * size + 8] = bit(6);
    for i in 0..6 {
        modules[(5 - i) * size + 8] = bit(5 - i);
    }

    // Copy 2 along bottom-left (bits 14..8) and top-right (bits 7..0).
    for i in 0..7 {
        modules[(size - 1 - i) * size + 8] = bit(14 - i);
    }
    for i in 0..8 {
        modules[8 * size + (size - 8 + i)] = bit(7 - i);
    }
}

fn version_info_bits(version: u8) -> u32 {
    let v = u32::from(version);
    let rem = bch_remainder(v, 0x1F25, 13);
    (v << 12) | rem
}

fn place_version_info(base: &mut [bool], reserved: &mut [bool], size: usize, version: u8) {
    let bits = version_info_bits(version);
    for i in 0..18 {
        let dark = ((bits >> i) & 1) == 1;
        let a = i / 3;
        let b = size - 11 + (i % 3);
        // Bottom-left 3x6 block.
        base[b * size + a] = dark;
        reserved[b * size + a] = true;
        // Top-right 6x3 block.
        base[a * size + b] = dark;
        reserved[a * size + b] = true;
    }
}

fn place_data(base: &mut [bool], reserved: &[bool], size: usize, stream: &[u8]) {
    let total_bits = stream.len() * 8;
    let mut bit_idx = 0usize;
    let mut col = size as isize - 1;
    let mut going_up = true;

    while col > 0 {
        if col == 6 {
            col -= 1;
        }
        let rows: Vec<usize> = if going_up {
            (0..size).rev().collect()
        } else {
            (0..size).collect()
        };
        for r in rows {
            for dc in 0..2 {
                let c = (col - dc) as usize;
                let idx = r * size + c;
                if reserved[idx] {
                    continue;
                }
                if bit_idx < total_bits {
                    let byte = stream[bit_idx / 8];
                    let shift = 7 - (bit_idx % 8);
                    base[idx] = ((byte >> shift) & 1) == 1;
                    bit_idx += 1;
                }
            }
        }
        col -= 2;
        going_up = !going_up;
    }
}

fn mask_bit(mask: u8, r: usize, c: usize) -> bool {
    match mask {
        0 => (r + c) % 2 == 0,
        1 => r % 2 == 0,
        2 => c % 3 == 0,
        3 => (r + c) % 3 == 0,
        4 => ((r / 2) + (c / 3)) % 2 == 0,
        5 => ((r * c) % 2) + ((r * c) % 3) == 0,
        6 => (((r * c) % 2) + ((r * c) % 3)) % 2 == 0,
        7 => (((r + c) % 2) + ((r * c) % 3)) % 2 == 0,
        _ => false,
    }
}

fn compute_penalty(modules: &[bool], size: usize) -> u32 {
    let mut penalty = 0u32;

    // Rule 1: runs of 5+ identical modules in rows and columns.
    for r in 0..size {
        let mut run = 1u32;
        for c in 1..size {
            if modules[r * size + c] == modules[r * size + c - 1] {
                run += 1;
            } else {
                if run >= 5 {
                    penalty += 3 + (run - 5);
                }
                run = 1;
            }
        }
        if run >= 5 {
            penalty += 3 + (run - 5);
        }
    }
    for c in 0..size {
        let mut run = 1u32;
        for r in 1..size {
            if modules[r * size + c] == modules[(r - 1) * size + c] {
                run += 1;
            } else {
                if run >= 5 {
                    penalty += 3 + (run - 5);
                }
                run = 1;
            }
        }
        if run >= 5 {
            penalty += 3 + (run - 5);
        }
    }

    // Rule 2: 2x2 blocks of identical modules.
    for r in 0..(size - 1) {
        for c in 0..(size - 1) {
            let v = modules[r * size + c];
            if modules[r * size + c + 1] == v
                && modules[(r + 1) * size + c] == v
                && modules[(r + 1) * size + c + 1] == v
            {
                penalty += 3;
            }
        }
    }

    // Rule 3: finder-like 1:1:3:1:1 patterns bordered by 4 light modules.
    let pat_a = [true, false, true, true, true, false, true, false, false, false, false];
    let pat_b = [false, false, false, false, true, false, true, true, true, false, true];
    if size >= 11 {
        for r in 0..size {
            for c in 0..=(size - 11) {
                let slice = &modules[r * size + c..r * size + c + 11];
                if slice == pat_a || slice == pat_b {
                    penalty += 40;
                }
            }
        }
        for c in 0..size {
            for r in 0..=(size - 11) {
                let mut col_match_a = true;
                let mut col_match_b = true;
                for k in 0..11 {
                    let v = modules[(r + k) * size + c];
                    if v != pat_a[k] {
                        col_match_a = false;
                    }
                    if v != pat_b[k] {
                        col_match_b = false;
                    }
                }
                if col_match_a || col_match_b {
                    penalty += 40;
                }
            }
        }
    }

    // Rule 4: dark module percentage deviation from 50%.
    let dark = modules.iter().filter(|&&m| m).count() as f64;
    let total = (size * size) as f64;
    let pct = (dark * 100.0) / total;
    let k = ((pct - 50.0).abs() / 5.0).floor() as u32;
    penalty += k * 10;

    penalty
}

#[cfg(test)]
mod tests {
    use super::*;

    fn assert_finder_at(qr: &QrMatrix, top: usize, left: usize) {
        for r in 0..7 {
            for c in 0..7 {
                let expected = r == 0
                    || r == 6
                    || c == 0
                    || c == 6
                    || ((2..=4).contains(&r) && (2..=4).contains(&c));
                assert_eq!(
                    qr.get(top + r, left + c),
                    expected,
                    "finder mismatch at ({}, {}) for v{}",
                    top + r,
                    left + c,
                    qr.version
                );
            }
        }
    }

    #[test]
    fn finder_patterns_and_timing_match_spec() {
        let qr = encode_qr(b"edith://pair?code=abc123").unwrap();
        assert_finder_at(&qr, 0, 0);
        assert_finder_at(&qr, 0, qr.size - 7);
        assert_finder_at(&qr, qr.size - 7, 0);
        // Dark module
        assert!(qr.get(4 * usize::from(qr.version) + 9, 8));
        // Timing pattern alternates
        for i in 8..(qr.size - 8) {
            assert_eq!(qr.get(6, i), i % 2 == 0);
            assert_eq!(qr.get(i, 6), i % 2 == 0);
        }
    }

    #[test]
    fn quiet_zone_and_utf8_half_block_output() {
        let rendered = render_qr_utf8("edith://pair?code=deadbeef").unwrap();
        assert!(!rendered.is_empty());
        let lines: Vec<&str> = rendered.lines().collect();
        // Top row contains 2-module quiet zone -> only ' ' (top=0,bot=0).
        assert!(lines[0].chars().all(|c| c == ' '));
        // Every row has 2-module quiet zone on left and right.
        for line in &lines {
            let chars: Vec<char> = line.chars().collect();
            assert_eq!(chars[0], ' ');
            assert_eq!(chars[1], ' ');
            assert_eq!(chars[chars.len() - 1], ' ');
            assert_eq!(chars[chars.len() - 2], ' ');
            for ch in chars {
                assert!(matches!(ch, '█' | '▀' | '▄' | ' '));
            }
        }
        assert!(rendered.contains('▀') || rendered.contains('▄') || rendered.contains('█'));
    }

    #[test]
    fn version_selection_and_payload_bounds() {
        assert_eq!(encode_qr(b"hello").unwrap().version, 1);
        assert_eq!(encode_qr(&vec![b'a'; 17]).unwrap().version, 1);
        assert_eq!(encode_qr(&vec![b'a'; 18]).unwrap().version, 2);
        assert_eq!(encode_qr(&vec![b'a'; 32]).unwrap().version, 2);
        assert_eq!(encode_qr(&vec![b'a'; 33]).unwrap().version, 3);
        let max = max_byte_capacity(MAX_VERSION);
        assert_eq!(max, 271);
        let v10 = encode_qr(&vec![b'x'; max]).unwrap();
        assert_eq!(v10.version, 10);
        assert_eq!(v10.size, 57);
        assert_finder_at(&v10, 0, 0);
        assert_finder_at(&v10, 0, v10.size - 7);
        assert_finder_at(&v10, v10.size - 7, 0);

        let err = encode_qr(&vec![b'x'; max + 1]).unwrap_err();
        assert_eq!(
            err,
            QrError::PayloadTooLarge {
                len: max + 1,
                max
            }
        );
    }

    #[test]
    fn format_info_matches_iso_vector() {
        // Known ISO/IEC 18004 vector: ECC-L (01), mask 0 (000) -> 0x77C4.
        assert_eq!(format_bits_ecc_l(0), 0x77C4);
        // ECC-L (01), mask 2 (010) -> 0x7DAA.
        assert_eq!(format_bits_ecc_l(2), 0x7DAA);
        // Version 7 info vector from ISO/IEC 18004 Annex D: 0x07C94.
        assert_eq!(version_info_bits(7), 0x07C94);
    }
}
