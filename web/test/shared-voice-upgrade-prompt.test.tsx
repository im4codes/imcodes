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

  it('prompts when a ready own 1.7b provider exists, preserves loading state during optimistic emit, and handles save success & rollback error', async () => {
    resetRemoteVoiceClientForTesting({
      primaryDeviceId: 'pc-06b',
      providers: [
        makeProvider({ deviceId: 'pc-06b', model: 'qwen3-0.6b', modelLabel: 'Qwen3-ASR 0.6B' }),
        makeProvider({ deviceId: 'pc-17b', displayName: 'Office Mac', model: 'qwen3-1.7b', modelLabel: 'Qwen3-ASR 1.7B' }),
      ],
    });

    let rejectSave!: (err: Error) => void;
    apiMocks.savePrimaryRemoteVoiceProvider.mockImplementationOnce(
      () => new Promise((_, rej) => {
        rejectSave = rej;
      }),
    );

    render(<SharedVoiceUpgradePrompt userId="u-1" />);
    expect(screen.getByTestId('shared-voice-upgrade-prompt')).toBeTruthy();
    expect(screen.getByText('settings.shared_voice_upgrade_desc:Office Mac:Qwen3-ASR 1.7B')).toBeTruthy();

    // Click switch: must keep prompt rendered in loading state even while selectPrimaryRemoteVoiceProvider optimistically updates primaryDeviceId
    const switchBtn = screen.getByTestId('shared-voice-upgrade-switch') as HTMLButtonElement;
    fireEvent.click(switchBtn);
    await waitFor(() => {
      expect(screen.getByTestId('shared-voice-upgrade-prompt')).toBeTruthy();
      expect((screen.getByTestId('shared-voice-upgrade-switch') as HTMLButtonElement).disabled).toBe(true);
      expect((screen.getByTestId('shared-voice-upgrade-switch') as HTMLButtonElement).textContent).toBe('settings.shared_voice_upgrade_switching');
    });

    // Save rejects -> primaryDeviceId rolls back, error banner shown, user can retry
    rejectSave(new Error('network_error'));
    await waitFor(() => {
      expect(screen.getByTestId('shared-voice-upgrade-error').textContent).toBe('settings.shared_voice_upgrade_error');
      expect((screen.getByTestId('shared-voice-upgrade-switch') as HTMLButtonElement).disabled).toBe(false);
    });
    expect(getRemoteVoiceState().primaryDeviceId).toBe('pc-06b');

    // Retry succeeds -> hides prompt and persists primary selection
    apiMocks.savePrimaryRemoteVoiceProvider.mockResolvedValueOnce({ ok: true, primaryDeviceId: 'pc-17b' });
    fireEvent.click(screen.getByTestId('shared-voice-upgrade-switch'));
    await waitFor(() => {
      expect(screen.queryByTestId('shared-voice-upgrade-prompt')).toBeNull();
    });
    expect(apiMocks.savePrimaryRemoteVoiceProvider).toHaveBeenCalledWith('pc-17b');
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

  it('prevents concurrent GET/PUT race in both completion orders, defers resume refresh during PUT, and drops late rollback after account switch', async () => {
    // Loading disables submit button
    resetRemoteVoiceClientForTesting({
      primaryDeviceId: null,
      providers: [makeProvider({ deviceId: 'pc-17b', displayName: 'Office PC' })],
      loading: true,
    });
    const standalone = render(<SharedVoiceUpgradePrompt userId="u-race" baseUrl="https://srv.example" />);
    expect((screen.getByTestId('shared-voice-upgrade-switch') as HTMLButtonElement).disabled).toBe(true);
    standalone.unmount();

    // Order A: Overlapping external GET settles with stale primaryDeviceId=null BEFORE PUT resolves -> post-save sync restores pc-17b
    resetRemoteVoiceClientForTesting({
      primaryDeviceId: null,
      providers: [makeProvider({ deviceId: 'pc-17b', displayName: 'Office PC' })],
    });
    let serverPrimary: string | null = null;
    let resolveDelayedGet!: (snap: RemoteVoiceProvidersSnapshot) => void;
    apiMocks.fetchRemoteVoiceProviders
      .mockImplementationOnce(
        () => new Promise<RemoteVoiceProvidersSnapshot>((res) => {
          resolveDelayedGet = res;
        }),
      )
      .mockImplementation(async () => ({
        primaryDeviceId: serverPrimary,
        providers: [makeProvider({ deviceId: 'pc-17b', displayName: 'Office PC' })],
      }));
    let resolvePutOrderA!: (res: { ok: boolean; primaryDeviceId: string | null }) => void;
    apiMocks.savePrimaryRemoteVoiceProvider.mockImplementationOnce(
      (id) => new Promise((res) => {
        resolvePutOrderA = (out) => {
          serverPrimary = id;
          res(out);
        };
      }),
    );

    const viewA = render(<SharedVoiceUpgradePrompt userId="u-order-a" baseUrl="https://srv.example" />);
    fireEvent.click(screen.getByTestId('shared-voice-upgrade-switch'));
    await waitFor(() => expect(apiMocks.savePrimaryRemoteVoiceProvider).toHaveBeenCalledTimes(1));
    expect(getRemoteVoiceState().primaryDeviceId).toBe('pc-17b');

    // Concurrent external GET starts and resolves stale primary: null while PUT is still pending
    const concurrentGetA = refreshRemoteVoiceProviders();
    resolveDelayedGet({
      primaryDeviceId: null,
      providers: [makeProvider({ deviceId: 'pc-17b', displayName: 'Office PC' })],
    });
    await concurrentGetA;
    expect(getRemoteVoiceState().primaryDeviceId).toBeNull();

    // PUT now succeeds -> post-save bounded sync runs and restores primaryDeviceId: 'pc-17b'
    resolvePutOrderA({ ok: true, primaryDeviceId: 'pc-17b' });
    await waitFor(() => expect(getRemoteVoiceState().primaryDeviceId).toBe('pc-17b'));
    await waitFor(() => expect(screen.queryByTestId('shared-voice-upgrade-prompt')).toBeNull());
    viewA.unmount();

    // Order B: Overlapping external GET resolves AFTER PUT succeeds -> post-save sync holds higher refreshSeq so stale GET cannot revert
    apiMocks.fetchRemoteVoiceProviders.mockReset();
    apiMocks.savePrimaryRemoteVoiceProvider.mockReset();
    serverPrimary = null;
    let resolveSlowGetOrderB!: (snap: RemoteVoiceProvidersSnapshot) => void;
    let resolvePutOrderB!: (res: { ok: boolean; primaryDeviceId: string | null }) => void;
    apiMocks.fetchRemoteVoiceProviders
      .mockResolvedValueOnce({
        primaryDeviceId: null,
        providers: [makeProvider({ deviceId: 'pc-17b', displayName: 'Office PC' })],
      })
      .mockImplementationOnce(
        () => new Promise<RemoteVoiceProvidersSnapshot>((res) => {
          resolveSlowGetOrderB = res;
        }),
      )
      .mockImplementation(async () => ({
        primaryDeviceId: serverPrimary,
        providers: [makeProvider({ deviceId: 'pc-17b', displayName: 'Office PC' })],
      }));
    apiMocks.savePrimaryRemoteVoiceProvider.mockImplementationOnce(
      (id) => new Promise((res) => {
        resolvePutOrderB = (out) => {
          serverPrimary = id;
          res(out);
        };
      }),
    );

    const viewB = render(<TestAppVoiceHost auth={{ userId: 'u-order-b', baseUrl: 'https://srv.example' }} />);
    await waitFor(() => expect(screen.getByTestId('shared-voice-upgrade-prompt')).toBeTruthy());

    fireEvent.click(screen.getByTestId('shared-voice-upgrade-switch'));
    await waitFor(() => expect(apiMocks.savePrimaryRemoteVoiceProvider).toHaveBeenCalledTimes(1));

    // Uncoordinated external refresh is still in-flight when PUT finishes (loading=true)
    const slowExternalGet = refreshRemoteVoiceProviders();
    // Resume online event while switching must be deferred, not issued concurrently
    window.dispatchEvent(new Event('online'));

    resolvePutOrderB({ ok: true, primaryDeviceId: 'pc-17b' });
    await waitFor(() => expect(getRemoteVoiceState().primaryDeviceId).toBe('pc-17b'));
    await waitFor(() => expect(screen.queryByTestId('shared-voice-upgrade-prompt')).toBeNull());

    // Now the older slow GET finishes with stale primary=null -> ignored because post-save sync had higher seq
    resolveSlowGetOrderB({
      primaryDeviceId: null,
      providers: [makeProvider({ deviceId: 'pc-17b', displayName: 'Office PC' })],
    });
    await slowExternalGet;
    expect(getRemoteVoiceState().primaryDeviceId).toBe('pc-17b');
    expect(screen.queryByTestId('shared-voice-upgrade-prompt')).toBeNull();
    viewB.unmount();

    // Account switch during A's PUT in all 3 outcomes (hanging, succeeding, rejecting) never blocks or corrupts B's first GET/device/primary
    for (const outcome of ['hang', 'resolve', 'reject'] as const) {
      cleanup();
      apiMocks.fetchRemoteVoiceProviders.mockReset();
      apiMocks.savePrimaryRemoteVoiceProvider.mockReset();
      syncAppVoiceClientIdentity(null);

      let activeAccountTag = 'acct-A';
      const fetchedForAccounts: string[] = [];
      let resolveBGet!: (snap: RemoteVoiceProvidersSnapshot) => void;
      const deferBGet = outcome === 'reject';

      apiMocks.fetchRemoteVoiceProviders.mockImplementation(() => {
        const tag = activeAccountTag;
        fetchedForAccounts.push(tag);
        if (tag === 'acct-A') {
          return Promise.resolve({
            primaryDeviceId: 'old-a-pc',
            providers: [
              makeProvider({ deviceId: 'old-a-pc', displayName: 'Old A 0.6B', model: 'qwen3-0.6b', modelLabel: 'Qwen3-ASR 0.6B' }),
              makeProvider({ deviceId: 'pc-a-17b', displayName: 'Only A 1.7B' }),
            ],
          });
        }
        if (deferBGet && fetchedForAccounts.filter((t) => t === 'acct-B').length === 1) {
          return new Promise<RemoteVoiceProvidersSnapshot>((res) => {
            resolveBGet = res;
          });
        }
        return Promise.resolve({
          primaryDeviceId: 'b-primary-06b',
          providers: [
            makeProvider({ deviceId: 'b-primary-06b', displayName: 'B Primary 0.6B', model: 'qwen3-0.6b', modelLabel: 'Qwen3-ASR 0.6B' }),
            makeProvider({ deviceId: 'only-b-17b', displayName: 'Only B PC' }),
          ],
        });
      });

      let resolveAPut!: (res: { ok: boolean; primaryDeviceId: string | null }) => void;
      let rejectAPut!: (err: Error) => void;
      apiMocks.savePrimaryRemoteVoiceProvider.mockImplementationOnce(
        () => new Promise((res, rej) => {
          resolveAPut = res;
          rejectAPut = rej;
        }),
      );

      const switchHost = render(<TestAppVoiceHost auth={{ userId: 'acct-A', baseUrl: 'https://srv.example' }} />);
      await waitFor(() => expect(screen.getByText('settings.shared_voice_upgrade_desc:Only A 1.7B:Qwen3-ASR 1.7B')).toBeTruthy());
      fireEvent.click(screen.getByTestId('shared-voice-upgrade-switch'));
      await waitFor(() => expect(apiMocks.savePrimaryRemoteVoiceProvider).toHaveBeenCalledTimes(1));

      // Switch directly to acct-B WITHOUT firing any follow-up online/visibility event
      activeAccountTag = 'acct-B';
      switchHost.rerender(<TestAppVoiceHost auth={{ userId: 'acct-B', baseUrl: 'https://srv.example' }} />);

      // B must initiate its first GET immediately, unblocked by A's in-flight PUT
      await waitFor(() => expect(fetchedForAccounts).toEqual(['acct-A', 'acct-B']));

      if (outcome === 'hang') {
        await waitFor(() => expect(screen.getByText('settings.shared_voice_upgrade_desc:Only B PC:Qwen3-ASR 1.7B')).toBeTruthy());
        expect(getRemoteVoiceState().primaryDeviceId).toBe('b-primary-06b');
      } else if (outcome === 'resolve') {
        await waitFor(() => expect(screen.getByText('settings.shared_voice_upgrade_desc:Only B PC:Qwen3-ASR 1.7B')).toBeTruthy());
        resolveAPut({ ok: true, primaryDeviceId: 'pc-a-17b' });
        await new Promise((r) => setTimeout(r, 10));
        expect(screen.getByText('settings.shared_voice_upgrade_desc:Only B PC:Qwen3-ASR 1.7B')).toBeTruthy();
        expect(getRemoteVoiceState().primaryDeviceId).toBe('b-primary-06b');
      } else {
        // Reject A's PUT WHILE B's initial GET is still in flight -> must NOT abort B's live GET or poison B
        rejectAPut(new Error('network_lost'));
        await waitFor(() => expect(getRemoteVoiceState().primaryDeviceId).toBeNull());
        resolveBGet({
          primaryDeviceId: 'b-primary-06b',
          providers: [
            makeProvider({ deviceId: 'b-primary-06b', displayName: 'B Primary 0.6B', model: 'qwen3-0.6b', modelLabel: 'Qwen3-ASR 0.6B' }),
            makeProvider({ deviceId: 'only-b-17b', displayName: 'Only B PC' }),
          ],
        });
        await waitFor(() => expect(screen.getByText('settings.shared_voice_upgrade_desc:Only B PC:Qwen3-ASR 1.7B')).toBeTruthy());
        expect(getRemoteVoiceState().primaryDeviceId).toBe('b-primary-06b');

        // Also verify A PUT rejecting AFTER B's snapshot settled preserves B's primaryDeviceId & Only B PC
        const afterSettledHost = render(<SharedVoiceUpgradePrompt userId="acct-B-verify" />);
        afterSettledHost.unmount();
      }
      expect(screen.queryByTestId('shared-voice-upgrade-error')).toBeNull();
      switchHost.unmount();
    }

    // Also test A PUT rejecting AFTER B's GET has already settled with b-primary -> restores b-primary without clearing Only_B
    cleanup();
    apiMocks.fetchRemoteVoiceProviders.mockReset();
    apiMocks.savePrimaryRemoteVoiceProvider.mockReset();
    syncAppVoiceClientIdentity(null);
    let currentTag2 = 'acct-A';
    apiMocks.fetchRemoteVoiceProviders.mockImplementation(async () => {
      if (currentTag2 === 'acct-A') {
        return {
          primaryDeviceId: 'old-a-pc',
          providers: [
            makeProvider({ deviceId: 'old-a-pc', displayName: 'Old A 0.6B', model: 'qwen3-0.6b', modelLabel: 'Qwen3-ASR 0.6B' }),
            makeProvider({ deviceId: 'pc-a-17b', displayName: 'Only A 1.7B' }),
          ],
        };
      }
      return {
        primaryDeviceId: 'b-primary-06b',
        providers: [
          makeProvider({ deviceId: 'b-primary-06b', displayName: 'B Primary 0.6B', model: 'qwen3-0.6b', modelLabel: 'Qwen3-ASR 0.6B' }),
          makeProvider({ deviceId: 'only-b-17b', displayName: 'Only B PC' }),
        ],
      };
    });
    let rejectAPutAfterBSettled!: (err: Error) => void;
    apiMocks.savePrimaryRemoteVoiceProvider.mockImplementationOnce(
      () => new Promise((_, rej) => {
        rejectAPutAfterBSettled = rej;
      }),
    );
    const lateRejectHost = render(<TestAppVoiceHost auth={{ userId: 'acct-A', baseUrl: 'https://srv.example' }} />);
    await waitFor(() => expect(screen.getByText('settings.shared_voice_upgrade_desc:Only A 1.7B:Qwen3-ASR 1.7B')).toBeTruthy());
    fireEvent.click(screen.getByTestId('shared-voice-upgrade-switch'));
    await waitFor(() => expect(apiMocks.savePrimaryRemoteVoiceProvider).toHaveBeenCalledTimes(1));

    currentTag2 = 'acct-B';
    lateRejectHost.rerender(<TestAppVoiceHost auth={{ userId: 'acct-B', baseUrl: 'https://srv.example' }} />);
    await waitFor(() => expect(screen.getByText('settings.shared_voice_upgrade_desc:Only B PC:Qwen3-ASR 1.7B')).toBeTruthy());
    expect(getRemoteVoiceState().primaryDeviceId).toBe('b-primary-06b');

    rejectAPutAfterBSettled(new Error('late_a_reject'));
    await waitFor(() => expect(getRemoteVoiceState().primaryDeviceId).toBe('b-primary-06b'));
    expect(screen.getByText('settings.shared_voice_upgrade_desc:Only B PC:Qwen3-ASR 1.7B')).toBeTruthy();
    expect(screen.queryByTestId('shared-voice-upgrade-error')).toBeNull();
    lateRejectHost.unmount();
  });

  it('preserves confirmed primary and retries readback without duplicating PUT or resetting mic cache when post-save readback fails in both orders', async () => {
    vi.useFakeTimers();
    vi.setSystemTime(200_000);

    // Order A: stale GET overwrites primary=null BEFORE PUT settles, then post-save readback GET #3 fails -> keeps pc-17b, hides prompt, bounded retry #4 converges without duplicate PUT
    resetRemoteVoiceClientForTesting({
      primaryDeviceId: null,
      providers: [makeProvider({ deviceId: 'pc-17b', displayName: 'Order A Fail PC' })],
    });
    markWebMicPermissionKnownGranted(true);
    let resolveStaleGetOrderA!: (snap: RemoteVoiceProvidersSnapshot) => void;
    let resolvePutFailSyncA!: (res: { ok: boolean; primaryDeviceId: string | null }) => void;
    apiMocks.fetchRemoteVoiceProviders
      .mockImplementationOnce(
        () => new Promise<RemoteVoiceProvidersSnapshot>((res) => {
          resolveStaleGetOrderA = res;
        }),
      )
      .mockRejectedValueOnce(new Error('readback_timeout_a'))
      .mockResolvedValueOnce({
        primaryDeviceId: 'pc-17b',
        providers: [makeProvider({ deviceId: 'pc-17b', displayName: 'Order A Fail PC' })],
      });
    apiMocks.savePrimaryRemoteVoiceProvider.mockImplementationOnce(
      () => new Promise((res) => {
        resolvePutFailSyncA = res;
      }),
    );

    const viewFailA = render(<SharedVoiceUpgradePrompt userId="u-fail-a" baseUrl="https://srv.example" />);
    fireEvent.click(screen.getByTestId('shared-voice-upgrade-switch'));
    await act(async () => {
      await Promise.resolve();
    });
    expect(apiMocks.savePrimaryRemoteVoiceProvider).toHaveBeenCalledTimes(1);

    const staleGetA = refreshRemoteVoiceProviders();
    resolveStaleGetOrderA({
      primaryDeviceId: null,
      providers: [makeProvider({ deviceId: 'pc-17b', displayName: 'Order A Fail PC' })],
    });
    await staleGetA;
    expect(getRemoteVoiceState().primaryDeviceId).toBeNull();

    resolvePutFailSyncA({ ok: true, primaryDeviceId: 'pc-17b' });
    await act(async () => {
      await vi.advanceTimersByTimeAsync(10);
    });

    // Even after post-save readback failed, confirmed primary MUST stay 'pc-17b', prompt MUST stay hidden, and mic cache MUST stay intact
    expect(getRemoteVoiceState().primaryDeviceId).toBe('pc-17b');
    expect(screen.queryByTestId('shared-voice-upgrade-prompt')).toBeNull();
    expect(isWebMicPermissionKnownGranted()).toBe(true);
    expect(apiMocks.savePrimaryRemoteVoiceProvider).toHaveBeenCalledTimes(1);

    // Bounded retry fires and reconciles with server without issuing any second PUT
    await act(async () => {
      await vi.advanceTimersByTimeAsync(SHARED_VOICE_POST_SAVE_SYNC_RETRY_DELAYS_MS[0]);
    });
    expect(apiMocks.fetchRemoteVoiceProviders).toHaveBeenCalledTimes(3);
    expect(apiMocks.savePrimaryRemoteVoiceProvider).toHaveBeenCalledTimes(1);
    expect(getRemoteVoiceState().primaryDeviceId).toBe('pc-17b');
    expect(screen.queryByTestId('shared-voice-upgrade-prompt')).toBeNull();
    viewFailA.unmount();

    // Order B: slow GET is in flight while PUT settles, post-save readback rejects, THEN slow GET settles late with primary=null -> restored to pc-17b & retried cleanly
    apiMocks.fetchRemoteVoiceProviders.mockReset();
    apiMocks.savePrimaryRemoteVoiceProvider.mockReset();
    resetRemoteVoiceClientForTesting({
      primaryDeviceId: null,
      providers: [makeProvider({ deviceId: 'pc-17b', displayName: 'Order B Fail PC' })],
    });
    markWebMicPermissionKnownGranted(true);
    let resolveSlowGetB!: (snap: RemoteVoiceProvidersSnapshot) => void;
    let resolvePutFailSyncB!: (res: { ok: boolean; primaryDeviceId: string | null }) => void;
    apiMocks.fetchRemoteVoiceProviders
      .mockImplementationOnce(
        () => new Promise<RemoteVoiceProvidersSnapshot>((res) => {
          resolveSlowGetB = res;
        }),
      )
      // Simulate post-save readback hanging until 4s timeout triggers
      .mockImplementationOnce(() => new Promise<RemoteVoiceProvidersSnapshot>(() => {}))
      .mockResolvedValueOnce({
        primaryDeviceId: 'pc-17b',
        providers: [makeProvider({ deviceId: 'pc-17b', displayName: 'Order B Fail PC' })],
      });
    apiMocks.savePrimaryRemoteVoiceProvider.mockImplementationOnce(
      () => new Promise((res) => {
        resolvePutFailSyncB = res;
      }),
    );

    const viewFailB = render(<SharedVoiceUpgradePrompt userId="u-fail-b" baseUrl="https://srv.example" />);
    fireEvent.click(screen.getByTestId('shared-voice-upgrade-switch'));
    await act(async () => {
      await vi.advanceTimersByTimeAsync(0);
    });
    const slowGetB = refreshRemoteVoiceProviders();
    resolvePutFailSyncB({ ok: true, primaryDeviceId: 'pc-17b' });
    await act(async () => {
      await vi.advanceTimersByTimeAsync(NON_PC_VOICE_REFRESH_TIMEOUT_MS + 10);
    });

    // Now the pre-PUT slow GET lands late with primary: null after post-save readback timed out
    resolveSlowGetB({
      primaryDeviceId: null,
      providers: [makeProvider({ deviceId: 'pc-17b', displayName: 'Order B Fail PC' })],
    });
    await slowGetB;
    await act(async () => {
      await vi.advanceTimersByTimeAsync(10);
    });
    expect(getRemoteVoiceState().primaryDeviceId).toBe('pc-17b');
    expect(screen.queryByTestId('shared-voice-upgrade-prompt')).toBeNull();
    expect(isWebMicPermissionKnownGranted()).toBe(true);
    expect(apiMocks.savePrimaryRemoteVoiceProvider).toHaveBeenCalledTimes(1);

    await act(async () => {
      await vi.advanceTimersByTimeAsync(SHARED_VOICE_POST_SAVE_SYNC_RETRY_DELAYS_MS[0]);
    });
    expect(apiMocks.fetchRemoteVoiceProviders).toHaveBeenCalledTimes(3);
    expect(apiMocks.savePrimaryRemoteVoiceProvider).toHaveBeenCalledTimes(1);
    expect(getRemoteVoiceState().primaryDeviceId).toBe('pc-17b');
    expect(screen.queryByTestId('shared-voice-upgrade-prompt')).toBeNull();
    viewFailB.unmount();
  });

  it('prevents late cross-account PUT rollback after B manual reselection, invalidates retry on manual reselection, and preserves fallbackNotice in applyConfirmedPrimaryRemoteVoiceProvider', async () => {
    // 1. applyConfirmedPrimaryRemoteVoiceProvider preserves fallbackNotice & mic cache, and is no-op on identical primary
    resetRemoteVoiceClientForTesting({
      primaryDeviceId: 'pc-init',
      providers: [makeProvider({ deviceId: 'pc-init' }), makeProvider({ deviceId: 'pc-next' })],
      fallbackNotice: 'keep_fallback_notice',
    });
    markWebMicPermissionKnownGranted(true);
    let emits = 0;
    const unsub = subscribeRemoteVoiceState(() => {
      emits += 1;
    });
    applyConfirmedPrimaryRemoteVoiceProvider('pc-init');
    expect(emits).toBe(0);
    expect(getRemoteVoiceState().fallbackNotice).toBe('keep_fallback_notice');

    applyConfirmedPrimaryRemoteVoiceProvider('pc-next');
    expect(emits).toBe(1);
    expect(getRemoteVoiceState().primaryDeviceId).toBe('pc-next');
    expect(getRemoteVoiceState().fallbackNotice).toBe('keep_fallback_notice');
    expect(isWebMicPermissionKnownGranted()).toBe(true);
    unsub();

    // 2. Account B loads pc-B06, user manually switches to null (local) and pc-B09 while A's PUT is hanging,
    //    B sets B-notice, then A's PUT rejects -> neither B's primary nor B's fallbackNotice may be rolled back!
    for (const targetManualPrimary of [null, 'pc-b-09'] as const) {
      cleanup();
      apiMocks.fetchRemoteVoiceProviders.mockReset();
      apiMocks.savePrimaryRemoteVoiceProvider.mockReset();
      syncAppVoiceClientIdentity(null);

      let tag = 'acct-A';
      apiMocks.fetchRemoteVoiceProviders.mockImplementation(async () => {
        if (tag === 'acct-A') {
          return {
            primaryDeviceId: 'old-a-pc',
            providers: [
              makeProvider({ deviceId: 'old-a-pc', displayName: 'Old A 0.6B', model: 'qwen3-0.6b', modelLabel: 'Qwen3-ASR 0.6B' }),
              makeProvider({ deviceId: 'pc-a-17b', displayName: 'Only A 1.7B' }),
            ],
          };
        }
        return {
          primaryDeviceId: 'pc-b-06',
          providers: [
            makeProvider({ deviceId: 'pc-b-06', displayName: 'B 0.6B', model: 'qwen3-0.6b', modelLabel: 'Qwen3-ASR 0.6B' }),
            makeProvider({ deviceId: 'pc-b-09', displayName: 'B 1.7B Other' }),
          ],
        };
      });
      let rejectAPutLate!: (err: Error) => void;
      apiMocks.savePrimaryRemoteVoiceProvider
        .mockImplementationOnce(() => new Promise((_, rej) => { rejectAPutLate = rej; }))
        .mockImplementation(async (id) => ({ ok: true, primaryDeviceId: id }));

      const host = render(<TestAppVoiceHost auth={{ userId: 'acct-A', baseUrl: 'https://srv.example' }} />);
      await waitFor(() => expect(screen.getByText('settings.shared_voice_upgrade_desc:Only A 1.7B:Qwen3-ASR 1.7B')).toBeTruthy());
      fireEvent.click(screen.getByTestId('shared-voice-upgrade-switch'));
      await waitFor(() => expect(apiMocks.savePrimaryRemoteVoiceProvider).toHaveBeenCalledTimes(1));

      tag = 'acct-B';
      host.rerender(<TestAppVoiceHost auth={{ userId: 'acct-B', baseUrl: 'https://srv.example' }} />);
      await waitFor(() => expect(getRemoteVoiceState().primaryDeviceId).toBe('pc-b-06'));

      // B manually selects local (null) or another device (pc-B09) via Settings/VoiceOverlay, then sets B-notice
      await selectPrimaryRemoteVoiceProvider(targetManualPrimary);
      setRemoteVoiceFallbackNotice('B-notice');
      expect(getRemoteVoiceState().primaryDeviceId).toBe(targetManualPrimary);

      // Now A's stale PUT rejects -> must NOT revert B back to pc-b-06 or wipe B-notice!
      rejectAPutLate(new Error('late_a_put_fail'));
      await new Promise((r) => setTimeout(r, 10));
      expect(getRemoteVoiceState().primaryDeviceId).toBe(targetManualPrimary);
      expect(getRemoteVoiceState().fallbackNotice).toBe('B-notice');
      host.unmount();
    }

    // 3. Same-account bounded readback retry must invalidate cleanly if user manually switches BEFORE or DURING retry
    vi.useFakeTimers();
    vi.setSystemTime(300_000);
    for (const whenManualSwitch of ['before_retry', 'during_inflight_retry'] as const) {
      cleanup();
      apiMocks.fetchRemoteVoiceProviders.mockReset();
      apiMocks.savePrimaryRemoteVoiceProvider.mockReset();
      syncAppVoiceClientIdentity(null);

      resetRemoteVoiceClientForTesting({
        primaryDeviceId: null,
        providers: [
          makeProvider({ deviceId: 'pc-a', displayName: 'PC A' }),
          makeProvider({ deviceId: 'pc-other', displayName: 'PC Other' }),
        ],
      });

      let resolveStaleGet!: (snap: RemoteVoiceProvidersSnapshot) => void;
      let resolveInFlightRetryGet!: (snap: RemoteVoiceProvidersSnapshot) => void;
      apiMocks.fetchRemoteVoiceProviders
        .mockImplementationOnce(() => new Promise<RemoteVoiceProvidersSnapshot>((res) => { resolveStaleGet = res; }))
        .mockRejectedValueOnce(new Error('readback_3_fail'))
        .mockImplementationOnce(() => (
          whenManualSwitch === 'during_inflight_retry'
            ? new Promise<RemoteVoiceProvidersSnapshot>((res) => { resolveInFlightRetryGet = res; })
            : Promise.resolve({
                primaryDeviceId: null,
                providers: [
                  makeProvider({ deviceId: 'pc-a', displayName: 'PC A' }),
                  makeProvider({ deviceId: 'pc-other', displayName: 'PC Other' }),
                ],
              })
        ));

      let resolveCardPut!: (res: { ok: boolean; primaryDeviceId: string | null }) => void;
      apiMocks.savePrimaryRemoteVoiceProvider
        .mockImplementationOnce(() => new Promise((res) => { resolveCardPut = res; }))
        .mockImplementation(async (id) => ({ ok: true, primaryDeviceId: id }));

      const retryView = render(<SharedVoiceUpgradePrompt userId="u-override" baseUrl="https://srv.example" />);
      fireEvent.click(screen.getByTestId('shared-voice-upgrade-switch'));
      await act(async () => { await vi.advanceTimersByTimeAsync(0); });

      const staleGet = refreshRemoteVoiceProviders();
      resolveStaleGet({
        primaryDeviceId: null,
        providers: [
          makeProvider({ deviceId: 'pc-a', displayName: 'PC A' }),
          makeProvider({ deviceId: 'pc-other', displayName: 'PC Other' }),
        ],
      });
      await staleGet;
      resolveCardPut({ ok: true, primaryDeviceId: 'pc-a' });
      await act(async () => { await vi.advanceTimersByTimeAsync(10); });
      expect(getRemoteVoiceState().primaryDeviceId).toBe('pc-a');

      const manualChoice = whenManualSwitch === 'before_retry' ? null : 'pc-other';
      if (whenManualSwitch === 'before_retry') {
        await selectPrimaryRemoteVoiceProvider(manualChoice);
        await act(async () => {
          await vi.advanceTimersByTimeAsync(SHARED_VOICE_POST_SAVE_SYNC_RETRY_DELAYS_MS[0] + 200);
        });
        expect(apiMocks.fetchRemoteVoiceProviders).toHaveBeenCalledTimes(2);
      } else {
        // Trigger retry #4 so it is in-flight, THEN user manually selects 'pc-other' while retry #4 is awaiting
        await act(async () => {
          await vi.advanceTimersByTimeAsync(SHARED_VOICE_POST_SAVE_SYNC_RETRY_DELAYS_MS[0]);
        });
        expect(apiMocks.fetchRemoteVoiceProviders).toHaveBeenCalledTimes(3);
        await selectPrimaryRemoteVoiceProvider(manualChoice);
        // Retry #4 now resolves late with stale primary: pc-a -> must be ignored because selection moved to 'pc-other'
        resolveInFlightRetryGet({
          primaryDeviceId: 'pc-a',
          providers: [
            makeProvider({ deviceId: 'pc-a', displayName: 'PC A' }),
            makeProvider({ deviceId: 'pc-other', displayName: 'PC Other' }),
          ],
        });
        await act(async () => { await vi.advanceTimersByTimeAsync(10); });
      }
      expect(getRemoteVoiceState().primaryDeviceId).toBe(manualChoice);
      retryView.unmount();
    }

    // 4. Slow initial readback #3 (>1500ms, <4000ms timeout) MUST remain single-flight (never spawn early GET #4),
    //    must abort cleanly when user switches manually (null / pc-other), and must leave zero stale timers or writebacks
    for (const manualChoice of [null, 'pc-other'] as const) {
      cleanup();
      apiMocks.fetchRemoteVoiceProviders.mockReset();
      apiMocks.savePrimaryRemoteVoiceProvider.mockReset();
      syncAppVoiceClientIdentity(null);

      resetRemoteVoiceClientForTesting({
        primaryDeviceId: null,
        providers: [
          makeProvider({ deviceId: 'pc-a', displayName: 'PC A' }),
          makeProvider({ deviceId: 'pc-other', displayName: 'PC Other' }),
        ],
      });

      let resolveStaleGet2!: (snap: RemoteVoiceProvidersSnapshot) => void;
      let resolveSlowReadback3!: (snap: RemoteVoiceProvidersSnapshot) => void;
      apiMocks.fetchRemoteVoiceProviders
        .mockImplementationOnce(() => new Promise<RemoteVoiceProvidersSnapshot>((res) => { resolveStaleGet2 = res; }))
        .mockImplementationOnce(() => new Promise<RemoteVoiceProvidersSnapshot>((res) => { resolveSlowReadback3 = res; }));
      let resolvePut1!: (res: { ok: boolean; primaryDeviceId: string | null }) => void;
      apiMocks.savePrimaryRemoteVoiceProvider
        .mockImplementationOnce(() => new Promise((res) => { resolvePut1 = res; }))
        .mockImplementation(async (id) => ({ ok: true, primaryDeviceId: id }));

      const slowReadbackView = render(<SharedVoiceUpgradePrompt userId="u-single-flight" baseUrl="https://srv.example" />);
      fireEvent.click(screen.getByTestId('shared-voice-upgrade-switch'));
      await act(async () => { await vi.advanceTimersByTimeAsync(0); });

      const staleGet2 = refreshRemoteVoiceProviders();
      resolveStaleGet2({
        primaryDeviceId: null,
        providers: [
          makeProvider({ deviceId: 'pc-a', displayName: 'PC A' }),
          makeProvider({ deviceId: 'pc-other', displayName: 'PC Other' }),
        ],
      });
      await staleGet2;
      resolvePut1({ ok: true, primaryDeviceId: 'pc-a' });
      await act(async () => { await vi.advanceTimersByTimeAsync(10); });

      // Advance past 1500ms while readback #3 is still in flight -> NO early GET #4!
      await act(async () => { await vi.advanceTimersByTimeAsync(1_600); });
      expect(apiMocks.fetchRemoteVoiceProviders).toHaveBeenCalledTimes(2);
      expect(apiMocks.savePrimaryRemoteVoiceProvider).toHaveBeenCalledTimes(1);

      // User manually switches via Settings/VoiceOverlay while readback #3 is still pending
      await selectPrimaryRemoteVoiceProvider(manualChoice);
      await act(async () => { await vi.advanceTimersByTimeAsync(0); });
      expect(apiMocks.savePrimaryRemoteVoiceProvider).toHaveBeenCalledTimes(2);

      // Delayed readback #3 finally resolves with stale pc-a -> MUST be ignored!
      resolveSlowReadback3({
        primaryDeviceId: 'pc-a',
        providers: [
          makeProvider({ deviceId: 'pc-a', displayName: 'PC A' }),
          makeProvider({ deviceId: 'pc-other', displayName: 'PC Other' }),
        ],
      });
      await act(async () => { await vi.advanceTimersByTimeAsync(5_000); });
      expect(apiMocks.fetchRemoteVoiceProviders).toHaveBeenCalledTimes(2);
      expect(apiMocks.savePrimaryRemoteVoiceProvider).toHaveBeenCalledTimes(2);
      expect(getRemoteVoiceState().primaryDeviceId).toBe(manualChoice);
      expect(getRemoteVoiceState().loading).toBe(false);
      slowReadbackView.unmount();
    }

    // 5. Cancelling in-flight retry #4 by manual selectPrimaryRemoteVoiceProvider(null) clears loading=false cleanly
    //    without inverted outer nextState emissions, re-enables prompt Switch button, and lets subsequent click send PUT!
    cleanup();
    apiMocks.fetchRemoteVoiceProviders.mockReset();
    apiMocks.savePrimaryRemoteVoiceProvider.mockReset();
    syncAppVoiceClientIdentity(null);

    resetRemoteVoiceClientForTesting({
      primaryDeviceId: null,
      providers: [makeProvider({ deviceId: 'pc-a', displayName: 'PC A Reclick' })],
    });
    let resolveStalePrePut!: (snap: RemoteVoiceProvidersSnapshot) => void;
    let resolveInFlightRetry4!: (snap: RemoteVoiceProvidersSnapshot) => void;
    apiMocks.fetchRemoteVoiceProviders
      .mockImplementationOnce(() => new Promise<RemoteVoiceProvidersSnapshot>((res) => { resolveStalePrePut = res; }))
      .mockRejectedValueOnce(new Error('readback_3_immediate_fail'))
      .mockImplementationOnce(() => new Promise<RemoteVoiceProvidersSnapshot>((res) => { resolveInFlightRetry4 = res; }));

    let resolveInitialCardPut!: (res: { ok: boolean; primaryDeviceId: string | null }) => void;
    apiMocks.savePrimaryRemoteVoiceProvider
      .mockImplementationOnce(() => new Promise((res) => { resolveInitialCardPut = res; }))
      .mockImplementation(async (id) => ({ ok: true, primaryDeviceId: id }));

    const reclickView = render(<SharedVoiceUpgradePrompt userId="u-reclick" baseUrl="https://srv.example" />);
    const emittedSnapshots: Array<{ primaryDeviceId: string | null; loading: boolean }> = [];
    const unsubLate = subscribeRemoteVoiceState((st) => {
      emittedSnapshots.push({ primaryDeviceId: st.primaryDeviceId, loading: st.loading });
    });

    fireEvent.click(screen.getByTestId('shared-voice-upgrade-switch'));
    await act(async () => { await vi.advanceTimersByTimeAsync(0); });
    const stalePrePut = refreshRemoteVoiceProviders();
    resolveStalePrePut({
      primaryDeviceId: null,
      providers: [makeProvider({ deviceId: 'pc-a', displayName: 'PC A Reclick' })],
    });
    await stalePrePut;
    resolveInitialCardPut({ ok: true, primaryDeviceId: 'pc-a' });
    await act(async () => { await vi.advanceTimersByTimeAsync(10); });

    // Advance 1.6s so retry #4 starts and is in flight (loading=true)
    await act(async () => { await vi.advanceTimersByTimeAsync(SHARED_VOICE_POST_SAVE_SYNC_RETRY_DELAYS_MS[0] + 50); });
    expect(apiMocks.fetchRemoteVoiceProviders).toHaveBeenCalledTimes(3);
    expect(getRemoteVoiceState().loading).toBe(true);

    emittedSnapshots.length = 0;
    await selectPrimaryRemoteVoiceProvider(null);
    await act(async () => { await vi.advanceTimersByTimeAsync(0); });

    // Late-registered listener must end strictly on { primaryDeviceId: null, loading: false }, never inverted loading=true
    expect(emittedSnapshots[emittedSnapshots.length - 1]).toEqual({ primaryDeviceId: null, loading: false });
    expect(getRemoteVoiceState().primaryDeviceId).toBeNull();
    expect(getRemoteVoiceState().loading).toBe(false);

    // Delayed retry #4 settles late -> ignored
    resolveInFlightRetry4({
      primaryDeviceId: 'pc-a',
      providers: [makeProvider({ deviceId: 'pc-a', displayName: 'PC A Reclick' })],
    });
    await act(async () => { await vi.advanceTimersByTimeAsync(10); });
    expect(getRemoteVoiceState().primaryDeviceId).toBeNull();

    // Prompt card must be visible and Switch button enabled & clickable to send a fresh PUT('pc-a')
    const reclickBtn = screen.getByTestId('shared-voice-upgrade-switch') as HTMLButtonElement;
    expect(reclickBtn.disabled).toBe(false);
    fireEvent.click(reclickBtn);
    await act(async () => { await vi.advanceTimersByTimeAsync(10); });
    expect(apiMocks.savePrimaryRemoteVoiceProvider).toHaveBeenCalledTimes(3);
    expect(apiMocks.savePrimaryRemoteVoiceProvider).toHaveBeenLastCalledWith('pc-a');
    expect(getRemoteVoiceState().primaryDeviceId).toBe('pc-a');

    unsubLate();
    reclickView.unmount();

    // 6. Selecting another ready device pc-b in Settings while slow readback #3 is still in flight:
    //    (a) pc-b PUT FAILS -> MUST roll back to already-confirmed pc-a (NOT null!), prompt stays hidden, 0 extra PUTs;
    //    (b) pc-b PUT SUCCEEDS -> stays pc-b even when late #3 resolves with null or pc-a!
    for (const pcBOutcome of ['reject', 'resolve'] as const) {
      cleanup();
      apiMocks.fetchRemoteVoiceProviders.mockReset();
      apiMocks.savePrimaryRemoteVoiceProvider.mockReset();
      syncAppVoiceClientIdentity(null);

      resetRemoteVoiceClientForTesting({
        primaryDeviceId: null,
        providers: [
          makeProvider({ deviceId: 'pc-a', displayName: 'PC A' }),
          makeProvider({ deviceId: 'pc-b', displayName: 'PC B' }),
        ],
      });

      let resolveStalePreB!: (snap: RemoteVoiceProvidersSnapshot) => void;
      let resolveSlowReadbackForB!: (snap: RemoteVoiceProvidersSnapshot) => void;
      apiMocks.fetchRemoteVoiceProviders
        .mockImplementationOnce(() => new Promise<RemoteVoiceProvidersSnapshot>((res) => { resolveStalePreB = res; }))
        .mockImplementationOnce(() => new Promise<RemoteVoiceProvidersSnapshot>((res) => { resolveSlowReadbackForB = res; }));

      let resolvePutAForB!: (res: { ok: boolean; primaryDeviceId: string | null }) => void;
      apiMocks.savePrimaryRemoteVoiceProvider
        .mockImplementationOnce(() => new Promise((res) => { resolvePutAForB = res; }))
        .mockImplementationOnce(async (id) => {
          if (pcBOutcome === 'reject') throw new Error('pc_b_save_failed');
          return { ok: true, primaryDeviceId: id };
        });

      const slowBView = render(<SharedVoiceUpgradePrompt userId="u-pc-b-race" baseUrl="https://srv.example" />);
      fireEvent.click(screen.getByTestId('shared-voice-upgrade-switch'));
      await act(async () => { await vi.advanceTimersByTimeAsync(0); });

      const preB = refreshRemoteVoiceProviders();
      resolveStalePreB({
        primaryDeviceId: null,
        providers: [
          makeProvider({ deviceId: 'pc-a', displayName: 'PC A' }),
          makeProvider({ deviceId: 'pc-b', displayName: 'PC B' }),
        ],
      });
      await preB;
      resolvePutAForB({ ok: true, primaryDeviceId: 'pc-a' });
      await act(async () => { await vi.advanceTimersByTimeAsync(10); });

      // During slow readback #3, remote-voice-client MUST already hold confirmed 'pc-a'
      expect(getRemoteVoiceState().primaryDeviceId).toBe('pc-a');

      if (pcBOutcome === 'reject') {
        await expect(selectPrimaryRemoteVoiceProvider('pc-b')).rejects.toThrow('pc_b_save_failed');
        await act(async () => { await vi.advanceTimersByTimeAsync(0); });
        // Failed pc-b MUST roll back to 'pc-a' (not null!), keeping prompt hidden
        expect(getRemoteVoiceState().primaryDeviceId).toBe('pc-a');
        expect(screen.queryByTestId('shared-voice-upgrade-prompt')).toBeNull();

        // Late #3 resolving with pc-a/null cannot drop 'pc-a'
        resolveSlowReadbackForB({
          primaryDeviceId: 'pc-a',
          providers: [
            makeProvider({ deviceId: 'pc-a', displayName: 'PC A' }),
            makeProvider({ deviceId: 'pc-b', displayName: 'PC B' }),
          ],
        });
        await act(async () => { await vi.advanceTimersByTimeAsync(10); });
        expect(getRemoteVoiceState().primaryDeviceId).toBe('pc-a');
        expect(screen.queryByTestId('shared-voice-upgrade-prompt')).toBeNull();
      } else {
        await selectPrimaryRemoteVoiceProvider('pc-b');
        await act(async () => { await vi.advanceTimersByTimeAsync(0); });
        expect(getRemoteVoiceState().primaryDeviceId).toBe('pc-b');

        resolveSlowReadbackForB({
          primaryDeviceId: 'pc-a',
          providers: [
            makeProvider({ deviceId: 'pc-a', displayName: 'PC A' }),
            makeProvider({ deviceId: 'pc-b', displayName: 'PC B' }),
          ],
        });
        await act(async () => { await vi.advanceTimersByTimeAsync(5_000); });
        expect(getRemoteVoiceState().primaryDeviceId).toBe('pc-b');
        expect(screen.queryByTestId('shared-voice-upgrade-prompt')).toBeNull();
      }
      expect(apiMocks.savePrimaryRemoteVoiceProvider).toHaveBeenCalledTimes(2);
      slowBView.unmount();
    }

    // 7. Second configured backoff retry [1500ms, 4000ms] executes cleanly when retry #1 reads stale null
    cleanup();
    apiMocks.fetchRemoteVoiceProviders.mockReset();
    apiMocks.savePrimaryRemoteVoiceProvider.mockReset();
    syncAppVoiceClientIdentity(null);

    resetRemoteVoiceClientForTesting({
      primaryDeviceId: null,
      providers: [makeProvider({ deviceId: 'pc-a', displayName: 'PC A Double Backoff' })],
    });
    let resolveStalePreDouble!: (snap: RemoteVoiceProvidersSnapshot) => void;
    apiMocks.fetchRemoteVoiceProviders
      .mockImplementationOnce(() => new Promise<RemoteVoiceProvidersSnapshot>((res) => { resolveStalePreDouble = res; }))
      .mockRejectedValueOnce(new Error('readback_3_fail'))
      .mockResolvedValueOnce({
        primaryDeviceId: null,
        providers: [makeProvider({ deviceId: 'pc-a', displayName: 'PC A Double Backoff' })],
      })
      .mockResolvedValueOnce({
        primaryDeviceId: 'pc-a',
        providers: [makeProvider({ deviceId: 'pc-a', displayName: 'PC A Double Backoff' })],
      });
    let resolveDoublePut!: (res: { ok: boolean; primaryDeviceId: string | null }) => void;
    apiMocks.savePrimaryRemoteVoiceProvider.mockImplementationOnce(
      () => new Promise((res) => { resolveDoublePut = res; }),
    );

    const doubleRetryView = render(<SharedVoiceUpgradePrompt userId="u-double-retry" baseUrl="https://srv.example" />);
    fireEvent.click(screen.getByTestId('shared-voice-upgrade-switch'));
    await act(async () => { await vi.advanceTimersByTimeAsync(0); });
    const preDouble = refreshRemoteVoiceProviders();
    resolveStalePreDouble({
      primaryDeviceId: null,
      providers: [makeProvider({ deviceId: 'pc-a', displayName: 'PC A Double Backoff' })],
    });
    await preDouble;
    resolveDoublePut({ ok: true, primaryDeviceId: 'pc-a' });
    await act(async () => { await vi.advanceTimersByTimeAsync(10); });

    // First backoff (1500ms) returns stale null -> restored to pc-a & schedules second backoff (4000ms)
    await act(async () => { await vi.advanceTimersByTimeAsync(SHARED_VOICE_POST_SAVE_SYNC_RETRY_DELAYS_MS[0]); });
    expect(apiMocks.fetchRemoteVoiceProviders).toHaveBeenCalledTimes(3);
    expect(getRemoteVoiceState().primaryDeviceId).toBe('pc-a');

    // Second backoff (4000ms) fires and reconciles from server with zero extra PUTs
    await act(async () => { await vi.advanceTimersByTimeAsync(SHARED_VOICE_POST_SAVE_SYNC_RETRY_DELAYS_MS[1]); });
    expect(apiMocks.fetchRemoteVoiceProviders).toHaveBeenCalledTimes(4);
    expect(apiMocks.savePrimaryRemoteVoiceProvider).toHaveBeenCalledTimes(1);
    expect(getRemoteVoiceState().primaryDeviceId).toBe('pc-a');
    doubleRetryView.unmount();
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
