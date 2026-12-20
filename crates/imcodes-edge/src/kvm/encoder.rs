use super::{
    KVM_ENCODER_BACKEND_FFMPEG_LIBX264, KVM_ENCODER_BACKEND_FFMPEG_OPENH264,
    KVM_ENCODER_BACKEND_FFMPEG_QSV, KVM_ENCODER_BACKEND_FFMPEG_V4L2M2M,
    KVM_ENCODER_BACKEND_FFMPEG_VAAPI, KVM_ENCODER_BACKEND_FFMPEG_VIDEOTOOLBOX,
    KVM_ENCODER_BACKEND_MJPEG_PASSTHROUGH, KVM_ENCODER_BACKEND_NATIVE_V4L2M2M, KVM_FRAME_MIME_H264,
    KVM_FRAME_MIME_JPEG, KVM_LIMIT_MAX_BITRATE_KBPS, KVM_LIMIT_MAX_FPS, KVM_LIMIT_MAX_FRAME_BYTES,
    KVM_LIMIT_MAX_IMAGE_DIMENSION, KVM_LIMIT_MIN_BITRATE_KBPS, KVM_LIMIT_MIN_FPS,
    KVM_LIMIT_MIN_STREAM_DIMENSION, KVM_PERFORMANCE_TIER_CONSTRAINED,
    KVM_PERFORMANCE_TIER_STANDARD, KVM_VIDEO_CODEC_AUTO, KVM_VIDEO_CODEC_H264,
    KVM_VIDEO_CODEC_MJPEG,
};
use std::collections::{HashMap, VecDeque};
use std::path::{Path, PathBuf};
use std::process::Stdio;
use std::sync::atomic::{AtomicUsize, Ordering};
use std::sync::{Arc, OnceLock};
use std::time::{Duration, Instant};
use tokio::io::{AsyncReadExt, AsyncWriteExt};
use tokio::process::{Child, ChildStdin, Command};
use tokio::sync::{mpsc, Mutex};
use tokio::task::JoinHandle;

static ACTIVE_HW_H264_SESSIONS: AtomicUsize = AtomicUsize::new(0);

#[derive(Debug)]
pub(crate) struct ActiveHwH264SessionGuard {
    counter: Option<Arc<AtomicUsize>>,
}

impl ActiveHwH264SessionGuard {
    pub(crate) fn acquire() -> Self {
        ACTIVE_HW_H264_SESSIONS.fetch_add(1, Ordering::AcqRel);
        Self { counter: None }
    }

    #[cfg(test)]
    pub(crate) fn acquire_on(counter: Arc<AtomicUsize>) -> Self {
        counter.fetch_add(1, Ordering::AcqRel);
        Self {
            counter: Some(counter),
        }
    }
}

impl Drop for ActiveHwH264SessionGuard {
    fn drop(&mut self) {
        let target = self.counter.as_deref().unwrap_or(&ACTIVE_HW_H264_SESSIONS);
        let _ = target.fetch_update(Ordering::AcqRel, Ordering::Acquire, |v| {
            Some(v.saturating_sub(1))
        });
    }
}

pub(crate) fn compute_progress_stall_elapsed(
    oldest_in_flight: Option<Instant>,
    last_au_completed_at: Option<Instant>,
    now: Instant,
) -> Option<Duration> {
    let oldest = oldest_in_flight?;
    let oldest_elapsed = now.saturating_duration_since(oldest);
    Some(match last_au_completed_at {
        Some(last_au) => oldest_elapsed.min(now.saturating_duration_since(last_au)),
        None => oldest_elapsed,
    })
}

pub(crate) fn compute_progress_stall_deadline(
    oldest_in_flight: Option<Instant>,
    last_au_completed_at: Option<Instant>,
    stall_limit: Duration,
) -> Option<tokio::time::Instant> {
    let oldest = oldest_in_flight?;
    let progress_base = match last_au_completed_at {
        Some(last_au) if last_au > oldest => last_au,
        _ => oldest,
    };
    Some(tokio::time::Instant::from_std(progress_base + stall_limit))
}

pub const LOW_MEMORY_THRESHOLD_MIB: u64 = 120;
pub const LOW_MEMORY_STREAK_LIMIT: u32 = 2;
pub const CONSTRAINED_MEM_TOTAL_THRESHOLD_MIB: u64 = 1_536;
pub const CONSTRAINED_SW_MAX_FPS: u64 = 5;
pub const CONSTRAINED_SW_MAX_BITRATE_KBPS: u32 = 400;
pub const CONSTRAINED_SW_THREADS: usize = 2;
pub const CONSTRAINED_SW_MAX_WIDTH: u32 = 1_280;
pub const CONSTRAINED_SW_MAX_HEIGHT: u32 = 720;
pub const STANDARD_SW_MAX_FPS: u64 = 10;
pub const STANDARD_MAX_WIDTH: u32 = 1_920;
pub const STANDARD_MAX_HEIGHT: u32 = 1_080;
pub const ENCODE_LATENCY_OVERLOAD_FACTOR: f64 = 1.5;
pub const MAX_IN_FLIGHT_ENCODE_FRAMES: usize = 16;

const PROBE_TIMEOUT: Duration = Duration::from_millis(8_000);
pub(crate) const LIVE_FLUSH_PROBE_TIMEOUT: Duration = Duration::from_millis(6_000);
pub(crate) const SYSTEM_PROBE_NEGATIVE_CACHE_TTL: Duration = Duration::from_secs(10);
const DEFAULT_STDERR_TAIL_BYTES: usize = 1_024;

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum KvmVideoCodec {
    Auto,
    Mjpeg,
    H264,
}

impl KvmVideoCodec {
    pub fn as_str(self) -> &'static str {
        match self {
            Self::Auto => KVM_VIDEO_CODEC_AUTO,
            Self::Mjpeg => KVM_VIDEO_CODEC_MJPEG,
            Self::H264 => KVM_VIDEO_CODEC_H264,
        }
    }

    pub fn parse(raw: &str) -> Option<Self> {
        match raw.trim() {
            KVM_VIDEO_CODEC_AUTO => Some(Self::Auto),
            KVM_VIDEO_CODEC_MJPEG => Some(Self::Mjpeg),
            KVM_VIDEO_CODEC_H264 => Some(Self::H264),
            _ => None,
        }
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum KvmFrameMimeType {
    Jpeg,
    H264,
}

impl KvmFrameMimeType {
    pub fn as_str(self) -> &'static str {
        match self {
            Self::Jpeg => KVM_FRAME_MIME_JPEG,
            Self::H264 => KVM_FRAME_MIME_H264,
        }
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum KvmEncoderBackend {
    MjpegPassthrough,
    NativeV4l2m2m,
    FfmpegV4l2m2m,
    FfmpegVaapi,
    FfmpegQsv,
    FfmpegVideotoolbox,
    FfmpegLibx264,
    FfmpegOpenh264,
}

impl KvmEncoderBackend {
    pub fn as_str(self) -> &'static str {
        match self {
            Self::MjpegPassthrough => KVM_ENCODER_BACKEND_MJPEG_PASSTHROUGH,
            Self::NativeV4l2m2m => KVM_ENCODER_BACKEND_NATIVE_V4L2M2M,
            Self::FfmpegV4l2m2m => KVM_ENCODER_BACKEND_FFMPEG_V4L2M2M,
            Self::FfmpegVaapi => KVM_ENCODER_BACKEND_FFMPEG_VAAPI,
            Self::FfmpegQsv => KVM_ENCODER_BACKEND_FFMPEG_QSV,
            Self::FfmpegVideotoolbox => KVM_ENCODER_BACKEND_FFMPEG_VIDEOTOOLBOX,
            Self::FfmpegLibx264 => KVM_ENCODER_BACKEND_FFMPEG_LIBX264,
            Self::FfmpegOpenh264 => KVM_ENCODER_BACKEND_FFMPEG_OPENH264,
        }
    }

    pub fn is_hardware(self) -> bool {
        matches!(
            self,
            Self::NativeV4l2m2m
                | Self::FfmpegV4l2m2m
                | Self::FfmpegVaapi
                | Self::FfmpegQsv
                | Self::FfmpegVideotoolbox
        )
    }

    pub fn ffmpeg_encoder_name(self) -> Option<&'static str> {
        match self {
            Self::MjpegPassthrough | Self::NativeV4l2m2m => None,
            Self::FfmpegV4l2m2m => Some("h264_v4l2m2m"),
            Self::FfmpegVaapi => Some("h264_vaapi"),
            Self::FfmpegQsv => Some("h264_qsv"),
            Self::FfmpegVideotoolbox => Some("h264_videotoolbox"),
            Self::FfmpegLibx264 => Some("libx264"),
            Self::FfmpegOpenh264 => Some("libopenh264"),
        }
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum KvmPerformanceTier {
    Constrained,
    Standard,
}

impl KvmPerformanceTier {
    pub fn as_str(self) -> &'static str {
        match self {
            Self::Constrained => KVM_PERFORMANCE_TIER_CONSTRAINED,
            Self::Standard => KVM_PERFORMANCE_TIER_STANDARD,
        }
    }
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct HostProfile {
    pub cpu_cores: usize,
    pub arch: String,
    pub mem_total_mib: Option<u64>,
    pub mem_available_mib: Option<u64>,
}

impl HostProfile {
    pub fn probe() -> Self {
        let cpu_cores = std::thread::available_parallelism()
            .map(|n| n.get())
            .unwrap_or(1);
        let arch = crate::config::runtime_arch().to_string();
        let (mem_total_mib, mem_available_mib) = read_proc_meminfo();
        Self {
            cpu_cores,
            arch,
            mem_total_mib,
            mem_available_mib,
        }
    }

    pub fn is_hardware_constrained(&self) -> bool {
        let arch_lc = self.arch.to_ascii_lowercase();
        let is_constrained_arch = matches!(
            arch_lc.as_str(),
            "armv7" | "armv7l" | "arm" | "armhf"
        );
        let is_low_cores = self.cpu_cores <= 2;
        let is_low_ram = self
            .mem_total_mib
            .is_some_and(|mib| mib <= CONSTRAINED_MEM_TOTAL_THRESHOLD_MIB);
        is_constrained_arch || is_low_cores || is_low_ram
    }
}

pub fn parse_proc_meminfo(raw: &str) -> (Option<u64>, Option<u64>) {
    let mut mem_total_mib = None;
    let mut mem_available_mib = None;
    for line in raw.lines() {
        if let Some(rest) = line.strip_prefix("MemTotal:") {
            mem_total_mib = parse_meminfo_kib_to_mib(rest);
        } else if let Some(rest) = line.strip_prefix("MemAvailable:") {
            mem_available_mib = parse_meminfo_kib_to_mib(rest);
        }
    }
    (mem_total_mib, mem_available_mib)
}

fn parse_meminfo_kib_to_mib(raw: &str) -> Option<u64> {
    let num_str = raw.split_whitespace().next()?;
    let kib = num_str.parse::<u64>().ok()?;
    Some(kib / 1024)
}

pub fn read_proc_meminfo() -> (Option<u64>, Option<u64>) {
    #[cfg(target_os = "linux")]
    {
        if let Ok(raw) = std::fs::read_to_string("/proc/meminfo") {
            return parse_proc_meminfo(&raw);
        }
    }
    (None, None)
}

pub fn read_mem_available_mib() -> Option<u64> {
    read_proc_meminfo().1
}

#[derive(Debug, Clone, Default)]
pub struct KvmEncoderOptions {
    pub ffmpeg_path: Option<String>,
    pub allow_constrained_1080p: bool,
}

#[derive(Debug, Clone, Default)]
pub struct DeviceProbeEnv {
    pub v4l2_nodes: Vec<PathBuf>,
    pub vaapi_render_nodes: Vec<PathBuf>,
    pub is_macos: bool,
}

impl DeviceProbeEnv {
    pub fn probe_host() -> Self {
        let mut v4l2_nodes = Vec::new();
        let mut vaapi_render_nodes = Vec::new();
        #[cfg(target_os = "linux")]
        {
            if let Ok(entries) = std::fs::read_dir("/dev") {
                for entry in entries.flatten() {
                    let name = entry.file_name();
                    let name_str = name.to_string_lossy();
                    if let Some(suffix) = name_str.strip_prefix("video") {
                        if !suffix.is_empty() && suffix.chars().all(|c| c.is_ascii_digit()) {
                            v4l2_nodes.push(entry.path());
                        }
                    }
                }
            }
            v4l2_nodes.sort();
            if let Ok(entries) = std::fs::read_dir("/dev/dri") {
                for entry in entries.flatten() {
                    let name = entry.file_name();
                    let name_str = name.to_string_lossy();
                    if name_str.starts_with("renderD") {
                        vaapi_render_nodes.push(entry.path());
                    }
                }
            }
            vaapi_render_nodes.sort();
        }
        Self {
            v4l2_nodes,
            vaapi_render_nodes,
            is_macos: cfg!(target_os = "macos"),
        }
    }
}

#[derive(Debug, Clone, PartialEq, Eq, Default)]
pub struct FfmpegCapabilities {
    pub ffmpeg_bin: Option<String>,
    pub selected_h264: Option<KvmEncoderBackend>,
    pub available_h264_encoders: Vec<KvmEncoderBackend>,
    pub vaapi_device: Option<String>,
    pub v4l2_m2m_device: Option<String>,
    pub hw_mjpeg_decoders: Vec<String>,
}

impl FfmpegCapabilities {
    pub fn is_h264_available(&self) -> bool {
        match self.selected_h264 {
            Some(KvmEncoderBackend::NativeV4l2m2m) => self.v4l2_m2m_device.is_some(),
            Some(_) => self.ffmpeg_bin.is_some(),
            None => false,
        }
    }

    pub fn hw_mjpeg_decoder_for(&self, backend: KvmEncoderBackend) -> Option<&str> {
        match backend {
            KvmEncoderBackend::FfmpegVaapi => self
                .hw_mjpeg_decoders
                .iter()
                .find(|d| *d == "mjpeg_vaapi" || *d == "vaapi")
                .map(String::as_str),
            KvmEncoderBackend::FfmpegQsv => self
                .hw_mjpeg_decoders
                .iter()
                .find(|d| *d == "mjpeg_qsv")
                .map(String::as_str),
            _ => None,
        }
    }
}

const CANDIDATE_H264_ENCODERS: &[KvmEncoderBackend] = &[
    KvmEncoderBackend::FfmpegV4l2m2m,
    KvmEncoderBackend::FfmpegVaapi,
    KvmEncoderBackend::FfmpegQsv,
    KvmEncoderBackend::FfmpegVideotoolbox,
    KvmEncoderBackend::FfmpegLibx264,
    KvmEncoderBackend::FfmpegOpenh264,
];

fn parse_ffmpeg_codec_list_output(raw: &str) -> Vec<String> {
    let mut names = Vec::new();
    for line in raw.lines() {
        let trimmed = line.trim_start();
        if !trimmed.starts_with('V') {
            continue;
        }
        let mut parts = trimmed.split_whitespace();
        let Some(flags) = parts.next() else {
            continue;
        };
        if flags.len() != 6
            || !flags
                .chars()
                .all(|c| matches!(c, 'V' | 'F' | 'S' | 'X' | 'B' | 'D' | '.'))
        {
            continue;
        }
        if let Some(name) = parts.next() {
            if !name.is_empty()
                && name != "="
                && name
                    .chars()
                    .all(|c| c.is_ascii_alphanumeric() || c == '_' || c == '-')
            {
                names.push(name.to_string());
            }
        }
    }
    names
}

pub fn parse_ffmpeg_encoders_output(raw: &str) -> Vec<String> {
    parse_ffmpeg_codec_list_output(raw)
}

pub fn parse_ffmpeg_decoders_output(raw: &str) -> Vec<String> {
    parse_ffmpeg_codec_list_output(raw)
}

pub fn parse_ffmpeg_hwaccels_output(raw: &str) -> Vec<String> {
    raw.lines()
        .map(str::trim)
        .filter(|line| {
            !line.is_empty()
                && !line.ends_with(':')
                && line.chars().all(|c| c.is_ascii_alphanumeric() || c == '_' || c == '-')
        })
        .map(str::to_string)
        .collect()
}

pub fn select_best_h264_backend(
    listed_encoders: &[String],
    env: &DeviceProbeEnv,
) -> Option<KvmEncoderBackend> {
    select_working_h264_backends(listed_encoders, env, |_| true)
        .into_iter()
        .next()
}

pub fn select_working_h264_backends<F>(
    listed_encoders: &[String],
    env: &DeviceProbeEnv,
    mut smoke_ok: F,
) -> Vec<KvmEncoderBackend>
where
    F: FnMut(KvmEncoderBackend) -> bool,
{
    let mut available = Vec::new();
    for &backend in CANDIDATE_H264_ENCODERS {
        let Some(enc_name) = backend.ffmpeg_encoder_name() else {
            continue;
        };
        if !listed_encoders.iter().any(|n| n == enc_name) {
            continue;
        }
        let device_precondition_ok = match backend {
            KvmEncoderBackend::FfmpegV4l2m2m => !env.v4l2_nodes.is_empty(),
            KvmEncoderBackend::FfmpegVaapi => !env.vaapi_render_nodes.is_empty(),
            KvmEncoderBackend::FfmpegQsv => !cfg!(target_os = "linux") || !env.vaapi_render_nodes.is_empty(),
            KvmEncoderBackend::FfmpegVideotoolbox => env.is_macos,
            KvmEncoderBackend::FfmpegLibx264 | KvmEncoderBackend::FfmpegOpenh264 => true,
            KvmEncoderBackend::MjpegPassthrough | KvmEncoderBackend::NativeV4l2m2m => false,
        };
        if !device_precondition_ok {
            continue;
        }
        if smoke_ok(backend) {
            available.push(backend);
        }
    }
    available
}

pub fn resolve_ffmpeg_executable(explicit: Option<&str>) -> Option<String> {
    if let Some(raw) = explicit {
        let trimmed = raw.trim();
        if trimmed.is_empty() || trimmed.bytes().any(|b| b.is_ascii_control()) {
            return None;
        }
        let path = Path::new(trimmed);
        if path.components().count() > 1 {
            if path.is_file() {
                return Some(trimmed.to_string());
            }
            return None;
        }
        return find_in_path_or_defaults(trimmed);
    }
    find_in_path_or_defaults("ffmpeg")
}

fn find_in_path_or_defaults(bin_name: &str) -> Option<String> {
    if let Some(path_var) = std::env::var_os("PATH") {
        for dir in std::env::split_paths(&path_var) {
            let candidate = dir.join(bin_name);
            if candidate.is_file() {
                return Some(candidate.to_string_lossy().to_string());
            }
            #[cfg(windows)]
            {
                let exe = dir.join(format!("{bin_name}.exe"));
                if exe.is_file() {
                    return Some(exe.to_string_lossy().to_string());
                }
            }
        }
    }
    for fallback in [
        "/usr/bin/ffmpeg",
        "/usr/local/bin/ffmpeg",
        "/opt/homebrew/bin/ffmpeg",
    ] {
        if bin_name == "ffmpeg" && Path::new(fallback).is_file() {
            return Some(fallback.to_string());
        }
    }
    None
}

async fn run_command_with_timeout(
    mut cmd: Command,
    stdin_payload: Option<&[u8]>,
    timeout: Duration,
) -> Option<(bool, Vec<u8>)> {
    cmd.stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .kill_on_drop(true);
    if stdin_payload.is_some() {
        cmd.stdin(Stdio::piped());
    } else {
        cmd.stdin(Stdio::null());
    }
    let mut child = cmd.spawn().ok()?;
    let mut stdin_opt = child.stdin.take();
    if let (Some(mut stdin), Some(bytes)) = (stdin_opt.take(), stdin_payload) {
        let write_res = tokio::time::timeout(timeout, async move {
            let _ = stdin.write_all(bytes).await;
            let _ = stdin.flush().await;
            drop(stdin);
        })
        .await;
        if write_res.is_err() {
            let _ = child.kill().await;
            let _ = child.wait().await;
            return None;
        }
    }
    match tokio::time::timeout(timeout, child.wait_with_output()).await {
        Ok(Ok(out)) => Some((out.status.success(), out.stdout)),
        Ok(Err(_)) | Err(_) => None,
    }
}

fn is_ffmpeg_probe_fatal_stderr(stderr: &str) -> bool {
    [
        "Error while opening encoder",
        "Error initializing output stream",
        "Nothing was written into output file",
        "Conversion failed",
        "Device creation failed",
    ]
    .iter()
    .any(|needle| stderr.contains(needle))
}

const SMOKE_PROBE_JPEG_128X128: &[u8] = &[
    0xFF, 0xD8, 0xFF, 0xE0, 0x00, 0x10, 0x4A, 0x46, 0x49, 0x46, 0x00, 0x01, 0x02, 0x00, 0x00, 0x01,
    0x00, 0x01, 0x00, 0x00, 0xFF, 0xFE, 0x00, 0x10, 0x4C, 0x61, 0x76, 0x63, 0x36, 0x30, 0x2E, 0x33,
    0x31, 0x2E, 0x31, 0x30, 0x32, 0x00, 0xFF, 0xDB, 0x00, 0x43, 0x00, 0x08, 0x28, 0x28, 0x2F, 0x28,
    0x2F, 0x37, 0x37, 0x37, 0x37, 0x37, 0x37, 0x41, 0x3C, 0x41, 0x43, 0x43, 0x43, 0x41, 0x41, 0x41,
    0x41, 0x43, 0x43, 0x43, 0x48, 0x48, 0x48, 0x55, 0x55, 0x55, 0x48, 0x48, 0x48, 0x43, 0x43, 0x48,
    0x48, 0x50, 0x50, 0x55, 0x55, 0x5C, 0x5F, 0x5C, 0x57, 0x57, 0x55, 0x57, 0x5F, 0x5F, 0x64, 0x64,
    0x64, 0x78, 0x78, 0x73, 0x73, 0x8C, 0x8C, 0x91, 0xAC, 0xAC, 0xCF, 0xFF, 0xC4, 0x00, 0x4B, 0x00,
    0x01, 0x01, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00,
    0x00, 0x08, 0x01, 0x01, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00,
    0x00, 0x00, 0x00, 0x00, 0x10, 0x01, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00,
    0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x11, 0x01, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00,
    0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0xFF, 0xC0, 0x00, 0x11, 0x08, 0x00, 0x80, 0x00,
    0x80, 0x03, 0x01, 0x22, 0x00, 0x02, 0x11, 0x00, 0x03, 0x11, 0x00, 0xFF, 0xDA, 0x00, 0x0C, 0x03,
    0x01, 0x00, 0x02, 0x11, 0x03, 0x11, 0x00, 0x3F, 0x00, 0x9F, 0xC0, 0x00, 0x00, 0x00, 0x00, 0x00,
    0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00,
    0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00,
    0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00,
    0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00,
    0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00,
    0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x7F, 0xFF, 0xD9,
];

fn frame_mpjpeg_payload(jpeg: &[u8]) -> Vec<u8> {
    let header = format!(
        "--ffmpegframe\r\nContent-Type: image/jpeg\r\nContent-Length: {}\r\n\r\n",
        jpeg.len()
    );
    let mut out = Vec::with_capacity(header.len() + jpeg.len() + 2);
    out.extend_from_slice(header.as_bytes());
    out.extend_from_slice(jpeg);
    out.extend_from_slice(b"\r\n");
    out
}

async fn run_live_flush_probe(
    ffmpeg_bin: &str,
    args: Vec<String>,
    initial_payload: &[u8],
) -> Result<(), String> {
    let mut cmd = Command::new(ffmpeg_bin);
    cmd.args(&args)
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .kill_on_drop(true);
    let mut child = cmd
        .spawn()
        .map_err(|e| format!("spawn_error: {e}"))?;
    let Some(mut stdin) = child.stdin.take() else {
        let _ = child.kill().await;
        let _ = child.wait().await;
        return Err("missing_stdin".to_string());
    };
    let Some(mut stdout) = child.stdout.take() else {
        let _ = child.kill().await;
        let _ = child.wait().await;
        return Err("missing_stdout".to_string());
    };
    let mut stderr = child.stderr.take();

    let probe_fut = async {
        if let Err(e) = stdin.write_all(initial_payload).await {
            return Err(format!("stdin_write_failed: {e}"));
        }
        if let Err(e) = stdin.flush().await {
            return Err(format!("stdin_flush_failed: {e}"));
        }
        // Keep stdin open to confirm the encoder flushes Frame 1 live without buffering until
        // Frame 2 or EOF (required for static KVM screens).
        let mut demuxer = FlvH264Demuxer::new();
        let mut buf = [0u8; 16 * 1024];
        let mut err_buf = [0u8; 4096];
        let mut stderr_open = stderr.is_some();
        let mut stderr_acc = String::new();
        loop {
            tokio::select! {
                res = stdout.read(&mut buf) => {
                    match res {
                        Ok(0) => {
                            let tail = stderr_acc.trim();
                            return if tail.is_empty() {
                                Err("stdout_eof".to_string())
                            } else {
                                Err(format!("stdout_eof: {}", super::truncate_utf16_units(tail, 240)))
                            };
                        }
                        Err(e) => return Err(format!("stdout_read_error: {e}")),
                        Ok(n) => match demuxer.push_bytes(&buf[..n]) {
                            Ok(aus) if !aus.is_empty() => return Ok(()),
                            Ok(_) => continue,
                            Err(e) => return Err(format!("parse_error: {e}")),
                        },
                    }
                }
                res = async {
                    if let Some(ref mut err_rx) = stderr {
                        err_rx.read(&mut err_buf).await
                    } else {
                        std::future::pending().await
                    }
                }, if stderr_open => {
                    match res {
                        Ok(0) | Err(_) => {
                            stderr_open = false;
                        }
                        Ok(n) => {
                            if stderr_acc.len() < 16 * 1024 {
                                stderr_acc.push_str(&String::from_utf8_lossy(&err_buf[..n]));
                            }
                            if is_ffmpeg_probe_fatal_stderr(&stderr_acc) {
                                return Err(format!(
                                    "fatal_stderr: {}",
                                    super::truncate_utf16_units(stderr_acc.trim(), 240)
                                ));
                            }
                        }
                    }
                }
            }
        }
    };
    let result = match tokio::time::timeout(LIVE_FLUSH_PROBE_TIMEOUT, probe_fut).await {
        Ok(res) => res,
        Err(_) => Err(format!(
            "timeout_after_{}ms",
            LIVE_FLUSH_PROBE_TIMEOUT.as_millis()
        )),
    };
    drop(stdin);
    let _ = child.kill().await;
    let _ = child.wait().await;
    result
}

async fn smoke_probe_encoder(
    ffmpeg_bin: &str,
    backend: KvmEncoderBackend,
    vaapi_device: Option<&str>,
) -> bool {
    let Some(enc_name) = backend.ffmpeg_encoder_name() else {
        return false;
    };
    let mut args: Vec<String> = vec![
        "-hide_banner".into(),
        "-loglevel".into(),
        "error".into(),
    ];
    if backend == KvmEncoderBackend::FfmpegVaapi {
        if let Some(dev) = vaapi_device {
            args.push("-vaapi_device".into());
            args.push(dev.to_string());
        }
    }
    let input_pix_fmt = if backend == KvmEncoderBackend::FfmpegV4l2m2m {
        "nv12"
    } else {
        "yuv420p"
    };
    args.extend([
        "-f".into(),
        "rawvideo".into(),
        "-pix_fmt".into(),
        input_pix_fmt.into(),
        "-s".into(),
        "128x128".into(),
        "-i".into(),
        "pipe:0".into(),
    ]);
    if backend == KvmEncoderBackend::FfmpegVaapi {
        args.extend(["-vf".into(), "format=nv12,hwupload".into()]);
    }
    args.extend([
        "-c:v".into(),
        enc_name.to_string(),
        "-threads".into(),
        "1".into(),
    ]);
    match backend {
        KvmEncoderBackend::FfmpegLibx264 => {
            args.extend([
                "-preset".into(),
                "ultrafast".into(),
                "-tune".into(),
                "zerolatency".into(),
                "-profile:v".into(),
                "baseline".into(),
            ]);
        }
        KvmEncoderBackend::FfmpegVideotoolbox => {
            args.extend(["-realtime".into(), "true".into(), "-bf".into(), "0".into()]);
        }
        _ => {}
    }
    args.extend([
        "-metadata".into(),
        "comment=imcodes_smoke_probe".into(),
        "-flush_packets".into(),
        "1".into(),
        "-f".into(),
        "flv".into(),
        "pipe:1".into(),
    ]);
    let dummy_raw_frame = vec![0u8; 128 * 128 * 3 / 2];
    let started = Instant::now();
    match run_live_flush_probe(ffmpeg_bin, args, &dummy_raw_frame).await {
        Ok(()) => {
            eprintln!(
                "imcodes-edge: kvm h264 smoke probe ok backend={} elapsed_ms={}",
                backend.as_str(),
                started.elapsed().as_millis()
            );
            true
        }
        Err(reason) => {
            eprintln!(
                "imcodes-edge: kvm h264 smoke probe failed backend={} elapsed_ms={} reason={}",
                backend.as_str(),
                started.elapsed().as_millis(),
                reason
            );
            false
        }
    }
}

async fn smoke_probe_hw_mjpeg_encoder(
    ffmpeg_bin: &str,
    backend: KvmEncoderBackend,
    hw_decoder_mode: &str,
    vaapi_device: Option<&str>,
) -> bool {
    let Some(enc_name) = backend.ffmpeg_encoder_name() else {
        return false;
    };
    let mut args: Vec<String> = vec![
        "-hide_banner".into(),
        "-loglevel".into(),
        "error".into(),
    ];
    match backend {
        KvmEncoderBackend::FfmpegVaapi => {
            if let Some(dev) = vaapi_device {
                args.push("-vaapi_device".into());
                args.push(dev.to_string());
            }
            args.extend([
                "-hwaccel".into(),
                "vaapi".into(),
                "-hwaccel_output_format".into(),
                "vaapi".into(),
            ]);
            if hw_decoder_mode == "mjpeg_vaapi" {
                args.extend(["-c:v".into(), "mjpeg_vaapi".into()]);
            }
            args.extend(["-f".into(), "mpjpeg".into(), "-i".into(), "pipe:0".into()]);
            args.extend([
                "-vf".into(),
                "scale_vaapi=w='min(128,iw)':h='min(128,ih)':force_original_aspect_ratio=decrease:format=nv12".into(),
            ]);
        }
        KvmEncoderBackend::FfmpegQsv => {
            args.extend([
                "-hwaccel".into(),
                "qsv".into(),
                "-hwaccel_output_format".into(),
                "qsv".into(),
                "-c:v".into(),
                "mjpeg_qsv".into(),
                "-f".into(),
                "mpjpeg".into(),
                "-i".into(),
                "pipe:0".into(),
                "-vf".into(),
                "scale_qsv=w='trunc(iw*min(1,min(128/iw,128/ih))/2)*2':h='trunc(ih*min(1,min(128/iw,128/ih))/2)*2':format=nv12".into(),
            ]);
        }
        _ => return false,
    }
    args.extend([
        "-c:v".into(),
        enc_name.to_string(),
        "-metadata".into(),
        "comment=imcodes_smoke_probe".into(),
        "-flush_packets".into(),
        "1".into(),
        "-f".into(),
        "flv".into(),
        "pipe:1".into(),
    ]);
    let payload = frame_mpjpeg_payload(SMOKE_PROBE_JPEG_128X128);
    run_live_flush_probe(ffmpeg_bin, args, &payload).await.is_ok()
}

pub async fn probe_ffmpeg_capabilities(
    opts: &KvmEncoderOptions,
    env: &DeviceProbeEnv,
) -> FfmpegCapabilities {
    let nodes_for_native = env.v4l2_nodes.clone();
    let v4l2_m2m_device = if nodes_for_native.is_empty() {
        None
    } else {
        tokio::task::spawn_blocking(move || super::v4l2_m2m::probe_native_v4l2_m2m_device(&nodes_for_native))
            .await
            .ok()
            .flatten()
    };
    probe_ffmpeg_capabilities_with_native_result(opts, env, v4l2_m2m_device).await
}

pub(crate) async fn probe_ffmpeg_capabilities_with_native_result(
    opts: &KvmEncoderOptions,
    env: &DeviceProbeEnv,
    v4l2_m2m_device: Option<String>,
) -> FfmpegCapabilities {
    let mut available_h264_encoders = Vec::new();
    if v4l2_m2m_device.is_some() {
        available_h264_encoders.push(KvmEncoderBackend::NativeV4l2m2m);
    }

    if v4l2_m2m_device.is_some() {
        let selected_h264 = available_h264_encoders.first().copied();
        eprintln!(
            "imcodes-edge: kvm h264 probe done: selected={:?} available={:?} v4l2_m2m={:?} ffmpeg=skipped",
            selected_h264.map(|b| b.as_str()),
            available_h264_encoders.iter().map(|b| b.as_str()).collect::<Vec<_>>(),
            v4l2_m2m_device.as_deref()
        );
        return FfmpegCapabilities {
            ffmpeg_bin: None,
            selected_h264,
            available_h264_encoders,
            vaapi_device: None,
            v4l2_m2m_device,
            hw_mjpeg_decoders: Vec::new(),
        };
    }

    let vaapi_device = env
        .vaapi_render_nodes
        .first()
        .map(|p| p.to_string_lossy().to_string());

    let Some(ffmpeg_bin) = resolve_ffmpeg_executable(opts.ffmpeg_path.as_deref()) else {
        let selected_h264 = available_h264_encoders.first().copied();
        eprintln!(
            "imcodes-edge: kvm h264 probe done: ffmpeg=none selected={:?} available={:?} v4l2_m2m={:?}",
            selected_h264.map(|b| b.as_str()),
            available_h264_encoders.iter().map(|b| b.as_str()).collect::<Vec<_>>(),
            v4l2_m2m_device.as_deref()
        );
        return FfmpegCapabilities {
            ffmpeg_bin: None,
            selected_h264,
            available_h264_encoders,
            vaapi_device,
            v4l2_m2m_device,
            hw_mjpeg_decoders: Vec::new(),
        };
    };

    let mut list_enc_cmd = Command::new(&ffmpeg_bin);
    list_enc_cmd.args(["-hide_banner", "-encoders"]);
    let mut list_dec_cmd = Command::new(&ffmpeg_bin);
    list_dec_cmd.args(["-hide_banner", "-decoders"]);
    let mut list_hw_cmd = Command::new(&ffmpeg_bin);
    list_hw_cmd.args(["-hide_banner", "-hwaccels"]);

    let list_started = Instant::now();
    let (enc_res, dec_res, hw_res) = tokio::join!(
        run_command_with_timeout(list_enc_cmd, None, PROBE_TIMEOUT),
        run_command_with_timeout(list_dec_cmd, None, PROBE_TIMEOUT),
        run_command_with_timeout(list_hw_cmd, None, PROBE_TIMEOUT),
    );
    let Some((true, enc_stdout)) = enc_res else {
        let reason = match enc_res {
            None => format!("timeout_or_spawn_error (timeout_ms={})", PROBE_TIMEOUT.as_millis()),
            Some((false, _)) => "non_zero_exit".to_string(),
            Some((true, _)) => unreachable!(),
        };
        let selected_h264 = available_h264_encoders.first().copied();
        eprintln!(
            "imcodes-edge: kvm ffmpeg -encoders probe failed bin={} elapsed_ms={} reason={} selected={:?} v4l2_m2m={:?}",
            ffmpeg_bin,
            list_started.elapsed().as_millis(),
            reason,
            selected_h264.map(|b| b.as_str()),
            v4l2_m2m_device.as_deref()
        );
        return FfmpegCapabilities {
            ffmpeg_bin: None,
            selected_h264,
            available_h264_encoders,
            vaapi_device,
            v4l2_m2m_device,
            hw_mjpeg_decoders: Vec::new(),
        };
    };
    let listed = parse_ffmpeg_encoders_output(&String::from_utf8_lossy(&enc_stdout));
    let listed_decoders = dec_res
        .filter(|(ok, _)| *ok)
        .map(|(_, out)| parse_ffmpeg_decoders_output(&String::from_utf8_lossy(&out)))
        .unwrap_or_default();
    let listed_hwaccels = hw_res
        .filter(|(ok, _)| *ok)
        .map(|(_, out)| parse_ffmpeg_hwaccels_output(&String::from_utf8_lossy(&out)))
        .unwrap_or_default();

    let prefiltered = select_working_h264_backends(&listed, env, |_| true);
    let probes = prefiltered.iter().map(|&backend| {
        let bin = ffmpeg_bin.clone();
        let vaapi = vaapi_device.clone();
        async move {
            let ok = smoke_probe_encoder(&bin, backend, vaapi.as_deref()).await;
            (backend, ok)
        }
    });
    let results = futures_util::future::join_all(probes).await;
    let ffmpeg_encoders: Vec<KvmEncoderBackend> = results
        .into_iter()
        .filter_map(|(b, ok)| if ok { Some(b) } else { None })
        .collect();
    available_h264_encoders.extend(ffmpeg_encoders.iter().copied());

    let mut hw_mjpeg_decoders = Vec::new();
    if ffmpeg_encoders.contains(&KvmEncoderBackend::FfmpegVaapi) {
        let vaapi_mode = if listed_decoders.iter().any(|d| d == "mjpeg_vaapi") {
            Some("mjpeg_vaapi")
        } else if listed_hwaccels.iter().any(|h| h == "vaapi")
            && (listed_decoders.is_empty() || listed_decoders.iter().any(|d| d == "mjpeg"))
        {
            Some("vaapi")
        } else {
            None
        };
        if let Some(mode) = vaapi_mode {
            if smoke_probe_hw_mjpeg_encoder(
                &ffmpeg_bin,
                KvmEncoderBackend::FfmpegVaapi,
                mode,
                vaapi_device.as_deref(),
            )
            .await
            {
                hw_mjpeg_decoders.push(mode.to_string());
            }
        }
    }
    if ffmpeg_encoders.contains(&KvmEncoderBackend::FfmpegQsv)
        && listed_decoders.iter().any(|d| d == "mjpeg_qsv")
        && smoke_probe_hw_mjpeg_encoder(&ffmpeg_bin, KvmEncoderBackend::FfmpegQsv, "mjpeg_qsv", None)
            .await
    {
        hw_mjpeg_decoders.push("mjpeg_qsv".to_string());
    }

    let selected_h264 = available_h264_encoders.first().copied();
    eprintln!(
        "imcodes-edge: kvm h264 probe done: selected={:?} available={:?} v4l2_m2m={:?} ffmpeg={}",
        selected_h264.map(|b| b.as_str()),
        available_h264_encoders.iter().map(|b| b.as_str()).collect::<Vec<_>>(),
        v4l2_m2m_device.as_deref(),
        ffmpeg_bin
    );
    FfmpegCapabilities {
        ffmpeg_bin: Some(ffmpeg_bin),
        selected_h264,
        available_h264_encoders,
        vaapi_device,
        v4l2_m2m_device,
        hw_mjpeg_decoders,
    }
}

pub(crate) const SYSTEM_PROBE_CACHE_TTL: Duration = Duration::from_secs(30 * 60);

#[derive(Debug, Default)]
pub(crate) struct HostSystemProbeCache {
    pub(crate) native: Option<(Instant, FfmpegCapabilities)>,
    pub(crate) default_entry: Option<(Instant, FfmpegCapabilities)>,
    pub(crate) by_ffmpeg_path: HashMap<String, (Instant, FfmpegCapabilities)>,
    default_probe_flight: Arc<Mutex<()>>,
}

fn cache_entry_for_path<'a>(
    cache: &'a HostSystemProbeCache,
    ffmpeg_path: Option<&str>,
) -> Option<&'a (Instant, FfmpegCapabilities)> {
    match ffmpeg_path {
        Some(path) => cache.by_ffmpeg_path.get(path),
        None => cache.default_entry.as_ref(),
    }
}

fn set_cache_entry_for_path(
    cache: &mut HostSystemProbeCache,
    ffmpeg_path: Option<&str>,
    entry: (Instant, FfmpegCapabilities),
) {
    match ffmpeg_path {
        Some(path) => {
            cache.by_ffmpeg_path.insert(path.to_string(), entry);
        }
        None => {
            cache.default_entry = Some(entry);
        }
    }
}

pub(crate) fn effective_probe_cache_ttl(
    caps: &FfmpegCapabilities,
    negative_ttl: Duration,
) -> Duration {
    if caps.is_h264_available() {
        SYSTEM_PROBE_CACHE_TTL
    } else {
        negative_ttl
    }
}

pub(crate) fn system_probe_cache_ttl(caps: &FfmpegCapabilities) -> Duration {
    effective_probe_cache_ttl(caps, SYSTEM_PROBE_NEGATIVE_CACHE_TTL)
}

fn check_probe_cache(
    cache: &HostSystemProbeCache,
    ffmpeg_path: Option<&str>,
    negative_ttl: Duration,
    active_hw_sessions: usize,
) -> Option<FfmpegCapabilities> {
    if active_hw_sessions > 0 {
        if let Some((_, ref native_caps)) = cache.native {
            return Some(native_caps.clone());
        }
        if let Some((_, ref slot_caps)) = cache_entry_for_path(cache, ffmpeg_path) {
            if slot_caps.is_h264_available() {
                return Some(slot_caps.clone());
            }
        }
    }
    // A fresh NativeV4l2m2m positive result short-circuits every caller regardless of ffmpeg_path.
    if let Some((probed_at, ref native_caps)) = cache.native {
        if probed_at.elapsed() < SYSTEM_PROBE_CACHE_TTL {
            return Some(native_caps.clone());
        }
    }
    if let Some((probed_at, ref slot_caps)) = cache_entry_for_path(cache, ffmpeg_path) {
        if probed_at.elapsed() < effective_probe_cache_ttl(slot_caps, negative_ttl) {
            return Some(slot_caps.clone());
        }
    }
    None
}

pub(crate) async fn probe_system_ffmpeg_cached_with<G, F, Fut>(
    cache: &Mutex<HostSystemProbeCache>,
    ffmpeg_path: Option<&str>,
    negative_ttl: Duration,
    active_hw_sessions: G,
    probe_fn: F,
) -> FfmpegCapabilities
where
    G: Fn() -> usize,
    F: FnOnce() -> Fut,
    Fut: std::future::Future<Output = FfmpegCapabilities>,
{
    let default_flight = {
        let guard = cache.lock().await;
        // Always read active hardware session count inside the cache lock (never a pre-lock snapshot).
        if let Some(hit) = check_probe_cache(&guard, ffmpeg_path, negative_ttl, active_hw_sessions())
        {
            return hit;
        }
        ffmpeg_path
            .is_none()
            .then(|| Arc::clone(&guard.default_probe_flight))
    };

    // Only serialize cold default (`ffmpeg_path: None`) probes to avoid a thundering herd.
    // Explicit `ffmpeg_path: Some(...)` probes never hold `cache` or `default_probe_flight`
    // across `probe_fn().await`, so slow custom/mock binaries cannot block default probes.
    let _default_flight_guard = if let Some(ref flight) = default_flight {
        let flight_guard = flight.lock().await;
        let guard = cache.lock().await;
        if let Some(hit) = check_probe_cache(&guard, ffmpeg_path, negative_ttl, active_hw_sessions())
        {
            return hit;
        }
        Some(flight_guard)
    } else {
        None
    };

    let caps = probe_fn().await;
    let now = Instant::now();
    let mut guard = cache.lock().await;
    if caps.selected_h264 == Some(KvmEncoderBackend::NativeV4l2m2m) {
        guard.native = Some((now, caps.clone()));
        set_cache_entry_for_path(&mut guard, ffmpeg_path, (now, caps.clone()));
        return caps;
    }
    // Re-check inside lock after awaiting the probe so a concurrently started native session
    // cannot have its cached native capability overwritten by an EBUSY fallback result.
    if active_hw_sessions() > 0 {
        if let Some((_, ref native_caps)) = guard.native {
            return native_caps.clone();
        }
    }
    set_cache_entry_for_path(&mut guard, ffmpeg_path, (now, caps.clone()));
    caps
}

pub(crate) async fn probe_host_system_ffmpeg_cached_with_env(
    opts: &KvmEncoderOptions,
    env: DeviceProbeEnv,
    negative_ttl: Duration,
) -> FfmpegCapabilities {
    static CACHE: OnceLock<Mutex<HostSystemProbeCache>> = OnceLock::new();
    let lock = CACHE.get_or_init(|| Mutex::new(HostSystemProbeCache::default()));
    probe_system_ffmpeg_cached_with(
        lock,
        opts.ffmpeg_path.as_deref(),
        negative_ttl,
        || ACTIVE_HW_H264_SESSIONS.load(Ordering::Acquire),
        || probe_ffmpeg_capabilities(opts, &env),
    )
    .await
}

pub async fn probe_host_system_ffmpeg_cached(opts: &KvmEncoderOptions) -> FfmpegCapabilities {
    let env = DeviceProbeEnv::probe_host();
    probe_host_system_ffmpeg_cached_with_env(opts, env, SYSTEM_PROBE_NEGATIVE_CACHE_TTL).await
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct EncoderPlan {
    pub codec: KvmVideoCodec,
    pub backend: KvmEncoderBackend,
    pub performance_tier: KvmPerformanceTier,
    pub fps: u64,
    pub max_width: u32,
    pub max_height: u32,
    pub max_bitrate_kbps: u32,
    pub threads: Option<usize>,
    pub vaapi_device: Option<String>,
    pub v4l2_m2m_device: Option<String>,
    pub hw_mjpeg_decoder: Option<String>,
}

pub fn compute_encoder_plan(
    host: &HostProfile,
    caps: &FfmpegCapabilities,
    requested_codec: Option<KvmVideoCodec>,
    requested_fps: u64,
    requested_max_width: Option<u32>,
    requested_max_height: Option<u32>,
    requested_max_bitrate_kbps: Option<u32>,
    allow_constrained_1080p: bool,
) -> EncoderPlan {
    let host_constrained = host.is_hardware_constrained();
    let clamped_req_fps = requested_fps.clamp(KVM_LIMIT_MIN_FPS, KVM_LIMIT_MAX_FPS);
    let wants_h264 = matches!(
        requested_codec,
        Some(KvmVideoCodec::Auto | KvmVideoCodec::H264)
    );

    let selected_h264 = if wants_h264 && caps.is_h264_available() {
        caps.selected_h264
    } else {
        None
    };

    let Some(backend) = selected_h264 else {
        return EncoderPlan {
            codec: KvmVideoCodec::Mjpeg,
            backend: KvmEncoderBackend::MjpegPassthrough,
            performance_tier: if host_constrained {
                KvmPerformanceTier::Constrained
            } else {
                KvmPerformanceTier::Standard
            },
            fps: clamped_req_fps,
            max_width: requested_max_width
                .unwrap_or(STANDARD_MAX_WIDTH)
                .clamp(64, KVM_LIMIT_MAX_IMAGE_DIMENSION),
            max_height: requested_max_height
                .unwrap_or(STANDARD_MAX_HEIGHT)
                .clamp(64, KVM_LIMIT_MAX_IMAGE_DIMENSION),
            max_bitrate_kbps: requested_max_bitrate_kbps
                .unwrap_or(2_000)
                .clamp(KVM_LIMIT_MIN_BITRATE_KBPS, KVM_LIMIT_MAX_BITRATE_KBPS),
            threads: None,
            vaapi_device: None,
            v4l2_m2m_device: None,
            hw_mjpeg_decoder: None,
        };
    };

    if backend.is_hardware() {
        let cap_bitrate = 8_000u32;
        return EncoderPlan {
            codec: KvmVideoCodec::H264,
            backend,
            performance_tier: KvmPerformanceTier::Standard,
            fps: clamped_req_fps.min(KVM_LIMIT_MAX_FPS),
            max_width: even_dim(
                requested_max_width
                    .map(|w| w.min(STANDARD_MAX_WIDTH))
                    .unwrap_or(STANDARD_MAX_WIDTH),
            ),
            max_height: even_dim(
                requested_max_height
                    .map(|h| h.min(STANDARD_MAX_HEIGHT))
                    .unwrap_or(STANDARD_MAX_HEIGHT),
            ),
            max_bitrate_kbps: requested_max_bitrate_kbps
                .map(|b| b.min(cap_bitrate))
                .unwrap_or(2_000)
                .clamp(KVM_LIMIT_MIN_BITRATE_KBPS, cap_bitrate),
            threads: if backend == KvmEncoderBackend::NativeV4l2m2m {
                let env_override = std::env::var("IMCODES_KVM_DECODE_THREADS")
                    .ok()
                    .and_then(|v| v.parse::<usize>().ok())
                    .map(|n| n.clamp(1, 4));
                Some(env_override.unwrap_or_else(|| host.cpu_cores.clamp(2, 4)))
            } else {
                Some(host.cpu_cores.clamp(1, 4))
            },
            vaapi_device: if backend == KvmEncoderBackend::FfmpegVaapi {
                caps.vaapi_device.clone()
            } else {
                None
            },
            v4l2_m2m_device: if backend == KvmEncoderBackend::NativeV4l2m2m {
                caps.v4l2_m2m_device.clone()
            } else {
                None
            },
            hw_mjpeg_decoder: caps.hw_mjpeg_decoder_for(backend).map(str::to_string),
        };
    }

    if host_constrained {
        let ceiling_w = if allow_constrained_1080p {
            STANDARD_MAX_WIDTH
        } else {
            CONSTRAINED_SW_MAX_WIDTH
        };
        let ceiling_h = if allow_constrained_1080p {
            STANDARD_MAX_HEIGHT
        } else {
            CONSTRAINED_SW_MAX_HEIGHT
        };
        return EncoderPlan {
            codec: KvmVideoCodec::H264,
            backend,
            performance_tier: KvmPerformanceTier::Constrained,
            fps: clamped_req_fps.min(CONSTRAINED_SW_MAX_FPS),
            max_width: even_dim(
                requested_max_width
                    .map(|w| w.min(ceiling_w))
                    .unwrap_or(ceiling_w),
            ),
            max_height: even_dim(
                requested_max_height
                    .map(|h| h.min(ceiling_h))
                    .unwrap_or(ceiling_h),
            ),
            max_bitrate_kbps: requested_max_bitrate_kbps
                .map(|b| b.min(CONSTRAINED_SW_MAX_BITRATE_KBPS))
                .unwrap_or(CONSTRAINED_SW_MAX_BITRATE_KBPS)
                .clamp(KVM_LIMIT_MIN_BITRATE_KBPS, CONSTRAINED_SW_MAX_BITRATE_KBPS),
            threads: Some(CONSTRAINED_SW_THREADS),
            vaapi_device: None,
            v4l2_m2m_device: None,
            hw_mjpeg_decoder: None,
        };
    }

    let threads = (host.cpu_cores / 2).max(2).min(4);
    let cap_bitrate = 4_000u32;
    EncoderPlan {
        codec: KvmVideoCodec::H264,
        backend,
        performance_tier: KvmPerformanceTier::Standard,
        fps: clamped_req_fps.min(STANDARD_SW_MAX_FPS),
        max_width: even_dim(
            requested_max_width
                .map(|w| w.min(STANDARD_MAX_WIDTH))
                .unwrap_or(STANDARD_MAX_WIDTH),
        ),
        max_height: even_dim(
            requested_max_height
                .map(|h| h.min(STANDARD_MAX_HEIGHT))
                .unwrap_or(STANDARD_MAX_HEIGHT),
        ),
        max_bitrate_kbps: requested_max_bitrate_kbps
            .map(|b| b.min(cap_bitrate))
            .unwrap_or(1_500)
            .clamp(KVM_LIMIT_MIN_BITRATE_KBPS, cap_bitrate),
        threads: Some(threads),
        vaapi_device: None,
        v4l2_m2m_device: None,
        hw_mjpeg_decoder: None,
    }
}

fn even_dim(v: u32) -> u32 {
    (v.max(KVM_LIMIT_MIN_STREAM_DIMENSION)) & !1
}

pub fn build_ffmpeg_args(plan: &EncoderPlan) -> Vec<String> {
    let Some(enc_name) = plan.backend.ffmpeg_encoder_name() else {
        return Vec::new();
    };
    let mut args = vec![
        "-hide_banner".to_string(),
        "-loglevel".to_string(),
        "warning".to_string(),
    ];
    if plan.backend == KvmEncoderBackend::FfmpegVaapi {
        if let Some(ref dev) = plan.vaapi_device {
            args.push("-vaapi_device".to_string());
            args.push(dev.clone());
        }
    }

    let use_hw_vaapi_mjpeg = plan.backend == KvmEncoderBackend::FfmpegVaapi
        && matches!(plan.hw_mjpeg_decoder.as_deref(), Some("mjpeg_vaapi" | "vaapi"));
    let use_hw_qsv_mjpeg = plan.backend == KvmEncoderBackend::FfmpegQsv
        && plan.hw_mjpeg_decoder.as_deref() == Some("mjpeg_qsv");

    if use_hw_vaapi_mjpeg {
        args.extend([
            "-hwaccel".to_string(),
            "vaapi".to_string(),
            "-hwaccel_output_format".to_string(),
            "vaapi".to_string(),
        ]);
        if plan.hw_mjpeg_decoder.as_deref() == Some("mjpeg_vaapi") {
            args.extend(["-c:v".to_string(), "mjpeg_vaapi".to_string()]);
        }
    } else if use_hw_qsv_mjpeg {
        args.extend([
            "-hwaccel".to_string(),
            "qsv".to_string(),
            "-hwaccel_output_format".to_string(),
            "qsv".to_string(),
            "-c:v".to_string(),
            "mjpeg_qsv".to_string(),
        ]);
    } else {
        let hw_threads = plan
            .backend
            .is_hardware()
            .then_some(plan.threads)
            .flatten()
            .filter(|&t| t > 1);
        if let Some(t) = hw_threads {
            args.extend([
                "-thread_type".to_string(),
                "slice".to_string(),
                "-threads".to_string(),
                t.to_string(),
            ]);
        }
    }
    args.extend([
        "-f".to_string(),
        "mpjpeg".to_string(),
        "-i".to_string(),
        "pipe:0".to_string(),
    ]);
    if use_hw_vaapi_mjpeg {
        args.extend([
            "-vf".to_string(),
            format!(
                "scale_vaapi=w='min({},iw)':h='min({},ih)':force_original_aspect_ratio=decrease:format=nv12",
                plan.max_width, plan.max_height
            ),
        ]);
    } else if use_hw_qsv_mjpeg {
        args.extend([
            "-vf".to_string(),
            format!(
                "scale_qsv=w='trunc(iw*min(1,min({w}/iw,{h}/ih))/2)*2':h='trunc(ih*min(1,min({w}/iw,{h}/ih))/2)*2':format=nv12",
                w = plan.max_width,
                h = plan.max_height
            ),
        ]);
    } else {
        if plan.backend.is_hardware() {
            if let Some(t) = plan.threads.filter(|&t| t > 1) {
                args.extend(["-filter_threads".to_string(), t.to_string()]);
            }
            args.extend(["-sws_flags".to_string(), "fast_bilinear".to_string()]);
        }

        // Constrain BOTH width and height simultaneously across every aspect ratio (5:4, portrait,
        // ultra-wide, or custom maxWidth/maxHeight), preserving aspect ratio without upscaling, and
        // clamping final dimensions to even integers <= max_width / max_height for YUV420p H.264.
        let scale_expr = format!(
            "scale='min({},iw)':'min({},ih)':force_original_aspect_ratio=decrease,scale=trunc(iw/2)*2:trunc(ih/2)*2",
            plan.max_width, plan.max_height
        );
        if plan.backend == KvmEncoderBackend::FfmpegVaapi {
            args.extend(["-vf".to_string(), format!("{scale_expr},format=nv12,hwupload")]);
        } else if plan.backend == KvmEncoderBackend::FfmpegV4l2m2m {
            args.extend(["-vf".to_string(), format!("{scale_expr},format=nv12")]);
        } else {
            args.extend([
                "-vf".to_string(),
                scale_expr,
                "-pix_fmt".to_string(),
                "yuv420p".to_string(),
            ]);
        }
    }

    let gop = (plan.fps.max(1) * 2).clamp(2, 30);
    let br = format!("{}k", plan.max_bitrate_kbps);
    let buf = format!("{}k", plan.max_bitrate_kbps.saturating_mul(2));

    args.extend(["-c:v".to_string(), enc_name.to_string()]);
    match plan.backend {
        KvmEncoderBackend::FfmpegLibx264 => {
            if let Some(t) = plan.threads {
                args.extend(["-threads".to_string(), t.to_string()]);
            }
            args.extend([
                "-preset".to_string(),
                "ultrafast".to_string(),
                "-tune".to_string(),
                "zerolatency".to_string(),
                "-profile:v".to_string(),
                "baseline".to_string(),
                "-g".to_string(),
                gop.to_string(),
                "-keyint_min".to_string(),
                gop.to_string(),
                "-b:v".to_string(),
                br.clone(),
                "-maxrate".to_string(),
                br,
                "-bufsize".to_string(),
                buf,
            ]);
        }
        KvmEncoderBackend::FfmpegOpenh264 => {
            if let Some(t) = plan.threads {
                args.extend(["-threads".to_string(), t.to_string()]);
            }
            args.extend([
                "-g".to_string(),
                gop.to_string(),
                "-b:v".to_string(),
                br.clone(),
                "-maxrate".to_string(),
                br,
            ]);
        }
        KvmEncoderBackend::FfmpegVideotoolbox => {
            args.extend([
                "-realtime".to_string(),
                "true".to_string(),
                "-g".to_string(),
                gop.to_string(),
                "-b:v".to_string(),
                br.clone(),
                "-maxrate".to_string(),
                br,
            ]);
        }
        KvmEncoderBackend::FfmpegV4l2m2m
        | KvmEncoderBackend::FfmpegVaapi
        | KvmEncoderBackend::FfmpegQsv => {
            args.extend([
                "-g".to_string(),
                gop.to_string(),
                "-b:v".to_string(),
                br.clone(),
                "-maxrate".to_string(),
                br,
            ]);
        }
        KvmEncoderBackend::MjpegPassthrough | KvmEncoderBackend::NativeV4l2m2m => {}
    }

    args.extend([
        "-an".to_string(),
        "-sn".to_string(),
        "-dn".to_string(),
        "-flush_packets".to_string(),
        "1".to_string(),
        "-f".to_string(),
        "flv".to_string(),
        "pipe:1".to_string(),
    ]);
    args
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct AnnexBAccessUnit {
    pub data: Vec<u8>,
    pub keyframe: bool,
    pub width: Option<u32>,
    pub height: Option<u32>,
    pub likely_black: Option<bool>,
}

#[derive(Debug, Default)]
pub struct AnnexBAccessUnitParser {
    stream_buf: Vec<u8>,
    current_au: Vec<u8>,
    au_has_vcl: bool,
    au_is_keyframe: bool,
    au_has_sps: bool,
    au_has_pps: bool,
    cached_sps: Option<Vec<u8>>,
    cached_pps: Option<Vec<u8>>,
    encoded_dims: Option<(u32, u32)>,
}

impl AnnexBAccessUnitParser {
    pub fn new() -> Self {
        Self::default()
    }

    pub fn push_bytes(&mut self, chunk: &[u8]) -> Result<Vec<AnnexBAccessUnit>, String> {
        if chunk.is_empty() {
            return Ok(Vec::new());
        }
        self.stream_buf.extend_from_slice(chunk);
        if self.stream_buf.len() > KVM_LIMIT_MAX_FRAME_BYTES * 2 {
            self.stream_buf.clear();
            return Err("Annex-B stream buffer overflow".to_string());
        }

        let mut emitted = Vec::new();
        let Some(first_sc) = find_start_code(&self.stream_buf, 0) else {
            // Retain trailing up to 3 bytes in case a 4-byte start code spans chunks.
            if self.stream_buf.len() > 3 {
                let drop_len = self.stream_buf.len() - 3;
                self.stream_buf.drain(..drop_len);
            }
            return Ok(emitted);
        };
        if first_sc.offset > 0 {
            self.stream_buf.drain(..first_sc.offset);
        }

        loop {
            let Some(sc0) = find_start_code(&self.stream_buf, 0) else {
                break;
            };
            let nal_start = sc0.offset + sc0.len;
            let Some(sc1) = find_start_code(&self.stream_buf, nal_start) else {
                break;
            };
            let full_nal = self.stream_buf[sc0.offset..sc1.offset].to_vec();
            self.stream_buf.drain(..sc1.offset);
            self.ingest_nal(full_nal, sc0.len, &mut emitted);
        }
        Ok(emitted)
    }

    pub fn flush(&mut self) -> Option<AnnexBAccessUnit> {
        if let Some(sc0) = find_start_code(&self.stream_buf, 0) {
            if sc0.offset + sc0.len < self.stream_buf.len() {
                let full_nal = self.stream_buf.drain(sc0.offset..).collect::<Vec<u8>>();
                self.stream_buf.clear();
                let mut emitted = Vec::new();
                self.ingest_nal(full_nal, sc0.len, &mut emitted);
                if let Some(last) = self.take_current_au() {
                    if emitted.is_empty() {
                        return Some(last);
                    }
                    // If ingest_nal flushed an earlier AU and opened another, return the older and stash shouldn't happen in flush
                    self.current_au = last.data;
                    self.au_is_keyframe = last.keyframe;
                    self.au_has_vcl = true;
                }
                return emitted.into_iter().next();
            }
        }
        self.stream_buf.clear();
        self.take_current_au()
    }

    pub fn flush_all(&mut self) -> Vec<AnnexBAccessUnit> {
        let mut out = Vec::new();
        if let Some(sc0) = find_start_code(&self.stream_buf, 0) {
            if sc0.offset + sc0.len < self.stream_buf.len() {
                let full_nal = self.stream_buf.drain(sc0.offset..).collect::<Vec<u8>>();
                self.stream_buf.clear();
                self.ingest_nal(full_nal, sc0.len, &mut out);
            }
        }
        self.stream_buf.clear();
        if let Some(last) = self.take_current_au() {
            out.push(last);
        }
        out
    }

    fn ingest_nal(&mut self, full_nal: Vec<u8>, start_code_len: usize, out: &mut Vec<AnnexBAccessUnit>) {
        if full_nal.len() <= start_code_len {
            return;
        }
        let nal_body = &full_nal[start_code_len..];
        let nal_type = nal_body[0] & 0x1F;
        let is_vcl = matches!(nal_type, 1..=5);
        let first_mb_zero = nal_body.len() > 1 && (nal_body[1] & 0x80) != 0;

        let starts_new_au = self.au_has_vcl
            && match nal_type {
                // AUD, SPS, PPS, SEI after VCL always begin the next access unit.
                6 | 7 | 8 | 9 => true,
                // Primary slice (first_mb_in_slice == 0) starts a new frame; keep multi-slice frame together.
                1..=5 => first_mb_zero || nal_body.len() == 1,
                _ => false,
            };

        if starts_new_au {
            if let Some(au) = self.take_current_au() {
                out.push(au);
            }
        }

        match nal_type {
            7 => {
                self.encoded_dims = parse_h264_sps_dimensions(nal_body).or(self.encoded_dims);
                self.cached_sps = Some(full_nal.clone());
                self.au_has_sps = true;
            }
            8 => {
                self.cached_pps = Some(full_nal.clone());
                self.au_has_pps = true;
            }
            5 => {
                // Ensure every IDR Access Unit carries SPS/PPS if the encoder only emitted them once.
                if !self.au_has_sps {
                    if let Some(ref sps) = self.cached_sps {
                        self.current_au.extend_from_slice(sps);
                        self.au_has_sps = true;
                    }
                }
                if !self.au_has_pps {
                    if let Some(ref pps) = self.cached_pps {
                        self.current_au.extend_from_slice(pps);
                        self.au_has_pps = true;
                    }
                }
                self.au_is_keyframe = true;
            }
            _ => {}
        }

        if is_vcl {
            self.au_has_vcl = true;
        }
        self.current_au.extend_from_slice(&full_nal);
    }

    fn take_current_au(&mut self) -> Option<AnnexBAccessUnit> {
        if !self.au_has_vcl || self.current_au.is_empty() {
            return None;
        }
        let data = std::mem::take(&mut self.current_au);
        let keyframe = self.au_is_keyframe;
        self.au_has_vcl = false;
        self.au_is_keyframe = false;
        self.au_has_sps = false;
        self.au_has_pps = false;
        if data.len() > KVM_LIMIT_MAX_FRAME_BYTES {
            return None;
        }
        let (width, height) = self
            .encoded_dims
            .map(|(w, h)| (Some(w), Some(h)))
            .unwrap_or((None, None));
        Some(AnnexBAccessUnit {
            data,
            keyframe,
            width,
            height,
            likely_black: None,
        })
    }
}

#[derive(Debug, Clone, Copy)]
struct StartCodeMatch {
    offset: usize,
    len: usize,
}

fn find_start_code(buf: &[u8], from: usize) -> Option<StartCodeMatch> {
    if from + 3 > buf.len() {
        return None;
    }
    let mut i = from;
    while i + 2 < buf.len() {
        if buf[i] == 0x00 && buf[i + 1] == 0x00 {
            if i + 3 < buf.len() && buf[i + 2] == 0x00 && buf[i + 3] == 0x01 {
                return Some(StartCodeMatch { offset: i, len: 4 });
            }
            if buf[i + 2] == 0x01 {
                return Some(StartCodeMatch { offset: i, len: 3 });
            }
        }
        i += 1;
    }
    None
}

/// Exact-length FLV container demuxer for FFmpeg H.264 output (`-f flv pipe:1`).
/// Reconstructs complete Annex-B Access Units from AVCC length-prefixed tags so stdout read
/// pauses mid-IDR or between multi-slice frames never split or drop NAL data.
#[derive(Debug)]
pub struct FlvH264Demuxer {
    buf: Vec<u8>,
    header_parsed: bool,
    has_avcc_config: bool,
    nal_len_size: usize,
    sps_nals: Vec<Vec<u8>>,
    pps_nals: Vec<Vec<u8>>,
    encoded_dims: Option<(u32, u32)>,
}

impl Default for FlvH264Demuxer {
    fn default() -> Self {
        Self::new()
    }
}

impl FlvH264Demuxer {
    pub fn new() -> Self {
        Self {
            buf: Vec::new(),
            header_parsed: false,
            has_avcc_config: false,
            nal_len_size: 4,
            sps_nals: Vec::new(),
            pps_nals: Vec::new(),
            encoded_dims: None,
        }
    }

    pub fn push_bytes(&mut self, chunk: &[u8]) -> Result<Vec<AnnexBAccessUnit>, String> {
        if !chunk.is_empty() {
            self.buf.extend_from_slice(chunk);
        }
        if self.buf.len() > KVM_LIMIT_MAX_FRAME_BYTES * 2 {
            self.buf.clear();
            return Err("FLV stream buffer overflow".to_string());
        }

        if !self.header_parsed {
            if self.buf.len() < 9 {
                return Ok(Vec::new());
            }
            if &self.buf[0..3] != b"FLV" {
                return Err("Invalid FLV header magic from ffmpeg".to_string());
            }
            let data_offset = u32::from_be_bytes([
                self.buf[5],
                self.buf[6],
                self.buf[7],
                self.buf[8],
            ]) as usize;
            if data_offset < 9 || data_offset > 4096 {
                return Err("Invalid FLV header offset".to_string());
            }
            if self.buf.len() < data_offset + 4 {
                return Ok(Vec::new());
            }
            self.buf.drain(..data_offset + 4);
            self.header_parsed = true;
        }

        let mut out = Vec::new();
        while self.buf.len() >= 11 {
            let tag_type = self.buf[0];
            let data_size = ((self.buf[1] as usize) << 16)
                | ((self.buf[2] as usize) << 8)
                | (self.buf[3] as usize);
            if data_size > KVM_LIMIT_MAX_FRAME_BYTES + 4096 {
                self.buf.clear();
                return Err("FLV tag payload exceeds maximum frame limit".to_string());
            }
            let total_tag_len = 11 + data_size + 4;
            if self.buf.len() < total_tag_len {
                break;
            }

            let tag_bytes: Vec<u8> = self.buf.drain(..total_tag_len).collect();
            let payload = &tag_bytes[11..11 + data_size];
            if tag_type != 9 || payload.len() < 5 {
                continue;
            }
            let codec_id = payload[0] & 0x0F;
            if codec_id != 7 {
                continue;
            }
            let frame_type = (payload[0] >> 4) & 0x0F;
            let avc_packet_type = payload[1];
            let body = &payload[5..];

            match avc_packet_type {
                0 => {
                    self.parse_avc_decoder_config(body)?;
                }
                1 => {
                    let au = if !self.has_avcc_config
                        && (body.starts_with(&[0x00, 0x00, 0x00, 0x01])
                            || body.starts_with(&[0x00, 0x00, 0x01]))
                    {
                        self.decode_annex_b_nals(body, frame_type == 1)?
                    } else {
                        self.decode_avcc_nals(body, frame_type == 1)?
                    };
                    if let Some(au) = au {
                        out.push(au);
                    }
                }
                _ => {}
            }
        }
        Ok(out)
    }

    fn parse_avc_decoder_config(&mut self, rec: &[u8]) -> Result<(), String> {
        if rec.is_empty() {
            // Some HW encoders (e.g. h264_v4l2m2m) emit an empty 0-byte sequence header before inline Annex-B tags.
            return Ok(());
        }
        if rec.len() < 7 {
            return Err("Truncated AVCDecoderConfigurationRecord".to_string());
        }
        self.nal_len_size = ((rec[4] & 0x03) + 1) as usize;
        let num_sps = (rec[5] & 0x1F) as usize;
        let mut cursor = 6usize;
        let mut sps_list = Vec::with_capacity(num_sps);
        for _ in 0..num_sps {
            if cursor + 2 > rec.len() {
                return Err("Truncated SPS length in AVCDecoderConfigurationRecord".to_string());
            }
            let len = u16::from_be_bytes([rec[cursor], rec[cursor + 1]]) as usize;
            cursor += 2;
            if cursor + len > rec.len() {
                return Err("Truncated SPS payload in AVCDecoderConfigurationRecord".to_string());
            }
            if len > 0 {
                sps_list.push(rec[cursor..cursor + len].to_vec());
            }
            cursor += len;
        }
        if cursor >= rec.len() {
            return Err("Missing PPS count in AVCDecoderConfigurationRecord".to_string());
        }
        let num_pps = rec[cursor] as usize;
        cursor += 1;
        let mut pps_list = Vec::with_capacity(num_pps);
        for _ in 0..num_pps {
            if cursor + 2 > rec.len() {
                return Err("Truncated PPS length in AVCDecoderConfigurationRecord".to_string());
            }
            let len = u16::from_be_bytes([rec[cursor], rec[cursor + 1]]) as usize;
            cursor += 2;
            if cursor + len > rec.len() {
                return Err("Truncated PPS payload in AVCDecoderConfigurationRecord".to_string());
            }
            if len > 0 {
                pps_list.push(rec[cursor..cursor + len].to_vec());
            }
            cursor += len;
        }
        if !sps_list.is_empty() {
            self.encoded_dims = sps_list
                .iter()
                .find_map(|sps| parse_h264_sps_dimensions(sps))
                .or(self.encoded_dims);
            self.sps_nals = sps_list;
        }
        if !pps_list.is_empty() {
            self.pps_nals = pps_list;
        }
        self.has_avcc_config = true;
        Ok(())
    }

    fn decode_annex_b_nals(
        &mut self,
        body: &[u8],
        flv_keyframe: bool,
    ) -> Result<Option<AnnexBAccessUnit>, String> {
        let mut nals = Vec::new();
        let Some(mut sc) = find_start_code(body, 0) else {
            return Ok(None);
        };
        loop {
            let nal_start = sc.offset + sc.len;
            if let Some(next_sc) = find_start_code(body, nal_start) {
                if next_sc.offset > nal_start {
                    nals.push(&body[nal_start..next_sc.offset]);
                }
                sc = next_sc;
            } else {
                if nal_start < body.len() {
                    nals.push(&body[nal_start..]);
                }
                break;
            }
        }
        Ok(self.assemble_access_unit(nals, flv_keyframe, body.len()))
    }

    fn decode_avcc_nals(
        &mut self,
        avcc: &[u8],
        flv_keyframe: bool,
    ) -> Result<Option<AnnexBAccessUnit>, String> {
        let len_size = self.nal_len_size.clamp(1, 4);
        let mut cursor = 0usize;
        let mut nals: Vec<&[u8]> = Vec::new();

        while cursor < avcc.len() {
            if cursor + len_size > avcc.len() {
                return Err("Truncated AVCC NAL length prefix".to_string());
            }
            let mut nal_len = 0usize;
            for b in &avcc[cursor..cursor + len_size] {
                nal_len = (nal_len << 8) | (*b as usize);
            }
            cursor += len_size;
            if cursor + nal_len > avcc.len() {
                return Err("Truncated AVCC NAL payload".to_string());
            }
            if nal_len > 0 {
                nals.push(&avcc[cursor..cursor + nal_len]);
            }
            cursor += nal_len;
        }

        Ok(self.assemble_access_unit(nals, flv_keyframe, avcc.len()))
    }

    fn assemble_access_unit<'a>(
        &mut self,
        raw_nals: Vec<&'a [u8]>,
        flv_keyframe: bool,
        raw_len_hint: usize,
    ) -> Option<AnnexBAccessUnit> {
        let mut nals: Vec<&'a [u8]> = Vec::with_capacity(raw_nals.len());
        let mut has_sps = false;
        let mut has_pps = false;
        let mut has_idr = false;
        let mut has_vcl = false;

        for nal in raw_nals {
            if nal.is_empty() {
                continue;
            }
            let nal_type = nal[0] & 0x1F;
            match nal_type {
                7 => {
                    has_sps = true;
                    self.encoded_dims = parse_h264_sps_dimensions(nal).or(self.encoded_dims);
                    self.sps_nals = vec![nal.to_vec()];
                }
                8 => {
                    has_pps = true;
                    self.pps_nals = vec![nal.to_vec()];
                }
                5 => {
                    has_idr = true;
                    has_vcl = true;
                }
                1..=4 => {
                    has_vcl = true;
                }
                _ => {}
            }
            nals.push(nal);
        }

        // Parameter-set / metadata-only tags (SPS/PPS/SEI/AUD without any VCL slice 1..=5)
        // update cached codec state above, but must NOT emit a synthetic AU that satisfies
        // smoke probes or prematurely clears first-frame cold-start grace.
        if !has_vcl {
            return None;
        }

        let is_keyframe = flv_keyframe || has_idr;
        let mut annex_b = Vec::with_capacity(raw_len_hint + 128);
        if is_keyframe && !has_sps {
            for sps in &self.sps_nals {
                annex_b.extend_from_slice(&[0x00, 0x00, 0x00, 0x01]);
                annex_b.extend_from_slice(sps);
            }
        }
        if is_keyframe && !has_pps {
            for pps in &self.pps_nals {
                annex_b.extend_from_slice(&[0x00, 0x00, 0x00, 0x01]);
                annex_b.extend_from_slice(pps);
            }
        }
        for nal in nals {
            annex_b.extend_from_slice(&[0x00, 0x00, 0x00, 0x01]);
            annex_b.extend_from_slice(nal);
        }
        if annex_b.is_empty() || annex_b.len() > KVM_LIMIT_MAX_FRAME_BYTES {
            return None;
        }
        let (width, height) = self
            .encoded_dims
            .map(|(w, h)| (Some(w), Some(h)))
            .unwrap_or((None, None));
        Some(AnnexBAccessUnit {
            data: annex_b,
            keyframe: is_keyframe,
            width,
            height,
            likely_black: None,
        })
    }
}

fn nal_to_rbsp(nal: &[u8]) -> Vec<u8> {
    let mut rbsp = Vec::with_capacity(nal.len());
    let mut zeros = 0u8;
    for &b in nal {
        if zeros >= 2 && b == 0x03 {
            zeros = 0;
            continue;
        }
        rbsp.push(b);
        if b == 0 {
            zeros = zeros.saturating_add(1);
        } else {
            zeros = 0;
        }
    }
    rbsp
}

struct BitReader<'a> {
    data: &'a [u8],
    bit_offset: usize,
}

impl<'a> BitReader<'a> {
    fn new(data: &'a [u8]) -> Self {
        Self { data, bit_offset: 0 }
    }

    fn read_bits(&mut self, n: u8) -> Option<u32> {
        if n == 0 {
            return Some(0);
        }
        if n > 32 || self.bit_offset.saturating_add(n as usize) > self.data.len() * 8 {
            return None;
        }
        let mut val = 0u32;
        for _ in 0..n {
            let byte_idx = self.bit_offset / 8;
            let bit_idx = 7 - (self.bit_offset % 8);
            let bit = (self.data[byte_idx] >> bit_idx) & 1;
            val = (val << 1) | (bit as u32);
            self.bit_offset += 1;
        }
        Some(val)
    }

    fn read_ue(&mut self) -> Option<u32> {
        let mut lz = 0u8;
        while self.read_bits(1)? == 0 {
            lz = lz.saturating_add(1);
            if lz > 31 {
                return None;
            }
        }
        if lz == 0 {
            return Some(0);
        }
        let suffix = self.read_bits(lz)?;
        Some(((1u32 << lz) - 1).saturating_add(suffix))
    }

    fn read_se(&mut self) -> Option<i32> {
        let v = self.read_ue()?;
        if v % 2 == 1 {
            Some(((v + 1) / 2) as i32)
        } else {
            Some(-((v / 2) as i32))
        }
    }
}

fn skip_scaling_list(r: &mut BitReader<'_>, size: usize) -> Option<()> {
    let mut last_scale = 8i32;
    let mut next_scale = 8i32;
    for _ in 0..size {
        if next_scale != 0 {
            let delta = r.read_se()?;
            next_scale = (last_scale + delta + 256) % 256;
        }
        if next_scale != 0 {
            last_scale = next_scale;
        }
    }
    Some(())
}

/// Parses coded/cropped display `(width, height)` from a raw H.264 SPS NAL unit (no start code).
pub fn parse_h264_sps_dimensions(sps_nal: &[u8]) -> Option<(u32, u32)> {
    if sps_nal.len() < 4 || (sps_nal[0] & 0x1F) != 7 {
        return None;
    }
    let rbsp = nal_to_rbsp(&sps_nal[1..]);
    let mut r = BitReader::new(&rbsp);
    let profile_idc = r.read_bits(8)?;
    let _constraint_flags = r.read_bits(8)?;
    let _level_idc = r.read_bits(8)?;
    let _sps_id = r.read_ue()?;

    let mut chroma_format_idc = 1u32;
    let mut separate_colour_plane_flag = 0u32;
    if matches!(
        profile_idc,
        100 | 110 | 122 | 244 | 44 | 83 | 86 | 118 | 128 | 138 | 139 | 134 | 135
    ) {
        chroma_format_idc = r.read_ue()?;
        if chroma_format_idc == 3 {
            separate_colour_plane_flag = r.read_bits(1)?;
        }
        let _bit_depth_luma_minus8 = r.read_ue()?;
        let _bit_depth_chroma_minus8 = r.read_ue()?;
        let _qpprime_y_zero = r.read_bits(1)?;
        if r.read_bits(1)? == 1 {
            let count = if chroma_format_idc != 3 { 8 } else { 12 };
            for i in 0..count {
                if r.read_bits(1)? == 1 {
                    skip_scaling_list(&mut r, if i < 6 { 16 } else { 64 })?;
                }
            }
        }
    }

    let _log2_max_frame_num_minus4 = r.read_ue()?;
    let pic_order_cnt_type = r.read_ue()?;
    if pic_order_cnt_type == 0 {
        let _log2_max_poc_lsb_minus4 = r.read_ue()?;
    } else if pic_order_cnt_type == 1 {
        let _delta_pic_order_always_zero = r.read_bits(1)?;
        let _offset_for_non_ref_pic = r.read_se()?;
        let _offset_for_top_to_bottom_field = r.read_se()?;
        let cycle_len = r.read_ue()?;
        for _ in 0..cycle_len.min(256) {
            let _ = r.read_se()?;
        }
    }
    let _max_num_ref_frames = r.read_ue()?;
    let _gaps_in_frame_num_allowed = r.read_bits(1)?;
    let pic_width_in_mbs_minus1 = r.read_ue()?;
    let pic_height_in_map_units_minus1 = r.read_ue()?;
    let frame_mbs_only_flag = r.read_bits(1)?;
    if frame_mbs_only_flag == 0 {
        let _mb_adaptive_frame_field_flag = r.read_bits(1)?;
    }
    let _direct_8x8_inference_flag = r.read_bits(1)?;

    let (mut crop_left, mut crop_right, mut crop_top, mut crop_bottom) = (0u32, 0u32, 0u32, 0u32);
    if r.read_bits(1)? == 1 {
        crop_left = r.read_ue()?;
        crop_right = r.read_ue()?;
        crop_top = r.read_ue()?;
        crop_bottom = r.read_ue()?;
    }

    let raw_w = pic_width_in_mbs_minus1.saturating_add(1).saturating_mul(16);
    let raw_h = (2u32.saturating_sub(frame_mbs_only_flag))
        .saturating_mul(pic_height_in_map_units_minus1.saturating_add(1))
        .saturating_mul(16);

    let chroma_array_type = if separate_colour_plane_flag == 1 {
        0
    } else {
        chroma_format_idc
    };
    let (crop_unit_x, crop_unit_y) = if chroma_array_type == 0 {
        (1u32, 2u32.saturating_sub(frame_mbs_only_flag))
    } else {
        let sub_width_c: u32 = if chroma_format_idc == 3 { 1 } else { 2 };
        let sub_height_c: u32 = if chroma_format_idc == 1 { 2 } else { 1 };
        (
            sub_width_c,
            sub_height_c.saturating_mul(2u32.saturating_sub(frame_mbs_only_flag)),
        )
    };

    let width = raw_w.checked_sub(crop_left.saturating_add(crop_right).saturating_mul(crop_unit_x))?;
    let height = raw_h.checked_sub(crop_top.saturating_add(crop_bottom).saturating_mul(crop_unit_y))?;
    (width > 0 && height > 0 && width <= KVM_LIMIT_MAX_IMAGE_DIMENSION && height <= KVM_LIMIT_MAX_IMAGE_DIMENSION)
        .then_some((width, height))
}

const STEP_UP_FAST_STREAK: u32 = 10;
const STEP_UP_HEADROOM_FACTOR: f64 = 0.7;
const STEP_UP_COOLDOWN: Duration = Duration::from_secs(5);

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum OverloadDecision {
    Ok,
    StepDown { new_fps: u64, reason: String },
    StepUp { new_fps: u64, reason: String },
    TripCircuitBreaker { reason: String },
}

#[derive(Debug, Clone)]
pub struct OverloadMonitor {
    initial_fps: u64,
    current_fps: u64,
    ema_encode_ms: Option<f64>,
    samples: usize,
    slow_streak: u32,
    fast_streak: u32,
    low_mem_streak: u32,
    last_mem_available_mib: Option<u64>,
    last_step_change_at: Option<Instant>,
    step_downs: u32,
    allow_slow_encode_trip: bool,
    allow_low_mem_trip: bool,
}

impl OverloadMonitor {
    pub fn new(initial_fps: u64) -> Self {
        Self::with_policy(initial_fps, true, true)
    }

    pub fn with_policy(
        initial_fps: u64,
        allow_slow_encode_trip: bool,
        allow_low_mem_trip: bool,
    ) -> Self {
        let clamped_initial = initial_fps.max(1);
        Self {
            initial_fps: clamped_initial,
            current_fps: clamped_initial,
            ema_encode_ms: None,
            samples: 0,
            slow_streak: 0,
            fast_streak: 0,
            low_mem_streak: 0,
            last_mem_available_mib: None,
            last_step_change_at: None,
            step_downs: 0,
            allow_slow_encode_trip,
            allow_low_mem_trip,
        }
    }

    pub fn set_policy(&mut self, allow_slow_encode_trip: bool, allow_low_mem_trip: bool) {
        self.allow_slow_encode_trip = allow_slow_encode_trip;
        self.allow_low_mem_trip = allow_low_mem_trip;
    }

    pub fn initial_fps(&self) -> u64 {
        self.initial_fps
    }

    pub fn current_fps(&self) -> u64 {
        self.current_fps
    }

    pub fn ema_encode_ms(&self) -> Option<f64> {
        self.ema_encode_ms
    }

    pub fn step_down_fps(fps: u64) -> Option<u64> {
        match fps {
            0..=1 => None,
            2 => Some(1),
            3..=5 => Some(2),
            6..=10 => Some(5),
            16..=20 => Some(15),
            21..=30 => Some(20),
            n => Some((n / 2).max(5)),
        }
    }

    pub fn step_up_fps(fps: u64, max_fps: u64) -> Option<u64> {
        if fps >= max_fps {
            return None;
        }
        let next = match fps {
            0..=1 => 2,
            2..=4 => 5,
            5..=6 => 7,
            7..=9 => 10,
            10..=14 => 15,
            n => n.saturating_add(5),
        };
        Some(next.min(max_fps))
    }

    pub fn record_encode_duration(&mut self, duration: Duration) -> OverloadDecision {
        let min_interval = Duration::from_secs_f64(1.0 / (self.current_fps.max(1) as f64));
        self.record_encode_duration_with_interval_at(duration, min_interval, Instant::now())
    }

    pub fn record_encode_duration_with_interval(
        &mut self,
        duration: Duration,
        effective_min_interval: Duration,
    ) -> OverloadDecision {
        self.record_encode_duration_with_interval_at(
            duration,
            effective_min_interval,
            Instant::now(),
        )
    }

    pub fn record_encode_duration_with_interval_at(
        &mut self,
        duration: Duration,
        effective_min_interval: Duration,
        now: Instant,
    ) -> OverloadDecision {
        let ms = duration.as_secs_f64() * 1_000.0;
        let next_ema = match self.ema_encode_ms {
            Some(prev) => prev * 0.6 + ms * 0.4,
            None => ms,
        };
        self.ema_encode_ms = Some(next_ema);
        self.samples += 1;

        let base_interval_ms = 1_000.0 / (self.current_fps.max(1) as f64);
        let frame_interval_ms =
            base_interval_ms.max(effective_min_interval.as_secs_f64() * 1_000.0);
        if self.samples >= 2 && next_ema > frame_interval_ms * ENCODE_LATENCY_OVERLOAD_FACTOR {
            self.fast_streak = 0;
            self.slow_streak += 1;
            if self.slow_streak >= 2 {
                self.slow_streak = 0;
                return self.step_down_or_trip(
                    format!(
                        "H.264 encode avg {:.0}ms exceeded {:.1}x frame interval ({:.0}ms)",
                        next_ema, ENCODE_LATENCY_OVERLOAD_FACTOR, frame_interval_ms
                    ),
                    self.allow_slow_encode_trip,
                    now,
                );
            }
            return OverloadDecision::Ok;
        }
        self.slow_streak = 0;

        if self.current_fps < self.initial_fps {
            let mem_ok = self
                .last_mem_available_mib
                .is_none_or(|avail| avail >= LOW_MEMORY_THRESHOLD_MIB);
            let cooldown_ok = self
                .last_step_change_at
                .is_none_or(|prev| now.saturating_duration_since(prev) >= STEP_UP_COOLDOWN);
            if mem_ok && cooldown_ok {
                if let Some(next_fps) = Self::step_up_fps(self.current_fps, self.initial_fps) {
                    let target_ms = (1_000.0 / (next_fps.max(1) as f64)) * STEP_UP_HEADROOM_FACTOR;
                    if ms <= target_ms && next_ema <= target_ms {
                        self.fast_streak += 1;
                        if self.fast_streak >= STEP_UP_FAST_STREAK {
                            self.fast_streak = 0;
                            self.current_fps = next_fps;
                            self.last_step_change_at = Some(now);
                            if next_fps >= self.initial_fps {
                                self.step_downs = 0;
                            }
                            return OverloadDecision::StepUp {
                                new_fps: next_fps,
                                reason: format!(
                                    "H.264 encode avg {:.0}ms stayed below {:.0}ms headroom for {} consecutive frames",
                                    next_ema, target_ms, STEP_UP_FAST_STREAK
                                ),
                            };
                        }
                        return OverloadDecision::Ok;
                    }
                }
            }
            self.fast_streak = 0;
        } else {
            self.fast_streak = 0;
        }
        OverloadDecision::Ok
    }

    pub fn record_mem_available(&mut self, mem_available_mib: Option<u64>) -> OverloadDecision {
        self.last_mem_available_mib = mem_available_mib;
        let Some(avail) = mem_available_mib else {
            self.low_mem_streak = 0;
            return OverloadDecision::Ok;
        };
        if avail < LOW_MEMORY_THRESHOLD_MIB {
            self.fast_streak = 0;
            self.low_mem_streak += 1;
            if self.low_mem_streak >= LOW_MEMORY_STREAK_LIMIT {
                self.low_mem_streak = 0;
                return self.step_down_or_trip(
                    format!(
                        "MemAvailable {avail} MiB below {LOW_MEMORY_THRESHOLD_MIB} MiB threshold for {LOW_MEMORY_STREAK_LIMIT} consecutive checks"
                    ),
                    self.allow_low_mem_trip,
                    Instant::now(),
                );
            }
            return OverloadDecision::Ok;
        }
        self.low_mem_streak = 0;
        OverloadDecision::Ok
    }

    fn step_down_or_trip(
        &mut self,
        reason: String,
        allow_trip: bool,
        now: Instant,
    ) -> OverloadDecision {
        if allow_trip && self.step_downs >= 2 {
            return OverloadDecision::TripCircuitBreaker { reason };
        }
        if let Some(next_fps) = Self::step_down_fps(self.current_fps) {
            self.current_fps = next_fps;
            self.step_downs += 1;
            self.ema_encode_ms = None;
            self.samples = 0;
            self.fast_streak = 0;
            self.last_step_change_at = Some(now);
            OverloadDecision::StepDown {
                new_fps: next_fps,
                reason,
            }
        } else if allow_trip {
            OverloadDecision::TripCircuitBreaker { reason }
        } else {
            self.ema_encode_ms = None;
            self.samples = 0;
            self.fast_streak = 0;
            self.last_step_change_at = Some(now);
            OverloadDecision::Ok
        }
    }
}

#[derive(Debug)]
pub enum EncoderOutputEvent {
    AccessUnit {
        au: AnnexBAccessUnit,
        encode_duration: Option<Duration>,
    },
    Failed(String),
}

pub struct FfmpegEncoderProcess {
    child: Option<Child>,
    pid: Option<u32>,
    stdin: Option<ChildStdin>,
    in_flight_frames: VecDeque<(Instant, Option<(u32, u32)>)>,
    has_emitted_au: bool,
    last_au_completed_at: Option<Instant>,
    stdout_task: Option<JoinHandle<()>>,
    stderr_task: Option<JoinHandle<()>>,
    pub out_rx: mpsc::Receiver<EncoderOutputEvent>,
}

impl FfmpegEncoderProcess {
    pub fn spawn(ffmpeg_bin: &str, args: &[String]) -> Result<Self, String> {
        let mut cmd = Command::new(ffmpeg_bin);
        cmd.args(args)
            .stdin(Stdio::piped())
            .stdout(Stdio::piped())
            .stderr(Stdio::piped())
            .kill_on_drop(true);
        let mut child = cmd
            .spawn()
            .map_err(|e| format!("Failed to spawn ffmpeg: {e}"))?;
        let pid = child.id();
        let stdin = child
            .stdin
            .take()
            .ok_or_else(|| "Failed to acquire ffmpeg stdin".to_string())?;
        let mut stdout = child
            .stdout
            .take()
            .ok_or_else(|| "Failed to acquire ffmpeg stdout".to_string())?;
        let mut stderr = child.stderr.take();

        let (out_tx, out_rx) = mpsc::channel::<EncoderOutputEvent>(16);

        let stderr_tail = std::sync::Arc::new(std::sync::Mutex::new(String::new()));
        let stderr_tail_writer = std::sync::Arc::clone(&stderr_tail);
        let stderr_task = tokio::spawn(async move {
            if let Some(ref mut err_reader) = stderr {
                let mut buf = [0u8; 1024];
                while let Ok(n) = err_reader.read(&mut buf).await {
                    if n == 0 {
                        break;
                    }
                    let chunk = String::from_utf8_lossy(&buf[..n]);
                    if let Ok(mut guard) = stderr_tail_writer.lock() {
                        guard.push_str(&chunk);
                        if guard.len() > DEFAULT_STDERR_TAIL_BYTES {
                            let trim = guard.len() - DEFAULT_STDERR_TAIL_BYTES;
                            guard.drain(..trim);
                        }
                    }
                }
            }
        });

        let stdout_task = tokio::spawn(async move {
            let mut demuxer = FlvH264Demuxer::new();
            let mut buf = vec![0u8; 64 * 1024];
            loop {
                match stdout.read(&mut buf).await {
                    Ok(0) => {
                        let err_msg = stderr_tail
                            .lock()
                            .ok()
                            .map(|g| g.trim().to_string())
                            .filter(|s| !s.is_empty())
                            .unwrap_or_else(|| "ffmpeg stdout closed".to_string());
                        let _ = out_tx.send(EncoderOutputEvent::Failed(err_msg)).await;
                        break;
                    }
                    Ok(n) => match demuxer.push_bytes(&buf[..n]) {
                        Ok(aus) => {
                            for au in aus {
                                if out_tx
                                    .send(EncoderOutputEvent::AccessUnit {
                                        au,
                                        encode_duration: None,
                                    })
                                    .await
                                    .is_err()
                                {
                                    return;
                                }
                            }
                        }
                        Err(e) => {
                            let _ = out_tx.send(EncoderOutputEvent::Failed(e)).await;
                            break;
                        }
                    },
                    Err(e) => {
                        let _ = out_tx
                            .send(EncoderOutputEvent::Failed(format!("ffmpeg stdout read error: {e}")))
                            .await;
                        break;
                    }
                }
            }
        });

        Ok(Self {
            child: Some(child),
            pid,
            stdin: Some(stdin),
            in_flight_frames: VecDeque::new(),
            has_emitted_au: false,
            last_au_completed_at: None,
            stdout_task: Some(stdout_task),
            stderr_task: Some(stderr_task),
            out_rx,
        })
    }

    pub fn pid(&self) -> Option<u32> {
        self.pid
    }

    pub fn has_emitted_au(&self) -> bool {
        self.has_emitted_au
    }

    pub fn record_au_completed(&mut self) -> (Option<Duration>, Option<(u32, u32)>) {
        self.has_emitted_au = true;
        let now = Instant::now();
        self.last_au_completed_at = Some(now);
        match self.in_flight_frames.pop_front() {
            Some((t, dims)) => (Some(now.saturating_duration_since(t)), dims),
            None => (None, None),
        }
    }

    pub fn in_flight_count(&self) -> usize {
        self.in_flight_frames.len()
    }

    #[allow(dead_code)]
    pub fn oldest_in_flight_elapsed(&self) -> Option<Duration> {
        self.in_flight_frames.front().map(|(t, _)| t.elapsed())
    }

    pub fn stall_elapsed(&self) -> Option<Duration> {
        compute_progress_stall_elapsed(
            self.in_flight_frames.front().map(|(t, _)| *t),
            self.last_au_completed_at,
            Instant::now(),
        )
    }

    pub fn in_flight_stall_deadline(&self, stall_limit: Duration) -> Option<tokio::time::Instant> {
        compute_progress_stall_deadline(
            self.in_flight_frames.front().map(|(t, _)| *t),
            self.last_au_completed_at,
            stall_limit,
        )
    }

    pub async fn write_jpeg(
        &mut self,
        bytes: &[u8],
        raw_dims: Option<(u32, u32)>,
        timeout: Duration,
    ) -> Result<(), String> {
        let Some(ref mut stdin) = self.stdin else {
            return Err("ffmpeg stdin closed".to_string());
        };
        let header = format!(
            "--ffmpegframe\r\nContent-Type: image/jpeg\r\nContent-Length: {}\r\n\r\n",
            bytes.len()
        );
        let res = tokio::time::timeout(timeout, async {
            stdin.write_all(header.as_bytes()).await?;
            stdin.write_all(bytes).await?;
            stdin.write_all(b"\r\n").await?;
            stdin.flush().await
        })
        .await;
        match res {
            Ok(Ok(())) => {
                self.in_flight_frames.push_back((Instant::now(), raw_dims));
                Ok(())
            }
            Ok(Err(e)) => Err(format!("ffmpeg stdin write error: {e}")),
            Err(_) => Err(format!("ffmpeg stdin write timed out after {}ms", timeout.as_millis())),
        }
    }

    pub async fn shutdown(mut self) {
        self.stdin.take();
        if let Some(mut child) = self.child.take() {
            if tokio::time::timeout(Duration::from_millis(200), child.wait())
                .await
                .is_err()
            {
                let _ = child.kill().await;
                let _ = tokio::time::timeout(Duration::from_millis(500), child.wait()).await;
            }
        }
        if let Some(t) = self.stdout_task.take() {
            t.abort();
            let _ = t.await;
        }
        if let Some(t) = self.stderr_task.take() {
            t.abort();
            let _ = t.await;
        }
    }
}

impl Drop for FfmpegEncoderProcess {
    fn drop(&mut self) {
        self.stdin.take();
        if let Some(t) = self.stdout_task.take() {
            t.abort();
        }
        if let Some(t) = self.stderr_task.take() {
            t.abort();
        }
        if let Some(mut child) = self.child.take() {
            let _ = child.start_kill();
            let _ = child.try_wait();
        }
    }
}

pub enum KvmH264EncoderProcess {
    Ffmpeg(FfmpegEncoderProcess),
    NativeV4l2m2m(super::v4l2_m2m::NativeV4l2m2mEncoderProcess),
}

impl KvmH264EncoderProcess {
    pub fn spawn(plan: &EncoderPlan, ffmpeg_bin: Option<&str>) -> Result<Self, String> {
        if plan.backend == KvmEncoderBackend::NativeV4l2m2m {
            let dev = plan
                .v4l2_m2m_device
                .as_deref()
                .ok_or_else(|| "V4L2 M2M device missing for native_v4l2m2m backend".to_string())?;
            return super::v4l2_m2m::NativeV4l2m2mEncoderProcess::spawn(dev, plan)
                .map(Self::NativeV4l2m2m);
        }
        let bin = ffmpeg_bin.ok_or_else(|| {
            "FFmpeg binary missing; falling back to MJPEG passthrough".to_string()
        })?;
        let args = build_ffmpeg_args(plan);
        FfmpegEncoderProcess::spawn(bin, &args).map(Self::Ffmpeg)
    }

    pub fn has_emitted_au(&self) -> bool {
        match self {
            Self::Ffmpeg(p) => p.has_emitted_au(),
            Self::NativeV4l2m2m(p) => p.has_emitted_au(),
        }
    }

    pub fn request_keyframe(&self) -> bool {
        match self {
            Self::Ffmpeg(_) => false,
            Self::NativeV4l2m2m(p) => p.request_keyframe(),
        }
    }

    pub fn record_au_completed(&mut self) -> (Option<Duration>, Option<(u32, u32)>) {
        self.record_au_completed_with_hint(None)
    }

    pub fn record_au_completed_with_hint(
        &mut self,
        reported_service_dur: Option<Duration>,
    ) -> (Option<Duration>, Option<(u32, u32)>) {
        match self {
            Self::Ffmpeg(p) => p.record_au_completed(),
            Self::NativeV4l2m2m(p) => p.record_au_completed_with_service_time(reported_service_dur),
        }
    }

    pub fn in_flight_count(&self) -> usize {
        match self {
            Self::Ffmpeg(p) => p.in_flight_count(),
            Self::NativeV4l2m2m(p) => p.in_flight_count(),
        }
    }

    pub fn max_recommended_in_flight(&self) -> Option<usize> {
        match self {
            Self::Ffmpeg(_) => None,
            Self::NativeV4l2m2m(p) => Some(p.max_recommended_in_flight()),
        }
    }

    #[allow(dead_code)]
    pub fn oldest_in_flight_elapsed(&self) -> Option<Duration> {
        match self {
            Self::Ffmpeg(p) => p.oldest_in_flight_elapsed(),
            Self::NativeV4l2m2m(p) => p.oldest_in_flight_elapsed(),
        }
    }

    pub fn stall_elapsed(&self) -> Option<Duration> {
        match self {
            Self::Ffmpeg(p) => p.stall_elapsed(),
            Self::NativeV4l2m2m(p) => p.stall_elapsed(),
        }
    }

    pub fn in_flight_stall_deadline(&self, stall_limit: Duration) -> Option<tokio::time::Instant> {
        match self {
            Self::Ffmpeg(p) => p.in_flight_stall_deadline(stall_limit),
            Self::NativeV4l2m2m(p) => p.in_flight_stall_deadline(stall_limit),
        }
    }

    pub async fn write_jpeg(
        &mut self,
        bytes: &[u8],
        raw_dims: Option<(u32, u32)>,
        timeout: Duration,
    ) -> Result<(), String> {
        match self {
            Self::Ffmpeg(p) => p.write_jpeg(bytes, raw_dims, timeout).await,
            Self::NativeV4l2m2m(p) => p.write_jpeg(bytes, raw_dims, timeout).await,
        }
    }

    pub async fn recv_event(&mut self) -> Option<EncoderOutputEvent> {
        match self {
            Self::Ffmpeg(p) => p.out_rx.recv().await,
            Self::NativeV4l2m2m(p) => p.out_rx.recv().await,
        }
    }

    pub async fn shutdown(self) {
        match self {
            Self::Ffmpeg(p) => p.shutdown().await,
            Self::NativeV4l2m2m(p) => p.shutdown().await,
        }
    }
}

pub(crate) trait EncoderProgressState {
    fn has_emitted_au(&self) -> bool;
    fn in_flight_count(&self) -> usize;
    fn is_native_v4l2m2m(&self) -> bool {
        false
    }
}

impl EncoderProgressState for FfmpegEncoderProcess {
    fn has_emitted_au(&self) -> bool {
        self.has_emitted_au()
    }
    fn in_flight_count(&self) -> usize {
        self.in_flight_count()
    }
}

impl EncoderProgressState for KvmH264EncoderProcess {
    fn has_emitted_au(&self) -> bool {
        self.has_emitted_au()
    }
    fn in_flight_count(&self) -> usize {
        self.in_flight_count()
    }
    fn is_native_v4l2m2m(&self) -> bool {
        matches!(self, Self::NativeV4l2m2m(_))
    }
}
