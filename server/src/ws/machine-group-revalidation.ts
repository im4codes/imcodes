import type { Database } from '../db/client.js';
import { WsBridge } from './bridge.js';
import { globalTaskHub } from '../services/global-task-hub.js';
import { mutateMachineGroupAccess } from '../services/machine-group-invalidation.js';
import type { MachineGroupInvalidationScope } from '../../../shared/machine-group-invalidation.js';
import {
  collectMachineGroupScopeTeamIds,
  expandTeamWithAncestors,
  isEffectiveTeamMembershipPluginActive,
} from '../security/effective-team-membership.js';

/** Only this pod's existing bridges, for targets actually associated with the changed group. */
export async function applyMachineGroupInvalidation(db: Database, scope: MachineGroupInvalidationScope): Promise<void> {
  const local = [...WsBridge.getAll().keys()];
  let targets: string[] = [];
  if (scope.serverId) {
    targets = [scope.serverId];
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
  await Promise.all([
    ...targets.map((serverId) => scope.actorId
      ? WsBridge.find(serverId)?.revalidateShareSocketsForUser(scope.actorId)
      : WsBridge.find(serverId)?.revalidateMachineGroupAccess()),
    ...(revalidateStandard
      ? targets.map((serverId) => WsBridge.find(serverId)?.revalidateStandardBrowserSockets(scope.actorId, db))
      : []),
    globalTaskHub.handleMachineGroupInvalidation(db, scope),
  ]);
}

export function failClosedMachineGroupConnections(): void {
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
