import { resolveImcodesHome } from '../util/windows-daemon-lock.js';
/**
 * Daemon-side cache of the user's global supervision defaults.
 *
 * Automatic supervision has one account-level runtime selection shared by
 * every session. Session snapshots retain a compatibility mirror, but cannot
 * be authoritative because editing a different session would leave them
 * stale. The daemon therefore refreshes the user's current defaults at
 * startup, on WS reconnect, and every five seconds.
 *
 * PostgreSQL (via the server's `/supervision/user-defaults/daemon` route) is
 * the single source of truth. This module keeps two local mirrors of it:
 *
 *  - An in-memory value (`cachedSupervisorDefaults`), read synchronously by
 *    every consumer on every call -- this is what `getCachedSupervisorDefaults()`
 *    and `overlayCachedExecutionPools()` actually use.
 *  - A one-row SQLite table (`~/.imcodes/supervisor-defaults-cache.sqlite`),
 *    written every time a fetch actually changes the in-memory value, and
 *    read back ONCE at module load to seed the in-memory value immediately.
 *    Without this, a daemon that just restarted or just upgraded has an
 *    empty in-memory cache until its first successful round trip to the
 *    server completes -- ordinarily under a second, but a real gap during
 *    exactly the moments (restart, upgrade) most likely to also have a
 *    network hiccup. The disk copy closes that gap: it survives the
 *    process across a restart the way the in-memory value cannot.
 *
 * The cache is best-effort: fetch failures do not throw; the daemon falls
 * through to the session mirror until a successful fetch. Once populated
 * (from either source), the cache is authoritative for primary/backup
 * runtime, timeout, prompt version, global instructions, and -- once the
 * account has actually configured one -- the execution pools.
 */
import { mkdirSync } from 'node:fs';
import { createRequire } from 'node:module';
import { dirname, join } from 'node:path';
import logger from '../util/logger.js';
import { loadCredentials } from '../bind/bind-flow.js';
import { suppressSqliteExperimentalWarning } from '../util/suppress-sqlite-warning.js';
import {
  SHARED_HOST_ACCOUNT_DEFAULTS_FORBIDDEN_REASON,
  SUPERVISION_DEFAULTS_SCOPE,
  formatAccountDefaultsDowngradeNotice,
  isSupervisionAccountDefaultsRestrictionReason,
  normalizeSupervisorDefaultConfig,
  parseSupervisorDefaultConfig,
  type SessionSupervisionSnapshot,
  type SupervisorDefaultConfig,
  type SupervisorDefaultsEffectiveScope,
  type SupervisorDefaultsWritableScope,
} from '../../shared/supervision-config.js';
import { assertNotRealImcodesPathInTests } from '../util/test-home-guard.js';
import { daemonServerAuthHeaders } from '../../shared/daemon-server-auth.js';
import {
  sanitizeSupervisionDefaultsAuditSource,
  type SupervisionDefaultsAuditSource,
} from '../../shared/supervision-audit.js';
import {
  DaemonSharedMachineAuthorityError,
  readSharedMachineAuthorityInvalidationFromResponse,
  resolveDaemonSharedMachineAuthority,
  withSharedMachineAuthorityRetry,
  type RefreshSharedMachineAuthorityFn,
} from './shared-machine-authority.js';

const require = createRequire(import.meta.url);
suppressSqliteExperimentalWarning();
const { DatabaseSync } = require('node:sqlite') as typeof import('node:sqlite');
type DatabaseSyncInstance = InstanceType<typeof DatabaseSync>;

function defaultDbPath(): string { return join(resolveImcodesHome(), 'supervisor-defaults-cache.sqlite'); }

function resolveDbPath(): string {
  return process.env.IMCODES_SUPERVISOR_DEFAULTS_CACHE_DB_PATH?.trim()
    || (process.env.VITEST ? ':memory:' : defaultDbPath());
}

let db: DatabaseSyncInstance | null = null;

function getDb(): DatabaseSyncInstance {
  if (db) return db;
  const dbPath = resolveDbPath();
  assertNotRealImcodesPathInTests(dbPath, 'supervisor-defaults-cache.sqlite');
  if (dbPath !== ':memory:') mkdirSync(dirname(dbPath), { recursive: true });
  const opened = new DatabaseSync(dbPath);
  opened.exec(`
    PRAGMA journal_mode = WAL;
    PRAGMA busy_timeout = 5000;
    CREATE TABLE IF NOT EXISTS supervisor_defaults_cache (
      id INTEGER PRIMARY KEY CHECK (id = 1),
      value TEXT NOT NULL,
      updated_at INTEGER NOT NULL
    );
    CREATE TABLE IF NOT EXISTS supervisor_user_mode_cache (
      id INTEGER PRIMARY KEY CHECK (id = 1),
      non_developer_mode INTEGER NOT NULL DEFAULT 0,
      updated_at INTEGER NOT NULL
    );
  `);
  db = opened;
  return opened;
}

/** Best-effort: a locked or corrupt local file must never block startup. */
function loadCachedSupervisorDefaultsFromDisk(): SupervisorDefaultConfig | null {
  try {
    const row = getDb().prepare('SELECT value FROM supervisor_defaults_cache WHERE id = 1').get() as
      { value?: unknown } | undefined;
    if (!row || typeof row.value !== 'string') return null;
    return normalizeSupervisorDefaultConfig(JSON.parse(row.value));
  } catch (err) {
    logger.debug({ err }, 'supervisor-defaults-cache: disk read failed — starting cold');
    return null;
  }
}

/** Best-effort: a write failure keeps the in-memory value authoritative for this run. */
function persistCachedSupervisorDefaultsToDisk(value: SupervisorDefaultConfig): void {
  try {
    getDb().prepare(`
      INSERT INTO supervisor_defaults_cache (id, value, updated_at) VALUES (1, ?, ?)
      ON CONFLICT(id) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at
    `).run(JSON.stringify(value), Date.now());
  } catch (err) {
    logger.debug({ err }, 'supervisor-defaults-cache: disk write failed — keeping in-memory value only');
  }
}

/** Best-effort: a locked or corrupt local file must never block startup. */
function loadCachedNonDeveloperModeFromDisk(): boolean {
  try {
    const row = getDb().prepare('SELECT non_developer_mode FROM supervisor_user_mode_cache WHERE id = 1').get() as
      { non_developer_mode?: unknown } | undefined;
    return row?.non_developer_mode === 1 || row?.non_developer_mode === true;
  } catch (err) {
    logger.debug({ err }, 'supervisor-defaults-cache: user mode disk read failed — defaulting to developer mode');
    return false;
  }
}

/** Best-effort: a write failure keeps the in-memory value authoritative for this run. */
function persistCachedNonDeveloperModeToDisk(value: boolean): void {
  try {
    getDb().prepare(`
      INSERT INTO supervisor_user_mode_cache (id, non_developer_mode, updated_at) VALUES (1, ?, ?)
      ON CONFLICT(id) DO UPDATE SET non_developer_mode = excluded.non_developer_mode, updated_at = excluded.updated_at
    `).run(value ? 1 : 0, Date.now());
  } catch (err) {
    logger.debug({ err }, 'supervisor-defaults-cache: user mode disk write failed — keeping in-memory value only');
  }
}

let cachedSupervisorDefaults: SupervisorDefaultConfig | null = loadCachedSupervisorDefaultsFromDisk();
let cachedNonDeveloperMode: boolean = loadCachedNonDeveloperModeFromDisk();
let cachedSupervisorDefaultsMeta: SupervisorDefaultsMetadata | null = null;
let lastFetchedAt = 0;
let refreshTimer: ReturnType<typeof setInterval> | null = null;
const SUPERVISOR_DEFAULTS_REFRESH_INTERVAL_MS = 5_000;
const SUPERVISOR_DEFAULTS_UPDATE_TIMEOUT_MS = 15_000;

/**
 * True from the first failed/non-ok fetch until the next successful one.
 * Only the streak's first failure logs at warn -- every 5s retry after that
 * logs at debug, so a prolonged outage does not spam the log.
 */
let fetchFailing = false;
// Invalidate snapshots requested before a newer applied read or mutation. Poll/reconnect
// responses must not roll back a role that an MCP write just persisted.
let cacheRequestVersion = 0;
let refreshRequestVersion = 0;
let lastAppliedRefresh = 0;
let pendingUpdates = 0;
let updateQueue: Promise<void> = Promise.resolve();
let lastAppliedRevision: number | null = null;
let deferredPushedDefaults: {
  defaults: SupervisorDefaultConfig;
  revision: number | null;
  seq: number;
  nonDeveloperMode?: boolean;
} | null = null;
let pushedDefaultsSeq = 0;

export interface SupervisorDefaultsMetadata {
  scope?: SupervisorDefaultsEffectiveScope;
  savedScope?: SupervisorDefaultsWritableScope;
  deviceOverrideEnabled?: boolean;
  writableScope?: SupervisorDefaultsWritableScope;
  supportedScopes?: readonly SupervisorDefaultsWritableScope[];
}

export interface SupervisorDefaultsUpdateResult {
  defaults: SupervisorDefaultConfig;
  effectiveDefaults?: SupervisorDefaultConfig;
  nonDeveloperMode?: boolean;
  scope?: SupervisorDefaultsEffectiveScope;
  savedScope?: SupervisorDefaultsWritableScope;
  deviceOverrideEnabled?: boolean;
  writableScope?: SupervisorDefaultsWritableScope;
  supportedScopes?: readonly SupervisorDefaultsWritableScope[];
  accountUpdateFailed?: boolean;
  downgradedFromScope?: SupervisorDefaultsWritableScope;
  accountUpdateFailureReason?: string;
  notice?: string;
  /** True when skipPutIfUnchanged short-circuited the PUT because mutate returned the base snapshot unchanged. */
  skippedWrite?: boolean;
}

export interface ScopedSupervisorDefaultsReadResult {
  defaults: SupervisorDefaultConfig;
  resolvedScope: SupervisorDefaultsWritableScope;
  effectiveScope?: SupervisorDefaultsEffectiveScope;
  deviceOverrideEnabled?: boolean;
  writableScope?: SupervisorDefaultsWritableScope;
  supportedScopes?: readonly SupervisorDefaultsWritableScope[];
  downgradedFromAccount?: boolean;
  accountUpdateFailureReason?: string;
}

interface DaemonSupervisorDefaultsGetBody {
  defaults?: Partial<SupervisorDefaultConfig> | null;
  accountDefaults?: Partial<SupervisorDefaultConfig> | null;
  deviceDefaults?: Partial<SupervisorDefaultConfig> | null;
  nonDeveloperModeWriteSupported?: unknown;
  deviceOverrideEnabled?: unknown;
  revision?: unknown;
  scope?: unknown;
  writableScope?: unknown;
  supportedScopes?: unknown;
}

function resolveAttemptScopeFromGetBody(
  body: DaemonSupervisorDefaultsGetBody,
  requestedScope: SupervisorDefaultsWritableScope,
): { attemptScope: SupervisorDefaultsWritableScope; downgradedReason?: string } {
  const supportedScopes = parseSupportedWritableScopes(body.supportedScopes);
  if (!supportedScopes) {
    throw new SupervisorDefaultsUnsupportedScopeError(
      `server does not support explicit scope="${requestedScope}" supervision defaults updates; upgrade the server or omit scope`,
    );
  }
  if (!supportedScopes.includes(requestedScope)) {
    if (
      requestedScope === SUPERVISION_DEFAULTS_SCOPE.ACCOUNT
      && supportedScopes.includes(SUPERVISION_DEFAULTS_SCOPE.DEVICE)
    ) {
      return {
        attemptScope: SUPERVISION_DEFAULTS_SCOPE.DEVICE,
        downgradedReason: SHARED_HOST_ACCOUNT_DEFAULTS_FORBIDDEN_REASON,
      };
    }
    throw new SupervisorDefaultsAuthorityError(
      `supervision defaults scope="${requestedScope}" is not permitted for this session`,
    );
  }
  return { attemptScope: requestedScope };
}

function selectSupervisorDefaultsBaseForScope(
  body: DaemonSupervisorDefaultsGetBody,
  attemptScope: SupervisorDefaultsWritableScope | undefined,
): Partial<SupervisorDefaultConfig> | null | undefined {
  if (attemptScope === SUPERVISION_DEFAULTS_SCOPE.ACCOUNT) {
    if (Object.prototype.hasOwnProperty.call(body, 'accountDefaults')) {
      return body.accountDefaults ?? null;
    }
    if (body.scope === SUPERVISION_DEFAULTS_SCOPE.ACCOUNT && body.deviceOverrideEnabled !== true) {
      return body.defaults ?? null;
    }
    if (body.scope === SUPERVISION_DEFAULTS_SCOPE.NONE && body.deviceOverrideEnabled !== true) {
      return null;
    }
    throw new SupervisorDefaultsUnsupportedScopeError(
      'server did not provide accountDefaults for explicit scope="account" update',
    );
  }
  if (attemptScope === SUPERVISION_DEFAULTS_SCOPE.DEVICE) {
    return Object.prototype.hasOwnProperty.call(body, 'deviceDefaults')
      && body.deviceOverrideEnabled === true
      ? (body.deviceDefaults ?? body.defaults ?? null)
      : (body.defaults ?? null);
  }
  return body.defaults ?? null;
}

function parseSupportedWritableScopes(raw: unknown): SupervisorDefaultsWritableScope[] | undefined {
  if (!Array.isArray(raw)) return undefined;
  return raw.filter(
    (entry): entry is SupervisorDefaultsWritableScope =>
      entry === SUPERVISION_DEFAULTS_SCOPE.ACCOUNT || entry === SUPERVISION_DEFAULTS_SCOPE.DEVICE,
  );
}

function parseSupervisorDefaultsMetadata(raw: unknown): SupervisorDefaultsMetadata | null {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const record = raw as Record<string, unknown>;
  const scope = record.scope === SUPERVISION_DEFAULTS_SCOPE.ACCOUNT
    || record.scope === SUPERVISION_DEFAULTS_SCOPE.DEVICE
    || record.scope === SUPERVISION_DEFAULTS_SCOPE.NONE
    ? record.scope
    : undefined;
  const savedScope = record.savedScope === SUPERVISION_DEFAULTS_SCOPE.ACCOUNT
    || record.savedScope === SUPERVISION_DEFAULTS_SCOPE.DEVICE
    ? record.savedScope
    : undefined;
  const deviceOverrideEnabled = typeof record.deviceOverrideEnabled === 'boolean'
    ? record.deviceOverrideEnabled
    : undefined;
  const writableScope = record.writableScope === SUPERVISION_DEFAULTS_SCOPE.ACCOUNT
    || record.writableScope === SUPERVISION_DEFAULTS_SCOPE.DEVICE
    ? record.writableScope
    : undefined;
  const supportedScopes = parseSupportedWritableScopes(record.supportedScopes);
  if (
    scope === undefined
    && savedScope === undefined
    && deviceOverrideEnabled === undefined
    && writableScope === undefined
    && supportedScopes === undefined
  ) {
    return null;
  }
  return {
    ...(scope !== undefined ? { scope } : {}),
    ...(savedScope !== undefined ? { savedScope } : {}),
    ...(deviceOverrideEnabled !== undefined ? { deviceOverrideEnabled } : {}),
    ...(writableScope !== undefined ? { writableScope } : {}),
    ...(supportedScopes !== undefined ? { supportedScopes } : {}),
  };
}

function parseRevision(raw: unknown): number | null {
  return typeof raw === 'number' && Number.isFinite(raw) ? raw : null;
}

function commitCachedNonDeveloperMode(next: boolean): void {
  if (next !== cachedNonDeveloperMode) {
    logger.info({ nonDeveloperMode: next }, 'supervisor-defaults-cache: user UI mode changed');
    persistCachedNonDeveloperModeToDisk(next);
  }
  cachedNonDeveloperMode = next;
}

function commitCachedSupervisorDefaults(
  next: SupervisorDefaultConfig,
  revision: number | null,
  meta?: SupervisorDefaultsMetadata | null,
): void {
  if (JSON.stringify(next) !== JSON.stringify(cachedSupervisorDefaults)) {
    logger.info({
      backend: next.backend,
      model: next.model,
      backupConfigured: !!next.backupBackend,
      customInstructionsLength: next.customInstructions?.length ?? 0,
    }, 'supervisor-defaults-cache: defaults changed');
    persistCachedSupervisorDefaultsToDisk(next);
  }
  cachedSupervisorDefaults = next;
  if (meta !== undefined) {
    cachedSupervisorDefaultsMeta = meta;
  }
  lastFetchedAt = Date.now();
  fetchFailing = false;
  if (revision !== null && (lastAppliedRevision === null || revision >= lastAppliedRevision)) {
    lastAppliedRevision = revision;
  }
}

export interface SupervisorDefaultsRequestOptions {
  loadSharedMachineAuthority?: () => Promise<string | null>;
  refreshSharedMachineAuthority?: RefreshSharedMachineAuthorityFn;
  scope?: SupervisorDefaultsWritableScope;
  auditSource?: SupervisionDefaultsAuditSource;
  /** Optional account-level Non-Developer UI Mode update (owner-only on server). */
  nonDeveloperMode?: boolean;
  /** When true and mutate leaves the defaults snapshot unchanged, omit `defaults` from the PUT payload. */
  omitDefaultsWhenUnchanged?: boolean;
  /** When true and a mutation callback returns the exact same base reference, skip PUT/audit/push. */
  skipPutIfUnchanged?: boolean;
}

export class SupervisorDefaultsAuthorityError extends Error {}
export class SupervisorDefaultsUnsupportedScopeError extends Error {}

function rejectScopeRefusal(response: Response): void {
  if (response.status === 401 || response.status === 403) {
    throw new SupervisorDefaultsAuthorityError(`supervision defaults access refused (HTTP ${response.status})`);
  }
}

/**
 * Apply effective defaults pushed directly by the server over the authenticated
 * WS channel. Used on connect/reconnect and after web/API saves so shared hosts
 * with CLI control disabled (where daemon-initiated REST GET is forbidden) still
 * receive authorized device-override and account-level updates immediately.
 */
export function applyPushedSupervisorDefaults(
  rawDefaults: unknown,
  rawRevision?: unknown,
  rawNonDeveloperMode?: unknown,
): boolean {
  let next: SupervisorDefaultConfig;
  if (rawDefaults === null) {
    next = normalizeSupervisorDefaultConfig(null);
  } else {
    const parsed = parseSupervisorDefaultConfig(rawDefaults);
    if (!parsed) return false;
    next = normalizeSupervisorDefaultConfig(parsed);
  }
  const revision = parseRevision(rawRevision);
  if (revision !== null && lastAppliedRevision !== null && revision < lastAppliedRevision) {
    return true;
  }
  const nonDeveloperMode = rawNonDeveloperMode === true;
  ++cacheRequestVersion;
  if (pendingUpdates > 0) {
    const currentDeferredRev = deferredPushedDefaults?.revision ?? null;
    if (
      !deferredPushedDefaults
      || revision === null
      || currentDeferredRev === null
      || revision >= currentDeferredRev
    ) {
      deferredPushedDefaults = {
        defaults: next,
        revision,
        seq: ++pushedDefaultsSeq,
        nonDeveloperMode,
      };
    }
    return true;
  }
  commitCachedSupervisorDefaults(next, revision, null);
  commitCachedNonDeveloperMode(nonDeveloperMode);
  return true;
}

/** Exported for tests and for the WS-reconnect hook. */
export async function refreshSupervisorDefaultsCache(options: SupervisorDefaultsRequestOptions = {}): Promise<void> {
  const verifyAuthority = options.loadSharedMachineAuthority !== undefined;
  if (pendingUpdates > 0 && !verifyAuthority) return;
  const version = cacheRequestVersion;
  const request = ++refreshRequestVersion;
  const current = () => version === cacheRequestVersion && request > lastAppliedRefresh && pendingUpdates === 0;
  try {
    const creds = await loadCredentials();
    if (!creds) return;
    const response = await withSharedMachineAuthorityRetry(
      {
        loadSharedMachineAuthority: options.loadSharedMachineAuthority,
        refreshSharedMachineAuthority: options.refreshSharedMachineAuthority,
      },
      async (authority) => {
        const res = await fetch(
          `${creds.workerUrl}/api/server/${creds.serverId}/supervision/user-defaults/daemon`,
          {
            method: 'GET',
            headers: daemonServerAuthHeaders({ ...creds, sharedMachineAuthority: authority }),
          },
        );
        return {
          result: res,
          authorityInvalidated: await readSharedMachineAuthorityInvalidationFromResponse(res),
        };
      },
    );
    // Cache ordering can discard a stale value, but cannot turn a denied read into a cached success.
    if (verifyAuthority) rejectScopeRefusal(response);
    if (!current()) return;
    if (!response.ok) {
      const log = fetchFailing ? logger.debug.bind(logger) : logger.warn.bind(logger);
      log({ status: response.status }, 'supervisor-defaults-cache: fetch non-ok — keeping previous value');
      fetchFailing = true;
      return;
    }
    const body = await response.json() as {
      defaults?: Partial<SupervisorDefaultConfig> | null;
      nonDeveloperMode?: unknown;
      revision?: unknown;
      scope?: unknown;
      deviceOverrideEnabled?: unknown;
      writableScope?: unknown;
    };
    if (!current()) return;
    const responseRevision = parseRevision(body?.revision);
    if (responseRevision !== null && lastAppliedRevision !== null && responseRevision < lastAppliedRevision) {
      return;
    }
    const next = normalizeSupervisorDefaultConfig(body?.defaults ?? null);
    commitCachedSupervisorDefaults(next, responseRevision, parseSupervisorDefaultsMetadata(body));
    commitCachedNonDeveloperMode(body?.nonDeveloperMode === true);
    lastAppliedRefresh = request;
    return;
  } catch (err) {
    if (err instanceof DaemonSharedMachineAuthorityError) {
      throw new SupervisorDefaultsAuthorityError('could not verify shared-machine authority for supervision defaults', { cause: err.cause });
    }
    if (err instanceof SupervisorDefaultsAuthorityError) throw err;
    if (!current()) return;
    const log = fetchFailing ? logger.debug.bind(logger) : logger.warn.bind(logger);
    log({ err }, 'supervisor-defaults-cache: fetch failed — keeping previous value');
    fetchFailing = true;
  }
}

export type SupervisorDefaultsMutation = (current: SupervisorDefaultConfig) => SupervisorDefaultConfig;

/**
 * Read-only target-scope resolution mirroring updateSupervisorDefaultsCacheWithResult.
 * Performs GET + supportedScopes downgrade + base selection with zero PUT, audit, push,
 * or cache mutation so dry-run previews always evaluate the exact same scope as applies.
 */
export async function readSupervisorDefaultsForScope(
  requestedScope: SupervisorDefaultsWritableScope,
  options: SupervisorDefaultsRequestOptions = {},
): Promise<ScopedSupervisorDefaultsReadResult | null> {
  const currentAuthority = await resolveDaemonSharedMachineAuthority(options.loadSharedMachineAuthority);
  const creds = await loadCredentials();
  if (!creds) return null;
  const endpoint = `${creds.workerUrl}/api/server/${creds.serverId}/supervision/user-defaults/daemon`;
  const signal = AbortSignal.timeout(SUPERVISOR_DEFAULTS_UPDATE_TIMEOUT_MS);
  const getResponse = await withSharedMachineAuthorityRetry(
    {
      initialAuthority: currentAuthority,
      loadSharedMachineAuthority: options.loadSharedMachineAuthority,
      refreshSharedMachineAuthority: options.refreshSharedMachineAuthority,
    },
    async (authority) => {
      const res = await fetch(endpoint, {
        method: 'GET',
        signal,
        headers: daemonServerAuthHeaders({ ...creds, sharedMachineAuthority: authority }),
      });
      return {
        result: res,
        authorityInvalidated: await readSharedMachineAuthorityInvalidationFromResponse(res),
      };
    },
  );
  rejectScopeRefusal(getResponse);
  if (!getResponse.ok) return null;
  const body = await getResponse.json() as DaemonSupervisorDefaultsGetBody;
  const { attemptScope, downgradedReason } = resolveAttemptScopeFromGetBody(body, requestedScope);
  const mergeBase = selectSupervisorDefaultsBaseForScope(body, attemptScope);
  const meta = parseSupervisorDefaultsMetadata(body);
  return {
    defaults: normalizeSupervisorDefaultConfig(mergeBase),
    resolvedScope: attemptScope,
    ...(meta?.scope ? { effectiveScope: meta.scope } : {}),
    ...(meta?.deviceOverrideEnabled !== undefined ? { deviceOverrideEnabled: meta.deviceOverrideEnabled } : {}),
    ...(meta?.writableScope ? { writableScope: meta.writableScope } : {}),
    ...(meta?.supportedScopes ? { supportedScopes: meta.supportedScopes } : {}),
    ...(downgradedReason
      ? {
          downgradedFromAccount: true,
          accountUpdateFailureReason: downgradedReason,
        }
      : {}),
  };
}

/**
 * Serialize complete mutations, not snapshots merged before entering the queue.
 * The callback reads current server authority when its turn starts, so another
 * MCP handler's independent pool/policy patch cannot resurrect an old role.
 * Full-value callers retain their existing explicit replacement semantics.
 */
export async function updateSupervisorDefaultsCache(
  update: SupervisorDefaultConfig | SupervisorDefaultsMutation,
  options: SupervisorDefaultsRequestOptions = {},
): Promise<SupervisorDefaultConfig | null> {
  const result = await updateSupervisorDefaultsCacheWithResult(update, options);
  return result?.defaults ?? null;
}

export async function updateSupervisorDefaultsCacheWithResult(
  update: SupervisorDefaultConfig | SupervisorDefaultsMutation,
  options: SupervisorDefaultsRequestOptions = {},
): Promise<SupervisorDefaultsUpdateResult | null> {
  ++cacheRequestVersion;
  pendingUpdates++;
  const previous = updateQueue;
  let release!: () => void;
  updateQueue = new Promise<void>((resolve) => { release = resolve; });
  await previous;
  try {
    let currentAuthority = await resolveDaemonSharedMachineAuthority(options.loadSharedMachineAuthority);
    const creds = await loadCredentials();
    if (!creds) return null;
    const endpoint = `${creds.workerUrl}/api/server/${creds.serverId}/supervision/user-defaults/daemon`;
    const signal = AbortSignal.timeout(SUPERVISOR_DEFAULTS_UPDATE_TIMEOUT_MS);
    const maxAttempts = typeof update === 'function' ? 4 : 1;
    let lastConflictBody: { defaults?: Partial<SupervisorDefaultConfig> | null; revision?: unknown } | null = null;
    let effectiveRequestScope: SupervisorDefaultsWritableScope | undefined = options.scope;
    let downgradedReason: string | undefined;
    let fallback403Retried = false;
    for (let attempt = 0; attempt < maxAttempts; attempt++) {
      let value: SupervisorDefaultConfig;
      let expectedRevision: number | null = null;
      let expectedScope: 'account' | 'device' | null = null;
      let attemptScope = effectiveRequestScope;
      let shouldOmitDefaults = false;
      if (typeof update === 'function' || attemptScope !== undefined) {
        const getResponse = await withSharedMachineAuthorityRetry(
          {
            initialAuthority: currentAuthority,
            loadSharedMachineAuthority: options.loadSharedMachineAuthority,
            refreshSharedMachineAuthority: options.refreshSharedMachineAuthority,
          },
          async (authority) => {
            currentAuthority = authority;
            const res = await fetch(endpoint, {
              method: 'GET', signal, headers: daemonServerAuthHeaders({ ...creds, sharedMachineAuthority: authority }),
            });
            return {
              result: res,
              authorityInvalidated: await readSharedMachineAuthorityInvalidationFromResponse(res),
            };
          },
        );
        rejectScopeRefusal(getResponse);
        if (!getResponse.ok) return null;
        const body = await getResponse.json() as DaemonSupervisorDefaultsGetBody;
        if (attemptScope !== undefined) {
          const resolved = resolveAttemptScopeFromGetBody(body, attemptScope);
          attemptScope = resolved.attemptScope;
          if (resolved.downgradedReason) {
            effectiveRequestScope = SUPERVISION_DEFAULTS_SCOPE.DEVICE;
            downgradedReason = downgradedReason ?? resolved.downgradedReason;
          }
        }
        expectedRevision = parseRevision(body.revision);
        expectedScope = body.scope === 'account' || body.scope === 'device' ? body.scope : null;
        if (options.nonDeveloperMode !== undefined) {
          if (body.nonDeveloperModeWriteSupported !== true) {
            throw new SupervisorDefaultsUnsupportedScopeError(
              'server does not support updating nonDeveloperMode via supervision defaults; upgrade the server first',
            );
          }
          const supportedScopes = parseSupportedWritableScopes(body.supportedScopes);
          if (supportedScopes && !supportedScopes.includes(SUPERVISION_DEFAULTS_SCOPE.ACCOUNT)) {
            throw new SupervisorDefaultsAuthorityError(
              'nonDeveloperMode requires owner account authority (shared host or participant cannot change UI mode)',
            );
          }
        }
        if (typeof update === 'function') {
          const mergeBase = selectSupervisorDefaultsBaseForScope(body, attemptScope);
          const normalizedBase = normalizeSupervisorDefaultConfig(mergeBase);
          value = update(normalizedBase);
          shouldOmitDefaults = Boolean(
            options.omitDefaultsWhenUnchanged
            && value === normalizedBase
            && options.nonDeveloperMode !== undefined,
          );
          if (options.skipPutIfUnchanged && value === normalizedBase && options.nonDeveloperMode === undefined) {
            const getMeta = parseSupervisorDefaultsMetadata(body);
            const downgradedFromAccount = Boolean(
              options.scope === SUPERVISION_DEFAULTS_SCOPE.ACCOUNT
              && attemptScope === SUPERVISION_DEFAULTS_SCOPE.DEVICE
              && downgradedReason,
            );
            return {
              defaults: normalizedBase,
              ...(getMeta?.scope ? { scope: getMeta.scope } : {}),
              ...(getMeta?.deviceOverrideEnabled !== undefined ? { deviceOverrideEnabled: getMeta.deviceOverrideEnabled } : {}),
              ...(getMeta?.writableScope ? { writableScope: getMeta.writableScope } : {}),
              ...(getMeta?.supportedScopes ? { supportedScopes: getMeta.supportedScopes } : {}),
              skippedWrite: true,
              ...(downgradedFromAccount
                ? {
                    accountUpdateFailed: true,
                    downgradedFromScope: SUPERVISION_DEFAULTS_SCOPE.ACCOUNT,
                    ...(downgradedReason ? { accountUpdateFailureReason: downgradedReason } : {}),
                    notice: formatAccountDefaultsDowngradeNotice(downgradedReason),
                  }
                : {}),
            };
          }
        } else {
          value = update;
        }
      } else {
        value = update;
      }
      // Recheck the live turn before a write that follows a read.
      const latestAuthority = (typeof update === 'function' || attemptScope !== undefined)
        ? await resolveDaemonSharedMachineAuthority(options.loadSharedMachineAuthority)
        : currentAuthority;
      const seqBeforePut = pushedDefaultsSeq;
      const shouldOmitDefaultsInPayload = shouldOmitDefaults;
      const putPayload: Record<string, unknown> = shouldOmitDefaultsInPayload
        ? {}
        : { defaults: value };
      if (options.nonDeveloperMode !== undefined) putPayload.nonDeveloperMode = options.nonDeveloperMode;
      if (expectedRevision !== null) putPayload.expectedRevision = expectedRevision;
      if (expectedScope !== null) putPayload.expectedScope = expectedScope;
      if (!shouldOmitDefaultsInPayload && attemptScope !== undefined) putPayload.scope = attemptScope;
      const sanitizedAuditSource = sanitizeSupervisionDefaultsAuditSource(options.auditSource);
      if (sanitizedAuditSource) putPayload.auditSource = sanitizedAuditSource;
      let response = await withSharedMachineAuthorityRetry(
        {
          initialAuthority: latestAuthority,
          loadSharedMachineAuthority: options.loadSharedMachineAuthority,
          refreshSharedMachineAuthority: options.refreshSharedMachineAuthority,
        },
        async (authority) => {
          const headers = daemonServerAuthHeaders(
            { ...creds, sharedMachineAuthority: authority },
            { 'Content-Type': 'application/json' },
          );
          const res = await fetch(endpoint, {
            method: 'PUT',
            signal,
            headers,
            body: JSON.stringify(putPayload),
          });
          return {
            result: res,
            authorityInvalidated: await readSharedMachineAuthorityInvalidationFromResponse(res),
          };
        },
      );
      if (
        response.status === 403
        && !fallback403Retried
        && attemptScope === SUPERVISION_DEFAULTS_SCOPE.ACCOUNT
        && options.nonDeveloperMode === undefined
      ) {
        const errBody = await response.clone().json().catch(() => null) as { reason?: unknown } | null;
        if (isSupervisionAccountDefaultsRestrictionReason(errBody?.reason)) {
          fallback403Retried = true;
          effectiveRequestScope = SUPERVISION_DEFAULTS_SCOPE.DEVICE;
          downgradedReason = errBody.reason;
          if (typeof update === 'function') {
            currentAuthority = await resolveDaemonSharedMachineAuthority(options.loadSharedMachineAuthority);
            attempt--;
            continue;
          }
          attemptScope = SUPERVISION_DEFAULTS_SCOPE.DEVICE;
          const retryPayload: Record<string, unknown> = {
            ...putPayload,
            scope: SUPERVISION_DEFAULTS_SCOPE.DEVICE,
          };
          response = await withSharedMachineAuthorityRetry(
            {
              initialAuthority: latestAuthority,
              loadSharedMachineAuthority: options.loadSharedMachineAuthority,
              refreshSharedMachineAuthority: options.refreshSharedMachineAuthority,
            },
            async (authority) => {
              const headers = daemonServerAuthHeaders(
                { ...creds, sharedMachineAuthority: authority },
                { 'Content-Type': 'application/json' },
              );
              const res = await fetch(endpoint, {
                method: 'PUT',
                signal,
                headers,
                body: JSON.stringify(retryPayload),
              });
              return {
                result: res,
                authorityInvalidated: await readSharedMachineAuthorityInvalidationFromResponse(res),
              };
            },
          );
        }
      }
      rejectScopeRefusal(response);
      if (response.status === 400 && options.nonDeveloperMode !== undefined && shouldOmitDefaultsInPayload) {
        throw new SupervisorDefaultsUnsupportedScopeError(
          'server does not support updating nonDeveloperMode via supervision defaults; upgrade the server first',
        );
      }
      if (response.status === 409 && typeof update === 'function') {
        lastConflictBody = await response.json().catch(() => null) as {
          defaults?: Partial<SupervisorDefaultConfig> | null;
          revision?: unknown;
        } | null;
        if (attempt + 1 < maxAttempts) {
          currentAuthority = await resolveDaemonSharedMachineAuthority(options.loadSharedMachineAuthority);
          continue;
        }
        const conflictRev = parseRevision(lastConflictBody?.revision);
        if (lastConflictBody && 'defaults' in lastConflictBody && (conflictRev === null || lastAppliedRevision === null || conflictRev >= lastAppliedRevision)) {
          commitCachedSupervisorDefaults(normalizeSupervisorDefaultConfig(lastConflictBody.defaults ?? null), conflictRev);
          const conflictNonDev = (lastConflictBody as { nonDeveloperMode?: unknown }).nonDeveloperMode;
          if (typeof conflictNonDev === 'boolean' || options.nonDeveloperMode === undefined) {
            commitCachedNonDeveloperMode(conflictNonDev === true);
          }
        }
        return null;
      }
      if (!response.ok) return null;
      const body = await response.json() as {
        defaults?: Partial<SupervisorDefaultConfig> | null;
        savedDefaults?: Partial<SupervisorDefaultConfig> | null;
        nonDeveloperMode?: unknown;
        savedScope?: unknown;
        revision?: unknown;
        scope?: unknown;
        deviceOverrideEnabled?: unknown;
        writableScope?: unknown;
        supportedScopes?: unknown;
        accountUpdateFailed?: unknown;
        downgradedFromScope?: unknown;
        accountUpdateFailureReason?: unknown;
        notice?: unknown;
      };
      const putMeta = parseSupervisorDefaultsMetadata(body);
      const serverDowngraded = body.accountUpdateFailed === true
        && body.downgradedFromScope === SUPERVISION_DEFAULTS_SCOPE.ACCOUNT;
      if (attemptScope !== undefined && putMeta?.savedScope && putMeta.savedScope !== attemptScope && !serverDowngraded) {
        throw new SupervisorDefaultsUnsupportedScopeError(
          `server saved scope="${putMeta.savedScope}" instead of requested scope="${attemptScope}"`,
        );
      }
      const downgradedFromAccount = serverDowngraded
        || (options.scope === SUPERVISION_DEFAULTS_SCOPE.ACCOUNT && attemptScope === SUPERVISION_DEFAULTS_SCOPE.DEVICE);
      const failureReason = typeof body.accountUpdateFailureReason === 'string' && body.accountUpdateFailureReason.trim()
        ? body.accountUpdateFailureReason.trim()
        : (downgradedFromAccount ? downgradedReason : undefined);
      const downgradeFields: Partial<SupervisorDefaultsUpdateResult> = downgradedFromAccount
        ? {
            accountUpdateFailed: true,
            downgradedFromScope: SUPERVISION_DEFAULTS_SCOPE.ACCOUNT,
            ...(failureReason ? { accountUpdateFailureReason: failureReason } : {}),
            notice: typeof body.notice === 'string' && body.notice.trim()
              ? body.notice.trim()
              : formatAccountDefaultsDowngradeNotice(failureReason),
          }
        : {};
      const nextEffective = normalizeSupervisorDefaultConfig(body.defaults ?? value);
      const savedResult = body.savedDefaults !== undefined
        ? normalizeSupervisorDefaultConfig(body.savedDefaults)
        : (attemptScope === SUPERVISION_DEFAULTS_SCOPE.ACCOUNT && body.deviceOverrideEnabled === true && !downgradedFromAccount
            ? normalizeSupervisorDefaultConfig(value)
            : nextEffective);
      const putRev = parseRevision(body.revision);
      const deferred = deferredPushedDefaults as {
        defaults: SupervisorDefaultConfig;
        revision: number | null;
        seq: number;
        nonDeveloperMode?: boolean;
      } | null;
      const deferredWins = Boolean(
        deferred
        && (
          (deferred.revision !== null && putRev !== null && deferred.revision > putRev)
          || (putRev === null && deferred.seq > seqBeforePut && JSON.stringify(deferred.defaults) !== JSON.stringify(nextEffective))
        ),
      );
      const confirmedServerNonDev = typeof body.nonDeveloperMode === 'boolean'
        ? body.nonDeveloperMode
        : undefined;
      // Validate that PUT actually applied the requested nonDeveloperMode BEFORE letting
      // a newer deferred WS push mask an unapplied or ignored write.
      if (options.nonDeveloperMode !== undefined && confirmedServerNonDev !== options.nonDeveloperMode) {
        if (deferredWins && deferred) {
          deferredPushedDefaults = null;
          commitCachedSupervisorDefaults(deferred.defaults, deferred.revision, putMeta);
          commitCachedNonDeveloperMode(
            deferred.nonDeveloperMode !== undefined ? deferred.nonDeveloperMode : (confirmedServerNonDev ?? false),
          );
        } else {
          if (!shouldOmitDefaultsInPayload) {
            commitCachedSupervisorDefaults(nextEffective, putRev, putMeta);
          }
          if (confirmedServerNonDev !== undefined) {
            commitCachedNonDeveloperMode(confirmedServerNonDev);
          }
        }
        throw new SupervisorDefaultsUnsupportedScopeError(
          confirmedServerNonDev === undefined
            ? 'server did not confirm nonDeveloperMode update; upgrade the server first'
            : 'server did not apply the requested nonDeveloperMode update',
        );
      }
      if (deferredWins && deferred) {
        deferredPushedDefaults = null;
        commitCachedSupervisorDefaults(deferred.defaults, deferred.revision, putMeta);
        const resolvedNonDev = deferred.nonDeveloperMode !== undefined
          ? deferred.nonDeveloperMode
          : confirmedServerNonDev === true;
        commitCachedNonDeveloperMode(resolvedNonDev);
        if (attemptScope === SUPERVISION_DEFAULTS_SCOPE.ACCOUNT && body.deviceOverrideEnabled === true && !downgradedFromAccount) {
          return {
            defaults: savedResult,
            effectiveDefaults: deferred.defaults,
            ...(confirmedServerNonDev !== undefined || deferred.nonDeveloperMode !== undefined ? { nonDeveloperMode: resolvedNonDev } : {}),
            ...(putMeta ?? {}),
            ...downgradeFields,
          };
        }
        return {
          defaults: deferred.defaults,
          effectiveDefaults: deferred.defaults,
          ...(confirmedServerNonDev !== undefined || deferred.nonDeveloperMode !== undefined ? { nonDeveloperMode: resolvedNonDev } : {}),
          ...(putMeta ?? {}),
          ...downgradeFields,
        };
      }
      deferredPushedDefaults = null;
      commitCachedSupervisorDefaults(nextEffective, putRev, putMeta);
      const nextNonDev = confirmedServerNonDev ?? false;
      commitCachedNonDeveloperMode(nextNonDev);
      return {
        defaults: savedResult,
        effectiveDefaults: nextEffective,
        ...(confirmedServerNonDev !== undefined ? { nonDeveloperMode: confirmedServerNonDev } : {}),
        ...(putMeta ?? {}),
        ...downgradeFields,
      };
    }
    return null;
  } catch (err) {
    if (err instanceof DaemonSharedMachineAuthorityError) {
      throw new SupervisorDefaultsAuthorityError('could not verify shared-machine authority for supervision defaults', { cause: err.cause });
    }
    if (err instanceof SupervisorDefaultsAuthorityError || err instanceof SupervisorDefaultsUnsupportedScopeError) throw err;
    logger.debug({ err }, 'supervisor-defaults-cache: update failed');
    return null;
  } finally {
    pendingUpdates--;
    ++cacheRequestVersion;
    if (pendingUpdates === 0 && deferredPushedDefaults) {
      const deferred = deferredPushedDefaults;
      deferredPushedDefaults = null;
      if (deferred.revision === null || lastAppliedRevision === null || deferred.revision >= lastAppliedRevision) {
        commitCachedSupervisorDefaults(deferred.defaults, deferred.revision);
        if (deferred.nonDeveloperMode !== undefined) {
          commitCachedNonDeveloperMode(deferred.nonDeveloperMode);
        }
      }
    }
    release();
  }
}

/** Full global runtime used authoritatively by every supervised session. */
export function getCachedSupervisorDefaults(): SupervisorDefaultConfig | null {
  return cachedSupervisorDefaults;
}

/** Synchronous in-memory read of account Non-Developer UI mode (default false). */
export function getCachedNonDeveloperMode(): boolean {
  return cachedNonDeveloperMode;
}

export function getCachedSupervisorDefaultsMeta(): SupervisorDefaultsMetadata | null {
  return cachedSupervisorDefaultsMeta;
}

/** When was the last SUCCESSFUL fetch? 0 means never (a disk-seeded cold-start value counts as never fetched THIS run). */
export function getSupervisorDefaultsCacheAgeMs(): number {
  return lastFetchedAt === 0 ? Infinity : Date.now() - lastFetchedAt;
}

/** Keep global runtime edits live without requiring a daemon reconnect. */
export function startSupervisorDefaultsCacheRefresh(): void {
  if (refreshTimer) return;
  refreshTimer = setInterval(() => {
    void refreshSupervisorDefaultsCache();
  }, SUPERVISOR_DEFAULTS_REFRESH_INTERVAL_MS);
  refreshTimer.unref?.();
}

export function stopSupervisorDefaultsCacheRefresh(): void {
  if (!refreshTimer) return;
  clearInterval(refreshTimer);
  refreshTimer = null;
}

/**
 * Overlay the cached account-level execution pool onto a snapshot, when the
 * account has actually configured one.
 *
 * The pool is account-level policy keyed by model/agentType capability, not
 * by which session happens to hold it. Unlike backend/model (which
 * normalizeSupervisorDefaultConfig always fills with a concrete value), an
 * account that never configured a pool still reports 'legacy_unconfigured'
 * here; overlaying that state would regress a session whose own
 * transportConfig already has a real pool, so it is applied only once the
 * cache itself is genuinely 'configured'. Kept in this leaf module (no
 * dependency on the daemon's other supervision files) so both the automation
 * loop and send-tool's task-dispatch pool-eligibility check can share it
 * without a static import between those two large, otherwise-decoupled files.
 */
export function overlayCachedExecutionPools<T extends Pick<SessionSupervisionSnapshot, 'executionPools'>>(
  snapshot: T,
): T {
  const cached = cachedSupervisorDefaults;
  if (!cached || cached.executionPools.state !== 'configured') return snapshot;
  return { ...snapshot, executionPools: cached.executionPools };
}

/**
 * Human-readable reason the pool decision fell through to a session's local
 * mirror instead of the account-level cache, or undefined when the cache
 * itself is genuinely 'configured' (nothing fell back). A caller that already
 * knows it is reporting on a pool decision -- an allowlist gap, a pick miss --
 * should surface this alongside that report: the mirror can look "configured"
 * while badly stale, and that is otherwise invisible to the session owner.
 */
export function describeSupervisorDefaultsSyncGap(): string | undefined {
  if (cachedSupervisorDefaults?.executionPools.state === 'configured') return undefined;
  // A fetch has actually succeeded and confirmed the account has no pool at
  // all -- that is a real, current answer, not a sync problem. Only claim a
  // sync gap when there either has never been a successful fetch, or the
  // most recent attempt failed and the last known-good answer is now stale.
  if (cachedSupervisorDefaults && !fetchFailing) {
    return "no account-level pool configured; using this session's local copy";
  }
  const ageMs = getSupervisorDefaultsCacheAgeMs();
  const age = ageMs === Infinity ? 'never' : `${Math.round(ageMs / 1000)}s ago`;
  return `account pool not synced from server (last successful fetch: ${age}); using this session's local copy`;
}

/** Test-only hook. Resets cache state (memory and disk) between tests. */
export function __resetSupervisorDefaultsCacheForTests(): void {
  stopSupervisorDefaultsCacheRefresh();
  cachedSupervisorDefaults = null;
  cachedNonDeveloperMode = false;
  cachedSupervisorDefaultsMeta = null;
  lastFetchedAt = 0;
  fetchFailing = false;
  ++cacheRequestVersion;
  pendingUpdates = 0;
  lastAppliedRevision = null;
  deferredPushedDefaults = null;
  pushedDefaultsSeq = 0;
  try {
    db?.prepare('DELETE FROM supervisor_defaults_cache').run();
    db?.prepare('DELETE FROM supervisor_user_mode_cache').run();
  } catch {
    // A missing/closed db here is fine; nothing to clear.
  }
}

/** Test-only hook for exercising consumers without making an HTTP request. */
export function __setCachedSupervisorDefaultsForTests(
  defaults: Partial<SupervisorDefaultConfig> | null,
): void {
  cachedSupervisorDefaults = defaults ? normalizeSupervisorDefaultConfig(defaults) : null;
  lastFetchedAt = defaults ? Date.now() : 0;
}

/** Test-only hook for exercising Non-Developer vs Developer mode without HTTP/WS sync. */
export function __setCachedNonDeveloperModeForTests(enabled: boolean): void {
  cachedNonDeveloperMode = enabled;
}

/**
 * Test-only hook: reload the in-memory value from disk, exactly as module
 * load does. Lets tests exercise the cold-start path without re-importing
 * the module (module state would otherwise be a fresh singleton per file
 * anyway, but this makes the restart behavior directly assertable).
 */
export function __reloadSupervisorDefaultsCacheFromDiskForTests(): void {
  cachedSupervisorDefaults = loadCachedSupervisorDefaultsFromDisk();
  cachedNonDeveloperMode = loadCachedNonDeveloperModeFromDisk();
  lastFetchedAt = 0;
}
