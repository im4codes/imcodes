/**
 * @vitest-environment jsdom
 */
import fs from 'node:fs';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, cleanup, fireEvent, render, waitFor } from '@testing-library/preact';

const pdfjsMocks = vi.hoisted(() => ({
  GlobalWorkerOptions: { workerSrc: '' },
  getDocument: vi.fn(),
}));

vi.mock('pdfjs-dist', () => pdfjsMocks);
vi.mock('pdfjs-dist/build/pdf.worker.min.mjs?raw', () => ({ default: 'self.onmessage = () => {};' }));

vi.mock('react-i18next', () => ({
  useTranslation: () => ({
    t: (key: string, params?: Record<string, unknown>) => {
      if (!params) return key;
      return `${key}:${JSON.stringify(params)}`;
    },
  }),
}));

interface MockIntersectionController {
  emit: (updates: Array<{ pageNumber: number; isIntersecting: boolean }>) => void;
  disconnect: ReturnType<typeof vi.fn>;
}

function installMockIntersectionObserver(): MockIntersectionController {
  let callback: IntersectionObserverCallback | null = null;
  const observed = new Map<number, Element>();
  const disconnect = vi.fn(() => observed.clear());

  class MockIntersectionObserver {
    constructor(cb: IntersectionObserverCallback) {
      callback = cb;
    }
    observe(el: Element) {
      const num = Number((el as HTMLElement).dataset.pdfPageNumber);
      if (Number.isFinite(num)) observed.set(num, el);
    }
    unobserve(el: Element) {
      const num = Number((el as HTMLElement).dataset.pdfPageNumber);
      observed.delete(num);
    }
    disconnect() {
      disconnect();
    }
    takeRecords() {
      return [];
    }
  }

  vi.stubGlobal('IntersectionObserver', MockIntersectionObserver as unknown as typeof IntersectionObserver);

  return {
    disconnect,
    emit(updates) {
      if (!callback) return;
      const entries = updates
        .map(({ pageNumber, isIntersecting }) => {
          const target = observed.get(pageNumber);
          if (!target) return null;
          return { target, isIntersecting } as IntersectionObserverEntry;
        })
        .filter((e): e is IntersectionObserverEntry => e !== null);
      if (entries.length > 0) {
        callback(entries, {} as IntersectionObserver);
      }
    },
  };
}

function installControllableResizeObserver(initialWidth: number, clientHeight = 600) {
  let cb: ResizeObserverCallback | null = null;
  const disconnect = vi.fn();

  Object.defineProperty(HTMLElement.prototype, 'clientWidth', {
    configurable: true,
    get() {
      return initialWidth;
    },
  });
  Object.defineProperty(HTMLElement.prototype, 'clientHeight', {
    configurable: true,
    get() {
      return clientHeight;
    },
  });

  class MockResizeObserver {
    constructor(callback: ResizeObserverCallback) {
      cb = callback;
    }
    observe() {}
    unobserve() {}
    disconnect() {
      disconnect();
    }
  }

  vi.stubGlobal('ResizeObserver', MockResizeObserver as unknown as typeof ResizeObserver);

  return {
    disconnect,
    trigger(width: number) {
      initialWidth = width;
      cb?.([{ contentRect: { width } } as ResizeObserverEntry], {} as ResizeObserver);
    },
  };
}

function deferred<T>() {
  let resolve!: (v: T) => void;
  let reject!: (e: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

function makeMockPdfDoc(options: {
  numPages: number;
  aspectForPage?: (pageNumber: number) => { w: number; h: number };
  onRender?: (pageNumber: number, viewport: { width: number; height: number }, canvas: HTMLCanvasElement) => { promise: Promise<void>; cancel?: () => void };
}) {
  const cleanupSpy = vi.fn();
  const destroyDocSpy = vi.fn();
  const destroyTaskSpy = vi.fn();
  const renderCancelSpies = new Map<number, ReturnType<typeof vi.fn>>();
  const renderedViewports: Array<{ pageNumber: number; width: number; height: number; canvas: HTMLCanvasElement }> = [];

  const getPage = vi.fn(async (pageNumber: number) => {
    const dim = options.aspectForPage?.(pageNumber) ?? { w: 100, h: 140 };
    return {
      pageNumber,
      getViewport: ({ scale }: { scale: number }) => ({ width: dim.w * scale, height: dim.h * scale }),
      cleanup: () => cleanupSpy(pageNumber),
      render: vi.fn(({ viewport, canvas }: { viewport: { width: number; height: number }; canvas: HTMLCanvasElement }) => {
        renderedViewports.push({ pageNumber, width: viewport.width, height: viewport.height, canvas });
        if (options.onRender) {
          return options.onRender(pageNumber, viewport, canvas);
        }
        const cancel = vi.fn();
        renderCancelSpies.set(pageNumber, cancel);
        return { promise: Promise.resolve(), cancel };
      }),
    };
  });

  const doc = {
    numPages: options.numPages,
    getPage,
    destroy: destroyDocSpy,
  };

  return {
    doc,
    loadingTask: { promise: Promise.resolve(doc), destroy: destroyTaskSpy },
    getPage,
    cleanupSpy,
    destroyDocSpy,
    destroyTaskSpy,
    renderCancelSpies,
    renderedViewports,
  };
}

function makePdfBuffer(bytes: number[] = [0x25, 0x50, 0x44, 0x46, 0x2d, 0x31, 0x2e, 0x37]): ArrayBuffer {
  return new Uint8Array(bytes).buffer;
}

describe('PdfLocalPreview', () => {
  const originalCreateObjectURL = URL.createObjectURL;
  const originalGetContext = HTMLCanvasElement.prototype.getContext;
  const originalDpr = Object.getOwnPropertyDescriptor(window, 'devicePixelRatio');
  const originalIO = globalThis.IntersectionObserver;
  const originalRO = globalThis.ResizeObserver;

  beforeEach(() => {
    vi.clearAllMocks();
    vi.resetModules();
    Object.defineProperty(URL, 'createObjectURL', {
      configurable: true,
      writable: true,
      value: vi.fn(() => 'blob:pdf-local-worker'),
    });
    HTMLCanvasElement.prototype.getContext = vi.fn(() => ({})) as unknown as typeof HTMLCanvasElement.prototype.getContext;
    Object.defineProperty(window, 'devicePixelRatio', { configurable: true, value: 1 });
  });

  afterEach(() => {
    cleanup();
    vi.unstubAllGlobals();
    Object.defineProperty(URL, 'createObjectURL', {
      configurable: true,
      writable: true,
      value: originalCreateObjectURL,
    });
    HTMLCanvasElement.prototype.getContext = originalGetContext;
    if (originalDpr) Object.defineProperty(window, 'devicePixelRatio', originalDpr);
    vi.stubGlobal('IntersectionObserver', originalIO);
    vi.stubGlobal('ResizeObserver', originalRO);
  });

  it('creates exact 54 [data-pdf-page-number] slots without duplicating onto canvases, renders pages 21 and 54, and uses localized total page count', async () => {
    const io = installMockIntersectionObserver();
    installControllableResizeObserver(400);
    const mock = makeMockPdfDoc({ numPages: 54 });
    pdfjsMocks.getDocument.mockReturnValue(mock.loadingTask);

    const { PdfLocalPreview } = await import('../../src/components/PdfLocalPreview.js');
    const { container, findByTestId } = render(<PdfLocalPreview data={makePdfBuffer()} />);

    const footer = await findByTestId('pdf-local-preview-page-count');
    expect(footer.textContent).toBe('office_preview.pdf_page_count:{"count":54}');
    expect(container.textContent).not.toContain('Showing 20 of 54 pages');

    // Jump directly to page 21 and page 54 via IntersectionObserver.
    await act(async () => {
      io.emit([
        { pageNumber: 21, isIntersecting: true },
        { pageNumber: 54, isIntersecting: true },
      ]);
    });

    await waitFor(() => {
      expect(container.querySelector('[data-pdf-page-number="21"] canvas')).not.toBeNull();
      expect(container.querySelector('[data-pdf-page-number="54"] canvas')).not.toBeNull();
    });
    // Selector count MUST stay strictly 1-to-1 with pdfDoc.numPages even after canvases mount.
    expect(container.querySelectorAll('[data-pdf-page-number]')).toHaveLength(54);
    expect(mock.cleanupSpy).toHaveBeenCalledWith(21);
    expect(mock.cleanupSpy).toHaveBeenCalledWith(54);
  });

  it('caps DPR at 2 even when window.devicePixelRatio is 3', async () => {
    Object.defineProperty(window, 'devicePixelRatio', { configurable: true, value: 3 });
    installMockIntersectionObserver();
    installControllableResizeObserver(300);
    const mock = makeMockPdfDoc({ numPages: 2 });
    pdfjsMocks.getDocument.mockReturnValue(mock.loadingTask);

    const { PdfLocalPreview } = await import('../../src/components/PdfLocalPreview.js');
    const { container } = render(<PdfLocalPreview data={makePdfBuffer()} />);

    await waitFor(() => {
      expect(container.querySelector('[data-pdf-page-number="1"] canvas')).not.toBeNull();
    });
    const canvas = container.querySelector('[data-pdf-page-number="1"] canvas') as HTMLCanvasElement;
    // width=300, DPR capped to 2 => backing store width=600 (not 900).
    expect(canvas.width).toBe(600);
    expect(canvas.style.width).toBe('300px');
  });

  it('evicts farthest offscreen canvases while preserving slot height, zeros backing store, and re-renders on re-entry', async () => {
    const io = installMockIntersectionObserver();
    installControllableResizeObserver(320);
    const mock = makeMockPdfDoc({ numPages: 12 });
    pdfjsMocks.getDocument.mockReturnValue(mock.loadingTask);

    const { PdfLocalPreview } = await import('../../src/components/PdfLocalPreview.js');
    const { container } = render(<PdfLocalPreview data={makePdfBuffer()} maxRenderedCanvases={3} />);

    await waitFor(() => {
      expect(container.querySelector('[data-pdf-page-number="1"] canvas')).not.toBeNull();
    });
    const slot1 = container.querySelector('[data-pdf-page-number="1"]') as HTMLDivElement;
    const savedHeight = slot1.style.height;
    const initialCanvas1 = container.querySelector('[data-pdf-page-number="1"] canvas') as HTMLCanvasElement;

    // Scroll far down so page 1 leaves viewport and pages 8, 10 enter.
    await act(async () => {
      io.emit([
        { pageNumber: 1, isIntersecting: false },
        { pageNumber: 2, isIntersecting: false },
        { pageNumber: 8, isIntersecting: true },
        { pageNumber: 10, isIntersecting: true },
      ]);
    });

    await waitFor(() => {
      expect(container.querySelector('[data-pdf-page-number="10"] canvas')).not.toBeNull();
      expect(container.querySelector('[data-pdf-page-number="1"] canvas')).toBeNull();
    });
    expect(container.querySelectorAll('canvas').length).toBeLessThanOrEqual(3);
    expect(initialCanvas1.width).toBe(0);
    expect(initialCanvas1.height).toBe(0);
    expect(slot1.style.height).toBe(savedHeight);

    // Re-entering page 1 re-renders it cleanly.
    await act(async () => {
      io.emit([
        { pageNumber: 8, isIntersecting: false },
        { pageNumber: 10, isIntersecting: false },
        { pageNumber: 1, isIntersecting: true },
      ]);
    });
    await waitFor(() => {
      expect(container.querySelector('[data-pdf-page-number="1"] canvas')).not.toBeNull();
    });
  });

  it('cancels active render tasks, zeros in-flight canvas backing store even when cancel rejects, and destroys loadingTask and pdfDoc on unmount', async () => {
    installMockIntersectionObserver();
    installControllableResizeObserver(320);
    const blockedRender = deferred<void>();
    const cancelSpy = vi.fn(() => {
      blockedRender.reject(new Error('Rendering cancelled'));
    });
    const mock = makeMockPdfDoc({
      numPages: 2,
      onRender: () => ({ promise: blockedRender.promise, cancel: cancelSpy }),
    });
    pdfjsMocks.getDocument.mockReturnValue(mock.loadingTask);

    const { PdfLocalPreview } = await import('../../src/components/PdfLocalPreview.js');
    const { unmount } = render(<PdfLocalPreview data={makePdfBuffer()} />);

    await waitFor(() => expect(mock.renderedViewports.length).toBeGreaterThanOrEqual(1));
    const inflightCanvas = mock.renderedViewports[0]!.canvas;
    expect(inflightCanvas.width).toBe(320);
    expect(inflightCanvas.height).toBe(448);

    unmount();

    expect(cancelSpy).toHaveBeenCalled();
    expect(inflightCanvas.width).toBe(0);
    expect(inflightCanvas.height).toBe(0);
    expect(mock.destroyTaskSpy).toHaveBeenCalled();
    expect(mock.destroyDocSpy).toHaveBeenCalled();

    // Let rejected cancellation settle without unhandled rejections.
    await new Promise((r) => setTimeout(r, 0));
  });

  it('shows localized error on corrupt PDF, 0-page PDF (no hardcoded English), and active-generation page render failure, and retries cleanly', async () => {
    installMockIntersectionObserver();
    installControllableResizeObserver(320);
    const goodMock = makeMockPdfDoc({ numPages: 2 });
    const zeroPageMock = makeMockPdfDoc({ numPages: 0 });
    const renderFailMock = makeMockPdfDoc({
      numPages: 2,
      onRender: () => ({ promise: Promise.reject(new Error('canvas decode boom')), cancel: vi.fn() }),
    });
    const seenLengths: number[] = [];

    pdfjsMocks.getDocument
      .mockImplementationOnce(({ data }: { data: Uint8Array }) => {
        seenLengths.push(data.byteLength);
        return { promise: Promise.reject(new Error('corrupt stream')), destroy: vi.fn() };
      })
      .mockImplementationOnce(({ data }: { data: Uint8Array }) => {
        seenLengths.push(data.byteLength);
        return zeroPageMock.loadingTask;
      })
      .mockImplementationOnce(({ data }: { data: Uint8Array }) => {
        seenLengths.push(data.byteLength);
        return renderFailMock.loadingTask;
      })
      .mockImplementationOnce(({ data }: { data: Uint8Array }) => {
        seenLengths.push(data.byteLength);
        return goodMock.loadingTask;
      });

    const source = makePdfBuffer([1, 2, 3, 4, 5, 6]);
    const { PdfLocalPreview } = await import('../../src/components/PdfLocalPreview.js');
    const { findByTestId, getByTestId, container } = render(<PdfLocalPreview data={source} />);

    // Attempt 1: corrupt PDF -> localized error & retry.
    const errEl = await findByTestId('pdf-local-preview-error');
    expect(errEl.textContent).toContain('office_preview.pdf_load_failed:{"error":"corrupt stream"}');
    expect(getByTestId('pdf-local-preview-retry').textContent).toBe('office_preview.pdf_retry');

    // Attempt 2: 0-page PDF -> dedicated localized key (zero hardcoded English text).
    fireEvent.click(getByTestId('pdf-local-preview-retry'));
    const emptyErrEl = await findByTestId('pdf-local-preview-error');
    expect(emptyErrEl.textContent).toContain('office_preview.pdf_empty');
    expect(emptyErrEl.textContent).not.toContain('empty PDF');

    // Attempt 3: current-generation page render failure -> localized error + retry (no silent blank page).
    fireEvent.click(getByTestId('pdf-local-preview-retry'));
    const renderErrEl = await findByTestId('pdf-local-preview-error');
    expect(renderErrEl.textContent).toContain('office_preview.pdf_load_failed:{"error":"canvas decode boom"}');
    expect(renderFailMock.renderedViewports[0]!.canvas.width).toBe(0);
    expect(renderFailMock.renderedViewports[0]!.canvas.height).toBe(0);

    // Attempt 4: intact copied bytes succeed and render page 1.
    fireEvent.click(getByTestId('pdf-local-preview-retry'));
    await waitFor(() => {
      expect(container.querySelector('[data-pdf-page-number="1"] canvas')).not.toBeNull();
    });
    expect(seenLengths).toEqual([6, 6, 6, 6]);
  });

  it('cancels stale in-flight renders on ResizeObserver width change, zeros stale canvas, and renders visible pages once at new width', async () => {
    installMockIntersectionObserver();
    const resize = installControllableResizeObserver(320);
    const blockedRender = deferred<void>();
    const cancelSpy = vi.fn(() => {
      blockedRender.reject(new Error('cancelled for resize'));
    });
    let renderCount = 0;

    const mock = makeMockPdfDoc({
      numPages: 2,
      onRender: () => {
        renderCount += 1;
        if (renderCount === 1) {
          return { promise: blockedRender.promise, cancel: cancelSpy };
        }
        return { promise: Promise.resolve(), cancel: vi.fn() };
      },
    });
    pdfjsMocks.getDocument.mockReturnValue(mock.loadingTask);

    const { PdfLocalPreview } = await import('../../src/components/PdfLocalPreview.js');
    const { container, queryByTestId } = render(<PdfLocalPreview data={makePdfBuffer()} />);

    await waitFor(() => expect(renderCount).toBe(1));
    const staleCanvas = mock.renderedViewports[0]!.canvas;
    resize.trigger(420);
    await new Promise((r) => setTimeout(r, 180));

    await waitFor(() => {
      const c1 = container.querySelector('[data-pdf-page-number="1"] canvas') as HTMLCanvasElement | null;
      expect(c1?.style.width).toBe('420px');
    });
    expect(cancelSpy).toHaveBeenCalled();
    expect(staleCanvas.width).toBe(0);
    expect(staleCanvas.height).toBe(0);
    expect(queryByTestId('pdf-local-preview-error')).toBeNull();
    expect(container.querySelectorAll('[data-pdf-page-number="1"] canvas')).toHaveLength(1);
  });

  it.each([18, 2, 1])(
    'keeps initial viewport rendered without IntersectionObserver, scrolls to page 25, and recovers page 1 on scroll back (maxRenderedCanvases=%i)',
    async (maxRenderedCanvases) => {
      vi.stubGlobal('IntersectionObserver', undefined as unknown as typeof IntersectionObserver);
      installControllableResizeObserver(320, 600);
      const mock = makeMockPdfDoc({ numPages: 25 });
      pdfjsMocks.getDocument.mockReturnValue(mock.loadingTask);

      const { PdfLocalPreview } = await import('../../src/components/PdfLocalPreview.js');
      const { container, getByTestId } = render(
        <PdfLocalPreview data={makePdfBuffer()} maxRenderedCanvases={maxRenderedCanvases} />,
      );

      // Initial viewport at scrollTop=0 MUST keep page 1 mounted (not evicted by scanning all 25 pages).
      await waitFor(() => {
        expect(container.querySelector('[data-pdf-page-number="1"] canvas')).not.toBeNull();
      });
      await new Promise((r) => setTimeout(r, 30));
      expect(container.querySelector('[data-pdf-page-number="1"] canvas')).not.toBeNull();
      expect(container.querySelector('[data-pdf-page-number="25"] canvas')).toBeNull();
      expect(container.querySelectorAll('[data-pdf-page-number]')).toHaveLength(25);
      expect(container.querySelectorAll('canvas').length).toBeLessThanOrEqual(maxRenderedCanvases);

      // Jump to bottom (page 25) -> visible page 25 renders even when buffer quota would otherwise fill maxRenderedCanvases.
      const scroller = getByTestId('pdf-local-preview');
      scroller.scrollTop = 24 * 456;
      fireEvent.scroll(scroller);
      await waitFor(() => {
        expect(container.querySelector('[data-pdf-page-number="25"] canvas')).not.toBeNull();
      });
      expect(container.querySelectorAll('canvas').length).toBeLessThanOrEqual(maxRenderedCanvases);

      // Scroll back to top -> page 1 recovers cleanly.
      scroller.scrollTop = 0;
      fireEvent.scroll(scroller);
      await waitFor(() => {
        expect(container.querySelector('[data-pdf-page-number="1"] canvas')).not.toBeNull();
      });
      expect(container.querySelectorAll('canvas').length).toBeLessThanOrEqual(maxRenderedCanvases);
    },
  );

  it('has all office_preview.pdf_* keys in exact parity across all 7 locales', () => {
    const localesDir = path.resolve(__dirname, '../../src/i18n/locales');
    const locales = ['en', 'zh-CN', 'zh-TW', 'es', 'ru', 'ja', 'ko'];
    const requiredKeys = ['pdf_page_count', 'pdf_load_failed', 'pdf_retry', 'pdf_empty'];
    for (const locale of locales) {
      const json = JSON.parse(fs.readFileSync(path.join(localesDir, `${locale}.json`), 'utf8')) as {
        office_preview?: Record<string, string>;
      };
      for (const key of requiredKeys) {
        expect(typeof json.office_preview?.[key], `${locale}: office_preview.${key}`).toBe('string');
        expect(json.office_preview?.[key]?.trim().length).toBeGreaterThan(0);
      }
    }
  });
});
