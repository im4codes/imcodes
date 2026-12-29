/**
 * @vitest-environment jsdom
 *
 * Causal regression tests for ChatView virtual-list blank-screen recovery:
 *  - Offscreen mounted slice with small non-zero scrollTop (e.g. 0.5px / 8px) and matching scrollTopRef
 *  - Exhausted MAX_VIRTUAL_SYNC_LAYOUT_PASSES / MAX_VIRTUAL_RESIZE_OBSERVER_PASSES emergency budget (bounded)
 *  - document.visibilityState hidden -> visible synchronous recovery bypassing WEB_UNLOCK_COALESCE_MS
 *  - preserveScrollOnReveal keep-alive tab reveal recovering browser-reset scrollTop=0
 *  - handleScroll spuriousTopReset pinning synchronously before rAF
 *  - reconcileIdle collapsing full-viewport positive top bias (>= clientHeight) while preserving small gaps
 */
import { h } from 'preact';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { render, cleanup, act, fireEvent } from '@testing-library/preact';

vi.mock('react-i18next', () => ({
  useTranslation: () => ({ t: (key: string, fallback?: string) => fallback ?? key }),
}));
vi.mock('../../src/components/ChatMarkdown.js', () => ({
  ChatMarkdown: ({ text }: { text: string }) => <div>{text}</div>,
}));
vi.mock('../../src/components/FileBrowser.js', () => ({ FileBrowser: () => null }));
vi.mock('../../src/components/FloatingPanel.js', () => ({
  FloatingPanel: ({ children }: { children?: preact.ComponentChildren }) => <div>{children}</div>,
}));
vi.mock('../../src/hooks/usePref.js', () => ({
  parseBooleanish: (raw: unknown) => (raw === true || raw === 'true' ? true : raw === false || raw === 'false' ? false : null),
  usePref: () => ({
    value: true, rawValue: true, loaded: true, loading: false, stale: false,
    error: null, save: async () => undefined, set: () => undefined, reload: async () => true,
  }),
}));

import { ChatView, __VirtualizedViewItemsForTests } from '../../src/components/ChatView.js';
import type { TimelineEvent } from '../../src/ws-client.js';

const observedTargets = new Map<ResizeObserverCallback, Set<Element>>();
class FakeResizeObserver {
  constructor(private readonly cb: ResizeObserverCallback) { observedTargets.set(cb, new Set()); }
  observe(el: Element): void { observedTargets.get(this.cb)?.add(el); }
  unobserve(el: Element): void { observedTargets.get(this.cb)?.delete(el); }
  disconnect(): void { observedTargets.delete(this.cb); }
}
function fireResizeObserverForTarget(target: Element): number {
  let delivered = 0;
  act(() => {
    for (const [cb, set] of [...observedTargets.entries()]) {
      if (set.has(target)) {
        delivered += 1;
        cb([{ target }] as unknown as ResizeObserverEntry[], {} as ResizeObserver);
      }
    }
  });
  return delivered;
}
class FakeIntersectionObserver {
  observe(): void {}
  unobserve(): void {}
  disconnect(): void {}
  takeRecords(): IntersectionObserverEntry[] { return []; }
}

const SESSION = 'deck_blank_screen_brain';
function makeEvent(i: number): TimelineEvent {
  return {
    eventId: `evt-${i}`,
    type: i % 2 ? 'user.message' : 'assistant.text',
    ts: 1000 + i,
    epoch: 1,
    seq: i,
    sessionId: SESSION,
    source: 'daemon',
    confidence: 'high',
    payload: { text: `msg ${i}`, streaming: false },
  } as unknown as TimelineEvent;
}
function makeItems(start: number, count: number) {
  return Array.from({ length: count }, (_, idx) => {
    const i = start + idx;
    return { key: `k-${i}`, type: 'event' as const, event: makeEvent(i) };
  });
}
function makeEvents(count: number): TimelineEvent[] {
  return Array.from({ length: count }, (_, i) => makeEvent(i));
}

function readTopOffset(root: HTMLElement): { height: number; marginTop: number; total: number } {
  const spacer = root.querySelector(':scope > [aria-hidden="true"]') as HTMLElement | null;
  if (!spacer) return { height: 0, marginTop: 0, total: 0 };
  const height = Number.parseFloat(spacer.style.height || '0') || 0;
  const marginTop = Number.parseFloat(spacer.style.marginTop || '0') || 0;
  return { height, marginTop, total: height + marginTop };
}

function installScrollGeometry(
  el: HTMLElement,
  geom: { scrollTop: number; scrollHeight: number; clientHeight: number; clientWidth?: number },
) {
  Object.defineProperty(el, 'scrollTop', {
    configurable: true,
    get: () => geom.scrollTop,
    set: (v: number) => {
      geom.scrollTop = Math.max(0, Math.min(Math.max(0, geom.scrollHeight - geom.clientHeight), v));
    },
  });
  Object.defineProperty(el, 'scrollHeight', { configurable: true, get: () => geom.scrollHeight });
  Object.defineProperty(el, 'clientHeight', { configurable: true, get: () => geom.clientHeight });
  Object.defineProperty(el, 'clientWidth', { configurable: true, get: () => geom.clientWidth ?? 400 });
}

describe('ChatView blank-screen recovery', () => {
  const origResizeObserver = globalThis.ResizeObserver;
  const origIntersectionObserver = globalThis.IntersectionObserver;
  const origRaf = globalThis.requestAnimationFrame;
  const origCancelRaf = globalThis.cancelAnimationFrame;

  beforeEach(() => {
    observedTargets.clear();
    globalThis.ResizeObserver = FakeResizeObserver as unknown as typeof ResizeObserver;
    globalThis.IntersectionObserver = FakeIntersectionObserver as unknown as typeof IntersectionObserver;
    Object.defineProperty(document, 'visibilityState', { configurable: true, value: 'visible' });
  });

  afterEach(() => {
    cleanup();
    vi.useRealTimers();
    vi.restoreAllMocks();
    observedTargets.clear();
    globalThis.ResizeObserver = origResizeObserver;
    globalThis.IntersectionObserver = origIntersectionObserver;
    globalThis.requestAnimationFrame = origRaf;
    globalThis.cancelAnimationFrame = origCancelRaf;
    Object.defineProperty(document, 'visibilityState', { configurable: true, value: 'visible' });
  });

  it('recovers reader viewport when scrollTop sits at small non-zero offset (8px) inside a tall topSpacer', async () => {
    const geom = { scrollTop: 3400, scrollHeight: 4000, clientHeight: 600 };
    const root = document.createElement('div');
    document.body.appendChild(root);
    installScrollGeometry(root, geom);

    const items = makeItems(0, 50);
    const isFollowingRef = { current: false };
    const canPassivePinRef = { current: false };
    const scrollRef = { current: root };
    const origRect = HTMLElement.prototype.getBoundingClientRect;
    vi.spyOn(HTMLElement.prototype, 'getBoundingClientRect').mockImplementation(function (this: HTMLElement) {
      if (this === root) {
        return { top: 0, bottom: geom.clientHeight, left: 0, right: 400, width: 400, height: geom.clientHeight, x: 0, y: 0, toJSON: () => ({}) } as DOMRect;
      }
      if (this.hasAttribute('data-virtual-key')) {
        const key = this.getAttribute('data-virtual-key') || 'k-0';
        const idx = Number(key.replace('k-', '')) || 0;
        const spacer = readTopOffset(root).total;
        const firstEl = root.querySelector('[data-virtual-key]');
        const firstIdx = firstEl ? (Number((firstEl.getAttribute('data-virtual-key') || 'k-0').replace('k-', '')) || 0) : 0;
        const top = spacer + (idx - firstIdx) * 80 - geom.scrollTop;
        return { top, bottom: top + 80, left: 0, right: 400, width: 400, height: 80, x: 0, y: top, toJSON: () => ({}) } as DOMRect;
      }
      return origRect.call(this);
    });

    const view = render(
      <__VirtualizedViewItemsForTests
        items={items}
        enabled={true}
        scrollRef={scrollRef}
        isFollowing={() => isFollowingRef.current}
        canPassivePin={() => canPassivePinRef.current}
        resetKey={SESSION}
        renderItem={(item) => <div data-test-key={item.key}>{item.key}</div>}
      />,
      { container: root },
    );

    // Ensure virtualized state mounts the bottom slice with a non-zero topSpacer.
    await act(async () => { await Promise.resolve(); });
    geom.scrollTop = 3400;
    fireEvent.scroll(root);
    view.rerender(
      <__VirtualizedViewItemsForTests
        items={items}
        enabled={true}
        scrollRef={scrollRef}
        isFollowing={() => isFollowingRef.current}
        canPassivePin={() => canPassivePinRef.current}
        resetKey={SESSION}
        renderItem={(item) => <div data-test-key={item.key}>{item.key}</div>}
      />,
    );
    await act(async () => { await Promise.resolve(); });
    expect(readTopOffset(root).total).toBeGreaterThan(0);

    // Browser jumps to small non-zero 8px and fires scroll (so scrollTopRef === root.scrollTop === 8).
    geom.scrollTop = 8;
    fireEvent.scroll(root);
    view.rerender(
      <__VirtualizedViewItemsForTests
        items={items}
        enabled={true}
        scrollRef={scrollRef}
        isFollowing={() => isFollowingRef.current}
        canPassivePin={() => canPassivePinRef.current}
        resetKey={SESSION}
        renderItem={(item) => <div data-test-key={item.key}>{item.key}</div>}
      />,
    );
    await act(async () => { await Promise.resolve(); });

    // Reader must now see the top slice (k-0 mounted, topSpacer collapsed to 0).
    expect(readTopOffset(root).total).toBe(0);
    expect(root.querySelector('[data-virtual-key="k-0"]')).not.toBeNull();
    root.remove();
  });

  it('recovers offscreen reader slice via bounded sync-layout emergency budget after MAX_VIRTUAL_SYNC_LAYOUT_PASSES is exhausted', async () => {
    const geom = { scrollTop: 3400, scrollHeight: 4000, clientHeight: 600 };
    const root = document.createElement('div');
    document.body.appendChild(root);
    installScrollGeometry(root, geom);

    const items = makeItems(0, 50);
    const isFollowingRef = { current: false };
    const canPassivePinRef = { current: false };
    const scrollRef = { current: root };
    let rowHeight = 80;
    let measurePass = 0;
    let forceJumpAfterExhaust = true;
    let alwaysOffscreen = false;
    const origRect = HTMLElement.prototype.getBoundingClientRect;
    vi.spyOn(HTMLElement.prototype, 'getBoundingClientRect').mockImplementation(function (this: HTMLElement) {
      if (this === root) {
        return { top: 0, bottom: geom.clientHeight, left: 0, right: 400, width: 400, height: geom.clientHeight, x: 0, y: 0, toJSON: () => ({}) } as DOMRect;
      }
      if (this.hasAttribute('data-virtual-key')) {
        if (alwaysOffscreen) {
          return { top: 900, bottom: 900 + rowHeight, left: 0, right: 400, width: 400, height: rowHeight, x: 0, y: 900, toJSON: () => ({}) } as DOMRect;
        }
        const key = this.getAttribute('data-virtual-key') || 'k-0';
        const idx = Number(key.replace('k-', '')) || 0;
        const spacer = readTopOffset(root).total;
        const firstEl = root.querySelector('[data-virtual-key]');
        const firstIdx = firstEl ? (Number((firstEl.getAttribute('data-virtual-key') || 'k-0').replace('k-', '')) || 0) : 0;
        const top = spacer + (idx - firstIdx) * rowHeight - geom.scrollTop;
        return { top, bottom: top + rowHeight, left: 0, right: 400, width: 400, height: rowHeight, x: 0, y: top, toJSON: () => ({}) } as DOMRect;
      }
      return origRect.call(this);
    });

    const onMeasuredLayout = vi.fn(() => {
      measurePass += 1;
      // On passes 1..3 keep mutating rowHeight to strictly NEW heights so syncLayoutPassCountRef
      // reaches MAX_VIRTUAL_SYNC_LAYOUT_PASSES (3) on the exact same externalSignature.
      if (measurePass <= 3) {
        rowHeight = 86 + measurePass * 6;
      }
      // On pass 4 (normal sync budget is now exhausted: 3 >= 3), drop scrollTop to 8px in-commit
      // with no scroll event, no new message, and no rAF.
      if (forceJumpAfterExhaust && measurePass === 4) {
        forceJumpAfterExhaust = false;
        geom.scrollTop = 8;
      }
    });

    const rafSpy = vi.fn(() => 1);
    globalThis.requestAnimationFrame = rafSpy as unknown as typeof requestAnimationFrame;

    // Seed bottom-anchored reader slice with a tall topSpacer.
    const view = render(
      <__VirtualizedViewItemsForTests
        items={items}
        enabled={true}
        scrollRef={scrollRef}
        isFollowing={() => isFollowingRef.current}
        canPassivePin={() => canPassivePinRef.current}
        resetKey={SESSION}
        renderItem={(item) => <div data-test-key={item.key}>{item.key}</div>}
      />,
      { container: root },
    );
    await act(async () => { await Promise.resolve(); });
    geom.scrollTop = 3400;
    fireEvent.scroll(root);
    view.rerender(
      <__VirtualizedViewItemsForTests
        items={items}
        enabled={true}
        scrollRef={scrollRef}
        isFollowing={() => isFollowingRef.current}
        canPassivePin={() => canPassivePinRef.current}
        resetKey={SESSION}
        renderItem={(item) => <div data-test-key={item.key}>{item.key}</div>}
      />,
    );
    await act(async () => { await Promise.resolve(); });
    expect(readTopOffset(root).total).toBeGreaterThan(0);

    // Attach onMeasuredLayout and trigger a single contentRevision bump (one externalSignature).
    // Seed a rowHeight drift before rerender so pass 1 has changed=true, then passes 1..3
    // exhaust MAX_VIRTUAL_SYNC_LAYOUT_PASSES (3) and pass 4 drops scrollTop to 8px.
    rowHeight = 86;
    rafSpy.mockClear();
    act(() => {
      view.rerender(
        <__VirtualizedViewItemsForTests
          items={items}
          enabled={true}
          scrollRef={scrollRef}
          isFollowingRef={isFollowingRef}
          canPassivePinRef={canPassivePinRef}
          onMeasuredLayout={onMeasuredLayout}
          contentRevision={1}
          resetKey={SESSION}
          renderItem={(item) => <div data-test-key={item.key}>{item.key}</div>}
        />,
      );
    });

    // rafSpy never invokes its callback, proving recovery happened synchronously before any rAF fired.
    // (A post-recovery commit may still schedule a rAF for newly mounted row heights.)
    expect(measurePass).toBeGreaterThanOrEqual(4);
    expect(readTopOffset(root).total).toBe(0);
    expect(root.querySelector('[data-virtual-key="k-0"]')).not.toBeNull();

    // Now test boundedness when geometry remains persistently offscreen after budget exhaustion.
    let persistentMeasureCount = 0;
    const boundedOnMeasured = vi.fn(() => {
      persistentMeasureCount += 1;
      if (persistentMeasureCount <= 3) {
        rowHeight = 110 + persistentMeasureCount * 5;
      }
      if (persistentMeasureCount === 4) {
        alwaysOffscreen = true;
      }
    });
    rowHeight = 110;
    act(() => {
      view.rerender(
        <__VirtualizedViewItemsForTests
          items={items}
          enabled={true}
          scrollRef={scrollRef}
          isFollowingRef={isFollowingRef}
          canPassivePinRef={canPassivePinRef}
          onMeasuredLayout={boundedOnMeasured}
          contentRevision={2}
          resetKey={SESSION}
          renderItem={(item) => <div data-test-key={item.key}>{item.key}</div>}
        />,
      );
    });
    // 4 initial passes (3 normal + 1st trigger) + at most 2 emergency recovery passes = strictly bounded (<= 6).
    expect(boundedOnMeasured.mock.calls.length).toBeLessThanOrEqual(6);
    expect(persistentMeasureCount).toBeGreaterThanOrEqual(4);
    root.remove();
  });

  it('recovers follow-mode top-reset in ResizeObserver even after MAX_VIRTUAL_RESIZE_OBSERVER_PASSES is exhausted, and stays bounded', async () => {
    const root = document.createElement('div');
    document.body.appendChild(root);
    let scrollTopValue = 3400;
    const geom = { scrollHeight: 4000, clientHeight: 600 };
    let scrollWriteCount = 0;
    Object.defineProperty(root, 'scrollTop', {
      configurable: true,
      get: () => scrollTopValue,
      set: (v: number) => {
        scrollWriteCount += 1;
        scrollTopValue = Math.max(0, Math.min(Math.max(0, geom.scrollHeight - geom.clientHeight), v));
      },
    });
    Object.defineProperty(root, 'scrollHeight', { configurable: true, get: () => geom.scrollHeight });
    Object.defineProperty(root, 'clientHeight', { configurable: true, get: () => geom.clientHeight });
    Object.defineProperty(root, 'clientWidth', { configurable: true, get: () => 400 });

    const items = makeItems(0, 50);
    const isFollowingRef = { current: true };
    const canPassivePinRef = { current: true };
    let rowHeight = 80;
    const origRect = HTMLElement.prototype.getBoundingClientRect;
    vi.spyOn(HTMLElement.prototype, 'getBoundingClientRect').mockImplementation(function (this: HTMLElement) {
      if (this === root) {
        return { top: 0, bottom: geom.clientHeight, left: 0, right: 400, width: 400, height: geom.clientHeight, x: 0, y: 0, toJSON: () => ({}) } as DOMRect;
      }
      if (this.hasAttribute('data-virtual-key')) {
        return { top: 400, bottom: 400 + rowHeight, left: 0, right: 400, width: 400, height: rowHeight, x: 0, y: 400, toJSON: () => ({}) } as DOMRect;
      }
      return origRect.call(this);
    });

    const onMeasuredLayout = vi.fn((el: HTMLElement, pin: boolean) => {
      if (pin) el.scrollTop = el.scrollHeight;
    });

    render(
      <__VirtualizedViewItemsForTests
        items={items}
        enabled={true}
        scrollRef={{ current: root }}
        isFollowing={() => isFollowingRef.current}
        canPassivePin={() => canPassivePinRef.current}
        onMeasuredLayout={onMeasuredLayout}
        resetKey={SESSION}
        renderItem={(item) => <div data-test-key={item.key}>{item.key}</div>}
      />,
      { container: root },
    );
    await act(async () => { await Promise.resolve(); });

    // Re-query the active observed row node each iteration so all 6 normal RO passes
    // actually fire ResizeObserver on a currently mounted, observed element.
    const callsBeforeExhaust = onMeasuredLayout.mock.calls.length;
    for (let i = 0; i < 6; i += 1) {
      rowHeight = 80 + (i + 1) * 5;
      const activeTarget = root.querySelector('[data-virtual-key]')!;
      expect(fireResizeObserverForTarget(activeTarget)).toBeGreaterThan(0);
    }
    expect(onMeasuredLayout.mock.calls.length - callsBeforeExhaust).toBeGreaterThanOrEqual(6);

    // Now simulate a fractional 0.5px reset to top with a tall topSpacer.
    scrollTopValue = 0.5;
    onMeasuredLayout.mockClear();
    fireResizeObserverForTarget(root);
    expect(scrollTopValue).toBe(geom.scrollHeight - geom.clientHeight);
    expect(onMeasuredLayout).toHaveBeenCalled();

    // Verify emergency budget is strictly bounded (max 2 emergency RO passes per signature).
    scrollTopValue = 0.5;
    fireResizeObserverForTarget(root); // 2nd emergency pass
    expect(scrollTopValue).toBe(geom.scrollHeight - geom.clientHeight);
    const callsAfter2nd = onMeasuredLayout.mock.calls.length;
    const writesAfter2nd = scrollWriteCount;
    scrollTopValue = 0.5;
    fireResizeObserverForTarget(root); // 3rd must be blocked by emergency cap
    expect(onMeasuredLayout.mock.calls.length).toBe(callsAfter2nd);
    expect(scrollWriteCount).toBe(writesAfter2nd);
    root.remove();
  });

  it('recovers synchronously on visibilitychange hidden -> visible bypassing WEB_UNLOCK_COALESCE_MS', async () => {
    const geom = { scrollTop: 3400, scrollHeight: 4000, clientHeight: 600 };
    const root = document.createElement('div');
    document.body.appendChild(root);
    const scrollWrites: number[] = [];
    Object.defineProperty(root, 'scrollTop', {
      configurable: true,
      get: () => geom.scrollTop,
      set: (v: number) => {
        scrollWrites.push(v);
        geom.scrollTop = Math.max(0, Math.min(Math.max(0, geom.scrollHeight - geom.clientHeight), v));
      },
    });
    Object.defineProperty(root, 'scrollHeight', { configurable: true, get: () => geom.scrollHeight });
    Object.defineProperty(root, 'clientHeight', { configurable: true, get: () => geom.clientHeight });
    Object.defineProperty(root, 'clientWidth', { configurable: true, get: () => 400 });

    const items = makeItems(0, 50);
    const isFollowingRef = { current: true };
    const canPassivePinRef = { current: true };
    let momentumActive = false;
    const origRect = HTMLElement.prototype.getBoundingClientRect;
    vi.spyOn(HTMLElement.prototype, 'getBoundingClientRect').mockImplementation(function (this: HTMLElement) {
      if (this === root) {
        return { top: 0, bottom: geom.clientHeight, left: 0, right: 400, width: 400, height: geom.clientHeight, x: 0, y: 0, toJSON: () => ({}) } as DOMRect;
      }
      if (this.hasAttribute('data-virtual-key')) {
        const key = this.getAttribute('data-virtual-key') || 'k-0';
        const idx = Number(key.replace('k-', '')) || 0;
        const spacer = readTopOffset(root).total;
        const firstEl = root.querySelector('[data-virtual-key]');
        const firstIdx = firstEl ? (Number((firstEl.getAttribute('data-virtual-key') || 'k-0').replace('k-', '')) || 0) : 0;
        const top = spacer + (idx - firstIdx) * 80 - geom.scrollTop;
        return { top, bottom: top + 80, left: 0, right: 400, width: 400, height: 80, x: 0, y: top, toJSON: () => ({}) } as DOMRect;
      }
      return origRect.call(this);
    });

    const view = render(
      <__VirtualizedViewItemsForTests
        items={items}
        enabled={true}
        scrollRef={{ current: root }}
        isFollowing={() => isFollowingRef.current}
        canPassivePin={() => canPassivePinRef.current}
        isTouchMomentumActive={() => momentumActive}
        resetKey={SESSION}
        renderItem={(item) => <div data-test-key={item.key}>{item.key}</div>}
      />,
      { container: root },
    );
    await act(async () => { await Promise.resolve(); });
    // Seed bottom-pinned state with a tall topSpacer (> clientHeight) before trapping rAF.
    geom.scrollTop = 3400;
    fireEvent.scroll(root);
    view.rerender(
      <__VirtualizedViewItemsForTests
        items={items}
        enabled={true}
        scrollRef={{ current: root }}
        isFollowing={() => isFollowingRef.current}
        canPassivePin={() => canPassivePinRef.current}
        isTouchMomentumActive={() => momentumActive}
        resetKey={SESSION}
        renderItem={(item) => <div data-test-key={item.key}>{item.key}</div>}
      />,
    );
    await act(async () => { await Promise.resolve(); });
    expect(readTopOffset(root).total).toBeGreaterThan(geom.clientHeight);

    const rafCallbacks: FrameRequestCallback[] = [];
    globalThis.requestAnimationFrame = ((cb: FrameRequestCallback) => {
      rafCallbacks.push(cb);
      return rafCallbacks.length;
    }) as typeof requestAnimationFrame;
    globalThis.cancelAnimationFrame = vi.fn();

    // 1. During active touch momentum, visibilitychange hidden -> visible (even when viewport sits inside
    // topSpacer and resumeGeneration bumps) MUST NOT write scrollTop or snap back to bottom.
    momentumActive = true;
    Object.defineProperty(document, 'visibilityState', { configurable: true, value: 'hidden' });
    fireEvent(document, new Event('visibilitychange'));
    geom.scrollTop = 0.5;
    scrollWrites.length = 0;
    rafCallbacks.length = 0;

    act(() => {
      Object.defineProperty(document, 'visibilityState', { configurable: true, value: 'visible' });
      fireEvent(document, new Event('visibilitychange'));
    });
    expect(geom.scrollTop).toBe(0.5);
    expect(scrollWrites).toEqual([]);
    expect(rafCallbacks.length).toBe(0);

    // 2. Without active momentum, visibilitychange hidden -> visible pins synchronously BEFORE any rAF fires.
    momentumActive = false;
    Object.defineProperty(document, 'visibilityState', { configurable: true, value: 'hidden' });
    fireEvent(document, new Event('visibilitychange'));
    geom.scrollTop = 0.5;
    scrollWrites.length = 0;
    rafCallbacks.length = 0;

    act(() => {
      Object.defineProperty(document, 'visibilityState', { configurable: true, value: 'visible' });
      fireEvent(document, new Event('visibilitychange'));
    });
    expect(geom.scrollTop).toBe(3400);
    expect(rafCallbacks.length).toBe(0);
    root.remove();
  });

  it('recovers browser-reset scrollTop=0 on preserveScrollOnReveal keep-alive tab reveal for both follow and reader, and respects active touch', async () => {
    const events = makeEvents(40);
    const origRect = HTMLElement.prototype.getBoundingClientRect;
    let activeGeom = { scrollTop: 3400, scrollHeight: 4000, clientHeight: 600 };
    let activeScrollEl: HTMLElement | null = null;
    vi.spyOn(HTMLElement.prototype, 'getBoundingClientRect').mockImplementation(function (this: HTMLElement) {
      if (this === activeScrollEl) {
        return { top: 0, bottom: activeGeom.clientHeight, left: 0, right: 400, width: 400, height: activeGeom.clientHeight, x: 0, y: 0, toJSON: () => ({}) } as DOMRect;
      }
      if (this.hasAttribute('data-virtual-key') && activeScrollEl) {
        const key = this.getAttribute('data-virtual-key') || 'evt-0';
        const idx = Number(key.replace(/\D+/g, '')) || 0;
        const spacer = readTopOffset(activeScrollEl).total;
        const firstEl = activeScrollEl.querySelector('[data-virtual-key]');
        const firstIdx = firstEl ? (Number((firstEl.getAttribute('data-virtual-key') || 'evt-0').replace(/\D+/g, '')) || 0) : 0;
        const top = spacer + (idx - firstIdx) * 80 - activeGeom.scrollTop;
        return { top, bottom: top + 80, left: 0, right: 400, width: 400, height: 80, x: 0, y: top, toJSON: () => ({}) } as DOMRect;
      }
      return origRect.call(this);
    });

    // 1. Follow mode with real topSpacer geometry: hiding resets scrollTop to 0; revealing must pin back to 3400.
    const followView = render(
      <ChatView
        events={events}
        loading={false}
        sessionId={`${SESSION}_follow`}
        visible={true}
        preserveScrollOnReveal={true}
      />,
    );
    activeScrollEl = followView.container.querySelector('.chat-view') as HTMLElement;
    activeGeom = { scrollTop: 3400, scrollHeight: 4000, clientHeight: 600 };
    installScrollGeometry(activeScrollEl, activeGeom);
    await act(async () => { await Promise.resolve(); });
    fireEvent.scroll(activeScrollEl);
    followView.rerender(
      <ChatView
        events={events}
        loading={false}
        sessionId={`${SESSION}_follow`}
        visible={false}
        preserveScrollOnReveal={true}
      />,
    );
    activeGeom.scrollTop = 0;
    followView.rerender(
      <ChatView
        events={events}
        loading={false}
        sessionId={`${SESSION}_follow`}
        visible={true}
        preserveScrollOnReveal={true}
      />,
    );
    expect(activeGeom.scrollTop).toBe(3400);
    followView.unmount();

    // 2. Reader mode normal restore vs active touch gate.
    const readerView = render(
      <ChatView
        events={events}
        loading={false}
        sessionId={`${SESSION}_reader`}
        visible={true}
        preserveScrollOnReveal={true}
      />,
    );
    activeScrollEl = readerView.container.querySelector('.chat-view') as HTMLElement;
    activeGeom = { scrollTop: 3400, scrollHeight: 4000, clientHeight: 600 };
    let scrollWrites: number[] = [];
    Object.defineProperty(activeScrollEl, 'scrollTop', {
      configurable: true,
      get: () => activeGeom.scrollTop,
      set: (v: number) => {
        scrollWrites.push(v);
        activeGeom.scrollTop = Math.max(0, Math.min(Math.max(0, activeGeom.scrollHeight - activeGeom.clientHeight), v));
      },
    });
    Object.defineProperty(activeScrollEl, 'scrollHeight', { configurable: true, get: () => activeGeom.scrollHeight });
    Object.defineProperty(activeScrollEl, 'clientHeight', { configurable: true, get: () => activeGeom.clientHeight });
    Object.defineProperty(activeScrollEl, 'clientWidth', { configurable: true, get: () => 400 });

    // Enter reader mode via wheel up and scroll to 1200.
    fireEvent.wheel(activeScrollEl, { deltaY: -120 });
    activeGeom.scrollTop = 1200;
    fireEvent.scroll(activeScrollEl);
    await act(async () => { await Promise.resolve(); });

    // Normal keep-alive hide/reveal restores 1200.
    readerView.rerender(
      <ChatView
        events={events}
        loading={false}
        sessionId={`${SESSION}_reader`}
        visible={false}
        preserveScrollOnReveal={true}
      />,
    );
    activeGeom.scrollTop = 0;
    scrollWrites = [];
    readerView.rerender(
      <ChatView
        events={events}
        loading={false}
        sessionId={`${SESSION}_reader`}
        visible={true}
        preserveScrollOnReveal={true}
      />,
    );
    expect(activeGeom.scrollTop).toBe(1200);
    expect(scrollWrites.length).toBeGreaterThan(0);

    // Active touch during keep-alive reveal MUST NOT overwrite scrollTop.
    fireEvent.touchStart(activeScrollEl, { touches: [{ clientX: 100, clientY: 300 }] });
    readerView.rerender(
      <ChatView
        events={events}
        loading={false}
        sessionId={`${SESSION}_reader`}
        visible={false}
        preserveScrollOnReveal={true}
      />,
    );
    activeGeom.scrollTop = 0;
    scrollWrites = [];
    readerView.rerender(
      <ChatView
        events={events}
        loading={false}
        sessionId={`${SESSION}_reader`}
        visible={true}
        preserveScrollOnReveal={true}
      />,
    );
    expect(activeGeom.scrollTop).toBe(0);
    expect(scrollWrites).toEqual([]);
  });

  it('pins synchronously inside handleScroll on spuriousTopReset without waiting for rAF', () => {
    const events = makeEvents(40);
    const rafCallbacks: FrameRequestCallback[] = [];
    globalThis.requestAnimationFrame = ((cb: FrameRequestCallback) => {
      rafCallbacks.push(cb);
      return rafCallbacks.length;
    }) as typeof requestAnimationFrame;
    globalThis.cancelAnimationFrame = vi.fn();

    const view = render(
      <ChatView
        events={events}
        loading={false}
        sessionId={SESSION}
        visible={true}
      />,
    );
    const scrollEl = view.container.querySelector('.chat-view') as HTMLElement;
    const geom = { scrollTop: 3400, scrollHeight: 4000, clientHeight: 600 };
    installScrollGeometry(scrollEl, geom);

    // Seed lastScrollTopRef = 3400 in follow mode.
    fireEvent.scroll(scrollEl);
    rafCallbacks.length = 0;

    // Sudden browser top reset while following with no user gesture.
    geom.scrollTop = 0;
    fireEvent.scroll(scrollEl);

    // Must already be pinned back to bottom synchronously before any rAF runs.
    expect(geom.scrollTop).toBe(3400);
  });

  it('does not pin back to bottom on 0px scroll during active post-touchend momentum before scrollend', () => {
    const events = makeEvents(40);
    const rafCallbacks: FrameRequestCallback[] = [];
    globalThis.requestAnimationFrame = ((cb: FrameRequestCallback) => {
      rafCallbacks.push(cb);
      return rafCallbacks.length;
    }) as typeof requestAnimationFrame;
    globalThis.cancelAnimationFrame = vi.fn();

    const view = render(
      <ChatView
        events={events}
        loading={false}
        sessionId={`${SESSION}_momentum`}
        visible={true}
      />,
    );
    const scrollEl = view.container.querySelector('.chat-view') as HTMLElement;
    const geom = { scrollTop: 3400, scrollHeight: 4000, clientHeight: 600 };
    let scrollWrites: number[] = [];
    Object.defineProperty(scrollEl, 'scrollTop', {
      configurable: true,
      get: () => geom.scrollTop,
      set: (v: number) => {
        scrollWrites.push(v);
        geom.scrollTop = Math.max(0, Math.min(Math.max(0, geom.scrollHeight - geom.clientHeight), v));
      },
    });
    Object.defineProperty(scrollEl, 'scrollHeight', { configurable: true, get: () => geom.scrollHeight });
    Object.defineProperty(scrollEl, 'clientHeight', { configurable: true, get: () => geom.clientHeight });
    Object.defineProperty(scrollEl, 'clientWidth', { configurable: true, get: () => 400 });

    // Seed lastScrollTopRef = 3400 in follow mode.
    fireEvent.scroll(scrollEl);
    rafCallbacks.length = 0;
    scrollWrites = [];

    // Tail-ward touch gesture: finger lifts (touchend) while momentum is still active (no scrollend yet).
    fireEvent.touchStart(scrollEl, { touches: [{ clientX: 100, clientY: 300 }] });
    fireEvent.touchMove(scrollEl, { touches: [{ clientX: 100, clientY: 260 }] });
    fireEvent.touchEnd(scrollEl, { touches: [], changedTouches: [{ clientX: 100, clientY: 260 }] });

    // Scroll drops to 0 during post-touchend momentum before scrollend fires.
    geom.scrollTop = 0;
    fireEvent.scroll(scrollEl);

    // Momentum owns scroll control: must stay at 0 with zero writes to scrollTop before any rAF runs.
    expect(geom.scrollTop).toBe(0);
    expect(scrollWrites).toEqual([]);
    expect(rafCallbacks.length).toBe(0);
  });

  it('collapses full-viewport blank positive top bias on reconcileIdle while preserving small gaps', async () => {
    vi.useFakeTimers();
    const geom = { scrollTop: 0, scrollHeight: 2000, clientHeight: 600 };
    const root = document.createElement('div');
    document.body.appendChild(root);
    installScrollGeometry(root, geom);

    const items = makeItems(0, 40);
    const isFollowingRef = { current: false };
    const canPassivePinRef = { current: false };
    const absorbTopShiftRef = { current: null as ((delta: number) => number) | null };
    const origRect = HTMLElement.prototype.getBoundingClientRect;
    vi.spyOn(HTMLElement.prototype, 'getBoundingClientRect').mockImplementation(function (this: HTMLElement) {
      if (this === root) {
        return { top: 0, bottom: geom.clientHeight, left: 0, right: 400, width: 400, height: geom.clientHeight, x: 0, y: 0, toJSON: () => ({}) } as DOMRect;
      }
      if (this.hasAttribute('data-virtual-key')) {
        const key = this.getAttribute('data-virtual-key') || 'k-0';
        const idx = Number(key.replace('k-', '')) || 0;
        const spacer = readTopOffset(root).total;
        const top = spacer + idx * 80 - geom.scrollTop;
        return { top, bottom: top + 80, left: 0, right: 400, width: 400, height: 80, x: 0, y: top, toJSON: () => ({}) } as DOMRect;
      }
      return origRect.call(this);
    });

    const view = render(
      <__VirtualizedViewItemsForTests
        items={items}
        enabled={true}
        scrollRef={{ current: root }}
        isFollowing={() => isFollowingRef.current}
        canPassivePin={() => canPassivePinRef.current}
        absorbTopShiftRef={absorbTopShiftRef}
        resetKey={SESSION}
        renderItem={(item) => <div data-test-key={item.key}>{item.key}</div>}
      />,
      { container: root },
    );
    await act(async () => { await Promise.resolve(); });
    geom.scrollTop = 0;
    fireEvent.scroll(root);
    await act(async () => { vi.advanceTimersByTime(50); });
    expect(readTopOffset(root).total).toBe(0);

    // Small positive bias (15px < 600px) must stay untouched when parked at top.
    act(() => { absorbTopShiftRef.current?.(-15); });
    expect(readTopOffset(root).total).toBe(15);
    act(() => { vi.advanceTimersByTime(500); });
    expect(readTopOffset(root).total).toBe(15);

    // Re-rendering with the exact same inputs while parked at the steady-state 15px gap
    // must NOT perform any extra synchronous getBoundingClientRect calls in isMountedSliceOffscreen.
    let offscreenCheckRectCalls = 0;
    const prevImpl = HTMLElement.prototype.getBoundingClientRect;
    vi.spyOn(HTMLElement.prototype, 'getBoundingClientRect').mockImplementation(function (this: HTMLElement) {
      if (new Error().stack?.includes('isMountedSliceOffscreen')) {
        offscreenCheckRectCalls += 1;
      }
      return prevImpl.call(this);
    });
    act(() => {
      view.rerender(
        <__VirtualizedViewItemsForTests
          items={items}
          enabled={true}
          scrollRef={{ current: root }}
          isFollowingRef={isFollowingRef}
          canPassivePinRef={canPassivePinRef}
          absorbTopShiftRef={absorbTopShiftRef}
          resetKey={SESSION}
          renderItem={(item) => <div data-test-key={item.key}>{item.key}</div>}
        />,
      );
    });
    expect(readTopOffset(root).total).toBe(15);
    expect(offscreenCheckRectCalls).toBe(0);

    // Full-viewport positive bias (>= 600px) pushes first message completely offscreen ->
    // collapses to 0 immediately (never lingers blank before or after reconcileIdle).
    act(() => { absorbTopShiftRef.current?.(-800); });
    act(() => { vi.advanceTimersByTime(500); });
    expect(readTopOffset(root).total).toBe(0);
    root.remove();
  });
});
