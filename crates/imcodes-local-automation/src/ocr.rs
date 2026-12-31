//! Local OCR engine trait and platform implementations (macOS Vision helper, Windows WinRT OCR).
//!
//! Zero Python dependencies at build time or runtime.

use crate::config::ScanRegion;
use base64::engine::general_purpose::STANDARD as BASE64_STANDARD;
use base64::Engine;
use serde::{Deserialize, Serialize};
use std::future::Future;
use std::path::{Path, PathBuf};
use std::pin::Pin;
use std::sync::Arc;
use std::time::{Duration, Instant};
use tokio::io::{AsyncBufReadExt, AsyncWriteExt, BufReader};
use tokio::process::{Child, ChildStdin, ChildStdout, Command};
use tokio::sync::Mutex;

const MAX_REQUESTS_PER_WORKER: u32 = 200;
const IDLE_RECYCLE_SECS: u64 = 120;
const WORKER_SHUTDOWN_TIMEOUT_MS: u64 = 500;
const DEFAULT_COLD_START_TIMEOUT_SECS: u64 = 30;
const DEFAULT_REQUEST_TIMEOUT_SECS: u64 = 10;
const DEFAULT_OCR_MAX_DIMENSION: u32 = 1280;

pub type BoxFuture<'a, T> = Pin<Box<dyn Future<Output = T> + Send + 'a>>;

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct TextHit {
    pub text: String,
    pub confidence: f32,
    /// Normalized `[x, y, w, h]` coordinates in full-screen `0.0..=1.0` space (top-left origin).
    pub bbox: [f32; 4],
}

impl TextHit {
    pub fn center(&self) -> (f32, f32) {
        let [x, y, w, h] = self.bbox;
        ((x + w / 2.0).clamp(0.0, 1.0), (y + h / 2.0).clamp(0.0, 1.0))
    }
}

pub trait OcrEngine: Send + Sync {
    fn recognize<'a>(
        &'a self,
        png_bytes: &'a [u8],
        region: &'a ScanRegion,
    ) -> BoxFuture<'a, Result<Vec<TextHit>, String>>;
}

/// Fallback engine returned when no OS OCR helper is available.
pub struct UnavailableOcrEngine {
    reason: String,
}

impl UnavailableOcrEngine {
    pub fn new(reason: impl Into<String>) -> Self {
        Self {
            reason: reason.into(),
        }
    }
}

impl OcrEngine for UnavailableOcrEngine {
    fn recognize<'a>(
        &'a self,
        _png_bytes: &'a [u8],
        _region: &'a ScanRegion,
    ) -> BoxFuture<'a, Result<Vec<TextHit>, String>> {
        let msg = format!("ocr_unavailable: {}", self.reason);
        Box::pin(async move { Err(msg) })
    }
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
struct VisionRequest<'a> {
    image_base64: &'a str,
    roi: [f32; 4],
    fast: bool,
    languages: &'a [&'a str],
    #[serde(skip_serializing_if = "Option::is_none")]
    max_dimension: Option<u32>,
}

#[derive(Debug, Deserialize)]
struct VisionResponse {
    ok: bool,
    #[serde(default)]
    hits: Vec<TextHit>,
    #[serde(default)]
    error: Option<String>,
}

struct VisionWorker {
    child: Child,
    stdin: Option<ChildStdin>,
    stdout: BufReader<ChildStdout>,
    cold_start: bool,
    requests_handled: u32,
    last_used_at: Instant,
}

impl Drop for VisionWorker {
    fn drop(&mut self) {
        let _ = self.child.start_kill();
    }
}

/// Gracefully close stdin (or kill immediately on error/timeout) and reap the worker
/// process so no zombies or leaked framework buffers remain.
async fn shutdown_worker(mut worker: VisionWorker, force_kill: bool) {
    // Drop stdin first so well-behaved workers exit on EOF.
    drop(worker.stdin.take());
    if !force_kill {
        if let Ok(Ok(_)) = tokio::time::timeout(
            Duration::from_millis(WORKER_SHUTDOWN_TIMEOUT_MS),
            worker.child.wait(),
        )
        .await
        {
            return;
        }
    }
    let _ = worker.child.start_kill();
    let _ = tokio::time::timeout(
        Duration::from_millis(WORKER_SHUTDOWN_TIMEOUT_MS),
        worker.child.wait(),
    )
    .await;
}

/// Persistent macOS Apple Vision OCR client backed by `imcodes-vision-ocr` helper binary.
pub struct VisionOcrEngine {
    binary_path: PathBuf,
    fast: bool,
    max_requests_per_worker: u32,
    idle_recycle_after: Duration,
    cold_start_timeout: Duration,
    request_timeout: Duration,
    worker: Mutex<Option<VisionWorker>>,
}

impl VisionOcrEngine {
    pub fn new(binary_path: impl Into<PathBuf>, fast: bool) -> Self {
        Self {
            binary_path: binary_path.into(),
            fast,
            max_requests_per_worker: MAX_REQUESTS_PER_WORKER,
            idle_recycle_after: Duration::from_secs(IDLE_RECYCLE_SECS),
            cold_start_timeout: Duration::from_secs(DEFAULT_COLD_START_TIMEOUT_SECS),
            request_timeout: Duration::from_secs(DEFAULT_REQUEST_TIMEOUT_SECS),
            worker: Mutex::new(None),
        }
    }

    #[cfg(test)]
    fn with_limits(
        binary_path: impl Into<PathBuf>,
        fast: bool,
        max_requests_per_worker: u32,
        idle_recycle_after: Duration,
        cold_start_timeout: Duration,
        request_timeout: Duration,
    ) -> Self {
        Self {
            binary_path: binary_path.into(),
            fast,
            max_requests_per_worker,
            idle_recycle_after,
            cold_start_timeout,
            request_timeout,
            worker: Mutex::new(None),
        }
    }

    fn should_recycle(&self, worker: &mut VisionWorker) -> bool {
        if worker.requests_handled >= self.max_requests_per_worker {
            return true;
        }
        if worker.last_used_at.elapsed() >= self.idle_recycle_after {
            return true;
        }
        matches!(worker.child.try_wait(), Ok(Some(_)))
    }

    async fn ensure_worker<'a>(
        &self,
        slot: &'a mut Option<VisionWorker>,
    ) -> Result<&'a mut VisionWorker, String> {
        let needs_recycle = slot
            .as_mut()
            .map(|w| self.should_recycle(w))
            .unwrap_or(false);
        if needs_recycle {
            if let Some(old) = slot.take() {
                shutdown_worker(old, false).await;
            }
        }
        if slot.is_none() {
            if !self.binary_path.exists() {
                return Err(format!(
                    "ocr_unavailable: helper binary not found at {}",
                    self.binary_path.display()
                ));
            }
            let mut child = Command::new(&self.binary_path)
                .stdin(std::process::Stdio::piped())
                .stdout(std::process::Stdio::piped())
                .stderr(std::process::Stdio::null())
                .kill_on_drop(true)
                .spawn()
                .map_err(|e| format!("ocr_unavailable: failed to spawn vision helper: {e}"))?;
            let stdin = child
                .stdin
                .take()
                .ok_or_else(|| "ocr_unavailable: missing vision helper stdin".to_string())?;
            let stdout = child
                .stdout
                .take()
                .ok_or_else(|| "ocr_unavailable: missing vision helper stdout".to_string())?;
            *slot = Some(VisionWorker {
                child,
                stdin: Some(stdin),
                stdout: BufReader::new(stdout),
                cold_start: true,
                requests_handled: 0,
                last_used_at: Instant::now(),
            });
        }
        Ok(slot.as_mut().expect("worker initialized"))
    }
}

impl OcrEngine for VisionOcrEngine {
    fn recognize<'a>(
        &'a self,
        png_bytes: &'a [u8],
        region: &'a ScanRegion,
    ) -> BoxFuture<'a, Result<Vec<TextHit>, String>> {
        Box::pin(async move {
            let encoded = BASE64_STANDARD.encode(png_bytes);
            let req = VisionRequest {
                image_base64: &encoded,
                roi: region.to_normalized_rect(),
                fast: self.fast,
                languages: &["zh-Hans", "en-US"],
                max_dimension: Some(DEFAULT_OCR_MAX_DIMENSION),
            };
            let mut line = serde_json::to_vec(&req)
                .map_err(|e| format!("failed to encode vision ocr request: {e}"))?;
            line.push(b'\n');

            let mut guard = self.worker.lock().await;
            let worker = self.ensure_worker(&mut guard).await?;
            // Allow extra time on the first call after spawning so Apple Vision can finish
            // cold-loading its recognition models on newer macOS versions.
            let timeout_dur = if worker.cold_start {
                self.cold_start_timeout
            } else {
                self.request_timeout
            };
            // Bound write, flush, and read under one deadline so a stalled worker whose
            // stdin pipe fills up cannot hold the mutex indefinitely.
            let io_result = tokio::time::timeout(timeout_dur, async {
                let stdin = worker
                    .stdin
                    .as_mut()
                    .ok_or_else(|| "ocr_unavailable: vision helper stdin closed".to_string())?;
                stdin
                    .write_all(&line)
                    .await
                    .map_err(|err| format!("ocr_unavailable: vision helper write failed: {err}"))?;
                stdin
                    .flush()
                    .await
                    .map_err(|err| format!("ocr_unavailable: vision helper flush failed: {err}"))?;
                let mut response_line = String::new();
                let n = worker
                    .stdout
                    .read_line(&mut response_line)
                    .await
                    .map_err(|err| format!("ocr_unavailable: vision helper read failed: {err}"))?;
                Ok::<(usize, String), String>((n, response_line))
            })
            .await;
            let (n, response_line) = match io_result {
                Ok(Ok(pair)) => pair,
                Ok(Err(err)) => {
                    if let Some(old) = guard.take() {
                        shutdown_worker(old, true).await;
                    }
                    return Err(err);
                }
                Err(_) => {
                    if let Some(old) = guard.take() {
                        shutdown_worker(old, true).await;
                    }
                    return Err("ocr_unavailable: vision helper timed out".into());
                }
            };
            if n == 0 {
                if let Some(old) = guard.take() {
                    shutdown_worker(old, true).await;
                }
                return Err("ocr_unavailable: vision helper exited unexpectedly".into());
            }
            worker.cold_start = false;
            worker.requests_handled = worker.requests_handled.saturating_add(1);
            worker.last_used_at = Instant::now();
            let hit_request_limit = worker.requests_handled >= self.max_requests_per_worker;
            let resp: VisionResponse = match serde_json::from_str(response_line.trim()) {
                Ok(resp) => resp,
                Err(e) => {
                    // Recycle worker on malformed JSON to prevent stream desynchronization.
                    if let Some(old) = guard.take() {
                        shutdown_worker(old, true).await;
                    }
                    return Err(format!("invalid vision ocr response: {e}"));
                }
            };
            if hit_request_limit {
                if let Some(old) = guard.take() {
                    shutdown_worker(old, false).await;
                }
            }
            if !resp.ok {
                return Err(resp.error.unwrap_or_else(|| "vision_ocr_failed".into()));
            }
            Ok(resp.hits)
        })
    }
}

/// Windows WinRT `Windows.Media.Ocr` engine invoked via PowerShell on a temp PNG (RAII cleanup).
#[cfg(target_os = "windows")]
pub struct WindowsOcrEngine;

#[cfg(target_os = "windows")]
struct TempPngGuard(PathBuf);

#[cfg(target_os = "windows")]
impl Drop for TempPngGuard {
    fn drop(&mut self) {
        let _ = std::fs::remove_file(&self.0);
    }
}

#[cfg(target_os = "windows")]
impl OcrEngine for WindowsOcrEngine {
    fn recognize<'a>(
        &'a self,
        png_bytes: &'a [u8],
        region: &'a ScanRegion,
    ) -> BoxFuture<'a, Result<Vec<TextHit>, String>> {
        let bytes = png_bytes.to_vec();
        let roi = region.to_normalized_rect();
        Box::pin(async move {
            let tmp_path = std::env::temp_dir()
                .join(format!("imcodes-ocr-{}.png", uuid::Uuid::new_v4()));
            std::fs::write(&tmp_path, &bytes)
                .map_err(|e| format!("failed to write temp ocr png: {e}"))?;
            let _guard = TempPngGuard(tmp_path.clone());
            let script = format!(
                r#"
$ErrorActionPreference = 'Stop'
Add-Type -AssemblyName System.Runtime.WindowsRuntime
$path = '{}'
$rx = {}; $ry = {}; $rw = {}; $rh = {}
$fileOp = [Windows.Storage.StorageFile]::GetFileFromPathAsync($path)
$asTask = ([System.WindowsRuntimeSystemExtensions].GetMethods() | Where-Object {{ $_.Name -eq 'AsTask' -and $_.GetParameters().Count -eq 1 -and $_.GetParameters()[0].ParameterType.Name -eq 'IAsyncOperation`1' }})[0]
$file = $asTask.MakeGenericMethod([Windows.Storage.StorageFile]).Invoke($null, @($fileOp)).GetAwaiter().GetResult()
$stream = $asTask.MakeGenericMethod([Windows.Storage.Streams.IRandomAccessStream]).Invoke($null, @($file.OpenAsync([Windows.Storage.FileAccessMode]::Read))).GetAwaiter().GetResult()
$decoder = $asTask.MakeGenericMethod([Windows.Graphics.Imaging.BitmapDecoder]).Invoke($null, @([Windows.Graphics.Imaging.BitmapDecoder]::CreateAsync($stream))).GetAwaiter().GetResult()
$bitmap = $asTask.MakeGenericMethod([Windows.Graphics.Imaging.SoftwareBitmap]).Invoke($null, @($decoder.GetSoftwareBitmapAsync())).GetAwaiter().GetResult()
$engine = [Windows.Media.Ocr.OcrEngine]::TryCreateFromUserProfileLanguages()
if (-not $engine) {{ throw 'ocr_unavailable: no Windows OCR language installed' }}
$result = $asTask.MakeGenericMethod([Windows.Media.Ocr.OcrResult]).Invoke($null, @($engine.RecognizeAsync($bitmap))).GetAwaiter().GetResult()
$w = [double]$bitmap.PixelWidth; $h = [double]$bitmap.PixelHeight
$hits = @()
foreach ($line in $result.Lines) {{
  if ($line.Words.Count -eq 0) {{ continue }}
  $minX = [double]::PositiveInfinity; $minY = [double]::PositiveInfinity
  $maxX = 0.0; $maxY = 0.0
  foreach ($word in $line.Words) {{
    $r = $word.BoundingRect
    if ($r.X -lt $minX) {{ $minX = $r.X }}
    if ($r.Y -lt $minY) {{ $minY = $r.Y }}
    if (($r.X + $r.Width) -gt $maxX) {{ $maxX = $r.X + $r.Width }}
    if (($r.Y + $r.Height) -gt $maxY) {{ $maxY = $r.Y + $r.Height }}
  }}
  $nx = $minX / $w; $ny = $minY / $h; $nw = ($maxX - $minX) / $w; $nh = ($maxY - $minY) / $h
  $cx = $nx + $nw / 2.0; $cy = $ny + $nh / 2.0
  if ($cx -ge $rx -and $cx -le ($rx + $rw) -and $cy -ge $ry -and $cy -le ($ry + $rh)) {{
    $hits += [PSCustomObject]@{{ text = $line.Text; confidence = 0.9; bbox = @([float]$nx, [float]$ny, [float]$nw, [float]$nh) }}
  }}
}}
$hits | ConvertTo-Json -Compress
"#,
                tmp_path.display().to_string().replace('\'', "''"),
                roi[0],
                roi[1],
                roi[2],
                roi[3],
            );
            let out = Command::new("powershell")
                .args(["-NoProfile", "-NonInteractive", "-Command", &script])
                .kill_on_drop(true)
                .output()
                .await
                .map_err(|e| format!("ocr_unavailable: failed to run Windows OCR: {e}"))?;
            if !out.status.success() {
                let stderr = String::from_utf8_lossy(&out.stderr);
                return Err(format!("ocr_unavailable: {}", stderr.trim()));
            }
            let raw = String::from_utf8_lossy(&out.stdout);
            let trimmed = raw.trim();
            if trimmed.is_empty() {
                return Ok(Vec::new());
            }
            if trimmed.starts_with('[') {
                serde_json::from_str::<Vec<TextHit>>(trimmed)
                    .map_err(|e| format!("invalid windows ocr output: {e}"))
            } else {
                serde_json::from_str::<TextHit>(trimmed)
                    .map(|one| vec![one])
                    .map_err(|e| format!("invalid windows ocr output: {e}"))
            }
        })
    }
}

/// Build the default platform OCR engine, degrading gracefully to `UnavailableOcrEngine`.
pub fn default_ocr_engine(explicit_bin: Option<&Path>) -> Arc<dyn OcrEngine> {
    if let Some(bin) = explicit_bin {
        if bin.exists() {
            return Arc::new(VisionOcrEngine::new(bin.to_path_buf(), false));
        }
        return Arc::new(UnavailableOcrEngine::new(format!(
            "configured helper binary missing: {}",
            bin.display()
        )));
    }
    #[cfg(target_os = "macos")]
    {
        if let Ok(exe) = std::env::current_exe() {
            if let Some(dir) = exe.parent() {
                let sibling = dir.join("imcodes-vision-ocr");
                if sibling.exists() {
                    return Arc::new(VisionOcrEngine::new(sibling, false));
                }
            }
        }
        Arc::new(UnavailableOcrEngine::new(
            "macOS imcodes-vision-ocr helper binary not configured",
        ))
    }
    #[cfg(target_os = "windows")]
    {
        Arc::new(WindowsOcrEngine)
    }
    #[cfg(not(any(target_os = "macos", target_os = "windows")))]
    {
        Arc::new(UnavailableOcrEngine::new(
            "no native OCR engine configured on this platform",
        ))
    }
}

#[cfg(all(test, unix))]
mod tests {
    use super::*;

    fn write_script(dir: &Path, name: &str, body: &str) -> PathBuf {
        let path = dir.join(name);
        // Write the executable script inside a short-lived child process so the
        // test runner never holds a writable FD across sibling threads' fork(),
        // preventing Linux ETXTBSY (os error 26) under parallel `cargo test`.
        let mut child = std::process::Command::new("/bin/sh")
            .arg("-c")
            .arg("cat > \"$1\" && chmod 755 \"$1\"")
            .arg("write_script")
            .arg(&path)
            .stdin(std::process::Stdio::piped())
            .spawn()
            .expect("spawn write_script helper");
        {
            use std::io::Write;
            let mut stdin = child.stdin.take().expect("helper stdin");
            stdin.write_all(body.as_bytes()).expect("write script body");
        }
        let status = child.wait().expect("wait write_script helper");
        assert!(status.success(), "write_script helper failed: {status}");
        path
    }

    fn process_exists(pid: u32) -> bool {
        // Zombies still report kill(pid, 0) == 0 until reaped; treat them as existing so tests
        // fail if a terminated worker is ever leaked unreaped.
        let rc = unsafe { libc::kill(pid as libc::pid_t, 0) };
        if rc == 0 {
            return true;
        }
        std::io::Error::last_os_error().raw_os_error() != Some(libc::ESRCH)
    }

    #[tokio::test]
    async fn recycles_worker_after_request_limit_and_reaps_process() {
        let dir = tempfile::tempdir().expect("tempdir");
        let script = write_script(
            dir.path(),
            "fake-ocr.sh",
            r#"#!/bin/sh
while IFS= read -r _line; do
  printf '{"ok":true,"hits":[{"text":"pid-%s","confidence":1.0,"bbox":[0.0,0.0,1.0,1.0]}]}\n' "$$"
done
"#,
        );
        let engine = VisionOcrEngine::with_limits(
            script,
            true,
            2,
            Duration::from_secs(60),
            Duration::from_secs(5),
            Duration::from_secs(5),
        );
        let region = ScanRegion::default();
        let h1 = engine.recognize(b"png", &region).await.expect("req 1");
        let h2 = engine.recognize(b"png", &region).await.expect("req 2");
        let h3 = engine.recognize(b"png", &region).await.expect("req 3");
        let pid1: u32 = h1[0].text.strip_prefix("pid-").unwrap().parse().unwrap();
        let pid2: u32 = h2[0].text.strip_prefix("pid-").unwrap().parse().unwrap();
        let pid3: u32 = h3[0].text.strip_prefix("pid-").unwrap().parse().unwrap();
        assert_eq!(pid1, pid2, "should reuse worker before reaching cap");
        assert_ne!(pid2, pid3, "should recycle worker once request limit is hit");
        assert!(!process_exists(pid1), "recycled worker pid {pid1} should be reaped");
    }

    #[tokio::test]
    async fn recycles_worker_after_idle_timeout_and_reaps_process() {
        let dir = tempfile::tempdir().expect("tempdir");
        let script = write_script(
            dir.path(),
            "fake-ocr-idle.sh",
            r#"#!/bin/sh
while IFS= read -r _line; do
  printf '{"ok":true,"hits":[{"text":"pid-%s","confidence":1.0,"bbox":[0.0,0.0,1.0,1.0]}]}\n' "$$"
done
"#,
        );
        let engine = VisionOcrEngine::with_limits(
            script,
            true,
            100,
            Duration::from_millis(80),
            Duration::from_secs(5),
            Duration::from_secs(5),
        );
        let region = ScanRegion::default();
        let h1 = engine.recognize(b"png", &region).await.expect("req 1");
        let pid1: u32 = h1[0].text.strip_prefix("pid-").unwrap().parse().unwrap();
        tokio::time::sleep(Duration::from_millis(120)).await;
        let h2 = engine.recognize(b"png", &region).await.expect("req 2");
        let pid2: u32 = h2[0].text.strip_prefix("pid-").unwrap().parse().unwrap();
        assert_ne!(pid1, pid2, "should recycle worker after idle timeout");
        assert!(!process_exists(pid1), "idle worker pid {pid1} should be reaped");
    }

    #[tokio::test]
    async fn kills_hung_worker_on_timeout_and_recovers_on_next_request() {
        let dir = tempfile::tempdir().expect("tempdir");
        let marker = dir.path().join("hung-once");
        let script = write_script(
            dir.path(),
            "fake-ocr-timeout.sh",
            &format!(
                r#"#!/bin/sh
req=0
while IFS= read -r _line; do
  req=$((req + 1))
  if [ "$req" -eq 1 ] && [ ! -f "{marker}" ]; then
    printf '{{"ok":true,"hits":[{{"text":"warmup-%s","confidence":1.0,"bbox":[0.0,0.0,1.0,1.0]}}]}}\n' "$$"
  elif [ ! -f "{marker}" ]; then
    touch "{marker}"
    sleep 10
  else
    printf '{{"ok":true,"hits":[{{"text":"recovered-%s","confidence":1.0,"bbox":[0.0,0.0,1.0,1.0]}}]}}\n' "$$"
  fi
done
"#,
                marker = marker.display(),
            ),
        );
        let engine = VisionOcrEngine::with_limits(
            script,
            true,
            10,
            Duration::from_secs(60),
            Duration::from_secs(5),
            Duration::from_millis(250),
        );
        let region = ScanRegion::default();
        // Warm up the worker first so shell startup never races the request timeout.
        let warm = engine.recognize(b"warmup", &region).await.expect("warmup succeeds");
        let hung_pid: u32 = warm[0]
            .text
            .strip_prefix("warmup-")
            .expect("warmup prefix")
            .parse()
            .expect("parse warmup pid");
        assert!(process_exists(hung_pid), "warmed worker pid {hung_pid} should be running");

        let started = Instant::now();
        let err = engine.recognize(b"png", &region).await.expect_err("second call times out");
        assert!(err.contains("timed out"), "unexpected error: {err}");
        assert!(
            started.elapsed() < Duration::from_secs(3),
            "timeout exceeded expected bound: {:?}",
            started.elapsed()
        );
        assert!(!process_exists(hung_pid), "timed-out worker pid {hung_pid} should be reaped");

        let recovered = engine.recognize(b"png", &region).await.expect("third call recovers");
        let recovered_pid: u32 = recovered[0]
            .text
            .strip_prefix("recovered-")
            .expect("recovered prefix")
            .parse()
            .expect("parse recovered pid");
        assert_ne!(hung_pid, recovered_pid, "recovery should launch a fresh worker");
    }

    #[tokio::test]
    async fn recycles_worker_on_invalid_json_and_unexpected_exit() {
        let dir = tempfile::tempdir().expect("tempdir");
        let count_file = dir.path().join("count");
        let script = write_script(
            dir.path(),
            "fake-ocr-bad.sh",
            &format!(
                r#"#!/bin/sh
while IFS= read -r _line; do
  n=0
  if [ -f "{count}" ]; then n=$(cat "{count}"); fi
  n=$((n + 1))
  echo "$n" > "{count}"
  if [ "$n" -eq 1 ]; then
    printf 'not-json\n'
  elif [ "$n" -eq 2 ]; then
    exit 1
  else
    printf '{{"ok":true,"hits":[{{"text":"ok-%s","confidence":1.0,"bbox":[0.0,0.0,1.0,1.0]}}]}}\n' "$$"
  fi
done
"#,
                count = count_file.display(),
            ),
        );
        let engine = VisionOcrEngine::with_limits(
            script,
            true,
            10,
            Duration::from_secs(60),
            Duration::from_secs(5),
            Duration::from_secs(5),
        );
        let region = ScanRegion::default();
        let e1 = engine.recognize(b"png", &region).await.expect_err("invalid json");
        assert!(e1.contains("invalid vision ocr response"), "unexpected: {e1}");
        let e2 = engine.recognize(b"png", &region).await.expect_err("unexpected exit");
        assert!(e2.contains("exited unexpectedly"), "unexpected: {e2}");
        let ok = engine.recognize(b"png", &region).await.expect("recovers on third call");
        assert!(ok[0].text.starts_with("ok-"));
    }

    #[tokio::test]
    async fn kills_worker_stalled_before_reading_stdin_on_large_frame_and_recovers() {
        let dir = tempfile::tempdir().expect("tempdir");
        let marker = dir.path().join("stalled-once");
        let script = write_script(
            dir.path(),
            "fake-ocr-stdin-stall.sh",
            &format!(
                r#"#!/bin/sh
if [ ! -f "{marker}" ]; then
  IFS= read -r _warmup
  touch "{marker}"
  printf '{{"ok":true,"hits":[{{"text":"warmup-%s","confidence":1.0,"bbox":[0.0,0.0,1.0,1.0]}}]}}\n' "$$"
  sleep 10
  exit 0
fi
while IFS= read -r _line; do
  printf '{{"ok":true,"hits":[{{"text":"recovered-large-%s","confidence":1.0,"bbox":[0.0,0.0,1.0,1.0]}}]}}\n' "$$"
done
"#,
                marker = marker.display(),
            ),
        );
        let engine = VisionOcrEngine::with_limits(
            script,
            true,
            10,
            Duration::from_secs(60),
            Duration::from_secs(5),
            Duration::from_millis(250),
        );
        let region = ScanRegion::default();
        // Warm up the worker so it is alive and stops reading stdin before the large frame arrives.
        let warm = engine.recognize(b"warmup", &region).await.expect("warmup succeeds");
        let stalled_pid: u32 = warm[0]
            .text
            .strip_prefix("warmup-")
            .expect("warmup prefix")
            .parse()
            .expect("parse warmup pid");
        assert!(process_exists(stalled_pid), "warmed worker pid {stalled_pid} should be running");

        // >512 KiB encoded payload exceeds standard 64 KiB pipe capacity so write_all stalls if unbounded.
        let large_png = vec![0x42u8; 512 * 1024];
        let started = Instant::now();
        let err = engine
            .recognize(&large_png, &region)
            .await
            .expect_err("write stall must time out");
        assert!(err.contains("timed out"), "unexpected error: {err}");
        assert!(
            started.elapsed() < Duration::from_secs(3),
            "timeout exceeded expected bound: {:?}",
            started.elapsed()
        );
        assert!(!process_exists(stalled_pid), "stalled worker pid {stalled_pid} should be reaped");

        let recovered = engine
            .recognize(b"small", &region)
            .await
            .expect("next call recovers after stdin write stall");
        let recovered_pid: u32 = recovered[0]
            .text
            .strip_prefix("recovered-large-")
            .expect("recovered prefix")
            .parse()
            .expect("parse recovered pid");
        assert_ne!(stalled_pid, recovered_pid, "recovery should launch a fresh worker");
    }

    #[test]
    fn vision_request_serializes_max_dimension_optionally() {
        let with_cap = VisionRequest {
            image_base64: "abc",
            roi: [0.0, 0.0, 1.0, 1.0],
            fast: true,
            languages: &["zh-Hans", "en-US"],
            max_dimension: Some(DEFAULT_OCR_MAX_DIMENSION),
        };
        let with_json = serde_json::to_value(&with_cap).expect("serialize with maxDimension");
        assert_eq!(with_json["maxDimension"], 1280);

        let without_cap = VisionRequest {
            image_base64: "abc",
            roi: [0.0, 0.0, 1.0, 1.0],
            fast: true,
            languages: &["zh-Hans", "en-US"],
            max_dimension: None,
        };
        let without_json = serde_json::to_value(&without_cap).expect("serialize without maxDimension");
        assert!(without_json.get("maxDimension").is_none());
    }

    #[tokio::test]
    async fn vision_ocr_engine_sends_default_max_dimension_1280() {
        let dir = tempfile::tempdir().expect("tempdir");
        let captured = dir.path().join("req.json");
        let script = write_script(
            dir.path(),
            "capture-ocr.sh",
            &format!(
                r#"#!/bin/sh
IFS= read -r line
printf '%s' "$line" > "{captured}"
printf '{{"ok":true,"hits":[]}}\n'
"#,
                captured = captured.display(),
            ),
        );
        let engine = VisionOcrEngine::with_limits(
            script,
            true,
            10,
            Duration::from_secs(60),
            Duration::from_secs(5),
            Duration::from_secs(5),
        );
        let hits = engine
            .recognize(b"jpeg", &ScanRegion::default())
            .await
            .expect("recognize");
        assert!(hits.is_empty());
        let raw = std::fs::read_to_string(&captured).expect("read captured request");
        let req_json: serde_json::Value = serde_json::from_str(&raw).expect("parse request json");
        assert_eq!(req_json["maxDimension"], 1280);
    }
}
