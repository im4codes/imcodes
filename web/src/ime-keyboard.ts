type MaybeKeyboardEvent = {
  isComposing?: boolean;
  key?: string;
  keyCode?: number;
  nativeEvent?: {
    isComposing?: boolean;
    keyCode?: number;
  };
};

export function isImeComposingKeyEvent(event: MaybeKeyboardEvent): boolean {
  return event.isComposing === true
    || event.nativeEvent?.isComposing === true
    || event.keyCode === 229
    || event.nativeEvent?.keyCode === 229
    || event.key === 'Process';
}

type MaybeTrustedInputEvent = {
  isTrusted?: boolean;
  isComposing?: boolean;
  inputType?: string;
};

/**
 * Self-heal stale IME composing state only when a trusted browser `InputEvent`
 * explicitly reports `isComposing === false` outside composition text insertion,
 * preserving synthetic non-trusted test events during simulated IME sequences.
 */
export function shouldHealImeOnInputEvent(event: MaybeTrustedInputEvent): boolean {
  return event.isTrusted === true
    && event.isComposing === false
    && event.inputType !== 'insertCompositionText';
}

/**
 * Self-heal stale IME composing state on a trusted keydown that is not itself
 * an IME composition keystroke (`isComposing`, `keyCode === 229`, or `Process`).
 */
export function shouldHealImeOnKeyDownEvent(
  event: MaybeKeyboardEvent & { isTrusted?: boolean },
): boolean {
  return event.isTrusted === true && !isImeComposingKeyEvent(event);
}
