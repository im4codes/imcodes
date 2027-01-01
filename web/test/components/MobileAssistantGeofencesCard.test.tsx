/**
 * @vitest-environment jsdom
 */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { render, fireEvent, waitFor, cleanup } from '@testing-library/preact';
import fs from 'node:fs';
import path from 'node:path';
import {
  MOBILE_ASSISTANT_LOCATION_UPDATED_EVENT,
  type MobileAssistantDeviceSummary,
} from '@shared/mobile-assistant.js';
import type { MobileAssistantGeofenceRule } from '@shared/mobile-assistant-geofences.js';
import { ApiError } from '../../src/api.js';

const apiMocks = vi.hoisted(() => ({
  listDevices: vi.fn(),
  listGeofences: vi.fn(),
  createGeofence: vi.fn(),
  updateGeofence: vi.fn(),
  deleteGeofence: vi.fn(),
  fetchChannelSessionOptions: vi.fn(),
  listQuickCollabCandidates: vi.fn(),
  hasNativePersonalAssistant: vi.fn(),
  getNativeStatus: vi.fn(),
  getNativeCurrentLocation: vi.fn(),
  syncNativeDevice: vi.fn(),
}));

vi.mock('react-i18next', () => ({
  useTranslation: () => ({
    t: (key: string, params?: Record<string, unknown>) =>
      params ? `${key}:${JSON.stringify(params)}` : key,
  }),
}));

vi.mock('../../src/api/mobile-assistant.js', () => ({
  listMobileAssistantDevices: (...args: unknown[]) => apiMocks.listDevices(...args),
  listMobileAssistantGeofences: (...args: unknown[]) => apiMocks.listGeofences(...args),
  createMobileAssistantGeofence: (...args: unknown[]) => apiMocks.createGeofence(...args),
  updateMobileAssistantGeofence: (...args: unknown[]) => apiMocks.updateGeofence(...args),
  deleteMobileAssistantGeofence: (...args: unknown[]) => apiMocks.deleteGeofence(...args),
}));

vi.mock('../../src/api/channels.js', () => ({
  fetchChannelSessionOptions: (...args: unknown[]) => apiMocks.fetchChannelSessionOptions(...args),
}));

vi.mock('../../src/api/quick-collab.js', () => ({
  listQuickCollabCandidates: (...args: unknown[]) => apiMocks.listQuickCollabCandidates(...args),
}));

vi.mock('../../src/mobile-assistant-bridge.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../src/mobile-assistant-bridge.js')>();
  return {
    ...actual,
    hasNativePersonalAssistant: () => apiMocks.hasNativePersonalAssistant(),
    getNativePersonalAssistantStatus: () => apiMocks.getNativeStatus(),
    getNativePersonalAssistantCurrentLocation: () => apiMocks.getNativeCurrentLocation(),
    syncNativePersonalAssistantDevice: () => apiMocks.syncNativeDevice(),
  };
});

import { MobileAssistantGeofencesCard } from '../../src/components/MobileAssistantGeofencesCard.js';

const SAMPLE_DEVICE: MobileAssistantDeviceSummary = {
  deviceId: 'iphone-main',
  platform: 'ios',
  deviceName: 'Main iPhone',
  osVersion: '18.2',
  capabilities: {
    location: true,
    backgroundLocation: true,
    alarm: true,
    calendar: true,
    reminders: true,
  },
  hasPushToken: true,
  pushBundleId: 'cc.imcodes.app',
  cachedLocation: {
    latitude: 31.230412,
    longitude: 121.473701,
    accuracyMeters: 15,
    timestampMs: 1_700_000_000_000,
  },
  cachedLocationAt: 1_700_000_000_000,
  lastSeenAt: 1_700_000_000_000,
  updatedAt: 1_700_000_000_000,
};

const SAMPLE_RULE: MobileAssistantGeofenceRule = {
  id: 'mgf_1',
  name: 'Home',
  deviceId: 'iphone-main',
  latitude: 31.2304,
  longitude: 121.4737,
  radiusMeters: 300,
  eventType: 'exit',
  targetServerId: 'srv-1',
  targetSessionName: 'deck_home_brain',
  prompt: 'Turn off lights',
  cooldownSeconds: 900,
  enabled: true,
  lastState: 'inside',
  lastTriggeredAt: 1_700_000_000_000,
  lastStatus: 'dispatched',
  triggerCount: 2,
  createdAt: 1_700_000_000_000,
  updatedAt: 1_700_000_000_000,
};

describe('MobileAssistantGeofencesCard', () => {
  const originalGeolocation = Object.getOwnPropertyDescriptor(navigator, 'geolocation');

  const setMockGeolocation = (geo: unknown) => {
    Object.defineProperty(navigator, 'geolocation', {
      configurable: true,
      value: geo,
    });
  };

  beforeEach(() => {
    vi.clearAllMocks();
    setMockGeolocation(undefined);
    apiMocks.hasNativePersonalAssistant.mockReturnValue(false);
    apiMocks.getNativeStatus.mockResolvedValue(null);
    apiMocks.getNativeCurrentLocation.mockResolvedValue(null);
    apiMocks.listDevices.mockResolvedValue([SAMPLE_DEVICE]);
    apiMocks.listGeofences.mockResolvedValue([SAMPLE_RULE]);
    apiMocks.fetchChannelSessionOptions.mockResolvedValue({
      servers: [{ id: 'srv-1', name: 'Home Mac', online: true }],
      sessions: [
        {
          serverId: 'srv-1',
          serverName: 'Home Mac',
          sessionName: 'deck_home_brain',
          sessionLabel: 'Home Brain',
          projectName: 'home',
          projectDir: '/tmp/home',
          online: true,
        },
      ],
    });
    apiMocks.listQuickCollabCandidates.mockResolvedValue({
      currentSubs: [],
      sameServer: [
        {
          serverId: 'srv-1',
          serverName: 'Home Mac',
          sessionKey: 'deck_home_brain',
          sessionLabel: 'Home Brain',
          projectName: 'home',
          kind: 'main',
          online: true,
        },
      ],
      remoteServers: [],
    });
    apiMocks.createGeofence.mockImplementation(async (input) => ({
      ...SAMPLE_RULE,
      id: 'mgf_new',
      ...input,
      lastState: 'inside',
      lastTriggeredAt: null,
      lastStatus: null,
      triggerCount: 0,
    }));
    apiMocks.updateGeofence.mockImplementation(async (id, input) => ({
      ...SAMPLE_RULE,
      id,
      ...input,
    }));
    apiMocks.deleteGeofence.mockResolvedValue(undefined);
  });

  afterEach(() => {
    cleanup();
    if (originalGeolocation) {
      Object.defineProperty(navigator, 'geolocation', originalGeolocation);
    } else {
      Object.defineProperty(navigator, 'geolocation', { configurable: true, value: undefined });
    }
  });

  it('renders on non-Android platforms and displays existing rules', async () => {
    const { findByTestId, container } = render(
      <MobileAssistantGeofencesCard activeServerId="srv-1" activeSessionName="deck_home_brain" />,
    );
    await findByTestId('mag-rule-row-mgf_1');
    expect(container.textContent).toContain('Home');
    expect(container.textContent).toContain('Turn off lights');
  });

  it('fills phone cached location in one tap and creates a rule via reused AgentSessionPickerModal', async () => {
    apiMocks.listGeofences.mockResolvedValue([]);
    const { findByTestId, getByTestId } = render(
      <MobileAssistantGeofencesCard activeServerId="srv-1" activeSessionName="deck_home_brain" />,
    );
    await findByTestId('mag-empty-state');

    fireEvent.click(getByTestId('mag-add-btn'));
    await findByTestId('mag-editor-modal');

    fireEvent.input(getByTestId('mag-name-input'), { target: { value: 'Office' } });
    fireEvent.click(getByTestId('mag-fill-phone-location-btn'));
    await waitFor(() => {
      expect((getByTestId('mag-lat-input') as HTMLInputElement).value).toBe('31.230412');
      expect((getByTestId('mag-lng-input') as HTMLInputElement).value).toBe('121.473701');
    });

    fireEvent.click(getByTestId('mag-radius-preset-500'));
    fireEvent.change(getByTestId('mag-event-select'), { target: { value: 'both' } });
    fireEvent.input(getByTestId('mag-prompt-input'), { target: { value: 'Adjust AC' } });

    // Open reused AgentSessionPickerModal and pick the session.
    fireEvent.click(getByTestId('mag-session-trigger'));
    await findByTestId('mag-session-picker-modal');
    const optionBtn = await findByTestId('mag-session-picker-option-srv-1-deck_home_brain');
    fireEvent.click(optionBtn);

    fireEvent.click(getByTestId('mag-save-btn'));

    await waitFor(() => {
      expect(apiMocks.createGeofence).toHaveBeenCalledWith({
        name: 'Office',
        deviceId: null,
        latitude: 31.230412,
        longitude: 121.473701,
        radiusMeters: 500,
        eventType: 'both',
        targetServerId: 'srv-1',
        targetSessionName: 'deck_home_brain',
        prompt: 'Adjust AC',
        cooldownSeconds: 900,
        enabled: true,
      });
    });
    await findByTestId('mag-rule-row-mgf_new');
  });

  it('supports toggle and confirmed delete', async () => {
    const { findByTestId, getByTestId, queryByTestId } = render(
      <MobileAssistantGeofencesCard activeServerId="srv-1" activeSessionName="deck_home_brain" />,
    );
    await findByTestId('mag-rule-row-mgf_1');

    fireEvent.click(getByTestId('mag-toggle-mgf_1'));
    await waitFor(() => {
      expect(apiMocks.updateGeofence).toHaveBeenCalledWith('mgf_1', { enabled: false });
    });

    fireEvent.click(getByTestId('mag-delete-mgf_1'));
    await findByTestId('mag-confirm-delete-mgf_1');
    fireEvent.click(getByTestId('mag-confirm-delete-mgf_1'));
    await waitFor(() => {
      expect(apiMocks.deleteGeofence).toHaveBeenCalledWith('mgf_1');
    });
    expect(queryByTestId('mag-rule-row-mgf_1')).toBeNull();
  });

  it('allows selecting a remote server sub-session when opened with no active session', async () => {
    apiMocks.listGeofences.mockResolvedValue([]);
    apiMocks.fetchChannelSessionOptions.mockResolvedValue({
      servers: [
        { id: 'srv-1', name: 'Home Mac', online: true },
        { id: 'srv-2', name: 'Office Mini', online: true },
      ],
      sessions: [
        {
          serverId: 'srv-1',
          serverName: 'Home Mac',
          sessionName: 'deck_home_brain',
          sessionLabel: 'Home Brain',
          projectName: 'home',
          projectDir: '/tmp/home',
          online: true,
        },
        {
          serverId: 'srv-2',
          serverName: 'Office Mini',
          sessionName: 'deck_sub_worker1',
          sessionLabel: 'Office Worker',
          projectName: null,
          projectDir: null,
          online: true,
        },
      ],
    });

    const { findByTestId, getByTestId } = render(
      <MobileAssistantGeofencesCard activeServerId={null} activeSessionName={null} />,
    );
    await findByTestId('mag-empty-state');
    expect(apiMocks.fetchChannelSessionOptions).toHaveBeenCalledWith(
      expect.anything(),
      null,
      { includeSubSessions: true },
    );

    fireEvent.click(getByTestId('mag-add-btn'));
    await findByTestId('mag-editor-modal');
    fireEvent.input(getByTestId('mag-name-input'), { target: { value: 'Office Sub' } });
    fireEvent.click(getByTestId('mag-fill-phone-location-btn'));
    fireEvent.input(getByTestId('mag-prompt-input'), { target: { value: 'Ping worker' } });

    fireEvent.click(getByTestId('mag-session-trigger'));
    await findByTestId('mag-session-picker-modal');
    fireEvent.click(getByTestId('mag-session-picker-show-subs-toggle'));
    const orphanToggle = await findByTestId('mag-session-picker-orphan-toggle-srv-2');
    fireEvent.click(orphanToggle);
    const subOption = await findByTestId('mag-session-picker-option-srv-2-deck_sub_worker1');
    fireEvent.click(subOption);

    fireEvent.click(getByTestId('mag-save-btn'));
    await waitFor(() => {
      expect(apiMocks.createGeofence).toHaveBeenCalledWith(expect.objectContaining({
        name: 'Office Sub',
        targetServerId: 'srv-2',
        targetSessionName: 'deck_sub_worker1',
      }));
    });
  });

  it('keeps devices and sessions hydrated when geofences API returns 404 or other errors', async () => {
    apiMocks.listGeofences.mockRejectedValueOnce(new ApiError(404, JSON.stringify({ error: 'not_found' })));
    const { findByTestId, getByTestId } = render(
      <MobileAssistantGeofencesCard activeServerId="srv-1" activeSessionName="deck_home_brain" />,
    );
    const banner = await findByTestId('mag-error-banner');
    expect(banner.textContent).toBe('mobile_assistant_geofences.error_server_upgrade_required');

    fireEvent.click(getByTestId('mag-add-btn'));
    await findByTestId('mag-editor-modal');

    const deviceSelect = getByTestId('mag-device-select') as HTMLSelectElement;
    const optionValues = Array.from(deviceSelect.options).map((o) => o.value);
    expect(optionValues).toEqual(['', 'iphone-main']);

    // Sessions also stayed hydrated even though geofences failed.
    fireEvent.click(getByTestId('mag-session-trigger'));
    await findByTestId('mag-session-picker-modal');
    await findByTestId('mag-session-picker-option-srv-1-deck_home_brain');

    // Non-404 error uses generic load error message and still keeps devices.
    cleanup();
    apiMocks.listGeofences.mockRejectedValueOnce(new ApiError(500, 'boom'));
    const second = render(
      <MobileAssistantGeofencesCard activeServerId="srv-1" activeSessionName="deck_home_brain" />,
    );
    const err2 = await second.findByTestId('mag-error-banner');
    expect(err2.textContent).not.toBe('mobile_assistant_geofences.error_server_upgrade_required');
    fireEvent.click(second.getByTestId('mag-add-btn'));
    await second.findByTestId('mag-editor-modal');
    const secondSelect = second.getByTestId('mag-device-select') as HTMLSelectElement;
    expect(Array.from(secondSelect.options).map((o) => o.value)).toEqual(['', 'iphone-main']);
  });

  it('merges local native device status into dropdown even when server list is empty/fails and deduplicates by deviceId', async () => {
    apiMocks.listGeofences.mockResolvedValue([]);
    apiMocks.listDevices.mockRejectedValueOnce(new Error('network down'));
    apiMocks.hasNativePersonalAssistant.mockReturnValue(true);
    apiMocks.getNativeStatus.mockResolvedValue({
      supported: true,
      deviceId: 'local-phone-1',
      platform: 'ios',
      deviceName: 'My Local iPhone',
      capabilities: { location: true, backgroundLocation: true, alarm: true, calendar: true, reminders: true },
      cachedLocation: { latitude: 39.9042, longitude: 116.4074, timestampMs: 1_700_000_005_000 },
    });

    const { findByTestId, getByTestId, queryByTestId } = render(
      <MobileAssistantGeofencesCard activeServerId="srv-1" activeSessionName="deck_home_brain" />,
    );
    await findByTestId('mag-empty-state');
    expect(queryByTestId('mag-devices-error-banner')).toBeNull();

    // When modal opens, refreshDevices runs and merges server duplicate without duplicate <option>.
    apiMocks.listDevices.mockResolvedValueOnce([
      {
        ...SAMPLE_DEVICE,
        deviceId: 'local-phone-1',
        deviceName: 'My Local iPhone',
        cachedLocation: { latitude: 39.9001, longitude: 116.4001, timestampMs: 1_700_000_000_000 },
      },
      SAMPLE_DEVICE,
    ]);

    fireEvent.click(getByTestId('mag-add-btn'));
    await findByTestId('mag-editor-modal');
    await waitFor(() => {
      const select = getByTestId('mag-device-select') as HTMLSelectElement;
      expect(Array.from(select.options).map((o) => o.value)).toEqual(['', 'local-phone-1', 'iphone-main']);
    });
  });

  it('keeps locate button enabled without cached locations, invokes live native GPS with place feedback, and handles errors/fallbacks', async () => {
    apiMocks.listGeofences.mockResolvedValue([]);
    apiMocks.listDevices.mockResolvedValue([]);
    apiMocks.hasNativePersonalAssistant.mockReturnValue(true);
    apiMocks.getNativeStatus.mockResolvedValue({
      supported: true,
      deviceId: 'local-phone-1',
      platform: 'ios',
      deviceName: 'My iPhone',
      capabilities: { location: true },
      cachedLocation: null,
    });
    apiMocks.getNativeCurrentLocation.mockResolvedValueOnce({
      ok: true,
      stale: false,
      location: { latitude: 31.230416, longitude: 121.473701, accuracyMeters: 8, timestampMs: Date.now() - 1_000 },
      locality: 'Shanghai',
    });

    const { findByTestId, getByTestId } = render(
      <MobileAssistantGeofencesCard activeServerId="srv-1" activeSessionName="deck_home_brain" />,
    );
    await findByTestId('mag-empty-state');
    fireEvent.click(getByTestId('mag-add-btn'));
    await findByTestId('mag-editor-modal');

    const btn = getByTestId('mag-fill-phone-location-btn') as HTMLButtonElement;
    expect(btn.disabled).toBe(false);

    fireEvent.click(btn);
    await waitFor(() => {
      expect((getByTestId('mag-lat-input') as HTMLInputElement).value).toBe('31.230416');
      expect((getByTestId('mag-lng-input') as HTMLInputElement).value).toBe('121.473701');
    });
    expect(getByTestId('mag-fill-notice').textContent).toContain('Shanghai');
    expect(apiMocks.getNativeCurrentLocation).toHaveBeenCalledTimes(1);

    // permission_denied shows clear actionable error.
    apiMocks.getNativeCurrentLocation.mockResolvedValueOnce({ ok: false, errorCode: 'permission_denied' });
    fireEvent.click(btn);
    await waitFor(() => {
      expect(getByTestId('mag-locate-error').textContent).toBe('mobile_assistant_geofences.error_locate_permission');
    });

    // capability_disabled shows clear actionable error.
    apiMocks.getNativeCurrentLocation.mockResolvedValueOnce({ ok: false, errorCode: 'capability_disabled' });
    fireEvent.click(btn);
    await waitFor(() => {
      expect(getByTestId('mag-locate-error').textContent).toBe('mobile_assistant_geofences.error_locate_disabled');
    });

    // Transient timeout falls back to cached device location when available.
    apiMocks.listDevices.mockResolvedValue([SAMPLE_DEVICE]);
    fireEvent.click(getByTestId('mag-add-btn'));
    await waitFor(() => {
      expect(getByTestId('mag-fill-device-iphone-main')).toBeTruthy();
    });
    apiMocks.getNativeCurrentLocation.mockResolvedValueOnce({ ok: false, errorCode: 'location_timeout' });
    fireEvent.click(getByTestId('mag-fill-phone-location-btn'));
    await waitFor(() => {
      expect((getByTestId('mag-lat-input') as HTMLInputElement).value).toBe('31.230412');
      expect((getByTestId('mag-fill-notice').textContent)).toContain('filled_from_device_fallback');
    });
  });

  it('uses browser geolocation on web and falls back to cached device or permission error', async () => {
    apiMocks.listGeofences.mockResolvedValue([]);
    apiMocks.listDevices.mockResolvedValue([]);

    const getCurrentPosition = vi.fn((success: (pos: unknown) => void) => {
      success({ coords: { latitude: 22.543099, longitude: 114.057868 } });
    });
    setMockGeolocation({ getCurrentPosition });

    const { findByTestId, getByTestId } = render(
      <MobileAssistantGeofencesCard activeServerId="srv-1" activeSessionName="deck_home_brain" />,
    );
    await findByTestId('mag-empty-state');
    fireEvent.click(getByTestId('mag-add-btn'));
    await findByTestId('mag-editor-modal');

    const btn = getByTestId('mag-fill-phone-location-btn') as HTMLButtonElement;
    expect(btn.disabled).toBe(false);
    fireEvent.click(btn);
    await waitFor(() => {
      expect((getByTestId('mag-lat-input') as HTMLInputElement).value).toBe('22.543099');
      expect((getByTestId('mag-lng-input') as HTMLInputElement).value).toBe('114.057868');
    });
    expect(getByTestId('mag-fill-notice').textContent).toBe('mobile_assistant_geofences.filled_from_browser');

    // Denial with no cached devices shows permission error.
    getCurrentPosition.mockImplementationOnce((_s: unknown, err: (e: unknown) => void) => {
      err({ code: 1 });
    });
    fireEvent.click(btn);
    await waitFor(() => {
      expect(getByTestId('mag-locate-error').textContent).toBe('mobile_assistant_geofences.error_locate_permission');
    });

    // Invalid/NaN browser coordinates are rejected cleanly.
    getCurrentPosition.mockImplementationOnce((success: (pos: unknown) => void) => {
      success({ coords: { latitude: Number.NaN, longitude: 200 } });
    });
    fireEvent.click(btn);
    await waitFor(() => {
      expect(getByTestId('mag-locate-error').textContent).toBe('mobile_assistant_geofences.error_locate_failed');
    });

    // Denial with a registered cached device falls back cleanly.
    cleanup();
    apiMocks.listDevices.mockResolvedValue([SAMPLE_DEVICE]);
    getCurrentPosition.mockImplementationOnce((_s: unknown, err: (e: unknown) => void) => {
      err({ code: 2 });
    });
    const second = render(
      <MobileAssistantGeofencesCard activeServerId="srv-1" activeSessionName="deck_home_brain" />,
    );
    await second.findByTestId('mag-empty-state');
    fireEvent.click(second.getByTestId('mag-add-btn'));
    await second.findByTestId('mag-editor-modal');
    fireEvent.click(second.getByTestId('mag-fill-phone-location-btn'));
    await waitFor(() => {
      expect((second.getByTestId('mag-lat-input') as HTMLInputElement).value).toBe('31.230412');
      expect(second.getByTestId('mag-fill-notice').textContent).toContain('filled_from_device_fallback');
    });
  });

  it('uses selected remote phone cached location directly and discards stale locate results after closing modal', async () => {
    apiMocks.listGeofences.mockResolvedValue([]);
    apiMocks.hasNativePersonalAssistant.mockReturnValue(true);
    apiMocks.getNativeStatus.mockResolvedValue({
      supported: true,
      deviceId: 'local-phone-1',
      platform: 'ios',
      deviceName: 'Local iPhone',
      capabilities: { location: true },
    });
    apiMocks.listDevices.mockResolvedValue([
      SAMPLE_DEVICE,
      {
        ...SAMPLE_DEVICE,
        deviceId: 'local-phone-1',
        deviceName: 'Local iPhone',
        cachedLocation: null,
      },
    ]);

    const { findByTestId, getByTestId } = render(
      <MobileAssistantGeofencesCard activeServerId="srv-1" activeSessionName="deck_home_brain" />,
    );
    await findByTestId('mag-empty-state');
    fireEvent.click(getByTestId('mag-add-btn'));
    await findByTestId('mag-editor-modal');

    // Selecting a different remote device uses its cached location without invoking live native GPS.
    fireEvent.change(getByTestId('mag-device-select'), { target: { value: 'iphone-main' } });
    fireEvent.click(getByTestId('mag-fill-phone-location-btn'));
    expect((getByTestId('mag-lat-input') as HTMLInputElement).value).toBe('31.230412');
    expect(apiMocks.getNativeCurrentLocation).not.toHaveBeenCalled();

    // Selecting local device triggers live GPS; closing and reopening discards the stale in-flight fix.
    let resolveStale!: (value: unknown) => void;
    apiMocks.getNativeCurrentLocation.mockReturnValueOnce(new Promise((resolve) => { resolveStale = resolve; }));
    fireEvent.change(getByTestId('mag-device-select'), { target: { value: 'local-phone-1' } });
    fireEvent.click(getByTestId('mag-fill-phone-location-btn'));
    await waitFor(() => expect(apiMocks.getNativeCurrentLocation).toHaveBeenCalledTimes(1));

    // Close modal via Escape and reopen with empty coordinates.
    fireEvent.keyDown(document, { key: 'Escape' });
    fireEvent.click(getByTestId('mag-add-btn'));
    await findByTestId('mag-editor-modal');
    expect((getByTestId('mag-lat-input') as HTMLInputElement).value).toBe('');

    resolveStale({
      ok: true,
      stale: false,
      location: { latitude: 1.234567, longitude: 2.345678, timestampMs: Date.now() },
    });
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect((getByTestId('mag-lat-input') as HTMLInputElement).value).toBe('');
    expect((getByTestId('mag-lng-input') as HTMLInputElement).value).toBe('');
  });

  it('does not let delayed initial loadAll 404 overwrite devices loaded by modal refreshDevices', async () => {
    let rejectRules!: (err: unknown) => void;
    apiMocks.listGeofences.mockImplementationOnce(
      () => new Promise((_resolve, reject) => { rejectRules = reject; }),
    );
    apiMocks.listDevices.mockResolvedValueOnce([]);

    const { findByTestId, getByTestId } = render(
      <MobileAssistantGeofencesCard activeServerId="srv-1" activeSessionName="deck_home_brain" />,
    );

    // Editor opens while initial rules request is still pending; refresh returns registered phone.
    apiMocks.listDevices.mockResolvedValueOnce([SAMPLE_DEVICE]);
    fireEvent.click(getByTestId('mag-add-btn'));
    await findByTestId('mag-editor-modal');
    await waitFor(() => {
      const select = getByTestId('mag-device-select') as HTMLSelectElement;
      expect(Array.from(select.options).map((o) => o.value)).toEqual(['', 'iphone-main']);
    });

    // Now initial geofences request rejects with 404 — refreshed device option MUST stay.
    rejectRules(new ApiError(404, JSON.stringify({ error: 'not_found' })));
    const banner = await findByTestId('mag-error-banner');
    expect(banner.textContent).toBe('mobile_assistant_geofences.error_server_upgrade_required');
    const selectAfter = getByTestId('mag-device-select') as HTMLSelectElement;
    expect(Array.from(selectAfter.options).map((o) => o.value)).toEqual(['', 'iphone-main']);
  });

  it('keeps initial successful device list when a later modal refresh fails, preserves surviving source on partial failure, and accepts newer empty snapshot', async () => {
    let resolveInitialDevices!: (list: MobileAssistantDeviceSummary[]) => void;
    let rejectInitialRules!: (err: unknown) => void;
    apiMocks.listGeofences.mockImplementationOnce(
      () => new Promise((_resolve, reject) => { rejectInitialRules = reject; }),
    );
    apiMocks.listDevices.mockImplementationOnce(
      () => new Promise((resolve) => { resolveInitialDevices = resolve; }),
    );

    const { findByTestId, getByTestId } = render(
      <MobileAssistantGeofencesCard activeServerId="srv-1" activeSessionName="deck_home_brain" />,
    );

    // 1) Modal opens while initial device query hangs; refresh fails temporarily.
    apiMocks.listDevices.mockRejectedValueOnce(new Error('temporary refresh failure'));
    fireEvent.click(getByTestId('mag-add-btn'));
    await findByTestId('mag-editor-modal');
    await new Promise((resolve) => setTimeout(resolve, 10));

    // Initial device query succeeds afterwards and rules 404s -> device MUST appear!
    resolveInitialDevices([SAMPLE_DEVICE]);
    rejectInitialRules(new ApiError(404, JSON.stringify({ error: 'not_found' })));
    await findByTestId('mag-error-banner');
    await waitFor(() => {
      const select = getByTestId('mag-device-select') as HTMLSelectElement;
      expect(Array.from(select.options).map((o) => o.value)).toEqual(['', 'iphone-main']);
    });

    // 2) Partial failure preserves surviving source (native succeeds while server rejects).
    apiMocks.getNativeStatus.mockResolvedValueOnce({
      supported: true,
      deviceId: 'local-phone-1',
      platform: 'ios',
      deviceName: 'Local iPhone',
      capabilities: { location: true },
    });
    apiMocks.listDevices.mockRejectedValueOnce(new Error('server down'));
    fireEvent.click(getByTestId('mag-add-btn'));
    await waitFor(() => {
      const select = getByTestId('mag-device-select') as HTMLSelectElement;
      expect(Array.from(select.options).map((o) => o.value)).toEqual(['', 'iphone-main', 'local-phone-1']);
    });

    // 3) Newer successful empty server list replaces old server snapshot while native bridge failure (null) preserves native device.
    apiMocks.getNativeStatus.mockResolvedValueOnce(null);
    apiMocks.listDevices.mockResolvedValueOnce([]);
    fireEvent.click(getByTestId('mag-add-btn'));
    await waitFor(() => {
      const select = getByTestId('mag-device-select') as HTMLSelectElement;
      expect(Array.from(select.options).map((o) => o.value)).toEqual(['', 'local-phone-1']);
    });

    // 4) Dual failure during refresh (server rejected + native bridge returns null) must preserve already-loaded local native device.
    apiMocks.getNativeStatus.mockResolvedValueOnce(null);
    apiMocks.listDevices.mockRejectedValueOnce(new Error('server still down'));
    fireEvent.click(getByTestId('mag-add-btn'));
    await new Promise((resolve) => setTimeout(resolve, 15));
    const selectAfterDualFail = getByTestId('mag-device-select') as HTMLSelectElement;
    expect(Array.from(selectAfterDualFail.options).map((o) => o.value)).toEqual(['', 'local-phone-1']);
  });

  it('does not let a refresh returning null discard an in-flight initial native device status', async () => {
    let resolveInitialNative!: (status: unknown) => void;
    apiMocks.listGeofences.mockResolvedValue([]);
    apiMocks.listDevices.mockResolvedValue([]);
    apiMocks.getNativeStatus.mockImplementationOnce(
      () => new Promise((resolve) => { resolveInitialNative = resolve; }),
    );

    const { findByTestId, getByTestId } = render(
      <MobileAssistantGeofencesCard activeServerId="srv-1" activeSessionName="deck_home_brain" />,
    );

    // Refresh runs while initial native status is still pending and returns null (bridge failure shape).
    apiMocks.getNativeStatus.mockResolvedValueOnce(null);
    fireEvent.click(getByTestId('mag-add-btn'));
    await findByTestId('mag-editor-modal');
    await new Promise((resolve) => setTimeout(resolve, 10));

    // Initial native status resolves with a valid phone — MUST still populate the dropdown.
    resolveInitialNative({
      supported: true,
      deviceId: 'local-phone-late',
      platform: 'android',
      deviceName: 'Late Local Phone',
      capabilities: { location: true },
    });
    await waitFor(() => {
      const select = getByTestId('mag-device-select') as HTMLSelectElement;
      expect(Array.from(select.options).map((o) => o.value)).toEqual(['', 'local-phone-late']);
    });
  });

  it('cancels pending native/browser locate when user clicks a device chip, edits coordinates, or changes device', async () => {
    apiMocks.listGeofences.mockResolvedValue([]);
    apiMocks.listDevices.mockResolvedValue([SAMPLE_DEVICE]);
    apiMocks.hasNativePersonalAssistant.mockReturnValue(true);
    apiMocks.getNativeStatus.mockResolvedValue({
      supported: true,
      deviceId: 'local-phone-1',
      platform: 'android',
      deviceName: 'Local Android',
      capabilities: { location: true },
    });

    const { findByTestId, getByTestId } = render(
      <MobileAssistantGeofencesCard activeServerId="srv-1" activeSessionName="deck_home_brain" />,
    );
    await findByTestId('mag-empty-state');
    fireEvent.click(getByTestId('mag-add-btn'));
    await findByTestId('mag-editor-modal');

    // 1) Quick-fill chip cancels in-flight native locate.
    let resolveNative1!: (value: unknown) => void;
    apiMocks.getNativeCurrentLocation.mockReturnValueOnce(new Promise((resolve) => { resolveNative1 = resolve; }));
    fireEvent.click(getByTestId('mag-fill-phone-location-btn'));
    await waitFor(() => expect(apiMocks.getNativeCurrentLocation).toHaveBeenCalledTimes(1));

    fireEvent.click(getByTestId('mag-fill-device-iphone-main'));
    expect((getByTestId('mag-lat-input') as HTMLInputElement).value).toBe('31.230412');
    expect((getByTestId('mag-fill-phone-location-btn') as HTMLButtonElement).disabled).toBe(false);

    resolveNative1({
      ok: true,
      stale: false,
      location: { latitude: 45.0, longitude: 90.0, timestampMs: Date.now() },
    });
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect((getByTestId('mag-lat-input') as HTMLInputElement).value).toBe('31.230412');

    // 2) Manual coordinate edit cancels in-flight native locate.
    let resolveNative2!: (value: unknown) => void;
    apiMocks.getNativeCurrentLocation.mockReturnValueOnce(new Promise((resolve) => { resolveNative2 = resolve; }));
    fireEvent.click(getByTestId('mag-fill-phone-location-btn'));
    await waitFor(() => expect(apiMocks.getNativeCurrentLocation).toHaveBeenCalledTimes(2));

    fireEvent.input(getByTestId('mag-lat-input'), { target: { value: '22.111111' } });
    resolveNative2({
      ok: true,
      stale: false,
      location: { latitude: 46.0, longitude: 91.0, timestampMs: Date.now() },
    });
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect((getByTestId('mag-lat-input') as HTMLInputElement).value).toBe('22.111111');

    // 3) Device select change cancels in-flight native locate.
    let resolveNative3!: (value: unknown) => void;
    apiMocks.getNativeCurrentLocation.mockReturnValueOnce(new Promise((resolve) => { resolveNative3 = resolve; }));
    fireEvent.click(getByTestId('mag-fill-phone-location-btn'));
    await waitFor(() => expect(apiMocks.getNativeCurrentLocation).toHaveBeenCalledTimes(3));

    fireEvent.change(getByTestId('mag-device-select'), { target: { value: 'iphone-main' } });
    resolveNative3({
      ok: true,
      stale: false,
      location: { latitude: 47.0, longitude: 92.0, timestampMs: Date.now() },
    });
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect((getByTestId('mag-lat-input') as HTMLInputElement).value).toBe('22.111111');

    // 4) Quick-fill chip cancels in-flight browser geolocation on non-native web.
    cleanup();
    apiMocks.hasNativePersonalAssistant.mockReturnValue(false);
    apiMocks.getNativeStatus.mockResolvedValue(null);
    let browserSuccess!: (pos: unknown) => void;
    setMockGeolocation({
      getCurrentPosition: vi.fn((success: (pos: unknown) => void) => { browserSuccess = success; }),
    });
    const web = render(
      <MobileAssistantGeofencesCard activeServerId="srv-1" activeSessionName="deck_home_brain" />,
    );
    await web.findByTestId('mag-empty-state');
    fireEvent.click(web.getByTestId('mag-add-btn'));
    await web.findByTestId('mag-editor-modal');

    fireEvent.click(web.getByTestId('mag-fill-phone-location-btn'));
    await waitFor(() => expect(browserSuccess).toBeTypeOf('function'));
    fireEvent.click(web.getByTestId('mag-fill-device-iphone-main'));
    expect((web.getByTestId('mag-lat-input') as HTMLInputElement).value).toBe('31.230412');

    browserSuccess({ coords: { latitude: 48.0, longitude: 93.0 } });
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect((web.getByTestId('mag-lat-input') as HTMLInputElement).value).toBe('31.230412');
  });

  it('labels stale cached Android ok=true location as cached fallback instead of live GPS and prefers fresher server cache', async () => {
    const oneDayAgo = Date.now() - 86_400_000;
    apiMocks.listGeofences.mockResolvedValue([]);
    apiMocks.listDevices.mockResolvedValue([]);
    apiMocks.hasNativePersonalAssistant.mockReturnValue(true);
    apiMocks.getNativeStatus.mockResolvedValue({
      supported: true,
      deviceId: 'android-1',
      platform: 'android',
      deviceName: 'My Android',
      capabilities: { location: true },
    });
    apiMocks.getNativeCurrentLocation.mockResolvedValueOnce({
      ok: true,
      location: {
        latitude: 30.123456,
        longitude: 120.654321,
        timestampMs: oneDayAgo,
        source: 'android-locationmanager',
      },
    });

    const { findByTestId, getByTestId } = render(
      <MobileAssistantGeofencesCard activeServerId="srv-1" activeSessionName="deck_home_brain" />,
    );
    await findByTestId('mag-empty-state');
    fireEvent.click(getByTestId('mag-add-btn'));
    await findByTestId('mag-editor-modal');

    fireEvent.click(getByTestId('mag-fill-phone-location-btn'));
    await waitFor(() => {
      expect((getByTestId('mag-lat-input') as HTMLInputElement).value).toBe('30.123456');
      expect(getByTestId('mag-fill-notice').textContent).toContain('filled_from_device_fallback');
    });
    expect(getByTestId('mag-fill-notice').textContent).not.toContain('filled_from_live_gps');

    // When a strictly fresher cached device exists, prefer the fresher cache over the older Android fix.
    apiMocks.listDevices.mockResolvedValueOnce([
      {
        ...SAMPLE_DEVICE,
        deviceId: 'android-1',
        deviceName: 'My Android',
        cachedLocation: {
          latitude: 31.500001,
          longitude: 121.600002,
          timestampMs: Date.now() - 120_000,
        },
      },
    ]);
    fireEvent.click(getByTestId('mag-add-btn'));
    await waitFor(() => expect(getByTestId('mag-fill-device-android-1')).toBeTruthy());
    apiMocks.getNativeCurrentLocation.mockResolvedValueOnce({
      ok: true,
      stale: true,
      location: {
        latitude: 30.123456,
        longitude: 120.654321,
        timestampMs: oneDayAgo,
        source: 'android-locationmanager',
      },
    });
    fireEvent.click(getByTestId('mag-fill-phone-location-btn'));
    await waitFor(() => {
      expect((getByTestId('mag-lat-input') as HTMLInputElement).value).toBe('31.500001');
      expect(getByTestId('mag-fill-notice').textContent).toContain('filled_from_device_fallback');
    });
    expect(getByTestId('mag-fill-notice').textContent).not.toContain('filled_from_live_gps');
  });

  it('keeps all 7 locale files in exact key parity for mobile_assistant_geofences', () => {
    const localesDir = path.resolve(__dirname, '../../src/i18n/locales');
    const locales = ['en', 'zh-CN', 'zh-TW', 'es', 'ru', 'ja', 'ko'];
    const enJson = JSON.parse(fs.readFileSync(path.join(localesDir, 'en.json'), 'utf8')) as {
      mobile_assistant_geofences?: Record<string, string>;
    };
    const expectedKeys = Object.keys(enJson.mobile_assistant_geofences ?? {}).sort();
    expect(expectedKeys.length).toBeGreaterThan(20);
    for (const locale of locales) {
      const json = JSON.parse(fs.readFileSync(path.join(localesDir, `${locale}.json`), 'utf8')) as {
        mobile_assistant_geofences?: Record<string, string>;
      };
      expect(Object.keys(json.mobile_assistant_geofences ?? {}).sort()).toEqual(expectedKeys);
    }
  });

  it('prefers full street address over city-only locality on live GPS and cached device fill', async () => {
    const fullAddress = '浙江省杭州市西湖区文一西路969号';
    apiMocks.hasNativePersonalAssistant.mockReturnValue(true);
    apiMocks.getNativeStatus.mockResolvedValue({ supported: true, deviceId: 'android-1', platform: 'android', deviceName: 'My Android' });
    apiMocks.listGeofences.mockResolvedValue([]);
    apiMocks.listDevices.mockResolvedValue([
      {
        ...SAMPLE_DEVICE,
        deviceId: 'android-1',
        deviceName: 'My Android',
        cachedLocation: {
          latitude: 30.2741,
          longitude: 120.1551,
          timestampMs: Date.now(),
          locality: 'Hangzhou',
          address: fullAddress,
        },
      },
    ]);
    apiMocks.getNativeCurrentLocation.mockResolvedValueOnce({
      ok: true,
      stale: false,
      locality: 'Hangzhou',
      address: fullAddress,
      location: {
        latitude: 30.2741,
        longitude: 120.1551,
        timestampMs: Date.now(),
        locality: 'Hangzhou',
        address: fullAddress,
      },
    });

    const { getByTestId, findByTestId } = render(<MobileAssistantGeofencesCard />);
    await findByTestId('mag-empty-state');
    fireEvent.click(getByTestId('mag-add-btn'));
    await findByTestId('mag-editor-modal');

    // Live GPS: full address wins over city-only locality.
    fireEvent.click(getByTestId('mag-fill-phone-location-btn'));
    await waitFor(() => {
      expect(getByTestId('mag-fill-notice').textContent).toContain('filled_from_live_gps_with_place');
      expect(getByTestId('mag-fill-notice').textContent).toContain(fullAddress);
    });
    expect(getByTestId('mag-fill-notice').textContent).not.toContain('"place":"Hangzhou"');

    // Cached device quick-fill: full address wins over city-only locality.
    fireEvent.click(getByTestId('mag-fill-device-android-1'));
    await waitFor(() => {
      expect(getByTestId('mag-fill-notice').textContent).toContain('filled_from_device_with_place');
      expect(getByTestId('mag-fill-notice').textContent).toContain(fullAddress);
    });

    // Fallback to locality when address is absent.
    apiMocks.getNativeCurrentLocation.mockResolvedValueOnce({
      ok: true,
      stale: false,
      locality: 'Hangzhou',
      location: {
        latitude: 30.2741,
        longitude: 120.1551,
        timestampMs: Date.now(),
        locality: 'Hangzhou',
      },
    });
    fireEvent.click(getByTestId('mag-fill-phone-location-btn'));
    await waitFor(() => {
      expect(getByTestId('mag-fill-notice').textContent).toContain('"place":"Hangzhou"');
    });
  });

  it('keeps full street address, city fallback, and plain notice on browser geolocation unavailable/failed fallbacks', async () => {
    const shanghaiAddress = '上海市浦东新区世纪大道100号';
    const origGeoDescriptor = Object.getOwnPropertyDescriptor(globalThis.navigator, 'geolocation');
    const setGeolocation = (val: unknown) => {
      Object.defineProperty(globalThis.navigator, 'geolocation', {
        configurable: true,
        value: val,
      });
    };

    try {
      apiMocks.hasNativePersonalAssistant.mockReturnValue(false);
      apiMocks.getNativeStatus.mockResolvedValue(null);
      apiMocks.listGeofences.mockResolvedValue([]);

      // 1. Browser geolocation unavailable + device has full address -> filled_from_device_with_place.
      setGeolocation(undefined);
      apiMocks.listDevices.mockResolvedValue([
        {
          ...SAMPLE_DEVICE,
          deviceId: 'phone-addr',
          deviceName: 'Shanghai Phone',
          cachedLocation: {
            latitude: 31.235,
            longitude: 121.506,
            timestampMs: Date.now(),
            locality: 'Shanghai',
            address: shanghaiAddress,
          },
        },
      ]);
      const view1 = render(<MobileAssistantGeofencesCard />);
      await view1.findByTestId('mag-empty-state');
      fireEvent.click(view1.getByTestId('mag-add-btn'));
      await view1.findByTestId('mag-editor-modal');
      fireEvent.click(view1.getByTestId('mag-fill-phone-location-btn'));
      await waitFor(() => {
        const notice = view1.getByTestId('mag-fill-notice').textContent ?? '';
        expect(notice).toContain('filled_from_device_with_place');
        expect(notice).toContain(shanghaiAddress);
      });
      view1.unmount();

      // 2. Browser geolocation fails + device has full address -> filled_from_device_fallback_with_place.
      setGeolocation({
        getCurrentPosition: (_ok: unknown, err: (e: { code: number }) => void) => err({ code: 2 }),
      });
      const view2 = render(<MobileAssistantGeofencesCard />);
      await view2.findByTestId('mag-empty-state');
      fireEvent.click(view2.getByTestId('mag-add-btn'));
      await view2.findByTestId('mag-editor-modal');
      fireEvent.click(view2.getByTestId('mag-fill-phone-location-btn'));
      await waitFor(() => {
        const notice = view2.getByTestId('mag-fill-notice').textContent ?? '';
        expect(notice).toContain('filled_from_device_fallback_with_place');
        expect(notice).toContain(shanghaiAddress);
      });
      view2.unmount();

      // 3. Browser geolocation fails + locality only -> filled_from_device_fallback_with_place with locality.
      apiMocks.listDevices.mockResolvedValue([
        {
          ...SAMPLE_DEVICE,
          deviceId: 'phone-city',
          deviceName: 'City Phone',
          cachedLocation: {
            latitude: 31.235,
            longitude: 121.506,
            timestampMs: Date.now(),
            locality: 'Shanghai',
          },
        },
      ]);
      const view3 = render(<MobileAssistantGeofencesCard />);
      await view3.findByTestId('mag-empty-state');
      fireEvent.click(view3.getByTestId('mag-add-btn'));
      await view3.findByTestId('mag-editor-modal');
      fireEvent.click(view3.getByTestId('mag-fill-phone-location-btn'));
      await waitFor(() => {
        const notice = view3.getByTestId('mag-fill-notice').textContent ?? '';
        expect(notice).toContain('filled_from_device_fallback_with_place');
        expect(notice).toContain('"place":"Shanghai"');
      });
      view3.unmount();

      // 4. Browser geolocation unavailable + no place metadata -> plain filled_from_device.
      setGeolocation(undefined);
      apiMocks.listDevices.mockResolvedValue([
        {
          ...SAMPLE_DEVICE,
          deviceId: 'phone-bare',
          deviceName: 'Bare Phone',
          cachedLocation: {
            latitude: 31.235,
            longitude: 121.506,
            timestampMs: Date.now(),
          },
        },
      ]);
      const view4 = render(<MobileAssistantGeofencesCard />);
      await view4.findByTestId('mag-empty-state');
      fireEvent.click(view4.getByTestId('mag-add-btn'));
      await view4.findByTestId('mag-editor-modal');
      fireEvent.click(view4.getByTestId('mag-fill-phone-location-btn'));
      await waitFor(() => {
        const notice = view4.getByTestId('mag-fill-notice').textContent ?? '';
        expect(notice).toContain('filled_from_device:');
        expect(notice).toContain('"name":"Bare Phone"');
      });
      view4.unmount();
    } finally {
      if (origGeoDescriptor) {
        Object.defineProperty(globalThis.navigator, 'geolocation', origGeoDescriptor);
      } else {
        delete (globalThis.navigator as Record<string, unknown>).geolocation;
      }
    }
  });

  it('shows top Latest Location bar, computes per-rule distances strictly per device, and syncs live on refresh/event', async () => {
    const startAddress = '浙江省杭州市西湖区文一西路969号';
    const refreshedAddress = '浙江省杭州市西湖区文三路100号';
    const ruleNear: MobileAssistantGeofenceRule = {
      ...SAMPLE_RULE,
      id: 'rule-near',
      name: 'Office Near',
      deviceId: null,
      latitude: 30.2741,
      longitude: 120.1563, // ~115m east of 120.1551
    };
    const rulePinnedMissing: MobileAssistantGeofenceRule = {
      ...SAMPLE_RULE,
      id: 'rule-pinned-missing',
      name: 'Tablet Rule',
      deviceId: 'ipad-no-loc',
      latitude: 30.2741,
      longitude: 120.1551,
    };
    const ruleFar: MobileAssistantGeofenceRule = {
      ...SAMPLE_RULE,
      id: 'rule-far',
      name: 'Shanghai Home',
      deviceId: 'iphone-main',
      latitude: 31.2304,
      longitude: 121.4737, // ~165km away
    };

    const devWithLoc: MobileAssistantDeviceSummary = {
      ...SAMPLE_DEVICE,
      deviceId: 'iphone-main',
      deviceName: 'iPhone 16',
      cachedLocation: {
        latitude: 30.2741,
        longitude: 120.1551,
        timestampMs: 1_700_000_005_000,
        locality: 'Hangzhou',
        address: startAddress,
      },
      cachedLocationAt: 1_700_000_005_000,
    };
    const devWithoutLoc: MobileAssistantDeviceSummary = {
      ...SAMPLE_DEVICE,
      deviceId: 'ipad-no-loc',
      deviceName: 'iPad Pro',
      cachedLocation: null,
      cachedLocationAt: null,
    };

    apiMocks.hasNativePersonalAssistant.mockReturnValue(true);
    apiMocks.syncNativeDevice.mockResolvedValue({ supported: true });
    apiMocks.listGeofences.mockResolvedValue([ruleNear, rulePinnedMissing, ruleFar]);
    apiMocks.listDevices.mockResolvedValue([devWithLoc, devWithoutLoc]);
    apiMocks.getNativeStatus.mockResolvedValue({
      supported: true,
      deviceId: 'iphone-main',
      platform: 'ios',
      deviceName: 'iPhone 16',
      cachedLocation: devWithLoc.cachedLocation,
      capabilities: SAMPLE_DEVICE.capabilities,
    });
    apiMocks.getNativeCurrentLocation.mockResolvedValue({
      ok: true,
      location: {
        latitude: 30.2741,
        longitude: 120.1563,
        timestampMs: 1_700_000_015_000,
        locality: 'Hangzhou',
        address: refreshedAddress,
      },
      address: refreshedAddress,
      locality: 'Hangzhou',
    });

    const eventSpy = vi.fn();
    window.addEventListener(MOBILE_ASSISTANT_LOCATION_UPDATED_EVENT, eventSpy);
    try {
      const { getByTestId, queryByTestId } = render(<MobileAssistantGeofencesCard />);
      await waitFor(() => expect(getByTestId('mag-current-location-value').textContent).toBe(startAddress));

      // Near rule shows ~115m, far pinned rule shows ~165km, pinned device without location omits distance.
      expect(getByTestId('mag-distance-rule-near').textContent).toMatch(/11[0-9]m/);
      expect(getByTestId('mag-distance-rule-far').textContent).toContain('km');
      expect(queryByTestId('mag-distance-rule-pinned-missing')).toBeNull();

      // Clicking top Refresh location button acquires live GPS, syncs, updates bar & distance (now ~0m), and emits event.
      fireEvent.click(getByTestId('mag-refresh-location-btn'));
      await waitFor(() => expect(getByTestId('mag-current-location-value').textContent).toBe(refreshedAddress));
      await waitFor(() => expect(eventSpy).toHaveBeenCalledTimes(1));
      expect(getByTestId('mag-distance-rule-near').textContent).toContain('"distance":"0m"');
      expect(apiMocks.syncNativeDevice).toHaveBeenCalledTimes(1);

      // Receiving the shared update event from Settings updates bar & distance immediately.
      const eventAddr = '浙江省杭州市西湖区黄龙路1号';
      fireEvent(window, new CustomEvent(MOBILE_ASSISTANT_LOCATION_UPDATED_EVENT, {
        detail: {
          location: {
            latitude: 30.2741,
            longitude: 120.175,
            timestampMs: 1_700_000_025_000,
            address: eventAddr,
          },
        },
      }));
      await waitFor(() => expect(getByTestId('mag-current-location-value').textContent).toBe(eventAddr));
      expect(getByTestId('mag-distance-rule-near').textContent).toContain('1.8km');
    } finally {
      window.removeEventListener(MOBILE_ASSISTANT_LOCATION_UPDATED_EVENT, eventSpy);
    }
  });

  it('retains live location when native status is unavailable without assigning it to pinned rules, and never resurrects deleted rules on stale refresh', async () => {
    const liveAddr = '浙江省杭州市西湖区教工路18号';
    const ruleUnbound: MobileAssistantGeofenceRule = {
      ...SAMPLE_RULE,
      id: 'rule-unbound',
      name: 'Unbound Fence',
      deviceId: null,
      latitude: 30.2741,
      longitude: 120.1563,
    };
    const rulePinned: MobileAssistantGeofenceRule = {
      ...SAMPLE_RULE,
      id: 'rule-pinned',
      name: 'Pinned Fence',
      deviceId: 'other-phone',
      latitude: 30.2741,
      longitude: 120.1563,
    };

    let resolveStaleRules: ((val: MobileAssistantGeofenceRule[]) => void) | null = null;
    apiMocks.hasNativePersonalAssistant.mockReturnValue(true);
    apiMocks.syncNativeDevice.mockResolvedValue({ supported: true });
    apiMocks.getNativeStatus.mockResolvedValue(null); // Native status unavailable!
    apiMocks.listDevices.mockResolvedValue([]);
    apiMocks.listGeofences
      .mockResolvedValueOnce([ruleUnbound, rulePinned])
      .mockImplementationOnce(() => new Promise<MobileAssistantGeofenceRule[]>((resolve) => {
        resolveStaleRules = resolve;
      }));
    apiMocks.deleteGeofence.mockResolvedValue(undefined);
    apiMocks.getNativeCurrentLocation.mockResolvedValue({
      ok: true,
      location: {
        latitude: 30.2741,
        longitude: 120.1551,
        timestampMs: 1_700_000_050_000,
        address: liveAddr,
      },
      address: liveAddr,
    });

    const { getByTestId, queryByTestId } = render(<MobileAssistantGeofencesCard />);
    await waitFor(() => expect(getByTestId('mag-rule-row-rule-unbound')).toBeTruthy());

    // Start refresh whose rules fetch stays in flight carrying BOTH rules.
    fireEvent.click(getByTestId('mag-refresh-location-btn'));
    await waitFor(() => expect(getByTestId('mag-current-location-value').textContent).toBe(liveAddr));
    // Unbound rule uses live fix; pinned rule MUST NOT adopt unconfirmed live fix.
    expect(getByTestId('mag-distance-rule-unbound').textContent).toMatch(/11[0-9]m/);
    expect(queryByTestId('mag-distance-rule-pinned')).toBeNull();

    // Delete rule-unbound while the stale refresh rules request is still pending.
    fireEvent.click(getByTestId('mag-delete-rule-unbound'));
    fireEvent.click(getByTestId('mag-confirm-delete-rule-unbound'));
    await waitFor(() => expect(queryByTestId('mag-rule-row-rule-unbound')).toBeNull());

    // Now resolve the stale rules fetch containing rule-unbound -> MUST NOT resurrect it!
    resolveStaleRules?.([ruleUnbound, rulePinned]);
    await waitFor(() => expect(apiMocks.listGeofences).toHaveBeenCalledTimes(2));
    expect(queryByTestId('mag-rule-row-rule-unbound')).toBeNull();
    expect(getByTestId('mag-rule-row-rule-pinned')).toBeTruthy();

    // Event received before native status resolves also updates top bar cleanly.
    const eventAddr = '浙江省杭州市上城区庆春路100号';
    fireEvent(window, new CustomEvent(MOBILE_ASSISTANT_LOCATION_UPDATED_EVENT, {
      detail: {
        location: {
          latitude: 30.2741,
          longitude: 120.1651,
          timestampMs: 1_700_000_060_000,
          address: eventAddr,
        },
      },
    }));
    await waitFor(() => expect(getByTestId('mag-current-location-value').textContent).toBe(eventAddr));
    expect(queryByTestId('mag-distance-rule-pinned')).toBeNull();
  });

  it('keeps browser geolocation fallback unattributed when native device status exists without cached location or live command', async () => {
    const origGeoDescriptor = Object.getOwnPropertyDescriptor(globalThis.navigator, 'geolocation');
    Object.defineProperty(globalThis.navigator, 'geolocation', {
      configurable: true,
      value: {
        getCurrentPosition: (ok: (pos: { coords: { latitude: number; longitude: number } }) => void) => {
          ok({ coords: { latitude: 30.2741, longitude: 120.1551 } });
        },
      },
    });

    try {
      const ruleUnbound: MobileAssistantGeofenceRule = {
        ...SAMPLE_RULE,
        id: 'rule-unbound-browser',
        name: 'Unbound Browser Rule',
        deviceId: null,
        latitude: 30.2741,
        longitude: 120.1563,
      };
      const rulePinnedNative: MobileAssistantGeofenceRule = {
        ...SAMPLE_RULE,
        id: 'rule-pinned-native',
        name: 'Pinned Native Rule',
        deviceId: 'iphone-no-loc',
        latitude: 30.2741,
        longitude: 120.1563,
      };

      apiMocks.hasNativePersonalAssistant.mockReturnValue(true);
      apiMocks.getNativeCurrentLocation.mockResolvedValue(null); // Live native command unavailable.
      apiMocks.listDevices.mockResolvedValue([]);
      apiMocks.listGeofences.mockResolvedValue([ruleUnbound, rulePinnedNative]);
      apiMocks.getNativeStatus.mockResolvedValue({
        supported: true,
        deviceId: 'iphone-no-loc',
        platform: 'ios',
        deviceName: 'iPhone 16',
        cachedLocation: null,
        capabilities: SAMPLE_DEVICE.capabilities,
      });

      const { getByTestId, queryByTestId } = render(<MobileAssistantGeofencesCard />);
      await waitFor(() => expect(getByTestId('mag-rule-row-rule-pinned-native')).toBeTruthy());
      expect(queryByTestId('mag-distance-rule-pinned-native')).toBeNull();
      expect(queryByTestId('mag-distance-rule-unbound-browser')).toBeNull();

      // Refresh triggers browser fallback -> unbound rule and top bar update,
      // while the rule pinned to iphone-no-loc MUST remain without distance!
      fireEvent.click(getByTestId('mag-refresh-location-btn'));
      await waitFor(() => expect(getByTestId('mag-distance-rule-unbound-browser').textContent).toMatch(/11[0-9]m/));
      expect(queryByTestId('mag-distance-rule-pinned-native')).toBeNull();
      expect(getByTestId('mag-current-location-value').textContent).toContain('30.27410');
    } finally {
      if (origGeoDescriptor) {
        Object.defineProperty(globalThis.navigator, 'geolocation', origGeoDescriptor);
      } else {
        delete (globalThis.navigator as Record<string, unknown>).geolocation;
      }
    }
  });
});
