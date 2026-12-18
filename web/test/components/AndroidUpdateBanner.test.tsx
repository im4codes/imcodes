/**
 * @vitest-environment jsdom
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, waitFor } from '@testing-library/preact';
import { AndroidUpdateBanner } from '../../src/components/AndroidUpdateBanner.js';
import {
  checkForAndroidApkUpdates,
  handleAndroidApkForegroundResume,
  resetAndroidApkUpdaterForTests,
  setAndroidApkUpdaterPluginForTests,
  type AndroidApkDownloadProgress,
  type AndroidApkUpdaterPlugin,
} from '../../src/android-apk-updater.js';

vi.mock('react-i18next', () => ({
  useTranslation: () => ({
    t: (key: string, opts?: Record<string, unknown>) => {
      if (!opts) return key;
      const parts = Object.entries(opts)
        .filter(([k]) => k !== 'defaultValue')
        .map(([k, v]) => `${k}=${String(v)}`);
      return parts.length ? `${key}(${parts.join(',')})` : key;
    },
  }),
}));

vi.mock('../../src/native.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../src/native.js')>();
  return {
    ...actual,
    getServerUrl: vi.fn(async () => 'https://srv.imcodes.example'),
  };
});

const win = window as unknown as {
  Capacitor?: {
    isNativePlatform?: () => boolean;
    getPlatform?: () => string;
    isPluginAvailable?: (name: string) => boolean;
  };
};

const VALID_SHA = 'c'.repeat(64);

beforeEach(() => {
  resetAndroidApkUpdaterForTests();
  delete win.Capacitor;
  localStorage.clear();
  sessionStorage.clear();
  vi.restoreAllMocks();
});

afterEach(() => {
  cleanup();
  resetAndroidApkUpdaterForTests();
  delete win.Capacitor;
  localStorage.clear();
  sessionStorage.clear();
  vi.unstubAllGlobals();
});

describe('AndroidUpdateBanner', () => {
  it('renders nothing in normal browsers and iOS Capacitor apps', () => {
    const onOpenDownloads = vi.fn();
    const web = render(<AndroidUpdateBanner onOpenDownloads={onOpenDownloads} />);
    expect(web.container.querySelector('[data-testid="android-app-update-banner"]')).toBeNull();
    cleanup();

    win.Capacitor = { isNativePlatform: () => true, getPlatform: () => 'ios' };
    const ios = render(<AndroidUpdateBanner onOpenDownloads={onOpenDownloads} />);
    expect(ios.container.querySelector('[data-testid="android-app-update-banner"]')).toBeNull();
  });

  it('pauses auto-download on metered network, persists Later and auto-update toggle, and completes automatic download + permission + install flow on unmetered network', async () => {
    win.Capacitor = { isNativePlatform: () => true, getPlatform: () => 'android', isPluginAvailable: () => true };
    let progressListener: ((p: AndroidApkDownloadProgress) => void) | null = null;
    let resolveDownload!: (res: { filePath: string; sha256: string; sizeBytes: number }) => void;
    let installStatus: 'permission_required' | 'session_committed' = 'permission_required';
    let isMetered = true;
    const downloadMock = vi.fn(() => new Promise<{ filePath: string; sha256: string; sizeBytes: number }>((resolve) => {
      resolveDownload = resolve;
    }));
    const installMock = vi.fn(async () => ({
      status: installStatus,
      method: 'package_installer' as const,
      requiresUserAction: installStatus === 'permission_required',
    }));

    const plugin: AndroidApkUpdaterPlugin = {
      getAppInfo: async () => ({
        versionCode: 2,
        versionName: '1.1',
        flavor: 'withFcm',
        packageName: 'com.im.codes',
        canRequestPackageInstalls: installStatus === 'session_committed',
        isMeteredConnection: isMetered,
      }),
      downloadApk: downloadMock,
      cancelDownload: async () => ({ cancelled: true }),
      installDownloadedApk: installMock,
      addListener: async (event, listener) => {
        if (event === 'apkDownloadProgress') {
          progressListener = listener as (p: AndroidApkDownloadProgress) => void;
        }
        return { remove: async () => { progressListener = null; } };
      },
    };
    setAndroidApkUpdaterPluginForTests(plugin);

    vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL) => {
      const url = typeof input === 'string' ? input : input.toString();
      if (url.endsWith('/manifest')) {
        return new Response(JSON.stringify({
          schemaVersion: 1,
          version: '1.3',
          versionCode: 4,
          tag: 'v1.3',
          updatedAt: '2026-12-03T12:00:00Z',
          variants: {
            withFcm: { sha256: VALID_SHA, sizeBytes: 5000, downloadPath: '/api/downloads/latest/android-with-fcm' },
            withoutFcm: { sha256: VALID_SHA, sizeBytes: 5000, downloadPath: '/api/downloads/latest/android-without-fcm' },
          },
        }), { status: 200 });
      }
      return new Response(JSON.stringify({
        ok: true,
        mode: 'redirect',
        url: 'https://dl.im.codes/master/android/imcodes-with-fcm-latest.apk',
      }), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      });
    }));

    const onOpenDownloads = vi.fn();
    const first = render(<AndroidUpdateBanner onOpenDownloads={onOpenDownloads} />);

    // Startup check on metered network detects `available` and does NOT auto-download
    await waitFor(() => {
      expect(first.getByTestId('android-app-update-banner').getAttribute('data-update-state')).toBe('available');
      expect(first.getByTestId('android-app-update-banner').textContent).toContain('android_app_update.available_metered_body');
    });
    expect(downloadMock).not.toHaveBeenCalled();

    // Tapping Later hides available prompt and persists dismissal across remounts
    fireEvent.click(first.getByTestId('android-app-update-later'));
    expect(first.container.querySelector('[data-testid="android-app-update-banner"]')).toBeNull();
    cleanup();

    const second = render(<AndroidUpdateBanner onOpenDownloads={onOpenDownloads} />);
    await waitFor(() => {
      expect(second.container.querySelector('[data-testid="android-app-update-banner"]')).toBeNull();
    });
    expect(downloadMock).not.toHaveBeenCalled();
    cleanup();

    // Simulate switching to unmetered Wi-Fi in a new session -> auto-downloads without clicking Update Now!
    isMetered = false;
    sessionStorage.clear();
    resetAndroidApkUpdaterForTests();
    setAndroidApkUpdaterPluginForTests(plugin);
    const active = render(<AndroidUpdateBanner onOpenDownloads={onOpenDownloads} />);
    await waitFor(() => {
      expect(active.getByTestId('android-app-update-banner').getAttribute('data-update-state')).toBe('downloading');
      expect(downloadMock).toHaveBeenCalledTimes(1);
    });
    progressListener?.({ loadedBytes: 2500, totalBytes: 5000, percent: 50 });
    await waitFor(() => {
      expect(active.getByTestId('android-app-update-banner').textContent).toContain('percent=50');
    });

    // Dismissing progress hides until download completes, then auto-install runs -> surfaces permission_required
    fireEvent.click(active.getByTestId('android-app-update-dismiss'));
    expect(active.container.querySelector('[data-testid="android-app-update-banner"]')).toBeNull();

    resolveDownload({
      filePath: '/data/cache/apk-updates/imcodes-1.3.apk',
      sha256: VALID_SHA,
      sizeBytes: 5000,
    });

    await waitFor(() => {
      expect(active.getByTestId('android-app-update-banner').getAttribute('data-update-state')).toBe('permission_required');
    });
    expect(installMock).toHaveBeenCalledTimes(1);

    // Returning to foreground after granting permission auto-commits PackageInstaller session -> installing
    installStatus = 'session_committed';
    await handleAndroidApkForegroundResume();
    await waitFor(() => {
      expect(active.getByTestId('android-app-update-banner').getAttribute('data-update-state')).toBe('installing');
    });
    expect(installMock).toHaveBeenCalledTimes(2);
  });

  it('cancels in-flight download resolution cleanly and returns banner to available without invoking native downloadApk', async () => {
    win.Capacitor = { isNativePlatform: () => true, getPlatform: () => 'android', isPluginAvailable: () => true };
    const downloadMock = vi.fn();
    setAndroidApkUpdaterPluginForTests({
      getAppInfo: async () => ({
        versionCode: 2,
        versionName: '1.1',
        flavor: 'withFcm',
        packageName: 'com.im.codes',
        canRequestPackageInstalls: true,
        isMeteredConnection: true,
      }),
      downloadApk: downloadMock,
      cancelDownload: async () => ({ cancelled: false }),
      installDownloadedApk: async () => ({ status: 'installer_launched' }),
      addListener: async () => ({ remove: async () => {} }),
    });

    let releaseResolve!: (res: Response) => void;
    vi.stubGlobal('fetch', vi.fn((input: RequestInfo | URL) => {
      const url = typeof input === 'string' ? input : input.toString();
      if (url.endsWith('/manifest')) {
        return Promise.resolve(new Response(JSON.stringify({
          schemaVersion: 1,
          version: '1.3',
          versionCode: 4,
          tag: 'v1.3',
          updatedAt: '2026-12-03T12:00:00Z',
          variants: {
            withFcm: { sha256: VALID_SHA, sizeBytes: 5000, downloadPath: '/api/downloads/latest/android-with-fcm' },
            withoutFcm: { sha256: VALID_SHA, sizeBytes: 5000, downloadPath: '/api/downloads/latest/android-without-fcm' },
          },
        }), { status: 200 }));
      }
      return new Promise<Response>((resolve) => {
        releaseResolve = resolve;
      });
    }));

    const { getByTestId } = render(<AndroidUpdateBanner onOpenDownloads={vi.fn()} />);
    await waitFor(() => {
      expect(getByTestId('android-app-update-banner').getAttribute('data-update-state')).toBe('available');
    });

    fireEvent.click(getByTestId('android-app-update-start'));
    await waitFor(() => {
      expect(getByTestId('android-app-update-banner').getAttribute('data-update-state')).toBe('downloading');
    });

    fireEvent.click(getByTestId('android-app-update-cancel'));
    await waitFor(() => {
      expect(getByTestId('android-app-update-banner').getAttribute('data-update-state')).toBe('available');
    });

    releaseResolve(new Response(JSON.stringify({
      ok: true,
      mode: 'redirect',
      url: 'https://dl.im.codes/master/android/imcodes-with-fcm-latest.apk',
    }), { status: 200, headers: { 'content-type': 'application/json' } }));
    await new Promise((r) => setTimeout(r, 10));

    expect(downloadMock).not.toHaveBeenCalled();
    expect(getByTestId('android-app-update-banner').getAttribute('data-update-state')).toBe('available');
  });

  it('offers Retry, Download APK, and Dismiss when automatic update fails', async () => {
    win.Capacitor = { isNativePlatform: () => true, getPlatform: () => 'android', isPluginAvailable: () => true };
    setAndroidApkUpdaterPluginForTests({
      getAppInfo: async () => ({
        versionCode: 2,
        versionName: '1.1',
        flavor: 'withoutFcm',
        packageName: 'com.im.codes',
        canRequestPackageInstalls: true,
      }),
      downloadApk: async () => { throw new Error('network error'); },
      cancelDownload: async () => ({ cancelled: false }),
      installDownloadedApk: async () => ({ status: 'installer_launched' }),
      addListener: async () => ({ remove: async () => {} }),
    });

    vi.stubGlobal('fetch', vi.fn(async () => new Response('down', { status: 503 })));
    const onOpenDownloads = vi.fn();
    const { container, getByTestId } = render(<AndroidUpdateBanner onOpenDownloads={onOpenDownloads} />);

    await waitFor(() => {
      expect(getByTestId('android-app-update-banner').getAttribute('data-update-state')).toBe('error');
    });

    fireEvent.click(getByTestId('android-app-update-reinstall'));
    expect(onOpenDownloads).toHaveBeenCalledTimes(1);

    fireEvent.click(getByTestId('android-app-update-dismiss'));
    expect(container.querySelector('[data-testid="android-app-update-banner"]')).toBeNull();
  });

  it('toggles auto-update, renders deferred busy download guidance, and handles pending_user_action confirm install', async () => {
    win.Capacitor = { isNativePlatform: () => true, getPlatform: () => 'android', isPluginAvailable: () => true };
    let isMetered = true;
    let installStatusListener: ((e: { sessionId: number; status: 'pending_user_action' | 'succeeded' | 'failed' | 'cancelled'; message?: string; requiresUserAction?: boolean }) => void) | null = null;
    const confirmMock = vi.fn(async () => ({ status: 'confirmation_launched', method: 'package_installer' as const }));
    const installMock = vi.fn(async () => ({
      status: 'session_committed' as const,
      method: 'package_installer' as const,
      sessionId: 77,
    }));

    setAndroidApkUpdaterPluginForTests({
      getAppInfo: async () => ({
        versionCode: 2,
        versionName: '1.1',
        flavor: 'withFcm',
        packageName: 'com.im.codes',
        canRequestPackageInstalls: true,
        isMeteredConnection: isMetered,
      }),
      downloadApk: async () => ({
        filePath: '/data/cache/apk-updates/imcodes-1.4.apk',
        sha256: VALID_SHA,
        sizeBytes: 5000,
      }),
      cancelDownload: async () => ({ cancelled: true }),
      installDownloadedApk: installMock,
      confirmPendingUserAction: confirmMock,
      addListener: async (event, listener) => {
        if (event === 'apkInstallStatusChanged') {
          installStatusListener = listener as typeof installStatusListener;
        }
        return { remove: async () => { if (event === 'apkInstallStatusChanged') installStatusListener = null; } };
      },
    });

    vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL) => {
      const url = typeof input === 'string' ? input : input.toString();
      if (url.endsWith('/manifest')) {
        return new Response(JSON.stringify({
          schemaVersion: 1,
          version: '1.4',
          versionCode: 5,
          tag: 'v1.4',
          updatedAt: '2026-12-03T12:00:00Z',
          variants: {
            withFcm: { sha256: VALID_SHA, sizeBytes: 5000, downloadPath: '/api/downloads/latest/android-with-fcm' },
            withoutFcm: { sha256: VALID_SHA, sizeBytes: 5000, downloadPath: '/api/downloads/latest/android-without-fcm' },
          },
        }), { status: 200 });
      }
      return new Response(JSON.stringify({
        ok: true,
        mode: 'redirect',
        url: 'https://dl.im.codes/master/android/imcodes-with-fcm-latest.apk',
      }), { status: 200, headers: { 'content-type': 'application/json' } });
    }));

    // Simulate active text input so automatic download defers automatic install with reason=busy.
    const inputEl = document.createElement('input');
    document.body.appendChild(inputEl);
    try {
      inputEl.focus();

      const { getByTestId } = render(<AndroidUpdateBanner onOpenDownloads={vi.fn()} />);

      await waitFor(() => {
        expect(getByTestId('android-app-update-banner').getAttribute('data-update-state')).toBe('available');
      });

      const toggleBtn = getByTestId('android-app-update-auto-toggle');
      expect(toggleBtn.getAttribute('aria-pressed')).toBe('true');
      expect(toggleBtn.textContent).toContain('android_app_update.auto_update_on');
      fireEvent.click(toggleBtn);
      await waitFor(() => {
        expect(getByTestId('android-app-update-auto-toggle').getAttribute('aria-pressed')).toBe('false');
        expect(getByTestId('android-app-update-auto-toggle').textContent).toContain('android_app_update.auto_update_off');
      });

      // Re-enable auto-update on unmetered network while input stays focused -> auto-downloads and defers install
      isMetered = false;
      fireEvent.click(getByTestId('android-app-update-auto-toggle'));
      await checkForAndroidApkUpdates({ force: true });
      await waitFor(() => {
        expect(getByTestId('android-app-update-banner').getAttribute('data-update-state')).toBe('downloaded');
        expect(getByTestId('android-app-update-banner').textContent).toContain('android_app_update.downloaded_deferred_body');
      });
      expect(installMock).not.toHaveBeenCalled();

      inputEl.blur();
      inputEl.remove();

      fireEvent.click(getByTestId('android-app-update-install'));
      await waitFor(() => {
        expect(getByTestId('android-app-update-banner').getAttribute('data-update-state')).toBe('installing');
      });
      expect(installMock).toHaveBeenCalledTimes(1);

      installStatusListener?.({ sessionId: 77, status: 'pending_user_action', requiresUserAction: true });
      await waitFor(() => {
        expect(getByTestId('android-app-update-banner').getAttribute('data-update-state')).toBe('pending_user_action');
        expect(getByTestId('android-app-update-banner').textContent).toContain('android_app_update.confirm_install');
      });

      fireEvent.click(getByTestId('android-app-update-install'));
      await waitFor(() => {
        expect(confirmMock).toHaveBeenCalledTimes(1);
      });
    } finally {
      inputEl.remove();
    }
  });

  it('retries local installation from error state without re-downloading when downloadedFilePath is preserved', async () => {
    win.Capacitor = { isNativePlatform: () => true, getPlatform: () => 'android', isPluginAvailable: () => true };
    const installMock = vi.fn()
      .mockRejectedValueOnce(new Error('install failed'))
      .mockResolvedValueOnce({ status: 'session_committed', method: 'package_installer', sessionId: 91 });
    const downloadMock = vi.fn(async () => ({
      filePath: '/data/cache/apk-updates/imcodes-1.5.apk',
      sha256: VALID_SHA,
      sizeBytes: 5000,
    }));

    setAndroidApkUpdaterPluginForTests({
      getAppInfo: async () => ({
        versionCode: 2,
        versionName: '1.1',
        flavor: 'withFcm',
        packageName: 'com.im.codes',
        canRequestPackageInstalls: true,
        isMeteredConnection: false,
      }),
      downloadApk: downloadMock,
      cancelDownload: async () => ({ cancelled: true }),
      installDownloadedApk: installMock,
      addListener: async () => ({ remove: async () => {} }),
    });

    const fetchMock = vi.fn(async (input: RequestInfo | URL) => {
      const url = typeof input === 'string' ? input : input.toString();
      if (url.endsWith('/manifest')) {
        return new Response(JSON.stringify({
          schemaVersion: 1,
          version: '1.5',
          versionCode: 6,
          tag: 'v1.5',
          updatedAt: '2026-12-03T12:00:00Z',
          variants: {
            withFcm: { sha256: VALID_SHA, sizeBytes: 5000, downloadPath: '/api/downloads/latest/android-with-fcm' },
            withoutFcm: { sha256: VALID_SHA, sizeBytes: 5000, downloadPath: '/api/downloads/latest/android-without-fcm' },
          },
        }), { status: 200 });
      }
      return new Response(JSON.stringify({
        ok: true,
        mode: 'redirect',
        url: 'https://dl.im.codes/master/android/imcodes-with-fcm-latest.apk',
      }), { status: 200, headers: { 'content-type': 'application/json' } });
    });
    vi.stubGlobal('fetch', fetchMock);

    const { getByTestId } = render(<AndroidUpdateBanner onOpenDownloads={vi.fn()} />);

    await waitFor(() => {
      expect(getByTestId('android-app-update-banner').getAttribute('data-update-state')).toBe('error');
    });
    expect(downloadMock).toHaveBeenCalledTimes(1);
    expect(installMock).toHaveBeenCalledTimes(1);

    fireEvent.click(getByTestId('android-app-update-retry'));
    await waitFor(() => {
      expect(getByTestId('android-app-update-banner').getAttribute('data-update-state')).toBe('installing');
    });
    expect(downloadMock).toHaveBeenCalledTimes(1);
    expect(installMock).toHaveBeenCalledTimes(2);
    expect(installMock).toHaveBeenLastCalledWith(expect.objectContaining({
      filePath: '/data/cache/apk-updates/imcodes-1.5.apk',
    }));
  });
});
