import type { Database } from '../db/client.js';
import type { NodeRole } from '../../../shared/remote-exec.js';
import logger from '../util/logger.js';
import { getPodIdentity } from '../util/pod-identity.js';
import type { HostCliControlPolicy } from './host-cli-control.js';
import type { MachineActionAdmission } from './shared-machine-authority.js';

/** PostgreSQL NOTIFY/LISTEN channel carrying machine admission cache invalidations across pods. */
export const MACHINE_ADMISSION_CACHE_NOTIFY_CHANNEL = 'imcodes_machine_admission_cache';

/** Global scope row key in `machine_admission_epochs`. */
export const MACHINE_ADMISSION_DB_GLOBAL_SCOPE = '__global__';

export const DAEMON_AUTH_CACHE_TTL_MS = 5_000;
export const DAEMON_AUTH_CACHE_MAX_ENTRIES = 4_096;
export const DAEMON_AUTH_MAX_IN_FLIGHT = 1_024;

export const TARGET_RESOLUTION_CACHE_TTL_MS = 10_000;
export const TARGET_RESOLUTION_CACHE_MAX_ENTRIES = 4_096;
export const TARGET_RESOLUTION_MAX_IN_FLIGHT = 1_024;

export const HOST_CLI_POLICY_CACHE_TTL_MS = 5_000;
export const HOST_CLI_POLICY_CACHE_MAX_ENTRIES = 2_048;
export const HOST_CLI_POLICY_MAX_IN_FLIGHT = 512;

export const MACHINE_ACTION_ADMISSION_CACHE_TTL_MS = 5_000;
export const MACHINE_ACTION_ADMISSION_CACHE_MAX_ENTRIES = 8_192;
export const MACHINE_ACTION_ADMISSION_MAX_IN_FLIGHT = 1_024;

const MAX_EPOCH_TRACKED_KEYS = 10_000;
const MAX_INVALIDATION_HISTORY = 256;
const PG_NOTIFY_PAYLOAD_LIMIT = 8_000;
const MAX_STALE_LOOKUP_RETRIES = 2;

export type MachineAdmissionSubCacheName = 'daemonAuth' | 'targetResolution' | 'hostCliPolicy' | 'admission';

export class MachineAdmissionCacheOverloadedError extends Error {
  readonly code = 'machine_admission_cache_overloaded' as const;
  readonly cacheName: MachineAdmissionSubCacheName;

  constructor(cacheName: MachineAdmissionSubCacheName) {
    super(`machine admission cache overloaded (${cacheName})`);
    this.name = 'MachineAdmissionCacheOverloadedError';
    this.cacheName = cacheName;
  }
}

export class MachineAdmissionCacheStaleError extends Error {
  readonly code = 'machine_admission_cache_stale' as const;
  readonly cacheName: MachineAdmissionSubCacheName;

  constructor(cacheName: MachineAdmissionSubCacheName) {
    super(`machine admission cache lookup repeatedly invalidated (${cacheName})`);
    this.name = 'MachineAdmissionCacheStaleError';
    this.cacheName = cacheName;
  }
}

export interface MachineAdmissionCacheScope {
  serverId?: string;
  serverIds?: readonly string[];
  userId?: string;
  userIds?: readonly string[];
  teamId?: string;
  teamIds?: readonly string[];
  all?: boolean;
  reason?: string;
}

export interface CacheTags {
  serverIds?: readonly string[];
  userIds?: readonly string[];
  teamIds?: readonly string[];
  serverIdsKnown?: boolean;
  userIdsKnown?: boolean;
  teamIdsKnown?: boolean;
  flushOnTeamChange?: boolean;
}

interface NormalizedScope {
  all: boolean;
  hasAnyFilter: boolean;
  serverIds: Set<string>;
  userIds: Set<string>;
  teamIds: Set<string>;
  hasTeamFilter: boolean;
}

function normalizeScope(scope: MachineAdmissionCacheScope): NormalizedScope {
  const serverIds = new Set<string>();
  const userIds = new Set<string>();
  const teamIds = new Set<string>();
  if (typeof scope.serverId === 'string' && scope.serverId) serverIds.add(scope.serverId);
  if (Array.isArray(scope.serverIds)) {
    for (const id of scope.serverIds) {
      if (typeof id === 'string' && id) serverIds.add(id);
    }
  }
  if (typeof scope.userId === 'string' && scope.userId) userIds.add(scope.userId);
  if (Array.isArray(scope.userIds)) {
    for (const id of scope.userIds) {
      if (typeof id === 'string' && id) userIds.add(id);
    }
  }
  if (typeof scope.teamId === 'string' && scope.teamId) teamIds.add(scope.teamId);
  if (Array.isArray(scope.teamIds)) {
    for (const id of scope.teamIds) {
      if (typeof id === 'string' && id) teamIds.add(id);
    }
  }
  const hasTeamFilter = teamIds.size > 0;
  const hasAnyFilter = serverIds.size > 0 || userIds.size > 0 || hasTeamFilter;
  const all = scope.all === true || !hasAnyFilter;
  return { all, hasAnyFilter, serverIds, userIds, teamIds, hasTeamFilter };
}

function tagsMatchScope(tags: CacheTags | undefined, scope: NormalizedScope): boolean {
  if (scope.all) return true;
  if (!tags) return true;
  if (scope.serverIds.size > 0) {
    if (tags.serverIdsKnown === false) return true;
    if (tags.serverIds) {
      for (const id of tags.serverIds) {
        if (scope.serverIds.has(id)) return true;
      }
    }
  }
  if (scope.userIds.size > 0) {
    if (tags.userIdsKnown === false) return true;
    if (tags.userIds) {
      for (const id of tags.userIds) {
        if (scope.userIds.has(id)) return true;
      }
    }
  }
  if (scope.hasTeamFilter) {
    if (tags.flushOnTeamChange) return true;
    if (tags.teamIdsKnown === false) return true;
    if (tags.teamIds) {
      for (const id of tags.teamIds) {
        if (scope.teamIds.has(id)) return true;
      }
    }
  }
  return false;
}

interface CacheEntry<T> {
  value: T;
  expiresAt: number;
  tags: CacheTags;
  dbEpoch: number | null;
}

interface CacheablePayload<T> {
  value: T;
  expiresAt: number;
  tags: CacheTags;
}

interface InFlightResult<T, R> {
  result: R;
  cacheable: CacheablePayload<T> | null;
  dbEpoch: number | null;
}

interface InFlightEntry<T, R> {
  promise: Promise<InFlightResult<T, R>>;
  invalidated: boolean;
  tags: CacheTags;
  startEpoch: number;
  startGlobalEpoch: number;
}

class BoundedTtlLru<T> {
  private readonly entries = new Map<string, CacheEntry<T>>();
  readonly inFlight = new Map<string, InFlightEntry<T, unknown>>();
  /** Tracks ALL running loaders, including invalidated ones removed from `inFlight` (never released early!). */
  activeInFlightCount = 0;
  maxInFlight: number;
  hits = 0;
  misses = 0;
  coalesced = 0;
  evictions = 0;
  overloaded = 0;
  staleWritebacksDiscarded = 0;

  constructor(private readonly maxEntries: number, maxInFlight: number) {
    this.maxInFlight = maxInFlight;
  }

  get size(): number {
    return this.entries.size;
  }

  get inFlightSize(): number {
    return this.activeInFlightCount;
  }

  get(key: string, now: number): CacheEntry<T> | undefined {
    const entry = this.entries.get(key);
    if (!entry) return undefined;
    if (entry.expiresAt <= now) {
      this.entries.delete(key);
      return undefined;
    }
    // Refresh insertion order for LRU eviction.
    this.entries.delete(key);
    this.entries.set(key, entry);
    return entry;
  }

  set(key: string, value: T, expiresAt: number, tags: CacheTags, dbEpoch: number | null, now: number): void {
    if (!Number.isFinite(expiresAt) || expiresAt <= now) return;
    if (this.entries.has(key)) {
      this.entries.delete(key);
    } else if (this.entries.size >= this.maxEntries) {
      const oldestKey = this.entries.keys().next().value;
      if (oldestKey !== undefined) {
        this.entries.delete(oldestKey);
        this.evictions += 1;
      }
    }
    this.entries.set(key, { value, expiresAt, tags, dbEpoch });
  }

  invalidate(scope: NormalizedScope): void {
    if (scope.all) {
      this.entries.clear();
      for (const rec of this.inFlight.values()) {
        rec.invalidated = true;
      }
      this.inFlight.clear();
      return;
    }
    for (const [key, entry] of this.entries) {
      if (tagsMatchScope(entry.tags, scope)) {
        this.entries.delete(key);
      }
    }
    for (const [key, rec] of this.inFlight) {
      if (tagsMatchScope(rec.tags, scope)) {
        rec.invalidated = true;
        // Remove immediately so callers arriving after invalidation start a fresh lookup.
        this.inFlight.delete(key);
      }
    }
  }

  clear(): void {
    this.entries.clear();
    for (const rec of this.inFlight.values()) {
      rec.invalidated = true;
    }
    this.inFlight.clear();
  }
}

export interface CachedDaemonAuth {
  userId: string;
  nodeRole: NodeRole;
}

export interface CachedHostCliPolicy {
  policy: Extract<HostCliControlPolicy, { enabled: true }>;
  pluginRef: unknown;
  dbEpoch?: number | null;
}

export interface CachedMachineActionAdmission {
  admission: Extract<MachineActionAdmission, { ok: true }>;
  pluginRef: unknown;
  expiresAt: number;
  authExpiresAt?: number;
}

interface InvalidationHistoryEntry {
  epoch: number;
  scope: NormalizedScope;
}

interface MachineAdmissionCacheState {
  epoch: number;
  globalEpoch: number;
  invalidations: number;
  listenerSyncRequired: boolean;
  listenerSyncHealthy: boolean;
  serverEpochs: Map<string, number>;
  userEpochs: Map<string, number>;
  invalidationHistory: InvalidationHistoryEntry[];
  oldestHistoryEpoch: number;
  daemonAuth: BoundedTtlLru<CachedDaemonAuth>;
  targetResolution: BoundedTtlLru<string>;
  hostCliPolicy: BoundedTtlLru<CachedHostCliPolicy>;
  admission: BoundedTtlLru<CachedMachineActionAdmission>;
}

function createState(): MachineAdmissionCacheState {
  return {
    epoch: 0,
    globalEpoch: 0,
    invalidations: 0,
    listenerSyncRequired: false,
    listenerSyncHealthy: true,
    serverEpochs: new Map(),
    userEpochs: new Map(),
    invalidationHistory: [],
    oldestHistoryEpoch: 0,
    daemonAuth: new BoundedTtlLru<CachedDaemonAuth>(DAEMON_AUTH_CACHE_MAX_ENTRIES, DAEMON_AUTH_MAX_IN_FLIGHT),
    targetResolution: new BoundedTtlLru<string>(TARGET_RESOLUTION_CACHE_MAX_ENTRIES, TARGET_RESOLUTION_MAX_IN_FLIGHT),
    hostCliPolicy: new BoundedTtlLru<CachedHostCliPolicy>(HOST_CLI_POLICY_CACHE_MAX_ENTRIES, HOST_CLI_POLICY_MAX_IN_FLIGHT),
    admission: new BoundedTtlLru<CachedMachineActionAdmission>(MACHINE_ACTION_ADMISSION_CACHE_MAX_ENTRIES, MACHINE_ACTION_ADMISSION_MAX_IN_FLIGHT),
  };
}

const cacheByDb = new WeakMap<object, MachineAdmissionCacheState>();
const admissionExpiryByObject = new WeakMap<object, number>();
const admissionAuthExpiryByObject = new WeakMap<object, number>();
const admissionDbEpochByObject = new WeakMap<object, number | null>();
const authEpochByObject = new WeakMap<object, MachineAdmissionEpochSnapshot>();
const authDbEpochByObject = new WeakMap<object, number | null>();
const targetDbEpochByValue = new WeakMap<object, number | null>();

function getState(db: Database | null | undefined): MachineAdmissionCacheState | null {
  if (!db || typeof db !== 'object') return null;
  let state = cacheByDb.get(db);
  if (!state) {
    state = createState();
    cacheByDb.set(db, state);
  }
  return state;
}

function getExistingState(db: Database | null | undefined): MachineAdmissionCacheState | null {
  if (!db || typeof db !== 'object') return null;
  return cacheByDb.get(db) ?? null;
}

function isCacheSyncHealthy(state: MachineAdmissionCacheState): boolean {
  return !state.listenerSyncRequired || state.listenerSyncHealthy;
}

/**
 * Toggle whether this `db`'s PG LISTEN / ClusterPubSubBus sync channel is healthy.
 * When `required = true` and `healthy = false` (disconnected/reconnecting), ALL positive
 * cache reads and writes are bypassed fail-closed until listener reconnects and flushes.
 */
export function setMachineAdmissionCacheListenerHealth(
  db: Database | null | undefined,
  options: { required: boolean; healthy: boolean },
): void {
  const state = getState(db);
  if (!state) return;
  state.listenerSyncRequired = options.required;
  state.listenerSyncHealthy = options.healthy;
  if (!options.healthy) {
    // Drop everything while sync is degraded so no stale entry survives into or past disconnect.
    invalidateMachineAdmissionCache(db, { all: true, reason: 'listener_unhealthy' });
  }
}

export function isMachineAdmissionCacheSyncHealthy(db: Database | null | undefined): boolean {
  const state = getExistingState(db);
  return state ? isCacheSyncHealthy(state) : true;
}

function bumpEpochMap(state: MachineAdmissionCacheState, map: Map<string, number>, id: string): void {
  if (!id) return;
  if (!map.has(id) && map.size >= MAX_EPOCH_TRACKED_KEYS) {
    // Bounded memory: clearing per-key epochs requires bumping globalEpoch so no in-flight snapshot can appear falsely fresh.
    state.globalEpoch = state.epoch;
    map.clear();
    return;
  }
  map.set(id, state.epoch);
}

function recordInvalidationHistory(state: MachineAdmissionCacheState, scope: NormalizedScope): void {
  state.invalidationHistory.push({ epoch: state.epoch, scope });
  if (state.invalidationHistory.length > MAX_INVALIDATION_HISTORY) {
    const dropped = state.invalidationHistory.shift();
    if (dropped) state.oldestHistoryEpoch = Math.max(state.oldestHistoryEpoch, dropped.epoch);
  }
}

function hasInvalidationMatchingTags(
  state: MachineAdmissionCacheState,
  startEpoch: number,
  startGlobalEpoch: number,
  tags: CacheTags | undefined,
): boolean {
  if (state.epoch === startEpoch) return false;
  if (state.globalEpoch !== startGlobalEpoch) return true;
  if (startEpoch < state.oldestHistoryEpoch) return true;
  for (let i = state.invalidationHistory.length - 1; i >= 0; i -= 1) {
    const entry = state.invalidationHistory[i]!;
    if (entry.epoch <= startEpoch) break;
    if (tagsMatchScope(tags, entry.scope)) return true;
  }
  return false;
}

/** Record the cache-freshness upper-bound timestamp (ms) of an allowed admission object. */
export function recordAdmissionExpiry(admission: object, expiresAt: number): void {
  if (!admission || typeof admission !== 'object' || !Number.isFinite(expiresAt)) return;
  admissionExpiryByObject.set(admission, expiresAt);
}

export function getAdmissionExpiry(admission: object | null | undefined): number | undefined {
  if (!admission || typeof admission !== 'object') return undefined;
  return admissionExpiryByObject.get(admission);
}

/**
 * Record the real authorization expiry timestamp (ms) from source/target shares or participant grant.
 * Absent (`undefined`) for permanent owner/group authority so a slow DB call past the 5s cache TTL
 * NEVER falsely denies a permanent authorization.
 */
export function recordAdmissionAuthExpiry(admission: object, authExpiresAt: number): void {
  if (!admission || typeof admission !== 'object' || !Number.isFinite(authExpiresAt)) return;
  admissionAuthExpiryByObject.set(admission, authExpiresAt);
}

export function getAdmissionAuthExpiry(admission: object | null | undefined): number | undefined {
  if (!admission || typeof admission !== 'object') return undefined;
  return admissionAuthExpiryByObject.get(admission);
}

export function recordAdmissionDbEpoch(admission: object, dbEpoch: number | null): void {
  if (!admission || typeof admission !== 'object') return;
  admissionDbEpochByObject.set(admission, dbEpoch);
}

export function getAdmissionDbEpoch(admission: object | null | undefined): number | null | undefined {
  if (!admission || typeof admission !== 'object') return undefined;
  return admissionDbEpochByObject.get(admission);
}

export function recordAuthEpochSnapshot(auth: object, snapshot: MachineAdmissionEpochSnapshot): void {
  if (!auth || typeof auth !== 'object') return;
  authEpochByObject.set(auth, snapshot);
}

export function getAuthEpochSnapshot(auth: object | null | undefined): MachineAdmissionEpochSnapshot | undefined {
  if (!auth || typeof auth !== 'object') return undefined;
  return authEpochByObject.get(auth);
}

export function recordAuthDbEpoch(auth: object, dbEpoch: number | null): void {
  if (!auth || typeof auth !== 'object') return;
  authDbEpochByObject.set(auth, dbEpoch);
}

export function getAuthDbEpoch(auth: object | null | undefined): number | null | undefined {
  if (!auth || typeof auth !== 'object') return undefined;
  return authDbEpochByObject.get(auth);
}

/** Helper to attach/read DB epoch for target resolution keyed by request context object (optional). */
export function recordTargetDbEpoch(holder: object, dbEpoch: number | null): void {
  if (!holder || typeof holder !== 'object') return;
  targetDbEpochByValue.set(holder, dbEpoch);
}

export function getTargetDbEpoch(holder: object | null | undefined): number | null | undefined {
  if (!holder || typeof holder !== 'object') return undefined;
  return targetDbEpochByValue.get(holder);
}

export interface MachineAdmissionEpochSnapshot {
  epoch: number;
  globalEpoch: number;
  sourceEpoch: number;
  targetEpoch: number;
  userEpoch: number;
  targetOwnerEpoch: number;
}

export function getMachineAdmissionCacheEpoch(db: Database | null | undefined): number {
  return getExistingState(db)?.epoch ?? 0;
}

export function captureMachineAdmissionEpoch(
  db: Database | null | undefined,
  ids: {
    sourceServerId: string;
    targetServerId: string;
    userId: string;
    targetOwnerUserId?: string;
  },
): MachineAdmissionEpochSnapshot {
  const state = getState(db);
  if (!state) {
    return { epoch: 0, globalEpoch: 0, sourceEpoch: 0, targetEpoch: 0, userEpoch: 0, targetOwnerEpoch: 0 };
  }
  return {
    epoch: state.epoch,
    globalEpoch: state.globalEpoch,
    sourceEpoch: state.serverEpochs.get(ids.sourceServerId) ?? 0,
    targetEpoch: state.serverEpochs.get(ids.targetServerId) ?? 0,
    userEpoch: state.userEpochs.get(ids.userId) ?? 0,
    targetOwnerEpoch: ids.targetOwnerUserId ? (state.userEpochs.get(ids.targetOwnerUserId) ?? 0) : 0,
  };
}

/**
 * Check whether any local invalidation epoch matching `ids` changed since `snapshot`,
 * IGNORING `listenerSyncHealthy`. Used strictly by authoritative cache-bypassing fallback paths
 * so a LISTEN outage disables positive caching without falsely blocking valid DB-verified requests.
 */
export function didMachineAdmissionEpochChangeSince(
  db: Database | null | undefined,
  snapshot: MachineAdmissionEpochSnapshot | null | undefined,
  ids: {
    sourceServerId: string;
    targetServerId: string;
    userId: string;
    targetOwnerUserId?: string;
    delegatedActorUserId?: string;
  },
): boolean {
  const state = getExistingState(db);
  if (!state || !snapshot) return true;
  if (ids.delegatedActorUserId) {
    return state.epoch !== snapshot.epoch;
  }
  if (state.globalEpoch !== snapshot.globalEpoch) return true;
  if ((state.serverEpochs.get(ids.sourceServerId) ?? 0) !== snapshot.sourceEpoch) return true;
  if ((state.serverEpochs.get(ids.targetServerId) ?? 0) !== snapshot.targetEpoch) return true;
  if ((state.userEpochs.get(ids.userId) ?? 0) !== snapshot.userEpoch) return true;
  if (ids.targetOwnerUserId) {
    if ((state.userEpochs.get(ids.targetOwnerUserId) ?? 0) !== snapshot.targetOwnerEpoch) return true;
  } else if (state.epoch !== snapshot.epoch && snapshot.targetOwnerEpoch === 0) {
    return true;
  }
  return false;
}

export function isMachineAdmissionSnapshotFresh(
  db: Database | null | undefined,
  snapshot: MachineAdmissionEpochSnapshot | null | undefined,
  ids: {
    sourceServerId: string;
    targetServerId: string;
    userId: string;
    targetOwnerUserId?: string;
    delegatedActorUserId?: string;
  },
): boolean {
  const state = getExistingState(db);
  if (!state || !snapshot) return false;
  if (!isCacheSyncHealthy(state)) return false;
  return !didMachineAdmissionEpochChangeSince(db, snapshot, ids);
}

/** Check whether any invalidation matching `tags` occurred since `(startEpoch, startGlobalEpoch)`. */
export function hasMachineAdmissionInvalidationSince(
  db: Database | null | undefined,
  startEpoch: number,
  startGlobalEpoch: number,
  tags: CacheTags,
): boolean {
  const state = getExistingState(db);
  if (!state) return false;
  return hasInvalidationMatchingTags(state, startEpoch, startGlobalEpoch, tags);
}

export function isAuthEpochSnapshotFresh(
  db: Database | null | undefined,
  snapshot: MachineAdmissionEpochSnapshot | null | undefined,
  ids: { sourceServerId: string; userId: string },
): boolean {
  const state = getExistingState(db);
  if (!state || !snapshot) return false;
  if (!isCacheSyncHealthy(state)) return false;
  if (state.globalEpoch !== snapshot.globalEpoch) return false;
  if ((state.serverEpochs.get(ids.sourceServerId) ?? 0) !== snapshot.sourceEpoch) return false;
  if ((state.userEpochs.get(ids.userId) ?? 0) !== snapshot.userEpoch) return false;
  return true;
}

function isMissingEpochTableError(err: unknown): boolean {
  if (!err || typeof err !== 'object') return false;
  const code = (err as { code?: unknown }).code;
  if (code === '42P01') return true;
  const msg = (err as { message?: unknown }).message;
  return typeof msg === 'string' && /relation ["']?machine_admission_epochs["']? does not exist/i.test(msg);
}

function parseEpochValue(raw: unknown): number | null {
  if (typeof raw === 'number') return Number.isFinite(raw) ? raw : null;
  if (typeof raw === 'string' && raw.trim().length > 0) {
    const parsed = Number(raw);
    return Number.isFinite(parsed) ? parsed : null;
  }
  return null;
}

export function scopeKeysForInvalidation(scope: MachineAdmissionCacheScope): string[] {
  const normalized = normalizeScope(scope);
  const keys = new Set<string>();
  const globalAccountChange = scope.reason === 'account_disabled'
    || scope.reason === 'account_deleted'
    || scope.reason === 'account_status';
  if (normalized.all || normalized.hasTeamFilter || globalAccountChange) {
    keys.add(MACHINE_ADMISSION_DB_GLOBAL_SCOPE);
  }
  for (const id of normalized.serverIds) keys.add(`server:${id}`);
  for (const id of normalized.userIds) keys.add(`user:${id}`);
  if (keys.size === 0) keys.add(MACHINE_ADMISSION_DB_GLOBAL_SCOPE);
  return [...keys];
}

export function scopeKeysForAdmissionCheck(ids: {
  sourceServerId?: string;
  targetServerId?: string;
  userId?: string;
  targetOwnerUserId?: string;
  delegatedActorUserId?: string;
}): string[] {
  const keys = new Set<string>([MACHINE_ADMISSION_DB_GLOBAL_SCOPE]);
  if (ids.sourceServerId) keys.add(`server:${ids.sourceServerId}`);
  if (ids.targetServerId) keys.add(`server:${ids.targetServerId}`);
  if (ids.userId) keys.add(`user:${ids.userId}`);
  if (ids.targetOwnerUserId) keys.add(`user:${ids.targetOwnerUserId}`);
  if (ids.delegatedActorUserId) keys.add(`user:${ids.delegatedActorUserId}`);
  return [...keys];
}

/**
 * Read current monotonic DB epoch sum across the given scope keys.
 * Using `SUM(epoch)` (not `MAX(epoch)`) guarantees that incrementing ANY key in the set strictly increases
 * the returned value even when another key (such as `__global__`) already holds a much larger epoch,
 * without introducing PostgreSQL sequence commit-order races.
 * Returns `null` only when DB has no `queryOne` or the epoch table does not exist (mock/pre-migration).
 * Returns `undefined` on transient DB error so callers know NOT to cache the read as trusted.
 */
export async function readDbAdmissionEpoch(
  db: Database | null | undefined,
  scopeKeys: readonly string[],
): Promise<number | null | undefined> {
  if (!db || typeof (db as { queryOne?: unknown }).queryOne !== 'function') return null;
  try {
    const row = await db.queryOne<{ epoch?: number | string | null }>(
      `SELECT COALESCE(SUM(epoch), 0)::bigint AS epoch
         FROM machine_admission_epochs
        WHERE scope_key = ANY($1::text[])`,
      [scopeKeys.length > 0 ? [...scopeKeys] : [MACHINE_ADMISSION_DB_GLOBAL_SCOPE]],
    );
    if (!row || row.epoch === undefined) return null;
    return parseEpochValue(row.epoch);
  } catch (err) {
    if (isMissingEpochTableError(err)) {
      // Never stickily remember table absence: self-heal once migration completes and refuse to trust positive cache meanwhile.
      logger.warn({ scopeKeys }, 'machine_admission_epochs table missing; bypassing positive cache until migrated');
      return undefined;
    }
    logger.warn({ err, scopeKeys }, 'Failed to read machine admission DB epoch; bypassing positive cache');
    return undefined;
  }
}

function buildNotifyPayload(scope: MachineAdmissionCacheScope, originPodId: string): string {
  const base: Record<string, unknown> = {
    originPodId,
    ts: Date.now(),
    ...scope,
  };
  const encoded = JSON.stringify(base);
  if (Buffer.byteLength(encoded, 'utf8') < PG_NOTIFY_PAYLOAD_LIMIT) {
    return encoded;
  }
  return JSON.stringify({
    originPodId,
    ts: Date.now(),
    all: true,
    ...(scope.reason ? { reason: scope.reason } : {}),
  });
}

/**
 * Atomically bump `machine_admission_epochs` and emit `pg_notify` inside the SAME DB statement/transaction.
 * Completely independent of whether this pod's `LISTEN` socket is currently connected.
 */
export async function bumpDbAdmissionEpochAndNotify(
  dbOrTx: Pick<Database, 'queryOne'> | null | undefined,
  scope: MachineAdmissionCacheScope,
  options?: { originPodId?: string },
): Promise<number | null> {
  if (!dbOrTx || typeof dbOrTx.queryOne !== 'function') return null;
  const normalized = normalizeScope(scope);
  const scopeKeys = [...new Set(scopeKeysForInvalidation(scope))].sort();
  const payload = buildNotifyPayload(
    normalized.all ? { all: true, ...(scope.reason ? { reason: scope.reason } : {}) } : scope,
    options?.originPodId ?? getPodIdentity(),
  );
  // If payload fell back to `{ all: true }`, also ensure `__global__` is bumped.
  if (payload.includes('"all":true') && !scopeKeys.includes(MACHINE_ADMISSION_DB_GLOBAL_SCOPE)) {
    scopeKeys.unshift(MACHINE_ADMISSION_DB_GLOBAL_SCOPE);
  }
  try {
    const row = await dbOrTx.queryOne<{ max_epoch?: number | string | null }>(
      `WITH bumped AS (
         INSERT INTO machine_admission_epochs (scope_key, epoch, updated_at)
         SELECT k, 1, $2
           FROM UNNEST($1::text[]) AS k
         ON CONFLICT (scope_key) DO UPDATE
           SET epoch = machine_admission_epochs.epoch + 1,
               updated_at = EXCLUDED.updated_at
         RETURNING epoch
       )
       SELECT pg_notify($3, $4), (SELECT COALESCE(MAX(epoch), 0) FROM bumped) AS max_epoch`,
      [scopeKeys, Date.now(), MACHINE_ADMISSION_CACHE_NOTIFY_CHANNEL, payload],
    );
    return row ? parseEpochValue(row.max_epoch) : null;
  } catch (err) {
    if (!isMissingEpochTableError(err)) {
      logger.warn({ err, scopeKeys, reason: scope.reason }, 'Failed to bump machine admission DB epoch and emit pg_notify');
    }
    return null;
  }
}

function getSubCache<T>(
  state: MachineAdmissionCacheState,
  name: MachineAdmissionSubCacheName,
): BoundedTtlLru<T> {
  return state[name] as unknown as BoundedTtlLru<T>;
}

export interface SubCacheLookupResult<R> {
  result: R;
  hit: boolean;
  coalesced: boolean;
  cacheExpiresAt?: number;
  dbEpoch: number | null;
}

export async function withSubCacheLookup<T, R = T>(
  db: Database | null | undefined,
  cacheName: MachineAdmissionSubCacheName,
  key: string,
  now: number,
  tags: CacheTags,
  loader: () => Promise<R>,
  options: {
    dbEpochScopeKeys?: readonly string[];
    knownDbEpoch?: number | null;
    isValidHit?: (value: T, dbEpoch: number | null) => boolean;
    toCache?: (result: R) => { value: T; expiresAt: number; tags?: CacheTags } | null;
    fromCache: (value: T) => R;
    bypass?: boolean;
  },
): Promise<SubCacheLookupResult<R>> {
  const state = getState(db);
  if (!state) {
    return { result: await loader(), hit: false, coalesced: false, dbEpoch: null };
  }
  const cache = getSubCache<T>(state, cacheName);

  // Fail closed when bypassed OR when listener sync is degraded/disconnected:
  // never read/write positive cache and skip wasted epoch reads.
  if (options.bypass || !isCacheSyncHealthy(state)) {
    cache.misses += 1;
    const result = await loader();
    return {
      result,
      hit: false,
      coalesced: false,
      dbEpoch: options.knownDbEpoch ?? null,
    };
  }

  for (let attempt = 0; attempt <= MAX_STALE_LOOKUP_RETRIES; attempt += 1) {
    const cached = cache.get(key, now);
    if (cached !== undefined && (!options.isValidHit || options.isValidHit(cached.value, cached.dbEpoch))) {
      cache.hits += 1;
      return {
        result: options.fromCache(cached.value),
        hit: true,
        coalesced: false,
        cacheExpiresAt: cached.expiresAt,
        dbEpoch: cached.dbEpoch,
      };
    }

    const existing = cache.inFlight.get(key) as InFlightEntry<T, R> | undefined;
    if (existing && !existing.invalidated) {
      cache.coalesced += 1;
      const shared = await existing.promise;
      const finalTags = shared.cacheable?.tags ?? tags;
      const staleByEpoch = existing.invalidated
        || hasInvalidationMatchingTags(state, existing.startEpoch, existing.startGlobalEpoch, finalTags);
      const staleByExpiry = shared.cacheable !== null && shared.cacheable.expiresAt <= now;
      const invalidByHitCheck = shared.cacheable !== null && options.isValidHit && !options.isValidHit(shared.cacheable.value, shared.dbEpoch);
      if (!staleByEpoch && !staleByExpiry && !invalidByHitCheck) {
        return {
          result: shared.cacheable ? options.fromCache(shared.cacheable.value) : shared.result,
          hit: false,
          coalesced: true,
          ...(shared.cacheable ? { cacheExpiresAt: shared.cacheable.expiresAt } : {}),
          dbEpoch: shared.dbEpoch,
        };
      }
      // Invalidated or expired before this follower received it — retry fresh (bounded).
      if (attempt < MAX_STALE_LOOKUP_RETRIES) continue;
      throw new MachineAdmissionCacheStaleError(cacheName);
    }

    // Enforce bounded active in-flight unique loaders BEFORE starting a new loader.
    // Invalidating an in-flight entry removes it from `inFlight` (preventing coalescing)
    // WITHOUT decrementing `activeInFlightCount` until its loader actually settles in `finally`.
    if (cache.activeInFlightCount >= cache.maxInFlight) {
      cache.overloaded += 1;
      throw new MachineAdmissionCacheOverloadedError(cacheName);
    }

    cache.misses += 1;
    cache.activeInFlightCount += 1;
    const startEpoch = state.epoch;
    const startGlobalEpoch = state.globalEpoch;
    const entry: InFlightEntry<T, R> = {
      promise: undefined as unknown as Promise<InFlightResult<T, R>>,
      invalidated: false,
      tags,
      startEpoch,
      startGlobalEpoch,
    };
    const promise = (async (): Promise<InFlightResult<T, R>> => {
      try {
        // Read DB epoch BEFORE reading permission rows so any concurrent commit produces DB epoch > cachedDbEpoch.
        const dbEpochBefore = options.knownDbEpoch !== undefined
          ? options.knownDbEpoch
          : (options.dbEpochScopeKeys
              ? await readDbAdmissionEpoch(db, options.dbEpochScopeKeys)
              : null);
        const result = await loader();
        const rawCacheable = options.toCache ? options.toCache(result) : null;
        const cacheable: CacheablePayload<T> | null = rawCacheable
          ? {
              value: rawCacheable.value,
              expiresAt: rawCacheable.expiresAt,
              tags: rawCacheable.tags ?? tags,
            }
          : null;
        const dbEpoch = dbEpochBefore === undefined ? null : dbEpochBefore;
        if (cacheable) {
          const invalidatedFinal = entry.invalidated
            || !isCacheSyncHealthy(state)
            || dbEpochBefore === undefined
            || hasInvalidationMatchingTags(state, startEpoch, startGlobalEpoch, cacheable.tags);
          if (invalidatedFinal) {
            entry.invalidated = true;
            cache.staleWritebacksDiscarded += 1;
          } else {
            cache.set(key, cacheable.value, cacheable.expiresAt, cacheable.tags, dbEpoch, now);
          }
        } else if (hasInvalidationMatchingTags(state, startEpoch, startGlobalEpoch, tags)) {
          entry.invalidated = true;
        }
        return { result, cacheable, dbEpoch };
      } finally {
        cache.activeInFlightCount = Math.max(0, cache.activeInFlightCount - 1);
        if (cache.inFlight.get(key) === (entry as unknown as InFlightEntry<T, unknown>)) {
          cache.inFlight.delete(key);
        }
      }
    })();
    entry.promise = promise;
    cache.inFlight.set(key, entry as unknown as InFlightEntry<T, unknown>);

    const resolved = await promise;
    const finalTags = resolved.cacheable?.tags ?? tags;
    const invalidatedAfter = entry.invalidated
      || hasInvalidationMatchingTags(state, startEpoch, startGlobalEpoch, finalTags);
    if (invalidatedAfter) {
      if (attempt < MAX_STALE_LOOKUP_RETRIES) continue;
      throw new MachineAdmissionCacheStaleError(cacheName);
    }
    return {
      result: resolved.result,
      hit: false,
      coalesced: false,
      ...(resolved.cacheable ? { cacheExpiresAt: resolved.cacheable.expiresAt } : {}),
      dbEpoch: resolved.dbEpoch,
    };
  }

  throw new MachineAdmissionCacheStaleError(cacheName);
}

/** Synchronously return the latest local invalidation epoch covering `serverId` (0 when untracked). */
export function getMachineAdmissionServerCacheEpoch(
  db: Database | null | undefined,
  serverId: string,
): number {
  const state = getState(db);
  if (!state) return 0;
  return Math.max(state.globalEpoch, state.serverEpochs.get(serverId) ?? 0);
}

/** Synchronously invalidate local cache entries, record history, and bump epochs for `db`. */
export function invalidateMachineAdmissionCache(
  db: Database | null | undefined,
  scope: MachineAdmissionCacheScope,
): void {
  const state = getState(db);
  if (!state) return;
  const normalized = normalizeScope(scope);
  state.epoch += 1;
  state.invalidations += 1;
  if (normalized.all || normalized.hasTeamFilter) {
    state.globalEpoch = state.epoch;
  }
  if (!normalized.all) {
    for (const id of normalized.serverIds) {
      bumpEpochMap(state, state.serverEpochs, id);
    }
    for (const id of normalized.userIds) {
      bumpEpochMap(state, state.userEpochs, id);
    }
  }
  recordInvalidationHistory(state, normalized);
  state.daemonAuth.invalidate(normalized);
  state.targetResolution.invalidate(normalized);
  state.hostCliPolicy.invalidate(normalized);
  state.admission.invalidate(normalized);
}

type MachineAdmissionCacheNotifier = (db: Database, scope: MachineAdmissionCacheScope) => Promise<unknown> | unknown;

let registeredNotifier: MachineAdmissionCacheNotifier | null = null;

/** Registered by `DaemonPodRebalancer` to publish cross-pod cluster-bus / PG NOTIFY invalidations without circular imports. */
export function setMachineAdmissionCacheNotifier(fn: MachineAdmissionCacheNotifier | null): void {
  registeredNotifier = fn;
}

/**
 * Invalidate local cache synchronously FIRST (before ANY await), then independently bump DB epoch + PG NOTIFY
 * and notify registered cluster-bus notifier (best-effort, independent of listener state).
 * Always call as the very first line after the authoritative DB mutation commits.
 */
export function invalidateMachineAdmissionCacheAndNotify(
  db: Database | null | undefined,
  scope: MachineAdmissionCacheScope,
  options?: { skipDbEpochBump?: boolean },
): Promise<void> {
  // Synchronous local invalidation executes immediately with zero awaited I/O ahead of it.
  invalidateMachineAdmissionCache(db, scope);
  if (!db) return Promise.resolve();
  const tasks: Array<Promise<unknown>> = [];
  if (!options?.skipDbEpochBump) {
    tasks.push(bumpDbAdmissionEpochAndNotify(db, scope).catch(() => null));
  }
  if (registeredNotifier) {
    try {
      tasks.push(Promise.resolve(registeredNotifier(db, scope)).catch(() => undefined));
    } catch {
      // Ignore sync throw; DB epoch + reconnect flush remain authoritative.
    }
  }
  if (tasks.length === 0) return Promise.resolve();
  return Promise.all(tasks).then(() => undefined);
}

function readStringArray(value: unknown): string[] | undefined {
  if (!Array.isArray(value)) return undefined;
  const out: string[] = [];
  for (const item of value) {
    if (typeof item === 'string' && item.length > 0) out.push(item);
  }
  return out.length > 0 ? out : undefined;
}

/**
 * Process one cross-pod NOTIFY payload on a receiving pod.
 * Own-origin notifications are skipped; malformed or empty payloads flush all entries fail-closed.
 */
export function handleMachineAdmissionCacheNotifyPayload(
  db: Database | null | undefined,
  raw: string | undefined,
  localPodId: string,
): boolean {
  if (typeof raw !== 'string' || raw.trim().length === 0) {
    invalidateMachineAdmissionCache(db, { all: true, reason: 'malformed_notify' });
    return true;
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    invalidateMachineAdmissionCache(db, { all: true, reason: 'malformed_notify' });
    return true;
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    invalidateMachineAdmissionCache(db, { all: true, reason: 'malformed_notify' });
    return true;
  }
  const obj = parsed as Record<string, unknown>;
  if (typeof obj.originPodId === 'string' && obj.originPodId === localPodId) {
    return false;
  }
  const scope: MachineAdmissionCacheScope = {};
  if (typeof obj.serverId === 'string' && obj.serverId.length > 0) scope.serverId = obj.serverId;
  const serverIds = readStringArray(obj.serverIds);
  if (serverIds) scope.serverIds = serverIds;
  if (typeof obj.userId === 'string' && obj.userId.length > 0) scope.userId = obj.userId;
  const userIds = readStringArray(obj.userIds);
  if (userIds) scope.userIds = userIds;
  if (typeof obj.teamId === 'string' && obj.teamId.length > 0) scope.teamId = obj.teamId;
  const teamIds = readStringArray(obj.teamIds);
  if (teamIds) scope.teamIds = teamIds;
  if (obj.all === true) scope.all = true;
  if (typeof obj.reason === 'string' && obj.reason.length > 0) scope.reason = obj.reason;

  const hasScope = Boolean(
    scope.all || scope.serverId || scope.serverIds || scope.userId || scope.userIds || scope.teamId || scope.teamIds,
  );
  if (!hasScope) {
    invalidateMachineAdmissionCache(db, { all: true, reason: scope.reason ?? 'malformed_notify' });
    return true;
  }
  invalidateMachineAdmissionCache(db, scope);
  return true;
}

export function setSubCacheMaxInFlightForTests(
  db: Database | null | undefined,
  cacheName: MachineAdmissionSubCacheName,
  maxInFlight: number,
): void {
  const state = getState(db);
  if (!state) return;
  getSubCache(state, cacheName).maxInFlight = maxInFlight;
}

export function getMachineAdmissionCacheStats(db: Database | null | undefined) {
  const state = getExistingState(db);
  if (!state) {
    return {
      epoch: 0,
      globalEpoch: 0,
      invalidations: 0,
      listenerSyncRequired: false,
      listenerSyncHealthy: true,
      daemonAuth: { size: 0, inFlight: 0, hits: 0, misses: 0, coalesced: 0, evictions: 0, overloaded: 0, staleWritebacksDiscarded: 0 },
      targetResolution: { size: 0, inFlight: 0, hits: 0, misses: 0, coalesced: 0, evictions: 0, overloaded: 0, staleWritebacksDiscarded: 0 },
      hostCliPolicy: { size: 0, inFlight: 0, hits: 0, misses: 0, coalesced: 0, evictions: 0, overloaded: 0, staleWritebacksDiscarded: 0 },
      admission: { size: 0, inFlight: 0, hits: 0, misses: 0, coalesced: 0, evictions: 0, overloaded: 0, staleWritebacksDiscarded: 0 },
    };
  }
  const snap = (lru: BoundedTtlLru<unknown>) => ({
    size: lru.size,
    inFlight: lru.inFlightSize,
    hits: lru.hits,
    misses: lru.misses,
    coalesced: lru.coalesced,
    evictions: lru.evictions,
    overloaded: lru.overloaded,
    staleWritebacksDiscarded: lru.staleWritebacksDiscarded,
  });
  return {
    epoch: state.epoch,
    globalEpoch: state.globalEpoch,
    invalidations: state.invalidations,
    listenerSyncRequired: state.listenerSyncRequired,
    listenerSyncHealthy: state.listenerSyncHealthy,
    daemonAuth: snap(state.daemonAuth),
    targetResolution: snap(state.targetResolution),
    hostCliPolicy: snap(state.hostCliPolicy),
    admission: snap(state.admission),
  };
}

export function clearMachineAdmissionCacheForTests(db: Database | null | undefined): void {
  const state = getExistingState(db);
  if (!state) return;
  state.epoch += 1;
  state.globalEpoch = state.epoch;
  state.listenerSyncRequired = false;
  state.listenerSyncHealthy = true;
  state.serverEpochs.clear();
  state.userEpochs.clear();
  state.invalidationHistory.length = 0;
  state.oldestHistoryEpoch = state.epoch;
  state.daemonAuth.clear();
  state.targetResolution.clear();
  state.hostCliPolicy.clear();
  state.admission.clear();
}
