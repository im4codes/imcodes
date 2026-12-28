import { useCallback, useEffect, useRef, useState } from 'preact/hooks';
import { useTranslation } from 'react-i18next';
import { PREF_KEY_AUTO_DICTATE_ON_FOCUS } from '../constants/prefs.js';
import { parseBooleanish, usePref } from '../hooks/usePref.js';
import { getActiveCssZoom, getDomRectToLayoutScale, UI_SCALE_EVENT } from '../ui-scale.js';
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
const PRIME_ADOPT_TIMEOUT_MS = 350;

interface AnchorRect {
  top: number;
  left: number;
  isTextArea: boolean;
}

interface ActiveInlineVoiceSession {
  token: number;
  target: EditableVoiceControl;
  snapshot: InlineVoiceSnapshot;
  confirmed: boolean;
  draining: boolean;
  sawActiveService: boolean;
  sawServiceNullWhileDraining: boolean;
  serviceUnsub: (() => void) | null;
  insertedAny: boolean;
  lastEmittedValue: string | null;
  lastDispatchedChangeValue: string | null;
  abortedByExternalEdit: boolean;
}

interface GesturePrimeState {
  id: number;
  target: EditableVoiceControl;
  pointerId: number | null;
}

type VoiceStatus = 'idle' | 'starting' | 'listening';

function isVoiceOverlayPresent(): boolean {
  return typeof document !== 'undefined' && document.querySelector('.voice-overlay') !== null;
}

function nodeContainsVoiceOverlay(node: Node): boolean {
  if (!(node instanceof Element)) return false;
  return node.classList.contains('voice-overlay') || node.querySelector('.voice-overlay') !== null;
}

function classStringHasToken(value: string | null | undefined, token: string): boolean {
  if (!value) return false;
  return value.split(/\s+/).includes(token);
}

function computeAnchorRect(el: EditableVoiceControl): AnchorRect | null {
  if (!el.isConnected || isVoiceOverlayPresent() || !VoiceInput.isAvailable()) return null;
  const cssZoom = getActiveCssZoom(el.ownerDocument);
  const rectToLayout = getDomRectToLayoutScale(el);
  const rawRect = el.getBoundingClientRect();

  const leftL = rawRect.left / rectToLayout;
  const topL = rawRect.top / rectToLayout;
  const rightL = rawRect.right / rectToLayout;
  const bottomL = rawRect.bottom / rectToLayout;
  const widthL = rawRect.width / rectToLayout;
  const heightL = rawRect.height / rectToLayout;

  if (widthL < MIN_TARGET_WIDTH || heightL < MIN_TARGET_HEIGHT) return null;

  const vv = typeof window !== 'undefined' ? window.visualViewport : null;
  const vvLeft = (vv ? vv.offsetLeft : 0) / cssZoom;
  const vvTop = (vv ? vv.offsetTop : 0) / cssZoom;
  const vvWidth = (vv ? vv.width : (typeof window !== 'undefined' ? window.innerWidth : 0)) / cssZoom;
  const vvHeight = (vv ? vv.height : (typeof window !== 'undefined' ? window.innerHeight : 0)) / cssZoom;
  const vvRight = vvLeft + vvWidth;
  const vvBottom = vvTop + vvHeight;

  if (vvWidth <= 0 || vvHeight <= 0) return null;
  if (bottomL <= vvTop || topL >= vvBottom || rightL <= vvLeft || leftL >= vvRight) return null;

  const isTextArea = el instanceof HTMLTextAreaElement;
  const rawTop = isTextArea
    ? bottomL - INLINE_BTN_SIZE - TEXTAREA_EDGE_PAD
    : topL + (heightL - INLINE_BTN_SIZE) / 2;
  const rawLeft = rightL - INLINE_BTN_SIZE - (isTextArea ? TEXTAREA_EDGE_PAD : SINGLE_LINE_RIGHT_PAD);

  const minTop = vvTop + VIEWPORT_MARGIN;
  const maxTop = Math.max(minTop, vvBottom - INLINE_BTN_SIZE - VIEWPORT_MARGIN);
  const minLeft = vvLeft + VIEWPORT_MARGIN;
  const maxLeft = Math.max(minLeft, vvRight - INLINE_BTN_SIZE - VIEWPORT_MARGIN);

  return {
    top: Math.max(minTop, Math.min(maxTop, rawTop)),
    left: Math.max(minLeft, Math.min(maxLeft, rawLeft)),
    isTextArea,
  };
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
 * timers, observers, or root re-renders when no eligible control is focused.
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
  const activeSessionRef = useRef<ActiveInlineVoiceSession | null>(null);
  const primeSeqRef = useRef(0);
  const gesturePrimeRef = useRef<GesturePrimeState | null>(null);
  const primeTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const primeWindowCleanupRef = useRef<(() => void) | null>(null);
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

  const clearPrimeTimer = useCallback(() => {
    if (primeTimerRef.current !== null) {
      clearTimeout(primeTimerRef.current);
      primeTimerRef.current = null;
    }
  }, []);

  const detachPrimeWindowListeners = useCallback(() => {
    const cleanup = primeWindowCleanupRef.current;
    if (!cleanup) return;
    primeWindowCleanupRef.current = null;
    cleanup();
  }, []);

  const detachSessionServiceListener = useCallback((session: ActiveInlineVoiceSession) => {
    const unsub = session.serviceUnsub;
    if (!unsub) return;
    session.serviceUnsub = null;
    unsub();
  }, []);

  const resetUiStatus = useCallback(() => {
    if (!mountedRef.current) return;
    setStatus('idle');
    setLevel(0);
    setModelLoading(false);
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
    clearPrimeTimer();
    detachPrimeWindowListeners();
    const prime = gesturePrimeRef.current;
    if (!prime) return;
    gesturePrimeRef.current = null;
    VoiceInput.cancelVoiceGesturePrime();
  }, [clearPrimeTimer, detachPrimeWindowListeners]);

  const invalidateSessionLocalOnly = useCallback((session: ActiveInlineVoiceSession) => {
    detachSessionServiceListener(session);
    if (activeSessionRef.current?.token === session.token) {
      sessionTokenRef.current += 1;
      activeSessionRef.current = null;
      resetUiStatus();
    }
  }, [detachSessionServiceListener, resetUiStatus]);

  const finalizeSessionOnce = useCallback((session: ActiveInlineVoiceSession) => {
    detachSessionServiceListener(session);
    if (activeSessionRef.current?.token === session.token) {
      activeSessionRef.current = null;
    }
    if (
      !session.abortedByExternalEdit
      && session.insertedAny
      && session.lastEmittedValue !== null
      && session.lastDispatchedChangeValue !== session.lastEmittedValue
      && session.target.isConnected
      && (session.target.value ?? '') === session.lastEmittedValue
    ) {
      session.lastDispatchedChangeValue = session.lastEmittedValue;
      dispatchInlineVoiceChange(session.target);
    }
  }, [detachSessionServiceListener]);

  const stopOwnedSession = useCallback((options: { abort: boolean; invalidateToken?: boolean }) => {
    cancelOwnPrime();
    const session = activeSessionRef.current;
    if (!session) return;

    if (options.abort || options.invalidateToken) {
      // Abort / teardown: invalidate token immediately so late callbacks are dropped.
      detachSessionServiceListener(session);
      sessionTokenRef.current += 1;
      activeSessionRef.current = null;
      resetUiStatus();
      void VoiceInput.stopListening({ abort: options.abort });
      return;
    }

    if (session.draining) return;
    // Mark draining BEFORE calling stopListening because engines emit
    // onListeningChange(false) before delivering trailing final results.
    session.draining = true;
    resetUiStatus();
    Promise.resolve(VoiceInput.stopListening({ abort: false }))
      .catch(() => undefined)
      .finally(() => {
        if (activeSessionRef.current?.token === session.token) {
          finalizeSessionOnce(session);
        }
      });
  }, [cancelOwnPrime, detachSessionServiceListener, finalizeSessionOnce, resetUiStatus]);

  const startDictationForTarget = useCallback((target: EditableVoiceControl) => {
    if (!target.isConnected || !isEligibleGlobalInlineVoiceTarget(target)) {
      cancelOwnPrime();
      return;
    }
    if (isVoiceOverlayPresent() || !VoiceInput.isAvailable()) {
      cancelOwnPrime();
      return;
    }
    if (activeSessionRef.current !== null) {
      cancelOwnPrime();
      return;
    }

    // Never unconditionally adopt a cross-event prime: VoiceInput.cancelVoiceGesturePrime()
    // only aborts an un-adopted prime (preserving any external caller that already took over
    // Web/native capture), and rejectIfBusy: true prevents stealing any active session.
    cancelOwnPrime();
    if (VoiceInput.hasActiveVoiceSession()) {
      return;
    }

    clearErrorTimer();
    setErrorText(null);

    const token = ++sessionTokenRef.current;
    const session: ActiveInlineVoiceSession = {
      token,
      target,
      snapshot: captureInlineVoiceSnapshot(target),
      confirmed: false,
      draining: false,
      sawActiveService: false,
      sawServiceNullWhileDraining: false,
      serviceUnsub: null,
      insertedAny: false,
      lastEmittedValue: null,
      lastDispatchedChangeValue: null,
      abortedByExternalEdit: false,
    };
    activeSessionRef.current = session;
    session.serviceUnsub = VoiceInput.subscribeActiveVoiceService((info) => {
      if (sessionTokenRef.current !== token || activeSessionRef.current !== session) return;
      if (info !== null) {
        // If another session claims the engine after our draining service cleared, drop ownership.
        if (session.draining && session.sawServiceNullWhileDraining) {
          invalidateSessionLocalOnly(session);
          return;
        }
        session.sawActiveService = true;
        return;
      }
      if (!session.sawActiveService) return;
      if (session.draining) {
        session.sawServiceNullWhileDraining = true;
        return;
      }
      // Our owner was retired externally (including before onListeningChange(true));
      // clear local ownership without calling global stopListening.
      invalidateSessionLocalOnly(session);
    });
    setStatus('starting');
    setLevel(0);

    void VoiceInput.startListening(
      (text, isFinal) => {
        if (sessionTokenRef.current !== token || activeSessionRef.current !== session) return;
        const result = applyInlineVoiceTextToControl(session.target, session.snapshot, text, {
          mode: 'cumulative',
          isFinal,
          dispatchChange: false,
        });

        if (result.status === 'aborted_external_edit' || result.status === 'aborted_target') {
          session.abortedByExternalEdit = true;
          stopOwnedSession({ abort: true, invalidateToken: true });
          return;
        }

        session.snapshot = {
          ...session.snapshot,
          committed: result.nextCommitted,
          lastWrittenValue: result.lastWrittenValue,
          hasWritten: result.hasWritten,
        };

        if (result.status === 'applied') {
          session.insertedAny = true;
          session.lastEmittedValue = result.nextValue;
          if (isFinal && result.nextValue !== session.lastDispatchedChangeValue) {
            session.lastDispatchedChangeValue = result.nextValue;
            dispatchInlineVoiceChange(session.target);
          }
        } else if (result.status === 'restored_empty') {
          session.insertedAny = false;
          session.lastEmittedValue = null;
        }
      },
      (listening) => {
        if (sessionTokenRef.current !== token || activeSessionRef.current !== session) return;
        if (listening) {
          session.confirmed = true;
          if (!session.draining && mountedRef.current) {
            setStatus('listening');
          }
          return;
        }
        resetUiStatus();
        // While draining an explicit stopListening({ abort: false }), keep the
        // session target & snapshot alive until stopListening's promise settles
        // so trailing finals delivered after `false` still land in the control.
        if (!session.draining) {
          finalizeSessionOnce(session);
        }
      },
      (rawError) => {
        if (sessionTokenRef.current !== token || activeSessionRef.current !== session) return;
        detachSessionServiceListener(session);
        activeSessionRef.current = null;
        resetUiStatus();
        showError(formatVoiceError(rawError, tRef.current));
      },
      {
        rejectIfBusy: true,
        onBusy: () => {
          if (sessionTokenRef.current !== token || activeSessionRef.current !== session) return;
          detachSessionServiceListener(session);
          activeSessionRef.current = null;
          resetUiStatus();
        },
        onLevel: (nextLevel) => {
          if (sessionTokenRef.current !== token || activeSessionRef.current !== session || session.draining) return;
          if (mountedRef.current) setLevel(Math.max(0, Math.min(1, nextLevel)));
        },
        onModelLoading: (loading) => {
          if (sessionTokenRef.current !== token || activeSessionRef.current !== session || session.draining) return;
          if (mountedRef.current) setModelLoading(Boolean(loading));
        },
      },
    ).then((started) => {
      if (started || sessionTokenRef.current !== token || activeSessionRef.current !== session) return;
      detachSessionServiceListener(session);
      activeSessionRef.current = null;
      resetUiStatus();
    }).catch((err) => {
      if (sessionTokenRef.current !== token || activeSessionRef.current !== session) return;
      detachSessionServiceListener(session);
      activeSessionRef.current = null;
      resetUiStatus();
      const msg = err instanceof Error && err.message ? err.message : String(err);
      showError(formatVoiceError(msg, tRef.current));
    });
  }, [cancelOwnPrime, clearErrorTimer, detachSessionServiceListener, finalizeSessionOnce, invalidateSessionLocalOnly, resetUiStatus, showError, stopOwnedSession]);

  const measureNow = useCallback(() => {
    const el = activeTargetRef.current;
    if (!el) return;
    if (!el.isConnected) {
      cancelOwnPrime();
      if (activeSessionRef.current && activeSessionRef.current.target === el) {
        stopOwnedSession({ abort: true, invalidateToken: true });
      }
      setActiveTarget(null);
      setAnchor(null);
      return;
    }
    if (isVoiceOverlayPresent()) {
      cancelOwnPrime();
      if (activeSessionRef.current && !activeSessionRef.current.draining) {
        stopOwnedSession({ abort: false });
      }
    }
    const nextAnchor = computeAnchorRect(el);
    if (!nextAnchor) {
      // When the anchor hides (e.g. scrolled out of view), no click can follow:
      // release any un-adopted prime immediately without disturbing confirmed dictation.
      cancelOwnPrime();
    }
    setAnchor(nextAnchor);
  }, [cancelOwnPrime, stopOwnedSession]);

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
        cancelOwnPrime();
        if (activeSessionRef.current && !activeSessionRef.current.draining) {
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
      if (gesturePrimeRef.current && gesturePrimeRef.current.target !== target) {
        cancelOwnPrime();
      }
      if (
        activeSessionRef.current
        && activeSessionRef.current.target !== target
        && !activeSessionRef.current.draining
      ) {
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
      cancelOwnPrime();
      stopOwnedSession({ abort: true, invalidateToken: true });
    };
  }, [cancelOwnPrime, clearErrorTimer, stopOwnedSession]);

  // Active-only listeners: focusout, Escape, submit, visibilitychange, scroll, resize, visualViewport, UI_SCALE_EVENT, ResizeObserver, and scoped MutationObserver for .voice-overlay / target removal.
  useEffect(() => {
    if (!activeTarget) return;

    const onFocusOut = (e: FocusEvent) => {
      const related = e.relatedTarget as Element | null;
      if (related && (related === activeTarget || related.closest?.('[data-global-inline-voice="true"]'))) {
        return;
      }
      cancelOwnPrime();
      if (activeSessionRef.current && !activeSessionRef.current.draining) {
        stopOwnedSession({ abort: false });
      }
      suppressedAutoFocusTargetRef.current = null;
      setActiveTarget(null);
      setAnchor(null);
      setErrorText(null);
    };

    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key !== 'Escape') return;
      if (gesturePrimeRef.current) {
        cancelOwnPrime();
      }
      if (!activeSessionRef.current || activeSessionRef.current.draining) return;
      e.preventDefault();
      e.stopPropagation();
      suppressedAutoFocusTargetRef.current = activeTarget;
      stopOwnedSession({ abort: false });
    };

    const onSubmit = (e: Event) => {
      cancelOwnPrime();
      const session = activeSessionRef.current;
      if (!session || session.draining) return;
      const form = e.target as HTMLFormElement | null;
      if (form && typeof form.contains === 'function' && form.contains(session.target)) {
        stopOwnedSession({ abort: false });
      }
    };

    const onVisibilityChange = () => {
      if (typeof document !== 'undefined' && document.visibilityState === 'hidden') {
        cancelOwnPrime();
      } else {
        scheduleMeasure();
      }
    };

    document.addEventListener('focusout', onFocusOut, true);
    document.addEventListener('keydown', onKeyDown, true);
    document.addEventListener('submit', onSubmit, true);
    document.addEventListener('visibilitychange', onVisibilityChange);
    document.addEventListener('scroll', scheduleMeasure, true);
    window.addEventListener('resize', scheduleMeasure);
    window.addEventListener(UI_SCALE_EVENT, scheduleMeasure);
    const vv = window.visualViewport;
    vv?.addEventListener('resize', scheduleMeasure);
    vv?.addEventListener('scroll', scheduleMeasure);

    let ro: ResizeObserver | null = null;
    if (typeof ResizeObserver === 'function') {
      ro = new ResizeObserver(() => scheduleMeasure());
      ro.observe(activeTarget);
    }

    let mo: MutationObserver | null = null;
    if (typeof MutationObserver === 'function' && document.body) {
      mo = new MutationObserver((mutations) => {
        for (const m of mutations) {
          if (m.type === 'attributes') {
            const hadOverlay = classStringHasToken(m.oldValue, 'voice-overlay');
            const hasOverlay = m.target instanceof Element && m.target.classList.contains('voice-overlay');
            if (hadOverlay !== hasOverlay) {
              measureNow();
              return;
            }
            continue;
          }
          for (const node of m.addedNodes) {
            if (nodeContainsVoiceOverlay(node)) {
              // React immediately without waiting for scroll/blur so inline recording stops cleanly.
              measureNow();
              return;
            }
          }
          for (const node of m.removedNodes) {
            if (nodeContainsVoiceOverlay(node) || node === activeTarget || (node instanceof Element && node.contains(activeTarget))) {
              measureNow();
              return;
            }
          }
        }
      });
      mo.observe(document.body, {
        childList: true,
        subtree: true,
        attributes: true,
        attributeFilter: ['class'],
        attributeOldValue: true,
      });
    }

    return () => {
      document.removeEventListener('focusout', onFocusOut, true);
      document.removeEventListener('keydown', onKeyDown, true);
      document.removeEventListener('submit', onSubmit, true);
      document.removeEventListener('visibilitychange', onVisibilityChange);
      document.removeEventListener('scroll', scheduleMeasure, true);
      window.removeEventListener('resize', scheduleMeasure);
      window.removeEventListener(UI_SCALE_EVENT, scheduleMeasure);
      vv?.removeEventListener('resize', scheduleMeasure);
      vv?.removeEventListener('scroll', scheduleMeasure);
      ro?.disconnect();
      mo?.disconnect();
    };
  }, [activeTarget, cancelOwnPrime, measureNow, scheduleMeasure, stopOwnedSession]);

  // Auto-dictate on focus applies strictly to <textarea>, never single-line <input>,
  // and never restarts after manual stop during the same focus cycle.
  useEffect(() => {
    if (!activeTarget || !autoDictateEnabled) return;
    if (!(activeTarget instanceof HTMLTextAreaElement)) return;
    if (!anchor) return;
    if (suppressedAutoFocusTargetRef.current === activeTarget) return;
    if (activeSessionRef.current !== null || VoiceInput.hasActiveVoiceSession()) return;
    if (isVoiceOverlayPresent() || !VoiceInput.isAvailable()) return;
    startDictationForTarget(activeTarget);
  }, [activeTarget, anchor, autoDictateEnabled, startDictationForTarget]);

  const handlePointerDown = useCallback((e: Event) => {
    e.preventDefault();
    const target = activeTargetRef.current;
    if (!target || !target.isConnected || isVoiceOverlayPresent()) return;
    if (
      activeSessionRef.current === null
      && !gesturePrimeRef.current
      && !VoiceInput.hasActiveVoiceSession()
      && VoiceInput.needsPointerDownGesturePrime()
    ) {
      if (VoiceInput.primeVoiceGesture({ deferAudioPause: false, projectKey: null })) {
        clearPrimeTimer();
        detachPrimeWindowListeners();
        const primeId = ++primeSeqRef.current;
        const pointerId = 'pointerId' in e && typeof (e as PointerEvent).pointerId === 'number'
          ? (e as PointerEvent).pointerId
          : null;
        gesturePrimeRef.current = { id: primeId, target, pointerId };

        const matchesPointer = (ev: Event): boolean => {
          if (pointerId === null) return true;
          return !('pointerId' in ev)
            || typeof (ev as PointerEvent).pointerId !== 'number'
            || (ev as PointerEvent).pointerId === pointerId;
        };

        const onWinPointerCancel = (ev: Event) => {
          if (!matchesPointer(ev)) return;
          if (gesturePrimeRef.current?.id === primeId) {
            cancelOwnPrime();
          }
        };

        const onWinPointerUp = (ev: Event) => {
          if (!matchesPointer(ev)) return;
          if (gesturePrimeRef.current?.id !== primeId) return;
          detachPrimeWindowListeners();
          // Release the mic automatically if no click arrives to consume this gesture prime.
          clearPrimeTimer();
          primeTimerRef.current = setTimeout(() => {
            primeTimerRef.current = null;
            if (gesturePrimeRef.current?.id === primeId) {
              cancelOwnPrime();
            }
          }, PRIME_ADOPT_TIMEOUT_MS);
        };

        // Bind pointerup/pointercancel to the prime lifecycle (not [anchor]) so
        // scrolling the target out of view before release cannot orphan the mic.
        window.addEventListener('pointercancel', onWinPointerCancel);
        window.addEventListener('pointerup', onWinPointerUp);
        primeWindowCleanupRef.current = () => {
          window.removeEventListener('pointercancel', onWinPointerCancel);
          window.removeEventListener('pointerup', onWinPointerUp);
        };
      }
    }
  }, [cancelOwnPrime, clearPrimeTimer, detachPrimeWindowListeners]);

  const handleMouseDown = useCallback((e: Event) => {
    e.preventDefault();
  }, []);

  // Attach native lowercase pointerdown/mousedown listeners on the button so
  // preventDefault() works identically across real WebViews and jsdom.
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
    const current = activeSessionRef.current;
    if (current) {
      if (!current.draining) {
        suppressedAutoFocusTargetRef.current = target;
        stopOwnedSession({ abort: false });
      }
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
