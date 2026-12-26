import type { Database } from '../db/client.js';
import { WsBridge } from './bridge.js';
import { globalTaskHub } from '../services/global-task-hub.js';
import { mutateMachineGroupAccess } from '../services/machine-group-invalidation.js';
import { broadcastSharedContextAclInvalidated } from '../util/memory-delete.js';
import type { MachineGroupInvalidationScope } from '../../../shared/machine-group-invalidation.js';
import {
  collectMachineGroupScopeTeamIds,
  expandTeamWithAncestors,
  expandTeamWithDescendants,
  isEffectiveTeamMembershipPluginActive,
} from '../security/effective-team-membership.js';
import { getLoadedEnterpriseServerPlugin } from '../enterprise-host.js';
import { invalidateMachineAdmissionCache, invalidateMachineAdmissionCacheAndNotify } from '../share/machine-admission-cache.js';

let podMachineGroupInvalidationEpoch = 0;

/** Pod-local synchronous generation incremented at the start of every invalidation or fail-closed fence. */
export function getMachineGroupInvalidationPodEpoch(): number {
  return podMachineGroupInvalidationEpoch;
}

/** Only this pod's existing bridges, for targets actually associated with the changed group. */
export async function applyMachineGroupInvalidation(db: Database, scope: MachineGroupInvalidationScope): Promise<void> {
  // Advance unconditionally before any await or bridge check so in-flight WS upgrades observe the invalidation even when no bridge exists yet.
  podMachineGroupInvalidationEpoch += 1;
  const localTeamIds = collectMachineGroupScopeTeamIds(scope);
  invalidateMachineAdmissionCache(db, {
    ...(scope.serverId ? { serverId: scope.serverId } : {}),
    ...(scope.actorId ? { userId: scope.actorId } : {}),
    ...(localTeamIds.length > 0 ? { teamIds: localTeamIds } : {}),
    reason: 'machine_group',
  });
  const local = [...WsBridge.getAll().keys()];
  let targets: string[] = [];
  if (scope.serverId) {
    targets = [scope.serverId];
    if (typeof db.queryOne === 'function') {
      const hostRow = await db.queryOne<{ host_server_id: string | null }>(
        'SELECT host_server_id FROM servers WHERE id = $1',
        [scope.serverId],
      ).catch(() => null);
      const childRows = typeof db.query === 'function'
        ? await db.query<{ id: string }>('SELECT id FROM servers WHERE host_server_id = $1', [scope.serverId]).catch(() => [])
        : [];
      const extraServerIds = [
        ...(hostRow?.host_server_id ? [hostRow.host_server_id] : []),
        ...childRows.map((r) => r.id),
      ];
      if (extraServerIds.length > 0) {
        await invalidateMachineAdmissionCacheAndNotify(db, {
          serverIds: [scope.serverId, ...extraServerIds],
          ...(scope.actorId ? { userId: scope.actorId } : {}),
          ...(localTeamIds.length > 0 ? { teamIds: localTeamIds } : {}),
          reason: 'machine_group',
        });
      }
    }
  } else if (local.length > 0) {
    const scopeTeamIds = collectMachineGroupScopeTeamIds(scope);
    const expandedTeamIds = await expandTeamWithAncestors(db, scopeTeamIds);
    if (expandedTeamIds.length > 0) {
      targets = (await db.query<{ server_id: string }>(
        'SELECT DISTINCT server_id FROM machine_groups WHERE team_id = ANY($1::text[]) AND server_id = ANY($2::text[])',
        [expandedTeamIds, local],
      )).map((row) => row.server_id);
    }
  }
  const revalidateStandard = isEffectiveTeamMembershipPluginActive();
  const sharedContextInvalidations: Array<Promise<void>> = [];
  if (scope.actorId) {
    const scopeTeamIds = collectMachineGroupScopeTeamIds(scope);
    if (scopeTeamIds.length > 0) {
      const expandedAncestors = await expandTeamWithAncestors(db, scopeTeamIds).catch(() => scopeTeamIds);
      const expandedDescendants = await expandTeamWithDescendants(
        db,
        [...new Set([...scopeTeamIds, ...expandedAncestors])],
      ).catch(() => scopeTeamIds);
      const plugin = getLoadedEnterpriseServerPlugin();
      const pluginTargets = await plugin?.resolveSharedContextAclInvalidationTargets?.(db, {
        teamId: scopeTeamIds[0] ?? null,
        teamIds: scopeTeamIds,
        actorUserId: scope.actorId,
        reason: 'enterprise_membership_changed',
      }).catch(() => null);
      const enterpriseTargets = Array.from(
        new Set(
          (pluginTargets?.enterpriseIds && pluginTargets.enterpriseIds.length > 0
            ? pluginTargets.enterpriseIds
            : expandedAncestors
          ).map((id) => id.trim()).filter(Boolean),
        ),
      );
      const hostTeamTargets = Array.from(
        new Set([
          ...scopeTeamIds,
          ...expandedAncestors,
          ...expandedDescendants,
          ...(pluginTargets?.teamIds ?? []),
        ].map((id) => id.trim()).filter(Boolean)),
      );
      const userTargets = [scope.actorId, ...(pluginTargets?.userIds ?? [])];

      if (pluginTargets?.invalidatedScopes && pluginTargets.invalidatedScopes.length > 0) {
        for (const sel of pluginTargets.invalidatedScopes) {
          const targetEnterpriseId = (sel.enterpriseId ?? enterpriseTargets[0] ?? '').trim();
          if (!targetEnterpriseId) continue;
          const hasWorkspaceField = Object.prototype.hasOwnProperty.call(sel, 'workspaceId') && sel.workspaceId !== undefined;
          const projectId = typeof sel.projectId === 'string' && sel.projectId.trim().length > 0 ? sel.projectId.trim() : undefined;
          const selScope = typeof sel.scope === 'string' && sel.scope.trim().length > 0 ? sel.scope.trim() : undefined;
          const hasConcreteSelector = hasWorkspaceField || Boolean(projectId) || Boolean(selScope);
          const fullEnterpriseRevoked = sel.fullEnterpriseRevoked === true || pluginTargets.fullEnterpriseRevoked === true;
          sharedContextInvalidations.push(
            broadcastSharedContextAclInvalidated(
              db,
              {
                reason: 'enterprise_membership_changed',
                enterpriseId: targetEnterpriseId,
                ...(hasWorkspaceField ? { workspaceId: sel.workspaceId ?? null } : {}),
                ...(projectId ? { projectId } : {}),
                ...(selScope ? { scope: selScope } : {}),
                ...(fullEnterpriseRevoked ? { fullEnterpriseRevoked: true } : {}),
                ...(!hasConcreteSelector && !fullEnterpriseRevoked ? { cacheOnly: true } : {}),
                actorUserId: scope.actorId,
              },
              userTargets,
              hostTeamTargets,
            ).catch(() => {}),
          );
        }
      } else {
        let confirmedFullEnterpriseRevoked = pluginTargets?.fullEnterpriseRevoked === true;
        if (!confirmedFullEnterpriseRevoked && !plugin && hostTeamTargets.length > 0 && typeof db.queryOne === 'function') {
          const remaining = await db.queryOne<{ found: number }>(
            'SELECT 1 AS found FROM team_members WHERE user_id = $1 AND team_id = ANY($2::text[]) LIMIT 1',
            [scope.actorId, hostTeamTargets],
          ).catch(() => ({ found: 1 }));
          confirmedFullEnterpriseRevoked = !remaining;
        }
        for (const enterpriseId of enterpriseTargets) {
          sharedContextInvalidations.push(
            broadcastSharedContextAclInvalidated(
              db,
              {
                reason: 'enterprise_membership_changed',
                enterpriseId,
                ...(confirmedFullEnterpriseRevoked ? { fullEnterpriseRevoked: true } : { cacheOnly: true }),
                actorUserId: scope.actorId,
              },
              userTargets,
              hostTeamTargets,
            ).catch(() => {}),
          );
        }
      }
    }
  }
  await Promise.all([
    ...targets.map((serverId) => scope.actorId
      ? WsBridge.find(serverId)?.revalidateShareSocketsForUser(scope.actorId)
      : WsBridge.find(serverId)?.revalidateMachineGroupAccess()),
    ...(revalidateStandard
      ? targets.map((serverId) => WsBridge.find(serverId)?.revalidateStandardBrowserSockets(scope.actorId, db))
      : []),
    ...(targets.length > 0
      ? [
          import('../routes/server.js')
            .then(({ syncServerCliControlPolicyLive }) => Promise.all(
              targets.map((serverId) => syncServerCliControlPolicyLive(db, serverId).catch(() => {})),
            ))
            .catch(() => {}),
        ]
      : []),
    ...sharedContextInvalidations,
    globalTaskHub.handleMachineGroupInvalidation(db, scope),
  ]);
}

export function failClosedMachineGroupConnections(): void {
  podMachineGroupInvalidationEpoch += 1;
  for (const bridge of WsBridge.getAll().values()) bridge.failClosedMachineGroupAccess();
}

export function mutateAndRevalidateMachineGroupAccess(
  db: Database, scope: MachineGroupInvalidationScope, mutation: (tx: Database) => Promise<unknown>,
): Promise<void> {
  return mutateMachineGroupAccess(db, scope, mutation, (event) => applyMachineGroupInvalidation(db, event));
}

/** Also usable by explicit notifications, with the same fleet-wide completion semantics. */
export function revalidateGroupMemberMachines(db: Database, teamId: string, actor: string): Promise<void> {
  return mutateAndRevalidateMachineGroupAccess(db, { teamId, actorId: actor }, async () => {});
}
