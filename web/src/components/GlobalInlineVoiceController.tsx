import { useCallback, useEffect, useRef, useState } from 'preact/hooks';
import { useTranslation } from 'react-i18next';
import { PREF_KEY_AUTO_DICTATE_ON_FOCUS } from '../constants/prefs.js';
import { parseBooleanish, usePref } from '../hooks/usePref.js';
import {
  applyInlineVoiceTextToControl,
  captureInlineVoiceSnapshot,
  dispatchInlineVoiceChange,
  isEligibleGlobalInlineVoiceTarget,
  type EditableVoiceControl,
  type InlineVoiceSnapshot,
} from '../util/inline-voice-target.js';
import { VoiceMicIcon } from './ActionIcons.js';
import * as VoiceInput from './VoiceInput.js';

const INLINE_BTN_SIZE = 28;
const SINGLE_LINE_RIGHT_PAD = 4;
const TEXTAREA_EDGE_PAD = 6;
const MIN_TARGET_WIDTH = 40;
const MIN_TARGET_HEIGHT = 20;
const VIEWPORT_MARGIN = 2;
const ERROR_AUTO_DISMISS_MS = 5_000;

interface AnchorRect {
  top: number;
  left: number;
  isTextArea: boolean;
}

type VoiceStatus = 'idle' | 'starting' | 'listening';

function isVoiceOverlayPresent(): boolean {
  return typeof document !== 'undefined' && document.querySelector('.voice-overlay') !== null;
}

function computeAnchorRect(el: EditableVoiceControl): AnchorRect | null {
  if (!el.isConnected || isVoiceOverlayPresent() || !VoiceInput.isAvailable()) return null;
  const rect = el.getBoundingClientRect();
  if (rect.width < MIN_TARGET_WIDTH || rect.height < MIN_TARGET_HEIGHT) return null;

  const vw = typeof window !== 'undefined' ? window.innerWidth : 0;
  const vh = typeof window !== 'undefined' ? window.innerHeight : 0;
  if (vw <= 0 || vh <= 0) return null;
  if (rect.bottom <= 0 || rect.top >= vh || rect.right <= 0 || rect.left >= vw) return null;

  const isTextArea = el instanceof HTMLTextAreaElement;
  const rawTop = isTextArea
    ? rect.bottom - INLINE_BTN_SIZE - TEXTAREA_EDGE_PAD
    : rect.top + (rect.height - INLINE_BTN_SIZE) / 2;
  const rawLeft = rect.right - INLINE_BTN_SIZE - (isTextArea ? TEXTAREA_EDGE_PAD : SINGLE_LINE_RIGHT_PAD);

  const top = Math.max(VIEWPORT_MARGIN, Math.min(vh - INLINE_BTN_SIZE - VIEWPORT_MARGIN, rawTop));
  const left = Math.max(VIEWPORT_MARGIN, Math.min(vw - INLINE_BTN_SIZE - VIEWPORT_MARGIN, rawLeft));
  return { top, left, isTextArea };
}

function formatVoiceError(
  rawError: string,
  t: (key: string, opts?: Record<string, unknown>) => string,
): string {
  if (VoiceInput.isVoicePermissionErrorText(rawError)) {
    return /speech/i.test(rawError)
      ? t('voice.speech_permission_failed')
      : t('voice.mic_permission_failed');
  }
  return t('voice.error', { error: rawError });
}

/**
 * Isolated observer mounted only while a `<textarea>` is focused so idle,
 * login, and single-line `<input>` screens trigger zero preference requests.
 */
function AutoDictatePrefObserver({ onChange }: { onChange: (enabled: boolean) => void }) {
  const pref = usePref<boolean>(PREF_KEY_AUTO_DICTATE_ON_FOCUS, { parse: parseBooleanish });
  const enabled = pref.loaded && pref.value === true;
  useEffect(() => {
    onChange(enabled);
  }, [enabled, onChange]);
  return null;
}

/**
 * Global site-wide inline voice input controller.
 * Mounts beside `<App />` and standalone `<CloudDocsPanel />` with zero DOM,
 * timers, or root re-renders when no eligible control is focused.
 */
export function GlobalInlineVoiceController() {
  const { t } = useTranslation();

  const [activeTarget, setActiveTarget] = useState<EditableVoiceControl | null>(null);
  const [anchor, setAnchor] = useState<AnchorRect | null>(null);
  const [status, setStatus] = useState<VoiceStatus>('idle');
  const [level, setLevel] = useState(0);
  const [modelLoading, setModelLoading] = useState(false);
  const [errorText, setErrorText] = useState<string | null>(null);
  const [autoDictateEnabled, setAutoDictateEnabled] = useState(false);

  const btnRef = useRef<HTMLButtonElement | null>(null);
  const mountedRef = useRef(true);
  const activeTargetRef = useRef<EditableVoiceControl | null>(null);
  const sessionTokenRef = useRef(0);
  const owningSessionRef = useRef(false);
  const primedBySelfRef = useRef(false);
  const sessionTargetRef = useRef<EditableVoiceControl | null>(null);
  const snapshotRef = useRef<InlineVoiceSnapshot | null>(null);
  const insertedAnyRef = useRef(false);
  const dispatchedChangeRef = useRef(false);
  const suppressedAutoFocusTargetRef = useRef<EditableVoiceControl | null>(null);
  const rafRef = useRef<number | null>(null);
  const errorTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const tRef = useRef(t);
  tRef.current = t;
  activeTargetRef.current = activeTarget;

  const clearErrorTimer = useCallback(() => {
    if (errorTimerRef.current !== null) {
      clearTimeout(errorTimerRef.current);
      errorTimerRef.current = null;
    }
  }, []);

  const showError = useCallback((msg: string) => {
    if (!mountedRef.current) return;
    clearErrorTimer();
    setErrorText(msg);
    errorTimerRef.current = setTimeout(() => {
      errorTimerRef.current = null;
      if (mountedRef.current) setErrorText(null);
    }, ERROR_AUTO_DISMISS_MS);
  }, [clearErrorTimer]);

  const cancelOwnPrime = useCallback(() => {
    if (!primedBySelfRef.current) return;
    primedBySelfRef.current = false;
    VoiceInput.cancelVoiceGesturePrime();
  }, []);

  const stopOwnedSession = useCallback((options: { abort: boolean; invalidateToken?: boolean }) => {
    cancelOwnPrime();
    if (!owningSessionRef.current) return;
    const prevTarget = sessionTargetRef.current;
    const hadInsertion = insertedAnyRef.current;
    const alreadyChanged = dispatchedChangeRef.current;
    owningSessionRef.current = false;
    if (options.invalidateToken) {
      sessionTokenRef.current += 1;
    }
    if (mountedRef.current) {
      setStatus('idle');
      setLevel(0);
      setModelLoading(false);
    }
    void VoiceInput.stopListening({ abort: options.abort });
    if (!options.abort && prevTarget && prevTarget.isConnected && hadInsertion && !alreadyChanged) {
      dispatchedChangeRef.current = true;
      dispatchInlineVoiceChange(prevTarget);
    }
    if (options.invalidateToken || options.abort) {
      sessionTargetRef.current = null;
      snapshotRef.current = null;
      insertedAnyRef.current = false;
      dispatchedChangeRef.current = false;
    }
  }, [cancelOwnPrime]);

  const startDictationForTarget = useCallback((target: EditableVoiceControl) => {
    if (!target.isConnected || !isEligibleGlobalInlineVoiceTarget(target)) return;
    if (isVoiceOverlayPresent() || !VoiceInput.isAvailable()) return;
    if (owningSessionRef.current) return;

    const wasPrimedBySelf = primedBySelfRef.current;
    primedBySelfRef.current = false;

    if (!wasPrimedBySelf && VoiceInput.hasActiveVoiceSession()) {
      return;
    }

    clearErrorTimer();
    setErrorText(null);

    const token = ++sessionTokenRef.current;
    owningSessionRef.current = true;
    sessionTargetRef.current = target;
    snapshotRef.current = captureInlineVoiceSnapshot(target);
    insertedAnyRef.current = false;
    dispatchedChangeRef.current = false;
    setStatus('starting');
    setLevel(0);

    void VoiceInput.startListening(
      (text, isFinal) => {
        if (sessionTokenRef.current !== token) return;
        const currentTarget = sessionTargetRef.current;
        const snap = snapshotRef.current;
        if (!currentTarget || !snap || !currentTarget.isConnected) {
          stopOwnedSession({ abort: true, invalidateToken: true });
          return;
        }
        const result = applyInlineVoiceTextToControl(currentTarget, snap, text, {
          isFinal,
          dispatchChange: isFinal && Boolean(text),
        });
        snapshotRef.current = {
          prefix: snap.prefix,
          suffix: snap.suffix,
          committed: result.nextCommitted,
        };
        if (result.insertedText) {
          insertedAnyRef.current = true;
        }
        if (isFinal && text) {
          dispatchedChangeRef.current = true;
        }
      },
      (listening) => {
        if (sessionTokenRef.current !== token) return;
        if (!mountedRef.current) return;
        if (listening) {
          setStatus('listening');
          return;
        }
        // Session ended naturally or after stopListening drained finals.
        const prevTarget = sessionTargetRef.current;
        const hadInsertion = insertedAnyRef.current;
        const alreadyChanged = dispatchedChangeRef.current;
        owningSessionRef.current = false;
        sessionTargetRef.current = null;
        snapshotRef.current = null;
        insertedAnyRef.current = false;
        dispatchedChangeRef.current = false;
        setStatus('idle');
        setLevel(0);
        setModelLoading(false);
        if (prevTarget && prevTarget.isConnected && hadInsertion && !alreadyChanged) {
          dispatchInlineVoiceChange(prevTarget);
        }
      },
      (rawError) => {
        if (sessionTokenRef.current !== token) return;
        owningSessionRef.current = false;
        sessionTargetRef.current = null;
        snapshotRef.current = null;
        insertedAnyRef.current = false;
        dispatchedChangeRef.current = false;
        if (mountedRef.current) {
          setStatus('idle');
          setLevel(0);
          setModelLoading(false);
        }
        showError(formatVoiceError(rawError, tRef.current));
      },
      {
        rejectIfBusy: !wasPrimedBySelf,
        onBusy: () => {
          if (sessionTokenRef.current !== token) return;
          owningSessionRef.current = false;
          sessionTargetRef.current = null;
          snapshotRef.current = null;
          if (mountedRef.current) {
            setStatus('idle');
            setLevel(0);
          }
        },
        onLevel: (nextLevel) => {
          if (sessionTokenRef.current !== token || !mountedRef.current) return;
          setLevel(Math.max(0, Math.min(1, nextLevel)));
        },
        onModelLoading: (loading) => {
          if (sessionTokenRef.current !== token || !mountedRef.current) return;
          setModelLoading(Boolean(loading));
        },
      },
    ).then((started) => {
      if (started || sessionTokenRef.current !== token) return;
      owningSessionRef.current = false;
      sessionTargetRef.current = null;
      snapshotRef.current = null;
      if (mountedRef.current) {
        setStatus('idle');
        setLevel(0);
        setModelLoading(false);
      }
    }).catch((err) => {
      if (sessionTokenRef.current !== token) return;
      owningSessionRef.current = false;
      sessionTargetRef.current = null;
      snapshotRef.current = null;
      if (mountedRef.current) {
        setStatus('idle');
        setLevel(0);
        setModelLoading(false);
      }
      const msg = err instanceof Error && err.message ? err.message : String(err);
      showError(formatVoiceError(msg, tRef.current));
    });
  }, [clearErrorTimer, showError, stopOwnedSession]);

  const measureNow = useCallback(() => {
    const el = activeTargetRef.current;
    if (!el) return;
    if (!el.isConnected) {
      if (owningSessionRef.current && sessionTargetRef.current === el) {
        stopOwnedSession({ abort: true, invalidateToken: true });
      }
      setActiveTarget(null);
      setAnchor(null);
      return;
    }
    if (isVoiceOverlayPresent() && owningSessionRef.current) {
      stopOwnedSession({ abort: false });
    }
    setAnchor(computeAnchorRect(el));
  }, [stopOwnedSession]);

  const scheduleMeasure = useCallback(() => {
    if (rafRef.current !== null) return;
    if (typeof requestAnimationFrame !== 'function') {
      measureNow();
      return;
    }
    rafRef.current = requestAnimationFrame(() => {
      rafRef.current = null;
      measureNow();
    });
  }, [measureNow]);

  // Global focusin listener (only listener attached while idle).
  useEffect(() => {
    mountedRef.current = true;
    const onFocusIn = (e: FocusEvent) => {
      const target = e.target;
      if (!isEligibleGlobalInlineVoiceTarget(target)) {
        if (
          target instanceof Element
          && target.closest('[data-global-inline-voice="true"]')
        ) {
          return;
        }
        if (owningSessionRef.current) {
          stopOwnedSession({ abort: false });
        }
        suppressedAutoFocusTargetRef.current = null;
        setActiveTarget(null);
        setAnchor(null);
        return;
      }

      if (target !== suppressedAutoFocusTargetRef.current) {
        suppressedAutoFocusTargetRef.current = null;
      }
      if (owningSessionRef.current && sessionTargetRef.current !== target) {
        stopOwnedSession({ abort: false });
      }
      setErrorText(null);
      setActiveTarget(target);
      setAnchor(computeAnchorRect(target));
    };

    document.addEventListener('focusin', onFocusIn, true);
    return () => {
      mountedRef.current = false;
      document.removeEventListener('focusin', onFocusIn, true);
      if (rafRef.current !== null && typeof cancelAnimationFrame === 'function') {
        cancelAnimationFrame(rafRef.current);
        rafRef.current = null;
      }
      clearErrorTimer();
      stopOwnedSession({ abort: true, invalidateToken: true });
    };
  }, [clearErrorTimer, stopOwnedSession]);

  // Active-only listeners: focusout, Escape, form submit, scroll, resize, visualViewport, ResizeObserver.
  useEffect(() => {
    if (!activeTarget) return;

    const onFocusOut = (e: FocusEvent) => {
      const related = e.relatedTarget as Element | null;
      if (related && (related === activeTarget || related.closest?.('[data-global-inline-voice="true"]'))) {
        return;
      }
      if (owningSessionRef.current) {
        stopOwnedSession({ abort: false });
      }
      suppressedAutoFocusTargetRef.current = null;
      setActiveTarget(null);
      setAnchor(null);
      setErrorText(null);
    };

    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key !== 'Escape' || !owningSessionRef.current) return;
      e.preventDefault();
      e.stopPropagation();
      suppressedAutoFocusTargetRef.current = activeTarget;
      stopOwnedSession({ abort: false });
    };

    const onSubmit = (e: Event) => {
      if (!owningSessionRef.current) return;
      const form = e.target as HTMLFormElement | null;
      if (!form || !sessionTargetRef.current) return;
      if (typeof form.contains === 'function' && form.contains(sessionTargetRef.current)) {
        stopOwnedSession({ abort: false });
      }
    };

    document.addEventListener('focusout', onFocusOut, true);
    document.addEventListener('keydown', onKeyDown, true);
    document.addEventListener('submit', onSubmit, true);
    document.addEventListener('scroll', scheduleMeasure, true);
    window.addEventListener('resize', scheduleMeasure);
    const vv = window.visualViewport;
    vv?.addEventListener('resize', scheduleMeasure);
    vv?.addEventListener('scroll', scheduleMeasure);

    let ro: ResizeObserver | null = null;
    if (typeof ResizeObserver === 'function') {
      ro = new ResizeObserver(() => scheduleMeasure());
      ro.observe(activeTarget);
    }

    return () => {
      document.removeEventListener('focusout', onFocusOut, true);
      document.removeEventListener('keydown', onKeyDown, true);
      document.removeEventListener('submit', onSubmit, true);
      document.removeEventListener('scroll', scheduleMeasure, true);
      window.removeEventListener('resize', scheduleMeasure);
      vv?.removeEventListener('resize', scheduleMeasure);
      vv?.removeEventListener('scroll', scheduleMeasure);
      ro?.disconnect();
    };
  }, [activeTarget, scheduleMeasure, stopOwnedSession]);

  // Auto-dictate on focus applies strictly to <textarea>, never single-line <input>,
  // and never restarts after manual stop during the same focus cycle.
  useEffect(() => {
    if (!activeTarget || !autoDictateEnabled) return;
    if (!(activeTarget instanceof HTMLTextAreaElement)) return;
    if (!anchor) return;
    if (suppressedAutoFocusTargetRef.current === activeTarget) return;
    if (owningSessionRef.current || VoiceInput.hasActiveVoiceSession()) return;
    if (isVoiceOverlayPresent() || !VoiceInput.isAvailable()) return;
    startDictationForTarget(activeTarget);
  }, [activeTarget, anchor, autoDictateEnabled, startDictationForTarget]);

  const handlePointerDown = useCallback((e: Event) => {
    e.preventDefault();
    if (
      !owningSessionRef.current
      && !VoiceInput.hasActiveVoiceSession()
      && VoiceInput.needsPointerDownGesturePrime()
    ) {
      if (VoiceInput.primeVoiceGesture({ deferAudioPause: false, projectKey: null })) {
        primedBySelfRef.current = true;
      }
    }
  }, []);

  const handleMouseDown = useCallback((e: Event) => {
    e.preventDefault();
  }, []);

  // Attach native lowercase pointerdown/mousedown listeners so preventDefault()
  // reliably blocks blur & soft-keyboard collapse across all WebViews and jsdom.
  useEffect(() => {
    const btn = btnRef.current;
    if (!btn) return;
    btn.addEventListener('pointerdown', handlePointerDown);
    btn.addEventListener('mousedown', handleMouseDown);
    return () => {
      btn.removeEventListener('pointerdown', handlePointerDown);
      btn.removeEventListener('mousedown', handleMouseDown);
    };
  }, [anchor, handleMouseDown, handlePointerDown]);

  const handleClick = (e: MouseEvent) => {
    e.preventDefault();
    e.stopPropagation();
    const target = activeTargetRef.current;
    if (!target || !target.isConnected) {
      cancelOwnPrime();
      return;
    }
    if (owningSessionRef.current) {
      suppressedAutoFocusTargetRef.current = target;
      stopOwnedSession({ abort: false });
      return;
    }
    suppressedAutoFocusTargetRef.current = null;
    startDictationForTarget(target);
  };

  if (!activeTarget) return null;

  const isTextArea = activeTarget instanceof HTMLTextAreaElement;
  const isActive = status === 'listening' || status === 'starting';
  const label = isActive
    ? t('voice.stop_voice')
    : t('voice.voice_input');
  const title = modelLoading
    ? t('voice.loading_model')
    : (status === 'starting' ? t('voice.starting') : label);
  const pulseScale = status === 'listening' ? 1 + level * 0.14 : 1;

  return (
    <>
      {isTextArea && <AutoDictatePrefObserver onChange={setAutoDictateEnabled} />}
      {anchor && (
        <div
          class="global-inline-voice-anchor"
          data-global-inline-voice="true"
          data-testid="global-inline-voice-anchor"
          style={{
            top: `${anchor.top}px`,
            left: `${anchor.left}px`,
          }}
        >
          <button
            ref={btnRef}
            type="button"
            class={`global-inline-voice-btn${isActive ? ' is-listening' : ''}${anchor.isTextArea ? ' is-textarea' : ''}`}
            data-global-inline-voice="true"
            data-testid="global-inline-voice-btn"
            aria-label={label}
            aria-pressed={isActive}
            title={title}
            style={status === 'listening' ? { transform: `scale(${pulseScale.toFixed(3)}) translateZ(0)` } : undefined}
            onClick={handleClick}
          >
            <VoiceMicIcon
              mode={isActive ? 'active' : 'inline'}
              size={14}
              autoDictate={isTextArea && autoDictateEnabled}
            />
          </button>
          {errorText && (
            <div
              class="global-inline-voice-toast"
              data-global-inline-voice="true"
              data-testid="global-inline-voice-error"
              role="alert"
            >
              <span>{errorText}</span>
              <button
                type="button"
                class="global-inline-voice-toast-close"
                data-global-inline-voice="true"
                aria-label={t('common.close')}
                onPointerDown={(e) => e.preventDefault()}
                onMouseDown={(e) => e.preventDefault()}
                onClick={(e) => {
                  e.stopPropagation();
                  clearErrorTimer();
                  setErrorText(null);
                }}
              >
                ✕
              </button>
            </div>
          )}
        </div>
      )}
    </>
  );
}
