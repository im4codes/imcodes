/**
 * @vitest-environment jsdom
 */
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { h } from 'preact';
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/preact';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { enterprisePlugin } from '@enterprise';
import {
  resolveEnterpriseEdition,
  resolveEnterpriseFsAllowDirs,
  resolveEnterpriseWebEntry,
} from '../enterprise-alias.js';

const fetchAdminUsersMock = vi.fn();
const approveUserMock = vi.fn();
const disableUserMock = vi.fn();
const deleteAdminUserMock = vi.fn();
const fetchAdminSettingsMock = vi.fn();
const updateAdminSettingsMock = vi.fn();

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
const resetBundleMock = vi.fn();
const deleteBundleMock = vi.fn();
const preferencesGetMock = vi.fn();
const preferencesSetMock = vi.fn();
const addListenerMock = vi.fn();

const tMock = (key: string) => key;
vi.mock('react-i18next', () => ({
  useTranslation: () => ({
    t: tMock,
  }),
}));

vi.mock('../src/api.js', () => ({
  fetchAdminUsers: (...args: unknown[]) => fetchAdminUsersMock(...args),
  approveUser: (...args: unknown[]) => approveUserMock(...args),
  disableUser: (...args: unknown[]) => disableUserMock(...args),
  deleteAdminUser: (...args: unknown[]) => deleteAdminUserMock(...args),
  fetchAdminSettings: (...args: unknown[]) => fetchAdminSettingsMock(...args),
  updateAdminSettings: (...args: unknown[]) => updateAdminSettingsMock(...args),
  getAuthIdentityEpoch: () => 1,
  subscribeAuthIdentityChange: () => () => {},
  fetchControlledNodeTargetGroupRollout: async () => ({
    targetGroupRedeemReady: false,
    effectiveReady: false,
    updatedAt: 0,
    activeGroupedTickets: 0,
  }),
  updateControlledNodeTargetGroupRollout: async (input: { ready: boolean }) => ({
    ok: true,
    targetGroupRedeemReady: input.ready,
    effectiveReady: input.ready,
    updatedAt: 1700000000001,
    activeGroupedTickets: 0,
    revokedGroupedTickets: 0,
  }),
}));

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
    reset: (...args: unknown[]) => resetBundleMock(...args),
    delete: (...args: unknown[]) => deleteBundleMock(...args),
  },
}), { virtual: true });

vi.mock('@capacitor/app', () => ({
  App: { addListener: (...args: unknown[]) => addListenerMock(...args) },
}), { virtual: true });

vi.mock('@capacitor/preferences', () => ({
  Preferences: {
    get: (...args: unknown[]) => preferencesGetMock(...args),
    set: (...args: unknown[]) => preferencesSetMock(...args),
  },
}), { virtual: true });

describe('Web @enterprise extension seam, edition OTA scoping, and AdminPage re-enable', () => {
  const cleanupDirs: string[] = [];
  let simNextBundle: { id: string } | null = null;

  beforeEach(() => {
    vi.clearAllMocks();
    vi.resetModules();
    isNativeMock.mockReturnValue(true);
    notifyAppReadyMock.mockResolvedValue(undefined);
    downloadMock.mockResolvedValue({ id: 'bundle-next' });
    simNextBundle = null;
    setBundleMock.mockImplementation(async () => {
      simNextBundle = null;
    });
    nextBundleMock.mockImplementation(async ({ id }: { id: string }) => {
      simNextBundle = id === 'builtin' ? null : { id };
    });
    getNextBundleMock.mockImplementation(async () => simNextBundle);
    setMultiDelayMock.mockResolvedValue(undefined);
    cancelDelayMock.mockResolvedValue(undefined);
    currentBundleMock.mockResolvedValue({ bundle: { id: 'builtin', version: '' } });
    resetBundleMock.mockImplementation(async () => {
      simNextBundle = null;
    });
    deleteBundleMock.mockResolvedValue(undefined);
    preferencesGetMock.mockResolvedValue({ value: null });
    preferencesSetMock.mockResolvedValue(undefined);
    globalThis.localStorage?.clear?.();
    globalThis.sessionStorage?.clear?.();
    delete (globalThis as Record<string, unknown>).__IMCODES_NATIVE_BUILD_INFO__;
  });

  afterEach(() => {
    cleanup();
    vi.unstubAllGlobals();
    delete (globalThis as Record<string, unknown>).__IMCODES_EDITION__;
    delete (globalThis as Record<string, unknown>).__IMCODES_NATIVE_BUILD_INFO__;
    while (cleanupDirs.length > 0) {
      rmSync(cleanupDirs.pop()!, { recursive: true, force: true });
    }
  });

  it('defaults @enterprise alias to noop and resolves custom IMCODES_ENTERPRISE_WEB_DIR cleanly', () => {
    expect(enterprisePlugin.enabled).toBe(false);

    const webRoot = process.cwd().endsWith('/web') ? process.cwd() : path.join(process.cwd(), 'web');
    expect(resolveEnterpriseWebEntry(webRoot, {})).toBe(path.resolve(webRoot, 'src/enterprise/noop.ts'));
    expect(resolveEnterpriseEdition({})).toBe('public');
    expect(resolveEnterpriseEdition({ IMCODES_EDITION: 'enterprise' })).toBe('enterprise');
    expect(resolveEnterpriseFsAllowDirs({})).toEqual(['..']);

    const pluginDir = mkdtempSync(path.join(tmpdir(), 'imcodes-ee-web-'));
    cleanupDirs.push(pluginDir);
    expect(() => resolveEnterpriseWebEntry(webRoot, { IMCODES_ENTERPRISE_WEB_DIR: pluginDir })).toThrow(/must contain/);

    const entryFile = path.join(pluginDir, 'index.ts');
    writeFileSync(entryFile, 'export const enterprisePlugin = { enabled: true };\n');
    expect(resolveEnterpriseWebEntry(webRoot, { IMCODES_ENTERPRISE_WEB_DIR: pluginDir })).toBe(entryFile);
    expect(resolveEnterpriseFsAllowDirs({ IMCODES_ENTERPRISE_WEB_DIR: pluginDir })).toEqual(['..', pluginDir]);
    expect(() =>
      resolveEnterpriseWebEntry(webRoot, { IMCODES_ENTERPRISE_WEB_DIR: path.join(pluginDir, 'missing') }),
    ).toThrow(/readable directory/);
  });

  it('scopes OTA storage per (normalizedServerOrigin, edition), accepts cross-edition enterprise/public OTA on universal shell, and rejects invalid editions', async () => {
    const storedByKey = new Map<string, string>();
    preferencesGetMock.mockImplementation(async ({ key }: { key: string }) => ({
      value: storedByKey.get(key) ?? null,
    }));
    preferencesSetMock.mockImplementation(async ({ key, value }: { key: string; value: string }) => {
      storedByKey.set(key, value);
    });

    getServerUrlMock.mockResolvedValue('https://ALPHA.example.com:443/prefix/');
    vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL) => {
      if (String(input) === '/app-build.json') {
        return {
          ok: true,
          json: async () => ({
            buildId: 'b1',
            buildTime: '2026-05-01T00:00:00.000Z',
            edition: 'public',
          }),
        };
      }
      return {
        ok: true,
        json: async () => ({
          version: 7,
          sha256: '7'.repeat(64),
          url: '/api/updates/bundle.zip',
          buildTime: '2026-05-02T00:00:00.000Z',
        }),
      };
    }));

    const { initUpdateManager, applyPendingOtaUpdate, normalizeServerOrigin, otaVersionStorageKey } = await import('../src/update-manager.js');
    expect(normalizeServerOrigin('https://ALPHA.example.com:443/prefix/')).toBe('https://alpha.example.com');
    expect(otaVersionStorageKey('https://ALPHA.example.com:443/prefix/', 'public')).toBe(
      'deck_ota_version:public:https://alpha.example.com',
    );

    // Legacy remote manifest omitting edition defaults to 'public', stages on cold start, and confirms after promotion
    await initUpdateManager();
    await waitFor(() => expect(nextBundleMock).toHaveBeenCalledWith({ id: 'bundle-next' }));
    expect(setBundleMock).not.toHaveBeenCalled();
    expect(downloadMock).toHaveBeenCalledTimes(1);
    expect(JSON.parse(storedByKey.get('deck_ota_next_owner')!).origin).toBe('https://alpha.example.com');
    expect(storedByKey.get('deck_ota_version:public:https://alpha.example.com')).toBeUndefined();

    expect(await applyPendingOtaUpdate()).toBe(true);
    expect(setBundleMock).toHaveBeenCalledTimes(1);
    expect(setBundleMock).toHaveBeenLastCalledWith({ id: 'bundle-next' });
    expect(storedByKey.get('deck_ota_version:public:https://alpha.example.com')).toBe('7');

    // Switching to another server origin does NOT reuse version 7 from alpha
    const resume = addListenerMock.mock.calls[0]?.[1] as (state: { isActive: boolean }) => void;
    getServerUrlMock.mockResolvedValue('https://beta.example.com');
    vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL) => {
      if (String(input) === '/app-build.json') {
        return {
          ok: true,
          json: async () => ({
            buildId: 'b1',
            buildTime: '2026-05-01T00:00:00.000Z',
            edition: 'public',
          }),
        };
      }
      return {
        ok: true,
        json: async () => ({
          version: 3,
          sha256: '3'.repeat(64),
          url: '/api/updates/bundle.zip',
          buildTime: '2026-05-02T00:00:00.000Z',
          edition: 'public',
        }),
      };
    }));
    resume({ isActive: true });
    await waitFor(() => expect(nextBundleMock).toHaveBeenCalledTimes(2));
    expect(setBundleMock).toHaveBeenCalledTimes(1);
    expect(downloadMock).toHaveBeenCalledTimes(2);
    expect(JSON.parse(storedByKey.get('deck_ota_next_owner')!).origin).toBe('https://beta.example.com');
    expect(storedByKey.get('deck_ota_version:public:https://beta.example.com')).toBeUndefined();

    // Cold launch confirms beta bundle-next -> :public:beta.example.com = '3'
    vi.resetModules();
    currentBundleMock.mockResolvedValue({ bundle: { id: 'bundle-next', version: '3' } });
    vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL) => {
      if (String(input) === '/app-build.json') {
        return {
          ok: true,
          json: async () => ({
            buildId: 'b-beta-3',
            buildTime: '2026-05-02T00:00:00.000Z',
            edition: 'public',
          }),
        };
      }
      return {
        ok: true,
        json: async () => ({
          version: 3,
          sha256: '3'.repeat(64),
          url: '/api/updates/bundle.zip',
          buildTime: '2026-05-02T00:00:00.000Z',
          edition: 'public',
        }),
      };
    }));
    const { initUpdateManager: initBetaCold } = await import('../src/update-manager.js');
    await initBetaCold();
    await waitFor(() => expect(storedByKey.get('deck_ota_version:public:https://beta.example.com')).toBe('3'));
    const resumeAfterBeta = addListenerMock.mock.calls.at(-1)?.[1] as (state: { isActive: boolean }) => void;

    // Universal 'public' shell connecting to an 'enterprise' server queues enterprise OTA via next() and confirms under :enterprise:<origin> on cold start
    getServerUrlMock.mockResolvedValue('https://ent.example.com');
    downloadMock.mockResolvedValueOnce({ id: 'bundle-ent-99' });
    vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL) => {
      if (String(input) === '/app-build.json') {
        return {
          ok: true,
          json: async () => ({
            buildId: 'b1',
            buildTime: '2026-05-01T00:00:00.000Z',
            edition: 'public',
          }),
        };
      }
      return {
        ok: true,
        json: async () => ({
          version: 99,
          sha256: '9'.repeat(64),
          url: '/api/updates/bundle.zip',
          buildTime: '2026-05-05T00:00:00.000Z',
          edition: 'enterprise',
        }),
      };
    }));
    resumeAfterBeta({ isActive: true });
    await waitFor(() => expect(nextBundleMock).toHaveBeenCalledWith({ id: 'bundle-ent-99' }));
    expect(downloadMock).toHaveBeenCalledTimes(3);
    expect(JSON.parse(storedByKey.get('deck_ota_next_owner')!).edition).toBe('enterprise');

    vi.resetModules();
    currentBundleMock.mockResolvedValue({ bundle: { id: 'bundle-ent-99', version: '99' } });
    vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL) => {
      if (String(input) === '/app-build.json') {
        return {
          ok: true,
          json: async () => ({
            buildId: 'b-ent-99',
            buildTime: '2026-05-05T00:00:00.000Z',
            edition: 'enterprise',
          }),
        };
      }
      return {
        ok: true,
        json: async () => ({
          version: 99,
          sha256: '9'.repeat(64),
          url: '/api/updates/bundle.zip',
          buildTime: '2026-05-05T00:00:00.000Z',
          edition: 'enterprise',
        }),
      };
    }));
    const { initUpdateManager: initEntCold } = await import('../src/update-manager.js');
    await initEntCold();
    await waitFor(() => expect(storedByKey.get('deck_ota_version:enterprise:https://ent.example.com')).toBe('99'));
    const resumeAfterEnt = addListenerMock.mock.calls.at(-1)?.[1] as (state: { isActive: boolean }) => void;

    // Invalid/unknown manifest edition fails closed (warns, refuses install)
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL) => {
      if (String(input) === '/app-build.json') {
        return {
          ok: true,
          json: async () => ({
            buildId: 'b1',
            buildTime: '2026-05-01T00:00:00.000Z',
            edition: 'public',
          }),
        };
      }
      return {
        ok: true,
        json: async () => ({
          version: 100,
          sha256: '1'.repeat(64),
          url: '/api/updates/bundle.zip',
          buildTime: '2026-05-06T00:00:00.000Z',
          edition: 'bogus',
        }),
      };
    }));
    resumeAfterEnt({ isActive: true });
    await waitFor(() => expect(warn).toHaveBeenCalledWith(expect.stringContaining('invalid edition')));
    expect(downloadMock).toHaveBeenCalledTimes(3);
  });

  it('isolates active OTA /app-build.json provenance, rejected versions, and mid-download server switches across alpha -> beta', async () => {
    const storedByKey = new Map<string, string>();
    preferencesGetMock.mockImplementation(async ({ key }: { key: string }) => ({
      value: storedByKey.get(key) ?? null,
    }));
    preferencesSetMock.mockImplementation(async ({ key, value }: { key: string; value: string }) => {
      storedByKey.set(key, value);
    });

    // 1. Native builtin is May 1; alpha installs May 3 OTA bundle
    (globalThis as Record<string, unknown>).__IMCODES_NATIVE_BUILD_INFO__ = {
      buildId: 'native-may1',
      buildTime: '2026-05-01T00:00:00.000Z',
      edition: 'public',
    };
    getServerUrlMock.mockResolvedValue('https://alpha.example.com');
    downloadMock.mockResolvedValueOnce({ id: 'bundle-alpha-may3' });
    vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL) => {
      if (String(input) === '/app-build.json') {
        return {
          ok: true,
          json: async () => ({
            buildId: 'native-may1',
            buildTime: '2026-05-01T00:00:00.000Z',
            edition: 'public',
          }),
        };
      }
      return {
        ok: true,
        json: async () => ({
          version: 10,
          sha256: 'a'.repeat(64),
          url: '/api/updates/alpha.zip',
          buildTime: '2026-05-03T00:00:00.000Z',
          edition: 'public',
        }),
      };
    }));

    const { initUpdateManager, applyPendingOtaUpdate } = await import('../src/update-manager.js');
    await initUpdateManager();
    await waitFor(() => expect(nextBundleMock).toHaveBeenCalledWith({ id: 'bundle-alpha-may3' }));
    expect(setBundleMock).not.toHaveBeenCalled();
    expect(downloadMock).toHaveBeenCalledTimes(1);
    expect(storedByKey.get('deck_ota_bundle_meta:bundle-alpha-may3')).toContain('https://alpha.example.com');
    expect(await applyPendingOtaUpdate()).toBe(true);
    expect(setBundleMock).toHaveBeenCalledTimes(1);

    // 2. Simulate running inside active alpha May 3 bundle (/app-build.json reflects May 3)
    const resume = addListenerMock.mock.calls[0]?.[1] as (state: { isActive: boolean }) => void;
    currentBundleMock.mockResolvedValue({
      bundle: { id: 'bundle-alpha-may3', version: '10' },
      native: '1.2',
    });

    // Same-origin anti-downgrade: staying on alpha must STILL reject an older May 2 manifest from alpha
    vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL) => {
      if (String(input) === '/app-build.json') {
        return {
          ok: true,
          json: async () => ({
            buildId: 'alpha-may3',
            buildTime: '2026-05-03T00:00:00.000Z',
            edition: 'public',
          }),
        };
      }
      return {
        ok: true,
        json: async () => ({
          version: 11,
          sha256: 'd'.repeat(64),
          url: '/api/updates/alpha-old.zip',
          buildTime: '2026-05-02T00:00:00.000Z',
          edition: 'public',
        }),
      };
    }));
    resume({ isActive: true });
    await new Promise((resolve) => setTimeout(resolve, 15));
    expect(downloadMock).toHaveBeenCalledTimes(1);

    // 3. Switch to beta (May 2, public, empty version cache): alpha's May 3 /app-build.json must NOT block beta!
    getServerUrlMock.mockResolvedValue('https://beta.example.com');
    downloadMock.mockResolvedValueOnce({ id: 'bundle-beta-may2' });
    vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL) => {
      if (String(input) === '/app-build.json') {
        return {
          ok: true,
          json: async () => ({
            buildId: 'alpha-may3',
            buildTime: '2026-05-03T00:00:00.000Z',
            edition: 'public',
          }),
        };
      }
      return {
        ok: true,
        json: async () => ({
          version: 4,
          sha256: 'b'.repeat(64),
          url: '/api/updates/beta.zip',
          buildTime: '2026-05-02T00:00:00.000Z',
          edition: 'public',
        }),
      };
    }));
    resume({ isActive: true });
    await waitFor(() => expect(nextBundleMock).toHaveBeenCalledWith({ id: 'bundle-beta-may2' }));
    expect(setBundleMock).toHaveBeenCalledTimes(1);
    expect(JSON.parse(storedByKey.get('deck_ota_next_owner')!)).toEqual({
      origin: 'https://beta.example.com',
      edition: 'public',
      versionSource: 'ci',
      version: 4,
      bundleId: 'bundle-beta-may2',
    });
    expect(storedByKey.get('deck_ota_version:public:https://beta.example.com')).toBeUndefined();
    expect(downloadMock).toHaveBeenCalledTimes(2);
    expect(downloadMock).toHaveBeenLastCalledWith({
      url: 'https://beta.example.com/api/updates/beta.zip',
      version: '4',
      checksum: 'b'.repeat(64),
    });

    // 4. Cold start with stale incompatible alpha bundle while beta is selected must poison ONLY alpha, never beta
    vi.resetModules();
    storedByKey.delete('deck_ota_version:public:https://beta.example.com');
    storedByKey.set(
      'deck_ota_bundle_meta:stale-alpha',
      JSON.stringify({ origin: 'https://alpha.example.com', edition: 'public', version: 6175 }),
    );
    (globalThis as Record<string, unknown>).__IMCODES_NATIVE_BUILD_INFO__ = {
      buildId: 'native-may10',
      buildTime: '2026-05-10T00:00:00.000Z',
      edition: 'public',
    };
    currentBundleMock.mockResolvedValue({
      bundle: { id: 'stale-alpha', version: '6175' },
      native: '1.2',
    });
    getServerUrlMock.mockResolvedValue('https://beta.example.com');
    vi.stubGlobal('fetch', vi.fn(async () => ({
      ok: true,
      json: async () => ({
        buildId: 'stale-alpha',
        buildTime: '2026-05-03T00:00:00.000Z',
        edition: 'public',
      }),
    })));
    const { initUpdateManager: initStaleAlphaOnBeta } = await import('../src/update-manager.js');
    await initStaleAlphaOnBeta();
    expect(resetBundleMock).toHaveBeenCalledWith({ toLastSuccessful: false });
    expect(storedByKey.get('deck_ota_version:public:https://alpha.example.com')).toBe('6175');
    expect(storedByKey.get('deck_ota_version:public:https://beta.example.com')).toBeUndefined();

    // 5. Legacy unknown-origin incompatible bundle safely resets without polluting beta's version cache
    vi.resetModules();
    resetBundleMock.mockClear();
    currentBundleMock.mockResolvedValue({
      bundle: { id: 'legacy-unknown-bundle', version: '900' },
      native: '1.2',
    });
    const { initUpdateManager: initLegacyUnknown } = await import('../src/update-manager.js');
    await initLegacyUnknown();
    expect(resetBundleMock).toHaveBeenCalledWith({ toLastSuccessful: false });
    expect(storedByKey.get('deck_ota_version:public:https://beta.example.com')).toBeUndefined();

    // 6. Server switches mid-download (alpha -> beta before download resolves): abort install and clean up bundle
    vi.resetModules();
    storedByKey.clear();
    currentBundleMock.mockResolvedValue({ bundle: { id: 'builtin', version: '' } });
    getServerUrlMock.mockResolvedValue('https://alpha.example.com');
    downloadMock.mockImplementationOnce(async () => {
      getServerUrlMock.mockResolvedValue('https://beta.example.com');
      return { id: 'orphaned-alpha-bundle' };
    });
    setBundleMock.mockClear();
    deleteBundleMock.mockClear();
    vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL) => {
      if (String(input) === '/app-build.json') {
        return {
          ok: true,
          json: async () => ({
            buildId: 'native-may10',
            buildTime: '2026-05-10T00:00:00.000Z',
            edition: 'public',
          }),
        };
      }
      return {
        ok: true,
        json: async () => ({
          version: 20,
          sha256: 'c'.repeat(64),
          url: '/api/updates/alpha20.zip',
          buildTime: '2026-05-11T00:00:00.000Z',
          edition: 'public',
        }),
      };
    }));
    const { initUpdateManager: initMidSwitch } = await import('../src/update-manager.js');
    await initMidSwitch();
    await waitFor(() => expect(deleteBundleMock).toHaveBeenCalledWith({ id: 'orphaned-alpha-bundle' }));
    expect(setBundleMock).not.toHaveBeenCalled();
    expect(storedByKey.get('deck_ota_version:public:https://alpha.example.com')).toBeUndefined();
    expect(storedByKey.get('deck_ota_version:public:https://beta.example.com')).toBeUndefined();

    // 7. A (v7 active) -> B (404) resets back to builtin, then B -> A (still v7) re-downloads/activates v7!
    vi.resetModules();
    storedByKey.clear();
    resetBundleMock.mockClear();
    downloadMock.mockClear();
    setBundleMock.mockClear();
    (globalThis as Record<string, unknown>).__IMCODES_NATIVE_BUILD_INFO__ = {
      buildId: 'native-may1',
      buildTime: '2026-05-01T00:00:00.000Z',
      edition: 'public',
    };
    currentBundleMock.mockResolvedValue({ bundle: { id: 'builtin', version: '' } });
    getServerUrlMock.mockResolvedValue('https://alpha.example.com');
    downloadMock.mockResolvedValueOnce({ id: 'bundle-alpha-v7' });
    vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL) => {
      if (String(input) === '/app-build.json') {
        return {
          ok: true,
          json: async () => ({
            buildId: 'native-may1',
            buildTime: '2026-05-01T00:00:00.000Z',
            edition: 'public',
          }),
        };
      }
      return {
        ok: true,
        json: async () => ({
          version: 7,
          sha256: 'e'.repeat(64),
          url: '/api/updates/alpha7.zip',
          buildTime: '2026-05-03T00:00:00.000Z',
          edition: 'public',
        }),
      };
    }));
    const { initUpdateManager: initRoundTrip, applyPendingOtaUpdate: applyRoundTrip } = await import('../src/update-manager.js');
    await initRoundTrip();
    await waitFor(() => expect(nextBundleMock).toHaveBeenCalledWith({ id: 'bundle-alpha-v7' }));
    expect(setBundleMock).not.toHaveBeenCalled();
    expect(await applyRoundTrip()).toBe(true);
    expect(storedByKey.get('deck_ota_version:public:https://alpha.example.com')).toBe('7');
    expect(setBundleMock).toHaveBeenCalledWith({ id: 'bundle-alpha-v7' });

    // Switch to B while active bundle is bundle-alpha-v7; B returns 404 -> must reset off A back to builtin
    const resumeRoundTrip = addListenerMock.mock.calls.at(-1)?.[1] as (state: { isActive: boolean }) => void;
    currentBundleMock.mockResolvedValue({ bundle: { id: 'bundle-alpha-v7', version: '7' }, native: '1.2' });
    getServerUrlMock.mockResolvedValue('https://beta.example.com');
    vi.stubGlobal('fetch', vi.fn(async () => ({ ok: false, status: 404, json: async () => ({}) })));
    resumeRoundTrip({ isActive: true });
    await waitFor(() => expect(resetBundleMock).toHaveBeenCalledWith({ toLastSuccessful: false }));

    // Switch back to A on builtin while A still serves v7 -> must re-download/activate v7 (not skip!)
    currentBundleMock.mockResolvedValue({ bundle: { id: 'builtin', version: '' } });
    getServerUrlMock.mockResolvedValue('https://alpha.example.com');
    downloadMock.mockResolvedValueOnce({ id: 'bundle-alpha-v7-reapplied' });
    vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL) => {
      if (String(input) === '/app-build.json') {
        return {
          ok: true,
          json: async () => ({
            buildId: 'native-may1',
            buildTime: '2026-05-01T00:00:00.000Z',
            edition: 'public',
          }),
        };
      }
      return {
        ok: true,
        json: async () => ({
          version: 7,
          sha256: 'e'.repeat(64),
          url: '/api/updates/alpha7.zip',
          buildTime: '2026-05-03T00:00:00.000Z',
          edition: 'public',
        }),
      };
    }));
    resumeRoundTrip({ isActive: true });
    await waitFor(() => expect(nextBundleMock).toHaveBeenCalledWith({ id: 'bundle-alpha-v7-reapplied' }));
    expect(setBundleMock).toHaveBeenCalledTimes(1);
    expect(downloadMock).toHaveBeenCalledTimes(2);
    expect(JSON.parse(storedByKey.get('deck_ota_next_owner')!).bundleId).toBe('bundle-alpha-v7-reapplied');
    expect(storedByKey.get('deck_ota_version:public:https://alpha.example.com')).toBe('');

    // Cold launch promotes bundle-alpha-v7-reapplied and confirms v7 for alpha
    vi.resetModules();
    currentBundleMock.mockResolvedValue({ bundle: { id: 'bundle-alpha-v7-reapplied', version: '7' } });
    vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL) => {
      if (String(input) === '/app-build.json') {
        return {
          ok: true,
          json: async () => ({
            buildId: 'alpha-may3-v7',
            buildTime: '2026-05-03T00:00:00.000Z',
            edition: 'public',
          }),
        };
      }
      return {
        ok: true,
        json: async () => ({
          version: 7,
          sha256: 'e'.repeat(64),
          url: '/api/updates/alpha7.zip',
          buildTime: '2026-05-03T00:00:00.000Z',
          edition: 'public',
        }),
      };
    }));
    const { initUpdateManager: initRoundTripCold } = await import('../src/update-manager.js');
    await initRoundTripCold();
    await waitFor(() => expect(storedByKey.get('deck_ota_version:public:https://alpha.example.com')).toBe('7'));

    // 8. Server switches A -> B while Preferences.set('deck_ota_bundle_meta:...') is in flight:
    //    must NOT call CapacitorUpdater.set or record A's version, and must clean up bundle-next!
    vi.resetModules();
    storedByKey.clear();
    downloadMock.mockClear();
    setBundleMock.mockClear();
    deleteBundleMock.mockClear();
    currentBundleMock.mockResolvedValue({ bundle: { id: 'builtin', version: '' } });
    getServerUrlMock.mockResolvedValue('https://alpha.example.com');
    downloadMock.mockResolvedValueOnce({ id: 'bundle-next' });
    preferencesSetMock.mockImplementation(async ({ key, value }: { key: string; value: string }) => {
      if (key === 'deck_ota_bundle_meta:bundle-next') {
        // Yield and switch selected server while provenance save is awaiting
        await Promise.resolve();
        getServerUrlMock.mockResolvedValue('https://beta.example.com');
      }
      storedByKey.set(key, value);
    });
    vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL) => {
      if (String(input) === '/app-build.json') {
        return {
          ok: true,
          json: async () => ({
            buildId: 'native-may1',
            buildTime: '2026-05-01T00:00:00.000Z',
            edition: 'public',
          }),
        };
      }
      return {
        ok: true,
        json: async () => ({
          version: 30,
          sha256: 'f'.repeat(64),
          url: '/api/updates/alpha30.zip',
          buildTime: '2026-05-05T00:00:00.000Z',
          edition: 'public',
        }),
      };
    }));
    const { initUpdateManager: initProvenanceRace } = await import('../src/update-manager.js');
    await initProvenanceRace();
    await waitFor(() => expect(deleteBundleMock).toHaveBeenCalledWith({ id: 'bundle-next' }));
    expect(setBundleMock).not.toHaveBeenCalled();
    expect(storedByKey.get('deck_ota_version:public:https://alpha.example.com')).toBeUndefined();
    expect(storedByKey.get('deck_ota_version:public:https://beta.example.com')).toBeUndefined();

    // 9. Reload-semantics test where set() AND reset() NEVER resolve (simulating WebView reload):
    //    Boot 1 (A, builtin -> downloads v7, calls set -> hangs on reload)
    //    Boot 2 (A, active bundle-A7 -> reconcile confirms v7 installed)
    //    Boot 3 (B, 404 -> clears A's installed version BEFORE calling reset -> hangs on reload)
    //    Boot 4 (back to A on builtin -> A still serves v7 -> re-downloads & re-activates v7!)
    vi.resetModules();
    storedByKey.clear();
    downloadMock.mockClear();
    setBundleMock.mockClear();
    resetBundleMock.mockClear();
    notifyAppReadyMock.mockClear();
    preferencesGetMock.mockImplementation(async ({ key }: { key: string }) => ({
      value: storedByKey.get(key) ?? null,
    }));
    preferencesSetMock.mockImplementation(async ({ key, value }: { key: string; value: string }) => {
      storedByKey.set(key, value);
    });
    (globalThis as Record<string, unknown>).__IMCODES_NATIVE_BUILD_INFO__ = {
      buildId: 'native-may1',
      buildTime: '2026-05-01T00:00:00.000Z',
      edition: 'public',
    };

    // Boot 1: A on builtin, set() never resolves
    currentBundleMock.mockResolvedValue({ bundle: { id: 'builtin', version: '' } });
    getServerUrlMock.mockResolvedValue('https://alpha.example.com');
    downloadMock.mockResolvedValueOnce({ id: 'bundle-a-reload-7' });
    setBundleMock.mockImplementationOnce(() => {
      simNextBundle = null;
      return new Promise(() => {});
    });
    vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL) => {
      if (String(input) === '/app-build.json') {
        return {
          ok: true,
          json: async () => ({
            buildId: 'native-may1',
            buildTime: '2026-05-01T00:00:00.000Z',
            edition: 'public',
          }),
        };
      }
      return {
        ok: true,
        json: async () => ({
          version: 7,
          sha256: 'e'.repeat(64),
          url: '/api/updates/alpha7.zip',
          buildTime: '2026-05-03T00:00:00.000Z',
          edition: 'public',
        }),
      };
    }));
    const { initUpdateManager: boot1, applyPendingOtaUpdate: applyBoot1 } = await import('../src/update-manager.js');
    await boot1();
    await waitFor(() => expect(nextBundleMock).toHaveBeenCalledWith({ id: 'bundle-a-reload-7' }));
    expect(setBundleMock).not.toHaveBeenCalled();
    void applyBoot1();
    await waitFor(() => expect(setBundleMock).toHaveBeenCalledWith({ id: 'bundle-a-reload-7' }));
    // Because set() never resolved, installed version was NOT marked yet before reload; provenance IS stored!
    expect(storedByKey.get('deck_ota_bundle_meta:bundle-a-reload-7')).toContain('https://alpha.example.com');

    // Boot 2: New WebView boots on bundle-a-reload-7 on A -> reconcile confirms v7 installed
    vi.resetModules();
    currentBundleMock.mockResolvedValue({ bundle: { id: 'bundle-a-reload-7', version: '7' }, native: '1.2' });
    vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL) => {
      if (String(input) === '/app-build.json') {
        return {
          ok: true,
          json: async () => ({
            buildId: 'alpha-7',
            buildTime: '2026-05-03T00:00:00.000Z',
            edition: 'public',
          }),
        };
      }
      return {
        ok: true,
        json: async () => ({
          version: 7,
          sha256: 'e'.repeat(64),
          url: '/api/updates/alpha7.zip',
          buildTime: '2026-05-03T00:00:00.000Z',
          edition: 'public',
        }),
      };
    }));
    const { initUpdateManager: boot2 } = await import('../src/update-manager.js');
    await boot2();
    expect(storedByKey.get('deck_ota_version:public:https://alpha.example.com')).toBe('7');
    await new Promise((resolve) => setTimeout(resolve, 15));
    expect(downloadMock).toHaveBeenCalledTimes(1);

    // Boot 3 (switch to B on resume where B returns 404, reset() NEVER resolves!)
    const resumeBoot2 = addListenerMock.mock.calls.at(-1)?.[1] as (state: { isActive: boolean }) => void;
    getServerUrlMock.mockResolvedValue('https://beta.example.com');
    resetBundleMock.mockImplementationOnce(() => {
      simNextBundle = null;
      return new Promise(() => {});
    });
    vi.stubGlobal('fetch', vi.fn(async () => ({ ok: false, status: 404, json: async () => ({}) })));
    resumeBoot2({ isActive: true });
    await waitFor(() => expect(resetBundleMock).toHaveBeenCalledWith({ toLastSuccessful: false }));
    expect(storedByKey.get('deck_ota_version:public:https://alpha.example.com')).toBe('');

    // Boot 4: New WebView reloads onto builtin, user returns to A -> v7 re-downloads, stages, & applyPendingOtaUpdate calls set()!
    vi.resetModules();
    currentBundleMock.mockResolvedValue({ bundle: { id: 'builtin', version: '' } });
    getServerUrlMock.mockResolvedValue('https://alpha.example.com');
    downloadMock.mockResolvedValueOnce({ id: 'bundle-a-reload-7-again' });
    setBundleMock.mockImplementationOnce(() => {
      simNextBundle = null;
      return new Promise(() => {});
    });
    vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL) => {
      if (String(input) === '/app-build.json') {
        return {
          ok: true,
          json: async () => ({
            buildId: 'native-may1',
            buildTime: '2026-05-01T00:00:00.000Z',
            edition: 'public',
          }),
        };
      }
      return {
        ok: true,
        json: async () => ({
          version: 7,
          sha256: 'e'.repeat(64),
          url: '/api/updates/alpha7.zip',
          buildTime: '2026-05-03T00:00:00.000Z',
          edition: 'public',
        }),
      };
    }));
    const { initUpdateManager: boot4, applyPendingOtaUpdate: applyBoot4 } = await import('../src/update-manager.js');
    await boot4();
    await waitFor(() => expect(nextBundleMock).toHaveBeenCalledWith({ id: 'bundle-a-reload-7-again' }));
    void applyBoot4();
    await waitFor(() => expect(setBundleMock).toHaveBeenCalledWith({ id: 'bundle-a-reload-7-again' }));
    expect(downloadMock).toHaveBeenCalledTimes(2);

    // 10. Stale rollback race: B gets 404, enters delayed current(), user switches back to A while current() is awaiting:
    //     B's stale check MUST NOT reset A's active bundle!
    vi.resetModules();
    storedByKey.clear();
    resetBundleMock.mockClear();
    downloadMock.mockClear();
    setBundleMock.mockClear();
    storedByKey.set(
      'deck_ota_bundle_meta:bundle-a-active',
      JSON.stringify({ origin: 'https://alpha.example.com', edition: 'public', version: 7 }),
    );
    let resolveDelayedCurrent!: (val: { bundle: { id: string; version: string } }) => void;
    currentBundleMock.mockImplementation(async () => ({ bundle: { id: 'bundle-a-active', version: '7' } }));
    getServerUrlMock.mockResolvedValue('https://alpha.example.com');
    vi.stubGlobal('fetch', vi.fn(async () => ({
      ok: true,
      json: async () => ({
        version: 7,
        sha256: 'alpha-7',
        url: '/api/updates/alpha7.zip',
        buildTime: '2026-05-03T00:00:00.000Z',
        edition: 'public',
      }),
    })));
    const { initUpdateManager: initStaleRace } = await import('../src/update-manager.js');
    await initStaleRace();
    await new Promise((resolve) => setTimeout(resolve, 15));

    const resumeStaleRace = addListenerMock.mock.calls.at(-1)?.[1] as (state: { isActive: boolean }) => void;
    currentBundleMock.mockImplementationOnce(
      () => new Promise((resolve) => {
        resolveDelayedCurrent = resolve;
      }),
    );
    getServerUrlMock.mockResolvedValue('https://beta.example.com');
    vi.stubGlobal('fetch', vi.fn(async () => ({ ok: false, status: 404, json: async () => ({}) })));
    resumeStaleRace({ isActive: true });
    await waitFor(() => expect(typeof resolveDelayedCurrent).toBe('function'));

    // User switches BACK to A while B's rollback check is awaiting CapacitorUpdater.current()!
    getServerUrlMock.mockResolvedValue('https://alpha.example.com');
    resolveDelayedCurrent({ bundle: { id: 'bundle-a-active', version: '7' } });
    await new Promise((resolve) => setTimeout(resolve, 25));

    expect(resetBundleMock).not.toHaveBeenCalled();
    expect(storedByKey.get('deck_ota_version:public:https://alpha.example.com')).toBe('7');

    // 11. Legacy client upgrade without stored provenance (active A v7 has NO bundle_meta) -> switch to B (legacy manifest omitting edition, v6):
    //     reconcile must NOT write '7' into B's deck_ota_version key, and B's v6 (> builtin May 1) MUST download & activate cleanly!
    vi.resetModules();
    storedByKey.clear();
    downloadMock.mockClear();
    setBundleMock.mockClear();
    resetBundleMock.mockClear();
    notifyAppReadyMock.mockClear();
    (globalThis as Record<string, unknown>).__IMCODES_NATIVE_BUILD_INFO__ = {
      buildId: 'native-may1',
      buildTime: '2026-05-01T00:00:00.000Z',
    };
    currentBundleMock.mockResolvedValue({
      bundle: { id: 'legacy-unprovenanced-alpha-v7', version: '7' },
      native: '1.2',
    });
    getServerUrlMock.mockResolvedValue('https://beta.example.com');
    downloadMock.mockResolvedValueOnce({ id: 'bundle-beta-v6' });
    vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL) => {
      if (String(input) === '/app-build.json') {
        return {
          ok: true,
          json: async () => ({
            buildId: 'alpha-v7',
            buildTime: '2026-05-03T00:00:00.000Z',
          }),
        };
      }
      return {
        ok: true,
        json: async () => ({
          version: 6,
          sha256: '6'.repeat(64),
          url: '/api/updates/beta6.zip',
          buildTime: '2026-05-02T00:00:00.000Z',
        }),
      };
    }));
    const { initUpdateManager: initUnprovenanced, applyPendingOtaUpdate: applyUnprovenanced } = await import('../src/update-manager.js');
    await initUnprovenanced();
    await waitFor(() => expect(nextBundleMock).toHaveBeenCalledWith({ id: 'bundle-beta-v6' }));
    expect(setBundleMock).not.toHaveBeenCalled();
    expect(downloadMock).toHaveBeenCalledWith({
      url: 'https://beta.example.com/api/updates/beta6.zip',
      version: '6',
      checksum: '6'.repeat(64),
    });
    expect(await applyUnprovenanced()).toBe(true);
    expect(storedByKey.get('deck_ota_version:public:https://beta.example.com')).toBe('6');
    expect(setBundleMock).toHaveBeenCalledWith({ id: 'bundle-beta-v6' });
  });

  it('shows AdminPage Enable/Approve button for disabled users as well as pending users', async () => {
    fetchAdminUsersMock.mockResolvedValue([
      { id: 'u-pending', username: 'alice', displayName: 'Alice', isAdmin: false, status: 'pending', createdAt: 1700000000000 },
      { id: 'u-disabled', username: 'bob', displayName: 'Bob', isAdmin: false, status: 'disabled', createdAt: 1700000000000 },
      { id: 'u-active', username: 'carol', displayName: 'Carol', isAdmin: false, status: 'active', createdAt: 1700000000000 },
    ]);
    fetchAdminSettingsMock.mockResolvedValue({ registration_enabled: 'true', require_approval: 'true' });
    approveUserMock.mockResolvedValue(undefined);

    const { AdminPage } = await import('../src/pages/AdminPage.js');
    render(h(AdminPage, { onBack: () => {} }));

    await screen.findByText('alice');
    // Both pending (alice) and disabled (bob) should have the Approve/Enable button; active (carol) should not.
    const approveButtons = screen.getAllByText('admin.approve');
    expect(approveButtons).toHaveLength(2);

    fireEvent.click(approveButtons[1]);
    await waitFor(() => expect(approveUserMock).toHaveBeenCalledWith('u-disabled'));
    expect(screen.getAllByText('admin.approve')).toHaveLength(1);
  });

  it('exposes optional useSyncedProTheme extension contract while keeping public noop disabled', async () => {
    const { enterprisePlugin: noopPlugin } = await import('../src/enterprise/noop.js');
    expect(noopPlugin).toEqual({ enabled: false });
    expect(noopPlugin.useSyncedProTheme).toBeUndefined();

    type ContractPlugin = import('../src/enterprise/contract.js').EnterpriseWebPlugin;
    type SyncParams = import('../src/enterprise/contract.js').EnterpriseProThemeSyncParams;

    const useSyncedProTheme = vi.fn((params: SyncParams) => Boolean(params.userId) && !params.hasNativeProPlugin);
    const plugin: ContractPlugin = {
      enabled: true,
      useSyncedProTheme,
    };

    expect(plugin.useSyncedProTheme?.({
      userId: 'user-1',
      baseUrl: 'https://im.codes',
      nativeProUnlocked: false,
      nativeProVerified: false,
      hasNativeProPlugin: false,
    })).toBe(true);
    expect(useSyncedProTheme).toHaveBeenCalledWith({
      userId: 'user-1',
      baseUrl: 'https://im.codes',
      nativeProUnlocked: false,
      nativeProVerified: false,
      hasNativeProPlugin: false,
    });
  });

  it('keeps public noop disabled with no LoginAuthExtension or AccountSecurityExtension', async () => {
    const { enterprisePlugin: noopPlugin } = await import('../src/enterprise/noop.js');
    expect(noopPlugin).toEqual({ enabled: false });
    expect(noopPlugin.LoginAuthExtension).toBeUndefined();
    expect(noopPlugin.AccountSecurityExtension).toBeUndefined();
  });
});
