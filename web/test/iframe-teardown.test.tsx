/** @vitest-environment jsdom */
import { h } from 'preact';
import { act, cleanup, render } from '@testing-library/preact';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  teardownHostIframes,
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

describe('iframe teardown helper & pre-detach cleanup', () => {
  afterEach(() => {
    cleanup();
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

    // Restored frame keeps fresh srcdoc; switching identity tears down frameA2 while connected.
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

    // Key change tears down old direct frame while still connected.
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
});
