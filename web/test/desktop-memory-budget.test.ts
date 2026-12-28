/**
 * @vitest-environment jsdom
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  BROWSER_MEMORY_HARD_BYTES,
  BROWSER_MEMORY_PERIODIC_TRIM_INTERVAL_MS,
  BROWSER_MEMORY_POLL_INTERVAL_MS,
  BROWSER_MEMORY_SOFT_BYTES,
  DESKTOP_BACKGROUND_TRIM_HISTORY_TAIL,
  DESKTOP_IMAGE_CACHE_BACKGROUND_TRIM_LIMIT,
  DESKTOP_IMAGE_CACHE_LIMIT,
  DESKTOP_IMAGE_CACHE_MEMORY_WARNING_LIMIT,
  DESKTOP_MAX_HIDDEN_RETAINED_SUB_WINDOWS,
  DESKTOP_MAX_SAME_SERVER_KEEPALIVE_PANES,
  DESKTOP_MAX_STORED_SNAPSHOT_KEYS,
  DESKTOP_MEMORY_WARNING_HISTORY_TAIL,
  DESKTOP_PREWARM_TARGET_LIMIT,
  classifyBrowserMemoryPressure,
  installBrowserMemoryWatchdog,
  pruneHiddenRetainedIds,
  touchExistingRetainedIds,
  updateRecentPaneKeys,
} from '../src/desktop-memory-budget.js';
import {
  CHAT_IMAGE_MEMORY_CACHE_LIMIT,
  __clearChatLocalImagePreviewCacheForTests,
  __getChatLocalImagePreviewCacheStatsForTests,
  getCachedChatLocalImagePreview,
} from '../src/chat-image-preview-cache.js';
import {
  __getTimelineCacheForTests,
  __resetTimelineCacheForTests,
  __setTimelineCacheForTests,
  type TimelineEvent,
} from '../src/hooks/useTimeline.js';
import { getTimelineStore } from '../src/stores/timeline-store.js';
import { getTimelineHistoryMeta, isTimelineHistoryCanonicalOrdered } from '../src/timeline/timeline-history-meta.js';

function makeEvents(sessionId: string, count: number): TimelineEvent[] {
  const events: TimelineEvent[] = [];
  for (let i = 0; i < count; i += 1) {
    events.push({
      eventId: `${sessionId}-ev-${i}`,
      sessionId,
      ts: 1_700_000_000_000 + i * 1000,
      seq: i + 1,
      epoch: 1,
      type: 'assistant.text',
      source: 'daemon',
      confidence: 'high',
      payload: { text: `msg-${i}` },
    });
  }
  return events;
}

describe('desktop-memory-budget helpers and watchdog', () => {
  beforeEach(() => {
    document.documentElement.removeAttribute('data-native-platform');
    localStorage.clear();
    sessionStorage.clear();
    __resetTimelineCacheForTests();
  });

  afterEach(async () => {
    vi.useRealTimers();
    vi.restoreAllMocks();
    __resetTimelineCacheForTests();
    await __clearChatLocalImagePreviewCacheForTests();
  });

  it('exports expected desktop memory budget constants', () => {
    expect(DESKTOP_PREWARM_TARGET_LIMIT).toBe(8);
    expect(DESKTOP_MAX_HIDDEN_RETAINED_SUB_WINDOWS).toBe(4);
    expect(DESKTOP_MAX_SAME_SERVER_KEEPALIVE_PANES).toBe(4);
    expect(DESKTOP_BACKGROUND_TRIM_HISTORY_TAIL).toBe(500);
    expect(DESKTOP_MEMORY_WARNING_HISTORY_TAIL).toBe(250);
    expect(DESKTOP_IMAGE_CACHE_LIMIT).toBe(96);
    expect(CHAT_IMAGE_MEMORY_CACHE_LIMIT).toBe(96);
    expect(DESKTOP_IMAGE_CACHE_BACKGROUND_TRIM_LIMIT).toBe(64);
    expect(DESKTOP_IMAGE_CACHE_MEMORY_WARNING_LIMIT).toBe(24);
  });

  it('pruneHiddenRetainedIds enforces LRU cap on hidden entries while keeping all open ids and referential stability', () => {
    const retained = new Set(['h1', 'o1', 'h2', 'h3', 'h4', 'o2', 'h5']);
    const openIds = new Set(['o1', 'o2']);

    // Cap >= hidden count returns the exact same Set instance.
    expect(pruneHiddenRetainedIds(retained, openIds, 5)).toBe(retained);

    // Cap 2 keeps the two most-recent hidden entries (h4, h5) plus all open ids.
    expect([...pruneHiddenRetainedIds(retained, openIds, 2)]).toEqual(['o1', 'h4', 'o2', 'h5']);

    // Cap 0 drops every hidden entry while preserving every open id.
    expect([...pruneHiddenRetainedIds(retained, openIds, 0)]).toEqual(['o1', 'o2']);
  });

  it('touchExistingRetainedIds refreshes active-tab suppressed retained ids to MRU tail without inserting cold ids', () => {
    // Oldest tab A had sub-1, inc-a1; later tab B had sub-b1, sub-b3, sub-b2 (total 5 hidden > cap 4).
    const retained = new Set(['sub-1', 'inc-a1', 'sub-b1', 'sub-b3', 'sub-b2']);
    const touched = touchExistingRetainedIds(retained, ['sub-1', 'inc-a1', 'cold-unretained']);
    expect([...touched]).toEqual(['sub-b1', 'sub-b3', 'sub-b2', 'sub-1', 'inc-a1']);
    expect(touched.has('cold-unretained')).toBe(false);

    // Pruning to DESKTOP_MAX_HIDDEN_RETAINED_SUB_WINDOWS (4) evicts oldest inactive sub-b1, keeping sub-1 & inc-a1.
    const pruned = pruneHiddenRetainedIds(touched, new Set(), DESKTOP_MAX_HIDDEN_RETAINED_SUB_WINDOWS);
    expect([...pruned]).toEqual(['sub-b3', 'sub-b2', 'sub-1', 'inc-a1']);
    expect(pruned.size).toBe(DESKTOP_MAX_HIDDEN_RETAINED_SUB_WINDOWS);

    // memory-warning still prunes all hidden windows to 0.
    expect([...pruneHiddenRetainedIds(pruned, new Set(), 0)]).toEqual([]);
  });

  it('updateRecentPaneKeys maintains oldest-to-newest LRU order with referential stability', () => {
    const initial = ['srv:a', 'srv:b', 'srv:c'];
    expect(updateRecentPaneKeys(initial, 'srv:c', 4)).toBe(initial);
    expect(updateRecentPaneKeys(initial, 'srv:a', 4)).toEqual(['srv:b', 'srv:c', 'srv:a']);
    expect(updateRecentPaneKeys(['srv:a', 'srv:b', 'srv:c', 'srv:d'], 'srv:e', 4)).toEqual([
      'srv:b', 'srv:c', 'srv:d', 'srv:e',
    ]);
    expect(updateRecentPaneKeys(['srv:a', 'srv:b', 'srv:c'], 'srv:c', 1)).toEqual(['srv:c']);
    expect(updateRecentPaneKeys(['srv:a', 'srv:b'], null, 0)).toEqual([]);
  });

  it('classifyBrowserMemoryPressure classifies absolute and ratio thresholds accurately', () => {
    expect(classifyBrowserMemoryPressure(undefined)).toBe('none');
    expect(classifyBrowserMemoryPressure({ usedJSHeapSize: 100 * 1024 * 1024, jsHeapSizeLimit: 4 * 1024 * 1024 * 1024 })).toBe('none');
    expect(classifyBrowserMemoryPressure({ usedJSHeapSize: BROWSER_MEMORY_SOFT_BYTES, jsHeapSizeLimit: 4 * 1024 * 1024 * 1024 })).toBe('soft');
    expect(classifyBrowserMemoryPressure({ usedJSHeapSize: 300 * 1024 * 1024, jsHeapSizeLimit: 500 * 1024 * 1024 })).toBe('soft');
    expect(classifyBrowserMemoryPressure({ usedJSHeapSize: BROWSER_MEMORY_HARD_BYTES, jsHeapSizeLimit: 4 * 1024 * 1024 * 1024 })).toBe('hard');
    expect(classifyBrowserMemoryPressure({ usedJSHeapSize: 400 * 1024 * 1024, jsHeapSizeLimit: 500 * 1024 * 1024 })).toBe('hard');
  });

  it('installBrowserMemoryWatchdog is a no-op on constrained mobile runtimes', () => {
    vi.useFakeTimers();
    const bgSpy = vi.fn();
    const memSpy = vi.fn();
    window.addEventListener('imcodes:background-trim', bgSpy);
    window.addEventListener('imcodes:memory-warning', memSpy);
    try {
      const dispose = installBrowserMemoryWatchdog({
        isMobileRuntime: () => true,
        readMemory: () => ({ usedJSHeapSize: BROWSER_MEMORY_HARD_BYTES, jsHeapSizeLimit: BROWSER_MEMORY_HARD_BYTES }),
      });
      vi.advanceTimersByTime(BROWSER_MEMORY_PERIODIC_TRIM_INTERVAL_MS * 2);
      expect(bgSpy).not.toHaveBeenCalled();
      expect(memSpy).not.toHaveBeenCalled();
      dispose();
    } finally {
      window.removeEventListener('imcodes:background-trim', bgSpy);
      window.removeEventListener('imcodes:memory-warning', memSpy);
    }
  });

  it('installBrowserMemoryWatchdog uses real default mobile classification (no-op on iPhone Safari UA) and still trims desktop browsers without performance.memory', () => {
    vi.useFakeTimers();
    const origUa = navigator.userAgent;
    const origPerfMemory = (performance as Performance & { memory?: unknown }).memory;
    const bgSpy = vi.fn();
    const memSpy = vi.fn();
    window.addEventListener('imcodes:background-trim', bgSpy);
    window.addEventListener('imcodes:memory-warning', memSpy);
    try {
      // iPhone Safari UA: ordinary mobile browser -> MUST be a complete no-op (0 timers).
      Object.defineProperty(navigator, 'userAgent', {
        value: 'Mozilla/5.0 (iPhone; CPU iPhone OS 18_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.0 Mobile/15E148 Safari/604.1',
        configurable: true,
      });
      const setIntervalSpy = vi.spyOn(window, 'setInterval');
      const disposeMobile = installBrowserMemoryWatchdog();
      expect(setIntervalSpy).not.toHaveBeenCalled();
      vi.advanceTimersByTime(BROWSER_MEMORY_PERIODIC_TRIM_INTERVAL_MS * 2);
      expect(bgSpy).not.toHaveBeenCalled();
      expect(memSpy).not.toHaveBeenCalled();
      disposeMobile();

      // Desktop Safari/Firefox without performance.memory -> still fires 5m periodic background-trim.
      setIntervalSpy.mockClear();
      Object.defineProperty(navigator, 'userAgent', {
        value: 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.0 Safari/605.1.15',
        configurable: true,
      });
      Object.defineProperty(performance, 'memory', { value: undefined, configurable: true });
      const disposeDesktop = installBrowserMemoryWatchdog();
      expect(setIntervalSpy).toHaveBeenCalledTimes(1);
      expect(setIntervalSpy).toHaveBeenCalledWith(expect.any(Function), BROWSER_MEMORY_PERIODIC_TRIM_INTERVAL_MS);
      vi.advanceTimersByTime(BROWSER_MEMORY_PERIODIC_TRIM_INTERVAL_MS);
      expect(bgSpy).toHaveBeenCalledTimes(1);
      expect(memSpy).not.toHaveBeenCalled();
      disposeDesktop();
    } finally {
      Object.defineProperty(navigator, 'userAgent', { value: origUa, configurable: true });
      Object.defineProperty(performance, 'memory', { value: origPerfMemory, configurable: true });
      window.removeEventListener('imcodes:background-trim', bgSpy);
      window.removeEventListener('imcodes:memory-warning', memSpy);
    }
  });

  it('installBrowserMemoryWatchdog emits periodic trim, honors 60s cooldown, and escalates soft->hard immediately', () => {
    vi.useFakeTimers();
    const bgSpy = vi.fn();
    const memSpy = vi.fn();
    let sample = { usedJSHeapSize: 100 * 1024 * 1024, jsHeapSizeLimit: 4 * 1024 * 1024 * 1024 };
    window.addEventListener('imcodes:background-trim', bgSpy);
    window.addEventListener('imcodes:memory-warning', memSpy);
    const dispose = installBrowserMemoryWatchdog({
      isMobileRuntime: () => false,
      readMemory: () => sample,
    });
    try {
      // Soft at 1m triggers background-trim.
      sample = { usedJSHeapSize: BROWSER_MEMORY_SOFT_BYTES, jsHeapSizeLimit: 4 * 1024 * 1024 * 1024 };
      vi.advanceTimersByTime(BROWSER_MEMORY_POLL_INTERVAL_MS);
      expect(bgSpy).toHaveBeenCalledTimes(1);
      expect(memSpy).toHaveBeenCalledTimes(0);

      // Immediate soft -> hard escalation at next poll (no extra soft delay).
      sample = { usedJSHeapSize: BROWSER_MEMORY_HARD_BYTES, jsHeapSizeLimit: 4 * 1024 * 1024 * 1024 };
      vi.advanceTimersByTime(BROWSER_MEMORY_POLL_INTERVAL_MS);
      expect(memSpy).toHaveBeenCalledTimes(1);

      // Hard cooldown blocks another hard warning before 60s elapses, then fires again at next poll.
      vi.advanceTimersByTime(BROWSER_MEMORY_POLL_INTERVAL_MS - 1);
      expect(memSpy).toHaveBeenCalledTimes(1);
      vi.advanceTimersByTime(1);
      expect(memSpy).toHaveBeenCalledTimes(2);

      // Periodic 5m trim works even under low heap usage.
      sample = { usedJSHeapSize: 100 * 1024 * 1024, jsHeapSizeLimit: 4 * 1024 * 1024 * 1024 };
      vi.advanceTimersByTime(BROWSER_MEMORY_PERIODIC_TRIM_INTERVAL_MS);
      expect(bgSpy.mock.calls.length).toBeGreaterThanOrEqual(2);
    } finally {
      dispose();
      window.removeEventListener('imcodes:background-trim', bgSpy);
      window.removeEventListener('imcodes:memory-warning', memSpy);
    }
  });

  it('compacts oversized desktop subscribed timelines on background-trim (500), visibilitychange hidden (500), and memory-warning (250) while pruning excess snapshot keys', () => {
    const key = 'srv:deck_desktop_big';
    const unsubscribe = getTimelineStore(key).subscribe(() => {});
    try {
      // Seed excess snapshot keys beyond desktop cap.
      for (let i = 0; i < DESKTOP_MAX_STORED_SNAPSHOT_KEYS + 10; i += 1) {
        localStorage.setItem(`rcc_timeline_snapshot:srv:old_${i}`, '[]');
        sessionStorage.setItem(`rcc_timeline_snapshot:srv:ss_${i}`, '[]');
      }

      __setTimelineCacheForTests(key, makeEvents('deck_desktop_big', 1200));
      window.dispatchEvent(new CustomEvent('imcodes:background-trim'));
      const afterBg = __getTimelineCacheForTests(key)!;
      expect(afterBg).toHaveLength(DESKTOP_BACKGROUND_TRIM_HISTORY_TAIL);
      expect(afterBg[0]?.eventId).toBe('deck_desktop_big-ev-700');
      expect(afterBg[afterBg.length - 1]?.eventId).toBe('deck_desktop_big-ev-1199');
      const meta = getTimelineHistoryMeta(afterBg);
      expect(meta?.length).toBe(DESKTOP_BACKGROUND_TRIM_HISTORY_TAIL);
      expect(meta?.recentDeltas).toEqual([]);
      expect(isTimelineHistoryCanonicalOrdered(afterBg)).toBe(true);

      let localCount = 0;
      for (let i = 0; i < localStorage.length; i += 1) {
        if (localStorage.key(i)?.startsWith('rcc_timeline_snapshot:')) localCount += 1;
      }
      let sessionCount = 0;
      for (let i = 0; i < sessionStorage.length; i += 1) {
        if (sessionStorage.key(i)?.startsWith('rcc_timeline_snapshot:')) sessionCount += 1;
      }
      expect(localCount).toBeLessThanOrEqual(DESKTOP_MAX_STORED_SNAPSHOT_KEYS);
      expect(sessionCount).toBeLessThanOrEqual(DESKTOP_MAX_STORED_SNAPSHOT_KEYS);

      // visibilitychange(hidden) also compacts desktop timelines back to 500.
      __setTimelineCacheForTests(key, makeEvents('deck_desktop_big', 900));
      const origVis = document.visibilityState;
      Object.defineProperty(document, 'visibilityState', { value: 'hidden', configurable: true });
      try {
        document.dispatchEvent(new Event('visibilitychange'));
      } finally {
        Object.defineProperty(document, 'visibilityState', { value: origVis, configurable: true });
      }
      expect(__getTimelineCacheForTests(key)).toHaveLength(DESKTOP_BACKGROUND_TRIM_HISTORY_TAIL);

      // memory-warning compacts down to 250.
      window.dispatchEvent(new CustomEvent('imcodes:memory-warning'));
      const afterWarn = __getTimelineCacheForTests(key)!;
      expect(afterWarn).toHaveLength(DESKTOP_MEMORY_WARNING_HISTORY_TAIL);
      expect(afterWarn[afterWarn.length - 1]?.eventId).toBe('deck_desktop_big-ev-899');
    } finally {
      unsubscribe();
    }
  });

  it('trims desktop chat-image-preview-cache and revokes ObjectURLs on background-trim (64) and memory-warning (24)', async () => {
    let urlCounter = 0;
    const revokedUrls: string[] = [];
    const origCreate = URL.createObjectURL;
    const origRevoke = URL.revokeObjectURL;
    URL.createObjectURL = vi.fn(() => `blob:test-img-${++urlCounter}`);
    URL.revokeObjectURL = vi.fn((url: string) => { revokedUrls.push(url); });
    try {
      const total = 80;
      for (let i = 0; i < total; i += 1) {
        const fakeBlob = new Blob([`img-${i}`], { type: 'image/png' });
        await getCachedChatLocalImagePreview(
          `scope-desk:/tmp/img-${i}.png`,
          async () => ({
            dataUrl: `/api/stream/${i}`,
            alt: `img-${i}`,
          }),
          Date.now(),
          {
            persist: false,
            materializeStream: true,
            fetchImpl: async () => new Response(fakeBlob, { status: 200, headers: { 'content-type': 'image/png' } }),
          },
        );
      }
      expect(__getChatLocalImagePreviewCacheStatsForTests().memoryCacheSize).toBe(total);

      window.dispatchEvent(new CustomEvent('imcodes:background-trim'));
      expect(__getChatLocalImagePreviewCacheStatsForTests().memoryCacheSize).toBe(DESKTOP_IMAGE_CACHE_BACKGROUND_TRIM_LIMIT);
      expect(revokedUrls.length).toBe(total - DESKTOP_IMAGE_CACHE_BACKGROUND_TRIM_LIMIT);

      window.dispatchEvent(new CustomEvent('imcodes:memory-warning'));
      expect(__getChatLocalImagePreviewCacheStatsForTests().memoryCacheSize).toBe(DESKTOP_IMAGE_CACHE_MEMORY_WARNING_LIMIT);
      expect(revokedUrls.length).toBe(total - DESKTOP_IMAGE_CACHE_MEMORY_WARNING_LIMIT);
    } finally {
      URL.createObjectURL = origCreate;
      URL.revokeObjectURL = origRevoke;
    }
  });
});
