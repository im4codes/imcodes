/** @vitest-environment jsdom */
import { h } from 'preact';
import { act, cleanup, render } from '@testing-library/preact';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { teardownHostIframes, teardownIframeElement } from '../src/util/iframe-teardown.js';

vi.mock('react-i18next', () => ({
  useTranslation: () => ({ t: (key: string) => key }),
}));

vi.mock('../src/components/floating-panel-context.js', () => ({
  useFloatingPanelMinimized: () => false,
}));

import { HtmlSafePreview } from '../src/components/HtmlSafePreview.js';

describe('iframe teardown helper & preview cleanup', () => {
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

    // Cross-origin frame whose contentWindow.location.replace throws must still blank src.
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

  it('tears down HtmlSafePreview iframe on offload, identity switch, and unmount', () => {
    const { container, rerender, unmount } = render(
      <HtmlSafePreview path="/a.html" content="<h1>A</h1>" offloaded={false} />,
    );
    const frameA = container.querySelector('iframe.html-safe-preview-frame') as HTMLIFrameElement;
    expect(frameA).toBeTruthy();
    expect(frameA.hasAttribute('srcdoc')).toBe(true);

    // Offload tears down frameA cleanly before unmount.
    act(() => {
      rerender(<HtmlSafePreview path="/a.html" content="<h1>A</h1>" offloaded={true} />);
    });
    expect(frameA.hasAttribute('srcdoc')).toBe(false);
    expect(frameA.getAttribute('src')).toBe('about:blank');

    // Restore then switch file identity -> old frame torn down.
    act(() => {
      rerender(<HtmlSafePreview path="/a.html" content="<h1>A</h1>" offloaded={false} />);
    });
    const frameA2 = container.querySelector('iframe.html-safe-preview-frame') as HTMLIFrameElement;
    expect(frameA2).toBeTruthy();
    act(() => {
      rerender(<HtmlSafePreview path="/b.html" content="<h1>B</h1>" offloaded={false} />);
    });
    expect(frameA2.hasAttribute('srcdoc')).toBe(false);
    expect(frameA2.getAttribute('src')).toBe('about:blank');

    const frameB = container.querySelector('iframe.html-safe-preview-frame') as HTMLIFrameElement;
    expect(frameB).toBeTruthy();
    unmount();
    expect(frameB.hasAttribute('srcdoc')).toBe(false);
    expect(frameB.getAttribute('src')).toBe('about:blank');
  });
});
