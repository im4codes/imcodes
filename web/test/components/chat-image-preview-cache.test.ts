/**
 * @vitest-environment jsdom
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { h } from 'preact';
import { cleanup, fireEvent, render, waitFor } from '@testing-library/preact';
import 'fake-indexeddb/auto';
import { IDBFactory } from 'fake-indexeddb';

vi.mock('react-i18next', () => ({
  useTranslation: () => ({ t: (k: string) => k, i18n: { language: 'en', changeLanguage: () => Promise.resolve() } }),
  Trans: ({ children }: { children?: unknown }) => children,
  initReactI18next: { type: '3rdParty', init: () => {} },
}));

const {
  ChatView,
  __chatLocalImagePreviewCacheInternals: cache,
  __clearChatLocalImagePreviewCacheForTests,
} = await import('../../src/components/ChatView.js');
const {
  CHAT_IMAGE_CACHE_TTL_MS,
  CHAT_IMAGE_IDB_DB_NAME,
  CHAT_IMAGE_IDB_DB_VERSION,
  CHAT_IMAGE_IDB_MAX_BYTES,
  CHAT_IMAGE_IDB_MAX_ENTRIES,
  CHAT_IMAGE_IDB_MAX_SINGLE_BYTES,
  CHAT_IMAGE_IDB_META_STORE_NAME,
  CHAT_IMAGE_IDB_STORE_NAME,
  CHAT_IMAGE_MEMORY_CACHE_LIMIT,
} = await import('../../src/chat-image-preview-cache.js');
const { ChatLocalImagePreview } = await import('../../src/components/ChatLocalImagePreview.js');

const origCreateObjectUrlDesc = Object.getOwnPropertyDescriptor(URL, 'createObjectURL');
const origRevokeObjectUrlDesc = Object.getOwnPropertyDescriptor(URL, 'revokeObjectURL');

function installObjectUrlMock() {
  let nextBlobId = 0;
  const revoked: string[] = [];
  Object.defineProperty(URL, 'createObjectURL', {
    configurable: true,
    writable: true,
    value: vi.fn(() => `blob:mock-${++nextBlobId}`),
  });
  Object.defineProperty(URL, 'revokeObjectURL', {
    configurable: true,
    writable: true,
    value: vi.fn((url: string) => { revoked.push(url); }),
  });
  return { revoked };
}

// tsk_5rf R2 / Cx P1-2. A streamed preview caches a download-handle URL whose
// handle expires server-side (4h). The cache was an LRU with NO expiry, so a
// dead URL was replayed forever and a retry could never mint a fresh handle.
beforeEach(async () => {
  globalThis.indexedDB = new IDBFactory();
  await __clearChatLocalImagePreviewCacheForTests();
});

afterEach(() => {
  cleanup();
  if (origCreateObjectUrlDesc) {
    Object.defineProperty(URL, 'createObjectURL', origCreateObjectUrlDesc);
  } else {
    delete (URL as { createObjectURL?: unknown }).createObjectURL;
  }
  if (origRevokeObjectUrlDesc) {
    Object.defineProperty(URL, 'revokeObjectURL', origRevokeObjectUrlDesc);
  } else {
    delete (URL as { revokeObjectURL?: unknown }).revokeObjectURL;
  }
  vi.restoreAllMocks();
});

describe('chat local image preview cache boundary (tsk_5rf R2)', () => {
  it('reuses a fresh entry but re-loads once the entry outlives its TTL', async () => {
    const load = vi.fn(async () => ({ dataUrl: 'https://host/dl/1' }));
    const t0 = 1_000_000;

    await cache.get('k', load, t0);
    await cache.get('k', load, t0 + cache.ttlMs - 1);
    expect(load, 'a fresh entry must be reused').toHaveBeenCalledTimes(1);

    await cache.get('k', load, t0 + cache.ttlMs + 1);
    expect(load, 'an expired entry must mint a fresh handle').toHaveBeenCalledTimes(2);
  });

  it('re-loads after a reported load failure instead of replaying the dead URL', async () => {
    const load = vi.fn(async () => ({ dataUrl: 'https://host/dl/1' }));
    const t0 = 1_000_000;

    await cache.get('k', load, t0);
    expect(load).toHaveBeenCalledTimes(1);

    // The <img> failed: the component reports it, the entry must be dropped.
    cache.invalidate('k');

    await cache.get('k', load, t0 + 1);
    expect(load, 'a failed URL must never be replayed from cache').toHaveBeenCalledTimes(2);
  });

  it('keeps the TTL safely under the server-side handle lifetime', () => {
    const FOUR_HOURS_MS = 4 * 60 * 60 * 1000;
    expect(cache.ttlMs).toBeLessThan(FOUR_HOURS_MS);
  });

  it('persists data URL images in IndexedDB for at least 48h across simulated reloads and expires after 48h', async () => {
    const load = vi.fn(async () => ({ dataUrl: 'data:image/png;base64,aW1n', alt: 'pic.png' }));
    const t0 = 1_000_000;

    const first = await cache.get('srv:1\0/repo/pic.png', load, t0);
    expect(first.dataUrl).toBe('data:image/png;base64,aW1n');
    expect(load).toHaveBeenCalledTimes(1);

    // Simulate full page reload (clear in-memory cache only)
    cache.clearMemory();
    expect(cache.peek('srv:1\0/repo/pic.png', t0 + 1000)).toBeUndefined();

    // 47h59m later -> served from IndexedDB with zero load() calls
    const reloaded = await cache.get('srv:1\0/repo/pic.png', load, t0 + CHAT_IMAGE_CACHE_TTL_MS - 60_000);
    expect(reloaded.dataUrl).toBe('data:image/png;base64,aW1n');
    expect(reloaded.alt).toBe('pic.png');
    expect(load).toHaveBeenCalledTimes(1);

    // Clear memory again and cross 48h -> expired, must reload
    cache.clearMemory();
    await cache.get('srv:1\0/repo/pic.png', load, t0 + CHAT_IMAGE_CACHE_TTL_MS + 1);
    expect(load).toHaveBeenCalledTimes(2);
  });

  it('materializes streamed HTTP URLs into Blob/objectUrl and persists in IndexedDB for 48h', async () => {
    const { revoked } = installObjectUrlMock();

    const fetchMock = vi.fn(async () => new Response(new Uint8Array([137, 80, 78, 71]), {
      status: 200,
      headers: { 'content-type': 'image/png' },
    }));
    const load = vi.fn(async () => ({ dataUrl: 'https://host/api/server/s1/uploads/dl-1/download', alt: 'stream.png' }));
    const t0 = 5_000_000;

    const loaded = await cache.get('srv:s1\0/repo/stream.png', load, t0, {
      materializeStream: true,
      fetchImpl: fetchMock as unknown as typeof fetch,
    });
    expect(loaded.dataUrl).toBe('blob:mock-1');
    expect(load).toHaveBeenCalledTimes(1);
    expect(fetchMock).toHaveBeenCalledTimes(1);

    // Synchronous peek hits without revoking
    const peeked = cache.peek('srv:s1\0/repo/stream.png', t0 + 1000);
    expect(peeked?.result.dataUrl).toBe('blob:mock-1');
    expect(peeked?.isMaterialized).toBe(true);
    expect(revoked).toEqual([]);

    // Simulated reload: clear memory -> restores from IndexedDB with new objectUrl & 0 network calls
    cache.clearMemory();
    expect(revoked).toEqual(['blob:mock-1']);

    const restored = await cache.get('srv:s1\0/repo/stream.png', load, t0 + 24 * 60 * 60 * 1000, {
      materializeStream: true,
      fetchImpl: fetchMock as unknown as typeof fetch,
    });
    expect(restored.dataUrl).toBe('blob:mock-2');
    expect(restored.alt).toBe('stream.png');
    expect(load).toHaveBeenCalledTimes(1);
    expect(fetchMock).toHaveBeenCalledTimes(1);

    // Explicit invalidate evicts both memory and IndexedDB so next get re-fetches
    cache.invalidate('srv:s1\0/repo/stream.png');
    expect(revoked).toContain('blob:mock-2');
    const refetched = await cache.get('srv:s1\0/repo/stream.png', load, t0 + 24 * 60 * 60 * 1000 + 10, {
      materializeStream: true,
      fetchImpl: fetchMock as unknown as typeof fetch,
    });
    expect(refetched.dataUrl).toBe('blob:mock-3');
    expect(load).toHaveBeenCalledTimes(2);
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });

  it('falls back to unmaterialized <4h TTL when stream fetch fails and skips IDB persistence', async () => {
    const fetchMock = vi.fn(async () => new Response('missing', { status: 404 }));
    const load = vi.fn(async () => ({ dataUrl: 'https://host/api/server/s1/uploads/dl-404/download', alt: 'err.png' }));
    const t0 = 9_000_000;

    const res = await cache.get('srv:s1\0/repo/err.png', load, t0, {
      materializeStream: true,
      fetchImpl: fetchMock as unknown as typeof fetch,
    });
    expect(res.dataUrl).toBe('https://host/api/server/s1/uploads/dl-404/download');
    expect(cache.peek('srv:s1\0/repo/err.png', t0 + 100)?.isMaterialized).toBe(false);

    // Clearing memory loses fallback entry (not stored in IDB), so load re-runs
    cache.clearMemory();
    await cache.get('srv:s1\0/repo/err.png', load, t0 + 100, {
      materializeStream: true,
      fetchImpl: fetchMock as unknown as typeof fetch,
    });
    expect(load).toHaveBeenCalledTimes(2);

    // When kept in memory, fallback URL expires after 30m (<4h)
    await cache.get('srv:s1\0/repo/err.png', load, t0 + cache.ttlMs + 200, {
      materializeStream: true,
      fetchImpl: fetchMock as unknown as typeof fetch,
    });
    expect(load).toHaveBeenCalledTimes(3);
  });

  it('never writes to IndexedDB for incognito sessions or blobs exceeding 20 MiB, and degrades cleanly without indexedDB', async () => {
    const loadSmall = vi.fn(async () => ({ dataUrl: 'data:image/png;base64,aW1n', alt: 'secret.png' }));
    await cache.get('srv:s1\0/repo/secret.png', loadSmall, 1000, { persist: false });
    cache.clearMemory();
    await cache.get('srv:s1\0/repo/secret.png', loadSmall, 2000, { persist: false });
    expect(loadSmall).toHaveBeenCalledTimes(2);

    // >20 MiB single data URL is kept in memory for current tab switch, skipped from IDB
    const hugeBase64 = 'A'.repeat(Math.ceil(((CHAT_IMAGE_IDB_MAX_SINGLE_BYTES + 1024) * 4) / 3));
    const loadHuge = vi.fn(async () => ({ dataUrl: `data:image/png;base64,${hugeBase64}`, alt: 'huge.png' }));
    await cache.get('srv:s1\0/repo/huge.png', loadHuge, 3000, { persist: true });
    expect(cache.peek('srv:s1\0/repo/huge.png', 3001)?.isMaterialized).toBe(true);
    cache.clearMemory();
    await cache.get('srv:s1\0/repo/huge.png', loadHuge, 3002, { persist: true });
    expect(loadHuge).toHaveBeenCalledTimes(2);

    // Missing indexedDB degrades silently to memory-only without throwing
    const savedIdb = globalThis.indexedDB;
    // @ts-expect-error testing missing indexedDB runtime fallback
    globalThis.indexedDB = undefined;
    try {
      const memOnly = vi.fn(async () => ({ dataUrl: 'data:image/png;base64,aW1n', alt: 'mem.png' }));
      await expect(cache.get('srv:s1\0/repo/mem.png', memOnly, 4000)).resolves.toMatchObject({ dataUrl: 'data:image/png;base64,aW1n' });
      expect(cache.peek('srv:s1\0/repo/mem.png', 4001)?.result.dataUrl).toBe('data:image/png;base64,aW1n');
    } finally {
      globalThis.indexedDB = savedIdb;
    }

    // Also verify DB name/store constants stay wired
    expect(CHAT_IMAGE_IDB_DB_NAME).toBe('imcodes-chat-image-cache');
    expect(CHAT_IMAGE_IDB_STORE_NAME).toBe('images');
  });

  it('evicts oldest IndexedDB entries on QuotaExceededError without failing image load', async () => {
    const loadOld = vi.fn(async () => ({ dataUrl: 'data:image/png;base64,b2xk', alt: 'old.png' }));
    const loadNew = vi.fn(async () => ({ dataUrl: 'data:image/png;base64,bmV3', alt: 'new.png' }));
    const t0 = 10_000_000;

    await cache.get('srv:1\0/old.png', loadOld, t0);
    // Flush initial IDB write
    cache.clearMemory();
    await cache.get('srv:1\0/old.png', loadOld, t0 + 100);

    const proto = IDBObjectStore.prototype;
    const origPut = proto.put;
    let thrownOnce = false;
    vi.spyOn(proto, 'put').mockImplementation(function (this: IDBObjectStore, value: unknown, key?: IDBValidKey) {
      if (!thrownOnce && typeof (value as { key?: string })?.key === 'string' && (value as { key: string }).key.includes('/new.png')) {
        thrownOnce = true;
        throw new DOMException('Quota exceeded', 'QuotaExceededError');
      }
      return origPut.call(this, value, key);
    });

    const newRes = await cache.get('srv:1\0/new.png', loadNew, t0 + 200);
    expect(newRes.dataUrl).toBe('data:image/png;base64,bmV3');
    await waitFor(() => expect(thrownOnce).toBe(true));

    // Wait for background QuotaExceededError retry write, then clear memory and verify eviction
    cache.clearMemory();
    await cache.get('srv:1\0/new.png', loadNew, t0 + 300);
    expect(loadNew).toHaveBeenCalledTimes(1);
    await cache.get('srv:1\0/old.png', loadOld, t0 + 300);
    expect(loadOld).toHaveBeenCalledTimes(2);
  });

  it('persists ChatView streamed images across unmount/remount tab switches and simulated reload while skipping IDB for incognito', async () => {
    installObjectUrlMock();
    const handlers = new Set<(msg: Record<string, unknown>) => void>();
    const fsReadFile = vi.fn((path: string, sessionName?: string) => {
      const reqId = `req:${sessionName}:${path}`;
      queueMicrotask(() => {
        for (const h of [...handlers]) {
          h({
            type: 'fs.read_response',
            requestId: reqId,
            path,
            status: 'ok',
            previewMode: 'stream',
            mimeType: 'image/png',
            downloadId: 'dl-chat-1',
          });
        }
      });
      return reqId;
    });
    const ws = {
      fsReadFile,
      onMessage: (fn: (msg: Record<string, unknown>) => void) => {
        handlers.add(fn);
        return () => { handlers.delete(fn); };
      },
    } as never;

    const fetchSpy = vi.fn(async () => new Response(new Uint8Array([1, 2, 3, 4]), {
      status: 200,
      headers: { 'content-type': 'image/png' },
    }));
    vi.stubGlobal('fetch', fetchSpy);

    const events = [{
      eventId: 'ev-img-1',
      type: 'assistant.text',
      ts: Date.now(),
      seq: 1,
      epoch: 1,
      payload: { text: 'See /repo/screenshot.png' },
    }] as never;

    const downloadFetches = () => fetchSpy.mock.calls.filter(([url]) => String(url).includes('/uploads/dl-chat-1/download'));

    // 1. Initial render loads once via ws.fsReadFile + fetch -> blob URL
    const view1 = render(
      h(ChatView, {
        serverId: 'srv-1',
        sessionId: 'deck_proj_brain',
        workdir: '/repo',
        ws,
        events,
        loading: false,
      }),
    );
    await waitFor(() => expect(view1.container.querySelector('.chat-local-image-preview-img')?.getAttribute('src')).toBe('blob:mock-1'));
    expect(fsReadFile).toHaveBeenCalledTimes(1);
    expect(downloadFetches()).toHaveLength(1);

    // 2. Unmount (tab switch away) and remount -> immediate blob render with 0 loading skeleton & 0 network calls
    view1.unmount();
    const view2 = render(
      h(ChatView, {
        serverId: 'srv-1',
        sessionId: 'deck_proj_brain',
        workdir: '/repo',
        ws,
        events,
        loading: false,
      }),
    );
    expect(view2.container.querySelector('.chat-local-image-preview-loading')).toBeNull();
    expect(view2.container.querySelector('.chat-local-image-preview-img')?.getAttribute('src')).toBe('blob:mock-1');
    expect(fsReadFile).toHaveBeenCalledTimes(1);
    expect(downloadFetches()).toHaveLength(1);

    // 3. Simulated page reload (clear in-memory cache only) -> restores from IndexedDB with 0 network calls
    view2.unmount();
    cache.clearMemory();
    const view3 = render(
      h(ChatView, {
        serverId: 'srv-1',
        sessionId: 'deck_proj_brain',
        workdir: '/repo',
        ws,
        events,
        loading: false,
      }),
    );
    await waitFor(() => expect(view3.container.querySelector('.chat-local-image-preview-img')?.getAttribute('src')).toBe('blob:mock-2'));
    expect(fsReadFile).toHaveBeenCalledTimes(1);
    expect(downloadFetches()).toHaveLength(1);
    view3.unmount();

    // 4. Incognito session renders image but never writes to IndexedDB
    await __clearChatLocalImagePreviewCacheForTests();
    const incEvents = [{
      eventId: 'ev-inc-1',
      type: 'assistant.text',
      ts: Date.now(),
      seq: 1,
      epoch: 1,
      payload: { text: 'Private /repo/secret.png', incognito: true },
    }] as never;
    const incView1 = render(
      h(ChatView, {
        serverId: 'srv-1',
        sessionId: 'deck_inc_1',
        workdir: '/repo',
        ws,
        events: incEvents,
        loading: false,
      }),
    );
    await waitFor(() => expect(incView1.container.querySelector('.chat-local-image-preview-img')).not.toBeNull());
    expect(fsReadFile).toHaveBeenCalledTimes(2);
    incView1.unmount();

    // Clear memory -> incognito image was NOT persisted to IDB, so reload must re-read
    cache.clearMemory();
    const incView2 = render(
      h(ChatView, {
        serverId: 'srv-1',
        sessionId: 'deck_inc_1',
        workdir: '/repo',
        ws,
        events: incEvents,
        loading: false,
      }),
    );
    await waitFor(() => expect(fsReadFile).toHaveBeenCalledTimes(3));
    incView2.unmount();
    vi.unstubAllGlobals();
  });

  it('enforces 512-entry and 150 MiB IndexedDB limits atomically across concurrent Promise.all writes (P0 #1)', async () => {
    const t0 = 20_000_000;
    // Prime the IDB schema cleanly via one cache write, then pre-fill 511 valid records
    await cache.get('seed:0', async () => ({ dataUrl: 'data:image/png;base64,QQ==', alt: '0.png' }), t0);
    await cache.flushWrites();

    const db = await new Promise<IDBDatabase>((resolve, reject) => {
      const req = indexedDB.open(CHAT_IMAGE_IDB_DB_NAME, CHAT_IMAGE_IDB_DB_VERSION);
      req.onsuccess = () => resolve(req.result);
      req.onerror = () => reject(req.error);
    });
    await new Promise<void>((resolve, reject) => {
      const tx = db.transaction([CHAT_IMAGE_IDB_STORE_NAME, CHAT_IMAGE_IDB_META_STORE_NAME], 'readwrite');
      const store = tx.objectStore(CHAT_IMAGE_IDB_STORE_NAME);
      const metaStore = tx.objectStore(CHAT_IMAGE_IDB_META_STORE_NAME);
      for (let i = 1; i < CHAT_IMAGE_IDB_MAX_ENTRIES - 1; i++) {
        const rec = {
          key: `prefill:${i}`,
          dataUrl: 'data:image/png;base64,QQ==',
          mimeType: 'image/png',
          alt: `${i}.png`,
          byteSize: 1024,
          createdAt: t0,
          expiresAt: t0 + CHAT_IMAGE_CACHE_TTL_MS,
          lastAccessedAt: t0 + i,
        };
        store.put(rec);
        metaStore.put({
          key: rec.key,
          byteSize: rec.byteSize,
          createdAt: rec.createdAt,
          expiresAt: rec.expiresAt,
          lastAccessedAt: rec.lastAccessedAt,
        });
      }
      tx.oncomplete = () => resolve();
      tx.onerror = () => reject(tx.error);
    });

    // Concurrently write 4 brand-new entries -> total must stay <= 512 (never 515)
    await Promise.all([
      cache.get('burst:1', async () => ({ dataUrl: 'data:image/png;base64,QQ==', alt: 'b1.png' }), t0 + 10_000),
      cache.get('burst:2', async () => ({ dataUrl: 'data:image/png;base64,QQ==', alt: 'b2.png' }), t0 + 10_001),
      cache.get('burst:3', async () => ({ dataUrl: 'data:image/png;base64,QQ==', alt: 'b3.png' }), t0 + 10_002),
      cache.get('burst:4', async () => ({ dataUrl: 'data:image/png;base64,QQ==', alt: 'b4.png' }), t0 + 10_003),
    ]);
    await cache.flushWrites();

    const snapshot1 = await new Promise<{ count: number; totalBytes: number }>((resolve, reject) => {
      const tx = db.transaction(CHAT_IMAGE_IDB_STORE_NAME, 'readonly');
      const req = tx.objectStore(CHAT_IMAGE_IDB_STORE_NAME).getAll();
      req.onsuccess = () => {
        const rows = req.result as Array<{ byteSize: number }>;
        resolve({ count: rows.length, totalBytes: rows.reduce((s, r) => s + r.byteSize, 0) });
      };
      req.onerror = () => reject(req.error);
    });
    expect(snapshot1.count).toBeLessThanOrEqual(CHAT_IMAGE_IDB_MAX_ENTRIES);

    // Byte-budget concurrency test: pre-fill 144 MiB (9 x 16 MiB) and concurrently write 3 x 12 MiB entries
    await new Promise<void>((resolve, reject) => {
      const tx = db.transaction([CHAT_IMAGE_IDB_STORE_NAME, CHAT_IMAGE_IDB_META_STORE_NAME], 'readwrite');
      const store = tx.objectStore(CHAT_IMAGE_IDB_STORE_NAME);
      const metaStore = tx.objectStore(CHAT_IMAGE_IDB_META_STORE_NAME);
      store.clear();
      metaStore.clear();
      for (let i = 0; i < 9; i++) {
        const rec = {
          key: `big:${i}`,
          dataUrl: 'data:image/png;base64,QQ==',
          mimeType: 'image/png',
          alt: `big-${i}.png`,
          byteSize: 16 * 1024 * 1024,
          createdAt: t0,
          expiresAt: t0 + CHAT_IMAGE_CACHE_TTL_MS,
          lastAccessedAt: t0 + i,
        };
        store.put(rec);
        metaStore.put({
          key: rec.key,
          byteSize: rec.byteSize,
          createdAt: rec.createdAt,
          expiresAt: rec.expiresAt,
          lastAccessedAt: rec.lastAccessedAt,
        });
      }
      tx.oncomplete = () => resolve();
      tx.onerror = () => reject(tx.error);
    });
    const payload12MiB = 'A'.repeat(Math.ceil((12 * 1024 * 1024 * 4) / 3));
    await Promise.all([
      cache.get('big-burst:1', async () => ({ dataUrl: `data:image/png;base64,${payload12MiB}`, alt: '1.png' }), t0 + 20_000),
      cache.get('big-burst:2', async () => ({ dataUrl: `data:image/png;base64,${payload12MiB}`, alt: '2.png' }), t0 + 20_001),
      cache.get('big-burst:3', async () => ({ dataUrl: `data:image/png;base64,${payload12MiB}`, alt: '3.png' }), t0 + 20_002),
    ]);
    await cache.flushWrites();

    const snapshot2 = await new Promise<{ count: number; totalBytes: number }>((resolve, reject) => {
      const tx = db.transaction(CHAT_IMAGE_IDB_STORE_NAME, 'readonly');
      const req = tx.objectStore(CHAT_IMAGE_IDB_STORE_NAME).getAll();
      req.onsuccess = () => {
        const rows = req.result as Array<{ byteSize: number }>;
        resolve({ count: rows.length, totalBytes: rows.reduce((s, r) => s + r.byteSize, 0) });
      };
      req.onerror = () => reject(req.error);
    });
    expect(snapshot2.totalBytes).toBeLessThanOrEqual(CHAT_IMAGE_IDB_MAX_BYTES);
    db.close();
  });

  it('keeps objectUrl alive across LRU eviction during slow load and while thumbnail/lightbox are active, revoking only when released (P0 #2)', async () => {
    const { revoked } = installObjectUrlMock();
    const fetchMock = vi.fn(async () => new Response(new Uint8Array([1, 2, 3, 4]), {
      status: 200,
      headers: { 'content-type': 'image/png' },
    }));

    let resolveSlow!: (val: { dataUrl: string; alt: string }) => void;
    const slowPromise = new Promise<{ dataUrl: string; alt: string }>((r) => { resolveSlow = r; });

    const slowLoader = ((targetPath: string) => cache.get(
      `srv:p02\0${targetPath}`,
      () => slowPromise,
      30_000_000,
      { materializeStream: true, fetchImpl: fetchMock as unknown as typeof fetch },
    )) as import('../../src/components/ChatLocalImagePreview.js').ChatLocalImagePreviewLoader;

    const view = render(h(ChatLocalImagePreview, { path: '/repo/slow.png', loadImagePreview: slowLoader }));

    // Trigger LRU eviction (>256 entries) BEFORE slowPromise finishes
    for (let i = 0; i < CHAT_IMAGE_MEMORY_CACHE_LIMIT + 5; i++) {
      await cache.get(`srv:p02\0/repo/evict-${i}.png`, async () => ({ dataUrl: `data:image/png;base64,QQ==`, alt: `${i}.png` }), 30_000_100 + i);
    }

    // Resolve slow load after it was already evicted from RAM cache
    resolveSlow({ dataUrl: 'https://host/api/server/s1/uploads/slow-1/download', alt: 'slow.png' });
    await waitFor(() => expect(view.container.querySelector('.chat-local-image-preview-img')?.getAttribute('src')).toBe('blob:mock-1'));

    // Evicted while mounted -> MUST NOT be revoked while component or lightbox holds it
    await new Promise((r) => setTimeout(r, 150));
    expect(revoked).not.toContain('blob:mock-1');

    // Fire image load & open ImageLightbox -> still retained
    const img = view.container.querySelector('.chat-local-image-preview-img') as HTMLImageElement;
    fireEvent.load(img);
    fireEvent.click(img);
    await waitFor(() => expect(document.querySelector('.fb-lightbox')).not.toBeNull());
    expect(revoked).not.toContain('blob:mock-1');

    // Unmount releases thumbnail + lightbox refs -> now evicted URL is revoked cleanly
    view.unmount();
    expect(revoked).toContain('blob:mock-1');

    // Explicit invalidation while IDB restore is in-flight must NOT create/leak a dangling objectUrl
    await cache.get(
      'srv:p02\0/repo/idb-race.png',
      async () => ({ dataUrl: 'https://host/api/server/s1/uploads/race-1/download', alt: 'race.png' }),
      30_010_000,
      { materializeStream: true, fetchImpl: fetchMock as unknown as typeof fetch },
    );
    await cache.flushWrites();
    cache.clearMemory();

    const pendingRestore = cache.get(
      'srv:p02\0/repo/idb-race.png',
      async () => ({ dataUrl: 'https://host/api/server/s1/uploads/race-2/download', alt: 'race.png' }),
      30_010_500,
      { materializeStream: true, fetchImpl: fetchMock as unknown as typeof fetch },
    );
    cache.invalidate('srv:p02\0/repo/idb-race.png');
    await pendingRestore;
    await new Promise((r) => setTimeout(r, 150));
    // Every created objectUrl must be revoked (zero dangling URLs; invalidated load skips materializing a 3rd URL).
    expect(revoked).toContain('blob:mock-1');
    expect(revoked).toContain('blob:mock-2');
    expect(revoked.length).toBe((URL.createObjectURL as ReturnType<typeof vi.fn>).mock.calls.length);
  });

  it('isolates explicit incognito sub-sessions from normal sessions even with untagged tail events on the same path (P0 #3)', async () => {
    installObjectUrlMock();
    const handlers = new Set<(msg: Record<string, unknown>) => void>();
    const fsReadFile = vi.fn((path: string, sessionName?: string) => {
      const reqId = `req:${sessionName}:${path}`;
      queueMicrotask(() => {
        for (const hFn of [...handlers]) {
          hFn({
            type: 'fs.read_response',
            requestId: reqId,
            path,
            status: 'ok',
            previewMode: 'stream',
            mimeType: 'image/png',
            downloadId: `dl-${sessionName}`,
          });
        }
      });
      return reqId;
    });
    const ws = {
      fsReadFile,
      onMessage: (fn: (msg: Record<string, unknown>) => void) => {
        handlers.add(fn);
        return () => { handlers.delete(fn); };
      },
    } as never;

    const fetchSpy = vi.fn(async (url: RequestInfo | URL) => new Response(new Uint8Array([1, 2, 3]), {
      status: 200,
      headers: { 'content-type': 'image/png', 'x-url': String(url) },
    }));
    vi.stubGlobal('fetch', fetchSpy);

    // Tail event has NO incognito marker — relies on explicit `incognito` prop from SubSessionWindow/SessionPane!
    const sharedPathEvents = [{
      eventId: 'ev-shared-1',
      type: 'assistant.text',
      ts: Date.now(),
      seq: 1,
      epoch: 1,
      payload: { text: 'Inspect /repo/shared.png' },
    }] as never;

    // 1. Load in incognito sub-session first
    const incView = render(
      h(ChatView, {
        serverId: 'srv-1',
        sessionId: 'deck_inc_sub',
        incognito: true,
        workdir: '/repo',
        ws,
        events: sharedPathEvents,
        loading: false,
      }),
    );
    await waitFor(() => expect(incView.container.querySelector('.chat-local-image-preview-img')?.getAttribute('src')).toBe('blob:mock-1'));
    expect(fsReadFile).toHaveBeenCalledTimes(1);
    incView.unmount();

    // 2. Normal session on SAME server/workdir/path must NOT hit incognito memory cache
    const normalView = render(
      h(ChatView, {
        serverId: 'srv-1',
        sessionId: 'deck_normal_main',
        incognito: false,
        workdir: '/repo',
        ws,
        events: sharedPathEvents,
        loading: false,
      }),
    );
    await waitFor(() => expect(normalView.container.querySelector('.chat-local-image-preview-img')?.getAttribute('src')).toBe('blob:mock-2'));
    expect(fsReadFile).toHaveBeenCalledTimes(2);
    normalView.unmount();

    // 3. Incognito session opening SAME path again must NOT hit normal session's memory or IDB cache
    cache.clearMemory();
    const incViewReload = render(
      h(ChatView, {
        serverId: 'srv-1',
        sessionId: 'deck_inc_sub',
        incognito: true,
        workdir: '/repo',
        ws,
        events: sharedPathEvents,
        loading: false,
      }),
    );
    await waitFor(() => expect(incViewReload.container.querySelector('.chat-local-image-preview-img')?.getAttribute('src')).toBe('blob:mock-3'));
    expect(fsReadFile).toHaveBeenCalledTimes(3);
    incViewReload.unmount();
    vi.unstubAllGlobals();
  });

  it('prevents stale LRU-evicted loads from overwriting newer retried or superseding IndexedDB records (Round 2 P0)', async () => {
    const t0 = 50_000_000;
    const key = 'srv:s1\0/repo/raced.png';
    let resolveLoadA!: (val: { dataUrl: string; alt?: string }) => void;
    const loadAPromise = cache.get(
      key,
      () => new Promise((resolve) => { resolveLoadA = resolve; }),
      t0,
    );

    // LRU-evict `key` from memoryCache by loading 256 other entries while A is still in-flight
    for (let i = 0; i < CHAT_IMAGE_MEMORY_CACHE_LIMIT; i += 1) {
      await cache.get(`srv:s1\0/repo/filler-${i}.png`, async () => ({
        dataUrl: `data:image/png;base64,${Buffer.from(`filler-${i}`).toString('base64')}`,
      }), t0 + 1 + i);
    }
    expect(cache.peek(key, t0 + 500)).toBeUndefined();

    // Explicit invalidate after LRU eviction, then load B and persist to IDB
    cache.invalidate(key);
    const dataB = `data:image/png;base64,${Buffer.from('BBBB').toString('base64')}`;
    const loadB = vi.fn(async () => ({ dataUrl: dataB, alt: 'B' }));
    const resB = await cache.get(key, loadB, t0 + 600);
    expect(resB.dataUrl).toBe(dataB);
    await cache.flushWrites();

    // Now stale in-flight load A finally finishes; it must NOT overwrite B in IDB
    const dataA = `data:image/png;base64,${Buffer.from('AAAA').toString('base64')}`;
    resolveLoadA({ dataUrl: dataA, alt: 'A' });
    await loadAPromise;
    await cache.flushWrites();

    // Simulated reload: must hit B from IndexedDB with zero network/load calls
    cache.clearMemory();
    const loadReload = vi.fn(async () => ({ dataUrl: 'data:image/png;base64,Q0NDQw==', alt: 'unexpected' }));
    const reloaded = await cache.get(key, loadReload, t0 + 1000);
    expect(reloaded.dataUrl).toBe(dataB);
    expect(reloaded.alt).toBe('B');
    expect(loadReload).not.toHaveBeenCalled();

    // Also verify slow LRU-evicted load superseded WITHOUT invalidate cannot overwrite newer load D
    const key2 = 'srv:s1\0/repo/raced-no-inv.png';
    let resolveLoadC!: (val: { dataUrl: string; alt?: string }) => void;
    const loadCPromise = cache.get(
      key2,
      () => new Promise((resolve) => { resolveLoadC = resolve; }),
      t0 + 2000,
    );
    for (let i = 0; i < CHAT_IMAGE_MEMORY_CACHE_LIMIT; i += 1) {
      await cache.get(`srv:s1\0/repo/filler2-${i}.png`, async () => ({
        dataUrl: `data:image/png;base64,${Buffer.from(`f2-${i}`).toString('base64')}`,
      }), t0 + 2001 + i);
    }
    const dataD = `data:image/png;base64,${Buffer.from('DDDD').toString('base64')}`;
    await cache.get(key2, async () => ({ dataUrl: dataD, alt: 'D' }), t0 + 2500);
    await cache.flushWrites();

    const dataC = `data:image/png;base64,${Buffer.from('CCCC').toString('base64')}`;
    resolveLoadC({ dataUrl: dataC, alt: 'C' });
    await loadCPromise;
    await cache.flushWrites();

    cache.clearMemory();
    const loadReload2 = vi.fn(async () => ({ dataUrl: 'data:image/png;base64,Q0NDQw==' }));
    const reloaded2 = await cache.get(key2, loadReload2, t0 + 3000);
    expect(reloaded2.dataUrl).toBe(dataD);
    expect(loadReload2).not.toHaveBeenCalled();

    // Trade-off check: slow LRU-evicted load that was NOT invalidated or superseded STILL persists to IDB
    const key3 = 'srv:s1\0/repo/slow-evicted-valid.png';
    let resolveLoadE!: (val: { dataUrl: string; alt?: string }) => void;
    const loadEPromise = cache.get(
      key3,
      () => new Promise((resolve) => { resolveLoadE = resolve; }),
      t0 + 4000,
    );
    for (let i = 0; i < CHAT_IMAGE_MEMORY_CACHE_LIMIT; i += 1) {
      await cache.get(`srv:s1\0/repo/filler3-${i}.png`, async () => ({
        dataUrl: `data:image/png;base64,${Buffer.from(`f3-${i}`).toString('base64')}`,
      }), t0 + 4001 + i);
    }
    const dataE = `data:image/png;base64,${Buffer.from('EEEE').toString('base64')}`;
    resolveLoadE({ dataUrl: dataE, alt: 'E' });
    await loadEPromise;
    await cache.flushWrites();

    cache.clearMemory();
    const loadReload3 = vi.fn(async () => ({ dataUrl: 'data:image/png;base64,Q0NDQw==' }));
    const reloaded3 = await cache.get(key3, loadReload3, t0 + 5000);
    expect(reloaded3.dataUrl).toBe(dataE);
    expect(loadReload3).not.toHaveBeenCalled();
  });

  it('bounds all in-memory metadata across 4096 distinct paths, invalidations, load failures, and expiry (Round 3 P0)', async () => {
    const t0 = 60_000_000;
    const total = 4096;

    // 1. Sequential 4096 distinct incognito paths with alternating invalidate() and periodic load failures
    for (let i = 0; i < total; i += 1) {
      const k = `inc:s1:sub\0/repo/unbounded-${i}.png`;
      if (i % 10 === 9) {
        await expect(
          cache.get(k, async () => { throw new Error('network_fail'); }, t0 + i, { persist: false }),
        ).rejects.toThrow('network_fail');
      } else {
        await cache.get(k, async () => ({ dataUrl: `data:image/png;base64,QQ==` }), t0 + i, { persist: false });
        if (i % 2 === 0) {
          cache.invalidate(k);
        }
      }
    }

    // 2. Also load an expired persisted entry with objectUrl, expire it via peek, and flush all async work
    const { revoked } = installObjectUrlMock();
    const fetchMock = vi.fn(async () => new Response(new Uint8Array([1, 2, 3]), {
      status: 200,
      headers: { 'content-type': 'image/png' },
    }));
    await cache.get(
      'srv:s1\0/repo/expire-bound.png',
      async () => ({ dataUrl: 'https://host/dl/expire-bound' }),
      t0 + total,
      { materializeStream: true, fetchImpl: fetchMock as unknown as typeof fetch },
    );
    expect(cache.peek('srv:s1\0/repo/expire-bound.png', t0 + total + CHAT_IMAGE_CACHE_TTL_MS + 1)).toBeUndefined();
    expect(revoked).toContain('blob:mock-1');

    await cache.flushWrites();
    const stats = cache.getStats();
    expect(stats.memoryCacheSize).toBeLessThanOrEqual(CHAT_IMAGE_MEMORY_CACHE_LIMIT);
    expect(stats.activeLoadCount).toBe(0);
    expect(stats.keyGenerationCount).toBeLessThanOrEqual(CHAT_IMAGE_MEMORY_CACHE_LIMIT);
    expect(stats.revalidationInFlightCount).toBe(0);
    expect(stats.revalidationPendingForceCount).toBe(0);
    expect(stats.subscriberCount).toBe(0);
    expect(stats.pendingWritesCount).toBe(0);
    expect(stats.pendingDeletesCount).toBe(0);
    expect(stats.objectUrlRefCount).toBe(0);
  });

  it('revalidates same-path images with SWR, upgrades legacy IDB records, deduplicates within cooldown, handles ENOENT vs offline, and respects incognito', async () => {
    const t0 = 80_000_000;
    const key = 'server:s1\0/repo/diagram.png';
    const events: Array<{ kind: string; dataUrl?: string; fileVersion?: string }> = [];
    const unsub = cache.subscribe(key, (ev) => {
      if (ev.kind === 'updated') events.push({ kind: ev.kind, dataUrl: ev.result.dataUrl, fileVersion: ev.fileVersion });
      else events.push({ kind: ev.kind });
    });

    // 1. Seed initial image v1
    await cache.get(
      key,
      async () => ({ dataUrl: 'data:image/png;base64,AAAA', alt: 'diagram.png', fileVersion: '100:1000' }),
      t0,
    );
    await cache.flushWrites();

    // 2. Cooldown blocks redundant immediate revalidation unless force: true
    const revalidateFn = vi.fn(async () => ({ dataUrl: '', notModified: true, fileVersion: '100:1000' }));
    const skipped = await cache.revalidate(key, revalidateFn, t0 + 200);
    expect(skipped.status).toBe('skipped_cooldown');
    expect(revalidateFn).not.toHaveBeenCalled();

    // 3. Matching fileVersion returns not_modified with zero subscriber churn
    const notMod = await cache.revalidate(key, revalidateFn, t0 + cache.revalidateCooldownMs + 10);
    expect(notMod).toEqual({ status: 'not_modified', fileVersion: '100:1000' });
    expect(revalidateFn).toHaveBeenCalledWith('100:1000');
    expect(events).toHaveLength(0);

    // 4. In-flight deduplication merges concurrent revalidations
    let resolveSlow!: (v: { dataUrl: string; fileVersion: string }) => void;
    const slowRevalidate = vi.fn(() => new Promise<{ dataUrl: string; fileVersion: string }>((resolve) => {
      resolveSlow = resolve;
    }));
    const p1 = cache.revalidate(key, slowRevalidate, t0 + 5_000);
    const p2 = cache.revalidate(key, slowRevalidate, t0 + 5_001);
    expect(slowRevalidate).toHaveBeenCalledTimes(1);
    resolveSlow({ dataUrl: 'data:image/png;base64,BBBB', fileVersion: '120:2000' });
    const [r1, r2] = await Promise.all([p1, p2]);
    expect(r1.status).toBe('updated');
    expect(r2.status).toBe('updated');
    expect(events).toEqual([{ kind: 'updated', dataUrl: 'data:image/png;base64,BBBB', fileVersion: '120:2000' }]);
    await cache.flushWrites();

    // 5. Simulated reload restores v2 and its fileVersion from IndexedDB
    cache.clearMemory();
    const restored = await cache.get(
      key,
      async () => { throw new Error('should_not_load'); },
      t0 + 6_000,
    );
    expect(restored.dataUrl).toBe('data:image/png;base64,BBBB');
    expect(restored.fileVersion).toBe('120:2000');

    // 6. Real legacy IndexedDB record (written directly without fileVersion or lastRevalidatedAt),
    // flushed, memory-cleared, restored from IDB, upgraded via revalidate, and re-verified after reload.
    const legacyKey = 'server:s1\0/repo/legacy.png';
    await new Promise<void>((resolve, reject) => {
      const openReq = indexedDB.open(CHAT_IMAGE_IDB_DB_NAME, CHAT_IMAGE_IDB_DB_VERSION);
      openReq.onupgradeneeded = () => {
        const db = openReq.result;
        if (!db.objectStoreNames.contains(CHAT_IMAGE_IDB_STORE_NAME)) {
          db.createObjectStore(CHAT_IMAGE_IDB_STORE_NAME, { keyPath: 'key' });
        }
      };
      openReq.onsuccess = () => {
        const db = openReq.result;
        const tx = db.transaction(CHAT_IMAGE_IDB_STORE_NAME, 'readwrite');
        tx.objectStore(CHAT_IMAGE_IDB_STORE_NAME).put({
          key: legacyKey,
          dataUrl: 'data:image/png;base64,OLD1',
          mimeType: 'image/png',
          alt: 'legacy.png',
          byteSize: 4,
          createdAt: t0,
          expiresAt: t0 + CHAT_IMAGE_CACHE_TTL_MS,
          lastAccessedAt: t0,
        });
        tx.oncomplete = () => { db.close(); resolve(); };
        tx.onerror = () => { db.close(); reject(tx.error); };
      };
      openReq.onerror = () => reject(openReq.error);
    });
    cache.clearMemory();
    const legacyRestored = await cache.get(
      legacyKey,
      async () => { throw new Error('must_restore_legacy_from_idb'); },
      t0 + 1_000,
    );
    expect(legacyRestored.dataUrl).toBe('data:image/png;base64,OLD1');
    expect(legacyRestored.fileVersion).toBeUndefined();
    const upgraded = await cache.revalidate(
      legacyKey,
      async (ver) => {
        expect(ver).toBeUndefined();
        return { dataUrl: 'data:image/png;base64,NEW1', fileVersion: '200:3000' };
      },
      t0 + 10_000,
    );
    expect(upgraded.status).toBe('updated');
    expect(cache.peek(legacyKey, t0 + 10_001)?.fileVersion).toBe('200:3000');
    await cache.flushWrites();
    cache.clearMemory();
    const legacyAfterReload = await cache.get(
      legacyKey,
      async () => { throw new Error('must_restore_upgraded_from_idb'); },
      t0 + 11_000,
    );
    expect(legacyAfterReload.dataUrl).toBe('data:image/png;base64,NEW1');
    expect(legacyAfterReload.fileVersion).toBe('200:3000');

    // 7. Offline/timeout error keeps cached image; explicit ENOENT deletes and notifies
    await cache.get(
      key,
      async () => { throw new Error('must_restore_v2_from_idb'); },
      t0 + 19_000,
    );
    const errRes = await cache.revalidate(key, async () => { throw new Error('timeout'); }, t0 + 20_000);
    expect(errRes.status).toBe('error');
    expect(cache.peek(key, t0 + 20_001)?.result.dataUrl).toBe('data:image/png;base64,BBBB');

    const enoentErr = Object.assign(new Error('ENOENT'), { code: 'ENOENT' });
    const delRes = await cache.revalidate(key, async () => { throw enoentErr; }, t0 + 25_000);
    expect(delRes.status).toBe('deleted');
    expect(cache.peek(key, t0 + 25_001)).toBeUndefined();
    expect(events[events.length - 1]).toEqual({ kind: 'deleted' });
    await cache.flushWrites();

    // 8. Incognito supports memory revalidation without writing or deleting in IndexedDB
    const incKey = 'incognito:s1:sub\0/repo/inc.png';
    const txSpy = vi.spyOn(IDBDatabase.prototype, 'transaction');
    const putSpy = vi.spyOn(IDBObjectStore.prototype, 'put');
    const delSpy = vi.spyOn(IDBObjectStore.prototype, 'delete');
    await cache.get(incKey, async () => ({ dataUrl: 'data:image/png;base64,INC1', fileVersion: '10:1' }), t0, { persist: false });
    const incUpd = await cache.revalidate(
      incKey,
      async () => ({ dataUrl: 'data:image/png;base64,INC2', fileVersion: '12:2' }),
      t0 + 30_000,
      { persist: false, force: true },
    );
    expect(incUpd.status).toBe('updated');
    expect(cache.peek(incKey, t0 + 30_001)?.result.dataUrl).toBe('data:image/png;base64,INC2');
    const incDel = await cache.revalidate(
      incKey,
      async () => { throw Object.assign(new Error('ENOENT'), { code: 'ENOENT' }); },
      t0 + 35_000,
      { persist: false, force: true },
    );
    expect(incDel.status).toBe('deleted');
    cache.invalidate('incognito:s1:sub\0/repo/uncached-inc.png', { persist: false });
    await cache.flushWrites();
    expect(txSpy).not.toHaveBeenCalled();
    expect(putSpy).not.toHaveBeenCalled();
    expect(delSpy).not.toHaveBeenCalled();
    txSpy.mockRestore();
    putSpy.mockRestore();
    delSpy.mockRestore();

    unsub();
    expect(cache.getStats().subscriberCount).toBe(0);
    expect(cache.getStats().revalidationInFlightCount).toBe(0);
  });

  it('queues forced revalidation behind in-flight request, blocks stale initial load/ENOENT, and preserves visible image on stream failure', async () => {
    const { revoked } = installObjectUrlMock();
    const {
      rememberAttachmentPreview,
      getAttachmentPreview,
      forgetAttachmentPreview,
    } = await import('../../src/attachment-preview-cache.js');
    const {
      retainChatImagePreviewUrl,
      releaseChatImagePreviewUrl,
    } = await import('../../src/chat-image-preview-cache.js');

    const t0 = 90_000_000;
    const key = 'server:s1\0/repo/race.png';

    // A. Seed v1, delay conditional revalidate returning notModified, trigger force v2 mid-flight -> v2 MUST run
    await cache.get(key, async () => ({ dataUrl: 'data:image/png;base64,V1', fileVersion: '3:1000' }), t0);
    let resolveOld!: (r: any) => void;
    const v1Call = vi.fn(() => new Promise<any>((resolve) => { resolveOld = resolve; }));
    const v2Call = vi.fn(async () => ({ dataUrl: 'data:image/png;base64,V2', fileVersion: '3:2000' }));

    const p1 = cache.revalidate(key, v1Call, t0 + 5_000);
    const p2 = cache.revalidate(key, v2Call, t0 + 5_100, { force: true });
    resolveOld({ dataUrl: '', notModified: true, fileVersion: '3:1000' });
    const [r1, r2] = await Promise.all([p1, p2]);
    expect(r1.status).toBe('not_modified');
    expect(r2.status).toBe('updated');
    expect(v2Call).toHaveBeenCalledTimes(1);
    expect(cache.peek(key, t0 + 5_200)?.fileVersion).toBe('3:2000');

    // B. Initial load in flight when revalidate commits newer version -> initial promise resolves to newer version
    const keyB = 'server:s1\0/repo/init-race.png';
    let resolveInit: ((r: any) => void) | undefined;
    const initPromise = cache.get(keyB, () => new Promise((resolve) => { resolveInit = resolve; }), t0);
    await waitFor(() => expect(resolveInit).toBeDefined());
    const updB = await cache.revalidate(
      keyB,
      async () => ({ dataUrl: 'data:image/png;base64,NEWB', fileVersion: '3:2000' }),
      t0 + 1,
      { force: true },
    );
    expect(updB.status).toBe('updated');
    resolveInit!({ dataUrl: 'data:image/png;base64,OLDB', fileVersion: '3:1000' });
    const initRes = await initPromise;
    expect(initRes.dataUrl).toBe('data:image/png;base64,NEWB');
    expect(initRes.fileVersion).toBe('3:2000');
    expect(cache.peek(keyB, t0 + 2)?.fileVersion).toBe('3:2000');

    // C. Late ENOENT from invalidated revalidate MUST NOT delete newly reloaded entry
    let rejectOldEnoent!: (err: Error) => void;
    const enoentP = cache.revalidate(
      keyB,
      () => new Promise((_, reject) => { rejectOldEnoent = reject; }),
      t0 + 5_000,
      { force: true },
    );
    cache.invalidate(keyB);
    await cache.get(keyB, async () => ({ dataUrl: 'data:image/png;base64,FRESH', fileVersion: '3:3000' }), t0 + 5_001);
    rejectOldEnoent(Object.assign(new Error('ENOENT'), { code: 'ENOENT' }));
    const enoentRes = await enoentP;
    expect(enoentRes.status).toBe('error');
    expect(cache.peek(keyB, t0 + 5_002)?.fileVersion).toBe('3:3000');

    // D. Stream failure (offline / HTTP 500 / empty blob) MUST keep visible v1 and NOT call onReplaced
    const keyD = 'server:s1\0/repo/stream-fail.png';
    const eventsD: any[] = [];
    const unsubD = cache.subscribe(keyD, (ev) => eventsD.push(ev));
    await cache.get(keyD, async () => ({ dataUrl: 'data:image/png;base64,SAFE', fileVersion: '10:1' }), t0);
    const onReplaced = vi.fn();
    for (const fetchImpl of [
      vi.fn(async () => { throw new Error('offline'); }),
      vi.fn(async () => new Response('fail', { status: 500 })),
      vi.fn(async () => new Response(new Blob([], { type: 'image/png' }), { status: 200 })),
    ]) {
      const failRes = await cache.revalidate(
        keyD,
        async () => ({ dataUrl: 'https://host/dl/v2', fileVersion: '20:2' }),
        t0 + 10_000,
        { force: true, materializeStream: true, fetchImpl, onReplaced },
      );
      expect(failRes.status).toBe('error');
    }
    expect(onReplaced).not.toHaveBeenCalled();
    expect(eventsD).toHaveLength(0);
    expect(cache.peek(keyD, t0 + 10_001)?.result.dataUrl).toBe('data:image/png;base64,SAFE');
    unsubD();

    // E. Attachment preview URL identity check + shared retain/release keeps old URL alive while mounted
    const attPath = '/repo/att-atomic.png';
    rememberAttachmentPreview(attPath, new File(['old'], 'att-atomic.png', { type: 'image/png' }));
    const oldAttUrl = getAttachmentPreview(attPath)!;
    retainChatImagePreviewUrl(oldAttUrl);
    expect(forgetAttachmentPreview(attPath, 'blob:wrong-id')).toBe(false);
    expect(getAttachmentPreview(attPath)).toBe(oldAttUrl);
    expect(forgetAttachmentPreview(attPath, oldAttUrl)).toBe(true);
    expect(getAttachmentPreview(attPath)).toBeUndefined();
    expect(revoked).not.toContain(oldAttUrl);
    releaseChatImagePreviewUrl(oldAttUrl);
    expect(revoked).toContain(oldAttUrl);
  });

  it('ChatView integration: preserves fresh upload preview, refreshes on foreground resume, assistant.text, user.message attachment, and ignores prepended history', async () => {
    installObjectUrlMock();
    const {
      rememberAttachmentPreview,
      forgetAttachmentPreview,
    } = await import('../../src/attachment-preview-cache.js');

    const daemonPath = '/repo/live-shot.png';
    rememberAttachmentPreview(daemonPath, new File(['v1'], 'live-shot.png', { type: 'image/png' }), { serverId: 'srv-cv', sessionName: 'deck_cv_test' });
    const fsReadFile = vi.fn();
    const handlers = new Set<(msg: any) => void>();
    let seq = 0;
    const ws = {
      connected: true,
      fsReadFile: fsReadFile.mockImplementation((path: string, sessionName?: string, opts?: unknown) => {
        seq += 1;
        return `req-${seq}`;
      }),
      onMessage: vi.fn((cb: (msg: any) => void) => {
        handlers.add(cb);
        return () => handlers.delete(cb);
      }),
    };
    const emitResponse = (requestId: string, overrides: Record<string, unknown>) => {
      for (const h of handlers) {
        h({
          type: 'fs.read_response',
          requestId,
          path: daemonPath,
          status: 'ok',
          encoding: 'base64',
          mimeType: 'image/png',
          ...overrides,
        });
      }
    };

    try {
      const baseEvents = [
        {
          eventId: 'u-1',
          type: 'user.message',
          ts: 10_000,
          payload: {
            text: `#1:(${daemonPath}) initial`,
            attachments: [{ id: 'a1', originalName: 'live-shot.png', mime: 'image/png', size: 10, daemonPath }],
          },
        },
      ];
      const renderChat = (events: unknown[]) => h(ChatView as any, {
        events,
        loading: false,
        serverId: 'srv-cv',
        sessionId: 'deck_cv_test',
        ws,
      });
      const { container, rerender } = render(renderChat(baseEvents));

      await waitFor(() => expect(container.querySelector('.chat-local-image-preview-img')).not.toBeNull());
      expect(fsReadFile).not.toHaveBeenCalled();

      // Open lightbox
      fireEvent.click(container.querySelector('.chat-local-image-preview-img') as HTMLImageElement);
      await waitFor(() => expect(document.querySelector('.fb-lightbox img')).not.toBeNull());

      // 1. Prepended older history pagination mentioning the same filename MUST NOT trigger revalidation of daemonPath
      rerender(renderChat([
        { eventId: 'u-old', type: 'assistant.text', ts: 1_000, payload: { text: 'old history note mentioning live-shot.png' } },
        ...baseEvents,
      ]));
      await new Promise((r) => setTimeout(r, 15));
      expect(fsReadFile.mock.calls.filter((c) => c[0] === daemonPath)).toHaveLength(0);
      fsReadFile.mockClear();

      // 2. New assistant.text referencing live-shot.png force-revalidates daemonPath and updates thumbnail + open lightbox
      const withAssistant = [
        { eventId: 'u-old', type: 'assistant.text', ts: 1_000, payload: { text: 'old history note mentioning live-shot.png' } },
        ...baseEvents,
        { eventId: 'a-2', type: 'assistant.text', ts: 20_000, payload: { text: 'updated live-shot.png' } },
      ];
      const reqCountForDaemonPath = () => fsReadFile.mock.calls.filter((c) => c[0] === daemonPath).length;
      const lastReqIdForDaemonPath = () => {
        const idx = [...fsReadFile.mock.calls].map((c) => c[0]).lastIndexOf(daemonPath);
        return fsReadFile.mock.results[idx]?.value as string;
      };
      rerender(renderChat(withAssistant));
      await waitFor(() => expect(reqCountForDaemonPath()).toBe(1));
      emitResponse(lastReqIdForDaemonPath(), { content: 'VjI=', size: 20, mtimeMs: 2000, fileVersion: '20:2000' });
      await waitFor(() => {
        expect(container.querySelector('.chat-local-image-preview-img')?.getAttribute('src')).toBe('data:image/png;base64,VjI=');
        expect(document.querySelector('.fb-lightbox img')?.getAttribute('src')).toBe('data:image/png;base64,VjI=');
      });

      // 3. New user.message referencing same daemonPath via attachments force-revalidates to V3
      rerender(renderChat([
        ...withAssistant,
        {
          eventId: 'u-3',
          type: 'user.message',
          ts: 30_000,
          payload: {
            text: 're-uploaded',
            attachments: [{ id: 'a3', originalName: 'live-shot.png', mime: 'image/png', size: 30, daemonPath }],
          },
        },
      ]));
      await waitFor(() => expect(reqCountForDaemonPath()).toBe(2));
      emitResponse(lastReqIdForDaemonPath(), { content: 'VjM=', size: 30, mtimeMs: 3000, fileVersion: '30:3000' });
      await waitFor(() => {
        expect(container.querySelector('.chat-local-image-preview-img')?.getAttribute('src')).toBe('data:image/png;base64,VjM=');
        expect(document.querySelector('.fb-lightbox img')?.getAttribute('src')).toBe('data:image/png;base64,VjM=');
      });

      // 4. Foreground resume (visibilitychange + focus fired together) coalesces to ONE revalidation
      Object.defineProperty(document, 'visibilityState', { configurable: true, value: 'visible' });
      document.dispatchEvent(new Event('visibilitychange'));
      window.dispatchEvent(new Event('focus'));
      await waitFor(() => expect(reqCountForDaemonPath()).toBe(3));
      await new Promise((r) => setTimeout(r, 15));
      expect(reqCountForDaemonPath()).toBe(3);
      emitResponse(lastReqIdForDaemonPath(), { content: 'VjQ=', size: 40, mtimeMs: 4000, fileVersion: '40:4000' });
      await waitFor(() => {
        expect(container.querySelector('.chat-local-image-preview-img')?.getAttribute('src')).toBe('data:image/png;base64,VjQ=');
        expect(document.querySelector('.fb-lightbox img')?.getAttribute('src')).toBe('data:image/png;base64,VjQ=');
      });
    } finally {
      forgetAttachmentPreview(daemonPath, undefined, { serverId: 'srv-cv', sessionName: 'deck_cv_test' });
    }
  });

  it('Round 2 P0 regressions: stale ENOENT does not cancel queued force or notify delete, and stale onLoadFailed does not clear newer version', async () => {
    const t0 = 95_000_000;
    const key = 'server:s1\0/repo/r2-enoent.png';
    const events: Array<{ kind: string; fileVersion?: string }> = [];
    const unsub = cache.subscribe(key, (ev) => {
      events.push(ev.kind === 'updated' ? { kind: 'updated', fileVersion: ev.fileVersion } : { kind: 'deleted' });
    });

    const rawV1Failed = vi.fn();
    const v1 = await cache.get(
      key,
      async () => ({ dataUrl: 'data:image/png;base64,V1', fileVersion: '3:1000', onLoadFailed: rawV1Failed }),
      t0,
    );

    // 1. In-flight v1 rejects ENOENT while force v2 is queued -> v2 MUST run and decide; zero deleted broadcast
    let rejectOld!: (err: Error) => void;
    const onDeletedOld = vi.fn();
    const p1 = cache.revalidate(
      key,
      () => new Promise((_, reject) => { rejectOld = reject; }),
      t0 + 5_000,
      { onDeleted: onDeletedOld },
    );
    const v2Call = vi.fn(async () => ({ dataUrl: 'data:image/png;base64,V2', fileVersion: '3:2000' }));
    const p2 = cache.revalidate(key, v2Call, t0 + 5_100, { force: true });

    rejectOld(Object.assign(new Error('ENOENT'), { code: 'ENOENT' }));
    const [r1, r2] = await Promise.all([p1, p2]);
    expect(r1.status).toBe('error');
    expect(r2.status).toBe('updated');
    expect(onDeletedOld).not.toHaveBeenCalled();
    expect(v2Call).toHaveBeenCalledTimes(1);
    expect(events).toEqual([{ kind: 'updated', fileVersion: '3:2000' }]);
    expect(cache.peek(key, t0 + 5_200)?.fileVersion).toBe('3:2000');

    // 2. Calling stale v1.onLoadFailed after refresh to 3:2000 MUST NOT invoke rawV1Failed or delete 3:2000
    v1.onLoadFailed?.();
    expect(rawV1Failed).not.toHaveBeenCalled();
    expect(cache.peek(key, t0 + 5_201)?.fileVersion).toBe('3:2000');
    unsub();

    // 3. After LRU eviction + late response, keyGeneration table stays bounded
    let resolveLate!: (r: any) => void;
    const evictedKey = 'inc:s1:sub\0/repo/evicted-late.png';
    const latePromise = cache.get(
      evictedKey,
      () => new Promise((resolve) => { resolveLate = resolve; }),
      t0 + 6_000,
      { persist: false },
    );
    await waitFor(() => expect(resolveLate).toBeDefined());
    for (let i = 0; i < CHAT_IMAGE_MEMORY_CACHE_LIMIT + 5; i += 1) {
      await cache.get(
        `inc:s1:sub\0/repo/fill-${i}.png`,
        async () => ({ dataUrl: 'data:image/png;base64,QQ==' }),
        t0 + 6_001 + i,
        { persist: false },
      );
    }
    resolveLate({ dataUrl: 'data:image/png;base64,LATE', fileVersion: '1:1' });
    await latePromise;
    await cache.flushWrites();
    expect(cache.getStats().keyGenerationCount).toBeLessThanOrEqual(CHAT_IMAGE_MEMORY_CACHE_LIMIT);
    expect(cache.getStats().revalidationPendingForceCount).toBe(0);
  });

  it('Round 2 P0 regressions: upload grace timer survives mount without clicks/messages, and streaming completion triggers in same render batch with appended/prepended events', async () => {
    installObjectUrlMock();
    const {
      rememberAttachmentPreview,
      forgetAttachmentPreview,
    } = await import('../../src/attachment-preview-cache.js');

    // A. Upload grace timer survives parent initial mount effect and fires at 10s with NO clicks/messages/focus
    vi.useFakeTimers();
    const daemonPath = '/repo/grace-shot.png';
    const origNow = Date.now;
    let fakeNow = 1_000_000;
    Date.now = () => fakeNow;
    rememberAttachmentPreview(daemonPath, new File(['v1'], 'grace-shot.png', { type: 'image/png' }), { serverId: 'srv-grace', sessionName: 'deck_grace_test' });

    const fsReadFile = vi.fn(() => 'req-grace');
    const handlers = new Set<(msg: any) => void>();
    const ws = {
      connected: true,
      fsReadFile,
      onMessage: vi.fn((cb: (msg: any) => void) => {
        handlers.add(cb);
        return () => handlers.delete(cb);
      }),
    };
    const renderChat = (events: unknown[], sessionId = 'deck_grace_test') => h(ChatView as any, {
      events,
      loading: false,
      serverId: 'srv-grace',
      sessionId,
      ws,
    });

    try {
      const { rerender, unmount } = render(renderChat([
        {
          eventId: 'u-grace',
          type: 'user.message',
          ts: 10_000,
          payload: {
            text: `#1:(${daemonPath}) check`,
            attachments: [{ id: 'g1', originalName: 'grace-shot.png', mime: 'image/png', size: 10, daemonPath }],
          },
        },
      ]));
      await vi.advanceTimersByTimeAsync(100);
      expect(fsReadFile).not.toHaveBeenCalled();

      // Advance past the 10s grace period with NO click, NO new message, NO focus change
      fakeNow += 10_100;
      await vi.advanceTimersByTimeAsync(10_100);
      expect(fsReadFile).toHaveBeenCalledTimes(1);
      expect(fsReadFile).toHaveBeenCalledWith(daemonPath, 'deck_grace_test', { chatFileReference: true });

      // Scope switch preserves freshly registered grace timer in the new scope
      fsReadFile.mockClear();
      const scope2Path = '/repo/grace-scope2.png';
      rememberAttachmentPreview(scope2Path, new File(['s2'], 'grace-scope2.png', { type: 'image/png' }), { serverId: 'srv-grace', sessionName: 'deck_grace_scope2' });
      rerender(renderChat([
        {
          eventId: 'u-grace-2',
          type: 'user.message',
          ts: 20_000,
          payload: {
            text: `#1:(${scope2Path}) check`,
            attachments: [{ id: 'g2', originalName: 'grace-scope2.png', mime: 'image/png', size: 10, daemonPath: scope2Path }],
          },
        },
      ], 'deck_grace_scope2'));
      await vi.advanceTimersByTimeAsync(100);
      expect(fsReadFile).not.toHaveBeenCalled();
      fakeNow += 10_100;
      await vi.advanceTimersByTimeAsync(10_100);
      expect(fsReadFile).toHaveBeenCalledTimes(1);
      expect(fsReadFile).toHaveBeenCalledWith(scope2Path, 'deck_grace_scope2', { chatFileReference: true });

      unmount();
      forgetAttachmentPreview(scope2Path, undefined, { serverId: 'srv-grace', sessionName: 'deck_grace_scope2' });
    } finally {
      vi.useRealTimers();
      Date.now = origNow;
      forgetAttachmentPreview(daemonPath, undefined, { serverId: 'srv-grace', sessionName: 'deck_grace_test' });
    }

    // B. Streaming assistant.text completing in the same render batch as an appended tool.result AND after prepended history
    const streamPath = '/repo/stream-done.png';
    rememberAttachmentPreview(streamPath, new File(['s1'], 'stream-done.png', { type: 'image/png' }), { serverId: 'srv-stream', sessionName: 'deck_stream_test' });
    const streamRead = vi.fn(() => 'req-stream');
    const streamWs = {
      connected: true,
      fsReadFile: streamRead,
      onMessage: vi.fn(() => () => {}),
    };
    const renderStreamChat = (events: unknown[]) => h(ChatView as any, {
      events,
      loading: false,
      serverId: 'srv-stream',
      sessionId: 'deck_stream_test',
      ws: streamWs,
    });

    try {
      const u1 = {
        eventId: 'u-stream',
        type: 'user.message',
        ts: 10_000,
        payload: {
          text: `#1:(${streamPath}) check`,
          attachments: [{ id: 's1', originalName: 'stream-done.png', mime: 'image/png', size: 10, daemonPath: streamPath }],
        },
      };
      const { container, rerender } = render(renderStreamChat([
        u1,
        { eventId: 'a-stream', type: 'assistant.text', ts: 15_000, payload: { text: 'working...', streaming: true } },
      ]));
      await waitFor(() => expect(container.querySelector('.chat-local-image-preview-img')).not.toBeNull());
      expect(streamRead).not.toHaveBeenCalled();

      // Complete a-stream AND prepend older history AND append tool.result in ONE render batch
      rerender(renderStreamChat([
        { eventId: 'u-prepended', type: 'user.message', ts: 1_000, payload: { text: 'older history' } },
        u1,
        { eventId: 'a-stream', type: 'assistant.text', ts: 15_000, payload: { text: 'done stream-done.png', streaming: false } },
        { eventId: 't-after', type: 'tool.result', ts: 16_000, payload: { output: 'ok' } },
      ]));
      await waitFor(() => expect(streamRead.mock.calls.filter((c) => c[0] === streamPath)).toHaveLength(1));
    } finally {
      forgetAttachmentPreview(streamPath, undefined, { serverId: 'srv-stream', sessionName: 'deck_stream_test' });
    }
  });
});
