import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import type { Database } from './db/client.js';
import {
  MIGRATIONS_ADVISORY_SHARED_LOCK_SQL,
  MIGRATIONS_TRY_XACT_SHARED_LOCK_SQL,
  MigrationLockTimeoutError,
  withSessionAdvisoryLock,
} from './db/migrate.js';
import type {
  ClusterPubSubBus,
  CreateEnterprisePlugin,
  DistributedRateLimiter,
  EnterpriseAccountBindingLimitContext,
  EnterpriseAccountMachineListLimitContext,
  EnterpriseIceRelayLifecycleEvent,
  EnterpriseIceServerAuthorityContext,
  EnterprisePolicyDecision,
  EnterpriseServerPlugin,
  EphemeralTokenStore,
  PresenceRouteStore,
  TaskPairAuditEventContext,
  WorkReportExtraAccessEntry,
} from './enterprise-contract.js';
import type { TurnIceServerAuthority } from './ws/turn-credentials.js';
import type { GlobalTaskSummaryRow } from '../../shared/global-task-mode.js';
import { WORK_REPORT_ACCESS_ROLES, type WorkReportRecord } from '../../shared/work-reports.js';
import logger from './util/logger.js';
import { MACHINE_LIST_MAX_ITEMS_HARD_CAP, NODE_ROLE } from '../../shared/remote-exec.js';
import { isLiteralPluginDaemonTokenPath } from '../../shared/daemon-token-routes.js';

const VALID_PLUGIN_DAEMON_TOKEN_METHODS = new Set(['GET', 'POST', 'PUT', 'PATCH', 'DELETE']);

export const ENTERPRISE_SCHEMA_GUARD_ERRORS = {
  PLUGIN_REQUIRED: 'enterprise_plugin_required',
  SCHEMA_MISMATCH: 'enterprise_schema_version_mismatch',
} as const;

export const ENTERPRISE_SCHEMA_LOCK_CONTENTION_CODE = 'enterprise_schema_migration_in_progress' as const;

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

/**
 * Thrown immediately by `assertEnterpriseSchemaGuardInTx` on live PostgreSQL connections
 * when an exclusive migration lock is held and the caller has not pre-acquired the shared
 * migration session lock outside the transaction. Callers must roll back the transaction
 * (releasing table locks/snapshots), wait outside any transaction, and retry.
 */
export class EnterpriseSchemaGuardLockContentionError extends Error {
  readonly status = 503 as const;
  readonly code = ENTERPRISE_SCHEMA_LOCK_CONTENTION_CODE;

  constructor(
    message = 'Database migration holds the exclusive migration lock; roll back transaction before waiting to retry.',
  ) {
    super(message);
    this.name = 'EnterpriseSchemaGuardLockContentionError';
  }
}

export function isEnterpriseSchemaGuardHttpError(
  err: unknown,
): { status: 503; code: string } | null {
  if (err instanceof EnterpriseSchemaGuardError) {
    return { status: err.status, code: err.code };
  }
  if (err instanceof EnterpriseSchemaGuardLockContentionError) {
    return { status: err.status, code: err.code };
  }
  if (err instanceof MigrationLockTimeoutError) {
    return { status: 503, code: ENTERPRISE_SCHEMA_LOCK_CONTENTION_CODE };
  }
  return null;
}

let loadedEnterprisePlugin: EnterpriseServerPlugin | null = null;
let enterpriseDrainRequested = false;

export function getLoadedEnterpriseServerPlugin(): EnterpriseServerPlugin | null {
  return loadedEnterprisePlugin;
}

export async function checkEnterpriseAccountBindingLimitInTx(
  tx: Database,
  ctx: EnterpriseAccountBindingLimitContext,
): Promise<EnterprisePolicyDecision> {
  const plugin = loadedEnterprisePlugin;
  const hook = plugin?.checkAccountBindingLimitInTx;
  if (!plugin || !hook) {
    return { allowed: true };
  }
  await assertEnterpriseSchemaGuardInTx(tx, plugin);
  return hook(tx, ctx);
}

export function __setLoadedEnterpriseServerPluginForTests(plugin: EnterpriseServerPlugin | null): void {
  loadedEnterprisePlugin = plugin;
}

export function getClusterPubSubBus(): ClusterPubSubBus | null {
  return loadedEnterprisePlugin?.clusterPubSubBus ?? null;
}

export function getPresenceRouteStore(): PresenceRouteStore | null {
  return loadedEnterprisePlugin?.presenceRouteStore ?? null;
}

export function getDistributedRateLimiter(): DistributedRateLimiter | null {
  return loadedEnterprisePlugin?.distributedRateLimiter ?? null;
}

export function getEphemeralTokenStore(): EphemeralTokenStore | null {
  return loadedEnterprisePlugin?.ephemeralTokenStore ?? null;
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

export async function notifyEnterpriseTaskPairSummaryUpdated(
  db: Database,
  summary: GlobalTaskSummaryRow,
  eventContext?: TaskPairAuditEventContext,
): Promise<void> {
  const hook = loadedEnterprisePlugin?.onTaskPairSummaryUpdated;
  if (!hook) return;
  try {
    await hook(db, summary, eventContext);
  } catch (err) {
    logger.warn(
      { err, serverId: summary.serverId, taskId: summary.taskId },
      'Enterprise onTaskPairSummaryUpdated failed',
    );
  }
}

export async function resolveEnterpriseWorkReportExtraAccess(
  db: Database,
  userId: string,
  now = Date.now(),
): Promise<WorkReportExtraAccessEntry[]> {
  const hook = loadedEnterprisePlugin?.resolveWorkReportExtraAccess;
  if (!hook) return [];
  try {
    const entries = await hook(db, userId, now);
    if (!Array.isArray(entries)) return [];
    // Defensively enforce strictly read-only viewer role on plugin-supplied extra access.
    return entries.map((entry) => ({ ...entry, role: WORK_REPORT_ACCESS_ROLES.VIEWER }));
  } catch (err) {
    const code = err && typeof err === 'object' ? (err as { code?: unknown }).code : undefined;
    if (code !== '42P01') {
      logger.warn({ err, userId }, 'Enterprise resolveWorkReportExtraAccess failed');
    }
    return [];
  }
}

export async function notifyEnterpriseWorkReportSaved(
  db: Database,
  report: WorkReportRecord,
): Promise<void> {
  const hook = loadedEnterprisePlugin?.onWorkReportSaved;
  if (!hook) return;
  try {
    await hook(db, report);
  } catch (err) {
    logger.warn(
      { err, reportId: report.id, ownerUserId: report.ownerUserId },
      'Enterprise onWorkReportSaved failed',
    );
  }
}

export async function resolveEnterpriseIceServerAuthority(
  db: Database | null | undefined,
  ctx: EnterpriseIceServerAuthorityContext,
): Promise<TurnIceServerAuthority | null> {
  const hook = loadedEnterprisePlugin?.resolveIceServerAuthority;
  if (!hook || !db) return null;
  try {
    const resolved = await hook(db, ctx);
    return resolved ?? null;
  } catch (err) {
    logger.warn(
      {
        err,
        purpose: ctx.purpose,
        userId: ctx.userId,
        serverId: ctx.serverId,
        sessionId: ctx.sessionId,
        leaseId: ctx.leaseId,
      },
      'Enterprise resolveIceServerAuthority failed; falling back to default ICE authority',
    );
    return null;
  }
}

export async function notifyEnterpriseIceRelayEvent(
  db: Database | null | undefined,
  event: EnterpriseIceRelayLifecycleEvent,
): Promise<void> {
  const hook = loadedEnterprisePlugin?.onIceRelayEvent;
  if (!hook || !db) return;
  try {
    await hook(db, event);
  } catch (err) {
    logger.warn(
      {
        err,
        kind: event.kind,
        purpose: event.purpose,
        userId: event.userId,
        serverId: event.serverId,
        sessionId: event.sessionId,
      },
      'Enterprise onIceRelayEvent failed',
    );
  }
}

export async function resolveEnterpriseAccountMachineListLimit(
  db: Database,
  ctx: EnterpriseAccountMachineListLimitContext,
): Promise<number> {
  const hook = loadedEnterprisePlugin?.resolveAccountMachineListLimit;
  if (!hook) return ctx.defaultMaxItems;
  try {
    const resolved = await hook(db, ctx);
    if (typeof resolved !== 'number' || !Number.isSafeInteger(resolved) || resolved <= 0) {
      return ctx.defaultMaxItems;
    }
    return Math.min(resolved, MACHINE_LIST_MAX_ITEMS_HARD_CAP);
  } catch (err) {
    logger.warn(
      { err, userId: ctx.userId },
      'Enterprise resolveAccountMachineListLimit failed; falling back to default machine list limit',
    );
    return ctx.defaultMaxItems;
  }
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
  if (plugin.daemonTokenRoutes !== undefined) {
    if (!Array.isArray(plugin.daemonTokenRoutes)) {
      throw new Error(`[enterprise-host] Invalid plugin "${plugin.name}" from "${source}": "daemonTokenRoutes" must be an array`);
    }
    for (const route of plugin.daemonTokenRoutes) {
      if (
        !route
        || typeof route !== 'object'
        || !VALID_PLUGIN_DAEMON_TOKEN_METHODS.has(route.method)
        || !isLiteralPluginDaemonTokenPath(route.path)
        || !Array.isArray(route.roles)
        || route.roles.length === 0
        || route.roles.some((role: unknown) => role !== NODE_ROLE.FULL)
      ) {
        throw new Error(`[enterprise-host] Invalid plugin "${plugin.name}" from "${source}": invalid "daemonTokenRoutes" entry`);
      }
    }
  }
  validateHookObject(plugin.name, source, 'clusterPubSubBus', plugin.clusterPubSubBus, ['publish', 'subscribe'], ['publishToPod', 'start', 'stop']);
  validateHookObject(plugin.name, source, 'presenceRouteStore', plugin.presenceRouteStore, ['recordLease', 'getRoute'], ['clearLease']);
  validateHookObject(plugin.name, source, 'distributedRateLimiter', plugin.distributedRateLimiter, ['checkWindow', 'consumeJtiOnce'], ['consumeLayeredBudgets']);
  validateHookObject(plugin.name, source, 'ephemeralTokenStore', plugin.ephemeralTokenStore, ['put', 'get', 'consumeOnce', 'delete']);
  return plugin as EnterpriseServerPlugin;
}

function validateHookObject(
  pluginName: string,
  source: string,
  field: string,
  value: unknown,
  requiredFns: readonly string[],
  optionalFns: readonly string[] = [],
): void {
  if (value === undefined) return;
  if (!value || typeof value !== 'object') {
    throw new Error(`[enterprise-host] Invalid plugin "${pluginName}" from "${source}": "${field}" must be an object`);
  }
  const obj = value as Record<string, unknown>;
  for (const fn of requiredFns) {
    if (typeof obj[fn] !== 'function') {
      throw new Error(`[enterprise-host] Invalid plugin "${pluginName}" from "${source}": "${field}.${fn}" must be a function`);
    }
  }
  for (const fn of optionalFns) {
    if (obj[fn] !== undefined && typeof obj[fn] !== 'function') {
      throw new Error(`[enterprise-host] Invalid plugin "${pluginName}" from "${source}": "${field}.${fn}" must be a function`);
    }
  }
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
 * `runMigrations`. On dedicated live PostgreSQL connections, attempts a SINGLE non-blocking
 * `pg_try_advisory_xact_lock_shared` so an open transaction holding table locks or snapshots
 * NEVER sleeps waiting for a concurrent migration (`CREATE INDEX CONCURRENTLY`); on contention,
 * throws `EnterpriseSchemaGuardLockContentionError` immediately so callers roll back first.
 */
export async function assertEnterpriseSchemaGuardInTx(
  tx: Database,
  plugin: EnterpriseServerPlugin | null = loadedEnterprisePlugin,
): Promise<number> {
  if (typeof (tx as Partial<Database>).isDedicatedConnection === 'function' && tx.isDedicatedConnection()) {
    const lockRow = await tx.queryOne<{ acquired?: boolean }>(MIGRATIONS_TRY_XACT_SHARED_LOCK_SQL);
    if (!lockRow?.acquired) {
      throw new EnterpriseSchemaGuardLockContentionError();
    }
  } else {
    await tx.queryOne(MIGRATIONS_ADVISORY_SHARED_LOCK_SQL);
  }
  const state = await readAppliedEeMigrationState(tx);
  assertEnterpriseSchemaCompat(state, plugin);
  return state.maxEe;
}

/**
 * Execute a guarded database transaction safely alongside concurrent migrations:
 * runs `fn` once, and if `assertEnterpriseSchemaGuardInTx` throws
 * `EnterpriseSchemaGuardLockContentionError`, the failed transaction has already rolled back
 * (releasing all table locks and snapshots), so this helper waits OUTSIDE any transaction via
 * `withSessionAdvisoryLock(db, 'shared', ...)` and retries the full transaction cleanly once.
 */
export async function withEnterpriseGuardedTransaction<T>(
  db: Database,
  fn: (tx: Database) => Promise<T>,
): Promise<T> {
  if (typeof (db as Partial<Database>).transaction !== 'function') {
    return fn(db);
  }
  try {
    return await db.transaction(fn);
  } catch (err) {
    if (!(err instanceof EnterpriseSchemaGuardLockContentionError)) {
      throw err;
    }
    if (
      typeof (db as Partial<Database>).withConnection !== 'function'
      || typeof (db as Partial<Database>).hasPool !== 'function'
      || !db.hasPool()
    ) {
      throw err;
    }
    return withSessionAdvisoryLock(db, 'shared', (conn) => conn.transaction(fn));
  }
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
