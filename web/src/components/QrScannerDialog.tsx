import { useCallback, useEffect, useRef, useState } from 'preact/hooks';
import { useTranslation } from 'react-i18next';
import jsQR from 'jsqr';
import type { ParsedQrAuthPayload } from '@shared/anonymous-qr-auth.js';
import { validateQrAuthScan } from '../util/qr-scan.js';

export interface QrScannerDialogProps {
  open: boolean;
  expectedOrigin?: string | null;
  onClose: () => void;
  onScanned: (payload: ParsedQrAuthPayload, raw: string) => void;
}

interface BarcodeDetectorHit {
  rawValue?: string;
}

interface BarcodeDetectorInstance {
  detect(source: ImageBitmapSource): Promise<BarcodeDetectorHit[]>;
}

interface BarcodeDetectorCtor {
  new (options?: { formats?: string[] }): BarcodeDetectorInstance;
}

const LIVE_SCAN_INTERVAL_MS = 160;
const LIVE_MAX_DIMENSION = 960;
const IMAGE_MAX_DIMENSION = 1600;
const INVALID_DUPLICATE_COOLDOWN_MS = 1500;

function stopStreamTracks(stream: MediaStream | null | undefined): void {
  if (!stream) return;
  for (const track of stream.getTracks()) {
    try {
      track.stop();
    } catch {
      // Best-effort track cleanup.
    }
  }
}

function detachVideoStream(video: HTMLVideoElement | null, expectedStream?: MediaStream | null): void {
  if (!video) return;
  if (expectedStream && video.srcObject !== expectedStream) return;
  try {
    video.pause?.();
  } catch {
    // Ignore pause errors on detached elements.
  }
  video.srcObject = null;
}

async function decodeCanvasQr(
  canvas: HTMLCanvasElement,
  ctx: CanvasRenderingContext2D,
  detector: BarcodeDetectorInstance | null,
): Promise<string | null> {
  if (detector) {
    try {
      const hits = await detector.detect(canvas);
      const first = hits.find((item) => typeof item?.rawValue === 'string' && item.rawValue.trim().length > 0);
      if (first?.rawValue) {
        return first.rawValue.trim();
      }
    } catch {
      // Fall through to jsQR fallback.
    }
  }
  const imageData = ctx.getImageData(0, 0, canvas.width, canvas.height);
  const decoded = jsQR(imageData.data, imageData.width, imageData.height, {
    inversionAttempts: 'attemptBoth',
  });
  return decoded?.data?.trim() || null;
}

async function decodeImageFileQr(file: File, detector: BarcodeDetectorInstance | null): Promise<string | null> {
  const canvas = document.createElement('canvas');
  const ctx = canvas.getContext('2d', { willReadFrequently: true });
  if (!ctx) return null;

  let source: ImageBitmap | HTMLImageElement;
  let srcW = 0;
  let srcH = 0;
  let bitmap: ImageBitmap | null = null;

  try {
    if (typeof createImageBitmap === 'function') {
      bitmap = await createImageBitmap(file);
      source = bitmap;
      srcW = bitmap.width;
      srcH = bitmap.height;
    } else {
      const dataUrl = await new Promise<string>((resolve, reject) => {
        const reader = new FileReader();
        reader.onload = () => {
          if (typeof reader.result === 'string') resolve(reader.result);
          else reject(new Error('image_load_failed'));
        };
        reader.onerror = () => reject(new Error('image_load_failed'));
        reader.readAsDataURL(file);
      });
      const img = await new Promise<HTMLImageElement>((resolve, reject) => {
        const el = new Image();
        el.onload = () => resolve(el);
        el.onerror = () => reject(new Error('image_load_failed'));
        el.src = dataUrl;
      });
      source = img;
      srcW = img.naturalWidth || img.width;
      srcH = img.naturalHeight || img.height;
    }
    if (srcW <= 0 || srcH <= 0) return null;
    const scale = Math.min(1, IMAGE_MAX_DIMENSION / Math.max(srcW, srcH));
    canvas.width = Math.max(1, Math.round(srcW * scale));
    canvas.height = Math.max(1, Math.round(srcH * scale));
    ctx.drawImage(source, 0, 0, canvas.width, canvas.height);
    return await decodeCanvasQr(canvas, ctx, detector);
  } finally {
    bitmap?.close();
  }
}

function createBarcodeDetector(): BarcodeDetectorInstance | null {
  try {
    const Ctor = (globalThis as unknown as { BarcodeDetector?: BarcodeDetectorCtor }).BarcodeDetector;
    if (typeof Ctor !== 'function') return null;
    return new Ctor({ formats: ['qr_code'] });
  } catch {
    return null;
  }
}

export function QrScannerDialog({
  open,
  expectedOrigin,
  onClose,
  onScanned,
}: QrScannerDialogProps) {
  const { t } = useTranslation();
  const tRef = useRef(t);
  tRef.current = t;
  const videoRef = useRef<HTMLVideoElement | null>(null);
  const canvasRef = useRef<HTMLCanvasElement | null>(null);
  const fileInputRef = useRef<HTMLInputElement | null>(null);
  const streamRef = useRef<MediaStream | null>(null);
  const scanTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const scanSessionRef = useRef(0);
  const dialogInstanceRef = useRef(0);
  const lastInvalidRef = useRef<{ raw: string; at: number } | null>(null);

  const [cameraState, setCameraState] = useState<'idle' | 'starting' | 'active' | 'error'>('idle');
  const [error, setError] = useState<string | null>(null);
  const [manualValue, setManualValue] = useState('');
  const [decodingImage, setDecodingImage] = useState(false);

  const stopCamera = useCallback(() => {
    scanSessionRef.current += 1;
    if (scanTimerRef.current !== null) {
      clearTimeout(scanTimerRef.current);
      scanTimerRef.current = null;
    }
    const stream = streamRef.current;
    streamRef.current = null;
    stopStreamTracks(stream);
    detachVideoStream(videoRef.current);
  }, []);

  const stopCameraForSession = useCallback((expectedSessionId: number) => {
    if (scanSessionRef.current === expectedSessionId) {
      stopCamera();
    }
  }, [stopCamera]);

  const onScannedRef = useRef(onScanned);
  onScannedRef.current = onScanned;

  const handleDecodedString = useCallback((raw: string, fromLiveCamera: boolean): boolean => {
    const trimmed = raw.trim();
    if (!trimmed) return false;
    const validation = validateQrAuthScan(trimmed, expectedOrigin);
    if (validation.ok) {
      stopCamera();
      setError(null);
      onScannedRef.current(validation.payload, trimmed);
      return true;
    }
    const now = Date.now();
    if (
      fromLiveCamera
      && lastInvalidRef.current
      && lastInvalidRef.current.raw === trimmed
      && now - lastInvalidRef.current.at < INVALID_DUPLICATE_COOLDOWN_MS
    ) {
      return false;
    }
    lastInvalidRef.current = { raw: trimmed, at: now };
    setError(
      validation.reason === 'wrong_origin'
        ? tRef.current('qr_auth.scanner.wrong_origin')
        : tRef.current('qr_auth.scanner.invalid_qr'),
    );
    return false;
  }, [expectedOrigin, stopCamera]);

  useEffect(() => {
    dialogInstanceRef.current += 1;
    if (!open) {
      stopCamera();
      setCameraState('idle');
      setError(null);
      setManualValue('');
      return;
    }

    const sessionId = ++scanSessionRef.current;
    lastInvalidRef.current = null;
    setError(null);
    setManualValue('');

    const mediaDevices = typeof navigator !== 'undefined' ? navigator.mediaDevices : undefined;
    if (!mediaDevices || typeof mediaDevices.getUserMedia !== 'function') {
      setCameraState('error');
      setError(tRef.current('qr_auth.scanner.camera_unavailable'));
      return () => {
        stopCamera();
      };
    }

    setCameraState('starting');
    const detector = createBarcodeDetector();

    const startCamera = async () => {
      let stream: MediaStream;
      try {
        stream = await mediaDevices.getUserMedia({
          video: { facingMode: { ideal: 'environment' } },
          audio: false,
        });
      } catch (err: unknown) {
        if (scanSessionRef.current !== sessionId) return;
        const name = err instanceof Error ? err.name : '';
        setCameraState('error');
        setError(
          name === 'NotAllowedError' || name === 'PermissionDeniedError'
            ? tRef.current('qr_auth.scanner.camera_denied')
            : tRef.current('qr_auth.scanner.camera_unavailable'),
        );
        return;
      }

      // If closed or superseded while waiting for permission prompt, stop only this stream.
      if (scanSessionRef.current !== sessionId) {
        stopStreamTracks(stream);
        return;
      }

      streamRef.current = stream;
      const video = videoRef.current;
      if (video) {
        video.srcObject = stream;
        try {
          await video.play?.();
        } catch {
          // Some environments autoplay without resolving play().
        }
      }
      if (scanSessionRef.current !== sessionId) {
        // Clean up only the stream owned by this stale generation without touching any newer session.
        if (streamRef.current === stream) {
          streamRef.current = null;
        }
        stopStreamTracks(stream);
        detachVideoStream(videoRef.current, stream);
        return;
      }

      setCameraState('active');

      const tick = async () => {
        if (scanSessionRef.current !== sessionId) return;
        try {
          const el = videoRef.current;
          if (el && el.readyState >= 2 && el.videoWidth > 0 && el.videoHeight > 0) {
            let canvas = canvasRef.current;
            if (!canvas) {
              canvas = document.createElement('canvas');
              canvasRef.current = canvas;
            }
            const scale = Math.min(1, LIVE_MAX_DIMENSION / Math.max(el.videoWidth, el.videoHeight));
            const w = Math.max(1, Math.round(el.videoWidth * scale));
            const h = Math.max(1, Math.round(el.videoHeight * scale));
            if (canvas.width !== w) canvas.width = w;
            if (canvas.height !== h) canvas.height = h;
            const ctx = canvas.getContext('2d', { willReadFrequently: true });
            if (ctx) {
              ctx.drawImage(el, 0, 0, w, h);
              const raw = await decodeCanvasQr(canvas, ctx, detector);
              if (scanSessionRef.current !== sessionId) return;
              if (raw && handleDecodedString(raw, true)) {
                return;
              }
            }
          }
          if (scanSessionRef.current === sessionId) {
            scanTimerRef.current = setTimeout(() => {
              void tick();
            }, LIVE_SCAN_INTERVAL_MS);
          }
        } catch {
          if (scanSessionRef.current === sessionId) {
            stopCameraForSession(sessionId);
            setCameraState('error');
            setError(tRef.current('qr_auth.scanner.camera_unavailable'));
          } else {
            if (streamRef.current === stream) {
              streamRef.current = null;
            }
            stopStreamTracks(stream);
            detachVideoStream(videoRef.current, stream);
          }
        }
      };

      scanTimerRef.current = setTimeout(() => {
        void tick();
      }, LIVE_SCAN_INTERVAL_MS);
    };

    void startCamera();

    return () => {
      stopCameraForSession(sessionId);
    };
  }, [open, handleDecodedString, stopCameraForSession]);

  useEffect(() => {
    if (!open) return;
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'Escape') {
        event.stopPropagation();
        stopCamera();
        onClose();
      }
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [open, onClose, stopCamera]);

  if (!open) return null;

  const handleClose = () => {
    stopCamera();
    onClose();
  };

  const handleFileChange = async (event: Event) => {
    const input = event.target as HTMLInputElement;
    const file = input.files?.[0];
    try {
      input.value = '';
    } catch {
      // Some test doubles make input properties read-only.
    }
    if (!file) return;
    const dialogId = dialogInstanceRef.current;
    setDecodingImage(true);
    setError(null);
    try {
      const detector = createBarcodeDetector();
      const raw = await decodeImageFileQr(file, detector);
      if (dialogId !== dialogInstanceRef.current) return;
      if (!raw) {
        setError(t('qr_auth.scanner.no_qr_found'));
        return;
      }
      handleDecodedString(raw, false);
    } catch {
      if (dialogId !== dialogInstanceRef.current) return;
      setError(t('qr_auth.scanner.no_qr_found'));
    } finally {
      if (dialogId === dialogInstanceRef.current) {
        setDecodingImage(false);
      }
    }
  };

  const handleManualSubmit = (event: Event) => {
    event.preventDefault();
    const trimmed = manualValue.trim();
    if (!trimmed) return;
    handleDecodedString(trimmed, false);
  };

  return (
    <div
      class="dialog-overlay qr-scanner-overlay"
      role="dialog"
      aria-modal="true"
      aria-labelledby="qr-scanner-title"
      data-testid="qr-scanner-dialog"
      onClick={(e) => {
        if (e.target === e.currentTarget) handleClose();
      }}
    >
      <div class="dialog qr-scanner-dialog">
        <div class="dialog-header">
          <h2 id="qr-scanner-title">{t('qr_auth.scanner.title')}</h2>
          <button
            type="button"
            class="dialog-close"
            data-testid="qr-scanner-close"
            aria-label={t('common.close')}
            onClick={handleClose}
          >
            ✕
          </button>
        </div>

        <div class="dialog-body qr-scanner-body">
          <div class="qr-scanner-viewport" data-state={cameraState}>
            <video
              ref={videoRef}
              class="qr-scanner-video"
              playsInline
              muted
              autoPlay
              data-testid="qr-scanner-video"
            />
            {cameraState === 'active' && (
              <div class="qr-scanner-reticle" aria-hidden="true" />
            )}
            {cameraState === 'starting' && (
              <div class="qr-scanner-status-overlay">{t('qr_auth.scanner.starting')}</div>
            )}
            {cameraState === 'error' && (
              <div class="qr-scanner-status-overlay is-error">{t('qr_auth.scanner.camera_fallback_hint')}</div>
            )}
          </div>

          {error && (
            <div class="qr-scanner-error" role="alert" data-testid="qr-scanner-error">
              {error}
            </div>
          )}

          <div class="qr-scanner-actions">
            <input
              ref={fileInputRef}
              type="file"
              accept="image/*"
              capture="environment"
              style={{ display: 'none' }}
              data-testid="qr-scanner-file-input"
              onChange={(e) => { void handleFileChange(e); }}
            />
            <button
              type="button"
              class="btn btn-secondary"
              data-testid="qr-scanner-upload-btn"
              disabled={decodingImage}
              onClick={() => fileInputRef.current?.click()}
            >
              {decodingImage ? t('common.loading') : t('qr_auth.scanner.upload_photo')}
            </button>
          </div>

          <form class="qr-scanner-manual-form" onSubmit={handleManualSubmit}>
            <input
              type="text"
              class="input qr-scanner-manual-input"
              data-testid="qr-scanner-manual-input"
              placeholder={t('qr_auth.scanner.manual_placeholder')}
              value={manualValue}
              onInput={(e) => setManualValue((e.target as HTMLInputElement).value)}
            />
            <button
              type="submit"
              class="btn btn-primary qr-scanner-manual-submit"
              data-testid="qr-scanner-manual-submit"
              disabled={!manualValue.trim()}
            >
              {t('qr_auth.scanner.manual_submit')}
            </button>
          </form>
        </div>
      </div>
    </div>
  );
}
