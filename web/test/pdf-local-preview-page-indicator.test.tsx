/**
 * @vitest-environment jsdom
 */
import { act, cleanup, fireEvent, render, waitFor } from '@testing-library/preact';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const pdfjsMocks = vi.hoisted(() => ({
  GlobalWorkerOptions: { workerSrc: '' },
  getDocument: vi.fn(),
}));

vi.mock('pdfjs-dist', () => pdfjsMocks);
vi.mock('pdfjs-dist/build/pdf.worker.min.mjs?raw', () => ({ default: 'self.onmessage = () => {};' }));
vi.mock('react-i18next', () => ({
  useTranslation: () => ({ t: (k: string) => k }),
}));

import { PdfLocalPreview } from '../src/components/PdfLocalPreview.js';

describe('PdfLocalPreview visible page indicator accuracy', () => {
  let preloadCallback: IntersectionObserverCallback | null = null;
  const observed = new Map<number, Element>();

  beforeEach(() => {
    preloadCallback = null;
    observed.clear();
    Object.defineProperty(HTMLElement.prototype, 'clientWidth', { configurable: true, get: () => 396 });
    Object.defineProperty(HTMLElement.prototype, 'clientHeight', { configurable: true, get: () => 520 });
    Object.defineProperty(HTMLCanvasElement.prototype, 'getContext', {
      configurable: true,
      value: () => ({}),
    });
    if (typeof URL.createObjectURL !== 'function') {
      Object.defineProperty(URL, 'createObjectURL', { configurable: true, writable: true, value: vi.fn(() => 'blob:mock-worker') });
    } else {
      vi.spyOn(URL, 'createObjectURL').mockReturnValue('blob:mock-worker');
    }
    vi.stubGlobal('requestAnimationFrame', (cb: FrameRequestCallback) => {
      cb(0);
      return 1;
    });
    vi.stubGlobal('cancelAnimationFrame', vi.fn());

    class MockIntersectionObserver {
      constructor(cb: IntersectionObserverCallback) {
        preloadCallback = cb;
      }
      observe(el: Element) {
        const page = Number((el as HTMLElement).dataset.pdfPageNumber);
        if (Number.isFinite(page)) observed.set(page, el);
      }
      unobserve(el: Element) {
        const page = Number((el as HTMLElement).dataset.pdfPageNumber);
        observed.delete(page);
      }
      disconnect() {
        observed.clear();
      }
      takeRecords() {
        return [];
      }
    }

    vi.stubGlobal('IntersectionObserver', MockIntersectionObserver as unknown as typeof IntersectionObserver);
    pdfjsMocks.getDocument.mockReturnValue({
      promise: Promise.resolve({
        numPages: 54,
        getPage: vi.fn(async () => ({
          getViewport: ({ scale }: { scale: number }) => ({ width: 396 * scale, height: 560 * scale }),
          render: () => ({ promise: Promise.resolve(), cancel: vi.fn() }),
          cleanup: vi.fn(),
        })),
        destroy: vi.fn(),
      }),
      destroy: vi.fn(),
    });
  });

  afterEach(() => {
    cleanup();
    vi.unstubAllGlobals();
    vi.clearAllMocks();
  });

  it('computes visible page from scroll viewport (ignoring offscreen 800px preload buffer) across page 3, 54, and back to 1', async () => {
    const view = render(<PdfLocalPreview data={new Uint8Array([37, 80, 68, 70]).buffer} />);
    await waitFor(() => expect(view.getByTestId('pdf-local-preview-page-pill').textContent).toBe('1 / 54'));

    const scrollEl = view.getByTestId('pdf-local-preview');
    // Preload observer still holds page 1..4 inside its 800px margin
    const entries = [1, 2, 3, 4].map((p) => ({
      target: observed.get(p)!,
      isIntersecting: true,
    } as IntersectionObserverEntry));
    act(() => preloadCallback?.(entries, {} as IntersectionObserver));

    // Jump to page 3 (page height 560, gap 8 -> page 3 starts at 2 * 568 = 1136; viewport 520)
    Object.defineProperty(scrollEl, 'scrollTop', { configurable: true, value: 1136 });
    fireEvent.scroll(scrollEl);
    await waitFor(() => expect(view.getByTestId('pdf-local-preview-page-pill').textContent).toBe('3 / 54'));

    // Jump to last page (54)
    Object.defineProperty(scrollEl, 'scrollTop', { configurable: true, value: 53 * 568 });
    fireEvent.scroll(scrollEl);
    await waitFor(() => expect(view.getByTestId('pdf-local-preview-page-pill').textContent).toBe('54 / 54'));

    // Scroll back to page 1
    Object.defineProperty(scrollEl, 'scrollTop', { configurable: true, value: 0 });
    fireEvent.scroll(scrollEl);
    await waitFor(() => expect(view.getByTestId('pdf-local-preview-page-pill').textContent).toBe('1 / 54'));
  });
});
