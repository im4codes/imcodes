export type EditableVoiceControl = HTMLInputElement | HTMLTextAreaElement;

export type InlineVoiceTranscriptMode = 'cumulative' | 'incremental';

const ALLOWED_INPUT_TYPES = new Set(['', 'text', 'search']);

const EXCLUDED_ANCESTOR_SELECTOR = [
  '.controls-wrapper',
  '.subcard-input-area',
  '.voice-overlay',
  '.xterm',
  '[data-inline-voice-ignore="true"]',
].join(', ');

export interface InlineVoiceSnapshot {
  initialValue: string;
  selectionStart: number;
  selectionEnd: number;
  prefix: string;
  suffix: string;
  committed: string;
  lastWrittenValue: string;
  hasWritten: boolean;
}

export interface ApplyInlineVoiceOptions {
  /**
   * Explicit transcript contract:
   * - `'cumulative'` (default, matching `VoiceInput`): replaces the current
   *   dictation span with the full session transcript (safe for prefix recovery,
   *   shorter revisions, and repeated finals).
   * - `'incremental'`: appends per-utterance segments after `snapshot.committed`.
   */
  mode?: InlineVoiceTranscriptMode;
  isFinal?: boolean;
  dispatchChange?: boolean;
}

export type ApplyInlineVoiceStatus =
  | 'applied'
  | 'ignored_empty'
  | 'restored_empty'
  | 'aborted_target'
  | 'aborted_external_edit';

export interface ApplyInlineVoiceResult {
  status: ApplyInlineVoiceStatus;
  nextValue: string;
  nextCommitted: string;
  insertedText: string;
  lastWrittenValue: string;
  hasWritten: boolean;
  dispatchedChange: boolean;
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
 * Snapshot initial text, selection, and prefix/suffix around the active
 * selection so streaming voice transcripts can replace only our dictation
 * range without losing surrounding text or overwriting external edits.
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
    initialValue: value,
    selectionStart: safeStart,
    selectionEnd: safeEnd,
    prefix: value.slice(0, safeStart),
    suffix: value.slice(safeEnd),
    committed: '',
    lastWrittenValue: value,
    hasWritten: false,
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

function writeControlValue(
  el: EditableVoiceControl,
  nextValue: string,
  selStart: number,
  selEnd: number,
): void {
  const nativeSetter = resolveNativeValueSetter(el);
  if (nativeSetter) {
    nativeSetter(nextValue);
  } else {
    el.value = nextValue;
  }
  try {
    if (typeof el.setSelectionRange === 'function') {
      el.setSelectionRange(selStart, selEnd);
    }
  } catch {
    // Ignore selection errors on restricted input types.
  }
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
 * Apply a voice transcript update into `el` strictly within the captured
 * dictation span. Uses explicit `mode` (`'cumulative'` by default for
 * `VoiceInput`, `'incremental'` for per-segment engines), preserves original
 * selection on empty transcripts, and aborts safely if the control became
 * ineligible or was modified externally since our last write.
 */
export function applyInlineVoiceTextToControl(
  el: EditableVoiceControl,
  snapshot: InlineVoiceSnapshot,
  segmentText: string,
  options: ApplyInlineVoiceOptions = {},
): ApplyInlineVoiceResult {
  const mode: InlineVoiceTranscriptMode = options.mode ?? 'cumulative';
  const currentValue = el.value ?? '';

  if (!isEligibleGlobalInlineVoiceTarget(el)) {
    return {
      status: 'aborted_target',
      nextValue: currentValue,
      nextCommitted: snapshot.committed,
      insertedText: '',
      lastWrittenValue: snapshot.lastWrittenValue,
      hasWritten: snapshot.hasWritten,
      dispatchedChange: false,
    };
  }

  if (currentValue !== snapshot.lastWrittenValue) {
    return {
      status: 'aborted_external_edit',
      nextValue: currentValue,
      nextCommitted: snapshot.committed,
      insertedText: '',
      lastWrittenValue: snapshot.lastWrittenValue,
      hasWritten: snapshot.hasWritten,
      dispatchedChange: false,
    };
  }

  const rawSegment = segmentText ?? '';
  const insertedText = mode === 'incremental'
    ? snapshot.committed + rawSegment
    : rawSegment;

  // Empty transcript handling: never delete the user's selected text when nothing was recognized.
  if (!insertedText) {
    if (!snapshot.hasWritten) {
      return {
        status: 'ignored_empty',
        nextValue: snapshot.initialValue,
        nextCommitted: snapshot.committed,
        insertedText: '',
        lastWrittenValue: snapshot.lastWrittenValue,
        hasWritten: false,
        dispatchedChange: false,
      };
    }
    writeControlValue(el, snapshot.initialValue, snapshot.selectionStart, snapshot.selectionEnd);
    dispatchInputEvent(el, '');
    const dispatchedChange = Boolean(options.dispatchChange);
    if (dispatchedChange) {
      dispatchInlineVoiceChange(el);
    }
    return {
      status: 'restored_empty',
      nextValue: snapshot.initialValue,
      nextCommitted: '',
      insertedText: '',
      lastWrittenValue: snapshot.initialValue,
      hasWritten: false,
      dispatchedChange,
    };
  }

  const nextValue = snapshot.prefix + insertedText + snapshot.suffix;
  const caret = snapshot.prefix.length + insertedText.length;
  writeControlValue(el, nextValue, caret, caret);
  dispatchInputEvent(el, rawSegment);

  const dispatchedChange = Boolean(options.dispatchChange);
  if (dispatchedChange) {
    dispatchInlineVoiceChange(el);
  }

  const nextCommitted = mode === 'incremental'
    ? (options.isFinal && rawSegment ? insertedText : snapshot.committed)
    : (options.isFinal ? insertedText : snapshot.committed);

  return {
    status: 'applied',
    nextValue,
    nextCommitted,
    insertedText,
    lastWrittenValue: nextValue,
    hasWritten: true,
    dispatchedChange,
  };
}
