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
  isSafeFlavorResolvedUrl,
  resetAndroidApkUpdaterForTests,
  setAndroidApkUpdaterPluginForTests,
  startAndroidApkDownload,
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

function makeManifestPayload(overrides?: {
  version?: string;
  versionCode?: number;
  withFcmDownloadPath?: string;
  withoutFcmDownloadPath?: string;
}) {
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
        downloadPath: overrides?.withFcmDownloadPath ?? '/api/downloads/latest/android-with-fcm',
      },
      withoutFcm: {
        sha256: WITHOUT_FCM_SHA,
        sizeBytes: 9_000,
        downloadPath: overrides?.withoutFcmDownloadPath ?? '/api/downloads/latest/android-without-fcm',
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

  it('checks without auto-downloading, downloads only on explicit user action, and transitions permission_required back to downloaded without auto-launching installer', async () => {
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

    // 1. Check only transitions to `available` and NEVER invokes downloadApk automatically
    const checked = await checkForAndroidApkUpdates();
    expect(checked.state).toBe('available');
    expect(checked.flavor).toBe('withoutFcm');
    expect(checked.availableVersion).toBe('1.2');
    expect(downloadApk).not.toHaveBeenCalled();

    // 2. Explicit user action triggers download + verification
    const done = await startAndroidApkDownload();
    expect(done.state).toBe('downloaded');
    expect(downloadApk).toHaveBeenCalledTimes(1);
    expect(downloadApk).toHaveBeenCalledWith({
      url: 'https://dl.im.codes/master/android/imcodes-without-fcm-latest.apk',
      expectedSha256: WITHOUT_FCM_SHA,
      expectedSizeBytes: 9000,
      version: '1.2',
    });

    // 3. Install attempt without unknown-sources permission returns permission_required
    expect(await installDownloadedAndroidApk()).toBe('permission_required');
    expect(getAndroidApkUpdateStatus().state).toBe('permission_required');

    // 4. Returning from Settings with permission granted transitions to `downloaded` WITHOUT calling installDownloadedApk automatically
    permissionGranted = true;
    await handleAndroidApkForegroundResume();
    expect(installDownloadedApkMock).toHaveBeenCalledTimes(1);
    expect(getAndroidApkUpdateStatus().state).toBe('downloaded');

    // 5. Explicit Install Now confirmation launches installer
    expect(await installDownloadedAndroidApk()).toBe('installer_launched');
    expect(installDownloadedApkMock).toHaveBeenCalledTimes(2);
  });

  it('aborts download permanently when cancelled during URL resolution, ignores late resolve responses, and allows retrying download cleanly', async () => {
    setAndroidBridge(true);
    const downloadApk = vi.fn(async (opts: { expectedSha256: string; expectedSizeBytes: number }) => ({
      filePath: '/data/user/0/com.im.codes/cache/apk-updates/imcodes-1.2.apk',
      sha256: opts.expectedSha256,
      sizeBytes: opts.expectedSizeBytes,
    }));
    setAndroidApkUpdaterPluginForTests({
      getAppInfo: async () => ({
        versionCode: 2,
        versionName: '1.1',
        flavor: 'withFcm',
        packageName: 'com.im.codes',
        canRequestPackageInstalls: true,
      }),
      downloadApk,
      cancelDownload: vi.fn(async () => ({ cancelled: false })),
      installDownloadedApk: async () => ({ status: 'installer_launched' }),
      addListener: async () => ({ remove: async () => {} }),
    });

    let releaseFirstResolve!: (res: Response) => void;
    let resolveAttempt = 0;
    vi.stubGlobal('fetch', vi.fn((input: RequestInfo | URL) => {
      const url = typeof input === 'string' ? input : input.toString();
      if (url.endsWith('/manifest')) {
        return Promise.resolve(new Response(JSON.stringify(makeManifestPayload()), { status: 200 }));
      }
      resolveAttempt += 1;
      if (resolveAttempt === 1) {
        return new Promise<Response>((resolve) => {
          releaseFirstResolve = resolve;
        });
      }
      return Promise.resolve(new Response(JSON.stringify({
        ok: true,
        mode: 'redirect',
        url: 'https://dl.im.codes/master/android/imcodes-with-fcm-latest.apk',
      }), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      }));
    }));

    const checked = await checkForAndroidApkUpdates();
    expect(checked.state).toBe('available');

    // Start download -> pauses inside resolve ?resolve=json fetch
    const firstDownloadPromise = startAndroidApkDownload();
    await new Promise((r) => setTimeout(r, 10));
    expect(getAndroidApkUpdateStatus().state).toBe('downloading');

    // Cancel while resolve ?resolve=json is still pending
    await cancelAndroidApkDownload();
    expect(getAndroidApkUpdateStatus().state).toBe('available');

    // Now release the late HTTP resolve response -> downloadApk MUST NOT be invoked!
    releaseFirstResolve(new Response(JSON.stringify({
      ok: true,
      mode: 'redirect',
      url: 'https://dl.im.codes/master/android/imcodes-with-fcm-latest.apk',
    }), {
      status: 200,
      headers: { 'content-type': 'application/json' },
    }));
    const firstFinal = await firstDownloadPromise;
    expect(firstFinal.state).toBe('available');
    expect(downloadApk).not.toHaveBeenCalled();

    // User clicks Update Now again -> fresh download proceeds normally
    const secondFinal = await startAndroidApkDownload();
    expect(secondFinal.state).toBe('downloaded');
    expect(downloadApk).toHaveBeenCalledTimes(1);
  });

  it('retains retry progress when a cancelled transfer settles late', async () => {
    setAndroidBridge(true);
    let rejectFirstNative!: (reason?: unknown) => void;
    let resolveSecondNative!: (res: { filePath: string; sha256: string; sizeBytes: number }) => void;
    let resolveCancel!: (res: { cancelled: boolean }) => void;
    let downloadCallCount = 0;
    const progressCallbacks: Array<(p: AndroidApkDownloadProgress) => void> = [];

    setAndroidApkUpdaterPluginForTests({
      getAppInfo: async () => ({
        versionCode: 2,
        versionName: '1.1',
        flavor: 'withFcm',
        packageName: 'com.im.codes',
        canRequestPackageInstalls: true,
      }),
      downloadApk: vi.fn(() => {
        downloadCallCount += 1;
        if (downloadCallCount === 1) {
          return new Promise((_, reject) => {
            rejectFirstNative = reject;
          });
        }
        return new Promise((resolve) => {
          resolveSecondNative = resolve;
        });
      }),
      cancelDownload: vi.fn(() => new Promise<{ cancelled: boolean }>((resolve) => {
        resolveCancel = resolve;
      })),
      installDownloadedApk: async () => ({ status: 'installer_launched' }),
      addListener: vi.fn(async (_event, listener) => {
        progressCallbacks.push(listener);
        return { remove: async () => {} };
      }),
    });

    vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL) => {
      const url = typeof input === 'string' ? input : input.toString();
      if (url.endsWith('/manifest')) {
        return new Response(JSON.stringify(makeManifestPayload()), { status: 200 });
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

    expect((await checkForAndroidApkUpdates()).state).toBe('available');

    // Start download #1 (enters native downloadApk)
    const firstPromise = startAndroidApkDownload();
    await new Promise((r) => setTimeout(r, 15));
    expect(downloadCallCount).toBe(1);

    // Begin cancel while native cancelDownload takes a moment to resolve, then immediately start retry #2
    const cancelPromise = cancelAndroidApkDownload();
    expect(getAndroidApkUpdateStatus().state).toBe('available');

    const secondPromise = startAndroidApkDownload();
    await new Promise((r) => setTimeout(r, 15));
    expect(downloadCallCount).toBe(2);
    expect(getAndroidApkUpdateStatus().state).toBe('downloading');

    // Progress on retry #2 arrives cleanly
    progressCallbacks[1]?.({ loadedBytes: 4000, totalBytes: 10000, percent: 40 });
    expect(getAndroidApkUpdateStatus().progress?.percent).toBe(40);

    // Both native cancelDownload resolves AND download #1 rejects late with cancelled/error
    resolveCancel({ cancelled: true });
    await cancelPromise;
    rejectFirstNative(Object.assign(new Error('APK download cancelled'), { code: 'cancelled' }));
    await firstPromise;

    // Retry #2 MUST still be downloading at 40%
    expect(getAndroidApkUpdateStatus().state).toBe('downloading');
    expect(getAndroidApkUpdateStatus().progress?.percent).toBe(40);

    // Finish retry #2
    resolveSecondNative({
      filePath: '/data/user/0/com.im.codes/cache/apk-updates/imcodes-1.2.apk',
      sha256: WITH_FCM_SHA,
      sizeBytes: 10_000,
    });
    const secondResult = await secondPromise;
    expect(secondResult.state).toBe('downloaded');
  });

  it('rejects swapped flavor downloadPath and cross-flavor resolved URL before calling native downloadApk', async () => {
    setAndroidBridge(true);
    const downloadApk = vi.fn();
    setAndroidApkUpdaterPluginForTests({
      getAppInfo: async () => ({
        versionCode: 2,
        versionName: '1.1',
        flavor: 'withoutFcm',
        packageName: 'com.im.codes',
        canRequestPackageInstalls: true,
      }),
      downloadApk,
      cancelDownload: async () => ({ cancelled: false }),
      installDownloadedApk: async () => ({ status: 'installer_launched' }),
      addListener: async () => ({ remove: async () => {} }),
    });

    // Case 1: manifest swaps withoutFcm variant downloadPath to android-with-fcm
    vi.stubGlobal('fetch', vi.fn(async () => new Response(JSON.stringify(makeManifestPayload({
      withoutFcmDownloadPath: '/api/downloads/latest/android-with-fcm',
    })), { status: 200 })));

    const badManifestCheck = await checkForAndroidApkUpdates({ force: true });
    expect(badManifestCheck.state).toBe('error');
    expect(badManifestCheck.error).toBe('flavor_mismatch');
    expect(downloadApk).not.toHaveBeenCalled();

    // Case 2: manifest path matches withoutFcm, but ?resolve=json redirect returns withFcm APK URL
    vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL) => {
      const url = typeof input === 'string' ? input : input.toString();
      if (url.endsWith('/manifest')) {
        return new Response(JSON.stringify(makeManifestPayload()), { status: 200 });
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

    const validCheck = await checkForAndroidApkUpdates({ force: true });
    expect(validCheck.state).toBe('available');
    const badRedirectDownload = await startAndroidApkDownload();
    expect(badRedirectDownload.state).toBe('error');
    expect(badRedirectDownload.error).toBe('flavor_mismatch');
    expect(downloadApk).not.toHaveBeenCalled();

    // Direct target path checks on isSafeFlavorResolvedUrl
    expect(isSafeFlavorResolvedUrl('https://srv.imcodes.example/api/downloads/latest/android-with-fcm', 'withoutFcm')).toBe(false);
    expect(isSafeFlavorResolvedUrl('https://srv.imcodes.example/api/downloads/latest/android-without-fcm?channel=dev', 'withoutFcm')).toBe(true);
    expect(isSafeFlavorResolvedUrl('https://dl.im.codes/releases/dev/android/imcodes-with-fcm-latest.apk', 'withoutFcm')).toBe(false);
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

  it('transitions to error on SHA-256 verification failure', async () => {
    setAndroidBridge(true);
    setAndroidApkUpdaterPluginForTests({
      getAppInfo: async () => ({
        versionCode: 2,
        versionName: '1.1',
        flavor: 'withFcm',
        packageName: 'com.im.codes',
        canRequestPackageInstalls: true,
      }),
      downloadApk: vi.fn(async () => {
        throw new Error('sha256_mismatch');
      }),
      cancelDownload: vi.fn(async () => ({ cancelled: false })),
      installDownloadedApk: async () => ({ status: 'installer_launched' }),
      addListener: async () => ({ remove: async () => {} }),
    });

    vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL) => {
      const url = typeof input === 'string' ? input : input.toString();
      if (url.endsWith('/manifest')) {
        return new Response(JSON.stringify(makeManifestPayload()), { status: 200 });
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

    const checked = await checkForAndroidApkUpdates();
    expect(checked.state).toBe('available');
    const errorState = await startAndroidApkDownload();
    expect(errorState.state).toBe('error');
    expect(errorState.error).toBe('sha256_mismatch');
  });
});
