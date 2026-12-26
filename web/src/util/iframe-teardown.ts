import { h } from 'preact';
import { useCallback, useEffect, useRef, useState } from 'preact/hooks';

export const OFFSCREEN_IFRAME_TEARDOWN_SINK_ATTR = 'data-imcodes-iframe-teardown-sink';
export const CROSS_ORIGIN_IFRAME_TEARDOWN_TIMEOUT_MS = 600;
export const OFFSCREEN_HIDE_CSS =
  'position:fixed;left:-9999px;top:-9999px;width:0;height:0;overflow:hidden;visibility:hidden;pointer-events:none;contain:strict;';

export const OFFSCREEN_HIDE_STYLE = {
  position: 'fixed' as const,
  left: '-9999px',
  top: '-9999px',
  width: '0px',
  height: '0px',
  overflow: 'hidden' as const,
  visibility: 'hidden' as const,
  pointerEvents: 'none' as const,
  contain: 'strict' as const,
};

type MovableElement = Element & {
  moveBefore?: (node: Node, child: Node | null) => void;
};

type IframeSrcKind = 'empty' | 'blank' | 'same-origin-http' | 'cross-origin-http' | 'non-http';

const tornDownIframes = new WeakSet<HTMLIFrameElement>();
const pendingTeardowns = new Set<() => void>();

export function classifyIframeSrc(rawSrc: string): IframeSrcKind {
  const trimmed = rawSrc.trim();
  if (!trimmed) return 'empty';
  if (/^about:blank$/i.test(trimmed)) return 'blank';
  if (typeof window === 'undefined' || !window.location?.href) {
    if (/^https?:\/\//i.test(trimmed)) return 'cross-origin-http';
    return 'non-http';
  }
  try {
    const parsed = new URL(trimmed, window.location.href);
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return 'non-http';
    if (!window.location.origin || window.location.origin === 'null') return 'cross-origin-http';
    return parsed.origin !== window.location.origin ? 'cross-origin-http' : 'same-origin-http';
  } catch {
    return 'non-http';
  }
}

function isSecurityError(err: unknown): boolean {
  if (!err || typeof err !== 'object') return false;
  if (typeof DOMException !== 'undefined' && err instanceof DOMException) {
    return err.name === 'SecurityError';
  }
  return (err as { name?: unknown }).name === 'SecurityError';
}

function supportsMoveBefore(el: Element | null): el is MovableElement {
  return Boolean(el && typeof (el as MovableElement).moveBefore === 'function');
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
  sink.style.cssText = OFFSCREEN_HIDE_CSS;
  document.body.appendChild(sink);
  return sink;
}

function removeSinkIfEmpty(sink: HTMLDivElement | null): void {
  if (!sink || sink.childElementCount > 0) return;
  try {
    sink.remove();
  } catch {
    // Ignore errors if sink was already detached.
  }
}

function isBlankSrcAttribute(iframe: HTMLIFrameElement): boolean {
  try {
    return /^about:blank$/i.test((iframe.getAttribute('src') ?? '').trim());
  } catch {
    return false;
  }
}

/**
 * Keeps the original cross-origin iframe browsing context connected while
 * navigating to `about:blank` so WebKit/Chromium unloads the remote document
 * instead of aborting navigation on synchronous detach.
 *
 * Uses atomic state-preserving `moveBefore` when supported (never `appendChild`,
 * which destroys the browsing context and loads `about:blank` in a brand-new
 * empty context). On engines without `moveBefore` (e.g. WebKit/iOS WKWebView),
 * hides the iframe in-place so the original browsing context stays intact until
 * `about:blank` commits `load` or the bounded fallback timer fires.
 */
function deferCrossOriginIframeUnload(
  iframe: HTMLIFrameElement,
  options?: { onSettled?: () => void; keepInPlace?: boolean },
): void {
  try {
    iframe.removeAttribute('id');
    iframe.removeAttribute('name');
  } catch {
    // Best-effort cleanup to prevent ID/name collisions with newly opened previews.
  }

  let sink: HTMLDivElement | null = null;
  let movedToSink = false;

  if (!options?.keepInPlace && typeof document !== 'undefined' && document.body) {
    const candidateSink = getOrCreateOffscreenSink();
    if (candidateSink && supportsMoveBefore(candidateSink)) {
      try {
        candidateSink.moveBefore!(iframe, null);
        sink = candidateSink;
        movedToSink = true;
      } catch {
        removeSinkIfEmpty(candidateSink);
      }
    } else {
      removeSinkIfEmpty(candidateSink);
    }
  }

  if (!movedToSink) {
    try {
      iframe.setAttribute(OFFSCREEN_IFRAME_TEARDOWN_SINK_ATTR, '1');
      iframe.setAttribute('aria-hidden', 'true');
      iframe.style.cssText = OFFSCREEN_HIDE_CSS;
    } catch {
      // Best-effort visual hiding in-place.
    }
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
      // Ignore cleanup errors on discarded frames.
    }
    try {
      iframe.remove();
    } catch {
      // Ignore errors if already detached.
    }
    if (movedToSink) {
      removeSinkIfEmpty(sink);
    }
    options?.onSettled?.();
  };

  const onLoad = () => {
    if (isBlankSrcAttribute(iframe)) {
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
 * Returns whether the current browser supports atomic state-preserving
 * `Element.prototype.moveBefore()`.
 */
export function hasAtomicMoveBefore(): boolean {
  return typeof Element !== 'undefined' && typeof (Element.prototype as MovableElement).moveBefore === 'function';
}

/**
 * Explicitly clears iframe document state before DOM removal or editor destroy
 * so WebKit releases JS heaps and page caches immediately instead of pinning
 * closed preview documents in memory.
 *
 * Returns `true` when teardown is deferred asynchronously (waiting for
 * `about:blank` `load` or bounded timeout), or `false` when completed synchronously
 * (`onSettled` is invoked synchronously in the `false` case).
 */
export function teardownIframeElement(
  iframe: HTMLIFrameElement | null | undefined,
  options?: { onSettled?: () => void; keepInPlace?: boolean },
): boolean {
  if (!iframe || tornDownIframes.has(iframe)) {
    options?.onSettled?.();
    return false;
  }
  tornDownIframes.add(iframe);

  // Classify effective document BEFORE mutating `srcdoc` so `srcdoc` frames
  // (even when carrying a fallback `src` attribute) always take the fast
  // synchronous path with zero pending timers.
  let hadSrcdoc = false;
  try {
    hadSrcdoc = iframe.hasAttribute('srcdoc');
  } catch {
    hadSrcdoc = false;
  }
  let rawSrc = '';
  try {
    rawSrc = (iframe.getAttribute('src') ?? '').trim();
  } catch {
    rawSrc = '';
  }

  if (hadSrcdoc) {
    try {
      iframe.removeAttribute('srcdoc');
    } catch {
      // Ignore detached or restricted frame errors during teardown.
    }
    try {
      const win = iframe.contentWindow;
      if (win?.location && typeof win.location.replace === 'function') {
        try {
          win.location.replace('about:blank');
        } catch {
          // Cross-origin access error; fall through to src reset below.
        }
      }
    } catch {
      // Ignore hardened contentWindow access errors.
    }
    try {
      iframe.src = 'about:blank';
    } catch {
      // Ignore errors on already torn-down frames.
    }
    options?.onSettled?.();
    return false;
  }

  const srcKind = classifyIframeSrc(rawSrc);
  const canDefer = iframe.isConnected
    && typeof document !== 'undefined'
    && Boolean(document.body);

  if (srcKind === 'blank' || srcKind === 'non-http') {
    try {
      const win = iframe.contentWindow;
      if (win?.location && typeof win.location.replace === 'function') {
        try {
          win.location.replace('about:blank');
        } catch {
          // Fall through to src reset.
        }
      }
    } catch {
      // Ignore contentWindow access errors.
    }
    try {
      iframe.src = 'about:blank';
    } catch {
      // Ignore errors on already torn-down frames.
    }
    options?.onSettled?.();
    return false;
  }

  if (srcKind === 'cross-origin-http' && canDefer) {
    deferCrossOriginIframeUnload(iframe, options);
    return true;
  }

  let securityBlocked = false;
  try {
    const win = iframe.contentWindow;
    if (win?.location && typeof win.location.replace === 'function') {
      try {
        win.location.replace('about:blank');
      } catch (err) {
        securityBlocked = isSecurityError(err);
      }
    }
  } catch (err) {
    securityBlocked = isSecurityError(err);
  }

  // Only defer on genuine `SecurityError` for non-same-origin frames (e.g.
  // POST-navigated cross-origin Collabora iframes with no `src` attribute).
  if (securityBlocked && canDefer && srcKind !== 'same-origin-http') {
    deferCrossOriginIframeUnload(iframe, options);
    return true;
  }

  try {
    iframe.src = 'about:blank';
  } catch {
    // Ignore errors on already torn-down frames.
  }
  options?.onSettled?.();
  return false;
}

/**
 * Tears down every `<iframe>` descendant inside `host`, invokes `onSettled`
 * once all iframes finish (synchronously when none are deferred), and returns
 * total & deferred counts.
 */
export function teardownHostIframesWithSettled(
  host: ParentNode | null | undefined,
  onSettled?: () => void,
  options?: { keepInPlace?: boolean },
): { count: number; deferredCount: number } {
  if (!host || typeof host.querySelectorAll !== 'function') {
    onSettled?.();
    return { count: 0, deferredCount: 0 };
  }
  const frames = host.querySelectorAll('iframe');
  const count = frames.length;
  if (count === 0) {
    onSettled?.();
    return { count: 0, deferredCount: 0 };
  }

  let remaining = 0;
  let deferredCount = 0;
  let finishedDispatched = false;
  const notifyDone = () => {
    if (finishedDispatched) return;
    finishedDispatched = true;
    onSettled?.();
  };

  for (let i = 0; i < count; i += 1) {
    const frame = frames[i] as HTMLIFrameElement;
    const deferred = teardownIframeElement(frame, {
      keepInPlace: options?.keepInPlace,
      onSettled: () => {
        remaining -= 1;
        if (remaining === 0 && deferredCount > 0) {
          notifyDone();
        }
      },
    });
    if (deferred) {
      deferredCount += 1;
      remaining += 1;
    }
  }

  if (deferredCount === 0) {
    notifyDone();
  }
  return { count, deferredCount };
}

/**
 * Tears down every `<iframe>` descendant inside `host` and returns how many
 * iframe elements were processed.
 */
export function teardownHostIframes(host: ParentNode | null | undefined): number {
  return teardownHostIframesWithSettled(host).count;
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

export interface ImperativeIframeOptions {
  src?: string;
  name?: string;
  title?: string;
  allow?: string;
  referrerPolicy?: string;
  className?: string;
  testId?: string;
  styleText?: string;
  onLoad?: () => void;
  externalRef?: { current: HTMLIFrameElement | null };
  keepInPlace?: boolean;
  onSettled?: () => void;
}

/**
 * Owns an `HTMLIFrameElement` imperatively inside a Preact-managed `<div>`
 * container so Preact never calls `removeChild()` directly on a cross-origin
 * iframe that has been moved via `moveBefore` or hidden in-place during
 * deferred `about:blank` teardown.
 */
export function useImperativeIframeHost(
  options: ImperativeIframeOptions,
): (host: HTMLDivElement | null) => void {
  const iframeRef = useRef<HTMLIFrameElement | null>(null);
  const hostRef = useRef<HTMLDivElement | null>(null);
  const optionsRef = useRef(options);
  optionsRef.current = options;
  const loadHandlerRef = useRef<(() => void) | null>(null);

  const applyAttributes = useCallback((iframe: HTMLIFrameElement, opts: ImperativeIframeOptions) => {
    if (opts.name !== undefined) iframe.name = opts.name;
    if (opts.title !== undefined) iframe.title = opts.title;
    if (opts.allow !== undefined) iframe.setAttribute('allow', opts.allow);
    if (opts.referrerPolicy !== undefined) iframe.setAttribute('referrerpolicy', opts.referrerPolicy);
    if (opts.className !== undefined) iframe.className = opts.className;
    if (opts.testId !== undefined) iframe.setAttribute('data-testid', opts.testId);
    if (opts.styleText !== undefined) iframe.style.cssText = opts.styleText;
    if (opts.src !== undefined && iframe.getAttribute('src') !== opts.src) {
      iframe.src = opts.src;
    }
  }, []);

  const disposeCurrent = useCallback((iframe: HTMLIFrameElement | null) => {
    if (!iframe) return;
    const handler = loadHandlerRef.current;
    loadHandlerRef.current = null;
    if (handler) {
      try {
        iframe.removeEventListener('load', handler);
      } catch {
        // Ignore cleanup errors.
      }
    }
    const opts = optionsRef.current;
    if (opts.externalRef && opts.externalRef.current === iframe) {
      opts.externalRef.current = null;
    }
    if (iframeRef.current === iframe) {
      iframeRef.current = null;
    }
    teardownIframeElement(iframe, {
      keepInPlace: opts.keepInPlace,
      onSettled: opts.onSettled,
    });
  }, []);

  useEffect(() => {
    const iframe = iframeRef.current;
    if (!iframe || tornDownIframes.has(iframe)) return;
    applyAttributes(iframe, options);
  }, [
    applyAttributes,
    options.src,
    options.name,
    options.title,
    options.allow,
    options.referrerPolicy,
    options.className,
    options.testId,
    options.styleText,
  ]);

  return useCallback((host: HTMLDivElement | null) => {
    const prevHost = hostRef.current;
    if (prevHost && prevHost !== host) {
      disposeCurrent(iframeRef.current);
    }
    hostRef.current = host;
    if (!host) return;
    if (iframeRef.current && iframeRef.current.parentNode === host) {
      return;
    }
    const opts = optionsRef.current;
    const iframe = document.createElement('iframe');
    const onLoad = () => {
      optionsRef.current.onLoad?.();
    };
    loadHandlerRef.current = onLoad;
    iframe.addEventListener('load', onLoad);
    applyAttributes(iframe, opts);
    iframeRef.current = iframe;
    if (opts.externalRef) opts.externalRef.current = iframe;
    host.appendChild(iframe);
  }, [applyAttributes, disposeCurrent]);
}

export interface DeferredCrossOriginFrameProps {
  src?: string;
  name?: string;
  title?: string;
  allow?: string;
  referrerPolicy?: string;
  className?: string;
  testId?: string;
  styleText?: string;
  onLoad?: () => void;
  externalRef?: { current: HTMLIFrameElement | null };
  active: boolean;
  onRetired?: () => void;
}

/**
 * Renders an imperatively owned cross-origin iframe that remains visually hidden
 * in-place when `active` flips to `false` until `about:blank` commits `load`
 * (or the bounded timeout fires), ensuring the original browsing context stays
 * alive even on engines without `Element.prototype.moveBefore()` (e.g. WebKit).
 */
export function DeferredCrossOriginFrame(props: DeferredCrossOriginFrameProps) {
  const { active, onRetired, externalRef, onLoad, ...attrs } = props;
  const [retired, setRetired] = useState(false);
  const iframeRef = useRef<HTMLIFrameElement | null>(null);
  const externalRefLatest = useRef(externalRef);
  externalRefLatest.current = externalRef;
  const startedTeardownRef = useRef(false);
  const onRetiredRef = useRef(onRetired);
  onRetiredRef.current = onRetired;
  const onLoadRef = useRef(onLoad);
  onLoadRef.current = onLoad;
  const mirrorRef = useRef<{ current: HTMLIFrameElement | null }>({
    get current() {
      return iframeRef.current;
    },
    set current(el: HTMLIFrameElement | null) {
      iframeRef.current = el;
      const ext = externalRefLatest.current;
      if (ext) ext.current = el;
    },
  });
  const hostRef = useImperativeIframeHost({
    ...attrs,
    externalRef: mirrorRef.current,
    onLoad: () => {
      if (!startedTeardownRef.current) {
        onLoadRef.current?.();
      }
    },
  });

  useEffect(() => {
    if (active) {
      startedTeardownRef.current = false;
      setRetired(false);
      return;
    }
    if (startedTeardownRef.current) return;
    startedTeardownRef.current = true;
    const iframe = iframeRef.current;
    if (!iframe) {
      setRetired(true);
      onRetiredRef.current?.();
      return;
    }
    const deferred = teardownIframeElement(iframe, {
      onSettled: () => {
        setRetired(true);
        onRetiredRef.current?.();
      },
    });
    if (!deferred) {
      setRetired(true);
      onRetiredRef.current?.();
    }
  }, [active]);

  if (!active && retired) {
    return null;
  }

  return h('div', {
    ref: hostRef,
    'aria-hidden': active ? undefined : 'true',
    style: active
      ? { width: '100%', height: '100%' }
      : OFFSCREEN_HIDE_STYLE,
  });
}
