import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { MOBILE_ASSISTANT_API_PATH, MOBILE_ASSISTANT_COMMAND, MOBILE_ASSISTANT_WS_MSG } from '@shared/mobile-assistant.js';
import {
  getNativePersonalAssistantStatus,
  handleMobileAssistantPendingWsMessage,
  resetMobileAssistantBridgeForTests,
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
});
