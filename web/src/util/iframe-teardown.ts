import { Fragment, h, type ComponentChildren } from 'preact';
import { useCallback, useEffect, useLayoutEffect, useRef, useState } from 'preact/hooks';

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
const pendingFrameCallbacks = new WeakMap<HTMLIFrameElement, Array<() => void>>();
const pendingTeardowns = new Set<() => void>();

const LIVE_HOST_WRAPPER_STYLE = { display: 'contents' as const };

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
): boolean {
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

  const callbacks: Array<() => void> = [];
  if (options?.onSettled) callbacks.push(options.onSettled);
  pendingFrameCallbacks.set(iframe, callbacks);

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
    const waiters = pendingFrameCallbacks.get(iframe) ?? [];
    pendingFrameCallbacks.delete(iframe);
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
    for (const cb of waiters) {
      cb();
    }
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
  return !finished;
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
  if (!iframe) {
    options?.onSettled?.();
    return false;
  }
  if (tornDownIframes.has(iframe)) {
    const pending = pendingFrameCallbacks.get(iframe);
    if (pending) {
      if (options?.onSettled) pending.push(options.onSettled);
      return true;
    }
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
    return deferCrossOriginIframeUnload(iframe, options);
  }

  let securityBlocked = false;
  let crossOriginLiveDocument = false;
  try {
    const win = iframe.contentWindow;
    if (win?.location) {
      try {
        // Cross-origin `location.replace()` is permitted by the HTML spec, so
        // probe `location.href` / `location.origin` BEFORE calling `replace()`
        // to detect cross-origin POST-navigated iframes (e.g. Collabora) with
        // no `src` attribute.
        const liveHref = win.location.href;
        const liveOrigin = win.location.origin;
        if (
          typeof window !== 'undefined'
          && window.location?.origin
          && window.location.origin !== 'null'
          && liveOrigin
          && liveOrigin !== 'null'
          && liveOrigin !== window.location.origin
        ) {
          crossOriginLiveDocument = true;
        } else if (liveHref && classifyIframeSrc(liveHref) === 'cross-origin-http') {
          crossOriginLiveDocument = true;
        }
      } catch (err) {
        securityBlocked = isSecurityError(err);
      }

      if (!securityBlocked && !crossOriginLiveDocument && typeof win.location.replace === 'function') {
        try {
          win.location.replace('about:blank');
        } catch (err) {
          securityBlocked = isSecurityError(err);
        }
      }
    }
  } catch (err) {
    securityBlocked = isSecurityError(err);
  }

  // Only defer on genuine cross-origin live documents or `SecurityError` for
  // non-same-origin frames (e.g. POST-navigated cross-origin Collabora iframes
  // with no `src` attribute). Unnavigated blank iframes remain synchronous.
  if ((securityBlocked || crossOriginLiveDocument) && canDefer && srcKind !== 'same-origin-http') {
    return deferCrossOriginIframeUnload(iframe, options);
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

  let remaining = count;
  let deferredCount = 0;
  let loopDone = false;
  let finishedDispatched = false;
  const notifyDone = () => {
    if (finishedDispatched) return;
    finishedDispatched = true;
    onSettled?.();
  };

  for (let i = 0; i < count; i += 1) {
    const frame = frames[i] as HTMLIFrameElement;
    let frameDone = false;
    const deferred = teardownIframeElement(frame, {
      keepInPlace: options?.keepInPlace,
      onSettled: () => {
        if (frameDone) return;
        frameDone = true;
        remaining -= 1;
        if (loopDone && remaining === 0) {
          notifyDone();
        }
      },
    });
    if (deferred) {
      deferredCount += 1;
    }
  }

  loopDone = true;
  if (remaining === 0) {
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

  useLayoutEffect(() => {
    const iframe = iframeRef.current;
    if (!iframe) return;
    if (tornDownIframes.has(iframe)) {
      if (options.testId !== undefined) {
        iframe.setAttribute('data-testid', options.testId);
      }
      return;
    }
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

export interface DeferredRetireSlotProps {
  isRetiring: boolean;
  onSettled?: () => void;
  testId?: string;
  children: ComponentChildren;
}

/**
 * Wraps a preview panel host so that flipping `isRetiring` to `true` keeps the
 * exact same DOM host connected while immediately hiding it offscreen and
 * setting `inert`/`aria-hidden`, letting cross-origin iframes commit
 * `about:blank` in-place (required on engines without `moveBefore`) before
 * the parent unmounts the slot.
 */
export function DeferredRetireSlot(props: DeferredRetireSlotProps) {
  const { isRetiring, onSettled, testId, children } = props;
  const hostRef = useRef<HTMLDivElement | null>(null);
  const onSettledRef = useRef(onSettled);
  onSettledRef.current = onSettled;
  const startedRef = useRef(false);
  // Freeze the last live VNode snapshot so retiring panels never receive cleared
  // connections (e.g. `ws = null` on return-to-overview) or rebound server/session
  // scope while waiting for cross-origin `about:blank` settlement.
  const lastLiveChildrenRef = useRef<ComponentChildren>(isRetiring ? null : children);
  if (!isRetiring) {
    lastLiveChildrenRef.current = children;
  }
  const renderedChildren = isRetiring ? lastLiveChildrenRef.current : children;

  useEffect(() => {
    const el = hostRef.current;
    if (!isRetiring) {
      startedRef.current = false;
      if (el) {
        try { el.inert = false; } catch { /* ignore */ }
      }
      return;
    }
    if (startedRef.current) return;
    startedRef.current = true;
    if (el) {
      try { el.inert = true; } catch { /* ignore */ }
    }
    teardownHostIframesWithSettled(
      el,
      () => {
        onSettledRef.current?.();
      },
      { keepInPlace: true },
    );
  }, [isRetiring]);

  return h('div', {
    ref: hostRef,
    'data-testid': isRetiring && testId ? testId : undefined,
    'aria-hidden': isRetiring ? 'true' : undefined,
    style: isRetiring ? OFFSCREEN_HIDE_STYLE : LIVE_HOST_WRAPPER_STYLE,
  }, renderedChildren);
}

export interface DeferredCloseHostProps {
  open: boolean;
  testId?: string;
  children: ComponentChildren;
}

/**
 * Keeps a single floating preview panel mounted in a hidden retiring slot on
 * close when `Element.prototype.moveBefore()` is unavailable (e.g. WebKit/iOS
 * WKWebView), so cross-origin iframes finish committing `about:blank` while
 * preserving the original `WindowProxy`. Rapid close + reopen mounts the fresh
 * instance under a new key without disturbing the retiring slot.
 */
export function DeferredCloseHost(props: DeferredCloseHostProps) {
  const { open, testId, children } = props;
  const liveIdRef = useRef(1);
  const lastOpenRef = useRef(false);
  const lastNodeRef = useRef<ComponentChildren>(null);
  const retiringRef = useRef<Array<{ id: number; node: ComponentChildren }>>([]);
  const mountedRef = useRef(true);
  const [, setTick] = useState(0);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  if (lastOpenRef.current && !open) {
    const closingId = liveIdRef.current;
    const closingNode = lastNodeRef.current;
    if (!hasAtomicMoveBefore() && closingNode != null && !retiringRef.current.some((s) => s.id === closingId)) {
      retiringRef.current = [...retiringRef.current, { id: closingId, node: closingNode }];
    }
    liveIdRef.current += 1;
    lastNodeRef.current = null;
  }
  lastOpenRef.current = open;
  if (open) {
    lastNodeRef.current = children;
  }

  const finishRetire = useCallback((id: number) => {
    const next = retiringRef.current.filter((s) => s.id !== id);
    if (next.length === retiringRef.current.length) return;
    retiringRef.current = next;
    if (mountedRef.current) {
      setTick((t) => t + 1);
    }
  }, []);

  const slots: Array<{ id: number; isRetiring: boolean; node: ComponentChildren }> = retiringRef.current.map((s) => ({
    id: s.id,
    isRetiring: true,
    node: s.node,
  }));
  if (open) {
    slots.push({ id: liveIdRef.current, isRetiring: false, node: children });
  }
  if (slots.length === 0) return null;
  slots.sort((a, b) => a.id - b.id);

  return h(
    Fragment,
    null,
    slots.map((slot) =>
      h(
        DeferredRetireSlot,
        {
          key: slot.id,
          isRetiring: slot.isRetiring,
          testId: slot.isRetiring ? testId : undefined,
          onSettled: slot.isRetiring ? () => finishRetire(slot.id) : undefined,
          children: slot.node,
        },
      ),
    ),
  );
}

export interface DeferredRetiringItem<T> {
  key: string;
  value: T;
  isRetiring: boolean;
  onSettled?: () => void;
}

/**
 * Retains removed items from a keyed list in a hidden retiring state when
 * `Element.prototype.moveBefore()` is unavailable, preserving exact key and
 * DOM ordering across the live -> retiring transition so cross-origin iframes
 * stay connected until `about:blank` commits `load` or the bounded timeout.
 */
export function useDeferredRetiringItems<T>(
  items: readonly T[],
  getKey: (item: T) => string,
): DeferredRetiringItem<T>[] {
  const nextOrderRef = useRef(0);
  const liveOrderRef = useRef(new Map<string, number>());
  const prevLiveRef = useRef(new Map<string, T>());
  const retiringRef = useRef(new Map<string, { item: T; order: number }>());
  const mountedRef = useRef(true);
  const [, setTick] = useState(0);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  const currentKeys = new Set<string>();
  const currentLiveMap = new Map<string, T>();
  for (const item of items) {
    const key = getKey(item);
    currentKeys.add(key);
    currentLiveMap.set(key, item);
    if (retiringRef.current.has(key)) {
      retiringRef.current.delete(key);
    }
    if (!liveOrderRef.current.has(key)) {
      liveOrderRef.current.set(key, nextOrderRef.current++);
    }
  }

  for (const [prevKey, prevItem] of prevLiveRef.current.entries()) {
    if (!currentKeys.has(prevKey) && !retiringRef.current.has(prevKey)) {
      if (!hasAtomicMoveBefore()) {
        const order = liveOrderRef.current.get(prevKey) ?? nextOrderRef.current++;
        retiringRef.current.set(prevKey, { item: prevItem, order });
      } else {
        liveOrderRef.current.delete(prevKey);
      }
    }
  }
  prevLiveRef.current = currentLiveMap;

  const finishRetire = useCallback((key: string) => {
    if (!retiringRef.current.delete(key)) return;
    if (!prevLiveRef.current.has(key)) {
      liveOrderRef.current.delete(key);
    }
    if (mountedRef.current) {
      setTick((t) => t + 1);
    }
  }, []);

  const merged: Array<{ order: number; entry: DeferredRetiringItem<T> }> = [];
  for (const [key, { item, order }] of retiringRef.current.entries()) {
    merged.push({
      order,
      entry: {
        key,
        value: item,
        isRetiring: true,
        onSettled: () => finishRetire(key),
      },
    });
  }
  for (const item of items) {
    const key = getKey(item);
    const order = liveOrderRef.current.get(key) ?? nextOrderRef.current++;
    merged.push({
      order,
      entry: {
        key,
        value: item,
        isRetiring: false,
      },
    });
  }
  merged.sort((a, b) => a.order - b.order);
  return merged.map((m) => m.entry);
}
