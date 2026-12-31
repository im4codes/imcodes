import type { Database } from '../db/client.js';
import { getFullServersByUserId, getUserPref, setUserPref } from '../db/queries.js';
import { DAEMON_COMMAND_TYPES } from '../../../shared/daemon-command-types.js';
import {
  NON_DEVELOPER_MODE_PREF_KEY,
  USER_PREF_CHANGED_WS_TYPE,
  parseStoredNonDeveloperModePref,
  resolveUserUiMode,
  type UserPrefChangedWsMessage,
} from '../../../shared/non-developer-mode.js';
import { WsBridge } from '../ws/bridge.js';
import {
  LOCAL_PREVIEW_BOOKMARKS_PREF_KEY,
  normalizeLocalPreviewBookmarkStore,
} from '../../../shared/local-preview-bookmarks.js';
import {
  COMPUTER_USE_UI_TREE_BLOCKLIST_PREF_KEY,
  COMPUTER_USE_UI_TREE_BLOCKLIST_REVISION_PREF_KEY,
  parseStoredUiTreeBlocklistPref,
  serializeUiTreeBlocklistPref,
  type UiTreeBlocklistPrefPayload,
} from '../../../shared/computer-use.js';
import {
  parseSupervisorDefaultsJson,
  parseSupervisorServerOverrideJson,
  resolveEffectiveSupervisorDefaults,
  SUPERVISION_DEFAULTS_REVISION_PREF_KEY,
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
const ownerUiTreeBlocklistQueues = new Map<string, Promise<void>>();

async function runKeyedSerial<T>(
  queues: Map<string, Promise<void>>,
  ownerUserId: string,
  fn: () => Promise<T>,
): Promise<T> {
  const key = ownerUserId.trim() || ownerUserId;
  const prev = queues.get(key) ?? Promise.resolve();
  let release!: () => void;
  const gate = new Promise<void>((resolve) => { release = resolve; });
  const queued = prev.then(() => gate, () => gate);
  queues.set(key, queued);
  await prev.catch(() => undefined);
  try {
    return await fn();
  } finally {
    release();
    if (queues.get(key) === queued) {
      queues.delete(key);
    }
  }
}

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
  return runKeyedSerial(ownerPrefsQueues, ownerUserId, fn);
}

/** Serialize UI-tree blocklist mutations and browser broadcasts per owner in-process. */
export async function withOwnerUiTreeBlocklistLock<T>(
  ownerUserId: string,
  fn: () => Promise<T>,
): Promise<T> {
  return runKeyedSerial(ownerUiTreeBlocklistQueues, ownerUserId, fn);
}

/** Execute a UI-tree blocklist DB operation under the owner advisory lock when transactions are available. */
export async function withOwnerUiTreeBlocklistTransaction<T>(
  db: Database,
  ownerUserId: string,
  fn: (tx: Database) => Promise<T>,
): Promise<T> {
  if (!db || typeof db.transaction !== 'function') {
    return fn(db);
  }
  return db.transaction(async (tx) => {
    const scopedDb = tx && typeof tx.queryOne === 'function' ? tx : db;
    try {
      await scopedDb.queryOne('SELECT pg_advisory_xact_lock(hashtextextended($1, 0))', [
        JSON.stringify([ownerUserId, COMPUTER_USE_UI_TREE_BLOCKLIST_PREF_KEY]),
      ]);
    } catch {
      // Non-Postgres or mock DB without pg_advisory_xact_lock falls back to in-process lock + tx.
    }
    return fn(scopedDb);
  });
}

function parseMonotonicRevision(raw: string | null | undefined): number | undefined {
  if (typeof raw !== 'string') return undefined;
  const trimmed = raw.trim();
  if (!/^\d+$/.test(trimmed)) return undefined;
  const parsed = Number(trimmed);
  return Number.isSafeInteger(parsed) && parsed > 0 ? parsed : undefined;
}

export async function readUiTreeBlocklistRevision(
  tx: Database,
  ownerUserId: string,
): Promise<number | undefined> {
  try {
    const raw = await getUserPref(tx, ownerUserId, COMPUTER_USE_UI_TREE_BLOCKLIST_REVISION_PREF_KEY);
    return parseMonotonicRevision(raw);
  } catch {
    return undefined;
  }
}

/**
 * Read the UI-tree blocklist apps and monotonic revision in a SINGLE SQL statement
 * so concurrent commits can never pair old apps with a newer revision.
 */
export async function readUiTreeBlocklistSnapshot(
  db: Database,
  ownerUserId: string,
): Promise<{ apps: string[]; payload: UiTreeBlocklistPrefPayload; revision: number | undefined }> {
  const rows = typeof db.query === 'function'
    ? await db.query<{ key: string; value: string }>(
        'SELECT key, value FROM user_preferences WHERE user_id = $1 AND key IN ($2, $3)',
        [ownerUserId, COMPUTER_USE_UI_TREE_BLOCKLIST_PREF_KEY, COMPUTER_USE_UI_TREE_BLOCKLIST_REVISION_PREF_KEY],
      )
    : [];
  let rawBlocklist: string | null = null;
  let rawRevision: string | null = null;
  for (const row of Array.isArray(rows) ? rows : []) {
    if (row?.key === COMPUTER_USE_UI_TREE_BLOCKLIST_PREF_KEY) rawBlocklist = row.value ?? null;
    if (row?.key === COMPUTER_USE_UI_TREE_BLOCKLIST_REVISION_PREF_KEY) rawRevision = row.value ?? null;
  }
  const apps = parseStoredUiTreeBlocklistPref(rawBlocklist);
  const revision = parseMonotonicRevision(rawRevision);
  return {
    apps,
    payload: serializeUiTreeBlocklistPref(apps),
    revision,
  };
}

export async function allocateUiTreeBlocklistRevision(
  tx: Database,
  ownerUserId: string,
): Promise<number> {
  const current = (await readUiTreeBlocklistRevision(tx, ownerUserId)) ?? 0;
  const next = current + 1;
  await setUserPref(tx, ownerUserId, COMPUTER_USE_UI_TREE_BLOCKLIST_REVISION_PREF_KEY, String(next));
  return next;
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

function parseSupervisionDefaultsRevision(raw: string | null | undefined): number | undefined {
  if (typeof raw !== 'string') return undefined;
  const trimmed = raw.trim();
  if (!/^\d+$/.test(trimmed)) return undefined;
  const parsed = Number(trimmed);
  return Number.isSafeInteger(parsed) && parsed > 0 ? parsed : undefined;
}

export async function allocateSupervisionDefaultsRevision(
  tx: Database,
  ownerUserId: string,
): Promise<number> {
  const current = (await readSupervisionDefaultsRevision(tx, ownerUserId)) ?? 0;
  const next = current + 1;
  await setUserPref(tx, ownerUserId, SUPERVISION_DEFAULTS_REVISION_PREF_KEY, String(next));
  return next;
}

export async function readSupervisionDefaultsRevision(
  tx: Database,
  ownerUserId: string,
): Promise<number | undefined> {
  try {
    const raw = await getUserPref(tx, ownerUserId, SUPERVISION_DEFAULTS_REVISION_PREF_KEY);
    return parseSupervisionDefaultsRevision(raw);
  } catch {
    return undefined;
  }
}

export interface EffectiveServerSupervisionDefaultsWithRevision extends EffectiveSupervisorDefaultsResolution {
  revision?: number;
  nonDeveloperMode: boolean;
}

export async function readUserNonDeveloperMode(
  db: Database,
  ownerUserId: string,
): Promise<boolean> {
  try {
    const raw = await getUserPref(db, ownerUserId, NON_DEVELOPER_MODE_PREF_KEY);
    return parseStoredNonDeveloperModePref(raw);
  } catch {
    return false;
  }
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
  const nonDeveloperMode = await readUserNonDeveloperMode(db, ownerUserId);
  const revision = await readSupervisionDefaultsRevision(db, ownerUserId);
  return {
    ...resolution,
    nonDeveloperMode,
    ...(revision !== undefined ? { revision } : {}),
  };
}

export function buildSupervisorDefaultsChangedFrame(
  defaults: SupervisorDefaultConfig | null,
  revision?: number,
  nonDeveloperMode?: boolean,
): string {
  return JSON.stringify({
    type: DAEMON_COMMAND_TYPES.SUPERVISOR_DEFAULTS_CHANGED,
    defaults,
    ...(typeof revision === 'number' && Number.isFinite(revision) ? { revision } : {}),
    ...(typeof nonDeveloperMode === 'boolean' ? { nonDeveloperMode } : {}),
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

export function broadcastUserPrefChangedToBrowsers(
  userId: string,
  key: string,
  value: unknown,
  revision?: number,
): number {
  if (typeof WsBridge.broadcastToUserBrowsers !== 'function') return 0;
  const payload: UserPrefChangedWsMessage = {
    type: USER_PREF_CHANGED_WS_TYPE,
    key,
    value,
    userId,
    ...(typeof revision === 'number' && Number.isFinite(revision) ? { revision } : {}),
  };
  return WsBridge.broadcastToUserBrowsers(userId, payload as unknown as Record<string, unknown>);
}

export async function dispatchSupervisionDefaultsPush(
  db: Database,
  ownerUserId: string,
  options: {
    sourceServerId?: string;
    sourceDefaults?: SupervisorDefaultConfig | null;
    accountDefaults: SupervisorDefaultConfig | null;
    accountChanged: boolean;
    nonDeveloperMode?: boolean;
    includeDeviceOverrideServers?: boolean;
    broadcastNonDeveloperModePref?: boolean;
    revision?: number;
    findBridge?: (serverId: string) => RebalanceBridgeTarget | undefined;
    fallbackSend?: (serverId: string, payload: string) => unknown;
    rebalancer?: Pick<DaemonPodRebalancer, 'isPgListening' | 'publishSupervisionDefaultsPush'>;
  },
): Promise<void> {
  const remoteServerIds: string[] = [];
  const sourceServerId = options.sourceServerId?.trim() || undefined;
  const lookup = options.findBridge;
  const effectiveNonDeveloperMode = typeof options.nonDeveloperMode === 'boolean'
    ? options.nonDeveloperMode
    : await readUserNonDeveloperMode(db, ownerUserId);

  if (options.broadcastNonDeveloperModePref) {
    broadcastUserPrefChangedToBrowsers(
      ownerUserId,
      NON_DEVELOPER_MODE_PREF_KEY,
      resolveUserUiMode(effectiveNonDeveloperMode),
      options.revision,
    );
  }

  if (sourceServerId) {
    const sourceFrame = buildSupervisorDefaultsChangedFrame(
      options.sourceDefaults ?? null,
      options.revision,
      effectiveNonDeveloperMode,
    );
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

  if ((options.accountChanged || options.includeDeviceOverrideServers) && (lookup || options.rebalancer?.isPgListening())) {
    let servers: Awaited<ReturnType<typeof getFullServersByUserId>> = [];
    try {
      servers = await getFullServersByUserId(db, ownerUserId);
    } catch {
      servers = [];
    }
    if (Array.isArray(servers) && servers.length > 0) {
      const accountFrame = buildSupervisorDefaultsChangedFrame(
        options.accountDefaults,
        options.revision,
        effectiveNonDeveloperMode,
      );
      await Promise.all(servers.map(async (srv) => {
        if (!srv?.id || srv.id === sourceServerId) return;
        const bridge = lookup?.(srv.id);
        const connectedLocally = Boolean(bridge && (bridge.isFullDaemonConnected?.() ?? bridge.isDaemonConnected?.() ?? false));
        if (connectedLocally) {
          try {
            const override = parseSupervisorServerOverrideJson(
              await getUserPref(db, ownerUserId, supervisorServerOverridePrefKey(srv.id)),
            );
            if (override?.enabled && !options.includeDeviceOverrideServers) return;
            const frame = override?.enabled
              ? buildSupervisorDefaultsChangedFrame(
                  resolveEffectiveSupervisorDefaults(options.accountDefaults, override).defaults,
                  options.revision,
                  effectiveNonDeveloperMode,
                )
              : accountFrame;
            const sent = await sendLiveSupervisionDefaultsFrame(bridge, srv.id, frame);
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

  if ((remoteServerIds.length > 0 || options.broadcastNonDeveloperModePref) && options.rebalancer?.isPgListening()) {
    await options.rebalancer.publishSupervisionDefaultsPush(db, {
      userId: ownerUserId,
      serverIds: remoteServerIds,
      ...(sourceServerId ? { sourceServerId } : {}),
      ...(options.includeDeviceOverrideServers ? { includeDeviceOverrideServers: true } : {}),
      ...(options.broadcastNonDeveloperModePref ? { broadcastNonDeveloperModePref: true } : {}),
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
  notification: Pick<
    SupervisionDefaultsPushPodNotification,
    'userId' | 'serverIds' | 'sourceServerId' | 'includeDeviceOverrideServers' | 'broadcastNonDeveloperModePref' | 'broadcastUiTreeBlocklistPref' | 'broadcastLocalPreviewBookmarksPref'
  >,
  findBridge: (serverId: string) => RebalanceBridgeTarget | undefined,
): Promise<number> {
  let delivered = 0;
  if (notification.broadcastNonDeveloperModePref) {
    try {
      const { nonDeveloperMode, revision } = await withOwnerSupervisionPrefsTransaction(db, notification.userId, async (tx) => ({
        nonDeveloperMode: await readUserNonDeveloperMode(tx, notification.userId),
        revision: await readSupervisionDefaultsRevision(tx, notification.userId),
      }));
      broadcastUserPrefChangedToBrowsers(
        notification.userId,
        NON_DEVELOPER_MODE_PREF_KEY,
        resolveUserUiMode(nonDeveloperMode),
        revision,
      );
    } catch (err) {
      logger.warn({ err, userId: notification.userId }, 'Failed cross-pod nonDeveloperMode browser pref broadcast');
    }
  }
  if (notification.broadcastUiTreeBlocklistPref) {
    try {
      await withOwnerUiTreeBlocklistLock(notification.userId, async () => {
        const { payload, revision } = await readUiTreeBlocklistSnapshot(db, notification.userId);
        broadcastUserPrefChangedToBrowsers(
          notification.userId,
          COMPUTER_USE_UI_TREE_BLOCKLIST_PREF_KEY,
          payload,
          revision,
        );
      });
    } catch (err) {
      logger.warn({ err, userId: notification.userId }, 'Failed cross-pod UI-tree blocklist browser pref broadcast');
    }
  }
  if (notification.broadcastLocalPreviewBookmarksPref) {
    try {
      const raw = await getUserPref(db, notification.userId, LOCAL_PREVIEW_BOOKMARKS_PREF_KEY);
      const store = raw ? normalizeLocalPreviewBookmarkStore(JSON.parse(raw)) : normalizeLocalPreviewBookmarkStore(null);
      broadcastUserPrefChangedToBrowsers(
        notification.userId,
        LOCAL_PREVIEW_BOOKMARKS_PREF_KEY,
        store,
        store.revision,
      );
    } catch (err) {
      logger.warn({ err, userId: notification.userId }, 'Failed cross-pod local preview bookmarks browser pref broadcast');
    }
  }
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
          && !notification.includeDeviceOverrideServers
        ) {
          return null;
        }
        return buildSupervisorDefaultsChangedFrame(
          resolution.defaults,
          resolution.revision,
          resolution.nonDeveloperMode,
        );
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
  // Revisions now live exclusively in the transactional DB preference store.
}
