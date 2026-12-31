/**
 * @vitest-environment jsdom
 */
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { render, fireEvent, waitFor } from '@testing-library/preact';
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

describe('MobileAssistantSettingsCard', () => {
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

  it('renders nothing on web and iOS', () => {
    const { container: webContainer } = render(<MobileAssistantSettingsCard />);
    expect(webContainer.innerHTML).toBe('');

    (globalThis as Record<string, unknown>).Capacitor = {
      isNativePlatform: () => true,
      getPlatform: () => 'ios',
      Plugins: {
        MobileAssistant: {
          getPersonalAssistantStatus: vi.fn(async () => ({ supported: true })),
        },
      },
    };
    const { container: iosContainer } = render(<MobileAssistantSettingsCard />);
    expect(iosContainer.innerHTML).toBe('');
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
      const raw = JSON.parse(readFileSync(resolve(`src/i18n/locales/${locale}.json`), 'utf8')) as {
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
});
