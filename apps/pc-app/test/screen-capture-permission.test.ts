import { EventEmitter } from 'node:events';
import { mkdtempSync, rmSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  createPcAppScreenCaptureController,
  PC_APP_SCREEN_CAPTURE_CHANNELS,
  type CaptureOverlayControllerLike,
} from '../src/screen-capture.js';
import type { PcCapturePermissionStatus } from '../src/shared-pc-screen-capture.js';
import { createPcAppShell, type ShellWindowLike } from '../src/shell.js';

const MAC_SCREEN_CAPTURE_SETTINGS_URL =
  'x-apple.systempreferences:com.apple.preference.security?Privacy_ScreenCapture';

function createFakeOverlay(): CaptureOverlayControllerLike & {
  openScreenshotOverlay: ReturnType<typeof vi.fn>;
  openRecordingOverlay: ReturnType<typeof vi.fn>;
} {
  return {
    openScreenshotOverlay: vi.fn(async () => {}),
    openRecordingOverlay: vi.fn(async () => {}),
    stopActiveRecording: vi.fn(() => false),
    isRecordingActive: vi.fn(() => false),
    isOverlayOpen: vi.fn(() => false),
    close: vi.fn(),
  };
}

function createFakeShellWindow(): ShellWindowLike {
  const winEmitter = new EventEmitter();
  const wcEmitter = new EventEmitter();
  return {
    loadURL: vi.fn(async () => {}),
    isDestroyed: () => false,
    on: (ev, listener) => {
      winEmitter.on(ev, listener as (...args: unknown[]) => void);
    },
    webContents: {
      getURL: () => '',
      reload: vi.fn(),
      reloadIgnoringCache: vi.fn(),
      toggleDevTools: vi.fn(),
      setWindowOpenHandler: vi.fn(),
      on: (ev, listener) => {
        wcEmitter.on(ev, listener as (...args: unknown[]) => void);
      },
      session: {
        on: vi.fn(),
        setPermissionRequestHandler: vi.fn(),
        setPermissionCheckHandler: vi.fn(),
        clearStorageData: vi.fn(async () => {}),
        clearCache: vi.fn(async () => {}),
      } as unknown as ShellWindowLike['webContents']['session'],
    },
  };
}

describe('macOS screen recording permission registration', () => {
  let tmpDir: string;

  beforeEach(() => {
    tmpDir = mkdtempSync(path.join(os.tmpdir(), 'imcodes-cap-perm-'));
  });

  afterEach(() => {
    vi.useRealTimers();
    rmSync(tmpDir, { recursive: true, force: true });
  });

  it.each<PcCapturePermissionStatus>(['denied', 'not-determined', 'restricted', 'unknown'])(
    'registers macOS TCC permission before opening System Settings when status is %s',
    async (initialStatus) => {
      const events: string[] = [];
      let status: PcCapturePermissionStatus = initialStatus;
      const sendToRenderer = vi.fn();
      const ctrl = createPcAppScreenCaptureController({
        platform: 'darwin',
        userDataDir: tmpDir,
        isTrustedSender: () => true,
        getScreenPermissionStatus: () => status,
        requestScreenPermissionRegistration: async () => {
          events.push('register');
          status = 'granted';
        },
        openExternalUrl: async (url) => {
          events.push(`open:${url}`);
        },
        sendToRenderer,
      });

      await ctrl.openPermissionSettings();

      expect(events).toEqual([
        'register',
        `open:${MAC_SCREEN_CAPTURE_SETTINGS_URL}`,
      ]);
      expect(sendToRenderer).toHaveBeenCalledWith(
        PC_APP_SCREEN_CAPTURE_CHANNELS.changed,
        expect.objectContaining({ permissionStatus: 'granted' }),
      );
      ctrl.dispose();
    },
  );

  it('skips registration probe when macOS permission is already granted', async () => {
    const registerSpy = vi.fn(async () => {});
    const openExternalUrl = vi.fn(async () => {});
    const overlay = createFakeOverlay();
    const ctrl = createPcAppScreenCaptureController({
      platform: 'darwin',
      userDataDir: tmpDir,
      isTrustedSender: () => true,
      getScreenPermissionStatus: () => 'granted',
      requestScreenPermissionRegistration: registerSpy,
      openExternalUrl,
      overlayFactory: () => overlay,
    });

    await ctrl.openPermissionSettings();
    expect(openExternalUrl).toHaveBeenCalledWith(MAC_SCREEN_CAPTURE_SETTINGS_URL);
    expect((await ctrl.startScreenshot()).ok).toBe(true);
    expect((await ctrl.startRecording()).ok).toBe(true);
    expect(overlay.openScreenshotOverlay).toHaveBeenCalledTimes(1);
    expect(overlay.openRecordingOverlay).toHaveBeenCalledTimes(1);
    expect(registerSpy).not.toHaveBeenCalled();
    ctrl.dispose();
  });

  it.each<PcCapturePermissionStatus>(['denied', 'not-determined', 'restricted', 'unknown'])(
    'triggers registration before returning screen_permission_denied for screenshot & recording when %s stays ungranted',
    async (status) => {
      const registerSpy = vi.fn(async () => {});
      const overlay = createFakeOverlay();
      const ctrl = createPcAppScreenCaptureController({
        platform: 'darwin',
        userDataDir: tmpDir,
        isTrustedSender: () => true,
        getScreenPermissionStatus: () => status,
        requestScreenPermissionRegistration: registerSpy,
        overlayFactory: () => overlay,
      });

      const shotRes = await ctrl.startScreenshot();
      expect(shotRes.ok).toBe(false);
      expect(shotRes.error).toBe('screen_permission_denied');

      const recRes = await ctrl.startRecording();
      expect(recRes.ok).toBe(false);
      expect(recRes.error).toBe('screen_permission_denied');

      expect(registerSpy).toHaveBeenCalledTimes(2);
      expect(overlay.openScreenshotOverlay).not.toHaveBeenCalled();
      expect(overlay.openRecordingOverlay).not.toHaveBeenCalled();
      ctrl.dispose();
    },
  );

  it('proceeds to open screenshot and recording overlays when registration grants permission immediately', async () => {
    let status: PcCapturePermissionStatus = 'not-determined';
    const registerSpy = vi.fn(async () => {
      status = 'granted';
    });
    const overlay = createFakeOverlay();
    const ctrl = createPcAppScreenCaptureController({
      platform: 'darwin',
      userDataDir: tmpDir,
      isTrustedSender: () => true,
      getScreenPermissionStatus: () => status,
      requestScreenPermissionRegistration: registerSpy,
      overlayFactory: () => overlay,
    });

    expect((await ctrl.startScreenshot()).ok).toBe(true);
    expect(registerSpy).toHaveBeenCalledTimes(1);
    expect(overlay.openScreenshotOverlay).toHaveBeenCalledTimes(1);

    status = 'denied';
    expect((await ctrl.startRecording()).ok).toBe(true);
    expect(registerSpy).toHaveBeenCalledTimes(2);
    expect(overlay.openRecordingOverlay).toHaveBeenCalledTimes(1);
    ctrl.dispose();
  });

  it('still opens System Settings and fails cleanly when registration throws', async () => {
    const openExternalUrl = vi.fn(async () => {});
    const ctrl = createPcAppScreenCaptureController({
      platform: 'darwin',
      userDataDir: tmpDir,
      isTrustedSender: () => true,
      getScreenPermissionStatus: () => 'denied',
      requestScreenPermissionRegistration: async () => {
        throw new Error('TCC probe rejected');
      },
      openExternalUrl,
      overlayFactory: () => createFakeOverlay(),
    });

    await expect(ctrl.openPermissionSettings()).resolves.toBeUndefined();
    expect(openExternalUrl).toHaveBeenCalledWith(MAC_SCREEN_CAPTURE_SETTINGS_URL);

    const shotRes = await ctrl.startScreenshot();
    expect(shotRes.ok).toBe(false);
    expect(shotRes.error).toBe('screen_permission_denied');
    ctrl.dispose();
  });

  it('deduplicates concurrent probes, bounds hang timeout to <= 2000ms, and avoids overlapping retries until settled', async () => {
    vi.useFakeTimers();
    let resolveProbe!: () => void;
    let probeCalls = 0;
    const openExternalUrl = vi.fn(async () => {});
    const ctrl = createPcAppScreenCaptureController({
      platform: 'darwin',
      userDataDir: tmpDir,
      isTrustedSender: () => true,
      getScreenPermissionStatus: () => 'denied',
      requestScreenPermissionRegistration: () => {
        probeCalls += 1;
        return new Promise<void>((resolve) => {
          resolveProbe = resolve;
        });
      },
      openExternalUrl,
      overlayFactory: () => createFakeOverlay(),
    });

    const p1 = ctrl.openPermissionSettings();
    const p2 = ctrl.startScreenshot();
    const p3 = ctrl.startRecording();
    expect(probeCalls).toBe(1);

    await vi.advanceTimersByTimeAsync(2_000);
    await Promise.all([p1, p2, p3]);
    expect(openExternalUrl).toHaveBeenCalledWith(MAC_SCREEN_CAPTURE_SETTINGS_URL);
    expect((await p2).error).toBe('screen_permission_denied');
    expect((await p3).error).toBe('screen_permission_denied');

    // Even after waiter timed out, the stuck raw probe prevents overlapping stampedes.
    const p4 = ctrl.startScreenshot();
    expect(probeCalls).toBe(1);
    await vi.advanceTimersByTimeAsync(2_000);
    await p4;

    // Once the stuck probe finally settles, a subsequent attempt can trigger a fresh probe.
    resolveProbe();
    await Promise.resolve();
    await Promise.resolve();
    await Promise.resolve();
    await Promise.resolve();
    const p5 = ctrl.openPermissionSettings();
    expect(probeCalls).toBe(2);
    resolveProbe();
    await p5;
    ctrl.dispose();
  });

  it.each<NodeJS.Platform>(['win32', 'linux'])(
    'never invokes macOS registration probe on %s',
    async (platform) => {
      const registerSpy = vi.fn(async () => {});
      const openExternalUrl = vi.fn(async () => {});
      const overlay = createFakeOverlay();
      const ctrl = createPcAppScreenCaptureController({
        platform,
        userDataDir: tmpDir,
        isTrustedSender: () => true,
        getScreenPermissionStatus: () => 'denied',
        requestScreenPermissionRegistration: registerSpy,
        openExternalUrl,
        overlayFactory: () => overlay,
      });

      await ctrl.openPermissionSettings();
      expect((await ctrl.startScreenshot()).ok).toBe(true);
      expect((await ctrl.startRecording()).ok).toBe(true);
      expect(registerSpy).not.toHaveBeenCalled();
      expect(openExternalUrl).not.toHaveBeenCalled();
      ctrl.dispose();
    },
  );

  it('passes requestScreenPermissionRegistration through createPcAppShell unchanged', async () => {
    const order: string[] = [];
    const shell = createPcAppShell({
      userDataDir: tmpDir,
      platform: 'darwin',
      appName: 'IM.codes',
      createMainWindow: () => createFakeShellWindow(),
      setApplicationMenu: () => {},
      openExternal: async (url) => {
        order.push(`open:${url}`);
      },
      showMessageBox: async () => ({ response: 0 }),
      screenCaptureDeps: {
        getScreenPermissionStatus: () => 'denied',
        requestScreenPermissionRegistration: async () => {
          order.push('register');
        },
        openExternalUrl: async (url) => {
          order.push(`open:${url}`);
        },
      },
    });

    await shell.screenCapture.openPermissionSettings();
    expect(order).toEqual(['register', `open:${MAC_SCREEN_CAPTURE_SETTINGS_URL}`]);
    await shell.dispose();
  });

  it.each(['server_selected', 'stop', 'dispose'] as const)(
    'cancels in-flight screenshot, recording, and settings permission waits when %s occurs before probe settles',
    async (trigger) => {
      let status: PcCapturePermissionStatus = 'denied';
      let resolveProbe!: () => void;
      const overlayFactory = vi.fn(() => createFakeOverlay());
      const openExternalUrl = vi.fn(async () => {});
      const sendToRenderer = vi.fn();
      let currentOrigin = 'https://a.im.codes';

      const ctrl = createPcAppScreenCaptureController({
        platform: 'darwin',
        userDataDir: tmpDir,
        isTrustedSender: () => true,
        getActiveScope: () => ({ origin: currentOrigin, accountUserId: 'u1', rendererEpoch: 1 }),
        getScreenPermissionStatus: () => status,
        requestScreenPermissionRegistration: () =>
          new Promise<void>((resolve) => {
            resolveProbe = resolve;
          }),
        openExternalUrl,
        sendToRenderer,
        overlayFactory,
      });

      const shotPromise = ctrl.startScreenshot();
      const recPromise = ctrl.startRecording();
      const settingsPromise = ctrl.openPermissionSettings();

      if (trigger === 'server_selected') {
        currentOrigin = 'https://b.im.codes';
        ctrl.onActiveScopeChanged('server_selected');
      } else if (trigger === 'stop') {
        ctrl.stop();
      } else {
        ctrl.dispose();
      }

      // Even if permission turns granted as the old probe completes, stale requests must abort.
      status = 'granted';
      resolveProbe();

      const [shotRes, recRes] = await Promise.all([shotPromise, recPromise, settingsPromise]);
      expect(shotRes).toMatchObject({ ok: false, error: 'scope_changed' });
      expect(recRes).toMatchObject({ ok: false, error: 'scope_changed' });
      expect(overlayFactory).not.toHaveBeenCalled();
      expect(openExternalUrl).not.toHaveBeenCalled();

      // Same-scope subsequent request succeeds and opens overlay normally.
      if (trigger !== 'dispose') {
        const nextShot = await ctrl.startScreenshot();
        expect(nextShot.ok).toBe(true);
        expect(overlayFactory).toHaveBeenCalledTimes(1);
      }
      ctrl.dispose();
    },
  );

  it('cancels in-flight capture commands when active scope transitions from null to a bound server without calling onActiveScopeChanged', async () => {
    let status: PcCapturePermissionStatus = 'denied';
    let resolveProbe!: () => void;
    let currentOrigin: string | null = null;
    const overlayFactory = vi.fn(() => createFakeOverlay());
    const ctrl = createPcAppScreenCaptureController({
      platform: 'darwin',
      userDataDir: tmpDir,
      isTrustedSender: () => true,
      getActiveScope: () => (
        currentOrigin
          ? { origin: currentOrigin, accountUserId: 'u1', rendererEpoch: 1 }
          : null
      ),
      getScreenPermissionStatus: () => status,
      requestScreenPermissionRegistration: () =>
        new Promise<void>((resolve) => {
          resolveProbe = resolve;
        }),
      overlayFactory,
    });

    const shotPromise = ctrl.startScreenshot();
    currentOrigin = 'https://a.im.codes';
    status = 'granted';
    resolveProbe();

    expect(await shotPromise).toMatchObject({ ok: false, error: 'scope_changed' });
    expect(overlayFactory).not.toHaveBeenCalled();
    ctrl.dispose();
  });
});
