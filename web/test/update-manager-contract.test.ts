import { execFileSync } from 'node:child_process';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { waitFor } from '@testing-library/preact';
import { resolveBuildTime } from '../enterprise-alias.js';

const WEB_ROOT = process.cwd().endsWith('/web') ? process.cwd() : join(process.cwd(), 'web');
const REPO_ROOT = join(WEB_ROOT, '..');

const isNativeMock = vi.fn();
const getServerUrlMock = vi.fn();
const notifyAppReadyMock = vi.fn();
const downloadMock = vi.fn();
const setBundleMock = vi.fn();
const nextBundleMock = vi.fn();
const getNextBundleMock = vi.fn();
const setMultiDelayMock = vi.fn();
const cancelDelayMock = vi.fn();
const currentBundleMock = vi.fn();
const getFailedUpdateMock = vi.fn();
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
    next: (...args: unknown[]) => nextBundleMock(...args),
    getNextBundle: (...args: unknown[]) => getNextBundleMock(...args),
    setMultiDelay: (...args: unknown[]) => setMultiDelayMock(...args),
    cancelDelay: (...args: unknown[]) => cancelDelayMock(...args),
    current: (...args: unknown[]) => currentBundleMock(...args),
    getFailedUpdate: (...args: unknown[]) => getFailedUpdateMock(...args),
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
    let simNextBundle: { id: string } | null = null;
    setBundleMock.mockImplementation(async () => {
      simNextBundle = null;
    });
    nextBundleMock.mockImplementation(async ({ id }: { id: string }) => {
      simNextBundle = id === 'builtin' ? null : { id };
    });
    getNextBundleMock.mockImplementation(async () => simNextBundle);
    setMultiDelayMock.mockResolvedValue(undefined);
    cancelDelayMock.mockResolvedValue(undefined);
    currentBundleMock.mockResolvedValue({ bundle: { id: 'builtin', version: '', status: 'success' }, native: '1.2' });
    getFailedUpdateMock.mockResolvedValue(null);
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
          sha256: 'a'.repeat(64),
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

  it('downloads and stages a newer manifest in background on cold start (next + kill delay, emits OTA_UPDATE_READY_EVENT) without calling set(), promotes via applyPendingOtaUpdate() or next cold start, and checks again on resume', async () => {
    const {
      initUpdateManager,
      OTA_UPDATE_READY_EVENT,
      getPendingOtaUpdateReady,
      applyPendingOtaUpdate,
    } = await import('../src/update-manager.js');

    const storedByKey = new Map<string, string>([
      ['deck_ota_version:public:https://deck.test', '1'],
    ]);
    preferencesGetMock.mockImplementation(async ({ key }: { key: string }) => ({
      value: storedByKey.get(key) ?? null,
    }));
    preferencesSetMock.mockImplementation(async ({ key, value }: { key: string; value: string }) => {
      storedByKey.set(key, value);
    });

    const readyEvents: Array<{ version: number; buildTime?: string; origin: string }> = [];
    const onReady = (ev: Event) => {
      readyEvents.push((ev as CustomEvent).detail);
    };
    window.addEventListener(OTA_UPDATE_READY_EVENT, onReady);

    try {
      await initUpdateManager();
      await initUpdateManager();

      expect(notifyAppReadyMock).toHaveBeenCalledTimes(1);
      expect(addListenerMock).toHaveBeenCalledTimes(1);
      await waitFor(() => expect(nextBundleMock).toHaveBeenCalledWith({ id: 'bundle-2' }));
      expect(fetch).toHaveBeenCalledWith('https://deck.test/api/updates/manifest.json', { cache: 'no-cache' });
      expect(downloadMock).toHaveBeenCalledWith({
        url: 'https://deck.test/api/updates/bundle.zip',
        version: '2',
        checksum: 'a'.repeat(64),
      });
      expect(setMultiDelayMock).toHaveBeenCalledWith({ delayConditions: [{ kind: 'kill' }] });
      expect(setBundleMock).not.toHaveBeenCalled();
      expect(readyEvents).toEqual([
        { version: 2, buildTime: '2026-05-11T00:00:00.000Z', origin: 'https://deck.test' },
      ]);
      expect(getPendingOtaUpdateReady()).toEqual({
        version: 2,
        buildTime: '2026-05-11T00:00:00.000Z',
        origin: 'https://deck.test',
      });

      const applied = await applyPendingOtaUpdate();
      expect(applied).toBe(true);
      expect(setBundleMock).toHaveBeenCalledWith({ id: 'bundle-2' });
      expect(storedByKey.get('deck_ota_version:public:https://deck.test')).toBe('2');
      expect(getPendingOtaUpdateReady()).toBeNull();

      const resume = addListenerMock.mock.calls[0]?.[1] as (state: { isActive: boolean }) => void;
      storedByKey.set('deck_ota_version:public:https://deck.test', '2');
      resume({ isActive: false });
      resume({ isActive: true });
      await new Promise((resolve) => setTimeout(resolve, 0));
      expect(downloadMock).toHaveBeenCalledTimes(1);
    } finally {
      window.removeEventListener(OTA_UPDATE_READY_EVENT, onReady);
    }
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
          sha256: 'b'.repeat(64),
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
          sha256: 'c'.repeat(64),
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
          sha256: 'd'.repeat(64),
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
          sha256: 'e'.repeat(64),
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
          sha256: 'e'.repeat(64),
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
          sha256: 'f'.repeat(64),
          url: '/api/updates/bundle.zip',
          buildTime: '2026-11-12T10:00:00.000Z',
        }),
      };
    }));
    resume({ isActive: true });
    await waitFor(() => expect(downloadMock).toHaveBeenCalledWith({
      url: 'https://deck.test/api/updates/bundle.zip',
      version: '6176',
      checksum: 'f'.repeat(64),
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
          sha256: '1'.repeat(64),
          url: '/api/updates/bundle.zip',
          buildTime: '2026-11-29T08:00:00.000Z',
          edition: 'enterprise',
        }),
      };
    }));

    const { initUpdateManager, applyPendingOtaUpdate } = await import('../src/update-manager.js');
    await initUpdateManager();
    await waitFor(() => expect(nextBundleMock).toHaveBeenCalledWith({ id: 'bundle-ent-v5' }));
    expect(setBundleMock).not.toHaveBeenCalled();
    expect(await applyPendingOtaUpdate()).toBe(true);
    await waitFor(() => expect(setBundleMock).toHaveBeenCalledWith({ id: 'bundle-ent-v5' }));
    expect(downloadMock).toHaveBeenCalledWith({
      url: 'https://ent.example.com/api/updates/bundle.zip',
      version: '5',
      checksum: '1'.repeat(64),
    });
    expect(storedByKey.get('deck_ota_version:enterprise:https://ent.example.com')).toBe('5');
    expect(JSON.parse(storedByKey.get('deck_ota_bundle_meta:bundle-ent-v5')!)).toEqual({
      origin: 'https://ent.example.com',
      edition: 'enterprise',
      versionSource: 'ci',
      version: 5,
      buildTime: '2026-11-29T08:00:00.000Z',
    });
    expect(JSON.parse(storedByKey.get('deck_ota_active_owner')!)).toEqual({
      origin: 'https://ent.example.com',
      edition: 'enterprise',
      versionSource: 'ci',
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
          sha256: '1'.repeat(64),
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
          sha256: '2'.repeat(64),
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
          sha256: '3'.repeat(64),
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
          sha256: '1'.repeat(64),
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
          sha256: '4'.repeat(64),
          url: '/api/updates/bundle.zip',
          buildTime: '2026-12-01T00:00:00.000Z',
          edition: 'public',
        }),
      };
    }));
    resumeToNewPub({ isActive: true });
    await waitFor(() => expect(nextBundleMock).toHaveBeenCalledWith({ id: 'bundle-pub-v20' }));
    expect(setBundleMock).not.toHaveBeenCalled();
    expect(resetBundleMock).not.toHaveBeenCalled();
    expect(storedByKey.get('deck_ota_version:enterprise:https://ent.example.com')).toBe('');
    expect(storedByKey.get('deck_ota_version:public:https://pub-new.example.com')).toBeUndefined();
    expect(JSON.parse(storedByKey.get('deck_ota_next_owner')!).bundleId).toBe('bundle-pub-v20');

    // Cold launch after queuing next(): bundle-pub-v20 boots and reconciles version=20 onto pub-new.example.com.
    vi.resetModules();
    setBundleMock.mockClear();
    nextBundleMock.mockClear();
    downloadMock.mockClear();
    (globalThis as any).__IMCODES_EDITION__ = 'public';
    currentBundleMock.mockResolvedValue({ bundle: { id: 'bundle-pub-v20', version: '20' }, native: '1.5' });
    vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL) => {
      if (String(input) === '/app-build.json') {
        return {
          ok: true,
          json: async () => ({
            buildId: 'pub-ota-20',
            buildTime: '2026-12-01T00:00:00.000Z',
            edition: 'public',
          }),
        };
      }
      return {
        ok: true,
        json: async () => ({
          version: 20,
          sha256: '4'.repeat(64),
          url: '/api/updates/bundle.zip',
          buildTime: '2026-12-01T00:00:00.000Z',
          edition: 'public',
        }),
      };
    }));
    const { initUpdateManager: initPubCold } = await import('../src/update-manager.js');
    await initPubCold();
    await waitFor(() => expect(storedByKey.get('deck_ota_version:public:https://pub-new.example.com')).toBe('20'));
    expect(storedByKey.get('deck_ota_next_owner')).toBe('');
    expect(JSON.parse(storedByKey.get('deck_ota_active_owner')!).bundleId).toBe('bundle-pub-v20');
    expect(downloadMock).not.toHaveBeenCalled();
    expect(setBundleMock).not.toHaveBeenCalled();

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
          sha256: '1'.repeat(64),
          url: '/api/updates/bundle.zip',
          buildTime: '2026-11-29T08:00:00.000Z',
          edition: 'enterprise',
        }),
      };
    }));
    const { initUpdateManager: initBackToEnt, applyPendingOtaUpdate: applyBackToEnt } = await import('../src/update-manager.js');
    await initBackToEnt();
    await waitFor(() => expect(nextBundleMock).toHaveBeenCalledWith({ id: 'bundle-ent-v5-reapply' }));
    expect(setBundleMock).not.toHaveBeenCalled();
    expect(await applyBackToEnt()).toBe(true);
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
          sha256: '5'.repeat(64),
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
          sha256: '6'.repeat(64),
          url: '/api/updates/bundle.zip',
          buildTime: '2026-12-05T00:00:00.000Z',
          edition: 'public',
        }),
      };
    }));
    const {
      initUpdateManager: initPoisonIsolation,
      applyPendingOtaUpdate: applyPoisonIsolation,
    } = await import('../src/update-manager.js');
    await initPoisonIsolation();
    await waitFor(() => expect(nextBundleMock).toHaveBeenCalledWith({ id: 'bundle-alpha-pub-42' }));
    expect(setBundleMock).not.toHaveBeenCalled();
    expect(await applyPoisonIsolation()).toBe(true);
    expect(storedByKey.get('deck_ota_version:public:https://alpha.example.com')).toBe('42');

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
          sha256: '7'.repeat(64),
          url: '/api/updates/bundle.zip',
          buildTime: '2026-12-05T00:00:00.000Z',
          edition: 'enterprise',
        }),
      };
    }));
    setBundleMock.mockClear();
    nextBundleMock.mockClear();
    resumePoison({ isActive: true });
    await waitFor(() => expect(nextBundleMock).toHaveBeenCalledWith({ id: 'bundle-beta-ent-42' }));
    expect(setBundleMock).not.toHaveBeenCalled();
    expect(storedByKey.get('deck_ota_version:enterprise:https://beta.example.com')).toBeUndefined();

    // Cold launch promotes bundle-beta-ent-42 and confirms enterprise v42 without attributing to alpha
    vi.resetModules();
    currentBundleMock.mockResolvedValue({ bundle: { id: 'bundle-beta-ent-42', version: '42' }, native: '1.5' });
    vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL) => {
      if (String(input) === '/app-build.json') {
        return {
          ok: true,
          json: async () => ({ buildId: 'ent-ota-42', buildTime: '2026-12-05T00:00:00.000Z', edition: 'enterprise' }),
        };
      }
      return {
        ok: true,
        json: async () => ({
          version: 42,
          sha256: '7'.repeat(64),
          url: '/api/updates/bundle.zip',
          buildTime: '2026-12-05T00:00:00.000Z',
          edition: 'enterprise',
        }),
      };
    }));
    const { initUpdateManager: initBetaCold } = await import('../src/update-manager.js');
    await initBetaCold();
    await waitFor(() => expect(storedByKey.get('deck_ota_version:enterprise:https://beta.example.com')).toBe('42'));
  });

  it('rejects non-object roots, explicit bad edition/versionSource values, and corrupt stored provenance while failing over on server switch', async () => {
    const storedByKey = new Map<string, string>();
    preferencesGetMock.mockImplementation(async ({ key }: { key: string }) => ({
      value: storedByKey.get(key) ?? null,
    }));
    preferencesSetMock.mockImplementation(async ({ key, value }: { key: string; value: string }) => {
      storedByKey.set(key, value);
    });

    // 1. Explicit bad remote manifest payloads (null root, edition: 42, edition: null, edition: '') while running stale alpha OTA
    //    must never parse as 'public' AND must trigger safe cross-origin rollback back to builtin!
    const badManifests: unknown[] = [
      null,
      { version: 10, sha256: 'a'.repeat(64), url: '/api/updates/bundle.zip', buildTime: '2026-12-01T00:00:00.000Z', edition: 42 },
      { version: 10, sha256: 'a'.repeat(64), url: '/api/updates/bundle.zip', buildTime: '2026-12-01T00:00:00.000Z', edition: null },
      { version: 10, sha256: 'a'.repeat(64), url: '/api/updates/bundle.zip', buildTime: '2026-12-01T00:00:00.000Z', edition: '' },
      { version: 10, sha256: 'a'.repeat(64), url: '/api/updates/bundle.zip', buildTime: '2026-12-01T00:00:00.000Z', versionSource: 'nightly' },
    ];

    for (const [idx, badManifest] of badManifests.entries()) {
      vi.resetModules();
      resetBundleMock.mockClear();
      downloadMock.mockClear();
      storedByKey.clear();
      storedByKey.set('deck_ota_version:public:https://alpha.example.com', '5');
      storedByKey.set(
        'deck_ota_bundle_meta:bundle-alpha-5',
        JSON.stringify({ origin: 'https://alpha.example.com', edition: 'public', version: 5, buildTime: '2026-11-29T00:00:00.000Z' }),
      );
      storedByKey.set(
        'deck_ota_active_owner',
        JSON.stringify({ origin: 'https://alpha.example.com', edition: 'public', version: 5, bundleId: 'bundle-alpha-5' }),
      );
      currentBundleMock.mockResolvedValue({ bundle: { id: 'bundle-alpha-5', version: '5' }, native: '1.5' });
      getServerUrlMock.mockResolvedValue('https://alpha.example.com');
      vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL) => {
        if (String(input) === '/app-build.json') {
          return { ok: true, json: async () => ({ buildId: 'alpha-5', buildTime: '2026-11-29T00:00:00.000Z', edition: 'public' }) };
        }
        return {
          ok: true,
          json: async () => ({
            version: 5,
            sha256: 'b'.repeat(64),
            url: '/api/updates/bundle.zip',
            buildTime: '2026-11-29T00:00:00.000Z',
            edition: 'public',
          }),
        };
      }));
      const { initUpdateManager } = await import('../src/update-manager.js');
      await initUpdateManager();

      const resume = addListenerMock.mock.calls.at(-1)?.[1] as (state: { isActive: boolean }) => void;
      getServerUrlMock.mockResolvedValue(`https://bad-${idx}.example.com`);
      vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL) => {
        if (String(input) === '/app-build.json') {
          return { ok: true, json: async () => ({ buildId: 'alpha-5', buildTime: '2026-11-29T00:00:00.000Z', edition: 'public' }) };
        }
        return { ok: true, json: async () => badManifest };
      }));
      resume({ isActive: true });
      await waitFor(() => expect(resetBundleMock).toHaveBeenCalledWith({ toLastSuccessful: false }));
      expect(downloadMock).not.toHaveBeenCalled();
    }

    // 2. Corrupt active /app-build.json (root null or explicit edition 42/null/'') and corrupt stored bundle provenance
    //    must fail closed on startup reconciliation (reset + delete) instead of misidentifying as unprovenanced/public.
    const corruptBootCases: Array<{ buildJson: unknown; metaRaw?: string }> = [
      { buildJson: null },
      { buildJson: { buildId: 'b1', buildTime: '2026-12-05T00:00:00.000Z', edition: 42 } },
      { buildJson: { buildId: 'b2', buildTime: '2026-12-05T00:00:00.000Z', edition: null } },
      { buildJson: { buildId: 'b3', buildTime: '2026-12-05T00:00:00.000Z', edition: '' } },
      {
        buildJson: { buildId: 'b4', buildTime: '2026-12-05T00:00:00.000Z', edition: 'public' },
        metaRaw: '{"origin":"https://alpha.example.com","edition":42}',
      },
    ];
    for (const [idx, c] of corruptBootCases.entries()) {
      vi.resetModules();
      resetBundleMock.mockClear();
      deleteBundleMock.mockClear();
      notifyAppReadyMock.mockClear();
      storedByKey.clear();
      const bundleId = `corrupt-boot-${idx}`;
      if (c.metaRaw) {
        storedByKey.set(`deck_ota_bundle_meta:${bundleId}`, c.metaRaw);
      }
      currentBundleMock.mockResolvedValue({ bundle: { id: bundleId, version: '9' }, native: '1.5' });
      getServerUrlMock.mockResolvedValue('https://alpha.example.com');
      vi.stubGlobal('fetch', vi.fn(async () => ({ ok: true, json: async () => c.buildJson })));
      const { initUpdateManager } = await import('../src/update-manager.js');
      await initUpdateManager();
      expect(resetBundleMock).toHaveBeenCalledWith({ toLastSuccessful: false });
      expect(deleteBundleMock).toHaveBeenCalledWith({ id: bundleId });
      expect(notifyAppReadyMock).not.toHaveBeenCalled();
    }
  });

  it('forwards normalized SHA-256 checksum to CapacitorUpdater.download, rejects invalid hashes, and rolls back safely on mismatch', async () => {
    const storedByKey = new Map<string, string>();
    preferencesGetMock.mockImplementation(async ({ key }: { key: string }) => ({
      value: storedByKey.get(key) ?? null,
    }));
    preferencesSetMock.mockImplementation(async ({ key, value }: { key: string; value: string }) => {
      storedByKey.set(key, value);
    });

    // 1. Uppercase 64-hex sha256 is normalized lowercase and passed as checksum on both public and enterprise downloads
    const upperSha = 'AB'.repeat(32);
    const lowerSha = upperSha.toLowerCase();
    getServerUrlMock.mockResolvedValue('https://ent.example.com');
    currentBundleMock.mockResolvedValue({ bundle: { id: 'builtin', version: '' }, native: '1.5' });
    downloadMock.mockResolvedValueOnce({ id: 'bundle-ent-sha' });
    vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL) => {
      if (String(input) === '/app-build.json') {
        return { ok: true, json: async () => ({ buildId: 'pub-1', buildTime: '2026-11-30T00:00:00.000Z', edition: 'public' }) };
      }
      return {
        ok: true,
        json: async () => ({
          version: 8,
          sha256: upperSha,
          url: '/api/updates/bundle.zip',
          buildTime: '2026-12-01T00:00:00.000Z',
          edition: 'enterprise',
        }),
      };
    }));
    const { initUpdateManager, applyPendingOtaUpdate } = await import('../src/update-manager.js');
    await initUpdateManager();
    await waitFor(() => expect(downloadMock).toHaveBeenCalledWith({
      url: 'https://ent.example.com/api/updates/bundle.zip',
      version: '8',
      checksum: lowerSha,
    }));
    await waitFor(() => expect(nextBundleMock).toHaveBeenCalledWith({ id: 'bundle-ent-sha' }));
    expect(setBundleMock).not.toHaveBeenCalled();
    expect(await applyPendingOtaUpdate()).toBe(true);
    await waitFor(() => expect(setBundleMock).toHaveBeenCalledWith({ id: 'bundle-ent-sha' }));

    // 2. Non-hex or short sha256 fails closed before download
    const resume = addListenerMock.mock.calls.at(-1)?.[1] as (state: { isActive: boolean }) => void;
    downloadMock.mockClear();
    setBundleMock.mockClear();
    getServerUrlMock.mockResolvedValue('https://bad-sha.example.com');
    vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL) => {
      if (String(input) === '/app-build.json') {
        return { ok: true, json: async () => ({ buildId: 'pub-1', buildTime: '2026-11-30T00:00:00.000Z', edition: 'public' }) };
      }
      return {
        ok: true,
        json: async () => ({
          version: 9,
          sha256: 'not-a-64-hex-sha',
          url: '/api/updates/bundle.zip',
          buildTime: '2026-12-01T00:00:00.000Z',
          edition: 'public',
        }),
      };
    }));
    resume({ isActive: true });
    await new Promise((resolve) => setTimeout(resolve, 15));
    expect(downloadMock).not.toHaveBeenCalled();

    // 3. When CapacitorUpdater.download rejects with checksum mismatch during cross-edition server switch (ent -> pub),
    //    must NOT call set(), must NOT store target owner/version, and MUST safely roll back off stale ent bundle!
    vi.resetModules();
    downloadMock.mockClear();
    setBundleMock.mockClear();
    resetBundleMock.mockClear();
    storedByKey.clear();
    storedByKey.set('deck_ota_version:enterprise:https://ent.example.com', '8');
    storedByKey.set(
      'deck_ota_bundle_meta:bundle-ent-sha',
      JSON.stringify({ origin: 'https://ent.example.com', edition: 'enterprise', version: 8, buildTime: '2026-12-01T00:00:00.000Z' }),
    );
    storedByKey.set(
      'deck_ota_active_owner',
      JSON.stringify({ origin: 'https://ent.example.com', edition: 'enterprise', version: 8, bundleId: 'bundle-ent-sha' }),
    );
    (globalThis as any).__IMCODES_EDITION__ = 'enterprise';
    (globalThis as any).__IMCODES_NATIVE_BUILD_INFO__ = {
      buildId: 'pub-1',
      buildTime: '2026-11-30T00:00:00.000Z',
      edition: 'public',
    };
    currentBundleMock.mockResolvedValue({ bundle: { id: 'bundle-ent-sha', version: '8' }, native: '1.5' });
    getServerUrlMock.mockResolvedValue('https://ent.example.com');
    vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL) => {
      if (String(input) === '/app-build.json') {
        return { ok: true, json: async () => ({ buildId: 'ent-8', buildTime: '2026-12-01T00:00:00.000Z', edition: 'enterprise' }) };
      }
      return {
        ok: true,
        json: async () => ({
          version: 8,
          sha256: lowerSha,
          url: '/api/updates/bundle.zip',
          buildTime: '2026-12-01T00:00:00.000Z',
          edition: 'enterprise',
        }),
      };
    }));
    const { initUpdateManager: initEntActive } = await import('../src/update-manager.js');
    await initEntActive();

    const resumeSwitch = addListenerMock.mock.calls.at(-1)?.[1] as (state: { isActive: boolean }) => void;
    getServerUrlMock.mockResolvedValue('https://pub-mismatch.example.com');
    downloadMock.mockRejectedValueOnce(new Error('Checksum verification failed'));
    vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL) => {
      if (String(input) === '/app-build.json') {
        return { ok: true, json: async () => ({ buildId: 'ent-8', buildTime: '2026-12-01T00:00:00.000Z', edition: 'enterprise' }) };
      }
      return {
        ok: true,
        json: async () => ({
          version: 30,
          sha256: 'c'.repeat(64),
          url: '/api/updates/bundle.zip',
          buildTime: '2026-12-05T00:00:00.000Z',
          edition: 'public',
        }),
      };
    }));
    resumeSwitch({ isActive: true });
    await waitFor(() => expect(resetBundleMock).toHaveBeenCalledWith({ toLastSuccessful: false }));
    expect(setBundleMock).not.toHaveBeenCalled();
    expect(storedByKey.get('deck_ota_version:public:https://pub-mismatch.example.com')).toBeUndefined();
    expect(storedByKey.get('deck_ota_active_owner')).toBe('');
  });

  it('serializes owner/preferences mutations so a delayed stale active_owner write cannot clobber a newer server switch', async () => {
    const storedByKey = new Map<string, string>();
    let releaseDelayedOwnerWrite!: () => void;
    let ownerWriteADeferred = false;

    preferencesGetMock.mockImplementation(async ({ key }: { key: string }) => ({
      value: storedByKey.get(key) ?? null,
    }));
    preferencesSetMock.mockImplementation(async ({ key, value }: { key: string; value: string }) => {
      if (key === 'deck_ota_active_owner' && value.includes('bundle-A') && !ownerWriteADeferred) {
        ownerWriteADeferred = true;
        await new Promise<void>((resolve) => {
          releaseDelayedOwnerWrite = resolve;
        });
      }
      storedByKey.set(key, value);
    });

    currentBundleMock.mockResolvedValue({ bundle: { id: 'builtin', version: '' }, native: '1.5' });
    getServerUrlMock.mockResolvedValue('https://alpha.example.com');
    downloadMock
      .mockResolvedValueOnce({ id: 'bundle-A' })
      .mockResolvedValueOnce({ id: 'bundle-B' });
    vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL) => {
      if (String(input) === '/app-build.json') {
        return { ok: true, json: async () => ({ buildId: 'pub-1', buildTime: '2026-11-30T00:00:00.000Z', edition: 'public' }) };
      }
      return {
        ok: true,
        json: async () => ({
          version: 10,
          sha256: '8'.repeat(64),
          url: '/api/updates/bundle.zip',
          buildTime: '2026-12-01T00:00:00.000Z',
          edition: 'public',
        }),
      };
    }));

    const { initUpdateManager, applyPendingOtaUpdate } = await import('../src/update-manager.js');
    await initUpdateManager();
    await waitFor(() => expect(nextBundleMock).toHaveBeenCalledWith({ id: 'bundle-A' }));
    nextBundleMock.mockClear();

    const applyA = applyPendingOtaUpdate();
    await waitFor(() => expect(ownerWriteADeferred).toBe(true));

    // Switch to B while A is paused waiting on its deck_ota_active_owner Preferences.set!
    const resume = addListenerMock.mock.calls.at(-1)?.[1] as (state: { isActive: boolean }) => void;
    getServerUrlMock.mockResolvedValue('https://beta.example.com');
    vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL) => {
      if (String(input) === '/app-build.json') {
        return { ok: true, json: async () => ({ buildId: 'pub-1', buildTime: '2026-11-30T00:00:00.000Z', edition: 'public' }) };
      }
      return {
        ok: true,
        json: async () => ({
          version: 20,
          sha256: '9'.repeat(64),
          url: '/api/updates/bundle.zip',
          buildTime: '2026-12-02T00:00:00.000Z',
          edition: 'enterprise',
        }),
      };
    }));
    resume({ isActive: true });

    // Now resolve A's delayed Preferences.set; A must clean up ONLY bundle-A and yield lock so B queues cleanly via next().
    releaseDelayedOwnerWrite();
    expect(await applyA).toBe(false);
    await waitFor(() => expect(nextBundleMock).toHaveBeenCalledWith({ id: 'bundle-B' }));
    await waitFor(() => expect(deleteBundleMock).toHaveBeenCalledWith({ id: 'bundle-A' }));

    expect(setBundleMock).not.toHaveBeenCalled();
    expect(nextBundleMock).toHaveBeenCalledWith({ id: 'bundle-B' });
    expect(JSON.parse(storedByKey.get('deck_ota_next_owner')!)).toEqual({
      origin: 'https://beta.example.com',
      edition: 'enterprise',
      versionSource: 'ci',
      version: 20,
      bundleId: 'bundle-B',
    });
    expect(storedByKey.get('deck_ota_version:enterprise:https://beta.example.com')).toBeUndefined();
    expect(storedByKey.get('deck_ota_version:public:https://alpha.example.com') || '').toBe('');
  });

  it('isolates manual fallback versionSource from CI commit-count OTA versions, allows newer CI upgrades, blocks older CI, and keeps dedup/poison isolated', async () => {
    const storedByKey = new Map<string, string>();
    preferencesGetMock.mockImplementation(async ({ key }: { key: string }) => ({
      value: storedByKey.get(key) ?? null,
    }));
    preferencesSetMock.mockImplementation(async ({ key, value }: { key: string; value: string }) => {
      storedByKey.set(key, value);
    });

    // 1. Install manual fallback build (version: 1796001800, versionSource: 'fallback', Nov 29 10:00)
    (globalThis as any).__IMCODES_NATIVE_BUILD_INFO__ = {
      buildId: 'pub-native-nov01',
      buildTime: '2026-11-01T00:00:00.000Z',
      edition: 'public',
    };
    getServerUrlMock.mockResolvedValue('https://manual-then-ci.example.com');
    currentBundleMock.mockResolvedValue({ bundle: { id: 'builtin', version: '' }, native: '1.5' });
    downloadMock.mockResolvedValueOnce({ id: 'bundle-fallback-1' });
    vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL) => {
      if (String(input) === '/app-build.json') {
        return { ok: true, json: async () => ({ buildId: 'pub-native-nov01', buildTime: '2026-11-01T00:00:00.000Z', edition: 'public' }) };
      }
      return {
        ok: true,
        json: async () => ({
          version: 1796001800,
          versionSource: 'fallback',
          sha256: '1'.repeat(64),
          url: '/api/updates/bundle.zip',
          buildTime: '2026-11-29T10:00:00.000Z',
          edition: 'public',
        }),
      };
    }));
    const { initUpdateManager, applyPendingOtaUpdate } = await import('../src/update-manager.js');
    await initUpdateManager();
    await waitFor(() => expect(nextBundleMock).toHaveBeenCalledWith({ id: 'bundle-fallback-1' }));
    expect(setBundleMock).not.toHaveBeenCalled();
    expect(await applyPendingOtaUpdate()).toBe(true);
    await waitFor(() => expect(storedByKey.get('deck_ota_version:fallback:public:https://manual-then-ci.example.com')).toBe('1796001800'));

    // 2. Re-boot on active manual fallback build serving same fallback version -> NO re-download loop;
    //    receiving an OLDER CI build (Nov 29 08:00 <= Nov 29 10:00) -> blocked by timestamp anti-downgrade.
    vi.resetModules();
    downloadMock.mockClear();
    setBundleMock.mockClear();
    currentBundleMock.mockResolvedValue({ bundle: { id: 'bundle-fallback-1', version: '1796001800' }, native: '1.5' });
    vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL) => {
      if (String(input) === '/app-build.json') {
        return { ok: true, json: async () => ({ buildId: 'fallback-1', buildTime: '2026-11-29T10:00:00.000Z', edition: 'public' }) };
      }
      return {
        ok: true,
        json: async () => ({
          version: 1796001800,
          versionSource: 'fallback',
          sha256: '1'.repeat(64),
          url: '/api/updates/bundle.zip',
          buildTime: '2026-11-29T10:00:00.000Z',
          edition: 'public',
        }),
      };
    }));
    const { initUpdateManager: initOnFallback } = await import('../src/update-manager.js');
    await initOnFallback();
    await new Promise((resolve) => setTimeout(resolve, 15));
    expect(downloadMock).not.toHaveBeenCalled();

    const resumeFallback = addListenerMock.mock.calls.at(-1)?.[1] as (state: { isActive: boolean }) => void;
    vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL) => {
      if (String(input) === '/app-build.json') {
        return { ok: true, json: async () => ({ buildId: 'fallback-1', buildTime: '2026-11-29T10:00:00.000Z', edition: 'public' }) };
      }
      return {
        ok: true,
        json: async () => ({
          version: 7964,
          versionSource: 'ci',
          sha256: '2'.repeat(64),
          url: '/api/updates/bundle.zip',
          buildTime: '2026-11-29T08:00:00.000Z',
          edition: 'public',
        }),
      };
    }));
    resumeFallback({ isActive: true });
    await new Promise((resolve) => setTimeout(resolve, 15));
    expect(downloadMock).not.toHaveBeenCalled();

    // 3. Same origin later publishes NEWER CI build (v7965, Nov 29 12:00 > Nov 29 10:00):
    //    numeric 7965 < 1796001800 MUST NOT block cross-sequence upgrade!
    downloadMock.mockResolvedValueOnce({ id: 'bundle-ci-7965' });
    vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL) => {
      if (String(input) === '/app-build.json') {
        return { ok: true, json: async () => ({ buildId: 'fallback-1', buildTime: '2026-11-29T10:00:00.000Z', edition: 'public' }) };
      }
      return {
        ok: true,
        json: async () => ({
          version: 7965,
          sha256: '3'.repeat(64),
          url: '/api/updates/bundle.zip',
          buildTime: '2026-11-29T12:00:00.000Z',
          edition: 'public',
        }),
      };
    }));
    resumeFallback({ isActive: true });
    await waitFor(() => expect(nextBundleMock).toHaveBeenCalledWith({ id: 'bundle-ci-7965' }));
    expect(setBundleMock).not.toHaveBeenCalled();
    expect(storedByKey.get('deck_ota_version:fallback:public:https://manual-then-ci.example.com')).toBe('');
    expect(storedByKey.get('deck_ota_version:public:https://manual-then-ci.example.com')).toBeUndefined();

    // Cold launch after queuing CI bundle-ci-7965 confirms version=7965 on CI key.
    vi.resetModules();
    nextBundleMock.mockClear();
    currentBundleMock.mockResolvedValue({ bundle: { id: 'bundle-ci-7965', version: '7965' }, native: '1.5' });
    vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL) => {
      if (String(input) === '/app-build.json') {
        return { ok: true, json: async () => ({ buildId: 'ci-7965', buildTime: '2026-11-29T12:00:00.000Z', edition: 'public' }) };
      }
      return {
        ok: true,
        json: async () => ({
          version: 7965,
          sha256: '3'.repeat(64),
          url: '/api/updates/bundle.zip',
          buildTime: '2026-11-29T12:00:00.000Z',
          edition: 'public',
        }),
      };
    }));
    const { initUpdateManager: initCi7965 } = await import('../src/update-manager.js');
    await initCi7965();
    await waitFor(() => expect(storedByKey.get('deck_ota_version:public:https://manual-then-ci.example.com')).toBe('7965'));

    // 4. Poisoned manual fallback bundle (v1800000000) does NOT block subsequent CI release (v7966) on the same origin!
    vi.resetModules();
    downloadMock.mockClear();
    setBundleMock.mockClear();
    resetBundleMock.mockClear();
    deleteBundleMock.mockClear();
    storedByKey.clear();
    storedByKey.set(
      'deck_ota_bundle_meta:bad-fallback',
      JSON.stringify({
        origin: 'https://poison-seq.example.com',
        edition: 'public',
        versionSource: 'fallback',
        version: 1800000000,
      }),
    );
    (globalThis as any).__IMCODES_NATIVE_BUILD_INFO__ = {
      buildId: 'pub-native-nov30',
      buildTime: '2026-11-30T00:00:00.000Z',
      edition: 'public',
    };
    currentBundleMock.mockResolvedValue({ bundle: { id: 'bad-fallback', version: '1800000000' }, native: '1.5' });
    getServerUrlMock.mockResolvedValue('https://poison-seq.example.com');
    vi.stubGlobal('fetch', vi.fn(async () => ({
      ok: true,
      json: async () => ({ buildId: 'bad-fb', buildTime: '2026-11-29T00:00:00.000Z', edition: 'public' }),
    })));
    const { initUpdateManager: initPoisonFallback } = await import('../src/update-manager.js');
    await initPoisonFallback();
    expect(resetBundleMock).toHaveBeenCalledWith({ toLastSuccessful: false });
    expect(storedByKey.get('deck_ota_rejected_version:fallback:public:https://poison-seq.example.com')).toContain('1800000000');

    vi.resetModules();
    currentBundleMock.mockResolvedValue({ bundle: { id: 'builtin', version: '' }, native: '1.5' });
    downloadMock.mockResolvedValueOnce({ id: 'bundle-ci-7966' });
    vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL) => {
      if (String(input) === '/app-build.json') {
        return { ok: true, json: async () => ({ buildId: 'pub-native-nov30', buildTime: '2026-11-30T00:00:00.000Z', edition: 'public' }) };
      }
      return {
        ok: true,
        json: async () => ({
          version: 7966,
          versionSource: 'ci',
          sha256: '4'.repeat(64),
          url: '/api/updates/bundle.zip',
          buildTime: '2026-12-01T00:00:00.000Z',
          edition: 'public',
        }),
      };
    }));
    const {
      initUpdateManager: initAfterFallbackPoison,
      applyPendingOtaUpdate: applyAfterFallbackPoison,
    } = await import('../src/update-manager.js');
    await initAfterFallbackPoison();
    await waitFor(() => expect(nextBundleMock).toHaveBeenCalledWith({ id: 'bundle-ci-7966' }));
    expect(setBundleMock).not.toHaveBeenCalled();
    expect(await applyAfterFallbackPoison()).toBe(true);
    expect(setBundleMock).toHaveBeenCalledWith({ id: 'bundle-ci-7966' });
    expect(storedByKey.get('deck_ota_version:public:https://poison-seq.example.com')).toBe('7966');
  });

  it('aborts commit before native set if provenance persistence fails and preserves applied bundle/owner if trailing version confirmation fails', async () => {
    const storedByKey = new Map<string, string>();
    let failProvenanceWrite = true;
    let failVersionConfirmWrite = false;

    preferencesGetMock.mockImplementation(async ({ key }: { key: string }) => ({
      value: storedByKey.get(key) ?? null,
    }));
    preferencesSetMock.mockImplementation(async ({ key, value }: { key: string; value: string }) => {
      if (failProvenanceWrite && key.startsWith('deck_ota_bundle_meta:')) {
        throw new Error('Disk full writing provenance');
      }
      if (failVersionConfirmWrite && key.startsWith('deck_ota_version:')) {
        throw new Error('Transient Preferences error confirming version');
      }
      storedByKey.set(key, value);
    });

    // 1a. Provenance persistence failure before set() must NOT call CapacitorUpdater.set() and must delete uncommitted candidate
    (globalThis as any).__IMCODES_EDITION__ = 'public';
    (globalThis as any).__IMCODES_NATIVE_BUILD_INFO__ = {
      buildId: 'pub-native-1',
      buildTime: '2026-11-30T00:00:00.000Z',
      edition: 'public',
    };
    currentBundleMock.mockResolvedValue({ bundle: { id: 'builtin', version: '' }, native: '1.5' });
    getServerUrlMock.mockResolvedValue('https://ent-persist.example.com');
    downloadMock.mockResolvedValueOnce({ id: 'enterprise-7-failed-meta' });
    vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL) => {
      if (String(input) === '/app-build.json') {
        return { ok: true, json: async () => ({ buildId: 'pub-native-1', buildTime: '2026-11-30T00:00:00.000Z', edition: 'public' }) };
      }
      return {
        ok: true,
        json: async () => ({
          version: 7,
          sha256: 'e'.repeat(64),
          url: '/api/updates/bundle.zip',
          buildTime: '2026-11-29T12:00:00.000Z',
          edition: 'enterprise',
        }),
      };
    }));
    const { initUpdateManager } = await import('../src/update-manager.js');
    await initUpdateManager();
    await waitFor(() => expect(deleteBundleMock).toHaveBeenCalledWith({ id: 'enterprise-7-failed-meta' }));
    expect(setBundleMock).not.toHaveBeenCalled();
    expect(storedByKey.get('deck_ota_active_owner')).toBeUndefined();
    expect(storedByKey.get('deck_ota_version:enterprise:https://ent-persist.example.com')).toBeUndefined();

    // 1b. Storage recovers on next cold boot -> installs enterprise-7 once; third cold boot inside enterprise-7 has persisted provenance so no duplicate set()!
    vi.resetModules();
    failProvenanceWrite = false;
    deleteBundleMock.mockClear();
    downloadMock.mockClear();
    setBundleMock.mockClear();
    downloadMock.mockResolvedValueOnce({ id: 'enterprise-7' });
    const {
      initUpdateManager: initRecovered,
      applyPendingOtaUpdate: applyRecovered,
    } = await import('../src/update-manager.js');
    await initRecovered();
    await waitFor(() => expect(nextBundleMock).toHaveBeenCalledWith({ id: 'enterprise-7' }));
    expect(setBundleMock).not.toHaveBeenCalled();
    expect(await applyRecovered()).toBe(true);
    expect(setBundleMock).toHaveBeenCalledWith({ id: 'enterprise-7' });
    expect(storedByKey.get('deck_ota_bundle_meta:enterprise-7')).toContain('"enterprise"');

    vi.resetModules();
    downloadMock.mockClear();
    setBundleMock.mockClear();
    (globalThis as any).__IMCODES_EDITION__ = 'enterprise';
    currentBundleMock.mockResolvedValue({ bundle: { id: 'enterprise-7', version: '7' }, native: '1.5' });
    vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL) => {
      if (String(input) === '/app-build.json') {
        return { ok: true, json: async () => ({ buildId: 'ent-7', buildTime: '2026-11-29T12:00:00.000Z', edition: 'enterprise' }) };
      }
      return {
        ok: true,
        json: async () => ({
          version: 7,
          sha256: 'e'.repeat(64),
          url: '/api/updates/bundle.zip',
          buildTime: '2026-11-29T12:00:00.000Z',
          edition: 'enterprise',
        }),
      };
    }));
    const { initUpdateManager: initBootAfterPersist } = await import('../src/update-manager.js');
    await initBootAfterPersist();
    await new Promise((resolve) => setTimeout(resolve, 15));
    expect(downloadMock).not.toHaveBeenCalled();
    expect(setBundleMock).not.toHaveBeenCalled();

    // 2a. Native set() succeeds for enterprise-3, and ONLY trailing Preferences.set(deck_ota_version) throws:
    //     must NOT delete enterprise-3, must NOT clear owner, and must NOT roll back!
    vi.resetModules();
    storedByKey.clear();
    downloadMock.mockClear();
    setBundleMock.mockClear();
    deleteBundleMock.mockClear();
    resetBundleMock.mockClear();
    failVersionConfirmWrite = true;
    (globalThis as any).__IMCODES_EDITION__ = 'public';
    currentBundleMock.mockResolvedValue({ bundle: { id: 'builtin', version: '' }, native: '1.5' });
    getServerUrlMock.mockResolvedValue('https://ent-tail.example.com');
    downloadMock.mockResolvedValueOnce({ id: 'enterprise-3' });
    vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL) => {
      if (String(input) === '/app-build.json') {
        return { ok: true, json: async () => ({ buildId: 'pub-native-1', buildTime: '2026-11-30T00:00:00.000Z', edition: 'public' }) };
      }
      return {
        ok: true,
        json: async () => ({
          version: 3,
          sha256: 'f'.repeat(64),
          url: '/api/updates/bundle.zip',
          buildTime: '2026-11-29T10:00:00.000Z',
          edition: 'enterprise',
        }),
      };
    }));
    const {
      initUpdateManager: initTailError,
      applyPendingOtaUpdate: applyTailError,
    } = await import('../src/update-manager.js');
    await initTailError();
    await waitFor(() => expect(nextBundleMock).toHaveBeenCalledWith({ id: 'enterprise-3' }));
    expect(setBundleMock).not.toHaveBeenCalled();
    expect(await applyTailError()).toBe(true);
    expect(setBundleMock).toHaveBeenCalledWith({ id: 'enterprise-3' });
    await new Promise((resolve) => setTimeout(resolve, 15));
    expect(deleteBundleMock).not.toHaveBeenCalled();
    expect(resetBundleMock).not.toHaveBeenCalled();
    expect(JSON.parse(storedByKey.get('deck_ota_active_owner')!)).toEqual({
      origin: 'https://ent-tail.example.com',
      edition: 'enterprise',
      versionSource: 'ci',
      version: 3,
      bundleId: 'enterprise-3',
    });
    expect(storedByKey.get('deck_ota_bundle_meta:enterprise-3')).toContain('"version":3');

    // 2b. Next cold start on enterprise-3 reconciles & backfills deck_ota_version and avoids re-downloading v3
    vi.resetModules();
    failVersionConfirmWrite = false;
    downloadMock.mockClear();
    setBundleMock.mockClear();
    (globalThis as any).__IMCODES_EDITION__ = 'enterprise';
    currentBundleMock.mockResolvedValue({ bundle: { id: 'enterprise-3', version: '3' }, native: '1.5' });
    vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL) => {
      if (String(input) === '/app-build.json') {
        return { ok: true, json: async () => ({ buildId: 'ent-3', buildTime: '2026-11-29T10:00:00.000Z', edition: 'enterprise' }) };
      }
      return {
        ok: true,
        json: async () => ({
          version: 3,
          sha256: 'f'.repeat(64),
          url: '/api/updates/bundle.zip',
          buildTime: '2026-11-29T10:00:00.000Z',
          edition: 'enterprise',
        }),
      };
    }));
    const { initUpdateManager: initTailReconcile } = await import('../src/update-manager.js');
    await initTailReconcile();
    expect(storedByKey.get('deck_ota_version:enterprise:https://ent-tail.example.com')).toBe('3');
    await new Promise((resolve) => setTimeout(resolve, 15));
    expect(downloadMock).not.toHaveBeenCalled();
  });

  it('deduplicates across three cold starts and blocks numeric downgrades via verified provenance even when deck_ota_version writes persistently fail and manifest buildTime is later than bundle buildTime, while still allowing upgrades', async () => {
    const storedByKey = new Map<string, string>();
    let remoteManifestVersion = 7;
    let remoteManifestBuildTime = '2026-11-29T12:05:00.000Z';
    let remoteManifestSha = 'a'.repeat(64);

    preferencesGetMock.mockImplementation(async ({ key }: { key: string }) => ({
      value: storedByKey.get(key) ?? null,
    }));
    preferencesSetMock.mockImplementation(async ({ key, value }: { key: string; value: string }) => {
      if (key.startsWith('deck_ota_version:')) {
        throw new Error('Persistent Preferences error writing deck_ota_version');
      }
      storedByKey.set(key, value);
    });

    (globalThis as any).__IMCODES_NATIVE_BUILD_INFO__ = {
      buildId: 'pub-native-1',
      buildTime: '2026-11-30T00:00:00.000Z',
      edition: 'public',
    };
    getServerUrlMock.mockResolvedValue('https://ent-persist-dedup.example.com');

    // Cold boot 1: public builtin -> downloads & applies enterprise v7 once even when deck_ota_version write fails
    (globalThis as any).__IMCODES_EDITION__ = 'public';
    currentBundleMock.mockResolvedValue({ bundle: { id: 'builtin', version: '' }, native: '1.5' });
    downloadMock.mockResolvedValueOnce({ id: 'enterprise-7' });
    vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL) => {
      if (String(input) === '/app-build.json') {
        return { ok: true, json: async () => ({ buildId: 'pub-native-1', buildTime: '2026-11-30T00:00:00.000Z', edition: 'public' }) };
      }
      return {
        ok: true,
        json: async () => ({
          version: remoteManifestVersion,
          sha256: remoteManifestSha,
          url: '/api/updates/bundle.zip',
          buildTime: remoteManifestBuildTime,
          edition: 'enterprise',
        }),
      };
    }));
    const { initUpdateManager: coldBoot1, applyPendingOtaUpdate: applyColdBoot1 } = await import('../src/update-manager.js');
    await coldBoot1();
    await waitFor(() => expect(nextBundleMock).toHaveBeenCalledWith({ id: 'enterprise-7' }));
    expect(setBundleMock).not.toHaveBeenCalled();
    expect(await applyColdBoot1()).toBe(true);
    expect(setBundleMock).toHaveBeenCalledWith({ id: 'enterprise-7' });
    expect(downloadMock).toHaveBeenCalledTimes(1);
    expect(setBundleMock).toHaveBeenCalledTimes(1);
    expect(deleteBundleMock).not.toHaveBeenCalled();
    expect(storedByKey.has('deck_ota_version:enterprise:https://ent-persist-dedup.example.com')).toBe(false);

    // Cold boot 2: running enterprise-7 (app-build.json buildTime 12:00Z is EARLIER than manifest 12:05Z),
    // and deck_ota_version STILL fails to write in reconcileActiveOtaBundle -> must NOT re-download or re-set!
    vi.resetModules();
    downloadMock.mockClear();
    setBundleMock.mockClear();
    deleteBundleMock.mockClear();
    resetBundleMock.mockClear();
    (globalThis as any).__IMCODES_EDITION__ = 'enterprise';
    currentBundleMock.mockResolvedValue({ bundle: { id: 'enterprise-7', version: '7' }, native: '1.5' });
    vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL) => {
      if (String(input) === '/app-build.json') {
        return { ok: true, json: async () => ({ buildId: 'ent-7', buildTime: '2026-11-29T12:00:00.000Z', edition: 'enterprise' }) };
      }
      return {
        ok: true,
        json: async () => ({
          version: remoteManifestVersion,
          sha256: remoteManifestSha,
          url: '/api/updates/bundle.zip',
          buildTime: remoteManifestBuildTime,
          edition: 'enterprise',
        }),
      };
    }));
    const { initUpdateManager: coldBoot2 } = await import('../src/update-manager.js');
    await coldBoot2();
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(resetBundleMock).not.toHaveBeenCalled();
    expect(downloadMock).not.toHaveBeenCalled();
    expect(setBundleMock).not.toHaveBeenCalled();
    expect(storedByKey.has('deck_ota_version:enterprise:https://ent-persist-dedup.example.com')).toBe(false);

    // Cold boot 3a: still on v7 with manifest buildTime > local buildTime and persistent write failure -> still no download/set
    vi.resetModules();
    const { initUpdateManager: coldBoot3Same } = await import('../src/update-manager.js');
    await coldBoot3Same();
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(downloadMock).not.toHaveBeenCalled();
    expect(setBundleMock).not.toHaveBeenCalled();

    // Cold boot 3b: server drops numeric version to 6 (even with newer timestamp 12:08Z) -> numeric downgrade blocked by provenance.version=7
    vi.resetModules();
    remoteManifestVersion = 6;
    remoteManifestBuildTime = '2026-11-29T12:08:00.000Z';
    const { initUpdateManager: coldBootDowngrade } = await import('../src/update-manager.js');
    await coldBootDowngrade();
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(downloadMock).not.toHaveBeenCalled();
    expect(setBundleMock).not.toHaveBeenCalled();

    // Cold boot 3c: server advances to v8 (newer buildTime 12:10Z) -> upgrades cleanly to enterprise-8 even while deck_ota_version still fails
    vi.resetModules();
    remoteManifestVersion = 8;
    remoteManifestBuildTime = '2026-11-29T12:10:00.000Z';
    remoteManifestSha = 'b'.repeat(64);
    downloadMock.mockResolvedValueOnce({ id: 'enterprise-8' });
    const {
      initUpdateManager: coldBootUpgrade,
      applyPendingOtaUpdate: applyColdBootUpgrade,
    } = await import('../src/update-manager.js');
    await coldBootUpgrade();
    await waitFor(() => expect(nextBundleMock).toHaveBeenCalledWith({ id: 'enterprise-8' }));
    expect(setBundleMock).not.toHaveBeenCalled();
    expect(await applyColdBootUpgrade()).toBe(true);
    expect(setBundleMock).toHaveBeenCalledWith({ id: 'enterprise-8' });
    expect(downloadMock).toHaveBeenCalledTimes(1);
    expect(JSON.parse(storedByKey.get('deck_ota_bundle_meta:enterprise-8')!).version).toBe(8);
  });

  it('validates resolveBuildTime for empty/invalid BUILD_TIME and executes the exact server/Dockerfile OTA manifest RUN block for success and fail-closed errors', () => {
    const fixedNow = () => new Date('2026-11-30T12:34:56.789Z');
    expect(resolveBuildTime({}, fixedNow)).toBe('2026-11-30T12:34:56.789Z');
    expect(resolveBuildTime({ BUILD_TIME: '' }, fixedNow)).toBe('2026-11-30T12:34:56.789Z');
    expect(resolveBuildTime({ BUILD_TIME: '   ' }, fixedNow)).toBe('2026-11-30T12:34:56.789Z');
    expect(resolveBuildTime({ BUILD_TIME: 'not-an-iso-timestamp' }, fixedNow)).toBe('2026-11-30T12:34:56.789Z');
    expect(resolveBuildTime({ BUILD_TIME: '2026-11-30' }, fixedNow)).toBe('2026-11-30T12:34:56.789Z');
    expect(resolveBuildTime({ BUILD_TIME: '2026-11-30T01:02:03Z' }, fixedNow)).toBe('2026-11-30T01:02:03Z');

    const viteConfig = readFileSync(join(WEB_ROOT, 'vite.config.ts'), 'utf8');
    expect(viteConfig).toContain('resolveBuildTime()');

    // Extract the EXACT RUN step from server/Dockerfile so any script regression is caught directly.
    const dockerfile = readFileSync(join(REPO_ROOT, 'server/Dockerfile'), 'utf8');
    const runMatch = dockerfile.match(/# Generate OTA update bundle \+ manifest\nARG OTA_VERSION=0\nRUN ([\s\S]*?> \/app\/updates\/manifest\.json\.tmp;[\s\S]*?mv \/app\/updates\/manifest\.json\.tmp \/app\/updates\/manifest\.json)/);
    expect(runMatch?.[1]).toBeTruthy();

    const tempRoot = mkdtempSync(join(tmpdir(), 'imcodes-ota-dockerfile-'));
    try {
      const shimBin = join(tempRoot, 'bin');
      mkdirSync(shimBin, { recursive: true });
      // Provide sha256sum shim on macOS hosts lacking coreutils sha256sum
      const shaShim = join(shimBin, 'sha256sum');
      writeFileSync(shaShim, '#!/bin/sh\nexec shasum -a 256 "$@"\n', 'utf8');
      chmodSync(shaShim, 0o755);

      const badShaBin = join(tempRoot, 'badbin');
      mkdirSync(badShaBin, { recursive: true });
      const badShaShim = join(badShaBin, 'sha256sum');
      writeFileSync(badShaShim, '#!/bin/sh\necho ""\n', 'utf8');
      chmodSync(badShaShim, 0o755);

      const prepareDockerScript = (appDir: string): string => {
        const joined = runMatch![1]!.replace(/\\\n\s*/g, ' ');
        return joined.replaceAll('/app', appDir);
      };

      // 1. Success cases: omitted/empty/'0' -> positive fallback + versionSource='fallback'; explicit '7965' -> 7965 + versionSource='ci'
      for (const [label, otaVersion, expectedSource, expectedVersion] of [
        ['empty', '', 'fallback', null],
        ['zero', '0', 'fallback', null],
        ['ci', '7965', 'ci', 7965],
      ] as const) {
        const workApp = join(tempRoot, `ok-${label}`);
        mkdirSync(join(workApp, 'web', 'dist'), { recursive: true });
        writeFileSync(join(workApp, 'web', 'dist', 'index.html'), '<html>ok</html>', 'utf8');
        execFileSync('sh', ['-c', prepareDockerScript(workApp)], {
          cwd: workApp,
          env: { ...process.env, OTA_VERSION: otaVersion, PATH: `${process.env.PATH}:${shimBin}` },
          encoding: 'utf8',
        });
        const manifest = JSON.parse(readFileSync(join(workApp, 'updates', 'manifest.json'), 'utf8')) as {
          version: number;
          versionSource: string;
          sha256: string;
          buildTime: string;
          edition: string;
        };
        expect(manifest.versionSource).toBe(expectedSource);
        if (expectedVersion === null) {
          expect(manifest.version).toBeGreaterThan(0);
        } else {
          expect(manifest.version).toBe(expectedVersion);
        }
        expect(manifest.sha256).toMatch(/^[0-9a-f]{64}$/);
        expect(Date.parse(manifest.buildTime)).not.toBeNaN();
        expect(manifest.edition).toBe('public');
        expect(existsSync(join(workApp, 'updates', 'bundle.zip'))).toBe(true);
      }

      // 2. Failure cases: missing web/dist OR empty sha256sum output MUST exit non-zero and NEVER emit manifest.json!
      const missingDistApp = join(tempRoot, 'fail-missing-dist');
      mkdirSync(missingDistApp, { recursive: true });
      expect(() =>
        execFileSync('sh', ['-c', prepareDockerScript(missingDistApp)], {
          cwd: missingDistApp,
          env: { ...process.env, OTA_VERSION: '7965', PATH: `${process.env.PATH}:${shimBin}` },
          encoding: 'utf8',
          stdio: 'pipe',
        }),
      ).toThrow();
      expect(existsSync(join(missingDistApp, 'updates', 'manifest.json'))).toBe(false);

      const badShaApp = join(tempRoot, 'fail-bad-sha');
      mkdirSync(join(badShaApp, 'web', 'dist'), { recursive: true });
      writeFileSync(join(badShaApp, 'web', 'dist', 'index.html'), '<html>ok</html>', 'utf8');
      expect(() =>
        execFileSync('sh', ['-c', prepareDockerScript(badShaApp)], {
          cwd: badShaApp,
          env: { ...process.env, OTA_VERSION: '7965', PATH: `${badShaBin}:${process.env.PATH}` },
          encoding: 'utf8',
          stdio: 'pipe',
        }),
      ).toThrow();
      expect(existsSync(join(badShaApp, 'updates', 'manifest.json'))).toBe(false);
    } finally {
      rmSync(tempRoot, { recursive: true, force: true });
    }
  });

  it('queues OTA update via next() on foreground resume without calling set(), deduplicates a second resume, and confirms on next cold launch', async () => {
    const storedByKey = new Map<string, string>();
    preferencesGetMock.mockImplementation(async ({ key }: { key: string }) => ({
      value: storedByKey.get(key) ?? null,
    }));
    preferencesSetMock.mockImplementation(async ({ key, value }: { key: string; value: string }) => {
      storedByKey.set(key, value);
    });

    getServerUrlMock.mockResolvedValue('https://resume-ota.example.com');
    (globalThis as any).__IMCODES_EDITION__ = 'public';
    let manifestVersion = 1;
    let manifestSha = '0'.repeat(64);
    let manifestBuildTime = '2026-11-30T00:00:00.000Z';
    let localBuild = {
      buildId: 'builtin-1',
      buildTime: '2026-11-30T00:00:00.000Z',
      edition: 'public',
    };

    currentBundleMock.mockResolvedValue({ bundle: { id: 'builtin', version: '' }, native: '1.5' });
    vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL) => {
      if (String(input) === '/app-build.json') {
        return { ok: true, json: async () => localBuild };
      }
      return {
        ok: true,
        json: async () => ({
          version: manifestVersion,
          sha256: manifestSha,
          url: '/api/updates/bundle.zip',
          buildTime: manifestBuildTime,
          edition: 'public',
        }),
      };
    }));

    const { initUpdateManager } = await import('../src/update-manager.js');
    await initUpdateManager();
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(downloadMock).not.toHaveBeenCalled();
    expect(setBundleMock).not.toHaveBeenCalled();
    expect(nextBundleMock).not.toHaveBeenCalled();

    // Resume 1: newer manifest v2 -> downloads and calls next({ id: 'bundle-v2' }), NEVER set()
    const resume = addListenerMock.mock.calls.at(-1)?.[1] as (state: { isActive: boolean }) => void;
    manifestVersion = 2;
    manifestSha = 'a'.repeat(64);
    manifestBuildTime = '2026-12-01T00:00:00.000Z';
    downloadMock.mockResolvedValueOnce({ id: 'bundle-v2' });

    let queuedBundleInNative: { id: string } | null = null;
    getNextBundleMock.mockImplementation(async () => queuedBundleInNative);
    nextBundleMock.mockImplementation(async ({ id }: { id: string }) => {
      queuedBundleInNative = id === 'builtin' ? null : { id };
    });

    resume({ isActive: true });
    await waitFor(() => expect(nextBundleMock).toHaveBeenCalledWith({ id: 'bundle-v2' }));
    expect(setBundleMock).not.toHaveBeenCalled();
    expect(resetBundleMock).not.toHaveBeenCalled();
    expect(downloadMock).toHaveBeenCalledTimes(1);
    expect(storedByKey.get('deck_ota_version:public:https://resume-ota.example.com')).toBeUndefined();
    expect(JSON.parse(storedByKey.get('deck_ota_next_owner')!)).toEqual({
      origin: 'https://resume-ota.example.com',
      edition: 'public',
      versionSource: 'ci',
      version: 2,
      bundleId: 'bundle-v2',
    });

    // Resume 2 (same live session, still manifest v2): must NOT re-download or call next() again
    resume({ isActive: true });
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(downloadMock).toHaveBeenCalledTimes(1);
    expect(nextBundleMock).toHaveBeenCalledTimes(1);
    expect(setBundleMock).not.toHaveBeenCalled();

    // Resume 3 (same live session, server publishes v3): upgrades queued next bundle and deletes superseded bundle-v2
    manifestVersion = 3;
    manifestSha = 'b'.repeat(64);
    manifestBuildTime = '2026-12-02T00:00:00.000Z';
    downloadMock.mockResolvedValueOnce({ id: 'bundle-v3' });
    resume({ isActive: true });
    await waitFor(() => expect(nextBundleMock).toHaveBeenCalledWith({ id: 'bundle-v3' }));
    await waitFor(() => expect(deleteBundleMock).toHaveBeenCalledWith({ id: 'bundle-v2' }));
    expect(setBundleMock).not.toHaveBeenCalled();
    expect(JSON.parse(storedByKey.get('deck_ota_next_owner')!).bundleId).toBe('bundle-v3');

    // Cold launch after restart: native promoted bundle-v3 -> reconcile confirms v3 & clears next_owner without reload
    vi.resetModules();
    downloadMock.mockClear();
    setBundleMock.mockClear();
    nextBundleMock.mockClear();
    currentBundleMock.mockResolvedValue({ bundle: { id: 'bundle-v3', version: '3' }, native: '1.5' });
    localBuild = {
      buildId: 'ota-3',
      buildTime: '2026-12-02T00:00:00.000Z',
      edition: 'public',
    };
    const { initUpdateManager: initAfterRestart } = await import('../src/update-manager.js');
    await initAfterRestart();
    await waitFor(() => expect(storedByKey.get('deck_ota_version:public:https://resume-ota.example.com')).toBe('3'));
    expect(storedByKey.get('deck_ota_next_owner')).toBe('');
    expect(JSON.parse(storedByKey.get('deck_ota_active_owner')!).bundleId).toBe('bundle-v3');
    expect(downloadMock).not.toHaveBeenCalled();
    expect(setBundleMock).not.toHaveBeenCalled();
    expect(nextBundleMock).not.toHaveBeenCalled();

    // Subsequent cold launch when server advances to v4 stages bundle-v4 via next() without calling set(), then promotes cleanly via applyPendingOtaUpdate()
    vi.resetModules();
    manifestVersion = 4;
    manifestSha = 'c'.repeat(64);
    manifestBuildTime = '2026-12-03T00:00:00.000Z';
    downloadMock.mockResolvedValueOnce({ id: 'bundle-v4' });
    const {
      initUpdateManager: initColdUpgrade,
      applyPendingOtaUpdate: applyColdUpgrade,
    } = await import('../src/update-manager.js');
    await initColdUpgrade();
    await waitFor(() => expect(nextBundleMock).toHaveBeenCalledWith({ id: 'bundle-v4' }));
    expect(setBundleMock).not.toHaveBeenCalled();
    expect(await applyColdUpgrade()).toBe(true);
    expect(setBundleMock).toHaveBeenCalledWith({ id: 'bundle-v4' });
    expect(storedByKey.get('deck_ota_version:public:https://resume-ota.example.com')).toBe('4');
  });

  it('cancels queued next bundle without reloading on server switch while builtin, and resets if native boots the old origin bundle on cold start', async () => {
    const storedByKey = new Map<string, string>();
    preferencesGetMock.mockImplementation(async ({ key }: { key: string }) => ({
      value: storedByKey.get(key) ?? null,
    }));
    preferencesSetMock.mockImplementation(async ({ key, value }: { key: string; value: string }) => {
      storedByKey.set(key, value);
    });

    (globalThis as any).__IMCODES_EDITION__ = 'public';
    getServerUrlMock.mockResolvedValue('https://server-a.example.com');
    currentBundleMock.mockResolvedValue({ bundle: { id: 'builtin', version: '' }, native: '1.5' });
    let manifestOrigin = 'a';
    vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL) => {
      if (String(input) === '/app-build.json') {
        return {
          ok: true,
          json: async () => ({
            buildId: 'builtin-pub',
            buildTime: '2026-11-30T00:00:00.000Z',
            edition: 'public',
          }),
        };
      }
      if (manifestOrigin === 'a') {
        return {
          ok: true,
          json: async () => ({
            version: 10,
            sha256: '1'.repeat(64),
            url: '/api/updates/bundle.zip',
            buildTime: '2026-12-01T00:00:00.000Z',
            edition: 'public',
          }),
        };
      }
      return {
        ok: true,
        json: async () => ({
          version: 0,
          sha256: '',
          url: '',
          buildTime: '2026-11-29T00:00:00.000Z',
          edition: 'public',
        }),
      };
    }));

    const { initUpdateManager } = await import('../src/update-manager.js');
    await initUpdateManager();
    const resume = addListenerMock.mock.calls.at(-1)?.[1] as (state: { isActive: boolean }) => void;

    // 1. Resume on server A queues bundle-a-10 via next()
    let serverAQueuedBundle: { id: string } | null = null;
    getNextBundleMock.mockImplementation(async () => serverAQueuedBundle);
    nextBundleMock.mockImplementation(async ({ id }: { id: string }) => {
      serverAQueuedBundle = id === 'builtin' ? null : { id };
    });
    downloadMock.mockResolvedValueOnce({ id: 'bundle-a-10' });
    resume({ isActive: true });
    await waitFor(() => expect(nextBundleMock).toHaveBeenCalledWith({ id: 'bundle-a-10' }));
    expect(JSON.parse(storedByKey.get('deck_ota_next_owner')!).origin).toBe('https://server-a.example.com');

    // 2. Switch to server B (which has no OTA) while still builtin and resume:
    //    must cancel queued next bundle with next({ id: 'builtin' }) + delete(), WITHOUT calling reset()!
    nextBundleMock.mockClear();
    resetBundleMock.mockClear();
    deleteBundleMock.mockClear();
    manifestOrigin = 'b';
    getServerUrlMock.mockResolvedValue('https://server-b.example.com');
    resume({ isActive: true });
    await waitFor(() => expect(nextBundleMock).toHaveBeenCalledWith({ id: 'builtin' }));
    await waitFor(() => expect(deleteBundleMock).toHaveBeenCalledWith({ id: 'bundle-a-10' }));
    expect(resetBundleMock).not.toHaveBeenCalled();
    expect(storedByKey.get('deck_ota_next_owner')).toBe('');

    // 3. Even if native still booted an earlier queued bundle-a-10 after user switched to server B before restart,
    //    cold start reconcile detects origin mismatch, clears server A caches/next_owner, and resets to builtin without attributing to server B.
    vi.resetModules();
    resetBundleMock.mockClear();
    vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL) => {
      if (String(input) === '/app-build.json') {
        return {
          ok: true,
          json: async () => ({
            buildId: 'ota-a-10',
            buildTime: '2026-12-01T00:00:00.000Z',
            edition: 'public',
          }),
        };
      }
      return {
        ok: true,
        json: async () => ({
          version: 0,
          sha256: '',
          url: '',
          buildTime: '2026-11-29T00:00:00.000Z',
          edition: 'public',
        }),
      };
    }));
    storedByKey.set('deck_ota_bundle_meta:bundle-a-10', JSON.stringify({
      origin: 'https://server-a.example.com',
      edition: 'public',
      versionSource: 'ci',
      version: 10,
      buildTime: '2026-12-01T00:00:00.000Z',
    }));
    storedByKey.set('deck_ota_next_owner', JSON.stringify({
      origin: 'https://server-a.example.com',
      edition: 'public',
      versionSource: 'ci',
      version: 10,
      bundleId: 'bundle-a-10',
    }));
    storedByKey.set('deck_ota_version:public:https://server-a.example.com', '10');
    currentBundleMock.mockResolvedValue({ bundle: { id: 'bundle-a-10', version: '10' }, native: '1.5' });
    const { initUpdateManager: initColdMismatched } = await import('../src/update-manager.js');
    await initColdMismatched();
    await waitFor(() => expect(resetBundleMock).toHaveBeenCalled());
    expect(storedByKey.get('deck_ota_version:public:https://server-a.example.com')).toBe('');
    expect(storedByKey.get('deck_ota_next_owner')).toBe('');
    expect(storedByKey.get('deck_ota_version:public:https://server-b.example.com')).toBeUndefined();
  });

  it('cleans up candidate bundle and next_owner when CapacitorUpdater.next() rejects or is unavailable', async () => {
    const storedByKey = new Map<string, string>();
    preferencesGetMock.mockImplementation(async ({ key }: { key: string }) => ({
      value: storedByKey.get(key) ?? null,
    }));
    preferencesSetMock.mockImplementation(async ({ key, value }: { key: string; value: string }) => {
      storedByKey.set(key, value);
    });

    (globalThis as any).__IMCODES_EDITION__ = 'public';
    getServerUrlMock.mockResolvedValue('https://fail-next.example.com');
    currentBundleMock.mockResolvedValue({ bundle: { id: 'builtin', version: '' }, native: '1.5' });
    storedByKey.set('deck_ota_active_owner', JSON.stringify({
      origin: 'https://fail-next.example.com',
      edition: 'public',
      versionSource: 'ci',
      version: 1,
      bundleId: 'prior-active',
    }));
    vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL) => {
      if (String(input) === '/app-build.json') {
        return {
          ok: true,
          json: async () => ({
            buildId: 'builtin-pub',
            buildTime: '2026-11-30T00:00:00.000Z',
            edition: 'public',
          }),
        };
      }
      return {
        ok: true,
        json: async () => ({
          version: 5,
          sha256: 'd'.repeat(64),
          url: '/api/updates/bundle.zip',
          buildTime: '2026-12-01T00:00:00.000Z',
          edition: 'public',
        }),
      };
    }));

    const { initUpdateManager } = await import('../src/update-manager.js');
    await initUpdateManager();
    const resume = addListenerMock.mock.calls.at(-1)?.[1] as (state: { isActive: boolean }) => void;

    // 1. next() rejects -> delete candidate bundle, clear next_owner, preserve prior active_owner, never call set()
    downloadMock.mockResolvedValueOnce({ id: 'bundle-reject' });
    nextBundleMock.mockRejectedValueOnce(new Error('native next failed'));
    resume({ isActive: true });
    await waitFor(() => expect(deleteBundleMock).toHaveBeenCalledWith({ id: 'bundle-reject' }));
    expect(setBundleMock).not.toHaveBeenCalled();
    expect(storedByKey.get('deck_ota_next_owner')).toBe('');
    expect(JSON.parse(storedByKey.get('deck_ota_active_owner')!).bundleId).toBe('prior-active');
    expect(storedByKey.get('deck_ota_version:public:https://fail-next.example.com')).toBeUndefined();

    // 2. CapacitorUpdater.next unavailable (undefined) -> delete candidate bundle, clear next_owner, never call set()
    vi.resetModules();
    deleteBundleMock.mockClear();
    setBundleMock.mockClear();
    nextBundleMock.mockClear();
    const updaterMod = await import('@capgo/capacitor-updater');
    const savedNext = (updaterMod.CapacitorUpdater as any).next;
    (updaterMod.CapacitorUpdater as any).next = undefined;
    try {
      const { initUpdateManager: initNoNext } = await import('../src/update-manager.js');
      await initNoNext();
      const resumeNoNext = addListenerMock.mock.calls.at(-1)?.[1] as (state: { isActive: boolean }) => void;
      downloadMock.mockResolvedValueOnce({ id: 'bundle-no-next' });
      resumeNoNext({ isActive: true });
      await waitFor(() => expect(deleteBundleMock).toHaveBeenCalledWith({ id: 'bundle-no-next' }));
      expect(setBundleMock).not.toHaveBeenCalled();
      expect(storedByKey.get('deck_ota_next_owner')).toBe('');
      expect(JSON.parse(storedByKey.get('deck_ota_active_owner')!).bundleId).toBe('prior-active');
    } finally {
      (updaterMod.CapacitorUpdater as any).next = savedNext;
    }

    // 3. CapacitorUpdater.setMultiDelay rejects or unavailable -> MUST NOT call next(), cleans candidate bundle & next_owner
    vi.resetModules();
    deleteBundleMock.mockClear();
    setBundleMock.mockClear();
    nextBundleMock.mockClear();
    setMultiDelayMock.mockRejectedValueOnce(new Error('delay unavailable'));
    const { initUpdateManager: initDelayReject } = await import('../src/update-manager.js');
    await initDelayReject();
    const resumeDelayReject = addListenerMock.mock.calls.at(-1)?.[1] as (state: { isActive: boolean }) => void;
    downloadMock.mockResolvedValueOnce({ id: 'bundle-delay-reject' });
    resumeDelayReject({ isActive: true });
    await waitFor(() => expect(deleteBundleMock).toHaveBeenCalledWith({ id: 'bundle-delay-reject' }));
    expect(nextBundleMock).not.toHaveBeenCalled();
    expect(setBundleMock).not.toHaveBeenCalled();
    expect(storedByKey.get('deck_ota_next_owner')).toBe('');
    expect(JSON.parse(storedByKey.get('deck_ota_active_owner')!).bundleId).toBe('prior-active');
  });

  it('poisons an incompatible queued bundle promoted on cold start and clears next_owner so the poisoned version is not re-downloaded', async () => {
    const storedByKey = new Map<string, string>();
    preferencesGetMock.mockImplementation(async ({ key }: { key: string }) => ({
      value: storedByKey.get(key) ?? null,
    }));
    preferencesSetMock.mockImplementation(async ({ key, value }: { key: string; value: string }) => {
      storedByKey.set(key, value);
    });

    (globalThis as any).__IMCODES_EDITION__ = 'public';
    (globalThis as any).__IMCODES_NATIVE_BUILD_INFO__ = {
      buildId: 'builtin-pub',
      buildTime: '2026-12-01T10:00:00.000Z',
      edition: 'public',
    };
    getServerUrlMock.mockResolvedValue('https://poison-next.example.com');
    storedByKey.set('deck_ota_bundle_meta:bad-next-v9', JSON.stringify({
      origin: 'https://poison-next.example.com',
      edition: 'public',
      versionSource: 'ci',
      version: 9,
      buildTime: '2026-12-02T00:00:00.000Z',
    }));
    storedByKey.set('deck_ota_next_owner', JSON.stringify({
      origin: 'https://poison-next.example.com',
      edition: 'public',
      versionSource: 'ci',
      version: 9,
      bundleId: 'bad-next-v9',
    }));

    // Native promoted bad-next-v9 whose app-build.json is older than builtin -> incompatible
    currentBundleMock.mockResolvedValue({ bundle: { id: 'bad-next-v9', version: '9' }, native: '1.5' });
    vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL) => {
      if (String(input) === '/app-build.json') {
        return {
          ok: true,
          json: async () => ({
            buildId: 'old-ota-9',
            buildTime: '2026-11-28T00:00:00.000Z',
            edition: 'public',
          }),
        };
      }
      return {
        ok: true,
        json: async () => ({
          version: 9,
          sha256: 'e'.repeat(64),
          url: '/api/updates/bundle.zip',
          buildTime: '2026-12-02T00:00:00.000Z',
          edition: 'public',
        }),
      };
    }));

    const { initUpdateManager } = await import('../src/update-manager.js');
    await initUpdateManager();
    await waitFor(() => expect(resetBundleMock).toHaveBeenCalled());
    expect(deleteBundleMock).toHaveBeenCalledWith({ id: 'bad-next-v9' });
    expect(storedByKey.get('deck_ota_next_owner')).toBe('');
    expect(JSON.parse(storedByKey.get('deck_ota_rejected_version:public:https://poison-next.example.com')!).rejectedVersion).toBe(9);

    // Next cold start on builtin must NOT re-download poisoned v9
    vi.resetModules();
    downloadMock.mockClear();
    currentBundleMock.mockResolvedValue({ bundle: { id: 'builtin', version: '' }, native: '1.5' });
    vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL) => {
      if (String(input) === '/app-build.json') {
        return {
          ok: true,
          json: async () => ({
            buildId: 'builtin-pub',
            buildTime: '2026-12-01T10:00:00.000Z',
            edition: 'public',
          }),
        };
      }
      return {
        ok: true,
        json: async () => ({
          version: 9,
          sha256: 'e'.repeat(64),
          url: '/api/updates/bundle.zip',
          buildTime: '2026-12-02T00:00:00.000Z',
          edition: 'public',
        }),
      };
    }));
    const { initUpdateManager: initAfterPoison } = await import('../src/update-manager.js');
    await initAfterPoison();
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(downloadMock).not.toHaveBeenCalled();
  });

  it('uses kill-only delay with next() so background/foreground cycles never reload, promotes on cold start via getNextBundle(), and updates next safely on subsequent cold set()', async () => {
    const storedByKey = new Map<string, string>();
    preferencesGetMock.mockImplementation(async ({ key }: { key: string }) => ({
      value: storedByKey.get(key) ?? null,
    }));
    preferencesSetMock.mockImplementation(async ({ key, value }: { key: string; value: string }) => {
      storedByKey.set(key, value);
    });

    // Stateful Capgo 8.43.11 native simulator matching iOS CapacitorUpdaterPlugin.swift & CapgoUpdater.swift:
    // - set() updates current & increments reloadCount, WITHOUT clearing NEXT_VERSION
    // - next() updates nextBundle WITHOUT reloading
    // - appMovedToBackground() runs installNext() whenever delayConditions is empty and next.id !== current.id
    // - delete(id) rejects if id === current.id || id === nextBundle?.id
    // - coldLaunch() strips { kind: 'kill' } delay while keeping currentBundle unchanged and nextBundle queued
    const bundlesOnDisk = new Set<string>(['builtin']);
    let currentBundle: { id: string; version: string; status: string } = { id: 'builtin', version: '', status: 'success' };
    let nextBundle: { id: string; version: string; status: string } | null = null;
    let delayConditions: Array<{ kind: string; value?: string }> = [];
    let reloadCount = 0;
    const callOrder: string[] = [];

    downloadMock.mockImplementation(async ({ version }: { url: string; version: string; checksum: string }) => {
      const id = `bundle-capgo-v${version}`;
      bundlesOnDisk.add(id);
      return { id, version, status: 'pending' };
    });
    currentBundleMock.mockImplementation(async () => ({ bundle: { ...currentBundle }, native: '1.5' }));
    getNextBundleMock.mockImplementation(async () => (nextBundle ? { ...nextBundle } : null));
    setMultiDelayMock.mockImplementation(async ({ delayConditions: nextDelays }: { delayConditions: Array<{ kind: string; value?: string }> }) => {
      callOrder.push(`setMultiDelay:${nextDelays.map((d) => d.kind).join(',')}`);
      delayConditions = [...nextDelays];
    });
    cancelDelayMock.mockImplementation(async () => {
      callOrder.push('cancelDelay');
      delayConditions = [];
    });
    nextBundleMock.mockImplementation(async ({ id }: { id: string }) => {
      callOrder.push(`next:${id}`);
      if (id !== 'builtin' && !bundlesOnDisk.has(id)) {
        throw new Error(`Set next version failed. id ${id} does not exist.`);
      }
      nextBundle = { id, version: id === 'builtin' ? '' : id.replace('bundle-capgo-v', ''), status: 'pending' };
    });
    setBundleMock.mockImplementation(async ({ id }: { id: string }) => {
      callOrder.push(`set:${id}`);
      if (id !== 'builtin' && !bundlesOnDisk.has(id)) {
        throw new Error(`Update failed, id ${id} doesn't exist`);
      }
      // Native set() changes current and reloads immediately; it does NOT clear NEXT_VERSION!
      currentBundle = { id, version: id === 'builtin' ? '' : id.replace('bundle-capgo-v', ''), status: 'pending' };
      reloadCount += 1;
    });
    deleteBundleMock.mockImplementation(async ({ id }: { id: string }) => {
      if (id === 'builtin' || id === currentBundle.id || nextBundle?.id === id) {
        throw new Error(`Delete failed, id ${id} cannot be deleted`);
      }
      bundlesOnDisk.delete(id);
    });
    resetBundleMock.mockImplementation(async () => {
      currentBundle = { id: 'builtin', version: '', status: 'success' };
      nextBundle = null;
      reloadCount += 1;
    });
    const appMovedToBackground = () => {
      delayConditions = delayConditions.filter((c) => c.kind === 'kill');
      if (delayConditions.length === 0 && nextBundle && nextBundle.id !== currentBundle.id) {
        currentBundle = { ...nextBundle };
        nextBundle = null;
        reloadCount += 1;
      }
    };
    const coldLaunch = async () => {
      delayConditions = delayConditions.filter((c) => c.kind !== 'kill');
      vi.resetModules();
      const mod = await import('../src/update-manager.js');
      await mod.initUpdateManager();
    };

    (globalThis as any).__IMCODES_EDITION__ = 'public';
    getServerUrlMock.mockResolvedValue('https://capgo-sim.example.com');
    let manifestVersion = 1;
    let manifestSha = '0'.repeat(64);
    let manifestBuildTime = '2026-11-30T00:00:00.000Z';
    const buildTimeByBundleId = new Map<string, string>([
      ['builtin', '2026-11-30T00:00:00.000Z'],
      ['bundle-capgo-v2', '2026-12-01T00:00:00.000Z'],
      ['bundle-capgo-v3', '2026-12-02T00:00:00.000Z'],
      ['bundle-capgo-v4', '2026-12-03T00:00:00.000Z'],
    ]);

    vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL) => {
      if (String(input) === '/app-build.json') {
        return {
          ok: true,
          json: async () => ({
            buildId: currentBundle.id,
            buildTime: buildTimeByBundleId.get(currentBundle.id) ?? '2026-11-30T00:00:00.000Z',
            edition: 'public',
          }),
        };
      }
      return {
        ok: true,
        json: async () => ({
          version: manifestVersion,
          sha256: manifestSha,
          url: '/api/updates/bundle.zip',
          buildTime: manifestBuildTime,
          edition: 'public',
        }),
      };
    }));

    // Initial cold boot at v1 (builtin): nothing queued, zero reloads
    const { initUpdateManager } = await import('../src/update-manager.js');
    await initUpdateManager();
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(reloadCount).toBe(0);
    const resume = addListenerMock.mock.calls.at(-1)?.[1] as (state: { isActive: boolean }) => void;

    // 1. Foreground resume discovers v2 -> MUST arm setMultiDelay([{ kind: 'kill' }]) BEFORE next({ id: 'bundle-capgo-v2' })
    manifestVersion = 2;
    manifestSha = 'a'.repeat(64);
    manifestBuildTime = '2026-12-01T00:00:00.000Z';
    callOrder.length = 0;
    resume({ isActive: true });
    await waitFor(() => expect(nextBundle?.id).toBe('bundle-capgo-v2'));
    expect(callOrder.indexOf('setMultiDelay:kill')).toBeLessThan(callOrder.indexOf('next:bundle-capgo-v2'));
    expect(setBundleMock).not.toHaveBeenCalled();
    expect(reloadCount).toBe(0);

    // 2. User switches app to background and back to foreground multiple times:
    //    Capgo appMovedToBackground() must keep kill delay, NOT promote v2, and NOT reload!
    appMovedToBackground();
    expect(currentBundle.id).toBe('builtin');
    expect(reloadCount).toBe(0);
    expect(nextBundle?.id).toBe('bundle-capgo-v2');
    resume({ isActive: true });
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(downloadMock).toHaveBeenCalledTimes(1);
    appMovedToBackground();
    expect(currentBundle.id).toBe('builtin');
    expect(reloadCount).toBe(0);

    // 3. Server publishes v3 on another resume: queues v3 under kill delay and deletes old v2 cleanly
    manifestVersion = 3;
    manifestSha = 'b'.repeat(64);
    manifestBuildTime = '2026-12-02T00:00:00.000Z';
    resume({ isActive: true });
    await waitFor(() => expect(nextBundle?.id).toBe('bundle-capgo-v3'));
    await waitFor(() => expect(bundlesOnDisk.has('bundle-capgo-v2')).toBe(false));
    appMovedToBackground();
    expect(currentBundle.id).toBe('builtin');
    expect(reloadCount).toBe(0);

    // 4. App kill + cold launch: Capgo load() strips kill delay while initialLoad() stays on builtin and nextBundle stays v3.
    //    reconcilePendingNextBundleOnColdStart() promotes v3 via set(), reloading into v3 -> next boot confirms v3!
    await coldLaunch();
    await waitFor(() => expect(currentBundle.id).toBe('bundle-capgo-v3'));
    expect(reloadCount).toBe(1);

    // Reloaded WebView boots in bundle-capgo-v3:
    vi.resetModules();
    const { initUpdateManager: initReloadedV3 } = await import('../src/update-manager.js');
    await initReloadedV3();
    await waitFor(() => expect(storedByKey.get('deck_ota_version:public:https://capgo-sim.example.com')).toBe('3'));
    expect(storedByKey.get('deck_ota_next_owner')).toBe('');
    expect(JSON.parse(storedByKey.get('deck_ota_active_owner')!).bundleId).toBe('bundle-capgo-v3');
    appMovedToBackground();
    expect(currentBundle.id).toBe('bundle-capgo-v3');
    expect(reloadCount).toBe(1);

    // 5. Cold start on v3 when server publishes v4: stages bundle-capgo-v4 via next() + kill delay WITHOUT immediate reload,
    //    and preserves v3 across backgrounding until user applies pending update or next cold launch!
    manifestVersion = 4;
    manifestSha = 'c'.repeat(64);
    manifestBuildTime = '2026-12-03T00:00:00.000Z';
    vi.resetModules();
    const {
      initUpdateManager: initColdV4,
      applyPendingOtaUpdate: applyColdV4,
    } = await import('../src/update-manager.js');
    await initColdV4();
    await waitFor(() => expect(nextBundle?.id).toBe('bundle-capgo-v4'));
    expect(currentBundle.id).toBe('bundle-capgo-v3');
    appMovedToBackground();
    expect(currentBundle.id).toBe('bundle-capgo-v3');
    expect(await applyColdV4()).toBe(true);
    await waitFor(() => expect(currentBundle.id).toBe('bundle-capgo-v4'));
    appMovedToBackground();
    expect(currentBundle.id).toBe('bundle-capgo-v4');
  });

  it('preserves nextOwner & kill delay when native next cancel fails, and cleanly recovers via getNextBundle() on cold start when server changes', async () => {
    const storedByKey = new Map<string, string>();
    preferencesGetMock.mockImplementation(async ({ key }: { key: string }) => ({
      value: storedByKey.get(key) ?? null,
    }));
    preferencesSetMock.mockImplementation(async ({ key, value }: { key: string; value: string }) => {
      storedByKey.set(key, value);
    });

    const bundlesOnDisk = new Set<string>(['builtin']);
    let currentBundle = { id: 'builtin', version: '', status: 'success' };
    let nextBundle: { id: string; version: string; status: string } | null = null;
    let delayConditions: Array<{ kind: string }> = [];
    let reloadCount = 0;

    downloadMock.mockImplementation(async ({ version }: { version: string }) => {
      const id = `bundle-srv-a-v${version}`;
      bundlesOnDisk.add(id);
      return { id, version, status: 'pending' };
    });
    currentBundleMock.mockImplementation(async () => ({ bundle: { ...currentBundle }, native: '1.5' }));
    getNextBundleMock.mockImplementation(async () => (nextBundle ? { ...nextBundle } : null));
    setMultiDelayMock.mockImplementation(async ({ delayConditions: nextDelays }: { delayConditions: Array<{ kind: string }> }) => {
      delayConditions = [...nextDelays];
    });
    cancelDelayMock.mockImplementation(async () => {
      delayConditions = [];
    });
    nextBundleMock.mockImplementation(async ({ id }: { id: string }) => {
      nextBundle = { id, version: id === 'builtin' ? '' : id, status: 'pending' };
    });
    deleteBundleMock.mockImplementation(async ({ id }: { id: string }) => {
      if (nextBundle?.id === id || currentBundle.id === id) {
        throw new Error('Cannot delete active/next bundle');
      }
      bundlesOnDisk.delete(id);
    });
    resetBundleMock.mockImplementation(async () => {
      reloadCount += 1;
    });

    (globalThis as any).__IMCODES_EDITION__ = 'public';
    getServerUrlMock.mockResolvedValue('https://alpha-srv.example.com');
    let serverReachable = true;
    vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL) => {
      if (String(input) === '/app-build.json') {
        return {
          ok: true,
          json: async () => ({ buildId: 'builtin', buildTime: '2026-11-30T00:00:00.000Z', edition: 'public' }),
        };
      }
      if (!serverReachable) {
        return { ok: false, status: 503, json: async () => ({}) };
      }
      return {
        ok: true,
        json: async () => ({
          version: 12,
          sha256: 'f'.repeat(64),
          url: '/api/updates/bundle.zip',
          buildTime: '2026-12-01T00:00:00.000Z',
          edition: 'public',
        }),
      };
    }));

    const { initUpdateManager } = await import('../src/update-manager.js');
    await initUpdateManager();
    const resume = addListenerMock.mock.calls.at(-1)?.[1] as (state: { isActive: boolean }) => void;

    // 1. Resume on Server A queues bundle-srv-a-v12
    resume({ isActive: true });
    await waitFor(() => expect(nextBundle?.id).toBe('bundle-srv-a-v12'));
    expect(delayConditions).toEqual([{ kind: 'kill' }]);

    // 2. Switch to Server B (unreachable manifest) while native next('builtin') fails:
    //    MUST preserve nextOwner AND keep kill delay (NOT wipe tracking while bundle-srv-a-v12 is still in native queue!)
    getServerUrlMock.mockResolvedValue('https://beta-srv.example.com');
    serverReachable = false;
    nextBundleMock.mockRejectedValueOnce(new Error('native next locked'));
    resume({ isActive: true });
    await waitFor(() => expect(nextBundleMock).toHaveBeenCalledWith({ id: 'builtin' }));
    expect(nextBundle?.id).toBe('bundle-srv-a-v12');
    expect(JSON.parse(storedByKey.get('deck_ota_next_owner')!).bundleId).toBe('bundle-srv-a-v12');
    expect(delayConditions).toEqual([{ kind: 'kill' }]);
    expect(bundlesOnDisk.has('bundle-srv-a-v12')).toBe(true);
    expect(reloadCount).toBe(0);

    // 3. Cold start on Server B while native getNextBundle() STILL returns bundle-srv-a-v12 (and next() works again):
    //    reconcileActiveOtaBundle() clears Server A cache, cancels native queue to 'builtin', deletes zip, clears nextOwner, ZERO reload!
    delayConditions = [];
    vi.resetModules();
    const { initUpdateManager: initRecoveryCold } = await import('../src/update-manager.js');
    await initRecoveryCold();
    await waitFor(() => expect(storedByKey.get('deck_ota_next_owner')).toBe(''));
    expect(nextBundle?.id).toBe('builtin');
    expect(bundlesOnDisk.has('bundle-srv-a-v12')).toBe(false);
    expect(reloadCount).toBe(0);
    expect(resetBundleMock).not.toHaveBeenCalled();
  });

  it('enforces final server/generation checks with zero awaits before set()/next() during pending-next reconciliation and deferred async races', async () => {
    const storedByKey = new Map<string, string>();
    preferencesGetMock.mockImplementation(async ({ key }: { key: string }) => ({
      value: storedByKey.get(key) ?? null,
    }));
    preferencesSetMock.mockImplementation(async ({ key, value }: { key: string; value: string }) => {
      storedByKey.set(key, value);
    });

    // Part A: applyNow=true with pre-existing queued native next bundle; server switches during Preferences.set('deck_ota_active_owner').
    // Must reconcile queued next BEFORE final check, abort BEFORE calling set(), clean candidate bundle, and preserve zero awaits before set().
    let queuedInNative: { id: string } | null = { id: 'old-queued-alpha' };
    getNextBundleMock.mockImplementation(async () => queuedInNative);
    nextBundleMock.mockImplementation(async ({ id }: { id: string }) => {
      queuedInNative = id === 'builtin' ? null : { id };
    });
    storedByKey.set('deck_ota_next_owner', JSON.stringify({
      origin: 'https://alpha-race.example.com',
      edition: 'public',
      versionSource: 'ci',
      version: 5,
      bundleId: 'old-queued-alpha',
    }));
    storedByKey.set('deck_ota_bundle_meta:old-queued-alpha', JSON.stringify({
      origin: 'https://alpha-race.example.com',
      edition: 'public',
      versionSource: 'ci',
      version: 5,
      buildTime: '2026-12-01T00:00:00.000Z',
    }));

    let releaseOwnerWrite!: () => void;
    let pausedOnActiveWrite = false;
    preferencesSetMock.mockImplementation(async ({ key, value }: { key: string; value: string }) => {
      if (key === 'deck_ota_active_owner' && value.includes('bundle-alpha-v10') && !pausedOnActiveWrite) {
        pausedOnActiveWrite = true;
        await new Promise<void>((resolve) => {
          releaseOwnerWrite = resolve;
        });
      }
      storedByKey.set(key, value);
    });

    (globalThis as any).__IMCODES_EDITION__ = 'public';
    (globalThis as any).__IMCODES_NATIVE_BUILD_INFO__ = {
      buildId: 'builtin',
      buildTime: '2026-11-30T00:00:00.000Z',
      edition: 'public',
    };
    currentBundleMock.mockResolvedValue({ bundle: { id: 'builtin', version: '' }, native: '1.5' });
    getServerUrlMock.mockResolvedValue('https://alpha-race.example.com');
    // Force reconcilePendingNextBundleOnColdStart to skip old-queued-alpha by making buildTime older/equal, leaving checkForUpdate(true) with a stale queue test
    // OR switch origin during cold promotion check: here we keep old-queued-alpha older than local builtin? Let's test via checkForUpdate(true) after failed cancel!
    // Make initial reconcile's cancel fail once so native still holds old-queued-alpha entering checkForUpdate(true).
    nextBundleMock.mockRejectedValueOnce(new Error('transient cancel fail'));
    storedByKey.set('deck_ota_bundle_meta:old-queued-alpha', JSON.stringify({
      origin: 'https://alpha-race.example.com',
      edition: 'public',
      versionSource: 'ci',
      version: 5,
      buildTime: '2026-11-29T00:00:00.000Z',
    }));
    downloadMock.mockResolvedValueOnce({ id: 'bundle-alpha-v10' });
    vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL) => {
      if (String(input) === '/app-build.json') {
        return {
          ok: true,
          json: async () => ({ buildId: 'builtin', buildTime: '2026-11-30T00:00:00.000Z', edition: 'public' }),
        };
      }
      return {
        ok: true,
        json: async () => ({
          version: 10,
          sha256: '1'.repeat(64),
          url: '/api/updates/bundle.zip',
          buildTime: '2026-12-02T00:00:00.000Z',
          edition: 'public',
        }),
      };
    }));

    const { initUpdateManager, applyPendingOtaUpdate } = await import('../src/update-manager.js');
    await initUpdateManager();
    await waitFor(() => expect(nextBundleMock).toHaveBeenCalledWith({ id: 'bundle-alpha-v10' }));
    expect(setBundleMock).not.toHaveBeenCalled();

    const applyPromise = applyPendingOtaUpdate();
    await waitFor(() => expect(pausedOnActiveWrite).toBe(true));

    // Switch server while applyPendingOtaUpdate() pauses on active_owner write -> final check MUST abort BEFORE set()!
    getServerUrlMock.mockResolvedValue('https://beta-race.example.com');
    releaseOwnerWrite();
    expect(await applyPromise).toBe(false);
    await waitFor(() => expect(deleteBundleMock).toHaveBeenCalledWith({ id: 'bundle-alpha-v10' }));
    expect(setBundleMock).not.toHaveBeenCalled();

    // Part B: applyNow=false server switch WHILE awaiting setMultiDelay(): MUST NOT call next() and MUST preserve prior nextOwner!
    vi.resetModules();
    storedByKey.clear();
    downloadMock.mockClear();
    nextBundleMock.mockClear();
    setBundleMock.mockClear();
    deleteBundleMock.mockClear();
    preferencesSetMock.mockImplementation(async ({ key, value }: { key: string; value: string }) => {
      storedByKey.set(key, value);
    });

    queuedInNative = { id: 'prior-next-keep' };
    storedByKey.set('deck_ota_next_owner', JSON.stringify({
      origin: 'https://alpha-race.example.com',
      edition: 'public',
      versionSource: 'ci',
      version: 5,
      bundleId: 'prior-next-keep',
    }));
    storedByKey.set('deck_ota_bundle_meta:prior-next-keep', JSON.stringify({
      origin: 'https://alpha-race.example.com',
      edition: 'public',
      versionSource: 'ci',
      version: 5,
      buildTime: '2026-11-29T00:00:00.000Z',
    }));
    nextBundleMock.mockImplementation(async ({ id }: { id: string }) => {
      queuedInNative = id === 'builtin' ? null : { id };
    });

    let releaseDelayPause!: () => void;
    let pausedOnDelay = false;

    getServerUrlMock.mockResolvedValue('https://alpha-race.example.com');
    const { initUpdateManager: initResumeRace } = await import('../src/update-manager.js');
    // Reset queuedInNative cleanly for this check: simulate prior-next already queued right before resume
    queuedInNative = null;
    await initResumeRace();
    await waitFor(() => expect(nextBundleMock).toHaveBeenCalled());
    setBundleMock.mockClear();
    nextBundleMock.mockClear();
    downloadMock.mockClear();

    setMultiDelayMock.mockImplementationOnce(async () => {
      pausedOnDelay = true;
      await new Promise<void>((resolve) => {
        releaseDelayPause = resolve;
      });
    });

    // Now set prior-next-keep on native and trigger resume for v11, pausing on setMultiDelay:
    queuedInNative = { id: 'prior-next-keep' };
    storedByKey.set('deck_ota_next_owner', JSON.stringify({
      origin: 'https://alpha-race.example.com',
      edition: 'public',
      versionSource: 'ci',
      version: 5,
      bundleId: 'prior-next-keep',
    }));
    downloadMock.mockResolvedValueOnce({ id: 'bundle-alpha-v11' });
    vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL) => {
      if (String(input) === '/app-build.json') {
        return { ok: true, json: async () => ({ buildId: 'builtin', buildTime: '2026-11-30T00:00:00.000Z', edition: 'public' }) };
      }
      return {
        ok: true,
        json: async () => ({
          version: 11,
          sha256: '2'.repeat(64),
          url: '/api/updates/bundle.zip',
          buildTime: '2026-12-03T00:00:00.000Z',
          edition: 'public',
        }),
      };
    }));
    const resumeRace = addListenerMock.mock.calls.at(-1)?.[1] as (state: { isActive: boolean }) => void;
    resumeRace({ isActive: true });
    await waitFor(() => expect(pausedOnDelay).toBe(true));

    // Switch selected server while paused in setMultiDelay -> re-check MUST abort before calling next('bundle-alpha-v11') and restore prior-next-keep!
    getServerUrlMock.mockResolvedValue('https://beta-race.example.com');
    releaseDelayPause();
    await waitFor(() => expect(deleteBundleMock).toHaveBeenCalledWith({ id: 'bundle-alpha-v11' }));
    expect(nextBundleMock).not.toHaveBeenCalledWith({ id: 'bundle-alpha-v11' });
    expect(JSON.parse(storedByKey.get('deck_ota_next_owner')!).bundleId).toBe('prior-next-keep');
  });

  it('guards unknown native queue reads, post-cancel confirm failures, aborted cold promotion owner writes, and failed fallback pointer alignment in stateful Capgo sim', async () => {
    const storedByKey = new Map<string, string>();
    let failActiveOwnerWrite = false;
    preferencesGetMock.mockImplementation(async ({ key }: { key: string }) => ({
      value: storedByKey.get(key) ?? null,
    }));
    preferencesSetMock.mockImplementation(async ({ key, value }: { key: string; value: string }) => {
      if (failActiveOwnerWrite && key === 'deck_ota_active_owner') {
        throw new Error('owner storage full');
      }
      storedByKey.set(key, value);
    });

    const bundlesOnDisk = new Set<string>(['builtin']);
    let currentBundle = { id: 'builtin', version: '', status: 'success' };
    let nextBundle: { id: string; version: string; status: string } | null = null;
    let delayConditions: Array<{ kind: string }> = [];
    let reloadCount = 0;

    downloadMock.mockImplementation(async ({ version }: { version: string }) => {
      const id = `bundle-edge-v${version}`;
      bundlesOnDisk.add(id);
      return { id, version, status: 'pending' };
    });
    currentBundleMock.mockImplementation(async () => ({ bundle: { ...currentBundle }, native: '1.5' }));
    getNextBundleMock.mockImplementation(async () => (nextBundle ? { ...nextBundle } : null));
    setMultiDelayMock.mockImplementation(async ({ delayConditions: nextDelays }: { delayConditions: Array<{ kind: string }> }) => {
      delayConditions = [...nextDelays];
    });
    cancelDelayMock.mockImplementation(async () => {
      delayConditions = [];
    });
    nextBundleMock.mockImplementation(async ({ id }: { id: string }) => {
      if (id !== 'builtin' && !bundlesOnDisk.has(id)) {
        throw new Error(`missing bundle ${id}`);
      }
      nextBundle = { id, version: id === 'builtin' ? '' : id, status: 'pending' };
    });
    setBundleMock.mockImplementation(async ({ id }: { id: string }) => {
      currentBundle = { id, version: id === 'builtin' ? '' : id, status: 'pending' };
      reloadCount += 1;
    });
    deleteBundleMock.mockImplementation(async ({ id }: { id: string }) => {
      if (nextBundle?.id === id || currentBundle.id === id) {
        throw new Error('cannot delete active/next');
      }
      bundlesOnDisk.delete(id);
    });
    const appMovedToBackground = () => {
      delayConditions = delayConditions.filter((c) => c.kind === 'kill');
      if (delayConditions.length === 0 && nextBundle && nextBundle.id !== currentBundle.id) {
        currentBundle = { ...nextBundle };
        nextBundle = null;
        reloadCount += 1;
      }
    };

    // Scenario 1: Unknown native queue read / post-cancel confirmation rejection preserves nextOwner, skips cancelDelay/delete, and keeps kill delay armed
    (globalThis as any).__IMCODES_EDITION__ = 'public';
    getServerUrlMock.mockResolvedValue('https://edge-a.example.com');
    let manifestReachable = true;
    vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL) => {
      if (String(input) === '/app-build.json') {
        return {
          ok: true,
          json: async () => ({
            buildId: currentBundle.id,
            buildTime: currentBundle.id === 'builtin' ? '2026-11-30T00:00:00.000Z' : '2026-12-01T00:00:00.000Z',
            edition: 'public',
          }),
        };
      }
      if (!manifestReachable) {
        return { ok: false, status: 503, json: async () => ({}) };
      }
      return {
        ok: true,
        json: async () => ({
          version: 2,
          sha256: 'a'.repeat(64),
          url: '/api/updates/bundle.zip',
          buildTime: '2026-12-01T00:00:00.000Z',
          edition: 'public',
        }),
      };
    }));

    const { initUpdateManager } = await import('../src/update-manager.js');
    await initUpdateManager();
    const resume = addListenerMock.mock.calls.at(-1)?.[1] as (state: { isActive: boolean }) => void;
    resume({ isActive: true });
    await waitFor(() => expect(nextBundle?.id).toBe('bundle-edge-v2'));

    // Switch to Server B (unreachable) while getNextBundle() rejects on initial read AND confirmation read:
    getServerUrlMock.mockResolvedValue('https://edge-b.example.com');
    manifestReachable = false;
    cancelDelayMock.mockClear();
    deleteBundleMock.mockClear();
    getNextBundleMock
      .mockRejectedValueOnce(new Error('getNextBundle read failed')) // initial in cancelNativePendingNext
      .mockRejectedValueOnce(new Error('getNextBundle confirm failed')); // post-next confirm read
    // Notice cancelNativePendingNext runs in rollbackMismatchedOtaOnServerSwitch, which first calls readNativeNextState before cancelNativePendingNext:
    getNextBundleMock.mockReset();
    getNextBundleMock.mockRejectedValue(new Error('getNextBundle unavailable'));
    resume({ isActive: true });
    await waitFor(() => expect(nextBundleMock).toHaveBeenCalledWith({ id: 'builtin' }));
    expect(cancelDelayMock).not.toHaveBeenCalled();
    expect(deleteBundleMock).not.toHaveBeenCalled();
    expect(JSON.parse(storedByKey.get('deck_ota_next_owner')!).bundleId).toBe('bundle-edge-v2');
    expect(delayConditions).toEqual([{ kind: 'kill' }]);

    // Cold launch on builtin while getNextBundle() still rejects: must NOT clear deck_ota_next_owner and MUST re-arm kill delay
    delayConditions = [];
    vi.resetModules();
    const { initUpdateManager: initUnknownCold } = await import('../src/update-manager.js');
    await initUnknownCold();
    await waitFor(() => expect(delayConditions).toEqual([{ kind: 'kill' }]));
    expect(JSON.parse(storedByKey.get('deck_ota_next_owner')!).bundleId).toBe('bundle-edge-v2');
    appMovedToBackground();
    expect(currentBundle.id).toBe('builtin');
    expect(reloadCount).toBe(0);

    // Scenario 2: Cold start promotion aborts on active_owner write failure -> exit guard MUST re-arm { kind: 'kill' } so backgrounding does NOT reload!
    getNextBundleMock.mockReset();
    getNextBundleMock.mockImplementation(async () => (nextBundle ? { ...nextBundle } : null));
    nextBundle = { id: 'bundle-edge-v2', version: '2', status: 'pending' };
    storedByKey.set('deck_ota_bundle_meta:bundle-edge-v2', JSON.stringify({
      origin: 'https://edge-a.example.com',
      edition: 'public',
      versionSource: 'ci',
      version: 2,
      buildTime: '2026-12-01T00:00:00.000Z',
    }));
    getServerUrlMock.mockResolvedValue('https://edge-a.example.com');
    manifestReachable = false; // offline checkForUpdate(true) after failed reconcile must not touch same-origin pending
    failActiveOwnerWrite = true;
    delayConditions = []; // simulate native load() stripping kill delay on app launch
    vi.resetModules();
    const { initUpdateManager: initOwnerFailCold } = await import('../src/update-manager.js');
    await initOwnerFailCold();
    await waitFor(() => expect(delayConditions).toEqual([{ kind: 'kill' }]));
    expect(setBundleMock).not.toHaveBeenCalled();
    expect(JSON.parse(storedByKey.get('deck_ota_next_owner')!).bundleId).toBe('bundle-edge-v2');
    appMovedToBackground();
    expect(currentBundle.id).toBe('builtin');
    expect(reloadCount).toBe(0);

    // Scenario 3: Active fallback pointer (NEXT_VERSION === activeId) when cold set() alignment fails -> MUST NOT call set() or downgrade on background!
    failActiveOwnerWrite = false;
    storedByKey.clear();
    delayConditions = [];
    bundlesOnDisk.clear();
    bundlesOnDisk.add('builtin');
    bundlesOnDisk.add('bundle-edge-v2');
    currentBundle = { id: 'bundle-edge-v2', version: '2', status: 'success' };
    nextBundle = { id: 'bundle-edge-v2', version: '2', status: 'pending' }; // equals current activeId!
    storedByKey.set('deck_ota_bundle_meta:bundle-edge-v2', JSON.stringify({
      origin: 'https://edge-c.example.com',
      edition: 'public',
      versionSource: 'ci',
      version: 2,
      buildTime: '2026-12-01T00:00:00.000Z',
    }));
    getServerUrlMock.mockResolvedValue('https://edge-c.example.com');
    let remoteVer = 5;
    vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL) => {
      if (String(input) === '/app-build.json') {
        return {
          ok: true,
          json: async () => ({
            buildId: 'bundle-edge-v2',
            buildTime: '2026-12-01T00:00:00.000Z',
            edition: 'public',
          }),
        };
      }
      return {
        ok: true,
        json: async () => ({
          version: remoteVer,
          sha256: 'e'.repeat(64),
          url: '/api/updates/bundle.zip',
          buildTime: '2026-12-05T00:00:00.000Z',
          edition: 'public',
        }),
      };
    }));
    nextBundleMock.mockRejectedValueOnce(new Error('cannot align NEXT_VERSION'));
    vi.resetModules();
    setBundleMock.mockClear();
    deleteBundleMock.mockClear();
    const { initUpdateManager: initAlignFail } = await import('../src/update-manager.js');
    await initAlignFail();
    await waitFor(() => expect(deleteBundleMock).toHaveBeenCalledWith({ id: 'bundle-edge-v5' }));
    expect(setBundleMock).not.toHaveBeenCalled();
    expect(currentBundle.id).toBe('bundle-edge-v2');
    appMovedToBackground();
    expect(currentBundle.id).toBe('bundle-edge-v2');
  });

  it('applyPendingOtaUpdate rolls back active owner, poisons candidate, and cancels next when CapacitorUpdater.set rejects', async () => {
    const storedByKey = new Map<string, string>([
      ['deck_ota_version:public:https://apply-fail.example.com', '1'],
    ]);
    preferencesGetMock.mockImplementation(async ({ key }: { key: string }) => ({
      value: storedByKey.get(key) ?? null,
    }));
    preferencesSetMock.mockImplementation(async ({ key, value }: { key: string; value: string }) => {
      storedByKey.set(key, value);
    });
    (globalThis as any).__IMCODES_EDITION__ = 'public';
    (globalThis as any).__IMCODES_NATIVE_BUILD_INFO__ = {
      buildId: 'builtin',
      buildTime: '2026-11-30T00:00:00.000Z',
      edition: 'public',
    };
    getServerUrlMock.mockResolvedValue('https://apply-fail.example.com');
    currentBundleMock.mockResolvedValue({ bundle: { id: 'builtin', version: '' }, native: '1.5' });
    downloadMock.mockResolvedValueOnce({ id: 'bundle-bad-set-5' });
    setBundleMock.mockRejectedValueOnce(new Error('native set() failed'));
    vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL) => {
      if (String(input) === '/app-build.json') {
        return { ok: true, json: async () => ({ buildId: 'builtin', buildTime: '2026-11-30T00:00:00.000Z', edition: 'public' }) };
      }
      return {
        ok: true,
        json: async () => ({
          version: 5,
          sha256: 'a'.repeat(64),
          url: '/api/updates/bundle.zip',
          buildTime: '2026-12-01T00:00:00.000Z',
          edition: 'public',
        }),
      };
    }));

    const {
      initUpdateManager,
      applyPendingOtaUpdate,
      getPendingOtaUpdateReady,
    } = await import('../src/update-manager.js');
    await initUpdateManager();
    await waitFor(() => expect(nextBundleMock).toHaveBeenCalledWith({ id: 'bundle-bad-set-5' }));
    expect(getPendingOtaUpdateReady()?.version).toBe(5);

    const applied = await applyPendingOtaUpdate();
    expect(applied).toBe(false);
    expect(setBundleMock).toHaveBeenCalledWith({ id: 'bundle-bad-set-5' });
    expect(getPendingOtaUpdateReady()).toBeNull();
    expect(storedByKey.get('deck_ota_active_owner')).toBe('');
    expect(storedByKey.get('deck_ota_rejected_version:public:https://apply-fail.example.com')).toContain('5');
    expect(nextBundleMock).toHaveBeenCalledWith({ id: 'builtin' });
    expect(deleteBundleMock).toHaveBeenCalledWith({ id: 'bundle-bad-set-5' });
  });

  it('applyPendingOtaUpdate aborts without calling set() when server origin changed after download, and returns false when nothing is pending', async () => {
    const storedByKey = new Map<string, string>();
    preferencesGetMock.mockImplementation(async ({ key }: { key: string }) => ({
      value: storedByKey.get(key) ?? null,
    }));
    preferencesSetMock.mockImplementation(async ({ key, value }: { key: string; value: string }) => {
      storedByKey.set(key, value);
    });
    (globalThis as any).__IMCODES_EDITION__ = 'public';
    (globalThis as any).__IMCODES_NATIVE_BUILD_INFO__ = {
      buildId: 'builtin',
      buildTime: '2026-11-30T00:00:00.000Z',
      edition: 'public',
    };
    getServerUrlMock.mockResolvedValue('https://origin-a.example.com');
    currentBundleMock.mockResolvedValue({ bundle: { id: 'builtin', version: '' }, native: '1.5' });
    downloadMock.mockResolvedValueOnce({ id: 'bundle-origin-a-9' });
    vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL) => {
      if (String(input) === '/app-build.json') {
        return { ok: true, json: async () => ({ buildId: 'builtin', buildTime: '2026-11-30T00:00:00.000Z', edition: 'public' }) };
      }
      return {
        ok: true,
        json: async () => ({
          version: 9,
          sha256: 'b'.repeat(64),
          url: '/api/updates/bundle.zip',
          buildTime: '2026-12-01T00:00:00.000Z',
          edition: 'public',
        }),
      };
    }));

    const {
      initUpdateManager,
      applyPendingOtaUpdate,
      getPendingOtaUpdateReady,
    } = await import('../src/update-manager.js');
    await initUpdateManager();
    await waitFor(() => expect(nextBundleMock).toHaveBeenCalledWith({ id: 'bundle-origin-a-9' }));
    expect(getPendingOtaUpdateReady()?.origin).toBe('https://origin-a.example.com');

    // User switches server before tapping Restart & Update: must abort set(), clear stale next & origin cache
    getServerUrlMock.mockResolvedValue('https://origin-b.example.com');
    const appliedSwitched = await applyPendingOtaUpdate();
    expect(appliedSwitched).toBe(false);
    expect(setBundleMock).not.toHaveBeenCalled();
    expect(nextBundleMock).toHaveBeenCalledWith({ id: 'builtin' });
    expect(deleteBundleMock).toHaveBeenCalledWith({ id: 'bundle-origin-a-9' });
    expect(getPendingOtaUpdateReady()).toBeNull();

    // Calling applyPendingOtaUpdate() when no next bundle is pending returns false cleanly without calling set()
    expect(await applyPendingOtaUpdate()).toBe(false);
    expect(setBundleMock).not.toHaveBeenCalled();
  });

  it('cold start promotes an already-queued compatible next bundle immediately from local disk without waiting for a download', async () => {
    const storedByKey = new Map<string, string>([
      ['deck_ota_next_owner', JSON.stringify({
        origin: 'https://cold-promote.example.com',
        edition: 'public',
        versionSource: 'ci',
        version: 12,
        bundleId: 'bundle-pre-staged-12',
      })],
      ['deck_ota_bundle_meta:bundle-pre-staged-12', JSON.stringify({
        origin: 'https://cold-promote.example.com',
        edition: 'public',
        versionSource: 'ci',
        version: 12,
        buildTime: '2026-12-05T00:00:00.000Z',
      })],
    ]);
    preferencesGetMock.mockImplementation(async ({ key }: { key: string }) => ({
      value: storedByKey.get(key) ?? null,
    }));
    preferencesSetMock.mockImplementation(async ({ key, value }: { key: string; value: string }) => {
      storedByKey.set(key, value);
    });
    (globalThis as any).__IMCODES_EDITION__ = 'public';
    (globalThis as any).__IMCODES_NATIVE_BUILD_INFO__ = {
      buildId: 'builtin',
      buildTime: '2026-11-30T00:00:00.000Z',
      edition: 'public',
    };
    getServerUrlMock.mockResolvedValue('https://cold-promote.example.com');
    currentBundleMock.mockResolvedValue({ bundle: { id: 'builtin', version: '' }, native: '1.5' });
    getNextBundleMock.mockResolvedValue({ id: 'bundle-pre-staged-12' });
    vi.stubGlobal('fetch', vi.fn(async () => ({
      ok: true,
      json: async () => ({ buildId: 'builtin', buildTime: '2026-11-30T00:00:00.000Z', edition: 'public' }),
    })));

    const { initUpdateManager } = await import('../src/update-manager.js');
    await initUpdateManager();

    expect(setBundleMock).toHaveBeenCalledWith({ id: 'bundle-pre-staged-12' });
    expect(downloadMock).not.toHaveBeenCalled();
    expect(JSON.parse(storedByKey.get('deck_ota_active_owner')!).bundleId).toBe('bundle-pre-staged-12');

    // Simulated WebView reload into the promoted bundle confirms version & clears deck_ota_next_owner
    vi.resetModules();
    currentBundleMock.mockResolvedValue({ bundle: { id: 'bundle-pre-staged-12', version: '12' }, native: '1.5' });
    vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL) => {
      if (String(input) === '/app-build.json') {
        return { ok: true, json: async () => ({ buildId: 'ota-12', buildTime: '2026-12-05T00:00:00.000Z', edition: 'public' }) };
      }
      return {
        ok: true,
        json: async () => ({
          version: 12,
          sha256: 'c'.repeat(64),
          url: '/api/updates/bundle.zip',
          buildTime: '2026-12-05T00:00:00.000Z',
          edition: 'public',
        }),
      };
    }));
    const { initUpdateManager: initPromoted } = await import('../src/update-manager.js');
    await initPromoted();
    await waitFor(() => expect(storedByKey.get('deck_ota_version:public:https://cold-promote.example.com')).toBe('12'));
    expect(storedByKey.get('deck_ota_next_owner')).toBe('');
    expect(downloadMock).not.toHaveBeenCalled();
  });

  it('publishes OTA_UPDATE_READY_EVENT via dedup sync when concurrent same-origin resume supersedes awaiting next() or cold promotion fails owner write', async () => {
    const storedByKey = new Map<string, string>();
    preferencesGetMock.mockImplementation(async ({ key }: { key: string }) => ({
      value: storedByKey.get(key) ?? null,
    }));
    preferencesSetMock.mockImplementation(async ({ key, value }: { key: string; value: string }) => {
      storedByKey.set(key, value);
    });
    (globalThis as any).__IMCODES_EDITION__ = 'public';
    (globalThis as any).__IMCODES_NATIVE_BUILD_INFO__ = {
      buildId: 'builtin',
      buildTime: '2026-11-30T00:00:00.000Z',
      edition: 'public',
    };
    getServerUrlMock.mockResolvedValue('https://origin-concurrent.example.com');
    currentBundleMock.mockResolvedValue({ bundle: { id: 'builtin', version: '' }, native: '1.5' });

    let simNext: { id: string } | null = null;
    let pausedInNext = false;
    let releaseNext!: () => void;
    getNextBundleMock.mockImplementation(async () => simNext);
    nextBundleMock.mockImplementationOnce(async ({ id }: { id: string }) => {
      pausedInNext = true;
      await new Promise<void>((resolve) => {
        releaseNext = resolve;
      });
      simNext = id === 'builtin' ? null : { id };
    });
    downloadMock.mockResolvedValueOnce({ id: 'bundle-conc-15' });

    let manifestFetchCount = 0;
    let releaseSecondManifest!: () => void;
    let secondManifestStarted = false;
    vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL) => {
      if (String(input) === '/app-build.json') {
        return { ok: true, json: async () => ({ buildId: 'builtin', buildTime: '2026-11-30T00:00:00.000Z', edition: 'public' }) };
      }
      manifestFetchCount += 1;
      if (manifestFetchCount === 2) {
        secondManifestStarted = true;
        await new Promise<void>((resolve) => {
          releaseSecondManifest = resolve;
        });
      }
      return {
        ok: true,
        json: async () => ({
          version: 15,
          sha256: 'd'.repeat(64),
          url: '/api/updates/bundle.zip',
          buildTime: '2026-12-06T00:00:00.000Z',
          edition: 'public',
        }),
      };
    }));

    const {
      initUpdateManager,
      OTA_UPDATE_READY_EVENT,
      getPendingOtaUpdateReady,
      applyPendingOtaUpdate,
    } = await import('../src/update-manager.js');

    const readyDetails: Array<{ version: number; origin: string } | null> = [];
    const listener = (ev: Event) => {
      readyDetails.push((ev as CustomEvent<{ version: number; origin: string } | null>).detail);
    };
    window.addEventListener(OTA_UPDATE_READY_EVENT, listener);

    try {
      const initPromise = initUpdateManager();
      await waitFor(() => expect(pausedInNext).toBe(true));

      // Same-origin resume fires while A awaits next() -> increments generation
      const resume = addListenerMock.mock.calls.at(-1)?.[1] as (state: { isActive: boolean }) => void;
      resume({ isActive: true });
      await waitFor(() => expect(secondManifestStarted).toBe(true));

      // A's next() resolves AFTER generation incremented -> A does not publish ready, does not rollback
      releaseNext();
      await initPromise;
      expect(getPendingOtaUpdateReady()).toBeNull();
      expect(readyDetails).toEqual([]);

      // Resume B finishes manifest fetch -> hits dedup against A's nextOwner/nativeNext -> STILL publishes ready!
      releaseSecondManifest();
      await waitFor(() => expect(getPendingOtaUpdateReady()?.version).toBe(15));
      expect(downloadMock).toHaveBeenCalledTimes(1);
      expect(readyDetails).toEqual([
        { version: 15, buildTime: '2026-12-06T00:00:00.000Z', origin: 'https://origin-concurrent.example.com' },
      ]);
      expect(await applyPendingOtaUpdate()).toBe(true);
      expect(setBundleMock).toHaveBeenCalledWith({ id: 'bundle-conc-15' });
      expect(readyDetails).toEqual([
        { version: 15, buildTime: '2026-12-06T00:00:00.000Z', origin: 'https://origin-concurrent.example.com' },
        null,
      ]);

      // Part 2: Cold start compatible next fails ACTIVE_OWNER_SLOT write -> re-arms kill delay -> publishes ready!
      vi.resetModules();
      readyDetails.length = 0;
      storedByKey.clear();
      setBundleMock.mockClear();
      setMultiDelayMock.mockClear();
      downloadMock.mockClear();
      simNext = { id: 'bundle-retry-owner-16' };
      storedByKey.set('deck_ota_next_owner', JSON.stringify({
        origin: 'https://origin-concurrent.example.com',
        edition: 'public',
        versionSource: 'ci',
        version: 16,
        bundleId: 'bundle-retry-owner-16',
      }));
      storedByKey.set('deck_ota_bundle_meta:bundle-retry-owner-16', JSON.stringify({
        origin: 'https://origin-concurrent.example.com',
        edition: 'public',
        versionSource: 'ci',
        version: 16,
        buildTime: '2026-12-07T00:00:00.000Z',
      }));
      preferencesSetMock.mockImplementation(async ({ key, value }: { key: string; value: string }) => {
        if (key === 'deck_ota_active_owner') {
          throw new Error('transient owner write error');
        }
        storedByKey.set(key, value);
      });
      manifestFetchCount = 0;
      vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL) => {
        if (String(input) === '/app-build.json') {
          return { ok: true, json: async () => ({ buildId: 'builtin', buildTime: '2026-11-30T00:00:00.000Z', edition: 'public' }) };
        }
        return {
          ok: true,
          json: async () => ({
            version: 16,
            sha256: 'e'.repeat(64),
            url: '/api/updates/bundle.zip',
            buildTime: '2026-12-07T00:00:00.000Z',
            edition: 'public',
          }),
        };
      }));

      const {
        initUpdateManager: initOwnerFail,
        getPendingOtaUpdateReady: getReadyOwnerFail,
      } = await import('../src/update-manager.js');
      await initOwnerFail();

      expect(setBundleMock).not.toHaveBeenCalled();
      expect(setMultiDelayMock).toHaveBeenCalledWith({ delayConditions: [{ kind: 'kill' }] });
      expect(downloadMock).not.toHaveBeenCalled();
      expect(getReadyOwnerFail()?.version).toBe(16);
      expect(readyDetails).toEqual([
        { version: 16, buildTime: '2026-12-07T00:00:00.000Z', origin: 'https://origin-concurrent.example.com' },
      ]);
    } finally {
      window.removeEventListener(OTA_UPDATE_READY_EVENT, listener);
    }
  });

  it('dispatches null invalidation on server switch even if native next cancel fails, and enforces generation guard in applyPendingOtaUpdate on same origin', async () => {
    const storedByKey = new Map<string, string>();
    let pausedOnActiveWrite = false;
    let releaseOwnerWrite!: () => void;
    preferencesGetMock.mockImplementation(async ({ key }: { key: string }) => ({
      value: storedByKey.get(key) ?? null,
    }));
    preferencesSetMock.mockImplementation(async ({ key, value }: { key: string; value: string }) => {
      if (key === 'deck_ota_active_owner' && value.includes('bundle-same-v10') && !pausedOnActiveWrite) {
        pausedOnActiveWrite = true;
        await new Promise<void>((resolve) => {
          releaseOwnerWrite = resolve;
        });
      }
      storedByKey.set(key, value);
    });
    (globalThis as any).__IMCODES_EDITION__ = 'public';
    (globalThis as any).__IMCODES_NATIVE_BUILD_INFO__ = {
      buildId: 'builtin',
      buildTime: '2026-11-30T00:00:00.000Z',
      edition: 'public',
    };
    getServerUrlMock.mockResolvedValue('https://same-gen.example.com');
    currentBundleMock.mockResolvedValue({ bundle: { id: 'builtin', version: '' }, native: '1.5' });

    let remoteVer = 10;
    let simNext: { id: string } | null = null;
    getNextBundleMock.mockImplementation(async () => simNext);
    nextBundleMock.mockImplementation(async ({ id }: { id: string }) => {
      simNext = id === 'builtin' ? null : { id };
    });
    downloadMock
      .mockResolvedValueOnce({ id: 'bundle-same-v10' })
      .mockResolvedValueOnce({ id: 'bundle-same-v11' });

    vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL) => {
      if (String(input) === '/app-build.json') {
        return { ok: true, json: async () => ({ buildId: 'builtin', buildTime: '2026-11-30T00:00:00.000Z', edition: 'public' }) };
      }
      return {
        ok: true,
        json: async () => ({
          version: remoteVer,
          sha256: remoteVer === 10 ? 'a'.repeat(64) : 'b'.repeat(64),
          url: '/api/updates/bundle.zip',
          buildTime: remoteVer === 10 ? '2026-12-01T00:00:00.000Z' : '2026-12-02T00:00:00.000Z',
          edition: 'public',
        }),
      };
    }));

    const {
      initUpdateManager,
      OTA_UPDATE_READY_EVENT,
      getPendingOtaUpdateReady,
      applyPendingOtaUpdate,
    } = await import('../src/update-manager.js');

    const events: Array<{ version: number; origin: string } | null> = [];
    const listener = (ev: Event) => {
      events.push((ev as CustomEvent<{ version: number; origin: string } | null>).detail);
    };
    window.addEventListener(OTA_UPDATE_READY_EVENT, listener);

    try {
      await initUpdateManager();
      await waitFor(() => expect(getPendingOtaUpdateReady()?.version).toBe(10));

      // Pause applyPendingOtaUpdate while waiting on ACTIVE_OWNER_SLOT write, then trigger a SAME-ORIGIN check for v11
      const applyPromise = applyPendingOtaUpdate();
      await waitFor(() => expect(pausedOnActiveWrite).toBe(true));

      remoteVer = 11;
      const resume = addListenerMock.mock.calls.at(-1)?.[1] as (state: { isActive: boolean }) => void;
      resume({ isActive: true });

      releaseOwnerWrite();
      expect(await applyPromise).toBe(false);
      expect(setBundleMock).not.toHaveBeenCalled();
      expect(storedByKey.get('deck_ota_active_owner')).toBe('');
      expect(storedByKey.get('deck_ota_rejected_version:public:https://same-gen.example.com')).toBeUndefined();

      // Newer check stages v11 cleanly and dispatches ready for v11
      await waitFor(() => expect(getPendingOtaUpdateReady()?.version).toBe(11));
      expect(JSON.parse(storedByKey.get('deck_ota_next_owner')!).bundleId).toBe('bundle-same-v11');

      // Switch origin to B while native next() fails to cancel -> MUST still dispatch detail: null to clear UI ready state!
      getServerUrlMock.mockResolvedValue('https://other-gen.example.com');
      nextBundleMock.mockRejectedValueOnce(new Error('native cancel failed'));
      resume({ isActive: true });
      await waitFor(() => expect(getPendingOtaUpdateReady()).toBeNull());
      expect(events.at(-1)).toBeNull();
    } finally {
      window.removeEventListener(OTA_UPDATE_READY_EVENT, listener);
    }
  });

  it('recovers OTA_UPDATE_READY_EVENT when concurrent same-origin resume exits offline after next() succeeded', async () => {
    const storedByKey = new Map<string, string>();
    preferencesGetMock.mockImplementation(async ({ key }: { key: string }) => ({
      value: storedByKey.get(key) ?? null,
    }));
    preferencesSetMock.mockImplementation(async ({ key, value }: { key: string; value: string }) => {
      storedByKey.set(key, value);
    });
    (globalThis as any).__IMCODES_EDITION__ = 'public';
    (globalThis as any).__IMCODES_NATIVE_BUILD_INFO__ = {
      buildId: 'builtin',
      buildTime: '2026-11-30T00:00:00.000Z',
      edition: 'public',
    };
    getServerUrlMock.mockResolvedValue('https://offline-conc.example.com');
    currentBundleMock.mockResolvedValue({ bundle: { id: 'builtin', version: '' }, native: '1.5' });

    let simNext: { id: string } | null = null;
    let pausedInNext = false;
    let releaseNext!: () => void;
    getNextBundleMock.mockImplementation(async () => simNext);
    nextBundleMock.mockImplementationOnce(async ({ id }: { id: string }) => {
      pausedInNext = true;
      await new Promise<void>((resolve) => {
        releaseNext = resolve;
      });
      simNext = id === 'builtin' ? null : { id };
    });
    downloadMock.mockResolvedValueOnce({ id: 'bundle-offline-conc-18' });

    let manifestFetchCount = 0;
    let secondManifestStarted = false;
    let rejectSecondManifest!: (err: Error) => void;
    vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL) => {
      if (String(input) === '/app-build.json') {
        return { ok: true, json: async () => ({ buildId: 'builtin', buildTime: '2026-11-30T00:00:00.000Z', edition: 'public' }) };
      }
      manifestFetchCount += 1;
      if (manifestFetchCount === 2) {
        secondManifestStarted = true;
        return new Promise((_, reject) => {
          rejectSecondManifest = reject;
        });
      }
      return {
        ok: true,
        json: async () => ({
          version: 18,
          sha256: 'f'.repeat(64),
          url: '/api/updates/bundle.zip',
          buildTime: '2026-12-06T00:00:00.000Z',
          edition: 'public',
        }),
      };
    }));

    const {
      initUpdateManager,
      OTA_UPDATE_READY_EVENT,
      getPendingOtaUpdateReady,
      applyPendingOtaUpdate,
    } = await import('../src/update-manager.js');

    const readyDetails: Array<{ version: number; origin: string } | null> = [];
    const listener = (ev: Event) => {
      readyDetails.push((ev as CustomEvent<{ version: number; origin: string } | null>).detail);
    };
    window.addEventListener(OTA_UPDATE_READY_EVENT, listener);

    try {
      const initPromise = initUpdateManager();
      await waitFor(() => expect(pausedInNext).toBe(true));

      const resume = addListenerMock.mock.calls.at(-1)?.[1] as (state: { isActive: boolean }) => void;
      resume({ isActive: true });
      await waitFor(() => expect(secondManifestStarted).toBe(true));

      releaseNext();
      await initPromise;
      expect(getPendingOtaUpdateReady()).toBeNull();
      expect(readyDetails).toEqual([]);

      // Resume B hits offline network error -> still recovers Ready for locally staged v18!
      rejectSecondManifest(new Error('offline'));
      await waitFor(() => expect(getPendingOtaUpdateReady()?.version).toBe(18));
      expect(downloadMock).toHaveBeenCalledTimes(1);
      expect(readyDetails).toEqual([
        { version: 18, buildTime: '2026-12-06T00:00:00.000Z', origin: 'https://offline-conc.example.com' },
      ]);
      expect(await applyPendingOtaUpdate()).toBe(true);
      expect(setBundleMock).toHaveBeenCalledWith({ id: 'bundle-offline-conc-18' });
    } finally {
      window.removeEventListener(OTA_UPDATE_READY_EVENT, listener);
    }
  });

  it('keeps ready invalidated and rejects applyPendingOtaUpdate when same-origin edition mismatches and native next cancel fails, while allowing subsequent valid cross-edition updates', async () => {
    const storedByKey = new Map<string, string>();
    preferencesGetMock.mockImplementation(async ({ key }: { key: string }) => ({
      value: storedByKey.get(key) ?? null,
    }));
    preferencesSetMock.mockImplementation(async ({ key, value }: { key: string; value: string }) => {
      storedByKey.set(key, value);
    });
    (globalThis as any).__IMCODES_EDITION__ = 'public';
    (globalThis as any).__IMCODES_NATIVE_BUILD_INFO__ = {
      buildId: 'builtin',
      buildTime: '2026-11-30T00:00:00.000Z',
      edition: 'public',
    };
    getServerUrlMock.mockResolvedValue('https://same-ed.example.com');
    currentBundleMock.mockResolvedValue({ bundle: { id: 'builtin', version: '' }, native: '1.5' });

    let simNext: { id: string } | null = null;
    let rejectBuiltinCancel = false;
    getNextBundleMock.mockImplementation(async () => simNext);
    nextBundleMock.mockImplementation(async ({ id }: { id: string }) => {
      if (rejectBuiltinCancel && id === 'builtin') {
        throw new Error('cancel failed');
      }
      simNext = id === 'builtin' ? null : { id };
    });

    let manifestEdition: 'public' | 'enterprise' = 'enterprise';
    let manifestVersion = 8;
    let manifestBuildTime = '2026-12-02T00:00:00.000Z';
    let manifestSha = 'a'.repeat(64);
    downloadMock.mockResolvedValueOnce({ id: 'bundle-ent-v8' });

    vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL) => {
      if (String(input) === '/app-build.json') {
        return { ok: true, json: async () => ({ buildId: 'builtin', buildTime: '2026-11-30T00:00:00.000Z', edition: 'public' }) };
      }
      return {
        ok: true,
        json: async () => ({
          version: manifestVersion,
          sha256: manifestSha,
          url: '/api/updates/bundle.zip',
          buildTime: manifestBuildTime,
          edition: manifestEdition,
        }),
      };
    }));

    const {
      initUpdateManager,
      OTA_UPDATE_READY_EVENT,
      getPendingOtaUpdateReady,
      applyPendingOtaUpdate,
    } = await import('../src/update-manager.js');

    const readyEvents: Array<{ version: number; origin: string } | null> = [];
    const listener = (ev: Event) => {
      readyEvents.push((ev as CustomEvent<{ version: number; origin: string } | null>).detail);
    };
    window.addEventListener(OTA_UPDATE_READY_EVENT, listener);

    try {
      // 1. Stage enterprise v8 on https://same-ed.example.com
      await initUpdateManager();
      await waitFor(() => expect(getPendingOtaUpdateReady()?.version).toBe(8));

      // 2. Same origin switches manifest to stale public edition while native next() rejects rollback cancel!
      manifestEdition = 'public';
      manifestVersion = 5;
      manifestBuildTime = '2026-11-29T00:00:00.000Z';
      rejectBuiltinCancel = true;
      const resume = addListenerMock.mock.calls.at(-1)?.[1] as (state: { isActive: boolean }) => void;
      resume({ isActive: true });

      // Ready MUST clear to null and remain null; nextOwner + kill delay stay preserved
      await waitFor(() => expect(getPendingOtaUpdateReady()).toBeNull());
      expect(readyEvents.at(-1)).toBeNull();
      expect(JSON.parse(storedByKey.get('deck_ota_next_owner')!).bundleId).toBe('bundle-ent-v8');

      // Even if checked again (stale public / offline), incompatible enterprise v8 MUST NOT re-publish Ready!
      resume({ isActive: true });
      await new Promise((resolve) => setTimeout(resolve, 20));
      expect(getPendingOtaUpdateReady()).toBeNull();
      expect(readyEvents.at(-1)).toBeNull();

      // Calling applyPendingOtaUpdate() when cancel still fails MUST NOT call CapacitorUpdater.set()
      expect(await applyPendingOtaUpdate()).toBe(false);
      expect(setBundleMock).not.toHaveBeenCalled();
      expect(getPendingOtaUpdateReady()).toBeNull();
      expect(JSON.parse(storedByKey.get('deck_ota_next_owner')!).bundleId).toBe('bundle-ent-v8');

      // 3. Server subsequently publishes valid newer cross-edition enterprise v20 -> downloads, stages, publishes Ready & promotes!
      rejectBuiltinCancel = false;
      manifestEdition = 'enterprise';
      manifestVersion = 20;
      manifestBuildTime = '2026-12-08T00:00:00.000Z';
      manifestSha = 'c'.repeat(64);
      downloadMock.mockResolvedValueOnce({ id: 'bundle-ent-v20' });
      resume({ isActive: true });
      await waitFor(() => expect(getPendingOtaUpdateReady()?.version).toBe(20));
      expect(await applyPendingOtaUpdate()).toBe(true);
      expect(setBundleMock).toHaveBeenCalledWith({ id: 'bundle-ent-v20' });
    } finally {
      window.removeEventListener(OTA_UPDATE_READY_EVENT, listener);
    }
  });

  it('recovers Ready for staged candidate A when superseding candidate B fails provenance persistence for a higher version', async () => {
    const storedByKey = new Map<string, string>();
    let failNextCandidateProvenance = false;
    preferencesGetMock.mockImplementation(async ({ key }: { key: string }) => ({
      value: storedByKey.get(key) ?? null,
    }));
    preferencesSetMock.mockImplementation(async ({ key, value }: { key: string; value: string }) => {
      if (failNextCandidateProvenance && key === 'deck_ota_bundle_meta:bundle-prov-fail-16') {
        throw new Error('transient provenance write error');
      }
      storedByKey.set(key, value);
    });
    (globalThis as any).__IMCODES_EDITION__ = 'public';
    (globalThis as any).__IMCODES_NATIVE_BUILD_INFO__ = {
      buildId: 'builtin',
      buildTime: '2026-11-30T00:00:00.000Z',
      edition: 'public',
    };
    getServerUrlMock.mockResolvedValue('https://prov-fail-conc.example.com');
    currentBundleMock.mockResolvedValue({ bundle: { id: 'builtin', version: '' }, native: '1.5' });

    let simNext: { id: string } | null = null;
    let pausedInNext = false;
    let releaseNext!: () => void;
    getNextBundleMock.mockImplementation(async () => simNext);
    nextBundleMock.mockImplementationOnce(async ({ id }: { id: string }) => {
      pausedInNext = true;
      await new Promise<void>((resolve) => {
        releaseNext = resolve;
      });
      simNext = id === 'builtin' ? null : { id };
    });
    downloadMock
      .mockResolvedValueOnce({ id: 'bundle-prov-ok-15' })
      .mockResolvedValueOnce({ id: 'bundle-prov-fail-16' });

    let manifestFetchCount = 0;
    let secondManifestStarted = false;
    let releaseSecondManifest!: () => void;
    vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL) => {
      if (String(input) === '/app-build.json') {
        return { ok: true, json: async () => ({ buildId: 'builtin', buildTime: '2026-11-30T00:00:00.000Z', edition: 'public' }) };
      }
      manifestFetchCount += 1;
      if (manifestFetchCount === 2) {
        secondManifestStarted = true;
        await new Promise<void>((resolve) => {
          releaseSecondManifest = resolve;
        });
        return {
          ok: true,
          json: async () => ({
            version: 16,
            sha256: 'b'.repeat(64),
            url: '/api/updates/bundle.zip',
            buildTime: '2026-12-07T00:00:00.000Z',
            edition: 'public',
          }),
        };
      }
      return {
        ok: true,
        json: async () => ({
          version: 15,
          sha256: 'a'.repeat(64),
          url: '/api/updates/bundle.zip',
          buildTime: '2026-12-06T00:00:00.000Z',
          edition: 'public',
        }),
      };
    }));

    const {
      initUpdateManager,
      OTA_UPDATE_READY_EVENT,
      getPendingOtaUpdateReady,
      applyPendingOtaUpdate,
    } = await import('../src/update-manager.js');

    const readyDetails: Array<{ version: number; origin: string } | null> = [];
    const listener = (ev: Event) => {
      readyDetails.push((ev as CustomEvent<{ version: number; origin: string } | null>).detail);
    };
    window.addEventListener(OTA_UPDATE_READY_EVENT, listener);

    try {
      const initPromise = initUpdateManager();
      await waitFor(() => expect(pausedInNext).toBe(true));

      const resume = addListenerMock.mock.calls.at(-1)?.[1] as (state: { isActive: boolean }) => void;
      resume({ isActive: true });
      await waitFor(() => expect(secondManifestStarted).toBe(true));

      releaseNext();
      await initPromise;
      expect(getPendingOtaUpdateReady()).toBeNull();
      expect(readyDetails).toEqual([]);

      // Superseding check B fetches v16, fails provenance write, deletes orphan v16, AND restores Ready for v15!
      failNextCandidateProvenance = true;
      releaseSecondManifest();
      await waitFor(() => expect(deleteBundleMock).toHaveBeenCalledWith({ id: 'bundle-prov-fail-16' }));
      await waitFor(() => expect(getPendingOtaUpdateReady()?.version).toBe(15));
      expect(readyDetails).toEqual([
        { version: 15, buildTime: '2026-12-06T00:00:00.000Z', origin: 'https://prov-fail-conc.example.com' },
      ]);
      expect(await applyPendingOtaUpdate()).toBe(true);
      expect(setBundleMock).toHaveBeenCalledWith({ id: 'bundle-prov-ok-15' });
    } finally {
      window.removeEventListener(OTA_UPDATE_READY_EVENT, listener);
    }
  });

  it('allows cross-origin staged OTA promotion (alpha May 3 -> beta May 2 > builtin May 1) on apply and cold start while preserving same-origin anti-downgrade', async () => {
    const storedByKey = new Map<string, string>();
    preferencesGetMock.mockImplementation(async ({ key }: { key: string }) => ({
      value: storedByKey.get(key) ?? null,
    }));
    preferencesSetMock.mockImplementation(async ({ key, value }: { key: string; value: string }) => {
      storedByKey.set(key, value);
    });
    (globalThis as any).__IMCODES_EDITION__ = 'public';
    (globalThis as any).__IMCODES_NATIVE_BUILD_INFO__ = {
      buildId: 'builtin-may1',
      buildTime: '2026-05-01T00:00:00.000Z',
      edition: 'public',
    };

    let simNext: { id: string } | null = null;
    getNextBundleMock.mockImplementation(async () => simNext);
    nextBundleMock.mockImplementation(async ({ id }: { id: string }) => {
      simNext = id === 'builtin' ? null : { id };
    });
    setBundleMock.mockImplementation(async () => {
      simNext = null;
    });

    // 1. Active bundle is provenanced alpha (May 3); staying on alpha rejects a queued older May 2 candidate
    storedByKey.set(
      'deck_ota_bundle_meta:bundle-alpha-may3',
      JSON.stringify({
        origin: 'https://alpha.example.com',
        edition: 'public',
        versionSource: 'ci',
        version: 10,
        buildTime: '2026-05-03T00:00:00.000Z',
      }),
    );
    storedByKey.set(
      'deck_ota_bundle_meta:bundle-alpha-stale-may2',
      JSON.stringify({
        origin: 'https://alpha.example.com',
        edition: 'public',
        versionSource: 'ci',
        version: 9,
        buildTime: '2026-05-02T00:00:00.000Z',
      }),
    );
    storedByKey.set(
      'deck_ota_next_owner',
      JSON.stringify({
        origin: 'https://alpha.example.com',
        edition: 'public',
        versionSource: 'ci',
        version: 9,
        bundleId: 'bundle-alpha-stale-may2',
      }),
    );
    simNext = { id: 'bundle-alpha-stale-may2' };
    currentBundleMock.mockResolvedValue({ bundle: { id: 'bundle-alpha-may3', version: '10' }, native: '1.5' });
    getServerUrlMock.mockResolvedValue('https://alpha.example.com');
    vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL) => {
      if (String(input) === '/app-build.json') {
        return {
          ok: true,
          json: async () => ({ buildId: 'alpha-may3', buildTime: '2026-05-03T00:00:00.000Z', edition: 'public' }),
        };
      }
      return {
        ok: true,
        json: async () => ({
          version: 10,
          sha256: 'a'.repeat(64),
          url: '/api/updates/alpha10.zip',
          buildTime: '2026-05-03T00:00:00.000Z',
          edition: 'public',
        }),
      };
    }));

    const {
      initUpdateManager,
      applyPendingOtaUpdate,
      getPendingOtaUpdateReady,
    } = await import('../src/update-manager.js');
    await initUpdateManager();
    await waitFor(() => expect(nextBundleMock).toHaveBeenCalledWith({ id: 'bundle-alpha-may3' }));
    expect(deleteBundleMock).toHaveBeenCalledWith({ id: 'bundle-alpha-stale-may2' });
    expect(simNext).toEqual({ id: 'bundle-alpha-may3' });
    expect(storedByKey.get('deck_ota_next_owner')).toBe('');
    expect(setBundleMock).not.toHaveBeenCalled();

    // 2. Switching to beta (May 2 > builtin May 1, even though < active alpha May 3) downloads, stages, and promotes via applyPendingOtaUpdate()
    const resume = addListenerMock.mock.calls.at(-1)?.[1] as (state: { isActive: boolean }) => void;
    getServerUrlMock.mockResolvedValue('https://beta.example.com');
    downloadMock.mockResolvedValueOnce({ id: 'bundle-beta-may2' });
    vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL) => {
      if (String(input) === '/app-build.json') {
        return {
          ok: true,
          json: async () => ({ buildId: 'alpha-may3', buildTime: '2026-05-03T00:00:00.000Z', edition: 'public' }),
        };
      }
      return {
        ok: true,
        json: async () => ({
          version: 4,
          sha256: 'b'.repeat(64),
          url: '/api/updates/beta4.zip',
          buildTime: '2026-05-02T00:00:00.000Z',
          edition: 'public',
        }),
      };
    }));
    resume({ isActive: true });
    await waitFor(() => expect(getPendingOtaUpdateReady()?.version).toBe(4));
    expect(simNext).toEqual({ id: 'bundle-beta-may2' });
    expect(await applyPendingOtaUpdate()).toBe(true);
    expect(setBundleMock).toHaveBeenCalledWith({ id: 'bundle-beta-may2' });
    expect(storedByKey.get('deck_ota_version:public:https://beta.example.com')).toBe('4');

    // 3. Cold-start reconciliation while booted inside legacy unprovenanced alpha May 3 promotes queued beta May 2 via set() instead of cancelling it
    vi.resetModules();
    setBundleMock.mockClear();
    nextBundleMock.mockClear();
    storedByKey.delete('deck_ota_version:public:https://beta.example.com');
    storedByKey.delete('deck_ota_active_owner');
    currentBundleMock.mockResolvedValue({ bundle: { id: 'legacy-unprovenanced-alpha-v7', version: '7' }, native: '1.5' });
    storedByKey.set(
      'deck_ota_bundle_meta:bundle-beta-may2-cold',
      JSON.stringify({
        origin: 'https://beta.example.com',
        edition: 'public',
        versionSource: 'ci',
        version: 4,
        buildTime: '2026-05-02T00:00:00.000Z',
      }),
    );
    storedByKey.set(
      'deck_ota_next_owner',
      JSON.stringify({
        origin: 'https://beta.example.com',
        edition: 'public',
        versionSource: 'ci',
        version: 4,
        bundleId: 'bundle-beta-may2-cold',
      }),
    );
    simNext = { id: 'bundle-beta-may2-cold' };
    const { initUpdateManager: initColdCrossOrigin } = await import('../src/update-manager.js');
    expect(await initColdCrossOrigin()).toBeUndefined();
    expect(setBundleMock).toHaveBeenCalledWith({ id: 'bundle-beta-may2-cold' });
    expect(simNext).toBeNull();
  });

  it('poisons natively rolled-back OTA bundle via getFailedUpdate() only for its verified owner/origin, never poisons unprovenanced rollbacks, and heals late origin version confirmation', async () => {
    const storedByKey = new Map<string, string>();
    preferencesGetMock.mockImplementation(async ({ key }: { key: string }) => ({
      value: storedByKey.get(key) ?? null,
    }));
    preferencesSetMock.mockImplementation(async ({ key, value }: { key: string; value: string }) => {
      storedByKey.set(key, value);
    });
    (globalThis as any).__IMCODES_NATIVE_BUILD_INFO__ = {
      buildId: 'pub-native-1',
      buildTime: '2026-05-01T00:00:00.000Z',
      edition: 'public',
    };
    (globalThis as any).__IMCODES_EDITION__ = 'public';

    // 1. Capgo natively reverted bundle-bad-9 -> builtin, leaving bundleMeta/activeOwner pointing to alpha v9
    storedByKey.set(
      'deck_ota_bundle_meta:bundle-bad-9',
      JSON.stringify({
        origin: 'https://alpha.example.com',
        edition: 'public',
        versionSource: 'ci',
        version: 9,
        buildTime: '2026-05-02T00:00:00.000Z',
      }),
    );
    storedByKey.set(
      'deck_ota_active_owner',
      JSON.stringify({
        origin: 'https://alpha.example.com',
        edition: 'public',
        versionSource: 'ci',
        version: 9,
        bundleId: 'bundle-bad-9',
      }),
    );
    currentBundleMock.mockResolvedValue({ bundle: { id: 'builtin', version: '' }, native: '1.5' });
    getFailedUpdateMock.mockResolvedValueOnce({ bundle: { id: 'bundle-bad-9', version: '9' } });
    getServerUrlMock.mockResolvedValue('https://alpha.example.com');

    let remoteVersion = 9;
    vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL) => {
      if (String(input) === '/app-build.json') {
        return { ok: true, json: async () => ({ buildId: 'pub-native-1', buildTime: '2026-05-01T00:00:00.000Z', edition: 'public' }) };
      }
      return {
        ok: true,
        json: async () => ({
          version: remoteVersion,
          sha256: 'a'.repeat(64),
          url: '/api/updates/bundle.zip',
          buildTime: '2026-05-02T00:00:00.000Z',
          edition: 'public',
        }),
      };
    }));

    const { initUpdateManager } = await import('../src/update-manager.js');
    await initUpdateManager();
    await new Promise((resolve) => setTimeout(resolve, 20));

    // Poisoned v9 for alpha: must NOT re-download v9, and stale active_owner was cleared
    expect(getFailedUpdateMock).toHaveBeenCalledTimes(1);
    expect(downloadMock).not.toHaveBeenCalled();
    expect(storedByKey.get('deck_ota_active_owner')).toBe('');
    expect(JSON.parse(storedByKey.get('deck_ota_rejected_version:public:https://alpha.example.com')!)).toEqual({
      rejectedVersion: 9,
    });

    // Unrelated origin beta.example.com is NOT poisoned for v9
    const resume = addListenerMock.mock.calls.at(-1)?.[1] as (state: { isActive: boolean }) => void;
    getServerUrlMock.mockResolvedValue('https://beta.example.com');
    downloadMock.mockResolvedValueOnce({ id: 'bundle-beta-9' });
    resume({ isActive: true });
    await waitFor(() => expect(downloadMock).toHaveBeenCalledTimes(1));

    // Newer v10 on alpha.example.com is still allowed
    getServerUrlMock.mockResolvedValue('https://alpha.example.com');
    remoteVersion = 10;
    downloadMock.mockResolvedValueOnce({ id: 'bundle-alpha-10' });
    resume({ isActive: true });
    await waitFor(() => expect(downloadMock).toHaveBeenCalledTimes(2));

    // 2. Unprovenanced or corrupt getFailedUpdate() rollback MUST NOT poison currentOrigin
    vi.resetModules();
    downloadMock.mockClear();
    getFailedUpdateMock.mockReset();
    storedByKey.clear();
    storedByKey.set(
      'deck_ota_active_owner',
      JSON.stringify({
        origin: 'https://alpha.example.com',
        edition: 'public',
        versionSource: 'ci',
        version: 11,
        bundleId: 'different-bundle-11',
      }),
    );
    getServerUrlMock.mockResolvedValue('https://alpha.example.com');
    currentBundleMock.mockResolvedValue({ bundle: { id: 'builtin', version: '' }, native: '1.5' });
    getFailedUpdateMock.mockResolvedValueOnce({ bundle: { id: 'unknown-rogue-12', version: '12' } });
    remoteVersion = 12;
    downloadMock.mockResolvedValueOnce({ id: 'bundle-alpha-12' });

    const { initUpdateManager: initUnprovenanced } = await import('../src/update-manager.js');
    await initUnprovenanced();
    await waitFor(() => expect(downloadMock).toHaveBeenCalledTimes(1));
    expect(storedByKey.get('deck_ota_rejected_version:public:https://alpha.example.com')).toBeUndefined();
    expect(JSON.parse(storedByKey.get('deck_ota_active_owner')!).bundleId).toBe('different-bundle-11');

    // 3. Active OTA bundle whose origin resolved late (empty during reconcileActiveOtaBundle) heals deck_ota_version on checkForUpdate
    vi.resetModules();
    downloadMock.mockClear();
    getFailedUpdateMock.mockResolvedValue(null);
    storedByKey.clear();
    storedByKey.set(
      'deck_ota_bundle_meta:bundle-alpha-15',
      JSON.stringify({
        origin: 'https://alpha.example.com',
        edition: 'public',
        versionSource: 'ci',
        version: 15,
        buildTime: '2026-05-03T00:00:00.000Z',
      }),
    );
    currentBundleMock.mockResolvedValue({ bundle: { id: 'bundle-alpha-15', version: '15' }, native: '1.5' });
    getServerUrlMock.mockResolvedValue('');
    vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL) => {
      if (String(input) === '/app-build.json') {
        return { ok: true, json: async () => ({ buildId: 'alpha-15', buildTime: '2026-05-03T00:00:00.000Z', edition: 'public' }) };
      }
      return {
        ok: true,
        json: async () => ({
          version: 15,
          sha256: 'c'.repeat(64),
          url: '/api/updates/bundle.zip',
          buildTime: '2026-05-03T00:05:00.000Z',
          edition: 'public',
        }),
      };
    }));
    const { initUpdateManager: initLateOrigin } = await import('../src/update-manager.js');
    await initLateOrigin();
    expect(storedByKey.has('deck_ota_version:public:https://alpha.example.com')).toBe(false);

    const lateResume = addListenerMock.mock.calls.at(-1)?.[1] as (state: { isActive: boolean }) => void;
    getServerUrlMock.mockResolvedValue('https://alpha.example.com');
    lateResume({ isActive: true });
    await waitFor(() => expect(storedByKey.get('deck_ota_version:public:https://alpha.example.com')).toBe('15'));
    expect(downloadMock).not.toHaveBeenCalled();
  });

  it('isolates ci vs fallback in getFailedUpdate rollback across conflicting meta/activeOwner/nextOwner records and allows trusted-owner-only rollback', async () => {
    const storedByKey = new Map<string, string>();
    preferencesGetMock.mockImplementation(async ({ key }: { key: string }) => ({
      value: storedByKey.get(key) ?? null,
    }));
    preferencesSetMock.mockImplementation(async ({ key, value }: { key: string; value: string }) => {
      storedByKey.set(key, value);
    });
    (globalThis as any).__IMCODES_NATIVE_BUILD_INFO__ = {
      buildId: 'pub-native-1',
      buildTime: '2026-05-01T00:00:00.000Z',
      edition: 'public',
    };
    (globalThis as any).__IMCODES_EDITION__ = 'public';
    getServerUrlMock.mockResolvedValue('https://conflict.example.com');
    vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL) => {
      if (String(input) === '/app-build.json') {
        return { ok: true, json: async () => ({ buildId: 'pub-native-1', buildTime: '2026-05-01T00:00:00.000Z', edition: 'public' }) };
      }
      return {
        ok: true,
        json: async () => ({
          version: 20,
          sha256: 'd'.repeat(64),
          url: '/api/updates/ci20.zip',
          buildTime: '2026-05-02T00:00:00.000Z',
          edition: 'public',
        }),
      };
    }));

    // 1. Cross-source conflict: meta has ci (no version), activeOwner has fallback v123456.
    // Must reject bundle-B by ID and clear activeOwner, WITHOUT writing 123456 into ci or fallback poison!
    storedByKey.set(
      'deck_ota_bundle_meta:bundle-B-cross-source',
      JSON.stringify({
        origin: 'https://conflict.example.com',
        edition: 'public',
        versionSource: 'ci',
      }),
    );
    storedByKey.set(
      'deck_ota_active_owner',
      JSON.stringify({
        origin: 'https://conflict.example.com',
        edition: 'public',
        versionSource: 'fallback',
        version: 123456,
        bundleId: 'bundle-B-cross-source',
      }),
    );
    currentBundleMock.mockResolvedValue({ bundle: { id: 'builtin', version: '' }, native: '1.5' });
    getFailedUpdateMock.mockResolvedValueOnce({ bundle: { id: 'bundle-B-cross-source', version: '' } });
    downloadMock.mockResolvedValueOnce({ id: 'bundle-ci-20' });

    const { initUpdateManager: initCrossSource } = await import('../src/update-manager.js');
    await initCrossSource();
    await waitFor(() => expect(downloadMock).toHaveBeenCalledTimes(1));
    expect(storedByKey.get('deck_ota_rejected_version:public:https://conflict.example.com')).toBeUndefined();
    expect(storedByKey.get('deck_ota_rejected_version:fallback:public:https://conflict.example.com')).toBeUndefined();
    expect(storedByKey.get('deck_ota_active_owner')).toBe('');

    // 2. Version conflict across meta/owner and native failed bundle version -> reject ID only, never poison
    vi.resetModules();
    downloadMock.mockClear();
    storedByKey.clear();
    vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL) => {
      if (String(input) === '/app-build.json') {
        return { ok: true, json: async () => ({ buildId: 'pub-native-1', buildTime: '2026-05-01T00:00:00.000Z', edition: 'public' }) };
      }
      return { ok: false, status: 404, json: async () => ({}) };
    }));
    storedByKey.set(
      'deck_ota_bundle_meta:bundle-ver-conflict',
      JSON.stringify({
        origin: 'https://conflict.example.com',
        edition: 'public',
        versionSource: 'ci',
        version: 9,
      }),
    );
    storedByKey.set(
      'deck_ota_active_owner',
      JSON.stringify({
        origin: 'https://conflict.example.com',
        edition: 'public',
        versionSource: 'ci',
        version: 10,
        bundleId: 'bundle-ver-conflict',
      }),
    );
    getFailedUpdateMock.mockResolvedValueOnce({ bundle: { id: 'bundle-ver-conflict', version: '9' } });
    const { initUpdateManager: initVerConflict } = await import('../src/update-manager.js');
    await initVerConflict();
    await new Promise((resolve) => setTimeout(resolve, 25));
    expect(storedByKey.get('deck_ota_rejected_version:public:https://conflict.example.com')).toBeUndefined();
    expect(storedByKey.get('deck_ota_active_owner')).toBe('');

    // 3. Dual-owner conflict: activeOwner and nextOwner both carry the same failed bundleId with conflicting origin/source -> reject ID only, clear both
    vi.resetModules();
    storedByKey.clear();
    storedByKey.set(
      'deck_ota_active_owner',
      JSON.stringify({
        origin: 'https://conflict.example.com',
        edition: 'public',
        versionSource: 'ci',
        version: 15,
        bundleId: 'bundle-dual-owner',
      }),
    );
    storedByKey.set(
      'deck_ota_next_owner',
      JSON.stringify({
        origin: 'https://conflict.example.com',
        edition: 'public',
        versionSource: 'fallback',
        version: 15,
        bundleId: 'bundle-dual-owner',
      }),
    );
    getFailedUpdateMock.mockResolvedValueOnce({ bundle: { id: 'bundle-dual-owner', version: '15' } });
    const { initUpdateManager: initDualConflict } = await import('../src/update-manager.js');
    await initDualConflict();
    await new Promise((resolve) => setTimeout(resolve, 25));
    expect(storedByKey.get('deck_ota_rejected_version:public:https://conflict.example.com')).toBeUndefined();
    expect(storedByKey.get('deck_ota_rejected_version:fallback:public:https://conflict.example.com')).toBeUndefined();
    expect(storedByKey.get('deck_ota_active_owner')).toBe('');
    expect(storedByKey.get('deck_ota_next_owner')).toBe('');

    // 4. Trusted owner only (missing meta, matching nextOwner) -> poisons strictly that owner's sequence
    vi.resetModules();
    storedByKey.clear();
    storedByKey.set(
      'deck_ota_next_owner',
      JSON.stringify({
        origin: 'https://conflict.example.com',
        edition: 'public',
        versionSource: 'fallback',
        version: 1796009999,
        bundleId: 'bundle-owner-only',
      }),
    );
    getFailedUpdateMock.mockResolvedValueOnce({ bundle: { id: 'bundle-owner-only', version: '1796009999' } });
    const { initUpdateManager: initOwnerOnly } = await import('../src/update-manager.js');
    await initOwnerOnly();
    await new Promise((resolve) => setTimeout(resolve, 25));
    expect(storedByKey.get('deck_ota_next_owner')).toBe('');
    expect(storedByKey.get('deck_ota_rejected_version:public:https://conflict.example.com')).toBeUndefined();
    expect(JSON.parse(storedByKey.get('deck_ota_rejected_version:fallback:public:https://conflict.example.com')!)).toEqual({
      rejectedVersion: 1796009999,
    });
  });

  it('preserves non-corrupt legacy pre-provenance active bundles without attributing them to currentOrigin while cancelling unprovenanced next bundles and confirming matched activeOwner', async () => {
    const storedByKey = new Map<string, string>();
    preferencesGetMock.mockImplementation(async ({ key }: { key: string }) => ({
      value: storedByKey.get(key) ?? null,
    }));
    preferencesSetMock.mockImplementation(async ({ key, value }: { key: string; value: string }) => {
      storedByKey.set(key, value);
    });
    (globalThis as any).__IMCODES_NATIVE_BUILD_INFO__ = {
      buildId: 'pub-native-1',
      buildTime: '2026-05-01T00:00:00.000Z',
      edition: 'public',
    };
    (globalThis as any).__IMCODES_EDITION__ = 'public';
    getServerUrlMock.mockResolvedValue('https://unprov.example.com');
    getFailedUpdateMock.mockResolvedValue(null);

    vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL) => {
      if (String(input) === '/app-build.json') {
        return {
          ok: true,
          json: async () => ({
            buildId: 'legacy-newer',
            buildTime: '2026-05-03T00:00:00.000Z',
            edition: 'public',
          }),
        };
      }
      return {
        ok: true,
        json: async () => ({
          version: 5,
          sha256: 'e'.repeat(64),
          url: '/api/updates/v5.zip',
          buildTime: '2026-05-04T00:00:00.000Z',
          edition: 'public',
        }),
      };
    }));

    // 1. Legacy pre-provenance active bundle (missing meta, no activeOwner, valid buildTime > builtin, no next):
    //    allows boot without writing deck_ota_version/activeOwner and lets checkForUpdate stage v5 cleanly.
    currentBundleMock.mockResolvedValue({ bundle: { id: 'legacy-no-meta', version: '99' }, native: '1.5' });
    getNextBundleMock.mockResolvedValue(null);
    downloadMock.mockResolvedValueOnce({ id: 'bundle-v5-fresh' });
    const { initUpdateManager: initLegacyNoNext } = await import('../src/update-manager.js');
    await initLegacyNoNext();
    expect(resetBundleMock).not.toHaveBeenCalled();
    expect(notifyAppReadyMock).toHaveBeenCalledTimes(1);
    expect(storedByKey.get('deck_ota_version:public:https://unprov.example.com')).toBeUndefined();
    expect(storedByKey.get('deck_ota_active_owner')).toBeUndefined();
    await waitFor(() => expect(nextBundleMock).toHaveBeenCalledWith({ id: 'bundle-v5-fresh' }));

    // 2. Unprovenanced queued next bundle is still rejected/cancelled & deleted even when active is legacy pre-provenance
    vi.resetModules();
    resetBundleMock.mockClear();
    deleteBundleMock.mockClear();
    notifyAppReadyMock.mockClear();
    nextBundleMock.mockClear();
    downloadMock.mockClear();
    storedByKey.clear();
    currentBundleMock.mockResolvedValue({ bundle: { id: 'legacy-bad-next', version: '99' }, native: '1.5' });
    let subSimNext: { id: string } | null = { id: 'unusable-next-bundle' };
    getNextBundleMock.mockImplementation(async () => subSimNext);
    nextBundleMock.mockImplementation(async ({ id }: { id: string }) => {
      subSimNext = id === 'builtin' ? null : { id };
    });
    vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL) => {
      if (String(input) === '/app-build.json') {
        return { ok: true, json: async () => ({ buildId: 'legacy-newer', buildTime: '2026-05-03T00:00:00.000Z', edition: 'public' }) };
      }
      return { ok: false, status: 404, json: async () => ({}) };
    }));
    const { initUpdateManager: initUnusableNext } = await import('../src/update-manager.js');
    await initUnusableNext();
    expect(nextBundleMock).toHaveBeenCalledWith({ id: 'legacy-bad-next' });
    expect(deleteBundleMock).toHaveBeenCalledWith({ id: 'unusable-next-bundle' });
    expect(resetBundleMock).not.toHaveBeenCalled();
    expect(notifyAppReadyMock).toHaveBeenCalledTimes(1);
    expect(storedByKey.get('deck_ota_version:public:https://unprov.example.com')).toBeUndefined();
    subSimNext = null;

    // 3. Missing meta WITH matching valid activeOwner confirms version, avoids re-download on same-version/later-buildTime & lower-version manifests (including resume), allows newer versions, and respects corrupt meta
    vi.resetModules();
    resetBundleMock.mockClear();
    deleteBundleMock.mockClear();
    notifyAppReadyMock.mockClear();
    downloadMock.mockClear();
    nextBundleMock.mockClear();
    storedByKey.clear();
    storedByKey.set(
      'deck_ota_active_owner',
      JSON.stringify({
        origin: 'https://unprov.example.com',
        edition: 'public',
        versionSource: 'ci',
        version: 5,
        bundleId: 'trusted-owner-active-5',
      }),
    );
    currentBundleMock.mockResolvedValue({ bundle: { id: 'trusted-owner-active-5', version: '5' }, native: '1.5' });
    getNextBundleMock.mockResolvedValue(null);
    let liveManifest = {
      version: 5,
      sha256: 'e'.repeat(64),
      url: '/api/updates/v5.zip',
      buildTime: '2026-05-03T00:01:00.000Z',
      edition: 'public',
    };
    vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL) => {
      if (String(input) === '/app-build.json') {
        return {
          ok: true,
          json: async () => ({
            buildId: 'owner-only-5',
            buildTime: '2026-05-03T00:00:00.000Z',
            edition: 'public',
          }),
        };
      }
      return { ok: true, json: async () => liveManifest };
    }));
    const {
      initUpdateManager: initTrustedOwner,
      getPendingOtaUpdateReady: getReadyTrustedOwner,
    } = await import('../src/update-manager.js');
    await initTrustedOwner();
    await new Promise((resolve) => setTimeout(resolve, 25));
    expect(resetBundleMock).not.toHaveBeenCalled();
    expect(notifyAppReadyMock).toHaveBeenCalledTimes(1);
    expect(storedByKey.get('deck_ota_version:public:https://unprov.example.com')).toBe('5');
    // Same version v5 with slightly later manifest buildTime MUST NOT re-download, stage, or emit ready!
    expect(downloadMock).not.toHaveBeenCalled();
    expect(nextBundleMock).not.toHaveBeenCalled();
    expect(getReadyTrustedOwner()).toBeNull();

    // Resume with lower version v4 MUST NOT re-download, stage, or emit ready
    const resumeTrusted = addListenerMock.mock.calls.at(-1)?.[1] as (state: { isActive: boolean }) => void;
    liveManifest = {
      version: 4,
      sha256: 'd'.repeat(64),
      url: '/api/updates/v4.zip',
      buildTime: '2026-05-03T00:02:00.000Z',
      edition: 'public',
    };
    resumeTrusted({ isActive: true });
    await new Promise((resolve) => setTimeout(resolve, 25));
    expect(downloadMock).not.toHaveBeenCalled();
    expect(nextBundleMock).not.toHaveBeenCalled();
    expect(getReadyTrustedOwner()).toBeNull();

    // Resume with genuine newer version v6 downloads, stages, and emits ready once
    liveManifest = {
      version: 6,
      sha256: 'f'.repeat(64),
      url: '/api/updates/v6.zip',
      buildTime: '2026-05-04T00:00:00.000Z',
      edition: 'public',
    };
    downloadMock.mockResolvedValueOnce({ id: 'bundle-v6-upgrade' });
    nextBundleMock.mockImplementationOnce(async () => {});
    resumeTrusted({ isActive: true });
    await waitFor(() => expect(nextBundleMock).toHaveBeenCalledWith({ id: 'bundle-v6-upgrade' }));
    expect(downloadMock).toHaveBeenCalledTimes(1);
    expect(getReadyTrustedOwner()?.version).toBe(6);

    // Corrupt meta MUST NOT be overridden by matching activeOwner
    vi.resetModules();
    resetBundleMock.mockClear();
    notifyAppReadyMock.mockClear();
    storedByKey.set('deck_ota_bundle_meta:trusted-owner-active-5', '{corrupt-json');
    const { initUpdateManager: initCorruptWithOwner } = await import('../src/update-manager.js');
    await initCorruptWithOwner();
    expect(resetBundleMock).toHaveBeenCalledWith({ toLastSuccessful: false });
    expect(notifyAppReadyMock).not.toHaveBeenCalled();

    // Switching server origin while booted inside activeOwner-only bundle (missing meta) triggers cross-origin reset & clears version
    vi.resetModules();
    globalThis.sessionStorage?.clear?.();
    resetBundleMock.mockClear();
    notifyAppReadyMock.mockClear();
    storedByKey.delete('deck_ota_bundle_meta:trusted-owner-active-5');
    storedByKey.set(
      'deck_ota_active_owner',
      JSON.stringify({
        origin: 'https://unprov.example.com',
        edition: 'public',
        versionSource: 'ci',
        version: 5,
        bundleId: 'trusted-owner-active-5',
      }),
    );
    getServerUrlMock.mockResolvedValue('https://other.example.com');
    const { initUpdateManager: initOwnerCrossOrigin } = await import('../src/update-manager.js');
    await initOwnerCrossOrigin();
    expect(resetBundleMock).toHaveBeenCalledWith({ toLastSuccessful: false });
    expect(notifyAppReadyMock).not.toHaveBeenCalled();
    expect(storedByKey.get('deck_ota_version:public:https://unprov.example.com')).toBe('');
  });

  it('retains conflicted getFailedUpdate bundle-ID rejection across builtin guard clear, residual native next queue, active failed bundle reset, and manual apply without writing poison', async () => {
    const storedByKey = new Map<string, string>();
    preferencesGetMock.mockImplementation(async ({ key }: { key: string }) => ({
      value: storedByKey.get(key) ?? null,
    }));
    preferencesSetMock.mockImplementation(async ({ key, value }: { key: string; value: string }) => {
      storedByKey.set(key, value);
    });
    (globalThis as any).__IMCODES_NATIVE_BUILD_INFO__ = {
      buildId: 'pub-native-1',
      buildTime: '2026-05-01T00:00:00.000Z',
      edition: 'public',
    };
    (globalThis as any).__IMCODES_EDITION__ = 'public';
    getServerUrlMock.mockResolvedValue('https://conflict-retain.example.com');
    vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL) => {
      if (String(input) === '/app-build.json') {
        return {
          ok: true,
          json: async () => ({
            buildId: 'b-build',
            buildTime: '2026-05-04T00:00:00.000Z',
            edition: 'public',
          }),
        };
      }
      return { ok: false, status: 404, json: async () => ({}) };
    }));

    const seedConflictedB = () => {
      storedByKey.clear();
      storedByKey.set(
        'deck_ota_bundle_meta:B-failed',
        JSON.stringify({
          origin: 'https://conflict-retain.example.com',
          edition: 'public',
          versionSource: 'ci',
          version: 9,
          buildTime: '2026-05-04T00:00:00.000Z',
        }),
      );
      storedByKey.set(
        'deck_ota_next_owner',
        JSON.stringify({
          origin: 'https://conflict-retain.example.com',
          edition: 'public',
          versionSource: 'fallback',
          version: 9,
          bundleId: 'B-failed',
        }),
      );
    };

    // 1. current = builtin + native next STILL points to conflicted B-failed:
    //    clearAllResetGuards() must NOT forget B-failed, must NOT call set({ id: 'B-failed' }),
    //    must cancel/delete B-failed cleanly, must NOT emit ready, and must NOT write ci or fallback poison.
    seedConflictedB();
    let simNextQueue: { id: string } | null = { id: 'B-failed' };
    currentBundleMock.mockResolvedValue({ bundle: { id: 'builtin', version: '' }, native: '1.5' });
    getNextBundleMock.mockImplementation(async () => simNextQueue);
    nextBundleMock.mockImplementation(async ({ id }: { id: string }) => {
      simNextQueue = id === 'builtin' ? null : { id };
    });
    getFailedUpdateMock.mockResolvedValueOnce({ bundle: { id: 'B-failed', version: '9' } });
    const {
      initUpdateManager: initBuiltinResidual,
      applyPendingOtaUpdate: applyBuiltinResidual,
      getPendingOtaUpdateReady: getReadyBuiltinResidual,
    } = await import('../src/update-manager.js');
    await initBuiltinResidual();
    await new Promise((resolve) => setTimeout(resolve, 25));
    expect(setBundleMock).not.toHaveBeenCalledWith({ id: 'B-failed' });
    expect(nextBundleMock).toHaveBeenCalledWith({ id: 'builtin' });
    expect(deleteBundleMock).toHaveBeenCalledWith({ id: 'B-failed' });
    expect(getReadyBuiltinResidual()).toBeNull();
    expect(storedByKey.get('deck_ota_next_owner')).toBe('');
    expect(storedByKey.get('deck_ota_rejected_version:public:https://conflict-retain.example.com')).toBeUndefined();
    expect(storedByKey.get('deck_ota_rejected_version:fallback:public:https://conflict-retain.example.com')).toBeUndefined();
    // Even if native next somehow still pointed to B-failed during manual apply, applyPendingOtaUpdate must reject it without poison
    simNextQueue = { id: 'B-failed' };
    expect(await applyBuiltinResidual()).toBe(false);
    expect(setBundleMock).not.toHaveBeenCalledWith({ id: 'B-failed' });
    expect(storedByKey.get('deck_ota_rejected_version:public:https://conflict-retain.example.com')).toBeUndefined();

    // 2. current = another valid bundle A + residual native next = conflicted B-failed:
    //    evaluatePendingNextBundle / cold start must cancel B-failed without re-deriving single-meta poison.
    vi.resetModules();
    setBundleMock.mockClear();
    nextBundleMock.mockClear();
    deleteBundleMock.mockClear();
    seedConflictedB();
    storedByKey.set(
      'deck_ota_bundle_meta:A-active',
      JSON.stringify({
        origin: 'https://conflict-retain.example.com',
        edition: 'public',
        versionSource: 'ci',
        version: 8,
        buildTime: '2026-05-03T00:00:00.000Z',
      }),
    );
    simNextQueue = { id: 'B-failed' };
    currentBundleMock.mockResolvedValue({ bundle: { id: 'A-active', version: '8' }, native: '1.5' });
    getNextBundleMock.mockImplementation(async () => simNextQueue);
    nextBundleMock.mockImplementation(async ({ id }: { id: string }) => {
      simNextQueue = id === 'builtin' ? null : { id };
    });
    getFailedUpdateMock.mockResolvedValueOnce({ bundle: { id: 'B-failed', version: '9' } });
    const {
      initUpdateManager: initOtherActiveResidual,
      getPendingOtaUpdateReady: getReadyOtherActive,
    } = await import('../src/update-manager.js');
    await initOtherActiveResidual();
    await new Promise((resolve) => setTimeout(resolve, 25));
    expect(setBundleMock).not.toHaveBeenCalledWith({ id: 'B-failed' });
    expect(nextBundleMock).toHaveBeenCalledWith({ id: 'A-active' });
    expect(deleteBundleMock).toHaveBeenCalledWith({ id: 'B-failed' });
    expect(getReadyOtherActive()).toBeNull();
    expect(storedByKey.get('deck_ota_rejected_version:public:https://conflict-retain.example.com')).toBeUndefined();
    expect(storedByKey.get('deck_ota_rejected_version:fallback:public:https://conflict-retain.example.com')).toBeUndefined();

    // 3. current = B-failed itself while getFailedUpdate = B-failed with conflicted records:
    //    reconcileActiveOtaBundle resets B-failed to builtin without certifying or writing single-meta poison.
    vi.resetModules();
    resetBundleMock.mockClear();
    notifyAppReadyMock.mockClear();
    deleteBundleMock.mockClear();
    seedConflictedB();
    simNextQueue = null;
    currentBundleMock.mockResolvedValue({ bundle: { id: 'B-failed', version: '9' }, native: '1.5' });
    getNextBundleMock.mockImplementation(async () => simNextQueue);
    getFailedUpdateMock.mockResolvedValueOnce({ bundle: { id: 'B-failed', version: '9' } });
    const { initUpdateManager: initActiveConflictedB } = await import('../src/update-manager.js');
    await initActiveConflictedB();
    expect(resetBundleMock).toHaveBeenCalledWith({ toLastSuccessful: false });
    expect(deleteBundleMock).toHaveBeenCalledWith({ id: 'B-failed' });
    expect(notifyAppReadyMock).not.toHaveBeenCalled();
    expect(storedByKey.get('deck_ota_rejected_version:public:https://conflict-retain.example.com')).toBeUndefined();
    expect(storedByKey.get('deck_ota_rejected_version:fallback:public:https://conflict-retain.example.com')).toBeUndefined();
  });

  it('supports pre-login checkForOtaUpdate() after server selection, auto-applies same-edition & cross-edition bundles when predicate is true, falls back to next() if predicate flips false mid-download, and promotes already-staged next without re-downloading', async () => {
    const storedByKey = new Map<string, string>();
    preferencesGetMock.mockImplementation(async ({ key }: { key: string }) => ({
      value: storedByKey.get(key) ?? null,
    }));
    preferencesSetMock.mockImplementation(async ({ key, value }: { key: string; value: string }) => {
      storedByKey.set(key, value);
    });

    const readyEvents: Array<{ version: number; origin: string } | null> = [];
    const onReady = (ev: Event) => {
      const detail = (ev as CustomEvent<{ version: number; origin: string } | null>).detail ?? null;
      readyEvents.push(detail);
    };
    window.addEventListener('imcodes:ota-update-ready', onReady);

    try {
      // 1. Cold start with NO serverUrl configured yet -> no manifest fetch or download.
      getServerUrlMock.mockResolvedValue(null);
      const {
        initUpdateManager,
        checkForOtaUpdate,
        setPreLoginAutoApplyOtaPredicate,
        getPendingOtaUpdateReady,
      } = await import('../src/update-manager.js');
      await initUpdateManager();
      await new Promise((resolve) => setTimeout(resolve, 20));
      expect(downloadMock).not.toHaveBeenCalled();
      expect(setBundleMock).not.toHaveBeenCalled();

      // 2. Default behavior preserved: when predicate is unset/false, checkForOtaUpdate() after
      //    selecting a server stages via next() + kill delay and NEVER calls set().
      getServerUrlMock.mockResolvedValue('https://srv-pub.example');
      downloadMock.mockResolvedValue({ id: 'bundle-pub-2' });
      vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL) => {
        const url = String(input);
        if (url === '/app-build.json') {
          return {
            ok: true,
            json: async () => ({
              buildId: 'local-1',
              edition: 'public',
              buildTime: '2026-05-10T00:00:00.000Z',
            }),
          };
        }
        return {
          ok: true,
          json: async () => ({
            version: 2,
            edition: 'public',
            sha256: 'b'.repeat(64),
            url: '/api/updates/bundle.zip',
            buildTime: '2026-05-11T00:00:00.000Z',
          }),
        };
      }));

      setPreLoginAutoApplyOtaPredicate(() => false);
      await checkForOtaUpdate();
      expect(downloadMock).toHaveBeenCalledTimes(1);
      expect(nextBundleMock).toHaveBeenCalledWith({ id: 'bundle-pub-2' });
      expect(setMultiDelayMock).toHaveBeenCalledWith({ delayConditions: [{ kind: 'kill' }] });
      expect(setBundleMock).not.toHaveBeenCalled();
      expect(getPendingOtaUpdateReady()).toMatchObject({ version: 2, origin: 'https://srv-pub.example' });

      // 3. Already-staged next bundle promotes via set() immediately without re-downloading
      //    once the pre-login auto-apply predicate becomes true.
      downloadMock.mockClear();
      setBundleMock.mockClear();
      setPreLoginAutoApplyOtaPredicate(() => true);
      await checkForOtaUpdate();
      expect(downloadMock).not.toHaveBeenCalled();
      expect(setBundleMock).toHaveBeenCalledWith({ id: 'bundle-pub-2' });
      expect(storedByKey.get('deck_ota_version:public:https://srv-pub.example')).toBe('2');

      // 4. Cross-edition transition (public -> enterprise) downloads and auto-applies immediately
      //    via set() when predicate is true.
      setBundleMock.mockClear();
      downloadMock.mockClear();
      nextBundleMock.mockClear();
      getServerUrlMock.mockResolvedValue('https://srv-ent.example');
      downloadMock.mockResolvedValue({ id: 'bundle-ent-5' });
      vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL) => {
        const url = String(input);
        if (url === '/app-build.json') {
          return {
            ok: true,
            json: async () => ({
              buildId: 'local-1',
              edition: 'public',
              buildTime: '2026-05-10T00:00:00.000Z',
            }),
          };
        }
        return {
          ok: true,
          json: async () => ({
            version: 5,
            edition: 'enterprise',
            sha256: 'c'.repeat(64),
            url: '/api/updates/bundle.zip',
            buildTime: '2026-05-09T00:00:00.000Z',
          }),
        };
      }));
      await checkForOtaUpdate();
      expect(downloadMock).toHaveBeenCalledTimes(1);
      expect(setBundleMock).toHaveBeenCalledWith({ id: 'bundle-ent-5' });
      expect(storedByKey.get('deck_ota_version:enterprise:https://srv-ent.example')).toBe('5');

      // 5. Race safety: predicate returns true at start, flips false during download()
      //    -> MUST NOT call set(), falls back cleanly to next() + OTA_UPDATE_READY_EVENT!
      setBundleMock.mockClear();
      downloadMock.mockClear();
      nextBundleMock.mockClear();
      setMultiDelayMock.mockClear();
      let canAutoApply = true;
      setPreLoginAutoApplyOtaPredicate(() => canAutoApply);
      downloadMock.mockImplementationOnce(async () => {
        canAutoApply = false;
        return { id: 'bundle-ent-6' };
      });
      vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL) => {
        const url = String(input);
        if (url === '/app-build.json') {
          return {
            ok: true,
            json: async () => ({
              buildId: 'local-1',
              edition: 'public',
              buildTime: '2026-05-10T00:00:00.000Z',
            }),
          };
        }
        return {
          ok: true,
          json: async () => ({
            version: 6,
            edition: 'enterprise',
            sha256: 'd'.repeat(64),
            url: '/api/updates/bundle.zip',
            buildTime: '2026-05-12T00:00:00.000Z',
          }),
        };
      }));
      await checkForOtaUpdate();
      expect(downloadMock).toHaveBeenCalledTimes(1);
      expect(setBundleMock).not.toHaveBeenCalled();
      expect(nextBundleMock).toHaveBeenCalledWith({ id: 'bundle-ent-6' });
      expect(setMultiDelayMock).toHaveBeenCalledWith({ delayConditions: [{ kind: 'kill' }] });
      expect(getPendingOtaUpdateReady()).toMatchObject({ version: 6, origin: 'https://srv-ent.example' });
      expect(readyEvents.some((e) => e?.version === 6 && e.origin === 'https://srv-ent.example')).toBe(true);

      setPreLoginAutoApplyOtaPredicate(null);
    } finally {
      window.removeEventListener('imcodes:ota-update-ready', onReady);
    }
  });

  it('defers builtin rollback on mismatched active OTA when pre-login predicate is busy or flips false during manifest fetch, preserving activeOwner & version, and rolls back when idle', async () => {
    const storedByKey = new Map<string, string>([
      ['deck_ota_version:enterprise:https://ent-old.example', '7'],
      [
        'deck_ota_bundle_meta:ent-bundle-7',
        JSON.stringify({
          origin: 'https://ent-old.example',
          edition: 'enterprise',
          versionSource: 'ci',
          version: 7,
          buildTime: '2026-05-12T00:00:00.000Z',
        }),
      ],
      [
        'deck_ota_active_owner',
        JSON.stringify({
          origin: 'https://ent-old.example',
          edition: 'enterprise',
          versionSource: 'ci',
          version: 7,
          bundleId: 'ent-bundle-7',
        }),
      ],
    ]);
    preferencesGetMock.mockImplementation(async ({ key }: { key: string }) => ({
      value: storedByKey.get(key) ?? null,
    }));
    preferencesSetMock.mockImplementation(async ({ key, value }: { key: string; value: string }) => {
      storedByKey.set(key, value);
    });

    currentBundleMock.mockResolvedValue({ bundle: { id: 'ent-bundle-7', version: '7' }, native: '1.5' });
    // Model a live enterprise OTA bundle (on top of a May 1 public builtin) booting on its matching enterprise server first.
    (globalThis as any).__IMCODES_EDITION__ = 'enterprise';
    (globalThis as any).__IMCODES_NATIVE_BUILD_INFO__ = {
      buildId: 'pub-builtin-1',
      edition: 'public',
      buildTime: '2026-05-01T00:00:00.000Z',
    };
    getServerUrlMock.mockResolvedValue('https://ent-old.example');
    let allowReload = false;
    vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url === '/app-build.json') {
        return {
          ok: true,
          json: async () => ({
            buildId: 'ent-local-7',
            edition: 'enterprise',
            buildTime: '2026-05-12T00:00:00.000Z',
          }),
        };
      }
      return {
        ok: true,
        json: async () => ({
          version: 7,
          edition: 'enterprise',
          sha256: 'e'.repeat(64),
          url: '/api/updates/bundle.zip',
          buildTime: '2026-05-12T00:00:00.000Z',
        }),
      };
    }));

    const {
      initUpdateManager,
      checkForOtaUpdate,
      setPreLoginAutoApplyOtaPredicate,
    } = await import('../src/update-manager.js');
    setPreLoginAutoApplyOtaPredicate(() => allowReload);
    await initUpdateManager();
    await new Promise((resolve) => setTimeout(resolve, 20));
    resetBundleMock.mockClear();

    // Now switch server to a public server whose manifest is missing (404).
    getServerUrlMock.mockResolvedValue('https://pub-fallback.example');
    vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url === '/app-build.json') {
        return {
          ok: true,
          json: async () => ({
            buildId: 'ent-local-7',
            edition: 'enterprise',
            buildTime: '2026-05-12T00:00:00.000Z',
          }),
        };
      }
      // Missing manifest (404) on target public server
      return { ok: false, status: 404, json: async () => ({}) };
    }));

    // 1. Missing manifest while busy/logged-in -> MUST defer reset and keep active owner + version!
    downloadMock.mockClear();
    await checkForOtaUpdate();
    expect(downloadMock).not.toHaveBeenCalled();
    expect(resetBundleMock).not.toHaveBeenCalled();
    expect(storedByKey.get('deck_ota_active_owner')).toContain('ent-bundle-7');
    expect(storedByKey.get('deck_ota_version:enterprise:https://ent-old.example')).toBe('7');

    // 2. Older manifest while predicate starts true and flips false during manifest fetch -> MUST defer!
    allowReload = true;
    vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url === '/app-build.json') {
        return {
          ok: true,
          json: async () => ({
            buildId: 'ent-local-7',
            edition: 'enterprise',
            buildTime: '2026-05-12T00:00:00.000Z',
          }),
        };
      }
      // User starts interacting while manifest fetch is in flight
      allowReload = false;
      return {
        ok: true,
        json: async () => ({
          version: 1,
          edition: 'public',
          sha256: 'e'.repeat(64),
          url: '/api/updates/bundle.zip',
          buildTime: '2026-04-01T00:00:00.000Z',
        }),
      };
    }));
    downloadMock.mockClear();
    await checkForOtaUpdate();
    expect(downloadMock).not.toHaveBeenCalled();
    expect(resetBundleMock).not.toHaveBeenCalled();
    expect(storedByKey.get('deck_ota_active_owner')).toContain('ent-bundle-7');
    expect(storedByKey.get('deck_ota_version:enterprise:https://ent-old.example')).toBe('7');

    // 3. Once idle (predicate returns true) -> rolls back cleanly to builtin and clears old active owner!
    allowReload = true;
    vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url === '/app-build.json') {
        return {
          ok: true,
          json: async () => ({
            buildId: 'ent-local-7',
            edition: 'enterprise',
            buildTime: '2026-05-12T00:00:00.000Z',
          }),
        };
      }
      return { ok: false, status: 404, json: async () => ({}) };
    }));
    await checkForOtaUpdate();
    expect(resetBundleMock).toHaveBeenCalledWith({ toLastSuccessful: false });
    expect(storedByKey.get('deck_ota_active_owner')).toBe('');
    expect(storedByKey.get('deck_ota_version:enterprise:https://ent-old.example')).toBe('');

    setPreLoginAutoApplyOtaPredicate(null);
  });

  it('promotes a cold-start downloaded next bundle immediately without re-downloading once pre-login predicate flips from false to true', async () => {
    const storedByKey = new Map<string, string>();
    preferencesGetMock.mockImplementation(async ({ key }: { key: string }) => ({
      value: storedByKey.get(key) ?? null,
    }));
    preferencesSetMock.mockImplementation(async ({ key, value }: { key: string; value: string }) => {
      storedByKey.set(key, value);
    });

    getServerUrlMock.mockResolvedValue('https://srv-deferred.example');
    downloadMock.mockResolvedValue({ id: 'bundle-deferred-3' });
    vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url === '/app-build.json') {
        return {
          ok: true,
          json: async () => ({
            buildId: 'local-1',
            edition: 'public',
            buildTime: '2026-05-10T00:00:00.000Z',
          }),
        };
      }
      return {
        ok: true,
        json: async () => ({
          version: 3,
          edition: 'public',
          sha256: 'f'.repeat(64),
          url: '/api/updates/bundle.zip',
          buildTime: '2026-05-12T00:00:00.000Z',
        }),
      };
    }));

    // 1. Cold start downloads while startup probe keeps predicate false -> queues next(), never calls set().
    let idleLoginReady = false;
    const {
      initUpdateManager,
      setPreLoginAutoApplyOtaPredicate,
      applyPendingOtaUpdate,
      getPendingOtaUpdateReady,
    } = await import('../src/update-manager.js');
    setPreLoginAutoApplyOtaPredicate(() => idleLoginReady);
    await initUpdateManager();
    await waitFor(() => expect(getPendingOtaUpdateReady()).toMatchObject({
      version: 3,
      origin: 'https://srv-deferred.example',
    }));
    expect(downloadMock).toHaveBeenCalledTimes(1);
    expect(nextBundleMock).toHaveBeenCalledWith({ id: 'bundle-deferred-3' });
    expect(setBundleMock).not.toHaveBeenCalled();

    // 2. Still busy -> applyPendingOtaUpdate({ requirePreLoginAutoApply: true }) MUST stay deferred.
    expect(await applyPendingOtaUpdate({ requirePreLoginAutoApply: true })).toBe(false);
    expect(setBundleMock).not.toHaveBeenCalled();

    // 3. Startup probe finishes and idle LoginPage mounts -> promotes staged next without re-downloading!
    idleLoginReady = true;
    expect(await applyPendingOtaUpdate({ requirePreLoginAutoApply: true })).toBe(true);
    expect(downloadMock).toHaveBeenCalledTimes(1);
    expect(setBundleMock).toHaveBeenCalledWith({ id: 'bundle-deferred-3' });
    expect(storedByKey.get('deck_ota_version:public:https://srv-deferred.example')).toBe('3');

    setPreLoginAutoApplyOtaPredicate(null);
  });
});
