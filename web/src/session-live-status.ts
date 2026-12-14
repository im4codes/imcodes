import {
  SESSION_CONTROL_TIMELINE_REASON_USER_CANCEL,
  SESSION_CONTROL_TIMELINE_REASON_USER_COMPACT,
} from '@shared/session-control-commands.js';
import {
  selectSessionHasLiveQueue,
  type TransportQueueReducerState,
} from '../../shared/transport-queue-reducer.js';
import {
  canReplaceActivityGeneration,
  isAuthoritativeCleanIdlePayload,
  isCancelIdlePayload,
  isOlderActivityGeneration,
  isWorkingSessionState,
  sameActivityGeneration,
  type ActivityGenerationLike,
} from '../../shared/session-activity-types.js';
import { CAPACITY_RETRY_ACTIVITY_DETAIL_PREFIX } from '../../shared/capacity-retry.js';

export type SessionLiveStatusMode =
  | 'idle'
  | 'running'
  | 'thinking'
  | 'tool'
  | 'waiting'
  | 'stopping'
  | 'cancelled'
  | 'error'
  | 'result';

export interface SessionLiveStatusInput {
  sessionState?: string | null;
  sessionStateReason?: string | null;
  sessionStateError?: string | null;
  activeThinking?: boolean;
  activeToolCall?: boolean;
  activeTransportTurn?: boolean;
  /** Current browser has an unresolved optimistic user send. */
  pendingUserSend?: boolean;
  statusText?: string | null;
  transportActivityDetail?: string | null;
  sessionError?: string | null;
  stopRequested?: boolean;
  isAgentless?: boolean;
  transportQueueState?: TransportQueueReducerState | null;
}

export interface SessionLiveStatus {
  mode: SessionLiveStatusMode | null;
  visualMode: SessionLiveStatusMode | null;
  busy: boolean;
  sweep: boolean;
  controlFeedback: 'stop_requested' | 'compact_requested' | 'cancelled' | null;
  errorDetail: string | null;
  activityDetail: string | null;
  resultLike: boolean;
}

export function isRunningSessionState(sessionState: string | null | undefined): boolean {
  return isWorkingSessionState(sessionState);
}

/**
 * A cancel/append acknowledgement can race the provider's final idle event.
 * Treat this daemon response as an authoritative idle observation so a stale
 * browser-local running flag cannot hold the transport queue forever.
 */
export function isActiveTurnFinishedError(value: unknown): boolean {
  return typeof value === 'string' && /^the active turn already finished$/i.test(value.trim());
}

export function isStoppingSessionState(sessionState: string | null | undefined): boolean {
  return sessionState === 'stopping';
}

function normalizeDetail(value: string | null | undefined): string | null {
  const text = value?.trim();
  if (!text) return null;
  return text;
}

function isResultStatusText(statusText: string | null | undefined): boolean {
  return /^(?:supervised|auto):/i.test(statusText ?? '');
}

export interface AuthoritativeTimelineSignalInput {
  sessionState?: string | null;
  authoritativeIdleAt?: number | null;
  timelineLastEventTs?: number | null;
  activeThinkingTs?: number | null;
  activeToolCall?: boolean;
  activeTimelineTurn?: boolean;
  statusText?: string | null;
}

export interface ResolvedTimelineSignals {
  staleByAuthoritativeIdle: boolean;
  activeThinkingTs: number | null;
  activeToolCall: boolean;
  activeTimelineTurn: boolean;
  statusText: string | null;
}

export interface ResolveTimelineBackedSessionStateInput {
  timelineState?: string | null;
  sessionState?: string | null;
  activeThinking?: boolean;
  activeToolCall?: boolean;
  activeTransportTurn?: boolean;
  timelineStateTs?: number | null;
  timelineLastEventTs?: number | null;
  now?: number;
  authoritativeIdleAt?: number | null;
}

const NON_RUNNING_AUTHORITATIVE_STATES = new Set(['idle', 'stopped', 'stopping', 'error']);

export function isTimelineStaleAgainstAuthoritativeIdle(
  sessionState: string | null | undefined,
  authoritativeIdleAt: number | null | undefined,
  timelineLastEventTs: number | null | undefined,
): boolean {
  return Boolean(
    sessionState
    && NON_RUNNING_AUTHORITATIVE_STATES.has(sessionState)
    && authoritativeIdleAt != null
    && timelineLastEventTs != null
    && timelineLastEventTs <= authoritativeIdleAt,
  );
}

export function resolveAuthoritativeTimelineSignals(
  input: AuthoritativeTimelineSignalInput,
): ResolvedTimelineSignals {
  const rawStatusText = normalizeDetail(input.statusText);
  const stale = isTimelineStaleAgainstAuthoritativeIdle(
    input.sessionState,
    input.authoritativeIdleAt,
    input.timelineLastEventTs,
  );
  if (stale) {
    return {
      staleByAuthoritativeIdle: true,
      activeThinkingTs: null,
      activeToolCall: false,
      activeTimelineTurn: false,
      statusText: isResultStatusText(rawStatusText) ? rawStatusText : null,
    };
  }
  return {
    staleByAuthoritativeIdle: false,
    activeThinkingTs: input.activeThinkingTs ?? null,
    activeToolCall: input.activeToolCall === true,
    activeTimelineTurn: input.activeTimelineTurn === true,
    statusText: input.statusText ?? null,
  };
}

/**
 * Timeline state is a low-latency hint, but the session store is the daemon's
 * authoritative snapshot. If the frontend misses a later `session.state: idle`
 * event, a stale earlier `running` in the timeline must not pin the footer/input
 * as "working" forever. Let timeline running win only while it still has active
 * evidence (streaming/thinking/open tool/active transport turn) newer than the
 * latest authoritative idle proof. Fresh but inactive tail events such as final
 * assistant.text or usage.update must not revive an old running state over an
 * authoritative idle snapshot.
 */
export interface InboundTimelineStateInput {
  payload: Record<string, unknown> | null | undefined;
  eventTs?: number | null;
  currentState?: string | null;
  currentAuthoritativeIdleAt?: number | undefined;
  currentActivityGeneration?: ActivityGenerationLike;
  now?: number;
}

export interface InboundTimelineStateResult {
  state: string;
  authoritativeIdleAt?: number;
  hasAuthoritativeIdleAtPatch: boolean;
  authoritativeIdleProof: boolean;
}

/**
 * Normalize a live `timeline.event` `session.state` payload identically for
 * main and sub-sessions. Preserves running when non-zero active work counts
 * accompany `'idle'`, ignores older activity generations, and promotes
 * `authoritativeIdleAt` ONLY for authoritative clean/cancel idle proofs (never
 * for weak legacy `{ state: 'idle' }` payloads).
 */
export function resolveTimelineSessionStatePatch(
  input: InboundTimelineStateInput,
): InboundTimelineStateResult | null {
  const payload = input.payload;
  const incomingGeneration = payload?.activityGeneration as ActivityGenerationLike;
  if (isOlderActivityGeneration(incomingGeneration, input.currentActivityGeneration)) {
    return null;
  }
  const rawState = String(payload?.state ?? '');
  const blockingWorkCount = Number(payload?.blockingWorkCount ?? 0);
  const activeWorkCount = Number(payload?.activeWorkCount ?? 0);
  const activeToolCount = Number(payload?.activeToolCount ?? 0);
  if (rawState === 'idle' && (blockingWorkCount > 0 || activeWorkCount > 0 || activeToolCount > 0)) {
    return {
      state: 'running',
      authoritativeIdleAt: undefined,
      hasAuthoritativeIdleAtPatch: true,
      authoritativeIdleProof: false,
    };
  }
  if (rawState === 'idle') {
    const generationOk = input.currentActivityGeneration === undefined
      ? true
      : (sameActivityGeneration(incomingGeneration, input.currentActivityGeneration)
        || canReplaceActivityGeneration(incomingGeneration, input.currentActivityGeneration));
    const authoritativeIdleProof = isCancelIdlePayload(payload)
      || (isAuthoritativeCleanIdlePayload(payload) && generationOk);
    if (authoritativeIdleProof) {
      const validTs = typeof input.eventTs === 'number' && Number.isFinite(input.eventTs) && input.eventTs > 0
        ? input.eventTs
        : null;
      const nextTs = validTs !== null
        ? Math.max(validTs, input.currentAuthoritativeIdleAt ?? 0)
        : (input.currentAuthoritativeIdleAt ?? (input.now ?? Date.now()));
      return {
        state: 'idle',
        authoritativeIdleAt: nextTs,
        hasAuthoritativeIdleAtPatch: true,
        authoritativeIdleProof: true,
      };
    }
    return {
      state: 'idle',
      authoritativeIdleAt: input.currentState === 'idle' ? input.currentAuthoritativeIdleAt : undefined,
      hasAuthoritativeIdleAtPatch: true,
      authoritativeIdleProof: false,
    };
  }
  if (rawState === 'running') {
    return {
      state: 'running',
      authoritativeIdleAt: undefined,
      hasAuthoritativeIdleAtPatch: true,
      authoritativeIdleProof: false,
    };
  }
  return {
    state: rawState,
    hasAuthoritativeIdleAtPatch: false,
    authoritativeIdleProof: false,
  };
}

export function resolveTimelineBackedSessionState(input: ResolveTimelineBackedSessionStateInput): string | null {
  const timelineState = input.timelineState ?? null;
  const sessionState = input.sessionState ?? null;
  const staleByAuthoritativeIdle = isTimelineStaleAgainstAuthoritativeIdle(
    sessionState,
    input.authoritativeIdleAt,
    input.timelineLastEventTs,
  );
  if (
    isRunningSessionState(timelineState)
    && sessionState
    && NON_RUNNING_AUTHORITATIVE_STATES.has(sessionState)
    && (staleByAuthoritativeIdle
      || (input.activeThinking !== true
        && input.activeToolCall !== true
        && input.activeTransportTurn !== true))
  ) {
    return sessionState;
  }
  const hasActiveEvidence = !staleByAuthoritativeIdle
    && (input.activeThinking === true
      || input.activeToolCall === true
      || input.activeTransportTurn === true);
  if (
    hasActiveEvidence
    && timelineState
    && !isRunningSessionState(timelineState)
  ) {
    const timelineStateOlderThanTail = input.timelineStateTs != null && input.timelineLastEventTs != null
      ? input.timelineLastEventTs > input.timelineStateTs
      : isRunningSessionState(sessionState);
    if (timelineStateOlderThanTail && (isRunningSessionState(sessionState) || input.timelineStateTs != null)) {
      return isRunningSessionState(sessionState) ? sessionState : 'running';
    }
  }
  return timelineState ?? sessionState ?? null;
}

export function deriveSessionLiveStatus(input: SessionLiveStatusInput): SessionLiveStatus {
  const state = input.sessionState ?? null;
  const reason = input.sessionStateReason ?? null;
  const isAgentless = input.isAgentless === true;
  const activeThinking = input.activeThinking === true;
  const activeToolCall = input.activeToolCall === true;
  const pendingUserSend = input.pendingUserSend === true;
  const hasLiveQueue = input.transportQueueState ? selectSessionHasLiveQueue(input.transportQueueState) : false;
  const activeTransportTurn = input.activeTransportTurn === true;
  const stopRequested = input.stopRequested === true;
  const statusText = normalizeDetail(input.statusText);
  const activityDetail = normalizeDetail(input.transportActivityDetail);
  const isBackgroundMonitorWaiting = !activeToolCall
    && !activeThinking
    && !pendingUserSend
    && Boolean(statusText)
    && (activityDetail === 'background_monitor'
      || (!activityDetail && statusText === 'Running background task'));
  const rawErrorDetail = normalizeDetail(input.sessionStateError)
    ?? (state === 'error' ? normalizeDetail(input.transportActivityDetail) : null)
    ?? normalizeDetail(input.sessionError);
  const errorDetail = rawErrorDetail && !/^error$/i.test(rawErrorDetail) ? rawErrorDetail : null;

  if (isAgentless) {
    return {
      mode: null,
      visualMode: null,
      busy: false,
      sweep: false,
      controlFeedback: null,
      errorDetail: null,
      activityDetail: null,
      resultLike: false,
    };
  }

  const cancelFeedback = reason === SESSION_CONTROL_TIMELINE_REASON_USER_CANCEL;
  const compactFeedback = reason === SESSION_CONTROL_TIMELINE_REASON_USER_COMPACT;
  const stopping = stopRequested || isStoppingSessionState(state) || cancelFeedback;
  // A local optimistic send is real, current dispatch ownership. Surface it
  // immediately instead of leaving the footer asleep until the daemon's live
  // running event completes a network/history round trip. This is deliberately
  // separate from generic thinking/tool tail evidence, which may be stale.
  const running = isRunningSessionState(state) || pendingUserSend;
  const busy = stopping || running || activeThinking || activeToolCall || activeTransportTurn || hasLiveQueue;
  const resultLike = isResultStatusText(statusText);

  let mode: SessionLiveStatusMode;
  let controlFeedback: SessionLiveStatus['controlFeedback'] = null;
  if (state === 'error') {
    mode = 'error';
  } else if (cancelFeedback || stopRequested || isStoppingSessionState(state)) {
    mode = 'stopping';
    controlFeedback = 'stop_requested';
  } else if (compactFeedback) {
    mode = 'running';
    controlFeedback = 'compact_requested';
  } else if (state === 'idle' && errorDetail && /cancel/i.test(errorDetail)) {
    mode = 'cancelled';
    controlFeedback = 'cancelled';
  } else if (activeToolCall) {
    mode = 'tool';
  } else if (activeThinking) {
    mode = 'thinking';
  } else if (activityDetail?.startsWith(CAPACITY_RETRY_ACTIVITY_DETAIL_PREFIX)) {
    mode = 'waiting';
  } else if (isBackgroundMonitorWaiting) {
    mode = 'waiting';
  } else if (running || activeTransportTurn) {
    mode = 'running';
  } else if (statusText) {
    mode = resultLike ? 'result' : 'waiting';
  } else {
    mode = 'idle';
  }

  const sweep = running || stopping;
  const visualMode = sweep
    || mode === 'error'
    || mode === 'cancelled'
    || mode === 'result'
    || mode === 'waiting'
    ? mode
    : 'idle';

  return {
    mode,
    visualMode,
    busy,
    sweep,
    controlFeedback,
    errorDetail,
    activityDetail,
    resultLike,
  };
}
