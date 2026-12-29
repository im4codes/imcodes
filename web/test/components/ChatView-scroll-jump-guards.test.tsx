/**
 * @vitest-environment jsdom
 *
 * Causal regression guards for all 5 proven virtual-scroll jump defects in ChatView:
 *  1. `estimateRef` step jump while following or reading
 *  2. Head-trim / sliding-window eviction clamp & double-add idempotency + bounded reader window
 *  3. Stale `viewportAnchorRef` after an overscan-interior scroll
 *  4. Stale `wasAtBottomRef` after re-engaging follow mode within 1px of bottom / visibility resume
 *  5. Offscreen slice `biasRef` reset, `MAX_VIRTUAL_ABSORB_PASSES` swallow, and `visualViewport` tail-growth hijack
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

class FakeResizeObserver {
  observe(): void {}
  unobserve(): void {}
  disconnect(): void {}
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

  function installScrollerGeometry(el: HTMLElement, state: { scrollTop: number; scrollHeight: number; clientHeight: number; clampOnWrite?: boolean }) {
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
        const host = el;
        const mounted = Array.from(host.querySelectorAll<HTMLElement>('[data-virtual-key]'));
        let y = readTopOffset(host).total - state.scrollTop;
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
    // Let mount effect establish measured viewportRef/scrollTopRef baseline.
    const beforeOffset = readTopOffset(root).total;
    expect(beforeOffset).toBeGreaterThan(0);

    // Measure > 12 mounted rows at 260px each; unmeasured rows above stay at 72px because
    // reading mode freezes estimateRef.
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
    // Unmeasured rows above the slice MUST stay on the frozen 72px estimate (never jump to 195px * 33 = 6435px).
    expect(afterOffset % 72).toBe(0);
    expect(afterOffset).toBeLessThanOrEqual(beforeOffset);
    root.remove();
  });

  it('1b. follow mode projects straight to bottom slice when estimateRef steps up', () => {
    const items = makeItems(0, 60);
    defaultRowHeight = 240;
    const geom = { scrollTop: 14_000, scrollHeight: 14_400, clientHeight: 400 };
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

    act(() => {
      rerender(
        <__VirtualizedViewItemsForTests
          items={[...items, ...makeItems(60, 1)] as never}
          contentRevision={1}
          scrollRef={scrollRef}
          enabled
          isFollowing={() => true}
          resetKey="s1b"
          renderItem={(item) => <div data-event-id={item.event?.eventId}>{item.key}</div>}
        />,
      );
    });

    expect(readBottomSpacer(root)).toBe(0);
    const mountedKeys = Array.from(root.querySelectorAll<HTMLElement>('[data-virtual-key]')).map((n) => n.dataset.virtualKey);
    expect(mountedKeys).toContain('k-60');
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
    const trimmed = makeItems(5, 60); // Head-evict k-0..k-4 (5 * 72 = 360px), append k-60..k-64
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
    const afterTrimTop = readTopOffset(root).total;
    expect(afterTrimTop).toBe(beforeTop);

    // Extra unrelated re-render with the SAME trimmed list must NOT double-add evictedHeight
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

  it('2b. restores transiently clamped scrollTop after head trim in reading mode (and never fights touch)', () => {
    const items = makeItems(0, 60);
    activeKeyList = items.map((i) => i.key);
    const geom = { scrollTop: 3_600, scrollHeight: 4_320, clientHeight: 400 };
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
        resetKey="s2b"
        renderItem={(item) => <div data-event-id={item.event?.eventId}>{item.key}</div>}
      />,
      { container: root },
    );

    // Simulate browser transiently clamping scrollTop down by 360px when head trims before bias restores scrollHeight.
    geom.scrollTop = 3_240;
    const trimmed = makeItems(5, 55);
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
          resetKey="s2b"
          renderItem={(item) => <div data-event-id={item.event?.eventId}>{item.key}</div>}
        />,
      );
    });
    expect(geom.scrollTop).toBe(3_600);
    expect(programmaticTops).toContain(3_600);

    // During active touch interaction, scrollTop must NOT be written even if lower.
    programmaticTops.length = 0;
    isTouching = true;
    geom.scrollTop = 3_100;
    const trimmed2 = makeItems(8, 52);
    activeKeyList = trimmed2.map((i) => i.key);
    act(() => {
      rerender(
        <__VirtualizedViewItemsForTests
          items={trimmed2 as never}
          scrollRef={scrollRef}
          enabled
          isFollowing={() => false}
          isTouchInteracting={() => isTouching}
          onProgrammaticScroll={(_k, target) => { if (typeof target === 'number') programmaticTops.push(target); }}
          resetKey="s2b"
          renderItem={(item) => <div data-event-id={item.event?.eventId}>{item.key}</div>}
        />,
      );
    });
    expect(geom.scrollTop).toBe(3_100);
    expect(programmaticTops).toEqual([]);
    root.remove();
  });

  it('3. ignores dirty viewportAnchorRef before rAF and flushes it even when overscan range is unchanged', () => {
    const items = makeItems(0, 60);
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

    // Small scroll inside overscan (140px): rAF has not run yet.
    geom.scrollTop = 2_140;
    act(() => {
      fireEvent.scroll(root);
    });

    // Immediate non-scroll rerender BEFORE rAF must NOT revert to stale anchor at 2000.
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
    // Now flush the scroll rAF (range unchanged inside overscan) -> anchor must be captured at 2140 cleanly.
    flushFrames();
    const spacerAfterFlush = readTopOffset(root).total;
    expect(spacerAfterDirtyRender).toBe(spacerAfterFlush);
    root.remove();
  });

  it('4. syncScrollPositionRef refreshes wasAtBottomRef even within 1px and visibilitychange respects live following', () => {
    const items = makeItems(0, 60);
    const geom = { scrollTop: 3_920, scrollHeight: 4_320, clientHeight: 400 };
    const root = document.createElement('div');
    document.body.appendChild(root);
    installScrollerGeometry(root, geom);
    const scrollRef = { current: root };
    const syncRef: { current: (() => void) | null } = { current: null };
    let following = false;

    const { rerender } = render(
      <__VirtualizedViewItemsForTests
        items={items as never}
        scrollRef={scrollRef}
        enabled
        isFollowing={() => following}
        syncScrollPositionRef={syncRef}
        resetKey="s4"
        renderItem={(item) => <div data-event-id={item.event?.eventId}>{item.key}</div>}
      />,
      { container: root },
    );

    // Move away briefly so wasAtBottomRef becomes false, then re-engage following with scrollTop change <= 1px.
    geom.scrollTop = 3_919.5;
    following = true;
    act(() => {
      syncRef.current?.();
    });

    // Background -> foreground resume while following MUST pin to bottom instead of restoring stale non-bottom offset.
    visibilityStateValue = 'hidden';
    act(() => {
      document.dispatchEvent(new Event('visibilitychange'));
    });
    geom.scrollHeight = 4_800;
    geom.scrollTop = 2_000; // Simulate iOS resetting scrollTop on hide
    visibilityStateValue = 'visible';
    act(() => {
      document.dispatchEvent(new Event('visibilitychange'));
      rerender(
        <__VirtualizedViewItemsForTests
          items={[...items, ...makeItems(60, 2)] as never}
          scrollRef={scrollRef}
          enabled
          isFollowing={() => following}
          syncScrollPositionRef={syncRef}
          resetKey="s4"
          renderItem={(item) => <div data-event-id={item.event?.eventId}>{item.key}</div>}
        />,
      );
    });
    expect(geom.scrollTop).toBe(4_800);
    root.remove();
  });

  it('5a. offscreen slice recovery at scrollTop > 0 in reading mode compensates scrollTop when zeroing biasRef', () => {
    const items = makeItems(0, 60);
    const geom = { scrollTop: 2_000, scrollHeight: 4_320, clientHeight: 400 };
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
        resetKey="s5a"
        renderItem={(item) => <div data-event-id={item.event?.eventId}>{item.key}</div>}
      />,
      { container: root },
    );

    // Inject +200px reader bias (delta = -200 => bias += 200).
    act(() => {
      expect(absorbRef.current?.(-200)).toBe(0);
    });
    // Now move DOM scrollTop directly (without scroll event) while mounted slice sits offscreen.
    forceOffscreenSlice = true;
    geom.scrollTop = 2_400;
    act(() => {
      expect(absorbRef.current?.(0)).toBe(0);
    });
    // Bias (+200) is zeroed and scrollTop is compensated by -200 => 2200.
    expect(geom.scrollTop).toBe(2_200);
    root.remove();
  });

  it('5b. MAX_VIRTUAL_ABSORB_PASSES returns remaining delta to caller in non-touch mode instead of silently returning 0', () => {
    const items = makeItems(0, 60);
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
      // 7th pass (non-touch): MUST return delta (45) so restoreReaderAnchor compensates scrollTop.
      expect(absorbRef.current?.(45)).toBe(45);
      // 7th pass (touch active): MUST return 0 to protect touch momentum.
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
    expect(chatRoot).toBeTruthy();

    const geom = { scrollTop: 600, scrollHeight: 2_000, clientHeight: 800 };
    Object.defineProperty(chatRoot, 'scrollTop', { configurable: true, get: () => geom.scrollTop, set: (v: number) => { geom.scrollTop = v; } });
    Object.defineProperty(chatRoot, 'scrollHeight', { configurable: true, get: () => geom.scrollHeight });
    Object.defineProperty(chatRoot, 'clientHeight', { configurable: true, get: () => geom.clientHeight });

    // Scroll up into reading mode (autoScrollRef -> false)
    act(() => {
      fireEvent.wheel(chatRoot, { deltaY: -200 });
      fireEvent.scroll(chatRoot);
    });

    // Focus textarea while reading at scrollTop=600, clientHeight=800 (savedVisibleBottom=1400)
    const ta = document.createElement('textarea');
    document.body.appendChild(ta);
    act(() => {
      ta.dispatchEvent(new FocusEvent('focusin', { bubbles: true }));
    });

    // Keyboard opens (800 -> 500) AND tail streams +600px (2000 -> 2600)
    geom.clientHeight = 500;
    geom.scrollHeight = 2_600;
    vv.height = 500;
    act(() => {
      for (const fn of vvListeners.get('resize') ?? []) fn();
    });
    flushFrames();

    // Target MUST be savedVisibleBottom (1400) - clientHeight (500) = 900 (NOT 1500!).
    expect(geom.scrollTop).toBe(900);
    ta.remove();
  });

  it('2c. reading mode retains head window when tail events arrive beyond initial 60-item cap', () => {
    const { container, rerender } = render(
      <ChatView
        events={makeEvents(60)}
        loading={false}
        sessionId={SESSION}
        serverId="srv-1"
      />,
    );
    const chatRoot = container.querySelector('.chat-view') as HTMLElement;
    const geom = { scrollTop: 400, scrollHeight: 4_320, clientHeight: 400 };
    Object.defineProperty(chatRoot, 'scrollTop', { configurable: true, get: () => geom.scrollTop, set: (v: number) => { geom.scrollTop = v; } });
    Object.defineProperty(chatRoot, 'scrollHeight', { configurable: true, get: () => geom.scrollHeight });
    Object.defineProperty(chatRoot, 'clientHeight', { configurable: true, get: () => geom.clientHeight });

    // Enter reading mode near top of the 60-item window.
    geom.scrollTop = 0;
    act(() => {
      fireEvent.wheel(chatRoot, { deltaY: -200 });
      fireEvent.scroll(chatRoot);
    });
    flushFrames();
    expect(chatRoot.querySelector('[data-event-id="evt-0"]')).not.toBeNull();

    // Append 5 tail events (60 -> 65): evt-0 must NOT be evicted from the reader's head window.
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
    flushFrames();
    expect(chatRoot.querySelector('[data-event-id="evt-0"]')).not.toBeNull();
  });
});
