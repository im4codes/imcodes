import { useCallback, useRef } from 'preact/hooks';

export const OFFSCREEN_IFRAME_TEARDOWN_SINK_ATTR = 'data-imcodes-iframe-teardown-sink';
export const CROSS_ORIGIN_IFRAME_TEARDOWN_TIMEOUT_MS = 600;

const tornDownIframes = new WeakSet<HTMLIFrameElement>();
const pendingTeardowns = new Set<() => void>();

function isCrossOriginHttpIframe(iframe: HTMLIFrameElement): boolean {
  let rawSrc = '';
  try {
    rawSrc = (iframe.getAttribute('src') ?? '').trim();
  } catch {
    return false;
  }
  if (!rawSrc || /^about:blank$/i.test(rawSrc)) return false;
  if (typeof window === 'undefined' || !window.location?.href) return false;
  try {
    const parsed = new URL(rawSrc, window.location.href);
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return false;
    if (!window.location.origin || window.location.origin === 'null') return true;
    return parsed.origin !== window.location.origin;
  } catch {
    return false;
  }
}

function getOrCreateOffscreenSink(): HTMLDivElement | null {
  if (typeof document === 'undefined' || !document.body) return null;
  const existing = document.body.querySelector<HTMLDivElement>(
    `[${OFFSCREEN_IFRAME_TEARDOWN_SINK_ATTR}="1"]`,
  );
  if (existing) return existing;
  const sink = document.createElement('div');
  sink.setAttribute(OFFSCREEN_IFRAME_TEARDOWN_SINK_ATTR, '1');
  sink.setAttribute('aria-hidden', 'true');
  sink.style.cssText =
    'position:fixed;left:-9999px;top:-9999px;width:0;height:0;overflow:hidden;visibility:hidden;pointer-events:none;contain:strict;';
  document.body.appendChild(sink);
  return sink;
}

function parkCrossOriginIframeForBlankCommit(iframe: HTMLIFrameElement): boolean {
  const sink = getOrCreateOffscreenSink();
  if (!sink) return false;

  try {
    iframe.removeAttribute('id');
    iframe.removeAttribute('name');
  } catch {
    // Best-effort attribute cleanup to prevent ID/name collisions with newly opened previews.
  }

  try {
    if (iframe.parentNode !== sink) {
      sink.appendChild(iframe);
    }
  } catch {
    return false;
  }

  let finished = false;
  let timer: ReturnType<typeof setTimeout> | null = null;

  const finalize = () => {
    if (finished) return;
    finished = true;
    pendingTeardowns.delete(finalize);
    if (timer !== null) {
      clearTimeout(timer);
      timer = null;
    }
    try {
      iframe.removeEventListener('load', onLoad);
    } catch {
      // Ignore cleanup errors on already-discarded frames.
    }
    try {
      iframe.remove();
    } catch {
      // Ignore errors if already removed.
    }
    if (sink.childElementCount === 0) {
      try {
        sink.remove();
      } catch {
        // Ignore errors if sink was already removed.
      }
    }
  };

  const onLoad = () => {
    let currentSrc = '';
    try {
      currentSrc = (iframe.getAttribute('src') ?? '').trim();
    } catch {
      // If unreadable, let finalize clean up safely.
      finalize();
      return;
    }
    if (/^about:blank$/i.test(currentSrc)) {
      finalize();
    }
  };

  try {
    iframe.addEventListener('load', onLoad);
  } catch {
    // Fall back to bounded timer cleanup only.
  }

  pendingTeardowns.add(finalize);
  timer = setTimeout(finalize, CROSS_ORIGIN_IFRAME_TEARDOWN_TIMEOUT_MS);

  try {
    iframe.src = 'about:blank';
  } catch {
    finalize();
  }
  return true;
}

/**
 * Synchronously finalizes all deferred cross-origin iframe teardowns and removes
 * the offscreen sink. Intended for deterministic unit test cleanup.
 */
export function flushPendingIframeTeardownsForTests(): void {
  const callbacks = Array.from(pendingTeardowns);
  for (const finalize of callbacks) {
    finalize();
  }
}

/**
 * Explicitly clears iframe document state before DOM removal or editor destroy
 * so WebKit releases JS heaps and page caches immediately instead of pinning
 * closed preview documents in memory.
 *
 * For connected cross-origin HTTP(S) iframes, WebKit aborts `src = 'about:blank'`
 * if the iframe is synchronously detached right afterward. Those frames are
 * moved into a hidden `0×0` offscreen sink on `document.body` so `about:blank`
 * commits before removal (cleaned up on `load` or bounded fallback timeout).
 */
export function teardownIframeElement(iframe: HTMLIFrameElement | null | undefined): void {
  if (!iframe || tornDownIframes.has(iframe)) return;
  tornDownIframes.add(iframe);

  try {
    iframe.removeAttribute('srcdoc');
  } catch {
    // Ignore detached or restricted frame errors during teardown.
  }

  const canDeferOffscreen = iframe.isConnected
    && typeof document !== 'undefined'
    && Boolean(document.body);
  const crossOriginBySrc = isCrossOriginHttpIframe(iframe);

  if (crossOriginBySrc && canDeferOffscreen && parkCrossOriginIframeForBlankCommit(iframe)) {
    return;
  }

  let crossOriginBlocked = false;
  try {
    const win = iframe.contentWindow;
    if (win?.location && typeof win.location.replace === 'function') {
      try {
        win.location.replace('about:blank');
      } catch {
        // Cross-origin frames forbid location.replace; fall back to deferred sink or src below.
        crossOriginBlocked = true;
      }
    }
  } catch {
    crossOriginBlocked = true;
  }

  if (crossOriginBlocked && canDeferOffscreen && parkCrossOriginIframeForBlankCommit(iframe)) {
    return;
  }

  try {
    iframe.src = 'about:blank';
  } catch {
    // Ignore errors on already torn-down frames.
  }
}

/**
 * Tears down every `<iframe>` descendant inside `host` and returns how many
 * iframe elements were processed.
 */
export function teardownHostIframes(host: ParentNode | null | undefined): number {
  if (!host || typeof host.querySelectorAll !== 'function') return 0;
  const frames = host.querySelectorAll('iframe');
  for (let i = 0; i < frames.length; i += 1) {
    teardownIframeElement(frames[i] as HTMLIFrameElement);
  }
  return frames.length;
}

/**
 * Callback ref that tears down an `<iframe>` synchronously inside Preact's
 * `unmount()` hook BEFORE `removeNode()` detaches it (`isConnected === true`),
 * covering offload, key replacement, and parent unmount alike.
 */
export function useIframeTeardownRef(
  externalRef?: { current: HTMLIFrameElement | null },
): (el: HTMLIFrameElement | null) => void {
  const prevRef = useRef<HTMLIFrameElement | null>(null);
  return useCallback((el: HTMLIFrameElement | null) => {
    const prev = prevRef.current;
    if (prev && prev !== el) {
      teardownIframeElement(prev);
    }
    prevRef.current = el;
    if (externalRef) externalRef.current = el;
  }, [externalRef]);
}

/**
 * Callback ref for imperative editor hosts (e.g. ONLYOFFICE) that tears down
 * all descendant iframes synchronously inside Preact's `unmount()` hook BEFORE
 * child unmounts and `removeNode()` detach the host (`isConnected === true`).
 */
export function useHostIframesTeardownRef(
  externalRef?: { current: HTMLDivElement | null },
): (el: HTMLDivElement | null) => void {
  const prevRef = useRef<HTMLDivElement | null>(null);
  return useCallback((el: HTMLDivElement | null) => {
    const prev = prevRef.current;
    if (prev && prev !== el) {
      teardownHostIframes(prev);
    }
    prevRef.current = el;
    if (externalRef) externalRef.current = el;
  }, [externalRef]);
}
