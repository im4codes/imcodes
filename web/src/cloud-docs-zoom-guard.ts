/**
 * Prevents browser-level page zoom (Ctrl/Cmd + wheel, trackpad pinch, legacy Firefox scroll zoom,
 * Safari gesture events, and Ctrl/Cmd + +/-/0 shortcuts) triggered inside Cloud Docs / OfficePreview
 * from propagating to outer page zoom in Firefox and other browsers, while letting inner editor
 * handlers (such as ONLYOFFICE's canvas zoom) handle events first in same-origin iframes.
 */

const ZOOM_KEYS = new Set(['+', '=', '-', '_', '0']);
const ZOOM_CODES = new Set([
  'Equal',
  'Minus',
  'Digit0',
  'NumpadAdd',
  'NumpadSubtract',
  'Numpad0',
]);

type ScrollZoomEvent = Event & { ctrlKey?: boolean; metaKey?: boolean };

export function isBrowserZoomKeyEvent(e: KeyboardEvent): boolean {
  if (!(e.ctrlKey || e.metaKey) || e.altKey) return false;
  return ZOOM_KEYS.has(e.key) || ZOOM_CODES.has(e.code);
}

function isScrollZoomEvent(e: Event): boolean {
  const scrollEv = e as ScrollZoomEvent;
  return Boolean(scrollEv.ctrlKey || scrollEv.metaKey);
}

function safeRun(fn: () => void): void {
  try {
    fn();
  } catch {
    // Fail soft if a target document/frame transitioned cross-origin or detached before cleanup.
  }
}

function attachZoomListeners(
  target: EventTarget,
  options: { stopPropagation: boolean },
): () => void {
  const onWheel = (e: Event) => {
    if (!isScrollZoomEvent(e)) return;
    e.preventDefault();
    if (options.stopPropagation) e.stopPropagation();
  };
  const onGesture = (e: Event) => {
    e.preventDefault();
    if (options.stopPropagation) e.stopPropagation();
  };
  const onKeyDown = (e: Event) => {
    if (!isBrowserZoomKeyEvent(e as KeyboardEvent)) return;
    e.preventDefault();
    if (options.stopPropagation) e.stopPropagation();
  };

  const listenerOpts: AddEventListenerOptions = { passive: false, capture: false };
  target.addEventListener('wheel', onWheel, listenerOpts);
  target.addEventListener('DOMMouseScroll', onWheel, listenerOpts);
  target.addEventListener('MozMousePixelScroll', onWheel, listenerOpts);
  target.addEventListener('gesturestart', onGesture, listenerOpts);
  target.addEventListener('gesturechange', onGesture, listenerOpts);
  target.addEventListener('keydown', onKeyDown, listenerOpts);

  return () => {
    safeRun(() => target.removeEventListener('wheel', onWheel, listenerOpts));
    safeRun(() => target.removeEventListener('DOMMouseScroll', onWheel, listenerOpts));
    safeRun(() => target.removeEventListener('MozMousePixelScroll', onWheel, listenerOpts));
    safeRun(() => target.removeEventListener('gesturestart', onGesture, listenerOpts));
    safeRun(() => target.removeEventListener('gesturechange', onGesture, listenerOpts));
    safeRun(() => target.removeEventListener('keydown', onKeyDown, listenerOpts));
  };
}

export function installCloudDocsZoomGuard(container: HTMLElement | null): () => void {
  if (!container) return () => {};
  return attachZoomListeners(container, { stopPropagation: true });
}

function isIframeElement(node: Node): node is HTMLIFrameElement {
  return node.nodeType === 1 && (node as Element).tagName === 'IFRAME';
}

function collectIframesInSubtree(root: ParentNode | Node): HTMLIFrameElement[] {
  const out: HTMLIFrameElement[] = [];
  if (isIframeElement(root as Node)) out.push(root as HTMLIFrameElement);
  if ('querySelectorAll' in root && typeof root.querySelectorAll === 'function') {
    const nested = root.querySelectorAll('iframe');
    for (let i = 0; i < nested.length; i += 1) {
      out.push(nested[i] as HTMLIFrameElement);
    }
  }
  return out;
}

export function installIframeZoomGuard(hostContainer: HTMLElement | null): () => void {
  if (!hostContainer) return () => {};

  const watchedIframes = new Map<HTMLIFrameElement, () => void>();
  let disposed = false;

  const unwatchIframe = (iframe: HTMLIFrameElement) => {
    const cleanup = watchedIframes.get(iframe);
    if (!cleanup) return;
    watchedIframes.delete(iframe);
    safeRun(cleanup);
  };

  const watchIframe = (iframe: HTMLIFrameElement) => {
    if (disposed || watchedIframes.has(iframe)) return;

    let innerCleanup: (() => void) | null = null;
    const clearInner = () => {
      if (!innerCleanup) return;
      const fn = innerCleanup;
      innerCleanup = null;
      safeRun(fn);
    };

    const bindFrameDocument = () => {
      clearInner();
      if (disposed) return;

      // Bind to the per-load same-origin Document rather than WindowProxy: a WindowProxy
      // switches origin on cross-origin navigation and throws SecurityError on cleanup,
      // whereas Document keeps receiving bubbled element events and isolates cleanup safely.
      let doc: Document | null = null;
      try {
        doc = iframe.contentDocument;
        if (doc) void doc.documentElement;
      } catch {
        return;
      }
      if (!doc) return;

      const cleanups: Array<() => void> = [];
      cleanups.push(attachZoomListeners(doc, { stopPropagation: false }));

      const nestedIframes = new Map<HTMLIFrameElement, () => void>();
      const watchNested = (child: HTMLIFrameElement) => {
        if (nestedIframes.has(child)) return;
        watchIframe(child);
        nestedIframes.set(child, () => unwatchIframe(child));
      };

      safeRun(() => {
        for (const child of collectIframesInSubtree(doc!)) {
          watchNested(child);
        }
      });

      if (typeof MutationObserver !== 'undefined') {
        const docObserver = new MutationObserver((mutations) => {
          for (const m of mutations) {
            for (const added of m.addedNodes) {
              for (const child of collectIframesInSubtree(added)) {
                watchNested(child);
              }
            }
            for (const removed of m.removedNodes) {
              for (const child of collectIframesInSubtree(removed)) {
                const nestedCleanup = nestedIframes.get(child);
                if (nestedCleanup) {
                  nestedIframes.delete(child);
                  safeRun(nestedCleanup);
                }
              }
            }
          }
        });
        safeRun(() => docObserver.observe(doc!, { childList: true, subtree: true }));
        cleanups.push(() => docObserver.disconnect());
      }

      cleanups.push(() => {
        for (const fn of nestedIframes.values()) {
          safeRun(fn);
        }
        nestedIframes.clear();
      });

      innerCleanup = () => {
        for (const fn of cleanups) {
          safeRun(fn);
        }
      };
    };

    const onLoad = () => {
      bindFrameDocument();
    };
    iframe.addEventListener('load', onLoad);
    bindFrameDocument();

    watchedIframes.set(iframe, () => {
      safeRun(() => iframe.removeEventListener('load', onLoad));
      clearInner();
    });
  };

  for (const iframe of collectIframesInSubtree(hostContainer)) {
    watchIframe(iframe);
  }

  let hostObserver: MutationObserver | null = null;
  if (typeof MutationObserver !== 'undefined') {
    hostObserver = new MutationObserver((mutations) => {
      for (const m of mutations) {
        for (const added of m.addedNodes) {
          for (const iframe of collectIframesInSubtree(added)) {
            watchIframe(iframe);
          }
        }
        for (const removed of m.removedNodes) {
          for (const iframe of collectIframesInSubtree(removed)) {
            unwatchIframe(iframe);
          }
        }
      }
    });
    hostObserver.observe(hostContainer, { childList: true, subtree: true });
  }

  return () => {
    disposed = true;
    safeRun(() => hostObserver?.disconnect());
    for (const cleanup of watchedIframes.values()) {
      safeRun(cleanup);
    }
    watchedIframes.clear();
  };
}
