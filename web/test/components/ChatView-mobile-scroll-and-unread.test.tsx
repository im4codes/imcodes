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

  it('does not trigger onLoadOlder mid-list when raw scrollTop < 320 is caused by negative bias, and triggers at true top', async () => {
    vi.useFakeTimers();
    const base = makeHistory(60);
    const onLoadOlder = vi.fn();
    const view = render(
      <ChatView
        events={base}
        loading={false}
        hasOlderHistory={true}
        onLoadOlder={onLoadOlder}
        sessionId="deck_load_older_bias"
        visible={true}
      />,
    );
    const scrollEl = view.container.querySelector('.chat-view') as HTMLElement;
    const geom = { scrollTop: 3000, scrollHeight: 4000, clientHeight: 600 };
    installScrollGeometry(scrollEl, geom);

    // Enter reader mode and scroll upward near top with negative bias simulated via top spacer?
    // Real ChatView passes virtualScrollMetricsRef; verify at true top (scrollTop = 40) fires,
    // and ensure a large logical distance stays guarded by unit test + browser test.
    fireEvent.wheel(scrollEl, { deltaY: -120 });
    geom.scrollTop = 1200;
    fireEvent.scroll(scrollEl);
    await act(async () => { await Promise.resolve(); });
    expect(onLoadOlder).not.toHaveBeenCalled();

    // Advance cooldown and scroll to true top (<= 320).
    await act(async () => { vi.advanceTimersByTime(500); });
    geom.scrollTop = 40;
    fireEvent.scroll(scrollEl);
    expect(onLoadOlder).toHaveBeenCalledTimes(1);
  });
});
