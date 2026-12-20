import { randomUUID } from 'node:crypto';
import { MEMORY_RETIREMENT_ALREADY_DELETED } from '../../../shared/memory-scope.js';
import type { Database } from '../db/client.js';
import { getClusterPubSubBus, getLoadedEnterpriseServerPlugin } from '../enterprise-host.js';
import { isSharedProjectionScope } from '../memory/scope-policy.js';
import { expandTeamWithDescendants } from '../security/effective-team-membership.js';
import { getPodIdentity } from './pod-identity.js';
import logger from './logger.js';
import { WsBridge } from '../ws/bridge.js';
import {
  SHARED_CONTEXT_ACL_NOTIFY_CHANNEL,
  wakeActiveSharedContextAclConsumers,
  type SharedContextAclPodNotification,
} from '../ws/daemon-pod-rebalance.js';
import {
  lookupExactSharedProjectEnrollment,
  resolveSharedMemoryReadScope,
  verifySharedProjectionReadAccess,
} from './shared-context-auth.js';

export type RetireMemoryAction = 'archive' | 'delete' | 'supersede';

export interface RetireSharedContextProjectionParams {
  memoryId: string;
  action: RetireMemoryAction;
  supersededById?: string;
  allowIdempotentSupersedeRetry?: boolean;
  reason?: string | null;
  actorUserId: string;
  userId: string;
  isParticipantDaemon?: boolean;
  expectedProjectId?: string;
  expectedScope?: string;
  requiredEnterpriseId?: string;
  skipFallbackTeamRoleCheckWhenEnterpriseScoped?: boolean;
}

export type RetireSharedContextProjectionOutcome =
  | {
      ok: true;
      enterpriseId: string | null;
      workspaceId: string | null;
      scope: string;
      projectId: string;
      status: 'archived' | 'deleted';
      changed?: boolean;
      originServerId?: string;
    }
  | {
      ok: false;
      status: 403 | 404 | 409;
      body: { error: string };
    };

type LockedProjectionRow = {
  id: string;
  server_id: string;
  scope: string;
  enterprise_id: string | null;
  workspace_id: string | null;
  user_id: string | null;
  project_id: string;
  status: string | null;
  origin: string | null;
};

async function deleteProjectionAndEmbedding(tx: Database, projectionId: string): Promise<void> {
  await tx.execute(
    `DELETE FROM shared_context_embeddings
      WHERE source_kind = 'projection'
        AND source_id = $1`,
    [projectionId],
  );
  await tx.execute(
    'DELETE FROM shared_context_projections WHERE id = $1',
    [projectionId],
  );
}

export async function deletePersonalMemoryProjection(db: Database, userId: string, projectionId: string): Promise<boolean> {
  return db.transaction(async (tx) => {
    const row = await tx.queryOne<{ id: string }>(
      `SELECT id
         FROM shared_context_projections
        WHERE id = $1
          AND scope = 'personal'
          AND user_id = $2
        FOR UPDATE`,
      [projectionId, userId],
    );
    if (!row) return false;
    await deleteProjectionAndEmbedding(tx, projectionId);
    return true;
  });
}

async function authorizeRowForRetirement(
  tx: Database,
  row: LockedProjectionRow,
  params: RetireSharedContextProjectionParams,
  hookAction: 'retire' | 'delete' | 'supersede',
): Promise<{ ok: true } | { ok: false; status: 403 | 404; error: string }> {
  const plugin = getLoadedEnterpriseServerPlugin();
  if (row.scope === 'personal') {
    if (params.requiredEnterpriseId) {
      return { ok: false, status: 404, error: 'not_found' };
    }
    if (params.isParticipantDaemon || row.user_id !== params.actorUserId) {
      return { ok: false, status: 404, error: 'not_found' };
    }
    if (plugin?.authorizeSharedMemoryMutation) {
      const decision = await plugin.authorizeSharedMemoryMutation(tx, {
        userId: params.userId,
        actorUserId: params.actorUserId,
        action: hookAction,
        scope: row.scope,
        enterpriseId: row.enterprise_id,
        workspaceId: row.workspace_id,
        projectId: row.project_id,
        targetOwnerUserId: row.user_id,
        origin: row.origin,
      });
      if (!decision.allowed) {
        return { ok: false, status: decision.status === 409 ? 403 : decision.status, error: decision.error };
      }
    }
    return { ok: true };
  }

  if (!row.enterprise_id || !isSharedProjectionScope(row.scope)) {
    return { ok: false, status: 404, error: 'not_found' };
  }
  if (params.requiredEnterpriseId && row.enterprise_id !== params.requiredEnterpriseId) {
    return { ok: false, status: 404, error: 'not_found' };
  }

  if (plugin?.authorizeSharedMemoryMutation) {
    const decision = await plugin.authorizeSharedMemoryMutation(tx, {
      userId: params.userId,
      actorUserId: params.actorUserId,
      action: hookAction,
      scope: row.scope,
      enterpriseId: row.enterprise_id,
      workspaceId: row.workspace_id,
      projectId: row.project_id,
      targetOwnerUserId: row.user_id,
      origin: row.origin,
    });
    if (!decision.allowed) {
      return { ok: false, status: decision.status === 409 ? 403 : decision.status, error: decision.error };
    }
  } else if (!params.skipFallbackTeamRoleCheckWhenEnterpriseScoped) {
    const member = await tx.queryOne<{ role: string }>(
      'SELECT role FROM team_members WHERE team_id = $1 AND user_id = $2',
      [row.enterprise_id, params.actorUserId],
    );
    if (!member) {
      return { ok: false, status: 404, error: 'not_found' };
    }
    const isAdminOrOwner = member.role === 'owner' || member.role === 'admin';
    const isAuthor = row.user_id !== null && row.user_id === params.actorUserId;
    if (!isAdminOrOwner && !isAuthor) {
      return { ok: false, status: 403, error: 'forbidden' };
    }
  }

  const readScope = await resolveSharedMemoryReadScope(tx, {
    userId: params.userId,
    actorUserId: params.actorUserId,
    enterpriseId: row.enterprise_id,
    projectId: row.project_id,
    requestedScopes: [row.scope],
  });
  const managed = readScope.isManagedEnterprise(row.enterprise_id);
  const authorized = managed
    ? readScope.canAccessRow({
        id: row.id,
        scope: row.scope,
        enterpriseId: row.enterprise_id,
        workspaceId: row.workspace_id,
        userId: row.user_id,
        projectId: row.project_id,
        status: row.status,
      })
    : Boolean(await tx.queryOne<{ role: string }>(
        'SELECT role FROM team_members WHERE team_id = $1 AND user_id = $2',
        [row.enterprise_id, params.actorUserId],
      ));
  if (!authorized) {
    return { ok: false, status: 404, error: 'not_found' };
  }

  return { ok: true };
}

export async function lockSharedProjectionsByIdsInOrder(
  tx: Database,
  ids: readonly string[],
): Promise<LockedProjectionRow[]> {
  const sortedIds = Array.from(new Set(ids.map((id) => id.trim()).filter(Boolean)))
    .sort((a, b) => a.localeCompare(b));
  if (sortedIds.length === 0) return [];
  return await tx.query<LockedProjectionRow>(
    `SELECT id, server_id, scope, enterprise_id, workspace_id, user_id, project_id, status, origin, superseded_by_id
     FROM shared_context_projections
     WHERE id = ANY($1::text[])
     ORDER BY id ASC
     FOR UPDATE`,
    [sortedIds],
  );
}

export async function retireSharedContextProjectionInTx(
  tx: Database,
  params: RetireSharedContextProjectionParams,
): Promise<RetireSharedContextProjectionOutcome> {
  const { memoryId, action, supersededById, reason = null, actorUserId } = params;
  const lockIds = action === 'supersede' && supersededById
    ? [memoryId, supersededById]
    : [memoryId];
  const now = Date.now();
  const hookAction = action === 'archive' ? 'retire' : action;

  const locked = await lockSharedProjectionsByIdsInOrder(tx, lockIds);
  const target = locked.find((row) => row.id === memoryId);
  if (!target) {
    return { ok: false, status: 404, body: { error: 'not_found' } };
  }

  if ((params.expectedProjectId !== undefined && target.project_id !== params.expectedProjectId)
    || (params.expectedScope !== undefined && target.scope !== params.expectedScope)) {
    return { ok: false, status: 404, body: { error: 'not_found' } };
  }

  const targetAuth = await authorizeRowForRetirement(tx, target, params, hookAction);
  if (!targetAuth.ok) {
    return { ok: false, status: targetAuth.status, body: { error: targetAuth.error } };
  }

  if ((target.status ?? 'active') === 'deleted' && action !== 'delete') {
    return { ok: false, status: 409, body: { error: MEMORY_RETIREMENT_ALREADY_DELETED } };
  }
  if ((action === 'archive' && target.status === 'archived') || (action === 'delete' && target.status === 'deleted')) {
    return {
      ok: true,
      enterpriseId: target.enterprise_id,
      workspaceId: target.workspace_id,
      scope: target.scope,
      projectId: target.project_id,
      status: action === 'archive' ? 'archived' : 'deleted',
      changed: false,
    };
  }

  if (action === 'supersede') {
    const replacement = supersededById ? locked.find((row) => row.id === supersededById) : undefined;
    const isIdempotentRetry = Boolean(
      params.allowIdempotentSupersedeRetry === true
      && supersededById
      && (target.status ?? 'active') === 'archived'
      && (target as LockedProjectionRow & { superseded_by_id?: string | null }).superseded_by_id === supersededById
      && replacement
      && (replacement.status ?? 'active') === 'active',
    );
    if ((target.status ?? 'active') !== 'active' && !isIdempotentRetry) {
      return { ok: false, status: 409, body: { error: 'target_not_active' } };
    }
    if (!replacement || (replacement.status ?? 'active') !== 'active') {
      return { ok: false, status: 409, body: { error: 'replacement_not_active' } };
    }
    const sameNamespace =
      replacement.scope === target.scope
      && (replacement.enterprise_id ?? null) === (target.enterprise_id ?? null)
      && (replacement.workspace_id ?? null) === (target.workspace_id ?? null)
      && replacement.project_id === target.project_id
      && (target.scope !== 'personal' || (replacement.user_id ?? null) === (target.user_id ?? null));
    if (!sameNamespace) {
      return { ok: false, status: 409, body: { error: 'replacement_namespace_mismatch' } };
    }
    const replacementReadable = await verifySharedProjectionReadAccess(tx, {
      ownerUserId: params.userId,
      actorUserId: params.actorUserId,
      projectId: replacement.project_id,
      forRawSources: false,
    }, replacement);
    if (!replacementReadable) {
      return { ok: false, status: 404, body: { error: 'not_found' } };
    }
    if (target.scope !== 'personal') {
      const enrollmentCheck = target.enterprise_id
        ? await lookupExactSharedProjectEnrollment(tx, {
            enterpriseId: target.enterprise_id,
            canonicalRepoId: target.project_id,
            requestedWorkspaceId: target.workspace_id,
            requestedScope: target.scope,
            strictWorkspaceMatch: true,
          })
        : { enrollment: null, hasAnyRepoEnrollment: false, scopeMismatch: false };
      if (
        !enrollmentCheck.enrollment
        || enrollmentCheck.enrollment.status !== 'active'
        || enrollmentCheck.scopeMismatch
      ) {
        return { ok: false, status: 409, body: { error: 'project_enrollment_inactive' } };
      }
    }
    if (isIdempotentRetry) {
      return {
        ok: true,
        enterpriseId: target.enterprise_id,
        workspaceId: target.workspace_id,
        scope: target.scope,
        projectId: target.project_id,
        status: 'archived',
      };
    }

    // Supersede retires the old projection to 'archived' with pointer and wipes both child tables.
    await tx.execute('DELETE FROM shared_context_records WHERE projection_id = $1', [memoryId]);
    await tx.execute("DELETE FROM shared_context_embeddings WHERE source_kind = 'projection' AND source_id = $1", [memoryId]);
    await tx.execute(
      `UPDATE shared_context_projections
       SET status = 'archived',
           superseded_by_id = $1,
           retired_by_user_id = $2,
           retire_reason = $3,
           retired_at = $4,
           updated_at = $4
       WHERE id = $5`,
      [supersededById, actorUserId, reason, now, memoryId],
    );
    return {
      ok: true,
      enterpriseId: target.enterprise_id,
      workspaceId: target.workspace_id,
      scope: target.scope,
      projectId: target.project_id,
      status: 'archived',
    };
  }

  if (action === 'delete') {
    await tx.execute('DELETE FROM shared_context_records WHERE projection_id = $1', [memoryId]);
    await tx.execute("DELETE FROM shared_context_embeddings WHERE source_kind = 'projection' AND source_id = $1", [memoryId]);
    await tx.execute(
      `UPDATE shared_context_projections
       SET status = 'deleted',
           superseded_by_id = NULL,
           retired_by_user_id = $1,
           retire_reason = $2,
           retired_at = COALESCE(retired_at, $3),
           summary = '',
           content_json = '{}'::jsonb,
           source_event_ids_json = '[]'::jsonb,
           content_hash = NULL,
           updated_at = $3
       WHERE id = $4`,
      [actorUserId, reason, now, memoryId],
    );
    return {
      ok: true,
      enterpriseId: target.enterprise_id,
      workspaceId: target.workspace_id,
      scope: target.scope,
      projectId: target.project_id,
      originServerId: target.server_id,
      status: 'deleted',
    };
  }

  await tx.execute("DELETE FROM shared_context_embeddings WHERE source_kind = 'projection' AND source_id = $1", [memoryId]);
  await tx.execute(
    "UPDATE shared_context_records SET status = 'archived', updated_at = $1 WHERE projection_id = $2",
    [now, memoryId],
  );
  await tx.execute(
    `UPDATE shared_context_projections
     SET status = 'archived',
         superseded_by_id = NULL,
         retired_by_user_id = $1,
         retire_reason = $2,
         retired_at = $3,
         updated_at = $3
     WHERE id = $4`,
    [actorUserId, reason, now, memoryId],
  );
  return {
    ok: true,
    enterpriseId: target.enterprise_id,
    workspaceId: target.workspace_id,
    scope: target.scope,
    projectId: target.project_id,
    originServerId: target.server_id,
    status: 'archived',
  };
}

export async function retireSharedContextProjection(
  db: Database,
  params: RetireSharedContextProjectionParams,
): Promise<RetireSharedContextProjectionOutcome> {
  return db.transaction((tx) => retireSharedContextProjectionInTx(tx, params));
}

export async function deleteEnterpriseMemoryProjectionWithOutcome(
  db: Database,
  enterpriseId: string,
  projectionId: string,
  actorUserId?: string,
): Promise<RetireSharedContextProjectionOutcome> {
  return retireSharedContextProjection(db, {
    memoryId: projectionId,
    action: 'delete',
    actorUserId: actorUserId ?? enterpriseId,
    userId: actorUserId ?? enterpriseId,
    requiredEnterpriseId: enterpriseId,
    skipFallbackTeamRoleCheckWhenEnterpriseScoped: true,
  });
}

export async function deleteEnterpriseMemoryProjection(
  db: Database,
  enterpriseId: string,
  projectionId: string,
  actorUserId?: string,
): Promise<boolean> {
  const outcome = await deleteEnterpriseMemoryProjectionWithOutcome(db, enterpriseId, projectionId, actorUserId);
  return outcome.ok;
}

export interface SharedContextAclInvalidationBroadcastPayload {
  reason: string;
  memoryId?: string;
  projectId?: string | null;
  scope?: string | null;
  enterpriseId?: string | null;
  workspaceId?: string | null;
  actorUserId?: string | null;
  /** For a personal retirement, identifies the daemon holding the authoritative local copy. */
  originServerId?: string;
  /** True when exact lost workspace/project/scope could not be confirmed; invalidates in-flight reads & caches only without persistent SQLite wipe. */
  cacheOnly?: boolean;
  /** True only when full enterprise access revocation across every workspace/department is confirmed. */
  fullEnterpriseRevoked?: boolean;
}

function normalizeCleanIds(values: ReadonlyArray<string | null | undefined>): string[] {
  return Array.from(
    new Set(
      values
        .filter((id): id is string => typeof id === 'string' && id.trim().length > 0)
        .map((id) => id.trim()),
    ),
  );
}

function isMissingAclOutboxTableError(err: unknown): boolean {
  if (!err || typeof err !== 'object') return false;
  const code = (err as { code?: unknown }).code;
  if (code === '42P01') return true;
  const msg = (err as { message?: unknown }).message;
  return typeof msg === 'string' && /relation ["']?shared_context_acl_(?:receivers|invalidations)["']? does not exist/i.test(msg);
}

/**
 * Deliver a `shared_context.acl_invalidated` event to every relevant daemon
 * connected to the current pod: direct enterprise/sub-department user-owned
 * daemons AND enterprise/sub-department/shared hosts (`machine_groups`,
 * `servers.team_id`, active `server_shares`/`session_shares`).
 */
export async function deliverSharedContextAclInvalidatedLocally(
  db: Database,
  payload: SharedContextAclInvalidationBroadcastPayload,
  extraUserIds: Array<string | null | undefined> = [],
  extraTeamIds: Array<string | null | undefined> = [],
): Promise<void> {
  const recipients = new Set<string>(normalizeCleanIds(extraUserIds));
  const seedTeams = normalizeCleanIds([payload.enterpriseId, ...extraTeamIds]);
  const descendantTeams = seedTeams.length > 0
    ? await expandTeamWithDescendants(db, seedTeams)
    : [];
  const teamScopeSet = new Set<string>(descendantTeams);

  const plugin = getLoadedEnterpriseServerPlugin();
  if (plugin?.resolveSharedContextAclInvalidationTargets) {
    const pluginTargets = await plugin.resolveSharedContextAclInvalidationTargets(db, {
      enterpriseId: payload.enterpriseId ?? null,
      teamId: seedTeams[0] ?? null,
      teamIds: [...teamScopeSet],
      actorUserId: payload.actorUserId ?? null,
      reason: payload.reason,
    });
    if (pluginTargets) {
      for (const tid of normalizeCleanIds(pluginTargets.teamIds ?? [])) {
        teamScopeSet.add(tid);
      }
      for (const uid of normalizeCleanIds(pluginTargets.userIds ?? [])) {
        recipients.add(uid);
      }
    }
  }

  const teamScopeIds = [...teamScopeSet];
  // Entry/domain invalidations (actorUserId absent) reach ALL readers in the enterprise
  // root AND any authorized sub-departments; targeted member revocations already pass actorId.
  if (teamScopeIds.length > 0 && !payload.actorUserId) {
    const memberRows = (await db.query<{ user_id: string }>(
      'SELECT DISTINCT user_id FROM team_members WHERE team_id = ANY($1::text[])',
      [teamScopeIds],
    )) ?? [];
    for (const row of memberRows) {
      if (row.user_id) recipients.add(row.user_id);
    }
  }

  const broadcastUser = typeof WsBridge.broadcastToUserDaemonsStrict === 'function'
    ? WsBridge.broadcastToUserDaemonsStrict
    : WsBridge.broadcastToUserDaemons;
  await Promise.all(
    Array.from(recipients).map((userId) =>
      broadcastUser(userId, 'shared_context.acl_invalidated', payload),
    ),
  );

  if (typeof WsBridge.getAll !== 'function') return;
  const connected = [...WsBridge.getAll().keys()];
  if (connected.length === 0) return;

  const extraServerIds = new Set<string>();
  const now = Date.now();
  if (teamScopeIds.length > 0) {
    const [mgRows, srvTeamRows] = await Promise.all([
      db.query<{ server_id: string }>(
        'SELECT DISTINCT server_id FROM machine_groups WHERE team_id = ANY($1::text[]) AND server_id = ANY($2::text[])',
        [teamScopeIds, connected],
      ),
      db.query<{ server_id: string }>(
        'SELECT id AS server_id FROM servers WHERE team_id = ANY($1::text[]) AND id = ANY($2::text[])',
        [teamScopeIds, connected],
      ),
    ]);
    for (const r of [...(mgRows ?? []), ...(srvTeamRows ?? [])]) {
      if (r.server_id) extraServerIds.add(r.server_id);
    }
  }

  const recipientArray = Array.from(recipients);
  if (recipientArray.length > 0) {
    const [ownedRows, srvShareRows, sessShareRows] = await Promise.all([
      db.query<{ server_id: string }>(
        'SELECT id AS server_id FROM servers WHERE user_id = ANY($1::text[]) AND id = ANY($2::text[])',
        [recipientArray, connected],
      ),
      db.query<{ server_id: string }>(
        'SELECT DISTINCT server_id FROM server_shares WHERE target_user_id = ANY($1::text[]) AND server_id = ANY($2::text[]) AND revoked_at IS NULL AND (expires_at IS NULL OR expires_at > $3)',
        [recipientArray, connected, now],
      ),
      db.query<{ server_id: string }>(
        'SELECT DISTINCT server_id FROM session_shares WHERE target_user_id = ANY($1::text[]) AND server_id = ANY($2::text[]) AND revoked_at IS NULL AND (expires_at IS NULL OR expires_at > $3)',
        [recipientArray, connected, now],
      ),
    ]);
    for (const r of [...(ownedRows ?? []), ...(srvShareRows ?? []), ...(sessShareRows ?? [])]) {
      if (r.server_id) extraServerIds.add(r.server_id);
    }
  }

  for (const [serverId, bridge] of WsBridge.getAll()) {
    if (!extraServerIds.has(serverId)) continue;
    const ownerId = (bridge as unknown as { daemonOwnerUserId?: string | null; db?: Database | null }).daemonOwnerUserId;
    const bridgeDb = (bridge as unknown as { db?: Database | null }).db;
    if (bridgeDb && ownerId && recipients.has(ownerId)) {
      extraServerIds.delete(serverId);
    }
  }

  if (extraServerIds.size > 0) {
    if (typeof WsBridge.broadcastToServerDaemonsStrict === 'function') {
      WsBridge.broadcastToServerDaemonsStrict(extraServerIds, 'shared_context.acl_invalidated', payload);
    } else if (typeof WsBridge.broadcastToServerDaemons === 'function') {
      WsBridge.broadcastToServerDaemons(extraServerIds, 'shared_context.acl_invalidated', payload);
    }
  }
}

/**
 * Record a durable `shared_context.acl_invalidated` outbox row (inside a transaction when
 * supplied) so peer pods recover missed events across PG LISTEN disconnects or startup gaps.
 */
export async function recordSharedContextAclInvalidation(
  txOrDb: Database,
  payload: SharedContextAclInvalidationBroadcastPayload,
  extraUserIds: Array<string | null | undefined> = [],
  extraTeamIds: Array<string | null | undefined> = [],
): Promise<string | null> {
  if (typeof txOrDb.execute !== 'function') return null;
  const eventId = randomUUID();
  const envelope: SharedContextAclPodNotification = {
    eventId,
    originPodId: getPodIdentity(),
    ts: Date.now(),
    payload: payload as unknown as Record<string, unknown>,
    extraUserIds: normalizeCleanIds(extraUserIds),
    extraTeamIds: normalizeCleanIds(extraTeamIds),
  };
  try {
    await txOrDb.execute(
      `INSERT INTO shared_context_acl_invalidations (id, created_at, payload_json, recipients, acknowledgements)
       VALUES (
         $1,
         (EXTRACT(EPOCH FROM clock_timestamp()) * 1000)::bigint,
         $2::jsonb,
         ARRAY(SELECT id FROM shared_context_acl_receivers WHERE expires_at > (EXTRACT(EPOCH FROM clock_timestamp()) * 1000)::bigint),
         '{}'::text[]
       )`,
      [eventId, JSON.stringify(envelope)],
    );
    return eventId;
  } catch (err) {
    if (isMissingAclOutboxTableError(err)) return null;
    throw err;
  }
}

/**
 * Single post-commit WS invalidation emitter for every shared memory retirement,
 * atomic supersede, enterprise memory delete, membership change, and enrollment
 * revocation path. Persists a durable outbox event (unless already recorded inside tx),
 * delivers locally, acknowledges local pod receivers, and emits fast PG NOTIFY.
 */
export async function broadcastSharedContextAclInvalidated(
  db: Database,
  payload: SharedContextAclInvalidationBroadcastPayload,
  extraUserIds: Array<string | null | undefined> = [],
  extraTeamIds: Array<string | null | undefined> = [],
  options?: { preRecordedEventId?: string | null },
): Promise<void> {
  const cleanExtraUserIds = normalizeCleanIds(extraUserIds);
  const cleanExtraTeamIds = normalizeCleanIds(extraTeamIds);

  const eventId = options && 'preRecordedEventId' in options
    ? (options.preRecordedEventId ?? null)
    : await recordSharedContextAclInvalidation(db, payload, cleanExtraUserIds, cleanExtraTeamIds);

  const clusterBus = getClusterPubSubBus();
  if (clusterBus || typeof db.query === 'function') {
    const podEnvelope: SharedContextAclPodNotification = {
      ...(eventId ? { eventId } : {}),
      originPodId: getPodIdentity(),
      ts: Date.now(),
      payload: payload as unknown as Record<string, unknown>,
      extraUserIds: cleanExtraUserIds,
      extraTeamIds: cleanExtraTeamIds,
    };
    const serialized = JSON.stringify(podEnvelope);
    if (clusterBus) {
      await Promise.resolve(clusterBus.publish(SHARED_CONTEXT_ACL_NOTIFY_CHANNEL, serialized)).catch(() => {});
    } else if (typeof db.query === 'function') {
      await db.query('SELECT pg_notify($1, $2)', [
        SHARED_CONTEXT_ACL_NOTIFY_CHANNEL,
        serialized,
      ]).catch(() => {});
    }
  }

  // Wake the single serialized local outbox consumer when registered on this pod & DB so
  // fast delivery shares identical completion-then-ack semantics with recovery polling and
  // never prematurely acknowledges an event before delivery actually succeeds.
  const wokeConsumer = eventId
    ? await wakeActiveSharedContextAclConsumers(db, getPodIdentity())
    : false;
  if (!wokeConsumer) {
    await deliverSharedContextAclInvalidatedLocally(
      db,
      payload,
      cleanExtraUserIds,
      cleanExtraTeamIds,
    ).catch((err) => {
      logger.warn({ err }, 'Shared-context ACL invalidation local delivery failed');
    });
  }
}
