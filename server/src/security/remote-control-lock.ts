import type { Database } from '../db/client.js';
import { WsBridge } from '../ws/bridge.js';

export interface RemoteControlLockOptions {
  inTransaction?: boolean;
  now?: number;
}

function isUndefinedTableError(err: unknown): boolean {
  if (!err || typeof err !== 'object') return false;
  const record = err as { code?: unknown; cause?: { code?: unknown } };
  return record.code === '42P01' || record.cause?.code === '42P01';
}

async function queryOptionalExists(
  db: Database,
  sql: string,
  params: unknown[],
  savepointName: string,
  inTransaction: boolean,
): Promise<boolean> {
  if (inTransaction) {
    await db.execute(`SAVEPOINT ${savepointName}`);
    try {
      const row = await db.queryOne<{ hit: number }>(sql, params);
      await db.execute(`RELEASE SAVEPOINT ${savepointName}`);
      return row !== null;
    } catch (err) {
      await db.execute(`ROLLBACK TO SAVEPOINT ${savepointName}`).catch(() => {});
      await db.execute(`RELEASE SAVEPOINT ${savepointName}`).catch(() => {});
      if (isUndefinedTableError(err)) return false;
      throw err;
    }
  }
  try {
    const row = await db.queryOne<{ hit: number }>(sql, params);
    return row !== null;
  } catch (err) {
    if (isUndefinedTableError(err)) return false;
    throw err;
  }
}

/**
 * Returns true if any active remote-desktop session, route, or unconsumed
 * attended-consent approval exists for a host/server owned by `userId`.
 * Checks fast in-memory WsBridge state first, then authoritative DB tables.
 * Gracefully degrades when optional remote-desktop tables are absent in
 * partial/older schemas without aborting an active transaction.
 */
export async function isRemoteControlActiveForUser(
  db: Database,
  userId: string,
  opts?: RemoteControlLockOptions,
): Promise<boolean> {
  if (!userId) return false;
  if (WsBridge.hasActiveRemoteDesktopForUser(userId)) {
    return true;
  }

  const now = opts?.now ?? Date.now();
  const inTx = opts?.inTransaction === true;

  // 1. Live or admitting guest sessions on non-revoked hosts owned by userId.
  const hasGuestSession = await queryOptionalExists(
    db,
    `SELECT 1 AS hit
       FROM remote_desktop_guest_sessions gs
       JOIN remote_desktop_hosts h ON h.id = gs.host_id
      WHERE h.owner_user_id = $1
        AND gs.state IN ('admitting', 'active')
        AND gs.closed_at IS NULL
        AND (gs.absolute_expires_at IS NULL OR gs.absolute_expires_at > $2)
        AND EXISTS (
          SELECT 1
            FROM remote_desktop_host_endpoints e
            JOIN servers s ON s.id = e.server_id
           WHERE e.host_id = h.id
             AND s.user_id = $1
             AND s.revoked_at IS NULL
        )
      LIMIT 1`,
    [userId, now],
    'sp_rc_lock_guest',
    inTx,
  );
  if (hasGuestSession) return true;

  // 2. Live or admitting host routes on non-revoked hosts/endpoints owned by userId.
  //    Distinguish independent account routes from guest routes so a paired expired
  //    or closed guest session cannot re-lock the owner while async cleanup lags.
  const hasHostRoute = await queryOptionalExists(
    db,
    `SELECT 1 AS hit
       FROM remote_desktop_host_routes hr
       JOIN remote_desktop_hosts h ON h.id = hr.host_id
  LEFT JOIN servers s ON s.id = hr.execution_server_id
  LEFT JOIN remote_desktop_guest_sessions gs ON gs.id = hr.guest_session_id
      WHERE h.owner_user_id = $1
        AND hr.state IN ('admitting', 'active')
        AND hr.closed_at IS NULL
        AND (
          (hr.execution_server_id IS NOT NULL AND s.user_id = $1 AND s.revoked_at IS NULL)
          OR (
            hr.execution_server_id IS NULL
            AND EXISTS (
              SELECT 1
                FROM remote_desktop_host_endpoints e
                JOIN servers es ON es.id = e.server_id
               WHERE e.host_id = h.id
                 AND es.user_id = $1
                 AND es.revoked_at IS NULL
            )
          )
        )
        AND (
          (hr.actor_source = 'account' AND hr.guest_session_id IS NULL)
          OR (
            hr.guest_session_id IS NOT NULL
            AND gs.id IS NOT NULL
            AND gs.host_id = hr.host_id
            AND gs.state IN ('admitting', 'active')
            AND gs.closed_at IS NULL
            AND (gs.absolute_expires_at IS NULL OR gs.absolute_expires_at > $2)
          )
        )
      LIMIT 1`,
    [userId, now],
    'sp_rc_lock_route',
    inTx,
  );
  if (hasHostRoute) return true;

  // 3. Pending or approved unconsumed, unexpired attended-consent prompts.
  return queryOptionalExists(
    db,
    `SELECT 1 AS hit
       FROM remote_desktop_attended_consents ac
       JOIN remote_desktop_hosts h ON h.id = ac.host_id
       JOIN servers s ON s.id = ac.execution_server_id
      WHERE h.owner_user_id = $1
        AND s.user_id = $1
        AND s.revoked_at IS NULL
        AND ac.state IN ('pending', 'approved')
        AND ac.consumed_at IS NULL
        AND ac.deadline_at > $2
      LIMIT 1`,
    [userId, now],
    'sp_rc_lock_consent',
    inTx,
  );
}
