import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  MOBILE_ASSISTANT_API_PATH,
  MOBILE_ASSISTANT_COMMAND,
  MOBILE_ASSISTANT_COMMAND_STATUS,
  MOBILE_ASSISTANT_WS_MSG,
} from '@shared/mobile-assistant.js';
import {
  clearNativePersonalAssistantAuth,
  configureNativePersonalAssistantAuth,
  drainPendingMobileAssistantCommands,
  getNativePersonalAssistantStatus,
  handleMobileAssistantPendingWsMessage,
  isAndroidNativePersonalAssistantAvailable,
  openNativePersonalAssistantSettings,
  resetMobileAssistantBridgeForTests,
  runNativePersonalAssistantSelfCheck,
  setNativePersonalAssistantCapability,
  syncNativePersonalAssistantDevice,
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
});
