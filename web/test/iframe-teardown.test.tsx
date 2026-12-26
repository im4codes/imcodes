/** @vitest-environment jsdom */
import { h } from 'preact';
import { act, cleanup, render } from '@testing-library/preact';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  CROSS_ORIGIN_IFRAME_TEARDOWN_TIMEOUT_MS,
  DeferredCrossOriginFrame,
  flushPendingIframeTeardownsForTests,
  OFFSCREEN_IFRAME_TEARDOWN_SINK_ATTR,
  teardownHostIframes,
  teardownHostIframesWithSettled,
  teardownIframeElement,
  useHostIframesTeardownRef,
  useIframeTeardownRef,
} from '../src/util/iframe-teardown.js';

vi.mock('react-i18next', () => ({
  useTranslation: () => ({ t: (key: string) => key }),
}));

vi.mock('../src/components/floating-panel-context.js', () => ({
  useFloatingPanelMinimized: () => false,
}));

import { HtmlSafePreview } from '../src/components/HtmlSafePreview.js';

function spySrcConnectedOnBlank(frame: HTMLIFrameElement): boolean[] {
  const connectedStates: boolean[] = [];
  const origDesc = Object.getOwnPropertyDescriptor(HTMLIFrameElement.prototype, 'src')!;
  Object.defineProperty(frame, 'src', {
    configurable: true,
    get() {
      return origDesc.get!.call(this);
    },
    set(value: string) {
      if (value === 'about:blank') {
        connectedStates.push(this.isConnected);
      }
      origDesc.set!.call(this, value);
    },
  });
  return connectedStates;
}

function installMoveBeforePolyfill(): { calls: Node[]; restore: () => void } {
  const calls: Node[] = [];
  const proto = Element.prototype as Element & { moveBefore?: (node: Node, child: Node | null) => void };
  const hadOwn = Object.prototype.hasOwnProperty.call(proto, 'moveBefore');
  const prev = proto.moveBefore;
  Object.defineProperty(proto, 'moveBefore', {
    configurable: true,
    writable: true,
    value(this: Element, node: Node, child: Node | null) {
      calls.push(node);
      this.insertBefore(node, child);
    },
  });
  return {
    calls,
    restore: () => {
      if (hadOwn) {
        Object.defineProperty(proto, 'moveBefore', { configurable: true, writable: true, value: prev });
      } else {
        delete proto.moveBefore;
      }
    },
  };
}

describe('iframe teardown helper & pre-detach cleanup', () => {
  afterEach(() => {
    flushPendingIframeTeardownsForTests();
    cleanup();
    vi.useRealTimers();
    vi.restoreAllMocks();
  });

  it('removes srcdoc, calls location.replace(about:blank) when accessible, sets src=about:blank, and survives cross-origin errors', () => {
    const iframe = document.createElement('iframe');
    iframe.setAttribute('srcdoc', '<html><body>hello</body></html>');
    iframe.setAttribute('src', 'https://preview.example/doc');
    const replaceSpy = vi.fn();
    Object.defineProperty(iframe, 'contentWindow', {
      configurable: true,
      get: () => ({ location: { replace: replaceSpy } }),
    });

    teardownIframeElement(iframe);
    expect(iframe.hasAttribute('srcdoc')).toBe(false);
    expect(replaceSpy).toHaveBeenCalledWith('about:blank');
    expect(iframe.getAttribute('src')).toBe('about:blank');

    const crossOriginFrame = document.createElement('iframe');
    crossOriginFrame.setAttribute('srcdoc', '<p>x</p>');
    Object.defineProperty(crossOriginFrame, 'contentWindow', {
      configurable: true,
      get: () => ({
        location: {
          replace: () => {
            throw new DOMException('Blocked cross-origin', 'SecurityError');
          },
        },
      }),
    });
    expect(() => teardownIframeElement(crossOriginFrame)).not.toThrow();
    expect(crossOriginFrame.hasAttribute('srcdoc')).toBe(false);
    expect(crossOriginFrame.getAttribute('src')).toBe('about:blank');

    expect(() => teardownIframeElement(null)).not.toThrow();
    expect(() => teardownIframeElement(undefined)).not.toThrow();
  });

  it('classifies effective srcdoc frames BEFORE removing srcdoc so srcdoc + fallback cross-origin src stays synchronous with zero timers', () => {
    vi.useFakeTimers();
    const host = document.createElement('div');
    document.body.appendChild(host);
    const frame = document.createElement('iframe');
    frame.setAttribute('srcdoc', '<h1>Local Doc</h1>');
    frame.setAttribute('src', 'https://fallback-cross-origin.example/doc');
    host.appendChild(frame);

    const deferred = teardownIframeElement(frame);
    expect(deferred).toBe(false);
    expect(frame.hasAttribute('srcdoc')).toBe(false);
    expect(frame.getAttribute('src')).toBe('about:blank');
    expect(frame.parentNode).toBe(host);
    expect(frame.hasAttribute(OFFSCREEN_IFRAME_TEARDOWN_SINK_ATTR)).toBe(false);
    expect(vi.getTimerCount()).toBe(0);
    expect(document.body.querySelector(`[${OFFSCREEN_IFRAME_TEARDOWN_SINK_ATTR}="1"]`)).toBeNull();
    host.remove();
  });

  it('does not defer on non-SecurityError access errors on connected frames', () => {
    vi.useFakeTimers();
    const host = document.createElement('div');
    document.body.appendChild(host);
    const frame = document.createElement('iframe');
    Object.defineProperty(frame, 'contentWindow', {
      configurable: true,
      get: () => ({
        location: {
          replace: () => {
            throw new TypeError('Synthetic non-SecurityError');
          },
        },
      }),
    });
    host.appendChild(frame);

    const deferred = teardownIframeElement(frame);
    expect(deferred).toBe(false);
    expect(frame.getAttribute('src')).toBe('about:blank');
    expect(vi.getTimerCount()).toBe(0);
    host.remove();
  });

  it('defers connected POST-navigated frame (no src, no srcdoc) when location.replace throws SecurityError', () => {
    vi.useFakeTimers();
    const host = document.createElement('div');
    document.body.appendChild(host);
    const frame = document.createElement('iframe');
    Object.defineProperty(frame, 'contentWindow', {
      configurable: true,
      get: () => ({
        location: {
          replace: () => {
            throw new DOMException('Blocked cross-origin frame', 'SecurityError');
          },
        },
      }),
    });
    host.appendChild(frame);

    const deferred = teardownIframeElement(frame);
    expect(deferred).toBe(true);
    expect(frame.getAttribute('src')).toBe('about:blank');
    expect(frame.isConnected).toBe(true);
    expect(vi.getTimerCount()).toBe(1);

    vi.advanceTimersByTime(CROSS_ORIGIN_IFRAME_TEARDOWN_TIMEOUT_MS);
    expect(frame.isConnected).toBe(false);
    expect(vi.getTimerCount()).toBe(0);
    host.remove();
  });

  it('tears down all descendant iframes in a host while ignoring non-iframe nodes', () => {
    const host = document.createElement('div');
    const nonFrame = document.createElement('div');
    nonFrame.setAttribute('srcdoc', 'keep');
    const f1 = document.createElement('iframe');
    f1.setAttribute('srcdoc', '<p>1</p>');
    const nested = document.createElement('section');
    const f2 = document.createElement('iframe');
    f2.setAttribute('src', 'https://example.test/2');
    nested.appendChild(f2);
    host.append(nonFrame, f1, nested);

    expect(teardownHostIframes(host)).toBe(2);
    expect(nonFrame.getAttribute('srcdoc')).toBe('keep');
    expect(f1.hasAttribute('srcdoc')).toBe(false);
    expect(f1.getAttribute('src')).toBe('about:blank');
    expect(f2.getAttribute('src')).toBe('about:blank');
    expect(teardownHostIframes(null)).toBe(0);
  });

  it('tears down HtmlSafePreview iframe WHILE isConnected === true on offload, identity switch, and unmount', () => {
    const { container, rerender, unmount } = render(
      <HtmlSafePreview path="/a.html" content="<h1>A</h1>" offloaded={false} />,
    );
    const frameA = container.querySelector('iframe.html-safe-preview-frame') as HTMLIFrameElement;
    expect(frameA).toBeTruthy();
    const frameAConnected = spySrcConnectedOnBlank(frameA);

    act(() => {
      rerender(<HtmlSafePreview path="/a.html" content="<h1>A</h1>" offloaded={true} />);
    });
    expect(frameAConnected).toEqual([true]);
    expect(frameA.hasAttribute('srcdoc')).toBe(false);
    expect(frameA.getAttribute('src')).toBe('about:blank');

    act(() => {
      rerender(<HtmlSafePreview path="/a.html" content="<h1>A</h1>" offloaded={false} />);
    });
    const frameA2 = container.querySelector('iframe.html-safe-preview-frame') as HTMLIFrameElement;
    expect(frameA2.hasAttribute('srcdoc')).toBe(true);
    const frameA2Connected = spySrcConnectedOnBlank(frameA2);

    act(() => {
      rerender(<HtmlSafePreview path="/b.html" content="<h1>B</h1>" offloaded={false} />);
    });
    expect(frameA2Connected).toEqual([true]);
    expect(frameA2.hasAttribute('srcdoc')).toBe(false);

    const frameB = container.querySelector('iframe.html-safe-preview-frame') as HTMLIFrameElement;
    const frameBConnected = spySrcConnectedOnBlank(frameB);
    unmount();
    expect(frameBConnected).toEqual([true]);
    expect(frameB.hasAttribute('srcdoc')).toBe(false);
  });

  it('tears down imperative host iframes (ONLYOFFICE pattern) and direct iframe refs synchronously BEFORE detach', () => {
    function Harness({ show, modeKey }: { show: boolean; modeKey: string }) {
      const hostRef = useHostIframesTeardownRef();
      const frameRef = useIframeTeardownRef();
      if (!show) return null;
      return (
        <div>
          <div ref={hostRef} data-testid="host" />
          <iframe key={modeKey} ref={frameRef} data-testid="direct" src="https://local.test/app" />
        </div>
      );
    }

    const { container, rerender, unmount } = render(<Harness show modeKey="k1" />);
    const host = container.querySelector('[data-testid="host"]')!;
    const injected = document.createElement('iframe');
    injected.setAttribute('src', 'https://oo.test/editor');
    host.appendChild(injected);
    const direct = container.querySelector('[data-testid="direct"]') as HTMLIFrameElement;

    const injectedConnected = spySrcConnectedOnBlank(injected);
    const directConnected = spySrcConnectedOnBlank(direct);

    act(() => {
      rerender(<Harness show modeKey="k2" />);
    });
    expect(directConnected).toEqual([true]);

    const direct2 = container.querySelector('[data-testid="direct"]') as HTMLIFrameElement;
    const direct2Connected = spySrcConnectedOnBlank(direct2);
    unmount();
    expect(injectedConnected).toEqual([true]);
    expect(direct2Connected).toEqual([true]);
  });

  it('uses moveBefore (never appendChild) to park cross-origin HTTP(S) iframes when supported, strips id/name, and removes empty sink on about:blank load', () => {
    const moveBeforeSpy = installMoveBeforePolyfill();
    try {
      const host = document.createElement('div');
      document.body.appendChild(host);
      const frame = document.createElement('iframe');
      frame.id = 'oo-editor-frame';
      frame.name = 'oo-frame-name';
      frame.setAttribute('src', 'https://cross-origin.example/editor');
      host.appendChild(frame);

      const connectedOnBlank = spySrcConnectedOnBlank(frame);
      const deferred = teardownIframeElement(frame);
      expect(deferred).toBe(true);
      expect(moveBeforeSpy.calls).toEqual([frame]);

      const sink = document.body.querySelector<HTMLDivElement>(
        `div[${OFFSCREEN_IFRAME_TEARDOWN_SINK_ATTR}="1"]`,
      );
      expect(sink).toBeTruthy();
      expect(sink!.getAttribute('aria-hidden')).toBe('true');
      expect(sink!.style.width).toBe('0px');
      expect(sink!.style.height).toBe('0px');
      expect(sink!.style.visibility).toBe('hidden');
      expect(sink!.style.pointerEvents).toBe('none');
      expect(sink!.style.contain).toBe('strict');
      expect(frame.parentNode).toBe(sink);
      expect(frame.isConnected).toBe(true);
      expect(frame.hasAttribute('id')).toBe(false);
      expect(frame.hasAttribute('name')).toBe(false);
      expect(frame.getAttribute('src')).toBe('about:blank');
      expect(connectedOnBlank).toEqual([true]);

      frame.dispatchEvent(new Event('load'));
      expect(frame.isConnected).toBe(false);
      expect(document.body.querySelector(`div[${OFFSCREEN_IFRAME_TEARDOWN_SINK_ATTR}="1"]`)).toBeNull();
      host.remove();
    } finally {
      moveBeforeSpy.restore();
    }
  });

  it('hides connected cross-origin iframes in-place without appendChild or body sink when moveBefore is unavailable (WebKit fallback)', () => {
    vi.useFakeTimers();
    const host = document.createElement('div');
    document.body.appendChild(host);
    const frame = document.createElement('iframe');
    frame.id = 'wk-editor';
    frame.name = 'wk-name';
    frame.setAttribute('src', 'https://cross-webkit.example/editor');
    host.appendChild(frame);

    const onSettled = vi.fn();
    const { count, deferredCount } = teardownHostIframesWithSettled(host, onSettled);
    expect(count).toBe(1);
    expect(deferredCount).toBe(1);
    expect(onSettled).not.toHaveBeenCalled();

    // Must remain inside its original parent (never reparented via appendChild).
    expect(frame.parentNode).toBe(host);
    expect(frame.isConnected).toBe(true);
    expect(document.body.querySelector(`div[${OFFSCREEN_IFRAME_TEARDOWN_SINK_ATTR}="1"]`)).toBeNull();
    expect(frame.getAttribute(OFFSCREEN_IFRAME_TEARDOWN_SINK_ATTR)).toBe('1');
    expect(frame.getAttribute('aria-hidden')).toBe('true');
    expect(frame.style.width).toBe('0px');
    expect(frame.style.height).toBe('0px');
    expect(frame.style.visibility).toBe('hidden');
    expect(frame.hasAttribute('id')).toBe(false);
    expect(frame.hasAttribute('name')).toBe(false);
    expect(frame.getAttribute('src')).toBe('about:blank');

    frame.dispatchEvent(new Event('load'));
    expect(frame.isConnected).toBe(false);
    expect(onSettled).toHaveBeenCalledTimes(1);
    expect(vi.getTimerCount()).toBe(0);
    host.remove();
  });

  it('unconditionally removes stalled cross-origin iframes after fallback timeout and keeps sink alive until all parked frames finish', () => {
    vi.useFakeTimers();
    const moveBeforeSpy = installMoveBeforePolyfill();
    try {
      const host = document.createElement('div');
      document.body.appendChild(host);
      const f1 = document.createElement('iframe');
      f1.setAttribute('src', 'https://cross-a.example/doc');
      const f2 = document.createElement('iframe');
      f2.setAttribute('src', 'https://cross-b.example/doc');
      host.append(f1, f2);

      const onSettled = vi.fn();
      teardownHostIframesWithSettled(host, onSettled);
      const sink = document.body.querySelector(`div[${OFFSCREEN_IFRAME_TEARDOWN_SINK_ATTR}="1"]`);
      expect(sink).toBeTruthy();
      expect(sink!.childElementCount).toBe(2);

      f1.dispatchEvent(new Event('load'));
      expect(f1.isConnected).toBe(false);
      expect(f2.isConnected).toBe(true);
      expect(onSettled).not.toHaveBeenCalled();
      expect(document.body.querySelector(`div[${OFFSCREEN_IFRAME_TEARDOWN_SINK_ATTR}="1"]`)).toBe(sink);

      expect(CROSS_ORIGIN_IFRAME_TEARDOWN_TIMEOUT_MS).toBeLessThanOrEqual(1000);
      vi.advanceTimersByTime(CROSS_ORIGIN_IFRAME_TEARDOWN_TIMEOUT_MS);
      expect(f2.isConnected).toBe(false);
      expect(onSettled).toHaveBeenCalledTimes(1);
      expect(document.body.querySelector(`div[${OFFSCREEN_IFRAME_TEARDOWN_SINK_ATTR}="1"]`)).toBeNull();
      host.remove();
    } finally {
      moveBeforeSpy.restore();
    }
  });

  it('is idempotent on double-teardown (explicit teardownHostIframes followed by callback ref unmount)', () => {
    vi.useFakeTimers();
    function Harness({ show }: { show: boolean }) {
      const hostRef = useHostIframesTeardownRef();
      return show ? <div ref={hostRef} data-testid="oo-host" /> : null;
    }
    const { container, rerender } = render(<Harness show />);
    const host = container.querySelector('[data-testid="oo-host"]')!;
    const frame = document.createElement('iframe');
    frame.setAttribute('src', 'https://cross-idem.example/editor');
    host.appendChild(frame);

    const setSrcCount: string[] = [];
    const origDesc = Object.getOwnPropertyDescriptor(HTMLIFrameElement.prototype, 'src')!;
    Object.defineProperty(frame, 'src', {
      configurable: true,
      get() { return origDesc.get!.call(this); },
      set(val: string) {
        setSrcCount.push(val);
        origDesc.set!.call(this, val);
      },
    });

    expect(teardownHostIframes(host)).toBe(1);
    expect(setSrcCount).toEqual(['about:blank']);
    teardownIframeElement(frame);
    expect(setSrcCount).toEqual(['about:blank']);

    act(() => { rerender(<Harness show={false} />); });
    expect(setSrcCount).toEqual(['about:blank']);
    expect(vi.getTimerCount()).toBe(1);

    vi.advanceTimersByTime(CROSS_ORIGIN_IFRAME_TEARDOWN_TIMEOUT_MS);
    expect(frame.isConnected).toBe(false);
    expect(vi.getTimerCount()).toBe(0);
  });

  it('DeferredCrossOriginFrame keeps the exact same iframe element connected & hidden in-place on offload until about:blank commits', () => {
    const onRetired = vi.fn();
    const { container, rerender } = render(
      <DeferredCrossOriginFrame
        src="https://cross-offload.example/app"
        active={true}
        onRetired={onRetired}
      />,
    );
    const frame = container.querySelector('iframe') as HTMLIFrameElement;
    expect(frame).toBeTruthy();

    act(() => {
      rerender(
        <DeferredCrossOriginFrame
          src="https://cross-offload.example/app"
          active={false}
          onRetired={onRetired}
        />,
      );
    });
    expect(frame.isConnected).toBe(true);
    expect(frame.getAttribute('aria-hidden')).toBe('true');
    expect(frame.getAttribute('src')).toBe('about:blank');
    expect(onRetired).not.toHaveBeenCalled();

    act(() => {
      frame.dispatchEvent(new Event('load'));
    });
    expect(frame.isConnected).toBe(false);
    expect(onRetired).toHaveBeenCalledTimes(1);
  });

  it('keeps connected same-origin/srcdoc iframe teardowns synchronous with zero pending timers', () => {
    vi.useFakeTimers();
    const { container, unmount } = render(
      <HtmlSafePreview path="/sync.html" content="<h1>Sync</h1>" offloaded={false} />,
    );
    const frame = container.querySelector('iframe.html-safe-preview-frame') as HTMLIFrameElement;
    expect(frame).toBeTruthy();
    unmount();
    expect(vi.getTimerCount()).toBe(0);
    expect(document.body.querySelector(`div[${OFFSCREEN_IFRAME_TEARDOWN_SINK_ATTR}="1"]`)).toBeNull();
  });
});
