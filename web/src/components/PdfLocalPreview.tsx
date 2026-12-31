import { useEffect, useRef, useState } from 'preact/hooks';
import { useTranslation } from 'react-i18next';
import { scaledCssFontPx } from '../global-font.js';

export const PDF_LOCAL_PREVIEW_MAX_RENDERED_CANVASES = 18;
const PDF_RESIZE_DEBOUNCE_MS = 150;
const PDF_RESIZE_THRESHOLD_PX = 6;
const PDF_DEFAULT_ASPECT_RATIO = 1.414;
const PDF_OBSERVER_ROOT_MARGIN = '800px 0px';

let pdfWorkerBlobUrl: string | null = null;
let pdfWorkerSrcPromise: Promise<string> | null = null;

export function getPdfWorkerSrc(): Promise<string> {
  if (pdfWorkerBlobUrl) return Promise.resolve(pdfWorkerBlobUrl);
  if (!pdfWorkerSrcPromise) {
    pdfWorkerSrcPromise = (async () => {
      if (
        typeof Blob === 'undefined'
        || typeof URL === 'undefined'
        || typeof URL.createObjectURL !== 'function'
      ) {
        throw new Error('PDF worker Blob URLs are unavailable in this browser');
      }
      const { default: pdfWorkerSource } = await import('pdfjs-dist/build/pdf.worker.min.mjs?raw');
      pdfWorkerBlobUrl = URL.createObjectURL(new Blob([pdfWorkerSource], { type: 'text/javascript' }));
      return pdfWorkerBlobUrl;
    })().catch((err) => {
      pdfWorkerSrcPromise = null;
      throw err;
    });
  }
  return pdfWorkerSrcPromise;
}

interface PdfViewportLike {
  width: number;
  height: number;
}

interface PdfRenderTaskLike {
  promise: Promise<unknown>;
  cancel?: () => void;
}

interface PdfPageLike {
  getViewport: (params: { scale: number }) => PdfViewportLike;
  render: (params: Record<string, unknown>) => PdfRenderTaskLike;
  cleanup?: () => void;
}

interface PdfDocumentLike {
  numPages: number;
  getPage: (pageNumber: number) => Promise<PdfPageLike>;
  destroy?: () => unknown;
}

interface PdfLoadingTaskLike {
  promise: Promise<PdfDocumentLike>;
  destroy?: () => unknown;
}

export interface PdfLocalPreviewProps {
  data: ArrayBuffer;
  /** Optional cap on simultaneously mounted page canvases (primarily for deterministic testing). */
  maxRenderedCanvases?: number;
}

function safeCancelRenderTask(task: PdfRenderTaskLike | undefined): void {
  if (!task || typeof task.cancel !== 'function') return;
  try {
    task.cancel();
  } catch {
    // Best-effort cancellation during resize/eviction/unmount.
  }
}

function safeCleanupPage(page: PdfPageLike | null | undefined): void {
  if (!page || typeof page.cleanup !== 'function') return;
  try {
    page.cleanup();
  } catch {
    // Best-effort PDF.js resource cleanup.
  }
}

function safeDestroy(target: { destroy?: () => unknown } | null | undefined): void {
  if (!target || typeof target.destroy !== 'function') return;
  try {
    const result = target.destroy();
    if (result && typeof (result as Promise<unknown>).catch === 'function') {
      void (result as Promise<unknown>).catch(() => {});
    }
  } catch {
    // Ignore teardown errors from already-destroyed PDF handles.
  }
}

function releaseCanvas(canvas: HTMLCanvasElement): void {
  canvas.width = 0;
  canvas.height = 0;
  canvas.remove();
}

function computeAspectRatio(viewport: PdfViewportLike | null | undefined): number {
  if (!viewport || !Number.isFinite(viewport.width) || !Number.isFinite(viewport.height) || viewport.width <= 0 || viewport.height <= 0) {
    return PDF_DEFAULT_ASPECT_RATIO;
  }
  return viewport.height / viewport.width;
}

export function PdfLocalPreview({
  data,
  maxRenderedCanvases = PDF_LOCAL_PREVIEW_MAX_RENDERED_CANVASES,
}: PdfLocalPreviewProps) {
  const { t } = useTranslation();
  const scrollContainerRef = useRef<HTMLDivElement>(null);
  const pagesHostRef = useRef<HTMLDivElement>(null);
  const [error, setError] = useState<string | null>(null);
  const [pageCount, setPageCount] = useState<number>(0);
  const [retryKey, setRetryKey] = useState(0);

  useEffect(() => {
    const scrollContainer = scrollContainerRef.current;
    const pagesHost = pagesHostRef.current;
    if (!scrollContainer || !pagesHost) return;
    const containerEl: HTMLDivElement = scrollContainer;
    const hostEl: HTMLDivElement = pagesHost;

    const canvasCap = Math.max(1, Math.floor(maxRenderedCanvases));
    let cancelled = false;
    let renderGeneration = 0;
    let loadingTask: PdfLoadingTaskLike | null = null;
    let pdfDoc: PdfDocumentLike | null = null;
    let cachedFirstPage: PdfPageLike | null = null;
    let defaultAspectRatio = PDF_DEFAULT_ASPECT_RATIO;
    let lastWidth = 0;
    let resizeTimer: ReturnType<typeof setTimeout> | undefined;
    let intersectionObserver: IntersectionObserver | null = null;
    let scrollListener: (() => void) | null = null;
    let activeDrainGeneration = 0;
    let useSeq = 0;

    const pageSlots = new Map<number, HTMLDivElement>();
    const pageAspectRatios = new Map<number, number>();
    const mountedCanvases = new Map<number, { canvas: HTMLCanvasElement; lastUsedAt: number }>();
    const activeRenderTasks = new Map<number, PdfRenderTaskLike>();
    const intersectingPages = new Set<number>();
    const renderQueue: number[] = [];
    const queuedPages = new Set<number>();

    const hasIntersectionObserver = typeof IntersectionObserver === 'function';

    function releaseAllCanvases(): void {
      for (const [, task] of activeRenderTasks) {
        safeCancelRenderTask(task);
      }
      activeRenderTasks.clear();
      for (const [, entry] of mountedCanvases) {
        releaseCanvas(entry.canvas);
      }
      mountedCanvases.clear();
    }

    function clearQueue(): void {
      renderQueue.length = 0;
      queuedPages.clear();
    }

    function applySlotDimensions(pageNumber: number, width: number): void {
      const slot = pageSlots.get(pageNumber);
      if (!slot) return;
      const ratio = pageAspectRatios.get(pageNumber) ?? defaultAspectRatio;
      slot.style.width = `${width}px`;
      slot.style.height = `${Math.max(1, Math.round(width * ratio))}px`;
    }

    function buildPageSlots(numPages: number, width: number): void {
      hostEl.innerHTML = '';
      pageSlots.clear();
      for (let i = 1; i <= numPages; i += 1) {
        const slot = document.createElement('div');
        slot.dataset.pdfPageNumber = String(i);
        slot.style.position = 'relative';
        slot.style.width = `${width}px`;
        const ratio = pageAspectRatios.get(i) ?? defaultAspectRatio;
        slot.style.height = `${Math.max(1, Math.round(width * ratio))}px`;
        slot.style.marginBottom = '8px';
        slot.style.borderRadius = '2px';
        slot.style.boxShadow = '0 1px 4px rgba(0,0,0,0.3)';
        slot.style.background = 'var(--light-bg-subtle, rgba(148,163,184,0.08))';
        slot.style.overflow = 'hidden';
        hostEl.appendChild(slot);
        pageSlots.set(i, slot);
      }
    }

    function pickAnchorPage(fallbackTarget: number): number {
      if (intersectingPages.size === 0) return fallbackTarget;
      let sum = 0;
      for (const p of intersectingPages) sum += p;
      return sum / intersectingPages.size;
    }

    function evictIfNeeded(targetPage: number): void {
      while (mountedCanvases.size >= canvasCap) {
        const anchor = pickAnchorPage(targetPage);
        let candidates: Array<[number, { canvas: HTMLCanvasElement; lastUsedAt: number }]> = [];
        for (const entry of mountedCanvases.entries()) {
          if (entry[0] === targetPage) continue;
          if (!intersectingPages.has(entry[0])) candidates.push(entry);
        }
        if (candidates.length === 0) {
          for (const entry of mountedCanvases.entries()) {
            if (entry[0] === targetPage) continue;
            candidates.push(entry);
          }
        }
        if (candidates.length === 0) break;
        candidates.sort((a, b) => {
          const distDiff = Math.abs(b[0] - anchor) - Math.abs(a[0] - anchor);
          if (distDiff !== 0) return distDiff;
          return a[1].lastUsedAt - b[1].lastUsedAt;
        });
        const [evictPageNum, evictEntry] = candidates[0]!;
        const inflight = activeRenderTasks.get(evictPageNum);
        if (inflight) {
          safeCancelRenderTask(inflight);
          activeRenderTasks.delete(evictPageNum);
        }
        releaseCanvas(evictEntry.canvas);
        mountedCanvases.delete(evictPageNum);
      }
    }

    function enqueuePage(pageNumber: number, highPriority = false): void {
      if (!pdfDoc || pageNumber < 1 || pageNumber > pdfDoc.numPages) return;
      const existing = mountedCanvases.get(pageNumber);
      if (existing) {
        existing.lastUsedAt = ++useSeq;
        return;
      }
      if (queuedPages.has(pageNumber)) return;
      queuedPages.add(pageNumber);
      if (highPriority) {
        renderQueue.unshift(pageNumber);
      } else {
        renderQueue.push(pageNumber);
      }
    }

    function enqueueWithNeighbors(pageNumber: number, highPriority = false): void {
      if (!pdfDoc) return;
      enqueuePage(pageNumber, highPriority);
      enqueuePage(pageNumber + 1, false);
      enqueuePage(pageNumber - 1, false);
    }

    async function renderSinglePage(pageNumber: number, width: number, generation: number): Promise<void> {
      if (cancelled || generation !== renderGeneration || !pdfDoc || width < 10) return;
      const slot = pageSlots.get(pageNumber);
      if (!slot) return;
      if (mountedCanvases.has(pageNumber)) return;

      let page: PdfPageLike | null = null;
      let reusedFirstPage = false;
      try {
        if (pageNumber === 1 && cachedFirstPage) {
          page = cachedFirstPage;
          cachedFirstPage = null;
          reusedFirstPage = true;
        } else {
          page = await pdfDoc.getPage(pageNumber);
        }
        if (cancelled || generation !== renderGeneration) {
          if (page && !reusedFirstPage) safeCleanupPage(page);
          return;
        }

        const baseViewport = page.getViewport({ scale: 1 });
        const ratio = computeAspectRatio(baseViewport);
        const prevRatio = pageAspectRatios.get(pageNumber);
        if (prevRatio === undefined || Math.abs(ratio - prevRatio) > 0.005) {
          pageAspectRatios.set(pageNumber, ratio);
          applySlotDimensions(pageNumber, width);
        }

        // Cap DPR at 2 to prevent 3x Retina canvas memory blow-up on iOS WKWebView.
        const dpr = Math.min((typeof window !== 'undefined' ? window.devicePixelRatio : 1) || 1, 2);
        const scale = (width / baseViewport.width) * dpr;
        const viewport = page.getViewport({ scale });

        const canvas = document.createElement('canvas');
        canvas.dataset.pdfPageNumber = String(pageNumber);
        canvas.width = viewport.width;
        canvas.height = viewport.height;
        canvas.style.width = `${width}px`;
        canvas.style.height = `${Math.max(1, Math.round(viewport.height / dpr))}px`;
        canvas.style.display = 'block';

        const ctx = canvas.getContext('2d');
        if (!ctx) {
          releaseCanvas(canvas);
          safeCleanupPage(page);
          return;
        }

        const renderTask = page.render({ canvasContext: ctx, viewport, canvas });
        activeRenderTasks.set(pageNumber, renderTask);
        await renderTask.promise;
        if (activeRenderTasks.get(pageNumber) === renderTask) {
          activeRenderTasks.delete(pageNumber);
        }
        if (cancelled || generation !== renderGeneration) {
          releaseCanvas(canvas);
          safeCleanupPage(page);
          return;
        }

        // Evict farthest non-intersecting offscreen canvases before mounting this one.
        evictIfNeeded(pageNumber);
        slot.innerHTML = '';
        slot.appendChild(canvas);
        mountedCanvases.set(pageNumber, { canvas, lastUsedAt: ++useSeq });
        safeCleanupPage(page);
      } catch {
        if (page) safeCleanupPage(page);
        // Cancelled or failed individual page render is ignored when superseded/unmounted.
      }
    }

    function drainQueue(width: number, generation: number): void {
      if (activeDrainGeneration === generation || cancelled || generation !== renderGeneration || !pdfDoc) return;
      activeDrainGeneration = generation;
      void (async () => {
        try {
          while (!cancelled && generation === renderGeneration && renderQueue.length > 0) {
            const pageNumber = renderQueue.shift()!;
            queuedPages.delete(pageNumber);
            await renderSinglePage(pageNumber, width, generation);
          }
        } finally {
          if (activeDrainGeneration === generation) {
            activeDrainGeneration = 0;
            if (!cancelled && generation === renderGeneration && renderQueue.length > 0) {
              drainQueue(width, generation);
            }
          }
        }
      })();
    }

    function startRenderPass(width: number): void {
      if (cancelled || !pdfDoc || width < 10) return;
      renderGeneration += 1;
      const generation = renderGeneration;
      clearQueue();
      releaseAllCanvases();
      for (let i = 1; i <= pdfDoc.numPages; i += 1) {
        applySlotDimensions(i, width);
      }

      if (hasIntersectionObserver && intersectingPages.size > 0) {
        const sorted = Array.from(intersectingPages).sort((a, b) => a - b);
        for (const p of sorted) {
          enqueueWithNeighbors(p, false);
        }
      } else if (hasIntersectionObserver) {
        enqueueWithNeighbors(1, true);
      } else {
        for (let i = 1; i <= pdfDoc.numPages; i += 1) {
          enqueuePage(i, false);
        }
      }
      drainQueue(width, generation);
    }

    function setupObservers(numPages: number): void {
      if (hasIntersectionObserver) {
        intersectionObserver?.disconnect();
        intersectionObserver = new IntersectionObserver(
          (entries) => {
            if (cancelled || !pdfDoc) return;
            const currentWidth = lastWidth || containerEl.clientWidth;
            let addedAny = false;
            for (const entry of entries) {
              const target = entry.target as HTMLElement;
              const pageNumber = Number(target.dataset.pdfPageNumber);
              if (!Number.isInteger(pageNumber) || pageNumber < 1 || pageNumber > numPages) continue;
              if (entry.isIntersecting) {
                intersectingPages.add(pageNumber);
                enqueueWithNeighbors(pageNumber, true);
                addedAny = true;
              } else {
                intersectingPages.delete(pageNumber);
              }
            }
            if (addedAny && currentWidth >= 10) {
              drainQueue(currentWidth, renderGeneration);
            }
          },
          { root: scrollContainer, rootMargin: PDF_OBSERVER_ROOT_MARGIN, threshold: 0 },
        );
        for (const slot of pageSlots.values()) {
          intersectionObserver.observe(slot);
        }
      } else {
        scrollListener = () => {
          if (cancelled || !pdfDoc || lastWidth < 10) return;
          const slotHeight = Math.max(1, Math.round(lastWidth * defaultAspectRatio)) + 8;
          const visibleStart = Math.max(1, Math.floor(containerEl.scrollTop / slotHeight) + 1);
          const visibleCount = Math.max(1, Math.ceil((containerEl.clientHeight || 600) / slotHeight) + 1);
          const visibleEnd = Math.min(numPages, visibleStart + visibleCount);
          intersectingPages.clear();
          for (let p = visibleStart; p <= visibleEnd; p += 1) {
            intersectingPages.add(p);
            enqueuePage(p, true);
          }
          drainQueue(lastWidth, renderGeneration);
        };
        containerEl.addEventListener('scroll', scrollListener, { passive: true });
      }
    }

    // Load PDF once using a safe copy so retries/remounts never fail on a detached ArrayBuffer.
    (async () => {
      try {
        const pdfjsLib = await import('pdfjs-dist');
        const workerSrc = await getPdfWorkerSrc();
        if (cancelled) return;
        pdfjsLib.GlobalWorkerOptions.workerSrc = workerSrc;
        const safeBytes = new Uint8Array(data).slice();
        loadingTask = pdfjsLib.getDocument({ data: safeBytes }) as unknown as PdfLoadingTaskLike;
        const loadedDoc = await loadingTask.promise;
        if (cancelled) {
          safeDestroy(loadedDoc);
          return;
        }
        pdfDoc = loadedDoc;
        if (!pdfDoc.numPages || pdfDoc.numPages <= 0) {
          setError('empty PDF (0 pages)');
          return;
        }

        // Reuse the first page fetch for aspect-ratio sizing and initial paint.
        const firstPage = await pdfDoc.getPage(1);
        if (cancelled) {
          safeCleanupPage(firstPage);
          safeDestroy(pdfDoc);
          pdfDoc = null;
          return;
        }
        cachedFirstPage = firstPage;
        defaultAspectRatio = computeAspectRatio(firstPage.getViewport({ scale: 1 }));
        pageAspectRatios.set(1, defaultAspectRatio);

        setPageCount(pdfDoc.numPages);
        const initialWidth = Math.floor(scrollContainer.clientWidth);
        buildPageSlots(pdfDoc.numPages, Math.max(0, initialWidth));
        setupObservers(pdfDoc.numPages);

        if (initialWidth >= 10) {
          lastWidth = initialWidth;
          startRenderPass(initialWidth);
        }
      } catch (e) {
        if (!cancelled) {
          setError(e instanceof Error ? e.message : String(e));
        }
      }
    })();

    const resizeObserver = typeof ResizeObserver === 'function'
      ? new ResizeObserver(([entry]) => {
          const w = Math.floor(entry.contentRect.width);
          if (w < 10 || Math.abs(w - lastWidth) < PDF_RESIZE_THRESHOLD_PX) return;
          lastWidth = w;
          clearTimeout(resizeTimer);
          resizeTimer = setTimeout(() => {
            if (cancelled || !pdfDoc) return;
            startRenderPass(w);
          }, PDF_RESIZE_DEBOUNCE_MS);
        })
      : null;
    resizeObserver?.observe(scrollContainer);

    return () => {
      cancelled = true;
      renderGeneration += 1;
      clearQueue();
      resizeObserver?.disconnect();
      intersectionObserver?.disconnect();
      if (scrollListener) {
        scrollContainer.removeEventListener('scroll', scrollListener);
      }
      clearTimeout(resizeTimer);
      releaseAllCanvases();
      if (cachedFirstPage) {
        safeCleanupPage(cachedFirstPage);
        cachedFirstPage = null;
      }
      safeDestroy(loadingTask);
      loadingTask = null;
      safeDestroy(pdfDoc);
      pdfDoc = null;
    };
  }, [data, retryKey, maxRenderedCanvases]);

  if (error) {
    return (
      <div style={{ padding: 24, textAlign: 'center' }} data-testid="pdf-local-preview-error">
        <div style={{ color: 'var(--light-danger, #f87171)', marginBottom: 12, fontSize: 13 }}>
          {t('office_preview.pdf_load_failed', { error })}
        </div>
        <button
          type="button"
          data-testid="pdf-local-preview-retry"
          onClick={() => {
            setError(null);
            setPageCount(0);
            setRetryKey((k) => k + 1);
          }}
          style={{
            padding: '6px 16px',
            background: 'var(--light-bg-subtle, rgba(255, 255, 255, 0.08))',
            color: 'var(--light-text, #e2e8f0)',
            border: '1px solid var(--light-border, rgba(255, 255, 255, 0.14))',
            borderRadius: 4,
            cursor: 'pointer',
            fontSize: 12,
          }}
        >
          {t('office_preview.pdf_retry')}
        </button>
      </div>
    );
  }

  return (
    <div
      ref={scrollContainerRef}
      data-testid="pdf-local-preview"
      style={{ overflow: 'auto', width: '100%', height: '100%' }}
    >
      <div ref={pagesHostRef} />
      {pageCount > 0 && (
        <div
          data-testid="pdf-local-preview-page-count"
          style={{
            textAlign: 'center',
            color: 'var(--light-text-muted, #64748b)',
            padding: 12,
            fontSize: scaledCssFontPx(12),
          }}
        >
          {t('office_preview.pdf_page_count', { count: pageCount })}
        </div>
      )}
    </div>
  );
}
