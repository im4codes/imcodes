/**
 * @vitest-environment jsdom
 */
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/preact';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('react-i18next', () => ({
  useTranslation: () => ({
    t: (key: string, opts?: Record<string, unknown>) => {
      if (key === 'mobile_assistant.self_check_result' && opts) {
        return `ready:${opts.ready}/${opts.total}`;
      }
      return key;
    },
    i18n: { language: 'en' },
  }),
}));

vi.mock('../../src/api/mobile-assistant.js', () => ({
  listMobileAssistantDevices: vi.fn(async () => []),
  listMobileAssistantGeofences: vi.fn(async () => []),
  createMobileAssistantGeofence: vi.fn(),
  updateMobileAssistantGeofence: vi.fn(),
  deleteMobileAssistantGeofence: vi.fn(),
}));

import { PersonalAssistantButton, PersonalAssistantIcon } from '../../src/components/PersonalAssistantButton.js';
import { ServerIconBar } from '../../src/components/ServerIconBar.js';
import { SettingsPage } from '../../src/pages/SettingsPage.js';
import { resetMobileAssistantBridgeForTests } from '../../src/mobile-assistant-bridge.js';

describe('PersonalAssistant unified entry & Settings tab', () => {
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

  it('renders unified secretary SVG icon and button in both variants', () => {
    const onMobileClick = vi.fn();
    const onDesktopClick = vi.fn();
    render(
      <div>
        <PersonalAssistantButton
          variant="mobile-header"
          testId="pa-mobile"
          title="Personal Assistant"
          onClick={onMobileClick}
        />
        <PersonalAssistantButton
          variant="desktop-rail"
          testId="pa-desktop"
          active
          title="Personal Assistant"
          onClick={onDesktopClick}
        />
        <PersonalAssistantIcon size={14} className="inline-icon" />
      </div>,
    );

    const mobileBtn = screen.getByTestId('pa-mobile');
    const desktopBtn = screen.getByTestId('pa-desktop');
    expect(mobileBtn.querySelector('svg')).toBeTruthy();
    expect(desktopBtn.querySelector('svg')).toBeTruthy();
    expect(desktopBtn.getAttribute('aria-pressed')).toBe('true');

    fireEvent.click(mobileBtn);
    fireEvent.click(desktopBtn);
    expect(onMobileClick).toHaveBeenCalledTimes(1);
    expect(onDesktopClick).toHaveBeenCalledTimes(1);
  });

  it('places PersonalAssistantButton right above Settings in desktop ServerIconBar', () => {
    const onPersonalAssistant = vi.fn();
    const onSettings = vi.fn();
    const { container } = render(
      <ServerIconBar
        servers={[]}
        activeServerId={null}
        onSelectServer={vi.fn()}
        onPersonalAssistant={onPersonalAssistant}
        personalAssistantActive
        onSettings={onSettings}
      />,
    );

    const assistantBtn = screen.getByTestId('server-icon-personal-assistant');
    const settingsBtn = container.querySelector('[data-onboarding="settings-page"]') as HTMLElement;
    expect(assistantBtn).toBeTruthy();
    expect(settingsBtn).toBeTruthy();
    expect(assistantBtn.compareDocumentPosition(settingsBtn) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();

    fireEvent.click(assistantBtn);
    expect(onPersonalAssistant).toHaveBeenCalledTimes(1);
    expect(onSettings).not.toHaveBeenCalled();
  });

  it('exposes dedicated assistant tab in SettingsPage, removes cards from security, and switches via tabRequest while mounted', async () => {
    (globalThis as Record<string, unknown>).Capacitor = {
      isNativePlatform: () => true,
      getPlatform: () => 'ios',
      Plugins: {
        MobileAssistant: {
          getPersonalAssistantStatus: vi.fn(async () => ({
            supported: true,
            deviceId: 'ios-1',
            platform: 'ios',
            deviceName: 'iPhone',
            permissions: {
              location: { enabled: true, permission: 'authorizedAlways' },
              backgroundLocation: { enabled: true, permission: 'authorizedAlways' },
              alarm: { enabled: false, permission: 'notDetermined' },
              calendar: { enabled: false, permission: 'notDetermined' },
              reminders: { enabled: false, permission: 'notDetermined' },
            },
          })),
        },
      },
    };

    const props = {
      displayName: 'Alice',
      username: 'alice',
      hasPassword: true,
      serverUrl: 'https://app.im.codes',
      activeServerId: 'srv-1',
      activeSessionName: 'deck_home_brain',
      onBack: vi.fn(),
      onDisplayNameChanged: vi.fn(),
      onUserAuthUpdated: vi.fn(),
    };

    const { rerender } = render(<SettingsPage {...props} />);
    const assistantTab = screen.getByRole('tab', { name: 'settings.tab_assistant' });
    const securityTab = screen.getByRole('tab', { name: 'settings.tab_security' });
    expect(assistantTab.querySelector('svg')).toBeTruthy();

    // Security tab no longer hosts MobileAssistantSettingsCard or MobileAssistantGeofencesCard.
    fireEvent.click(securityTab);
    expect(screen.queryByTestId('mobile-assistant-settings-card')).toBeNull();
    expect(screen.queryByTestId('mobile-assistant-geofences-card')).toBeNull();

    // tabRequest switches immediately even while SettingsPage stays mounted on security.
    rerender(<SettingsPage {...props} tabRequest={{ tab: 'assistant', token: 1 }} />);
    await waitFor(() => expect(screen.getByTestId('settings-tabpanel-assistant')).toBeTruthy());
    await waitFor(() => expect(screen.getByTestId('mobile-assistant-settings-card')).toBeTruthy());
    expect(screen.getByTestId('mobile-assistant-geofences-card')).toBeTruthy();
  });

  it('keeps mobile-assistant geofences visible on plain web inside assistant tab when native card returns null', async () => {
    render(
      <SettingsPage
        displayName="Alice"
        username="alice"
        hasPassword
        serverUrl="https://app.im.codes"
        activeServerId="srv-1"
        activeSessionName="deck_home_brain"
        initialTab="assistant"
        onBack={vi.fn()}
        onDisplayNameChanged={vi.fn()}
        onUserAuthUpdated={vi.fn()}
      />,
    );

    await waitFor(() => expect(screen.getByTestId('settings-tabpanel-assistant')).toBeTruthy());
    expect(screen.queryByTestId('mobile-assistant-settings-card')).toBeNull();
    expect(screen.getByTestId('mobile-assistant-geofences-card')).toBeTruthy();
  });

  it('places secretary button immediately left of close button in mobile sidebar top row', () => {
    const appSrc = readFileSync(resolve('src/app.tsx'), 'utf8');
    const headerStart = appSrc.indexOf('<div class="mobile-sidebar-header">');
    expect(headerStart).toBeGreaterThan(-1);
    const bodyStart = appSrc.indexOf('<div class="mobile-sidebar-body">', headerStart);
    expect(bodyStart).toBeGreaterThan(headerStart);
    const headerSlice = appSrc.slice(headerStart, bodyStart);

    const topRowStart = headerSlice.indexOf('<div class="mobile-sidebar-top-row">');
    const actionsStart = headerSlice.indexOf('<div class="mobile-sidebar-actions"');
    expect(topRowStart).toBeGreaterThan(-1);
    expect(actionsStart).toBeGreaterThan(topRowStart);

    const topRowSlice = headerSlice.slice(topRowStart, actionsStart);
    const actionsSlice = headerSlice.slice(actionsStart);

    const brandIdx = topRowSlice.indexOf('mobile-sidebar-brand-group');
    const assistantIdx = topRowSlice.indexOf('mobile-sidebar-assistant-btn');
    const closeIdx = topRowSlice.indexOf('mobile-sidebar-close');
    expect(brandIdx).toBeGreaterThan(-1);
    expect(assistantIdx).toBeGreaterThan(brandIdx);
    expect(closeIdx).toBeGreaterThan(assistantIdx);
    expect(actionsSlice).not.toContain('mobile-sidebar-close');
  });

  it('clears settingsTabRequest on every settings close path and plain openSettingsPage so Home -> gear returns to profile', () => {
    const appSrc = readFileSync(resolve('src/app.tsx'), 'utf8');
    const setterStart = appSrc.indexOf('const setShowSettingsPage = useStableCallback(');
    expect(setterStart).toBeGreaterThan(-1);
    const setterSlice = appSrc.slice(setterStart, setterStart + 260);
    expect(setterSlice).toContain('if (!next)');
    expect(setterSlice).toContain('setSettingsTabRequest(null)');

    const openStart = appSrc.indexOf('const openSettingsPage = useCallback(');
    expect(openStart).toBeGreaterThan(-1);
    const openSlice = appSrc.slice(openStart, openStart + 220);
    expect(openSlice).toContain('setSettingsTabRequest(null)');

    const dismissStart = appSrc.indexOf('const dismissAppLevelNavigationOverlays = useStableCallback(');
    expect(dismissStart).toBeGreaterThan(-1);
    const dismissSlice = appSrc.slice(dismissStart, dismissStart + 260);
    expect(dismissSlice).toContain('setShowSettingsPage(false)');

    // Verify remount with cleared tabRequest defaults back to profile tab.
    const props = {
      displayName: 'Alice',
      username: 'alice',
      hasPassword: true,
      serverUrl: 'https://app.im.codes',
      onBack: vi.fn(),
      onDisplayNameChanged: vi.fn(),
      onUserAuthUpdated: vi.fn(),
    };
    const first = render(<SettingsPage {...props} tabRequest={{ tab: 'assistant', token: 7 }} />);
    expect(screen.getByRole('tab', { name: 'settings.tab_assistant' }).getAttribute('aria-selected')).toBe('true');
    first.unmount();

    render(<SettingsPage {...props} tabRequest={null} />);
    expect(screen.getByRole('tab', { name: 'settings.tab_profile' }).getAttribute('aria-selected')).toBe('true');
    expect(screen.getByRole('tab', { name: 'settings.tab_assistant' }).getAttribute('aria-selected')).toBe('false');
  });
});
