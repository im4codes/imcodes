/**
 * @vitest-environment jsdom
 */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import {
  __resetRepoPageCacheMemoryForTests,
  clearRepoPageCache,
  flushRepoPageCachePersist,
  getRepoPageCache,
  makeRepoPageCacheKey,
  REPO_PAGE_CACHE_MAX_ENTRIES,
  REPO_PAGE_CACHE_MAX_STORAGE_CHARS,
  REPO_PAGE_CACHE_MAX_STORAGE_ENTRIES,
  REPO_PAGE_CACHE_PERSIST_DEBOUNCE_MS,
  REPO_PAGE_CACHE_STORAGE_KEY,
  setRepoPageCache,
  type RepoPageMemoryCacheEntry,
} from '../src/repo-page-cache.js';

const localStorageStore: Record<string, string> = {};
Object.defineProperty(globalThis, 'localStorage', {
  value: {
    getItem: (k: string) => localStorageStore[k] ?? null,
    setItem: (k: string, v: string) => { localStorageStore[k] = v; },
    removeItem: (k: string) => { delete localStorageStore[k]; },
    clear: () => { for (const k of Object.keys(localStorageStore)) delete localStorageStore[k]; },
    get length() { return Object.keys(localStorageStore).length; },
    key: (i: number) => Object.keys(localStorageStore)[i] ?? null,
  },
  writable: true,
  configurable: true,
});

function makeEmptyTab() {
  return {
    items: [],
    page: 1,
    hasMore: false,
    loading: false,
    refreshing: false,
    error: null,
    fetched: false,
  };
}

function makeHeavyEntry(repo: string, opts?: { titleSize?: number; detailSize?: number; items?: number; updatedAt?: number }): RepoPageMemoryCacheEntry {
  const itemCount = opts?.items ?? 50;
  const titlePad = 'X'.repeat(opts?.titleSize ?? 800);
  const detailSize = opts?.detailSize ?? 12_000;
  return {
    context: { status: 'ok', provider: 'github', owner: 'acme', repo, defaultBranch: 'main' },
    contextFetchedAt: 1000,
    tabs: {
      issues: {
        items: Array.from({ length: itemCount }, (_, i) => ({
          number: i + 1,
          title: `${repo}-issue-${i}-${titlePad}`,
          state: 'open',
        })),
        page: 1,
        hasMore: false,
        loading: false,
        refreshing: false,
        error: null,
        fetched: true,
        fetchedAt: 1000,
      },
      prs: makeEmptyTab(),
      branches: makeEmptyTab(),
      commits: makeEmptyTab(),
      actions: makeEmptyTab(),
    },
    expandedKey: detailSize > 0 ? 'issues:1' : null,
    detailData: detailSize > 0 ? [['issues:1', { body: 'D'.repeat(detailSize), comments: [] }]] : [],
    callbacks: [],
    callbackRuntimeEnabled: false,
    updatedAt: opts?.updatedAt ?? 1000,
  };
}

describe('repo-page-cache persistence bounds, debouncing, short-circuit, and memory trim', () => {
  beforeEach(() => {
    vi.useFakeTimers();
    for (const k of Object.keys(localStorageStore)) delete localStorageStore[k];
    __resetRepoPageCacheMemoryForTests();
  });

  afterEach(() => {
    clearRepoPageCache();
    vi.useRealTimers();
  });

  it('coalesces rapid writes with trailing debounce and short-circuits identical payloads (even with advancing updatedAt)', () => {
    const origSetItem = localStorage.setItem;
    const setItemSpy = vi.fn((k: string, v: string) => origSetItem(k, v));
    localStorage.setItem = setItemSpy;
    try {
      const key = makeRepoPageCacheKey({ serverId: 'srv-db', projectDir: '/repo-a' });
      const entry = makeHeavyEntry('repo-a', { titleSize: 16, detailSize: 64, items: 5, updatedAt: 100 });

      setRepoPageCache(key, entry);
      setRepoPageCache(key, { ...entry, updatedAt: 200 });
      setRepoPageCache(key, { ...entry, updatedAt: 300 });
      // No synchronous write happened yet.
      expect(setItemSpy).toHaveBeenCalledTimes(0);

      vi.advanceTimersByTime(REPO_PAGE_CACHE_PERSIST_DEBOUNCE_MS - 1);
      expect(setItemSpy).toHaveBeenCalledTimes(0);

      vi.advanceTimersByTime(1);
      expect(setItemSpy).toHaveBeenCalledTimes(1);

      // Identical content with newer updatedAt and transient loading/refreshing flags writes 0 bytes.
      setRepoPageCache(key, {
        ...entry,
        updatedAt: 9999,
        tabs: {
          ...entry.tabs,
          issues: { ...entry.tabs.issues, loading: true, refreshing: true, error: 'temp' },
        },
      });
      vi.advanceTimersByTime(REPO_PAGE_CACHE_PERSIST_DEBOUNCE_MS);
      expect(setItemSpy).toHaveBeenCalledTimes(1);

      // Actual content change triggers a single debounced write.
      setRepoPageCache(key, makeHeavyEntry('repo-a', { titleSize: 16, detailSize: 64, items: 6, updatedAt: 10000 }));
      vi.advanceTimersByTime(REPO_PAGE_CACHE_PERSIST_DEBOUNCE_MS);
      expect(setItemSpy).toHaveBeenCalledTimes(2);
    } finally {
      localStorage.setItem = origSetItem;
    }
  });

  it('caps persisted payload at <= 128 KB UTF-8 bytes and <= 6 entries while keeping 24 in memory', () => {
    // 24 heavy repos with CJK titles to exercise UTF-8 byte counting as well as entry cap.
    const cjkTitle = '中文测试标题'.repeat(60);
    for (let i = 0; i < REPO_PAGE_CACHE_MAX_ENTRIES; i += 1) {
      const k = makeRepoPageCacheKey({ serverId: 'srv-cap', projectDir: `/repo-${i}` });
      const entry = makeHeavyEntry(`repo-${i}`, { titleSize: 0, detailSize: 12_000, items: 50 });
      entry.tabs.issues.items = entry.tabs.issues.items.map((it) => ({ ...it, title: `${i}-${it.number}-${cjkTitle}` }));
      setRepoPageCache(k, entry);
    }
    vi.advanceTimersByTime(REPO_PAGE_CACHE_PERSIST_DEBOUNCE_MS);

    const raw = localStorage.getItem(REPO_PAGE_CACHE_STORAGE_KEY);
    expect(raw).toBeTruthy();
    const utf8Bytes = new TextEncoder().encode(raw!).byteLength;
    expect(raw!.length).toBeLessThanOrEqual(REPO_PAGE_CACHE_MAX_STORAGE_CHARS);
    expect(utf8Bytes).toBeLessThanOrEqual(REPO_PAGE_CACHE_MAX_STORAGE_CHARS);

    const parsed = JSON.parse(raw!);
    expect(parsed.entries.length).toBeLessThanOrEqual(REPO_PAGE_CACHE_MAX_STORAGE_ENTRIES);

    // All 24 remain available in memory before cold boot reset.
    expect(getRepoPageCache(makeRepoPageCacheKey({ serverId: 'srv-cap', projectDir: '/repo-0' }))).not.toBeNull();
    expect(getRepoPageCache(makeRepoPageCacheKey({ serverId: 'srv-cap', projectDir: '/repo-23' }))).not.toBeNull();

    // After memory reset, only the bounded most-recent subset survives in storage.
    __resetRepoPageCacheMemoryForTests();
    expect(getRepoPageCache(makeRepoPageCacheKey({ serverId: 'srv-cap', projectDir: '/repo-23' }))).not.toBeNull();
  });

  it('drops oversized single-entry payload cleanly so localStorage never exceeds budget', () => {
    const k = makeRepoPageCacheKey({ serverId: 'srv-giant', projectDir: '/giant' });
    const entry = makeHeavyEntry('giant', { titleSize: 4000, detailSize: 10_000, items: 50 });
    setRepoPageCache(k, entry);
    flushRepoPageCachePersist();

    const raw = localStorage.getItem(REPO_PAGE_CACHE_STORAGE_KEY);
    expect(raw).toBeTruthy();
    expect(new TextEncoder().encode(raw!).byteLength).toBeLessThanOrEqual(REPO_PAGE_CACHE_MAX_STORAGE_CHARS);
  });

  it('compacts oversized legacy >128KB persisted blob on next write', () => {
    const k = makeRepoPageCacheKey({ serverId: 'srv-legacy', projectDir: '/legacy' });
    const legacyEntry = makeHeavyEntry('legacy', { titleSize: 5000, detailSize: 20_000, items: 50 });
    const legacyRaw = JSON.stringify({ v: 1, entries: [[k, legacyEntry]] });
    expect(new TextEncoder().encode(legacyRaw).byteLength).toBeGreaterThan(REPO_PAGE_CACHE_MAX_STORAGE_CHARS);
    localStorage.setItem(REPO_PAGE_CACHE_STORAGE_KEY, legacyRaw);

    expect(getRepoPageCache(k)).not.toBeNull();
    setRepoPageCache(k, { ...legacyEntry, updatedAt: 2000 });
    flushRepoPageCachePersist();

    const compacted = localStorage.getItem(REPO_PAGE_CACHE_STORAGE_KEY);
    expect(compacted).toBeTruthy();
    expect(new TextEncoder().encode(compacted!).byteLength).toBeLessThanOrEqual(REPO_PAGE_CACHE_MAX_STORAGE_CHARS);
  });

  it('cancels pending debounce write on clearRepoPageCache so stale account data is never flushed', () => {
    const key = makeRepoPageCacheKey({ serverId: 'srv-acct', projectDir: '/secret-repo', accountUserId: 'user-old' });
    setRepoPageCache(key, makeHeavyEntry('secret-repo', { titleSize: 10, detailSize: 64, items: 3 }));
    expect(localStorage.getItem(REPO_PAGE_CACHE_STORAGE_KEY)).toBeNull();

    // Logout / account switch clears cache immediately and cancels timer.
    clearRepoPageCache();
    vi.advanceTimersByTime(REPO_PAGE_CACHE_PERSIST_DEBOUNCE_MS * 2);
    expect(localStorage.getItem(REPO_PAGE_CACHE_STORAGE_KEY)).toBeNull();
    expect(getRepoPageCache(key)).toBeNull();
  });

  it('flushes pending dirty write on pagehide and visibilitychange(hidden) without redundant writes when clean', () => {
    const origSetItem = localStorage.setItem;
    const setItemSpy = vi.fn((k: string, v: string) => origSetItem(k, v));
    localStorage.setItem = setItemSpy;
    try {
      const key = makeRepoPageCacheKey({ serverId: 'srv-vis', projectDir: '/repo-vis' });
      setRepoPageCache(key, makeHeavyEntry('repo-vis', { titleSize: 8, detailSize: 32, items: 2 }));
      expect(setItemSpy).toHaveBeenCalledTimes(0);

      window.dispatchEvent(new Event('pagehide'));
      expect(setItemSpy).toHaveBeenCalledTimes(1);

      // Clean state: subsequent pagehide / visibilitychange writes 0 times.
      window.dispatchEvent(new Event('pagehide'));
      Object.defineProperty(document, 'visibilityState', { value: 'hidden', configurable: true });
      document.dispatchEvent(new Event('visibilitychange'));
      expect(setItemSpy).toHaveBeenCalledTimes(1);

      // Dirty again: visibilitychange(hidden) flushes immediately.
      setRepoPageCache(key, makeHeavyEntry('repo-vis', { titleSize: 8, detailSize: 32, items: 3 }));
      expect(setItemSpy).toHaveBeenCalledTimes(1);
      document.dispatchEvent(new Event('visibilitychange'));
      expect(setItemSpy).toHaveBeenCalledTimes(2);
    } finally {
      Object.defineProperty(document, 'visibilityState', { value: 'visible', configurable: true });
      localStorage.setItem = origSetItem;
    }
  });

  it('trims in-memory cache and sheds details on imcodes:background-trim and imcodes:memory-warning without disk writes', () => {
    const origSetItem = localStorage.setItem;
    const setItemSpy = vi.fn((k: string, v: string) => origSetItem(k, v));
    localStorage.setItem = setItemSpy;
    try {
      for (let i = 0; i < 10; i += 1) {
        const k = makeRepoPageCacheKey({ serverId: 'srv-trim', projectDir: `/trim-${i}` });
        setRepoPageCache(k, makeHeavyEntry(`trim-${i}`, { titleSize: 8, detailSize: 1000, items: 3 }));
      }
      flushRepoPageCachePersist();
      setItemSpy.mockClear();

      window.dispatchEvent(new CustomEvent('imcodes:background-trim'));
      expect(getRepoPageCache(makeRepoPageCacheKey({ serverId: 'srv-trim', projectDir: '/trim-0' }))).toBeNull();
      const keptAfterBg = getRepoPageCache(makeRepoPageCacheKey({ serverId: 'srv-trim', projectDir: '/trim-9' }));
      expect(keptAfterBg).not.toBeNull();
      expect(keptAfterBg?.detailData.length).toBe(1);
      // Older retained entry had its detail payload shed.
      const olderKept = getRepoPageCache(makeRepoPageCacheKey({ serverId: 'srv-trim', projectDir: '/trim-5' }));
      expect(olderKept?.detailData).toEqual([]);
      expect(setItemSpy).toHaveBeenCalledTimes(0);

      window.dispatchEvent(new CustomEvent('imcodes:memory-warning'));
      expect(getRepoPageCache(makeRepoPageCacheKey({ serverId: 'srv-trim', projectDir: '/trim-4' }))).toBeNull();
      const keptAfterWarn = getRepoPageCache(makeRepoPageCacheKey({ serverId: 'srv-trim', projectDir: '/trim-9' }));
      expect(keptAfterWarn?.detailData).toEqual([]);
      expect(keptAfterWarn?.expandedKey).toBeNull();
      expect(setItemSpy).toHaveBeenCalledTimes(0);
    } finally {
      localStorage.setItem = origSetItem;
    }
  });

  it('removes oversized legacy persisted key when flushing an empty snapshot after mobile memory-warning', () => {
    const legacyKey = makeRepoPageCacheKey({ serverId: 'srv-mob-legacy', projectDir: '/legacy-big' });
    const legacyEntry = makeHeavyEntry('legacy-big', { titleSize: 5000, detailSize: 20_000, items: 50 });
    const legacyRaw = JSON.stringify({ v: 1, entries: [[legacyKey, legacyEntry]] });
    expect(new TextEncoder().encode(legacyRaw).byteLength).toBeGreaterThan(REPO_PAGE_CACHE_MAX_STORAGE_CHARS);
    localStorage.setItem(REPO_PAGE_CACHE_STORAGE_KEY, legacyRaw);

    const prevAttr = document.documentElement.getAttribute('data-native-platform');
    document.documentElement.setAttribute('data-native-platform', 'ios');
    try {
      const nextKey = makeRepoPageCacheKey({ serverId: 'srv-mob-legacy', projectDir: '/new-small' });
      setRepoPageCache(nextKey, makeHeavyEntry('new-small', { titleSize: 8, detailSize: 32, items: 2 }));
      // Mobile memory-warning trims in-memory cache to 0 before the debounced write fires.
      window.dispatchEvent(new CustomEvent('imcodes:memory-warning'));
      expect(getRepoPageCache(nextKey)).toBeNull();

      // Flushing the dirty empty snapshot must remove the oversized legacy key instead of leaving it behind.
      flushRepoPageCachePersist();
      expect(localStorage.getItem(REPO_PAGE_CACHE_STORAGE_KEY)).toBeNull();
    } finally {
      if (prevAttr === null) {
        document.documentElement.removeAttribute('data-native-platform');
      } else {
        document.documentElement.setAttribute('data-native-platform', prevAttr);
      }
    }
  });

  it('removes stale legacy key when a single uncompactable entry exceeds storage budget', () => {
    const legacyKey = makeRepoPageCacheKey({ serverId: 'srv-uncomp', projectDir: '/old' });
    const legacyRaw = JSON.stringify({ v: 1, entries: [[legacyKey, makeHeavyEntry('old', { titleSize: 5000, detailSize: 20_000, items: 50 })]] });
    expect(new TextEncoder().encode(legacyRaw).byteLength).toBeGreaterThan(REPO_PAGE_CACHE_MAX_STORAGE_CHARS);
    localStorage.setItem(REPO_PAGE_CACHE_STORAGE_KEY, legacyRaw);

    const hugeKey = makeRepoPageCacheKey({ serverId: 'srv-uncomp', projectDir: '/huge-ctx' });
    const hugeEntry = makeHeavyEntry('huge-ctx', { titleSize: 0, detailSize: 0, items: 0 });
    hugeEntry.context = { status: 'ok', repo: 'r'.repeat(REPO_PAGE_CACHE_MAX_STORAGE_CHARS + 1024) };
    setRepoPageCache(hugeKey, hugeEntry);
    flushRepoPageCachePersist();
    expect(localStorage.getItem(REPO_PAGE_CACHE_STORAGE_KEY)).toBeNull();
  });
});
