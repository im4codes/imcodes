import type { ChatLocalImagePreviewResult } from './components/ChatLocalImagePreview.js';
import { IDB_OPEN_TIMEOUT_MS, IDB_TX_TIMEOUT_MS } from '../../shared/scale-limits.js';

/** Persisted local cache TTL for materialized images (at least 48 hours). */
export const CHAT_IMAGE_CACHE_TTL_MS = 48 * 60 * 60 * 1000;

/**
 * Fallback TTL when a streamed preview could only be cached as an unmaterialized
 * server download-handle URL (kept well under the 4h server-side handle TTL).
 */
export const CHAT_IMAGE_UNMATERIALIZED_TTL_MS = 30 * 60 * 1000;

export const CHAT_IMAGE_MEMORY_CACHE_LIMIT = 256;
export const CHAT_IMAGE_IDB_DB_NAME = 'imcodes-chat-image-cache';
export const CHAT_IMAGE_IDB_DB_VERSION = 1;
export const CHAT_IMAGE_IDB_STORE_NAME = 'images';
export const CHAT_IMAGE_IDB_MAX_ENTRIES = 512;
export const CHAT_IMAGE_IDB_MAX_BYTES = 150 * 1024 * 1024;
export const CHAT_IMAGE_IDB_MAX_SINGLE_BYTES = 20 * 1024 * 1024;

const IDB_ACCESS_TOUCH_MIN_INTERVAL_MS = 5 * 60 * 1000;
const IDB_OPEN_RETRY_BACKOFF_MS = 3_000;

interface MemoryCacheEntry {
  promise: Promise<ChatLocalImagePreviewResult>;
  resolved?: ChatLocalImagePreviewResult;
  objectUrl?: string;
  isMaterialized: boolean;
  loaded: boolean;
  createdAt: number;
  expiresAt: number;
  lastIdbTouchAt: number;
  persist: boolean;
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
}

export interface PeekedChatLocalImagePreview {
  result: ChatLocalImagePreviewResult;
  isMaterialized: boolean;
  loaded: boolean;
}

export interface GetChatLocalImagePreviewOptions {
  /** Whether IndexedDB persistence is permitted (must be false for incognito). */
  persist?: boolean;
  /** Attempt to materialize HTTP/stream download URLs into local Blob bytes. */
  materializeStream?: boolean;
  /** Injectable fetch implementation for tests or custom transports. */
  fetchImpl?: typeof fetch;
}

const memoryCache = new Map<string, MemoryCacheEntry>();
const pendingDeletes = new Map<string, Promise<void>>();
const pendingWrites = new Map<string, Promise<void>>();

let idbInstance: IDBDatabase | null = null;
let idbOpenPromise: Promise<IDBDatabase | null> | null = null;
let idbDisabledUntilMs = 0;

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
      req.onupgradeneeded = () => {
        const db = req.result;
        if (!db.objectStoreNames.contains(CHAT_IMAGE_IDB_STORE_NAME)) {
          const store = db.createObjectStore(CHAT_IMAGE_IDB_STORE_NAME, { keyPath: 'key' });
          store.createIndex('lastAccessedAt', 'lastAccessedAt', { unique: false });
          store.createIndex('expiresAt', 'expiresAt', { unique: false });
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

async function readRecordFromIdb(key: string, now: number): Promise<StoredChatImageRecord | null> {
  const db = await ensureIdbOpen(now);
  if (!db) return null;
  try {
    const record = await runIdbTx<StoredChatImageRecord | undefined>((resolve, reject) => {
      const tx = db.transaction(CHAT_IMAGE_IDB_STORE_NAME, 'readonly');
      const store = tx.objectStore(CHAT_IMAGE_IDB_STORE_NAME);
      const req = store.get(key);
      req.onsuccess = () => resolve(req.result as StoredChatImageRecord | undefined);
      req.onerror = () => reject(req.error);
      tx.onerror = () => reject(tx.error);
      tx.onabort = () => reject(tx.error ?? new Error('idb_read_aborted'));
      return tx;
    });
    if (!record) return null;
    if (now > record.expiresAt) {
      void deleteRecordFromIdb(key, now);
      return null;
    }
    return record;
  } catch {
    return null;
  }
}

async function listAllIdbMetadata(db: IDBDatabase): Promise<Array<{ key: string; byteSize: number; expiresAt: number; lastAccessedAt: number }>> {
  return runIdbTx((resolve, reject) => {
    const rows: Array<{ key: string; byteSize: number; expiresAt: number; lastAccessedAt: number }> = [];
    const tx = db.transaction(CHAT_IMAGE_IDB_STORE_NAME, 'readonly');
    const store = tx.objectStore(CHAT_IMAGE_IDB_STORE_NAME);
    const req = store.openCursor();
    req.onsuccess = () => {
      const cursor = req.result;
      if (!cursor) {
        resolve(rows);
        return;
      }
      const val = cursor.value as StoredChatImageRecord;
      rows.push({
        key: val.key,
        byteSize: typeof val.byteSize === 'number' && Number.isFinite(val.byteSize) ? val.byteSize : 0,
        expiresAt: typeof val.expiresAt === 'number' ? val.expiresAt : 0,
        lastAccessedAt: typeof val.lastAccessedAt === 'number' ? val.lastAccessedAt : 0,
      });
      cursor.continue();
    };
    req.onerror = () => reject(req.error);
    tx.onerror = () => reject(tx.error);
    tx.onabort = () => reject(tx.error ?? new Error('idb_scan_aborted'));
    return tx;
  });
}

async function deleteKeysFromIdb(db: IDBDatabase, keys: readonly string[]): Promise<void> {
  if (keys.length === 0) return;
  await runIdbTx<void>((resolve, reject) => {
    const tx = db.transaction(CHAT_IMAGE_IDB_STORE_NAME, 'readwrite');
    const store = tx.objectStore(CHAT_IMAGE_IDB_STORE_NAME);
    for (const key of keys) {
      store.delete(key);
    }
    tx.oncomplete = () => resolve();
    tx.onerror = () => reject(tx.error);
    tx.onabort = () => reject(tx.error ?? new Error('idb_delete_aborted'));
    return tx;
  });
}

async function enforceIdbCapacity(db: IDBDatabase, incomingBytes: number, now: number, forceFraction = 0): Promise<void> {
  const rows = await listAllIdbMetadata(db);
  const toDelete: string[] = [];
  const live: typeof rows = [];
  let totalBytes = 0;

  for (const row of rows) {
    if (now > row.expiresAt) {
      toDelete.push(row.key);
    } else {
      live.push(row);
      totalBytes += row.byteSize;
    }
  }

  live.sort((a, b) => a.lastAccessedAt - b.lastAccessedAt);

  if (forceFraction > 0 && live.length > 0) {
    const targetEvict = Math.max(1, Math.ceil(live.length * forceFraction));
    for (let i = 0; i < targetEvict && live.length > 0; i++) {
      const victim = live.shift()!;
      totalBytes -= victim.byteSize;
      toDelete.push(victim.key);
    }
  }

  while (live.length >= CHAT_IMAGE_IDB_MAX_ENTRIES || (totalBytes + incomingBytes > CHAT_IMAGE_IDB_MAX_BYTES && live.length > 0)) {
    const victim = live.shift()!;
    totalBytes -= victim.byteSize;
    toDelete.push(victim.key);
  }

  await deleteKeysFromIdb(db, toDelete);
}

function isDataCloneError(err: unknown): boolean {
  if (!err || typeof err !== 'object') return false;
  const name = (err as { name?: unknown }).name;
  return name === 'DataCloneError';
}

async function writeRecordToIdb(record: StoredChatImageRecord, now: number): Promise<void> {
  if (record.byteSize > CHAT_IMAGE_IDB_MAX_SINGLE_BYTES) return;
  const db = await ensureIdbOpen(now);
  if (!db) return;

  const putOnce = (rec: StoredChatImageRecord): Promise<void> => runIdbTx<void>((resolve, reject) => {
    const tx = db.transaction(CHAT_IMAGE_IDB_STORE_NAME, 'readwrite');
    const store = tx.objectStore(CHAT_IMAGE_IDB_STORE_NAME);
    store.put(rec);
    tx.oncomplete = () => resolve();
    tx.onerror = () => reject(tx.error);
    tx.onabort = () => reject(tx.error ?? new Error('idb_write_aborted'));
    return tx;
  });

  try {
    await enforceIdbCapacity(db, record.byteSize, now);
    await putOnce(record);
  } catch (err) {
    if (isDataCloneError(err) && record.blob && typeof record.blob.arrayBuffer === 'function') {
      try {
        const bytes = new Uint8Array(await record.blob.arrayBuffer());
        await putOnce({
          key: record.key,
          bytes,
          mimeType: record.mimeType,
          alt: record.alt,
          byteSize: record.byteSize,
          createdAt: record.createdAt,
          expiresAt: record.expiresAt,
          lastAccessedAt: record.lastAccessedAt,
        });
      } catch {
        // Degrade gracefully to memory-only when IndexedDB cannot clone bytes
      }
      return;
    }
    if (isQuotaExceededError(err)) {
      try {
        await enforceIdbCapacity(db, record.byteSize, now, 0.25);
        await putOnce(record);
      } catch {
        // Degrade gracefully when IndexedDB storage stays full
      }
    }
  }
}

async function touchIdbAccess(key: string, now: number): Promise<void> {
  const db = await ensureIdbOpen(now);
  if (!db) return;
  try {
    await runIdbTx<void>((resolve, reject) => {
      const tx = db.transaction(CHAT_IMAGE_IDB_STORE_NAME, 'readwrite');
      const store = tx.objectStore(CHAT_IMAGE_IDB_STORE_NAME);
      const req = store.get(key);
      req.onsuccess = () => {
        const rec = req.result as StoredChatImageRecord | undefined;
        if (rec && now <= rec.expiresAt) {
          rec.lastAccessedAt = now;
          store.put(rec);
        }
      };
      tx.oncomplete = () => resolve();
      tx.onerror = () => reject(tx.error);
      tx.onabort = () => reject(tx.error ?? new Error('idb_touch_aborted'));
      return tx;
    });
  } catch {
    // Non-fatal
  }
}

async function deleteRecordFromIdb(key: string, now: number = Date.now()): Promise<void> {
  const db = await ensureIdbOpen(now);
  if (!db) return;
  try {
    await deleteKeysFromIdb(db, [key]);
  } catch {
    // Non-fatal
  }
}

function evictMemoryEntry(cacheKey: string, entry: MemoryCacheEntry | undefined): void {
  memoryCache.delete(cacheKey);
  if (entry?.objectUrl) {
    safeRevokeObjectUrl(entry.objectUrl);
  }
}

function enforceMemoryCacheLimit(): void {
  while (memoryCache.size > CHAT_IMAGE_MEMORY_CACHE_LIMIT) {
    const oldestKey = memoryCache.keys().next().value;
    if (typeof oldestKey !== 'string') break;
    const oldestEntry = memoryCache.get(oldestKey);
    evictMemoryEntry(oldestKey, oldestEntry);
  }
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
): PeekedChatLocalImagePreview | undefined {
  const existing = memoryCache.get(cacheKey);
  if (!existing) return undefined;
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
    void touchIdbAccess(cacheKey, now);
  }

  return {
    result: existing.resolved,
    isMaterialized: existing.isMaterialized,
    loaded: existing.loaded,
  };
}

export function markChatLocalImagePreviewLoaded(cacheKey: string): void {
  const existing = memoryCache.get(cacheKey);
  if (existing) {
    existing.loaded = true;
  }
}

export function invalidateChatLocalImagePreview(cacheKey: string): void {
  const existing = memoryCache.get(cacheKey);
  evictMemoryEntry(cacheKey, existing);
  const inflightWrite = pendingWrites.get(cacheKey);
  const delPromise = (inflightWrite ? inflightWrite.catch(() => {}) : Promise.resolve())
    .then(() => deleteRecordFromIdb(cacheKey))
    .finally(() => {
      if (pendingDeletes.get(cacheKey) === delPromise) {
        pendingDeletes.delete(cacheKey);
      }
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
  if (existing && now <= existing.expiresAt) {
    memoryCache.delete(cacheKey);
    memoryCache.set(cacheKey, existing);
    return existing.promise;
  }
  if (existing) {
    evictMemoryEntry(cacheKey, existing);
  }

  const entry: MemoryCacheEntry = {
    promise: Promise.resolve({ dataUrl: '' }),
    isMaterialized: false,
    loaded: false,
    createdAt: now,
    expiresAt: now + CHAT_IMAGE_CACHE_TTL_MS,
    lastIdbTouchAt: now,
    persist,
  };

  const pending = (async (): Promise<ChatLocalImagePreviewResult> => {
    const inflightWrite = pendingWrites.get(cacheKey);
    if (inflightWrite) {
      await inflightWrite.catch(() => {});
    }
    const inflightDelete = pendingDeletes.get(cacheKey);
    if (inflightDelete) {
      await inflightDelete.catch(() => {});
    }

    if (persist) {
      const stored = await readRecordFromIdb(cacheKey, now);
      if (stored) {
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
          const result: ChatLocalImagePreviewResult = {
            dataUrl: restoredDataUrl,
            alt: stored.alt,
            onLoadFailed: () => invalidateChatLocalImagePreview(cacheKey),
          };
          entry.resolved = result;
          entry.objectUrl = restoredObjectUrl;
          entry.isMaterialized = true;
          entry.loaded = true;
          entry.createdAt = stored.createdAt;
          entry.expiresAt = stored.expiresAt;
          entry.lastIdbTouchAt = now;
          if (now - stored.lastAccessedAt >= IDB_ACCESS_TOUCH_MIN_INTERVAL_MS) {
            void touchIdbAccess(cacheKey, now);
          }
          return result;
        }
      }
    }

    const rawResult = await load();
    const rawOnLoadFailed = rawResult.onLoadFailed;
    const alt = rawResult.alt ?? '';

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
    const wrappedResult: ChatLocalImagePreviewResult = {
      ...rawResult,
      dataUrl: finalDataUrl,
      alt: alt || undefined,
      onLoadFailed: () => {
        rawOnLoadFailed?.();
        invalidateChatLocalImagePreview(cacheKey);
      },
    };

    entry.resolved = wrappedResult;
    entry.objectUrl = objectUrl;
    entry.isMaterialized = isMaterialized;
    entry.loaded = isMaterialized;
    entry.expiresAt = expiresAt;
    entry.lastIdbTouchAt = now;

    // If invalidated while loading, discard without writing stale data to IDB
    if (memoryCache.get(cacheKey) !== entry) {
      safeRevokeObjectUrl(objectUrl);
      return wrappedResult;
    }

    if (persist && isMaterialized && (storedBlob || storedDataUrl)) {
      const writePromise = writeRecordToIdb({
        key: cacheKey,
        blob: storedBlob,
        dataUrl: storedDataUrl,
        mimeType,
        alt,
        byteSize,
        createdAt: now,
        expiresAt,
        lastAccessedAt: now,
      }, now).finally(() => {
        if (pendingWrites.get(cacheKey) === writePromise) {
          pendingWrites.delete(cacheKey);
        }
      });
      pendingWrites.set(cacheKey, writePromise);
    }

    return wrappedResult;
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

export function __clearChatLocalImagePreviewMemoryForTests(): void {
  for (const [key, entry] of memoryCache.entries()) {
    evictMemoryEntry(key, entry);
  }
  memoryCache.clear();
}

export async function __clearChatLocalImagePreviewCacheForTests(): Promise<void> {
  __clearChatLocalImagePreviewMemoryForTests();
  await Promise.allSettled([...pendingWrites.values(), ...pendingDeletes.values()]);
  pendingWrites.clear();
  pendingDeletes.clear();
  if (idbInstance) {
    try {
      await runIdbTx<void>((resolve, reject) => {
        const tx = idbInstance!.transaction(CHAT_IMAGE_IDB_STORE_NAME, 'readwrite');
        tx.objectStore(CHAT_IMAGE_IDB_STORE_NAME).clear();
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
          const tx = db.transaction(CHAT_IMAGE_IDB_STORE_NAME, 'readwrite');
          tx.objectStore(CHAT_IMAGE_IDB_STORE_NAME).clear();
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

export const __chatLocalImagePreviewCacheInternals = {
  get: getCachedChatLocalImagePreview,
  peek: peekCachedChatLocalImagePreview,
  invalidate: invalidateChatLocalImagePreview,
  markLoaded: markChatLocalImagePreviewLoaded,
  ttlMs: CHAT_IMAGE_UNMATERIALIZED_TTL_MS,
  persistentTtlMs: CHAT_IMAGE_CACHE_TTL_MS,
  clearMemory: __clearChatLocalImagePreviewMemoryForTests,
  clearAll: __clearChatLocalImagePreviewCacheForTests,
};
