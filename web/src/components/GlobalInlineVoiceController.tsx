import { createPortal } from 'preact/compat';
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
import {
  createInlineVoiceHudLevelChannel,
  InlineVoiceHud,
  useCompetingVoiceOverlayVisible,
  usePcAppVoiceHudMount,
  type InlineVoiceHudLevelChannel,
} from './InlineVoiceHud.js';
import {
  formatActiveVoiceServiceLabel,
  isIosNativePlatform,
  type ActiveVoiceServiceInfo,
} from '../voice-recognition-backend.js';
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
  pendingGestureConfirm: boolean;
  endedNaturally: boolean;
  sawServiceNullAfterNaturalEnd: boolean;
  bufferedTranscript: { text: string; isFinal: boolean } | null;
  detachPendingPointerListeners: (() => void) | null;
  sawActiveService: boolean;
  sawServiceNullWhileDraining: boolean;
  serviceUnsub: (() => void) | null;
  insertedAny: boolean;
  lastEmittedValue: string | null;
  lastDispatchedChangeValue: string | null;
  abortedByExternalEdit: boolean;
}

interface StartDictationOptions {
  /** True ONLY when called synchronously right after primeVoiceGesture() returned true. */
  sameStackPrimeAdoption?: boolean;
  pendingGestureConfirm?: boolean;
  pointerId?: number | null;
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
  const [activeService, setActiveService] = useState<ActiveVoiceServiceInfo | null>(null);
  const [errorText, setErrorText] = useState<string | null>(null);
  const [autoDictateEnabled, setAutoDictateEnabled] = useState(false);
  const hudActive = status === 'listening' || modelLoading;
  const voiceHudMount = usePcAppVoiceHudMount(hudActive);
  const competingOverlayVisible = useCompetingVoiceOverlayVisible(hudActive);
  const hudLevelChannelRef = useRef<InlineVoiceHudLevelChannel | null>(null);
  if (!hudLevelChannelRef.current) {
    hudLevelChannelRef.current = createInlineVoiceHudLevelChannel();
  }

  const btnRef = useRef<HTMLButtonElement | null>(null);
  const mountedRef = useRef(true);
  const activeTargetRef = useRef<EditableVoiceControl | null>(null);
  const sessionTokenRef = useRef(0);
  const activeSessionRef = useRef<ActiveInlineVoiceSession | null>(null);
  const primeTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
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

  const detachSessionPendingListeners = useCallback((session: ActiveInlineVoiceSession) => {
    const cleanup = session.detachPendingPointerListeners;
    if (!cleanup) return;
    session.detachPendingPointerListeners = null;
    cleanup();
  }, []);

  const detachSessionServiceListener = useCallback((session: ActiveInlineVoiceSession) => {
    const unsub = session.serviceUnsub;
    if (!unsub) return;
    session.serviceUnsub = null;
    unsub();
  }, []);

  const detachSessionListeners = useCallback((session: ActiveInlineVoiceSession) => {
    detachSessionPendingListeners(session);
    detachSessionServiceListener(session);
  }, [detachSessionPendingListeners, detachSessionServiceListener]);

  const resetUiStatus = useCallback(() => {
    if (!mountedRef.current) return;
    setStatus('idle');
    setLevel(0);
    setModelLoading(false);
    setActiveService(null);
    hudLevelChannelRef.current?.reset();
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

  const invalidateSessionLocalOnly = useCallback((session: ActiveInlineVoiceSession) => {
    if (session.pendingGestureConfirm) {
      clearPrimeTimer();
    }
    session.bufferedTranscript = null;
    detachSessionListeners(session);
    if (activeSessionRef.current?.token === session.token) {
      sessionTokenRef.current += 1;
      activeSessionRef.current = null;
      resetUiStatus();
    }
  }, [clearPrimeTimer, detachSessionListeners, resetUiStatus]);

  const finalizeSessionOnce = useCallback((session: ActiveInlineVoiceSession) => {
    detachSessionListeners(session);
    if (activeSessionRef.current?.token === session.token) {
      activeSessionRef.current = null;
    }
    if (
      !session.pendingGestureConfirm
      && !session.abortedByExternalEdit
      && session.insertedAny
      && session.lastEmittedValue !== null
      && session.lastDispatchedChangeValue !== session.lastEmittedValue
      && session.target.isConnected
      && (session.target.value ?? '') === session.lastEmittedValue
    ) {
      session.lastDispatchedChangeValue = session.lastEmittedValue;
      dispatchInlineVoiceChange(session.target);
    }
  }, [detachSessionListeners]);

  const stopOwnedSession = useCallback((options: { abort: boolean; invalidateToken?: boolean }) => {
    const session = activeSessionRef.current;
    if (!session) return;

    if (options.abort || options.invalidateToken || session.pendingGestureConfirm) {
      // Abort / teardown / unconfirmed gesture cancel: drop buffered text and
      // invalidate token immediately so late callbacks never write into the input.
      const shouldStopEngine = !session.endedNaturally;
      clearPrimeTimer();
      session.bufferedTranscript = null;
      detachSessionListeners(session);
      sessionTokenRef.current += 1;
      activeSessionRef.current = null;
      resetUiStatus();
      if (shouldStopEngine) {
        void VoiceInput.stopListening({ abort: options.abort || session.pendingGestureConfirm });
      }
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
  }, [clearPrimeTimer, detachSessionListeners, finalizeSessionOnce, resetUiStatus]);

  const cancelPendingGestureSession = useCallback(() => {
    const session = activeSessionRef.current;
    if (!session || !session.pendingGestureConfirm) return;
    stopOwnedSession({ abort: true, invalidateToken: true });
  }, [stopOwnedSession]);

  const applyTranscriptToSession = useCallback((
    session: ActiveInlineVoiceSession,
    text: string,
    isFinal: boolean,
  ) => {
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
  }, [stopOwnedSession]);

  const startDictationForTarget = useCallback((
    target: EditableVoiceControl,
    opts: StartDictationOptions = {},
  ) => {
    const sameStackPrimeAdoption = opts.sameStackPrimeAdoption === true;
    const pendingGestureConfirm = opts.pendingGestureConfirm === true;
    if (!target.isConnected || !isEligibleGlobalInlineVoiceTarget(target)) {
      if (sameStackPrimeAdoption) VoiceInput.cancelVoiceGesturePrime();
      return;
    }
    if (isVoiceOverlayPresent() || !VoiceInput.isAvailable()) {
      if (sameStackPrimeAdoption) VoiceInput.cancelVoiceGesturePrime();
      return;
    }
    if (activeSessionRef.current !== null) {
      if (sameStackPrimeAdoption) VoiceInput.cancelVoiceGesturePrime();
      return;
    }
    if (!sameStackPrimeAdoption && VoiceInput.hasActiveVoiceSession()) {
      return;
    }

    clearErrorTimer();
    setErrorText(null);
    setActiveService(VoiceInput.getActiveVoiceService());

    const token = ++sessionTokenRef.current;
    const session: ActiveInlineVoiceSession = {
      token,
      target,
      snapshot: captureInlineVoiceSnapshot(target),
      confirmed: false,
      draining: false,
      pendingGestureConfirm,
      endedNaturally: false,
      sawServiceNullAfterNaturalEnd: false,
      bufferedTranscript: null,
      detachPendingPointerListeners: null,
      // When adopting a prime in the same synchronous pointerdown stack,
      // VoiceInput already set _activeService before we subscribed.
      sawActiveService: Boolean(sameStackPrimeAdoption && VoiceInput.getActiveVoiceService() !== null),
      sawServiceNullWhileDraining: false,
      serviceUnsub: null,
      insertedAny: false,
      lastEmittedValue: null,
      lastDispatchedChangeValue: null,
      abortedByExternalEdit: false,
    };
    activeSessionRef.current = session;

    if (pendingGestureConfirm) {
      const pointerId = opts.pointerId ?? null;
      const matchesPointer = (ev: Event): boolean => {
        if (pointerId === null) return true;
        return !('pointerId' in ev)
          || typeof (ev as PointerEvent).pointerId !== 'number'
          || (ev as PointerEvent).pointerId === pointerId;
      };
      const onWinPointerCancel = (ev: Event) => {
        if (!matchesPointer(ev)) return;
        if (activeSessionRef.current?.token === token && session.pendingGestureConfirm) {
          stopOwnedSession({ abort: true, invalidateToken: true });
        }
      };
      const onWinPointerUp = (ev: Event) => {
        if (!matchesPointer(ev)) return;
        if (activeSessionRef.current?.token !== token || !session.pendingGestureConfirm) return;
        detachSessionPendingListeners(session);
        // Release the mic automatically if no click arrives to confirm this gesture.
        clearPrimeTimer();
        primeTimerRef.current = setTimeout(() => {
          primeTimerRef.current = null;
          if (activeSessionRef.current?.token === token && session.pendingGestureConfirm) {
            stopOwnedSession({ abort: true, invalidateToken: true });
          }
        }, PRIME_ADOPT_TIMEOUT_MS);
      };
      // Bind pointerup/pointercancel to the pending session lifecycle (not [anchor])
      // so scrolling the target out of view before release cannot orphan the mic.
      window.addEventListener('pointercancel', onWinPointerCancel);
      window.addEventListener('pointerup', onWinPointerUp);
      session.detachPendingPointerListeners = () => {
        window.removeEventListener('pointercancel', onWinPointerCancel);
        window.removeEventListener('pointerup', onWinPointerUp);
      };
    }

    session.serviceUnsub = VoiceInput.subscribeActiveVoiceService((info) => {
      if (sessionTokenRef.current !== token || activeSessionRef.current !== session) return;
      if (mountedRef.current) {
        setActiveService(info);
      }
      if (info !== null) {
        // External session claimed the engine after our draining or naturally ended capture cleared.
        if (
          (session.draining && session.sawServiceNullWhileDraining)
          || (session.endedNaturally && session.sawServiceNullAfterNaturalEnd)
        ) {
          invalidateSessionLocalOnly(session);
          return;
        }
        session.sawActiveService = true;
        return;
      }
      if (session.endedNaturally) {
        session.sawServiceNullAfterNaturalEnd = true;
        return;
      }
      if (!session.sawActiveService) return;
      if (session.draining) {
        session.sawServiceNullWhileDraining = true;
        return;
      }
      // Our owner was retired externally (including before click confirmation or
      // before onListeningChange(true)); drop local ownership without calling stopListening.
      invalidateSessionLocalOnly(session);
    });

    if (!pendingGestureConfirm) {
      setStatus('starting');
      setLevel(0);
    }

    void VoiceInput.startListening(
      (text, isFinal) => {
        if (sessionTokenRef.current !== token || activeSessionRef.current !== session) return;
        if (session.endedNaturally) return;
        if (session.pendingGestureConfirm) {
          // Buffer opening transcripts captured between pointerdown and click;
          // they flush immediately on click confirmation or drop on cancel.
          session.bufferedTranscript = { text, isFinal };
          return;
        }
        applyTranscriptToSession(session, text, isFinal);
      },
      (listening) => {
        if (sessionTokenRef.current !== token || activeSessionRef.current !== session) return;
        if (listening) {
          session.confirmed = true;
          if (!session.pendingGestureConfirm && !session.draining && mountedRef.current) {
            setStatus('listening');
          }
          return;
        }
        if (session.pendingGestureConfirm && !session.draining) {
          if (session.bufferedTranscript?.text) {
            // Engine ended naturally BEFORE click confirmation (VoiceInput emits
            // listening=false before service=null). Keep the buffered transcript
            // bound to this gesture until click flushes it or cancel discards it.
            session.endedNaturally = true;
            return;
          }
          invalidateSessionLocalOnly(session);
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
        const wasPending = session.pendingGestureConfirm;
        if (wasPending) clearPrimeTimer();
        session.bufferedTranscript = null;
        detachSessionListeners(session);
        activeSessionRef.current = null;
        resetUiStatus();
        if (!wasPending) {
          showError(formatVoiceError(rawError, tRef.current));
        }
      },
      {
        rejectIfBusy: !sameStackPrimeAdoption,
        onBusy: () => {
          if (sessionTokenRef.current !== token || activeSessionRef.current !== session) return;
          if (session.pendingGestureConfirm) clearPrimeTimer();
          session.bufferedTranscript = null;
          detachSessionListeners(session);
          activeSessionRef.current = null;
          resetUiStatus();
        },
        onLevel: (nextLevel) => {
          if (sessionTokenRef.current !== token || activeSessionRef.current !== session || session.draining || session.pendingGestureConfirm) return;
          hudLevelChannelRef.current?.push(nextLevel);
          if (mountedRef.current) setLevel(Math.max(0, Math.min(1, nextLevel)));
        },
        onModelLoading: (loading) => {
          if (sessionTokenRef.current !== token || activeSessionRef.current !== session || session.draining || session.pendingGestureConfirm) return;
          if (loading) hudLevelChannelRef.current?.reset();
          if (mountedRef.current) setModelLoading(Boolean(loading));
        },
      },
    ).then((started) => {
      if (started || sessionTokenRef.current !== token || activeSessionRef.current !== session) return;
      if (session.pendingGestureConfirm) clearPrimeTimer();
      session.bufferedTranscript = null;
      detachSessionListeners(session);
      activeSessionRef.current = null;
      resetUiStatus();
      if (sameStackPrimeAdoption) {
        VoiceInput.cancelVoiceGesturePrime();
      }
    }).catch((err) => {
      if (sessionTokenRef.current !== token || activeSessionRef.current !== session) return;
      const wasPending = session.pendingGestureConfirm;
      if (wasPending) clearPrimeTimer();
      session.bufferedTranscript = null;
      detachSessionListeners(session);
      activeSessionRef.current = null;
      resetUiStatus();
      if (!wasPending) {
        const msg = err instanceof Error && err.message ? err.message : String(err);
        showError(formatVoiceError(msg, tRef.current));
      }
    });
  }, [
    applyTranscriptToSession,
    clearErrorTimer,
    clearPrimeTimer,
    detachSessionListeners,
    detachSessionPendingListeners,
    finalizeSessionOnce,
    invalidateSessionLocalOnly,
    resetUiStatus,
    showError,
    stopOwnedSession,
  ]);

  const measureNow = useCallback(() => {
    const el = activeTargetRef.current;
    if (!el) return;
    if (!el.isConnected) {
      if (activeSessionRef.current && activeSessionRef.current.target === el) {
        stopOwnedSession({ abort: true, invalidateToken: true });
      }
      setActiveTarget(null);
      setAnchor(null);
      return;
    }
    if (isVoiceOverlayPresent()) {
      if (activeSessionRef.current && !activeSessionRef.current.draining) {
        stopOwnedSession({ abort: false });
      }
    }
    const nextAnchor = computeAnchorRect(el);
    if (!nextAnchor) {
      // When the anchor hides (e.g. scrolled out of view), no click can follow:
      // abort any unconfirmed pointerdown capture without disturbing confirmed dictation.
      cancelPendingGestureSession();
    }
    setAnchor(nextAnchor);
  }, [cancelPendingGestureSession, stopOwnedSession]);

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
      stopOwnedSession({ abort: true, invalidateToken: true });
    };
  }, [clearErrorTimer, stopOwnedSession]);

  // Active-only listeners: focusout, Escape, submit, visibilitychange, scroll, resize, visualViewport, UI_SCALE_EVENT, ResizeObserver, and scoped MutationObserver for .voice-overlay / target removal.
  useEffect(() => {
    if (!activeTarget) return;

    const onFocusOut = (e: FocusEvent) => {
      const related = e.relatedTarget as Element | null;
      if (related && (related === activeTarget || related.closest?.('[data-global-inline-voice="true"]'))) {
        return;
      }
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
      const session = activeSessionRef.current;
      if (!session || session.draining) return;
      e.preventDefault();
      e.stopPropagation();
      suppressedAutoFocusTargetRef.current = activeTarget;
      stopOwnedSession({ abort: false });
    };

    const onSubmit = (e: Event) => {
      const session = activeSessionRef.current;
      if (!session || session.draining) return;
      const form = e.target as HTMLFormElement | null;
      if (form && typeof form.contains === 'function' && form.contains(session.target)) {
        stopOwnedSession({ abort: false });
      }
    };

    const onVisibilityChange = () => {
      if (typeof document !== 'undefined' && document.visibilityState === 'hidden') {
        cancelPendingGestureSession();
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
  }, [activeTarget, cancelPendingGestureSession, measureNow, scheduleMeasure, stopOwnedSession]);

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
      && !VoiceInput.hasActiveVoiceSession()
      && VoiceInput.needsPointerDownGesturePrime()
    ) {
      if (VoiceInput.primeVoiceGesture({ deferAudioPause: false, projectKey: null })) {
        const pointerId = 'pointerId' in e && typeof (e as PointerEvent).pointerId === 'number'
          ? (e as PointerEvent).pointerId
          : null;
        // Adopt our own prime synchronously inside the exact same pointerdown stack
        // with pendingGestureConfirm=true so opening words are buffered until click
        // confirms (zero cross-event prime adoption and zero native _pendingStop race).
        startDictationForTarget(target, {
          sameStackPrimeAdoption: true,
          pendingGestureConfirm: true,
          pointerId,
        });
      }
    }
  }, [startDictationForTarget]);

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
      cancelPendingGestureSession();
      return;
    }
    const current = activeSessionRef.current;
    if (current) {
      if (current.pendingGestureConfirm) {
        if (current.target !== target) {
          stopOwnedSession({ abort: true, invalidateToken: true });
          return;
        }
        clearPrimeTimer();
        detachSessionPendingListeners(current);
        current.pendingGestureConfirm = false;
        suppressedAutoFocusTargetRef.current = null;
        const buffered = current.bufferedTranscript;
        current.bufferedTranscript = null;
        if (current.endedNaturally) {
          // Engine already finished naturally: consume the buffered opening result
          // once (with isFinal=true) and return to idle without starting a second session.
          detachSessionListeners(current);
          sessionTokenRef.current += 1;
          activeSessionRef.current = null;
          resetUiStatus();
          if (buffered?.text) {
            applyTranscriptToSession(current, buffered.text, true);
          }
          return;
        }
        setStatus(current.confirmed ? 'listening' : 'starting');
        if (buffered) {
          applyTranscriptToSession(current, buffered.text, buffered.isFinal);
        }
        return;
      }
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
  const serviceLabel = (status === 'listening' || modelLoading) && activeService
    ? formatActiveVoiceServiceLabel(activeService, t, isIosNativePlatform())
    : '';
  const globalHudMode = (!voiceHudMount && !competingOverlayVisible)
    ? (modelLoading ? 'loading' : (status === 'listening' ? 'listening' : 'hidden'))
    : 'hidden';
  const portaledServiceChip = voiceHudMount && status === 'listening' && serviceLabel ? (
    <div
      data-testid="inline-voice-service-chip"
      class="voice-active-service-chip"
      title={serviceLabel}
    >
      <span class="voice-active-service-dot" aria-hidden="true" />
      <span class="voice-active-service-text">{serviceLabel}</span>
    </div>
  ) : null;
  const globalSrStatusParts: string[] = [];
  if (voiceHudMount && status === 'listening' && serviceLabel) {
    globalSrStatusParts.push(serviceLabel);
  }
  if (voiceHudMount && modelLoading && voiceHudMount.mode === 'loading') {
    globalSrStatusParts.push(t('voice.loading_model'));
  }

  return (
    <>
      {isTextArea && <AutoDictatePrefObserver onChange={setAutoDictateEnabled} />}
      {voiceHudMount && portaledServiceChip && createPortal(portaledServiceChip, voiceHudMount.root)}
      {globalSrStatusParts.length > 0 && (
        <div
          data-testid="voice-hud-sr-status"
          class="voice-sr-status"
          role="status"
          aria-live="polite"
          aria-atomic="true"
        >
          {globalSrStatusParts.join(' · ')}
        </div>
      )}
      {globalHudMode !== 'hidden' && (
        <InlineVoiceHud
          mode={globalHudMode}
          serviceLabel={serviceLabel}
          levelChannel={hudLevelChannelRef.current}
        />
      )}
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
