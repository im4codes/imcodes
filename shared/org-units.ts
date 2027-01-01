import { sha256HexSync } from './sha256.js';
import { sanitizeProjectName } from './sanitize-project-name.js';
import {
  sessionIdentityCanonicalProjectKey,
  sessionIdentityProjectKey,
  sessionIdentitySessionKey,
} from './session-identity.js';

/** Recursive organization unit tree and multi-level inherited identity contracts. */

export const ORG_UNIT_KINDS = {
  GROUP: 'group',
  SUBSIDIARY: 'subsidiary',
  DIVISION: 'division',
  DEPARTMENT: 'department',
  TEAM: 'team',
  CUSTOM: 'custom',
} as const;

export type OrgUnitKind = typeof ORG_UNIT_KINDS[keyof typeof ORG_UNIT_KINDS];

export const ORG_UNIT_KIND_LIST = Object.freeze(
  Object.values(ORG_UNIT_KINDS),
) as readonly OrgUnitKind[];

export const ORG_UNIT_BINDING_TARGET_TYPES = {
  PROJECT: 'project',
  SESSION: 'session',
} as const;

export type OrgUnitBindingTargetType =
  typeof ORG_UNIT_BINDING_TARGET_TYPES[keyof typeof ORG_UNIT_BINDING_TARGET_TYPES];

export const ORG_UNIT_BINDING_TARGET_TYPE_LIST = Object.freeze(
  Object.values(ORG_UNIT_BINDING_TARGET_TYPES),
) as readonly OrgUnitBindingTargetType[];

export const ORG_UNIT_DELETE_MODES = {
  REPARENT: 'reparent',
  CASCADE: 'cascade',
} as const;

export type OrgUnitDeleteMode =
  typeof ORG_UNIT_DELETE_MODES[keyof typeof ORG_UNIT_DELETE_MODES];

export const ORG_UNIT_MAX_UNITS_PER_USER = 100;
export const ORG_UNIT_MAX_DEPTH = 6;
export const ORG_UNIT_NAME_MAX_CHARS = 80;
export const ORG_UNIT_ICON_MAX_CHARS = 32;
export const ORG_UNIT_IDENTITY_MAX_CHARS = 100_000;
export const ORG_UNIT_REF_ID_MAX_CHARS = 128;
export const ORG_UNIT_TARGET_KEY_MAX_CHARS = 512;
export const ORG_UNIT_IDEMPOTENCY_KEY_MAX_CHARS = 128;
export const ORG_UNIT_PROVISION_HOOK_PATH = '/org-units/provision' as const;

export const ORG_UNIT_API_PATH = '/api/org-units' as const;
export const ORG_UNIT_BINDINGS_SUBPATH = '/bindings' as const;
export const ORG_UNIT_BATCH_INIT_SUBPATH = '/batch-init' as const;
export const ORG_UNIT_SYNC_QUICK_COLLAB_SUBPATH = '/sync-quick-collab' as const;
export const ORG_UNIT_BINDINGS_API_PATH = `${ORG_UNIT_API_PATH}${ORG_UNIT_BINDINGS_SUBPATH}` as const;
export const ORG_UNIT_BATCH_INIT_API_PATH = `${ORG_UNIT_API_PATH}${ORG_UNIT_BATCH_INIT_SUBPATH}` as const;
export const ORG_UNIT_SYNC_QUICK_COLLAB_API_PATH = `${ORG_UNIT_API_PATH}${ORG_UNIT_SYNC_QUICK_COLLAB_SUBPATH}` as const;

export const ORG_UNIT_WS = {
  PUSH: 'org_units.push',
  CHANGED: 'org_units.changed',
} as const;

export const ORG_UNIT_NOTIFY_CHANNEL = 'imcodes_org_units_sync' as const;

export const ORG_UNIT_MCP_TOOL = 'org_units_manage' as const;
export const ORG_UNIT_MCP_GROUP = 'org-units' as const;

export const ORG_UNIT_MCP_ACTIONS = {
  LIST: 'list',
  CREATE: 'create',
  UPDATE: 'update',
  DELETE: 'delete',
  BIND: 'bind',
  BATCH_INIT: 'batch_init',
  PROVISION_DEPARTMENT: 'provision_department',
  DISPATCH_TASK: 'dispatch_task',
  REPORT_DISPATCH: 'report_dispatch',
  LIST_DISPATCHES: 'list_dispatches',
} as const;

export const ORG_SUBORDINATES_MAX_ITEMS = 12;
export const ORG_SUBORDINATES_MAX_BYTES = 2_048;
export const ORG_SUBORDINATE_DUTY_MAX_CHARS = 40;

export type OrgUnitMcpAction =
  typeof ORG_UNIT_MCP_ACTIONS[keyof typeof ORG_UNIT_MCP_ACTIONS];

export const ORG_UNIT_MCP_ACTION_LIST = Object.freeze(
  Object.values(ORG_UNIT_MCP_ACTIONS),
) as readonly OrgUnitMcpAction[];

export const ORG_UNIT_ERRORS = {
  INVALID_REQUEST: 'org_unit_invalid_request',
  NOT_FOUND: 'org_unit_not_found',
  PARENT_NOT_FOUND: 'org_unit_parent_not_found',
  CYCLE: 'org_unit_cycle',
  MAX_DEPTH: 'org_unit_max_depth',
  MAX_COUNT: 'org_unit_max_count',
  NAME_REQUIRED: 'org_unit_name_required',
  NAME_TOO_LONG: 'org_unit_name_too_long',
  NAME_INVALID: 'org_unit_name_invalid',
  KIND_INVALID: 'org_unit_kind_invalid',
  ICON_INVALID: 'org_unit_icon_invalid',
  IDENTITY_TOO_LARGE: 'org_unit_identity_too_large',
  IDENTITY_INVALID: 'org_unit_identity_invalid',
  BINDING_INVALID: 'org_unit_binding_invalid',
  BATCH_EMPTY: 'org_unit_batch_empty',
  BATCH_DUPLICATE_REF: 'org_unit_batch_duplicate_ref',
  BATCH_PARENT_MISSING: 'org_unit_batch_parent_missing',
  BATCH_CYCLE: 'org_unit_batch_cycle',
  IDEMPOTENCY_CONFLICT: 'org_unit_idempotency_conflict',
  FORBIDDEN: 'org_unit_forbidden',
} as const;

export type OrgUnitErrorCode = typeof ORG_UNIT_ERRORS[keyof typeof ORG_UNIT_ERRORS];

export interface OrgUnitRecord {
  id: string;
  userId: string;
  parentId: string | null;
  kind: OrgUnitKind;
  name: string;
  icon: string | null;
  sortOrder: number;
  headServerId: string | null;
  headSessionKey: string | null;
  identityContent: string;
  identityHash: string;
  identityRevision: number;
  createdAt: number;
  updatedAt: number;
}

export interface OrgUnitBinding {
  userId: string;
  targetType: OrgUnitBindingTargetType;
  targetKey: string;
  unitId: string;
  updatedAt: number;
}

export interface OrgUnitTreeSnapshot {
  userId?: string;
  serverId?: string;
  version: number;
  updatedAt: number;
  units: OrgUnitRecord[];
  bindings: OrgUnitBinding[];
}

export interface OrgUnitIdentitySection {
  id: string;
  kind: OrgUnitKind | string;
  name: string;
  content: string;
}

export interface OrgUnitBatchInitNodeInput {
  refId: string;
  parentRefId?: string | null;
  kind: OrgUnitKind;
  name: string;
  icon?: string | null;
  sortOrder?: number;
  identityContent?: string;
  headServerId?: string | null;
  headSessionKey?: string | null;
  recommendedSpawnMain?: boolean;
}

export interface OrgUnitBatchInitResult {
  snapshot: OrgUnitTreeSnapshot;
  createdByRefId: Record<string, string>;
  createdCount: number;
}

export interface OrgUnitNotifyPayload {
  userId: string;
  version: number;
  updatedAt: number;
  originPodId?: string;
}

export type OrgUnitTreeValidationResult =
  | { ok: true }
  | {
      ok: false;
      code:
        | typeof ORG_UNIT_ERRORS.NOT_FOUND
        | typeof ORG_UNIT_ERRORS.PARENT_NOT_FOUND
        | typeof ORG_UNIT_ERRORS.CYCLE
        | typeof ORG_UNIT_ERRORS.MAX_DEPTH
        | typeof ORG_UNIT_ERRORS.MAX_COUNT;
    };

export function isOrgUnitKind(value: unknown): value is OrgUnitKind {
  return typeof value === 'string' && (ORG_UNIT_KIND_LIST as readonly string[]).includes(value);
}

export function isOrgUnitBindingTargetType(value: unknown): value is OrgUnitBindingTargetType {
  return typeof value === 'string'
    && (ORG_UNIT_BINDING_TARGET_TYPE_LIST as readonly string[]).includes(value);
}

export function isOrgUnitDeleteMode(value: unknown): value is OrgUnitDeleteMode {
  return value === ORG_UNIT_DELETE_MODES.REPARENT || value === ORG_UNIT_DELETE_MODES.CASCADE;
}

export function normalizeOrgUnitName(value: string): string {
  return value.normalize('NFC').trim();
}

export function orgUnitNameError(value: unknown): OrgUnitErrorCode | null {
  if (typeof value !== 'string') return ORG_UNIT_ERRORS.NAME_REQUIRED;
  const normalized = normalizeOrgUnitName(value);
  if (!normalized) return ORG_UNIT_ERRORS.NAME_REQUIRED;
  if (/[\u0000-\u001f\u007f]/u.test(normalized)) return ORG_UNIT_ERRORS.NAME_INVALID;
  if (Array.from(normalized).length > ORG_UNIT_NAME_MAX_CHARS) return ORG_UNIT_ERRORS.NAME_TOO_LONG;
  return null;
}

/**
 * Preserve original org-unit identity content verbatim (indentation, trailing
 * whitespace, and combining sequences). Blank checks use `.trim()` separately.
 */
export function normalizeOrgUnitIdentityContent(value: string): string {
  return value;
}

export function orgUnitIdentityContentLength(value: string): number {
  return Array.from(value).length;
}

export function orgUnitIdentityContentError(value: unknown): OrgUnitErrorCode | null {
  if (typeof value !== 'string') return ORG_UNIT_ERRORS.IDENTITY_INVALID;
  if (value.includes('\0')) return ORG_UNIT_ERRORS.IDENTITY_INVALID;
  if (Array.from(value).length > ORG_UNIT_IDENTITY_MAX_CHARS) {
    return ORG_UNIT_ERRORS.IDENTITY_TOO_LARGE;
  }
  return null;
}

export function computeOrgUnitIdentityHash(content: string): string {
  if (!content.trim()) return '';
  return sha256HexSync(content);
}

/**
 * Derive a deterministic, user-scoped org-unit ID from an idempotency key.
 * Eliminates the need for a separate idempotency table while preventing
 * cross-user key collisions.
 */
export function deriveIdempotentOrgUnitId(userId: string, idempotencyKey: string): string {
  const cleanUser = userId.trim();
  const cleanKey = idempotencyKey.trim();
  return `ou_idem_${sha256HexSync(`${cleanUser}:${cleanKey}`).slice(0, 24)}`;
}

export function orgUnitIdempotencyKeyError(value: unknown): OrgUnitErrorCode | null {
  if (value === undefined || value === null) return null;
  if (typeof value !== 'string') return ORG_UNIT_ERRORS.INVALID_REQUEST;
  const trimmed = value.trim();
  if (!trimmed) return null;
  if (/[\u0000-\u001f\u007f]/u.test(trimmed)) return ORG_UNIT_ERRORS.INVALID_REQUEST;
  if (Array.from(trimmed).length > ORG_UNIT_IDEMPOTENCY_KEY_MAX_CHARS) {
    return ORG_UNIT_ERRORS.INVALID_REQUEST;
  }
  return null;
}

/**
 * Allocate a collision-free project slug for an org-unit department workspace.
 * Shared between daemon provisioning and Web UI so naming stays deterministic.
 */
export function allocateOrgUnitProjectSlug(
  name: string,
  existingSlugs: ReadonlySet<string>,
): string {
  const base = sanitizeProjectName(name);
  if (!existingSlugs.has(base)) return base;
  for (let i = 2; i <= 999; i += 1) {
    const candidate = `${base}_${i}`;
    if (!existingSlugs.has(candidate)) return candidate;
  }
  return `${base}_${Date.now().toString(36)}`;
}

/**
 * True ONLY when `callerSessionKey` heads an ancestor org unit on `serverId`
 * and `targetSessionKey` belongs to a strict descendant unit (as unit head or
 * session binding). Rejects self, same-unit, superior, peer, and unbound targets.
 */
export function isStrictOrgUnitSubtreeTarget(
  snapshot: OrgUnitTreeSnapshot,
  serverId: string,
  callerSessionKey: string,
  targetSessionKey: string,
): boolean {
  const cleanServerId = serverId.trim();
  const cleanCaller = callerSessionKey.trim();
  const cleanTarget = targetSessionKey.trim();
  if (!cleanServerId || !cleanCaller || !cleanTarget || cleanCaller === cleanTarget) {
    return false;
  }
  const callerHeadUnitIds = snapshot.units
    .filter((u) => u.headServerId === cleanServerId && u.headSessionKey === cleanCaller)
    .map((u) => u.id);
  if (callerHeadUnitIds.length === 0) return false;

  const targetUnitIds = new Set<string>();
  for (const unit of snapshot.units) {
    if (unit.headServerId === cleanServerId && unit.headSessionKey === cleanTarget) {
      targetUnitIds.add(unit.id);
    }
  }
  const targetBindingKey = sessionIdentitySessionKey(cleanServerId, cleanTarget);
  for (const binding of snapshot.bindings) {
    if (
      binding.targetType === ORG_UNIT_BINDING_TARGET_TYPES.SESSION
      && binding.targetKey === targetBindingKey
    ) {
      targetUnitIds.add(binding.unitId);
    }
  }
  if (targetUnitIds.size === 0) return false;

  for (const ancestorId of callerHeadUnitIds) {
    for (const candidateId of targetUnitIds) {
      if (candidateId === ancestorId) continue;
      if (isOrgUnitInSubtree(snapshot.units, ancestorId, candidateId)) {
        return true;
      }
    }
  }
  return false;
}

export function normalizeOrgUnitIcon(value: string | null | undefined): string | null {
  if (value === null || value === undefined) return null;
  const trimmed = value.normalize('NFC').trim();
  return trimmed || null;
}

export function orgUnitIconError(value: unknown): OrgUnitErrorCode | null {
  if (value === null || value === undefined) return null;
  if (typeof value !== 'string') return ORG_UNIT_ERRORS.ICON_INVALID;
  const trimmed = value.normalize('NFC').trim();
  if (!trimmed) return null;
  if (/[\u0000-\u001f\u007f]/u.test(trimmed) || Array.from(trimmed).length > ORG_UNIT_ICON_MAX_CHARS) {
    return ORG_UNIT_ERRORS.ICON_INVALID;
  }
  return null;
}

export function validateOrgUnitBindingKey(
  targetType: unknown,
  targetKey: unknown,
): { ok: true; targetType: OrgUnitBindingTargetType; targetKey: string } | { ok: false; code: OrgUnitErrorCode } {
  if (!isOrgUnitBindingTargetType(targetType) || typeof targetKey !== 'string') {
    return { ok: false, code: ORG_UNIT_ERRORS.BINDING_INVALID };
  }
  const cleanKey = targetKey.trim();
  if (
    !cleanKey
    || Array.from(cleanKey).length > ORG_UNIT_TARGET_KEY_MAX_CHARS
    || /[\u0000-\u001f\u007f]/u.test(cleanKey)
  ) {
    return { ok: false, code: ORG_UNIT_ERRORS.BINDING_INVALID };
  }
  return { ok: true, targetType, targetKey: cleanKey };
}

function buildUnitMap(units: readonly Pick<OrgUnitRecord, 'id' | 'parentId'>[]): Map<string, Pick<OrgUnitRecord, 'id' | 'parentId'>> {
  const byId = new Map<string, Pick<OrgUnitRecord, 'id' | 'parentId'>>();
  for (const unit of units) byId.set(unit.id, unit);
  return byId;
}

function computeDepthFromRoot(
  byId: ReadonlyMap<string, Pick<OrgUnitRecord, 'id' | 'parentId'>>,
  unitId: string | null,
): { depth: number; cycle: boolean; missing: boolean } {
  let depth = 0;
  let currentId = unitId;
  const visited = new Set<string>();
  while (currentId !== null) {
    if (visited.has(currentId)) return { depth, cycle: true, missing: false };
    visited.add(currentId);
    const node = byId.get(currentId);
    if (!node) return { depth, cycle: false, missing: true };
    depth += 1;
    if (depth > ORG_UNIT_MAX_DEPTH + 1) return { depth, cycle: false, missing: false };
    currentId = node.parentId;
  }
  return { depth, cycle: false, missing: false };
}

function computeSubtreeHeight(
  units: readonly Pick<OrgUnitRecord, 'id' | 'parentId'>[],
  rootId: string,
): { height: number; cycle: boolean } {
  const childrenByParent = new Map<string, string[]>();
  for (const unit of units) {
    if (unit.parentId === null) continue;
    const list = childrenByParent.get(unit.parentId);
    if (list) list.push(unit.id);
    else childrenByParent.set(unit.parentId, [unit.id]);
  }
  const visiting = new Set<string>();
  const memo = new Map<string, number>();

  const dfs = (id: string): { height: number; cycle: boolean } => {
    if (visiting.has(id)) return { height: 0, cycle: true };
    const cached = memo.get(id);
    if (cached !== undefined) return { height: cached, cycle: false };
    visiting.add(id);
    let maxChild = 0;
    for (const childId of childrenByParent.get(id) ?? []) {
      const res = dfs(childId);
      if (res.cycle) return { height: 0, cycle: true };
      if (res.height > maxChild) maxChild = res.height;
    }
    visiting.delete(id);
    const total = maxChild + 1;
    memo.set(id, total);
    return { height: total, cycle: false };
  };

  return dfs(rootId);
}

/**
 * Validate creating a new org unit or reparenting an existing unit.
 * Root depth is 1; maximum allowed depth is ORG_UNIT_MAX_DEPTH (6).
 */
export function validateOrgUnitTreeOperation(
  units: readonly Pick<OrgUnitRecord, 'id' | 'parentId'>[],
  op:
    | { type: 'create'; parentId: string | null }
    | { type: 'reparent'; unitId: string; newParentId: string | null },
): OrgUnitTreeValidationResult {
  const byId = buildUnitMap(units);

  if (op.type === 'create') {
    if (units.length >= ORG_UNIT_MAX_UNITS_PER_USER) {
      return { ok: false, code: ORG_UNIT_ERRORS.MAX_COUNT };
    }
    if (op.parentId === null) return { ok: true };
    if (!byId.has(op.parentId)) return { ok: false, code: ORG_UNIT_ERRORS.PARENT_NOT_FOUND };
    const parentDepth = computeDepthFromRoot(byId, op.parentId);
    if (parentDepth.cycle) return { ok: false, code: ORG_UNIT_ERRORS.CYCLE };
    if (parentDepth.missing) return { ok: false, code: ORG_UNIT_ERRORS.PARENT_NOT_FOUND };
    if (parentDepth.depth + 1 > ORG_UNIT_MAX_DEPTH) {
      return { ok: false, code: ORG_UNIT_ERRORS.MAX_DEPTH };
    }
    return { ok: true };
  }

  const target = byId.get(op.unitId);
  if (!target) return { ok: false, code: ORG_UNIT_ERRORS.NOT_FOUND };
  if (op.newParentId === op.unitId) return { ok: false, code: ORG_UNIT_ERRORS.CYCLE };
  if (op.newParentId === null) return { ok: true };
  if (!byId.has(op.newParentId)) return { ok: false, code: ORG_UNIT_ERRORS.PARENT_NOT_FOUND };

  // Walk upward from newParentId: encountering unitId means reparenting into own descendant.
  let cursor: string | null = op.newParentId;
  const visited = new Set<string>();
  let parentDepth = 0;
  while (cursor !== null) {
    if (cursor === op.unitId) return { ok: false, code: ORG_UNIT_ERRORS.CYCLE };
    if (visited.has(cursor)) return { ok: false, code: ORG_UNIT_ERRORS.CYCLE };
    visited.add(cursor);
    const node = byId.get(cursor);
    if (!node) return { ok: false, code: ORG_UNIT_ERRORS.PARENT_NOT_FOUND };
    parentDepth += 1;
    if (parentDepth > ORG_UNIT_MAX_DEPTH + 1) return { ok: false, code: ORG_UNIT_ERRORS.MAX_DEPTH };
    cursor = node.parentId;
  }

  const subtree = computeSubtreeHeight(units, op.unitId);
  if (subtree.cycle) return { ok: false, code: ORG_UNIT_ERRORS.CYCLE };
  if (parentDepth + subtree.height > ORG_UNIT_MAX_DEPTH) {
    return { ok: false, code: ORG_UNIT_ERRORS.MAX_DEPTH };
  }
  return { ok: true };
}

/**
 * Resolve ordered ancestor chain `[rootUnit, ..., leafUnit]` for `leafUnitId`.
 * Cycle-safe and strictly bounded to `ORG_UNIT_MAX_DEPTH`.
 */
export function resolveOrgUnitAncestorChain<T extends Pick<OrgUnitRecord, 'id' | 'parentId'>>(
  units: readonly T[],
  leafUnitId: string | null | undefined,
): T[] {
  if (!leafUnitId) return [];
  const byId = new Map<string, T>();
  for (const unit of units) byId.set(unit.id, unit);

  const reversed: T[] = [];
  const visited = new Set<string>();
  let cursor: string | null = leafUnitId;
  while (cursor !== null && reversed.length < ORG_UNIT_MAX_DEPTH) {
    if (visited.has(cursor)) break;
    visited.add(cursor);
    const node = byId.get(cursor);
    if (!node) break;
    reversed.push(node);
    cursor = node.parentId;
  }
  reversed.reverse();
  return reversed;
}

/**
 * True when `candidateUnitId` equals `ancestorUnitId` or descends from it.
 * Cycle-safe and strictly bounded to `ORG_UNIT_MAX_DEPTH`.
 */
export function isOrgUnitInSubtree(
  units: readonly Pick<OrgUnitRecord, 'id' | 'parentId'>[],
  ancestorUnitId: string,
  candidateUnitId: string | null | undefined,
): boolean {
  if (!ancestorUnitId || !candidateUnitId) return false;
  if (ancestorUnitId === candidateUnitId) return true;
  const byId = buildUnitMap(units);
  if (!byId.has(ancestorUnitId) || !byId.has(candidateUnitId)) return false;

  const visited = new Set<string>();
  let cursor: string | null = candidateUnitId;
  let steps = 0;
  while (cursor !== null && steps < ORG_UNIT_MAX_DEPTH) {
    if (cursor === ancestorUnitId) return true;
    if (visited.has(cursor)) return false;
    visited.add(cursor);
    const node = byId.get(cursor);
    if (!node) return false;
    cursor = node.parentId;
    steps += 1;
  }
  return cursor === ancestorUnitId;
}

/** Collect `rootUnitId` and all descendant unit IDs (cycle-safe). */
export function collectOrgUnitSubtreeIds(
  units: readonly Pick<OrgUnitRecord, 'id' | 'parentId'>[],
  rootUnitId: string,
): string[] {
  const childrenByParent = new Map<string, string[]>();
  for (const unit of units) {
    if (unit.parentId === null) continue;
    const list = childrenByParent.get(unit.parentId);
    if (list) list.push(unit.id);
    else childrenByParent.set(unit.parentId, [unit.id]);
  }
  const visited = new Set<string>();
  const stack: string[] = [rootUnitId];
  while (stack.length > 0) {
    const id = stack.pop()!;
    if (visited.has(id)) continue;
    visited.add(id);
    for (const childId of childrenByParent.get(id) ?? []) {
      if (!visited.has(childId)) stack.push(childId);
    }
  }
  return [...visited];
}

export interface SessionOrgUnitTarget {
  serverId?: string | null;
  sessionName?: string | null;
  parentSession?: string | null;
  projectKey?: string | null;
  canonicalProjectKey?: string | null;
}

/**
 * Extract both the raw project name and the validated cross-device canonical
 * repository key from a session-like object, matching daemon
 * `session-identity-resolver.ts` exactly (`local/` and `local:` keys are never
 * treated as canonical cross-device repo keys).
 */
export function extractSessionOrgProjectKeys(session: {
  project?: unknown;
  projectName?: unknown;
  contextNamespace?: { projectId?: unknown } | null;
} | null | undefined): { projectKey?: string; canonicalProjectKey?: string } {
  if (!session || typeof session !== 'object') return {};
  const canonicalProjectKey = sessionIdentityCanonicalProjectKey({
    contextNamespace: session.contextNamespace,
  });
  const explicitProjectName = typeof session.project === 'string' && session.project.trim()
    ? session.project.trim()
    : typeof session.projectName === 'string' && session.projectName.trim()
      ? session.projectName.trim()
      : '';
  const projectKey = explicitProjectName
    || (!canonicalProjectKey
      ? sessionIdentityProjectKey({
          contextNamespace: session.contextNamespace,
          project: explicitProjectName || undefined,
        })
      : '');
  return {
    ...(projectKey ? { projectKey } : {}),
    ...(canonicalProjectKey ? { canonicalProjectKey } : {}),
  };
}

/**
 * Deterministic binding precedence:
 *   1. session binding for `<serverId>:<sessionName>`
 *   2. session binding for `<serverId>:<parentSession>` (child sub-session inherits parent)
 *   3. project binding for `canonicalProjectKey` (cross-machine canonical repo key)
 *   4. project binding for `projectKey` (fallback project name/id)
 */
export function resolveSessionOrgUnitId(
  bindings: readonly Pick<OrgUnitBinding, 'targetType' | 'targetKey' | 'unitId'>[],
  target: SessionOrgUnitTarget,
): string | null {
  if (bindings.length === 0) return null;
  const sessionBindings = new Map<string, string>();
  const projectBindings = new Map<string, string>();
  for (const binding of bindings) {
    if (binding.targetType === ORG_UNIT_BINDING_TARGET_TYPES.SESSION) {
      sessionBindings.set(binding.targetKey, binding.unitId);
    } else if (binding.targetType === ORG_UNIT_BINDING_TARGET_TYPES.PROJECT) {
      projectBindings.set(binding.targetKey, binding.unitId);
    }
  }

  const serverId = typeof target.serverId === 'string' ? target.serverId.trim() : '';
  const sessionName = typeof target.sessionName === 'string' ? target.sessionName.trim() : '';
  const parentSession = typeof target.parentSession === 'string' ? target.parentSession.trim() : '';
  const canonicalProjectKey = typeof target.canonicalProjectKey === 'string'
    ? target.canonicalProjectKey.trim()
    : '';
  const projectKey = typeof target.projectKey === 'string' ? target.projectKey.trim() : '';

  if (serverId && sessionName) {
    const exact = sessionBindings.get(sessionIdentitySessionKey(serverId, sessionName));
    if (exact) return exact;
  }
  if (serverId && parentSession) {
    const inherited = sessionBindings.get(sessionIdentitySessionKey(serverId, parentSession));
    if (inherited) return inherited;
  }
  if (canonicalProjectKey) {
    const canonical = projectBindings.get(canonicalProjectKey);
    if (canonical) return canonical;
  }
  if (projectKey && projectKey !== canonicalProjectKey) {
    const project = projectBindings.get(projectKey);
    if (project) return project;
  }
  return null;
}

export function escapeOrgUnitXmlAttr(value: string): string {
  return value
    .replace(/&/gu, '&amp;')
    .replace(/"/gu, '&quot;')
    .replace(/</gu, '&lt;')
    .replace(/>/gu, '&gt;')
    .replace(/\r/gu, '&#13;')
    .replace(/\n/gu, '&#10;');
}

/**
 * Render root-to-leaf org-unit identity sections as XML blocks:
 *   `<org_unit id="..." kind="..." name="...">\n<content>\n</org_unit>`
 * Units with blank/empty trimmed content are omitted.
 */
export function renderOrgUnitIdentitySections(
  chain: readonly OrgUnitIdentitySection[],
): string[] {
  const sections: string[] = [];
  for (const unit of chain) {
    if (!unit.content.trim()) continue;
    const id = escapeOrgUnitXmlAttr(unit.id);
    const kind = escapeOrgUnitXmlAttr(unit.kind);
    const name = escapeOrgUnitXmlAttr(unit.name);
    sections.push(`<org_unit id="${id}" kind="${kind}" name="${name}">\n${unit.content}\n</org_unit>`);
  }
  return sections;
}

export function buildOrgUnitIdentitySections(
  chain: readonly Pick<OrgUnitRecord, 'id' | 'kind' | 'name' | 'identityContent'>[],
): OrgUnitIdentitySection[] {
  const out: OrgUnitIdentitySection[] = [];
  for (const unit of chain) {
    if (!unit.identityContent.trim()) continue;
    out.push({
      id: unit.id,
      kind: unit.kind,
      name: unit.name,
      content: unit.identityContent,
    });
  }
  return out;
}

export interface NormalizedBatchInitNode {
  refId: string;
  parentRefId: string | null;
  kind: OrgUnitKind;
  name: string;
  icon: string | null;
  sortOrder: number;
  identityContent: string;
  identityHash: string;
  headServerId: string | null;
  headSessionKey: string | null;
  recommendedSpawnMain: boolean;
}

/**
 * Validate and topologically order batch-init nodes so parents are created before children.
 * Enforces count <= ORG_UNIT_MAX_UNITS_PER_USER and total depth <= ORG_UNIT_MAX_DEPTH
 * considering existing units already owned by the user.
 */
export function validateAndOrderOrgUnitBatchInit(
  existingUnits: readonly Pick<OrgUnitRecord, 'id' | 'parentId'>[],
  rawNodes: readonly OrgUnitBatchInitNodeInput[],
): { ok: true; nodes: NormalizedBatchInitNode[] } | { ok: false; code: OrgUnitErrorCode; refId?: string } {
  if (!Array.isArray(rawNodes) || rawNodes.length === 0) {
    return { ok: false, code: ORG_UNIT_ERRORS.BATCH_EMPTY };
  }
  if (existingUnits.length + rawNodes.length > ORG_UNIT_MAX_UNITS_PER_USER) {
    return { ok: false, code: ORG_UNIT_ERRORS.MAX_COUNT };
  }

  const byRef = new Map<string, NormalizedBatchInitNode>();
  for (let i = 0; i < rawNodes.length; i += 1) {
    const raw = rawNodes[i];
    if (!raw || typeof raw !== 'object') {
      return { ok: false, code: ORG_UNIT_ERRORS.INVALID_REQUEST };
    }
    const refId = typeof raw.refId === 'string' ? raw.refId.trim() : '';
    if (!refId || Array.from(refId).length > ORG_UNIT_REF_ID_MAX_CHARS || /[\u0000-\u001f\u007f]/u.test(refId)) {
      return { ok: false, code: ORG_UNIT_ERRORS.INVALID_REQUEST };
    }
    if (byRef.has(refId)) {
      return { ok: false, code: ORG_UNIT_ERRORS.BATCH_DUPLICATE_REF, refId };
    }
    if (!isOrgUnitKind(raw.kind)) {
      return { ok: false, code: ORG_UNIT_ERRORS.KIND_INVALID, refId };
    }
    const nameErr = orgUnitNameError(raw.name);
    if (nameErr) return { ok: false, code: nameErr, refId };
    const iconErr = orgUnitIconError(raw.icon);
    if (iconErr) return { ok: false, code: iconErr, refId };
    const identityRaw = raw.identityContent ?? '';
    const identityErr = orgUnitIdentityContentError(identityRaw);
    if (identityErr) return { ok: false, code: identityErr, refId };

    const parentRefId = raw.parentRefId === null || raw.parentRefId === undefined || raw.parentRefId === ''
      ? null
      : typeof raw.parentRefId === 'string'
        ? raw.parentRefId.trim()
        : null;
    if (raw.parentRefId !== null && raw.parentRefId !== undefined && typeof raw.parentRefId !== 'string') {
      return { ok: false, code: ORG_UNIT_ERRORS.INVALID_REQUEST, refId };
    }
    if (parentRefId === refId) {
      return { ok: false, code: ORG_UNIT_ERRORS.BATCH_CYCLE, refId };
    }

    const identityContent = normalizeOrgUnitIdentityContent(identityRaw);
    const sortOrder = typeof raw.sortOrder === 'number' && Number.isFinite(raw.sortOrder)
      ? Math.trunc(raw.sortOrder)
      : i;
    const headServerId = typeof raw.headServerId === 'string' && raw.headServerId.trim()
      ? raw.headServerId.trim()
      : null;
    const headSessionKey = typeof raw.headSessionKey === 'string' && raw.headSessionKey.trim()
      ? raw.headSessionKey.trim()
      : null;

    byRef.set(refId, {
      refId,
      parentRefId,
      kind: raw.kind,
      name: normalizeOrgUnitName(raw.name),
      icon: normalizeOrgUnitIcon(raw.icon),
      sortOrder,
      identityContent,
      identityHash: computeOrgUnitIdentityHash(identityContent),
      headServerId,
      headSessionKey,
      recommendedSpawnMain: raw.recommendedSpawnMain === true,
    });
  }

  for (const node of byRef.values()) {
    if (node.parentRefId !== null && !byRef.has(node.parentRefId)) {
      return { ok: false, code: ORG_UNIT_ERRORS.BATCH_PARENT_MISSING, refId: node.refId };
    }
  }

  const ordered: NormalizedBatchInitNode[] = [];
  const state = new Map<string, 1 | 2>();
  const depthMemo = new Map<string, number>();

  const visit = (refId: string): { ok: true; depth: number } | { ok: false; code: OrgUnitErrorCode; refId: string } => {
    const curState = state.get(refId);
    if (curState === 2) return { ok: true, depth: depthMemo.get(refId)! };
    if (curState === 1) return { ok: false, code: ORG_UNIT_ERRORS.BATCH_CYCLE, refId };

    state.set(refId, 1);
    const node = byRef.get(refId)!;
    let depth = 1;
    if (node.parentRefId !== null) {
      const parentRes = visit(node.parentRefId);
      if (!parentRes.ok) return parentRes;
      depth = parentRes.depth + 1;
    }
    if (depth > ORG_UNIT_MAX_DEPTH) {
      return { ok: false, code: ORG_UNIT_ERRORS.MAX_DEPTH, refId };
    }
    state.set(refId, 2);
    depthMemo.set(refId, depth);
    ordered.push(node);
    return { ok: true, depth };
  };

  for (const refId of byRef.keys()) {
    const res = visit(refId);
    if (!res.ok) return res;
  }

  return { ok: true, nodes: ordered };
}
