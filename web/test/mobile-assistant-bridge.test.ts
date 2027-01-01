import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  MOBILE_ASSISTANT_API_PATH,
  MOBILE_ASSISTANT_COMMAND,
  MOBILE_ASSISTANT_COMMAND_STATUS,
  MOBILE_ASSISTANT_ERROR,
  MOBILE_ASSISTANT_WS_MSG,
} from '@shared/mobile-assistant.js';
import {
  attachNativePersonalAssistantLifecycleListeners,
  clearNativePersonalAssistantAuth,
  configureNativePersonalAssistantAuth,
  detachNativePersonalAssistantLifecycleListeners,
  drainPendingMobileAssistantCommands,
  getNativePersonalAssistantCurrentLocation,
  getNativePersonalAssistantStatus,
  handleMobileAssistantPendingWsMessage,
  hasNativePersonalAssistantSmsOptions,
  hasNativePersonalAssistantSmsSync,
  isAndroidNativePersonalAssistantAvailable,
  openNativePersonalAssistantSettings,
  resetMobileAssistantBridgeForTests,
  runNativePersonalAssistantSelfCheck,
  setNativePersonalAssistantCapability,
  setNativePersonalAssistantDeviceName,
  setNativePersonalAssistantSmsOptions,
  syncNativePersonalAssistantDevice,
  syncNativePersonalAssistantSmsNow,
} from '../src/mobile-assistant-bridge.js';

describe('web/src/mobile-assistant-bridge', () => {
  const originalCapacitor = (globalThis as Record<string, unknown>).Capacitor;

  beforeEach(() => {
    resetMobileAssistantBridgeForTests();
    delete (globalThis as Record<string, unknown>).Capacitor;
  });

  afterEach(() => {
    resetMobileAssistantBridgeForTests();
    if (originalCapacitor === undefined) {
      delete (globalThis as Record<string, unknown>).Capacitor;
    } else {
      (globalThis as Record<string, unknown>).Capacitor = originalCapacitor;
    }
  });

  it('silently degrades without native plugin methods', async () => {
    const fetchImpl = vi.fn();
    expect(await getNativePersonalAssistantStatus()).toBeNull();
    expect(await setNativePersonalAssistantCapability('location', true)).toBeNull();
    expect(await syncNativePersonalAssistantDevice({ apiFetchImpl: fetchImpl as never })).toBe(false);
    expect(await handleMobileAssistantPendingWsMessage({
      type: MOBILE_ASSISTANT_WS_MSG.COMMAND_PENDING,
      commandId: 'macmd_1',
      deviceId: 'dev_1',
      command: MOBILE_ASSISTANT_COMMAND.LOCATION_GET_CURRENT,
      expiresAt: Date.now() + 5_000,
    }, { apiFetchImpl: fetchImpl as never })).toBe(false);
    expect(fetchImpl).not.toHaveBeenCalled();
  });

  it('syncs device registration, drains pending commands, and deduplicates WS wakes per commandId', async () => {
    const executeMock = vi.fn(async () => ({ ok: true, data: { latitude: 31.2, longitude: 121.5, timestampMs: 1_000 } }));
    (globalThis as Record<string, unknown>).Capacitor = {
      isNativePlatform: () => true,
      Plugins: {
        ImcodesPro: {
          syncPersonalAssistantDevice: vi.fn(async () => ({
            supported: true,
            deviceId: 'iphone-1',
            platform: 'ios',
            deviceName: 'My iPhone',
            capabilities: { location: true, alarm: true },
          })),
          executePersonalAssistantCommand: executeMock,
        },
      },
    };

    const requests: Array<{ path: string; body?: string }> = [];
    const apiFetchImpl = vi.fn(async (path: string, init?: RequestInit) => {
      requests.push({ path, body: init?.body ? String(init.body) : undefined });
      if (path.startsWith(MOBILE_ASSISTANT_API_PATH.COMMANDS_PENDING)) {
        return {
          ok: true,
          commands: [{
            commandId: 'macmd_dup',
            deviceId: 'iphone-1',
            command: MOBILE_ASSISTANT_COMMAND.LOCATION_GET_CURRENT,
            payload: {},
            createdAt: 1,
            expiresAt: Date.now() + 10_000,
          }],
        };
      }
      if (path === MOBILE_ASSISTANT_API_PATH.commandById('macmd_dup')) {
        return {
          ok: true,
          command: {
            commandId: 'macmd_dup',
            deviceId: 'iphone-1',
            command: MOBILE_ASSISTANT_COMMAND.LOCATION_GET_CURRENT,
            payload: {},
            status: 'pending',
            createdAt: 1,
            expiresAt: Date.now() + 10_000,
          },
        };
      }
      return { ok: true };
    });

    expect(await syncNativePersonalAssistantDevice({ apiFetchImpl: apiFetchImpl as never })).toBe(true);
    expect(requests[0]?.path).toBe(MOBILE_ASSISTANT_API_PATH.DEVICES_REGISTER);
    expect(executeMock).toHaveBeenCalledTimes(1);

    // Duplicate WS wake for the same commandId must be ignored.
    const dup = await handleMobileAssistantPendingWsMessage({
      type: MOBILE_ASSISTANT_WS_MSG.COMMAND_PENDING,
      commandId: 'macmd_dup',
      deviceId: 'iphone-1',
      command: MOBILE_ASSISTANT_COMMAND.LOCATION_GET_CURRENT,
      expiresAt: Date.now() + 10_000,
    }, { apiFetchImpl: apiFetchImpl as never });
    expect(dup).toBe(false);
    expect(executeMock).toHaveBeenCalledTimes(1);
  });

  it('skips WS wakes targeting another device, mismatched detail, terminal status, or missing local deviceId', async () => {
    const executeMock = vi.fn(async () => ({ ok: true, data: {} }));
    const getStatusMock = vi.fn(async () => ({ supported: true, deviceId: 'iphone-a', platform: 'ios', deviceName: 'A', capabilities: { alarm: true } }));
    (globalThis as Record<string, unknown>).Capacitor = {
      isNativePlatform: () => true,
      Plugins: {
        ImcodesPro: {
          getPersonalAssistantStatus: getStatusMock,
          executePersonalAssistantCommand: executeMock,
        },
      },
    };
    const apiFetchImpl = vi.fn(async (path: string) => {
      if (path === MOBILE_ASSISTANT_API_PATH.commandById('macmd_mismatch_detail')) {
        return {
          ok: true,
          command: {
            commandId: 'macmd_mismatch_detail',
            deviceId: 'iphone-b',
            command: MOBILE_ASSISTANT_COMMAND.ALARM_LIST,
            payload: {},
            status: MOBILE_ASSISTANT_COMMAND_STATUS.PENDING,
            createdAt: Date.now(),
            expiresAt: Date.now() + 10_000,
          },
        };
      }
      if (path === MOBILE_ASSISTANT_API_PATH.commandById('macmd_terminal')) {
        return {
          ok: true,
          command: {
            commandId: 'macmd_terminal',
            deviceId: 'iphone-a',
            command: MOBILE_ASSISTANT_COMMAND.ALARM_LIST,
            payload: {},
            status: MOBILE_ASSISTANT_COMMAND_STATUS.COMPLETED,
            createdAt: Date.now(),
            expiresAt: Date.now() + 10_000,
          },
        };
      }
      return { ok: true };
    });

    // Two phones on the same account: phone A ignores wake addressed to phone B without even fetching detail.
    expect(await handleMobileAssistantPendingWsMessage({
      type: MOBILE_ASSISTANT_WS_MSG.COMMAND_PENDING,
      commandId: 'macmd_other',
      deviceId: 'iphone-b',
      command: MOBILE_ASSISTANT_COMMAND.ALARM_LIST,
      expiresAt: Date.now() + 10_000,
    }, { apiFetchImpl: apiFetchImpl as never })).toBe(false);
    expect(apiFetchImpl).not.toHaveBeenCalled();

    // Detail mismatch and terminal status are also skipped.
    expect(await handleMobileAssistantPendingWsMessage({
      type: MOBILE_ASSISTANT_WS_MSG.COMMAND_PENDING,
      commandId: 'macmd_mismatch_detail',
      deviceId: 'iphone-a',
      command: MOBILE_ASSISTANT_COMMAND.ALARM_LIST,
      expiresAt: Date.now() + 10_000,
    }, { apiFetchImpl: apiFetchImpl as never })).toBe(false);

    expect(await handleMobileAssistantPendingWsMessage({
      type: MOBILE_ASSISTANT_WS_MSG.COMMAND_PENDING,
      commandId: 'macmd_terminal',
      deviceId: 'iphone-a',
      command: MOBILE_ASSISTANT_COMMAND.ALARM_LIST,
      expiresAt: Date.now() + 10_000,
    }, { apiFetchImpl: apiFetchImpl as never })).toBe(false);

    // Already-expired wake is skipped before fetching.
    expect(await handleMobileAssistantPendingWsMessage({
      type: MOBILE_ASSISTANT_WS_MSG.COMMAND_PENDING,
      commandId: 'macmd_expired',
      deviceId: 'iphone-a',
      command: MOBILE_ASSISTANT_COMMAND.ALARM_LIST,
      expiresAt: Date.now() - 100,
    }, { apiFetchImpl: apiFetchImpl as never })).toBe(false);

    // Missing local deviceId is skipped cleanly.
    resetMobileAssistantBridgeForTests();
    getStatusMock.mockResolvedValueOnce({ supported: true, deviceId: '', platform: 'ios', deviceName: 'A', capabilities: {} });
    expect(await handleMobileAssistantPendingWsMessage({
      type: MOBILE_ASSISTANT_WS_MSG.COMMAND_PENDING,
      commandId: 'macmd_no_local_id',
      deviceId: 'iphone-a',
      command: MOBILE_ASSISTANT_COMMAND.ALARM_LIST,
      expiresAt: Date.now() + 10_000,
    }, { apiFetchImpl: apiFetchImpl as never })).toBe(false);

    expect(executeMock).not.toHaveBeenCalled();
  });

  it('skips queued drain commands that expire while a slow earlier item runs', async () => {
    const executedIds: string[] = [];
    (globalThis as Record<string, unknown>).Capacitor = {
      isNativePlatform: () => true,
      Plugins: {
        ImcodesPro: {
          executePersonalAssistantCommand: vi.fn(async (args: { commandId: string }) => {
            executedIds.push(args.commandId);
            if (args.commandId === 'macmd_slow') {
              await new Promise((resolve) => setTimeout(resolve, 60));
            }
            return { ok: true, data: {} };
          }),
        },
      },
    };
    const now = Date.now();
    const apiFetchImpl = vi.fn(async (path: string) => {
      if (path.startsWith(MOBILE_ASSISTANT_API_PATH.COMMANDS_PENDING)) {
        return {
          ok: true,
          commands: [
            {
              commandId: 'macmd_slow',
              deviceId: 'iphone-1',
              command: MOBILE_ASSISTANT_COMMAND.ALARM_LIST,
              payload: {},
              createdAt: now,
              expiresAt: now + 5_000,
            },
            {
              commandId: 'macmd_short_ttl',
              deviceId: 'iphone-1',
              command: MOBILE_ASSISTANT_COMMAND.ALARM_LIST,
              payload: {},
              createdAt: now,
              expiresAt: now + 20,
            },
            {
              commandId: 'macmd_wrong_device',
              deviceId: 'iphone-other',
              command: MOBILE_ASSISTANT_COMMAND.ALARM_LIST,
              payload: {},
              createdAt: now,
              expiresAt: now + 5_000,
            },
          ],
        };
      }
      return { ok: true };
    });

    const count = await drainPendingMobileAssistantCommands('iphone-1', { apiFetchImpl: apiFetchImpl as never });
    expect(count).toBe(1);
    expect(executedIds).toEqual(['macmd_slow']);
  });

  it('uses Android MobileAssistant plugin when ImcodesPro is absent and supports auth/settings/self-check', async () => {
    const configureAuth = vi.fn(async () => ({ ok: true }));
    const clearAuth = vi.fn(async () => ({ ok: true }));
    const openSystemSettings = vi.fn(async () => ({ ok: true }));
    const runPermissionSelfCheck = vi.fn(async () => ({
      supported: true,
      deviceId: 'android-pixel-1',
      platform: 'android' as const,
      deviceName: 'Pixel',
      capabilities: { location: false, backgroundLocation: false, alarm: true, calendar: false, reminders: false },
    }));
    (globalThis as Record<string, unknown>).Capacitor = {
      isNativePlatform: () => true,
      getPlatform: () => 'android',
      Plugins: {
        MobileAssistant: {
          getPersonalAssistantStatus: vi.fn(async () => ({
            supported: true,
            deviceId: 'android-pixel-1',
            platform: 'android',
            deviceName: 'Pixel',
            capabilities: { location: false, backgroundLocation: false, alarm: true, calendar: false, reminders: false },
          })),
          configureAuth,
          clearAuth,
          openSystemSettings,
          runPermissionSelfCheck,
        },
      },
    };

    expect(isAndroidNativePersonalAssistantAvailable()).toBe(true);
    expect(await configureNativePersonalAssistantAuth({
      serverOrigin: 'https://app.im.codes',
      userId: 'u-1',
      apiKey: 'k-1',
    })).toBe(true);
    expect(configureAuth).toHaveBeenCalledWith({
      serverOrigin: 'https://app.im.codes',
      userId: 'u-1',
      apiKey: 'k-1',
    });
    expect(await openNativePersonalAssistantSettings('alarm')).toBe(true);
    expect(openSystemSettings).toHaveBeenCalledWith({ section: 'alarm' });
    expect((await runNativePersonalAssistantSelfCheck())?.deviceId).toBe('android-pixel-1');
    await clearNativePersonalAssistantAuth();
    expect(clearAuth).toHaveBeenCalledTimes(1);
  });

  it('passes expiresAt/userId/serverOrigin and skips POST /result on skipReport or duplicate/transient errors', async () => {
    const outcomes = [
      { ok: false, errorCode: MOBILE_ASSISTANT_ERROR.COMMAND_IN_FLIGHT, errorMessage: 'busy' },
      { ok: false, errorCode: MOBILE_ASSISTANT_ERROR.ACCOUNT_MISMATCH, errorMessage: 'switched' },
      { ok: false, errorCode: MOBILE_ASSISTANT_ERROR.COMMAND_EXPIRED, errorMessage: 'expired' },
      { ok: true, duplicate: true, skipReport: true, data: { cached: true } },
    ];
    let idx = 0;
    const executeMock = vi.fn(async () => outcomes[idx++] ?? { ok: true, data: {} });
    (globalThis as Record<string, unknown>).Capacitor = {
      isNativePlatform: () => true,
      getPlatform: () => 'android',
      Plugins: {
        MobileAssistant: {
          configureAuth: vi.fn(async () => ({ ok: true })),
          executePersonalAssistantCommand: executeMock,
        },
      },
    };

    await configureNativePersonalAssistantAuth({
      serverOrigin: 'https://app.im.codes/',
      userId: 'u-1',
      apiKey: 'k-1',
    });

    const now = Date.now();
    const postedPaths: string[] = [];
    const apiFetchImpl = vi.fn(async (path: string) => {
      if (path.startsWith(MOBILE_ASSISTANT_API_PATH.COMMANDS_PENDING)) {
        return {
          ok: true,
          commands: outcomes.map((_, i) => ({
            commandId: `macmd_skip_${i}`,
            deviceId: 'android-1',
            command: MOBILE_ASSISTANT_COMMAND.ALARM_LIST,
            payload: {},
            createdAt: now,
            expiresAt: now + 10_000,
          })),
        };
      }
      postedPaths.push(path);
      return { ok: true };
    });

    const executed = await drainPendingMobileAssistantCommands('android-1', { apiFetchImpl: apiFetchImpl as never });
    expect(executed).toBe(0);
    expect(postedPaths).toEqual([]);
    expect(executeMock).toHaveBeenCalledTimes(outcomes.length);
    expect(executeMock.mock.calls[0]?.[0]).toMatchObject({
      commandId: 'macmd_skip_0',
      userId: 'u-1',
      serverOrigin: 'https://app.im.codes',
      expiresAt: now + 10_000,
    });
  });

  it('aborts WS command execution when auth switches during detail fetch or mid-execution', async () => {
    let resolveDetail!: (value: unknown) => void;
    let resolveExec!: (value: unknown) => void;
    const executeMock = vi.fn(
      () => new Promise<{ ok: boolean; data?: unknown }>((resolve) => { resolveExec = resolve; }),
    );
    (globalThis as Record<string, unknown>).Capacitor = {
      isNativePlatform: () => true,
      getPlatform: () => 'android',
      Plugins: {
        MobileAssistant: {
          configureAuth: vi.fn(async () => ({ ok: true })),
          getPersonalAssistantStatus: vi.fn(async () => ({
            supported: true,
            deviceId: 'android-1',
            platform: 'android',
            deviceName: 'Pixel',
            capabilities: { alarm: true },
          })),
          executePersonalAssistantCommand: executeMock,
        },
      },
    };

    await configureNativePersonalAssistantAuth({
      serverOrigin: 'https://app.im.codes',
      userId: 'u-a',
      apiKey: 'k-a',
    });

    const postedPaths: string[] = [];
    const detailFetch = vi.fn((path: string) => {
      if (path === MOBILE_ASSISTANT_API_PATH.commandById('macmd_switch_fetch')) {
        return new Promise((resolve) => { resolveDetail = resolve; });
      }
      postedPaths.push(path);
      return Promise.resolve({ ok: true });
    });

    const wsPromise = handleMobileAssistantPendingWsMessage({
      type: MOBILE_ASSISTANT_WS_MSG.COMMAND_PENDING,
      commandId: 'macmd_switch_fetch',
      deviceId: 'android-1',
      command: MOBILE_ASSISTANT_COMMAND.ALARM_LIST,
      expiresAt: Date.now() + 10_000,
    }, { apiFetchImpl: detailFetch as never });

    await vi.waitFor(() => expect(detailFetch).toHaveBeenCalledTimes(1));
    await configureNativePersonalAssistantAuth({
      serverOrigin: 'https://app.im.codes',
      userId: 'u-b',
      apiKey: 'k-b',
    });
    resolveDetail({
      ok: true,
      command: {
        commandId: 'macmd_switch_fetch',
        deviceId: 'android-1',
        command: MOBILE_ASSISTANT_COMMAND.ALARM_LIST,
        payload: {},
        status: MOBILE_ASSISTANT_COMMAND_STATUS.PENDING,
        createdAt: Date.now(),
        expiresAt: Date.now() + 10_000,
      },
    });
    expect(await wsPromise).toBe(false);
    expect(executeMock).not.toHaveBeenCalled();

    // Also test switch during native execution suppresses /result POST.
    const execFetch = vi.fn(async (path: string) => {
      if (path.startsWith(MOBILE_ASSISTANT_API_PATH.COMMANDS_PENDING)) {
        return {
          ok: true,
          commands: [{
            commandId: 'macmd_switch_exec',
            deviceId: 'android-1',
            command: MOBILE_ASSISTANT_COMMAND.ALARM_LIST,
            payload: {},
            createdAt: Date.now(),
            expiresAt: Date.now() + 10_000,
          }],
        };
      }
      postedPaths.push(path);
      return { ok: true };
    });
    const drainPromise = drainPendingMobileAssistantCommands('android-1', { apiFetchImpl: execFetch as never });
    await vi.waitFor(() => expect(executeMock).toHaveBeenCalledTimes(1));
    await clearNativePersonalAssistantAuth();
    resolveExec({ ok: true, data: { alarms: [] } });
    expect(await drainPromise).toBe(0);
    expect(postedPaths).toEqual([]);
  });

  it('coalesces concurrent syncNativePersonalAssistantDevice calls into one trailing pass', async () => {
    let releaseFirst!: (v: unknown) => void;
    let syncCalls = 0;
    (globalThis as Record<string, unknown>).Capacitor = {
      isNativePlatform: () => true,
      getPlatform: () => 'android',
      Plugins: {
        MobileAssistant: {
          syncPersonalAssistantDevice: vi.fn(() => {
            syncCalls += 1;
            if (syncCalls === 1) {
              return new Promise((resolve) => { releaseFirst = resolve; });
            }
            return Promise.resolve({
              supported: true,
              deviceId: 'android-1',
              platform: 'android',
              deviceName: 'Pixel',
              capabilities: { alarm: true },
            });
          }),
          executePersonalAssistantCommand: vi.fn(async () => ({ ok: true, data: {} })),
        },
      },
    };
    const apiFetchImpl = vi.fn(async (path: string) => {
      if (path.startsWith(MOBILE_ASSISTANT_API_PATH.COMMANDS_PENDING)) {
        return { ok: true, commands: [] };
      }
      return { ok: true };
    });

    const p1 = syncNativePersonalAssistantDevice({ apiFetchImpl: apiFetchImpl as never });
    const p2 = syncNativePersonalAssistantDevice({ apiFetchImpl: apiFetchImpl as never });
    const p3 = syncNativePersonalAssistantDevice({ apiFetchImpl: apiFetchImpl as never });
    releaseFirst({
      supported: true,
      deviceId: 'android-1',
      platform: 'android',
      deviceName: 'Pixel',
      capabilities: { alarm: true },
    });
    await Promise.all([p1, p2, p3]);
    expect(syncCalls).toBe(2);
  });

  it('attaches idempotent visibilitychange/online listeners that trigger device sync and clean up', async () => {
    const syncSpy = vi.fn(async () => ({ supported: false }));
    (globalThis as Record<string, unknown>).Capacitor = {
      isNativePlatform: () => true,
      getPlatform: () => 'android',
      Plugins: {
        MobileAssistant: {
          syncPersonalAssistantDevice: syncSpy,
        },
      },
    };

    const cleanup1 = attachNativePersonalAssistantLifecycleListeners();
    const cleanup2 = attachNativePersonalAssistantLifecycleListeners();
    expect(cleanup2).toBe(cleanup1);

    Object.defineProperty(document, 'visibilityState', { value: 'visible', configurable: true });
    document.dispatchEvent(new Event('visibilitychange'));
    window.dispatchEvent(new Event('online'));
    await new Promise((resolve) => setTimeout(resolve, 10));
    expect(syncSpy).toHaveBeenCalled();
    const callsBeforeDetach = syncSpy.mock.calls.length;

    detachNativePersonalAssistantLifecycleListeners();
    document.dispatchEvent(new Event('visibilitychange'));
    window.dispatchEvent(new Event('online'));
    await new Promise((resolve) => setTimeout(resolve, 10));
    expect(syncSpy.mock.calls.length).toBe(callsBeforeDetach);
  });

  it('forwards pushToken/pushBundleId, preserves them across coalesced sync bursts, and clears on auth switch/logout', async () => {
    const pluginSyncCalls: Array<unknown> = [];
    const registerBodies: Array<Record<string, unknown>> = [];
    let releaseFirst!: (v: unknown) => void;
    let callIdx = 0;

    (globalThis as Record<string, unknown>).Capacitor = {
      isNativePlatform: () => true,
      getPlatform: () => 'ios',
      Plugins: {
        ImcodesPro: {
          configureAuth: vi.fn(async () => ({ ok: true })),
          clearAuth: vi.fn(async () => ({ ok: true })),
          syncPersonalAssistantDevice: vi.fn((args?: unknown) => {
            callIdx += 1;
            pluginSyncCalls.push(args);
            if (callIdx === 1) {
              return new Promise((resolve) => { releaseFirst = resolve; });
            }
            return Promise.resolve({
              supported: true,
              deviceId: 'iphone-1',
              platform: 'ios',
              deviceName: 'Main iPhone',
              capabilities: { location: true },
            });
          }),
        },
      },
    };

    const apiFetchImpl = vi.fn(async (path: string, init?: RequestInit) => {
      if (path === MOBILE_ASSISTANT_API_PATH.DEVICES_REGISTER && init?.body) {
        registerBodies.push(JSON.parse(String(init.body)) as Record<string, unknown>);
      }
      return { ok: true, commands: [] };
    });

    await configureNativePersonalAssistantAuth({
      serverOrigin: 'https://app.im.codes',
      userId: 'u-alice',
      apiKey: 'k-alice',
    });

    const tokA = 'a'.repeat(64);
    const p1 = syncNativePersonalAssistantDevice({ apiFetchImpl: apiFetchImpl as never });
    // Burst: queued token push followed immediately by a token-less visibility/online sync.
    const p2 = syncNativePersonalAssistantDevice({
      apiFetchImpl: apiFetchImpl as never,
      pushToken: tokA,
      pushBundleId: 'app.imcodes',
    });
    const p3 = syncNativePersonalAssistantDevice();
    releaseFirst({
      supported: true,
      deviceId: 'iphone-1',
      platform: 'ios',
      deviceName: 'Main iPhone',
      capabilities: { location: true },
    });
    await Promise.all([p1, p2, p3]);

    expect(pluginSyncCalls).toHaveLength(2);
    expect(pluginSyncCalls[1]).toEqual({ pushToken: tokA, pushBundleId: 'app.imcodes' });
    expect(registerBodies).toHaveLength(2);
    expect(registerBodies[1]?.pushToken).toBe(tokA);
    expect(registerBodies[1]?.pushBundleId).toBe('app.imcodes');

    // Subsequent token-less sync for the SAME user keeps the cached pushToken.
    await syncNativePersonalAssistantDevice({ apiFetchImpl: apiFetchImpl as never });
    expect(registerBodies[2]?.pushToken).toBe(tokA);
    expect(registerBodies[2]?.pushBundleId).toBe('app.imcodes');

    // Account switch clears cached pushToken/pushBundleId and drops queued token from User A.
    await configureNativePersonalAssistantAuth({
      serverOrigin: 'https://app.im.codes',
      userId: 'u-bob',
      apiKey: 'k-bob',
    });
    await syncNativePersonalAssistantDevice({ apiFetchImpl: apiFetchImpl as never });
    expect(registerBodies[3]?.pushToken).toBeUndefined();
    expect(registerBodies[3]?.pushBundleId).toBeUndefined();

    // Logout clears cached token even after User B sets one.
    const tokB = 'b'.repeat(64);
    await syncNativePersonalAssistantDevice({ apiFetchImpl: apiFetchImpl as never, pushToken: tokB });
    expect(registerBodies[4]?.pushToken).toBe(tokB);
    await clearNativePersonalAssistantAuth();
    await configureNativePersonalAssistantAuth({
      serverOrigin: 'https://app.im.codes',
      userId: 'u-bob',
      apiKey: 'k-bob',
    });
    await syncNativePersonalAssistantDevice({ apiFetchImpl: apiFetchImpl as never });
    expect(registerBodies[5]?.pushToken).toBeUndefined();
  });

  it('treats native status null as absent, supports explicit clear, and honors newer same-gen updates', async () => {
    const registerBodies: Array<Record<string, unknown>> = [];
    const registerUserIds: Array<string | null | undefined> = [];
    let releaseClear!: (v: unknown) => void;
    let statusMode: 'null' | 'hold_clear' = 'null';

    (globalThis as Record<string, unknown>).Capacitor = {
      isNativePlatform: () => true,
      getPlatform: () => 'ios',
      Plugins: {
        ImcodesPro: {
          configureAuth: vi.fn(async () => ({ ok: true })),
          clearAuth: vi.fn(async () => ({ ok: true })),
          syncPersonalAssistantDevice: vi.fn(() => {
            if (statusMode === 'hold_clear') {
              statusMode = 'null';
              return new Promise((resolve) => { releaseClear = resolve; });
            }
            return Promise.resolve({
              supported: true,
              deviceId: 'iphone-null-1',
              platform: 'ios',
              deviceName: 'Owner iPhone',
              capabilities: { location: true },
              pushToken: null,
              pushBundleId: null,
            });
          }),
        },
      },
    };

    const apiFetchImpl = vi.fn(async (path: string, init?: RequestInit & { expectedUserId?: string | null }) => {
      if (path === MOBILE_ASSISTANT_API_PATH.DEVICES_REGISTER && init?.body) {
        registerUserIds.push(init.expectedUserId);
        registerBodies.push(JSON.parse(String(init.body)) as Record<string, unknown>);
      }
      return { ok: true, commands: [] };
    });

    const authA = { serverOrigin: 'https://server-a.im.codes', userId: 'u-alice' };
    await configureNativePersonalAssistantAuth({ ...authA, apiKey: 'k-alice' });

    const tok1 = '1'.repeat(64);
    const tok2 = '2'.repeat(64);
    // 1) Confirm token and bundleId even when plugin status echoes null.
    await syncNativePersonalAssistantDevice({
      apiFetchImpl: apiFetchImpl as never,
      expectedAuth: authA,
      pushToken: tok1,
      pushBundleId: 'app.imcodes',
    });
    expect(registerBodies[0]?.pushToken).toBe(tok1);
    expect(registerBodies[0]?.pushBundleId).toBe('app.imcodes');
    expect(registerUserIds[0]).toBe('u-alice');

    // 2) Ordinary sync receiving native pushToken: null / pushBundleId: null must preserve confirmed values.
    await syncNativePersonalAssistantDevice({ apiFetchImpl: apiFetchImpl as never });
    expect(registerBodies[1]?.pushToken).toBe(tok1);
    expect(registerBodies[1]?.pushBundleId).toBe('app.imcodes');

    // 3) Explicit clear paused in-flight while a newer confirmation arrives must NOT clobber with null.
    statusMode = 'hold_clear';
    const clearPromise = syncNativePersonalAssistantDevice({
      apiFetchImpl: apiFetchImpl as never,
      expectedAuth: authA,
      pushToken: null,
      pushBundleId: null,
    });
    const newerPromise = syncNativePersonalAssistantDevice({
      apiFetchImpl: apiFetchImpl as never,
      expectedAuth: authA,
      pushToken: tok2,
      pushBundleId: 'app.imcodes.pro',
    });
    releaseClear({
      supported: true,
      deviceId: 'iphone-null-1',
      platform: 'ios',
      deviceName: 'Owner iPhone',
      capabilities: { location: true },
      pushToken: null,
      pushBundleId: null,
    });
    await Promise.all([clearPromise, newerPromise]);
    expect('pushToken' in (registerBodies[2] ?? {})).toBe(false);
    expect('pushBundleId' in (registerBodies[2] ?? {})).toBe(false);
    expect(registerBodies[3]?.pushToken).toBe(tok2);
    expect(registerBodies[3]?.pushBundleId).toBe('app.imcodes.pro');

    // 4) Explicit clear with no newer update sends null and clears cache; subsequent null-status sync omits both.
    await syncNativePersonalAssistantDevice({
      apiFetchImpl: apiFetchImpl as never,
      expectedAuth: authA,
      pushToken: null,
      pushBundleId: null,
    });
    expect(registerBodies[4]?.pushToken).toBeNull();
    expect(registerBodies[4]?.pushBundleId).toBeNull();
    await syncNativePersonalAssistantDevice({ apiFetchImpl: apiFetchImpl as never });
    expect('pushToken' in (registerBodies[5] ?? {})).toBe(false);
    expect('pushBundleId' in (registerBodies[5] ?? {})).toBe(false);

    // 5) Mismatched expectedAuth (different user or server origin) is rejected before caching or registering.
    await configureNativePersonalAssistantAuth({
      serverOrigin: 'https://server-b.im.codes',
      userId: 'u-bob',
      apiKey: 'k-bob',
    });
    const rejectedUser = await syncNativePersonalAssistantDevice({
      apiFetchImpl: apiFetchImpl as never,
      expectedAuth: authA,
      pushToken: tok1,
    });
    const rejectedServer = await syncNativePersonalAssistantDevice({
      apiFetchImpl: apiFetchImpl as never,
      expectedAuth: { serverOrigin: 'https://server-a.im.codes', userId: 'u-bob' },
      pushToken: tok1,
    });
    expect(rejectedUser).toBe(false);
    expect(rejectedServer).toBe(false);
    await syncNativePersonalAssistantDevice({ apiFetchImpl: apiFetchImpl as never });
    expect('pushToken' in (registerBodies[6] ?? {})).toBe(false);
    expect(registerUserIds[6]).toBe('u-bob');
  });

  it('serializes native clearAuth/configureAuth by generation so a late logout never clears a newer login', async () => {
    let nativeAuthOwner: string | null = null;
    const callOrder: string[] = [];
    let releaseClear!: () => void;
    let clearStarted = false;

    (globalThis as Record<string, unknown>).Capacitor = {
      isNativePlatform: () => true,
      getPlatform: () => 'ios',
      Plugins: {
        ImcodesPro: {
          configureAuth: vi.fn(async (opts: { userId: string }) => {
            callOrder.push(`configure:${opts.userId}`);
            nativeAuthOwner = opts.userId;
            return { ok: true };
          }),
          clearAuth: vi.fn(async () => {
            callOrder.push('clear:start');
            clearStarted = true;
            await new Promise<void>((resolve) => { releaseClear = resolve; });
            nativeAuthOwner = null;
            callOrder.push('clear:end');
            return { ok: true };
          }),
        },
      },
    };

    await configureNativePersonalAssistantAuth({
      serverOrigin: 'https://server-a.im.codes',
      userId: 'u-alice',
      apiKey: 'k-alice',
    });
    expect(nativeAuthOwner).toBe('u-alice');

    // Case 1: clearAuth already executing in native code; subsequent configureAuth(bob) waits and wins FIFO.
    const clearPromise = clearNativePersonalAssistantAuth();
    await vi.waitFor(() => expect(clearStarted).toBe(true));
    const bobPromise = configureNativePersonalAssistantAuth({
      serverOrigin: 'https://server-b.im.codes',
      userId: 'u-bob',
      apiKey: 'k-bob',
    });
    releaseClear();
    await Promise.all([clearPromise, bobPromise]);
    expect(nativeAuthOwner).toBe('u-bob');
    expect(callOrder).toEqual(['configure:u-alice', 'clear:start', 'clear:end', 'configure:u-bob']);

    // Case 2: queued stale clearAuth followed synchronously by configureAuth(carol) skips native clearAuth entirely.
    callOrder.length = 0;
    const skippedClear = clearNativePersonalAssistantAuth();
    const carolPromise = configureNativePersonalAssistantAuth({
      serverOrigin: 'https://server-c.im.codes',
      userId: 'u-carol',
      apiKey: 'k-carol',
    });
    await Promise.all([skippedClear, carolPromise]);
    expect(nativeAuthOwner).toBe('u-carol');
    expect(callOrder).toEqual(['configure:u-carol']);
  });

  it('persists custom device name when supported and degrades silently on older plugins', async () => {
    (globalThis as Record<string, unknown>).Capacitor = {
      isNativePlatform: () => true,
      getPlatform: () => 'android',
      Plugins: {
        MobileAssistant: {
          getPersonalAssistantStatus: vi.fn(async () => ({ supported: true })),
        },
      },
    };
    expect(await setNativePersonalAssistantDeviceName('Work Phone')).toBeNull();

    const setNameMock = vi.fn(async ({ deviceName }: { deviceName: string }) => ({
      ok: true,
      deviceName: deviceName || 'Xiaomi 15',
      defaultDeviceName: 'Xiaomi 15',
      customDeviceName: deviceName || null,
    }));
    (globalThis as Record<string, unknown>).Capacitor = {
      isNativePlatform: () => true,
      getPlatform: () => 'android',
      Plugins: {
        MobileAssistant: {
          getPersonalAssistantStatus: vi.fn(async () => ({ supported: true })),
          setPersonalAssistantDeviceName: setNameMock,
        },
      },
    };
    expect(await setNativePersonalAssistantDeviceName('主力机')).toEqual({
      ok: true,
      deviceName: '主力机',
      defaultDeviceName: 'Xiaomi 15',
      customDeviceName: '主力机',
    });
    expect(setNameMock).toHaveBeenCalledWith({ deviceName: '主力机' });
  });

  it('fetches live native location with optional locality/address and triggers background sync', async () => {
    expect(await getNativePersonalAssistantCurrentLocation()).toBeNull();

    (globalThis as Record<string, unknown>).Capacitor = {
      isNativePlatform: () => true,
      getPlatform: () => 'ios',
      Plugins: {
        ImcodesPro: {
          getPersonalAssistantStatus: vi.fn(async () => ({ supported: true })),
        },
      },
    };
    expect(await getNativePersonalAssistantCurrentLocation()).toBeNull();

    const executeMock = vi.fn(async () => ({
      ok: true,
      data: {
        latitude: 31.230416,
        longitude: 121.473701,
        accuracyMeters: 12.4,
        timestampMs: Date.now() - 2_000,
        source: 'gps',
        locality: '  Shanghai  ',
        address: '  No. 1 Zhongshan Rd  ',
      },
    }));
    const syncMock = vi.fn(async () => ({
      supported: true,
      deviceId: 'iphone-loc-1',
      platform: 'ios',
      deviceName: 'My iPhone',
      capabilities: { location: true },
    }));
    (globalThis as Record<string, unknown>).Capacitor = {
      isNativePlatform: () => true,
      getPlatform: () => 'ios',
      Plugins: {
        ImcodesPro: {
          configureAuth: vi.fn(async () => ({ ok: true })),
          executePersonalAssistantCommand: executeMock,
          syncPersonalAssistantDevice: syncMock,
          getPersonalAssistantStatus: vi.fn(async () => ({ supported: true })),
        },
      },
    };

    await configureNativePersonalAssistantAuth({
      serverOrigin: 'https://app.im.codes',
      userId: 'u-loc',
      apiKey: 'k-loc',
    });

    const result = await getNativePersonalAssistantCurrentLocation();
    expect(executeMock).toHaveBeenCalledWith({
      commandId: '',
      command: MOBILE_ASSISTANT_COMMAND.LOCATION_GET_CURRENT,
      payload: {},
      userId: 'u-loc',
      serverOrigin: 'https://app.im.codes',
    });
    expect(result).toMatchObject({
      ok: true,
      stale: false,
      location: {
        latitude: 31.230416,
        longitude: 121.473701,
        accuracyMeters: 12.4,
        source: 'gps',
      },
      locality: 'Shanghai',
      address: 'No. 1 Zhongshan Rd',
    });
    await vi.waitFor(() => expect(syncMock).toHaveBeenCalledTimes(1));
  });

  it('marks old, missing-timestamp, future, or cached-source native ok=true fixes as stale without background sync', async () => {
    const syncMock = vi.fn(async () => ({ supported: false }));
    let payload: Record<string, unknown> = {};
    (globalThis as Record<string, unknown>).Capacitor = {
      isNativePlatform: () => true,
      getPlatform: () => 'android',
      Plugins: {
        MobileAssistant: {
          executePersonalAssistantCommand: vi.fn(async () => ({ ok: true, data: payload })),
          syncPersonalAssistantDevice: syncMock,
          getPersonalAssistantStatus: vi.fn(async () => ({ supported: true })),
        },
      },
    };

    // 1 day old Android locationmanager cached fix wrapped as ok=true.
    payload = {
      latitude: 30.2,
      longitude: 120.1,
      timestampMs: Date.now() - 86_400_000,
      source: 'android-locationmanager',
    };
    const oldRes = await getNativePersonalAssistantCurrentLocation();
    expect(oldRes).toMatchObject({ ok: true, stale: true });

    // Missing timestamp cannot be trusted as live GPS.
    payload = { latitude: 30.2, longitude: 120.1, source: 'android-locationmanager' };
    expect(await getNativePersonalAssistantCurrentLocation()).toMatchObject({ ok: true, stale: true });

    // Explicit cached/last_known source is stale even with current timestamp.
    payload = { latitude: 30.2, longitude: 120.1, timestampMs: Date.now(), source: 'last_known' };
    expect(await getNativePersonalAssistantCurrentLocation()).toMatchObject({ ok: true, stale: true });

    // Far-future timestamp is treated as stale.
    payload = { latitude: 30.2, longitude: 120.1, timestampMs: Date.now() + 60_000, source: 'gps' };
    expect(await getNativePersonalAssistantCurrentLocation()).toMatchObject({ ok: true, stale: true });

    expect(syncMock).not.toHaveBeenCalled();
  });

  it('returns structured errors for native location failures/invalid payloads and discards stale auth-switch results', async () => {
    const syncMock = vi.fn(async () => ({ supported: false }));
    let executeImpl: () => Promise<unknown> = async () => ({
      ok: false,
      errorCode: 'permission_denied',
      errorMessage: 'denied by user',
    });
    (globalThis as Record<string, unknown>).Capacitor = {
      isNativePlatform: () => true,
      getPlatform: () => 'android',
      Plugins: {
        MobileAssistant: {
          configureAuth: vi.fn(async () => ({ ok: true })),
          clearAuth: vi.fn(async () => ({ ok: true })),
          executePersonalAssistantCommand: vi.fn(() => executeImpl()),
          syncPersonalAssistantDevice: syncMock,
          getPersonalAssistantStatus: vi.fn(async () => ({ supported: true })),
        },
      },
    };

    expect(await getNativePersonalAssistantCurrentLocation()).toEqual({
      ok: false,
      errorCode: 'permission_denied',
      errorMessage: 'denied by user',
    });

    executeImpl = async () => ({ ok: false, errorCode: MOBILE_ASSISTANT_ERROR.CAPABILITY_DISABLED });
    expect(await getNativePersonalAssistantCurrentLocation()).toEqual({
      ok: false,
      errorCode: MOBILE_ASSISTANT_ERROR.CAPABILITY_DISABLED,
    });

    executeImpl = async () => ({
      ok: true,
      data: { latitude: 999, longitude: 121.5, timestampMs: 1000 },
    });
    expect(await getNativePersonalAssistantCurrentLocation()).toMatchObject({
      ok: false,
      errorCode: MOBILE_ASSISTANT_ERROR.INVALID_REQUEST,
    });

    executeImpl = async () => ({
      ok: true,
      data: { latitude: Number.NaN, longitude: 121.5, timestampMs: 1000 },
    });
    expect(await getNativePersonalAssistantCurrentLocation()).toMatchObject({
      ok: false,
      errorCode: MOBILE_ASSISTANT_ERROR.INVALID_REQUEST,
    });

    executeImpl = async () => {
      throw new Error('bridge boom');
    };
    expect(await getNativePersonalAssistantCurrentLocation()).toEqual({
      ok: false,
      errorCode: MOBILE_ASSISTANT_ERROR.EXECUTION_FAILED,
      errorMessage: 'bridge boom',
    });
    expect(syncMock).not.toHaveBeenCalled();

    // Auth switch mid-flight must discard stale coordinates and skip background sync.
    let resolveInFlight!: (v: unknown) => void;
    executeImpl = () => new Promise((resolve) => { resolveInFlight = resolve; });
    await configureNativePersonalAssistantAuth({
      serverOrigin: 'https://app.im.codes',
      userId: 'u-1',
      apiKey: 'k-1',
    });
    const pending = getNativePersonalAssistantCurrentLocation();
    await configureNativePersonalAssistantAuth({
      serverOrigin: 'https://app.im.codes',
      userId: 'u-2',
      apiKey: 'k-2',
    });
    resolveInFlight({
      ok: true,
      data: { latitude: 31.2, longitude: 121.5, timestampMs: 1000 },
    });
    expect(await pending).toBeNull();
    expect(syncMock).not.toHaveBeenCalled();
  });

  it('preserves locality and full address on live and cached location results', async () => {
    const { getNativePersonalAssistantStatus, getNativePersonalAssistantCurrentLocation } = await import('../src/mobile-assistant-bridge.js');
    const longAddress = '浙江省杭州市西湖区文一西路969号'.padEnd(320, 'X');
    (globalThis as Record<string, unknown>).Capacitor = {
      isNativePlatform: () => true,
      getPlatform: () => 'android',
      Plugins: {
        MobileAssistant: {
          getPersonalAssistantStatus: vi.fn(async () => ({
            supported: true,
            deviceId: 'android-addr-1',
            platform: 'android',
            deviceName: 'Pixel 9',
            cachedLocation: {
              latitude: 30.2741,
              longitude: 120.1551,
              timestampMs: Date.now(),
              locality: '  Hangzhou  ',
              address: longAddress,
            },
          })),
          executePersonalAssistantCommand: vi.fn(async () => ({
            ok: true,
            data: {
              latitude: 30.2741,
              longitude: 120.1551,
              timestampMs: Date.now(),
              locality: 'Hangzhou',
              address: '浙江省杭州市西湖区文一西路969号',
            },
          })),
          syncPersonalAssistantDevice: vi.fn(async () => ({ supported: true })),
        },
      },
    };
    const status = await getNativePersonalAssistantStatus();
    expect(status?.cachedLocation?.locality).toBe('Hangzhou');
    expect(status?.cachedLocation?.address).toBe(longAddress.slice(0, 300));

    const live = await getNativePersonalAssistantCurrentLocation();
    expect(live).toMatchObject({
      ok: true,
      locality: 'Hangzhou',
      address: '浙江省杭州市西湖区文一西路969号',
      location: {
        locality: 'Hangzhou',
        address: '浙江省杭州市西湖区文一西路969号',
      },
    });
  });

  it('safely degrades SMS native helpers when absent or on iOS, and sends flat top-level fields on Android', async () => {
    expect(hasNativePersonalAssistantSmsOptions()).toBe(false);
    expect(hasNativePersonalAssistantSmsSync()).toBe(false);
    const sampleFilter = {
      filterMode: 'whitelist' as const,
      blockOtp: true,
      allowSenders: ['95555'],
      allowKeywords: ['credit card'],
      denySenders: ['10690001'],
      denyKeywords: ['退订'],
    };
    expect(await setNativePersonalAssistantSmsOptions(sampleFilter)).toBeNull();
    expect(await syncNativePersonalAssistantSmsNow()).toBeNull();

    // Non-Android platform MUST NOT call setPersonalAssistantSmsOptions even if present.
    const iosSetOptions = vi.fn(async () => ({ ok: true }));
    (globalThis as Record<string, unknown>).Capacitor = {
      isNativePlatform: () => true,
      getPlatform: () => 'ios',
      Plugins: {
        ImcodesPro: {
          setPersonalAssistantSmsOptions: iosSetOptions,
        },
      },
    };
    expect(hasNativePersonalAssistantSmsOptions()).toBe(false);
    expect(await setNativePersonalAssistantSmsOptions(sampleFilter)).toBeNull();
    expect(iosSetOptions).not.toHaveBeenCalled();

    // Mirror Android MobileAssistantSmsHelper.mergeFromJson: reads ONLY top-level keys.
    let stored = {
      filterMode: 'blacklist' as 'blacklist' | 'whitelist',
      blockOtp: false,
      allowSenders: [] as string[],
      allowKeywords: [] as string[],
      denySenders: [] as string[],
      denyKeywords: [] as string[],
    };
    const setSmsOptionsMock = vi.fn(async (patch: Record<string, unknown>) => {
      if (patch.filterMode === 'blacklist' || patch.filterMode === 'whitelist') {
        stored.filterMode = patch.filterMode;
      }
      if (typeof patch.blockOtp === 'boolean') stored.blockOtp = patch.blockOtp;
      if (Array.isArray(patch.allowSenders)) stored.allowSenders = patch.allowSenders as string[];
      if (Array.isArray(patch.allowKeywords)) stored.allowKeywords = patch.allowKeywords as string[];
      if (Array.isArray(patch.denySenders)) stored.denySenders = patch.denySenders as string[];
      if (Array.isArray(patch.denyKeywords)) stored.denyKeywords = patch.denyKeywords as string[];
      return { ok: true, smsBlockOtp: stored.blockOtp, smsFilter: { ...stored } };
    });
    const syncSmsMock = vi.fn(async () => ({ ok: true, accepted: 4, skipped: 1 }));
    (globalThis as Record<string, unknown>).Capacitor = {
      isNativePlatform: () => true,
      getPlatform: () => 'android',
      Plugins: {
        MobileAssistant: {
          setPersonalAssistantSmsOptions: setSmsOptionsMock,
          syncPersonalAssistantSmsNow: syncSmsMock,
        },
      },
    };

    expect(hasNativePersonalAssistantSmsOptions()).toBe(true);
    expect(hasNativePersonalAssistantSmsSync()).toBe(true);
    const saveRes = await setNativePersonalAssistantSmsOptions(sampleFilter);
    expect(setSmsOptionsMock).toHaveBeenCalledWith(sampleFilter);
    expect('filterConfig' in (setSmsOptionsMock.mock.calls[0]?.[0] ?? {})).toBe(false);
    expect(saveRes).toEqual({ ok: true, smsFilter: sampleFilter });
    expect(stored).toEqual(sampleFilter);
    expect(await syncNativePersonalAssistantSmsNow()).toEqual({ ok: true, accepted: 4, skipped: 1 });
    expect(syncSmsMock).toHaveBeenCalledTimes(1);

    setSmsOptionsMock.mockResolvedValueOnce({ ok: false, errorCode: 'account_mismatch' } as never);
    expect(await setNativePersonalAssistantSmsOptions(sampleFilter)).toEqual({
      ok: false,
      errorCode: 'account_mismatch',
    });

    setSmsOptionsMock.mockRejectedValueOnce(new Error('native fail'));
    expect(await setNativePersonalAssistantSmsOptions(sampleFilter)).toEqual({ ok: false });
    syncSmsMock.mockRejectedValueOnce(new Error('sync boom'));
    expect(await syncNativePersonalAssistantSmsNow()).toEqual({
      ok: false,
      errorCode: MOBILE_ASSISTANT_ERROR.EXECUTION_FAILED,
      errorMessage: 'sync boom',
    });
  });
});
