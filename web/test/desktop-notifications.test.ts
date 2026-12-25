/**
 * @vitest-environment jsdom
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  DEFAULT_PUSH_NOTIFICATION_TYPES,
  LEGACY_DEFAULT_PUSH_NOTIFICATION_TYPES,
  PUSH_DATA_TYPE_ASK_QUESTION,
  PUSH_NOTIFICATION_TYPE_DEVICE_BIND,
  PUSH_NOTIFICATION_TYPE_REMOTE_DESKTOP,
  PUSH_NOTIFICATION_TYPE_SESSION_ERROR,
  PUSH_NOTIFICATION_TYPE_SUBSESSION,
  PUSH_NOTIFICATION_TYPE_TASK_COMPLETE,
  PUSH_NOTIFICATION_TYPE_TASK_PAIR_AUDIT,
  PUSH_NOTIFICATION_TYPE_TASK_PAIR_DONE,
  PUSH_NOTIFICATION_TYPE_WAITING_INPUT,
} from '@shared/push-notifications.js';
import {
  canReceiveDesktopNotifications,
  closeDesktopAskNotification,
  requestDesktopNotificationPermission,
  resetDesktopNotificationsForTests,
  setLocalDesktopNotificationsEnabled,
  shouldShowDesktopNotification,
  showDesktopNotification,
} from '../src/desktop-notifications.js';
import {
  matchesDeliveredAskQuestionNotification,
  resetPushNotificationPreferencesStateForTesting,
  setLocalPushEnabledServers,
  setLocalPushNotificationPreferences,
} from '../src/push-notifications.js';
import { ACTIVE_TIMELINE_REFRESH_EVENT } from '../src/hooks/useTimeline.js';

class FakeNotification {
  static permission: NotificationPermission = 'default';
  static requestPermission = vi.fn(async () => FakeNotification.permission);
  static instances: FakeNotification[] = [];

  title: string;
  options: NotificationOptions | undefined;
  onclick: ((this: Notification, ev: Event) => unknown) | null = null;
  close = vi.fn();

  constructor(title: string, options?: NotificationOptions) {
    this.title = title;
    this.options = options;
    FakeNotification.instances.push(this);
  }
}

describe('desktop-notifications', () => {
  const OriginalNotification = globalThis.Notification;
  const OriginalUserAgent = navigator.userAgent;

  beforeEach(() => {
    localStorage.clear();
    resetPushNotificationPreferencesStateForTesting();
    resetDesktopNotificationsForTests();
    FakeNotification.permission = 'granted';
    FakeNotification.requestPermission = vi.fn(async () => FakeNotification.permission);
    FakeNotification.instances = [];
    vi.stubGlobal('Notification', FakeNotification);
    delete (globalThis as Record<string, unknown>).Capacitor;
    Object.defineProperty(document, 'visibilityState', { configurable: true, value: 'hidden' });
    vi.spyOn(document, 'hasFocus').mockReturnValue(false);
    vi.spyOn(window, 'focus').mockImplementation(() => {});
  });

  afterEach(() => {
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
    if (OriginalNotification) {
      globalThis.Notification = OriginalNotification;
    }
    Object.defineProperty(navigator, 'userAgent', { configurable: true, value: OriginalUserAgent });
    Object.defineProperty(document, 'visibilityState', { configurable: true, value: 'visible' });
  });

  it('requests permission cleanly and tracks local desktop notification toggle', async () => {
    FakeNotification.permission = 'default';
    expect(canReceiveDesktopNotifications()).toBe(false);

    FakeNotification.requestPermission.mockImplementationOnce(async () => {
      FakeNotification.permission = 'granted';
      return 'granted';
    });
    expect(await requestDesktopNotificationPermission()).toBe('granted');
    expect(canReceiveDesktopNotifications()).toBe(true);

    setLocalDesktopNotificationsEnabled(false);
    expect(canReceiveDesktopNotifications()).toBe(false);
  });

  it('filters by synced pushPreferences & pushEnabledServers, bypasses mute for remote_desktop, and deduplicates by eventId', () => {
    setLocalPushNotificationPreferences([
      PUSH_NOTIFICATION_TYPE_TASK_COMPLETE,
      PUSH_NOTIFICATION_TYPE_TASK_PAIR_DONE,
      PUSH_NOTIFICATION_TYPE_REMOTE_DESKTOP,
    ]);
    setLocalPushEnabledServers(['srv-1']);

    // Disabled notification type (task_pair_audit) is suppressed
    expect(
      showDesktopNotification({
        eventId: 'evt-audit',
        title: 'Audit',
        body: 'In audit',
        notificationType: PUSH_NOTIFICATION_TYPE_TASK_PAIR_AUDIT,
        serverId: 'srv-1',
        ts: 1,
      }),
    ).toBeNull();

    // Disabled server (srv-2) is suppressed for normal types
    expect(
      showDesktopNotification({
        eventId: 'evt-muted-srv',
        title: 'Muted Server',
        body: 'Done',
        notificationType: PUSH_NOTIFICATION_TYPE_TASK_COMPLETE,
        serverId: 'srv-2',
        ts: 2,
      }),
    ).toBeNull();

    // remote_desktop bypasses per-server mute allowlist
    const rd = showDesktopNotification({
      eventId: 'evt-rd',
      title: 'Remote Unlock',
      body: 'Unlocked',
      notificationType: PUSH_NOTIFICATION_TYPE_REMOTE_DESKTOP,
      serverId: 'srv-2',
      ts: 3,
    });
    expect(rd).toBeTruthy();

    // Allowed server & type fires once and deduplicates repeat eventId
    const n1 = showDesktopNotification({
      eventId: 'evt-ok-1',
      title: 'Srv1 · proj',
      body: 'Ready',
      notificationType: PUSH_NOTIFICATION_TYPE_TASK_COMPLETE,
      serverId: 'srv-1',
      session: 'deck_proj_brain',
      ts: 4,
    });
    const n1Dup = showDesktopNotification({
      eventId: 'evt-ok-1',
      title: 'Srv1 · proj',
      body: 'Ready',
      notificationType: PUSH_NOTIFICATION_TYPE_TASK_COMPLETE,
      serverId: 'srv-1',
      session: 'deck_proj_brain',
      ts: 4,
    });
    expect(n1).toBeTruthy();
    expect(n1Dup).toBeNull();
    expect(FakeNotification.instances).toHaveLength(2);
    expect(FakeNotification.instances[1]!.options).toEqual({ body: 'Ready', tag: 'evt-ok-1' });
  });

  it('suppresses non-Electron same-session foreground browser popups, but always notifies on pc-app (Electron) and navigates on click', () => {
    setLocalPushEnabledServers(['srv-1', 'srv-2']);
    setLocalPushNotificationPreferences(LEGACY_DEFAULT_PUSH_NOTIFICATION_TYPES);
    Object.defineProperty(document, 'visibilityState', { configurable: true, value: 'visible' });
    vi.spyOn(document, 'hasFocus').mockReturnValue(true);

    // Same active session & server in focused browser -> suppressed
    expect(
      shouldShowDesktopNotification(
        {
          eventId: 'evt-fg',
          title: 'Active',
          body: 'Done',
          notificationType: PUSH_NOTIFICATION_TYPE_TASK_COMPLETE,
          serverId: 'srv-1',
          session: 'deck_proj_brain',
          ts: 1,
        },
        { activeServerId: 'srv-1', activeSession: 'deck_proj_brain', accessibleServerIds: ['srv-1', 'srv-2'] },
      ),
    ).toBe(false);

    // Different server in focused browser -> shown
    expect(
      shouldShowDesktopNotification(
        {
          eventId: 'evt-other-srv',
          title: 'Srv2',
          body: 'Done',
          notificationType: PUSH_NOTIFICATION_TYPE_TASK_COMPLETE,
          serverId: 'srv-2',
          session: 'deck_other_brain',
          ts: 2,
        },
        { activeServerId: 'srv-1', activeSession: 'deck_proj_brain', accessibleServerIds: ['srv-1', 'srv-2'] },
      ),
    ).toBe(true);

    // Electron pc-app notifies even when window is focused, and click focuses + dispatches deck:navigate + refresh
    Object.defineProperty(navigator, 'userAgent', {
      configurable: true,
      value: 'Mozilla/5.0 Electron/45.3.3 Chrome/134.0',
    });
    const navEvents: unknown[] = [];
    const refreshEvents: number[] = [];
    window.addEventListener('deck:navigate', (e) => navEvents.push((e as CustomEvent).detail));
    window.addEventListener(ACTIVE_TIMELINE_REFRESH_EVENT, () => refreshEvents.push(1));

    const notif = showDesktopNotification(
      {
        eventId: 'evt-electron-click',
        title: 'Srv2 · task',
        body: 'Completed',
        notificationType: PUSH_NOTIFICATION_TYPE_TASK_PAIR_DONE,
        serverId: 'srv-2',
        session: 'deck_other_brain',
        ts: 3,
      },
      { activeServerId: 'srv-1', activeSession: 'deck_proj_brain', accessibleServerIds: ['srv-1', 'srv-2'] },
    );
    expect(notif).toBeTruthy();
    notif!.onclick?.call(notif as unknown as Notification, new Event('click'));

    expect(window.focus).toHaveBeenCalledTimes(1);
    expect(navEvents).toEqual([{ serverId: 'srv-2', session: 'deck_other_brain', preferWorkspaceAggregate: true }]);
    expect(refreshEvents.length).toBeGreaterThanOrEqual(1);
    expect(notif!.close).toHaveBeenCalledTimes(1);
  });

  it('suppresses deck_sub_* notifications by default, exempts task_pair_done when opted in, and allows sub-sessions when opted in', () => {
    setLocalPushEnabledServers(['srv-1']);
    setLocalDesktopNotificationsEnabled(true);
    Object.defineProperty(document, 'visibilityState', { configurable: true, value: 'hidden' });

    // Default quiet prefs keep only waiting_input and remote_desktop enabled
    setLocalPushNotificationPreferences(DEFAULT_PUSH_NOTIFICATION_TYPES);
    expect(
      shouldShowDesktopNotification({
        eventId: 'evt-default-task-off',
        title: 'Main',
        body: 'Off by default',
        notificationType: PUSH_NOTIFICATION_TYPE_TASK_COMPLETE,
        serverId: 'srv-1',
        session: 'deck_proj_brain',
        ts: 0,
      }),
    ).toBe(false);
    expect(
      shouldShowDesktopNotification({
        eventId: 'evt-default-wait-on',
        title: 'Main',
        body: 'Question',
        notificationType: PUSH_NOTIFICATION_TYPE_WAITING_INPUT,
        serverId: 'srv-1',
        session: 'deck_proj_brain',
        ts: 0,
      }),
    ).toBe(true);

    // With task_complete/session_error/task_pair_done opted in, deck_sub_* still remains suppressed unless subsession is enabled
    setLocalPushNotificationPreferences(LEGACY_DEFAULT_PUSH_NOTIFICATION_TYPES);

    for (const notificationType of [
      PUSH_NOTIFICATION_TYPE_TASK_COMPLETE,
      PUSH_NOTIFICATION_TYPE_WAITING_INPUT,
      PUSH_NOTIFICATION_TYPE_SESSION_ERROR,
      undefined,
    ]) {
      expect(
        shouldShowDesktopNotification({
          eventId: `evt-sub-off-${String(notificationType ?? 'untyped')}`,
          title: 'Sub',
          body: 'Suppressed by default',
          notificationType,
          serverId: 'srv-1',
          session: 'deck_sub_worker1',
          ts: 1,
        }),
      ).toBe(false);
    }

    // Main sessions stay enabled by default
    expect(
      shouldShowDesktopNotification({
        eventId: 'evt-main-on',
        title: 'Main',
        body: 'Allowed',
        notificationType: PUSH_NOTIFICATION_TYPE_TASK_COMPLETE,
        serverId: 'srv-1',
        session: 'deck_proj_brain',
        ts: 2,
      }),
    ).toBe(true);

    // Task pair lifecycle notifications remain allowed even if session happens to be deck_sub_*
    expect(
      shouldShowDesktopNotification({
        eventId: 'evt-pair-on',
        title: 'Pair Done',
        body: 'Allowed',
        notificationType: PUSH_NOTIFICATION_TYPE_TASK_PAIR_DONE,
        serverId: 'srv-1',
        session: 'deck_sub_worker1',
        eventType: 'task_pair.event',
        ts: 3,
      }),
    ).toBe(true);

    // Opting into subsession enables regular deck_sub_* notifications
    setLocalPushNotificationPreferences([...LEGACY_DEFAULT_PUSH_NOTIFICATION_TYPES, PUSH_NOTIFICATION_TYPE_SUBSESSION]);
    expect(
      shouldShowDesktopNotification({
        eventId: 'evt-sub-on',
        title: 'Sub Enabled',
        body: 'Allowed',
        notificationType: PUSH_NOTIFICATION_TYPE_TASK_COMPLETE,
        serverId: 'srv-1',
        session: 'deck_sub_worker1',
        ts: 4,
      }),
    ).toBe(true);
  });

  it('always allows mandatory device_bind security notifications even when all types and servers are disabled', () => {
    setLocalPushNotificationPreferences([]);
    setLocalPushEnabledServers([]);
    expect(
      shouldShowDesktopNotification({
        eventId: 'evt-bind-sec-1',
        title: 'New Device Bound',
        body: 'MacBook bound',
        notificationType: PUSH_NOTIFICATION_TYPE_DEVICE_BIND,
        serverId: 'srv-muted',
        ts: 10,
      }),
    ).toBe(true);
  });

  it('suppresses untyped task_pair.event desktop notifications while preserving ask.question and terminal done', () => {
    setLocalPushNotificationPreferences([
      PUSH_NOTIFICATION_TYPE_TASK_COMPLETE,
      PUSH_NOTIFICATION_TYPE_WAITING_INPUT,
      PUSH_NOTIFICATION_TYPE_TASK_PAIR_DONE,
    ]);
    setLocalPushEnabledServers(['srv-1']);

    expect(
      shouldShowDesktopNotification({
        eventId: 'evt-untyped-pair',
        title: 'Brain wait',
        body: 'Should never pop',
        eventType: 'task_pair.event',
        serverId: 'srv-1',
        ts: 11,
      }),
    ).toBe(false);

    expect(
      showDesktopNotification({
        eventId: 'evt-untyped-pair-show',
        title: 'Brain wait',
        body: 'Should never pop',
        eventType: 'task_pair.event',
        serverId: 'srv-1',
        ts: 12,
      }),
    ).toBeNull();

    // Real user ask.question and terminal task_pair_done continue to notify normally
    expect(
      shouldShowDesktopNotification({
        eventId: 'evt-ask-q',
        title: 'Main · Question',
        body: 'Approve deploy?',
        notificationType: PUSH_NOTIFICATION_TYPE_WAITING_INPUT,
        eventType: 'ask.question',
        serverId: 'srv-1',
        session: 'deck_proj_brain',
        ts: 13,
      }),
    ).toBe(true);
    expect(
      shouldShowDesktopNotification({
        eventId: 'evt-pair-done-terminal',
        title: 'Task Done',
        body: 'Completed',
        notificationType: PUSH_NOTIFICATION_TYPE_TASK_PAIR_DONE,
        eventType: 'task_pair.event',
        serverId: 'srv-1',
        session: 'deck_proj_brain',
        ts: 14,
      }),
    ).toBe(true);
  });

  it('closes only the matching active ask.question desktop notification across same-session and cross-server questions', () => {
    setLocalPushEnabledServers(['srv-1', 'srv-2']);
    setLocalPushNotificationPreferences([PUSH_NOTIFICATION_TYPE_WAITING_INPUT]);

    const q1 = showDesktopNotification({
      eventId: 'evt-ask-1',
      title: 'Srv1 · Q1',
      body: 'First?',
      notificationType: PUSH_NOTIFICATION_TYPE_WAITING_INPUT,
      eventType: PUSH_DATA_TYPE_ASK_QUESTION,
      serverId: 'srv-1',
      session: 'deck_proj_brain',
      toolUseId: 'tu_1',
      ts: 100,
    });
    const q2 = showDesktopNotification({
      eventId: 'evt-ask-2',
      title: 'Srv1 · Q2',
      body: 'Second?',
      notificationType: PUSH_NOTIFICATION_TYPE_WAITING_INPUT,
      eventType: PUSH_DATA_TYPE_ASK_QUESTION,
      serverId: 'srv-1',
      session: 'deck_proj_brain',
      toolUseId: 'tu_2',
      ts: 101,
    });
    const qOtherServer = showDesktopNotification({
      eventId: 'evt-ask-other',
      title: 'Srv2 · Q1',
      body: 'Other server?',
      notificationType: PUSH_NOTIFICATION_TYPE_WAITING_INPUT,
      eventType: PUSH_DATA_TYPE_ASK_QUESTION,
      serverId: 'srv-2',
      session: 'deck_proj_brain',
      toolUseId: 'tu_1',
      ts: 102,
    });
    expect(q1).toBeTruthy();
    expect(q2).toBeTruthy();
    expect(qOtherServer).toBeTruthy();

    // Resolving srv-1 tu_1 must close ONLY q1 — never q2 or srv-2's same-session tu_1.
    expect(closeDesktopAskNotification({ serverId: 'srv-1', session: 'deck_proj_brain', toolUseId: 'tu_1' })).toBe(1);
    expect(q1!.close).toHaveBeenCalledTimes(1);
    expect(q2!.close).not.toHaveBeenCalled();
    expect(qOtherServer!.close).not.toHaveBeenCalled();

    // EventId-only match closes q2 cleanly.
    expect(closeDesktopAskNotification({ serverId: 'srv-1', session: 'deck_proj_brain', eventId: 'evt-ask-2' })).toBe(1);
    expect(q2!.close).toHaveBeenCalledTimes(1);
    expect(qOtherServer!.close).not.toHaveBeenCalled();
  });

  it('matches raw questionEventId and long toolUseId while rejecting conflicting IDs', () => {
    setLocalPushEnabledServers(['srv-1']);
    setLocalPushNotificationPreferences([PUSH_NOTIFICATION_TYPE_WAITING_INPUT]);

    const longRawEventId = `evt_raw_${'q'.repeat(180)}`;
    const longToolUseId = `toolu_${'t'.repeat(320)}`;
    const hashedTag = 'evt_0123456789abcdef0123456789abcdef';

    // 1. toolUseId-less notification with hashed delivery eventId + raw questionEventId.
    const rawOnly = showDesktopNotification({
      eventId: hashedTag,
      questionEventId: longRawEventId,
      title: 'Srv1 · Raw EventId',
      body: 'Wait?',
      notificationType: PUSH_NOTIFICATION_TYPE_WAITING_INPUT,
      eventType: PUSH_DATA_TYPE_ASK_QUESTION,
      serverId: 'srv-1',
      session: 'deck_proj_brain',
      ts: 200,
    });
    expect(rawOnly).toBeTruthy();
    // Conflict on toolUseId? No, rawOnly has no toolUseId so valid single-ID eventId match succeeds.
    expect(closeDesktopAskNotification({
      serverId: 'srv-1',
      session: 'deck_proj_brain',
      eventId: longRawEventId,
    })).toBe(1);
    expect(rawOnly!.close).toHaveBeenCalledTimes(1);

    // 2. Dual long IDs: reject conflict when same eventId has different toolUseId,
    //    reject conflict when same toolUseId has different eventId, then close on exact match.
    const dual = showDesktopNotification({
      eventId: 'evt_dual_hashed',
      questionEventId: `${longRawEventId}_dual`,
      title: 'Srv1 · Dual Long IDs',
      body: 'Approve?',
      notificationType: PUSH_NOTIFICATION_TYPE_WAITING_INPUT,
      eventType: PUSH_DATA_TYPE_ASK_QUESTION,
      serverId: 'srv-1',
      session: 'deck_proj_brain',
      toolUseId: longToolUseId,
      ts: 201,
    });
    expect(dual).toBeTruthy();
    expect(closeDesktopAskNotification({
      serverId: 'srv-1',
      session: 'deck_proj_brain',
      eventId: `${longRawEventId}_dual`,
      toolUseId: `${longToolUseId}_different`,
    })).toBe(0);
    expect(dual!.close).not.toHaveBeenCalled();

    expect(closeDesktopAskNotification({
      serverId: 'srv-1',
      session: 'deck_proj_brain',
      eventId: `${longRawEventId}_other`,
      toolUseId: longToolUseId,
    })).toBe(0);
    expect(dual!.close).not.toHaveBeenCalled();

    // Valid single-ID fallback (resolver omits eventId) still matches full 326-char toolUseId.
    expect(closeDesktopAskNotification({
      serverId: 'srv-1',
      session: 'deck_proj_brain',
      toolUseId: longToolUseId,
    })).toBe(1);
    expect(dual!.close).toHaveBeenCalledTimes(1);
  });

  it('matches overflowed questionEventIdHash cases and never lets delivery dedup eventId veto toolUseId matches', () => {
    setLocalPushEnabledServers(['srv-1']);
    setLocalPushNotificationPreferences([PUSH_NOTIFICATION_TYPE_WAITING_INPUT]);

    const maxToolUseId = `t${'u'.repeat(511)}`; // 512 chars
    const raw1200ByteEventId = '题'.repeat(400); // 1200 UTF-8 bytes
    const hashA = 'qevt_aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa';
    const hashB = 'qevt_bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb';

    // 1. 1200-byte eventId + 512-char toolUseId represented via questionEventIdHash + delivery eventId.
    const overflowDual = showDesktopNotification({
      eventId: 'evt_delivery_hash_only_1',
      questionEventIdHash: hashA,
      title: 'Srv1 · Overflow Dual',
      body: 'Approve?',
      notificationType: PUSH_NOTIFICATION_TYPE_WAITING_INPUT,
      eventType: PUSH_DATA_TYPE_ASK_QUESTION,
      serverId: 'srv-1',
      session: 'deck_proj_brain',
      toolUseId: maxToolUseId,
      ts: 300,
    });
    expect(overflowDual).toBeTruthy();
    // Conflicting hash must be rejected even when toolUseId matches.
    expect(closeDesktopAskNotification({
      serverId: 'srv-1',
      session: 'deck_proj_brain',
      toolUseId: maxToolUseId,
      questionEventIdHash: hashB,
    })).toBe(0);
    // Disjoint length class: short inline eventId without hash must be rejected against hashA.
    expect(closeDesktopAskNotification({
      serverId: 'srv-1',
      session: 'deck_proj_brain',
      toolUseId: maxToolUseId,
      eventId: 'evt-short-different',
    })).toBe(0);
    expect(overflowDual!.close).not.toHaveBeenCalled();
    // Matching hash + toolUseId closes cleanly.
    expect(closeDesktopAskNotification({
      serverId: 'srv-1',
      session: 'deck_proj_brain',
      toolUseId: maxToolUseId,
      eventId: raw1200ByteEventId,
      questionEventIdHash: hashA,
    })).toBe(1);
    expect(overflowDual!.close).toHaveBeenCalledTimes(1);

    // 2. Legacy delivered notification with no questionEventId/hash (only injected delivery eventId + valid toolUseId).
    const legacyWithDeliveryId = showDesktopNotification({
      eventId: 'evt_99999999999999999999999999999999',
      title: 'Srv1 · Legacy Delivery Id',
      body: 'Continue?',
      notificationType: PUSH_NOTIFICATION_TYPE_WAITING_INPUT,
      eventType: PUSH_DATA_TYPE_ASK_QUESTION,
      serverId: 'srv-1',
      session: 'deck_proj_brain',
      toolUseId: maxToolUseId,
      ts: 301,
    });
    expect(legacyWithDeliveryId).toBeTruthy();
    expect(closeDesktopAskNotification({
      serverId: 'srv-1',
      session: 'deck_proj_brain',
      toolUseId: maxToolUseId,
      eventId: `ask:deck_proj_brain:${maxToolUseId}`,
    })).toBe(1);
    expect(legacyWithDeliveryId!.close).toHaveBeenCalledTimes(1);

    // 3. eventId-only (no toolUseId) overflow represented solely via questionEventIdHash.
    const hashOnly = showDesktopNotification({
      eventId: 'evt_delivery_hash_only_2',
      questionEventIdHash: hashA,
      title: 'Srv1 · Hash Only',
      body: 'Confirm?',
      notificationType: PUSH_NOTIFICATION_TYPE_WAITING_INPUT,
      eventType: PUSH_DATA_TYPE_ASK_QUESTION,
      serverId: 'srv-1',
      session: 'deck_proj_brain',
      ts: 302,
    });
    expect(hashOnly).toBeTruthy();
    expect(closeDesktopAskNotification({
      serverId: 'srv-1',
      session: 'deck_proj_brain',
      questionEventIdHash: hashB,
    })).toBe(0);
    expect(closeDesktopAskNotification({
      serverId: 'srv-1',
      session: 'deck_proj_brain',
      questionEventIdHash: hashA,
    })).toBe(1);
    expect(hashOnly!.close).toHaveBeenCalledTimes(1);

    // 4. Native push matcher mirrors the exact same contract.
    expect(matchesDeliveredAskQuestionNotification(
      { data: { type: PUSH_DATA_TYPE_ASK_QUESTION, serverId: 'srv-1', session: 'deck_proj_brain', toolUseId: maxToolUseId, eventId: 'evt_injected_delivery' } },
      { serverId: 'srv-1', session: 'deck_proj_brain', toolUseId: maxToolUseId, eventId: `ask:deck_proj_brain:${maxToolUseId}` },
    )).toBe(true);
    expect(matchesDeliveredAskQuestionNotification(
      { data: { type: PUSH_DATA_TYPE_ASK_QUESTION, serverId: 'srv-1', session: 'deck_proj_brain', toolUseId: maxToolUseId, questionEventIdHash: hashA } },
      { serverId: 'srv-1', session: 'deck_proj_brain', toolUseId: maxToolUseId, questionEventIdHash: hashB },
    )).toBe(false);
    expect(matchesDeliveredAskQuestionNotification(
      { data: { type: PUSH_DATA_TYPE_ASK_QUESTION, serverId: 'srv-1', session: 'deck_proj_brain', questionEventIdHash: hashA } },
      { serverId: 'srv-1', session: 'deck_proj_brain', questionEventIdHash: hashA },
    )).toBe(true);
  });
});
