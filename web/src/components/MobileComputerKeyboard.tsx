import type { JSX } from 'preact';
import { useEffect, useLayoutEffect, useRef, useState } from 'preact/hooks';
import { useTranslation } from 'react-i18next';
import {
  focusRemoteDesktopMobileInput,
  isRemoteDesktopMobileLineBreak,
  REMOTE_DESKTOP_COMBO_QUICK_KEYS,
  REMOTE_DESKTOP_COMPUTER_CASE_KEY,
  REMOTE_DESKTOP_COMPUTER_KEYBOARD_DEFAULT_PAGE,
  REMOTE_DESKTOP_COMPUTER_KEYBOARD_PAGES,
  REMOTE_DESKTOP_GLOBAL_MODIFIER_KEYS,
  remoteDesktopComputerKeyLabel,
  remoteDesktopComputerUpperKey,
  remoteDesktopGlobalModifierLabel,
  remoteDesktopMobileDeletionKey,
  remoteDesktopMobileEditingKey,
  splitRemoteDesktopMobileTextEnter,
  type RemoteDesktopChordKey,
  type RemoteDesktopComputerKeySpec,
  type RemoteDesktopTargetPlatform,
} from '../remote-desktop-keyboard.js';
import { DPAD_ARROW_SEQUENCES, MobileDpad } from './MobileDpad.js';

export type MobileKeyboardTab = 'ime' | 'keys';

export type MobileModifierHoldMode = 'oneshot' | 'locked';

export interface HeldMobileModifier extends RemoteDesktopChordKey {
  mode: MobileModifierHoldMode;
}

const COMPUTER_KEYBOARD_SWIPE_JITTER_PX = 8;
const COMPUTER_KEYBOARD_SWIPE_COMMIT_RATIO = 0.2;
const COMPUTER_KEY_SWIPE_UP_PX = 14;
const COMPUTER_KEY_SWIPE_CLICK_GUARD_MS = 400;
const MOBILE_EDITING_KEY_DEDUPE_MS = 150;
export const MOBILE_KEY_TAP_FLASH_MS = 180;

export function clearKeyPressedTimers(
  timers: Map<HTMLElement, ReturnType<typeof setTimeout>>,
): void {
  for (const [el, timer] of timers.entries()) {
    clearTimeout(timer);
    el.classList.remove('is-key-pressed');
  }
  timers.clear();
}

export function reapplyKeyPressedTimers(
  timers: ReadonlyMap<HTMLElement, ReturnType<typeof setTimeout>>,
): void {
  for (const el of timers.keys()) {
    if ((el as HTMLButtonElement).disabled || el.getAttribute('aria-disabled') === 'true') {
      continue;
    }
    el.classList.add('is-key-pressed');
  }
}

export function flashKeyPressedElement(
  el: HTMLElement | null | undefined,
  timers: Map<HTMLElement, ReturnType<typeof setTimeout>>,
  durationMs = MOBILE_KEY_TAP_FLASH_MS,
): void {
  if (!el || (el as HTMLButtonElement).disabled || el.getAttribute('aria-disabled') === 'true') return;
  const existing = timers.get(el);
  if (existing !== undefined) {
    clearTimeout(existing);
  }
  el.classList.add('is-key-pressed');
  const timer = setTimeout(() => {
    timers.delete(el);
    el.classList.remove('is-key-pressed');
  }, durationMs);
  timers.set(el, timer);
}

const DPAD_KEY_SPECS: Readonly<Record<string, RemoteDesktopComputerKeySpec>> = {
  [DPAD_ARROW_SEQUENCES.up]: { code: 'ArrowUp', key: 'ArrowUp', modifier: false },
  [DPAD_ARROW_SEQUENCES.down]: { code: 'ArrowDown', key: 'ArrowDown', modifier: false },
  [DPAD_ARROW_SEQUENCES.left]: { code: 'ArrowLeft', key: 'ArrowLeft', modifier: false },
  [DPAD_ARROW_SEQUENCES.right]: { code: 'ArrowRight', key: 'ArrowRight', modifier: false },
};

const ENTER_KEY_SPEC: RemoteDesktopComputerKeySpec = {
  code: 'Enter',
  key: 'Enter',
  modifier: false,
};

export function modifierFlagsForKeys(
  keys: readonly RemoteDesktopChordKey[],
): { control: boolean; alt: boolean } {
  return {
    control: keys.some((k) => k.code === 'ControlLeft' || k.code === 'ControlRight'),
    alt: keys.some((k) => k.code === 'AltLeft' || k.code === 'AltRight'),
  };
}

export function releaseHeldMobileModifiers(
  toRelease: readonly HeldMobileModifier[],
  initialRemaining: readonly HeldMobileModifier[],
  onRelease?: (
    code: string,
    key: string,
    down: boolean,
    modifiers: { control: boolean; alt: boolean },
  ) => void,
): void {
  if (!onRelease || toRelease.length === 0) return;
  let remaining = initialRemaining;
  for (const held of [...toRelease].reverse()) {
    remaining = remaining.filter((k) => k.code !== held.code);
    onRelease(held.code, held.key, false, modifierFlagsForKeys(remaining));
  }
}

export interface MobileComputerKeyboardProps {
  /** Whether text and key inputs can currently be sent. */
  inputEnabled: boolean;
  /** Target platform controlling Option/Alt & Command/Win labels; null uses generic labels. */
  targetPlatform?: RemoteDesktopTargetPlatform;
  /** Optional extra CSS class appended to `.remote-desktop-mobile-keyboard`. */
  className?: string;
  /** Optional inline styles (e.g. dynamic container height budget in short panes). */
  style?: JSX.CSSProperties;
  /** Called when the user closes the mobile keyboard panel. */
  onClose: () => void;
  /** Controlled capitals state when parent preserves case across close/reopen. */
  capitals?: boolean;
  /** Called whenever the user toggles letter case. */
  onCapitalsChange?: (capitals: boolean) => void;
  /** Active tab when controlled; omit to manage `'keys' | 'ime'` internally. */
  tab?: MobileKeyboardTab;
  /** Called whenever the active tab changes. */
  onTabChange?: (tab: MobileKeyboardTab) => void;
  /** Optional external ref attached to the hidden IME textarea. */
  imeInputRef?: { current: HTMLTextAreaElement | null };
  /** Whether the header voice trigger button is shown. */
  voiceAvailable?: boolean;
  /** Called when the header voice trigger button is clicked. */
  onVoiceTrigger?: () => void;
  /** Committed plain text from the IME tab (trailing Enter stripped). */
  onImeText: (text: string) => void;
  /** Called for editing keys from the IME tab (Enter, Backspace, Delete). Defaults to `onKeyPress`. */
  onImeEditingKey?: (key: RemoteDesktopChordKey) => void;
  /**
   * Called for any non-modifier key tap, swipe-up glyph, D-pad arrow, or quick key,
   * with all currently held modifiers and current capitals state.
   */
  onKeyPress: (
    spec: RemoteDesktopComputerKeySpec,
    heldModifiers: readonly HeldMobileModifier[],
    capitals: boolean,
  ) => void;
  /** Optional host-wire modifier transition hook (used by Remote Desktop). */
  onModifierKey?: (
    code: string,
    key: string,
    down: boolean,
    modifiers: { control: boolean; alt: boolean },
  ) => void;
  /** Controlled held modifiers when parent reads/releases them outside the keyboard (e.g. touch clicks). */
  heldModifiers?: readonly HeldMobileModifier[];
  /** Optional listener kept synchronized with current held modifiers. */
  onHeldModifiersChange?: (held: readonly HeldMobileModifier[]) => void;
}

/**
 * Shared mobile virtual keyboard with an `IME` hidden-textarea composition tab
 * and a 3-page `Keys` computer keyboard (sticky tri-state modifiers, quick keys,
 * D-pad, swipeable pages, and swipe-up shift-layer symbols).
 */
export function MobileComputerKeyboard({
  inputEnabled,
  targetPlatform = null,
  className,
  style,
  onClose,
  capitals: controlledCapitals,
  onCapitalsChange,
  tab: controlledTab,
  onTabChange,
  imeInputRef: externalImeInputRef,
  voiceAvailable = false,
  onVoiceTrigger,
  onImeText,
  onImeEditingKey,
  onKeyPress,
  onModifierKey,
  heldModifiers: controlledHeldModifiers,
  onHeldModifiersChange,
}: MobileComputerKeyboardProps) {
  const { t } = useTranslation();
  const [uncontrolledTab, setUncontrolledTab] = useState<MobileKeyboardTab>('keys');
  const activeTab = controlledTab ?? uncontrolledTab;

  const [uncontrolledHeldModifiers, setUncontrolledHeldModifiers] = useState<readonly HeldMobileModifier[]>([]);
  const heldModifiers = controlledHeldModifiers ?? uncontrolledHeldModifiers;
  const heldModifiersRef = useRef<readonly HeldMobileModifier[]>(heldModifiers);
  heldModifiersRef.current = heldModifiers;

  const [computerKeyboardPage, setComputerKeyboardPage] = useState(
    REMOTE_DESKTOP_COMPUTER_KEYBOARD_DEFAULT_PAGE,
  );
  const [uncontrolledCapitals, setUncontrolledCapitals] = useState(false);
  const computerKeyboardCapitals = controlledCapitals ?? uncontrolledCapitals;
  const [computerKeyboardSwipeOffset, setComputerKeyboardSwipeOffset] = useState(0);

  const computerKeyboardSwipeRef = useRef<{
    pointerId: number;
    startX: number;
    startY: number;
    dragging: boolean;
    deltaX: number;
  } | null>(null);
  const computerKeyboardPagesViewportRef = useRef<HTMLDivElement | null>(null);
  const computerKeyPressRef = useRef<{
    pointerId: number;
    startX: number;
    startY: number;
    armed: boolean;
  } | null>(null);
  const computerKeySwipedAtRef = useRef(0);
  const tapFlashTimersRef = useRef(new Map<HTMLElement, ReturnType<typeof setTimeout>>());

  const triggerKeyTapFlash = (el: HTMLElement | null | undefined) => {
    flashKeyPressedElement(el, tapFlashTimersRef.current);
  };

  useLayoutEffect(() => {
    reapplyKeyPressedTimers(tapFlashTimersRef.current);
  });

  const internalImeInputRef = useRef<HTMLTextAreaElement | null>(null);
  const mobileTextInputRef = externalImeInputRef ?? internalImeInputRef;
  const mobileTextComposingRef = useRef(false);
  const mobileTextLastCompositionCommitRef = useRef<string | null>(null);
  const mobileEditingKeySentRef = useRef<{ code: string; at: number } | null>(null);

  const onModifierKeyRef = useRef(onModifierKey);
  onModifierKeyRef.current = onModifierKey;
  const onHeldModifiersChangeRef = useRef(onHeldModifiersChange);
  onHeldModifiersChangeRef.current = onHeldModifiersChange;

  const commitHeldModifiers = (next: readonly HeldMobileModifier[]) => {
    heldModifiersRef.current = next;
    if (controlledHeldModifiers === undefined) {
      setUncontrolledHeldModifiers(next);
    }
    onHeldModifiersChangeRef.current?.(next);
  };

  const releaseAllHeldModifiers = () => {
    const current = heldModifiersRef.current;
    if (current.length === 0) return;
    releaseHeldMobileModifiers(current, current, onModifierKeyRef.current);
    commitHeldModifiers([]);
  };

  const releaseOneShotModifiers = () => {
    const current = heldModifiersRef.current;
    const oneshots = current.filter((k) => k.mode === 'oneshot');
    if (oneshots.length === 0) return;
    releaseHeldMobileModifiers(oneshots, current, onModifierKeyRef.current);
    commitHeldModifiers(current.filter((k) => k.mode === 'locked'));
  };

  useEffect(() => {
    if (!inputEnabled) releaseAllHeldModifiers();
  }, [inputEnabled]);

  useEffect(() => () => {
    clearKeyPressedTimers(tapFlashTimersRef.current);
    releaseAllHeldModifiers();
  }, []);

  const switchTab = (nextTab: MobileKeyboardTab) => {
    if (activeTab === 'keys' && nextTab !== 'keys') releaseAllHeldModifiers();
    if (controlledTab === undefined) setUncontrolledTab(nextTab);
    onTabChange?.(nextTab);
    if (nextTab === 'ime') {
      requestAnimationFrame(() => focusRemoteDesktopMobileInput(mobileTextInputRef.current));
    }
  };

  const handleClose = () => {
    releaseAllHeldModifiers();
    onClose();
  };

  const pressComputerKey = (spec: RemoteDesktopComputerKeySpec) => {
    if (spec.code === REMOTE_DESKTOP_COMPUTER_CASE_KEY.code) {
      const nextCapitals = !computerKeyboardCapitals;
      if (controlledCapitals === undefined) {
        setUncontrolledCapitals(nextCapitals);
      }
      onCapitalsChange?.(nextCapitals);
      return;
    }
    if (!inputEnabled) return;
    if (spec.modifier) {
      const current = heldModifiersRef.current;
      const existing = current.find((k) => k.code === spec.code);
      if (!existing) {
        const next: HeldMobileModifier[] = [...current, { code: spec.code, key: spec.key, mode: 'oneshot' }];
        onModifierKeyRef.current?.(spec.code, spec.key, true, modifierFlagsForKeys(next));
        commitHeldModifiers(next);
      } else if (existing.mode === 'oneshot') {
        commitHeldModifiers(current.map((k) => (k.code === spec.code ? { ...k, mode: 'locked' } : k)));
      } else {
        const remaining = current.filter((k) => k.code !== spec.code);
        onModifierKeyRef.current?.(spec.code, spec.key, false, modifierFlagsForKeys(remaining));
        commitHeldModifiers(remaining);
      }
      return;
    }

    const current = heldModifiersRef.current;
    onKeyPress(spec, current, computerKeyboardCapitals);
    if (current.length > 0) releaseOneShotModifiers();
  };

  const onComputerKeyPointerDown = (event: PointerEvent) => {
    event.preventDefault();
    triggerKeyTapFlash(event.currentTarget as HTMLElement);
    computerKeyPressRef.current = {
      pointerId: event.pointerId,
      startX: event.clientX,
      startY: event.clientY,
      armed: false,
    };
  };

  const showComputerKeySwipe = (key: HTMLElement, state: 'none' | 'tracking' | 'armed') => {
    key.classList.toggle('is-swiping', state === 'tracking');
    key.classList.toggle('is-swipe-armed', state === 'armed');
  };

  const onComputerKeyPointerMove = (event: PointerEvent, spec: RemoteDesktopComputerKeySpec) => {
    const press = computerKeyPressRef.current;
    const key = event.currentTarget as HTMLElement;
    if (!press || press.pointerId !== event.pointerId || !remoteDesktopComputerUpperKey(spec)) return;
    const up = press.startY - event.clientY;
    const dx = Math.abs(event.clientX - press.startX);
    press.armed = up >= COMPUTER_KEY_SWIPE_UP_PX && up > dx;
    showComputerKeySwipe(key, press.armed ? 'armed' : up > 2 && up > dx ? 'tracking' : 'none');
  };

  const onComputerKeyPointerUp = (event: PointerEvent, spec: RemoteDesktopComputerKeySpec) => {
    const key = event.currentTarget as HTMLElement;
    const press = computerKeyPressRef.current;
    computerKeyPressRef.current = null;
    showComputerKeySwipe(key, 'none');
    triggerKeyTapFlash(key);
    const upper = remoteDesktopComputerUpperKey(spec);
    if (!press || press.pointerId !== event.pointerId || !upper) return;
    const dx = event.clientX - press.startX;
    const up = press.startY - event.clientY;
    if (!press.armed && (up < COMPUTER_KEY_SWIPE_UP_PX || up <= Math.abs(dx))) return;
    computerKeySwipedAtRef.current = Date.now();
    pressComputerKey(upper);
  };

  const onComputerKeyPointerCancel = (event: PointerEvent, spec: RemoteDesktopComputerKeySpec) => {
    const press = computerKeyPressRef.current;
    computerKeyPressRef.current = null;
    showComputerKeySwipe(event.currentTarget as HTMLElement, 'none');
    const upper = remoteDesktopComputerUpperKey(spec);
    if (!press || press.pointerId !== event.pointerId || !press.armed || !upper) return;
    computerKeySwipedAtRef.current = Date.now();
    pressComputerKey(upper);
  };

  const onComputerKeyClick = (event: MouseEvent, spec: RemoteDesktopComputerKeySpec) => {
    triggerKeyTapFlash(event.currentTarget as HTMLElement);
    if (Date.now() - computerKeySwipedAtRef.current < COMPUTER_KEY_SWIPE_CLICK_GUARD_MS) {
      computerKeySwipedAtRef.current = 0;
      return;
    }
    pressComputerKey(spec);
  };

  const onComputerKeyboardPagesPointerDown = (event: PointerEvent) => {
    if (computerKeyboardSwipeRef.current) return;
    computerKeyboardSwipeRef.current = {
      pointerId: event.pointerId,
      startX: event.clientX,
      startY: event.clientY,
      dragging: false,
      deltaX: 0,
    };
  };

  const onComputerKeyboardPagesPointerMove = (event: PointerEvent) => {
    const drag = computerKeyboardSwipeRef.current;
    if (!drag || drag.pointerId !== event.pointerId) return;
    const dx = event.clientX - drag.startX;
    const dy = event.clientY - drag.startY;
    if (!drag.dragging) {
      if (Math.abs(dx) < COMPUTER_KEYBOARD_SWIPE_JITTER_PX && Math.abs(dy) < COMPUTER_KEYBOARD_SWIPE_JITTER_PX) return;
      if (Math.abs(dy) >= Math.abs(dx)) {
        computerKeyboardSwipeRef.current = null;
        return;
      }
      drag.dragging = true;
      (event.currentTarget as HTMLElement).setPointerCapture?.(event.pointerId);
    }
    event.preventDefault();
    drag.deltaX = dx;
    setComputerKeyboardSwipeOffset(dx);
  };

  const onComputerKeyboardPagesPointerUp = (event: PointerEvent) => {
    const drag = computerKeyboardSwipeRef.current;
    if (!drag || drag.pointerId !== event.pointerId) return;
    computerKeyboardSwipeRef.current = null;
    if (drag.dragging) {
      const pageWidth = computerKeyboardPagesViewportRef.current?.clientWidth || 1;
      const commitDistance = pageWidth * COMPUTER_KEYBOARD_SWIPE_COMMIT_RATIO;
      if (drag.deltaX <= -commitDistance && computerKeyboardPage < REMOTE_DESKTOP_COMPUTER_KEYBOARD_PAGES.length - 1) {
        setComputerKeyboardPage((page) => page + 1);
      } else if (drag.deltaX >= commitDistance && computerKeyboardPage > 0) {
        setComputerKeyboardPage((page) => page - 1);
      }
    }
    setComputerKeyboardSwipeOffset(0);
  };

  const sendImeEditingKey = (key: RemoteDesktopChordKey) => {
    if (!inputEnabled) return;
    if (onImeEditingKey) {
      onImeEditingKey(key);
    } else {
      onKeyPress({ code: key.code, key: key.key, modifier: false }, [], false);
    }
    focusRemoteDesktopMobileInput(mobileTextInputRef.current);
  };

  const submitImeText = (value: string) => {
    if (!value || !inputEnabled) return;
    onImeText(value);
    const input = mobileTextInputRef.current;
    if (input) {
      input.value = '';
      if (document.activeElement !== input) {
        input.focus({ preventScroll: true });
      }
    }
  };

  const submitImeTextAndEnter = (value: string) => {
    const { text, enter } = splitRemoteDesktopMobileTextEnter(value);
    if (text) submitImeText(text);
    if (enter) {
      sendImeEditingKey({ code: ENTER_KEY_SPEC.code, key: ENTER_KEY_SPEC.key });
      const input = mobileTextInputRef.current;
      if (input) input.value = '';
    }
  };

  return (
    <div
      class={className ? `remote-desktop-mobile-keyboard ${className}` : 'remote-desktop-mobile-keyboard'}
      style={style}
      role="group"
      aria-label={t('remote_desktop.mobile_keyboard')}
    >
      <div class="remote-desktop-mobile-keyboard-head">
        <div class="remote-desktop-mobile-keyboard-tabs" role="tablist" aria-label={t('remote_desktop.mobile_keyboard')}>
          <button
            type="button"
            role="tab"
            aria-selected={activeTab === 'ime'}
            class={activeTab === 'ime' ? 'is-active' : ''}
            onPointerDown={(event) => triggerKeyTapFlash(event.currentTarget as HTMLElement)}
            onClick={(event) => {
              triggerKeyTapFlash(event.currentTarget as HTMLElement);
              switchTab('ime');
            }}
          >{t('remote_desktop.mobile_keyboard_tab_ime')}</button>
          {voiceAvailable && inputEnabled && onVoiceTrigger && (
            <button
              type="button"
              class="remote-desktop-voice-trigger"
              aria-label={t('voice.voice_input')}
              title={t('voice.voice_input')}
              onPointerDown={(event) => triggerKeyTapFlash(event.currentTarget as HTMLElement)}
              onClick={(event) => {
                event.preventDefault();
                event.stopPropagation();
                triggerKeyTapFlash(event.currentTarget as HTMLElement);
                onVoiceTrigger();
              }}
              onKeyDown={(event) => event.stopPropagation()}
              onKeyUp={(event) => event.stopPropagation()}
            >
              <svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
                <rect x="9" y="2" width="6" height="12" rx="3" />
                <path d="M5 10a7 7 0 0 0 14 0" />
                <line x1="12" y1="17" x2="12" y2="21" />
                <line x1="8" y1="21" x2="16" y2="21" />
              </svg>
            </button>
          )}
          <button
            type="button"
            role="tab"
            aria-selected={activeTab === 'keys'}
            class={activeTab === 'keys' ? 'is-active' : ''}
            onPointerDown={(event) => triggerKeyTapFlash(event.currentTarget as HTMLElement)}
            onClick={(event) => {
              triggerKeyTapFlash(event.currentTarget as HTMLElement);
              switchTab('keys');
            }}
          >{t('remote_desktop.mobile_keyboard_tab_keys')}</button>
        </div>
        <button
          type="button"
          aria-label={t('remote_desktop.close_mobile_keyboard')}
          onPointerDown={(event) => triggerKeyTapFlash(event.currentTarget as HTMLElement)}
          onClick={(event) => {
            triggerKeyTapFlash(event.currentTarget as HTMLElement);
            handleClose();
          }}
        >×</button>
      </div>

      {activeTab === 'ime' && (
        <textarea
          ref={mobileTextInputRef}
          class="remote-desktop-mobile-hidden-input"
          rows={1}
          inputMode="text"
          enterkeyhint="enter"
          autocapitalize="none"
          autocomplete="off"
          spellcheck={false}
          aria-label={t('remote_desktop.mobile_text_input')}
          onCompositionStart={(event) => {
            event.stopPropagation();
            mobileTextComposingRef.current = true;
            mobileTextLastCompositionCommitRef.current = null;
          }}
          onCompositionEnd={(event) => {
            event.stopPropagation();
            mobileTextComposingRef.current = false;
            const value = (event.currentTarget as HTMLTextAreaElement).value;
            if (value && mobileTextLastCompositionCommitRef.current !== value) {
              mobileTextLastCompositionCommitRef.current = value;
              submitImeTextAndEnter(value);
            }
          }}
          onBeforeInput={(event) => {
            event.stopPropagation();
            const input = event.currentTarget as HTMLTextAreaElement;
            if (mobileTextComposingRef.current || event.isComposing || input.value) return;
            const editingKey = isRemoteDesktopMobileLineBreak(event.inputType)
              ? { code: 'Enter', key: 'Enter' }
              : remoteDesktopMobileDeletionKey(event.inputType);
            if (!editingKey) return;
            event.preventDefault();
            const sent = mobileEditingKeySentRef.current;
            mobileEditingKeySentRef.current = null;
            if (sent && sent.code === editingKey.code
              && Date.now() - sent.at < MOBILE_EDITING_KEY_DEDUPE_MS) return;
            sendImeEditingKey(editingKey);
          }}
          onInput={(event) => {
            event.stopPropagation();
            if (mobileTextComposingRef.current || event.isComposing) return;
            const input = event.currentTarget as HTMLTextAreaElement;
            const lastCompositionCommit = mobileTextLastCompositionCommitRef.current;
            if (lastCompositionCommit !== null
              && (input.value === '' || input.value === lastCompositionCommit)) {
              input.value = '';
              return;
            }
            mobileTextLastCompositionCommitRef.current = null;
            submitImeTextAndEnter(input.value);
          }}
          onKeyDown={(event) => {
            event.stopPropagation();
            if (mobileTextComposingRef.current || event.isComposing) return;
            if ((event.currentTarget as HTMLTextAreaElement).value) return;
            const editingKey = remoteDesktopMobileEditingKey(event.key, event.keyCode);
            if (!editingKey) return;
            event.preventDefault();
            mobileEditingKeySentRef.current = { code: editingKey.code, at: Date.now() };
            sendImeEditingKey(editingKey);
          }}
          onKeyUp={(event) => event.stopPropagation()}
        />
      )}

      {activeTab === 'keys' && (
        <div class="remote-desktop-computer-keyboard">
          <div class="remote-desktop-combo-bar">
            <div class="remote-desktop-combo-quick-keys" role="group" aria-label={t('remote_desktop.combo_quick_keys', 'Quick keys')}>
              {REMOTE_DESKTOP_COMBO_QUICK_KEYS.map((spec) => (
                <button
                  key={spec.code}
                  type="button"
                  aria-label={t('remote_desktop.computer_key', { key: spec.label })}
                  disabled={!inputEnabled}
                  onPointerDown={(event) => {
                    event.preventDefault();
                    triggerKeyTapFlash(event.currentTarget as HTMLElement);
                  }}
                  onClick={(event) => {
                    triggerKeyTapFlash(event.currentTarget as HTMLElement);
                    pressComputerKey(spec);
                  }}
                >
                  {spec.label}
                </button>
              ))}
            </div>
            <MobileDpad
              className="remote-desktop-combo-dpad"
              disabled={!inputEnabled}
              title={t('chat.dpad.title')}
              ariaLabel={t('chat.dpad.title')}
              onDirection={(sequence) => {
                const spec = DPAD_KEY_SPECS[sequence];
                if (spec) pressComputerKey(spec);
              }}
            />
            <div class="remote-desktop-combo-modifiers" role="group" aria-label={t('remote_desktop.combo_mode')}>
              {REMOTE_DESKTOP_GLOBAL_MODIFIER_KEYS.map((spec) => {
                const label = remoteDesktopGlobalModifierLabel(spec, targetPlatform);
                const heldMod = heldModifiers.find((k) => k.code === spec.code);
                const modState = heldMod?.mode;
                return (
                  <button
                    key={spec.code}
                    type="button"
                    class={modState === 'locked' ? 'is-held is-locked' : modState === 'oneshot' ? 'is-held' : ''}
                    data-modifier-state={modState}
                    aria-label={t('remote_desktop.computer_key', { key: label })}
                    aria-pressed={Boolean(heldMod)}
                    disabled={!inputEnabled}
                    onPointerDown={(event) => {
                      event.preventDefault();
                      triggerKeyTapFlash(event.currentTarget as HTMLElement);
                    }}
                    onClick={(event) => {
                      triggerKeyTapFlash(event.currentTarget as HTMLElement);
                      pressComputerKey(spec);
                    }}
                  >
                    {label}
                  </button>
                );
              })}
            </div>
          </div>
          <div
            class="remote-desktop-computer-keyboard-pages"
            ref={computerKeyboardPagesViewportRef}
            onPointerDown={onComputerKeyboardPagesPointerDown}
            onPointerMove={onComputerKeyboardPagesPointerMove}
            onPointerUp={onComputerKeyboardPagesPointerUp}
            onPointerCancel={onComputerKeyboardPagesPointerUp}
          >
            <div
              class="remote-desktop-computer-keyboard-track"
              style={{
                width: `${REMOTE_DESKTOP_COMPUTER_KEYBOARD_PAGES.length * 100}%`,
                transform: `translateX(calc(${-computerKeyboardPage * (100 / REMOTE_DESKTOP_COMPUTER_KEYBOARD_PAGES.length)}% + ${computerKeyboardSwipeOffset}px))`,
                transition: computerKeyboardSwipeOffset === 0 ? 'transform 0.2s ease' : 'none',
              }}
            >
              {REMOTE_DESKTOP_COMPUTER_KEYBOARD_PAGES.map((page, pageIndex) => (
                <div
                  class="remote-desktop-computer-keyboard-page"
                  style={{ width: `${100 / REMOTE_DESKTOP_COMPUTER_KEYBOARD_PAGES.length}%` }}
                  key={pageIndex}
                >
                  {page.map((row, rowIndex) => (
                    <div
                      class="remote-desktop-computer-keyboard-row"
                      style={{
                        gridTemplateColumns: row
                          .map((spec) => (spec.code === 'Space' ? 'minmax(0, 3fr)' : 'minmax(0, 1fr)'))
                          .join(' '),
                      }}
                      key={rowIndex}
                    >
                      {row.map((spec) => {
                        const label = remoteDesktopComputerKeyLabel(spec, targetPlatform, computerKeyboardCapitals);
                        const caseKey = spec.code === REMOTE_DESKTOP_COMPUTER_CASE_KEY.code;
                        const heldMod = spec.modifier
                          ? heldModifiers.find((k) => k.code === spec.code)
                          : undefined;
                        const modState = heldMod?.mode;
                        const held = caseKey ? computerKeyboardCapitals : Boolean(heldMod);
                        return (
                          <button
                            key={`${spec.code}${spec.shifted ? '+shift' : ''}`}
                            type="button"
                            class={`${held ? 'is-held' : ''}${modState === 'locked' ? ' is-locked' : ''}${spec.upper ? ' has-upper' : ''}`.trim()}
                            data-modifier-state={modState}
                            aria-label={caseKey
                              ? t('remote_desktop.computer_key_case')
                              : t('remote_desktop.computer_key', { key: label })}
                            aria-pressed={spec.modifier || caseKey ? held : undefined}
                            disabled={!inputEnabled}
                            onPointerDown={onComputerKeyPointerDown}
                            onPointerMove={(event) => onComputerKeyPointerMove(event, spec)}
                            onPointerUp={(event) => onComputerKeyPointerUp(event, spec)}
                            onPointerCancel={(event) => onComputerKeyPointerCancel(event, spec)}
                            onClick={(event) => onComputerKeyClick(event, spec)}
                          >
                            {spec.upper && <span class="remote-desktop-computer-key-upper" aria-hidden="true">{spec.upper}</span>}
                            {label}
                          </button>
                        );
                      })}
                    </div>
                  ))}
                </div>
              ))}
            </div>
          </div>
          {REMOTE_DESKTOP_COMPUTER_KEYBOARD_PAGES.length > 1 && (
            <div class="remote-desktop-computer-keyboard-dots" role="tablist" aria-label={t('remote_desktop.computer_keyboard_pages')}>
              {REMOTE_DESKTOP_COMPUTER_KEYBOARD_PAGES.map((_, pageIndex) => (
                <button
                  key={pageIndex}
                  type="button"
                  role="tab"
                  aria-selected={computerKeyboardPage === pageIndex}
                  class={computerKeyboardPage === pageIndex ? 'is-active' : ''}
                  aria-label={t('remote_desktop.computer_keyboard_page', { page: pageIndex + 1 })}
                  onClick={() => setComputerKeyboardPage(pageIndex)}
                />
              ))}
            </div>
          )}
        </div>
      )}
    </div>
  );
}
