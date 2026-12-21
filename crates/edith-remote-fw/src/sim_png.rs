//! Deterministic pure-Rust PNG encoder and ASCII preview for the `296x128`
//! e-paper simulator (zero external image dependencies).

use crate::framebuffer::{EPAPER_HEIGHT, EPAPER_WIDTH, Framebuffer};

/// Crisp off-white e-paper background (`#F4F3EE`).
pub const PAPER_RGB: [u8; 3] = [0xF4, 0xF3, 0xEE];
/// Dark e-paper ink (`#181A17`).
pub const INK_RGB: [u8; 3] = [0x18, 0x1A, 0x17];

const PNG_SIGNATURE: [u8; 8] = [137, 80, 78, 71, 13, 10, 26, 10];

/// Standard IEEE 802.3 CRC-32 used by PNG chunks.
fn crc32(data: &[u8]) -> u32 {
    let mut crc = 0xFFFF_FFFFu32;
    for &byte in data {
        crc ^= u32::from(byte);
        for _ in 0..8 {
            let mask = (crc & 1).wrapping_neg();
            crc = (crc >> 1) ^ (0xEDB8_8320 & mask);
        }
    }
    !crc
}

/// Adler-32 checksum required at the tail of a zlib stream.
fn adler32(data: &[u8]) -> u32 {
    const MOD_ADLER: u32 = 65_521;
    let mut a = 1u32;
    let mut b = 0u32;
    for &byte in data {
        a = (a + u32::from(byte)) % MOD_ADLER;
        b = (b + a) % MOD_ADLER;
    }
    (b << 16) | a
}

fn write_chunk(out: &mut Vec<u8>, chunk_type: &[u8; 4], data: &[u8]) {
    out.extend_from_slice(&(data.len() as u32).to_be_bytes());
    let crc_start = out.len();
    out.extend_from_slice(chunk_type);
    out.extend_from_slice(data);
    let crc = crc32(&out[crc_start..]);
    out.extend_from_slice(&crc.to_be_bytes());
}

/// Encodes `data` into a valid zlib stream using uncompressed DEFLATE blocks.
fn zlib_store(data: &[u8]) -> Vec<u8> {
    let mut out = Vec::with_capacity(data.len() + 32);
    // CMF=0x78 (DEFLATE, 32K window), FLG=0x01 (check bits valid, no dict).
    out.push(0x78);
    out.push(0x01);

    let max_block = 65_535usize;
    let mut offset = 0usize;
    loop {
        let end = (offset + max_block).min(data.len());
        let is_final = end == data.len();
        let len = (end - offset) as u16;
        let nlen = !len;
        out.push(if is_final { 0x01 } else { 0x00 });
        out.extend_from_slice(&len.to_le_bytes());
        out.extend_from_slice(&nlen.to_le_bytes());
        out.extend_from_slice(&data[offset..end]);
        offset = end;
        if is_final {
            break;
        }
    }

    out.extend_from_slice(&adler32(data).to_be_bytes());
    out
}

/// Encodes `fb` as a deterministic 24-bit RGB PNG with integer scaling (`1..=8`).
pub fn encode_png(fb: &Framebuffer, scale: u32) -> Vec<u8> {
    let s = scale.clamp(1, 8) as usize;
    let width = EPAPER_WIDTH * s;
    let height = EPAPER_HEIGHT * s;

    let stride = 1 + width * 3;
    let mut raw = Vec::with_capacity(stride * height);
    for y in 0..height {
        let sy = y / s;
        raw.push(0u8); // Filter type 0 (None).
        for x in 0..width {
            let sx = x / s;
            let rgb = if fb.get_pixel(sx, sy) {
                INK_RGB
            } else {
                PAPER_RGB
            };
            raw.extend_from_slice(&rgb);
        }
    }

    let idat = zlib_store(&raw);
    let mut png = Vec::with_capacity(idat.len() + 64);
    png.extend_from_slice(&PNG_SIGNATURE);

    let mut ihdr = [0u8; 13];
    ihdr[0..4].copy_from_slice(&(width as u32).to_be_bytes());
    ihdr[4..8].copy_from_slice(&(height as u32).to_be_bytes());
    ihdr[8] = 8; // Bit depth.
    ihdr[9] = 2; // Color type: truecolor RGB.
    ihdr[10] = 0; // Compression: DEFLATE.
    ihdr[11] = 0; // Filter: adaptive.
    ihdr[12] = 0; // Interlace: none.
    write_chunk(&mut png, b"IHDR", &ihdr);
    write_chunk(&mut png, b"IDAT", &idat);
    write_chunk(&mut png, b"IEND", &[]);
    png
}

/// Writes the PNG-encoded framebuffer directly to `path`.
pub fn write_png_file(
    fb: &Framebuffer,
    path: &std::path::Path,
    scale: u32,
) -> std::io::Result<()> {
    std::fs::write(path, encode_png(fb, scale))
}

/// Renders a compact ASCII/block preview of `fb` suitable for terminal inspection.
///
/// Uses `2x4` pixel sampling downsampled cleanly (`148x32` chars) or `2x2`
/// half-block rows (`148x64` chars); here we use `3x4` -> `99x32` ASCII density
/// so the full `296x128` screen fits comfortably in standard terminals.
pub fn render_ascii(fb: &Framebuffer) -> String {
    let mut out = String::new();
    let step_x = 3usize;
    let step_y = 4usize;

    let cols = EPAPER_WIDTH.div_ceil(step_x);
    out.push('+');
    for _ in 0..cols {
        out.push('-');
    }
    out.push_str("+\n");

    for by in (0..EPAPER_HEIGHT).step_by(step_y) {
        out.push('|');
        for bx in (0..EPAPER_WIDTH).step_by(step_x) {
            let mut ink = 0usize;
            let mut total = 0usize;
            for dy in 0..step_y {
                let y = by + dy;
                if y >= EPAPER_HEIGHT {
                    continue;
                }
                for dx in 0..step_x {
                    let x = bx + dx;
                    if x >= EPAPER_WIDTH {
                        continue;
                    }
                    total += 1;
                    if fb.get_pixel(x, y) {
                        ink += 1;
                    }
                }
            }
            let ratio = if total == 0 { 0 } else { (ink * 4) / total };
            let ch = match ratio {
                0 => ' ',
                1 => '.',
                2 => ':',
                3 => '=',
                _ => '#',
            };
            out.push(ch);
        }
        out.push_str("|\n");
    }

    out.push('+');
    for _ in 0..cols {
        out.push('-');
    }
    out.push_str("+\n");
    out
}
