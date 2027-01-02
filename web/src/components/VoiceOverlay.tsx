import { useState, useRef, useEffect, useLayoutEffect, useCallback, useImperativeHandle } from 'preact/hooks';
import { createPortal, memo, forwardRef } from 'preact/compat';
import { REMOTE_DESKTOP_POINTER_OVERLAY_CLASS } from '../remote-desktop-pointer-overlay.js';
import { useTranslation } from 'react-i18next';
import * as VoiceInput from './VoiceInput.js';
import { triggerHaptic } from '../util/haptics.js';
import { normalizeVoiceWaveformLevel } from '../voice-waveform.js';
import {
  formatActiveVoiceServiceLabel,
  formatRemoteVoiceFallbackReason,
  getActiveVoiceServiceFrom,
  subscribeActiveVoiceServiceFrom,
  type ActiveVoiceServiceInfo,
} from '../voice-recognition-backend.js';
import { VoiceStreamingRobot } from './VoiceStreamingRobot.js';
import { ConfirmButton } from './ConfirmButton.js';
import {
  getRemoteVoiceState,
  refreshRemoteVoiceProviders,
  selectPrimaryRemoteVoiceProvider,
  subscribeRemoteVoiceState,
  type RemoteVoiceClientState,
} from '../remote-voice-client.js';
import { getLocalPcAppRemoteDeviceId } from '../remote-voice-provider.js';
import { formatRemoteEngineOptionLabel, resolveRemoteVoiceEngineOptions } from '../voice-engine-options.js';
import { holdScreenAwake } from '../screen-awake.js';
import { getActiveCssZoom, UI_SCALE_EVENT } from '../ui-scale.js';
import {
  hasVoiceHotwordsSettingsHandler,
  openVoiceHotwordsSettings,
  type VoiceHotwordProjectInput,
} from '../voice-hotwords.js';
import { hasNativeProPlugin, polishTranscriptViaNativePro } from '../pro-extension.js';
import {
  DICTATION_DRAFT_SAVE_INTERVAL_MS,
  deleteOwnedVoiceDictationDraft,
  deleteVoiceDictationRecoveryDraft,
  preserveConflictingVoiceDictationDraft,
  readVoiceDictationDraft,
  readVoiceDictationRecoveryDraft,
  swapVoiceDictationDraftWithRecovery,
  writeOwnedVoiceDictationDraft,
  type VoiceDictationDraft,
} from '../voice-dictation-draft.js';
import {
  NOTEPAD_DRAFT_SAVE_INTERVAL_MS,
  buildNotepadInlineMessage,
  deleteVoiceNotepadDraft,
  readVoiceNotepadDraft,
  writeVoiceNotepadDraft,
  type VoiceNotepadDraft,
  type VoiceNotepadSegment,
  type VoiceNotepadSendOutcome,
  type VoiceNotepadSendRequest,
} from '../voice-notepad.js';

interface Props {
  open: boolean;
  onClose: () => void;
  onSend: (text: string) => 'accepted' | 'pending' | 'rejected';
  /** Live send rejection/warning message from the host composer. */
  sendWarning?: string | null;
  /** Synchronous getter for the host's latest rejection reason when onSend returns 'rejected'. */
  getLastSendWarning?: () => string | null;
  /** Live upload-blocking reason while attachments are in flight, failed, or awaiting choice. */
  sendBlockedReason?: string | null;
  /** Clears host sendWarning when the user edits text or dismisses the inline alert. */
  onClearSendWarning?: () => void;
  /** Called when onSend returns 'pending' so the host can hide the overlay while keeping confirmation reachable. */
  onPendingClose?: (text: string) => void;
  /**
   * Called on intentional close of standard (non-notepad) dictation with unsent text.
   * Return true when the host safely absorbed the text so the crash-safe draft can be cleared.
   */
  onDismissWithDraft?: (text: string) => boolean;
  initialText?: string;
  /**
   * Optional pre-dictation composer baseline when initialText already includes
   * newly dictated speech (for example hold-to-talk sliding into edit mode).
   */
  initialDraftBaseText?: string | null;
  /** When false, opens the overlay with initialText for editing without auto-starting microphone capture. */
  autoStartListening?: boolean;
  /**
   * The session the overlay was opened from. Keys the notepad's local draft,
   * so an unfinished notepad is only ever offered back in that session.
   * Without it nothing is persisted.
   */
  draftScope?: string | null;
  /** Active project key used to resolve project-scoped ASR hotwords and post-processing. */
  projectKey?: VoiceHotwordProjectInput;
  /** Opens the Settings page directly at the Voice Hotwords section for this project/scope. */
  onOpenHotwordsSettings?: () => void;
  /** Shown in the review step as where the notepad will be sent. */
  sessionLabel?: string;
  /**
   * Sends a reviewed notepad (instruction + transcript) through the
   * composer, which decides inline message vs. Markdown attachment. Without
   * it the notepad is sent inline through `onSend`.
   */
  onSendNotepad?: (request: VoiceNotepadSendRequest) => Promise<VoiceNotepadSendOutcome>;
}

interface NotepadReview {
  instruction: string;
  transcript: string;
}

type VoiceEngine = 'builtin' | 'system';

function readCanSwitchVoiceEngine(): boolean {
  return Object.prototype.hasOwnProperty.call(VoiceInput, 'canSwitchVoiceEngine')
    && typeof (VoiceInput as { canSwitchVoiceEngine?: () => boolean }).canSwitchVoiceEngine === 'function'
    ? (VoiceInput as { canSwitchVoiceEngine: () => boolean }).canSwitchVoiceEngine()
    : false;
}

function readVoiceEngine(): VoiceEngine {
  if (
    Object.prototype.hasOwnProperty.call(VoiceInput, 'getVoiceRecognitionEngine')
    && typeof (VoiceInput as { getVoiceRecognitionEngine?: () => VoiceEngine }).getVoiceRecognitionEngine === 'function'
  ) {
    return (VoiceInput as { getVoiceRecognitionEngine: () => VoiceEngine }).getVoiceRecognitionEngine();
  }
  return readIsIosPlatform() ? 'system' : 'builtin';
}

function writeVoiceEngine(engine: VoiceEngine): void {
  if (
    Object.prototype.hasOwnProperty.call(VoiceInput, 'setVoiceRecognitionEngine')
    && typeof (VoiceInput as { setVoiceRecognitionEngine?: (next: VoiceEngine) => void }).setVoiceRecognitionEngine === 'function'
  ) {
    (VoiceInput as { setVoiceRecognitionEngine: (next: VoiceEngine) => void }).setVoiceRecognitionEngine(engine);
  }
}

function readIsIosPlatform(): boolean {
  if (
    Object.prototype.hasOwnProperty.call(VoiceInput, 'isIosNativePlatform')
    && typeof (VoiceInput as { isIosNativePlatform?: () => boolean }).isIosNativePlatform === 'function'
  ) {
    return (VoiceInput as { isIosNativePlatform: () => boolean }).isIosNativePlatform();
  }
  const capacitor = (globalThis as { Capacitor?: { getPlatform?: () => string } }).Capacitor;
  return capacitor?.getPlatform?.() === 'ios';
}

const DEFAULT_REMOTE_VOICE_STATE: RemoteVoiceClientState = {
  primaryDeviceId: null,
  canManageServerSharing: false,
  canShareOwnProviderToServer: false,
  providers: [],
  fetchedAt: 0,
  loading: false,
  fallbackNotice: null,
};

function readRemoteVoiceStateSafe(): RemoteVoiceClientState {
  return typeof getRemoteVoiceState === 'function' ? getRemoteVoiceState() : DEFAULT_REMOTE_VOICE_STATE;
}

const BAR_COUNT = 48;
const BAR_MAX_HEIGHT_PX = 46;
const BAR_MIN_HEIGHT_PX = 2;

interface VoiceWaveformHandle {
  pushLevel: (level: number) => void;
  reset: () => void;
}

/**
 * Isolated 48-bar GPU-composited waveform display (`scaleY` + `opacity` via DOM refs).
 * Updating bar levels never triggers React reconciliation on `VoiceOverlay`.
 */
const VoiceWaveform = memo(
  forwardRef<VoiceWaveformHandle, { listening?: boolean; liveAudio?: boolean }>(function VoiceWaveform(
    { listening = false, liveAudio = false },
    ref,
  ) {
    const barElsRef = useRef<Array<HTMLDivElement | null>>(Array(BAR_COUNT).fill(null));
    const levelsRef = useRef<number[]>(Array(BAR_COUNT).fill(0));

    const applyLevels = useCallback((levels: number[]) => {
      const els = barElsRef.current;
      for (let i = 0; i < BAR_COUNT; i++) {
        const el = els[i];
        if (!el) continue;
        const lvl = levels[i] ?? 0;
        const scale = (BAR_MIN_HEIGHT_PX + lvl * (BAR_MAX_HEIGHT_PX - BAR_MIN_HEIGHT_PX)) / BAR_MAX_HEIGHT_PX;
        el.style.transform = `scaleY(${scale.toFixed(6)})`;
        el.style.opacity = String(0.15 + lvl * 0.35);
      }
    }, []);

    useImperativeHandle(ref, () => ({
      pushLevel(level: number) {
        const prev = levelsRef.current;
        let isEmpty = true;
        for (let i = 0; i < prev.length; i++) {
          if (prev[i]! >= 0.01) {
            isEmpty = false;
            break;
          }
        }
        if (isEmpty && level > 0.01) {
          for (let i = 0; i < prev.length; i++) {
            prev[i] = level * (0.5 + Math.random() * 0.5);
          }
          applyLevels(prev);
          return;
        }
        prev.copyWithin(0, 1);
        prev[prev.length - 1] = level;
        applyLevels(prev);
      },
      reset() {
        levelsRef.current.fill(0);
        applyLevels(levelsRef.current);
      },
    }), [applyLevels]);

    useLayoutEffect(() => {
      applyLevels(levelsRef.current);
    }, [applyLevels]);

    return (
      <div class={`voice-waveform-bg${listening && !liveAudio ? ' is-ambient-wave' : ''}`}>
        {Array.from({ length: BAR_COUNT }, (_, i) => (
          <div
            key={i}
            ref={(el) => {
              barElsRef.current[i] = el;
            }}
            class="voice-waveform-bar"
          />
        ))}
      </div>
    );
  }),
);
export const VOICE_HOLD_MS = 350;
const VOICE_HOLD_MOVE_SLOP_PX = 18;
export const VOICE_DOUBLE_TAP_MS = 375;
const MIC_PRIME_CLICK_WAIT_MS = 120;
/** Delay before re-arming the recognizer after it ends a segment by itself. */
export const NOTEPAD_RESTART_DELAY_MS = 250;
/** A notepad segment shorter than this counts as a failed restart. */
export const NOTEPAD_SHORT_SEGMENT_MS = 1500;
/** Consecutive short segments after which notepad auto-restart gives up. */
export const NOTEPAD_MAX_SHORT_SEGMENTS = 5;

function formatElapsed(ms: number): string {
  const total = Math.max(0, Math.floor(ms / 1000));
  const h = Math.floor(total / 3600);
  const m = Math.floor((total % 3600) / 60);
  const sec = total % 60;
  const mm = String(m).padStart(2, '0');
  const ss = String(sec).padStart(2, '0');
  return h > 0 ? `${h}:${mm}:${ss}` : `${mm}:${ss}`;
}

export function VoiceOverlay({
  open,
  onClose,
  onSend,
  sendWarning = null,
  getLastSendWarning,
  sendBlockedReason = null,
  onClearSendWarning,
  onPendingClose,
  onDismissWithDraft,
  initialText,
  initialDraftBaseText = null,
  autoStartListening = true,
  draftScope,
  projectKey = null,
  onOpenHotwordsSettings,
  sessionLabel,
  onSendNotepad,
}: Props) {
  const { t } = useTranslation();
  const [listening, setListening] = useState(false);
  const [liveAudio, setLiveAudio] = useState(false);
  const liveAudioRef = useRef(false);
  const [starting, setStarting] = useState(open && autoStartListening);
  const startingTokenRef = useRef<number | null>(null);
  const [recognizing, setRecognizing] = useState(false);
  const [hasText, setHasText] = useState(false);
  const [maxH, setMaxH] = useState('var(--vvh, var(--imcodes-ui-dvh))');
  const [streamMirror, setStreamMirror] = useState<{ before: string; after: string }>({ before: '', after: '' });
  const taRef = useRef<HTMLTextAreaElement>(null);
  const mirrorRef = useRef<HTMLDivElement>(null);
  const waveformRef = useRef<VoiceWaveformHandle>(null);
  const recognizingTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const holdTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const heldRef = useRef(false);
  const micGesturePrimedRef = useRef(false);
  const activePrimeTokenRef = useRef<number | null>(null);
  const primeSeqRef = useRef(0);
  const primeCleanupTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const suppressMicClickRef = useRef(false);
  const lastMicTapRef = useRef<number | null>(null);
  const micPointerRef = useRef<number | null>(null);
  const micStartRef = useRef<{ x: number; y: number } | null>(null);
  // Voice zone: [insertPos, insertPos+voiceLen) is the active voice segment
  const insertPosRef = useRef(0);
  const voiceLenRef = useRef(0);
  // Session token: monotonic counter — partials with stale token are discarded
  const sessionTokenRef = useRef(0);
  const flushingTokenRef = useRef<number | null>(null);
  const stoppingTokenRef = useRef<number | null>(null);
  const stopErrorTokenRef = useRef<number | null>(null);
  const sessionErrorTokenRef = useRef<number | null>(null);
  const pendingFlushRef = useRef<{ token: number; promise: Promise<boolean> } | null>(null);
  const voiceSendOwnerRef = useRef<{ token: number; openSeq: number } | null>(null);
  const voiceSendSeqRef = useRef(0);
  const isVoiceSendPendingForCurrentOpen = useCallback(() => {
    const owner = voiceSendOwnerRef.current;
    return owner !== null && openRef.current && owner.openSeq === openSeqRef.current;
  }, []);
  const voiceRetryPendingRef = useRef(false);
  const pendingResumeAfterStopRef = useRef(false);
  const pendingResumeWaiterRef = useRef<Promise<void> | null>(null);
  const openSeqRef = useRef(0);
  const voicePolishTokenRef = useRef(0);
  const polishRequestCacheRef = useRef<{ key: string; promise: Promise<string> } | null>(null);
  const lastAppliedPolishValueRef = useRef<string | null>(null);
  // Track listening state in a ref so event handlers always see current value
  const listeningRef = useRef(false);
  // Guard: true while a programmatic write (partial callback) is in progress
  const programmaticWriteRef = useRef(false);
  // Guard: true while overlay is open
  const openRef = useRef(false);
  // Notepad mode: keep listening across recognizer segments until the user stops.
  const [notepad, setNotepad] = useState(false);
  const notepadRef = useRef(false);
  const [notepadStartedAt, setNotepadStartedAt] = useState<number | null>(null);
  const [now, setNow] = useState(() => Date.now());
  const restartTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const segmentStartedAtRef = useRef(0);
  const shortSegmentsRef = useRef(0);
  // Set when auto-restart gave up; only a user action re-arms it.
  const restartPausedRef = useRef(false);
  // Crash-safe draft. The scope is read when the overlay opens; a notepad
  // started (or resumed) in this opening keeps writing to it until it is sent
  // or discarded -- after which nothing may write it back.
  const draftScopeRef = useRef<string | null>(draftScope ?? null);
  draftScopeRef.current = draftScope ?? null;
  // The composer text this opening started from. A fresh notepad keeps it at
  // the top of the transcript; an adopted draft must keep it too, or a send
  // would clear composer text the user never saw in the overlay.
  const initialTextRef = useRef('');
  const draftActiveRef = useRef(false);
  const draftSettledRef = useRef(false);
  const draftStartedAtRef = useRef(0);
  const draftSegmentsRef = useRef<VoiceNotepadSegment[]>([]);
  const draftInstructionRef = useRef<string | undefined>(undefined);
  const lastSavedDraftRef = useRef('');
  // Crash-safe localStorage backup for standard (non-notepad) dictation.
  // Scope is pinned when the overlay opens so switching sessions never leaks text.
  const dictationScopeRef = useRef<string | null>(null);
  const dictationBaseTextRef = useRef('');
  const dictationSettledRef = useRef(false);
  const lastSavedDictationRef = useRef('');
  const lastDictationSaveAtRef = useRef(0);
  const [recoverableDictation, setRecoverableDictation] = useState<VoiceDictationDraft | null>(null);
  const recoverableDictationRef = useRef<VoiceDictationDraft | null>(null);
  recoverableDictationRef.current = recoverableDictation;
  // Inline send rejection feedback so Send never fails silently behind the overlay.
  const [sendRejection, setSendRejection] = useState<string | null>(null);
  const sendRejectionFromUploadRef = useRef(false);
  const prevSendBlockedReasonRef = useRef<string | null>(sendBlockedReason);
  const sendWarningRef = useRef<string | null>(sendWarning);
  sendWarningRef.current = sendWarning;
  const sendBlockedReasonRef = useRef<string | null>(sendBlockedReason);
  sendBlockedReasonRef.current = sendBlockedReason;
  // An unfinished notepad found for this session when the overlay opened.
  const [recoverableDraft, setRecoverableDraft] = useState<VoiceNotepadDraft | null>(null);
  // Review step: shown when a notepad stops or Send is tapped in notepad mode.
  const [review, setReviewState] = useState<NotepadReview | null>(null);
  const reviewRef = useRef<NotepadReview | null>(null);
  const [sendingNotepad, setSendingNotepad] = useState(false);
  const [notepadSendFailed, setNotepadSendFailed] = useState(false);
  const [voiceError, setVoiceError] = useState<string | null>(null);
  const canSwitchEngine = readCanSwitchVoiceEngine();
  const isIosPlatform = canSwitchEngine && readIsIosPlatform();
  const [voiceEngine, setVoiceEngine] = useState<VoiceEngine>(() => readVoiceEngine());
  const voiceEngineRef = useRef<VoiceEngine>(voiceEngine);
  voiceEngineRef.current = voiceEngine;
  const engineSwitchSeqRef = useRef(0);
  const [remoteVoiceState, setRemoteVoiceState] = useState<RemoteVoiceClientState>(() => readRemoteVoiceStateSafe());
  const [activeVoiceService, setActiveVoiceService] = useState<ActiveVoiceServiceInfo | null>(() => getActiveVoiceServiceFrom(VoiceInput));

  useEffect(() => {
    setActiveVoiceService(getActiveVoiceServiceFrom(VoiceInput));
    return subscribeActiveVoiceServiceFrom(VoiceInput, setActiveVoiceService);
  }, []);

  useEffect(() => {
    if (typeof subscribeRemoteVoiceState !== 'function') return;
    setRemoteVoiceState(readRemoteVoiceStateSafe());
    return subscribeRemoteVoiceState(setRemoteVoiceState);
  }, []);

  const isIosRuntime = readIsIosPlatform();
  const activeServiceLabel = formatActiveVoiceServiceLabel(activeVoiceService, t, isIosRuntime);

  const setReview = useCallback((next: NotepadReview | null) => {
    reviewRef.current = next;
    setReviewState(next);
  }, []);

  /** Write the notepad as it stands now. No-op once sent or discarded. */
  const saveDraft = useCallback(() => {
    const scope = draftScopeRef.current;
    if (!scope || !draftActiveRef.current || draftSettledRef.current) return;
    const current = reviewRef.current;
    const text = current ? current.transcript : (taRef.current?.value ?? '');
    if (!text.trim()) return;
    const instruction = current ? current.instruction : draftInstructionRef.current;
    const fingerprint = JSON.stringify([text, instruction ?? null, draftSegmentsRef.current.length]);
    if (fingerprint === lastSavedDraftRef.current) return;
    // One unsent notepad per session. Another one already stored under this
    // key (not yet answered, or written by a second window on the same
    // session) is the user's data too, and is never overwritten.
    const stored = readVoiceNotepadDraft(scope);
    if (stored && stored.startedAt !== draftStartedAtRef.current) return;
    if (writeVoiceNotepadDraft({
      version: 1,
      scope,
      text,
      ...(instruction !== undefined ? { instruction } : {}),
      segments: draftSegmentsRef.current,
      startedAt: draftStartedAtRef.current,
      updatedAt: Date.now(),
    })) {
      lastSavedDraftRef.current = fingerprint;
    }
  }, []);

  /** The notepad was sent or discarded: delete it and never write it again. */
  const settleDraft = useCallback(() => {
    draftSettledRef.current = true;
    const scope = draftScopeRef.current;
    if (scope) deleteVoiceNotepadDraft(scope);
  }, []);

  /** Persist standard (non-notepad) dictation text in the active slot without overwriting foreign drafts. */
  const saveDictationDraft = useCallback((force = false) => {
    const scope = dictationScopeRef.current;
    if (!openRef.current || !scope || notepadRef.current || reviewRef.current || dictationSettledRef.current) {
      return;
    }
    const text = taRef.current?.value ?? '';
    const baseText = dictationBaseTextRef.current;
    const ownedText = lastSavedDictationRef.current || undefined;
    if (!text.trim() || text === baseText) {
      if (lastSavedDictationRef.current) {
        deleteOwnedVoiceDictationDraft({
          scope,
          ownedText,
          baseText,
        });
        lastSavedDictationRef.current = '';
        lastDictationSaveAtRef.current = 0;
      }
      return;
    }
    if (text === lastSavedDictationRef.current) return;
    const nowMs = Date.now();
    if (!force && nowMs - lastDictationSaveAtRef.current < DICTATION_DRAFT_SAVE_INTERVAL_MS) {
      return;
    }
    if (writeOwnedVoiceDictationDraft({
      scope,
      text,
      baseText,
      ownedText,
      source: 'overlay',
    }, undefined, nowMs)) {
      lastSavedDictationRef.current = text;
      lastDictationSaveAtRef.current = nowMs;
    }
  }, []);

  const clearDictationDraft = useCallback(() => {
    dictationSettledRef.current = true;
    const scope = dictationScopeRef.current;
    const ownedText = lastSavedDictationRef.current || undefined;
    const currentText = taRef.current?.value;
    const baseText = dictationBaseTextRef.current;
    lastSavedDictationRef.current = '';
    lastDictationSaveAtRef.current = 0;
    if (scope) {
      deleteOwnedVoiceDictationDraft({
        scope,
        ownedText,
        currentText,
        baseText,
      });
    }
  }, []);

  /** Start (or adopt) the draft this opening of the overlay writes to. */
  const beginDraft = useCallback((from?: VoiceNotepadDraft) => {
    draftActiveRef.current = true;
    draftSettledRef.current = false;
    lastSavedDraftRef.current = '';
    draftStartedAtRef.current = from?.startedAt ?? Date.now();
    draftSegmentsRef.current = from ? [...from.segments] : [];
    draftInstructionRef.current = from?.instruction;
  }, []);

  /** Record the voice segment being committed, relative to the notepad start. */
  const recordCommittedSegment = useCallback(() => {
    if (!notepadRef.current || !draftActiveRef.current) return;
    const ta = taRef.current;
    const length = voiceLenRef.current;
    if (!ta || length <= 0) return;
    const text = ta.value.slice(insertPosRef.current, insertPosRef.current + length).trim();
    if (!text) return;
    draftSegmentsRef.current.push({ atMs: Math.max(0, Date.now() - draftStartedAtRef.current), text });
  }, []);

  const clearRecognizingTimer = useCallback(() => {
    if (!recognizingTimerRef.current) return;
    clearTimeout(recognizingTimerRef.current);
    recognizingTimerRef.current = null;
  }, []);

  const pulseRecognizing = useCallback((durationMs = 1600) => {
    if (!openRef.current || !listeningRef.current) return;
    setRecognizing(true);
    clearRecognizingTimer();
    recognizingTimerRef.current = setTimeout(() => {
      recognizingTimerRef.current = null;
      if (openRef.current) setRecognizing(false);
    }, durationMs);
  }, [clearRecognizingTimer]);

  const setListeningState = useCallback((next: boolean) => {
    // stopListening() reports `false` synchronously while the effect is being
    // cleaned up. Never enqueue hook state once the overlay is closed or
    // unmounting; the next open initializes both values below.
    if (!openRef.current) {
      listeningRef.current = false;
      clearRecognizingTimer();
      return;
    }
    listeningRef.current = next;
    setListening(next);
    if (next) {
      setStarting(false);
    } else {
      liveAudioRef.current = false;
      setLiveAudio(false);
      clearRecognizingTimer();
      setRecognizing(false);
    }
  }, [clearRecognizingTimer]);

  const clearRestartTimer = useCallback(() => {
    if (!restartTimerRef.current) return;
    clearTimeout(restartTimerRef.current);
    restartTimerRef.current = null;
  }, []);

  const syncStreamMirror = useCallback((explicitPos?: number, explicitLen?: number) => {
    const ta = taRef.current;
    if (!ta) {
      setStreamMirror({ before: '', after: '' });
      return;
    }
    const value = ta.value;
    const pos = explicitPos ?? insertPosRef.current;
    const len = explicitLen ?? voiceLenRef.current;
    const splitAt = Math.max(0, Math.min(value.length, pos + len));
    setStreamMirror({
      before: value.slice(0, splitAt),
      after: value.slice(splitAt),
    });
    if (mirrorRef.current) {
      mirrorRef.current.scrollTop = ta.scrollTop;
    }
  }, []);

  const clearPrimeCleanupTimer = useCallback(() => {
    if (!primeCleanupTimerRef.current) return;
    clearTimeout(primeCleanupTimerRef.current);
    primeCleanupTimerRef.current = null;
  }, []);

  const cancelMicGesturePrime = useCallback((expectedToken?: number) => {
    if (expectedToken !== undefined && activePrimeTokenRef.current !== expectedToken) return;
    clearPrimeCleanupTimer();
    activePrimeTokenRef.current = null;
    if (!micGesturePrimedRef.current) return;
    micGesturePrimedRef.current = false;
    VoiceInput.cancelVoiceGesturePrime();
  }, [clearPrimeCleanupTimer]);

  useEffect(() => {
    const prewarmVoiceInput = () => {
      if (Object.prototype.hasOwnProperty.call(VoiceInput, 'prewarm')) {
        void (VoiceInput as { prewarm?: (opts?: { requestPermission?: boolean }) => Promise<void> })
          .prewarm?.({ requestPermission: false });
      }
    };
    if (!open) {
      openRef.current = false;
      openSeqRef.current++;
      voiceSendOwnerRef.current = null;
      suppressMicClickRef.current = false;
      primeSeqRef.current++;
      activePrimeTokenRef.current = null;
      voicePolishTokenRef.current++;
      polishRequestCacheRef.current = null;
      lastAppliedPolishValueRef.current = null;
      sessionErrorTokenRef.current = null;
      stoppingTokenRef.current = null;
      stopErrorTokenRef.current = null;
      pendingResumeAfterStopRef.current = false;
      pendingResumeWaiterRef.current = null;
      setSendRejection(null);
      setRecoverableDictation(null);
      recoverableDictationRef.current = null;
      sendRejectionFromUploadRef.current = false;
      prewarmVoiceInput();
      return;
    }
    openRef.current = true;
    openSeqRef.current++;
    voiceSendOwnerRef.current = null;
    suppressMicClickRef.current = false;
    primeSeqRef.current++;
    activePrimeTokenRef.current = null;
    micGesturePrimedRef.current = false;
    voicePolishTokenRef.current++;
    polishRequestCacheRef.current = null;
    lastAppliedPolishValueRef.current = null;
    sessionErrorTokenRef.current = null;
    stoppingTokenRef.current = null;
    stopErrorTokenRef.current = null;
    pendingResumeAfterStopRef.current = false;
    pendingResumeWaiterRef.current = null;
    stopErrorTokenRef.current = null;
    dictationScopeRef.current = draftScopeRef.current;
    dictationSettledRef.current = false;
    lastSavedDictationRef.current = '';
    lastDictationSaveAtRef.current = 0;
    setSendRejection(null);
    sendRejectionFromUploadRef.current = false;
    const scope = draftScopeRef.current;
    const recoverable = scope ? readVoiceNotepadDraft(scope) : null;
    const rawInit = initialText ?? '';
    const hasExplicitBase = initialDraftBaseText !== null && initialDraftBaseText !== undefined;
    const baseText = hasExplicitBase ? initialDraftBaseText : rawInit;
    dictationBaseTextRef.current = baseText;
    let conflictingDictation: VoiceDictationDraft | null = null;
    let init = rawInit;
    if (!recoverable && scope) {
      if (hasExplicitBase) {
        // Park any unrelated active draft before saving a hold-to-talk handoff into the active slot.
        const existingRecovery = preserveConflictingVoiceDictationDraft(scope, rawInit, baseText);
        conflictingDictation = existingRecovery && existingRecovery.text !== rawInit
          ? existingRecovery
          : null;
        if (rawInit.trim() && rawInit !== baseText) {
          if (writeOwnedVoiceDictationDraft({
            scope,
            text: rawInit,
            baseText,
            source: 'overlay',
          })) {
            lastSavedDictationRef.current = rawInit;
            lastDictationSaveAtRef.current = Date.now();
          }
        }
      } else {
        const storedRecovery = readVoiceDictationRecoveryDraft(scope);
        const storedActive = readVoiceDictationDraft(scope);
        const canAutoRecoverActive = Boolean(
          storedActive
          && storedActive.text !== rawInit
          && (
            !rawInit.trim()
            || (storedActive.baseText !== undefined && storedActive.baseText === rawInit)
          ),
        );
        if (canAutoRecoverActive && storedActive) {
          init = storedActive.text;
          if (storedActive.baseText !== undefined) {
            dictationBaseTextRef.current = storedActive.baseText;
          }
          lastSavedDictationRef.current = storedActive.text;
          lastDictationSaveAtRef.current = storedActive.updatedAt;
        }
        // Compare recovery against the final displayed `init` (not rawInit) so an
        // auto-recovered active draft never falsely marks recovery as redundant.
        if (storedRecovery) {
          if (storedRecovery.text === init) {
            deleteVoiceDictationRecoveryDraft(scope);
          } else {
            conflictingDictation = storedRecovery;
          }
        }
        if (!canAutoRecoverActive && storedActive && storedActive.text !== rawInit) {
          // Move the conflicting draft out of the active slot so edits/dictation/sends never overwrite it.
          const parked = preserveConflictingVoiceDictationDraft(scope, rawInit);
          if (!conflictingDictation && parked && parked.text !== rawInit) {
            conflictingDictation = parked;
          }
        }
      }
    }
    initialTextRef.current = rawInit;
    recoverableDictationRef.current = conflictingDictation;
    setRecoverableDictation(conflictingDictation);
    // Never auto-focus the textarea on open: popping up the mobile soft keyboard
    // occludes the Send button. The keyboard only opens when the user manually taps the textarea.
    if (taRef.current) { taRef.current.value = init; }
    setHasText(!!init.trim());
    setMaxH('var(--vvh, var(--imcodes-ui-dvh))');
    setListening(false);
    setRecognizing(false);
    clearRecognizingTimer();
    listeningRef.current = false;
    notepadRef.current = false;
    setNotepad(false);
    setNotepadStartedAt(null);
    shortSegmentsRef.current = 0;
    restartPausedRef.current = false;
    draftActiveRef.current = false;
    draftSettledRef.current = false;
    draftSegmentsRef.current = [];
    draftInstructionRef.current = undefined;
    lastSavedDraftRef.current = '';
    reviewRef.current = null;
    setReviewState(null);
    setSendingNotepad(false);
    setNotepadSendFailed(false);
    setVoiceError(null);
    const savedEngine = readVoiceEngine();
    voiceEngineRef.current = savedEngine;
    setVoiceEngine(savedEngine);
    engineSwitchSeqRef.current++;
    if (typeof refreshRemoteVoiceProviders === 'function' && readRemoteVoiceStateSafe().primaryDeviceId !== null) {
      void refreshRemoteVoiceProviders();
    } else if (typeof refreshRemoteVoiceProviders === 'function' && typeof window !== 'undefined' && typeof fetch === 'function') {
      // Refresh softly on overlay open so newly connected shared providers appear right away.
      void refreshRemoteVoiceProviders();
    }
    voiceRetryPendingRef.current = false;
    flushingTokenRef.current = null;
    pendingFlushRef.current = null;
    setRecoverableDraft(recoverable);
    startingTokenRef.current = null;
    setStarting(!recoverable && autoStartListening);
    insertPosRef.current = init.length;
    voiceLenRef.current = 0;
    syncStreamMirror(init.length, 0);
    sessionTokenRef.current++;
    liveAudioRef.current = false;
    setLiveAudio(false);
    waveformRef.current?.reset();

    VoiceInput.onAudioLevel((rawLevel) => {
      const raw = Math.max(0, Math.min(1, Number.isFinite(rawLevel) ? rawLevel : 0));
      const level = normalizeVoiceWaveformLevel(raw);
      if (level > 0.02 && !liveAudioRef.current && openRef.current) {
        liveAudioRef.current = true;
        setLiveAudio(true);
      }
      if (raw > 0.025 && listeningRef.current) {
        pulseRecognizing(1800);
      }
      waveformRef.current?.pushLevel(level);
    });

    const vv = window.visualViewport;
    const syncViewportHeight = () => {
      if (!vv) {
        setMaxH('var(--vvh, var(--imcodes-ui-dvh))');
        return;
      }
      const kbOpen = window.innerHeight - vv.height > 50;
      const zoom = getActiveCssZoom();
      setMaxH(kbOpen ? `${Math.round(vv.height / zoom)}px` : 'var(--vvh, var(--imcodes-ui-dvh))');
    };
    syncViewportHeight();
    vv?.addEventListener('resize', syncViewportHeight);
    vv?.addEventListener('scroll', syncViewportHeight);
    window.addEventListener(UI_SCALE_EVENT, syncViewportHeight);

    // Start voice session immediately at end of initial text (not 0). An unfinished
    // notepad waits for the user's choice instead: dictation starting on its
    // own would talk over the offer to resume it.
    if (!recoverable && autoStartListening) {
      void startSession(init.length);
    } else {
      prewarmVoiceInput();
      if (Object.prototype.hasOwnProperty.call(VoiceInput, 'cancelWebGesturePrime')) {
        const cancelPrime = (VoiceInput as { cancelWebGesturePrime?: () => void }).cancelWebGesturePrime;
        if (typeof cancelPrime === 'function') cancelPrime();
      }
    }
    return () => {
      clearRestartTimer();
      clearRecognizingTimer();
      if (holdTimerRef.current) clearTimeout(holdTimerRef.current);
      holdTimerRef.current = null;
      cancelMicGesturePrime();
      primeSeqRef.current++;
      heldRef.current = false;
      lastMicTapRef.current = null;
      micPointerRef.current = null;
      micStartRef.current = null;
      notepadRef.current = false;
      openRef.current = false;
      openSeqRef.current++;
      voiceSendOwnerRef.current = null;
      suppressMicClickRef.current = false;
      voicePolishTokenRef.current++;
      polishRequestCacheRef.current = null;
      lastAppliedPolishValueRef.current = null;
      sessionErrorTokenRef.current = null;
      engineSwitchSeqRef.current++;
      sessionTokenRef.current++;
      startingTokenRef.current = null;
      voiceRetryPendingRef.current = false;
      pendingResumeAfterStopRef.current = false;
      pendingResumeWaiterRef.current = null;
      flushingTokenRef.current = null;
      stoppingTokenRef.current = null;
      stopErrorTokenRef.current = null;
      pendingFlushRef.current = null;
      vv?.removeEventListener('resize', syncViewportHeight);
      vv?.removeEventListener('scroll', syncViewportHeight);
      window.removeEventListener(UI_SCALE_EVENT, syncViewportHeight);
      VoiceInput.onAudioLevel(null);
      VoiceInput.stopListening({ abort: true });
      // Effect cleanup also runs during unmount. Updating hook state here queues
      // a Preact render after the component has already left the tree, leaving
      // its after-paint RAF alive past test/page teardown. Keep the synchronous
      // ref truthful; the next open initializes both ref and rendered state.
      listeningRef.current = false;
    };
  }, [open, cancelMicGesturePrime, clearRestartTimer, setListeningState]);

  /** Stop current session and commit voice zone */
  const commitAndStop = useCallback((flush = false): Promise<boolean> => {
    startingTokenRef.current = null;
    setStarting(false);
    const token = sessionTokenRef.current;
    // A tap-stop and double-tap-send can await the SAME native stop ACK.
    // Share the whole commit, not merely stopListening(): incrementing the
    // token twice would make the send waiter look stale and silently cancel it.
    const pending = pendingFlushRef.current;
    if (flush && pending?.token === token) return pending.promise;
    stoppingTokenRef.current = token;
    stopErrorTokenRef.current = null;
    if (flush) {
      flushingTokenRef.current = token;
    } else {
      flushingTokenRef.current = null;
      sessionTokenRef.current++;
    }
    const expectedToken = token + (flush ? 0 : 1);
    const stopping = (async () => {
      let stopThrew = false;
      try {
        await VoiceInput.stopListening();
      } catch (err) {
        stopThrew = true;
        console.warn('[voice] stopListening failed:', err);
        if (openRef.current && sessionTokenRef.current === expectedToken) {
          const msg = err instanceof Error && err.message.trim() ? err.message.trim() : 'permission_denied';
          setVoiceError((prev) => prev ?? msg);
        }
      } finally {
        if (flushingTokenRef.current === token) {
          flushingTokenRef.current = null;
        }
        if (stoppingTokenRef.current === token) {
          stoppingTokenRef.current = null;
        }
      }
      const drainFailed = stopThrew || stopErrorTokenRef.current === token;
      if (stopErrorTokenRef.current === token) {
        stopErrorTokenRef.current = null;
      }
      if (sessionTokenRef.current !== expectedToken) return false;
      if (flush) {
        sessionTokenRef.current++;
      }
      setListeningState(false);
      // Commit text boundary so any preserved partial stays intact and is not overwritten on retry.
      recordCommittedSegment();
      const committedLen = voiceLenRef.current;
      if (committedLen > 0) {
        lastAppliedPolishValueRef.current = null;
      }
      insertPosRef.current += committedLen;
      voiceLenRef.current = 0;
      syncStreamMirror(insertPosRef.current, 0);
      if (!notepadRef.current && !reviewRef.current) {
        saveDictationDraft(true);
      }
      if (committedLen > 0 && taRef.current && document.activeElement === taRef.current) {
        const endPos = insertPosRef.current;
        taRef.current.setSelectionRange(endPos, endPos);
      }
      return !drainFailed;
    })();
    if (flush) {
      const entry = { token, promise: stopping };
      pendingFlushRef.current = entry;
      const clear = () => { if (pendingFlushRef.current === entry) pendingFlushRef.current = null; };
      void stopping.then(clear, clear);
    }
    return stopping;
  }, [recordCommittedSegment, setListeningState]);

  const resolvePolishContext = useCallback(() => {
    const project = typeof projectKey === 'string'
      ? (projectKey.trim() || undefined)
      : (projectKey && typeof projectKey === 'object'
        ? (projectKey.projectName?.trim() || undefined)
        : undefined);
    const language = typeof document !== 'undefined' ? (document.documentElement?.lang?.trim() || undefined) : undefined;
    if (!language && !project) return undefined;
    return {
      ...(language ? { language } : {}),
      ...(project ? { project } : {}),
    };
  }, [projectKey]);

  const requestPolishWithDedup = useCallback((trimmedText: string): Promise<string> => {
    const context = resolvePolishContext();
    const key = JSON.stringify([trimmedText, context?.language ?? '', context?.project ?? '']);
    const cached = polishRequestCacheRef.current;
    if (cached && cached.key === key) {
      return cached.promise;
    }
    const promise = polishTranscriptViaNativePro(trimmedText, context).catch(() => trimmedText);
    polishRequestCacheRef.current = { key, promise };
    return promise;
  }, [resolvePolishContext]);

  const scheduleBackgroundPolishIfIdle = useCallback((expectedPolishToken: number, expectedOpenSeq: number) => {
    if (
      !openRef.current
      || openSeqRef.current !== expectedOpenSeq
      || voicePolishTokenRef.current !== expectedPolishToken
      || notepadRef.current
      || reviewRef.current
      || isVoiceSendPendingForCurrentOpen()
      || pendingResumeAfterStopRef.current
      || listeningRef.current
      || startingTokenRef.current !== null
      || pendingFlushRef.current !== null
    ) {
      return;
    }
    if (!hasNativeProPlugin()) return;
    const ta = taRef.current;
    if (!ta) return;
    const rawSnapshot = ta.value;
    const trimmedSnapshot = rawSnapshot.trim();
    if (!trimmedSnapshot) return;
    if (lastAppliedPolishValueRef.current === trimmedSnapshot) return;

    const hadTrailingSpace = /\s$/.test(rawSnapshot);
    const leadingWsMatch = rawSnapshot.match(/^\s*/);
    const leadingWs = leadingWsMatch ? leadingWsMatch[0] : '';

    void requestPolishWithDedup(trimmedSnapshot)
      .then((polished) => {
        if (!openRef.current || openSeqRef.current !== expectedOpenSeq) return;
        if (voicePolishTokenRef.current !== expectedPolishToken) return;
        if (notepadRef.current || reviewRef.current || isVoiceSendPendingForCurrentOpen()) return;
        if (listeningRef.current || startingTokenRef.current !== null || pendingFlushRef.current !== null) return;
        const liveTa = taRef.current;
        if (!liveTa || liveTa.value !== rawSnapshot) return;
        const nextTrimmed = polished.trim();
        if (!nextTrimmed) return;
        lastAppliedPolishValueRef.current = nextTrimmed;
        if (nextTrimmed === trimmedSnapshot) return;

        const nextValue = `${leadingWs}${nextTrimmed}${hadTrailingSpace ? ' ' : ''}`;
        const prevSelStart = liveTa.selectionStart ?? rawSnapshot.length;
        const prevSelEnd = liveTa.selectionEnd ?? prevSelStart;
        const wasAtEnd = prevSelStart === rawSnapshot.length && prevSelEnd === rawSnapshot.length;

        programmaticWriteRef.current = true;
        liveTa.value = nextValue;
        programmaticWriteRef.current = false;

        if (insertPosRef.current === rawSnapshot.length) {
          insertPosRef.current = nextValue.length;
        } else {
          insertPosRef.current = Math.min(insertPosRef.current, nextValue.length);
        }
        setHasText(!!nextValue.trim());
        syncStreamMirror(insertPosRef.current, 0);
        if (document.activeElement === liveTa) {
          const nextCursor = wasAtEnd ? nextValue.length : Math.min(prevSelStart, nextValue.length);
          const nextCursorEnd = wasAtEnd ? nextValue.length : Math.min(prevSelEnd, nextValue.length);
          liveTa.setSelectionRange(nextCursor, nextCursorEnd);
        }
        saveDraft();
      })
      .catch(() => {});
  }, [requestPolishWithDedup, saveDraft, syncStreamMirror, isVoiceSendPendingForCurrentOpen]);

  /** Start a new recognition session, inserting at given position */
  const startSession = useCallback(async (atPos: number) => {
    pendingResumeAfterStopRef.current = false;
    pendingFlushRef.current = null;
    flushingTokenRef.current = null;
    stoppingTokenRef.current = null;
    stopErrorTokenRef.current = null;
    voiceRetryPendingRef.current = false;
    clearPrimeCleanupTimer();
    if (!openRef.current) {
      return;
    }
    const ta = taRef.current;
    if (!ta) {
      if (openRef.current) cancelMicGesturePrime();
      return;
    }
    voicePolishTokenRef.current++;
    micGesturePrimedRef.current = false;
    activePrimeTokenRef.current = null;
    const token = ++sessionTokenRef.current;
    if (sessionErrorTokenRef.current !== null) {
      sessionErrorTokenRef.current = null;
    }
    startingTokenRef.current = token;
    setStarting(true);
    insertPosRef.current = atPos;
    voiceLenRef.current = 0;
    syncStreamMirror(atPos, 0);
    segmentStartedAtRef.current = Date.now();
    setVoiceError(null);

    let sessionActive = false;
    let lastReportedListening: boolean | null = null;
    let startCallSettled = false;
    let pendingErrorWhileStarting = false;
    let keepStartingPending = false;
    try {
      const ok = await VoiceInput.startListening((partial) => {
        // Discard if session token changed (stale callback from old session)
        if (sessionTokenRef.current !== token) return;
        if (!openRef.current) return;
        if (flushingTokenRef.current === token && !sessionActive) return;
        const ta = taRef.current;
        if (!ta) return;
        const pos = insertPosRef.current;
        const oldLen = voiceLenRef.current;
        const before = ta.value.slice(0, pos);
        const after = ta.value.slice(pos + oldLen);
        // Add a space separator if needed
        const needSep = before.length > 0 && !before.endsWith(' ') && !before.endsWith('\n') && oldLen === 0;
        // Notepad segments end at pauses, so each one starts on its own line.
        const sep = needSep ? (notepadRef.current ? '\n' : ' ') : '';
        programmaticWriteRef.current = true;
        ta.value = before + sep + partial + after;
        programmaticWriteRef.current = false;
        const newVoiceLen = partial.length;
        if (newVoiceLen > 0) {
          lastAppliedPolishValueRef.current = null;
        }
        const actualPos = pos + sep.length;
        if (sep.length > 0) insertPosRef.current = actualPos;
        voiceLenRef.current = newVoiceLen;
        // Move cursor to end of voice segment only if the user already focused the textarea;
        // never focus programmatically, as that pops up the mobile soft keyboard over the Send button.
        const cursorPos = actualPos + newVoiceLen;
        requestAnimationFrame(() => {
          if (document.activeElement === ta) {
            ta.setSelectionRange(cursorPos, cursorPos);
          }
        });
        ta.scrollTop = ta.scrollHeight;
        setHasText(!!ta.value.trim());
        syncStreamMirror(actualPos, newVoiceLen);
        if (!notepadRef.current && !reviewRef.current) {
          saveDictationDraft(false);
        }
        pulseRecognizing(900);
      }, (next) => {
        if (sessionTokenRef.current !== token) return;
        if (!openRef.current && next) return;
        if (next && (flushingTokenRef.current === token || stoppingTokenRef.current === token)) return;
        lastReportedListening = next;
        const wasActiveBeforeStop = sessionActive || listeningRef.current || voiceLenRef.current > 0;
        if (next) {
          sessionActive = true;
          if (startingTokenRef.current === token) {
            startingTokenRef.current = null;
          }
        } else if (startingTokenRef.current === token) {
          startingTokenRef.current = null;
          if (openRef.current) setStarting(false);
        }
        setListeningState(next);
        // A stop with a still-current token was not requested by the user
        // (user stops bump the token first): the recognizer ended a segment.
        if (
          !next
          && openRef.current
          && flushingTokenRef.current !== token
          && stoppingTokenRef.current !== token
          && sessionErrorTokenRef.current !== token
        ) {
          if (notepadRef.current) {
            scheduleNotepadRestart();
          } else if (wasActiveBeforeStop && !isVoiceSendPendingForCurrentOpen() && hasNativeProPlugin()) {
            const autoStopToken = token;
            const polishTokenAtStop = voicePolishTokenRef.current;
            const openSeqAtStop = openSeqRef.current;
            // Defer one microtask so VoiceInput.stopListening() finishes registering _pendingStop
            // before commitAndStop(true) joins the active final drain cleanly.
            void Promise.resolve().then(async () => {
              if (
                !openRef.current
                || !hasNativeProPlugin()
                || openSeqRef.current !== openSeqAtStop
                || sessionTokenRef.current !== autoStopToken
                || voicePolishTokenRef.current !== polishTokenAtStop
                || notepadRef.current
                || reviewRef.current
                || isVoiceSendPendingForCurrentOpen()
                || pendingResumeAfterStopRef.current
                || micGesturePrimedRef.current
                || listeningRef.current
                || startingTokenRef.current !== null
                || pendingFlushRef.current !== null
                || flushingTokenRef.current === autoStopToken
                || stoppingTokenRef.current === autoStopToken
                || sessionErrorTokenRef.current === autoStopToken
              ) {
                return;
              }
              const committed = await commitAndStop(true);
              waveformRef.current?.reset();
              if (!committed || sessionErrorTokenRef.current === autoStopToken) return;
              scheduleBackgroundPolishIfIdle(polishTokenAtStop, openSeqAtStop);
            });
          }
        }
      }, (err) => {
        if (!openRef.current) return;
        sessionErrorTokenRef.current = token;
        lastMicTapRef.current = null;
        if (stoppingTokenRef.current === token) {
          setVoiceError(err || 'permission_denied');
          stopNotepadAutoRestart();
          stopErrorTokenRef.current = token;
          return;
        }
        if (sessionTokenRef.current !== token) return;
        voicePolishTokenRef.current++;
        setVoiceError(err || 'permission_denied');
        stopNotepadAutoRestart();
        if (sessionActive || listeningRef.current || (startCallSettled && startingTokenRef.current === token)) {
          void commitAndStop(true);
        } else if (startingTokenRef.current === token) {
          pendingErrorWhileStarting = true;
        }
      }, { projectKey: projectKey ?? null });
      startCallSettled = true;
      const currentValid = sessionTokenRef.current === token
        && flushingTokenRef.current !== token
        && stoppingTokenRef.current !== token
        && openRef.current;
      // Check guards after async — overlay may have closed or session may have changed
      if (ok && currentValid) {
        if (lastReportedListening === false) {
          setListeningState(false);
        } else if (lastReportedListening === true) {
          sessionActive = true;
          setListeningState(true);
        } else if (pendingErrorWhileStarting) {
          void commitAndStop(true);
        } else {
          // Capture request submitted (e.g. Web Speech rec.start()) without synchronous confirmation yet.
          // Preserve starting + cancellable startingTokenRef until onListeningChange(true), error, end, stop, or close.
          keepStartingPending = true;
        }
      } else if (!ok && currentValid) {
        setListeningState(false);
        stopNotepadAutoRestart();
        const lastErr = (
          Object.prototype.hasOwnProperty.call(VoiceInput, 'getLastError')
          && typeof VoiceInput.getLastError === 'function'
        )
          ? VoiceInput.getLastError()?.trim()
          : null;
        setVoiceError((prev) => prev ?? (lastErr || 'permission_denied'));
      }
    } catch (err) {
      startCallSettled = true;
      if (sessionTokenRef.current === token && openRef.current) {
        setListeningState(false);
        stopNotepadAutoRestart();
        setVoiceError(err instanceof Error ? err.message : 'permission_denied');
      }
    } finally {
      if (!keepStartingPending && startingTokenRef.current === token) {
        startingTokenRef.current = null;
        if (openRef.current) setStarting(false);
      }
    }
  }, [commitAndStop, projectKey, scheduleBackgroundPolishIfIdle, setListeningState, cancelMicGesturePrime, clearPrimeCleanupTimer, isVoiceSendPendingForCurrentOpen]);

  /** Recognizer ended a segment on its own in notepad mode: keep going at the end. */
  function scheduleNotepadRestart(): void {
    if (restartPausedRef.current) return;
    const lasted = Date.now() - segmentStartedAtRef.current;
    shortSegmentsRef.current = lasted < NOTEPAD_SHORT_SEGMENT_MS ? shortSegmentsRef.current + 1 : 0;
    if (shortSegmentsRef.current >= NOTEPAD_MAX_SHORT_SEGMENTS) {
      stopNotepadAutoRestart();
      return;
    }
    // Commit the finished segment; the next one appends after it.
    recordCommittedSegment();
    insertPosRef.current += voiceLenRef.current;
    voiceLenRef.current = 0;
    saveDraft();
    clearRestartTimer();
    restartTimerRef.current = setTimeout(() => {
      restartTimerRef.current = null;
      if (!notepadRef.current || !openRef.current || listeningRef.current) return;
      void startSession(taRef.current?.value.length ?? 0);
    }, NOTEPAD_RESTART_DELAY_MS);
  }

  /** Leave notepad listening paused (recognizer unavailable or failing fast). */
  function stopNotepadAutoRestart(): void {
    clearRestartTimer();
    restartPausedRef.current = true;
  }

  /**
   * End the notepad and show what will be sent. Nothing leaves the device
   * here; the draft is written so the review itself survives a crash.
   */
  const openReview = useCallback(async () => {
    cancelMicGesturePrime();
    pendingResumeAfterStopRef.current = false;
    voicePolishTokenRef.current++;
    clearRestartTimer();
    const reviewOpenSeq = openSeqRef.current;
    if (!await commitAndStop(true) || !openRef.current || openSeqRef.current !== reviewOpenSeq) return;
    const rawTranscript = taRef.current?.value ?? '';
    const trimmedRaw = rawTranscript.trim();
    let transcript = rawTranscript;
    if (hasNativeProPlugin() && trimmedRaw) {
      if (lastAppliedPolishValueRef.current !== trimmedRaw) {
        const polishedTrimmed = (await requestPolishWithDedup(trimmedRaw)).trim();
        if (!openRef.current || openSeqRef.current !== reviewOpenSeq) return;
        if (polishedTrimmed && polishedTrimmed !== trimmedRaw) {
          const leadingWs = rawTranscript.match(/^\s*/)?.[0] ?? '';
          const trailingWs = /\s$/.test(rawTranscript) ? ' ' : '';
          transcript = `${leadingWs}${polishedTrimmed}${trailingWs}`;
          if (taRef.current) {
            programmaticWriteRef.current = true;
            taRef.current.value = transcript;
            programmaticWriteRef.current = false;
          }
        }
        lastAppliedPolishValueRef.current = polishedTrimmed || trimmedRaw;
      }
    }
    waveformRef.current?.reset();
    setNotepadSendFailed(false);
    setReview({
      instruction: draftInstructionRef.current ?? t('voice.notepad_summary_instruction'),
      transcript,
    });
    saveDraft();
  }, [clearRestartTimer, commitAndStop, requestPolishWithDedup, saveDraft, setReview, t, cancelMicGesturePrime]);

  /** Stop, commit, then restart at new cursor position */
  const restartAtCursor = useCallback(async (newPos: number) => {
    voicePolishTokenRef.current++;
    if (!await commitAndStop()) return;
    await startSession(newPos);
  }, [commitAndStop, startSession]);

  const handleRetry = useCallback(async () => {
    voiceRetryPendingRef.current = true;
    pendingResumeAfterStopRef.current = false;
    lastMicTapRef.current = null;
    voicePolishTokenRef.current++;
    pendingFlushRef.current = null;
    flushingTokenRef.current = null;
    stoppingTokenRef.current = null;
    stopErrorTokenRef.current = null;
    startingTokenRef.current = null;
    setListeningState(false);
    const retryOpenSeq = openSeqRef.current;
    try {
      clearRestartTimer();
      restartPausedRef.current = false;
      shortSegmentsRef.current = 0;
      if (!openRef.current || openSeqRef.current !== retryOpenSeq) return;
      const ta = taRef.current;
      const pos = ta ? (ta.selectionStart ?? ta.value.length) : 0;
      await startSession(pos);
    } finally {
      if (openSeqRef.current === retryOpenSeq) {
        voiceRetryPendingRef.current = false;
      }
    }
  }, [clearRestartTimer, setListeningState, startSession]);

  const handleToggle = useCallback(async () => {
    if (isVoiceSendPendingForCurrentOpen()) {
      cancelMicGesturePrime();
      return;
    }
    if ((listeningRef.current || startingTokenRef.current !== null || restartTimerRef.current !== null || pendingFlushRef.current !== null) && notepadRef.current) {
      pendingResumeAfterStopRef.current = false;
      cancelMicGesturePrime();
      await openReview();
      return;
    }
    if (listeningRef.current || startingTokenRef.current !== null || restartTimerRef.current) {
      pendingResumeAfterStopRef.current = false;
      cancelMicGesturePrime();
      clearRestartTimer();
      const polishTokenBeforeStop = voicePolishTokenRef.current;
      const openSeqBeforeStop = openSeqRef.current;
      const stopSessionToken = sessionTokenRef.current;
      const committed = await commitAndStop(true);
      waveformRef.current?.reset();
      if (!committed) return;
      if (sessionErrorTokenRef.current !== stopSessionToken) {
        scheduleBackgroundPolishIfIdle(polishTokenBeforeStop, openSeqBeforeStop);
      }
    } else {
      voiceRetryPendingRef.current = false;
      pendingResumeAfterStopRef.current = false;
      pendingFlushRef.current = null;
      flushingTokenRef.current = null;
      stoppingTokenRef.current = null;
      stopErrorTokenRef.current = null;
      restartPausedRef.current = false;
      shortSegmentsRef.current = 0;
      const ta = taRef.current;
      const pos = ta ? (ta.selectionStart ?? ta.value.length) : 0;
      void startSession(pos);
    }
  }, [startSession, commitAndStop, clearRestartTimer, openReview, scheduleBackgroundPolishIfIdle, cancelMicGesturePrime, isVoiceSendPendingForCurrentOpen]);

  const handleNotepadToggle = useCallback(() => {
    const next = !notepadRef.current;
    if (next && !draftActiveRef.current) {
      // Starting fresh would write over this session's unsent notepad. It has
      // to be resumed, sent or discarded first, so offer it instead.
      const scope = draftScopeRef.current;
      const unsent = scope ? readVoiceNotepadDraft(scope) : null;
      if (unsent) {
        setRecoverableDraft(unsent);
        return;
      }
    }
    notepadRef.current = next;
    setNotepad(next);
    shortSegmentsRef.current = 0;
    restartPausedRef.current = false;
    if (!next) {
      clearRestartTimer();
      setNotepadStartedAt(null);
      return;
    }
    if (!draftActiveRef.current) beginDraft();
    setNotepadStartedAt(draftStartedAtRef.current);
    setNow(Date.now());
    if (!listeningRef.current) {
      void startSession(taRef.current?.value.length ?? 0);
    }
  }, [beginDraft, clearRestartTimer, startSession]);

  const localPcDeviceId = typeof getLocalPcAppRemoteDeviceId === 'function'
    ? getLocalPcAppRemoteDeviceId()
    : null;
  const {
    remoteProviderOptions,
    activeRemotePrimaryId,
    activeRemotePrimaryMissing,
  } = resolveRemoteVoiceEngineOptions(remoteVoiceState, localPcDeviceId);
  const showEngineSelect = !review && (
    canSwitchEngine
    || remoteProviderOptions.length > 0
    || activeRemotePrimaryId !== null
  );
  const currentEngineSelectValue = activeRemotePrimaryId
    ? `remote:${activeRemotePrimaryId}`
    : (canSwitchEngine ? voiceEngine : 'local');

  const handleEngineChange = useCallback(async (e: Event) => {
    const raw = (e.currentTarget as HTMLSelectElement).value;
    if (raw === currentEngineSelectValue) return;

    const switchSeq = ++engineSwitchSeqRef.current;
    const openSeq = openSeqRef.current;
    const wasActive = listeningRef.current
      || startingTokenRef.current !== null
      || restartTimerRef.current !== null
      || pendingFlushRef.current !== null;

    setVoiceError(null);

    if (raw.startsWith('remote:')) {
      const targetDeviceId = raw.slice('remote:'.length);
      if (typeof selectPrimaryRemoteVoiceProvider === 'function') {
        void selectPrimaryRemoteVoiceProvider(targetDeviceId).catch(() => {});
      }
    } else {
      if (remoteVoiceState.primaryDeviceId !== null && typeof selectPrimaryRemoteVoiceProvider === 'function') {
        void selectPrimaryRemoteVoiceProvider(null).catch(() => {});
      }
      if (raw === 'builtin' || raw === 'system') {
        const nextEngine: VoiceEngine = raw;
        voiceEngineRef.current = nextEngine;
        setVoiceEngine(nextEngine);
        writeVoiceEngine(nextEngine);
      }
    }

    if (!wasActive) {
      if (
        !raw.startsWith('remote:')
        && openRef.current
        && Object.prototype.hasOwnProperty.call(VoiceInput, 'prewarm')
        && typeof (VoiceInput as { prewarm?: (opts?: { requestPermission?: boolean }) => Promise<void> }).prewarm === 'function'
      ) {
        void (VoiceInput as { prewarm: (opts?: { requestPermission?: boolean }) => Promise<void> })
          .prewarm({ requestPermission: false });
      }
      return;
    }

    pendingResumeAfterStopRef.current = false;
    voicePolishTokenRef.current++;
    clearRestartTimer();
    await commitAndStop(true);
    if (!openRef.current || openSeqRef.current !== openSeq || engineSwitchSeqRef.current !== switchSeq || reviewRef.current) {
      return;
    }
    const ta = taRef.current;
    const resumeAt = ta ? Math.min(insertPosRef.current, ta.value.length) : insertPosRef.current;
    await startSession(resumeAt);
  }, [clearRestartTimer, commitAndStop, currentEngineSelectValue, remoteVoiceState.primaryDeviceId, startSession]);

  // Elapsed-time clock while notepad mode is on.
  useEffect(() => {
    if (!notepad) return;
    const id = setInterval(() => setNow(Date.now()), 1000);
    return () => clearInterval(id);
  }, [notepad]);

  // Keep the screen on during a notepad: a locked screen backgrounds the app
  // and the foreground recognizer stops.
  const reviewing = review !== null;
  useEffect(() => {
    if (!notepad || !open || reviewing) return;
    return holdScreenAwake();
  }, [notepad, open, reviewing]);

  // Crash-safe draft: write every few seconds while a notepad is recording or
  // under review, and whenever the page is being hidden or torn down.
  useEffect(() => {
    if (!open || (!notepad && !reviewing)) return;
    const id = setInterval(saveDraft, NOTEPAD_DRAFT_SAVE_INTERVAL_MS);
    const onPageHide = () => saveDraft();
    const onVisibility = () => {
      if (document.visibilityState === 'hidden') saveDraft();
    };
    window.addEventListener('pagehide', onPageHide);
    document.addEventListener('visibilitychange', onVisibility);
    return () => {
      clearInterval(id);
      window.removeEventListener('pagehide', onPageHide);
      document.removeEventListener('visibilitychange', onVisibility);
    };
  }, [open, notepad, reviewing, saveDraft]);

  // Crash-safe localStorage backup for standard (non-notepad) voice dictation.
  useEffect(() => {
    if (!open || notepad || reviewing) return;
    const id = setInterval(() => saveDictationDraft(false), DICTATION_DRAFT_SAVE_INTERVAL_MS);
    const onPageHide = () => saveDictationDraft(true);
    const onVisibility = () => {
      if (document.visibilityState === 'hidden') saveDictationDraft(true);
    };
    window.addEventListener('pagehide', onPageHide);
    document.addEventListener('visibilitychange', onVisibility);
    return () => {
      clearInterval(id);
      window.removeEventListener('pagehide', onPageHide);
      document.removeEventListener('visibilitychange', onVisibility);
    };
  }, [open, notepad, reviewing, saveDictationDraft]);

  // Clear stale upload-rejection alerts as soon as the upload blocker clears.
  useEffect(() => {
    const prev = prevSendBlockedReasonRef.current;
    prevSendBlockedReasonRef.current = sendBlockedReason;
    if (prev && !sendBlockedReason && sendRejectionFromUploadRef.current) {
      setSendRejection(null);
      sendRejectionFromUploadRef.current = false;
      onClearSendWarning?.();
    }
  }, [sendBlockedReason, onClearSendWarning]);

  const handleSend = useCallback(async () => {
    cancelMicGesturePrime();
    if (isVoiceSendPendingForCurrentOpen()) return;
    if (notepadRef.current) {
      void openReview();
      return;
    }
    const sendOpenSeq = openSeqRef.current;
    const sendToken = ++voiceSendSeqRef.current;
    voiceSendOwnerRef.current = { token: sendToken, openSeq: sendOpenSeq };
    pendingResumeAfterStopRef.current = false;
    voicePolishTokenRef.current++;
    setSendRejection(null);
    sendRejectionFromUploadRef.current = false;
    try {
      clearRestartTimer();
      if (listeningRef.current || startingTokenRef.current !== null || restartTimerRef.current !== null || pendingFlushRef.current !== null) {
        const committed = await commitAndStop(true);
        if (!openRef.current || openSeqRef.current !== sendOpenSeq) return;
        if (!committed) {
          // A non-fatal stop-drain error or token race must not drop valid text already in the textarea.
          if (!(taRef.current?.value ?? '').trim()) return;
          const committedLen = voiceLenRef.current;
          if (committedLen > 0) {
            insertPosRef.current += committedLen;
            voiceLenRef.current = 0;
            syncStreamMirror(insertPosRef.current, 0);
          }
          setListeningState(false);
        }
      }
      if (!openRef.current || openSeqRef.current !== sendOpenSeq) return;
      const transcript = (taRef.current?.value ?? '').trim();
      if (!transcript) return;
      const outcome = onSend(transcript);
      if (outcome === 'accepted') {
        polishRequestCacheRef.current = null;
        lastAppliedPolishValueRef.current = null;
        setSendRejection(null);
        sendRejectionFromUploadRef.current = false;
        if (draftActiveRef.current) settleDraft();
        clearDictationDraft();
        onClose();
        return;
      }
      if (outcome === 'pending') {
        // Keep the crash-safe draft until confirmation succeeds, and hide the overlay
        // so confirmation dialogs rendered underneath are immediately reachable.
        saveDictationDraft(true);
        if (onPendingClose) onPendingClose(transcript);
        else onClose();
        return;
      }
      const blockedReason = sendBlockedReasonRef.current?.trim() || null;
      const syncReason = getLastSendWarning?.()?.trim() || null;
      const resolvedReason = syncReason
        || sendWarningRef.current?.trim()
        || blockedReason
        || t('voice.send_failed_generic');
      sendRejectionFromUploadRef.current = Boolean(blockedReason && resolvedReason === blockedReason);
      setSendRejection(resolvedReason);
      saveDictationDraft(true);
    } finally {
      if (voiceSendOwnerRef.current?.token === sendToken) {
        voiceSendOwnerRef.current = null;
      }
    }
  }, [
    onSend,
    getLastSendWarning,
    onClose,
    onPendingClose,
    openReview,
    commitAndStop,
    clearRestartTimer,
    settleDraft,
    clearDictationDraft,
    saveDictationDraft,
    syncStreamMirror,
    setListeningState,
    cancelMicGesturePrime,
    isVoiceSendPendingForCurrentOpen,
    t,
  ]);

  const endMicPress = useCallback((pointerId: number, cancelled = false) => {
    if (micPointerRef.current !== pointerId) return;
    micPointerRef.current = null;
    micStartRef.current = null;
    if (holdTimerRef.current) clearTimeout(holdTimerRef.current);
    holdTimerRef.current = null;
    if (heldRef.current) {
      cancelMicGesturePrime();
      primeSeqRef.current++;
      heldRef.current = false;
      suppressMicClickRef.current = true;
      lastMicTapRef.current = null;
      const polishTokenBeforeStop = voicePolishTokenRef.current;
      const openSeqBeforeStop = openSeqRef.current;
      const stopSessionToken = sessionTokenRef.current;
      void commitAndStop(true).then((committed) => {
        if (committed && sessionErrorTokenRef.current !== stopSessionToken) {
          scheduleBackgroundPolishIfIdle(polishTokenBeforeStop, openSeqBeforeStop);
        }
      });
    } else if (cancelled) {
      cancelMicGesturePrime();
      suppressMicClickRef.current = true;
      lastMicTapRef.current = null;
    } else if (micGesturePrimedRef.current && !listeningRef.current) {
      // Preserve the pointerDown gesture prime across the short pointerUp -> click
      // boundary so short-tap reactivation adopts the live session instead of aborting
      // and restarting it 1ms later. Cancel after a short grace window if click never arrives.
      clearPrimeCleanupTimer();
      const primeTokenForTimer = activePrimeTokenRef.current;
      primeCleanupTimerRef.current = setTimeout(() => {
        primeCleanupTimerRef.current = null;
        cancelMicGesturePrime(primeTokenForTimer ?? undefined);
      }, MIC_PRIME_CLICK_WAIT_MS);
    } else {
      cancelMicGesturePrime();
    }
  }, [cancelMicGesturePrime, clearPrimeCleanupTimer, commitAndStop, scheduleBackgroundPolishIfIdle]);

  useEffect(() => {
    if (!open) return;
    const onWindowPointerEnd = (ev: PointerEvent) => {
      if (typeof ev.pointerId === 'number' && micPointerRef.current === ev.pointerId) {
        endMicPress(ev.pointerId, ev.type === 'pointercancel');
      }
    };
    window.addEventListener('pointerup', onWindowPointerEnd);
    window.addEventListener('pointercancel', onWindowPointerEnd);
    return () => {
      window.removeEventListener('pointerup', onWindowPointerEnd);
      window.removeEventListener('pointercancel', onWindowPointerEnd);
    };
  }, [open, endMicPress]);

  const handleReviewSend = useCallback(async () => {
    const current = reviewRef.current;
    if (!current || sendingNotepad) return;
    const transcript = current.transcript.trim();
    if (!transcript) return;
    saveDraft();
    setNotepadSendFailed(false);
    if (!onSendNotepad) {
      const text = buildNotepadInlineMessage(current.instruction, t('voice.notepad_transcript_label'), transcript);
      if (onSend(text) === 'accepted') {
        settleDraft();
        onClose();
      }
      return;
    }
    setSendingNotepad(true);
    let outcome: VoiceNotepadSendOutcome;
    try {
      outcome = await onSendNotepad({
        instruction: current.instruction,
        transcript,
        onAccepted: settleDraft,
      });
    } catch {
      outcome = 'rejected';
    }
    if (!openRef.current) return;
    setSendingNotepad(false);
    if (outcome === 'accepted') onClose();
    else if (outcome === 'rejected') setNotepadSendFailed(true);
  }, [onClose, onSend, onSendNotepad, saveDraft, sendingNotepad, settleDraft, t]);

  const handleReviewDiscard = useCallback(() => {
    settleDraft();
    notepadRef.current = false;
    onClose();
  }, [onClose, settleDraft]);

  /** Back from review to recording, keeping every edit made there. */
  const handleReviewContinue = useCallback(() => {
    const current = reviewRef.current;
    if (!current) return;
    draftInstructionRef.current = current.instruction;
    const ta = taRef.current;
    if (ta) {
      ta.value = current.transcript;
      setHasText(!!current.transcript.trim());
    }
    setReview(null);
    notepadRef.current = true;
    setNotepad(true);
    shortSegmentsRef.current = 0;
    restartPausedRef.current = false;
    void startSession(ta?.value.length ?? 0);
  }, [setReview, startSession]);

  /** Adopt the unfinished notepad into this opening of the overlay. */
  const adoptRecoverableDraft = useCallback((draft: VoiceNotepadDraft): string => {
    setRecoverableDraft(null);
    beginDraft(draft);
    // Whatever the overlay sends clears the composer, so the composer text it
    // opened with stays on screen above the recovered transcript -- the same
    // place a fresh notepad keeps it -- unless the draft already starts with it.
    const composerText = initialTextRef.current.trim();
    const text = composerText && !draft.text.startsWith(composerText)
      ? `${composerText}\n${draft.text}`
      : draft.text;
    const ta = taRef.current;
    if (ta) ta.value = text;
    setHasText(!!text.trim());
    insertPosRef.current = text.length;
    voiceLenRef.current = 0;
    syncStreamMirror(text.length, 0);
    notepadRef.current = true;
    setNotepad(true);
    setNotepadStartedAt(draft.startedAt);
    setNow(Date.now());
    return text;
  }, [beginDraft]);

  const handleResumeDraft = useCallback((draft: VoiceNotepadDraft) => {
    const text = adoptRecoverableDraft(draft);
    shortSegmentsRef.current = 0;
    restartPausedRef.current = false;
    void startSession(text.length);
  }, [adoptRecoverableDraft, startSession]);

  const handleReviewRecoverableDraft = useCallback((draft: VoiceNotepadDraft) => {
    const text = adoptRecoverableDraft(draft);
    setNotepadSendFailed(false);
    setReview({
      instruction: draft.instruction ?? t('voice.notepad_summary_instruction'),
      transcript: text,
    });
  }, [adoptRecoverableDraft, setReview, t]);

  const handleDiscardRecoverableDraft = useCallback((draft: VoiceNotepadDraft) => {
    deleteVoiceNotepadDraft(draft.scope);
    setRecoverableDraft(null);
    // What the user opened the overlay for: ordinary dictation.
    void startSession(taRef.current?.value.length ?? 0);
  }, [startSession]);

  const handleRestoreDictationDraft = useCallback((draft: VoiceDictationDraft) => {
    const scope = dictationScopeRef.current ?? draft.scope;
    const ta = taRef.current;
    const currentText = ta?.value ?? '';
    const result = swapVoiceDictationDraftWithRecovery({
      scope,
      currentText,
      currentBaseText: dictationBaseTextRef.current,
      promotedBaseText: dictationBaseTextRef.current,
      currentSource: 'overlay',
    });
    if (!result.swapped || !result.active) {
      // Persistence failed: leave both slots and current editor text untouched so no draft is lost.
      if (result.recovery) {
        recoverableDictationRef.current = result.recovery;
        setRecoverableDictation(result.recovery);
      }
      return;
    }
    if (ta) ta.value = result.active.text;
    dictationBaseTextRef.current = result.active.baseText ?? '';
    lastSavedDictationRef.current = result.active.text;
    lastDictationSaveAtRef.current = result.active.updatedAt;
    setHasText(!!result.active.text.trim());
    insertPosRef.current = result.active.text.length;
    voiceLenRef.current = 0;
    syncStreamMirror(result.active.text.length, 0);
    recoverableDictationRef.current = result.recovery;
    setRecoverableDictation(result.recovery);
  }, [syncStreamMirror]);

  const handleDiscardDictationDraft = useCallback((draft: VoiceDictationDraft) => {
    const scope = dictationScopeRef.current ?? draft.scope;
    deleteVoiceDictationRecoveryDraft(scope);
    recoverableDictationRef.current = null;
    setRecoverableDictation(null);
  }, []);

  const handleClose = useCallback(() => {
    // Closing is neither sending nor discarding: the notepad stays on this
    // device and is offered again the next time voice input opens here.
    saveDraft();
    if (!notepadRef.current && !reviewRef.current) {
      const unsentText = taRef.current?.value ?? '';
      const baseText = dictationBaseTextRef.current;
      if (unsentText.trim() && unsentText !== baseText) {
        if (onDismissWithDraft) {
          if (onDismissWithDraft(unsentText)) {
            clearDictationDraft();
          } else {
            saveDictationDraft(true);
          }
        } else {
          saveDictationDraft(true);
        }
      } else if (lastSavedDictationRef.current) {
        clearDictationDraft();
      }
    }
    clearRestartTimer();
    if (holdTimerRef.current) {
      clearTimeout(holdTimerRef.current);
      holdTimerRef.current = null;
    }
    heldRef.current = false;
    lastMicTapRef.current = null;
    micPointerRef.current = null;
    micStartRef.current = null;
    cancelMicGesturePrime();
    primeSeqRef.current++;
    voicePolishTokenRef.current++;
    polishRequestCacheRef.current = null;
    lastAppliedPolishValueRef.current = null;
    pendingResumeAfterStopRef.current = false;
    pendingResumeWaiterRef.current = null;
    stopErrorTokenRef.current = null;
    notepadRef.current = false;
    openSeqRef.current++;
    voiceSendOwnerRef.current = null;
    suppressMicClickRef.current = false;
    flushingTokenRef.current = null;
    stoppingTokenRef.current = null;
    pendingFlushRef.current = null;
    voiceRetryPendingRef.current = false;
    sessionTokenRef.current++;
    startingTokenRef.current = null;
    setStarting(false);
    VoiceInput.stopListening();
    setListeningState(false);
    setSendRejection(null);
    sendRejectionFromUploadRef.current = false;
    onClose();
  }, [onClose, onDismissWithDraft, saveDraft, saveDictationDraft, clearDictationDraft, setListeningState, clearRestartTimer, cancelMicGesturePrime]);

  /** User manually edited the textarea — commit voice zone and stop recognition */
  const handleInput = useCallback(() => {
    setHasText(!!(taRef.current?.value?.trim()));
    syncStreamMirror();
    // Ignore programmatic writes from partial callbacks
    if (programmaticWriteRef.current) return;
    setSendRejection(null);
    sendRejectionFromUploadRef.current = false;
    onClearSendWarning?.();
    if (!notepadRef.current && !reviewRef.current) {
      saveDictationDraft(true);
    }
    lastMicTapRef.current = null;
    cancelMicGesturePrime();
    primeSeqRef.current++;
    voicePolishTokenRef.current++;
    lastAppliedPolishValueRef.current = null;
    // User typed/pasted/deleted — commit current voice segment and stop
    if (listeningRef.current || startingTokenRef.current !== null || restartTimerRef.current) {
      pendingResumeAfterStopRef.current = false;
      clearRestartTimer();
      void commitAndStop();
    }
  }, [commitAndStop, clearRestartTimer, syncStreamMirror, cancelMicGesturePrime, onClearSendWarning, saveDictationDraft]);

  useEffect(() => {
    if ((listening || starting) && mirrorRef.current && taRef.current) {
      mirrorRef.current.scrollTop = taRef.current.scrollTop;
    }
  }, [streamMirror, listening, starting]);

  /** Cursor moved outside the active voice zone while listening — restart at new position */
  const handleCursorChange = useCallback(() => {
    // Skip if not listening or if a programmatic write just moved the cursor
    if (!listeningRef.current || programmaticWriteRef.current) return;
    const ta = taRef.current;
    if (!ta) return;
    const cursor = ta.selectionStart;
    const voiceStart = insertPosRef.current;
    const voiceEnd = voiceStart + voiceLenRef.current;
    if (cursor < voiceStart || cursor > voiceEnd) {
      void restartAtCursor(cursor);
    }
  }, [restartAtCursor]);

  if (!open) return null;

  // Portal to <body>: a sub-session window is its own stacking context
  // (`isolation: isolate`), so rendering in place traps the overlay's z-index
  // beneath the app chrome and hides the close button.
  return createPortal((
    <>
    <div class={`voice-overlay-backdrop ${REMOTE_DESKTOP_POINTER_OVERLAY_CLASS}`} aria-hidden="true" />
    <div class={`voice-overlay ${REMOTE_DESKTOP_POINTER_OVERLAY_CLASS}`} role="dialog" aria-modal="true" style={{ height: maxH }}>
      <div class="voice-overlay-grid" />

      <div class="voice-overlay-header">
        <div class="voice-overlay-status">
          <div class={`voice-status-dot${listening ? ' voice-status-dot-active' : ''}${recognizing ? ' voice-status-dot-recognizing' : ''}`} />
          <span role="status" aria-live="polite">
            {starting && !listening ? t('voice.starting') : listening
              ? t(recognizing ? 'voice.recognizing' : 'voice.listening')
              : t('voice.ready')}
          </span>
          {notepad && notepadStartedAt !== null && (
            <span class="voice-notepad-elapsed">{formatElapsed(now - notepadStartedAt)}</span>
          )}
        </div>
        <div class="voice-overlay-actions">
          {showEngineSelect && (
            <select
              class="voice-engine-select"
              value={currentEngineSelectValue}
              onInput={(e) => { void handleEngineChange(e); }}
              onChange={(e) => { void handleEngineChange(e); }}
              aria-label={t('voice.engine_label')}
              title={t('voice.engine_label')}
            >
              {canSwitchEngine ? (
                <>
                  <option value="builtin" selected={currentEngineSelectValue === 'builtin'}>
                    {t('voice.engine_builtin')}
                  </option>
                  <option value="system" selected={currentEngineSelectValue === 'system'}>
                    {t(isIosPlatform ? 'voice.engine_apple' : 'voice.engine_system')}
                  </option>
                </>
              ) : (
                <option value="local" selected={currentEngineSelectValue === 'local'}>
                  {t('voice.engine_local')}
                </option>
              )}
              {remoteProviderOptions.map((provider) => {
                const val = `remote:${provider.deviceId}`;
                return (
                  <option key={provider.deviceId} value={val} selected={currentEngineSelectValue === val}>
                    {formatRemoteEngineOptionLabel(provider)}
                  </option>
                );
              })}
              {activeRemotePrimaryMissing && activeRemotePrimaryId && (
                <option value={`remote:${activeRemotePrimaryId}`} selected>
                  {t('voice.shared_provider_offline_option')}
                </option>
              )}
            </select>
          )}
          {(onOpenHotwordsSettings || hasVoiceHotwordsSettingsHandler()) && (
            <button
              type="button"
              data-testid="voice-overlay-hotwords-btn"
              class="voice-notepad-toggle"
              title={t('settings.voice_hotwords_title')}
              aria-label={t('settings.voice_hotwords_title')}
              onClick={() => {
                cancelMicGesturePrime();
                void VoiceInput.stopListening({ abort: true }).catch(() => {});
                onClose();
                if (onOpenHotwordsSettings) {
                  onOpenHotwordsSettings();
                } else {
                  openVoiceHotwordsSettings(projectKey ?? null);
                }
              }}
            >
              {t('settings.voice_hotwords_title')}
            </button>
          )}
          <button
            type="button"
            class={`voice-notepad-toggle${notepad ? ' voice-notepad-toggle-active' : ''}`}
            aria-pressed={notepad}
            title={t('voice.notepad_hint')}
            disabled={recoverableDraft !== null && !review}
            onClick={handleNotepadToggle}
          >
            📝 {t('voice.notepad')}
          </button>
        </div>
        <button
          type="button"
          class="voice-overlay-close"
          onClick={handleClose}
          aria-label={t('common.close')}
        >
          ✕
        </button>
      </div>

      {(starting || listening) && activeServiceLabel && (
        <div class="voice-overlay-service-row">
          <span
            class="voice-overlay-service-badge"
            data-testid="voice-overlay-service-badge"
            title={activeServiceLabel}
          >
            {activeServiceLabel}
          </span>
        </div>
      )}

      {voiceError && !review && (
        <div class="voice-overlay-error" role="alert">
          <span class="voice-overlay-error-text">
            {voiceError === 'permission_denied'
              ? t('voice.mic_permission_failed')
              : t('voice.error', { error: voiceError })}
          </span>
          {voiceError === 'permission_denied'
            && Object.prototype.hasOwnProperty.call(VoiceInput, 'canOpenNativeAppSettings')
            && typeof (VoiceInput as { canOpenNativeAppSettings?: () => boolean }).canOpenNativeAppSettings === 'function'
            && (VoiceInput as { canOpenNativeAppSettings: () => boolean }).canOpenNativeAppSettings() && (
            <button
              type="button"
              data-testid="voice-overlay-open-settings-btn"
              class="voice-overlay-retry"
              onClick={() => {
                if (!Object.prototype.hasOwnProperty.call(VoiceInput, 'openNativeAppSettings')) return;
                const fn = (VoiceInput as { openNativeAppSettings?: () => Promise<boolean> }).openNativeAppSettings;
                if (typeof fn === 'function') void fn();
              }}
            >
              {t('voice.open_privacy_settings')}
            </button>
          )}
          <button
            type="button"
            class="voice-overlay-retry"
            onClick={() => { void handleRetry(); }}
          >
            {t('voice.retry')}
          </button>
        </div>
      )}

      {!voiceError && !review && remoteVoiceState.fallbackNotice && (() => {
        const reason = formatRemoteVoiceFallbackReason(remoteVoiceState.fallbackNotice);
        return (
          <div
            class="voice-overlay-error"
            data-testid="voice-remote-fallback-notice"
            role="status"
            style={{ background: 'rgba(245, 158, 11, 0.12)', borderColor: 'rgba(245, 158, 11, 0.25)', color: 'var(--light-warn, #fcd34d)' }}
          >
            <span class="voice-overlay-error-text">
              {t('voice.remote_fallback_notice')}
              {reason && (
                <>
                  {' '}
                  <code class="voice-remote-fallback-reason" data-testid="voice-remote-fallback-reason">{reason}</code>
                </>
              )}
            </span>
          </div>
        );
      })()}

      {recoverableDraft && !review && (
        <div class="voice-notepad-recovery" role="status">
          <span class="voice-notepad-recovery-text">
            {t('voice.notepad_draft_found', {
              time: new Date(recoverableDraft.updatedAt).toLocaleString(),
              count: recoverableDraft.text.length,
            })}
          </span>
          <div class="voice-notepad-recovery-actions">
            <button type="button" class="voice-notepad-resume" onClick={() => handleResumeDraft(recoverableDraft)}>
              {t('voice.notepad_resume')}
            </button>
            <button type="button" class="voice-notepad-review-draft" onClick={() => handleReviewRecoverableDraft(recoverableDraft)}>
              {t('voice.notepad_send')}
            </button>
            <ConfirmButton
              className="voice-notepad-discard-draft"
              confirmClassName="voice-notepad-discard-draft"
              label={t('voice.notepad_discard')}
              confirmLabel={t('voice.notepad_discard_confirm')}
              resetKey={recoverableDraft.startedAt}
              onConfirm={() => handleDiscardRecoverableDraft(recoverableDraft)}
            />
          </div>
        </div>
      )}

      {!recoverableDraft && recoverableDictation && !review && (
        <div class="voice-notepad-recovery" data-testid="voice-dictation-recovery" role="status">
          <span class="voice-notepad-recovery-text">
            {t('voice.dictation_draft_found', {
              time: new Date(recoverableDictation.updatedAt).toLocaleString(),
              count: recoverableDictation.text.length,
            })}
          </span>
          <div class="voice-notepad-recovery-actions">
            <button
              type="button"
              class="voice-notepad-resume"
              data-testid="voice-dictation-restore-btn"
              onClick={() => handleRestoreDictationDraft(recoverableDictation)}
            >
              {t('voice.notepad_resume')}
            </button>
            <button
              type="button"
              class="voice-notepad-discard-draft"
              data-testid="voice-dictation-discard-btn"
              onClick={() => handleDiscardDictationDraft(recoverableDictation)}
            >
              {t('voice.notepad_discard')}
            </button>
          </div>
        </div>
      )}

      {review && (
        <div class="voice-notepad-review">
          <div class="voice-notepad-review-title">{t('voice.notepad_review_title')}</div>
          {sessionLabel && (
            <div class="voice-notepad-review-target">
              {t('voice.notepad_review_target', { session: sessionLabel })}
            </div>
          )}
          <label class="voice-notepad-review-label">
            {t('voice.notepad_review_instruction')}
            <textarea
              class="voice-notepad-review-instruction"
              spellcheck={false}
              value={review.instruction}
              onInput={(event) => setReview({
                ...review,
                instruction: (event.currentTarget as HTMLTextAreaElement).value,
              })}
            />
          </label>
          <label class="voice-notepad-review-label">
            {t('voice.notepad_review_transcript')}
            <textarea
              class="voice-notepad-review-transcript"
              spellcheck={false}
              value={review.transcript}
              onInput={(event) => setReview({
                ...review,
                transcript: (event.currentTarget as HTMLTextAreaElement).value,
              })}
            />
          </label>
          {notepadSendFailed && (
            <div class="voice-notepad-review-error" role="alert">{t('voice.notepad_send_failed')}</div>
          )}
          <div class="voice-notepad-review-actions">
            <button type="button" class="voice-notepad-continue" onClick={handleReviewContinue} disabled={sendingNotepad}>
              {t('voice.notepad_continue')}
            </button>
            <ConfirmButton
              className="voice-notepad-discard"
              confirmClassName="voice-notepad-discard"
              label={t('voice.notepad_discard')}
              confirmLabel={t('voice.notepad_discard_confirm')}
              disabled={sendingNotepad}
              resetKey={review.transcript}
              onConfirm={handleReviewDiscard}
            />
            <button
              type="button"
              class="voice-overlay-send voice-notepad-review-send"
              onClick={() => { void handleReviewSend(); }}
              disabled={sendingNotepad || !review.transcript.trim()}
            >
              <span>{sendingNotepad ? t('voice.notepad_sending') : t('voice.notepad_send')}</span>
            </button>
          </div>
        </div>
      )}

      <div class={`voice-overlay-editor-wrap${listening || recognizing ? ' voice-editor-marquee' : ''}`} style={review ? { display: 'none' } : undefined}>
        {(listening || starting) && !review && (
          <div
            ref={mirrorRef}
            class="voice-overlay-stream-mirror"
            aria-hidden="true"
          >
            {streamMirror.before}
            <VoiceStreamingRobot active={recognizing || listening} />
            {streamMirror.after}
          </div>
        )}
        <textarea
          ref={taRef}
          class={`voice-overlay-text${listening || starting ? ' voice-overlay-text-streaming' : ''}`}
          placeholder={t('voice.speak_now')}
          spellcheck={false}
          readOnly={listening || starting}
          inputMode={listening || starting ? 'none' : undefined}
          onInput={handleInput}
          onScroll={() => {
            if (mirrorRef.current && taRef.current) {
              mirrorRef.current.scrollTop = taRef.current.scrollTop;
            }
          }}
          onSelect={handleCursorChange}
          onClick={handleCursorChange}
          onTouchEnd={handleCursorChange}
          onKeyUp={handleCursorChange}
        />
      </div>

      {!review && (() => {
        const activeSendAlert = sendRejection ?? (sendWarning && sendWarning.trim() ? sendWarning : null);
        const activeBlockedHint = !activeSendAlert && sendBlockedReason && sendBlockedReason.trim()
          ? sendBlockedReason
          : null;
        if (activeSendAlert) {
          return (
            <div
              class="voice-overlay-send-banner voice-overlay-send-alert"
              data-testid="voice-overlay-send-alert"
              role="alert"
            >
              <span class="voice-overlay-send-banner-text">{activeSendAlert}</span>
              <button
                type="button"
                class="voice-overlay-send-banner-dismiss"
                aria-label={t('common.close')}
                onClick={() => {
                  setSendRejection(null);
                  sendRejectionFromUploadRef.current = false;
                  onClearSendWarning?.();
                }}
              >
                ×
              </button>
            </div>
          );
        }
        if (activeBlockedHint) {
          return (
            <div
              class="voice-overlay-send-banner voice-overlay-send-hint"
              data-testid="voice-overlay-send-hint"
              role="status"
            >
              <span class="voice-overlay-send-banner-text">{activeBlockedHint}</span>
            </div>
          );
        }
        return null;
      })()}

      <div class="voice-overlay-controls" style={review ? { display: 'none' } : undefined}>
        <VoiceWaveform ref={waveformRef} listening={listening} liveAudio={liveAudio} />

        <button
          class={`voice-overlay-mic${listening ? ' voice-overlay-mic-active' : ''}`}
          style={{ touchAction: 'none' }}
          aria-label={t('voice.voice_input')}
          onPointerDown={(event) => {
            if (event.button !== 0 || micPointerRef.current !== null || notepadRef.current || isVoiceSendPendingForCurrentOpen()) return;
            clearPrimeCleanupTimer();
            if (micGesturePrimedRef.current) {
              cancelMicGesturePrime();
            }
            micPointerRef.current = event.pointerId;
            micStartRef.current = { x: event.clientX, y: event.clientY };
            suppressMicClickRef.current = false;
            event.currentTarget.setPointerCapture?.(event.pointerId);
            if (!listeningRef.current
              && pendingFlushRef.current === null
              && stoppingTokenRef.current === null
              && Object.prototype.hasOwnProperty.call(VoiceInput, 'markVoicePressTimestamp')) {
              (VoiceInput as { markVoicePressTimestamp?: () => void }).markVoicePressTimestamp?.();
            }
            if (!listeningRef.current
              && pendingFlushRef.current === null
              && stoppingTokenRef.current === null
              && Object.prototype.hasOwnProperty.call(VoiceInput, 'primeVoiceGesture')
              && (
                Object.prototype.hasOwnProperty.call(VoiceInput, 'needsVoiceOverlayPointerDownGesturePrime')
                  ? (VoiceInput as { needsVoiceOverlayPointerDownGesturePrime: () => boolean }).needsVoiceOverlayPointerDownGesturePrime()
                  : (
                    Object.prototype.hasOwnProperty.call(VoiceInput, 'needsPointerDownGesturePrime')
                    && VoiceInput.needsPointerDownGesturePrime()
                  )
              )) {
              const primed = VoiceInput.primeVoiceGesture({
                deferAudioPause: true,
                projectKey: projectKey ?? null,
              });
              micGesturePrimedRef.current = primed;
              activePrimeTokenRef.current = primed ? ++primeSeqRef.current : null;
            }
            holdTimerRef.current = setTimeout(() => {
              holdTimerRef.current = null;
              heldRef.current = true;
              triggerHaptic('medium', 20);
              if (!listeningRef.current) void handleToggle();
            }, VOICE_HOLD_MS);
          }}
          onPointerMove={(event) => {
            if (micPointerRef.current !== event.pointerId || !holdTimerRef.current || !micStartRef.current) return;
            if (Math.hypot(event.clientX - micStartRef.current.x, event.clientY - micStartRef.current.y) > VOICE_HOLD_MOVE_SLOP_PX) {
              endMicPress(event.pointerId, true);
            }
          }}
          onPointerUp={(event) => endMicPress(event.pointerId)}
          onPointerCancel={(event) => endMicPress(event.pointerId, true)}
          // Implicit capture release is not pointer cancellation (notably on WebKit).
          onLostPointerCapture={(event) => endMicPress(event.pointerId)}
          onClick={(event) => {
            clearPrimeCleanupTimer();
            if (micPointerRef.current !== null) {
              micPointerRef.current = null;
              micStartRef.current = null;
              if (holdTimerRef.current) {
                clearTimeout(holdTimerRef.current);
                holdTimerRef.current = null;
              }
            }
            if (suppressMicClickRef.current) {
              suppressMicClickRef.current = false;
              cancelMicGesturePrime();
              return;
            }
            if (isVoiceSendPendingForCurrentOpen()) {
              lastMicTapRef.current = null;
              cancelMicGesturePrime();
              return;
            }
            const now = Date.now();
            const prior = lastMicTapRef.current;
            const wasActiveOrStoppingTap = Boolean(
              listeningRef.current
              || startingTokenRef.current !== null
              || restartTimerRef.current !== null
              || pendingFlushRef.current !== null,
            );
            const hasSendableText = Boolean((taRef.current?.value ?? '').trim());
            if (event.detail > 0 && prior !== null && now - prior <= VOICE_DOUBLE_TAP_MS && hasSendableText) {
              lastMicTapRef.current = null;
              cancelMicGesturePrime();
              void handleSend(); // Uses the existing final-drain + accepted-send guard.
            } else {
              lastMicTapRef.current = wasActiveOrStoppingTap && event.detail > 0 ? now : null;
              void handleToggle();
            }
          }}
        >
          <svg viewBox="0 0 24 24" width="20" height="20" fill="none" stroke="currentColor" stroke-width="2">
            {listening ? (
              <rect x="6" y="6" width="12" height="12" rx="2" fill="currentColor" stroke="none" />
            ) : (
              <>
                <path d="M12 1a3 3 0 0 0-3 3v8a3 3 0 0 0 6 0V4a3 3 0 0 0-3-3z" />
                <path d="M19 10v2a7 7 0 0 1-14 0v-2" />
                <line x1="12" y1="19" x2="12" y2="23" />
                <line x1="8" y1="23" x2="16" y2="23" />
              </>
            )}
          </svg>
        </button>

        <button
          class="voice-overlay-send"
          onClick={handleSend}
          disabled={!hasText}
        >
          <svg viewBox="0 0 24 24" width="16" height="16" fill="none" stroke="currentColor" stroke-width="2">
            <line x1="22" y1="2" x2="11" y2="13" />
            <polygon points="22 2 15 22 11 13 2 9 22 2" />
          </svg>
          <span>{notepad ? t('voice.notepad_send') : t('voice.send')}</span>
        </button>
      </div>
    </div>
    </>
  ), document.body);
}
