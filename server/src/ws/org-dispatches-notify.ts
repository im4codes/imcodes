import type pg from 'pg';
import type { Database } from '../db/client.js';
import type { Env } from '../env.js';
import { getOrgDispatchByKey } from '../db/org-dispatches-queries.js';
import {
  ORG_DISPATCH_NOTIFY_CHANNEL,
  ORG_DISPATCH_WS_MSG,
  type OrgDispatchNotifyPayload,
  type OrgDispatchRecord,
} from '../../../shared/org-dispatches.js';
import logger from '../util/logger.js';
import { getPodIdentity } from '../util/pod-identity.js';
import { WsBridge } from './bridge.js';

const LISTEN_RECONNECT_INITIAL_MS = 1_000;
const LISTEN_RECONNECT_MAX_MS = 30_000;

export function parseOrgDispatchNotifyPayload(rawPayload: string | undefined): OrgDispatchNotifyPayload | null {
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
  const dispatchId = typeof record.dispatchId === 'string' ? record.dispatchId.trim() : '';
  const targetUnitId = typeof record.targetUnitId === 'string' ? record.targetUnitId.trim() : '';
  const originPodId = typeof record.originPodId === 'string' && record.originPodId.trim()
    ? record.originPodId.trim()
    : undefined;
  if (!userId || !dispatchId || !targetUnitId) return null;
  return {
    userId,
    dispatchId,
    targetUnitId,
    ...(originPodId ? { originPodId } : {}),
  };
}

export async function emitOrgDispatchNotify(
  db: Pick<Database, 'execute'>,
  payload: OrgDispatchNotifyPayload,
): Promise<void> {
  await db.execute('SELECT pg_notify($1, $2)', [
    ORG_DISPATCH_NOTIFY_CHANNEL,
    JSON.stringify({
      ...payload,
      originPodId: payload.originPodId ?? getPodIdentity(),
    }),
  ]);
}

export function broadcastOrgDispatchLocal(
  userId: string,
  dispatch: OrgDispatchRecord,
  broadcastFn: (targetUserId: string, payload: Record<string, unknown>) => number = (id, msg) => WsBridge.broadcastToUserBrowsers(id, msg),
): number {
  return broadcastFn(userId, {
    type: ORG_DISPATCH_WS_MSG,
    dispatch,
  });
}

export async function handleOrgDispatchNotifyPayload(
  db: Database,
  rawPayload: string | undefined,
  currentPodId: string = getPodIdentity(),
  options?: {
    hasOpenBrowsers?: (userId: string) => boolean;
    broadcast?: (userId: string, payload: Record<string, unknown>) => number;
  },
): Promise<number> {
  const payload = parseOrgDispatchNotifyPayload(rawPayload);
  if (!payload) return 0;
  if (payload.originPodId && payload.originPodId === currentPodId) {
    return 0;
  }
  const hasBrowsers = options?.hasOpenBrowsers
    ? options.hasOpenBrowsers(payload.userId)
    : WsBridge.hasOpenSessionIdentityOwnerBrowsers(payload.userId);
  if (!hasBrowsers) return 0;
  const dispatch = await getOrgDispatchByKey(db, payload.userId, payload.dispatchId, payload.targetUnitId);
  if (!dispatch) return 0;
  return broadcastOrgDispatchLocal(payload.userId, dispatch, options?.broadcast);
}

export function startOrgDispatchesNotifyListener(
  db: Database,
  env: Env,
): () => void {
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
    const generation = ++listenerGeneration;
    let nextClient: pg.Client | null = null;
    try {
      const { Client } = await import('pg');
      nextClient = new Client({ connectionString });
      nextClient.on('notification', (msg) => {
        if (stopped || generation !== listenerGeneration) return;
        if (msg.channel !== ORG_DISPATCH_NOTIFY_CHANNEL) return;
        void handleOrgDispatchNotifyPayload(db, msg.payload).catch((err) => {
          logger.warn({ err }, 'failed to handle org dispatches PG notify');
        });
      });
      const onDisconnect = (err?: unknown) => {
        if (generation !== listenerGeneration) return;
        if (!stopped && err) {
          logger.warn({ err }, 'org dispatches PG LISTEN disconnected; scheduling reconnect');
        }
        detach(nextClient);
        scheduleReconnect();
      };
      nextClient.on('error', onDisconnect);
      nextClient.on('end', () => onDisconnect());
      await nextClient.connect();
      if (stopped || generation !== listenerGeneration) {
        detach(nextClient);
        return;
      }
      client = nextClient;
      await nextClient.query(`LISTEN ${ORG_DISPATCH_NOTIFY_CHANNEL}`);
      reconnectDelayMs = LISTEN_RECONNECT_INITIAL_MS;
    } catch (err) {
      if (generation !== listenerGeneration) {
        detach(nextClient);
        return;
      }
      logger.warn({ err }, 'failed to connect org dispatches PG LISTEN client');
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
