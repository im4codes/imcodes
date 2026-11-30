import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { waitFor } from '@testing-library/preact';

const WEB_ROOT = process.cwd().endsWith('/web') ? process.cwd() : join(process.cwd(), 'web');
const REPO_ROOT = join(WEB_ROOT, '..');

const isNativeMock = vi.fn();
const getServerUrlMock = vi.fn();
const notifyAppReadyMock = vi.fn();
const downloadMock = vi.fn();
const setBundleMock = vi.fn();
const currentBundleMock = vi.fn();
const resetBundleMock = vi.fn();
const deleteBundleMock = vi.fn();
const addListenerMock = vi.fn();
const preferencesGetMock = vi.fn();
const preferencesSetMock = vi.fn();

vi.mock('../src/native.js', () => ({
  isNative: (...args: unknown[]) => isNativeMock(...args),
  getServerUrl: (...args: unknown[]) => getServerUrlMock(...args),
}));

vi.mock('@capgo/capacitor-updater', () => ({
  CapacitorUpdater: {
    notifyAppReady: (...args: unknown[]) => notifyAppReadyMock(...args),
    download: (...args: unknown[]) => downloadMock(...args),
    set: (...args: unknown[]) => setBundleMock(...args),
    current: (...args: unknown[]) => currentBundleMock(...args),
    reset: (...args: unknown[]) => resetBundleMock(...args),
    delete: (...args: unknown[]) => deleteBundleMock(...args),
  },
}), { virtual: true });

vi.mock('@capacitor/app', () => ({
  App: {
    addListener: (...args: unknown[]) => addListenerMock(...args),
  },
}), { virtual: true });

vi.mock('@capacitor/preferences', () => ({
  Preferences: {
    get: (...args: unknown[]) => preferencesGetMock(...args),
    set: (...args: unknown[]) => preferencesSetMock(...args),
  },
}), { virtual: true });

describe('update manager', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    vi.resetModules();
    isNativeMock.mockReturnValue(true);
    getServerUrlMock.mockResolvedValue('https://deck.test');
    notifyAppReadyMock.mockResolvedValue(undefined);
    downloadMock.mockResolvedValue({ id: 'bundle-2' });
    setBundleMock.mockResolvedValue(undefined);
    currentBundleMock.mockResolvedValue({ bundle: { id: 'builtin', version: '', status: 'success' }, native: '1.2' });
    resetBundleMock.mockResolvedValue(undefined);
    deleteBundleMock.mockResolvedValue(undefined);
    preferencesGetMock.mockResolvedValue({ value: '1' });
    preferencesSetMock.mockResolvedValue(undefined);
    globalThis.localStorage?.clear?.();
    globalThis.sessionStorage?.clear?.();
    delete (globalThis as any).__IMCODES_NATIVE_BUILD_INFO__;
    vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url === '/app-build.json') {
        return {
          ok: true,
          json: async () => ({
            buildId: 'local-1',
            buildTime: '2026-05-10T00:00:00.000Z',
            builtAt: '2026-05-10T00:00:00.000Z',
          }),
        };
      }
      return {
        ok: true,
        json: async () => ({
          version: 2,
          sha256: 'abc',
          url: '/api/updates/bundle.zip',
          buildTime: '2026-05-11T00:00:00.000Z',
        }),
      };
    }));
  });

  afterEach(() => {
    delete (globalThis as any).__IMCODES_EDITION__;
    delete (globalThis as any).__IMCODES_NATIVE_BUILD_INFO__;
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  it('does nothing outside native shells and only initializes once', async () => {
    isNativeMock.mockReturnValue(false);
    const { initUpdateManager } = await import('../src/update-manager.js');

    await initUpdateManager();
    await initUpdateManager();

    expect(notifyAppReadyMock).not.toHaveBeenCalled();
    expect(addListenerMock).not.toHaveBeenCalled();
  });

  it('downloads and applies a newer manifest on cold start, then checks again on resume', async () => {
    const { initUpdateManager } = await import('../src/update-manager.js');

    await initUpdateManager();
    await initUpdateManager();

    expect(notifyAppReadyMock).toHaveBeenCalledTimes(1);
    expect(addListenerMock).toHaveBeenCalledTimes(1);
    await waitFor(() => expect(downloadMock).toHaveBeenCalledTimes(1));
    expect(fetch).toHaveBeenCalledWith('https://deck.test/api/updates/manifest.json', { cache: 'no-cache' });
    expect(downloadMock).toHaveBeenCalledWith({
      url: 'https://deck.test/api/updates/bundle.zip',
      version: '2',
    });
    expect(preferencesSetMock).toHaveBeenCalledWith({
      key: 'deck_ota_version:public:https://deck.test',
      value: '2',
    });
    expect(setBundleMock).toHaveBeenCalledWith({ id: 'bundle-2' });

    const resume = addListenerMock.mock.calls[0]?.[1] as (state: { isActive: boolean }) => void;
    preferencesGetMock.mockResolvedValueOnce({ value: '2' });
    resume({ isActive: false });
    resume({ isActive: true });
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(downloadMock).toHaveBeenCalledTimes(1);
  });

  it('silently skips missing servers, stale manifests, fetch failures, and download failures', async () => {
    getServerUrlMock.mockResolvedValueOnce('');
    const { initUpdateManager } = await import('../src/update-manager.js');
    await initUpdateManager();

    const resume = addListenerMock.mock.calls[0]?.[1] as (state: { isActive: boolean }) => void;
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(downloadMock).not.toHaveBeenCalled();

    getServerUrlMock.mockResolvedValue('https://deck.test');
    preferencesGetMock.mockResolvedValueOnce({ value: '3' });
    resume({ isActive: true });
    await waitFor(() => expect(fetch).toHaveBeenCalledTimes(1));
    expect(downloadMock).not.toHaveBeenCalled();

    (fetch as unknown as ReturnType<typeof vi.fn>).mockRejectedValueOnce(new Error('offline'));
    resume({ isActive: true });
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(downloadMock).not.toHaveBeenCalled();

    preferencesGetMock.mockResolvedValueOnce({ value: '0' });
    downloadMock.mockRejectedValueOnce(new Error('bad zip'));
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    resume({ isActive: true });
    await waitFor(() => expect(warn).toHaveBeenCalledWith('[OTA] Download failed:', expect.any(Error)));
  });

  it('skips OTA download when local /app-build.json buildTime is newer than or equal to remote manifest.buildTime, and falls back safely when missing or invalid', async () => {
    const fetchMock = vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url === '/app-build.json') {
        return {
          ok: true,
          json: async () => ({
            buildId: 'native-newer',
            buildTime: '2026-11-11T20:44:00.000Z',
          }),
        };
      }
      return {
        ok: true,
        json: async () => ({
          version: 5,
          sha256: 'stale-ota',
          url: '/api/updates/bundle.zip',
          buildTime: '2026-11-11T12:33:09.000Z',
        }),
      };
    });
    vi.stubGlobal('fetch', fetchMock);

    const { initUpdateManager } = await import('../src/update-manager.js');
    await initUpdateManager();

    await waitFor(() => expect(fetchMock).toHaveBeenCalledWith('/app-build.json', { cache: 'no-cache' }));
    expect(downloadMock).not.toHaveBeenCalled();
    expect(setBundleMock).not.toHaveBeenCalled();

    const resume = addListenerMock.mock.calls[0]?.[1] as (state: { isActive: boolean }) => void;

    // Equal timestamp (via builtAt fallback) must also skip OTA download
    fetchMock.mockImplementation(async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url === '/app-build.json') {
        return {
          ok: true,
          json: async () => ({
            buildId: 'native-equal',
            builtAt: '2026-11-11T20:44:00.000Z',
          }),
        };
      }
      return {
        ok: true,
        json: async () => ({
          version: 5,
          sha256: 'equal-ota',
          url: '/api/updates/bundle.zip',
          buildTime: '2026-11-11T20:44:00.000Z',
        }),
      };
    });
    resume({ isActive: true });
    await new Promise((resolve) => setTimeout(resolve, 10));
    expect(downloadMock).not.toHaveBeenCalled();

    // Missing /app-build.json (404) or invalid timestamp falls back safely and allows newer version download
    globalThis.localStorage?.removeItem?.('deck_builtin_build_info');
    fetchMock.mockImplementation(async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url === '/app-build.json') {
        return {
          ok: true,
          json: async () => ({
            buildId: 'invalid-date',
            buildTime: 'not-a-valid-timestamp',
          }),
        };
      }
      return {
        ok: true,
        json: async () => ({
          version: 5,
          sha256: 'valid-ota',
          url: '/api/updates/bundle.zip',
          buildTime: '2026-11-11T21:00:00.000Z',
        }),
      };
    });
    resume({ isActive: true });
    await waitFor(() => expect(downloadMock).toHaveBeenCalledTimes(1));

    const pbxproj = readFileSync(join(WEB_ROOT, 'ios/App/App.xcodeproj/project.pbxproj'), 'utf8');
    // App, ShareActionExtension, ShareExtension, IMCodesWatch, and BackgroundAssetsExtension each have Debug and Release configurations.
    expect(pbxproj.match(/CURRENT_PROJECT_VERSION = 1\.5\.1;/g)).toHaveLength(10);
    expect(pbxproj.match(/MARKETING_VERSION = 1\.5;/g)).toHaveLength(10);
    expect(pbxproj).not.toContain('MARKETING_VERSION = 1.4;');
    expect(pbxproj).not.toContain('CURRENT_PROJECT_VERSION = 1.5;');
    expect(pbxproj).not.toContain('CURRENT_PROJECT_VERSION = 1.4.2;');
    expect(pbxproj).not.toContain('CURRENT_PROJECT_VERSION = 1.4.1;');
    expect(pbxproj).not.toContain('CURRENT_PROJECT_VERSION = 1.4;');
    expect(pbxproj).not.toContain('CURRENT_PROJECT_VERSION = 1.3;');
    expect(pbxproj).not.toContain('MARKETING_VERSION = 1.3;');
    expect(pbxproj).not.toContain('CURRENT_PROJECT_VERSION = 1.2;');
    expect(pbxproj).not.toContain('MARKETING_VERSION = 1.2;');
    expect(pbxproj).not.toContain('CURRENT_PROJECT_VERSION = 1.1;');
    expect(pbxproj).not.toContain('MARKETING_VERSION = 1.1;');
  });

  it('resets incompatible cached OTA bundles (missing or older buildTime) to builtin without looping, then blocks re-downloading the stale bundle while allowing newer compatible updates', async () => {
    // 1. Native binary boots with an active stale OTA bundle (c84Qsje59L / v6175) older than native build
    (globalThis as any).__IMCODES_NATIVE_BUILD_INFO__ = {
      buildId: 'native-46fc7b80c9e6',
      buildTime: '2026-11-12T06:46:15.240Z',
    };
    currentBundleMock.mockResolvedValueOnce({
      bundle: { id: 'c84Qsje59L', version: '6175', status: 'success' },
      native: '1.2',
    });
    preferencesGetMock.mockImplementation(async ({ key }: { key: string }) => {
      if (key === 'deck_ota_bundle_meta:c84Qsje59L') {
        return {
          value: JSON.stringify({ origin: 'https://deck.test', edition: 'public', version: 6175 }),
        };
      }
      return { value: '1' };
    });
    vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url === '/app-build.json') {
        return { ok: false, status: 404, json: async () => ({}) };
      }
      return {
        ok: true,
        json: async () => ({
          version: 6175,
          sha256: 'stale-6175',
          url: '/api/updates/bundle.zip',
          buildTime: '2026-11-11T12:33:09.000Z',
        }),
      };
    }));

    const { initUpdateManager } = await import('../src/update-manager.js');
    await initUpdateManager();

    expect(resetBundleMock).toHaveBeenCalledWith({ toLastSuccessful: false });
    expect(deleteBundleMock).toHaveBeenCalledWith({ id: 'c84Qsje59L' });
    expect(preferencesSetMock).toHaveBeenCalledWith({
      key: 'deck_ota_version:public:https://deck.test',
      value: '6175',
    });
    // Must not mark the broken OTA bundle as appReady or download anything in the dying context
    expect(notifyAppReadyMock).not.toHaveBeenCalled();
    expect(downloadMock).not.toHaveBeenCalled();

    // 2. If reset resolved without switching bundle in the same session, loop guard prevents repeated reset
    // while still refusing to certify the incompatible bundle healthy via notifyAppReady.
    vi.resetModules();
    currentBundleMock.mockResolvedValueOnce({
      bundle: { id: 'c84Qsje59L', version: '6175', status: 'success' },
      native: '1.2',
    });
    preferencesGetMock.mockImplementation(async ({ key }: { key: string }) => {
      if (key === 'deck_ota_bundle_meta:c84Qsje59L') {
        return {
          value: JSON.stringify({ origin: 'https://deck.test', edition: 'public', version: 6175 }),
        };
      }
      return { value: '1' };
    });
    const { initUpdateManager: initAgainSameSession } = await import('../src/update-manager.js');
    await initAgainSameSession();
    expect(resetBundleMock).toHaveBeenCalledTimes(1);
    expect(notifyAppReadyMock).not.toHaveBeenCalled();

    // 3. After reload onto builtin, stale server manifest (v6175) is not re-downloaded, while compatible v6176 is allowed
    vi.resetModules();
    notifyAppReadyMock.mockClear();
    downloadMock.mockClear();
    currentBundleMock.mockResolvedValue({
      bundle: { id: 'builtin', version: '', status: 'success' },
      native: '1.2',
    });
    preferencesGetMock.mockResolvedValueOnce({ value: '6175' });
    vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url === '/app-build.json') {
        return {
          ok: true,
          json: async () => ({
            buildId: 'native-46fc7b80c9e6',
            buildTime: '2026-11-12T06:46:15.240Z',
          }),
        };
      }
      return {
        ok: true,
        json: async () => ({
          version: 6175,
          sha256: 'stale-6175',
          url: '/api/updates/bundle.zip',
          buildTime: '2026-11-11T12:33:09.000Z',
        }),
      };
    }));

    const { initUpdateManager: initOnBuiltin } = await import('../src/update-manager.js');
    await initOnBuiltin();
    await new Promise((resolve) => setTimeout(resolve, 10));
    expect(notifyAppReadyMock).toHaveBeenCalledTimes(1);
    expect(downloadMock).not.toHaveBeenCalled();

    // Now server publishes compatible newer v6176
    const resume = addListenerMock.mock.calls.at(-1)?.[1] as (state: { isActive: boolean }) => void;
    preferencesGetMock.mockResolvedValueOnce({ value: '6175' });
    downloadMock.mockResolvedValueOnce({ id: 'bundle-6176' });
    vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url === '/app-build.json') {
        return {
          ok: true,
          json: async () => ({
            buildId: 'native-46fc7b80c9e6',
            buildTime: '2026-11-12T06:46:15.240Z',
          }),
        };
      }
      return {
        ok: true,
        json: async () => ({
          version: 6176,
          sha256: 'fresh-6176',
          url: '/api/updates/bundle.zip',
          buildTime: '2026-11-12T10:00:00.000Z',
        }),
      };
    }));
    resume({ isActive: true });
    await waitFor(() => expect(downloadMock).toHaveBeenCalledWith({
      url: 'https://deck.test/api/updates/bundle.zip',
      version: '6176',
    }));

    // Verify iOS native bootstrap reconciliation contract in AppDelegate.swift
    const appDelegate = readFileSync(join(WEB_ROOT, 'ios/App/App/AppDelegate.swift'), 'utf8');
    expect(appDelegate).toContain('Self.reconcileCachedOtaBundles()');
    expect(appDelegate).toContain('NoCloud/ionic_built_snapshots');
    expect(appDelegate).toContain('window.__IMCODES_NATIVE_BUILD_INFO__');
  });

  it('never marks the same incompatible active OTA healthy after a reset failure and reload, allows one bounded retry, and acknowledges builtin once recovered', async () => {
    (globalThis as any).__IMCODES_NATIVE_BUILD_INFO__ = {
      buildId: 'native-new',
      buildTime: '2026-11-12T06:46:15.240Z',
    };
    currentBundleMock.mockResolvedValue({
      bundle: { id: 'stale6175', version: '6175' },
      native: '1.2',
    });
    preferencesGetMock.mockResolvedValue({ value: '6175' });
    resetBundleMock.mockRejectedValue(new Error('Reset failed'));
    deleteBundleMock.mockRejectedValue(new Error('cannot delete active bundle'));
    vi.stubGlobal('fetch', vi.fn(async () => ({ ok: false, status: 404 })));

    const first = await import('../src/update-manager.js');
    await first.initUpdateManager();
    expect(resetBundleMock).toHaveBeenCalledTimes(1);
    expect(notifyAppReadyMock).not.toHaveBeenCalled();
    expect(globalThis.sessionStorage?.getItem('deck_ota_reset_guard:stale6175')).toBe('retry:1');

    // A WebView reload still serves the same incompatible bundle after failed native reset.
    // JS module state restarts, while sessionStorage survives a reload.
    // One bounded retry is allowed, and notifyAppReady must remain uncalled.
    vi.resetModules();
    const second = await import('../src/update-manager.js');
    await second.initUpdateManager();
    expect(resetBundleMock).toHaveBeenCalledTimes(2);
    expect(notifyAppReadyMock).not.toHaveBeenCalled();
    expect(globalThis.sessionStorage?.getItem('deck_ota_reset_guard:stale6175')).toBe('1');

    // A third reload or re-init in the same session hits the terminal throttle guard ('1'):
    // neither reset() nor notifyAppReady() is called.
    await second.initUpdateManager();
    expect(resetBundleMock).toHaveBeenCalledTimes(2);
    expect(notifyAppReadyMock).not.toHaveBeenCalled();

    // Once native reset/recovery switches the active bundle to builtin, notifyAppReady is called once
    // and the reset guard is cleared.
    currentBundleMock.mockResolvedValue({
      bundle: { id: 'builtin', version: '' },
      native: '1.2',
    });
    await second.initUpdateManager();
    expect(notifyAppReadyMock).toHaveBeenCalledTimes(1);
    expect(globalThis.sessionStorage?.getItem('deck_ota_reset_guard:stale6175')).toBeNull();
  });

  it('supports universal public App shell OTA across public <-> enterprise servers, reconciles enterprise OTA safely on newer public builtins, and enforces same-edition & fail-closed guards', async () => {
    const storedByKey = new Map<string, string>();
    preferencesGetMock.mockImplementation(async ({ key }: { key: string }) => ({
      value: storedByKey.get(key) ?? null,
    }));
    preferencesSetMock.mockImplementation(async ({ key, value }: { key: string; value: string }) => {
      storedByKey.set(key, value);
    });

    // 1. Public builtin (Nov 30) connecting to enterprise server (Nov 29 OTA) downloads & applies enterprise bundle
    (globalThis as any).__IMCODES_EDITION__ = 'public';
    (globalThis as any).__IMCODES_NATIVE_BUILD_INFO__ = {
      buildId: 'pub-native-nov30',
      buildTime: '2026-11-30T10:00:00.000Z',
      edition: 'public',
    };
    getServerUrlMock.mockResolvedValue('https://ent.example.com');
    currentBundleMock.mockResolvedValue({ bundle: { id: 'builtin', version: '' }, native: '1.5' });
    downloadMock.mockResolvedValueOnce({ id: 'bundle-ent-v5' });
    vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL) => {
      if (String(input) === '/app-build.json') {
        return {
          ok: true,
          json: async () => ({
            buildId: 'pub-native-nov30',
            buildTime: '2026-11-30T10:00:00.000Z',
            edition: 'public',
          }),
        };
      }
      return {
        ok: true,
        json: async () => ({
          version: 5,
          sha256: 'ent-sha5',
          url: '/api/updates/bundle.zip',
          buildTime: '2026-11-29T08:00:00.000Z',
          edition: 'enterprise',
        }),
      };
    }));

    const { initUpdateManager } = await import('../src/update-manager.js');
    await initUpdateManager();
    await waitFor(() => expect(setBundleMock).toHaveBeenCalledWith({ id: 'bundle-ent-v5' }));
    expect(downloadMock).toHaveBeenCalledWith({
      url: 'https://ent.example.com/api/updates/bundle.zip',
      version: '5',
    });
    expect(storedByKey.get('deck_ota_version:enterprise:https://ent.example.com')).toBe('5');
    expect(JSON.parse(storedByKey.get('deck_ota_bundle_meta:bundle-ent-v5')!)).toEqual({
      origin: 'https://ent.example.com',
      edition: 'enterprise',
      version: 5,
      buildTime: '2026-11-29T08:00:00.000Z',
    });
    expect(JSON.parse(storedByKey.get('deck_ota_active_owner')!)).toEqual({
      origin: 'https://ent.example.com',
      edition: 'enterprise',
      version: 5,
      bundleId: 'bundle-ent-v5',
    });

    // 2. Cold boot inside active enterprise OTA bundle (Nov 29) when public builtin is Nov 30:
    //    reconcileActiveOtaBundle MUST keep it active (no reset/poison!), confirm v5, and NOT re-download in a loop.
    vi.resetModules();
    resetBundleMock.mockClear();
    notifyAppReadyMock.mockClear();
    downloadMock.mockClear();
    setBundleMock.mockClear();
    (globalThis as any).__IMCODES_EDITION__ = 'enterprise';
    (globalThis as any).__IMCODES_NATIVE_BUILD_INFO__ = {
      buildId: 'pub-native-nov30',
      buildTime: '2026-11-30T10:00:00.000Z',
      edition: 'public',
    };
    currentBundleMock.mockResolvedValue({ bundle: { id: 'bundle-ent-v5', version: '5' }, native: '1.5' });
    vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL) => {
      if (String(input) === '/app-build.json') {
        return {
          ok: true,
          json: async () => ({
            buildId: 'ent-build-5',
            buildTime: '2026-11-29T08:00:00.000Z',
            edition: 'enterprise',
          }),
        };
      }
      return {
        ok: true,
        json: async () => ({
          version: 5,
          sha256: 'ent-sha5',
          url: '/api/updates/bundle.zip',
          buildTime: '2026-11-29T08:00:00.000Z',
          edition: 'enterprise',
        }),
      };
    }));

    const { initUpdateManager: initOnEnterpriseOta } = await import('../src/update-manager.js');
    await initOnEnterpriseOta();
    expect(resetBundleMock).not.toHaveBeenCalled();
    expect(notifyAppReadyMock).toHaveBeenCalledTimes(1);
    await new Promise((resolve) => setTimeout(resolve, 15));
    expect(downloadMock).not.toHaveBeenCalled();

    // Same-edition downgrade on enterprise server (v6 older Nov 28 <= active Nov 29) must still be skipped
    const resumeOnEnt = addListenerMock.mock.calls.at(-1)?.[1] as (state: { isActive: boolean }) => void;
    vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL) => {
      if (String(input) === '/app-build.json') {
        return {
          ok: true,
          json: async () => ({
            buildId: 'ent-build-5',
            buildTime: '2026-11-29T08:00:00.000Z',
            edition: 'enterprise',
          }),
        };
      }
      return {
        ok: true,
        json: async () => ({
          version: 6,
          sha256: 'ent-older-6',
          url: '/api/updates/bundle.zip',
          buildTime: '2026-11-28T08:00:00.000Z',
          edition: 'enterprise',
        }),
      };
    }));
    resumeOnEnt({ isActive: true });
    await new Promise((resolve) => setTimeout(resolve, 15));
    expect(downloadMock).not.toHaveBeenCalled();

    // 3a. Switch back from enterprise OTA to public server whose OTA is OLDER than public builtin (Nov 25 <= Nov 30):
    //     must roll back to public builtin cleanly and clear enterprise origin cache.
    getServerUrlMock.mockResolvedValue('https://pub-old.example.com');
    vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL) => {
      if (String(input) === '/app-build.json') {
        return {
          ok: true,
          json: async () => ({
            buildId: 'ent-build-5',
            buildTime: '2026-11-29T08:00:00.000Z',
            edition: 'enterprise',
          }),
        };
      }
      return {
        ok: true,
        json: async () => ({
          version: 12,
          sha256: 'pub-old-12',
          url: '/api/updates/bundle.zip',
          buildTime: '2026-11-25T00:00:00.000Z',
          edition: 'public',
        }),
      };
    }));
    resumeOnEnt({ isActive: true });
    await waitFor(() => expect(resetBundleMock).toHaveBeenCalledWith({ toLastSuccessful: false }));
    expect(downloadMock).not.toHaveBeenCalled();
    expect(storedByKey.get('deck_ota_version:enterprise:https://ent.example.com')).toBe('');

    // 3b. Switch back from enterprise OTA to public server whose OTA is NEWER than public builtin (Dec 1 > Nov 30):
    //     on resume from enterprise OTA -> directly downloads & applies public OTA and clears enterprise cache;
    //     on cold start inside stale enterprise OTA -> resets back to builtin first and next boot installs public OTA.
    vi.resetModules();
    resetBundleMock.mockClear();
    downloadMock.mockClear();
    setBundleMock.mockClear();
    storedByKey.set('deck_ota_version:enterprise:https://ent.example.com', '5');
    storedByKey.set(
      'deck_ota_bundle_meta:bundle-ent-v5',
      JSON.stringify({ origin: 'https://ent.example.com', edition: 'enterprise', version: 5, buildTime: '2026-11-29T08:00:00.000Z' }),
    );
    storedByKey.set(
      'deck_ota_active_owner',
      JSON.stringify({ origin: 'https://ent.example.com', edition: 'enterprise', version: 5, bundleId: 'bundle-ent-v5' }),
    );
    (globalThis as any).__IMCODES_EDITION__ = 'enterprise';
    (globalThis as any).__IMCODES_NATIVE_BUILD_INFO__ = {
      buildId: 'pub-native-nov30',
      buildTime: '2026-11-30T10:00:00.000Z',
      edition: 'public',
    };
    currentBundleMock.mockResolvedValue({ bundle: { id: 'bundle-ent-v5', version: '5' }, native: '1.5' });
    getServerUrlMock.mockResolvedValue('https://ent.example.com');
    vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL) => {
      if (String(input) === '/app-build.json') {
        return {
          ok: true,
          json: async () => ({
            buildId: 'ent-build-5',
            buildTime: '2026-11-29T08:00:00.000Z',
            edition: 'enterprise',
          }),
        };
      }
      return {
        ok: true,
        json: async () => ({
          version: 5,
          sha256: 'ent-sha5',
          url: '/api/updates/bundle.zip',
          buildTime: '2026-11-29T08:00:00.000Z',
          edition: 'enterprise',
        }),
      };
    }));
    const { initUpdateManager: initEntToNewPub } = await import('../src/update-manager.js');
    await initEntToNewPub();
    const resumeToNewPub = addListenerMock.mock.calls.at(-1)?.[1] as (state: { isActive: boolean }) => void;
    getServerUrlMock.mockResolvedValue('https://pub-new.example.com');
    downloadMock.mockResolvedValueOnce({ id: 'bundle-pub-v20' });
    vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL) => {
      if (String(input) === '/app-build.json') {
        return {
          ok: true,
          json: async () => ({
            buildId: 'ent-build-5',
            buildTime: '2026-11-29T08:00:00.000Z',
            edition: 'enterprise',
          }),
        };
      }
      return {
        ok: true,
        json: async () => ({
          version: 20,
          sha256: 'pub-new-20',
          url: '/api/updates/bundle.zip',
          buildTime: '2026-12-01T00:00:00.000Z',
          edition: 'public',
        }),
      };
    }));
    resumeToNewPub({ isActive: true });
    await waitFor(() => expect(setBundleMock).toHaveBeenCalledWith({ id: 'bundle-pub-v20' }));
    expect(resetBundleMock).not.toHaveBeenCalled();
    expect(storedByKey.get('deck_ota_version:enterprise:https://ent.example.com')).toBe('');
    expect(storedByKey.get('deck_ota_version:public:https://pub-new.example.com')).toBe('20');

    // Return to ent.example.com while running on public builtin (even if Preferences had old v5):
    // compiledEdition ('public') !== remoteEdition ('enterprise'), so activeMatchesCurrentServer is false and v5 re-installs cleanly!
    vi.resetModules();
    downloadMock.mockClear();
    setBundleMock.mockClear();
    storedByKey.set('deck_ota_version:enterprise:https://ent.example.com', '5');
    (globalThis as any).__IMCODES_EDITION__ = 'public';
    currentBundleMock.mockResolvedValue({ bundle: { id: 'builtin', version: '' }, native: '1.5' });
    getServerUrlMock.mockResolvedValue('https://ent.example.com');
    downloadMock.mockResolvedValueOnce({ id: 'bundle-ent-v5-reapply' });
    vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL) => {
      if (String(input) === '/app-build.json') {
        return {
          ok: true,
          json: async () => ({
            buildId: 'pub-native-nov30',
            buildTime: '2026-11-30T10:00:00.000Z',
            edition: 'public',
          }),
        };
      }
      return {
        ok: true,
        json: async () => ({
          version: 5,
          sha256: 'ent-sha5',
          url: '/api/updates/bundle.zip',
          buildTime: '2026-11-29T08:00:00.000Z',
          edition: 'enterprise',
        }),
      };
    }));
    const { initUpdateManager: initBackToEnt } = await import('../src/update-manager.js');
    await initBackToEnt();
    await waitFor(() => expect(setBundleMock).toHaveBeenCalledWith({ id: 'bundle-ent-v5-reapply' }));

    // 4. Fail closed on manifest.version <= 0, corrupt/unknown edition, or self-inconsistent active bundle edition
    vi.resetModules();
    downloadMock.mockClear();
    resetBundleMock.mockClear();
    (globalThis as any).__IMCODES_EDITION__ = 'public';
    currentBundleMock.mockResolvedValue({ bundle: { id: 'builtin', version: '' }, native: '1.5' });
    getServerUrlMock.mockResolvedValue('https://ent.example.com');
    vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL) => {
      if (String(input) === '/app-build.json') {
        return {
          ok: true,
          json: async () => ({ buildId: 'pub-native-nov30', buildTime: '2026-11-30T10:00:00.000Z', edition: 'public' }),
        };
      }
      return {
        ok: true,
        json: async () => ({
          version: 0,
          sha256: 'zero',
          url: '/api/updates/bundle.zip',
          buildTime: '2026-12-02T00:00:00.000Z',
          edition: 'enterprise',
        }),
      };
    }));
    const { initUpdateManager: initZeroVersion } = await import('../src/update-manager.js');
    await initZeroVersion();
    await new Promise((resolve) => setTimeout(resolve, 15));
    expect(downloadMock).not.toHaveBeenCalled();

    // Corrupt app-build.json edition on boot (public JS with bogus/mismatched app-build edition) rejects & poisons
    vi.resetModules();
    deleteBundleMock.mockClear();
    resetBundleMock.mockClear();
    notifyAppReadyMock.mockClear();
    currentBundleMock.mockResolvedValue({ bundle: { id: 'corrupt-bundle', version: '42' }, native: '1.5' });
    storedByKey.set(
      'deck_ota_bundle_meta:corrupt-bundle',
      JSON.stringify({ origin: 'https://alpha.example.com', edition: 'enterprise', version: 42 }),
    );
    vi.stubGlobal('fetch', vi.fn(async () => ({
      ok: true,
      json: async () => ({ buildId: 'corrupt', buildTime: '2026-12-05T00:00:00.000Z', edition: 'enterprise' }),
    })));
    const { initUpdateManager: initCorrupt } = await import('../src/update-manager.js');
    await initCorrupt();
    expect(resetBundleMock).toHaveBeenCalledWith({ toLastSuccessful: false });
    expect(deleteBundleMock).toHaveBeenCalledWith({ id: 'corrupt-bundle' });
    expect(notifyAppReadyMock).not.toHaveBeenCalled();

    // 5. Poison isolation across (originA, 'enterprise') vs (originA, 'public') and (originB, 'enterprise'):
    //    poisoning v42 on (https://alpha.example.com, 'enterprise') must NOT block v42 on (https://alpha.example.com, 'public') or (https://beta.example.com, 'enterprise').
    vi.resetModules();
    downloadMock.mockClear();
    setBundleMock.mockClear();
    (globalThis as any).__IMCODES_EDITION__ = 'public';
    currentBundleMock.mockResolvedValue({ bundle: { id: 'builtin', version: '' }, native: '1.5' });
    getServerUrlMock.mockResolvedValue('https://alpha.example.com');
    downloadMock.mockResolvedValueOnce({ id: 'bundle-alpha-pub-42' });
    vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL) => {
      if (String(input) === '/app-build.json') {
        return {
          ok: true,
          json: async () => ({ buildId: 'pub-native-nov30', buildTime: '2026-11-30T10:00:00.000Z', edition: 'public' }),
        };
      }
      return {
        ok: true,
        json: async () => ({
          version: 42,
          sha256: 'alpha-pub-42',
          url: '/api/updates/bundle.zip',
          buildTime: '2026-12-05T00:00:00.000Z',
          edition: 'public',
        }),
      };
    }));
    const { initUpdateManager: initPoisonIsolation } = await import('../src/update-manager.js');
    await initPoisonIsolation();
    await waitFor(() => expect(storedByKey.get('deck_ota_version:public:https://alpha.example.com')).toBe('42'));

    getServerUrlMock.mockResolvedValue('https://beta.example.com');
    downloadMock.mockResolvedValueOnce({ id: 'bundle-beta-ent-42' });
    const resumePoison = addListenerMock.mock.calls.at(-1)?.[1] as (state: { isActive: boolean }) => void;
    vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL) => {
      if (String(input) === '/app-build.json') {
        return {
          ok: true,
          json: async () => ({ buildId: 'pub-native-nov30', buildTime: '2026-11-30T10:00:00.000Z', edition: 'public' }),
        };
      }
      return {
        ok: true,
        json: async () => ({
          version: 42,
          sha256: 'beta-ent-42',
          url: '/api/updates/bundle.zip',
          buildTime: '2026-12-05T00:00:00.000Z',
          edition: 'enterprise',
        }),
      };
    }));
    resumePoison({ isActive: true });
    await waitFor(() => expect(storedByKey.get('deck_ota_version:enterprise:https://beta.example.com')).toBe('42'));
  });

  it('ensures vite.config.ts never defaults BUILD_TIME to empty string and server/Dockerfile avoids version: 0 on manual builds while keeping explicit OTA_VERSION', () => {
    const viteConfig = readFileSync(join(WEB_ROOT, 'vite.config.ts'), 'utf8');
    expect(viteConfig).toMatch(/process\.env\.BUILD_TIME\?\.trim\(\)\s*\|\|\s*new Date\(\)\.toISOString\(\)/);

    const dockerfile = readFileSync(join(REPO_ROOT, 'server/Dockerfile'), 'utf8');
    expect(dockerfile).toContain('EFFECTIVE_OTA_VERSION="${OTA_VERSION}"');
    expect(dockerfile).toContain('EFFECTIVE_OTA_VERSION=$(date -u +%s)');

    const runShellVersionSnippet = (otaVersion: string): { version: number } => {
      const out = execFileSync(
        'sh',
        [
          '-c',
          'EFFECTIVE_OTA_VERSION="${OTA_VERSION}"; if ! printf "%s" "$EFFECTIVE_OTA_VERSION" | grep -Eq "^[1-9][0-9]*$"; then EFFECTIVE_OTA_VERSION=$(date -u +%s); fi; printf \'{"version":%s}\' "$EFFECTIVE_OTA_VERSION"',
        ],
        { env: { ...process.env, OTA_VERSION: otaVersion }, encoding: 'utf8' },
      );
      return JSON.parse(out) as { version: number };
    };

    expect(runShellVersionSnippet('0').version).toBeGreaterThan(0);
    expect(runShellVersionSnippet('').version).toBeGreaterThan(0);
    expect(runShellVersionSnippet('7965').version).toBe(7965);
  });
});
