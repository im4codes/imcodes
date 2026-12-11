import type { Database } from '../db/client.js';
import { getFullServersByUserId, getUserPref } from '../db/queries.js';
import { DAEMON_COMMAND_TYPES } from '../../../shared/daemon-command-types.js';
import {
  parseSupervisorDefaultsJson,
  parseSupervisorServerOverrideJson,
  resolveEffectiveSupervisorDefaults,
  SUPERVISION_SERVER_OVERRIDE_PREF_PREFIX,
  SUPERVISION_USER_DEFAULT_PREF_KEY,
  supervisorServerOverridePrefKey,
  type EffectiveSupervisorDefaultsResolution,
  type SupervisorDefaultConfig,
} from '../../../shared/supervision-config.js';
import {
  setDefaultSupervisionDefaultsPushHandler,
  type DaemonPodRebalancer,
  type RebalanceBridgeTarget,
  type SupervisionDefaultsPushPodNotification,
} from '../ws/daemon-pod-rebalance.js';
import logger from './logger.js';

const ownerPrefsQueues = new Map<string, Promise<void>>();
const lastOwnerRevisions = new Map<string, number>();

/**
 * Serialize supervision preference read-modify-write + revision allocation per
 * machine owner in-process, and pair with a PostgreSQL transaction-scoped
 * advisory lock (`pg_advisory_xact_lock`) so multi-pod requests serialize at DB
 * commit order as well.
 */
export async function withOwnerSupervisionPrefsLock<T>(
  ownerUserId: string,
  fn: () => Promise<T>,
): Promise<T> {
  const key = ownerUserId.trim() || ownerUserId;
  const prev = ownerPrefsQueues.get(key) ?? Promise.resolve();
  let release!: () => void;
  const gate = new Promise<void>((resolve) => { release = resolve; });
  const queued = prev.then(() => gate, () => gate);
  ownerPrefsQueues.set(key, queued);
  await prev.catch(() => undefined);
  try {
    return await fn();
  } finally {
    release();
    if (ownerPrefsQueues.get(key) === queued) {
      ownerPrefsQueues.delete(key);
    }
  }
}

export async function withOwnerSupervisionPrefsTransaction<T>(
  db: Database,
  ownerUserId: string,
  fn: (tx: Database) => Promise<T>,
): Promise<T> {
  return withOwnerSupervisionPrefsLock(ownerUserId, async () => {
    if (!db || typeof db.transaction !== 'function') {
      return fn(db);
    }
    return db.transaction(async (tx) => {
      const scopedDb = tx && typeof tx.queryOne === 'function' ? tx : db;
      try {
        await scopedDb.queryOne(
          'SELECT pg_advisory_xact_lock(hashtextextended($1, 0))',
          [JSON.stringify(['supervision-defaults', ownerUserId.trim() || ownerUserId])],
        );
      } catch {
        // Non-Postgres or mock DB without pg_advisory_xact_lock falls back to in-process lock + tx.
      }
      return fn(scopedDb);
    });
  });
}

function parseNumericTimestamp(raw: unknown): number {
  if (typeof raw === 'number') return Number.isFinite(raw) ? raw : 0;
  if (typeof raw === 'string' && raw.trim()) {
    const parsed = Number(raw);
    return Number.isFinite(parsed) ? parsed : 0;
  }
  return 0;
}

async function readDbSupervisionMaxUpdatedAt(tx: Database, ownerUserId: string): Promise<number> {
  if (!tx || typeof tx.queryOne !== 'function') return 0;
  try {
    const row = await tx.queryOne<{ max_ts?: unknown }>(
      'SELECT COALESCE(MAX(updated_at), 0) AS max_ts FROM user_preferences WHERE user_id = $1 AND (key = $2 OR key LIKE $3)',
      [ownerUserId, SUPERVISION_USER_DEFAULT_PREF_KEY, `${SUPERVISION_SERVER_OVERRIDE_PREF_PREFIX}%`],
    );
    return parseNumericTimestamp(row?.max_ts);
  } catch {
    return 0;
  }
}

export async function allocateSupervisionDefaultsRevision(
  tx: Database,
  ownerUserId: string,
  writtenKey?: string,
): Promise<number> {
  const key = ownerUserId.trim() || ownerUserId;
  const localPrev = lastOwnerRevisions.get(key) ?? 0;
  const dbMax = await readDbSupervisionMaxUpdatedAt(tx, ownerUserId);
  const nextRev = Math.max(Date.now(), dbMax + 1, localPrev + 1);
  if (writtenKey && tx && typeof tx.execute === 'function') {
    try {
      await tx.execute(
        'UPDATE user_preferences SET updated_at = $3 WHERE user_id = $1 AND key = $2 AND updated_at < $3',
        [ownerUserId, writtenKey, nextRev],
      );
    } catch {
      // Ignore on mock/minimal DBs.
    }
  }
  lastOwnerRevisions.set(key, nextRev);
  return nextRev;
}

export async function readSupervisionDefaultsRevision(
  tx: Database,
  ownerUserId: string,
): Promise<number | undefined> {
  const key = ownerUserId.trim() || ownerUserId;
  const localPrev = lastOwnerRevisions.get(key) ?? 0;
  const dbMax = await readDbSupervisionMaxUpdatedAt(tx, ownerUserId);
  const rev = Math.max(dbMax, localPrev);
  if (rev > 0) {
    lastOwnerRevisions.set(key, rev);
    return rev;
  }
  return undefined;
}

export interface EffectiveServerSupervisionDefaultsWithRevision extends EffectiveSupervisorDefaultsResolution {
  revision?: number;
}

export async function readEffectiveServerSupervisionDefaults(
  db: Database,
  ownerUserId: string,
  serverId: string,
): Promise<EffectiveServerSupervisionDefaultsWithRevision> {
  const rawAccount = await getUserPref(db, ownerUserId, SUPERVISION_USER_DEFAULT_PREF_KEY);
  const rawOverride = await getUserPref(db, ownerUserId, supervisorServerOverridePrefKey(serverId));
  const resolution = resolveEffectiveSupervisorDefaults(
    parseSupervisorDefaultsJson(rawAccount),
    parseSupervisorServerOverrideJson(rawOverride),
  );
  const revision = await readSupervisionDefaultsRevision(db, ownerUserId);
  return revision !== undefined ? { ...resolution, revision } : resolution;
}

export function buildSupervisorDefaultsChangedFrame(
  defaults: SupervisorDefaultConfig | null,
  revision?: number,
): string {
  return JSON.stringify({
    type: DAEMON_COMMAND_TYPES.SUPERVISOR_DEFAULTS_CHANGED,
    defaults,
    ...(typeof revision === 'number' && Number.isFinite(revision) ? { revision } : {}),
  });
}

async function sendLiveSupervisionDefaultsFrame(
  bridge: RebalanceBridgeTarget | undefined,
  serverId: string,
  frame: string,
): Promise<boolean> {
  if (!bridge) return false;
  const connected = bridge.isFullDaemonConnected?.() ?? bridge.isDaemonConnected?.() ?? false;
  if (!connected) return false;
  try {
    if (typeof bridge.sendToDaemonLiveAsync === 'function') {
      return (await bridge.sendToDaemonLiveAsync(frame)) === true;
    }
    if (typeof bridge.sendToDaemon === 'function') {
      return bridge.sendToDaemon(frame) === true;
    }
  } catch (err) {
    logger.debug({ serverId, err }, 'live supervision defaults push failed');
  }
  return false;
}

export async function dispatchSupervisionDefaultsPush(
  db: Database,
  ownerUserId: string,
  options: {
    sourceServerId?: string;
    sourceDefaults?: SupervisorDefaultConfig | null;
    accountDefaults: SupervisorDefaultConfig | null;
    accountChanged: boolean;
    revision?: number;
    findBridge?: (serverId: string) => RebalanceBridgeTarget | undefined;
    fallbackSend?: (serverId: string, payload: string) => unknown;
    rebalancer?: Pick<DaemonPodRebalancer, 'isPgListening' | 'publishSupervisionDefaultsPush'>;
  },
): Promise<void> {
  const remoteServerIds: string[] = [];
  const sourceServerId = options.sourceServerId?.trim() || undefined;
  const lookup = options.findBridge;

  if (sourceServerId) {
    const sourceFrame = buildSupervisorDefaultsChangedFrame(options.sourceDefaults ?? null, options.revision);
    if (lookup) {
      const localSourceBridge = lookup(sourceServerId);
      const sentLocally = await sendLiveSupervisionDefaultsFrame(localSourceBridge, sourceServerId, sourceFrame);
      if (!sentLocally) {
        remoteServerIds.push(sourceServerId);
      }
    } else if (options.fallbackSend) {
      try {
        options.fallbackSend(sourceServerId, sourceFrame);
      } catch (err) {
        logger.debug({ serverId: sourceServerId, err }, 'supervisor defaults changed push failed');
      }
    }
  }

  if (options.accountChanged && (lookup || options.rebalancer?.isPgListening())) {
    let servers: Awaited<ReturnType<typeof getFullServersByUserId>> = [];
    try {
      servers = await getFullServersByUserId(db, ownerUserId);
    } catch {
      servers = [];
    }
    if (Array.isArray(servers) && servers.length > 0) {
      const accountFrame = buildSupervisorDefaultsChangedFrame(options.accountDefaults, options.revision);
      await Promise.all(servers.map(async (srv) => {
        if (!srv?.id || srv.id === sourceServerId) return;
        const bridge = lookup?.(srv.id);
        const connectedLocally = Boolean(bridge && (bridge.isFullDaemonConnected?.() ?? bridge.isDaemonConnected?.() ?? false));
        if (connectedLocally) {
          try {
            const override = parseSupervisorServerOverrideJson(
              await getUserPref(db, ownerUserId, supervisorServerOverridePrefKey(srv.id)),
            );
            if (override?.enabled) return;
            const sent = await sendLiveSupervisionDefaultsFrame(bridge, srv.id, accountFrame);
            if (!sent) {
              remoteServerIds.push(srv.id);
            }
          } catch (err) {
            logger.debug({ serverId: srv.id, err }, 'account supervisor defaults fan-out failed');
          }
        } else {
          remoteServerIds.push(srv.id);
        }
      }));
    }
  }

  if (remoteServerIds.length > 0 && options.rebalancer?.isPgListening()) {
    await options.rebalancer.publishSupervisionDefaultsPush(db, {
      userId: ownerUserId,
      serverIds: remoteServerIds,
      ...(sourceServerId ? { sourceServerId } : {}),
    });
  }
}

export async function pushAccountSupervisorDefaultsToOtherOwnerDaemons(
  db: Database,
  ownerUserId: string,
  options: {
    excludeServerId?: string;
    accountDefaults: SupervisorDefaultConfig | null;
    revision?: number;
    findBridge?: (serverId: string) => RebalanceBridgeTarget | undefined;
    rebalancer?: Pick<DaemonPodRebalancer, 'isPgListening' | 'publishSupervisionDefaultsPush'>;
  },
): Promise<void> {
  await dispatchSupervisionDefaultsPush(db, ownerUserId, {
    ...(options.excludeServerId ? { sourceServerId: options.excludeServerId } : {}),
    accountDefaults: options.accountDefaults,
    accountChanged: true,
    ...(options.revision !== undefined ? { revision: options.revision } : {}),
    ...(options.findBridge ? { findBridge: options.findBridge } : {}),
    ...(options.rebalancer ? { rebalancer: options.rebalancer } : {}),
  });
}

export async function deliverSupervisionDefaultsPushLocally(
  db: Database,
  notification: Pick<SupervisionDefaultsPushPodNotification, 'userId' | 'serverIds' | 'sourceServerId'>,
  findBridge: (serverId: string) => RebalanceBridgeTarget | undefined,
): Promise<number> {
  let delivered = 0;
  for (const serverId of notification.serverIds) {
    const bridge = findBridge(serverId);
    const connected = Boolean(bridge && (bridge.isFullDaemonConnected?.() ?? bridge.isDaemonConnected?.() ?? false));
    if (!bridge || !connected) continue;
    try {
      const payload = await withOwnerSupervisionPrefsTransaction(db, notification.userId, async (tx) => {
        const resolution = await readEffectiveServerSupervisionDefaults(tx, notification.userId, serverId);
        if (
          serverId !== notification.sourceServerId
          && resolution.deviceOverrideEnabled
        ) {
          return null;
        }
        return buildSupervisorDefaultsChangedFrame(resolution.defaults, resolution.revision);
      });
      if (!payload) continue;
      if (await sendLiveSupervisionDefaultsFrame(bridge, serverId, payload)) {
        delivered += 1;
      }
    } catch (err) {
      logger.warn({ err, serverId, userId: notification.userId }, 'Failed cross-pod supervision defaults push');
    }
  }
  return delivered;
}

setDefaultSupervisionDefaultsPushHandler(async (db, notification, findBridge) => {
  await deliverSupervisionDefaultsPushLocally(db, notification, findBridge);
});

export function __resetSupervisionDefaultsSyncForTests(): void {
  lastOwnerRevisions.clear();
}
