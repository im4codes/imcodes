/**
 * @vitest-environment jsdom
 */
import { h } from 'preact';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/preact';

const i18nState = vi.hoisted(() => ({
  language: 'zh-CN',
}));

vi.mock('react-i18next', () => ({
  useTranslation: () => ({
    t: (key: string) => key,
    i18n: {
      get language() {
        return i18nState.language;
      },
      get resolvedLanguage() {
        return i18nState.language;
      },
    },
  }),
}));

const preferenceState = vi.hoisted(() => ({
  store: new Map<string, string>(),
}));

vi.mock('@capacitor/preferences', () => ({
  Preferences: {
    get: vi.fn(async ({ key }: { key: string }) => ({ value: preferenceState.store.get(key) ?? null })),
    set: vi.fn(async ({ key, value }: { key: string; value: string }) => {
      preferenceState.store.set(key, value);
    }),
    remove: vi.fn(async ({ key }: { key: string }) => {
      preferenceState.store.delete(key);
    }),
  },
}));

vi.mock('../../src/util/clipboard.js', () => ({
  readFromClipboard: vi.fn(async () => ({ ok: false, reason: 'empty' })),
}));

import { ServerSetupPage } from '../../src/pages/ServerSetupPage.js';
import { DEFAULT_SERVER_URL, addServerToList } from '../../src/native.js';

function stubNativeCapacitor(plugins?: Record<string, unknown>): void {
  const cap: Record<string, unknown> = {
    getPlatform: () => 'ios',
    ...(plugins ? { Plugins: plugins } : {}),
  };
  Object.defineProperty(cap, 'isNativePlatform', {
    configurable: true,
    enumerable: true,
    get: () => () => true,
    // Ignore lazy @capacitor/core global.js CJS fallback overwriting isNativePlatform to web in jsdom.
    set: () => {},
  });
  vi.stubGlobal('Capacitor', cap);
}

describe('ServerSetupPage locale-default servers', () => {
  beforeEach(() => {
    preferenceState.store.clear();
    localStorage.clear();
    i18nState.language = 'zh-CN';
    stubNativeCapacitor();
    vi.stubGlobal('__LOCALE_DEFAULT_SERVERS__', [
      { url: 'https://cn.example.com', locales: ['zh'], label: 'China Relay' },
    ]);
  });

  afterEach(() => {
    cleanup();
    vi.unstubAllGlobals();
  });

  it('shows matching compile-time default server without remove button in zh-CN and hides it in en', async () => {
    await addServerToList('https://custom.example.com');
    const { rerender } = render(<ServerSetupPage onConnect={vi.fn()} />);

    await waitFor(() => expect(screen.getByText('https://cn.example.com')).toBeTruthy());
    expect(screen.getByText(DEFAULT_SERVER_URL)).toBeTruthy();
    expect(screen.getByText('China Relay')).toBeTruthy();
    expect(screen.getByText('https://custom.example.com')).toBeTruthy();

    // Only custom.example.com has a remove button; DEFAULT_SERVER_URL and cn.example.com do not.
    const removeButtons = screen.getAllByRole('button', { name: 'Remove' });
    expect(removeButtons).toHaveLength(1);

    // Switch language to English and re-render: cn.example.com disappears immediately.
    i18nState.language = 'en';
    rerender(<ServerSetupPage onConnect={vi.fn()} />);

    await waitFor(() => expect(screen.queryByText('https://cn.example.com')).toBeNull());
    expect(screen.getByText(DEFAULT_SERVER_URL)).toBeTruthy();
    expect(screen.getByText('https://custom.example.com')).toBeTruthy();

    // Removing custom server works cleanly.
    fireEvent.click(screen.getByRole('button', { name: 'Remove' }));
    await waitFor(() => expect(screen.queryByText('https://custom.example.com')).toBeNull());
  });

  it('integrates optional native Pro server quota, paywall unlock, and synced servers while never blocking saved or default servers', async () => {
    await addServerToList('https://saved.example.com');
    const canAddCustomServer = vi.fn(async () => ({ allowed: false, reason: 'server_limit' }));
    const openPaywall = vi.fn(async () => ({ unlocked: false }));
    const syncCustomServers = vi.fn(async () => undefined);
    const getSyncedCustomServers = vi.fn(async () => ({
      urls: ['https://synced.example.com/', 'http://invalid.example.com'],
    }));
    stubNativeCapacitor({
      ImcodesPro: {
        canAddCustomServer,
        openPaywall,
        syncCustomServers,
        getSyncedCustomServers,
      },
    });
    const fetchMock = vi.fn(async () => ({ ok: true }));
    vi.stubGlobal('fetch', fetchMock);

    const onConnect = vi.fn();
    render(<ServerSetupPage onConnect={onConnect} />);

    // Synced valid custom URL merges into the server list; invalid URL is ignored.
    await waitFor(() => expect(screen.getByText('https://synced.example.com')).toBeTruthy());
    expect(screen.queryByText('http://invalid.example.com')).toBeNull();

    // Existing saved custom server and official default server can ALWAYS connect without gating.
    fireEvent.click(screen.getByText('https://saved.example.com'));
    await waitFor(() => expect(onConnect).toHaveBeenCalledWith('https://saved.example.com'));
    fireEvent.click(screen.getByText(DEFAULT_SERVER_URL));
    await waitFor(() => expect(onConnect).toHaveBeenCalledWith(DEFAULT_SERVER_URL));
    expect(canAddCustomServer).not.toHaveBeenCalled();

    // Adding a NEW custom server checks quota and aborts when paywall is dismissed without unlock.
    fireEvent.click(screen.getByRole('button', { name: 'serverSetup.addServer' }));
    fireEvent.input(screen.getByPlaceholderText('serverSetup.placeholder'), {
      target: { value: 'https://brand-new.example.com' },
    });
    fireEvent.click(screen.getByRole('button', { name: 'serverSetup.connect' }));

    await waitFor(() => {
      expect(canAddCustomServer).toHaveBeenCalledWith({ count: 2 });
      expect(openPaywall).toHaveBeenCalledWith({ reason: 'server_limit' });
    });
    expect(onConnect).toHaveBeenCalledTimes(2);
    expect(screen.queryByText('https://brand-new.example.com')).toBeNull();

    // Unlocking via paywall allows adding & connecting, then syncs custom server URLs.
    openPaywall.mockResolvedValueOnce({ unlocked: true });
    fireEvent.click(screen.getByRole('button', { name: 'serverSetup.connect' }));
    await waitFor(() => {
      expect(onConnect).toHaveBeenCalledWith('https://brand-new.example.com');
    });
    expect(syncCustomServers).toHaveBeenCalled();

    // Removing a custom server syncs updated custom URLs.
    const removeButtons = screen.getAllByRole('button', { name: 'Remove' });
    fireEvent.click(removeButtons[0]!);
    await waitFor(() => expect(syncCustomServers.mock.calls.length).toBeGreaterThanOrEqual(2));
  });

  it('allows adding custom servers without restriction when ImcodesPro is absent', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => ({ ok: true })));
    const onConnect = vi.fn();
    render(<ServerSetupPage onConnect={onConnect} />);

    await waitFor(() => expect(screen.getByText(DEFAULT_SERVER_URL)).toBeTruthy());
    fireEvent.click(screen.getByRole('button', { name: 'serverSetup.addServer' }));
    fireEvent.input(screen.getByPlaceholderText('serverSetup.placeholder'), {
      target: { value: 'https://oss-custom.example.com' },
    });
    fireEvent.click(screen.getByRole('button', { name: 'serverSetup.connect' }));

    await waitFor(() => expect(onConnect).toHaveBeenCalledWith('https://oss-custom.example.com'));
  });

  it('does not resurrect deleted servers when two removes overlap and skips ImcodesPro when not native', async () => {
    const { Preferences } = await import('@capacitor/preferences');
    const canAddCustomServer = vi.fn(async () => ({ allowed: false, reason: 'server_limit' }));
    await addServerToList('https://first.example.com');
    await addServerToList('https://second.example.com');

    vi.stubGlobal('fetch', vi.fn(async () => ({ ok: true })));

    let resolveFirstSet!: () => void;
    let resolveSecondSet!: () => void;
    let setCount = 0;
    const setSpy = vi.mocked(Preferences.set).mockImplementation(async ({ key, value }) => {
      setCount += 1;
      if (setCount === 1) {
        await new Promise<void>((r) => {
          resolveFirstSet = r;
        });
      } else if (setCount === 2) {
        await new Promise<void>((r) => {
          resolveSecondSet = r;
        });
      }
      preferenceState.store.set(key, value);
    });

    try {
      const onConnect = vi.fn();
      const view = render(<ServerSetupPage onConnect={onConnect} />);

      await waitFor(() => expect(screen.getByText('https://first.example.com')).toBeTruthy());
      const removeButtons = screen.getAllByRole('button', { name: 'Remove' });
      fireEvent.click(removeButtons[0]!);
      fireEvent.click(removeButtons[1]!);

      await waitFor(() => expect(setCount).toBe(2));
      resolveSecondSet();
      resolveFirstSet();

      await waitFor(() => {
        expect(screen.queryByText('https://first.example.com')).toBeNull();
        expect(screen.queryByText('https://second.example.com')).toBeNull();
      });
      view.unmount();
    } finally {
      setSpy.mockRestore();
    }

    // Adding a custom server ignores ImcodesPro when isNativePlatform() is absent.
    vi.stubGlobal('Capacitor', {
      Plugins: { ImcodesPro: { canAddCustomServer } },
    });
    const onConnectOss = vi.fn();
    render(<ServerSetupPage onConnect={onConnectOss} />);
    await waitFor(() => expect(screen.getByText(DEFAULT_SERVER_URL)).toBeTruthy());
    fireEvent.click(screen.getByRole('button', { name: 'serverSetup.addServer' }));
    fireEvent.input(screen.getByPlaceholderText('serverSetup.placeholder'), {
      target: { value: 'https://third.example.com' },
    });
    fireEvent.click(screen.getByRole('button', { name: 'serverSetup.connect' }));
    await waitFor(() => expect(onConnectOss).toHaveBeenCalledWith('https://third.example.com'));
    expect(canAddCustomServer).not.toHaveBeenCalled();
  });

  it('does not block base server list behind slow synced custom server fetch and cancels stale add on Cancel or existing server click', async () => {
    let resolveSynced!: (v: { urls: string[] }) => void;
    let resolvePaywall!: (v: { unlocked: boolean }) => void;

    stubNativeCapacitor({
      ImcodesPro: {
        getSyncedCustomServers: vi.fn(
          () =>
            new Promise<{ urls: string[] }>((r) => {
              resolveSynced = r;
            }),
        ),
        canAddCustomServer: vi.fn(async ({ count }: { count: number }) => ({
          allowed: count < 1,
          reason: count >= 1 ? 'server_limit' : undefined,
        })),
        openPaywall: vi.fn(
          () =>
            new Promise<{ unlocked: boolean }>((r) => {
              resolvePaywall = r;
            }),
        ),
        syncCustomServers: vi.fn(async () => undefined),
      },
    });
    vi.stubGlobal('fetch', vi.fn(async () => ({ ok: true })));

    await addServerToList('https://saved-a.example.com');
    const onConnect = vi.fn();
    render(<ServerSetupPage onConnect={onConnect} />);

    // Saved and default servers render immediately even while getSyncedCustomServers is still pending.
    await waitFor(() => expect(screen.getByText('https://saved-a.example.com')).toBeTruthy());
    expect(screen.getByText(DEFAULT_SERVER_URL)).toBeTruthy();

    // Start adding a second custom server while paywall is pending, then press Cancel before paywall resolves.
    fireEvent.click(screen.getByRole('button', { name: 'serverSetup.addServer' }));
    fireEvent.input(screen.getByPlaceholderText('serverSetup.placeholder'), {
      target: { value: 'https://blocked-new.example.com' },
    });
    fireEvent.click(screen.getByRole('button', { name: 'serverSetup.connect' }));
    await waitFor(() => expect(resolvePaywall).toBeTypeOf('function'));

    fireEvent.click(screen.getByRole('button', { name: 'common.cancel' }));
    resolvePaywall({ unlocked: true });
    await Promise.resolve();
    expect(onConnect).not.toHaveBeenCalledWith('https://blocked-new.example.com');

    // Selecting an existing saved server also supersedes a pending paywall add request.
    let resolveSecondPaywall!: (v: { unlocked: boolean }) => void;
    vi.mocked((globalThis as any).Capacitor.Plugins.ImcodesPro.openPaywall).mockImplementationOnce(
      () =>
        new Promise<{ unlocked: boolean }>((r) => {
          resolveSecondPaywall = r;
        }),
    );
    fireEvent.click(screen.getByRole('button', { name: 'serverSetup.addServer' }));
    fireEvent.input(screen.getByPlaceholderText('serverSetup.placeholder'), {
      target: { value: 'https://blocked-second.example.com' },
    });
    fireEvent.click(screen.getByRole('button', { name: 'serverSetup.connect' }));
    await waitFor(() => expect(resolveSecondPaywall).toBeTypeOf('function'));

    fireEvent.click(screen.getByText('https://saved-a.example.com'));
    await waitFor(() => expect(onConnect).toHaveBeenCalledWith('https://saved-a.example.com'));

    resolveSecondPaywall({ unlocked: true });
    resolveSynced?.({ urls: ['https://late-sync.example.com'] });
    await Promise.resolve();
    expect(onConnect).not.toHaveBeenCalledWith('https://blocked-second.example.com');
  });

  it('does not resurrect a locally removed server when an older in-flight native cloud snapshot resolves afterward', async () => {
    let resolveSynced!: (v: { urls: string[] }) => void;
    const syncCustomServers = vi.fn(async () => undefined);
    stubNativeCapacitor({
      ImcodesPro: {
        getSyncedCustomServers: vi.fn(
          () =>
            new Promise<{ urls: string[] }>((r) => {
              resolveSynced = r;
            }),
        ),
        syncCustomServers,
      },
    });

    await addServerToList('https://removed-a.example.com');
    render(<ServerSetupPage onConnect={vi.fn()} />);

    await waitFor(() => expect(screen.getByText('https://removed-a.example.com')).toBeTruthy());
    await waitFor(() => expect(resolveSynced).toBeTypeOf('function'));

    fireEvent.click(screen.getByRole('button', { name: 'Remove' }));

    await waitFor(() => {
      expect(screen.queryByText('https://removed-a.example.com')).toBeNull();
      expect(syncCustomServers).toHaveBeenCalledTimes(1);
    });
    expect(syncCustomServers).toHaveBeenLastCalledWith({ urls: [] });

    // Resolve the stale in-flight cloud snapshot that still includes the removed URL.
    resolveSynced({ urls: ['https://removed-a.example.com'] });
    await new Promise((r) => setTimeout(r, 20));

    expect(screen.queryByText('https://removed-a.example.com')).toBeNull();
    const { getServerList } = await import('../../src/native.js');
    expect(await getServerList('zh-CN')).not.toContain('https://removed-a.example.com');
    for (const [arg] of syncCustomServers.mock.calls as Array<[{ urls: string[] }]>) {
      expect(arg.urls).not.toContain('https://removed-a.example.com');
    }
  });

  it('serializes in-flight inbound add read-modify-write before local remove so Preferences never resurrects removed A', async () => {
    const { Preferences } = await import('@capacitor/preferences');
    const syncCustomServers = vi.fn(async () => undefined);
    stubNativeCapacitor({
      ImcodesPro: {
        getSyncedCustomServers: vi.fn(async () => ({
          urls: ['https://cloud-b.example.com'],
        })),
        syncCustomServers,
      },
    });

    await addServerToList('https://saved-a.example.com');

    // Hold Preferences.get on the 3rd read call (first read inside addServerToList(cloud-b)),
    // while mount's initial getServerList consumes calls 1..2.
    let releaseDeferredAddRead!: () => void;
    let deferredAddEntered = false;
    let getCallIndex = 0;
    const origGet = vi.mocked(Preferences.get).getMockImplementation()!;
    const getSpy = vi.mocked(Preferences.get).mockImplementation(async (opts: { key: string }) => {
      getCallIndex += 1;
      if (getCallIndex === 3 && opts.key === 'deck_server_list') {
        const snapshot = { value: preferenceState.store.get(opts.key) ?? null };
        deferredAddEntered = true;
        await new Promise<void>((r) => {
          releaseDeferredAddRead = r;
        });
        return snapshot;
      }
      return origGet(opts);
    });

    try {
      render(<ServerSetupPage onConnect={vi.fn()} />);

      await waitFor(() => expect(screen.getByText('https://saved-a.example.com')).toBeTruthy());
      await waitFor(() => expect(deferredAddEntered).toBe(true));

      // User removes saved-a while cloud-b's read inside addServerToList is suspended.
      fireEvent.click(screen.getByRole('button', { name: 'Remove' }));
      await new Promise((r) => setTimeout(r, 20));

      // Release suspended Preferences.get (carrying stale snapshot containing saved-a).
      releaseDeferredAddRead();

      await waitFor(() => {
        expect(screen.queryByText('https://saved-a.example.com')).toBeNull();
        expect(screen.getByText('https://cloud-b.example.com')).toBeTruthy();
        expect(syncCustomServers).toHaveBeenCalled();
      });

      const { getServerList } = await import('../../src/native.js');
      const finalPersisted = await getServerList('zh-CN');
      expect(finalPersisted).not.toContain('https://saved-a.example.com');
      expect(finalPersisted).toContain('https://cloud-b.example.com');
      expect(JSON.parse(preferenceState.store.get('deck_server_list') ?? '[]')).not.toContain(
        'https://saved-a.example.com',
      );
      expect(JSON.parse(preferenceState.store.get('deck_server_list') ?? '[]')).toContain(
        'https://cloud-b.example.com',
      );
      expect(syncCustomServers).toHaveBeenLastCalledWith({
        urls: ['https://cloud-b.example.com'],
      });
    } finally {
      getSpy.mockRestore();
    }
  });

  it('exempts all compiled locale default servers from custom count and pro sync across zh->en switch and uppercase/trailing-slash manual entry', async () => {
    vi.stubGlobal('__LOCALE_DEFAULT_SERVERS__', [
      { url: 'https://cn.example.test', locales: ['zh'], label: 'CN Placeholder' },
    ]);
    const canAddCustomServer = vi.fn(async ({ count }: { count: number }) => ({
      allowed: count < 1,
      reason: count >= 1 ? 'server_limit' : undefined,
    }));
    const openPaywall = vi.fn(async () => ({ unlocked: false }));
    const syncCustomServers = vi.fn(async () => undefined);
    stubNativeCapacitor({
      ImcodesPro: {
        canAddCustomServer,
        openPaywall,
        syncCustomServers,
      },
    });
    vi.stubGlobal('fetch', vi.fn(async () => ({ ok: true })));

    const onConnect = vi.fn();
    const { rerender } = render(<ServerSetupPage onConnect={onConnect} />);

    // 1. In zh-CN with DEFAULT_SERVER_URL + https://cn.example.test, adding the 1st real custom server sees count === 0.
    await waitFor(() => expect(screen.getByText('https://cn.example.test')).toBeTruthy());
    fireEvent.click(screen.getByRole('button', { name: 'serverSetup.addServer' }));
    fireEvent.input(screen.getByPlaceholderText('serverSetup.placeholder'), {
      target: { value: 'https://custom-one.example.test' },
    });
    fireEvent.click(screen.getByRole('button', { name: 'serverSetup.connect' }));
    await waitFor(() => expect(onConnect).toHaveBeenCalledWith('https://custom-one.example.test'));
    expect(canAddCustomServer).toHaveBeenCalledWith({ count: 0 });
    expect(openPaywall).not.toHaveBeenCalled();

    // 2. Connect to https://cn.example.test while in zh-CN (persisting it into deck_server_list), then remove custom-one and switch to en.
    fireEvent.click(screen.getByText('https://cn.example.test'));
    await waitFor(() => expect(onConnect).toHaveBeenCalledWith('https://cn.example.test'));
    fireEvent.click(screen.getByRole('button', { name: 'Remove' }));
    await waitFor(() => expect(screen.queryByText('https://custom-one.example.test')).toBeNull());

    canAddCustomServer.mockClear();
    syncCustomServers.mockClear();
    i18nState.language = 'en';
    rerender(<ServerSetupPage onConnect={onConnect} />);
    await waitFor(() => expect(screen.getByText('https://cn.example.test')).toBeTruthy());

    // 3. In en with persisted https://cn.example.test in list, adding a 1st real custom server still sees count === 0 and sync excludes built-ins.
    fireEvent.click(screen.getByRole('button', { name: 'serverSetup.addServer' }));
    fireEvent.input(screen.getByPlaceholderText('serverSetup.placeholder'), {
      target: { value: 'https://custom-two.example.test' },
    });
    fireEvent.click(screen.getByRole('button', { name: 'serverSetup.connect' }));
    await waitFor(() => expect(onConnect).toHaveBeenCalledWith('https://custom-two.example.test'));
    expect(canAddCustomServer).toHaveBeenCalledWith({ count: 0 });
    expect(openPaywall).not.toHaveBeenCalled();
    await waitFor(() => expect(syncCustomServers).toHaveBeenLastCalledWith({ urls: ['https://custom-two.example.test'] }));

    // 4. In en, manually entering https://CN.EXAMPLE.TEST/ (uppercase + trailing slash) never triggers checkCanAddCustomServer / paywall.
    canAddCustomServer.mockClear();
    fireEvent.click(screen.getByRole('button', { name: 'serverSetup.addServer' }));
    fireEvent.input(screen.getByPlaceholderText('serverSetup.placeholder'), {
      target: { value: 'https://CN.EXAMPLE.TEST/' },
    });
    fireEvent.click(screen.getByRole('button', { name: 'serverSetup.connect' }));
    await waitFor(() => expect(onConnect).toHaveBeenCalledTimes(4));
    expect(canAddCustomServer).not.toHaveBeenCalled();
    expect(openPaywall).not.toHaveBeenCalled();
    await waitFor(() => expect(syncCustomServers).toHaveBeenLastCalledWith({ urls: ['https://custom-two.example.test'] }));
  });

  it('exempts IPv6 loopback HTTP compiled locale default servers ([::1]) from custom count, paywall, and pro sync', async () => {
    const { parseLocaleDefaultServers } = await import('../../../shared/locale-default-servers.js');
    const parsedRules = parseLocaleDefaultServers(JSON.stringify([
      { url: 'http://[::1]:8765', locales: ['zh'], label: 'IPv6 Dev Relay' },
    ]));
    vi.stubGlobal('__LOCALE_DEFAULT_SERVERS__', parsedRules);

    const canAddCustomServer = vi.fn(async ({ count }: { count: number }) => ({
      allowed: count < 1,
      reason: count >= 1 ? 'server_limit' : undefined,
    }));
    const openPaywall = vi.fn(async () => ({ unlocked: false }));
    const syncCustomServers = vi.fn(async () => undefined);
    stubNativeCapacitor({
      ImcodesPro: {
        canAddCustomServer,
        openPaywall,
        syncCustomServers,
      },
    });
    vi.stubGlobal('fetch', vi.fn(async () => ({ ok: true })));

    const onConnect = vi.fn();
    const { rerender } = render(<ServerSetupPage onConnect={onConnect} />);

    // In zh-CN, IPv6 loopback built-in shows dynamically and does not count against custom quota.
    await waitFor(() => expect(screen.getByText('http://[::1]:8765')).toBeTruthy());
    fireEvent.click(screen.getByText('http://[::1]:8765'));
    await waitFor(() => expect(onConnect).toHaveBeenCalledWith('http://[::1]:8765'));
    expect(canAddCustomServer).not.toHaveBeenCalled();

    // Switch to en with visited http://[::1]:8765 in persisted list: adding 1st custom server sees count === 0,
    // and manually entering http://[::1]:8765/ skips quota/paywall and syncs only custom servers.
    i18nState.language = 'en';
    rerender(<ServerSetupPage onConnect={onConnect} />);
    await waitFor(() => expect(screen.getByText('http://[::1]:8765')).toBeTruthy());

    fireEvent.click(screen.getByRole('button', { name: 'serverSetup.addServer' }));
    fireEvent.input(screen.getByPlaceholderText('serverSetup.placeholder'), {
      target: { value: 'https://real-custom.example.test' },
    });
    fireEvent.click(screen.getByRole('button', { name: 'serverSetup.connect' }));
    await waitFor(() => expect(onConnect).toHaveBeenCalledWith('https://real-custom.example.test'));
    expect(canAddCustomServer).toHaveBeenCalledWith({ count: 0 });
    expect(openPaywall).not.toHaveBeenCalled();
    await waitFor(() => expect(syncCustomServers).toHaveBeenLastCalledWith({ urls: ['https://real-custom.example.test'] }));

    canAddCustomServer.mockClear();
    fireEvent.click(screen.getByRole('button', { name: 'serverSetup.addServer' }));
    fireEvent.input(screen.getByPlaceholderText('serverSetup.placeholder'), {
      target: { value: 'http://[::1]:8765/' },
    });
    fireEvent.click(screen.getByRole('button', { name: 'serverSetup.connect' }));
    await waitFor(() => expect(onConnect).toHaveBeenCalledTimes(3));
    expect(canAddCustomServer).not.toHaveBeenCalled();
    expect(openPaywall).not.toHaveBeenCalled();
    expect(screen.queryByText('serverSetup.httpWarning')).toBeNull();
    await waitFor(() => expect(syncCustomServers).toHaveBeenLastCalledWith({ urls: ['https://real-custom.example.test'] }));
  });
});
