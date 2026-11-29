import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import type { Database } from './db/client.js';
import {
  MIGRATIONS_ADVISORY_SHARED_LOCK_SQL,
  MIGRATIONS_TRY_XACT_SHARED_LOCK_SQL,
  acquireAdvisoryLockWithPolling,
  withSessionAdvisoryLock,
} from './db/migrate.js';
import type { CreateEnterprisePlugin, EnterpriseServerPlugin } from './enterprise-contract.js';

export const ENTERPRISE_SCHEMA_GUARD_ERRORS = {
  PLUGIN_REQUIRED: 'enterprise_plugin_required',
  SCHEMA_MISMATCH: 'enterprise_schema_version_mismatch',
} as const;

export type EnterpriseSchemaGuardErrorCode =
  (typeof ENTERPRISE_SCHEMA_GUARD_ERRORS)[keyof typeof ENTERPRISE_SCHEMA_GUARD_ERRORS];

export class EnterpriseSchemaGuardError extends Error {
  readonly status = 503 as const;
  readonly code: EnterpriseSchemaGuardErrorCode;

  constructor(code: EnterpriseSchemaGuardErrorCode, message: string) {
    super(message);
    this.name = 'EnterpriseSchemaGuardError';
    this.code = code;
  }
}

let loadedEnterprisePlugin: EnterpriseServerPlugin | null = null;
let enterpriseDrainRequested = false;

export function getLoadedEnterpriseServerPlugin(): EnterpriseServerPlugin | null {
  return loadedEnterprisePlugin;
}

export function __setLoadedEnterpriseServerPluginForTests(plugin: EnterpriseServerPlugin | null): void {
  loadedEnterprisePlugin = plugin;
}

export function isEnterpriseDrainRequested(): boolean {
  return enterpriseDrainRequested;
}

export function markEnterpriseDrainRequested(): void {
  enterpriseDrainRequested = true;
}

export function resetEnterpriseDrainForTests(): void {
  enterpriseDrainRequested = false;
}

function validateEnterpriseServerPlugin(candidate: unknown, source: string): EnterpriseServerPlugin {
  if (!candidate || typeof candidate !== 'object') {
    throw new Error(`[enterprise-host] Invalid plugin returned by "${source}": expected an object`);
  }
  const plugin = candidate as Partial<EnterpriseServerPlugin>;
  if (typeof plugin.name !== 'string' || plugin.name.trim().length === 0) {
    throw new Error(`[enterprise-host] Invalid plugin from "${source}": missing non-empty "name"`);
  }
  const compat = plugin.schemaCompat;
  if (
    !compat
    || !Number.isInteger(compat.minRequiredEeMigration)
    || compat.minRequiredEeMigration < 0
    || !Number.isInteger(compat.maxSupportedEeMigration)
    || compat.maxSupportedEeMigration < compat.minRequiredEeMigration
  ) {
    throw new Error(`[enterprise-host] Invalid plugin "${plugin.name}" from "${source}": invalid "schemaCompat" bounds`);
  }
  if (typeof plugin.registerRoutes !== 'function') {
    throw new Error(`[enterprise-host] Invalid plugin "${plugin.name}" from "${source}": missing "registerRoutes"`);
  }
  if (plugin.migrationsDir !== undefined && (typeof plugin.migrationsDir !== 'string' || plugin.migrationsDir.trim().length === 0)) {
    throw new Error(`[enterprise-host] Invalid plugin "${plugin.name}" from "${source}": invalid "migrationsDir"`);
  }
  return plugin as EnterpriseServerPlugin;
}

function resolvePluginFactory(mod: Record<string, unknown>, source: string): CreateEnterprisePlugin {
  const direct = mod.createEnterprisePlugin;
  if (typeof direct === 'function') {
    return direct as CreateEnterprisePlugin;
  }
  const def = mod.default;
  if (typeof def === 'function') {
    return def as CreateEnterprisePlugin;
  }
  if (def && typeof def === 'object' && typeof (def as Record<string, unknown>).createEnterprisePlugin === 'function') {
    return (def as Record<string, unknown>).createEnterprisePlugin as CreateEnterprisePlugin;
  }
  throw new Error(`[enterprise-host] Plugin entry "${source}" does not export createEnterprisePlugin`);
}

export async function loadEnterpriseServerPlugin(entryPath?: string): Promise<EnterpriseServerPlugin | null> {
  const resolvedEntry = (entryPath ?? process.env.IMCODES_ENTERPRISE_SERVER_ENTRY ?? '').trim();
  if (!resolvedEntry) {
    loadedEnterprisePlugin = null;
    return null;
  }

  const absolutePath = resolve(resolvedEntry);
  const mod = (await import(pathToFileURL(absolutePath).href)) as Record<string, unknown>;
  const factory = resolvePluginFactory(mod, absolutePath);
  const plugin = validateEnterpriseServerPlugin(await factory(), absolutePath);
  loadedEnterprisePlugin = plugin;
  return plugin;
}

export interface AppliedEeMigrationState {
  hasAnyEeRows: boolean;
  hasInvalidOrZeroEeRow: boolean;
  hasDirtyEeRows?: boolean;
  maxEe: number;
}

function isMissingMigrationsTableError(err: unknown): boolean {
  if (!err || typeof err !== 'object') return false;
  const code = (err as { code?: unknown }).code;
  if (code === '42P01') return true;
  const message = (err as { message?: unknown }).message;
  return typeof message === 'string' && /_migrations.*does not exist|no such table.*_migrations/i.test(message);
}

export async function readAppliedEeMigrationState(dbOrTx: Database): Promise<AppliedEeMigrationState> {
  try {
    const reg = await dbOrTx.queryOne<{ rel?: string | null; has_status?: boolean }>(
      "SELECT to_regclass('_migrations') AS rel, EXISTS (SELECT 1 FROM pg_attribute WHERE attrelid = to_regclass('_migrations')::oid AND attname = 'status' AND attnum > 0 AND NOT attisdropped) AS has_status",
    );
    if (reg && 'rel' in reg && reg.rel === null) {
      return { hasAnyEeRows: false, hasInvalidOrZeroEeRow: false, hasDirtyEeRows: false, maxEe: 0 };
    }

    if (reg?.has_status) {
      const row = await dbOrTx.queryOne<{
        ee_count?: string | number | null;
        dirty_ee_count?: string | number | null;
        min_ee?: string | number | null;
        max_ee?: string | number | null;
      }>(
        "SELECT COUNT(*) FILTER (WHERE status = 'applied')::int AS ee_count, COUNT(*) FILTER (WHERE status IS DISTINCT FROM 'applied')::int AS dirty_ee_count, MIN(CASE WHEN status = 'applied' AND name ~ '^ee_[0-9]{3}_' THEN CAST(substring(name FROM 4 FOR 3) AS INT) WHEN status = 'applied' THEN 0 ELSE NULL END) AS min_ee, COALESCE(MAX(CASE WHEN status = 'applied' AND name ~ '^ee_[0-9]{3}_' THEN CAST(substring(name FROM 4 FOR 3) AS INT) ELSE 0 END), 0) AS max_ee FROM _migrations WHERE name LIKE 'ee\\_%' ESCAPE '\\'",
      );
      if (!row) {
        return { hasAnyEeRows: false, hasInvalidOrZeroEeRow: false, hasDirtyEeRows: false, maxEe: 0 };
      }
      const eeCount = Number(row.ee_count ?? 0);
      const dirtyEeCount = Number(row.dirty_ee_count ?? 0);
      const maxRaw = Number(row.max_ee ?? 0);
      const maxEe = Number.isFinite(maxRaw) && maxRaw >= 0 ? maxRaw : 0;
      const hasAnyEeRows = (Number.isFinite(eeCount) && eeCount > 0) || (Number.isFinite(dirtyEeCount) && dirtyEeCount > 0);
      const hasDirtyEeRows = Number.isFinite(dirtyEeCount) && dirtyEeCount > 0;
      const minEe = row.min_ee !== null && row.min_ee !== undefined ? Number(row.min_ee) : null;
      const hasAppliedEe = Number.isFinite(eeCount) && eeCount > 0;
      const hasInvalidOrZeroEeRow = hasAppliedEe && (minEe === null || !Number.isFinite(minEe) || minEe <= 0);
      return { hasAnyEeRows, hasInvalidOrZeroEeRow, hasDirtyEeRows, maxEe };
    }

    const row = await dbOrTx.queryOne<{
      ee_count?: string | number | null;
      min_ee?: string | number | null;
      max_ee?: string | number | null;
    }>(
      "SELECT COUNT(*)::int AS ee_count, MIN(CASE WHEN name ~ '^ee_[0-9]{3}_' THEN CAST(substring(name FROM 4 FOR 3) AS INT) ELSE 0 END) AS min_ee, COALESCE(MAX(CASE WHEN name ~ '^ee_[0-9]{3}_' THEN CAST(substring(name FROM 4 FOR 3) AS INT) ELSE 0 END), 0) AS max_ee FROM _migrations WHERE name LIKE 'ee\\_%' ESCAPE '\\'",
    );
    if (!row) {
      return { hasAnyEeRows: false, hasInvalidOrZeroEeRow: false, maxEe: 0 };
    }

    const maxRaw = Number(row.max_ee ?? 0);
    const maxEe = Number.isFinite(maxRaw) && maxRaw >= 0 ? maxRaw : 0;
    if (row.ee_count === undefined && row.min_ee === undefined) {
      return {
        hasAnyEeRows: maxEe > 0,
        hasInvalidOrZeroEeRow: false,
        maxEe,
      };
    }

    const eeCount = Number(row.ee_count ?? 0);
    const hasAnyEeRows = Number.isFinite(eeCount) && eeCount > 0;
    const minEe = row.min_ee !== null && row.min_ee !== undefined ? Number(row.min_ee) : null;
    const hasInvalidOrZeroEeRow = hasAnyEeRows && (minEe === null || !Number.isFinite(minEe) || minEe <= 0);
    return { hasAnyEeRows, hasInvalidOrZeroEeRow, maxEe };
  } catch (err) {
    if (isMissingMigrationsTableError(err)) {
      return { hasAnyEeRows: false, hasInvalidOrZeroEeRow: false, maxEe: 0 };
    }
    throw err;
  }
}

export async function readMaxAppliedEeMigration(dbOrTx: Database): Promise<number> {
  const state = await readAppliedEeMigrationState(dbOrTx);
  return state.maxEe;
}

export function assertEnterpriseSchemaCompat(
  maxEeOrState: number | AppliedEeMigrationState,
  plugin: EnterpriseServerPlugin | null,
): void {
  const state: AppliedEeMigrationState = typeof maxEeOrState === 'number'
    ? { hasAnyEeRows: maxEeOrState > 0, hasInvalidOrZeroEeRow: false, maxEe: maxEeOrState }
    : maxEeOrState;

  if (state.hasDirtyEeRows) {
    throw new EnterpriseSchemaGuardError(
      ENTERPRISE_SCHEMA_GUARD_ERRORS.SCHEMA_MISMATCH,
      'Enterprise schema contains an incomplete or dirty (failed/running/unknown) ee_* migration entry.',
    );
  }

  if (plugin === null) {
    if (state.hasInvalidOrZeroEeRow) {
      throw new EnterpriseSchemaGuardError(
        ENTERPRISE_SCHEMA_GUARD_ERRORS.PLUGIN_REQUIRED,
        'Enterprise schema entry (invalid or zero-numbered ee_* migration) is present in database, but no enterprise plugin is loaded.',
      );
    }
    if (state.maxEe > 0) {
      throw new EnterpriseSchemaGuardError(
        ENTERPRISE_SCHEMA_GUARD_ERRORS.PLUGIN_REQUIRED,
        `Enterprise schema ee_${String(state.maxEe).padStart(3, '0')} is present in database, but no enterprise plugin is loaded.`,
      );
    }
    return;
  }

  if (state.hasInvalidOrZeroEeRow) {
    throw new EnterpriseSchemaGuardError(
      ENTERPRISE_SCHEMA_GUARD_ERRORS.SCHEMA_MISMATCH,
      `Enterprise schema contains an invalid or zero-numbered ee_* entry which is unsupported by plugin "${plugin.name}".`,
    );
  }

  const { minRequiredEeMigration, maxSupportedEeMigration } = plugin.schemaCompat;
  if (state.maxEe < minRequiredEeMigration || state.maxEe > maxSupportedEeMigration) {
    throw new EnterpriseSchemaGuardError(
      ENTERPRISE_SCHEMA_GUARD_ERRORS.SCHEMA_MISMATCH,
      `Enterprise schema version ${state.maxEe} is outside plugin "${plugin.name}" supported range [${minRequiredEeMigration}, ${maxSupportedEeMigration}].`,
    );
  }
}

/**
 * Synchronous fail-closed schema compatibility check bound to the same advisory lock key as
 * `runMigrations`, polling `pg_try_advisory_xact_lock_shared` in Node between attempts on live
 * PostgreSQL connections so concurrent `CREATE INDEX CONCURRENTLY` runs never snapshot-deadlock.
 */
export async function assertEnterpriseSchemaGuardInTx(
  tx: Database,
  plugin: EnterpriseServerPlugin | null = loadedEnterprisePlugin,
): Promise<number> {
  if (typeof (tx as Partial<Database>).isDedicatedConnection === 'function' && tx.isDedicatedConnection()) {
    await acquireAdvisoryLockWithPolling(tx, MIGRATIONS_TRY_XACT_SHARED_LOCK_SQL, 'shared');
  } else {
    await tx.queryOne(MIGRATIONS_ADVISORY_SHARED_LOCK_SQL);
  }
  const state = await readAppliedEeMigrationState(tx);
  assertEnterpriseSchemaCompat(state, plugin);
  return state.maxEe;
}

export async function checkEnterpriseSchemaAtStartup(
  db: Database,
  plugin: EnterpriseServerPlugin | null = loadedEnterprisePlugin,
): Promise<number> {
  if (
    typeof (db as Partial<Database>).withConnection === 'function'
    && typeof (db as Partial<Database>).hasPool === 'function'
    && db.hasPool()
  ) {
    return withSessionAdvisoryLock(db, 'shared', (conn) =>
      conn.transaction(async (tx) => {
        const state = await readAppliedEeMigrationState(tx);
        assertEnterpriseSchemaCompat(state, plugin);
        return state.maxEe;
      }),
    );
  }
  if (typeof db.transaction === 'function') {
    return db.transaction((tx) => assertEnterpriseSchemaGuardInTx(tx, plugin));
  }
  const state = await readAppliedEeMigrationState(db);
  assertEnterpriseSchemaCompat(state, plugin);
  return state.maxEe;
}
