import type { ChatLocalImagePreviewResult } from './components/ChatLocalImagePreview.js';
import { IDB_OPEN_TIMEOUT_MS, IDB_TX_TIMEOUT_MS } from '../../shared/scale-limits.js';
import { isMissingFileReadError } from '../../shared/fs-read-error-codes.js';
import { isConstrainedMobileRuntime } from './native-platform.js';
import {
  DESKTOP_IMAGE_CACHE_BACKGROUND_TRIM_LIMIT,
  DESKTOP_IMAGE_CACHE_LIMIT,
  DESKTOP_IMAGE_CACHE_MEMORY_WARNING_LIMIT,
} from './desktop-memory-budget.js';

/** Persisted local cache TTL for materialized images (at least 48 hours). */
export const CHAT_IMAGE_CACHE_TTL_MS = 48 * 60 * 60 * 1000;

/**
 * Fallback TTL when a streamed preview could only be cached as an unmaterialized
 * server download-handle URL (kept well under the 4h server-side handle TTL).
 */
export const CHAT_IMAGE_UNMATERIALIZED_TTL_MS = 30 * 60 * 1000;

/** Short cooldown window deduplicating rapid scroll/remount revalidation checks. */
export const CHAT_IMAGE_REVALIDATE_COOLDOWN_MS = 1_500;

export const CHAT_IMAGE_MEMORY_CACHE_LIMIT = DESKTOP_IMAGE_CACHE_LIMIT;
export const CHAT_IMAGE_MOBILE_MEMORY_CACHE_LIMIT = 16;
export const CHAT_IMAGE_MOBILE_BACKGROUND_TRIM_LIMIT = 6;
export const CHAT_IMAGE_IDB_DB_NAME = 'imcodes-chat-image-cache';
export const CHAT_IMAGE_IDB_DB_VERSION = 2;
export const CHAT_IMAGE_IDB_STORE_NAME = 'images';
export const CHAT_IMAGE_IDB_META_STORE_NAME = 'image_meta';
export const CHAT_IMAGE_IDB_META_PRESENCE_PREFIX = '__imcodes_meta_present__\0';
export const CHAT_IMAGE_IDB_MAX_ENTRIES = 512;
export const CHAT_IMAGE_MOBILE_IDB_MAX_ENTRIES = 128;
export const CHAT_IMAGE_IDB_MAX_BYTES = 150 * 1024 * 1024;
export const CHAT_IMAGE_MOBILE_IDB_MAX_BYTES = 48 * 1024 * 1024;
export const CHAT_IMAGE_IDB_MAX_SINGLE_BYTES = 20 * 1024 * 1024;

function getChatImageMemoryCacheLimit(): number {
  return isConstrainedMobileRuntime() ? CHAT_IMAGE_MOBILE_MEMORY_CACHE_LIMIT : CHAT_IMAGE_MEMORY_CACHE_LIMIT;
}

function getChatImageIdbMaxEntries(): number {
  return isConstrainedMobileRuntime() ? CHAT_IMAGE_MOBILE_IDB_MAX_ENTRIES : CHAT_IMAGE_IDB_MAX_ENTRIES;
}

function getChatImageIdbMaxBytes(): number {
  return isConstrainedMobileRuntime() ? CHAT_IMAGE_MOBILE_IDB_MAX_BYTES : CHAT_IMAGE_IDB_MAX_BYTES;
}

const IDB_ACCESS_TOUCH_MIN_INTERVAL_MS = 5 * 60 * 1000;
const IDB_OPEN_RETRY_BACKOFF_MS = 3_000;
const EVICTED_UNRETAINED_URL_GRACE_MS = 100;

interface MemoryCacheEntry {
  promise: Promise<ChatLocalImagePreviewResult>;
  resolved?: ChatLocalImagePreviewResult;
  objectUrl?: string;
  isMaterialized: boolean;
  loaded: boolean;
  createdAt: number;
  expiresAt: number;
  lastIdbTouchAt: number;
  fileVersion?: string;
  lastRevalidatedAt?: number;
  persist: boolean;
  clearEpoch: number;
  generation: number;
  inFlight: boolean;
  pendingWrite: boolean;
  persistedMeta?: StoredChatImageMetaRecord;
  invalidated?: boolean;
  superseded?: boolean;
}

interface StoredChatImageRecord {
  key: string;
  blob?: Blob;
  bytes?: Uint8Array;
  dataUrl?: string;
  mimeType: string;
  alt: string;
  byteSize: number;
  createdAt: number;
  expiresAt: number;
  lastAccessedAt: number;
  fileVersion?: string;
  lastRevalidatedAt?: number;
}

interface StoredChatImageMetaRecord {
  key: string;
  byteSize: number;
  createdAt: number;
  expiresAt: number;
  lastAccessedAt: number;
  fileVersion?: string;
  lastRevalidatedAt?: number;
}

function toImageMetaRecord(rec: StoredChatImageRecord): StoredChatImageMetaRecord {
  return {
    key: rec.key,
    byteSize: typeof rec.byteSize === 'number' && Number.isFinite(rec.byteSize) ? rec.byteSize : 0,
    createdAt: typeof rec.createdAt === 'number' && Number.isFinite(rec.createdAt) ? rec.createdAt : 0,
    expiresAt: typeof rec.expiresAt === 'number' && Number.isFinite(rec.expiresAt) ? rec.expiresAt : 0,
    lastAccessedAt: typeof rec.lastAccessedAt === 'number' && Number.isFinite(rec.lastAccessedAt) ? rec.lastAccessedAt : 0,
    ...(rec.fileVersion ? { fileVersion: rec.fileVersion } : {}),
    ...(rec.lastRevalidatedAt !== undefined ? { lastRevalidatedAt: rec.lastRevalidatedAt } : {}),
  };
}

function toImagePresenceKey(key: string): string {
  return `${CHAT_IMAGE_IDB_META_PRESENCE_PREFIX}${key}`;
}

function toImagePresenceRecord(rec: Pick<StoredChatImageRecord, 'key' | 'createdAt' | 'expiresAt'>): StoredChatImageMetaRecord {
  return {
    key: toImagePresenceKey(rec.key),
    byteSize: 0,
    createdAt: typeof rec.createdAt === 'number' && Number.isFinite(rec.createdAt) ? rec.createdAt : 0,
    expiresAt: typeof rec.expiresAt === 'number' && Number.isFinite(rec.expiresAt) ? rec.expiresAt : 0,
    lastAccessedAt: 0,
  };
}

function isImagePresenceKey(key: string): boolean {
  return key.startsWith(CHAT_IMAGE_IDB_META_PRESENCE_PREFIX);
}

interface ObjectUrlRefEntry {
  count: number;
  cacheEvicted: boolean;
  graceTimer?: ReturnType<typeof setTimeout>;
}

export interface PeekedChatLocalImagePreview {
  result: ChatLocalImagePreviewResult;
  isMaterialized: boolean;
  loaded: boolean;
  fileVersion?: string;
  lastRevalidatedAt?: number;
}

export type ChatLocalImagePreviewUpdateEvent =
  | { kind: 'updated'; result: ChatLocalImagePreviewResult; isMaterialized: boolean; fileVersion?: string }
  | { kind: 'deleted' };

export type ChatLocalImagePreviewRevalidateResult =
  | { status: 'skipped_cooldown' }
  | { status: 'not_modified'; fileVersion?: string }
  | { status: 'updated'; result: ChatLocalImagePreviewResult; fileVersion?: string }
  | { status: 'deleted' }
  | { status: 'error' };

export interface RevalidateChatLocalImagePreviewResponse extends ChatLocalImagePreviewResult {
  notModified?: boolean;
}

export interface RevalidateChatLocalImagePreviewOptions {
  /** Bypass the short revalidation cooldown window (e.g. new assistant message or manual retry). */
  force?: boolean;
  /** Whether IndexedDB persistence is permitted (must be false for incognito). */
  persist?: boolean;
  /** Attempt to materialize HTTP/stream download URLs into local Blob bytes. */
  materializeStream?: boolean;
  /** Injectable fetch implementation for tests or custom transports. */
  fetchImpl?: typeof fetch;
  /** Optional version override when caller holds a local preview outside `memoryCache`. */
  cachedVersion?: string;
  /** True when the caller currently displays a valid image outside `memoryCache` (e.g. attachment blob URL). */
  hasVisibleFallback?: boolean;
  /** Hook run only after a newer disk version has been materialized and swapped into the cache. */
  onReplaced?: () => void;
  /** Hook run when the daemon explicitly reports the file no longer exists. */
  onDeleted?: () => void;
}

export interface GetChatLocalImagePreviewOptions {
  /** Whether IndexedDB persistence is permitted (must be false for incognito). */
  persist?: boolean;
  /** Attempt to materialize HTTP/stream download URLs into local Blob bytes. */
  materializeStream?: boolean;
  /** Injectable fetch implementation for tests or custom transports. */
  fetchImpl?: typeof fetch;
}

interface QueuedForceRevalidation {
  revalidate: (cachedVersion: string | undefined) => Promise<RevalidateChatLocalImagePreviewResponse>;
  options: RevalidateChatLocalImagePreviewOptions;
  now: number;
  epoch: number;
  generation: number;
  promise: Promise<ChatLocalImagePreviewRevalidateResult>;
  resolve: (result: ChatLocalImagePreviewRevalidateResult) => void;
}

const memoryCache = new Map<string, MemoryCacheEntry>();
const activeLoadByKey = new Map<string, MemoryCacheEntry>();
const keyGenerationByKey = new Map<string, number>();
const revalidationInFlightByKey = new Map<string, Promise<ChatLocalImagePreviewRevalidateResult>>();
const revalidationPendingForceByKey = new Map<string, QueuedForceRevalidation>();
const subscribersByKey = new Map<string, Set<(event: ChatLocalImagePreviewUpdateEvent) => void>>();
const pendingDeletes = new Map<string, Promise<void>>();
const pendingWrites = new Map<string, Promise<void>>();
const objectUrlRefCounts = new Map<string, ObjectUrlRefEntry>();

let idbInstance: IDBDatabase | null = null;
let idbOpenPromise: Promise<IDBDatabase | null> | null = null;
let idbDisabledUntilMs = 0;
let idbMutationChain: Promise<void> = Promise.resolve();
let globalClearEpoch = 0;
let nextGenerationToken = 0;

function getKeyGen(cacheKey: string): number | undefined {
  return keyGenerationByKey.get(cacheKey);
}

function bumpKeyGen(cacheKey: string): number {
  nextGenerationToken += 1;
  keyGenerationByKey.set(cacheKey, nextGenerationToken);
  return nextGenerationToken;
}

function pruneKeyGenerationIfIdle(cacheKey: string): void {
  if (
    !memoryCache.has(cacheKey)
    && !activeLoadByKey.has(cacheKey)
    && !revalidationInFlightByKey.has(cacheKey)
    && !revalidationPendingForceByKey.has(cacheKey)
    && !pendingWrites.has(cacheKey)
    && !pendingDeletes.has(cacheKey)
  ) {
    keyGenerationByKey.delete(cacheKey);
  }
}

function pruneActiveLoadIfDone(cacheKey: string, entry: MemoryCacheEntry): void {
  if (!entry.inFlight && !entry.pendingWrite && activeLoadByKey.get(cacheKey) === entry) {
    activeLoadByKey.delete(cacheKey);
  }
  pruneKeyGenerationIfIdle(cacheKey);
}

function isEntryInvalidated(entry: MemoryCacheEntry): boolean {
  return Boolean(entry.invalidated) || entry.clearEpoch !== globalClearEpoch;
}

function isEntrySuperseded(entry: MemoryCacheEntry): boolean {
  return Boolean(entry.superseded) || entry.clearEpoch !== globalClearEpoch;
}

function enqueueIdbMutation<T>(fn: () => Promise<T>): Promise<T> {
  const next = idbMutationChain.then(fn, fn);
  idbMutationChain = next.then(() => undefined, () => undefined);
  return next;
}

function safeRevokeObjectUrl(url: string | undefined): void {
  if (!url) return;
  try {
    if (typeof URL !== 'undefined' && typeof URL.revokeObjectURL === 'function') {
      URL.revokeObjectURL(url);
    }
  } catch {
    // Ignore revoke errors on torn-down globals
  }
}

function safeCreateObjectUrl(blob: Blob): string | undefined {
  try {
    if (typeof URL !== 'undefined' && typeof URL.createObjectURL === 'function') {
      return URL.createObjectURL(blob);
    }
  } catch {
    // Fall back when createObjectURL is unavailable
  }
  return undefined;
}

function clearUrlGraceTimer(rec: ObjectUrlRefEntry): void {
  if (rec.graceTimer !== undefined) {
    clearTimeout(rec.graceTimer);
    rec.graceTimer = undefined;
  }
}

function trackObjectUrl(url: string | undefined, cacheEvicted = false): void {
  if (!url) return;
  const existing = objectUrlRefCounts.get(url);
  if (existing) {
    existing.cacheEvicted = existing.cacheEvicted || cacheEvicted;
    return;
  }
  const rec: ObjectUrlRefEntry = { count: 0, cacheEvicted };
  if (cacheEvicted) {
    rec.graceTimer = setTimeout(() => {
      rec.graceTimer = undefined;
      const live = objectUrlRefCounts.get(url);
      if (live && live.cacheEvicted && live.count === 0) {
        objectUrlRefCounts.delete(url);
        safeRevokeObjectUrl(url);
      }
    }, EVICTED_UNRETAINED_URL_GRACE_MS);
    rec.graceTimer.unref?.();
  }
  objectUrlRefCounts.set(url, rec);
}

/**
 * Retain an `objectUrl` owned by the chat image cache while a mounted thumbnail
 * or open lightbox displays it so LRU eviction never revokes an active URL.
 */
export function retainChatImagePreviewUrl(url: string | undefined): void {
  if (!url) return;
  const rec = objectUrlRefCounts.get(url);
  if (!rec) return;
  clearUrlGraceTimer(rec);
  rec.count += 1;
}

/**
 * Release a previously retained `objectUrl`; revokes it immediately if the cache
 * has already evicted it and no remaining consumer holds a reference.
 */
export function releaseChatImagePreviewUrl(url: string | undefined): void {
  if (!url) return;
  const rec = objectUrlRefCounts.get(url);
  if (!rec) return;
  rec.count = Math.max(0, rec.count - 1);
  if (rec.count === 0 && rec.cacheEvicted) {
    clearUrlGraceTimer(rec);
    objectUrlRefCounts.delete(url);
    safeRevokeObjectUrl(url);
  }
}

function markObjectUrlCacheEvicted(url: string | undefined): void {
  if (!url) return;
  const rec = objectUrlRefCounts.get(url);
  if (!rec) {
    safeRevokeObjectUrl(url);
    return;
  }
  rec.cacheEvicted = true;
  if (rec.count === 0) {
    clearUrlGraceTimer(rec);
    objectUrlRefCounts.delete(url);
    safeRevokeObjectUrl(url);
  }
}

/** Register an externally created preview blob URL (e.g. composer attachment) in the shared ref-count table. */
export function trackChatImagePreviewUrl(url: string | undefined): void {
  trackObjectUrl(url, false);
}

/** Mark an externally owned preview blob URL evicted; revokes only once the last consumer releases it. */
export function evictChatImagePreviewUrl(url: string | undefined): void {
  markObjectUrlCacheEvicted(url);
}

function isAbsoluteOrHomePath(path: string): boolean {
  return path.startsWith('/')
    || path.startsWith('~')
    || /^[A-Za-z]:[/\\]/.test(path)
    || path.startsWith('\\\\');
}

export function buildChatImageCacheKey(scope: string, path: string, workdir?: string | null): string {
  if (workdir && !isAbsoluteOrHomePath(path)) {
    return `${scope}:cwd:${workdir}\0${path}`;
  }
  return `${scope}\0${path}`;
}

export function isMaterializedImageUrl(url: string): boolean {
  return url.startsWith('data:') || url.startsWith('blob:');
}

function estimateDataUrlBytes(dataUrl: string): number {
  const commaIdx = dataUrl.indexOf(',');
  if (commaIdx < 0) return dataUrl.length;
  const header = dataUrl.slice(0, commaIdx).toLowerCase();
  const bodyLen = dataUrl.length - commaIdx - 1;
  return header.includes(';base64') ? Math.floor((bodyLen * 3) / 4) : bodyLen;
}

function extractMimeTypeFromDataUrl(dataUrl: string): string {
  const match = /^data:([^;,]+)/i.exec(dataUrl);
  return match?.[1] ?? 'image/png';
}

function isQuotaExceededError(err: unknown): boolean {
  if (!err || typeof err !== 'object') return false;
  const record = err as { name?: unknown; code?: unknown };
  return record.name === 'QuotaExceededError'
    || record.name === 'NS_ERROR_DOM_QUOTA_REACHED'
    || record.code === 22
    || record.code === 1014;
}

function isDataCloneError(err: unknown): boolean {
  if (!err || typeof err !== 'object') return false;
  const name = (err as { name?: unknown }).name;
  return name === 'DataCloneError';
}

function runIdbTx<T>(
  startTx: (resolve: (v: T) => void, reject: (err: unknown) => void) => IDBTransaction,
  timeoutMs = IDB_TX_TIMEOUT_MS,
): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    let settled = false;
    let tx: IDBTransaction | null = null;
    const timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      try { tx?.abort(); } catch { /* ignore */ }
      reject(new Error('chat_image_idb_timeout'));
    }, timeoutMs);
    timer.unref?.();

    const settleResolve = (value: T): void => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve(value);
    };
    const settleReject = (err: unknown): void => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      reject(err);
    };
    try {
      tx = startTx(settleResolve, settleReject);
    } catch (err) {
      settleReject(err);
    }
  });
}

async function ensureIdbOpen(now: number = Date.now()): Promise<IDBDatabase | null> {
  if (idbInstance) return idbInstance;
  if (typeof indexedDB === 'undefined' || now < idbDisabledUntilMs) return null;
  if (idbOpenPromise) return idbOpenPromise;

  idbOpenPromise = new Promise<IDBDatabase | null>((resolve) => {
    let settled = false;
    const finish = (db: IDBDatabase | null): void => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      idbOpenPromise = null;
      resolve(db);
    };

    const timer = setTimeout(() => {
      idbDisabledUntilMs = Date.now() + IDB_OPEN_RETRY_BACKOFF_MS;
      finish(null);
    }, IDB_OPEN_TIMEOUT_MS);
    timer.unref?.();

    try {
      const req = indexedDB.open(CHAT_IMAGE_IDB_DB_NAME, CHAT_IMAGE_IDB_DB_VERSION);
      req.onupgradeneeded = (event) => {
        const db = req.result;
        const oldVersion = event.oldVersion;
        if (!db.objectStoreNames.contains(CHAT_IMAGE_IDB_STORE_NAME)) {
          const store = db.createObjectStore(CHAT_IMAGE_IDB_STORE_NAME, { keyPath: 'key' });
          store.createIndex('lastAccessedAt', 'lastAccessedAt', { unique: false });
          store.createIndex('expiresAt', 'expiresAt', { unique: false });
        }
        if (!db.objectStoreNames.contains(CHAT_IMAGE_IDB_META_STORE_NAME)) {
          const metaStore = db.createObjectStore(CHAT_IMAGE_IDB_META_STORE_NAME, { keyPath: 'key' });
          metaStore.createIndex('lastAccessedAt', 'lastAccessedAt', { unique: false });
          metaStore.createIndex('expiresAt', 'expiresAt', { unique: false });
          // Losslessly migrate scalar metadata from v1 `images` once during upgrade.
          const upgradeTx = req.transaction;
          if (oldVersion > 0 && oldVersion < 2 && upgradeTx && db.objectStoreNames.contains(CHAT_IMAGE_IDB_STORE_NAME)) {
            const cursorReq = upgradeTx.objectStore(CHAT_IMAGE_IDB_STORE_NAME).openCursor();
            cursorReq.onsuccess = () => {
              const cursor = cursorReq.result;
              if (!cursor) return;
              const val = cursor.value as StoredChatImageRecord;
              if (val && typeof val.key === 'string') {
                metaStore.put(toImageMetaRecord(val));
                metaStore.put(toImagePresenceRecord(val));
              }
              cursor.continue();
            };
          }
        }
      };
      req.onsuccess = () => {
        const db = req.result;
        db.onversionchange = () => {
          try { db.close(); } catch { /* ignore */ }
          if (idbInstance === db) idbInstance = null;
        };
        idbInstance = db;
        idbDisabledUntilMs = 0;
        finish(db);
      };
      req.onerror = () => {
        idbDisabledUntilMs = Date.now() + IDB_OPEN_RETRY_BACKOFF_MS;
        finish(null);
      };
      req.onblocked = () => {
        idbDisabledUntilMs = Date.now() + IDB_OPEN_RETRY_BACKOFF_MS;
        finish(null);
      };
    } catch {
      idbDisabledUntilMs = Date.now() + IDB_OPEN_RETRY_BACKOFF_MS;
      finish(null);
    }
  });

  return idbOpenPromise;
}

async function readRecordFromIdb(
  key: string,
  now: number,
  options?: { shouldAbortRepair?: () => boolean },
): Promise<StoredChatImageRecord | null> {
  const db = await ensureIdbOpen(now);
  if (!db) return null;
  try {
    const hasMetaStore = db.objectStoreNames.contains(CHAT_IMAGE_IDB_META_STORE_NAME);
    const result = await runIdbTx<{ record?: StoredChatImageRecord; meta?: StoredChatImageMetaRecord }>((resolve, reject) => {
      const stores = hasMetaStore
        ? [CHAT_IMAGE_IDB_STORE_NAME, CHAT_IMAGE_IDB_META_STORE_NAME]
        : [CHAT_IMAGE_IDB_STORE_NAME];
      const tx = db.transaction(stores, 'readonly');
      let record: StoredChatImageRecord | undefined;
      let meta: StoredChatImageMetaRecord | undefined;
      const req = tx.objectStore(CHAT_IMAGE_IDB_STORE_NAME).get(key);
      req.onsuccess = () => { record = req.result as StoredChatImageRecord | undefined; };
      req.onerror = () => reject(req.error);
      if (hasMetaStore) {
        const metaReq = tx.objectStore(CHAT_IMAGE_IDB_META_STORE_NAME).get(key);
        metaReq.onsuccess = () => { meta = metaReq.result as StoredChatImageMetaRecord | undefined; };
        metaReq.onerror = () => reject(metaReq.error);
      }
      tx.oncomplete = () => resolve({ record, meta });
      tx.onerror = () => reject(tx.error);
      tx.onabort = () => reject(tx.error ?? new Error('idb_read_aborted'));
      return tx;
    });
    const { record, meta } = result;
    if (!record) return null;
    const merged: StoredChatImageRecord = meta
      ? {
          ...record,
          expiresAt: Math.min(record.expiresAt, meta.expiresAt),
          lastAccessedAt: Math.max(record.lastAccessedAt, meta.lastAccessedAt),
          ...(meta.fileVersion ? { fileVersion: meta.fileVersion } : {}),
          ...(meta.lastRevalidatedAt !== undefined
            ? {
                lastRevalidatedAt: record.lastRevalidatedAt !== undefined
                  ? Math.max(record.lastRevalidatedAt, meta.lastRevalidatedAt)
                  : meta.lastRevalidatedAt,
              }
            : {}),
        }
      : record;
    if (now > merged.expiresAt) {
      void deleteRecordFromIdb(key, now);
      return null;
    }
    if (hasMetaStore && !meta) {
      const repairedMeta = toImageMetaRecord(merged);
      const presenceRecord = toImagePresenceRecord(merged);
      void enqueueIdbMutation(async () => {
        if (options?.shouldAbortRepair?.()) return;
        const db = await ensureIdbOpen(now);
        if (!db || options?.shouldAbortRepair?.()) return;
        try {
          await runIdbTx<void>((resolve, reject) => {
            const tx = db.transaction([CHAT_IMAGE_IDB_STORE_NAME, CHAT_IMAGE_IDB_META_STORE_NAME], 'readwrite');
            const imagesStore = tx.objectStore(CHAT_IMAGE_IDB_STORE_NAME);
            const metaStore = tx.objectStore(CHAT_IMAGE_IDB_META_STORE_NAME);
            // Re-check blob key presence inside the same transaction so a concurrent
            // cross-window eviction between the readonly fetch and this repair cannot
            // resurrect orphan metadata or presence markers (no blob deserialization).
            const keyReq = imagesStore.getKey(key);
            keyReq.onerror = () => reject(keyReq.error);
            keyReq.onsuccess = () => {
              if (keyReq.result === undefined) return;
              const existingReq = metaStore.get(key);
              existingReq.onerror = () => reject(existingReq.error);
              existingReq.onsuccess = () => {
                if (!existingReq.result) {
                  metaStore.put(repairedMeta);
                  metaStore.put(presenceRecord);
                }
              };
            };
            tx.oncomplete = () => resolve();
            tx.onerror = () => reject(tx.error);
            tx.onabort = () => reject(tx.error ?? new Error('idb_meta_repair_aborted'));
            return tx;
          });
        } catch {
          // Non-fatal
        }
      });
    }
    return merged;
  } catch {
    return null;
  }
}

/**
 * Atomically scan live metadata, purge expired entries, evict LRU entries down
 * to the count and byte caps (accounting for replacement delta on the same key),
 * and put `record` inside ONE `readwrite` transaction.
 */
function writeRecordAtomicInIdb(
  db: IDBDatabase,
  record: StoredChatImageRecord,
  now: number,
  forceFraction = 0,
): Promise<{ wrote: boolean; evictedKeys: string[] }> {
  return runIdbTx<{ wrote: boolean; evictedKeys: string[] }>((resolve, reject) => {
    const tx = db.transaction([CHAT_IMAGE_IDB_META_STORE_NAME, CHAT_IMAGE_IDB_STORE_NAME], 'readwrite');
    const metaStore = tx.objectStore(CHAT_IMAGE_IDB_META_STORE_NAME);
    const imagesStore = tx.objectStore(CHAT_IMAGE_IDB_STORE_NAME);
    const live: Array<{ key: string; byteSize: number; lastAccessedAt: number }> = [];
    const evictedKeys: string[] = [];
    let totalBytes = 0;
    let wrote = false;

    tx.oncomplete = () => resolve({ wrote, evictedKeys });
    tx.onerror = () => reject(tx.error);
    tx.onabort = () => reject(tx.error ?? new Error('idb_write_aborted'));

    const cursorReq = metaStore.openCursor();
    cursorReq.onerror = () => reject(cursorReq.error);
    cursorReq.onsuccess = () => {
      try {
        const cursor = cursorReq.result;
        if (cursor) {
          const val = cursor.value as StoredChatImageMetaRecord;
          if (isImagePresenceKey(val.key)) {
            if (now > val.expiresAt) {
              cursor.delete();
            }
          } else if (val.key === record.key) {
            // Existing key is being overwritten; exclude old size from totalBytes
          } else if (now > val.expiresAt) {
            cursor.delete();
            imagesStore.delete(val.key);
            metaStore.delete(toImagePresenceKey(val.key));
            evictedKeys.push(val.key);
          } else {
            const size = typeof val.byteSize === 'number' && Number.isFinite(val.byteSize) ? val.byteSize : 0;
            live.push({
              key: val.key,
              byteSize: size,
              lastAccessedAt: typeof val.lastAccessedAt === 'number' ? val.lastAccessedAt : 0,
            });
            totalBytes += size;
          }
          cursor.continue();
          return;
        }

        live.sort((a, b) => a.lastAccessedAt - b.lastAccessedAt);

        if (forceFraction > 0 && live.length > 0) {
          const targetEvict = Math.max(1, Math.ceil(live.length * forceFraction));
          for (let i = 0; i < targetEvict && live.length > 0; i++) {
            const victim = live.shift()!;
            totalBytes -= victim.byteSize;
            metaStore.delete(victim.key);
            metaStore.delete(toImagePresenceKey(victim.key));
            imagesStore.delete(victim.key);
            evictedKeys.push(victim.key);
          }
        }

        const maxIdbEntries = getChatImageIdbMaxEntries();
        const maxIdbBytes = getChatImageIdbMaxBytes();
        while (
          live.length >= maxIdbEntries
          || (totalBytes + record.byteSize > maxIdbBytes && live.length > 0)
        ) {
          const victim = live.shift()!;
          totalBytes -= victim.byteSize;
          metaStore.delete(victim.key);
          metaStore.delete(toImagePresenceKey(victim.key));
          imagesStore.delete(victim.key);
          evictedKeys.push(victim.key);
        }

        // If a single entry somehow exceeds total cap (shouldn't happen due to 20 MiB single cap), guard cleanly
        if (totalBytes + record.byteSize <= maxIdbBytes) {
          imagesStore.put(record);
          metaStore.put(toImageMetaRecord(record));
          metaStore.put(toImagePresenceRecord(record));
          wrote = true;
        }
      } catch (err) {
        reject(err);
        try { tx.abort(); } catch {}
      }
    };

    return tx;
  });
}

function clearPersistedMetaForKeys(keys: readonly string[]): void {
  for (const key of keys) {
    const live = memoryCache.get(key);
    if (live) live.persistedMeta = undefined;
    const active = activeLoadByKey.get(key);
    if (active) active.persistedMeta = undefined;
  }
}

async function writeRecordToIdb(
  record: StoredChatImageRecord,
  now: number,
  shouldAbort?: () => boolean,
  onPersisted?: (meta: StoredChatImageMetaRecord) => void,
): Promise<void> {
  if (record.byteSize > CHAT_IMAGE_IDB_MAX_SINGLE_BYTES || record.byteSize > getChatImageIdbMaxBytes()) return;
  return enqueueIdbMutation(async () => {
    if (shouldAbort?.()) return;
    const db = await ensureIdbOpen(now);
    if (!db || shouldAbort?.()) return;

    let currentRecord = record;
    try {
      const outcome = await writeRecordAtomicInIdb(db, currentRecord, now, 0);
      clearPersistedMetaForKeys(outcome.evictedKeys);
      if (outcome.wrote) onPersisted?.(toImageMetaRecord(currentRecord));
    } catch (err) {
      if (shouldAbort?.()) return;
      if (isDataCloneError(err) && currentRecord.blob && typeof currentRecord.blob.arrayBuffer === 'function') {
        try {
          const bytes = new Uint8Array(await currentRecord.blob.arrayBuffer());
          if (shouldAbort?.()) return;
          currentRecord = {
            key: currentRecord.key,
            bytes,
            mimeType: currentRecord.mimeType,
            alt: currentRecord.alt,
            byteSize: currentRecord.byteSize,
            createdAt: currentRecord.createdAt,
            expiresAt: currentRecord.expiresAt,
            lastAccessedAt: currentRecord.lastAccessedAt,
            ...(currentRecord.fileVersion ? { fileVersion: currentRecord.fileVersion } : {}),
            ...(currentRecord.lastRevalidatedAt !== undefined ? { lastRevalidatedAt: currentRecord.lastRevalidatedAt } : {}),
          };
          const outcome = await writeRecordAtomicInIdb(db, currentRecord, now, 0);
          clearPersistedMetaForKeys(outcome.evictedKeys);
          if (outcome.wrote) onPersisted?.(toImageMetaRecord(currentRecord));
          return;
        } catch (cloneRetryErr) {
          if (!isQuotaExceededError(cloneRetryErr)) return;
          err = cloneRetryErr;
        }
      }
      if (isQuotaExceededError(err) && !shouldAbort?.()) {
        try {
          const outcome = await writeRecordAtomicInIdb(db, currentRecord, now, 0.25);
          clearPersistedMetaForKeys(outcome.evictedKeys);
          if (outcome.wrote) onPersisted?.(toImageMetaRecord(currentRecord));
        } catch {
          // Degrade gracefully when IndexedDB storage stays full
        }
      }
    }
  });
}

function buildRepairedMeta(
  fallbackMeta: StoredChatImageMetaRecord | undefined,
  now: number,
  patch: { lastAccessedAt?: number; lastRevalidatedAt?: number; fileVersion?: string },
): StoredChatImageMetaRecord | null {
  if (!fallbackMeta || now > fallbackMeta.expiresAt) return null;
  const repaired: StoredChatImageMetaRecord = { ...fallbackMeta };
  if (patch.lastAccessedAt !== undefined) {
    repaired.lastAccessedAt = Math.max(repaired.lastAccessedAt, patch.lastAccessedAt);
  }
  if (patch.lastRevalidatedAt !== undefined) {
    repaired.lastRevalidatedAt = repaired.lastRevalidatedAt !== undefined
      ? Math.max(repaired.lastRevalidatedAt, patch.lastRevalidatedAt)
      : patch.lastRevalidatedAt;
  }
  if (patch.fileVersion && !repaired.fileVersion) {
    repaired.fileVersion = patch.fileVersion;
  }
  return repaired;
}

function applyImageMetaPatchInTx(
  store: IDBObjectStore,
  key: string,
  now: number,
  patch: { lastAccessedAt?: number; lastRevalidatedAt?: number; fileVersion?: string },
  getFallbackMeta: (() => StoredChatImageMetaRecord | undefined) | undefined,
  onError: (err: unknown) => void,
): void {
  const req = store.get(key);
  req.onerror = () => onError(req.error);
  req.onsuccess = () => {
    const rec = req.result as StoredChatImageMetaRecord | undefined;
    if (rec) {
      if (now <= rec.expiresAt) {
        if (patch.lastAccessedAt !== undefined) rec.lastAccessedAt = now;
        if (patch.lastRevalidatedAt !== undefined) rec.lastRevalidatedAt = patch.lastRevalidatedAt;
        if (patch.fileVersion && !rec.fileVersion) rec.fileVersion = patch.fileVersion;
        store.put(rec);
      }
      return;
    }
    const fallback = buildRepairedMeta(getFallbackMeta?.(), now, patch);
    if (!fallback) return;
    // Confirm the cross-window scalar presence marker inside the same `image_meta` tx
    // so an entry evicted or deleted by another tab is never resurrected as an orphan row.
    const presenceReq = store.get(toImagePresenceKey(key));
    presenceReq.onerror = () => onError(presenceReq.error);
    presenceReq.onsuccess = () => {
      const presence = presenceReq.result as StoredChatImageMetaRecord | undefined;
      if (!presence || now > presence.expiresAt) return;
      fallback.expiresAt = Math.min(fallback.expiresAt, presence.expiresAt);
      if (now <= fallback.expiresAt) {
        store.put(fallback);
      }
    };
  };
}

async function touchIdbAccess(
  key: string,
  now: number,
  shouldAbort?: () => boolean,
  getFallbackMeta?: () => StoredChatImageMetaRecord | undefined,
): Promise<void> {
  return enqueueIdbMutation(async () => {
    if (shouldAbort?.()) return;
    const db = await ensureIdbOpen(now);
    if (!db || shouldAbort?.()) return;
    try {
      await runIdbTx<void>((resolve, reject) => {
        const tx = db.transaction(CHAT_IMAGE_IDB_META_STORE_NAME, 'readwrite');
        applyImageMetaPatchInTx(
          tx.objectStore(CHAT_IMAGE_IDB_META_STORE_NAME),
          key,
          now,
          { lastAccessedAt: now },
          getFallbackMeta,
          reject,
        );
        tx.oncomplete = () => resolve();
        tx.onerror = () => reject(tx.error);
        tx.onabort = () => reject(tx.error ?? new Error('idb_touch_aborted'));
        return tx;
      });
    } catch {
      // Non-fatal
    }
  });
}

async function deleteRecordFromIdb(key: string, now: number = Date.now()): Promise<void> {
  clearPersistedMetaForKeys([key]);
  return enqueueIdbMutation(async () => {
    const db = await ensureIdbOpen(now);
    if (!db) return;
    try {
      await runIdbTx<void>((resolve, reject) => {
        const tx = db.transaction([CHAT_IMAGE_IDB_STORE_NAME, CHAT_IMAGE_IDB_META_STORE_NAME], 'readwrite');
        tx.objectStore(CHAT_IMAGE_IDB_STORE_NAME).delete(key);
        const metaStore = tx.objectStore(CHAT_IMAGE_IDB_META_STORE_NAME);
        metaStore.delete(key);
        metaStore.delete(toImagePresenceKey(key));
        tx.oncomplete = () => resolve();
        tx.onerror = () => reject(tx.error);
        tx.onabort = () => reject(tx.error ?? new Error('idb_delete_aborted'));
        return tx;
      });
    } catch {
      // Non-fatal
    }
  });
}

function evictMemoryEntry(cacheKey: string, entry: MemoryCacheEntry | undefined): void {
  memoryCache.delete(cacheKey);
  if (entry?.objectUrl) {
    markObjectUrlCacheEvicted(entry.objectUrl);
  }
  pruneKeyGenerationIfIdle(cacheKey);
}

function enforceMemoryCacheLimit(limit: number = getChatImageMemoryCacheLimit()): void {
  while (memoryCache.size > limit) {
    const oldestKey = memoryCache.keys().next().value;
    if (typeof oldestKey !== 'string') break;
    const oldestEntry = memoryCache.get(oldestKey);
    evictMemoryEntry(oldestKey, oldestEntry);
  }
}

/**
 * Evict oldest in-memory preview entries while keeping any `objectUrl` that is
 * actively retained by a mounted thumbnail or open lightbox alive via ref-counting.
 */
export function trimChatImagePreviewMemoryCache(maxEntries = 0): void {
  enforceMemoryCacheLimit(Math.max(0, Math.floor(maxEntries)));
}

if (typeof window !== 'undefined') {
  window.addEventListener('imcodes:background-trim', () => {
    trimChatImagePreviewMemoryCache(
      isConstrainedMobileRuntime() ? CHAT_IMAGE_MOBILE_BACKGROUND_TRIM_LIMIT : DESKTOP_IMAGE_CACHE_BACKGROUND_TRIM_LIMIT,
    );
  });
  window.addEventListener('imcodes:memory-warning', () => {
    trimChatImagePreviewMemoryCache(
      isConstrainedMobileRuntime() ? 0 : DESKTOP_IMAGE_CACHE_MEMORY_WARNING_LIMIT,
    );
  });
}

/**
 * Fetch an HTTP/relative attachment download URL into a local image `Blob` so it
 * can be served from a `blob:` URL and persisted in IndexedDB across reloads.
 * Falls back gracefully to the raw URL on network/fetch/type errors.
 */
async function tryMaterializeStreamUrl(
  url: string,
  fetchImpl?: typeof fetch,
): Promise<{ blob?: Blob; dataUrl: string; objectUrl?: string; mimeType: string; byteSize: number; isMaterialized: boolean }> {
  const fetchFn = fetchImpl ?? (typeof globalThis.fetch === 'function' ? globalThis.fetch.bind(globalThis) : undefined);
  if (typeof fetchFn !== 'function') {
    return { dataUrl: url, mimeType: '', byteSize: 0, isMaterialized: false };
  }
  try {
    const res = await fetchFn(url, { credentials: 'include' });
    if (!res || !res.ok) {
      return { dataUrl: url, mimeType: '', byteSize: 0, isMaterialized: false };
    }
    const blob = await res.blob();
    if (!blob || !(blob.size > 0)) {
      return { dataUrl: url, mimeType: '', byteSize: 0, isMaterialized: false };
    }
    const rawMime = (blob.type || res.headers?.get?.('content-type') || '').split(';')[0]?.trim().toLowerCase() ?? '';
    if (rawMime && !rawMime.startsWith('image/') && rawMime !== 'application/octet-stream') {
      return { dataUrl: url, mimeType: '', byteSize: 0, isMaterialized: false };
    }
    const objectUrl = safeCreateObjectUrl(blob);
    if (!objectUrl) {
      return { dataUrl: url, mimeType: '', byteSize: 0, isMaterialized: false };
    }
    return {
      blob,
      dataUrl: objectUrl,
      objectUrl,
      mimeType: rawMime || 'image/png',
      byteSize: blob.size,
      isMaterialized: true,
    };
  } catch {
    return { dataUrl: url, mimeType: '', byteSize: 0, isMaterialized: false };
  }
}

export function peekCachedChatLocalImagePreview(
  cacheKey: string,
  now: number = Date.now(),
  options: { persist?: boolean } = {},
): PeekedChatLocalImagePreview | undefined {
  const existing = memoryCache.get(cacheKey);
  if (!existing) return undefined;
  if (isEntryInvalidated(existing)) {
    evictMemoryEntry(cacheKey, existing);
    return undefined;
  }
  if (options.persist !== undefined && existing.persist !== options.persist) {
    return undefined;
  }
  if (now > existing.expiresAt) {
    evictMemoryEntry(cacheKey, existing);
    return undefined;
  }
  if (!existing.resolved) return undefined;

  // Refresh LRU order
  memoryCache.delete(cacheKey);
  memoryCache.set(cacheKey, existing);

  if (existing.isMaterialized && existing.persist && now - existing.lastIdbTouchAt >= IDB_ACCESS_TOUCH_MIN_INTERVAL_MS) {
    existing.lastIdbTouchAt = now;
    void touchIdbAccess(
      cacheKey,
      now,
      () => isEntryInvalidated(existing) || isEntrySuperseded(existing),
      () => existing.persistedMeta,
    );
  }

  return {
    result: existing.resolved,
    isMaterialized: existing.isMaterialized,
    loaded: existing.loaded,
    ...(existing.fileVersion ? { fileVersion: existing.fileVersion } : {}),
    ...(existing.lastRevalidatedAt !== undefined ? { lastRevalidatedAt: existing.lastRevalidatedAt } : {}),
  };
}

export function isChatImageNotFoundError(err: unknown): boolean {
  return isMissingFileReadError(err);
}

function notifySubscribers(cacheKey: string, event: ChatLocalImagePreviewUpdateEvent): void {
  const listeners = subscribersByKey.get(cacheKey);
  if (!listeners || listeners.size === 0) return;
  for (const listener of [...listeners]) {
    try {
      listener(event);
    } catch {
      // Never let one subscriber break fan-out to others
    }
  }
}

export function subscribeChatLocalImagePreview(
  cacheKey: string,
  listener: (event: ChatLocalImagePreviewUpdateEvent) => void,
): () => void {
  let listeners = subscribersByKey.get(cacheKey);
  if (!listeners) {
    listeners = new Set();
    subscribersByKey.set(cacheKey, listeners);
  }
  listeners.add(listener);
  return () => {
    const active = subscribersByKey.get(cacheKey);
    if (!active) return;
    active.delete(listener);
    if (active.size === 0) {
      subscribersByKey.delete(cacheKey);
    }
  };
}

/** Return local paths currently subscribed under a given `cacheScope` prefix (for targeted assistant-message revalidation). */
export function getSubscribedChatImagePathsForScope(cacheScope: string): string[] {
  const exactPrefix = `${cacheScope}\0`;
  const cwdPrefix = `${cacheScope}:cwd:`;
  const paths = new Set<string>();
  for (const key of subscribersByKey.keys()) {
    if (key.startsWith(exactPrefix)) {
      paths.add(key.slice(exactPrefix.length));
    } else if (key.startsWith(cwdPrefix)) {
      const sepIdx = key.indexOf('\0', cwdPrefix.length);
      if (sepIdx >= 0) {
        paths.add(key.slice(sepIdx + 1));
      }
    }
  }
  return [...paths];
}

function persistIdbRevalidationMeta(
  key: string,
  lastRevalidatedAt: number,
  fileVersion: string | undefined,
  shouldAbort: () => boolean,
  getFallbackMeta?: () => StoredChatImageMetaRecord | undefined,
): void {
  void enqueueIdbMutation(async () => {
    if (shouldAbort()) return;
    const db = await ensureIdbOpen(lastRevalidatedAt);
    if (!db || shouldAbort()) return;
    try {
      await runIdbTx<void>((resolve, reject) => {
        const tx = db.transaction(CHAT_IMAGE_IDB_META_STORE_NAME, 'readwrite');
        applyImageMetaPatchInTx(
          tx.objectStore(CHAT_IMAGE_IDB_META_STORE_NAME),
          key,
          lastRevalidatedAt,
          { lastRevalidatedAt, ...(fileVersion ? { fileVersion } : {}) },
          getFallbackMeta,
          reject,
        );
        tx.oncomplete = () => resolve();
        tx.onerror = () => reject(tx.error);
        tx.onabort = () => reject(tx.error ?? new Error('idb_revalidate_touch_aborted'));
        return tx;
      });
    } catch {
      // Non-fatal
    }
  });
}

function startRevalidateCachedChatLocalImagePreview(
  cacheKey: string,
  revalidate: (cachedVersion: string | undefined) => Promise<RevalidateChatLocalImagePreviewResponse>,
  now: number,
  options: RevalidateChatLocalImagePreviewOptions,
): Promise<ChatLocalImagePreviewRevalidateResult> {
  const existing = memoryCache.get(cacheKey);
  const persist = options.persist ?? existing?.persist ?? true;
  if (
    !options.force
    && existing
    && !isEntryInvalidated(existing)
    && existing.lastRevalidatedAt !== undefined
    && now - existing.lastRevalidatedAt < CHAT_IMAGE_REVALIDATE_COOLDOWN_MS
  ) {
    return Promise.resolve({ status: 'skipped_cooldown' });
  }

  const cachedVersion = options.cachedVersion
    ?? (existing && !isEntryInvalidated(existing) ? existing.fileVersion : undefined);
  const startEpoch = globalClearEpoch;
  const startGen = getKeyGen(cacheKey) ?? bumpKeyGen(cacheKey);
  let ownGenAfterCommit = startGen;
  const startEntry = existing;
  const isStale = (): boolean => {
    if (globalClearEpoch !== startEpoch) return true;
    if (getKeyGen(cacheKey) !== startGen) return true;
    if (startEntry && isEntryInvalidated(startEntry)) return true;
    const live = memoryCache.get(cacheKey);
    if (live && startEntry && live !== startEntry) return true;
    if (live && !startEntry) return true;
    return false;
  };
  let run!: Promise<ChatLocalImagePreviewRevalidateResult>;

  run = (async (): Promise<ChatLocalImagePreviewRevalidateResult> => {
    try {
      const response = await revalidate(cachedVersion);
      if (isStale()) return { status: 'error' };
      const liveEntry = memoryCache.get(cacheKey);

      const nextVersion = response.fileVersion;
      if (
        response.notModified === true
        || (cachedVersion && nextVersion && nextVersion === cachedVersion)
      ) {
        if (liveEntry && !isEntryInvalidated(liveEntry)) {
          liveEntry.lastRevalidatedAt = now;
          if (!liveEntry.fileVersion && nextVersion) liveEntry.fileVersion = nextVersion;
          if (liveEntry.persist && liveEntry.isMaterialized) {
            const targetGen = liveEntry.generation;
            persistIdbRevalidationMeta(
              cacheKey,
              now,
              liveEntry.fileVersion,
              () => isEntryInvalidated(liveEntry) || isEntrySuperseded(liveEntry) || getKeyGen(cacheKey) !== targetGen,
              () => liveEntry.persistedMeta,
            );
          }
        }
        return {
          status: 'not_modified',
          ...(nextVersion ?? cachedVersion ? { fileVersion: nextVersion ?? cachedVersion } : {}),
        };
      }

      if (!response.dataUrl) {
        return { status: 'error' };
      }

      const preserveVisibleOnFailure = Boolean(
        options.hasVisibleFallback
        || (liveEntry && !isEntryInvalidated(liveEntry) && liveEntry.resolved?.dataUrl),
      );
      const rawOnLoadFailed = response.onLoadFailed;
      const alt = response.alt ?? '';
      let finalDataUrl = response.dataUrl;
      let objectUrl: string | undefined;
      let isMaterialized = isMaterializedImageUrl(finalDataUrl);
      let storedBlob: Blob | undefined;
      let storedDataUrl: string | undefined;
      let mimeType = isMaterialized && finalDataUrl.startsWith('data:')
        ? extractMimeTypeFromDataUrl(finalDataUrl)
        : 'image/png';
      let byteSize = isMaterialized && finalDataUrl.startsWith('data:')
        ? estimateDataUrlBytes(finalDataUrl)
        : 0;

      if (!isMaterialized && options.materializeStream) {
        const materialized = await tryMaterializeStreamUrl(finalDataUrl, options.fetchImpl);
        if (isStale()) {
          safeRevokeObjectUrl(materialized.objectUrl);
          return { status: 'error' };
        }
        if (materialized.isMaterialized && materialized.blob && materialized.objectUrl) {
          finalDataUrl = materialized.objectUrl;
          objectUrl = materialized.objectUrl;
          storedBlob = materialized.blob;
          mimeType = materialized.mimeType;
          byteSize = materialized.byteSize;
          isMaterialized = true;
        } else if (preserveVisibleOnFailure) {
          const current = memoryCache.get(cacheKey);
          if (current && current === startEntry && !isEntryInvalidated(current)) {
            current.lastRevalidatedAt = now;
          }
          return { status: 'error' };
        }
      } else if (isMaterialized && finalDataUrl.startsWith('data:')) {
        storedDataUrl = finalDataUrl;
      }

      if (isStale()) {
        safeRevokeObjectUrl(objectUrl);
        return { status: 'error' };
      }

      const nextGen = bumpKeyGen(cacheKey);
      ownGenAfterCommit = nextGen;
      const ttlMs = isMaterialized ? CHAT_IMAGE_CACHE_TTL_MS : CHAT_IMAGE_UNMATERIALIZED_TTL_MS;
      const expiresAt = now + ttlMs;
      const nextEntry: MemoryCacheEntry = {
        promise: Promise.resolve({ dataUrl: '' }),
        objectUrl,
        isMaterialized,
        loaded: isMaterialized,
        createdAt: now,
        expiresAt,
        lastIdbTouchAt: now,
        ...(nextVersion ? { fileVersion: nextVersion } : {}),
        lastRevalidatedAt: now,
        persist,
        clearEpoch: globalClearEpoch,
        generation: nextGen,
        inFlight: false,
        pendingWrite: false,
      };
      const canInvalidateEntry = (): boolean => {
        const current = memoryCache.get(cacheKey);
        return !isEntryInvalidated(nextEntry)
          && !isEntrySuperseded(nextEntry)
          && getKeyGen(cacheKey) === nextGen
          && (!current || current === nextEntry);
      };
      const wrappedResult: ChatLocalImagePreviewResult = {
        dataUrl: finalDataUrl,
        alt: alt || undefined,
        ...(nextVersion ? { fileVersion: nextVersion } : {}),
        onLoadFailed: () => {
          if (!canInvalidateEntry()) return;
          rawOnLoadFailed?.();
          if (objectUrl) markObjectUrlCacheEvicted(objectUrl);
          invalidateChatLocalImagePreview(cacheKey, { persist });
        },
      };
      nextEntry.resolved = wrappedResult;
      nextEntry.promise = Promise.resolve(wrappedResult);

      const prevEntry = memoryCache.get(cacheKey);
      if (prevEntry) {
        prevEntry.superseded = true;
        if (prevEntry.objectUrl && prevEntry.objectUrl !== objectUrl) {
          markObjectUrlCacheEvicted(prevEntry.objectUrl);
        }
      }
      const prevActive = activeLoadByKey.get(cacheKey);
      if (prevActive && prevActive !== nextEntry) {
        prevActive.superseded = true;
        activeLoadByKey.delete(cacheKey);
      }

      trackObjectUrl(objectUrl, false);
      memoryCache.set(cacheKey, nextEntry);
      enforceMemoryCacheLimit();

      if (persist && isMaterialized && (storedBlob || storedDataUrl)) {
        nextEntry.pendingWrite = true;
        activeLoadByKey.set(cacheKey, nextEntry);
        const writePromise = writeRecordToIdb(
          {
            key: cacheKey,
            blob: storedBlob,
            dataUrl: storedDataUrl,
            mimeType,
            alt,
            byteSize,
            createdAt: now,
            expiresAt,
            lastAccessedAt: now,
            ...(nextVersion ? { fileVersion: nextVersion } : {}),
            lastRevalidatedAt: now,
          },
          now,
          () => isEntryInvalidated(nextEntry) || isEntrySuperseded(nextEntry) || getKeyGen(cacheKey) !== nextGen,
          (meta) => { nextEntry.persistedMeta = meta; },
        ).finally(() => {
          nextEntry.pendingWrite = false;
          if (pendingWrites.get(cacheKey) === writePromise) {
            pendingWrites.delete(cacheKey);
          }
          pruneActiveLoadIfDone(cacheKey, nextEntry);
        });
        pendingWrites.set(cacheKey, writePromise);
      }

      notifySubscribers(cacheKey, {
        kind: 'updated',
        result: wrappedResult,
        isMaterialized,
        ...(nextVersion ? { fileVersion: nextVersion } : {}),
      });
      options.onReplaced?.();

      return {
        status: 'updated',
        result: wrappedResult,
        ...(nextVersion ? { fileVersion: nextVersion } : {}),
      };
    } catch (err) {
      if (isStale()) return { status: 'error' };
      if (isChatImageNotFoundError(err)) {
        // If a newer force revalidation was queued while this request was in flight,
        // skip deleting/broadcasting so the queued run confirms the latest disk state.
        const queued = revalidationInFlightByKey.get(cacheKey) === run
          ? revalidationPendingForceByKey.get(cacheKey)
          : undefined;
        if (
          queued
          && queued.epoch === globalClearEpoch
          && (queued.generation === ownGenAfterCommit || queued.generation === getKeyGen(cacheKey))
        ) {
          return { status: 'error' };
        }
        options.onDeleted?.();
        invalidateChatLocalImagePreview(cacheKey, { persist });
        notifySubscribers(cacheKey, { kind: 'deleted' });
        return { status: 'deleted' };
      }
      const liveEntry = memoryCache.get(cacheKey);
      if (liveEntry && liveEntry === startEntry && !isEntryInvalidated(liveEntry)) {
        liveEntry.lastRevalidatedAt = now;
      }
      return { status: 'error' };
    } finally {
      if (revalidationInFlightByKey.get(cacheKey) === run) {
        revalidationInFlightByKey.delete(cacheKey);
        const queued = revalidationPendingForceByKey.get(cacheKey);
        if (queued) {
          revalidationPendingForceByKey.delete(cacheKey);
          const curGen = getKeyGen(cacheKey);
          const externallyChanged = curGen !== ownGenAfterCommit && curGen !== queued.generation;
          if (queued.epoch !== globalClearEpoch || externallyChanged) {
            queued.resolve({ status: 'error' });
          } else {
            void startRevalidateCachedChatLocalImagePreview(
              cacheKey,
              queued.revalidate,
              queued.now,
              { ...queued.options, force: true },
            ).then(queued.resolve, () => queued.resolve({ status: 'error' }));
          }
        }
      }
      pruneKeyGenerationIfIdle(cacheKey);
    }
  })();

  revalidationInFlightByKey.set(cacheKey, run);
  return run;
}

/**
 * Stale-while-revalidate a cached chat local image against the daemon.
 * - Uses `lastRevalidatedAt` cooldown + in-flight deduplication to prevent request storms.
 * - A `force: true` overwrite signal arriving while a check is already in flight queues
 *   one follow-up forced check so stale in-flight responses never swallow newer overwrites.
 * - Waits for stream bytes to materialize before replacing a visible image.
 * - Respects `persist: false` strictly (zero IndexedDB reads/writes/deletes).
 */
export function revalidateCachedChatLocalImagePreview(
  cacheKey: string,
  revalidate: (cachedVersion: string | undefined) => Promise<RevalidateChatLocalImagePreviewResponse>,
  now: number = Date.now(),
  options: RevalidateChatLocalImagePreviewOptions = {},
): Promise<ChatLocalImagePreviewRevalidateResult> {
  const existingInFlight = revalidationInFlightByKey.get(cacheKey);
  if (existingInFlight) {
    if (!options.force) return existingInFlight;
    const currentEpoch = globalClearEpoch;
    const currentGen = getKeyGen(cacheKey) ?? bumpKeyGen(cacheKey);
    const existingQueued = revalidationPendingForceByKey.get(cacheKey);
    if (existingQueued && existingQueued.epoch === currentEpoch && existingQueued.generation === currentGen) {
      existingQueued.revalidate = revalidate;
      existingQueued.options = options;
      existingQueued.now = now;
      return existingQueued.promise;
    }
    let resolveQueued!: (result: ChatLocalImagePreviewRevalidateResult) => void;
    const queuedPromise = new Promise<ChatLocalImagePreviewRevalidateResult>((resolve) => {
      resolveQueued = resolve;
    });
    revalidationPendingForceByKey.set(cacheKey, {
      revalidate,
      options,
      now,
      epoch: currentEpoch,
      generation: currentGen,
      promise: queuedPromise,
      resolve: resolveQueued,
    });
    return queuedPromise;
  }

  return startRevalidateCachedChatLocalImagePreview(cacheKey, revalidate, now, options);
}

export function markChatLocalImagePreviewLoaded(cacheKey: string): void {
  const existing = memoryCache.get(cacheKey);
  if (existing && !isEntryInvalidated(existing)) {
    existing.loaded = true;
  }
}

export function invalidateChatLocalImagePreview(
  cacheKey: string,
  options: { persist?: boolean } = {},
): void {
  const existing = memoryCache.get(cacheKey);
  const active = activeLoadByKey.get(cacheKey);
  const persist = options.persist ?? existing?.persist ?? active?.persist ?? true;
  bumpKeyGen(cacheKey);
  const queued = revalidationPendingForceByKey.get(cacheKey);
  if (queued) {
    revalidationPendingForceByKey.delete(cacheKey);
    queued.resolve({ status: 'error' });
  }
  if (existing) {
    existing.invalidated = true;
  }
  if (active) {
    active.invalidated = true;
    activeLoadByKey.delete(cacheKey);
  }
  evictMemoryEntry(cacheKey, existing);
  if (!persist) {
    pruneKeyGenerationIfIdle(cacheKey);
    return;
  }
  const inflightWrite = pendingWrites.get(cacheKey);
  const delPromise = (inflightWrite ? inflightWrite.catch(() => {}) : Promise.resolve())
    .then(() => deleteRecordFromIdb(cacheKey))
    .finally(() => {
      if (pendingDeletes.get(cacheKey) === delPromise) {
        pendingDeletes.delete(cacheKey);
      }
      pruneKeyGenerationIfIdle(cacheKey);
    });
  pendingDeletes.set(cacheKey, delPromise);
}

export function getCachedChatLocalImagePreview(
  cacheKey: string,
  load: () => Promise<ChatLocalImagePreviewResult>,
  now: number = Date.now(),
  options: GetChatLocalImagePreviewOptions = {},
): Promise<ChatLocalImagePreviewResult> {
  const persist = options.persist !== false;
  const existing = memoryCache.get(cacheKey);
  if (existing && !isEntryInvalidated(existing) && existing.persist === persist && now <= existing.expiresAt) {
    memoryCache.delete(cacheKey);
    memoryCache.set(cacheKey, existing);
    return existing.promise;
  }
  if (existing) {
    existing.superseded = true;
    if (isEntryInvalidated(existing) || now > existing.expiresAt) {
      evictMemoryEntry(cacheKey, existing);
    }
  }

  const prevActive = activeLoadByKey.get(cacheKey);
  if (prevActive) {
    prevActive.superseded = true;
  }

  const entryGen = bumpKeyGen(cacheKey);
  const entry: MemoryCacheEntry = {
    promise: Promise.resolve({ dataUrl: '' }),
    isMaterialized: false,
    loaded: false,
    createdAt: now,
    expiresAt: now + CHAT_IMAGE_CACHE_TTL_MS,
    lastIdbTouchAt: now,
    persist,
    clearEpoch: globalClearEpoch,
    generation: entryGen,
    inFlight: true,
    pendingWrite: false,
  };
  activeLoadByKey.set(cacheKey, entry);

  const canInvalidateEntry = (): boolean => {
    const liveMem = memoryCache.get(cacheKey);
    const liveActive = activeLoadByKey.get(cacheKey);
    return (
      !isEntryInvalidated(entry)
      && !isEntrySuperseded(entry)
      && getKeyGen(cacheKey) === entryGen
      && (!liveMem || liveMem === entry)
      && (!liveActive || liveActive === entry)
    );
  };

  const resolveSupersededLiveResult = (): ChatLocalImagePreviewResult | undefined => {
    const live = memoryCache.get(cacheKey);
    if (live && live !== entry && !isEntryInvalidated(live) && live.resolved) {
      return live.resolved;
    }
    return undefined;
  };

  const pending = (async (): Promise<ChatLocalImagePreviewResult> => {
    try {
      const inflightWrite = pendingWrites.get(cacheKey);
      if (inflightWrite) {
        await inflightWrite.catch(() => {});
      }
      const inflightDelete = pendingDeletes.get(cacheKey);
      if (inflightDelete) {
        await inflightDelete.catch(() => {});
      }

      if (persist && !isEntryInvalidated(entry) && !isEntrySuperseded(entry)) {
        const stored = await readRecordFromIdb(cacheKey, now, {
          shouldAbortRepair: () => isEntryInvalidated(entry) || isEntrySuperseded(entry) || getKeyGen(cacheKey) !== entryGen,
        });
        if (stored && !isEntryInvalidated(entry) && !isEntrySuperseded(entry)) {
          let restoredDataUrl: string | undefined;
          let restoredObjectUrl: string | undefined;
          if (stored.blob) {
            restoredObjectUrl = safeCreateObjectUrl(stored.blob);
            restoredDataUrl = restoredObjectUrl;
          } else if (stored.bytes && typeof Blob === 'function') {
            const restoredBlob = new Blob([stored.bytes.slice()], { type: stored.mimeType || 'image/png' });
            restoredObjectUrl = safeCreateObjectUrl(restoredBlob);
            restoredDataUrl = restoredObjectUrl;
          } else if (typeof stored.dataUrl === 'string' && stored.dataUrl.length > 0) {
            restoredDataUrl = stored.dataUrl;
          }

          if (restoredDataUrl) {
            const evictedDuringRead = memoryCache.get(cacheKey) !== entry;
            trackObjectUrl(restoredObjectUrl, evictedDuringRead);

            const result: ChatLocalImagePreviewResult = {
              dataUrl: restoredDataUrl,
              alt: stored.alt || undefined,
              ...(stored.fileVersion ? { fileVersion: stored.fileVersion } : {}),
              onLoadFailed: () => {
                if (canInvalidateEntry()) {
                  invalidateChatLocalImagePreview(cacheKey, { persist });
                }
              },
            };
            entry.resolved = result;
            entry.objectUrl = restoredObjectUrl;
            entry.isMaterialized = true;
            entry.loaded = true;
            entry.createdAt = stored.createdAt;
            entry.expiresAt = stored.expiresAt;
            entry.lastIdbTouchAt = now;
            entry.persistedMeta = toImageMetaRecord(stored);
            if (stored.fileVersion) entry.fileVersion = stored.fileVersion;
            if (stored.lastRevalidatedAt !== undefined) entry.lastRevalidatedAt = stored.lastRevalidatedAt;
            if (!evictedDuringRead && now - stored.lastAccessedAt >= IDB_ACCESS_TOUCH_MIN_INTERVAL_MS) {
              void touchIdbAccess(
                cacheKey,
                now,
                () => isEntryInvalidated(entry) || isEntrySuperseded(entry),
                () => entry.persistedMeta,
              );
            }
            return result;
          }
        }
      }

      const rawResult = await load();
      const rawOnLoadFailed = rawResult.onLoadFailed;
      const alt = rawResult.alt ?? '';

      if (isEntryInvalidated(entry) || isEntrySuperseded(entry) || getKeyGen(cacheKey) !== entryGen) {
        return resolveSupersededLiveResult() ?? rawResult;
      }

      let finalDataUrl = rawResult.dataUrl;
      let objectUrl: string | undefined;
      let isMaterialized = isMaterializedImageUrl(finalDataUrl);
      let storedBlob: Blob | undefined;
      let storedDataUrl: string | undefined;
      let mimeType = isMaterialized && finalDataUrl.startsWith('data:')
        ? extractMimeTypeFromDataUrl(finalDataUrl)
        : 'image/png';
      let byteSize = isMaterialized && finalDataUrl.startsWith('data:')
        ? estimateDataUrlBytes(finalDataUrl)
        : 0;

      if (!isMaterialized && options.materializeStream) {
        const materialized = await tryMaterializeStreamUrl(finalDataUrl, options.fetchImpl);
        if (materialized.isMaterialized && materialized.blob && materialized.objectUrl) {
          finalDataUrl = materialized.objectUrl;
          objectUrl = materialized.objectUrl;
          storedBlob = materialized.blob;
          mimeType = materialized.mimeType;
          byteSize = materialized.byteSize;
          isMaterialized = true;
        }
      } else if (isMaterialized && finalDataUrl.startsWith('data:')) {
        storedDataUrl = finalDataUrl;
      }

      const ttlMs = isMaterialized ? CHAT_IMAGE_CACHE_TTL_MS : CHAT_IMAGE_UNMATERIALIZED_TTL_MS;
      const expiresAt = now + ttlMs;
      const fileVersion = rawResult.fileVersion;
      const wrappedResult: ChatLocalImagePreviewResult = {
        ...rawResult,
        dataUrl: finalDataUrl,
        alt: alt || undefined,
        ...(fileVersion ? { fileVersion } : {}),
        onLoadFailed: () => {
          if (!canInvalidateEntry()) return;
          rawOnLoadFailed?.();
          if (objectUrl) {
            markObjectUrlCacheEvicted(objectUrl);
          }
          invalidateChatLocalImagePreview(cacheKey, { persist });
        },
      };

      entry.resolved = wrappedResult;
      entry.objectUrl = objectUrl;
      entry.isMaterialized = isMaterialized;
      entry.loaded = isMaterialized;
      entry.expiresAt = expiresAt;
      entry.lastIdbTouchAt = now;
      if (fileVersion) entry.fileVersion = fileVersion;
      entry.lastRevalidatedAt = now;

      if (isEntryInvalidated(entry)) {
        // Explicitly invalidated while in-flight (including after LRU eviction): do not keep alive or persist
        safeRevokeObjectUrl(objectUrl);
        return resolveSupersededLiveResult() ?? wrappedResult;
      }

      const supersededDuringLoad = isEntrySuperseded(entry) || getKeyGen(cacheKey) !== entryGen;
      if (supersededDuringLoad) {
        const liveResult = resolveSupersededLiveResult();
        if (liveResult) {
          safeRevokeObjectUrl(objectUrl);
          return liveResult;
        }
      }
      const evictedDuringLoad = memoryCache.get(cacheKey) !== entry;
      // If LRU-evicted or superseded while in-flight, keep objectUrl valid until mounted consumer
      // retains/releases it or the unretained grace timer expires (no premature revoke).
      trackObjectUrl(objectUrl, evictedDuringLoad || supersededDuringLoad);

      // Only the latest non-invalidated active load token for this key may write to IndexedDB.
      if (!supersededDuringLoad && persist && isMaterialized && (storedBlob || storedDataUrl)) {
        entry.pendingWrite = true;
        const writePromise = writeRecordToIdb(
          {
            key: cacheKey,
            blob: storedBlob,
            dataUrl: storedDataUrl,
            mimeType,
            alt,
            byteSize,
            createdAt: now,
            expiresAt,
            lastAccessedAt: now,
            ...(fileVersion ? { fileVersion } : {}),
            lastRevalidatedAt: now,
          },
          now,
          () => isEntryInvalidated(entry) || getKeyGen(cacheKey) !== entryGen,
          (meta) => { entry.persistedMeta = meta; },
        ).finally(() => {
          entry.pendingWrite = false;
          if (pendingWrites.get(cacheKey) === writePromise) {
            pendingWrites.delete(cacheKey);
          }
          pruneActiveLoadIfDone(cacheKey, entry);
        });
        pendingWrites.set(cacheKey, writePromise);
      }

      return wrappedResult;
    } finally {
      entry.inFlight = false;
      pruneActiveLoadIfDone(cacheKey, entry);
    }
  })().catch((err) => {
    if (memoryCache.get(cacheKey) === entry) {
      evictMemoryEntry(cacheKey, entry);
    }
    throw err;
  });

  entry.promise = pending;
  memoryCache.set(cacheKey, entry);
  enforceMemoryCacheLimit();
  return pending;
}

export async function __flushChatImageCacheWritesForTests(): Promise<void> {
  await Promise.allSettled([...pendingWrites.values(), ...pendingDeletes.values()]);
  await idbMutationChain;
}

export function __clearChatLocalImagePreviewMemoryForTests(): void {
  for (const [key, entry] of memoryCache.entries()) {
    evictMemoryEntry(key, entry);
  }
  memoryCache.clear();
}

export async function __clearChatLocalImagePreviewCacheForTests(): Promise<void> {
  globalClearEpoch += 1;
  activeLoadByKey.clear();
  keyGenerationByKey.clear();
  revalidationInFlightByKey.clear();
  for (const queued of revalidationPendingForceByKey.values()) {
    queued.resolve({ status: 'error' });
  }
  revalidationPendingForceByKey.clear();
  subscribersByKey.clear();
  __clearChatLocalImagePreviewMemoryForTests();
  await Promise.allSettled([...pendingWrites.values(), ...pendingDeletes.values()]);
  await idbMutationChain;
  pendingWrites.clear();
  pendingDeletes.clear();
  for (const [url, rec] of objectUrlRefCounts.entries()) {
    clearUrlGraceTimer(rec);
    safeRevokeObjectUrl(url);
  }
  objectUrlRefCounts.clear();

  if (idbInstance) {
    try {
      await runIdbTx<void>((resolve, reject) => {
        const stores = idbInstance!.objectStoreNames.contains(CHAT_IMAGE_IDB_META_STORE_NAME)
          ? [CHAT_IMAGE_IDB_STORE_NAME, CHAT_IMAGE_IDB_META_STORE_NAME]
          : [CHAT_IMAGE_IDB_STORE_NAME];
        const tx = idbInstance!.transaction(stores, 'readwrite');
        tx.objectStore(CHAT_IMAGE_IDB_STORE_NAME).clear();
        if (idbInstance!.objectStoreNames.contains(CHAT_IMAGE_IDB_META_STORE_NAME)) {
          tx.objectStore(CHAT_IMAGE_IDB_META_STORE_NAME).clear();
        }
        tx.oncomplete = () => resolve();
        tx.onerror = () => reject(tx.error);
        tx.onabort = () => reject(tx.error ?? new Error('idb_clear_aborted'));
        return tx;
      });
    } catch {
      // Ignore
    }
    try { idbInstance.close(); } catch { /* ignore */ }
    idbInstance = null;
  } else if (typeof indexedDB !== 'undefined') {
    const db = await ensureIdbOpen();
    if (db) {
      try {
        await runIdbTx<void>((resolve, reject) => {
          const stores = db.objectStoreNames.contains(CHAT_IMAGE_IDB_META_STORE_NAME)
            ? [CHAT_IMAGE_IDB_STORE_NAME, CHAT_IMAGE_IDB_META_STORE_NAME]
            : [CHAT_IMAGE_IDB_STORE_NAME];
          const tx = db.transaction(stores, 'readwrite');
          tx.objectStore(CHAT_IMAGE_IDB_STORE_NAME).clear();
          if (db.objectStoreNames.contains(CHAT_IMAGE_IDB_META_STORE_NAME)) {
            tx.objectStore(CHAT_IMAGE_IDB_META_STORE_NAME).clear();
          }
          tx.oncomplete = () => resolve();
          tx.onerror = () => reject(tx.error);
          tx.onabort = () => reject(tx.error ?? new Error('idb_clear_aborted'));
          return tx;
        });
      } catch {
        // Ignore
      }
      try { db.close(); } catch { /* ignore */ }
      idbInstance = null;
    }
  }
  idbOpenPromise = null;
  idbDisabledUntilMs = 0;
}

export function __getChatLocalImagePreviewCacheStatsForTests() {
  return {
    memoryCacheSize: memoryCache.size,
    activeLoadCount: activeLoadByKey.size,
    keyGenerationCount: keyGenerationByKey.size,
    revalidationInFlightCount: revalidationInFlightByKey.size,
    revalidationPendingForceCount: revalidationPendingForceByKey.size,
    subscriberCount: subscribersByKey.size,
    pendingWritesCount: pendingWrites.size,
    pendingDeletesCount: pendingDeletes.size,
    objectUrlRefCount: objectUrlRefCounts.size,
  };
}

export const __chatLocalImagePreviewCacheInternals = {
  get: getCachedChatLocalImagePreview,
  peek: peekCachedChatLocalImagePreview,
  revalidate: revalidateCachedChatLocalImagePreview,
  subscribe: subscribeChatLocalImagePreview,
  invalidate: invalidateChatLocalImagePreview,
  markLoaded: markChatLocalImagePreviewLoaded,
  retainUrl: retainChatImagePreviewUrl,
  releaseUrl: releaseChatImagePreviewUrl,
  flushWrites: __flushChatImageCacheWritesForTests,
  getStats: __getChatLocalImagePreviewCacheStatsForTests,
  ttlMs: CHAT_IMAGE_UNMATERIALIZED_TTL_MS,
  persistentTtlMs: CHAT_IMAGE_CACHE_TTL_MS,
  revalidateCooldownMs: CHAT_IMAGE_REVALIDATE_COOLDOWN_MS,
  clearMemory: __clearChatLocalImagePreviewMemoryForTests,
  clearAll: __clearChatLocalImagePreviewCacheForTests,
};
