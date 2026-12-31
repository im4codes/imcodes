import {
  isOrgUnitBindingTargetType,
  isOrgUnitKind,
  type OrgUnitBinding,
  type OrgUnitRecord,
  type OrgUnitTreeSnapshot,
} from '../../shared/org-units.js';
import { replaceLocalOrgUnitsSnapshot } from './org-units-local-store.js';
import { requestSessionIdentityResync } from './session-identity-sync.js';

export function parseOrgUnitsPushSnapshot(cmd: Record<string, unknown>): OrgUnitTreeSnapshot | null {
  const version = typeof cmd.version === 'number' && Number.isFinite(cmd.version) && cmd.version >= 0
    ? Math.trunc(cmd.version)
    : null;
  const updatedAt = typeof cmd.updatedAt === 'number' && Number.isFinite(cmd.updatedAt) && cmd.updatedAt >= 0
    ? Math.trunc(cmd.updatedAt)
    : Date.now();
  const userId = typeof cmd.userId === 'string' && cmd.userId.trim() ? cmd.userId.trim() : undefined;
  const serverId = typeof cmd.serverId === 'string' && cmd.serverId.trim() ? cmd.serverId.trim() : undefined;
  if (version === null || !Array.isArray(cmd.units) || !Array.isArray(cmd.bindings)) {
    return null;
  }

  const units: OrgUnitRecord[] = [];
  for (const raw of cmd.units) {
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) continue;
    const item = raw as Record<string, unknown>;
    if (typeof item.id !== 'string' || !item.id || !isOrgUnitKind(item.kind) || typeof item.name !== 'string') {
      continue;
    }
    units.push({
      id: item.id,
      userId: typeof item.userId === 'string' ? item.userId : '',
      parentId: typeof item.parentId === 'string' && item.parentId ? item.parentId : null,
      kind: item.kind,
      name: item.name,
      icon: typeof item.icon === 'string' && item.icon ? item.icon : null,
      sortOrder: typeof item.sortOrder === 'number' && Number.isFinite(item.sortOrder) ? Math.trunc(item.sortOrder) : 0,
      headServerId: typeof item.headServerId === 'string' && item.headServerId ? item.headServerId : null,
      headSessionKey: typeof item.headSessionKey === 'string' && item.headSessionKey ? item.headSessionKey : null,
      identityContent: typeof item.identityContent === 'string' ? item.identityContent : '',
      identityHash: typeof item.identityHash === 'string' ? item.identityHash : '',
      identityRevision: typeof item.identityRevision === 'number' && Number.isFinite(item.identityRevision)
        ? Math.trunc(item.identityRevision)
        : 1,
      createdAt: typeof item.createdAt === 'number' && Number.isFinite(item.createdAt) ? Math.trunc(item.createdAt) : updatedAt,
      updatedAt: typeof item.updatedAt === 'number' && Number.isFinite(item.updatedAt) ? Math.trunc(item.updatedAt) : updatedAt,
    });
  }

  const bindings: OrgUnitBinding[] = [];
  for (const raw of cmd.bindings) {
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) continue;
    const item = raw as Record<string, unknown>;
    if (
      !isOrgUnitBindingTargetType(item.targetType)
      || typeof item.targetKey !== 'string'
      || !item.targetKey
      || typeof item.unitId !== 'string'
      || !item.unitId
    ) {
      continue;
    }
    bindings.push({
      userId: typeof item.userId === 'string' ? item.userId : '',
      targetType: item.targetType,
      targetKey: item.targetKey,
      unitId: item.unitId,
      updatedAt: typeof item.updatedAt === 'number' && Number.isFinite(item.updatedAt) ? Math.trunc(item.updatedAt) : updatedAt,
    });
  }

  return {
    ...(userId ? { userId } : {}),
    ...(serverId ? { serverId } : {}),
    version,
    updatedAt,
    units,
    bindings,
  };
}

async function resolveBoundServerId(): Promise<string | undefined> {
  try {
    const { loadCredentials } = await import('../bind/bind-flow.js');
    const creds = await loadCredentials();
    return creds?.serverId?.trim() || undefined;
  } catch {
    return undefined;
  }
}

export async function handleOrgUnitsPush(
  cmd: Record<string, unknown>,
  deps: {
    replaceSnapshot?: typeof replaceLocalOrgUnitsSnapshot;
    refreshIdentities?: () => Promise<unknown>;
    boundServerId?: () => Promise<string | undefined>;
  } = {},
): Promise<{ applied: boolean; version?: number }> {
  const snapshot = parseOrgUnitsPushSnapshot(cmd);
  if (!snapshot) return { applied: false };
  const serverId = (snapshot.serverId ?? await (deps.boundServerId ?? resolveBoundServerId)())?.trim();
  // Fail closed when unbound: never persist an ownerless snapshot to local SQLite.
  if (!serverId) return { applied: false };
  const hasOwnerUser = Boolean(
    snapshot.userId?.trim()
    || snapshot.units.some((u) => Boolean(u.userId?.trim()))
    || snapshot.bindings.some((b) => Boolean(b.userId?.trim())),
  );
  if (!hasOwnerUser) return { applied: false };
  const replace = deps.replaceSnapshot ?? replaceLocalOrgUnitsSnapshot;
  const result = replace({ ...snapshot, serverId }, { serverId });
  if (result.applied) {
    try {
      await (deps.refreshIdentities ?? (() => requestSessionIdentityResync()))();
    } catch {
      // Best-effort hot refresh; local snapshot is already persisted.
    }
  }
  return result;
}
