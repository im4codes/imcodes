import type { Database } from '../db/client.js';
import type { CompanionAccountSource } from '../../../shared/multi-account.js';
import { AUTH_ERROR_CODES, type AuthErrorCode } from '../../../shared/auth-error-codes.js';
import { getLoadedEnterpriseServerPlugin } from '../enterprise-host.js';
import { sha256Hex } from './crypto.js';
import { evaluateUserAccess, loadUserAccess, type UserAccess } from './user-status.js';

export const COMPANION_REVOKED_WS_REASON = 'companion_revoked';

export interface CompanionProvenance {
  parentUserId: string;
  source: CompanionAccountSource;
  slotFamilyHash?: string;
  parentIat?: number;
}

export interface CompanionCredentialRecord {
  provenance: CompanionProvenance;
  targetIssuedAt?: number;
}

export interface CompanionWsFilter {
  parentUserId?: string;
  targetUserId?: string;
  source?: CompanionAccountSource;
  slotFamilyHash?: string;
  parentIat?: number;
  targetIssuedAt?: number;
}

export interface LiveCompanionConnectionEntry {
  targetUserId: string;
  provenance: CompanionProvenance;
  targetIssuedAt?: number;
}

export type CompanionProvenanceParseResult =
  | { kind: 'standard' }
  | { kind: 'companion'; provenance: CompanionProvenance }
  | { kind: 'invalid' };

const FIELD_CONFLICT = Symbol('companion_field_conflict');

function pickConsistentField(primary: unknown, alias: unknown): unknown | typeof FIELD_CONFLICT {
  if (primary !== undefined && alias !== undefined) {
    return Object.is(primary, alias) ? primary : FIELD_CONFLICT;
  }
  return primary !== undefined ? primary : alias;
}

export function isValidCompanionSource(value: unknown): value is CompanionAccountSource {
  return value === 'slot' || value === 'plugin';
}

export function parseCompanionWsFilter(raw: unknown): CompanionWsFilter | null {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const obj = raw as Record<string, unknown>;

  let parentUserId: string | undefined;
  if (obj.parentUserId !== undefined) {
    if (typeof obj.parentUserId !== 'string' || obj.parentUserId.trim().length === 0) return null;
    parentUserId = obj.parentUserId.trim();
  }

  let targetUserId: string | undefined;
  if (obj.targetUserId !== undefined) {
    if (typeof obj.targetUserId !== 'string' || obj.targetUserId.trim().length === 0) return null;
    targetUserId = obj.targetUserId.trim();
  }

  if (parentUserId !== undefined && targetUserId !== undefined && parentUserId === targetUserId) {
    return null;
  }

  let source: CompanionAccountSource | undefined;
  if (obj.source !== undefined) {
    if (!isValidCompanionSource(obj.source)) return null;
    source = obj.source;
  }

  let slotFamilyHash: string | undefined;
  if (obj.slotFamilyHash !== undefined) {
    if (typeof obj.slotFamilyHash !== 'string' || obj.slotFamilyHash.trim().length === 0) return null;
    if (source === 'plugin') return null;
    slotFamilyHash = obj.slotFamilyHash.trim();
  }

  let parentIat: number | undefined;
  if (obj.parentIat !== undefined) {
    if (typeof obj.parentIat !== 'number' || !Number.isFinite(obj.parentIat)) return null;
    parentIat = obj.parentIat;
  }

  let targetIssuedAt: number | undefined;
  if (obj.targetIssuedAt !== undefined) {
    if (typeof obj.targetIssuedAt !== 'number' || !Number.isFinite(obj.targetIssuedAt)) return null;
    targetIssuedAt = obj.targetIssuedAt;
  }

  const hasParent = Boolean(parentUserId);
  const hasSlotFamily = source === 'slot' && Boolean(slotFamilyHash);
  if (!hasParent && !hasSlotFamily) return null;

  return {
    ...(parentUserId !== undefined ? { parentUserId } : {}),
    ...(targetUserId !== undefined ? { targetUserId } : {}),
    ...(source !== undefined ? { source } : {}),
    ...(slotFamilyHash !== undefined ? { slotFamilyHash } : {}),
    ...(parentIat !== undefined ? { parentIat } : {}),
    ...(targetIssuedAt !== undefined ? { targetIssuedAt } : {}),
  };
}

export function isValidCompanionFilter(filter: CompanionWsFilter): boolean {
  return parseCompanionWsFilter(filter) !== null;
}

export function matchesCompanionFilter(
  record: CompanionCredentialRecord | CompanionProvenance | null | undefined,
  targetUserId: string | null | undefined,
  filter: CompanionWsFilter,
): boolean {
  const parsed = parseCompanionWsFilter(filter);
  if (!record || !parsed) return false;
  const provenance = 'provenance' in record ? record.provenance : record;
  const targetIssuedAt = 'provenance' in record ? record.targetIssuedAt : undefined;
  if (!provenance) return false;
  if (parsed.parentUserId !== undefined && provenance.parentUserId !== parsed.parentUserId) return false;
  if (parsed.targetUserId !== undefined && targetUserId !== parsed.targetUserId) return false;
  if (parsed.source !== undefined && provenance.source !== parsed.source) return false;
  if (parsed.slotFamilyHash !== undefined && provenance.slotFamilyHash !== parsed.slotFamilyHash) return false;
  if (parsed.parentIat !== undefined && provenance.parentIat !== parsed.parentIat) return false;
  if (parsed.targetIssuedAt !== undefined && targetIssuedAt !== parsed.targetIssuedAt) return false;
  return true;
}

export function companionTicketClaims(provenance: CompanionProvenance): Record<string, unknown> {
  return {
    companionParentUserId: provenance.parentUserId,
    source: provenance.source,
    ...(provenance.slotFamilyHash ? { slotFamilyHash: provenance.slotFamilyHash } : {}),
    ...(typeof provenance.parentIat === 'number' ? { parentIat: provenance.parentIat } : {}),
  };
}

export function parseCompanionTicketClaims(
  record: Record<string, unknown> | null | undefined,
  targetUserId: string | null | undefined,
): CompanionProvenanceParseResult {
  if (!record || typeof record !== 'object') return { kind: 'standard' };
  const parent = pickConsistentField(record.companionParentUserId, record.parentSub);
  const source = pickConsistentField(record.companionSource, record.source);
  const slotHash = pickConsistentField(record.companionSlotFamilyHash, record.slotFamilyHash);
  const parentIat = pickConsistentField(record.companionParentIssuedAt, record.parentIat);
  if (
    parent === FIELD_CONFLICT
    || source === FIELD_CONFLICT
    || slotHash === FIELD_CONFLICT
    || parentIat === FIELD_CONFLICT
  ) {
    return { kind: 'invalid' };
  }

  const hasCompanionMarker = parent !== undefined
    || source !== undefined
    || slotHash !== undefined
    || parentIat !== undefined
    || record.credentialKind === 'companion';
  if (!hasCompanionMarker) {
    return { kind: 'standard' };
  }

  if (record.credentialKind !== undefined && record.credentialKind !== 'companion') {
    return { kind: 'invalid' };
  }
  if (typeof targetUserId !== 'string' || !targetUserId) return { kind: 'invalid' };
  if (typeof parent !== 'string' || !parent || parent === targetUserId) return { kind: 'invalid' };
  if (!isValidCompanionSource(source)) return { kind: 'invalid' };
  if (source === 'slot') {
    if (typeof slotHash !== 'string' || !slotHash) return { kind: 'invalid' };
  } else if (slotHash !== undefined) {
    return { kind: 'invalid' };
  }
  if (parentIat !== undefined && (typeof parentIat !== 'number' || !Number.isFinite(parentIat))) {
    return { kind: 'invalid' };
  }

  return {
    kind: 'companion',
    provenance: {
      parentUserId: parent,
      source,
      ...(source === 'slot' ? { slotFamilyHash: slotHash as string } : {}),
      ...(typeof parentIat === 'number' ? { parentIat } : {}),
    },
  };
}

export function resolveCompanionProvenanceFromAuth(
  auth: {
    userId?: string;
    credentialKind?: string;
    companionParentUserId?: string;
    companionSource?: CompanionAccountSource;
    companionSlotFamilyHash?: string;
    companionParentIssuedAt?: number;
  } | null | undefined,
): CompanionProvenanceParseResult {
  if (!auth) return { kind: 'standard' };
  const hasCompanionMarker = auth.credentialKind === 'companion'
    || auth.companionParentUserId !== undefined
    || auth.companionSource !== undefined
    || auth.companionSlotFamilyHash !== undefined
    || auth.companionParentIssuedAt !== undefined;
  if (!hasCompanionMarker) return { kind: 'standard' };
  if (auth.credentialKind !== 'companion') return { kind: 'invalid' };
  return parseCompanionTicketClaims(
    {
      credentialKind: auth.credentialKind,
      companionParentUserId: auth.companionParentUserId,
      companionSource: auth.companionSource,
      companionSlotFamilyHash: auth.companionSlotFamilyHash,
      companionParentIssuedAt: auth.companionParentIssuedAt,
    },
    auth.userId,
  );
}

export function resolveCompanionProvenanceFromContext(c: { get: (key: never) => unknown }): CompanionProvenanceParseResult {
  return resolveCompanionProvenanceFromAuth({
    userId: c.get('userId' as never) as string | undefined,
    credentialKind: c.get('authCredentialKind' as never) as string | undefined,
    companionParentUserId: c.get('companionParentUserId' as never) as string | undefined,
    companionSource: c.get('companionSource' as never) as CompanionAccountSource | undefined,
    companionSlotFamilyHash: c.get('companionSlotFamilyHash' as never) as string | undefined,
    companionParentIssuedAt: c.get('companionParentIssuedAt' as never) as number | undefined,
  });
}

export interface VerifyCompanionAuthorizationParams {
  targetUserId: string;
  parentUserId: string;
  source: CompanionAccountSource;
  slotFamilyHash?: string;
  parentIat?: number;
  targetIat?: number;
  now?: number;
}

export type VerifyCompanionAuthorizationResult =
  | {
      ok: true;
      parentAccess: UserAccess;
      targetAccess: UserAccess;
    }
  | {
      ok: false;
      denied?: AuthErrorCode;
      reason: 'invalid_claims' | 'parent_denied' | 'target_denied' | 'plugin_denied' | 'slot_denied';
    };

export async function verifyCompanionAuthorization(
  db: Database,
  params: VerifyCompanionAuthorizationParams,
): Promise<VerifyCompanionAuthorizationResult> {
  const { targetUserId, parentUserId, source, slotFamilyHash, parentIat, targetIat } = params;
  if (
    !targetUserId
    || !parentUserId
    || targetUserId === parentUserId
    || !isValidCompanionSource(source)
    || (source === 'slot' && (typeof slotFamilyHash !== 'string' || !slotFamilyHash))
    || (source === 'plugin' && slotFamilyHash !== undefined)
    || (parentIat !== undefined && (typeof parentIat !== 'number' || !Number.isFinite(parentIat)))
  ) {
    return { ok: false, reason: 'invalid_claims' };
  }

  const parentAccess = await loadUserAccess(db, parentUserId);
  const parentDecision = evaluateUserAccess(
    parentAccess,
    typeof parentIat === 'number' ? parentIat : undefined,
  );
  if (!parentDecision.ok || !parentAccess) {
    return { ok: false, denied: parentDecision.ok ? AUTH_ERROR_CODES.ACCOUNT_DISABLED : parentDecision.code, reason: 'parent_denied' };
  }
  if (parentAccess.passwordMustChange) {
    return { ok: false, denied: AUTH_ERROR_CODES.PASSWORD_CHANGE_REQUIRED, reason: 'parent_denied' };
  }

  const targetAccess = await loadUserAccess(db, targetUserId);
  const targetDecision = evaluateUserAccess(
    targetAccess,
    typeof targetIat === 'number' ? targetIat : undefined,
  );
  if (!targetDecision.ok || !targetAccess) {
    return { ok: false, denied: targetDecision.ok ? AUTH_ERROR_CODES.ACCOUNT_DISABLED : targetDecision.code, reason: 'target_denied' };
  }
  if (targetAccess.passwordMustChange) {
    return { ok: false, denied: AUTH_ERROR_CODES.PASSWORD_CHANGE_REQUIRED, reason: 'target_denied' };
  }

  const now = params.now ?? Date.now();
  if (source === 'plugin') {
    const plugin = getLoadedEnterpriseServerPlugin();
    let allowed = false;
    if (plugin?.canActAsCompanionAccount) {
      try {
        allowed = Boolean(await plugin.canActAsCompanionAccount(db, parentUserId, targetUserId, now));
      } catch {
        allowed = false;
      }
    }
    if (!allowed) {
      return { ok: false, reason: 'plugin_denied' };
    }
  } else {
    const rows = await db.query<{ family_id?: string | null }>(
      'SELECT family_id FROM refresh_tokens WHERE user_id = $1 AND used_at IS NULL AND expires_at > $2',
      [targetUserId, now],
    );
    const hasMatchingSlot = rows.some((row) =>
      typeof row.family_id === 'string'
      && row.family_id.length > 0
      && !row.family_id.startsWith('doc_collab:')
      && sha256Hex(row.family_id) === slotFamilyHash,
    );
    if (!hasMatchingSlot) {
      return { ok: false, reason: 'slot_denied' };
    }
  }

  return { ok: true, parentAccess, targetAccess };
}

/**
 * Exception-isolated wrapper around {@link verifyCompanionAuthorization} for live-socket
 * revalidation sweeps: any unexpected DB/plugin throw fails closed for that single credential
 * without propagating to abort sibling checks or collateral non-companion sockets.
 */
export async function tryVerifyCompanionAuthorization(
  db: Database,
  params: VerifyCompanionAuthorizationParams,
): Promise<VerifyCompanionAuthorizationResult | { ok: false; error: unknown; reason: 'error' }> {
  try {
    return await verifyCompanionAuthorization(db, params);
  } catch (error) {
    return { ok: false, error, reason: 'error' };
  }
}
