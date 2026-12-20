use super::driver::KvmCapturedFrame;
use super::video::parse_jpeg_dimensions;
use super::{
    KvmError, KVM_ERROR_STREAMER_UNAVAILABLE, KVM_LIMIT_MAX_FPS, KVM_LIMIT_MAX_FRAME_BYTES,
};
use std::path::PathBuf;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex as StdMutex};
use std::time::{Duration, Instant};
use tokio::sync::{mpsc, watch};

pub const V4L2_FOURCC_MJPG: u32 = u32::from_le_bytes(*b"MJPG");
pub const V4L2_FOURCC_JPEG: u32 = u32::from_le_bytes(*b"JPEG");
pub const V4L2_FOURCC_NV12: u32 = u32::from_le_bytes(*b"NV12");
pub const V4L2_FOURCC_YUYV: u32 = u32::from_le_bytes(*b"YUYV");
pub const V4L2_FOURCC_H264: u32 = u32::from_le_bytes(*b"H264");

pub const V4L2_CAPTURE_DEFAULT_MAX_WIDTH: u32 = 1920;
pub const V4L2_CAPTURE_DEFAULT_MAX_HEIGHT: u32 = 1080;
pub const V4L2_CAPTURE_DEFAULT_FPS: u32 = 60;
const V4L2_CAPTURE_NBUFS: u32 = 3;
const V4L2_CAPTURE_POLL_TIMEOUT_MS: i32 = 100;
const V4L2_CAPTURE_RETRY_EMPTY_POLLS: usize = 30;
const V4L2_SNAPSHOT_CACHE_TTL: Duration = Duration::from_millis(1_500);

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum V4l2CapturePixelFormat {
    Mjpeg,
    Nv12,
    Yuyv,
    H264,
}

impl V4l2CapturePixelFormat {
    pub fn from_fourcc(fourcc: u32) -> Option<Self> {
        if fourcc == V4L2_FOURCC_MJPG || fourcc == V4L2_FOURCC_JPEG {
            Some(Self::Mjpeg)
        } else if fourcc == V4L2_FOURCC_NV12 {
            Some(Self::Nv12)
        } else if fourcc == V4L2_FOURCC_YUYV {
            Some(Self::Yuyv)
        } else if fourcc == V4L2_FOURCC_H264 {
            Some(Self::H264)
        } else {
            None
        }
    }

    pub fn fourcc(self) -> u32 {
        match self {
            Self::Mjpeg => V4L2_FOURCC_MJPG,
            Self::Nv12 => V4L2_FOURCC_NV12,
            Self::Yuyv => V4L2_FOURCC_YUYV,
            Self::H264 => V4L2_FOURCC_H264,
        }
    }

    pub fn priority(self) -> u8 {
        match self {
            // Strongly prefer MJPG first: avoids 1080p YUYV vmalloc OOM on 32-bit SBCs
            // and overcomes USB 2.0 5fps uncompressed bandwidth limits.
            Self::Mjpeg => 0,
            Self::Nv12 => 1,
            Self::Yuyv => 2,
            Self::H264 => 3,
        }
    }
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct V4l2CaptureDeviceInfo {
    pub path: PathBuf,
    pub card: String,
    pub driver: String,
    pub chosen_format: V4l2CapturePixelFormat,
    pub chosen_fourcc: u32,
    pub width: u32,
    pub height: u32,
    pub supports_mjpeg: bool,
    pub supports_h264: bool,
}

/// Selects the highest-priority supported capture format from a V4L2 device's `VIDIOC_ENUM_FMT`
/// list, returning `(pixel_format, raw_fourcc)` (preserving `JPEG` vs `MJPG` fourcc if only `JPEG`
/// is advertised).
pub fn select_preferred_capture_format(fourccs: &[u32]) -> Option<(V4l2CapturePixelFormat, u32)> {
    let mut best: Option<(V4l2CapturePixelFormat, u32)> = None;
    for &fourcc in fourccs {
        let Some(fmt) = V4l2CapturePixelFormat::from_fourcc(fourcc) else {
            continue;
        };
        let replace = match best {
            None => true,
            Some((prev_fmt, prev_fourcc)) => {
                fmt.priority() < prev_fmt.priority()
                    || (fmt == prev_fmt
                        && fmt == V4l2CapturePixelFormat::Mjpeg
                        && prev_fourcc != V4L2_FOURCC_MJPG
                        && fourcc == V4L2_FOURCC_MJPG)
            }
        };
        if replace {
            best = Some((fmt, fourcc));
        }
    }
    best
}

/// Picks the largest capture resolution up to `max_w x max_h` (preferring `16:9` / `1920x1080`
/// on area ties), or falls back to the smallest resolution above `max_w x max_h` if none fit.
pub fn select_best_capture_dimensions(
    sizes: &[(u32, u32)],
    max_w: u32,
    max_h: u32,
) -> Option<(u32, u32)> {
    let valid: Vec<(u32, u32)> = sizes
        .iter()
        .copied()
        .filter(|&(w, h)| w >= 64 && h >= 64)
        .collect();
    if valid.is_empty() {
        return None;
    }
    if let Some(exact) = valid.iter().copied().find(|&(w, h)| w == 1920 && h == 1080) {
        if 1920 <= max_w && 1080 <= max_h {
            return Some(exact);
        }
    }
    let within = valid
        .iter()
        .copied()
        .filter(|&(w, h)| w <= max_w && h <= max_h)
        .max_by_key(|&(w, h)| {
            let area = u64::from(w) * u64::from(h);
            let aspect_16_9 = u8::from(w * 9 == h * 16);
            (area, aspect_16_9, w)
        });
    if within.is_some() {
        return within;
    }
    valid
        .iter()
        .copied()
        .min_by_key(|&(w, h)| (u64::from(w) * u64::from(h), w))
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum CaptureFrameInterval {
    Discrete {
        numerator: u32,
        denominator: u32,
    },
    Range {
        min_numerator: u32,
        min_denominator: u32,
        max_numerator: u32,
        max_denominator: u32,
    },
}

/// Picks the `(numerator, denominator)` `timeperframe` yielding the highest supported capture
/// FPS `<= max_fps`, or `None` if no valid interval fits (caller falls back to
/// `(1, V4L2_CAPTURE_DEFAULT_FPS)`).
pub fn select_best_capture_timeperframe(
    intervals: &[CaptureFrameInterval],
    max_fps: u32,
) -> Option<(u32, u32)> {
    let max_fps = max_fps.max(1);
    let mut best: Option<(u32, u32)> = None;
    let consider = |best: &mut Option<(u32, u32)>, num: u32, den: u32| {
        if num == 0 || den == 0 {
            return;
        }
        // Require fps = den / num <= max_fps
        if u128::from(den) > u128::from(max_fps) * u128::from(num) {
            return;
        }
        let replace = match *best {
            None => true,
            Some((bnum, bden)) => {
                u128::from(den) * u128::from(bnum) > u128::from(bden) * u128::from(num)
            }
        };
        if replace {
            *best = Some((num, den));
        }
    };

    for interval in intervals {
        match *interval {
            CaptureFrameInterval::Discrete {
                numerator,
                denominator,
            } => {
                consider(&mut best, numerator, denominator);
            }
            CaptureFrameInterval::Range {
                min_numerator,
                min_denominator,
                max_numerator,
                max_denominator,
            } => {
                if min_numerator == 0
                    || min_denominator == 0
                    || max_numerator == 0
                    || max_denominator == 0
                {
                    continue;
                }
                // V4L2 semantics: min is shortest interval (highest FPS), max is longest (lowest FPS).
                if u128::from(min_denominator) <= u128::from(max_fps) * u128::from(min_numerator) {
                    consider(&mut best, min_numerator, min_denominator);
                } else if u128::from(max_denominator)
                    <= u128::from(max_fps) * u128::from(max_numerator)
                {
                    consider(&mut best, 1, max_fps);
                }
            }
        }
    }
    best
}

// Standard MJPEG baseline Huffman tables (ITU-T.81 Annex K) injected when UVC webcams omit DHT.
const MJPEG_STANDARD_DHT_PAYLOAD: &[u8] = &[
    // Luma DC (class=0, id=0)
    0x00, 0x00, 0x01, 0x05, 0x01, 0x01, 0x01, 0x01, 0x01, 0x01, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00,
    0x00, 0x00, 0x01, 0x02, 0x03, 0x04, 0x05, 0x06, 0x07, 0x08, 0x09, 0x0a, 0x0b,
    // Chroma DC (class=0, id=1)
    0x01, 0x00, 0x03, 0x01, 0x01, 0x01, 0x01, 0x01, 0x01, 0x01, 0x01, 0x01, 0x00, 0x00, 0x00, 0x00,
    0x00, 0x00, 0x01, 0x02, 0x03, 0x04, 0x05, 0x06, 0x07, 0x08, 0x09, 0x0a, 0x0b,
    // Luma AC (class=1, id=0)
    0x10, 0x00, 0x02, 0x01, 0x03, 0x03, 0x02, 0x04, 0x03, 0x05, 0x05, 0x04, 0x04, 0x00, 0x00, 0x01,
    0x7d, 0x01, 0x02, 0x03, 0x00, 0x04, 0x11, 0x05, 0x12, 0x21, 0x31, 0x41, 0x06, 0x13, 0x51, 0x61,
    0x07, 0x22, 0x71, 0x14, 0x32, 0x81, 0x91, 0xa1, 0x08, 0x23, 0x42, 0xb1, 0xc1, 0x15, 0x52, 0xd1,
    0xf0, 0x24, 0x33, 0x62, 0x72, 0x82, 0x09, 0x0a, 0x16, 0x17, 0x18, 0x19, 0x1a, 0x25, 0x26, 0x27,
    0x28, 0x29, 0x2a, 0x34, 0x35, 0x36, 0x37, 0x38, 0x39, 0x3a, 0x43, 0x44, 0x45, 0x46, 0x47, 0x48,
    0x49, 0x4a, 0x53, 0x54, 0x55, 0x56, 0x57, 0x58, 0x59, 0x5a, 0x63, 0x64, 0x65, 0x66, 0x67, 0x68,
    0x69, 0x6a, 0x73, 0x74, 0x75, 0x76, 0x77, 0x78, 0x79, 0x7a, 0x83, 0x84, 0x85, 0x86, 0x87, 0x88,
    0x89, 0x8a, 0x92, 0x93, 0x94, 0x95, 0x96, 0x97, 0x98, 0x99, 0x9a, 0xa2, 0xa3, 0xa4, 0xa5, 0xa6,
    0xa7, 0xa8, 0xa9, 0xaa, 0xb2, 0xb3, 0xb4, 0xb5, 0xb6, 0xb7, 0xb8, 0xb9, 0xba, 0xc2, 0xc3, 0xc4,
    0xc5, 0xc6, 0xc7, 0xc8, 0xc9, 0xca, 0xd2, 0xd3, 0xd4, 0xd5, 0xd6, 0xd7, 0xd8, 0xd9, 0xda, 0xe1,
    0xe2, 0xe3, 0xe4, 0xe5, 0xe6, 0xe7, 0xe8, 0xe9, 0xea, 0xf1, 0xf2, 0xf3, 0xf4, 0xf5, 0xf6, 0xf7,
    0xf8, 0xf9, 0xfa,
    // Chroma AC (class=1, id=1)
    0x11, 0x00, 0x02, 0x01, 0x02, 0x04, 0x04, 0x03, 0x04, 0x07, 0x05, 0x04, 0x04, 0x00, 0x01, 0x02,
    0x77, 0x00, 0x01, 0x02, 0x03, 0x11, 0x04, 0x05, 0x21, 0x31, 0x06, 0x12, 0x41, 0x51, 0x07, 0x61,
    0x71, 0x13, 0x22, 0x32, 0x81, 0x08, 0x14, 0x42, 0x91, 0xa1, 0xb1, 0xc1, 0x09, 0x23, 0x33, 0x52,
    0xf0, 0x15, 0x62, 0x72, 0xd1, 0x0a, 0x16, 0x24, 0x34, 0xe1, 0x25, 0xf1, 0x17, 0x18, 0x19, 0x1a,
    0x26, 0x27, 0x28, 0x29, 0x2a, 0x35, 0x36, 0x37, 0x38, 0x39, 0x3a, 0x43, 0x44, 0x45, 0x46, 0x47,
    0x48, 0x49, 0x4a, 0x53, 0x54, 0x55, 0x56, 0x57, 0x58, 0x59, 0x5a, 0x63, 0x64, 0x65, 0x66, 0x67,
    0x68, 0x69, 0x6a, 0x73, 0x74, 0x75, 0x76, 0x77, 0x78, 0x79, 0x7a, 0x82, 0x83, 0x84, 0x85, 0x86,
    0x87, 0x88, 0x89, 0x8a, 0x92, 0x93, 0x94, 0x95, 0x96, 0x97, 0x98, 0x99, 0x9a, 0xa2, 0xa3, 0xa4,
    0xa5, 0xa6, 0xa7, 0xa8, 0xa9, 0xaa, 0xb2, 0xb3, 0xb4, 0xb5, 0xb6, 0xb7, 0xb8, 0xb9, 0xba, 0xc2,
    0xc3, 0xc4, 0xc5, 0xc6, 0xc7, 0xc8, 0xc9, 0xca, 0xd2, 0xd3, 0xd4, 0xd5, 0xd6, 0xd7, 0xd8, 0xd9,
    0xda, 0xe2, 0xe3, 0xe4, 0xe5, 0xe6, 0xe7, 0xe8, 0xe9, 0xea, 0xf2, 0xf3, 0xf4, 0xf5, 0xf6, 0xf7,
    0xf8, 0xf9, 0xfa,
];

/// Ensures an MJPG capture frame carries standard JPEG DHT tables before SOS (`FF DA`).
/// Valid JPEGs that already include `FF C4` (DHT) are returned zero-extra-work as `raw.to_vec()`.
pub fn ensure_jpeg_dht(raw: &[u8]) -> Option<Vec<u8>> {
    if raw.len() < 4 || raw[0] != 0xFF || raw[1] != 0xD8 {
        return None;
    }
    let mut i = 2usize;
    let mut has_dht = false;
    let mut sos_offset: Option<usize> = None;
    while i + 1 < raw.len() {
        if raw[i] != 0xFF {
            i += 1;
            continue;
        }
        while i < raw.len() && raw[i] == 0xFF {
            i += 1;
        }
        if i >= raw.len() {
            break;
        }
        let marker = raw[i];
        i += 1;
        if marker == 0x00 || (0xD0..=0xD9).contains(&marker) {
            if marker == 0xD9 {
                break;
            }
            continue;
        }
        if marker == 0xC4 {
            has_dht = true;
            break;
        }
        if marker == 0xDA {
            sos_offset = Some(i - 2);
            break;
        }
        if i + 2 > raw.len() {
            break;
        }
        let seg_len = u16::from_be_bytes([raw[i], raw[i + 1]]) as usize;
        if seg_len < 2 || i + seg_len > raw.len() {
            break;
        }
        i += seg_len;
    }

    if has_dht {
        return Some(raw.to_vec());
    }
    let sos = sos_offset?;
    let dht_len = (MJPEG_STANDARD_DHT_PAYLOAD.len() + 2) as u16;
    let mut out = Vec::with_capacity(raw.len() + 4 + MJPEG_STANDARD_DHT_PAYLOAD.len());
    out.extend_from_slice(&raw[..sos]);
    out.push(0xFF);
    out.push(0xC4);
    out.extend_from_slice(&dht_len.to_be_bytes());
    out.extend_from_slice(MJPEG_STANDARD_DHT_PAYLOAD);
    out.extend_from_slice(&raw[sos..]);
    Some(out)
}

// ============================================================================
// Pure-Rust Baseline JFIF 4:2:0 JPEG Encoder (for YUYV / NV12 fallback capture)
// ============================================================================

const ZIGZAG: [usize; 64] = [
    0, 1, 8, 16, 9, 2, 3, 10, 17, 24, 32, 25, 18, 11, 4, 5, 12, 19, 26, 33, 40, 48, 41, 34, 27,
    20, 13, 6, 7, 14, 21, 28, 35, 42, 49, 56, 57, 50, 43, 36, 29, 22, 15, 23, 30, 37, 44, 51, 58,
    59, 52, 45, 38, 31, 39, 46, 53, 60, 61, 54, 47, 55, 62, 63,
];

// ITU-T.81 Table K.1 / K.2 scaled for good quality (~85)
const Q_LUMA: [i32; 64] = [
    8, 6, 5, 8, 12, 20, 26, 31, 6, 6, 7, 10, 13, 29, 30, 28, 7, 7, 8, 12, 20, 29, 35, 28, 7, 9,
    11, 15, 26, 44, 40, 31, 9, 11, 19, 28, 34, 55, 52, 39, 12, 18, 28, 32, 41, 52, 57, 46, 25, 32,
    39, 44, 52, 61, 60, 51, 36, 46, 48, 49, 56, 50, 52, 50,
];

const Q_CHROMA: [i32; 64] = [
    9, 9, 12, 24, 50, 50, 50, 50, 9, 11, 13, 33, 50, 50, 50, 50, 12, 13, 28, 50, 50, 50, 50, 50,
    24, 33, 50, 50, 50, 50, 50, 50, 50, 50, 50, 50, 50, 50, 50, 50, 50, 50, 50, 50, 50, 50, 50, 50,
    50, 50, 50, 50, 50, 50, 50, 50, 50, 50, 50, 50, 50, 50, 50, 50,
];

struct HuffCode {
    code: u16,
    len: u8,
}

fn build_huff_table(bits: &[u8; 16], vals: &[u8]) -> [HuffCode; 256] {
    let mut table = [const { HuffCode { code: 0, len: 0 } }; 256];
    let mut code = 0u16;
    let mut idx = 0usize;
    for (len_idx, &count) in bits.iter().enumerate() {
        let bit_len = (len_idx + 1) as u8;
        for _ in 0..count {
            if idx < vals.len() {
                table[vals[idx] as usize] = HuffCode { code, len: bit_len };
                idx += 1;
            }
            code += 1;
        }
        code <<= 1;
    }
    table
}

struct BitWriter {
    buf: Vec<u8>,
    acc: u32,
    bits: u8,
}

impl BitWriter {
    fn new(cap: usize) -> Self {
        Self {
            buf: Vec::with_capacity(cap),
            acc: 0,
            bits: 0,
        }
    }

    #[inline]
    fn write_bits(&mut self, val: u16, len: u8) {
        self.acc = (self.acc << len) | u32::from(val & ((1u32 << len) as u16 - 1));
        self.bits += len;
        while self.bits >= 8 {
            self.bits -= 8;
            let byte = ((self.acc >> self.bits) & 0xFF) as u8;
            self.buf.push(byte);
            if byte == 0xFF {
                self.buf.push(0x00);
            }
        }
    }

    fn flush(&mut self) {
        if self.bits > 0 {
            let pad = 8 - self.bits;
            self.write_bits((1u16 << pad) - 1, pad);
        }
    }
}

#[inline]
fn bit_category(v: i32) -> (u8, u16) {
    let abs = v.unsigned_abs();
    if abs == 0 {
        return (0, 0);
    }
    let cat = (32 - abs.leading_zeros()) as u8;
    let bits = if v > 0 {
        abs as u16
    } else {
        ((1i32 << cat) - 1 + v) as u16
    };
    (cat, bits)
}

fn dct_basis() -> &'static [[f32; 8]; 8] {
    static BASIS: std::sync::OnceLock<[[f32; 8]; 8]> = std::sync::OnceLock::new();
    BASIS.get_or_init(|| {
        let mut out = [[0.0f32; 8]; 8];
        let inv_sqrt2 = std::f32::consts::FRAC_1_SQRT_2;
        for u in 0..8 {
            let cu = if u == 0 { inv_sqrt2 } else { 1.0 };
            for x in 0..8 {
                let angle = ((2 * x + 1) as f32 * u as f32 * std::f32::consts::PI) / 16.0;
                out[u][x] = 0.5 * cu * angle.cos();
            }
        }
        out
    })
}

fn encode_8x8_block(
    bw: &mut BitWriter,
    block: &[f32; 64],
    qtable: &[i32; 64],
    dc_table: &[HuffCode; 256],
    ac_table: &[HuffCode; 256],
    prev_dc: &mut i32,
) {
    let basis = dct_basis();
    let mut tmp = [0.0f32; 64];
    for r in 0..8 {
        let row = &block[r * 8..r * 8 + 8];
        for u in 0..8 {
            let bu = &basis[u];
            tmp[r * 8 + u] = row[0] * bu[0]
                + row[1] * bu[1]
                + row[2] * bu[2]
                + row[3] * bu[3]
                + row[4] * bu[4]
                + row[5] * bu[5]
                + row[6] * bu[6]
                + row[7] * bu[7];
        }
    }
    let mut zz = [0i32; 64];
    for v in 0..8 {
        let bv = &basis[v];
        for u in 0..8 {
            let sum = tmp[u] * bv[0]
                + tmp[8 + u] * bv[1]
                + tmp[16 + u] * bv[2]
                + tmp[24 + u] * bv[3]
                + tmp[32 + u] * bv[4]
                + tmp[40 + u] * bv[5]
                + tmp[48 + u] * bv[6]
                + tmp[56 + u] * bv[7];
            let idx = v * 8 + u;
            zz[idx] = (sum / qtable[idx] as f32).round() as i32;
        }
    }

    let diff = zz[0] - *prev_dc;
    *prev_dc = zz[0];
    let (cat, bits) = bit_category(diff);
    let hc = &dc_table[cat as usize];
    bw.write_bits(hc.code, hc.len);
    if cat > 0 {
        bw.write_bits(bits, cat);
    }

    let mut zero_run = 0u8;
    for k in 1..64 {
        let val = zz[ZIGZAG[k]];
        if val == 0 {
            zero_run += 1;
        } else {
            while zero_run >= 16 {
                let zrl = &ac_table[0xF0];
                bw.write_bits(zrl.code, zrl.len);
                zero_run -= 16;
            }
            let (cat, bits) = bit_category(val);
            let sym = ((zero_run << 4) | cat) as usize;
            let hac = &ac_table[sym];
            bw.write_bits(hac.code, hac.len);
            bw.write_bits(bits, cat);
            zero_run = 0;
        }
    }
    if zero_run > 0 {
        let eob = &ac_table[0x00];
        bw.write_bits(eob.code, eob.len);
    }
}

fn encode_planar_yuv420_to_jpeg(
    width: usize,
    height: usize,
    y_plane: &[u8],
    cb_plane: &[u8],
    cr_plane: &[u8],
) -> Vec<u8> {
    let cw = width.div_ceil(2);
    let ch = height.div_ceil(2);

    let mut bw = BitWriter::new((width * height) / 4 + 1024);
    // SOI
    bw.buf.extend_from_slice(&[0xFF, 0xD8]);
    // APP0 JFIF
    bw.buf.extend_from_slice(&[
        0xFF, 0xE0, 0x00, 0x10, b'J', b'F', b'I', b'F', 0x00, 0x01, 0x01, 0x00, 0x00, 0x01, 0x00,
        0x01, 0x00, 0x00,
    ]);
    // DQT Luma (id=0) + Chroma (id=1)
    bw.buf.extend_from_slice(&[0xFF, 0xDB, 0x00, 67, 0x00]);
    for &idx in &ZIGZAG {
        bw.buf.push(Q_LUMA[idx] as u8);
    }
    bw.buf.extend_from_slice(&[0xFF, 0xDB, 0x00, 67, 0x01]);
    for &idx in &ZIGZAG {
        bw.buf.push(Q_CHROMA[idx] as u8);
    }
    // SOF0 (4:2:0 YCbCr)
    bw.buf.extend_from_slice(&[0xFF, 0xC0, 0x00, 17, 0x08]);
    bw.buf.extend_from_slice(&(height as u16).to_be_bytes());
    bw.buf.extend_from_slice(&(width as u16).to_be_bytes());
    bw.buf.extend_from_slice(&[
        3, // components
        1, 0x22, 0, // Y: 2x2 sampling, Q0
        2, 0x11, 1, // Cb: 1x1 sampling, Q1
        3, 0x11, 1, // Cr: 1x1 sampling, Q1
    ]);
    // DHT
    let dht_len = (MJPEG_STANDARD_DHT_PAYLOAD.len() + 2) as u16;
    bw.buf.push(0xFF);
    bw.buf.push(0xC4);
    bw.buf.extend_from_slice(&dht_len.to_be_bytes());
    bw.buf.extend_from_slice(MJPEG_STANDARD_DHT_PAYLOAD);
    // SOS
    bw.buf.extend_from_slice(&[
        0xFF, 0xDA, 0x00, 12, 3, 1, 0x00, 2, 0x11, 3, 0x11, 0x00, 0x3F, 0x00,
    ]);

    let dc_luma = build_huff_table(
        MJPEG_STANDARD_DHT_PAYLOAD[1..17].try_into().unwrap(),
        &MJPEG_STANDARD_DHT_PAYLOAD[17..29],
    );
    let dc_chroma = build_huff_table(
        MJPEG_STANDARD_DHT_PAYLOAD[30..46].try_into().unwrap(),
        &MJPEG_STANDARD_DHT_PAYLOAD[46..58],
    );
    let ac_luma = build_huff_table(
        MJPEG_STANDARD_DHT_PAYLOAD[59..75].try_into().unwrap(),
        &MJPEG_STANDARD_DHT_PAYLOAD[75..237],
    );
    let ac_chroma = build_huff_table(
        MJPEG_STANDARD_DHT_PAYLOAD[238..254].try_into().unwrap(),
        &MJPEG_STANDARD_DHT_PAYLOAD[254..416],
    );

    let mut prev_dc_y = 0i32;
    let mut prev_dc_cb = 0i32;
    let mut prev_dc_cr = 0i32;
    let mut blk = [0.0f32; 64];

    for mcu_y in (0..height).step_by(16) {
        for mcu_x in (0..width).step_by(16) {
            // 4 Y blocks (top-left, top-right, bottom-left, bottom-right)
            for by in 0..2 {
                for bx in 0..2 {
                    let base_y = mcu_y + by * 8;
                    let base_x = mcu_x + bx * 8;
                    for dy in 0..8 {
                        let sy = (base_y + dy).min(height - 1);
                        let row_off = sy * width;
                        for dx in 0..8 {
                            let sx = (base_x + dx).min(width - 1);
                            blk[dy * 8 + dx] = f32::from(y_plane[row_off + sx]) - 128.0;
                        }
                    }
                    encode_8x8_block(
                        &mut bw,
                        &blk,
                        &Q_LUMA,
                        &dc_luma,
                        &ac_luma,
                        &mut prev_dc_y,
                    );
                }
            }
            // Cb 8x8 block
            let c_base_y = mcu_y / 2;
            let c_base_x = mcu_x / 2;
            for dy in 0..8 {
                let sy = (c_base_y + dy).min(ch - 1);
                let row_off = sy * cw;
                for dx in 0..8 {
                    let sx = (c_base_x + dx).min(cw - 1);
                    blk[dy * 8 + dx] = f32::from(cb_plane[row_off + sx]) - 128.0;
                }
            }
            encode_8x8_block(
                &mut bw,
                &blk,
                &Q_CHROMA,
                &dc_chroma,
                &ac_chroma,
                &mut prev_dc_cb,
            );
            // Cr 8x8 block
            for dy in 0..8 {
                let sy = (c_base_y + dy).min(ch - 1);
                let row_off = sy * cw;
                for dx in 0..8 {
                    let sx = (c_base_x + dx).min(cw - 1);
                    blk[dy * 8 + dx] = f32::from(cr_plane[row_off + sx]) - 128.0;
                }
            }
            encode_8x8_block(
                &mut bw,
                &blk,
                &Q_CHROMA,
                &dc_chroma,
                &ac_chroma,
                &mut prev_dc_cr,
            );
        }
    }

    bw.flush();
    bw.buf.extend_from_slice(&[0xFF, 0xD9]);
    bw.buf
}

pub fn encode_nv12_to_jpeg(
    raw: &[u8],
    width: u32,
    height: u32,
    bytes_per_line: u32,
) -> Result<Vec<u8>, String> {
    let w = width as usize;
    let h = height as usize;
    if w < 2 || h < 2 {
        return Err("NV12 dimensions too small".to_string());
    }
    let stride = (bytes_per_line as usize).max(w);
    let y_end = stride * h;
    let ch = h.div_ceil(2);
    let cw = w.div_ceil(2);
    let needed = y_end + stride * ch;
    if raw.len() < needed {
        return Err(format!("NV12 frame truncated: {} < {}", raw.len(), needed));
    }
    let mut y_plane = Vec::with_capacity(w * h);
    for row in 0..h {
        let start = row * stride;
        y_plane.extend_from_slice(&raw[start..start + w]);
    }
    let mut cb_plane = Vec::with_capacity(cw * ch);
    let mut cr_plane = Vec::with_capacity(cw * ch);
    for crow in 0..ch {
        let start = y_end + crow * stride;
        for ccol in 0..cw {
            let idx = start + ccol * 2;
            cb_plane.push(raw[idx]);
            cr_plane.push(raw.get(idx + 1).copied().unwrap_or(128));
        }
    }
    Ok(encode_planar_yuv420_to_jpeg(
        w,
        h,
        &y_plane,
        &cb_plane,
        &cr_plane,
    ))
}

pub fn encode_yuyv_to_jpeg(
    raw: &[u8],
    width: u32,
    height: u32,
    bytes_per_line: u32,
) -> Result<Vec<u8>, String> {
    let w = width as usize;
    let h = height as usize;
    if w < 2 || h < 2 {
        return Err("YUYV dimensions too small".to_string());
    }
    let stride = (bytes_per_line as usize).max(w * 2);
    let needed = stride * h;
    if raw.len() < needed {
        return Err(format!("YUYV frame truncated: {} < {}", raw.len(), needed));
    }
    let cw = w.div_ceil(2);
    let ch = h.div_ceil(2);
    let mut y_plane = Vec::with_capacity(w * h);
    let mut cb_plane = vec![128u8; cw * ch];
    let mut cr_plane = vec![128u8; cw * ch];
    for row in 0..h {
        let row_start = row * stride;
        let is_even = (row & 1) == 0;
        let crow_off = (row / 2) * cw;
        for ccol in 0..cw {
            let px = row_start + ccol * 4;
            let y0 = raw[px];
            let u = raw[px + 1];
            let y1 = raw.get(px + 2).copied().unwrap_or(y0);
            let v = raw.get(px + 3).copied().unwrap_or(128);
            y_plane.push(y0);
            if ccol * 2 + 1 < w {
                y_plane.push(y1);
            }
            if is_even {
                cb_plane[crow_off + ccol] = u;
                cr_plane[crow_off + ccol] = v;
            } else {
                cb_plane[crow_off + ccol] =
                    ((u16::from(cb_plane[crow_off + ccol]) + u16::from(u)) / 2) as u8;
                cr_plane[crow_off + ccol] =
                    ((u16::from(cr_plane[crow_off + ccol]) + u16::from(v)) / 2) as u8;
            }
        }
    }
    Ok(encode_planar_yuv420_to_jpeg(
        w,
        h,
        &y_plane,
        &cb_plane,
        &cr_plane,
    ))
}

fn convert_captured_payload_to_jpeg(
    fmt: V4l2CapturePixelFormat,
    raw: &[u8],
    width: u32,
    height: u32,
    bytes_per_line: u32,
) -> Result<KvmCapturedFrame, KvmError> {
    let jpeg_bytes = match fmt {
        V4l2CapturePixelFormat::Mjpeg => ensure_jpeg_dht(raw).ok_or_else(|| {
            KvmError::new(
                KVM_ERROR_STREAMER_UNAVAILABLE,
                "Captured MJPG payload missing valid JPEG markers",
            )
        })?,
        V4l2CapturePixelFormat::Nv12 => {
            encode_nv12_to_jpeg(raw, width, height, bytes_per_line).map_err(|e| {
                KvmError::new(KVM_ERROR_STREAMER_UNAVAILABLE, format!("NV12 capture encode error: {e}"))
            })?
        }
        V4l2CapturePixelFormat::Yuyv => {
            encode_yuyv_to_jpeg(raw, width, height, bytes_per_line).map_err(|e| {
                KvmError::new(KVM_ERROR_STREAMER_UNAVAILABLE, format!("YUYV capture encode error: {e}"))
            })?
        }
        V4l2CapturePixelFormat::H264 => {
            return Err(KvmError::new(
                KVM_ERROR_STREAMER_UNAVAILABLE,
                "H.264-only capture device cannot produce JPEG frame without decoder",
            ));
        }
    };
    if jpeg_bytes.len() > KVM_LIMIT_MAX_FRAME_BYTES {
        return Err(KvmError::new(
            KVM_ERROR_STREAMER_UNAVAILABLE,
            "Captured frame exceeds max frame size",
        ));
    }
    let dims = if width >= 2 && height >= 2 {
        (width, height)
    } else {
        parse_jpeg_dimensions(&jpeg_bytes).unwrap_or((width, height))
    };
    Ok(KvmCapturedFrame {
        jpeg_bytes,
        width: Some(dims.0),
        height: Some(dims.1),
    })
}

/// Shared state around an active V4L2 capture stream + cached latest JPEG frame for non-conflicting
/// `snapshot()` calls while streaming is active.
pub struct V4l2CaptureEngine {
    explicit_device: Option<String>,
    stream_active: Arc<AtomicBool>,
    latest_frame: Arc<StdMutex<Option<(KvmCapturedFrame, Instant)>>>,
    snapshot_lock: Arc<tokio::sync::Mutex<()>>,
    device_mutex: Arc<StdMutex<()>>,
}

impl V4l2CaptureEngine {
    pub fn new(explicit_device: Option<String>) -> Self {
        Self {
            explicit_device: explicit_device
                .map(|s| s.trim().to_string())
                .filter(|s| !s.is_empty()),
            stream_active: Arc::new(AtomicBool::new(false)),
            latest_frame: Arc::new(StdMutex::new(None)),
            snapshot_lock: Arc::new(tokio::sync::Mutex::new(())),
            device_mutex: Arc::new(StdMutex::new(())),
        }
    }

    pub fn probe_device(&self) -> Option<V4l2CaptureDeviceInfo> {
        probe_v4l2_capture_device(self.explicit_device.as_deref())
    }

    pub fn is_stream_active(&self) -> bool {
        self.stream_active.load(Ordering::Acquire)
    }

    pub async fn snapshot(&self) -> Result<KvmCapturedFrame, KvmError> {
        if self.stream_active.load(Ordering::Acquire) {
            if let Ok(g) = self.latest_frame.lock() {
                if let Some((frame, at)) = g.as_ref() {
                    if at.elapsed() <= V4L2_SNAPSHOT_CACHE_TTL {
                        return Ok(frame.clone());
                    }
                }
            }
            // Wait briefly for the active capture loop to deliver a fresh frame.
            for _ in 0..20 {
                tokio::time::sleep(Duration::from_millis(25)).await;
                if let Ok(g) = self.latest_frame.lock() {
                    if let Some((frame, at)) = g.as_ref() {
                        if at.elapsed() <= V4L2_SNAPSHOT_CACHE_TTL {
                            return Ok(frame.clone());
                        }
                    }
                }
                if !self.stream_active.load(Ordering::Acquire) {
                    break;
                }
            }
        }

        let _guard = self.snapshot_lock.lock().await;
        if self.stream_active.load(Ordering::Acquire) {
            if let Ok(g) = self.latest_frame.lock() {
                if let Some((frame, _)) = g.as_ref() {
                    return Ok(frame.clone());
                }
            }
        }
        let explicit = self.explicit_device.clone();
        let latest = Arc::clone(&self.latest_frame);
        tokio::task::spawn_blocking(move || {
            let frame = capture_single_snapshot(explicit.as_deref())?;
            if let Ok(mut g) = latest.lock() {
                *g = Some((frame.clone(), Instant::now()));
            }
            Ok(frame)
        })
        .await
        .map_err(|e| {
            KvmError::new(
                KVM_ERROR_STREAMER_UNAVAILABLE,
                format!("V4L2 snapshot task failed: {e}"),
            )
        })?
    }

    pub async fn start_stream(
        &self,
        frame_tx: mpsc::Sender<Result<KvmCapturedFrame, KvmError>>,
        stop_rx: watch::Receiver<bool>,
    ) -> Result<(), KvmError> {
        self.run_stream_loop(Some(frame_tx), None, stop_rx).await
    }

    pub async fn start_h264_stream(
        &self,
        sample_tx: mpsc::Sender<Result<Vec<u8>, KvmError>>,
        stop_rx: watch::Receiver<bool>,
    ) -> Result<(), KvmError> {
        self.run_stream_loop(None, Some(sample_tx), stop_rx).await
    }

    async fn run_stream_loop(
        &self,
        frame_tx: Option<mpsc::Sender<Result<KvmCapturedFrame, KvmError>>>,
        h264_tx: Option<mpsc::Sender<Result<Vec<u8>, KvmError>>>,
        stop_rx: watch::Receiver<bool>,
    ) -> Result<(), KvmError> {
        let explicit = self.explicit_device.clone();
        let active_flag = Arc::clone(&self.stream_active);
        let latest = Arc::clone(&self.latest_frame);
        let dev_mutex = Arc::clone(&self.device_mutex);
        active_flag.store(true, Ordering::Release);
        let res = tokio::task::spawn_blocking(move || {
            let _hw_guard = dev_mutex.lock().map_err(|_| {
                KvmError::new(
                    KVM_ERROR_STREAMER_UNAVAILABLE,
                    "V4L2 device mutex poisoned",
                )
            })?;
            struct ClearActive(Arc<AtomicBool>);
            impl Drop for ClearActive {
                fn drop(&mut self) {
                    self.0.store(false, Ordering::Release);
                }
            }
            let _clear = ClearActive(active_flag);
            run_capture_loop_blocking(explicit.as_deref(), frame_tx, h264_tx, stop_rx, latest)
        })
        .await
        .map_err(|e| {
            KvmError::new(
                KVM_ERROR_STREAMER_UNAVAILABLE,
                format!("V4L2 capture task panicked: {e}"),
            )
        })?;
        res
    }
}

#[cfg(target_os = "linux")]
pub fn probe_v4l2_capture_device(explicit: Option<&str>) -> Option<V4l2CaptureDeviceInfo> {
    linux_impl::probe_v4l2_capture_device(explicit)
}

#[cfg(not(target_os = "linux"))]
pub fn probe_v4l2_capture_device(_explicit: Option<&str>) -> Option<V4l2CaptureDeviceInfo> {
    None
}

#[cfg(target_os = "linux")]
fn capture_single_snapshot(explicit: Option<&str>) -> Result<KvmCapturedFrame, KvmError> {
    linux_impl::capture_single_snapshot(explicit)
}

#[cfg(not(target_os = "linux"))]
fn capture_single_snapshot(_explicit: Option<&str>) -> Result<KvmCapturedFrame, KvmError> {
    Err(KvmError::new(
        KVM_ERROR_STREAMER_UNAVAILABLE,
        "V4L2 capture is only supported on Linux",
    ))
}

#[cfg(target_os = "linux")]
fn run_capture_loop_blocking(
    explicit: Option<&str>,
    frame_tx: Option<mpsc::Sender<Result<KvmCapturedFrame, KvmError>>>,
    h264_tx: Option<mpsc::Sender<Result<Vec<u8>, KvmError>>>,
    stop_rx: watch::Receiver<bool>,
    latest_cache: Arc<StdMutex<Option<(KvmCapturedFrame, Instant)>>>,
) -> Result<(), KvmError> {
    linux_impl::run_capture_loop_blocking(explicit, frame_tx, h264_tx, stop_rx, latest_cache)
}

#[cfg(not(target_os = "linux"))]
fn run_capture_loop_blocking(
    _explicit: Option<&str>,
    _frame_tx: Option<mpsc::Sender<Result<KvmCapturedFrame, KvmError>>>,
    _h264_tx: Option<mpsc::Sender<Result<Vec<u8>, KvmError>>>,
    _stop_rx: watch::Receiver<bool>,
    _latest_cache: Arc<StdMutex<Option<(KvmCapturedFrame, Instant)>>>,
) -> Result<(), KvmError> {
    Err(KvmError::new(
        KVM_ERROR_STREAMER_UNAVAILABLE,
        "V4L2 capture is only supported on Linux",
    ))
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(super) enum CaptureSendOutcome {
    Sent,
    DroppedFull,
    Closed,
}

#[cfg(any(target_os = "linux", test))]
pub(super) fn try_send_frame_nonblocking(
    tx: &mpsc::Sender<Result<KvmCapturedFrame, KvmError>>,
    frame: KvmCapturedFrame,
    stop_rx: &watch::Receiver<bool>,
) -> CaptureSendOutcome {
    if *stop_rx.borrow() {
        return CaptureSendOutcome::Closed;
    }
    match tx.try_send(Ok(frame)) {
        Ok(()) => CaptureSendOutcome::Sent,
        Err(mpsc::error::TrySendError::Full(_)) => CaptureSendOutcome::DroppedFull,
        Err(mpsc::error::TrySendError::Closed(_)) => CaptureSendOutcome::Closed,
    }
}

#[cfg(any(target_os = "linux", test))]
pub(super) fn drain_latest_ready_buffer<D, Q>(
    initial: (u32, usize),
    mut dqbuf: D,
    mut qbuf: Q,
) -> (Option<(u32, usize)>, Option<std::io::Error>)
where
    D: FnMut() -> Result<(u32, usize), std::io::Error>,
    Q: FnMut(u32) -> Result<(), std::io::Error>,
{
    let mut latest = if initial.1 > 0 {
        Some(initial)
    } else {
        let _ = qbuf(initial.0);
        None
    };

    loop {
        match dqbuf() {
            Ok((idx, bytesused)) => {
                if bytesused == 0 {
                    let _ = qbuf(idx);
                    continue;
                }
                if let Some((old_idx, _)) = latest.replace((idx, bytesused)) {
                    let _ = qbuf(old_idx);
                }
            }
            #[cfg(unix)]
            Err(e) if e.raw_os_error() == Some(libc::EAGAIN) => {
                return (latest, None);
            }
            #[cfg(not(unix))]
            Err(e) if e.kind() == std::io::ErrorKind::WouldBlock => {
                return (latest, None);
            }
            Err(e) => {
                return (latest, Some(e));
            }
        }
    }
}

#[cfg(target_os = "linux")]
mod linux_impl {
    use super::*;
    use std::ffi::{c_void, CString};
    use std::os::fd::{AsRawFd, FromRawFd, OwnedFd};
    use std::os::raw::c_int;
    use std::os::unix::ffi::OsStrExt;
    use std::path::Path;

    const V4L2_BUF_TYPE_VIDEO_CAPTURE: u32 = 1;
    const V4L2_MEMORY_MMAP: u32 = 1;
    const V4L2_FIELD_NONE: u32 = 1;
    const V4L2_CAP_VIDEO_CAPTURE: u32 = 0x0000_0001;
    const V4L2_CAP_STREAMING: u32 = 0x0400_0000;
    const V4L2_CAP_DEVICE_CAPS: u32 = 0x8000_0000;
    const V4L2_FRMSIZE_TYPE_DISCRETE: u32 = 1;
    const V4L2_FRMSIZE_TYPE_CONTINUOUS: u32 = 2;
    const V4L2_FRMSIZE_TYPE_STEPWISE: u32 = 3;
    const V4L2_FRMIVAL_TYPE_DISCRETE: u32 = 1;
    const V4L2_FRMIVAL_TYPE_CONTINUOUS: u32 = 2;
    const V4L2_FRMIVAL_TYPE_STEPWISE: u32 = 3;

    const IOC_WRITE: u32 = 1;
    const IOC_READ: u32 = 2;

    const fn ioc(dir: u32, ty: u8, nr: u8, size: usize) -> libc::Ioctl {
        ((dir << 30) | ((size as u32) << 16) | ((ty as u32) << 8) | (nr as u32)) as libc::Ioctl
    }

    const VIDIOC_QUERYCAP: libc::Ioctl =
        ioc(IOC_READ, b'V', 0, std::mem::size_of::<V4l2Capability>());
    const VIDIOC_ENUM_FMT: libc::Ioctl =
        ioc(IOC_READ | IOC_WRITE, b'V', 2, std::mem::size_of::<V4l2FmtDesc>());
    const VIDIOC_S_FMT: libc::Ioctl =
        ioc(IOC_READ | IOC_WRITE, b'V', 5, std::mem::size_of::<V4l2Format>());
    const VIDIOC_REQBUFS: libc::Ioctl =
        ioc(IOC_READ | IOC_WRITE, b'V', 8, std::mem::size_of::<V4l2RequestBuffers>());
    const VIDIOC_QUERYBUF: libc::Ioctl =
        ioc(IOC_READ | IOC_WRITE, b'V', 9, std::mem::size_of::<V4l2Buffer>());
    const VIDIOC_QBUF: libc::Ioctl =
        ioc(IOC_READ | IOC_WRITE, b'V', 15, std::mem::size_of::<V4l2Buffer>());
    const VIDIOC_DQBUF: libc::Ioctl =
        ioc(IOC_READ | IOC_WRITE, b'V', 17, std::mem::size_of::<V4l2Buffer>());
    const VIDIOC_STREAMON: libc::Ioctl =
        ioc(IOC_WRITE, b'V', 18, std::mem::size_of::<u32>());
    const VIDIOC_STREAMOFF: libc::Ioctl =
        ioc(IOC_WRITE, b'V', 19, std::mem::size_of::<u32>());
    const VIDIOC_S_PARM: libc::Ioctl =
        ioc(IOC_READ | IOC_WRITE, b'V', 22, std::mem::size_of::<V4l2StreamParm>());
    const VIDIOC_ENUM_FRAMESIZES: libc::Ioctl =
        ioc(IOC_READ | IOC_WRITE, b'V', 74, std::mem::size_of::<V4l2FrmsizeEnum>());
    const VIDIOC_ENUM_FRAMEINTERVALS: libc::Ioctl =
        ioc(IOC_READ | IOC_WRITE, b'V', 75, std::mem::size_of::<V4l2FrmivalEnum>());

    #[cfg(target_pointer_width = "32")]
    const VIDIOC_QUERYBUF_TIME32: libc::Ioctl = ioc(
        IOC_READ | IOC_WRITE,
        b'V',
        9,
        std::mem::size_of::<V4l2BufferTime32>(),
    );
    #[cfg(target_pointer_width = "32")]
    const VIDIOC_QBUF_TIME32: libc::Ioctl = ioc(
        IOC_READ | IOC_WRITE,
        b'V',
        15,
        std::mem::size_of::<V4l2BufferTime32>(),
    );
    #[cfg(target_pointer_width = "32")]
    const VIDIOC_DQBUF_TIME32: libc::Ioctl = ioc(
        IOC_READ | IOC_WRITE,
        b'V',
        17,
        std::mem::size_of::<V4l2BufferTime32>(),
    );

    #[repr(C)]
    #[derive(Clone, Copy)]
    struct V4l2Capability {
        driver: [u8; 16],
        card: [u8; 32],
        bus_info: [u8; 32],
        version: u32,
        capabilities: u32,
        device_caps: u32,
        reserved: [u32; 3],
    }

    #[repr(C)]
    #[derive(Clone, Copy)]
    struct V4l2FmtDesc {
        index: u32,
        buf_type: u32,
        flags: u32,
        description: [u8; 32],
        pixelformat: u32,
        mbus_code: u32,
        reserved: [u32; 3],
    }

    #[repr(C)]
    #[derive(Clone, Copy)]
    struct V4l2PixFormat {
        width: u32,
        height: u32,
        pixelformat: u32,
        field: u32,
        bytesperline: u32,
        sizeimage: u32,
        colorspace: u32,
        priv_val: u32,
        flags: u32,
        ycbcr_enc: u32,
        quantization: u32,
        xfer_func: u32,
    }

    #[repr(C)]
    #[derive(Clone, Copy)]
    union V4l2FormatUnion {
        pix: V4l2PixFormat,
        _align_ptr: *const c_void,
        raw_data: [u8; 200],
    }

    #[repr(C)]
    #[derive(Clone, Copy)]
    struct V4l2Format {
        buf_type: u32,
        fmt: V4l2FormatUnion,
    }

    #[repr(C)]
    #[derive(Clone, Copy)]
    struct V4l2Fract {
        numerator: u32,
        denominator: u32,
    }

    #[repr(C)]
    #[derive(Clone, Copy)]
    struct V4l2CaptureParm {
        capability: u32,
        capturemode: u32,
        timeperframe: V4l2Fract,
        extendedmode: u32,
        readbuffers: u32,
        reserved: [u32; 4],
    }

    #[repr(C)]
    #[derive(Clone, Copy)]
    union V4l2StreamParmUnion {
        capture: V4l2CaptureParm,
        raw_data: [u8; 200],
    }

    #[repr(C)]
    #[derive(Clone, Copy)]
    struct V4l2StreamParm {
        buf_type: u32,
        parm: V4l2StreamParmUnion,
    }

    #[repr(C)]
    #[derive(Clone, Copy)]
    struct V4l2FrmsizeDiscrete {
        width: u32,
        height: u32,
    }

    #[repr(C)]
    #[derive(Clone, Copy)]
    struct V4l2FrmsizeStepwise {
        min_width: u32,
        max_width: u32,
        step_width: u32,
        min_height: u32,
        max_height: u32,
        step_height: u32,
    }

    #[repr(C)]
    #[derive(Clone, Copy)]
    union V4l2FrmsizeUnion {
        discrete: V4l2FrmsizeDiscrete,
        stepwise: V4l2FrmsizeStepwise,
    }

    #[repr(C)]
    #[derive(Clone, Copy)]
    struct V4l2FrmsizeEnum {
        index: u32,
        pixel_format: u32,
        ty: u32,
        u: V4l2FrmsizeUnion,
        reserved: [u32; 2],
    }

    #[repr(C)]
    #[derive(Clone, Copy)]
    struct V4l2FrmivalStepwise {
        min: V4l2Fract,
        max: V4l2Fract,
        step: V4l2Fract,
    }

    #[repr(C)]
    #[derive(Clone, Copy)]
    union V4l2FrmivalUnion {
        discrete: V4l2Fract,
        stepwise: V4l2FrmivalStepwise,
    }

    #[repr(C)]
    #[derive(Clone, Copy)]
    struct V4l2FrmivalEnum {
        index: u32,
        pixel_format: u32,
        width: u32,
        height: u32,
        ty: u32,
        u: V4l2FrmivalUnion,
        reserved: [u32; 2],
    }

    fn probe_best_timeperframe(fd: c_int, pixel_format: u32, width: u32, height: u32) -> (u32, u32) {
        let mut intervals = Vec::new();
        for index in 0..64u32 {
            let mut fi: V4l2FrmivalEnum = unsafe { std::mem::zeroed() };
            fi.index = index;
            fi.pixel_format = pixel_format;
            fi.width = width;
            fi.height = height;
            if xioctl(
                fd,
                VIDIOC_ENUM_FRAMEINTERVALS,
                &mut fi as *mut _ as *mut c_void,
            )
            .is_err()
            {
                break;
            }
            unsafe {
                if fi.ty == V4L2_FRMIVAL_TYPE_DISCRETE {
                    intervals.push(CaptureFrameInterval::Discrete {
                        numerator: fi.u.discrete.numerator,
                        denominator: fi.u.discrete.denominator,
                    });
                } else if fi.ty == V4L2_FRMIVAL_TYPE_CONTINUOUS
                    || fi.ty == V4L2_FRMIVAL_TYPE_STEPWISE
                {
                    intervals.push(CaptureFrameInterval::Range {
                        min_numerator: fi.u.stepwise.min.numerator,
                        min_denominator: fi.u.stepwise.min.denominator,
                        max_numerator: fi.u.stepwise.max.numerator,
                        max_denominator: fi.u.stepwise.max.denominator,
                    });
                    break;
                }
            }
        }
        let max_fps = u32::try_from(KVM_LIMIT_MAX_FPS).unwrap_or(V4L2_CAPTURE_DEFAULT_FPS);
        select_best_capture_timeperframe(&intervals, max_fps)
            .unwrap_or((1, V4L2_CAPTURE_DEFAULT_FPS))
    }

    #[repr(C)]
    #[derive(Clone, Copy)]
    struct V4l2RequestBuffers {
        count: u32,
        buf_type: u32,
        memory: u32,
        capabilities: u32,
        flags: u8,
        reserved: [u8; 3],
    }

    #[repr(C)]
    #[derive(Clone, Copy, Default)]
    struct V4l2Timecode {
        ty: u32,
        flags: u32,
        frames: u8,
        seconds: u8,
        minutes: u8,
        hours: u8,
        userbits: [u8; 4],
    }

    #[repr(C)]
    #[derive(Clone, Copy)]
    union V4l2BufferMem {
        offset: u32,
        userptr: libc::c_ulong,
        planes: *mut c_void,
        fd: i32,
    }

    #[repr(C)]
    #[derive(Clone, Copy)]
    struct V4l2Buffer {
        index: u32,
        buf_type: u32,
        bytesused: u32,
        flags: u32,
        field: u32,
        timestamp: libc::timeval,
        timecode: V4l2Timecode,
        sequence: u32,
        memory: u32,
        m: V4l2BufferMem,
        length: u32,
        reserved2: u32,
        request_fd: i32,
    }

    #[cfg(target_pointer_width = "32")]
    #[repr(C)]
    #[derive(Clone, Copy)]
    struct V4l2Timeval32 {
        tv_sec: i32,
        tv_usec: i32,
    }

    #[cfg(target_pointer_width = "32")]
    #[repr(C)]
    #[derive(Clone, Copy)]
    struct V4l2BufferTime32 {
        index: u32,
        buf_type: u32,
        bytesused: u32,
        flags: u32,
        field: u32,
        timestamp: V4l2Timeval32,
        timecode: V4l2Timecode,
        sequence: u32,
        memory: u32,
        m: V4l2BufferMem,
        length: u32,
        reserved2: u32,
        request_fd: i32,
    }

    fn xioctl(fd: c_int, req: libc::Ioctl, arg: *mut c_void) -> Result<(), std::io::Error> {
        loop {
            let rc = unsafe { libc::ioctl(fd, req, arg) };
            if rc == 0 {
                return Ok(());
            }
            let err = std::io::Error::last_os_error();
            if err.kind() == std::io::ErrorKind::Interrupted {
                continue;
            }
            return Err(err);
        }
    }

    fn cstr_buf(buf: &[u8]) -> String {
        let len = buf.iter().position(|&b| b == 0).unwrap_or(buf.len());
        String::from_utf8_lossy(&buf[..len]).trim().to_string()
    }

    struct MmapRegion {
        ptr: *mut c_void,
        len: usize,
    }

    impl Drop for MmapRegion {
        fn drop(&mut self) {
            if !self.ptr.is_null() && self.len > 0 {
                unsafe {
                    libc::munmap(self.ptr, self.len);
                }
                self.ptr = std::ptr::null_mut();
                self.len = 0;
            }
        }
    }

    struct CaptureSession {
        fd: OwnedFd,
        info: V4l2CaptureDeviceInfo,
        bytes_per_line: u32,
        use_time32: bool,
        bufs: Vec<MmapRegion>,
        streaming: bool,
    }

    impl Drop for CaptureSession {
        fn drop(&mut self) {
            if self.streaming {
                let mut t = V4L2_BUF_TYPE_VIDEO_CAPTURE;
                let _ = xioctl(self.fd.as_raw_fd(), VIDIOC_STREAMOFF, &mut t as *mut _ as *mut c_void);
                self.streaming = false;
            }
            self.bufs.clear();
            let mut req: V4l2RequestBuffers = unsafe { std::mem::zeroed() };
            req.count = 0;
            req.buf_type = V4L2_BUF_TYPE_VIDEO_CAPTURE;
            req.memory = V4L2_MEMORY_MMAP;
            let _ = xioctl(self.fd.as_raw_fd(), VIDIOC_REQBUFS, &mut req as *mut _ as *mut c_void);
        }
    }

    fn open_device_fd(path: &Path) -> Result<OwnedFd, std::io::Error> {
        let c_path = CString::new(path.as_os_str().as_bytes())
            .map_err(|_| std::io::Error::new(std::io::ErrorKind::InvalidInput, "invalid path"))?;
        let raw_fd = unsafe {
            libc::open(
                c_path.as_ptr(),
                libc::O_RDWR | libc::O_NONBLOCK | libc::O_CLOEXEC,
            )
        };
        if raw_fd < 0 {
            return Err(std::io::Error::last_os_error());
        }
        Ok(unsafe { OwnedFd::from_raw_fd(raw_fd) })
    }

    fn inspect_fd_info(fd: c_int, path: &Path) -> Option<V4l2CaptureDeviceInfo> {
        let mut cap: V4l2Capability = unsafe { std::mem::zeroed() };
        xioctl(fd, VIDIOC_QUERYCAP, &mut cap as *mut _ as *mut c_void).ok()?;
        let eff = if (cap.capabilities & V4L2_CAP_DEVICE_CAPS) != 0 {
            cap.device_caps
        } else {
            cap.capabilities
        };
        // Reject M2M encoders / metadata nodes: require single-planar VIDEO_CAPTURE + STREAMING.
        if (eff & V4L2_CAP_VIDEO_CAPTURE) == 0 || (eff & V4L2_CAP_STREAMING) == 0 {
            return None;
        }
        let mut fourccs = Vec::new();
        for index in 0..64u32 {
            let mut fdesc: V4l2FmtDesc = unsafe { std::mem::zeroed() };
            fdesc.index = index;
            fdesc.buf_type = V4L2_BUF_TYPE_VIDEO_CAPTURE;
            if xioctl(fd, VIDIOC_ENUM_FMT, &mut fdesc as *mut _ as *mut c_void).is_err() {
                break;
            }
            fourccs.push(fdesc.pixelformat);
        }
        let (chosen_format, chosen_fourcc) = select_preferred_capture_format(&fourccs)?;
        let supports_mjpeg = fourccs
            .iter()
            .any(|&f| f == V4L2_FOURCC_MJPG || f == V4L2_FOURCC_JPEG);
        let supports_h264 = fourccs.contains(&V4L2_FOURCC_H264);

        let mut sizes = Vec::new();
        for index in 0..64u32 {
            let mut fs: V4l2FrmsizeEnum = unsafe { std::mem::zeroed() };
            fs.index = index;
            fs.pixel_format = chosen_fourcc;
            if xioctl(fd, VIDIOC_ENUM_FRAMESIZES, &mut fs as *mut _ as *mut c_void).is_err() {
                break;
            }
            unsafe {
                if fs.ty == V4L2_FRMSIZE_TYPE_DISCRETE {
                    sizes.push((fs.u.discrete.width, fs.u.discrete.height));
                } else if fs.ty == V4L2_FRMSIZE_TYPE_STEPWISE || fs.ty == V4L2_FRMSIZE_TYPE_CONTINUOUS
                {
                    let w = fs.u.stepwise.max_width.min(V4L2_CAPTURE_DEFAULT_MAX_WIDTH);
                    let h = fs.u.stepwise.max_height.min(V4L2_CAPTURE_DEFAULT_MAX_HEIGHT);
                    sizes.push((w.max(fs.u.stepwise.min_width), h.max(fs.u.stepwise.min_height)));
                    break;
                }
            }
        }
        let (width, height) = select_best_capture_dimensions(
            &sizes,
            V4L2_CAPTURE_DEFAULT_MAX_WIDTH,
            V4L2_CAPTURE_DEFAULT_MAX_HEIGHT,
        )
        .unwrap_or((V4L2_CAPTURE_DEFAULT_MAX_WIDTH, V4L2_CAPTURE_DEFAULT_MAX_HEIGHT));

        Some(V4l2CaptureDeviceInfo {
            path: path.to_path_buf(),
            card: cstr_buf(&cap.card),
            driver: cstr_buf(&cap.driver),
            chosen_format,
            chosen_fourcc,
            width,
            height,
            supports_mjpeg,
            supports_h264,
        })
    }

    pub fn probe_v4l2_capture_device(explicit: Option<&str>) -> Option<V4l2CaptureDeviceInfo> {
        if let Some(dev) = explicit {
            let path = PathBuf::from(dev);
            let fd = open_device_fd(&path).ok()?;
            return inspect_fd_info(fd.as_raw_fd(), &path);
        }
        let Ok(entries) = std::fs::read_dir("/dev") else {
            return None;
        };
        let mut videos: Vec<(u32, PathBuf)> = entries
            .flatten()
            .filter_map(|e| {
                let name = e.file_name();
                let s = name.to_str()?;
                let num = s.strip_prefix("video")?.parse::<u32>().ok()?;
                Some((num, e.path()))
            })
            .collect();
        videos.sort_by_key(|(n, _)| *n);
        for (_, path) in videos {
            if let Ok(fd) = open_device_fd(&path) {
                if let Some(info) = inspect_fd_info(fd.as_raw_fd(), &path) {
                    return Some(info);
                }
            }
        }
        None
    }

    impl CaptureSession {
        fn open(explicit: Option<&str>) -> Result<Self, KvmError> {
            let info = probe_v4l2_capture_device(explicit).ok_or_else(|| {
                KvmError::new(
                    KVM_ERROR_STREAMER_UNAVAILABLE,
                    "No V4L2 capture device with supported pixel format found",
                )
            })?;
            let fd = open_device_fd(&info.path).map_err(|e| {
                KvmError::new(
                    KVM_ERROR_STREAMER_UNAVAILABLE,
                    format!("Failed to open {}: {e}", info.path.display()),
                )
            })?;

            let mut fmt: V4l2Format = unsafe { std::mem::zeroed() };
            fmt.buf_type = V4L2_BUF_TYPE_VIDEO_CAPTURE;
            fmt.fmt.pix = V4l2PixFormat {
                width: info.width,
                height: info.height,
                pixelformat: info.chosen_fourcc,
                field: V4L2_FIELD_NONE,
                bytesperline: 0,
                sizeimage: 0,
                colorspace: 0,
                priv_val: 0,
                flags: 0,
                ycbcr_enc: 0,
                quantization: 0,
                xfer_func: 0,
            };
            xioctl(fd.as_raw_fd(), VIDIOC_S_FMT, &mut fmt as *mut _ as *mut c_void).map_err(|e| {
                KvmError::new(
                    KVM_ERROR_STREAMER_UNAVAILABLE,
                    format!("VIDIOC_S_FMT failed on {}: {e}", info.path.display()),
                )
            })?;

            let actual_pix = unsafe { fmt.fmt.pix };
            let actual_fmt = V4l2CapturePixelFormat::from_fourcc(actual_pix.pixelformat).ok_or_else(|| {
                KvmError::new(
                    KVM_ERROR_STREAMER_UNAVAILABLE,
                    format!(
                        "Device {} negotiated unsupported fourcc 0x{:08x}",
                        info.path.display(),
                        actual_pix.pixelformat
                    ),
                )
            })?;
            let mut info = info;
            info.chosen_format = actual_fmt;
            info.chosen_fourcc = actual_pix.pixelformat;
            info.width = actual_pix.width;
            info.height = actual_pix.height;
            let bytes_per_line = actual_pix.bytesperline;

            // Best-effort framerate request using the highest supported frame interval up to
            // KVM_LIMIT_MAX_FPS (falling back to V4L2_CAPTURE_DEFAULT_FPS); devices that ignore
            // or clamp S_PARM are fine.
            let (tpf_num, tpf_den) = probe_best_timeperframe(
                fd.as_raw_fd(),
                info.chosen_fourcc,
                info.width,
                info.height,
            );
            let mut parm: V4l2StreamParm = unsafe { std::mem::zeroed() };
            parm.buf_type = V4L2_BUF_TYPE_VIDEO_CAPTURE;
            parm.parm.capture.timeperframe = V4l2Fract {
                numerator: tpf_num,
                denominator: tpf_den,
            };
            let _ = xioctl(fd.as_raw_fd(), VIDIOC_S_PARM, &mut parm as *mut _ as *mut c_void);

            let mut req: V4l2RequestBuffers = unsafe { std::mem::zeroed() };
            req.count = V4L2_CAPTURE_NBUFS;
            req.buf_type = V4L2_BUF_TYPE_VIDEO_CAPTURE;
            req.memory = V4L2_MEMORY_MMAP;
            xioctl(fd.as_raw_fd(), VIDIOC_REQBUFS, &mut req as *mut _ as *mut c_void).map_err(|e| {
                KvmError::new(
                    KVM_ERROR_STREAMER_UNAVAILABLE,
                    format!("VIDIOC_REQBUFS failed on {}: {e}", info.path.display()),
                )
            })?;
            if req.count == 0 {
                return Err(KvmError::new(
                    KVM_ERROR_STREAMER_UNAVAILABLE,
                    "VIDIOC_REQBUFS allocated 0 buffers",
                ));
            }

            let mut session = Self {
                fd,
                info,
                bytes_per_line,
                use_time32: false,
                bufs: Vec::new(),
                streaming: false,
            };
            session.map_and_queue_buffers(req.count)?;

            let mut t = V4L2_BUF_TYPE_VIDEO_CAPTURE;
            xioctl(session.fd.as_raw_fd(), VIDIOC_STREAMON, &mut t as *mut _ as *mut c_void)
                .map_err(|e| {
                    KvmError::new(
                        KVM_ERROR_STREAMER_UNAVAILABLE,
                        format!("VIDIOC_STREAMON failed: {e}"),
                    )
                })?;
            session.streaming = true;
            Ok(session)
        }

        fn query_and_mmap_buf(&mut self, index: u32) -> Result<(u32, u32), std::io::Error> {
            let raw_fd = self.fd.as_raw_fd();
            #[cfg(target_pointer_width = "32")]
            {
                if !self.use_time32 {
                    let mut b: V4l2Buffer = unsafe { std::mem::zeroed() };
                    b.index = index;
                    b.buf_type = V4L2_BUF_TYPE_VIDEO_CAPTURE;
                    b.memory = V4L2_MEMORY_MMAP;
                    if let Ok(()) = xioctl(raw_fd, VIDIOC_QUERYBUF, &mut b as *mut _ as *mut c_void)
                    {
                        return Ok((b.length, unsafe { b.m.offset }));
                    }
                    self.use_time32 = true;
                }
                let mut b32: V4l2BufferTime32 = unsafe { std::mem::zeroed() };
                b32.index = index;
                b32.buf_type = V4L2_BUF_TYPE_VIDEO_CAPTURE;
                b32.memory = V4L2_MEMORY_MMAP;
                xioctl(raw_fd, VIDIOC_QUERYBUF_TIME32, &mut b32 as *mut _ as *mut c_void)?;
                Ok((b32.length, unsafe { b32.m.offset }))
            }
            #[cfg(not(target_pointer_width = "32"))]
            {
                let mut b: V4l2Buffer = unsafe { std::mem::zeroed() };
                b.index = index;
                b.buf_type = V4L2_BUF_TYPE_VIDEO_CAPTURE;
                b.memory = V4L2_MEMORY_MMAP;
                xioctl(raw_fd, VIDIOC_QUERYBUF, &mut b as *mut _ as *mut c_void)?;
                Ok((b.length, unsafe { b.m.offset }))
            }
        }

        fn qbuf(&self, index: u32) -> Result<(), std::io::Error> {
            let raw_fd = self.fd.as_raw_fd();
            #[cfg(target_pointer_width = "32")]
            if self.use_time32 {
                let mut b32: V4l2BufferTime32 = unsafe { std::mem::zeroed() };
                b32.index = index;
                b32.buf_type = V4L2_BUF_TYPE_VIDEO_CAPTURE;
                b32.memory = V4L2_MEMORY_MMAP;
                return xioctl(raw_fd, VIDIOC_QBUF_TIME32, &mut b32 as *mut _ as *mut c_void);
            }
            let mut b: V4l2Buffer = unsafe { std::mem::zeroed() };
            b.index = index;
            b.buf_type = V4L2_BUF_TYPE_VIDEO_CAPTURE;
            b.memory = V4L2_MEMORY_MMAP;
            xioctl(raw_fd, VIDIOC_QBUF, &mut b as *mut _ as *mut c_void)
        }

        fn dqbuf(&self) -> Result<(u32, usize), std::io::Error> {
            let raw_fd = self.fd.as_raw_fd();
            #[cfg(target_pointer_width = "32")]
            if self.use_time32 {
                let mut b32: V4l2BufferTime32 = unsafe { std::mem::zeroed() };
                b32.buf_type = V4L2_BUF_TYPE_VIDEO_CAPTURE;
                b32.memory = V4L2_MEMORY_MMAP;
                xioctl(raw_fd, VIDIOC_DQBUF_TIME32, &mut b32 as *mut _ as *mut c_void)?;
                return Ok((b32.index, b32.bytesused as usize));
            }
            let mut b: V4l2Buffer = unsafe { std::mem::zeroed() };
            b.buf_type = V4L2_BUF_TYPE_VIDEO_CAPTURE;
            b.memory = V4L2_MEMORY_MMAP;
            xioctl(raw_fd, VIDIOC_DQBUF, &mut b as *mut _ as *mut c_void)?;
            Ok((b.index, b.bytesused as usize))
        }

        fn map_and_queue_buffers(&mut self, count: u32) -> Result<(), KvmError> {
            for idx in 0..count {
                let (length, offset) = self.query_and_mmap_buf(idx).map_err(|e| {
                    KvmError::new(
                        KVM_ERROR_STREAMER_UNAVAILABLE,
                        format!("VIDIOC_QUERYBUF failed: {e}"),
                    )
                })?;
                if length == 0 {
                    return Err(KvmError::new(
                        KVM_ERROR_STREAMER_UNAVAILABLE,
                        "VIDIOC_QUERYBUF returned zero buffer length",
                    ));
                }
                let ptr = unsafe {
                    libc::mmap(
                        std::ptr::null_mut(),
                        length as usize,
                        libc::PROT_READ | libc::PROT_WRITE,
                        libc::MAP_SHARED,
                        self.fd.as_raw_fd(),
                        offset as libc::off_t,
                    )
                };
                if ptr == libc::MAP_FAILED {
                    return Err(KvmError::new(
                        KVM_ERROR_STREAMER_UNAVAILABLE,
                        format!("mmap failed: {}", std::io::Error::last_os_error()),
                    ));
                }
                self.bufs.push(MmapRegion {
                    ptr,
                    len: length as usize,
                });
                self.qbuf(idx).map_err(|e| {
                    KvmError::new(
                        KVM_ERROR_STREAMER_UNAVAILABLE,
                        format!("VIDIOC_QBUF failed: {e}"),
                    )
                })?;
            }
            Ok(())
        }

        fn poll_readable(&self, timeout_ms: i32) -> Result<bool, std::io::Error> {
            let mut pfd = libc::pollfd {
                fd: self.fd.as_raw_fd(),
                events: libc::POLLIN,
                revents: 0,
            };
            loop {
                let rc = unsafe { libc::poll(&mut pfd, 1, timeout_ms) };
                if rc > 0 {
                    return Ok((pfd.revents & libc::POLLIN) != 0);
                }
                if rc == 0 {
                    return Ok(false);
                }
                let err = std::io::Error::last_os_error();
                if err.kind() == std::io::ErrorKind::Interrupted {
                    continue;
                }
                return Err(err);
            }
        }
    }

    pub fn capture_single_snapshot(explicit: Option<&str>) -> Result<KvmCapturedFrame, KvmError> {
        let sess = CaptureSession::open(explicit)?;
        for _ in 0..V4L2_CAPTURE_RETRY_EMPTY_POLLS {
            match sess.poll_readable(V4L2_CAPTURE_POLL_TIMEOUT_MS) {
                Ok(false) => continue,
                Ok(true) => {}
                Err(e) => {
                    return Err(KvmError::new(
                        KVM_ERROR_STREAMER_UNAVAILABLE,
                        format!("V4L2 snapshot poll failed: {e}"),
                    ));
                }
            }
            match sess.dqbuf() {
                Ok((idx, bytesused)) => {
                    let region = &sess.bufs[idx as usize];
                    let valid_len = bytesused.min(region.len);
                    let slice = unsafe {
                        std::slice::from_raw_parts(region.ptr as *const u8, valid_len)
                    };
                    let converted = if valid_len > 0 {
                        Some(convert_captured_payload_to_jpeg(
                            sess.info.chosen_format,
                            slice,
                            sess.info.width,
                            sess.info.height,
                            sess.bytes_per_line,
                        ))
                    } else {
                        None
                    };
                    let _ = sess.qbuf(idx);
                    if let Some(res) = converted {
                        return res;
                    }
                }
                Err(e) if e.raw_os_error() == Some(libc::EAGAIN) => continue,
                Err(e) => {
                    return Err(KvmError::new(
                        KVM_ERROR_STREAMER_UNAVAILABLE,
                        format!("V4L2 snapshot DQBUF failed: {e}"),
                    ));
                }
            }
        }
        Err(KvmError::new(
            KVM_ERROR_STREAMER_UNAVAILABLE,
            "Timed out waiting for V4L2 snapshot frame",
        ))
    }

    fn send_with_stop_check<T>(
        tx: &mpsc::Sender<Result<T, KvmError>>,
        mut item: Result<T, KvmError>,
        stop_rx: &watch::Receiver<bool>,
    ) -> bool {
        loop {
            if *stop_rx.borrow() {
                return false;
            }
            match tx.try_send(item) {
                Ok(()) => return true,
                Err(mpsc::error::TrySendError::Full(returned)) => {
                    item = returned;
                    std::thread::sleep(Duration::from_millis(5));
                }
                Err(mpsc::error::TrySendError::Closed(_)) => return false,
            }
        }
    }

    pub fn run_capture_loop_blocking(
        explicit: Option<&str>,
        frame_tx: Option<mpsc::Sender<Result<KvmCapturedFrame, KvmError>>>,
        h264_tx: Option<mpsc::Sender<Result<Vec<u8>, KvmError>>>,
        stop_rx: watch::Receiver<bool>,
        latest_cache: Arc<StdMutex<Option<(KvmCapturedFrame, Instant)>>>,
    ) -> Result<(), KvmError> {
        let sess = CaptureSession::open(explicit)?;
        let mut last_cache_update: Option<Instant> = None;
        while !*stop_rx.borrow() {
            match sess.poll_readable(V4L2_CAPTURE_POLL_TIMEOUT_MS) {
                Ok(false) => continue,
                Ok(true) => {}
                Err(e) => {
                    return Err(KvmError::new(
                        KVM_ERROR_STREAMER_UNAVAILABLE,
                        format!("V4L2 poll failed: {e}"),
                    ));
                }
            }
            match sess.dqbuf() {
                Ok((idx, bytesused)) => {
                    if sess.info.chosen_format == V4l2CapturePixelFormat::H264 {
                        if let Some(ref tx) = h264_tx {
                            let region = &sess.bufs[idx as usize];
                            let valid_len = bytesused.min(region.len);
                            if valid_len > 0 {
                                let raw = unsafe {
                                    std::slice::from_raw_parts(region.ptr as *const u8, valid_len)
                                };
                                let payload = raw.to_vec();
                                let _ = sess.qbuf(idx);
                                // Raw H.264 streams MUST NOT drop middle P-frames on a full channel.
                                if !send_with_stop_check(tx, Ok(payload), &stop_rx) {
                                    break;
                                }
                                continue;
                            }
                            let _ = sess.qbuf(idx);
                            continue;
                        }
                    }

                    if let Some(ref tx) = frame_tx {
                        // Drain all already-queued V4L2 buffers non-blocking, returning older
                        // ones to the driver without copying/converting so only the newest is processed.
                        let (latest, pending_err) = super::drain_latest_ready_buffer(
                            (idx, bytesused),
                            || sess.dqbuf(),
                            |old_idx| sess.qbuf(old_idx),
                        );
                        if let Some((latest_idx, latest_bytesused)) = latest {
                            let region = &sess.bufs[latest_idx as usize];
                            let valid_len = latest_bytesused.min(region.len);
                            let converted = if valid_len > 0 {
                                let raw = unsafe {
                                    std::slice::from_raw_parts(region.ptr as *const u8, valid_len)
                                };
                                Some(convert_captured_payload_to_jpeg(
                                    sess.info.chosen_format,
                                    raw,
                                    sess.info.width,
                                    sess.info.height,
                                    sess.bytes_per_line,
                                ))
                            } else {
                                None
                            };
                            let _ = sess.qbuf(latest_idx);
                            if let Some(res) = converted {
                                match res {
                                    Ok(ok_frame) => {
                                        let should_cache = last_cache_update.is_none_or(|t| {
                                            t.elapsed() >= Duration::from_millis(250)
                                        });
                                        if should_cache {
                                            if let Ok(mut g) = latest_cache.lock() {
                                                *g = Some((ok_frame.clone(), Instant::now()));
                                                last_cache_update = Some(Instant::now());
                                            }
                                        }
                                        // Drop stale frame immediately if downstream channel is full;
                                        // never block-sleep the V4L2 capture ring.
                                        if matches!(
                                            super::try_send_frame_nonblocking(tx, ok_frame, &stop_rx),
                                            super::CaptureSendOutcome::Closed
                                        ) {
                                            break;
                                        }
                                    }
                                    Err(err) => {
                                        // Errors MUST still be delivered reliably.
                                        if !send_with_stop_check(tx, Err(err), &stop_rx) {
                                            break;
                                        }
                                    }
                                }
                            }
                        }
                        if let Some(e) = pending_err {
                            return Err(KvmError::new(
                                KVM_ERROR_STREAMER_UNAVAILABLE,
                                format!("V4L2 DQBUF failed: {e}"),
                            ));
                        }
                        continue;
                    }
                    let _ = sess.qbuf(idx);
                }
                Err(e) if e.raw_os_error() == Some(libc::EAGAIN) => continue,
                Err(e) => {
                    return Err(KvmError::new(
                        KVM_ERROR_STREAMER_UNAVAILABLE,
                        format!("V4L2 DQBUF failed: {e}"),
                    ));
                }
            }
        }
        Ok(())
    }
}
