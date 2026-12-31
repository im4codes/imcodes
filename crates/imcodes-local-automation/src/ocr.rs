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
use tokio::io::{AsyncBufReadExt, AsyncWriteExt, BufReader};
use tokio::process::{Child, ChildStdin, ChildStdout, Command};
use tokio::sync::Mutex;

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
    stdin: ChildStdin,
    stdout: BufReader<ChildStdout>,
    cold_start: bool,
}

impl Drop for VisionWorker {
    fn drop(&mut self) {
        let _ = self.child.start_kill();
    }
}

/// Persistent macOS Apple Vision OCR client backed by `imcodes-vision-ocr` helper binary.
pub struct VisionOcrEngine {
    binary_path: PathBuf,
    fast: bool,
    worker: Mutex<Option<VisionWorker>>,
}

impl VisionOcrEngine {
    pub fn new(binary_path: impl Into<PathBuf>, fast: bool) -> Self {
        Self {
            binary_path: binary_path.into(),
            fast,
            worker: Mutex::new(None),
        }
    }

    async fn ensure_worker<'a>(&self, slot: &'a mut Option<VisionWorker>) -> Result<&'a mut VisionWorker, String> {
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
                stdin,
                stdout: BufReader::new(stdout),
                cold_start: true,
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
            };
            let mut line = serde_json::to_vec(&req)
                .map_err(|e| format!("failed to encode vision ocr request: {e}"))?;
            line.push(b'\n');

            let mut guard = self.worker.lock().await;
            let worker = self.ensure_worker(&mut guard).await?;
            if let Err(err) = worker.stdin.write_all(&line).await {
                *guard = None;
                return Err(format!("ocr_unavailable: vision helper write failed: {err}"));
            }
            if let Err(err) = worker.stdin.flush().await {
                *guard = None;
                return Err(format!("ocr_unavailable: vision helper flush failed: {err}"));
            }
            let mut response_line = String::new();
            // Allow extra time on the first call after spawning so Apple Vision can finish
            // cold-loading its recognition models on newer macOS versions.
            let timeout_dur = if worker.cold_start {
                std::time::Duration::from_secs(30)
            } else {
                std::time::Duration::from_secs(10)
            };
            let n = match tokio::time::timeout(
                timeout_dur,
                worker.stdout.read_line(&mut response_line),
            )
            .await
            {
                Ok(Ok(n)) => n,
                Ok(Err(err)) => {
                    *guard = None;
                    return Err(format!("ocr_unavailable: vision helper read failed: {err}"));
                }
                Err(_) => {
                    *guard = None;
                    return Err("ocr_unavailable: vision helper timed out".into());
                }
            };
            if n == 0 {
                *guard = None;
                return Err("ocr_unavailable: vision helper exited unexpectedly".into());
            }
            worker.cold_start = false;
            let resp: VisionResponse = serde_json::from_str(response_line.trim())
                .map_err(|e| format!("invalid vision ocr response: {e}"))?;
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
