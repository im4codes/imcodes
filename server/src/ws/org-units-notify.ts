import type pg from 'pg';
import type { Database } from '../db/client.js';
import type { Env } from '../env.js';
import { getOrgUnitTreeSnapshot } from '../db/org-units-queries.js';
import { getLoadedEnterpriseServerPlugin } from '../enterprise-host.js';
import {
  ORG_UNIT_NOTIFY_CHANNEL,
  ORG_UNIT_WS,
  type OrgUnitNotifyPayload,
  type OrgUnitTreeSnapshot,
} from '../../../shared/org-units.js';
import logger from '../util/logger.js';
import { getPodIdentity } from '../util/pod-identity.js';
import { WsBridge } from './bridge.js';

const LISTEN_RECONNECT_INITIAL_MS = 1_000;
const LISTEN_RECONNECT_MAX_MS = 30_000;

export function parseOrgUnitNotifyPayload(rawPayload: string | undefined): OrgUnitNotifyPayload | null {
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
  const version = typeof record.version === 'number' && Number.isFinite(record.version)
    ? Math.trunc(record.version)
    : null;
  const updatedAt = typeof record.updatedAt === 'number' && Number.isFinite(record.updatedAt)
    ? record.updatedAt
    : null;
  const originPodId = typeof record.originPodId === 'string' && record.originPodId.trim()
    ? record.originPodId.trim()
    : undefined;
  if (!userId || version === null || updatedAt === null) return null;
  return {
    userId,
    version,
    updatedAt,
    ...(originPodId ? { originPodId } : {}),
  };
}

export function buildOrgUnitsPushMessage(snapshot: OrgUnitTreeSnapshot, userId?: string): Record<string, unknown> {
  const effectiveUserId = (userId ?? snapshot.userId ?? '').trim();
  return {
    type: ORG_UNIT_WS.PUSH,
    ...(effectiveUserId ? { userId: effectiveUserId } : {}),
    version: snapshot.version,
    updatedAt: snapshot.updatedAt,
    units: snapshot.units,
    bindings: snapshot.bindings,
  };
}

export function buildOrgUnitsChangedMessage(snapshot: OrgUnitTreeSnapshot): Record<string, unknown> {
  return {
    type: ORG_UNIT_WS.CHANGED,
    version: snapshot.version,
    updatedAt: snapshot.updatedAt,
  };
}

export function fanoutOrgUnitsSnapshot(
  userId: string,
  snapshot: OrgUnitTreeSnapshot,
): { daemons: number; browsers: number } {
  const pushJson = JSON.stringify(buildOrgUnitsPushMessage(snapshot, userId));
  const changedJson = JSON.stringify(buildOrgUnitsChangedMessage(snapshot));
  return WsBridge.broadcastOrgUnitsUpdate(userId, pushJson, changedJson);
}

/**
 * Load the personal org-unit snapshot and optionally pass it through the loaded
 * plugin snapshot resolver hook (no-op passthrough when omitted).
 */
export async function resolveEffectiveOrgUnitTreeSnapshot(
  db: Database,
  userId: string,
  personalOverride?: OrgUnitTreeSnapshot,
): Promise<OrgUnitTreeSnapshot> {
  const personal = personalOverride ?? await getOrgUnitTreeSnapshot(db, userId);
  const plugin = getLoadedEnterpriseServerPlugin();
  if (typeof plugin?.resolveEffectiveOrgUnitsSnapshot === 'function') {
    return plugin.resolveEffectiveOrgUnitsSnapshot(db, userId, personal);
  }
  return personal;
}

export async function pushOrgUnitsSnapshotOnDaemonConnect(
  db: Database,
  userId: string,
  send: (payload: string) => void,
  isStillActive: () => boolean,
): Promise<void> {
  try {
    const snapshot = await resolveEffectiveOrgUnitTreeSnapshot(db, userId);
    if (!isStillActive()) return;
    send(JSON.stringify(buildOrgUnitsPushMessage(snapshot, userId)));
  } catch (err) {
    logger.warn({ err, userId }, 'failed to push org units snapshot on daemon auth');
  }
}

export async function handleOrgUnitsNotifyPayload(
  db: Database,
  rawPayload: string | undefined,
  currentPodId: string = getPodIdentity(),
): Promise<void> {
  const payload = parseOrgUnitNotifyPayload(rawPayload);
  if (!payload) return;
  if (payload.originPodId && payload.originPodId === currentPodId) {
    return;
  }
  const hasOnlineDaemons = WsBridge.hasOnlineUserIdentityDaemon(payload.userId);
  const hasOpenBrowsers = WsBridge.hasOpenSessionIdentityOwnerBrowsers(payload.userId);
  if (!hasOnlineDaemons && !hasOpenBrowsers) return;
  const snapshot = await resolveEffectiveOrgUnitTreeSnapshot(db, payload.userId);
  fanoutOrgUnitsSnapshot(payload.userId, snapshot);
}

export function startOrgUnitsNotifyListener(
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
        if (msg.channel !== ORG_UNIT_NOTIFY_CHANNEL) return;
        void handleOrgUnitsNotifyPayload(db, msg.payload).catch((err) => {
          logger.warn({ err }, 'failed to handle org units PG notify');
        });
      });
      const onDisconnect = (err?: unknown) => {
        if (generation !== listenerGeneration) return;
        if (!stopped && err) {
          logger.warn({ err }, 'org units PG LISTEN disconnected; scheduling reconnect');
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
      await nextClient.query(`LISTEN ${ORG_UNIT_NOTIFY_CHANNEL}`);
      reconnectDelayMs = LISTEN_RECONNECT_INITIAL_MS;
    } catch (err) {
      if (generation !== listenerGeneration) {
        detach(nextClient);
        return;
      }
      logger.warn({ err }, 'failed to connect org units PG LISTEN client');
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
