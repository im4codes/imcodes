/**
 * Global soft-keyboard & IME input-avoidance controller.
 *
 * Ensures any non-exempt editable control (`<input>`, `<textarea>`, `[contenteditable]`)
 * across pages, drawers, modals, settings, forms, and standalone windows stays visible
 * above the on-screen keyboard / Mac IME bar without shifting `window.scrollY`,
 * changing `scrollLeft`, or calling `Element.scrollIntoView()`.
 *
 * Zero DOM writes when no keyboard occlusion is active (desktop idle or keyboard closed).
 * Zero idle timers / polling / observers; all temporary inline overrides are restored
 * atomically on blur, target switch, detach, keyboard dismissal, or teardown.
 */
import {
  applyMacBottomInsetCssVar,
  computeVisualViewportBottomInsetPx,
  MAC_BOTTOM_INSET_CSS_VAR,
  MAC_BOTTOM_INSET_EVENT,
  readNativeMacBottomInsetPx,
  resolveMacBottomInsetCssPx,
  sanitizeMacBottomInsetPx,
} from './mac-input-inset.js';
import { measureMobileKeyboardShrink } from './mobile-keyboard.js';
import {
  IOS_MAC_DESKTOP_CLASS,
  isAndroidDevice,
  isConstrainedMobileRuntime,
  isMobilePhone,
  isNativeMacDesktop,
  isPcAppDesktop,
  type NativeHostInfo,
  type NativePlatformEnvironment,
  type PcAppBridge,
} from './native-platform.js';
import { getActiveCssZoom, getDomRectToLayoutScale, UI_SCALE_EVENT } from './ui-scale.js';
import { boundedVisualViewportHeight } from './visual-viewport.js';

const NON_TEXT_INPUT_TYPES = new Set([
  'button',
  'checkbox',
  'color',
  'file',
  'hidden',
  'image',
  'radio',
  'range',
  'reset',
  'submit',
]);

const EXEMPT_SELECTOR = [
  '.xterm-helper-textarea',
  '.controls',
  '.subcard-bar',
  '.subcard-input-area',
  '.voice-overlay',
  '[data-keyboard-avoidance="ignore"]',
].join(', ');

const TOP_MARGIN_PX = 8;
const BOTTOM_MARGIN_PX = 12;
const PINCH_ZOOM_TOLERANCE = 0.02;
const SETTLE_DELAYS_MS = [120, 320] as const;

type RuntimeWindow = Window & typeof globalThis & {
  Capacitor?: NativePlatformEnvironment['capacitor'];
  __IMCODES_NATIVE_HOST__?: NativeHostInfo;
  __IMCODES_PC_APP__?: PcAppBridge;
  __IMCODES_MAC_BOTTOM_INSET__?: unknown;
};

interface SavedStyleProp {
  value: string;
  priority: string;
}

interface SavedElementStyles {
  paddingBottom?: SavedStyleProp;
  basePaddingBottomPx?: number;
  appliedPaddingExtraPx?: number;
  height?: SavedStyleProp;
  maxHeight?: SavedStyleProp;
}

export interface VisibleVerticalBounds {
  kbActive: boolean;
  layoutViewportTop: number;
  layoutViewportBottom: number;
  visibleTop: number;
  visibleBottom: number;
  baselineHeight: number;
  hadKeyboardOpen: boolean;
  layoutVsVisualShrink: number;
  macInsetCssPx: number;
}

export interface InstallGlobalKeyboardAvoidanceOptions {
  win?: Window & typeof globalThis;
  doc?: Document;
  /**
   * Publish `--vvh` and `--imcodes-mac-bottom-inset` on `document.documentElement`.
   * Keep `false` when `<App />` is mounted (since `<App />` owns those CSS vars),
   * and pass `true` for standalone entry windows where `<App />` is absent.
   */
  publishViewportCssVars?: boolean;
}

function parsePx(raw: string | null | undefined): number {
  if (!raw) return 0;
  const parsed = Number.parseFloat(raw.trim());
  return Number.isFinite(parsed) && parsed > 0 ? parsed : 0;
}

function readWindowPlatformEnv(win: RuntimeWindow): NativePlatformEnvironment {
  return {
    capacitor: win.Capacitor,
    navigator: win.navigator,
    matchMedia: typeof win.matchMedia === 'function' ? win.matchMedia.bind(win) : undefined,
    innerWidth: win.innerWidth,
    nativeHost: win.__IMCODES_NATIVE_HOST__,
    pcApp: win.__IMCODES_PC_APP__,
  };
}

/**
 * True only when the runtime is a mobile phone, Android device, or native mobile shell
 * where synchronous `innerHeight` + `visualViewport.height` shrink indicates an on-screen
 * keyboard (e.g. Android `adjustResize`) rather than a desktop window resize.
 */
function isMobileKeyboardEnvironment(win: RuntimeWindow, doc: Document): boolean {
  const root = doc.documentElement;
  const env = readWindowPlatformEnv(win);
  if (isNativeMacDesktop(env) || isPcAppDesktop(env) || root?.classList?.contains(IOS_MAC_DESKTOP_CLASS)) {
    return false;
  }
  return isMobilePhone(env) || isAndroidDevice(env) || isConstrainedMobileRuntime(env, root);
}

function isElementDisabled(el: HTMLElement): boolean {
  try {
    if (typeof el.matches === 'function' && el.matches(':disabled')) return true;
  } catch {
    // Ignore selector errors in minimal DOM implementations.
  }
  return Boolean((el as HTMLInputElement | HTMLTextAreaElement).disabled);
}

function isContentEditableElement(el: Element): boolean {
  const htmlEl = el as HTMLElement;
  const attr = htmlEl.getAttribute?.('contenteditable');
  if (attr !== null && attr !== undefined) {
    const normalized = attr.toLowerCase();
    if (normalized === 'false') return false;
    if (normalized === '' || normalized === 'true' || normalized === 'plaintext-only') return true;
  }
  return Boolean(htmlEl.isContentEditable);
}

/**
 * Returns the editable host if `el` is a non-exempt text entry control eligible for
 * global soft-keyboard avoidance, or `null` otherwise.
 */
export function resolveKeyboardAvoidanceTarget(el: Element | null | undefined): HTMLElement | null {
  if (!el || typeof el !== 'object') return null;
  const node = el as HTMLElement;
  if (!node.tagName) return null;
  if (node.closest?.(EXEMPT_SELECTOR)) return null;

  const tag = node.tagName.toUpperCase();
  if (tag === 'TEXTAREA') {
    const ta = node as HTMLTextAreaElement;
    return isElementDisabled(ta) || ta.readOnly ? null : ta;
  }
  if (tag === 'INPUT') {
    const input = node as HTMLInputElement;
    if (isElementDisabled(input) || input.readOnly) return null;
    const type = (input.type || 'text').toLowerCase();
    return NON_TEXT_INPUT_TYPES.has(type) ? null : input;
  }

  // Respect the nearest explicit `[contenteditable]` boundary so `contenteditable="false"`
  // islands never climb to an enclosing `contenteditable="true"` host, while nested
  // `contenteditable="true"` sub-hosts inside a false island still qualify.
  const nearestEditable = node.closest?.('[contenteditable]') as HTMLElement | null;
  if (nearestEditable) {
    const normalized = (nearestEditable.getAttribute('contenteditable') ?? '').toLowerCase();
    if (normalized === 'false') return null;
    if (normalized === '' || normalized === 'true' || normalized === 'plaintext-only') {
      return nearestEditable.closest?.(EXEMPT_SELECTOR) ? null : nearestEditable;
    }
  }
  if (isContentEditableElement(node)) {
    return node;
  }
  return null;
}

export function isKeyboardAvoidanceTarget(el: Element | null | undefined): el is HTMLElement {
  return resolveKeyboardAvoidanceTarget(el) !== null;
}

/**
 * Computes the unoccluded vertical viewport bounds in CSS layout pixels,
 * combining `visualViewport`, mobile-only Android `adjustResize` baseline shrink,
 * `html.kb-open`, and `--imcodes-mac-bottom-inset` without double-counting.
 */
export function computeVisibleVerticalBounds(params: {
  win: Window & typeof globalThis;
  doc: Document;
  inputFocused: boolean;
  baselineHeight: number;
  hadKeyboardOpen: boolean;
  nativeInsetPx?: number;
}): VisibleVerticalBounds {
  const { win, doc, inputFocused, baselineHeight, hadKeyboardOpen } = params;
  const runtimeWin = win as RuntimeWindow;
  const root = doc.documentElement;
  const cssZoom = getActiveCssZoom(doc);
  const safeZoom = Number.isFinite(cssZoom) && cssZoom > 0 ? cssZoom : 1;
  const innerHeight = Number.isFinite(win.innerHeight) && win.innerHeight > 0 ? win.innerHeight : 0;
  const vv = win.visualViewport;
  const isPinchZoomed = Boolean(
    vv
    && typeof vv.scale === 'number'
    && Number.isFinite(vv.scale)
    && Math.abs(vv.scale - 1) > PINCH_ZOOM_TOLERANCE,
  );
  const vvHeight = vv && Number.isFinite(vv.height) && vv.height > 0 ? vv.height : innerHeight;
  const vvOffsetTop = vv && Number.isFinite(vv.offsetTop) && vv.offsetTop > 0 ? vv.offsetTop : 0;
  const effectiveVisualHeight = isPinchZoomed ? innerHeight : vvHeight;
  const effectiveOffsetTop = isPinchZoomed ? 0 : vvOffsetTop;

  const allowBaselineShrink = isMobileKeyboardEnvironment(runtimeWin, doc);
  const measured = allowBaselineShrink
    ? measureMobileKeyboardShrink({
      inputFocused,
      layoutHeight: innerHeight,
      visualHeight: effectiveOffsetTop + effectiveVisualHeight,
      baselineHeight,
      hadKeyboardOpen,
    })
    : {
      baselineHeight: innerHeight,
      layoutVsVisualShrink: Math.max(0, innerHeight - (effectiveOffsetTop + effectiveVisualHeight)),
      shrink: Math.max(0, innerHeight - (effectiveOffsetTop + effectiveVisualHeight)),
    };

  const rawNativeInset = params.nativeInsetPx !== undefined
    ? sanitizeMacBottomInsetPx(params.nativeInsetPx, innerHeight)
    : readNativeMacBottomInsetPx(runtimeWin);
  const nativeInsetCssPx = resolveMacBottomInsetCssPx({
    nativeInsetPx: rawNativeInset,
    visualViewportInsetPx: 0,
    cssZoom: safeZoom,
  });
  const domMacInsetCssPx = parsePx(root?.style?.getPropertyValue(MAC_BOTTOM_INSET_CSS_VAR));
  const macInsetCssPx = Math.max(domMacInsetCssPx, nativeInsetCssPx);

  const kbClassOpen = Boolean(root?.classList?.contains('kb-open'));
  const effectiveShrink = isPinchZoomed ? 0 : measured.shrink;
  const kbActive = macInsetCssPx > 0
    || kbClassOpen
    || effectiveShrink > 40
    || (inputFocused && effectiveShrink > 15);
  const nextHadKeyboardOpen = inputFocused ? (hadKeyboardOpen || kbActive) : false;

  const layoutViewportTop = effectiveOffsetTop / safeZoom;
  const vvBottomWindowPx = innerHeight > 0
    ? Math.min(innerHeight, effectiveOffsetTop + effectiveVisualHeight)
    : effectiveOffsetTop + effectiveVisualHeight;
  const vvBottomLayout = vvBottomWindowPx / safeZoom;
  const macBottomLayout = macInsetCssPx > 0
    ? Math.max(layoutViewportTop, (innerHeight / safeZoom) - macInsetCssPx)
    : vvBottomLayout;
  const layoutViewportBottom = Math.min(vvBottomLayout, macBottomLayout);

  const visibleTop = layoutViewportTop + TOP_MARGIN_PX;
  const visibleBottom = Math.max(visibleTop, layoutViewportBottom - BOTTOM_MARGIN_PX);

  return {
    kbActive,
    layoutViewportTop,
    layoutViewportBottom,
    visibleTop,
    visibleBottom,
    baselineHeight: measured.baselineHeight,
    hadKeyboardOpen: nextHadKeyboardOpen,
    layoutVsVisualShrink: measured.layoutVsVisualShrink,
    macInsetCssPx,
  };
}

function isVerticallyScrollableStyle(overflowY: string | undefined): boolean {
  return overflowY === 'auto' || overflowY === 'scroll' || overflowY === 'overlay';
}

function isScrollableAncestor(el: HTMLElement, win: Window & typeof globalThis): boolean {
  const cs = win.getComputedStyle?.(el);
  if (!cs) return false;
  return isVerticallyScrollableStyle(cs.overflowY);
}

function saveProp(
  saved: Map<HTMLElement, SavedElementStyles>,
  el: HTMLElement,
  prop: 'paddingBottom' | 'height' | 'maxHeight',
  cssProp: 'padding-bottom' | 'height' | 'max-height',
): SavedElementStyles {
  let entry = saved.get(el);
  if (!entry) {
    entry = {};
    saved.set(el, entry);
  }
  if (!entry[prop]) {
    entry[prop] = {
      value: el.style.getPropertyValue(cssProp),
      priority: el.style.getPropertyPriority(cssProp),
    };
  }
  return entry;
}

function restoreElementStyles(el: HTMLElement, entry: SavedElementStyles): void {
  if (entry.paddingBottom) {
    if (entry.paddingBottom.value) {
      el.style.setProperty('padding-bottom', entry.paddingBottom.value, entry.paddingBottom.priority);
    } else {
      el.style.removeProperty('padding-bottom');
    }
  }
  if (entry.height) {
    if (entry.height.value) {
      el.style.setProperty('height', entry.height.value, entry.height.priority);
    } else {
      el.style.removeProperty('height');
    }
  }
  if (entry.maxHeight) {
    if (entry.maxHeight.value) {
      el.style.setProperty('max-height', entry.maxHeight.value, entry.maxHeight.priority);
    } else {
      el.style.removeProperty('max-height');
    }
  }
}

const installedDocuments = new WeakSet<Document>();

/**
 * Installs document-level soft-keyboard / IME input avoidance.
 * Idempotent per `Document`; returns a cleanup function that restores all temporary
 * inline styles and removes every listener, observer, and pending timer.
 */
export function installGlobalKeyboardAvoidance(
  options: InstallGlobalKeyboardAvoidanceOptions = {},
): () => void {
  const win = (options.win ?? (typeof window !== 'undefined' ? window : undefined)) as RuntimeWindow | undefined;
  const doc = options.doc ?? win?.document;
  if (!win || !doc || installedDocuments.has(doc)) return () => {};
  installedDocuments.add(doc);

  const publishViewportCssVars = options.publishViewportCssVars === true;
  const root = doc.documentElement;
  const savedStyles = new Map<HTMLElement, SavedElementStyles>();
  let activeTarget: HTMLElement | null = null;
  let baselineHeight = Number.isFinite(win.innerHeight) ? win.innerHeight : 0;
  let lastWindowW = win.innerWidth;
  let lastWindowH = win.innerHeight;
  let hadKeyboardOpen = false;
  let nativeInsetPx = readNativeMacBottomInsetPx(win);
  let rafId: number | null = null;
  let blurTimer: number | null = null;
  const settleTimers = new Set<number>();
  let isProgrammaticScroll = false;
  let detachObserver: MutationObserver | null = null;
  let lastVvHeight = win.visualViewport?.height ?? win.innerHeight;
  let lastVvOffsetTop = win.visualViewport?.offsetTop ?? 0;

  const clearPublishedViewportVars = () => {
    if (!publishViewportCssVars || !root) return;
    root.style.removeProperty('--vvh');
    applyMacBottomInsetCssVar(root, 0);
  };

  const syncPublishedViewportVars = (bounds: VisibleVerticalBounds) => {
    if (!publishViewportCssVars || !root) return;
    const cssZoom = getActiveCssZoom(doc);
    const safeZoom = Number.isFinite(cssZoom) && cssZoom > 0 ? cssZoom : 1;
    const env = readWindowPlatformEnv(win);
    const vv = win.visualViewport;
    const vvInsetPx = isNativeMacDesktop(env)
      ? computeVisualViewportBottomInsetPx({
        innerHeight: win.innerHeight,
        visualViewportHeight: vv?.height,
        visualViewportOffsetTop: vv?.offsetTop,
        visualViewportScale: vv?.scale,
      })
      : 0;
    const macCssInsetPx = resolveMacBottomInsetCssPx({
      nativeInsetPx,
      visualViewportInsetPx: vvInsetPx,
      cssZoom: safeZoom,
    });
    applyMacBottomInsetCssVar(root, macCssInsetPx);

    const boundedVv = vv
      ? boundedVisualViewportHeight(vv.height, win.innerHeight, root.clientHeight, safeZoom)
      : null;
    const hasOcclusion = bounds.kbActive || bounds.layoutVsVisualShrink > 0 || macCssInsetPx > 0;
    if (!hasOcclusion) {
      root.style.removeProperty('--vvh');
      return;
    }
    const baseHeightPx = boundedVv !== null
      ? Math.max(0, boundedVv / safeZoom)
      : Math.max(0, bounds.layoutViewportBottom - bounds.layoutViewportTop);
    const targetVvhPx = Math.round(Math.min(
      baseHeightPx,
      Math.max(0, bounds.layoutViewportBottom - bounds.layoutViewportTop),
    ));
    const nextVvh = `${targetVvhPx}px`;
    if (root.style.getPropertyValue('--vvh') !== nextVvh) {
      root.style.setProperty('--vvh', nextVvh);
    }
  };

  const disconnectDetachObserver = () => {
    if (detachObserver) {
      detachObserver.disconnect();
      detachObserver = null;
    }
  };

  const cancelSettleTimers = () => {
    for (const timer of settleTimers) {
      win.clearTimeout(timer);
    }
    settleTimers.clear();
  };

  const cancelPending = () => {
    if (rafId !== null) {
      if (typeof win.cancelAnimationFrame === 'function') win.cancelAnimationFrame(rafId);
      else win.clearTimeout(rafId);
      rafId = null;
    }
    cancelSettleTimers();
  };

  const restoreAll = () => {
    for (const [el, entry] of savedStyles) {
      restoreElementStyles(el, entry);
    }
    savedStyles.clear();
  };

  const syncDetachObserver = () => {
    const needsObserver = activeTarget !== null || savedStyles.size > 0;
    if (!needsObserver) {
      disconnectDetachObserver();
      return;
    }
    if (detachObserver) return;
    const ObserverCtor = win.MutationObserver ?? (typeof MutationObserver !== 'undefined' ? MutationObserver : undefined);
    const observeRoot = doc.body ?? root;
    if (typeof ObserverCtor !== 'function' || !observeRoot) return;
    detachObserver = new ObserverCtor(() => {
      if (activeTarget && !activeTarget.isConnected) {
        activeTarget = null;
        hadKeyboardOpen = false;
        cancelPending();
        restoreAll();
        disconnectDetachObserver();
        return;
      }
      let removedAny = false;
      for (const [el, entry] of [...savedStyles.entries()]) {
        if (!el.isConnected) {
          restoreElementStyles(el, entry);
          savedStyles.delete(el);
          removedAny = true;
        }
      }
      if (removedAny && activeTarget === null && savedStyles.size === 0) {
        disconnectDetachObserver();
      }
    });
    detachObserver.observe(observeRoot, { childList: true, subtree: true });
  };

  const clearNativeInset = () => {
    if (nativeInsetPx <= 0) return;
    nativeInsetPx = 0;
    if (publishViewportCssVars) {
      win.__IMCODES_MAC_BOTTOM_INSET__ = 0;
      applyMacBottomInsetCssVar(root, 0);
    }
  };

  const getLayoutRect = (el: HTMLElement, scale: number) => {
    const r = el.getBoundingClientRect();
    const safeScale = scale > 0 ? scale : 1;
    return {
      top: r.top / safeScale,
      bottom: r.bottom / safeScale,
      height: r.height / safeScale,
    };
  };

  const applyPaddingBottom = (el: HTMLElement, extraPx: number) => {
    if (extraPx <= 0) return;
    const entry = saveProp(savedStyles, el, 'paddingBottom', 'padding-bottom');
    if (entry.basePaddingBottomPx === undefined) {
      entry.basePaddingBottomPx = parsePx(win.getComputedStyle?.(el)?.paddingBottom);
    }
    const nextExtra = (entry.appliedPaddingExtraPx ?? 0) + extraPx;
    entry.appliedPaddingExtraPx = nextExtra;
    const nextPx = Math.ceil(entry.basePaddingBottomPx + nextExtra);
    el.style.setProperty('padding-bottom', `${nextPx}px`);
    syncDetachObserver();
  };

  const scrollAncestorsToReveal = (target: HTMLElement, bounds: VisibleVerticalBounds): void => {
    const body = doc.body;
    const scale = getDomRectToLayoutScale(target);
    const { visibleTop, visibleBottom } = bounds;

    let node: HTMLElement | null = target.parentElement;
    while (node && node !== body && node !== root) {
      if (isScrollableAncestor(node, win)) {
        const targetRect = getLayoutRect(target, scale);
        const ancRect = getLayoutRect(node, scale);
        const ancVisibleTop = Math.max(visibleTop, ancRect.top);
        const ancVisibleBottom = Math.min(visibleBottom, ancRect.bottom);
        const targetTallerThanView = targetRect.height > Math.max(0, ancVisibleBottom - ancVisibleTop);

        if (targetRect.bottom > ancVisibleBottom + 0.5) {
          const needed = targetRect.bottom - ancVisibleBottom;
          const maxScroll = Math.max(0, node.scrollHeight - node.clientHeight);
          const avail = Math.max(0, maxScroll - node.scrollTop);
          const immediate = Math.min(needed, avail);
          if (immediate > 0) {
            isProgrammaticScroll = true;
            try {
              node.scrollTop += immediate;
            } finally {
              isProgrammaticScroll = false;
            }
          }
          const deficit = needed - immediate;
          if (deficit > 0.5 && ancRect.bottom > visibleBottom + 0.5) {
            applyPaddingBottom(node, deficit);
            isProgrammaticScroll = true;
            try {
              node.scrollTop += deficit;
            } finally {
              isProgrammaticScroll = false;
            }
          }
        } else if (!targetTallerThanView && targetRect.top < ancVisibleTop - 0.5) {
          const needed = ancVisibleTop - targetRect.top;
          if (needed > 0 && node.scrollTop > 0) {
            isProgrammaticScroll = true;
            try {
              node.scrollTop = Math.max(0, node.scrollTop - needed);
            } finally {
              isProgrammaticScroll = false;
            }
          }
        }
      }
      node = node.parentElement;
    }
  };

  const findUnshrunkFixedContainer = (target: HTMLElement, bounds: VisibleVerticalBounds): HTMLElement | null => {
    const body = doc.body;
    const scale = getDomRectToLayoutScale(target);
    let node: HTMLElement | null = target.parentElement;
    while (node && node !== body && node !== root) {
      const cs = win.getComputedStyle?.(node);
      if (cs?.position === 'fixed') {
        const rect = getLayoutRect(node, scale);
        if (rect.top <= bounds.layoutViewportTop + 12 && rect.bottom > bounds.layoutViewportBottom + 2) {
          return node;
        }
      }
      node = node.parentElement;
    }
    return null;
  };

  const ensureVisible = (target: HTMLElement | null): void => {
    if (!target || !target.isConnected) {
      if (activeTarget && !activeTarget.isConnected) {
        activeTarget = null;
        hadKeyboardOpen = false;
      }
      restoreAll();
      syncDetachObserver();
      const idleBounds = computeVisibleVerticalBounds({
        win,
        doc,
        inputFocused: false,
        baselineHeight,
        hadKeyboardOpen: false,
        nativeInsetPx,
      });
      baselineHeight = idleBounds.baselineHeight;
      syncPublishedViewportVars(idleBounds);
      return;
    }

    const bounds = computeVisibleVerticalBounds({
      win,
      doc,
      inputFocused: true,
      baselineHeight,
      hadKeyboardOpen,
      nativeInsetPx,
    });
    baselineHeight = bounds.baselineHeight;
    hadKeyboardOpen = bounds.hadKeyboardOpen;
    syncPublishedViewportVars(bounds);

    if (!bounds.kbActive) {
      restoreAll();
      syncDetachObserver();
      return;
    }

    scrollAncestorsToReveal(target, bounds);

    const scale = getDomRectToLayoutScale(target);
    const afterRect = getLayoutRect(target, scale);
    if (afterRect.bottom > bounds.visibleBottom + 0.5) {
      const fixedContainer = findUnshrunkFixedContainer(target, bounds);
      if (fixedContainer) {
        const targetHeightPx = Math.max(0, Math.round(bounds.layoutViewportBottom - bounds.layoutViewportTop));
        saveProp(savedStyles, fixedContainer, 'height', 'height');
        saveProp(savedStyles, fixedContainer, 'maxHeight', 'max-height');
        fixedContainer.style.setProperty('height', `${targetHeightPx}px`);
        fixedContainer.style.setProperty('max-height', `${targetHeightPx}px`);
        syncDetachObserver();
        scrollAncestorsToReveal(target, bounds);
      }
    }
  };

  const scheduleEnsure = (includeSettleDelays: boolean): void => {
    if (rafId !== null) return;
    const run = () => {
      rafId = null;
      ensureVisible(activeTarget);
    };
    rafId = typeof win.requestAnimationFrame === 'function'
      ? win.requestAnimationFrame(run)
      : win.setTimeout(run, 16);

    if (includeSettleDelays) {
      cancelSettleTimers();
      for (const delay of SETTLE_DELAYS_MS) {
        const id = win.setTimeout(() => {
          settleTimers.delete(id);
          ensureVisible(activeTarget);
        }, delay);
        settleTimers.add(id);
      }
    }
  };

  const onFocusIn = (event: FocusEvent) => {
    if (blurTimer !== null) {
      win.clearTimeout(blurTimer);
      blurTimer = null;
    }
    const next = resolveKeyboardAvoidanceTarget((event.target as Element | null) ?? doc.activeElement);
    if (!next) {
      if (activeTarget || savedStyles.size > 0) {
        activeTarget = null;
        hadKeyboardOpen = false;
        cancelPending();
        restoreAll();
        syncDetachObserver();
      }
      return;
    }
    if (activeTarget !== next) {
      // Clear any temporary overrides from the previous target even when both controls
      // share the same scrollable container; recompute fresh overrides for `next` only if needed.
      cancelPending();
      restoreAll();
      activeTarget = next;
    }
    syncDetachObserver();
    scheduleEnsure(true);
  };

  const onFocusOut = () => {
    if (blurTimer !== null) win.clearTimeout(blurTimer);
    blurTimer = win.setTimeout(() => {
      blurTimer = null;
      const current = resolveKeyboardAvoidanceTarget(doc.activeElement);
      if (!current) {
        activeTarget = null;
        hadKeyboardOpen = false;
        cancelPending();
        restoreAll();
        syncDetachObserver();
        clearNativeInset();
        const bounds = computeVisibleVerticalBounds({
          win,
          doc,
          inputFocused: false,
          baselineHeight,
          hadKeyboardOpen: false,
          nativeInsetPx,
        });
        baselineHeight = bounds.baselineHeight;
        syncPublishedViewportVars(bounds);
      } else if (current !== activeTarget) {
        cancelPending();
        restoreAll();
        activeTarget = current;
        syncDetachObserver();
        scheduleEnsure(true);
      }
    }, 0);
  };

  const onInput = (event: Event) => {
    if (!activeTarget) return;
    const raw = event.target as HTMLElement | null;
    if (!raw || (raw !== activeTarget && !activeTarget.contains(raw))) return;
    const tag = activeTarget.tagName.toUpperCase();
    if (tag !== 'TEXTAREA' && !isContentEditableElement(activeTarget)) return;
    scheduleEnsure(false);
  };

  const onViewportChange = () => {
    const vv = win.visualViewport;
    if (vv) {
      lastVvHeight = vv.height;
      lastVvOffsetTop = vv.offsetTop;
    }
    const resized = win.innerWidth !== lastWindowW || win.innerHeight !== lastWindowH;
    if (resized) {
      lastWindowW = win.innerWidth;
      lastWindowH = win.innerHeight;
      if (!resolveKeyboardAvoidanceTarget(doc.activeElement)) {
        clearNativeInset();
      }
    }
    if (!activeTarget) {
      const bounds = computeVisibleVerticalBounds({
        win,
        doc,
        inputFocused: false,
        baselineHeight,
        hadKeyboardOpen: false,
        nativeInsetPx,
      });
      baselineHeight = bounds.baselineHeight;
      syncPublishedViewportVars(bounds);
      if (!bounds.kbActive) {
        restoreAll();
        syncDetachObserver();
      }
      return;
    }
    scheduleEnsure(false);
  };

  const onNativeInset = (event: Event) => {
    const detailInset = (event as CustomEvent<{ inset?: unknown }>).detail?.inset;
    if (detailInset !== undefined) {
      nativeInsetPx = sanitizeMacBottomInsetPx(detailInset, win.innerHeight);
      if (publishViewportCssVars) {
        win.__IMCODES_MAC_BOTTOM_INSET__ = nativeInsetPx;
      }
    } else {
      nativeInsetPx = readNativeMacBottomInsetPx(win);
    }
    if (publishViewportCssVars) {
      const bounds = computeVisibleVerticalBounds({
        win,
        doc,
        inputFocused: activeTarget !== null,
        baselineHeight,
        hadKeyboardOpen,
        nativeInsetPx,
      });
      baselineHeight = bounds.baselineHeight;
      hadKeyboardOpen = bounds.hadKeyboardOpen;
      syncPublishedViewportVars(bounds);
    }
    onViewportChange();
  };

  const onVisualViewportScroll = () => {
    const vv = win.visualViewport;
    if (!vv) return;
    if (Math.abs(vv.height - lastVvHeight) < 0.5 && Math.abs(vv.offsetTop - lastVvOffsetTop) < 0.5) {
      return;
    }
    onViewportChange();
  };

  const onVisibilityChange = () => {
    if (doc.visibilityState !== 'visible') {
      cancelPending();
      if (!resolveKeyboardAvoidanceTarget(doc.activeElement)) {
        activeTarget = null;
        hadKeyboardOpen = false;
        restoreAll();
        syncDetachObserver();
        clearNativeInset();
        const bounds = computeVisibleVerticalBounds({
          win,
          doc,
          inputFocused: false,
          baselineHeight,
          hadKeyboardOpen: false,
          nativeInsetPx,
        });
        baselineHeight = bounds.baselineHeight;
        syncPublishedViewportVars(bounds);
      }
      return;
    }
    if (activeTarget) scheduleEnsure(false);
  };

  const onUserScroll = () => {
    if (isProgrammaticScroll || settleTimers.size === 0) return;
    cancelSettleTimers();
  };

  doc.addEventListener('focusin', onFocusIn, true);
  doc.addEventListener('focusout', onFocusOut, true);
  doc.addEventListener('input', onInput, true);
  doc.addEventListener('scroll', onUserScroll, { capture: true, passive: true });
  doc.addEventListener('visibilitychange', onVisibilityChange);
  win.addEventListener('resize', onViewportChange);
  win.addEventListener('orientationchange', onViewportChange);
  win.addEventListener(MAC_BOTTOM_INSET_EVENT, onNativeInset);
  win.addEventListener(UI_SCALE_EVENT, onViewportChange);
  win.visualViewport?.addEventListener('resize', onViewportChange);
  win.visualViewport?.addEventListener('scroll', onVisualViewportScroll);

  return () => {
    installedDocuments.delete(doc);
    cancelPending();
    disconnectDetachObserver();
    if (blurTimer !== null) {
      win.clearTimeout(blurTimer);
      blurTimer = null;
    }
    restoreAll();
    clearPublishedViewportVars();
    activeTarget = null;
    doc.removeEventListener('focusin', onFocusIn, true);
    doc.removeEventListener('focusout', onFocusOut, true);
    doc.removeEventListener('input', onInput, true);
    doc.removeEventListener('scroll', onUserScroll, true);
    doc.removeEventListener('visibilitychange', onVisibilityChange);
    win.removeEventListener('resize', onViewportChange);
    win.removeEventListener('orientationchange', onViewportChange);
    win.removeEventListener(MAC_BOTTOM_INSET_EVENT, onNativeInset);
    win.removeEventListener(UI_SCALE_EVENT, onViewportChange);
    win.visualViewport?.removeEventListener('resize', onViewportChange);
    win.visualViewport?.removeEventListener('scroll', onVisualViewportScroll);
  };
}
