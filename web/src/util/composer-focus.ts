export interface FocusComposerOptions {
  /** Place the caret at the end of the composer's text after focusing. */
  moveCursorToEnd?: boolean;
  /** Alias for `moveCursorToEnd` used by keyboard shortcut callers. */
  moveCaretToEnd?: boolean;
}

type ComposerFocusHandler = (options?: FocusComposerOptions) => boolean;

const composerFocusHandlers = new WeakMap<HTMLElement, ComposerFocusHandler>();

/**
 * Register a component-owned focus/enter-typing handler for a composer element
 * so external `inputRef` callers can transition out of non-editable touch-lock
 * states before focusing.
 */
export function registerComposerFocusHandler(
  el: HTMLElement | null,
  handler: ComposerFocusHandler,
): () => void {
  if (!el) return () => {};
  composerFocusHandlers.set(el, handler);
  return () => {
    if (composerFocusHandlers.get(el) === handler) {
      composerFocusHandlers.delete(el);
    }
  };
}

/** Collapse selection to the end of `el` when the Selection API is available.
 * Prefers a trailing editable Text node (including zero-width caret anchors)
 * over an element boundary so iOS WebKit computes a valid caret rect. */
export function moveCaretToEnd(el: HTMLElement): void {
  try {
    const sel = window.getSelection();
    const range = document.createRange();
    let tail: Node | null = el.lastChild;
    while (tail) {
      if (tail.nodeType === 1 && (tail as HTMLElement).dataset?.inlineVoiceRobot === 'true') {
        tail = tail.previousSibling;
        continue;
      }
      if (tail.nodeType === 3 && (tail.textContent ?? '').length === 0) {
        tail = tail.previousSibling;
        continue;
      }
      break;
    }
    if (tail && tail.nodeType === 3 && (tail.textContent ?? '').length > 0) {
      range.setStart(tail, (tail as Text).data.length);
      range.collapse(true);
    } else {
      range.selectNodeContents(el);
      range.collapse(false);
    }
    sel?.removeAllRanges();
    sel?.addRange(range);
  } catch { /* ignore jsdom or detached node selection failures */ }
}

/**
 * Intentionally enter typing mode and focus a composer element, delegating to
 * any registered SessionControls lock-release handler first.
 */
export function focusComposerElement(
  el: HTMLElement | null | undefined,
  options?: FocusComposerOptions,
): boolean {
  if (!el || !el.isConnected) return false;
  const shouldMoveToEnd = Boolean(options?.moveCursorToEnd || options?.moveCaretToEnd);
  const normalizedOptions = shouldMoveToEnd ? { ...options, moveCursorToEnd: true } : options;
  const registered = composerFocusHandlers.get(el);
  if (registered) {
    return registered(normalizedOptions);
  }
  if (el.classList.contains('controls-input-disabled')) {
    return false;
  }
  if (el.getAttribute('contenteditable') !== 'true') {
    el.setAttribute('contenteditable', 'true');
  }
  try {
    el.focus({ preventScroll: true });
  } catch {
    el.focus();
  }
  if (shouldMoveToEnd) {
    moveCaretToEnd(el);
  }
  return document.activeElement === el;
}

/** Return true when focus is not currently held by any specific DOM control. */
export function isNeutralActiveElement(
  activeEl: Element | null,
  doc: Document | undefined = typeof document !== 'undefined' ? document : undefined,
): boolean {
  return !activeEl || activeEl === doc?.body || activeEl === doc?.documentElement;
}

/**
 * Return true when `el` belongs to a user-driven overlay, floating panel,
 * shortcut recorder, or active non-composer form field that navigation
 * auto-focus must never override.
 */
export function isProtectedFocusTarget(el: Element | null): boolean {
  if (!el) return false;
  if (el.closest?.('.floating-panel, [role="dialog"], [aria-modal="true"], [data-shortcut-recording="true"]')) {
    return true;
  }
  const insideHiddenPane = Boolean(el.closest?.('.session-pane-inactive, [data-visible="false"]'));
  if (insideHiddenPane) return false;
  const tagName = el.tagName;
  if (tagName === 'INPUT' || tagName === 'TEXTAREA' || tagName === 'SELECT') {
    return !el.classList?.contains('xterm-helper-textarea');
  }
  if (el.getAttribute?.('contenteditable') === 'true' && !el.classList?.contains('controls-input')) {
    return true;
  }
  return false;
}

/**
 * Return true when an armed navigation focus guard may move focus into `expectedEl`.
 * Protects explicit overlays/panels/inputs while recovering from `body`, hidden panes,
 * stale terminal textareas, or pre-switch navigation buttons.
 */
export function canReassertNavigationComposerFocus(
  activeEl: Element | null,
  expectedEl: HTMLElement | null,
  doc: Document | undefined = typeof document !== 'undefined' ? document : undefined,
): boolean {
  if (!expectedEl || !expectedEl.isConnected) return false;
  if (activeEl === expectedEl || (activeEl && expectedEl.contains(activeEl))) return false;
  if (isNeutralActiveElement(activeEl, doc)) return true;
  if (activeEl && isProtectedFocusTarget(activeEl)) return false;
  return true;
}
