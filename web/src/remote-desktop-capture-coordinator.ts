import { getPcAppBridge } from './native-platform.js';

export const REMOTE_DESKTOP_CONTROL_SURFACE_SELECTOR =
  '.remote-desktop-panel, .remote-desktop-canvas, [data-remote-desktop-surface="true"]';

export const REMOTE_DESKTOP_IME_INPUT_ATTR = 'data-remote-desktop-ime-input';

export const REMOTE_DESKTOP_IME_INPUT_SELECTOR =
  '[data-remote-desktop-ime-input="true"], .remote-desktop-external-ime-input';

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
let lastPushedCaptureState: boolean | null = null;

function pushPcAppCaptureState(active: boolean): void {
  if (lastPushedCaptureState === active) return;
  lastPushedCaptureState = active;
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

type StandaloneTabShortcutMatcher = (event: KeyboardEvent) => boolean;
const standaloneTabShortcutMatchers = new Set<StandaloneTabShortcutMatcher>();

/**
 * Register a standalone multi-tab window `tabPrev`/`tabNext` claimer so
 * RemoteDesktopPanel's key handlers defer cleanly regardless of window
 * capture-phase listener registration order.
 */
export function registerStandaloneTabShortcutMatcher(
  matcher: StandaloneTabShortcutMatcher,
): () => void {
  standaloneTabShortcutMatchers.add(matcher);
  return () => {
    standaloneTabShortcutMatchers.delete(matcher);
  };
}

export function shouldDeferToStandaloneTabShortcut(event: KeyboardEvent): boolean {
  for (const matcher of standaloneTabShortcutMatchers) {
    if (matcher(event)) return true;
  }
  return false;
}

export interface FallbackForwardedKeyEntry {
  mappedCode: string;
  mappedKey: string;
  modifiers: { control: boolean; alt: boolean; meta?: boolean };
  neededModCodes: string[];
}

export interface FallbackShortcutTracker {
  hasModifier(code: string): boolean;
  pressMissingModifiers(
    neededMods: readonly FallbackModifierKey[],
    sendKeyDown: (mod: FallbackModifierKey) => boolean,
  ): FallbackModifierKey[];
  recordForwarded(eventCode: string, entry: FallbackForwardedKeyEntry): void;
  markCommandBridgeUsed(): void;
  isCommandBridgeUsed(): boolean;
  releaseUnusedModifiers(
    sendKeyUp: (mod: FallbackModifierKey) => void,
    extraPressed?: readonly FallbackModifierKey[],
  ): void;
  consumeKeyUp(eventCode: string): {
    entry: FallbackForwardedKeyEntry;
    modsToRelease: FallbackModifierKey[];
    releaseCommandBridge: boolean;
  } | null;
  reconcileModifiers(
    modifiers: { control: boolean; alt: boolean; shift: boolean; meta: boolean },
    exceptCode?: string,
  ): { clearedCommandBridge: boolean };
  releaseAll(
    sendKey: (code: string, key: string, modifiers: { control: boolean; alt: boolean; meta?: boolean }) => void,
  ): { releaseCommandBridge: boolean };
  reset(): void;
}

/**
 * Tracks fallback-forwarded keys and synthetic modifiers alongside the remote
 * client's modifier ledger so overlapping/sequential chords stay accurate even
 * when `reconcileModifiers` releases a modifier between chords.
 */
export function createFallbackShortcutTracker(): FallbackShortcutTracker {
  const forwardedKeys = new Map<string, FallbackForwardedKeyEntry>();
  const syntheticModifiers = new Map<string, FallbackModifierKey>();
  let usedCommandBridge = false;

  const collectNeededModCodes = (): Set<string> => {
    const needed = new Set<string>();
    for (const entry of forwardedKeys.values()) {
      for (const code of entry.neededModCodes) needed.add(code);
    }
    return needed;
  };

  const releaseUnneeded = (
    keepCodes: ReadonlySet<string> | undefined,
    sendKeyUp: (mod: FallbackModifierKey) => void,
  ) => {
    const held = [...syntheticModifiers.entries()].reverse();
    for (const [code, mod] of held) {
      if (keepCodes?.has(code)) continue;
      syntheticModifiers.delete(code);
      sendKeyUp(mod);
    }
  };

  return {
    hasModifier: (code) => syntheticModifiers.has(code),
    pressMissingModifiers(neededMods, sendKeyDown) {
      const pressedNow: FallbackModifierKey[] = [];
      for (const mod of neededMods) {
        if (syntheticModifiers.has(mod.code)) continue;
        if (sendKeyDown(mod)) {
          syntheticModifiers.set(mod.code, mod);
          pressedNow.push(mod);
        }
      }
      return pressedNow;
    },
    recordForwarded(eventCode, entry) {
      forwardedKeys.set(eventCode, entry);
    },
    markCommandBridgeUsed() {
      usedCommandBridge = true;
    },
    isCommandBridgeUsed: () => usedCommandBridge,
    releaseUnusedModifiers(sendKeyUp, extraPressed) {
      if (extraPressed && extraPressed.length === 0) return;
      releaseUnneeded(collectNeededModCodes(), sendKeyUp);
    },
    consumeKeyUp(eventCode) {
      const entry = forwardedKeys.get(eventCode);
      if (!entry) return null;
      forwardedKeys.delete(eventCode);
      const modsToRelease: FallbackModifierKey[] = [];
      releaseUnneeded(collectNeededModCodes(), (mod) => {
        modsToRelease.push(mod);
      });
      const releaseCommandBridge = forwardedKeys.size === 0 && usedCommandBridge;
      if (releaseCommandBridge) usedCommandBridge = false;
      return { entry, modsToRelease, releaseCommandBridge };
    },
    reconcileModifiers(modifiers, exceptCode) {
      const kindByCode: Readonly<Record<string, keyof typeof modifiers>> = {
        ControlLeft: 'control',
        AltLeft: 'alt',
        ShiftLeft: 'shift',
        MetaLeft: 'meta',
      };
      let clearedCommandBridge = false;
      for (const code of [...syntheticModifiers.keys()]) {
        if (code === exceptCode) continue;
        const kind = kindByCode[code];
        if (kind && modifiers[kind] === false) {
          syntheticModifiers.delete(code);
        }
      }
      if (usedCommandBridge && (modifiers.control === false && modifiers.meta === false)) {
        usedCommandBridge = false;
        clearedCommandBridge = true;
      }
      return { clearedCommandBridge };
    },
    releaseAll(sendKey) {
      const entries = [...forwardedKeys.values()];
      forwardedKeys.clear();
      for (const entry of entries) {
        sendKey(entry.mappedCode, entry.mappedKey, entry.modifiers);
      }
      releaseUnneeded(undefined, (mod) => {
        sendKey(mod.code, mod.key, { control: false, alt: false });
      });
      const releaseCommandBridge = usedCommandBridge;
      usedCommandBridge = false;
      return { releaseCommandBridge };
    },
    reset() {
      forwardedKeys.clear();
      syntheticModifiers.clear();
      usedCommandBridge = false;
    },
  };
}

export interface RemoteDesktopCaptureController {
  registerPanel(
    hostKey: string,
    getOptions: () => ShouldCaptureRemoteDesktopOptions,
  ): () => void;
  setActiveHost(hostKey: string | null, minimized?: boolean): void;
  sync(windowBlurred?: boolean): boolean;
  isWindowBlurred(): boolean;
  dispose(): void;
}

/**
 * Workspace-level capture owner that coordinates multi-tab handoffs inside one
 * synchronous commit without emitting a transient `false` IPC call between
 * the outgoing tab's cleanup and the incoming tab's mount/activation, while
 * persisting actual window blur state until a real `focus` event arrives.
 */
export function createRemoteDesktopCaptureController(): RemoteDesktopCaptureController {
  const token = Symbol('remote-desktop-capture-controller');
  const panels = new Map<string, () => ShouldCaptureRemoteDesktopOptions>();
  let activeHostKey: string | null = null;
  let minimized = false;
  let windowBlurred = false;
  let disposed = false;

  const sync = (nextWindowBlurred?: boolean): boolean => {
    if (typeof nextWindowBlurred === 'boolean') {
      windowBlurred = nextWindowBlurred;
    }
    if (disposed || minimized || !activeHostKey || windowBlurred) {
      releaseRemoteDesktopCapture(token);
      return false;
    }
    const reader = panels.get(activeHostKey);
    const shouldCapture = reader
      ? shouldCaptureRemoteDesktopForFocus(reader())
      // During a same-commit switch to a freshly mounted host tab, keep the
      // workspace capture state alive as long as the document/focus allows it
      // until the new panel's mount effect registers its exact refs.
      : shouldCaptureRemoteDesktopForFocus({
          isSurfaceVisible: true,
          mobileTextOpen: false,
        });
    if (shouldCapture) {
      acquireRemoteDesktopCapture(token);
    } else {
      releaseRemoteDesktopCapture(token);
    }
    return shouldCapture;
  };

  return {
    registerPanel(hostKey, getOptions) {
      panels.set(hostKey, getOptions);
      if (activeHostKey === hostKey) {
        sync();
      }
      return () => {
        panels.delete(hostKey);
        if (!disposed && activeHostKey === hostKey && panels.size === 0) {
          releaseRemoteDesktopCapture(token);
        }
      };
    },
    setActiveHost(hostKey, nextMinimized = false) {
      activeHostKey = hostKey;
      minimized = nextMinimized;
      sync();
    },
    sync,
    isWindowBlurred: () => windowBlurred,
    dispose() {
      disposed = true;
      activeHostKey = null;
      windowBlurred = false;
      panels.clear();
      releaseRemoteDesktopCapture(token);
    },
  };
}

export function resetRemoteDesktopCaptureForTests(): void {
  activeCaptureTokens.clear();
  lastPushedCaptureState = null;
  standaloneTabShortcutMatchers.clear();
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

/**
 * Return `true` when `el` is Remote Desktop's own hidden IME input inside a
 * Remote Desktop control surface (never a local editable form field).
 */
export function isRemoteDesktopImeInputElement(el: Element | null | undefined): boolean {
  if (!el) return false;
  if (!closestMatch(el, REMOTE_DESKTOP_IME_INPUT_SELECTOR)) return false;
  if (closestMatch(el, REMOTE_DESKTOP_WALL_SELECTOR)) return false;
  return Boolean(
    closestMatch(el, REMOTE_DESKTOP_CONTROL_SURFACE_SELECTOR)
    || closestMatch(el, REMOTE_DESKTOP_WORKSPACE_SELECTOR),
  );
}

function isEditableLocalControl(
  el: Element | null | undefined,
  allowedInputEl?: Element | null,
): boolean {
  if (!el) return false;
  if (allowedInputEl && el === allowedInputEl) return false;
  if (isRemoteDesktopImeInputElement(el)) return false;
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
  defaultPrevented?: boolean;
  getModifierState?: (keyArg: string) => boolean;
  target?: EventTarget | null;
}

export interface ShouldForwardFallbackOptions {
  shouldCapture: boolean;
  inputEnabled?: boolean;
  panelEl?: Element | null;
  stageEl?: Element | null;
  imeEl?: Element | null;
  activeElement?: Element | null;
  doc?: Document | null;
}

export interface FallbackModifierKey {
  code: 'ControlLeft' | 'AltLeft' | 'ShiftLeft' | 'MetaLeft';
  key: 'Control' | 'Alt' | 'Shift' | 'Meta';
}

/**
 * Return `true` for modifier chords (excluding pure modifier presses and IME
 * composition) and `F5` that must not trigger local reload/app shortcuts while
 * Remote Desktop capture is active.
 */
export function isProtectedRemoteDesktopShortcutChord(
  event: FallbackShortcutEventLike,
): boolean {
  if (event.isComposing || event.keyCode === 229) return false;
  const isF5 = event.key === 'F5' || event.code === 'F5';
  const hasModifier = Boolean(event.metaKey || event.ctrlKey || event.altKey);
  if (!isF5 && !hasModifier) return false;
  if (!isF5 && PURE_MODIFIER_KEYS.has(event.key)) return false;
  return true;
}

/**
 * Compute ordered remote modifier key-down transitions needed to accompany a
 * fallback chord pressed outside the stage (e.g. on a toolbar button or body),
 * where the standalone modifier key-down events were never sent to the remote.
 * Apple controller `metaKey` is intentionally omitted because RemoteDesktopPanel's
 * command bridge handles it directly.
 */
export function resolveFallbackChordModifiers(
  event: Pick<FallbackShortcutEventLike, 'ctrlKey' | 'altKey' | 'shiftKey' | 'metaKey' | 'getModifierState'>,
  options: {
    appleController: boolean;
    targetPlatform: 'windows' | 'macos' | 'linux' | null;
  },
): FallbackModifierKey[] {
  const readMod = (name: string, fallback: boolean) => (
    event.getModifierState ? event.getModifierState(name) : fallback
  );
  const ctrlKey = readMod('Control', event.ctrlKey);
  const altKey = readMod('Alt', event.altKey);
  const shiftKey = readMod('Shift', Boolean(event.shiftKey));
  const controlAsCommand = !options.appleController && options.targetPlatform === 'macos';
  const result: FallbackModifierKey[] = [];
  if (ctrlKey) {
    result.push(
      controlAsCommand
        ? { code: 'MetaLeft', key: 'Meta' }
        : { code: 'ControlLeft', key: 'Control' },
    );
  }
  if (altKey) {
    result.push({ code: 'AltLeft', key: 'Alt' });
  }
  if (shiftKey) {
    result.push({ code: 'ShiftLeft', key: 'Shift' });
  }
  return result;
}

/**
 * Decide whether the window-level fallback listener should claim (and, when
 * `inputEnabled`, forward) a shortcut chord while Remote Desktop capture is active.
 * Leaves bare accessibility keys (`Enter`, `Space`, `Tab`, `Arrow*`, `Escape`)
 * untouched and never intercepts local inputs/overlays or events already owned
 * by an input-enabled stage/IME surface.
 */
export function shouldForwardFallbackRemoteDesktopShortcut(
  event: FallbackShortcutEventLike,
  options: ShouldForwardFallbackOptions,
): boolean {
  if (!options.shouldCapture) return false;
  if (event.defaultPrevented) return false;
  if (!isProtectedRemoteDesktopShortcutChord(event)) return false;

  const doc = options.doc ?? (typeof document !== 'undefined' ? document : null);
  if (hasBlockingOverlayForRemoteDesktop(doc)) return false;

  const inputEnabled = options.inputEnabled !== false;
  const targetEl = event.target instanceof Element ? event.target : null;
  if (inputEnabled && options.stageEl && targetEl === options.stageEl) return false;
  if (inputEnabled && (
    (options.imeEl && targetEl === options.imeEl)
    || isRemoteDesktopImeInputElement(targetEl)
  )) {
    return false;
  }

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
  return targetAllowed;
}
