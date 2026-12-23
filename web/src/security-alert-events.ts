import type { GlobalTaskNotificationEvent } from '@shared/global-task-mode.js';
import {
  PUSH_DATA_TYPE_DEVICE_BIND,
  PUSH_NOTIFICATION_TYPE_DEVICE_BIND,
  PUSH_NOTIFICATION_TYPE_REMOTE_DESKTOP,
  shouldBypassServerPushMute,
  type PushNotificationType,
} from '@shared/push-notifications.js';
import { REMOTE_DESKTOP_AUDIT_EVENT } from '@shared/remote-desktop.js';

export const SECURITY_ALERT_EVENT = 'imcodes:security-alert' as const;

const SEEN_SECURITY_ALERT_TTL_MS = 2 * 60 * 1000;
const MAX_SEEN_SECURITY_ALERT_IDS = 500;

export interface SecurityAlertItem {
  eventId: string;
  title: string;
  body: string;
  notificationType?: PushNotificationType;
  eventType?: string;
  serverId?: string;
  session?: string;
  ts: number;
}

type SecurityAlertListener = (alert: SecurityAlertItem) => void;

const seenSecurityAlertIds = new Map<string, number>();
const listeners = new Set<SecurityAlertListener>();

function nonEmptyString(value: unknown): string | undefined {
  if (typeof value !== 'string') return undefined;
  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed : undefined;
}

/**
 * Match security alerts from both current typed payloads (`notificationType`) and
 * older servers that send only `eventType` / `data.type`.
 */
export function isSecurityAlertEvent(input: {
  notificationType?: string | null;
  eventType?: string | null;
  mandatory?: boolean | null;
}): boolean {
  if (shouldBypassServerPushMute(input.notificationType, input.mandatory)) return true;
  const eventType = input.eventType;
  return eventType === REMOTE_DESKTOP_AUDIT_EVENT.AUTO_UNLOCK_SUCCEEDED
    || eventType === PUSH_DATA_TYPE_DEVICE_BIND
    || eventType === PUSH_NOTIFICATION_TYPE_REMOTE_DESKTOP
    || eventType === PUSH_NOTIFICATION_TYPE_DEVICE_BIND;
}

function pruneSeenAlerts(now: number): void {
  for (const [id, at] of seenSecurityAlertIds) {
    if (now - at > SEEN_SECURITY_ALERT_TTL_MS) {
      seenSecurityAlertIds.delete(id);
    }
  }
  while (seenSecurityAlertIds.size > MAX_SEEN_SECURITY_ALERT_IDS) {
    const oldest = seenSecurityAlertIds.keys().next().value;
    if (oldest === undefined) break;
    seenSecurityAlertIds.delete(oldest);
  }
}

export function subscribeSecurityAlerts(listener: SecurityAlertListener): () => void {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

/**
 * Emit a deduplicated in-app security alert regardless of OS Notification permission
 * or active-tab focus state.
 */
export function emitSecurityAlert(alert: SecurityAlertItem): boolean {
  const eventId = nonEmptyString(alert.eventId);
  const title = nonEmptyString(alert.title);
  const body = typeof alert.body === 'string' ? alert.body.trim() : '';
  if (!eventId || (!title && !body)) return false;

  const now = Date.now();
  pruneSeenAlerts(now);
  if (seenSecurityAlertIds.has(eventId)) return false;
  seenSecurityAlertIds.set(eventId, now);

  const normalized: SecurityAlertItem = {
    eventId,
    title: title ?? body,
    body: title ? body : '',
    ...(alert.notificationType ? { notificationType: alert.notificationType } : {}),
    ...(alert.eventType ? { eventType: alert.eventType } : {}),
    ...(alert.serverId ? { serverId: alert.serverId } : {}),
    ...(alert.session ? { session: alert.session } : {}),
    ts: Number.isFinite(alert.ts) ? alert.ts : now,
  };

  for (const listener of [...listeners]) {
    try {
      listener(normalized);
    } catch {
      // isolate listener errors
    }
  }
  try {
    if (typeof window !== 'undefined' && typeof window.dispatchEvent === 'function') {
      window.dispatchEvent(new CustomEvent(SECURITY_ALERT_EVENT, { detail: normalized }));
    }
  } catch {
    // ignore dispatch errors in non-DOM environments
  }
  return true;
}

export function emitSecurityAlertFromPushNotification(event: GlobalTaskNotificationEvent): boolean {
  if (!isSecurityAlertEvent({
    notificationType: event.notificationType,
    eventType: event.eventType,
  })) {
    return false;
  }
  return emitSecurityAlert({
    eventId: event.eventId,
    title: event.title,
    body: event.body,
    notificationType: event.notificationType,
    eventType: event.eventType,
    serverId: event.serverId,
    session: event.session,
    ts: event.ts,
  });
}

export function emitSecurityAlertFromNativePush(notification: unknown): boolean {
  if (!notification || typeof notification !== 'object') return false;
  const record = notification as {
    id?: unknown;
    title?: unknown;
    body?: unknown;
    data?: unknown;
  };
  const data = record.data && typeof record.data === 'object'
    ? (record.data as Record<string, unknown>)
    : undefined;
  const notificationType = nonEmptyString(data?.notificationType);
  const eventType = nonEmptyString(data?.type);
  const mandatory = data?.mandatory === true || data?.mandatory === '1' || data?.mandatory === 'true';

  if (!isSecurityAlertEvent({ notificationType, eventType, mandatory })) {
    return false;
  }

  const title = nonEmptyString(record.title) ?? nonEmptyString(data?.title) ?? '';
  const body = nonEmptyString(record.body) ?? nonEmptyString(data?.body) ?? '';
  const serverId = nonEmptyString(data?.serverId);
  const session = nonEmptyString(data?.session);
  const rawTs = typeof data?.ts === 'string' || typeof data?.ts === 'number' ? Number(data.ts) : NaN;
  const ts = Number.isFinite(rawTs) ? rawTs : Date.now();
  const explicitEventId = nonEmptyString(data?.eventId)
    ?? nonEmptyString(data?.dedupeKey)
    ?? nonEmptyString(record.id);
  const eventId = explicitEventId
    ?? `${eventType ?? notificationType ?? 'security'}:${serverId ?? ''}:${data?.ts ?? ''}:${title}:${body}`;

  const typedNotificationType: PushNotificationType | undefined =
    notificationType === PUSH_NOTIFICATION_TYPE_REMOTE_DESKTOP
    || notificationType === PUSH_NOTIFICATION_TYPE_DEVICE_BIND
      ? notificationType
      : (eventType === PUSH_DATA_TYPE_DEVICE_BIND || eventType === PUSH_NOTIFICATION_TYPE_DEVICE_BIND
          ? PUSH_NOTIFICATION_TYPE_DEVICE_BIND
          : (eventType === REMOTE_DESKTOP_AUDIT_EVENT.AUTO_UNLOCK_SUCCEEDED
              || eventType === PUSH_NOTIFICATION_TYPE_REMOTE_DESKTOP
              ? PUSH_NOTIFICATION_TYPE_REMOTE_DESKTOP
              : undefined));

  return emitSecurityAlert({
    eventId,
    title,
    body,
    notificationType: typedNotificationType,
    eventType,
    serverId,
    session,
    ts,
  });
}

export function resetSecurityAlertsForTests(): void {
  seenSecurityAlertIds.clear();
  listeners.clear();
}
