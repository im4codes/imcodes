/**
 * Live connections must not outlive the account behind them.
 *
 * Request-time checks (security/user-status.ts) stop a disabled user's NEXT request, but a WebSocket stays open for hours: the browser
 * terminal, a share participant's session, the daemon of an owner who was disabled. Each replica holds only the sockets that connected to
 * it, so the disable route can close only its own; this watcher is how every other replica learns. Once per interval it asks the database
 * ONE question for every user behind its live connections ("which of these may no longer act?") and closes theirs. Cost per tick: one
 * statement per pod, none when nobody is connected, whatever the number of connections.
 */
import type pg from 'pg';
import type { Database } from '../db/client.js';
import type { EnvConfig } from '../env.js';
import {
  checkEnterpriseSchemaAtStartup,
  EnterpriseSchemaGuardError,
  getLoadedEnterpriseServerPlugin,
  markEnterpriseDrainRequested,
} from '../enterprise-host.js';
import { ACCOUNT_CONNECTION_WATCH_INTERVAL_MS, ACCOUNT_WS_CLOSE_CODE, USER_STATUS, userStatusDenialCode } from '../../../shared/user-status.js';
import { AUTH_ERROR_CODES } from '../../../shared/auth-error-codes.js';
import type { CompanionAccountSource } from '../../../shared/multi-account.js';
import {
  COMPANION_REVOKED_WS_REASON,
  parseCompanionWsFilter,
  tryVerifyCompanionAuthorization,
  type CompanionWsFilter,
  type LiveCompanionConnectionEntry,
} from '../security/companion-ws.js';
import { findInactiveUsers, loadUserSessionValidAfters } from '../security/user-status.js';
import {
  invalidateMachineAdmissionCache,
  invalidateMachineAdmissionCacheAndNotify,
} from '../share/machine-admission-cache.js';
import logger from '../util/logger.js';
import { WsBridge } from './bridge.js';
import { globalTaskHub } from '../services/global-task-hub.js';
import { pushStreamHub, type PushStreamHub } from '../services/push-stream-hub.js';
import { remoteVoiceHub } from '../services/remote-voice-hub.js';

export const ACCOUNT_REVOCATION_CHANNEL = 'imcodes_account_revocation';
export const ENTERPRISE_ACTIVATED_CHANNEL = 'imcodes_enterprise_activated';

const LISTEN_RECONNECT_INITIAL_MS = 1_000;
const LISTEN_RECONNECT_MAX_MS = 30_000;
const IDENTITY_STRIP_PUSH_TIMEOUT_MS = 2_000;
const IDENTITY_STRIP_CONCURRENCY = 8;

let accountRevocationPodEpoch = 0;

/** Monotonic pod-local counter incremented whenever any account revocation or session reset starts on this replica. */
export function getAccountRevocationPodEpoch(): number {
  return accountRevocationPodEpoch;
}

export function bumpAccountRevocationPodEpoch(): number {
  accountRevocationPodEpoch += 1;
  return accountRevocationPodEpoch;
}

function hasOnlineFullDaemonForUser(
  userId: string,
  bridges: Iterable<WsBridge> = WsBridge.getAll().values(),
): boolean {
  for (const bridge of bridges) {
    if (typeof bridge.canAcceptCapabilityOperation === 'function' && bridge.canAcceptCapabilityOperation(userId)) {
      return true;
    }
  }
  return false;
}

class IdentityStripTimeoutAbortError extends Error {
  constructor() {
    super('identity strip aborted after timeout');
    this.name = 'IdentityStripTimeoutAbortError';
  }
}

async function stripComposedUserIdentityBeforeDisconnect(
  db: Database,
  userId: string,
  bridges: Iterable<WsBridge> = WsBridge.getAll().values(),
  timeoutMs: number = IDENTITY_STRIP_PUSH_TIMEOUT_MS,
): Promise<void> {
  if (!userId || timeoutMs <= 0) return;
  if (typeof getLoadedEnterpriseServerPlugin()?.composeEffectiveUserIdentity !== 'function') return;
  if (!hasOnlineFullDaemonForUser(userId, bridges)) return;

  let timer: ReturnType<typeof setTimeout> | null = null;
  let expired = false;
  try {
    const pushPromise = WsBridge.pushEffectiveUserIdentityToOnlineDaemons(db, userId, {
      resolveExcludeServerId: () => {
        if (expired) {
          throw new IdentityStripTimeoutAbortError();
        }
        return undefined;
      },
    });
    const timeoutPromise = new Promise<'timed_out'>((resolve) => {
      timer = setTimeout(() => {
        expired = true;
        resolve('timed_out');
      }, timeoutMs);
      timer.unref?.();
    });
    const outcome = await Promise.race([
      pushPromise.then(() => 'done' as const),
      timeoutPromise,
    ]);
    if (outcome === 'timed_out') {
      expired = true;
      // Prevent late unhandled rejection when pushPromise throws IdentityStripTimeoutAbortError or rejects later.
      void pushPromise.catch(() => {});
      logger.warn({ userId, timeoutMs }, 'timed out pushing stripped user identity before disconnect');
    }
  } catch (err) {
    if (!(err instanceof IdentityStripTimeoutAbortError)) {
      logger.warn({ err, userId }, 'failed to push stripped user identity before disconnect');
    }
  } finally {
    if (timer) {
      clearTimeout(timer);
      timer = null;
    }
  }
}

export interface AccountWatchResult {
  inactiveUsers: number;
  browserSockets: number;
  daemons: number;
}

export type AccountRevocationKind = 'disable' | 'delete' | 'session_reset' | 'password_must_change';

export interface RevokeAccountEverywhereOptions {
  kind: AccountRevocationKind;
  sessionsValidAfter?: number;
  reason?: string;
  notifyPg?: boolean;
}

export interface RevokeCompanionWsSessionsOptions {
  parentUserId?: string;
  targetUserId?: string;
  source?: CompanionAccountSource;
  slotFamilyHash?: string;
  reason?: string;
  notifyPg?: boolean;
  bridges?: Iterable<WsBridge>;
}

function collectAllLiveCompanionConnections(
  bridges: readonly WsBridge[],
): LiveCompanionConnectionEntry[] {
  const out: LiveCompanionConnectionEntry[] = [
    ...globalTaskHub.collectLiveCompanionConnections(),
    ...remoteVoiceHub.collectLiveCompanionConnections(),
  ];
  for (const bridge of bridges) {
    out.push(...bridge.collectLiveCompanionConnections());
  }
  return out;
}

function closeCompanionSocketsLocally(
  filter: CompanionWsFilter,
  bridges: Iterable<WsBridge> = WsBridge.getAll().values(),
  reason: string = COMPANION_REVOKED_WS_REASON,
): number {
  const parsed = parseCompanionWsFilter(filter);
  if (!parsed) return 0;
  let closed = 0;
  closed += globalTaskHub.closeCompanionSockets(parsed, reason);
  closed += remoteVoiceHub.closeCompanionSockets(parsed, reason);
  for (const bridge of bridges) {
    closed += bridge.closeCompanionSockets(parsed, reason);
  }
  return closed;
}

/** Emit a selective companion WS revocation PG NOTIFY within an active DB statement or transaction. */
export async function publishCompanionRevocationTx(
  dbOrTx: Database,
  filter: CompanionWsFilter,
  reason: string = COMPANION_REVOKED_WS_REASON,
): Promise<void> {
  const parsed = parseCompanionWsFilter(filter);
  if (!parsed) return;
  const payload = JSON.stringify({
    kind: 'companion_revoke',
    ...(parsed.parentUserId ? { parentUserId: parsed.parentUserId } : {}),
    ...(parsed.targetUserId ? { targetUserId: parsed.targetUserId } : {}),
    ...(parsed.source ? { source: parsed.source } : {}),
    ...(parsed.slotFamilyHash ? { slotFamilyHash: parsed.slotFamilyHash } : {}),
    reason,
  });
  await dbOrTx.execute('SELECT pg_notify($1, $2)', [ACCOUNT_REVOCATION_CHANNEL, payload]);
}

/**
 * Selectively revoke live WebSocket sessions derived from companion credentials matching
 * `(parentUserId, targetUserId?, source?, slotFamilyHash?)` locally and across replicas via PG NOTIFY.
 * Never touches `targetUserId`'s native sessions, `sessions_valid_after`, `refresh_tokens`, or daemons.
 */
export async function revokeCompanionWsSessions(
  db: Database,
  options: RevokeCompanionWsSessionsOptions,
): Promise<number> {
  const filter = parseCompanionWsFilter({
    ...(options.parentUserId !== undefined ? { parentUserId: options.parentUserId } : {}),
    ...(options.targetUserId !== undefined ? { targetUserId: options.targetUserId } : {}),
    ...(options.source !== undefined ? { source: options.source } : {}),
    ...(options.slotFamilyHash !== undefined ? { slotFamilyHash: options.slotFamilyHash } : {}),
  });
  if (!filter) return 0;

  bumpAccountRevocationPodEpoch();
  const reason = options.reason ?? COMPANION_REVOKED_WS_REASON;
  const closed = closeCompanionSocketsLocally(filter, options.bridges, reason);

  if (options.notifyPg !== false) {
    await publishCompanionRevocationTx(db, filter, reason).catch((err) => {
      logger.warn({ err, ...filter }, 'failed to publish pg_notify companion ws revocation');
    });
  }
  return closed;
}

function closeInactiveUserConnectionsForSet(
  targets: ReadonlySet<string>,
  bridges: readonly WsBridge[],
  reason: string,
): { browserSockets: number; daemons: number } {
  if (targets.size === 0) return { browserSockets: 0, daemons: 0 };
  let browserSockets = 0;
  let daemons = 0;
  browserSockets += globalTaskHub.closeInactiveUserSockets(targets);
  browserSockets += pushStreamHub.closeInactiveUsers(targets);
  browserSockets += remoteVoiceHub.closeInactiveUserSockets(targets);
  for (const bridge of bridges) {
    const closed = bridge.closeConnectionsOfUsers(targets, reason);
    browserSockets += closed.browserSockets;
    if (closed.daemon) daemons += 1;
  }
  return { browserSockets, daemons };
}

function closeAllUserConnectionsLocally(
  userId: string,
  bridges: Iterable<WsBridge> = WsBridge.getAll().values(),
  reason: string = userStatusDenialCode(USER_STATUS.DISABLED),
): AccountWatchResult {
  if (!userId) return { inactiveUsers: 0, browserSockets: 0, daemons: 0 };
  bumpAccountRevocationPodEpoch();
  const all = [...bridges];
  const closed = closeInactiveUserConnectionsForSet(new Set([userId]), all, reason);
  closed.browserSockets += closeCompanionSocketsLocally({ parentUserId: userId }, all, COMPANION_REVOKED_WS_REASON);
  return { inactiveUsers: 1, ...closed };
}

/**
 * Immediately close live browser sockets and SSE streams for a user whose session epoch advanced (e.g. password reset/change),
 * while preserving independent daemon connections. Other replicas learn via PG NOTIFY and periodic `closeConnectionsOfInactiveUsers` sweeps.
 */
export function evictStaleUserBrowserSockets(
  userId: string,
  sessionsValidAfter: number,
  bridges: Iterable<WsBridge> = WsBridge.getAll().values(),
  reason = 'session_revoked',
): number {
  if (!userId || sessionsValidAfter <= 0) return 0;
  bumpAccountRevocationPodEpoch();
  const all = [...bridges];
  const epochMap = new Map([[userId, sessionsValidAfter]]);
  let closed = 0;
  closed += globalTaskHub.closeBrowserSocketsForSessionReset(epochMap, reason);
  closed += pushStreamHub.closeSubscriptionsForSessionReset(epochMap);
  closed += remoteVoiceHub.closeBrowserSocketsForSessionReset(epochMap, reason);
  for (const bridge of all) {
    closed += bridge.closeBrowserSocketsForSessionReset(epochMap, reason);
  }
  const staleParentIats = new Set<number>();
  for (const entry of collectAllLiveCompanionConnections(all)) {
    if (
      entry.provenance.parentUserId === userId
      && typeof entry.provenance.parentIat === 'number'
      && entry.provenance.parentIat * 1000 < sessionsValidAfter
    ) {
      staleParentIats.add(entry.provenance.parentIat);
    }
  }
  for (const parentIat of staleParentIats) {
    closed += closeCompanionSocketsLocally({ parentUserId: userId, parentIat }, all, COMPANION_REVOKED_WS_REASON);
  }
  return closed;
}

/** Emit an account revocation PG NOTIFY within an active DB statement or transaction. */
export async function publishAccountRevocationTx(
  dbOrTx: Database,
  userId: string,
  kind: AccountRevocationKind,
  sessionsValidAfter = 0,
): Promise<void> {
  if (!userId) return;
  const payload = JSON.stringify({
    userId,
    kind,
    sessionsValidAfter,
  });
  await dbOrTx.execute('SELECT pg_notify($1, $2)', [ACCOUNT_REVOCATION_CHANNEL, payload]);
}

export type EnterpriseSchemaCheckStatus = 'compatible' | 'drained' | 'error';

/**
 * Re-check enterprise schema compatibility against the DB and trigger readiness drain
 * ONLY when this pod lacks the required plugin or falls outside DB `max_ee` bounds.
 * Distinguishes confirmed compatibility from transient DB errors so callers can retry.
 */
export async function checkEnterpriseSchemaStatus(db: Database): Promise<EnterpriseSchemaCheckStatus> {
  try {
    await checkEnterpriseSchemaAtStartup(db, getLoadedEnterpriseServerPlugin());
    return 'compatible';
  } catch (err) {
    if (err instanceof EnterpriseSchemaGuardError) {
      logger.warn({ code: err.code, message: err.message }, 'Enterprise schema compatibility check failed; requesting pod readiness drain');
      markEnterpriseDrainRequested();
      return 'drained';
    }
    logger.warn({ err }, 'Enterprise schema compatibility check failed transiently; will retry');
    return 'error';
  }
}

/**
 * Re-check enterprise schema compatibility against the DB and trigger readiness drain
 * ONLY when this pod lacks the required plugin or falls outside DB `max_ee` bounds.
 */
export async function checkEnterpriseSchemaOrDrain(db: Database): Promise<boolean> {
  return (await checkEnterpriseSchemaStatus(db)) !== 'drained';
}

/**
 * Revoke live connections for `userId` on this replica immediately and emit a cross-replica PG NOTIFY
 * (disable/delete closes browser, voice, task, SSE, and daemon connections; session_reset evicts browser & SSE sessions only).
 */
export async function revokeAccountEverywhere(
  db: Database,
  userId: string,
  options: RevokeAccountEverywhereOptions,
): Promise<void> {
  if (!userId) return;
  bumpAccountRevocationPodEpoch();
  if (options.kind === 'disable' || options.kind === 'delete') {
    await invalidateMachineAdmissionCacheAndNotify(db, {
      userId,
      reason: options.kind === 'delete' ? 'account_deleted' : 'account_disabled',
    }, { skipDbEpochBump: options.notifyPg === false });
    if (
      typeof getLoadedEnterpriseServerPlugin()?.composeEffectiveUserIdentity === 'function'
      && hasOnlineFullDaemonForUser(userId)
    ) {
      await stripComposedUserIdentityBeforeDisconnect(db, userId);
    }
    closeAllUserConnectionsLocally(userId, undefined, options.reason ?? userStatusDenialCode(USER_STATUS.DISABLED));
    void globalTaskHub.notifyAccessChanged(db, {}).catch(() => {});
  } else if (options.kind === 'password_must_change') {
    for (const bridge of WsBridge.getAll().values()) {
      bridge.closeTcpTunnelsForUsers(
        new Set([userId]),
        ACCOUNT_WS_CLOSE_CODE,
        options.reason ?? AUTH_ERROR_CODES.PASSWORD_CHANGE_REQUIRED,
      );
    }
  } else if ((options.sessionsValidAfter ?? 0) > 0) {
    evictStaleUserBrowserSockets(
      userId,
      options.sessionsValidAfter!,
      undefined,
      options.reason ?? 'session_revoked',
    );
  }

  if (options.notifyPg === false) return;
  await publishAccountRevocationTx(db, userId, options.kind, options.sessionsValidAfter ?? 0).catch((err) => {
    logger.warn({ err, userId, kind: options.kind }, 'failed to publish pg_notify account revocation');
  });
}

/** Close live SSE push streams whose backing API key was revoked or grace-expired. */
export async function closeRevokedPushStreams(
  db: Database,
  streamHub: PushStreamHub = pushStreamHub,
  now = Date.now(),
): Promise<number> {
  const live = streamHub.collectLiveCredentials();
  if (live.length === 0) return 0;

  const keyIds = new Set<string>();
  for (const { credential } of live) {
    if (credential.kind === 'api_key' && credential.keyId) keyIds.add(credential.keyId);
  }
  if (keyIds.size === 0) return 0;

  const rows = await db.query<{ id: string }>(
    `SELECT id FROM api_keys
      WHERE id = ANY($1::text[])
        AND (revoked_at IS NOT NULL OR (grace_expires_at IS NOT NULL AND grace_expires_at <= $2))`,
    [[...keyIds], now],
  );
  if (rows.length === 0) return 0;
  const invalidKeyIds = new Set(rows.map((r) => r.id));

  return streamHub.closeMatchingSubscriptions((_userId, sub) => (
    sub.credential?.kind === 'api_key' && invalidKeyIds.has(sub.credential.keyId)
  ));
}

/** Close the live connections of every connected user whose account is not active, revoked SSE push streams, and stale browser/SSE sockets whose session epoch advanced. Idempotent; safe to call from the disable route. */
export async function closeConnectionsOfInactiveUsers(
  db: Database,
  bridges: Iterable<WsBridge> = WsBridge.getAll().values(),
  _options?: { emailAuthEnabled?: boolean },
): Promise<AccountWatchResult> {
  const all = [...bridges];
  const live = new Set<string>();
  for (const bridge of all) bridge.collectLiveUserIds(live);
  globalTaskHub.collectLiveUserIds(live);
  pushStreamHub.collectLiveUserIds(live);
  remoteVoiceHub.collectLiveUserIds(live);
  if (live.size === 0) return { inactiveUsers: 0, browserSockets: 0, daemons: 0 };
  const liveIds = [...live];
  const inactive = await findInactiveUsers(db, liveIds);
  const result: AccountWatchResult = { inactiveUsers: inactive.size, browserSockets: 0, daemons: 0 };
  if (inactive.size > 0) {
    bumpAccountRevocationPodEpoch();
    const reason = userStatusDenialCode(USER_STATUS.DISABLED);
    const hasCompose = typeof getLoadedEnterpriseServerPlugin()?.composeEffectiveUserIdentity === 'function';
    const daemonUsers = hasCompose
      ? [...inactive].filter((uid) => hasOnlineFullDaemonForUser(uid, all))
      : [];
    const daemonUserSet = new Set(daemonUsers);
    const immediateCloseUsers = new Set([...inactive].filter((uid) => !daemonUserSet.has(uid)));
    if (immediateCloseUsers.size > 0) {
      const closed = closeInactiveUserConnectionsForSet(immediateCloseUsers, all, reason);
      result.browserSockets += closed.browserSockets;
      result.daemons += closed.daemons;
    }

    if (daemonUsers.length > 0) {
      // Shared worker pool (up to 8) + single absolute sweep deadline so a single slow user
      // never blocks idle slots from stripping and closing remaining users.
      const deadlineAt = Date.now() + IDENTITY_STRIP_PUSH_TIMEOUT_MS;
      const closedDaemonUsers = new Set<string>();
      let nextIndex = 0;
      const workerCount = Math.min(IDENTITY_STRIP_CONCURRENCY, daemonUsers.length);
      await Promise.allSettled(
        Array.from({ length: workerCount }, async () => {
          while (nextIndex < daemonUsers.length) {
            const budgetMs = deadlineAt - Date.now();
            if (budgetMs <= 0) break;
            const uid = daemonUsers[nextIndex++]!;
            try {
              await stripComposedUserIdentityBeforeDisconnect(db, uid, all, budgetMs);
            } finally {
              closedDaemonUsers.add(uid);
              const closed = closeInactiveUserConnectionsForSet(new Set([uid]), all, reason);
              result.browserSockets += closed.browserSockets;
              result.daemons += closed.daemons;
            }
          }
        }),
      );
      const unclosed = new Set(daemonUsers.filter((uid) => !closedDaemonUsers.has(uid)));
      if (unclosed.size > 0) {
        const closed = closeInactiveUserConnectionsForSet(unclosed, all, reason);
        result.browserSockets += closed.browserSockets;
        result.daemons += closed.daemons;
      }
    }
    logger.warn({ ...result }, 'closed live connections of accounts that may no longer act');
  }

  const revokedPushClosed = await closeRevokedPushStreams(db).catch((err) => {
    logger.warn({ err }, 'push stream credential watch failed');
    return 0;
  });
  if (inactive.size === 0 && revokedPushClosed > 0) {
    result.browserSockets += revokedPushClosed;
  }

  const activeLiveIds = liveIds.filter((id) => !inactive.has(id));
  const sessionValidAfters = await loadUserSessionValidAfters(db, activeLiveIds);
  if (sessionValidAfters.size > 0) {
    bumpAccountRevocationPodEpoch();
    let evicted = 0;
    evicted += globalTaskHub.closeBrowserSocketsForSessionReset(sessionValidAfters);
    evicted += pushStreamHub.closeSubscriptionsForSessionReset(sessionValidAfters);
    evicted += remoteVoiceHub.closeBrowserSocketsForSessionReset(sessionValidAfters);
    for (const bridge of all) {
      evicted += bridge.closeBrowserSocketsForSessionReset(sessionValidAfters);
    }
    if (evicted > 0) {
      result.browserSockets += evicted;
      logger.warn({ evictedBrowserSockets: evicted }, 'closed stale browser connections after session epoch advance');
    }
  }

  for (const bridge of all) {
    if (bridge.getActiveTcpTunnelSessionCount() > 0 || bridge.hasPendingTcpTunnelRegistrations()) {
      result.browserSockets += await bridge.revalidateTcpTunnelSessions(undefined, db);
    }
  }

  const liveCompanions = collectAllLiveCompanionConnections(all);
  if (liveCompanions.length > 0) {
    const uniqueEntries = new Map<string, LiveCompanionConnectionEntry>();
    for (const entry of liveCompanions) {
      const key = [
        entry.targetUserId,
        entry.provenance.parentUserId,
        entry.provenance.source,
        entry.provenance.slotFamilyHash ?? '',
        entry.provenance.parentIat ?? '',
        entry.targetIssuedAt ?? '',
      ].join('\0');
      if (!uniqueEntries.has(key)) uniqueEntries.set(key, entry);
    }
    const now = Date.now();
    let companionClosed = 0;
    for (const entry of uniqueEntries.values()) {
      const check = await tryVerifyCompanionAuthorization(db, {
        targetUserId: entry.targetUserId,
        parentUserId: entry.provenance.parentUserId,
        source: entry.provenance.source,
        ...(entry.provenance.slotFamilyHash ? { slotFamilyHash: entry.provenance.slotFamilyHash } : {}),
        ...(entry.provenance.parentIat !== undefined ? { parentIat: entry.provenance.parentIat } : {}),
        ...(entry.targetIssuedAt !== undefined ? { targetIat: entry.targetIssuedAt } : {}),
        now,
      });
      if (!check.ok) {
        if (check.reason === 'error') {
          logger.warn(
            { err: check.error, parentUserId: entry.provenance.parentUserId, targetUserId: entry.targetUserId },
            'companion authorization recheck errored; closing matching companion sockets fail-closed',
          );
        }
        bumpAccountRevocationPodEpoch();
        companionClosed += closeCompanionSocketsLocally(
          {
            parentUserId: entry.provenance.parentUserId,
            targetUserId: entry.targetUserId,
            source: entry.provenance.source,
            ...(entry.provenance.slotFamilyHash ? { slotFamilyHash: entry.provenance.slotFamilyHash } : {}),
            ...(entry.provenance.parentIat !== undefined ? { parentIat: entry.provenance.parentIat } : {}),
            ...(entry.targetIssuedAt !== undefined ? { targetIssuedAt: entry.targetIssuedAt } : {}),
          },
          all,
          COMPANION_REVOKED_WS_REASON,
        );
      }
    }
    if (companionClosed > 0) {
      result.browserSockets += companionClosed;
      logger.warn({ closedCompanionSockets: companionClosed }, 'closed companion sockets whose authorization expired or was revoked');
    }
  }
  return result;
}

export function handleAccountNotifyPayload(db: Database, payloadRaw?: string): void {
  bumpAccountRevocationPodEpoch();
  if (!payloadRaw) {
    invalidateMachineAdmissionCache(db, { all: true, reason: 'account_notify_empty' });
    void closeConnectionsOfInactiveUsers(db).catch(() => {});
    return;
  }
  try {
    const parsed = JSON.parse(payloadRaw) as {
      userId?: string;
      kind?: string;
      sessionsValidAfter?: number;
      parentUserId?: string;
      targetUserId?: string;
      source?: unknown;
      slotFamilyHash?: string;
      reason?: string;
    };
    if (parsed.kind === 'companion_revoke') {
      const filter = parseCompanionWsFilter({
        ...(parsed.parentUserId !== undefined ? { parentUserId: parsed.parentUserId } : {}),
        ...(parsed.targetUserId !== undefined ? { targetUserId: parsed.targetUserId } : {}),
        ...(parsed.source !== undefined ? { source: parsed.source } : {}),
        ...(parsed.slotFamilyHash !== undefined ? { slotFamilyHash: parsed.slotFamilyHash } : {}),
      });
      const reason = typeof parsed.reason === 'string' && parsed.reason.trim()
        ? parsed.reason.trim()
        : COMPANION_REVOKED_WS_REASON;
      if (filter) {
        closeCompanionSocketsLocally(filter, undefined, reason);
      }
      return;
    }
    const userId = typeof parsed.userId === 'string' ? parsed.userId.trim() : '';
    if (!userId) {
      void closeConnectionsOfInactiveUsers(db).catch(() => {});
      return;
    }
    if (parsed.kind === 'disable' || parsed.kind === 'delete') {
      invalidateMachineAdmissionCache(db, {
        userId,
        reason: parsed.kind === 'delete' ? 'account_deleted' : 'account_disabled',
      });
      if (
        typeof getLoadedEnterpriseServerPlugin()?.composeEffectiveUserIdentity !== 'function'
        || !hasOnlineFullDaemonForUser(userId)
      ) {
        closeAllUserConnectionsLocally(userId);
        void globalTaskHub.refreshLiveSubscriptions(db).catch(() => {});
        return;
      }
      void (async () => {
        try {
          await stripComposedUserIdentityBeforeDisconnect(db, userId);
        } finally {
          closeAllUserConnectionsLocally(userId);
          void globalTaskHub.refreshLiveSubscriptions(db).catch(() => {});
        }
      })();
      return;
    }
    if (parsed.kind === 'password_must_change') {
      for (const bridge of WsBridge.getAll().values()) {
        bridge.closeTcpTunnelsForUsers(
          new Set([userId]),
          ACCOUNT_WS_CLOSE_CODE,
          AUTH_ERROR_CODES.PASSWORD_CHANGE_REQUIRED,
        );
      }
      return;
    }
    if (parsed.kind === 'session_reset' && typeof parsed.sessionsValidAfter === 'number' && parsed.sessionsValidAfter > 0) {
      evictStaleUserBrowserSockets(userId, parsed.sessionsValidAfter);
      return;
    }
    void closeConnectionsOfInactiveUsers(db).catch(() => {});
  } catch {
    void closeConnectionsOfInactiveUsers(db).catch(() => {});
  }
}

/** Start the periodic check and PG LISTEN revocation/drain watcher; returns the stop function. Never keeps the process alive. */
export function startAccountConnectionWatch(
  db: Database,
  intervalMs: number = ACCOUNT_CONNECTION_WATCH_INTERVAL_MS,
  env: Partial<EnvConfig> = process.env,
): () => void {
  let stopped = false;
  let running = false;
  let listenerGeneration = 0;
  let listener: pg.Client | null = null;
  let reconnectTimer: ReturnType<typeof setTimeout> | null = null;
  let reconnectAttempts = 0;
  let pendingEnterpriseSchemaCheck = false;
  let schemaCheckInFlight = false;
  let schemaRetryTimer: ReturnType<typeof setTimeout> | null = null;
  let schemaRetryAttempts = 0;

  const clearSchemaRetryTimer = () => {
    if (schemaRetryTimer) {
      clearTimeout(schemaRetryTimer);
      schemaRetryTimer = null;
    }
  };

  const scheduleSchemaRetry = () => {
    if (stopped || schemaRetryTimer) return;
    const delay = Math.min(LISTEN_RECONNECT_MAX_MS, LISTEN_RECONNECT_INITIAL_MS * Math.pow(2, schemaRetryAttempts));
    schemaRetryAttempts = Math.min(schemaRetryAttempts + 1, 10);
    schemaRetryTimer = setTimeout(() => {
      schemaRetryTimer = null;
      if (!stopped && pendingEnterpriseSchemaCheck) {
        void runEnterpriseSchemaCheck();
      }
    }, delay);
    schemaRetryTimer.unref?.();
  };

  const runEnterpriseSchemaCheck = async (): Promise<void> => {
    if (stopped) return;
    if (schemaCheckInFlight) {
      pendingEnterpriseSchemaCheck = true;
      return;
    }
    schemaCheckInFlight = true;
    try {
      while (!stopped) {
        pendingEnterpriseSchemaCheck = false;
        const status = await checkEnterpriseSchemaStatus(db);
        if (status === 'drained') {
          pendingEnterpriseSchemaCheck = false;
          schemaRetryAttempts = 0;
          clearSchemaRetryTimer();
          return;
        }
        if (status === 'error') {
          pendingEnterpriseSchemaCheck = true;
          scheduleSchemaRetry();
          return;
        }
        schemaRetryAttempts = 0;
        clearSchemaRetryTimer();
        if (!pendingEnterpriseSchemaCheck) {
          return;
        }
      }
    } finally {
      schemaCheckInFlight = false;
    }
  };

  const runSweep = () => {
    if (stopped || running) return;
    running = true;
    const tasks: Array<Promise<unknown>> = [
      closeConnectionsOfInactiveUsers(db)
        .catch((err) => logger.warn({ err }, 'account connection watch failed (retried next tick)')),
    ];
    if (pendingEnterpriseSchemaCheck) {
      tasks.push(runEnterpriseSchemaCheck());
    }
    Promise.all(tasks).finally(() => { running = false; });
  };

  const timer = setInterval(runSweep, intervalMs);
  timer.unref?.();

  const connectionString = typeof env.DATABASE_URL === 'string' ? env.DATABASE_URL.trim() : '';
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
      const delay = Math.min(LISTEN_RECONNECT_MAX_MS, LISTEN_RECONNECT_INITIAL_MS * Math.pow(2, reconnectAttempts));
      reconnectAttempts = Math.min(reconnectAttempts + 1, 10);
      reconnectTimer = setTimeout(() => {
        reconnectTimer = null;
        void startListener();
      }, delay);
      reconnectTimer.unref?.();
    };

    try {
      const { default: driver } = await import('pg');
      if (!isCurrent()) return;
      client = new driver.Client({ connectionString, application_name: 'imcodes-account-watch' });
      listener = client;

      client.on('notification', (msg) => {
        if (!isCurrent() || listener !== client) return;
        if (msg.channel === ACCOUNT_REVOCATION_CHANNEL) {
          handleAccountNotifyPayload(db, msg.payload);
        } else if (msg.channel === ENTERPRISE_ACTIVATED_CHANNEL) {
          void runEnterpriseSchemaCheck();
        }
      });
      client.on('error', scheduleReconnect);
      client.on('end', scheduleReconnect);

      await client.connect();
      if (!isCurrent() || listener !== client) {
        await client.end().catch(() => {});
        return;
      }
      await client.query(`LISTEN ${ACCOUNT_REVOCATION_CHANNEL}`);
      await client.query(`LISTEN ${ENTERPRISE_ACTIVATED_CHANNEL}`);
      if (!isCurrent() || listener !== client) return;
      reconnectAttempts = 0;
      void Promise.all([
        closeConnectionsOfInactiveUsers(db),
        runEnterpriseSchemaCheck(),
      ]).catch((err) => {
        logger.warn({ err }, 'account connection watch catch-up sweep failed');
      });
    } catch (err) {
      logger.warn({ err }, 'Account watch PG LISTEN setup failed — retrying');
      scheduleReconnect();
    }
  };

  if (connectionString) {
    void startListener();
  }

  return () => {
    stopped = true;
    ++listenerGeneration;
    clearInterval(timer);
    clearSchemaRetryTimer();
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
