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

describe('ServerSetupPage locale-default servers', () => {
  beforeEach(() => {
    preferenceState.store.clear();
    localStorage.clear();
    i18nState.language = 'zh-CN';
    vi.stubGlobal('Capacitor', { isNativePlatform: () => true });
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
    vi.stubGlobal('Capacitor', {
      isNativePlatform: () => true,
      Plugins: {
        ImcodesPro: {
          canAddCustomServer,
          openPaywall,
          syncCustomServers,
          getSyncedCustomServers,
        },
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
});
