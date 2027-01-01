import type pg from 'pg';
import type { Env } from '../env.js';
import {
  IMPORTANT_MEMORY_NOTIFY_CHANNEL,
  IMPORTANT_MEMORY_WS_MSG,
  isImportantMemoryScopeType,
  type ImportantMemoryNotifyPayload,
} from '../../../shared/important-memory.js';
import logger from '../util/logger.js';
import { getPodIdentity } from '../util/pod-identity.js';
import { WsBridge } from './bridge.js';

const LISTEN_RECONNECT_INITIAL_MS = 1_000;
const LISTEN_RECONNECT_MAX_MS = 30_000;

export function parseImportantMemoryNotifyPayload(rawPayload: string | undefined): ImportantMemoryNotifyPayload | null {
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
  if (!userId || !isImportantMemoryScopeType(scopeType)) return null;
  if (
    action !== 'save'
    && action !== 'update'
    && action !== 'delete'
    && action !== 'restore'
    && action !== 'import'
    && action !== 'compact'
    && action !== 'revert'
    && action !== 'conflict_resolve'
  ) {
    return null;
  }
  const originPodId = typeof record.originPodId === 'string' && record.originPodId.trim()
    ? record.originPodId.trim()
    : undefined;
  const revision = typeof record.revision === 'number' && Number.isFinite(record.revision)
    ? Math.trunc(record.revision)
    : undefined;
  const silentCompaction = record.silentCompaction === true ? true : undefined;
  const compactionRunId = typeof record.compactionRunId === 'string' && record.compactionRunId.trim()
    ? record.compactionRunId.trim()
    : undefined;
  const affectedIds = Array.isArray(record.affectedIds)
    ? record.affectedIds.filter((id): id is string => typeof id === 'string' && id.trim().length > 0).map((id) => id.trim())
    : undefined;
  const afterIds = Array.isArray(record.afterIds)
    ? record.afterIds.filter((id): id is string => typeof id === 'string' && id.trim().length > 0).map((id) => id.trim())
    : undefined;
  return {
    userId,
    scopeType,
    scopeId,
    action,
    ...(revision !== undefined ? { revision } : {}),
    ...(originPodId ? { originPodId } : {}),
    ...(silentCompaction ? { silentCompaction } : {}),
    ...(compactionRunId ? { compactionRunId } : {}),
    ...(affectedIds && affectedIds.length > 0 ? { affectedIds } : {}),
    ...(afterIds && afterIds.length > 0 ? { afterIds } : {}),
  };
}

export async function emitImportantMemoryNotify(
  db: { execute: (sql: string, params?: unknown[]) => Promise<unknown> },
  payload: ImportantMemoryNotifyPayload,
): Promise<void> {
  // Never stuff large affectedIds/afterIds arrays into pg_notify (8000B hard cap);
  // keep the cross-pod notification strictly compact with compactionRunId reference.
  const { affectedIds: _a, afterIds: _b, ...compact } = payload;
  await db.execute('SELECT pg_notify($1, $2)', [
    IMPORTANT_MEMORY_NOTIFY_CHANNEL,
    JSON.stringify({
      ...compact,
      originPodId: compact.originPodId ?? getPodIdentity(),
    }),
  ]);
}

export function broadcastImportantMemoryLocal(
  userId: string,
  payload: Omit<ImportantMemoryNotifyPayload, 'originPodId'>,
  broadcastFn?: (targetUserId: string, msg: Record<string, unknown>) => number,
): number {
  const msg: Record<string, unknown> = {
    type: IMPORTANT_MEMORY_WS_MSG,
    scopeType: payload.scopeType,
    scopeId: payload.scopeId,
    action: payload.action,
    ...(payload.revision !== undefined ? { revision: payload.revision } : {}),
    ...(payload.silentCompaction === true ? { silentCompaction: true } : {}),
    ...(payload.compactionRunId ? { compactionRunId: payload.compactionRunId } : {}),
    ...(payload.affectedIds && payload.affectedIds.length > 0 ? { affectedIds: payload.affectedIds } : {}),
    ...(payload.afterIds && payload.afterIds.length > 0 ? { afterIds: payload.afterIds } : {}),
  };
  if (broadcastFn) return broadcastFn(userId, msg);
  const res = WsBridge.broadcastImportantMemoryChanged(userId, JSON.stringify(msg));
  return res.daemons + res.browsers;
}

export function handleImportantMemoryNotifyPayload(
  rawPayload: string | undefined,
  currentPodId: string = getPodIdentity(),
  options?: {
    hasOpenBrowsers?: (userId: string) => boolean;
    hasOnlineDaemons?: (userId: string) => boolean;
    broadcast?: (userId: string, msg: Record<string, unknown>) => number;
  },
): number {
  const payload = parseImportantMemoryNotifyPayload(rawPayload);
  if (!payload) return 0;
  if (payload.originPodId && payload.originPodId === currentPodId) {
    return 0;
  }
  const hasBrowsers = options?.hasOpenBrowsers
    ? options.hasOpenBrowsers(payload.userId)
    : WsBridge.hasOpenSessionIdentityOwnerBrowsers(payload.userId);
  const hasDaemons = options?.hasOnlineDaemons
    ? options.hasOnlineDaemons(payload.userId)
    : WsBridge.hasOnlineUserIdentityDaemon(payload.userId);
  if (!hasBrowsers && !hasDaemons) return 0;
  return broadcastImportantMemoryLocal(payload.userId, payload, options?.broadcast);
}

export function startImportantMemoriesNotifyListener(env: Env): () => void {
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
        if (msg.channel !== IMPORTANT_MEMORY_NOTIFY_CHANNEL) return;
        try {
          handleImportantMemoryNotifyPayload(msg.payload);
        } catch (err) {
          logger.warn({ err }, 'important_memories notify dispatch failed');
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
      await nextClient.query(`LISTEN ${IMPORTANT_MEMORY_NOTIFY_CHANNEL}`);
    } catch (err) {
      logger.warn({ err }, 'important_memories notify listener connect failed');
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
