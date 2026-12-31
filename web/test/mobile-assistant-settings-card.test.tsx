/**
 * @vitest-environment jsdom
 */
import { readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { cleanup, render, fireEvent, waitFor } from '@testing-library/preact';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { MOBILE_ASSISTANT_CAPABILITY_LIST } from '@shared/mobile-assistant.js';

vi.mock('react-i18next', () => ({
  useTranslation: () => ({
    t: (key: string, opts?: Record<string, unknown>) => {
      if (key === 'mobile_assistant.self_check_result' && opts) {
        return `ready:${opts.ready}/${opts.total}`;
      }
      return key;
    },
  }),
}));

import { MobileAssistantSettingsCard } from '../src/components/MobileAssistantSettingsCard.js';
import { resetMobileAssistantBridgeForTests } from '../src/mobile-assistant-bridge.js';

const TEST_DIR = dirname(fileURLToPath(import.meta.url));

describe('MobileAssistantSettingsCard', () => {
  const originalCapacitor = (globalThis as Record<string, unknown>).Capacitor;

  beforeEach(() => {
    resetMobileAssistantBridgeForTests();
    delete (globalThis as Record<string, unknown>).Capacitor;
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

  it('renders nothing on web, and renders unified permissions + device name on iOS native while hiding unsupported buttons', async () => {
    const { container: webContainer } = render(<MobileAssistantSettingsCard />);
    expect(webContainer.innerHTML).toBe('');

    const setCap = vi.fn(async () => ({ ok: true }));
    const setName = vi.fn(async ({ deviceName }: { deviceName: string }) => ({
      ok: true,
      deviceName,
      defaultDeviceName: 'iPhone',
      customDeviceName: deviceName || null,
    }));
    const syncDevice = vi.fn(async () => ({ supported: true }));
    (globalThis as Record<string, unknown>).Capacitor = {
      isNativePlatform: () => true,
      getPlatform: () => 'ios',
      Plugins: {
        MobileAssistant: {
          getPersonalAssistantStatus: vi.fn(async () => ({
            supported: true,
            deviceId: 'ios-dev-1',
            platform: 'ios',
            deviceName: 'iPhone',
            defaultDeviceName: 'iPhone',
            customDeviceName: null,
            osVersion: 'iOS 27.2',
            permissions: {
              location: { enabled: true, permission: 'authorizedWhenInUse' },
              backgroundLocation: { enabled: true, permission: 'authorizedWhenInUse' },
              alarm: { enabled: true, permission: 'authorized' },
              calendar: { enabled: false, permission: 'notDetermined' },
              reminders: { enabled: false, permission: 'denied' },
            },
          })),
          setPersonalAssistantCapability: setCap,
          setPersonalAssistantDeviceName: setName,
          syncPersonalAssistantDevice: syncDevice,
        },
      },
    };
    const { getByTestId, queryByTestId } = render(<MobileAssistantSettingsCard />);
    await waitFor(() => expect(getByTestId('mobile-assistant-settings-card')).toBeTruthy());

    // Foreground location WhenInUse is green; backgroundLocation WhenInUse warns; alarm authorized is green.
    expect(getByTestId('mobile-assistant-row-location').querySelector('.la-pill')?.className).toContain('is-online');
    expect(getByTestId('mobile-assistant-row-backgroundLocation').querySelector('.la-pill')?.className).toContain('is-warn');
    expect(getByTestId('mobile-assistant-row-alarm').querySelector('.la-pill')?.className).toContain('is-online');
    expect(getByTestId('mobile-assistant-row-calendar').querySelector('.la-pill')?.className).toContain('is-warn');
    expect(getByTestId('mobile-assistant-row-reminders').querySelector('.la-pill')?.className).toContain('is-warn');

    // Unsupported native action buttons are hidden instead of dead.
    expect(queryByTestId('mobile-assistant-self-check-btn')).toBeNull();
    expect(queryByTestId('mobile-assistant-open-settings-btn')).toBeNull();
    expect(queryByTestId('mobile-assistant-open-alarm-settings-btn')).toBeNull();

    // Toggling and renaming work on iOS just like Android.
    fireEvent.click(getByTestId('mobile-assistant-toggle-calendar'));
    await waitFor(() => expect(setCap).toHaveBeenCalledWith({ capability: 'calendar', enabled: true }));
    fireEvent.input(getByTestId('mobile-assistant-device-name-input'), { target: { value: '我的iPhone' } });
    fireEvent.click(getByTestId('mobile-assistant-device-name-save-btn'));
    await waitFor(() => expect(setName).toHaveBeenCalledWith({ deviceName: '我的iPhone' }));
  });

  it('requires authorizedAlways or granted for backgroundLocation (never plain authorized) in badges and self-check', async () => {
    const statusPayload = {
      supported: true,
      deviceId: 'ios-dev-bg',
      platform: 'ios',
      deviceName: 'iPhone',
      permissions: {
        location: { enabled: true, permission: 'authorized' },
        backgroundLocation: { enabled: true, permission: 'authorized' },
        alarm: { enabled: true, permission: 'authorized' },
        calendar: { enabled: true, permission: 'authorizedWhenInUse' },
        reminders: { enabled: true, permission: 'writeOnly' },
      },
    };
    const selfCheck = vi.fn(async () => statusPayload);
    (globalThis as Record<string, unknown>).Capacitor = {
      isNativePlatform: () => true,
      getPlatform: () => 'ios',
      Plugins: {
        MobileAssistant: {
          getPersonalAssistantStatus: vi.fn(async () => statusPayload),
          runPermissionSelfCheck: selfCheck,
        },
      },
    };

    const { getByTestId } = render(<MobileAssistantSettingsCard />);
    await waitFor(() => expect(getByTestId('mobile-assistant-settings-card')).toBeTruthy());

    // Foreground location + alarm accept `authorized`; backgroundLocation must warn; non-location rejects `authorizedWhenInUse`/`writeOnly`.
    expect(getByTestId('mobile-assistant-row-location').querySelector('.la-pill')?.className).toContain('is-online');
    expect(getByTestId('mobile-assistant-row-backgroundLocation').querySelector('.la-pill')?.className).toContain('is-warn');
    expect(getByTestId('mobile-assistant-row-alarm').querySelector('.la-pill')?.className).toContain('is-online');
    expect(getByTestId('mobile-assistant-row-calendar').querySelector('.la-pill')?.className).toContain('is-warn');
    expect(getByTestId('mobile-assistant-row-reminders').querySelector('.la-pill')?.className).toContain('is-warn');

    fireEvent.click(getByTestId('mobile-assistant-self-check-btn'));
    await waitFor(() => expect(getByTestId('mobile-assistant-self-check-result').textContent).toBe('ready:2/5'));
  });

  it('renders all 5 capability toggles on Android native, supports self-check and system settings', async () => {
    const setCap = vi.fn(async () => ({ ok: true }));
    const openSettings = vi.fn(async () => ({ ok: true }));
    const statusPayload = {
      supported: true,
      deviceId: 'android-dev-1',
      platform: 'android',
      deviceName: 'Pixel 9',
      osVersion: 'Android 16',
      exactAlarmAllowed: false,
      notificationsAllowed: true,
      capabilities: { location: false, backgroundLocation: false, alarm: false, calendar: false, reminders: false },
      permissions: {
        location: { enabled: false, permission: 'denied' },
        backgroundLocation: { enabled: false, permission: 'denied' },
        alarm: { enabled: false, permission: 'denied' },
        calendar: { enabled: false, permission: 'granted' },
        reminders: { enabled: false, permission: 'granted' },
      },
    };
    const getStatus = vi.fn(async () => statusPayload);
    const selfCheck = vi.fn(async () => ({ ...statusPayload }));
    const syncDevice = vi.fn(async () => ({ ...statusPayload }));

    (globalThis as Record<string, unknown>).Capacitor = {
      isNativePlatform: () => true,
      getPlatform: () => 'android',
      Plugins: {
        MobileAssistant: {
          getPersonalAssistantStatus: getStatus,
          setPersonalAssistantCapability: setCap,
          syncPersonalAssistantDevice: syncDevice,
          openSystemSettings: openSettings,
          runPermissionSelfCheck: selfCheck,
        },
      },
    };

    const { getByTestId } = render(<MobileAssistantSettingsCard />);
    await waitFor(() => expect(getByTestId('mobile-assistant-settings-card')).toBeTruthy());

    for (const cap of MOBILE_ASSISTANT_CAPABILITY_LIST) {
      const toggle = getByTestId(`mobile-assistant-toggle-${cap}`) as HTMLInputElement;
      expect(toggle.checked).toBe(false);
    }

    fireEvent.click(getByTestId('mobile-assistant-toggle-alarm'));
    await waitFor(() => expect(setCap).toHaveBeenCalledWith({ capability: 'alarm', enabled: true }));

    fireEvent.click(getByTestId('mobile-assistant-self-check-btn'));
    await waitFor(() => expect(getByTestId('mobile-assistant-self-check-result').textContent).toBe('ready:2/5'));

    fireEvent.click(getByTestId('mobile-assistant-open-settings-btn'));
    await waitFor(() => expect(openSettings).toHaveBeenCalledWith(undefined));

    fireEvent.click(getByTestId('mobile-assistant-open-alarm-settings-btn'));
    await waitFor(() => expect(openSettings).toHaveBeenCalledWith({ section: 'alarm' }));
  });

  it('ships complete mobile_assistant keys across all 7 locales', () => {
    const locales = ['en', 'zh-CN', 'zh-TW', 'es', 'ru', 'ja', 'ko'];
    const readKeys = (locale: string): string[] => {
      const raw = JSON.parse(readFileSync(resolve(TEST_DIR, '../src/i18n/locales', `${locale}.json`), 'utf8')) as {
        mobile_assistant?: Record<string, unknown>;
      };
      expect(raw.mobile_assistant, `missing mobile_assistant in ${locale}`).toBeTruthy();
      const flatten = (obj: Record<string, unknown>, prefix = ''): string[] =>
        Object.entries(obj).flatMap(([k, v]) =>
          v && typeof v === 'object' && !Array.isArray(v)
            ? flatten(v as Record<string, unknown>, prefix ? `${prefix}.${k}` : k)
            : [prefix ? `${prefix}.${k}` : k],
        );
      return flatten(raw.mobile_assistant!).sort();
    };
    const enKeys = readKeys('en');
    for (const locale of locales.slice(1)) {
      expect(readKeys(locale), `locale mismatch for ${locale}`).toEqual(enKeys);
    }
  });

  it('supports saving, resetting, and handling errors for custom device name on Android native', async () => {
    let customDeviceName: string | null = null;
    const defaultDeviceName = 'Xiaomi 24069RA21C';
    const buildStatus = () => ({
      supported: true,
      deviceId: 'android-dev-rename',
      platform: 'android',
      deviceName: customDeviceName ?? defaultDeviceName,
      defaultDeviceName,
      customDeviceName,
      osVersion: 'Android 15',
      exactAlarmAllowed: true,
      notificationsAllowed: true,
      capabilities: { location: false, backgroundLocation: false, alarm: false, calendar: false, reminders: false },
      permissions: {
        location: { enabled: false, permission: 'denied' },
        backgroundLocation: { enabled: false, permission: 'denied' },
        alarm: { enabled: false, permission: 'denied' },
        calendar: { enabled: false, permission: 'denied' },
        reminders: { enabled: false, permission: 'denied' },
      },
    });
    const setName = vi.fn(async ({ deviceName }: { deviceName: string }) => {
      const trimmed = deviceName.trim();
      customDeviceName = trimmed || null;
      return {
        ok: true,
        deviceName: customDeviceName ?? defaultDeviceName,
        defaultDeviceName,
        customDeviceName,
      };
    });
    const syncDevice = vi.fn(async () => buildStatus());

    (globalThis as Record<string, unknown>).Capacitor = {
      isNativePlatform: () => true,
      getPlatform: () => 'android',
      Plugins: {
        MobileAssistant: {
          getPersonalAssistantStatus: vi.fn(async () => buildStatus()),
          setPersonalAssistantDeviceName: setName,
          syncPersonalAssistantDevice: syncDevice,
        },
      },
    };

    const { getByTestId, queryByTestId } = render(<MobileAssistantSettingsCard />);
    await waitFor(() => expect(getByTestId('mobile-assistant-device-name-section')).toBeTruthy());

    const input = getByTestId('mobile-assistant-device-name-input') as HTMLInputElement;
    expect(input.placeholder).toBe(defaultDeviceName);
    expect(queryByTestId('mobile-assistant-device-name-reset-btn')).toBeNull();

    // Save custom CJK name.
    fireEvent.input(input, { target: { value: '  工作手机  ' } });
    fireEvent.click(getByTestId('mobile-assistant-device-name-save-btn'));
    await waitFor(() => expect(setName).toHaveBeenCalledWith({ deviceName: '工作手机' }));
    await waitFor(() => expect(getByTestId('mobile-assistant-device-name-notice').textContent).toBe('mobile_assistant.device_name_saved'));
    await waitFor(() => expect(getByTestId('mobile-assistant-device-name-reset-btn')).toBeTruthy());
    expect(syncDevice).toHaveBeenCalled();

    // Failed save keeps draft and shows error notice.
    setName.mockResolvedValueOnce({ ok: false, deviceName: '工作手机', defaultDeviceName, customDeviceName });
    fireEvent.input(input, { target: { value: '备用机' } });
    fireEvent.click(getByTestId('mobile-assistant-device-name-save-btn'));
    await waitFor(() => expect(getByTestId('mobile-assistant-device-name-notice').textContent).toBe('mobile_assistant.device_name_save_failed'));
    expect(input.value).toBe('备用机');

    // Reset clears back to default.
    fireEvent.click(getByTestId('mobile-assistant-device-name-reset-btn'));
    await waitFor(() => expect(setName).toHaveBeenCalledWith({ deviceName: '' }));
    await waitFor(() => expect(getByTestId('mobile-assistant-device-name-notice').textContent).toBe('mobile_assistant.device_name_reset_done'));
    await waitFor(() => expect(queryByTestId('mobile-assistant-device-name-reset-btn')).toBeNull());
    expect(input.value).toBe('');
  });
});
