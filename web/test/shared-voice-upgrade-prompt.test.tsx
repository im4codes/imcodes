/**
 * @vitest-environment jsdom
 */
import { useLayoutEffect, useState } from 'preact/hooks';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/preact';
import type { RemoteVoiceProviderInfo, RemoteVoiceProvidersSnapshot } from '@shared/remote-voice.js';

const { apiMocks, platformState } = vi.hoisted(() => ({
  apiMocks: {
    fetchRemoteVoiceProviders: vi.fn<(opts?: { signal?: AbortSignal }) => Promise<RemoteVoiceProvidersSnapshot>>(),
    savePrimaryRemoteVoiceProvider: vi.fn<(id: string | null) => Promise<{ ok: boolean; primaryDeviceId: string | null }>>(),
  },
  platformState: {
    isPcApp: false,
    localDeviceId: null as string | null,
  },
}));

vi.mock('react-i18next', () => ({
  useTranslation: () => ({
    t: (key: string, opts?: Record<string, unknown>) => {
      if (opts && ('device' in opts || 'model' in opts)) {
        return `${key}:${String(opts.device ?? '')}:${String(opts.model ?? '')}`;
      }
      return key;
    },
    i18n: { language: 'en' },
  }),
}));

vi.mock('../src/api.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../src/api.js')>();
  return {
    ...actual,
    ...apiMocks,
  };
});

vi.mock('../src/native-platform.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../src/native-platform.js')>();
  return {
    ...actual,
    isPcAppDesktop: () => platformState.isPcApp,
  };
});

vi.mock('../src/remote-voice-provider.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../src/remote-voice-provider.js')>();
  return {
    ...actual,
    getLocalPcAppRemoteDeviceId: () => platformState.localDeviceId,
  };
});

import {
  NON_PC_VOICE_REFRESH_THROTTLE_MS,
  NON_PC_VOICE_REFRESH_TIMEOUT_MS,
  SHARED_VOICE_POST_SAVE_SYNC_RETRY_DELAYS_MS,
  SharedVoiceUpgradePrompt,
  buildVoiceClientIdentityKey,
  resetSharedVoiceUpgradeSessionDismissedForTesting,
  syncAppVoiceClientIdentity,
  useNonPcSharedVoiceRefresh,
} from '../src/components/SharedVoiceUpgradePrompt.js';
import {
  applyConfirmedPrimaryRemoteVoiceProvider,
  getRemoteVoiceState,
  isWebMicPermissionKnownGranted,
  markWebMicPermissionKnownGranted,
  refreshRemoteVoiceProviders,
  resetRemoteVoiceClientForTesting,
  selectPrimaryRemoteVoiceProvider,
  setRemoteVoiceFallbackNotice,
  subscribeRemoteVoiceState,
} from '../src/remote-voice-client.js';
import { SUPPORTED_LOCALES } from '../src/i18n/locales/index.js';

function TestAppVoiceHost(props: {
  auth: { userId: string; baseUrl: string } | null;
  splashDone?: boolean;
  isDocCollaborator?: boolean;
}) {
  const { auth, splashDone = true, isDocCollaborator = false } = props;
  const identityKey = buildVoiceClientIdentityKey(auth?.baseUrl, auth?.userId);
  const [readyKey, setReadyKey] = useState<string | null>(null);

  useLayoutEffect(() => {
    syncAppVoiceClientIdentity(identityKey);
    setReadyKey(identityKey);
    return () => {
      syncAppVoiceClientIdentity(null);
    };
  }, [identityKey]);

  useNonPcSharedVoiceRefresh({
    enabled: Boolean(
      auth
      && !platformState.isPcApp
      && splashDone
      && !isDocCollaborator
      && identityKey
      && readyKey === identityKey
    ),
    identityKey,
  });

  if (!auth || platformState.isPcApp || isDocCollaborator || readyKey !== identityKey) {
    return null;
  }
  return <SharedVoiceUpgradePrompt userId={auth.userId} baseUrl={auth.baseUrl} />;
}

function makeProvider(overrides: Partial<RemoteVoiceProviderInfo> = {}): RemoteVoiceProviderInfo {
  return {
    deviceId: 'pc-studio-1',
    deviceName: 'Mac Studio',
    displayName: 'Mac Studio',
    model: 'qwen3-1.7b',
    modelLabel: 'Qwen3-ASR 1.7B',
    ready: true,
    busy: false,
    shareScope: 'account',
    providerKind: 'pc_app',
    isOwnDevice: true,
    ...overrides,
  };
}

describe('SharedVoiceUpgradePrompt — mobile/web high-accuracy shared voice prompt', () => {
  beforeEach(() => {
    localStorage.clear();
    resetSharedVoiceUpgradeSessionDismissedForTesting();
    syncAppVoiceClientIdentity(null);
    platformState.isPcApp = false;
    platformState.localDeviceId = null;
    apiMocks.fetchRemoteVoiceProviders.mockReset();
    apiMocks.savePrimaryRemoteVoiceProvider.mockReset();
    resetRemoteVoiceClientForTesting();
  });

  afterEach(() => {
    cleanup();
    syncAppVoiceClientIdentity(null);
    resetSharedVoiceUpgradeSessionDismissedForTesting();
    resetRemoteVoiceClientForTesting();
    vi.restoreAllMocks();
    vi.useRealTimers();
  });

  it('does not render when only 0.6b, unready, non-own, local PC self, or already-selected 1.7b providers exist, or on PC App', async () => {
    // 1. Only 0.6b
    resetRemoteVoiceClientForTesting({ primaryDeviceId: null, providers: [makeProvider({ model: 'qwen3-0.6b', modelLabel: 'Qwen3-ASR 0.6B' })] });
    const { rerender } = render(<SharedVoiceUpgradePrompt userId="u-1" />);
    expect(screen.queryByTestId('shared-voice-upgrade-prompt')).toBeNull();

    // 2. 1.7b not ready
    resetRemoteVoiceClientForTesting({ primaryDeviceId: null, providers: [makeProvider({ ready: false })] });
    await waitFor(() => expect(screen.queryByTestId('shared-voice-upgrade-prompt')).toBeNull());

    // 3. Server-shared from another user (isOwnDevice: false)
    resetRemoteVoiceClientForTesting({ primaryDeviceId: null, providers: [makeProvider({ isOwnDevice: false, shareScope: 'server' })] });
    await waitFor(() => expect(screen.queryByTestId('shared-voice-upgrade-prompt')).toBeNull());

    // 4. Primary already points to an active ready own 1.7b provider (even if a second 1.7b PC is also online)
    resetRemoteVoiceClientForTesting({
      primaryDeviceId: 'pc-studio-1',
      providers: [makeProvider({ deviceId: 'pc-studio-1' }), makeProvider({ deviceId: 'pc-studio-2', displayName: 'Second Mac' })],
    });
    await waitFor(() => expect(screen.queryByTestId('shared-voice-upgrade-prompt')).toBeNull());

    // 5. Matches local PC App self deviceId -> excluded
    platformState.localDeviceId = 'pc-studio-1';
    resetRemoteVoiceClientForTesting({ primaryDeviceId: null, providers: [makeProvider({ deviceId: 'pc-studio-1' })] });
    await waitFor(() => expect(screen.queryByTestId('shared-voice-upgrade-prompt')).toBeNull());

    // 6. On PC App desktop client -> never shown
    platformState.localDeviceId = null;
    platformState.isPcApp = true;
    resetRemoteVoiceClientForTesting({ primaryDeviceId: null, providers: [makeProvider()] });
    rerender(<SharedVoiceUpgradePrompt userId="u-1" />);
    await waitFor(() => expect(screen.queryByTestId('shared-voice-upgrade-prompt')).toBeNull());
  });

  it('prompts when a ready own 1.7b provider exists and switches strictly locally without calling server PUT', async () => {
    resetRemoteVoiceClientForTesting({
      primaryDeviceId: 'pc-06b',
      providers: [
        makeProvider({ deviceId: 'pc-06b', model: 'qwen3-0.6b', modelLabel: 'Qwen3-ASR 0.6B' }),
        makeProvider({ deviceId: 'pc-17b', displayName: 'Office Mac', model: 'qwen3-1.7b', modelLabel: 'Qwen3-ASR 1.7B' }),
      ],
    });

    render(<SharedVoiceUpgradePrompt userId="u-1" />);
    expect(screen.getByTestId('shared-voice-upgrade-prompt')).toBeTruthy();
    expect(screen.getByText('settings.shared_voice_upgrade_desc:Office Mac:Qwen3-ASR 1.7B')).toBeTruthy();

    fireEvent.click(screen.getByTestId('shared-voice-upgrade-switch'));
    await waitFor(() => {
      expect(screen.queryByTestId('shared-voice-upgrade-prompt')).toBeNull();
    });
    expect(apiMocks.savePrimaryRemoteVoiceProvider).not.toHaveBeenCalled();
    expect(getRemoteVoiceState().primaryDeviceId).toBe('pc-17b');
  });

  it('persists dismissal scoped by (userId, deviceId) so switching accounts or adding a new 1.7b PC still prompts', async () => {
    resetRemoteVoiceClientForTesting({
      primaryDeviceId: null,
      providers: [makeProvider({ deviceId: 'pc-a', displayName: 'PC A' })],
    });

    const { rerender } = render(<SharedVoiceUpgradePrompt userId="user-A" />);
    expect(screen.getByTestId('shared-voice-upgrade-prompt')).toBeTruthy();

    fireEvent.click(screen.getByTestId('shared-voice-upgrade-dismiss'));
    expect(screen.queryByTestId('shared-voice-upgrade-prompt')).toBeNull();

    // Remount same account + device -> remains hidden
    cleanup();
    const res2 = render(<SharedVoiceUpgradePrompt userId="user-A" />);
    expect(res2.queryByTestId('shared-voice-upgrade-prompt')).toBeNull();

    // Account switch -> prompts for user-B
    res2.rerender(<SharedVoiceUpgradePrompt userId="user-B" />);
    expect(res2.getByTestId('shared-voice-upgrade-prompt')).toBeTruthy();

    // Back to user-A, new device PC B arrives -> prompts for PC B
    res2.rerender(<SharedVoiceUpgradePrompt userId="user-A" />);
    expect(res2.queryByTestId('shared-voice-upgrade-prompt')).toBeNull();
    resetRemoteVoiceClientForTesting({
      primaryDeviceId: null,
      providers: [
        makeProvider({ deviceId: 'pc-a', displayName: 'PC A' }),
        makeProvider({ deviceId: 'pc-b', displayName: 'PC B' }),
      ],
    });
    await waitFor(() => {
      expect(res2.getByText('settings.shared_voice_upgrade_desc:PC B:Qwen3-ASR 1.7B')).toBeTruthy();
    });
    void rerender;
  });

  it('isolates account and server switches across unmount, direct auth swap, and stale offline/late responses', async () => {
    // 1. Account A loads Only_A -> unmount -> mount Account B while offline (fetch fails) -> Only_A must NEVER leak
    apiMocks.fetchRemoteVoiceProviders.mockResolvedValueOnce({
      primaryDeviceId: null,
      providers: [makeProvider({ deviceId: 'only-a', displayName: 'Only A PC' })],
    });
    const hostA = render(<TestAppVoiceHost auth={{ userId: 'user-A', baseUrl: 'https://srv1.example' }} />);
    await waitFor(() => {
      expect(hostA.getByText('settings.shared_voice_upgrade_desc:Only A PC:Qwen3-ASR 1.7B')).toBeTruthy();
    });
    hostA.unmount();

    apiMocks.fetchRemoteVoiceProviders.mockRejectedValueOnce(new Error('offline'));
    const hostB = render(<TestAppVoiceHost auth={{ userId: 'user-B', baseUrl: 'https://srv1.example' }} />);
    await waitFor(() => expect(apiMocks.fetchRemoteVoiceProviders).toHaveBeenCalledTimes(2));
    expect(screen.queryByTestId('shared-voice-upgrade-prompt')).toBeNull();
    expect(getRemoteVoiceState().providers).toEqual([]);

    // 2. Direct in-place auth switch B -> C (no !auth) while B still had an in-flight GET -> stale B response ignored
    let resolveInFlightB!: (snap: RemoteVoiceProvidersSnapshot) => void;
    apiMocks.fetchRemoteVoiceProviders.mockImplementationOnce(
      () => new Promise<RemoteVoiceProvidersSnapshot>((res) => {
        resolveInFlightB = res;
      }),
    );
    // Trigger B's refresh via online event after 15s throttle window
    const nowSpy = vi.spyOn(Date, 'now').mockReturnValue(Date.now() + NON_PC_VOICE_REFRESH_THROTTLE_MS + 100);
    window.dispatchEvent(new Event('online'));
    nowSpy.mockRestore();
    await waitFor(() => expect(apiMocks.fetchRemoteVoiceProviders).toHaveBeenCalledTimes(3));

    // Switch directly to user-C whose refresh fails/is offline
    apiMocks.fetchRemoteVoiceProviders.mockRejectedValueOnce(new Error('c_offline'));
    hostB.rerender(<TestAppVoiceHost auth={{ userId: 'user-C', baseUrl: 'https://srv1.example' }} />);
    await waitFor(() => expect(apiMocks.fetchRemoteVoiceProviders).toHaveBeenCalledTimes(4));

    // Delayed B snapshot finally arrives -> must NOT populate user-C
    resolveInFlightB({
      primaryDeviceId: null,
      providers: [makeProvider({ deviceId: 'only-b', displayName: 'Only B PC' })],
    });
    await new Promise((r) => setTimeout(r, 10));
    expect(screen.queryByTestId('shared-voice-upgrade-prompt')).toBeNull();
    expect(getRemoteVoiceState().providers).toEqual([]);

    // 3. Server baseUrl change for same userId resets previous server's provider snapshot
    apiMocks.fetchRemoteVoiceProviders.mockResolvedValueOnce({
      primaryDeviceId: null,
      providers: [makeProvider({ deviceId: 'srv1-pc', displayName: 'Srv1 PC' })],
    });
    hostB.rerender(<TestAppVoiceHost auth={{ userId: 'user-D', baseUrl: 'https://srv1.example' }} />);
    await waitFor(() => {
      expect(screen.getByText('settings.shared_voice_upgrade_desc:Srv1 PC:Qwen3-ASR 1.7B')).toBeTruthy();
    });
    apiMocks.fetchRemoteVoiceProviders.mockRejectedValueOnce(new Error('srv2_offline'));
    hostB.rerender(<TestAppVoiceHost auth={{ userId: 'user-D', baseUrl: 'https://srv2.example' }} />);
    await waitFor(() => expect(screen.queryByTestId('shared-voice-upgrade-prompt')).toBeNull());
    expect(getRemoteVoiceState().providers).toEqual([]);
  });

  it('never lets concurrent GET with stale server primaryDeviceId overwrite device-local selection', async () => {
    let resolveDelayedGet!: (snap: RemoteVoiceProvidersSnapshot) => void;
    apiMocks.fetchRemoteVoiceProviders.mockImplementationOnce(
      () => new Promise<RemoteVoiceProvidersSnapshot>((res) => {
        resolveDelayedGet = res;
      }),
    );

    resetRemoteVoiceClientForTesting({
      primaryDeviceId: null,
      providers: [makeProvider({ deviceId: 'pc-17b', displayName: 'Office PC' })],
    });
    const view = render(<SharedVoiceUpgradePrompt userId="u-order-a" baseUrl="https://srv.example" />);
    fireEvent.click(await screen.findByTestId('shared-voice-upgrade-switch'));
    await waitFor(() => expect(getRemoteVoiceState().primaryDeviceId).toBe('pc-17b'));
    expect(apiMocks.savePrimaryRemoteVoiceProvider).not.toHaveBeenCalled();

    const concurrentGet = refreshRemoteVoiceProviders();
    resolveDelayedGet({
      primaryDeviceId: null,
      providers: [makeProvider({ deviceId: 'pc-17b', displayName: 'Office PC' })],
    });
    await concurrentGet;
    expect(getRemoteVoiceState().primaryDeviceId).toBe('pc-17b');
    expect(screen.queryByTestId('shared-voice-upgrade-prompt')).toBeNull();
    view.unmount();
  });

  it('keeps local primaryDeviceId intact and preserves fallbackNotice when applyConfirmedPrimaryRemoteVoiceProvider runs', async () => {
    syncAppVoiceClientIdentity(buildVoiceClientIdentityKey('https://srv.example', 'acct-A'));
    await selectPrimaryRemoteVoiceProvider('pc-a-17b');
    expect(getRemoteVoiceState().primaryDeviceId).toBe('pc-a-17b');
    setRemoteVoiceFallbackNotice('A-notice');
    applyConfirmedPrimaryRemoteVoiceProvider('pc-a-17b');
    expect(getRemoteVoiceState().fallbackNotice).toBe('A-notice');

    syncAppVoiceClientIdentity(buildVoiceClientIdentityKey('https://srv.example', 'acct-B'));
    expect(getRemoteVoiceState().primaryDeviceId).toBeNull();
    await selectPrimaryRemoteVoiceProvider('pc-b-09');
    expect(getRemoteVoiceState().primaryDeviceId).toBe('pc-b-09');
    expect(apiMocks.savePrimaryRemoteVoiceProvider).not.toHaveBeenCalled();

    syncAppVoiceClientIdentity(buildVoiceClientIdentityKey('https://srv.example', 'acct-A'));
    expect(getRemoteVoiceState().primaryDeviceId).toBe('pc-a-17b');
  });

  it('dismisses and closes reliably in-memory even when localStorage.setItem throws QuotaExceededError', async () => {
    vi.spyOn(Storage.prototype, 'setItem').mockImplementation(() => {
      throw new DOMException('QuotaExceededError', 'QuotaExceededError');
    });

    resetRemoteVoiceClientForTesting({
      primaryDeviceId: null,
      providers: [makeProvider({ deviceId: 'pc-q1', displayName: 'Quota PC 1' })],
    });
    const view1 = render(<SharedVoiceUpgradePrompt userId="u-quota" />);
    fireEvent.click(screen.getByTestId('shared-voice-upgrade-dismiss'));
    expect(screen.queryByTestId('shared-voice-upgrade-prompt')).toBeNull();

    // Unmount and remount same account + device in session -> stays dismissed despite localStorage throw
    view1.unmount();
    const view2 = render(<SharedVoiceUpgradePrompt userId="u-quota" />);
    expect(view2.queryByTestId('shared-voice-upgrade-prompt')).toBeNull();

    // Switching to another device still prompts, and clicking Close (×) also dismisses cleanly in-memory
    resetRemoteVoiceClientForTesting({
      primaryDeviceId: null,
      providers: [
        makeProvider({ deviceId: 'pc-q1', displayName: 'Quota PC 1' }),
        makeProvider({ deviceId: 'pc-q2', displayName: 'Quota PC 2' }),
      ],
    });
    await waitFor(() => {
      expect(view2.getByText('settings.shared_voice_upgrade_desc:Quota PC 2:Qwen3-ASR 1.7B')).toBeTruthy();
    });
    fireEvent.click(screen.getByTestId('shared-voice-upgrade-close'));
    expect(view2.queryByTestId('shared-voice-upgrade-prompt')).toBeNull();

    view2.unmount();
    const view3 = render(<SharedVoiceUpgradePrompt userId="u-quota" />);
    expect(view3.queryByTestId('shared-voice-upgrade-prompt')).toBeNull();

    // Different account with same deviceIds still sees prompt
    view3.rerender(<SharedVoiceUpgradePrompt userId="u-other" />);
    expect(view3.getByTestId('shared-voice-upgrade-prompt')).toBeTruthy();
  });

  it('throttles non-PC foreground/online resume refreshes cleanly in app hook and keeps 7-locale parity', async () => {
    vi.useFakeTimers();
    vi.setSystemTime(100_000);
    apiMocks.fetchRemoteVoiceProviders.mockResolvedValue({ primaryDeviceId: null, providers: [] });

    const host = render(<TestAppVoiceHost auth={{ userId: 'u-throttle', baseUrl: 'https://srv.example' }} />);
    await act(async () => {
      await Promise.resolve();
    });
    expect(apiMocks.fetchRemoteVoiceProviders).toHaveBeenCalledTimes(1);
    expect(apiMocks.fetchRemoteVoiceProviders).toHaveBeenLastCalledWith({
      signal: expect.any(AbortSignal),
    });

    // Immediate resume events within 15s are throttled
    vi.setSystemTime(100_000 + NON_PC_VOICE_REFRESH_THROTTLE_MS - 1);
    Object.defineProperty(document, 'visibilityState', { configurable: true, value: 'visible' });
    document.dispatchEvent(new Event('visibilitychange'));
    window.dispatchEvent(new Event('online'));
    await act(async () => {
      await Promise.resolve();
    });
    expect(apiMocks.fetchRemoteVoiceProviders).toHaveBeenCalledTimes(1);

    // After 15s window expires, visibilitychange refreshes once
    vi.setSystemTime(100_000 + NON_PC_VOICE_REFRESH_THROTTLE_MS + 1);
    document.dispatchEvent(new Event('visibilitychange'));
    await act(async () => {
      await Promise.resolve();
    });
    expect(NON_PC_VOICE_REFRESH_TIMEOUT_MS).toBe(4_000);
    expect(apiMocks.fetchRemoteVoiceProviders).toHaveBeenCalledTimes(2);
    host.unmount();

    const webRoot = process.cwd().endsWith('/web') ? process.cwd() : join(process.cwd(), 'web');
    const appSource = readFileSync(join(webRoot, 'src/app.tsx'), 'utf8');

    expect(appSource).toContain('syncAppVoiceClientIdentity');
    expect(appSource).toContain('useNonPcSharedVoiceRefresh');
    expect(appSource).toContain('if (!isPcAppDesktop()) {\n      return;\n    }\n    void remoteVoiceProvider.start();\n    const stopRefresh = installRemoteVoiceAutoRefresh();');
    expect(appSource).toContain('<SharedVoiceUpgradePrompt userId={auth.userId} baseUrl={auth.baseUrl} />');

    const keys = [
      'shared_voice_upgrade_title',
      'shared_voice_upgrade_desc',
      'shared_voice_upgrade_switch',
      'shared_voice_upgrade_switching',
      'shared_voice_upgrade_dismiss',
      'shared_voice_upgrade_error',
    ] as const;

    for (const locale of SUPPORTED_LOCALES) {
      const messages = (await import(`../src/i18n/locales/${locale}.json`)).default as {
        settings?: Record<string, string>;
      };
      for (const k of keys) {
        const val = messages.settings?.[k];
        expect(typeof val, `${locale}:settings.${k}`).toBe('string');
        expect(val!.trim().length, `${locale}:settings.${k} non-empty`).toBeGreaterThan(0);
      }
      expect(messages.settings?.shared_voice_upgrade_desc, `${locale}:desc vars`).toContain('{{device}}');
      expect(messages.settings?.shared_voice_upgrade_desc, `${locale}:desc vars`).toContain('{{model}}');
    }
  });
});
