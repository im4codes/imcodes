/**
 * @vitest-environment jsdom
 *
 * Causal regression guards for all 5 proven virtual-scroll jump defects in ChatView:
 *  1. `estimateRef` step jump while following (same keys!) or reading
 *  2. Head-trim / sliding-window eviction (incl. 30 -> 22 threshold crossing), clamp recovery
 *     without overriding intentional anchor writes or active locate smooth-scroll, and
 *     synchronous bounded reader retention without inflating manual `renderItemLimit`
 *  3. Stale `viewportAnchorRef` after an overscan-interior scroll
 *  4. Real `scrollToBottom(true)` re-engage within 1px + ResizeObserver-only growth & visibility resume (same keys!)
 *  5. Offscreen slice `biasRef` preservation during touch, deferred negative-bias compensation under real clamping,
 *     `MAX_VIRTUAL_ABSORB_PASSES` non-swallow, and `visualViewport` tail-growth immunity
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

const resizeCallbacks = new Set<ResizeObserverCallback>();
class FakeResizeObserver {
  constructor(private readonly cb: ResizeObserverCallback) { resizeCallbacks.add(cb); }
  observe(): void {}
  unobserve(): void {}
  disconnect(): void { resizeCallbacks.delete(this.cb); }
}
function fireResizeObserver(targets: Element[]): void {
  act(() => {
    for (const cb of [...resizeCallbacks]) {
      cb(targets.map((target) => ({ target })) as unknown as ResizeObserverEntry[], {} as ResizeObserver);
    }
  });
}
class FakeIntersectionObserver {
  observe(): void {}
  unobserve(): void {}
  disconnect(): void {}
  takeRecords(): IntersectionObserverEntry[] { return []; }
}

const SESSION = 'deck_jump_guard_brain';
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
  const height = spacer ? parseFloat(spacer.style.height) || 0 : 0;
  const marginTop = spacer ? parseFloat(spacer.style.marginTop) || 0 : 0;
  return { height, marginTop, total: height + marginTop };
}

function readBottomSpacer(root: HTMLElement): number {
  const spacers = root.querySelectorAll<HTMLElement>(':scope > [aria-hidden="true"]');
  if (spacers.length < 2) return 0;
  return parseFloat(spacers[spacers.length - 1]!.style.height) || 0;
}

describe('ChatView virtual scroll jump guards', () => {
  let queuedFrames: FrameRequestCallback[] = [];
  let rowHeightMap = new Map<string, number>();
  let defaultRowHeight = 72;
  let activeKeyList: string[] = [];
  let forceOffscreenSlice = false;
  let visibilityStateValue: DocumentVisibilityState = 'visible';

  const flushFrames = () => {
    const batch = queuedFrames;
    queuedFrames = [];
    act(() => {
      for (const cb of batch) cb(performance.now());
    });
  };

  beforeEach(() => {
    queuedFrames = [];
    rowHeightMap = new Map();
    defaultRowHeight = 72;
    activeKeyList = [];
    forceOffscreenSlice = false;
    visibilityStateValue = 'visible';
    resizeCallbacks.clear();
    vi.stubGlobal('ResizeObserver', FakeResizeObserver);
    vi.stubGlobal('IntersectionObserver', FakeIntersectionObserver);
    vi.spyOn(window, 'requestAnimationFrame').mockImplementation((cb: FrameRequestCallback) => {
      queuedFrames.push(cb);
      return queuedFrames.length;
    });
    vi.spyOn(window, 'cancelAnimationFrame').mockImplementation(() => {});
    Object.defineProperty(document, 'visibilityState', {
      configurable: true,
      get: () => visibilityStateValue,
    });
  });

  afterEach(() => {
    cleanup();
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
    delete (window as { visualViewport?: unknown }).visualViewport;
  });

  function installScrollerGeometry(
    el: HTMLElement,
    state: { scrollTop: number; scrollHeight: number; clientHeight: number; clampOnWrite?: boolean },
  ) {
    Object.defineProperty(el, 'scrollTop', {
      configurable: true,
      get: () => state.scrollTop,
      set: (v: number) => {
        if (state.clampOnWrite) {
          const maxTop = Math.max(0, state.scrollHeight - state.clientHeight);
          state.scrollTop = Math.min(maxTop, Math.max(0, v));
        } else {
          state.scrollTop = v;
        }
      },
    });
    Object.defineProperty(el, 'scrollHeight', { configurable: true, get: () => state.scrollHeight });
    Object.defineProperty(el, 'clientHeight', { configurable: true, get: () => state.clientHeight });
    Object.defineProperty(el, 'clientWidth', { configurable: true, get: () => 400 });
    vi.spyOn(Element.prototype, 'getBoundingClientRect').mockImplementation(function (this: Element) {
      const node = this as HTMLElement;
      if (!node.isConnected) {
        return { x: 0, y: 0, top: 0, left: 0, right: 0, bottom: 0, width: 0, height: 0, toJSON: () => ({}) } as DOMRect;
      }
      if (node === el) {
        return { x: 0, y: 0, top: 0, left: 0, right: 400, bottom: state.clientHeight, width: 400, height: state.clientHeight, toJSON: () => ({}) } as DOMRect;
      }
      const computeMountedTop = (target: HTMLElement): { top: number; height: number } => {
        const mounted = Array.from(el.querySelectorAll<HTMLElement>('[data-virtual-key]'));
        let y = readTopOffset(el).total - state.scrollTop;
        for (const m of mounted) {
          const mk = m.dataset?.virtualKey || '';
          const mh = rowHeightMap.get(mk) ?? defaultRowHeight;
          if (m === target || m.contains(target)) {
            return { top: y, height: mh };
          }
          y += mh;
        }
        return { top: y, height: defaultRowHeight };
      };
      const vKey = node.dataset?.virtualKey;
      if (vKey) {
        const hVal = rowHeightMap.get(vKey) ?? defaultRowHeight;
        if (forceOffscreenSlice) {
          const pos = activeKeyList.indexOf(vKey);
          const idx = pos >= 0 ? pos : 0;
          const top = state.clientHeight + 500 + idx * hVal;
          return { x: 0, y: top, top, left: 0, right: 400, bottom: top + hVal, width: 400, height: hVal, toJSON: () => ({}) } as DOMRect;
        }
        const { top, height } = computeMountedTop(node);
        return { x: 0, y: top, top, left: 0, right: 400, bottom: top + height, width: 400, height, toJSON: () => ({}) } as DOMRect;
      }
      const eid = node.getAttribute?.('data-event-id');
      if (eid) {
        const { top, height } = computeMountedTop(node);
        return { x: 0, y: top, top, left: 0, right: 400, bottom: top + height, width: 400, height, toJSON: () => ({}) } as DOMRect;
      }
      return { x: 0, y: 0, top: 0, left: 0, right: 400, bottom: 0, width: 400, height: 0, toJSON: () => ({}) } as DOMRect;
    });
  }

  it('1a. reading mode freezes estimateRef when crossing doubling threshold so topSpacer does not jump', () => {
    const items = makeItems(0, 60);
    activeKeyList = items.map((i) => i.key);
    const geom = { scrollTop: 3200, scrollHeight: 4320, clientHeight: 400 };
    const root = document.createElement('div');
    document.body.appendChild(root);
    installScrollerGeometry(root, geom);
    const scrollRef = { current: root };

    const { rerender } = render(
      <__VirtualizedViewItemsForTests
        items={items as never}
        scrollRef={scrollRef}
        enabled
        isFollowing={() => false}
        resetKey="s1"
        renderItem={(item) => <div data-event-id={item.event?.eventId}>{item.key}</div>}
      />,
      { container: root },
    );
    const beforeOffset = readTopOffset(root).total;
    expect(beforeOffset).toBeGreaterThan(0);

    for (const node of Array.from(root.querySelectorAll<HTMLElement>('[data-virtual-key]'))) {
      if (node.dataset.virtualKey) rowHeightMap.set(node.dataset.virtualKey, 260);
    }
    act(() => {
      rerender(
        <__VirtualizedViewItemsForTests
          items={items as never}
          contentRevision={1}
          scrollRef={scrollRef}
          enabled
          isFollowing={() => false}
          resetKey="s1"
          renderItem={(item) => <div data-event-id={item.event?.eventId}>{item.key}</div>}
        />,
      );
    });
    const afterOffset = readTopOffset(root).total;
    expect(afterOffset % 72).toBe(0);
    expect(afterOffset).toBeLessThanOrEqual(beforeOffset);
    root.remove();
  });

  it('1b. follow mode projects straight to bottom slice when estimateRef steps up on the EXACT same keys', () => {
    const items = makeItems(0, 60);
    activeKeyList = items.map((i) => i.key);
    const geom = { scrollTop: 3920, scrollHeight: 4320, clientHeight: 400 };
    const root = document.createElement('div');
    document.body.appendChild(root);
    installScrollerGeometry(root, geom);
    const scrollRef = { current: root };

    const { rerender } = render(
      <__VirtualizedViewItemsForTests
        items={items as never}
        scrollRef={scrollRef}
        enabled
        isFollowing={() => true}
        resetKey="s1b"
        renderItem={(item) => <div data-event-id={item.event?.eventId}>{item.key}</div>}
      />,
      { container: root },
    );
    expect(readBottomSpacer(root)).toBe(0);

    // Keep the EXACT same 60 keys (`itemsChangedThisCommit === false`) and make mounted rows
    // jump to 260px so estimateRef steps from 72 -> 195px (topSpacer balloons for unmeasured rows above).
    for (const node of Array.from(root.querySelectorAll<HTMLElement>('[data-virtual-key]'))) {
      if (node.dataset.virtualKey) rowHeightMap.set(node.dataset.virtualKey, 260);
    }
    act(() => {
      rerender(
        <__VirtualizedViewItemsForTests
          items={items as never}
          contentRevision={1}
          scrollRef={scrollRef}
          enabled
          isFollowing={() => true}
          resetKey="s1b"
          renderItem={(item) => <div data-event-id={item.event?.eventId}>{item.key}</div>}
        />,
      );
    });

    // Without forceBottomProjectionRef=true, the follow viewport stays stranded above with bottomSpacer > 0.
    expect(readBottomSpacer(root)).toBe(0);
    const mountedKeys = Array.from(root.querySelectorAll<HTMLElement>('[data-virtual-key]')).map((n) => n.dataset.virtualKey);
    expect(mountedKeys).toContain('k-59');
    root.remove();
  });

  it('2a. head trim in reading mode preserves top offset idempotently without double-adding on re-render', () => {
    const items = makeItems(0, 60);
    activeKeyList = items.map((i) => i.key);
    const geom = { scrollTop: 3_000, scrollHeight: 4_320, clientHeight: 400 };
    const root = document.createElement('div');
    document.body.appendChild(root);
    installScrollerGeometry(root, geom);
    const scrollRef = { current: root };

    const { rerender } = render(
      <__VirtualizedViewItemsForTests
        items={items as never}
        scrollRef={scrollRef}
        enabled
        isFollowing={() => false}
        resetKey="s2a"
        renderItem={(item) => <div data-event-id={item.event?.eventId}>{item.key}</div>}
      />,
      { container: root },
    );

    const beforeTop = readTopOffset(root).total;
    const trimmed = makeItems(5, 60);
    activeKeyList = trimmed.map((i) => i.key);
    act(() => {
      rerender(
        <__VirtualizedViewItemsForTests
          items={trimmed as never}
          scrollRef={scrollRef}
          enabled
          isFollowing={() => false}
          resetKey="s2a"
          renderItem={(item) => <div data-event-id={item.event?.eventId}>{item.key}</div>}
        />,
      );
    });
    expect(readTopOffset(root).total).toBe(beforeTop);

    act(() => {
      rerender(
        <__VirtualizedViewItemsForTests
          items={trimmed as never}
          contentRevision={2}
          scrollRef={scrollRef}
          enabled
          isFollowing={() => false}
          resetKey="s2a"
          renderItem={(item) => <div data-event-id={item.event?.eventId}>{item.key}</div>}
        />,
      );
    });
    expect(readTopOffset(root).total).toBe(beforeTop);
    root.remove();
  });

  it('2b. clamp recovery restores browser clamp, preserves intentional anchor writes, and respects touch & locate locks', () => {
    const items = makeItems(0, 60);
    activeKeyList = items.map((i) => i.key);
    const geom = { scrollTop: 3_600, scrollHeight: 4_320, clientHeight: 400 };
    const root = document.createElement('div');
    document.body.appendChild(root);
    installScrollerGeometry(root, geom);
    const scrollRef = { current: root };
    let isTouching = false;
    let locateActive = false;
    let measuredHook: ((el: HTMLDivElement) => void) | undefined;
    const programmaticTops: number[] = [];

    const renderView = (list: typeof items, rev = 0) => (
      <__VirtualizedViewItemsForTests
        items={list as never}
        contentRevision={rev}
        scrollRef={scrollRef}
        enabled
        isFollowing={() => false}
        isTouchInteracting={() => isTouching}
        isLocateSmoothActive={() => locateActive}
        onMeasuredLayout={(el) => measuredHook?.(el)}
        onProgrammaticScroll={(_k, target) => { if (typeof target === 'number') programmaticTops.push(target); }}
        resetKey="s2b"
        renderItem={(item) => <div data-event-id={item.event?.eventId}>{item.key}</div>}
      />
    );

    const { rerender } = render(renderView(items), { container: root });

    // (i) Browser clamps 3600 -> 3240 while anchor did NOT write scrollTop -> restores 3600.
    geom.scrollTop = 3_240;
    const trimmed = makeItems(5, 55);
    activeKeyList = trimmed.map((i) => i.key);
    act(() => { rerender(renderView(trimmed, 1)); });
    expect(geom.scrollTop).toBe(3_600);
    expect(programmaticTops).toContain(3_600);

    // (ii) Intentional anchor write lowering scrollTop (3600 -> 3528) MUST NOT be overwritten back to 3600!
    programmaticTops.length = 0;
    measuredHook = (el) => { el.scrollTop = 3_528; };
    const trimmed2 = makeItems(6, 54);
    activeKeyList = trimmed2.map((i) => i.key);
    act(() => { rerender(renderView(trimmed2, 2)); });
    expect(geom.scrollTop).toBe(3_528);
    expect(programmaticTops).toEqual([]);
    measuredHook = undefined;

    // (iii) Active locate smooth-scroll MUST NOT be interrupted by clamp recovery.
    programmaticTops.length = 0;
    locateActive = true;
    geom.scrollTop = 3_100;
    const trimmed3 = makeItems(7, 53);
    activeKeyList = trimmed3.map((i) => i.key);
    act(() => { rerender(renderView(trimmed3, 3)); });
    expect(geom.scrollTop).toBe(3_100);
    expect(programmaticTops).toEqual([]);
    locateActive = false;

    // (iv) Active touch interaction MUST NOT write scrollTop.
    programmaticTops.length = 0;
    isTouching = true;
    geom.scrollTop = 2_900;
    const trimmed4 = makeItems(8, 52);
    activeKeyList = trimmed4.map((i) => i.key);
    act(() => { rerender(renderView(trimmed4, 4)); });
    expect(geom.scrollTop).toBe(2_900);
    expect(programmaticTops).toEqual([]);
    root.remove();
  });

  it('2c. synchronous reader retention preserves evt-0 on the VERY FIRST commit and never inflates manual limit across cycles', () => {
    const { container, rerender } = render(
      <ChatView
        events={makeEvents(60)}
        loading={false}
        sessionId={SESSION}
        serverId="srv-1"
      />,
    );
    const chatRoot = container.querySelector('.chat-view') as HTMLElement;
    const geom = { scrollTop: 0, scrollHeight: 4_320, clientHeight: 400 };
    Object.defineProperty(chatRoot, 'scrollTop', { configurable: true, get: () => geom.scrollTop, set: (v: number) => { geom.scrollTop = v; } });
    Object.defineProperty(chatRoot, 'scrollHeight', { configurable: true, get: () => geom.scrollHeight });
    Object.defineProperty(chatRoot, 'clientHeight', { configurable: true, get: () => geom.clientHeight });

    act(() => {
      fireEvent.wheel(chatRoot, { deltaY: -200 });
      fireEvent.scroll(chatRoot);
    });
    flushFrames();
    expect(chatRoot.querySelector('[data-event-id="evt-0"]')).not.toBeNull();

    // Append 5 tail events: do NOT flush rAFs — evt-0 MUST already be present in the FIRST commit!
    act(() => {
      rerender(
        <ChatView
          events={makeEvents(65)}
          loading={false}
          sessionId={SESSION}
          serverId="srv-1"
        />,
      );
    });
    expect(chatRoot.querySelector('[data-event-id="evt-0"]')).not.toBeNull();

    // Cycle 1: stream 300 more events (65 -> 365) while reading -> bounded at 60 + 250 = 310 max!
    act(() => {
      rerender(
        <ChatView
          events={makeEvents(365)}
          loading={false}
          sessionId={SESSION}
          serverId="srv-1"
        />,
      );
    });
    const cycle1FirstId = Number(chatRoot.querySelector('[data-event-id]')?.getAttribute('data-event-id')?.replace('evt-', '') ?? '0');
    expect(365 - cycle1FirstId).toBeLessThanOrEqual(310);

    // Return to follow mode via real jump button, then enter reading mode again (away from
    // scrollTop=0 so loadOlder does not fire) and stream 300 more (365 -> 665).
    const btn = container.querySelector('.chat-scroll-btn') as HTMLButtonElement | null;
    if (btn) act(() => { fireEvent.click(btn); });
    flushFrames();
    geom.scrollTop = 400;
    act(() => {
      fireEvent.wheel(chatRoot, { deltaY: -200 });
      fireEvent.scroll(chatRoot);
    });
    flushFrames();
    act(() => {
      rerender(
        <ChatView
          events={makeEvents(665)}
          loading={false}
          sessionId={SESSION}
          serverId="srv-1"
        />,
      );
    });
    const cycle2FirstId = Number(chatRoot.querySelector('[data-event-id]')?.getAttribute('data-event-id')?.replace('evt-', '') ?? '0');
    // Cap MUST NOT have grown beyond 60 + 250 = 310 across repeated follow/read cycles!
    expect(665 - cycle2FirstId).toBeLessThanOrEqual(310);
  });

  it('2d. head trim crossing virtualization threshold (30 -> 22) still pre-compensates top offset', () => {
    const items = makeItems(0, 30);
    activeKeyList = items.map((i) => i.key);
    const geom = { scrollTop: 1_760, scrollHeight: 2_160, clientHeight: 400 };
    const root = document.createElement('div');
    document.body.appendChild(root);
    installScrollerGeometry(root, geom);
    const scrollRef = { current: root };
    let isTouching = false;
    const programmaticTops: number[] = [];

    const { rerender } = render(
      <__VirtualizedViewItemsForTests
        items={items as never}
        scrollRef={scrollRef}
        enabled
        isFollowing={() => false}
        isTouchInteracting={() => isTouching}
        onProgrammaticScroll={(_k, target) => { if (typeof target === 'number') programmaticTops.push(target); }}
        resetKey="s2d"
        renderItem={(item) => <div data-event-id={item.event?.eventId}>{item.key}</div>}
      />,
      { container: root },
    );

    // Trim first 8 items (8 * 72 = 576px), crossing 30 -> 22 (into `items.length <= 24` branch).
    isTouching = true;
    const trimmed = makeItems(8, 22);
    activeKeyList = trimmed.map((i) => i.key);
    act(() => {
      rerender(
        <__VirtualizedViewItemsForTests
          items={trimmed as never}
          scrollRef={scrollRef}
          enabled
          isFollowing={() => false}
          isTouchInteracting={() => isTouching}
          onProgrammaticScroll={(_k, target) => { if (typeof target === 'number') programmaticTops.push(target); }}
          resetKey="s2d"
          renderItem={(item) => <div data-event-id={item.event?.eventId}>{item.key}</div>}
        />,
      );
    });
    expect(readTopOffset(root).total).toBeGreaterThanOrEqual(576);
    expect(programmaticTops).toEqual([]);
    root.remove();
  });

  it('3. ignores dirty viewportAnchorRef before rAF during overscan-interior scroll', () => {
    const items = makeItems(0, 60);
    activeKeyList = items.map((i) => i.key);
    const geom = { scrollTop: 2_000, scrollHeight: 4_320, clientHeight: 400 };
    const root = document.createElement('div');
    document.body.appendChild(root);
    installScrollerGeometry(root, geom);
    const scrollRef = { current: root };

    const { rerender } = render(
      <__VirtualizedViewItemsForTests
        items={items as never}
        scrollRef={scrollRef}
        enabled
        isFollowing={() => false}
        resetKey="s3"
        renderItem={(item) => <div data-event-id={item.event?.eventId}>{item.key}</div>}
      />,
      { container: root },
    );

    geom.scrollTop = 2_140;
    act(() => { fireEvent.scroll(root); });
    act(() => {
      rerender(
        <__VirtualizedViewItemsForTests
          items={items as never}
          contentRevision={1}
          scrollRef={scrollRef}
          enabled
          isFollowing={() => false}
          resetKey="s3"
          renderItem={(item) => <div data-event-id={item.event?.eventId}>{item.key}</div>}
        />,
      );
    });
    const spacerAfterDirtyRender = readTopOffset(root).total;
    flushFrames();
    expect(spacerAfterDirtyRender).toBe(readTopOffset(root).total);
    root.remove();
  });

  it('4a. re-engaging follow within 1px via jump button pins on ResizeObserver-only height growth (SAME keys)', () => {
    const evs = makeEvents(40);
    const { container } = render(
      <ChatView
        events={evs}
        loading={false}
        sessionId={SESSION}
        serverId="srv-1"
      />,
    );
    const chatRoot = container.querySelector('.chat-view') as HTMLElement;
    const geom = { scrollTop: 2_480, scrollHeight: 2_880, clientHeight: 400 };
    Object.defineProperty(chatRoot, 'scrollTop', { configurable: true, get: () => geom.scrollTop, set: (v: number) => { geom.scrollTop = v; } });
    Object.defineProperty(chatRoot, 'scrollHeight', { configurable: true, get: () => geom.scrollHeight });
    Object.defineProperty(chatRoot, 'clientHeight', { configurable: true, get: () => geom.clientHeight });

    // Scroll up into reading mode, then return to maxTop - 0.5px (within 1px of bottom).
    geom.scrollTop = 1_000;
    act(() => {
      fireEvent.wheel(chatRoot, { deltaY: -200 });
      fireEvent.scroll(chatRoot);
    });
    flushFrames();
    geom.scrollTop = 2_479.5;
    const btn = container.querySelector('.chat-scroll-btn') as HTMLButtonElement;
    expect(btn).toBeTruthy();
    act(() => { fireEvent.click(btn); });
    flushFrames();

    // Grow scrollHeight via ResizeObserver ONLY with zero new/changed keys.
    geom.scrollHeight = 3_180;
    fireResizeObserver([chatRoot]);
    flushFrames();
    expect(geom.scrollTop).toBeGreaterThanOrEqual(2_780);
  });

  it('4b. visibilitychange resume while following keeps bottom pin on the EXACT same keys', () => {
    const items = makeItems(0, 60);
    activeKeyList = items.map((i) => i.key);
    const geom = { scrollTop: 3_920, scrollHeight: 4_320, clientHeight: 400 };
    const root = document.createElement('div');
    document.body.appendChild(root);
    installScrollerGeometry(root, geom);
    const scrollRef = { current: root };
    const syncRef: { current: (() => void) | null } = { current: null };
    let following = false;

    render(
      <__VirtualizedViewItemsForTests
        items={items as never}
        scrollRef={scrollRef}
        enabled
        isFollowing={() => following}
        syncScrollPositionRef={syncRef}
        resetKey="s4b"
        renderItem={(item) => <div data-event-id={item.event?.eventId}>{item.key}</div>}
      />,
      { container: root },
    );

    // Re-engage follow within 1px (no new keys!).
    geom.scrollTop = 3_919.5;
    following = true;
    act(() => { syncRef.current?.(); });

    visibilityStateValue = 'hidden';
    act(() => { document.dispatchEvent(new Event('visibilitychange')); });
    geom.scrollHeight = 4_800;
    geom.scrollTop = 2_000;
    visibilityStateValue = 'visible';
    act(() => { document.dispatchEvent(new Event('visibilitychange')); });
    flushFrames();
    flushFrames();
    expect(geom.scrollTop).toBe(4_800);
    root.remove();
  });

  it('5a-pos-touch. offscreen slice recovery during touch keeps positive bias intact and writes zero scrollTop', () => {
    const items = makeItems(0, 60);
    activeKeyList = items.map((i) => i.key);
    const geom = { scrollTop: 2_000, scrollHeight: 4_320, clientHeight: 400 };
    const root = document.createElement('div');
    document.body.appendChild(root);
    installScrollerGeometry(root, geom);
    const scrollRef = { current: root };
    const absorbRef: { current: ((delta: number) => number) | null } = { current: null };
    let isTouching = false;
    const programmaticTops: number[] = [];

    render(
      <__VirtualizedViewItemsForTests
        items={items as never}
        scrollRef={scrollRef}
        enabled
        isFollowing={() => false}
        isTouchInteracting={() => isTouching}
        onProgrammaticScroll={(_k, target) => { if (typeof target === 'number') programmaticTops.push(target); }}
        absorbTopShiftRef={absorbRef}
        resetKey="s5a_touch"
        renderItem={(item) => <div data-event-id={item.event?.eventId}>{item.key}</div>}
      />,
      { container: root },
    );

    act(() => { expect(absorbRef.current?.(-200)).toBe(0); });
    const topWithBias = readTopOffset(root).total;
    isTouching = true;
    forceOffscreenSlice = true;
    geom.scrollTop = 2_400;
    act(() => { expect(absorbRef.current?.(0)).toBe(0); });
    expect(geom.scrollTop).toBe(2_400);
    expect(programmaticTops).toEqual([]);
    expect(readTopOffset(root).total).toBeGreaterThanOrEqual(topWithBias);
    root.remove();
  });

  it('5a-neg-clamp. offscreen slice recovery with negative bias defers downward scrollTop compensation until spacer updates', () => {
    const items = makeItems(0, 60);
    activeKeyList = items.map((i) => i.key);
    const geom = { scrollTop: 3_600, scrollHeight: 4_000, clientHeight: 400, clampOnWrite: true };
    const root = document.createElement('div');
    document.body.appendChild(root);
    installScrollerGeometry(root, geom);
    const scrollRef = { current: root };
    const absorbRef: { current: ((delta: number) => number) | null } = { current: null };

    render(
      <__VirtualizedViewItemsForTests
        items={items as never}
        scrollRef={scrollRef}
        enabled
        isFollowing={() => false}
        absorbTopShiftRef={absorbRef}
        resetKey="s5a_neg"
        renderItem={(item) => <div data-event-id={item.event?.eventId}>{item.key}</div>}
      />,
      { container: root },
    );

    // Inject -200px bias (delta = +200 => bias = -200), keeping maxTop at 3600.
    act(() => { expect(absorbRef.current?.(200)).toBe(0); });
    // Now trigger offscreen recovery near bottom (scrollTop drifts > 1px from scrollTopRef so
    // isMountedSliceOffscreen triggers); once bias clears to 0, scrollHeight expands to 4200 (maxTop=3800).
    forceOffscreenSlice = true;
    geom.scrollTop = 3_590;
    geom.scrollHeight = 4_200;
    act(() => { expect(absorbRef.current?.(0)).toBe(0); });
    // Full +200 downward compensation applied cleanly after spacer re-render (3590 + 200 = 3790).
    expect(geom.scrollTop).toBe(3_790);
    root.remove();
  });

  it('5b. MAX_VIRTUAL_ABSORB_PASSES returns remaining delta to caller in non-touch mode instead of silently returning 0', () => {
    const items = makeItems(0, 60);
    activeKeyList = items.map((i) => i.key);
    const geom = { scrollTop: 2_000, scrollHeight: 4_320, clientHeight: 400 };
    const root = document.createElement('div');
    document.body.appendChild(root);
    installScrollerGeometry(root, geom);
    const scrollRef = { current: root };
    const absorbRef: { current: ((delta: number) => number) | null } = { current: null };
    let isTouching = false;

    render(
      <__VirtualizedViewItemsForTests
        items={items as never}
        scrollRef={scrollRef}
        enabled
        isFollowing={() => false}
        absorbTopShiftRef={absorbRef}
        isTouchInteracting={() => isTouching}
        resetKey="s5b"
        renderItem={(item) => <div data-event-id={item.event?.eventId}>{item.key}</div>}
      />,
      { container: root },
    );

    act(() => {
      for (let i = 0; i < 6; i += 1) {
        expect(absorbRef.current?.(10)).toBe(0);
      }
      expect(absorbRef.current?.(45)).toBe(45);
      isTouching = true;
      expect(absorbRef.current?.(45)).toBe(0);
    });
    root.remove();
  });

  it('5c. visualViewport reading snapshot ignores tail streaming scrollHeight growth', () => {
    const vvListeners = new Map<string, Set<() => void>>();
    const vv = {
      height: 800,
      offsetTop: 0,
      addEventListener: (ev: string, fn: () => void) => {
        if (!vvListeners.has(ev)) vvListeners.set(ev, new Set());
        vvListeners.get(ev)!.add(fn);
      },
      removeEventListener: (ev: string, fn: () => void) => {
        vvListeners.get(ev)?.delete(fn);
      },
    };
    Object.defineProperty(window, 'visualViewport', { configurable: true, value: vv });

    const { container } = render(
      <ChatView
        events={makeEvents(40)}
        loading={false}
        sessionId={SESSION}
        serverId="srv-1"
      />,
    );
    const chatRoot = container.querySelector('.chat-view') as HTMLElement;
    const geom = { scrollTop: 600, scrollHeight: 2_000, clientHeight: 800 };
    Object.defineProperty(chatRoot, 'scrollTop', { configurable: true, get: () => geom.scrollTop, set: (v: number) => { geom.scrollTop = v; } });
    Object.defineProperty(chatRoot, 'scrollHeight', { configurable: true, get: () => geom.scrollHeight });
    Object.defineProperty(chatRoot, 'clientHeight', { configurable: true, get: () => geom.clientHeight });

    act(() => {
      fireEvent.wheel(chatRoot, { deltaY: -200 });
      fireEvent.scroll(chatRoot);
    });

    const ta = document.createElement('textarea');
    document.body.appendChild(ta);
    act(() => {
      ta.dispatchEvent(new FocusEvent('focusin', { bubbles: true }));
    });

    geom.clientHeight = 500;
    geom.scrollHeight = 2_600;
    vv.height = 500;
    act(() => {
      for (const fn of vvListeners.get('resize') ?? []) fn();
    });
    flushFrames();

    expect(geom.scrollTop).toBe(900);
    ta.remove();
  });
});
