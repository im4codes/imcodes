import { mkdirSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { createRequire } from 'node:module';
import { resolveImcodesHome } from '../util/windows-daemon-lock.js';
import { assertNotRealImcodesPathInTests } from '../util/test-home-guard.js';
import { suppressSqliteExperimentalWarning } from '../util/suppress-sqlite-warning.js';
import {
  computeOrgUnitIdentityHash,
  isOrgUnitBindingTargetType,
  isOrgUnitKind,
  type OrgUnitBinding,
  type OrgUnitBindingTargetType,
  type OrgUnitKind,
  type OrgUnitRecord,
  type OrgUnitTreeSnapshot,
} from '../../shared/org-units.js';
import { stripProtectedCloudDocsFromUserIdentity } from '../../shared/session-identity-strip.js';

const require = createRequire(import.meta.url);
suppressSqliteExperimentalWarning();
const { DatabaseSync } = require('node:sqlite') as typeof import('node:sqlite');
type DatabaseSyncInstance = InstanceType<typeof DatabaseSync>;

const DB_FILE = 'org-units.sqlite';
const DEFAULT_BUSY_TIMEOUT_MS = 5000;

interface OrgUnitCacheRow {
  id: string;
  user_id: string;
  parent_id: string | null;
  kind: OrgUnitKind;
  name: string;
  icon: string | null;
  sort_order: number;
  head_server_id: string | null;
  head_session_key: string | null;
  identity_content: string;
  identity_hash: string;
  identity_revision: number;
  created_at: number;
  updated_at: number;
}

interface OrgUnitBindingCacheRow {
  user_id: string;
  target_type: OrgUnitBindingTargetType;
  target_key: string;
  unit_id: string;
  updated_at: number;
}

let activeDb: DatabaseSyncInstance | null = null;
let activeDbPath: string | null = null;

export function localOrgUnitsDbPath(): string {
  const envPath = process.env.IMCODES_ORG_UNITS_DB_PATH?.trim();
  if (envPath) return envPath;
  return join(resolveImcodesHome(), DB_FILE);
}

function initSchema(db: DatabaseSyncInstance): void {
  db.exec(`
    CREATE TABLE IF NOT EXISTS org_unit_cache_meta (
      key   TEXT PRIMARY KEY,
      value TEXT NOT NULL
    );
    CREATE TABLE IF NOT EXISTS org_units_cache (
      id                TEXT PRIMARY KEY,
      user_id           TEXT NOT NULL,
      parent_id         TEXT,
      kind              TEXT NOT NULL,
      name              TEXT NOT NULL,
      icon              TEXT,
      sort_order        INTEGER NOT NULL DEFAULT 0,
      head_server_id    TEXT,
      head_session_key  TEXT,
      identity_content  TEXT NOT NULL DEFAULT '',
      identity_hash     TEXT NOT NULL DEFAULT '',
      identity_revision INTEGER NOT NULL DEFAULT 1,
      created_at        INTEGER NOT NULL,
      updated_at        INTEGER NOT NULL
    );
    CREATE TABLE IF NOT EXISTS org_unit_bindings_cache (
      user_id     TEXT NOT NULL,
      target_type TEXT NOT NULL,
      target_key  TEXT NOT NULL,
      unit_id     TEXT NOT NULL,
      updated_at  INTEGER NOT NULL,
      PRIMARY KEY (user_id, target_type, target_key)
    );
    CREATE INDEX IF NOT EXISTS idx_org_units_cache_parent
      ON org_units_cache (parent_id, sort_order);
    CREATE INDEX IF NOT EXISTS idx_org_unit_bindings_cache_unit
      ON org_unit_bindings_cache (unit_id);
  `);
}

function openDb(): DatabaseSyncInstance {
  const dbPath = localOrgUnitsDbPath();
  assertNotRealImcodesPathInTests(dbPath, 'org-units.sqlite');
  if (activeDb && activeDbPath === dbPath) {
    return activeDb;
  }
  if (activeDb) {
    try { activeDb.close(); } catch { /* ignore */ }
    activeDb = null;
    activeDbPath = null;
  }
  mkdirSync(dirname(dbPath), { recursive: true });
  const db = new DatabaseSync(dbPath);
  db.exec(`PRAGMA journal_mode = WAL;`);
  db.exec(`PRAGMA busy_timeout = ${DEFAULT_BUSY_TIMEOUT_MS};`);
  initSchema(db);
  activeDb = db;
  activeDbPath = dbPath;
  return db;
}

function stripProtectedCloudDocsPreservingText(raw: string): string {
  const { stripped, protectedOverlay } = stripProtectedCloudDocsFromUserIdentity(raw);
  return protectedOverlay === null ? raw : stripped;
}

function mapUnitRow(row: OrgUnitCacheRow): OrgUnitRecord {
  const rawContent = row.identity_content ?? '';
  const safeContent = stripProtectedCloudDocsPreservingText(rawContent);
  const effectiveHash = safeContent === rawContent
    ? (row.identity_hash ?? '')
    : computeOrgUnitIdentityHash(safeContent);
  return {
    id: row.id,
    userId: row.user_id,
    parentId: row.parent_id ?? null,
    kind: row.kind,
    name: row.name,
    icon: row.icon ?? null,
    sortOrder: Number(row.sort_order),
    headServerId: row.head_server_id ?? null,
    headSessionKey: row.head_session_key ?? null,
    identityContent: safeContent,
    identityHash: effectiveHash,
    identityRevision: Number(row.identity_revision),
    createdAt: Number(row.created_at),
    updatedAt: Number(row.updated_at),
  };
}

function mapBindingRow(row: OrgUnitBindingCacheRow): OrgUnitBinding {
  return {
    userId: row.user_id,
    targetType: row.target_type,
    targetKey: row.target_key,
    unitId: row.unit_id,
    updatedAt: Number(row.updated_at),
  };
}

export function getLocalOrgUnitsSnapshot(): OrgUnitTreeSnapshot {
  const db = openDb();
  // Read metadata, units, and bindings inside a single SQLite read transaction.
  db.exec('BEGIN');
  try {
    const metaRows = db.prepare(`SELECT key, value FROM org_unit_cache_meta`).all() as Array<{ key: string; value: string }>;
    let version = 0;
    let updatedAt = 0;
    let ownerUserId: string | undefined;
    let ownerServerId: string | undefined;
    for (const row of metaRows) {
      if (row.key === 'version') {
        const parsed = Number(row.value);
        if (Number.isFinite(parsed) && parsed >= 0) version = Math.trunc(parsed);
      } else if (row.key === 'updated_at') {
        const parsed = Number(row.value);
        if (Number.isFinite(parsed) && parsed >= 0) updatedAt = Math.trunc(parsed);
      } else if (row.key === 'owner_user_id' && row.value.trim()) {
        ownerUserId = row.value.trim();
      } else if (row.key === 'owner_server_id' && row.value.trim()) {
        ownerServerId = row.value.trim();
      }
    }
    const unitRows = db.prepare(
      `SELECT id, user_id, parent_id, kind, name, icon, sort_order,
              head_server_id, head_session_key, identity_content, identity_hash,
              identity_revision, created_at, updated_at
         FROM org_units_cache
        ORDER BY sort_order ASC, created_at ASC, id ASC`,
    ).all() as unknown as OrgUnitCacheRow[];
    const bindingRows = db.prepare(
      `SELECT user_id, target_type, target_key, unit_id, updated_at
         FROM org_unit_bindings_cache
        ORDER BY target_type ASC, target_key ASC`,
    ).all() as unknown as OrgUnitBindingCacheRow[];
    db.exec('COMMIT');
    const units = unitRows.map(mapUnitRow);
    const bindings = bindingRows.map(mapBindingRow);
    return {
      ...(ownerUserId ? { userId: ownerUserId } : {}),
      ...(ownerServerId ? { serverId: ownerServerId } : {}),
      version,
      updatedAt,
      units,
      bindings,
    };
  } catch (err) {
    try { db.exec('ROLLBACK'); } catch { /* ignore */ }
    throw err;
  }
}

function inferSnapshotUserId(snapshot: OrgUnitTreeSnapshot): string {
  const explicit = typeof snapshot.userId === 'string' ? snapshot.userId.trim() : '';
  if (explicit) return explicit;
  for (const unit of snapshot.units) {
    if (typeof unit?.userId === 'string' && unit.userId.trim()) return unit.userId.trim();
  }
  for (const binding of snapshot.bindings) {
    if (typeof binding?.userId === 'string' && binding.userId.trim()) return binding.userId.trim();
  }
  return '';
}

export function replaceLocalOrgUnitsSnapshot(
  snapshot: OrgUnitTreeSnapshot,
  options: { serverId?: string } = {},
): { applied: boolean; version: number } {
  const db = openDb();
  const incomingVersion = Number.isFinite(snapshot.version) && snapshot.version >= 0
    ? Math.trunc(snapshot.version)
    : 0;
  const incomingUpdatedAt = Number.isFinite(snapshot.updatedAt) && snapshot.updatedAt >= 0
    ? Math.trunc(snapshot.updatedAt)
    : Date.now();
  const incomingUserId = inferSnapshotUserId(snapshot);
  const incomingServerId = (typeof options.serverId === 'string' && options.serverId.trim())
    ? options.serverId.trim()
    : (typeof snapshot.serverId === 'string' && snapshot.serverId.trim() ? snapshot.serverId.trim() : '');

  db.exec('BEGIN IMMEDIATE');
  try {
    const metaRows = db.prepare(`SELECT key, value FROM org_unit_cache_meta`).all() as Array<{ key: string; value: string }>;
    let currentVersion = -1;
    let currentOwnerUserId = '';
    let currentOwnerServerId = '';
    for (const row of metaRows) {
      if (row.key === 'version') {
        const parsed = Number(row.value);
        if (Number.isFinite(parsed) && parsed >= 0) currentVersion = Math.trunc(parsed);
      } else if (row.key === 'owner_user_id') {
        currentOwnerUserId = row.value.trim();
      } else if (row.key === 'owner_server_id') {
        currentOwnerServerId = row.value.trim();
      }
    }

    const ownerChanged =
      (Boolean(incomingUserId) && Boolean(currentOwnerUserId) && incomingUserId !== currentOwnerUserId)
      || (Boolean(incomingServerId) && Boolean(currentOwnerServerId) && incomingServerId !== currentOwnerServerId)
      || (Boolean(incomingUserId) && !currentOwnerUserId && currentVersion > 0)
      || (Boolean(incomingServerId) && !currentOwnerServerId && currentVersion > 0);

    // Reject stale or duplicate-version frames for the SAME owner only.
    if (!ownerChanged && currentVersion >= 0 && incomingVersion <= currentVersion) {
      db.exec('COMMIT');
      return { applied: false, version: currentVersion };
    }

    db.exec(`DELETE FROM org_unit_bindings_cache; DELETE FROM org_units_cache;`);
    const insertUnit = db.prepare(`
      INSERT INTO org_units_cache
        (id, user_id, parent_id, kind, name, icon, sort_order,
         head_server_id, head_session_key, identity_content, identity_hash,
         identity_revision, created_at, updated_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `);
    for (const unit of snapshot.units) {
      if (!unit || typeof unit.id !== 'string' || !unit.id || !isOrgUnitKind(unit.kind)) continue;
      if (incomingUserId && unit.userId && unit.userId !== incomingUserId) continue;
      const rawContent = typeof unit.identityContent === 'string' ? unit.identityContent : '';
      const safeContent = stripProtectedCloudDocsPreservingText(rawContent);
      const hash = safeContent === rawContent && typeof unit.identityHash === 'string' && unit.identityHash
        ? unit.identityHash
        : computeOrgUnitIdentityHash(safeContent);
      insertUnit.run(
        unit.id,
        typeof unit.userId === 'string' && unit.userId.trim() ? unit.userId.trim() : incomingUserId,
        unit.parentId ?? null,
        unit.kind,
        typeof unit.name === 'string' ? unit.name : '',
        unit.icon ?? null,
        Number.isFinite(unit.sortOrder) ? Math.trunc(unit.sortOrder) : 0,
        unit.headServerId ?? null,
        unit.headSessionKey ?? null,
        safeContent,
        hash,
        Number.isFinite(unit.identityRevision) ? Math.trunc(unit.identityRevision) : 1,
        Number.isFinite(unit.createdAt) ? Math.trunc(unit.createdAt) : incomingUpdatedAt,
        Number.isFinite(unit.updatedAt) ? Math.trunc(unit.updatedAt) : incomingUpdatedAt,
      );
    }

    const insertBinding = db.prepare(`
      INSERT INTO org_unit_bindings_cache
        (user_id, target_type, target_key, unit_id, updated_at)
      VALUES (?, ?, ?, ?, ?)
    `);
    for (const binding of snapshot.bindings) {
      if (
        !binding
        || !isOrgUnitBindingTargetType(binding.targetType)
        || typeof binding.targetKey !== 'string'
        || !binding.targetKey
        || typeof binding.unitId !== 'string'
        || !binding.unitId
      ) {
        continue;
      }
      if (incomingUserId && binding.userId && binding.userId !== incomingUserId) continue;
      insertBinding.run(
        typeof binding.userId === 'string' && binding.userId.trim() ? binding.userId.trim() : incomingUserId,
        binding.targetType,
        binding.targetKey,
        binding.unitId,
        Number.isFinite(binding.updatedAt) ? Math.trunc(binding.updatedAt) : incomingUpdatedAt,
      );
    }

    const upsertMeta = db.prepare(`INSERT OR REPLACE INTO org_unit_cache_meta (key, value) VALUES (?, ?)`);
    const deleteMeta = db.prepare(`DELETE FROM org_unit_cache_meta WHERE key = ?`);
    upsertMeta.run('version', String(incomingVersion));
    upsertMeta.run('updated_at', String(incomingUpdatedAt));
    if (incomingUserId) upsertMeta.run('owner_user_id', incomingUserId);
    else deleteMeta.run('owner_user_id');
    if (incomingServerId) upsertMeta.run('owner_server_id', incomingServerId);
    else deleteMeta.run('owner_server_id');
    db.exec('COMMIT');
    return { applied: true, version: incomingVersion };
  } catch (err) {
    try { db.exec('ROLLBACK'); } catch { /* ignore */ }
    throw err;
  }
}

export function clearLocalOrgUnitsCache(): void {
  const db = openDb();
  db.exec(`DELETE FROM org_unit_bindings_cache; DELETE FROM org_units_cache; DELETE FROM org_unit_cache_meta;`);
}

export function closeOrgUnitsLocalStoreForTests(): void {
  if (activeDb) {
    try { activeDb.close(); } catch { /* ignore */ }
    activeDb = null;
    activeDbPath = null;
  }
}
