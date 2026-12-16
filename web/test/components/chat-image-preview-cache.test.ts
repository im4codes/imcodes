/**
 * @vitest-environment jsdom
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { h } from 'preact';
import { cleanup, render, waitFor } from '@testing-library/preact';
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
  CHAT_IMAGE_IDB_MAX_SINGLE_BYTES,
  CHAT_IMAGE_IDB_STORE_NAME,
} = await import('../../src/chat-image-preview-cache.js');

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
});
