/**
 * Automatic same-project main-session discovery and persistent dismissal memory
 * for Quick-Collab agent rosters.
 *
 * Rules:
 * - Runs ONLY for navigable main (`role === 'brain'`) host sessions; never auto-populates
 *   sub-sessions or workers.
 * - Matches strictly same-project `main` sessions (including cross-server same-project Brains)
 *   on servers the user is authorized to access via `listAuthorizedCollabServersForUser`.
 * - Fails closed when host project metadata (`project_name` and `project_dir`) is missing.
 * - Never auto-adds sub-sessions, cross-project sessions, self, or dismissed targets.
 * - Respects `QUICK_COLLAB_LIMITS.MAX_AGENTS_PER_WINDOW` with deterministic ordering
 *   (online first, then serverId asc, then sessionKey asc) and `ON CONFLICT DO NOTHING`.
 * - All dismissal records are strictly scoped by `(user_id, host_server_id, host_session_key,
 *   target_server_id, target_session_key)`.
 */
import { randomUUID } from 'node:crypto';
import type { Database } from '../db/client.js';
import {
  canUserAccessCollabSession,
  listAuthorizedCollabServersForUser,
  loadDirectViewerDowngradedSessions,
  type CollabServerRecord,
} from '../security/collab-access.js';
import {
  buildCollabCallerProjectKeys,
  doesSessionMatchProject,
} from '../../../shared/cross-server-collab.js';
import { NODE_ROLE } from '../../../shared/remote-exec.js';
import { isNavigableMainSession } from '../../../shared/session-scope.js';
import { SUBSESSION_NAME_PREFIX } from '../../../shared/task-pair.js';
import {
  QUICK_COLLAB_ERRORS,
  QUICK_COLLAB_LIMITS,
  QUICK_COLLAB_TARGET_KINDS,
  isQuickCollabSubSessionKey,
  type QuickCollabTargetKind,
} from '../../../shared/quick-collab-agents.js';

interface HostSessionRow {
  id?: string;
  name: string;
  role: string | null;
  project_name: string | null;
  project_dir?: string | null;
}

interface TargetSessionRow {
  id: string;
  server_id: string;
  name: string;
  role: string | null;
  project_name: string | null;
  project_dir?: string | null;
}

interface ExistingAgentKeyRow {
  target_server_id: string;
  target_session_key: string;
  sort_order?: number;
}

interface DismissalKeyRow {
  target_server_id: string;
  target_session_key: string;
}

export interface EnsureSameProjectMainAgentsInput {
  userId: string;
  hostServerId: string;
  hostSessionKey: string;
  now: number;
  /** Optional live online resolver for deterministic ordering (online first). */
  resolveOnline?: (server: CollabServerRecord, now: number) => Promise<boolean>;
  /** Optional callback fired strictly AFTER commit when >= 1 new row was inserted. */
  onAdded?: (addedCount: number) => Promise<void>;
}

/**
 * Per-(userId, hostServerId, hostSessionKey) advisory lock key serializing all
 * roster mutations (auto-sync, manual add/update, approval-granted add, delete/remove)
 * without taking table-wide locks.
 */
export function quickCollabRosterLockKey(
  userId: string,
  hostServerId: string,
  hostSessionKey: string,
): string {
  return `quick_collab_roster:${userId}\x1f${hostServerId}\x1f${hostSessionKey}`;
}

export async function acquireQuickCollabRosterLock(
  tx: Pick<Database, 'query'>,
  userId: string,
  hostServerId: string,
  hostSessionKey: string,
): Promise<void> {
  await tx.query(
    'SELECT pg_advisory_xact_lock(hashtextextended($1, 0))',
    [quickCollabRosterLockKey(userId, hostServerId, hostSessionKey)],
  );
}

/**
 * Run a roster mutation inside a transaction holding the per-window advisory lock.
 * When `db` is already inside an outer transaction (for example the approval flow),
 * `db.transaction` reuses that transaction and acquires the same lock inside it.
 */
export async function withQuickCollabRosterLock<T>(
  db: Database,
  userId: string,
  hostServerId: string,
  hostSessionKey: string,
  fn: (tx: Database) => Promise<T>,
  options?: { inTransaction?: boolean },
): Promise<T> {
  if (options?.inTransaction) {
    await acquireQuickCollabRosterLock(db, userId, hostServerId, hostSessionKey);
    return fn(db);
  }
  return db.transaction(async (tx) => {
    await acquireQuickCollabRosterLock(tx, userId, hostServerId, hostSessionKey);
    return fn(tx);
  });
}

export async function ensureSameProjectMainQuickCollabAgents(
  db: Database,
  input: EnsureSameProjectMainAgentsInput,
): Promise<{ addedCount: number }> {
  const { userId, hostServerId, hostSessionKey, now, resolveOnline, onAdded } = input;
  if (!userId || !hostServerId || !hostSessionKey) {
    return { addedCount: 0 };
  }
  if (isQuickCollabSubSessionKey(hostSessionKey)) {
    return { addedCount: 0 };
  }

  // Phase 1 (outside lock): validate host, discover authorized same-project main candidates.
  const hostRow = await db.queryOne<HostSessionRow>(
    `SELECT id, name, role, project_name, project_dir
       FROM sessions
      WHERE server_id = $1 AND name = $2
      LIMIT 1`,
    [hostServerId, hostSessionKey],
  );
  if (!hostRow || !isNavigableMainSession({ name: hostRow.name, role: hostRow.role })) {
    return { addedCount: 0 };
  }

  const hostKeys = buildCollabCallerProjectKeys({
    projectName: hostRow.project_name,
    projectRoot: hostRow.project_dir,
  });
  if (hostKeys.length === 0) {
    return { addedCount: 0 };
  }

  const accesses = await listAuthorizedCollabServersForUser(db, userId, null, now);
  if (accesses.length === 0) {
    return { addedCount: 0 };
  }

  interface CandidateToInsert {
    targetServerId: string;
    targetSessionKey: string;
    targetSessionId: string;
    online: boolean;
  }
  const candidates: CandidateToInsert[] = [];

  for (const access of accesses) {
    const server = access.server;
    if (server.revoked_at != null || server.node_role === NODE_ROLE.CONTROLLED) continue;

    const isFull = access.accessKind === 'owner' || access.accessKind === 'server_member';
    const viewerDowngrades = isFull
      ? undefined
      : await loadDirectViewerDowngradedSessions(db, server.id, userId, now);

    const sessions = await db.query<TargetSessionRow>(
      `SELECT id, server_id, name, role, project_name, project_dir
         FROM sessions
        WHERE server_id = $1
          AND NOT starts_with(name, $2)
        ORDER BY created_at ASC`,
      [server.id, SUBSESSION_NAME_PREFIX],
    );

    let serverOnline: boolean | null = null;
    for (const s of sessions) {
      if (isQuickCollabSubSessionKey(s.name)) continue;
      if (!isNavigableMainSession({ name: s.name, role: s.role })) continue;
      if (server.id === hostServerId && s.name === hostSessionKey) continue;

      if (!doesSessionMatchProject({ projectName: s.project_name, projectDir: s.project_dir }, hostKeys)) {
        continue;
      }

      const allowed = isFull
        ? true
        : await canUserAccessCollabSession(db, access, userId, s.name, now, viewerDowngrades);
      if (!allowed) continue;

      if (serverOnline === null) {
        serverOnline = resolveOnline
          ? await resolveOnline(server, now)
          : server.status === 'online';
      }
      candidates.push({
        targetServerId: server.id,
        targetSessionKey: s.name,
        targetSessionId: s.id,
        online: serverOnline,
      });
    }
  }

  if (candidates.length === 0) {
    return { addedCount: 0 };
  }

  candidates.sort((a, b) => {
    if (a.online !== b.online) return a.online ? -1 : 1;
    const srvCmp = a.targetServerId.localeCompare(b.targetServerId);
    if (srvCmp !== 0) return srvCmp;
    return a.targetSessionKey.localeCompare(b.targetSessionKey);
  });

  // Phase 2 (under per-window transaction advisory lock): re-read roster + dismissals, then insert.
  const addedCount = await withQuickCollabRosterLock(
    db,
    userId,
    hostServerId,
    hostSessionKey,
    async (tx) => {
      const existingRows = await tx.query<ExistingAgentKeyRow>(
        `SELECT target_server_id, target_session_key, sort_order
           FROM quick_collab_agents
          WHERE user_id = $1
            AND host_server_id = $2
            AND host_session_key = $3`,
        [userId, hostServerId, hostSessionKey],
      );
      const remaining = QUICK_COLLAB_LIMITS.MAX_AGENTS_PER_WINDOW - existingRows.length;
      if (remaining <= 0) {
        return 0;
      }

      const existingSet = new Set(existingRows.map((r) => `${r.target_server_id}\0${r.target_session_key}`));
      let nextSortOrder = existingRows.reduce((max, r) => Math.max(max, Number(r.sort_order ?? 0) + 1), 0);

      const dismissedRows = await tx.query<DismissalKeyRow>(
        `SELECT target_server_id, target_session_key
           FROM quick_collab_agent_dismissals
          WHERE user_id = $1
            AND host_server_id = $2
            AND host_session_key = $3`,
        [userId, hostServerId, hostSessionKey],
      );
      const dismissedSet = new Set(dismissedRows.map((r) => `${r.target_server_id}\0${r.target_session_key}`));

      const toInsert = candidates
        .filter((cand) => {
          const pairKey = `${cand.targetServerId}\0${cand.targetSessionKey}`;
          return !existingSet.has(pairKey) && !dismissedSet.has(pairKey);
        })
        .slice(0, remaining);

      let insertedInTx = 0;
      for (const cand of toInsert) {
        const id = `qca_${randomUUID()}`;
        const inserted = await tx.queryOne<{ id: string }>(
          `INSERT INTO quick_collab_agents (
             id, user_id, host_server_id, host_session_key,
             target_server_id, target_session_key, target_session_id,
             target_kind, custom_alias, sort_order, created_at, updated_at
           )
           SELECT $1::text, $2::text, $3::text, $4::text, $5::text, $6::text, $7::text, $8::text, $9::text, $10::integer, $11::bigint, $11::bigint
            WHERE (
              SELECT COUNT(*)
                FROM quick_collab_agents
               WHERE user_id = $2::text
                 AND host_server_id = $3::text
                 AND host_session_key = $4::text
            ) < $12::integer
              AND NOT EXISTS (
                SELECT 1
                  FROM quick_collab_agent_dismissals
                 WHERE user_id = $2::text
                   AND host_server_id = $3::text
                   AND host_session_key = $4::text
                   AND target_server_id = $5::text
                   AND target_session_key = $6::text
              )
           ON CONFLICT (user_id, host_server_id, host_session_key, target_server_id, target_session_key)
           DO NOTHING
           RETURNING id`,
          [
            id,
            userId,
            hostServerId,
            hostSessionKey,
            cand.targetServerId,
            cand.targetSessionKey,
            cand.targetSessionId,
            QUICK_COLLAB_TARGET_KINDS.MAIN,
            null,
            nextSortOrder,
            now,
            QUICK_COLLAB_LIMITS.MAX_AGENTS_PER_WINDOW,
          ],
        );
        if (inserted) {
          insertedInTx += 1;
          nextSortOrder += 1;
        }
      }
      return insertedInTx;
    },
  );

  // Broadcast strictly AFTER commit.
  if (addedCount > 0 && onAdded) {
    await onAdded(addedCount);
  }
  return { addedCount };
}

export async function recordQuickCollabAgentDismissal(
  db: Pick<Database, 'execute'>,
  input: {
    userId: string;
    hostServerId: string;
    hostSessionKey: string;
    targetServerId: string;
    targetSessionKey: string;
    now: number;
  },
): Promise<void> {
  await db.execute(
    `INSERT INTO quick_collab_agent_dismissals (
       user_id, host_server_id, host_session_key, target_server_id, target_session_key, dismissed_at
     ) VALUES ($1, $2, $3, $4, $5, $6)
     ON CONFLICT (user_id, host_server_id, host_session_key, target_server_id, target_session_key)
     DO UPDATE SET dismissed_at = EXCLUDED.dismissed_at`,
    [
      input.userId,
      input.hostServerId,
      input.hostSessionKey,
      input.targetServerId,
      input.targetSessionKey,
      input.now,
    ],
  );
}

export async function clearQuickCollabAgentDismissal(
  db: Pick<Database, 'execute'>,
  input: {
    userId: string;
    hostServerId: string;
    hostSessionKey: string;
    targetServerId: string;
    targetSessionKey: string;
  },
): Promise<void> {
  await db.execute(
    `DELETE FROM quick_collab_agent_dismissals
      WHERE user_id = $1
        AND host_server_id = $2
        AND host_session_key = $3
        AND target_server_id = $4
        AND target_session_key = $5`,
    [
      input.userId,
      input.hostServerId,
      input.hostSessionKey,
      input.targetServerId,
      input.targetSessionKey,
    ],
  );
}

export interface PersistedQuickCollabAgentRow {
  id: string;
  user_id: string;
  host_server_id: string;
  host_session_key: string;
  target_server_id: string;
  target_session_key: string;
  target_session_id: string | null;
  target_kind: QuickCollabTargetKind;
  custom_alias: string | null;
  sort_order: number;
  created_at: string | number;
  updated_at: string | number;
}

export type AddOrUpdateQuickCollabAgentResult<TRow extends PersistedQuickCollabAgentRow> =
  | { ok: true; row: TRow; duplicated: boolean }
  | { ok: false; status: 400; error: string; message: string };

/**
 * Atomically add or update a quick-collab agent inside the per-window advisory lock,
 * enforcing `MAX_AGENTS_PER_WINDOW`, handling unique conflicts cleanly via re-read+update,
 * and clearing any prior dismissal record in the same transaction.
 */
export async function addOrUpdateQuickCollabAgentTx<TRow extends PersistedQuickCollabAgentRow>(
  db: Database,
  input: {
    userId: string;
    hostServerId: string;
    hostSessionKey: string;
    targetServerId: string;
    targetSessionKey: string;
    targetSessionId: string | null;
    targetKind: QuickCollabTargetKind;
    customAlias: string | null;
    now: number;
    inTransaction?: boolean;
  },
): Promise<AddOrUpdateQuickCollabAgentResult<TRow>> {
  const {
    userId,
    hostServerId,
    hostSessionKey,
    targetServerId,
    targetSessionKey,
    targetSessionId,
    targetKind,
    customAlias,
    now,
    inTransaction = false,
  } = input;

  const updateAndClear = async (tx: Database, existing: TRow): Promise<{ ok: true; row: TRow; duplicated: true }> => {
    const updated = await tx.queryOne<TRow>(
      `UPDATE quick_collab_agents
          SET custom_alias = $1,
              target_session_id = COALESCE($2, target_session_id),
              updated_at = $3
        WHERE id = $4
        RETURNING *`,
      [customAlias ?? existing.custom_alias, targetSessionId, now, existing.id],
    );
    await clearQuickCollabAgentDismissal(tx, {
      userId,
      hostServerId,
      hostSessionKey,
      targetServerId,
      targetSessionKey,
    });
    return { ok: true, row: updated ?? existing, duplicated: true };
  };

  return withQuickCollabRosterLock(
    db,
    userId,
    hostServerId,
    hostSessionKey,
    async (tx) => {
      const existing = await tx.queryOne<TRow>(
        `SELECT *
           FROM quick_collab_agents
          WHERE user_id = $1
            AND host_server_id = $2
            AND host_session_key = $3
            AND target_server_id = $4
            AND target_session_key = $5
          LIMIT 1`,
        [userId, hostServerId, hostSessionKey, targetServerId, targetSessionKey],
      );
      if (existing) {
        return updateAndClear(tx, existing);
      }

      const countRow = await tx.queryOne<{ cnt: number | string }>(
        `SELECT COUNT(*) AS cnt
           FROM quick_collab_agents
          WHERE user_id = $1
            AND host_server_id = $2
            AND host_session_key = $3`,
        [userId, hostServerId, hostSessionKey],
      );
      const countBefore = Number(countRow?.cnt ?? 0);
      if (countBefore >= QUICK_COLLAB_LIMITS.MAX_AGENTS_PER_WINDOW) {
        return {
          ok: false,
          status: 400,
          error: QUICK_COLLAB_ERRORS.LIMIT_EXCEEDED,
          message: `Maximum ${QUICK_COLLAB_LIMITS.MAX_AGENTS_PER_WINDOW} quick-collab agents per window`,
        };
      }

      const id = `qca_${randomUUID()}`;
      const inserted = await tx.queryOne<TRow>(
        `INSERT INTO quick_collab_agents (
           id, user_id, host_server_id, host_session_key,
           target_server_id, target_session_key, target_session_id,
           target_kind, custom_alias, sort_order, created_at, updated_at
         ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $11)
         ON CONFLICT (user_id, host_server_id, host_session_key, target_server_id, target_session_key)
         DO NOTHING
         RETURNING *`,
        [
          id,
          userId,
          hostServerId,
          hostSessionKey,
          targetServerId,
          targetSessionKey,
          targetSessionId,
          targetKind,
          customAlias,
          countBefore,
          now,
        ],
      );
      if (!inserted) {
        const raceExisting = await tx.queryOne<TRow>(
          `SELECT *
             FROM quick_collab_agents
            WHERE user_id = $1
              AND host_server_id = $2
              AND host_session_key = $3
              AND target_server_id = $4
              AND target_session_key = $5
            LIMIT 1`,
          [userId, hostServerId, hostSessionKey, targetServerId, targetSessionKey],
        );
        if (!raceExisting) {
          return {
            ok: false,
            status: 400,
            error: QUICK_COLLAB_ERRORS.LIMIT_EXCEEDED,
            message: `Maximum ${QUICK_COLLAB_LIMITS.MAX_AGENTS_PER_WINDOW} quick-collab agents per window`,
          };
        }
        return updateAndClear(tx, raceExisting);
      }

      await clearQuickCollabAgentDismissal(tx, {
        userId,
        hostServerId,
        hostSessionKey,
        targetServerId,
        targetSessionKey,
      });
      return { ok: true, row: inserted, duplicated: false };
    },
    { inTransaction },
  );
}

/**
 * Atomically delete a quick-collab agent and record its dismissal memory inside
 * the per-window advisory lock. Dismissal write failure rolls back the deletion.
 */
export async function removeQuickCollabAgentWithDismissal(
  db: Database,
  input: {
    id: string;
    userId: string;
    hostServerId: string;
    hostSessionKey: string;
    now: number;
  },
): Promise<{
  id: string;
  host_server_id: string;
  host_session_key: string;
  target_server_id: string;
  target_session_key: string;
} | null> {
  const { id, userId, hostServerId, hostSessionKey, now } = input;
  return withQuickCollabRosterLock(
    db,
    userId,
    hostServerId,
    hostSessionKey,
    async (tx) => {
      const removed = await tx.queryOne<{
        id: string;
        host_server_id: string;
        host_session_key: string;
        target_server_id: string;
        target_session_key: string;
      }>(
        `DELETE FROM quick_collab_agents
          WHERE id = $1
            AND user_id = $2
            AND host_server_id = $3
            AND host_session_key = $4
          RETURNING id, host_server_id, host_session_key, target_server_id, target_session_key`,
        [id, userId, hostServerId, hostSessionKey],
      );
      if (!removed) return null;
      await recordQuickCollabAgentDismissal(tx, {
        userId,
        hostServerId: removed.host_server_id,
        hostSessionKey: removed.host_session_key,
        targetServerId: removed.target_server_id,
        targetSessionKey: removed.target_session_key,
        now,
      });
      return removed;
    },
  );
}
