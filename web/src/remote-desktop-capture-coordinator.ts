import { getPcAppBridge } from './native-platform.js';

export const REMOTE_DESKTOP_CONTROL_SURFACE_SELECTOR =
  '.remote-desktop-panel, .remote-desktop-canvas, [data-remote-desktop-surface="true"]';

export const REMOTE_DESKTOP_WORKSPACE_SELECTOR = '.remote-desktop-workspace';

export const REMOTE_DESKTOP_WALL_SELECTOR = '.remote-desktop-wall-window';

const REMOTE_DESKTOP_BLOCKING_OVERLAY_SELECTOR =
  '[data-shortcut-recording="true"], [aria-modal="true"], [role="dialog"]:not([aria-modal="false"]):not(.feature-announcement), [role="alertdialog"], .modal-overlay, .dialog-backdrop, .dialog-overlay';

const REMOTE_DESKTOP_LOCAL_OVERLAY_SELECTOR =
  '.cloud-docs-main-chat-float, .remote-desktop-file-drawer, .live-control-dock, .live-control-modal-backdrop, .controlled-node-quick-menu';

const REMOTE_DESKTOP_EXCLUDED_SELECTOR =
  `${REMOTE_DESKTOP_BLOCKING_OVERLAY_SELECTOR}, ${REMOTE_DESKTOP_LOCAL_OVERLAY_SELECTOR}`;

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

const activeCaptureTokens = new Set<symbol>();

function pushPcAppCaptureState(active: boolean): void {
  const setCapture = getPcAppBridge()?.shortcuts?.setRemoteDesktopCapture;
  if (typeof setCapture === 'function') {
    void Promise.resolve(setCapture(active)).catch(() => {});
  }
}

/**
 * Ref-counted acquisition of Remote Desktop shortcut capture.
 * Only notifies the PC App main process on `0 -> 1` transitions so multi-tab
 * workspace switches never clobber an active sibling panel's capture state.
 */
export function acquireRemoteDesktopCapture(token: symbol): void {
  const wasEmpty = activeCaptureTokens.size === 0;
  activeCaptureTokens.add(token);
  if (wasEmpty) {
    pushPcAppCaptureState(true);
  }
}

/**
 * Ref-counted release of Remote Desktop shortcut capture (idempotent).
 * Only notifies the PC App main process on `1 -> 0` transitions.
 */
export function releaseRemoteDesktopCapture(token: symbol): void {
  if (!activeCaptureTokens.delete(token)) return;
  if (activeCaptureTokens.size === 0) {
    pushPcAppCaptureState(false);
  }
}

export function isRemoteDesktopCaptureActive(): boolean {
  return activeCaptureTokens.size > 0;
}

export function resetRemoteDesktopCaptureForTests(): void {
  activeCaptureTokens.clear();
}

function closestMatch(el: Element | null | undefined, selector: string): Element | null {
  if (!el || typeof (el as HTMLElement).closest !== 'function') return null;
  return (el as HTMLElement).closest(selector);
}

function hasVisibleDomMatch(doc: Document | null | undefined, selector: string): boolean {
  if (!doc) return false;
  if (typeof doc.querySelectorAll === 'function') {
    const matches = doc.querySelectorAll(selector);
    for (let i = 0; i < matches.length; i += 1) {
      const el = matches[i];
      if (!el) continue;
      if (closestMatch(el, '[aria-hidden="true"], [hidden]')) continue;
      return true;
    }
    return false;
  }
  const match = doc.querySelector(selector);
  if (!match) return false;
  return !closestMatch(match, '[aria-hidden="true"], [hidden]');
}

export function hasBlockingOverlayForRemoteDesktop(
  doc: Document | null | undefined = typeof document !== 'undefined' ? document : undefined,
): boolean {
  return hasVisibleDomMatch(doc, REMOTE_DESKTOP_BLOCKING_OVERLAY_SELECTOR);
}

function isEditableLocalControl(
  el: Element | null | undefined,
  allowedInputEl?: Element | null,
): boolean {
  if (!el) return false;
  if (allowedInputEl && el === allowedInputEl) return false;
  const htmlEl = el as HTMLElement;
  const tag = htmlEl.tagName;
  if (tag === 'INPUT') {
    const inputType = (
      (htmlEl as HTMLInputElement).type
      || htmlEl.getAttribute?.('type')
      || 'text'
    ).trim().toLowerCase();
    return !NON_TEXT_INPUT_TYPES.has(inputType);
  }
  if (tag === 'TEXTAREA' || tag === 'SELECT') return true;
  const contentEditableAttr = htmlEl.getAttribute?.('contenteditable');
  const contentEditableProp = htmlEl.contentEditable;
  if (
    htmlEl.isContentEditable
    || contentEditableAttr === 'true'
    || contentEditableAttr === ''
    || contentEditableAttr === 'plaintext-only'
    || contentEditableProp === 'true'
    || contentEditableProp === ''
    || contentEditableProp === 'plaintext-only'
  ) {
    return true;
  }
  return Boolean(
    closestMatch(
      htmlEl,
      '[contenteditable="true"], [contenteditable=""], [contenteditable="plaintext-only"], .cm-editor, .fb-editor-cm',
    ),
  );
}

/**
 * Return `true` when `el` belongs to a local input, blocking modal, shortcut
 * recorder, Mini Chat, File Drawer, or other local overlay whose keys must stay local.
 */
export function isRemoteDesktopLocalExcludedElement(
  el: Element | null | undefined,
  allowedInputEl?: Element | null,
): boolean {
  if (!el) return false;
  if (allowedInputEl && el === allowedInputEl) return false;
  if (closestMatch(el, REMOTE_DESKTOP_EXCLUDED_SELECTOR)) return true;
  return isEditableLocalControl(el, allowedInputEl);
}

/**
 * Return `true` when `el` is inside an interactive Remote Desktop control surface
 * (excluding Wall tiles and local excluded inputs/overlays).
 */
export function isRemoteDesktopControlSurfaceElement(
  el: Element | null | undefined,
  allowedInputEl?: Element | null,
): boolean {
  if (!el) return false;
  if (isRemoteDesktopLocalExcludedElement(el, allowedInputEl)) return false;
  if (closestMatch(el, REMOTE_DESKTOP_WALL_SELECTOR)) return false;
  return Boolean(
    closestMatch(el, REMOTE_DESKTOP_CONTROL_SURFACE_SELECTOR)
    || closestMatch(el, REMOTE_DESKTOP_WORKSPACE_SELECTOR),
  );
}

export interface ShouldCaptureRemoteDesktopOptions {
  isSurfaceVisible: boolean;
  mobileTextOpen: boolean;
  panelEl?: Element | null;
  stageEl?: Element | null;
  imeEl?: Element | null;
  activeElement?: Element | null;
  doc?: Document | null;
}

/**
 * Decide whether an open Remote Desktop panel should capture keyboard shortcuts.
 * Intentionally does NOT require `inputEnabled` so shortcuts like `Cmd+R` cannot
 * reload IM.codes while connecting, reconnecting, or switching displays.
 */
export function shouldCaptureRemoteDesktopForFocus(
  options: ShouldCaptureRemoteDesktopOptions,
): boolean {
  const {
    isSurfaceVisible,
    mobileTextOpen,
    panelEl = null,
    stageEl = null,
    imeEl = null,
    doc = typeof document !== 'undefined' ? document : null,
  } = options;
  if (!isSurfaceVisible || mobileTextOpen) return false;
  if (doc?.hidden) return false;
  if (hasBlockingOverlayForRemoteDesktop(doc)) return false;

  const active = options.activeElement !== undefined
    ? options.activeElement
    : (doc?.activeElement ?? null);
  if (stageEl && active === stageEl) return true;
  if (imeEl && active === imeEl) return true;
  if (active === null || active === doc?.body || active === doc?.documentElement) return true;
  if (isRemoteDesktopLocalExcludedElement(active, imeEl)) return false;
  if (panelEl && typeof panelEl.contains === 'function' && panelEl.contains(active)) {
    return true;
  }
  return isRemoteDesktopControlSurfaceElement(active, imeEl);
}

const PURE_MODIFIER_KEYS = new Set([
  'Control',
  'Meta',
  'Alt',
  'Shift',
  'AltGraph',
  'OS',
  'Super',
]);

export interface FallbackShortcutEventLike {
  key: string;
  code: string;
  metaKey: boolean;
  ctrlKey: boolean;
  altKey: boolean;
  shiftKey?: boolean;
  isComposing?: boolean;
  keyCode?: number;
  target?: EventTarget | null;
}

export interface ShouldForwardFallbackOptions {
  shouldCapture: boolean;
  panelEl?: Element | null;
  stageEl?: Element | null;
  imeEl?: Element | null;
  activeElement?: Element | null;
  doc?: Document | null;
}

/**
 * Decide whether the window-level fallback listener should claim and forward a
 * shortcut chord pressed while focus sits on `body` or Remote Desktop toolbar chrome.
 * Leaves bare accessibility keys (`Enter`, `Space`, `Tab`, `Arrow*`, `Escape`) untouched
 * and never intercepts events originating from the stage itself or local inputs/overlays.
 */
export function shouldForwardFallbackRemoteDesktopShortcut(
  event: FallbackShortcutEventLike,
  options: ShouldForwardFallbackOptions,
): boolean {
  if (!options.shouldCapture) return false;
  if (event.isComposing || event.keyCode === 229) return false;

  const doc = options.doc ?? (typeof document !== 'undefined' ? document : null);
  if (hasBlockingOverlayForRemoteDesktop(doc)) return false;

  const targetEl = event.target instanceof Element ? event.target : null;
  if (options.stageEl && targetEl === options.stageEl) return false;
  if (options.imeEl && targetEl === options.imeEl) return false;

  const active = options.activeElement !== undefined
    ? options.activeElement
    : (doc?.activeElement ?? null);
  if (isRemoteDesktopLocalExcludedElement(targetEl, options.imeEl)) return false;
  if (isRemoteDesktopLocalExcludedElement(active, options.imeEl)) return false;

  const isNeutral = (el: Element | null) =>
    el === null || el === doc?.body || el === doc?.documentElement;
  const targetAllowed = isNeutral(targetEl)
    || Boolean(options.panelEl && targetEl && options.panelEl.contains?.(targetEl))
    || isRemoteDesktopControlSurfaceElement(targetEl, options.imeEl);
  if (!targetAllowed) return false;

  const isF5 = event.key === 'F5' || event.code === 'F5';
  const hasModifier = Boolean(event.metaKey || event.ctrlKey || event.altKey);
  if (!isF5 && !hasModifier) return false;
  if (!isF5 && PURE_MODIFIER_KEYS.has(event.key)) return false;
  return true;
}
