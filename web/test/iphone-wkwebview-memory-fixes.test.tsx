/** @vitest-environment jsdom */
import 'fake-indexeddb/auto';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, cleanup, fireEvent, render, renderHook, waitFor } from '@testing-library/preact';
import {
  CHAT_IMAGE_CACHE_TTL_MS,
  CHAT_IMAGE_IDB_DB_NAME,
  CHAT_IMAGE_IDB_DB_VERSION,
  CHAT_IMAGE_IDB_META_PRESENCE_PREFIX,
  CHAT_IMAGE_IDB_META_STORE_NAME,
  CHAT_IMAGE_IDB_STORE_NAME,
  CHAT_IMAGE_MOBILE_BACKGROUND_TRIM_LIMIT,
  CHAT_IMAGE_MOBILE_MEMORY_CACHE_LIMIT,
  __clearChatLocalImagePreviewCacheForTests,
  __clearChatLocalImagePreviewMemoryForTests,
  __flushChatImageCacheWritesForTests,
  getCachedChatLocalImagePreview,
  peekCachedChatLocalImagePreview,
  releaseChatImagePreviewUrl,
  retainChatImagePreviewUrl,
  revalidateCachedChatLocalImagePreview,
} from '../src/chat-image-preview-cache.js';
import {
  ChatVisibilityContext,
  isUniqueChatUploadPath,
  shouldRevalidateImagePathForText,
} from '../src/util/chat-visibility-context.js';
import {
  __getChatDateTimeFormatterCacheSizeForTests,
  __resetChatDateTimeFormatterCacheForTests,
  formatChatMediumDateTime,
  formatChatMonthDayTime,
  formatChatShortTime,
} from '../src/util/chat-datetime.js';
import {
  ChatMarkdown,
  __getChatMarkdownCacheSizeForTests,
  __resetChatMarkdownCacheForTests,
} from '../src/components/ChatMarkdown.js';
import { ChatLocalImagePreview } from '../src/components/ChatLocalImagePreview.js';
import {
  ChatView,
  __getIncrementalViewModelCacheSizeForTests,
  __resetIncrementalViewModelCacheForTests,
} from '../src/components/ChatView.js';
import { useIosNativePasteOverlay } from '../src/hooks/useIosNativePasteOverlay.js';
import {
  __resetTimelineCacheForTests,
  ingestTimelineEventForCache,
  useTimeline,
} from '../src/hooks/useTimeline.js';
import * as nativePlatform from '../src/native-platform.js';
import * as iosPasteControl from '../src/util/ios-paste-control.js';

vi.mock('react-i18next', () => ({
  useTranslation: () => ({
    t: (key: string, fallback?: string) => (typeof fallback === 'string' ? fallback : key),
    i18n: { language: 'en', resolvedLanguage: 'en' },
  }),
}));

describe('iPhone WKWebView memory & IO fixes (tsk_ca3cc19f65)', () => {
  beforeEach(async () => {
    vi.restoreAllMocks();
    await __clearChatLocalImagePreviewCacheForTests();
    __resetChatMarkdownCacheForTests();
    __resetIncrementalViewModelCacheForTests();
    __resetChatDateTimeFormatterCacheForTests();
  });

  afterEach(async () => {
    cleanup();
    vi.restoreAllMocks();
    await __clearChatLocalImagePreviewCacheForTests();
  });

  it('upgrades IDB v1->v2 losslessly, never touches images store on touch/revalidate, scans only image_meta, and handles missing image_meta', async () => {
    expect(CHAT_IMAGE_IDB_DB_VERSION).toBe(2);
    expect(CHAT_IMAGE_MOBILE_MEMORY_CACHE_LIMIT).toBe(16);
    expect(CHAT_IMAGE_MOBILE_BACKGROUND_TRIM_LIMIT).toBe(6);

    const t0 = 1_700_000_000_000;
    const keyV1 = 'server:s1\0/repo/v1.png';

    // 1. Delete any prior DB opened by beforeEach, then seed a real v1 IndexedDB database (without image_meta store).
    await new Promise<void>((resolve, reject) => {
      const delReq = indexedDB.deleteDatabase(CHAT_IMAGE_IDB_DB_NAME);
      delReq.onsuccess = () => resolve();
      delReq.onerror = () => reject(delReq.error);
      delReq.onblocked = () => resolve();
    });
    await new Promise<void>((resolve, reject) => {
      const req = indexedDB.open(CHAT_IMAGE_IDB_DB_NAME, 1);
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
        const tx = db.transaction(CHAT_IMAGE_IDB_STORE_NAME, 'readwrite');
        tx.objectStore(CHAT_IMAGE_IDB_STORE_NAME).put({
          key: keyV1,
          dataUrl: 'data:image/png;base64,VjE=',
          mimeType: 'image/png',
          alt: 'v1.png',
          byteSize: 128,
          createdAt: t0,
          expiresAt: t0 + CHAT_IMAGE_CACHE_TTL_MS,
          lastAccessedAt: t0,
          fileVersion: '128:100',
          lastRevalidatedAt: t0,
        });
        tx.oncomplete = () => { db.close(); resolve(); };
        tx.onerror = () => { db.close(); reject(tx.error); };
      };
      req.onerror = () => reject(req.error);
    });

    // 2. Reading via cache opens v2, migrates scalar metadata into image_meta (no payload bytes), and restores preview.
    const restored = await getCachedChatLocalImagePreview(
      keyV1,
      async () => { throw new Error('must_restore_from_v1_migrated_idb'); },
      t0 + 1_000,
    );
    expect(restored.dataUrl).toBe('data:image/png;base64,VjE=');

    const db = await new Promise<IDBDatabase>((resolve, reject) => {
      const req = indexedDB.open(CHAT_IMAGE_IDB_DB_NAME, CHAT_IMAGE_IDB_DB_VERSION);
      req.onsuccess = () => resolve(req.result);
      req.onerror = () => reject(req.error);
    });
    expect(db.objectStoreNames.contains(CHAT_IMAGE_IDB_META_STORE_NAME)).toBe(true);
    const migratedMeta = await new Promise<Record<string, unknown> | undefined>((resolve, reject) => {
      const tx = db.transaction(CHAT_IMAGE_IDB_META_STORE_NAME, 'readonly');
      const req = tx.objectStore(CHAT_IMAGE_IDB_META_STORE_NAME).get(keyV1);
      req.onsuccess = () => resolve(req.result as Record<string, unknown> | undefined);
      req.onerror = () => reject(req.error);
    });
    expect(migratedMeta).toMatchObject({
      key: keyV1,
      byteSize: 128,
      fileVersion: '128:100',
      lastRevalidatedAt: t0,
    });
    expect(migratedMeta?.dataUrl).toBeUndefined();
    expect(migratedMeta?.blob).toBeUndefined();
    expect(migratedMeta?.bytes).toBeUndefined();

    // 3. Spy on IDBDatabase.transaction and IDBObjectStore.openCursor.
    const txLog: Array<{ stores: string[]; mode: IDBTransactionMode | undefined }> = [];
    const cursorStoresLog: string[] = [];
    const origTx = IDBDatabase.prototype.transaction;
    const origOpenCursor = IDBObjectStore.prototype.openCursor;
    vi.spyOn(IDBDatabase.prototype, 'transaction').mockImplementation(function (this: IDBDatabase, storeNames, mode, options) {
      const names = Array.isArray(storeNames) ? [...storeNames] : [storeNames];
      txLog.push({ stores: names, mode });
      return origTx.call(this, storeNames, mode, options);
    });
    vi.spyOn(IDBObjectStore.prototype, 'openCursor').mockImplementation(function (this: IDBObjectStore, query, direction) {
      cursorStoresLog.push(this.name);
      return origOpenCursor.call(this, query, direction);
    });

    // 3a. touchIdbAccess (triggered by peek after >5min) touches ONLY image_meta.
    txLog.length = 0;
    peekCachedChatLocalImagePreview(keyV1, t0 + 10 * 60 * 1000);
    await __flushChatImageCacheWritesForTests();
    expect(txLog.length).toBeGreaterThan(0);
    expect(txLog.every((tx) => tx.stores.length === 1 && tx.stores[0] === CHAT_IMAGE_IDB_META_STORE_NAME)).toBe(true);

    // 3b. persistIdbRevalidationMeta (unchanged revalidate) touches ONLY image_meta.
    txLog.length = 0;
    const rev = await revalidateCachedChatLocalImagePreview(
      keyV1,
      async () => ({ status: 'unchanged', fileVersion: '128:100' }),
      t0 + 11 * 60 * 1000,
      { force: true },
    );
    expect(rev.status).toBe('not_modified');
    await __flushChatImageCacheWritesForTests();
    expect(txLog.length).toBeGreaterThan(0);
    expect(txLog.every((tx) => tx.stores.length === 1 && tx.stores[0] === CHAT_IMAGE_IDB_META_STORE_NAME)).toBe(true);

    // 3c. Writing a new entry scans cursor ONLY on image_meta (never images).
    cursorStoresLog.length = 0;
    await getCachedChatLocalImagePreview(
      'server:s1\0/repo/v2.png',
      async () => ({ dataUrl: 'data:image/png;base64,VjI=', alt: 'v2.png' }),
      t0 + 12 * 60 * 1000,
    );
    await __flushChatImageCacheWritesForTests();
    expect(cursorStoresLog.length).toBeGreaterThan(0);
    expect(cursorStoresLog.every((name) => name === CHAT_IMAGE_IDB_META_STORE_NAME)).toBe(true);

    // 4. Missing image_meta row is repaired ONLY via image_meta from authoritative persisted scalar snapshot (ZERO images transactions — neither readonly nor readwrite).
    await new Promise<void>((resolve, reject) => {
      const tx = db.transaction(CHAT_IMAGE_IDB_META_STORE_NAME, 'readwrite');
      tx.objectStore(CHAT_IMAGE_IDB_META_STORE_NAME).delete(keyV1);
      tx.oncomplete = () => resolve();
      tx.onerror = () => reject(tx.error);
    });
    txLog.length = 0;
    await revalidateCachedChatLocalImagePreview(
      keyV1,
      async () => ({ notModified: true, fileVersion: '128:100' }),
      t0 + 13 * 60 * 1000,
      { force: true },
    );
    await __flushChatImageCacheWritesForTests();
    expect(txLog.length).toBeGreaterThan(0);
    expect(txLog.every((tx) => tx.stores.length === 1 && tx.stores[0] === CHAT_IMAGE_IDB_META_STORE_NAME)).toBe(true);
    const repairedMeta = await new Promise<Record<string, unknown> | undefined>((resolve, reject) => {
      const tx = db.transaction(CHAT_IMAGE_IDB_META_STORE_NAME, 'readonly');
      const req = tx.objectStore(CHAT_IMAGE_IDB_META_STORE_NAME).get(keyV1);
      req.onsuccess = () => resolve(req.result as Record<string, unknown> | undefined);
      req.onerror = () => reject(req.error);
    });
    expect(repairedMeta).toMatchObject({
      key: keyV1,
      byteSize: 128,
      createdAt: t0,
      expiresAt: t0 + CHAT_IMAGE_CACHE_TTL_MS,
      fileVersion: '128:100',
      lastRevalidatedAt: t0 + 13 * 60 * 1000,
    });

    // 4a. touchIdbAccess (via peek) with missing image_meta also touches ONLY image_meta (ZERO images tx) and preserves real byteSize/TTL.
    await new Promise<void>((resolve, reject) => {
      const tx = db.transaction(CHAT_IMAGE_IDB_META_STORE_NAME, 'readwrite');
      tx.objectStore(CHAT_IMAGE_IDB_META_STORE_NAME).delete(keyV1);
      tx.oncomplete = () => resolve();
      tx.onerror = () => reject(tx.error);
    });
    txLog.length = 0;
    peekCachedChatLocalImagePreview(keyV1, t0 + 20 * 60 * 1000);
    await __flushChatImageCacheWritesForTests();
    expect(txLog.length).toBeGreaterThan(0);
    expect(txLog.every((tx) => tx.stores.length === 1 && tx.stores[0] === CHAT_IMAGE_IDB_META_STORE_NAME)).toBe(true);
    const touchRepairedMeta = await new Promise<Record<string, unknown> | undefined>((resolve, reject) => {
      const tx = db.transaction(CHAT_IMAGE_IDB_META_STORE_NAME, 'readonly');
      const req = tx.objectStore(CHAT_IMAGE_IDB_META_STORE_NAME).get(keyV1);
      req.onsuccess = () => resolve(req.result as Record<string, unknown> | undefined);
      req.onerror = () => reject(req.error);
    });
    expect(touchRepairedMeta).toMatchObject({
      key: keyV1,
      byteSize: 128,
      createdAt: t0,
      expiresAt: t0 + CHAT_IMAGE_CACHE_TTL_MS,
      fileVersion: '128:100',
      lastAccessedAt: t0 + 20 * 60 * 1000,
    });

    // Cold read after missing image_meta restores the image and repairs image_meta via the normal read path.
    await new Promise<void>((resolve, reject) => {
      const tx = db.transaction(CHAT_IMAGE_IDB_META_STORE_NAME, 'readwrite');
      tx.objectStore(CHAT_IMAGE_IDB_META_STORE_NAME).delete(keyV1);
      tx.oncomplete = () => resolve();
      tx.onerror = () => reject(tx.error);
    });
    __clearChatLocalImagePreviewMemoryForTests();
    const afterMissingMeta = await getCachedChatLocalImagePreview(
      keyV1,
      async () => { throw new Error('must_still_restore_image'); },
      t0 + 21 * 60 * 1000,
    );
    await __flushChatImageCacheWritesForTests();
    expect(afterMissingMeta.dataUrl).toBe('data:image/png;base64,VjE=');
    const readRepairedMeta = await new Promise<Record<string, unknown> | undefined>((resolve, reject) => {
      const tx = db.transaction(CHAT_IMAGE_IDB_META_STORE_NAME, 'readonly');
      const req = tx.objectStore(CHAT_IMAGE_IDB_META_STORE_NAME).get(keyV1);
      req.onsuccess = () => resolve(req.result as Record<string, unknown> | undefined);
      req.onerror = () => reject(req.error);
    });
    expect(readRepairedMeta).toMatchObject({
      key: keyV1,
      byteSize: 128,
      createdAt: t0,
      expiresAt: t0 + CHAT_IMAGE_CACHE_TTL_MS,
    });

    // 4b. Memory-only entry (no images row) never opens images and never creates an orphan image_meta row on touch/revalidate.
    const memOnlyKey = 'server:s1\0/repo/mem-only.png';
    await getCachedChatLocalImagePreview(
      memOnlyKey,
      async () => ({ dataUrl: 'data:image/png;base64,TU0=', alt: 'mem-only.png' }),
      t0 + 22 * 60 * 1000,
      { persist: false },
    );
    txLog.length = 0;
    peekCachedChatLocalImagePreview(memOnlyKey, t0 + 32 * 60 * 1000);
    await revalidateCachedChatLocalImagePreview(
      memOnlyKey,
      async () => ({ notModified: true, fileVersion: '4:1' }),
      t0 + 33 * 60 * 1000,
      { force: true, persist: false },
    );
    await __flushChatImageCacheWritesForTests();
    expect(txLog.some((tx) => tx.stores.includes(CHAT_IMAGE_IDB_STORE_NAME))).toBe(false);
    const orphanMeta = await new Promise<Record<string, unknown> | undefined>((resolve, reject) => {
      const tx = db.transaction(CHAT_IMAGE_IDB_META_STORE_NAME, 'readonly');
      const req = tx.objectStore(CHAT_IMAGE_IDB_META_STORE_NAME).get(memOnlyKey);
      req.onsuccess = () => resolve(req.result as Record<string, unknown> | undefined);
      req.onerror = () => reject(req.error);
    });
    expect(orphanMeta).toBeUndefined();

    // 4c. Expired entry with missing image_meta neither opens images nor resurrects image_meta on touch/revalidate; normal read cleans up both stores.
    const expiredKey = 'server:s1\0/repo/expired-missing-meta.png';
    await getCachedChatLocalImagePreview(
      expiredKey,
      async () => ({ dataUrl: 'data:image/png;base64,RVg=', alt: 'expired.png' }),
      t0,
    );
    await __flushChatImageCacheWritesForTests();
    await new Promise<void>((resolve, reject) => {
      const tx = db.transaction(CHAT_IMAGE_IDB_META_STORE_NAME, 'readwrite');
      tx.objectStore(CHAT_IMAGE_IDB_META_STORE_NAME).delete(expiredKey);
      tx.oncomplete = () => resolve();
      tx.onerror = () => reject(tx.error);
    });
    const afterExpiryNow = t0 + CHAT_IMAGE_CACHE_TTL_MS + 10_000;
    txLog.length = 0;
    peekCachedChatLocalImagePreview(expiredKey, afterExpiryNow);
    await revalidateCachedChatLocalImagePreview(
      expiredKey,
      async () => ({ notModified: true, fileVersion: '64:1' }),
      afterExpiryNow,
      { force: true },
    );
    await __flushChatImageCacheWritesForTests();
    expect(txLog.some((tx) => tx.stores.includes(CHAT_IMAGE_IDB_STORE_NAME))).toBe(false);
    const resurrectedMeta = await new Promise<Record<string, unknown> | undefined>((resolve, reject) => {
      const tx = db.transaction(CHAT_IMAGE_IDB_META_STORE_NAME, 'readonly');
      const req = tx.objectStore(CHAT_IMAGE_IDB_META_STORE_NAME).get(expiredKey);
      req.onsuccess = () => resolve(req.result as Record<string, unknown> | undefined);
      req.onerror = () => reject(req.error);
    });
    expect(resurrectedMeta).toBeUndefined();
    __clearChatLocalImagePreviewMemoryForTests();
    await getCachedChatLocalImagePreview(
      expiredKey,
      async () => ({ dataUrl: 'https://example.com/fresh.png', alt: 'new.png' }),
      afterExpiryNow,
    );
    await __flushChatImageCacheWritesForTests();
    const expiredRows = await new Promise<{ img: unknown; meta: unknown }>((resolve, reject) => {
      const tx = db.transaction([CHAT_IMAGE_IDB_STORE_NAME, CHAT_IMAGE_IDB_META_STORE_NAME], 'readonly');
      const imgReq = tx.objectStore(CHAT_IMAGE_IDB_STORE_NAME).get(expiredKey);
      const metaReq = tx.objectStore(CHAT_IMAGE_IDB_META_STORE_NAME).get(expiredKey);
      tx.oncomplete = () => resolve({ img: imgReq.result, meta: metaReq.result });
      tx.onerror = () => reject(tx.error);
    });
    expect(expiredRows.img).toBeUndefined();
    expect(expiredRows.meta).toBeUndefined();

    // 4d. Cross-window eviction/deletion via an independent IDB connection (images + image_meta + presence marker)
    // leaves original window memory intact; subsequent peek/touch AND revalidate MUST NOT resurrect orphan metadata
    // and MUST NOT open `images`.
    const crossTabKey = 'server:s1\0/repo/cross-tab-evicted.png';
    await getCachedChatLocalImagePreview(
      crossTabKey,
      async () => ({ dataUrl: 'data:image/png;base64,Q1Q=', alt: 'ct.png', fileVersion: '4:ct' }),
      t0 + 40 * 60 * 1000,
    );
    await __flushChatImageCacheWritesForTests();
    const otherConn = await new Promise<IDBDatabase>((resolve, reject) => {
      const req = indexedDB.open(CHAT_IMAGE_IDB_DB_NAME, CHAT_IMAGE_IDB_DB_VERSION);
      req.onsuccess = () => resolve(req.result);
      req.onerror = () => reject(req.error);
    });
    await new Promise<void>((resolve, reject) => {
      const tx = otherConn.transaction([CHAT_IMAGE_IDB_STORE_NAME, CHAT_IMAGE_IDB_META_STORE_NAME], 'readwrite');
      tx.objectStore(CHAT_IMAGE_IDB_STORE_NAME).delete(crossTabKey);
      const metaStore = tx.objectStore(CHAT_IMAGE_IDB_META_STORE_NAME);
      metaStore.delete(crossTabKey);
      metaStore.delete(`${CHAT_IMAGE_IDB_META_PRESENCE_PREFIX}${crossTabKey}`);
      tx.oncomplete = () => resolve();
      tx.onerror = () => reject(tx.error);
    });
    otherConn.close();

    txLog.length = 0;
    peekCachedChatLocalImagePreview(crossTabKey, t0 + 46 * 60 * 1000);
    await __flushChatImageCacheWritesForTests();
    expect(txLog.length).toBeGreaterThan(0);
    expect(txLog.every((tx) => tx.stores.length === 1 && tx.stores[0] === CHAT_IMAGE_IDB_META_STORE_NAME)).toBe(true);

    txLog.length = 0;
    await revalidateCachedChatLocalImagePreview(
      crossTabKey,
      async () => ({ notModified: true, fileVersion: '4:ct' }),
      t0 + 47 * 60 * 1000,
      { force: true },
    );
    await __flushChatImageCacheWritesForTests();
    expect(txLog.length).toBeGreaterThan(0);
    expect(txLog.every((tx) => tx.stores.length === 1 && tx.stores[0] === CHAT_IMAGE_IDB_META_STORE_NAME)).toBe(true);

    const crossTabRows = await new Promise<{ img: unknown; meta: unknown; presence: unknown }>((resolve, reject) => {
      const tx = db.transaction([CHAT_IMAGE_IDB_STORE_NAME, CHAT_IMAGE_IDB_META_STORE_NAME], 'readonly');
      const imgReq = tx.objectStore(CHAT_IMAGE_IDB_STORE_NAME).get(crossTabKey);
      const metaReq = tx.objectStore(CHAT_IMAGE_IDB_META_STORE_NAME).get(crossTabKey);
      const presenceReq = tx.objectStore(CHAT_IMAGE_IDB_META_STORE_NAME).get(`${CHAT_IMAGE_IDB_META_PRESENCE_PREFIX}${crossTabKey}`);
      tx.oncomplete = () => resolve({ img: imgReq.result, meta: metaReq.result, presence: presenceReq.result });
      tx.onerror = () => reject(tx.error);
    });
    expect(crossTabRows.img).toBeUndefined();
    expect(crossTabRows.meta).toBeUndefined();
    expect(crossTabRows.presence).toBeUndefined();

    // 4e. Cold read interleaved with cross-window eviction between readonly fetch and queued repair
    // MUST check images.getKey inside the repair tx and MUST NOT resurrect image_meta or presence.
    const interleaveKey = 'server:s1\0/repo/interleave-evicted.png';
    await new Promise<void>((resolve, reject) => {
      const tx = db.transaction([CHAT_IMAGE_IDB_STORE_NAME, CHAT_IMAGE_IDB_META_STORE_NAME], 'readwrite');
      tx.objectStore(CHAT_IMAGE_IDB_STORE_NAME).put({
        key: interleaveKey,
        dataUrl: 'data:image/png;base64,SU5U',
        mimeType: 'image/png',
        alt: 'int.png',
        byteSize: 3,
        createdAt: t0,
        expiresAt: t0 + CHAT_IMAGE_CACHE_TTL_MS,
        lastAccessedAt: t0 + 50 * 60 * 1000,
        fileVersion: '3:int',
        lastRevalidatedAt: t0,
      });
      // Seed presence marker only (missing main image_meta row so cold read schedules repair).
      tx.objectStore(CHAT_IMAGE_IDB_META_STORE_NAME).put({
        key: `${CHAT_IMAGE_IDB_META_PRESENCE_PREFIX}${interleaveKey}`,
        byteSize: 0,
        createdAt: t0,
        expiresAt: t0 + CHAT_IMAGE_CACHE_TTL_MS,
        lastAccessedAt: 0,
      });
      tx.oncomplete = () => resolve();
      tx.onerror = () => reject(tx.error);
    });
    const evictConn = await new Promise<IDBDatabase>((resolve, reject) => {
      const req = indexedDB.open(CHAT_IMAGE_IDB_DB_NAME, CHAT_IMAGE_IDB_DB_VERSION);
      req.onsuccess = () => resolve(req.result);
      req.onerror = () => reject(req.error);
    });
    let injectedEviction = false;
    const prevMockImpl = IDBDatabase.prototype.transaction;
    vi.spyOn(IDBDatabase.prototype, 'transaction').mockImplementation(function (this: IDBDatabase, storeNames, mode, options) {
      const names = Array.isArray(storeNames) ? [...storeNames] : [storeNames];
      const tx = prevMockImpl.call(this, storeNames, mode, options);
      if (
        !injectedEviction
        && this !== evictConn
        && mode === 'readonly'
        && names.includes(CHAT_IMAGE_IDB_STORE_NAME)
        && names.includes(CHAT_IMAGE_IDB_META_STORE_NAME)
      ) {
        injectedEviction = true;
        // Queue atomic cross-window deletion immediately after the readonly tx starts so it commits
        // strictly before the asynchronously queued repair tx executes.
        const delTx = prevMockImpl.call(evictConn, [CHAT_IMAGE_IDB_STORE_NAME, CHAT_IMAGE_IDB_META_STORE_NAME], 'readwrite');
        delTx.objectStore(CHAT_IMAGE_IDB_STORE_NAME).delete(interleaveKey);
        const delMeta = delTx.objectStore(CHAT_IMAGE_IDB_META_STORE_NAME);
        delMeta.delete(interleaveKey);
        delMeta.delete(`${CHAT_IMAGE_IDB_META_PRESENCE_PREFIX}${interleaveKey}`);
      }
      return tx;
    });
    __clearChatLocalImagePreviewMemoryForTests();
    await getCachedChatLocalImagePreview(
      interleaveKey,
      async () => { throw new Error('must_read_pre_eviction_snapshot'); },
      t0 + 51 * 60 * 1000,
    );
    await __flushChatImageCacheWritesForTests();
    expect(injectedEviction).toBe(true);
    const interleaveRows = await new Promise<{ img: unknown; meta: unknown; presence: unknown }>((resolve, reject) => {
      const tx = prevMockImpl.call(evictConn, [CHAT_IMAGE_IDB_STORE_NAME, CHAT_IMAGE_IDB_META_STORE_NAME], 'readonly');
      const imgReq = tx.objectStore(CHAT_IMAGE_IDB_STORE_NAME).get(interleaveKey);
      const metaReq = tx.objectStore(CHAT_IMAGE_IDB_META_STORE_NAME).get(interleaveKey);
      const presenceReq = tx.objectStore(CHAT_IMAGE_IDB_META_STORE_NAME).get(`${CHAT_IMAGE_IDB_META_PRESENCE_PREFIX}${interleaveKey}`);
      tx.oncomplete = () => resolve({ img: imgReq.result, meta: metaReq.result, presence: presenceReq.result });
      tx.onerror = () => reject(tx.error);
    });
    evictConn.close();
    expect(interleaveRows.img).toBeUndefined();
    expect(interleaveRows.meta).toBeUndefined();
    expect(interleaveRows.presence).toBeUndefined();
    db.close();
  });

  it('keeps retained objectUrls alive across tighter mobile LRU eviction', async () => {
    vi.spyOn(nativePlatform, 'isConstrainedMobileRuntime').mockReturnValue(true);
    const createdUrls: string[] = [];
    const revokedUrls: string[] = [];
    let seq = 0;
    vi.stubGlobal('URL', Object.assign(URL, {
      createObjectURL: vi.fn(() => {
        const u = `blob:mock-${++seq}`;
        createdUrls.push(u);
        return u;
      }),
      revokeObjectURL: vi.fn((u: string) => {
        revokedUrls.push(u);
      }),
    }));

    const blobUrl = 'blob:mock-retained-1';
    retainChatImagePreviewUrl(blobUrl);
    for (let i = 0; i < 20; i++) {
      await getCachedChatLocalImagePreview(
        `server:s1\0/repo/m-${i}.png`,
        async () => ({ dataUrl: `data:image/png;base64,AA${i}`, alt: `${i}.png` }),
        1_700_000_000_000 + i,
      );
    }
    window.dispatchEvent(new Event('imcodes:background-trim'));
    expect(revokedUrls).not.toContain(blobUrl);
    releaseChatImagePreviewUrl(blobUrl);
  });

  it('prevents bare-basename collision revalidation for unique upload paths while preserving workspace basenames', () => {
    expect(isUniqueChatUploadPath('/home/u/.imcodes/uploads/abc/image.png')).toBe(true);
    expect(isUniqueChatUploadPath('C:\\Users\\u\\.imcodes\\node\\uploads\\xyz\\03.png')).toBe(true);
    expect(isUniqueChatUploadPath('/repo/live-shot.png')).toBe(false);

    // Colliding generic basenames inside uploads must NOT match bare basename text.
    expect(shouldRevalidateImagePathForText('/home/u/.imcodes/uploads/abc/image.png', 'uploaded another image.png')).toBe(false);
    expect(shouldRevalidateImagePathForText('C:\\Users\\u\\.imcodes\\node\\uploads\\xyz\\03.png', 'check 03.png')).toBe(false);
    // Exact full path match DOES revalidate (even across slash normalization and trailing sentence punctuation).
    expect(shouldRevalidateImagePathForText('/home/u/.imcodes/uploads/abc/image.png', 'updated /home/u/.imcodes/uploads/abc/image.png')).toBe(true);
    expect(shouldRevalidateImagePathForText('/home/u/.imcodes/uploads/batch/image.png', 'updated /home/u/.imcodes/uploads/batch/image.png.')).toBe(true);
    expect(shouldRevalidateImagePathForText('/home/u/.imcodes/uploads/batch/image.png', 'see [shot](/home/u/.imcodes/uploads/batch/image.png)')).toBe(true);
    expect(shouldRevalidateImagePathForText('C:\\Users\\u\\.imcodes\\node\\uploads\\xyz\\03.png', 'updated C:/Users/u/.imcodes/node/uploads/xyz/03.png')).toBe(true);
    // Shared-prefix lookalikes, CJK continuations, and spaced Markdown/backtick destinations MUST NOT match unique upload paths.
    expect(shouldRevalidateImagePathForText('/home/u/.imcodes/uploads/batch/image.png', 'see /home/u/.imcodes/uploads/batch/image.png.bak.png')).toBe(false);
    expect(shouldRevalidateImagePathForText('/home/u/.imcodes/uploads/batch/image.png', 'see /home/u/.imcodes/uploads/batch/image.png2')).toBe(false);
    expect(shouldRevalidateImagePathForText('/home/u/.imcodes/uploads/batch/image.png', 'see /home/u/.imcodes/uploads/batch/image.png-copy')).toBe(false);
    expect(shouldRevalidateImagePathForText('/home/u/.imcodes/uploads/batch/image.png', 'see prefix/home/u/.imcodes/uploads/batch/image.png')).toBe(false);
    expect(shouldRevalidateImagePathForText('/home/u/.imcodes/uploads/batch/image.png', 'see [shot](/home/u/.imcodes/uploads/batch/image.png.bak.png)')).toBe(false);
    expect(shouldRevalidateImagePathForText('/home/u/.imcodes/uploads/batch/image.png', 'see /home/u/.imcodes/uploads/batch/image.png副本.png')).toBe(false);
    expect(shouldRevalidateImagePathForText('/home/u/.imcodes/uploads/batch/image.png', 'see [shot](</home/u/.imcodes/uploads/batch/image.png copy.png>)')).toBe(false);
    expect(shouldRevalidateImagePathForText('/home/u/.imcodes/uploads/batch/image.png', 'see [shot](/home/u/.imcodes/uploads/batch/image.png%20copy.png)')).toBe(false);
    expect(shouldRevalidateImagePathForText('/home/u/.imcodes/uploads/batch/image.png', 'see `/home/u/.imcodes/uploads/batch/image.png copy.png`')).toBe(false);
    // Exact full matches for CJK and spaced Markdown destinations DO match.
    expect(shouldRevalidateImagePathForText('/home/u/.imcodes/uploads/batch/image.png副本.png', 'see /home/u/.imcodes/uploads/batch/image.png副本.png')).toBe(true);
    expect(shouldRevalidateImagePathForText('/home/u/.imcodes/uploads/batch/image.png copy.png', 'see [shot](</home/u/.imcodes/uploads/batch/image.png copy.png>)')).toBe(true);
    // Ordinary workspace path keeps basename matching.
    expect(shouldRevalidateImagePathForText('/repo/live-shot.png', 'updated live-shot.png')).toBe(true);
  });

  it('defers ChatLocalImagePreview peek and loading while hidden and renders lazily once visible', async () => {
    const loader = Object.assign(
      vi.fn().mockResolvedValue({ dataUrl: 'data:image/png;base64,QQ==', alt: 'deferred.png' }),
      {
        peek: vi.fn(() => ({
          result: { dataUrl: 'blob:hidden-peek', alt: 'h.png' },
          isMaterialized: true,
          loaded: true,
        })),
      },
    );
    const { container, rerender } = render(
      <ChatVisibilityContext.Provider value={false}>
        <ChatLocalImagePreview path="/repo/deferred.png" loadImagePreview={loader} />
      </ChatVisibilityContext.Provider>,
    );
    await new Promise((r) => setTimeout(r, 20));
    expect(loader.peek).not.toHaveBeenCalled();
    expect(loader).not.toHaveBeenCalled();
    expect(container.querySelector('img')).toBeNull();

    rerender(
      <ChatVisibilityContext.Provider value={true}>
        <ChatLocalImagePreview path="/repo/deferred.png" loadImagePreview={loader} />
      </ChatVisibilityContext.Provider>,
    );
    await waitFor(() => expect(loader.peek).toHaveBeenCalled());
    await waitFor(() => expect(container.querySelector('img')).not.toBeNull());
    const img = container.querySelector('img') as HTMLImageElement;
    expect(img.getAttribute('src')).toBe('blob:hidden-peek');
    expect(img.getAttribute('loading')).toBe('lazy');
    expect(img.getAttribute('decoding')).toBe('async');
  });

  it('bounds unmeasured hidden ChatView renders to <=12 tail items without losing visible rendering', () => {
    const events = Array.from({ length: 60 }, (_, idx) => ({
      eventId: `ev-${idx}`,
      sessionId: 'deck_hidden_brain',
      type: idx % 2 === 0 ? 'user.message' as const : 'assistant.text' as const,
      ts: 1_700_000_000_000 + idx * 1000,
      payload: { text: `Message ${idx}` },
    }));
    const { container, rerender } = render(
      <ChatView
        events={events}
        loading={false}
        loadingOlder={false}
        sessionId="deck_hidden_brain"
        visible={false}
      />,
    );
    const hiddenText = container.textContent ?? '';
    expect(hiddenText).toContain('Message 59');
    expect(hiddenText).not.toContain('Message 0');
    const renderedHiddenRows = container.querySelectorAll('[data-event-id]');
    expect(renderedHiddenRows.length).toBeGreaterThan(0);
    expect(renderedHiddenRows.length).toBeLessThanOrEqual(12);

    rerender(
      <ChatView
        events={events}
        loading={false}
        loadingOlder={false}
        sessionId="deck_hidden_brain"
        visible={true}
      />,
    );
    const visibleText = container.textContent ?? '';
    expect(visibleText).toContain('Message 0');
    expect(visibleText).toContain('Message 59');
  });

  it('enforces tighter mobile markdown & view-item cache limits, trims on memory events, and caches Intl.DateTimeFormat', () => {
    vi.spyOn(nativePlatform, 'isConstrainedMobileRuntime').mockReturnValue(true);
    for (let i = 0; i < 120; i++) {
      render(<ChatMarkdown text={`Hello **${i}**`} cacheKey={`md-${i}`} />);
      cleanup();
    }
    expect(__getChatMarkdownCacheSizeForTests()).toBeLessThanOrEqual(96);

    window.dispatchEvent(new Event('imcodes:background-trim'));
    expect(__getChatMarkdownCacheSizeForTests()).toBeLessThanOrEqual(48);

    window.dispatchEvent(new Event('imcodes:memory-warning'));
    expect(__getChatMarkdownCacheSizeForTests()).toBe(0);
    expect(__getIncrementalViewModelCacheSizeForTests()).toBe(0);

    // Date formatters are cached once per (variant, locale).
    formatChatShortTime(1_700_000_000_000, 'en');
    formatChatShortTime(1_700_000_060_000, 'en');
    formatChatMonthDayTime(1_700_000_000_000, 'en');
    formatChatMonthDayTime(1_700_000_060_000, 'en');
    formatChatMediumDateTime(1_700_000_000_000, 'en');
    formatChatMediumDateTime(1_700_000_060_000, 'en');
    expect(__getChatDateTimeFormatterCacheSizeForTests()).toBe(3);
  });

  it('ignores unrelated capture-phase scroll events (e.g. .chat-view) in useIosNativePasteOverlay', async () => {
    const isTopmostSpy = vi.spyOn(iosPasteControl, 'isElementTopmostForPasteOverlay').mockReturnValue({
      visible: true,
      rect: { x: 0, y: 0, width: 40, height: 30 },
    });
    vi.spyOn(iosPasteControl, 'registerIosPasteConsumer').mockReturnValue({
      readyPromise: Promise.resolve(true),
      unregister: () => {},
    });
    vi.spyOn(iosPasteControl, 'canSyncIosPasteOverlay').mockReturnValue(true);
    vi.spyOn(iosPasteControl, 'isIosPasteLifecycleSuspended').mockReturnValue(false);
    vi.spyOn(iosPasteControl, 'syncIosPasteOverlay').mockResolvedValue(true);
    vi.spyOn(iosPasteControl, 'hideIosPasteOverlay').mockResolvedValue(undefined);

    const host = document.createElement('div');
    const chatView = document.createElement('div');
    chatView.className = 'chat-view';
    const btn = document.createElement('button');
    host.appendChild(chatView);
    host.appendChild(btn);
    document.body.appendChild(host);

    const origRaf = window.requestAnimationFrame;
    const origCancelRaf = window.cancelAnimationFrame;
    let rafSeq = 0;
    const cancelledRafs = new Set<number>();
    window.requestAnimationFrame = (cb: FrameRequestCallback) => {
      const id = ++rafSeq;
      queueMicrotask(() => {
        if (!cancelledRafs.has(id)) cb(0);
      });
      return id;
    };
    window.cancelAnimationFrame = (id: number) => {
      cancelledRafs.add(id);
    };
    try {
      renderHook(() => useIosNativePasteOverlay({
        ownerIdPrefix: 'test-paste',
        enabled: true,
        supported: true,
        blocked: false,
        disabled: false,
        buttonRef: { current: btn },
        ownerKey: 'owner-1',
        captureOwnerSnapshot: () => 'snap',
        isCurrentOwnerSnapshot: () => true,
        onPasteResult: () => {},
      }));
      await waitFor(() => expect(isTopmostSpy.mock.calls.length).toBeGreaterThan(0));
      const baselineCalls = isTopmostSpy.mock.calls.length;

      // Scroll inside unrelated .chat-view must NOT trigger topmost hit-testing.
      fireEvent.scroll(chatView);
      await new Promise((r) => setTimeout(r, 15));
      expect(isTopmostSpy.mock.calls.length).toBe(baselineCalls);

      // Scroll on window SHOULD trigger sync.
      window.dispatchEvent(new Event('scroll'));
      await waitFor(() => expect(isTopmostSpy.mock.calls.length).toBeGreaterThan(baselineCalls));
    } finally {
      window.requestAnimationFrame = origRaf;
      window.cancelAnimationFrame = origCancelRaf;
      host.remove();
    }
  });

  it('throttles localStorage timeline snapshot writes by visibility and mobile runtime', async () => {
    vi.useFakeTimers();
    __resetTimelineCacheForTests();
    localStorage.clear();
    const ws = {
      connected: false,
      onMessage: () => () => {},
      sendTimelineHistoryRequest: () => 'req',
    } as unknown as Parameters<typeof useTimeline>[1];

    const checkDelay = async (
      sessionId: string,
      opts: { isActiveSession: boolean; isVisible: boolean; mobile: boolean },
      expectedDelayMs: number,
    ) => {
      vi.spyOn(nativePlatform, 'isConstrainedMobileRuntime').mockReturnValue(opts.mobile);
      const serverId = 'srv_snap_throttle';
      const storageKey = `rcc_timeline_snapshot:${serverId}:${sessionId}`;
      localStorage.removeItem(storageKey);

      const { unmount } = renderHook(() => useTimeline(sessionId, ws, serverId, {
        isActiveSession: opts.isActiveSession,
        isVisible: opts.isVisible,
        subscriptionMode: opts.isActiveSession || opts.isVisible ? 'full' : 'summary',
      }));
      await act(async () => { await Promise.resolve(); });

      act(() => {
        ingestTimelineEventForCache({
          eventId: `ev-${sessionId}-1`,
          sessionId,
          type: 'user.message',
          ts: 1_700_000_000_000,
          epoch: 1,
          seq: 1,
          source: 'daemon',
          confidence: 'high',
          payload: { text: `msg-${sessionId}` },
        }, serverId);
      });

      await act(async () => { vi.advanceTimersByTime(expectedDelayMs - 50); });
      expect(localStorage.getItem(storageKey)).toBeNull();
      await act(async () => { vi.advanceTimersByTime(100); });
      expect(localStorage.getItem(storageKey)).toContain(`msg-${sessionId}`);
      unmount();
    };

    try {
      await checkDelay('sess_desktop_active', { isActiveSession: true, isVisible: true, mobile: false }, 750);
      await checkDelay('sess_mobile_visible', { isActiveSession: true, isVisible: true, mobile: true }, 3_000);
      await checkDelay('sess_passive_hidden', { isActiveSession: false, isVisible: false, mobile: false }, 10_000);

      // Unmounted cache-only WS ingest (registered === 0, activeVisible === 0) must use passive 10s delay.
      vi.spyOn(nativePlatform, 'isConstrainedMobileRuntime').mockReturnValue(false);
      const serverId = 'srv_snap_throttle';
      const unmountedId = 'sess_unmounted_ws';
      const unmountedKey = `rcc_timeline_snapshot:${serverId}:${unmountedId}`;
      localStorage.removeItem(unmountedKey);
      act(() => {
        ingestTimelineEventForCache({
          eventId: `ev-${unmountedId}-1`,
          sessionId: unmountedId,
          type: 'user.message',
          ts: 1_700_000_000_000,
          epoch: 1,
          seq: 1,
          source: 'daemon',
          confidence: 'high',
          payload: { text: 'msg-unmounted' },
        }, serverId);
      });
      await act(async () => { vi.advanceTimersByTime(3_000); });
      expect(localStorage.getItem(unmountedKey)).toBeNull();
      await act(async () => { vi.advanceTimersByTime(6_950); });
      expect(localStorage.getItem(unmountedKey)).toBeNull();
      await act(async () => { vi.advanceTimersByTime(100); });
      expect(localStorage.getItem(unmountedKey)).toContain('msg-unmounted');

      // Visible (750ms) -> hidden at 200ms reschedules pending timer to 10s.
      const hideId = 'sess_hide_reschedule';
      const hideKey = `rcc_timeline_snapshot:${serverId}:${hideId}`;
      localStorage.removeItem(hideKey);
      const hideHook = renderHook(
        ({ active, visible }: { active: boolean; visible: boolean }) => useTimeline(hideId, ws, serverId, {
          isActiveSession: active,
          isVisible: visible,
          subscriptionMode: active || visible ? 'full' : 'summary',
        }),
        { initialProps: { active: true, visible: true } },
      );
      await act(async () => { await Promise.resolve(); });
      act(() => {
        ingestTimelineEventForCache({
          eventId: `ev-${hideId}-1`,
          sessionId: hideId,
          type: 'user.message',
          ts: 1_700_000_000_000,
          epoch: 1,
          seq: 1,
          source: 'daemon',
          confidence: 'high',
          payload: { text: 'msg-hide-reschedule' },
        }, serverId);
      });
      await act(async () => { vi.advanceTimersByTime(200); });
      hideHook.rerender({ active: false, visible: false });
      await act(async () => { vi.advanceTimersByTime(3_000); });
      expect(localStorage.getItem(hideKey)).toBeNull();
      await act(async () => { vi.advanceTimersByTime(6_750); });
      expect(localStorage.getItem(hideKey)).toBeNull();
      await act(async () => { vi.advanceTimersByTime(100); });
      expect(localStorage.getItem(hideKey)).toContain('msg-hide-reschedule');
      hideHook.unmount();

      // Hidden (10s) -> visible at 200ms reschedules pending timer to remaining 550ms (queuedAt + 750ms).
      const showId = 'sess_show_reschedule';
      const showKey = `rcc_timeline_snapshot:${serverId}:${showId}`;
      localStorage.removeItem(showKey);
      const showHook = renderHook(
        ({ active, visible }: { active: boolean; visible: boolean }) => useTimeline(showId, ws, serverId, {
          isActiveSession: active,
          isVisible: visible,
          subscriptionMode: active || visible ? 'full' : 'summary',
        }),
        { initialProps: { active: false, visible: false } },
      );
      await act(async () => { await Promise.resolve(); });
      act(() => {
        ingestTimelineEventForCache({
          eventId: `ev-${showId}-1`,
          sessionId: showId,
          type: 'user.message',
          ts: 1_700_000_000_000,
          epoch: 1,
          seq: 1,
          source: 'daemon',
          confidence: 'high',
          payload: { text: 'msg-show-reschedule' },
        }, serverId);
      });
      await act(async () => { vi.advanceTimersByTime(200); });
      showHook.rerender({ active: true, visible: true });
      await act(async () => { vi.advanceTimersByTime(500); });
      expect(localStorage.getItem(showKey)).toBeNull();
      await act(async () => { vi.advanceTimersByTime(100); });
      expect(localStorage.getItem(showKey)).toContain('msg-show-reschedule');
      showHook.unmount();

      // OR-preserving active/visible prop flip keeps the original deadline without resetting.
      const orId = 'sess_or_preserving';
      const orKey = `rcc_timeline_snapshot:${serverId}:${orId}`;
      localStorage.removeItem(orKey);
      const orHook = renderHook(
        ({ active, visible }: { active: boolean; visible: boolean }) => useTimeline(orId, ws, serverId, {
          isActiveSession: active,
          isVisible: visible,
          subscriptionMode: 'full',
        }),
        { initialProps: { active: true, visible: false } },
      );
      await act(async () => { await Promise.resolve(); });
      act(() => {
        ingestTimelineEventForCache({
          eventId: `ev-${orId}-1`,
          sessionId: orId,
          type: 'user.message',
          ts: 1_700_000_000_000,
          epoch: 1,
          seq: 1,
          source: 'daemon',
          confidence: 'high',
          payload: { text: 'msg-or-preserving' },
        }, serverId);
      });
      await act(async () => { vi.advanceTimersByTime(200); });
      orHook.rerender({ active: false, visible: true });
      await act(async () => { vi.advanceTimersByTime(500); });
      expect(localStorage.getItem(orKey)).toBeNull();
      await act(async () => { vi.advanceTimersByTime(100); });
      expect(localStorage.getItem(orKey)).toContain('msg-or-preserving');
      orHook.unmount();

      // Repeated mobile switching every 2s never starves a pending snapshot past queuedAt + 3s (on return to visible) or queuedAt + 10s (if hidden).
      vi.spyOn(nativePlatform, 'isConstrainedMobileRuntime').mockReturnValue(true);
      const toggleId = 'sess_mobile_toggle_bounded';
      const toggleKey = `rcc_timeline_snapshot:${serverId}:${toggleId}`;
      localStorage.removeItem(toggleKey);
      const toggleHook = renderHook(
        ({ active, visible }: { active: boolean; visible: boolean }) => useTimeline(toggleId, ws, serverId, {
          isActiveSession: active,
          isVisible: visible,
          subscriptionMode: active || visible ? 'full' : 'summary',
        }),
        { initialProps: { active: true, visible: true } },
      );
      await act(async () => { await Promise.resolve(); });
      act(() => {
        ingestTimelineEventForCache({
          eventId: `ev-${toggleId}-1`,
          sessionId: toggleId,
          type: 'user.message',
          ts: 1_700_000_000_000,
          epoch: 1,
          seq: 1,
          source: 'daemon',
          confidence: 'high',
          payload: { text: 'msg-mobile-toggle' },
        }, serverId);
      });
      await act(async () => { vi.advanceTimersByTime(2_000); });
      toggleHook.rerender({ active: false, visible: false });
      expect(localStorage.getItem(toggleKey)).toBeNull();
      await act(async () => { vi.advanceTimersByTime(2_000); });
      expect(localStorage.getItem(toggleKey)).toBeNull();
      toggleHook.rerender({ active: true, visible: true });
      await act(async () => { vi.advanceTimersByTime(1); });
      expect(localStorage.getItem(toggleKey)).toContain('msg-mobile-toggle');
      toggleHook.unmount();

      // Continuous toggling while ending hidden still flushes at queuedAt + 10s.
      const boundedHideId = 'sess_mobile_toggle_max_10s';
      const boundedHideKey = `rcc_timeline_snapshot:${serverId}:${boundedHideId}`;
      localStorage.removeItem(boundedHideKey);
      const boundedHook = renderHook(
        ({ active, visible }: { active: boolean; visible: boolean }) => useTimeline(boundedHideId, ws, serverId, {
          isActiveSession: active,
          isVisible: visible,
          subscriptionMode: active || visible ? 'full' : 'summary',
        }),
        { initialProps: { active: true, visible: true } },
      );
      await act(async () => { await Promise.resolve(); });
      act(() => {
        ingestTimelineEventForCache({
          eventId: `ev-${boundedHideId}-1`,
          sessionId: boundedHideId,
          type: 'user.message',
          ts: 1_700_000_000_000,
          epoch: 1,
          seq: 1,
          source: 'daemon',
          confidence: 'high',
          payload: { text: 'msg-mobile-max-10s' },
        }, serverId);
      });
      await act(async () => { vi.advanceTimersByTime(1_000); });
      boundedHook.rerender({ active: false, visible: false });
      await act(async () => { vi.advanceTimersByTime(1_500); });
      boundedHook.rerender({ active: true, visible: true });
      await act(async () => { vi.advanceTimersByTime(400); });
      boundedHook.rerender({ active: false, visible: false });
      await act(async () => { vi.advanceTimersByTime(7_050); });
      expect(localStorage.getItem(boundedHideKey)).toBeNull();
      await act(async () => { vi.advanceTimersByTime(100); });
      expect(localStorage.getItem(boundedHideKey)).toContain('msg-mobile-max-10s');
      boundedHook.unmount();

      // Freeze (pagehide) still flushes a hidden pending snapshot immediately.
      const freezeId = 'sess_freeze_immediate';
      const freezeKey = `rcc_timeline_snapshot:${serverId}:${freezeId}`;
      localStorage.removeItem(freezeKey);
      act(() => {
        ingestTimelineEventForCache({
          eventId: `ev-${freezeId}-1`,
          sessionId: freezeId,
          type: 'user.message',
          ts: 1_700_000_000_000,
          epoch: 1,
          seq: 1,
          source: 'daemon',
          confidence: 'high',
          payload: { text: 'msg-freeze-immediate' },
        }, serverId);
      });
      expect(localStorage.getItem(freezeKey)).toBeNull();
      window.dispatchEvent(new Event('pagehide'));
      expect(localStorage.getItem(freezeKey)).toContain('msg-freeze-immediate');
    } finally {
      __resetTimelineCacheForTests();
      vi.useRealTimers();
    }
  });
});
