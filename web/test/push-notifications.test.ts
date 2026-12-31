/**
 * @vitest-environment jsdom
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';

const {
  apiFetchMock,
  pushAddListenerMock,
  pushCheckPermissionsMock,
  pushGetDeliveredNotificationsMock,
  pushRegisterMock,
  pushRemoveDeliveredNotificationsMock,
  pushRequestPermissionsMock,
  pushListeners,
} = vi.hoisted(() => ({
  apiFetchMock: vi.fn(),
  pushAddListenerMock: vi.fn(),
  pushCheckPermissionsMock: vi.fn(),
  pushGetDeliveredNotificationsMock: vi.fn(),
  pushRegisterMock: vi.fn(),
  pushRemoveDeliveredNotificationsMock: vi.fn(),
  pushRequestPermissionsMock: vi.fn(),
  pushListeners: {} as Record<string, (payload: unknown) => unknown>,
}));

vi.mock('../src/api.js', () => ({
  apiFetch: (...args: unknown[]) => apiFetchMock(...args),
}));

vi.mock('@capacitor/push-notifications', () => ({
  PushNotifications: {
    addListener: (...args: unknown[]) => pushAddListenerMock(...args),
    checkPermissions: (...args: unknown[]) => pushCheckPermissionsMock(...args),
    getDeliveredNotifications: (...args: unknown[]) => pushGetDeliveredNotificationsMock(...args),
    register: (...args: unknown[]) => pushRegisterMock(...args),
    removeDeliveredNotifications: (...args: unknown[]) => pushRemoveDeliveredNotificationsMock(...args),
    requestPermissions: (...args: unknown[]) => pushRequestPermissionsMock(...args),
  },
}));

describe('push notification badge reset', () => {
  beforeEach(() => {
    vi.resetModules();
    apiFetchMock.mockReset().mockResolvedValue({ ok: true });
    pushAddListenerMock.mockReset().mockImplementation((eventName: string, handler: (payload: unknown) => unknown) => {
      pushListeners[eventName] = handler;
    });
    pushCheckPermissionsMock.mockReset().mockResolvedValue({ receive: 'granted' });
    pushGetDeliveredNotificationsMock.mockReset().mockResolvedValue({ notifications: [] });
    pushRegisterMock.mockReset().mockResolvedValue(undefined);
    pushRemoveDeliveredNotificationsMock.mockReset().mockResolvedValue(undefined);
    pushRequestPermissionsMock.mockReset().mockResolvedValue({ receive: 'granted' });
    for (const eventName of Object.keys(pushListeners)) delete pushListeners[eventName];
    (globalThis as Record<string, unknown>).Capacitor = {
      isNativePlatform: () => true,
      getPlatform: () => 'ios',
    };
  });

  it('forwards a native notification tap with the exact server and session target', async () => {
    const navigate = vi.fn();
    window.addEventListener('deck:navigate', navigate, { once: true });
    const { initPushNotifications } = await import('../src/push-notifications.js');

    await initPushNotifications('api-key', 'https://app.im.codes');
    expect(pushListeners.pushNotificationActionPerformed).toBeTypeOf('function');

    pushListeners.pushNotificationActionPerformed?.({
      notification: {
        data: { serverId: 'srv-2', session: 'deck_sub_alpha_helper' },
      },
    });

    expect(navigate).toHaveBeenCalledTimes(1);
    expect((navigate.mock.calls[0]?.[0] as CustomEvent).detail).toEqual({
      serverId: 'srv-2',
      session: 'deck_sub_alpha_helper',
      preferWorkspaceAggregate: true,
    });
  });

  it('navigates to the target session on IMCODES_VIEW_QUESTION and safely ignores missing coordinates', async () => {
    const navigate = vi.fn();
    window.addEventListener('deck:navigate', navigate);
    try {
      const { initPushNotifications } = await import('../src/push-notifications.js');
      await initPushNotifications('api-key', 'https://app.im.codes');

      pushListeners.pushNotificationActionPerformed?.({
        actionId: 'IMCODES_VIEW_QUESTION',
        notification: {
          data: { serverId: 'srv-9', session: 'deck_proj_brain' },
        },
      });
      expect(navigate).toHaveBeenCalledTimes(1);
      expect((navigate.mock.calls[0]?.[0] as CustomEvent).detail).toEqual({
        serverId: 'srv-9',
        session: 'deck_proj_brain',
        preferWorkspaceAggregate: true,
      });

      // Legacy notification or payload missing serverId/session should open cleanly without throwing or navigating.
      expect(() => {
        pushListeners.pushNotificationActionPerformed?.({
          actionId: 'IMCODES_VIEW_QUESTION',
          notification: { data: {} },
        });
      }).not.toThrow();
      expect(navigate).toHaveBeenCalledTimes(1);
    } finally {
      window.removeEventListener('deck:navigate', navigate);
    }
  });

  it('is a safe no-op for the Android without-FCM build', async () => {
    (globalThis as Record<string, unknown>).__PUSH_FCM__ = false;
    (globalThis as Record<string, unknown>).Capacitor = {
      isNativePlatform: () => true,
      getPlatform: () => 'android',
    };

    try {
      const { initPushNotifications, isPushSupported } = await import('../src/push-notifications.js');
      await initPushNotifications('api-key', 'https://app.im.codes');

      expect(pushCheckPermissionsMock).not.toHaveBeenCalled();
      expect(pushRequestPermissionsMock).not.toHaveBeenCalled();
      expect(pushRegisterMock).not.toHaveBeenCalled();
      expect(pushAddListenerMock).not.toHaveBeenCalled();
      expect(isPushSupported()).toBe(false);
    } finally {
      delete (globalThis as Record<string, unknown>).__PUSH_FCM__;
    }
  });

  it('registers Android FCM notifications when __PUSH_FCM__ is true', async () => {
    const fetchSpy = vi.fn().mockResolvedValue(new Response(JSON.stringify({ ok: true }), { status: 200 }));
    vi.stubGlobal('fetch', fetchSpy);
    (globalThis as Record<string, unknown>).__PUSH_FCM__ = true;
    (globalThis as Record<string, unknown>).Capacitor = {
      isNativePlatform: () => true,
      getPlatform: () => 'android',
    };

    try {
      const { initPushNotifications, isPushSupported } = await import('../src/push-notifications.js');
      await initPushNotifications('api-key', 'https://app.im.codes');

      expect(pushCheckPermissionsMock).toHaveBeenCalledTimes(1);
      expect(pushRegisterMock).toHaveBeenCalledTimes(1);
      expect(isPushSupported()).toBe(true);

      await pushListeners.registration?.({ value: 'fcm-token-1' });
      expect(fetchSpy).toHaveBeenCalledTimes(1);
      const [, init] = fetchSpy.mock.calls[0] as [string, RequestInit];
      expect(JSON.parse(String(init.body))).toEqual({ token: 'fcm-token-1', platform: 'android' });
    } finally {
      vi.unstubAllGlobals();
      delete (globalThis as Record<string, unknown>).__PUSH_FCM__;
    }
  });

  it('keeps iOS APNs registration active regardless of __PUSH_FCM__', async () => {
    const fetchSpy = vi.fn().mockResolvedValue(new Response(JSON.stringify({ ok: true }), { status: 200 }));
    vi.stubGlobal('fetch', fetchSpy);
    (globalThis as Record<string, unknown>).__PUSH_FCM__ = false;
    (globalThis as Record<string, unknown>).Capacitor = {
      isNativePlatform: () => true,
      getPlatform: () => 'ios',
    };

    try {
      const { initPushNotifications, isPushSupported } = await import('../src/push-notifications.js');
      await initPushNotifications('api-key', 'https://app.im.codes');

      expect(pushRegisterMock).toHaveBeenCalledTimes(1);
      expect(isPushSupported()).toBe(true);

      await pushListeners.registration?.({ value: 'apns-token-env-independent' });
      expect(fetchSpy).toHaveBeenCalledTimes(1);
      const [, init] = fetchSpy.mock.calls[0] as [string, RequestInit];
      expect(JSON.parse(String(init.body))).toEqual({ token: 'apns-token-env-independent', platform: 'ios' });
    } finally {
      vi.unstubAllGlobals();
      delete (globalThis as Record<string, unknown>).__PUSH_FCM__;
    }
  });

  it('resets server badge through apiFetch', async () => {
    const { resetPushBadge } = await import('../src/push-notifications.js');

    await resetPushBadge(true);

    expect(apiFetchMock).toHaveBeenCalledWith('/api/push/badge-reset', { method: 'POST' });
  });

  it('routes native callback through the same server reset path', async () => {
    await import('../src/push-notifications.js');

    await (window as Window & { __imcodesResetBadge?: () => Promise<void> }).__imcodesResetBadge?.();

    expect(apiFetchMock).toHaveBeenCalledWith('/api/push/badge-reset', { method: 'POST' });
  });
});

describe('push notification preferences', () => {
  beforeEach(() => {
    localStorage.clear();
    apiFetchMock.mockReset();
  });

  it('falls back to default push notification types when localStorage is empty', async () => {
    const { getLocalPushNotificationPreferences } = await import('../src/push-notifications.js');
    const { DEFAULT_PUSH_NOTIFICATION_TYPES } = await import('@shared/push-notifications.js');

    const prefs = getLocalPushNotificationPreferences();
    expect(prefs).toEqual(DEFAULT_PUSH_NOTIFICATION_TYPES);
  });

  it('reads and sanitizes saved push notification types from localStorage', async () => {
    const { getLocalPushNotificationPreferences, PUSH_NOTIFICATION_PREFERENCES_KEY } = await import('../src/push-notifications.js');
    localStorage.setItem(
      PUSH_NOTIFICATION_PREFERENCES_KEY,
      JSON.stringify(['task_complete', 'invalid_type', 'remote_desktop']),
    );

    const prefs = getLocalPushNotificationPreferences();
    expect(prefs).toEqual(['task_complete', 'remote_desktop']);
  });

  it('saves preferences to localStorage', async () => {
    const { setLocalPushNotificationPreferences, getLocalPushNotificationPreferences } = await import('../src/push-notifications.js');

    setLocalPushNotificationPreferences(['task_pair_done', 'remote_desktop']);
    expect(getLocalPushNotificationPreferences()).toEqual(['task_pair_done', 'remote_desktop']);
  });

  it('fetches remote preferences and caches them locally', async () => {
    const { fetchPushNotificationPreferences, getLocalPushNotificationPreferences } = await import('../src/push-notifications.js');
    apiFetchMock.mockResolvedValueOnce({
      ok: true,
      types: ['task_complete', 'task_pair_paused', 'remote_desktop'],
    });

    const types = await fetchPushNotificationPreferences();
    expect(types).toEqual(['task_complete', 'task_pair_paused', 'remote_desktop']);
    expect(getLocalPushNotificationPreferences()).toEqual(['task_complete', 'task_pair_paused', 'remote_desktop']);
    expect(apiFetchMock).toHaveBeenCalledWith('/api/push/preferences');
  });

  it('syncs push notification preferences to the server and local storage', async () => {
    const { syncPushNotificationPreferences, getLocalPushNotificationPreferences } = await import('../src/push-notifications.js');
    apiFetchMock.mockResolvedValueOnce({ ok: true });

    await syncPushNotificationPreferences(['task_complete', 'waiting_input']);
    expect(getLocalPushNotificationPreferences()).toEqual(['task_complete', 'waiting_input']);
    expect(apiFetchMock).toHaveBeenCalledWith('/api/push/preferences', {
      method: 'POST',
      body: JSON.stringify({ types: ['task_complete', 'waiting_input'] }),
    });
  });

  it('preserves explicitly empty array [] in localStorage and does not fall back to defaults', async () => {
    const { setLocalPushNotificationPreferences, getLocalPushNotificationPreferences } = await import('../src/push-notifications.js');

    setLocalPushNotificationPreferences([]);
    expect(getLocalPushNotificationPreferences()).toEqual([]);
  });

  it('guards against late initial fetch overwriting newer local edits', async () => {
    const { fetchPushNotificationPreferences, recordLocalPushNotificationEdit, getLocalPushNotificationPreferences } = await import('../src/push-notifications.js');

    let resolveFetch: (val: any) => void;
    const fetchPromise = new Promise((resolve) => {
      resolveFetch = resolve;
    });
    apiFetchMock.mockReturnValueOnce(fetchPromise);

    // Initial fetch starts
    const pendingFetch = fetchPushNotificationPreferences();

    // User edits checkbox in UI before fetch completes
    recordLocalPushNotificationEdit(['remote_desktop']);

    // Fetch finally completes with stale defaults
    resolveFetch!({
      ok: true,
      types: ['task_complete', 'waiting_input', 'session_error', 'task_pair_done', 'task_pair_paused', 'remote_desktop'],
    });

    const result = await pendingFetch;
    // Returns null to indicate discarded stale fetch
    expect(result).toBeNull();
    // Local storage still retains user's edit
    expect(getLocalPushNotificationPreferences()).toEqual(['remote_desktop']);
  });

  it('preserves dirty selection when preference sync fails, blocking subsequent remote read override', async () => {
    const { syncPushNotificationPreferences, fetchPushNotificationPreferences, getLocalPushNotificationPreferences } = await import('../src/push-notifications.js');

    apiFetchMock.mockRejectedValueOnce(new Error('injected POST failure'));
    await syncPushNotificationPreferences(['task_pair_audit']);
    expect(getLocalPushNotificationPreferences()).toEqual(['task_pair_audit']);

    apiFetchMock.mockResolvedValueOnce({
      ok: true,
      types: ['task_complete', 'waiting_input', 'session_error', 'task_pair_done', 'task_pair_paused', 'remote_desktop'],
    });
    const result = await fetchPushNotificationPreferences();
    expect(result).toBeNull();
    expect(getLocalPushNotificationPreferences()).toEqual(['task_pair_audit']);
  });

  it('prevents a settings read started before save ACK from restoring stale server defaults', async () => {
    const { syncPushNotificationPreferences, fetchPushNotificationPreferences, getLocalPushNotificationPreferences } = await import('../src/push-notifications.js');

    let ack: (val: any) => void;
    apiFetchMock.mockImplementation((path: string, options: any) => {
      if (options?.method === 'POST') {
        return new Promise((resolve) => {
          ack = resolve;
        });
      }
      return Promise.resolve({
        ok: true,
        types: ['task_complete', 'waiting_input', 'session_error', 'task_pair_done', 'task_pair_paused', 'remote_desktop'],
      });
    });

    const save = syncPushNotificationPreferences(['task_pair_audit']);
    await Promise.resolve();
    await Promise.resolve();

    await fetchPushNotificationPreferences();
    const seen = getLocalPushNotificationPreferences();
    ack!({ ok: true });
    await save;

    expect(seen).toEqual(['task_pair_audit']);
    expect(getLocalPushNotificationPreferences()).toEqual(['task_pair_audit']);
  });

  it('rejects a GET issued while dirty even when its response arrives after POST ACK (edit -> GET -> ACK -> response)', async () => {
    const {
      syncPushNotificationPreferences,
      fetchPushNotificationPreferences,
      getLocalPushNotificationPreferences,
      hasUnsyncedPushNotificationEdits,
    } = await import('../src/push-notifications.js');

    let ack: ((val: any) => void) | undefined;
    let readResolve: ((val: any) => void) | undefined;

    apiFetchMock.mockImplementation((path: string, options: any) => {
      if (options?.method === 'POST') {
        return new Promise((resolve) => {
          ack = resolve;
        });
      }
      return new Promise((resolve) => {
        readResolve = resolve;
      });
    });

    const save = syncPushNotificationPreferences(['task_pair_audit']);
    await Promise.resolve();
    await Promise.resolve();
    expect(hasUnsyncedPushNotificationEdits()).toBe(true);

    // Issue GET while dirty
    const pendingRead = fetchPushNotificationPreferences();

    // POST succeeds and ACK arrives before GET response
    ack!({ ok: true });
    await save;
    expect(hasUnsyncedPushNotificationEdits()).toBe(false);

    // Old GET response arrives with stale defaults
    readResolve!({
      ok: true,
      types: ['task_complete', 'waiting_input', 'session_error', 'task_pair_done', 'task_pair_paused', 'remote_desktop'],
    });
    const result = await pendingRead;

    // Must be discarded and must not overwrite user's selection
    expect(result).toBeNull();
    expect(getLocalPushNotificationPreferences()).toEqual(['task_pair_audit']);
  });

  it('allows normal remote hydration once in-flight edits are successfully ACKed', async () => {
    const { syncPushNotificationPreferences, fetchPushNotificationPreferences, getLocalPushNotificationPreferences } = await import('../src/push-notifications.js');

    apiFetchMock.mockResolvedValueOnce({ ok: true });
    await syncPushNotificationPreferences(['task_pair_done']);
    expect(getLocalPushNotificationPreferences()).toEqual(['task_pair_done']);

    // Once successfully ACKed, a new remote fetch hydrates cleanly
    apiFetchMock.mockResolvedValueOnce({
      ok: true,
      types: ['task_pair_done', 'remote_desktop'],
    });
    const hydrated = await fetchPushNotificationPreferences();
    expect(hydrated).toEqual(['task_pair_done', 'remote_desktop']);
    expect(getLocalPushNotificationPreferences()).toEqual(['task_pair_done', 'remote_desktop']);
  });

  it('coalesces rapid consecutive sync calls and commits the final generation', async () => {
    const { syncPushNotificationPreferences, getLocalPushNotificationPreferences } = await import('../src/push-notifications.js');

    const postBodies: any[] = [];
    apiFetchMock.mockImplementation((path: string, options: any) => {
      if (options?.method === 'POST') {
        postBodies.push(JSON.parse(options.body));
        return Promise.resolve({ ok: true });
      }
      return Promise.resolve({ ok: true, types: [] });
    });

    await Promise.all([
      syncPushNotificationPreferences(['task_complete']),
      syncPushNotificationPreferences(['task_complete', 'waiting_input']),
      syncPushNotificationPreferences(['task_pair_audit']),
    ]);

    expect(getLocalPushNotificationPreferences()).toEqual(['task_pair_audit']);
    expect(postBodies[postBodies.length - 1]).toEqual({ types: ['task_pair_audit'] });
  });
});

describe('push enabled servers preferences', () => {
  beforeEach(() => {
    localStorage.clear();
    apiFetchMock.mockReset();
  });

  it('defaults enabled servers to null (untouched auto-default) when localStorage is empty', async () => {
    const { getLocalPushEnabledServers } = await import('../src/push-notifications.js');
    expect(getLocalPushEnabledServers()).toBeNull();
  });

  it('fetches both types and enabledServerIds (including null reset) in fetchPushNotificationSettings cleanly', async () => {
    const {
      fetchPushNotificationSettings,
      setLocalPushEnabledServers,
      getLocalPushEnabledServers,
      getLocalPushNotificationPreferences,
    } = await import('../src/push-notifications.js');

    // Stale local cache gets cleared when server returns null (untouched auto-default)
    setLocalPushEnabledServers(['stale-srv']);
    apiFetchMock.mockResolvedValueOnce({
      ok: true,
      types: ['task_complete', 'remote_desktop'],
      enabledServerIds: null,
    });

    const snapshotNull = await fetchPushNotificationSettings();
    expect(snapshotNull).toEqual({
      types: ['task_complete', 'remote_desktop'],
      enabledServerIds: null,
    });
    expect(getLocalPushEnabledServers()).toBeNull();

    apiFetchMock.mockResolvedValueOnce({
      ok: true,
      types: ['task_complete', 'remote_desktop'],
      enabledServerIds: ['srv-1', 'srv-2'],
    });

    const snapshot = await fetchPushNotificationSettings();
    expect(snapshot).toEqual({
      types: ['task_complete', 'remote_desktop'],
      enabledServerIds: ['srv-1', 'srv-2'],
    });
    expect(getLocalPushNotificationPreferences()).toEqual(['task_complete', 'remote_desktop']);
    expect(getLocalPushEnabledServers()).toEqual(['srv-1', 'srv-2']);
  });

  it('syncs enabledServerIds via POST /api/push/preferences without sending types', async () => {
    const { syncPushEnabledServers, getLocalPushEnabledServers } = await import('../src/push-notifications.js');
    apiFetchMock.mockResolvedValueOnce({ ok: true, enabledServerIds: ['srv-1'] });

    await syncPushEnabledServers([' srv-1 ', '', 'srv-1']);
    expect(getLocalPushEnabledServers()).toEqual(['srv-1']);
    expect(apiFetchMock).toHaveBeenCalledWith('/api/push/preferences', {
      method: 'POST',
      body: JSON.stringify({ enabledServerIds: ['srv-1'] }),
    });
  });

  it('guards enabledServerIds against stale remote read while local edit is dirty', async () => {
    const {
      fetchPushNotificationSettings,
      recordLocalPushEnabledServersEdit,
      getLocalPushEnabledServers,
    } = await import('../src/push-notifications.js');

    let resolveFetch: (val: any) => void;
    apiFetchMock.mockReturnValueOnce(new Promise((resolve) => { resolveFetch = resolve; }));

    const pending = fetchPushNotificationSettings();
    recordLocalPushEnabledServersEdit(['srv-2']);

    resolveFetch!({
      ok: true,
      types: ['task_complete'],
      enabledServerIds: ['srv-1'],
    });

    const snapshot = await pending;
    expect(snapshot).toEqual({
      types: ['task_complete'],
      enabledServerIds: undefined,
    });
    expect(getLocalPushEnabledServers()).toEqual(['srv-2']);
  });

  it('commits optimistically, notifies subscribers, and rolls back on API failure without clobbering newer edits', async () => {
    const {
      commitPushEnabledServers,
      subscribePushEnabledServers,
      getLocalPushEnabledServers,
      hasUnsyncedPushEnabledServerEdits,
      resetPushNotificationPreferencesStateForTesting,
    } = await import('../src/push-notifications.js');

    resetPushNotificationPreferencesStateForTesting();
    const seen: Array<string[] | null> = [];
    const unsubscribe = subscribePushEnabledServers((next) => seen.push(next));

    // Failure case: previous null -> attempt [] -> POST fails -> rolls back to null
    apiFetchMock.mockRejectedValueOnce(new Error('network down'));
    const okFail = await commitPushEnabledServers([], null);
    expect(okFail).toBe(false);
    expect(getLocalPushEnabledServers()).toBeNull();
    expect(hasUnsyncedPushEnabledServerEdits()).toBe(false);
    expect(seen).toEqual([[], null]);

    // Concurrent case: slow POST 1 fails after POST 2 starts -> rollback of #1 must not overwrite #2
    seen.length = 0;
    let rejectFirst: (err: Error) => void;
    apiFetchMock
      .mockImplementationOnce(() => new Promise((_, reject) => { rejectFirst = reject; }))
      .mockResolvedValueOnce({ ok: true });

    const first = commitPushEnabledServers(['srv-1'], null);
    await Promise.resolve();
    const second = commitPushEnabledServers(['srv-1', 'srv-2'], ['srv-1']);
    rejectFirst!(new Error('stale failure'));
    const [ok1, ok2] = await Promise.all([first, second]);

    expect(ok1).toBe(false);
    expect(ok2).toBe(true);
    expect(getLocalPushEnabledServers()).toEqual(['srv-1', 'srv-2']);
    expect(hasUnsyncedPushEnabledServerEdits()).toBe(false);
    expect(seen).toEqual([['srv-1'], ['srv-1', 'srv-2']]);
    unsubscribe();
  });

  it('rolls back concurrent double failures to the last confirmed snapshot instead of unconfirmed optimistic intermediate state', async () => {
    const {
      fetchPushNotificationSettings,
      commitPushEnabledServers,
      subscribePushEnabledServers,
      getLocalPushEnabledServers,
      hasUnsyncedPushEnabledServerEdits,
      resetPushNotificationPreferencesStateForTesting,
    } = await import('../src/push-notifications.js');

    resetPushNotificationPreferencesStateForTesting();
    let remoteServers: string[] | null = [];
    apiFetchMock.mockResolvedValueOnce({
      ok: true,
      types: ['task_complete'],
      enabledServerIds: [...remoteServers],
    });
    await fetchPushNotificationSettings();

    const seen: Array<string[] | null> = [];
    const unsubscribe = subscribePushEnabledServers((next) => seen.push(next));

    let rejectFirst!: (err: Error) => void;
    let rejectSecond!: (err: Error) => void;
    apiFetchMock.mockImplementation((path: string, init?: { method?: string }) => {
      if (path === '/api/push/preferences' && init?.method === 'POST') {
        if (!rejectFirst) {
          return new Promise((_, reject) => { rejectFirst = reject; });
        }
        return new Promise((_, reject) => { rejectSecond = reject; });
      }
      return Promise.resolve({ ok: true, types: ['task_complete'], enabledServerIds: [...(remoteServers ?? [])] });
    });

    const first = commitPushEnabledServers(['srv-1'], []);
    await vi.waitFor(() => expect(rejectFirst).toBeTypeOf('function'));
    const second = commitPushEnabledServers(['srv-1', 'srv-2'], ['srv-1']);

    rejectFirst(new Error('network A down'));
    await vi.waitFor(() => expect(rejectSecond).toBeTypeOf('function'));
    rejectSecond(new Error('network B down'));

    const [ok1, ok2] = await Promise.all([first, second]);
    expect([ok1, ok2]).toEqual([false, false]);
    expect(remoteServers).toEqual([]);
    expect(getLocalPushEnabledServers()).toEqual([]);
    expect(hasUnsyncedPushEnabledServerEdits()).toBe(false);
    expect(seen).toEqual([['srv-1'], ['srv-1', 'srv-2'], []]);

    // Clean subsequent GET still hydrates normally (dirty flag was not stuck)
    remoteServers = ['srv-remote'];
    const refreshed = await fetchPushNotificationSettings();
    expect(refreshed?.enabledServerIds).toEqual(['srv-remote']);
    expect(getLocalPushEnabledServers()).toEqual(['srv-remote']);
    unsubscribe();
  });

  it('rolls back first-succeeds-then-second-fails to the first ACKed server snapshot', async () => {
    const {
      fetchPushNotificationSettings,
      commitPushEnabledServers,
      getLocalPushEnabledServers,
      hasUnsyncedPushEnabledServerEdits,
      resetPushNotificationPreferencesStateForTesting,
    } = await import('../src/push-notifications.js');

    resetPushNotificationPreferencesStateForTesting();
    apiFetchMock.mockResolvedValueOnce({
      ok: true,
      types: ['task_complete'],
      enabledServerIds: [],
    });
    await fetchPushNotificationSettings();

    let resolveFirst!: (val: unknown) => void;
    let rejectSecond!: (err: Error) => void;
    let postIndex = 0;
    apiFetchMock.mockImplementation((path: string, init?: { method?: string }) => {
      if (path === '/api/push/preferences' && init?.method === 'POST') {
        postIndex++;
        if (postIndex === 1) {
          return new Promise((resolve) => { resolveFirst = resolve; });
        }
        return new Promise((_, reject) => { rejectSecond = reject; });
      }
      return Promise.resolve({ ok: true });
    });

    const first = commitPushEnabledServers(['srv-1'], []);
    await vi.waitFor(() => expect(resolveFirst).toBeTypeOf('function'));
    // Overlapping second call passes stale pre-A `[]` as previous; ACK from A must still win!
    const second = commitPushEnabledServers(['srv-1', 'srv-2'], []);

    resolveFirst({ ok: true, enabledServerIds: ['srv-1'] });
    await vi.waitFor(() => expect(rejectSecond).toBeTypeOf('function'));
    rejectSecond(new Error('second POST failed'));

    const [ok1, ok2] = await Promise.all([first, second]);
    expect([ok1, ok2]).toEqual([true, false]);
    expect(getLocalPushEnabledServers()).toEqual(['srv-1']);
    expect(hasUnsyncedPushEnabledServerEdits()).toBe(false);
  });

  it('handles same-tick coalesced commit success and failure with accurate ACK, local state, and dirty bit', async () => {
    const {
      fetchPushNotificationSettings,
      commitPushEnabledServers,
      getLocalPushEnabledServers,
      hasUnsyncedPushEnabledServerEdits,
      resetPushNotificationPreferencesStateForTesting,
    } = await import('../src/push-notifications.js');

    resetPushNotificationPreferencesStateForTesting();
    apiFetchMock.mockResolvedValueOnce({
      ok: true,
      types: ['task_complete'],
      enabledServerIds: [],
    });
    await fetchPushNotificationSettings();

    // Same-tick coalesced failure: single POST fails -> rolls back to confirmed [], not intermediate ['srv-1']
    let postCount = 0;
    apiFetchMock.mockImplementation((path: string, init?: { method?: string }) => {
      if (path === '/api/push/preferences' && init?.method === 'POST') {
        postCount++;
        return Promise.reject(new Error('coalesced POST failed'));
      }
      return Promise.resolve({ ok: true });
    });

    const failResults = await Promise.all([
      commitPushEnabledServers(['srv-1'], []),
      commitPushEnabledServers(['srv-1', 'srv-2'], ['srv-1']),
    ]);
    expect(postCount).toBe(1);
    expect(failResults).toEqual([false, false]);
    expect(getLocalPushEnabledServers()).toEqual([]);
    expect(hasUnsyncedPushEnabledServerEdits()).toBe(false);

    // Same-tick coalesced success: single POST commits ['srv-1', 'srv-2'], clean dirty bit
    postCount = 0;
    const bodies: unknown[] = [];
    apiFetchMock.mockImplementation((path: string, init?: { method?: string }) => {
      if (path === '/api/push/preferences' && init?.method === 'POST') {
        postCount++;
        bodies.push(JSON.parse(String(init.body ?? '{}')));
        return Promise.resolve({ ok: true });
      }
      return Promise.resolve({ ok: true });
    });

    const okResults = await Promise.all([
      commitPushEnabledServers(['srv-1'], []),
      commitPushEnabledServers(['srv-1', 'srv-2'], ['srv-1']),
    ]);
    expect(postCount).toBe(1);
    expect(bodies).toEqual([{ enabledServerIds: ['srv-1', 'srv-2'] }]);
    expect(okResults).toEqual([true, true]);
    expect(getLocalPushEnabledServers()).toEqual(['srv-1', 'srv-2']);
    expect(hasUnsyncedPushEnabledServerEdits()).toBe(false);
  });
});

describe('push device token registration', () => {
  beforeEach(() => {
    vi.resetModules();
    localStorage.clear();
    apiFetchMock.mockReset();
    pushAddListenerMock.mockReset().mockImplementation((eventName: string, handler: (payload: unknown) => unknown) => {
      pushListeners[eventName] = handler;
    });
    pushCheckPermissionsMock.mockReset().mockResolvedValue({ receive: 'granted' });
    pushGetDeliveredNotificationsMock.mockReset().mockResolvedValue({ notifications: [] });
    pushRegisterMock.mockReset().mockResolvedValue(undefined);
    pushRemoveDeliveredNotificationsMock.mockReset().mockResolvedValue(undefined);
    pushRequestPermissionsMock.mockReset().mockResolvedValue({ receive: 'granted' });
    for (const eventName of Object.keys(pushListeners)) delete pushListeners[eventName];
    (globalThis as Record<string, unknown>).Capacitor = {
      isNativePlatform: () => true,
      getPlatform: () => 'ios',
    };
  });

  it('omits notificationTypes on register when no local edits are pending and syncs server preferences', async () => {
    const fetchSpy = vi.fn().mockResolvedValue(new Response(JSON.stringify({ ok: true }), { status: 200 }));
    vi.stubGlobal('fetch', fetchSpy);
    apiFetchMock.mockResolvedValueOnce({
      ok: true,
      types: ['task_complete', 'remote_desktop'],
      enabledServerIds: null,
    });

    try {
      const { initPushNotifications, getLocalPushNotificationPreferences } = await import('../src/push-notifications.js');
      await initPushNotifications('api-key', 'https://app.im.codes');
      await pushListeners.registration?.({ value: 'apns-token-1' });
      await vi.waitFor(() => expect(apiFetchMock).toHaveBeenCalledWith('/api/push/preferences'));

      expect(fetchSpy).toHaveBeenCalledTimes(1);
      const [url, init] = fetchSpy.mock.calls[0] as [string, RequestInit];
      expect(url).toBe('https://app.im.codes/api/push/register');
      const sentBody = JSON.parse(String(init.body));
      expect(sentBody).toEqual({ token: 'apns-token-1', platform: 'ios' });
      expect('notificationTypes' in sentBody).toBe(false);
      expect(getLocalPushNotificationPreferences()).toEqual(['task_complete', 'remote_desktop']);
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it('includes notificationTypes on register when unsynced local edits exist without overwriting them', async () => {
    const fetchSpy = vi.fn().mockResolvedValue(new Response(JSON.stringify({ ok: true }), { status: 200 }));
    vi.stubGlobal('fetch', fetchSpy);

    try {
      const {
        initPushNotifications,
        recordLocalPushNotificationEdit,
        getLocalPushNotificationPreferences,
      } = await import('../src/push-notifications.js');

      recordLocalPushNotificationEdit(['task_pair_done']);
      await initPushNotifications('api-key', 'https://app.im.codes');
      await pushListeners.registration?.({ value: 'apns-token-2' });

      expect(fetchSpy).toHaveBeenCalledTimes(1);
      const [, init] = fetchSpy.mock.calls[0] as [string, RequestInit];
      expect(JSON.parse(String(init.body))).toEqual({
        token: 'apns-token-2',
        platform: 'ios',
        notificationTypes: ['task_pair_done'],
      });
      expect(apiFetchMock).not.toHaveBeenCalled();
      expect(getLocalPushNotificationPreferences()).toEqual(['task_pair_done']);
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it('syncs native PushReplyAuth credentials with userId on init and clears them when missing userId or on logout / account switch', async () => {
    const syncAuth = vi.fn().mockResolvedValue({ ok: true });
    const clearAuth = vi.fn().mockResolvedValue({ ok: true });
    (globalThis as Record<string, unknown>).Capacitor = {
      isNativePlatform: () => true,
      getPlatform: () => 'ios',
      Plugins: {
        PushReplyAuth: { syncAuth, clearAuth },
      },
    };

    const {
      initPushNotifications,
      stopAndroidBackgroundPushOnLogout,
    } = await import('../src/push-notifications.js');

    // Without userId (and no active account stored), fails closed by calling clearAuth instead of storing unbound creds
    await initPushNotifications('  secret-api-key  ', 'https://app.im.codes/');
    expect(syncAuth).not.toHaveBeenCalled();
    expect(clearAuth).toHaveBeenCalledTimes(1);

    // With explicit userId, binds PushReplyAuth to that exact receiving account
    await initPushNotifications('  secret-api-key  ', 'https://app.im.codes/', 'user-a');
    expect(syncAuth).toHaveBeenCalledTimes(1);
    expect(syncAuth).toHaveBeenCalledWith({
      serverUrl: 'https://app.im.codes',
      apiKey: 'secret-api-key',
      userId: 'user-a',
    });

    await stopAndroidBackgroundPushOnLogout();
    expect(clearAuth).toHaveBeenCalledTimes(2);
  });

  it('retires a pending optional getter without waiting for its timeout or committing its late token', async () => {
    vi.useFakeTimers();
    let release!: (value: Record<string, unknown>) => void;
    const getterGate = new Promise<Record<string, unknown>>((resolve) => { release = resolve; });
    const fetchSpy = vi.fn(async () => new Response(JSON.stringify({ ok: true }), { status: 200 }));
    vi.stubGlobal('fetch', fetchSpy);
    (globalThis as Record<string, unknown>).Capacitor = {
      isNativePlatform: () => true,
      getPlatform: () => 'ios',
      Plugins: { ImcodesPro: { getLiveActivityPushTokens: vi.fn(() => getterGate) } },
    };
    const push = await import('../src/push-notifications.js');
    let stop: Promise<void> | undefined;
    try {
      await push.initPushNotifications('key-retired', 'https://retired.im.codes', 'user-retired');
      let stopped = false;
      stop = push.stopAndroidBackgroundPushOnLogout().then(() => { stopped = true; });
      // Flush ready work only: neither the getter nor the drain deadline fires.
      await vi.advanceTimersByTimeAsync(0);
      expect(stopped).toBe(true);
      release({ updateToken: 'f'.repeat(64) });
      await stop;
      await vi.advanceTimersByTimeAsync(0);
      expect(fetchSpy).not.toHaveBeenCalled();
    } finally {
      release({});
      await stop;
      vi.useRealTimers();
      vi.unstubAllGlobals();
    }
  });

  it('drains rejected registration work without producing a detached rejection', async () => {
    const registry = await import('../src/push-token-registry.js');
    const error = new Error('injected registration failure');
    const task = registry.trackInFlightPushRegistration(Promise.reject(error));
    await expect(task).rejects.toBe(error);
    await registry.waitForInFlightPushRegistrations();
  });

  it.each(['initial getter', 'locale getter', 'token event'] as const)('drains the entire Live Activity pipeline admitted by %s', async (stage) => {
    const token = 'd'.repeat(64);
    const serverUrl = 'https://pipeline.im.codes';
    let releaseGetter!: (value: Record<string, unknown> | null) => void;
    const getterGate = new Promise<Record<string, unknown> | null>((resolve) => { releaseGetter = resolve; });
    let tokenListener!: (payload: Record<string, unknown>) => void;
    const getter = vi.fn(() => stage === 'initial getter' ? getterGate : Promise.resolve(null));
    vi.stubGlobal('fetch', vi.fn(async () => new Response(JSON.stringify({ ok: true }), { status: 200 })));
    (globalThis as Record<string, unknown>).Capacitor = {
      isNativePlatform: () => true,
      getPlatform: () => 'ios',
      Plugins: {
        ImcodesPro: {
          getLiveActivityPushTokens: getter,
          addListener: vi.fn(async (_event: string, cb: (payload: Record<string, unknown>) => void) => {
            tokenListener = cb;
            return { remove: vi.fn(async () => undefined) };
          }),
        },
      },
    };
    const push = await import('../src/push-notifications.js');
    const registry = await import('../src/push-token-registry.js');
    let releaseTargets: (() => void) | undefined;
    let targetsSpy: ReturnType<typeof vi.spyOn> | undefined;
    let resync: Promise<void> | undefined;
    try {
      await push.initPushNotifications('key-pipeline', serverUrl, 'user-pipeline');
      expect(pushRegisterMock).toHaveBeenCalledTimes(1);
      expect(getter).toHaveBeenCalledTimes(1);
      if (stage !== 'initial getter') await registry.waitForInFlightPushRegistrations();
      if (stage === 'locale getter') {
        getter.mockImplementationOnce(() => getterGate);
        resync = push.resyncNativeProLiveActivityLocale();
        expect(getter).toHaveBeenCalledTimes(2);
      } else if (stage === 'token event') {
        const original = registry.getRegisteredLiveActivityTargets;
        let entered!: () => void;
        const enteredTargets = new Promise<void>((resolve) => { entered = resolve; });
        const targetGate = new Promise<void>((resolve) => { releaseTargets = resolve; });
        targetsSpy = vi.spyOn(registry, 'getRegisteredLiveActivityTargets').mockImplementationOnce(async (...args) => {
          entered();
          await targetGate;
          return original(...args);
        });
        tokenListener({ updateToken: token, bundleId: 'com.im.codes' });
        await enteredTargets;
      }
      let drained = false;
      const drain = registry.waitForInFlightPushRegistrations().then(() => { drained = true; });
      // APNs must keep progressing independently while the optional LA getter
      // or pre-dispatch storage read remains held behind an explicit barrier.
      await pushListeners.registration({ value: 'apns-pipeline' });
      expect(drained).toBe(false);
      releaseGetter({ updateToken: token, bundleId: 'com.im.codes' });
      releaseTargets?.();
      await Promise.all([drain, resync]);
      const targets = await registry.getRegisteredLiveActivityTargets(serverUrl, 'user-pipeline');
      expect(targets.some((target) => target.token === token && target.confirmed)).toBe(true);
    } finally {
      releaseGetter(null);
      releaseTargets?.();
      targetsSpy?.mockRestore();
      await push.stopAndroidBackgroundPushOnLogout();
      vi.unstubAllGlobals();
    }
  });

  it('registers ActivityKit Live Activity tokens via ImcodesPro on iOS and unregisters them on account switch', async () => {
    const updateTok = 'a'.repeat(64);
    const ptsTok = 'b'.repeat(128);
    const newUpdateTok = 'c'.repeat(64);
    let tokenListener: ((payload: Record<string, unknown>) => void) | null = null;
    const removeListenerSpy = vi.fn(async () => undefined);

    const fetchSpy = vi.fn(async () => new Response(JSON.stringify({ ok: true }), { status: 200 }));
    vi.stubGlobal('fetch', fetchSpy);
    (globalThis as Record<string, unknown>).Capacitor = {
      isNativePlatform: () => true,
      getPlatform: () => 'ios',
      Plugins: {
        ImcodesPro: {
          getLiveActivityPushTokens: vi.fn(async () => ({
            updateToken: updateTok,
            pushToStartToken: ptsTok,
            bundleId: 'com.im.codes',
            locale: 'zh-CN',
          })),
          addListener: vi.fn(async (eventName: string, cb: (payload: Record<string, unknown>) => void) => {
            if (eventName === 'liveActivityToken') tokenListener = cb;
            return { remove: removeListenerSpy };
          }),
        },
      },
    };

    try {
      const { initPushNotifications, preparePushNotificationsForAccountSwitch } = await import('../src/push-notifications.js');
      await initPushNotifications('key-user-a', 'https://app.im.codes/', 'user-a');

      await vi.waitFor(() => {
        const registerCalls = fetchSpy.mock.calls.filter(([url]) => String(url).includes('/api/push/live-activity/register'));
        expect(registerCalls).toHaveLength(2);
      });
      const registerCalls = fetchSpy.mock.calls.filter(([url]) => String(url).includes('/api/push/live-activity/register'));
      expect(JSON.parse(String((registerCalls[0]?.[1] as RequestInit).body))).toEqual({
        token: updateTok,
        tokenKind: 'update',
        bundleId: 'com.im.codes',
        locale: 'zh-CN',
        opId: expect.any(String),
      });
      expect(JSON.parse(String((registerCalls[1]?.[1] as RequestInit).body))).toEqual({
        token: ptsTok,
        tokenKind: 'push_to_start',
        bundleId: 'com.im.codes',
        locale: 'zh-CN',
        opId: expect.any(String),
      });

      // Live listener registers newly rotated update token AND invalidates previous update token while same account is active
      tokenListener?.({ updateToken: newUpdateTok, bundleId: 'com.im.codes', locale: 'en-US' });
      await vi.waitFor(() => {
        expect(fetchSpy.mock.calls.filter(([url]) => String(url).includes('/api/push/live-activity/register'))).toHaveLength(3);
        expect(fetchSpy.mock.calls.filter(([url]) => String(url).includes('/api/push/live-activity/unregister'))).toHaveLength(1);
      });
      const rotationUnreg = fetchSpy.mock.calls.find(([url]) => String(url).includes('/api/push/live-activity/unregister'));
      expect(JSON.parse(String((rotationUnreg?.[1] as RequestInit).body))).toEqual({
        token: updateTok,
        tokenKind: 'update',
      });

      // Swift invalidation shape clears remaining update token cleanly
      tokenListener?.({ token: '', tokenKind: 'update', valid: false, invalidated: true, bundleId: 'com.im.codes' });
      await vi.waitFor(() => {
        expect(fetchSpy.mock.calls.filter(([url]) => String(url).includes('/api/push/live-activity/unregister'))).toHaveLength(2);
      });

      // Account switch unregisters remaining departing user token (ptsTok) cleanly
      fetchSpy.mockClear();
      const result = await preparePushNotificationsForAccountSwitch({
        serverUrl: 'https://app.im.codes',
        fromUserId: 'user-a',
        fromApiKey: 'key-user-a',
      });
      expect(result).toEqual({ ok: true });
      const unregisterCalls = fetchSpy.mock.calls.filter(([url]) => String(url).includes('/api/push/live-activity/unregister'));
      expect(unregisterCalls).toHaveLength(1);
      expect(JSON.parse(String((unregisterCalls[0]?.[1] as RequestInit).body))).toEqual({
        token: ptsTok,
        tokenKind: 'push_to_start',
      });
      expect(removeListenerSpy).toHaveBeenCalledTimes(1);

      // Late native event after account switch teardown is ignored
      fetchSpy.mockClear();
      tokenListener?.({ updateToken: 'd'.repeat(64) });
      await Promise.resolve();
      expect(fetchSpy).not.toHaveBeenCalled();
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it('silently tolerates 404 from older servers lacking live-activity endpoints', async () => {
    const fetchSpy = vi.fn(async () => new Response('Not Found', { status: 404 }));
    vi.stubGlobal('fetch', fetchSpy);
    (globalThis as Record<string, unknown>).Capacitor = {
      isNativePlatform: () => true,
      getPlatform: () => 'ios',
      Plugins: {
        ImcodesPro: {
          getLiveActivityPushTokens: vi.fn(async () => ({
            updateToken: 'e'.repeat(64),
          })),
        },
      },
    };

    try {
      const { initPushNotifications, preparePushNotificationsForAccountSwitch } = await import('../src/push-notifications.js');
      await expect(initPushNotifications('key-old', 'https://legacy.im.codes/', 'user-old')).resolves.toBeUndefined();
      await vi.waitFor(() => {
        expect(fetchSpy.mock.calls.some(([url]) => String(url).includes('/api/push/live-activity/register'))).toBe(true);
      });
      await expect(preparePushNotificationsForAccountSwitch({
        serverUrl: 'https://legacy.im.codes',
        fromUserId: 'user-old',
        fromApiKey: 'key-old',
        requireConfirmed: true,
      })).resolves.toEqual({ ok: true });
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it('never blocks APNs registration or account switch on hung optional plugin/network, and rejects confirmed switch when DELETE fails', async () => {
    const hungToken = 'f'.repeat(64);
    const ptsToken = '9'.repeat(64);
    const aborts: number[] = [];

    const fetchSpy = vi.fn((url: string, init?: RequestInit) => {
      const u = String(url);
      if (u.includes('/api/push/live-activity/register')) {
        return new Promise<Response>((_resolve, reject) => {
          init?.signal?.addEventListener('abort', () => {
            aborts.push(1);
            reject(new DOMException('Aborted', 'AbortError'));
          });
        });
      }
      if (u.includes('/api/push/live-activity/unregister')) {
        return Promise.resolve(new Response('Server Error', { status: 500 }));
      }
      return Promise.resolve(new Response(JSON.stringify({ ok: true }), { status: 200 }));
    });
    vi.stubGlobal('fetch', fetchSpy);

    // Case 1: Hung plugin getter must NOT block PushNotifications.register()
    (globalThis as Record<string, unknown>).Capacitor = {
      isNativePlatform: () => true,
      getPlatform: () => 'ios',
      Plugins: {
        ImcodesPro: {
          getLiveActivityPushTokens: vi.fn(() => new Promise(() => {})),
        },
      },
    };

    try {
      const {
        initPushNotifications,
        preparePushNotificationsForAccountSwitch,
        setLiveActivitySyncTimeoutMsForTesting,
      } = await import('../src/push-notifications.js');
      setLiveActivitySyncTimeoutMsForTesting(30);

      await initPushNotifications('key-hung', 'https://hung.im.codes/', 'user-hung');
      expect(pushRegisterMock).toHaveBeenCalledTimes(1);

      // Case 2: Hung Live Activity POST must be aborted on account switch, and DELETE 500 must fail requireConfirmed
      vi.resetModules();
      pushRegisterMock.mockClear();
      (globalThis as Record<string, unknown>).Capacitor = {
        isNativePlatform: () => true,
        getPlatform: () => 'ios',
        Plugins: {
          ImcodesPro: {
            getLiveActivityPushTokens: vi.fn(async () => ({
              updateToken: hungToken,
              pushToStartToken: ptsToken,
            })),
          },
        },
      };

      const mod2 = await import('../src/push-notifications.js');
      mod2.setLiveActivitySyncTimeoutMsForTesting(30);
      await mod2.initPushNotifications('key-abort', 'https://abort.im.codes/', 'user-abort');
      expect(pushRegisterMock).toHaveBeenCalledTimes(1);

      await vi.waitFor(() => {
        expect(fetchSpy.mock.calls.filter(([u]) => String(u).includes('/api/push/live-activity/register')).length).toBeGreaterThanOrEqual(2);
      });

      const switchRes = await mod2.preparePushNotificationsForAccountSwitch({
        serverUrl: 'https://abort.im.codes',
        fromUserId: 'user-abort',
        fromApiKey: 'key-abort',
        requireConfirmed: true,
      });
      expect(aborts.length).toBeGreaterThanOrEqual(2);
      expect(switchRes).toEqual({ ok: false, status: 500, error: 'live_activity_unregister_failed' });
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it('serializes concurrent multi-token Live Activity persistence and cleans both after simulated WebView restart + pending logout retry', async () => {
    const updateTok = '1'.repeat(64);
    const ptsTok = '2'.repeat(64);
    const asyncPrefs = new Map<string, string>();
    const delayedPrefsMock = {
      get: vi.fn(async ({ key }: { key: string }) => {
        await new Promise((r) => setTimeout(r, 5));
        return { value: asyncPrefs.get(key) ?? null };
      }),
      set: vi.fn(async ({ key, value }: { key: string; value: string }) => {
        await new Promise((r) => setTimeout(r, 5));
        asyncPrefs.set(key, value);
      }),
      remove: vi.fn(async ({ key }: { key: string }) => {
        await new Promise((r) => setTimeout(r, 5));
        asyncPrefs.delete(key);
      }),
    };
    vi.doMock('@capacitor/preferences', () => ({ Preferences: delayedPrefsMock }));

    try {
      const registry = await import('../src/push-token-registry.js');
      registry.resetPushTokenRegistryForTests();

      // Parallel bucket writes MUST preserve both tokens atomically
      await Promise.all([
        registry.recordRegisteredLiveActivityTarget({
          token: updateTok,
          tokenKind: 'update',
          bundleId: 'com.im.codes',
          serverUrl: 'https://restart.im.codes',
          userId: 'user-r1',
          generation: 1,
        }),
        registry.recordRegisteredLiveActivityTarget({
          token: ptsTok,
          tokenKind: 'push_to_start',
          bundleId: 'com.im.codes',
          serverUrl: 'https://restart.im.codes',
          userId: 'user-r1',
          generation: 1,
        }),
      ]);

      // Record pending logout retry item (simulating clearAllSavedAccounts after failed logout DELETE)
      await registry.recordPendingPushUnregister({
        targetKind: 'live_activity',
        liveActivityTokenKind: 'update',
        serverUrl: 'https://restart.im.codes',
        userId: 'user-r1',
        token: updateTok,
        platform: 'ios',
        apiKey: 'departed-api-key',
      });
      await registry.recordPendingPushUnregister({
        targetKind: 'live_activity',
        liveActivityTokenKind: 'push_to_start',
        serverUrl: 'https://restart.im.codes',
        userId: 'user-r1',
        token: ptsTok,
        platform: 'ios',
        apiKey: 'departed-api-key',
      });

      // Simulate cold WebView restart by resetting all in-memory maps while keeping Preferences storage intact
      vi.resetModules();
      vi.doMock('@capacitor/preferences', () => ({ Preferences: delayedPrefsMock }));

      const fetchSpy = vi.fn(async () => new Response(JSON.stringify({ ok: true }), { status: 200 }));
      vi.stubGlobal('fetch', fetchSpy);

      const { preparePushNotificationsForAccountSwitch } = await import('../src/push-account-switch.js');
      const switchRes = await preparePushNotificationsForAccountSwitch({
        serverUrl: 'https://restart.im.codes',
        requireConfirmed: true,
      });
      expect(switchRes).toEqual({ ok: true });

      const unregTokens = fetchSpy.mock.calls
        .filter(([u]) => String(u).includes('/api/push/live-activity/unregister'))
        .map(([, init]) => JSON.parse(String((init as RequestInit).body)).token)
        .sort();
      expect(unregTokens).toEqual([updateTok, ptsTok].sort());
    } finally {
      vi.doUnmock('@capacitor/preferences');
      vi.unstubAllGlobals();
    }
  });

  it('ignores stale getNativeProLiveActivityPushTokens responses that resolve after newer liveActivityToken listener rotations', async () => {
    const oldUpdate = '1'.repeat(64);
    const newUpdate = '2'.repeat(64);
    const ptsTok = '3'.repeat(64);
    let resolveGetter: ((val: { bundleId: string; updateToken?: string; pushToStartToken?: string }) => void) | null = null;
    let listenerCb: ((payload: Record<string, unknown>) => void) | null = null;
    const postTokens: Array<{ token: string; tokenKind: string }> = [];

    vi.stubGlobal('fetch', vi.fn(async (url: string, init?: RequestInit) => {
      if (String(url).includes('/api/push/live-activity/register')) {
        const body = JSON.parse(String(init?.body ?? '{}')) as { token: string; tokenKind: string };
        postTokens.push(body);
      }
      return new Response(JSON.stringify({ ok: true }), { status: 200 });
    }));
    vi.resetModules();
    pushRegisterMock.mockClear();
    (globalThis as Record<string, unknown>).Capacitor = {
      isNativePlatform: () => true,
      getPlatform: () => 'ios',
      Plugins: {
        ImcodesPro: {
          getLiveActivityPushTokens: vi.fn(() => new Promise((resolve) => {
            resolveGetter = resolve as typeof resolveGetter;
          })),
          addListener: vi.fn(async (eventName: string, cb: (payload: Record<string, unknown>) => void) => {
            if (eventName === 'liveActivityToken') listenerCb = cb;
            return { remove: vi.fn(async () => {}) };
          }),
        },
      },
    };

    try {
      const mod = await import('../src/push-notifications.js');
      const registry = await import('../src/push-token-registry.js');
      registry.resetPushTokenRegistryForTests();

      await mod.initPushNotifications('key-seq', 'https://seq.im.codes', 'user-seq');
      await vi.waitFor(() => {
        expect(listenerCb).not.toBeNull();
        expect(resolveGetter).not.toBeNull();
      });

      // Listener emits newer rotated update token before delayed getter resolves
      listenerCb!({ token: newUpdate, tokenKind: 'update', bundleId: 'com.im.codes', valid: true });
      await vi.waitFor(() => {
        expect(postTokens.some((p) => p.token === newUpdate && p.tokenKind === 'update')).toBe(true);
      });

      // Stale getter resolves with old updateToken + valid pushToStartToken
      resolveGetter!({ bundleId: 'com.im.codes', updateToken: oldUpdate, pushToStartToken: ptsTok });
      await vi.waitFor(() => {
        expect(postTokens.some((p) => p.token === ptsTok && p.tokenKind === 'push_to_start')).toBe(true);
      });

      expect(postTokens.some((p) => p.token === oldUpdate)).toBe(false);
      const stored = await registry.getRegisteredLiveActivityTargets('https://seq.im.codes', 'user-seq');
      expect(stored.map((t) => t.token).sort()).toEqual([newUpdate, ptsTok].sort());
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it('unregisters all Live Activity and push tokens before revoking scope API keys and retains credentials across retryable DELETE failures', async () => {
    const laTok = '4'.repeat(64);
    const pushTok = 'fcm-tok-order';
    const asyncPrefs = new Map<string, string>();
    vi.doMock('@capacitor/preferences', () => ({
      Preferences: {
        get: vi.fn(async ({ key }: { key: string }) => ({ value: asyncPrefs.get(key) ?? null })),
        set: vi.fn(async ({ key, value }: { key: string; value: string }) => { asyncPrefs.set(key, value); }),
        remove: vi.fn(async ({ key }: { key: string }) => { asyncPrefs.delete(key); }),
      },
    }));

    const callOrder: string[] = [];
    let failLaDelete = true;
    vi.stubGlobal('fetch', vi.fn(async (url: string) => {
      const u = String(url);
      if (u.includes('/api/push/live-activity/unregister')) {
        callOrder.push('la_delete');
        if (failLaDelete) return new Response('Server Error', { status: 500 });
        return new Response(JSON.stringify({ ok: true }), { status: 200 });
      }
      if (u.includes('/api/push/unregister')) {
        callOrder.push('push_delete');
        return new Response(JSON.stringify({ ok: true }), { status: 200 });
      }
      if (u.includes('/api/auth/user/me/keys/key-order-1')) {
        callOrder.push('key_revoke');
        return new Response(JSON.stringify({ ok: true }), { status: 200 });
      }
      return new Response(JSON.stringify({ ok: true }), { status: 200 });
    }));

    try {
      vi.resetModules();
      delete (globalThis as Record<string, unknown>).Capacitor;
      const mod = await import('../src/push-notifications.js');
      const registry = await import('../src/push-token-registry.js');
      registry.resetPushTokenRegistryForTests();

      await registry.recordRegisteredLiveActivityTarget({
        token: laTok,
        tokenKind: 'update',
        bundleId: 'com.im.codes',
        serverUrl: 'https://order.im.codes',
        userId: 'user-order',
        generation: 1,
        confirmed: true,
      });
      await registry.recordRegisteredPushTarget({
        token: pushTok,
        platform: 'ios',
        serverUrl: 'https://order.im.codes',
        userId: 'user-order',
        generation: 1,
        revokeKeyId: 'key-order-1',
      });

      // Retry #1: LA DELETE fails (500), push DELETE succeeds -> scope API key MUST NOT be revoked yet
      const first = await mod.preparePushNotificationsForAccountSwitch({
        serverUrl: 'https://order.im.codes',
        fromUserId: 'user-order',
        fromApiKey: 'secret-key-order',
        requireConfirmed: true,
      });
      expect(first).toEqual({ ok: false, status: 500, error: 'live_activity_unregister_failed' });
      expect(callOrder).toEqual(['la_delete', 'push_delete']);
      expect(callOrder).not.toContain('key_revoke');

      // Retry #2: LA DELETE succeeds (200) -> key revocation proceeds ONLY AFTER LA DELETE succeeds
      callOrder.length = 0;
      failLaDelete = false;
      const second = await mod.preparePushNotificationsForAccountSwitch({
        serverUrl: 'https://order.im.codes',
        fromUserId: 'user-order',
        fromApiKey: 'secret-key-order',
        requireConfirmed: true,
      });
      expect(second).toEqual({ ok: true });
      expect(callOrder).toEqual(['la_delete', 'key_revoke']);
    } finally {
      vi.doUnmock('@capacitor/preferences');
      vi.unstubAllGlobals();
    }
  });

  it('waits boundedly for delayed POST /register before DELETE, rejects confirmed teardown if POST timed out before DELETE 200, and preserves confirmed targets across non-404 4xx errors', async () => {
    const slowTok = '5'.repeat(64);
    const hungTok = '6'.repeat(64);
    const rejectedTok = '7'.repeat(64);
    const events: string[] = [];

    try {
      // 1. Delayed 40ms POST finishes cleanly before DELETE when within bounded timeout
      vi.resetModules();
      let activeTok = slowTok;
      pushRegisterMock.mockClear();
      (globalThis as Record<string, unknown>).Capacitor = {
        isNativePlatform: () => true,
        getPlatform: () => 'ios',
        Plugins: {
          ImcodesPro: {
            getLiveActivityPushTokens: vi.fn(async () => ({
              bundleId: 'com.im.codes',
              updateToken: activeTok,
            })),
          },
        },
      };
      vi.stubGlobal('fetch', vi.fn(async (url: string) => {
        const u = String(url);
        if (u.includes('/api/push/live-activity/register')) {
          events.push('slow_post_started');
          await new Promise((r) => setTimeout(r, 40));
          events.push('slow_post_200');
          return new Response(JSON.stringify({ ok: true }), { status: 200 });
        }
        if (u.includes('/api/push/live-activity/unregister')) {
          events.push('slow_delete_200');
          return new Response(JSON.stringify({ ok: true }), { status: 200 });
        }
        return new Response(JSON.stringify({ ok: true }), { status: 200 });
      }));

      const mod = await import('../src/push-notifications.js');
      const registry = await import('../src/push-token-registry.js');
      registry.resetPushTokenRegistryForTests();
      mod.setLiveActivitySyncTimeoutMsForTesting(300);

      await mod.initPushNotifications('key-delay', 'https://delay.im.codes', 'user-delay');
      await vi.waitFor(() => expect(events).toContain('slow_post_started'));
      const cleanSwitch = await mod.preparePushNotificationsForAccountSwitch({
        serverUrl: 'https://delay.im.codes',
        fromUserId: 'user-delay',
        fromApiKey: 'key-delay',
        requireConfirmed: true,
      });
      expect(cleanSwitch).toEqual({ ok: true });
      expect(events).toEqual(['slow_post_started', 'slow_post_200', 'slow_delete_200']);

      // 2. Unknown-outcome POST timeout:
      // (a) Un-fenced DELETE 200 (missing fencedOpIds echo) keeps rejecting requireConfirmed across retries.
      // (b) Server-fenced DELETE 200 ({ ok: true, fencedOpIds }) confirms immediately and blocks late delayed commit while allowing fresh ops.
      vi.resetModules();
      events.length = 0;
      activeTok = hungTok;
      let allowNextPost = true;
      let echoFenceOnDelete = false;
      const serverTokens = new Set<string>();
      const serverFencedOpIds = new Set<string>();
      let releaseDelayedServerCommit: (() => void) | null = null;
      const delayedServerCommitDone = new Promise<void>((resolve) => {
        releaseDelayedServerCommit = resolve;
      });
      let delayedOpCommitted = false;

      vi.stubGlobal('fetch', vi.fn((url: string, init?: RequestInit) => {
        const u = String(url);
        if (u.includes('/api/push/live-activity/register')) {
          const body = JSON.parse(String(init?.body ?? '{}')) as { token: string; opId?: string };
          events.push(`post_started:${body.opId ?? 'none'}`);
          if (body.token === hungTok && body.opId && !delayedOpCommitted) {
            void delayedServerCommitDone.then(() => {
              if (!serverFencedOpIds.has(body.opId!)) {
                serverTokens.add(body.token);
              }
              delayedOpCommitted = true;
            });
            return new Promise<Response>((_resolve, reject) => {
              init?.signal?.addEventListener('abort', () => {
                events.push(`post_aborted:${body.opId}`);
                reject(new DOMException('Aborted', 'AbortError'));
              });
            });
          }
          if (body.opId && serverFencedOpIds.has(body.opId)) {
            return Promise.resolve(new Response(JSON.stringify({ error: 'operation_fenced', fenced: true }), { status: 409 }));
          }
          serverTokens.add(body.token);
          return Promise.resolve(new Response(JSON.stringify({ ok: true }), { status: 200 }));
        }
        if (u.includes('/api/push/live-activity/unregister')) {
          const body = JSON.parse(String(init?.body ?? '{}')) as { token?: string; fencedOpIds?: string[] };
          events.push(`delete_200:${(body.fencedOpIds ?? []).length}`);
          if (body.token) serverTokens.delete(body.token);
          if (echoFenceOnDelete) {
            for (const opId of body.fencedOpIds ?? []) serverFencedOpIds.add(opId);
            return Promise.resolve(new Response(JSON.stringify({ ok: true, fencedOpIds: body.fencedOpIds ?? [] }), { status: 200 }));
          }
          return Promise.resolve(new Response(JSON.stringify({ ok: true }), { status: 200 }));
        }
        return Promise.resolve(new Response(JSON.stringify({ ok: true }), { status: 200 }));
      }));

      const modUnsettled = await import('../src/push-notifications.js');
      const regUnsettled = await import('../src/push-token-registry.js');
      regUnsettled.resetPushTokenRegistryForTests();
      modUnsettled.setLiveActivitySyncTimeoutMsForTesting(30);

      await modUnsettled.initPushNotifications('key-unsettled', 'https://unsettled.im.codes', 'user-unsettled');
      await vi.waitFor(() => expect(events.some((e) => e.startsWith('post_started:'))).toBe(true));

      // (a) Without server fence confirmation, BOTH Attempt #1 and Attempt #2 MUST fail requireConfirmed and retain unsettled opId
      const firstUnfenced = await modUnsettled.preparePushNotificationsForAccountSwitch({
        serverUrl: 'https://unsettled.im.codes',
        fromUserId: 'user-unsettled',
        fromApiKey: 'key-unsettled',
        requireConfirmed: true,
      });
      expect(firstUnfenced).toEqual({ ok: false, error: 'live_activity_register_unconfirmed' });
      const secondUnfenced = await modUnsettled.preparePushNotificationsForAccountSwitch({
        serverUrl: 'https://unsettled.im.codes',
        fromUserId: 'user-unsettled',
        fromApiKey: 'key-unsettled',
        requireConfirmed: true,
      });
      expect(secondUnfenced).toEqual({ ok: false, error: 'live_activity_register_unconfirmed' });
      expect((await regUnsettled.getRegisteredLiveActivityTargets('https://unsettled.im.codes', 'user-unsettled'))[0]?.unsettledRegisterOpIds?.length).toBe(1);

      // (b) With server fence confirmation, DELETE echoes fencedOpIds and confirms immediately; delayed earlier POST cannot resurrect
      echoFenceOnDelete = true;
      const fencedSwitch = await modUnsettled.preparePushNotificationsForAccountSwitch({
        serverUrl: 'https://unsettled.im.codes',
        fromUserId: 'user-unsettled',
        fromApiKey: 'key-unsettled',
        requireConfirmed: true,
      });
      expect(fencedSwitch).toEqual({ ok: true });
      expect(await regUnsettled.getRegisteredLiveActivityTargets('https://unsettled.im.codes', 'user-unsettled')).toEqual([]);

      // Delayed earlier server transaction runs AFTER confirmed teardown -> fenced out, 0 server tokens remain
      releaseDelayedServerCommit!();
      await vi.waitFor(() => expect(delayedOpCommitted).toBe(true));
      expect(serverTokens.has(hungTok)).toBe(false);

      // New legitimate registration on same token generates a fresh opId -> succeeds cleanly
      modUnsettled.setLiveActivitySyncTimeoutMsForTesting(300);
      await modUnsettled.initPushNotifications('key-unsettled', 'https://unsettled.im.codes', 'user-unsettled');
      await vi.waitFor(() => expect(serverTokens.has(hungTok)).toBe(true));

      // Rotation / invalidation unregister uses the exact same fence rule
      let rotationListener: ((p: Record<string, unknown>) => void) | null = null;
      vi.resetModules();
      regUnsettled.resetPushTokenRegistryForTests();
      echoFenceOnDelete = false;
      serverFencedOpIds.clear();
      serverTokens.clear();
      (globalThis as Record<string, unknown>).Capacitor = {
        isNativePlatform: () => true,
        getPlatform: () => 'ios',
        Plugins: {
          ImcodesPro: {
            getLiveActivityPushTokens: vi.fn(async () => ({ bundleId: 'com.im.codes', updateToken: hungTok })),
            addListener: vi.fn(async (evt: string, cb: (p: Record<string, unknown>) => void) => {
              if (evt === 'liveActivityToken') rotationListener = cb;
              return { remove: vi.fn(async () => {}) };
            }),
          },
        },
      };
      vi.stubGlobal('fetch', vi.fn((url: string, init?: RequestInit) => {
        const u = String(url);
        if (u.includes('/api/push/live-activity/register')) {
          return Promise.resolve(new Response('Temporary outage', { status: 503 }));
        }
        if (u.includes('/api/push/live-activity/unregister')) {
          const body = JSON.parse(String(init?.body ?? '{}')) as { fencedOpIds?: string[] };
          if (echoFenceOnDelete) {
            return Promise.resolve(new Response(JSON.stringify({ ok: true, fencedOpIds: body.fencedOpIds ?? [] }), { status: 200 }));
          }
          return Promise.resolve(new Response(JSON.stringify({ ok: true }), { status: 200 }));
        }
        return Promise.resolve(new Response(JSON.stringify({ ok: true }), { status: 200 }));
      }));
      const modRot = await import('../src/push-notifications.js');
      const regRot = await import('../src/push-token-registry.js');
      regRot.resetPushTokenRegistryForTests();
      modRot.setLiveActivitySyncTimeoutMsForTesting(300);
      await modRot.initPushNotifications('key-rot', 'https://rot.im.codes', 'user-rot');
      await vi.waitFor(async () => {
        const list = await regRot.getRegisteredLiveActivityTargets('https://rot.im.codes', 'user-rot');
        expect(list[0]?.unsettledRegisterOpIds?.length).toBe(1);
      });
      // Invalidate token while server lacks fence confirmation -> target stays tracked
      rotationListener!({ token: '', tokenKind: 'update', bundleId: 'com.im.codes', valid: false, invalidated: true });
      await new Promise((r) => setTimeout(r, 30));
      expect((await regRot.getRegisteredLiveActivityTargets('https://rot.im.codes', 'user-rot')).length).toBe(1);
      // Invalidate again once server echoes fencedOpIds -> cleared cleanly
      echoFenceOnDelete = true;
      rotationListener!({ token: '', tokenKind: 'update', bundleId: 'com.im.codes', valid: false, invalidated: true });
      await vi.waitFor(async () => {
        expect(await regRot.getRegisteredLiveActivityTargets('https://rot.im.codes', 'user-rot')).toEqual([]);
      });

      // 3. Previously confirmed token receiving subsequent 403 MUST remain registered locally; unconfirmed 400 IS dropped
      vi.resetModules();
      regUnsettled.resetPushTokenRegistryForTests();
      let postStatus = 200;
      activeTok = slowTok;
      (globalThis as Record<string, unknown>).Capacitor = {
        isNativePlatform: () => true,
        getPlatform: () => 'ios',
        Plugins: {
          ImcodesPro: {
            getLiveActivityPushTokens: vi.fn(async () => ({
              bundleId: 'com.im.codes',
              updateToken: activeTok,
            })),
          },
        },
      };
      vi.stubGlobal('fetch', vi.fn(async () => new Response(allowNextPost ? JSON.stringify({ ok: true }) : 'forbidden', { status: postStatus })));

      const mod4xx = await import('../src/push-notifications.js');
      const reg4xx = await import('../src/push-token-registry.js');
      reg4xx.resetPushTokenRegistryForTests();
      mod4xx.setLiveActivitySyncTimeoutMsForTesting(300);

      // Confirm slowTok (200)
      await mod4xx.initPushNotifications('key-4xx', 'https://4xx.im.codes', 'user-4xx');
      await vi.waitFor(async () => {
        const list = await reg4xx.getRegisteredLiveActivityTargets('https://4xx.im.codes', 'user-4xx');
        expect(list.some((t) => t.token === slowTok && t.confirmed === true)).toBe(true);
      });

      // Re-init returns 403 -> slowTok MUST stay preserved locally because it was previously confirmed
      allowNextPost = false;
      postStatus = 403;
      await mod4xx.initPushNotifications('key-4xx', 'https://4xx.im.codes', 'user-4xx');
      await new Promise((r) => setTimeout(r, 30));
      const after403 = await reg4xx.getRegisteredLiveActivityTargets('https://4xx.im.codes', 'user-4xx');
      expect(after403.some((t) => t.token === slowTok && t.confirmed === true)).toBe(true);

      // Fresh never-confirmed rejectedTok receiving 400 IS dropped
      activeTok = rejectedTok;
      postStatus = 400;
      await mod4xx.initPushNotifications('key-4xx', 'https://4xx.im.codes', 'user-4xx');
      await new Promise((r) => setTimeout(r, 30));
      const after400 = await reg4xx.getRegisteredLiveActivityTargets('https://4xx.im.codes', 'user-4xx');
      expect(after400.some((t) => t.token === rejectedTok)).toBe(false);
    } finally {
      const modReset = await import('../src/push-notifications.js').catch(() => null);
      modReset?.setLiveActivitySyncTimeoutMsForTesting(10_000);
      vi.unstubAllGlobals();
    }
  });

  it('preserves cold-started persisted unsettled opIds across memory reset, new POST 200 ACK, and 32-op capacity until fenced DELETE', async () => {
    const tok = '8'.repeat(64);
    const asyncPrefs = new Map<string, string>();
    vi.doMock('@capacitor/preferences', () => ({
      Preferences: {
        get: vi.fn(async ({ key }: { key: string }) => ({ value: asyncPrefs.get(key) ?? null })),
        set: vi.fn(async ({ key, value }: { key: string; value: string }) => { asyncPrefs.set(key, value); }),
        remove: vi.fn(async ({ key }: { key: string }) => { asyncPrefs.delete(key); }),
      },
    }));

    const sentRegisterOpIds: string[] = [];
    const fencedByDelete: string[] = [];
    let registerStatus = 503;

    try {
      (globalThis as Record<string, unknown>).Capacitor = {
        isNativePlatform: () => true,
        getPlatform: () => 'ios',
        Plugins: {
          ImcodesPro: {
            getLiveActivityPushTokens: vi.fn(async () => ({ bundleId: 'com.im.codes', updateToken: tok })),
          },
        },
      };
      vi.stubGlobal('fetch', vi.fn(async (url: string, init?: RequestInit) => {
        const u = String(url);
        if (u.includes('/api/push/live-activity/register')) {
          const body = JSON.parse(String(init?.body ?? '{}')) as { opId?: string };
          if (body.opId) sentRegisterOpIds.push(body.opId);
          return new Response(JSON.stringify({ ok: registerStatus === 200 }), { status: registerStatus });
        }
        if (u.includes('/api/push/live-activity/unregister')) {
          const body = JSON.parse(String(init?.body ?? '{}')) as { fencedOpIds?: string[] };
          for (const id of body.fencedOpIds ?? []) fencedByDelete.push(id);
          return new Response(JSON.stringify({ ok: true, fencedOpIds: body.fencedOpIds ?? [] }), { status: 200 });
        }
        return new Response(JSON.stringify({ ok: true }), { status: 200 });
      }));

      // Boot 1: POST fails with 503 -> oldOpId persisted in Preferences
      vi.resetModules();
      const mod1 = await import('../src/push-notifications.js');
      const reg1 = await import('../src/push-token-registry.js');
      reg1.resetPushTokenRegistryForTests();
      mod1.setLiveActivitySyncTimeoutMsForTesting(300);
      await mod1.initPushNotifications('key-cold', 'https://cold.im.codes', 'user-cold');
      await vi.waitFor(async () => {
        const targets = await reg1.getRegisteredLiveActivityTargets('https://cold.im.codes', 'user-cold');
        expect(targets[0]?.unsettledRegisterOpIds?.length).toBe(1);
      });
      const oldOpId = sentRegisterOpIds[0]!;
      expect(typeof oldOpId).toBe('string');

      // Simulated WebView restart: wipe ALL in-memory maps while asyncPrefs stays intact
      vi.resetModules();
      reg1.resetPushTokenRegistryForTests();
      registerStatus = 200;

      // Boot 2: fresh POST succeeds (200) for newOpId -> MUST remove only newOpId and retain persisted oldOpId
      const mod2 = await import('../src/push-notifications.js');
      const reg2 = await import('../src/push-token-registry.js');
      reg2.resetPushTokenRegistryForTests();
      mod2.setLiveActivitySyncTimeoutMsForTesting(300);
      await mod2.initPushNotifications('key-cold', 'https://cold.im.codes', 'user-cold');
      await vi.waitFor(() => expect(sentRegisterOpIds.length).toBeGreaterThanOrEqual(2));
      await vi.waitFor(async () => {
        const targets = await reg2.getRegisteredLiveActivityTargets('https://cold.im.codes', 'user-cold');
        expect(targets[0]?.confirmed).toBe(true);
      });
      const afterBoot2 = await reg2.getRegisteredLiveActivityTargets('https://cold.im.codes', 'user-cold');
      expect(afterBoot2[0]?.unsettledRegisterOpIds).toEqual([oldOpId]);

      // Capacity boundary (32): filling to 32 pauses 33rd attempt without truncating oldOpId
      for (let i = 1; i < 32; i += 1) {
        const added = await reg2.markLiveActivityRegisterAttemptStarted(
          { token: tok, tokenKind: 'update', serverUrl: 'https://cold.im.codes', userId: 'user-cold', generation: 0 },
          `la_cap_${i}`,
        );
        expect(added.started).toBe(true);
      }
      const overflow = await reg2.markLiveActivityRegisterAttemptStarted(
        { token: tok, tokenKind: 'update', serverUrl: 'https://cold.im.codes', userId: 'user-cold', generation: 0 },
        'la_overflow_33',
      );
      expect(overflow).toEqual({ started: false, atCapacity: true, remainingUnsettled: 32 });
      const atCap = await reg2.getRegisteredLiveActivityTargets('https://cold.im.codes', 'user-cold');
      expect(atCap[0]?.unsettledRegisterOpIds).toContain(oldOpId);
      expect(atCap[0]?.unsettledRegisterOpIds).toHaveLength(32);

      // Account switch DELETE fences all 32 opIds cleanly (including oldOpId) and clears storage
      const switchRes = await mod2.preparePushNotificationsForAccountSwitch({
        serverUrl: 'https://cold.im.codes',
        fromUserId: 'user-cold',
        fromApiKey: 'key-cold',
        requireConfirmed: true,
      });
      expect(switchRes).toEqual({ ok: true });
      expect(fencedByDelete).toContain(oldOpId);
      expect(fencedByDelete).toHaveLength(32);
      expect(await reg2.getRegisteredLiveActivityTargets('https://cold.im.codes', 'user-cold')).toEqual([]);
    } finally {
      vi.doUnmock('@capacitor/preferences');
      vi.unstubAllGlobals();
    }
  });

  it('aborts hung DELETE fence JSON body reads under the bounded request deadline without clearing unsettled opIds', async () => {
    const tok = '9'.repeat(64);
    try {
      vi.resetModules();
      (globalThis as Record<string, unknown>).Capacitor = {
        isNativePlatform: () => true,
        getPlatform: () => 'ios',
        Plugins: {
          ImcodesPro: {
            getLiveActivityPushTokens: vi.fn(async () => ({ bundleId: 'com.im.codes', updateToken: tok })),
          },
        },
      };
      let hangDeleteBody = true;
      vi.stubGlobal('fetch', vi.fn(async (url: string, init?: RequestInit) => {
        const u = String(url);
        if (u.includes('/api/push/live-activity/register')) {
          return new Response('Unavailable', { status: 503 });
        }
        if (u.includes('/api/push/live-activity/unregister')) {
          if (hangDeleteBody) {
            return new Response(new ReadableStream({ start() {} }), { status: 200 });
          }
          const body = JSON.parse(String(init?.body ?? '{}')) as { fencedOpIds?: string[] };
          return new Response(JSON.stringify({ ok: true, fencedOpIds: body.fencedOpIds ?? [] }), { status: 200 });
        }
        return new Response(JSON.stringify({ ok: true }), { status: 200 });
      }));

      const mod = await import('../src/push-notifications.js');
      const reg = await import('../src/push-token-registry.js');
      reg.resetPushTokenRegistryForTests();
      mod.setLiveActivitySyncTimeoutMsForTesting(30);

      await mod.initPushNotifications('key-body-hang', 'https://bodyhang.im.codes', 'user-body-hang');
      await vi.waitFor(async () => {
        const list = await reg.getRegisteredLiveActivityTargets('https://bodyhang.im.codes', 'user-body-hang');
        expect(list[0]?.unsettledRegisterOpIds?.length).toBe(1);
      });

      // DELETE returns 200 headers with a never-ending body stream -> MUST time out promptly and preserve unsettled opId!
      const startedAt = Date.now();
      const timedOutSwitch = await mod.preparePushNotificationsForAccountSwitch({
        serverUrl: 'https://bodyhang.im.codes',
        fromUserId: 'user-body-hang',
        fromApiKey: 'key-body-hang',
        requireConfirmed: true,
      });
      expect(Date.now() - startedAt).toBeLessThan(1000);
      expect(timedOutSwitch).toEqual({ ok: false, error: 'live_activity_register_unconfirmed' });
      const stillTracked = await reg.getRegisteredLiveActivityTargets('https://bodyhang.im.codes', 'user-body-hang');
      expect(stillTracked[0]?.unsettledRegisterOpIds?.length).toBe(1);

      // Once DELETE returns a complete fenced JSON body, retry completes cleanly
      hangDeleteBody = false;
      const okSwitch = await mod.preparePushNotificationsForAccountSwitch({
        serverUrl: 'https://bodyhang.im.codes',
        fromUserId: 'user-body-hang',
        fromApiKey: 'key-body-hang',
        requireConfirmed: true,
      });
      expect(okSwitch).toEqual({ ok: true });
      expect(await reg.getRegisteredLiveActivityTargets('https://bodyhang.im.codes', 'user-body-hang')).toEqual([]);
    } finally {
      const modReset = await import('../src/push-notifications.js').catch(() => null);
      modReset?.setLiveActivitySyncTimeoutMsForTesting(10_000);
      vi.unstubAllGlobals();
    }
  });

  it('prioritizes explicit imcodes_lang over OS locale during token registration and re-syncs when App language changes', async () => {
    const updateTok = 'e'.repeat(64);
    const ptsTok = 'f'.repeat(128);
    localStorage.setItem('imcodes_lang', 'ja');

    const fetchSpy = vi.fn(async () => new Response(JSON.stringify({ ok: true }), { status: 200 }));
    vi.stubGlobal('fetch', fetchSpy);
    (globalThis as Record<string, unknown>).Capacitor = {
      isNativePlatform: () => true,
      getPlatform: () => 'ios',
      Plugins: {
        ImcodesPro: {
          getLiveActivityPushTokens: vi.fn(async () => ({
            updateToken: updateTok,
            pushToStartToken: ptsTok,
            bundleId: 'com.im.codes',
            locale: 'zh-CN',
          })),
          addListener: vi.fn(async () => ({ remove: vi.fn(async () => undefined) })),
        },
      },
    };

    try {
      const { initPushNotifications, stopAndroidBackgroundPushOnLogout } = await import('../src/push-notifications.js');
      await initPushNotifications('key-lang', 'https://lang.im.codes', 'user-lang');

      await vi.waitFor(() => {
        const calls = fetchSpy.mock.calls.filter(([url]) => String(url).includes('/api/push/live-activity/register'));
        expect(calls).toHaveLength(2);
      });
      const initialCalls = fetchSpy.mock.calls.filter(([url]) => String(url).includes('/api/push/live-activity/register'));
      expect(JSON.parse(String((initialCalls[0]?.[1] as RequestInit).body)).locale).toBe('ja');
      expect(JSON.parse(String((initialCalls[1]?.[1] as RequestInit).body)).locale).toBe('ja');

      // Changing App built-in language triggers immediate Live Activity token locale re-registration.
      fetchSpy.mockClear();
      localStorage.setItem('imcodes_lang', 'ko');
      window.dispatchEvent(new CustomEvent('imcodes:languageChanged', { detail: 'ko' }));

      await vi.waitFor(() => {
        const resyncCalls = fetchSpy.mock.calls.filter(([url]) => String(url).includes('/api/push/live-activity/register'));
        expect(resyncCalls).toHaveLength(2);
      });
      const resyncCalls = fetchSpy.mock.calls.filter(([url]) => String(url).includes('/api/push/live-activity/register'));
      expect(JSON.parse(String((resyncCalls[0]?.[1] as RequestInit).body)).locale).toBe('ko');
      expect(JSON.parse(String((resyncCalls[1]?.[1] as RequestInit).body)).locale).toBe('ko');
      await stopAndroidBackgroundPushOnLogout();
    } finally {
      localStorage.removeItem('imcodes_lang');
      vi.unstubAllGlobals();
    }
  });

  it('forwards preferred locale to native Pro preferences on startup and languageChanged without overwriting mainSessionsOnly', async () => {
    const { resetNativeProLiveActivitySyncForTesting } = await import('../src/pro-extension.js');
    resetNativeProLiveActivitySyncForTesting();

    const setPrefMock = vi.fn(async () => undefined);
    const getPrefMock = vi.fn(async () => ({ mainSessionsOnly: false }));
    localStorage.setItem('imcodes_lang', 'ja');

    const fetchSpy = vi.fn(async () => new Response(JSON.stringify({ ok: true }), { status: 200 }));
    vi.stubGlobal('fetch', fetchSpy);
    (globalThis as Record<string, unknown>).Capacitor = {
      isNativePlatform: () => true,
      getPlatform: () => 'ios',
      Plugins: {
        ImcodesPro: {
          getLiveActivityPushTokens: vi.fn(async () => ({
            bundleId: 'com.im.codes',
            locale: 'zh-CN',
          })),
          getLiveActivityPreferences: getPrefMock,
          setLiveActivityPreferences: setPrefMock,
          addListener: vi.fn(async () => ({ remove: vi.fn(async () => undefined) })),
        },
      },
    };

    try {
      const { initPushNotifications, stopAndroidBackgroundPushOnLogout } = await import('../src/push-notifications.js');
      await initPushNotifications('key-pref-locale', 'https://pref-locale.im.codes', 'user-pref-locale');

      await vi.waitFor(() => {
        expect(setPrefMock).toHaveBeenCalledWith({ mainSessionsOnly: false, locale: 'ja' });
      });

      setPrefMock.mockClear();
      localStorage.setItem('imcodes_lang', 'ko');
      window.dispatchEvent(new CustomEvent('imcodes:languageChanged', { detail: 'ko' }));

      await vi.waitFor(() => {
        expect(setPrefMock).toHaveBeenCalledWith({ mainSessionsOnly: false, locale: 'ko' });
      });
      await stopAndroidBackgroundPushOnLogout();
    } finally {
      localStorage.removeItem('imcodes_lang');
      resetNativeProLiveActivitySyncForTesting();
      vi.unstubAllGlobals();
    }
  });

  it('honors explicit clear and per-kind token rotation/invalidation races during language resync without resurrecting stale tokens from ledger', async () => {
    const initialUpdateTok = '1'.repeat(64);
    const rotatedUpdateTok = '2'.repeat(64);
    const ptsTok = '3'.repeat(128);
    let tokenListener: ((payload: Record<string, unknown>) => void) | null = null;
    let resolveDelayedGetter: ((val: Record<string, unknown> | null) => void) | null = null;
    let useDelayedGetter = false;
    let getterSnapshot: Record<string, unknown> | null = {
      updateToken: initialUpdateTok,
      pushToStartToken: ptsTok,
      bundleId: 'com.im.codes',
      locale: 'en-US',
    };

    localStorage.setItem('imcodes_lang', 'ja');
    const fetchSpy = vi.fn(async () => new Response(JSON.stringify({ ok: true }), { status: 200 }));
    vi.stubGlobal('fetch', fetchSpy);
    (globalThis as Record<string, unknown>).Capacitor = {
      isNativePlatform: () => true,
      getPlatform: () => 'ios',
      Plugins: {
        ImcodesPro: {
          getLiveActivityPushTokens: vi.fn(() => {
            if (useDelayedGetter) {
              return new Promise<Record<string, unknown> | null>((resolve) => {
                resolveDelayedGetter = resolve;
              });
            }
            return Promise.resolve(getterSnapshot);
          }),
          addListener: vi.fn(async (eventName: string, cb: (payload: Record<string, unknown>) => void) => {
            if (eventName === 'liveActivityToken') tokenListener = cb;
            return { remove: vi.fn(async () => undefined) };
          }),
        },
      },
    };

    try {
      const { initPushNotifications, resyncNativeProLiveActivityLocale, stopAndroidBackgroundPushOnLogout } = await import('../src/push-notifications.js');
      await initPushNotifications('key-race', 'https://race.im.codes', 'user-race');

      await vi.waitFor(() => {
        expect(fetchSpy.mock.calls.filter(([url]) => String(url).includes('/api/push/live-activity/register'))).toHaveLength(2);
      });

      // 1. Delayed getter started on language change -> live listener rotates update token meanwhile -> stale getter updateToken is dropped!
      fetchSpy.mockClear();
      useDelayedGetter = true;
      localStorage.setItem('imcodes_lang', 'ko');
      const pendingResync = resyncNativeProLiveActivityLocale();
      await vi.waitFor(() => expect(resolveDelayedGetter).not.toBeNull());

      tokenListener?.({ updateToken: rotatedUpdateTok, bundleId: 'com.im.codes' });
      await vi.waitFor(() => {
        const reg = fetchSpy.mock.calls.filter(([url]) => String(url).includes('/api/push/live-activity/register'));
        expect(reg).toHaveLength(1);
        expect(JSON.parse(String((reg[0]?.[1] as RequestInit).body))).toMatchObject({
          token: rotatedUpdateTok,
          tokenKind: 'update',
          locale: 'ko',
        });
      });

      // Resolve delayed getter with old initialUpdateTok: only ptsTok re-registers; initialUpdateTok is NOT resurrected!
      resolveDelayedGetter!(getterSnapshot);
      await pendingResync;
      const regsAfterRace = fetchSpy.mock.calls
        .filter(([url]) => String(url).includes('/api/push/live-activity/register'))
        .map(([, init]) => JSON.parse(String((init as RequestInit).body)));
      expect(regsAfterRace.map((b) => b.token)).toEqual([rotatedUpdateTok, ptsTok]);
      expect(regsAfterRace.every((b) => b.locale === 'ko')).toBe(true);

      // 2. Explicit clear in native getter unregisters cleared kind and never resurrects from ledger; null getter is a safe no-op
      fetchSpy.mockClear();
      useDelayedGetter = false;
      getterSnapshot = { updateToken: null, pushToStartToken: ptsTok, bundleId: 'com.im.codes' };
      localStorage.setItem('imcodes_lang', 'es');
      await resyncNativeProLiveActivityLocale();

      const regsAfterClear = fetchSpy.mock.calls
        .filter(([url]) => String(url).includes('/api/push/live-activity/register'))
        .map(([, init]) => JSON.parse(String((init as RequestInit).body)));
      const unregsAfterClear = fetchSpy.mock.calls
        .filter(([url]) => String(url).includes('/api/push/live-activity/unregister'))
        .map(([, init]) => JSON.parse(String((init as RequestInit).body)));
      expect(regsAfterClear).toEqual([expect.objectContaining({ token: ptsTok, tokenKind: 'push_to_start', locale: 'es' })]);
      expect(unregsAfterClear).toEqual([{ token: rotatedUpdateTok, tokenKind: 'update' }]);

      fetchSpy.mockClear();
      getterSnapshot = null;
      await resyncNativeProLiveActivityLocale();
      expect(fetchSpy).not.toHaveBeenCalled();

      await stopAndroidBackgroundPushOnLogout();
    } finally {
      localStorage.removeItem('imcodes_lang');
      vi.unstubAllGlobals();
    }
  });
});

describe('clearDeliveredAskQuestionNotifications', () => {
  beforeEach(() => {
    vi.resetModules();
    pushGetDeliveredNotificationsMock.mockReset().mockResolvedValue({ notifications: [] });
    pushRemoveDeliveredNotificationsMock.mockReset().mockResolvedValue(undefined);
    (globalThis as Record<string, unknown>).Capacitor = {
      isNativePlatform: () => true,
      getPlatform: () => 'ios',
    };
  });

  it('removes only matching ask.question notifications by toolUseId, known older toolUseIds, or strict askTs < replyTs', async () => {
    const oldAsk = { id: 'n-old', data: { type: 'ask.question', serverId: 'srv-1', session: 'deck_a', toolUseId: 'tu-old', askTs: '1000' } };
    const newAsk = { id: 'n-new', data: { type: 'ask.question', serverId: 'srv-1', session: 'deck_a', toolUseId: 'tu-new', askTs: '2000' } };
    const equalTsAsk = { id: 'n-eq', data: { type: 'ask.question', serverId: 'srv-1', session: 'deck_a', toolUseId: 'tu-eq', askTs: '1500' } };
    const legacyNoTs = { id: 'n-legacy', data: { type: 'ask.question', serverId: 'srv-1', session: 'deck_a', toolUseId: 'tu-legacy' } };
    const nonBlockingTagged = { id: 'n-nonblock', data: { type: 'ask.question', serverId: 'srv-1', session: 'deck_a', toolUseId: 'tu-nb', askTs: '1000', nonBlocking: '1' } };
    const otherSession = { id: 'n-other-sess', data: { type: 'ask.question', serverId: 'srv-1', session: 'deck_b', toolUseId: 'tu-old', askTs: '1000' } };
    const otherServer = { id: 'n-other-srv', data: { type: 'ask.question', serverId: 'srv-2', session: 'deck_a', toolUseId: 'tu-old', askTs: '1000' } };
    const taskComplete = { id: 'n-complete', data: { type: 'session.idle', serverId: 'srv-1', session: 'deck_a', toolUseId: 'tu-old', askTs: '1000' } };
    const asyncCodex = { id: 'n-async', data: { type: 'ask.question', serverId: 'srv-1', session: 'deck_a', toolUseId: 'codex-async-question:1', askTs: '1000' } };

    pushGetDeliveredNotificationsMock.mockResolvedValue({
      notifications: [oldAsk, newAsk, equalTsAsk, legacyNoTs, nonBlockingTagged, otherSession, otherServer, taskComplete, asyncCodex],
    });

    const { clearDeliveredAskQuestionNotifications } = await import('../src/push-notifications.js');
    const removedCount = await clearDeliveredAskQuestionNotifications({
      serverId: 'srv-1',
      session: 'deck_a',
      toolUseId: 'tu-old',
    });

    expect(removedCount).toBe(1);
    expect(pushRemoveDeliveredNotificationsMock).toHaveBeenCalledTimes(1);
    expect(pushRemoveDeliveredNotificationsMock).toHaveBeenCalledWith({
      notifications: [oldAsk],
    });

    // Unattributed plain chat reply at replyTs=1500 when both oldAsk (1000) and newAsk (2000) exist in UNUserNotificationCenter:
    // removes ONLY oldAsk (strict askTs < replyTs), preserving newAsk, equalTsAsk (askTs >= replyTs),
    // legacyNoTs (unverified timing/identity), nonBlockingTagged, asyncCodex, other sessions/servers, and non-ask notifications.
    pushRemoveDeliveredNotificationsMock.mockClear();
    const removedUnattributed = await clearDeliveredAskQuestionNotifications({
      serverId: 'srv-1',
      session: 'deck_a',
      replyTs: 1500,
    });
    expect(removedUnattributed).toBe(1);
    expect(pushRemoveDeliveredNotificationsMock).toHaveBeenCalledWith({
      notifications: [oldAsk],
    });

    // When known older blocking toolUseIds are provided, removes matching known IDs even without askTs,
    // while still excluding newer prompts (excludeToolUseIds) and async/nonBlocking notifications.
    pushRemoveDeliveredNotificationsMock.mockClear();
    const removedKnownLegacy = await clearDeliveredAskQuestionNotifications({
      serverId: 'srv-1',
      session: 'deck_a',
      toolUseIds: new Set(['tu-legacy']),
      replyTs: 1200,
      excludeToolUseIds: new Set(['tu-new', 'tu-old']),
    });
    expect(removedKnownLegacy).toBe(1);
    expect(pushRemoveDeliveredNotificationsMock).toHaveBeenCalledWith({
      notifications: [legacyNoTs],
    });

    // Even when a newer blocking ask is already known in Web (so toolUseIds is omitted and only excludeToolUseIds + replyTs are passed),
    // APNs-only older notifications with askTs < replyTs still prune cleanly while preserving newer & legacy notifications.
    pushRemoveDeliveredNotificationsMock.mockClear();
    const removedApnsOnlyWithExcludedNewer = await clearDeliveredAskQuestionNotifications({
      serverId: 'srv-1',
      session: 'deck_a',
      replyTs: 1500,
      excludeToolUseIds: new Set(['tu-new']),
    });
    expect(removedApnsOnlyWithExcludedNewer).toBe(1);
    expect(pushRemoveDeliveredNotificationsMock).toHaveBeenCalledWith({
      notifications: [oldAsk],
    });

    // Fail-closed: calling without toolUseId, eventId, toolUseIds, eventIds, or replyTs must not blindly wipe notifications.
    pushGetDeliveredNotificationsMock.mockClear();
    pushRemoveDeliveredNotificationsMock.mockClear();
    await expect(clearDeliveredAskQuestionNotifications({
      serverId: 'srv-1',
      session: 'deck_a',
    })).resolves.toBe(0);
    expect(pushGetDeliveredNotificationsMock).not.toHaveBeenCalled();

    // EventId-only removal (empty toolUseId) clears only matching eventId without touching siblings
    const evtAsk1 = { id: 'n-evt-1', data: { type: 'ask.question', serverId: 'srv-1', session: 'deck_a', eventId: 'evt-only-1', nonBlocking: '1' } };
    const evtAsk2 = { id: 'n-evt-2', data: { type: 'ask.question', serverId: 'srv-1', session: 'deck_a', eventId: 'evt-only-2', nonBlocking: '1' } };
    pushGetDeliveredNotificationsMock.mockResolvedValue({ notifications: [evtAsk1, evtAsk2, oldAsk] });
    pushRemoveDeliveredNotificationsMock.mockClear();
    const removedByEventId = await clearDeliveredAskQuestionNotifications({
      serverId: 'srv-1',
      session: 'deck_a',
      eventId: 'evt-only-1',
    });
    expect(removedByEventId).toBe(1);
    expect(pushRemoveDeliveredNotificationsMock).toHaveBeenCalledWith({
      notifications: [evtAsk1],
    });
  });

  it('skips web and Android without-FCM builds and fails soft when plugin throws or is absent', async () => {
    const { clearDeliveredAskQuestionNotifications } = await import('../src/push-notifications.js');

    (globalThis as Record<string, unknown>).Capacitor = {
      isNativePlatform: () => false,
      getPlatform: () => 'web',
    };
    await expect(clearDeliveredAskQuestionNotifications({ serverId: 'srv-1', session: 'deck_a', toolUseId: 'tu-1' })).resolves.toBe(0);
    expect(pushGetDeliveredNotificationsMock).not.toHaveBeenCalled();

    (globalThis as Record<string, unknown>).__PUSH_FCM__ = false;
    (globalThis as Record<string, unknown>).Capacitor = {
      isNativePlatform: () => true,
      getPlatform: () => 'android',
    };
    try {
      await expect(clearDeliveredAskQuestionNotifications({ serverId: 'srv-1', session: 'deck_a', toolUseId: 'tu-1' })).resolves.toBe(0);
      expect(pushGetDeliveredNotificationsMock).not.toHaveBeenCalled();
    } finally {
      delete (globalThis as Record<string, unknown>).__PUSH_FCM__;
    }

    (globalThis as Record<string, unknown>).Capacitor = {
      isNativePlatform: () => true,
      getPlatform: () => 'ios',
    };
    pushGetDeliveredNotificationsMock.mockRejectedValueOnce(new Error('UNUserNotificationCenter unavailable'));
    await expect(clearDeliveredAskQuestionNotifications({ serverId: 'srv-1', session: 'deck_a', toolUseId: 'tu-1' })).resolves.toBe(0);
  });

  it('attaches registration, registrationError, received, and action listeners BEFORE register() so immediate cached tokens are not dropped', async () => {
    const fetchSpy = vi.spyOn(globalThis, 'fetch').mockResolvedValue(new Response(JSON.stringify({ ok: true }), { status: 200 }));
    const listenerOrder: string[] = [];
    const removeFns = new Map<string, ReturnType<typeof vi.fn>>();

    pushAddListenerMock.mockImplementation(async (eventName: string, handler: (payload: unknown) => unknown) => {
      listenerOrder.push(`addListener:${eventName}`);
      pushListeners[eventName] = handler;
      const remove = vi.fn(async () => {});
      removeFns.set(eventName, remove);
      return { remove };
    });
    pushRegisterMock.mockImplementation(async () => {
      listenerOrder.push('register');
      // Simulate iOS APNs firing cached device token immediately during register().
      await pushListeners.registration?.({ value: 'apns-cached-token-123' });
    });

    const { initPushNotifications } = await import('../src/push-notifications.js');
    const { subscribeSecurityAlerts, resetSecurityAlertsForTests } = await import('../src/security-alert-events.js');
    resetSecurityAlertsForTests();

    await initPushNotifications('api-key-ios', 'https://app.im.codes');

    expect(listenerOrder.slice(0, 5)).toEqual([
      'addListener:registration',
      'addListener:registrationError',
      'addListener:pushNotificationReceived',
      'addListener:pushNotificationActionPerformed',
      'register',
    ]);
    const registerCall = fetchSpy.mock.calls.find(([url]) => String(url).includes('/api/push/register'));
    expect(registerCall).toBeDefined();
    expect(JSON.parse(String((registerCall?.[1] as RequestInit).body))).toMatchObject({
      token: 'apns-cached-token-123',
      platform: 'ios',
    });

    // registrationError logs cleanly without throwing.
    const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {});
    pushListeners.registrationError?.({ error: 'apns_disabled' });
    expect(warnSpy).toHaveBeenCalled();

    // Foreground native security alerts emit in-app banner events; non-security pushes do not.
    const receivedAlerts: Array<{ eventId: string; title: string; body: string }> = [];
    const unsub = subscribeSecurityAlerts((a) => receivedAlerts.push(a));
    pushListeners.pushNotificationReceived?.({
      id: 'sec-1',
      title: 'Screen Unlocked',
      body: 'Mac unlocked via remote desktop',
      data: { type: 'remote_desktop.auto_unlock_succeeded', serverId: 'srv-1' },
    });
    pushListeners.pushNotificationReceived?.({
      id: 'sec-2',
      title: 'Device Bound',
      body: 'New host bound',
      data: { type: 'security.device_bind', serverId: 'srv-2' },
    });
    pushListeners.pushNotificationReceived?.({
      id: 'non-sec-1',
      title: 'Task Complete',
      body: 'Done',
      data: { type: 'session.idle', notificationType: 'task_complete' },
    });
    unsub();
    expect(receivedAlerts).toHaveLength(2);
    expect(receivedAlerts.map((a) => a.eventId)).toEqual(['sec-1', 'sec-2']);

    fetchSpy.mockRestore();
    warnSpy.mockRestore();
    resetSecurityAlertsForTests();
  });

  it('cleans up attached listeners and suppresses stale registration when generation is superseded during register()', async () => {
    const fetchSpy = vi.spyOn(globalThis, 'fetch').mockResolvedValue(new Response(JSON.stringify({ ok: true }), { status: 200 }));
    const removes: Array<ReturnType<typeof vi.fn>> = [];
    let releaseFirstRegister!: () => void;
    let firstHandler!: (payload: unknown) => unknown;
    let regCallCount = 0;

    pushAddListenerMock.mockImplementation(async (eventName: string, handler: (payload: unknown) => unknown) => {
      if (eventName === 'registration' && !firstHandler) firstHandler = handler;
      pushListeners[eventName] = handler;
      const remove = vi.fn(async () => {});
      removes.push(remove);
      return { remove };
    });
    pushRegisterMock.mockImplementation(async () => {
      regCallCount += 1;
      if (regCallCount === 1) {
        await new Promise<void>((r) => { releaseFirstRegister = r; });
      }
    });

    const { initPushNotifications } = await import('../src/push-notifications.js');
    const first = initPushNotifications('old-key', 'https://app.im.codes');
    await vi.waitFor(() => expect(regCallCount).toBe(1));
    // Supersede generation while first register() is still pending.
    const second = initPushNotifications('new-key', 'https://app.im.codes');
    await second;
    releaseFirstRegister();
    await first;

    // First generation's 4 listeners were removed cleanly (no leak).
    expect(removes.slice(0, 4).every((fn) => fn.mock.calls.length >= 1)).toBe(true);
    // Late callback from superseded generation must NOT register stale token.
    await firstHandler({ value: 'stale-apns-token' });
    expect(fetchSpy.mock.calls.some(([url]) => String(url).includes('/api/push/register'))).toBe(false);
    fetchSpy.mockRestore();
  });

  it('cleans up partially installed listeners when a later addListener rejects or is cancelled mid-install', async () => {
    const { initPushNotifications, resetAndroidBackgroundPushStateForTesting } = await import('../src/push-notifications.js');

    // Case A: 3rd addListener rejects -> handles 1 & 2 MUST be removed, register() never called.
    resetAndroidBackgroundPushStateForTesting();
    const removedA: string[] = [];
    let callA = 0;
    pushAddListenerMock.mockReset().mockImplementation(async (eventName: string, handler: (payload: unknown) => unknown) => {
      callA += 1;
      pushListeners[eventName] = handler;
      if (callA === 3) {
        throw new Error('listener_install_failed');
      }
      return { remove: vi.fn(async () => { removedA.push(eventName); }) };
    });
    pushRegisterMock.mockReset().mockResolvedValue(undefined);
    await expect(initPushNotifications('api-key-a', 'https://app.im.codes')).rejects.toThrow('listener_install_failed');
    expect(removedA).toEqual(['registration', 'registrationError']);
    expect(pushRegisterMock).not.toHaveBeenCalled();

    // Case B: superseded while awaiting 2nd addListener -> handles 1 & 2 removed, 3rd/4th & register() skipped, newer gen untouched.
    resetAndroidBackgroundPushStateForTesting();
    const removedB: string[] = [];
    const removedNewer: string[] = [];
    let callB = 0;
    let releaseSecond!: () => void;
    let gen2Call = 0;
    pushAddListenerMock.mockReset().mockImplementation(async (eventName: string, handler: (payload: unknown) => unknown) => {
      callB += 1;
      pushListeners[eventName] = handler;
      if (callB === 2) {
        await new Promise<void>((r) => { releaseSecond = r; });
        return { remove: vi.fn(async () => { removedB.push(`${eventName}-g1`); }) };
      }
      if (callB === 1) {
        return { remove: vi.fn(async () => { removedB.push(`${eventName}-g1`); }) };
      }
      gen2Call += 1;
      return { remove: vi.fn(async () => { removedNewer.push(`${eventName}-g2`); }) };
    });
    const first = initPushNotifications('api-key-b1', 'https://app.im.codes');
    await vi.waitFor(() => expect(callB).toBe(2));
    const second = initPushNotifications('api-key-b2', 'https://app.im.codes');
    await second;
    releaseSecond();
    await first;

    expect(removedB.sort()).toEqual(['registration-g1', 'registrationError-g1']);
    expect(removedNewer).toEqual([]);
    expect(gen2Call).toBe(4);
    expect(pushRegisterMock).toHaveBeenCalledTimes(1);
  });

  it('does not publish listeners, flip pushSupported, or call register() after logout in any final-listener microtask gap', async () => {
    pushCheckPermissionsMock.mockReset().mockResolvedValue({ receive: 'granted' });
    (globalThis as Record<string, unknown>).Capacitor = {
      isNativePlatform: () => true,
      getPlatform: () => 'ios',
    };
    const {
      initPushNotifications,
      stopAndroidBackgroundPushOnLogout,
      isPushSupported,
      resetAndroidBackgroundPushStateForTesting,
    } = await import('../src/push-notifications.js');

    // Case 1: Logout runs immediately before initApnsOrFcm resumes from the 4th addListener().
    resetAndroidBackgroundPushStateForTesting();
    const removed1: string[] = [];
    let logout1: Promise<void> | undefined;
    pushRegisterMock.mockReset().mockResolvedValue(undefined);
    pushAddListenerMock.mockReset().mockImplementation((eventName: string, handler: (payload: unknown) => unknown) => {
      pushListeners[eventName] = handler;
      const p = Promise.resolve({ remove: vi.fn(async () => { removed1.push(eventName); }) });
      if (eventName === 'pushNotificationActionPerformed') {
        void p.then(() => {
          logout1 = stopAndroidBackgroundPushOnLogout();
        });
      }
      return p;
    });
    await initPushNotifications('api-key-logout-1', 'https://app.im.codes');
    await logout1;
    expect(pushRegisterMock).not.toHaveBeenCalled();
    expect(isPushSupported()).toBe(false);
    expect(removed1.sort()).toEqual([
      'pushNotificationActionPerformed',
      'pushNotificationReceived',
      'registration',
      'registrationError',
    ]);

    // Case 2: Logout queued one microtask after the 4th addListener resolves (exact gap exposed
    // when handle tracking was async): register() must NEVER fire after logout starts, and
    // logout must leave isPushSupported() === false with all 4 handles cleaned up.
    resetAndroidBackgroundPushStateForTesting();
    const removed2: string[] = [];
    let logoutStarted = false;
    let registerCallsAfterLogout = 0;
    let logout2: Promise<void> | undefined;
    pushRegisterMock.mockReset().mockImplementation(async () => {
      if (logoutStarted) registerCallsAfterLogout += 1;
    });
    pushAddListenerMock.mockReset().mockImplementation((eventName: string, handler: (payload: unknown) => unknown) => {
      pushListeners[eventName] = handler;
      const p = Promise.resolve({ remove: vi.fn(async () => { removed2.push(eventName); }) });
      if (eventName === 'pushNotificationActionPerformed') {
        // Defer logout by one microtask after the 4th addListener resolves.
        void p.then(() => Promise.resolve().then(() => {
          logoutStarted = true;
          logout2 = stopAndroidBackgroundPushOnLogout();
        }));
      }
      return p;
    });
    await initPushNotifications('api-key-logout-2', 'https://app.im.codes');
    await logout2;
    expect(registerCallsAfterLogout).toBe(0);
    expect(isPushSupported()).toBe(false);
    expect(removed2.sort()).toEqual([
      'pushNotificationActionPerformed',
      'pushNotificationReceived',
      'registration',
      'registrationError',
    ]);

    // Case 3: Logout while register() is pending/never settles cleans up all 4 handles immediately.
    resetAndroidBackgroundPushStateForTesting();
    const removed3: string[] = [];
    let releaseHungRegister!: () => void;
    let registerEntered!: () => void;
    const registerStarted = new Promise<void>((r) => { registerEntered = r; });
    pushRegisterMock.mockReset().mockImplementation(() => {
      registerEntered();
      return new Promise<void>((r) => { releaseHungRegister = r; });
    });
    pushAddListenerMock.mockReset().mockImplementation(async (eventName: string, handler: (payload: unknown) => unknown) => {
      pushListeners[eventName] = handler;
      return { remove: vi.fn(async () => { removed3.push(eventName); }) };
    });
    const init3 = initPushNotifications('api-key-logout-3', 'https://app.im.codes');
    await registerStarted;
    await stopAndroidBackgroundPushOnLogout();
    expect(isPushSupported()).toBe(false);
    expect(removed3.sort()).toEqual([
      'pushNotificationActionPerformed',
      'pushNotificationReceived',
      'registration',
      'registrationError',
    ]);
    releaseHungRegister();
    await init3;
    expect(isPushSupported()).toBe(false);
  });

  it('clearDeliveredAskQuestionNotifications removes matching delivered notification for hash-only requests without inline eventId/toolUseId', async () => {
    (globalThis as Record<string, unknown>).Capacitor = {
      isNativePlatform: () => true,
      getPlatform: () => 'ios',
    };
    const hashA = 'qevt_aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa';
    const hashB = 'qevt_bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb';
    const matchingItem = {
      id: 'n-match',
      data: {
        type: 'ask.question',
        serverId: 'srv-a',
        session: 'deck_proj_brain',
        questionEventIdHash: hashA,
      },
    };
    const otherItem = {
      id: 'n-other',
      data: {
        type: 'ask.question',
        serverId: 'srv-a',
        session: 'deck_proj_brain',
        questionEventIdHash: hashB,
      },
    };
    pushGetDeliveredNotificationsMock.mockReset().mockResolvedValue({ notifications: [matchingItem, otherItem] });
    pushRemoveDeliveredNotificationsMock.mockReset().mockResolvedValue(undefined);

    const { clearDeliveredAskQuestionNotifications } = await import('../src/push-notifications.js');
    const removedCount = await clearDeliveredAskQuestionNotifications({
      serverId: 'srv-a',
      session: 'deck_proj_brain',
      questionEventIdHash: hashA,
    });
    expect(removedCount).toBe(1);
    expect(pushGetDeliveredNotificationsMock).toHaveBeenCalledTimes(1);
    expect(pushRemoveDeliveredNotificationsMock).toHaveBeenCalledWith({ notifications: [matchingItem] });
  });

  it('forwards confirmed APNs/FCM tokens to mobile-assistant-bridge and seeds cached confirmed target on init', async () => {
    localStorage.clear();
    apiFetchMock.mockReset().mockResolvedValue({ ok: true, commands: [] });
    pushCheckPermissionsMock.mockReset().mockResolvedValue({ receive: 'granted' });
    pushRequestPermissionsMock.mockReset().mockResolvedValue({ receive: 'granted' });
    pushRegisterMock.mockReset().mockResolvedValue(undefined);
    pushAddListenerMock.mockReset().mockImplementation((eventName: string, handler: (payload: unknown) => unknown) => {
      pushListeners[eventName] = handler;
      return Promise.resolve({ remove: vi.fn(async () => {}) });
    });
    const syncDeviceMock = vi.fn(async () => ({
      supported: true,
      deviceId: 'iphone-push-1',
      platform: 'ios',
      deviceName: 'Owner iPhone',
      capabilities: { location: true },
    }));
    (globalThis as Record<string, unknown>).Capacitor = {
      isNativePlatform: () => true,
      getPlatform: () => 'ios',
      Plugins: {
        ImcodesPro: {
          configureAuth: vi.fn(async () => ({ ok: true })),
          clearAuth: vi.fn(async () => ({ ok: true })),
          syncPersonalAssistantDevice: syncDeviceMock,
        },
      },
    };
    const tokSeed = '1'.repeat(64);
    const tokNew = '2'.repeat(64);
    const { recordRegisteredPushTarget } = await import('../src/push-token-registry.js');
    await recordRegisteredPushTarget({
      token: tokSeed,
      platform: 'ios',
      apiKey: 'api-key',
      serverUrl: 'https://app.im.codes',
      userId: 'u-alice',
      generation: 1,
      confirmed: true,
      supersedeHistory: false,
    });
    const fetchSpy = vi.spyOn(globalThis, 'fetch').mockResolvedValue(
      new Response(JSON.stringify({ ok: true, unregisterToken: 'unreg-1' }), {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      }),
    );

    try {
      const { initPushNotifications } = await import('../src/push-notifications.js');
      await initPushNotifications('api-key', 'https://app.im.codes', 'u-alice');

      await vi.waitFor(() => {
        expect(syncDeviceMock).toHaveBeenCalledWith({ pushToken: tokSeed });
      });

      syncDeviceMock.mockClear();
      await pushListeners.registration?.({ value: tokNew });
      await vi.waitFor(() => {
        expect(syncDeviceMock).toHaveBeenCalledWith({ pushToken: tokNew });
      });
    } finally {
      fetchSpy.mockRestore();
    }
  });

  it('drops stale account push confirmation and stale init across account/server switches', async () => {
    localStorage.clear();
    const { resetMobileAssistantBridgeForTests } = await import('../src/mobile-assistant-bridge.js');
    resetMobileAssistantBridgeForTests();

    const registerBodies: Array<{ expectedUserId?: string | null; body: Record<string, unknown> }> = [];
    apiFetchMock.mockReset().mockImplementation(async (path: string, init?: RequestInit & { expectedUserId?: string | null }) => {
      if (path === '/api/mobile-assistant/devices/register' && init?.body) {
        registerBodies.push({
          expectedUserId: init.expectedUserId,
          body: JSON.parse(String(init.body)) as Record<string, unknown>,
        });
      }
      return { ok: true, commands: [] };
    });

    const configureAuthCalls: Array<{ serverOrigin: string; userId: string }> = [];
    const syncDeviceMock = vi.fn(async () => ({
      supported: true,
      deviceId: 'iphone-race-1',
      platform: 'ios',
      deviceName: 'Owner iPhone',
      capabilities: { location: true },
    }));
    const replySyncCalls: string[] = [];
    let releaseReplySyncA!: () => void;
    let holdReplySyncA = false;
    (globalThis as Record<string, unknown>).Capacitor = {
      isNativePlatform: () => true,
      getPlatform: () => 'ios',
      Plugins: {
        PushReplyAuth: {
          syncAuth: vi.fn(async (opts: { userId: string }) => {
            replySyncCalls.push(opts.userId);
            if (holdReplySyncA && opts.userId === 'u-alice') {
              await new Promise<void>((resolve) => { releaseReplySyncA = resolve; });
            }
            return { ok: true };
          }),
          clearAuth: vi.fn(async () => ({ ok: true })),
        },
        ImcodesPro: {
          configureAuth: vi.fn(async (opts: { serverOrigin: string; userId: string }) => {
            configureAuthCalls.push({ serverOrigin: opts.serverOrigin, userId: opts.userId });
            return { ok: true };
          }),
          clearAuth: vi.fn(async () => ({ ok: true })),
          syncPersonalAssistantDevice: syncDeviceMock,
        },
      },
    };

    pushCheckPermissionsMock.mockReset().mockResolvedValue({ receive: 'granted' });
    pushRequestPermissionsMock.mockReset().mockResolvedValue({ receive: 'granted' });
    pushRegisterMock.mockReset().mockResolvedValue(undefined);
    const activeRegistrationHandlers: Array<(payload: unknown) => unknown> = [];
    pushAddListenerMock.mockReset().mockImplementation((eventName: string, handler: (payload: unknown) => unknown) => {
      pushListeners[eventName] = handler;
      if (eventName === 'registration') activeRegistrationHandlers.push(handler);
      return Promise.resolve({ remove: vi.fn(async () => {}) });
    });

    // 1) Stale init for Alice suspended at syncNativePushReplyAuth must abort after Bob initializes.
    const { initPushNotifications } = await import('../src/push-notifications.js');
    holdReplySyncA = true;
    const initAliceStale = initPushNotifications('key-alice', 'https://server-a.im.codes', 'u-alice');
    await vi.waitFor(() => expect(replySyncCalls).toContain('u-alice'));
    await initPushNotifications('key-bob', 'https://server-b.im.codes', 'u-bob');
    releaseReplySyncA();
    await initAliceStale;
    expect(configureAuthCalls.map((c) => c.userId)).toEqual(['u-bob']);

    // 2) Stale confirmed push registration for Alice paused during recordRegisteredPushTarget
    // must NOT bind Alice's token onto Bob's device row when released after switching to Bob.
    holdReplySyncA = false;
    registerBodies.length = 0;
    const regModule = await import('../src/push-token-registry.js');
    const origRecord = regModule.recordRegisteredPushTarget;
    let releaseConfirmA!: () => void;
    let confirmAPaused = false;
    const tokAlice = 'a'.repeat(64);
    const recordSpy = vi.spyOn(regModule, 'recordRegisteredPushTarget').mockImplementation(async (input) => {
      if (input.token === tokAlice && input.confirmed === true) {
        confirmAPaused = true;
        await new Promise<void>((resolve) => { releaseConfirmA = resolve; });
      }
      return origRecord(input);
    });
    const fetchSpy = vi.spyOn(globalThis, 'fetch').mockResolvedValue(
      new Response(JSON.stringify({ ok: true, unregisterToken: 'unreg-a' }), {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      }),
    );

    try {
      await initPushNotifications('key-alice', 'https://server-a.im.codes', 'u-alice');
      const aliceRegHandler = pushListeners.registration;
      const aliceRegPromise = aliceRegHandler?.({ value: tokAlice });
      await vi.waitFor(() => expect(confirmAPaused).toBe(true));

      // Switch both account and server origin to Bob before Alice's confirmation write finishes.
      await initPushNotifications('key-bob', 'https://server-b.im.codes', 'u-bob');
      await vi.waitFor(() => expect(registerBodies.some((r) => r.expectedUserId === 'u-bob')).toBe(true));
      registerBodies.length = 0;

      // Release Alice's confirmation write and flush microtasks.
      releaseConfirmA();
      await aliceRegPromise;
      await new Promise((resolve) => setTimeout(resolve, 20));

      expect(registerBodies.some((r) => r.body.pushToken === tokAlice)).toBe(false);
    } finally {
      recordSpy.mockRestore();
      fetchSpy.mockRestore();
    }
  });

  it('invalidates assistant generation immediately on logout and prevents late logout from clearing a new login', async () => {
    localStorage.clear();
    const { resetMobileAssistantBridgeForTests, syncNativePersonalAssistantDevice } = await import('../src/mobile-assistant-bridge.js');
    resetMobileAssistantBridgeForTests();

    const registerBodies: Array<{ expectedUserId?: string | null; body: Record<string, unknown> }> = [];
    apiFetchMock.mockReset().mockImplementation(async (path: string, init?: RequestInit & { expectedUserId?: string | null }) => {
      if (path === '/api/mobile-assistant/devices/register' && init?.body) {
        registerBodies.push({
          expectedUserId: init.expectedUserId,
          body: JSON.parse(String(init.body)) as Record<string, unknown>,
        });
      }
      return { ok: true, commands: [] };
    });

    let nativeAuthOwner: string | null = null;
    const authCallOrder: string[] = [];
    const clearAuthSpy = vi.fn(async () => {
      authCallOrder.push('clear');
      nativeAuthOwner = null;
      return { ok: true };
    });
    const configureAuthSpy = vi.fn(async (opts: { userId: string }) => {
      authCallOrder.push(`configure:${opts.userId}`);
      nativeAuthOwner = opts.userId;
      return { ok: true };
    });
    let releaseSyncAlice!: (v: unknown) => void;
    let holdSyncAlice = false;
    const syncDeviceMock = vi.fn(() => {
      if (holdSyncAlice) {
        holdSyncAlice = false;
        return new Promise((resolve) => { releaseSyncAlice = resolve; });
      }
      return Promise.resolve({
        supported: true,
        deviceId: 'iphone-logout-race',
        platform: 'ios',
        deviceName: 'Owner iPhone',
        capabilities: { location: true },
      });
    });

    (globalThis as Record<string, unknown>).Capacitor = {
      isNativePlatform: () => true,
      getPlatform: () => 'ios',
      Plugins: {
        PushReplyAuth: {
          syncAuth: vi.fn(async () => ({ ok: true })),
          clearAuth: vi.fn(async () => ({ ok: true })),
        },
        ImcodesPro: {
          configureAuth: configureAuthSpy,
          clearAuth: clearAuthSpy,
          syncPersonalAssistantDevice: syncDeviceMock,
        },
      },
    };

    let releaseRemoveListener!: () => void;
    let holdRemoveListener = false;
    let listenerRemoved = false;
    pushCheckPermissionsMock.mockReset().mockResolvedValue({ receive: 'granted' });
    pushRequestPermissionsMock.mockReset().mockResolvedValue({ receive: 'granted' });
    pushRegisterMock.mockReset().mockResolvedValue(undefined);
    pushAddListenerMock.mockReset().mockImplementation((eventName: string, handler: (payload: unknown) => unknown) => {
      pushListeners[eventName] = handler;
      return Promise.resolve({
        remove: vi.fn(async () => {
          if (holdRemoveListener && !listenerRemoved) {
            listenerRemoved = true;
            await new Promise<void>((resolve) => { releaseRemoveListener = resolve; });
          }
        }),
      });
    });

    const { initPushNotifications, stopAndroidBackgroundPushOnLogout } = await import('../src/push-notifications.js');
    const tokAlice = 'c'.repeat(64);
    const tokBob = 'd'.repeat(64);

    // 1) Initialize Alice and start an in-flight sync that pauses in the native plugin.
    await initPushNotifications('key-alice', 'https://server-a.im.codes', 'u-alice');
    await vi.waitFor(() => expect(nativeAuthOwner).toBe('u-alice'));
    holdSyncAlice = true;
    const aliceInFlightSync = syncNativePersonalAssistantDevice({ pushToken: tokAlice });

    // 2) Start logout while listener removal is suspended; new login Bob completes before listener removal finishes.
    registerBodies.length = 0;
    holdRemoveListener = true;
    const logoutPromise = stopAndroidBackgroundPushOnLogout();

    // Even before logout finishes, Alice's in-flight sync MUST be invalidated and must not register tokAlice.
    releaseSyncAlice({
      supported: true,
      deviceId: 'iphone-logout-race',
      platform: 'ios',
      deviceName: 'Owner iPhone',
      capabilities: { location: true },
    });
    expect(await aliceInFlightSync).toBe(false);
    expect(registerBodies).toHaveLength(0);

    // Complete Bob's login while Alice's logout is still awaiting listener removal.
    await initPushNotifications('key-bob', 'https://server-b.im.codes', 'u-bob');
    await vi.waitFor(() => expect(nativeAuthOwner).toBe('u-bob'));
    await syncNativePersonalAssistantDevice({ pushToken: tokBob });
    await vi.waitFor(() => expect(registerBodies.some((r) => r.expectedUserId === 'u-bob' && r.body.pushToken === tokBob)).toBe(true));

    // Release Alice's hung listener removal and finish logout.
    releaseRemoveListener();
    await logoutPromise;

    // Bob's native auth and cached push token must remain intact after stale logout completes:
    // Alice's clearAuth may run before Bob's configureAuth (FIFO), never after it.
    expect(nativeAuthOwner).toBe('u-bob');
    expect(authCallOrder.lastIndexOf('clear')).toBeLessThan(authCallOrder.lastIndexOf('configure:u-bob'));
    registerBodies.length = 0;
    await syncNativePersonalAssistantDevice();
    expect(registerBodies[0]?.expectedUserId).toBe('u-bob');
    expect(registerBodies[0]?.body.pushToken).toBe(tokBob);
  });
});
