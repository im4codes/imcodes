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
      const tx = db.transaction(CHAT_IMAGE_IDB_STORE_NAME, 'readwrite');
      const store = tx.objectStore(CHAT_IMAGE_IDB_STORE_NAME);
      for (let i = 1; i < CHAT_IMAGE_IDB_MAX_ENTRIES - 1; i++) {
        store.put({
          key: `prefill:${i}`,
          dataUrl: 'data:image/png;base64,QQ==',
          mimeType: 'image/png',
          alt: `${i}.png`,
          byteSize: 1024,
          createdAt: t0,
          expiresAt: t0 + CHAT_IMAGE_CACHE_TTL_MS,
          lastAccessedAt: t0 + i,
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
      const tx = db.transaction(CHAT_IMAGE_IDB_STORE_NAME, 'readwrite');
      const store = tx.objectStore(CHAT_IMAGE_IDB_STORE_NAME);
      store.clear();
      for (let i = 0; i < 9; i++) {
        store.put({
          key: `big:${i}`,
          dataUrl: 'data:image/png;base64,QQ==',
          mimeType: 'image/png',
          alt: `big-${i}.png`,
          byteSize: 16 * 1024 * 1024,
          createdAt: t0,
          expiresAt: t0 + CHAT_IMAGE_CACHE_TTL_MS,
          lastAccessedAt: t0 + i,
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
    expect(revoked).toContain('blob:mock-3');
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
    expect(stats.revalidationInFlightCount).toBe(0);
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

    // 6. Legacy record without fileVersion (memory cleared, re-seeded with no version) upgrades smoothly
    const legacyKey = 'server:s1\0/repo/legacy.png';
    await cache.get(legacyKey, async () => ({ dataUrl: 'data:image/png;base64,OLD1' }), t0);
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

    // 7. Offline/timeout error keeps cached image; explicit ENOENT deletes and notifies
    const errRes = await cache.revalidate(key, async () => { throw new Error('timeout'); }, t0 + 20_000);
    expect(errRes.status).toBe('error');
    expect(cache.peek(key, t0 + 20_001)?.result.dataUrl).toBe('data:image/png;base64,BBBB');

    const enoentErr = Object.assign(new Error('ENOENT'), { code: 'ENOENT' });
    const delRes = await cache.revalidate(key, async () => { throw enoentErr; }, t0 + 25_000);
    expect(delRes.status).toBe('deleted');
    expect(cache.peek(key, t0 + 25_001)).toBeUndefined();
    expect(events[events.length - 1]).toEqual({ kind: 'deleted' });

    // 8. Incognito supports memory revalidation without writing to IndexedDB
    const incKey = 'incognito:s1:sub\0/repo/inc.png';
    await cache.get(incKey, async () => ({ dataUrl: 'data:image/png;base64,INC1', fileVersion: '10:1' }), t0, { persist: false });
    const incUpd = await cache.revalidate(
      incKey,
      async () => ({ dataUrl: 'data:image/png;base64,INC2', fileVersion: '12:2' }),
      t0 + 30_000,
      { persist: false, force: true },
    );
    expect(incUpd.status).toBe('updated');
    expect(cache.peek(incKey, t0 + 30_001)?.result.dataUrl).toBe('data:image/png;base64,INC2');

    unsub();
    expect(cache.getStats().subscriberCount).toBe(0);
    expect(cache.getStats().revalidationInFlightCount).toBe(0);
  });
});
