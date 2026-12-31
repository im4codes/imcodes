import crypto from 'node:crypto';
import type { Database } from './client.js';
import { runIdentityTransaction } from './session-identity-queries.js';
import {
  ORG_UNIT_BINDING_TARGET_TYPES,
  ORG_UNIT_DELETE_MODES,
  ORG_UNIT_ERRORS,
  ORG_UNIT_NOTIFY_CHANNEL,
  collectOrgUnitSubtreeIds,
  computeOrgUnitIdentityHash,
  deriveIdempotentOrgUnitId,
  isOrgUnitDeleteMode,
  isOrgUnitInSubtree,
  isOrgUnitKind,
  normalizeOrgUnitIcon,
  normalizeOrgUnitIdentityContent,
  normalizeOrgUnitName,
  orgUnitIconError,
  orgUnitIdempotencyKeyError,
  orgUnitIdentityContentError,
  orgUnitNameError,
  resolveSessionOrgUnitId,
  validateAndOrderOrgUnitBatchInit,
  validateOrgUnitBindingKey,
  validateOrgUnitTreeOperation,
  type OrgUnitBatchInitNodeInput,
  type OrgUnitBatchInitResult,
  type OrgUnitBinding,
  type OrgUnitBindingTargetType,
  type OrgUnitDeleteMode,
  type OrgUnitErrorCode,
  type OrgUnitKind,
  type OrgUnitNotifyPayload,
  type OrgUnitRecord,
  type OrgUnitTreeSnapshot,
  type SessionOrgUnitTarget,
} from '../../../shared/org-units.js';
import { getPodIdentity } from '../util/pod-identity.js';
import { isCanonicalProjectIdentityKey } from '../../../shared/session-identity.js';

interface OrgUnitRow {
  id: string;
  user_id: string;
  parent_id: string | null;
  kind: OrgUnitKind;
  name: string;
  icon: string | null;
  sort_order: number | string;
  head_server_id: string | null;
  head_session_key: string | null;
  identity_content: string;
  identity_hash: string;
  identity_revision: number | string;
  created_at: number | string;
  updated_at: number | string;
}

interface OrgUnitBindingRow {
  user_id: string;
  target_type: OrgUnitBindingTargetType;
  target_key: string;
  unit_id: string;
  updated_at: number | string;
}

interface OrgUnitStateRow {
  version: number | string;
  updated_at: number | string;
}

export class OrgUnitValidationError extends Error {
  readonly code: OrgUnitErrorCode;
  readonly status: number;
  readonly refId?: string;

  constructor(code: OrgUnitErrorCode, status = 400, refId?: string) {
    super(code);
    this.name = 'OrgUnitValidationError';
    this.code = code;
    this.status = status;
    if (refId) this.refId = refId;
  }
}

function mapOrgUnitRow(row: OrgUnitRow): OrgUnitRecord {
  return {
    id: row.id,
    userId: row.user_id,
    parentId: row.parent_id,
    kind: row.kind,
    name: row.name,
    icon: row.icon,
    sortOrder: Number(row.sort_order),
    headServerId: row.head_server_id,
    headSessionKey: row.head_session_key,
    identityContent: row.identity_content ?? '',
    identityHash: row.identity_hash ?? '',
    identityRevision: Number(row.identity_revision),
    createdAt: Number(row.created_at),
    updatedAt: Number(row.updated_at),
  };
}

function mapOrgUnitBindingRow(row: OrgUnitBindingRow): OrgUnitBinding {
  return {
    userId: row.user_id,
    targetType: row.target_type,
    targetKey: row.target_key,
    unitId: row.unit_id,
    updatedAt: Number(row.updated_at),
  };
}

function normalizeHeadPair(
  headServerId: unknown,
  headSessionKey: unknown,
): { headServerId: string | null; headSessionKey: string | null } {
  const sRaw = headServerId === null || headServerId === undefined ? '' : typeof headServerId === 'string' ? headServerId.trim() : '__invalid__';
  const kRaw = headSessionKey === null || headSessionKey === undefined ? '' : typeof headSessionKey === 'string' ? headSessionKey.trim() : '__invalid__';
  if (sRaw === '__invalid__' || kRaw === '__invalid__') {
    throw new OrgUnitValidationError(ORG_UNIT_ERRORS.INVALID_REQUEST, 400);
  }
  if ((sRaw && !kRaw) || (!sRaw && kRaw)) {
    throw new OrgUnitValidationError(ORG_UNIT_ERRORS.INVALID_REQUEST, 400);
  }
  return {
    headServerId: sRaw || null,
    headSessionKey: kRaw || null,
  };
}

function mapTreeErrorStatus(code: OrgUnitErrorCode): number {
  if (code === ORG_UNIT_ERRORS.NOT_FOUND) return 404;
  return 400;
}

function lockKeyForUser(userId: string): string {
  return `org_units:${userId}`;
}

async function emitOrgUnitNotify(tx: Database, payload: OrgUnitNotifyPayload): Promise<void> {
  await tx.execute('SELECT pg_notify($1, $2)', [
    ORG_UNIT_NOTIFY_CHANNEL,
    JSON.stringify({
      ...payload,
      originPodId: payload.originPodId ?? getPodIdentity(),
    }),
  ]);
}

async function bumpOrgUnitState(tx: Database, userId: string, now: number): Promise<OrgUnitStateRow> {
  const row = await tx.queryOne<OrgUnitStateRow>(
    `INSERT INTO org_unit_state (user_id, version, updated_at)
     VALUES ($1, 1, $2)
     ON CONFLICT (user_id) DO UPDATE SET
       version = org_unit_state.version + 1,
       updated_at = GREATEST(excluded.updated_at, org_unit_state.updated_at + 1)
     RETURNING version, updated_at`,
    [userId, now],
  );
  return row ?? { version: 1, updated_at: now };
}

interface OrgUnitSnapshotQueryRow {
  version: number | string;
  updated_at: number | string;
  units: OrgUnitRow[] | string | null;
  bindings: OrgUnitBindingRow[] | string | null;
}

function parseJsonArray<T>(raw: T[] | string | null | undefined): T[] {
  if (Array.isArray(raw)) return raw;
  if (typeof raw === 'string') {
    try {
      const parsed = JSON.parse(raw) as unknown;
      return Array.isArray(parsed) ? parsed as T[] : [];
    } catch {
      return [];
    }
  }
  return [];
}

async function readSnapshotOnDb(db: Pick<Database, 'query' | 'queryOne'>, userId: string): Promise<OrgUnitTreeSnapshot> {
  // Single SQL statement so PostgreSQL MVCC captures state, units, and bindings
  // from one consistent snapshot with no extra lock wait.
  const row = await db.queryOne<OrgUnitSnapshotQueryRow>(
    `SELECT
       COALESCE((SELECT version FROM org_unit_state WHERE user_id = $1), 0) AS version,
       COALESCE((SELECT updated_at FROM org_unit_state WHERE user_id = $1), 0) AS updated_at,
       COALESCE(
         (SELECT json_agg(u ORDER BY u.sort_order ASC, u.created_at ASC, u.id ASC)
            FROM org_units u
           WHERE u.user_id = $1),
         '[]'::json
       ) AS units,
       COALESCE(
         (SELECT json_agg(b ORDER BY b.target_type ASC, b.target_key ASC)
            FROM org_unit_bindings b
           WHERE b.user_id = $1),
         '[]'::json
       ) AS bindings`,
    [userId],
  );
  const units = parseJsonArray<OrgUnitRow>(row?.units).map(mapOrgUnitRow);
  const bindings = parseJsonArray<OrgUnitBindingRow>(row?.bindings).map(mapOrgUnitBindingRow);
  const stateUpdatedAt = row ? Number(row.updated_at) : 0;
  const updatedAt = stateUpdatedAt > 0
    ? stateUpdatedAt
    : units.reduce((acc, u) => Math.max(acc, u.updatedAt), 0);
  return {
    userId,
    version: row ? Number(row.version) : 0,
    updatedAt,
    units,
    bindings,
  };
}

export async function getOrgUnitTreeSnapshot(
  db: Pick<Database, 'query' | 'queryOne'>,
  userId: string,
): Promise<OrgUnitTreeSnapshot> {
  return readSnapshotOnDb(db, userId);
}

export interface CreateOrgUnitInput {
  userId: string;
  parentId?: string | null;
  kind: unknown;
  name: unknown;
  icon?: unknown;
  sortOrder?: unknown;
  headServerId?: unknown;
  headSessionKey?: unknown;
  identityContent?: unknown;
  idempotencyKey?: unknown;
}

export async function createOrgUnit(
  db: Database,
  input: CreateOrgUnitInput,
): Promise<{ unit: OrgUnitRecord; snapshot: OrgUnitTreeSnapshot; idempotentReused?: boolean }> {
  if (!isOrgUnitKind(input.kind)) {
    throw new OrgUnitValidationError(ORG_UNIT_ERRORS.KIND_INVALID, 400);
  }
  const nameErr = orgUnitNameError(input.name);
  if (nameErr) throw new OrgUnitValidationError(nameErr, 400);
  const iconErr = orgUnitIconError(input.icon);
  if (iconErr) throw new OrgUnitValidationError(iconErr, 400);
  const idemErr = orgUnitIdempotencyKeyError(input.idempotencyKey);
  if (idemErr) throw new OrgUnitValidationError(idemErr, 400);
  const identityRaw = input.identityContent === undefined ? '' : input.identityContent;
  const identityErr = orgUnitIdentityContentError(identityRaw);
  if (identityErr) throw new OrgUnitValidationError(identityErr, 400);

  const parentId = input.parentId === undefined || input.parentId === null || input.parentId === ''
    ? null
    : typeof input.parentId === 'string'
      ? input.parentId.trim()
      : (() => { throw new OrgUnitValidationError(ORG_UNIT_ERRORS.INVALID_REQUEST, 400); })();
  const sortOrder = input.sortOrder === undefined
    ? 0
    : typeof input.sortOrder === 'number' && Number.isFinite(input.sortOrder)
      ? Math.trunc(input.sortOrder)
      : (() => { throw new OrgUnitValidationError(ORG_UNIT_ERRORS.INVALID_REQUEST, 400); })();
  const head = normalizeHeadPair(input.headServerId, input.headSessionKey);
  const name = normalizeOrgUnitName(input.name as string);
  const icon = normalizeOrgUnitIcon(input.icon as string | null | undefined);
  const identityContent = normalizeOrgUnitIdentityContent(identityRaw as string);
  const identityHash = computeOrgUnitIdentityHash(identityContent);
  const cleanIdempotencyKey = typeof input.idempotencyKey === 'string' && input.idempotencyKey.trim()
    ? input.idempotencyKey.trim()
    : null;

  return runIdentityTransaction(db, lockKeyForUser(input.userId), async (tx) => {
    const id = cleanIdempotencyKey
      ? deriveIdempotentOrgUnitId(input.userId, cleanIdempotencyKey)
      : `ou_${crypto.randomBytes(12).toString('hex')}`;

    if (cleanIdempotencyKey) {
      const existingUnit = await tx.queryOne<OrgUnitRow>(
        `SELECT id, user_id, parent_id, kind, name, icon, sort_order,
                head_server_id, head_session_key, identity_content, identity_hash,
                identity_revision, created_at, updated_at
           FROM org_units
          WHERE id = $1 AND user_id = $2
          LIMIT 1`,
        [id, input.userId],
      );
      if (existingUnit) {
        const samePayload = (existingUnit.parent_id ?? null) === parentId
          && existingUnit.kind === input.kind
          && existingUnit.name === name;
        if (!samePayload) {
          throw new OrgUnitValidationError(ORG_UNIT_ERRORS.IDEMPOTENCY_CONFLICT, 409);
        }
        const snapshot = await readSnapshotOnDb(tx, input.userId);
        return { unit: mapOrgUnitRow(existingUnit), snapshot, idempotentReused: true };
      }
    }

    const existing = await tx.query<{ id: string; parent_id: string | null }>(
      `SELECT id, parent_id FROM org_units WHERE user_id = $1`,
      [input.userId],
    );
    const check = validateOrgUnitTreeOperation(
      existing.map((row) => ({ id: row.id, parentId: row.parent_id })),
      { type: 'create', parentId },
    );
    if (!check.ok) {
      throw new OrgUnitValidationError(check.code, mapTreeErrorStatus(check.code));
    }

    const now = Date.now();
    const row = await tx.queryOne<OrgUnitRow>(
      `INSERT INTO org_units
         (id, user_id, parent_id, kind, name, icon, sort_order,
          head_server_id, head_session_key, identity_content, identity_hash,
          identity_revision, created_at, updated_at)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, 1, $12, $12)
       RETURNING id, user_id, parent_id, kind, name, icon, sort_order,
                 head_server_id, head_session_key, identity_content, identity_hash,
                 identity_revision, created_at, updated_at`,
      [
        id,
        input.userId,
        parentId,
        input.kind,
        name,
        icon,
        sortOrder,
        head.headServerId,
        head.headSessionKey,
        identityContent,
        identityHash,
        now,
      ],
    );
    if (!row) throw new Error('org_unit_insert_failed');
    const state = await bumpOrgUnitState(tx, input.userId, now);
    await emitOrgUnitNotify(tx, {
      userId: input.userId,
      version: Number(state.version),
      updatedAt: Number(state.updated_at),
    });
    const snapshot = await readSnapshotOnDb(tx, input.userId);
    return { unit: mapOrgUnitRow(row), snapshot };
  });
}

export interface UpdateOrgUnitInput {
  userId: string;
  unitId: string;
  parentId?: string | null;
  kind?: unknown;
  name?: unknown;
  icon?: unknown;
  sortOrder?: unknown;
  headServerId?: unknown;
  headSessionKey?: unknown;
  identityContent?: unknown;
}

export async function updateOrgUnit(
  db: Database,
  input: UpdateOrgUnitInput,
): Promise<{ unit: OrgUnitRecord; snapshot: OrgUnitTreeSnapshot }> {
  if (input.kind !== undefined && !isOrgUnitKind(input.kind)) {
    throw new OrgUnitValidationError(ORG_UNIT_ERRORS.KIND_INVALID, 400);
  }
  if (input.name !== undefined) {
    const nameErr = orgUnitNameError(input.name);
    if (nameErr) throw new OrgUnitValidationError(nameErr, 400);
  }
  if (input.icon !== undefined) {
    const iconErr = orgUnitIconError(input.icon);
    if (iconErr) throw new OrgUnitValidationError(iconErr, 400);
  }
  if (input.identityContent !== undefined) {
    const identityErr = orgUnitIdentityContentError(input.identityContent);
    if (identityErr) throw new OrgUnitValidationError(identityErr, 400);
  }
  if (input.sortOrder !== undefined && (typeof input.sortOrder !== 'number' || !Number.isFinite(input.sortOrder))) {
    throw new OrgUnitValidationError(ORG_UNIT_ERRORS.INVALID_REQUEST, 400);
  }

  return runIdentityTransaction(db, lockKeyForUser(input.userId), async (tx) => {
    const allUnits = await tx.query<OrgUnitRow>(
      `SELECT id, user_id, parent_id, kind, name, icon, sort_order,
              head_server_id, head_session_key, identity_content, identity_hash,
              identity_revision, created_at, updated_at
         FROM org_units
        WHERE user_id = $1`,
      [input.userId],
    );
    const current = allUnits.find((row) => row.id === input.unitId);
    if (!current) {
      throw new OrgUnitValidationError(ORG_UNIT_ERRORS.NOT_FOUND, 404);
    }

    let nextParentId = current.parent_id;
    if (input.parentId !== undefined) {
      if (input.parentId === null || input.parentId === '') {
        nextParentId = null;
      } else if (typeof input.parentId === 'string') {
        nextParentId = input.parentId.trim() || null;
      } else {
        throw new OrgUnitValidationError(ORG_UNIT_ERRORS.INVALID_REQUEST, 400);
      }
      const check = validateOrgUnitTreeOperation(
        allUnits.map((row) => ({ id: row.id, parentId: row.parent_id })),
        { type: 'reparent', unitId: input.unitId, newParentId: nextParentId },
      );
      if (!check.ok) {
        throw new OrgUnitValidationError(check.code, mapTreeErrorStatus(check.code));
      }
    }

    const nextKind = input.kind !== undefined ? input.kind as OrgUnitKind : current.kind;
    const nextName = input.name !== undefined ? normalizeOrgUnitName(input.name as string) : current.name;
    const nextIcon = input.icon !== undefined ? normalizeOrgUnitIcon(input.icon as string | null) : current.icon;
    const nextSortOrder = input.sortOrder !== undefined ? Math.trunc(input.sortOrder as number) : Number(current.sort_order);

    let nextHeadServerId = current.head_server_id;
    let nextHeadSessionKey = current.head_session_key;
    if (input.headServerId !== undefined || input.headSessionKey !== undefined) {
      const merged = normalizeHeadPair(
        input.headServerId !== undefined ? input.headServerId : current.head_server_id,
        input.headSessionKey !== undefined ? input.headSessionKey : current.head_session_key,
      );
      nextHeadServerId = merged.headServerId;
      nextHeadSessionKey = merged.headSessionKey;
    }

    let nextIdentityContent = current.identity_content ?? '';
    let nextIdentityHash = current.identity_hash ?? '';
    let nextIdentityRevision = Number(current.identity_revision);
    if (input.identityContent !== undefined) {
      nextIdentityContent = normalizeOrgUnitIdentityContent(input.identityContent as string);
      nextIdentityHash = computeOrgUnitIdentityHash(nextIdentityContent);
      if (nextIdentityHash !== (current.identity_hash ?? '')) {
        nextIdentityRevision += 1;
      }
    }

    const now = Date.now();
    const updated = await tx.queryOne<OrgUnitRow>(
      `UPDATE org_units
          SET parent_id = $3,
              kind = $4,
              name = $5,
              icon = $6,
              sort_order = $7,
              head_server_id = $8,
              head_session_key = $9,
              identity_content = $10,
              identity_hash = $11,
              identity_revision = $12,
              updated_at = $13
        WHERE id = $1 AND user_id = $2
        RETURNING id, user_id, parent_id, kind, name, icon, sort_order,
                  head_server_id, head_session_key, identity_content, identity_hash,
                  identity_revision, created_at, updated_at`,
      [
        input.unitId,
        input.userId,
        nextParentId,
        nextKind,
        nextName,
        nextIcon,
        nextSortOrder,
        nextHeadServerId,
        nextHeadSessionKey,
        nextIdentityContent,
        nextIdentityHash,
        nextIdentityRevision,
        now,
      ],
    );
    if (!updated) throw new OrgUnitValidationError(ORG_UNIT_ERRORS.NOT_FOUND, 404);
    const state = await bumpOrgUnitState(tx, input.userId, now);
    await emitOrgUnitNotify(tx, {
      userId: input.userId,
      version: Number(state.version),
      updatedAt: Number(state.updated_at),
    });
    const snapshot = await readSnapshotOnDb(tx, input.userId);
    return { unit: mapOrgUnitRow(updated), snapshot };
  });
}

export async function deleteOrgUnit(
  db: Database,
  input: { userId: string; unitId: string; mode?: unknown },
): Promise<{ deletedIds: string[]; mode: OrgUnitDeleteMode; snapshot: OrgUnitTreeSnapshot }> {
  const mode: OrgUnitDeleteMode = input.mode === undefined
    ? ORG_UNIT_DELETE_MODES.REPARENT
    : isOrgUnitDeleteMode(input.mode)
      ? input.mode
      : (() => { throw new OrgUnitValidationError(ORG_UNIT_ERRORS.INVALID_REQUEST, 400); })();

  return runIdentityTransaction(db, lockKeyForUser(input.userId), async (tx) => {
    const allUnits = await tx.query<{ id: string; parent_id: string | null }>(
      `SELECT id, parent_id FROM org_units WHERE user_id = $1`,
      [input.userId],
    );
    const target = allUnits.find((row) => row.id === input.unitId);
    if (!target) {
      throw new OrgUnitValidationError(ORG_UNIT_ERRORS.NOT_FOUND, 404);
    }

    const now = Date.now();
    let deletedIds: string[];
    if (mode === ORG_UNIT_DELETE_MODES.REPARENT) {
      // Reparent direct children before deleting target so ON DELETE SET NULL never orphans them.
      await tx.execute(
        `UPDATE org_units SET parent_id = $3, updated_at = $4
          WHERE user_id = $1 AND parent_id = $2`,
        [input.userId, input.unitId, target.parent_id, now],
      );
      await tx.execute(
        `DELETE FROM org_unit_bindings WHERE user_id = $1 AND unit_id = $2`,
        [input.userId, input.unitId],
      );
      await tx.execute(
        `DELETE FROM org_units WHERE user_id = $1 AND id = $2`,
        [input.userId, input.unitId],
      );
      deletedIds = [input.unitId];
    } else {
      deletedIds = collectOrgUnitSubtreeIds(
        allUnits.map((row) => ({ id: row.id, parentId: row.parent_id })),
        input.unitId,
      );
      await tx.execute(
        `DELETE FROM org_unit_bindings WHERE user_id = $1 AND unit_id = ANY($2::text[])`,
        [input.userId, deletedIds],
      );
      await tx.execute(
        `DELETE FROM org_units WHERE user_id = $1 AND id = ANY($2::text[])`,
        [input.userId, deletedIds],
      );
    }

    const state = await bumpOrgUnitState(tx, input.userId, now);
    await emitOrgUnitNotify(tx, {
      userId: input.userId,
      version: Number(state.version),
      updatedAt: Number(state.updated_at),
    });
    const snapshot = await readSnapshotOnDb(tx, input.userId);
    return { deletedIds, mode, snapshot };
  });
}

export async function upsertOrgUnitBinding(
  db: Database,
  input: {
    userId: string;
    targetType: unknown;
    targetKey: unknown;
    unitId: string | null;
  },
): Promise<{ binding: OrgUnitBinding | null; snapshot: OrgUnitTreeSnapshot }> {
  const validKey = validateOrgUnitBindingKey(input.targetType, input.targetKey);
  if (!validKey.ok) {
    throw new OrgUnitValidationError(validKey.code, 400);
  }
  // Only explicit `null` removes an existing binding; missing or blank values fail closed.
  let unitId: string | null;
  if (input.unitId === null) {
    unitId = null;
  } else if (typeof input.unitId === 'string') {
    const trimmed = input.unitId.trim();
    if (!trimmed) {
      throw new OrgUnitValidationError(ORG_UNIT_ERRORS.BINDING_INVALID, 400);
    }
    unitId = trimmed;
  } else {
    throw new OrgUnitValidationError(ORG_UNIT_ERRORS.BINDING_INVALID, 400);
  }

  return runIdentityTransaction(db, lockKeyForUser(input.userId), async (tx) => {
    const now = Date.now();
    let binding: OrgUnitBinding | null = null;
    if (unitId === null) {
      await tx.execute(
        `DELETE FROM org_unit_bindings
          WHERE user_id = $1 AND target_type = $2 AND target_key = $3`,
        [input.userId, validKey.targetType, validKey.targetKey],
      );
    } else {
      const ownerRow = await tx.queryOne<{ id: string }>(
        `SELECT id FROM org_units WHERE user_id = $1 AND id = $2`,
        [input.userId, unitId],
      );
      if (!ownerRow) {
        throw new OrgUnitValidationError(ORG_UNIT_ERRORS.NOT_FOUND, 404);
      }
      const row = await tx.queryOne<OrgUnitBindingRow>(
        `INSERT INTO org_unit_bindings (user_id, target_type, target_key, unit_id, updated_at)
         VALUES ($1, $2, $3, $4, $5)
         ON CONFLICT (user_id, target_type, target_key) DO UPDATE SET
           unit_id = excluded.unit_id,
           updated_at = excluded.updated_at
         RETURNING user_id, target_type, target_key, unit_id, updated_at`,
        [input.userId, validKey.targetType, validKey.targetKey, unitId, now],
      );
      if (row) binding = mapOrgUnitBindingRow(row);
    }

    const state = await bumpOrgUnitState(tx, input.userId, now);
    await emitOrgUnitNotify(tx, {
      userId: input.userId,
      version: Number(state.version),
      updatedAt: Number(state.updated_at),
    });
    const snapshot = await readSnapshotOnDb(tx, input.userId);
    return { binding, snapshot };
  });
}

export async function batchInitOrgUnits(
  db: Database,
  input: {
    userId: string;
    nodes: OrgUnitBatchInitNodeInput[];
  },
): Promise<OrgUnitBatchInitResult> {
  return runIdentityTransaction(db, lockKeyForUser(input.userId), async (tx) => {
    const existing = await tx.query<{ id: string; parent_id: string | null }>(
      `SELECT id, parent_id FROM org_units WHERE user_id = $1`,
      [input.userId],
    );
    const ordered = validateAndOrderOrgUnitBatchInit(
      existing.map((row) => ({ id: row.id, parentId: row.parent_id })),
      input.nodes,
    );
    if (!ordered.ok) {
      throw new OrgUnitValidationError(ordered.code, 400, ordered.refId);
    }

    const now = Date.now();
    const createdByRefId: Record<string, string> = {};
    for (const node of ordered.nodes) {
      const head = normalizeHeadPair(node.headServerId, node.headSessionKey);
      const id = `ou_${crypto.randomBytes(12).toString('hex')}`;
      const parentId = node.parentRefId ? (createdByRefId[node.parentRefId] ?? null) : null;
      await tx.execute(
        `INSERT INTO org_units
           (id, user_id, parent_id, kind, name, icon, sort_order,
            head_server_id, head_session_key, identity_content, identity_hash,
            identity_revision, created_at, updated_at)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, 1, $12, $12)`,
        [
          id,
          input.userId,
          parentId,
          node.kind,
          node.name,
          node.icon,
          node.sortOrder,
          head.headServerId,
          head.headSessionKey,
          node.identityContent,
          node.identityHash,
          now,
        ],
      );
      createdByRefId[node.refId] = id;
    }

    const state = await bumpOrgUnitState(tx, input.userId, now);
    await emitOrgUnitNotify(tx, {
      userId: input.userId,
      version: Number(state.version),
      updatedAt: Number(state.updated_at),
    });
    const snapshot = await readSnapshotOnDb(tx, input.userId);
    return {
      snapshot,
      createdByRefId,
      createdCount: ordered.nodes.length,
    };
  });
}

export interface SessionCanonicalKeyUpdate {
  name: string;
  canonicalProjectKey: string | null;
}

export async function persistSessionCanonicalProjectKeys(
  db: Pick<Database, 'execute'>,
  serverId: string,
  updates: ReadonlyArray<SessionCanonicalKeyUpdate>,
): Promise<void> {
  if (!serverId || updates.length === 0) return;
  const names = updates.map((u) => u.name);
  const keys = updates.map((u) => u.canonicalProjectKey);
  await db.execute(
    `UPDATE sessions AS s
        SET canonical_project_key = v.canonical_project_key
       FROM unnest($2::text[], $3::text[]) AS v(name, canonical_project_key)
      WHERE s.server_id = $1
        AND s.name = v.name
        AND s.canonical_project_key IS DISTINCT FROM v.canonical_project_key`,
    [serverId, names, keys],
  );
}

/**
 * Serialized, generation-guarded queue that coalesces per-session
 * canonical_project_key updates so older async writes can never overwrite newer
 * values, and records committed state only after DB persistence succeeds.
 */
export class SessionCanonicalKeySyncQueue {
  private lastCommitted = new Map<string, string | null>();
  private pending = new Map<string, string | null>();
  private keySeq = new Map<string, number>();
  private inFlight: Promise<void> | null = null;
  private generation = 0;

  reset(): void {
    this.generation += 1;
    this.lastCommitted.clear();
    this.pending.clear();
    this.keySeq.clear();
  }

  prune(activeNames: ReadonlySet<string>): void {
    for (const name of [...this.lastCommitted.keys()]) {
      if (!activeNames.has(name)) this.lastCommitted.delete(name);
    }
    for (const name of [...this.pending.keys()]) {
      if (!activeNames.has(name)) this.pending.delete(name);
    }
    for (const name of [...this.keySeq.keys()]) {
      if (!activeNames.has(name)) this.keySeq.delete(name);
    }
  }

  enqueue(
    db: Pick<Database, 'execute'>,
    serverId: string,
    updates: ReadonlyArray<SessionCanonicalKeyUpdate>,
    onError?: (err: unknown) => void,
  ): Promise<void> {
    if (!serverId) return Promise.resolve();
    let added = false;
    for (const { name, canonicalProjectKey } of updates) {
      if (!name) continue;
      if (this.pending.has(name)) {
        this.pending.set(name, canonicalProjectKey);
        this.keySeq.set(name, (this.keySeq.get(name) ?? 0) + 1);
        added = true;
        continue;
      }
      if (!this.lastCommitted.has(name) || this.lastCommitted.get(name) !== canonicalProjectKey) {
        this.pending.set(name, canonicalProjectKey);
        this.keySeq.set(name, (this.keySeq.get(name) ?? 0) + 1);
        added = true;
      }
    }
    if (!added && !this.inFlight) return Promise.resolve();
    if (this.inFlight) return this.inFlight;

    const run = async (): Promise<void> => {
      while (this.pending.size > 0) {
        const gen = this.generation;
        const batchEntries = [...this.pending.entries()];
        this.pending.clear();
        // Invalidate dedup state immediately when popping an in-flight batch so an
        // ABA transition (committed A -> in-flight B -> latest A) is never dropped.
        const batchSeqs = new Map<string, number>();
        const batch: SessionCanonicalKeyUpdate[] = batchEntries.map(([name, canonicalProjectKey]) => {
          this.lastCommitted.delete(name);
          batchSeqs.set(name, this.keySeq.get(name) ?? 0);
          return { name, canonicalProjectKey };
        });
        try {
          await persistSessionCanonicalProjectKeys(db, serverId, batch);
          if (gen === this.generation) {
            for (const { name, canonicalProjectKey } of batch) {
              if (!this.pending.has(name) && this.keySeq.get(name) === batchSeqs.get(name)) {
                this.lastCommitted.set(name, canonicalProjectKey);
              }
            }
          }
        } catch (err) {
          onError?.(err);
        }
      }
    };

    const p = run().finally(() => {
      if (this.inFlight === p) this.inFlight = null;
    });
    this.inFlight = p;
    return p;
  }
}

/**
 * Derive the 3-state canonical_project_key persistence value from a full session
 * list entry:
 *   - non-empty string: daemon explicitly reported a canonical repository key
 *   - '' (empty string): daemon explicitly sent `contextNamespace` with no canonical key
 *   - null (SQL NULL): `contextNamespace` omitted -> invalidate any stale persisted key
 */
export function resolveSessionListCanonicalKeyForPersist(
  row: Record<string, unknown>,
  computedCanonicalKey: string,
): string | null {
  if (Object.prototype.hasOwnProperty.call(row, 'contextNamespace')) {
    return computedCanonicalKey || '';
  }
  return null;
}

export function buildOrgUnitHeadSubtreeChecker(
  snapshot: OrgUnitTreeSnapshot,
  hostServerId: string,
  hostSessionKey: string,
): ((target: SessionOrgUnitTarget, opts?: { canonicalKeyKnown?: boolean }) => boolean) | null {
  const headedUnitIds = snapshot.units
    .filter((unit) => unit.headServerId === hostServerId && unit.headSessionKey === hostSessionKey)
    .map((unit) => unit.id);
  if (headedUnitIds.length === 0) return null;

  const hasCanonicalProjectBinding = snapshot.bindings.some(
    (b) => b.targetType === ORG_UNIT_BINDING_TARGET_TYPES.PROJECT && isCanonicalProjectIdentityKey(b.targetKey),
  );

  return (target: SessionOrgUnitTarget, opts?: { canonicalKeyKnown?: boolean }): boolean => {
    // When canonical project key is unknown (e.g., unsynced/legacy target across pods)
    // and canonical project bindings exist, suppress project-name fallback so a conflicting
    // name binding can never bypass canonical precedence.
    const suppressProjectFallback = opts?.canonicalKeyKnown === false && hasCanonicalProjectBinding;
    const effectiveTarget: SessionOrgUnitTarget = suppressProjectFallback
      ? { ...target, projectKey: null }
      : target;
    const targetUnitId = resolveSessionOrgUnitId(snapshot.bindings, effectiveTarget);
    if (!targetUnitId) return false;
    return headedUnitIds.some((headUnitId) => isOrgUnitInSubtree(snapshot.units, headUnitId, targetUnitId));
  };
}

export function resolveServerCanonicalProjectKey(input: {
  liveCanonicalKey: string | null | undefined;
  persistedCanonicalKey: string | null | undefined;
}): { canonicalProjectKey: string | null; canonicalKeyKnown: boolean } {
  if (typeof input.liveCanonicalKey === 'string' && input.liveCanonicalKey.trim()) {
    return { canonicalProjectKey: input.liveCanonicalKey.trim(), canonicalKeyKnown: true };
  }
  if (typeof input.persistedCanonicalKey === 'string') {
    const trimmed = input.persistedCanonicalKey.trim();
    return { canonicalProjectKey: trimmed || null, canonicalKeyKnown: true };
  }
  return { canonicalProjectKey: null, canonicalKeyKnown: false };
}

export function buildServerSessionOrgUnitTarget(input: {
  serverId: string;
  sessionName: string;
  projectName?: string | null;
  canonicalProjectKey?: string | null;
}): SessionOrgUnitTarget {
  const canonicalProjectKey = typeof input.canonicalProjectKey === 'string' && input.canonicalProjectKey.trim()
    ? input.canonicalProjectKey.trim()
    : null;
  const projectKey = typeof input.projectName === 'string' && input.projectName.trim()
    ? input.projectName.trim()
    : null;
  return {
    serverId: input.serverId,
    sessionName: input.sessionName,
    parentSession: null,
    canonicalProjectKey,
    projectKey,
  };
}

/**
 * True ONLY when `hostServerId:hostSessionKey` is configured as `head` of an org
 * unit `U` owned by `userId` AND `targetServerId:targetSessionKey` resolves to `U`
 * or any descendant of `U` (strictly same user, cycle-safe).
 */
export async function isOrgUnitHeadSubtreeTarget(
  db: Pick<Database, 'query' | 'queryOne'>,
  input: {
    userId: string;
    hostServerId: string;
    hostSessionKey: string;
    targetServerId: string;
    targetSessionKey: string;
    targetProjectKey?: string | null;
    targetCanonicalProjectKey?: string | null;
    resolveCanonicalProjectKey?: (serverId: string, sessionName: string) => string | null;
  },
): Promise<boolean> {
  const snapshot = await readSnapshotOnDb(db, input.userId);
  const checker = buildOrgUnitHeadSubtreeChecker(snapshot, input.hostServerId, input.hostSessionKey);
  if (!checker) return false;

  const targetRow = await db.queryOne<{ project_name: string | null; canonical_project_key?: string | null }>(
    `SELECT project_name, canonical_project_key FROM sessions WHERE server_id = $1 AND name = $2 LIMIT 1`,
    [input.targetServerId, input.targetSessionKey],
  );
  const projectKey = input.targetProjectKey ?? targetRow?.project_name ?? null;
  const liveCanonicalKey = input.targetCanonicalProjectKey !== undefined
    ? input.targetCanonicalProjectKey
    : (input.resolveCanonicalProjectKey ? input.resolveCanonicalProjectKey(input.targetServerId, input.targetSessionKey) : null);
  const { canonicalProjectKey, canonicalKeyKnown } = resolveServerCanonicalProjectKey({
    liveCanonicalKey,
    persistedCanonicalKey: targetRow?.canonical_project_key,
  });

  return checker(
    buildServerSessionOrgUnitTarget({
      serverId: input.targetServerId,
      sessionName: input.targetSessionKey,
      projectName: projectKey,
      canonicalProjectKey,
    }),
    { canonicalKeyKnown },
  );
}

export { ORG_UNIT_BINDING_TARGET_TYPES };
