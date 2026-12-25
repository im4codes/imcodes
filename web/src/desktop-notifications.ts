import { matchesAskQuestionIdentity } from '@shared/ask-answer.js';
import type { GlobalTaskNotificationEvent } from '@shared/global-task-mode.js';
import {
  PUSH_DATA_TYPE_ASK_QUESTION,
  isPushEnabledForServer,
  isPushTypeAllowedForPayload,
  shouldBypassServerPushMute,
} from '@shared/push-notifications.js';
import { TASK_PAIR_TIMELINE_EVENT } from '@shared/task-pair.js';
import { ACTIVE_TIMELINE_REFRESH_EVENT } from './hooks/useTimeline.js';
import { isNative } from './native.js';
import {
  getLocalPushEnabledServers,
  getLocalPushNotificationPreferences,
} from './push-notifications.js';

export const DESKTOP_NOTIFICATIONS_ENABLED_KEY = 'imcodes.desktop_notifications_enabled';
export const DESKTOP_NOTIFICATION_PREFS_CHANGED_EVENT = 'imcodes:desktop-notification-prefs-changed';

const SEEN_NOTIFICATION_TTL_MS = 2 * 60 * 1000;
const MAX_SEEN_NOTIFICATION_IDS = 500;
const ACTIVE_ASK_NOTIFICATION_TTL_MS = 30 * 60 * 1000;
const MAX_ACTIVE_ASK_NOTIFICATIONS = 200;

export type DesktopNotificationPermission = NotificationPermission | 'unsupported';

export interface DesktopNotificationContext {
  activeServerId?: string | null;
  activeSession?: string | null;
  accessibleServerIds?: readonly string[];
}

interface TrackedDesktopAskNotification {
  notification: Notification;
  serverId: string;
  session: string;
  toolUseId?: string;
  questionEventId?: string;
  questionEventIdHash?: string;
  eventId?: string;
  createdAt: number;
}

const seenNotificationIds = new Map<string, number>();
const activeAskNotifications = new Map<string, TrackedDesktopAskNotification>();
const enabledListeners = new Set<(enabled: boolean) => void>();

export function isElectronPcApp(): boolean {
  return typeof navigator !== 'undefined' && /\bElectron\//i.test(navigator.userAgent ?? '');
}

export function isDesktopNotificationSupported(): boolean {
  return !isNative() && typeof Notification !== 'undefined';
}

export function getDesktopNotificationPermission(): DesktopNotificationPermission {
  if (!isDesktopNotificationSupported()) return 'unsupported';
  return Notification.permission;
}

export function getLocalDesktopNotificationsEnabled(): boolean {
  try {
    if (typeof localStorage === 'undefined') return true;
    return localStorage.getItem(DESKTOP_NOTIFICATIONS_ENABLED_KEY) !== '0';
  } catch {
    return true;
  }
}

function emitDesktopPrefsChanged(): void {
  const enabled = getLocalDesktopNotificationsEnabled();
  for (const listener of [...enabledListeners]) {
    try {
      listener(enabled);
    } catch {
      // isolate subscriber errors
    }
  }
  try {
    if (typeof window !== 'undefined') {
      window.dispatchEvent(new CustomEvent(DESKTOP_NOTIFICATION_PREFS_CHANGED_EVENT));
    }
  } catch {
    // ignore
  }
}

export function setLocalDesktopNotificationsEnabled(enabled: boolean): void {
  try {
    if (typeof localStorage !== 'undefined') {
      localStorage.setItem(DESKTOP_NOTIFICATIONS_ENABLED_KEY, enabled ? '1' : '0');
    }
  } catch {
    // ignore
  }
  emitDesktopPrefsChanged();
}

export function subscribeDesktopNotificationsEnabled(listener: (enabled: boolean) => void): () => void {
  enabledListeners.add(listener);
  return () => {
    enabledListeners.delete(listener);
  };
}

export function canReceiveDesktopNotifications(): boolean {
  return (
    isDesktopNotificationSupported()
    && Notification.permission === 'granted'
    && getLocalDesktopNotificationsEnabled()
  );
}

export async function requestDesktopNotificationPermission(): Promise<DesktopNotificationPermission> {
  if (!isDesktopNotificationSupported()) return 'unsupported';
  if (typeof Notification.requestPermission !== 'function') {
    return Notification.permission;
  }
  const permission = await Notification.requestPermission();
  if (permission === 'granted') {
    setLocalDesktopNotificationsEnabled(true);
  } else {
    emitDesktopPrefsChanged();
  }
  return permission;
}

function pruneSeenNotifications(now: number): void {
  for (const [id, at] of seenNotificationIds) {
    if (now - at > SEEN_NOTIFICATION_TTL_MS) {
      seenNotificationIds.delete(id);
    }
  }
  while (seenNotificationIds.size > MAX_SEEN_NOTIFICATION_IDS) {
    const oldest = seenNotificationIds.keys().next().value;
    if (oldest === undefined) break;
    seenNotificationIds.delete(oldest);
  }
}

export function handleDesktopNotificationClick(event: Pick<GlobalTaskNotificationEvent, 'serverId' | 'session'>): void {
  try {
    window.focus?.();
  } catch {
    // ignore focus errors
  }
  if (event.serverId || event.session) {
    try {
      window.dispatchEvent(new CustomEvent('deck:navigate', {
        detail: {
          ...(event.serverId ? { serverId: event.serverId } : {}),
          ...(event.session ? { session: event.session } : {}),
          preferWorkspaceAggregate: true,
        },
      }));
    } catch {
      // ignore
    }
  }
  const fireRefresh = (): void => {
    try { window.dispatchEvent(new CustomEvent(ACTIVE_TIMELINE_REFRESH_EVENT)); } catch { /* ignore */ }
  };
  fireRefresh();
  if (typeof requestAnimationFrame === 'function') {
    requestAnimationFrame(() => requestAnimationFrame(fireRefresh));
  }
}

export function shouldShowDesktopNotification(
  event: GlobalTaskNotificationEvent,
  context: DesktopNotificationContext = {},
): boolean {
  if (!canReceiveDesktopNotifications()) return false;
  if (!event.eventId || !event.title) return false;
  // Never surface untyped task-pair lifecycle / Brain-decision notifications.
  if (event.eventType === TASK_PAIR_TIMELINE_EVENT && !event.notificationType) {
    return false;
  }

  const allowedTypes = getLocalPushNotificationPreferences();
  if (!isPushTypeAllowedForPayload(allowedTypes, {
    type: event.notificationType,
    session: event.session,
    eventType: event.eventType,
  })) {
    return false;
  }

  if (event.serverId && !shouldBypassServerPushMute(event.notificationType)) {
    const enabledServers = getLocalPushEnabledServers();
    const accessible = context.accessibleServerIds ?? (context.activeServerId ? [context.activeServerId] : []);
    if (!isPushEnabledForServer(enabledServers, event.serverId, accessible)) {
      return false;
    }
  }

  if (shouldBypassServerPushMute(event.notificationType) || isElectronPcApp()) {
    return true;
  }

  const isVisible = typeof document === 'undefined' || document.visibilityState !== 'hidden';
  const hasFocus = typeof document !== 'undefined' && typeof document.hasFocus === 'function' ? document.hasFocus() : false;
  const sameServer = !event.serverId || event.serverId === context.activeServerId;
  const sameSession = Boolean(event.session && context.activeSession && event.session === context.activeSession);
  if (isVisible && hasFocus && sameServer && sameSession) {
    return false;
  }
  return true;
}

function pruneActiveAskNotifications(now: number): void {
  for (const [key, entry] of activeAskNotifications) {
    if (now - entry.createdAt > ACTIVE_ASK_NOTIFICATION_TTL_MS) {
      activeAskNotifications.delete(key);
    }
  }
  while (activeAskNotifications.size > MAX_ACTIVE_ASK_NOTIFICATIONS) {
    const oldest = activeAskNotifications.keys().next().value;
    if (oldest === undefined) break;
    activeAskNotifications.delete(oldest);
  }
}

export function closeDesktopAskNotification(target: {
  serverId?: string | null;
  session?: string | null;
  toolUseId?: string | null;
  eventId?: string | null;
  questionEventIdHash?: string | null;
}): number {
  const serverId = typeof target.serverId === 'string' ? target.serverId.trim() : '';
  const session = typeof target.session === 'string' ? target.session.trim() : '';
  const toolUseId = typeof target.toolUseId === 'string' ? target.toolUseId.trim() : '';
  const eventId = typeof target.eventId === 'string' ? target.eventId.trim() : '';
  const questionEventIdHash = typeof target.questionEventIdHash === 'string' ? target.questionEventIdHash.trim() : '';
  if (!serverId || !session || (!toolUseId && !eventId && !questionEventIdHash)) return 0;

  pruneActiveAskNotifications(Date.now());
  let closed = 0;
  for (const [key, entry] of [...activeAskNotifications.entries()]) {
    if (entry.serverId !== serverId || entry.session !== session) continue;
    const hasExplicitQuestionEventId = Boolean(entry.questionEventId || entry.questionEventIdHash);
    // Never pass delivery dedup `entry.eventId` into conflict matching when an explicit
    // question identity or valid `toolUseId` is available.
    const candidate = hasExplicitQuestionEventId
      ? {
          toolUseId: entry.toolUseId,
          eventId: entry.questionEventId,
          questionEventIdHash: entry.questionEventIdHash,
        }
      : (entry.toolUseId && toolUseId)
        ? { toolUseId: entry.toolUseId }
        : { toolUseId: entry.toolUseId, eventId: entry.eventId };
    if (!matchesAskQuestionIdentity(
      candidate,
      { toolUseId, eventId, questionEventIdHash },
    )) continue;
    activeAskNotifications.delete(key);
    closed += 1;
    try { entry.notification.close?.(); } catch { /* ignore */ }
  }
  return closed;
}

export function showDesktopNotification(
  event: GlobalTaskNotificationEvent,
  context: DesktopNotificationContext = {},
): Notification | null {
  if (!shouldShowDesktopNotification(event, context)) return null;

  const now = Date.now();
  pruneSeenNotifications(now);
  pruneActiveAskNotifications(now);
  if (seenNotificationIds.has(event.eventId)) return null;
  seenNotificationIds.set(event.eventId, now);

  try {
    const notification = new Notification(event.title, {
      body: event.body,
      tag: event.eventId,
    });
    const isAskNotification = event.eventType === PUSH_DATA_TYPE_ASK_QUESTION;
    const trackServerId = typeof event.serverId === 'string' ? event.serverId.trim() : '';
    const trackSession = typeof event.session === 'string' ? event.session.trim() : '';
    const trackToolUseId = typeof event.toolUseId === 'string' && event.toolUseId.trim()
      ? event.toolUseId.trim()
      : undefined;
    const trackQuestionEventId = typeof event.questionEventId === 'string' && event.questionEventId.trim()
      ? event.questionEventId.trim()
      : undefined;
    const trackQuestionEventIdHash = typeof event.questionEventIdHash === 'string' && event.questionEventIdHash.trim()
      ? event.questionEventIdHash.trim()
      : undefined;
    const trackEventId = typeof event.eventId === 'string' && event.eventId.trim()
      ? event.eventId.trim()
      : undefined;
    const trackKey = isAskNotification && trackServerId && trackSession && (trackToolUseId || trackQuestionEventId || trackQuestionEventIdHash || trackEventId)
      ? event.eventId
      : null;
    if (trackKey) {
      activeAskNotifications.set(trackKey, {
        notification,
        serverId: trackServerId,
        session: trackSession,
        ...(trackToolUseId ? { toolUseId: trackToolUseId } : {}),
        ...(trackQuestionEventId ? { questionEventId: trackQuestionEventId } : {}),
        ...(trackQuestionEventIdHash ? { questionEventIdHash: trackQuestionEventIdHash } : {}),
        ...(trackEventId ? { eventId: trackEventId } : {}),
        createdAt: now,
      });
      const prevOnClose = notification.onclose;
      notification.onclose = function onClose(ev: Event) {
        activeAskNotifications.delete(trackKey);
        if (typeof prevOnClose === 'function') {
          prevOnClose.call(this, ev);
        }
      };
    }
    notification.onclick = () => {
      if (trackKey) activeAskNotifications.delete(trackKey);
      handleDesktopNotificationClick(event);
      try { notification.close?.(); } catch { /* ignore */ }
    };
    return notification;
  } catch {
    return null;
  }
}

export function resetDesktopNotificationsForTests(): void {
  seenNotificationIds.clear();
  activeAskNotifications.clear();
  enabledListeners.clear();
}
