import type { Database } from '../db/client.js';
import type { NodeRole } from '../../../shared/remote-exec.js';
import type { HostCliControlPolicy } from './host-cli-control.js';
import type { MachineActionAdmission } from './shared-machine-authority.js';

/** PostgreSQL NOTIFY/LISTEN channel carrying machine admission cache invalidations across pods. */
export const MACHINE_ADMISSION_CACHE_NOTIFY_CHANNEL = 'imcodes_machine_admission_cache';

export const DAEMON_AUTH_CACHE_TTL_MS = 5_000;
export const DAEMON_AUTH_CACHE_MAX_ENTRIES = 4_096;

export const TARGET_RESOLUTION_CACHE_TTL_MS = 10_000;
export const TARGET_RESOLUTION_CACHE_MAX_ENTRIES = 4_096;

export const HOST_CLI_POLICY_CACHE_TTL_MS = 5_000;
export const HOST_CLI_POLICY_CACHE_MAX_ENTRIES = 2_048;

export const MACHINE_ACTION_ADMISSION_CACHE_TTL_MS = 5_000;
export const MACHINE_ACTION_ADMISSION_CACHE_MAX_ENTRIES = 8_192;

const MAX_EPOCH_TRACKED_KEYS = 10_000;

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
  if (scope.serverIds.size > 0 && tags.serverIds) {
    for (const id of tags.serverIds) {
      if (scope.serverIds.has(id)) return true;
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
}

interface InFlightEntry<T> {
  promise: Promise<T>;
  invalidated: boolean;
  tags: CacheTags;
}

class BoundedTtlLru<T> {
  private readonly entries = new Map<string, CacheEntry<T>>();
  readonly inFlight = new Map<string, InFlightEntry<T>>();
  hits = 0;
  misses = 0;
  coalesced = 0;
  evictions = 0;
  staleWritebacksDiscarded = 0;

  constructor(private readonly maxEntries: number) {}

  get size(): number {
    return this.entries.size;
  }

  get inFlightSize(): number {
    return this.inFlight.size;
  }

  get(key: string, now: number): T | undefined {
    const entry = this.entries.get(key);
    if (!entry) return undefined;
    if (entry.expiresAt <= now) {
      this.entries.delete(key);
      return undefined;
    }
    // Refresh insertion order for LRU eviction.
    this.entries.delete(key);
    this.entries.set(key, entry);
    return entry.value;
  }

  set(key: string, value: T, expiresAt: number, tags: CacheTags, now: number): void {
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
    this.entries.set(key, { value, expiresAt, tags });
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
}

export interface CachedMachineActionAdmission {
  admission: Extract<MachineActionAdmission, { ok: true }>;
  pluginRef: unknown;
  expiresAt: number;
}

interface MachineAdmissionCacheState {
  epoch: number;
  globalEpoch: number;
  invalidations: number;
  serverEpochs: Map<string, number>;
  userEpochs: Map<string, number>;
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
    serverEpochs: new Map(),
    userEpochs: new Map(),
    daemonAuth: new BoundedTtlLru<CachedDaemonAuth>(DAEMON_AUTH_CACHE_MAX_ENTRIES),
    targetResolution: new BoundedTtlLru<string>(TARGET_RESOLUTION_CACHE_MAX_ENTRIES),
    hostCliPolicy: new BoundedTtlLru<CachedHostCliPolicy>(HOST_CLI_POLICY_CACHE_MAX_ENTRIES),
    admission: new BoundedTtlLru<CachedMachineActionAdmission>(MACHINE_ACTION_ADMISSION_CACHE_MAX_ENTRIES),
  };
}

const cacheByDb = new WeakMap<object, MachineAdmissionCacheState>();
const admissionExpiryByObject = new WeakMap<object, number>();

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

/** Record the upper-bound expiry timestamp (ms) of an allowed admission object without modifying its wire shape. */
export function recordAdmissionExpiry(admission: object, expiresAt: number): void {
  if (!admission || typeof admission !== 'object' || !Number.isFinite(expiresAt)) return;
  admissionExpiryByObject.set(admission, expiresAt);
}

export function getAdmissionExpiry(admission: object | null | undefined): number | undefined {
  if (!admission || typeof admission !== 'object') return undefined;
  return admissionExpiryByObject.get(admission);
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
  if (ids.delegatedActorUserId) {
    // Delegated participant turns stay maximally conservative: any invalidation forces a DB recheck.
    return state.epoch === snapshot.epoch;
  }
  if (state.globalEpoch !== snapshot.globalEpoch) return false;
  if ((state.serverEpochs.get(ids.sourceServerId) ?? 0) !== snapshot.sourceEpoch) return false;
  if ((state.serverEpochs.get(ids.targetServerId) ?? 0) !== snapshot.targetEpoch) return false;
  if ((state.userEpochs.get(ids.userId) ?? 0) !== snapshot.userEpoch) return false;
  if (ids.targetOwnerUserId) {
    if ((state.userEpochs.get(ids.targetOwnerUserId) ?? 0) !== snapshot.targetOwnerEpoch) return false;
  } else if (state.epoch !== snapshot.epoch && snapshot.targetOwnerEpoch === 0) {
    // Unknown target owner cannot safely skip target-owner invalidation checks.
    return false;
  }
  return true;
}

export interface SubCacheAccessResult<T> {
  hit: boolean;
  value: T;
  coalesced: boolean;
}

function getSubCache<T>(
  state: MachineAdmissionCacheState,
  name: 'daemonAuth' | 'targetResolution' | 'hostCliPolicy' | 'admission',
): BoundedTtlLru<T> {
  return state[name] as unknown as BoundedTtlLru<T>;
}

export async function withSubCacheLookup<T, R = T>(
  db: Database | null | undefined,
  cacheName: 'daemonAuth' | 'targetResolution' | 'hostCliPolicy' | 'admission',
  key: string,
  now: number,
  tags: CacheTags,
  loader: () => Promise<R>,
  options: {
    isValidHit?: (value: T) => boolean;
    toCache?: (result: R) => { value: T; expiresAt: number; tags?: CacheTags } | null;
    fromCache: (value: T) => R;
  },
): Promise<{ result: R; hit: boolean; coalesced: boolean }> {
  const state = getState(db);
  if (!state) {
    return { result: await loader(), hit: false, coalesced: false };
  }
  const cache = getSubCache<T>(state, cacheName);
  const cached = cache.get(key, now);
  if (cached !== undefined && (!options.isValidHit || options.isValidHit(cached))) {
    cache.hits += 1;
    return { result: options.fromCache(cached), hit: true, coalesced: false };
  }

  const existing = cache.inFlight.get(key) as InFlightEntry<R> | undefined;
  if (existing && !existing.invalidated) {
    cache.coalesced += 1;
    return { result: await existing.promise, hit: false, coalesced: true };
  }

  cache.misses += 1;
  const entry: InFlightEntry<R> = {
    promise: undefined as unknown as Promise<R>,
    invalidated: false,
    tags,
  };
  const promise = (async (): Promise<R> => {
    try {
      const result = await loader();
      const cacheable = options.toCache ? options.toCache(result) : null;
      if (cacheable) {
        if (entry.invalidated) {
          cache.staleWritebacksDiscarded += 1;
        } else {
          cache.set(key, cacheable.value, cacheable.expiresAt, cacheable.tags ?? tags, now);
        }
      }
      return result;
    } finally {
      if (cache.inFlight.get(key) === (entry as unknown as InFlightEntry<T>)) {
        cache.inFlight.delete(key);
      }
    }
  })();
  entry.promise = promise;
  cache.inFlight.set(key, entry as unknown as InFlightEntry<T>);
  return { result: await promise, hit: false, coalesced: false };
}

/** Synchronously invalidate local cache entries and bump epochs for `db`. */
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
  state.daemonAuth.invalidate(normalized);
  state.targetResolution.invalidate(normalized);
  state.hostCliPolicy.invalidate(normalized);
  state.admission.invalidate(normalized);
}

type MachineAdmissionCacheNotifier = (db: Database, scope: MachineAdmissionCacheScope) => Promise<unknown> | unknown;

let registeredNotifier: MachineAdmissionCacheNotifier | null = null;

/** Registered by `DaemonPodRebalancer` to publish cross-pod PG NOTIFY / cluster-bus invalidations without circular imports. */
export function setMachineAdmissionCacheNotifier(fn: MachineAdmissionCacheNotifier | null): void {
  registeredNotifier = fn;
}

/**
 * Invalidate local cache synchronously FIRST, then best-effort notify peer pods.
 * Always call AFTER the authoritative DB mutation has committed.
 */
export async function invalidateMachineAdmissionCacheAndNotify(
  db: Database | null | undefined,
  scope: MachineAdmissionCacheScope,
): Promise<void> {
  invalidateMachineAdmissionCache(db, scope);
  if (!db || !registeredNotifier) return;
  try {
    await registeredNotifier(db, scope);
  } catch {
    // Cross-pod notification is best-effort; reconnect flushes the entire local cache fail-closed.
  }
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

export function getMachineAdmissionCacheStats(db: Database | null | undefined) {
  const state = getExistingState(db);
  if (!state) {
    return {
      epoch: 0,
      globalEpoch: 0,
      invalidations: 0,
      daemonAuth: { size: 0, inFlight: 0, hits: 0, misses: 0, coalesced: 0, evictions: 0, staleWritebacksDiscarded: 0 },
      targetResolution: { size: 0, inFlight: 0, hits: 0, misses: 0, coalesced: 0, evictions: 0, staleWritebacksDiscarded: 0 },
      hostCliPolicy: { size: 0, inFlight: 0, hits: 0, misses: 0, coalesced: 0, evictions: 0, staleWritebacksDiscarded: 0 },
      admission: { size: 0, inFlight: 0, hits: 0, misses: 0, coalesced: 0, evictions: 0, staleWritebacksDiscarded: 0 },
    };
  }
  const snap = (lru: BoundedTtlLru<unknown>) => ({
    size: lru.size,
    inFlight: lru.inFlightSize,
    hits: lru.hits,
    misses: lru.misses,
    coalesced: lru.coalesced,
    evictions: lru.evictions,
    staleWritebacksDiscarded: lru.staleWritebacksDiscarded,
  });
  return {
    epoch: state.epoch,
    globalEpoch: state.globalEpoch,
    invalidations: state.invalidations,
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
  state.serverEpochs.clear();
  state.userEpochs.clear();
  state.daemonAuth.clear();
  state.targetResolution.clear();
  state.hostCliPolicy.clear();
  state.admission.clear();
}
