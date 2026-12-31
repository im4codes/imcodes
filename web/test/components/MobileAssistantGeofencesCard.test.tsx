/**
 * @vitest-environment jsdom
 */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { render, fireEvent, waitFor, cleanup } from '@testing-library/preact';
import fs from 'node:fs';
import path from 'node:path';
import type { MobileAssistantDeviceSummary } from '@shared/mobile-assistant.js';
import type { MobileAssistantGeofenceRule } from '@shared/mobile-assistant-geofences.js';

const apiMocks = vi.hoisted(() => ({
  listDevices: vi.fn(),
  listGeofences: vi.fn(),
  createGeofence: vi.fn(),
  updateGeofence: vi.fn(),
  deleteGeofence: vi.fn(),
  fetchChannelSessionOptions: vi.fn(),
  listQuickCollabCandidates: vi.fn(),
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
  beforeEach(() => {
    vi.clearAllMocks();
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
    expect((getByTestId('mag-lat-input') as HTMLInputElement).value).toBe('31.230412');
    expect((getByTestId('mag-lng-input') as HTMLInputElement).value).toBe('121.473701');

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

  it('keeps all 7 locale files in exact key parity for mobile_assistant_geofences', () => {
    const localesDir = path.resolve(process.cwd(), 'src/i18n/locales');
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
});
