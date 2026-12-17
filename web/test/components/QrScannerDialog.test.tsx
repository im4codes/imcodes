/**
 * @vitest-environment jsdom
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { h } from 'preact';
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/preact';

const { jsQrMock, nativeScannerMock } = vi.hoisted(() => ({
  jsQrMock: vi.fn(),
  nativeScannerMock: {
    isSupported: vi.fn(),
    scan: vi.fn(),
    cancel: vi.fn(async () => undefined),
  },
}));

vi.mock('react-i18next', () => ({
  useTranslation: () => ({ t: (key: string) => key }),
}));

vi.mock('jsqr', () => ({
  default: (...args: unknown[]) => jsQrMock(...args),
}));

vi.mock('@capacitor/core', async (importOriginal) => {
  const actual = await importOriginal<Record<string, unknown>>();
  return {
    ...actual,
    registerPlugin: vi.fn(() => nativeScannerMock),
  };
});

import { QrScannerDialog } from '../../src/components/QrScannerDialog.js';

function createFakeStream() {
  const listeners = new Map<string, Set<() => void>>();
  const track1 = {
    stop: vi.fn(),
    kind: 'video',
    readyState: 'live',
    addEventListener: vi.fn((event: string, cb: () => void) => {
      if (!listeners.has(event)) listeners.set(event, new Set());
      listeners.get(event)!.add(cb);
    }),
    removeEventListener: vi.fn((event: string, cb: () => void) => {
      listeners.get(event)?.delete(cb);
    }),
    emit: (event: string) => {
      for (const cb of listeners.get(event) ?? []) cb();
    },
  };
  const track2 = { stop: vi.fn(), kind: 'audio', readyState: 'live' };
  return {
    stream: {
      getTracks: () => [track1, track2],
      getVideoTracks: () => [track1],
    } as unknown as MediaStream,
    tracks: [track1, track2],
    videoTrack: track1,
  };
}

describe('QrScannerDialog', () => {
  const originalMediaDevices = navigator.mediaDevices;
  const originalCreateImageBitmap = globalThis.createImageBitmap;
  const originalGetContext = HTMLCanvasElement.prototype.getContext;
  const originalBarcodeDetector = (globalThis as unknown as { BarcodeDetector?: unknown }).BarcodeDetector;
  const originalCapacitor = (globalThis as unknown as { Capacitor?: unknown }).Capacitor;

  beforeEach(() => {
    vi.clearAllMocks();
    delete (globalThis as unknown as { BarcodeDetector?: unknown }).BarcodeDetector;
    delete (globalThis as unknown as { Capacitor?: unknown }).Capacitor;
    HTMLCanvasElement.prototype.getContext = vi.fn(() => ({
      drawImage: vi.fn(),
      getImageData: vi.fn(() => ({ data: new Uint8ClampedArray(16), width: 2, height: 2 })),
    })) as unknown as typeof HTMLCanvasElement.prototype.getContext;
  });

  afterEach(() => {
    vi.useRealTimers();
    cleanup();
    Object.defineProperty(navigator, 'mediaDevices', {
      configurable: true,
      writable: true,
      value: originalMediaDevices,
    });
    if (originalCreateImageBitmap) {
      globalThis.createImageBitmap = originalCreateImageBitmap;
    } else {
      delete (globalThis as unknown as { createImageBitmap?: unknown }).createImageBitmap;
    }
    HTMLCanvasElement.prototype.getContext = originalGetContext;
    if (originalBarcodeDetector !== undefined) {
      (globalThis as unknown as { BarcodeDetector?: unknown }).BarcodeDetector = originalBarcodeDetector;
    } else {
      delete (globalThis as unknown as { BarcodeDetector?: unknown }).BarcodeDetector;
    }
    if (originalCapacitor !== undefined) {
      (globalThis as unknown as { Capacitor?: unknown }).Capacitor = originalCapacitor;
    } else {
      delete (globalThis as unknown as { Capacitor?: unknown }).Capacitor;
    }
  });

  it('accepts valid imcodes://qr-auth and matching-origin HTTPS payloads and rejects phishing URLs', async () => {
    Object.defineProperty(navigator, 'mediaDevices', { configurable: true, value: undefined });
    const onScanned = vi.fn();

    render(
      <QrScannerDialog
        open
        expectedOrigin="https://app.im.codes"
        onClose={vi.fn()}
        onScanned={onScanned}
      />,
    );

    await waitFor(() => expect(screen.getByTestId('qr-scanner-manual-input')).toBeTruthy());
    const input = screen.getByTestId('qr-scanner-manual-input');
    const submit = screen.getByTestId('qr-scanner-manual-submit');

    // External phishing domain with valid-looking parameters must be rejected
    fireEvent.input(input, {
      target: { value: 'https://evil.example/qr-auth?s=0123456789abcdef0123456789abcdef&t=AbCdEfGhIjKlMnOpQrStUvWx' },
    });
    fireEvent.click(submit);
    expect(screen.getByTestId('qr-scanner-error').textContent).toBe('qr_auth.scanner.wrong_origin');
    expect(onScanned).not.toHaveBeenCalled();

    // Non-qr-auth external URL rejected
    fireEvent.input(input, { target: { value: 'https://evil.example/login' } });
    fireEvent.click(submit);
    expect(screen.getByTestId('qr-scanner-error').textContent).toBe('qr_auth.scanner.invalid_qr');
    expect(onScanned).not.toHaveBeenCalled();

    // Embedded credentials or hash rejected
    fireEvent.input(input, {
      target: { value: 'https://user:pass@app.im.codes/qr-auth?s=0123456789abcdef0123456789abcdef&t=AbCdEfGhIjKlMnOpQrStUvWx' },
    });
    fireEvent.click(submit);
    expect(screen.getByTestId('qr-scanner-error').textContent).toBe('qr_auth.scanner.invalid_qr');
    expect(onScanned).not.toHaveBeenCalled();

    // Valid deep link accepted
    const deepLink = 'imcodes://qr-auth?s=0123456789abcdef0123456789abcdef&t=AbCdEfGhIjKlMnOpQrStUvWx';
    fireEvent.input(input, { target: { value: deepLink } });
    fireEvent.click(submit);
    expect(onScanned).toHaveBeenCalledWith(
      { sessionId: '0123456789abcdef0123456789abcdef', qrSecret: 'AbCdEfGhIjKlMnOpQrStUvWx' },
      deepLink,
    );

    // Valid matching-origin HTTPS link accepted
    const httpsLink = 'https://app.im.codes/qr-auth?s=fedcba9876543210fedcba9876543210&t=ZyXwVuTsRqPoNmLkJiHgFeDc';
    fireEvent.input(input, { target: { value: httpsLink } });
    fireEvent.click(submit);
    expect(onScanned).toHaveBeenCalledWith(
      {
        sessionId: 'fedcba9876543210fedcba9876543210',
        qrSecret: 'ZyXwVuTsRqPoNmLkJiHgFeDc',
        origin: 'https://app.im.codes',
      },
      httpsLink,
    );
  });

  it('decodes live camera stream via jsQR and stops all MediaStreamTracks on scan success and unmount', async () => {
    const fake = createFakeStream();
    const getUserMedia = vi.fn(async () => fake.stream);
    Object.defineProperty(navigator, 'mediaDevices', {
      configurable: true,
      value: { getUserMedia },
    });
    jsQrMock.mockReturnValue({
      data: 'imcodes://qr-auth?s=0123456789abcdef0123456789abcdef&t=AbCdEfGhIjKlMnOpQrStUvWx',
    });

    const onScanned = vi.fn();
    const view = render(
      <QrScannerDialog
        open
        expectedOrigin="https://app.im.codes"
        onClose={vi.fn()}
        onScanned={onScanned}
      />,
    );

    await waitFor(() => expect(getUserMedia).toHaveBeenCalledTimes(1));
    const video = screen.getByTestId('qr-scanner-video') as HTMLVideoElement;
    Object.defineProperty(video, 'readyState', { configurable: true, value: 4 });
    Object.defineProperty(video, 'videoWidth', { configurable: true, value: 640 });
    Object.defineProperty(video, 'videoHeight', { configurable: true, value: 480 });

    await waitFor(() => expect(onScanned).toHaveBeenCalledTimes(1));
    for (const track of fake.tracks) {
      expect(track.stop).toHaveBeenCalledTimes(1);
    }
    expect(video.srcObject).toBeNull();

    view.unmount();
  });

  it('stops all MediaStreamTracks on close and when getUserMedia resolves after unmount', async () => {
    const fakeClose = createFakeStream();
    const getUserMediaClose = vi.fn(async () => fakeClose.stream);
    Object.defineProperty(navigator, 'mediaDevices', {
      configurable: true,
      value: { getUserMedia: getUserMediaClose },
    });

    const onClose = vi.fn();
    const view1 = render(
      <QrScannerDialog open expectedOrigin="https://app.im.codes" onClose={onClose} onScanned={vi.fn()} />,
    );
    await waitFor(() => expect(getUserMediaClose).toHaveBeenCalledTimes(1));
    fireEvent.click(screen.getByTestId('qr-scanner-close'));
    expect(onClose).toHaveBeenCalledTimes(1);
    for (const track of fakeClose.tracks) {
      expect(track.stop).toHaveBeenCalledTimes(1);
    }
    view1.unmount();

    // Race: getUserMedia resolves AFTER unmount -> tracks must still be stopped immediately
    let resolveDelayed!: (stream: MediaStream) => void;
    const delayed = createFakeStream();
    Object.defineProperty(navigator, 'mediaDevices', {
      configurable: true,
      value: {
        getUserMedia: vi.fn(() => new Promise<MediaStream>((resolve) => {
          resolveDelayed = resolve;
        })),
      },
    });
    const view2 = render(
      <QrScannerDialog open expectedOrigin="https://app.im.codes" onClose={vi.fn()} onScanned={vi.fn()} />,
    );
    view2.unmount();
    resolveDelayed(delayed.stream);
    await waitFor(() => {
      for (const track of delayed.tracks) {
        expect(track.stop).toHaveBeenCalledTimes(1);
      }
    });
  });

  it('decodes QR payload from image upload fallback and handles camera permission denial', async () => {
    Object.defineProperty(navigator, 'mediaDevices', {
      configurable: true,
      value: {
        getUserMedia: vi.fn(async () => {
          const err = new Error('denied');
          err.name = 'NotAllowedError';
          throw err;
        }),
      },
    });
    const closeBitmap = vi.fn();
    globalThis.createImageBitmap = vi.fn(async () => ({
      width: 400,
      height: 400,
      close: closeBitmap,
    })) as unknown as typeof createImageBitmap;
    jsQrMock.mockReturnValueOnce({
      data: 'https://app.im.codes/qr-auth?s=0123456789abcdef0123456789abcdef&t=AbCdEfGhIjKlMnOpQrStUvWx',
    });

    const onScanned = vi.fn();
    render(
      <QrScannerDialog open expectedOrigin="https://app.im.codes" onClose={vi.fn()} onScanned={onScanned} />,
    );

    await waitFor(() => expect(screen.getByTestId('qr-scanner-error').textContent).toBe('qr_auth.scanner.camera_denied'));
    const fileInput = screen.getByTestId('qr-scanner-file-input') as HTMLInputElement;
    const file = new File(['png-bytes'], 'qr.png', { type: 'image/png' });
    Object.defineProperty(fileInput, 'files', { configurable: true, writable: true, value: [file] });
    fileInput.dispatchEvent(new Event('change', { bubbles: true }));

    await waitFor(() => expect(globalThis.createImageBitmap).toHaveBeenCalledTimes(1));
    await waitFor(() => expect(onScanned).toHaveBeenCalledTimes(1));
    expect(closeBitmap).toHaveBeenCalledTimes(1);
    expect(onScanned).toHaveBeenCalledWith(
      {
        sessionId: '0123456789abcdef0123456789abcdef',
        qrSecret: 'AbCdEfGhIjKlMnOpQrStUvWx',
        origin: 'https://app.im.codes',
      },
      'https://app.im.codes/qr-auth?s=0123456789abcdef0123456789abcdef&t=AbCdEfGhIjKlMnOpQrStUvWx',
    );
  });

  it('stops active camera stream, surfaces error, and preserves manual/upload fallback when canvas drawImage/getImageData throws', async () => {
    const fake = createFakeStream();
    const getUserMedia = vi.fn(async () => fake.stream);
    Object.defineProperty(navigator, 'mediaDevices', {
      configurable: true,
      value: { getUserMedia },
    });
    const drawImage = vi.fn(() => {
      throw new DOMException('canvas read blocked', 'SecurityError');
    });
    HTMLCanvasElement.prototype.getContext = vi.fn(() => ({
      drawImage,
      getImageData: vi.fn(),
    })) as unknown as typeof HTMLCanvasElement.prototype.getContext;

    const onScanned = vi.fn();
    render(
      <QrScannerDialog open expectedOrigin="https://app.im.codes" onClose={vi.fn()} onScanned={onScanned} />,
    );

    await waitFor(() => expect(getUserMedia).toHaveBeenCalledTimes(1));
    const video = screen.getByTestId('qr-scanner-video') as HTMLVideoElement;
    Object.defineProperty(video, 'readyState', { configurable: true, value: 4 });
    Object.defineProperty(video, 'videoWidth', { configurable: true, value: 640 });
    Object.defineProperty(video, 'videoHeight', { configurable: true, value: 480 });

    await waitFor(() => expect(screen.getByTestId('qr-scanner-error').textContent).toBe('qr_auth.scanner.camera_unavailable'));
    for (const track of fake.tracks) {
      expect(track.stop).toHaveBeenCalledTimes(1);
    }
    expect(video.srcObject).toBeNull();
    expect(screen.getByTestId('qr-scanner-upload-btn')).toBeTruthy();

    // Manual entry remains functional after live scan error
    const validLink = 'https://app.im.codes/qr-auth?s=0123456789abcdef0123456789abcdef&t=AbCdEfGhIjKlMnOpQrStUvWx';
    fireEvent.input(screen.getByTestId('qr-scanner-manual-input'), { target: { value: validLink } });
    fireEvent.click(screen.getByTestId('qr-scanner-manual-submit'));
    expect(onScanned).toHaveBeenCalledWith(
      {
        sessionId: '0123456789abcdef0123456789abcdef',
        qrSecret: 'AbCdEfGhIjKlMnOpQrStUvWx',
        origin: 'https://app.im.codes',
      },
      validLink,
    );
  });

  it('ignores stale video.play() resolution after close and reopen so the active stream continues scanning', async () => {
    const stream1 = createFakeStream();
    const stream2 = createFakeStream();
    let resolvePlay1!: () => void;
    const playMock = vi.fn()
      .mockImplementationOnce(() => new Promise<void>((resolve) => {
        resolvePlay1 = resolve;
      }))
      .mockResolvedValueOnce(undefined);

    const getUserMedia = vi.fn()
      .mockResolvedValueOnce(stream1.stream)
      .mockResolvedValueOnce(stream2.stream);
    Object.defineProperty(navigator, 'mediaDevices', {
      configurable: true,
      value: { getUserMedia },
    });

    const originalPlay = HTMLMediaElement.prototype.play;
    HTMLMediaElement.prototype.play = playMock as unknown as typeof HTMLMediaElement.prototype.play;
    jsQrMock.mockReturnValue(null);

    try {
      const onScanned = vi.fn();
      const view = render(
        <QrScannerDialog open expectedOrigin="https://app.im.codes" onClose={vi.fn()} onScanned={onScanned} />,
      );

      await waitFor(() => expect(getUserMedia).toHaveBeenCalledTimes(1));
      await waitFor(() => expect(typeof resolvePlay1).toBe('function'));

      // Close and reopen while session 1 video.play() is still pending
      view.rerender(<QrScannerDialog open={false} expectedOrigin="https://app.im.codes" onClose={vi.fn()} onScanned={onScanned} />);
      for (const track of stream1.tracks) {
        expect(track.stop).toHaveBeenCalledTimes(1);
      }

      view.rerender(<QrScannerDialog open expectedOrigin="https://app.im.codes" onClose={vi.fn()} onScanned={onScanned} />);
      await waitFor(() => expect(getUserMedia).toHaveBeenCalledTimes(2));

      const video = screen.getByTestId('qr-scanner-video') as HTMLVideoElement;
      await waitFor(() => expect(video.srcObject).toBe(stream2.stream));

      // Now stale session 1 video.play() resolves -> MUST NOT stop session 2 stream!
      resolvePlay1();
      await Promise.resolve();
      await Promise.resolve();

      for (const track of stream2.tracks) {
        expect(track.stop).not.toHaveBeenCalled();
      }
      expect(video.srcObject).toBe(stream2.stream);

      // Verify session 2 stream can still decode a QR code and then stops cleanly
      jsQrMock.mockReturnValue({
        data: 'imcodes://qr-auth?s=fedcba9876543210fedcba9876543210&t=ZyXwVuTsRqPoNmLkJiHgFeDc',
      });
      Object.defineProperty(video, 'readyState', { configurable: true, value: 4 });
      Object.defineProperty(video, 'videoWidth', { configurable: true, value: 640 });
      Object.defineProperty(video, 'videoHeight', { configurable: true, value: 480 });

      await waitFor(() => expect(onScanned).toHaveBeenCalledTimes(1));
      for (const track of stream2.tracks) {
        expect(track.stop).toHaveBeenCalledTimes(1);
      }
      view.unmount();
    } finally {
      HTMLMediaElement.prototype.play = originalPlay;
    }
  });

  it('requests 720p/24-30fps stream with OverconstrainedError fallback, enforces inline video attributes, and waits for real first frame before leaving starting', async () => {
    const fake = createFakeStream();
    const getUserMedia = vi.fn()
      .mockRejectedValueOnce(Object.assign(new Error('overconstrained'), { name: 'OverconstrainedError' }))
      .mockResolvedValueOnce(fake.stream);
    Object.defineProperty(navigator, 'mediaDevices', {
      configurable: true,
      value: { getUserMedia },
    });
    jsQrMock.mockReturnValue(null);

    render(
      <QrScannerDialog open expectedOrigin="https://app.im.codes" onClose={vi.fn()} onScanned={vi.fn()} />,
    );

    await waitFor(() => expect(getUserMedia).toHaveBeenCalledTimes(2));
    expect(getUserMedia).toHaveBeenNthCalledWith(1, {
      video: {
        facingMode: { ideal: 'environment' },
        width: { ideal: 1280 },
        height: { ideal: 720 },
        frameRate: { ideal: 24, max: 30 },
      },
      audio: false,
    });
    expect(getUserMedia).toHaveBeenNthCalledWith(2, {
      video: { facingMode: { ideal: 'environment' } },
      audio: false,
    });

    const video = screen.getByTestId('qr-scanner-video') as HTMLVideoElement;
    await waitFor(() => expect(video.srcObject).toBe(fake.stream));
    expect(video.muted).toBe(true);
    expect(video.defaultMuted).toBe(true);
    expect(video.playsInline).toBe(true);
    expect(video.getAttribute('playsinline')).toBe('');
    expect(video.getAttribute('webkit-playsinline')).toBe('');
    expect(video.getAttribute('muted')).toBe('');

    // No frame yet -> stays in 'starting' overlay and never invokes jsQR prematurely
    expect(screen.getByTestId('qr-scanner-starting-overlay')).toBeTruthy();
    expect(jsQrMock).not.toHaveBeenCalled();

    // Real first frame arrives -> transitions to 'active' and removes starting overlay
    Object.defineProperty(video, 'readyState', { configurable: true, value: 2 });
    Object.defineProperty(video, 'videoWidth', { configurable: true, value: 1280 });
    Object.defineProperty(video, 'videoHeight', { configurable: true, value: 720 });
    video.dispatchEvent(new Event('loadeddata'));

    await waitFor(() => expect(screen.queryByTestId('qr-scanner-starting-overlay')).toBeNull());
    await waitFor(() => expect(jsQrMock).toHaveBeenCalled());
  });

  it('self-heals black screen on first-frame timeout (play retry -> stream fallback re-pull -> error + retry button recovery)', async () => {
    vi.useFakeTimers();
    const stream1 = createFakeStream();
    const stream2 = createFakeStream();
    const stream3 = createFakeStream();
    const playMock = vi.fn(async () => undefined);
    const originalPlay = HTMLMediaElement.prototype.play;
    HTMLMediaElement.prototype.play = playMock as unknown as typeof HTMLMediaElement.prototype.play;

    const getUserMedia = vi.fn()
      .mockResolvedValueOnce(stream1.stream)
      .mockResolvedValueOnce(stream2.stream)
      .mockResolvedValueOnce(stream3.stream);
    Object.defineProperty(navigator, 'mediaDevices', {
      configurable: true,
      value: { getUserMedia },
    });
    jsQrMock.mockReturnValue({
      data: 'imcodes://qr-auth?s=0123456789abcdef0123456789abcdef&t=AbCdEfGhIjKlMnOpQrStUvWx',
    });

    try {
      const onScanned = vi.fn();
      render(
        <QrScannerDialog open expectedOrigin="https://app.im.codes" onClose={vi.fn()} onScanned={onScanned} />,
      );

      await vi.advanceTimersByTimeAsync(10);
      expect(getUserMedia).toHaveBeenCalledTimes(1);
      expect(playMock).toHaveBeenCalledTimes(1);
      expect(screen.getByTestId('qr-scanner-starting-overlay')).toBeTruthy();

      // 1500ms with no first frame -> automatic play() retry
      await vi.advanceTimersByTimeAsync(1500);
      expect(playMock).toHaveBeenCalledTimes(2);
      expect(getUserMedia).toHaveBeenCalledTimes(1);

      // +1800ms still no frame -> releases stream1 and re-pulls camera with fallback constraints
      await vi.advanceTimersByTimeAsync(1800);
      for (const track of stream1.tracks) {
        expect(track.stop).toHaveBeenCalledTimes(1);
      }
      expect(getUserMedia).toHaveBeenCalledTimes(2);
      expect(getUserMedia).toHaveBeenNthCalledWith(2, {
        video: { facingMode: { ideal: 'environment' } },
        audio: false,
      });

      // +1800ms fallback stream also stalls -> stops stream2, enters error state with Retry button
      await vi.advanceTimersByTimeAsync(1800);
      for (const track of stream2.tracks) {
        expect(track.stop).toHaveBeenCalledTimes(1);
      }
      expect(screen.getByTestId('qr-scanner-error').textContent).toBe('qr_auth.scanner.camera_unavailable');
      const retryBtn = screen.getByTestId('qr-scanner-retry-btn');

      // User clicks Retry camera -> starts stream3 and decodes once frame arrives
      fireEvent.click(retryBtn);
      await vi.advanceTimersByTimeAsync(10);
      expect(getUserMedia).toHaveBeenCalledTimes(3);

      const video = screen.getByTestId('qr-scanner-video') as HTMLVideoElement;
      Object.defineProperty(video, 'readyState', { configurable: true, value: 4 });
      Object.defineProperty(video, 'videoWidth', { configurable: true, value: 1280 });
      Object.defineProperty(video, 'videoHeight', { configurable: true, value: 720 });
      video.dispatchEvent(new Event('playing'));
      await vi.advanceTimersByTimeAsync(10);

      expect(onScanned).toHaveBeenCalledTimes(1);
      for (const track of stream3.tracks) {
        expect(track.stop).toHaveBeenCalledTimes(1);
      }
    } finally {
      HTMLMediaElement.prototype.play = originalPlay;
    }
  });

  it('crops center 70% square clamped to 640px and alternates jsQR dontInvert/attemptBoth at 200ms cadence', async () => {
    vi.useFakeTimers();
    const fake = createFakeStream();
    Object.defineProperty(navigator, 'mediaDevices', {
      configurable: true,
      value: { getUserMedia: vi.fn(async () => fake.stream) },
    });
    const drawImage = vi.fn();
    const getImageData = vi.fn((_x: number, _y: number, w: number, h: number) => ({
      data: new Uint8ClampedArray(w * h * 4),
      width: w,
      height: h,
    }));
    HTMLCanvasElement.prototype.getContext = vi.fn(() => ({
      drawImage,
      getImageData,
    })) as unknown as typeof HTMLCanvasElement.prototype.getContext;
    jsQrMock.mockReturnValue(null);

    render(
      <QrScannerDialog open expectedOrigin="https://app.im.codes" onClose={vi.fn()} onScanned={vi.fn()} />,
    );

    await vi.advanceTimersByTimeAsync(10);
    const video = screen.getByTestId('qr-scanner-video') as HTMLVideoElement;
    Object.defineProperty(video, 'readyState', { configurable: true, value: 4 });
    Object.defineProperty(video, 'videoWidth', { configurable: true, value: 1920 });
    Object.defineProperty(video, 'videoHeight', { configurable: true, value: 1080 });
    video.dispatchEvent(new Event('loadeddata'));

    // Frame 0 (immediate upon first frame), then 200ms, 400ms, 600ms
    await vi.advanceTimersByTimeAsync(620);
    expect(drawImage).toHaveBeenCalledWith(video, 582, 162, 756, 756, 0, 0, 640, 640);
    expect(jsQrMock).toHaveBeenCalledTimes(4);
    expect(jsQrMock.mock.calls[0]?.[3]).toEqual({ inversionAttempts: 'dontInvert' });
    expect(jsQrMock.mock.calls[1]?.[3]).toEqual({ inversionAttempts: 'dontInvert' });
    expect(jsQrMock.mock.calls[2]?.[3]).toEqual({ inversionAttempts: 'dontInvert' });
    expect(jsQrMock.mock.calls[3]?.[3]).toEqual({ inversionAttempts: 'attemptBoth' });
  });

  it('recovers automatically when live video track ends unexpectedly', async () => {
    const stream1 = createFakeStream();
    const stream2 = createFakeStream();
    const getUserMedia = vi.fn()
      .mockResolvedValueOnce(stream1.stream)
      .mockResolvedValueOnce(stream2.stream);
    Object.defineProperty(navigator, 'mediaDevices', {
      configurable: true,
      value: { getUserMedia },
    });

    render(
      <QrScannerDialog open expectedOrigin="https://app.im.codes" onClose={vi.fn()} onScanned={vi.fn()} />,
    );
    await waitFor(() => expect(getUserMedia).toHaveBeenCalledTimes(1));

    const video = screen.getByTestId('qr-scanner-video') as HTMLVideoElement;
    await waitFor(() => expect(video.srcObject).toBe(stream1.stream));

    stream1.videoTrack.readyState = 'ended';
    stream1.videoTrack.emit('ended');

    await waitFor(() => expect(getUserMedia).toHaveBeenCalledTimes(2));
    await waitFor(() => expect(video.srcObject).toBe(stream2.stream));
    for (const track of stream1.tracks) {
      expect(track.stop).toHaveBeenCalledTimes(1);
    }
  });

  it('uses NativeQrScanner on supported iOS native shells and handles scanned/cancelled/denied/fallback/unavailable gracefully', async () => {
    (globalThis as unknown as { Capacitor?: unknown }).Capacitor = {
      isNativePlatform: () => true,
      getPlatform: () => 'ios',
      isPluginAvailable: (name: string) => name === 'NativeQrScanner',
    };
    const getUserMedia = vi.fn();
    Object.defineProperty(navigator, 'mediaDevices', {
      configurable: true,
      value: { getUserMedia },
    });

    // 1. Native hardware scan succeeds immediately without starting WebView getUserMedia
    nativeScannerMock.isSupported.mockResolvedValue({ supported: true });
    nativeScannerMock.scan.mockResolvedValueOnce({
      status: 'scanned',
      value: 'imcodes://qr-auth?s=0123456789abcdef0123456789abcdef&t=AbCdEfGhIjKlMnOpQrStUvWx',
    });
    const onScanned1 = vi.fn();
    const view1 = render(
      <QrScannerDialog open expectedOrigin="https://app.im.codes" onClose={vi.fn()} onScanned={onScanned1} />,
    );
    await waitFor(() => expect(onScanned1).toHaveBeenCalledTimes(1));
    expect(getUserMedia).not.toHaveBeenCalled();
    view1.unmount();

    // 2. Native cancelled closes dialog cleanly
    nativeScannerMock.scan.mockResolvedValueOnce({ status: 'cancelled' });
    const onClose2 = vi.fn();
    const view2 = render(
      <QrScannerDialog open expectedOrigin="https://app.im.codes" onClose={onClose2} onScanned={vi.fn()} />,
    );
    await waitFor(() => expect(onClose2).toHaveBeenCalledTimes(1));
    expect(getUserMedia).not.toHaveBeenCalled();
    view2.unmount();

    // 3. Native denied surfaces permission error + photo/manual fallback without opening WebView camera
    nativeScannerMock.scan.mockResolvedValueOnce({ status: 'denied' });
    const view3 = render(
      <QrScannerDialog open expectedOrigin="https://app.im.codes" onClose={vi.fn()} onScanned={vi.fn()} />,
    );
    await waitFor(() => expect(screen.getByTestId('qr-scanner-error').textContent).toBe('qr_auth.scanner.camera_denied'));
    expect(screen.getByTestId('qr-scanner-upload-btn')).toBeTruthy();
    expect(getUserMedia).not.toHaveBeenCalled();
    view3.unmount();

    // 4. Native fallback button stays in WebView photo/manual sheet (no duplicate WebView camera start) and Retry re-opens native
    nativeScannerMock.scan
      .mockResolvedValueOnce({ status: 'fallback' })
      .mockResolvedValueOnce({ status: 'cancelled' });
    const onClose4 = vi.fn();
    const view4 = render(
      <QrScannerDialog open expectedOrigin="https://app.im.codes" onClose={onClose4} onScanned={vi.fn()} />,
    );
    await waitFor(() => expect(screen.getByTestId('qr-scanner-fallback-overlay')).toBeTruthy());
    expect(getUserMedia).not.toHaveBeenCalled();
    fireEvent.click(screen.getByTestId('qr-scanner-retry-btn'));
    await waitFor(() => expect(onClose4).toHaveBeenCalledTimes(1));
    view4.unmount();

    // 5. Mac / camera-less iOS host (isSupported=false) seamlessly falls back to WebView getUserMedia
    nativeScannerMock.isSupported.mockResolvedValueOnce({ supported: false });
    const fakeWeb = createFakeStream();
    getUserMedia.mockResolvedValueOnce(fakeWeb.stream);
    const view5 = render(
      <QrScannerDialog open expectedOrigin="https://app.im.codes" onClose={vi.fn()} onScanned={vi.fn()} />,
    );
    await waitFor(() => expect(getUserMedia).toHaveBeenCalledTimes(1));
    view5.unmount();

    // 6. Legacy iOS shell without NativeQrScanner plugin skips native bridge cleanly
    (globalThis as unknown as { Capacitor?: unknown }).Capacitor = {
      isNativePlatform: () => true,
      getPlatform: () => 'ios',
      isPluginAvailable: () => false,
    };
    nativeScannerMock.isSupported.mockClear();
    const fakeLegacy = createFakeStream();
    getUserMedia.mockResolvedValueOnce(fakeLegacy.stream);
    const view6 = render(
      <QrScannerDialog open expectedOrigin="https://app.im.codes" onClose={vi.fn()} onScanned={vi.fn()} />,
    );
    await waitFor(() => expect(getUserMedia).toHaveBeenCalledTimes(2));
    expect(nativeScannerMock.isSupported).not.toHaveBeenCalled();
    view6.unmount();
  });

  it('cancels pending native probe/scan by requestId on close, reopen, and unmount while ignoring late results', async () => {
    (globalThis as unknown as { Capacitor?: unknown }).Capacitor = {
      isNativePlatform: () => true,
      getPlatform: () => 'ios',
      isPluginAvailable: (name: string) => name === 'NativeQrScanner',
    };
    Object.defineProperty(navigator, 'mediaDevices', {
      configurable: true,
      value: { getUserMedia: vi.fn() },
    });

    // Subcase A: closing while isSupported() is pending prevents scan() from ever starting
    let resolveSupport!: (v: { supported: boolean }) => void;
    nativeScannerMock.isSupported.mockImplementationOnce(
      () => new Promise<{ supported: boolean }>((resolve) => { resolveSupport = resolve; }),
    );
    const viewA = render(
      <QrScannerDialog open expectedOrigin="https://app.im.codes" onClose={vi.fn()} onScanned={vi.fn()} />,
    );
    await waitFor(() => expect(nativeScannerMock.isSupported).toHaveBeenCalledTimes(1));
    viewA.rerender(<QrScannerDialog open={false} expectedOrigin="https://app.im.codes" onClose={vi.fn()} onScanned={vi.fn()} />);
    resolveSupport({ supported: true });
    await Promise.resolve();
    await Promise.resolve();
    expect(nativeScannerMock.scan).not.toHaveBeenCalled();
    viewA.unmount();

    // Subcase B: close and fast reopen while scan() is pending cancels request1 and uses distinct request2
    nativeScannerMock.isSupported.mockResolvedValue({ supported: true });
    let resolveScan1!: (v: unknown) => void;
    let resolveScan2!: (v: unknown) => void;
    nativeScannerMock.scan
      .mockImplementationOnce(() => new Promise((resolve) => { resolveScan1 = resolve; }))
      .mockImplementationOnce(() => new Promise((resolve) => { resolveScan2 = resolve; }));

    const onScannedB = vi.fn();
    const viewB = render(
      <QrScannerDialog open expectedOrigin="https://app.im.codes" onClose={vi.fn()} onScanned={onScannedB} />,
    );
    await waitFor(() => expect(nativeScannerMock.scan).toHaveBeenCalledTimes(1));
    const req1 = (nativeScannerMock.scan.mock.calls[0]?.[0] as { requestId?: string })?.requestId;
    expect(typeof req1).toBe('string');

    viewB.rerender(<QrScannerDialog open={false} expectedOrigin="https://app.im.codes" onClose={vi.fn()} onScanned={onScannedB} />);
    await waitFor(() => expect(nativeScannerMock.cancel).toHaveBeenCalledWith({ requestId: req1 }));

    viewB.rerender(<QrScannerDialog open expectedOrigin="https://app.im.codes" onClose={vi.fn()} onScanned={onScannedB} />);
    await waitFor(() => expect(nativeScannerMock.scan).toHaveBeenCalledTimes(2));
    const req2 = (nativeScannerMock.scan.mock.calls[1]?.[0] as { requestId?: string })?.requestId;
    expect(typeof req2).toBe('string');
    expect(req2).not.toBe(req1);

    // Late resolution of req1 must be ignored; req2 result succeeds
    resolveScan1({
      status: 'scanned',
      value: 'imcodes://qr-auth?s=0123456789abcdef0123456789abcdef&t=AbCdEfGhIjKlMnOpQrStUvWx',
    });
    await Promise.resolve();
    expect(onScannedB).not.toHaveBeenCalled();

    resolveScan2({
      status: 'scanned',
      value: 'imcodes://qr-auth?s=fedcba9876543210fedcba9876543210&t=ZyXwVuTsRqPoNmLkJiHgFeDc',
    });
    await waitFor(() => expect(onScannedB).toHaveBeenCalledTimes(1));
    expect(onScannedB.mock.calls[0]?.[0]).toMatchObject({ sessionId: 'fedcba9876543210fedcba9876543210' });
    viewB.unmount();

    // Subcase B2: A starts closing (pending cancel) -> B starts immediately -> A's late callback arrives after B started
    let resolveCancelA!: () => void;
    nativeScannerMock.cancel.mockImplementationOnce(() => new Promise<void>((resolve) => { resolveCancelA = resolve; }));
    let resolveScanA!: (v: unknown) => void;
    let resolveScanB!: (v: unknown) => void;
    nativeScannerMock.scan
      .mockImplementationOnce(() => new Promise((resolve) => { resolveScanA = resolve; }))
      .mockImplementationOnce(() => new Promise((resolve) => { resolveScanB = resolve; }));
    const onScannedB2 = vi.fn();
    const viewB2 = render(
      <QrScannerDialog open expectedOrigin="https://app.im.codes" onClose={vi.fn()} onScanned={onScannedB2} />,
    );
    await waitFor(() => expect(nativeScannerMock.scan).toHaveBeenCalledTimes(3));
    const reqA = (nativeScannerMock.scan.mock.calls[2]?.[0] as { requestId?: string })?.requestId;
    viewB2.rerender(<QrScannerDialog open={false} expectedOrigin="https://app.im.codes" onClose={vi.fn()} onScanned={onScannedB2} />);
    await waitFor(() => expect(nativeScannerMock.cancel).toHaveBeenCalledWith({ requestId: reqA }));

    // Reopen B while A's cancel promise is still pending, then resolve A's scan late
    viewB2.rerender(<QrScannerDialog open expectedOrigin="https://app.im.codes" onClose={vi.fn()} onScanned={onScannedB2} />);
    await waitFor(() => expect(nativeScannerMock.scan).toHaveBeenCalledTimes(4));
    const reqB = (nativeScannerMock.scan.mock.calls[3]?.[0] as { requestId?: string })?.requestId;
    expect(reqB).not.toBe(reqA);

    resolveCancelA();
    resolveScanA({
      status: 'scanned',
      value: 'imcodes://qr-auth?s=0123456789abcdef0123456789abcdef&t=AbCdEfGhIjKlMnOpQrStUvWx',
    });
    await Promise.resolve();
    expect(onScannedB2).not.toHaveBeenCalled();

    resolveScanB({
      status: 'scanned',
      value: 'imcodes://qr-auth?s=abcdef0123456789abcdef0123456789&t=MnOpQrStUvWxYzAbCdEfGhIj',
    });
    await waitFor(() => expect(onScannedB2).toHaveBeenCalledTimes(1));
    expect(onScannedB2.mock.calls[0]?.[0]).toMatchObject({ sessionId: 'abcdef0123456789abcdef0123456789' });
    viewB2.unmount();

    // Subcase C: unmount while scan is active cancels its requestId and ignores late resolution
    nativeScannerMock.cancel.mockClear();
    let resolveScan3!: (v: unknown) => void;
    nativeScannerMock.scan.mockImplementationOnce(() => new Promise((resolve) => { resolveScan3 = resolve; }));
    const onScannedC = vi.fn();
    const viewC = render(
      <QrScannerDialog open expectedOrigin="https://app.im.codes" onClose={vi.fn()} onScanned={onScannedC} />,
    );
    await waitFor(() => expect(nativeScannerMock.scan).toHaveBeenCalledTimes(5));
    const req3 = (nativeScannerMock.scan.mock.calls[4]?.[0] as { requestId?: string })?.requestId;
    viewC.unmount();
    expect(nativeScannerMock.cancel).toHaveBeenCalledWith({ requestId: req3 });
    resolveScan3({
      status: 'scanned',
      value: 'imcodes://qr-auth?s=0123456789abcdef0123456789abcdef&t=AbCdEfGhIjKlMnOpQrStUvWx',
    });
    await Promise.resolve();
    expect(onScannedC).not.toHaveBeenCalled();
  });

  it('recovers paused video retaining stale frame on foreground return (re-pull on failed frame confirm, reuse on healthy resume)', async () => {
    vi.useFakeTimers();
    const stream1 = createFakeStream();
    const stream2 = createFakeStream();
    const getUserMedia = vi.fn()
      .mockResolvedValueOnce(stream1.stream)
      .mockResolvedValueOnce(stream2.stream);
    Object.defineProperty(navigator, 'mediaDevices', {
      configurable: true,
      value: { getUserMedia },
    });

    const originalPlay = HTMLMediaElement.prototype.play;
    const originalVisibility = Object.getOwnPropertyDescriptor(document, 'visibilityState');
    let paused = false;
    let nextRvfcCb: (() => void) | null = null;
    const playMock = vi.fn(async () => undefined);
    HTMLMediaElement.prototype.play = playMock as unknown as typeof HTMLMediaElement.prototype.play;
    jsQrMock.mockReturnValue(null);

    try {
      render(
        <QrScannerDialog open expectedOrigin="https://app.im.codes" onClose={vi.fn()} onScanned={vi.fn()} />,
      );
      await vi.advanceTimersByTimeAsync(10);
      expect(getUserMedia).toHaveBeenCalledTimes(1);

      const video = screen.getByTestId('qr-scanner-video') as HTMLVideoElement & {
        requestVideoFrameCallback?: (cb: () => void) => number;
        cancelVideoFrameCallback?: (id: number) => void;
      };
      Object.defineProperty(video, 'readyState', { configurable: true, value: 4 });
      Object.defineProperty(video, 'videoWidth', { configurable: true, value: 1280 });
      Object.defineProperty(video, 'videoHeight', { configurable: true, value: 720 });
      Object.defineProperty(video, 'paused', { configurable: true, get: () => paused });
      video.requestVideoFrameCallback = vi.fn((cb: () => void) => {
        nextRvfcCb = cb;
        return 1;
      });
      video.cancelVideoFrameCallback = vi.fn();
      video.dispatchEvent(new Event('loadeddata'));
      await vi.advanceTimersByTimeAsync(10);

      // Simulate returning to foreground while track is still 'live' and dimensions stay non-zero,
      // yet video is paused retaining stale frame and play() fails to deliver any new video frame.
      paused = true;
      Object.defineProperty(document, 'visibilityState', { configurable: true, value: 'visible' });
      playMock.mockClear();
      document.dispatchEvent(new Event('visibilitychange'));
      await vi.advanceTimersByTimeAsync(10);
      expect(playMock).toHaveBeenCalledTimes(1);
      expect(getUserMedia).toHaveBeenCalledTimes(1);

      // After bounded verification window (600ms) with no new frame -> stops stream1 and re-pulls stream2
      await vi.advanceTimersByTimeAsync(620);
      for (const track of stream1.tracks) {
        expect(track.stop).toHaveBeenCalledTimes(1);
      }
      expect(getUserMedia).toHaveBeenCalledTimes(2);
      expect(video.srcObject).toBe(stream2.stream);

      // Now simulate healthy foreground resume on stream2: play() unpauses and requestVideoFrameCallback fires
      paused = false;
      video.dispatchEvent(new Event('loadeddata'));
      paused = true;
      playMock.mockImplementationOnce(async () => {
        paused = false;
        nextRvfcCb?.();
      });
      document.dispatchEvent(new Event('visibilitychange'));
      await vi.advanceTimersByTimeAsync(700);
      expect(getUserMedia).toHaveBeenCalledTimes(2);
      for (const track of stream2.tracks) {
        expect(track.stop).not.toHaveBeenCalled();
      }
    } finally {
      HTMLMediaElement.prototype.play = originalPlay;
      if (originalVisibility) {
        Object.defineProperty(document, 'visibilityState', originalVisibility);
      } else {
        delete (document as unknown as { visibilityState?: unknown }).visibilityState;
      }
    }
  });

  it('without requestVideoFrameCallback, re-pulls when play() resolves with stalled currentTime and reuses stream when currentTime advances', async () => {
    vi.useFakeTimers();
    const stream1 = createFakeStream();
    const stream2 = createFakeStream();
    const getUserMedia = vi.fn()
      .mockResolvedValueOnce(stream1.stream)
      .mockResolvedValueOnce(stream2.stream);
    Object.defineProperty(navigator, 'mediaDevices', {
      configurable: true,
      value: { getUserMedia },
    });

    const originalPlay = HTMLMediaElement.prototype.play;
    const originalVisibility = Object.getOwnPropertyDescriptor(document, 'visibilityState');
    let paused = false;
    let currentTime = 5;
    const playMock = vi.fn(async () => {
      paused = false;
    });
    HTMLMediaElement.prototype.play = playMock as unknown as typeof HTMLMediaElement.prototype.play;
    jsQrMock.mockReturnValue(null);

    try {
      render(
        <QrScannerDialog open expectedOrigin="https://app.im.codes" onClose={vi.fn()} onScanned={vi.fn()} />,
      );
      await vi.advanceTimersByTimeAsync(10);
      expect(getUserMedia).toHaveBeenCalledTimes(1);

      const video = screen.getByTestId('qr-scanner-video') as HTMLVideoElement;
      expect((video as unknown as { requestVideoFrameCallback?: unknown }).requestVideoFrameCallback).toBeUndefined();
      Object.defineProperty(video, 'readyState', { configurable: true, value: 4 });
      Object.defineProperty(video, 'videoWidth', { configurable: true, value: 1280 });
      Object.defineProperty(video, 'videoHeight', { configurable: true, value: 720 });
      Object.defineProperty(video, 'paused', { configurable: true, get: () => paused });
      Object.defineProperty(video, 'currentTime', { configurable: true, get: () => currentTime });
      video.dispatchEvent(new Event('loadeddata'));
      await vi.advanceTimersByTimeAsync(10);

      // Counterexample: play() succeeds (paused -> false), yet currentTime stays stalled at 5 -> must re-pull stream2
      paused = true;
      Object.defineProperty(document, 'visibilityState', { configurable: true, value: 'visible' });
      playMock.mockClear();
      document.dispatchEvent(new Event('visibilitychange'));
      await vi.advanceTimersByTimeAsync(10);
      expect(playMock).toHaveBeenCalledTimes(1);
      expect(paused).toBe(false);
      expect(getUserMedia).toHaveBeenCalledTimes(1);

      await vi.advanceTimersByTimeAsync(620);
      for (const track of stream1.tracks) {
        expect(track.stop).toHaveBeenCalledTimes(1);
      }
      expect(getUserMedia).toHaveBeenCalledTimes(2);
      expect(video.srcObject).toBe(stream2.stream);

      // Control: on stream2 (still without requestVideoFrameCallback), play() resolves and currentTime advances -> reuse stream2
      paused = false;
      video.dispatchEvent(new Event('loadeddata'));
      paused = true;
      currentTime = 2.0;
      playMock.mockImplementationOnce(async () => {
        paused = false;
        currentTime = 2.25;
        video.dispatchEvent(new Event('timeupdate'));
      });
      document.dispatchEvent(new Event('visibilitychange'));
      await vi.advanceTimersByTimeAsync(700);
      expect(getUserMedia).toHaveBeenCalledTimes(2);
      for (const track of stream2.tracks) {
        expect(track.stop).not.toHaveBeenCalled();
      }
    } finally {
      HTMLMediaElement.prototype.play = originalPlay;
      if (originalVisibility) {
        Object.defineProperty(document, 'visibilityState', originalVisibility);
      } else {
        delete (document as unknown as { visibilityState?: unknown }).visibilityState;
      }
    }
  });

  it('resets decodingImage when closed and reopened mid-image-decode so upload button remains usable', async () => {
    Object.defineProperty(navigator, 'mediaDevices', { configurable: true, value: undefined });
    let resolveBitmap!: (bmp: ImageBitmap) => void;
    const closeStaleBitmap = vi.fn();
    globalThis.createImageBitmap = vi.fn(
      () => new Promise<ImageBitmap>((resolve) => { resolveBitmap = resolve; }),
    ) as unknown as typeof createImageBitmap;

    const onScanned = vi.fn();
    const view = render(
      <QrScannerDialog open expectedOrigin="https://app.im.codes" onClose={vi.fn()} onScanned={onScanned} />,
    );
    await waitFor(() => expect(screen.getByTestId('qr-scanner-upload-btn')).toBeTruthy());

    const fileInput = screen.getByTestId('qr-scanner-file-input') as HTMLInputElement;
    const file = new File(['png'], 'qr.png', { type: 'image/png' });
    Object.defineProperty(fileInput, 'files', { configurable: true, writable: true, value: [file] });
    fileInput.dispatchEvent(new Event('change', { bubbles: true }));

    await waitFor(() => expect((screen.getByTestId('qr-scanner-upload-btn') as HTMLButtonElement).disabled).toBe(true));

    // Close and immediately reopen while stale decode is still in flight
    view.rerender(<QrScannerDialog open={false} expectedOrigin="https://app.im.codes" onClose={vi.fn()} onScanned={onScanned} />);
    view.rerender(<QrScannerDialog open expectedOrigin="https://app.im.codes" onClose={vi.fn()} onScanned={onScanned} />);

    await waitFor(() => expect(screen.getByTestId('qr-scanner-upload-btn')).toBeTruthy());
    expect((screen.getByTestId('qr-scanner-upload-btn') as HTMLButtonElement).disabled).toBe(false);

    // When stale decode finishes later, it must clean up bitmap and ignore result without blocking new dialog
    jsQrMock.mockReturnValueOnce({
      data: 'imcodes://qr-auth?s=0123456789abcdef0123456789abcdef&t=AbCdEfGhIjKlMnOpQrStUvWx',
    });
    resolveBitmap({ width: 200, height: 200, close: closeStaleBitmap } as unknown as ImageBitmap);
    await Promise.resolve();
    await Promise.resolve();
    await waitFor(() => expect(closeStaleBitmap).toHaveBeenCalledTimes(1));
    expect(onScanned).not.toHaveBeenCalled();
    expect((screen.getByTestId('qr-scanner-upload-btn') as HTMLButtonElement).disabled).toBe(false);
    view.unmount();
  });
});
