import type pg from 'pg';
import type { Database } from '../db/client.js';
import type { Env } from '../env.js';
import logger from '../util/logger.js';
import { getPodIdentity } from '../util/pod-identity.js';
import { getSessionIdentityProfileState, projectProfileForSync } from '../db/session-identity-queries.js';
import {
  SESSION_IDENTITY_SCOPES,
  isCanonicalProjectIdentityKey,
} from '../../../shared/session-identity.js';
import {
  SESSION_IDENTITY_NOTIFY_CHANNEL,
  type SessionIdentityNotifyPayload,
} from '../../../shared/session-identity-ws.js';
import { WsBridge } from './bridge.js';

const LISTEN_RECONNECT_INITIAL_MS = 1_000;
const LISTEN_RECONNECT_MAX_MS = 30_000;

export function parseSessionIdentityNotifyPayload(rawPayload: string | undefined): SessionIdentityNotifyPayload | null {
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
  const scope = record.scope === SESSION_IDENTITY_SCOPES.PROJECT
    ? SESSION_IDENTITY_SCOPES.PROJECT
    : record.scope === SESSION_IDENTITY_SCOPES.USER
      ? SESSION_IDENTITY_SCOPES.USER
      : null;
  const scopeKey = typeof record.scopeKey === 'string' ? record.scopeKey.trim() : '';
  const revision = typeof record.revision === 'number' && Number.isFinite(record.revision) ? record.revision : null;
  const deleted = typeof record.deleted === 'boolean' ? record.deleted : null;
  const contentHash = typeof record.contentHash === 'string' ? record.contentHash : undefined;
  const excludeServerId = typeof record.excludeServerId === 'string' && record.excludeServerId.trim()
    ? record.excludeServerId.trim()
    : undefined;
  const source = record.source === 'web' || record.source === 'mcp' ? record.source : undefined;
  const updatedAt = typeof record.updatedAt === 'number' && Number.isFinite(record.updatedAt) ? record.updatedAt : undefined;
  const originPodId = typeof record.originPodId === 'string' && record.originPodId.trim()
    ? record.originPodId.trim()
    : undefined;
  if (!userId || !scope || revision === null || deleted === null) {
    return null;
  }
  if (scope === SESSION_IDENTITY_SCOPES.PROJECT && (!scopeKey || !isCanonicalProjectIdentityKey(scopeKey))) {
    return null;
  }
  if (scope === SESSION_IDENTITY_SCOPES.USER && scopeKey !== '') {
    return null;
  }
  return {
    userId,
    scope,
    scopeKey,
    revision,
    deleted,
    ...(contentHash ? { contentHash } : {}),
    ...(excludeServerId ? { excludeServerId } : {}),
    ...(source ? { source } : {}),
    ...(updatedAt !== undefined ? { updatedAt } : {}),
    ...(originPodId ? { originPodId } : {}),
  };
}

export async function handleSessionIdentityNotifyPayload(
  db: Database,
  rawPayload: string | undefined,
  currentPodId: string = getPodIdentity(),
): Promise<void> {
  const payload = parseSessionIdentityNotifyPayload(rawPayload);
  if (!payload) return;
  if (payload.originPodId && payload.originPodId === currentPodId) {
    return;
  }

  if (payload.scope === SESSION_IDENTITY_SCOPES.USER) {
    const hasOnlineDaemons = WsBridge.hasOnlineUserIdentityDaemon(payload.userId, payload.excludeServerId);
    const hasOpenBrowsers = WsBridge.hasOpenSessionIdentityOwnerBrowsers(payload.userId);
    if (!hasOnlineDaemons && !hasOpenBrowsers) {
      return;
    }
    const effective = await WsBridge.resolveEffectiveUserIdentity(db, payload.userId);
    if (hasOnlineDaemons) {
      await WsBridge.pushEffectiveUserIdentityToOnlineDaemons(db, payload.userId, {
        ...(payload.excludeServerId ? { excludeServerId: payload.excludeServerId } : {}),
        ...(payload.deleted ? { deletedMeta: { revision: payload.revision, updatedAt: payload.updatedAt } } : {}),
      });
    }
    if (hasOpenBrowsers) {
      WsBridge.broadcastSessionIdentityChanged({
        ownerUserId: payload.userId,
        scope: SESSION_IDENTITY_SCOPES.USER,
        scopeKey: '',
        ...(effective
          ? {
              deleted: false,
              revision: effective.revision,
              updatedAt: effective.updatedAt,
            }
          : {
              deleted: true,
              updatedAt: payload.updatedAt ?? Date.now(),
            }),
        ...(payload.source ? { source: payload.source } : {}),
      });
    }
    return;
  }

  const hasEligibleDaemon = WsBridge.hasEligibleProjectSyncDaemon(
    payload.userId,
    payload.scopeKey,
    payload.excludeServerId,
  );
  const hasOpenBrowsers = WsBridge.hasOpenSessionIdentityOwnerBrowsers(payload.userId);
  if (!hasEligibleDaemon && !hasOpenBrowsers) {
    return;
  }

  // Always verify authoritative latest PG state (including tombstones) instead of
  // trusting notification payload blindly, so delayed/out-of-order deletes never clobber newer data.
  const state = await getSessionIdentityProfileState(db, payload.userId, SESSION_IDENTITY_SCOPES.PROJECT, payload.scopeKey);
  if (!state) return;

  if (state.isDeleted) {
    if (hasEligibleDaemon) {
      WsBridge.pushProjectIdentityToLocalDaemons({
        userId: payload.userId,
        scopeKey: payload.scopeKey,
        deleted: true,
        revision: state.profile.revision,
        updatedAt: state.deletedAt ?? state.profile.updatedAt,
        excludeServerId: payload.excludeServerId,
      });
    }
    if (hasOpenBrowsers) {
      WsBridge.broadcastSessionIdentityChanged({
        ownerUserId: payload.userId,
        scope: SESSION_IDENTITY_SCOPES.PROJECT,
        scopeKey: payload.scopeKey,
        deleted: true,
        revision: state.profile.revision,
        updatedAt: state.deletedAt ?? state.profile.updatedAt,
        source: state.profile.source,
      });
    }
    return;
  }

  if (!state.hasContent) return;

  const projected = projectProfileForSync(state.profile);
  if (!projected.profile.content) return;

  if (hasEligibleDaemon) {
    WsBridge.pushProjectIdentityToLocalDaemons({
      userId: payload.userId,
      scopeKey: payload.scopeKey,
      deleted: false,
      content: projected.profile.content,
      contentHash: projected.profile.contentHash,
      revision: projected.profile.revision,
      updatedAt: projected.profile.updatedAt,
      excludeServerId: payload.excludeServerId,
    });
  }
  if (hasOpenBrowsers) {
    WsBridge.broadcastSessionIdentityChanged({
      ownerUserId: payload.userId,
      scope: SESSION_IDENTITY_SCOPES.PROJECT,
      scopeKey: payload.scopeKey,
      deleted: false,
      revision: projected.profile.revision,
      updatedAt: projected.profile.updatedAt,
      source: projected.profile.source,
    });
  }
}

export function startSessionIdentityNotifyListener(
  db: Database,
  env: Partial<Pick<Env, 'DATABASE_URL'>> = {},
  options: {
    reconnectDelayMs?: number;
    clientFactory?: () => pg.Client;
  } = {},
): () => void {
  const connectionString = typeof env.DATABASE_URL === 'string' ? env.DATABASE_URL.trim() : '';
  const initialReconnectMs = options.reconnectDelayMs ?? LISTEN_RECONNECT_INITIAL_MS;
  let stopped = false;
  let listener: pg.Client | null = null;
  let listenerGeneration = 0;
  let reconnectTimer: ReturnType<typeof setTimeout> | null = null;
  let reconnectAttempts = 0;

  const startListener = async (): Promise<void> => {
    if (stopped || !connectionString) return;
    const gen = ++listenerGeneration;
    const isCurrent = () => !stopped && listenerGeneration === gen;
    let client: pg.Client | null = null;

    const scheduleReconnect = () => {
      if (!isCurrent() || (client && listener !== client)) return;
      listener = null;
      if (client) void client.end().catch(() => {});
      if (reconnectTimer) return;
      const delay = Math.min(LISTEN_RECONNECT_MAX_MS, initialReconnectMs * Math.pow(2, reconnectAttempts));
      reconnectAttempts = Math.min(reconnectAttempts + 1, 10);
      reconnectTimer = setTimeout(() => {
        reconnectTimer = null;
        void startListener();
      }, delay);
      reconnectTimer.unref?.();
    };

    try {
      client = options.clientFactory
        ? options.clientFactory()
        : await (async () => {
            const { default: driver } = await import('pg');
            return new driver.Client({
              connectionString,
              application_name: 'imcodes-session-identity-sync',
            });
          })();
      if (!isCurrent()) {
        await client.end().catch(() => {});
        return;
      }
      listener = client;

      client.on('notification', (msg) => {
        if (!isCurrent() || listener !== client) return;
        if (msg.channel !== SESSION_IDENTITY_NOTIFY_CHANNEL) return;
        void handleSessionIdentityNotifyPayload(db, msg.payload).catch((err) => {
          logger.warn({ err }, 'session identity PG NOTIFY fanout failed');
        });
      });
      client.on('error', scheduleReconnect);
      client.on('end', scheduleReconnect);

      await client.connect();
      if (!isCurrent() || listener !== client) {
        await client.end().catch(() => {});
        return;
      }
      await client.query(`LISTEN ${SESSION_IDENTITY_NOTIFY_CHANNEL}`);
      if (!isCurrent() || listener !== client) return;
      reconnectAttempts = 0;
    } catch (err) {
      logger.warn({ err }, 'Session identity PG LISTEN setup failed — retrying');
      scheduleReconnect();
    }
  };

  if (connectionString) {
    void startListener();
  }

  return () => {
    stopped = true;
    ++listenerGeneration;
    if (reconnectTimer) {
      clearTimeout(reconnectTimer);
      reconnectTimer = null;
    }
    const activeListener = listener;
    listener = null;
    if (activeListener) {
      void activeListener.end().catch(() => {});
    }
  };
}
