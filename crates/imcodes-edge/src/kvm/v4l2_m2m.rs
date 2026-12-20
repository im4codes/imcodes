use super::encoder::{
    compute_progress_stall_deadline, compute_progress_stall_elapsed, ActiveHwH264SessionGuard,
    AnnexBAccessUnitParser, EncoderOutputEvent, EncoderPlan, LIVE_FLUSH_PROBE_TIMEOUT,
};
use super::KVM_LIMIT_MAX_IMAGE_DIMENSION;
use std::collections::VecDeque;
use std::path::{Path, PathBuf};
use std::time::{Duration, Instant};
use tokio::sync::mpsc;
use zune_jpeg::zune_core::colorspace::ColorSpace;
use zune_jpeg::zune_core::options::DecoderOptions;
use zune_jpeg::JpegDecoder;

/// Decoded NV12 frame with tight contiguous `Y` (`width * height`) + interleaved `UV` (`[Cb, Cr]`,
/// `width * height / 2`) planes.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Nv12Frame {
    pub width: u32,
    pub height: u32,
    pub data: Vec<u8>,
}

/// Cap recycled buffer capacity so an outlier frame cannot remain pinned indefinitely
/// (covers up to 4K NV12 with headroom: 3840 * 2160 * 3 / 2 = 12,441,600 bytes).
const MAX_RECYCLED_NV12_BYTES: usize = 16 * 1024 * 1024;
#[cfg(target_os = "linux")]
const DEFAULT_NV12_POOL_EXTRA_BUFFERS: usize = 4;

/// Bounded pool of reusable NV12 frame buffers to eliminate per-frame 3MB malloc/memset/munmap
/// overhead during steady-state streaming.
pub(crate) struct Nv12BufferPool {
    buffers: std::sync::Mutex<Vec<Vec<u8>>>,
    max_buffers: usize,
}

impl Nv12BufferPool {
    pub(crate) fn new(max_buffers: usize) -> Self {
        Self {
            buffers: std::sync::Mutex::new(Vec::with_capacity(max_buffers)),
            max_buffers,
        }
    }

    pub(crate) fn checkout(&self, len: usize) -> Vec<u8> {
        if let Ok(mut pool) = self.buffers.lock() {
            if let Some(pos) = pool.iter().position(|b| b.len() == len) {
                return pool.swap_remove(pos);
            }
            if let Some(pos) = pool.iter().position(|b| b.capacity() >= len) {
                let mut buf = pool.swap_remove(pos);
                buf.resize(len, 0);
                return buf;
            }
            if let Some(mut buf) = pool.pop() {
                buf.resize(len, 0);
                return buf;
            }
        }
        vec![0u8; len]
    }

    pub(crate) fn recycle(&self, buf: Vec<u8>) {
        if self.max_buffers == 0 || buf.capacity() == 0 || buf.capacity() > MAX_RECYCLED_NV12_BYTES {
            return;
        }
        if let Ok(mut pool) = self.buffers.lock() {
            if pool.len() < self.max_buffers {
                pool.push(buf);
            }
        }
    }

    #[cfg(test)]
    pub(crate) fn len(&self) -> usize {
        self.buffers.lock().map(|p| p.len()).unwrap_or(0)
    }
}

fn checkout_nv12_buf(pool: Option<&Nv12BufferPool>, len: usize) -> Vec<u8> {
    match pool {
        Some(p) => p.checkout(len),
        None => vec![0u8; len],
    }
}

pub(crate) const MAX_CONSECUTIVE_DECODE_ERRORS: u32 = 10;

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(crate) enum DecodeErrorAction {
    Skip { log: bool },
    Fatal,
}

pub(crate) fn classify_decode_error(
    consecutive_errors: &mut u32,
    max_consecutive: u32,
) -> DecodeErrorAction {
    *consecutive_errors = consecutive_errors.saturating_add(1);
    if *consecutive_errors >= max_consecutive.max(1) {
        DecodeErrorAction::Fatal
    } else {
        DecodeErrorAction::Skip {
            log: *consecutive_errors == 1 || *consecutive_errors % 5 == 0,
        }
    }
}

pub(crate) fn native_v4l2m2m_gop(fps: u64) -> u32 {
    (fps.max(1) * 10).clamp(30, 300) as u32
}

/// Samples a 16x16 interior grid of an NV12 Y plane (256 bytes, zero decode overhead) to detect
/// pure-black / screen-off frames across both Full Range (`Y=0`) and Limited Range (`Y=16`).
pub(crate) fn is_nv12_y_plane_black(y_plane: &[u8], width: u32, height: u32) -> bool {
    if width == 0 || height == 0 {
        return false;
    }
    let w = width as usize;
    let h = height as usize;
    let Some(expected) = w.checked_mul(h) else {
        return false;
    };
    if y_plane.len() < expected {
        return false;
    }
    let mut max_y = 0u8;
    let mut sum_y = 0u64;
    for gy in 0..16usize {
        let y = (((gy * 2 + 1) * h) / 32).min(h - 1);
        let row = y * w;
        for gx in 0..16usize {
            let x = (((gx * 2 + 1) * w) / 32).min(w - 1);
            let lum = y_plane[row + x];
            if lum > max_y {
                max_y = lum;
            }
            sum_y += u64::from(lum);
        }
    }
    max_y <= 24 && (sum_y / 256) <= 18
}

/// One-shot JPEG blackness check for backends that do not decode NV12 in the hot path.
/// Returns `None` if `jpeg` is empty or cannot be decoded.
pub(crate) fn is_jpeg_bytes_black(jpeg: &[u8]) -> Option<bool> {
    if jpeg.is_empty() {
        return None;
    }
    let base_options = DecoderOptions::default()
        .set_max_width(KVM_LIMIT_MAX_IMAGE_DIMENSION as usize)
        .set_max_height(KVM_LIMIT_MAX_IMAGE_DIMENSION as usize);
    let mut dec = JpegDecoder::new_with_options(jpeg, base_options);
    dec.decode_headers().ok()?;
    let info = dec.info()?;
    let src_w = u32::from(info.width);
    let src_h = u32::from(info.height);
    if src_w == 0 || src_h == 0 {
        return None;
    }
    let requested_out = match dec.get_input_colorspace() {
        Some(ColorSpace::Luma) => ColorSpace::Luma,
        Some(ColorSpace::YCbCr) => ColorSpace::YCbCr,
        _ => ColorSpace::RGB,
    };
    dec.set_options(base_options.jpeg_set_out_colorspace(requested_out));
    let pixels = dec.decode().ok()?;
    let actual_out = dec.get_output_colorspace().unwrap_or(requested_out);
    let w = src_w as usize;
    let h = src_h as usize;
    let pixel_count = w.checked_mul(h)?;
    match actual_out {
        ColorSpace::Luma => Some(is_nv12_y_plane_black(&pixels, src_w, src_h)),
        ColorSpace::YCbCr => {
            if pixels.len() < pixel_count.checked_mul(3)? {
                return None;
            }
            let mut max_y = 0u8;
            let mut sum_y = 0u64;
            for gy in 0..16usize {
                let y = (((gy * 2 + 1) * h) / 32).min(h - 1);
                for gx in 0..16usize {
                    let x = (((gx * 2 + 1) * w) / 32).min(w - 1);
                    let lum = pixels[(y * w + x) * 3];
                    if lum > max_y {
                        max_y = lum;
                    }
                    sum_y += u64::from(lum);
                }
            }
            Some(max_y <= 24 && (sum_y / 256) <= 18)
        }
        _ => {
            let stride = match actual_out {
                ColorSpace::RGBA | ColorSpace::BGRA | ColorSpace::ARGB => 4usize,
                _ => 3usize,
            };
            if pixels.len() < pixel_count.checked_mul(stride)? {
                return None;
            }
            let mut max_y = 0u8;
            let mut sum_y = 0u64;
            for gy in 0..16usize {
                let y = (((gy * 2 + 1) * h) / 32).min(h - 1);
                for gx in 0..16usize {
                    let x = (((gx * 2 + 1) * w) / 32).min(w - 1);
                    let off = (y * w + x) * stride;
                    let (r, g, b) = (
                        u32::from(pixels[off]),
                        u32::from(pixels[off + 1]),
                        u32::from(pixels[off + 2]),
                    );
                    let lum = ((77 * r + 150 * g + 29 * b) >> 8) as u8;
                    if lum > max_y {
                        max_y = lum;
                    }
                    sum_y += u64::from(lum);
                }
            }
            Some(max_y <= 24 && (sum_y / 256) <= 18)
        }
    }
}

/// Computes target even output dimensions bounded by `max_width x max_height` without upscaling.
pub(crate) fn constrain_nv12_dimensions(
    src_w: u32,
    src_h: u32,
    max_w: u32,
    max_h: u32,
) -> Result<(u32, u32), String> {
    if src_w < 2 || src_h < 2 {
        return Err(format!("JPEG dimensions {src_w}x{src_h} too small for NV12"));
    }
    if src_w > KVM_LIMIT_MAX_IMAGE_DIMENSION || src_h > KVM_LIMIT_MAX_IMAGE_DIMENSION {
        return Err(format!(
            "JPEG dimensions {src_w}x{src_h} exceed max image dimension {KVM_LIMIT_MAX_IMAGE_DIMENSION}"
        ));
    }
    let capped_max_w = (max_w.max(2)) & !1;
    let capped_max_h = (max_h.max(2)) & !1;
    if src_w <= max_w && src_h <= max_h {
        let out_w = (src_w & !1).max(2);
        let out_h = (src_h & !1).max(2);
        return Ok((out_w, out_h));
    }
    let ratio = (capped_max_w as f64 / src_w as f64).min(capped_max_h as f64 / src_h as f64);
    let out_w = (((src_w as f64 * ratio).round() as u32) & !1)
        .max(2)
        .min(capped_max_w);
    let out_h = (((src_h as f64 * ratio).round() as u32) & !1)
        .max(2)
        .min(capped_max_h);
    Ok((out_w, out_h))
}

/// Decodes a JPEG buffer into tight `NV12` (`Y` plane followed by interleaved `Cb, Cr` UV plane),
/// clamping odd dimensions to even and aspect-preserving downscaling if larger than
/// `max_width x max_height`. On Linux this uses statically linked `libjpeg-turbo` planar YUV
/// decoding (falling back to pure-Rust `zune-jpeg` for unsupported colorspaces/subsamplings or
/// decode quirks); on non-Linux targets it uses `zune-jpeg`.
pub fn decode_jpeg_to_nv12(
    jpeg: &[u8],
    max_width: u32,
    max_height: u32,
) -> Result<Nv12Frame, String> {
    let mut scratch = Vec::new();
    #[cfg(target_os = "linux")]
    let mut tj = linux_turbojpeg::FastDecompressor::new();
    #[cfg(target_os = "linux")]
    let res = decode_jpeg_to_nv12_with_worker(&mut tj, jpeg, max_width, max_height, &mut scratch, None);
    #[cfg(not(target_os = "linux"))]
    let res = decode_jpeg_to_nv12_with_worker(jpeg, max_width, max_height, &mut scratch, None);
    res.map(|(frame, _, _, _)| frame)
}

#[cfg(target_os = "linux")]
fn decode_jpeg_to_nv12_with_worker(
    tj: &mut Option<linux_turbojpeg::FastDecompressor>,
    jpeg: &[u8],
    max_width: u32,
    max_height: u32,
    scratch: &mut Vec<u8>,
    pool: Option<&Nv12BufferPool>,
) -> Result<(Nv12Frame, Duration, Duration, &'static str), String> {
    if jpeg.is_empty() {
        return Err("empty JPEG payload".to_string());
    }
    if let Some(ref mut decompressor) = tj {
        match linux_turbojpeg::decode_jpeg_to_nv12_turbojpeg(
            decompressor,
            jpeg,
            max_width,
            max_height,
            scratch,
            pool,
        ) {
            linux_turbojpeg::TurboJpegOutcome::Ok(frame, decode_dur, pack_dur) => {
                return Ok((frame, decode_dur, pack_dur, "turbojpeg"));
            }
            linux_turbojpeg::TurboJpegOutcome::Err(err) => return Err(err),
            linux_turbojpeg::TurboJpegOutcome::FallbackToZune => {}
        }
    }
    decode_jpeg_to_nv12_zune_with_scratch(jpeg, max_width, max_height, scratch, pool)
        .map(|(frame, decode_dur, pack_dur)| (frame, decode_dur, pack_dur, "zune-jpeg"))
}

#[cfg(not(target_os = "linux"))]
fn decode_jpeg_to_nv12_with_worker(
    jpeg: &[u8],
    max_width: u32,
    max_height: u32,
    scratch: &mut Vec<u8>,
    pool: Option<&Nv12BufferPool>,
) -> Result<(Nv12Frame, Duration, Duration, &'static str), String> {
    decode_jpeg_to_nv12_zune_with_scratch(jpeg, max_width, max_height, scratch, pool)
        .map(|(frame, decode_dur, pack_dur)| (frame, decode_dur, pack_dur, "zune-jpeg"))
}

#[cfg(all(test, target_os = "linux"))]
pub(super) use linux_turbojpeg::FastDecompressor as TurboJpegTestDecompressor;

#[cfg(all(test, target_os = "linux"))]
pub(super) fn new_turbojpeg_decompressor_for_test() -> Option<TurboJpegTestDecompressor> {
    linux_turbojpeg::FastDecompressor::new()
}

#[cfg(all(test, target_os = "linux"))]
pub(super) fn select_dct_scaling_factor_for_test(
    src_w: usize,
    src_h: usize,
    dst_w: usize,
    dst_h: usize,
) -> (usize, usize) {
    let factors = turbojpeg::Decompressor::supported_scaling_factors();
    let f = linux_turbojpeg::select_dct_scaling_factor(src_w, src_h, dst_w, dst_h, &factors);
    (f.num(), f.denom())
}

#[cfg(all(test, target_os = "linux"))]
pub(super) fn decode_jpeg_to_nv12_for_test(
    tj: &mut Option<linux_turbojpeg::FastDecompressor>,
    jpeg: &[u8],
    max_width: u32,
    max_height: u32,
    scratch: &mut Vec<u8>,
    pool: Option<&Nv12BufferPool>,
) -> Result<(Nv12Frame, Duration, Duration, &'static str), String> {
    decode_jpeg_to_nv12_with_worker(tj, jpeg, max_width, max_height, scratch, pool)
}

#[cfg(all(test, target_os = "linux"))]
pub(super) fn pack_planar_yuv_to_nv12_for_test(
    y_plane: &[u8],
    y_stride: usize,
    u_plane: &[u8],
    v_plane: &[u8],
    uv_stride: usize,
    src_w: usize,
    src_h: usize,
    dst_w: usize,
    dst_h: usize,
    subsamp: turbojpeg::Subsamp,
    pool: Option<&Nv12BufferPool>,
) -> Result<Vec<u8>, String> {
    linux_turbojpeg::pack_planar_yuv_to_nv12(
        y_plane, y_stride, u_plane, v_plane, uv_stride, src_w, src_h, dst_w, dst_h, subsamp, pool,
    )
}

#[cfg(target_os = "linux")]
mod linux_turbojpeg {
    use super::{checkout_nv12_buf, constrain_nv12_dimensions, Nv12BufferPool, Nv12Frame};
    use std::ffi::c_int;
    use std::time::{Duration, Instant};
    use turbojpeg::{raw, Decompressor, ScalingFactor, Subsamp};

    pub(super) enum TurboJpegOutcome {
        Ok(Nv12Frame, Duration, Duration),
        FallbackToZune,
        Err(String),
    }

    pub(in crate::kvm) struct FastDecompressor {
        handle: raw::tjhandle,
        scaling_factors: Vec<ScalingFactor>,
    }

    // Safety: each FastDecompressor owns an independent tjhandle and is never shared across threads.
    unsafe impl Send for FastDecompressor {}

    impl FastDecompressor {
        pub(super) fn new() -> Option<Self> {
            let handle = unsafe { raw::tj3Init(raw::TJINIT_TJINIT_DECOMPRESS as c_int) };
            if handle.is_null() {
                return None;
            }
            unsafe {
                let _ = raw::tj3Set(handle, raw::TJPARAM_TJPARAM_FASTDCT as c_int, 1);
                let _ = raw::tj3Set(handle, raw::TJPARAM_TJPARAM_FASTUPSAMPLE as c_int, 1);
            }
            let scaling_factors = Decompressor::supported_scaling_factors()
                .into_iter()
                .filter(|f| f.num() > 0 && f.denom() > 0 && f.num() <= f.denom())
                .collect();
            Some(Self {
                handle,
                scaling_factors,
            })
        }
    }

    impl Drop for FastDecompressor {
        fn drop(&mut self) {
            if !self.handle.is_null() {
                unsafe { raw::tj3Destroy(self.handle) };
            }
        }
    }

    /// Selects the smallest supported DCT downscaling factor whose scaled dimensions still
    /// cover `(dst_w, dst_h)` so downscaling happens inside IDCT when possible.
    pub(super) fn select_dct_scaling_factor(
        src_w: usize,
        src_h: usize,
        dst_w: usize,
        dst_h: usize,
        factors: &[ScalingFactor],
    ) -> ScalingFactor {
        if dst_w >= src_w && dst_h >= src_h {
            return ScalingFactor::ONE;
        }
        let mut best = ScalingFactor::ONE;
        let mut best_area = src_w.saturating_mul(src_h);
        for &f in factors {
            if f.num() == 0 || f.denom() == 0 || f.num() > f.denom() {
                continue;
            }
            let sw = f.scale(src_w);
            let sh = f.scale(src_h);
            if sw >= dst_w && sh >= dst_h {
                let area = sw.saturating_mul(sh);
                if area < best_area {
                    best_area = area;
                    best = f;
                }
            }
        }
        best
    }

    #[inline]
    fn align4(n: usize) -> usize {
        (n + 3) & !3
    }

    fn map_tj_header_subsamp(cs: c_int, subsamp_raw: c_int) -> Option<Subsamp> {
        const CS_YCBCR: c_int = raw::TJCS_TJCS_YCbCr as c_int;
        const CS_GRAY: c_int = raw::TJCS_TJCS_GRAY as c_int;
        const SAMP_420: c_int = raw::TJSAMP_TJSAMP_420 as c_int;
        const SAMP_422: c_int = raw::TJSAMP_TJSAMP_422 as c_int;
        const SAMP_444: c_int = raw::TJSAMP_TJSAMP_444 as c_int;
        const SAMP_GRAY: c_int = raw::TJSAMP_TJSAMP_GRAY as c_int;
        match (cs, subsamp_raw) {
            (CS_YCBCR, SAMP_420) => Some(Subsamp::Sub2x2),
            (CS_YCBCR, SAMP_422) => Some(Subsamp::Sub2x1),
            (CS_YCBCR, SAMP_444) => Some(Subsamp::None),
            (CS_GRAY, SAMP_GRAY) => Some(Subsamp::Gray),
            _ => None,
        }
    }

    pub(super) fn decode_jpeg_to_nv12_turbojpeg(
        decompressor: &mut FastDecompressor,
        jpeg: &[u8],
        max_width: u32,
        max_height: u32,
        scratch: &mut Vec<u8>,
        pool: Option<&Nv12BufferPool>,
    ) -> TurboJpegOutcome {
        let decode_started = Instant::now();
        let handle = decompressor.handle;
        let Ok(jpeg_len) = raw::size_t::try_from(jpeg.len()) else {
            return TurboJpegOutcome::FallbackToZune;
        };
        let rc = unsafe { raw::tj3DecompressHeader(handle, jpeg.as_ptr(), jpeg_len) };
        if rc != 0 {
            return TurboJpegOutcome::FallbackToZune;
        }
        let src_w_i = unsafe { raw::tj3Get(handle, raw::TJPARAM_TJPARAM_JPEGWIDTH as c_int) };
        let src_h_i = unsafe { raw::tj3Get(handle, raw::TJPARAM_TJPARAM_JPEGHEIGHT as c_int) };
        let cs = unsafe { raw::tj3Get(handle, raw::TJPARAM_TJPARAM_COLORSPACE as c_int) };
        let subsamp_raw = unsafe { raw::tj3Get(handle, raw::TJPARAM_TJPARAM_SUBSAMP as c_int) };
        let is_lossless =
            unsafe { raw::tj3Get(handle, raw::TJPARAM_TJPARAM_LOSSLESS as c_int) } != 0;

        let (src_w_u32, src_h_u32) = match (u32::try_from(src_w_i).ok(), u32::try_from(src_h_i).ok())
        {
            (Some(w), Some(h)) if w > 0 && h > 0 => (w, h),
            _ => return TurboJpegOutcome::Err("JPEG dimensions invalid or exceed u32".to_string()),
        };
        let (dst_w, dst_h) =
            match constrain_nv12_dimensions(src_w_u32, src_h_u32, max_width, max_height) {
                Ok(dims) => dims,
                Err(e) => return TurboJpegOutcome::Err(e),
            };
        let Some(subsamp) = map_tj_header_subsamp(cs, subsamp_raw) else {
            return TurboJpegOutcome::FallbackToZune;
        };

        let src_w = src_w_u32 as usize;
        let src_h = src_h_u32 as usize;
        let dst_w_us = dst_w as usize;
        let dst_h_us = dst_h as usize;

        let mut factor = if is_lossless {
            ScalingFactor::ONE
        } else {
            select_dct_scaling_factor(
                src_w,
                src_h,
                dst_w_us,
                dst_h_us,
                &decompressor.scaling_factors,
            )
        };
        let raw_factor = raw::tjscalingfactor {
            num: factor.num() as c_int,
            denom: factor.denom() as c_int,
        };
        if unsafe { raw::tj3SetScalingFactor(handle, raw_factor) } != 0 {
            factor = ScalingFactor::ONE;
            let _ = unsafe {
                raw::tj3SetScalingFactor(handle, raw::tjscalingfactor { num: 1, denom: 1 })
            };
        }

        let dec_w = factor.scale(src_w);
        let dec_h = factor.scale(src_h);
        let (Ok(dec_w_i), Ok(dec_h_i)) = (c_int::try_from(dec_w), c_int::try_from(dec_h)) else {
            return TurboJpegOutcome::FallbackToZune;
        };
        let Some(y_out_len) = dst_w_us.checked_mul(dst_h_us) else {
            return TurboJpegOutcome::FallbackToZune;
        };
        let Some(uv_out_len) = dst_w_us.checked_mul(dst_h_us / 2) else {
            return TurboJpegOutcome::FallbackToZune;
        };
        let Some(total_out_len) = y_out_len.checked_add(uv_out_len) else {
            return TurboJpegOutcome::FallbackToZune;
        };

        let (uv_pw, uv_ph) = if subsamp == Subsamp::Gray {
            (0usize, 0usize)
        } else {
            let pw = unsafe { raw::tj3YUVPlaneWidth(1, dec_w_i, subsamp_raw) };
            let ph = unsafe { raw::tj3YUVPlaneHeight(1, dec_h_i, subsamp_raw) };
            if pw <= 0 || ph <= 0 {
                return TurboJpegOutcome::FallbackToZune;
            }
            (pw as usize, ph as usize)
        };
        let uv_stride = if subsamp == Subsamp::Gray {
            0
        } else {
            align4(uv_pw)
        };
        // Allocate full `uv_stride * uv_ph` rows (not `tj3YUVPlaneSize`, which omits trailing
        // padding on the last row) so `chunks_exact(uv_stride * 2)` always processes the last row.
        let uv_len = if subsamp == Subsamp::Gray {
            0usize
        } else {
            let min_len = usize::try_from(unsafe {
                raw::tj3YUVPlaneSize(1, dec_w_i, uv_stride as c_int, dec_h_i, subsamp_raw)
            })
            .unwrap_or(0);
            let Some(full_len) = uv_stride.checked_mul(uv_ph) else {
                return TurboJpegOutcome::FallbackToZune;
            };
            if min_len == 0 || full_len < min_len {
                return TurboJpegOutcome::FallbackToZune;
            }
            full_len
        };

        let zero_copy_y = dec_w == dst_w_us && dec_h == dst_h_us;
        if zero_copy_y {
            let y_stride = dst_w_us;
            let expected_y_len = usize::try_from(unsafe {
                raw::tj3YUVPlaneSize(0, dec_w_i, y_stride as c_int, dec_h_i, subsamp_raw)
            })
            .unwrap_or(0);
            if expected_y_len == 0 || expected_y_len > y_out_len {
                return TurboJpegOutcome::FallbackToZune;
            }
            let Some(scratch_uv_total) = uv_len.checked_mul(2) else {
                return TurboJpegOutcome::FallbackToZune;
            };
            if scratch.len() < scratch_uv_total {
                scratch.resize(scratch_uv_total, 0);
            }
            let mut out = checkout_nv12_buf(pool, total_out_len);
            let (dst_y, dst_uv) = out.split_at_mut(y_out_len);
            let (u_buf, v_buf) = scratch[..scratch_uv_total].split_at_mut(uv_len);
            let mut dst_planes: [*mut u8; 3] = if subsamp == Subsamp::Gray {
                [dst_y.as_mut_ptr(), std::ptr::null_mut(), std::ptr::null_mut()]
            } else {
                [dst_y.as_mut_ptr(), u_buf.as_mut_ptr(), v_buf.as_mut_ptr()]
            };
            let mut strides: [c_int; 3] = [y_stride as c_int, uv_stride as c_int, uv_stride as c_int];
            let dec_rc = unsafe {
                raw::tj3DecompressToYUVPlanes8(
                    handle,
                    jpeg.as_ptr(),
                    jpeg_len,
                    dst_planes.as_mut_ptr(),
                    strides.as_mut_ptr(),
                )
            };
            if dec_rc != 0 {
                if let Some(p) = pool {
                    p.recycle(out);
                }
                return TurboJpegOutcome::FallbackToZune;
            }
            let decode_dur = decode_started.elapsed();

            let pack_started = Instant::now();
            if let Err(_) = pack_uv_planes_to_nv12(
                u_buf,
                v_buf,
                uv_stride,
                dst_uv,
                dst_w_us,
                dst_h_us,
                subsamp,
            ) {
                if let Some(p) = pool {
                    p.recycle(out);
                }
                return TurboJpegOutcome::FallbackToZune;
            }
            let pack_dur = pack_started.elapsed();
            return TurboJpegOutcome::Ok(
                Nv12Frame {
                    width: dst_w,
                    height: dst_h,
                    data: out,
                },
                decode_dur,
                pack_dur,
            );
        }

        // General path: odd dimensions or residual scaling beyond discrete DCT factors.
        let y_stride = align4(dec_w);
        let y_ph = unsafe { raw::tj3YUVPlaneHeight(0, dec_h_i, subsamp_raw) };
        if y_ph <= 0 {
            return TurboJpegOutcome::FallbackToZune;
        }
        let min_y_len = usize::try_from(unsafe {
            raw::tj3YUVPlaneSize(0, dec_w_i, y_stride as c_int, dec_h_i, subsamp_raw)
        })
        .unwrap_or(0);
        let Some(y_len) = y_stride.checked_mul(y_ph as usize) else {
            return TurboJpegOutcome::FallbackToZune;
        };
        if min_y_len == 0 || y_len < min_y_len {
            return TurboJpegOutcome::FallbackToZune;
        }
        let Some(total_scratch) = y_len
            .checked_add(uv_len)
            .and_then(|s| s.checked_add(uv_len))
        else {
            return TurboJpegOutcome::FallbackToZune;
        };
        if scratch.len() < total_scratch {
            scratch.resize(total_scratch, 0);
        }
        let (y_buf, uv_rest) = scratch[..total_scratch].split_at_mut(y_len);
        let (u_buf, v_buf) = uv_rest.split_at_mut(uv_len);
        let mut dst_planes: [*mut u8; 3] = if subsamp == Subsamp::Gray {
            [y_buf.as_mut_ptr(), std::ptr::null_mut(), std::ptr::null_mut()]
        } else {
            [y_buf.as_mut_ptr(), u_buf.as_mut_ptr(), v_buf.as_mut_ptr()]
        };
        let mut strides: [c_int; 3] = [y_stride as c_int, uv_stride as c_int, uv_stride as c_int];
        let dec_rc = unsafe {
            raw::tj3DecompressToYUVPlanes8(
                handle,
                jpeg.as_ptr(),
                jpeg_len,
                dst_planes.as_mut_ptr(),
                strides.as_mut_ptr(),
            )
        };
        if dec_rc != 0 {
            return TurboJpegOutcome::FallbackToZune;
        }
        let decode_dur = decode_started.elapsed();

        let pack_started = Instant::now();
        let data = match pack_planar_yuv_to_nv12(
            y_buf,
            y_stride,
            u_buf,
            v_buf,
            uv_stride,
            dec_w,
            dec_h,
            dst_w_us,
            dst_h_us,
            subsamp,
            pool,
        ) {
            Ok(buf) => buf,
            Err(_) => return TurboJpegOutcome::FallbackToZune,
        };
        let pack_dur = pack_started.elapsed();

        TurboJpegOutcome::Ok(
            Nv12Frame {
                width: dst_w,
                height: dst_h,
                data,
            },
            decode_dur,
            pack_dur,
        )
    }

    fn pack_uv_planes_to_nv12(
        u_plane: &[u8],
        v_plane: &[u8],
        uv_stride: usize,
        dst_uv: &mut [u8],
        dst_w: usize,
        dst_h: usize,
        subsamp: Subsamp,
    ) -> Result<(), String> {
        let half_w = dst_w / 2;
        let half_h = dst_h / 2;
        match subsamp {
            Subsamp::Gray => {
                dst_uv.fill(0x80);
            }
            Subsamp::Sub2x2 => {
                // 4:2:0 planar -> interleaved NV12 UV (8-pair chunks for tight vectorization).
                for ((u_row, v_row), duv_row) in u_plane
                    .chunks_exact(uv_stride)
                    .take(half_h)
                    .zip(v_plane.chunks_exact(uv_stride).take(half_h))
                    .zip(dst_uv.chunks_exact_mut(dst_w))
                {
                    let mut u_chunks = u_row[..half_w].chunks_exact(8);
                    let mut v_chunks = v_row[..half_w].chunks_exact(8);
                    let mut d_chunks = duv_row[..dst_w].chunks_exact_mut(16);
                    for ((uc, vc), dc) in (&mut u_chunks).zip(&mut v_chunks).zip(&mut d_chunks) {
                        dc[0] = uc[0];
                        dc[1] = vc[0];
                        dc[2] = uc[1];
                        dc[3] = vc[1];
                        dc[4] = uc[2];
                        dc[5] = vc[2];
                        dc[6] = uc[3];
                        dc[7] = vc[3];
                        dc[8] = uc[4];
                        dc[9] = vc[4];
                        dc[10] = uc[5];
                        dc[11] = vc[5];
                        dc[12] = uc[6];
                        dc[13] = vc[6];
                        dc[14] = uc[7];
                        dc[15] = vc[7];
                    }
                    for (uv, (&u, &v)) in d_chunks
                        .into_remainder()
                        .chunks_exact_mut(2)
                        .zip(u_chunks.remainder().iter().zip(v_chunks.remainder()))
                    {
                        uv[0] = u;
                        uv[1] = v;
                    }
                }
            }
            Subsamp::Sub2x1 => {
                // 4:2:2 planar (MS2109 native) -> fast single-row (even-row) sampling into NV12 UV
                // in 8-pair chunks, halving chroma DDR3 reads vs 2-row averaging.
                for ((u_pair, v_pair), duv_row) in u_plane
                    .chunks_exact(uv_stride * 2)
                    .take(half_h)
                    .zip(v_plane.chunks_exact(uv_stride * 2).take(half_h))
                    .zip(dst_uv.chunks_exact_mut(dst_w))
                {
                    let u0 = &u_pair[..half_w];
                    let v0 = &v_pair[..half_w];
                    let mut u0_chunks = u0.chunks_exact(8);
                    let mut v0_chunks = v0.chunks_exact(8);
                    let mut d_chunks = duv_row[..dst_w].chunks_exact_mut(16);
                    for ((uc, vc), dc) in (&mut u0_chunks).zip(&mut v0_chunks).zip(&mut d_chunks) {
                        dc[0] = uc[0];
                        dc[1] = vc[0];
                        dc[2] = uc[1];
                        dc[3] = vc[1];
                        dc[4] = uc[2];
                        dc[5] = vc[2];
                        dc[6] = uc[3];
                        dc[7] = vc[3];
                        dc[8] = uc[4];
                        dc[9] = vc[4];
                        dc[10] = uc[5];
                        dc[11] = vc[5];
                        dc[12] = uc[6];
                        dc[13] = vc[6];
                        dc[14] = uc[7];
                        dc[15] = vc[7];
                    }
                    for (uv, (&u, &v)) in d_chunks
                        .into_remainder()
                        .chunks_exact_mut(2)
                        .zip(u0_chunks.remainder().iter().zip(v0_chunks.remainder()))
                    {
                        uv[0] = u;
                        uv[1] = v;
                    }
                }
            }
            Subsamp::None => {
                // 4:4:4 planar -> 2x2 box average into NV12 UV.
                for ((u_pair, v_pair), duv_row) in u_plane
                    .chunks_exact(uv_stride * 2)
                    .take(half_h)
                    .zip(v_plane.chunks_exact(uv_stride * 2).take(half_h))
                    .zip(dst_uv.chunks_exact_mut(dst_w))
                {
                    let (u0, u1) = u_pair.split_at(uv_stride);
                    let (v0, v1) = v_pair.split_at(uv_stride);
                    for (((uv, (u0p, u1p)), v0p), v1p) in duv_row
                        .chunks_exact_mut(2)
                        .zip(u0[..dst_w].chunks_exact(2).zip(u1[..dst_w].chunks_exact(2)))
                        .zip(v0[..dst_w].chunks_exact(2))
                        .zip(v1[..dst_w].chunks_exact(2))
                    {
                        let u_avg = (u16::from(u0p[0])
                            + u16::from(u0p[1])
                            + u16::from(u1p[0])
                            + u16::from(u1p[1])
                            + 2)
                            >> 2;
                        let v_avg = (u16::from(v0p[0])
                            + u16::from(v0p[1])
                            + u16::from(v1p[0])
                            + u16::from(v1p[1])
                            + 2)
                            >> 2;
                        uv[0] = u_avg as u8;
                        uv[1] = v_avg as u8;
                    }
                }
            }
            _ => return Err(format!("unsupported TurboJPEG subsampling: {subsamp:?}")),
        }
        Ok(())
    }

    #[allow(clippy::too_many_arguments)]
    pub(super) fn pack_planar_yuv_to_nv12(
        y_plane: &[u8],
        y_stride: usize,
        u_plane: &[u8],
        v_plane: &[u8],
        uv_stride: usize,
        src_w: usize,
        src_h: usize,
        dst_w: usize,
        dst_h: usize,
        subsamp: Subsamp,
        pool: Option<&Nv12BufferPool>,
    ) -> Result<Vec<u8>, String> {
        if !matches!(
            subsamp,
            Subsamp::Gray | Subsamp::Sub2x2 | Subsamp::Sub2x1 | Subsamp::None
        ) {
            return Err(format!("unsupported TurboJPEG subsampling: {subsamp:?}"));
        }
        let y_out_len = dst_w
            .checked_mul(dst_h)
            .ok_or_else(|| "NV12 Y plane overflow".to_string())?;
        let uv_out_len = dst_w
            .checked_mul(dst_h / 2)
            .ok_or_else(|| "NV12 UV plane overflow".to_string())?;
        let mut out = checkout_nv12_buf(pool, y_out_len + uv_out_len);
        let (dst_y, dst_uv) = out.split_at_mut(y_out_len);

        let direct_1to1 = dst_w <= src_w
            && dst_h <= src_h
            && (src_w & !1) == dst_w
            && (src_h & !1) == dst_h;

        if direct_1to1 {
            // Y plane: single contiguous memcpy when unpadded, otherwise row-by-row.
            if y_stride == dst_w {
                dst_y.copy_from_slice(&y_plane[..y_out_len]);
            } else {
                for (sy, dy_row) in y_plane
                    .chunks_exact(y_stride)
                    .take(dst_h)
                    .zip(dst_y.chunks_exact_mut(dst_w))
                {
                    dy_row.copy_from_slice(&sy[..dst_w]);
                }
            }
            pack_uv_planes_to_nv12(u_plane, v_plane, uv_stride, dst_uv, dst_w, dst_h, subsamp)?;
            return Ok(out);
        }

        // Nearest-pixel planar downscaling path matching constrain_nv12_dimensions.
        let x_map: Vec<usize> = (0..dst_w)
            .map(|dx| ((dx * src_w) / dst_w).min(src_w - 1))
            .collect();
        for dy in 0..dst_h {
            let sy = ((dy * src_h) / dst_h).min(src_h - 1);
            let src_row = &y_plane[sy * y_stride..];
            let dst_row = &mut dst_y[dy * dst_w..(dy + 1) * dst_w];
            for (dx, &sx) in x_map.iter().enumerate() {
                dst_row[dx] = src_row[sx];
            }
        }

        let half_w = dst_w / 2;
        let half_h = dst_h / 2;
        match subsamp {
            Subsamp::Gray => {
                dst_uv.fill(0x80);
            }
            Subsamp::Sub2x2 => {
                let src_uv_w = src_w.div_ceil(2);
                let src_uv_h = src_h.div_ceil(2);
                let cx_map: Vec<usize> = (0..half_w)
                    .map(|cx| (x_map[cx * 2] / 2).min(src_uv_w - 1))
                    .collect();
                for cy in 0..half_h {
                    let sy = (((cy * 2) * src_h) / dst_h / 2).min(src_uv_h - 1);
                    let u_row = &u_plane[sy * uv_stride..];
                    let v_row = &v_plane[sy * uv_stride..];
                    let duv = &mut dst_uv[cy * dst_w..(cy + 1) * dst_w];
                    for (cx, &sx) in cx_map.iter().enumerate() {
                        duv[cx * 2] = u_row[sx];
                        duv[cx * 2 + 1] = v_row[sx];
                    }
                }
            }
            Subsamp::Sub2x1 => {
                let src_uv_w = src_w.div_ceil(2);
                let cx_map: Vec<usize> = (0..half_w)
                    .map(|cx| (x_map[cx * 2] / 2).min(src_uv_w - 1))
                    .collect();
                for cy in 0..half_h {
                    let sy0 = (((cy * 2) * src_h) / dst_h).min(src_h - 1);
                    let u0 = &u_plane[sy0 * uv_stride..];
                    let v0 = &v_plane[sy0 * uv_stride..];
                    let duv = &mut dst_uv[cy * dst_w..(cy + 1) * dst_w];
                    for (cx, &sx) in cx_map.iter().enumerate() {
                        duv[cx * 2] = u0[sx];
                        duv[cx * 2 + 1] = v0[sx];
                    }
                }
            }
            Subsamp::None => {
                for cy in 0..half_h {
                    let sy0 = (((cy * 2) * src_h) / dst_h).min(src_h - 1);
                    let sy1 = (((cy * 2 + 1) * src_h) / dst_h).min(src_h - 1);
                    let u0 = &u_plane[sy0 * uv_stride..];
                    let u1 = &u_plane[sy1 * uv_stride..];
                    let v0 = &v_plane[sy0 * uv_stride..];
                    let v1 = &v_plane[sy1 * uv_stride..];
                    let duv = &mut dst_uv[cy * dst_w..(cy + 1) * dst_w];
                    for cx in 0..half_w {
                        let sx0 = x_map[cx * 2];
                        let sx1 = x_map[cx * 2 + 1];
                        let u_avg = (u16::from(u0[sx0])
                            + u16::from(u0[sx1])
                            + u16::from(u1[sx0])
                            + u16::from(u1[sx1])
                            + 2)
                            >> 2;
                        let v_avg = (u16::from(v0[sx0])
                            + u16::from(v0[sx1])
                            + u16::from(v1[sx0])
                            + u16::from(v1[sx1])
                            + 2)
                            >> 2;
                        duv[cx * 2] = u_avg as u8;
                        duv[cx * 2 + 1] = v_avg as u8;
                    }
                }
            }
            _ => return Err(format!("unsupported TurboJPEG subsampling: {subsamp:?}")),
        }

        Ok(out)
    }
}

fn decode_jpeg_to_nv12_zune_with_scratch(
    jpeg: &[u8],
    max_width: u32,
    max_height: u32,
    scratch: &mut Vec<u8>,
    pool: Option<&Nv12BufferPool>,
) -> Result<(Nv12Frame, Duration, Duration), String> {
    if jpeg.is_empty() {
        return Err("empty JPEG payload".to_string());
    }

    let decode_started = Instant::now();
    let base_options = DecoderOptions::default()
        .set_max_width(KVM_LIMIT_MAX_IMAGE_DIMENSION as usize)
        .set_max_height(KVM_LIMIT_MAX_IMAGE_DIMENSION as usize);
    let mut dec = JpegDecoder::new_with_options(jpeg, base_options);
    dec.decode_headers()
        .map_err(|e| format!("zune-jpeg header error: {e:?}"))?;
    let info = dec
        .info()
        .ok_or_else(|| "zune-jpeg missing image info".to_string())?;
    let src_w = u32::from(info.width);
    let src_h = u32::from(info.height);
    let (dst_w, dst_h) = constrain_nv12_dimensions(src_w, src_h, max_width, max_height)?;
    let input_cs = dec.get_input_colorspace();

    let requested_out = match input_cs {
        Some(ColorSpace::Luma) => ColorSpace::Luma,
        Some(ColorSpace::YCbCr) => ColorSpace::YCbCr,
        _ => ColorSpace::RGB,
    };

    dec.set_options(base_options.jpeg_set_out_colorspace(requested_out));
    let needed = dec
        .output_buffer_size()
        .ok_or_else(|| "zune-jpeg missing output buffer size".to_string())?;
    if scratch.len() < needed {
        scratch.resize(needed, 0);
    }
    dec.decode_into(&mut scratch[..needed])
        .map_err(|e| format!("zune-jpeg decode error: {e:?}"))?;
    let decode_dur = decode_started.elapsed();
    let actual_out = dec.get_output_colorspace().unwrap_or(requested_out);
    let pixels = &scratch[..needed];

    let pack_started = Instant::now();
    let data = match actual_out {
        ColorSpace::YCbCr => pack_ycbcr_interleaved_to_nv12(
            pixels,
            src_w as usize,
            src_h as usize,
            dst_w as usize,
            dst_h as usize,
            pool,
        )?,
        ColorSpace::Luma => pack_luma_to_nv12(
            pixels,
            src_w as usize,
            src_h as usize,
            dst_w as usize,
            dst_h as usize,
            pool,
        )?,
        ColorSpace::RGB => pack_rgb_to_nv12(
            pixels,
            src_w as usize,
            src_h as usize,
            dst_w as usize,
            dst_h as usize,
            pool,
        )?,
        other => {
            return Err(format!("unsupported zune-jpeg output colorspace: {other:?}"));
        }
    };
    let pack_dur = pack_started.elapsed();

    Ok((
        Nv12Frame {
            width: dst_w,
            height: dst_h,
            data,
        },
        decode_dur,
        pack_dur,
    ))
}

pub(super) fn compute_native_service_duration(
    hw_dur: Duration,
    decode_dur: Duration,
    pack_dur: Duration,
    decode_workers: usize,
) -> Duration {
    let parallel_decode = (decode_dur + pack_dur).div_f64(decode_workers.max(1) as f64);
    hw_dur.max(parallel_decode)
}

pub(super) fn select_native_au_duration(
    is_cold_start_au: bool,
    reported_service_dur: Option<Duration>,
    in_flight_dur: Duration,
    prev_au_elapsed: Option<Duration>,
    had_backlog: bool,
) -> Option<Duration> {
    if is_cold_start_au {
        return None;
    }
    if let Some(service_dur) = reported_service_dur {
        return Some(service_dur);
    }
    if !had_backlog {
        return Some(in_flight_dur);
    }
    prev_au_elapsed.map(|prev| prev.min(in_flight_dur))
}

fn alloc_nv12(pool: Option<&Nv12BufferPool>, dst_w: usize, dst_h: usize) -> (Vec<u8>, usize) {
    let y_len = dst_w * dst_h;
    let total = y_len + dst_w * (dst_h / 2);
    (checkout_nv12_buf(pool, total), y_len)
}

fn pack_ycbcr_interleaved_to_nv12(
    src: &[u8],
    src_w: usize,
    src_h: usize,
    dst_w: usize,
    dst_h: usize,
    pool: Option<&Nv12BufferPool>,
) -> Result<Vec<u8>, String> {
    let expected = src_w.saturating_mul(src_h).saturating_mul(3);
    if src.len() < expected {
        return Err(format!(
            "YCbCr buffer underflow: got {} expected >= {}",
            src.len(),
            expected
        ));
    }
    let (mut out, y_len) = alloc_nv12(pool, dst_w, dst_h);
    let (y_plane, uv_plane) = out.split_at_mut(y_len);
    let row_stride = src_w * 3;

    if dst_w <= src_w && dst_h <= src_h && (src_w & !1) == dst_w && (src_h & !1) == dst_h {
        // Direct 1:1 path (zero resize; crops at most 1 odd border pixel cleanly).
        // Chunk both source row-pairs and destination planes once per pair of rows to
        // eliminate redundant per-row bounds checks in pure safe Rust.
        let dst_w3 = dst_w * 3;
        let half_h = dst_h / 2;
        let src_pair_stride = row_stride * 2;
        for ((src_pair, dst_y_pair), duv) in src
            .chunks_exact(src_pair_stride)
            .take(half_h)
            .zip(y_plane.chunks_exact_mut(dst_w * 2))
            .zip(uv_plane.chunks_exact_mut(dst_w))
        {
            let (srow0, srow1) = src_pair.split_at(row_stride);
            let r0 = &srow0[..dst_w3];
            let r1 = &srow1[..dst_w3];
            let (dy0, dy1) = dst_y_pair.split_at_mut(dst_w);

            for (((p0, p1), (o0, o1)), uv) in r0
                .chunks_exact(6)
                .zip(r1.chunks_exact(6))
                .zip(dy0.chunks_exact_mut(2).zip(dy1.chunks_exact_mut(2)))
                .zip(duv.chunks_exact_mut(2))
            {
                o0[0] = p0[0];
                o0[1] = p0[3];
                o1[0] = p1[0];
                o1[1] = p1[3];

                let cb = (u16::from(p0[1])
                    + u16::from(p0[4])
                    + u16::from(p1[1])
                    + u16::from(p1[4])
                    + 2)
                    >> 2;
                let cr = (u16::from(p0[2])
                    + u16::from(p0[5])
                    + u16::from(p1[2])
                    + u16::from(p1[5])
                    + 2)
                    >> 2;
                uv[0] = cb as u8;
                uv[1] = cr as u8;
            }
        }
        return Ok(out);
    }

    // Fast nearest-pixel downscaling path when source dimensions exceed maxWidth/maxHeight.
    let x_map: Vec<usize> = (0..dst_w)
        .map(|dx| ((dx * src_w) / dst_w).min(src_w - 1))
        .collect();
    for dy in 0..dst_h {
        let sy = ((dy * src_h) / dst_h).min(src_h - 1);
        let src_row = &src[sy * row_stride..];
        let dst_row = &mut y_plane[dy * dst_w..(dy + 1) * dst_w];
        for (dx, &sx) in x_map.iter().enumerate() {
            dst_row[dx] = src_row[sx * 3];
        }
    }
    for cy in 0..(dst_h / 2) {
        let sy0 = (((cy * 2) * src_h) / dst_h).min(src_h - 1);
        let sy1 = (((cy * 2 + 1) * src_h) / dst_h).min(src_h - 1);
        let r0 = &src[sy0 * row_stride..];
        let r1 = &src[sy1 * row_stride..];
        let duv = &mut uv_plane[cy * dst_w..(cy + 1) * dst_w];
        for cx in 0..(dst_w / 2) {
            let sx0 = x_map[cx * 2] * 3;
            let sx1 = x_map[cx * 2 + 1] * 3;
            let cb = (u16::from(r0[sx0 + 1])
                + u16::from(r0[sx1 + 1])
                + u16::from(r1[sx0 + 1])
                + u16::from(r1[sx1 + 1])
                + 2)
                >> 2;
            let cr = (u16::from(r0[sx0 + 2])
                + u16::from(r0[sx1 + 2])
                + u16::from(r1[sx0 + 2])
                + u16::from(r1[sx1 + 2])
                + 2)
                >> 2;
            duv[cx * 2] = cb as u8;
            duv[cx * 2 + 1] = cr as u8;
        }
    }
    Ok(out)
}

fn pack_luma_to_nv12(
    src: &[u8],
    src_w: usize,
    src_h: usize,
    dst_w: usize,
    dst_h: usize,
    pool: Option<&Nv12BufferPool>,
) -> Result<Vec<u8>, String> {
    let expected = src_w.saturating_mul(src_h);
    if src.len() < expected {
        return Err(format!(
            "Luma buffer underflow: got {} expected >= {}",
            src.len(),
            expected
        ));
    }
    let (mut out, y_len) = alloc_nv12(pool, dst_w, dst_h);
    let (y_plane, uv_plane) = out.split_at_mut(y_len);
    if dst_w <= src_w && dst_h <= src_h && (src_w & !1) == dst_w && (src_h & !1) == dst_h {
        for y in 0..dst_h {
            y_plane[y * dst_w..(y + 1) * dst_w]
                .copy_from_slice(&src[y * src_w..y * src_w + dst_w]);
        }
    } else {
        for dy in 0..dst_h {
            let sy = ((dy * src_h) / dst_h).min(src_h - 1);
            let dst_row = &mut y_plane[dy * dst_w..(dy + 1) * dst_w];
            let src_row = &src[sy * src_w..];
            for dx in 0..dst_w {
                let sx = ((dx * src_w) / dst_w).min(src_w - 1);
                dst_row[dx] = src_row[sx];
            }
        }
    }
    uv_plane.fill(0x80);
    Ok(out)
}

#[inline]
fn rgb_to_ycbcr_bt601(r: u8, g: u8, b: u8) -> (u8, u8, u8) {
    let r = i32::from(r);
    let g = i32::from(g);
    let b = i32::from(b);
    let y = (((66 * r + 129 * g + 25 * b + 128) >> 8) + 16).clamp(0, 255) as u8;
    let cb = (((-38 * r - 74 * g + 112 * b + 128) >> 8) + 128).clamp(0, 255) as u8;
    let cr = (((112 * r - 94 * g - 18 * b + 128) >> 8) + 128).clamp(0, 255) as u8;
    (y, cb, cr)
}

fn pack_rgb_to_nv12(
    src: &[u8],
    src_w: usize,
    src_h: usize,
    dst_w: usize,
    dst_h: usize,
    pool: Option<&Nv12BufferPool>,
) -> Result<Vec<u8>, String> {
    let expected = src_w.saturating_mul(src_h).saturating_mul(3);
    if src.len() < expected {
        return Err(format!(
            "RGB buffer underflow: got {} expected >= {}",
            src.len(),
            expected
        ));
    }
    let (mut out, y_len) = alloc_nv12(pool, dst_w, dst_h);
    let (y_plane, uv_plane) = out.split_at_mut(y_len);
    let row_stride = src_w * 3;
    let x_map: Vec<usize> = (0..dst_w)
        .map(|dx| ((dx * src_w) / dst_w).min(src_w - 1))
        .collect();
    for cy in 0..(dst_h / 2) {
        let sy0 = (((cy * 2) * src_h) / dst_h).min(src_h - 1);
        let sy1 = (((cy * 2 + 1) * src_h) / dst_h).min(src_h - 1);
        let r0 = &src[sy0 * row_stride..];
        let r1 = &src[sy1 * row_stride..];
        let (dy0, dy1) = y_plane[(cy * 2) * dst_w..(cy * 2 + 2) * dst_w].split_at_mut(dst_w);
        let duv = &mut uv_plane[cy * dst_w..(cy + 1) * dst_w];
        for cx in 0..(dst_w / 2) {
            let sx0 = x_map[cx * 2] * 3;
            let sx1 = x_map[cx * 2 + 1] * 3;
            let (y00, cb00, cr00) = rgb_to_ycbcr_bt601(r0[sx0], r0[sx0 + 1], r0[sx0 + 2]);
            let (y10, cb10, cr10) = rgb_to_ycbcr_bt601(r0[sx1], r0[sx1 + 1], r0[sx1 + 2]);
            let (y01, cb01, cr01) = rgb_to_ycbcr_bt601(r1[sx0], r1[sx0 + 1], r1[sx0 + 2]);
            let (y11, cb11, cr11) = rgb_to_ycbcr_bt601(r1[sx1], r1[sx1 + 1], r1[sx1 + 2]);
            dy0[cx * 2] = y00;
            dy0[cx * 2 + 1] = y10;
            dy1[cx * 2] = y01;
            dy1[cx * 2 + 1] = y11;
            duv[cx * 2] =
                ((u16::from(cb00) + u16::from(cb10) + u16::from(cb01) + u16::from(cb11) + 2) >> 2)
                    as u8;
            duv[cx * 2 + 1] =
                ((u16::from(cr00) + u16::from(cr10) + u16::from(cr01) + u16::from(cr11) + 2) >> 2)
                    as u8;
        }
    }
    Ok(out)
}

#[cfg(target_os = "linux")]
mod linux_v4l2 {
    use super::*;
    use std::collections::BTreeMap;
    use std::ffi::{c_int, c_void, CString};
    use std::os::unix::ffi::OsStrExt;
    use std::os::unix::io::{FromRawFd, OwnedFd};
    use std::sync::atomic::{AtomicBool, AtomicU64, AtomicUsize, Ordering};
    use std::sync::Arc;
    use std::thread::JoinHandle;

    const V4L2_CAP_VIDEO_M2M_MPLANE: u32 = 0x0000_4000;
    const V4L2_CAP_STREAMING: u32 = 0x0400_0000;
    const V4L2_CAP_DEVICE_CAPS: u32 = 0x8000_0000;

    const V4L2_BUF_TYPE_VIDEO_CAPTURE_MPLANE: u32 = 9;
    const V4L2_BUF_TYPE_VIDEO_OUTPUT_MPLANE: u32 = 10;
    const V4L2_MEMORY_MMAP: u32 = 1;
    const V4L2_FIELD_NONE: u32 = 1;
    const V4L2_COLORSPACE_REC709: u32 = 3;
    const V4L2_BUF_FLAG_ERROR: u32 = 0x0000_0040;

    const V4L2_PIX_FMT_NV12: u32 = u32::from_le_bytes(*b"NV12");
    const V4L2_PIX_FMT_H264: u32 = u32::from_le_bytes(*b"H264");

    const V4L2_CTRL_CLASS_CODEC: u32 = 0x0099_0000;
    const V4L2_CID_CODEC_BASE: u32 = V4L2_CTRL_CLASS_CODEC | 0x0900;
    const V4L2_CID_MPEG_VIDEO_GOP_SIZE: u32 = V4L2_CID_CODEC_BASE + 203;
    const V4L2_CID_MPEG_VIDEO_BITRATE: u32 = V4L2_CID_CODEC_BASE + 207;
    const V4L2_CID_MPEG_VIDEO_HEADER_MODE: u32 = V4L2_CID_CODEC_BASE + 216;
    const V4L2_CID_MPEG_VIDEO_FORCE_KEY_FRAME: u32 = V4L2_CID_CODEC_BASE + 229;
    const V4L2_CID_MPEG_VIDEO_H264_I_FRAME_QP: u32 = V4L2_CID_CODEC_BASE + 350;
    const V4L2_CID_MPEG_VIDEO_H264_P_FRAME_QP: u32 = V4L2_CID_CODEC_BASE + 351;
    const V4L2_CID_MPEG_VIDEO_PREPEND_SPSPPS_TO_IDR: u32 = V4L2_CID_CODEC_BASE + 644;
    const V4L2_MPEG_VIDEO_HEADER_MODE_JOINED_WITH_1ST_FRAME: i32 = 1;
    const DEFAULT_H264_I_FRAME_QP: i32 = 28;
    const DEFAULT_H264_P_FRAME_QP: i32 = 30;

    const VIDEO_MAX_PLANES: usize = 8;
    const NBUFS: usize = 2;
    const DEFAULT_DECODE_WORKERS: usize = 2;
    const POLL_SLICE_MS: i32 = 20;
    const PERF_LOG_INTERVAL: Duration = Duration::from_secs(30);

    const IOC_NONE: u32 = 0;
    const IOC_WRITE: u32 = 1;
    const IOC_READ: u32 = 2;

    const fn ioc(dir: u32, ty: u8, nr: u8, size: usize) -> libc::Ioctl {
        ((dir << 30) | ((size as u32) << 16) | ((ty as u32) << 8) | (nr as u32)) as libc::Ioctl
    }

    const VIDIOC_QUERYCAP: libc::Ioctl = ioc(IOC_READ, b'V', 0, std::mem::size_of::<V4l2Capability>());
    const VIDIOC_ENUM_FMT: libc::Ioctl = ioc(IOC_READ | IOC_WRITE, b'V', 2, std::mem::size_of::<V4l2FmtDesc>());
    const VIDIOC_S_FMT: libc::Ioctl = ioc(IOC_READ | IOC_WRITE, b'V', 5, std::mem::size_of::<V4l2Format>());
    const VIDIOC_REQBUFS: libc::Ioctl = ioc(IOC_READ | IOC_WRITE, b'V', 8, std::mem::size_of::<V4l2RequestBuffers>());
    const VIDIOC_QUERYBUF: libc::Ioctl = ioc(IOC_READ | IOC_WRITE, b'V', 9, std::mem::size_of::<V4l2Buffer>());
    const VIDIOC_QBUF: libc::Ioctl = ioc(IOC_READ | IOC_WRITE, b'V', 15, std::mem::size_of::<V4l2Buffer>());
    const VIDIOC_DQBUF: libc::Ioctl = ioc(IOC_READ | IOC_WRITE, b'V', 17, std::mem::size_of::<V4l2Buffer>());
    const VIDIOC_STREAMON: libc::Ioctl = ioc(IOC_WRITE, b'V', 18, std::mem::size_of::<u32>());
    const VIDIOC_STREAMOFF: libc::Ioctl = ioc(IOC_WRITE, b'V', 19, std::mem::size_of::<u32>());
    const VIDIOC_S_EXT_CTRLS: libc::Ioctl = ioc(IOC_READ | IOC_WRITE, b'V', 72, std::mem::size_of::<V4l2ExtControls>());

    #[cfg(target_pointer_width = "32")]
    const VIDIOC_QUERYBUF_TIME32: libc::Ioctl =
        ioc(IOC_READ | IOC_WRITE, b'V', 9, std::mem::size_of::<V4l2BufferTime32>());
    #[cfg(target_pointer_width = "32")]
    const VIDIOC_QBUF_TIME32: libc::Ioctl =
        ioc(IOC_READ | IOC_WRITE, b'V', 15, std::mem::size_of::<V4l2BufferTime32>());
    #[cfg(target_pointer_width = "32")]
    const VIDIOC_DQBUF_TIME32: libc::Ioctl =
        ioc(IOC_READ | IOC_WRITE, b'V', 17, std::mem::size_of::<V4l2BufferTime32>());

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

    #[repr(C, packed)]
    #[derive(Clone, Copy, Default)]
    struct V4l2PlanePixFormat {
        sizeimage: u32,
        bytesperline: u32,
        reserved: [u16; 6],
    }

    #[repr(C, packed)]
    #[derive(Clone, Copy)]
    struct V4l2PixFormatMplane {
        width: u32,
        height: u32,
        pixelformat: u32,
        field: u32,
        colorspace: u32,
        plane_fmt: [V4l2PlanePixFormat; VIDEO_MAX_PLANES],
        num_planes: u8,
        flags: u8,
        ycbcr_enc: u8,
        quantization: u8,
        xfer_func: u8,
        reserved: [u8; 7],
    }

    #[repr(C)]
    #[derive(Clone, Copy)]
    union V4l2FormatUnion {
        pix_mp: V4l2PixFormatMplane,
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
    union V4l2PlaneMem {
        mem_offset: u32,
        userptr: libc::c_ulong,
        fd: i32,
    }

    #[repr(C)]
    #[derive(Clone, Copy)]
    struct V4l2Plane {
        bytesused: u32,
        length: u32,
        m: V4l2PlaneMem,
        data_offset: u32,
        reserved: [u32; 11],
    }

    #[repr(C)]
    #[derive(Clone, Copy)]
    union V4l2BufferMem {
        offset: u32,
        userptr: libc::c_ulong,
        planes: *mut V4l2Plane,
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

    #[repr(C, packed)]
    #[derive(Clone, Copy)]
    struct V4l2ExtControl {
        id: u32,
        size: u32,
        reserved2: [u32; 1],
        value: V4l2ExtControlValue,
    }

    #[repr(C, packed)]
    #[derive(Clone, Copy)]
    union V4l2ExtControlValue {
        value: i32,
        value64: i64,
        ptr: *mut c_void,
    }

    #[repr(C)]
    #[derive(Clone, Copy)]
    struct V4l2ExtControls {
        which: u32,
        count: u32,
        error_idx: u32,
        request_fd: i32,
        reserved: [u32; 1],
        controls: *mut V4l2ExtControl,
    }

    fn zero_plane() -> V4l2Plane {
        V4l2Plane {
            bytesused: 0,
            length: 0,
            m: V4l2PlaneMem { mem_offset: 0 },
            data_offset: 0,
            reserved: [0; 11],
        }
    }

    fn zero_buffer(buf_type: u32, index: u32, planes: &mut [V4l2Plane; 1]) -> V4l2Buffer {
        V4l2Buffer {
            index,
            buf_type,
            bytesused: 0,
            flags: 0,
            field: V4L2_FIELD_NONE,
            timestamp: libc::timeval {
                tv_sec: 0,
                tv_usec: 0,
            },
            timecode: V4l2Timecode::default(),
            sequence: 0,
            memory: V4L2_MEMORY_MMAP,
            m: V4l2BufferMem {
                planes: planes.as_mut_ptr(),
            },
            length: 1,
            reserved2: 0,
            request_fd: 0,
        }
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

    fn is_would_block(err: &std::io::Error) -> bool {
        err.kind() == std::io::ErrorKind::WouldBlock
            || err.raw_os_error() == Some(libc::EAGAIN)
    }

    struct MmapRegion {
        ptr: *mut c_void,
        len: usize,
        mem_offset: u32,
    }

    unsafe impl Send for MmapRegion {}

    impl MmapRegion {
        fn as_slice(&self) -> &[u8] {
            unsafe { std::slice::from_raw_parts(self.ptr as *const u8, self.len) }
        }

        fn as_mut_slice(&mut self) -> &mut [u8] {
            unsafe { std::slice::from_raw_parts_mut(self.ptr as *mut u8, self.len) }
        }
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

    struct M2mSession {
        fd: OwnedFd,
        use_time32: bool,
        width: u32,
        height: u32,
        out_stride: u32,
        out_bufs: Vec<MmapRegion>,
        out_queued: Vec<bool>,
        cap_bufs: Vec<MmapRegion>,
        streaming: bool,
    }

    impl M2mSession {
        fn open_verified(path: &Path, gop: u32, max_bitrate_kbps: u32) -> Result<Self, String> {
            let c_path = CString::new(path.as_os_str().as_bytes())
                .map_err(|_| format!("invalid device path {}", path.display()))?;
            let raw_fd = unsafe {
                libc::open(
                    c_path.as_ptr(),
                    libc::O_RDWR | libc::O_NONBLOCK | libc::O_CLOEXEC,
                )
            };
            if raw_fd < 0 {
                return Err(format!(
                    "open {} failed: {}",
                    path.display(),
                    std::io::Error::last_os_error()
                ));
            }
            let fd = unsafe { OwnedFd::from_raw_fd(raw_fd) };
            let session = Self {
                fd,
                use_time32: false,
                width: 0,
                height: 0,
                out_stride: 0,
                out_bufs: Vec::new(),
                out_queued: Vec::new(),
                cap_bufs: Vec::new(),
                streaming: false,
            };
            session.verify_caps(path)?;
            session.configure_controls(gop, max_bitrate_kbps);
            Ok(session)
        }

        fn open(
            path: &Path,
            width: u32,
            height: u32,
            gop: u32,
            max_bitrate_kbps: u32,
            nbufs: usize,
        ) -> Result<Self, String> {
            let mut session = Self::open_verified(path, gop, max_bitrate_kbps)?;
            session.configure_pipeline(width, height, nbufs)?;
            Ok(session)
        }

        fn raw_fd(&self) -> c_int {
            use std::os::unix::io::AsRawFd;
            self.fd.as_raw_fd()
        }

        fn verify_caps(&self, path: &Path) -> Result<(), String> {
            let mut cap: V4l2Capability = unsafe { std::mem::zeroed() };
            xioctl(self.raw_fd(), VIDIOC_QUERYCAP, &mut cap as *mut _ as *mut c_void)
                .map_err(|e| format!("VIDIOC_QUERYCAP {} failed: {e}", path.display()))?;
            let effective_caps = if (cap.capabilities & V4L2_CAP_DEVICE_CAPS) != 0 {
                cap.device_caps
            } else {
                cap.capabilities
            };
            if (effective_caps & V4L2_CAP_VIDEO_M2M_MPLANE) == 0
                || (effective_caps & V4L2_CAP_STREAMING) == 0
            {
                return Err(format!(
                    "{} is not a streaming V4L2 M2M MPLANE device (caps=0x{:08x})",
                    path.display(),
                    effective_caps
                ));
            }
            if !self.supports_format(V4L2_BUF_TYPE_VIDEO_OUTPUT_MPLANE, V4L2_PIX_FMT_NV12) {
                return Err(format!("{} does not support NV12 OUTPUT_MPLANE", path.display()));
            }
            if !self.supports_format(V4L2_BUF_TYPE_VIDEO_CAPTURE_MPLANE, V4L2_PIX_FMT_H264) {
                return Err(format!("{} does not support H264 CAPTURE_MPLANE", path.display()));
            }
            Ok(())
        }

        fn supports_format(&self, buf_type: u32, fourcc: u32) -> bool {
            let mut index = 0u32;
            loop {
                let mut desc: V4l2FmtDesc = unsafe { std::mem::zeroed() };
                desc.index = index;
                desc.buf_type = buf_type;
                match xioctl(self.raw_fd(), VIDIOC_ENUM_FMT, &mut desc as *mut _ as *mut c_void) {
                    Ok(()) => {
                        if desc.pixelformat == fourcc {
                            return true;
                        }
                        index = index.saturating_add(1);
                    }
                    Err(_) => return false,
                }
            }
        }

        fn try_set_ext_ctrl(&self, id: u32, value: i32) -> bool {
            let mut ctrl = V4l2ExtControl {
                id,
                size: 0,
                reserved2: [0],
                value: V4l2ExtControlValue { value },
            };
            let mut ctrls = V4l2ExtControls {
                which: V4L2_CTRL_CLASS_CODEC,
                count: 1,
                error_idx: 0,
                request_fd: 0,
                reserved: [0],
                controls: &mut ctrl,
            };
            xioctl(
                self.raw_fd(),
                VIDIOC_S_EXT_CTRLS,
                &mut ctrls as *mut _ as *mut c_void,
            )
            .is_ok()
        }

        fn configure_controls(&self, gop: u32, max_bitrate_kbps: u32) {
            // Note: DO NOT touch V4L2_CID_MPEG_VIDEO_BITRATE_MODE so driver keeps
            // default Constant Quality (e.g. meson-venc BITRATE_MODE=0 VBR drops frames).
            let _ = self.try_set_ext_ctrl(V4L2_CID_MPEG_VIDEO_PREPEND_SPSPPS_TO_IDR, 1);
            let _ = self.try_set_ext_ctrl(
                V4L2_CID_MPEG_VIDEO_HEADER_MODE,
                V4L2_MPEG_VIDEO_HEADER_MODE_JOINED_WITH_1ST_FRAME,
            );
            let _ = self.try_set_ext_ctrl(V4L2_CID_MPEG_VIDEO_GOP_SIZE, gop.clamp(1, 300) as i32);
            if max_bitrate_kbps > 0 {
                let target_bps = (max_bitrate_kbps as i32).saturating_mul(1_000);
                let _ = self.try_set_ext_ctrl(V4L2_CID_MPEG_VIDEO_BITRATE, target_bps);
            }
            let _ = self.try_set_ext_ctrl(V4L2_CID_MPEG_VIDEO_H264_I_FRAME_QP, DEFAULT_H264_I_FRAME_QP);
            let _ = self.try_set_ext_ctrl(V4L2_CID_MPEG_VIDEO_H264_P_FRAME_QP, DEFAULT_H264_P_FRAME_QP);
        }

        fn teardown_buffers(&mut self) {
            if self.streaming {
                let mut t_out = V4L2_BUF_TYPE_VIDEO_OUTPUT_MPLANE;
                let mut t_cap = V4L2_BUF_TYPE_VIDEO_CAPTURE_MPLANE;
                let _ = xioctl(self.raw_fd(), VIDIOC_STREAMOFF, &mut t_out as *mut _ as *mut c_void);
                let _ = xioctl(self.raw_fd(), VIDIOC_STREAMOFF, &mut t_cap as *mut _ as *mut c_void);
                self.streaming = false;
            }
            self.out_bufs.clear();
            self.out_queued.clear();
            self.cap_bufs.clear();
            for buf_type in [
                V4L2_BUF_TYPE_VIDEO_OUTPUT_MPLANE,
                V4L2_BUF_TYPE_VIDEO_CAPTURE_MPLANE,
            ] {
                let mut req = V4l2RequestBuffers {
                    count: 0,
                    buf_type,
                    memory: V4L2_MEMORY_MMAP,
                    capabilities: 0,
                    flags: 0,
                    reserved: [0; 3],
                };
                let _ = xioctl(self.raw_fd(), VIDIOC_REQBUFS, &mut req as *mut _ as *mut c_void);
            }
        }

        fn configure_pipeline(&mut self, width: u32, height: u32, nbufs: usize) -> Result<(), String> {
            self.teardown_buffers();

            // 1. CAPTURE_MPLANE: H.264
            let mut cap_fmt: V4l2Format = unsafe { std::mem::zeroed() };
            cap_fmt.buf_type = V4L2_BUF_TYPE_VIDEO_CAPTURE_MPLANE;
            unsafe {
                cap_fmt.fmt.pix_mp.width = width;
                cap_fmt.fmt.pix_mp.height = height;
                cap_fmt.fmt.pix_mp.pixelformat = V4L2_PIX_FMT_H264;
                cap_fmt.fmt.pix_mp.field = V4L2_FIELD_NONE;
                cap_fmt.fmt.pix_mp.num_planes = 1;
                cap_fmt.fmt.pix_mp.plane_fmt[0].sizeimage = (width * height).max(1024 * 1024);
            }
            xioctl(self.raw_fd(), VIDIOC_S_FMT, &mut cap_fmt as *mut _ as *mut c_void)
                .map_err(|e| format!("VIDIOC_S_FMT(CAPTURE {width}x{height}) failed: {e}"))?;

            // 2. OUTPUT_MPLANE: NV12
            let mut out_fmt: V4l2Format = unsafe { std::mem::zeroed() };
            out_fmt.buf_type = V4L2_BUF_TYPE_VIDEO_OUTPUT_MPLANE;
            unsafe {
                out_fmt.fmt.pix_mp.width = width;
                out_fmt.fmt.pix_mp.height = height;
                out_fmt.fmt.pix_mp.pixelformat = V4L2_PIX_FMT_NV12;
                out_fmt.fmt.pix_mp.field = V4L2_FIELD_NONE;
                out_fmt.fmt.pix_mp.colorspace = V4L2_COLORSPACE_REC709;
                out_fmt.fmt.pix_mp.num_planes = 1;
                out_fmt.fmt.pix_mp.plane_fmt[0].bytesperline = width;
                out_fmt.fmt.pix_mp.plane_fmt[0].sizeimage = width * height * 3 / 2;
            }
            xioctl(self.raw_fd(), VIDIOC_S_FMT, &mut out_fmt as *mut _ as *mut c_void)
                .map_err(|e| format!("VIDIOC_S_FMT(OUTPUT {width}x{height}) failed: {e}"))?;
            let actual_bpl = unsafe { out_fmt.fmt.pix_mp.plane_fmt[0].bytesperline };
            self.out_stride = actual_bpl.max(width);
            self.width = width;
            self.height = height;

            // 3. Allocate & MMAP OUTPUT + CAPTURE buffers
            self.out_bufs = self.req_and_mmap(V4L2_BUF_TYPE_VIDEO_OUTPUT_MPLANE, nbufs)?;
            self.out_queued = vec![false; self.out_bufs.len()];
            self.cap_bufs = self.req_and_mmap(V4L2_BUF_TYPE_VIDEO_CAPTURE_MPLANE, nbufs)?;

            for i in 0..self.cap_bufs.len() {
                self.queue_capture(i)?;
            }

            let mut t_out = V4L2_BUF_TYPE_VIDEO_OUTPUT_MPLANE;
            xioctl(self.raw_fd(), VIDIOC_STREAMON, &mut t_out as *mut _ as *mut c_void)
                .map_err(|e| format!("VIDIOC_STREAMON(OUTPUT) failed: {e}"))?;
            let mut t_cap = V4L2_BUF_TYPE_VIDEO_CAPTURE_MPLANE;
            xioctl(self.raw_fd(), VIDIOC_STREAMON, &mut t_cap as *mut _ as *mut c_void)
                .map_err(|e| format!("VIDIOC_STREAMON(CAPTURE) failed: {e}"))?;
            self.streaming = true;
            Ok(())
        }

        fn buf_ioctl(
            &mut self,
            req64: libc::Ioctl,
            #[cfg(target_pointer_width = "32")] req32: libc::Ioctl,
            buf: &mut V4l2Buffer,
        ) -> Result<(), std::io::Error> {
            #[cfg(target_pointer_width = "32")]
            {
                if self.use_time32 {
                    return self.buf_ioctl_time32(req32, buf);
                }
                match xioctl(self.raw_fd(), req64, buf as *mut _ as *mut c_void) {
                    Ok(()) => Ok(()),
                    Err(e) if e.raw_os_error() == Some(libc::ENOTTY) => {
                        self.use_time32 = true;
                        self.buf_ioctl_time32(req32, buf)
                    }
                    Err(e) => Err(e),
                }
            }
            #[cfg(not(target_pointer_width = "32"))]
            {
                xioctl(self.raw_fd(), req64, buf as *mut _ as *mut c_void)
            }
        }

        #[cfg(target_pointer_width = "32")]
        fn buf_ioctl_time32(&self, req32: libc::Ioctl, buf: &mut V4l2Buffer) -> Result<(), std::io::Error> {
            let mut b32 = V4l2BufferTime32 {
                index: buf.index,
                buf_type: buf.buf_type,
                bytesused: buf.bytesused,
                flags: buf.flags,
                field: buf.field,
                timestamp: V4l2Timeval32 {
                    tv_sec: buf.timestamp.tv_sec as i32,
                    tv_usec: buf.timestamp.tv_usec as i32,
                },
                timecode: buf.timecode,
                sequence: buf.sequence,
                memory: buf.memory,
                m: buf.m,
                length: buf.length,
                reserved2: buf.reserved2,
                request_fd: buf.request_fd,
            };
            xioctl(self.raw_fd(), req32, &mut b32 as *mut _ as *mut c_void)?;
            buf.index = b32.index;
            buf.bytesused = b32.bytesused;
            buf.flags = b32.flags;
            buf.field = b32.field;
            buf.sequence = b32.sequence;
            buf.length = b32.length;
            Ok(())
        }

        fn req_and_mmap(&mut self, buf_type: u32, requested: usize) -> Result<Vec<MmapRegion>, String> {
            let mut req = V4l2RequestBuffers {
                count: requested as u32,
                buf_type,
                memory: V4L2_MEMORY_MMAP,
                capabilities: 0,
                flags: 0,
                reserved: [0; 3],
            };
            xioctl(self.raw_fd(), VIDIOC_REQBUFS, &mut req as *mut _ as *mut c_void)
                .map_err(|e| format!("VIDIOC_REQBUFS(type={buf_type}) failed: {e}"))?;
            if req.count == 0 {
                return Err(format!("VIDIOC_REQBUFS(type={buf_type}) returned 0 buffers"));
            }
            let mut regions = Vec::with_capacity(req.count as usize);
            for i in 0..req.count {
                let mut planes = [zero_plane()];
                let mut buf = zero_buffer(buf_type, i, &mut planes);
                self.buf_ioctl(
                    VIDIOC_QUERYBUF,
                    #[cfg(target_pointer_width = "32")]
                    VIDIOC_QUERYBUF_TIME32,
                    &mut buf,
                )
                .map_err(|e| format!("VIDIOC_QUERYBUF(type={buf_type}, idx={i}) failed: {e}"))?;
                let length = planes[0].length as usize;
                let mem_offset = unsafe { planes[0].m.mem_offset };
                if length == 0 {
                    return Err(format!("VIDIOC_QUERYBUF(type={buf_type}, idx={i}) zero length"));
                }
                let ptr = unsafe {
                    libc::mmap(
                        std::ptr::null_mut(),
                        length,
                        libc::PROT_READ | libc::PROT_WRITE,
                        libc::MAP_SHARED,
                        self.raw_fd(),
                        mem_offset as libc::off_t,
                    )
                };
                if ptr == libc::MAP_FAILED {
                    return Err(format!(
                        "mmap(type={buf_type}, idx={i}, len={length}) failed: {}",
                        std::io::Error::last_os_error()
                    ));
                }
                regions.push(MmapRegion {
                    ptr,
                    len: length,
                    mem_offset,
                });
            }
            Ok(regions)
        }

        fn free_output_index(&self) -> Option<usize> {
            self.out_queued.iter().position(|&q| !q)
        }

        fn queue_output(&mut self, index: usize, frame: &Nv12Frame) -> Result<(), String> {
            let width = self.width as usize;
            let height = self.height as usize;
            let stride = self.out_stride as usize;
            let needed = stride * height + stride * (height / 2);
            let region = self
                .out_bufs
                .get_mut(index)
                .ok_or_else(|| format!("invalid output buffer index {index}"))?;
            if region.len < needed {
                return Err(format!(
                    "V4L2 OUTPUT buffer too small: {} < {needed}",
                    region.len
                ));
            }
            let dst = region.as_mut_slice();
            if stride == width {
                let frame_bytes = width * height * 3 / 2;
                dst[..frame_bytes].copy_from_slice(&frame.data[..frame_bytes]);
            } else {
                let src_y_len = width * height;
                let dst_y_len = stride * height;
                for y in 0..height {
                    dst[y * stride..y * stride + width]
                        .copy_from_slice(&frame.data[y * width..(y + 1) * width]);
                }
                for cy in 0..(height / 2) {
                    let s_off = src_y_len + cy * width;
                    let d_off = dst_y_len + cy * stride;
                    dst[d_off..d_off + width].copy_from_slice(&frame.data[s_off..s_off + width]);
                }
            }
            let mut planes = [zero_plane()];
            planes[0].bytesused = needed as u32;
            planes[0].length = region.len as u32;
            planes[0].m = V4l2PlaneMem {
                mem_offset: region.mem_offset,
            };
            let mut buf = zero_buffer(V4L2_BUF_TYPE_VIDEO_OUTPUT_MPLANE, index as u32, &mut planes);
            self.buf_ioctl(
                VIDIOC_QBUF,
                #[cfg(target_pointer_width = "32")]
                VIDIOC_QBUF_TIME32,
                &mut buf,
            )
            .map_err(|e| format!("VIDIOC_QBUF(OUTPUT, idx={index}) failed: {e}"))?;
            self.out_queued[index] = true;
            Ok(())
        }

        fn queue_capture(&mut self, index: usize) -> Result<(), String> {
            let region = self
                .cap_bufs
                .get(index)
                .ok_or_else(|| format!("invalid capture buffer index {index}"))?;
            let mut planes = [zero_plane()];
            planes[0].length = region.len as u32;
            planes[0].m = V4l2PlaneMem {
                mem_offset: region.mem_offset,
            };
            let mut buf = zero_buffer(V4L2_BUF_TYPE_VIDEO_CAPTURE_MPLANE, index as u32, &mut planes);
            self.buf_ioctl(
                VIDIOC_QBUF,
                #[cfg(target_pointer_width = "32")]
                VIDIOC_QBUF_TIME32,
                &mut buf,
            )
            .map_err(|e| format!("VIDIOC_QBUF(CAPTURE, idx={index}) failed: {e}"))
        }

        fn reclaim_outputs(&mut self) -> Result<usize, String> {
            if !self.streaming {
                return Ok(0);
            }
            let mut reclaimed = 0usize;
            loop {
                let mut planes = [zero_plane()];
                let mut buf = zero_buffer(V4L2_BUF_TYPE_VIDEO_OUTPUT_MPLANE, 0, &mut planes);
                match self.buf_ioctl(
                    VIDIOC_DQBUF,
                    #[cfg(target_pointer_width = "32")]
                    VIDIOC_DQBUF_TIME32,
                    &mut buf,
                ) {
                    Ok(()) => {
                        let idx = buf.index as usize;
                        if let Some(slot) = self.out_queued.get_mut(idx) {
                            *slot = false;
                        }
                        reclaimed += 1;
                    }
                    Err(e) if is_would_block(&e) => break,
                    Err(e) => return Err(format!("VIDIOC_DQBUF(OUTPUT) failed: {e}")),
                }
            }
            Ok(reclaimed)
        }

        fn drain_captures(&mut self, parser: &mut AnnexBAccessUnitParser) -> Result<Vec<super::super::encoder::AnnexBAccessUnit>, String> {
            if !self.streaming {
                return Ok(Vec::new());
            }
            let mut emitted = Vec::new();
            loop {
                let mut planes = [zero_plane()];
                let mut buf = zero_buffer(V4L2_BUF_TYPE_VIDEO_CAPTURE_MPLANE, 0, &mut planes);
                match self.buf_ioctl(
                    VIDIOC_DQBUF,
                    #[cfg(target_pointer_width = "32")]
                    VIDIOC_DQBUF_TIME32,
                    &mut buf,
                ) {
                    Ok(()) => {
                        let idx = buf.index as usize;
                        let bytesused = planes[0].bytesused as usize;
                        let data_offset = planes[0].data_offset as usize;
                        let is_err = (buf.flags & V4L2_BUF_FLAG_ERROR) != 0;
                        if !is_err && bytesused > data_offset {
                            let cap = self
                                .cap_bufs
                                .get(idx)
                                .ok_or_else(|| format!("unexpected CAPTURE buffer idx={idx}"))?;
                            let slice = cap.as_slice();
                            let end = bytesused.min(slice.len());
                            if end > data_offset {
                                emitted.extend(parser.push_bytes(&slice[data_offset..end])?);
                                emitted.extend(parser.flush_all());
                            }
                        }
                        self.queue_capture(idx)?;
                    }
                    Err(e) if is_would_block(&e) => break,
                    Err(e) => return Err(format!("VIDIOC_DQBUF(CAPTURE) failed: {e}")),
                }
            }
            Ok(emitted)
        }

        fn poll_ready(&self, want_out: bool, timeout_ms: i32) -> Result<(), String> {
            let mut pfd = libc::pollfd {
                fd: self.raw_fd(),
                events: libc::POLLIN | if want_out { libc::POLLOUT } else { 0 },
                revents: 0,
            };
            loop {
                let rc = unsafe { libc::poll(&mut pfd, 1, timeout_ms) };
                if rc >= 0 {
                    return Ok(());
                }
                let err = std::io::Error::last_os_error();
                if err.kind() == std::io::ErrorKind::Interrupted {
                    continue;
                }
                return Err(format!("poll(V4L2) failed: {err}"));
            }
        }
    }

    impl Drop for M2mSession {
        fn drop(&mut self) {
            self.teardown_buffers();
        }
    }

    pub fn probe_device(nodes: &[PathBuf]) -> Option<String> {
        for path in nodes {
            match smoke_probe_node(path) {
                Ok(()) => {
                    eprintln!(
                        "imcodes-edge: kvm native v4l2_m2m probe ok on {}",
                        path.display()
                    );
                    return Some(path.to_string_lossy().to_string());
                }
                Err(reason) => {
                    eprintln!(
                        "imcodes-edge: kvm native v4l2_m2m probe failed on {}: {}",
                        path.display(),
                        reason
                    );
                }
            }
        }
        None
    }

    fn smoke_probe_node(path: &Path) -> Result<(), String> {
        let mut sess = M2mSession::open(path, 128, 128, 30, 0, 2)
            .map_err(|e| format!("open: {e}"))?;
        let mut blank = vec![16u8; 128 * 128 + 128 * 64];
        blank[128 * 128..].fill(0x80);
        let frame = Nv12Frame {
            width: 128,
            height: 128,
            data: blank,
        };
        sess.queue_output(0, &frame)
            .map_err(|e| format!("queue_output: {e}"))?;
        let mut parser = AnnexBAccessUnitParser::new();
        let deadline = Instant::now() + LIVE_FLUSH_PROBE_TIMEOUT;
        while Instant::now() < deadline {
            let remaining_ms = deadline
                .saturating_duration_since(Instant::now())
                .as_millis()
                .clamp(1, 50) as i32;
            sess.poll_ready(false, remaining_ms)
                .map_err(|e| format!("poll_ready: {e}"))?;
            sess.reclaim_outputs()
                .map_err(|e| format!("reclaim_outputs: {e}"))?;
            match sess.drain_captures(&mut parser) {
                Ok(aus) => {
                    if aus.iter().any(|au| au.keyframe && !au.data.is_empty()) {
                        return Ok(());
                    }
                }
                Err(e) => return Err(format!("drain_captures: {e}")),
            }
        }
        Err(format!(
            "timeout_no_idr_after_{}ms",
            LIVE_FLUSH_PROBE_TIMEOUT.as_millis()
        ))
    }

    struct DecodeJob {
        seq: u64,
        jpeg: Vec<u8>,
        max_width: u32,
        max_height: u32,
    }

    struct DecodedJob {
        seq: u64,
        decoder: &'static str,
        decode_dur: Duration,
        pack_dur: Duration,
        likely_black: Option<bool>,
        result: Result<Nv12Frame, String>,
    }

    pub struct NativeV4l2m2mEncoderProcess {
        stop_flag: Arc<AtomicBool>,
        force_idr_pending: Arc<AtomicBool>,
        dropped_decode_frames: Arc<AtomicUsize>,
        max_width: u32,
        max_height: u32,
        decode_workers: usize,
        next_seq: AtomicU64,
        job_tx: Option<std::sync::mpsc::SyncSender<DecodeJob>>,
        in_flight_frames: VecDeque<(Instant, Option<(u32, u32)>)>,
        has_emitted_au: bool,
        last_au_completed_at: Option<Instant>,
        workers: Vec<JoinHandle<()>>,
        _active_guard: ActiveHwH264SessionGuard,
        pub out_rx: mpsc::Receiver<EncoderOutputEvent>,
    }

    impl NativeV4l2m2mEncoderProcess {
        pub fn spawn(device_path: &str, plan: &EncoderPlan) -> Result<Self, String> {
            let active_guard = ActiveHwH264SessionGuard::acquire();
            let path = PathBuf::from(device_path);
            let gop = native_v4l2m2m_gop(plan.fps);
            let max_bitrate_kbps = plan.max_bitrate_kbps;
            let stop_flag = Arc::new(AtomicBool::new(false));
            let force_idr_pending = Arc::new(AtomicBool::new(false));
            let dropped_decode_frames = Arc::new(AtomicUsize::new(0));
            let (out_tx, out_rx) = mpsc::channel(4);

            // Verify & configure device controls synchronously in spawn so failures fail fast,
            // deferring MMAP/STREAMON until Frame 0 supplies exact encoded dimensions.
            let initial_session = M2mSession::open_verified(&path, gop, max_bitrate_kbps)?;

            let decode_workers = plan.threads.unwrap_or(DEFAULT_DECODE_WORKERS).clamp(1, 4);
            let buffer_pool = Arc::new(Nv12BufferPool::new(
                decode_workers + DEFAULT_NV12_POOL_EXTRA_BUFFERS,
            ));
            // Bounded queues matched to worker concurrency keep memory tight and prevent burst backlog.
            let (job_tx, job_rx) = std::sync::mpsc::sync_channel::<DecodeJob>(decode_workers);
            let shared_job_rx = Arc::new(std::sync::Mutex::new(job_rx));
            let (decoded_tx, decoded_rx) = std::sync::mpsc::sync_channel::<DecodedJob>(decode_workers);
            let mut workers = Vec::with_capacity(decode_workers + 1);
            for idx in 0..decode_workers {
                let rx_ref = Arc::clone(&shared_job_rx);
                let d_tx = decoded_tx.clone();
                let stop = Arc::clone(&stop_flag);
                let pool = Arc::clone(&buffer_pool);
                let h = std::thread::Builder::new()
                    .name(format!("kvm-jpeg-dec-{idx}"))
                    .spawn(move || {
                        let mut scratch = Vec::new();
                        let mut tj_decompressor = linux_turbojpeg::FastDecompressor::new();
                        while !stop.load(Ordering::Acquire) {
                            let job = {
                                let Ok(guard) = rx_ref.lock() else {
                                    break;
                                };
                                match guard.recv() {
                                    Ok(j) => j,
                                    Err(_) => break,
                                }
                            };
                            if stop.load(Ordering::Acquire) {
                                break;
                            }
                            let (result, decode_dur, pack_dur, decoder, likely_black) =
                                match decode_jpeg_to_nv12_with_worker(
                                    &mut tj_decompressor,
                                    &job.jpeg,
                                    job.max_width,
                                    job.max_height,
                                    &mut scratch,
                                    Some(&pool),
                                ) {
                                    Ok((frame, d, p, dec)) => {
                                        let y_len = (frame.width as usize)
                                            .saturating_mul(frame.height as usize);
                                        let black = is_nv12_y_plane_black(
                                            &frame.data[..y_len.min(frame.data.len())],
                                            frame.width,
                                            frame.height,
                                        );
                                        (Ok(frame), d, p, dec, Some(black))
                                    }
                                    Err(e) => (Err(e), Duration::ZERO, Duration::ZERO, "error", None),
                                };
                            if let Err(send_err) = d_tx.send(DecodedJob {
                                seq: job.seq,
                                decoder,
                                decode_dur,
                                pack_dur,
                                likely_black,
                                result,
                            }) {
                                if let Ok(frame) = send_err.0.result {
                                    pool.recycle(frame.data);
                                }
                                break;
                            }
                        }
                    })
                    .map_err(|e| format!("failed to spawn JPEG decode thread: {e}"))?;
                workers.push(h);
            }
            drop(decoded_tx);

            let stop_enc = Arc::clone(&stop_flag);
            let force_idr_enc = Arc::clone(&force_idr_pending);
            let dropped_enc = Arc::clone(&dropped_decode_frames);
            let pool_enc = Arc::clone(&buffer_pool);
            let enc_handle = std::thread::Builder::new()
                .name("kvm-v4l2m2m-enc".to_string())
                .spawn(move || {
                    run_encoder_worker(
                        path,
                        gop,
                        max_bitrate_kbps,
                        decode_workers,
                        initial_session,
                        decoded_rx,
                        pool_enc,
                        out_tx,
                        stop_enc,
                        force_idr_enc,
                        dropped_enc,
                    );
                })
                .map_err(|e| format!("failed to spawn V4L2 M2M encoder thread: {e}"))?;
            workers.push(enc_handle);

            Ok(Self {
                stop_flag,
                force_idr_pending,
                dropped_decode_frames,
                max_width: plan.max_width,
                max_height: plan.max_height,
                decode_workers,
                next_seq: AtomicU64::new(0),
                job_tx: Some(job_tx),
                in_flight_frames: VecDeque::new(),
                has_emitted_au: false,
                last_au_completed_at: None,
                workers,
                _active_guard: active_guard,
                out_rx,
            })
        }

        pub fn request_keyframe(&self) -> bool {
            self.force_idr_pending.store(true, Ordering::Release);
            true
        }

        pub fn has_emitted_au(&self) -> bool {
            self.has_emitted_au
        }

        #[allow(dead_code)]
        pub fn record_au_completed(&mut self) -> (Option<Duration>, Option<(u32, u32)>) {
            self.record_au_completed_with_service_time(None)
        }

        fn drain_dropped_decode_frames(&mut self) {
            let dropped = self.dropped_decode_frames.swap(0, Ordering::AcqRel);
            for _ in 0..dropped {
                if self.in_flight_frames.pop_front().is_none() {
                    break;
                }
            }
        }

        pub fn record_au_completed_with_service_time(
            &mut self,
            reported_service_dur: Option<Duration>,
        ) -> (Option<Duration>, Option<(u32, u32)>) {
            self.drain_dropped_decode_frames();
            self.has_emitted_au = true;
            let now = Instant::now();
            let prev_au = self.last_au_completed_at.replace(now);
            match self.in_flight_frames.pop_front() {
                Some((t, dims)) => {
                    let in_flight_dur = now.saturating_duration_since(t);
                    let had_backlog = !self.in_flight_frames.is_empty();
                    let dur = select_native_au_duration(
                        prev_au.is_none(),
                        reported_service_dur,
                        in_flight_dur,
                        prev_au.map(|prev| now.saturating_duration_since(prev)),
                        had_backlog,
                    );
                    (dur, dims)
                }
                None => (None, None),
            }
        }

        pub fn in_flight_count(&self) -> usize {
            self.in_flight_frames
                .len()
                .saturating_sub(self.dropped_decode_frames.load(Ordering::Acquire))
        }

        pub fn max_recommended_in_flight(&self) -> usize {
            self.decode_workers.clamp(1, 2)
        }

        #[allow(dead_code)]
        pub fn oldest_in_flight_elapsed(&self) -> Option<Duration> {
            if self.in_flight_count() == 0 {
                return None;
            }
            self.in_flight_frames.front().map(|(t, _)| t.elapsed())
        }

        pub fn stall_elapsed(&self) -> Option<Duration> {
            let oldest = if self.in_flight_count() == 0 {
                None
            } else {
                self.in_flight_frames.front().map(|(t, _)| *t)
            };
            compute_progress_stall_elapsed(oldest, self.last_au_completed_at, Instant::now())
        }

        pub fn in_flight_stall_deadline(&self, stall_limit: Duration) -> Option<tokio::time::Instant> {
            let oldest = if self.in_flight_count() == 0 {
                None
            } else {
                self.in_flight_frames.front().map(|(t, _)| *t)
            };
            compute_progress_stall_deadline(oldest, self.last_au_completed_at, stall_limit)
        }

        pub async fn write_jpeg(
            &mut self,
            bytes: &[u8],
            raw_dims: Option<(u32, u32)>,
            timeout: Duration,
        ) -> Result<(), String> {
            self.drain_dropped_decode_frames();
            let Some(tx) = self.job_tx.as_ref().cloned() else {
                return Err("native V4L2 M2M encoder closed".to_string());
            };
            let seq = self.next_seq.fetch_add(1, Ordering::AcqRel);
            let job = DecodeJob {
                seq,
                jpeg: bytes.to_vec(),
                max_width: self.max_width,
                max_height: self.max_height,
            };
            let send_fut = tokio::task::spawn_blocking(move || {
                tx.send(job)
                    .map_err(|_| "native V4L2 M2M decode queue closed".to_string())
            });
            match tokio::time::timeout(timeout, send_fut).await {
                Ok(Ok(Ok(()))) => {
                    self.in_flight_frames.push_back((Instant::now(), raw_dims));
                    Ok(())
                }
                Ok(Ok(Err(e))) => Err(e),
                Ok(Err(e)) => Err(format!("native V4L2 M2M write task join error: {e}")),
                Err(_) => Err(format!(
                    "native V4L2 M2M write timed out after {}ms",
                    timeout.as_millis()
                )),
            }
        }

        pub async fn shutdown(mut self) {
            self.stop_flag.store(true, Ordering::Release);
            self.job_tx.take();
            let workers = std::mem::take(&mut self.workers);
            let _ = tokio::time::timeout(
                Duration::from_millis(400),
                tokio::task::spawn_blocking(move || {
                    for w in workers {
                        let _ = w.join();
                    }
                }),
            )
            .await;
        }
    }

    impl Drop for NativeV4l2m2mEncoderProcess {
        fn drop(&mut self) {
            self.stop_flag.store(true, Ordering::Release);
            self.job_tx.take();
        }
    }

    #[allow(clippy::too_many_arguments)]
    fn run_encoder_worker(
        path: PathBuf,
        gop: u32,
        max_bitrate_kbps: u32,
        decode_workers: usize,
        mut session: M2mSession,
        decoded_rx: std::sync::mpsc::Receiver<DecodedJob>,
        buffer_pool: Arc<Nv12BufferPool>,
        out_tx: mpsc::Sender<EncoderOutputEvent>,
        stop: Arc<AtomicBool>,
        force_idr: Arc<AtomicBool>,
        dropped_decode_frames: Arc<AtomicUsize>,
    ) {
        let mut expected_seq = 0u64;
        let mut consecutive_decode_errors: u32 = 0;
        let mut reorder: BTreeMap<
            u64,
            (
                Result<Nv12Frame, String>,
                Duration,
                Duration,
                &'static str,
                Option<bool>,
            ),
        > = BTreeMap::new();
        let mut hw_in_flight: VecDeque<(Instant, Duration, Duration, &'static str, Option<bool>)> =
            VecDeque::new();
        let mut last_stage_timings: (Duration, Duration, &'static str, Option<bool>) =
            (Duration::ZERO, Duration::ZERO, "turbojpeg", None);
        let mut au_count = 0u64;
        let mut last_perf_log: Option<Instant> = None;
        let mut parser = AnnexBAccessUnitParser::new();
        let mut configured_for_first_frame = false;
        let mut input_closed = false;

        let emit_au = |mut au: super::super::encoder::AnnexBAccessUnit,
                           hw_in_flight: &mut VecDeque<(
                               Instant,
                               Duration,
                               Duration,
                               &'static str,
                               Option<bool>,
                           )>,
                           last_stage_timings: &mut (Duration, Duration, &'static str, Option<bool>),
                           au_count: &mut u64,
                           last_perf_log: &mut Option<Instant>,
                           width: u32,
                           height: u32|
         -> bool {
            let now = Instant::now();
            let (hw_dur, decode_dur, pack_dur, decoder, likely_black) =
                match hw_in_flight.pop_front() {
                    Some((queued_at, d, p, dec, black)) => {
                        *last_stage_timings = (d, p, dec, black);
                        (now.saturating_duration_since(queued_at), d, p, dec, black)
                    }
                    None => (
                        Duration::ZERO,
                        last_stage_timings.0,
                        last_stage_timings.1,
                        last_stage_timings.2,
                        last_stage_timings.3,
                    ),
                };
            au.likely_black = likely_black;
            *au_count = au_count.saturating_add(1);
            let service_dur =
                compute_native_service_duration(hw_dur, decode_dur, pack_dur, decode_workers);
            let should_log = *au_count == 2
                || last_perf_log.is_some_and(|t| now.saturating_duration_since(t) >= PERF_LOG_INTERVAL);
            if should_log {
                *last_perf_log = Some(now);
                eprintln!(
                    "imcodes-edge: kvm native_v4l2m2m perf dims={}x{} workers={} decoder={} decode_ms={:.1} pack_ms={:.1} hw_ms={:.1} au_bytes={}",
                    width,
                    height,
                    decode_workers,
                    decoder,
                    decode_dur.as_secs_f64() * 1_000.0,
                    pack_dur.as_secs_f64() * 1_000.0,
                    hw_dur.as_secs_f64() * 1_000.0,
                    au.data.len(),
                );
            }
            out_tx
                .blocking_send(EncoderOutputEvent::AccessUnit {
                    au,
                    encode_duration: Some(service_dur),
                })
                .is_ok()
        };

        while !stop.load(Ordering::Acquire) {
            // Pull newly decoded frames non-blocking if we already have pending work or hw in-flight,
            // or block briefly when completely idle.
            let completely_idle = reorder.is_empty() && session.out_queued.iter().all(|&q| !q);
            if !input_closed {
                let wait_timeout = if completely_idle {
                    Duration::from_millis(POLL_SLICE_MS as u64)
                } else {
                    Duration::from_millis(0)
                };
                match decoded_rx.recv_timeout(wait_timeout) {
                    Ok(msg) => {
                        reorder.insert(
                            msg.seq,
                            (
                                msg.result,
                                msg.decode_dur,
                                msg.pack_dur,
                                msg.decoder,
                                msg.likely_black,
                            ),
                        );
                        while let Ok(more) = decoded_rx.try_recv() {
                            reorder.insert(
                                more.seq,
                                (
                                    more.result,
                                    more.decode_dur,
                                    more.pack_dur,
                                    more.decoder,
                                    more.likely_black,
                                ),
                            );
                        }
                    }
                    Err(std::sync::mpsc::RecvTimeoutError::Timeout) => {}
                    Err(std::sync::mpsc::RecvTimeoutError::Disconnected) => {
                        input_closed = true;
                    }
                }
            }

            if stop.load(Ordering::Acquire) {
                break;
            }

            if let Err(err) = session.reclaim_outputs() {
                let _ = out_tx.blocking_send(EncoderOutputEvent::Failed(err));
                break;
            }
            match session.drain_captures(&mut parser) {
                Ok(aus) => {
                    for au in aus {
                        if !emit_au(
                            au,
                            &mut hw_in_flight,
                            &mut last_stage_timings,
                            &mut au_count,
                            &mut last_perf_log,
                            session.width,
                            session.height,
                        ) {
                            return;
                        }
                    }
                }
                Err(err) => {
                    let _ = out_tx.blocking_send(EncoderOutputEvent::Failed(err));
                    break;
                }
            }

            while let Some((res, _, _, _, _)) = reorder.get(&expected_seq) {
                if stop.load(Ordering::Acquire) {
                    break;
                }
                let frame = match res {
                    Ok(f) => {
                        consecutive_decode_errors = 0;
                        f
                    }
                    Err(e) => match classify_decode_error(
                        &mut consecutive_decode_errors,
                        MAX_CONSECUTIVE_DECODE_ERRORS,
                    ) {
                        DecodeErrorAction::Skip { log } => {
                            if log {
                                eprintln!(
                                    "imcodes-edge: kvm native_v4l2m2m skipping corrupt JPEG frame seq={} consecutive={}/{}: {}",
                                    expected_seq,
                                    consecutive_decode_errors,
                                    MAX_CONSECUTIVE_DECODE_ERRORS,
                                    e,
                                );
                            }
                            reorder.remove(&expected_seq);
                            expected_seq = expected_seq.saturating_add(1);
                            dropped_decode_frames.fetch_add(1, Ordering::AcqRel);
                            continue;
                        }
                        DecodeErrorAction::Fatal => {
                            let _ = out_tx.blocking_send(EncoderOutputEvent::Failed(format!(
                                "{e} (after {consecutive_decode_errors} consecutive decode errors)"
                            )));
                            return;
                        }
                    },
                };
                let dims_changed = !configured_for_first_frame
                    || session.width != frame.width
                    || session.height != frame.height;
                if dims_changed {
                    // Drain up to ~150ms of remaining CAPTURE frames before resetting format for new size.
                    if configured_for_first_frame {
                        let drain_deadline = Instant::now() + Duration::from_millis(150);
                        while Instant::now() < drain_deadline
                            && session.out_queued.iter().any(|&q| q)
                            && !stop.load(Ordering::Acquire)
                        {
                            let _ = session.poll_ready(false, POLL_SLICE_MS);
                            let _ = session.reclaim_outputs();
                            if let Ok(aus) = session.drain_captures(&mut parser) {
                                for au in aus {
                                    let _ = emit_au(
                                        au,
                                        &mut hw_in_flight,
                                        &mut last_stage_timings,
                                        &mut au_count,
                                        &mut last_perf_log,
                                        session.width,
                                        session.height,
                                    );
                                }
                            }
                        }
                    }
                    let frame_w = frame.width;
                    let frame_h = frame.height;
                    parser = AnnexBAccessUnitParser::new();
                    hw_in_flight.clear();
                    session.configure_controls(gop, max_bitrate_kbps);
                    if let Err(err) = session.configure_pipeline(frame_w, frame_h, NBUFS) {
                        let _ = out_tx.blocking_send(EncoderOutputEvent::Failed(format!(
                            "reconfigure {} ({frame_w}x{frame_h}) failed: {err}",
                            path.display()
                        )));
                        return;
                    }
                    configured_for_first_frame = true;
                }
                let Some(out_idx) = session.free_output_index() else {
                    break;
                };
                if force_idr.swap(false, Ordering::AcqRel) {
                    let _ = session.try_set_ext_ctrl(V4L2_CID_MPEG_VIDEO_FORCE_KEY_FRAME, 1);
                }
                let (res, decode_dur, pack_dur, decoder, likely_black) =
                    reorder.remove(&expected_seq).unwrap();
                let frame = res.unwrap();
                let queued_at = Instant::now();
                let queue_res = session.queue_output(out_idx, &frame);
                buffer_pool.recycle(frame.data);
                if let Err(err) = queue_res {
                    let _ = out_tx.blocking_send(EncoderOutputEvent::Failed(err));
                    return;
                }
                hw_in_flight.push_back((queued_at, decode_dur, pack_dur, decoder, likely_black));
                expected_seq = expected_seq.saturating_add(1);
            }

            if input_closed && reorder.is_empty() && session.out_queued.iter().all(|&q| !q) {
                break;
            }

            if !stop.load(Ordering::Acquire) && (!reorder.is_empty() || session.out_queued.iter().any(|&q| q)) {
                let want_out = !reorder.is_empty() && session.free_output_index().is_none();
                if let Err(err) = session.poll_ready(want_out, POLL_SLICE_MS) {
                    let _ = out_tx.blocking_send(EncoderOutputEvent::Failed(err));
                    break;
                }
            }
        }
        for (_, (res, _, _, _, _)) in reorder {
            if let Ok(frame) = res {
                buffer_pool.recycle(frame.data);
            }
        }
        while let Ok(msg) = decoded_rx.try_recv() {
            if let Ok(frame) = msg.result {
                buffer_pool.recycle(frame.data);
            }
        }
    }
}

#[cfg(target_os = "linux")]
pub use linux_v4l2::{probe_device as probe_native_v4l2_m2m_device, NativeV4l2m2mEncoderProcess};

#[cfg(not(target_os = "linux"))]
mod non_linux_stub {
    use super::*;

    pub fn probe_native_v4l2_m2m_device(_nodes: &[PathBuf]) -> Option<String> {
        None
    }

    pub struct NativeV4l2m2mEncoderProcess {
        pub out_rx: mpsc::Receiver<EncoderOutputEvent>,
    }

    impl NativeV4l2m2mEncoderProcess {
        pub fn spawn(_device_path: &str, _plan: &EncoderPlan) -> Result<Self, String> {
            Err("native V4L2 M2M hardware encoder is only supported on Linux".to_string())
        }
        pub fn has_emitted_au(&self) -> bool {
            false
        }
        pub fn request_keyframe(&self) -> bool {
            false
        }
        #[allow(dead_code)]
        pub fn record_au_completed(&mut self) -> (Option<Duration>, Option<(u32, u32)>) {
            (None, None)
        }
        pub fn record_au_completed_with_service_time(
            &mut self,
            _reported_service_dur: Option<Duration>,
        ) -> (Option<Duration>, Option<(u32, u32)>) {
            (None, None)
        }
        pub fn in_flight_count(&self) -> usize {
            0
        }
        pub fn max_recommended_in_flight(&self) -> usize {
            4
        }
        #[allow(dead_code)]
        pub fn oldest_in_flight_elapsed(&self) -> Option<Duration> {
            None
        }
        pub fn stall_elapsed(&self) -> Option<Duration> {
            None
        }
        pub fn in_flight_stall_deadline(&self, _stall_limit: Duration) -> Option<tokio::time::Instant> {
            None
        }
        pub async fn write_jpeg(
            &mut self,
            _bytes: &[u8],
            _raw_dims: Option<(u32, u32)>,
            _timeout: Duration,
        ) -> Result<(), String> {
            Err("native V4L2 M2M hardware encoder is only supported on Linux".to_string())
        }
        pub async fn shutdown(self) {}
    }
}

#[cfg(not(target_os = "linux"))]
pub use non_linux_stub::{probe_native_v4l2_m2m_device, NativeV4l2m2mEncoderProcess};
