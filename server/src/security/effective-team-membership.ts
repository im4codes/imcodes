import type { Database } from '../db/client.js';
import type { EffectiveTeamMembership } from '../enterprise-contract.js';
import { getLoadedEnterpriseServerPlugin } from '../enterprise-host.js';
import type { MachineGroupInvalidationScope } from '../../../shared/machine-group-invalidation.js';

const ROLE_RANK: Record<EffectiveTeamMembership['role'], number> = {
  owner: 3,
  admin: 2,
  member: 1,
};

function normalizeIdList(ids: readonly (string | null | undefined)[]): string[] {
  const seen = new Set<string>();
  const out: string[] = [];
  for (const raw of ids) {
    if (typeof raw !== 'string') continue;
    const trimmed = raw.trim();
    if (!trimmed || seen.has(trimmed)) continue;
    seen.add(trimmed);
    out.push(trimmed);
  }
  return out;
}

function normalizeMemberRole(role: unknown): EffectiveTeamMembership['role'] {
  if (role === 'owner' || role === 'admin') return role;
  return 'member';
}

export function isEffectiveTeamMembershipPluginActive(): boolean {
  return typeof getLoadedEnterpriseServerPlugin()?.resolveEffectiveTeamMemberships === 'function';
}

export function isTeamHierarchyPluginActive(): boolean {
  return typeof getLoadedEnterpriseServerPlugin()?.resolveTeamHierarchyScope === 'function';
}

export function collectMachineGroupScopeTeamIds(scope: Pick<MachineGroupInvalidationScope, 'teamId' | 'teamIds'>): string[] {
  return normalizeIdList([
    scope.teamId,
    ...(Array.isArray(scope.teamIds) ? scope.teamIds : []),
  ]);
}

/**
 * Resolve the user's effective team memberships.
 *
 * Security invariant (Route A): inherited ancestor grants (`direct === false`) are strictly
 * clamped to `'member'` regardless of what a plugin returns, ensuring child-department admins
 * never inherit administrative authority over parent departments.
 */
export async function resolveEffectiveTeamMemberships(
  db: Database,
  userId: string,
): Promise<EffectiveTeamMembership[]> {
  if (!userId) return [];
  const plugin = getLoadedEnterpriseServerPlugin();
  if (plugin?.resolveEffectiveTeamMemberships) {
    const raw = await plugin.resolveEffectiveTeamMemberships(db, userId);
    if (!Array.isArray(raw) || raw.length === 0) return [];
    const byTeamId = new Map<string, EffectiveTeamMembership>();
    for (const entry of raw) {
      if (!entry || typeof entry.teamId !== 'string') continue;
      const teamId = entry.teamId.trim();
      if (!teamId) continue;
      const direct = entry.direct === true;
      // Inherited entries never carry owner/admin privileges upward.
      const role: EffectiveTeamMembership['role'] = direct ? normalizeMemberRole(entry.role) : 'member';
      const teamName = typeof entry.teamName === 'string' && entry.teamName.trim().length > 0
        ? entry.teamName
        : undefined;
      const normalized: EffectiveTeamMembership = {
        teamId,
        role,
        direct,
        ...(teamName !== undefined ? { teamName } : {}),
      };
      const existing = byTeamId.get(teamId);
      if (!existing) {
        byTeamId.set(teamId, normalized);
        continue;
      }
      const rankDiff = ROLE_RANK[normalized.role] - ROLE_RANK[existing.role];
      const shouldReplace = rankDiff > 0 || (rankDiff === 0 && normalized.direct && !existing.direct);
      if (shouldReplace) {
        byTeamId.set(teamId, {
          ...normalized,
          ...(normalized.teamName === undefined && existing.teamName !== undefined ? { teamName: existing.teamName } : {}),
        });
      } else if (existing.teamName === undefined && normalized.teamName !== undefined) {
        byTeamId.set(teamId, { ...existing, teamName: normalized.teamName });
      }
    }
    return [...byTeamId.values()];
  }

  const rows = await db.query<{ team_id: string; role: string; name?: string }>(
    `SELECT tm.team_id, tm.role, t.name
       FROM team_members tm
       JOIN teams t ON t.id = tm.team_id
      WHERE tm.user_id = $1`,
    [userId],
  );
  return rows
    .filter((row) => typeof row?.team_id === 'string' && row.team_id.trim().length > 0)
    .map((row) => ({
      teamId: row.team_id.trim(),
      role: normalizeMemberRole(row.role),
      direct: true,
      ...(typeof row.name === 'string' ? { teamName: row.name } : {}),
    }));
}

/**
 * Resolve effective team IDs split into all readable/accessible IDs vs. direct management IDs.
 */
export async function resolveEffectiveTeamIds(
  db: Database,
  userId: string,
): Promise<{
  allTeamIds: string[];
  managementTeamIds: string[];
  membershipByTeamId: Map<string, EffectiveTeamMembership>;
}> {
  const memberships = await resolveEffectiveTeamMemberships(db, userId);
  const allTeamIds: string[] = [];
  const managementTeamIds: string[] = [];
  const membershipByTeamId = new Map<string, EffectiveTeamMembership>();
  for (const membership of memberships) {
    membershipByTeamId.set(membership.teamId, membership);
    allTeamIds.push(membership.teamId);
    if (membership.direct && (membership.role === 'owner' || membership.role === 'admin')) {
      managementTeamIds.push(membership.teamId);
    }
  }
  return { allTeamIds, managementTeamIds, membershipByTeamId };
}

async function expandTeamsByDirection(
  db: Database,
  teamIds: readonly string[],
  direction: 'ancestorTeamIds' | 'descendantTeamIds',
): Promise<string[]> {
  const base = normalizeIdList(teamIds);
  if (base.length === 0) return [];
  const plugin = getLoadedEnterpriseServerPlugin();
  if (!plugin?.resolveTeamHierarchyScope) {
    return base;
  }
  const expanded = new Set<string>(base);
  for (const teamId of base) {
    const scope = await plugin.resolveTeamHierarchyScope(db, teamId);
    const extra = scope?.[direction];
    if (!Array.isArray(extra)) continue;
    for (const id of extra) {
      if (typeof id !== 'string') continue;
      const trimmed = id.trim();
      if (trimmed) expanded.add(trimmed);
    }
  }
  return [...expanded];
}

export async function expandTeamWithAncestors(
  db: Database,
  teamIds: readonly string[],
): Promise<string[]> {
  return expandTeamsByDirection(db, teamIds, 'ancestorTeamIds');
}

export async function expandTeamWithDescendants(
  db: Database,
  teamIds: readonly string[],
): Promise<string[]> {
  return expandTeamsByDirection(db, teamIds, 'descendantTeamIds');
}
