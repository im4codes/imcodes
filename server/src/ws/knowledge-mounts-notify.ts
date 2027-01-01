/**
 * Cross-pod PG LISTEN/NOTIFY + local WS broadcast for `knowledge_mounts.updated`.
 */

import type pg from 'pg';
import type { Env } from '../env.js';
import {
  KNOWLEDGE_MOUNT_NOTIFY_CHANNEL,
  KNOWLEDGE_MOUNT_WS_MSG,
  isKnowledgeMountNotifyAction,
  isKnowledgeMountScopeType,
  type KnowledgeMountNotifyPayload,
} from '../../../shared/knowledge-mounts.js';
import logger from '../util/logger.js';
import { getPodIdentity } from '../util/pod-identity.js';
import { WsBridge } from './bridge.js';

const LISTEN_RECONNECT_INITIAL_MS = 1_000;
const LISTEN_RECONNECT_MAX_MS = 30_000;

export function parseKnowledgeMountNotifyPayload(
  rawPayload: string | undefined,
): KnowledgeMountNotifyPayload | null {
  if (!rawPayload) return null;
  let parsed: unknown;
  try {
    parsed = JSON.parse(rawPayload);
  } catch {
    return null;
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return null;
  const record = parsed as Record<string, unknown>;
  const userId = typeof record.userId === 'string' ? record.userId.trim() : '';
  const scopeType = record.scopeType;
  const scopeId = typeof record.scopeId === 'string' ? record.scopeId.trim() : '';
  const action = record.action;
  if (!userId || !isKnowledgeMountScopeType(scopeType) || !isKnowledgeMountNotifyAction(action)) {
    return null;
  }
  const originPodId = typeof record.originPodId === 'string' && record.originPodId.trim()
    ? record.originPodId.trim()
    : undefined;
  return {
    userId,
    scopeType,
    scopeId,
    action,
    ...(originPodId ? { originPodId } : {}),
  };
}

export async function emitKnowledgeMountNotify(
  db: { execute: (sql: string, params?: unknown[]) => Promise<unknown> },
  payload: KnowledgeMountNotifyPayload,
): Promise<void> {
  await db.execute('SELECT pg_notify($1, $2)', [
    KNOWLEDGE_MOUNT_NOTIFY_CHANNEL,
    JSON.stringify({
      ...payload,
      originPodId: payload.originPodId ?? getPodIdentity(),
    }),
  ]);
}

export function broadcastKnowledgeMountLocal(
  userId: string,
  payload: Omit<KnowledgeMountNotifyPayload, 'originPodId'>,
  broadcastFn?: (targetUserId: string, msg: Record<string, unknown>) => number,
): number {
  const msg: Record<string, unknown> = {
    type: KNOWLEDGE_MOUNT_WS_MSG,
    scopeType: payload.scopeType,
    scopeId: payload.scopeId,
    action: payload.action,
  };
  if (broadcastFn) return broadcastFn(userId, msg);
  const res = WsBridge.broadcastImportantMemoryChanged(userId, JSON.stringify(msg));
  return res.daemons + res.browsers;
}

export function handleKnowledgeMountNotifyPayload(
  rawPayload: string | undefined,
  currentPodId: string = getPodIdentity(),
): number {
  const payload = parseKnowledgeMountNotifyPayload(rawPayload);
  if (!payload) return 0;
  if (payload.originPodId && payload.originPodId === currentPodId) {
    return 0;
  }
  const hasBrowsers = WsBridge.hasOpenSessionIdentityOwnerBrowsers(payload.userId);
  const hasDaemons = WsBridge.hasOnlineUserIdentityDaemon(payload.userId);
  if (!hasBrowsers && !hasDaemons) return 0;
  return broadcastKnowledgeMountLocal(payload.userId, payload);
}

export function startKnowledgeMountsNotifyListener(env: Env): () => void {
  const connectionString = env.DATABASE_URL?.trim();
  if (!connectionString) return () => {};
  let stopped = false;
  let client: pg.Client | null = null;
  let reconnectTimer: ReturnType<typeof setTimeout> | null = null;
  let reconnectDelayMs = LISTEN_RECONNECT_INITIAL_MS;
  let listenerGeneration = 0;

  const scheduleReconnect = () => {
    if (stopped || reconnectTimer) return;
    const delay = reconnectDelayMs;
    reconnectDelayMs = Math.min(reconnectDelayMs * 2, LISTEN_RECONNECT_MAX_MS);
    reconnectTimer = setTimeout(() => {
      reconnectTimer = null;
      void connect();
    }, delay);
    reconnectTimer.unref?.();
  };

  const detach = (target: pg.Client | null) => {
    if (!target) return;
    if (client === target) client = null;
    try {
      target.removeAllListeners();
      void target.end().catch(() => {});
    } catch {
      // Ignore cleanup failures during shutdown/reconnect.
    }
  };

  const connect = async () => {
    if (stopped) return;
    const gen = ++listenerGeneration;
    let nextClient: pg.Client | null = null;
    try {
      const { Client } = await import('pg');
      nextClient = new Client({ connectionString });
      await nextClient.connect();
      if (stopped || gen !== listenerGeneration) {
        detach(nextClient);
        return;
      }
      client = nextClient;
      reconnectDelayMs = LISTEN_RECONNECT_INITIAL_MS;
      nextClient.on('notification', (msg) => {
        if (msg.channel !== KNOWLEDGE_MOUNT_NOTIFY_CHANNEL) return;
        try {
          handleKnowledgeMountNotifyPayload(msg.payload);
        } catch (err) {
          logger.warn({ err }, 'knowledge_mounts notify dispatch failed');
        }
      });
      nextClient.on('error', () => {
        detach(nextClient);
        scheduleReconnect();
      });
      nextClient.on('end', () => {
        if (client === nextClient) {
          client = null;
          scheduleReconnect();
        }
      });
      await nextClient.query(`LISTEN ${KNOWLEDGE_MOUNT_NOTIFY_CHANNEL}`);
    } catch (err) {
      logger.warn({ err }, 'knowledge_mounts notify listener connect failed');
      detach(nextClient);
      scheduleReconnect();
    }
  };

  void connect();
  return () => {
    stopped = true;
    listenerGeneration += 1;
    if (reconnectTimer) {
      clearTimeout(reconnectTimer);
      reconnectTimer = null;
    }
    detach(client);
  };
}
