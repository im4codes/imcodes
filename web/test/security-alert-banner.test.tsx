/**
 * @vitest-environment jsdom
 */
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, cleanup, fireEvent, render, screen } from '@testing-library/preact';
import {
  PUSH_DATA_TYPE_DEVICE_BIND,
  PUSH_NOTIFICATION_TYPE_DEVICE_BIND,
  PUSH_NOTIFICATION_TYPE_REMOTE_DESKTOP,
  PUSH_NOTIFICATION_TYPE_TASK_COMPLETE,
} from '@shared/push-notifications.js';
import { REMOTE_DESKTOP_AUDIT_EVENT } from '@shared/remote-desktop.js';
import {
  emitSecurityAlert,
  emitSecurityAlertFromNativePush,
  emitSecurityAlertFromPushNotification,
  resetSecurityAlertsForTests,
} from '../src/security-alert-events.js';
import { SecurityAlertBanner } from '../src/components/SecurityAlertBanner.js';

vi.mock('react-i18next', () => ({
  useTranslation: () => ({
    t: (key: string) => key,
    i18n: { language: 'en' },
  }),
}));

const LOCALES = ['en', 'zh-CN', 'zh-TW', 'es', 'ru', 'ja', 'ko'] as const;

describe('SecurityAlertBanner & security-alert-events', () => {
  const originalNotification = globalThis.Notification;

  beforeEach(() => {
    resetSecurityAlertsForTests();
    vi.spyOn(document, 'hasFocus').mockReturnValue(true);
    Object.defineProperty(document, 'visibilityState', { configurable: true, value: 'visible' });
  });

  afterEach(() => {
    cleanup();
    resetSecurityAlertsForTests();
    vi.restoreAllMocks();
    if (originalNotification === undefined) {
      delete (globalThis as { Notification?: unknown }).Notification;
    } else {
      Object.defineProperty(globalThis, 'Notification', { configurable: true, value: originalNotification });
    }
  });

  it('displays dismissible role="alert" banners even when Notification API is missing or denied and tab is focused', () => {
    delete (globalThis as { Notification?: unknown }).Notification;
    render(<SecurityAlertBanner />);
    expect(screen.queryByTestId('security-alert-banner')).toBeNull();

    // remote_desktop event with active focused tab and missing Notification API.
    act(() => {
      expect(emitSecurityAlertFromPushNotification({
        eventId: 'evt-rd-1',
        title: 'Mac Unlocked',
        body: 'Unlocked via remote desktop',
        notificationType: PUSH_NOTIFICATION_TYPE_REMOTE_DESKTOP,
        eventType: REMOTE_DESKTOP_AUDIT_EVENT.AUTO_UNLOCK_SUCCEEDED,
        serverId: 'srv-1',
        ts: 1000,
      })).toBe(true);
    });
    expect(screen.getAllByTestId('security-alert-banner')).toHaveLength(1);
    expect(screen.getByRole('alert').textContent).toContain('Mac Unlocked');
    expect(screen.getByRole('alert').textContent).toContain('Unlocked via remote desktop');

    // Duplicate eventId is deduplicated cleanly.
    act(() => {
      expect(emitSecurityAlertFromPushNotification({
        eventId: 'evt-rd-1',
        title: 'Mac Unlocked',
        body: 'Duplicate delivery',
        notificationType: PUSH_NOTIFICATION_TYPE_REMOTE_DESKTOP,
        ts: 1001,
      })).toBe(false);
    });
    expect(screen.getAllByTestId('security-alert-banner')).toHaveLength(1);

    // Notification.permission === 'denied' + device_bind still displays.
    Object.defineProperty(globalThis, 'Notification', {
      configurable: true,
      value: { permission: 'denied' },
    });
    act(() => {
      expect(emitSecurityAlertFromPushNotification({
        eventId: 'evt-bind-1',
        title: 'New Device Bound',
        body: 'Host added via API key',
        notificationType: PUSH_NOTIFICATION_TYPE_DEVICE_BIND,
        ts: 1002,
      })).toBe(true);
    });
    expect(screen.getAllByTestId('security-alert-banner')).toHaveLength(2);

    // Older server without notificationType (eventType only) still triggers.
    act(() => {
      expect(emitSecurityAlertFromPushNotification({
        eventId: 'evt-legacy-rd',
        title: 'Legacy Unlock Alert',
        body: 'From older server',
        eventType: REMOTE_DESKTOP_AUDIT_EVENT.AUTO_UNLOCK_SUCCEEDED,
        ts: 1003,
      })).toBe(true);
      expect(emitSecurityAlertFromPushNotification({
        eventId: 'evt-legacy-bind',
        title: 'Legacy Bind Alert',
        body: 'From older server',
        eventType: PUSH_DATA_TYPE_DEVICE_BIND,
        ts: 1004,
      })).toBe(true);
    });
    expect(screen.getAllByTestId('security-alert-banner')).toHaveLength(4);

    // Non-security notification is ignored.
    act(() => {
      expect(emitSecurityAlertFromPushNotification({
        eventId: 'evt-idle-1',
        title: 'Task Done',
        body: 'Finished',
        notificationType: PUSH_NOTIFICATION_TYPE_TASK_COMPLETE,
        ts: 1005,
      })).toBe(false);
    });
    expect(screen.getAllByTestId('security-alert-banner')).toHaveLength(4);

    // Dismiss removes only the dismissed alert.
    fireEvent.click(screen.getAllByTestId('security-alert-dismiss')[0]!);
    expect(screen.getAllByTestId('security-alert-banner')).toHaveLength(3);
  });

  it('handles native foreground push payloads and bounds deduplication cache at 500 entries', () => {
    expect(emitSecurityAlertFromNativePush({
      title: 'Foreground Unlock',
      body: 'Screen unlocked',
      data: { type: REMOTE_DESKTOP_AUDIT_EVENT.AUTO_UNLOCK_SUCCEEDED, serverId: 'srv-9', ts: '42' },
    })).toBe(true);
    expect(emitSecurityAlertFromNativePush({
      title: 'Foreground Unlock',
      body: 'Screen unlocked',
      data: { type: REMOTE_DESKTOP_AUDIT_EVENT.AUTO_UNLOCK_SUCCEEDED, serverId: 'srv-9', ts: '42' },
    })).toBe(false);
    expect(emitSecurityAlertFromNativePush({
      id: 'n-idle',
      title: 'Done',
      body: 'Normal push',
      data: { notificationType: PUSH_NOTIFICATION_TYPE_TASK_COMPLETE, type: 'session.idle' },
    })).toBe(false);

    // Evicts oldest past 500 seen IDs so memory remains bounded.
    for (let i = 0; i < 505; i += 1) {
      expect(emitSecurityAlert({
        eventId: `bounded-${i}`,
        title: `Alert ${i}`,
        body: 'body',
        notificationType: PUSH_NOTIFICATION_TYPE_REMOTE_DESKTOP,
        ts: i,
      })).toBe(true);
    }
    expect(emitSecurityAlert({
      eventId: 'bounded-0',
      title: 'Alert 0',
      body: 'body',
      notificationType: PUSH_NOTIFICATION_TYPE_REMOTE_DESKTOP,
      ts: 999,
    })).toBe(true);
  });

  it('keeps app.tsx GlobalTaskHub security subscription decoupled from OS notification permission and ships all 7 locales', () => {
    const appSrc = readFileSync(resolve(process.cwd(), 'web/src/app.tsx'), 'utf8');
    expect(appSrc).toContain('emitSecurityAlertFromPushNotification(event);');
    expect(appSrc).toContain('<SecurityAlertBanner />');
    expect(appSrc).not.toContain('const shouldListen = canReceiveDesktopNotifications();');

    for (const locale of LOCALES) {
      const json = JSON.parse(readFileSync(resolve(process.cwd(), `web/src/i18n/locales/${locale}.json`), 'utf8')) as {
        securityAlert?: Record<string, string>;
      };
      expect(json.securityAlert?.badge).toBeTruthy();
      expect(json.securityAlert?.dismiss).toBeTruthy();
      expect(json.securityAlert?.regionLabel).toBeTruthy();
    }
  });
});
