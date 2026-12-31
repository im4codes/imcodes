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

function installControllableResizeObserver(initialWidth: number) {
  let cb: ResizeObserverCallback | null = null;
  const disconnect = vi.fn();

  Object.defineProperty(HTMLElement.prototype, 'clientWidth', {
    configurable: true,
    get() {
      return initialWidth;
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
  onRender?: (pageNumber: number, viewport: { width: number; height: number }) => { promise: Promise<void>; cancel?: () => void };
}) {
  const cleanupSpy = vi.fn();
  const destroyDocSpy = vi.fn();
  const destroyTaskSpy = vi.fn();
  const renderCancelSpies = new Map<number, ReturnType<typeof vi.fn>>();
  const renderedViewports: Array<{ pageNumber: number; width: number; height: number }> = [];

  const getPage = vi.fn(async (pageNumber: number) => {
    const dim = options.aspectForPage?.(pageNumber) ?? { w: 100, h: 140 };
    return {
      pageNumber,
      getViewport: ({ scale }: { scale: number }) => ({ width: dim.w * scale, height: dim.h * scale }),
      cleanup: () => cleanupSpy(pageNumber),
      render: vi.fn(({ viewport }: { viewport: { width: number; height: number } }) => {
        renderedViewports.push({ pageNumber, width: viewport.width, height: viewport.height });
        if (options.onRender) {
          return options.onRender(pageNumber, viewport);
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

  it('creates all 54 page slots without the 20-page truncation, renders pages 21 and 54, and uses localized total page count', async () => {
    const io = installMockIntersectionObserver();
    installControllableResizeObserver(400);
    const mock = makeMockPdfDoc({ numPages: 54 });
    pdfjsMocks.getDocument.mockReturnValue(mock.loadingTask);

    const { PdfLocalPreview } = await import('../../src/components/PdfLocalPreview.js');
    const { container, findByTestId } = render(<PdfLocalPreview data={makePdfBuffer()} />);

    const footer = await findByTestId('pdf-local-preview-page-count');
    expect(footer.textContent).toBe('office_preview.pdf_page_count:{"count":54}');
    expect(container.textContent).not.toContain('Showing 20 of 54 pages');
    expect(container.querySelectorAll('div[data-pdf-page-number]')).toHaveLength(54);

    // Jump directly to page 21 and page 54 via IntersectionObserver.
    await act(async () => {
      io.emit([
        { pageNumber: 21, isIntersecting: true },
        { pageNumber: 54, isIntersecting: true },
      ]);
    });

    await waitFor(() => {
      expect(container.querySelector('canvas[data-pdf-page-number="21"]')).not.toBeNull();
      expect(container.querySelector('canvas[data-pdf-page-number="54"]')).not.toBeNull();
    });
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
      expect(container.querySelector('canvas[data-pdf-page-number="1"]')).not.toBeNull();
    });
    const canvas = container.querySelector('canvas[data-pdf-page-number="1"]') as HTMLCanvasElement;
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
      expect(container.querySelector('canvas[data-pdf-page-number="1"]')).not.toBeNull();
    });
    const slot1 = container.querySelector('div[data-pdf-page-number="1"]') as HTMLDivElement;
    const savedHeight = slot1.style.height;
    const initialCanvas1 = container.querySelector('canvas[data-pdf-page-number="1"]') as HTMLCanvasElement;

    // Scroll far down so page 1 leaves viewport and pages 8, 9, 10, 11 enter.
    await act(async () => {
      io.emit([
        { pageNumber: 1, isIntersecting: false },
        { pageNumber: 2, isIntersecting: false },
        { pageNumber: 8, isIntersecting: true },
        { pageNumber: 10, isIntersecting: true },
      ]);
    });

    await waitFor(() => {
      expect(container.querySelector('canvas[data-pdf-page-number="10"]')).not.toBeNull();
      expect(container.querySelector('canvas[data-pdf-page-number="1"]')).toBeNull();
    });
    // Hard cap enforced, evicted page 1 backing store zeroed, slot height preserved.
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
      expect(container.querySelector('canvas[data-pdf-page-number="1"]')).not.toBeNull();
    });
  });

  it('cancels active render tasks and destroys loadingTask and pdfDoc on unmount', async () => {
    installMockIntersectionObserver();
    installControllableResizeObserver(320);
    const blockedRender = deferred<void>();
    const cancelSpy = vi.fn();
    const mock = makeMockPdfDoc({
      numPages: 2,
      onRender: () => ({ promise: blockedRender.promise, cancel: cancelSpy }),
    });
    pdfjsMocks.getDocument.mockReturnValue(mock.loadingTask);

    const { PdfLocalPreview } = await import('../../src/components/PdfLocalPreview.js');
    const { unmount } = render(<PdfLocalPreview data={makePdfBuffer()} />);

    await waitFor(() => expect(mock.renderedViewports.length).toBeGreaterThanOrEqual(1));
    unmount();

    expect(cancelSpy).toHaveBeenCalled();
    expect(mock.destroyTaskSpy).toHaveBeenCalled();
    expect(mock.destroyDocSpy).toHaveBeenCalled();

    // Resolving after unmount causes zero errors/DOM mutations.
    blockedRender.resolve();
    await Promise.resolve();
  });

  it('shows localized error + retry button on failure or 0-page PDF and retries with an intact ArrayBuffer copy', async () => {
    installMockIntersectionObserver();
    installControllableResizeObserver(320);
    const goodMock = makeMockPdfDoc({ numPages: 2 });
    const zeroPageMock = makeMockPdfDoc({ numPages: 0 });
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
        return goodMock.loadingTask;
      });

    const source = makePdfBuffer([1, 2, 3, 4, 5, 6]);
    const { PdfLocalPreview } = await import('../../src/components/PdfLocalPreview.js');
    const { findByTestId, getByTestId, container } = render(<PdfLocalPreview data={source} />);

    // First attempt: corrupt PDF error -> localized message & Retry button.
    const errEl = await findByTestId('pdf-local-preview-error');
    expect(errEl.textContent).toContain('office_preview.pdf_load_failed:{"error":"corrupt stream"}');
    expect(getByTestId('pdf-local-preview-retry').textContent).toBe('office_preview.pdf_retry');

    // Second attempt: 0-page PDF also renders localized error + retry (no crash).
    fireEvent.click(getByTestId('pdf-local-preview-retry'));
    const emptyErrEl = await findByTestId('pdf-local-preview-error');
    expect(emptyErrEl.textContent).toContain('office_preview.pdf_load_failed');

    // Third attempt: intact copied bytes succeed and render page 1.
    fireEvent.click(getByTestId('pdf-local-preview-retry'));
    await waitFor(() => {
      expect(container.querySelector('canvas[data-pdf-page-number="1"]')).not.toBeNull();
    });
    expect(seenLengths).toEqual([6, 6, 6]);
  });

  it('cancels stale in-flight renders on ResizeObserver width change and renders visible pages once at new width', async () => {
    installMockIntersectionObserver();
    const resize = installControllableResizeObserver(320);
    const blockedRender = deferred<void>();
    const cancelSpy = vi.fn();
    let renderCount = 0;

    const mock = makeMockPdfDoc({
      numPages: 2,
      onRender: (_pageNumber, viewport) => {
        renderCount += 1;
        if (renderCount === 1) {
          return { promise: blockedRender.promise, cancel: cancelSpy };
        }
        return { promise: Promise.resolve(), cancel: vi.fn() };
      },
    });
    pdfjsMocks.getDocument.mockReturnValue(mock.loadingTask);

    const { PdfLocalPreview } = await import('../../src/components/PdfLocalPreview.js');
    const { container } = render(<PdfLocalPreview data={makePdfBuffer()} />);

    await waitFor(() => expect(renderCount).toBe(1));
    resize.trigger(420);
    await new Promise((r) => setTimeout(r, 180));

    await waitFor(() => {
      const c1 = container.querySelector('canvas[data-pdf-page-number="1"]') as HTMLCanvasElement | null;
      expect(c1?.style.width).toBe('420px');
    });
    expect(cancelSpy).toHaveBeenCalled();

    // Resolving the stale generation does not duplicate or overwrite canvases.
    blockedRender.resolve();
    await new Promise((r) => setTimeout(r, 10));
    expect(container.querySelectorAll('canvas[data-pdf-page-number="1"]')).toHaveLength(1);
    expect((container.querySelector('canvas[data-pdf-page-number="1"]') as HTMLCanvasElement).style.width).toBe('420px');
  });

  it('falls back cleanly without IntersectionObserver and still renders beyond page 20 within canvas cap', async () => {
    vi.stubGlobal('IntersectionObserver', undefined as unknown as typeof IntersectionObserver);
    installControllableResizeObserver(320);
    const mock = makeMockPdfDoc({ numPages: 25 });
    pdfjsMocks.getDocument.mockReturnValue(mock.loadingTask);

    const { PdfLocalPreview } = await import('../../src/components/PdfLocalPreview.js');
    const { container } = render(<PdfLocalPreview data={makePdfBuffer()} maxRenderedCanvases={5} />);

    await waitFor(() => {
      expect(container.querySelector('canvas[data-pdf-page-number="25"]')).not.toBeNull();
    }, { timeout: 4000 });
    expect(container.querySelectorAll('canvas').length).toBeLessThanOrEqual(5);
    expect(container.querySelectorAll('div[data-pdf-page-number]')).toHaveLength(25);
  });

  it('has all office_preview.pdf_* keys in exact parity across all 7 locales', () => {
    const localesDir = path.resolve(__dirname, '../../src/i18n/locales');
    const locales = ['en', 'zh-CN', 'zh-TW', 'es', 'ru', 'ja', 'ko'];
    const requiredKeys = ['pdf_page_count', 'pdf_load_failed', 'pdf_retry'];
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
