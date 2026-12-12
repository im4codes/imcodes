/**
 * @vitest-environment jsdom
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { h } from 'preact';
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/preact';

const { jsQrMock } = vi.hoisted(() => ({
  jsQrMock: vi.fn(),
}));

vi.mock('react-i18next', () => ({
  useTranslation: () => ({ t: (key: string) => key }),
}));

vi.mock('jsqr', () => ({
  default: (...args: unknown[]) => jsQrMock(...args),
}));

import { QrScannerDialog } from '../../src/components/QrScannerDialog.js';

function createFakeStream() {
  const track1 = { stop: vi.fn(), kind: 'video' };
  const track2 = { stop: vi.fn(), kind: 'audio' };
  return {
    stream: { getTracks: () => [track1, track2] } as unknown as MediaStream,
    tracks: [track1, track2],
  };
}

describe('QrScannerDialog', () => {
  const originalMediaDevices = navigator.mediaDevices;
  const originalCreateImageBitmap = globalThis.createImageBitmap;
  const originalGetContext = HTMLCanvasElement.prototype.getContext;
  const originalBarcodeDetector = (globalThis as unknown as { BarcodeDetector?: unknown }).BarcodeDetector;

  beforeEach(() => {
    vi.clearAllMocks();
    delete (globalThis as unknown as { BarcodeDetector?: unknown }).BarcodeDetector;
    HTMLCanvasElement.prototype.getContext = vi.fn(() => ({
      drawImage: vi.fn(),
      getImageData: vi.fn(() => ({ data: new Uint8ClampedArray(16), width: 2, height: 2 })),
    })) as unknown as typeof HTMLCanvasElement.prototype.getContext;
  });

  afterEach(() => {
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
  });

  it('accepts valid imcodes://qr-auth and matching-origin HTTPS payloads and rejects phishing URLs', () => {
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
});
