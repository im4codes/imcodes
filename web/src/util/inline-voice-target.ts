export type EditableVoiceControl = HTMLInputElement | HTMLTextAreaElement;

const ALLOWED_INPUT_TYPES = new Set(['', 'text', 'search']);

const EXCLUDED_ANCESTOR_SELECTOR = [
  '.controls-wrapper',
  '.subcard-input-area',
  '.voice-overlay',
  '.xterm',
  '[data-inline-voice-ignore="true"]',
].join(', ');

export interface InlineVoiceSnapshot {
  prefix: string;
  suffix: string;
  committed: string;
}

export interface ApplyInlineVoiceOptions {
  isFinal?: boolean;
  dispatchChange?: boolean;
}

export interface ApplyInlineVoiceResult {
  nextValue: string;
  nextCommitted: string;
  insertedText: string;
}

/**
 * Determine whether a focused DOM target should receive the global inline
 * voice microphone button.
 */
export function isEligibleGlobalInlineVoiceTarget(
  el: EventTarget | null,
): el is EditableVoiceControl {
  if (!el || typeof el !== 'object') return false;
  const candidate = el as HTMLElement;
  if (!candidate.isConnected) return false;

  const isTextArea = typeof HTMLTextAreaElement !== 'undefined' && el instanceof HTMLTextAreaElement;
  const isInput = typeof HTMLInputElement !== 'undefined' && el instanceof HTMLInputElement;
  if (!isTextArea && !isInput) return false;

  const control = el as EditableVoiceControl;
  if (control.disabled || control.readOnly) return false;

  if (isInput) {
    // Reject non-text input types (password, number, email, url, tel, date, checkbox, etc.).
    const attrType = (control.getAttribute('type') ?? '').trim().toLowerCase();
    const resolvedType = attrType || (control.type ?? '').trim().toLowerCase();
    if (!ALLOWED_INPUT_TYPES.has(resolvedType)) return false;
  }

  if (typeof control.closest === 'function' && control.closest(EXCLUDED_ANCESTOR_SELECTOR)) {
    return false;
  }

  return true;
}

/**
 * Snapshot prefix/suffix text around the current selection so streaming voice
 * transcripts can be inserted in the middle of existing content without loss.
 */
export function captureInlineVoiceSnapshot(el: EditableVoiceControl): InlineVoiceSnapshot {
  const value = el.value ?? '';
  let start: number;
  let end: number;
  try {
    start = typeof el.selectionStart === 'number' ? el.selectionStart : value.length;
    end = typeof el.selectionEnd === 'number' ? el.selectionEnd : value.length;
  } catch {
    start = value.length;
    end = value.length;
  }
  const safeStart = Math.max(0, Math.min(value.length, Math.min(start, end)));
  const safeEnd = Math.max(safeStart, Math.min(value.length, Math.max(start, end)));
  return {
    prefix: value.slice(0, safeStart),
    suffix: value.slice(safeEnd),
    committed: '',
  };
}

function resolveNativeValueSetter(el: EditableVoiceControl): ((value: string) => void) | null {
  const proto = typeof HTMLTextAreaElement !== 'undefined' && el instanceof HTMLTextAreaElement
    ? HTMLTextAreaElement.prototype
    : (typeof HTMLInputElement !== 'undefined' && el instanceof HTMLInputElement
        ? HTMLInputElement.prototype
        : null);
  if (!proto) return null;
  const descriptor = Object.getOwnPropertyDescriptor(proto, 'value');
  return typeof descriptor?.set === 'function'
    ? (value: string) => descriptor.set!.call(el, value)
    : null;
}

function dispatchInputEvent(el: EditableVoiceControl, data: string): void {
  try {
    if (typeof InputEvent === 'function') {
      el.dispatchEvent(new InputEvent('input', {
        bubbles: true,
        inputType: 'insertText',
        data,
      }));
      return;
    }
  } catch {
    // Fallback for restricted/older runtimes whose InputEvent constructor throws.
  }
  el.dispatchEvent(new Event('input', { bubbles: true }));
}

export function dispatchInlineVoiceChange(el: EditableVoiceControl): void {
  if (!el.isConnected) return;
  el.dispatchEvent(new Event('change', { bubbles: true }));
}

/**
 * Merge a streaming transcript segment (supporting both cumulative and
 * per-utterance incremental engines) into the target control via native value
 * setter so Preact controlled inputs/textareas stay fully synchronized.
 */
export function applyInlineVoiceTextToControl(
  el: EditableVoiceControl,
  snapshot: InlineVoiceSnapshot,
  segmentText: string,
  options: ApplyInlineVoiceOptions = {},
): ApplyInlineVoiceResult {
  const rawSegment = segmentText ?? '';
  let insertedText: string;
  if (!snapshot.committed) {
    insertedText = rawSegment;
  } else if (!rawSegment) {
    insertedText = snapshot.committed;
  } else if (rawSegment.startsWith(snapshot.committed)) {
    insertedText = rawSegment;
  } else {
    insertedText = snapshot.committed + rawSegment;
  }

  const nextValue = snapshot.prefix + insertedText + snapshot.suffix;
  const nativeSetter = resolveNativeValueSetter(el);
  if (nativeSetter) {
    nativeSetter(nextValue);
  } else {
    el.value = nextValue;
  }

  const caret = snapshot.prefix.length + insertedText.length;
  try {
    if (typeof el.setSelectionRange === 'function') {
      el.setSelectionRange(caret, caret);
    }
  } catch {
    // Ignore selection errors on restricted input types.
  }

  dispatchInputEvent(el, rawSegment);
  if (options.dispatchChange) {
    dispatchInlineVoiceChange(el);
  }

  const nextCommitted = options.isFinal && rawSegment
    ? insertedText
    : snapshot.committed;

  return { nextValue, nextCommitted, insertedText };
}
