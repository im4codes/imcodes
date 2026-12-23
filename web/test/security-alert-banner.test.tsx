/**
 * @vitest-environment jsdom
 */
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, cleanup, fireEvent, render, screen } from '@testing-library/preact';
import type { GlobalTaskNotificationEvent } from '@shared/global-task-mode.js';
import {
  PUSH_DATA_TYPE_DEVICE_BIND,
  PUSH_NOTIFICATION_TYPE_DEVICE_BIND,
  PUSH_NOTIFICATION_TYPE_REMOTE_DESKTOP,
  PUSH_NOTIFICATION_TYPE_TASK_COMPLETE,
} from '@shared/push-notifications.js';
import { REMOTE_DESKTOP_AUDIT_EVENT } from '@shared/remote-desktop.js';

const { hubMock, notificationListeners } = vi.hoisted(() => {
  const listeners = new Set<(event: GlobalTaskNotificationEvent) => void>();
  const releaseFn = vi.fn();
  const unsubFn = vi.fn();
  return {
    notificationListeners: listeners,
    hubMock: {
      releaseFn,
      unsubFn,
      acquire: vi.fn(() => releaseFn),
      subscribeNotifications: vi.fn((listener: (event: GlobalTaskNotificationEvent) => void) => {
        listeners.add(listener);
        return () => {
          listeners.delete(listener);
          unsubFn();
        };
      }),
      getState: vi.fn(() => ({ servers: [{ id: 'srv-1' }] })),
      emit(event: GlobalTaskNotificationEvent) {
        for (const listener of [...listeners]) listener(event);
      },
    },
  };
});

vi.mock('../src/global-task-mode-store.js', () => ({
  globalTaskModeStore: hubMock,
}));

vi.mock('react-i18next', () => ({
  useTranslation: () => ({
    t: (key: string) => key,
    i18n: { language: 'en' },
  }),
}));

import { DESKTOP_NOTIFICATIONS_ENABLED_KEY } from '../src/desktop-notifications.js';
import { useDesktopAndSecurityNotifications } from '../src/hooks/useDesktopAndSecurityNotifications.js';
import {
  emitSecurityAlert,
  emitSecurityAlertFromNativePush,
  resetSecurityAlertsForTests,
} from '../src/security-alert-events.js';
import { SecurityAlertBanner } from '../src/components/SecurityAlertBanner.js';

const LOCALES = ['en', 'zh-CN', 'zh-TW', 'es', 'ru', 'ja', 'ko'] as const;

function TestAppNotificationHarness({ enabled = true }: { enabled?: boolean }) {
  useDesktopAndSecurityNotifications({
    enabled,
    selectedServerIdRef: { current: 'srv-1' },
    activeSessionRef: { current: 'deck_main' },
    serversRef: { current: [{ id: 'srv-1' }] },
  });
  return <SecurityAlertBanner />;
}

describe('SecurityAlertBanner & useDesktopAndSecurityNotifications real wiring', () => {
  const originalNotification = globalThis.Notification;

  beforeEach(() => {
    resetSecurityAlertsForTests();
    notificationListeners.clear();
    hubMock.acquire.mockClear();
    hubMock.releaseFn.mockClear();
    hubMock.subscribeNotifications.mockClear();
    hubMock.unsubFn.mockClear();
    localStorage.clear();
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

  it('keeps GlobalTaskHub active with disabled prefs and denied/missing Notification API, shows two identical unlocks, dedupes Hub+native same eventId, skips non-security, and cleans up on unmount', () => {
    // Disable desktop OS notifications AND remove Notification API entirely.
    localStorage.setItem(DESKTOP_NOTIFICATIONS_ENABLED_KEY, '0');
    delete (globalThis as { Notification?: unknown }).Notification;

    const view = render(<TestAppNotificationHarness enabled />);
    expect(hubMock.acquire).toHaveBeenCalledTimes(1);
    expect(hubMock.subscribeNotifications).toHaveBeenCalledTimes(1);
    expect(screen.queryByTestId('security-alert-banner')).toBeNull();

    // Two independent real remote_desktop unlocks with IDENTICAL title & body but distinct eventIds MUST BOTH appear!
    act(() => {
      hubMock.emit({
        eventId: 'rd_unlock_1',
        title: 'Remote Desktop Unlocked',
        body: 'Office Mac was unlocked',
        notificationType: PUSH_NOTIFICATION_TYPE_REMOTE_DESKTOP,
        eventType: REMOTE_DESKTOP_AUDIT_EVENT.AUTO_UNLOCK_SUCCEEDED,
        serverId: 'srv-1',
        ts: 1000,
      });
      hubMock.emit({
        eventId: 'rd_unlock_2',
        title: 'Remote Desktop Unlocked',
        body: 'Office Mac was unlocked',
        notificationType: PUSH_NOTIFICATION_TYPE_REMOTE_DESKTOP,
        eventType: REMOTE_DESKTOP_AUDIT_EVENT.AUTO_UNLOCK_SUCCEEDED,
        serverId: 'srv-1',
        ts: 2000,
      });
    });
    expect(screen.getAllByTestId('security-alert-banner')).toHaveLength(2);

    // Same eventId arriving via foreground native push MUST deduplicate to 1 banner (still 2 total)!
    act(() => {
      expect(emitSecurityAlertFromNativePush({
        id: 'apns-sys-id-999',
        title: 'Remote Desktop Unlocked',
        body: 'Office Mac was unlocked',
        data: {
          eventId: 'rd_unlock_2',
          type: REMOTE_DESKTOP_AUDIT_EVENT.AUTO_UNLOCK_SUCCEEDED,
          serverId: 'srv-1',
        },
      })).toBe(false);
    });
    expect(screen.getAllByTestId('security-alert-banner')).toHaveLength(2);

    // Denied OS Notification + device_bind & older-server eventType-only still surface; non-security produces neither banner nor OS Notification.
    const notifCtor = vi.fn();
    Object.defineProperty(globalThis, 'Notification', {
      configurable: true,
      value: Object.assign(notifCtor, { permission: 'denied' }),
    });
    act(() => {
      hubMock.emit({
        eventId: 'device_bind_1',
        title: 'New Device Bound',
        body: 'Host bound',
        notificationType: PUSH_NOTIFICATION_TYPE_DEVICE_BIND,
        ts: 3000,
      });
      hubMock.emit({
        eventId: 'legacy_bind_1',
        title: 'Legacy Bind',
        body: 'From older server',
        eventType: PUSH_DATA_TYPE_DEVICE_BIND,
        ts: 4000,
      });
      hubMock.emit({
        eventId: 'idle_1',
        title: 'Task Done',
        body: 'Normal completion',
        notificationType: PUSH_NOTIFICATION_TYPE_TASK_COMPLETE,
        ts: 5000,
      });
    });
    expect(screen.getAllByTestId('security-alert-banner')).toHaveLength(4);
    expect(notifCtor).not.toHaveBeenCalled();

    // Dismiss removes only the clicked banner.
    fireEvent.click(screen.getAllByTestId('security-alert-dismiss')[0]!);
    expect(screen.getAllByTestId('security-alert-banner')).toHaveLength(3);

    // Unmount releases BOTH notification subscription AND GlobalTaskHub stream!
    view.unmount();
    expect(hubMock.unsubFn).toHaveBeenCalledTimes(1);
    expect(hubMock.releaseFn).toHaveBeenCalledTimes(1);
    expect(notificationListeners.size).toBe(0);
  });

  it('bounds deduplication cache at 500 entries and ships securityAlert keys across all 7 locales', () => {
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

    const webRoot = process.cwd().endsWith('/web') ? process.cwd() : join(process.cwd(), 'web');
    for (const locale of LOCALES) {
      const localePath = join(webRoot, `src/i18n/locales/${locale}.json`);
      const json = JSON.parse(readFileSync(localePath, 'utf8')) as {
        securityAlert?: Record<string, string>;
      };
      expect(json.securityAlert?.badge).toBeTruthy();
      expect(json.securityAlert?.dismiss).toBeTruthy();
      expect(json.securityAlert?.regionLabel).toBeTruthy();
    }
  });
});
