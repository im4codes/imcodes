import { useCallback, useEffect, useRef, useState } from 'preact/hooks';
import { useTranslation } from 'react-i18next';
import jsQR from 'jsqr';
import type { ParsedQrAuthPayload } from '@shared/anonymous-qr-auth.js';
import type { ParsedProximityPairPayload } from '@shared/proximity-unlock-proof.js';
import { validateQrAuthScan } from '../util/qr-scan.js';
import { parseProximityPairScan } from '../util/proximity-pair-qr.js';
import { isNativeQrScannerAvailable, scanNativeQr } from '../plugins/native-qr-scanner.js';

export interface QrScannerDialogProps {
  open: boolean;
  expectedOrigin?: string | null;
  onClose: () => void;
  onScanned: (payload: ParsedQrAuthPayload, raw: string) => void;
  onProximityPairScanned?: (payload: ParsedProximityPairPayload, raw: string) => void;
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

type ScannerCameraState = 'idle' | 'starting' | 'active' | 'error' | 'fallback';
type ScannerLaunchPhase = 'idle' | 'native' | 'web' | 'ready';

const LIVE_SCAN_INTERVAL_MS = 200;
const LIVE_MAX_DIMENSION = 640;
const LIVE_CENTER_CROP_RATIO = 0.7;
const IMAGE_MAX_DIMENSION = 1600;
const INVALID_DUPLICATE_COOLDOWN_MS = 1500;
const FIRST_FRAME_POLL_MS = 100;
const FIRST_FRAME_PLAY_RETRY_MS = 1500;
const FIRST_FRAME_STREAM_RETRY_MS = 1800;
const PAUSE_RESUME_VERIFY_MS = 600;

const PREFERRED_CAMERA_CONSTRAINTS: MediaStreamConstraints = {
  video: {
    facingMode: { ideal: 'environment' },
    width: { ideal: 1280 },
    height: { ideal: 720 },
    frameRate: { ideal: 24, max: 30 },
  },
  audio: false,
};

const FALLBACK_CAMERA_CONSTRAINTS: MediaStreamConstraints = {
  video: { facingMode: { ideal: 'environment' } },
  audio: false,
};

function isOverconstrainedError(err: unknown): boolean {
  if (!(err instanceof Error)) return false;
  return err.name === 'OverconstrainedError' || err.name === 'ConstraintNotSatisfiedError';
}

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

function prepareVideoElement(video: HTMLVideoElement): void {
  video.muted = true;
  video.defaultMuted = true;
  video.playsInline = true;
  video.autoplay = true;
  video.setAttribute?.('muted', '');
  video.setAttribute?.('playsinline', '');
  video.setAttribute?.('webkit-playsinline', '');
  video.setAttribute?.('autoplay', '');
}

function safePlayVideo(video: HTMLVideoElement): void {
  try {
    void Promise.resolve(video.play?.()).catch(() => {
      // Non-fatal: first-frame timer self-heals play() retries and stream fallback.
    });
  } catch {
    // Non-fatal: synchronous play() throws are handled by first-frame self-healing.
  }
}

function hasVideoFrame(video: HTMLVideoElement | null): boolean {
  return Boolean(video && video.readyState >= 2 && video.videoWidth > 0 && video.videoHeight > 0);
}

function hasEndedVideoTrack(stream: MediaStream | null): boolean {
  if (!stream) return false;
  const videoTracks = typeof stream.getVideoTracks === 'function'
    ? stream.getVideoTracks()
    : stream.getTracks().filter((track) => track.kind === 'video');
  if (videoTracks.length === 0) return false;
  return videoTracks.every((track) => track.readyState === 'ended');
}

async function decodeCanvasQr(
  canvas: HTMLCanvasElement,
  ctx: CanvasRenderingContext2D,
  detector: BarcodeDetectorInstance | null,
  inversionAttempts: 'dontInvert' | 'attemptBoth' = 'attemptBoth',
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
    inversionAttempts,
  });
  return decoded?.data?.trim() || null;
}

async function decodeLiveVideoFrame(
  video: HTMLVideoElement,
  getCanvas: () => HTMLCanvasElement,
  detector: BarcodeDetectorInstance | null,
  frameIndex: number,
): Promise<string | null> {
  if (detector) {
    try {
      const hits = await detector.detect(video);
      const first = hits.find((item) => typeof item?.rawValue === 'string' && item.rawValue.trim().length > 0);
      return first?.rawValue?.trim() ?? null;
    } catch {
      // Fall through to cropped jsQR canvas decode.
    }
  }
  const canvas = getCanvas();
  const vw = video.videoWidth;
  const vh = video.videoHeight;
  const cropSize = Math.max(1, Math.round(Math.min(vw, vh) * LIVE_CENTER_CROP_RATIO));
  const sx = Math.max(0, Math.floor((vw - cropSize) / 2));
  const sy = Math.max(0, Math.floor((vh - cropSize) / 2));
  const targetSize = Math.max(1, Math.min(LIVE_MAX_DIMENSION, cropSize));
  if (canvas.width !== targetSize) canvas.width = targetSize;
  if (canvas.height !== targetSize) canvas.height = targetSize;
  const ctx = canvas.getContext('2d', { willReadFrequently: true });
  if (!ctx) return null;
  ctx.drawImage(video, sx, sy, cropSize, cropSize, 0, 0, targetSize, targetSize);
  const inversionAttempts = frameIndex % 4 === 3 ? 'attemptBoth' : 'dontInvert';
  const imageData = ctx.getImageData(0, 0, targetSize, targetSize);
  const decoded = jsQR(imageData.data, imageData.width, imageData.height, {
    inversionAttempts,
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
    return await decodeCanvasQr(canvas, ctx, detector, 'attemptBoth');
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
  onProximityPairScanned,
}: QrScannerDialogProps) {
  const { t } = useTranslation();
  const tRef = useRef(t);
  tRef.current = t;
  const expectedOriginRef = useRef(expectedOrigin);
  expectedOriginRef.current = expectedOrigin;
  const onCloseRef = useRef(onClose);
  onCloseRef.current = onClose;
  const onScannedRef = useRef(onScanned);
  onScannedRef.current = onScanned;
  const onProximityPairScannedRef = useRef(onProximityPairScanned);
  onProximityPairScannedRef.current = onProximityPairScanned;

  const videoRef = useRef<HTMLVideoElement | null>(null);
  const canvasRef = useRef<HTMLCanvasElement | null>(null);
  const fileInputRef = useRef<HTMLInputElement | null>(null);
  const streamRef = useRef<MediaStream | null>(null);
  const scanTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const firstFramePollRef = useRef<ReturnType<typeof setInterval> | null>(null);
  const playRetryTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const streamRetryTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const sessionCleanupRef = useRef<(() => void) | null>(null);
  const pauseResumeCleanupRef = useRef<(() => void) | null>(null);
  const nativeAbortRef = useRef<AbortController | null>(null);
  const scanSessionRef = useRef(0);
  const dialogInstanceRef = useRef(0);
  const lastInvalidRef = useRef<{ raw: string; at: number } | null>(null);
  const permissionDeniedRef = useRef(false);
  const nativeUnavailableRef = useRef(false);

  const [launchPhase, setLaunchPhase] = useState<ScannerLaunchPhase>('idle');
  const [cameraState, setCameraState] = useState<ScannerCameraState>('idle');
  const [error, setError] = useState<string | null>(null);
  const [manualValue, setManualValue] = useState('');
  const [decodingImage, setDecodingImage] = useState(false);
  const [nativeAttemptNonce, setNativeAttemptNonce] = useState(0);
  const [webRetryNonce, setWebRetryNonce] = useState(0);

  const clearTimersAndListeners = useCallback(() => {
    if (scanTimerRef.current !== null) {
      clearTimeout(scanTimerRef.current);
      scanTimerRef.current = null;
    }
    if (firstFramePollRef.current !== null) {
      clearInterval(firstFramePollRef.current);
      firstFramePollRef.current = null;
    }
    if (playRetryTimerRef.current !== null) {
      clearTimeout(playRetryTimerRef.current);
      playRetryTimerRef.current = null;
    }
    if (streamRetryTimerRef.current !== null) {
      clearTimeout(streamRetryTimerRef.current);
      streamRetryTimerRef.current = null;
    }
    const extraCleanup = sessionCleanupRef.current;
    sessionCleanupRef.current = null;
    extraCleanup?.();
    const pauseCleanup = pauseResumeCleanupRef.current;
    pauseResumeCleanupRef.current = null;
    pauseCleanup?.();
  }, []);

  const stopCamera = useCallback(() => {
    scanSessionRef.current += 1;
    nativeAbortRef.current?.abort();
    nativeAbortRef.current = null;
    clearTimersAndListeners();
    const stream = streamRef.current;
    streamRef.current = null;
    stopStreamTracks(stream);
    detachVideoStream(videoRef.current);
  }, [clearTimersAndListeners]);

  const stopCameraForSession = useCallback((expectedSessionId: number) => {
    if (scanSessionRef.current === expectedSessionId) {
      stopCamera();
    }
  }, [stopCamera]);

  const handleDecodedString = useCallback((raw: string, fromLiveCamera: boolean): boolean => {
    const trimmed = raw.trim();
    if (!trimmed) return false;
    if (onProximityPairScannedRef.current) {
      const pairPayload = parseProximityPairScan(trimmed);
      if (pairPayload) {
        stopCamera();
        setError(null);
        onProximityPairScannedRef.current(pairPayload, trimmed);
        return true;
      }
    }
    const validation = validateQrAuthScan(trimmed, expectedOriginRef.current);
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
  }, [stopCamera]);

  // Phase 1: decide whether to launch iOS native AVFoundation scanner or WebView scanner.
  useEffect(() => {
    dialogInstanceRef.current += 1;
    setDecodingImage(false);
    if (!open) {
      permissionDeniedRef.current = false;
      nativeUnavailableRef.current = false;
      stopCamera();
      setLaunchPhase('idle');
      setCameraState('idle');
      setError(null);
      setManualValue('');
      return;
    }

    const dialogId = dialogInstanceRef.current;
    const nativeSessionId = ++scanSessionRef.current;
    lastInvalidRef.current = null;
    permissionDeniedRef.current = false;
    setError(null);
    setManualValue('');

    if (!isNativeQrScannerAvailable() || nativeUnavailableRef.current) {
      setLaunchPhase('web');
      return;
    }

    const abortController = new AbortController();
    nativeAbortRef.current = abortController;
    setLaunchPhase('native');
    setCameraState('idle');

    const runNative = async () => {
      const nativeRes = await scanNativeQr({
        title: tRef.current('qr_auth.scanner.title'),
        fallbackLabel: tRef.current('qr_auth.scanner.native_fallback'),
        cancelLabel: tRef.current('common.close'),
        torchLabel: tRef.current('qr_auth.scanner.native_torch'),
        hint: tRef.current('qr_auth.scanner.native_hint'),
        signal: abortController.signal,
      });
      if (
        abortController.signal.aborted
        || dialogInstanceRef.current !== dialogId
        || scanSessionRef.current !== nativeSessionId
      ) {
        return;
      }
      if (nativeAbortRef.current === abortController) {
        nativeAbortRef.current = null;
      }
      if (nativeRes.status === 'scanned') {
        if (!handleDecodedString(nativeRes.value, false)) {
          setLaunchPhase('ready');
          setCameraState('fallback');
        }
        return;
      }
      if (nativeRes.status === 'cancelled') {
        onCloseRef.current();
        return;
      }
      if (nativeRes.status === 'denied') {
        permissionDeniedRef.current = true;
        setLaunchPhase('ready');
        setCameraState('error');
        setError(tRef.current('qr_auth.scanner.camera_denied'));
        return;
      }
      if (nativeRes.status === 'fallback') {
        setLaunchPhase('ready');
        setCameraState('fallback');
        return;
      }
      nativeUnavailableRef.current = true;
      setLaunchPhase('web');
    };

    void runNative();
    return () => {
      abortController.abort();
      if (nativeAbortRef.current === abortController) {
        nativeAbortRef.current = null;
      }
    };
  }, [open, nativeAttemptNonce, handleDecodedString, stopCamera]);

  // Phase 2: start WebView camera once <video ref={videoRef}> is rendered in 'web' phase.
  useEffect(() => {
    if (!open || launchPhase !== 'web') return;

    const sessionId = ++scanSessionRef.current;
    permissionDeniedRef.current = false;

    const startWebCamera = async (useFallbackConstraints: boolean, canRetryOnStall: boolean) => {
      if (scanSessionRef.current !== sessionId) return;
      const mediaDevices = typeof navigator !== 'undefined' ? navigator.mediaDevices : undefined;
      if (!mediaDevices || typeof mediaDevices.getUserMedia !== 'function') {
        setCameraState('error');
        setError(tRef.current('qr_auth.scanner.camera_unavailable'));
        return;
      }

      setCameraState('starting');
      const detector = createBarcodeDetector();
      let stream: MediaStream;
      try {
        if (useFallbackConstraints) {
          stream = await mediaDevices.getUserMedia(FALLBACK_CAMERA_CONSTRAINTS);
        } else {
          try {
            stream = await mediaDevices.getUserMedia(PREFERRED_CAMERA_CONSTRAINTS);
          } catch (preferredErr: unknown) {
            if (!isOverconstrainedError(preferredErr) || scanSessionRef.current !== sessionId) {
              throw preferredErr;
            }
            stream = await mediaDevices.getUserMedia(FALLBACK_CAMERA_CONSTRAINTS);
          }
        }
      } catch (err: unknown) {
        if (scanSessionRef.current !== sessionId) return;
        const name = err instanceof Error ? err.name : '';
        if (name === 'NotAllowedError' || name === 'PermissionDeniedError') {
          permissionDeniedRef.current = true;
          setError(tRef.current('qr_auth.scanner.camera_denied'));
        } else {
          setError(tRef.current('qr_auth.scanner.camera_unavailable'));
        }
        setCameraState('error');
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
        prepareVideoElement(video);
        video.srcObject = stream;
        safePlayVideo(video);
      }

      if (scanSessionRef.current !== sessionId) {
        if (streamRef.current === stream) {
          streamRef.current = null;
        }
        stopStreamTracks(stream);
        detachVideoStream(videoRef.current, stream);
        return;
      }

      let activated = false;
      let frameIndex = 0;

      const handleTrackEnded = () => {
        if (scanSessionRef.current !== sessionId) return;
        clearTimersAndListeners();
        if (streamRef.current === stream) {
          streamRef.current = null;
        }
        stopStreamTracks(stream);
        detachVideoStream(videoRef.current, stream);
        setWebRetryNonce((n) => n + 1);
      };

      const cleanupCurrentBindings = () => {
        if (video) {
          video.removeEventListener('loadeddata', checkFirstFrame);
          video.removeEventListener('playing', checkFirstFrame);
          video.removeEventListener('canplay', checkFirstFrame);
        }
        for (const track of stream.getTracks()) {
          if (track.kind === 'video') {
            track.removeEventListener?.('ended', handleTrackEnded);
          }
        }
      };

      for (const track of stream.getTracks()) {
        if (track.kind === 'video') {
          track.addEventListener?.('ended', handleTrackEnded);
        }
      }

      sessionCleanupRef.current = cleanupCurrentBindings;

      const getOrCreateCanvas = () => {
        let canvas = canvasRef.current;
        if (!canvas) {
          canvas = document.createElement('canvas');
          canvasRef.current = canvas;
        }
        return canvas;
      };

      const tick = async () => {
        if (scanSessionRef.current !== sessionId) return;
        try {
          const el = videoRef.current;
          if (hasVideoFrame(el) && el) {
            const raw = await decodeLiveVideoFrame(el, getOrCreateCanvas, detector, frameIndex);
            frameIndex += 1;
            if (scanSessionRef.current !== sessionId) return;
            if (raw && handleDecodedString(raw, true)) {
              return;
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

      const activateOnFirstFrame = () => {
        if (activated || scanSessionRef.current !== sessionId) return;
        activated = true;
        if (firstFramePollRef.current !== null) {
          clearInterval(firstFramePollRef.current);
          firstFramePollRef.current = null;
        }
        if (playRetryTimerRef.current !== null) {
          clearTimeout(playRetryTimerRef.current);
          playRetryTimerRef.current = null;
        }
        if (streamRetryTimerRef.current !== null) {
          clearTimeout(streamRetryTimerRef.current);
          streamRetryTimerRef.current = null;
        }
        if (video) {
          video.removeEventListener('loadeddata', checkFirstFrame);
          video.removeEventListener('playing', checkFirstFrame);
          video.removeEventListener('canplay', checkFirstFrame);
        }
        setCameraState('active');
        void tick();
      };

      function checkFirstFrame() {
        if (activated || scanSessionRef.current !== sessionId) return;
        if (hasVideoFrame(videoRef.current)) {
          activateOnFirstFrame();
        }
      }

      if (hasVideoFrame(video)) {
        activateOnFirstFrame();
        return;
      }

      if (video) {
        video.addEventListener('loadeddata', checkFirstFrame);
        video.addEventListener('playing', checkFirstFrame);
        video.addEventListener('canplay', checkFirstFrame);
      }

      firstFramePollRef.current = setInterval(checkFirstFrame, FIRST_FRAME_POLL_MS);

      if (canRetryOnStall) {
        playRetryTimerRef.current = setTimeout(() => {
          if (activated || scanSessionRef.current !== sessionId) return;
          const el = videoRef.current;
          if (el) {
            prepareVideoElement(el);
            safePlayVideo(el);
          }
        }, FIRST_FRAME_PLAY_RETRY_MS);
      }

      const stallTimeoutMs = canRetryOnStall
        ? FIRST_FRAME_PLAY_RETRY_MS + FIRST_FRAME_STREAM_RETRY_MS
        : FIRST_FRAME_STREAM_RETRY_MS;
      streamRetryTimerRef.current = setTimeout(() => {
        if (activated || scanSessionRef.current !== sessionId) return;
        clearTimersAndListeners();
        if (streamRef.current === stream) {
          streamRef.current = null;
        }
        stopStreamTracks(stream);
        detachVideoStream(videoRef.current, stream);
        if (canRetryOnStall) {
          void startWebCamera(true, false);
        } else {
          setCameraState('error');
          setError(tRef.current('qr_auth.scanner.camera_unavailable'));
        }
      }, stallTimeoutMs);
    };

    void startWebCamera(false, true);

    return () => {
      stopCameraForSession(sessionId);
    };
  }, [open, launchPhase, webRetryNonce, clearTimersAndListeners, handleDecodedString, stopCameraForSession]);

  useEffect(() => {
    if (!open || launchPhase !== 'web' || typeof document === 'undefined') return;
    const onVisibilityChange = () => {
      if (document.visibilityState !== 'visible') return;
      if (permissionDeniedRef.current) return;
      pauseResumeCleanupRef.current?.();
      pauseResumeCleanupRef.current = null;
      const currentStream = streamRef.current;
      const video = videoRef.current;
      const needsImmediateRecovery = !currentStream
        || hasEndedVideoTrack(currentStream)
        || !hasVideoFrame(video);
      if (needsImmediateRecovery) {
        setWebRetryNonce((n) => n + 1);
        return;
      }
      if (video && video.paused === true) {
        const expectedSessionId = scanSessionRef.current;
        const readVideoTime = (el: HTMLVideoElement | null): number => (
          el && typeof el.currentTime === 'number' && Number.isFinite(el.currentTime) ? el.currentTime : 0
        );
        const beforeTime = readVideoTime(video);
        const hasRvfc = typeof video.requestVideoFrameCallback === 'function';
        let settled = false;
        let frameConfirmed = false;
        let rvfcId: number | undefined;
        let verifyTimer: ReturnType<typeof setTimeout> | null = null;

        const hasLiveResumedVideo = () => (
          !video.paused && !hasEndedVideoTrack(streamRef.current) && hasVideoFrame(video)
        );
        const hasTimeAdvanced = () => readVideoTime(video) > beforeTime;

        const cleanupPauseVerify = () => {
          if (verifyTimer !== null) {
            clearTimeout(verifyTimer);
            verifyTimer = null;
          }
          if (rvfcId !== undefined && typeof video.cancelVideoFrameCallback === 'function') {
            try {
              video.cancelVideoFrameCallback(rvfcId);
            } catch {
              // Ignore cancel errors on detached elements.
            }
            rvfcId = undefined;
          }
          video.removeEventListener('timeupdate', onProgress);
          if (pauseResumeCleanupRef.current === cleanupPauseVerify) {
            pauseResumeCleanupRef.current = null;
          }
        };

        const finishSuccess = () => {
          if (settled) return;
          settled = true;
          frameConfirmed = true;
          cleanupPauseVerify();
        };

        const triggerRestart = () => {
          if (settled || scanSessionRef.current !== expectedSessionId) return;
          settled = true;
          cleanupPauseVerify();
          setWebRetryNonce((n) => n + 1);
        };

        function onProgress() {
          if (settled || scanSessionRef.current !== expectedSessionId) return;
          if (!hasRvfc && hasTimeAdvanced() && hasLiveResumedVideo()) {
            finishSuccess();
          }
        }

        if (hasRvfc) {
          rvfcId = video.requestVideoFrameCallback(() => {
            if (settled || scanSessionRef.current !== expectedSessionId) return;
            finishSuccess();
          });
        } else {
          video.addEventListener('timeupdate', onProgress);
        }
        pauseResumeCleanupRef.current = cleanupPauseVerify;

        prepareVideoElement(video);
        try {
          void Promise.resolve(video.play?.())
            .then(() => {
              if (settled || scanSessionRef.current !== expectedSessionId) return;
              if (!hasRvfc && hasTimeAdvanced() && hasLiveResumedVideo()) {
                finishSuccess();
              }
            })
            .catch(() => {
              triggerRestart();
            });
        } catch {
          triggerRestart();
          return;
        }

        verifyTimer = setTimeout(() => {
          if (settled || scanSessionRef.current !== expectedSessionId) return;
          if ((frameConfirmed || (!hasRvfc && hasTimeAdvanced())) && hasLiveResumedVideo()) {
            finishSuccess();
          } else {
            triggerRestart();
          }
        }, PAUSE_RESUME_VERIFY_MS);
      }
    };
    document.addEventListener('visibilitychange', onVisibilityChange);
    return () => {
      pauseResumeCleanupRef.current?.();
      pauseResumeCleanupRef.current = null;
      document.removeEventListener('visibilitychange', onVisibilityChange);
    };
  }, [open, launchPhase]);

  useEffect(() => {
    if (!open) return;
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'Escape') {
        event.stopPropagation();
        stopCamera();
        onCloseRef.current();
      }
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [open, stopCamera]);

  if (!open || launchPhase === 'idle' || launchPhase === 'native') return null;

  const handleClose = () => {
    stopCamera();
    onCloseRef.current();
  };

  const handleRetryCamera = () => {
    stopCamera();
    setError(null);
    if (isNativeQrScannerAvailable() && !nativeUnavailableRef.current) {
      setNativeAttemptNonce((n) => n + 1);
    } else {
      setLaunchPhase('web');
      setWebRetryNonce((n) => n + 1);
    }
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
              <div class="qr-scanner-status-overlay" data-testid="qr-scanner-starting-overlay">
                {t('qr_auth.scanner.starting')}
              </div>
            )}
            {(cameraState === 'error' || cameraState === 'fallback') && (
              <div class="qr-scanner-status-overlay is-error" data-testid="qr-scanner-fallback-overlay">
                {t('qr_auth.scanner.camera_fallback_hint')}
              </div>
            )}
          </div>

          {error && (
            <div class="qr-scanner-error" role="alert" data-testid="qr-scanner-error">
              {error}
            </div>
          )}

          <div class="qr-scanner-actions">
            {(cameraState === 'error' || cameraState === 'fallback') && (
              <button
                type="button"
                class="btn btn-secondary"
                data-testid="qr-scanner-retry-btn"
                onClick={handleRetryCamera}
              >
                {t('qr_auth.scanner.retry_camera')}
              </button>
            )}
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
