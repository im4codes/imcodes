import { randomUUID } from 'node:crypto';
import type { Database } from '../db/client.js';
import type { Env } from '../env.js';
import type { PushPayload } from '../routes/push.js';
import {
  PUSH_DATA_TYPE_DEVICE_BIND,
  PUSH_NOTIFICATION_TYPE_DEVICE_BIND,
} from '../../../shared/push-notifications.js';
import logger from '../util/logger.js';

export type DeviceBindSource = 'daemon_bind' | 'daemon_rebind' | 'daemon_confirm' | 'controlled_node';

export interface DeviceBindNotificationEvent {
  userId: string;
  serverId: string;
  deviceName: string;
  source: DeviceBindSource;
  keyId?: string | null;
  clientIp?: string | null;
}

export const DEFAULT_DEVICE_BIND_NOTIFICATION_TIMEOUT_MS = 15_000;

export interface DeviceBindNotifierDeps {
  dispatchPush?: (payload: PushPayload, db: Database, env: Env) => Promise<void>;
  timeoutMs?: number;
}

const NAME_MAX = 64;

function bounded(value: string | null | undefined): string | undefined {
  const trimmed = value?.trim();
  if (!trimmed) return undefined;
  return trimmed.length > NAME_MAX ? `${trimmed.slice(0, NAME_MAX - 1)}…` : trimmed;
}

function titleForSource(source: DeviceBindSource): string {
  switch (source) {
    case 'daemon_rebind':
      return '🚨 [安全提醒] 守护进程已重新绑定';
    case 'controlled_node':
      return '🚨 [安全提醒] 新受控节点已接入';
    case 'daemon_confirm':
    case 'daemon_bind':
    default:
      return '🚨 [安全提醒] 新设备已绑定到您的账号';
  }
}

function sourceSummary(source: DeviceBindSource): string {
  switch (source) {
    case 'daemon_rebind':
      return '绑定 Key 重绑守护进程';
    case 'daemon_confirm':
      return '绑定码确认新守护进程';
    case 'controlled_node':
      return '新受控节点首次注册接入';
    case 'daemon_bind':
    default:
      return '绑定 Key 接入新守护进程';
  }
}

/**
 * Send a mandatory, un-mutable security push notification to all devices of the
 * account whenever a new daemon or controlled node binds to it. Never throws or
 * blocks binding on notification failure.
 */
export async function notifyDeviceBind(
  db: Database,
  env: Env,
  event: DeviceBindNotificationEvent,
  deps: DeviceBindNotifierDeps = {},
): Promise<boolean> {
  try {
    if (!event.userId || !event.serverId) return false;
    const device = bounded(event.deviceName) ?? '未命名设备';
    let keyLabel: string | undefined;
    if (event.keyId) {
      const keyRow = await db.queryOne<{ label: string | null }>(
        'SELECT label FROM api_keys WHERE id = $1 AND user_id = $2',
        [event.keyId, event.userId],
      ).catch(() => null);
      keyLabel = bounded(keyRow?.label);
    }
    const cleanIp = event.clientIp && event.clientIp !== 'unknown' ? bounded(event.clientIp) : undefined;
    const sourceParts = [sourceSummary(event.source)];
    if (keyLabel) sourceParts.push(`Key: ${keyLabel}`);
    if (cleanIp) sourceParts.push(`IP: ${cleanIp}`);

    const dispatch = deps.dispatchPush
      ?? (await import('../routes/push.js')).dispatchPush as (payload: PushPayload, db: Database, env: Env) => Promise<void>;
    const timeoutMs = deps.timeoutMs ?? DEFAULT_DEVICE_BIND_NOTIFICATION_TIMEOUT_MS;
    const eventId = `device_bind_${randomUUID()}`;
    const payload: PushPayload = {
      userId: event.userId,
      serverId: event.serverId,
      eventId,
      type: PUSH_NOTIFICATION_TYPE_DEVICE_BIND,
      mandatory: true,
      title: titleForSource(event.source),
      body: `设备「${device}」(${sourceParts.join(' · ')})。如非本人操作，请立即在控制台移除该设备并吊销绑定 Key。`,
      data: {
        type: PUSH_DATA_TYPE_DEVICE_BIND,
        serverId: event.serverId,
        deviceName: device,
        source: event.source,
        eventId,
        ...(keyLabel ? { keyLabel } : {}),
      },
    };
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      await Promise.race([
        dispatch(payload, db, env),
        new Promise<never>((_, reject) => {
          timer = setTimeout(() => reject(new Error(`device bind notification timed out after ${timeoutMs}ms`)), timeoutMs);
        }),
      ]);
    } finally {
      if (timer !== undefined) clearTimeout(timer);
    }
    return true;
  } catch (error) {
    logger.warn({
      userId: event.userId,
      serverId: event.serverId,
      source: event.source,
      error: error instanceof Error ? error.message : String(error),
    }, 'device bind security notification failed');
    return false;
  }
}

/**
 * Trigger device-bind security push notification asynchronously in the background
 * so committed bind/enroll HTTP responses return without waiting on push providers.
 */
export function scheduleDeviceBindNotification(
  db: Database,
  env: Env,
  event: DeviceBindNotificationEvent,
  deps: DeviceBindNotifierDeps = {},
): void {
  void notifyDeviceBind(db, env, event, deps);
}
