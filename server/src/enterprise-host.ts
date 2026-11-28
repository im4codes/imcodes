import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import type { Database } from './db/client.js';
import { MIGRATIONS_ADVISORY_SHARED_LOCK_SQL } from './db/migrate.js';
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

function isMissingMigrationsTableError(err: unknown): boolean {
  if (!err || typeof err !== 'object') return false;
  const code = (err as { code?: unknown }).code;
  if (code === '42P01') return true;
  const message = (err as { message?: unknown }).message;
  return typeof message === 'string' && /_migrations.*does not exist|no such table.*_migrations/i.test(message);
}

export async function readMaxAppliedEeMigration(dbOrTx: Database): Promise<number> {
  try {
    const row = await dbOrTx.queryOne<{ max_ee: string | number | null }>(
      "SELECT COALESCE(MAX(CAST(substring(name FROM 4 FOR 3) AS INT)), 0) AS max_ee FROM _migrations WHERE name LIKE 'ee\\_%' ESCAPE '\\'",
    );
    const parsed = Number(row?.max_ee ?? 0);
    return Number.isFinite(parsed) && parsed >= 0 ? parsed : 0;
  } catch (err) {
    if (isMissingMigrationsTableError(err)) return 0;
    throw err;
  }
}

export function assertEnterpriseSchemaCompat(maxEe: number, plugin: EnterpriseServerPlugin | null): void {
  if (plugin === null) {
    if (maxEe > 0) {
      throw new EnterpriseSchemaGuardError(
        ENTERPRISE_SCHEMA_GUARD_ERRORS.PLUGIN_REQUIRED,
        `Enterprise schema ee_${String(maxEe).padStart(3, '0')} is present in database, but no enterprise plugin is loaded.`,
      );
    }
    return;
  }

  const { minRequiredEeMigration, maxSupportedEeMigration } = plugin.schemaCompat;
  if (maxEe < minRequiredEeMigration || maxEe > maxSupportedEeMigration) {
    throw new EnterpriseSchemaGuardError(
      ENTERPRISE_SCHEMA_GUARD_ERRORS.SCHEMA_MISMATCH,
      `Enterprise schema version ${maxEe} is outside plugin "${plugin.name}" supported range [${minRequiredEeMigration}, ${maxSupportedEeMigration}].`,
    );
  }
}

/**
 * Synchronous fail-closed schema compatibility check bound to the same advisory lock key as
 * `runMigrations` (`pg_advisory_xact_lock_shared`), preventing concurrent/in-flight migrations
 * from drifting past an active transaction's view of applied `ee_*` migrations.
 */
export async function assertEnterpriseSchemaGuardInTx(
  tx: Database,
  plugin: EnterpriseServerPlugin | null = loadedEnterprisePlugin,
): Promise<number> {
  await tx.queryOne(MIGRATIONS_ADVISORY_SHARED_LOCK_SQL);
  const maxEe = await readMaxAppliedEeMigration(tx);
  assertEnterpriseSchemaCompat(maxEe, plugin);
  return maxEe;
}

export async function checkEnterpriseSchemaAtStartup(
  db: Database,
  plugin: EnterpriseServerPlugin | null = loadedEnterprisePlugin,
): Promise<number> {
  if (typeof db.transaction === 'function') {
    return db.transaction((tx) => assertEnterpriseSchemaGuardInTx(tx, plugin));
  }
  const maxEe = await readMaxAppliedEeMigration(db);
  assertEnterpriseSchemaCompat(maxEe, plugin);
  return maxEe;
}
