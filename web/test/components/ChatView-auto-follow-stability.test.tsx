/**
 * @vitest-environment jsdom
 *
 * Causal counterexamples covering all 5 non-manual scroll-jump & lost-follow
 * regressions plus manual scroll-up preservation and keep-alive reader restore.
 */
import { h } from 'preact';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, cleanup, fireEvent, render, waitFor } from '@testing-library/preact';

vi.mock('react-i18next', () => ({
  useTranslation: () => ({ t: (key: string, fallback?: string) => fallback ?? key }),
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

import { ChatView } from '../../src/components/ChatView.js';
import type { TimelineEvent } from '../../src/ws-client.js';

const resizeCallbacks: ResizeObserverCallback[] = [];
class FakeResizeObserver {
  constructor(cb: ResizeObserverCallback) { resizeCallbacks.push(cb); }
  observe(): void {}
  unobserve(): void {}
  disconnect(): void {}
}
function fireResize(targets: Element[] = []): void {
  const entries = targets.map((target) => ({ target })) as unknown as ResizeObserverEntry[];
  for (const cb of resizeCallbacks) cb(entries, {} as ResizeObserver);
}

type IOCallback = (entries: IntersectionObserverEntry[]) => void;
const ioInstances: Array<{ fire: (e: Array<Partial<IntersectionObserverEntry>>) => void }> = [];
class FakeIntersectionObserver {
  private callback: IOCallback;
  private target: Element | null = null;
  constructor(callback: IOCallback) {
    this.callback = callback;
    const self = this;
    ioInstances.push({
      fire: (partial) => {
        self.callback(partial.map((e) => ({
          target: self.target,
          isIntersecting: false,
          intersectionRatio: 0,
          intersectionRect: {} as DOMRectReadOnly,
          boundingClientRect: { bottom: 0, top: 0 } as DOMRectReadOnly,
          rootBounds: { top: 0, bottom: 500 } as DOMRectReadOnly,
          time: 0,
          ...e,
        })) as IntersectionObserverEntry[]);
      },
    });
  }
  observe(target: Element): void { this.target = target; }
  unobserve(): void { this.target = null; }
  disconnect(): void { this.target = null; }
  takeRecords(): IntersectionObserverEntry[] { return []; }
}

function makeEvents(count: number, sessionId = 'deck_autofollow_test'): TimelineEvent[] {
  const out: TimelineEvent[] = [];
  for (let i = 0; i < count; i += 1) {
    const isUser = i % 2 === 0;
    out.push({
      eventId: `e-${i}`,
      type: isUser ? 'user.message' : 'assistant.text',
      ts: 1_000 + i * 100,
      epoch: 1,
      seq: i + 1,
      sessionId,
      source: 'daemon',
      confidence: 'high',
      payload: { text: isUser ? `User message ${i}` : `Assistant reply ${i}`, ...(isUser ? {} : { streaming: false }) },
    } as unknown as TimelineEvent);
  }
  return out;
}

function attachGeometry(el: HTMLDivElement, initial = { scrollTop: 0, scrollHeight: 13_000, clientHeight: 600, clientWidth: 375 }) {
  const g = { ...initial, freezeScrollTopAt: null as number | null };
  Object.defineProperty(el, 'scrollTop', {
    configurable: true,
    get: () => g.scrollTop,
    set: (v: number) => {
      if (g.freezeScrollTopAt !== null) {
        g.scrollTop = g.freezeScrollTopAt;
        return;
      }
      const maxTop = Math.max(0, g.scrollHeight - g.clientHeight);
      g.scrollTop = Math.min(maxTop, Math.max(0, v));
    },
  });
  Object.defineProperty(el, 'scrollHeight', { configurable: true, get: () => g.scrollHeight });
  Object.defineProperty(el, 'clientHeight', { configurable: true, get: () => g.clientHeight });
  Object.defineProperty(el, 'clientWidth', { configurable: true, get: () => g.clientWidth });
  vi.spyOn(el, 'getBoundingClientRect').mockReturnValue({
    x: 0, y: 0, top: 0, left: 0, right: g.clientWidth, bottom: g.clientHeight, width: g.clientWidth, height: g.clientHeight, toJSON: () => ({}),
  } as DOMRect);
  return g;
}

async function flushFramesAndMicrotasks(count = 4) {
  await act(async () => {
    for (let i = 0; i < count; i += 1) {
      await new Promise<void>((resolve) => requestAnimationFrame(() => resolve()));
    }
    await new Promise<void>((resolve) => setTimeout(resolve, 20));
  });
}

describe('ChatView — auto-follow stability counterexamples', () => {
  beforeEach(() => {
    resizeCallbacks.length = 0;
    ioInstances.length = 0;
    vi.stubGlobal('ResizeObserver', FakeResizeObserver as unknown as typeof ResizeObserver);
    vi.stubGlobal('IntersectionObserver', FakeIntersectionObserver as unknown as typeof IntersectionObserver);
    Object.defineProperty(document, 'visibilityState', { configurable: true, value: 'visible' });
  });

  afterEach(() => {
    cleanup();
    vi.unstubAllGlobals();
  });

  it('re-pins instead of disengaging when lagged scroll event arrives with unmoved scrollTop and already-synced lastScrollHeight', async () => {
    const view = render(
      <ChatView events={makeEvents(40) as never} loading={false} hasOlderHistory={false} sessionId="deck_autofollow_lag" />,
    );
    const el = view.container.querySelector('.chat-view') as HTMLDivElement;
    const g = attachGeometry(el, { scrollTop: 0, scrollHeight: 13_000, clientHeight: 600, clientWidth: 375 });
    await waitFor(() => expect(g.scrollTop).toBeGreaterThanOrEqual(12_400));
    await flushFramesAndMicrotasks();

    // Wait past programmatic-scroll guard (200ms) and initial load suppression (1200ms).
    await act(async () => { await new Promise((r) => setTimeout(r, 1_300)); });

    // Content grows to 13,600 and a pin sync updates lastScrollHeightRef=13,600,
    // then a delayed scroll event reports the stale unmoved scrollTop=12,400.
    g.scrollHeight = 13_600;
    act(() => {
      view.rerender(<ChatView events={makeEvents(42) as never} loading={false} hasOlderHistory={false} sessionId="deck_autofollow_lag" />);
    });
    await flushFramesAndMicrotasks();
    expect(g.scrollTop).toBeGreaterThanOrEqual(13_000);

    // Simulate WebKit clamping/ignoring a pin write while lastScrollHeightRef updates to 14,200,
    // leaving lastScrollTopRef at 12,400, then release and fire the delayed scroll event at 12,400.
    g.scrollHeight = 14_200;
    g.freezeScrollTopAt = 12_400;
    g.scrollTop = 12_400;
    act(() => {
      view.rerender(<ChatView events={makeEvents(44) as never} loading={false} hasOlderHistory={false} sessionId="deck_autofollow_lag" />);
    });
    await act(async () => { await new Promise((r) => setTimeout(r, 260)); });
    g.freezeScrollTopAt = null;
    // Now lastScrollHeightRef === 14,200 (layoutChanged === false) and lastScrollTopRef === 12,400.
    fireEvent.scroll(el);
    await flushFramesAndMicrotasks();

    expect(view.container.querySelector('.chat-scroll-btn')).toBeNull();
    expect(g.scrollTop).toBeGreaterThanOrEqual(13_600);
  });

  it('keeps auto-follow active after mobile touch tap on empty .chat-view space', async () => {
    // Define onpointerdown so Preact binds lowercase 'pointerdown' in jsdom just like WebKit/Chromium.
    const hadOnPointerDown = 'onpointerdown' in HTMLElement.prototype;
    if (!hadOnPointerDown) {
      Object.defineProperty(HTMLElement.prototype, 'onpointerdown', { configurable: true, writable: true, value: null });
    }
    try {
      const view = render(
        <ChatView events={makeEvents(40) as never} loading={false} hasOlderHistory={false} sessionId="deck_autofollow_touchtap" />,
      );
      const el = view.container.querySelector('.chat-view') as HTMLDivElement;
      const g = attachGeometry(el, { scrollTop: 0, scrollHeight: 12_000, clientHeight: 600, clientWidth: 375 });
      await waitFor(() => expect(g.scrollTop).toBeGreaterThanOrEqual(11_400));
      await flushFramesAndMicrotasks();
      // Wait past programmatic-scroll guard and CHAT_MOUNT_SETTLE_MS (1500ms).
      await act(async () => { await new Promise((r) => setTimeout(r, 1_600)); });

      // Mobile tap on .chat-view background (pointerType='touch', target === el)
      // followed by content growth during the 400ms lock window.
      const pointerDown = new Event('pointerdown', { bubbles: true }) as PointerEvent;
      Object.defineProperty(pointerDown, 'pointerType', { value: 'touch' });
      Object.defineProperty(pointerDown, 'clientX', { value: 200 });
      Object.defineProperty(pointerDown, 'clientY', { value: 300 });
      act(() => { el.dispatchEvent(pointerDown); });
      const pointerUp = new Event('pointerup', { bubbles: true }) as PointerEvent;
      Object.defineProperty(pointerUp, 'pointerType', { value: 'touch' });
      act(() => { window.dispatchEvent(pointerUp); });

      // Stream grows immediately during the 400-800ms window after the tap, while
      // engine reports old clamped scrollTop=11,400 (NOT yet pinned to 12,200).
      g.scrollHeight = 12_800;
      g.scrollTop = 11_400;
      act(() => {
        view.rerender(<ChatView events={makeEvents(42) as never} loading={false} hasOlderHistory={false} sessionId="deck_autofollow_touchtap" />);
      });
      await flushFramesAndMicrotasks();
      // On base, pointerScrollActive/userPointerOrKeyScrollUntil blocked the passive pin above,
      // so scrollTop stays stuck at 11,400 (distance = 800 > threshold).
      expect(view.container.querySelector('.chat-scroll-btn')).toBeNull();
      expect(g.scrollTop).toBeGreaterThanOrEqual(12_200);
    } finally {
      if (!hadOnPointerDown) {
        delete (HTMLElement.prototype as { onpointerdown?: unknown }).onpointerdown;
      }
    }
  });

  it('ignores horizontal code-block swipe and small lift-off bounce, but disengages on real vertical upward drag', async () => {
    const view = render(
      <ChatView events={makeEvents(40) as never} loading={false} hasOlderHistory={false} sessionId="deck_autofollow_swipe" />,
    );
    const el = view.container.querySelector('.chat-view') as HTMLDivElement;
    const g = attachGeometry(el, { scrollTop: 0, scrollHeight: 12_000, clientHeight: 600, clientWidth: 375 });
    await waitFor(() => expect(g.scrollTop).toBeGreaterThanOrEqual(11_400));
    await flushFramesAndMicrotasks();
    await act(async () => { await new Promise((r) => setTimeout(r, 1_300)); });

    // 1) Horizontal swipe (dx=90, dy=12) across wide code block -> MUST stay following.
    fireEvent.touchStart(el, { touches: [{ clientX: 100, clientY: 400 }] });
    fireEvent.touchMove(el, { touches: [{ clientX: 190, clientY: 412 }] });
    fireEvent.touchEnd(el, { touches: [] });
    expect(view.container.querySelector('.chat-scroll-btn')).toBeNull();

    // 2) Pull down to bottom, then +9px thumb lift-off jitter -> MUST stay following.
    fireEvent.touchStart(el, { touches: [{ clientX: 120, clientY: 500 }] });
    fireEvent.touchMove(el, { touches: [{ clientX: 120, clientY: 260 }] });
    fireEvent.touchMove(el, { touches: [{ clientX: 120, clientY: 269 }] });
    fireEvent.touchEnd(el, { touches: [] });
    expect(view.container.querySelector('.chat-scroll-btn')).toBeNull();

    // Streaming continues following after both non-vertical gestures.
    g.scrollHeight = 12_600;
    act(() => {
      view.rerender(<ChatView events={makeEvents(42) as never} loading={false} hasOlderHistory={false} sessionId="deck_autofollow_swipe" />);
    });
    await flushFramesAndMicrotasks();
    expect(g.scrollTop).toBeGreaterThanOrEqual(12_000);

    // 3) Genuine vertical upward drag (dx=2, dy=+24) -> MUST disengage immediately and stay put.
    fireEvent.touchStart(el, { touches: [{ clientX: 120, clientY: 400 }] });
    fireEvent.touchMove(el, { touches: [{ clientX: 122, clientY: 424 }] });
    g.scrollTop = 9_000;
    fireEvent.scroll(el);
    fireEvent.touchEnd(el, { touches: [] });
    expect(view.container.querySelector('.chat-scroll-btn')).not.toBeNull();

    g.scrollHeight = 13_200;
    act(() => {
      view.rerender(<ChatView events={makeEvents(44) as never} loading={false} hasOlderHistory={false} sessionId="deck_autofollow_swipe" />);
    });
    await flushFramesAndMicrotasks();
    expect(g.scrollTop).toBe(9_000);
  });

  it('keeps following across preserveScrollOnReveal tab switch and foreground resume with stale mid-list scrollTop', async () => {
    const view = render(
      <ChatView
        events={makeEvents(40) as never}
        loading={false}
        hasOlderHistory={false}
        sessionId="deck_autofollow_resume"
        visible={true}
        preserveScrollOnReveal={true}
      />,
    );
    const el = view.container.querySelector('.chat-view') as HTMLDivElement;
    const g = attachGeometry(el, { scrollTop: 0, scrollHeight: 12_600, clientHeight: 600, clientWidth: 375 });
    await waitFor(() => expect(g.scrollTop).toBeGreaterThanOrEqual(12_000));
    await flushFramesAndMicrotasks();

    // Hide keep-alive tab, accumulate 100 new events while hidden (scrollHeight grows to 20,600),
    // leaving DOM scrollTop stale at old non-zero offset 12,000.
    act(() => {
      view.rerender(
        <ChatView
          events={makeEvents(40) as never}
          loading={false}
          hasOlderHistory={false}
          sessionId="deck_autofollow_resume"
          visible={false}
          preserveScrollOnReveal={true}
        />,
      );
    });
    g.scrollHeight = 20_600;
    g.scrollTop = 12_000;
    act(() => {
      view.rerender(
        <ChatView
          events={makeEvents(140) as never}
          loading={false}
          hasOlderHistory={false}
          sessionId="deck_autofollow_resume"
          visible={true}
          preserveScrollOnReveal={true}
        />,
      );
    });
    // Simulate WebKit firing a lagged mid-list scroll event right after reveal.
    g.scrollTop = 12_000;
    fireEvent.scroll(el);
    await flushFramesAndMicrotasks();
    expect(view.container.querySelector('.chat-scroll-btn')).toBeNull();
    expect(g.scrollTop).toBeGreaterThanOrEqual(20_000);

    // Now test document visibilitychange hidden -> visible with stale mid-list scrollTop.
    await act(async () => { await new Promise((r) => setTimeout(r, 700)); });
    Object.defineProperty(document, 'visibilityState', { configurable: true, value: 'hidden' });
    act(() => { document.dispatchEvent(new Event('visibilitychange')); });

    g.scrollHeight = 26_000;
    g.scrollTop = 12_000;
    Object.defineProperty(document, 'visibilityState', { configurable: true, value: 'visible' });
    act(() => { document.dispatchEvent(new Event('visibilitychange')); });
    // Assert immediately BEFORE any delayed foreground paint task runs:
    // a synchronous WebKit resume must already pin stale non-zero scrollTop back to bottom.
    expect(g.scrollTop).toBeGreaterThanOrEqual(25_400);
    // And a lagged mid-list scroll event arriving right after resume must not disengage.
    fireEvent.scroll(el);
    await flushFramesAndMicrotasks();

    expect(view.container.querySelector('.chat-scroll-btn')).toBeNull();
    expect(g.scrollTop).toBeGreaterThanOrEqual(25_400);
  });

  it('aborts the post-reveal passive transition immediately on manual upward touch within 50ms', async () => {
    const view = render(
      <ChatView
        events={makeEvents(40) as never}
        loading={false}
        hasOlderHistory={false}
        sessionId="deck_autofollow_abort"
        visible={true}
        preserveScrollOnReveal={true}
      />,
    );
    const el = view.container.querySelector('.chat-view') as HTMLDivElement;
    const g = attachGeometry(el, { scrollTop: 0, scrollHeight: 12_600, clientHeight: 600, clientWidth: 375 });
    await waitFor(() => expect(g.scrollTop).toBeGreaterThanOrEqual(12_000));
    await flushFramesAndMicrotasks();

    act(() => {
      view.rerender(
        <ChatView
          events={makeEvents(40) as never}
          loading={false}
          hasOlderHistory={false}
          sessionId="deck_autofollow_abort"
          visible={false}
          preserveScrollOnReveal={true}
        />,
      );
    });
    act(() => {
      view.rerender(
        <ChatView
          events={makeEvents(50) as never}
          loading={false}
          hasOlderHistory={false}
          sessionId="deck_autofollow_abort"
          visible={true}
          preserveScrollOnReveal={true}
        />,
      );
    });

    // Within 50ms of reveal, user performs a real upward touch drag.
    await act(async () => { await new Promise((r) => setTimeout(r, 10)); });
    fireEvent.touchStart(el, { touches: [{ clientX: 180, clientY: 300 }] });
    fireEvent.touchMove(el, { touches: [{ clientX: 180, clientY: 330 }] });
    g.scrollTop = 9_500;
    fireEvent.scroll(el);
    fireEvent.touchEnd(el, { touches: [] });

    g.scrollHeight = 14_000;
    act(() => {
      view.rerender(
        <ChatView
          events={makeEvents(54) as never}
          loading={false}
          hasOlderHistory={false}
          sessionId="deck_autofollow_abort"
          visible={true}
          preserveScrollOnReveal={true}
        />,
      );
    });
    await flushFramesAndMicrotasks();
    expect(view.container.querySelector('.chat-scroll-btn')).not.toBeNull();
    expect(g.scrollTop).toBe(9_500);
  });

  it('preserves reader position and unread count across keep-alive tab switch when user manually scrolled up', async () => {
    const view = render(
      <ChatView
        events={makeEvents(40) as never}
        loading={false}
        hasOlderHistory={false}
        sessionId="deck_autofollow_reader"
        visible={true}
        preserveScrollOnReveal={true}
      />,
    );
    const el = view.container.querySelector('.chat-view') as HTMLDivElement;
    const g = attachGeometry(el, { scrollTop: 0, scrollHeight: 12_600, clientHeight: 600, clientWidth: 375 });
    await waitFor(() => expect(g.scrollTop).toBeGreaterThanOrEqual(12_000));
    await flushFramesAndMicrotasks();

    // User deliberately wheels up and scrolls into history.
    fireEvent.wheel(el, { deltaY: -120 });
    g.scrollTop = 5_000;
    fireEvent.scroll(el);
    await flushFramesAndMicrotasks();
    expect(view.container.querySelector('.chat-scroll-btn')).not.toBeNull();

    // Hide tab, add 2 new final assistant replies while hidden, reveal tab.
    act(() => {
      view.rerender(
        <ChatView
          events={makeEvents(40) as never}
          loading={false}
          hasOlderHistory={false}
          sessionId="deck_autofollow_reader"
          visible={false}
          preserveScrollOnReveal={true}
        />,
      );
    });
    g.scrollHeight = 13_400;
    act(() => {
      view.rerender(
        <ChatView
          events={makeEvents(44) as never}
          loading={false}
          hasOlderHistory={false}
          sessionId="deck_autofollow_reader"
          visible={true}
          preserveScrollOnReveal={true}
        />,
      );
    });
    await flushFramesAndMicrotasks();
    expect(g.scrollTop).toBe(5_000);
    expect(view.container.querySelector('.chat-scroll-btn')).not.toBeNull();
  });

  it('re-pins when the last-sent banner mounts while streaming pushes the bubble off-top without upward scroll', async () => {
    const view = render(
      <ChatView events={makeEvents(6) as never} loading={false} hasOlderHistory={false} sessionId="deck_autofollow_banner" />,
    );
    const el = view.container.querySelector('.chat-view') as HTMLDivElement;
    const g = attachGeometry(el, { scrollTop: 0, scrollHeight: 1_200, clientHeight: 200, clientWidth: 375 });
    await waitFor(() => expect(g.scrollTop).toBeGreaterThanOrEqual(1_000));
    await flushFramesAndMicrotasks();
    await waitFor(() => expect(ioInstances.length).toBeGreaterThan(0));
    // Wait past CHAT_MOUNT_SETTLE_MS (1500ms) so the mount settle timer does not mask banner suppression.
    await act(async () => { await new Promise((r) => setTimeout(r, 1_600)); });

    const nowSpy = vi.spyOn(Date, 'now').mockReturnValue(1_700_000_000_000);
    try {
      // Simulate real browser clamped bottom scrollTop=1000 before banner shrinks viewport.
      g.scrollTop = 1_000;
      act(() => {
        ioInstances[ioInstances.length - 1].fire([{
          isIntersecting: false,
          boundingClientRect: { bottom: -10, top: -30 } as DOMRectReadOnly,
          rootBounds: { top: 0, bottom: 200 } as DOMRectReadOnly,
        }]);
      });
      expect(view.container.querySelector('.chat-pinned-last-sent')).not.toBeNull();

      // Banner shrinks clientHeight from 200 to 140 while scrollTop stays at 1000 (no user scroll up).
      g.clientHeight = 140;
      act(() => { fireResize(); });
      await flushFramesAndMicrotasks();

      expect(view.container.querySelector('.chat-scroll-btn')).toBeNull();
      expect(g.scrollTop).toBeGreaterThanOrEqual(1_060);
    } finally {
      nowSpy.mockRestore();
    }
  });

  it('still disengages on desktop mouse scrollbar drag when pointerdown has pointerType=mouse', async () => {
    const hadOnPointerDown = 'onpointerdown' in HTMLElement.prototype;
    if (!hadOnPointerDown) {
      Object.defineProperty(HTMLElement.prototype, 'onpointerdown', { configurable: true, writable: true, value: null });
    }
    try {
      const view = render(
        <ChatView events={makeEvents(40) as never} loading={false} hasOlderHistory={false} sessionId="deck_autofollow_mouse_drag" />,
      );
      const el = view.container.querySelector('.chat-view') as HTMLDivElement;
      const g = attachGeometry(el, { scrollTop: 0, scrollHeight: 12_000, clientHeight: 600, clientWidth: 375 });
      await waitFor(() => expect(g.scrollTop).toBeGreaterThanOrEqual(11_400));
      await flushFramesAndMicrotasks();
      await act(async () => { await new Promise((r) => setTimeout(r, 1_300)); });

      const pointerDown = new Event('pointerdown', { bubbles: true }) as PointerEvent;
      Object.defineProperty(pointerDown, 'pointerType', { value: 'mouse' });
      Object.defineProperty(pointerDown, 'clientX', { value: 372 });
      Object.defineProperty(pointerDown, 'clientY', { value: 300 });
      act(() => { el.dispatchEvent(pointerDown); });
      g.scrollTop = 9_500;
      fireEvent.scroll(el);
      const pointerUp = new Event('pointerup', { bubbles: true }) as PointerEvent;
      Object.defineProperty(pointerUp, 'pointerType', { value: 'mouse' });
      act(() => { window.dispatchEvent(pointerUp); });

      g.scrollHeight = 12_800;
      act(() => {
        view.rerender(<ChatView events={makeEvents(42) as never} loading={false} hasOlderHistory={false} sessionId="deck_autofollow_mouse_drag" />);
      });
      await flushFramesAndMicrotasks();
      expect(view.container.querySelector('.chat-scroll-btn')).not.toBeNull();
      expect(g.scrollTop).toBe(9_500);
    } finally {
      if (!hadOnPointerDown) {
        delete (HTMLElement.prototype as { onpointerdown?: unknown }).onpointerdown;
      }
    }
  });

  it('protects default visible=false->true and preserveScrollOnReveal pending onScrollBottomFn from stale mid-list scroll', async () => {
    // (a) preserveScrollOnReveal=false (default reveal path)
    const defaultView = render(
      <ChatView events={makeEvents(40) as never} loading={false} hasOlderHistory={false} sessionId="deck_autofollow_reveal_default" visible={true} preserveScrollOnReveal={false} />,
    );
    const defaultEl = defaultView.container.querySelector('.chat-view') as HTMLDivElement;
    const defaultG = attachGeometry(defaultEl, { scrollTop: 0, scrollHeight: 13_000, clientHeight: 600, clientWidth: 375 });
    await waitFor(() => expect(defaultG.scrollTop).toBe(12_400));
    await flushFramesAndMicrotasks();

    act(() => {
      defaultView.rerender(
        <ChatView events={makeEvents(40) as never} loading={false} hasOlderHistory={false} sessionId="deck_autofollow_reveal_default" visible={false} preserveScrollOnReveal={false} />,
      );
    });
    defaultG.scrollHeight = 18_600;
    act(() => {
      defaultView.rerender(
        <ChatView events={makeEvents(140) as never} loading={false} hasOlderHistory={false} sessionId="deck_autofollow_reveal_default" visible={true} preserveScrollOnReveal={false} />,
      );
    });
    await flushFramesAndMicrotasks();
    expect(defaultG.scrollTop).toBe(18_000);
    defaultG.scrollTop = 12_400;
    fireEvent.scroll(defaultEl);
    await flushFramesAndMicrotasks();
    expect(defaultView.container.querySelector('.chat-scroll-btn')).toBeNull();
    expect(defaultG.scrollTop).toBe(18_000);
    cleanup();

    // (b) preserveScrollOnReveal=true with pending onScrollBottomFn while hidden
    let scrollBottomFn: (() => void) | undefined;
    const pendingView = render(
      <ChatView
        events={makeEvents(40) as never}
        loading={false}
        hasOlderHistory={false}
        sessionId="deck_autofollow_reveal_pending"
        visible={true}
        preserveScrollOnReveal={true}
        onScrollBottomFn={(fn) => { scrollBottomFn = fn; }}
      />,
    );
    const pendingEl = pendingView.container.querySelector('.chat-view') as HTMLDivElement;
    const pendingG = attachGeometry(pendingEl, { scrollTop: 0, scrollHeight: 13_000, clientHeight: 600, clientWidth: 375 });
    await waitFor(() => expect(pendingG.scrollTop).toBe(12_400));
    await flushFramesAndMicrotasks();

    act(() => {
      pendingView.rerender(
        <ChatView
          events={makeEvents(40) as never}
          loading={false}
          hasOlderHistory={false}
          sessionId="deck_autofollow_reveal_pending"
          visible={false}
          preserveScrollOnReveal={true}
          onScrollBottomFn={(fn) => { scrollBottomFn = fn; }}
        />,
      );
    });
    act(() => { scrollBottomFn?.(); });
    pendingG.scrollHeight = 18_600;
    act(() => {
      pendingView.rerender(
        <ChatView
          events={makeEvents(140) as never}
          loading={false}
          hasOlderHistory={false}
          sessionId="deck_autofollow_reveal_pending"
          visible={true}
          preserveScrollOnReveal={true}
          onScrollBottomFn={(fn) => { scrollBottomFn = fn; }}
        />,
      );
    });
    await flushFramesAndMicrotasks();
    expect(pendingG.scrollTop).toBe(18_000);
    pendingG.scrollTop = 12_400;
    fireEvent.scroll(pendingEl);
    await flushFramesAndMicrotasks();
    expect(pendingView.container.querySelector('.chat-scroll-btn')).toBeNull();
    expect(pendingG.scrollTop).toBe(18_000);
  });

  it('keeps auto-follow when horizontal swipe or small thumb bounce triggers minor upward scroll before touchend', async () => {
    const view = render(
      <ChatView events={makeEvents(40) as never} loading={false} hasOlderHistory={false} sessionId="deck_autofollow_touch_drift" />,
    );
    const el = view.container.querySelector('.chat-view') as HTMLDivElement;
    const g = attachGeometry(el, { scrollTop: 0, scrollHeight: 13_000, clientHeight: 600, clientWidth: 375 });
    await waitFor(() => expect(g.scrollTop).toBe(12_400));
    await flushFramesAndMicrotasks();
    await act(async () => { await new Promise((r) => setTimeout(r, 1_600)); });

    // 1) Horizontal swipe dx=90/dy=12 with -4px actual scroll drift before touchend.
    fireEvent.touchStart(el, { touches: [{ clientX: 100, clientY: 400 }] });
    fireEvent.touchMove(el, { touches: [{ clientX: 190, clientY: 412 }] });
    g.scrollTop = 12_396;
    fireEvent.scroll(el);
    fireEvent.touchEnd(el, { touches: [] });
    await act(async () => { await new Promise((r) => setTimeout(r, 500)); });
    g.scrollHeight = 13_500;
    act(() => {
      view.rerender(<ChatView events={makeEvents(42) as never} loading={false} hasOlderHistory={false} sessionId="deck_autofollow_touch_drift" />);
    });
    await flushFramesAndMicrotasks();
    expect(view.container.querySelector('.chat-scroll-btn')).toBeNull();
    expect(g.scrollTop).toBe(12_900);

    // 2) Downward pull 500->260 then +9px thumb bounce with -9px actual scroll drift before touchend.
    fireEvent.touchStart(el, { touches: [{ clientX: 120, clientY: 500 }] });
    fireEvent.touchMove(el, { touches: [{ clientX: 120, clientY: 260 }] });
    fireEvent.touchMove(el, { touches: [{ clientX: 120, clientY: 269 }] });
    g.scrollTop = 12_891;
    fireEvent.scroll(el);
    fireEvent.touchEnd(el, { touches: [] });
    await act(async () => { await new Promise((r) => setTimeout(r, 500)); });
    g.scrollHeight = 14_000;
    act(() => {
      view.rerender(<ChatView events={makeEvents(44) as never} loading={false} hasOlderHistory={false} sessionId="deck_autofollow_touch_drift" />);
    });
    await flushFramesAndMicrotasks();
    expect(view.container.querySelector('.chat-scroll-btn')).toBeNull();
    expect(g.scrollTop).toBe(13_400);
  });

  it('honors same-frame ArrowUp 40px right after synchronous foreground resume bottom pin', async () => {
    const view = render(
      <ChatView events={makeEvents(40) as never} loading={false} hasOlderHistory={false} sessionId="deck_autofollow_resume_arrowup" />,
    );
    const el = view.container.querySelector('.chat-view') as HTMLDivElement;
    const g = attachGeometry(el, { scrollTop: 0, scrollHeight: 13_000, clientHeight: 600, clientWidth: 375 });
    await waitFor(() => expect(g.scrollTop).toBe(12_400));
    await flushFramesAndMicrotasks();
    await act(async () => { await new Promise((r) => setTimeout(r, 1_600)); });

    // Background grows list from 13,000 -> 14,000, foreground resume synchronously pins to 13,400.
    Object.defineProperty(document, 'visibilityState', { configurable: true, value: 'hidden' });
    act(() => { document.dispatchEvent(new Event('visibilitychange')); });
    g.scrollHeight = 14_000;
    g.scrollTop = 12_400;
    Object.defineProperty(document, 'visibilityState', { configurable: true, value: 'visible' });
    act(() => { document.dispatchEvent(new Event('visibilitychange')); });
    expect(g.scrollTop).toBe(13_400);

    // Same-frame ArrowUp scrolling 40px upward must NOT be swallowed by the programmatic pin guard.
    fireEvent.keyDown(el, { key: 'ArrowUp' });
    g.scrollTop = 13_360;
    fireEvent.scroll(el);
    expect(view.container.querySelector('.chat-scroll-btn')).not.toBeNull();

    // Subsequent growth 500ms later must keep reader at 13,360.
    await act(async () => { await new Promise((r) => setTimeout(r, 500)); });
    g.scrollHeight = 14_500;
    act(() => {
      view.rerender(<ChatView events={makeEvents(42) as never} loading={false} hasOlderHistory={false} sessionId="deck_autofollow_resume_arrowup" />);
    });
    await flushFramesAndMicrotasks();
    expect(view.container.querySelector('.chat-scroll-btn')).not.toBeNull();
    expect(g.scrollTop).toBe(13_360);
    cleanup();

    // Positive control: pure synthetic scroll at the exact post-resume bottom (no keyDown)
    // is swallowed without disengaging follow.
    const ctrlView = render(
      <ChatView events={makeEvents(40) as never} loading={false} hasOlderHistory={false} sessionId="deck_autofollow_resume_ctrl" />,
    );
    const ctrlEl = ctrlView.container.querySelector('.chat-view') as HTMLDivElement;
    const ctrlG = attachGeometry(ctrlEl, { scrollTop: 0, scrollHeight: 13_000, clientHeight: 600, clientWidth: 375 });
    await waitFor(() => expect(ctrlG.scrollTop).toBe(12_400));
    await flushFramesAndMicrotasks();
    Object.defineProperty(document, 'visibilityState', { configurable: true, value: 'hidden' });
    act(() => { document.dispatchEvent(new Event('visibilitychange')); });
    ctrlG.scrollHeight = 14_000;
    ctrlG.scrollTop = 12_400;
    Object.defineProperty(document, 'visibilityState', { configurable: true, value: 'visible' });
    act(() => { document.dispatchEvent(new Event('visibilitychange')); });
    expect(ctrlG.scrollTop).toBe(13_400);
    fireEvent.scroll(ctrlEl);
    ctrlG.scrollHeight = 14_500;
    act(() => {
      ctrlView.rerender(<ChatView events={makeEvents(42) as never} loading={false} hasOlderHistory={false} sessionId="deck_autofollow_resume_ctrl" />);
    });
    await flushFramesAndMicrotasks();
    expect(ctrlView.container.querySelector('.chat-scroll-btn')).toBeNull();
    expect(ctrlG.scrollTop).toBe(13_900);
  });

  it('disengages on large native upward scroll with touchStart only (no touchMove) and stays put after touchEnd', async () => {
    const view = render(
      <ChatView events={makeEvents(40) as never} loading={false} hasOlderHistory={false} sessionId="deck_autofollow_touchstart_only" />,
    );
    const el = view.container.querySelector('.chat-view') as HTMLDivElement;
    const g = attachGeometry(el, { scrollTop: 0, scrollHeight: 13_000, clientHeight: 600, clientWidth: 375 });
    await waitFor(() => expect(g.scrollTop).toBe(12_400));
    await flushFramesAndMicrotasks();
    await act(async () => { await new Promise((r) => setTimeout(r, 1_600)); });

    // Native upward scroll exceeding disengageThreshold (300 > 180) without a prior touchmove.
    fireEvent.touchStart(el, { touches: [{ clientX: 180, clientY: 400 }] });
    g.scrollTop = 12_100;
    fireEvent.scroll(el);
    fireEvent.touchEnd(el, { touches: [] });

    await act(async () => { await new Promise((r) => setTimeout(r, 500)); });
    expect(view.container.querySelector('.chat-scroll-btn')).not.toBeNull();
    expect(g.scrollTop).toBe(12_100);

    // Subsequent messages + 500px height growth must keep the reader at 12,100.
    g.scrollHeight = 13_500;
    act(() => {
      view.rerender(<ChatView events={makeEvents(42) as never} loading={false} hasOlderHistory={false} sessionId="deck_autofollow_touchstart_only" />);
    });
    await flushFramesAndMicrotasks();
    expect(view.container.querySelector('.chat-scroll-btn')).not.toBeNull();
    expect(g.scrollTop).toBe(12_100);
    cleanup();

    // Companion control: explicit vertical touchMove also disengages and stays at 12,100.
    const ctrlView = render(
      <ChatView events={makeEvents(40) as never} loading={false} hasOlderHistory={false} sessionId="deck_autofollow_touchstart_ctrl" />,
    );
    const ctrlEl = ctrlView.container.querySelector('.chat-view') as HTMLDivElement;
    const ctrlG = attachGeometry(ctrlEl, { scrollTop: 0, scrollHeight: 13_000, clientHeight: 600, clientWidth: 375 });
    await waitFor(() => expect(ctrlG.scrollTop).toBe(12_400));
    await flushFramesAndMicrotasks();
    await act(async () => { await new Promise((r) => setTimeout(r, 1_600)); });

    fireEvent.touchStart(ctrlEl, { touches: [{ clientX: 180, clientY: 400 }] });
    fireEvent.touchMove(ctrlEl, { touches: [{ clientX: 180, clientY: 424 }] });
    ctrlG.scrollTop = 12_100;
    fireEvent.scroll(ctrlEl);
    fireEvent.touchEnd(ctrlEl, { touches: [] });

    await act(async () => { await new Promise((r) => setTimeout(r, 500)); });
    ctrlG.scrollHeight = 13_500;
    act(() => {
      ctrlView.rerender(<ChatView events={makeEvents(42) as never} loading={false} hasOlderHistory={false} sessionId="deck_autofollow_touchstart_ctrl" />);
    });
    await flushFramesAndMicrotasks();
    expect(ctrlView.container.querySelector('.chat-scroll-btn')).not.toBeNull();
    expect(ctrlG.scrollTop).toBe(12_100);
  });
});
