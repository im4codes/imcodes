import type { Database } from '../db/client.js';
import { getFullServersByUserId, getUserPref } from '../db/queries.js';
import { DAEMON_COMMAND_TYPES } from '../../../shared/daemon-command-types.js';
import {
  parseSupervisorDefaultsJson,
  parseSupervisorServerOverrideJson,
  resolveEffectiveSupervisorDefaults,
  SUPERVISION_USER_DEFAULT_PREF_KEY,
  supervisorServerOverridePrefKey,
  type EffectiveSupervisorDefaultsResolution,
  type SupervisorDefaultConfig,
} from '../../../shared/supervision-config.js';
import logger from './logger.js';

const ownerPrefsQueues = new Map<string, Promise<void>>();

/**
 * Serialize supervision preference read-modify-write + daemon push operations
 * per machine owner so concurrent saves, daemon PUTs, post-probe auto-resolve
 * persistence, and daemon-auth sync cannot interleave out of order or flip
 * effective scope.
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

export async function readEffectiveServerSupervisionDefaults(
  db: Database,
  ownerUserId: string,
  serverId: string,
): Promise<EffectiveSupervisorDefaultsResolution> {
  const rawAccount = await getUserPref(db, ownerUserId, SUPERVISION_USER_DEFAULT_PREF_KEY);
  const rawOverride = await getUserPref(db, ownerUserId, supervisorServerOverridePrefKey(serverId));
  return resolveEffectiveSupervisorDefaults(
    parseSupervisorDefaultsJson(rawAccount),
    parseSupervisorServerOverrideJson(rawOverride),
  );
}

export function buildSupervisorDefaultsChangedFrame(
  defaults: SupervisorDefaultConfig | null,
): string {
  return JSON.stringify({
    type: DAEMON_COMMAND_TYPES.SUPERVISOR_DEFAULTS_CHANGED,
    defaults,
  });
}

export function pushSupervisorDefaultsToServer(
  sendToDaemon: (payload: string) => unknown,
  serverId: string,
  defaults: SupervisorDefaultConfig | null,
): void {
  try {
    sendToDaemon(buildSupervisorDefaultsChangedFrame(defaults));
  } catch (err) {
    logger.debug({ serverId, err }, 'supervisor defaults changed push failed');
  }
}

export interface SupervisionDefaultsBridgeLike {
  isDaemonConnected?: () => boolean;
  isFullDaemonConnected?: () => boolean;
  sendToDaemon: (payload: string) => unknown;
}

/**
 * Best-effort fan-out of updated account-level defaults to any other online
 * daemons owned by the same user that do NOT have an active per-server
 * override (`enabled: true`). Keeps shared hosts with CLI control disabled in
 * sync over the authenticated server->daemon WS channel without perturbing
 * devices with their own override.
 */
export async function pushAccountSupervisorDefaultsToOtherOwnerDaemons(
  db: Database,
  ownerUserId: string,
  options: {
    accountDefaults: SupervisorDefaultConfig | null;
    excludeServerId?: string;
    findBridge?: (serverId: string) => SupervisionDefaultsBridgeLike | undefined;
  },
): Promise<void> {
  if (!options.findBridge) return;
  let servers: Awaited<ReturnType<typeof getFullServersByUserId>>;
  try {
    servers = await getFullServersByUserId(db, ownerUserId);
  } catch {
    return;
  }
  if (!Array.isArray(servers) || servers.length === 0) return;

  await Promise.all(servers.map(async (srv) => {
    if (!srv?.id || srv.id === options.excludeServerId) return;
    const bridge = options.findBridge?.(srv.id);
    const connected = bridge?.isFullDaemonConnected?.() ?? bridge?.isDaemonConnected?.() ?? false;
    if (!bridge || !connected) return;
    try {
      const override = parseSupervisorServerOverrideJson(
        await getUserPref(db, ownerUserId, supervisorServerOverridePrefKey(srv.id)),
      );
      if (override?.enabled) return;
      pushSupervisorDefaultsToServer(bridge.sendToDaemon.bind(bridge), srv.id, options.accountDefaults);
    } catch (err) {
      logger.debug({ serverId: srv.id, err }, 'account supervisor defaults fan-out failed');
    }
  }));
}
