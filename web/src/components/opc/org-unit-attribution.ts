import type { OrgUnitBinding, OrgUnitRecord } from '@shared/org-units.js';
import { ORG_UNIT_BINDING_TARGET_TYPES } from '@shared/org-units.js';
import { sessionIdentitySessionKey } from '@shared/session-identity.js';

export interface OrgTaskAttributionInput {
  serverId?: string | null;
  sessionName?: string | null;
  projectKey?: string | null;
  canonicalProjectKey?: string | null;
}

export interface ResolvedTaskOrgUnit {
  id: string;
  name: string;
}

function isNonCanonicalLocalKey(key: string): boolean {
  return key.startsWith('local/');
}

/**
 * Shared org-unit attribution resolver for Global Task View and Task Pair Panel.
 * Resolution priority:
 * 1. Exact session binding (`serverId:sessionName`)
 * 2. Canonical project key binding (skipping `local/` when an explicit projectKey exists)
 * 3. Plain project key binding
 */
export function resolveOrgUnitForTask(
  input: OrgTaskAttributionInput,
  units: readonly OrgUnitRecord[],
  bindings: readonly OrgUnitBinding[],
): ResolvedTaskOrgUnit | null {
  if (units.length === 0 || bindings.length === 0) return null;
  const unitsById = new Map<string, string>();
  for (const unit of units) unitsById.set(unit.id, unit.name);

  const serverId = input.serverId?.trim() ?? '';
  const sessionName = input.sessionName?.trim() ?? '';
  if (serverId && sessionName) {
    const sessionKey = sessionIdentitySessionKey(serverId, sessionName);
    const sessionBinding = bindings.find(
      (b) => b.targetType === ORG_UNIT_BINDING_TARGET_TYPES.SESSION && b.targetKey === sessionKey,
    );
    if (sessionBinding) {
      const name = unitsById.get(sessionBinding.unitId);
      if (name) return { id: sessionBinding.unitId, name };
    }
  }

  const canonicalKey = input.canonicalProjectKey?.trim() ?? '';
  const plainKey = input.projectKey?.trim() ?? '';
  const candidates: string[] = [];
  if (canonicalKey && (!isNonCanonicalLocalKey(canonicalKey) || !plainKey)) {
    candidates.push(canonicalKey);
  }
  if (plainKey && !candidates.includes(plainKey)) {
    candidates.push(plainKey);
  }

  for (const key of candidates) {
    const projBinding = bindings.find(
      (b) => b.targetType === ORG_UNIT_BINDING_TARGET_TYPES.PROJECT && b.targetKey === key,
    );
    if (projBinding) {
      const name = unitsById.get(projBinding.unitId);
      if (name) return { id: projBinding.unitId, name };
    }
  }

  return null;
}
