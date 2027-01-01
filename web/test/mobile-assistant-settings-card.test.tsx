/**
 * @vitest-environment jsdom
 */
import { readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { cleanup, render, fireEvent, waitFor } from '@testing-library/preact';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  MOBILE_ASSISTANT_CAPABILITY_LIST,
  MOBILE_ASSISTANT_LOCATION_UPDATED_EVENT,
} from '@shared/mobile-assistant.js';

vi.mock('react-i18next', () => ({
  useTranslation: () => ({
    t: (key: string, opts?: Record<string, unknown>) => {
      if (key === 'mobile_assistant.self_check_result' && opts) {
        return `ready:${opts.ready}/${opts.total}`;
      }
      if (key === 'mobile_assistant.current_address' && opts) {
        return `addr:${opts.address}`;
      }
      if (key === 'mobile_assistant.sms_sync_done' && opts) {
        return `sms_synced:${opts.count}`;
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
    // Native READ_SMS and Notification Listener toggles MUST stay hidden on iOS.
    expect(queryByTestId('mobile-assistant-row-sms')).toBeNull();
    expect(queryByTestId('mobile-assistant-row-appNotifications')).toBeNull();
    expect(getByTestId('mobile-assistant-row-actions')).toBeTruthy();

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
    await waitFor(() => expect(getByTestId('mobile-assistant-self-check-result').textContent).toBe('ready:2/6'));
  });

  it('renders all 8 capability toggles on Android native (including sms, appNotifications, actions), supports sync, Restricted Settings helper, self-check and system settings', async () => {
    const setCap = vi.fn(async () => ({ ok: true }));
    const openSettings = vi.fn(async () => ({ ok: true }));
    const syncSmsNow = vi.fn(async () => ({ ok: true, accepted: 3 }));
    const statusPayload = {
      supported: true,
      deviceId: 'android-dev-1',
      platform: 'android',
      deviceName: 'Pixel 9',
      osVersion: 'Android 16',
      exactAlarmAllowed: false,
      notificationsAllowed: true,
      capabilities: { location: false, backgroundLocation: false, alarm: false, calendar: false, reminders: false, sms: true },
      permissions: {
        location: { enabled: false, permission: 'denied' },
        backgroundLocation: { enabled: false, permission: 'denied' },
        alarm: { enabled: false, permission: 'denied' },
        calendar: { enabled: false, permission: 'granted' },
        reminders: { enabled: false, permission: 'granted' },
        sms: { enabled: true, permission: 'denied' },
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
          syncPersonalAssistantSmsNow: syncSmsNow,
        },
      },
    };

    const { getByTestId } = render(<MobileAssistantSettingsCard />);
    await waitFor(() => expect(getByTestId('mobile-assistant-settings-card')).toBeTruthy());

    for (const cap of MOBILE_ASSISTANT_CAPABILITY_LIST.filter((c) => c !== 'sms')) {
      const toggle = getByTestId(`mobile-assistant-toggle-${cap}`) as HTMLInputElement;
      expect(toggle.checked).toBe(false);
    }
    expect((getByTestId('mobile-assistant-toggle-sms') as HTMLInputElement).checked).toBe(true);
    expect(getByTestId('mobile-assistant-row-appNotifications')).toBeTruthy();
    expect(getByTestId('mobile-assistant-row-actions')).toBeTruthy();
    expect(getByTestId('mobile-assistant-sms-actions').textContent).toContain('mobile_assistant.sms_restricted_hint');

    fireEvent.click(getByTestId('mobile-assistant-sync-sms-btn'));
    await waitFor(() => expect(syncSmsNow).toHaveBeenCalledTimes(1));
    await waitFor(() => expect(getByTestId('mobile-assistant-sms-sync-notice').textContent).toBe('sms_synced:3'));

    fireEvent.click(getByTestId('mobile-assistant-sms-settings-btn'));
    await waitFor(() => expect(openSettings).toHaveBeenCalledWith({ section: 'sms' }));

    fireEvent.click(getByTestId('mobile-assistant-toggle-alarm'));
    await waitFor(() => expect(setCap).toHaveBeenCalledWith({ capability: 'alarm', enabled: true }));

    fireEvent.click(getByTestId('mobile-assistant-self-check-btn'));
    await waitFor(() => expect(getByTestId('mobile-assistant-self-check-result').textContent).toBe('ready:2/8'));

    fireEvent.click(getByTestId('mobile-assistant-open-settings-btn'));
    await waitFor(() => expect(openSettings).toHaveBeenCalledWith(undefined));

    fireEvent.click(getByTestId('mobile-assistant-open-alarm-settings-btn'));
    await waitFor(() => expect(openSettings).toHaveBeenCalledWith({ section: 'alarm' }));
  });

  it('ships complete mobile_assistant, mobile_assistant_sms, and mobile_assistant_actions keys across all 7 locales', () => {
    const locales = ['en', 'zh-CN', 'zh-TW', 'es', 'ru', 'ja', 'ko'];
    const readKeys = (locale: string, ns: 'mobile_assistant' | 'mobile_assistant_sms' | 'mobile_assistant_actions'): string[] => {
      const raw = JSON.parse(readFileSync(resolve(TEST_DIR, '../src/i18n/locales', `${locale}.json`), 'utf8')) as Record<string, Record<string, unknown> | undefined>;
      expect(raw[ns], `missing ${ns} in ${locale}`).toBeTruthy();
      const flatten = (obj: Record<string, unknown>, prefix = ''): string[] =>
        Object.entries(obj).flatMap(([k, v]) =>
          v && typeof v === 'object' && !Array.isArray(v)
            ? flatten(v as Record<string, unknown>, prefix ? `${prefix}.${k}` : k)
            : [prefix ? `${prefix}.${k}` : k],
        );
      return flatten(raw[ns]!).sort();
    };
    const enMainKeys = readKeys('en', 'mobile_assistant');
    const enSmsKeys = readKeys('en', 'mobile_assistant_sms');
    const enActionsKeys = readKeys('en', 'mobile_assistant_actions');
    for (const locale of locales.slice(1)) {
      expect(readKeys(locale, 'mobile_assistant'), `locale mismatch for ${locale} mobile_assistant`).toEqual(enMainKeys);
      expect(readKeys(locale, 'mobile_assistant_sms'), `locale mismatch for ${locale} mobile_assistant_sms`).toEqual(enSmsKeys);
      expect(readKeys(locale, 'mobile_assistant_actions'), `locale mismatch for ${locale} mobile_assistant_actions`).toEqual(enActionsKeys);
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

  it('displays full address in Location row when enabled, falls back to locality, and hides when disabled', async () => {
    let locationEnabled = true;
    let cachedLocation: Record<string, unknown> | null = {
      latitude: 30.2741,
      longitude: 120.1551,
      timestampMs: Date.now(),
      locality: 'Hangzhou',
      address: '浙江省杭州市西湖区文一西路969号',
    };
    const buildStatus = () => ({
      supported: true,
      deviceId: 'android-addr',
      platform: 'android',
      deviceName: 'Pixel 9',
      cachedLocation,
      permissions: {
        location: { enabled: locationEnabled, permission: 'granted' },
        backgroundLocation: { enabled: false, permission: 'denied' },
        alarm: { enabled: false, permission: 'denied' },
        calendar: { enabled: false, permission: 'denied' },
        reminders: { enabled: false, permission: 'denied' },
      },
    });
    (globalThis as Record<string, unknown>).Capacitor = {
      isNativePlatform: () => true,
      getPlatform: () => 'android',
      Plugins: {
        MobileAssistant: {
          getPersonalAssistantStatus: vi.fn(async () => buildStatus()),
          setPersonalAssistantCapability: vi.fn(async ({ enabled }: { enabled: boolean }) => {
            locationEnabled = enabled;
            return { ok: true };
          }),
          syncPersonalAssistantDevice: vi.fn(async () => buildStatus()),
        },
      },
    };

    const { getByTestId, queryByTestId, rerender } = render(<MobileAssistantSettingsCard />);
    await waitFor(() => expect(getByTestId('mobile-assistant-current-address').textContent).toBe('addr:浙江省杭州市西湖区文一西路969号'));

    // Fallback to locality when address is missing.
    cachedLocation = {
      latitude: 30.2741,
      longitude: 120.1551,
      timestampMs: Date.now(),
      locality: 'Hangzhou',
    };
    fireEvent(document, new Event('visibilitychange'));
    await waitFor(() => expect(getByTestId('mobile-assistant-current-address').textContent).toBe('addr:Hangzhou'));

    // Hidden when Location capability is turned off.
    fireEvent.click(getByTestId('mobile-assistant-toggle-location'));
    await waitFor(() => expect(queryByTestId('mobile-assistant-current-address')).toBeNull());
    rerender(<MobileAssistantSettingsCard />);
    expect(queryByTestId('mobile-assistant-current-address')).toBeNull();
  });

  it('normalizes iOS snake_case permission keys, shows coords/empty fallback + update time, and refreshes location', async () => {
    const updatedAddress = '浙江省杭州市余杭区文一西路969号阿里巴巴西溪园区';
    const fixedTs = 1_700_000_005_000;
    let cachedLocation: Record<string, unknown> | null = null;
    const syncDevice = vi.fn(async () => ({ supported: true }));
    const executeCommand = vi.fn(async () => {
      cachedLocation = {
        latitude: 30.2741,
        longitude: 120.1551,
        timestampMs: fixedTs,
        locality: 'Hangzhou',
        address: updatedAddress,
      };
      return { ok: true, data: cachedLocation };
    });

    (globalThis as Record<string, unknown>).Capacitor = {
      isNativePlatform: () => true,
      getPlatform: () => 'ios',
      Plugins: {
        MobileAssistant: {
          getPersonalAssistantStatus: vi.fn(async () => ({
            supported: true,
            deviceId: 'ios-16',
            platform: 'ios',
            deviceName: 'iPhone 16',
            cachedLocation,
            permissions: {
              location: { enabled: true, permission: 'authorized_when_in_use' },
              backgroundLocation: { enabled: true, permission: 'authorized_always' },
              alarm: { enabled: false, permission: 'not_determined' },
              calendar: { enabled: true, permission: 'write_only' },
              reminders: { enabled: true, permission: 'authorized_always' },
            },
          })),
          runPermissionSelfCheck: vi.fn(async () => ({
            supported: true,
            deviceId: 'ios-16',
            platform: 'ios',
            deviceName: 'iPhone 16',
            cachedLocation,
            permissions: {
              location: { enabled: true, permission: 'authorized_when_in_use' },
              backgroundLocation: { enabled: true, permission: 'authorized_always' },
              alarm: { enabled: false, permission: 'not_determined' },
              calendar: { enabled: true, permission: 'write_only' },
              reminders: { enabled: true, permission: 'authorized_always' },
            },
          })),
          executePersonalAssistantCommand: executeCommand,
          syncPersonalAssistantDevice: syncDevice,
        },
      },
    };

    const locationEventSpy = vi.fn();
    window.addEventListener(MOBILE_ASSISTANT_LOCATION_UPDATED_EVENT, locationEventSpy);
    try {
      const { getByTestId } = render(<MobileAssistantSettingsCard />);
      await waitFor(() => expect(getByTestId('mobile-assistant-row-backgroundLocation')).toBeTruthy());

      // iOS snake_case permission badges normalize to camelCase i18n keys + ready/warn classes.
      const locPill = getByTestId('mobile-assistant-row-location').querySelector('.la-pill');
      const bgPill = getByTestId('mobile-assistant-row-backgroundLocation').querySelector('.la-pill');
      const alarmPill = getByTestId('mobile-assistant-row-alarm').querySelector('.la-pill');
      const calPill = getByTestId('mobile-assistant-row-calendar').querySelector('.la-pill');
      expect(locPill?.textContent).toBe('mobile_assistant.perm.authorizedWhenInUse');
      expect(locPill?.className).toContain('is-online');
      expect(bgPill?.textContent).toBe('mobile_assistant.perm.authorizedAlways');
      expect(bgPill?.className).toContain('is-online');
      expect(alarmPill?.textContent).toBe('mobile_assistant.perm.notDetermined');
      expect(alarmPill?.className).toContain('is-warn');
      expect(calPill?.textContent).toBe('mobile_assistant.perm.writeOnly');
      expect(calPill?.className).toContain('is-warn');

      // Self-check counts normalized granted permissions accurately (location, bg, reminders = 3/6 on iOS).
      fireEvent.click(getByTestId('mobile-assistant-self-check-btn'));
      await waitFor(() => expect(getByTestId('mobile-assistant-self-check-result').textContent).toBe('ready:3/6'));

      // Empty cached location shows placeholder and Refresh button.
      expect(getByTestId('mobile-assistant-current-address').textContent).toBe('mobile_assistant.location_not_yet_acquired');
      fireEvent.click(getByTestId('mobile-assistant-refresh-location-btn'));
      await waitFor(() => expect(getByTestId('mobile-assistant-current-address').textContent).toBe(`addr:${updatedAddress}`));
      expect(getByTestId('mobile-assistant-location-time').textContent).toBe('mobile_assistant.location_updated_at');
      expect(executeCommand).toHaveBeenCalledTimes(1);
      await waitFor(() => expect(locationEventSpy).toHaveBeenCalledTimes(1));
      expect(syncDevice).toHaveBeenCalled();

      // Same-fix pure-coordinates refresh must keep the already resolved street address.
      executeCommand.mockResolvedValueOnce({
        ok: true,
        data: { latitude: 30.2741, longitude: 120.1551, timestampMs: fixedTs },
      });
      fireEvent.click(getByTestId('mobile-assistant-refresh-location-btn'));
      await waitFor(() => expect(executeCommand).toHaveBeenCalledTimes(2));
      expect(getByTestId('mobile-assistant-current-address').textContent).toBe(`addr:${updatedAddress}`);

      // Genuinely newer coordinates without place metadata fall back to formatted coords.
      cachedLocation = { latitude: 31.23041, longitude: 121.47371, timestampMs: fixedTs + 10_000 };
      executeCommand.mockResolvedValueOnce({ ok: true, data: cachedLocation });
      fireEvent.click(getByTestId('mobile-assistant-refresh-location-btn'));
      await waitFor(() => expect(getByTestId('mobile-assistant-current-address').textContent).toBe('addr:31.23041, 121.47371'));
    } finally {
      window.removeEventListener(MOBILE_ASSISTANT_LOCATION_UPDATED_EVENT, locationEventSpy);
    }
  });

  it('clears retained address when OS revokes permission, ignores unauthorized events, and reports unavailable command', async () => {
    const initialAddress = '浙江省杭州市西湖区文一西路969号';
    let currentStatus: Record<string, unknown> = {
      supported: true,
      deviceId: 'android-perm-1',
      platform: 'android',
      deviceName: 'Pixel 9',
      cachedLocation: {
        latitude: 30.2741,
        longitude: 120.1551,
        timestampMs: 1_700_000_005_000,
        address: initialAddress,
      },
      permissions: {
        location: { enabled: true, permission: 'granted' },
        backgroundLocation: { enabled: false, permission: 'denied' },
        alarm: { enabled: false, permission: 'denied' },
        calendar: { enabled: false, permission: 'denied' },
        reminders: { enabled: false, permission: 'denied' },
      },
    };
    const plugin: Record<string, unknown> = {
      getPersonalAssistantStatus: vi.fn(async () => currentStatus),
      syncPersonalAssistantDevice: vi.fn(async () => currentStatus),
      // Intentionally omit executePersonalAssistantCommand to simulate older native build.
    };
    (globalThis as Record<string, unknown>).Capacitor = {
      isNativePlatform: () => true,
      getPlatform: () => 'android',
      Plugins: { MobileAssistant: plugin },
    };

    const { getByTestId, queryByTestId } = render(<MobileAssistantSettingsCard />);
    await waitFor(() => expect(getByTestId('mobile-assistant-current-address').textContent).toBe(`addr:${initialAddress}`));

    // 1. Unavailable native location command shows localized error and keeps valid cached address.
    fireEvent.click(getByTestId('mobile-assistant-refresh-location-btn'));
    await waitFor(() => expect(getByTestId('mobile-assistant-location-error').textContent).toBe('mobile_assistant.location_refresh_failed'));
    expect(getByTestId('mobile-assistant-current-address').textContent).toBe(`addr:${initialAddress}`);

    // 2. When permission is still granted but a status poll lags behind (omits cachedLocation), keep address.
    const grantedStatus = currentStatus;
    currentStatus = { ...grantedStatus, cachedLocation: undefined };
    fireEvent(document, new Event('visibilitychange'));
    await waitFor(() => expect((plugin.getPersonalAssistantStatus as ReturnType<typeof vi.fn>).mock.calls.length).toBeGreaterThanOrEqual(2));
    expect(getByTestId('mobile-assistant-current-address').textContent).toBe(`addr:${initialAddress}`);

    // 3. When OS revokes permission (enabled=true, permission='denied', cachedLocation omitted), clear address immediately.
    currentStatus = {
      ...grantedStatus,
      cachedLocation: undefined,
      permissions: {
        ...(grantedStatus.permissions as Record<string, unknown>),
        location: { enabled: true, permission: 'denied' },
      },
    };
    fireEvent(document, new Event('visibilitychange'));
    await waitFor(() => expect(getByTestId('mobile-assistant-current-address').textContent).toBe('mobile_assistant.location_not_yet_acquired'));
    expect(queryByTestId('mobile-assistant-location-time')).toBeNull();

    // 4. Location event received while permission is denied MUST NOT restore the address.
    fireEvent(window, new CustomEvent(MOBILE_ASSISTANT_LOCATION_UPDATED_EVENT, {
      detail: {
        deviceId: 'android-perm-1',
        location: {
          latitude: 30.2741,
          longitude: 120.1551,
          timestampMs: 1_700_000_099_000,
          address: initialAddress,
        },
      },
    }));
    await waitFor(() => expect(getByTestId('mobile-assistant-current-address').textContent).toBe('mobile_assistant.location_not_yet_acquired'));

    // 5. Unattributed location event (no deviceId, e.g. browser fallback) MUST NOT overwrite native device cache even when granted.
    currentStatus = { ...grantedStatus, cachedLocation: undefined };
    fireEvent(document, new Event('visibilitychange'));
    await waitFor(() => expect(getByTestId('mobile-assistant-row-location').querySelector('.la-pill')?.className).toContain('is-online'));
    fireEvent(window, new CustomEvent(MOBILE_ASSISTANT_LOCATION_UPDATED_EVENT, {
      detail: {
        location: {
          latitude: 31.2304,
          longitude: 121.4737,
          timestampMs: 1_700_000_199_000,
          address: 'Unattributed Browser Address',
        },
      },
    }));
    await waitFor(() => expect((plugin.getPersonalAssistantStatus as ReturnType<typeof vi.fn>).mock.calls.length).toBeGreaterThanOrEqual(4));
    expect(getByTestId('mobile-assistant-current-address').textContent).toBe('mobile_assistant.location_not_yet_acquired');
  });

  it('shows in-flight loading feedback on self-check button while permission self-check runs', async () => {
    const statusPayload = {
      supported: true,
      deviceId: 'ios-self-check-1',
      platform: 'ios',
      deviceName: 'iPhone',
      permissions: {
        location: { enabled: true, permission: 'authorizedAlways' },
        backgroundLocation: { enabled: true, permission: 'authorizedAlways' },
        alarm: { enabled: true, permission: 'authorized' },
        calendar: { enabled: true, permission: 'authorized' },
        reminders: { enabled: true, permission: 'authorized' },
      },
    };
    let resolveSelfCheck!: (value: typeof statusPayload) => void;
    const selfCheckPromise = new Promise<typeof statusPayload>((resolve) => {
      resolveSelfCheck = resolve;
    });
    (globalThis as Record<string, unknown>).Capacitor = {
      isNativePlatform: () => true,
      getPlatform: () => 'ios',
      Plugins: {
        MobileAssistant: {
          getPersonalAssistantStatus: vi.fn(async () => statusPayload),
          runPermissionSelfCheck: vi.fn(() => selfCheckPromise),
        },
      },
    };

    const { getByTestId } = render(<MobileAssistantSettingsCard />);
    await waitFor(() => expect(getByTestId('mobile-assistant-self-check-btn')).toBeTruthy());

    const btn = getByTestId('mobile-assistant-self-check-btn') as HTMLButtonElement;
    expect(btn.textContent).toBe('mobile_assistant.self_check_btn');
    expect(btn.getAttribute('aria-busy')).toBe('false');

    fireEvent.click(btn);
    await waitFor(() => {
      expect(btn.textContent).toBe('mobile_assistant.self_check_running');
      expect(btn.disabled).toBe(true);
      expect(btn.getAttribute('aria-busy')).toBe('true');
    });

    resolveSelfCheck(statusPayload);
    await waitFor(() => {
      expect(btn.textContent).toBe('mobile_assistant.self_check_btn');
      expect(btn.disabled).toBe(false);
      expect(btn.getAttribute('aria-busy')).toBe('false');
      expect(getByTestId('mobile-assistant-self-check-result').textContent).toBe('ready:5/6');
    });
  });
});
