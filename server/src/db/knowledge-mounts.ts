/**
 * Postgres queries for cloud-authoritative 3-layer Knowledge Base mounts
 * (`knowledge_mounts`), per-scope `inherit_user_mounts` preferences
 * (`knowledge_scope_prefs`), and atomic legacy `ai_index_mode='pin'` migration.
 */

import { randomUUID } from 'node:crypto';
import {
  KNOWLEDGE_MOUNT_LEGACY_ID_PREFIX,
  KNOWLEDGE_MOUNT_MAX_NOTE_CHARS,
  KNOWLEDGE_MOUNT_MAX_SCOPE_ID_CHARS,
  KNOWLEDGE_MOUNT_MAX_TARGET_ID_CHARS,
  KNOWLEDGE_MOUNT_MODES,
  KNOWLEDGE_MOUNT_SCOPE_TYPES,
  KNOWLEDGE_MOUNT_TARGET_TYPES,
  isKnowledgeMountMode,
  isKnowledgeMountScopeType,
  isKnowledgeMountTargetType,
  normalizeKnowledgeMountScopeId,
  type KnowledgeMountMode,
  type KnowledgeMountRecord,
  type KnowledgeMountScopeType,
  type KnowledgeMountTargetType,
  type KnowledgeScopePrefRecord,
} from '../../../shared/knowledge-mounts.js';
import type { Database } from './client.js';
import { runWithCloudDocTx } from '../services/cloud-doc-editor-sessions.js';

export class KnowledgeMountValidationError extends Error {
  readonly code: string;
  readonly status: number;

  constructor(code: string, message: string, status = 400) {
    super(message);
    this.name = 'KnowledgeMountValidationError';
    this.code = code;
    this.status = status;
  }
}

interface KnowledgeMountRow {
  id: string;
  user_id: string;
  scope_type: KnowledgeMountScopeType;
  scope_id: string;
  target_type: KnowledgeMountTargetType;
  target_id: string;
  mount_mode: KnowledgeMountMode;
  note: string;
  created_at: number | string;
  updated_at: number | string;
}

interface KnowledgeScopePrefRow {
  user_id: string;
  scope_type: KnowledgeMountScopeType;
  scope_id: string;
  inherit_user_mounts: boolean;
  updated_at: number | string;
}

export interface LegacyPinnedDocRow {
  id: string;
  name: string;
  ext: string;
  folder_id: string | null;
  ai_summary: string;
  updated_at: number | string;
}

export interface LegacyPinnedFolderRow {
  id: string;
  name: string;
  parent_id: string | null;
  updated_at: number | string;
}

function toNum(v: number | string | null | undefined): number {
  if (typeof v === 'number') return Number.isFinite(v) ? v : 0;
  if (typeof v === 'string') {
    const n = Number(v);
    return Number.isFinite(n) ? n : 0;
  }
  return 0;
}

function rowToKnowledgeMount(row: KnowledgeMountRow): KnowledgeMountRecord {
  return {
    id: row.id,
    userId: row.user_id,
    scopeType: row.scope_type,
    scopeId: row.scope_id ?? '',
    targetType: row.target_type,
    targetId: row.target_id,
    mountMode: row.mount_mode,
    note: row.note ?? '',
    createdAt: toNum(row.created_at),
    updatedAt: toNum(row.updated_at),
  };
}

function rowToScopePref(row: KnowledgeScopePrefRow): KnowledgeScopePrefRecord {
  return {
    userId: row.user_id,
    scopeType: row.scope_type,
    scopeId: row.scope_id ?? '',
    inheritUserMounts: Boolean(row.inherit_user_mounts),
    updatedAt: toNum(row.updated_at),
  };
}

function validateScopeInput(
  rawScopeType: unknown,
  rawScopeId: unknown,
  sharedSession?: boolean,
): { scopeType: KnowledgeMountScopeType; scopeId: string } {
  if (!isKnowledgeMountScopeType(rawScopeType)) {
    throw new KnowledgeMountValidationError(
      'knowledge_mount_invalid_scope',
      'scopeType must be user, org_unit, or project',
      400,
    );
  }
  if (sharedSession && rawScopeType === KNOWLEDGE_MOUNT_SCOPE_TYPES.USER) {
    throw new KnowledgeMountValidationError(
      'knowledge_mount_forbidden',
      'user-scope mounts are not accessible in shared sessions',
      403,
    );
  }
  const scopeId = normalizeKnowledgeMountScopeId(rawScopeType, rawScopeId);
  if (rawScopeType !== KNOWLEDGE_MOUNT_SCOPE_TYPES.USER && !scopeId) {
    throw new KnowledgeMountValidationError(
      'knowledge_mount_scope_id_required',
      `scopeId is required for ${rawScopeType} scope`,
      400,
    );
  }
  if (scopeId.length > KNOWLEDGE_MOUNT_MAX_SCOPE_ID_CHARS) {
    throw new KnowledgeMountValidationError(
      'knowledge_mount_scope_id_too_long',
      'scopeId exceeds max length',
      400,
    );
  }
  return { scopeType: rawScopeType, scopeId };
}

function validateTargetInput(
  rawTargetType: unknown,
  rawTargetId: unknown,
): { targetType: KnowledgeMountTargetType; targetId: string } {
  if (!isKnowledgeMountTargetType(rawTargetType)) {
    throw new KnowledgeMountValidationError(
      'knowledge_mount_invalid_target_type',
      'targetType must be cloud_doc or cloud_folder',
      400,
    );
  }
  const targetId = typeof rawTargetId === 'string' ? rawTargetId.trim() : '';
  if (!targetId || targetId.length > KNOWLEDGE_MOUNT_MAX_TARGET_ID_CHARS) {
    throw new KnowledgeMountValidationError(
      'knowledge_mount_invalid_target_id',
      'Valid targetId is required',
      400,
    );
  }
  return { targetType: rawTargetType, targetId };
}

function validateNote(rawNote: unknown): string {
  if (rawNote === undefined || rawNote === null) return '';
  if (typeof rawNote !== 'string') return '';
  return rawNote.replace(/[\r\n\t\x00-\x1f\x7f]/g, ' ').trim().slice(0, KNOWLEDGE_MOUNT_MAX_NOTE_CHARS);
}

export async function listKnowledgeMountsForUser(
  db: Database,
  userId: string,
): Promise<KnowledgeMountRecord[]> {
  const rows = await db.query<KnowledgeMountRow>(
    `SELECT id, user_id, scope_type, scope_id, target_type, target_id,
            mount_mode, note, created_at, updated_at
       FROM knowledge_mounts
      WHERE user_id = $1
      ORDER BY updated_at DESC, id ASC`,
    [userId],
  );
  return rows.map(rowToKnowledgeMount);
}

export async function getKnowledgeMountById(
  db: Database,
  userId: string,
  mountId: string,
): Promise<KnowledgeMountRecord | null> {
  const row = await db.queryOne<KnowledgeMountRow>(
    `SELECT id, user_id, scope_type, scope_id, target_type, target_id,
            mount_mode, note, created_at, updated_at
       FROM knowledge_mounts
      WHERE user_id = $1 AND id = $2
      LIMIT 1`,
    [userId, mountId],
  );
  return row ? rowToKnowledgeMount(row) : null;
}

export async function listKnowledgeScopePrefsForUser(
  db: Database,
  userId: string,
): Promise<KnowledgeScopePrefRecord[]> {
  const rows = await db.query<KnowledgeScopePrefRow>(
    `SELECT user_id, scope_type, scope_id, inherit_user_mounts, updated_at
       FROM knowledge_scope_prefs
      WHERE user_id = $1`,
    [userId],
  );
  return rows.map(rowToScopePref);
}

export async function upsertKnowledgeMount(
  db: Database,
  params: {
    userId: string;
    scopeType: unknown;
    scopeId?: unknown;
    targetType: unknown;
    targetId: unknown;
    mountMode?: unknown;
    note?: unknown;
    sharedSession?: boolean;
    now?: number;
  },
): Promise<KnowledgeMountRecord> {
  const { scopeType, scopeId } = validateScopeInput(params.scopeType, params.scopeId, params.sharedSession);
  const { targetType, targetId } = validateTargetInput(params.targetType, params.targetId);
  const mountMode: KnowledgeMountMode = params.mountMode === undefined
    ? KNOWLEDGE_MOUNT_MODES.ACTIVE
    : isKnowledgeMountMode(params.mountMode)
      ? params.mountMode
      : (() => {
          throw new KnowledgeMountValidationError(
            'knowledge_mount_invalid_mode',
            'mountMode must be active or exclude',
            400,
          );
        })();
  const note = validateNote(params.note);
  const now = params.now ?? Date.now();
  const id = `km_${randomUUID().replace(/-/g, '').slice(0, 20)}`;

  const row = await db.queryOne<KnowledgeMountRow>(
    `INSERT INTO knowledge_mounts (
       id, user_id, scope_type, scope_id, target_type, target_id,
       mount_mode, note, created_at, updated_at
     ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10)
     ON CONFLICT (user_id, scope_type, scope_id, target_type, target_id)
     DO UPDATE SET
       mount_mode = EXCLUDED.mount_mode,
       note = CASE WHEN EXCLUDED.note = '' THEN knowledge_mounts.note ELSE EXCLUDED.note END,
       updated_at = EXCLUDED.updated_at
     RETURNING id, user_id, scope_type, scope_id, target_type, target_id,
               mount_mode, note, created_at, updated_at`,
    [id, params.userId, scopeType, scopeId, targetType, targetId, mountMode, note, now, now],
  );
  if (!row) {
    throw new KnowledgeMountValidationError('knowledge_mount_write_failed', 'Failed to persist mount', 500);
  }
  return rowToKnowledgeMount(row);
}

export async function deleteKnowledgeMountById(
  db: Database,
  userId: string,
  mountId: string,
): Promise<KnowledgeMountRecord | null> {
  const row = await db.queryOne<KnowledgeMountRow>(
    `DELETE FROM knowledge_mounts
      WHERE user_id = $1 AND id = $2
      RETURNING id, user_id, scope_type, scope_id, target_type, target_id,
                mount_mode, note, created_at, updated_at`,
    [userId, mountId],
  );
  return row ? rowToKnowledgeMount(row) : null;
}

export async function setKnowledgeScopeInheritUserMounts(
  db: Database,
  params: {
    userId: string;
    scopeType: unknown;
    scopeId?: unknown;
    inheritUserMounts: unknown;
    now?: number;
  },
): Promise<KnowledgeScopePrefRecord> {
  const { scopeType, scopeId } = validateScopeInput(params.scopeType, params.scopeId);
  if (scopeType === KNOWLEDGE_MOUNT_SCOPE_TYPES.USER) {
    throw new KnowledgeMountValidationError(
      'knowledge_mount_invalid_pref_scope',
      'inheritUserMounts only applies to org_unit or project scopes',
      400,
    );
  }
  if (typeof params.inheritUserMounts !== 'boolean') {
    throw new KnowledgeMountValidationError(
      'knowledge_mount_invalid_pref_value',
      'inheritUserMounts must be a boolean',
      400,
    );
  }
  const now = params.now ?? Date.now();
  const row = await db.queryOne<KnowledgeScopePrefRow>(
    `INSERT INTO knowledge_scope_prefs (user_id, scope_type, scope_id, inherit_user_mounts, updated_at)
     VALUES ($1, $2, $3, $4, $5)
     ON CONFLICT (user_id, scope_type, scope_id)
     DO UPDATE SET
       inherit_user_mounts = EXCLUDED.inherit_user_mounts,
       updated_at = EXCLUDED.updated_at
     RETURNING user_id, scope_type, scope_id, inherit_user_mounts, updated_at`,
    [params.userId, scopeType, scopeId, params.inheritUserMounts, now],
  );
  if (!row) {
    throw new KnowledgeMountValidationError('knowledge_mount_pref_write_failed', 'Failed to save preference', 500);
  }
  return rowToScopePref(row);
}

export async function listLegacyPinnedItemsForUser(
  db: Database,
  userId: string,
): Promise<{ docs: LegacyPinnedDocRow[]; folders: LegacyPinnedFolderRow[] }> {
  const [docs, folders] = await Promise.all([
    db.query<LegacyPinnedDocRow>(
      `SELECT id, name, ext, folder_id, ai_summary, updated_at
         FROM cloud_docs
        WHERE user_id = $1 AND ai_index_mode = 'pin'
        ORDER BY updated_at DESC, name ASC`,
      [userId],
    ),
    db.query<LegacyPinnedFolderRow>(
      `SELECT id, name, parent_id, updated_at
         FROM cloud_doc_folders
        WHERE user_id = $1 AND ai_index_mode = 'pin'
        ORDER BY updated_at DESC, name ASC`,
      [userId],
    ),
  ]);
  return { docs, folders };
}

/**
 * Atomically migrate a legacy global `ai_index_mode = 'pin'` Cloud Doc or folder
 * into a scoped `knowledge_mounts` row (`org_unit` or `project`) and reset its
 * global `ai_index_mode` back to `'auto'` so it no longer bleeds globally.
 */
export async function migrateLegacyPinToScope(
  db: Database,
  params: {
    userId: string;
    targetType: unknown;
    targetId: unknown;
    targetScopeType: unknown;
    targetScopeId?: unknown;
    note?: unknown;
    now?: number;
  },
): Promise<{ mount: KnowledgeMountRecord; clearedLegacyPin: boolean; targetName: string }> {
  const { targetType, targetId } = validateTargetInput(params.targetType, params.targetId);
  const { scopeType, scopeId } = validateScopeInput(params.targetScopeType, params.targetScopeId);
  const note = validateNote(params.note);
  const now = params.now ?? Date.now();
  const mountId = `km_${randomUUID().replace(/-/g, '').slice(0, 20)}`;

  return runWithCloudDocTx(db, async (tx) => {
    let targetName = targetId;
    let clearedLegacyPin = false;

    if (targetType === KNOWLEDGE_MOUNT_TARGET_TYPES.CLOUD_DOC) {
      const existing = await tx.queryOne<{ id: string; user_id: string; name: string; ai_index_mode: string }>(
        `SELECT id, user_id, name, ai_index_mode FROM cloud_docs WHERE id = $1 FOR UPDATE`,
        [targetId],
      );
      if (!existing) {
        throw new KnowledgeMountValidationError('cloud_doc_not_found', 'Cloud Doc not found', 404);
      }
      if (existing.user_id !== params.userId) {
        throw new KnowledgeMountValidationError('forbidden', 'Only the document owner can migrate a global pin', 403);
      }
      targetName = existing.name;
      if (existing.ai_index_mode === 'pin') {
        await tx.execute(
          `UPDATE cloud_docs SET ai_index_mode = 'auto', updated_at = $1 WHERE id = $2 AND user_id = $3`,
          [now, targetId, params.userId],
        );
        clearedLegacyPin = true;
      }
    } else {
      const existing = await tx.queryOne<{ id: string; user_id: string; name: string; ai_index_mode: string }>(
        `SELECT id, user_id, name, ai_index_mode FROM cloud_doc_folders WHERE id = $1 FOR UPDATE`,
        [targetId],
      );
      if (!existing) {
        throw new KnowledgeMountValidationError('folder_not_found', 'Folder not found', 404);
      }
      if (existing.user_id !== params.userId) {
        throw new KnowledgeMountValidationError('forbidden', 'Only the folder owner can migrate a global pin', 403);
      }
      targetName = existing.name;
      if (existing.ai_index_mode === 'pin') {
        await tx.execute(
          `UPDATE cloud_doc_folders SET ai_index_mode = 'auto', updated_at = $1 WHERE id = $2 AND user_id = $3`,
          [now, targetId, params.userId],
        );
        clearedLegacyPin = true;
      }
    }

    const row = await tx.queryOne<KnowledgeMountRow>(
      `INSERT INTO knowledge_mounts (
         id, user_id, scope_type, scope_id, target_type, target_id,
         mount_mode, note, created_at, updated_at
       ) VALUES ($1, $2, $3, $4, $5, $6, 'active', $7, $8, $9)
       ON CONFLICT (user_id, scope_type, scope_id, target_type, target_id)
       DO UPDATE SET
         mount_mode = 'active',
         note = CASE WHEN EXCLUDED.note = '' THEN knowledge_mounts.note ELSE EXCLUDED.note END,
         updated_at = EXCLUDED.updated_at
       RETURNING id, user_id, scope_type, scope_id, target_type, target_id,
                 mount_mode, note, created_at, updated_at`,
      [mountId, params.userId, scopeType, scopeId, targetType, targetId, note, now, now],
    );
    if (!row) {
      throw new KnowledgeMountValidationError('knowledge_mount_write_failed', 'Failed to persist migrated mount', 500);
    }
    return {
      mount: rowToKnowledgeMount(row),
      clearedLegacyPin,
      targetName,
    };
  });
}

/**
 * Move an existing mount row (or a `legacy:<type>:<id>` virtual pin) to a new scope atomically.
 */
export async function moveKnowledgeMountToScope(
  db: Database,
  params: {
    userId: string;
    mountId?: unknown;
    targetType?: unknown;
    targetId?: unknown;
    targetScopeType: unknown;
    targetScopeId?: unknown;
    note?: unknown;
    now?: number;
  },
): Promise<{ mount: KnowledgeMountRecord; clearedLegacyPin: boolean; previousScope?: { scopeType: KnowledgeMountScopeType; scopeId: string } }> {
  const rawMountId = typeof params.mountId === 'string' ? params.mountId.trim() : '';
  if (rawMountId.startsWith(KNOWLEDGE_MOUNT_LEGACY_ID_PREFIX)) {
    const rest = rawMountId.slice(KNOWLEDGE_MOUNT_LEGACY_ID_PREFIX.length);
    const sepIdx = rest.indexOf(':');
    const parsedType = sepIdx > 0 ? rest.slice(0, sepIdx) : '';
    const parsedId = sepIdx > 0 ? rest.slice(sepIdx + 1) : '';
    const migrated = await migrateLegacyPinToScope(db, {
      userId: params.userId,
      targetType: parsedType,
      targetId: parsedId,
      targetScopeType: params.targetScopeType,
      targetScopeId: params.targetScopeId,
      note: params.note,
      now: params.now,
    });
    return {
      mount: migrated.mount,
      clearedLegacyPin: migrated.clearedLegacyPin,
      previousScope: { scopeType: KNOWLEDGE_MOUNT_SCOPE_TYPES.USER, scopeId: '' },
    };
  }

  if (!rawMountId && params.targetType && params.targetId) {
    const migrated = await migrateLegacyPinToScope(db, {
      userId: params.userId,
      targetType: params.targetType,
      targetId: params.targetId,
      targetScopeType: params.targetScopeType,
      targetScopeId: params.targetScopeId,
      note: params.note,
      now: params.now,
    });
    return {
      mount: migrated.mount,
      clearedLegacyPin: migrated.clearedLegacyPin,
      previousScope: { scopeType: KNOWLEDGE_MOUNT_SCOPE_TYPES.USER, scopeId: '' },
    };
  }

  if (!rawMountId) {
    throw new KnowledgeMountValidationError('knowledge_mount_id_required', 'mountId or targetType+targetId required', 400);
  }
  const { scopeType, scopeId } = validateScopeInput(params.targetScopeType, params.targetScopeId);
  const note = validateNote(params.note);
  const now = params.now ?? Date.now();

  return runWithCloudDocTx(db, async (tx) => {
    const existing = await tx.queryOne<KnowledgeMountRow>(
      `SELECT id, user_id, scope_type, scope_id, target_type, target_id,
              mount_mode, note, created_at, updated_at
         FROM knowledge_mounts
        WHERE user_id = $1 AND id = $2
        FOR UPDATE`,
      [params.userId, rawMountId],
    );
    if (!existing) {
      throw new KnowledgeMountValidationError('knowledge_mount_not_found', 'Mount not found', 404);
    }
    if (existing.scope_type === scopeType && existing.scope_id === scopeId) {
      return { mount: rowToKnowledgeMount(existing), clearedLegacyPin: false };
    }
    await tx.execute(`DELETE FROM knowledge_mounts WHERE user_id = $1 AND id = $2`, [params.userId, rawMountId]);
    const row = await tx.queryOne<KnowledgeMountRow>(
      `INSERT INTO knowledge_mounts (
         id, user_id, scope_type, scope_id, target_type, target_id,
         mount_mode, note, created_at, updated_at
       ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10)
       ON CONFLICT (user_id, scope_type, scope_id, target_type, target_id)
       DO UPDATE SET
         mount_mode = EXCLUDED.mount_mode,
         note = CASE WHEN EXCLUDED.note = '' THEN knowledge_mounts.note ELSE EXCLUDED.note END,
         updated_at = EXCLUDED.updated_at
       RETURNING id, user_id, scope_type, scope_id, target_type, target_id,
                 mount_mode, note, created_at, updated_at`,
      [
        existing.id,
        params.userId,
        scopeType,
        scopeId,
        existing.target_type,
        existing.target_id,
        existing.mount_mode,
        note || existing.note || '',
        toNum(existing.created_at),
        now,
      ],
    );
    if (!row) {
      throw new KnowledgeMountValidationError('knowledge_mount_write_failed', 'Failed to move mount', 500);
    }
    return {
      mount: rowToKnowledgeMount(row),
      clearedLegacyPin: false,
      previousScope: { scopeType: existing.scope_type, scopeId: existing.scope_id },
    };
  });
}

/**
 * Evaluate effective `inheritUserMounts` for a given `(orgUnitAncestorIds, projectKey)`.
 * Precedence: explicit `project` pref > nearest explicit `org_unit` pref > ancestor `org_unit` pref > `true`.
 */
export function resolveEffectiveInheritUserMounts(
  prefs: readonly KnowledgeScopePrefRecord[],
  params: {
    orgUnitAncestorIds?: readonly string[];
    projectKey?: string | null;
  },
): { inheritUserMounts: boolean; explicitAtCurrentScope: boolean } {
  const byKey = new Map<string, boolean>();
  for (const p of prefs) {
    byKey.set(`${p.scopeType}\0${p.scopeId}`, p.inheritUserMounts);
  }
  const cleanProject = params.projectKey?.trim() || '';
  if (cleanProject) {
    const projVal = byKey.get(`${KNOWLEDGE_MOUNT_SCOPE_TYPES.PROJECT}\0${cleanProject}`);
    if (projVal !== undefined) {
      return { inheritUserMounts: projVal, explicitAtCurrentScope: true };
    }
  }
  const ancestors = params.orgUnitAncestorIds ?? [];
  // Check nearest org_unit first (last element when root->leaf ordered, or caller order).
  for (let i = ancestors.length - 1; i >= 0; i -= 1) {
    const id = ancestors[i]?.trim();
    if (!id) continue;
    const val = byKey.get(`${KNOWLEDGE_MOUNT_SCOPE_TYPES.ORG_UNIT}\0${id}`);
    if (val !== undefined) {
      return {
        inheritUserMounts: val,
        explicitAtCurrentScope: !cleanProject && i === ancestors.length - 1,
      };
    }
  }
  return { inheritUserMounts: true, explicitAtCurrentScope: false };
}
