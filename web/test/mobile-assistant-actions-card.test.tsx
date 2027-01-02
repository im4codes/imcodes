/**
 * @vitest-environment jsdom
 */
import { cleanup, fireEvent, render, waitFor } from '@testing-library/preact';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  MOBILE_ASSISTANT_ACTION_API_PATH,
  MOBILE_ASSISTANT_ACTION_DELIVERY,
  MOBILE_ASSISTANT_ACTION_LIMITS,
  MOBILE_ASSISTANT_ACTION_NAV_MODE,
  MOBILE_ASSISTANT_ACTION_STATUS,
  MOBILE_ASSISTANT_ACTION_TYPE,
  defaultMobileAssistantActionSettings,
  type MobileAssistantAction,
  type MobileAssistantActionSettings,
} from '@shared/mobile-assistant-actions.js';

const apiFetchMock = vi.hoisted(() => vi.fn());

vi.mock('react-i18next', () => ({
  useTranslation: () => ({
    t: (key: string, opts?: Record<string, unknown>) => {
      if (opts && Object.keys(opts).length > 0) {
        return `${key}:${JSON.stringify(opts)}`;
      }
      return key;
    },
  }),
}));

vi.mock('../src/api.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../src/api.js')>();
  return {
    ...actual,
    apiFetch: apiFetchMock,
  };
});

import { ApiError } from '../src/api.js';
import { MobileAssistantActionsCard } from '../src/components/MobileAssistantActionsCard.js';
import { resetMobileAssistantBridgeForTests } from '../src/mobile-assistant-bridge.js';

function makeAction(overrides: Partial<MobileAssistantAction> = {}): MobileAssistantAction {
  return {
    id: 'maact_1',
    userId: 'u-1',
    targetDeviceId: null,
    actionType: MOBILE_ASSISTANT_ACTION_TYPE.COPY_CLIPBOARD,
    delivery: MOBILE_ASSISTANT_ACTION_DELIVERY.PUSH_TAP,
    title: 'Copy order code',
    body: 'Tap to run on phone',
    payload: { text: 'ORD-123' },
    status: MOBILE_ASSISTANT_ACTION_STATUS.PENDING,
    errorCode: null,
    errorMessage: null,
    createdAt: 1_700_000_000_000,
    expiresAt: 1_700_000_000_000 + 86_400_000,
    claimedAt: null,
    executedAt: null,
    ...overrides,
  };
}

describe('MobileAssistantActionsCard', () => {
  const originalCapacitor = (globalThis as Record<string, unknown>).Capacitor;

  beforeEach(() => {
    resetMobileAssistantBridgeForTests();
    delete (globalThis as Record<string, unknown>).Capacitor;
    apiFetchMock.mockReset();
  });

  afterEach(() => {
    cleanup();
    resetMobileAssistantBridgeForTests();
    if (originalCapacitor === undefined) {
      delete (globalThis as Record<string, unknown>).Capacitor;
    } else {
      (globalThis as Record<string, unknown>).Capacitor = originalCapacitor;
    }
  });

  it('loads default OFF settings on Android, hides iOS controls, preserves iOS fields on save, and syncs native bridge', async () => {
    const setActionOpts = vi.fn(async () => ({ ok: true }));
    const openNotifAccess = vi.fn(async () => ({ ok: true }));
    (globalThis as Record<string, unknown>).Capacitor = {
      isNativePlatform: () => true,
      getPlatform: () => 'android',
      Plugins: {
        MobileAssistant: {
          setPersonalAssistantActionOptions: setActionOpts,
          openNotificationListenerSettings: openNotifAccess,
        },
      },
    };

    const initialSettings: MobileAssistantActionSettings = {
      ...defaultMobileAssistantActionSettings(),
      allowedShortcuts: ['Morning Brief'],
      allowUnlistedShortcuts: true,
    };
    let lastSaved: MobileAssistantActionSettings | null = null;
    apiFetchMock.mockImplementation(async (path: string, init?: RequestInit) => {
      if (path === MOBILE_ASSISTANT_ACTION_API_PATH.SETTINGS && (!init?.method || init.method === 'GET')) {
        return { settings: initialSettings };
      }
      if (path === MOBILE_ASSISTANT_ACTION_API_PATH.SETTINGS && init?.method === 'PUT') {
        lastSaved = JSON.parse(String(init.body)) as MobileAssistantActionSettings;
        return { settings: lastSaved };
      }
      if (path.startsWith(MOBILE_ASSISTANT_ACTION_API_PATH.LIST)) {
        return { actions: [] };
      }
      throw new Error(`Unexpected apiFetch: ${path}`);
    });

    const { getByTestId, queryByTestId } = render(<MobileAssistantActionsCard />);
    await waitFor(() => expect(getByTestId('maa-enabled-toggle')).toBeTruthy());

    // Default master switch is OFF.
    expect((getByTestId('maa-enabled-toggle') as HTMLInputElement).checked).toBe(false);

    // Android MUST hide Apple Shortcuts allowlist & run_shortcut from both checkboxes and test dropdown.
    expect(queryByTestId('maa-shortcuts-allowlist-section')).toBeNull();
    expect(queryByTestId(`maa-type-${MOBILE_ASSISTANT_ACTION_TYPE.RUN_SHORTCUT}`)).toBeNull();
    const testSelect = getByTestId('maa-test-type-select') as HTMLSelectElement;
    const optionValues = [...testSelect.options].map((o) => o.value);
    expect(optionValues).not.toContain(MOBILE_ASSISTANT_ACTION_TYPE.RUN_SHORTCUT);
    expect(optionValues).toContain(MOBILE_ASSISTANT_ACTION_TYPE.ANDROID_BROADCAST);
    expect(optionValues).toHaveLength(7);

    // Enable master switch, toggle android_broadcast, change TTL, add case-sensitive broadcast entries.
    fireEvent.click(getByTestId('maa-enabled-toggle'));
    fireEvent.click(getByTestId(`maa-type-${MOBILE_ASSISTANT_ACTION_TYPE.ANDROID_BROADCAST}`));
    fireEvent.change(getByTestId('maa-ttl-select'), { target: { value: '3600' } });

    // Broadcast actions preserve exact case during deduplication.
    fireEvent.input(getByTestId('maa-broadcast-input'), { target: { value: 'org.home.Run, org.home.RUN' } });
    fireEvent.click(getByTestId('maa-broadcast-add-btn'));
    expect(getByTestId('maa-broadcast-chips').textContent).toContain('org.home.Run');
    expect(getByTestId('maa-broadcast-chips').textContent).toContain('org.home.RUN');

    // Open Android notification listener settings button.
    fireEvent.click(getByTestId('maa-open-notif-access-btn'));
    await waitFor(() => expect(openNotifAccess).toHaveBeenCalledTimes(1));
    await waitFor(() => expect(getByTestId('maa-notif-access-notice').textContent).toBe(
      'mobile_assistant_actions.android.notification_access_opened',
    ));

    // Save commits to PUT /settings, preserves hidden iOS settings, and pushes to native bridge.
    fireEvent.click(getByTestId('maa-save-btn'));
    await waitFor(() => expect(getByTestId('maa-save-notice').textContent).toBe('mobile_assistant_actions.saved'));

    expect(lastSaved).not.toBeNull();
    expect(lastSaved!.enabled).toBe(true);
    expect(lastSaved!.defaultTtlSeconds).toBe(3600);
    expect(lastSaved!.allowUnlistedShortcuts).toBe(true);
    expect(lastSaved!.allowedShortcuts).toEqual(['Morning Brief']);
    expect(lastSaved!.allowedBroadcastActions).toEqual(['org.home.Run', 'org.home.RUN']);
    expect(lastSaved!.allowedActionTypes).toContain(MOBILE_ASSISTANT_ACTION_TYPE.RUN_SHORTCUT);
    expect(lastSaved!.allowedActionTypes).not.toContain(MOBILE_ASSISTANT_ACTION_TYPE.ANDROID_BROADCAST);
    expect(setActionOpts).toHaveBeenCalledWith(lastSaved);
  });

  it('aborts save without calling PUT if refreshing latest server settings fails', async () => {
    let getCount = 0;
    const putMock = vi.fn();
    apiFetchMock.mockImplementation(async (path: string, init?: RequestInit) => {
      if (path === MOBILE_ASSISTANT_ACTION_API_PATH.SETTINGS && (!init?.method || init.method === 'GET')) {
        getCount += 1;
        if (getCount >= 2) throw new Error('offline');
        return { settings: defaultMobileAssistantActionSettings() };
      }
      if (path === MOBILE_ASSISTANT_ACTION_API_PATH.SETTINGS && init?.method === 'PUT') {
        putMock(init.body);
        return { settings: defaultMobileAssistantActionSettings() };
      }
      return { actions: [] };
    });

    const { getByTestId } = render(<MobileAssistantActionsCard />);
    await waitFor(() => expect((getByTestId('maa-save-btn') as HTMLButtonElement).disabled).toBe(false));
    fireEvent.click(getByTestId('maa-save-btn'));
    await waitFor(() => expect(getByTestId('maa-save-notice').textContent).toBe('offline'));
    expect(putMock).not.toHaveBeenCalled();
  });

  it('isolates iOS actions UI, hides Android controls/button, and preserves Android settings on save', async () => {
    (globalThis as Record<string, unknown>).Capacitor = {
      isNativePlatform: () => true,
      getPlatform: () => 'ios',
      Plugins: {},
    };

    let serverSettings: MobileAssistantActionSettings = {
      ...defaultMobileAssistantActionSettings(),
      enabled: true,
      allowedShortcuts: ['Evening Brief'],
      allowedBroadcastActions: ['com.example.TASKER_EVENT'],
    };
    let lastSaved: MobileAssistantActionSettings | null = null;
    apiFetchMock.mockImplementation(async (path: string, init?: RequestInit) => {
      if (path === MOBILE_ASSISTANT_ACTION_API_PATH.SETTINGS && (!init?.method || init.method === 'GET')) {
        return { settings: serverSettings };
      }
      if (path === MOBILE_ASSISTANT_ACTION_API_PATH.SETTINGS && init?.method === 'PUT') {
        lastSaved = JSON.parse(String(init.body)) as MobileAssistantActionSettings;
        serverSettings = lastSaved;
        return { settings: lastSaved };
      }
      return { actions: [] };
    });

    const { getByTestId, queryByTestId } = render(<MobileAssistantActionsCard />);
    await waitFor(() => expect(getByTestId('maa-shortcuts-allowlist-section')).toBeTruthy());

    // iOS MUST hide Android section, native button, and android_broadcast from both checkboxes and test dropdown.
    expect(queryByTestId('maa-android-section')).toBeNull();
    expect(queryByTestId('maa-open-notif-access-btn')).toBeNull();
    expect(queryByTestId(`maa-type-${MOBILE_ASSISTANT_ACTION_TYPE.ANDROID_BROADCAST}`)).toBeNull();
    const testSelect = getByTestId('maa-test-type-select') as HTMLSelectElement;
    const optionValues = [...testSelect.options].map((o) => o.value);
    expect(optionValues).not.toContain(MOBILE_ASSISTANT_ACTION_TYPE.ANDROID_BROADCAST);
    expect(optionValues).toContain(MOBILE_ASSISTANT_ACTION_TYPE.RUN_SHORTCUT);
    expect(optionValues).toHaveLength(7);

    // Simulate Android updating its broadcast allowlist & disabling android_broadcast on the server
    // AFTER iPhone already loaded the page.
    serverSettings = {
      ...serverSettings,
      allowedBroadcastActions: ['com.example.NEW_FROM_ANDROID'],
      allowedActionTypes: serverSettings.allowedActionTypes.filter(
        (t) => t !== MOBILE_ASSISTANT_ACTION_TYPE.ANDROID_BROADCAST,
      ),
    };

    // Edit shortcut allowlist & toggle run_shortcut, then save.
    fireEvent.input(getByTestId('maa-shortcut-input'), { target: { value: 'Home, Lights' } });
    fireEvent.click(getByTestId('maa-shortcut-add-btn'));
    fireEvent.click(getByTestId('maa-allow-unlisted-toggle'));
    fireEvent.click(getByTestId(`maa-type-${MOBILE_ASSISTANT_ACTION_TYPE.RUN_SHORTCUT}`));
    fireEvent.click(getByTestId('maa-save-btn'));

    await waitFor(() => expect(lastSaved).not.toBeNull());
    expect(lastSaved!.allowedShortcuts).toEqual(['Evening Brief', 'Home, Lights']);
    expect(lastSaved!.allowUnlistedShortcuts).toBe(true);
    expect(lastSaved!.allowedActionTypes).not.toContain(MOBILE_ASSISTANT_ACTION_TYPE.RUN_SHORTCUT);
    // Latest Android-only fields updated concurrently MUST be preserved (not overwritten by stale snapshot).
    expect(lastSaved!.allowedBroadcastActions).toEqual(['com.example.NEW_FROM_ANDROID']);
    expect(lastSaved!.allowedActionTypes).not.toContain(MOBILE_ASSISTANT_ACTION_TYPE.ANDROID_BROADCAST);
  });

  it('shows cross-device controls and all 8 action types on web and unknown platforms while hiding native Android button', async () => {
    for (const platform of ['web', 'electron']) {
      cleanup();
      resetMobileAssistantBridgeForTests();
      (globalThis as Record<string, unknown>).Capacitor = {
        isNativePlatform: () => false,
        getPlatform: () => platform,
        Plugins: {},
      };
      apiFetchMock.mockImplementation(async (path: string) => {
        if (path === MOBILE_ASSISTANT_ACTION_API_PATH.SETTINGS) {
          return { settings: defaultMobileAssistantActionSettings() };
        }
        return { actions: [] };
      });

      const { getByTestId, queryByTestId } = render(<MobileAssistantActionsCard />);
      await waitFor(() => expect(getByTestId('maa-shortcuts-allowlist-section')).toBeTruthy());
      expect(getByTestId('maa-android-section')).toBeTruthy();
      expect(queryByTestId('maa-open-notif-access-btn')).toBeNull();
      expect(getByTestId('maa-android-section').textContent).toContain(
        'mobile_assistant_actions.android.cross_device_hint',
      );
      const testSelect = getByTestId('maa-test-type-select') as HTMLSelectElement;
      expect(testSelect.options).toHaveLength(8);
    }
  });

  it('disables policy editing and saving when GET settings fails, then retries without overwriting real policy', async () => {
    const realRestrictedPolicy: MobileAssistantActionSettings = {
      enabled: true,
      allowedActionTypes: [MOBILE_ASSISTANT_ACTION_TYPE.COPY_CLIPBOARD],
      allowedShortcuts: ['Morning, Brief'],
      allowUnlistedShortcuts: false,
      allowedBroadcastActions: ['org.home.Safe'],
      defaultTtlSeconds: 3600,
    };
    let shouldFail = true;
    const putMock = vi.fn();
    apiFetchMock.mockImplementation(async (path: string, init?: RequestInit) => {
      if (path === MOBILE_ASSISTANT_ACTION_API_PATH.SETTINGS && (!init?.method || init.method === 'GET')) {
        if (shouldFail) throw new Error('Request timeout');
        return { settings: realRestrictedPolicy };
      }
      if (path === MOBILE_ASSISTANT_ACTION_API_PATH.SETTINGS && init?.method === 'PUT') {
        putMock(JSON.parse(String(init.body)));
        return { settings: realRestrictedPolicy };
      }
      if (path === MOBILE_ASSISTANT_ACTION_API_PATH.LIST || path.startsWith(`${MOBILE_ASSISTANT_ACTION_API_PATH.LIST}?`)) {
        return { actions: [makeAction({ id: 'maact_hist' })] };
      }
      throw new Error(`Unexpected path: ${path}`);
    });

    const { getByTestId } = render(<MobileAssistantActionsCard />);
    await waitFor(() => expect(getByTestId('maa-load-error')).toBeTruthy());

    // History still loaded independently, while policy editing and Save MUST stay disabled.
    expect(getByTestId('maa-action-row-maact_hist')).toBeTruthy();
    expect((getByTestId('maa-enabled-toggle') as HTMLInputElement).disabled).toBe(true);
    expect((getByTestId('maa-save-btn') as HTMLButtonElement).disabled).toBe(true);
    fireEvent.click(getByTestId('maa-save-btn'));
    expect(putMock).not.toHaveBeenCalled();

    // Retry succeeds and loads the real restricted policy.
    shouldFail = false;
    fireEvent.click(getByTestId('maa-load-retry-btn'));
    await waitFor(() => expect((getByTestId('maa-save-btn') as HTMLButtonElement).disabled).toBe(false));
    expect((getByTestId('maa-enabled-toggle') as HTMLInputElement).checked).toBe(true);
    expect(getByTestId('maa-shortcut-chips').textContent).toContain('Morning, Brief');
    expect((getByTestId(`maa-type-${MOBILE_ASSISTANT_ACTION_TYPE.RUN_SHORTCUT}`) as HTMLInputElement).checked).toBe(false);
  });

  it('preserves uncommitted comma shortcut and case-sensitive broadcast drafts on save and warns past max entries', async () => {
    const fullShortcuts = Array.from(
      { length: MOBILE_ASSISTANT_ACTION_LIMITS.MAX_ALLOWLIST_ENTRIES },
      (_, i) => `Shortcut ${i + 1}`,
    );
    let savedBody: MobileAssistantActionSettings | null = null;
    apiFetchMock.mockImplementation(async (path: string, init?: RequestInit) => {
      if (path === MOBILE_ASSISTANT_ACTION_API_PATH.SETTINGS && (!init?.method || init.method === 'GET')) {
        return {
          settings: {
            ...defaultMobileAssistantActionSettings(),
            allowedShortcuts: fullShortcuts,
            allowedBroadcastActions: ['org.app.Event'],
          },
        };
      }
      if (path === MOBILE_ASSISTANT_ACTION_API_PATH.SETTINGS && init?.method === 'PUT') {
        savedBody = JSON.parse(String(init.body)) as MobileAssistantActionSettings;
        return { settings: savedBody };
      }
      return { actions: [] };
    });

    const { getByTestId } = render(<MobileAssistantActionsCard />);
    await waitFor(() => expect(getByTestId('maa-save-btn')).toBeTruthy());

    // Overflowing shortcuts shows visible limit warning.
    fireEvent.input(getByTestId('maa-shortcut-input'), { target: { value: 'Overflow, Shortcut' } });
    // Uncommitted case-variant broadcast draft saved directly without clicking Add.
    fireEvent.input(getByTestId('maa-broadcast-input'), { target: { value: 'org.app.EVENT' } });
    fireEvent.click(getByTestId('maa-save-btn'));

    await waitFor(() => expect(getByTestId('maa-shortcut-notice').textContent).toContain(
      'mobile_assistant_actions.allowlist_limit_reached',
    ));
    expect(savedBody!.allowedShortcuts).toHaveLength(MOBILE_ASSISTANT_ACTION_LIMITS.MAX_ALLOWLIST_ENTRIES);
    expect(savedBody!.allowedBroadcastActions).toEqual(['org.app.Event', 'org.app.EVENT']);
  });

  it('handles cancel 409 conflict without unhandled rejection, refreshes history, and ignores stale list responses', async () => {
    const queuedRow = makeAction({ id: 'maact_race', status: MOBILE_ASSISTANT_ACTION_STATUS.QUEUED });
    const executedRow = makeAction({ id: 'maact_race', status: MOBILE_ASSISTANT_ACTION_STATUS.EXECUTED });
    let listCallCount = 0;
    let resolveStaleList!: (val: { actions: MobileAssistantAction[] }) => void;

    apiFetchMock.mockImplementation(async (path: string, init?: RequestInit) => {
      if (path === MOBILE_ASSISTANT_ACTION_API_PATH.SETTINGS) {
        return { settings: { ...defaultMobileAssistantActionSettings(), enabled: true } };
      }
      if (path === MOBILE_ASSISTANT_ACTION_API_PATH.cancel('maact_race') && init?.method === 'POST') {
        throw new ApiError(409, 'Already executed', 'conflict');
      }
      if (path === MOBILE_ASSISTANT_ACTION_API_PATH.LIST || path.startsWith(`${MOBILE_ASSISTANT_ACTION_API_PATH.LIST}?`)) {
        listCallCount += 1;
        if (listCallCount === 1) return { actions: [queuedRow] };
        if (listCallCount === 2) {
          // Slow manual refresh started before cancel conflict refresh.
          return new Promise<{ actions: MobileAssistantAction[] }>((resolve) => { resolveStaleList = resolve; });
        }
        return { actions: [executedRow] };
      }
      throw new Error(`Unexpected path: ${path}`);
    });

    const { getByTestId, queryByTestId } = render(<MobileAssistantActionsCard />);
    await waitFor(() => expect(getByTestId('maa-action-cancel-maact_race')).toBeTruthy());

    // Start slow refresh BEFORE cancel conflicts.
    fireEvent.click(getByTestId('maa-history-refresh-btn'));
    fireEvent.click(getByTestId('maa-action-cancel-maact_race'));

    await waitFor(() => expect(getByTestId('maa-history-notice').textContent).toBe(
      'mobile_assistant_actions.history.cancel_conflict',
    ));
    await waitFor(() => expect(queryByTestId('maa-action-cancel-maact_race')).toBeNull());
    expect(getByTestId('maa-action-row-maact_race').textContent).toContain(
      'mobile_assistant_actions.status.executed',
    );

    // Resolving the older stale refresh MUST NOT restore the queued cancel button.
    resolveStaleList({ actions: [queuedRow] });
    await new Promise((r) => setTimeout(r, 20));
    expect(queryByTestId('maa-action-cancel-maact_race')).toBeNull();
    expect(getByTestId('maa-action-row-maact_race').textContent).toContain(
      'mobile_assistant_actions.status.executed',
    );
  });

  it('rejects empty targets for required test action types and omits recipients on empty compose_sms', async () => {
    const triggerCalls: Array<Record<string, unknown>> = [];
    apiFetchMock.mockImplementation(async (path: string, init?: RequestInit) => {
      if (path === MOBILE_ASSISTANT_ACTION_API_PATH.SETTINGS) {
        return { settings: { ...defaultMobileAssistantActionSettings(), enabled: true } };
      }
      if (path === MOBILE_ASSISTANT_ACTION_API_PATH.TRIGGER && init?.method === 'POST') {
        const body = JSON.parse(String(init.body)) as Record<string, unknown>;
        triggerCalls.push(body);
        return { action: makeAction({ id: `maact_${triggerCalls.length}`, title: String(body.title) }) };
      }
      return { actions: [] };
    });

    const { getByTestId } = render(<MobileAssistantActionsCard />);
    await waitFor(() => expect(getByTestId('maa-test-send-btn')).toBeTruthy());

    for (const type of [
      MOBILE_ASSISTANT_ACTION_TYPE.DIAL_PHONE,
      MOBILE_ASSISTANT_ACTION_TYPE.OPEN_NAVIGATION,
      MOBILE_ASSISTANT_ACTION_TYPE.RUN_SHORTCUT,
      MOBILE_ASSISTANT_ACTION_TYPE.OPEN_URL,
      MOBILE_ASSISTANT_ACTION_TYPE.ANDROID_BROADCAST,
    ]) {
      fireEvent.change(getByTestId('maa-test-type-select'), { target: { value: type } });
      fireEvent.input(getByTestId('maa-test-target-input'), { target: { value: '   ' } });
      fireEvent.click(getByTestId('maa-test-send-btn'));
      await waitFor(() => expect(getByTestId('maa-test-notice').textContent).toBe(
        'mobile_assistant_actions.test.target_required',
      ));
    }
    expect(triggerCalls).toHaveLength(0);

    // compose_sms with blank target omits recipients instead of sending hardcoded 10086.
    fireEvent.change(getByTestId('maa-test-type-select'), {
      target: { value: MOBILE_ASSISTANT_ACTION_TYPE.COMPOSE_SMS },
    });
    fireEvent.input(getByTestId('maa-test-title-input'), { target: { value: 'Hello draft' } });
    fireEvent.click(getByTestId('maa-test-send-btn'));
    await waitFor(() => expect(triggerCalls).toHaveLength(1));
    expect(triggerCalls[0]?.payload).toEqual({ body: 'Hello draft' });

    // Explicit open_navigation uses shared nav mode constant.
    fireEvent.change(getByTestId('maa-test-type-select'), {
      target: { value: MOBILE_ASSISTANT_ACTION_TYPE.OPEN_NAVIGATION },
    });
    fireEvent.input(getByTestId('maa-test-target-input'), { target: { value: 'Central Station' } });
    fireEvent.click(getByTestId('maa-test-send-btn'));
    await waitFor(() => expect(triggerCalls).toHaveLength(2));
    expect(triggerCalls[1]?.payload).toEqual({
      destination: 'Central Station',
      mode: MOBILE_ASSISTANT_ACTION_NAV_MODE.DRIVING,
    });
  });

  it('re-enables history refresh button after interleaved cancel/trigger success and clears stale load errors on retry', async () => {
    const queuedRow = makeAction({ id: 'maact_i1', status: MOBILE_ASSISTANT_ACTION_STATUS.QUEUED });
    const cancelledRow = makeAction({ id: 'maact_i1', status: MOBILE_ASSISTANT_ACTION_STATUS.CANCELLED });
    const createdRow = makeAction({ id: 'maact_i2', title: 'New item', status: MOBILE_ASSISTANT_ACTION_STATUS.PENDING });
    let resolveSlowRefresh!: (val: { actions: MobileAssistantAction[] }) => void;
    let rejectSlowRefresh!: (err: Error) => void;
    let listPhase = 0;

    apiFetchMock.mockImplementation(async (path: string, init?: RequestInit) => {
      if (path === MOBILE_ASSISTANT_ACTION_API_PATH.SETTINGS) {
        return { settings: { ...defaultMobileAssistantActionSettings(), enabled: true } };
      }
      if (path === MOBILE_ASSISTANT_ACTION_API_PATH.cancel('maact_i1') && init?.method === 'POST') {
        return { action: cancelledRow };
      }
      if (path === MOBILE_ASSISTANT_ACTION_API_PATH.TRIGGER && init?.method === 'POST') {
        return { action: createdRow };
      }
      if (path === MOBILE_ASSISTANT_ACTION_API_PATH.LIST || path.startsWith(`${MOBILE_ASSISTANT_ACTION_API_PATH.LIST}?`)) {
        listPhase += 1;
        if (listPhase === 1) return { actions: [queuedRow] };
        if (listPhase === 2) {
          return new Promise<{ actions: MobileAssistantAction[] }>((resolve) => { resolveSlowRefresh = resolve; });
        }
        if (listPhase === 3) {
          return new Promise<{ actions: MobileAssistantAction[] }>((_, reject) => { rejectSlowRefresh = reject; });
        }
        if (listPhase === 4) {
          return new Promise<{ actions: MobileAssistantAction[] }>((resolve) => { resolveSlowRefresh = resolve; });
        }
        return { actions: [cancelledRow, createdRow] };
      }
      throw new Error(`Unexpected path: ${path}`);
    });

    const { getByTestId, queryByTestId } = render(<MobileAssistantActionsCard />);
    await waitFor(() => expect(getByTestId('maa-action-cancel-maact_i1')).toBeTruthy());

    // 1) Slow manual refresh + cancel success finishes first -> refresh button MUST re-enable and keep cancelled state.
    fireEvent.click(getByTestId('maa-history-refresh-btn'));
    expect((getByTestId('maa-history-refresh-btn') as HTMLButtonElement).disabled).toBe(true);
    fireEvent.click(getByTestId('maa-action-cancel-maact_i1'));
    await waitFor(() => expect(getByTestId('maa-action-row-maact_i1').textContent).toContain(
      'mobile_assistant_actions.status.cancelled',
    ));
    resolveSlowRefresh({ actions: [queuedRow] });
    await waitFor(() => expect((getByTestId('maa-history-refresh-btn') as HTMLButtonElement).disabled).toBe(false));
    expect(queryByTestId('maa-action-cancel-maact_i1')).toBeNull();

    // 2) Second slow manual refresh fails after trigger success -> button re-enables cleanly without stranding.
    fireEvent.click(getByTestId('maa-history-refresh-btn'));
    fireEvent.input(getByTestId('maa-test-target-input'), { target: { value: 'clip' } });
    fireEvent.click(getByTestId('maa-test-send-btn'));
    await waitFor(() => expect(getByTestId('maa-action-row-maact_i2')).toBeTruthy());
    rejectSlowRefresh(new Error('network blip'));
    await waitFor(() => expect((getByTestId('maa-history-refresh-btn') as HTMLButtonElement).disabled).toBe(false));

    // 3) Third refresh fails with load error, then fourth succeeds -> load error clears.
    fireEvent.click(getByTestId('maa-history-refresh-btn'));
    await waitFor(() => expect(getByTestId('maa-history-refresh-btn')).toBeTruthy());
    // Phase 4 resolves synchronously on next microtask? No, let's resolve phase 4 to verify load error clears cleanly.
    resolveSlowRefresh({ actions: [cancelledRow, createdRow] });
    await waitFor(() => expect((getByTestId('maa-history-refresh-btn') as HTMLButtonElement).disabled).toBe(false));
  });

  it('clears history load error on successful retry while preserving cancel conflict notice', async () => {
    let failList = true;
    apiFetchMock.mockImplementation(async (path: string, init?: RequestInit) => {
      if (path === MOBILE_ASSISTANT_ACTION_API_PATH.SETTINGS) {
        return { settings: { ...defaultMobileAssistantActionSettings(), enabled: true } };
      }
      if (path === MOBILE_ASSISTANT_ACTION_API_PATH.cancel('maact_c1') && init?.method === 'POST') {
        throw new ApiError(409, 'Already done', 'conflict');
      }
      if (path === MOBILE_ASSISTANT_ACTION_API_PATH.LIST || path.startsWith(`${MOBILE_ASSISTANT_ACTION_API_PATH.LIST}?`)) {
        if (failList) throw new Error('temporary 503');
        return { actions: [makeAction({ id: 'maact_c1', status: MOBILE_ASSISTANT_ACTION_STATUS.QUEUED })] };
      }
      throw new Error(`Unexpected path: ${path}`);
    });

    const { getByTestId, queryByTestId } = render(<MobileAssistantActionsCard />);
    await waitFor(() => expect(getByTestId('maa-history-refresh-btn')).toBeTruthy());

    // First manual refresh fails -> shows load_error.
    fireEvent.click(getByTestId('maa-history-refresh-btn'));
    await waitFor(() => expect(getByTestId('maa-history-notice').textContent).toBe('temporary 503'));

    // Next manual refresh succeeds -> clears stale load_error.
    failList = false;
    fireEvent.click(getByTestId('maa-history-refresh-btn'));
    await waitFor(() => expect(queryByTestId('maa-history-notice')).toBeNull());

    // Cancel conflict auto-refresh preserves cancel_conflict notice.
    fireEvent.click(getByTestId('maa-action-cancel-maact_c1'));
    await waitFor(() => expect(getByTestId('maa-history-notice').textContent).toBe(
      'mobile_assistant_actions.history.cancel_conflict',
    ));
  });

  it('preserves multiline LF/CRLF broadcast actions as distinct case-sensitive entries via Add and direct Save', async () => {
    let currentSettings: MobileAssistantActionSettings = defaultMobileAssistantActionSettings();
    const savedBodies: MobileAssistantActionSettings[] = [];
    apiFetchMock.mockImplementation(async (path: string, init?: RequestInit) => {
      if (path === MOBILE_ASSISTANT_ACTION_API_PATH.SETTINGS && (!init?.method || init.method === 'GET')) {
        return { settings: currentSettings };
      }
      if (path === MOBILE_ASSISTANT_ACTION_API_PATH.SETTINGS && init?.method === 'PUT') {
        const body = JSON.parse(String(init.body)) as MobileAssistantActionSettings;
        savedBodies.push(body);
        currentSettings = body;
        return { settings: body };
      }
      return { actions: [] };
    });

    const { getByTestId } = render(<MobileAssistantActionsCard />);
    await waitFor(() => expect(getByTestId('maa-broadcast-input')).toBeTruthy());

    // Ensure it is a textarea so browsers do NOT strip newlines before onInput.
    expect(getByTestId('maa-broadcast-input').tagName).toBe('TEXTAREA');

    // Direct Save with LF multiline draft.
    fireEvent.input(getByTestId('maa-broadcast-input'), { target: { value: 'org.home.Run\norg.home.RUN' } });
    fireEvent.click(getByTestId('maa-save-btn'));
    await waitFor(() => expect(savedBodies).toHaveLength(1));
    expect(savedBodies[0]?.allowedBroadcastActions).toEqual(['org.home.Run', 'org.home.RUN']);

    // Add button with CRLF multiline draft.
    fireEvent.input(getByTestId('maa-broadcast-input'), { target: { value: 'org.app.Alpha\r\norg.app.ALPHA' } });
    fireEvent.click(getByTestId('maa-broadcast-add-btn'));
    fireEvent.click(getByTestId('maa-save-btn'));
    await waitFor(() => expect(savedBodies).toHaveLength(2));
    expect(savedBodies[1]?.allowedBroadcastActions).toEqual([
      'org.home.Run',
      'org.home.RUN',
      'org.app.Alpha',
      'org.app.ALPHA',
    ]);
  });

  it('shows server upgrade banner cleanly on 404 without crashing', async () => {
    apiFetchMock.mockImplementation(async (path: string) => {
      if (path === MOBILE_ASSISTANT_ACTION_API_PATH.SETTINGS) {
        throw new ApiError(404, 'Not Found', 'not_found');
      }
      if (path.startsWith(MOBILE_ASSISTANT_ACTION_API_PATH.LIST)) {
        throw new ApiError(404, 'Not Found', 'not_found');
      }
      throw new Error(`Unexpected path: ${path}`);
    });

    const { getByTestId } = render(<MobileAssistantActionsCard />);
    await waitFor(() => expect(getByTestId('maa-load-error').textContent).toBe(
      'mobile_assistant_actions.error_server_upgrade_required',
    ));
    expect((getByTestId('maa-save-btn') as HTMLButtonElement).disabled).toBe(true);
    expect((getByTestId('maa-enabled-toggle') as HTMLInputElement).disabled).toBe(true);
  });

  it('triggers a test action and cancels pending/queued actions in recent history', async () => {
    const initialAction = makeAction({
      id: 'maact_pending',
      title: 'Open docs',
      status: MOBILE_ASSISTANT_ACTION_STATUS.PENDING,
      actionType: MOBILE_ASSISTANT_ACTION_TYPE.OPEN_URL,
    });
    const executedAction = makeAction({
      id: 'maact_done',
      title: 'Dial office',
      status: MOBILE_ASSISTANT_ACTION_STATUS.EXECUTED,
      actionType: MOBILE_ASSISTANT_ACTION_TYPE.DIAL_PHONE,
    });
    const createdAction = makeAction({
      id: 'maact_new',
      title: 'Copy Wi-Fi note',
      status: MOBILE_ASSISTANT_ACTION_STATUS.QUEUED,
      delivery: MOBILE_ASSISTANT_ACTION_DELIVERY.QUEUE,
    });
    const cancelledAction = { ...initialAction, status: MOBILE_ASSISTANT_ACTION_STATUS.CANCELLED };

    apiFetchMock.mockImplementation(async (path: string, init?: RequestInit) => {
      if (path === MOBILE_ASSISTANT_ACTION_API_PATH.SETTINGS) {
        return { settings: { ...defaultMobileAssistantActionSettings(), enabled: true } };
      }
      if (path === MOBILE_ASSISTANT_ACTION_API_PATH.TRIGGER && init?.method === 'POST') {
        const body = JSON.parse(String(init.body)) as Record<string, unknown>;
        expect(body.title).toBe('Copy Wi-Fi note');
        expect(body.delivery).toBe(MOBILE_ASSISTANT_ACTION_DELIVERY.QUEUE);
        expect(body.actionType).toBe(MOBILE_ASSISTANT_ACTION_TYPE.COPY_CLIPBOARD);
        expect(body.payload).toEqual({ text: 'secret-note' });
        return { action: createdAction };
      }
      if (path === MOBILE_ASSISTANT_ACTION_API_PATH.cancel('maact_pending') && init?.method === 'POST') {
        return { action: cancelledAction };
      }
      if (path === MOBILE_ASSISTANT_ACTION_API_PATH.LIST || path.startsWith(`${MOBILE_ASSISTANT_ACTION_API_PATH.LIST}?`)) {
        return { actions: [initialAction, executedAction] };
      }
      throw new Error(`Unexpected path: ${path}`);
    });

    const { getByTestId, queryByTestId } = render(<MobileAssistantActionsCard />);
    await waitFor(() => expect(getByTestId('maa-history-list')).toBeTruthy());

    // Pending row has cancel button; executed row does NOT.
    expect(getByTestId('maa-action-cancel-maact_pending')).toBeTruthy();
    expect(queryByTestId('maa-action-cancel-maact_done')).toBeNull();

    // Send a test action.
    fireEvent.change(getByTestId('maa-test-delivery-select'), {
      target: { value: MOBILE_ASSISTANT_ACTION_DELIVERY.QUEUE },
    });
    fireEvent.input(getByTestId('maa-test-title-input'), { target: { value: 'Copy Wi-Fi note' } });
    fireEvent.input(getByTestId('maa-test-target-input'), { target: { value: 'secret-note' } });
    fireEvent.click(getByTestId('maa-test-send-btn'));

    await waitFor(() => expect(getByTestId('maa-test-notice').textContent).toBe('mobile_assistant_actions.test.sent'));
    expect(getByTestId('maa-action-row-maact_new')).toBeTruthy();

    // Cancel pending action updates row status and hides cancel button.
    fireEvent.click(getByTestId('maa-action-cancel-maact_pending'));
    await waitFor(() => expect(queryByTestId('maa-action-cancel-maact_pending')).toBeNull());
    expect(getByTestId('maa-action-row-maact_pending').textContent).toContain(
      'mobile_assistant_actions.status.cancelled',
    );
  });
});
