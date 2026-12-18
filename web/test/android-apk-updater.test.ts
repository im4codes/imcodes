/**
 * @vitest-environment jsdom
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  cancelAndroidApkDownload,
  checkForAndroidApkUpdates,
  confirmPendingAndroidApkInstall,
  getAndroidApkUpdateStatus,
  handleAndroidApkBackgroundTransition,
  handleAndroidApkForegroundResume,
  installDownloadedAndroidApk,
  isAndroidApkAutoInstallBlockedByForeground,
  isAndroidAutoUpdateEnabled,
  isAndroidConnectionMetered,
  isCapacitorAndroid,
  isSafeFlavorResolvedUrl,
  isTrustedApkDownloadOrigin,
  resetAndroidApkUpdaterForTests,
  setAndroidApkRequiredUpdate,
  setAndroidApkUpdaterPluginForTests,
  setAndroidAutoUpdateEnabled,
  startAndroidApkDownload,
  type AndroidApkDownloadProgress,
  type AndroidApkInstallStatusEvent,
  type AndroidApkRecoveredDownload,
  type AndroidApkUpdaterPlugin,
} from '../src/android-apk-updater.js';
import { acquireBackgroundTransferKeepAlive, resetBackgroundTransferKeepAliveForTests } from '../src/background-transfer-keepalive.js';
import * as VoiceInput from '../src/components/VoiceInput.js';
import { getServerUrl } from '../src/native.js';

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
  resetBackgroundTransferKeepAliveForTests();
  delete win.Capacitor;
  vi.restoreAllMocks();
});

afterEach(() => {
  resetAndroidApkUpdaterForTests();
  resetBackgroundTransferKeepAliveForTests();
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

  it('auto-downloads and auto-installs on unmetered network without looping Settings when permission is missing, then installs once permission is granted', async () => {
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
      status: (permissionGranted ? 'session_committed' : 'permission_required') as 'session_committed' | 'permission_required',
      method: 'package_installer' as const,
      requiresUserAction: !permissionGranted,
    }));
    const plugin: AndroidApkUpdaterPlugin = {
      getAppInfo: vi.fn(async () => ({
        versionCode: 2,
        versionName: '1.1',
        flavor: 'withoutFcm' as const,
        packageName: 'com.im.codes',
        canRequestPackageInstalls: permissionGranted,
        isMeteredConnection: false,
      })),
      downloadApk,
      cancelDownload: vi.fn(async () => ({ cancelled: true })),
      installDownloadedApk: installDownloadedApkMock,
      addListener: vi.fn(async (event, listener) => {
        if (event === 'apkDownloadProgress') {
          progressListener = listener as (data: AndroidApkDownloadProgress) => void;
        }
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

    // 1. Check on unmetered network automatically triggers download and then automatic install attempt (without opening Settings automatically)
    const checked = await checkForAndroidApkUpdates();
    expect(checked.state).toBe('available');
    await vi.waitFor(() => {
      expect(getAndroidApkUpdateStatus().state).toBe('permission_required');
    });
    expect(downloadApk).toHaveBeenCalledTimes(1);
    expect(downloadApk).toHaveBeenCalledWith({
      url: 'https://dl.im.codes/master/android/imcodes-without-fcm-latest.apk',
      expectedSha256: WITHOUT_FCM_SHA,
      expectedSizeBytes: 9000,
      version: '1.2',
      expectedServerOrigin: 'https://srv.imcodes.example',
      automatic: true,
    });
    expect(installDownloadedApkMock).toHaveBeenCalledTimes(1);
    expect(installDownloadedApkMock).toHaveBeenLastCalledWith({
      filePath: '/data/user/0/com.im.codes/cache/apk-updates/imcodes-1.2.apk',
      openSettingsOnMissing: false,
    });

    // 2. Returning from Settings while STILL ungranted does NOT loop installDownloadedApk/Settings
    await handleAndroidApkForegroundResume();
    expect(installDownloadedApkMock).toHaveBeenCalledTimes(1);
    expect(getAndroidApkUpdateStatus().state).toBe('permission_required');

    // 3. Explicit tap opens Settings once (openSettingsOnMissing: true)
    await installDownloadedAndroidApk();
    expect(installDownloadedApkMock).toHaveBeenCalledTimes(2);
    expect(installDownloadedApkMock).toHaveBeenLastCalledWith({
      filePath: '/data/user/0/com.im.codes/cache/apk-updates/imcodes-1.2.apk',
      openSettingsOnMissing: true,
    });

    // 4. Returning from Settings with permission granted transitions to installing automatically via PackageInstaller
    permissionGranted = true;
    await handleAndroidApkForegroundResume();
    expect(installDownloadedApkMock).toHaveBeenCalledTimes(3);
    expect(getAndroidApkUpdateStatus().state).toBe('installing');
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

    const checked = await checkForAndroidApkUpdates({ autoDownload: false });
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

    // User clicks Update Now again -> fresh download proceeds normally and launches installer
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
      addListener: vi.fn(async (event, listener) => {
        if (event === 'apkDownloadProgress') {
          progressCallbacks.push(listener as (p: AndroidApkDownloadProgress) => void);
        }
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

    expect((await checkForAndroidApkUpdates({ autoDownload: false })).state).toBe('available');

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

  it('falls back to safe HTTPS fallbackManifestUrl on HTTP 503, parses R2 latest.json files, and completes download with SHA-256 verification', async () => {
    setAndroidBridge(true);
    const downloadApk = vi.fn(async (opts: { url: string; expectedSha256: string; expectedSizeBytes: number; version?: string }) => ({
      filePath: '/data/user/0/com.im.codes/cache/apk-updates/imcodes-1.3.apk',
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

    const requestedUrls: string[] = [];
    vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL) => {
      const url = typeof input === 'string' ? input : input.toString();
      requestedUrls.push(url);
      if (url === 'https://srv.imcodes.example/api/downloads/android/manifest') {
        return new Response(JSON.stringify({
          error: 'manifest_unavailable',
          channel: 'dev',
          fallbackManifestUrl: 'https://dl.im.codes/dev/android/latest.json',
        }), { status: 503, headers: { 'content-type': 'application/json' } });
      }
      if (url === 'https://dl.im.codes/dev/android/latest.json') {
        return new Response(JSON.stringify({
          schemaVersion: 1,
          tag: 'android-dev-v1.3',
          version: '1.3',
          versionCode: 5,
          updatedAt: '2026-12-11T00:00:00Z',
          files: {
            withFcm: { filename: 'imcodes-with-fcm-latest.apk', sha256: WITH_FCM_SHA, sizeBytes: 12_345 },
            withoutFcm: { filename: 'imcodes-without-fcm-latest.apk', sha256: WITHOUT_FCM_SHA, sizeBytes: 11_111 },
          },
        }), { status: 200, headers: { 'content-type': 'application/json' } });
      }
      if (url === 'https://srv.imcodes.example/api/downloads/latest/android-with-fcm?channel=dev&resolve=json') {
        return new Response(JSON.stringify({
          ok: true,
          mode: 'redirect',
          url: 'https://dl.im.codes/dev/android/imcodes-with-fcm-latest.apk',
        }), { status: 200, headers: { 'content-type': 'application/json' } });
      }
      throw new Error(`Unexpected URL ${url}`);
    }));

    const checked = await checkForAndroidApkUpdates({ autoDownload: false });
    expect(checked.state).toBe('available');
    expect(checked.availableVersion).toBe('1.3');
    expect(checked.availableVersionCode).toBe(5);
    expect(requestedUrls).toEqual([
      'https://srv.imcodes.example/api/downloads/android/manifest',
      'https://dl.im.codes/dev/android/latest.json',
    ]);

    const done = await startAndroidApkDownload();
    expect(done.state).toBe('downloaded');
    expect(downloadApk).toHaveBeenCalledWith({
      url: 'https://dl.im.codes/dev/android/imcodes-with-fcm-latest.apk',
      expectedSha256: WITH_FCM_SHA,
      expectedSizeBytes: 12_345,
      version: '1.3',
      expectedServerOrigin: 'https://srv.imcodes.example',
      automatic: false,
    });
  });

  it('rejects unsafe fallbackManifestUrl values, malformed R2 fallback payloads, 404 fallbacks, and both-failed fallback checks cleanly', async () => {
    setAndroidBridge(true);
    setAndroidApkUpdaterPluginForTests({
      getAppInfo: async () => ({
        versionCode: 2,
        versionName: '1.1',
        flavor: 'withoutFcm',
        packageName: 'com.im.codes',
        canRequestPackageInstalls: true,
      }),
      downloadApk: vi.fn(),
      cancelDownload: vi.fn(async () => ({ cancelled: false })),
      installDownloadedApk: async () => ({ status: 'installer_launched' }),
      addListener: async () => ({ remove: async () => {} }),
    });

    // 1. Unsafe fallback URLs (http, untrusted host, credentialed URL) MUST NOT be fetched
    for (const unsafeUrl of [
      'http://dl.im.codes/dev/android/latest.json',
      'https://evil.example/dev/android/latest.json',
      'https://user:pass@dl.im.codes/dev/android/latest.json',
    ]) {
      const fetchSpy = vi.fn(async () => new Response(JSON.stringify({
        error: 'manifest_unavailable',
        channel: 'dev',
        fallbackManifestUrl: unsafeUrl,
      }), { status: 503, headers: { 'content-type': 'application/json' } }));
      vi.stubGlobal('fetch', fetchSpy);

      const res = await checkForAndroidApkUpdates({ force: true });
      expect(res.state).toBe('error');
      expect(res.error).toBe('HTTP 503');
      expect(fetchSpy).toHaveBeenCalledTimes(1);
    }

    // 2. 404 never triggers fallback even if a body contains fallbackManifestUrl
    const notFoundFetch = vi.fn(async () => new Response(JSON.stringify({
      error: 'not_found',
      fallbackManifestUrl: 'https://dl.im.codes/dev/android/latest.json',
    }), { status: 404, headers: { 'content-type': 'application/json' } }));
    vi.stubGlobal('fetch', notFoundFetch);
    const res404 = await checkForAndroidApkUpdates({ force: true });
    expect(res404.state).toBe('error');
    expect(res404.error).toBe('HTTP 404');
    expect(notFoundFetch).toHaveBeenCalledTimes(1);

    // 3. Invalid R2 fallback payload (invalid sha256 or non-positive sizeBytes) -> rejects cleanly as error
    for (const badFiles of [
      { withFcm: { sha256: 'not-hex', sizeBytes: 100 }, withoutFcm: { sha256: WITHOUT_FCM_SHA, sizeBytes: 100 } },
      { withFcm: { sha256: WITH_FCM_SHA, sizeBytes: 100 }, withoutFcm: { sha256: WITHOUT_FCM_SHA, sizeBytes: 0 } },
    ]) {
      vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL) => {
        const url = typeof input === 'string' ? input : input.toString();
        if (url.endsWith('/manifest')) {
          return new Response(JSON.stringify({
            error: 'manifest_unavailable',
            channel: 'master',
            fallbackManifestUrl: 'https://dl.im.codes/master/android/latest.json',
          }), { status: 503 });
        }
        return new Response(JSON.stringify({
          schemaVersion: 1,
          tag: 'android-v1.3',
          version: '1.3',
          versionCode: 5,
          updatedAt: '2026-12-11T00:00:00Z',
          files: badFiles,
        }), { status: 200 });
      }));
      const badRes = await checkForAndroidApkUpdates({ force: true });
      expect(badRes.state).toBe('error');
      expect(badRes.error).toBe('HTTP 503');
    }

    // 4. Both server 503 and fallback network error -> surfaces clean error state
    vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL) => {
      const url = typeof input === 'string' ? input : input.toString();
      if (url.endsWith('/manifest')) {
        return new Response(JSON.stringify({
          error: 'manifest_unavailable',
          channel: 'master',
          fallbackManifestUrl: 'https://acct123.r2.cloudflarestorage.com/artifacts/master/android/latest.json',
        }), { status: 503 });
      }
      throw new Error('network_down');
    }));
    const failedBoth = await checkForAndroidApkUpdates({ force: true });
    expect(failedBoth.state).toBe('error');
    expect(failedBoth.error).toBe('HTTP 503');
  });

  it('prefers direct dl.im.codes/<channel>/android/latest.json first once channel is known/cached/inferred and falls back to server on direct error', async () => {
    setAndroidBridge(true);
    let currentVersionName = '1.1';
    const downloadApk = vi.fn(async (opts: { url: string; expectedSha256: string; expectedSizeBytes: number; version?: string }) => ({
      filePath: '/data/user/0/com.im.codes/cache/apk-updates/imcodes-1.4.apk',
      sha256: opts.expectedSha256,
      sizeBytes: opts.expectedSizeBytes,
    }));
    const plugin: AndroidApkUpdaterPlugin = {
      getAppInfo: async () => ({
        versionCode: 2,
        versionName: currentVersionName,
        flavor: 'withFcm',
        packageName: 'com.im.codes',
        canRequestPackageInstalls: true,
      }),
      downloadApk,
      cancelDownload: vi.fn(async () => ({ cancelled: false })),
      installDownloadedApk: async () => ({ status: 'installer_launched' }),
      addListener: async () => ({ remove: async () => {} }),
    };
    setAndroidApkUpdaterPluginForTests(plugin);

    // 1. First cold check receives 503 with { channel: 'dev', fallbackManifestUrl } -> caches channel & falls back directly
    const phase1Urls: string[] = [];
    vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL) => {
      const url = typeof input === 'string' ? input : input.toString();
      phase1Urls.push(url);
      if (url === 'https://srv.imcodes.example/api/downloads/android/manifest') {
        return new Response(JSON.stringify({
          error: 'manifest_unavailable',
          channel: 'dev',
          fallbackManifestUrl: 'https://dl.im.codes/dev/android/latest.json',
        }), { status: 503, headers: { 'content-type': 'application/json' } });
      }
      if (url === 'https://dl.im.codes/dev/android/latest.json') {
        return new Response(JSON.stringify({
          schemaVersion: 1,
          tag: 'android-dev-v1.4',
          version: '1.4',
          versionCode: 6,
          updatedAt: '2026-12-11T01:00:00Z',
          files: {
            withFcm: { filename: 'imcodes-with-fcm-latest.apk', sha256: WITH_FCM_SHA, sizeBytes: 15_000 },
            withoutFcm: { filename: 'imcodes-without-fcm-latest.apk', sha256: WITHOUT_FCM_SHA, sizeBytes: 14_000 },
          },
        }), { status: 200, headers: { 'content-type': 'application/json' } });
      }
      throw new Error(`Unexpected URL ${url}`);
    }));

    expect((await checkForAndroidApkUpdates({ autoDownload: false })).state).toBe('available');
    expect(phase1Urls).toEqual([
      'https://srv.imcodes.example/api/downloads/android/manifest',
      'https://dl.im.codes/dev/android/latest.json',
    ]);

    // 2. Subsequent check on same server goes DIRECTLY to dl.im.codes/dev/android/latest.json FIRST without touching server /manifest
    const phase2Urls: string[] = [];
    vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL) => {
      const url = typeof input === 'string' ? input : input.toString();
      phase2Urls.push(url);
      if (url === 'https://dl.im.codes/dev/android/latest.json') {
        return new Response(JSON.stringify({
          schemaVersion: 1,
          tag: 'android-dev-v1.4',
          version: '1.4',
          versionCode: 6,
          updatedAt: '2026-12-11T01:00:00Z',
          files: {
            withFcm: { filename: 'imcodes-with-fcm-latest.apk', sha256: WITH_FCM_SHA, sizeBytes: 15_000 },
            withoutFcm: { filename: 'imcodes-without-fcm-latest.apk', sha256: WITHOUT_FCM_SHA, sizeBytes: 14_000 },
          },
        }), { status: 200 });
      }
      throw new Error(`Server manifest should not have been called: ${url}`);
    }));

    const cachedDirect = await checkForAndroidApkUpdates({ force: true, autoDownload: false });
    expect(cachedDirect.state).toBe('available');
    expect(cachedDirect.availableVersion).toBe('1.4');
    expect(phase2Urls).toEqual(['https://dl.im.codes/dev/android/latest.json']);

    // 3. Cached channel is isolated per server origin: srv-b has no cached channel so it still queries srv-b/manifest
    vi.mocked(getServerUrl).mockResolvedValueOnce('https://srv-b.imcodes.example');
    const srvBUrls: string[] = [];
    vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL) => {
      const url = typeof input === 'string' ? input : input.toString();
      srvBUrls.push(url);
      if (url === 'https://srv-b.imcodes.example/api/downloads/android/manifest') {
        return new Response(JSON.stringify(makeManifestPayload({ version: '1.5', versionCode: 7 })), {
          status: 200,
          headers: { 'content-type': 'application/json', 'x-imcodes-release-channel': 'master' },
        });
      }
      throw new Error(`Unexpected URL ${url}`);
    }));
    const srvBRes = await checkForAndroidApkUpdates({ force: true, autoDownload: false });
    expect(srvBRes.state).toBe('available');
    expect(srvBRes.availableVersion).toBe('1.5');
    expect(srvBUrls).toEqual(['https://srv-b.imcodes.example/api/downloads/android/manifest']);

    // 4. Cold check with inferred `-dev` versionName tries dl.im.codes/dev FIRST; if direct fails, falls back to server /manifest
    resetAndroidApkUpdaterForTests();
    setAndroidApkUpdaterPluginForTests(plugin);
    currentVersionName = '1.2.0-dev.4';
    const fallbackFromDirectUrls: string[] = [];
    vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL) => {
      const url = typeof input === 'string' ? input : input.toString();
      fallbackFromDirectUrls.push(url);
      if (url === 'https://dl.im.codes/dev/android/latest.json') {
        throw new Error('direct_cdn_blocked');
      }
      if (url === 'https://srv.imcodes.example/api/downloads/android/manifest') {
        return new Response(JSON.stringify(makeManifestPayload({ version: '1.6', versionCode: 8 })), { status: 200 });
      }
      throw new Error(`Unexpected URL ${url}`);
    }));
    const fallbackRes = await checkForAndroidApkUpdates({ force: true, autoDownload: false });
    expect(fallbackRes.state).toBe('available');
    expect(fallbackRes.availableVersion).toBe('1.6');
    expect(fallbackFromDirectUrls).toEqual([
      'https://dl.im.codes/dev/android/latest.json',
      'https://srv.imcodes.example/api/downloads/android/manifest',
    ]);

    // 5. Explicit channel option connects directly to dl.im.codes/<channel>/android/latest.json first
    const explicitUrls: string[] = [];
    vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL) => {
      const url = typeof input === 'string' ? input : input.toString();
      explicitUrls.push(url);
      if (url === 'https://dl.im.codes/master/android/latest.json') {
        return new Response(JSON.stringify({
          schemaVersion: 1,
          tag: 'android-v1.7',
          version: '1.7',
          versionCode: 9,
          updatedAt: '2026-12-11T02:00:00Z',
          files: {
            withFcm: { filename: 'imcodes-with-fcm-latest.apk', sha256: WITH_FCM_SHA, sizeBytes: 16_000 },
            withoutFcm: { filename: 'imcodes-without-fcm-latest.apk', sha256: WITHOUT_FCM_SHA, sizeBytes: 15_000 },
          },
        }), { status: 200 });
      }
      throw new Error(`Unexpected URL ${url}`);
    }));
    const explicitRes = await checkForAndroidApkUpdates({ force: true, channel: 'master', autoDownload: false });
    expect(explicitRes.state).toBe('available');
    expect(explicitRes.availableVersion).toBe('1.7');
    expect(explicitUrls).toEqual(['https://dl.im.codes/master/android/latest.json']);
  });

  it('survives full 10s server upstream R2 timeout with AbortSignal before falling back cleanly to 503 fallbackManifestUrl, and still aborts cleanly when exceeding server deadline', async () => {
    vi.useFakeTimers();
    try {
      setAndroidBridge(true);
      setAndroidApkUpdaterPluginForTests({
        getAppInfo: async () => ({
          versionCode: 2,
          versionName: '1.1',
          flavor: 'withFcm',
          packageName: 'com.im.codes',
          canRequestPackageInstalls: true,
        }),
        downloadApk: vi.fn(),
        cancelDownload: vi.fn(async () => ({ cancelled: false })),
        installDownloadedApk: async () => ({ status: 'installer_launched' }),
        addListener: async () => ({ remove: async () => {} }),
      });

      const observedUrls: string[] = [];
      let serverDelayMs = 10_050;
      vi.stubGlobal('fetch', vi.fn((input: RequestInfo | URL, init?: RequestInit) => {
        const url = typeof input === 'string' ? input : input.toString();
        observedUrls.push(url);
        return new Promise<Response>((resolve, reject) => {
          const signal = init?.signal;
          const onAbort = () => reject(new DOMException('The operation was aborted', 'AbortError'));
          if (signal?.aborted) {
            onAbort();
            return;
          }
          signal?.addEventListener('abort', onAbort, { once: true });

          if (url === 'https://srv.imcodes.example/api/downloads/android/manifest') {
            setTimeout(() => {
              signal?.removeEventListener('abort', onAbort);
              resolve(new Response(JSON.stringify({
                error: 'manifest_unavailable',
                channel: 'dev',
                fallbackManifestUrl: 'https://dl.im.codes/dev/android/latest.json',
              }), { status: 503, headers: { 'content-type': 'application/json' } }));
            }, serverDelayMs);
            return;
          }
          if (url === 'https://dl.im.codes/dev/android/latest.json') {
            setTimeout(() => {
              signal?.removeEventListener('abort', onAbort);
              resolve(new Response(JSON.stringify({
                schemaVersion: 1,
                tag: 'android-dev-v1.8',
                version: '1.8',
                versionCode: 10,
                updatedAt: '2026-12-11T03:00:00Z',
                files: {
                  withFcm: { filename: 'imcodes-with-fcm-latest.apk', sha256: WITH_FCM_SHA, sizeBytes: 17_000 },
                  withoutFcm: { filename: 'imcodes-without-fcm-latest.apk', sha256: WITHOUT_FCM_SHA, sizeBytes: 16_000 },
                },
              }), { status: 200 }));
            }, 100);
            return;
          }
          reject(new Error(`Unexpected URL ${url}`));
        });
      }));

      // Cold install (`versionName: '1.1'`, empty localStorage): server responds at 10,050ms (> 10s R2 timeout).
      // Client server deadline (15s) keeps the request alive so 503 fallbackManifestUrl still resolves to available!
      const slowCheckPromise = checkForAndroidApkUpdates({ autoDownload: false });
      await vi.advanceTimersByTimeAsync(10_200);
      const slowCheckResult = await slowCheckPromise;
      expect(slowCheckResult.state).toBe('available');
      expect(slowCheckResult.availableVersion).toBe('1.8');
      expect(observedUrls).toEqual([
        'https://srv.imcodes.example/api/downloads/android/manifest',
        'https://dl.im.codes/dev/android/latest.json',
      ]);

      // Reset cache and simulate an unresponsive server exceeding even the 15s deadline -> bounded abort error
      resetAndroidApkUpdaterForTests();
      setAndroidApkUpdaterPluginForTests({
        getAppInfo: async () => ({
          versionCode: 2,
          versionName: '1.1',
          flavor: 'withFcm',
          packageName: 'com.im.codes',
          canRequestPackageInstalls: true,
        }),
        downloadApk: vi.fn(),
        cancelDownload: vi.fn(async () => ({ cancelled: false })),
        installDownloadedApk: async () => ({ status: 'installer_launched' }),
        addListener: async () => ({ remove: async () => {} }),
      });
      serverDelayMs = 20_000;
      const deadCheckPromise = checkForAndroidApkUpdates({ autoDownload: false });
      await vi.advanceTimersByTimeAsync(15_100);
      const deadCheckResult = await deadCheckPromise;
      expect(deadCheckResult.state).toBe('error');
      expect(deadCheckResult.error).toContain('abort');
    } finally {
      vi.useRealTimers();
    }
  });

  it('pauses auto-download on cellular/metered networks and when user disables auto-update, resuming on unmetered or re-enable', async () => {
    setAndroidBridge(true);
    let isMetered = true;
    const downloadApk = vi.fn(async (opts: { expectedSha256: string; expectedSizeBytes: number }) => ({
      filePath: '/data/user/0/com.im.codes/cache/apk-updates/imcodes-1.2.apk',
      sha256: opts.expectedSha256,
      sizeBytes: opts.expectedSizeBytes,
    }));
    const installMock = vi.fn(async () => ({ status: 'session_committed' as const, method: 'package_installer' as const }));
    setAndroidApkUpdaterPluginForTests({
      getAppInfo: async () => ({
        versionCode: 2,
        versionName: '1.1',
        flavor: 'withoutFcm',
        packageName: 'com.im.codes',
        canRequestPackageInstalls: true,
        isMeteredConnection: isMetered,
      }),
      downloadApk,
      cancelDownload: async () => ({ cancelled: false }),
      installDownloadedApk: installMock,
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
        url: 'https://dl.im.codes/master/android/imcodes-without-fcm-latest.apk',
      }), { status: 200, headers: { 'content-type': 'application/json' } });
    }));

    // 1. Metered connection keeps state `available` without calling downloadApk
    const meteredRes = await checkForAndroidApkUpdates();
    expect(meteredRes.state).toBe('available');
    expect(meteredRes.isMeteredConnection).toBe(true);
    expect(meteredRes.autoInstallDeferredReason).toBe('metered');
    await new Promise((r) => setTimeout(r, 10));
    expect(downloadApk).not.toHaveBeenCalled();

    // 2. Unmetered network + user disabled auto-update toggle also skips auto-download
    isMetered = false;
    setAndroidAutoUpdateEnabled(false);
    expect(isAndroidAutoUpdateEnabled()).toBe(false);
    const toggleOffRes = await checkForAndroidApkUpdates({ force: true });
    expect(toggleOffRes.state).toBe('available');
    expect(toggleOffRes.autoUpdateEnabled).toBe(false);
    await new Promise((r) => setTimeout(r, 10));
    expect(downloadApk).not.toHaveBeenCalled();

    // 3. Re-enabling toggle triggers auto-download + auto-install
    setAndroidAutoUpdateEnabled(true);
    expect(isAndroidAutoUpdateEnabled()).toBe(true);
    await vi.waitFor(() => {
      expect(downloadApk).toHaveBeenCalledTimes(1);
      expect(installMock).toHaveBeenCalledTimes(1);
    });
    expect(getAndroidApkUpdateStatus().state).toBe('installing');
  });

  it('defers automatic install during active voice recording, file transfer, or session input and triggers upon background transition while honoring required override', async () => {
    setAndroidBridge(true);
    const installMock = vi.fn(async () => ({ status: 'session_committed' as const, method: 'package_installer' as const }));
    let installStatusListener: ((ev: AndroidApkInstallStatusEvent) => void) | null = null;
    setAndroidApkUpdaterPluginForTests({
      getAppInfo: async () => ({
        versionCode: 2,
        versionName: '1.1',
        flavor: 'withFcm',
        packageName: 'com.im.codes',
        canRequestPackageInstalls: true,
        isMeteredConnection: false,
      }),
      downloadApk: async (opts) => ({
        filePath: '/data/user/0/com.im.codes/cache/apk-updates/imcodes-1.2.apk',
        sha256: opts.expectedSha256,
        sizeBytes: opts.expectedSizeBytes,
      }),
      cancelDownload: async () => ({ cancelled: false }),
      installDownloadedApk: installMock,
      addListener: async (ev, cb) => {
        if (ev === 'apkInstallStatusChanged') {
          installStatusListener = cb as (e: AndroidApkInstallStatusEvent) => void;
        }
        return { remove: async () => {} };
      },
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
      }), { status: 200, headers: { 'content-type': 'application/json' } });
    }));

    // Simulate active file transfer while update auto-downloads
    const releaseTransfer = acquireBackgroundTransferKeepAlive();
    await checkForAndroidApkUpdates();
    await vi.waitFor(() => {
      expect(getAndroidApkUpdateStatus().state).toBe('downloaded');
      expect(getAndroidApkUpdateStatus().autoInstallDeferredReason).toBe('busy');
    });
    expect(installMock).not.toHaveBeenCalled();

    // Active voice recording also blocks auto-install (even with required flag)
    releaseTransfer();
    const voiceSpy = vi.spyOn(VoiceInput, 'getActiveVoiceService').mockReturnValue({ active: true } as never);
    setAndroidApkRequiredUpdate(true);
    expect(isAndroidApkAutoInstallBlockedByForeground()).toEqual({ blocked: true, reason: 'voice' });
    await handleAndroidApkBackgroundTransition();
    expect(installMock).not.toHaveBeenCalled();

    // Once voice recording stops and app enters background, deferred auto-install runs automatically
    voiceSpy.mockReturnValue(null);
    await handleAndroidApkBackgroundTransition();
    expect(installMock).toHaveBeenCalledTimes(1);
    expect(getAndroidApkUpdateStatus().state).toBe('installing');

    // Cancellation from PackageInstaller preserves cached APK without auto-looping
    installStatusListener?.({
      status: 'cancelled',
      filePath: '/data/user/0/com.im.codes/cache/apk-updates/imcodes-1.2.apk',
    });
    expect(getAndroidApkUpdateStatus().state).toBe('downloaded');
    expect(getAndroidApkUpdateStatus().downloadedFilePath).toBe('/data/user/0/com.im.codes/cache/apk-updates/imcodes-1.2.apk');
  });

  it('disables updates for Play Store installs, blocks untrusted resolved URLs, and recovers pending_user_action in foreground', async () => {
    setAndroidBridge(true);
    const confirmMock = vi.fn(async () => ({ status: 'confirmation_launched', method: 'package_installer' as const }));
    const fetchSpy = vi.fn();
    vi.stubGlobal('fetch', fetchSpy);

    // 1. Play Store managed install -> immediately unavailable, 0 network fetches
    setAndroidApkUpdaterPluginForTests({
      getAppInfo: async () => ({
        versionCode: 2,
        versionName: '1.1',
        flavor: 'withFcm',
        packageName: 'com.im.codes',
        canRequestPackageInstalls: true,
        isPlayStoreManaged: true,
        installerPackageName: 'com.android.vending',
      }),
      downloadApk: vi.fn(),
      cancelDownload: async () => ({ cancelled: false }),
      installDownloadedApk: vi.fn(),
      addListener: async () => ({ remove: async () => {} }),
    });
    expect((await checkForAndroidApkUpdates()).state).toBe('unavailable');
    expect(fetchSpy).not.toHaveBeenCalled();

    // 2. Trusted origin validation rejects evil.example, wildcard R2 tenants, wrong ports, and untrusted same-origin paths
    expect(isTrustedApkDownloadOrigin('https://dl.im.codes/master/android/imcodes-with-fcm-latest.apk', 'https://srv.imcodes.example')).toBe(true);
    expect(isTrustedApkDownloadOrigin('https://srv.imcodes.example/api/downloads/latest/android-with-fcm', 'https://srv.imcodes.example', 'withFcm')).toBe(true);
    expect(isTrustedApkDownloadOrigin('https://evil.example/imcodes-with-fcm-latest.apk', 'https://srv.imcodes.example')).toBe(false);
    expect(isTrustedApkDownloadOrigin('https://other-tenant.r2.cloudflarestorage.com/master/android/imcodes-with-fcm-latest.apk', 'https://srv.imcodes.example')).toBe(false);
    expect(isTrustedApkDownloadOrigin('https://other.r2.dev/master/android/imcodes-with-fcm-latest.apk', 'https://srv.imcodes.example')).toBe(false);
    expect(isTrustedApkDownloadOrigin('https://srv.imcodes.example:8443/api/downloads/latest/android-with-fcm', 'https://srv.imcodes.example')).toBe(false);
    expect(isTrustedApkDownloadOrigin('https://dl.im.codes:8443/master/android/imcodes-with-fcm-latest.apk', 'https://srv.imcodes.example')).toBe(false);
    expect(isTrustedApkDownloadOrigin('https://srv.imcodes.example/other/imcodes-with-fcm-latest.apk', 'https://srv.imcodes.example')).toBe(false);

    // 3. Process recovery restores pending_user_action without re-downloading and launches foreground confirm once
    resetAndroidApkUpdaterForTests();
    setAndroidBridge(true);
    setAndroidApkUpdaterPluginForTests({
      getAppInfo: async () => ({
        versionCode: 2,
        versionName: '1.1',
        flavor: 'withFcm',
        packageName: 'com.im.codes',
        canRequestPackageInstalls: true,
        isAutoDownloadNetworkEligible: true,
        recoveredDownload: {
          filePath: '/data/user/0/com.im.codes/cache/apk-updates/imcodes-1.2.apk',
          sha256: WITH_FCM_SHA,
          sizeBytes: 10_000,
          version: '1.2',
          versionCode: 3,
          installState: 'pending_user_action',
          hasPendingConfirmationIntent: true,
        },
      }),
      downloadApk: vi.fn(),
      cancelDownload: async () => ({ cancelled: false }),
      installDownloadedApk: vi.fn(async () => ({ status: 'installer_launched' })),
      confirmPendingUserAction: confirmMock,
      addListener: async () => ({ remove: async () => {} }),
    });
    vi.stubGlobal('fetch', vi.fn(async () => new Response(JSON.stringify(makeManifestPayload()), { status: 200 })));

    const recovered = await checkForAndroidApkUpdates();
    expect(recovered.state).toBe('pending_user_action');
    expect(recovered.downloadedFilePath).toBe('/data/user/0/com.im.codes/cache/apk-updates/imcodes-1.2.apk');

    await handleAndroidApkForegroundResume();
    await handleAndroidApkForegroundResume();
    expect(confirmMock).toHaveBeenCalledTimes(1);

    expect(await confirmPendingAndroidApkInstall()).toBe(true);
    expect(confirmMock).toHaveBeenCalledTimes(2);
  });

  it('blocks auto-download on unmetered cellular/unknown network, aborts during async resolve/transfer on cellular switch, and retries on Wi-Fi recovery', async () => {
    setAndroidBridge(true);
    let networkEligible = true;
    let connType: string | undefined = 'wifi';
    const connListeners = new Set<() => void>();
    const origNav = (globalThis as { navigator?: unknown }).navigator;
    Object.defineProperty(globalThis, 'navigator', {
      configurable: true,
      value: {
        ...(origNav && typeof origNav === 'object' ? origNav : {}),
        connection: {
          get type() { return connType; },
          saveData: false,
          addEventListener: (_ev: string, cb: () => void) => connListeners.add(cb),
          removeEventListener: (_ev: string, cb: () => void) => connListeners.delete(cb),
        },
      },
    });

    try {
      const downloadApk = vi.fn(async (opts: { expectedSha256: string; expectedSizeBytes: number }) => ({
        filePath: '/data/user/0/com.im.codes/cache/apk-updates/imcodes-1.2.apk',
        sha256: opts.expectedSha256,
        sizeBytes: opts.expectedSizeBytes,
      }));
      const cancelDownloadMock = vi.fn(async () => ({ cancelled: true }));
      const installMock = vi.fn(async () => ({ status: 'session_committed' as const, method: 'package_installer' as const, sessionId: 33 }));

      setAndroidApkUpdaterPluginForTests({
        getAppInfo: async () => ({
          versionCode: 2,
          versionName: '1.1',
          flavor: 'withFcm',
          packageName: 'com.im.codes',
          canRequestPackageInstalls: true,
          isAutoDownloadNetworkEligible: networkEligible,
          isMeteredConnection: !networkEligible,
        }),
        downloadApk,
        cancelDownload: cancelDownloadMock,
        installDownloadedApk: installMock,
        addListener: async () => ({ remove: async () => {} }),
      });

      let releaseResolve!: (res: Response) => void;
      let resolveCount = 0;
      vi.stubGlobal('fetch', vi.fn((input: RequestInfo | URL) => {
        const url = typeof input === 'string' ? input : input.toString();
        if (url.endsWith('/manifest')) {
          return Promise.resolve(new Response(JSON.stringify(makeManifestPayload()), { status: 200 }));
        }
        resolveCount += 1;
        if (resolveCount === 1) {
          return new Promise<Response>((resolve) => { releaseResolve = resolve; });
        }
        return Promise.resolve(new Response(JSON.stringify({
          ok: true,
          mode: 'redirect',
          url: 'https://dl.im.codes/master/android/imcodes-with-fcm-latest.apk',
        }), { status: 200, headers: { 'content-type': 'application/json' } }));
      }));

      // 1. Unmetered cellular & unknown network both fail closed (block auto-download)
      connType = undefined;
      expect(isAndroidConnectionMetered(null)).toBe(true);
      connType = 'cellular';
      networkEligible = true;
      const cellRes = await checkForAndroidApkUpdates();
      expect(cellRes.state).toBe('available');
      expect(cellRes.isMeteredConnection).toBe(true);
      await new Promise((r) => setTimeout(r, 10));
      expect(downloadApk).not.toHaveBeenCalled();

      // 2. Switching to Wi-Fi triggers auto-download, then flipping to cellular during ?resolve=json aborts before native downloadApk!
      const { startAndroidApkUpdateMonitoring } = await import('../src/android-apk-updater.js');
      const stopMonitor = startAndroidApkUpdateMonitoring();
      connType = 'wifi';
      networkEligible = true;
      for (const cb of connListeners) cb();
      await vi.waitFor(() => {
        expect(resolveCount).toBe(1);
      });

      networkEligible = false;
      connType = 'cellular';
      releaseResolve(new Response(JSON.stringify({
        ok: true,
        mode: 'redirect',
        url: 'https://dl.im.codes/master/android/imcodes-with-fcm-latest.apk',
      }), { status: 200, headers: { 'content-type': 'application/json' } }));

      await vi.waitFor(() => {
        expect(getAndroidApkUpdateStatus().state).toBe('available');
        expect(getAndroidApkUpdateStatus().autoInstallDeferredReason).toBe('metered');
      });
      expect(downloadApk).not.toHaveBeenCalled();

      // 3. Restoring Wi-Fi retries the SAME version automatically!
      connType = 'wifi';
      networkEligible = true;
      for (const cb of connListeners) cb();
      await vi.waitFor(() => {
        expect(downloadApk).toHaveBeenCalledTimes(1);
        expect(installMock).toHaveBeenCalledTimes(1);
      });
      stopMonitor();
    } finally {
      Object.defineProperty(globalThis, 'navigator', { configurable: true, value: origNav });
    }
  });

  it('enforces busy protection for real running session DOM and manual-download-to-recording transition, background deferral, session single-flight, stale callbacks, and process recovery', async () => {
    setAndroidBridge(true);
    let resolveInstallCall!: (res: { status: 'session_committed'; method: 'package_installer'; sessionId: number }) => void;
    const installMock = vi.fn(() => new Promise<{ status: 'session_committed'; method: 'package_installer'; sessionId: number }>((resolve) => {
      resolveInstallCall = resolve;
    }));
    const confirmMock = vi.fn(async () => ({ status: 'permission_required' }));
    let installStatusListener: ((ev: AndroidApkInstallStatusEvent) => void) | null = null;

    setAndroidApkUpdaterPluginForTests({
      getAppInfo: async () => ({
        versionCode: 2,
        versionName: '1.1',
        flavor: 'withFcm',
        packageName: 'com.im.codes',
        canRequestPackageInstalls: true,
        isAutoDownloadNetworkEligible: false,
        isMeteredConnection: true,
      }),
      downloadApk: async (opts) => ({
        filePath: '/data/user/0/com.im.codes/cache/apk-updates/imcodes-1.2.apk',
        sha256: opts.expectedSha256,
        sizeBytes: opts.expectedSizeBytes,
      }),
      cancelDownload: async () => ({ cancelled: false }),
      installDownloadedApk: installMock,
      confirmPendingUserAction: confirmMock,
      addListener: async (ev, cb) => {
        if (ev === 'apkInstallStatusChanged') {
          installStatusListener = cb as (e: AndroidApkInstallStatusEvent) => void;
        }
        return { remove: async () => {} };
      },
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
      }), { status: 200, headers: { 'content-type': 'application/json' } });
    }));

    // 1. Real running session button (.shortcut-btn-stop.is-running) blocks auto-install even with no focused input!
    const stopBtn = document.createElement('button');
    stopBtn.className = 'shortcut-btn shortcut-btn-icon shortcut-btn-stop is-running';
    document.body.appendChild(stopBtn);
    try {
      expect((await checkForAndroidApkUpdates()).state).toBe('available');
      // Manual download click while running -> download completes, post-download install STILL respects busy guard!
      const manualResult = await startAndroidApkDownload();
      expect(manualResult.state).toBe('downloaded');
      expect(manualResult.autoInstallDeferredReason).toBe('busy');
      expect(installMock).not.toHaveBeenCalled();
    } finally {
      stopBtn.remove();
    }

    // 2. Concurrent background triggers before first await share ONE single-flight native install call
    const bg1 = handleAndroidApkBackgroundTransition();
    const bg2 = handleAndroidApkBackgroundTransition();
    await new Promise((r) => setTimeout(r, 15));
    expect(installMock).toHaveBeenCalledTimes(1);
    resolveInstallCall({ status: 'session_committed', method: 'package_installer', sessionId: 404 });
    await Promise.all([bg1, bg2]);
    expect(getAndroidApkUpdateStatus().state).toBe('installing');

    // 3. Stale session callback (sessionId 100 != 404) is ignored and cannot fail current session
    installStatusListener?.({ sessionId: 100, status: 'failed', message: 'old_session' });
    expect(getAndroidApkUpdateStatus().state).toBe('installing');

    // 4. Foreground pending_user_action with launched=true is NOT re-launched on next foreground resume
    installStatusListener?.({
      sessionId: 404,
      status: 'pending_user_action',
      launched: true,
      filePath: '/data/user/0/com.im.codes/cache/apk-updates/imcodes-1.2.apk',
    });
    expect(getAndroidApkUpdateStatus().state).toBe('pending_user_action');
    await handleAndroidApkForegroundResume();
    expect(confirmMock).not.toHaveBeenCalled();

    // 5. Explicit confirm when permission was revoked transitions cleanly to permission_required & returns false
    expect(await confirmPendingAndroidApkInstall()).toBe(false);
    expect(confirmMock).toHaveBeenCalledTimes(1);
    expect(getAndroidApkUpdateStatus().state).toBe('permission_required');

    // 6. Recovery of cancelled / installing / fallback_deferred states preserves exact semantics
    resetAndroidApkUpdaterForTests();
    setAndroidBridge(true);
    const installCheckSpy = vi.fn(async () => ({ status: 'installer_launched' as const }));
    setAndroidApkUpdaterPluginForTests({
      getAppInfo: async () => ({
        versionCode: 2,
        versionName: '1.1',
        flavor: 'withFcm',
        packageName: 'com.im.codes',
        canRequestPackageInstalls: true,
        recoveredDownload: {
          filePath: '/data/user/0/com.im.codes/cache/apk-updates/imcodes-1.2.apk',
          sha256: WITH_FCM_SHA,
          sizeBytes: 10_000,
          version: '1.2',
          versionCode: 3,
          installState: 'cancelled',
        },
      }),
      downloadApk: vi.fn(),
      cancelDownload: async () => ({ cancelled: false }),
      installDownloadedApk: installCheckSpy,
      addListener: async () => ({ remove: async () => {} }),
    });
    const recCancelled = await checkForAndroidApkUpdates();
    expect(recCancelled.state).toBe('downloaded');
    expect(recCancelled.autoInstallDeferredReason).toBe('manual_only');
    await new Promise((r) => setTimeout(r, 10));
    expect(installCheckSpy).not.toHaveBeenCalled();
  });

  it('defers background ACTION_VIEW and failed session fallback to foreground resume and keeps installing/failed recovery idempotent', async () => {
    setAndroidBridge(true);
    let callIdx = 0;
    const installMock = vi.fn(async () => {
      callIdx += 1;
      if (callIdx === 1) {
        return {
          status: 'deferred_to_foreground' as const,
          method: 'action_view' as const,
          launched: false,
          requiresUserAction: true,
        };
      }
      return {
        status: 'installer_launched' as const,
        method: 'action_view' as const,
        launched: true,
        requiresUserAction: true,
      };
    });

    setAndroidApkUpdaterPluginForTests({
      getAppInfo: async () => ({
        versionCode: 2,
        versionName: '1.1',
        flavor: 'withoutFcm',
        packageName: 'com.im.codes',
        canRequestPackageInstalls: true,
        sdkInt: 30,
        isAutoDownloadNetworkEligible: true,
      }),
      downloadApk: async (opts) => ({
        filePath: '/data/user/0/com.im.codes/cache/apk-updates/imcodes-1.2.apk',
        sha256: opts.expectedSha256,
        sizeBytes: opts.expectedSizeBytes,
      }),
      cancelDownload: async () => ({ cancelled: false }),
      installDownloadedApk: installMock,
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
        url: 'https://dl.im.codes/master/android/imcodes-without-fcm-latest.apk',
      }), { status: 200, headers: { 'content-type': 'application/json' } });
    }));

    // 1. Download finishes while host is in background on API 30 -> deferred_to_foreground (never drops to dead error)
    await handleAndroidApkBackgroundTransition();
    await checkForAndroidApkUpdates();
    await vi.waitFor(() => {
      expect(getAndroidApkUpdateStatus().state).toBe('downloaded');
      expect(getAndroidApkUpdateStatus().autoInstallDeferredReason).toBe('foreground_required');
    });
    expect(installMock).toHaveBeenCalledTimes(1);

    // 2. Returning to foreground automatically resumes ACTION_VIEW once
    await handleAndroidApkForegroundResume();
    expect(installMock).toHaveBeenCalledTimes(2);
    expect(installMock).toHaveBeenLastCalledWith({
      filePath: '/data/user/0/com.im.codes/cache/apk-updates/imcodes-1.2.apk',
      preferFallback: true,
      openSettingsOnMissing: false,
    });

    // 3. Process kill while session active (`installing`) restores `installing` without duplicate commit
    resetAndroidApkUpdaterForTests();
    setAndroidBridge(true);
    const dupInstallSpy = vi.fn();
    setAndroidApkUpdaterPluginForTests({
      getAppInfo: async () => ({
        versionCode: 2,
        versionName: '1.1',
        flavor: 'withoutFcm',
        packageName: 'com.im.codes',
        canRequestPackageInstalls: true,
        recoveredDownload: {
          filePath: '/data/user/0/com.im.codes/cache/apk-updates/imcodes-1.2.apk',
          sha256: WITHOUT_FCM_SHA,
          sizeBytes: 9000,
          version: '1.2',
          versionCode: 3,
          installState: 'installing',
          sessionId: 505,
        },
      }),
      downloadApk: vi.fn(),
      cancelDownload: async () => ({ cancelled: false }),
      installDownloadedApk: dupInstallSpy,
      addListener: async () => ({ remove: async () => {} }),
    });
    const recInstalling = await checkForAndroidApkUpdates();
    expect(recInstalling.state).toBe('installing');
    await new Promise((r) => setTimeout(r, 10));
    expect(dupInstallSpy).not.toHaveBeenCalled();

    // 4. Process recovery with `failed` preserves error + cached APK for manual retry without auto-loop
    resetAndroidApkUpdaterForTests();
    setAndroidBridge(true);
    setAndroidApkUpdaterPluginForTests({
      getAppInfo: async () => ({
        versionCode: 2,
        versionName: '1.1',
        flavor: 'withoutFcm',
        packageName: 'com.im.codes',
        canRequestPackageInstalls: true,
        recoveredDownload: {
          filePath: '/data/user/0/com.im.codes/cache/apk-updates/imcodes-1.2.apk',
          sha256: WITHOUT_FCM_SHA,
          sizeBytes: 9000,
          version: '1.2',
          versionCode: 3,
          installState: 'failed',
        },
      }),
      downloadApk: vi.fn(),
      cancelDownload: async () => ({ cancelled: false }),
      installDownloadedApk: dupInstallSpy,
      addListener: async () => ({ remove: async () => {} }),
    });
    const recFailed = await checkForAndroidApkUpdates();
    expect(recFailed.state).toBe('error');
    expect(recFailed.downloadedFilePath).toBe('/data/user/0/com.im.codes/cache/apk-updates/imcodes-1.2.apk');
    expect(dupInstallSpy).not.toHaveBeenCalled();
  });

  it('persists cancelled version across checks, foreground resume, network switches, and cold-start module reload until manual retry or newer version', async () => {
    setAndroidBridge(true);
    let remoteVersion = '1.2';
    let remoteVersionCode = 3;
    let rejectDownload!: (err: unknown) => void;
    let downloadCallCount = 0;
    const downloadMock = vi.fn((opts: { expectedSha256: string; expectedSizeBytes: number }) => {
      downloadCallCount += 1;
      if (downloadCallCount === 1) {
        return new Promise<{ filePath: string; sha256: string; sizeBytes: number }>((_resolve, reject) => {
          rejectDownload = reject;
        });
      }
      return Promise.resolve({
        filePath: `/data/user/0/com.im.codes/cache/apk-updates/imcodes-${remoteVersion}.apk`,
        sha256: opts.expectedSha256,
        sizeBytes: opts.expectedSizeBytes,
      });
    });
    const cancelMock = vi.fn(async () => ({ cancelled: true }));

    const makePlugin = (): AndroidApkUpdaterPlugin => ({
      getAppInfo: async () => ({
        versionCode: 2,
        versionName: '1.1',
        flavor: 'withFcm',
        packageName: 'com.im.codes',
        canRequestPackageInstalls: true,
        isAutoDownloadNetworkEligible: true,
      }),
      downloadApk: downloadMock,
      cancelDownload: cancelMock,
      installDownloadedApk: vi.fn(async () => ({ status: 'session_committed' as const, method: 'package_installer' as const })),
      addListener: async () => ({ remove: async () => {} }),
    });
    setAndroidApkUpdaterPluginForTests(makePlugin());

    vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL) => {
      const url = typeof input === 'string' ? input : input.toString();
      if (url.endsWith('/manifest')) {
        return new Response(JSON.stringify(makeManifestPayload({
          version: remoteVersion,
          versionCode: remoteVersionCode,
        })), { status: 200 });
      }
      return new Response(JSON.stringify({
        ok: true,
        mode: 'redirect',
        url: 'https://dl.im.codes/master/android/imcodes-with-fcm-latest.apk',
      }), { status: 200, headers: { 'content-type': 'application/json' } });
    }));

    // 1. Auto-download starts for v1.2, then user cancels mid-stream
    await checkForAndroidApkUpdates();
    await vi.waitFor(() => {
      expect(downloadMock).toHaveBeenCalledTimes(1);
      expect(getAndroidApkUpdateStatus().state).toBe('downloading');
    });

    await cancelAndroidApkDownload();
    expect(cancelMock).toHaveBeenCalledTimes(1);
    expect(getAndroidApkUpdateStatus().state).toBe('available');
    expect(getAndroidApkUpdateStatus().autoInstallDeferredReason).toBe('manual_only');
    expect(localStorage.getItem('imcodes:android-apk-cancelled-version')).toBe(`3:1.2:${WITH_FCM_SHA}`);

    // Late rejection from aborted native transfer leaves state cleanly at `available`
    rejectDownload(Object.assign(new Error('APK download cancelled'), { code: 'cancelled' }));
    await new Promise((r) => setTimeout(r, 10));
    expect(getAndroidApkUpdateStatus().state).toBe('available');

    // 2. Forced re-check, foreground resume, and toggling auto-update must NOT auto-download cancelled v1.2
    await checkForAndroidApkUpdates({ force: true });
    await handleAndroidApkForegroundResume();
    setAndroidAutoUpdateEnabled(false);
    setAndroidAutoUpdateEnabled(true);
    await new Promise((r) => setTimeout(r, 15));
    expect(downloadMock).toHaveBeenCalledTimes(1);

    // 3. Simulated cold-start / module reload preserving localStorage ALSO refuses to auto-download v1.2!
    vi.resetModules();
    const freshUpdater = await import('../src/android-apk-updater.js');
    freshUpdater.setAndroidApkUpdaterPluginForTests(makePlugin());
    const coldCheck = await freshUpdater.checkForAndroidApkUpdates({ force: true });
    expect(coldCheck.state).toBe('available');
    expect(coldCheck.autoInstallDeferredReason).toBe('manual_only');
    await new Promise((r) => setTimeout(r, 15));
    expect(downloadMock).toHaveBeenCalledTimes(1);

    // 4. Explicit manual download click on the fresh module DOES clear cancellation and succeed
    const manualDone = await freshUpdater.startAndroidApkDownload();
    expect(manualDone.state).toBe('installing');
    expect(downloadMock).toHaveBeenCalledTimes(2);
    expect(localStorage.getItem('imcodes:android-apk-cancelled-version')).toBeNull();

    // 5. Re-cancelling v1.2, then publishing a NEW server version (v1.3 / versionCode 4) DOES auto-download the new version!
    freshUpdater.resetAndroidApkUpdaterForTests();
    localStorage.setItem('imcodes:android-apk-cancelled-version', `3:1.2:${WITH_FCM_SHA}`);
    freshUpdater.setAndroidApkUpdaterPluginForTests(makePlugin());
    remoteVersion = '1.3';
    remoteVersionCode = 4;
    await freshUpdater.checkForAndroidApkUpdates({ force: true });
    await vi.waitFor(() => {
      expect(downloadMock).toHaveBeenCalledTimes(3);
    });
    expect(localStorage.getItem('imcodes:android-apk-cancelled-version')).toBeNull();
  });

  it('preserves exact cancelled, failed, installing, and fallback_deferred states across offline cold-start recovery', async () => {
    setAndroidBridge(true);
    const cachedPath = '/data/user/0/com.im.codes/cache/apk-updates/imcodes-1.2.apk';

    // 1. Offline cancelled state stays manual_only across background transition and online reconnect
    const installCancelledSpy = vi.fn(async () => ({ status: 'installer_launched' as const }));
    let manifestOnline = false;
    setAndroidApkUpdaterPluginForTests({
      getAppInfo: async () => ({
        versionCode: 2,
        versionName: '1.1',
        flavor: 'withFcm',
        packageName: 'com.im.codes',
        canRequestPackageInstalls: true,
        supportsUnpromptedUpdate: true,
        isAutoDownloadNetworkEligible: true,
        isMeteredConnection: false,
        recoveredDownload: {
          filePath: cachedPath,
          sha256: WITH_FCM_SHA,
          sizeBytes: 10_000,
          version: '1.2',
          versionCode: 3,
          installState: 'cancelled',
        },
      }),
      downloadApk: vi.fn(),
      cancelDownload: async () => ({ cancelled: false }),
      installDownloadedApk: installCancelledSpy,
      addListener: async () => ({ remove: async () => {} }),
    });
    vi.stubGlobal('fetch', vi.fn(async () => {
      if (!manifestOnline) throw new Error('network_offline');
      return new Response(JSON.stringify(makeManifestPayload()), { status: 200 });
    }));

    const offlineCancelled = await checkForAndroidApkUpdates({ force: true });
    expect(offlineCancelled.state).toBe('downloaded');
    expect(offlineCancelled.autoInstallDeferredReason).toBe('manual_only');
    await handleAndroidApkBackgroundTransition();
    await handleAndroidApkForegroundResume();
    manifestOnline = true;
    await checkForAndroidApkUpdates({ force: true });
    expect(installCancelledSpy).not.toHaveBeenCalled();

    // Explicit manual install still works
    await installDownloadedAndroidApk();
    expect(installCancelledSpy).toHaveBeenCalledTimes(1);

    // 2. Offline failed state stays error/manual_only without background retry
    resetAndroidApkUpdaterForTests();
    setAndroidBridge(true);
    const installFailedSpy = vi.fn();
    setAndroidApkUpdaterPluginForTests({
      getAppInfo: async () => ({
        versionCode: 2,
        versionName: '1.1',
        flavor: 'withFcm',
        packageName: 'com.im.codes',
        canRequestPackageInstalls: true,
        supportsUnpromptedUpdate: true,
        isAutoDownloadNetworkEligible: true,
        isMeteredConnection: false,
        recoveredDownload: {
          filePath: cachedPath,
          sha256: WITH_FCM_SHA,
          sizeBytes: 10_000,
          version: '1.2',
          versionCode: 3,
          installState: 'failed',
        },
      }),
      downloadApk: vi.fn(),
      cancelDownload: async () => ({ cancelled: false }),
      installDownloadedApk: installFailedSpy,
      addListener: async () => ({ remove: async () => {} }),
    });
    vi.stubGlobal('fetch', vi.fn(async () => {
      throw new Error('network_offline');
    }));

    const offlineFailed = await checkForAndroidApkUpdates({ force: true });
    expect(offlineFailed.state).toBe('error');
    expect(offlineFailed.error).toBe('install_failed');
    expect(offlineFailed.autoInstallDeferredReason).toBe('manual_only');
    expect(offlineFailed.downloadedFilePath).toBe(cachedPath);
    await handleAndroidApkBackgroundTransition();
    await handleAndroidApkForegroundResume();
    expect(installFailedSpy).not.toHaveBeenCalled();

    // 3. Offline installing state preserves sessionId and does not submit a duplicate session
    resetAndroidApkUpdaterForTests();
    setAndroidBridge(true);
    let statusCb: ((event: AndroidApkInstallStatusEvent) => void) | null = null;
    const installDuplicateSpy = vi.fn();
    setAndroidApkUpdaterPluginForTests({
      getAppInfo: async () => ({
        versionCode: 2,
        versionName: '1.1',
        flavor: 'withFcm',
        packageName: 'com.im.codes',
        canRequestPackageInstalls: true,
        supportsUnpromptedUpdate: true,
        isAutoDownloadNetworkEligible: true,
        isMeteredConnection: false,
        recoveredDownload: {
          filePath: cachedPath,
          sha256: WITH_FCM_SHA,
          sizeBytes: 10_000,
          version: '1.2',
          versionCode: 3,
          installState: 'installing',
          sessionId: 808,
        },
      }),
      downloadApk: vi.fn(),
      cancelDownload: async () => ({ cancelled: false }),
      installDownloadedApk: installDuplicateSpy,
      addListener: async (name, cb) => {
        if (name === 'apkInstallStatusChanged') {
          statusCb = cb as (event: AndroidApkInstallStatusEvent) => void;
        }
        return { remove: async () => {} };
      },
    });
    const offlineInstalling = await checkForAndroidApkUpdates({ force: true });
    expect(offlineInstalling.state).toBe('installing');
    await handleAndroidApkBackgroundTransition();
    expect(installDuplicateSpy).not.toHaveBeenCalled();
    statusCb?.({ sessionId: 808, status: 'succeeded', filePath: cachedPath });
    expect(getAndroidApkUpdateStatus().state).toBe('up_to_date');

    // 4. Offline fallback_deferred stays deferred while backgrounded and launches preferFallback once on resume
    resetAndroidApkUpdaterForTests();
    setAndroidBridge(true);
    const installFallbackSpy = vi.fn(async () => ({ status: 'installer_launched' as const, method: 'action_view' as const }));
    setAndroidApkUpdaterPluginForTests({
      getAppInfo: async () => ({
        versionCode: 2,
        versionName: '1.1',
        flavor: 'withFcm',
        packageName: 'com.im.codes',
        canRequestPackageInstalls: true,
        supportsUnpromptedUpdate: true,
        isAutoDownloadNetworkEligible: true,
        isMeteredConnection: false,
        isAppInForeground: false,
        recoveredDownload: {
          filePath: cachedPath,
          sha256: WITH_FCM_SHA,
          sizeBytes: 10_000,
          version: '1.2',
          versionCode: 3,
          installState: 'fallback_deferred',
        },
      }),
      downloadApk: vi.fn(),
      cancelDownload: async () => ({ cancelled: false }),
      installDownloadedApk: installFallbackSpy,
      addListener: async () => ({ remove: async () => {} }),
    });
    await handleAndroidApkBackgroundTransition();
    const offlineDeferred = await checkForAndroidApkUpdates({ force: true });
    expect(offlineDeferred.state).toBe('downloaded');
    expect(offlineDeferred.autoInstallDeferredReason).toBe('foreground_required');
    expect(installFallbackSpy).not.toHaveBeenCalled();

    await handleAndroidApkForegroundResume();
    expect(installFallbackSpy).toHaveBeenCalledTimes(1);
    expect(installFallbackSpy).toHaveBeenCalledWith(expect.objectContaining({ preferFallback: true }));
  });

  it('consumes killed background pending_user_action once via pendingActionShown=false and respects pendingActionShown=true and new sessions', async () => {
    setAndroidBridge(true);
    const cachedPath = '/data/user/0/com.im.codes/cache/apk-updates/imcodes-1.2.apk';

    // 1. Killed after background pending_user_action (pendingActionShown=false, in-memory intent lost)
    // falls back cleanly once in foreground and does NOT loop on further resumes.
    const confirmExpiredMock = vi.fn(async () => {
      throw Object.assign(new Error('No recoverable pending installation action'), { code: 'pending_action_unavailable' });
    });
    const fallbackLaunchSpy = vi.fn(async () => ({
      status: 'installer_launched' as const,
      method: 'action_view' as const,
      launched: true,
      requiresUserAction: true,
    }));
    setAndroidApkUpdaterPluginForTests({
      getAppInfo: async () => ({
        versionCode: 2,
        versionName: '1.1',
        flavor: 'withFcm',
        packageName: 'com.im.codes',
        canRequestPackageInstalls: true,
        supportsUnpromptedUpdate: true,
        isAutoDownloadNetworkEligible: true,
        isMeteredConnection: false,
        recoveredDownload: {
          filePath: cachedPath,
          sha256: WITH_FCM_SHA,
          sizeBytes: 10_000,
          version: '1.2',
          versionCode: 3,
          installState: 'pending_user_action',
          sessionId: 501,
          pendingActionShown: false,
          hasPendingConfirmationIntent: false,
        },
      }),
      downloadApk: vi.fn(),
      cancelDownload: async () => ({ cancelled: false }),
      installDownloadedApk: fallbackLaunchSpy,
      confirmPendingUserAction: confirmExpiredMock,
      addListener: async () => ({ remove: async () => {} }),
    });
    vi.stubGlobal('fetch', vi.fn(async () => new Response(JSON.stringify(makeManifestPayload()), { status: 200 })));

    const recUnshown = await checkForAndroidApkUpdates({ force: true });
    expect(recUnshown.state).toBe('pending_user_action');
    await handleAndroidApkForegroundResume();
    await handleAndroidApkForegroundResume();
    expect(confirmExpiredMock).toHaveBeenCalledTimes(1);
    expect(fallbackLaunchSpy).toHaveBeenCalledTimes(1);
    expect(fallbackLaunchSpy).toHaveBeenCalledWith(expect.objectContaining({ preferFallback: true }));

    // 2. Killed AFTER confirmation was already shown (pendingActionShown=true): stays banner-only on cold start & resumes
    resetAndroidApkUpdaterForTests();
    setAndroidBridge(true);
    const confirmShownSpy = vi.fn(async () => ({ status: 'confirmation_launched', method: 'package_installer' as const }));
    const installShownSpy = vi.fn();
    setAndroidApkUpdaterPluginForTests({
      getAppInfo: async () => ({
        versionCode: 2,
        versionName: '1.1',
        flavor: 'withFcm',
        packageName: 'com.im.codes',
        canRequestPackageInstalls: true,
        supportsUnpromptedUpdate: true,
        isAutoDownloadNetworkEligible: true,
        isMeteredConnection: false,
        recoveredDownload: {
          filePath: cachedPath,
          sha256: WITH_FCM_SHA,
          sizeBytes: 10_000,
          version: '1.2',
          versionCode: 3,
          installState: 'pending_user_action',
          sessionId: 501,
          pendingActionShown: true,
          hasPendingConfirmationIntent: false,
        },
      }),
      downloadApk: vi.fn(),
      cancelDownload: async () => ({ cancelled: false }),
      installDownloadedApk: installShownSpy,
      confirmPendingUserAction: confirmShownSpy,
      addListener: async () => ({ remove: async () => {} }),
    });

    await checkForAndroidApkUpdates({ force: true });
    await handleAndroidApkForegroundResume();
    await handleAndroidApkForegroundResume();
    expect(confirmShownSpy).not.toHaveBeenCalled();
    expect(installShownSpy).not.toHaveBeenCalled();
    expect(getAndroidApkUpdateStatus().state).toBe('pending_user_action');

    // Manual button click still launches confirmation
    expect(await confirmPendingAndroidApkInstall()).toBe(true);
    expect(confirmShownSpy).toHaveBeenCalledTimes(1);

    // 3. New session for the SAME version (sessionId=502, launched=false while backgrounded) presents once on resume
    resetAndroidApkUpdaterForTests();
    setAndroidBridge(true);
    let statusCb: ((event: AndroidApkInstallStatusEvent) => void) | null = null;
    const confirmNewSessionSpy = vi.fn(async () => ({ status: 'confirmation_launched', method: 'package_installer' as const }));
    let nextSid = 501;
    setAndroidApkUpdaterPluginForTests({
      getAppInfo: async () => ({
        versionCode: 2,
        versionName: '1.1',
        flavor: 'withFcm',
        packageName: 'com.im.codes',
        canRequestPackageInstalls: true,
        supportsUnpromptedUpdate: true,
        isAutoDownloadNetworkEligible: true,
        isMeteredConnection: false,
        recoveredDownload: {
          filePath: cachedPath,
          sha256: WITH_FCM_SHA,
          sizeBytes: 10_000,
          version: '1.2',
          versionCode: 3,
          installState: 'downloaded',
        },
      }),
      downloadApk: vi.fn(),
      cancelDownload: async () => ({ cancelled: false }),
      installDownloadedApk: vi.fn(async () => ({
        status: 'session_committed' as const,
        method: 'package_installer' as const,
        sessionId: nextSid,
        requiresUserAction: false,
      })),
      confirmPendingUserAction: confirmNewSessionSpy,
      addListener: async (name, cb) => {
        if (name === 'apkInstallStatusChanged') {
          statusCb = cb as (event: AndroidApkInstallStatusEvent) => void;
        }
        return { remove: async () => {} };
      },
    });
    setAndroidAutoUpdateEnabled(false);
    await checkForAndroidApkUpdates({ force: true });
    await installDownloadedAndroidApk();
    statusCb?.({ sessionId: 501, status: 'pending_user_action', launched: true, filePath: cachedPath });
    statusCb?.({ sessionId: 501, status: 'cancelled', filePath: cachedPath });

    nextSid = 502;
    await installDownloadedAndroidApk();
    statusCb?.({ sessionId: 502, status: 'pending_user_action', launched: false, filePath: cachedPath });
    await handleAndroidApkForegroundResume();
    expect(confirmNewSessionSpy).toHaveBeenCalledTimes(1);
  });

  it('never overwrites early apkInstallStatusChanged outcome with late session_committed or stale checkForAndroidApkUpdates snapshot', async () => {
    setAndroidBridge(true);
    const cachedPath = '/data/user/0/com.im.codes/cache/apk-updates/imcodes-1.2.apk';
    setAndroidAutoUpdateEnabled(false);

    // 1. Early `cancelled`, `pending_user_action`, and `succeeded` BEFORE session_committed resolves
    let statusCb: ((event: AndroidApkInstallStatusEvent) => void) | null = null;
    let resolveInstall!: (res: { status: 'session_committed'; method: 'package_installer'; sessionId: number; requiresUserAction: boolean }) => void;
    let recoveredSeed: AndroidApkRecoveredDownload = {
      filePath: cachedPath,
      sha256: WITH_FCM_SHA,
      sizeBytes: 10_000,
      version: '1.2',
      versionCode: 3,
      installState: 'downloaded',
    };
    setAndroidApkUpdaterPluginForTests({
      getAppInfo: async () => ({
        versionCode: 2,
        versionName: '1.1',
        flavor: 'withFcm',
        packageName: 'com.im.codes',
        canRequestPackageInstalls: true,
        supportsUnpromptedUpdate: true,
        isAutoDownloadNetworkEligible: true,
        isMeteredConnection: false,
        recoveredDownload: recoveredSeed,
      }),
      downloadApk: vi.fn(),
      cancelDownload: async () => ({ cancelled: false }),
      installDownloadedApk: () => new Promise((resolve) => {
        resolveInstall = resolve;
      }),
      addListener: async (name, cb) => {
        if (name === 'apkInstallStatusChanged') {
          statusCb = cb as (event: AndroidApkInstallStatusEvent) => void;
        }
        return { remove: async () => {} };
      },
    });
    vi.stubGlobal('fetch', vi.fn(async () => new Response(JSON.stringify(makeManifestPayload()), { status: 200 })));

    await checkForAndroidApkUpdates({ force: true });

    // 1a. Early cancelled before session_committed resolves
    const installA = installDownloadedAndroidApk();
    await vi.waitFor(() => expect(typeof resolveInstall).toBe('function'));
    statusCb?.({ sessionId: 601, status: 'cancelled', filePath: cachedPath });
    expect(getAndroidApkUpdateStatus().state).toBe('downloaded');
    expect(getAndroidApkUpdateStatus().autoInstallDeferredReason).toBe('manual_only');
    resolveInstall({ status: 'session_committed', method: 'package_installer', sessionId: 601, requiresUserAction: false });
    await installA;
    expect(getAndroidApkUpdateStatus().state).toBe('downloaded');
    expect(getAndroidApkUpdateStatus().autoInstallDeferredReason).toBe('manual_only');

    // 1b. Early pending_user_action before session_committed resolves preserves state and still backfills sessionId=602
    const installB = installDownloadedAndroidApk();
    await new Promise((r) => setTimeout(r, 10));
    statusCb?.({ sessionId: 602, status: 'pending_user_action', launched: true, filePath: cachedPath });
    expect(getAndroidApkUpdateStatus().state).toBe('pending_user_action');
    resolveInstall({ status: 'session_committed', method: 'package_installer', sessionId: 602, requiresUserAction: false });
    await installB;
    expect(getAndroidApkUpdateStatus().state).toBe('pending_user_action');
    statusCb?.({ sessionId: 602, status: 'succeeded', filePath: cachedPath });
    expect(getAndroidApkUpdateStatus().state).toBe('up_to_date');

    // 1c. Early succeeded before session_committed resolves
    resetAndroidApkUpdaterForTests();
    setAndroidBridge(true);
    setAndroidAutoUpdateEnabled(false);
    let resolveInstallC!: (res: { status: 'session_committed'; method: 'package_installer'; sessionId: number; requiresUserAction: boolean }) => void;
    statusCb = null;
    setAndroidApkUpdaterPluginForTests({
      getAppInfo: async () => ({
        versionCode: 2,
        versionName: '1.1',
        flavor: 'withFcm',
        packageName: 'com.im.codes',
        canRequestPackageInstalls: true,
        supportsUnpromptedUpdate: true,
        isAutoDownloadNetworkEligible: true,
        isMeteredConnection: false,
        recoveredDownload: recoveredSeed,
      }),
      downloadApk: vi.fn(),
      cancelDownload: async () => ({ cancelled: false }),
      installDownloadedApk: () => new Promise((resolve) => {
        resolveInstallC = resolve;
      }),
      addListener: async (name, cb) => {
        if (name === 'apkInstallStatusChanged') {
          statusCb = cb as (event: AndroidApkInstallStatusEvent) => void;
        }
        return { remove: async () => {} };
      },
    });
    vi.stubGlobal('fetch', vi.fn(async () => new Response(JSON.stringify(makeManifestPayload()), { status: 200 })));
    await checkForAndroidApkUpdates({ force: true });
    const installC = installDownloadedAndroidApk();
    await new Promise((r) => setTimeout(r, 10));
    statusCb?.({ sessionId: 603, status: 'succeeded', filePath: cachedPath });
    expect(getAndroidApkUpdateStatus().state).toBe('up_to_date');
    resolveInstallC({ status: 'session_committed', method: 'package_installer', sessionId: 603, requiresUserAction: false });
    await installC;
    expect(getAndroidApkUpdateStatus().state).toBe('up_to_date');

    // 2. Stale checkForAndroidApkUpdates snapshot must NOT overwrite pending_user_action or succeeded arriving mid-fetch
    resetAndroidApkUpdaterForTests();
    setAndroidBridge(true);
    statusCb = null;
    recoveredSeed = {
      filePath: cachedPath,
      sha256: WITH_FCM_SHA,
      sizeBytes: 10_000,
      version: '1.2',
      versionCode: 3,
      installState: 'installing',
      sessionId: 701,
    };
    setAndroidApkUpdaterPluginForTests({
      getAppInfo: async () => ({
        versionCode: 2,
        versionName: '1.1',
        flavor: 'withFcm',
        packageName: 'com.im.codes',
        canRequestPackageInstalls: true,
        supportsUnpromptedUpdate: true,
        isAutoDownloadNetworkEligible: true,
        isMeteredConnection: false,
        recoveredDownload: recoveredSeed,
      }),
      downloadApk: vi.fn(),
      cancelDownload: async () => ({ cancelled: false }),
      installDownloadedApk: vi.fn(),
      addListener: async (name, cb) => {
        if (name === 'apkInstallStatusChanged') {
          statusCb = cb as (event: AndroidApkInstallStatusEvent) => void;
        }
        return { remove: async () => {} };
      },
    });
    let resolveFetch!: (res: Response) => void;
    vi.stubGlobal('fetch', vi.fn(() => new Promise<Response>((resolve) => {
      resolveFetch = resolve;
    })));

    const inFlightCheck = checkForAndroidApkUpdates({ force: true });
    await vi.waitFor(() => expect(typeof resolveFetch).toBe('function'));
    statusCb?.({ sessionId: 701, status: 'pending_user_action', launched: false, filePath: cachedPath });
    expect(getAndroidApkUpdateStatus().state).toBe('pending_user_action');

    resolveFetch(new Response(JSON.stringify(makeManifestPayload()), { status: 200 }));
    const settled = await inFlightCheck;
    expect(settled.state).toBe('pending_user_action');
  });

  it('consumes pending_user_action and fallback_deferred once when returning to foreground mid-check across online, offline, repeated resume, and re-background', async () => {
    const cachedPath = '/data/user/0/com.im.codes/cache/apk-updates/imcodes-1.2.apk';

    // 1. Background cold-start recovers unshown pending_user_action while fetch hangs;
    //    returning to foreground mid-fetch (with repeated resumes) still consumes confirmation ONCE.
    setAndroidBridge(true);
    const confirmMock = vi.fn(async () => ({ status: 'confirmation_launched', method: 'package_installer' as const }));
    setAndroidApkUpdaterPluginForTests({
      getAppInfo: async () => ({
        versionCode: 2,
        versionName: '1.1',
        flavor: 'withFcm',
        packageName: 'com.im.codes',
        canRequestPackageInstalls: true,
        supportsUnpromptedUpdate: true,
        isAutoDownloadNetworkEligible: true,
        isMeteredConnection: false,
        isAppInForeground: false,
        recoveredDownload: {
          filePath: cachedPath,
          sha256: WITH_FCM_SHA,
          sizeBytes: 10_000,
          version: '1.2',
          versionCode: 3,
          installState: 'pending_user_action',
          sessionId: 404,
          pendingActionShown: false,
          hasPendingConfirmationIntent: false,
        },
      }),
      downloadApk: vi.fn(),
      cancelDownload: async () => ({ cancelled: false }),
      installDownloadedApk: vi.fn(),
      confirmPendingUserAction: confirmMock,
      addListener: async () => ({ remove: async () => {} }),
    });
    let resolveFetchA!: (res: Response) => void;
    vi.stubGlobal('fetch', vi.fn(() => new Promise<Response>((resolve) => {
      resolveFetchA = resolve;
    })));

    const checkPromiseA = checkForAndroidApkUpdates({ force: true });
    await vi.waitFor(() => expect(typeof resolveFetchA).toBe('function'));
    const resumeA1 = handleAndroidApkForegroundResume();
    const resumeA2 = handleAndroidApkForegroundResume();

    resolveFetchA(new Response(JSON.stringify(makeManifestPayload()), { status: 200 }));
    await Promise.all([checkPromiseA, resumeA1, resumeA2]);
    expect(confirmMock).toHaveBeenCalledTimes(1);

    // 2. Background cold-start recovers fallback_deferred while fetch hangs -> returns to foreground -> fetch fails offline ->
    //    deferred ACTION_VIEW fallback STILL executes ONCE automatically!
    resetAndroidApkUpdaterForTests();
    setAndroidBridge(true);
    const installFallbackOfflineSpy = vi.fn(async () => ({
      status: 'installer_launched' as const,
      method: 'action_view' as const,
      launched: true,
      requiresUserAction: true,
    }));
    setAndroidApkUpdaterPluginForTests({
      getAppInfo: async () => ({
        versionCode: 2,
        versionName: '1.1',
        flavor: 'withFcm',
        packageName: 'com.im.codes',
        canRequestPackageInstalls: true,
        supportsUnpromptedUpdate: true,
        isAutoDownloadNetworkEligible: true,
        isMeteredConnection: false,
        isAppInForeground: false,
        recoveredDownload: {
          filePath: cachedPath,
          sha256: WITH_FCM_SHA,
          sizeBytes: 10_000,
          version: '1.2',
          versionCode: 3,
          installState: 'fallback_deferred',
        },
      }),
      downloadApk: vi.fn(),
      cancelDownload: async () => ({ cancelled: false }),
      installDownloadedApk: installFallbackOfflineSpy,
      addListener: async () => ({ remove: async () => {} }),
    });
    let rejectFetchB!: (err: Error) => void;
    vi.stubGlobal('fetch', vi.fn(() => new Promise<Response>((_resolve, reject) => {
      rejectFetchB = reject;
    })));

    const checkPromiseB = checkForAndroidApkUpdates({ force: true });
    await vi.waitFor(() => expect(typeof rejectFetchB).toBe('function'));
    const resumeB = handleAndroidApkForegroundResume();
    rejectFetchB(new Error('network_offline'));
    await Promise.all([checkPromiseB, resumeB]);
    expect(installFallbackOfflineSpy).toHaveBeenCalledTimes(1);
    expect(installFallbackOfflineSpy).toHaveBeenCalledWith(expect.objectContaining({ preferFallback: true }));

    // 3. Re-backgrounding before manifest settles keeps pending_user_action deferred until next idle foreground resume
    resetAndroidApkUpdaterForTests();
    setAndroidBridge(true);
    const confirmDeferredSpy = vi.fn(async () => ({ status: 'confirmation_launched', method: 'package_installer' as const }));
    setAndroidApkUpdaterPluginForTests({
      getAppInfo: async () => ({
        versionCode: 2,
        versionName: '1.1',
        flavor: 'withFcm',
        packageName: 'com.im.codes',
        canRequestPackageInstalls: true,
        supportsUnpromptedUpdate: true,
        isAutoDownloadNetworkEligible: true,
        isMeteredConnection: false,
        isAppInForeground: false,
        recoveredDownload: {
          filePath: cachedPath,
          sha256: WITH_FCM_SHA,
          sizeBytes: 10_000,
          version: '1.2',
          versionCode: 3,
          installState: 'pending_user_action',
          sessionId: 405,
          pendingActionShown: false,
          hasPendingConfirmationIntent: false,
        },
      }),
      downloadApk: vi.fn(),
      cancelDownload: async () => ({ cancelled: false }),
      installDownloadedApk: vi.fn(),
      confirmPendingUserAction: confirmDeferredSpy,
      addListener: async () => ({ remove: async () => {} }),
    });
    let resolveFetchC!: (res: Response) => void;
    vi.stubGlobal('fetch', vi.fn(() => new Promise<Response>((resolve) => {
      resolveFetchC = resolve;
    })));

    const checkPromiseC = checkForAndroidApkUpdates({ force: true });
    await vi.waitFor(() => expect(typeof resolveFetchC).toBe('function'));
    const resumeC = handleAndroidApkForegroundResume();
    await handleAndroidApkBackgroundTransition();
    resolveFetchC(new Response(JSON.stringify(makeManifestPayload()), { status: 200 }));
    await Promise.all([checkPromiseC, resumeC]);
    expect(confirmDeferredSpy).not.toHaveBeenCalled();

    await handleAndroidApkForegroundResume();
    expect(confirmDeferredSpy).toHaveBeenCalledTimes(1);
  });

  it('executes unidirectional ACTION_VIEW fallback when fallback_deferred arrives before session_committed, after commit, or is superseded by terminal event', async () => {
    const cachedPath = '/data/user/0/com.im.codes/cache/apk-updates/imcodes-1.2.apk';

    // 1. fallback_deferred arrives BEFORE session_committed resolves while installInFlight is held
    setAndroidBridge(true);
    setAndroidAutoUpdateEnabled(false);
    let statusCb: ((event: AndroidApkInstallStatusEvent) => void) | null = null;
    let resolveFirstCommit!: (res: { status: 'session_committed'; method: 'package_installer'; sessionId: number; requiresUserAction: boolean }) => void;
    const installCalls: Array<{ preferFallback?: boolean }> = [];
    const installSpy = vi.fn((opts: { filePath: string; preferFallback?: boolean }) => {
      installCalls.push({ preferFallback: opts.preferFallback });
      if (!opts.preferFallback) {
        return new Promise<{ status: 'session_committed'; method: 'package_installer'; sessionId: number; requiresUserAction: boolean }>((resolve) => {
          resolveFirstCommit = resolve;
        });
      }
      return Promise.resolve({
        status: 'installer_launched' as const,
        method: 'action_view' as const,
        launched: true,
        requiresUserAction: true,
      });
    });
    setAndroidApkUpdaterPluginForTests({
      getAppInfo: async () => ({
        versionCode: 2,
        versionName: '1.1',
        flavor: 'withFcm',
        packageName: 'com.im.codes',
        canRequestPackageInstalls: true,
        supportsUnpromptedUpdate: true,
        isAutoDownloadNetworkEligible: true,
        isMeteredConnection: false,
        recoveredDownload: {
          filePath: cachedPath,
          sha256: WITH_FCM_SHA,
          sizeBytes: 10_000,
          version: '1.2',
          versionCode: 3,
          installState: 'downloaded',
        },
      }),
      downloadApk: vi.fn(),
      cancelDownload: async () => ({ cancelled: false }),
      installDownloadedApk: installSpy,
      addListener: async (name, cb) => {
        if (name === 'apkInstallStatusChanged') {
          statusCb = cb as (event: AndroidApkInstallStatusEvent) => void;
        }
        return { remove: async () => {} };
      },
    });
    vi.stubGlobal('fetch', vi.fn(async () => new Response(JSON.stringify(makeManifestPayload()), { status: 200 })));

    await checkForAndroidApkUpdates({ force: true });
    const attemptPromise = installDownloadedAndroidApk();
    await vi.waitFor(() => expect(installSpy).toHaveBeenCalledTimes(1));

    statusCb?.({
      sessionId: 404,
      status: 'fallback_deferred',
      launched: false,
      fallbackRecommended: true,
      filePath: cachedPath,
    });
    resolveFirstCommit({ status: 'session_committed', method: 'package_installer', sessionId: 404, requiresUserAction: false });
    const finalOutcome = await attemptPromise;
    expect(finalOutcome).toBe('installer_launched');
    expect(installCalls).toEqual([{ preferFallback: undefined }, { preferFallback: true }]);
    expect(getAndroidApkUpdateStatus().state).toBe('downloaded');
    expect(getAndroidApkUpdateStatus().autoInstallDeferredReason).toBe('manual_only');

    // 2. fallback_deferred arriving before session_committed, then succeeded arrives before commit resolves -> NO fallback
    resetAndroidApkUpdaterForTests();
    setAndroidBridge(true);
    setAndroidAutoUpdateEnabled(false);
    statusCb = null;
    let resolveCommit2!: (res: { status: 'session_committed'; method: 'package_installer'; sessionId: number; requiresUserAction: boolean }) => void;
    const installSpy2 = vi.fn(() => new Promise<{ status: 'session_committed'; method: 'package_installer'; sessionId: number; requiresUserAction: boolean }>((resolve) => {
      resolveCommit2 = resolve;
    }));
    setAndroidApkUpdaterPluginForTests({
      getAppInfo: async () => ({
        versionCode: 2,
        versionName: '1.1',
        flavor: 'withFcm',
        packageName: 'com.im.codes',
        canRequestPackageInstalls: true,
        supportsUnpromptedUpdate: true,
        isAutoDownloadNetworkEligible: true,
        isMeteredConnection: false,
        recoveredDownload: {
          filePath: cachedPath,
          sha256: WITH_FCM_SHA,
          sizeBytes: 10_000,
          version: '1.2',
          versionCode: 3,
          installState: 'downloaded',
        },
      }),
      downloadApk: vi.fn(),
      cancelDownload: async () => ({ cancelled: false }),
      installDownloadedApk: installSpy2,
      addListener: async (name, cb) => {
        if (name === 'apkInstallStatusChanged') {
          statusCb = cb as (event: AndroidApkInstallStatusEvent) => void;
        }
        return { remove: async () => {} };
      },
    });
    await checkForAndroidApkUpdates({ force: true });
    const attempt2 = installDownloadedAndroidApk();
    await vi.waitFor(() => expect(installSpy2).toHaveBeenCalledTimes(1));
    statusCb?.({
      sessionId: 405,
      status: 'fallback_deferred',
      launched: false,
      fallbackRecommended: true,
      filePath: cachedPath,
    });
    statusCb?.({ sessionId: 405, status: 'succeeded', filePath: cachedPath });
    resolveCommit2({ status: 'session_committed', method: 'package_installer', sessionId: 405, requiresUserAction: false });
    await attempt2;
    expect(installSpy2).toHaveBeenCalledTimes(1);
    expect(getAndroidApkUpdateStatus().state).toBe('up_to_date');

    // 3. fallback_deferred arriving while backgrounded stays foreground_required and launches once on resume
    resetAndroidApkUpdaterForTests();
    setAndroidBridge(true);
    setAndroidAutoUpdateEnabled(true);
    statusCb = null;
    let resolveCommit3!: (res: { status: 'session_committed'; method: 'package_installer'; sessionId: number; requiresUserAction: boolean }) => void;
    const installSpy3 = vi.fn((opts: { preferFallback?: boolean }) => {
      if (!opts.preferFallback) {
        return new Promise<{ status: 'session_committed'; method: 'package_installer'; sessionId: number; requiresUserAction: boolean }>((resolve) => {
          resolveCommit3 = resolve;
        });
      }
      return Promise.resolve({ status: 'installer_launched' as const, method: 'action_view' as const });
    });
    setAndroidApkUpdaterPluginForTests({
      getAppInfo: async () => ({
        versionCode: 2,
        versionName: '1.1',
        flavor: 'withFcm',
        packageName: 'com.im.codes',
        canRequestPackageInstalls: true,
        supportsUnpromptedUpdate: true,
        isAutoDownloadNetworkEligible: true,
        isMeteredConnection: false,
        recoveredDownload: {
          filePath: cachedPath,
          sha256: WITH_FCM_SHA,
          sizeBytes: 10_000,
          version: '1.2',
          versionCode: 3,
          installState: 'downloaded',
        },
      }),
      downloadApk: vi.fn(),
      cancelDownload: async () => ({ cancelled: false }),
      installDownloadedApk: installSpy3,
      addListener: async (name, cb) => {
        if (name === 'apkInstallStatusChanged') {
          statusCb = cb as (event: AndroidApkInstallStatusEvent) => void;
        }
        return { remove: async () => {} };
      },
    });
    await checkForAndroidApkUpdates({ force: true });
    await vi.waitFor(() => expect(installSpy3).toHaveBeenCalledTimes(1));
    void handleAndroidApkBackgroundTransition();
    statusCb?.({
      sessionId: 406,
      status: 'fallback_deferred',
      launched: false,
      fallbackRecommended: true,
      filePath: cachedPath,
    });
    resolveCommit3({ status: 'session_committed', method: 'package_installer', sessionId: 406, requiresUserAction: false });
    await new Promise((r) => setTimeout(r, 10));
    expect(installSpy3).toHaveBeenCalledTimes(1);
    expect(getAndroidApkUpdateStatus().autoInstallDeferredReason).toBe('foreground_required');

    await handleAndroidApkForegroundResume();
    expect(installSpy3).toHaveBeenCalledTimes(2);
    expect(installSpy3).toHaveBeenLastCalledWith(expect.objectContaining({ preferFallback: true }));
  });

  it('shares one session-keyed confirmation Promise between auto presentation and manual banner confirm in both orders while preserving retries and new sessions', async () => {
    const cachedPath = '/data/user/0/com.im.codes/cache/apk-updates/imcodes-1.2.apk';

    // 1. Auto first, manual confirmPendingAndroidApkInstall() while auto call is in-flight -> ONE native call,
    //    and explicit manual retry AFTER completion works cleanly.
    setAndroidBridge(true);
    let resolveConfirm1!: (res: { status: string; method?: 'package_installer' | 'action_view' }) => void;
    const confirmCalls: number[] = [];
    const confirmMock = vi.fn(() => {
      confirmCalls.push(confirmCalls.length + 1);
      if (confirmCalls.length === 1) {
        return new Promise<{ status: string; method?: 'package_installer' | 'action_view' }>((resolve) => {
          resolveConfirm1 = resolve;
        });
      }
      return Promise.resolve({ status: 'confirmation_launched', method: 'action_view' as const });
    });
    setAndroidApkUpdaterPluginForTests({
      getAppInfo: async () => ({
        versionCode: 2,
        versionName: '1.1',
        flavor: 'withFcm',
        packageName: 'com.im.codes',
        canRequestPackageInstalls: true,
        supportsUnpromptedUpdate: true,
        isAutoDownloadNetworkEligible: true,
        isMeteredConnection: false,
        recoveredDownload: {
          filePath: cachedPath,
          sha256: WITH_FCM_SHA,
          sizeBytes: 10_000,
          version: '1.2',
          versionCode: 3,
          installState: 'pending_user_action',
          sessionId: 501,
          pendingActionShown: false,
          hasPendingConfirmationIntent: false,
        },
      }),
      downloadApk: vi.fn(),
      cancelDownload: async () => ({ cancelled: false }),
      installDownloadedApk: vi.fn(),
      confirmPendingUserAction: confirmMock,
      addListener: async () => ({ remove: async () => {} }),
    });
    vi.stubGlobal('fetch', vi.fn(async () => new Response(JSON.stringify(makeManifestPayload()), { status: 200 })));

    await checkForAndroidApkUpdates({ force: true });
    await vi.waitFor(() => expect(confirmMock).toHaveBeenCalledTimes(1));

    // Manual banner confirm while auto confirmPendingUserAction is still pending MUST join the in-flight Promise
    const manualDuringAuto = confirmPendingAndroidApkInstall();
    expect(confirmMock).toHaveBeenCalledTimes(1);
    resolveConfirm1({ status: 'confirmation_launched', method: 'package_installer' });
    expect(await manualDuringAuto).toBe(true);
    expect(confirmMock).toHaveBeenCalledTimes(1);

    // Subsequent explicit manual retry AFTER completion DOES execute cleanly
    expect(await confirmPendingAndroidApkInstall()).toBe(true);
    expect(confirmMock).toHaveBeenCalledTimes(2);

    // 2. Manual confirm first while pending, then foreground resume -> STILL only ONE native call
    resetAndroidApkUpdaterForTests();
    setAndroidBridge(true);
    let resolveConfirm2!: (res: { status: string; method?: 'package_installer' | 'action_view' }) => void;
    let statusCb: ((event: AndroidApkInstallStatusEvent) => void) | null = null;
    let confirm2Count = 0;
    const confirmMock2 = vi.fn(() => {
      confirm2Count += 1;
      if (confirm2Count === 1) {
        return new Promise<{ status: string; method?: 'package_installer' | 'action_view' }>((resolve) => {
          resolveConfirm2 = resolve;
        });
      }
      return Promise.resolve({ status: 'confirmation_launched', method: 'package_installer' as const });
    });
    let nextSid2 = 503;
    const installNewSessionMock = vi.fn(async () => ({
      status: 'session_committed' as const,
      method: 'package_installer' as const,
      sessionId: nextSid2,
      requiresUserAction: false,
    }));
    setAndroidApkUpdaterPluginForTests({
      getAppInfo: async () => ({
        versionCode: 2,
        versionName: '1.1',
        flavor: 'withFcm',
        packageName: 'com.im.codes',
        canRequestPackageInstalls: true,
        supportsUnpromptedUpdate: true,
        isAutoDownloadNetworkEligible: true,
        isMeteredConnection: false,
        isAppInForeground: false,
        recoveredDownload: {
          filePath: cachedPath,
          sha256: WITH_FCM_SHA,
          sizeBytes: 10_000,
          version: '1.2',
          versionCode: 3,
          installState: 'pending_user_action',
          sessionId: 502,
          pendingActionShown: false,
          hasPendingConfirmationIntent: false,
        },
      }),
      downloadApk: vi.fn(),
      cancelDownload: async () => ({ cancelled: false }),
      installDownloadedApk: installNewSessionMock,
      confirmPendingUserAction: confirmMock2,
      addListener: async (name, cb) => {
        if (name === 'apkInstallStatusChanged') {
          statusCb = cb as (event: AndroidApkInstallStatusEvent) => void;
        }
        return { remove: async () => {} };
      },
    });
    await checkForAndroidApkUpdates({ force: true });
    expect(confirmMock2).not.toHaveBeenCalled();

    const manualFirst = confirmPendingAndroidApkInstall();
    await vi.waitFor(() => expect(confirmMock2).toHaveBeenCalledTimes(1));
    const resumeWhileManual = handleAndroidApkForegroundResume();
    resolveConfirm2({ status: 'confirmation_launched', method: 'package_installer' });
    await Promise.all([manualFirst, resumeWhileManual]);
    expect(confirmMock2).toHaveBeenCalledTimes(1);

    // 3. New session (sessionId=503) for same version after session 502 cancelled resets confirmation guard cleanly
    statusCb?.({ sessionId: 502, status: 'cancelled', filePath: cachedPath });
    await installDownloadedAndroidApk();
    statusCb?.({ sessionId: 503, status: 'pending_user_action', launched: false, filePath: cachedPath });
    await handleAndroidApkForegroundResume();
    expect(confirmMock2).toHaveBeenCalledTimes(2);
  });

  it('preserves unshown pending_user_action when backgrounded mid-confirm and retries once across subsequent foreground resumes without background fallback', async () => {
    const cachedPath = '/data/user/0/com.im.codes/cache/apk-updates/imcodes-1.2.apk';

    // 1. Native rejects foreground_required after host switches background mid-confirm:
    //    no background ACTION_VIEW fallback, next resume shows ONCE, second resume does NOT repeat.
    setAndroidBridge(true);
    let rejectConfirmA!: (err: Error) => void;
    let confirmACount = 0;
    const confirmMockA = vi.fn(() => {
      confirmACount += 1;
      if (confirmACount === 1) {
        return new Promise<{ status: string; method?: 'package_installer' | 'action_view' }>((_resolve, reject) => {
          rejectConfirmA = reject;
        });
      }
      return Promise.resolve({ status: 'confirmation_launched', method: 'package_installer' as const });
    });
    const fallbackSpyA = vi.fn();
    setAndroidApkUpdaterPluginForTests({
      getAppInfo: async () => ({
        versionCode: 2,
        versionName: '1.1',
        flavor: 'withFcm',
        packageName: 'com.im.codes',
        canRequestPackageInstalls: true,
        supportsUnpromptedUpdate: true,
        isAutoDownloadNetworkEligible: true,
        isMeteredConnection: false,
        isAppInForeground: false,
        recoveredDownload: {
          filePath: cachedPath,
          sha256: WITH_FCM_SHA,
          sizeBytes: 10_000,
          version: '1.2',
          versionCode: 3,
          installState: 'pending_user_action',
          sessionId: 501,
          pendingActionShown: false,
          hasPendingConfirmationIntent: false,
        },
      }),
      downloadApk: vi.fn(),
      cancelDownload: async () => ({ cancelled: false }),
      installDownloadedApk: fallbackSpyA,
      confirmPendingUserAction: confirmMockA,
      addListener: async () => ({ remove: async () => {} }),
    });
    vi.stubGlobal('fetch', vi.fn(async () => new Response(JSON.stringify(makeManifestPayload()), { status: 200 })));

    await checkForAndroidApkUpdates({ force: true });
    expect(confirmMockA).not.toHaveBeenCalled();

    const resume1 = handleAndroidApkForegroundResume();
    await vi.waitFor(() => expect(confirmMockA).toHaveBeenCalledTimes(1));
    await handleAndroidApkBackgroundTransition();
    rejectConfirmA(Object.assign(new Error('App must be in foreground'), { code: 'foreground_required' }));
    await resume1;
    expect(fallbackSpyA).not.toHaveBeenCalled();
    expect(getAndroidApkUpdateStatus().state).toBe('pending_user_action');

    await handleAndroidApkForegroundResume();
    expect(confirmMockA).toHaveBeenCalledTimes(2);
    expect(fallbackSpyA).not.toHaveBeenCalled();

    await handleAndroidApkForegroundResume();
    expect(confirmMockA).toHaveBeenCalledTimes(2);

    // 2. Native intent expired (pending_action_unavailable) while host backgrounded mid-confirm:
    //    never runs ACTION_VIEW in background; converts to foreground_required & launches preferFallback ONCE next resume.
    resetAndroidApkUpdaterForTests();
    setAndroidBridge(true);
    let rejectConfirmB!: (err: Error) => void;
    const confirmMockB = vi.fn(() => new Promise<{ status: string; method?: 'package_installer' | 'action_view' }>((_resolve, reject) => {
      rejectConfirmB = reject;
    }));
    const fallbackSpyB = vi.fn(async () => ({
      status: 'installer_launched' as const,
      method: 'action_view' as const,
      launched: true,
      requiresUserAction: true,
    }));
    setAndroidApkUpdaterPluginForTests({
      getAppInfo: async () => ({
        versionCode: 2,
        versionName: '1.1',
        flavor: 'withFcm',
        packageName: 'com.im.codes',
        canRequestPackageInstalls: true,
        supportsUnpromptedUpdate: true,
        isAutoDownloadNetworkEligible: true,
        isMeteredConnection: false,
        isAppInForeground: false,
        recoveredDownload: {
          filePath: cachedPath,
          sha256: WITH_FCM_SHA,
          sizeBytes: 10_000,
          version: '1.2',
          versionCode: 3,
          installState: 'pending_user_action',
          sessionId: 502,
          pendingActionShown: false,
          hasPendingConfirmationIntent: false,
        },
      }),
      downloadApk: vi.fn(),
      cancelDownload: async () => ({ cancelled: false }),
      installDownloadedApk: fallbackSpyB,
      confirmPendingUserAction: confirmMockB,
      addListener: async () => ({ remove: async () => {} }),
    });

    await checkForAndroidApkUpdates({ force: true });
    const resumeB1 = handleAndroidApkForegroundResume();
    await vi.waitFor(() => expect(confirmMockB).toHaveBeenCalledTimes(1));
    await handleAndroidApkBackgroundTransition();
    rejectConfirmB(Object.assign(new Error('No recoverable pending installation action'), { code: 'pending_action_unavailable' }));
    await resumeB1;
    expect(fallbackSpyB).not.toHaveBeenCalled();
    expect(getAndroidApkUpdateStatus().state).toBe('downloaded');
    expect(getAndroidApkUpdateStatus().autoInstallDeferredReason).toBe('foreground_required');

    await handleAndroidApkForegroundResume();
    expect(fallbackSpyB).toHaveBeenCalledTimes(1);
    expect(fallbackSpyB).toHaveBeenCalledWith(expect.objectContaining({ preferFallback: true }));

    await handleAndroidApkForegroundResume();
    expect(fallbackSpyB).toHaveBeenCalledTimes(1);
  });

  it('discards stale confirmation resolve or rejection after cancelled or succeeded status arrives in-flight', async () => {
    const cachedPath = '/data/user/0/com.im.codes/cache/apk-updates/imcodes-1.2.apk';

    // 1. cancelled arrives while confirmPendingUserAction is pending -> resolves confirmation_launched -> ignored!
    setAndroidBridge(true);
    let statusCb: ((event: AndroidApkInstallStatusEvent) => void) | null = null;
    let resolveConfirmA!: (res: { status: string; method?: 'package_installer' | 'action_view' }) => void;
    const confirmMockA = vi.fn(() => new Promise<{ status: string; method?: 'package_installer' | 'action_view' }>((resolve) => {
      resolveConfirmA = resolve;
    }));
    const fallbackSpyA = vi.fn();
    setAndroidApkUpdaterPluginForTests({
      getAppInfo: async () => ({
        versionCode: 2,
        versionName: '1.1',
        flavor: 'withFcm',
        packageName: 'com.im.codes',
        canRequestPackageInstalls: true,
        supportsUnpromptedUpdate: true,
        isAutoDownloadNetworkEligible: true,
        isMeteredConnection: false,
        recoveredDownload: {
          filePath: cachedPath,
          sha256: WITH_FCM_SHA,
          sizeBytes: 10_000,
          version: '1.2',
          versionCode: 3,
          installState: 'pending_user_action',
          sessionId: 501,
          pendingActionShown: false,
          hasPendingConfirmationIntent: false,
        },
      }),
      downloadApk: vi.fn(),
      cancelDownload: async () => ({ cancelled: false }),
      installDownloadedApk: fallbackSpyA,
      confirmPendingUserAction: confirmMockA,
      addListener: async (name, cb) => {
        if (name === 'apkInstallStatusChanged') {
          statusCb = cb as (event: AndroidApkInstallStatusEvent) => void;
        }
        return { remove: async () => {} };
      },
    });
    vi.stubGlobal('fetch', vi.fn(async () => new Response(JSON.stringify(makeManifestPayload()), { status: 200 })));

    await checkForAndroidApkUpdates({ force: true });
    await vi.waitFor(() => expect(confirmMockA).toHaveBeenCalledTimes(1));

    statusCb?.({ sessionId: 501, status: 'cancelled', filePath: cachedPath });
    expect(getAndroidApkUpdateStatus().state).toBe('downloaded');
    expect(getAndroidApkUpdateStatus().autoInstallDeferredReason).toBe('manual_only');

    resolveConfirmA({ status: 'confirmation_launched', method: 'package_installer' });
    await new Promise((r) => setTimeout(r, 10));
    expect(getAndroidApkUpdateStatus().state).toBe('downloaded');
    expect(getAndroidApkUpdateStatus().autoInstallDeferredReason).toBe('manual_only');
    expect(fallbackSpyA).not.toHaveBeenCalled();

    // 2. cancelled arrives while confirmPendingUserAction is pending -> rejects pending_action_unavailable -> NO fallback!
    resetAndroidApkUpdaterForTests();
    setAndroidBridge(true);
    statusCb = null;
    let rejectConfirmB!: (err: Error) => void;
    const confirmMockB = vi.fn(() => new Promise<{ status: string; method?: 'package_installer' | 'action_view' }>((_resolve, reject) => {
      rejectConfirmB = reject;
    }));
    const fallbackSpyB = vi.fn();
    setAndroidApkUpdaterPluginForTests({
      getAppInfo: async () => ({
        versionCode: 2,
        versionName: '1.1',
        flavor: 'withFcm',
        packageName: 'com.im.codes',
        canRequestPackageInstalls: true,
        supportsUnpromptedUpdate: true,
        isAutoDownloadNetworkEligible: true,
        isMeteredConnection: false,
        recoveredDownload: {
          filePath: cachedPath,
          sha256: WITH_FCM_SHA,
          sizeBytes: 10_000,
          version: '1.2',
          versionCode: 3,
          installState: 'pending_user_action',
          sessionId: 501,
          pendingActionShown: false,
          hasPendingConfirmationIntent: false,
        },
      }),
      downloadApk: vi.fn(),
      cancelDownload: async () => ({ cancelled: false }),
      installDownloadedApk: fallbackSpyB,
      confirmPendingUserAction: confirmMockB,
      addListener: async (name, cb) => {
        if (name === 'apkInstallStatusChanged') {
          statusCb = cb as (event: AndroidApkInstallStatusEvent) => void;
        }
        return { remove: async () => {} };
      },
    });

    await checkForAndroidApkUpdates({ force: true });
    await vi.waitFor(() => expect(confirmMockB).toHaveBeenCalledTimes(1));

    statusCb?.({ sessionId: 501, status: 'cancelled', filePath: cachedPath });
    rejectConfirmB(Object.assign(new Error('No recoverable pending installation action'), { code: 'pending_action_unavailable' }));
    await new Promise((r) => setTimeout(r, 10));
    expect(getAndroidApkUpdateStatus().state).toBe('downloaded');
    expect(getAndroidApkUpdateStatus().autoInstallDeferredReason).toBe('manual_only');
    expect(fallbackSpyB).not.toHaveBeenCalled();

    // 3. succeeded arrives while manual confirmPendingAndroidApkInstall is pending -> permission_required return is ignored!
    resetAndroidApkUpdaterForTests();
    setAndroidBridge(true);
    statusCb = null;
    let resolveConfirmC!: (res: { status: string; method?: 'package_installer' | 'action_view' }) => void;
    const confirmMockC = vi.fn(() => new Promise<{ status: string; method?: 'package_installer' | 'action_view' }>((resolve) => {
      resolveConfirmC = resolve;
    }));
    setAndroidApkUpdaterPluginForTests({
      getAppInfo: async () => ({
        versionCode: 2,
        versionName: '1.1',
        flavor: 'withFcm',
        packageName: 'com.im.codes',
        canRequestPackageInstalls: true,
        supportsUnpromptedUpdate: true,
        isAutoDownloadNetworkEligible: true,
        isMeteredConnection: false,
        isAppInForeground: false,
        recoveredDownload: {
          filePath: cachedPath,
          sha256: WITH_FCM_SHA,
          sizeBytes: 10_000,
          version: '1.2',
          versionCode: 3,
          installState: 'pending_user_action',
          sessionId: 501,
          pendingActionShown: true,
          hasPendingConfirmationIntent: false,
        },
      }),
      downloadApk: vi.fn(),
      cancelDownload: async () => ({ cancelled: false }),
      installDownloadedApk: vi.fn(),
      confirmPendingUserAction: confirmMockC,
      addListener: async (name, cb) => {
        if (name === 'apkInstallStatusChanged') {
          statusCb = cb as (event: AndroidApkInstallStatusEvent) => void;
        }
        return { remove: async () => {} };
      },
    });
    await checkForAndroidApkUpdates({ force: true });
    const manualC = confirmPendingAndroidApkInstall();
    await vi.waitFor(() => expect(confirmMockC).toHaveBeenCalledTimes(1));

    statusCb?.({ sessionId: 501, status: 'succeeded', filePath: cachedPath });
    expect(getAndroidApkUpdateStatus().state).toBe('up_to_date');
    resolveConfirmC({ status: 'permission_required' });
    expect(await manualC).toBe(false);
    expect(getAndroidApkUpdateStatus().state).toBe('up_to_date');
  });

  it('defers expired pending_user_action to foreground_required preferFallback when busy starts mid-confirm across backgrounding and foreground resume', async () => {
    const cachedPath = '/data/user/0/com.im.codes/cache/apk-updates/imcodes-1.2.apk';

    // Branch A: busy starts while confirmPendingUserAction (sessionId=502) is in-flight,
    // rejects pending_action_unavailable, transfer finishes, host backgrounds (0 ordinary installs!),
    // then next idle foreground resume calls preferFallback=true ONCE.
    setAndroidBridge(true);
    let rejectConfirmA!: (err: Error) => void;
    const confirmMockA = vi.fn(() => new Promise<{ status: string; method?: 'package_installer' | 'action_view' }>((_resolve, reject) => {
      rejectConfirmA = reject;
    }));
    const installSpyA = vi.fn(async () => ({
      status: 'installer_launched' as const,
      method: 'action_view' as const,
      launched: true,
      requiresUserAction: true,
    }));
    setAndroidApkUpdaterPluginForTests({
      getAppInfo: async () => ({
        versionCode: 2,
        versionName: '1.1',
        flavor: 'withFcm',
        packageName: 'com.im.codes',
        canRequestPackageInstalls: true,
        supportsUnpromptedUpdate: true,
        isAutoDownloadNetworkEligible: true,
        isMeteredConnection: false,
        recoveredDownload: {
          filePath: cachedPath,
          sha256: WITH_FCM_SHA,
          sizeBytes: 10_000,
          version: '1.2',
          versionCode: 3,
          installState: 'pending_user_action',
          sessionId: 502,
          pendingActionShown: false,
          hasPendingConfirmationIntent: false,
        },
      }),
      downloadApk: vi.fn(),
      cancelDownload: async () => ({ cancelled: false }),
      installDownloadedApk: installSpyA,
      confirmPendingUserAction: confirmMockA,
      addListener: async () => ({ remove: async () => {} }),
    });
    vi.stubGlobal('fetch', vi.fn(async () => new Response(JSON.stringify(makeManifestPayload()), { status: 200 })));

    await checkForAndroidApkUpdates({ force: true });
    await vi.waitFor(() => expect(confirmMockA).toHaveBeenCalledTimes(1));

    const releaseTransferA = acquireBackgroundTransferKeepAlive();
    rejectConfirmA(Object.assign(new Error('No recoverable pending installation action'), { code: 'pending_action_unavailable' }));
    await vi.waitFor(() => {
      expect(getAndroidApkUpdateStatus().state).toBe('downloaded');
      expect(getAndroidApkUpdateStatus().autoInstallDeferredReason).toBe('foreground_required');
    });
    expect(installSpyA).not.toHaveBeenCalled();

    releaseTransferA();
    await handleAndroidApkBackgroundTransition();
    expect(installSpyA).not.toHaveBeenCalled();

    await handleAndroidApkForegroundResume();
    expect(installSpyA).toHaveBeenCalledTimes(1);
    expect(installSpyA).toHaveBeenCalledWith(expect.objectContaining({ preferFallback: true }));

    // Branch B: same mid-confirm busy -> ends transfer -> directly calls handleAndroidApkForegroundResume in foreground ->
    // calls preferFallback=true ONCE (never drops preferFallback back to ordinary PackageInstaller).
    resetAndroidApkUpdaterForTests();
    setAndroidBridge(true);
    let rejectConfirmB!: (err: Error) => void;
    const confirmMockB = vi.fn(() => new Promise<{ status: string; method?: 'package_installer' | 'action_view' }>((_resolve, reject) => {
      rejectConfirmB = reject;
    }));
    const installSpyB = vi.fn(async () => ({
      status: 'installer_launched' as const,
      method: 'action_view' as const,
      launched: true,
      requiresUserAction: true,
    }));
    setAndroidApkUpdaterPluginForTests({
      getAppInfo: async () => ({
        versionCode: 2,
        versionName: '1.1',
        flavor: 'withFcm',
        packageName: 'com.im.codes',
        canRequestPackageInstalls: true,
        supportsUnpromptedUpdate: true,
        isAutoDownloadNetworkEligible: true,
        isMeteredConnection: false,
        recoveredDownload: {
          filePath: cachedPath,
          sha256: WITH_FCM_SHA,
          sizeBytes: 10_000,
          version: '1.2',
          versionCode: 3,
          installState: 'pending_user_action',
          sessionId: 502,
          pendingActionShown: false,
          hasPendingConfirmationIntent: false,
        },
      }),
      downloadApk: vi.fn(),
      cancelDownload: async () => ({ cancelled: false }),
      installDownloadedApk: installSpyB,
      confirmPendingUserAction: confirmMockB,
      addListener: async () => ({ remove: async () => {} }),
    });

    await checkForAndroidApkUpdates({ force: true });
    await vi.waitFor(() => expect(confirmMockB).toHaveBeenCalledTimes(1));

    const releaseTransferB = acquireBackgroundTransferKeepAlive();
    rejectConfirmB(Object.assign(new Error('No recoverable pending installation action'), { code: 'pending_action_unavailable' }));
    await vi.waitFor(() => {
      expect(getAndroidApkUpdateStatus().state).toBe('downloaded');
      expect(getAndroidApkUpdateStatus().autoInstallDeferredReason).toBe('foreground_required');
    });

    // While still busy in foreground, resume must not launch yet
    await handleAndroidApkForegroundResume();
    expect(installSpyB).not.toHaveBeenCalled();

    releaseTransferB();
    await handleAndroidApkForegroundResume();
    await handleAndroidApkForegroundResume();
    expect(installSpyB).toHaveBeenCalledTimes(1);
    expect(installSpyB).toHaveBeenCalledWith(expect.objectContaining({ preferFallback: true }));
  });
});
