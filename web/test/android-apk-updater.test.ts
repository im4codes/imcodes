/**
 * @vitest-environment jsdom
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  cancelAndroidApkDownload,
  checkForAndroidApkUpdates,
  getAndroidApkUpdateStatus,
  handleAndroidApkForegroundResume,
  installDownloadedAndroidApk,
  isCapacitorAndroid,
  resetAndroidApkUpdaterForTests,
  setAndroidApkUpdaterPluginForTests,
  type AndroidApkDownloadProgress,
  type AndroidApkUpdaterPlugin,
} from '../src/android-apk-updater.js';

const WITH_FCM_SHA = 'a'.repeat(64);
const WITHOUT_FCM_SHA = 'b'.repeat(64);

const win = window as unknown as {
  Capacitor?: {
    isNativePlatform?: () => boolean;
    getPlatform?: () => string;
    isPluginAvailable?: (name: string) => boolean;
  };
};

vi.mock('../src/native.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../src/native.js')>();
  return {
    ...actual,
    getServerUrl: vi.fn(async () => 'https://srv.imcodes.example'),
  };
});

beforeEach(() => {
  resetAndroidApkUpdaterForTests();
  delete win.Capacitor;
  vi.restoreAllMocks();
});

afterEach(() => {
  resetAndroidApkUpdaterForTests();
  delete win.Capacitor;
  vi.unstubAllGlobals();
});

function setAndroidBridge(available = true) {
  win.Capacitor = {
    isNativePlatform: () => true,
    getPlatform: () => 'android',
    isPluginAvailable: () => available,
  };
}

function makeManifestPayload(overrides?: { version?: string; versionCode?: number }) {
  return {
    schemaVersion: 1,
    version: overrides?.version ?? '1.2',
    ...(overrides?.versionCode !== undefined ? { versionCode: overrides.versionCode } : { versionCode: 3 }),
    tag: 'android-v1.2',
    updatedAt: '2026-12-03T10:00:00Z',
    variants: {
      withFcm: {
        sha256: WITH_FCM_SHA,
        sizeBytes: 10_000,
        downloadPath: '/api/downloads/latest/android-with-fcm',
      },
      withoutFcm: {
        sha256: WITHOUT_FCM_SHA,
        sizeBytes: 9_000,
        downloadPath: '/api/downloads/latest/android-without-fcm',
      },
    },
  };
}

describe('android-apk-updater', () => {
  it('returns unavailable on web and iOS without making network requests', async () => {
    const fetchSpy = vi.fn();
    vi.stubGlobal('fetch', fetchSpy);

    expect(isCapacitorAndroid()).toBe(false);
    const webStatus = await checkForAndroidApkUpdates();
    expect(webStatus.state).toBe('unavailable');

    win.Capacitor = { isNativePlatform: () => true, getPlatform: () => 'ios' };
    expect(isCapacitorAndroid()).toBe(false);
    const iosStatus = await checkForAndroidApkUpdates();
    expect(iosStatus.state).toBe('unavailable');
    expect(fetchSpy).not.toHaveBeenCalled();
  });

  it('matches exact installed flavor (withoutFcm never installs withFcm), resolves R2 URL, tracks progress, and installs', async () => {
    setAndroidBridge(true);
    let progressListener: ((data: AndroidApkDownloadProgress) => void) | null = null;
    const downloadApk = vi.fn(async (opts: { url: string; expectedSha256: string; expectedSizeBytes: number; version?: string }) => {
      progressListener?.({ loadedBytes: 4500, totalBytes: 9000, percent: 50 });
      expect(getAndroidApkUpdateStatus().progress?.percent).toBe(50);
      return {
        filePath: '/data/user/0/com.im.codes/cache/apk-updates/imcodes-1.2.apk',
        sha256: opts.expectedSha256,
        sizeBytes: opts.expectedSizeBytes,
      };
    });
    let permissionGranted = false;
    const installDownloadedApkMock = vi.fn(async () => ({
      status: (permissionGranted ? 'installer_launched' : 'permission_required') as 'installer_launched' | 'permission_required',
    }));
    const plugin: AndroidApkUpdaterPlugin = {
      getAppInfo: vi.fn(async () => ({
        versionCode: 2,
        versionName: '1.1',
        flavor: 'withoutFcm' as const,
        packageName: 'com.im.codes',
        canRequestPackageInstalls: permissionGranted,
      })),
      downloadApk,
      cancelDownload: vi.fn(async () => ({ cancelled: true })),
      installDownloadedApk: installDownloadedApkMock,
      addListener: vi.fn(async (_event, listener) => {
        progressListener = listener;
        return { remove: async () => { progressListener = null; } };
      }),
    };
    setAndroidApkUpdaterPluginForTests(plugin);

    const fetchMock = vi.fn(async (input: RequestInfo | URL) => {
      const url = typeof input === 'string' ? input : input.toString();
      if (url === 'https://srv.imcodes.example/api/downloads/android/manifest') {
        return new Response(JSON.stringify(makeManifestPayload()), {
          status: 200,
          headers: { 'content-type': 'application/json' },
        });
      }
      if (url === 'https://srv.imcodes.example/api/downloads/latest/android-without-fcm?resolve=json') {
        return new Response(JSON.stringify({
          ok: true,
          mode: 'redirect',
          url: 'https://dl.im.codes/master/android/imcodes-without-fcm-latest.apk',
        }), {
          status: 200,
          headers: { 'content-type': 'application/json' },
        });
      }
      throw new Error(`Unexpected URL ${url}`);
    });
    vi.stubGlobal('fetch', fetchMock);

    const done = await checkForAndroidApkUpdates();
    expect(done.state).toBe('downloaded');
    expect(done.flavor).toBe('withoutFcm');
    expect(done.availableVersion).toBe('1.2');
    expect(downloadApk).toHaveBeenCalledWith({
      url: 'https://dl.im.codes/master/android/imcodes-without-fcm-latest.apk',
      expectedSha256: WITHOUT_FCM_SHA,
      expectedSizeBytes: 9000,
      version: '1.2',
    });

    // Permission missing initially -> permission_required
    expect(await installDownloadedAndroidApk()).toBe('permission_required');
    expect(getAndroidApkUpdateStatus().state).toBe('permission_required');

    // User grants unknown-sources permission and returns to foreground -> auto-launches installer
    permissionGranted = true;
    await handleAndroidApkForegroundResume();
    expect(installDownloadedApkMock).toHaveBeenCalledTimes(2);
    expect(getAndroidApkUpdateStatus().state).toBe('downloaded');
  });

  it('matches withFcm flavor exclusively and respects up_to_date when remote versionCode is not newer', async () => {
    setAndroidBridge(true);
    const downloadApk = vi.fn();
    setAndroidApkUpdaterPluginForTests({
      getAppInfo: async () => ({
        versionCode: 3,
        versionName: '1.2',
        flavor: 'withFcm',
        packageName: 'com.im.codes',
        canRequestPackageInstalls: true,
      }),
      downloadApk,
      cancelDownload: async () => ({ cancelled: false }),
      installDownloadedApk: async () => ({ status: 'installer_launched' }),
      addListener: async () => ({ remove: async () => {} }),
    });

    vi.stubGlobal('fetch', vi.fn(async () => new Response(JSON.stringify(makeManifestPayload({ versionCode: 3 })), {
      status: 200,
      headers: { 'content-type': 'application/json' },
    })));

    const result = await checkForAndroidApkUpdates();
    expect(result.state).toBe('up_to_date');
    expect(downloadApk).not.toHaveBeenCalled();
  });

  it('transitions to error on SHA-256 verification failure and resets to available without error on user cancel', async () => {
    setAndroidBridge(true);
    let rejectDownload: ((reason?: unknown) => void) | null = null;
    const plugin: AndroidApkUpdaterPlugin = {
      getAppInfo: async () => ({
        versionCode: 2,
        versionName: '1.1',
        flavor: 'withFcm',
        packageName: 'com.im.codes',
        canRequestPackageInstalls: true,
      }),
      downloadApk: vi.fn(() => new Promise((_, reject) => {
        rejectDownload = reject;
      })),
      cancelDownload: vi.fn(async () => {
        rejectDownload?.(Object.assign(new Error('APK download cancelled'), { code: 'cancelled' }));
        return { cancelled: true };
      }),
      installDownloadedApk: async () => ({ status: 'installer_launched' }),
      addListener: async () => ({ remove: async () => {} }),
    };
    setAndroidApkUpdaterPluginForTests(plugin);

    vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL) => {
      const url = typeof input === 'string' ? input : input.toString();
      if (url.endsWith('/manifest')) {
        return new Response(JSON.stringify(makeManifestPayload()), { status: 200 });
      }
      return new Response(JSON.stringify({ ok: true, mode: 'redirect', url: 'https://dl.im.codes/with-fcm.apk' }), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      });
    }));

    const checkPromise = checkForAndroidApkUpdates();
    await new Promise((r) => setTimeout(r, 10));
    expect(getAndroidApkUpdateStatus().state).toBe('downloading');
    await cancelAndroidApkDownload();
    const cancelledState = await checkPromise;
    expect(cancelledState.state).toBe('available');
    expect(cancelledState.error).toBeNull();

    // Now test forced retry failing with sha256_mismatch
    plugin.downloadApk = vi.fn(async () => {
      throw new Error('sha256_mismatch');
    });
    const errorState = await checkForAndroidApkUpdates({ force: true });
    expect(errorState.state).toBe('error');
    expect(errorState.error).toBe('sha256_mismatch');
  });
});
