/**
 * @vitest-environment jsdom
 *
 * Causal regression tests for mobile ChatView scroll stability and finalized-text unread counting:
 *  - Unread badge (`↓ N`) counts only finalized, non-empty, visible `assistant.text` replies
 *    regardless of `showToolCalls` (Developer View vs Simple View) and virtualization threshold.
 *  - Keep-alive tab switches (`visible: true -> false -> true`, `preserveScrollOnReveal=true`)
 *    preserve follower pin and reader anchor while mixed live events arrive hidden.
 *  - Rapid hide (<160ms) after touch/scroll and long-press `cancelEvent` never trap touch/momentum refs.
 *  - Idle reconcile flushes any negative `biasRef < 0` with one compensated `scrollTop` write (`0px` jump).
 *  - `onLoadOlder` / `revealHiddenOlderItems` gates on logical virtual distance rather than raw collapsed `scrollTop`.
 */
import { h } from 'preact';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, cleanup, fireEvent, render } from '@testing-library/preact';

let mockShowToolCalls = true;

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
    value: mockShowToolCalls,
    rawValue: mockShowToolCalls,
    loaded: true,
    loading: false,
    stale: false,
    error: null,
    save: async () => undefined,
    set: () => undefined,
    reload: async () => true,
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

function makeEvent(i: number, overrides: Partial<TimelineEvent> = {}): TimelineEvent {
  return {
    eventId: `evt-${i}`,
    type: i % 2 === 0 ? 'user.message' : 'assistant.text',
    ts: 1_000 + i * 100,
    epoch: 1,
    seq: i + 1,
    source: 'daemon',
    confidence: 'high',
    payload: {
      text: i % 2 === 0 ? `User message ${i}` : `Assistant reply ${i}`,
      ...(i % 2 === 1 ? { streaming: false } : {}),
    },
    ...overrides,
  } as TimelineEvent;
}

function makeHistory(count: number): TimelineEvent[] {
  return Array.from({ length: count }, (_, i) => makeEvent(i));
}

function installScrollGeometry(
  el: HTMLElement,
  geom: { scrollTop: number; scrollHeight: number; clientHeight: number; clientWidth?: number },
  onWrite?: (value: number) => void,
): void {
  Object.defineProperty(el, 'scrollTop', {
    configurable: true,
    get: () => geom.scrollTop,
    set: (v: number) => {
      onWrite?.(v);
      const maxTop = Math.max(0, geom.scrollHeight - geom.clientHeight);
      geom.scrollTop = Math.max(0, Math.min(maxTop, v));
    },
  });
  Object.defineProperty(el, 'scrollHeight', { configurable: true, get: () => geom.scrollHeight });
  Object.defineProperty(el, 'clientHeight', { configurable: true, get: () => geom.clientHeight });
  Object.defineProperty(el, 'clientWidth', { configurable: true, get: () => geom.clientWidth ?? 390 });
}

function readTopOffset(root: HTMLElement): { height: number; marginTop: number; total: number } {
  const spacer = root.querySelector('[data-virtual-spacer="true"]') as HTMLElement | null;
  const height = spacer ? parseFloat(spacer.style.height || '0') || 0 : 0;
  const marginTop = spacer ? parseFloat(spacer.style.marginTop || '0') || 0 : 0;
  return { height, marginTop, total: height + marginTop };
}

function readUnreadCount(container: HTMLElement): number {
  const btn = container.querySelector('.chat-scroll-btn');
  if (!btn) return 0;
  const match = btn.textContent?.trim().match(/(\d+)/);
  return match ? Number(match[1]) : 0;
}

function mixedNoiseEvents(startIndex: number): TimelineEvent[] {
  return [
    makeEvent(startIndex, { eventId: `noise-think-${startIndex}`, type: 'assistant.thinking', payload: { text: 'thinking' } }),
    makeEvent(startIndex + 1, { eventId: `noise-tc-${startIndex}`, type: 'tool.call', payload: { toolName: 'Read', input: { path: 'a.ts' } } }),
    makeEvent(startIndex + 2, { eventId: `noise-tr-${startIndex}`, type: 'tool.result', payload: { output: 'file contents' } }),
    makeEvent(startIndex + 3, { eventId: `noise-fc-${startIndex}`, type: 'file.change', payload: { path: 'a.ts' } }),
    makeEvent(startIndex + 4, { eventId: `noise-ss-${startIndex}`, type: 'session.state', payload: { state: 'running' } }),
    makeEvent(startIndex + 5, { eventId: `noise-mc-${startIndex}`, type: 'memory.context', payload: { items: [] } }),
    makeEvent(startIndex + 6, { eventId: `noise-tp-${startIndex}`, type: 'task.pair', payload: { status: 'working' } }),
    makeEvent(startIndex + 7, { eventId: `noise-auto-${startIndex}`, type: 'assistant.text', payload: { text: 'heartbeat', automation: true } }),
    makeEvent(startIndex + 8, { eventId: `noise-empty-${startIndex}`, type: 'assistant.text', payload: { text: '   ' } }),
    makeEvent(startIndex + 9, { eventId: `noise-marker-${startIndex}`, type: 'assistant.text', payload: { text: '<!-- IMCODES_TASK STARTED tsk_1 -->' } }),
  ];
}

describe('ChatView — mobile scroll stability & finalized-text unread count', () => {
  const origRO = globalThis.ResizeObserver;
  const origIO = globalThis.IntersectionObserver;
  const origRAF = globalThis.requestAnimationFrame;
  const origCAF = globalThis.cancelAnimationFrame;

  beforeEach(() => {
    mockShowToolCalls = true;
    globalThis.ResizeObserver = FakeResizeObserver as unknown as typeof ResizeObserver;
    globalThis.IntersectionObserver = FakeIntersectionObserver as unknown as typeof IntersectionObserver;
    globalThis.requestAnimationFrame = ((cb: FrameRequestCallback) => setTimeout(() => cb(performance.now()), 0) as unknown as number) as typeof requestAnimationFrame;
    globalThis.cancelAnimationFrame = ((id: number) => clearTimeout(id)) as typeof cancelAnimationFrame;
  });

  afterEach(() => {
    cleanup();
    vi.useRealTimers();
    vi.restoreAllMocks();
    globalThis.ResizeObserver = origRO;
    globalThis.IntersectionObserver = origIO;
    globalThis.requestAnimationFrame = origRAF;
    globalThis.cancelAnimationFrame = origCAF;
  });

  for (const showToolCalls of [true, false]) {
    for (const count of [12, 40]) {
      it(`counts only finalized non-empty assistant.text replies (showToolCalls=${showToolCalls}, items=${count})`, async () => {
        mockShowToolCalls = showToolCalls;
        const base = makeHistory(count);
        const view = render(
          <ChatView
            events={base}
            loading={false}
            sessionId={`deck_unread_${showToolCalls}_${count}`}
            visible={true}
          />,
        );
        const scrollEl = view.container.querySelector('.chat-view') as HTMLElement;
        const geom = { scrollTop: 3200, scrollHeight: 3800, clientHeight: 600 };
        installScrollGeometry(scrollEl, geom);

        // Enter reader mode by scrolling up.
        fireEvent.wheel(scrollEl, { deltaY: -120 });
        geom.scrollTop = 1200;
        fireEvent.scroll(scrollEl);
        await act(async () => { await Promise.resolve(); });
        expect(view.container.querySelector('.chat-scroll-btn')).not.toBeNull();
        expect(readUnreadCount(view.container)).toBe(0);

        // Noise events + 10 streaming chunks for the same eventId must keep badge at 0.
        const noise = mixedNoiseEvents(count);
        let streamChunks = [...base, ...noise];
        for (let c = 1; c <= 10; c += 1) {
          streamChunks = [
            ...base,
            ...noise,
            makeEvent(count + 20, {
              eventId: 'a-stream-1',
              type: 'assistant.text',
              ts: 10_000 + c,
              payload: { text: `Streaming chunk ${c}`, streaming: true },
            }),
          ];
          view.rerender(
            <ChatView
              events={streamChunks}
              loading={false}
              sessionId={`deck_unread_${showToolCalls}_${count}`}
              visible={true}
            />,
          );
          expect(readUnreadCount(view.container)).toBe(0);
        }

        // Pending update stays 0.
        view.rerender(
          <ChatView
            events={[
              ...base,
              ...noise,
              makeEvent(count + 20, {
                eventId: 'a-stream-1',
                type: 'assistant.text',
                ts: 11_000,
                payload: { text: 'Almost done', pending: true },
              }),
            ]}
            loading={false}
            sessionId={`deck_unread_${showToolCalls}_${count}`}
            visible={true}
          />,
        );
        expect(readUnreadCount(view.container)).toBe(0);

        // Finalizing a-stream-1 increments by exactly +1.
        const withFinal1 = [
          ...base,
          ...noise,
          makeEvent(count + 20, {
            eventId: 'a-stream-1',
            type: 'assistant.text',
            ts: 12_000,
            payload: { text: 'Final reply one', streaming: false },
          }),
        ];
        view.rerender(
          <ChatView
            events={withFinal1}
            loading={false}
            sessionId={`deck_unread_${showToolCalls}_${count}`}
            visible={true}
          />,
        );
        expect(readUnreadCount(view.container)).toBe(1);

        // In-place re-render of the same eventId must NOT double-count.
        view.rerender(
          <ChatView
            events={[
              ...withFinal1.slice(0, -1),
              makeEvent(count + 20, {
                eventId: 'a-stream-1',
                type: 'assistant.text',
                ts: 12_500,
                payload: { text: 'Final reply one edited', streaming: false },
              }),
            ]}
            loading={false}
            sessionId={`deck_unread_${showToolCalls}_${count}`}
            visible={true}
          />,
        );
        expect(readUnreadCount(view.container)).toBe(1);

        // Second finalized reply increments to 2; noise afterward stays 2.
        view.rerender(
          <ChatView
            events={[
              ...withFinal1,
              ...mixedNoiseEvents(count + 40),
              makeEvent(count + 60, {
                eventId: 'a-final-2',
                type: 'assistant.text',
                ts: 13_000,
                payload: { text: 'Final reply two', streaming: false },
              }),
            ]}
            loading={false}
            sessionId={`deck_unread_${showToolCalls}_${count}`}
            visible={true}
          />,
        );
        expect(readUnreadCount(view.container)).toBe(2);
      });
    }
  }

  it('preserves follower pin and reader anchor across preserveScrollOnReveal hide/reveal with mixed hidden events', async () => {
    const base = makeHistory(40);

    // A) Follower stays pinned at bottom with 0 unread after display:none collapses DOM geometry.
    const followView = render(
      <ChatView
        events={base}
        loading={false}
        sessionId="deck_tab_follow"
        visible={true}
        preserveScrollOnReveal={true}
      />,
    );
    const followEl = followView.container.querySelector('.chat-view') as HTMLElement;
    const followGeom = { scrollTop: 3200, scrollHeight: 3800, clientHeight: 600 };
    installScrollGeometry(followEl, followGeom);
    fireEvent.scroll(followEl);

    followView.rerender(
      <ChatView
        events={base}
        loading={false}
        sessionId="deck_tab_follow"
        visible={false}
        preserveScrollOnReveal={true}
      />,
    );
    followGeom.clientHeight = 0;
    followGeom.scrollHeight = 0;
    followGeom.scrollTop = 0;
    const withHiddenMixed = [
      ...base,
      ...mixedNoiseEvents(40),
      makeEvent(60, { eventId: 'hidden-final-1', type: 'assistant.text', payload: { text: 'Done while hidden', streaming: false } }),
    ];
    followView.rerender(
      <ChatView
        events={withHiddenMixed}
        loading={false}
        sessionId="deck_tab_follow"
        visible={false}
        preserveScrollOnReveal={true}
      />,
    );
    followGeom.clientHeight = 600;
    followGeom.scrollHeight = 4000;
    followGeom.scrollTop = 0;
    followView.rerender(
      <ChatView
        events={withHiddenMixed}
        loading={false}
        sessionId="deck_tab_follow"
        visible={true}
        preserveScrollOnReveal={true}
      />,
    );
    expect(followGeom.scrollTop).toBe(3400);
    expect(followView.container.querySelector('.chat-scroll-btn')).toBeNull();
    followView.unmount();

    // B) Reader stays anchored at saved scrollTop and badge counts ONLY finalized text arriving while hidden.
    const readerView = render(
      <ChatView
        events={base}
        loading={false}
        sessionId="deck_tab_reader"
        visible={true}
        preserveScrollOnReveal={true}
      />,
    );
    const readerEl = readerView.container.querySelector('.chat-view') as HTMLElement;
    const readerGeom = { scrollTop: 3200, scrollHeight: 3800, clientHeight: 600 };
    installScrollGeometry(readerEl, readerGeom);
    fireEvent.wheel(readerEl, { deltaY: -120 });
    readerGeom.scrollTop = 1450;
    fireEvent.scroll(readerEl);
    await act(async () => { await Promise.resolve(); });

    readerView.rerender(
      <ChatView
        events={base}
        loading={false}
        sessionId="deck_tab_reader"
        visible={false}
        preserveScrollOnReveal={true}
      />,
    );
    readerGeom.clientHeight = 0;
    readerGeom.scrollHeight = 0;
    readerGeom.scrollTop = 0;
    readerView.rerender(
      <ChatView
        events={withHiddenMixed}
        loading={false}
        sessionId="deck_tab_reader"
        visible={false}
        preserveScrollOnReveal={true}
      />,
    );
    readerGeom.clientHeight = 600;
    readerGeom.scrollHeight = 4000;
    readerGeom.scrollTop = 0;
    readerView.rerender(
      <ChatView
        events={withHiddenMixed}
        loading={false}
        sessionId="deck_tab_reader"
        visible={true}
        preserveScrollOnReveal={true}
      />,
    );
    expect(readerGeom.scrollTop).toBe(1450);
    expect(readUnreadCount(readerView.container)).toBe(1);
  });

  it('clears stuck touch/momentum refs on rapid hide (<160ms) and long-press cancelEvent', async () => {
    vi.useFakeTimers();
    const base = makeHistory(40);
    const view = render(
      <ChatView
        events={base}
        loading={false}
        sessionId="deck_longpress_hide"
        visible={true}
        preserveScrollOnReveal={true}
      />,
    );
    const scrollEl = view.container.querySelector('.chat-view') as HTMLElement;
    const geom = { scrollTop: 3200, scrollHeight: 3800, clientHeight: 600 };
    installScrollGeometry(scrollEl, geom);
    fireEvent.scroll(scrollEl);

    // 1) Long-press opens context menu and eats touchend in capture phase.
    //    Afterward, a zero-gesture top reset must still pin back (not trapped by momentum).
    fireEvent.touchStart(scrollEl, { touches: [{ clientX: 180, clientY: 300 }] });
    await act(async () => { vi.advanceTimersByTime(600); });
    fireEvent.touchEnd(scrollEl, { touches: [], changedTouches: [{ clientX: 180, clientY: 300 }] });
    geom.scrollTop = 0;
    fireEvent.scroll(scrollEl);
    expect(geom.scrollTop).toBe(3200);

    // 2) Rapid hide within <160ms after touch drag must clear lingering momentum on reveal.
    fireEvent.touchStart(scrollEl, { touches: [{ clientX: 180, clientY: 300 }] });
    fireEvent.touchMove(scrollEl, { touches: [{ clientX: 180, clientY: 260 }] });
    fireEvent.touchEnd(scrollEl, { touches: [], changedTouches: [{ clientX: 180, clientY: 260 }] });
    await act(async () => { vi.advanceTimersByTime(40); });
    view.rerender(
      <ChatView
        events={base}
        loading={false}
        sessionId="deck_longpress_hide"
        visible={false}
        preserveScrollOnReveal={true}
      />,
    );
    geom.scrollTop = 0;
    view.rerender(
      <ChatView
        events={base}
        loading={false}
        sessionId="deck_longpress_hide"
        visible={true}
        preserveScrollOnReveal={true}
      />,
    );
    expect(geom.scrollTop).toBe(3200);
  });

  it('flushes any negative biasRef back to 0 on idle reconcile with one compensated scrollTop write', async () => {
    vi.useFakeTimers();
    const geom = { scrollTop: 120, scrollHeight: 4000, clientHeight: 600 };
    const root = document.createElement('div');
    document.body.appendChild(root);
    const writes: number[] = [];
    installScrollGeometry(root, geom, (v) => writes.push(v));

    const items = Array.from({ length: 60 }, (_, idx) => ({
      type: 'message' as const,
      key: `k-${idx}`,
      event: makeEvent(idx),
    }));
    const absorbTopShiftRef = { current: null as ((delta: number) => number) | null };
    const origRect = HTMLElement.prototype.getBoundingClientRect;
    vi.spyOn(HTMLElement.prototype, 'getBoundingClientRect').mockImplementation(function (this: HTMLElement) {
      if (this === root) {
        return { top: 0, bottom: geom.clientHeight, left: 0, right: 390, width: 390, height: geom.clientHeight, x: 0, y: 0, toJSON: () => ({}) } as DOMRect;
      }
      if (this.hasAttribute('data-virtual-key')) {
        const key = this.getAttribute('data-virtual-key') || 'k-0';
        const idx = Number(key.replace('k-', '')) || 0;
        const top = readTopOffset(root).total + idx * 120 - geom.scrollTop;
        return { top, bottom: top + 120, left: 0, right: 390, width: 390, height: 120, x: 0, y: top, toJSON: () => ({}) } as DOMRect;
      }
      return origRect.call(this);
    });

    render(
      <__VirtualizedViewItemsForTests
        items={items as never}
        enabled={true}
        scrollRef={{ current: root }}
        isFollowing={() => false}
        canPassivePin={() => false}
        absorbTopShiftRef={absorbTopShiftRef}
        resetKey="deck_neg_bias_flush"
        renderItem={(item) => <div data-test-key={item.key}>{item.key}</div>}
      />,
      { container: root },
    );
    await act(async () => { await Promise.resolve(); });
    geom.scrollTop = 120;
    fireEvent.scroll(root);
    await act(async () => { vi.advanceTimersByTime(220); });

    writes.length = 0;
    // Inject deep negative bias simulating tall unmeasured rows mounted above reader.
    act(() => { absorbTopShiftRef.current?.(900); });
    expect(readTopOffset(root).total).toBeLessThan(0);

    // Wait past idle reconcile (160ms): bias must flush back to 0 with one compensated scrollTop write.
    await act(async () => { vi.advanceTimersByTime(250); });
    expect(readTopOffset(root).marginTop).toBe(0);
    expect(writes.length).toBe(1);
    expect(writes[0]).toBeGreaterThan(120);
    root.remove();
  });

  it('does not count prepended older history as unread and counts simultaneous tail arrivals or streaming completions', async () => {
    // 1) Exact counterexample: prepend 20 older rows (10 finalized assistant replies)
    //    while `loadingOlder=true`, then finish loading and append 1 new reply.
    const full = makeHistory(60);
    const tail40 = full.slice(20);
    const onLoadOlder = vi.fn();
    const view = render(
      <ChatView
        events={tail40}
        loading={false}
        loadingOlder={false}
        hasOlderHistory={true}
        onLoadOlder={onLoadOlder}
        sessionId="deck_prepend_unread_exact"
        visible={true}
      />,
    );
    const scrollEl = view.container.querySelector('.chat-view') as HTMLElement;
    const geom = { scrollTop: 3200, scrollHeight: 3800, clientHeight: 600 };
    installScrollGeometry(scrollEl, geom);

    fireEvent.wheel(scrollEl, { deltaY: -120 });
    geom.scrollTop = 1200;
    fireEvent.scroll(scrollEl);
    await act(async () => { await Promise.resolve(); });
    geom.scrollTop = 40;
    fireEvent.scroll(scrollEl);
    expect(onLoadOlder).toHaveBeenCalledTimes(1);

    // Prepend returns the full 60 rows while `loadingOlder` is still true.
    view.rerender(
      <ChatView
        events={full}
        loading={false}
        loadingOlder={true}
        hasOlderHistory={false}
        onLoadOlder={onLoadOlder}
        sessionId="deck_prepend_unread_exact"
        visible={true}
      />,
    );
    expect(readUnreadCount(view.container)).toBe(0);

    // Loading completes; still zero unread.
    view.rerender(
      <ChatView
        events={full}
        loading={false}
        loadingOlder={false}
        hasOlderHistory={false}
        onLoadOlder={onLoadOlder}
        sessionId="deck_prepend_unread_exact"
        visible={true}
      />,
    );
    expect(readUnreadCount(view.container)).toBe(0);

    // First new finalized reply after prepend must show 1, never 11.
    view.rerender(
      <ChatView
        events={[...full, makeEvent(61, { eventId: 'new-after-prepend', type: 'assistant.text', payload: { text: 'New reply 61', streaming: false } })]}
        loading={false}
        loadingOlder={false}
        hasOlderHistory={false}
        onLoadOlder={onLoadOlder}
        sessionId="deck_prepend_unread_exact"
        visible={true}
      />,
    );
    expect(readUnreadCount(view.container)).toBe(1);
    view.unmount();

    // 2) Same render batch: prepend 20 older rows (10 finalized replies) while
    //    `evt-59` finishes streaming AND `evt-61` arrives new, with `loadingOlder=true`.
    const withStreamingTail = [
      ...tail40.slice(0, -1),
      makeEvent(59, { eventId: 'evt-59', type: 'assistant.text', payload: { text: 'streaming...', streaming: true } }),
    ];
    const batchView = render(
      <ChatView
        events={withStreamingTail}
        loading={false}
        loadingOlder={false}
        hasOlderHistory={true}
        onLoadOlder={onLoadOlder}
        sessionId="deck_prepend_unread_batch"
        visible={true}
      />,
    );
    const batchEl = batchView.container.querySelector('.chat-view') as HTMLElement;
    const batchGeom = { scrollTop: 3200, scrollHeight: 3800, clientHeight: 600 };
    installScrollGeometry(batchEl, batchGeom);
    fireEvent.wheel(batchEl, { deltaY: -120 });
    batchGeom.scrollTop = 1200;
    fireEvent.scroll(batchEl);
    await act(async () => { await Promise.resolve(); });
    batchGeom.scrollTop = 40;
    fireEvent.scroll(batchEl);

    const sameBatch = [
      ...full.slice(0, 59),
      makeEvent(59, { eventId: 'evt-59', type: 'assistant.text', payload: { text: 'finished in batch', streaming: false } }),
      makeEvent(61, { eventId: 'evt-61', type: 'assistant.text', payload: { text: 'new in batch', streaming: false } }),
    ];
    batchView.rerender(
      <ChatView
        events={sameBatch}
        loading={false}
        loadingOlder={true}
        hasOlderHistory={false}
        onLoadOlder={onLoadOlder}
        sessionId="deck_prepend_unread_batch"
        visible={true}
      />,
    );
    expect(readUnreadCount(batchView.container)).toBe(2);

    batchView.rerender(
      <ChatView
        events={sameBatch}
        loading={false}
        loadingOlder={false}
        hasOlderHistory={false}
        onLoadOlder={onLoadOlder}
        sessionId="deck_prepend_unread_batch"
        visible={true}
      />,
    );
    expect(readUnreadCount(batchView.container)).toBe(2);
  });

  it('blocks onLoadOlder at scrollTop=0 under deep negative bias (<= -5000px), flushes once with 0px visual jump, and loads at true top', async () => {
    vi.useFakeTimers();
    // 55 items stays within the default 60-item render cap so `hiddenRenderedItemCount === 0`
    // and top-approach checks hit `onLoadOlder` directly (while still virtualized, > 24 items).
    const base = makeHistory(55);
    const onLoadOlder = vi.fn();
    const writes: number[] = [];
    const geom = { scrollTop: 4900, scrollHeight: 5500, clientHeight: 600 };

    // Keep ResizeObserver callbacks accessible so we can trigger real height growth above the reader.
    const observers = new Map<ResizeObserverCallback, Set<Element>>();
    globalThis.ResizeObserver = class {
      constructor(private readonly cb: ResizeObserverCallback) { observers.set(cb, new Set()); }
      observe(el: Element): void { observers.get(this.cb)?.add(el); }
      unobserve(el: Element): void { observers.get(this.cb)?.delete(el); }
      disconnect(): void { observers.delete(this.cb); }
    } as unknown as typeof ResizeObserver;
    const origRect = HTMLElement.prototype.getBoundingClientRect;

    const view = render(
      <ChatView
        events={base}
        loading={false}
        hasOlderHistory={true}
        onLoadOlder={onLoadOlder}
        sessionId="deck_load_older_deep_bias"
        visible={true}
      />,
    );
    const scrollEl = view.container.querySelector('.chat-view') as HTMLElement;
    installScrollGeometry(scrollEl, geom, (v) => writes.push(v));

    let tallAbove = false;
    vi.spyOn(HTMLElement.prototype, 'getBoundingClientRect').mockImplementation(function (this: HTMLElement) {
      if (this === scrollEl) {
        return { top: 0, bottom: geom.clientHeight, left: 0, right: 390, width: 390, height: geom.clientHeight, x: 0, y: 0, toJSON: () => ({}) } as DOMRect;
      }
      const virtualNode = this.hasAttribute('data-virtual-key')
        ? this
        : (this.hasAttribute('data-event-id') ? this.closest('[data-virtual-key]') : null);
      if (virtualNode) {
        const key = virtualNode.getAttribute('data-virtual-key') || '';
        const idx = Number(key.match(/(\d+)$/)?.[1] ?? 0);
        const firstNode = scrollEl.querySelector('[data-virtual-key]');
        const firstIdx = firstNode ? (Number((firstNode.getAttribute('data-virtual-key') || '').match(/(\d+)$/)?.[1] ?? 0)) : 0;
        const h = tallAbove && idx < 54 ? 900 : 100;
        let offsetAbove = 0;
        for (let j = firstIdx; j < idx; j += 1) {
          offsetAbove += tallAbove && j < 54 ? 900 : 100;
        }
        const top = readTopOffset(scrollEl).total + offsetAbove - geom.scrollTop;
        return { top, bottom: top + h, left: 0, right: 390, width: 390, height: h, x: 0, y: top, toJSON: () => ({}) } as DOMRect;
      }
      return origRect.call(this);
    });

    // Install scroll geometry and notify ResizeObserver while still following so bottom
    // projection + measurement runs cleanly before entering reader mode.
    await act(async () => { await Promise.resolve(); });
    act(() => {
      for (const [cb, set] of [...observers.entries()]) {
        if (set.has(scrollEl)) cb([{ target: scrollEl }] as unknown as ResizeObserverEntry[], {} as ResizeObserver);
      }
    });
    geom.scrollTop = 4900;
    fireEvent.scroll(scrollEl);
    await act(async () => { vi.advanceTimersByTime(220); });
    // Now disengage follow and scroll up to mid-list (`geom.scrollTop = 3600`), unmounting evt-0.
    fireEvent.wheel(scrollEl, { deltaY: -120 });
    geom.scrollTop = 3600;
    fireEvent.scroll(scrollEl);
    await act(async () => { vi.advanceTimersByTime(220); });
    expect(Boolean(scrollEl.querySelector('[data-virtual-spacer="true"]'))).toBe(true);
    expect(scrollEl.querySelector('[data-event-id="evt-0"]')).toBeNull();

    // Grow upper mounted rows to 900px and fire ResizeObserver while touching/moving to scrollTop=0
    // so VirtualizedViewItems absorbs the shift into deep negative bias (`marginTop < 0`).
    fireEvent.touchStart(scrollEl, { touches: [{ clientX: 195, clientY: 200 }] });
    fireEvent.touchMove(scrollEl, { touches: [{ clientX: 195, clientY: 320 }] });
    tallAbove = true;
    // Grow mock scrollHeight alongside the 900px upper rows just as real browser layout does.
    geom.scrollHeight = 5500 + 15 * 800;
    const sampleMounted = Array.from(scrollEl.querySelectorAll<HTMLElement>('[data-virtual-key]'));
    act(() => {
      for (const [cb, set] of [...observers.entries()]) {
        const entries = sampleMounted.filter((n) => set.has(n)).map((target) => ({ target })) as unknown as ResizeObserverEntry[];
        if (entries.length > 0) cb(entries, {} as ResizeObserver);
      }
    });
    // Wait a tick for the commit with absorbed negative bias, then drop raw scrollTop=0 while touching.
    await act(async () => { await Promise.resolve(); });
    geom.scrollTop = 0;
    fireEvent.scroll(scrollEl);
    fireEvent.touchEnd(scrollEl, { touches: [], changedTouches: [{ clientX: 195, clientY: 320 }] });

    const preIdleTop = readTopOffset(scrollEl);
    // Grow assertions unconditionally: negative bias MUST be exercised on real ChatView
    // when unmounted rows remain above (`evt-0` absent) and raw scrollTop=0 MUST NOT call onLoadOlder.
    expect(scrollEl.querySelector('[data-event-id="evt-0"]')).toBeNull();
    expect(preIdleTop.marginTop).toBeLessThan(0);
    expect(onLoadOlder).not.toHaveBeenCalled();

    // Settle idle reconcile (two ticks if measurement pass re-absorbs residual bias while
    // updating heights), confirm marginTop flushed to 0, then reset frontier (> 400px)
    // and approach true top (500 -> 120 -> 40) to prove onLoadOlder DOES fire cleanly.
    await act(async () => { vi.advanceTimersByTime(260); });
    await act(async () => { vi.advanceTimersByTime(260); });
    expect(readTopOffset(scrollEl).marginTop).toBe(0);
    onLoadOlder.mockClear();
    geom.scrollTop = 500;
    fireEvent.scroll(scrollEl);
    await act(async () => { vi.advanceTimersByTime(500); });
    geom.scrollTop = 120;
    fireEvent.scroll(scrollEl);
    geom.scrollTop = 40;
    fireEvent.scroll(scrollEl);
    expect(onLoadOlder).toHaveBeenCalledTimes(1);
    view.unmount();

    // Deterministic single-write compensation + load-older logical-distance counterexample
    // driving real VirtualizedViewItems with bias <= -5000px and raw scrollTop = 0 (`atTop === false`).
    const root = document.createElement('div');
    document.body.appendChild(root);
    const vGeom = { scrollTop: 3200, scrollHeight: 80 * 100, clientHeight: 600 };
    const vWrites: number[] = [];
    installScrollGeometry(root, vGeom, (v) => vWrites.push(v));

    const items = Array.from({ length: 80 }, (_, idx) => ({
      type: 'message' as const,
      key: `k-${idx}`,
      event: makeEvent(idx),
    }));
    const absorbTopShiftRef = { current: null as ((delta: number) => number) | null };
    const getScrollMetricsRef = { current: null as (() => { bias: number; atTop: boolean }) | null };
    vi.spyOn(HTMLElement.prototype, 'getBoundingClientRect').mockImplementation(function (this: HTMLElement) {
      if (this === root) {
        return { top: 0, bottom: vGeom.clientHeight, left: 0, right: 390, width: 390, height: vGeom.clientHeight, x: 0, y: 0, toJSON: () => ({}) } as DOMRect;
      }
      if (this.hasAttribute('data-virtual-key')) {
        const key = this.getAttribute('data-virtual-key') || 'k-0';
        const idx = Number(key.replace('k-', '')) || 0;
        const firstNode = root.querySelector('[data-virtual-key]');
        const firstIdx = firstNode ? (Number((firstNode.getAttribute('data-virtual-key') || 'k-0').replace('k-', '')) || 0) : 0;
        const top = readTopOffset(root).total + (idx - firstIdx) * 100 - vGeom.scrollTop;
        return { top, bottom: top + 100, left: 0, right: 390, width: 390, height: 100, x: 0, y: top, toJSON: () => ({}) } as DOMRect;
      }
      return origRect.call(this);
    });

    render(
      <__VirtualizedViewItemsForTests
        items={items as never}
        enabled={true}
        scrollRef={{ current: root }}
        isFollowing={() => false}
        canPassivePin={() => false}
        absorbTopShiftRef={absorbTopShiftRef}
        getScrollMetricsRef={getScrollMetricsRef}
        resetKey="deck_deep_bias_exact"
        renderItem={(item) => <div data-test-key={item.key}>{item.key}</div>}
      />,
      { container: root },
    );
    await act(async () => { await Promise.resolve(); });
    vGeom.scrollTop = 3200;
    fireEvent.scroll(root);
    await act(async () => { vi.advanceTimersByTime(220); });

    // Confirm unmounted rows remain above viewport (`atTop === false`).
    expect(getScrollMetricsRef.current?.().atTop).toBe(false);

    // Simulate tall unmeasured rows mounted above reader during an upward touch gesture:
    // keep `vGeom.scrollTop = 5500` (`atTop === false`), hold touch, absorb +5500px top shift
    // (driving `bias` to `-5500px`), and drop raw `scrollTop` to `0` while logical position stays 5500.
    vGeom.scrollTop = 5500;
    fireEvent.scroll(root);
    await act(async () => { vi.advanceTimersByTime(220); });
    expect(getScrollMetricsRef.current?.().atTop).toBe(false);

    fireEvent.touchStart(root, { touches: [{ clientX: 195, clientY: 200 }] });
    vWrites.length = 0;
    act(() => { absorbTopShiftRef.current?.(5500); });
    vGeom.scrollTop = 0;
    fireEvent.scroll(root);
    await act(async () => { await Promise.resolve(); });
    fireEvent.touchEnd(root, { touches: [], changedTouches: [{ clientX: 195, clientY: 320 }] });
    const metricsPreIdle = getScrollMetricsRef.current?.()!;
    expect(metricsPreIdle.atTop).toBe(false);
    expect(metricsPreIdle.bias).toBeLessThanOrEqual(-5000);

    // Raw scrollTop is 0 (< 320), but logical distance is >= 5000 so load-older MUST stay blocked.
    const { resolveLoadOlderTopDistance } = await import('../../src/chat-scroll-anchoring.js');
    expect(resolveLoadOlderTopDistance(vGeom.scrollTop, metricsPreIdle)).toBeGreaterThanOrEqual(5000);
    expect(resolveLoadOlderTopDistance(vGeom.scrollTop, { ...metricsPreIdle, atTop: true })).toBe(0);

    // Capture visible anchor BEFORE idle reconcile runs.
    const rootTopBefore = root.getBoundingClientRect().top;
    const preRows = Array.from(root.querySelectorAll<HTMLElement>('[data-virtual-key]'));
    const preAnchor = preRows.find((n) => n.getBoundingClientRect().bottom - rootTopBefore > 10)!;
    expect(preAnchor).toBeDefined();
    const anchorKey = preAnchor.getAttribute('data-virtual-key')!;
    const beforeTop = preAnchor.getBoundingClientRect().top - rootTopBefore;
    const expectedWrite = -metricsPreIdle.bias;

    // Advance past idle reconcile (160ms): bias must flush back to 0 with EXACTLY ONE
    // compensated scrollTop write equal to `-prevBias`, keeping the same anchor at 0px drift.
    await act(async () => { vi.advanceTimersByTime(260); });
    expect(vWrites.length).toBe(1);
    expect(Math.abs(vWrites[0]! - expectedWrite)).toBeLessThanOrEqual(1);
    expect(readTopOffset(root).marginTop).toBe(0);
    expect(getScrollMetricsRef.current?.().bias).toBe(0);

    const postAnchor = root.querySelector(`[data-virtual-key="${anchorKey}"]`) as HTMLElement | null;
    expect(postAnchor).not.toBeNull();
    const afterTop = postAnchor!.getBoundingClientRect().top - rootTopBefore;
    expect(Math.abs(afterTop - beforeTop)).toBeLessThanOrEqual(1);
    root.remove();
  });
});
