import { INCOGNITO_TIMELINE_PAYLOAD, isIncognitoSession } from '@shared/session-incognito-types.js';
import { notifyRecentTopicsIfToolEvent } from '../recent-topic-navigation.js';
import {
  doesOriginScopeMatch,
  enqueueReconnectOutboxEntry,
  flushReconnectOutboxForScope,
  getReconnectOutboxEntry,
  getReconnectOutboxSettledOutcome,
  hasEarlierUnsettledOutboxEntry,
  hasReconnectOutboxEntry,
  markReconnectOutboxEntryEverOfflineOrFailed,
  markReconnectOutboxEntryRetryable,
  readOptimisticOriginScope,
  registerBackgroundTerminalErrorHandler,
  registerReconnectOutboxWs,
  resolveWsAccountUserId,
  scheduleCoalescedTargetFlush,
  serializeCanonicalOriginScope,
  setGlobalBackgroundOutcomeHandler,
  settleReconnectOutboxEntry,
  shouldTreatDuplicateAckAsAccepted,
  wakeReconnectOutboxEntriesForScope,
  type ReconnectOutboxWsClient,
  type ReconnectSendScope,
} from '../util/reconnect-send-outbox.js';
import {
  clearPersistedPendingOptimisticForTests,
  deletePendingOptimisticCommand,
  getPendingOptimisticCommand,
  getPendingOptimisticCommandSeq,
  getPersistedPendingSettledOutcome,
  hasPendingOptimisticCommand,
  isTruncatedTimelinePreview,
  recordSettledPendingOptimisticCommand,
  recordSettledPendingOptimisticCommandsBatch,
  resetPendingOptimisticMemoryForTests,
  restoreFullPendingOptimisticEvents,
  savePendingOptimisticCommand,
  type SettledPendingCommandEntry,
} from '../util/pending-optimistic-store.js';
import {
  formatSessionSendErrorMessage,
} from '../util/send-error-classification.js';
import { doesWsMatchTarget } from '../ws-target-guard.js';
import {
  DESKTOP_BACKGROUND_TRIM_HISTORY_TAIL,
  DESKTOP_MAX_STORED_SNAPSHOT_KEYS,
  DESKTOP_MEMORY_WARNING_HISTORY_TAIL,
} from '../desktop-memory-budget.js';
import {
  MCP_EVENT_ANCHOR_TOLERANCE_MS,
  isDeliverableTurnBoundaryEvent,
  isQualifiedDeliverableReplyEvent,
  mergeLoadedTimelineRanges,
  type LoadedTimelineRange,
} from '../deliverable-capsule-matching.js';

const loadedRangesByCacheKey = new Map<string, readonly LoadedTimelineRange[]>();
let nextLoadedRangeAccessSeq = 1;

/**
 * Strip ephemeral disjoint jump-context fragments before writing timeline
 * snapshots to localStorage/sessionStorage so a reloaded page never restores
 * a gap-stitched timeline without its range boundaries.
 */
function filterEventsForSnapshot(cacheKey: string, tail: TimelineEvent[]): TimelineEvent[] {
  const ranges = loadedRangesByCacheKey.get(cacheKey);
  if (!ranges || ranges.length === 0) return tail;
  const openTail = ranges.find((r) => r.endTs === Number.POSITIVE_INFINITY);
  if (!openTail) return [];
  return tail.filter((ev) => ev.ts >= openTail.startTs);
}

/**
 * Keep `loadedRangesByCacheKey` aligned when a live/cached event is ingested
 * after a disjoint historical jump loaded onto an initially empty cache.
 */
function extendLoadedRangesForIngestedEvent(cacheKey: string, eventTs: number): void {
  const ranges = loadedRangesByCacheKey.get(cacheKey);
  if (!ranges || ranges.length === 0 || !Number.isFinite(eventTs)) return;
  if (ranges.some((r) => eventTs >= r.startTs && eventTs <= r.endTs)) return;
  const hasOpenTail = ranges.some((r) => r.endTs === Number.POSITIVE_INFINITY);
  if (!hasOpenTail) {
    const maxFiniteEnd = ranges.reduce((max, r) => Math.max(max, r.endTs), Number.NEGATIVE_INFINITY);
    if (eventTs > maxFiniteEnd) {
      loadedRangesByCacheKey.set(
        cacheKey,
        mergeLoadedTimelineRanges(ranges, { startTs: eventTs, endTs: Number.POSITIVE_INFINITY }),
      );
      return;
    }
  }
  loadedRangesByCacheKey.set(
    cacheKey,
    mergeLoadedTimelineRanges(ranges, {
      startTs: eventTs,
      endTs: eventTs,
      accessSeq: nextLoadedRangeAccessSeq++,
    }),
  );
}

/**
 * Extend tracked contiguous ranges when a real backward history page commits.
 * Never widens across an unreturned gap or a failed/deferred/canceled page.
 */
function recordLoadedContiguousRange(
  cacheKey: string,
  range: LoadedTimelineRange,
  exhaustedOlder: boolean,
): void {
  const existing = loadedRangesByCacheKey.get(cacheKey);
  if (!existing || existing.length === 0) return;
  const next = mergeLoadedTimelineRanges(existing, range);
  if (exhaustedOlder && next.length === 1 && next[0]!.endTs === Number.POSITIVE_INFINITY) {
    loadedRangesByCacheKey.delete(cacheKey);
    return;
  }
  loadedRangesByCacheKey.set(cacheKey, next);
}
import {
  clearIncognitoTimelineRegistry,
  isIncognitoTimelineSession,
  scopeIncognitoTimelineCacheKey,
  setIncognitoTimelineKeyActive,
} from '../incognito-session-registry.js';
import { createTimelineDisplayProjectionCache } from '../timeline/display-projection-cache.js';
import { createSignalWriteBatcher } from '../signal-write-batcher.js';
import { registerTimelineAccountCleanup } from '../timeline-account-cleanup.js';
import { ingestSessionUsageEvent } from '../stores/session-usage-store.js';
import { useSeedSessionUsageFromTimeline } from '../stores/session-usage-history-seed.js';
import {
  TIMELINE_PREFERENCE_DEPENDENT_TYPES,
  isGuaranteedVisibleTimelineEvent as sharedIsGuaranteedVisibleTimelineEvent,
  projectAssistantTextForDisplay,
  isLastValueTimelineEvent,
} from '../../../src/shared/timeline/types.js';
import { DAEMON_MSG } from '@shared/daemon-events.js';
import { TRANSPORT_MSG } from '@shared/transport-events.js';
import { getTimelineSendId, TIMELINE_OPTIMISTIC_EVENT_ID_PREFIX as OPTIMISTIC_EVENT_ID_PREFIX, TIMELINE_SEND_METADATA_FIELDS } from '@shared/timeline-send-identity.js';
import {
  TIMELINE_CURSOR_DIRECTIONS,
  TIMELINE_DETAIL_FIELD_PATHS as SHARED_TIMELINE_DETAIL_FIELD_PATHS,
  TIMELINE_MESSAGES,
  TIMELINE_PROTOCOL_REVISION,
  TIMELINE_HISTORY_CONTENT_FILTERS,
  TIMELINE_TEXT_HISTORY_EVENT_TYPES,
  TIMELINE_RESPONSE_STATUS,
  TIMELINE_STALE_WINDOW_TAIL_PEEK_LIMIT,
  type TimelineCursor,
  type TimelinePayloadMetadata,
} from '@shared/timeline-protocol.js';
import { TIMELINE_HISTORY_MIN_TEXT_FLOOR } from '@shared/timeline-history-limits.js';
import {
  __resetTimelineGapsForTests,
  foldPageIntoGap,
  getTimelineGap,
  setTimelineGap,
  subscribeTimelineGap,
  type TimelineGap,
} from '../timeline/catchup/gap-store.js';
import {
  TIMELINE_DETAIL_ERROR_REASONS,
  TIMELINE_HISTORY_ERROR_REASONS,
  TIMELINE_PAGE_ERROR_REASONS,
  TIMELINE_REQUEST_ERROR_REASONS,
  isRecoverableTimelineRequestErrorReason,
} from '@shared/timeline-history-errors.js';
import i18next from 'i18next';
import {
  COMMAND_ACK_ERROR_DUPLICATE_COMMAND_ID,
  MSG_COMMAND_FAILED,
  MSG_DAEMON_ONLINE,
  MSG_DAEMON_OFFLINE,
  type AckFailureReason,
} from '@shared/ack-protocol.js';
import {
  AGENT_DELEGATION_ERROR_CODES,
  AGENT_DELEGATION_TARGET_FIELD,
} from '@shared/agent-delegation.js';
import {
  createTransportQueueReducerState,
  reduceTransportQueueEvent,
  selectLiveQueueEntries,
  type TransportQueueReducerState,
} from '@shared/transport-queue-reducer.js';
import { isWorkingSessionState, reduceTimelineActivity } from '@shared/session-activity-types.js';
import { getActiveThinkingTs, getTailSessionStateInfo } from '../thinking-utils.js';
import { hasActiveTimelineTurn } from '../timeline-running.js';
import type { QueueEvent, QueueProjectionEntry, QueueSnapshot } from '@shared/transport-queue-types.js';
import {
  TIMELINE_SNAPSHOT_STORAGE_PREFIX,
  pruneOverflowTimelineSnapshots,
  safeLocalStorageRemoveItem,
  safeLocalStorageSetItem,
} from '../local-storage-quota.js';

const { isGuaranteedVisibleTimelineEventCached: isGuaranteedVisibleTimelineEvent } = createTimelineDisplayProjectionCache(
  projectAssistantTextForDisplay, sharedIsGuaranteedVisibleTimelineEvent,
);

/** Map an AckFailureReason to a localized message suitable for failureReason payload. */
function localizedAckFailureReason(reason: AckFailureReason): string {
  const withFallback = (key: string, fallback: string): string => {
    const value = i18next.t(key, fallback);
    return typeof value === 'string' && value.trim() ? value : fallback;
  };
  // Keys live under `chat.sendFailedReason.*` in every locale JSON.
  switch (reason) {
    case 'daemon_offline':
      return withFallback('chat.sendFailedReason.daemonOffline', 'Connection lost');
    case 'ack_timeout':
      return withFallback('chat.sendFailedReason.ackTimeout', 'No response');
    case 'daemon_error':
      return withFallback('chat.sendFailedReason.daemonError', 'Server error');
  }
}

const AGENT_DELEGATION_ERROR_CODE_SET = new Set<string>(Object.values(AGENT_DELEGATION_ERROR_CODES));

function localizedDelegationAckError(error: unknown): string | undefined {
  if (typeof error !== 'string') return undefined;
  const code = error.trim().split(/[:\s]/, 1)[0] ?? '';
  if (!AGENT_DELEGATION_ERROR_CODE_SET.has(code)) return undefined;
  const value = i18next.t(`delegation.error.${code}`, error);
  return typeof value === 'string' && value.trim() ? value : error;
}
/**
 * React hook for timeline event state management.
 * Loads from daemon file store on connect, caches in IndexedDB,
 * listens for real-time WS events, handles reconnection replay.
 */

import { useEffect, useLayoutEffect, useMemo, useRef, useState, useCallback } from 'preact/hooks';
import type { WsClient, TimelineEvent, ServerMessage } from '../ws-client.js';
import { TimelineDB, type DrainCursor } from '../timeline-db.js';
import {
  compactSubscribedTimelineStores,
  enforceTimelineStoreLimit,
  evictTimelineStoreIfIdle,
  getTimelineStore,
  hasTimelineStoreSubscribers,
  pruneIdleTimelineStores,
  setOnTimelineStoreIdle,
  __resetTimelineStoresForTests,
} from '../stores/timeline-store.js';
import { isConstrainedMobileRuntime } from '../native-platform.js';
import {
  getTimelineHistoryMeta,
  isTimelineHistoryCanonicalOrdered,
  markTimelineHistoryReset,
  markTimelineTailUpdate,
} from '../timeline/timeline-history-meta.js';
import {
  TIMELINE_DETAIL_FIELD_PATHS,
  isCanonicalTimelinePairOrder,
  isUserDeletedTimelineEvent,
  mergeTimelineEvents,
  mergeTimelineEventsWithTextPriority,
  preferTimelineEvent,
  type TimelineDetailFieldPath,
} from '../../../src/shared/timeline/merge.js';
import { TIMELINE_HISTORY_CONTENT_TYPES } from '../../../src/shared/timeline/types.js';
import { fetchTimelineHistoryHttp } from '../api.js';
import { normalizeRelayOrigin } from '../multi-relay.js';
import { MESSAGE_PIN_EVENT_TYPES, MESSAGE_PIN_LIMITS } from '@shared/message-pins.js';
import { SESSION_SEND_DELIVERY_MODES } from '@shared/session-send-delivery.js';
import { pageIsIncomplete, runNewestWindowBackfill } from '../timeline/catchup/backfill-pager.js';
import { buildTransportPendingSyncPatch, normalizeTransportPendingEntries } from '../transport-queue.js';

const TRANSPORT_QUEUE_EVENT_TYPES = new Set([
  'transport.queue.snapshot',
  'transport.queue.delivery',
  'transport.queue.receipt',
  'transport.queue.failure',
  'transport.queue.reset',
]);

function isRecord(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === 'object' && !Array.isArray(value);
}

function isTimelineHistoryEvent(value: unknown): value is TimelineEvent {
  if (!isRecord(value) || !isRecord(value.payload)) return false;
  return typeof value.eventId === 'string'
    && typeof value.sessionId === 'string'
    && typeof value.ts === 'number'
    && Number.isFinite(value.ts)
    && typeof value.seq === 'number'
    && typeof value.epoch === 'number'
    && typeof value.type === 'string';
}

function isTransportQueueEvent(value: unknown): value is QueueEvent {
  return isRecord(value) && typeof value.type === 'string' && TRANSPORT_QUEUE_EVENT_TYPES.has(value.type);
}

function extractQueueVersion(value: Record<string, unknown>): number | undefined {
  const version = value.pendingMessageVersion;
  return typeof version === 'number' && Number.isFinite(version) ? version : undefined;
}

function toQueueProjectionEntries(value: unknown, status: QueueProjectionEntry['status']): QueueProjectionEntry[] {
  if (!Array.isArray(value)) return [];
  return value.flatMap((entry, ordinal) => {
    if (!isRecord(entry)) return [];
    const clientMessageId = typeof entry.clientMessageId === 'string' ? entry.clientMessageId : '';
    const text = typeof entry.text === 'string' ? entry.text : '';
    if (!clientMessageId) return [];
    return [{
      clientMessageId,
      text,
      status: typeof entry.status === 'string' ? entry.status as QueueProjectionEntry['status'] : status,
      placement: entry.placement === 'front' ? 'front' : 'normal',
      ordinal: typeof entry.ordinal === 'number' && Number.isFinite(entry.ordinal) ? entry.ordinal : ordinal,
      createdAt: typeof entry.createdAt === 'number' && Number.isFinite(entry.createdAt) ? entry.createdAt : 0,
      updatedAt: typeof entry.updatedAt === 'number' && Number.isFinite(entry.updatedAt) ? entry.updatedAt : 0,
      ...(typeof entry.commandId === 'string' ? { commandId: entry.commandId } : {}),
      ...(typeof entry.activityGeneration === 'string' || typeof entry.activityGeneration === 'number'
        ? { activityGeneration: entry.activityGeneration }
        : {}),
      ...(typeof entry.replacesClientMessageId === 'string' ? { replacesClientMessageId: entry.replacesClientMessageId } : {}),
    } satisfies QueueProjectionEntry];
  });
}

function queueEventFromTimelineEvent(event: TimelineEvent): QueueEvent | null {
  if (TRANSPORT_QUEUE_EVENT_TYPES.has(event.type) && isRecord(event.payload)) {
    return {
      ...event.payload,
      type: event.type,
      sessionName: typeof event.payload.sessionName === 'string' ? event.payload.sessionName : event.sessionId,
    } as QueueEvent;
  }
  if (event.type !== 'session.state' || !isRecord(event.payload)) return null;
  const queueEpoch = typeof event.payload.queueEpoch === 'string' ? event.payload.queueEpoch : '';
  const queueAuthorityId = typeof event.payload.queueAuthorityId === 'string' ? event.payload.queueAuthorityId : '';
  const pendingMessageVersion = extractQueueVersion(event.payload);
  if (!queueEpoch || !queueAuthorityId || pendingMessageVersion === undefined) return null;
  return {
    type: 'transport.queue.snapshot',
    sessionName: event.sessionId,
    queueEpoch,
    queueAuthorityId,
    pendingMessageVersion,
    pendingMessageEntries: toQueueProjectionEntries(event.payload.pendingMessageEntries, 'queued'),
    failedMessageEntries: toQueueProjectionEntries(event.payload.failedMessageEntries, 'failed'),
    source: typeof event.payload.source === 'string' ? event.payload.source : 'timeline-session-state',
    ...(typeof event.payload.resetReason === 'string' ? { resetReason: event.payload.resetReason as QueueSnapshot['resetReason'] } : {}),
    ...(typeof event.payload.dropReason === 'string' ? { dropReason: event.payload.dropReason as QueueSnapshot['dropReason'] } : {}),
    ...(typeof event.payload.activityGeneration === 'string' || typeof event.payload.activityGeneration === 'number'
      ? { activityGeneration: event.payload.activityGeneration }
      : {}),
  };
}

// Singleton DB shared across all useTimeline instances — opened once at module load.
// This avoids per-hook open() latency and ensures the DB is ready before any hook queries it.
const sharedDb = new TimelineDB();
sharedDb.open().catch(() => {});

// Module-level events cache: sessionId → latest events array.
// Updated by every useTimeline instance so that a second instance for the same
// session (e.g. SubSessionWindow opening while SubSessionCard is running) can
// render immediately from in-memory state without waiting for IDB or network.
// Canonical per-session stores prevent duplicate merge/cache work across panes.
const MAX_CACHED_SESSIONS = 24;
const MAX_MOBILE_CACHED_SESSIONS = 6;

function getMaxCachedSessions(): number {
  return isConstrainedMobileRuntime() ? MAX_MOBILE_CACHED_SESSIONS : MAX_CACHED_SESSIONS;
}
const eventsCache = new Map<string, TimelineEvent[]>();
interface VerifiedTimelineCursor {
  epoch: number;
  seq: number;
  maxTs?: number;
}
const verifiedCursorByCacheKey = new Map<string, VerifiedTimelineCursor>();
const unverifiedLiveEventIdsByCacheKey = new Map<string, Set<string>>();
const MAX_UNVERIFIED_LIVE_IDS = 1000;
const LIVE_GAP_CATCHUP_DEBOUNCE_MS = 400;
const LIVE_GAP_CATCHUP_COOLDOWN_MS = 1_500;
const STALE_IDLE_SELF_HEAL_COOLDOWN_MS = 3_000;
interface LiveGapSubscriber {
  owner: symbol;
  isEligible: () => boolean;
  isPreferred: () => boolean;
  runCatchup: (mode: 'latest' | 'newer', cur: VerifiedTimelineCursor | undefined) => void;
}
interface LiveGapCatchupEntry {
  cooldownUntil: number;
  timer: ReturnType<typeof setTimeout> | null;
  pendingMode: 'latest' | 'newer' | null;
  sourceEvent: TimelineEvent | null;
  subscribers: Map<symbol, LiveGapSubscriber>;
}
const liveGapCatchupByCacheKey = new Map<string, LiveGapCatchupEntry>();

type StaleIdleProofLevel = 'weak' | 'proven';
interface StaleIdleSelfHealCandidate {
  signature: string;
  baseSignature: string;
  proofLevel: StaleIdleProofLevel;
  backgroundInFlight: boolean;
  manualInFlight: boolean;
  nextAllowedAt: number;
}
interface StaleIdleSelfHealSubscriber {
  owner: symbol;
  evaluate: () => StaleIdleSelfHealCandidate | null;
  trigger: () => void;
}
interface StaleIdleSelfHealEntry {
  lastAt: number | null;
  lastDispatchedSignature: string | null;
  lastDispatchedProof: StaleIdleProofLevel | null;
  pendingSignature: string | null;
  timer: ReturnType<typeof setTimeout> | null;
  subscribers: Map<symbol, StaleIdleSelfHealSubscriber>;
}
const staleIdleSelfHealByCacheKey = new Map<string, StaleIdleSelfHealEntry>();

function pickEligibleLiveGapSubscriber(entry: LiveGapCatchupEntry): LiveGapSubscriber | null {
  let fallback: LiveGapSubscriber | null = null;
  for (const sub of entry.subscribers.values()) {
    if (!sub.isEligible()) continue;
    if (sub.isPreferred()) return sub;
    if (!fallback) fallback = sub;
  }
  return fallback;
}

function clearLiveGapCatchupEntryTimer(entry: LiveGapCatchupEntry): void {
  if (entry.timer) {
    clearTimeout(entry.timer);
    entry.timer = null;
  }
  entry.pendingMode = null;
  entry.sourceEvent = null;
}

function deleteLiveGapCatchupEntry(cacheKey: string): void {
  const entry = liveGapCatchupByCacheKey.get(cacheKey);
  if (!entry) return;
  clearLiveGapCatchupEntryTimer(entry);
  liveGapCatchupByCacheKey.delete(cacheKey);
}

function unregisterLiveGapSubscriber(cacheKey: string, owner: symbol): void {
  const entry = liveGapCatchupByCacheKey.get(cacheKey);
  if (!entry) return;
  entry.subscribers.delete(owner);
  if (!pickEligibleLiveGapSubscriber(entry)) {
    clearLiveGapCatchupEntryTimer(entry);
  }
}

function clearStaleIdleSelfHealEntryTimer(entry: StaleIdleSelfHealEntry): void {
  if (entry.timer) {
    clearTimeout(entry.timer);
    entry.timer = null;
  }
}

function deleteStaleIdleSelfHealEntry(cacheKey: string): void {
  const entry = staleIdleSelfHealByCacheKey.get(cacheKey);
  if (!entry) return;
  clearStaleIdleSelfHealEntryTimer(entry);
  staleIdleSelfHealByCacheKey.delete(cacheKey);
}

function evaluateStaleIdleSelfHealSubscribers(
  entry: StaleIdleSelfHealEntry,
): { sub: StaleIdleSelfHealSubscriber; cand: StaleIdleSelfHealCandidate } | null {
  for (const sub of entry.subscribers.values()) {
    const cand = sub.evaluate();
    if (cand) return { sub, cand };
  }
  return null;
}

function runOrScheduleStaleIdleSelfHeal(cacheKey: string): void {
  const entry = staleIdleSelfHealByCacheKey.get(cacheKey);
  if (!entry) return;
  const resolved = evaluateStaleIdleSelfHealSubscribers(entry);
  if (!resolved) {
    entry.pendingSignature = null;
    clearStaleIdleSelfHealEntryTimer(entry);
    return;
  }
  const { sub, cand } = resolved;
  const alreadyCovered = entry.lastDispatchedSignature === cand.baseSignature
    && (entry.lastDispatchedProof === 'proven' || cand.proofLevel === 'weak');
  if (alreadyCovered) {
    entry.pendingSignature = null;
    clearStaleIdleSelfHealEntryTimer(entry);
    return;
  }
  entry.pendingSignature = cand.signature;
  if (cand.backgroundInFlight || cand.manualInFlight) {
    return;
  }
  const now = Date.now();
  const cooldownRemaining = entry.lastAt !== null
    ? Math.max(0, entry.lastAt + STALE_IDLE_SELF_HEAL_COOLDOWN_MS - now)
    : 0;
  const backoffRemaining = cand.nextAllowedAt > now ? cand.nextAllowedAt - now : 0;
  const delayMs = Math.max(cooldownRemaining, backoffRemaining);
  if (delayMs > 0) {
    clearStaleIdleSelfHealEntryTimer(entry);
    entry.timer = setTimeout(() => {
      const current = staleIdleSelfHealByCacheKey.get(cacheKey);
      if (!current) return;
      current.timer = null;
      runOrScheduleStaleIdleSelfHeal(cacheKey);
    }, delayMs);
    return;
  }
  clearStaleIdleSelfHealEntryTimer(entry);
  entry.pendingSignature = null;
  entry.lastAt = now;
  entry.lastDispatchedSignature = cand.baseSignature;
  entry.lastDispatchedProof = cand.proofLevel;
  sub.trigger();
}

function unregisterStaleIdleSelfHealSubscriber(cacheKey: string, owner: symbol): void {
  const entry = staleIdleSelfHealByCacheKey.get(cacheKey);
  if (!entry) return;
  entry.subscribers.delete(owner);
  if (!evaluateStaleIdleSelfHealSubscribers(entry)) {
    entry.pendingSignature = null;
    clearStaleIdleSelfHealEntryTimer(entry);
  }
}
type IncognitoCacheEntry = {
  mode: 'incognito' | 'closed-tombstone' | 'normal';
  sessionInstanceId?: string;
  runtimeEpoch?: string;
  closedPrivateInstanceIds: Set<string>;
  closedPrivateRuntimeEpochs: Set<string>;
  privateFallbackEpochs: Set<string>;
};
const incognitoCacheState = new Map<string, IncognitoCacheEntry>();
const cacheListeners = new Map<string, Set<(events: TimelineEvent[]) => void>>();
// Per-cacheKey wall-clock of the last *successful* HTTP backfill (response
// received, not a timeout/null). Two consumers:
//   1. The activation/mount cooldown — coalesces the focus/visibility/tap burst
//      so the same session isn't re-fetched on every tick (timeouts/nulls don't
//      write here, so a failed read never suppresses the next retry).
//   2. The foreground watchdog — treats any fresh response (even a no-gap empty
//      one) as "recently responded, stop re-probing for now". This is NOT a
//      verified-contiguous signal (that is cycle-2 Layer B); it only damps the
//      idle/responding poll rate.
const lastHttpBackfillResponseAt = new Map<string, number>();
const MOUNT_BACKFILL_COOLDOWN_MS = 60_000;
/**
 * Background (non-visible) HTTP backfills share one gate per cacheKey across
 * every hook mount of the session (main pane, sub-session card, window...).
 * On a slow daemon uplink each backfill is a large reply that takes longer
 * than its own timeout to arrive; without this gate every trigger (terminal
 * tail reconcile, optimistic-send catch-up, watchdog) fired another one on
 * top, the replies queued behind each other on the daemon's link, and
 * heartbeats/acks queued behind them -- the link looked stale and messages
 * looked unanswered. Only user-visible refreshes (manual ↻, visible
 * recovery) bypass it.
 */
const BACKGROUND_BACKFILL_FAILURE_BACKOFF_BASE_MS = 5_000;
const BACKGROUND_BACKFILL_FAILURE_BACKOFF_MAX_MS = 60_000;
const backgroundBackfillGateByCacheKey = new Map<string, { inFlight: number; failureStreak: number; nextAllowedAt: number }>();
/** Sessions whose stale-window hole is being filled right now (any window): one filler per session. */
const gapBackfillInFlight = new Map<string, symbol>();
/**
 * A hole page the daemon keeps trimming to its payload budget is refetched (the dropped events lie inside its
 * range), at most this many times at the same stitched top; after that the filler descends past it so one
 * permanently oversized page cannot wedge the whole fill.
 */
const INCOMPLETE_HOLE_PAGE_HOLDS = 2;
const incompleteHoleHoldByCacheKey = new Map<string, { top: number | null; holds: number }>();
/** Delay before a hole's filler is re-fired after a payload-trimmed round (nothing else would restart it). */
const INCOMPLETE_HOLE_RETRY_DELAY_MS = 1_500;
/** A (re)connect is new evidence the link works again: let the next
 *  background catch-up run instead of waiting out a failure backoff. */
function liftBackgroundBackfillBackoff(cacheKey: string | null | undefined): void {
  if (!cacheKey) return;
  const gate = backgroundBackfillGateByCacheKey.get(cacheKey);
  if (!gate) return;
  gate.failureStreak = 0;
  gate.nextAllowedAt = 0;
}
function backgroundBackfillGate(cacheKey: string) {
  let gate = backgroundBackfillGateByCacheKey.get(cacheKey);
  if (!gate) {
    gate = { inFlight: 0, failureStreak: 0, nextAllowedAt: 0 };
    backgroundBackfillGateByCacheKey.set(cacheKey, gate);
  }
  return gate;
}
/** Scenario-based HTTP timeout for catch-up backfills. The keystone weak-network
 *  fix was lifting the 2.5s default (which aborted before a slow daemon could
 *  answer on a weak link). But a flat 10s also wastes the everyday silent path's
 *  failure-detection budget (round-4 audit N2), so the budget now scales with how
 *  user-visible the recovery is. All values stay below the server relay budget
 *  (`server/src/ws/bridge.ts` HTTP_TIMELINE_TIMEOUT_MS = 15s). */
const SILENT_BACKFILL_TIMEOUT_MS = 6_000;     // activation / watchdog background probes
const MOUNT_BACKFILL_TIMEOUT_MS = 8_000;      // first-open bootstrap
const RECOVERY_BACKFILL_TIMEOUT_MS = 10_000;  // visible resume / reconnect recovery
const FORCE_BACKFILL_TIMEOUT_MS = 12_000;     // manual ↻ — user is waiting; cap < 15s
/** Pick the HTTP timeout from the fire reason encoded in the existing opts:
 *  force (manual) > bootstrap (mount) > visible recovery > silent background. */
function resolveBackfillTimeoutMs(opts?: { phase?: 'bootstrap' | 'refresh'; visible?: boolean; force?: boolean }): number {
  if (opts?.force) return FORCE_BACKFILL_TIMEOUT_MS;
  if (opts?.phase === 'bootstrap') return MOUNT_BACKFILL_TIMEOUT_MS;
  if (opts?.visible) return RECOVERY_BACKFILL_TIMEOUT_MS;
  return SILENT_BACKFILL_TIMEOUT_MS;
}

function isTerminalTailIdleReconcileCandidate(event: TimelineEvent): boolean {
  if (event.type === 'tool.result') return true;
  return event.type === 'assistant.text' && event.payload?.streaming !== true;
}

/** Foreground staleness watchdog. A session the user is looking at can silently
 *  miss a CONTENT `timeline.event` while the pipe still looks alive (no error,
 *  no reconnect, no focus tick) — the "前台停留弱网不自动同步" complaint. When no
 *  content event AND no HTTP response has landed within WATCHDOG_STALE_MS, the
 *  watchdog fires one silent catch-up. NOTE: `lastHttpBackfillResponseAt` only
 *  means "an HTTP backfill returned (non-null)", NOT "the timeline is verified
 *  caught up" — a verified/contiguous cursor is cycle-2 Layer B, not yet here. */
const WATCHDOG_INTERVAL_MS = 30_000;
const WATCHDOG_STALE_MS = 45_000;
/** When the watchdog keeps finding the session stale (link down / persistent
 *  failure so `lastHttpBackfillResponseAt` never advances), space successive
 *  probes out exponentially instead of firing every WATCHDOG_INTERVAL_MS. */
const WATCHDOG_BACKOFF_BASE_MS = 30_000;
const WATCHDOG_BACKOFF_MAX_MS = 120_000;
const WATCHDOG_JITTER_MS = 8_000;
/** Per-cacheKey watchdog scheduling state. `nextAllowedAt` gates BOTH the
 *  exponential backoff AND dedup across multiple hook mounts of the same session
 *  (they share the cacheKey entry, so only one probe fires per window — round-4
 *  audit R1/A3). Reset when the session goes fresh again. */
const watchdogStateByCacheKey = new Map<string, { nextAllowedAt: number; streak: number }>();
const RESUME_RESET_COOLDOWN_AFTER_MS = 60_000;
/**
 * Cooldown for "user signaled they want fresh data" refreshes (activation
 * event, false→true active flip). Without it, opening or switching to a
 * session can fire 2-3 backfills back-to-back: mount-time bootstrap +
 * isActiveSession transition + a stray activation event from the same
 * focus/visibility tick. Each fires a real HTTP roundtrip even when the WS
 * timeline has no gap to fill, so the user sees the chat scroll-to-bottom
 * jolt three times in succession.
 *
 * 15 s is short enough that a stale daemon never lingers past one human
 * reaction-time worth of "wait and try again", but long enough to coalesce
 * the burst that typically arrives in <500 ms when a session is clicked.
 *
 * `requestActiveTimelineRefresh({ resetCooldowns: true })` (called on
 * confirmed app-resume from background) explicitly clears
 * `lastHttpBackfillResponseAt`, so a real foreground transition still bypasses
 * this gate.
 */
const ACTIVE_REFRESH_COOLDOWN_MS = 15_000;
const RECONNECT_REFRESH_COOLDOWN_MS = 15_000;
// On activation (app foreground / session focus) re-read LOCAL history when the
// on-screen timeline is shorter than this — NOT only when the pane is fully
// empty (that path is the blankSelfHealRef effect). Covers reopens that restored
// a truncated / half-loaded timeline where the HTTP backfill is gated,
// cooled-down, or a no-op. A local IDB re-read is cheap and an idempotent merge.
const ACTIVE_LOCAL_RELOAD_MAX_EVENTS = 10;
const FORWARD_HISTORY_TIMEOUT_MS = 8_000;
const TIMELINE_HISTORY_CONTENT_TYPE_SET = new Set<string>(TIMELINE_HISTORY_CONTENT_TYPES);
const HTTP_BACKFILL_MODES = ['tail', 'manualLatestWindow'] as const;
type HttpBackfillMode = typeof HTTP_BACKFILL_MODES[number];
type HttpBackfillOpts = {
  cooldownMs?: number;
  phase?: 'bootstrap' | 'refresh';
  visible?: boolean;
  force?: boolean;
  mode?: HttpBackfillMode;
  _retryAttempt?: number;
  /** Resume a chained round from a prior round's `resumeBeforeTs`. */
  _resumeBeforeTs?: number;
  /** Chained-round counter (bounds automatic cap_hit continuation). */
  _roundsChained?: number;
};

function createHttpBackfillCountState(): Record<HttpBackfillMode, number> {
  return { tail: 0, manualLatestWindow: 0 };
}

function createHttpBackfillTimerState(): Record<HttpBackfillMode, ReturnType<typeof setTimeout> | null> {
  return { tail: null, manualLatestWindow: null };
}

function createHttpBackfillDueAtState(): Record<HttpBackfillMode, number> {
  return { tail: 0, manualLatestWindow: 0 };
}

function totalHttpBackfillInFlight(counts: Record<HttpBackfillMode, number>): number {
  return counts.tail + counts.manualLatestWindow;
}

function resetBackfillCooldowns(): void {
  lastHttpBackfillResponseAt.clear();
  // A genuine resume should let the watchdog probe immediately again.
  watchdogStateByCacheKey.clear();
  // ...and lift any background failure backoff, but keep in-flight counts:
  // those requests are still running and must still gate duplicates.
  for (const gate of backgroundBackfillGateByCacheKey.values()) {
    gate.failureStreak = 0;
    gate.nextAllowedAt = 0;
  }
}

/** Diagnostic logging for the backfill chain. Off by default; flip
 *  `window.__deck_debug_backfill = true` from devtools to trace why an
 *  expected backfill didn't fire on activation/reconnect/session-switch.
 *  Output is intentionally compact so a Safari/iOS console can scrub it. */
function backfillDebug(msg: string, data?: Record<string, unknown>): void {
  if (typeof window === 'undefined') return;
  if (!(window as unknown as { __deck_debug_backfill?: boolean }).__deck_debug_backfill) return;
  // eslint-disable-next-line no-console
  console.debug(`[backfill] ${msg}`, data ?? '');
}

/**
 * Custom DOM event fired when an ALREADY-MOUNTED timeline hook should force
 * an immediate HTTP backfill. Triggers:
 *
 *   1. Visibility returning from hidden (any duration). Typical case: user
 *      opens the app from a push notification and lands on a session that
 *      was already active — no re-mount happens so the mount path's
 *      backfill never fires.
 *   2. `deck:navigate` navigation from a push notification payload: the
 *      target session may already be active, in which case `setActiveSession`
 *      no-ops and the hook doesn't re-run its mount effect.
 *   3. Mobile native `App.appStateChange` resume (fires `visibilitychange`
 *      via our Capacitor bridge in ws-client.ts).
 *
 * The event is listener-only; hooks subscribe in an effect. We emit it
 * from this module's own visibility handler AND from external callers
 * (push-notifications.ts) so there's a single chokepoint hooks listen to.
 */
export const ACTIVE_TIMELINE_REFRESH_EVENT = 'deck:active-timeline-refresh';

export function dispatchActiveTimelineRefresh(): void {
  if (typeof window === 'undefined') return;
  try { window.dispatchEvent(new CustomEvent(ACTIVE_TIMELINE_REFRESH_EVENT)); } catch { /* ignore */ }
}

export function requestActiveTimelineRefresh(options?: { resetCooldowns?: boolean }): void {
  if (typeof window === 'undefined') return;
  if (options?.resetCooldowns) resetBackfillCooldowns();
  dispatchActiveTimelineRefresh();
  const fireLater = (): void => dispatchActiveTimelineRefresh();
  if (typeof window.requestAnimationFrame === 'function') {
    window.requestAnimationFrame(() => window.requestAnimationFrame(fireLater));
    return;
  }
  window.setTimeout(fireLater, 32);
}

const USER_ACTION_TIMELINE_REFRESH_DELAYS_MS = [600, 1800] as const;

/**
 * User actions (send / stop / cancel) often cause the daemon to persist a
 * timeline event shortly after the command is accepted. If the live WS
 * subscription is half-stale, waiting for a tab focus/switch is the only thing
 * that currently triggers the HTTP catch-up. Fire a small, bounded active
 * refresh burst instead: immediate + two delayed retries. Each delayed retry
 * clears the activation cooldown so an early empty catch-up cannot suppress the
 * later one that lands after the daemon has written the event.
 */
export function requestActiveTimelineRefreshAfterUserAction(): void {
  if (typeof window === 'undefined') return;
  requestActiveTimelineRefresh({ resetCooldowns: true });
  for (const delayMs of USER_ACTION_TIMELINE_REFRESH_DELAYS_MS) {
    window.setTimeout(() => requestActiveTimelineRefresh({ resetCooldowns: true }), delayMs);
  }
}

// On every visibility transition we record when the document went hidden;
// on the return-to-visible side we clear the mount cooldown and emit a
// refresh request so the mounted timeline for the active session can
// immediately pull any missed daemon-side events.
//
// Guard against non-browser environments (vitest node / SSR):
// `document`/`window` may be undefined at import time.
if (typeof document !== 'undefined' && typeof window !== 'undefined') {
  let hiddenAt: number | null = document.visibilityState === 'hidden' ? Date.now() : null;
  const onVisibility = (): void => {
    if (document.visibilityState === 'hidden') {
      hiddenAt = Date.now();
      return;
    }
    // visible: notify the mounted timeline hook for the active session.
    // Only clear cooldowns after a real background interval. Browser tab
    // peeks on desktop can fire hidden→visible repeatedly within seconds;
    // resetting the cooldown every time turns harmless focus churn into an
    // HTTP backfill on each tab switch.
    const hiddenStartedAt = hiddenAt;
    if (hiddenStartedAt !== null) {
      const hiddenMs = Date.now() - hiddenStartedAt;
      if (hiddenMs > RESUME_RESET_COOLDOWN_AFTER_MS) resetBackfillCooldowns();
      dispatchActiveTimelineRefresh();
    }
    hiddenAt = null;
  };
  document.addEventListener('visibilitychange', onVisibility);
  // Treat `pageshow` with a truthy `persisted` flag (bfcache restore) like a
  // fresh app open — the cache entries from before bfcache freezes are
  // stale relative to whatever landed in the meantime.
  window.addEventListener('pageshow', (ev) => {
    if ((ev as PageTransitionEvent).persisted) {
      resetBackfillCooldowns();
      dispatchActiveTimelineRefresh();
    }
  });
}

const MAX_MEMORY_EVENTS = 300;
// Server/daemon history pages are hard-capped at 200 events and 1 MiB. Keep
// newer gap/reveal requests explicit so continuation cursors never fan out an
// unbounded payload even when older callers still pass MAX_MEMORY_EVENTS.
const MAX_FORWARD_PAGE_EVENTS = 200;
const MAX_FORWARD_PAGE_BYTES = 1024 * 1024;
/**
 * A window whose newest cached event is older than this asks for its latest few messages FIRST
 * (a tiny text-only request) before the ordinary newest-window/backfill machinery — so a chat
 * reopened after a long time shows where the conversation is now in about one round trip.
 */
const STALE_WINDOW_PEEK_DEFAULT_MIN_AGE_MS = 60_000;
/** A window that just peeked does not peek again (effect re-runs on dependency churn) for this long. */
const STALE_WINDOW_PEEK_REPEAT_MS = 60_000;
let staleWindowPeekMinAgeMs = STALE_WINDOW_PEEK_DEFAULT_MIN_AGE_MS;
/** Test seam: how old the newest cached event must be before a reopen sends the tail peek (`Infinity` disables it). */
export function __setStaleWindowPeekMinAgeMsForTests(ms: number | null): void {
  staleWindowPeekMinAgeMs = ms ?? STALE_WINDOW_PEEK_DEFAULT_MIN_AGE_MS;
}
/** The peek is a handful of messages; a small budget keeps its reply tiny on a mobile link. */
const STALE_WINDOW_PEEK_BUDGET_BYTES = 256 * 1024;
const MAX_HISTORY_EVENTS = 2000;
const MAX_MOBILE_HISTORY_EVENTS = 400;
const MAX_MOBILE_MEMORY_WARNING_TAIL = 120;

function getMaxHistoryEvents(): number {
  return isConstrainedMobileRuntime() ? MAX_MOBILE_HISTORY_EVENTS : MAX_HISTORY_EVENTS;
}
/**
 * Conversation rows and tool/state rows have separate in-memory budgets.  A
 * generic newest-N merge lets a burst of tool results evict an older
 * assistant message before the text-only history request can fill the gap.
 * Keep the newest text rows in their own bounded tail, then retain the normal
 * detail window independently.  The durable store remains the source of truth
 * for anything outside either tail.
 */
const MAX_TEXT_MEMORY_EVENTS = MAX_MEMORY_EVENTS;
const MAX_PIN_CONTEXT_EVENTS = MESSAGE_PIN_LIMITS.CONTEXT_EVENTS_BEFORE
  + 1
  + MESSAGE_PIN_LIMITS.CONTEXT_EVENTS_AFTER;

/**
 * The initial window stays small, but once the user has paged older history
 * into memory, realtime events must not collapse that expanded window back to
 * 300. Doing so made the visible conversation appear to clear after every new
 * message. Keep the larger bounded history window until the session changes.
 */
function retainedTimelineMergeLimit(...eventSets: readonly TimelineEvent[][]): number {
  const maxHistory = getMaxHistoryEvents();
  if (eventSets.some((events) => events.length > maxHistory)) {
    return maxHistory + MAX_PIN_CONTEXT_EVENTS;
  }
  return eventSets.some((events) => events.length > MAX_MEMORY_EVENTS)
    ? maxHistory
    : MAX_MEMORY_EVENTS;
}
/**
 * Every chat window owns this bounded in-memory budget. There is deliberately
 * no cross-window LRU: a busy peer may fill its own window, but can never make
 * an unrelated visible/minimized chat lose its instant seed.
 */
// Expanded windows retain an independent text tail, but each window still has
// one bounded budget. Text is selected first inside this budget so a dense
// tool burst cannot evict the conversation history.
function getMaxWindowCachedEvents(): number {
  return getMaxHistoryEvents() + MAX_TEXT_MEMORY_EVENTS + MAX_PIN_CONTEXT_EVENTS;
}

function isTimelineTextHistoryEvent(event: TimelineEvent): boolean {
  return (TIMELINE_TEXT_HISTORY_EVENT_TYPES as readonly string[]).includes(event.type);
}

function countUniqueTimelineTextEvents(...groups: ReadonlyArray<readonly TimelineEvent[]>): number {
  const seen = new Set<string>();
  let count = 0;
  for (const group of groups) {
    for (const event of group) {
      if (!isTimelineTextHistoryEvent(event) || seen.has(event.eventId)) continue;
      seen.add(event.eventId);
      count += 1;
    }
  }
  return count;
}

function maxTimelineContentTs(...groups: ReadonlyArray<readonly TimelineEvent[]>): number | undefined {
  let maxTs: number | undefined;
  for (const group of groups) {
    for (const event of group) {
      if (typeof event.ts !== 'number' || !Number.isFinite(event.ts)) continue;
      if (maxTs === undefined || event.ts > maxTs) maxTs = event.ts;
    }
  }
  return maxTs;
}

function mergeTimelineEventsForWindow(
  existingEvents: TimelineEvent[],
  incomingEvents: TimelineEvent[],
  maxDetailEvents = MAX_MEMORY_EVENTS,
): TimelineEvent[] {
  // The initial 300-event window intentionally has a 300-event text tail.
  // Once callers expand the detail window for older pages, text must expand in
  // lockstep; otherwise a realtime event re-runs this helper and truncates a
  // previously loaded 600+ text history back to the initial tail.
  const maxTextEvents = Math.max(MAX_TEXT_MEMORY_EVENTS, maxDetailEvents);
  return mergeTimelineEventsWithTextPriority(
    existingEvents,
    incomingEvents,
    maxDetailEvents,
    maxTextEvents,
    getMaxWindowCachedEvents(),
  );
}

/** Test seam for the class-aware bounded merge; production callers use the hook paths above. */
export function __mergeTimelineEventsForTests(
  existingEvents: TimelineEvent[],
  incomingEvents: TimelineEvent[],
  maxDetailEvents = MAX_MEMORY_EVENTS,
): TimelineEvent[] {
  return mergeTimelineEventsForWindow(existingEvents, incomingEvents, maxDetailEvents);
}
/**
 * How long a cold timeline may report the daemon fetch as still coming while
 * the socket is down.
 *
 * The bootstrap effect re-runs when `wsConnected` flips, so a real reconnect
 * resolves this long before the bound. The bound exists because
 * `requestDaemonHistory` returns early with no deadline when there is no
 * socket — without it a never-reconnecting client would sit on a spinner
 * forever, which is worse than the blank pane this whole change is fixing.
 */
const DAEMON_CONNECT_WAIT_MS = 15_000;

// A first-paint seed (localStorage tail snapshot, WS-replay tail, or a
// partially-persisted IDB read) can be a LOW-COMPLETENESS tail: it shows a few
// recent messages but is not the full history. A tail-anchored HTTP backfill
// then only fetches `(seedTail, newest]` and never pulls the bulk history
// BELOW the seed — the "open the chat and only the latest few lines show;
// force-sync fixes it" symptom. When the seed looks low-completeness we pull
// the full newest window (manualLatestWindow) instead of a tail catch-up.
// Threshold kept small/conservative so a genuinely short-but-complete session
// is NOT misclassified (it would still use the cheap tail path).
const LOW_COMPLETENESS_SEED_THRESHOLD = 5;
function isLowCompletenessSeed(events: readonly TimelineEvent[] | undefined): boolean {
  if (!events || events.length === 0) return true;
  return events.length < LOW_COMPLETENESS_SEED_THRESHOLD;
}
const ECHO_WINDOW_MS = 500;
const TIMELINE_HISTORY_AFTER_TS_OVERLAP_MS = 1;
// Dedup window for user.message from JSONL vs web-UI-sent: JSONL watcher polls every 2s,
// so the same message can arrive twice (once from command-handler, once from JSONL).
// 5s is enough to catch the JSONL delay without hiding legitimate repeated messages.
const USER_MSG_DEDUP_WINDOW_MS = 5_000;
const PROVISIONAL_TRANSPORT_HISTORY_PREFIX = 'transport-history:';
const TIMELINE_SNAPSHOT_WRITE_DELAY_MS = 750;
const TIMELINE_SNAPSHOT_MOBILE_VISIBLE_WRITE_DELAY_MS = 3_000;
const TIMELINE_SNAPSHOT_PASSIVE_WRITE_DELAY_MS = 10_000;
const activeVisiblePresentationCountByCacheKey = new Map<string, number>();

function getTimelineSnapshotPersistDelayMs(cacheKey: string): number {
  const activeVisible = activeVisiblePresentationCountByCacheKey.get(cacheKey) ?? 0;
  if (activeVisible <= 0) {
    return TIMELINE_SNAPSHOT_PASSIVE_WRITE_DELAY_MS;
  }
  return isConstrainedMobileRuntime()
    ? TIMELINE_SNAPSHOT_MOBILE_VISIBLE_WRITE_DELAY_MS
    : TIMELINE_SNAPSHOT_WRITE_DELAY_MS;
}

function reschedulePendingTimelineSnapshotPersist(cacheKey: string): void {
  const timer = pendingTimelineSnapshotTimers.get(cacheKey);
  if (!timer || !pendingTimelineSnapshotTails.has(cacheKey)) return;
  clearTimeout(timer);
  const queuedAt = pendingTimelineSnapshotQueuedAt.get(cacheKey) ?? Date.now();
  const elapsedMs = Math.max(0, Date.now() - queuedAt);
  const remainingMs = Math.max(0, getTimelineSnapshotPersistDelayMs(cacheKey) - elapsedMs);
  pendingTimelineSnapshotTimers.set(cacheKey, setTimeout(() => {
    flushTimelineSnapshotPersist(cacheKey);
  }, remainingMs));
}
// Streaming assistant.text deltas are NOT written to IDB per-tick (too frequent —
// see shouldPersistTimelineEvent). Instead, persist the LATEST streaming text to
// IDB once the stream has been QUIET for this long: each delta resets the timer
// ("一直更新不保存"), and after this idle gap we write once. This makes a turn
// that only ever produced streaming events (no final non-streaming one) durable
// in IDB, so a later page refresh restores it — not only the localStorage mat.
const STREAMING_IDLE_PERSIST_MS = 2000;
const TERMINAL_TAIL_IDLE_RECONCILE_MS = 5000;
// Text and tool-detail events have separate row budgets. Tool traffic is often
// much denser than conversation, so one command with hundreds of calls must not
// push recent user/assistant text out before byte-budget selection even starts.
// IndexedDB remains the full local-history store. This intentionally small
// snapshot is only the highest-priority synchronous first paint while
// IDB/network catch up. Keeping 512 KiB *per session* meant a workspace with a
// few dozen chat windows exhausted Safari's localStorage budget; each new write
// then evicted another window's only synchronous seed and switching back painted
// a blank chat. Each window owns an independent 256 KiB ceiling and, when the
// browser quota is tight, shrinks only its own snapshot instead of evicting a
// peer window's recent chat.
const MAX_PERSISTED_SNAPSHOT_EVENTS_PER_CLASS = 300;
const MAX_PERSISTED_SNAPSHOT_BYTES = 256 * 1024;
const MAX_MOBILE_PERSISTED_SNAPSHOT_BYTES = 64 * 1024;
const PERSISTED_SNAPSHOT_SELF_BUDGETS = [MAX_PERSISTED_SNAPSHOT_BYTES, ...[128, 64, 32, 16, 8].map((kib) => kib * 1024)];
const MOBILE_PERSISTED_SNAPSHOT_SELF_BUDGETS = [MAX_MOBILE_PERSISTED_SNAPSHOT_BYTES, ...[32, 16, 8].map((kib) => kib * 1024)];
const MAX_MOBILE_STORED_SNAPSHOT_KEYS = 24;
const timelineSnapshotTextEncoder = new TextEncoder();
// A local IndexedDB read is an optimization, never a gate in front of the
// authoritative history sources. Safari can leave an IDB request pending after
// a page freeze/version transition without producing success/error/blocked.
// Bound how long an empty pane may call that read "loading"; the late read is
// still merged if it eventually completes.
const LOCAL_HISTORY_READ_DEADLINE_MS = 1_200;
const LOCAL_HISTORY_DAEMON_HEDGE_MS = 100;

/**
 * How much history each session keeps in IndexedDB.
 *
 * Nothing pruned this store before — `pruneOldEvents` existed but was only ever
 * called from tests — so it grew for the life of the install. Older history is
 * NOT lost by trimming it: it lives on the daemon and comes back through
 * `load older` (a WS page request) and the HTTP backfill, so the local copy
 * only has to be big enough to paint instantly and to absorb a reconnect gap.
 *
 * Must stay comfortably above MAX_MEMORY_EVENTS (the size of the page the
 * first paint reads); the assertion below fails the build if that ever stops
 * holding, because a retention under the read page would silently truncate
 * every restore.
 */
const LOCAL_RETAINED_EVENTS_PER_SESSION = 1000;
const LOCAL_MOBILE_RETAINED_EVENTS_PER_SESSION = 400;
const LOCAL_MOBILE_GLOBAL_KEEP_SESSIONS = 20;
const LOCAL_DESKTOP_GLOBAL_KEEP_SESSIONS = 120;
const GLOBAL_SWEEP_START_DELAY_MS = 4_000;
const GLOBAL_SWEEP_CONTINUE_DELAY_MS = 8_000;
const GLOBAL_SWEEP_CHUNK_GAP_MS = 180;
const GLOBAL_SWEEP_MAX_CHUNKS_MOBILE = 160;
const GLOBAL_SWEEP_MAX_CHUNKS_DESKTOP = 40;
const GLOBAL_SWEEP_MAX_PASSES_MOBILE = 10;
const GLOBAL_SWEEP_DELETIONS_PER_CHUNK = 500;
let globalTimelineCleanupPasses = 0;

function getLocalRetainedEventsPerSession(): number {
  return isConstrainedMobileRuntime()
    ? LOCAL_MOBILE_RETAINED_EVENTS_PER_SESSION
    : LOCAL_RETAINED_EVENTS_PER_SESSION;
}

let globalTimelineCleanupStarted = false;
let globalTimelineCleanupDisabledForTests = false;

export function __setGlobalTimelineCleanupDisabledForTests(disabled: boolean): void {
  globalTimelineCleanupDisabledForTests = disabled;
}

/**
 * Amortize the readwrite sweep: one prune per this many persisted events for a
 * session, plus one after each bootstrap restore. Pruning on every write would
 * put a delete transaction in front of live message writes.
 */
const LOCAL_PRUNE_WRITE_INTERVAL = 200;

/**
 * Sweep shape. All three of these exist because the first version blocked the
 * UI: it deleted a never-pruned store in ONE readwrite transaction, per
 * session, right after each first paint. Every timeline shares one IndexedDB
 * connection, so a dozen sessions mounting together queued a dozen huge writes
 * ahead of everyone's reads and chats opened blank, stuck on "local cache".
 */
const LOCAL_PRUNE_DELETIONS_PER_SWEEP = 500;
/** Long enough that the mount burst -- every pane and card -- is fully painted. */
const LOCAL_PRUNE_START_DELAY_MS = 5_000;
/** Yield between chunks so reads interleave instead of queueing behind us. */
const LOCAL_PRUNE_CHUNK_GAP_MS = 750;
/** Bound total work per page session; the rest waits for the next load. */
const LOCAL_PRUNE_MAX_CHUNKS = 40;

const localPruneWriteCounts = new Map<string, number>();
const localPruneDoneThisPageSession = new Set<string>();
/** One sweep at a time across ALL sessions — they share a single connection. */
let localPruneChain: Promise<void> = Promise.resolve();
/**
 * Test-only observers for the scheduled sweep's REAL completion.
 *
 * The multipass regression used to poll the DOM for a fixed 20 seconds. Under
 * V8 coverage / loaded CI, fake-indexeddb can spend longer than that executing
 * 1,000 instrumented cursor callbacks even though the production algorithm is
 * still making progress and eventually refreshes the pane. Observing the
 * lifecycle boundary directly keeps the test causal without changing product
 * timing, raising a timeout, or leaving an old module's sweep running into the
 * next test.
 */
const localPruneCompletionWaiters = new Map<string, Set<() => void>>();

function notifyLocalHistoryPruneComplete(cacheKey: string): void {
  const waiters = localPruneCompletionWaiters.get(cacheKey);
  if (!waiters) return;
  // This is a broadcast lifecycle edge, not a queue: every observer awaiting
  // the same scheduled sweep is released by that sweep's first completion.
  localPruneCompletionWaiters.delete(cacheKey);
  for (const resolve of waiters) resolve();
}

/**
 * Re-read the authoritative window for the mount that is on screen RIGHT NOW.
 *
 * The bootstrap read already happened — that is what returned a window with
 * nothing renderable in it — and nothing re-reads on its own. Without this the
 * drain only helps the NEXT time the session is opened, which for an offline
 * client (or one whose daemon/HTTP backfill returns nothing) means the pane the
 * user is staring at stays blank until they reload.
 */
async function refreshCachedWindowAfterDrain(
  cacheKey: string,
  deletedIds: readonly string[],
  rawSessionId: string | undefined,
): Promise<boolean> {
  if (isCacheKeyIncognito(cacheKey)) return false;
  const refreshed = restoreTimelineSessionOwner(
    await sharedDb.getRecentEvents(cacheKey, { limit: MAX_MEMORY_EVENTS }).catch(() => [] as TimelineEvent[]),
    cacheKey,
    rawSessionId,
  );

  const existing = getCachedEvents(cacheKey) ?? [];
  // Drop exactly the rows the drain deleted — nothing else.
  //
  // `mergeTimelineEvents` is additive: it replaces or appends by eventId and
  // never removes an `existing` row the incoming set omits. Each drained legacy
  // signal has its own eventId, so a plain merge keeps all of them — and they
  // are precisely the rows whose `ts` is NEWER than the buried conversation, so
  // the newest-N trim then evicts the very messages the re-read went to fetch.
  // The pane stayed blank after a successful drain AND a successful re-read.
  //
  // Evicting by "absent from the refreshed window" instead would over-delete:
  // `getRecentEvents` deliberately returns conversation with an EMPTY signal set
  // when the signals sub-read fails, and a live signal can arrive between that
  // read and this merge. Both would silently wipe current state from the UI.
  // The drain's own deletion list has neither failure mode.
  const drained = new Set(deletedIds);
  const survivors = drained.size === 0
    ? existing
    : existing.filter((event) => !drained.has(event.eventId));
  // Evict first, merge second. A read that comes back empty is still a reason
  // to drop the rows we know were deleted — returning early would leave them
  // in the cache indefinitely.
  const merged = refreshed.length > 0
    ? mergeTimelineEventsForWindow(survivors, refreshed, retainedTimelineMergeLimit(survivors, refreshed))
    : survivors;
  if (merged !== existing) setCachedEvents(cacheKey, merged);

  return merged.some((event) => isGuaranteedVisibleTimelineEvent(event));
}

function runLocalHistoryPrune(cacheKey: string, rawSessionId: string | undefined): Promise<void> {
  const run = localPruneChain.then(async () => {
    // Drain first. Retention alone cannot fix a window full of last-value rows:
    // `pruneOldEvents` keeps the newest N by timestamp with no idea what a row
    // IS, so on a session whose newest rows are ~84% signals it happily retains
    // 1000 unrenderable rows and the pane still opens with nothing in it.
    // Draining the legacy signals is what returns the read window to
    // conversation; the size trim below then applies to real history.
    let paneHasRenderableContent = false;
    let before: DrainCursor | undefined;
    for (let chunk = 0; chunk < LOCAL_PRUNE_MAX_CHUNKS; chunk += 1) {
      if (sharedDb.memoryOnly) return;
      const drained = await sharedDb
        .drainLegacySignals(cacheKey, {
          maxDeletions: LOCAL_PRUNE_DELETIONS_PER_SWEEP,
          ...(before !== undefined ? { before } : {}),
        })
        .catch(() => null);
      if (!drained) break;
      // Refresh after EVERY productive pass until the pane has content, not
      // once after the whole loop and not once overall.
      //
      // Once-after-the-loop made an "immediate" repair wait out the full
      // LOCAL_PRUNE_MAX_CHUNKS * LOCAL_PRUNE_CHUNK_GAP_MS (~30s). Once overall
      // was just as wrong in the other direction: a backlog larger than one
      // deletion budget leaves the first refreshed window still full of the
      // NEXT layer of signals, and IndexedDB deletions do not notify anyone, so
      // every later pass freed the window with nobody looking.
      //
      // Stopping as soon as something renderable appears keeps healthy sessions
      // from paying for a window read per chunk.
      if (drained.deleted > 0 && !paneHasRenderableContent) {
        paneHasRenderableContent = await refreshCachedWindowAfterDrain(
          cacheKey,
          drained.deletedIds ?? [],
          rawSessionId,
        );
      }
      if (drained.done) break;
      // Advance strictly downward. Without this a pass whose scan budget is
      // consumed by conversation returns {deleted: 0, done: false} and the next
      // pass re-scans the identical prefix — no progress, for every chunk.
      if (drained.nextBefore === undefined
        || (before !== undefined
          && drained.nextBefore.ts === before.ts
          && drained.nextBefore.eventId === before.eventId)) break;
      before = drained.nextBefore;
      await new Promise<void>((resolve) => { setTimeout(resolve, LOCAL_PRUNE_CHUNK_GAP_MS); });
    }


    for (let chunk = 0; chunk < LOCAL_PRUNE_MAX_CHUNKS; chunk += 1) {
      if (sharedDb.memoryOnly) return;
      const result = await sharedDb
        .pruneOldEvents(cacheKey, getLocalRetainedEventsPerSession(), {
          maxDeletions: LOCAL_PRUNE_DELETIONS_PER_SWEEP,
        })
        .catch(() => null);
      if (!result || result.done) return;
      await new Promise<void>((resolve) => { setTimeout(resolve, LOCAL_PRUNE_CHUNK_GAP_MS); });
    }
  }).catch(() => {});
  localPruneChain = run;
  return run;
}

/**
 * Reclaim bloated `timeline_snapshot:` keys left behind by closed/deleted
 * sessions (clearing duplicate `sessionStorage` copies on constrained mobile
 * runtimes and bounding both storage tiers on desktop).
 */
function pruneExcessTimelineSnapshots(): void {
  const mobile = isConstrainedMobileRuntime();
  const maxKeys = mobile ? MAX_MOBILE_STORED_SNAPSHOT_KEYS : DESKTOP_MAX_STORED_SNAPSHOT_KEYS;
  try {
    const ssKeys: string[] = [];
    for (let i = 0; i < sessionStorage.length; i += 1) {
      const k = sessionStorage.key(i);
      if (k?.startsWith(TIMELINE_SNAPSHOT_STORAGE_PREFIX)) ssKeys.push(k);
    }
    if (mobile) {
      for (const k of ssKeys) sessionStorage.removeItem(k);
    } else if (ssKeys.length > maxKeys) {
      for (const k of ssKeys.slice(0, ssKeys.length - maxKeys)) sessionStorage.removeItem(k);
    }
  } catch { /* ignore */ }
  try {
    const protectedKeys = new Set<string>();
    for (const k of eventsCache.keys()) protectedKeys.add(getTimelineSnapshotStorageKey(k));
    const entries: Array<{ key: string; bytes: number }> = [];
    for (let i = 0; i < localStorage.length; i += 1) {
      const k = localStorage.key(i);
      if (!k?.startsWith(TIMELINE_SNAPSHOT_STORAGE_PREFIX)) continue;
      if (protectedKeys.has(k)) continue;
      const raw = localStorage.getItem(k);
      entries.push({ key: k, bytes: raw ? raw.length : 0 });
    }
    const maxUnprotected = Math.max(4, maxKeys - protectedKeys.size);
    if (entries.length > maxUnprotected) {
      const toRemove = entries.slice(0, entries.length - maxUnprotected);
      for (const entry of toRemove) {
        safeLocalStorageRemoveItem(entry.key);
      }
    }
  } catch { /* ignore */ }
}

/**
 * Background, chunked, low-priority global IndexedDB cleanup across ALL stored
 * sessions (not just the currently open pane).
 * - Protects currently open/subscribed sessions and the top N most recent sessions.
 * - Reclaims stale/excess inactive sessions using key-only deletions (no payload clone).
 * - Drains legacy last-value signals across retained sessions.
 */
function runGlobalTimelineCleanup(): Promise<void> {
  if (globalTimelineCleanupDisabledForTests || sharedDb.memoryOnly) return Promise.resolve();
  pruneExcessTimelineSnapshots();
  const run = localPruneChain.then(async () => {
    if (sharedDb.memoryOnly || globalTimelineCleanupDisabledForTests) return;
    const stored = await sharedDb.listStoredSessions().catch(() => []);
    if (stored.length === 0) return;

    const protectedKeys = new Set<string>();
    for (const k of eventsCache.keys()) protectedKeys.add(k);
    const keepSessionCount = isConstrainedMobileRuntime()
      ? LOCAL_MOBILE_GLOBAL_KEEP_SESSIONS
      : LOCAL_DESKTOP_GLOBAL_KEEP_SESSIONS;
    const keepEventsPerSession = getLocalRetainedEventsPerSession();
    const maxChunks = isConstrainedMobileRuntime()
      ? GLOBAL_SWEEP_MAX_CHUNKS_MOBILE
      : GLOBAL_SWEEP_MAX_CHUNKS_DESKTOP;

    stored.sort((a, b) => {
      const aProt = protectedKeys.has(a.sessionId) || hasTimelineStoreSubscribers(a.sessionId) ? 1 : 0;
      const bProt = protectedKeys.has(b.sessionId) || hasTimelineStoreSubscribers(b.sessionId) ? 1 : 0;
      if (aProt !== bProt) return bProt - aProt;
      return b.newestTs - a.newestTs;
    });

    let chunksUsed = 0;
    let deletedAny = false;
    const yieldChunk = async () => {
      chunksUsed += 1;
      await new Promise<void>((resolve) => {
        const t = setTimeout(resolve, GLOBAL_SWEEP_CHUNK_GAP_MS);
        t.unref?.();
      });
    };

    const isSessionProtected = (sid: string): boolean => (
      eventsCache.has(sid) || hasTimelineStoreSubscribers(sid)
    );

    // Pass 1: Evict stale/overflow inactive sessions beyond global cap (keys only, zero payload clone).
    // Re-check active protection before EVERY chunk AND inside the single readwrite tx so
    // a session opened mid-sweep immediately halts full eviction and keeps recent rows/signals.
    for (let i = keepSessionCount; i < stored.length && chunksUsed < maxChunks; i += 1) {
      if (sharedDb.memoryOnly) return;
      const { sessionId } = stored[i]!;
      if (isSessionProtected(sessionId)) continue;
      for (let step = 0; step < 30 && chunksUsed < maxChunks; step += 1) {
        if (sharedDb.memoryOnly || isSessionProtected(sessionId)) break;
        const res = await sharedDb
          .pruneOldEvents(sessionId, 0, {
            maxDeletions: GLOBAL_SWEEP_DELETIONS_PER_CHUNK,
            shouldAbort: () => isSessionProtected(sessionId),
          })
          .catch(() => null);
        if (!res || isSessionProtected(sessionId)) break;
        if (res.deleted > 0) {
          deletedAny = true;
          await yieldChunk();
        }
        if (isSessionProtected(sessionId)) break;
        if (res.done) {
          await sharedDb
            .clearSessionSignals(sessionId, { shouldAbort: () => isSessionProtected(sessionId) })
            .catch(() => false);
          break;
        }
      }
    }

    // Pass 2: Drain legacy last-value signals & trim excess rows on retained sessions.
    for (let i = 0; i < Math.min(keepSessionCount, stored.length) && chunksUsed < maxChunks; i += 1) {
      if (sharedDb.memoryOnly) return;
      const { sessionId } = stored[i]!;
      if (localPruneDoneThisPageSession.has(sessionId)) continue;
      let before: DrainCursor | undefined;
      for (let step = 0; step < 20 && chunksUsed < maxChunks; step += 1) {
        if (sharedDb.memoryOnly) return;
        const drained = await sharedDb
          .drainLegacySignals(sessionId, {
            maxDeletions: GLOBAL_SWEEP_DELETIONS_PER_CHUNK,
            ...(before !== undefined ? { before } : {}),
          })
          .catch(() => null);
        if (!drained) break;
        if (drained.deleted > 0) {
          deletedAny = true;
          await yieldChunk();
        }
        if (drained.done) break;
        if (drained.nextBefore === undefined
          || (before !== undefined
            && drained.nextBefore.ts === before.ts
            && drained.nextBefore.eventId === before.eventId)) break;
        before = drained.nextBefore;
        if (drained.deleted === 0) await yieldChunk();
      }
      for (let step = 0; step < 10 && chunksUsed < maxChunks; step += 1) {
        if (sharedDb.memoryOnly) return;
        const trimmed = await sharedDb
          .pruneOldEvents(sessionId, keepEventsPerSession, { maxDeletions: GLOBAL_SWEEP_DELETIONS_PER_CHUNK })
          .catch(() => null);
        if (!trimmed) break;
        if (trimmed.deleted > 0) {
          deletedAny = true;
          await yieldChunk();
        }
        if (trimmed.done) break;
      }
    }

    if (
      isConstrainedMobileRuntime()
      && deletedAny
      && chunksUsed >= maxChunks
      && globalTimelineCleanupPasses < GLOBAL_SWEEP_MAX_PASSES_MOBILE
      && !globalTimelineCleanupDisabledForTests
      && !sharedDb.memoryOnly
    ) {
      globalTimelineCleanupPasses += 1;
      const cont = setTimeout(() => {
        void runGlobalTimelineCleanup();
      }, GLOBAL_SWEEP_CONTINUE_DELAY_MS);
      cont.unref?.();
    } else if (isConstrainedMobileRuntime() && !globalTimelineCleanupDisabledForTests && !sharedDb.memoryOnly) {
      void sharedDb.compactIfBloated().catch(() => {});
    }
  }).catch(() => {});
  localPruneChain = run;
  return run;
}

function scheduleGlobalTimelineCleanupOnce(): void {
  if (globalTimelineCleanupStarted || globalTimelineCleanupDisabledForTests || sharedDb.memoryOnly) return;
  globalTimelineCleanupStarted = true;
  const timer = setTimeout(() => {
    void runGlobalTimelineCleanup();
  }, GLOBAL_SWEEP_START_DELAY_MS);
  timer.unref?.();
}

export function __runGlobalTimelineCleanupForTests(): Promise<void> {
  return runGlobalTimelineCleanup();
}

/**
 * Trim a session's stored history to LOCAL_RETAINED_EVENTS_PER_SESSION.
 *
 * `force` runs at most once per session per page session (the post-restore
 * sweep); otherwise the sweep waits until LOCAL_PRUNE_WRITE_INTERVAL events
 * have been persisted for that key.
 *
 * Deliberately a no-op while the shared DB is degraded to memory-only: in that
 * state it cannot report what is actually on disk, so a delete would be issued
 * blind — and this file has already destroyed local history once by deleting
 * against an assumption (see migrateRawToScoped).
 */
function scheduleLocalHistoryPrune(
  cacheKey: string,
  writtenEvents: number,
  force = false,
  immediate = false,
  rawSessionId?: string,
): void {
  if (!cacheKey || sharedDb.memoryOnly) return;
  scheduleGlobalTimelineCleanupOnce();
  if (force) {
    if (localPruneDoneThisPageSession.has(cacheKey)) return;
    localPruneDoneThisPageSession.add(cacheKey);
  } else {
    const pending = (localPruneWriteCounts.get(cacheKey) ?? 0) + writtenEvents;
    if (pending < LOCAL_PRUNE_WRITE_INTERVAL) {
      localPruneWriteCounts.set(cacheKey, pending);
      return;
    }
    localPruneWriteCounts.set(cacheKey, 0);
  }
  // Deliberately delayed and never awaited: reclaiming space must never sit in
  // front of a paint, and there is no deadline on it.
  //
  // `immediate` is the one exception, and it is still deferred by a turn rather
  // than run inline: the pane it is repairing is currently showing nothing, so
  // the work has a deadline the ordinary space-reclaim does not.
  const timer = setTimeout(
    () => {
      void runLocalHistoryPrune(cacheKey, rawSessionId)
        .finally(() => notifyLocalHistoryPruneComplete(cacheKey));
    },
    immediate ? 0 : LOCAL_PRUNE_START_DELAY_MS,
  );
  timer.unref?.();
}

/** Test hook: page-session prune bookkeeping is module state. */
export function __resetLocalHistoryPruneStateForTests(): void {
  localPruneChain = Promise.resolve();
  localPruneWriteCounts.clear();
  localPruneDoneThisPageSession.clear();
  globalTimelineCleanupStarted = false;
  for (const waiters of localPruneCompletionWaiters.values()) {
    for (const resolve of waiters) resolve();
  }
  localPruneCompletionWaiters.clear();
}

/** Await the next real scheduled sweep for this cache key (tests only). */
export function __waitForLocalHistoryPruneForTests(cacheKey: string): Promise<void> {
  return new Promise((resolve) => {
    let waiters = localPruneCompletionWaiters.get(cacheKey);
    if (!waiters) {
      waiters = new Set();
      localPruneCompletionWaiters.set(cacheKey, waiters);
    }
    waiters.add(resolve);
  });
}
// If no confirmation arrives within this window we auto-flip the pending bubble to
// "failed" so the user can retry rather than stare at a perpetual spinner.
//
// Sized to comfortably cover the server's full ack-reliability budget AND the
// client-side auto-retry + HTTP fallback chain so we don't race ahead of
// `command.failed` or interrupt an in-flight retry:
//   - RECONNECT_GRACE_MS (10s) + ACK_TIMEOUT_MS * (RETRY_LIMIT + 1) (8 * 6 = 48s)
//     = 58s worst case before the server first gives up.
//   - Plus client retries (CLIENT_RETRY_DELAYS_MS sum ≈ 6s) + HTTP fallback (~5s).
// Total comfortable budget ~75s. We pick 90s so even worst-case retries
// complete before the optimistic timeout marks the bubble as a generic
// "timeout" failure (which would skip the retry path's specific reason).
const UNACKED_SILENCE_RETRY_MS = 6_000;
const UNACKED_HTTP_FALLBACK_DELAY_MS = 8_000;
const RECONNECT_UNACKED_REPLAY_DELAY_MS = 1_500;

function formatOptimisticFailureReason(reason: AckFailureReason | 'timeout'): string {
  return reason === 'timeout' ? 'timeout' : localizedAckFailureReason(reason);
}

/**
 * Per-attempt backoff for client-side auto-retry of failed sends. The user's
 * stated policy is: "发送失败至少重试 2-3 次后再 HTTP watch 兜底，最终失败"
 * — i.e. don't surface failure on the first server-side `command.failed`,
 * give the network a few more chances, then fall back to the HTTP send
 * endpoint, and only after all of that mark the bubble red.
 *
 * Total WS retry budget = sum of delays = 6s, comfortably less than the
 * server's grace window so the daemon has time to reconnect between attempts.
 */
const CLIENT_RETRY_DELAYS_MS = [800, 2000, 3200] as const;
const CLIENT_RETRY_MAX_ATTEMPTS = CLIENT_RETRY_DELAYS_MS.length; // 3 WS attempts before HTTP fallback
const pendingTimelineSnapshotTails = new Map<string, TimelineEvent[]>();
const pendingTimelineSnapshotTimers = new Map<string, ReturnType<typeof setTimeout>>();
const pendingTimelineSnapshotQueuedAt = new Map<string, number>();
const lastWrittenTimelineSnapshotFingerprints = new Map<string, string>();
let prewarmGeneration = 0;
let timelineCacheEpoch = 0;
const prewarmInFlightByKey = new Map<string, Promise<boolean>>();
const prewarmSettledEmptyKeys = new Set<string>();
const DEFAULT_PREWARM_TARGET_LIMIT = 32;
const MAX_STALE_COMPACTED_OLDER_IDS_PER_KEY = 16;
const STALE_COMPACTED_OLDER_TTL_MS = 60_000;
const staleCompactedOlderRequestIdsByCacheKey = new Map<string, Map<string, number>>();

function pruneStaleCompactedOlderMap(entries: Map<string, number>, now: number): void {
  for (const [id, recordedAt] of entries) {
    if (now - recordedAt > STALE_COMPACTED_OLDER_TTL_MS) {
      entries.delete(id);
    }
  }
}

function markCompactedOlderRequestStale(cacheKey: string | null | undefined, requestId: string): void {
  if (!cacheKey || !requestId) return;
  const now = Date.now();
  let entries = staleCompactedOlderRequestIdsByCacheKey.get(cacheKey);
  if (!entries) {
    entries = new Map();
    staleCompactedOlderRequestIdsByCacheKey.set(cacheKey, entries);
  }
  pruneStaleCompactedOlderMap(entries, now);
  entries.delete(requestId);
  entries.set(requestId, now);
  while (entries.size > MAX_STALE_COMPACTED_OLDER_IDS_PER_KEY) {
    const oldest = entries.keys().next().value;
    if (oldest === undefined) break;
    entries.delete(oldest);
  }
}

function clearCompactedOlderRequestStale(cacheKey: string | null | undefined, requestId: string): void {
  if (!cacheKey || !requestId) return;
  const entries = staleCompactedOlderRequestIdsByCacheKey.get(cacheKey);
  if (!entries) return;
  entries.delete(requestId);
  if (entries.size === 0) staleCompactedOlderRequestIdsByCacheKey.delete(cacheKey);
}

function isCompactedOlderRequestStale(cacheKey: string | null | undefined, requestId: string | undefined): boolean {
  if (!cacheKey || !requestId) return false;
  const entries = staleCompactedOlderRequestIdsByCacheKey.get(cacheKey);
  if (!entries) return false;
  pruneStaleCompactedOlderMap(entries, Date.now());
  if (entries.size === 0) {
    staleCompactedOlderRequestIdsByCacheKey.delete(cacheKey);
    return false;
  }
  return entries.has(requestId);
}

/** Normalize text for echo comparison: strip prompt prefixes, collapse whitespace. */
function normalizeForEcho(text: string): string {
  return text
    .trim()
    .replace(/^[❯>λ›$%#]\s*/, '')
    .replace(/\s+/g, ' ');
}

function clearEvictedCacheKeyState(cacheKey: string): void {
  eventsCache.delete(cacheKey);
  pendingTimelineCacheIngests.delete(cacheKey);
  discardPendingTimelineSnapshotPersist(cacheKey);
  lastWrittenTimelineSnapshotFingerprints.delete(cacheKey);
  verifiedCursorByCacheKey.delete(cacheKey);
  unverifiedLiveEventIdsByCacheKey.delete(cacheKey);
  deleteLiveGapCatchupEntry(cacheKey);
  deleteStaleIdleSelfHealEntry(cacheKey);
  staleCompactedOlderRequestIdsByCacheKey.delete(cacheKey);
  prewarmSettledEmptyKeys.delete(cacheKey);
  evictTimelineStoreIfIdle(cacheKey);
}

function flushAndEvictCacheKeyResources(cacheKey: string): void {
  const bucket = pendingTimelineCacheIngests.get(cacheKey);
  if (bucket) {
    pendingTimelineCacheIngests.delete(cacheKey);
    if (pendingTimelineCacheIngests.size === 0 && pendingTimelineCacheIngestCancel) {
      const cancel = pendingTimelineCacheIngestCancel;
      pendingTimelineCacheIngestCancel = null;
      cancel();
    }
    const incoming = [...bucket.values()].filter((event) => !shouldDropIncomingTimelineEvent(cacheKey, event));
    if (incoming.length > 0) {
      const cached = eventsCache.get(cacheKey);
      const existing = cached !== undefined
        ? cached
        : (isCacheKeyIncognito(cacheKey)
          ? []
          : loadPersistedTimelineSnapshotWithFallback(cacheKey, incoming[0]?.sessionId, false));
      const merged = mergeTimelineEventsForWindow(existing, incoming, retainedTimelineMergeLimit(existing));
      if (merged !== existing && !isCacheKeyIncognito(cacheKey)) {
        const tail = getPersistableTimelineTail(merged);
        if (tail.length > 0) {
          const fingerprint = computeTimelineSnapshotFingerprint(tail);
          if (fingerprint === null || fingerprint !== lastWrittenTimelineSnapshotFingerprints.get(cacheKey)) {
            pendingTimelineSnapshotTails.set(cacheKey, tail);
          }
        }
      }
      persistTimelineEvents(cacheKey, incoming);
      signalWriteBatcher.flush();
    }
  }
  flushTimelineSnapshotPersist(cacheKey);
  clearEvictedCacheKeyState(cacheKey);
}

function enforceEventsCacheLimit(protectedKey?: string): void {
  const maxSessions = getMaxCachedSessions();
  if (eventsCache.size <= maxSessions) return;
  for (const key of eventsCache.keys()) {
    if (eventsCache.size <= maxSessions) break;
    if (key === protectedKey || hasTimelineStoreSubscribers(key)) continue;
    flushAndEvictCacheKeyResources(key);
  }
}

setOnTimelineStoreIdle(() => {
  enforceEventsCacheLimit();
});

function setEventsCacheEntry(cacheKey: string, events: TimelineEvent[]): void {
  eventsCache.delete(cacheKey);
  eventsCache.set(cacheKey, events);
  enforceEventsCacheLimit(cacheKey);
}

export function pruneIdleTimelineCaches(activeKeys?: ReadonlySet<string>): string[] {
  const candidateKeys = new Set<string>([
    ...eventsCache.keys(),
    ...lastWrittenTimelineSnapshotFingerprints.keys(),
    ...pendingTimelineSnapshotTails.keys(),
    ...pendingTimelineSnapshotTimers.keys(),
    ...pendingTimelineCacheIngests.keys(),
    ...verifiedCursorByCacheKey.keys(),
    ...unverifiedLiveEventIdsByCacheKey.keys(),
    ...staleCompactedOlderRequestIdsByCacheKey.keys(),
  ]);
  const evicted: string[] = [];
  for (const key of candidateKeys) {
    if (activeKeys?.has(key) || hasTimelineStoreSubscribers(key)) continue;
    flushAndEvictCacheKeyResources(key);
    evicted.push(key);
  }
  pruneIdleTimelineStores(activeKeys);
  return evicted;
}

function getCachedEvents(cacheKey: string): TimelineEvent[] | undefined {
  const cached = eventsCache.get(cacheKey);
  if (cached !== undefined) {
    eventsCache.delete(cacheKey);
    eventsCache.set(cacheKey, cached);
  }
  return cached;
}

function boundCachedEvents(events: TimelineEvent[]): TimelineEvent[] {
  const maxWindow = getMaxWindowCachedEvents();
  return events.length > maxWindow
    ? events.slice(events.length - maxWindow)
    : events;
}

/** Update the per-session memory/snapshot cache without notifying sibling hook
 * subscribers. Streaming deltas use this path so each mounted pane renders its
 * own local frame while companion panes/tabs are not fanned out on every tick. */
function setCachedEventsLocal(cacheKey: string, events: TimelineEvent[]): void {
  const wasCanonical = isTimelineHistoryCanonicalOrdered(events);
  events = markPrivateTimelineEvents(cacheKey, events);
  const bounded = boundCachedEvents(events);
  if (bounded.length > 0) prewarmSettledEmptyKeys.delete(cacheKey);
  if (bounded !== events || !getTimelineHistoryMeta(bounded)) markTimelineHistoryReset(bounded, wasCanonical);
  setEventsCacheEntry(cacheKey, bounded);
  scheduleTimelineSnapshotPersist(cacheKey, bounded);
}

function setCachedEvents(
  cacheKey: string,
  events: TimelineEvent[],
  opts?: { persistSnapshot?: boolean },
): void {
  const wasCanonical = isTimelineHistoryCanonicalOrdered(events);
  events = markPrivateTimelineEvents(cacheKey, events);
  const bounded = boundCachedEvents(events);
  if (bounded.length > 0) prewarmSettledEmptyKeys.delete(cacheKey);
  if (bounded !== events || !getTimelineHistoryMeta(bounded)) markTimelineHistoryReset(bounded, wasCanonical);
  getTimelineStore(cacheKey).replace(bounded, undefined, undefined, getMaxWindowCachedEvents());
  setEventsCacheEntry(cacheKey, bounded);
  if (opts?.persistSnapshot !== false) {
    scheduleTimelineSnapshotPersist(cacheKey, bounded);
  }
}

function scheduleBrowserFrame(callback: () => void): () => void {
  if (typeof window !== 'undefined' && typeof window.requestAnimationFrame === 'function') {
    const id = window.requestAnimationFrame(() => callback());
    return () => window.cancelAnimationFrame(id);
  }
  const id = setTimeout(callback, 16);
  return () => clearTimeout(id);
}

/**
 * Timeline deltas are background work. Prefer the browser idle queue so input
 * and paint get a turn before a burst of streaming assistant updates. The
 * timeout keeps a quiet-but-busy page from starving the stream indefinitely;
 * test environments without requestIdleCallback use the existing frame
 * scheduler.
 */
function scheduleTimelineIdle(callback: () => void): () => void {
  if (typeof window !== 'undefined' && typeof window.requestIdleCallback === 'function') {
    const id = window.requestIdleCallback(() => callback(), { timeout: 50 });
    return () => window.cancelIdleCallback?.(id);
  }
  return scheduleBrowserFrame(callback);
}

/**
 * A passive presentation (a summary-mode hidden pane, a collapsed card) shows
 * nothing anyone is watching, yet each flush of its coalesced live events is a
 * setState and a render of its whole subtree. With ~20 such presentations the
 * 50 ms idle budget alone was ~20 renders/s each. Flush them slowly instead;
 * the pending map coalesces by eventId, so the newest value of every signal
 * still lands, and becoming visible/active flushes at once.
 */
export const PASSIVE_TIMELINE_FLUSH_MS = 500;

/**
 * A presentation is passive only when NOTHING about it is on screen: summary
 * subscription, not the focus/recovery owner, and not visible. A card in the
 * sub-session bar counts as visible once its preview is hydrated (or its window
 * is open / it is focused) -- while it is on screen it follows the live stream
 * at the normal idle-frame cadence like any other on-screen view. Only what is
 * off screen (hidden panes, un-hydrated previews) may trail by
 * PASSIVE_TIMELINE_FLUSH_MS.
 */
export function isPassiveTimelinePresentation(
  subscriptionMode: 'full' | 'summary',
  isActiveSession: boolean,
  isVisible: boolean,
): boolean {
  return subscriptionMode === 'summary' && !isActiveSession && !isVisible;
}

/** Spread passive flushes so dozens of presentations do not all wake in the same task. */
export const PASSIVE_TIMELINE_JITTER_MS = 250;

function schedulePassiveTimelineFlush(callback: () => void): () => void {
  const id = setTimeout(callback, PASSIVE_TIMELINE_FLUSH_MS + Math.random() * PASSIVE_TIMELINE_JITTER_MS);
  return () => clearTimeout(id);
}

function subscribeCache(cacheKey: string, listener: (events: TimelineEvent[]) => void): () => void {
  const store = getTimelineStore(cacheKey);
  const wrapped = () => listener(store.getSnapshot().events);
  return store.subscribe(wrapped);
}

export function scopeRelayServerId(
  serverId: string | null | undefined,
  externalRelayOrigin?: string | null,
): string | null | undefined {
  const raw = typeof externalRelayOrigin === 'string' ? externalRelayOrigin.trim() : '';
  if (!raw) return serverId;
  const normalized = normalizeRelayOrigin(raw);
  if (!normalized) {
    return serverId ? `relay-invalid:${raw}\0${serverId}` : `relay-invalid:${raw}`;
  }
  return serverId ? `relay:${normalized}\0${serverId}` : `relay:${normalized}`;
}

export function scopeCacheKey(serverId: string | null | undefined, sessionId: string): string {
  return scopeIncognitoTimelineCacheKey(serverId, sessionId);
}

function filterOptimisticForScope(
  events: TimelineEvent[],
  scope: ReconnectSendScope,
  ws?: ReconnectOutboxWsClient | null,
): TimelineEvent[] {
  let filtered: TimelineEvent[] | null = null;
  for (let i = 0; i < events.length; i += 1) {
    const ev = events[i]!;
    if (!isLocalOptimisticUserMessage(ev)) {
      if (filtered) filtered.push(ev);
      continue;
    }
    const origin = readOptimisticOriginScope(ev.payload);
    if (origin && !doesOriginScopeMatch(origin, scope, ws)) {
      if (!filtered) filtered = events.slice(0, i);
      continue;
    }
    if (filtered) filtered.push(ev);
  }
  return filtered ?? events;
}

function applyPendingOptimisticRestore(
  cacheKey: string | null | undefined,
  events: TimelineEvent[],
  scope: ReconnectSendScope,
  ws?: ReconnectOutboxWsClient | null,
): TimelineEvent[] {
  const restoredFull = restoreFullPendingOptimisticEvents(cacheKey, events, scope, ws);
  return filterOptimisticForScope(restoredFull, scope, ws);
}

// Persistent module-level background outcome writer: NEVER torn down when a
// single useTimeline hook unmounts, so background ACKs, echoes, and terminal
// errors always update the originating session's cached timeline rows cleanly.
setGlobalBackgroundOutcomeHandler((event) => {
  const bgCacheKey = scopeCacheKey(
    scopeRelayServerId(event.serverId ?? null, event.relay),
    event.sessionName,
  );
  const eventScope: ReconnectSendScope = {
    externalRelayOrigin: event.relay,
    accountUserId: event.account,
    serverId: event.serverId,
    sessionName: event.sessionName,
  };
  const settledOutcome = event.kind === 'echo'
    ? 'echo'
    : event.kind === 'accepted'
      ? 'accepted'
      : { terminalError: event.error };
  // Durably record settlement BEFORE any in-memory cache check so a cold
  // reload after pruneIdleTimelineCaches() NEVER re-sends a confirmed command.
  recordSettledPendingOptimisticCommand(bgCacheKey, eventScope, event.commandId, settledOutcome, {
    isIncognito: isCacheKeyIncognito(bgCacheKey),
  });
  const cached = getCachedEvents(bgCacheKey);
  if (!cached || cached.length === 0) return;
  const idx = cached.findIndex((e) => (
    e.type === 'user.message'
    && e.eventId.startsWith(OPTIMISTIC_EVENT_ID_PREFIX)
    && e.payload.commandId === event.commandId
    && doesOriginScopeMatch(readOptimisticOriginScope(e.payload), eventScope)
  ));
  if (idx < 0) return;
  if (event.kind === 'echo') {
    const next = cached.filter((_, i) => i !== idx);
    setCachedEvents(bgCacheKey, next);
    return;
  }
  const existing = cached[idx]!;
  const next = [...cached];
  if (event.kind === 'accepted') {
    if (existing.payload.failed === true) return;
    next[idx] = {
      ...existing,
      payload: {
        ...existing.payload,
        pending: false,
        failed: false,
        acked: true,
      },
    };
  } else {
    next[idx] = {
      ...existing,
      payload: {
        ...existing.payload,
        pending: false,
        failed: true,
        failureReason: event.error,
      },
    };
  }
  setCachedEvents(bgCacheKey, next);
});

function getOrCreateIncognitoState(cacheKey: string): IncognitoCacheEntry {
  let state = incognitoCacheState.get(cacheKey);
  if (!state) {
    state = {
      mode: 'normal',
      closedPrivateInstanceIds: new Set<string>(),
      closedPrivateRuntimeEpochs: new Set<string>(),
      privateFallbackEpochs: new Set<string>(),
    };
    incognitoCacheState.set(cacheKey, state);
  }
  return state;
}

function isCacheKeyIncognito(cacheKey: string): boolean {
  const mode = incognitoCacheState.get(cacheKey)?.mode;
  return mode === 'incognito' || mode === 'closed-tombstone';
}

export { isIncognitoTimelineSession };

function eventEpochKey(event: TimelineEvent): string | undefined {
  return event.epoch !== undefined && event.epoch !== null ? String(event.epoch) : undefined;
}

function resetTransientTimelineState(cacheKey: string): void {
  pendingTimelineCacheIngests.delete(cacheKey);
  discardPendingTimelineSnapshotPersist(cacheKey);
  lastWrittenTimelineSnapshotFingerprints.delete(cacheKey);
  eventsCache.delete(cacheKey);
  verifiedCursorByCacheKey.delete(cacheKey);
  unverifiedLiveEventIdsByCacheKey.delete(cacheKey);
  deleteLiveGapCatchupEntry(cacheKey);
  deleteStaleIdleSelfHealEntry(cacheKey);
  staleCompactedOlderRequestIdsByCacheKey.delete(cacheKey);
  getTimelineStore(cacheKey).reset();
}

function isCacheKeyBlockedFromBarePromotion(
  key: string,
  events?: readonly TimelineEvent[],
): boolean {
  if (isCacheKeyIncognito(key)) return true;
  const state = incognitoCacheState.get(key);
  if (state && (state.mode === 'incognito' || state.mode === 'closed-tombstone')) {
    return true;
  }
  if (events && events.some((ev) => (
    isIncognitoSession(ev.payload) || shouldDropIncomingTimelineEvent(key, ev)
  ))) {
    return true;
  }
  return false;
}

const MAX_CLOSED_PRIVATE_INSTANCES = 32;

function addBoundedPrivateId(set: Set<string>, value: string): void {
  if (!value) return;
  if (set.has(value)) set.delete(value);
  set.add(value);
  while (set.size > MAX_CLOSED_PRIVATE_INSTANCES) {
    const oldest = set.values().next().value;
    if (oldest === undefined) break;
    set.delete(oldest);
  }
}

function retireActivePrivateIdentity(state: IncognitoCacheEntry): void {
  if (state.sessionInstanceId) addBoundedPrivateId(state.closedPrivateInstanceIds, state.sessionInstanceId);
  if (state.runtimeEpoch) addBoundedPrivateId(state.closedPrivateRuntimeEpochs, state.runtimeEpoch);
  state.sessionInstanceId = undefined;
  state.runtimeEpoch = undefined;
}

function adoptActivePrivateIdentity(state: IncognitoCacheEntry, event: TimelineEvent): void {
  if (!state.sessionInstanceId && event.sessionInstanceId) {
    state.sessionInstanceId = event.sessionInstanceId;
  }
  if (!state.runtimeEpoch && event.runtimeEpoch) {
    state.runtimeEpoch = event.runtimeEpoch;
  }
  // Only fall back to daemon event.epoch when neither session/event carries
  // per-instance identity, so normal reuse on the same daemon is never blocked.
  if (!state.sessionInstanceId && !state.runtimeEpoch && !event.sessionInstanceId && !event.runtimeEpoch) {
    const ep = eventEpochKey(event);
    if (ep) addBoundedPrivateId(state.privateFallbackEpochs, ep);
  }
}

function retireClosedPrivateEventIdentity(state: IncognitoCacheEntry, event: TimelineEvent): void {
  if (event.sessionInstanceId) addBoundedPrivateId(state.closedPrivateInstanceIds, event.sessionInstanceId);
  if (event.runtimeEpoch) addBoundedPrivateId(state.closedPrivateRuntimeEpochs, event.runtimeEpoch);
  if (!state.sessionInstanceId && !state.runtimeEpoch && !event.sessionInstanceId && !event.runtimeEpoch) {
    const ep = eventEpochKey(event);
    if (ep) addBoundedPrivateId(state.privateFallbackEpochs, ep);
  }
}

function hasMatchingClosedPrivateMeta(
  state: IncognitoCacheEntry,
  instanceId: string | undefined,
  runtimeEpoch: string | undefined,
): boolean {
  if (instanceId && state.closedPrivateInstanceIds.has(instanceId) && state.sessionInstanceId !== instanceId) {
    return true;
  }
  if (runtimeEpoch && state.closedPrivateRuntimeEpochs.has(runtimeEpoch) && state.runtimeEpoch !== runtimeEpoch) {
    return true;
  }
  return false;
}

function hasMatchingClosedPrivateInstance(state: IncognitoCacheEntry, event: TimelineEvent): boolean {
  return hasMatchingClosedPrivateMeta(state, event.sessionInstanceId, event.runtimeEpoch);
}

function hasNewPrivateInstanceIdentity(state: IncognitoCacheEntry, event: TimelineEvent): boolean {
  const newInstanceId = Boolean(
    event.sessionInstanceId
    && !state.closedPrivateInstanceIds.has(event.sessionInstanceId)
    && event.sessionInstanceId !== state.sessionInstanceId,
  );
  const newRuntimeEpoch = Boolean(
    event.runtimeEpoch
    && !state.closedPrivateRuntimeEpochs.has(event.runtimeEpoch)
    && event.runtimeEpoch !== state.runtimeEpoch,
  );
  return newInstanceId || newRuntimeEpoch;
}

function forgetIncognitoTimelineKey(cacheKey: string): void {
  const state = incognitoCacheState.get(cacheKey);
  if (!state) return;
  resetTransientTimelineState(cacheKey);
  retireActivePrivateIdentity(state);
  state.mode = 'closed-tombstone';
  setIncognitoTimelineKeyActive(cacheKey, false);
}

function markPrivateTimelineEvents(cacheKey: string, events: TimelineEvent[]): TimelineEvent[] {
  const state = incognitoCacheState.get(cacheKey);
  const nonClosedEvents = state
    ? events.filter((event) => !hasMatchingClosedPrivateInstance(state, event))
    : events;
  const hasPrivatePayload = nonClosedEvents.some(event => isIncognitoSession(event.payload));
  if (hasPrivatePayload && (!state || state.mode === 'incognito')) {
    const next = state ?? getOrCreateIncognitoState(cacheKey);
    next.mode = 'incognito';
    setIncognitoTimelineKeyActive(cacheKey, true);
  }
  const activeState = incognitoCacheState.get(cacheKey);
  if (activeState?.mode === 'incognito') {
    for (const event of nonClosedEvents) {
      adoptActivePrivateIdentity(activeState, event);
    }
    return nonClosedEvents.map(event => isIncognitoSession(event.payload) ? event : { ...event, payload: { ...event.payload, ...INCOGNITO_TIMELINE_PAYLOAD } });
  }
  if (activeState?.mode === 'closed-tombstone') {
    return [];
  }
  return nonClosedEvents;
}

function shouldDropIncomingTimelineEvent(cacheKey: string, event: TimelineEvent): boolean {
  const state = incognitoCacheState.get(cacheKey);
  if (!state) return false;
  // Closed private instances stay tombstoned across subsequent private or normal opens.
  if (hasMatchingClosedPrivateInstance(state, event)) return true;
  const ep = eventEpochKey(event);
  const payloadPrivate = isIncognitoSession(event.payload);
  if (state.mode === 'incognito') {
    adoptActivePrivateIdentity(state, event);
    return false;
  }
  if (state.mode === 'closed-tombstone') {
    const staleFallbackEpoch = !state.sessionInstanceId && !state.runtimeEpoch
      && !event.sessionInstanceId && !event.runtimeEpoch
      && ep !== undefined && state.privateFallbackEpochs.has(ep);
    if (payloadPrivate || staleFallbackEpoch) {
      retireClosedPrivateEventIdentity(state, event);
      return true;
    }
    // An authoritative non-incognito event without closed private identity
    // indicates a brand-new normal session started with the same name.
    state.mode = 'normal';
    setIncognitoTimelineKeyActive(cacheKey, false);
    state.sessionInstanceId = event.sessionInstanceId;
    state.runtimeEpoch = event.runtimeEpoch;
    return false;
  }
  // state.mode === 'normal'
  if (payloadPrivate) {
    // Only flip a known normal session to incognito on a live event when the
    // event carries a distinct private sessionInstanceId or runtimeEpoch.
    if (hasNewPrivateInstanceIdentity(state, event)) {
      resetTransientTimelineState(cacheKey);
      state.mode = 'incognito';
      setIncognitoTimelineKeyActive(cacheKey, true);
      state.sessionInstanceId = event.sessionInstanceId || undefined;
      state.runtimeEpoch = event.runtimeEpoch || undefined;
      return false;
    }
    return true;
  }
  return false;
}

function filterAcceptedTimelineEvents(cacheKey: string | null | undefined, events: TimelineEvent[]): TimelineEvent[] {
  if (!cacheKey || events.length === 0) return events;
  return events.filter((event) => !shouldDropIncomingTimelineEvent(cacheKey, event));
}

export function registerIncognitoTimelineSession(
  serverId: string | null | undefined,
  sessionId: string,
  meta?: { sessionInstanceId?: string; runtimeEpoch?: string | number },
): void {
  const cacheKey = scopeCacheKey(serverId, sessionId);
  const state = getOrCreateIncognitoState(cacheKey);
  const nextInstanceId = meta?.sessionInstanceId || undefined;
  const nextEpoch = meta?.runtimeEpoch !== undefined ? String(meta.runtimeEpoch) : undefined;
  if (hasMatchingClosedPrivateMeta(state, nextInstanceId, nextEpoch)) {
    return;
  }
  const instanceChanged = Boolean(
    (nextInstanceId && state.sessionInstanceId && nextInstanceId !== state.sessionInstanceId)
    || (nextEpoch && state.runtimeEpoch && nextEpoch !== state.runtimeEpoch)
    || state.mode === 'normal',
  );
  if (state.mode !== 'incognito' || instanceChanged) {
    if (state.mode === 'incognito') {
      retireActivePrivateIdentity(state);
    }
    resetTransientTimelineState(cacheKey);
  }
  state.mode = 'incognito';
  setIncognitoTimelineKeyActive(cacheKey, true);
  if (nextInstanceId !== undefined) {
    state.sessionInstanceId = nextInstanceId;
  }
  if (nextEpoch !== undefined) {
    state.runtimeEpoch = nextEpoch;
  }
}

export function registerNormalTimelineSession(
  serverId: string | null | undefined,
  sessionId: string,
  meta?: { sessionInstanceId?: string; runtimeEpoch?: string | number },
): void {
  const cacheKey = scopeCacheKey(serverId, sessionId);
  const nextInstanceId = meta?.sessionInstanceId || undefined;
  const nextEpoch = meta?.runtimeEpoch !== undefined ? String(meta.runtimeEpoch) : undefined;
  let state = incognitoCacheState.get(cacheKey);
  if (!state) {
    if (!nextInstanceId && !nextEpoch) return;
    state = getOrCreateIncognitoState(cacheKey);
  }
  if (hasMatchingClosedPrivateMeta(state, nextInstanceId, nextEpoch)) {
    return;
  }
  if (state.mode === 'incognito') {
    retireActivePrivateIdentity(state);
    resetTransientTimelineState(cacheKey);
  }
  state.mode = 'normal';
  setIncognitoTimelineKeyActive(cacheKey, false);
  if (nextInstanceId !== undefined) {
    state.sessionInstanceId = nextInstanceId;
  } else if (state.sessionInstanceId && state.closedPrivateInstanceIds.has(state.sessionInstanceId)) {
    state.sessionInstanceId = undefined;
  }
  if (nextEpoch !== undefined) {
    state.runtimeEpoch = nextEpoch;
  } else if (state.runtimeEpoch && state.closedPrivateRuntimeEpochs.has(state.runtimeEpoch)) {
    state.runtimeEpoch = undefined;
  }
}

export function syncIncognitoTimelineSessions(
  serverId: string | null | undefined,
  sessions: ReadonlyArray<{ name: string; incognito?: boolean; sessionInstanceId?: string; runtimeEpoch?: string | number }>,
  externalRelayOrigin?: string | null,
): void {
  const scopedServerId = scopeRelayServerId(serverId, externalRelayOrigin);
  const seenIncognitoKeys = new Set<string>();
  for (const session of sessions) {
    if (!session || typeof session.name !== 'string') continue;
    const meta = {
      sessionInstanceId: session.sessionInstanceId,
      runtimeEpoch: session.runtimeEpoch,
    };
    if (isIncognitoSession(session)) {
      seenIncognitoKeys.add(scopeCacheKey(scopedServerId, session.name));
      registerIncognitoTimelineSession(scopedServerId, session.name, meta);
    } else {
      registerNormalTimelineSession(scopedServerId, session.name, meta);
    }
  }
  const prefix = scopedServerId ? `${scopedServerId}:` : '';
  for (const [key, state] of incognitoCacheState.entries()) {
    if (state.mode !== 'incognito') continue;
    if (scopedServerId ? !key.startsWith(prefix) : key.includes(':')) continue;
    // session_list only contains main sessions; do not evict live incognito sub-sessions.
    if (key.slice(prefix.length).startsWith('deck_sub_')) continue;
    if (!seenIncognitoKeys.has(key)) forgetIncognitoTimelineKey(key);
  }
}

export function forgetIncognitoTimelineSessions(
  serverId: string | null | undefined,
  sessionId?: string,
  externalRelayOrigin?: string | null,
): void {
  const scopedServerId = scopeRelayServerId(serverId, externalRelayOrigin);
  const prefix = scopedServerId ? `${scopedServerId}:` : '';
  for (const [key, state] of incognitoCacheState.entries()) {
    if (sessionId ? key !== scopeCacheKey(scopedServerId, sessionId) : !key.startsWith(prefix)) continue;
    if (state.mode === 'incognito') {
      forgetIncognitoTimelineKey(key);
    } else {
      resetTransientTimelineState(key);
    }
  }
}

function getTimelineSnapshotStorageKey(cacheKey: string): string {
  return `${TIMELINE_SNAPSHOT_STORAGE_PREFIX}${cacheKey}`;
}

/** Disk keys are server-scoped; wire events and in-memory merge identities are
 * raw session names. Only unwrap the EXACT owner known by this restore, never
 * parse prefixes or coalesce unrelated servers/sessions by their send id. */
function restoreTimelineSessionOwner(
  events: TimelineEvent[],
  cacheKey: string,
  rawSessionId = cacheKey,
): TimelineEvent[] {
  const restored: TimelineEvent[] = [];
  for (const event of events) {
    if (event.sessionId === rawSessionId) restored.push(event);
    else if (event.sessionId === cacheKey) restored.push({ ...event, sessionId: rawSessionId });
  }
  return restored;
}

function loadTimelineSnapshotFromStorage(
  storage: Storage,
  storageKey: string,
  cacheKey: string,
  rawSessionId: string | undefined,
): TimelineEvent[] {
  try {
    const raw = storage.getItem(getTimelineSnapshotStorageKey(storageKey));
    if (!raw) return [];
    const parsed = JSON.parse(raw);
    if (!Array.isArray(parsed)) return [];
    const events = parsed.filter((event): event is TimelineEvent => (
      !!event
      && typeof event === 'object'
      && typeof (event as TimelineEvent).eventId === 'string'
      && typeof (event as TimelineEvent).type === 'string'
      && typeof (event as TimelineEvent).sessionId === 'string'
      && typeof (event as TimelineEvent).ts === 'number'
      && typeof (event as TimelineEvent).payload === 'object'
      && (event as TimelineEvent).payload !== null
    ));
    // Old builds may have persisted alternate ids for one remote send. Heal
    // that cold seed before its FIRST paint, even offline. No snapshot writes,
    // text-based dedup, or extra per-streamed-event scan is introduced here.
    const restored = restoreTimelineSessionOwner(events, cacheKey, rawSessionId);
    return mergeTimelineEvents(restored, [], restored.length);
  } catch {
    return [];
  }
}

/**
 * Reads the snapshot under `cacheKey`; if empty falls back to the bare
 * `sessionId` snapshot (written when `selectedServerId` hadn't resolved
 * yet). On a fallback hit, migrates the snapshot to the scoped key and
 * removes the raw one so the next read takes the fast path.
 */
function loadPersistedTimelineSnapshotWithFallback(
  cacheKey: string,
  ownerSessionId: string | undefined,
  allowBareFallback = false,
): TimelineEvent[] {
  // Search one storage tier at a time. This ordering is load-bearing: the
  // current window may have written under the raw session key before serverId
  // resolved, while localStorage already contains a scoped snapshot produced
  // by another tab. Looking up all scoped tiers before raw would let that peer
  // replace this window's own cache.
  const storages: Storage[] = [];
  try { storages.push(sessionStorage); } catch { /* unavailable */ }
  try { storages.push(localStorage); } catch { /* unavailable */ }
  for (const storage of storages) {
    const scoped = loadTimelineSnapshotFromStorage(storage, cacheKey, cacheKey, ownerSessionId);
    if (scoped.length > 0) return scoped;
    if (!allowBareFallback || !ownerSessionId || ownerSessionId === cacheKey || isCacheKeyBlockedFromBarePromotion(ownerSessionId) || isCacheKeyBlockedFromBarePromotion(cacheKey)) continue;
    const raw = loadTimelineSnapshotFromStorage(storage, ownerSessionId, cacheKey, ownerSessionId);
    if (raw.length === 0 || isCacheKeyBlockedFromBarePromotion(ownerSessionId, raw) || isCacheKeyBlockedFromBarePromotion(cacheKey, raw)) continue;
    // Best-effort same-tier migration. Only remove the source after the target
    // write succeeds; quota/private-mode failure keeps the sole readable copy.
    try {
      storage.setItem(getTimelineSnapshotStorageKey(cacheKey), JSON.stringify(raw));
      storage.removeItem(getTimelineSnapshotStorageKey(ownerSessionId));
    } catch { /* raw remains readable */ }
    return raw;
  }
  return [];
}

function promoteBareCacheEntryToScoped(cacheKey: string, rawSessionId: string, events: TimelineEvent[]): TimelineEvent[] {
  discardPendingTimelineSnapshotPersist(rawSessionId);
  setEventsCacheEntry(cacheKey, events);
  clearEvictedCacheKeyState(rawSessionId);
  scheduleTimelineSnapshotPersist(cacheKey, events);
  return events;
}

function loadSynchronousTimelineSeed(
  cacheKey: string,
  ownerSessionId?: string,
  allowBareFallback = false,
): TimelineEvent[] {
  const memCached = getCachedEvents(cacheKey);
  if (memCached && memCached.length > 0) {
    if (memCached.some(isGuaranteedVisibleTimelineEvent)) return memCached;
    if (!isCacheKeyIncognito(cacheKey)) {
      const snap = loadPersistedTimelineSnapshotWithFallback(cacheKey, ownerSessionId, allowBareFallback);
      if (snap.some(isGuaranteedVisibleTimelineEvent)) {
        return mergeTimelineEventsForWindow(snap, memCached, getMaxWindowCachedEvents());
      }
    }
    return memCached;
  }
  if (isCacheKeyIncognito(cacheKey)) return [];
  return loadPersistedTimelineSnapshotWithFallback(cacheKey, ownerSessionId, allowBareFallback);
}

function getPersistableTimelineTail(
  events: TimelineEvent[],
  opts?: { includeStreaming?: boolean },
): TimelineEvent[] {
  const persistable = events.filter((event) => {
    if (isIncognitoSession(event.payload)) return false;
    if (opts?.includeStreaming !== true && !shouldPersistTimelineEvent(event)) return false;
    if (event.hidden) return false;
    // Keep rows that definitely paint plus tool-detail rows the user may have
    // enabled. Last-value status/usage/terminal signals belong in IndexedDB,
    // not in the scarce synchronous cache: normal idle signals can otherwise
    // crowd conversation rows out before the per-class tail is selected.
    return isGuaranteedVisibleTimelineEvent(event)
      || TIMELINE_PREFERENCE_DEPENDENT_TYPES.includes(event.type);
  });
  const textTail = persistable
    .filter(isTimelineSnapshotTextEvent)
    .slice(-MAX_PERSISTED_SNAPSHOT_EVENTS_PER_CLASS);
  const detailTail = persistable
    .filter((event) => !isTimelineSnapshotTextEvent(event))
    .slice(-MAX_PERSISTED_SNAPSHOT_EVENTS_PER_CLASS);
  const retained = new Set([...textTail, ...detailTail]);
  return persistable.filter((event) => retained.has(event));
}

function isTimelineSnapshotTextEvent(event: TimelineEvent): boolean {
  return event.type === MESSAGE_PIN_EVENT_TYPES.USER
    || event.type === MESSAGE_PIN_EVENT_TYPES.ASSISTANT;
}

function serializeCompactTimelineTextPreview(event: TimelineEvent): string {
  const rawText = typeof event.payload.text === 'string' ? event.payload.text : '';
  // Code-point slicing avoids cutting a surrogate pair. 1,024 code points fit
  // comfortably inside the smallest 8 KiB self-budget even for CJK/emoji, so
  // one oversized answer can never turn the synchronous cache into tool-only
  // rows. The authoritative full payload remains in IndexedDB/daemon history.
  const chars: string[] = [];
  let truncated = false;
  // Only the preview prefix is needed. Array.from(rawText) walked/allocated
  // the entire answer for every retained row during a synchronous freeze flush.
  for (const char of rawText) {
    if (chars.length === 1_024) { truncated = true; break; }
    chars.push(char);
  }
  const text = truncated ? `${chars.join('')}…` : rawText;
  const payload: TimelineEvent['payload'] = {
    text,
    historyPayloadTruncated: true,
    completeness: 'preview',
  };
  // Preserve the small rendering/reconciliation fields that affect bubble
  // state, but intentionally do not copy arbitrary large payload members.
  for (const key of ['streaming', 'pending', 'failed', 'commandId', 'clientMessageId', 'allowDuplicate', '_originScope'] as const) {
    if (Object.prototype.hasOwnProperty.call(event.payload, key)) payload[key] = event.payload[key];
  }
  return JSON.stringify({ ...event, payload });
}

function prepareTimelineSnapshotTail(tail: TimelineEvent[]) {
  return tail.map((event, index) => {
    const textEvent = isTimelineSnapshotTextEvent(event);
    // UTF-8 JSON cannot use fewer bytes than its text's UTF-16 length. Reject
    // an obviously oversized candidate before copying/encoding its whole body.
    const minimumBytes = textEvent && typeof event.payload.text === 'string' ? event.payload.text.length : 0;
    let full: { value: string; bytes: number } | undefined;
    let compact: { value: string; bytes: number } | undefined;
    return {
      index, textEvent, minimumBytes,
      full() {
        if (!full) {
          const value = JSON.stringify(event);
          full = { value, bytes: timelineSnapshotTextEncoder.encode(value).byteLength };
        }
        return full;
      },
      preview() {
        if (!textEvent) return undefined;
        if (!compact) {
          const value = serializeCompactTimelineTextPreview(event);
          compact = { value, bytes: timelineSnapshotTextEncoder.encode(value).byteLength };
        }
        return compact;
      },
    };
  });
}

function serializeTimelineSnapshotTail(
  serialized: ReturnType<typeof prepareTimelineSnapshotTail>,
  maxBytes: number,
): string {
  const selected = new Map<number, string>();
  let serializedBytes = 2; // []
  const selectNewest = (textEvents: boolean): void => {
    for (let index = serialized.length - 1; index >= 0; index -= 1) {
      const candidate = serialized[index]!;
      if (candidate.textEvent !== textEvents) continue;
      const commaBytes = selected.size > 0 ? 1 : 0;
      const available = maxBytes - serializedBytes - commaBytes;
      const full = candidate.minimumBytes <= available ? candidate.full() : undefined;
      const chosen = full && full.bytes <= available ? full : candidate.preview();
      if (!chosen || serializedBytes + chosen.bytes + commaBytes > maxBytes) continue;
      selected.set(candidate.index, chosen.value);
      serializedBytes += chosen.bytes + commaBytes;
    }
  };
  // Text retains first claim; only this window self-shrinks on quota failure.
  selectNewest(true);
  selectNewest(false);
  const ordered = [...selected.entries()]
    .sort(([left], [right]) => left - right)
    .map(([, value]) => value);
  return `[${ordered.join(',')}]`;
}

function mixStringHash(hash: number, value: string): number {
  let h = hash;
  for (let i = 0; i < value.length; i += 1) {
    h ^= value.charCodeAt(i);
    h = Math.imul(h, 16777619);
  }
  return h;
}

/**
 * Safely mixes an event identifier/type field into an FNV-1a hash using
 * distinct type tags so `''`, `undefined`, `null`, numbers, booleans, and
 * bigints never collide or throw on legacy/partial WS frames. Returns `null`
 * for object/symbol/function values so callers fall back to serialized hashing.
 */
function mixSnapshotField(hash: number, value: unknown): number | null {
  if (typeof value === 'string') {
    return mixStringHash(Math.imul(hash ^ value.length ^ 0x11, 16777619), value);
  }
  if (value === undefined) return Math.imul(hash ^ 0x22, 16777619);
  if (value === null) return Math.imul(hash ^ 0x33, 16777619);
  if (typeof value === 'number') {
    const str = Number.isFinite(value) ? String(value) : 'NaN';
    return mixStringHash(Math.imul(hash ^ 0x44, 16777619), str);
  }
  if (typeof value === 'boolean') return Math.imul(hash ^ (value ? 0x55 : 0x56), 16777619);
  if (typeof value === 'bigint') return mixStringHash(Math.imul(hash ^ 0x57, 16777619), value.toString());
  return null;
}

const SNAPSHOT_HASH_MAX_DEPTH = 32;
const SNAPSHOT_HASH_MAX_NODES = 4_096;

/**
 * Computes a bounded dual-FNV-1a hash over `value`. Returns `null` whenever a
 * nested object exceeds `SNAPSHOT_HASH_MAX_DEPTH` (32), `SNAPSHOT_HASH_MAX_NODES`
 * (4,096), or contains a cycle so the caller NEVER treats two unhashed objects
 * as equal while keeping normal deep tool payloads (depth 6-31) completely free
 * of `JSON.stringify` on unchanged refreshes.
 */
function mixSnapshotValue(
  h1: number,
  h2: number,
  value: unknown,
  depth: number,
  seen: Set<object>,
  budget: { nodes: number },
): [number, number] | null {
  if (value === null) return [Math.imul(h1 ^ 0x51, 16777619), Math.imul(h2 ^ 0x19, 2246822507)];
  const t = typeof value;
  if (t === 'undefined') return [Math.imul(h1 ^ 0x52, 16777619), Math.imul(h2 ^ 0x29, 2246822507)];
  if (t === 'boolean') return [Math.imul(h1 ^ (value ? 0x53 : 0x54), 16777619), h2];
  if (t === 'number') {
    const n = value as number;
    const str = Number.isFinite(n) ? String(n) : 'NaN';
    return [mixStringHash(h1 ^ 0x55, str), mixStringHash(h2, str)];
  }
  if (t === 'string') {
    const s = value as string;
    return [mixStringHash(h1 ^ s.length, s), mixStringHash(h2 ^ Math.imul(s.length, 2654435761), s)];
  }
  if (t !== 'object') return [h1, h2];
  const obj = value as object;
  budget.nodes += 1;
  if (depth >= SNAPSHOT_HASH_MAX_DEPTH || budget.nodes > SNAPSHOT_HASH_MAX_NODES || seen.has(obj)) {
    return null;
  }
  seen.add(obj);
  try {
    let a = h1;
    let b = h2;
    if (Array.isArray(obj)) {
      a = Math.imul(a ^ obj.length ^ 0x61, 16777619);
      for (let i = 0; i < obj.length; i += 1) {
        const next = mixSnapshotValue(a, b, obj[i], depth + 1, seen, budget);
        if (next === null) return null;
        [a, b] = next;
        a = Math.imul(a ^ i, 16777619);
      }
    } else {
      const rec = obj as Record<string, unknown>;
      const keys = Object.keys(rec).sort();
      a = Math.imul(a ^ keys.length ^ 0x62, 16777619);
      for (let i = 0; i < keys.length; i += 1) {
        const k = keys[i]!;
        const v = rec[k];
        if (v === undefined) continue;
        a = mixStringHash(a, k);
        b = mixStringHash(b ^ 0x7e, k);
        const next = mixSnapshotValue(a, b, v, depth + 1, seen, budget);
        if (next === null) return null;
        [a, b] = next;
      }
    }
    return [a, b];
  } finally {
    seen.delete(obj);
  }
}

function deepSnapshotEqual(a: unknown, b: unknown, depth: number, seenA: Set<object>): boolean {
  if (Object.is(a, b)) return true;
  if (a === null || b === null || typeof a !== 'object' || typeof b !== 'object') return false;
  if (depth >= SNAPSHOT_HASH_MAX_DEPTH) return false;
  if (Array.isArray(a) !== Array.isArray(b)) return false;
  if (seenA.has(a as object)) return false;
  seenA.add(a as object);
  try {
    if (Array.isArray(a) && Array.isArray(b)) {
      if (a.length !== b.length) return false;
      for (let i = 0; i < a.length; i += 1) {
        if (!deepSnapshotEqual(a[i], b[i], depth + 1, seenA)) return false;
      }
      return true;
    }
    const ra = a as Record<string, unknown>;
    const rb = b as Record<string, unknown>;
    const keysA = Object.keys(ra);
    const keysB = Object.keys(rb);
    let countA = 0;
    for (let i = 0; i < keysA.length; i += 1) {
      const k = keysA[i]!;
      if (ra[k] === undefined) continue;
      countA += 1;
      if (!deepSnapshotEqual(ra[k], rb[k], depth + 1, seenA)) return false;
    }
    let countB = 0;
    for (let i = 0; i < keysB.length; i += 1) {
      if (rb[keysB[i]!] !== undefined) countB += 1;
    }
    return countA === countB;
  } finally {
    seenA.delete(a as object);
  }
}

function isSameSnapshotEvent(a: TimelineEvent, b: TimelineEvent): boolean {
  if (a === b) return true;
  if (
    a.eventId !== b.eventId
    || a.type !== b.type
    || a.ts !== b.ts
    || a.seq !== b.seq
    || a.epoch !== b.epoch
  ) return false;
  if (a.eventId === undefined || a.eventId === null) {
    const aLegacyId = (a as unknown as { id?: unknown }).id;
    const bLegacyId = (b as unknown as { id?: unknown }).id;
    if (!Object.is(aLegacyId, bLegacyId)) return false;
  }
  if (a.payload === b.payload) return true;
  return deepSnapshotEqual(a.payload, b.payload, 0, new Set<object>());
}

function computeTimelineSnapshotFingerprint(tail: readonly TimelineEvent[]): string | null {
  let h1 = 2166136261;
  let h2 = 2246822507;
  const seen = new Set<object>();
  const budget = { nodes: 0 };
  for (let i = 0; i < tail.length; i += 1) {
    const ev = tail[i]!;
    const h1Id = mixSnapshotField(h1, ev.eventId);
    if (h1Id === null) return null;
    h1 = h1Id;
    if (ev.eventId === undefined || ev.eventId === null) {
      const legacyId = (ev as unknown as { id?: unknown }).id;
      const h1Legacy = mixSnapshotField(h1, legacyId);
      if (h1Legacy === null) return null;
      h1 = h1Legacy;
    }
    const h2Type = mixSnapshotField(h2, ev.type);
    if (h2Type === null) return null;
    h2 = h2Type;
    h1 ^= (ev.ts | 0) ^ Math.imul(ev.seq | 0, 31) ^ Math.imul(ev.epoch | 0, 131);
    h1 = Math.imul(h1, 16777619);
    const next = mixSnapshotValue(h1, h2, ev.payload, 0, seen, budget);
    if (next === null) return null;
    [h1, h2] = next;
    h1 ^= 0x9e3779b9;
    h1 = Math.imul(h1, 16777619);
  }
  return `${tail.length}:${(h1 >>> 0).toString(36)}:${(h2 >>> 0).toString(36)}`;
}

function hashSerializedSnapshot(value: string): string {
  const h1 = mixStringHash(2166136261 ^ value.length, value);
  let h2 = 2246822507;
  for (let i = value.length - 1; i >= 0; i -= 1) {
    h2 ^= value.charCodeAt(i);
    h2 = Math.imul(h2, 2246822507);
  }
  return `s:${value.length}:${(h1 >>> 0).toString(36)}:${(h2 >>> 0).toString(36)}`;
}

function areTimelineSnapshotTailsSame(left: TimelineEvent[] | undefined, right: TimelineEvent[]): boolean {
  if (!left) return false;
  if (left === right) return true;
  if (left.length !== right.length) return false;
  for (let i = 0; i < left.length; i += 1) {
    if (!isSameSnapshotEvent(left[i]!, right[i]!)) return false;
  }
  return true;
}

function persistTimelineSnapshotTail(cacheKey: string, tail: TimelineEvent[]): void {
  if (isCacheKeyIncognito(cacheKey)) return;
  try {
    const snapshotTail = filterEventsForSnapshot(cacheKey, tail);
    const storageKey = getTimelineSnapshotStorageKey(cacheKey);
    if (snapshotTail.length === 0) {
      safeLocalStorageRemoveItem(storageKey);
      try { sessionStorage.removeItem(storageKey); } catch { /* ignore */ }
      lastWrittenTimelineSnapshotFingerprints.set(cacheKey, '0:0:0');
      return;
    }
    const fingerprint = computeTimelineSnapshotFingerprint(snapshotTail);
    const prevFingerprint = lastWrittenTimelineSnapshotFingerprints.get(cacheKey);
    if (fingerprint !== null && fingerprint === prevFingerprint) return;
    // Quota-aware write. The compact, renderable-only value keeps many session
    // seeds resident. Each retry spends only this window's smaller budget; the
    // storage helper never evicts another window's timeline/file/terminal cache.
    const sep = cacheKey.indexOf(':');
    const preferredServerId = sep > 0 ? cacheKey.slice(0, sep) : undefined;
    const constrainedMobile = isConstrainedMobileRuntime();
    const budgets = constrainedMobile ? MOBILE_PERSISTED_SNAPSHOT_SELF_BUDGETS : PERSISTED_SNAPSHOT_SELF_BUDGETS;
    const serialized = prepareTimelineSnapshotTail(snapshotTail);
    // When bounded structural hashing returned null (deep >= 6 or cyclic payload),
    // deduplicate against the full serialized payload hash of the largest budget
    // so unchanged deep snapshots still skip writes while ANY nested mutation persists.
    const serializedCheckValue = fingerprint === null
      ? serializeTimelineSnapshotTail(serialized, budgets[0]!)
      : null;
    const effectiveFingerprint = fingerprint !== null
      ? fingerprint
      : hashSerializedSnapshot(serializedCheckValue!);
    if (effectiveFingerprint === prevFingerprint) return;
    let durableWritten = false;
    // On constrained mobile runtimes, avoid duplicating the exact same snapshot
    // JSON into both sessionStorage and localStorage (localStorage survives Jetsam
    // reloads and avoids doubling WebKit memory + WAL writes).
    let windowWritten = constrainedMobile;
    if (constrainedMobile) {
      try { sessionStorage.removeItem(storageKey); } catch { /* ignore */ }
    }
    for (let index = 0; index < budgets.length; index += 1) {
      const value = index === 0 && serializedCheckValue !== null
        ? serializedCheckValue
        : serializeTimelineSnapshotTail(serialized, budgets[index]!);
      if (!windowWritten) {
        try { sessionStorage.setItem(storageKey, value); windowWritten = true; } catch { /* self-shrink */ }
      }
      if (!durableWritten) {
        try {
          pruneOverflowTimelineSnapshots(window.localStorage, storageKey, value.length, preferredServerId);
        } catch { /* ignore */ }
        durableWritten = safeLocalStorageSetItem(storageKey, value);
      }
      if (windowWritten && durableWritten) break;
    }
    // Record ONLY a write that landed so a failed write retries on the next tail update.
    if (windowWritten && durableWritten) lastWrittenTimelineSnapshotFingerprints.set(cacheKey, effectiveFingerprint);
  } catch {
    // JSON encode failure only — storage quota is handled above.
  }
}

function discardPendingTimelineSnapshotPersist(cacheKey: string): void {
  pendingTimelineSnapshotTails.delete(cacheKey);
  pendingTimelineSnapshotQueuedAt.delete(cacheKey);
  const timer = pendingTimelineSnapshotTimers.get(cacheKey);
  if (timer) clearTimeout(timer);
  pendingTimelineSnapshotTimers.delete(cacheKey);
}

function flushTimelineSnapshotPersist(cacheKey: string): void {
  const pendingTail = pendingTimelineSnapshotTails.get(cacheKey);
  if (!pendingTail) return;
  discardPendingTimelineSnapshotPersist(cacheKey);
  persistTimelineSnapshotTail(cacheKey, pendingTail);
}

export function flushPendingTimelineSnapshotWrites(): void {
  for (const cacheKey of [...pendingTimelineSnapshotTails.keys()]) {
    flushTimelineSnapshotPersist(cacheKey);
  }
}

function persistTimelineSnapshotsBeforeFreeze(): number {
  let persistedCount = 0;
  for (const [cacheKey, cachedEvents] of eventsCache.entries()) {
    // Ordinary (non-streaming) tails are already covered by the debounced
    // snapshot writer, which flushTimelineSnapshotsBeforeFreeze() drains immediately
    // before this pass. Re-serializing every retained session here turns a
    // screen lock/pagehide into an O(all sessions x tail payload) synchronous
    // main-thread task. On workspaces with many open timelines Chromium can
    // resume the compositor while that task is still monopolizing JS, leaving
    // animations alive but clicks and reload unresponsive. The only data that
    // needs this extra crash-mat write is the streaming text intentionally
    // excluded from the normal snapshot/IDB path.
    if (!cachedEvents.some((event) => event.payload?.streaming === true)) continue;
    const tail = getPersistableTimelineTail(cachedEvents, { includeStreaming: true });
    persistTimelineSnapshotTail(cacheKey, tail);
    persistedCount += 1;
  }
  return persistedCount;
}

function clearPendingTimelineSnapshotWrites(): void {
  for (const timer of pendingTimelineSnapshotTimers.values()) clearTimeout(timer);
  pendingTimelineSnapshotTimers.clear();
  pendingTimelineSnapshotTails.clear();
  pendingTimelineSnapshotQueuedAt.clear();
  lastWrittenTimelineSnapshotFingerprints.clear();
}

function flushTimelineSnapshotsBeforeFreeze(): number {
  signalWriteBatcher.flush();
  flushPendingTimelineCacheIngests();
  flushPendingTimelineSnapshotWrites();
  // A full page refresh during an active transport turn otherwise loses the
  // latest assistant.text streaming payload: streaming ticks are intentionally
  // kept out of IDB, and the daemon history store only has the final event.
  // localStorage is the lightweight browser-local crash mat for refresh/pagehide.
  return persistTimelineSnapshotsBeforeFreeze();
}

/** Test seam for the exact callback registered on browser freeze events. */
export function __flushTimelineSnapshotsBeforeFreezeForTests(): number {
  return flushTimelineSnapshotsBeforeFreeze();
}

/** Test seam for snapshot fingerprint collision and legacy-frame hardening. */
export function __computeTimelineSnapshotFingerprintForTests(tail: readonly TimelineEvent[]): string | null {
  return computeTimelineSnapshotFingerprint(tail);
}

/** Test seam for snapshot event equality checks on legacy frames. */
export function __isSameSnapshotEventForTests(a: TimelineEvent, b: TimelineEvent): boolean {
  return isSameSnapshotEvent(a, b);
}

function scheduleTimelineSnapshotPersist(cacheKey: string, events: TimelineEvent[]): void {
  if (isCacheKeyIncognito(cacheKey)) return;
  const tail = getPersistableTimelineTail(events);
  const pendingTail = pendingTimelineSnapshotTails.get(cacheKey);
  if (areTimelineSnapshotTailsSame(pendingTail, tail)) return;
  if (!pendingTail) {
    const fingerprint = computeTimelineSnapshotFingerprint(tail);
    if (fingerprint !== null && fingerprint === lastWrittenTimelineSnapshotFingerprints.get(cacheKey)) return;
  }
  pendingTimelineSnapshotTails.set(cacheKey, tail);
  if (pendingTimelineSnapshotTimers.has(cacheKey)) return;
  pendingTimelineSnapshotQueuedAt.set(cacheKey, Date.now());
  pendingTimelineSnapshotTimers.set(cacheKey, setTimeout(() => {
    flushTimelineSnapshotPersist(cacheKey);
  }, getTimelineSnapshotPersistDelayMs(cacheKey)));
}

const compactionListeners = new Map<string, Set<(compactedEvents: TimelineEvent[]) => void>>();

function subscribeTimelineCompaction(
  cacheKey: string,
  listener: (compactedEvents: TimelineEvent[]) => void,
): () => void {
  let set = compactionListeners.get(cacheKey);
  if (!set) {
    set = new Set();
    compactionListeners.set(cacheKey, set);
  }
  set.add(listener);
  return () => {
    const current = compactionListeners.get(cacheKey);
    if (!current) return;
    current.delete(listener);
    if (current.size === 0) compactionListeners.delete(cacheKey);
  };
}

function notifyTimelineCacheCompacted(cacheKey: string, compactedEvents: TimelineEvent[]): void {
  const listeners = compactionListeners.get(cacheKey);
  if (!listeners) return;
  for (const listener of [...listeners]) listener(compactedEvents);
}

function trimUnverifiedLiveIdsToRetained(
  cacheKey: string,
  retainedIds?: ReadonlySet<string>,
  tailLimit = MAX_MOBILE_MEMORY_WARNING_TAIL,
): void {
  const unverified = unverifiedLiveEventIdsByCacheKey.get(cacheKey);
  if (!unverified || unverified.size === 0) return;
  if (retainedIds) {
    for (const id of [...unverified]) {
      if (!retainedIds.has(id)) unverified.delete(id);
    }
  }
  if (unverified.size > tailLimit) {
    const overflow = unverified.size - tailLimit;
    let dropped = 0;
    for (const id of unverified) {
      if (dropped >= overflow) break;
      unverified.delete(id);
      dropped += 1;
    }
  }
  if (unverified.size === 0) unverifiedLiveEventIdsByCacheKey.delete(cacheKey);
}

function compactSubscribedTimelineCaches(tailLimit: number): void {
  const compactedEventsByKey = new Map<string, TimelineEvent[]>();
  for (const [key, cached] of eventsCache.entries()) {
    if (cached.length > tailLimit) {
      const trimmed = markTimelineHistoryReset(cached.slice(cached.length - tailLimit), true);
      eventsCache.set(key, trimmed);
      getTimelineStore(key).replace(trimmed, undefined, undefined, tailLimit);
      lastWrittenTimelineSnapshotFingerprints.delete(key);
      trimUnverifiedLiveIdsToRetained(key, new Set(trimmed.map((e) => e.eventId)), tailLimit);
      compactedEventsByKey.set(key, trimmed);
    } else {
      trimUnverifiedLiveIdsToRetained(key, new Set(cached.map((e) => e.eventId)), tailLimit);
    }
  }
  for (const key of compactSubscribedTimelineStores(tailLimit)) {
    const storeEvents = getTimelineStore(key).getSnapshot().events;
    lastWrittenTimelineSnapshotFingerprints.delete(key);
    trimUnverifiedLiveIdsToRetained(key, new Set(storeEvents.map((e) => e.eventId)), tailLimit);
    if (!compactedEventsByKey.has(key)) {
      compactedEventsByKey.set(key, storeEvents);
    }
  }
  for (const key of [...unverifiedLiveEventIdsByCacheKey.keys()]) {
    if (!eventsCache.has(key) && !hasTimelineStoreSubscribers(key)) {
      unverifiedLiveEventIdsByCacheKey.delete(key);
    } else {
      const retainedSource = eventsCache.get(key) ?? getTimelineStore(key).getSnapshot().events;
      trimUnverifiedLiveIdsToRetained(
        key,
        retainedSource.length > 0 ? new Set(retainedSource.map((e) => e.eventId)) : undefined,
        tailLimit,
      );
    }
  }
  for (const key of [...lastWrittenTimelineSnapshotFingerprints.keys()]) {
    if (!eventsCache.has(key) && !hasTimelineStoreSubscribers(key)) {
      lastWrittenTimelineSnapshotFingerprints.delete(key);
    }
  }
  for (const [key, compactedEvents] of compactedEventsByKey) {
    notifyTimelineCacheCompacted(key, compactedEvents);
  }
}

function pruneOrphanedIdleMetadata(): void {
  const orphanKeys = new Set<string>([
    ...lastWrittenTimelineSnapshotFingerprints.keys(),
    ...pendingTimelineSnapshotTails.keys(),
    ...pendingTimelineSnapshotTimers.keys(),
    ...pendingTimelineCacheIngests.keys(),
    ...verifiedCursorByCacheKey.keys(),
    ...unverifiedLiveEventIdsByCacheKey.keys(),
    ...staleCompactedOlderRequestIdsByCacheKey.keys(),
  ]);
  for (const key of orphanKeys) {
    if (eventsCache.has(key) || hasTimelineStoreSubscribers(key)) continue;
    flushAndEvictCacheKeyResources(key);
  }
}

function runRoutineMobileBackgroundTrim(): void {
  flushTimelineSnapshotsBeforeFreeze();
  enforceEventsCacheLimit();
  enforceTimelineStoreLimit();
  pruneOrphanedIdleMetadata();
  compactSubscribedTimelineCaches(MAX_MOBILE_HISTORY_EVENTS);
}

function runMobileMemoryPressureTrim(): void {
  flushTimelineSnapshotsBeforeFreeze();
  pruneIdleTimelineCaches();
  compactSubscribedTimelineCaches(MAX_MOBILE_MEMORY_WARNING_TAIL);
}

function runDesktopBackgroundTrim(): void {
  flushTimelineSnapshotsBeforeFreeze();
  enforceEventsCacheLimit();
  enforceTimelineStoreLimit();
  pruneOrphanedIdleMetadata();
  pruneExcessTimelineSnapshots();
  compactSubscribedTimelineCaches(DESKTOP_BACKGROUND_TRIM_HISTORY_TAIL);
}

function runDesktopMemoryPressureTrim(): void {
  flushTimelineSnapshotsBeforeFreeze();
  pruneIdleTimelineCaches();
  pruneOrphanedIdleMetadata();
  pruneExcessTimelineSnapshots();
  compactSubscribedTimelineCaches(DESKTOP_MEMORY_WARNING_HISTORY_TAIL);
}

function handleTimelinePageHide(): void {
  flushTimelineSnapshotsBeforeFreeze();
  if (isConstrainedMobileRuntime()) {
    runRoutineMobileBackgroundTrim();
  }
}

if (typeof document !== 'undefined' && typeof window !== 'undefined') {
  document.addEventListener('visibilitychange', () => {
    if (document.visibilityState !== 'hidden') return;
    if (isConstrainedMobileRuntime()) {
      runRoutineMobileBackgroundTrim();
    } else {
      runDesktopBackgroundTrim();
    }
  });
  window.addEventListener('pagehide', handleTimelinePageHide);
  window.addEventListener('beforeunload', flushTimelineSnapshotsBeforeFreeze);
  window.addEventListener('imcodes:background-trim', () => {
    if (isConstrainedMobileRuntime()) {
      runRoutineMobileBackgroundTrim();
    } else {
      runDesktopBackgroundTrim();
    }
  });
  window.addEventListener('imcodes:memory-warning', () => {
    if (isConstrainedMobileRuntime()) {
      runMobileMemoryPressureTrim();
    } else {
      runDesktopMemoryPressureTrim();
    }
  });
}

function isProvisionalTransportHistoryEvent(event: TimelineEvent): boolean {
  return typeof event.eventId === 'string' && event.eventId.startsWith(PROVISIONAL_TRANSPORT_HISTORY_PREFIX);
}

function getUserMessageCommandId(event: TimelineEvent): string | undefined {
  if (event.type !== 'user.message') return undefined;
  return getTimelineSendId(event.payload);
}

function isLocalOptimisticUserMessage(event: TimelineEvent): boolean {
  return event.type === 'user.message'
    && typeof event.eventId === 'string'
    && event.eventId.startsWith(OPTIMISTIC_EVENT_ID_PREFIX);
}

/**
 * A local bubble for an Append-mode send. It is steered INTO the running turn,
 * so its timeline slot is final from the moment it is sent: a queue snapshot
 * or delivery frame that still lists its id must not retire it (that retire
 * path exists for FIFO sends, whose card lives in the queue strip instead).
 * Only the daemon's own user.message for the same id replaces it.
 */
function isOptimisticAppendUserMessage(event: TimelineEvent): boolean {
  if (!isLocalOptimisticUserMessage(event)) return false;
  if (event.payload.queueAppended === true) return true;
  const extra = event.payload._resendExtra;
  return !!extra
    && typeof extra === 'object'
    && (extra as { deliveryMode?: unknown }).deliveryMode === SESSION_SEND_DELIVERY_MODES.APPEND;
}

function isAuthoritativeSendProgressEvent(event: TimelineEvent): boolean {
  if (event.type === 'assistant.text' || event.type === 'tool.call' || event.type === 'tool.result') return true;
  if (event.type === 'memory.context' && typeof event.payload.relatedToEventId === 'string') return true;
  if (event.type === 'session.state') {
    const state = String(event.payload.state ?? '');
    return state === 'running' || state === 'idle';
  }
  return false;
}

function removeReconciledLocalUserMessages(
  base: TimelineEvent[],
  incoming: readonly TimelineEvent[],
): TimelineEvent[] {
  const commandIds = new Set<string>();
  for (const event of incoming) {
    const commandId = getUserMessageCommandId(event);
    if (commandId) commandIds.add(commandId);
  }
  if (commandIds.size === 0) return base;
  const filtered = base.filter((event) => {
    if (!isLocalOptimisticUserMessage(event)) return true;
    const commandId = getUserMessageCommandId(event);
    return !commandId || !commandIds.has(commandId);
  });
  return filtered.length === base.length ? base : filtered;
}

function convertTransportHistoryRecordToTimelineEvent(
  sessionId: string,
  record: Record<string, unknown>,
  index: number,
): TimelineEvent | null {
  const rawType = typeof record.type === 'string' ? record.type : '';
  const ts = typeof record._ts === 'number' ? record._ts : Date.now();
  const base = {
    eventId: `${PROVISIONAL_TRANSPORT_HISTORY_PREFIX}${sessionId}:${rawType}:${ts}:${index}`,
    sessionId,
    ts,
    seq: index + 1,
    epoch: 0,
    source: 'daemon' as const,
    confidence: 'high' as const,
  };

  if (rawType === 'user.message' && typeof record.text === 'string') {
    const payload: Record<string, unknown> = { text: record.text };
    for (const key of TIMELINE_SEND_METADATA_FIELDS) {
      // Keep the existing validation of legacy identifier/queue fields below.
      if (key === 'commandId' || key === 'clientMessageId' || key === 'queueAppended' || key === 'pendingMessageVersion') continue;
      if (Object.prototype.hasOwnProperty.call(record, key)) payload[key] = record[key];
    }
    const commandId = typeof record.commandId === 'string' ? record.commandId.trim() : '';
    const clientMessageId = typeof record.clientMessageId === 'string' ? record.clientMessageId.trim() : '';
    if (commandId) payload.commandId = commandId;
    if (clientMessageId) payload.clientMessageId = clientMessageId;
    if (record.queueAppended === true) payload.queueAppended = true;
    if (record.allowDuplicate === true) payload.allowDuplicate = true;
    if (typeof record.pendingMessageVersion === 'number' && Number.isFinite(record.pendingMessageVersion)) {
      payload.pendingMessageVersion = record.pendingMessageVersion;
    }
    return {
      ...base,
      ...(typeof record.eventId === 'string' && record.eventId.trim() ? { eventId: record.eventId } : {}),
      type: 'user.message',
      payload,
    };
  }

  if (rawType === 'assistant.text' && typeof record.text === 'string') {
    return {
      ...base,
      type: 'assistant.text',
      payload: { text: record.text, streaming: false },
    };
  }

  if (rawType === 'tool.result') {
    const payload: Record<string, unknown> = {};
    if (record.output !== undefined) payload.output = record.output;
    if (record.error !== undefined) payload.error = record.error;
    if (record.detail !== undefined) payload.detail = record.detail;
    return {
      ...base,
      type: 'tool.result',
      payload,
    };
  }

  return null;
}

function scopeEventsForDb(cacheKey: string, events: TimelineEvent[]): TimelineEvent[] {
  // Per-event scope — do NOT trust events[0] as a batch invariant. After
  // snapshot/raw-fallback merges a batch can be a mix of raw + scoped events,
  // and keying off the first item would write the rest under the wrong key
  // (re-creating split-key orphans). Skip the clone only when ALL are scoped.
  if (events.every((event) => event.sessionId === cacheKey)) return events;
  return events.map((event) => (event.sessionId === cacheKey ? event : { ...event, sessionId: cacheKey }));
}

/**
 * Last-value signals are only ever kept as the newest per (session, type), so
 * every presentation of every session used to open its own IDB transaction per
 * flush for values the next flush overwrites. They now share one batched write
 * per SIGNAL_WRITE_INTERVAL_MS (page hide / unload flushes at once); conversation
 * events are still written immediately.
 */
const signalWriteBatcher = createSignalWriteBatcher({
  write: (events) => { sharedDb.putEvents(events).catch(() => {}); },
});

function persistTimelineEvents(cacheKey: string, events: TimelineEvent[]): void {
  if (isCacheKeyIncognito(cacheKey)) return;
  if (events.length === 0) return;
  const persistable = events.filter(shouldPersistTimelineEvent);
  if (persistable.length === 0) return;
  const scoped = scopeEventsForDb(cacheKey, persistable);
  const conversation = scoped.filter((event) => !isLastValueTimelineEvent(event));
  const signals = scoped.filter((event) => isLastValueTimelineEvent(event));
  if (conversation.length > 0) sharedDb.putEvents(conversation).catch(() => {});
  if (signals.length > 0) signalWriteBatcher.push(signals);
  scheduleLocalHistoryPrune(cacheKey, persistable.length, false, false, persistable[0]?.sessionId);
}

// Persist events to IDB WITHOUT the streaming filter — used only by the
// streaming idle-flush so the latest streaming assistant.text becomes durable.
function persistTimelineEventsIncludingStreaming(cacheKey: string, events: TimelineEvent[]): void {
  if (isCacheKeyIncognito(cacheKey)) return;
  events = events.filter(event => !isIncognitoSession(event.payload));
  if (events.length === 0) return;
  sharedDb.putEvents(scopeEventsForDb(cacheKey, events)).catch(() => {});
  scheduleLocalHistoryPrune(cacheKey, events.length, false, false, events[0]?.sessionId);
}

function shouldPersistTimelineEvent(event: TimelineEvent): boolean {
  // Streaming/typewriter deltas can arrive many times per second for the same
  // eventId. They are already represented in the in-memory UI cache and the
  // final non-streaming event is persisted, so writing every intermediate
  // token to IndexedDB just builds a transaction backlog on busy chats.
  return !isIncognitoSession(event.payload) && event.payload?.streaming !== true;
}

function shouldFrameCoalesceTimelineEvent(event: TimelineEvent): boolean {
  return (event.type === 'assistant.text' && event.payload?.streaming === true)
    || event.type === 'tool.call'
    || event.type === 'tool.result'
    // Last-value signals: session state, agent status, token usage, memory
    // context, terminal snapshots, command acks. Measured on a real store they
    // are ~84% of all events, session.state alone ~67%, and by definition only
    // the NEWEST of each is ever rendered.
    //
    // They were the only high-volume class left outside this allowlist, so each
    // arrival drove its own setEvents and its own React commit. Measured through
    // the live WS path with one macrotask per frame — which is how frames really
    // arrive, and where React auto-batching does NOT apply — 200 session.state
    // frames produced 200 commits while streaming text and tool events produced
    // one.
    //
    // Coalescing costs at most one animation frame and cannot lose information:
    // same-frame arrivals collapse via preferTimelineEvent, so the newest
    // authoritative value wins and a superseded one was never going to be
    // displayed. Queue reconciliation rides on session.state and still applies,
    // one frame later rather than in the same call stack.
    || (event.summary === true && isLastValueTimelineEvent(event));
}

const pendingTimelineCacheIngests = new Map<string, Map<string, TimelineEvent>>();
let pendingTimelineCacheIngestCancel: (() => void) | null = null;

function flushPendingTimelineCacheIngests(): void {
  if (pendingTimelineCacheIngestCancel) {
    const cancel = pendingTimelineCacheIngestCancel;
    pendingTimelineCacheIngestCancel = null;
    cancel();
  }
  if (pendingTimelineCacheIngests.size === 0) return;
  const batches = [...pendingTimelineCacheIngests.entries()];
  pendingTimelineCacheIngests.clear();
  for (const [cacheKey, byEventId] of batches) {
    const incoming = [...byEventId.values()].filter((event) => !shouldDropIncomingTimelineEvent(cacheKey, event));
    if (incoming.length === 0) continue;
    const existing = getCachedEvents(cacheKey) ?? [];
    const merged = mergeTimelineEventsForWindow(existing, incoming, retainedTimelineMergeLimit(existing));
    if (merged !== existing) setCachedEvents(cacheKey, merged);
    persistTimelineEvents(cacheKey, incoming);
  }
}

function queueTimelineCacheIngest(cacheKey: string, event: TimelineEvent): void {
  let bucket = pendingTimelineCacheIngests.get(cacheKey);
  if (!bucket) {
    bucket = new Map();
    pendingTimelineCacheIngests.set(cacheKey, bucket);
  }
  const existing = bucket.get(event.eventId);
  bucket.set(event.eventId, existing ? preferTimelineEvent(existing, event) : event);
  if (pendingTimelineCacheIngestCancel) return;
  pendingTimelineCacheIngestCancel = scheduleBrowserFrame(() => {
    pendingTimelineCacheIngestCancel = null;
    flushPendingTimelineCacheIngests();
  });
}

function dropPendingTimelineCacheIngest(cacheKey: string, eventId: string): void {
  const bucket = pendingTimelineCacheIngests.get(cacheKey);
  if (!bucket) return;
  bucket.delete(eventId);
  if (bucket.size === 0) pendingTimelineCacheIngests.delete(cacheKey);
}

function cancelPendingTimelineCacheIngests(): void {
  pendingTimelineCacheIngestCancel?.();
  pendingTimelineCacheIngestCancel = null;
  pendingTimelineCacheIngests.clear();
}

function getSharedTimelineBase(
  cacheKey: string | null | undefined,
  localEvents: TimelineEvent[],
  maxEvents = MAX_MEMORY_EVENTS,
): TimelineEvent[] {
  if (!cacheKey) return localEvents;
  const shared = getCachedEvents(cacheKey);
  if (!shared || shared === localEvents) return localEvents;
  if (shared.length === 0) return localEvents;
  if (localEvents.length === 0) return shared;
  const effectiveMax = maxEvents === MAX_MEMORY_EVENTS
    ? retainedTimelineMergeLimit(shared, localEvents)
    : maxEvents;
  const merged = mergeTimelineEventsForWindow(shared, localEvents, effectiveMax);
  if (merged !== shared && merged !== localEvents) markTimelineHistoryReset(merged, true);
  return merged;
}

/**
 * Read a session's recent local history, falling back to the bare-sessionId key
 * when the serverId-scoped key is empty (scope drift / PR-4), and consolidating
 * the orphaned bare-key rows into the scoped key via `migrateRawToScoped`
 * (idempotent, NO delete — the prior impl deleted what it migrated). Shared by
 * the bootstrap load and the ↻ local reload so the read logic lives in one
 * place.
 *
 * Existence is determined by the actual events read (`getRecentEvents`), NOT by
 * `getLastSeqAndEpoch` — the two use different indexes (`session_ts` vs
 * `session_epoch_seq`), so a null cursor must never be treated as "no history".
 * The cursor is best-effort (index lookup, else derived from the read events).
 *
 * Phase 1 of local restore. Returns `rawAlreadyRead` so the caller knows
 * whether the bare key was already consumed here (the scoped-empty fallback);
 * a non-empty-scoped session still triggers a phase-2 raw merge that heals a
 * SPLIT across both keys (see `readRawSegment` / `mergeRawSegmentLater`).
 */
async function readLocalTimelineExact(
  db: TimelineDB,
  cacheKey: string,
  rawSessionId: string | undefined,
  limit: number,
): Promise<{
  stored: TimelineEvent[];
  cursor: { epoch: number; seq: number } | null;
}> {
  const stored = restoreTimelineSessionOwner(await db.getRecentEvents(cacheKey, { limit }), cacheKey, rawSessionId);
  const cursor = (await db.getLastSeqAndEpoch(cacheKey)) ?? deriveLocalCursor(stored);
  return { stored, cursor };
}

async function readLocalTimelineMerged(
  db: TimelineDB,
  cacheKey: string,
  ownerSessionId: string | undefined,
  limit: number,
  allowBareFallback = false,
): Promise<{
  stored: TimelineEvent[];
  cursor: { epoch: number; seq: number } | null;
  rawAlreadyRead: boolean;
  rawToMigrate: TimelineEvent[];
  scopedReadMigrationGen: number;
}> {
  const scopedReadMigrationGen = db.getMigrationGeneration?.(cacheKey) ?? 0;
  let stored = restoreTimelineSessionOwner(await db.getRecentEvents(cacheKey, { limit }), cacheKey, ownerSessionId);
  let rawAlreadyRead = false;
  let rawToMigrate: TimelineEvent[] = [];
  const rawSessionId = allowBareFallback && ownerSessionId && ownerSessionId !== cacheKey ? ownerSessionId : undefined;
  if (stored.length === 0 && rawSessionId) {
    rawAlreadyRead = true;
    await db.awaitPendingMigration?.(cacheKey);
    const rawStored = await db.getRecentEvents(rawSessionId, { limit });
    if (rawStored.length > 0) {
      stored = restoreTimelineSessionOwner(rawStored, cacheKey, rawSessionId);
      rawToMigrate = rawStored;
    } else {
      await db.awaitPendingMigration?.(cacheKey);
      if ((db.getMigrationGeneration?.(cacheKey) ?? 0) !== scopedReadMigrationGen) {
        // Concurrent in-place migration moved raw rows into cacheKey between our scoped read and raw read.
        stored = restoreTimelineSessionOwner(await db.getRecentEvents(cacheKey, { limit }), cacheKey, rawSessionId);
      }
    }
  }
  // Cursor: prefer the explicit index lookup; else derive from the read events.
  let cursor: { epoch: number; seq: number } | null = await db.getLastSeqAndEpoch(cacheKey);
  if (!cursor && rawSessionId) cursor = await db.getLastSeqAndEpoch(rawSessionId);
  if (!cursor) cursor = deriveLocalCursor(stored);
  return { stored, cursor, rawAlreadyRead, rawToMigrate, scopedReadMigrationGen };
}

/** Best-effort cursor (max epoch/seq) derived from a set of events. */
function deriveLocalCursor(events: TimelineEvent[]): { epoch: number; seq: number } | null {
  if (events.length === 0) return null;
  let epoch = 0;
  let seq = 0;
  for (const event of events) {
    if (event.epoch > epoch) epoch = event.epoch;
    if (event.seq > seq) seq = event.seq;
  }
  return { epoch, seq };
}

/** Pick the higher of two cursors (epoch, then seq); either may be null. */
function maxLocalCursor(
  a: { epoch: number; seq: number } | null,
  b: { epoch: number; seq: number } | null,
): { epoch: number; seq: number } | null {
  if (!a) return b;
  if (!b) return a;
  return (b.epoch > a.epoch || (b.epoch === a.epoch && b.seq > a.seq)) ? b : a;
}

/**
 * Phase 2 of local restore (split-key heal): read the bare-sessionId key,
 * restore the raw in-memory owner, and report events + cursor so the caller can
 * idempotently merge them. Used only when phase 1's scoped read was non-empty
 * (a session whose history is split across both keys). Read on its own so the
 * caller can run it fire-and-forget — it must never block the scoped first paint.
 */
async function readRawSegment(
  db: TimelineDB,
  rawSessionId: string,
  cacheKey: string,
  limit: number,
): Promise<{ rawStored: TimelineEvent[]; rawRestored: TimelineEvent[]; cursor: { epoch: number; seq: number } | null }> {
  const rawStored = await db.getRecentEvents(rawSessionId, { limit });
  const rawRestored = restoreTimelineSessionOwner(rawStored, cacheKey, rawSessionId);
  return { rawStored, rawRestored, cursor: deriveLocalCursor(rawRestored) };
}

export function __getSharedTimelineBaseForTests(
  cacheKey: string | null | undefined,
  localEvents: TimelineEvent[],
  maxEvents = MAX_MEMORY_EVENTS,
): TimelineEvent[] {
  return getSharedTimelineBase(cacheKey, localEvents, maxEvents);
}

function applyVerifiedCursorToCache(
  cacheKey: string | null | undefined,
  verifiedStored: readonly TimelineEvent[],
  effectiveCursor: { epoch: number; seq: number } | null,
): { epoch: number; seq: number } | undefined {
  if (!effectiveCursor) return undefined;
  const existingVerified = cacheKey ? verifiedCursorByCacheKey.get(cacheKey) : undefined;
  if (!existingVerified) {
    if (cacheKey && (effectiveCursor.epoch > 0 || effectiveCursor.seq > 0)) {
      setVerifiedCursor(cacheKey, {
        epoch: effectiveCursor.epoch,
        seq: effectiveCursor.seq,
        maxTs: getTimelineHistoryMaxTs(verifiedStored),
      });
    }
    return effectiveCursor;
  }
  if (existingVerified.epoch === effectiveCursor.epoch) {
    const bumped = maxLocalCursor(existingVerified, effectiveCursor);
    if (bumped) {
      if (cacheKey) {
        setVerifiedCursor(cacheKey, {
          epoch: bumped.epoch,
          seq: bumped.seq,
          maxTs: getTimelineHistoryMaxTs(verifiedStored),
        });
      }
      return bumped;
    }
  }
  return undefined;
}

export interface TimelinePrewarmTarget {
  serverId?: string | null;
  sessionId: string;
  externalRelayOrigin?: string | null;
}

/**
 * Populate in-memory timeline caches (`eventsCache` + `getTimelineStore`) from
 * IndexedDB for idle/other-server sessions before the user switches into them,
 * reading ONLY strictly scoped `cacheKey` rows (never falling back to un-owned
 * bare keys) and never touching `localStorage` or degraded DB connections.
 */
export async function prewarmTimelineCacheFromDb(
  targets: readonly TimelinePrewarmTarget[],
  options?: { limit?: number },
): Promise<number> {
  if (sharedDb.memoryOnly) return 0;
  const maxTargets = Math.max(1, options?.limit ?? DEFAULT_PREWARM_TARGET_LIMIT);
  const startGen = prewarmGeneration;
  const seenKeys = new Set<string>();
  const pendingTargets: { cacheKey: string; sessionId: string }[] = [];

  for (const target of targets) {
    if (pendingTargets.length >= maxTargets) break;
    const sessionId = target.sessionId?.trim();
    if (!sessionId) continue;
    const cacheKey = scopeCacheKey(scopeRelayServerId(target.serverId, target.externalRelayOrigin), sessionId);
    if (!cacheKey || seenKeys.has(cacheKey)) continue;
    seenKeys.add(cacheKey);
    if (isCacheKeyBlockedFromBarePromotion(cacheKey)) continue;
    const cached = getCachedEvents(cacheKey);
    if (cached && cached.some(isGuaranteedVisibleTimelineEvent)) continue;
    if (prewarmSettledEmptyKeys.has(cacheKey)) continue;
    pendingTargets.push({ cacheKey, sessionId });
  }

  let warmedCount = 0;
  for (const { cacheKey, sessionId } of pendingTargets) {
    if (startGen !== prewarmGeneration || sharedDb.memoryOnly) break;
    let task = prewarmInFlightByKey.get(cacheKey);
    if (!task) {
      task = (async () => {
        try {
          const { stored, cursor } = await readLocalTimelineExact(
            sharedDb,
            cacheKey,
            sessionId,
            MAX_MEMORY_EVENTS,
          );
          if (startGen !== prewarmGeneration || isCacheKeyBlockedFromBarePromotion(cacheKey, stored)) return false;
          const verifiedStored = filterVerifiedEventsForCursor(cacheKey, stored);
          if (verifiedStored.length === 0 || !verifiedStored.some(isGuaranteedVisibleTimelineEvent)) {
            if (!sharedDb.memoryOnly) prewarmSettledEmptyKeys.add(cacheKey);
            return false;
          }
          const effectiveCursor = verifiedStored.length < stored.length
            ? deriveLocalCursor(verifiedStored)
            : cursor;
          applyVerifiedCursorToCache(cacheKey, verifiedStored, effectiveCursor);
          const existing = getSharedTimelineBase(cacheKey, [], MAX_MEMORY_EVENTS);
          const merged = mergeTimelineEventsForWindow(existing, stored, retainedTimelineMergeLimit(existing));
          // Keep background prewarm strictly in RAM + Zustand store so we never
          // thrash or evict another session's synchronous localStorage snapshot.
          setCachedEvents(cacheKey, merged, { persistSnapshot: false });
          return true;
        } catch {
          return false;
        } finally {
          prewarmInFlightByKey.delete(cacheKey);
        }
      })();
      prewarmInFlightByKey.set(cacheKey, task);
    }
    if (await task) warmedCount += 1;
  }
  return warmedCount;
}

export interface TimelineSeedPrewarmTarget extends TimelinePrewarmTarget {
  accountUserId?: string | null;
}

const seedPrewarmInFlightByKey = new Map<string, Promise<boolean>>();

/**
 * Bounded RAM-only first-page HTTP timeline seed prewarm for unvisited online
 * aggregate tabs whose local IndexedDB cache has no visible events yet.
 * Never touches `localStorage` or IndexedDB so background prewarm cannot thrash
 * synchronous snapshots or block foreground rendering.
 */
export async function prewarmTimelineSeedsFromHttp(
  targets: readonly TimelineSeedPrewarmTarget[],
  options?: { limit?: number; pageSize?: number; timeoutMs?: number; signal?: AbortSignal },
): Promise<number> {
  const maxTargets = Math.max(1, Math.min(options?.limit ?? DEFAULT_PREWARM_TARGET_LIMIT, getMaxCachedSessions()));
  const pageSize = Math.max(1, Math.min(options?.pageSize ?? 40, 100));
  const timeoutMs = options?.timeoutMs ?? 2_500;
  const startGen = prewarmGeneration;
  const seenKeys = new Set<string>();
  const pendingTargets: { cacheKey: string; serverId: string; sessionId: string; accountUserId?: string | null; externalRelayOrigin?: string | null }[] = [];

  for (const target of targets) {
    if (pendingTargets.length >= maxTargets) break;
    const serverId = target.serverId?.trim();
    const sessionId = target.sessionId?.trim();
    if (!serverId || !sessionId) continue;
    const cacheKey = scopeCacheKey(scopeRelayServerId(serverId, target.externalRelayOrigin), sessionId);
    if (!cacheKey || seenKeys.has(cacheKey)) continue;
    seenKeys.add(cacheKey);
    if (isCacheKeyBlockedFromBarePromotion(cacheKey) || isCacheKeyIncognito(cacheKey)) continue;
    const cached = getCachedEvents(cacheKey);
    if (cached && cached.some(isGuaranteedVisibleTimelineEvent)) continue;
    pendingTargets.push({ cacheKey, serverId, sessionId, accountUserId: target.accountUserId, externalRelayOrigin: target.externalRelayOrigin });
  }

  let warmedCount = 0;
  for (const { cacheKey, serverId, sessionId, accountUserId, externalRelayOrigin } of pendingTargets) {
    if (startGen !== prewarmGeneration || options?.signal?.aborted) break;
    let task = seedPrewarmInFlightByKey.get(cacheKey);
    if (!task) {
      task = (async () => {
        try {
          const result = await fetchTimelineHistoryHttp(serverId, sessionId, {
            limit: pageSize,
            timeoutMs,
            ...(accountUserId !== undefined ? { accountUserId } : {}),
            ...(externalRelayOrigin ? { externalRelayOrigin } : {}),
          });
          if (!result || startGen !== prewarmGeneration || options?.signal?.aborted) return false;
          if (isCacheKeyBlockedFromBarePromotion(cacheKey) || isCacheKeyIncognito(cacheKey)) return false;
          const validEvents = filterAcceptedTimelineEvents(
            cacheKey,
            result.events.filter(
              (ev): ev is TimelineEvent => !!ev && typeof ev === 'object'
                && typeof (ev as TimelineEvent).eventId === 'string'
                && typeof (ev as TimelineEvent).sessionId === 'string'
                && typeof (ev as TimelineEvent).type === 'string'
                && typeof (ev as TimelineEvent).ts === 'number'
                && Number.isFinite((ev as TimelineEvent).ts),
            ),
          );
          if (validEvents.length === 0 || !validEvents.some(isGuaranteedVisibleTimelineEvent)) return false;
          const existing = getSharedTimelineBase(cacheKey, [], MAX_MEMORY_EVENTS);
          const merged = mergeTimelineEventsForWindow(existing, validEvents, retainedTimelineMergeLimit(existing));
          prewarmSettledEmptyKeys.delete(cacheKey);
          setCachedEvents(cacheKey, merged, { persistSnapshot: false });
          return true;
        } catch {
          return false;
        } finally {
          seedPrewarmInFlightByKey.delete(cacheKey);
        }
      })();
      seedPrewarmInFlightByKey.set(cacheKey, task);
    }
    if (await task) warmedCount += 1;
  }
  return warmedCount;
}

export function hasSynchronousTimelineSeed(
  serverId: string | null | undefined,
  sessionId: string | null | undefined,
  externalRelayOrigin?: string | null,
): boolean {
  if (!sessionId) return false;
  const cacheKey = scopeCacheKey(scopeRelayServerId(serverId, externalRelayOrigin), sessionId);
  const memCached = getCachedEvents(cacheKey);
  if (memCached && memCached.some(isGuaranteedVisibleTimelineEvent)) return true;
  if (isCacheKeyBlockedFromBarePromotion(cacheKey)) return false;
  return loadPersistedTimelineSnapshotWithFallback(cacheKey, sessionId, false).some(isGuaranteedVisibleTimelineEvent);
}

export function shouldPrehydrateBeforeServerSwitch(
  serverId: string | null | undefined,
  sessionId: string | null | undefined,
  externalRelayOrigin?: string | null,
): boolean {
  if (!serverId || !sessionId) return false;
  const cacheKey = scopeCacheKey(scopeRelayServerId(serverId, externalRelayOrigin), sessionId);
  if (isCacheKeyBlockedFromBarePromotion(cacheKey)) return false;
  if (sharedDb.memoryOnly) return false;
  if (prewarmSettledEmptyKeys.has(cacheKey)) return false;
  return !hasSynchronousTimelineSeed(serverId, sessionId, externalRelayOrigin);
}

export async function ensureTimelineSeededBeforeSwitch(
  serverId: string | null | undefined,
  sessionId: string | null | undefined,
  options?: { timeoutMs?: number; externalRelayOrigin?: string | null },
): Promise<boolean> {
  if (!serverId || !sessionId) return false;
  const externalRelayOrigin = options?.externalRelayOrigin;
  if (hasSynchronousTimelineSeed(serverId, sessionId, externalRelayOrigin)) return true;
  if (!shouldPrehydrateBeforeServerSwitch(serverId, sessionId, externalRelayOrigin)) return false;
  // Let healthy IDB reads finish within TimelineDB's own real open/transaction
  // bounds rather than cutting off prematurely on a 1.2s soft deadline.
  const hydrate = prewarmTimelineCacheFromDb([{ serverId, sessionId, externalRelayOrigin }], { limit: 1 }).then((count) => count > 0);
  if (options?.timeoutMs === undefined) {
    return await hydrate;
  }
  const timeoutMs = Math.max(50, options.timeoutMs);
  let timer: ReturnType<typeof setTimeout> | null = null;
  const bounded = Promise.race([
    hydrate,
    new Promise<boolean>((resolve) => {
      timer = setTimeout(() => resolve(false), timeoutMs);
    }),
  ]);
  try {
    return await bounded;
  } finally {
    if (timer) clearTimeout(timer);
  }
}

export function __resetTimelineCacheForTests(): void {
  prewarmGeneration += 1;
  timelineCacheEpoch += 1;
  prewarmInFlightByKey.clear();
  seedPrewarmInFlightByKey.clear();
  prewarmSettledEmptyKeys.clear();
  loadedRangesByCacheKey.clear();
  __resetLocalHistoryPruneStateForTests();
  signalWriteBatcher.cancel();
  cancelPendingTimelineCacheIngests();
  flushPendingTimelineSnapshotWrites();
  eventsCache.clear();
  verifiedCursorByCacheKey.clear();
  unverifiedLiveEventIdsByCacheKey.clear();
  for (const key of [...liveGapCatchupByCacheKey.keys()]) {
    deleteLiveGapCatchupEntry(key);
  }
  for (const key of [...staleIdleSelfHealByCacheKey.keys()]) {
    deleteStaleIdleSelfHealEntry(key);
  }
  staleCompactedOlderRequestIdsByCacheKey.clear();
  incognitoCacheState.clear();
  clearIncognitoTimelineRegistry();
  cacheListeners.clear();
  __resetTimelineStoresForTests();
  lastHttpBackfillResponseAt.clear();
  watchdogStateByCacheKey.clear();
  backgroundBackfillGateByCacheKey.clear();
  gapBackfillInFlight.clear();
  incompleteHoleHoldByCacheKey.clear();
  __resetTimelineGapsForTests();
  resetPendingOptimisticMemoryForTests();
}

export function __resetBackfillCooldownsForTests(): void {
  resetBackfillCooldowns();
}

export function __clearPersistedTimelineSnapshotsForTests(): void {
  clearPendingTimelineSnapshotWrites();
  clearPersistedPendingOptimisticForTests();
  try {
    const keys: string[] = [];
    for (let i = 0; i < localStorage.length; i++) {
      const key = localStorage.key(i);
      if (key?.startsWith(TIMELINE_SNAPSHOT_STORAGE_PREFIX)) keys.push(key);
    }
    for (const key of keys) localStorage.removeItem(key);
    const windowKeys: string[] = [];
    for (let i = 0; i < sessionStorage.length; i++) {
      const key = sessionStorage.key(i);
      if (key?.startsWith(TIMELINE_SNAPSHOT_STORAGE_PREFIX)) windowKeys.push(key);
    }
    for (const key of windowKeys) sessionStorage.removeItem(key);
  } catch {
    // ignore
  }
}

registerTimelineAccountCleanup(() => {
  __resetTimelineCacheForTests();
  __clearPersistedTimelineSnapshotsForTests();
  void sharedDb.clearAllForAccountCleanup();
});

function isHistoryCursorEligibleEvent(ev: TimelineEvent): boolean {
  if (!TIMELINE_HISTORY_CONTENT_TYPE_SET.has(ev.type)) return false;
  // Pending optimistic bubbles carry `ts = Date.now()` from the client clock —
  // exclude them so a skewed client clock can't accidentally filter out
  // legitimately-missed server events.
  // A local optimistic bubble stays in the timeline after the daemon receipt
  // (pending cleared) until its echo arrives, so it is excluded whether or not
  // it is still pending.
  if (ev.type === 'user.message'
    && ((ev as { payload?: { pending?: boolean } }).payload?.pending || isLocalOptimisticUserMessage(ev))) return false;
  return true;
}

/** Newest ts of any event a history cursor may anchor on (content events only, never optimistic bubbles). */
function getTimelineHistoryMaxTs(events: readonly TimelineEvent[]): number | undefined {
  let maxTs: number | undefined;
  for (const ev of events) {
    if (!isHistoryCursorEligibleEvent(ev)) continue;
    if (typeof ev.ts === 'number' && (maxTs === undefined || ev.ts > maxTs)) maxTs = ev.ts;
  }
  return maxTs;
}

function getTimelineHistoryAfterTs(events: TimelineEvent[]): number | undefined {
  const maxTs = getTimelineHistoryMaxTs(events);
  if (maxTs === undefined) return undefined;
  return Math.max(0, maxTs - TIMELINE_HISTORY_AFTER_TS_OVERLAP_MS);
}

function markUnverifiedLiveEvent(cacheKey: string, eventId: string): void {
  if (!cacheKey || !eventId) return;
  let set = unverifiedLiveEventIdsByCacheKey.get(cacheKey);
  if (!set) {
    set = new Set();
    unverifiedLiveEventIdsByCacheKey.set(cacheKey, set);
  }
  if (set.has(eventId)) set.delete(eventId);
  set.add(eventId);
  while (set.size > MAX_UNVERIFIED_LIVE_IDS) {
    const oldest = set.values().next().value;
    if (oldest === undefined) break;
    set.delete(oldest);
  }
}

function clearUnverifiedLiveEventsUpTo(
  cacheKey: string,
  maxTs?: number,
  coveredIds?: ReadonlySet<string>,
): void {
  const set = unverifiedLiveEventIdsByCacheKey.get(cacheKey);
  if (!set || set.size === 0) return;
  if (maxTs === undefined && !coveredIds) {
    unverifiedLiveEventIdsByCacheKey.delete(cacheKey);
    return;
  }
  const cached = getCachedEvents(cacheKey) ?? [];
  const tsById = new Map<string, number>();
  for (const ev of cached) tsById.set(ev.eventId, ev.ts);
  for (const id of [...set]) {
    if (coveredIds?.has(id)) {
      set.delete(id);
      continue;
    }
    const ts = tsById.get(id);
    if (maxTs !== undefined && ts !== undefined && ts <= maxTs) {
      set.delete(id);
    }
  }
  if (set.size === 0) unverifiedLiveEventIdsByCacheKey.delete(cacheKey);
}

function deriveVerifiedCursorFromEvents(
  events: readonly TimelineEvent[],
  excludeIds?: ReadonlySet<string>,
): VerifiedTimelineCursor | null {
  let maxEpoch = -1;
  let maxSeq = -1;
  const eligible: TimelineEvent[] = [];
  for (const event of events) {
    if (excludeIds?.has(event.eventId)) continue;
    if (isProvisionalTransportHistoryEvent(event) || isLocalOptimisticUserMessage(event)) continue;
    eligible.push(event);
    if (!Number.isFinite(event.epoch) || !Number.isFinite(event.seq)) continue;
    if (event.epoch < 0 || event.seq < 0) continue;
    if (event.epoch > maxEpoch || (event.epoch === maxEpoch && event.seq > maxSeq)) {
      maxEpoch = event.epoch;
      maxSeq = event.seq;
    }
  }
  if (maxEpoch < 0 || maxSeq < 0) return null;
  const maxTs = getTimelineHistoryMaxTs(eligible);
  return { epoch: maxEpoch, seq: maxSeq, ...(maxTs !== undefined ? { maxTs } : {}) };
}

function setVerifiedCursor(
  cacheKey: string,
  next: { epoch: number; seq: number; maxTs?: number },
  opts?: { allowEpochChange?: boolean },
): void {
  if (!cacheKey || !Number.isFinite(next.epoch) || !Number.isFinite(next.seq) || next.epoch < 0 || next.seq < 0) return;
  const existing = verifiedCursorByCacheKey.get(cacheKey);
  if (!existing) {
    verifiedCursorByCacheKey.set(cacheKey, { ...next });
    return;
  }
  if (existing.epoch === next.epoch) {
    const seq = Math.max(existing.seq, next.seq);
    const maxTs = next.maxTs !== undefined
      ? (existing.maxTs !== undefined ? Math.max(existing.maxTs, next.maxTs) : next.maxTs)
      : existing.maxTs;
    verifiedCursorByCacheKey.set(cacheKey, { epoch: next.epoch, seq, ...(maxTs !== undefined ? { maxTs } : {}) });
    return;
  }
  if (opts?.allowEpochChange) {
    const maxTs = next.maxTs !== undefined
      ? (existing.maxTs !== undefined ? Math.max(existing.maxTs, next.maxTs) : next.maxTs)
      : existing.maxTs;
    verifiedCursorByCacheKey.set(cacheKey, { epoch: next.epoch, seq: next.seq, ...(maxTs !== undefined ? { maxTs } : {}) });
  }
}

function advanceVerifiedCursorFromLiveEvent(cacheKey: string, event: TimelineEvent): boolean {
  if (!cacheKey) return false;
  if (!Number.isFinite(event.epoch) || !Number.isFinite(event.seq) || event.epoch <= 0 || event.seq < 0) {
    markUnverifiedLiveEvent(cacheKey, event.eventId);
    return false;
  }
  const cur = verifiedCursorByCacheKey.get(cacheKey);
  if (!cur || cur.epoch <= 0) {
    markUnverifiedLiveEvent(cacheKey, event.eventId);
    return false;
  }
  if (event.epoch !== cur.epoch) {
    markUnverifiedLiveEvent(cacheKey, event.eventId);
    return false;
  }
  if (event.seq <= cur.seq) {
    unverifiedLiveEventIdsByCacheKey.get(cacheKey)?.delete(event.eventId);
    if (isHistoryCursorEligibleEvent(event) && typeof event.ts === 'number' && Number.isFinite(event.ts)) {
      cur.maxTs = cur.maxTs === undefined ? event.ts : Math.max(cur.maxTs, event.ts);
    }
    return true;
  }
  if (event.seq === cur.seq + 1) {
    cur.seq = event.seq;
    unverifiedLiveEventIdsByCacheKey.get(cacheKey)?.delete(event.eventId);
    if (isHistoryCursorEligibleEvent(event) && typeof event.ts === 'number' && Number.isFinite(event.ts)) {
      cur.maxTs = cur.maxTs === undefined ? event.ts : Math.max(cur.maxTs, event.ts);
    }
    return true;
  }
  markUnverifiedLiveEvent(cacheKey, event.eventId);
  return false;
}

function filterVerifiedEventsForCursor(cacheKey: string | null | undefined, events: readonly TimelineEvent[]): TimelineEvent[] {
  const unverifiedIds = cacheKey ? unverifiedLiveEventIdsByCacheKey.get(cacheKey) : undefined;
  if (!unverifiedIds || unverifiedIds.size === 0) return events as TimelineEvent[];
  return events.filter((event) => !unverifiedIds.has(event.eventId));
}

export function __getTimelineHistoryAfterTsForTests(events: TimelineEvent[]): number | undefined {
  return getTimelineHistoryAfterTs(events);
}

/**
 * Cache keys still held by the snapshot bookkeeping.
 *
 * These maps pin events and timers independently of the events cache, so
 * eviction has to clear them too or it frees almost nothing.
 */
export function __getTimelineSnapshotBookkeepingKeysForTests(): string[] {
  return [...new Set([
    ...lastWrittenTimelineSnapshotFingerprints.keys(),
    ...pendingTimelineSnapshotTails.keys(),
    ...pendingTimelineSnapshotTimers.keys(),
  ])];
}

export function __getTimelineCacheKeysForTests(): string[] {
  return [...eventsCache.keys()];
}

export function __getTimelineCacheForTests(cacheKey: string): TimelineEvent[] | undefined {
  return eventsCache.get(cacheKey);
}

export function __getVerifiedTimelineCursorForTests(cacheKey: string): { epoch: number; seq: number; maxTs?: number } | undefined {
  const cursor = verifiedCursorByCacheKey.get(cacheKey);
  return cursor ? { ...cursor } : undefined;
}

export function __getUnverifiedLiveEventIdsForTests(cacheKey: string): string[] {
  return [...(unverifiedLiveEventIdsByCacheKey.get(cacheKey) ?? [])];
}

export function getCachedTimelineEvents(
  serverId: string | null | undefined,
  sessionId: string | null | undefined,
): TimelineEvent[] {
  if (!sessionId) return [];
  return getCachedEvents(scopeCacheKey(serverId, sessionId)) ?? [];
}

export function __setTimelineCacheForTests(cacheKey: string, events: TimelineEvent[]): void {
  loadedRangesByCacheKey.delete(cacheKey);
  setCachedEvents(cacheKey, events);
  unverifiedLiveEventIdsByCacheKey.delete(cacheKey);
  const derived = deriveVerifiedCursorFromEvents(events);
  if (derived) verifiedCursorByCacheKey.set(cacheKey, derived);
  else verifiedCursorByCacheKey.delete(cacheKey);
}

export function ingestTimelineEventForCache(
  event: TimelineEvent,
  serverId?: string | null,
  opts?: { live?: boolean; externalRelayOrigin?: string | null },
): void {
  const cacheServerId = scopeRelayServerId(serverId, opts?.externalRelayOrigin ?? null);
  const cacheKey = scopeCacheKey(cacheServerId, event.sessionId);
  if (shouldDropIncomingTimelineEvent(cacheKey, event)) return;
  let persistVerified = true;
  if (opts?.live === true || verifiedCursorByCacheKey.has(cacheKey)) {
    const liveVerified = advanceVerifiedCursorFromLiveEvent(cacheKey, event);
    if (opts?.live === true && !liveVerified) {
      persistVerified = false;
    }
  } else if (
    !isProvisionalTransportHistoryEvent(event)
    && !isLocalOptimisticUserMessage(event)
    && Number.isFinite(event.epoch)
    && Number.isFinite(event.seq)
    && event.epoch >= 0
    && event.seq >= 0
  ) {
    setVerifiedCursor(cacheKey, {
      epoch: event.epoch,
      seq: event.seq,
      ...(isHistoryCursorEligibleEvent(event) && typeof event.ts === 'number' && Number.isFinite(event.ts)
        ? { maxTs: event.ts }
        : {}),
    });
  }
  if (isIncognitoSession(event.payload)) {
    const state = incognitoCacheState.get(cacheKey);
    if (!state || state.mode !== 'incognito' || event.sessionInstanceId || event.runtimeEpoch) {
      registerIncognitoTimelineSession(cacheServerId, event.sessionId, {
        ...(event.sessionInstanceId ? { sessionInstanceId: event.sessionInstanceId } : {}),
        ...(event.runtimeEpoch ? { runtimeEpoch: event.runtimeEpoch } : {}),
      });
    }
  }
  if (shouldFrameCoalesceTimelineEvent(event)) {
    queueTimelineCacheIngest(cacheKey, event);
    return;
  }
  dropPendingTimelineCacheIngest(cacheKey, event.eventId);
  const existing = getCachedEvents(cacheKey) ?? [];
  const merged = mergeTimelineEventsForWindow(existing, [event], retainedTimelineMergeLimit(existing));
  extendLoadedRangesForIngestedEvent(cacheKey, event.ts);
  if (merged !== existing) setCachedEvents(cacheKey, merged);
  if (persistVerified) {
    persistTimelineEvents(cacheKey, [event]);
  }
}

export interface UseTimelineResult {
  events: TimelineEvent[];
  loading: boolean;
  /** True while gap-filling after a cache hit — content is visible but may be stale */
  refreshing: boolean;
  /** Structured history-fetch progress shown under the ctx bar while history is loading. */
  historyStatus: TimelineHistoryStatus;
  /** True while loading older events via backward pagination */
  loadingOlder: boolean;
  /** False when backward pagination returned 0 events (no more history to load) */
  hasOlderHistory: boolean;
  /** Immediately inject a pending user message (optimistic UI).
   *  Pass `commandId` to let command.ack and the real user.message echo reconcile
   *  deterministically; attachments are preserved on the pending bubble so the
   *  user sees exactly what was sent; `resendExtra` is stashed (non-enumerable
   *  to the daemon) so the retry path can replay the original command. */
  addOptimisticUserMessage: (
    text: string,
    commandId?: string,
    opts?: {
      attachments?: Array<Record<string, unknown>>;
      resendExtra?: Record<string, unknown>;
      /** Keep a manually appended message visible while queue authority still
       * reports it as pending. The authoritative user.message echo remains the
       * only success settlement; explicit append rejection removes it. */
      queueAppend?: boolean;
    },
  ) => void;
  /** Flip a pending optimistic message to failed state (red "!") keyed by commandId. */
  markOptimisticFailed: (commandId: string, error?: string) => void;
  /** Remove an optimistic message by commandId (used by retry before re-sending). */
  removeOptimisticMessage: (commandId: string) => void;
  /** Update a failed optimistic message in place for retry with a fresh commandId. */
  retryOptimisticMessage: (
    oldCommandId: string,
    newCommandId: string,
    text: string,
    opts?: {
      attachments?: Array<Record<string, unknown>>;
      resendExtra?: Record<string, unknown>;
    },
  ) => void;
  /** Load older events before the earliest currently loaded event. */
  loadOlderEvents: () => void;
  /**
   * The hole between this window's stale local cache and the newest messages it has already shown, while
   * it is still being filled newest→oldest (null when there is none). `lowerTs` is exclusive: the newest
   * cached event; `upperTs` is where the stitched newest block begins (null = not known yet).
   */
  historyGap: TimelineGap | null;
  /** Explicit user-triggered sync for THIS session (the chat ↻ button):
   *  visible (shows the refreshing overlay), force (works even when this hook
   *  isn't the active session, e.g. a visible sub-session card/window), and
   *  no cooldown. Unlike the global `requestActiveTimelineRefresh`, this is
   *  per-session and surfaces visible feedback. */
  forceRefresh: () => void;
  /** Load a bounded window around a PostgreSQL-pinned message into the local
   * timeline, so ChatView can reveal and scroll to an event older than the
   * current in-memory tail. */
  loadMessageContext: (
    eventId: string | null,
    eventTs: number,
    options?: { shouldCommit?: () => boolean; allowTimestampFallback?: boolean },
  ) => Promise<boolean>;
  /** Proven contiguous timestamp ranges when disjoint context windows have been merged. */
  loadedTimelineRanges?: readonly LoadedTimelineRange[];
}

export interface UseTimelineOptions {
  incognito?: boolean;
  /** External relay origin owning this timeline (defaults to `ws.getExternalRelayOrigin()`). */
  externalRelayOrigin?: string | null;
  /**
   * Only the active timeline should trigger opportunistic HTTP
   * backfills. Inactive mounted timelines still stay warm via cache + WS
   * events, but they must not hammer `/timeline/history/full`.
   */
  isActiveSession?: boolean;
  /**
   * Presentation visibility. Visible inactive timelines stay subscribed and
   * remain eligible for explicit per-session refresh, but a global browser
   * resume only refreshes the focused/active timeline. This prevents a lock
   * screen resume from creating one HTTP/IDB recovery job per open window.
   * Defaults to `isActiveSession` for back-compat.
   */
  isVisible?: boolean;
  /**
   * This hook backs a real chat surface (main pane, floating window, or pinned
   * panel), not a passive card preview. A visible surface must bootstrap its
   * own history even when another window currently owns keyboard focus.
   *
   * Kept opt-in so a wall of SubSessionCard previews cannot fan out one daemon
   * and HTTP history request per card after a reload.
   */
  bootstrapWhenVisible?: boolean;
  /**
   * Shell/script process sessions have no chat timeline. When disabled, the
   * hook stays idle and skips daemon/HTTP/text-tail history work entirely.
   */
  disableHistory?: boolean;
  /**
   * Session-list state from the daemon. This is an independent authority from
   * the timeline stream and lets a pane self-heal when it missed the terminal
   * tool/result/idle frames but the daemon already reports the session idle.
   */
  authoritativeSessionState?: string;
  /**
   * Browser- or daemon-observed timestamp proving the authoritative session
   * settled into a non-running state. Used with `authoritativeSessionState`
   * so stale timeline activity before `authoritativeIdleAt` triggers recovery
   * while newer turns (`lastEventTs > authoritativeIdleAt`) are never suppressed.
   */
  authoritativeIdleAt?: number | null;
  /** Desired live timeline delivery for this presentation. Active/on-screen views use full; hidden cards use summary. */
  subscriptionMode?: import('@shared/timeline-protocol.js').TimelineSubscriptionMode;
  /** Optional session instance identity for live usage-store fencing across restarts. */
  sessionInstanceId?: string | null;
  /** Optional runtime epoch for live usage-store fencing across restarts. */
  runtimeEpoch?: string | number | null;
}

export type TimelineHistoryPhase = 'idle' | 'bootstrap' | 'refresh' | 'older';
/**
 * `empty` is distinct from `done`: the local-cache step finishing tells you
 * nothing about whether it produced anything. Reporting a bare "done" for a
 * cold device rendered a ✓ next to a blank chat, which reads as "your history
 * is cached but we refuse to show it" instead of "this device has no copy yet".
 */
export type TimelineHistoryStepState = 'pending' | 'running' | 'done' | 'empty' | 'offline' | 'skipped';
export type TimelineHistoryStepKey = 'cache' | 'textTail' | 'daemon' | 'http' | 'older';
export type TimelineHistoryResponseState = 'ok' | 'empty' | 'partial' | 'deferred' | 'canceled' | 'error' | 'detail';

export interface TimelineHistoryResponseNotice {
  state: TimelineHistoryResponseState;
  i18nKey: string;
  localizedMessage: string;
  recoverable: boolean;
  errorReason?: string;
  source?: string;
  payloadBytes?: number;
  payloadTruncated?: boolean;
  hasMore?: boolean;
  cursorReset?: boolean;
}

export interface TimelineHistoryStatus {
  phase: TimelineHistoryPhase;
  steps: Record<TimelineHistoryStepKey, TimelineHistoryStepState>;
  /**
   * How many events each step actually produced.
   *
   * A bare ✓ only says the step ran. When the local cache reports success next
   * to an empty chat, the count is the difference between "there is nothing
   * stored on this device" and "something is stored but is not reaching the
   * view" — which is otherwise indistinguishable from the UI.
   */
  counts: Partial<Record<TimelineHistoryStepKey, number>>;
  response: TimelineHistoryResponseNotice | null;
}

export function createIdleHistoryStatus(): TimelineHistoryStatus {
  return {
    phase: 'idle',
    steps: {
      cache: 'skipped',
      textTail: 'skipped',
      daemon: 'skipped',
      http: 'skipped',
      older: 'skipped',
    },
    counts: {},
    response: null,
  };
}

function createBootstrapHistoryStatus(opts: {
  canHttp: boolean;
  /** True when mount-time seed already populated `events`; flips `cache` to 'done'. */
  cacheSeeded?: boolean;
  /**
   * Local-restore count for this status, when known.
   *
   * Set by the bootstrap effect only. The mount-time seed deliberately does NOT
   * pass it: an idle reset lands between that first status and settle, so the
   * value was never observable and no test could hold it.
   */
  cacheCount?: number;
}): TimelineHistoryStatus {
  return {
    phase: 'bootstrap',
    steps: {
      cache: opts.cacheSeeded ? 'done' : 'running',
      textTail: 'skipped',
      // `skipped` would claim the daemon fetch will never happen. On a cold
      // start the socket is usually still connecting, and the bootstrap effect
      // re-runs once it is up — so the fetch is pending, not skipped. Reporting
      // it terminal made every step look settled, which is what let the view
      // show "no messages" while the history was still on its way.
      daemon: 'pending',
      http: opts.canHttp ? 'pending' : 'skipped',
      older: 'skipped',
    },
    counts: opts.cacheCount === undefined ? {} : { cache: opts.cacheCount },
    response: null,
  };
}

type TimelineProtocolServerMessage = Extract<
  ServerMessage,
  {
    type:
      | typeof TIMELINE_MESSAGES.HISTORY
      | typeof TIMELINE_MESSAGES.REPLAY
      | typeof TIMELINE_MESSAGES.PAGE
      | typeof TIMELINE_MESSAGES.DETAIL;
  }
>;

type TimelineEventsServerMessage = Extract<
  ServerMessage,
  {
    type:
      | typeof TIMELINE_MESSAGES.HISTORY
      | typeof TIMELINE_MESSAGES.REPLAY
      | typeof TIMELINE_MESSAGES.PAGE;
  }
>;

const TIMELINE_NOTICE_FALLBACKS: Record<string, string> = {
  'chat.timelineStatus.ok': 'History updated',
  'chat.timelineStatus.empty': 'No earlier timeline events',
  'chat.timelineStatus.partial': 'Timeline loaded partially',
  'chat.timelineStatus.deferred': 'Timeline is still being prepared',
  'chat.timelineStatus.canceled': 'Timeline request was canceled',
  'chat.timelineStatus.payloadTruncated': 'Timeline was shortened for faster loading',
  'chat.timelineStatus.cursorReset': 'Timeline position changed; refresh history',
  'chat.timelineStatus.queueFull': 'Timeline worker is busy',
  'chat.timelineStatus.deadlineExceeded': 'Timeline request timed out',
  'chat.timelineStatus.timeout': 'Timeline worker timed out',
  'chat.timelineStatus.unavailable': 'Timeline history is unavailable',
  'chat.timelineStatus.projectionUnavailable': 'Timeline index is unavailable',
  'chat.timelineStatus.malformedRequest': 'Timeline request was invalid',
  'chat.timelineStatus.internalError': 'Timeline history failed',
  'chat.timelineStatus.detailMissing': 'Timeline detail is no longer available',
  'chat.timelineStatus.detailExpired': 'Timeline detail expired',
  'chat.timelineStatus.detailUnauthorized': 'Timeline detail is unavailable for this session',
  'chat.timelineStatus.detailOversized': 'Timeline detail is too large',
  'chat.timelineStatus.detailMalformed': 'Timeline detail request was invalid',
  'chat.timelineStatus.detailEpochMismatch': 'Timeline detail expired after restart',
  'chat.timelineStatus.detailGenerationMismatch': 'Timeline detail expired after refresh',
  'chat.timelineStatus.detailHydrated': 'Timeline detail loaded',
  'chat.timelineStatus.pageCursorReset': 'Timeline page expired; refresh history',
  'chat.timelineStatus.pageMalformed': 'Timeline page request was invalid',
  'chat.timelineStatus.error': 'Timeline history failed',
};

function localizedTimelineNotice(key: string): string {
  const fallback = TIMELINE_NOTICE_FALLBACKS[key] ?? TIMELINE_NOTICE_FALLBACKS['chat.timelineStatus.error']!;
  const value = i18next.t(key, fallback);
  return typeof value === 'string' && value.trim() ? value : fallback;
}

function getTimelineEvents(msg: TimelineProtocolServerMessage): TimelineEvent[] {
  return 'events' in msg && Array.isArray(msg.events) ? msg.events : [];
}

function hasExplicitTimelineOutcome(msg: TimelinePayloadMetadata): boolean {
  return msg.status !== undefined
    || msg.errorReason !== undefined
    || msg.payloadTruncated !== undefined
    || msg.cursorReset === true;
}

function getTimelineNoticeKey(msg: TimelinePayloadMetadata, state: TimelineHistoryResponseState): string {
  const reason = msg.errorReason;
  if (reason === TIMELINE_HISTORY_ERROR_REASONS.QUEUE_FULL) return 'chat.timelineStatus.queueFull';
  if (reason === TIMELINE_HISTORY_ERROR_REASONS.DEADLINE_EXCEEDED) return 'chat.timelineStatus.deadlineExceeded';
  if (reason === TIMELINE_HISTORY_ERROR_REASONS.REQUEST_CANCELED) return 'chat.timelineStatus.canceled';
  if (reason === TIMELINE_HISTORY_ERROR_REASONS.TIMEOUT) return 'chat.timelineStatus.timeout';
  if (
    reason === TIMELINE_HISTORY_ERROR_REASONS.UNAVAILABLE
    || reason === TIMELINE_HISTORY_ERROR_REASONS.CRASHED
    || reason === TIMELINE_HISTORY_ERROR_REASONS.SHUTDOWN
  ) return 'chat.timelineStatus.unavailable';
  if (reason === TIMELINE_HISTORY_ERROR_REASONS.PROJECTION_UNAVAILABLE) return 'chat.timelineStatus.projectionUnavailable';
  if (reason === TIMELINE_REQUEST_ERROR_REASONS.MALFORMED_REQUEST) return 'chat.timelineStatus.malformedRequest';
  if (reason === TIMELINE_DETAIL_ERROR_REASONS.MISSING) return 'chat.timelineStatus.detailMissing';
  if (reason === TIMELINE_DETAIL_ERROR_REASONS.EXPIRED) return 'chat.timelineStatus.detailExpired';
  if (reason === TIMELINE_DETAIL_ERROR_REASONS.UNAUTHORIZED) return 'chat.timelineStatus.detailUnauthorized';
  if (reason === TIMELINE_DETAIL_ERROR_REASONS.OVERSIZED) return 'chat.timelineStatus.detailOversized';
  if (reason === TIMELINE_DETAIL_ERROR_REASONS.MALFORMED) return 'chat.timelineStatus.detailMalformed';
  if (reason === TIMELINE_DETAIL_ERROR_REASONS.EPOCH_MISMATCH) return 'chat.timelineStatus.detailEpochMismatch';
  if (reason === TIMELINE_DETAIL_ERROR_REASONS.GENERATION_MISMATCH) return 'chat.timelineStatus.detailGenerationMismatch';
  if (reason === TIMELINE_PAGE_ERROR_REASONS.CURSOR_RESET) return 'chat.timelineStatus.pageCursorReset';
  if (reason === TIMELINE_PAGE_ERROR_REASONS.MALFORMED) return 'chat.timelineStatus.pageMalformed';
  if (reason === TIMELINE_HISTORY_ERROR_REASONS.INTERNAL_ERROR || reason === TIMELINE_DETAIL_ERROR_REASONS.INTERNAL_ERROR || reason === TIMELINE_PAGE_ERROR_REASONS.INTERNAL_ERROR) {
    return 'chat.timelineStatus.internalError';
  }
  if (state === 'deferred') return 'chat.timelineStatus.deferred';
  if (state === 'canceled') return 'chat.timelineStatus.canceled';
  if (msg.cursorReset) return 'chat.timelineStatus.cursorReset';
  if (msg.payloadTruncated) return 'chat.timelineStatus.payloadTruncated';
  if (state === 'detail') return 'chat.timelineStatus.detailHydrated';
  if (state === 'partial') return 'chat.timelineStatus.partial';
  if (state === 'empty') return 'chat.timelineStatus.empty';
  if (state === 'ok') return 'chat.timelineStatus.ok';
  return 'chat.timelineStatus.error';
}

function getTimelineResponseState(
  msg: TimelineProtocolServerMessage,
): TimelineHistoryResponseState {
  if (
    msg.status === TIMELINE_RESPONSE_STATUS.CANCELED
    || msg.errorReason === TIMELINE_HISTORY_ERROR_REASONS.REQUEST_CANCELED
  ) {
    return 'canceled';
  }
  if (msg.status === TIMELINE_RESPONSE_STATUS.ERROR || msg.errorReason) return 'error';
  if (msg.status === TIMELINE_RESPONSE_STATUS.DEFERRED) return 'deferred';
  if (msg.status === TIMELINE_RESPONSE_STATUS.PARTIAL || msg.payloadTruncated) return 'partial';
  if (msg.type === TIMELINE_MESSAGES.DETAIL) return 'detail';
  return getTimelineEvents(msg).length === 0 ? 'empty' : 'ok';
}

function createTimelineHistoryResponseNotice(msg: TimelineProtocolServerMessage): TimelineHistoryResponseNotice {
  const state = getTimelineResponseState(msg);
  const i18nKey = getTimelineNoticeKey(msg, state);
  return {
    state,
    i18nKey,
    localizedMessage: localizedTimelineNotice(i18nKey),
    recoverable: msg.recoverable === true,
    errorReason: msg.errorReason,
    source: typeof msg.source === 'string' ? msg.source : undefined,
    payloadBytes: msg.actualPayloadBytes ?? msg.payloadBytes,
    payloadTruncated: msg.payloadTruncated,
    hasMore: msg.hasMore,
    cursorReset: msg.cursorReset,
  };
}

/**
 * Exposed for the production-chain regression: a daemon history frame must be
 * classified here exactly as it is at runtime, so the test cannot pass against
 * a re-implementation of the rule it is meant to protect.
 */
export function __shouldRetryTimelineHistoryResponseForTests(
  msg: TimelineEventsServerMessage,
  hasRenderedEvents: boolean,
): boolean {
  return shouldRetryTimelineHistoryResponse(msg, hasRenderedEvents);
}

function shouldRetryTimelineHistoryResponse(msg: TimelineEventsServerMessage, hasRenderedEvents: boolean): boolean {
  if (getTimelineEvents(msg).length > 0 || hasRenderedEvents) return false;
  if (msg.recoverable === true) return true;
  // Defense-in-depth: when the server is silent about `recoverable` (older
  // bridge/daemon that hasn't picked up the commit-42dfabec fix), fall back
  // to a shared allow-list of `errorReason`s that we know are transient
  // (queue_full, deadline_exceeded, timeout, unavailable). The allow-list
  // lives in `shared/timeline-history-errors.ts` so server and client agree.
  // We do NOT apply this when `recoverable === false` is explicit — that is
  // a positive "don't retry" signal from a server that has thought about it.
  if (msg.recoverable === undefined
    && msg.errorReason
    && isRecoverableTimelineRequestErrorReason(msg.errorReason)) return true;
  return !hasExplicitTimelineOutcome(msg);
}

function getOlderTimelineCursor(msg: TimelineEventsServerMessage): TimelineCursor | null {
  const cursor = msg.nextCursor;
  if (!cursor || typeof cursor !== 'object') return null;
  if (cursor.direction !== TIMELINE_CURSOR_DIRECTIONS.OLDER) return null;
  return typeof cursor.beforeTs === 'number' ? cursor : null;
}

/**
 * Return a stable identity for a paging cursor.  A summary projection may
 * legitimately filter every event from a page while preserving the original
 * paging metadata; if a buggy/old server repeats that cursor, the client must
 * not turn the empty page into an unbounded request loop.
 */
function timelineCursorKey(cursor: TimelineCursor): string {
  return JSON.stringify([
    cursor.direction,
    cursor.epoch,
    cursor.afterSeq ?? null,
    cursor.beforeTs ?? null,
    cursor.afterTs ?? null,
  ]);
}

/** Exposed for the pagination regression test; production uses the same key. */
function shouldRequestNewerTimelineCursor(
  previousCursorKey: string | null,
  nextCursor: TimelineCursor,
): boolean {
  return previousCursorKey !== timelineCursorKey(nextCursor);
}

export function __shouldRequestNewerTimelineCursorForTests(
  previousCursorKey: string | null,
  nextCursor: TimelineCursor,
): boolean {
  return shouldRequestNewerTimelineCursor(previousCursorKey, nextCursor);
}

function hasStructuredOlderPage(msg: TimelineEventsServerMessage): boolean {
  return msg.hasMore === true && getOlderTimelineCursor(msg) !== null;
}

function buildFallbackOlderCursor(events: readonly TimelineEvent[], epoch: number): TimelineCursor | null {
  let earliest: TimelineEvent | null = null;
  for (const event of events) {
    if (typeof event.ts !== 'number' || !Number.isFinite(event.ts)) continue;
    if (!earliest || event.ts < earliest.ts) earliest = event;
  }
  if (!earliest) return null;
  return {
    epoch: epoch > 0 ? epoch : earliest.epoch,
    beforeTs: earliest.ts,
    direction: TIMELINE_CURSOR_DIRECTIONS.OLDER,
  };
}

function supportsTimelineProtocol(ws: WsClient): boolean {
  const method = (ws as { supportsTimelineProtocolRevision?: (minRevision?: number) => boolean }).supportsTimelineProtocolRevision;
  return typeof method === 'function' && method.call(ws, TIMELINE_PROTOCOL_REVISION);
}

const TIMELINE_DETAIL_FIELD_PATH_SET = new Set<string>(TIMELINE_DETAIL_FIELD_PATHS);

function isTimelineRecord(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === 'object' && !Array.isArray(value);
}

function isAllowedTimelineDetailFieldPath(fieldPath: unknown): fieldPath is TimelineDetailFieldPath {
  return typeof fieldPath === 'string'
    && TIMELINE_DETAIL_FIELD_PATH_SET.has(fieldPath)
    && !fieldPath.split('.').some((part) => part === '__proto__' || part === 'prototype' || part === 'constructor');
}

function detailRefsForEvent(event: TimelineEvent): Array<Record<string, unknown>> {
  const refs = [
    event.payload.detailRefs,
    (event as unknown as Record<string, unknown>).detailRefs,
  ];
  for (const refsValue of refs) {
    if (Array.isArray(refsValue)) return refsValue.filter((ref): ref is Record<string, unknown> => !!ref && typeof ref === 'object' && !Array.isArray(ref));
  }
  return [];
}

function timelineDetailValue(msg: Extract<TimelineProtocolServerMessage, { type: typeof TIMELINE_MESSAGES.DETAIL }>): unknown {
  if ('value' in msg) return msg.value;
  if ('content' in msg) return msg.content;
  if ('detail' in msg) return msg.detail;
  return undefined;
}

function hasMatchingDetailRef(
  event: TimelineEvent,
  msg: Extract<TimelineProtocolServerMessage, { type: typeof TIMELINE_MESSAGES.DETAIL }>,
  fieldPath: TimelineDetailFieldPath,
): boolean {
  const refs = detailRefsForEvent(event);
  if (refs.length === 0) return false;
  return refs.some((ref) => {
    if (typeof msg.detailId === 'string' && ref.detailId !== msg.detailId) return false;
    if (typeof ref.eventId === 'string' && ref.eventId !== event.eventId) return false;
    return ref.fieldPath === fieldPath;
  });
}

function withoutHydratedDetailRef(
  refsValue: unknown,
  msg: Extract<TimelineProtocolServerMessage, { type: typeof TIMELINE_MESSAGES.DETAIL }>,
  fieldPath: TimelineDetailFieldPath,
): unknown {
  if (!Array.isArray(refsValue)) return refsValue;
  return refsValue.filter((ref) => {
    if (!ref || typeof ref !== 'object' || Array.isArray(ref)) return true;
    const record = ref as Record<string, unknown>;
    if (record.fieldPath !== fieldPath) return true;
    if (typeof msg.detailId === 'string' && record.detailId !== msg.detailId) return true;
    return false;
  });
}

function hydrateTimelineDetailEvent(
  events: TimelineEvent[],
  msg: Extract<TimelineProtocolServerMessage, { type: typeof TIMELINE_MESSAGES.DETAIL }>,
): TimelineEvent[] {
  if (msg.status !== TIMELINE_RESPONSE_STATUS.OK) return events;
  if (typeof msg.eventId !== 'string') return events;
  if (!isAllowedTimelineDetailFieldPath(msg.fieldPath)) return events;

  const idx = events.findIndex((event) => event.eventId === msg.eventId);
  if (idx < 0) return events;
  const existing = events[idx]!;
  if (msg.sessionName && existing.sessionId !== msg.sessionName) return events;
  if (!hasMatchingDetailRef(existing, msg, msg.fieldPath)) return events;

  const value = timelineDetailValue(msg);
  const payload: Record<string, unknown> = { ...existing.payload };
  if (msg.fieldPath === SHARED_TIMELINE_DETAIL_FIELD_PATHS.PAYLOAD_TEXT) payload.text = value;
  else if (msg.fieldPath === SHARED_TIMELINE_DETAIL_FIELD_PATHS.PAYLOAD_OUTPUT) payload.output = value;
  else if (msg.fieldPath === SHARED_TIMELINE_DETAIL_FIELD_PATHS.PAYLOAD_ERROR) payload.error = value;
  else if (msg.fieldPath === SHARED_TIMELINE_DETAIL_FIELD_PATHS.PAYLOAD_DETAIL_OUTPUT) {
    const detail = isTimelineRecord(payload.detail) ? { ...payload.detail } : {};
    detail.output = value;
    payload.detail = detail;
  } else {
    return events;
  }
  payload.completeness = 'hydrated';
  payload.detailRefs = withoutHydratedDetailRef(payload.detailRefs, msg, msg.fieldPath);
  if (Array.isArray(payload.detailRefs) && payload.detailRefs.length === 0) delete payload.detailRefs;

  const updatedEvent = { ...existing, payload };
  const next = [...events];
  next[idx] = preferTimelineEvent(existing, updatedEvent);
  return next[idx] === existing ? events : next;
}

export function useTimeline(
  sessionId: string | null,
  rawWs: WsClient | null,
  serverId?: string | null,
  options?: UseTimelineOptions,
): UseTimelineResult {
  // Hard target fence: never subscribe, request history, register listeners, or
  // read relay/account metadata from a WsClient that targets a different server
  // or external relay origin.
  const ws = rawWs && doesWsMatchTarget(rawWs, serverId, options?.externalRelayOrigin)
    ? rawWs
    : null;
  // IDB + memory cache key: scope by (relayOrigin, serverId) to prevent cross-relay
  // and cross-server pollution when distinct relays/servers share the same IDs (e.g. srv-1 / deck_cd_brain).
  // Primary relay keeps its existing serverId-scoped key unchanged for upgrade compatibility.
  const externalRelayOrigin = options?.externalRelayOrigin !== undefined
    ? (options.externalRelayOrigin ? normalizeRelayOrigin(options.externalRelayOrigin) : null)
    : (ws?.getExternalRelayOrigin?.() ?? null);
  const cacheServerId = scopeRelayServerId(serverId, externalRelayOrigin);
  const cacheKey = sessionId ? scopeCacheKey(cacheServerId, sessionId) : sessionId;
  if (cacheKey && sessionId) {
    if (options?.incognito === true) registerIncognitoTimelineSession(cacheServerId, sessionId);
    else if (options?.incognito === false) registerNormalTimelineSession(cacheServerId, sessionId);
  }
  const isIncognito = !!(options?.incognito || (cacheKey && isCacheKeyIncognito(cacheKey)));
  const isActiveSession = options?.isActiveSession ?? true;
  const isVisible = options?.isVisible ?? isActiveSession;
  const subscriptionMode = options?.subscriptionMode ?? (isActiveSession || isVisible ? 'full' : 'summary');
  const bootstrapWhenVisible = options?.bootstrapWhenVisible ?? false;
  const shouldBootstrapVisibleHistory = isActiveSession || (bootstrapWhenVisible && isVisible);
  const disableHistory = options?.disableHistory ?? false;
  const authoritativeSessionState = options?.authoritativeSessionState;
  const authoritativeIdleAt = options?.authoritativeIdleAt;
  const wsConnected = !!ws?.connected;
  const disableHistoryRef = useRef(disableHistory);
  disableHistoryRef.current = disableHistory;
  const authoritativeSessionStateRef = useRef(authoritativeSessionState);
  authoritativeSessionStateRef.current = authoritativeSessionState;
  const authoritativeIdleAtRef = useRef(authoritativeIdleAt);
  authoritativeIdleAtRef.current = authoritativeIdleAt;
  const activeWsRef = useRef(ws);
  activeWsRef.current = ws;
  const usageSessionIdRef = useRef(sessionId);
  usageSessionIdRef.current = sessionId;
  const usageServerIdRef = useRef(serverId);
  usageServerIdRef.current = serverId;
  const usageRelayOriginRef = useRef(externalRelayOrigin);
  usageRelayOriginRef.current = externalRelayOrigin;
  const sessionInstanceIdRef = useRef(options?.sessionInstanceId ?? null);
  sessionInstanceIdRef.current = options?.sessionInstanceId ?? null;
  const runtimeEpochRef = useRef(options?.runtimeEpoch ?? null);
  runtimeEpochRef.current = options?.runtimeEpoch ?? null;
  const blockedStaleUsageEventsRef = useRef<TimelineEvent[] | null>(null);
  const cacheKeyRef = useRef(cacheKey);
  const timelineSubscriptionOwnerRef = useRef<symbol>(Symbol('timeline-subscription'));
  const previousSubscriptionModeRef = useRef<typeof subscriptionMode | null>(null);
  cacheKeyRef.current = cacheKey;
  // ── Synchronous cache seed at first render ─────────────────────────────
  // The bootstrap effect that hits memCache / localStorage / IDB runs AFTER
  // the first paint, so a fresh `useTimeline` mount paints with `events=[]`
  // before the cache-hit `setEvents` lands. On mobile that "blank → flash
  // of messages" gap was visible enough that the user reported the local
  // cache as "not instant" even though it was hitting the snapshot.
  //
  // To collapse the gap we read the synchronous caches inside `useState`
  // initializers — they run exactly once per mount, before the first
  // render commits, so the first paint already shows whatever the memCache
  // (module-level) or the localStorage tail holds. Async sources (IDB,
  // daemon WS) are still surfaced by the bootstrap effect.
  const [events, setEvents] = useState<TimelineEvent[]>(() => {
    if (!cacheKey) return markTimelineHistoryReset([]);
    // Never fall back to a bare sessionId snapshot on initial mount when serverId is already scoped;
    // bare-key promotion is only allowed for a single mounted hook transitioning bare -> scoped.
    const seed = loadSynchronousTimelineSeed(cacheKey, sessionId ?? undefined, false);
    const mountScope: ReconnectSendScope = {
      externalRelayOrigin,
      accountUserId: resolveWsAccountUserId(ws),
      serverId,
      sessionName: sessionId ?? '',
    };
    const scopedSeed = applyPendingOptimisticRestore(cacheKey, seed, mountScope, ws);
    if (scopedSeed.length === 0) return markTimelineHistoryReset([]);
    if (scopedSeed !== seed) {
      return markTimelineHistoryReset(scopedSeed);
    }
    const memCached = getCachedEvents(cacheKey);
    if (memCached && memCached === seed) {
      return getTimelineHistoryMeta(memCached) ? memCached : markTimelineHistoryReset(memCached);
    }
    return markTimelineHistoryReset(seed);
  });
  const eventsRef = useRef(events);
  eventsRef.current = events;
  /**
   * Distinct events produced by LOCAL sources (memory cache / localStorage tail
   * / IndexedDB) for the current cacheKey.
   *
   * Deliberately NOT derived from `events`: that state also receives live WS
   * traffic and daemon/HTTP history, so inferring "did the local cache have
   * anything" from it let a single realtime event arriving mid-IDB-read report
   * an empty local store as a healthy hit — masking exactly the cold-cache
   * failure this number exists to expose. Seeded from the mount-time
   * synchronous restore above, which is local by construction.
   */
  const initialVerifiedSeedEvents = filterVerifiedEventsForCursor(cacheKey, events);
  const localRestoredIdsRef = useRef<Set<string>>(new Set(initialVerifiedSeedEvents.map((event) => event.eventId)));
  /**
   * Newest content-event ts among those local restores. Kept next to the ledger (and reset with it) instead of
   * being re-derived from `events`: a restore is recorded before React applies it, and the stale-window hole
   * decision must not depend on that ordering.
   */
  const localRestoredMaxTsRef = useRef<number | undefined>(getTimelineHistoryMaxTs(initialVerifiedSeedEvents));
  /**
   * Which cacheKey the ledger above describes.
   *
   * Its own ref, NOT `cacheKeyRef`: that one is assigned during render, so by
   * the time the bootstrap effect runs it already equals the new key and a
   * comparison against it can never fire. Initialized to the mount key so the
   * first bootstrap keeps the synchronous seed it was built from.
   */
  const localRestoredKeyRef = useRef<string | null>(cacheKey ?? null);
  /** Bounds how long the daemon step may claim "still coming" with no socket. */
  const daemonWaitTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  /** Union in a local restore and return the running distinct total. */
  const tryDecideOpenGapRef = useRef<(() => void) | null>(null);
  const recordLocalRestore = useCallback((restored: readonly TimelineEvent[]): number => {
    const key = cacheKeyRef.current;
    const verifiedRows = filterVerifiedEventsForCursor(key, restored);
    for (const event of verifiedRows) localRestoredIdsRef.current.add(event.eventId);
    const restoredMaxTs = getTimelineHistoryMaxTs(verifiedRows);
    if (restoredMaxTs !== undefined && (localRestoredMaxTsRef.current === undefined || restoredMaxTs > localRestoredMaxTsRef.current)) {
      localRestoredMaxTsRef.current = restoredMaxTs;
    }
    if (key && verifiedRows.length > 0 && !verifiedCursorByCacheKey.has(key)) {
      const derived = deriveVerifiedCursorFromEvents(verifiedRows);
      if (derived) verifiedCursorByCacheKey.set(key, derived);
    }
    // A late local restore (IndexedDB) can be the piece that finally lets the hole be recognised.
    tryDecideOpenGapRef.current?.();
    return localRestoredIdsRef.current.size;
  }, []);

  // ── Stale-window gap (see timeline/catchup/gap-store.ts) ────────────────────
  // The hole between the local cache and the newest window, filled newest→oldest. Module-level and
  // persisted, so every window of the session and a reload share one record.
  const [historyGap, setHistoryGap] = useState<TimelineGap | null>(() => getTimelineGap(cacheKey));
  useEffect(() => {
    if (!cacheKey) {
      setHistoryGap(null);
      return undefined;
    }
    setHistoryGap(getTimelineGap(cacheKey));
    return subscribeTimelineGap(cacheKey, setHistoryGap);
  }, [cacheKey]);
  /** First newest-window page seen since this window (re)opened; the evidence a hole is decided from. */
  const openWindowTailRef = useRef<{ key: string; minTs: number; maxTs: number; full: boolean } | null>(null);
  /** The open a decision was already taken for (once per open: later pages are paging, not opening). */
  const openGapDecidedKeyRef = useRef<string | null>(null);
  /** Newest cached ts captured at a reconnect (the local-restore ledger only describes the first open). */
  const openCursorOverrideRef = useRef<{ key: string; ts: number } | null>(null);
  /** True on each reopen/reconnect until the newest window has been checked (even when an older TimelineGap exists). */
  const pendingNewestWindowCheckRef = useRef<boolean>(true);
  /** Outstanding stale-window peek request, and when/for what it was last sent. */
  const peekRequestIdRef = useRef<string | null>(null);
  const lastPeekRef = useRef<{ key: string; at: number } | null>(null);
  const lastTextFloorSyncRef = useRef<{ key: string; at: number; windowMaxTs: number; textCount: number; exhausted: boolean } | null>(null);

  /** Newest content-event ts the LOCAL cache held (memory / snapshot / IndexedDB), never daemon-fetched rows. */
  const getLocalCacheCursorTs = useCallback((): number | undefined => {
    const key = cacheKeyRef.current;
    const override = openCursorOverrideRef.current;
    if (override && override.key === key) return override.ts;
    if (localRestoredMaxTsRef.current !== undefined) return localRestoredMaxTsRef.current;
    return key ? verifiedCursorByCacheKey.get(key)?.maxTs : undefined;
  }, []);

  const tryDecideOpenGap = useCallback((): void => {
    const key = cacheKeyRef.current;
    if (!key || openGapDecidedKeyRef.current === key) return;
    const tail = openWindowTailRef.current;
    if (!tail || tail.key !== key) return;
    const existingGap = getTimelineGap(key);
    const cursorTs = getLocalCacheCursorTs();
    // Nothing local yet: cold so far. A late local restore re-runs this, so do not decide.
    if (cursorTs === undefined) {
      if (existingGap) {
        openGapDecidedKeyRef.current = key;
        return;
      }
      backfillDebug('gap: undecided, no local cursor yet', { key, tailMinTs: tail.minTs, tailFull: tail.full });
      return;
    }
    openGapDecidedKeyRef.current = key;
    openCursorOverrideRef.current = null;
    const floorTs = Math.max(0, cursorTs - TIMELINE_HISTORY_AFTER_TS_OVERLAP_MS);
    const next = foldPageIntoGap(null, {
      lowerTs: floorTs,
      pageMinTs: tail.minTs,
      pageMaxTs: tail.maxTs,
      fullPage: tail.full,
    });
    if (existingGap) {
      if (next && next.upperTs !== null) {
        const widened = {
          lowerTs: Math.min(existingGap.lowerTs, next.lowerTs),
          upperTs: existingGap.upperTs === null ? next.upperTs : Math.max(existingGap.upperTs, next.upperTs),
        };
        backfillDebug('gap: widened with newest window', { key, cursorTs, existingGap, next, widened });
        setTimelineGap(key, widened);
      }
      return;
    }
    backfillDebug('gap: decided', { key, cursorTs, tailMinTs: tail.minTs, tailMaxTs: tail.maxTs, tailFull: tail.full, gap: next });
    if (next) setTimelineGap(key, next);
  }, [getLocalCacheCursorTs]);
  tryDecideOpenGapRef.current = tryDecideOpenGap;

  /** Record the first newest-window page since (re)open — its oldest event vs the cache cursor decides the hole. */
  const noteOpenWindowTail = useCallback((pageEvents: readonly TimelineEvent[], full: boolean, cursorFloorTs?: number): void => {
    const key = cacheKeyRef.current;
    if (!key) return;
    if (openWindowTailRef.current?.key === key) {
      // Already have the evidence; the local cache may only just have become known, so try to decide again.
      tryDecideOpenGap();
      return;
    }
    let minTs = Infinity;
    let maxTs = -Infinity;
    for (const event of pageEvents) {
      if (!isHistoryCursorEligibleEvent(event) || typeof event.ts !== 'number' || !Number.isFinite(event.ts)) continue;
      if (event.ts < minTs) minTs = event.ts;
      if (event.ts > maxTs) maxTs = event.ts;
    }
    if (!Number.isFinite(minTs)) return;
    const effectiveMinTs = cursorFloorTs !== undefined && Number.isFinite(cursorFloorTs) && cursorFloorTs >= minTs
      ? cursorFloorTs
      : minTs;
    openWindowTailRef.current = { key, minTs: effectiveMinTs, maxTs, full };
    backfillDebug('gap: newest-window page noted', { key, minTs: effectiveMinTs, maxTs, full, count: pageEvents.length });
    tryDecideOpenGap();
  }, [tryDecideOpenGap]);

  const transportQueueStateRef = useRef<TransportQueueReducerState>(
    createTransportQueueReducerState(sessionId ?? undefined),
  );
  const transportQueueStateSessionRef = useRef<string | undefined>(sessionId ?? undefined);
  if (transportQueueStateSessionRef.current !== (sessionId ?? undefined)) {
    transportQueueStateSessionRef.current = sessionId ?? undefined;
    transportQueueStateRef.current = createTransportQueueReducerState(sessionId ?? undefined);
  }
  const [hasOlderHistory, setHasOlderHistory] = useState(true);
  // Loading starts false when we already have a synchronous cache hit at
  // mount — otherwise the first paint shows messages but ChatView still
  // reads `loading=true` from the prop and would briefly render the spinner
  // over the freshly-seeded content. Start true only when we have nothing.
  const [loading, setLoading] = useState(() => events.length === 0);
  const [refreshing, setRefreshing] = useState(false);
  const [httpRefreshing, setHttpRefreshing] = useState(false);
  const [loadingOlder, setLoadingOlder] = useState(false);
  // History status also reflects the synchronous seed: if cache had data,
  // mark the `cache` step done up front so the bootstrap overlay doesn't
  // briefly show "本地缓存…" alongside the just-painted messages.
  const [historyStatus, setHistoryStatus] = useState<TimelineHistoryStatus>(() => (
    events.length > 0
      ? createBootstrapHistoryStatus({
          canHttp: false,
          cacheSeeded: true,
        })
      : createIdleHistoryStatus()
  ));
  const loadingOlderRef = useRef(false); // Synchronous guard against duplicate pagination requests
  const httpBackfillInFlightRef = useRef<Record<HttpBackfillMode, number>>(createHttpBackfillCountState());
  const scopeGenerationRef = useRef<number>(0);
  const protocolCursorGenRef = useRef<number>(0);
  const errorSequenceRef = useRef<number>(0);
  const httpBackfillTimerRef = useRef<Record<HttpBackfillMode, ReturnType<typeof setTimeout> | null>>(createHttpBackfillTimerState());
  const httpBackfillTimerDueAtRef = useRef<Record<HttpBackfillMode, number>>(createHttpBackfillDueAtState());
  const epochRef = useRef<number>(0);
  const seqRef = useRef<number>(0);
  const replayRequestIdRef = useRef<string | null>(null);
  const historyRequestIdRef = useRef<string | null>(null);
  const olderRequestIdRef = useRef<string | null>(null);
  const olderRequestCursorTsRef = useRef<number | null>(null);
  const olderCursorRef = useRef<TimelineCursor | null>(null);
  // Tracks the last newer cursor put on the wire.  A filtered summary page
  // can contain no events while still reporting hasMore; repeating its cursor
  // must not recurse into an unbounded history request loop.
  const newerCursorKeyRef = useRef<string | null>(null);
  const historyLoadedRef = useRef<string | null>(null); // tracks which session has been loaded
  const historyRetryRef = useRef(0); // retry count for empty history responses
  const historyTimeoutRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const reconnectRefreshInFlightRef = useRef(false);
  const lastReconnectRefreshAtRef = useRef(0);

  const updateHistoryStep = useCallback((
    step: TimelineHistoryStepKey,
    state: TimelineHistoryStepState,
    phase?: Exclude<TimelineHistoryPhase, 'idle'>,
    count?: number,
  ) => {
    setHistoryStatus((prev) => ({
      ...prev,
      phase: phase ?? prev.phase,
      steps: {
        ...prev.steps,
        [step]: state,
      },
      counts: count === undefined ? prev.counts : { ...prev.counts, [step]: count },
    }));
  }, []);

  /** Which cacheKey's local read (memory / snapshot / IndexedDB) has settled: after that an empty ledger means "cold". */
  const localReadSettledKeyRef = useRef<string | null>(null);
  /**
   * A window reopened after a long time asks for its newest few readable messages FIRST — a tiny text-only
   * request sent ahead of the newest window — so the conversation's latest state is on screen after one small
   * round trip instead of after the (up to 1 MiB) window. Sent when the local cache is known and stale, or when
   * the local read has not answered yet (a stale cache may be about to appear; a cold one just gets 30 messages
   * it would have got anyway). Never for a settled-empty (cold) window, and at most once a minute per window.
   */
  const sendStaleWindowPeek = useCallback((force = false): void => {
    if (!ws?.connected || !sessionId || !cacheKey) return;
    if (!Number.isFinite(staleWindowPeekMinAgeMs)) return;
    const now = Date.now();
    const cursorTs = getLocalCacheCursorTs();
    if (!force) {
      if (cursorTs !== undefined) {
        if (now - cursorTs < staleWindowPeekMinAgeMs) return;
      } else if (localReadSettledKeyRef.current === cacheKey) {
        return;
      }
    }
    const last = lastPeekRef.current;
    if (last && last.key === cacheKey && now - last.at < STALE_WINDOW_PEEK_REPEAT_MS) return;
    lastPeekRef.current = { key: cacheKey, at: now };
    peekRequestIdRef.current = ws.sendTimelineHistoryRequest(
      sessionId,
      TIMELINE_STALE_WINDOW_TAIL_PEEK_LIMIT,
      undefined,
      undefined,
      undefined,
      STALE_WINDOW_PEEK_BUDGET_BYTES,
      TIMELINE_HISTORY_CONTENT_FILTERS.TEXT,
    );
    updateHistoryStep('textTail', 'running', 'bootstrap');
  }, [cacheKey, getLocalCacheCursorTs, sessionId, updateHistoryStep, ws]);
  const sendStaleWindowPeekRef = useRef(sendStaleWindowPeek);
  sendStaleWindowPeekRef.current = sendStaleWindowPeek;

  /**
   * Ensure at least `TIMELINE_HISTORY_MIN_TEXT_FLOOR` readable text messages are
   * synced when a latest-window response reports `hasMore: true` under a heavy
   * tool burst (for example from an older daemon before text-floor support).
   * Deduplicated per `(cacheKey, windowMaxTs)` and cooldown-bounded so sessions
   * with genuinely `< 24` total text messages never loop.
   */
  const maybeRequestTextFloorSync = useCallback((hasMore: boolean, candidateEvents: readonly TimelineEvent[] = []): void => {
    if (!hasMore || !ws?.connected || !sessionId || !cacheKey) return;
    if (peekRequestIdRef.current) return;
    // Measure only the incoming latest-window candidate batch against the text
    // floor; counting old cached rows in `eventsRef.current` would mask a tool-only
    // newest window from an older daemon and fail to fetch newer conversation text.
    const candidateTextCount = countUniqueTimelineTextEvents(candidateEvents);
    if (candidateTextCount >= TIMELINE_HISTORY_MIN_TEXT_FLOOR) return;
    const totalTextCount = countUniqueTimelineTextEvents(eventsRef.current, candidateEvents);
    const now = Date.now();
    const windowMaxTs = maxTimelineContentTs(candidateEvents, eventsRef.current) ?? 0;
    const prev = lastTextFloorSyncRef.current;
    if (prev && prev.key === cacheKey) {
      if (prev.windowMaxTs === windowMaxTs) return;
      if (prev.exhausted && totalTextCount === prev.textCount && now - prev.at < STALE_WINDOW_PEEK_REPEAT_MS) return;
      if (now - prev.at < STALE_WINDOW_PEEK_REPEAT_MS) return;
    }
    lastTextFloorSyncRef.current = {
      key: cacheKey,
      at: now,
      windowMaxTs,
      textCount: totalTextCount,
      exhausted: false,
    };
    lastPeekRef.current = { key: cacheKey, at: now };
    peekRequestIdRef.current = ws.sendTimelineHistoryRequest(
      sessionId,
      TIMELINE_STALE_WINDOW_TAIL_PEEK_LIMIT,
      undefined,
      undefined,
      undefined,
      STALE_WINDOW_PEEK_BUDGET_BYTES,
      TIMELINE_HISTORY_CONTENT_FILTERS.TEXT,
    );
    updateHistoryStep('textTail', 'running', 'bootstrap');
  }, [cacheKey, sessionId, updateHistoryStep, ws]);
  const maybeRequestTextFloorSyncRef = useRef(maybeRequestTextFloorSync);
  maybeRequestTextFloorSyncRef.current = maybeRequestTextFloorSync;

  const recordTimelineResponse = useCallback((
    msg: TimelineProtocolServerMessage,
    phase?: Exclude<TimelineHistoryPhase, 'idle'>,
  ) => {
    const response = createTimelineHistoryResponseNotice(msg);
    if (response?.state === 'error') {
      errorSequenceRef.current += 1;
    }
    setHistoryStatus((prev) => ({
      ...prev,
      phase: phase ?? prev.phase,
      response,
    }));
  }, []);

  const clearForwardHistoryTimeout = useCallback(() => {
    if (!historyTimeoutRef.current) return;
    clearTimeout(historyTimeoutRef.current);
    historyTimeoutRef.current = null;
  }, []);

  const armForwardHistoryTimeout = useCallback((requestId: string, phase: Exclude<TimelineHistoryPhase, 'idle'>) => {
    clearForwardHistoryTimeout();
    historyTimeoutRef.current = setTimeout(() => {
      if (historyRequestIdRef.current !== requestId) return;
      historyRequestIdRef.current = null;
      reconnectRefreshInFlightRef.current = false;
      updateHistoryStep('daemon', 'done', phase);
      setRefreshing(false);
    }, FORWARD_HISTORY_TIMEOUT_MS);
  }, [clearForwardHistoryTimeout, updateHistoryStep]);

  const sendForwardHistoryRequest = useCallback((
    phase: Exclude<TimelineHistoryPhase, 'idle'>,
    args?: { limit?: number; afterTs?: number; cursor?: TimelineCursor },
    allowSameNewerCursor = false,
  ) => {
    if (!ws || !sessionId) return null;
    const cursor = args?.cursor;
    if (cursor?.direction === TIMELINE_CURSOR_DIRECTIONS.NEWER) {
      const cursorKey = timelineCursorKey(cursor);
      if (!allowSameNewerCursor && !shouldRequestNewerTimelineCursor(newerCursorKeyRef.current, cursor)) return null;
      newerCursorKeyRef.current = cursorKey;
    } else {
      // A fresh tail/bootstrap starts a new paging chain.
      newerCursorKeyRef.current = null;
    }
    // Keep every daemon history/page request on the shared 200-event wire
    // budget, even legacy callers that still pass MAX_MEMORY_EVENTS (300).
    const boundedLimit = Math.min(args?.limit ?? MAX_FORWARD_PAGE_EVENTS, MAX_FORWARD_PAGE_EVENTS);
    const requestId = args?.limit === undefined && args?.afterTs === undefined && args?.cursor === undefined
      ? ws.sendTimelineHistoryRequest(sessionId, boundedLimit)
      : args?.afterTs === undefined && args?.cursor === undefined
        ? ws.sendTimelineHistoryRequest(sessionId, boundedLimit)
        : args?.cursor === undefined
          ? ws.sendTimelineHistoryRequest(sessionId, boundedLimit, args?.afterTs)
        : ws.sendTimelineHistoryRequest(
          sessionId,
          boundedLimit,
          args.afterTs,
          undefined,
          args.cursor,
          args.cursor?.direction === TIMELINE_CURSOR_DIRECTIONS.NEWER ? MAX_FORWARD_PAGE_BYTES : undefined,
        );
    // ws.sendTimelineHistoryRequest de-dupes by (session, limit, afterTs): a
    // call for a key with an already-outstanding request returns the SAME
    // requestId without putting a new frame on the wire. Re-arming the give-up
    // timeout unconditionally on every such no-op call lets a caller that
    // retries faster than FORWARD_HISTORY_TIMEOUT_MS (the refresh button, a
    // reconnect burst, a bootstrap re-run) push the deadline out indefinitely,
    // so the fallback that stops the spinner never fires. Only a genuinely new
    // requestId re-arms; a de-duped repeat leaves the original deadline alone.
    if (requestId !== historyRequestIdRef.current) {
      historyRequestIdRef.current = requestId;
      armForwardHistoryTimeout(requestId, phase);
    }
    return requestId;
  }, [armForwardHistoryTimeout, sessionId, ws]);

  const sendNewerHistoryPage = useCallback((
    phase: Exclude<TimelineHistoryPhase, 'idle'>,
    cursor: TimelineCursor,
    allowSameNewerCursor = false,
  ) => sendForwardHistoryRequest(phase, {
    limit: MAX_FORWARD_PAGE_EVENTS,
    cursor: { ...cursor, direction: TIMELINE_CURSOR_DIRECTIONS.NEWER },
  }, allowSameNewerCursor), [sendForwardHistoryRequest]);

  const buildForwardHistoryArgs = useCallback((
    limit?: number,
    sourceEvents: TimelineEvent[] = eventsRef.current,
  ): { limit?: number; afterTs?: number; cursor?: TimelineCursor } | undefined => {
    // Prefer the verified contiguous cursor over scanning raw eventsRef so an
    // unverified live WS event arriving across an epoch change or sequence jump
    // cannot poison the catch-up cursor and make the daemon return 0 events.
    const key = cacheKeyRef.current;
    const verified = key ? verifiedCursorByCacheKey.get(key) : undefined;
    if (verified && verified.epoch >= 0 && verified.seq >= 0) {
      return {
        limit: limit ?? MAX_FORWARD_PAGE_EVENTS,
        cursor: {
          epoch: verified.epoch,
          afterSeq: verified.seq,
          direction: TIMELINE_CURSOR_DIRECTIONS.NEWER,
        },
      };
    }
    const verifiedEvents = filterVerifiedEventsForCursor(key, sourceEvents);
    let cachedEpoch = -1;
    let cachedSeq = -1;
    for (const event of verifiedEvents) {
      if (!Number.isFinite(event.epoch) || !Number.isFinite(event.seq)) continue;
      if (event.epoch > cachedEpoch || (event.epoch === cachedEpoch && event.seq > cachedSeq)) {
        cachedEpoch = event.epoch;
        cachedSeq = event.seq;
      }
    }
    if (cachedEpoch >= 0 && cachedSeq >= 0 && verifiedEvents.length > 0) {
      return {
        limit: limit ?? MAX_FORWARD_PAGE_EVENTS,
        cursor: {
          epoch: cachedEpoch,
          afterSeq: cachedSeq,
          direction: TIMELINE_CURSOR_DIRECTIONS.NEWER,
        },
      };
    }
    const afterTs = getTimelineHistoryAfterTs(verifiedEvents);
    if (afterTs !== undefined) {
      return { limit: limit ?? MAX_FORWARD_PAGE_EVENTS, afterTs };
    }
    return limit === undefined ? undefined : { limit };
  }, []);

  const beginReconnectRefresh = useCallback((source: 'daemon' | 'browser') => {
    const now = Date.now();
    if (reconnectRefreshInFlightRef.current) {
      backfillDebug('reconnect refresh: already in flight', { sessionId, source });
      return false;
    }
    if (now - lastReconnectRefreshAtRef.current < RECONNECT_REFRESH_COOLDOWN_MS) {
      backfillDebug('reconnect refresh: cooldown skip', { sessionId, source });
      return false;
    }
    reconnectRefreshInFlightRef.current = true;
    lastReconnectRefreshAtRef.current = now;
    // A reconnect after a long absence is a reopen as far as the hole is concerned: remember what the
    // verified cache held BEFORE the refresh merges anything, and let the next newest-window page decide
    // (or widen an older recorded hole) instead of letting an old gap starve the newest window.
    const gapKey = cacheKeyRef.current;
    if (gapKey) {
      const verifiedEvents = filterVerifiedEventsForCursor(gapKey, eventsRef.current);
      const cursorTs = verifiedCursorByCacheKey.get(gapKey)?.maxTs ?? getTimelineHistoryMaxTs(verifiedEvents);
      if (cursorTs !== undefined) {
        openCursorOverrideRef.current = { key: gapKey, ts: cursorTs };
      }
      openWindowTailRef.current = null;
      openGapDecidedKeyRef.current = null;
      pendingNewestWindowCheckRef.current = true;
    }
    return true;
  }, [sessionId]);

  const clearHttpBackfillTimer = useCallback((mode?: HttpBackfillMode) => {
    const modes = mode ? [mode] : HTTP_BACKFILL_MODES;
    for (const currentMode of modes) {
      const timer = httpBackfillTimerRef.current[currentMode];
      if (!timer) continue;
      clearTimeout(timer);
      httpBackfillTimerRef.current[currentMode] = null;
      httpBackfillTimerDueAtRef.current[currentMode] = 0;
    }
  }, []);

  const hookOwnedBareEventIdsRef = useRef<Set<string>>(new Set());
  const recordHookOwnedBareEvents = useCallback((eventsToTrack: readonly TimelineEvent[]) => {
    if (externalRelayOrigin || isIncognito || !sessionId || cacheKeyRef.current !== sessionId) return;
    for (const ev of eventsToTrack) {
      if (ev && typeof ev.eventId === 'string') {
        hookOwnedBareEventIdsRef.current.add(ev.eventId);
      }
    }
  }, [externalRelayOrigin, isIncognito, sessionId]);

  const synchronousSeedTriggerRef = useRef<{ cacheKey: string | null; active: boolean }>({
    cacheKey: cacheKey ?? null,
    active: isActiveSession || isVisible,
  });
  const isActiveOrVisible = isActiveSession || isVisible;
  useEffect(() => {
    if (!cacheKey || !isActiveOrVisible) return;
    const prevActive = activeVisiblePresentationCountByCacheKey.get(cacheKey) ?? 0;
    activeVisiblePresentationCountByCacheKey.set(cacheKey, prevActive + 1);
    if (prevActive === 0) {
      reschedulePendingTimelineSnapshotPersist(cacheKey);
    }
    return () => {
      const nextActive = (activeVisiblePresentationCountByCacheKey.get(cacheKey) ?? 1) - 1;
      if (nextActive <= 0) {
        activeVisiblePresentationCountByCacheKey.delete(cacheKey);
        reschedulePendingTimelineSnapshotPersist(cacheKey);
      } else {
        activeVisiblePresentationCountByCacheKey.set(cacheKey, nextActive);
      }
    };
  }, [cacheKey, isActiveOrVisible]);
  useLayoutEffect(() => {
    const nextKey = cacheKey ?? null;
    const previous = synchronousSeedTriggerRef.current;
    const cacheKeyChanged = previous.cacheKey !== nextKey;
    const nextActive = isActiveSession || isVisible;
    const activated = !previous.active && nextActive;
    synchronousSeedTriggerRef.current = { cacheKey: nextKey, active: nextActive };
    // A newer cursor is scoped to one session/cache chain.  Reset it before
    // the next bootstrap request so two sessions with identical epoch/seq
    // cursors cannot suppress the new session's first delta fetch.
    if (cacheKeyChanged) {
      newerCursorKeyRef.current = null;
      blockedStaleUsageEventsRef.current = eventsRef.current;
    }
    if (!cacheKeyChanged && !activated) return;
    if (!cacheKeyChanged && activated && eventsRef.current.length > 0) return;

    if (!sessionId) return;
    if (disableHistory || !cacheKey) {
      localRestoredKeyRef.current = nextKey;
      localRestoredIdsRef.current = new Set();
      setEvents((prev) => (prev.length === 0 ? prev : []));
      setLoading(false);
      setHistoryStatus(createIdleHistoryStatus());
      return;
    }

    const resolvedFromBareTransition = !externalRelayOrigin
      && !isIncognito
      && cacheKeyChanged
      && previous.cacheKey === sessionId
      && cacheKey !== sessionId
      && !isCacheKeyBlockedFromBarePromotion(sessionId)
      && !isCacheKeyBlockedFromBarePromotion(cacheKey);
    // Never read or migrate pre-existing bare storage/IDB rows on null->serverId
    // transition — they carry no proof of belonging to this hook or server.
    const seed = loadSynchronousTimelineSeed(cacheKey, sessionId, false);
    const ownedBareIds = resolvedFromBareTransition ? hookOwnedBareEventIdsRef.current : null;
    const sameHookBareEvents = ownedBareIds && ownedBareIds.size > 0
      ? eventsRef.current.filter((event) => ownedBareIds.has(event.eventId))
      : [];
    if (cacheKeyChanged) {
      hookOwnedBareEventIdsRef.current.clear();
    }
    const promotedEvents = (
      resolvedFromBareTransition
      && sameHookBareEvents.length > 0
      && !isCacheKeyBlockedFromBarePromotion(sessionId, sameHookBareEvents)
      && !isCacheKeyBlockedFromBarePromotion(cacheKey, sameHookBareEvents)
    )
      ? (seed.length > 0
        ? mergeTimelineEventsForWindow(seed, sameHookBareEvents, retainedTimelineMergeLimit(seed))
        : sameHookBareEvents)
      : [];
    if (promotedEvents.length > 0) {
      localRestoredKeyRef.current = cacheKey;
      localRestoredIdsRef.current = new Set(seed.map((event) => event.eventId));
      promoteBareCacheEntryToScoped(cacheKey, sessionId, promotedEvents);
      setCachedEvents(cacheKey, promotedEvents);
      setEvents(promotedEvents);
      setLoading(false);
      setHistoryStatus(createBootstrapHistoryStatus({
        canHttp: false,
        cacheSeeded: seed.length > 0,
        cacheCount: localRestoredIdsRef.current.size,
      }));
      return;
    }

    localRestoredKeyRef.current = cacheKey;
    localRestoredIdsRef.current = new Set(seed.map((event) => event.eventId));
    if (seed.length > 0) {
      setEvents(seed);
      setLoading(false);
      setHistoryStatus(createBootstrapHistoryStatus({
        canHttp: false,
        cacheSeeded: true,
        cacheCount: localRestoredIdsRef.current.size,
      }));
      return;
    }

    setEvents((prev) => (prev.length === 0 ? prev : []));
    setLoading(true);
    setHistoryStatus(createBootstrapHistoryStatus({ canHttp: false }));
  }, [cacheKey, disableHistory, isActiveSession, isVisible, sessionId]);

  // The shared per-session cache fans every merge out to EVERY hook of that
  // session (card, window, pane). Presentations nobody is looking at only need
  // the newest snapshot eventually, so they apply it on the passive cadence
  // instead of one render per merge; visible/active ones apply it at once.
  const applyPassiveCacheSnapshotRef = useRef<(() => void) | null>(null);
  useEffect(() => {
    if (!cacheKey) return;
    let timer: ReturnType<typeof setTimeout> | null = null;
    let latest: TimelineEvent[] | null = null;
    const apply = () => {
      if (timer !== null) { clearTimeout(timer); timer = null; }
      const next = latest;
      latest = null;
      if (next) setEvents((prev) => (prev === next ? prev : next));
    };
    applyPassiveCacheSnapshotRef.current = apply;
    const unsubscribe = subscribeCache(cacheKey, (nextEvents) => {
      const passive = isPassiveTimelinePresentation(subscriptionModeRef.current, isActiveSessionRef.current, isVisibleRef.current);
      if (!passive) {
        if (timer !== null) { clearTimeout(timer); timer = null; }
        latest = null;
        setEvents((prev) => (prev === nextEvents ? prev : nextEvents));
        return;
      }
      latest = nextEvents;
      if (timer === null) timer = setTimeout(apply, PASSIVE_TIMELINE_FLUSH_MS + Math.random() * PASSIVE_TIMELINE_JITTER_MS);
    });
    const unsubscribeCompaction = subscribeTimelineCompaction(cacheKey, (compactedEvents) => {
      if (timer !== null) { clearTimeout(timer); timer = null; }
      latest = null;
      eventsRef.current = compactedEvents;
      setEvents(compactedEvents);
      if (olderRequestIdRef.current) {
        markCompactedOlderRequestStale(cacheKey, olderRequestIdRef.current);
        resetOlderState();
        updateHistoryStep('older', 'done', 'older');
      }
      olderCursorRef.current = null;
      setHasOlderHistory(true);
    });
    return () => {
      unsubscribe();
      unsubscribeCompaction();
      if (timer !== null) clearTimeout(timer);
      applyPassiveCacheSnapshotRef.current = null;
    };
  }, [cacheKey]);

  // Reset on session change — but DON'T clear events when sessionId becomes null
  // (window minimized). The memory cache (eventsCache) preserves them for instant
  // restore when the window reopens.
  useEffect(() => {
    // Keep the guard scoped to the current session even when the synchronous
    // seed effect has no work to do (for example a cold cache or disabled
    // history branch).
    newerCursorKeyRef.current = null;
    if (!sessionId) {
      scopeGenerationRef.current += 1;
      setLoading(false);
      setHttpRefreshing(false);
      setHistoryStatus(createIdleHistoryStatus());
      httpBackfillInFlightRef.current = createHttpBackfillCountState();
      clearHttpBackfillTimer();
      clearForwardHistoryTimeout();
      historyRequestIdRef.current = null;
      reconnectRefreshInFlightRef.current = false;
      olderCursorRef.current = null;
      resetOlderState();
      return;
    }
    if (disableHistory) {
      scopeGenerationRef.current += 1;
      setEvents([]);
      setLoading(false);
      setRefreshing(false);
      setHttpRefreshing(false);
      setHistoryStatus(createIdleHistoryStatus());
      httpBackfillInFlightRef.current = createHttpBackfillCountState();
      clearHttpBackfillTimer();
      clearForwardHistoryTimeout();
      historyRequestIdRef.current = null;
      reconnectRefreshInFlightRef.current = false;
      olderCursorRef.current = null;
      resetOlderState();
      setHasOlderHistory(false);
      historyLoadedRef.current = cacheKeyRef.current;
      return;
    }

    scopeGenerationRef.current += 1;
    pendingNewestWindowCheckRef.current = true;
    setRefreshing(false);
    setHttpRefreshing(false);
    // A new cacheKey means a new local store to account for, so the ledger must
    // not carry the previous session's hits into it — otherwise switching from
    // a cached session to a cold one reports the cold one as a healthy local
    // hit: the same false positive this ledger exists to stop, across sessions
    // instead of across sources.
    if (localRestoredKeyRef.current !== cacheKey) {
      localRestoredKeyRef.current = cacheKey ?? null;
      localRestoredIdsRef.current = new Set();
      localRestoredMaxTsRef.current = undefined;
    }
    // If the synchronous mount-time seed already populated `events`, mark
    // the cache step done immediately so the bootstrap overlay never flashes
    // "本地缓存…" alongside the just-painted messages.
    setHistoryStatus(createBootstrapHistoryStatus({
      canHttp: false,
      cacheSeeded: localRestoredIdsRef.current.size > 0,
      // Show the number at first paint too — a bare ✓ with no count is the
      // ambiguity this whole change exists to remove.
      cacheCount: localRestoredIdsRef.current.size > 0 ? localRestoredIdsRef.current.size : undefined,
    }));
    httpBackfillInFlightRef.current = createHttpBackfillCountState();
    clearHttpBackfillTimer();
    clearForwardHistoryTimeout();
    historyRequestIdRef.current = null;
    reconnectRefreshInFlightRef.current = false;
    olderCursorRef.current = null;
    resetOlderState();
    setHasOlderHistory(true);

    let cancelled = false;

    const markDaemonHistoryBackground = (): void => {
      updateHistoryStep('daemon', 'done', 'bootstrap');
      setRefreshing(false);
    };

    const requestDaemonHistory = (visible: boolean, limit?: number, sourceEvents?: TimelineEvent[], force = false): void => {
      if (!wsConnected || !ws) return;
      // Gate passive card/hidden history requests, but let an on-screen chat
      // window request its bounded after-seq delta even when it is not focused.
      // SubSessionCard mounts one useTimeline per preview; those remain cache /
      // live-event only. A visible floating window must stay authoritative
      // after a reconnect without waiting for focus, while its cached rows
      // still paint synchronously before this request runs.
      //
      // EXCEPTION: when local cache is completely empty (cold IDB branch
      // below), inactive sessions MUST be allowed exactly one history
      // request — otherwise the user sees a permanently blank pane for any
      // sub-session they haven't opened on this browser before, with no
      // way to recover until they focus it. The cold branch passes
      // `force=true` for this one-shot.
      //
      // When the user later activates the card, this effect re-runs (the
      // mount-effect dep array includes `isActiveSession`) and the gate
      // passes — at which point the bootstrap path issues its history
      // request as normal.
      if (!isActiveSessionRef.current && !shouldBootstrapVisibleHistoryRef.current && !force) {
        updateHistoryStep('daemon', 'skipped', 'bootstrap');
        setLoading(false);
        setRefreshing(false);
        return;
      }
      if (visible) {
        updateHistoryStep('daemon', 'running', 'bootstrap');
        setRefreshing(true);
      } else {
        markDaemonHistoryBackground();
      }
      const peekSource = sourceEvents ?? eventsRef.current;
      // A cache containing only tool/state rows is not stale merely by age: it
      // is incomplete for the conversation. Ask for a text-only tail anyway,
      // but keep a genuinely cold empty cache on the normal bounded bootstrap
      // path (there is no cursor to peek from yet).
      sendStaleWindowPeekRef.current(
        peekSource.length > 0 && !peekSource.some(isTimelineTextHistoryEvent),
      );
      sendForwardHistoryRequest('bootstrap', buildForwardHistoryArgs(limit, sourceEvents));
    };

    // 1. Module-level memory cache — instant restore (e.g. window reopen)
    const memCached = getCachedEvents(cacheKey!);
    if (memCached && memCached.length > 0) {
      const unverifiedMemIds = unverifiedLiveEventIdsByCacheKey.get(cacheKey!);
      const hasVerifiedMemCached = memCached.some((event) => !unverifiedMemIds?.has(event.eventId));
      setEvents(memCached);
      setLoading(false);
      if (hasVerifiedMemCached) {
        updateHistoryStep('cache', 'done', 'bootstrap', recordLocalRestore(memCached));
        requestDaemonHistory(false, MAX_MEMORY_EVENTS, memCached);
        // Background HTTP backfill — catches events missed while this window
        // was minimized/backgrounded since the memory cache can be stale.
        // Kept short (~200ms) because the UI is already visible; this is
        // strictly additive catch-up, merged by eventId. (Tail mode is correct
        // here: the module cache is only ever written by full sources — IDB /
        // daemon / HTTP — never by the low-completeness localStorage seed, so a
        // small memCached is a genuinely small session, not a truncated tail.)
        if (shouldBootstrapVisibleHistory && !isIncognito) {
          fireHttpBackfillRef.current(200, { cooldownMs: MOUNT_BACKFILL_COOLDOWN_MS, phase: 'bootstrap' });
        }
        return () => { cancelled = true; };
      }
    }

    if (isIncognito) {
      updateHistoryStep('cache', 'empty', 'bootstrap', 0);
      setLoading(false);
      epochRef.current = 0;
      seqRef.current = 0;
      protocolCursorGenRef.current += 1;
      if (shouldBootstrapVisibleHistory && wsConnected) {
        requestDaemonHistory(true, MAX_MEMORY_EVENTS);
      }
      return () => { cancelled = true; };
    }

    // 1.5 Synchronous localStorage snapshot — instant restore across full page
    // reloads before IndexedDB/network complete. This is intentionally only a
    // tail snapshot for first paint; IndexedDB remains the fuller local source.
    // Use the fallback variant so cacheKey-scope shifts (early-mount
    // serverId resolution) still surface the prior snapshot.
    // Never fall back to unowned bare storage/IDB keys on a scoped mount.
    // Keep the snapshot exactly as written (including a latest streaming text
    // saved during pagehide). Do NOT write this snapshot to the
    // GLOBAL eventsCache: a tail snapshot is low-completeness, and writing it
    // would let path1's `memCached.length>0` short-circuit skip the fuller IDB
    // read on a later effect re-run (run 016f9b5b-c8f M3/B3). It is only this
    // hook's first-paint seed; the global cache is written by IDB/daemon/HTTP.
    const localSnapshot = loadPersistedTimelineSnapshotWithFallback(
      cacheKey!,
      sessionId ?? undefined,
      false,
    );
    const bootstrapScope: ReconnectSendScope = {
      externalRelayOrigin,
      accountUserId: resolveWsAccountUserId(activeWsRef.current),
      serverId,
      sessionName: sessionId ?? '',
    };
    const visibleSnapshot = applyPendingOptimisticRestore(cacheKey!, localSnapshot, bootstrapScope, activeWsRef.current);
    if (visibleSnapshot.length > 0) {
      updateHistoryStep('cache', 'done', 'bootstrap', recordLocalRestore(visibleSnapshot));
      setEvents((prev) => (prev === visibleSnapshot ? prev : visibleSnapshot));
      setLoading(false);
      requestDaemonHistory(false, MAX_MEMORY_EVENTS, visibleSnapshot);
      if (shouldBootstrapVisibleHistory) {
        fireHttpBackfillRef.current(200, { cooldownMs: MOUNT_BACKFILL_COOLDOWN_MS, phase: 'bootstrap' });
      }
    }

    // 2. Already loaded this session — skip reload (prevents flash-of-empty on minimize/restore)
    if (historyLoadedRef.current === cacheKey) {
      updateHistoryStep('cache', 'done', 'bootstrap');
      setLoading(false);
      // Just request incremental updates
      requestDaemonHistory(false, MAX_MEMORY_EVENTS);
      // Same reasoning as path 1 — back-fill in the background so the
      // re-opened window is guaranteed to reflect authoritative daemon
      // state, not whatever the WS subscription happened to catch. (path-2 is
      // only reached when a prior full load already completed for this session
      // — see the IDB-stored branch which only locks historyLoadedRef when the
      // restore is NOT low-completeness — so tail mode is correct here.)
      if (shouldBootstrapVisibleHistory) {
        fireHttpBackfillRef.current(200, { cooldownMs: MOUNT_BACKFILL_COOLDOWN_MS, phase: 'bootstrap' });
      }
      return () => { cancelled = true; };
    }

    // 3. IndexedDB cache + authoritative history (first load for this session
    // in this page session). A cold ACTIVE pane starts daemon history in
    // parallel with IDB. Previously the daemon request lived only after the
    // awaited local read; one pending Safari IDB transaction therefore left the
    // exact UI seen in production forever: "本地缓存 …  daemon ○" and no rows.
    let coldDaemonRequested = false;
    let coldDaemonTimer: ReturnType<typeof setTimeout> | null = null;
    if (localSnapshot.length === 0) {
      if (eventsRef.current.length === 0) setLoading(true);
      if (shouldBootstrapVisibleHistory && wsConnected) {
        // Give a healthy local read one short head start, then hedge with the
        // daemon instead of awaiting IDB indefinitely. This preserves the cheap
        // local-first path while bounding the screenshot's cache-only stall.
        coldDaemonTimer = setTimeout(() => {
          coldDaemonTimer = null;
          if (cancelled || coldDaemonRequested) return;
          requestDaemonHistory(true, undefined, undefined, !isActiveSessionRef.current);
          coldDaemonRequested = true;
        }, LOCAL_HISTORY_DAEMON_HEDGE_MS);
        coldDaemonTimer.unref?.();
      }
    }
    // Active session ("the open window") loads IDB immediately. Inactive
    // useTimeline instances (SubSessionCard previews in the bar, hidden
    // SubSessionWindow tabs, etc.) stagger by ~80ms so the active session
    // can grab IDB transactions first, but they still load reliably.
    //
    // History: `90cd30ec` deferred inactive loads to `requestIdleCallback`
    // with a 500ms fallback timeout — and cancelled the pending handle in
    // the effect cleanup. Two problems showed up in production where
    // many non-visible chat windows never loaded their history:
    //   1. `requestIdleCallback` can be starved indefinitely under render
    //      churn / busy main thread on real devices; the 500ms `timeout`
    //      fallback didn't always kick in either.
    //   2. The effect's dep array (ws, wsConnected, callback identities)
    //      churns; every churn ran the cleanup which cancelled the
    //      pending idle handle and scheduled a fresh one — repeat → the
    //      inactive timer never resolved.
    //
    // Fix: stagger with a plain `setTimeout(80)` and DON'T cancel it on
    // cleanup. The `cancelled` guard inside `load()` already handles
    // staleness, so a quick dep churn just queues a (harmless) extra
    // `load()` whose old closure exits on `cancelled === true` before
    // it can touch state.
    const load = async () => {
      const db = sharedDb;
      if (!db) return;
      // Dual-read scoped + bare keys and merge (history can be split across keys
      // when serverId resolved mid-session), status-aware so a read FAILURE is
      // never mistaken for "no history". `ensureOpen` is awaited inside the
      // read methods. See run 016f9b5b-c8f (split-key + fail-safe).
      // Never dual-read unowned bare IDB keys on a scoped mount.
      const rawSessionIdForFallback: string | undefined = undefined;
      const hydrateCursorGen = protocolCursorGenRef.current;
      const localRead = readLocalTimelineMerged(
        db, cacheKey!, sessionId ?? undefined, MAX_MEMORY_EVENTS, false,
      );
      let deadlineTimer: ReturnType<typeof setTimeout> | null = null;
      const first = await Promise.race([
        localRead.then((result) => ({ kind: 'result' as const, result })),
        new Promise<{ kind: 'deadline' }>((resolve) => {
          deadlineTimer = setTimeout(() => resolve({ kind: 'deadline' }), LOCAL_HISTORY_READ_DEADLINE_MS);
          deadlineTimer.unref?.();
        }),
      ]);
      if (first.kind === 'deadline') {
        if (cancelled) return;
        // Let daemon/HTTP continue and let ChatView leave its cache-only
        // spinner. Do not cancel the IDB request: a late success is valuable and
        // is merged below under the same cache-key/cancellation fences.
        updateHistoryStep('cache', 'offline', 'bootstrap');
        setLoading(false);
        if (shouldBootstrapVisibleHistory) {
          fireHttpBackfillRef.current(0, {
            cooldownMs: 0,
            phase: 'bootstrap',
            mode: 'manualLatestWindow',
            force: true,
          });
        }
      } else if (deadlineTimer) {
        clearTimeout(deadlineTimer);
      }
      if (first.kind === 'result' && coldDaemonTimer) {
        clearTimeout(coldDaemonTimer);
        coldDaemonTimer = null;
      }
      if (first.kind === 'result') localReadSettledKeyRef.current = cacheKey ?? null;
      let { stored, cursor, rawAlreadyRead, rawToMigrate, scopedReadMigrationGen } = first.kind === 'result'
        ? first.result
        : await localRead;
      if (cancelled) return;
      // Race-proof local recovery: `getRecentEvents` returns [] BOTH for a
      // genuine cold start AND when IndexedDB failed to open (blocked by another
      // tab's versionchange right after a schema bump, private-mode, a
      // quota/backoff blip) → the shared DB degraded to memory-only and on-disk
      // history is simply UNREADABLE. That indistinguishable empty is the "open
      // the chat and it's blank; ↻ instantly shows local" bug. Checking
      // `memoryOnly` HERE (after the read) — not before — is what makes this
      // race-proof: by now `ensureOpen()` has settled, so `memoryOnly` reliably
      // reflects a failed open even when the open failed DURING this very read
      // (in-flight at load() start). Recover exactly like the ↻ button
      // (resetAndReopen forces a fresh open past the now-cleared blocker/backoff)
      // and re-read once before falling through to the daemon. Guarded by
      // memoryOnly so a healthy connection never pays the shared-singleton reset.
      if (stored.length === 0 && sharedDb.memoryOnly) {
        try {
          await sharedDb.resetAndReopen();
          if (cancelled) return;
          const retry = await readLocalTimelineMerged(
            db, cacheKey!, sessionId ?? undefined, MAX_MEMORY_EVENTS, false,
          );
          if (cancelled) return;
          stored = retry.stored;
          cursor = retry.cursor;
          rawAlreadyRead = retry.rawAlreadyRead;
          rawToMigrate = retry.rawToMigrate;
          scopedReadMigrationGen = retry.scopedReadMigrationGen;
        } catch { /* keep empty; daemon fallback below fills in */ }
      }
      const verifiedStored = filterVerifiedEventsForCursor(cacheKey, stored);
      const effectiveCursor = verifiedStored.length === 0
        ? null
        : verifiedStored.length < stored.length
          ? deriveLocalCursor(verifiedStored)
          : cursor;
      if (protocolCursorGenRef.current === hydrateCursorGen) {
        const appliedCursor = applyVerifiedCursorToCache(cacheKey, verifiedStored, effectiveCursor);
        if (appliedCursor) {
          epochRef.current = appliedCursor.epoch;
          seqRef.current = appliedCursor.seq;
        } else if ((!cacheKey || !verifiedCursorByCacheKey.has(cacheKey)) && epochRef.current === 0 && seqRef.current === 0) {
          epochRef.current = 0;
          seqRef.current = 0;
        }
      }
      // State AND count both come from the local-restore ledger, never from
      // `events`. Using two different populations previously rendered
      // "✓ 本地缓存 0" next to locally restored messages, and let one live WS
      // event turn a genuinely empty local store into a reported hit.
      const localRestored = recordLocalRestore(verifiedStored);
      updateHistoryStep(
        'cache',
        localRestored > 0 ? 'done' : 'empty',
        'bootstrap',
        localRestored,
      );
      if (verifiedStored.length > 0) {
        const existing = getSharedTimelineBase(cacheKey!, eventsRef.current, MAX_MEMORY_EVENTS);
        const restored = mergeTimelineEventsForWindow(existing, stored, retainedTimelineMergeLimit(existing));
        setCachedEvents(cacheKey!, restored);
        const restoreScope: ReconnectSendScope = {
          externalRelayOrigin,
          accountUserId: resolveWsAccountUserId(activeWsRef.current),
          serverId,
          sessionName: sessionId ?? '',
        };
        const visibleRestored = applyPendingOptimisticRestore(cacheKey!, restored, restoreScope, activeWsRef.current);
        setEvents((prev) => (prev === visibleRestored ? prev : visibleRestored));
        setLoading(false);
        if (rawToMigrate.length > 0 && rawSessionIdForFallback) {
          db.migrateRawToScoped(rawSessionIdForFallback, cacheKey!, rawToMigrate).catch(() => { /* best-effort */ });
        }
        // Only treat this session as "fully loaded" (path-2 skip on re-open)
        // when the restored set is NOT a low-completeness tail. IDB can hold
        // just a WS-replay tail (daemon closed before flushing full history);
        // locking historyLoadedRef on that would make every re-open hit path-2
        // (tail backfill only) and never self-heal the truncation.
        const verifiedRestored = filterVerifiedEventsForCursor(cacheKey, restored);
        const restoredLooksComplete = !isLowCompletenessSeed(verifiedRestored);
        // Single completeness gate (see markHistoryLoadedIfComplete): only a
        // NON-low-completeness restore locks path-2. A truncated tail stays
        // unlocked so re-open re-reads/self-heals.
        markHistoryLoadedIfComplete(verifiedRestored);
        // The restore proves this key's store opened and is readable, which is
        // the only safe moment to trim it. Fire-and-forget: it must never sit
        // in front of the paint we just did.
        //
        // A restore that is ENTIRELY last-value signals is the blank-pane
        // signature: the bounded window held nothing the chat can render. That
        // pane is already wrong on screen, so the drain that fixes it should
        // not wait out the usual idle delay.
        // "Nothing the user can see", not merely "all last-value": a window of
        // 299 signals plus one assistant.thinking or transport.queue row also
        // renders empty, and would otherwise have waited out the idle delay.
        const restoreIsAllSignals = restored.length > 0
          && !restored.some((event) => isGuaranteedVisibleTimelineEvent(event));
        scheduleLocalHistoryPrune(cacheKey!, 0, true, restoreIsAllSignals, sessionId);
        requestDaemonHistory(false, MAX_MEMORY_EVENTS, verifiedRestored);
        // Background HTTP backfill — IDB is authoritative only up to the last
        // WS event; reopening after a mid-chat close may leave a gap. A
        // low-completeness restore pulls the full newest window instead of a
        // tail catch-up so the bulk history below the seed is recovered.
        if (shouldBootstrapVisibleHistory) {
          fireHttpBackfillRef.current(200, restoredLooksComplete
            ? { cooldownMs: MOUNT_BACKFILL_COOLDOWN_MS, phase: 'bootstrap' }
            : { cooldownMs: 0, phase: 'bootstrap', mode: 'manualLatestWindow' });
        }
        // Phase 2 (split-key heal): scoped had data, but the bare key may ALSO
        // hold a segment (serverId resolved mid-session). Merge it in the
        // background — fire-and-forget so it never blocks the scoped first paint.
        if (rawSessionIdForFallback && !rawAlreadyRead) {
          mergeRawSegmentLaterRef.current(db, rawSessionIdForFallback, cacheKey!, scopedReadMigrationGen);
        }
      } else {
        // Empty local read — a genuine cold start OR a transient IDB read
        // failure (both surface as empty here). FAIL-SAFE: do NOT wipe an
        // already-shown seed. The previous code did
        // `setEvents(prev => prev.filter(isLocalOptimisticUserMessage))` here,
        // which is exactly what turned a seeded/snapshot-painted pane blank when
        // the scoped read missed (split-key) or the open transiently failed.
        // We keep the seed, ask the daemon (visible if active) + HTTP to fill
        // in (authoritative history reconciles by eventId), and leave
        // `historyLoadedRef` unset so a dep-churn re-run / ↻ / the IDB-open
        // backoff retry can re-read the local store if data appears.
        if (shouldBootstrapVisibleHistory && wsConnected) {
          if (!coldDaemonRequested) {
            requestDaemonHistory(true, undefined, undefined, !isActiveSessionRef.current);
            coldDaemonRequested = true;
          }
          // The local read has settled empty; the already-running daemon step
          // now owns visible progress, so local loading must not keep the pane
          // in an IDB-only spinner.
          setLoading(false);
        } else {
          setLoading(false);
          // Nothing was fetched. Say WHICH it is instead of letting the status
          // fall back to a blanket idle, which reads as "history settled" and
          // renders the empty-chat placeholder while the fetch is still coming.
          if (!shouldBootstrapVisibleHistory) {
            // Inactive timelines deliberately never issue the request, so this
            // is terminal now — a spinner here would never resolve.
            updateHistoryStep('daemon', 'offline', 'bootstrap');
          } else {
            // Active but no socket: the bootstrap effect re-runs on connect, so
            // the fetch really is still coming. Bounded so it cannot hang.
            updateHistoryStep('daemon', 'pending', 'bootstrap');
            if (daemonWaitTimerRef.current) clearTimeout(daemonWaitTimerRef.current);
            daemonWaitTimerRef.current = setTimeout(() => {
              daemonWaitTimerRef.current = null;
              if (cacheKeyRef.current !== cacheKey) return;
              updateHistoryStep('daemon', 'offline', 'bootstrap');
            }, DAEMON_CONNECT_WAIT_MS);
            daemonWaitTimerRef.current.unref?.();
          }
        }
        if (shouldBootstrapVisibleHistory) {
          // IDB came back EMPTY. If a low-completeness seed (localStorage tail
          // snapshot / WS replay tail) is already painted, a tail-mode backfill
          // would anchor afterTs at the seed's newest ts and never fetch the
          // bulk history BELOW it — the "open the chat and only the latest few
          // messages show; force-refresh fixes it" bug. With no IDB backing that
          // seed is definitionally truncated, so pull the full newest window (no
          // lower bound), exactly like forceRefresh's manualLatestWindow. A truly
          // blank pane (no seed) keeps the tail path — afterTs=undefined there
          // already fetches the full window — and is additionally covered by the
          // blank-pane self-heal effect.
          const truncatedSeedShowing = eventsRef.current.length > 0;
          fireHttpBackfillRef.current(200, truncatedSeedShowing
            ? { cooldownMs: 0, phase: 'bootstrap', mode: 'manualLatestWindow', force: true }
            : { cooldownMs: 0, phase: 'bootstrap', force: true });
        }
      }
    };
    if (shouldBootstrapVisibleHistory) {
      // Active session: race straight to IDB so the open window paints with
      // full local history ASAP.
      load().catch(() => {});
    } else {
      // Inactive: short stagger so the active session's IDB read can kick
      // off first. We intentionally do NOT save a handle to cancel on
      // cleanup — see the long comment above for why cancelling here
      // would let dep churn starve background sessions forever.
      setTimeout(() => { if (!cancelled) load().catch(() => {}); }, 80);
    }
    return () => {
      cancelled = true;
      if (coldDaemonTimer) clearTimeout(coldDaemonTimer);
    };
  }, [buildForwardHistoryArgs, cacheKey, clearForwardHistoryTimeout, clearHttpBackfillTimer, disableHistory, getLocalCacheCursorTs, isActiveSession, isIncognito, sendForwardHistoryRequest, sessionId, shouldBootstrapVisibleHistory, ws, wsConnected]);

  const wsRef = useRef(ws);
  wsRef.current = ws;
  const sessionIdRef = useRef(sessionId);
  sessionIdRef.current = sessionId;

  useEffect(() => {
    if (!ws || !sessionId) return;
    const resolvedAccount = resolveWsAccountUserId(ws);
    const unsubWs = registerReconnectOutboxWs({
      externalRelayOrigin,
      accountUserId: resolvedAccount,
      serverId,
      sessionName: sessionId,
    }, ws);
    const unsubBgErr = registerBackgroundTerminalErrorHandler({
      externalRelayOrigin,
      accountUserId: resolvedAccount,
      serverId,
    }, (_scopeKey, bgSessionName, cmdId, err) => {
      if (bgSessionName === sessionIdRef.current) return;
      const bgCacheKey = scopeCacheKey(scopeRelayServerId(serverId ?? null, externalRelayOrigin), bgSessionName);
      const bgScope: ReconnectSendScope = {
        externalRelayOrigin,
        accountUserId: resolvedAccount,
        serverId,
        sessionName: bgSessionName,
      };
      // Durably record terminal error BEFORE checking in-memory cache so evicted
      // sessions never re-send a terminally rejected command on cold reload.
      recordSettledPendingOptimisticCommand(
        bgCacheKey,
        bgScope,
        cmdId,
        { terminalError: formatSessionSendErrorMessage(err) },
        { isIncognito: isCacheKeyIncognito(bgCacheKey) },
      );
      const cached = getCachedEvents(bgCacheKey);
      if (!cached || cached.length === 0) return;
      const idx = cached.findIndex((e) => (
        isLocalOptimisticUserMessage(e)
        && e.payload.commandId === cmdId
        && doesOriginScopeMatch(readOptimisticOriginScope(e.payload), bgScope)
      ));
      if (idx < 0) return;
      const next = [...cached];
      const existing = next[idx]!;
      next[idx] = {
        ...existing,
        payload: {
          ...existing.payload,
          pending: false,
          failed: true,
          failureReason: formatSessionSendErrorMessage(err),
        },
      };
      setCachedEvents(bgCacheKey, next);
    }, ws);
    return () => {
      unsubWs();
      unsubBgErr();
    };
  }, [externalRelayOrigin, serverId, sessionId, ws]);

  const currentOutboxScope = useCallback((targetSession?: string): ReconnectSendScope => ({
    externalRelayOrigin,
    accountUserId: resolveWsAccountUserId(wsRef.current),
    serverId,
    sessionName: targetSession ?? sessionIdRef.current ?? '',
  }), [externalRelayOrigin, serverId]);

  // Map of commandId → optimistic eventId for O(1) lookup on command.ack / dedup.
  const optimisticIdsByCommandRef = useRef(new Map<string, string>());
  // Frozen immutable scope captured when each optimistic commandId was created
  // so implicit account switches (A -> B) NEVER reroute A's retry/timer onto B.
  const optimisticScopesByCommandRef = useRef(new Map<string, ReconnectSendScope>());
  const getCommandOutboxScope = useCallback((commandId: string, targetSession?: string): ReconnectSendScope => (
    optimisticScopesByCommandRef.current.get(commandId) ?? currentOutboxScope(targetSession)
  ), [currentOutboxScope]);
  // Per-commandId timeout handle so we can flip perpetual-spinner entries to failed.
  const optimisticTimersRef = useRef(new Map<string, ReturnType<typeof setTimeout>>());
  const silenceRetryTimersRef = useRef(new Map<string, ReturnType<typeof setTimeout>>());
  const reconnectReplayTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const settledCommandIdsRef = useRef(new Set<string>());
  const settledCommandOrderRef = useRef<string[]>([]);

  // Per-commandId auto-retry bookkeeping. `attempts` counts only WS retries
  // (HTTP fallback is the final attempt and isn't counted). `timer` lets us
  // cancel a pending retry if the message settles (ack/echo) before the
  // backoff fires. `payloads` snapshots the message text + extra at first
  // failure so a transient empty `events` array (async IDB load completing
  // mid-retry) can't strand the retry chain without something to send. Maps
  // are pruned in `clearAutoRetryState`.
  // Track commandIds that received a transient command.failed while mounted so
  // unrelated progress events can never settle them even before retry fires or
  // if the outbox entry is temporarily absent.
  const transientFailedCommandIdsRef = useRef(new Set<string>());
  const autoRetryAttemptsRef = useRef(new Map<string, number>());
  const autoRetryTimersRef = useRef(new Map<string, ReturnType<typeof setTimeout>>());
  const autoRetryPayloadsRef = useRef(new Map<string, { text: string; extra: Record<string, unknown> }>());

  const addInMemorySettledCommandId = useCallback((commandId: string) => {
    if (!commandId || settledCommandIdsRef.current.has(commandId)) return;
    settledCommandIdsRef.current.add(commandId);
    settledCommandOrderRef.current.push(commandId);
    while (settledCommandOrderRef.current.length > 500) {
      const old = settledCommandOrderRef.current.shift();
      if (old) settledCommandIdsRef.current.delete(old);
    }
  }, []);

  const rememberSettledCommandId = useCallback((
    commandId: string,
    options?: { onlyIfTracked?: boolean },
  ) => {
    if (!commandId) return;
    const settledScope = getCommandOutboxScope(commandId);
    const settledOutbox = settleReconnectOutboxEntry(settledScope, commandId, wsRef.current, 'echo');
    recordSettledPendingOptimisticCommand(cacheKeyRef.current, settledScope, commandId, 'echo', {
      isIncognito: Boolean(cacheKeyRef.current && isCacheKeyIncognito(cacheKeyRef.current)),
      ws: wsRef.current,
      onlyIfTracked: options?.onlyIfTracked === true && !settledOutbox,
    });
    optimisticScopesByCommandRef.current.delete(commandId);
    transientFailedCommandIdsRef.current.delete(commandId);
    addInMemorySettledCommandId(commandId);
  }, [addInMemorySettledCommandId, currentOutboxScope]);

  const clearOptimisticTimer = useCallback((commandId: string) => {
    const timer = optimisticTimersRef.current.get(commandId);
    if (timer) {
      clearTimeout(timer);
      optimisticTimersRef.current.delete(commandId);
    }
  }, []);

  const clearSilenceRetryTimer = useCallback((commandId: string) => {
    const timer = silenceRetryTimersRef.current.get(commandId);
    if (timer) {
      clearTimeout(timer);
      silenceRetryTimersRef.current.delete(commandId);
    }
  }, []);

  // Drop any pending auto-retry timer + attempt counter + cached payload for
  // this commandId. Called when the message is settled (ack / echo / explicit
  // retry / mark failed) so a delayed retry can't resurrect a settled bubble.
  const clearAutoRetryState = useCallback((commandId: string) => {
    if (!commandId) return;
    const timer = autoRetryTimersRef.current.get(commandId);
    if (timer) {
      clearTimeout(timer);
      autoRetryTimersRef.current.delete(commandId);
    }
    clearSilenceRetryTimer(commandId);
    autoRetryAttemptsRef.current.delete(commandId);
    autoRetryPayloadsRef.current.delete(commandId);
  }, [clearSilenceRetryTimer]);

  const isDelegationOptimisticCommand = useCallback((commandId: string): boolean => {
    const eventId = optimisticIdsByCommandRef.current.get(commandId);
    if (!eventId) return false;
    const event = eventsRef.current.find((candidate) => candidate.eventId === eventId);
    const resendExtra = event?.payload?._resendExtra;
    return isRecord(resendExtra) && Object.prototype.hasOwnProperty.call(resendExtra, AGENT_DELEGATION_TARGET_FIELD);
  }, []);

  // Flip a pending optimistic entry to failed state (red "!" bubble with retry).
  const markOptimisticFailed = useCallback((commandId: string, error?: string) => {
    if (!commandId) return;
    if (settledCommandIdsRef.current.has(commandId)) return;
    const failScope = getCommandOutboxScope(commandId);
    settleReconnectOutboxEntry(failScope, commandId, wsRef.current, { terminalError: error ?? 'Send failed' });
    recordSettledPendingOptimisticCommand(cacheKeyRef.current, failScope, commandId, { terminalError: error ?? 'Send failed' }, {
      isIncognito: Boolean(cacheKeyRef.current && isCacheKeyIncognito(cacheKeyRef.current)),
      ws: wsRef.current,
    });
    optimisticScopesByCommandRef.current.delete(commandId);
    transientFailedCommandIdsRef.current.delete(commandId);
    const trackedEventId = optimisticIdsByCommandRef.current.get(commandId);
    clearOptimisticTimer(commandId);
    clearAutoRetryState(commandId);
    setEvents((prev) => {
      const base = getSharedTimelineBase(cacheKeyRef.current, prev, MAX_MEMORY_EVENTS);
      const idx = trackedEventId
        ? base.findIndex((e) => e.eventId === trackedEventId)
        : base.findIndex((e) => (
          isLocalOptimisticUserMessage(e)
          && e.payload.commandId === commandId
          && doesOriginScopeMatch(readOptimisticOriginScope(e.payload), failScope, wsRef.current)
        ));
      if (idx < 0) return base;
      const existing = base[idx]!;
      const resolvedEventId = existing.eventId;
      optimisticIdsByCommandRef.current.set(commandId, resolvedEventId);
      // Only dedup against a confirmed echo carrying the EXACT same commandId
      // so an older message with identical text can never swallow this send.
      const hasConfirmedEcho = base.some((e) =>
        e.type === 'user.message'
        && e.eventId !== resolvedEventId
        && !isLocalOptimisticUserMessage(e)
        && !e.payload.pending
        && !e.payload.failed
        && getUserMessageCommandId(e) === commandId,
      );
      if (hasConfirmedEcho) {
        optimisticIdsByCommandRef.current.delete(commandId);
        rememberSettledCommandId(commandId);
        const next = base.filter((e) => e.eventId !== resolvedEventId);
        if (cacheKeyRef.current) setCachedEvents(cacheKeyRef.current, next);
        return next;
      }
      const payload: Record<string, unknown> = {
        ...existing.payload,
        pending: false,
        failed: true,
      };
      delete payload.queued;
      if (error) payload.failureReason = error;
      const updated = [...base];
      updated[idx] = { ...existing, payload };
      if (cacheKeyRef.current) setCachedEvents(cacheKeyRef.current, updated);
      // N-R2 fix (audit 0419d1ac-1f4) — settle commandId only after
      // SUCCESSFULLY flipping the bubble to failed. This pairs with
      // `markOptimisticAccepted`'s new top-of-function settle guard:
      // once terminal-failed, a late `accepted` receipt must NOT revive
      // the bubble. Without this `rememberSettledCommandId` call here
      // (the previous code only settled on the confirmed-echo path at
      // line 962), an error→accepted sequence would leave the bubble
      // as `acked: true, failed: false` — the inverse of bug 1.
      rememberSettledCommandId(commandId);
      return updated;
    });
  }, [clearAutoRetryState, clearOptimisticTimer, rememberSettledCommandId]);

  /**
   * Auto-retry an optimistic send when the server surfaces `command.failed`.
   *
   * Strategy (per "发送失败至少重试 2-3 次后再 HTTP watch 兜底，最终失败"):
   *   1. WS retry up to CLIENT_RETRY_MAX_ATTEMPTS times with exponential
   *      backoff. Same `commandId` is reused — the server clears inflight on
   *      `command.failed` (and dedup only blocks already-acked ids), so a
   *      replay with the same id is treated as a fresh dispatch.
   *   2. After WS retries exhausted, attempt one HTTP-send via the pod-sticky
   *      `/api/server/:serverId/session/send` endpoint. This succeeds even
   *      when the browser WS is broken because it doesn't depend on the same
   *      socket — only on serverId routing reaching the daemon's pod.
   *   3. Only after both fail, mark the bubble red so the user sees failure.
   *
   * The bubble stays in `pending` state throughout the retry chain so the
   * user doesn't see flicker between "❌" and "↻". The optimistic 90s timer
   * (separate) is the ultimate safety net if every retry is silently dropped.
   */
  // Shared bounded half-open WS silence -> HTTP fallback timer so every WS
  // retry/send (initial silence retry OR command.failed auto-retry) always
  // schedules a finite next wake strictly through the unified outbox.
  const armPostWsSilenceHttpFallback = useCallback((
    commandId: string,
    targetSessionId: string,
    expectedAutoRetryAttempt: number,
  ) => {
    clearSilenceRetryTimer(commandId);
    const httpTimer = setTimeout(() => {
      silenceRetryTimersRef.current.delete(commandId);
      if (settledCommandIdsRef.current.has(commandId)) return;
      if (autoRetryTimersRef.current.has(commandId)) return;
      if ((autoRetryAttemptsRef.current.get(commandId) ?? 0) !== expectedAutoRetryAttempt) return;
      const latestEvent = eventsRef.current.find((e) =>
        isLocalOptimisticUserMessage(e) && e.payload.commandId === commandId,
      );
      if (!latestEvent || latestEvent.payload.pending !== true || latestEvent.payload.acked === true || latestEvent.payload.failed === true) {
        return;
      }
      const latestScope = getCommandOutboxScope(commandId, targetSessionId);
      const latestEntry = getReconnectOutboxEntry(latestScope, commandId, wsRef.current);
      if (!latestEntry || latestEntry.inFlight || latestEntry.httpAccepted) return;
      if (!serverId) {
        markReconnectOutboxEntryRetryable(latestScope, commandId, undefined, wsRef.current);
        return;
      }
      void flushReconnectOutboxForScope(latestScope, {
        force: true,
        preferHttp: true,
        ws: wsRef.current,
      });
    }, UNACKED_HTTP_FALLBACK_DELAY_MS);
    silenceRetryTimersRef.current.set(commandId, httpTimer);
  }, [clearSilenceRetryTimer, getCommandOutboxScope, serverId]);

  const scheduleAutoRetry = useCallback((
    commandId: string,
    sessionName: string,
    reasonStr: AckFailureReason | 'timeout',
  ) => {
    if (!commandId) return;
    if (settledCommandIdsRef.current.has(commandId)) return;
    clearSilenceRetryTimer(commandId);
    const retryScope = getCommandOutboxScope(commandId, sessionName);
    // Immediately protect this command against unrelated progress events across
    // ALL branches (normal bubble, no bubble, in-flight, waiting for backoff)
    // without unlocking an in-flight request or disrupting timers.
    transientFailedCommandIdsRef.current.add(commandId);
    markReconnectOutboxEntryEverOfflineOrFailed(retryScope, commandId, wsRef.current);
    const outboxEntry = getReconnectOutboxEntry(retryScope, commandId, wsRef.current);
    if (outboxEntry?.inFlight) return;
    const matchingEvent = eventsRef.current.find((e) => (
      isLocalOptimisticUserMessage(e)
      && e.payload.commandId === commandId
      && doesOriginScopeMatch(readOptimisticOriginScope(e.payload), retryScope, wsRef.current)
    ));
    const eventId = optimisticIdsByCommandRef.current.get(commandId) ?? matchingEvent?.eventId;
    if (!eventId) {
      // Queued transport sends live in the reconnect outbox with NO timeline bubble;
      // never call markOptimisticFailed (which would settle and delete them!).
      if (outboxEntry) {
        markReconnectOutboxEntryRetryable(retryScope, commandId, undefined, wsRef.current);
        return;
      }
      // Optimistic event was removed — nothing to retry, just mark failed.
      markOptimisticFailed(commandId, formatOptimisticFailureReason(reasonStr));
      return;
    }
    optimisticIdsByCommandRef.current.set(commandId, eventId);

    const event = eventsRef.current.find((e) => e.eventId === eventId);
    if (event && event.payload && event.payload.pending === false && event.payload.failed !== true) {
      return;
    }
    const cachedPayload = autoRetryPayloadsRef.current.get(commandId);
    const eventText = String(event?.payload?.text ?? cachedPayload?.text ?? '');
    const eventExtra = (event?.payload?._resendExtra && typeof event.payload._resendExtra === 'object')
      ? (event.payload._resendExtra as Record<string, unknown>)
      : (cachedPayload?.extra ?? {});

    const text = eventText;
    if (!text) {
      markOptimisticFailed(commandId, formatOptimisticFailureReason(reasonStr));
      return;
    }
    // Only drop if an authoritative echo with the EXACT same commandId exists.
    if (eventsRef.current.some((candidate) => (
      candidate.eventId !== eventId
      && candidate.type === 'user.message'
      && !isLocalOptimisticUserMessage(candidate)
      && !candidate.payload.pending
      && !candidate.payload.failed
      && getUserMessageCommandId(candidate) === commandId
    ))) {
      removeOptimisticMessage(commandId);
      rememberSettledCommandId(commandId);
      return;
    }
    const resendExtra = eventExtra;
    autoRetryPayloadsRef.current.set(commandId, { text, extra: resendExtra });

    const attempts = autoRetryAttemptsRef.current.get(commandId) ?? 0;

    // Exhausted WS retries → HTTP fallback strictly through the unified outbox
    // dispatcher (single-flight inFlight, AbortController timeout, exact scope,
    // real write count, FIFO head check).
    if (attempts >= CLIENT_RETRY_MAX_ATTEMPTS) {
      if (!serverId) {
        markReconnectOutboxEntryRetryable(retryScope, commandId, undefined, wsRef.current);
        return;
      }
      autoRetryAttemptsRef.current.set(commandId, attempts + 1);
      if (!getReconnectOutboxEntry(retryScope, commandId, wsRef.current)) {
        enqueueReconnectOutboxEntry({
          scope: retryScope,
          commandId,
          text,
          extra: resendExtra,
          ws: wsRef.current,
          everOfflineOrFailed: true,
          onTerminalError: (id, err) => markOptimisticFailed(id, formatSessionSendErrorMessage(err)),
          onRequestBackfill: () => fireHttpBackfillRef.current(0, { phase: 'refresh', cooldownMs: 1_500 }),
        });
      }
      markReconnectOutboxEntryRetryable(retryScope, commandId, { delayMs: 0 }, wsRef.current);
      void flushReconnectOutboxForScope(retryScope, {
        force: true,
        preferHttp: true,
        ws: wsRef.current,
      });
      return;
    }

    const existingTimer = autoRetryTimersRef.current.get(commandId);
    if (existingTimer) clearTimeout(existingTimer);

    const delay = CLIENT_RETRY_DELAYS_MS[Math.min(attempts, CLIENT_RETRY_DELAYS_MS.length - 1)];
    autoRetryAttemptsRef.current.set(commandId, attempts + 1);

    const timer = setTimeout(() => {
      autoRetryTimersRef.current.delete(commandId);
      if (settledCommandIdsRef.current.has(commandId)) return;
      const stillTracked = optimisticIdsByCommandRef.current.get(commandId);
      if (stillTracked !== eventId) return;
      const currentEvent = eventsRef.current.find((e) => e.eventId === eventId);
      if (currentEvent && currentEvent.payload && currentEvent.payload.pending === false && currentEvent.payload.failed !== true) {
        return;
      }

      const wsClient = wsRef.current;
      const frozenScope = getCommandOutboxScope(commandId, sessionName);
      // Route ALL retries strictly through the unified outbox dispatcher so
      // implicit account mismatches, FIFO heads, inFlight locks, and real
      // write counting (duplicate_command_id) can never be bypassed.
      const beforeEntry = getReconnectOutboxEntry(frozenScope, commandId, wsClient);
      if (!beforeEntry) return;
      const beforeLastSent = beforeEntry.lastSentAtMs;
      const hadWsBefore = Boolean(wsClient && wsClient.connected);
      const expectedAttempt = autoRetryAttemptsRef.current.get(commandId) ?? 0;
      void flushReconnectOutboxForScope(frozenScope, {
        force: true,
        keepParkedCommandId: commandId,
        ws: wsClient,
      }).then((dispatched) => {
        if (settledCommandIdsRef.current.has(commandId)) return;
        const latest = getReconnectOutboxEntry(frozenScope, commandId, wsRef.current);
        if (!latest || latest.inFlight || latest.httpAccepted) return;
        const thisEntryWritten = dispatched > 0 && latest.lastSentAtMs !== beforeLastSent;
        if (thisEntryWritten && hadWsBefore && latest.lastTransport === 'ws') {
          armPostWsSilenceHttpFallback(commandId, sessionName, expectedAttempt);
          return;
        }
        if (latest.parkedByTimeline) {
          markReconnectOutboxEntryRetryable(frozenScope, commandId, { delayMs: UNACKED_SILENCE_RETRY_MS }, wsRef.current);
          return;
        }
        if (dispatched === 0 && !hasEarlierUnsettledOutboxEntry(frozenScope, commandId, wsRef.current)) {
          autoRetryAttemptsRef.current.set(commandId, CLIENT_RETRY_MAX_ATTEMPTS);
        }
      });
    }, delay);
    autoRetryTimersRef.current.set(commandId, timer);
  }, [armPostWsSilenceHttpFallback, clearSilenceRetryTimer, getCommandOutboxScope, markOptimisticFailed, rememberSettledCommandId, serverId]);

  const armSilenceRetryTimer = useCallback((
    commandId: string,
    targetSessionId: string,
    delayMs = UNACKED_SILENCE_RETRY_MS,
  ) => {
    if (!commandId || !targetSessionId) return;
    if (settledCommandIdsRef.current.has(commandId)) return;
    if (autoRetryTimersRef.current.has(commandId) || (autoRetryAttemptsRef.current.get(commandId) ?? 0) > 0) return;
    const initialScope = getCommandOutboxScope(commandId, targetSessionId);
    const outboxEntry = getReconnectOutboxEntry(initialScope, commandId, wsRef.current);
    if (outboxEntry?.inFlight || outboxEntry?.httpAccepted) return;
    clearSilenceRetryTimer(commandId);
    const timer = setTimeout(() => {
      silenceRetryTimersRef.current.delete(commandId);
      if (settledCommandIdsRef.current.has(commandId)) return;
      if (autoRetryTimersRef.current.has(commandId) || (autoRetryAttemptsRef.current.get(commandId) ?? 0) > 0) return;
      const trackedId = optimisticIdsByCommandRef.current.get(commandId);
      const currentEvent = eventsRef.current.find((e) =>
        trackedId
          ? e.eventId === trackedId
          : (isLocalOptimisticUserMessage(e) && e.payload.commandId === commandId),
      );
      if (!currentEvent || currentEvent.payload.pending !== true || currentEvent.payload.acked === true || currentEvent.payload.failed === true) {
        return;
      }
      const text = String(currentEvent.payload.text ?? '');
      if (!text) {
        markOptimisticFailed(commandId, 'timeout');
        return;
      }

      const wsClient = wsRef.current;
      const silenceScope = getCommandOutboxScope(commandId, targetSessionId);
      const currentOutboxEntry = getReconnectOutboxEntry(silenceScope, commandId, wsClient);
      // Frozen-scope safety: if the entry no longer belongs to this target or is
      // already in-flight / HTTP-accepted / behind an unsettled FIFO head, NEVER
      // bypass the outbox with a direct WS/HTTP write!
      if (!currentOutboxEntry) return;
      if (currentOutboxEntry.inFlight || currentOutboxEntry.httpAccepted) return;
      if (hasEarlierUnsettledOutboxEntry(silenceScope, commandId, wsClient)) {
        markReconnectOutboxEntryRetryable(silenceScope, commandId, { delayMs: 0 }, wsClient);
        void flushReconnectOutboxForScope(silenceScope, { ws: wsClient });
        return;
      }

      // Dispatch strictly through the unified outbox (enforces account/relay
      // match, real write count, FIFO, inFlight, and AbortController timeout).
      const beforeLastSent = currentOutboxEntry.lastSentAtMs;
      const hadWsBefore = Boolean(wsClient && wsClient.connected);
      const expectedAttempt = autoRetryAttemptsRef.current.get(commandId) ?? 0;
      void flushReconnectOutboxForScope(silenceScope, {
        force: true,
        keepParkedCommandId: commandId,
        ws: wsClient,
      }).then((dispatched) => {
        if (settledCommandIdsRef.current.has(commandId)) return;
        const afterEntry = getReconnectOutboxEntry(silenceScope, commandId, wsRef.current);
        if (!afterEntry || afterEntry.inFlight || afterEntry.httpAccepted) return;
        const thisEntryWritten = dispatched > 0 && afterEntry.lastSentAtMs !== beforeLastSent;
        if (thisEntryWritten && hadWsBefore && afterEntry.lastTransport === 'ws') {
          armPostWsSilenceHttpFallback(commandId, targetSessionId, expectedAttempt);
          return;
        }
        if (afterEntry.parkedByTimeline) {
          markReconnectOutboxEntryRetryable(silenceScope, commandId, { delayMs: UNACKED_SILENCE_RETRY_MS }, wsRef.current);
        }
      });
    }, Math.max(0, delayMs));
    silenceRetryTimersRef.current.set(commandId, timer);
  }, [armPostWsSilenceHttpFallback, clearSilenceRetryTimer, getCommandOutboxScope, markOptimisticFailed]);

  const scheduleReconnectUnackedReplay = useCallback(() => {
    const targetSessionId = sessionIdRef.current;
    if (reconnectReplayTimerRef.current) clearTimeout(reconnectReplayTimerRef.current);
    reconnectReplayTimerRef.current = setTimeout(() => {
      reconnectReplayTimerRef.current = null;
      const wsClient = wsRef.current;
      scheduleCoalescedTargetFlush({
        externalRelayOrigin,
        accountUserId: resolveWsAccountUserId(wsClient),
        serverId,
      }, {
        force: true,
        ws: wsClient,
      });
      if (!targetSessionId || sessionIdRef.current !== targetSessionId) return;
      const current = getSharedTimelineBase(cacheKeyRef.current, eventsRef.current, MAX_MEMORY_EVENTS);
      const pendingEvents = current
        .filter((event) => (
          isLocalOptimisticUserMessage(event)
          && event.payload.pending === true
          && event.payload.acked !== true
          && event.payload.failed !== true
        ))
        .sort((a, b) => (a.ts ?? 0) - (b.ts ?? 0));
      const scope = currentOutboxScope(targetSessionId);
      for (const event of pendingEvents) {
        if (isTruncatedTimelinePreview(event)) continue;
        const cmdId = typeof event.payload.commandId === 'string' ? event.payload.commandId : '';
        if (!cmdId || settledCommandIdsRef.current.has(cmdId)) continue;
        const originScope = readOptimisticOriginScope(event.payload);
        if (originScope && !doesOriginScopeMatch(originScope, scope, wsClient)) continue;
        const entryScope = originScope ?? getCommandOutboxScope(cmdId, targetSessionId);
        if (!optimisticIdsByCommandRef.current.has(cmdId)) {
          optimisticIdsByCommandRef.current.set(cmdId, event.eventId);
        }
        if (originScope) optimisticScopesByCommandRef.current.set(cmdId, entryScope);
        // Outbox entries are flushed strictly FIFO via scheduleCoalescedTargetFlush.
        if (hasReconnectOutboxEntry(entryScope, cmdId, wsClient)) continue;
        if (getPersistedPendingSettledOutcome(cacheKeyRef.current, entryScope, cmdId, wsClient)) continue;
        if (autoRetryTimersRef.current.has(cmdId)) continue;
        clearSilenceRetryTimer(cmdId);
        autoRetryAttemptsRef.current.delete(cmdId);
        scheduleAutoRetry(cmdId, targetSessionId, 'daemon_offline');
      }
    }, RECONNECT_UNACKED_REPLAY_DELAY_MS);
  }, [clearSilenceRetryTimer, currentOutboxScope, externalRelayOrigin, getCommandOutboxScope, scheduleAutoRetry, serverId]);

  // Remove an optimistic entry entirely — used by the retry button so the retry
  // doesn't leave behind the failed bubble (the fresh send re-renders it).
  const removeOptimisticMessage = useCallback((commandId: string) => {
    if (!commandId) return;
    const removeScope = getCommandOutboxScope(commandId);
    settleReconnectOutboxEntry(removeScope, commandId, wsRef.current, 'echo');
    recordSettledPendingOptimisticCommand(cacheKeyRef.current, removeScope, commandId, 'echo', {
      isIncognito: Boolean(cacheKeyRef.current && isCacheKeyIncognito(cacheKeyRef.current)),
      ws: wsRef.current,
    });
    optimisticScopesByCommandRef.current.delete(commandId);
    transientFailedCommandIdsRef.current.delete(commandId);
    const eventId = optimisticIdsByCommandRef.current.get(commandId);
    optimisticIdsByCommandRef.current.delete(commandId);
    clearOptimisticTimer(commandId);
    clearAutoRetryState(commandId);
    setEvents((prev) => {
      const base = getSharedTimelineBase(cacheKeyRef.current, prev, MAX_MEMORY_EVENTS);
      const next = eventId
        ? base.filter((e) => e.eventId !== eventId)
        : base.filter((e) => !(isLocalOptimisticUserMessage(e) && e.payload.commandId === commandId));
      if (next.length === base.length) return base;
      if (cacheKeyRef.current) setCachedEvents(cacheKeyRef.current, next);
      return next;
    });
  }, [clearAutoRetryState, clearOptimisticTimer]);

  // A message the queue now lists is shown in one place only:
  //  - a FIFO send retires its local bubble; its card in the composer queue
  //    strip (edit / undo / append) is its "queued" display until delivery;
  //  - an Append send has no strip card and is never retired, so its own bubble
  //    carries a small "Queued" marker while its id is listed (cleared on
  //    delivery, failure, or when the real echo replaces the bubble).
  // `markAppendQueued: false` is for the delivery path, where the id is being
  // removed from the queue rather than reported as still queued.
  const reconcileQueuedOptimisticEntries = useCallback((
    queuedEntries: Array<{ clientMessageId?: string }>,
    options?: { markAppendQueued?: boolean },
  ) => {
    if (queuedEntries.length === 0) return;
    const queuedIds = new Set(queuedEntries.map((entry) => entry.clientMessageId).filter(Boolean));
    if (queuedIds.size === 0) return;
    const markAppendQueued = options?.markAppendQueued !== false;
    setEvents((prev) => {
      const base = getSharedTimelineBase(cacheKeyRef.current, prev, MAX_MEMORY_EVENTS);
      let changed = false;
      const next: TimelineEvent[] = [];
      const queueScope = currentOutboxScope(sessionId ?? '');
      for (const event of base) {
        if (!isLocalOptimisticUserMessage(event)) { next.push(event); continue; }
        const commandId = typeof event.payload.commandId === 'string' ? event.payload.commandId : '';
        if (!commandId || !queuedIds.has(commandId)) { next.push(event); continue; }
        if (!doesOriginScopeMatch(readOptimisticOriginScope(event.payload), queueScope, wsRef.current)) {
          next.push(event);
          continue;
        }
        if (isOptimisticAppendUserMessage(event)) {
          if (!markAppendQueued || event.payload.failed === true || event.payload.queued === true) {
            next.push(event);
            continue;
          }
          clearOptimisticTimer(commandId);
          clearAutoRetryState(commandId);
          const qScope = getCommandOutboxScope(commandId);
          settleReconnectOutboxEntry(qScope, commandId, wsRef.current, 'accepted');
          recordSettledPendingOptimisticCommand(cacheKeyRef.current, qScope, commandId, 'accepted', {
            isIncognito: Boolean(cacheKeyRef.current && isCacheKeyIncognito(cacheKeyRef.current)),
            ws: wsRef.current,
          });
          changed = true;
          next.push({ ...event, payload: { ...event.payload, queued: true } });
          continue;
        }
        optimisticIdsByCommandRef.current.delete(commandId);
        rememberSettledCommandId(commandId);
        clearOptimisticTimer(commandId);
        clearAutoRetryState(commandId);
        changed = true;
      }
      if (!changed) return base;
      if (cacheKeyRef.current) setCachedEvents(cacheKeyRef.current, next);
      return next;
    });
  }, [clearAutoRetryState, clearOptimisticTimer, getCommandOutboxScope, rememberSettledCommandId, sessionId]);

  const reconcileQueuedOptimisticMessages = useCallback((
    pendingEntries: unknown,
    pendingMessages: unknown,
    queuePayload?: Record<string, unknown>,
  ) => {
    const reducerPatch = queuePayload
      ? buildTransportPendingSyncPatch({}, queuePayload, sessionId ?? '')
      : {};
    const queuedEntries = reducerPatch.transportPendingMessageEntries
      ?? (queuePayload ? [] : normalizeTransportPendingEntries(pendingEntries, pendingMessages, sessionId ?? ''));
    reconcileQueuedOptimisticEntries(queuedEntries);
  }, [reconcileQueuedOptimisticEntries, sessionId]);

  const markOptimisticAccepted = useCallback((commandId: string, options?: {
    clearPending?: boolean;
    /**
     * The daemon has only RECEIVED the command (`command.ack accepted`): stop
     * the blocking spinner, but keep the command open (not settled) so a later
     * queue failure / error still flips the bubble to a retryable failure and
     * the eventual echo still reconciles it. Delegation commands keep their
     * historical terminal-at-ack behaviour.
     */
    receiptOnly?: boolean;
    queued?: boolean;
  }) => {
    if (!commandId) return;
    // N-R2 fix (audit 0419d1ac-1f4 / O2 选项 D) — `accepted` is a daemon-
    // receipt ack ("I got your command"), NOT a terminal outcome. Two
    // sub-changes make the dual-ack pattern correct:
    //
    //   1. Skip if the commandId is ALREADY terminal-settled (i.e. an
    //      `error` / `conflict` ack arrived first). A late `accepted`
    //      receipt must not reset a previously-failed bubble back to
    //      acked. Without this guard the order error→accepted would
    //      revive a failed bubble.
    //
    //   2. Don't add this commandId to `settledCommandIdsRef`. Without
    //      this change a subsequent `error` ack was silently swallowed
    //      by `markOptimisticFailed`'s `settledCommandIdsRef.has()`
    //      short-circuit (line ~941) — bug 1 manifested as "message
    //      bypasses queue / shows as sent" even though the daemon
    //      refused it via the F4 record-missing path.
    //
    // Together these make terminal acks (error / conflict / confirmed
    // echo) the only path that writes to `settledCommandIdsRef` — the
    // intended terminal-state semantic.
    if (settledCommandIdsRef.current.has(commandId)) return;
    const acceptScope = getCommandOutboxScope(commandId);
    settleReconnectOutboxEntry(acceptScope, commandId, wsRef.current, 'accepted');
    const clearPending = options?.clearPending === true || isDelegationOptimisticCommand(commandId);
    if (clearPending) {
      recordSettledPendingOptimisticCommand(cacheKeyRef.current, acceptScope, commandId, 'accepted', {
        isIncognito: Boolean(cacheKeyRef.current && isCacheKeyIncognito(cacheKeyRef.current)),
        ws: wsRef.current,
      });
    }
    optimisticScopesByCommandRef.current.delete(commandId);
    transientFailedCommandIdsRef.current.delete(commandId);
    const trackedEventId = optimisticIdsByCommandRef.current.get(commandId);
    clearOptimisticTimer(commandId);
    clearAutoRetryState(commandId);
    let foundMatchingRow = Boolean(trackedEventId);
    setEvents((prev) => {
      const base = getSharedTimelineBase(cacheKeyRef.current, prev, MAX_MEMORY_EVENTS);
      const idx = trackedEventId
        ? base.findIndex((e) => e.eventId === trackedEventId)
        : base.findIndex((e) => (
          isLocalOptimisticUserMessage(e)
          && e.payload.commandId === commandId
          && doesOriginScopeMatch(readOptimisticOriginScope(e.payload), acceptScope, wsRef.current)
        ));
      if (idx < 0) {
        foundMatchingRow = false;
        return base;
      }
      foundMatchingRow = true;
      const existing = base[idx]!;
      optimisticIdsByCommandRef.current.set(commandId, existing.eventId);
      const payload: Record<string, unknown> = {
        ...existing.payload,
        pending: clearPending ? false : true,
        failed: false,
        acked: true,
      };
      if (options?.queued === true) payload.queued = true;
      else if (options?.queued === false) delete payload.queued;
      delete payload.failureReason;
      const updated = [...base];
      updated[idx] = { ...existing, payload };
      if (cacheKeyRef.current) setCachedEvents(cacheKeyRef.current, updated);
      return updated;
    });
    if (foundMatchingRow && clearPending && (isDelegationOptimisticCommand(commandId) || options?.receiptOnly !== true)) {
      rememberSettledCommandId(commandId);
    }
  }, [clearAutoRetryState, clearOptimisticTimer, isDelegationOptimisticCommand, rememberSettledCommandId]);

  const settleOptimisticByCommandAck = useCallback((commandId: string, status: string, error?: unknown, options?: { delegated?: boolean }) => {
    if (!commandId || !status) return;
    if (status === 'error' || status === 'conflict') {
      if (status === 'error' && error === COMMAND_ACK_ERROR_DUPLICATE_COMMAND_ID) {
        const scope = getCommandOutboxScope(commandId);
        if (shouldTreatDuplicateAckAsAccepted(scope, commandId, wsRef.current)) {
          settleReconnectOutboxEntry(scope, commandId, wsRef.current, 'duplicate_retried');
          recordSettledPendingOptimisticCommand(cacheKeyRef.current, scope, commandId, 'duplicate_retried', {
            isIncognito: Boolean(cacheKeyRef.current && isCacheKeyIncognito(cacheKeyRef.current)),
            ws: wsRef.current,
          });
          const hasConfirmedEcho = eventsRef.current.some((candidate) => (
            candidate.type === 'user.message'
            && !isLocalOptimisticUserMessage(candidate)
            && !candidate.payload.pending
            && !candidate.payload.failed
            && getUserMessageCommandId(candidate) === commandId
          ));
          if (hasConfirmedEcho) {
            removeOptimisticMessage(commandId);
            rememberSettledCommandId(commandId);
          } else {
            fireHttpBackfillRef.current(0, { phase: 'refresh', cooldownMs: 1_500 });
            markOptimisticAccepted(commandId, { clearPending: true, receiptOnly: true });
          }
          return;
        }
      }
      markOptimisticFailed(commandId, localizedDelegationAckError(error) ?? (typeof error === 'string' ? error : status));
      return;
    }
    // A successful receipt means the daemon durably accepted the command (the
    // core-lane worker acks within milliseconds, independent of the busy main
    // thread or the agent's queue), NOT that the provider has delivered it.
    // End the blocking spinner now; the command stays open so a later queue
    // failure or error ack can still turn the bubble into a retryable failure.
    markOptimisticAccepted(commandId, { clearPending: true, receiptOnly: options?.delegated !== true });
  }, [markOptimisticAccepted, markOptimisticFailed]);

  const settleOptimisticByCommandAckEvent = useCallback((event: TimelineEvent) => {
    if (event.type !== 'command.ack') return;
    const commandId = typeof event.payload.commandId === 'string' ? event.payload.commandId : '';
    const status = typeof event.payload.status === 'string' ? event.payload.status : '';
    settleOptimisticByCommandAck(commandId, status, event.payload.error, { delegated: event.payload.delegated === true });
  }, [settleOptimisticByCommandAck]);

  const applyTransportQueueEvidence = useCallback((event: QueueEvent) => {
    if (event.sessionName && event.sessionName !== sessionId) return;
    const previous = transportQueueStateRef.current;
    const next = reduceTransportQueueEvent(previous, event);
    transportQueueStateRef.current = next;
    const accepted = next.degradedEvidence.length === previous.degradedEvidence.length;
    if (accepted) {
      reconcileQueuedOptimisticEntries(selectLiveQueueEntries(next));
    }
    if (event.type === 'transport.queue.receipt') {
      settleOptimisticByCommandAck(event.commandId, event.status, event.reason);
      return;
    }
    if (event.type === 'transport.queue.failure') {
      markOptimisticFailed(event.clientMessageId, event.failureReason ?? event.dropReason);
      return;
    }
    if (event.type === 'transport.queue.delivery') {
      markOptimisticAccepted(event.clientMessageId, { clearPending: true, queued: false });
      reconcileQueuedOptimisticEntries([{ clientMessageId: event.clientMessageId }], { markAppendQueued: false });
    }
  }, [markOptimisticAccepted, markOptimisticFailed, reconcileQueuedOptimisticEntries, sessionId, settleOptimisticByCommandAck]);

  const applyTimelineTransportQueueEvidence = useCallback((event: TimelineEvent) => {
    const queueEvent = queueEventFromTimelineEvent(event);
    if (queueEvent) applyTransportQueueEvidence(queueEvent);
  }, [applyTransportQueueEvidence]);

  const retryOptimisticMessage = useCallback((
    oldCommandId: string,
    newCommandId: string,
    text: string,
    opts?: {
      attachments?: Array<Record<string, unknown>>;
      resendExtra?: Record<string, unknown>;
    },
  ) => {
    if (!sessionId || !oldCommandId || !newCommandId) return;
    const oldScope = getCommandOutboxScope(oldCommandId, sessionId);
    settleReconnectOutboxEntry(oldScope, oldCommandId, wsRef.current);
    deletePendingOptimisticCommand(cacheKeyRef.current, oldScope, oldCommandId, wsRef.current);
    optimisticScopesByCommandRef.current.delete(oldCommandId);
    transientFailedCommandIdsRef.current.delete(oldCommandId);
    const eventId = optimisticIdsByCommandRef.current.get(oldCommandId);
    optimisticIdsByCommandRef.current.delete(oldCommandId);
    clearOptimisticTimer(oldCommandId);
    clearAutoRetryState(oldCommandId);
    optimisticIdsByCommandRef.current.set(newCommandId, eventId ?? `${OPTIMISTIC_EVENT_ID_PREFIX}${sessionId}:${newCommandId}`);
    const frozenRetryScope = currentOutboxScope(sessionId);
    optimisticScopesByCommandRef.current.set(newCommandId, frozenRetryScope);
    clearOptimisticTimer(newCommandId);
    clearAutoRetryState(newCommandId);
    enqueueReconnectOutboxEntry({
      scope: frozenRetryScope,
      commandId: newCommandId,
      text,
      extra: opts?.resendExtra,
      attachments: opts?.attachments,
      ws: wsRef.current,
      parkedByTimeline: true,
      ...(wsRef.current?.connected !== false ? { lastTransport: 'ws' as const } : { everOfflineOrFailed: true }),
      onTerminalError: (id, err) => {
        markOptimisticFailed(id, formatSessionSendErrorMessage(err));
      },
      onRequestBackfill: () => {
        fireHttpBackfillRef.current(0, { phase: 'refresh', cooldownMs: 1_500 });
      },
    });

    setEvents((prev) => {
      const base = getSharedTimelineBase(cacheKeyRef.current, prev, MAX_MEMORY_EVENTS);
      const idx = eventId ? base.findIndex((e) => e.eventId === eventId) : -1;
      const payload: Record<string, unknown> = {
        text,
        pending: true,
        failed: false,
        commandId: newCommandId,
        _originScope: serializeCanonicalOriginScope(frozenRetryScope, wsRef.current),
      };
      if (opts?.attachments && opts.attachments.length > 0) payload.attachments = opts.attachments;
      if (opts?.resendExtra && Object.keys(opts.resendExtra).length > 0) payload._resendExtra = opts.resendExtra;
      if (idx >= 0) {
        const existing = base[idx]!;
        const updatedEvent: TimelineEvent = {
          ...existing,
          ts: Date.now(),
          payload: {
            ...existing.payload,
            ...payload,
          },
        };
        delete updatedEvent.payload.failureReason;
        delete updatedEvent.payload.acked;
        delete updatedEvent.payload.queued;
        savePendingOptimisticCommand(cacheKeyRef.current, frozenRetryScope, newCommandId, updatedEvent, {
          isIncognito: Boolean(cacheKeyRef.current && isCacheKeyIncognito(cacheKeyRef.current)),
          ws: wsRef.current,
        });
        const updated = [...base];
        updated[idx] = updatedEvent;
        if (cacheKeyRef.current) setCachedEvents(cacheKeyRef.current, updated);
        return updated;
      }
      const optimisticId = `${OPTIMISTIC_EVENT_ID_PREFIX}${sessionId}:${newCommandId}`;
      optimisticIdsByCommandRef.current.set(newCommandId, optimisticId);
      const event: TimelineEvent = {
        eventId: optimisticId,
        type: 'user.message',
        sessionId,
        ts: Date.now(),
        epoch: 0,
        seq: 0,
        source: 'daemon',
        confidence: 'high',
        payload,
      };
      savePendingOptimisticCommand(cacheKeyRef.current, frozenRetryScope, newCommandId, event, {
        isIncognito: Boolean(cacheKeyRef.current && isCacheKeyIncognito(cacheKeyRef.current)),
        ws: wsRef.current,
      });
      const result = [...base, event];
      recordHookOwnedBareEvents([event]);
      if (cacheKeyRef.current) setCachedEvents(cacheKeyRef.current, result);
      return result;
    });
    armSilenceRetryTimer(newCommandId, sessionId);
  }, [armSilenceRetryTimer, clearAutoRetryState, clearOptimisticTimer, markOptimisticFailed, recordHookOwnedBareEvents, sessionId]);

  const settleOptimisticByTimelineProgress = useCallback((progressEvent: TimelineEvent) => {
    if (!isAuthoritativeSendProgressEvent(progressEvent)) return;
    const pendingCommands = [...optimisticIdsByCommandRef.current.entries()];
    if (pendingCommands.length === 0) return;
    const base = getSharedTimelineBase(cacheKeyRef.current, eventsRef.current, MAX_MEMORY_EVENTS);
    for (const [commandId, optimisticId] of pendingCommands) {
      if (settledCommandIdsRef.current.has(commandId)) continue;
      const optimisticEvent = base.find((event) => event.eventId === optimisticId);
      if (!optimisticEvent || optimisticEvent.type !== 'user.message') continue;
      if (!optimisticEvent.payload.pending && !optimisticEvent.payload.failed) continue;
      // Progress from the already-running turn does not prove that an Append
      // reached the provider boundary. Only its delivery fact or exact
      // user.message echo may settle this optimistic row.
      // Progress from an already-running or unrelated turn must NEVER settle an
      // outbox entry that was offline/reconnecting/failed or hasn't been
      // dispatched yet, and a bare session.state event never proves delivery.
      if (progressEvent.type === 'session.state') continue;
      const relatedToEventId = progressEvent.type === 'memory.context' && typeof progressEvent.payload.relatedToEventId === 'string'
        ? progressEvent.payload.relatedToEventId
        : '';
      const cmdScope = getCommandOutboxScope(commandId);
      if (!doesOriginScopeMatch(readOptimisticOriginScope(optimisticEvent.payload), cmdScope, wsRef.current)) {
        continue;
      }
      const outboxEntry = getReconnectOutboxEntry(cmdScope, commandId, wsRef.current);
      const strictUnconfirmed = Boolean(
        transientFailedCommandIdsRef.current.has(commandId)
        || (
          outboxEntry
          && (
            outboxEntry.everOfflineOrFailed
            || outboxEntry.dispatchedCount === 0
            || wsRef.current?.connected === false
            || hasEarlierUnsettledOutboxEntry(cmdScope, commandId, wsRef.current)
          )
        ),
      );
      if (strictUnconfirmed && !relatedToEventId) {
        continue;
      }
      if (isOptimisticAppendUserMessage(optimisticEvent)) continue;
      if (typeof optimisticEvent.ts === 'number' && progressEvent.ts + 1_000 < optimisticEvent.ts) continue;
      if (relatedToEventId) {
        const relatedUserMessage = base.find((event) => event.eventId === relatedToEventId && event.type === 'user.message');
        if (relatedUserMessage) {
          const relatedCmdId = getUserMessageCommandId(relatedUserMessage);
          if (strictUnconfirmed ? relatedCmdId !== commandId : (relatedCmdId && relatedCmdId !== commandId)) {
            continue;
          }
          setEvents((prev) => {
            const current = getSharedTimelineBase(cacheKeyRef.current, prev, MAX_MEMORY_EVENTS);
            const optimisticIdx = current.findIndex((event) => event.eventId === optimisticId);
            if (optimisticIdx < 0) return current;
            const next = current.filter((event) => event.eventId !== relatedToEventId);
            const idx = next.findIndex((event) => event.eventId === optimisticId);
            if (idx < 0) return current;
            next[idx] = relatedUserMessage;
            if (cacheKeyRef.current) setCachedEvents(cacheKeyRef.current, next);
            return next;
          });
          optimisticIdsByCommandRef.current.delete(commandId);
          optimisticScopesByCommandRef.current.delete(commandId);
          clearOptimisticTimer(commandId);
          rememberSettledCommandId(commandId);
          continue;
        }
        // Unresolved relatedToEventId must NEVER settle an offline/failed/queued-behind-head entry.
        if (strictUnconfirmed) continue;
      }
      markOptimisticAccepted(commandId, { clearPending: true });
    }
  }, [clearOptimisticTimer, markOptimisticAccepted, rememberSettledCommandId]);

  // Immediately show a user message before the daemon confirms it.
  // The real event (from WS) will remove the pending version on arrival.
  // When `commandId` is provided, the bubble reconciles deterministically with
  // command.ack (for error → failed) and the echoed user.message (for success).
  const addOptimisticUserMessage = useCallback((
    text: string,
    commandId?: string,
    opts?: {
      attachments?: Array<Record<string, unknown>>;
      resendExtra?: Record<string, unknown>;
      queueAppend?: boolean;
    },
  ) => {
    if (!sessionId) return;
    const optimisticId = `${OPTIMISTIC_EVENT_ID_PREFIX}${sessionId}:${commandId ?? Date.now()}`;
    const isAppend = opts?.queueAppend === true
      || opts?.resendExtra?.deliveryMode === SESSION_SEND_DELIVERY_MODES.APPEND;
    const frozenScope = currentOutboxScope(sessionId);
    const originScope = serializeCanonicalOriginScope(frozenScope, wsRef.current);
    if (commandId) {
      // Guard against double-send of the same commandId: if already tracked,
      // skip — the existing bubble is still valid.
      if (optimisticIdsByCommandRef.current.has(commandId)) return;
      optimisticIdsByCommandRef.current.set(commandId, optimisticId);
      clearOptimisticTimer(commandId);
      clearSilenceRetryTimer(commandId);
      // Track in the durable client reconnect outbox so transient disconnects,
      // offline durations (>90s), and session switches never swallow the send
      // or flip it to a red "!". Only genuine terminal errors mark failed.
      optimisticScopesByCommandRef.current.set(commandId, frozenScope);
      enqueueReconnectOutboxEntry({
        scope: frozenScope,
        commandId,
        text,
        extra: opts?.resendExtra,
        attachments: opts?.attachments,
        ws: wsRef.current,
        parkedByTimeline: true,
        ...(wsRef.current?.connected !== false ? { lastTransport: 'ws' as const } : { everOfflineOrFailed: true }),
        onTerminalError: (id, err) => {
          markOptimisticFailed(id, formatSessionSendErrorMessage(err));
        },
        onRequestBackfill: () => {
          fireHttpBackfillRef.current(0, { phase: 'refresh', cooldownMs: 1_500 });
        },
      });
    }
    const payload: Record<string, unknown> = {
      text,
      pending: true,
      _originScope: originScope,
      ...(cacheKeyRef.current && isCacheKeyIncognito(cacheKeyRef.current) ? INCOGNITO_TIMELINE_PAYLOAD : {}),
    };
    if (commandId) payload.commandId = commandId;
    if (isAppend) payload.queueAppended = true;
    if (opts?.attachments && opts.attachments.length > 0) payload.attachments = opts.attachments;
    if (opts?.resendExtra && Object.keys(opts.resendExtra).length > 0) {
      // Prefix with _ so server-side consumers reading user.message payloads
      // treat it as a client-only hint and don't echo/store it.
      payload._resendExtra = opts.resendExtra;
    }
    const event: TimelineEvent = {
      eventId: optimisticId,
      type: 'user.message',
      sessionId,
      ts: Date.now(),
      epoch: 0,
      seq: 0,
      source: 'daemon',
      confidence: 'high',
      payload,
    };
    if (commandId) {
      savePendingOptimisticCommand(cacheKeyRef.current, frozenScope, commandId, event, {
        isIncognito: Boolean(cacheKeyRef.current && isCacheKeyIncognito(cacheKeyRef.current)),
        ws: wsRef.current,
      });
    }
    setEvents((prev) => {
      const base = getSharedTimelineBase(cacheKeyRef.current, prev, MAX_MEMORY_EVENTS);
      const canFastAppend = base.length === 0
        || (isTimelineHistoryCanonicalOrdered(base) && isCanonicalTimelinePairOrder(base[base.length - 1]!, event));
      const result = canFastAppend
        ? markTimelineTailUpdate(base, [...base, event], base.length)
        : markTimelineHistoryReset(mergeTimelineEventsForWindow(base, [event], retainedTimelineMergeLimit(base)), true);
      recordHookOwnedBareEvents([event]);
      if (cacheKeyRef.current) setCachedEvents(cacheKeyRef.current, result);
      return result;
    });
    if (commandId) {
      armSilenceRetryTimer(commandId, sessionId);
      // A browser may miss the immediate command.ack/user.message while the
      // socket is resubscribing (most visible on sub-session windows). The
      // message may already be running, so do one cheap tail catch-up instead
      // of letting the local bubble spin until the 90s safety timeout.
      fireHttpBackfillRef.current(1200, {
        phase: 'refresh',
        cooldownMs: 1500,
      });
    }
  }, [armSilenceRetryTimer, clearOptimisticTimer, clearSilenceRetryTimer, markOptimisticFailed, recordHookOwnedBareEvents, sessionId]);

  const olderTimeoutRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  // Single completeness gate for `historyLoadedRef` (the path-2 "already fully
  // loaded, skip reload on re-open" token). INVARIANT: historyLoadedRef.current
  // === cacheKeyRef.current  ⟺  this session has loaded a NON-low-completeness
  // history. This is the sole write channel for that token except the
  // deliberate disableHistory early-lock. The idempotent guard evaluates
  // completeness ONLY while unlocked and NEVER unlocks — so once any complete
  // source locks it, later calls early-return (no "later write clobbers earlier"
  // anti-pattern), and a low-completeness forward/restore never locks (this is
  // what makes the IDB-stored low-completeness self-heal actually take effect:
  // the forward response no longer unconditionally re-locks a truncated tail).
  const markHistoryLoadedIfComplete = useCallback((events: readonly TimelineEvent[] | undefined) => {
    if (historyLoadedRef.current === cacheKeyRef.current) return;
    if (!isLowCompletenessSeed(events)) historyLoadedRef.current = cacheKeyRef.current;
  }, []);

  const resetOlderState = useCallback(() => {
    loadingOlderRef.current = false;
    olderRequestIdRef.current = null;
    olderRequestCursorTsRef.current = null;
    if (olderTimeoutRef.current) { clearTimeout(olderTimeoutRef.current); olderTimeoutRef.current = null; }
    setLoadingOlder(false);
  }, []);

  // Load older events (backward pagination)
  const loadOlderEvents = useCallback(() => {
    if (disableHistory) return;
    if (!ws?.connected || !sessionId || loadingOlderRef.current) return;
    if (!supportsTimelineProtocol(ws)) return;
    const key = cacheKeyRef.current;
    const cached = key ? getCachedEvents(key) : undefined;
    // Base for the fallback cursor: prefer the module cache, but fall back to
    // the ON-SCREEN events when the cache is empty. The localStorage first-paint
    // seed path deliberately does NOT write the global eventsCache (avoids the
    // path-1 short-circuit that would skip the fuller IDB read), so a pane that
    // is showing seed events would otherwise have an empty cache here and bail —
    // exactly the "scroll-to-top load-older does nothing" bug. Deriving the
    // cursor from `eventsRef.current` lets pagination work off what the user
    // actually sees. We do NOT write the cache here (preserves that protection).
    const base = (cached && cached.length > 0) ? cached : eventsRef.current;
    if (!base || base.length === 0) return;
    const cursor = olderCursorRef.current ?? buildFallbackOlderCursor(base, epochRef.current);
    if (!cursor) return;
    olderCursorRef.current = cursor;
    loadingOlderRef.current = true;
    setHistoryStatus({
      phase: 'older',
      steps: {
        cache: 'done',
        textTail: 'skipped',
        daemon: 'skipped',
        http: 'skipped',
        older: 'running',
      },
        counts: {},
      response: null,
    });
    setLoadingOlder(true);
    const reqId = ws.sendTimelinePageRequest(sessionId, cursor, MAX_MEMORY_EVENTS);
    if (reqId) clearCompactedOlderRequestStale(cacheKeyRef.current, reqId);
    olderRequestIdRef.current = reqId;
    olderRequestCursorTsRef.current = typeof cursor.beforeTs === 'number' && Number.isFinite(cursor.beforeTs)
      ? cursor.beforeTs
      : null;
    // Timeout: if response never arrives (packet loss, disconnect), reset after 10s
    if (olderTimeoutRef.current) clearTimeout(olderTimeoutRef.current);
    olderTimeoutRef.current = setTimeout(resetOlderState, 10_000);
  }, [disableHistory, ws, sessionId]);

  // Merge one realtime event into chronological display order.
  //
  // A terminal assistant update can arrive after Stop has already released a
  // queued user message. Its stable timestamp still belongs to the old turn,
  // so blindly appending a previously unseen eventId puts the cancelled old
  // answer below the newer user message. The old last-10 replacement shortcut
  // had the same failure when tool/cancel events pushed the original streaming
  // event more than ten slots back. Use the canonical full merge for both
  // replacement and insertion so eventId reconciliation and ts ordering cannot
  // diverge between realtime and history paths.
  function tryFastUpdateTimelineTail(
    base: TimelineEvent[],
    incoming: readonly TimelineEvent[],
    maxEvents: number,
  ): TimelineEvent[] | null {
    if (
      incoming.length === 0
      || base.length === 0
      || base.length > maxEvents
      || !isTimelineHistoryCanonicalOrdered(base)
    ) {
      return null;
    }
    const windowStart = Math.max(0, base.length - 8);
    let next: TimelineEvent[] | null = null;
    let minChangedIndex = base.length;
    for (const event of incoming) {
      if (
        event.type === 'user.message'
        || isLocalOptimisticUserMessage(event)
        || isUserDeletedTimelineEvent(event)
        || getTimelineSendId(event.payload) !== undefined
      ) {
        return null;
      }
      const target = next ?? base;
      let matchIdx = -1;
      for (let i = target.length - 1; i >= windowStart; i -= 1) {
        if (target[i].eventId === event.eventId) {
          matchIdx = i;
          break;
        }
      }
      if (matchIdx < 0) return null;
      const existing = target[matchIdx];
      if (
        existing.type !== event.type
        || isUserDeletedTimelineEvent(existing)
        || getTimelineSendId(existing.payload) !== undefined
      ) {
        return null;
      }
      const preferred = preferTimelineEvent(existing, event);
      if (preferred === existing) continue;
      if (
        (matchIdx > 0 && !isCanonicalTimelinePairOrder(target[matchIdx - 1]!, preferred))
        || (matchIdx + 1 < target.length && !isCanonicalTimelinePairOrder(preferred, target[matchIdx + 1]!))
      ) {
        return null;
      }
      if (!next) next = [...base];
      next[matchIdx] = preferred;
      if (matchIdx < minChangedIndex) minChangedIndex = matchIdx;
    }
    if (!next) return base;
    return markTimelineTailUpdate(base, next, minChangedIndex);
  }

  const appendEvent = useCallback((event: TimelineEvent) => {
    setEvents((prev) => {
      const limit = retainedTimelineMergeLimit(prev);
      const sharedBase = getSharedTimelineBase(cacheKeyRef.current, prev, MAX_MEMORY_EVENTS);
      const fastTail = tryFastUpdateTimelineTail(sharedBase, [event], limit);
      if (fastTail) {
        if (fastTail === sharedBase) return sharedBase;
        if (cacheKeyRef.current) setCachedEvents(cacheKeyRef.current, fastTail);
        return fastTail;
      }
      const base = removeReconciledLocalUserMessages(sharedBase, [event]);
      const result = mergeTimelineEventsForWindow(base, [event], retainedTimelineMergeLimit(base));
      if (result === base) return base;
      markTimelineHistoryReset(result, true);
      if (cacheKeyRef.current) setCachedEvents(cacheKeyRef.current, result);
      return result;
    });
  }, []);

  /** Merge a batch of events into state (dedup + O(n) merge).
   *  Both `prev` and `incoming` are assumed mostly sorted by timestamp.
   *  Uses two-pointer merge instead of concatenate + full sort. */
  const mergeEvents = useCallback((
    incoming: TimelineEvent[],
    maxEvents = MAX_MEMORY_EVENTS,
    options?: { updateCache?: boolean },
  ) => {
    recordHookOwnedBareEvents(incoming);
    const isIncognito = Boolean(cacheKeyRef.current && isCacheKeyIncognito(cacheKeyRef.current));
    const settledBatch: SettledPendingCommandEntry[] = [];
    for (const event of incoming) {
      if (event.type !== 'user.message' || isLocalOptimisticUserMessage(event)) continue;
      const incomingCommandId = getUserMessageCommandId(event);
      if (!incomingCommandId) continue;
      const wasLocallyOptimistic = optimisticIdsByCommandRef.current.delete(incomingCommandId);
      clearOptimisticTimer(incomingCommandId);
      clearAutoRetryState(incomingCommandId);
      const settledScope = getCommandOutboxScope(incomingCommandId);
      const settledOutbox = settleReconnectOutboxEntry(settledScope, incomingCommandId, wsRef.current, 'echo');
      const isLocallyTracked = wasLocallyOptimistic
        || settledOutbox
        || hasPendingOptimisticCommand(cacheKeyRef.current, settledScope, incomingCommandId, wsRef.current)
        || getPersistedPendingSettledOutcome(cacheKeyRef.current, settledScope, incomingCommandId, wsRef.current) !== undefined;
      if (isLocallyTracked) {
        settledBatch.push({
          scope: settledScope,
          commandId: incomingCommandId,
          outcome: 'echo',
          onlyIfTracked: !wasLocallyOptimistic && !settledOutbox,
        });
      }
      optimisticScopesByCommandRef.current.delete(incomingCommandId);
      transientFailedCommandIdsRef.current.delete(incomingCommandId);
      addInMemorySettledCommandId(incomingCommandId);
    }
    if (settledBatch.length > 0) {
      recordSettledPendingOptimisticCommandsBatch(cacheKeyRef.current, settledBatch, {
        isIncognito,
        ws: wsRef.current,
      });
    }
    setEvents((prev) => {
      const effectiveMax = maxEvents === MAX_MEMORY_EVENTS
        ? retainedTimelineMergeLimit(prev, getCachedEvents(cacheKeyRef.current ?? '') ?? [])
        : maxEvents;
      const sharedBase = getSharedTimelineBase(cacheKeyRef.current, prev, effectiveMax);
      const fastTail = tryFastUpdateTimelineTail(sharedBase, incoming, effectiveMax);
      if (fastTail) {
        if (fastTail === sharedBase) return sharedBase;
        if (cacheKeyRef.current) {
          if (options?.updateCache === false) {
            setCachedEventsLocal(cacheKeyRef.current, fastTail);
          } else {
            setCachedEvents(cacheKeyRef.current, fastTail);
          }
        }
        return fastTail;
      }
      const base = removeReconciledLocalUserMessages(sharedBase, incoming);
      const result = mergeTimelineEventsForWindow(base, incoming, effectiveMax);
      if (result === base) return base;
      markTimelineHistoryReset(result, true);
      if (cacheKeyRef.current) {
        if (options?.updateCache === false) {
          setCachedEventsLocal(cacheKeyRef.current, result);
        } else {
          setCachedEvents(cacheKeyRef.current, result);
        }
      }
      return result;
    });
  }, [addInMemorySettledCommandId, clearAutoRetryState, clearOptimisticTimer, getCommandOutboxScope, recordHookOwnedBareEvents]);

  // Phase-2 split-key heal: read the bare-sessionId segment in the background
  // and idempotently merge it under the raw in-memory owner. Fire-and-forget
  // so it NEVER blocks the scoped first paint (this is also why the dual read
  // survives single-promise test mocks). Only invoked when phase 1's scoped read
  // was non-empty (a session split across both keys). Bumps the cursor to the
  // higher of the two segments and consolidates the bare rows into scoped.
  const mergeRawSegmentLater = useCallback((
    db: TimelineDB,
    rawSessionId: string,
    key: string,
    scopedReadMigrationGen?: number,
  ) => {
    void (async () => {
      await db.awaitPendingMigration?.(key);
      const raw = await readRawSegment(db, rawSessionId, key, MAX_MEMORY_EVENTS);
      if (cacheKeyRef.current !== key) return;
      if (raw.rawStored.length === 0) {
        await db.awaitPendingMigration?.(key);
        if (
          scopedReadMigrationGen !== undefined
          && (db.getMigrationGeneration?.(key) ?? 0) !== scopedReadMigrationGen
        ) {
          const rescoped = restoreTimelineSessionOwner(
            await db.getRecentEvents(key, { limit: MAX_MEMORY_EVENTS }),
            key,
            rawSessionId,
          );
          if (cacheKeyRef.current === key && rescoped.length > 0) {
            mergeEvents(rescoped);
          }
        }
        return;
      }
      mergeEvents(raw.rawRestored);
      // The bare segment is a LOCAL restore like any other, so it must enter the
      // ledger. Without this the strip reported only the scoped count while the
      // view showed both segments — the number contradicting what is on screen,
      // which is exactly what the ledger exists to prevent.
      updateHistoryStep('cache', 'done', undefined, recordLocalRestore(raw.rawRestored));
      const bumped = maxLocalCursor({ epoch: epochRef.current, seq: seqRef.current }, raw.cursor);
      if (bumped) {
        epochRef.current = bumped.epoch;
        seqRef.current = bumped.seq;
        setVerifiedCursor(key, {
          epoch: bumped.epoch,
          seq: bumped.seq,
          maxTs: getTimelineHistoryMaxTs(raw.rawRestored),
        });
      }
      setLoading(false);
      db.migrateRawToScoped(rawSessionId, key, raw.rawStored).catch(() => { /* best-effort */ });
    })().catch(() => { /* best-effort */ });
  }, [mergeEvents, recordLocalRestore, updateHistoryStep]);
  const mergeRawSegmentLaterRef = useRef(mergeRawSegmentLater);
  mergeRawSegmentLaterRef.current = mergeRawSegmentLater;

  const replaceEvents = useCallback((incoming: TimelineEvent[], maxEvents = MAX_MEMORY_EVENTS) => {
    setEvents(() => {
      const result = incoming.length > maxEvents
        ? incoming.slice(incoming.length - maxEvents)
        : incoming;
      if (cacheKeyRef.current) setCachedEvents(cacheKeyRef.current, result);
      return result;
    });
  }, []);

  // IDB helper: scope events by cacheKey so cross-server sessions don't collide
  const idbPutEventsForKey = useCallback((key: string, evts: TimelineEvent[], fallbackEvents?: TimelineEvent[]) => {
    if (!key || evts.length === 0) return;
    const accepted = filterAcceptedTimelineEvents(key, evts);
    const persistable = accepted.filter(shouldPersistTimelineEvent);
    if (persistable.length === 0) return;
    const cached = getCachedEvents(key) ?? fallbackEvents ?? [];
    const cachedById = new Map(cached.map((event) => [event.eventId, event]));
    const preferred = persistable.map((event) => {
      const existing = cachedById.get(event.eventId);
      return existing ? preferTimelineEvent(existing, event) : event;
    });
    persistTimelineEvents(key, preferred);
  }, []);

  const idbPutEvents = useCallback((evts: TimelineEvent[]) => {
    const key = cacheKeyRef.current;
    if (!key) return;
    idbPutEventsForKey(key, evts, eventsRef.current);
  }, [idbPutEventsForKey]);

  const mergeBatchIntoCacheOnly = useCallback((key: string, incoming: TimelineEvent[], maxEvents: number) => {
    if (!key || incoming.length === 0) return;
    if (incognitoCacheState.get(key)?.mode === 'closed-tombstone') return;
    const accepted = filterAcceptedTimelineEvents(key, incoming);
    if (accepted.length === 0) return;
    const base = getSharedTimelineBase(key, [], maxEvents);
    const effectiveMax = maxEvents === MAX_MEMORY_EVENTS
      ? retainedTimelineMergeLimit(base, getCachedEvents(key) ?? [])
      : maxEvents;
    const reconciledBase = removeReconciledLocalUserMessages(base, accepted);
    const merged = mergeTimelineEventsForWindow(reconciledBase, accepted, effectiveMax);
    if (merged !== reconciledBase) {
      markTimelineHistoryReset(merged, true);
      setCachedEvents(key, merged);
    }
  }, []);

  const pendingYieldedFlushersRef = useRef<Set<() => void>>(new Set());

  // A single 1 MiB history envelope can contain hundreds of large events. Do
  // not merge that envelope in one render/effect turn: persist all confirmed
  // events + run forward-ordered protocol evidence upfront, then yield visual
  // merges newest-first so the newest bottom paints immediately while preserving
  // full cache/IDB integrity and cursor monotonicity on early switch/unmount.
  const HISTORY_APPLY_CHUNK_EVENTS = 10;
  const mergeHistoryEventsYielding = useCallback((
    incoming: TimelineEvent[],
    maxEvents = MAX_MEMORY_EVENTS,
    options?: { onComplete?: () => void },
  ) => {
    const key = cacheKeyRef.current;
    const roundGen = scopeGenerationRef.current;
    const startCacheEpoch = timelineCacheEpoch;
    if (!key) return;
    const acceptedAll = filterAcceptedTimelineEvents(key, incoming);
    if (acceptedAll.length === 0) {
      options?.onComplete?.();
      return;
    }

    // 1. Upfront durable persistence + strict chronological forward evidence
    idbPutEventsForKey(key, acceptedAll, eventsRef.current);
    for (const historyEvent of acceptedAll) {
      applyTimelineTransportQueueEvidence(historyEvent);
      settleOptimisticByCommandAckEvent(historyEvent);
      settleOptimisticByTimelineProgress(historyEvent);
    }

    let end = acceptedAll.length;
    let settled = false;
    const flushRemainingToCache = (): void => {
      if (settled) return;
      settled = true;
      pendingYieldedFlushersRef.current.delete(flushRemainingToCache);
      if (timelineCacheEpoch !== startCacheEpoch || end <= 0) return;
      const remaining = filterAcceptedTimelineEvents(key, acceptedAll.slice(0, end));
      end = 0;
      if (remaining.length > 0) {
        mergeBatchIntoCacheOnly(key, remaining, maxEvents);
      }
    };
    pendingYieldedFlushersRef.current.add(flushRemainingToCache);

    const drain = (): void => {
      if (settled) return;
      if (timelineCacheEpoch !== startCacheEpoch) {
        settled = true;
        pendingYieldedFlushersRef.current.delete(flushRemainingToCache);
        end = 0;
        return;
      }
      if (cacheKeyRef.current !== key || scopeGenerationRef.current !== roundGen) {
        flushRemainingToCache();
        return;
      }
      if (end <= 0) {
        settled = true;
        pendingYieldedFlushersRef.current.delete(flushRemainingToCache);
        options?.onComplete?.();
        return;
      }
      const start = Math.max(0, end - HISTORY_APPLY_CHUNK_EVENTS);
      const chunk = filterAcceptedTimelineEvents(key, acceptedAll.slice(start, end));
      end = start;
      if (chunk.length > 0) {
        mergeEvents(chunk, maxEvents);
      }
      if (end > 0) {
        setTimeout(drain, 0);
      } else {
        settled = true;
        pendingYieldedFlushersRef.current.delete(flushRemainingToCache);
        options?.onComplete?.();
      }
    };
    drain();
  }, [
    applyTimelineTransportQueueEvidence,
    idbPutEventsForKey,
    mergeBatchIntoCacheOnly,
    mergeEvents,
    settleOptimisticByCommandAckEvent,
    settleOptimisticByTimelineProgress,
  ]);

  const loadMessageContext = useCallback(async (
    eventId: string | null,
    eventTs: number,
    options?: { shouldCommit?: () => boolean; allowTimestampFallback?: boolean },
  ): Promise<boolean> => {
    const normalizedEventId = typeof eventId === 'string' && eventId.trim().length > 0 ? eventId.trim() : null;
    if (!serverId || !sessionId || disableHistory || !Number.isFinite(eventTs) || eventTs <= 0) return false;
    if (normalizedEventId && eventsRef.current.some((event) => event.eventId === normalizedEventId)) return true;
    const requestedKey = cacheKeyRef.current;
    if (!requestedKey) return false;
    const requestedCacheEpoch = timelineCacheEpoch;
    const requestedScopeGen = scopeGenerationRef.current;
    const isContextRequestCurrent = () => (
      cacheKeyRef.current === requestedKey
      && timelineCacheEpoch === requestedCacheEpoch
      && scopeGenerationRef.current === requestedScopeGen
    );

    try {
      const explicitAccountUserId = wsRef.current?.getExplicitAccountUserId?.();
      const currentRelayOrigin = wsRef.current?.getExternalRelayOrigin?.() ?? externalRelayOrigin;
      const accountScopeOpts = {
        ...(explicitAccountUserId !== undefined ? { accountUserId: explicitAccountUserId } : {}),
        ...(currentRelayOrigin ? { externalRelayOrigin: currentRelayOrigin } : {}),
      };
      const beforeResult = await fetchTimelineHistoryHttp(serverId, sessionId, {
        beforeTs: eventTs + 1,
        limit: MAX_FORWARD_PAGE_EVENTS,
        timeoutMs: 12_000,
        ...accountScopeOpts,
      });
      if (!isContextRequestCurrent() || !beforeResult) return false;
      const preceding = beforeResult.events.filter(isTimelineHistoryEvent);

      // The history API returns the newest N events in a range.
      let context: TimelineEvent[];
      const newestUsefulTs = Math.max(eventTs + 2, Date.now() + 1);
      if (normalizedEventId) {
        let following: TimelineEvent[] = [];
        let spanMs = 60_000;
        let emptyLowerSpanMs = 0;
        let overflowingUpperSpanMs: number | null = null;
        for (let attempt = 0; attempt < 32; attempt += 1) {
          const beforeTs = Math.min(newestUsefulTs, eventTs + spanMs);
          const afterResult = await fetchTimelineHistoryHttp(serverId, sessionId, {
            afterTs: Math.max(0, eventTs - 1),
            beforeTs,
            limit: MAX_FORWARD_PAGE_EVENTS,
            timeoutMs: 12_000,
            ...accountScopeOpts,
          });
          if (!isContextRequestCurrent() || !afterResult) break;
          const inWindow = afterResult.events.filter(isTimelineHistoryEvent);
          if (afterResult.hasMore) {
            overflowingUpperSpanMs = spanMs;
            if (overflowingUpperSpanMs - emptyLowerSpanMs <= 1) break;
            spanMs = Math.max(
              emptyLowerSpanMs + 1,
              Math.floor((emptyLowerSpanMs + overflowingUpperSpanMs) / 2),
            );
            continue;
          }
          const anchorIndex = inWindow.findIndex((event) => event.eventId === normalizedEventId);
          following = (anchorIndex >= 0
            ? inWindow.slice(anchorIndex + 1)
            : inWindow.filter((event) => event.ts > eventTs))
            .slice(0, MESSAGE_PIN_LIMITS.CONTEXT_EVENTS_AFTER);
          if (following.length > 0 || beforeTs >= newestUsefulTs) break;
          emptyLowerSpanMs = spanMs;
          if (overflowingUpperSpanMs !== null) {
            if (overflowingUpperSpanMs - emptyLowerSpanMs <= 1) break;
            spanMs = Math.floor((emptyLowerSpanMs + overflowingUpperSpanMs) / 2);
          } else {
            spanMs = Math.min(
              newestUsefulTs - eventTs,
              Math.max(spanMs + 1, spanMs * 8),
            );
          }
        }
        if (!isContextRequestCurrent()) return false;
        const anchorIndex = preceding.findIndex((event) => event.eventId === normalizedEventId);
        if (anchorIndex >= 0) {
          context = [
            ...preceding.slice(Math.max(0, anchorIndex - MESSAGE_PIN_LIMITS.CONTEXT_EVENTS_BEFORE), anchorIndex + 1),
            ...following,
          ];
        } else if (options?.allowTimestampFallback) {
          const fallbackBefore = preceding.slice(Math.max(0, preceding.length - MESSAGE_PIN_LIMITS.CONTEXT_EVENTS_BEFORE));
          const seenIds = new Set<string>();
          context = [];
          for (const ev of [...fallbackBefore, ...following]) {
            if (seenIds.has(ev.eventId)) continue;
            seenIds.add(ev.eventId);
            context.push(ev);
          }
          if (context.length === 0) return false;
        } else {
          return false;
        }
      } else if (options?.allowTimestampFallback) {
        // Timestamp-only fallback (e.g. legacy recent topics without start/end eventId):
        // keep the bounded window before and after eventTs even when no assistant reply exists
        // or the next event already starts a new user turn.
        const fallbackBefore = preceding.slice(Math.max(0, preceding.length - MESSAGE_PIN_LIMITS.CONTEXT_EVENTS_BEFORE));
        const afterResult = await fetchTimelineHistoryHttp(serverId, sessionId, {
          afterTs: Math.max(0, eventTs - 1),
          beforeTs: newestUsefulTs,
          limit: MESSAGE_PIN_LIMITS.CONTEXT_EVENTS_AFTER,
          timeoutMs: 12_000,
          ...accountScopeOpts,
        });
        if (!isContextRequestCurrent()) return false;
        const following = afterResult
          ? afterResult.events
            .filter(isTimelineHistoryEvent)
            .sort((a, b) => a.ts - b.ts)
            .slice(0, MESSAGE_PIN_LIMITS.CONTEXT_EVENTS_AFTER)
          : [];
        const seenIds = new Set<string>();
        context = [];
        for (const ev of [...fallbackBefore, ...following]) {
          if (seenIds.has(ev.eventId)) continue;
          seenIds.add(ev.eventId);
          context.push(ev);
        }
        if (context.length === 0) return false;
      } else {
        // Timestamp-only context lookup (new MCP deliverables without sourceEventId):
        // scan forward across bounded pages past intermediate tool/task-pair events until
        // either a qualified assistant reply or the next real user.message boundary is found.
        // Never treat arbitrary tool events as complete and never bridge across gaps to later turns.
        const MAX_TS_CONTEXT_PAGES = 16;
        const MAX_TS_CONTEXT_EVENTS = 600;
        const minCandidateTs = Math.max(0, eventTs - MCP_EVENT_ANCHOR_TOLERANCE_MS);
        let turnStartIdx = -1;
        for (let i = preceding.length - 1; i >= 0; i -= 1) {
          const ev = preceding[i]!;
          if (isDeliverableTurnBoundaryEvent(ev) && ev.ts <= eventTs) {
            turnStartIdx = i;
            break;
          }
        }
        const beforeSliceStart = turnStartIdx >= 0
          ? Math.min(turnStartIdx, Math.max(0, preceding.length - MESSAGE_PIN_LIMITS.CONTEXT_EVENTS_BEFORE))
          : Math.max(0, preceding.length - MESSAGE_PIN_LIMITS.CONTEXT_EVENTS_BEFORE);
        const precedingSlice = preceding.slice(beforeSliceStart);
        // Check tolerance candidates strictly within the owning turn (after turnStartIdx)
        // so an earlier turn's reply inside precedingSlice never terminates lookup early.
        const ownTurnPreceding = turnStartIdx >= 0 ? preceding.slice(turnStartIdx) : precedingSlice;
        const hasPrecedingQualifiedReply = ownTurnPreceding.some(
          (ev) => ev.ts >= minCandidateTs && isQualifiedDeliverableReplyEvent(ev),
        );

        const collectedFollowing: TimelineEvent[] = [];
        // Seed with preceding eventIds so an owning user.message at the exact same
        // millisecond as eventTs is never misread as the NEXT turn boundary.
        const seenFollowingIds = new Set<string>(preceding.map((ev) => ev.eventId));
        let foundQualifiedReply = hasPrecedingQualifiedReply;
        let hitTurnBoundary = false;
        let hitBudgetCap = false;

        if (!foundQualifiedReply) {
          let cursorAfterTs = Math.max(0, eventTs - 1);
          let spanMs = 60_000;
          let emptyLowerSpanMs = 0;
          let overflowingUpperSpanMs: number | null = null;
          for (let req = 0; req < MAX_TS_CONTEXT_PAGES && !hitBudgetCap; req += 1) {
            const beforeTs = Math.min(newestUsefulTs, cursorAfterTs + spanMs + 1);
            const afterResult = await fetchTimelineHistoryHttp(serverId, sessionId, {
              afterTs: cursorAfterTs,
              beforeTs,
              limit: MAX_FORWARD_PAGE_EVENTS,
              timeoutMs: 12_000,
              ...accountScopeOpts,
            });
            if (!isContextRequestCurrent() || !afterResult) return false;
            if (options?.shouldCommit && !options.shouldCommit()) return false;
            const inWindow = afterResult.events
              .filter(isTimelineHistoryEvent)
              .sort((a, b) => a.ts - b.ts);
            if (afterResult.hasMore) {
              overflowingUpperSpanMs = spanMs;
              const pageMinTs = inWindow.length > 0 ? inWindow[0]!.ts : Number.POSITIVE_INFINITY;
              const directJumpSpan = pageMinTs > cursorAfterTs && pageMinTs - cursorAfterTs < spanMs
                ? Math.max(1, pageMinTs - cursorAfterTs)
                : null;
              if (directJumpSpan !== null && directJumpSpan > emptyLowerSpanMs) {
                spanMs = directJumpSpan;
                continue;
              }
              if (overflowingUpperSpanMs - emptyLowerSpanMs <= 1) break;
              spanMs = Math.max(
                emptyLowerSpanMs + 1,
                Math.floor((emptyLowerSpanMs + overflowingUpperSpanMs) / 2),
              );
              continue;
            }
            for (const ev of inWindow) {
              if (seenFollowingIds.has(ev.eventId)) continue;
              seenFollowingIds.add(ev.eventId);
              if (ev.ts < eventTs) continue;
              if (isDeliverableTurnBoundaryEvent(ev)) {
                hitTurnBoundary = true;
                break;
              }
              if (collectedFollowing.length >= MAX_TS_CONTEXT_EVENTS) {
                hitBudgetCap = true;
                break;
              }
              collectedFollowing.push(ev);
              if (isQualifiedDeliverableReplyEvent(ev)) {
                foundQualifiedReply = true;
                break;
              }
            }
            if (foundQualifiedReply || hitTurnBoundary || hitBudgetCap || beforeTs >= newestUsefulTs) break;
            if (inWindow.length > 0) {
              // Contiguous non-truncated prefix received: advance cursor immediately and reset span.
              cursorAfterTs = Math.max(cursorAfterTs, beforeTs - 2);
              emptyLowerSpanMs = 0;
              overflowingUpperSpanMs = null;
              spanMs = Math.min(newestUsefulTs - cursorAfterTs, Math.max(60_000, spanMs * 2));
            } else if (overflowingUpperSpanMs !== null) {
              emptyLowerSpanMs = spanMs;
              if (overflowingUpperSpanMs - emptyLowerSpanMs <= 1) {
                cursorAfterTs = Math.max(cursorAfterTs, beforeTs - 2);
                emptyLowerSpanMs = 0;
                overflowingUpperSpanMs = null;
                spanMs = 60_000;
              } else {
                spanMs = Math.floor((emptyLowerSpanMs + overflowingUpperSpanMs) / 2);
              }
            } else {
              emptyLowerSpanMs = spanMs;
              spanMs = Math.min(
                newestUsefulTs - cursorAfterTs,
                Math.max(spanMs + 1, spanMs * 8),
              );
            }
          }
        }

        if (!isContextRequestCurrent()) return false;
        if (!foundQualifiedReply || hitBudgetCap) return false;

        const seenIds = new Set<string>();
        context = [];
        for (const ev of [...precedingSlice, ...collectedFollowing]) {
          if (seenIds.has(ev.eventId)) continue;
          seenIds.add(ev.eventId);
          context.push(ev);
        }
        if (context.length === 0) return false;
      }
      if (!isContextRequestCurrent()) return false;
      if (options?.shouldCommit && !options.shouldCommit()) return false;
      // A normal expanded timeline retains the newest MAX_HISTORY_EVENTS. An
      // old pin can sit before every one of those rows, so a normal bounded
      // merge would immediately trim the just-loaded anchor back out. Keep
      // the recent window plus this one bounded context window; the renderer
      // remains tail-limited and a later pin replaces, rather than endlessly
      // accumulating, older context windows.
      let contextIsDisjoint = false;
      setEvents((previous) => {
        const maxHistory = getMaxHistoryEvents();
        const shared = getSharedTimelineBase(
          cacheKeyRef.current,
          previous,
          maxHistory + context.length,
        );
        const recent = shared.length > maxHistory
          ? shared.slice(shared.length - maxHistory)
          : shared;
        const base = removeReconciledLocalUserMessages(recent, context);
        const merged = mergeTimelineEventsForWindow(base, context, maxHistory + context.length);
        const activeKey = cacheKeyRef.current;
        if (activeKey && context.length > 0) {
          let contextStartTs = Number.POSITIVE_INFINITY;
          let contextEndTs = eventTs;
          for (const ev of context) {
            if (ev.ts < contextStartTs) contextStartTs = ev.ts;
            if (ev.ts > contextEndTs) contextEndTs = ev.ts;
          }
          const contextRange: LoadedTimelineRange = {
            startTs: contextStartTs,
            endTs: contextEndTs,
            accessSeq: nextLoadedRangeAccessSeq++,
          };
          const existingRanges = loadedRangesByCacheKey.get(activeKey);
          const priorFinite = (existingRanges ?? []).filter((r) => r.endTs !== Number.POSITIVE_INFINITY);
          let nextRanges: LoadedTimelineRange[];
          if (existingRanges && existingRanges.length > 0) {
            nextRanges = mergeLoadedTimelineRanges(existingRanges, contextRange);
          } else {
            const tailStartTs = recent[0]?.ts;
            nextRanges = typeof tailStartTs === 'number' && Number.isFinite(tailStartTs)
              ? mergeLoadedTimelineRanges([{ startTs: tailStartTs, endTs: Number.POSITIVE_INFINITY }], contextRange)
              : [contextRange];
          }
          contextIsDisjoint = nextRanges.some((r) => r.endTs !== Number.POSITIVE_INFINITY);
          // Prune ONLY events belonging exclusively to finite fragments actually evicted
          // by LRU; never drop ordinary history-page rows that were loaded outside a fragment.
          const evictedRanges = priorFinite.filter(
            (old) => !nextRanges.some((nr) => nr.startTs <= old.startTs && nr.endTs >= old.endTs),
          );
          const syncedEvents = evictedRanges.length > 0
            ? merged.filter((ev) => {
              if (nextRanges.some((r) => ev.ts >= r.startTs && ev.ts <= r.endTs)) return true;
              return !evictedRanges.some((r) => ev.ts >= r.startTs && ev.ts <= r.endTs);
            })
            : merged;
          const surviving = nextRanges.filter((r) => (
            r.endTs === Number.POSITIVE_INFINITY
            || syncedEvents.some((ev) => ev.ts >= r.startTs && ev.ts <= r.endTs)
          ));
          loadedRangesByCacheKey.set(activeKey, surviving);
          setCachedEvents(activeKey, syncedEvents, { persistSnapshot: !contextIsDisjoint });
          return syncedEvents;
        }
        if (activeKey) setCachedEvents(activeKey, merged);
        return merged;
      });
      if (!contextIsDisjoint) {
        idbPutEvents(context);
      }
      return true;
    } catch {
      return false;
    }
  }, [disableHistory, idbPutEvents, serverId, sessionId]);

  const pendingRealtimeEventsRef = useRef(new Map<string, TimelineEvent>());
  const pendingRealtimeFlushCancelRef = useRef<(() => void) | null>(null);

  const flushPendingRealtimeEvents = useCallback(() => {
    pendingRealtimeFlushCancelRef.current = null;
    const rawIncoming = [...pendingRealtimeEventsRef.current.values()];
    pendingRealtimeEventsRef.current.clear();
    const incoming = filterAcceptedTimelineEvents(cacheKeyRef.current, rawIncoming);
    if (incoming.length === 0) return;
    // Streaming assistant snapshots are already coalesced by eventId. They
    // are ephemeral UI deltas; updating the shared cache/store on every frame
    // fans out to sibling panes and schedules snapshot persistence. The final
    // non-streaming event (or the idle persistence timer) publishes the latest
    // value durably, so keep this hot path local to the mounted pane.
    const streamingOnly = incoming.every(
      (event) => event.type === 'assistant.text' && event.payload?.streaming === true,
    );
    // Streaming snapshots are local presentation deltas. Do not publish every
    // typewriter frame to the shared cache/store: that fans out to every open
    // pane (and companion tab) and can monopolize the renderer while a second
    // tab is still settling its route. The final event and idle persistence
    // below retain the authoritative text for cache-first restore.
    mergeEvents(incoming, MAX_MEMORY_EVENTS, { updateCache: !streamingOnly });
    for (const ev of incoming) {
      if (ev.type === 'tool.call' || ev.type === 'tool.result') {
        notifyRecentTopicsIfToolEvent(ev, cacheKeyRef.current);
      }
    }
    // Idle persistence writes the latest streaming snapshot (and a final
    // event writes immediately). Avoid an IndexedDB transaction for every
    // typewriter delta; those synchronous writes were the remaining hidden
    // fan-out on summary windows.
    if (!streamingOnly) idbPutEvents(incoming);
  }, [idbPutEvents, mergeEvents]);

  // ── Streaming idle-persist ──────────────────────────────────────────────
  // Debounced IDB write for streaming assistant.text: each delta resets the
  // timer; once the stream is idle for STREAMING_IDLE_PERSIST_MS we persist the
  // LATEST text of every pending eventId. Reads from the per-key cache (not
  // `eventsRef`) so a session switch mid-stream still writes the right session.
  const streamingIdlePersistIdsRef = useRef(new Set<string>());
  const streamingIdlePersistKeyRef = useRef<string | null>(null);
  const streamingIdlePersistTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const flushStreamingIdlePersist = useCallback((fromIdleTimer = false) => {
    // eslint-disable-next-line no-console
    if (streamingIdlePersistTimerRef.current) {
      clearTimeout(streamingIdlePersistTimerRef.current);
      streamingIdlePersistTimerRef.current = null;
    }
    const key = streamingIdlePersistKeyRef.current;
    const ids = streamingIdlePersistIdsRef.current;
    streamingIdlePersistIdsRef.current = new Set();
    streamingIdlePersistKeyRef.current = null;
    if (!key || ids.size === 0) return;
    const cached = getCachedEvents(key) ?? eventsRef.current;
    const byId = new Map(cached.map((event) => [event.eventId, event]));
    const toPersist: TimelineEvent[] = [];
    let hasStuckStream = false;
    for (const id of ids) {
      const event = byId.get(id);
      if (!event) continue;
      toPersist.push(event); // whatever the latest is (streaming or final)
      // A terminal (streaming:false) event deletes its id from this set on arrival
      // (appendRealtimeEvent). So a STILL-streaming event here means the stream
      // went quiet WITHOUT a terminal — the final / cancel / idle was likely dropped.
      if (event.payload?.streaming === true) hasStuckStream = true;
    }
    if (toPersist.length > 0) persistTimelineEventsIncludingStreaming(key, toPersist);

    // Root-cause recovery for the acknowledged "前台停留弱网不自动同步" gap: a
    // foreground tab can silently miss the terminal timeline.event (streaming:false
    // final / cancel notice / session.state idle) while the socket still LOOKS alive
    // (ping/pong healthy → no reconnect signal), leaving the turn stuck "streaming"
    // until the 45s foreground watchdog. Desktop feels this because a focused tab
    // gets no app-lifecycle resume backfill (mobile self-heals via those). When the
    // stream idled but is still streaming, the terminal was almost certainly
    // dropped: fire one immediate latest-window catch-up so it reconciles in
    // ~STREAMING_IDLE_PERSIST_MS instead of ~45s. Only from the idle timer (not a
    // session-switch / unmount flush) and only for the still-current, active
    // session; the HTTP backfill is a pure eventId-dedup merge, so a rare
    // slightly-late terminal just no-ops. Only the focused presentation owns
    // this opportunistic repair; open preview cards must not each start one.
    if (fromIdleTimer && hasStuckStream && key === cacheKeyRef.current
      && isActiveSessionRef.current) {
      // eslint-disable-next-line no-console
      fireHttpBackfillRef.current(0, { phase: 'refresh', visible: false, force: true, mode: 'manualLatestWindow' });
    }
  }, []);
  const scheduleStreamingIdlePersist = useCallback((eventId: string) => {
    // eslint-disable-next-line no-console
    const key = cacheKeyRef.current;
    if (!key) return;
    // Session changed mid-stream → flush the previous session's pending first.
    if (streamingIdlePersistKeyRef.current && streamingIdlePersistKeyRef.current !== key) {
      flushStreamingIdlePersist();
    }
    streamingIdlePersistKeyRef.current = key;
    streamingIdlePersistIdsRef.current.add(eventId);
    if (streamingIdlePersistTimerRef.current) clearTimeout(streamingIdlePersistTimerRef.current);
    streamingIdlePersistTimerRef.current = setTimeout(() => flushStreamingIdlePersist(true), STREAMING_IDLE_PERSIST_MS);
  }, [flushStreamingIdlePersist]);

  const appendRealtimeEvent = useCallback((event: TimelineEvent) => {
    const activeKey = cacheKeyRef.current;
    if (activeKey && shouldDropIncomingTimelineEvent(activeKey, event)) return;
    // Full-mode sockets deliver high-rate status/usage frames live for
    // authoritative subscribers, but they are telemetry rather than chat rows.
    // Keep only those two streams out of rendered timeline state so a 25 Hz
    // feed cannot rebuild the whole window tree. session.state remains a
    // rendered authoritative signal because queue/session reconciliation and
    // optimistic-send UI depend on it.
    const isFullModeTelemetry = event.summary !== true
      && (event.type === 'agent.status' || event.type === 'usage.update');
    if (isFullModeTelemetry) {
      if (event.type === 'usage.update') {
        const targetSessionName = usageSessionIdRef.current ?? event.sessionId;
        if (targetSessionName) {
          ingestSessionUsageEvent(
            {
              sessionName: targetSessionName,
              serverId: usageServerIdRef.current ?? null,
              externalRelayOrigin: usageRelayOriginRef.current ?? null,
            },
            event,
            {
              sessionInstanceId: sessionInstanceIdRef.current,
              runtimeEpoch: runtimeEpochRef.current,
            },
          );
        }
      }
      pendingRealtimeEventsRef.current.delete(event.eventId);
      return;
    }
    if (!shouldFrameCoalesceTimelineEvent(event)) {
      pendingRealtimeEventsRef.current.delete(event.eventId);
      // A final (non-streaming) version arrived — idbPutEvents persists it below,
      // so drop any pending idle-persist for this id.
      streamingIdlePersistIdsRef.current.delete(event.eventId);
      appendEvent(event);
      idbPutEvents([event]);
      notifyRecentTopicsIfToolEvent(event, cacheKeyRef.current);
      return;
    }
    if (event.type === 'tool.call') {
      notifyRecentTopicsIfToolEvent(event, cacheKeyRef.current);
    }
    // Streaming assistant.text isn't written per-tick; (re)arm the idle-persist
    // debounce so the latest text lands in IDB once the stream goes quiet.
    if (event.type === 'assistant.text' && event.payload?.streaming === true) {
      scheduleStreamingIdlePersist(event.eventId);
    }
    const existing = pendingRealtimeEventsRef.current.get(event.eventId);
    pendingRealtimeEventsRef.current.set(event.eventId, existing ? preferTimelineEvent(existing, event) : event);
    if (pendingRealtimeFlushCancelRef.current) return;
    const passive = isPassiveTimelinePresentation(subscriptionModeRef.current, isActiveSessionRef.current, isVisibleRef.current);
    pendingRealtimeFlushCancelRef.current = passive
      ? schedulePassiveTimelineFlush(flushPendingRealtimeEvents)
      : scheduleTimelineIdle(flushPendingRealtimeEvents);
  }, [appendEvent, flushPendingRealtimeEvents, idbPutEvents, scheduleStreamingIdlePersist]);

  // A presentation that was passive and is now visible/active must not wait out
  // the slow cadence: flush what accumulated so it paints current state.
  useEffect(() => {
    if (!(isVisible || isActiveSession)) return;
    applyPassiveCacheSnapshotRef.current?.();
    if (pendingRealtimeEventsRef.current.size === 0) return;
    pendingRealtimeFlushCancelRef.current?.();
    flushPendingRealtimeEvents();
  }, [flushPendingRealtimeEvents, isActiveSession, isVisible]);

  useEffect(() => () => {
    pendingRealtimeFlushCancelRef.current?.();
    pendingRealtimeFlushCancelRef.current = null;
    pendingRealtimeEventsRef.current.clear();
    flushStreamingIdlePersist();
  }, [flushStreamingIdlePersist]);

  useSeedSessionUsageFromTimeline({
    sessionId,
    serverId,
    externalRelayOrigin,
    cacheKey,
    events,
    blockedStaleEventsRef: blockedStaleUsageEventsRef,
    sessionInstanceId: options?.sessionInstanceId,
    runtimeEpoch: options?.runtimeEpoch,
  });

  /**
   * Defense-in-depth: fire an HTTP "/timeline/history/full" read for this
   * session after a short delay. Results are merged via `eventId`, so the
   * overlap with the WS stream is harmless (pure dedup). Runs in the
   * background — the UI has already rendered from memory cache / IDB / WS
   * history before this fires.
   *
   * Call sites:
   *   - Session mount / switch (~200ms): cached history renders immediately,
   *     then a background backfill reconciles against authoritative daemon
   *     state. Re-visits within 60 seconds reuse the previous successful
   *     result to avoid hammering HTTP while the app stays active.
   *   - WS reconnect (~600ms): covers the ~10–100ms subscribe-race
   *     window on the bridge where live events can be silently dropped.
   *     Missing events after a disconnect is exactly what this read exists
   *     to recover.
   *
   * Safe to call when:
   *   - `serverId` is unknown → skipped (self-hosted deploys require it).
   *   - The user switches session mid-flight → the cacheKey-guard in the
   *     timeout callback discards results for the old session.
   *   - Backfill returns zero events → a successful no-gap result still arms
   *     the mount cooldown.
   *   - Backfill returns null / rejects → WS path remains primary; the next
   *     trigger simply tries again.
   */
  // Stable ref for `isActiveSession`. Declared up here (instead of below
  // `fireHttpBackfill`) because the fire-gate reads it — keeping the ref
  // declaration earlier in the source order avoids a TDZ trap if anything
  // ever calls fireHttpBackfill synchronously during render (it doesn't
  // today, but the dependency direction should be safe by construction).
  const isActiveSessionRef = useRef(isActiveSession);
  isActiveSessionRef.current = isActiveSession;
  const isVisibleRef = useRef(isVisible);
  isVisibleRef.current = isVisible;
  const subscriptionModeRef = useRef(subscriptionMode);
  subscriptionModeRef.current = subscriptionMode;
  const shouldBootstrapVisibleHistoryRef = useRef(shouldBootstrapVisibleHistory);
  shouldBootstrapVisibleHistoryRef.current = shouldBootstrapVisibleHistory;
  // Wall-clock of the last inbound live `timeline.event` for THIS session.
  // The foreground watchdog uses it (together with the last verified backfill)
  // to detect a silently-stalled stream — a live event the WS never delivered
  // with no error/reconnect/focus signal to re-trigger a catch-up.
  const lastTimelineEventAtRef = useRef(0);

  // Retry schedule for transient HTTP backfill failures (daemon briefly
  // offline at activation, pod miss during deploy, network blip on resume).
  // Two retries cover the common ~3s WS-reconnect window after app foreground.
  // After both retries fail we give up — the next activation/reconnect will
  // fire a fresh backfill, and the WS path remains the primary.
  const HTTP_BACKFILL_RETRY_DELAYS_MS = [800, 2000] as const;

  // Live evidence (real, not hypothetical): a client closed/offline for a
  // long time can accumulate a backlog far larger than one round's budget
  // (CATCHUP_TAIL_MAX_PAGES x MAX_MEMORY_EVENTS = 1500 events). Before this,
  // a `cap_hit` round just stopped -- the pager's own docs called this an
  // "accepted product trade-off" for a DIFFERENT, narrower gap (an event
  // older than the local tail racing a live one), but in practice it meant
  // ANY backlog over 1500 events silently stayed unrecovered forever unless
  // the user somehow knew to keep manually re-triggering a refresh. Chaining
  // automatically closes that: bounded (never unbounded, matching the
  // pager's own philosophy), generous enough for a realistic long-offline
  // backlog (up to CATCHUP_TAIL_MAX_ROUNDS rounds), and paced with a short
  // delay between rounds rather than firing every request back to back.
  const CATCHUP_TAIL_MAX_ROUNDS = 20;
  const CATCHUP_TAIL_CHAIN_DELAY_MS = 150;

  const fireHttpBackfill = useCallback((delayMs: number, opts?: HttpBackfillOpts) => {
    // Read `isActiveSession` via ref so this gate always reflects the latest
    // render's value, never a stale closure. The closure value only desynchs
    // briefly during same-tick `setState` → render → effect sequences (e.g.
    // push-tap that activates a session AND fires the activation event in
    // the same microtask), but in practice that gap was wide enough to drop
    // backfills on real iOS/Android resumes — even after f72193f6 removed
    // `isActiveSession` from the listener's deps. Reading the ref closes
    // the remaining hole.
    //
    // `force=true` callers bypass the active gate. Used by the cold-IDB
    // branch of the bootstrap effect so SubSessionCard previews for
    // sessions the user has never opened on this browser still recover
    // their history through HTTP backfill. Without this, the WS-side
    // request (also force-through'd) is the only data source, and if WS
    // is mid-reconnect the user sees a permanently empty pane.
    if (disableHistory || !serverId || !sessionId || (!isActiveSessionRef.current && !isVisibleRef.current && !opts?.force)) {
      backfillDebug('fireHttpBackfill: gated', { disableHistory, isActiveSession: isActiveSessionRef.current, isVisible: isVisibleRef.current, hasServerId: !!serverId, hasSessionId: !!sessionId, sessionId, force: opts?.force });
      return;
    }
    const cooldownMs = opts?.cooldownMs ?? 0;
    const phase = opts?.phase ?? 'refresh';
    const visible = opts?.visible === true;
    const retryAttempt = opts?._retryAttempt ?? 0;
    const resumeBeforeTs = opts?._resumeBeforeTs;
    const roundsChained = opts?._roundsChained ?? 0;
    const mode = opts?.mode ?? 'tail';
    // A visible refresh owns only the first newest page. Older-page
    // continuation is background work and must not keep the foreground
    // history stepper/spinner busy after the latest text has been merged.
    const foregroundRound = visible && roundsChained === 0 && resumeBeforeTs === undefined;
    const backfillSessionId = sessionId;
    const backfillCacheKey = cacheKey;
    const roundGeneration = scopeGenerationRef.current;
    const roundStartedErrorSeq = errorSequenceRef.current;
    const inFlightCounts = httpBackfillInFlightRef.current;
    const dueAt = Date.now() + Math.max(0, delayMs);
    if (mode === 'manualLatestWindow') clearHttpBackfillTimer('tail');
    if (httpBackfillTimerRef.current[mode] && httpBackfillTimerDueAtRef.current[mode] <= dueAt) {
      backfillDebug('fireHttpBackfill: coalesced', {
        sessionId: backfillSessionId,
        mode,
        hasTimer: true,
        inFlight: inFlightCounts[mode],
      });
      if (foregroundRound) updateHistoryStep('http', 'running', phase);
      return;
    }
    if (httpBackfillTimerRef.current[mode]) clearHttpBackfillTimer(mode);
    if (inFlightCounts[mode] > 0) {
      backfillDebug('fireHttpBackfill: coalesced', {
        sessionId: backfillSessionId,
        mode,
        hasTimer: false,
        inFlight: inFlightCounts[mode],
      });
      if (foregroundRound) updateHistoryStep('http', 'running', phase);
      return;
    }
    httpBackfillTimerDueAtRef.current[mode] = dueAt;
    httpBackfillTimerRef.current[mode] = setTimeout(() => {
      httpBackfillTimerRef.current[mode] = null;
      httpBackfillTimerDueAtRef.current[mode] = 0;
      if (scopeGenerationRef.current !== roundGeneration || cacheKeyRef.current !== backfillCacheKey) return;
      // A recorded hole is unfinished work, whatever the last successful catch-up says.
      if (backfillCacheKey && cooldownMs > 0 && !getTimelineGap(backfillCacheKey)) {
        const lastOk = lastHttpBackfillResponseAt.get(backfillCacheKey);
        if (lastOk !== undefined && Date.now() - lastOk < cooldownMs) {
          backfillDebug('fireHttpBackfill: cooldown skip', { sessionId: backfillSessionId, mode, lastOk, cooldownMs });
          if (foregroundRound) updateHistoryStep('http', 'done', phase);
          return;
        }
      }
      // Tail catch-up recomputes the cursor at fire time so fresh WS events
      // aren't re-downloaded. Manual ↻ is different: it intentionally asks for
      // the daemon's latest 300-event window with no lower timestamp bound, so
      // a newly-pushed event cannot mask the missing middle history below it.
      // Bounded internal continuations (legacy null-retry, chained cap_hit
      // rounds) keep their own timing; only fresh background triggers are
      // gated.
      const gatedBackground = !visible && !!backfillCacheKey && retryAttempt === 0 && roundsChained === 0;
      const gate = backfillCacheKey ? backgroundBackfillGate(backfillCacheKey) : null;
      if (gatedBackground && gate) {
        if (gate.inFlight > 0) {
          backfillDebug('fireHttpBackfill: background skip, backfill in flight', { sessionId: backfillSessionId, mode });
          return;
        }
        if (Date.now() < gate.nextAllowedAt) {
          backfillDebug('fireHttpBackfill: background skip, failure backoff', { sessionId: backfillSessionId, mode, nextAllowedAt: gate.nextAllowedAt });
          return;
        }
      }
      // One filler per session: a second window (or a later trigger) leaves a running hole backfill alone;
      // the merges it produces reach every window through the shared cache.
      const roundGap = backfillCacheKey ? getTimelineGap(backfillCacheKey) : null;
      const isGapFiller = !!backfillCacheKey && !!roundGap && mode !== 'manualLatestWindow';
      if (isGapFiller && retryAttempt === 0 && roundsChained === 0 && gapBackfillInFlight.has(backfillCacheKey!)) {
        backfillDebug('fireHttpBackfill: hole backfill already running', { sessionId: backfillSessionId, mode });
        return;
      }
      let holdsGapFiller = isGapFiller;
      let heldFillerToken: symbol | null = null;
      if (isGapFiller && backfillCacheKey) {
        heldFillerToken = Symbol('gapFiller');
        gapBackfillInFlight.set(backfillCacheKey, heldFillerToken);
      }
      if (gate) gate.inFlight += 1;
      // The lower bound of a catch-up is normally the newest ts the cache holds. While a hole is recorded
      // (or the reopen has not yet decided whether there is one) that would be wrong: the merged tail has
      // already moved "the newest ts" above the hole. So the recorded floor, or the cursor captured at
      // open, wins.
      const preRefreshAnchorTs = getLocalCacheCursorTs();
      const undecidedOpenCursor = !roundGap && !!backfillCacheKey && openGapDecidedKeyRef.current !== backfillCacheKey
        ? preRefreshAnchorTs
        : undefined;
      backfillDebug('fireHttpBackfill: round bounds', { mode, hasGap: !!roundGap, gapLower: roundGap?.lowerTs, gapUpper: roundGap?.upperTs, undecidedOpenCursor });
      const verifiedEventsForTail = filterVerifiedEventsForCursor(backfillCacheKey, eventsRef.current);
      const afterTs = mode === 'manualLatestWindow'
        ? undefined
        : roundGap
          ? roundGap.lowerTs
          : undecidedOpenCursor !== undefined
            ? Math.max(0, undecidedOpenCursor - TIMELINE_HISTORY_AFTER_TS_OVERLAP_MS)
            : getTimelineHistoryAfterTs(verifiedEventsForTail);
      // A cold visible pane has no local cursor to anchor a delta. Paint one
      // bounded newest page and let the live subscription carry forward; do
      // not walk the entire historical backlog before the first render. Once
      // a cache cursor exists, a reconnect catch-up may continue through
      // bounded pages to close a real gap. Manual refresh is already a single
      // latest-window read.
      // Only local cache/IDB rows should unlock multi-page catch-up. Live
      // events may arrive before this delayed HTTP task fires on a cold pane;
      // using eventsRef here would misclassify that cold start as cached and
      // immediately walk the entire historical backlog.
      const hadLocalEvents = localRestoredIdsRef.current.size > 0 || !!roundGap;
      const maxPages = foregroundRound || mode === 'manualLatestWindow' || !hadLocalEvents ? 1 : undefined;
      const shouldCheckNewestBeforeGap = isGapFiller
        && pendingNewestWindowCheckRef.current
        && retryAttempt === 0
        && roundsChained === 0
        && resumeBeforeTs === undefined;
      backfillDebug('fireHttpBackfill: requesting', { sessionId: backfillSessionId, phase, mode, afterTs, retryAttempt, shouldCheckNewestBeforeGap });
      if (foregroundRound) {
        inFlightCounts[mode] += 1;
        updateHistoryStep('http', 'running', phase);
        setHttpRefreshing(true);
      }
      // Newest-first WINDOW catch-up (Tier-0): the daemon serves history as the
      // NEWEST `limit` of `(afterTs, beforeTs]` (ORDER BY ts DESC), so page 1
      // already syncs to the latest message; to recover a tail backlog larger
      // than one page we hold the lower bound (`afterTs`, the local tail) fixed
      // and walk `beforeTs` DOWN by each page's min `ts` (bounded). Continuation
      // is driven by COUNT truncation (`events.length >= limit`), NOT the wire
      // `hasMore` (which is payload-drop). Only a fully caught-up round (a short
      // page, no truncation) advances the cooldown / watchdog baseline —
      // `cap_hit`/`truncated` must NOT cool down so the next trigger continues
      // rather than being suppressed by a false-completion.
      void (async () => {
        let terminal: 'caught_up' | 'cap_hit' | 'truncated' | 'transient_null' | 'error' | null = null;
        let outcome: Awaited<ReturnType<typeof runNewestWindowBackfill>> | null = null;
        const parseRecoveredPageEvents = (rawEvents: unknown[]): TimelineEvent[] => filterAcceptedTimelineEvents(
          backfillCacheKey,
          rawEvents.filter(
            (ev): ev is TimelineEvent => !!ev && typeof ev === 'object'
              && typeof (ev as TimelineEvent).eventId === 'string'
              && typeof (ev as TimelineEvent).sessionId === 'string'
              && typeof (ev as TimelineEvent).type === 'string'
              && typeof (ev as TimelineEvent).ts === 'number'
              && Number.isFinite((ev as TimelineEvent).ts),
          ),
        );
        const applyRecoveredEvents = async (recovered: TimelineEvent[], wideMerge: boolean): Promise<boolean> => {
          // Persist full accepted batch + run forward-ordered progress settlement
          // upfront, then apply UI chunks from newest to oldest.
          const FIRST_APPLY_CHUNK = 40;
          const NEXT_APPLY_CHUNK = 120;
          const startCacheEpoch = timelineCacheEpoch;
          if (!backfillCacheKey) return false;
          const acceptedAll = filterAcceptedTimelineEvents(backfillCacheKey, recovered);
          if (acceptedAll.length === 0) {
            return scopeGenerationRef.current === roundGeneration && cacheKeyRef.current === backfillCacheKey;
          }
          idbPutEventsForKey(backfillCacheKey, acceptedAll, eventsRef.current);
          for (const recoveredEvent of acceptedAll) {
            settleOptimisticByCommandAckEvent(recoveredEvent);
            settleOptimisticByTimelineProgress(recoveredEvent);
          }
          const mergeLimit = wideMerge ? getMaxHistoryEvents() : MAX_MEMORY_EVENTS;
          // Passive/hidden panes merge in one pass without setTimeout(0) chunking.
          if (!isVisibleRef.current && !isActiveSessionRef.current) {
            if (timelineCacheEpoch !== startCacheEpoch) return false;
            if (scopeGenerationRef.current !== roundGeneration || cacheKeyRef.current !== backfillCacheKey) {
              mergeBatchIntoCacheOnly(backfillCacheKey, acceptedAll, mergeLimit);
              return false;
            }
            mergeEvents(acceptedAll, wideMerge ? getMaxHistoryEvents() : undefined);
            return scopeGenerationRef.current === roundGeneration && cacheKeyRef.current === backfillCacheKey;
          }
          let end = acceptedAll.length;
          let isFirstChunk = true;
          let settled = false;
          const flushRemainingToCache = (): void => {
            if (settled) return;
            settled = true;
            pendingYieldedFlushersRef.current.delete(flushRemainingToCache);
            if (timelineCacheEpoch !== startCacheEpoch || end <= 0) return;
            const remaining = filterAcceptedTimelineEvents(backfillCacheKey, acceptedAll.slice(0, end));
            end = 0;
            if (remaining.length > 0) {
              mergeBatchIntoCacheOnly(backfillCacheKey, remaining, mergeLimit);
            }
          };
          pendingYieldedFlushersRef.current.add(flushRemainingToCache);
          try {
            while (end > 0) {
              if (timelineCacheEpoch !== startCacheEpoch) {
                settled = true;
                return false;
              }
              if (scopeGenerationRef.current !== roundGeneration || cacheKeyRef.current !== backfillCacheKey) {
                flushRemainingToCache();
                return false;
              }
              const chunkSize = isFirstChunk ? FIRST_APPLY_CHUNK : NEXT_APPLY_CHUNK;
              isFirstChunk = false;
              const start = Math.max(0, end - chunkSize);
              const chunk = filterAcceptedTimelineEvents(backfillCacheKey, acceptedAll.slice(start, end));
              end = start;
              if (chunk.length > 0) {
                mergeEvents(chunk, wideMerge ? getMaxHistoryEvents() : undefined);
              }
              if (end > 0) {
                await new Promise<void>((resolve) => setTimeout(resolve, 0));
              }
            }
            if (timelineCacheEpoch !== startCacheEpoch) return false;
            settled = true;
            return scopeGenerationRef.current === roundGeneration && cacheKeyRef.current === backfillCacheKey;
          } finally {
            pendingYieldedFlushersRef.current.delete(flushRemainingToCache);
          }
        };
        const recordVerifiedNewestPage = (
          pageEpoch: number | null,
          recovered: TimelineEvent[],
          expectedCursorGen: number,
          expectedCacheEpoch: number,
        ): void => {
          if (!backfillCacheKey || pageEpoch === null || !Number.isFinite(pageEpoch) || pageEpoch <= 0) return;
          if (
            timelineCacheEpoch !== expectedCacheEpoch
            || scopeGenerationRef.current !== roundGeneration
            || cacheKeyRef.current !== backfillCacheKey
            || protocolCursorGenRef.current !== expectedCursorGen
            || (epochRef.current > 0 && epochRef.current > pageEpoch && verifiedCursorByCacheKey.get(backfillCacheKey)?.epoch !== pageEpoch)
          ) {
            return;
          }
          if (recovered.length > 0) {
            const pageMaxSeq = recovered.reduce((max, ev) => (
              ev.epoch === pageEpoch && Number.isFinite(ev.seq) ? Math.max(max, ev.seq) : max
            ), -1);
            const pageMaxTs = getTimelineHistoryMaxTs(recovered);
            if (pageMaxSeq >= 0) {
              setVerifiedCursor(backfillCacheKey, { epoch: pageEpoch, seq: pageMaxSeq, maxTs: pageMaxTs }, { allowEpochChange: true });
              if (cacheKeyRef.current === backfillCacheKey) {
                if (epochRef.current !== pageEpoch) {
                  epochRef.current = pageEpoch;
                  seqRef.current = pageMaxSeq;
                } else {
                  seqRef.current = Math.max(seqRef.current, pageMaxSeq);
                }
              }
            }
            clearUnverifiedLiveEventsUpTo(backfillCacheKey, pageMaxTs, new Set(recovered.map((ev) => ev.eventId)));
          } else {
            if (!verifiedCursorByCacheKey.has(backfillCacheKey)) {
              verifiedCursorByCacheKey.set(backfillCacheKey, { epoch: pageEpoch, seq: 0 });
            }
            if (cacheKeyRef.current === backfillCacheKey && epochRef.current === 0) {
              epochRef.current = pageEpoch;
            }
          }
        };
        const minMaxTsOf = (eventsList: readonly TimelineEvent[]): { minTs: number | null; maxTs: number | null } => {
          let minTs = Infinity;
          let maxTs = -Infinity;
          for (const ev of eventsList) {
            if (ev.ts < minTs) minTs = ev.ts;
            if (ev.ts > maxTs) maxTs = ev.ts;
          }
          return {
            minTs: Number.isFinite(minTs) ? minTs : null,
            maxTs: Number.isFinite(maxTs) ? maxTs : null,
          };
        };
        try {
          let activeRoundGap = roundGap;
          let step1TotalNew = 0;
          let step1Done = false;
          const httpStartCacheEpoch = timelineCacheEpoch;
          if (shouldCheckNewestBeforeGap && roundGap && backfillCacheKey) {
            const checkAfterTs = preRefreshAnchorTs !== undefined
              ? Math.max(roundGap.lowerTs, preRefreshAnchorTs - TIMELINE_HISTORY_AFTER_TS_OVERLAP_MS)
              : roundGap.lowerTs;
            const explicitAccountUserId = wsRef.current?.getExplicitAccountUserId?.();
            const currentRelayOrigin = wsRef.current?.getExternalRelayOrigin?.() ?? externalRelayOrigin;
            const step1FetchCursorGen = protocolCursorGenRef.current;
            const newestPage = await fetchTimelineHistoryHttp(serverId, backfillSessionId, {
              afterTs: checkAfterTs,
              limit: MAX_FORWARD_PAGE_EVENTS,
              timeoutMs: resolveBackfillTimeoutMs(opts),
              ...(explicitAccountUserId !== undefined ? { accountUserId: explicitAccountUserId } : {}),
              ...(currentRelayOrigin ? { externalRelayOrigin: currentRelayOrigin } : {}),
            });
            if (scopeGenerationRef.current !== roundGeneration || cacheKeyRef.current !== backfillCacheKey || timelineCacheEpoch !== httpStartCacheEpoch) {
              return;
            }
            if (newestPage === null) {
              outcome = { terminal: 'transient_null', pageCount: 0, totalNew: 0 };
              step1Done = true;
            } else {
              pendingNewestWindowCheckRef.current = false;
              const newestIncomplete = pageIsIncomplete(newestPage);
              const newestHasMore = newestPage.hasMore === true || newestIncomplete || newestPage.events.length >= MAX_FORWARD_PAGE_EVENTS;
              const recoveredNewest = parseRecoveredPageEvents(newestPage.events);
              step1TotalNew = recoveredNewest.length;
              const newestSupersededByWs = protocolCursorGenRef.current !== step1FetchCursorGen
                && epochRef.current > 0
                && newestPage.epoch !== null
                && newestPage.epoch !== epochRef.current;
              const newestCommitGen = newestSupersededByWs
                ? -1
                : ++protocolCursorGenRef.current;
              if (newestCommitGen > 0 && !newestIncomplete && newestPage.epoch !== null && newestPage.epoch > 0 && newestPage.epoch !== epochRef.current && (recoveredNewest.length > 0 || epochRef.current === 0)) {
                epochRef.current = newestPage.epoch;
                seqRef.current = 0;
              }
              if (recoveredNewest.length > 0) {
                maybeRequestTextFloorSyncRef.current(newestHasMore, recoveredNewest);
                const ok = await applyRecoveredEvents(recoveredNewest, true);
                if (!ok) return;
              }
              if (!newestIncomplete && newestCommitGen > 0) {
                recordVerifiedNewestPage(newestPage.epoch, recoveredNewest, newestCommitGen, httpStartCacheEpoch);
              }
              const { minTs: newestMinTs } = minMaxTsOf(recoveredNewest);
              const newestFull = newestIncomplete || recoveredNewest.length >= MAX_FORWARD_PAGE_EVENTS;
              const latestGap = getTimelineGap(backfillCacheKey);
              if (!latestGap) {
                openGapDecidedKeyRef.current = backfillCacheKey;
                openCursorOverrideRef.current = null;
                outcome = { terminal: 'caught_up', pageCount: 1, totalNew: step1TotalNew };
                step1Done = true;
              } else if (!newestIncomplete && !newestFull && checkAfterTs <= latestGap.lowerTs) {
                setTimelineGap(backfillCacheKey, null);
                incompleteHoleHoldByCacheKey.delete(backfillCacheKey);
                openGapDecidedKeyRef.current = backfillCacheKey;
                openCursorOverrideRef.current = null;
                outcome = { terminal: 'caught_up', pageCount: 1, totalNew: step1TotalNew };
                step1Done = true;
              } else {
                if (
                  openGapDecidedKeyRef.current !== backfillCacheKey
                  && newestFull
                  && newestMinTs !== null
                  && newestMinTs > checkAfterTs
                ) {
                  const widened = {
                    lowerTs: Math.min(latestGap.lowerTs, checkAfterTs),
                    upperTs: latestGap.upperTs === null ? newestMinTs : Math.max(latestGap.upperTs, newestMinTs),
                    createdAt: latestGap.createdAt,
                  };
                  setTimelineGap(backfillCacheKey, widened);
                  activeRoundGap = widened;
                } else {
                  activeRoundGap = latestGap;
                }
                openGapDecidedKeyRef.current = backfillCacheKey;
                openCursorOverrideRef.current = null;
              }
            }
          }

          if (!step1Done) {
            // The page currently being fetched: `undefined` = the newest window, else a step down the hole.
            let pageBeforeTs: number | undefined;
            // Whether that page arrived payload-trimmed/dropped/reset (the pager ends such a round `truncated`).
            let pageIncomplete = false;
            let pageHasMore = false;
            let pageNextBeforeTs: number | undefined;
            let currentPageEpoch: number | null = null;
            const pagerAfterTs = mode === 'manualLatestWindow'
              ? undefined
              : activeRoundGap
                ? activeRoundGap.lowerTs
                : afterTs;
            let pageFetchCursorGen = protocolCursorGenRef.current;
            const step2Outcome = await runNewestWindowBackfill(pagerAfterTs, {
              limit: MAX_FORWARD_PAGE_EVENTS,
              maxPages,
              // Only the hole's own round resumes at its stitched top; a manual newest-window refresh starts at the newest.
              initialBeforeTs: resumeBeforeTs ?? (mode !== 'manualLatestWindow' && activeRoundGap?.upperTs != null ? activeRoundGap.upperTs + 1 : undefined),
              fetchPage: async ({ afterTs: at, beforeTs: bt }) => {
                pageBeforeTs = bt;
                pageFetchCursorGen = protocolCursorGenRef.current;
                const explicitAccountUserId = wsRef.current?.getExplicitAccountUserId?.();
                const currentRelayOrigin = wsRef.current?.getExternalRelayOrigin?.() ?? externalRelayOrigin;
                const page = await fetchTimelineHistoryHttp(serverId, backfillSessionId, {
                  afterTs: at,
                  ...(bt !== undefined ? { beforeTs: bt } : {}),
                  limit: MAX_FORWARD_PAGE_EVENTS,
                  timeoutMs: resolveBackfillTimeoutMs(opts),
                  ...(explicitAccountUserId !== undefined ? { accountUserId: explicitAccountUserId } : {}),
                  ...(currentRelayOrigin ? { externalRelayOrigin: currentRelayOrigin } : {}),
                });
                currentPageEpoch = page ? page.epoch : null;
                pageIncomplete = page ? pageIsIncomplete(page) : false;
                pageHasMore = page
                  ? (page.hasMore === true || pageIncomplete || page.events.length >= MAX_FORWARD_PAGE_EVENTS)
                  : false;
                pageNextBeforeTs = page?.nextCursor?.direction === TIMELINE_CURSOR_DIRECTIONS.OLDER
                  && typeof page.nextCursor.beforeTs === 'number'
                  ? page.nextCursor.beforeTs
                  : undefined;
                if (page !== null && bt === undefined) {
                  pendingNewestWindowCheckRef.current = false;
                }
                return page;
              },
              mergePage: async (events) => {
                if (scopeGenerationRef.current !== roundGeneration || cacheKeyRef.current !== backfillCacheKey || timelineCacheEpoch !== httpStartCacheEpoch) return { candidateCount: 0, minTs: null, maxTs: null };
                const recovered = parseRecoveredPageEvents(events);
                const pageSupersededByWs = pageBeforeTs === undefined
                  && protocolCursorGenRef.current !== pageFetchCursorGen
                  && epochRef.current > 0
                  && currentPageEpoch !== null
                  && currentPageEpoch !== epochRef.current;
                const pageCommitGen = (pageBeforeTs === undefined && !pageIncomplete && !pageSupersededByWs)
                  ? ++protocolCursorGenRef.current
                  : -1;
                if (pageCommitGen > 0 && currentPageEpoch !== null && currentPageEpoch > 0 && currentPageEpoch !== epochRef.current && (recovered.length > 0 || epochRef.current === 0 || currentPageEpoch > epochRef.current)) {
                  epochRef.current = currentPageEpoch;
                  seqRef.current = 0;
                }
                if (recovered.length === 0) {
                  if (pageBeforeTs === undefined && !pageIncomplete && pageCommitGen > 0) {
                    recordVerifiedNewestPage(currentPageEpoch, recovered, pageCommitGen, httpStartCacheEpoch);
                  }
                  return { candidateCount: 0, minTs: null, maxTs: null };
                }
                backfillDebug('fireHttpBackfill: merging page', { sessionId: backfillSessionId, count: recovered.length });
                // The first newest-window page of an open is the evidence for a hole: record it BEFORE the merge
                // moves the cache's own newest ts (and BEFORE anything is persisted).
                if (pageBeforeTs === undefined && !activeRoundGap) {
                  // A trimmed page's length proves nothing: it counts as a full window (the hole is not ruled out).
                  noteOpenWindowTail(recovered, pageIncomplete || recovered.length >= MAX_FORWARD_PAGE_EVENTS, pageNextBeforeTs);
                }
                if (pageBeforeTs === undefined) {
                  maybeRequestTextFloorSyncRef.current(pageHasMore, recovered);
                }
                // While a hole is open the window must keep what it fills in, not only the newest 300.
                const wideMerge = !!backfillCacheKey && !!getTimelineGap(backfillCacheKey);
                // This very page just revealed the hole: from here on this round is its filler.
                if (wideMerge && !holdsGapFiller && mode !== 'manualLatestWindow' && backfillCacheKey) {
                  holdsGapFiller = true;
                  heldFillerToken = Symbol('gapFiller');
                  gapBackfillInFlight.set(backfillCacheKey, heldFillerToken);
                }
                const applied = await applyRecoveredEvents(recovered, wideMerge);
                if (!applied) return { candidateCount: 0, minTs: null, maxTs: null };
                if (pageBeforeTs === undefined && !pageIncomplete && pageCommitGen > 0) {
                  recordVerifiedNewestPage(currentPageEpoch, recovered, pageCommitGen, httpStartCacheEpoch);
                }
                const { minTs, maxTs } = minMaxTsOf(recovered);
                if (backfillCacheKey && minTs !== null && maxTs !== null) {
                  const currentGap = getTimelineGap(backfillCacheKey);
                  if (currentGap) {
                    if (
                      mode === 'manualLatestWindow'
                      && pageBeforeTs === undefined
                      && !pageIncomplete
                      && recovered.length < MAX_FORWARD_PAGE_EVENTS
                    ) {
                      incompleteHoleHoldByCacheKey.delete(backfillCacheKey);
                      setTimelineGap(backfillCacheKey, null);
                      openGapDecidedKeyRef.current = backfillCacheKey;
                      openCursorOverrideRef.current = null;
                    } else if (
                      mode === 'manualLatestWindow'
                      && pageBeforeTs === undefined
                      && openGapDecidedKeyRef.current !== backfillCacheKey
                      && preRefreshAnchorTs !== undefined
                    ) {
                      const newFloor = Math.max(0, preRefreshAnchorTs - TIMELINE_HISTORY_AFTER_TS_OVERLAP_MS);
                      if ((pageIncomplete || recovered.length >= MAX_FORWARD_PAGE_EVENTS) && minTs > newFloor) {
                        setTimelineGap(backfillCacheKey, {
                          lowerTs: Math.min(currentGap.lowerTs, newFloor),
                          upperTs: currentGap.upperTs === null ? minTs : Math.max(currentGap.upperTs, minTs),
                        });
                      } else {
                        const folded = foldPageIntoGap(currentGap, {
                          lowerTs: currentGap.lowerTs,
                          pageMinTs: minTs,
                          pageMaxTs: maxTs,
                          fullPage: recovered.length >= MAX_FORWARD_PAGE_EVENTS,
                          descending: false,
                          incomplete: pageIncomplete,
                          skipIncomplete: false,
                        });
                        if (!folded) incompleteHoleHoldByCacheKey.delete(backfillCacheKey);
                        setTimelineGap(backfillCacheKey, folded);
                      }
                      openGapDecidedKeyRef.current = backfillCacheKey;
                      openCursorOverrideRef.current = null;
                    } else {
                      // A page held at the same stitched top too often stops being held, so the fill cannot wedge on it.
                      let skipIncomplete = false;
                      if (pageIncomplete) {
                        const streak = incompleteHoleHoldByCacheKey.get(backfillCacheKey);
                        const holds = streak && streak.top === currentGap.upperTs ? streak.holds + 1 : 1;
                        skipIncomplete = holds > INCOMPLETE_HOLE_PAGE_HOLDS;
                        incompleteHoleHoldByCacheKey.set(backfillCacheKey, { top: currentGap.upperTs, holds });
                      } else {
                        incompleteHoleHoldByCacheKey.delete(backfillCacheKey);
                      }
                      const folded = foldPageIntoGap(currentGap, {
                        lowerTs: currentGap.lowerTs,
                        pageMinTs: minTs,
                        pageMaxTs: maxTs,
                        fullPage: recovered.length >= MAX_FORWARD_PAGE_EVENTS,
                        descending: pageBeforeTs !== undefined,
                        incomplete: pageIncomplete,
                        skipIncomplete,
                      });
                      backfillDebug('fireHttpBackfill: hole page folded', {
                        pageIncomplete, skipIncomplete, pageMinTs: minTs, pageMaxTs: maxTs, before: currentGap, after: folded,
                      });
                      if (!folded) incompleteHoleHoldByCacheKey.delete(backfillCacheKey);
                      setTimelineGap(backfillCacheKey, folded);
                    }
                  }
                }
                return {
                  candidateCount: recovered.length,
                  minTs,
                  maxTs,
                };
              },
            });
            outcome = {
              ...step2Outcome,
              totalNew: step2Outcome.totalNew + step1TotalNew,
            };
          }
          if (!outcome) return;
          if (
            scopeGenerationRef.current !== roundGeneration
            || cacheKeyRef.current !== backfillCacheKey
          ) {
            return;
          }
          terminal = outcome.terminal;
          // The window down to the floor is exhausted: the hole is filled.
          if (terminal === 'caught_up' && backfillCacheKey && mode !== 'manualLatestWindow') {
            setTimelineGap(backfillCacheKey, null);
            incompleteHoleHoldByCacheKey.delete(backfillCacheKey);
          }
          // A payload-trimmed page ended the round with the hole still open. Nothing else would restart the fill
          // (the hole's own effect keys on the hole existing, which it still does), so re-fire it once after a
          // short pause; bounded by the same round budget as the cap_hit chain.
          if (terminal === 'truncated' && backfillCacheKey && mode !== 'manualLatestWindow'
            && !!getTimelineGap(backfillCacheKey) && roundsChained < CATCHUP_TAIL_MAX_ROUNDS) {
            backfillDebug('fireHttpBackfill: truncated round with an open hole → re-fire', {
              sessionId: backfillSessionId, roundsChained: roundsChained + 1,
            });
            setTimeout(() => {
              if (scopeGenerationRef.current !== roundGeneration || cacheKeyRef.current !== backfillCacheKey) return;
              fireHttpBackfillRef.current(0, {
                ...opts,
                visible: false,
                _roundsChained: roundsChained + 1,
                _retryAttempt: 0,
                _resumeBeforeTs: undefined,
              });
            }, INCOMPLETE_HOLE_RETRY_DELAY_MS);
          }
          // Transient null on the FIRST page → preserve the legacy retry-with-backoff.
          // A null on a later page means ≥1 page already merged; stop (next trigger
          // continues) rather than restart the whole round.
          if (outcome.terminal === 'transient_null' && outcome.pageCount === 0) {
            if (retryAttempt < HTTP_BACKFILL_RETRY_DELAYS_MS.length) {
              const delay = HTTP_BACKFILL_RETRY_DELAYS_MS[retryAttempt];
              backfillDebug('fireHttpBackfill: null result → retry', { sessionId: backfillSessionId, retryAttempt: retryAttempt + 1, delayMs: delay });
              setTimeout(() => {
                if (scopeGenerationRef.current !== roundGeneration || cacheKeyRef.current !== backfillCacheKey) return;
                fireHttpBackfillRef.current(0, { ...opts, _retryAttempt: retryAttempt + 1 });
              }, delay);
            } else {
              backfillDebug('fireHttpBackfill: null result → give up', { sessionId: backfillSessionId, retryAttempt });
            }
            return;
          }
          // `cap_hit` while still making real progress (every page full,
          // strictly descending) means the window genuinely holds more below
          // this round's budget -- the real-world shape of "closed for a long
          // time, backlog bigger than 1500 events". Chain another round from
          // exactly where this one stopped instead of leaving it unrecovered.
          // The mode-scoped in-flight/timer gates below let this reuse the
          // SAME dedupe/coalescing every other fireHttpBackfill call goes
          // through; only the resume cursor and round counter carry forward.
          // While a hole is recorded, ITS filler owns the walk down: an unbounded newest-window refresh must not
          // chain a second walker past the hole's floor.
          const manualRoundDuringHole = mode === 'manualLatestWindow' && !!backfillCacheKey && !!getTimelineGap(backfillCacheKey);
          const nextResumeBeforeTs = outcome.resumeBeforeTs;
          if (outcome.terminal === 'cap_hit' && nextResumeBeforeTs !== undefined
            && hadLocalEvents
            && !manualRoundDuringHole
            && roundsChained < CATCHUP_TAIL_MAX_ROUNDS) {
            backfillDebug('fireHttpBackfill: cap_hit → chaining next round', {
              sessionId: backfillSessionId, roundsChained: roundsChained + 1, resumeBeforeTs: nextResumeBeforeTs,
            });
            setTimeout(() => {
              if (scopeGenerationRef.current !== roundGeneration || cacheKeyRef.current !== backfillCacheKey) return;
              fireHttpBackfillRef.current(0, {
                ...opts,
                visible: false,
                _resumeBeforeTs: nextResumeBeforeTs,
                _roundsChained: roundsChained + 1,
                _retryAttempt: 0,
              });
            }, CATCHUP_TAIL_CHAIN_DELAY_MS);
          } else if (outcome.terminal === 'cap_hit' && nextResumeBeforeTs !== undefined) {
            backfillDebug('fireHttpBackfill: cap_hit → round budget exhausted, giving up for now', {
              sessionId: backfillSessionId, roundsChained,
            });
          }
          if (backfillCacheKey && outcome.terminal === 'caught_up') {
            lastHttpBackfillResponseAt.set(backfillCacheKey, Date.now());
          }
          backfillDebug('fireHttpBackfill: backfill settled', { sessionId: backfillSessionId, mode, terminal: outcome.terminal, pages: outcome.pageCount, totalNew: outcome.totalNew });
        } catch {
          terminal = 'error';
          /* opportunistic — WS path is primary */
        }
        finally {
          if (holdsGapFiller && backfillCacheKey && heldFillerToken) {
            if (gapBackfillInFlight.get(backfillCacheKey) === heldFillerToken) {
              gapBackfillInFlight.delete(backfillCacheKey);
            }
          }
          if (gate) {
            gate.inFlight = Math.max(0, gate.inFlight - 1);
            if (
              scopeGenerationRef.current === roundGeneration
              && cacheKeyRef.current === backfillCacheKey
            ) {
              if (terminal === 'error' || terminal === 'transient_null') {
                gate.failureStreak += 1;
                gate.nextAllowedAt = Date.now() + Math.min(
                  BACKGROUND_BACKFILL_FAILURE_BACKOFF_BASE_MS * 2 ** (gate.failureStreak - 1),
                  BACKGROUND_BACKFILL_FAILURE_BACKOFF_MAX_MS,
                );
              } else if (terminal === 'caught_up') {
                gate.failureStreak = 0;
                gate.nextAllowedAt = 0;
              }
            }
          }
          if (foregroundRound) {
            inFlightCounts[mode] = Math.max(0, inFlightCounts[mode] - 1);
            if (
              scopeGenerationRef.current === roundGeneration
              && httpBackfillInFlightRef.current === inFlightCounts
            ) {
              if (totalHttpBackfillInFlight(inFlightCounts) === 0) setHttpRefreshing(false);
            }
          }
          if (backfillCacheKey) {
            const healEntry = staleIdleSelfHealByCacheKey.get(backfillCacheKey);
            if (healEntry?.pendingSignature) {
              queueMicrotask(() => {
                runOrScheduleStaleIdleSelfHeal(backfillCacheKey);
              });
            }
          }
          if (
            scopeGenerationRef.current === roundGeneration
            && cacheKeyRef.current === backfillCacheKey
          ) {
            if (foregroundRound) {
              const foregroundState = terminal === 'transient_null'
                ? (retryAttempt >= HTTP_BACKFILL_RETRY_DELAYS_MS.length ? 'offline' : 'pending')
                : terminal === 'error' ? 'offline' : 'done';
              updateHistoryStep('http', foregroundState, phase);
              if (terminal === 'caught_up') {
                if (errorSequenceRef.current === roundStartedErrorSeq) {
                  setHistoryStatus((prev) => (prev.response?.state === 'error' ? { ...prev, response: null } : prev));
                }
              } else if (
                terminal === 'error'
                || (terminal === 'transient_null' && retryAttempt >= HTTP_BACKFILL_RETRY_DELAYS_MS.length)
              ) {
                errorSequenceRef.current += 1;
                setHistoryStatus((prev) => {
                  if (prev.steps.daemon === 'done' && prev.response?.state !== 'error') return prev;
                  return {
                    ...prev,
                    response: {
                      state: 'error',
                      i18nKey: 'chat.timelineStatus.error',
                      localizedMessage: localizedTimelineNotice('chat.timelineStatus.error'),
                      recoverable: true,
                      source: 'http',
                    },
                  };
                });
              }
            } else if (terminal === 'caught_up') {
              if (errorSequenceRef.current === roundStartedErrorSeq) {
                setHistoryStatus((prev) => (prev.response?.state === 'error' ? { ...prev, response: null } : prev));
              }
            }
          }
        }
      })();
    }, delayMs);
  }, [clearHttpBackfillTimer, disableHistory, isActiveSession, serverId, sessionId, cacheKey, getLocalCacheCursorTs, mergeEvents, noteOpenWindowTail, idbPutEvents, settleOptimisticByCommandAckEvent, settleOptimisticByTimelineProgress, updateHistoryStep]);

  // Stable indirection — lets the session-mount effect below call the latest
  // `fireHttpBackfill` without having to list it (and transitively its five
  // dependencies) in its own dep array, which would otherwise cause the
  // mount effect to re-run on every render.
  const fireHttpBackfillRef = useRef(fireHttpBackfill);
  fireHttpBackfillRef.current = fireHttpBackfill;

  // A recorded hole is unfinished work for every window that shows this session: start (or resume) its
  // newest→oldest fill as soon as it exists and whenever the window becomes visible/active — a visible
  // sub-session window and a resumed-after-reload hole included, neither of which has a mount-time catch-up
  // of its own. A hidden/minimized window stays quiet (fireHttpBackfill gates on visibility) and resumes when shown.
  const hasHistoryGap = historyGap !== null;
  useEffect(() => {
    if (!hasHistoryGap || disableHistory || !serverId || !sessionId) return;
    if (!isActiveSession && !isVisible) return;
    fireHttpBackfillRef.current(0, { cooldownMs: 0, phase: 'refresh' });
  }, [hasHistoryGap, disableHistory, serverId, sessionId, isActiveSession, isVisible]);

  const terminalTailIdleReconcileTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const terminalTailIdleReconcileKeyRef = useRef<string | null>(null);
  const clearTerminalTailIdleReconcile = useCallback(() => {
    if (terminalTailIdleReconcileTimerRef.current) {
      clearTimeout(terminalTailIdleReconcileTimerRef.current);
      terminalTailIdleReconcileTimerRef.current = null;
    }
    terminalTailIdleReconcileKeyRef.current = null;
  }, []);
  const scheduleTerminalTailIdleReconcile = useCallback((terminalEvent: TimelineEvent) => {
    const key = cacheKeyRef.current;
    if (!key) return;
    clearTerminalTailIdleReconcile();
    terminalTailIdleReconcileKeyRef.current = key;
    terminalTailIdleReconcileTimerRef.current = setTimeout(() => {
      terminalTailIdleReconcileTimerRef.current = null;
      if (terminalTailIdleReconcileKeyRef.current !== key || cacheKeyRef.current !== key) return;
      terminalTailIdleReconcileKeyRef.current = null;
      const sessionStateAfterTerminal = eventsRef.current.some((event) => (
        event.type === 'session.state'
        && event.ts >= terminalEvent.ts
      ));
      if (sessionStateAfterTerminal) return;
      fireHttpBackfillRef.current(0, {
        phase: 'refresh',
        visible: false,
        force: true,
        mode: 'manualLatestWindow',
      });
    }, TERMINAL_TAIL_IDLE_RECONCILE_MS);
  }, [clearTerminalTailIdleReconcile]);

  // Coordinator-backed silent catch-up when live WS events arrive with a
  // same-epoch sequence jump, cross-epoch transition, or missing verified cursor.
  // Timers and pending mode live at cacheKey scope so closing one mounted view
  // of a session never cancels a catch-up still needed by a sibling view.
  const liveGapOwnerRef = useRef<symbol>(Symbol('live-gap-owner'));
  const liveGapRunCatchupRef = useRef<(mode: 'latest' | 'newer', cur: VerifiedTimelineCursor | undefined) => void>(() => {});
  liveGapRunCatchupRef.current = (mode, cur) => {
    const activeWs = wsRef.current;
    if (mode === 'latest') {
      if (activeWs?.connected) {
        sendForwardHistoryRequest('refresh', { limit: MAX_FORWARD_PAGE_EVENTS }, true);
      }
      if (serverId) {
        fireHttpBackfillRef.current(0, {
          phase: 'refresh',
          visible: false,
          force: isVisibleRef.current || isActiveSessionRef.current,
          cooldownMs: 0,
          mode: 'manualLatestWindow',
        });
      }
      return;
    }
    if (activeWs?.connected && supportsTimelineProtocol(activeWs) && cur) {
      sendNewerHistoryPage('refresh', {
        epoch: cur.epoch,
        afterSeq: cur.seq,
        direction: TIMELINE_CURSOR_DIRECTIONS.NEWER,
      }, true);
    }
    if (serverId) {
      fireHttpBackfillRef.current(0, {
        phase: 'refresh',
        visible: false,
        cooldownMs: 0,
      });
    }
  };
  const registerLiveGapSubscriber = useCallback((key: string): LiveGapCatchupEntry => {
    let entry = liveGapCatchupByCacheKey.get(key);
    if (!entry) {
      entry = {
        cooldownUntil: 0,
        timer: null,
        pendingMode: null,
        sourceEvent: null,
        subscribers: new Map(),
      };
      liveGapCatchupByCacheKey.set(key, entry);
    }
    const scheduledGen = scopeGenerationRef.current;
    entry.subscribers.set(liveGapOwnerRef.current, {
      owner: liveGapOwnerRef.current,
      isEligible: () =>
        !disableHistoryRef.current
        && cacheKeyRef.current === key
        && scopeGenerationRef.current === scheduledGen
        && (isActiveSessionRef.current || isVisibleRef.current || shouldBootstrapVisibleHistoryRef.current),
      isPreferred: () => Boolean(wsRef.current?.connected),
      runCatchup: (mode, cur) => liveGapRunCatchupRef.current(mode, cur),
    });
    return entry;
  }, []);
  const scheduleLiveGapCatchup = useCallback((event: TimelineEvent) => {
    const key = cacheKeyRef.current;
    if (!key || disableHistory || !sessionId) return;
    if (!Number.isFinite(event.epoch) || event.epoch <= 0 || !Number.isFinite(event.seq) || event.seq < 0) return;
    if (!isActiveSessionRef.current && !isVisibleRef.current && !shouldBootstrapVisibleHistoryRef.current) return;

    const cur = verifiedCursorByCacheKey.get(key);
    const isCrossEpoch = !!(cur && cur.epoch > 0 && event.epoch !== cur.epoch);
    const isSameEpochGap = !!(cur && cur.epoch > 0 && event.epoch === cur.epoch && event.seq > cur.seq + 1);
    const isMissingCursorGap = (!cur || cur.epoch <= 0) && (event.seq > 1 || eventsRef.current.length > 0);
    if (!isCrossEpoch && !isSameEpochGap && !isMissingCursorGap) return;

    const entry = registerLiveGapSubscriber(key);
    const modeForEvent: 'latest' | 'newer' = (isCrossEpoch || isMissingCursorGap) ? 'latest' : 'newer';
    if (entry.pendingMode !== 'latest') {
      entry.pendingMode = modeForEvent;
    }
    if (
      !entry.sourceEvent
      || event.epoch > entry.sourceEvent.epoch
      || (event.epoch === entry.sourceEvent.epoch && event.seq > entry.sourceEvent.seq)
    ) {
      entry.sourceEvent = event;
    }
    if (entry.timer) {
      // Burst of gapped streaming deltas: keep the single shared timer.
      return;
    }

    const now = Date.now();
    const cooldownDelay = entry.cooldownUntil > now ? entry.cooldownUntil - now : 0;
    const delayMs = Math.max(LIVE_GAP_CATCHUP_DEBOUNCE_MS, cooldownDelay);

    entry.timer = setTimeout(() => {
      const currentEntry = liveGapCatchupByCacheKey.get(key);
      if (!currentEntry) return;
      currentEntry.timer = null;
      const pendingMode = currentEntry.pendingMode;
      const sourceEvent = currentEntry.sourceEvent;
      currentEntry.pendingMode = null;
      currentEntry.sourceEvent = null;

      const subscriber = pickEligibleLiveGapSubscriber(currentEntry);
      if (!subscriber || !sourceEvent) return;

      const latestCur = verifiedCursorByCacheKey.get(key);
      const unverified = unverifiedLiveEventIdsByCacheKey.get(key);
      if (
        (!unverified || unverified.size === 0)
        && latestCur
        && latestCur.epoch === sourceEvent.epoch
        && latestCur.seq >= sourceEvent.seq
      ) {
        return;
      }

      currentEntry.cooldownUntil = Date.now() + LIVE_GAP_CATCHUP_COOLDOWN_MS;
      const useLatestWindow =
        pendingMode === 'latest'
        || !latestCur
        || latestCur.epoch <= 0
        || latestCur.epoch !== sourceEvent.epoch;

      subscriber.runCatchup(useLatestWindow ? 'latest' : 'newer', latestCur);
    }, delayMs);
  }, [disableHistory, registerLiveGapSubscriber, sessionId]);
  useEffect(() => {
    const key = cacheKey;
    if (!key || disableHistory || !sessionId) return;
    registerLiveGapSubscriber(key);
    return () => {
      unregisterLiveGapSubscriber(key, liveGapOwnerRef.current);
    };
  }, [cacheKey, disableHistory, registerLiveGapSubscriber, sessionId]);

  // Explicit user-triggered sync (chat ↻ button). visible:true lights the
  // refreshing overlay so the user sees the catch-up; force:true bypasses the
  // active-session gate so it works on a visible-but-not-focused sub-session;
  // no cooldownMs so the click always fires regardless of the 15s throttle.
  // Re-read local IDB history on demand — independent of the network. Clears
  // any transient memory-only degradation (`resetAndReopen`) so a prior IDB
  // open failure is retried instead of stranding on-disk history until a full
  // page reload. This is what makes the ↻ button actually recover a blank pane
  // even when serverId is unresolved / the daemon is offline (HTTP no-op).
  const reloadLocalTimeline = useCallback(async () => {
    const key = cacheKeyRef.current;
    if (!key) return;
    if (isIncognito || isCacheKeyIncognito(key)) return;
    // Only force a reopen when the DB is actually degraded — resetAndReopen()
    // closes the SHARED singleton connection, which would disrupt every OTHER
    // session's in-flight reads/writes. A healthy connection just re-reads
    // (run 016f9b5b-c8f M2 — the cycle-1 unconditional reset was a regression).
    if (sharedDb.memoryOnly) {
      try { await sharedDb.resetAndReopen(); } catch { /* ignore — read below falls back to memory */ }
    }
    const rawSessionId: string | undefined = undefined;
    const localSnapshot = loadPersistedTimelineSnapshotWithFallback(key, sessionId ?? undefined, false);
    if (localSnapshot.length > 0) {
      const existing = getSharedTimelineBase(key, eventsRef.current, MAX_MEMORY_EVENTS);
      const restored = mergeTimelineEventsForWindow(existing, localSnapshot, retainedTimelineMergeLimit(existing));
      setCachedEvents(key, restored);
      const reloadScope = currentOutboxScope(sessionId ?? '');
      const visibleRestored = applyPendingOptimisticRestore(key, restored, reloadScope, wsRef.current);
      setEvents((prev) => (prev === visibleRestored ? prev : visibleRestored));
      const snapshotCursor = deriveLocalCursor(localSnapshot);
      if (snapshotCursor) {
        epochRef.current = Math.max(epochRef.current, snapshotCursor.epoch);
        seqRef.current = Math.max(seqRef.current, snapshotCursor.seq);
        setVerifiedCursor(key, {
          epoch: snapshotCursor.epoch,
          seq: snapshotCursor.seq,
          maxTs: getTimelineHistoryMaxTs(localSnapshot),
        });
      }
    }
    const { stored, cursor, rawAlreadyRead, rawToMigrate, scopedReadMigrationGen } = await readLocalTimelineMerged(sharedDb, key, sessionId ?? undefined, MAX_MEMORY_EVENTS, false);
    if (cacheKeyRef.current !== key) return;
    const verifiedStored = filterVerifiedEventsForCursor(key, stored);
    const effectiveCursor = verifiedStored.length === 0
      ? null
      : verifiedStored.length < stored.length
        ? deriveLocalCursor(verifiedStored)
        : cursor;
    if (effectiveCursor) {
      epochRef.current = effectiveCursor.epoch;
      seqRef.current = effectiveCursor.seq;
      if (effectiveCursor.epoch > 0 || effectiveCursor.seq > 0) {
        setVerifiedCursor(key, {
          epoch: effectiveCursor.epoch,
          seq: effectiveCursor.seq,
          maxTs: getTimelineHistoryMaxTs(verifiedStored),
        });
      }
    }
    if (stored.length > 0) {
      const existing = getSharedTimelineBase(key, eventsRef.current, MAX_MEMORY_EVENTS);
      const restored = mergeTimelineEventsForWindow(existing, stored, retainedTimelineMergeLimit(existing));
      setCachedEvents(key, restored);
      const reloadScope = currentOutboxScope(sessionId ?? '');
      const visibleRestored = applyPendingOptimisticRestore(key, restored, reloadScope, wsRef.current);
      setEvents((prev) => (prev === visibleRestored ? prev : visibleRestored));
      if (rawToMigrate.length > 0 && rawSessionId) {
        sharedDb.migrateRawToScoped(rawSessionId, key, rawToMigrate).catch(() => { /* best-effort */ });
      }
      // Single completeness gate (forceRefresh path): don't lock path-2 on a
      // low-completeness reload — forceRefresh also fires manualLatestWindow,
      // and a truncated reload should stay re-readable.
      markHistoryLoadedIfComplete(filterVerifiedEventsForCursor(key, restored));
      // Phase 2 split-key heal (same as bootstrap) — merge the bare segment.
      if (rawSessionId && !rawAlreadyRead) mergeRawSegmentLater(sharedDb, rawSessionId, key, scopedReadMigrationGen);
    }
  }, [sessionId, mergeRawSegmentLater]);

  // Ref mirror so the activation listeners (whose deps are intentionally pinned
  // to `[disableHistory, sessionId]` to avoid re-attach races) can invoke the
  // latest reloadLocalTimeline without listing it as a dep.
  const reloadLocalTimelineRef = useRef(reloadLocalTimeline);
  reloadLocalTimelineRef.current = reloadLocalTimeline;

  const forceRefresh = useCallback(() => {
    // Re-read LOCAL IDB first (the user's history is local — this recovers a
    // blank pane even when serverId is unresolved or the daemon is offline,
    // i.e. when the HTTP path is a no-op), then opportunistically catch up
    // over HTTP.
    void reloadLocalTimeline();
    // HTTP may be unavailable while the live daemon socket is healthy (for
    // example before serverId resolution). Force a newest-window daemon read
    // too; deliberately omit afterTs so one newly-sent/live event cannot hide
    // the existing history below it.
    if (ws?.connected && sessionId) {
      updateHistoryStep('daemon', 'running', 'refresh');
      setRefreshing(true);
      sendForwardHistoryRequest('refresh', { limit: MAX_MEMORY_EVENTS });
    }
    fireHttpBackfillRef.current(0, { phase: 'refresh', visible: true, force: true, mode: 'manualLatestWindow' });
  }, [reloadLocalTimeline, sendForwardHistoryRequest, sessionId, updateHistoryStep, ws]);

  // Self-heal a blank pane. "Blank" means no event is GUARANTEED to create a
  // ChatView row, not merely `events.length === 0`: an old window can restore a
  // non-empty tail made entirely of peer_audit.status / last-value / hidden rows.
  // The ordinary cache-hit catch-up is then anchored after those newer rows, so
  // it cannot fetch the older conversation below them, while the old length
  // check incorrectly declared the pane healthy. This is why clicking ↻ fixed
  // the pane immediately: forceRefresh uses an unanchored latest-window read.
  //
  // Re-use that same path automatically after bootstrap settles. The shared
  // visibility predicate is deliberately the contract mirrored by ChatView;
  // it also makes a same-length replacement (one invisible row -> one visible
  // message) clear the one-shot fence, which an `events.length` dependency could
  // not observe. `manualLatestWindow` clears any pending tail backfill, so this
  // does not double-fetch after the mount bootstrap timer.
  const blankSelfHealRef = useRef<string | null>(null);
  const hasGuaranteedVisibleTimelineContent = events.some((event) => (
    isGuaranteedVisibleTimelineEvent(event)
  ));
  const fireBlankPaneRecovery = useCallback((visible: boolean) => {
    const key = cacheKeyRef.current;
    if (!key) return;
    blankSelfHealRef.current = key;
    void reloadLocalTimelineRef.current();
    fireHttpBackfillRef.current(0, {
      phase: 'refresh',
      visible,
      force: true,
      mode: 'manualLatestWindow',
    });
  }, []);
  useEffect(() => {
    const key = cacheKey;
    if (!key || disableHistory) return;
    if (hasGuaranteedVisibleTimelineContent) {
      if (blankSelfHealRef.current === key) blankSelfHealRef.current = null;
      return;
    }
    if (loading || refreshing || httpRefreshing) return; // another recovery path is still running
    if (!shouldBootstrapVisibleHistoryRef.current) return;
    if (blankSelfHealRef.current === key) return;  // already self-healed this key
    fireBlankPaneRecovery(true);
  }, [
    cacheKey,
    hasGuaranteedVisibleTimelineContent,
    loading,
    refreshing,
    httpRefreshing,
    disableHistory,
    fireBlankPaneRecovery,
    shouldBootstrapVisibleHistory,
  ]);

  // Independent-authority self-heal: if the daemon/session list says the turn
  // is idle while this timeline still contains an unmatched tool.call, active
  // thinking, active turn, or trailing running session.state (e.g. final frames
  // were dropped on mobile background/disconnect), pull one authoritative newest
  // window automatically instead of leaving the elapsed timer running forever.
  // Coordinated at cacheKey scope so cooldown / in-flight backfills defer
  // cleanly rather than permanently dropping a subsequent stale idle round.
  const staleIdleSelfHealOwnerRef = useRef<symbol>(Symbol('stale-idle-self-heal-owner'));
  const staleIdleTriggerRef = useRef<() => void>(() => {});
  staleIdleTriggerRef.current = () => {
    void reloadLocalTimelineRef.current();
    fireHttpBackfillRef.current(0, {
      phase: 'refresh',
      visible: false,
      force: true,
      mode: 'manualLatestWindow',
    });
    const activeWs = wsRef.current;
    if (!serverId && activeWs?.connected && sessionId) {
      sendForwardHistoryRequest('refresh', { limit: MAX_FORWARD_PAGE_EVENTS }, true);
    }
  };
  const registerStaleIdleSelfHealSubscriber = useCallback((key: string): StaleIdleSelfHealEntry => {
    let entry = staleIdleSelfHealByCacheKey.get(key);
    if (!entry) {
      entry = {
        lastAt: null,
        lastDispatchedSignature: null,
        lastDispatchedProof: null,
        pendingSignature: null,
        timer: null,
        subscribers: new Map(),
      };
      staleIdleSelfHealByCacheKey.set(key, entry);
    }
    const scheduledGen = scopeGenerationRef.current;
    entry.subscribers.set(staleIdleSelfHealOwnerRef.current, {
      owner: staleIdleSelfHealOwnerRef.current,
      evaluate: () => {
        if (
          disableHistoryRef.current
          || cacheKeyRef.current !== key
          || scopeGenerationRef.current !== scheduledGen
          || authoritativeSessionStateRef.current !== 'idle'
          || (!isActiveSessionRef.current && !shouldBootstrapVisibleHistoryRef.current)
        ) {
          return null;
        }
        const currentEvents = eventsCache.get(key) ?? eventsRef.current;
        const lastEvent = currentEvents.length > 0 ? currentEvents[currentEvents.length - 1] : undefined;
        const idleAt = authoritativeIdleAtRef.current;
        if (idleAt != null && lastEvent && lastEvent.ts > idleAt) {
          return null;
        }
        const activity = reduceTimelineActivity(currentEvents);
        const activeThinkingTs = getActiveThinkingTs(currentEvents);
        const activeTurn = hasActiveTimelineTurn(currentEvents);
        const tailState = getTailSessionStateInfo(currentEvents).state;
        const hasStaleActiveTail =
          activity.openToolCount > 0
          || activeThinkingTs !== null
          || activeTurn
          || isWorkingSessionState(tailState);
        if (!hasStaleActiveTail) return null;
        const tailEventId = lastEvent?.eventId ?? 'empty';
        const baseSignature = `${key}:${tailEventId}:${activity.openToolCount}:${activeThinkingTs ?? 'none'}:${activeTurn ? '1' : '0'}:${tailState ?? 'none'}`;
        const proofLevel: StaleIdleProofLevel = idleAt != null ? 'proven' : 'weak';
        const signature = `${baseSignature}:${proofLevel}`;
        const gate = backgroundBackfillGate(key);
        return {
          signature,
          baseSignature,
          proofLevel,
          backgroundInFlight: gate.inFlight > 0,
          manualInFlight: httpBackfillInFlightRef.current.manualLatestWindow > 0,
          nextAllowedAt: gate.nextAllowedAt,
        };
      },
      trigger: () => staleIdleTriggerRef.current(),
    });
    return entry;
  }, [sessionId]);

  useEffect(() => {
    const key = cacheKey;
    if (!key || disableHistory || !sessionId) return;
    registerStaleIdleSelfHealSubscriber(key);
    return () => {
      unregisterStaleIdleSelfHealSubscriber(key, staleIdleSelfHealOwnerRef.current);
    };
  }, [cacheKey, disableHistory, registerStaleIdleSelfHealSubscriber, sessionId]);

  useEffect(() => {
    const key = cacheKey;
    if (!key || disableHistory || !sessionId) return;
    const entry = registerStaleIdleSelfHealSubscriber(key);
    const sub = entry.subscribers.get(staleIdleSelfHealOwnerRef.current);
    const cand = sub?.evaluate() ?? null;
    if (!cand) {
      if (!evaluateStaleIdleSelfHealSubscribers(entry)) {
        entry.pendingSignature = null;
        clearStaleIdleSelfHealEntryTimer(entry);
        entry.lastDispatchedSignature = null;
        entry.lastDispatchedProof = null;
      }
      return;
    }
    runOrScheduleStaleIdleSelfHeal(key);
  }, [authoritativeIdleAt, authoritativeSessionState, cacheKey, disableHistory, events, registerStaleIdleSelfHealSubscriber, sessionId, ws]);

  const lastActiveRefreshAtRef = useRef(0);

  // (`isActiveSessionRef` declared above so the fire-gate can read it.)
  //
  // The listener reads `isActiveSessionRef.current` at event time so it
  // stays correct across session-switches without re-attaching. Re-attaching
  // on every isActiveSession flip opened a race where an event dispatched
  // in the same microtask as the flip (e.g. a foreground resume that also
  // switches the active session via push-notification) landed between the
  // cleanup and re-add, was silently dropped, and the user stared at stale
  // chat content. See commits 1c178a4a/35d87485 for the regression that
  // f72193f6 fixed by pinning the listener deps to `[disableHistory, sessionId]`.

  // Force-refresh the active session when the app comes back to the
  // foreground or a push-notification is tapped. The listener stays
  // attached across session switches and reads `isActiveSessionRef.current`
  // at event time so only the currently-active hook fires the backfill —
  // satisfying "fast cache 这些一定只触发激活窗口的".
  useEffect(() => {
    if (disableHistory) return;
    const handler = (): void => {
      // A resume broadcast is process-wide. Only the focused timeline may do
      // recovery work; visible-but-inactive cards/windows stay warm through
      // cache + WS and catch up when they become active. Per-session cooldowns
      // cannot prevent an N-session herd because every session has a distinct
      // key and a long resume deliberately resets those cooldowns.
      if (!isActiveSessionRef.current) {
        backfillDebug('activation event: gated by !isActiveSession', { sessionId });
        return;
      }
      const now = Date.now();
      if (now - lastActiveRefreshAtRef.current < 250) {
        backfillDebug('activation event: rate-limited', { sessionId });
        return;
      }
      lastActiveRefreshAtRef.current = now;
      backfillDebug('activation event: firing backfill', { sessionId });
      // Re-read LOCAL history too when the on-screen timeline is short — not only
      // when it's empty. The HTTP backfill below is gated/cooled-down and can be a
      // no-op (serverId unresolved, daemon offline, 15s cooldown), so a window
      // that reopened with a truncated/half-restored timeline would otherwise stay
      // short and the user "loses" messages. A local IDB re-read is cheap and an
      // idempotent merge (never drops newer live events), so it safely restores
      // the user's own history on activation. See ACTIVE_LOCAL_RELOAD_MAX_EVENTS.
      if (eventsRef.current.length < ACTIVE_LOCAL_RELOAD_MAX_EVENTS) {
        void reloadLocalTimelineRef.current();
      }
      // SILENT (visible: false) — activation events fire on every focus /
      // visibility / pageshow / appStateChange tick. Even with the 15s
      // cooldown coalescing the burst, when a fetch DOES go through, the
      // visible:true variant flips `setHttpRefreshing(true→false)` and
      // every subscribed component re-renders. On a chat with hundreds
      // of timeline events the back-to-back state flips visibly stutter
      // the scroll. Recovery paths that genuinely need user-visible
      // feedback (mount bootstrap, WS reconnect, ack_timeout) keep
      // visible:true; activation is the high-frequency path that must
      // stay imperceptible.
      //
      // `cooldownMs: 15s` so a session that's been refreshed in the last
      // 15s does NOT refire on every focus/visibility/appStateChange tick.
      // App-resume's resetCooldowns:true path explicitly clears the map
      // so a real foreground from background still bypasses this.
      // `manualLatestWindow` (no lower bound), NOT the cheap tail catch-up.
      // Activation follows a window in which live events were provably dropped:
      // the server relays timeline events ONLY to currently-subscribed viewers
      // (bridge.ts sendJsonToSessionSubscribers — no subscriber means silent
      // discard, no queue, no replay), and a backgrounded app has no
      // subscription at all. A push notification arriving is itself proof the
      // app was backgrounded. A tail-anchored backfill asks for
      // `(localNewest - 1ms, …]`, so the moment ANY newer event lands (and
      // `agent.status`/`usage.update` are cursor-eligible and fire every second
      // during a turn) the dropped events sit below the cursor and become
      // permanently unreachable — the user is left with only the ↻ button. This
      // is the same reasoning the seed/IDB paths above already use.
      fireHttpBackfillRef.current(0, { phase: 'refresh', cooldownMs: ACTIVE_REFRESH_COOLDOWN_MS, mode: 'manualLatestWindow' });
    };
    window.addEventListener(ACTIVE_TIMELINE_REFRESH_EVENT, handler);
    return () => window.removeEventListener(ACTIVE_TIMELINE_REFRESH_EVENT, handler);
  }, [disableHistory, sessionId]);

  // Whenever this hook becomes the active session (false → true transition),
  // fire an immediate backfill — satisfies "激活哪个触发哪个". The mount
  // path already handles first-render bootstrap, so we explicitly skip
  // mount and only react to subsequent flips. Using a ref makes the
  // transition detection idempotent across re-renders that don't change
  // `isActiveSession`.
  const prevBootstrapVisibleRef = useRef(shouldBootstrapVisibleHistory);
  useEffect(() => {
    if (disableHistory) return;
    const prev = prevBootstrapVisibleRef.current;
    prevBootstrapVisibleRef.current = shouldBootstrapVisibleHistory;
    if (!prev && shouldBootstrapVisibleHistory) {
      backfillDebug('shouldBootstrapVisibleHistory false→true: firing backfill', { sessionId });
      pendingNewestWindowCheckRef.current = true;
      // Tapping a chat that was not on screen: its latest messages first (tiny text-only tail), before the
      // window request below is even sent.
      sendStaleWindowPeekRef.current(
        eventsRef.current.length > 0 && !eventsRef.current.some(isTimelineTextHistoryEvent),
      );
      // Short on-screen timeline → also re-read local history (idempotent merge).
      // Same rationale as the activation-event handler above
      // (ACTIVE_LOCAL_RELOAD_MAX_EVENTS): recover a truncated reopen without
      // waiting on the gated/cooled-down HTTP backfill.
      if (eventsRef.current.length < ACTIVE_LOCAL_RELOAD_MAX_EVENTS) {
        void reloadLocalTimelineRef.current();
      }
      if (eventsRef.current.length === 0) {
        // A rarely-opened sub-session can activate with no local/daemon events
        // rendered yet. The manual ↻ path is known to recover this state, so use
        // that same latest-window, force-through recovery instead of the normal
        // silent tail refresh that may be suppressed by the activation cooldown.
        fireBlankPaneRecovery(true);
        return;
      }
      // SILENT (visible: false). Same reasoning as the activation-event
      // handler above — the false→true transition fires whenever the user
      // taps a session card; coupling that with a refreshing-state flip
      // re-renders the chat list and stutters the scroll. The 15s
      // cooldown handles dedup against the activation-event tick that
      // usually arrives in the same commit.
      fireHttpBackfillRef.current(0, { phase: 'refresh', cooldownMs: ACTIVE_REFRESH_COOLDOWN_MS });
    }
  }, [shouldBootstrapVisibleHistory, disableHistory, sessionId]);

  // ── Foreground staleness watchdog ───────────────────────────────────────
  // A session the user is actively looking at can silently miss a live
  // `timeline.event`: the WS delivered nothing, threw no error, never
  // reconnected, and no focus/visibility tick fired — so none of the existing
  // catch-up triggers run and the chat just sits there stale. This is the core
  // "弱网前台停留不自动同步" complaint. Periodically, while foreground and
  // active, check whether the stream has gone quiet beyond
  // WATCHDOG_STALE_MS (no content event AND no HTTP response) and, if so, fire
  // ONE silent catch-up. Any non-null HTTP response advances the staleness
  // baseline via `lastHttpBackfillResponseAt` (NOT a verified-contiguous signal),
  // so a genuinely idle/responding session self-throttles instead of probing
  // every tick; per-cacheKey backoff bounds the retry rate while the link is down.
  useEffect(() => {
    if (disableHistory || typeof window === 'undefined') return;
    const tick = (): void => {
      if (typeof document !== 'undefined' && document.visibilityState !== 'visible') return;
      if (!isActiveSessionRef.current && !shouldBootstrapVisibleHistoryRef.current) return;
      if (!serverId || !sessionId) return;
      // HTTP backfill is independent of the socket, but if the WS is down the
      // reconnect path already owns recovery; the watchdog targets the
      // "connected but silently stalled" case.
      if (!ws?.connected) return;
      const key = cacheKeyRef.current;
      if (!key) return;
      const okAt = lastHttpBackfillResponseAt.get(key) ?? 0;
      const lastSignal = Math.max(lastTimelineEventAtRef.current, okAt);
      const now = Date.now();
      if (lastSignal > 0 && now - lastSignal < WATCHDOG_STALE_MS) {
        // Fresh again → drop any backoff so the next stale episode probes promptly.
        watchdogStateByCacheKey.delete(key);
        return;
      }
      // Stale. The per-cacheKey gate (a) dedups multiple mounts of the same
      // session so only ONE probe fires per window (round-4 R1/A3), and (b) backs
      // the retry off exponentially while the link stays down so we don't probe
      // every WATCHDOG_INTERVAL_MS (round-4 N4/A4).
      const prev = watchdogStateByCacheKey.get(key);
      if (prev && now < prev.nextAllowedAt) return;
      const streak = prev ? prev.streak : 0;
      const spacing = Math.min(WATCHDOG_BACKOFF_BASE_MS * 2 ** streak, WATCHDOG_BACKOFF_MAX_MS)
        + Math.random() * WATCHDOG_JITTER_MS;
      watchdogStateByCacheKey.set(key, { nextAllowedAt: now + spacing, streak: Math.min(streak + 1, 2) });
      backfillDebug('watchdog: stale → silent catch-up', { sessionId, lastSignal, streak });
      // Silent (visible:false), cooldownMs:0 so the activation/mount cooldown
      // can't suppress this recovery. A silent fire's scenario timeout is ~6s and
      // the gate above keeps the next probe ≥30s away, so each probe's retry
      // chain (~21s) finishes well before another is allowed (no overlap).
      fireHttpBackfillRef.current(0, { phase: 'refresh', cooldownMs: 0 });
    };
    const id = window.setInterval(tick, WATCHDOG_INTERVAL_MS);
    return () => window.clearInterval(id);
  }, [disableHistory, serverId, sessionId, ws]);

  // Keep every mounted presentation subscribed. Hidden/minimized cards receive
  // summary frames (including final assistant text), while any active/on-screen
  // view is always full. Browser visibility never downgrades an active view.
  useEffect(() => {
    if (!ws || !sessionId || disableHistory) return;
    const key = cacheKeyRef.current;
    const verified = key ? verifiedCursorByCacheKey.get(key) : undefined;
    const snapshot = key ? getTimelineStore(key).getSnapshot() : undefined;
    const hasUnverifiedLive = !!(key && unverifiedLiveEventIdsByCacheKey.get(key)?.size);
    const cursor = verified && verified.epoch > 0
      ? { epoch: verified.epoch, afterSeq: verified.seq }
      : !hasUnverifiedLive && snapshot && snapshot.epoch > 0
        ? { epoch: snapshot.epoch, afterSeq: snapshot.seq }
        : undefined;
    const owner = timelineSubscriptionOwnerRef.current;
    const previousMode = previousSubscriptionModeRef.current;
    previousSubscriptionModeRef.current = subscriptionMode;
    if (typeof ws.subscribeTimelineSession === 'function') {
      ws.subscribeTimelineSession(sessionId, owner, subscriptionMode, cursor);
    }
    if (cursor && ws.connected && previousMode !== null && previousMode !== subscriptionMode) {
      sendNewerHistoryPage('refresh', {
        epoch: cursor.epoch, afterSeq: cursor.afterSeq, direction: TIMELINE_CURSOR_DIRECTIONS.NEWER,
      });
    }
    return () => {
      if (typeof ws.unsubscribeTimelineSession === 'function') ws.unsubscribeTimelineSession(sessionId, owner);
    };
  }, [disableHistory, sendNewerHistoryPage, sessionId, subscriptionMode, ws]);

  // Listen for WS messages
  useEffect(() => {
    if (disableHistory || !ws || !sessionId) return;
    const boundWs = ws;
    const boundSessionId = sessionId;
    const boundServerId = serverId;
    const boundRelayOrigin = externalRelayOrigin;
    const boundCacheKey = cacheKey;
    let subscriptionActive = true;
    // Guard against stale callbacks delivered synchronously during commit /
    // useLayoutEffect before the previous passive effect cleanup unsubscribes.
    const isSubscriptionCurrent = () =>
      subscriptionActive
      && activeWsRef.current === boundWs
      && usageSessionIdRef.current === boundSessionId
      && usageServerIdRef.current === boundServerId
      && usageRelayOriginRef.current === boundRelayOrigin
      && cacheKeyRef.current === boundCacheKey;

    const handler = (msg: ServerMessage) => {
      if (!isSubscriptionCurrent()) return;
      if (isTransportQueueEvent(msg)) {
        applyTransportQueueEvidence(msg);
        return;
      }
      // Server may coalesce summary/full frames under pressure. Recover the
      // missing ordered range from strictly before `fromSeq` (since `afterSeq`
      // is exclusive and `[fromSeq, toSeq]` were dropped).
      if (msg.type === TIMELINE_MESSAGES.SEQ_GAP) {
        if (msg.sessionId !== sessionId || !msg.backfill) return;
        const gapKey = cacheKeyRef.current;
        const cur = gapKey ? verifiedCursorByCacheKey.get(gapKey) : undefined;
        const fromAnchor = typeof msg.fromSeq === 'number' && Number.isFinite(msg.fromSeq) && msg.fromSeq > 0
          ? Math.max(0, Math.trunc(msg.fromSeq) - 1)
          : undefined;
        const sameEpochVerified = cur && cur.epoch === msg.epoch && cur.seq >= 0 ? cur.seq : undefined;
        const afterSeq = fromAnchor !== undefined && sameEpochVerified !== undefined
          ? Math.min(sameEpochVerified, fromAnchor)
          : (fromAnchor ?? sameEpochVerified ?? 0);
        sendNewerHistoryPage('refresh', {
          epoch: msg.epoch, afterSeq, direction: TIMELINE_CURSOR_DIRECTIONS.NEWER,
        }, true);
        return;
      }

      // ── Real-time event ──
      if (msg.type === TIMELINE_MESSAGES.EVENT) {
        const event = msg.event;
        if (event.sessionId !== sessionId) return;
        if (cacheKeyRef.current && shouldDropIncomingTimelineEvent(cacheKeyRef.current, event)) return;
        if (!externalRelayOrigin && !isIncognito && sessionId && cacheKeyRef.current === sessionId && typeof event.eventId === 'string') {
          hookOwnedBareEventIdsRef.current.add(event.eventId);
        }
        // Watchdog liveness = CONTENT freshness, not pipe-alive. `session.state`
        // heartbeats from a running agent must NOT reset liveness, or a dropped
        // `assistant.text`/`tool.*` event stays invisible to the watchdog while
        // state pings keep the window "fresh" (round-4 audit S1 / 新框定#1). A
        // content-quiet session probing every stale-window is benign (returns
        // empty + backs off). The true fix for ordered-gap detection ("missed
        // A/B, then received C") is the Layer B verified cursor.
        if (event.type !== 'session.state') {
          lastTimelineEventAtRef.current = Date.now();
        }
        const structuredQueueEvent = queueEventFromTimelineEvent(event);
        if (structuredQueueEvent) applyTransportQueueEvidence(structuredQueueEvent);
        if (!structuredQueueEvent && event.type === 'session.state' && event.payload?.state === 'queued') {
          reconcileQueuedOptimisticMessages(event.payload.pendingMessageEntries, event.payload.pendingMessages, event.payload);
        }
        settleOptimisticByCommandAckEvent(event);

        // Echo dedup: hide assistant.text that echoes a recent user message (e.g. prompt repeat).
        // Read current events via ref (avoid unnecessary setEvents call that returns prev unchanged).
        if (event.type === 'assistant.text' && event.payload.text) {
          const normalized = normalizeForEcho(String(event.payload.text));
          const prev = eventsRef.current;
          const recentUserMsg = prev.find(
            (e) =>
              e.type === 'user.message' &&
              e.ts > event.ts - ECHO_WINDOW_MS &&
              normalizeForEcho(String(e.payload.text ?? '')) === normalized,
          );
          if (recentUserMsg) event.hidden = true;
        }

        // user.message: remove matching optimistic (pending) event, then dedup
        // against already-confirmed events (JSONL watcher re-emits same text ~2s later).
        let userMessageAlreadyMerged = false;
        if (event.type === 'user.message' && (event.payload.text || getTimelineSendId(event.payload))) {
          const text = String(event.payload.text ?? '').trim();
          const normalizedText = normalizeForEcho(text);
          const allowDuplicate = event.payload.allowDuplicate === true;
          // Transport path already attaches the originating commandId as
          // `clientMessageId` in the payload; prefer that for reconciliation
          // since text-based matching loses when the agent echoes a normalized
          // or retried version of the prompt.
          const echoCommandId = getTimelineSendId(event.payload);
          let skipAppend = false;
          setEvents((prev) => {
            const base = getSharedTimelineBase(cacheKeyRef.current, prev, MAX_MEMORY_EVENTS);
            // 1) Prefer commandId-based reconciliation: remove the optimistic
            //    bubble that matches this echo's commandId regardless of state.
            //    The optimistic bubble's timestamp is when the user ENQUEUED the
            //    message, while the authoritative event's timestamp is when the
            //    daemon actually DRAINED it. Re-sort the real event into its
            //    authoritative timeline position instead of replacing the old
            //    slot. Otherwise a queued restart can appear before the pull
            //    result it waited behind, and a drained message can appear before
            //    the cancellation that released it.
            if (echoCommandId) {
              const optimisticId = optimisticIdsByCommandRef.current.get(echoCommandId);
              if (optimisticId) {
                const idx = base.findIndex((e) => e.eventId === optimisticId);
                optimisticIdsByCommandRef.current.delete(echoCommandId);
                clearOptimisticTimer(echoCommandId);
                clearAutoRetryState(echoCommandId);
                rememberSettledCommandId(echoCommandId);
                if (idx >= 0) {
                  const withoutOptimistic = base.filter((_, index) => index !== idx);
                  const updated = mergeTimelineEventsForWindow(
                    withoutOptimistic,
                    [event],
                    retainedTimelineMergeLimit(withoutOptimistic),
                  );
                  if (cacheKeyRef.current) setCachedEvents(cacheKeyRef.current, updated);
                  userMessageAlreadyMerged = true;
                  return updated;
                }
              }
              clearAutoRetryState(echoCommandId);
              rememberSettledCommandId(echoCommandId, { onlyIfTracked: true });
            }
            // 2) Fallback to text-based cleanup for legacy emit paths (tmux
            //    JSONL scrapers, etc.) that don't propagate commandId.
            const echoScope = currentOutboxScope(sessionId ?? '');
            const optimisticTextIdx = base.findIndex(
              (e) =>
                e.type === 'user.message'
                && normalizedText.length > 0
                && (e.payload.pending || e.payload.failed || isLocalOptimisticUserMessage(e))
                && doesOriginScopeMatch(readOptimisticOriginScope(e.payload), echoScope, wsRef.current)
                && (!echoCommandId || !getUserMessageCommandId(e))
                && normalizeForEcho(String(e.payload.text ?? '')) === normalizedText,
            );
            if (optimisticTextIdx >= 0) {
              const removed = base[optimisticTextIdx]!;
              const removedCommandId = typeof removed.payload.commandId === 'string'
                ? removed.payload.commandId
                : '';
              if (removedCommandId) {
                optimisticIdsByCommandRef.current.delete(removedCommandId);
                clearOptimisticTimer(removedCommandId);
                clearAutoRetryState(removedCommandId);
                rememberSettledCommandId(removedCommandId);
              }
              const withoutOptimistic = base.filter((_, index) => index !== optimisticTextIdx);
              const updated = mergeTimelineEventsForWindow(
                withoutOptimistic,
                [event],
                retainedTimelineMergeLimit(withoutOptimistic),
              );
              if (cacheKeyRef.current) setCachedEvents(cacheKeyRef.current, updated);
              userMessageAlreadyMerged = true;
              return updated;
            }
            const withoutPending = base.filter(
              (e) => {
                if (e.type !== 'user.message' || (!e.payload.pending && !e.payload.failed && !isLocalOptimisticUserMessage(e))) return true;
                if (!doesOriginScopeMatch(readOptimisticOriginScope(e.payload), echoScope, wsRef.current)) return true;
                const candidateCommandId = typeof e.payload.commandId === 'string'
                  ? e.payload.commandId
                  : '';
                return candidateCommandId !== echoCommandId;
              },
            );
            if (withoutPending.length < base.length) {
              if (cacheKeyRef.current) setCachedEvents(cacheKeyRef.current, withoutPending);
              return withoutPending;
            }
            // No pending event — check for confirmed dedup (JSONL re-emit)
            const incomingAskToolUseId = typeof event.payload.askToolUseId === 'string'
              ? event.payload.askToolUseId.trim()
              : '';
            const incomingAskAnswerCommandId = typeof event.payload.askAnswerCommandId === 'string'
              ? event.payload.askAnswerCommandId.trim()
              : '';
            const dupIdx = (text.length > 0 && !echoCommandId && !allowDuplicate)
              ? base.findIndex(
                  (e) =>
                    e.type === 'user.message' &&
                    e.payload.allowDuplicate !== true &&
                    !isLocalOptimisticUserMessage(e) &&
                    !e.payload.pending &&
                    !e.payload.failed &&
                    Math.abs(e.ts - event.ts) < USER_MSG_DEDUP_WINDOW_MS &&
                    String(e.payload.text ?? '').trim() === text &&
                    (!incomingAskToolUseId || !e.payload.askToolUseId || String(e.payload.askToolUseId).trim() === incomingAskToolUseId),
                )
              : -1;
            if (dupIdx >= 0) {
              skipAppend = true;
              const matched = base[dupIdx]!;
              const missingAskToolId = Boolean(incomingAskToolUseId && !matched.payload.askToolUseId);
              const missingAskCmdId = Boolean(incomingAskAnswerCommandId && !matched.payload.askAnswerCommandId);
              if (missingAskToolId || missingAskCmdId) {
                const enriched: TimelineEvent = {
                  ...matched,
                  payload: {
                    ...matched.payload,
                    ...(missingAskToolId ? { askToolUseId: incomingAskToolUseId } : {}),
                    ...(missingAskCmdId ? { askAnswerCommandId: incomingAskAnswerCommandId } : {}),
                  },
                };
                const updated = base.map((item, idx) => (idx === dupIdx ? enriched : item));
                if (cacheKeyRef.current) setCachedEvents(cacheKeyRef.current, updated);
                idbPutEvents([enriched]);
                return updated;
              }
            }
            return base;
          });
          if (skipAppend) return;
        }

        settleOptimisticByTimelineProgress(event);


        // Advance epoch/seq cursors ONLY when the live event contiguously extends
        // the verified history cursor in the same epoch. Cross-epoch or seq-gapped
        // live arrivals must NOT poison forward-history catch-up or replay cursors;
        // ts-sort still renders the live event immediately while catch-up fills the gap.
        const activeKey = cacheKeyRef.current;
        const contiguousLive = activeKey
          ? advanceVerifiedCursorFromLiveEvent(activeKey, event)
          : false;
        if (contiguousLive) {
          if (epochRef.current !== event.epoch) {
            epochRef.current = event.epoch;
            seqRef.current = event.seq;
          } else {
            seqRef.current = Math.max(seqRef.current, event.seq);
          }
        } else if (activeKey) {
          scheduleLiveGapCatchup(event);
        }
        if (!userMessageAlreadyMerged) {
          appendRealtimeEvent(event);
        } else {
          idbPutEvents([event]);
        }
        if (event.type === 'session.state') {
          clearTerminalTailIdleReconcile();
        } else if (isTerminalTailIdleReconcileCandidate(event)) {
          scheduleTerminalTailIdleReconcile(event);
        }
      }

      // ── History response (full load from daemon file store) ──
      if (msg.type === TRANSPORT_MSG.CHAT_HISTORY) {
        if (msg.sessionId !== sessionId) return;
        if (eventsRef.current.length > 0) return;
        const provisionalEvents = filterAcceptedTimelineEvents(
          cacheKeyRef.current,
          msg.events
            .map((event, index) => convertTransportHistoryRecordToTimelineEvent(sessionId, event, index))
            .filter((event): event is TimelineEvent => event != null),
        );
        if (provisionalEvents.length === 0) return;
        updateHistoryStep('daemon', 'done', 'bootstrap');
        mergeHistoryEventsYielding(provisionalEvents.slice(-MAX_FORWARD_PAGE_EVENTS));
        setLoading(false);
        return;
      }

      // ── History response (full load from daemon file store) ──
      if (msg.type === TIMELINE_MESSAGES.HISTORY || msg.type === TIMELINE_MESSAGES.PAGE) {
        if (msg.sessionName !== sessionId) return;
        const acceptedEvents = filterAcceptedTimelineEvents(cacheKeyRef.current, msg.events);
        const responseState = getTimelineResponseState(msg);
        const shouldPreserveOlderAvailability = responseState === 'error'
          || responseState === 'deferred'
          || responseState === 'canceled';

        // Ignore late older-pagination responses invalidated by RAM compaction across
        // ALL mounted presentations sharing this cacheKey (do NOT delete on first read),
        // persisting arrived rows to IDB without leaving a RAM hole or falling through to forward sync.
        if (isCompactedOlderRequestStale(cacheKeyRef.current, msg.requestId)) {
          if (acceptedEvents.length > 0) idbPutEvents(acceptedEvents);
          return;
        }

        // Handle backward pagination response
        if (msg.requestId && msg.requestId === olderRequestIdRef.current) {
          const responseCacheKey = cacheKeyRef.current;
          const requestCursorTs = olderRequestCursorTsRef.current;
          const responseHasMore = msg.hasMore;
          updateHistoryStep('older', 'done', 'older');
          resetOlderState();
          recordTimelineResponse(msg, 'older');
          const olderCursor = getOlderTimelineCursor(msg);
          if (hasStructuredOlderPage(msg) && olderCursor) olderCursorRef.current = olderCursor;
          if (acceptedEvents.length > 0) {
            const markOlderRangeComplete = !shouldPreserveOlderAvailability && responseCacheKey
              ? () => {
                if (cacheKeyRef.current !== responseCacheKey) return;
                let minTs = Number.POSITIVE_INFINITY;
                let maxTs = Number.NEGATIVE_INFINITY;
                for (const ev of acceptedEvents) {
                  if (typeof ev.ts === 'number' && Number.isFinite(ev.ts)) {
                    if (ev.ts < minTs) minTs = ev.ts;
                    if (ev.ts > maxTs) maxTs = ev.ts;
                  }
                }
                if (!Number.isFinite(minTs) || !Number.isFinite(maxTs)) return;
                const exhaustedOlder = responseHasMore === false;
                const startTs = exhaustedOlder ? 0 : minTs;
                const endTs = requestCursorTs !== null && requestCursorTs >= maxTs ? requestCursorTs : maxTs;
                recordLoadedContiguousRange(responseCacheKey, { startTs, endTs }, exhaustedOlder);
              }
              : undefined;
            mergeHistoryEventsYielding(
              acceptedEvents,
              getMaxHistoryEvents(),
              markOlderRangeComplete ? { onComplete: markOlderRangeComplete } : undefined,
            );
          }
          if (shouldPreserveOlderAvailability) {
            return;
          }
          if (hasStructuredOlderPage(msg)) {
            setHasOlderHistory(true);
          } else if (msg.hasMore === false) {
            olderCursorRef.current = null;
            setHasOlderHistory(false);
          }
          return;
        }

        // Stale-window peek: the newest few messages, merged as a preview of the tail and nothing else
        // (never a window, so it neither decides the hole nor ends the bootstrap).
        if (msg.type === TIMELINE_MESSAGES.HISTORY && msg.requestId && msg.requestId === peekRequestIdRef.current) {
          peekRequestIdRef.current = null;
          updateHistoryStep('textTail', 'done', 'bootstrap');
          if (acceptedEvents.length > 0 && responseState !== 'error') mergeHistoryEventsYielding(acceptedEvents);
          if (msg.hasMore === false && cacheKeyRef.current) {
            const prev = lastTextFloorSyncRef.current;
            lastTextFloorSyncRef.current = {
              key: cacheKeyRef.current,
              at: prev?.key === cacheKeyRef.current ? prev.at : Date.now(),
              windowMaxTs: Math.max(
                prev?.key === cacheKeyRef.current ? prev.windowMaxTs : 0,
                maxTimelineContentTs(eventsRef.current, acceptedEvents) ?? 0,
              ),
              textCount: countUniqueTimelineTextEvents(eventsRef.current, acceptedEvents),
              exhausted: true,
            };
          }
          return;
        }

        // Accept any same-session history batch for forward sync. Mobile
        // reconnect/background churn can legitimately create overlapping history
        // requests; dropping the earlier response can leave the UI stuck on old
        // cache if the newest request never completes. Since history merges by
        // eventId and ts, older batches cannot delete newer events.
        const isCurrentForwardHistoryResponse = !msg.requestId || msg.requestId === historyRequestIdRef.current;
        const forwardOlderCursor = getOlderTimelineCursor(msg);
        if (isCurrentForwardHistoryResponse) {
          clearForwardHistoryTimeout();
          reconnectRefreshInFlightRef.current = false;
          // Cancel an in-flight text peek ONLY if this incoming window itself already
          // proves the text floor (>= 24 text messages in `acceptedEvents`) or no
          // older history remains; never let stale cached text in `eventsRef.current`
          // cancel an in-flight peek when an older daemon returns 200 tool events.
          const incomingTextCount = countUniqueTimelineTextEvents(acceptedEvents);
          const keepInFlightPeek = msg.hasMore === true && incomingTextCount < TIMELINE_HISTORY_MIN_TEXT_FLOOR;
          if (peekRequestIdRef.current && !keepInFlightPeek) {
            peekRequestIdRef.current = null;
            updateHistoryStep('textTail', 'done', 'bootstrap');
          }
          // This newest-window page is the evidence for whether a hole sits between the cache and it.
          if (msg.requestId && msg.type === TIMELINE_MESSAGES.HISTORY && responseState !== 'error' && acceptedEvents.length > 0) {
            noteOpenWindowTail(acceptedEvents, msg.hasMore === true, forwardOlderCursor?.beforeTs);
          }
        }
        if (!olderRequestIdRef.current || msg.requestId !== olderRequestIdRef.current) {
          if (!historyRequestIdRef.current || msg.requestId === historyRequestIdRef.current) {
            historyRequestIdRef.current = null;
          }
        }
        updateHistoryStep('daemon', 'done', loading ? 'bootstrap' : 'refresh');
        recordTimelineResponse(msg, loading ? 'bootstrap' : 'refresh');
        // Route through the single completeness gate instead of an
        // unconditional write: a low-completeness forward (empty / <5 events)
        // must NOT re-lock path-2 and clobber an intentionally-unlocked
        // low-completeness IDB restore (the bug that made S2 a no-op for active
        // sessions). Idempotent + never-unlock: a complete restore stays locked.
        markHistoryLoadedIfComplete(acceptedEvents);
        if (hasStructuredOlderPage(msg) && forwardOlderCursor) {
          olderCursorRef.current = forwardOlderCursor;
          setHasOlderHistory(true);
        }

        const isValidForwardWindow = responseState !== 'error'
          && responseState !== 'deferred'
          && responseState !== 'canceled'
          && !msg.cursorReset;
        const historyCacheEpoch = timelineCacheEpoch;
        const historyScopeGen = scopeGenerationRef.current;
        const historyKey = cacheKeyRef.current;
        let historyCursorGen = protocolCursorGenRef.current;
        if (msg.events.length === 0 || acceptedEvents.length > 0) {
          if (isValidForwardWindow && msg.epoch !== epochRef.current) {
            epochRef.current = msg.epoch;
            seqRef.current = 0;
            historyCursorGen = ++protocolCursorGenRef.current;
          } else if (isValidForwardWindow || msg.cursorReset) {
            if (isValidForwardWindow) {
              epochRef.current = msg.epoch;
            }
            historyCursorGen = ++protocolCursorGenRef.current;
          }
        }

        if (acceptedEvents.length > 0) {
          historyRetryRef.current = 0; // reset on success
          const maxSeq = isValidForwardWindow && msg.epoch > 0
            ? acceptedEvents.reduce((max, e) => (
              e.epoch === msg.epoch && Number.isFinite(e.seq) ? Math.max(max, e.seq) : max
            ), 0)
            : acceptedEvents.reduce((max, e) => (Number.isFinite(e.seq) ? Math.max(max, e.seq) : max), 0);
          const commitHistoryVerifiedCursor = () => {
            if (
              timelineCacheEpoch !== historyCacheEpoch
              || scopeGenerationRef.current !== historyScopeGen
              || cacheKeyRef.current !== historyKey
              || protocolCursorGenRef.current !== historyCursorGen
              || (isValidForwardWindow && msg.epoch > 0 && epochRef.current !== msg.epoch)
            ) return;
            seqRef.current = Math.max(seqRef.current, maxSeq);
            if (historyKey && isValidForwardWindow && msg.epoch > 0) {
              const maxTs = getTimelineHistoryMaxTs(acceptedEvents);
              setVerifiedCursor(historyKey, { epoch: msg.epoch, seq: maxSeq, maxTs }, { allowEpochChange: true });
              clearUnverifiedLiveEventsUpTo(historyKey, maxTs, new Set(acceptedEvents.map((e) => e.eventId)));
            }
          };
          const current = getSharedTimelineBase(cacheKeyRef.current, eventsRef.current, MAX_MEMORY_EVENTS);
          const withoutProvisionalTransportHistory = current.filter((event) => !isProvisionalTransportHistoryEvent(event));
          const hadProvisionalTransportHistory = withoutProvisionalTransportHistory.length !== current.length;
          if (hadProvisionalTransportHistory) {
            const next = withoutProvisionalTransportHistory.length === 0
              ? acceptedEvents
              : mergeTimelineEventsForWindow(
                withoutProvisionalTransportHistory,
                acceptedEvents,
                retainedTimelineMergeLimit(withoutProvisionalTransportHistory),
              );
            replaceEvents(next);
            idbPutEvents(acceptedEvents);
            commitHistoryVerifiedCursor();
          } else {
            // While a hole is open the window keeps the tail AND the cache it will be stitched to.
            mergeHistoryEventsYielding(
              acceptedEvents,
              getTimelineGap(cacheKeyRef.current) ? getMaxHistoryEvents() : undefined,
              { onComplete: commitHistoryVerifiedCursor },
            );
          }
          if (msg.type === TIMELINE_MESSAGES.HISTORY && responseState !== 'error') {
            maybeRequestTextFloorSyncRef.current(msg.hasMore === true, acceptedEvents);
          }
        } else {
          if (cacheKeyRef.current && isValidForwardWindow && msg.epoch > 0 && msg.events.length === 0) {
            const emptyHistoryKey = cacheKeyRef.current!;
            const existingVerified = verifiedCursorByCacheKey.get(emptyHistoryKey);
            if (!existingVerified || existingVerified.epoch !== msg.epoch) {
              verifiedCursorByCacheKey.set(emptyHistoryKey, { epoch: msg.epoch, seq: 0 });
              clearUnverifiedLiveEventsUpTo(emptyHistoryKey);
            }
          }
          if (msg.events.length === 0 && historyRetryRef.current < 2 && ws?.connected && (isActiveSessionRef.current || shouldBootstrapVisibleHistoryRef.current) && shouldRetryTimelineHistoryResponse(msg, eventsRef.current.length > 0)) {
            // Legacy empty response with no cached events — retry once after a
            // short delay. Explicit protocol outcomes (empty success, deferred,
            // queue-full, timeout, unavailable, malformed, internal, etc.) are
            // terminal unless the daemon marks the response recoverable.
            // Gate by isActiveSession so non-focused SubSessionCards don't keep
            // retrying forever when their backing session has no events yet.
            historyRetryRef.current++;
            const retryKey = cacheKeyRef.current;
            const retryCacheEpoch = timelineCacheEpoch;
            const retryScopeGen = scopeGenerationRef.current;
            setTimeout(() => {
              // Re-check the flag and scope fences at fire time — the user may have
              // switched sessions/servers/accounts in the 1-2s delay window.
              if (
                cacheKeyRef.current !== retryKey
                || timelineCacheEpoch !== retryCacheEpoch
                || scopeGenerationRef.current !== retryScopeGen
              ) {
                return;
              }
              if (!isActiveSessionRef.current && !shouldBootstrapVisibleHistoryRef.current) return;
              if (ws?.connected && sessionId) sendForwardHistoryRequest('bootstrap', buildForwardHistoryArgs(MAX_MEMORY_EVENTS));
            }, 1000 * historyRetryRef.current);
          }
        }
        // Newer gap/reveal pages are bounded. Continue only when the server
        // explicitly returns a newer cursor; an older cursor from an initial
        // tail is retained for user-driven scroll and must not be auto-fetched.
        if (
          msg.hasMore === true
          && msg.nextCursor?.direction === TIMELINE_CURSOR_DIRECTIONS.NEWER
          && ws?.connected
          && sessionId
        ) {
          sendNewerHistoryPage(loading ? 'bootstrap' : 'refresh', msg.nextCursor);
        }
        setLoading(false);
        setRefreshing(false);
      }

      // ── Replay response (gap-fill after reconnect) ──
      if (msg.type === TIMELINE_MESSAGES.REPLAY) {
        if (msg.sessionName !== sessionId) return;
        if (msg.requestId && msg.requestId !== replayRequestIdRef.current) return;
        replayRequestIdRef.current = null;
        updateHistoryStep('daemon', 'done', 'refresh');
        recordTimelineResponse(msg, 'refresh');
        const { events: replayEvents, truncated, epoch } = msg;
        const acceptedReplayEvents = filterAcceptedTimelineEvents(cacheKeyRef.current, replayEvents);

        const replayCacheEpoch = timelineCacheEpoch;
        const replayScopeGen = scopeGenerationRef.current;
        const replayKey = cacheKeyRef.current;
        let replayCursorGen = protocolCursorGenRef.current;
        // Update epoch — don't clear events, ts-sort handles cross-epoch order
        if (replayEvents.length === 0 || acceptedReplayEvents.length > 0) {
          if (epoch !== epochRef.current) {
            epochRef.current = epoch;
            seqRef.current = 0;
          }
          replayCursorGen = ++protocolCursorGenRef.current;
        }

        if (truncated === true && ws) {
          ws.sendSnapshotRequest(sessionId);
        }

        if (acceptedReplayEvents.length > 0) {
          const maxSeq = acceptedReplayEvents.reduce((max, e) => Math.max(max, e.seq), 0);
          const commitReplayVerifiedCursor = () => {
            if (
              timelineCacheEpoch !== replayCacheEpoch
              || scopeGenerationRef.current !== replayScopeGen
              || cacheKeyRef.current !== replayKey
              || protocolCursorGenRef.current !== replayCursorGen
              || (epoch > 0 && epochRef.current !== epoch)
            ) return;
            seqRef.current = Math.max(seqRef.current, maxSeq);
            if (replayKey && truncated !== true && epoch > 0) {
              const maxTs = getTimelineHistoryMaxTs(acceptedReplayEvents);
              setVerifiedCursor(replayKey, { epoch, seq: maxSeq, maxTs }, { allowEpochChange: true });
              clearUnverifiedLiveEventsUpTo(replayKey, maxTs, new Set(acceptedReplayEvents.map((e) => e.eventId)));
            }
          };
          mergeHistoryEventsYielding(acceptedReplayEvents, MAX_MEMORY_EVENTS, { onComplete: commitReplayVerifiedCursor });
        }
        setRefreshing(false);
      }

      if (msg.type === TIMELINE_MESSAGES.DETAIL) {
        if (msg.sessionName && msg.sessionName !== sessionId) return;
        if (msg.status === TIMELINE_RESPONSE_STATUS.OK) {
          let hydrated: TimelineEvent | null = null;
          setEvents((prev) => {
            const base = getSharedTimelineBase(cacheKeyRef.current, prev, MAX_MEMORY_EVENTS);
            const next = hydrateTimelineDetailEvent(base, msg);
            if (next === base) return base;
            hydrated = next.find((event) => event.eventId === msg.eventId) ?? null;
            if (cacheKeyRef.current) setCachedEvents(cacheKeyRef.current, next);
            return next;
          });
          if (hydrated) {
            recordTimelineResponse(msg, loading ? 'bootstrap' : 'refresh');
            idbPutEvents([hydrated]);
          }
          return;
        }
        recordTimelineResponse(msg, loading ? 'bootstrap' : 'refresh');
      }

      // ── Reconnect: daemon restarted → epoch changed, replay is useless. Request only new events. ──
      if (msg.type === DAEMON_MSG.RECONNECTED) {
        liftBackgroundBackfillBackoff(cacheKeyRef.current);
        scheduleReconnectUnackedReplay();
        // Only the active card's hook should refresh from daemon — N
        // SubSessionCards mounted in the bar would otherwise herd the daemon
        // with N concurrent timeline.history_request RPCs on every daemon
        // restart. Inactive cards' content stays warm via memory/IDB cache
        // plus live WS events; the next time the user activates one, its
        // hook's isActiveSession flips true and the active-session-refresh
        // listener pulls fresh history then.
        if (!isActiveSessionRef.current && !shouldBootstrapVisibleHistoryRef.current) return;
        // Keep local optimistic bubbles visible across reconnect. The daemon may
        // have received and persisted the send while the browser missed the ack
        // or the live timeline echo; removing the bubble here makes the message
        // appear to vanish until a manual refresh. History/backfill below will
        // reconcile confirmed sends by commandId/text, and the existing timeout
        // still marks genuinely unconfirmed sends as retryable.
        if (ws && sessionId) {
          if (!beginReconnectRefresh('daemon')) return;
          setHistoryStatus({
            phase: 'refresh',
            steps: {
              cache: 'done',
              textTail: 'skipped',
              daemon: 'running',
              http: serverId ? 'pending' : 'skipped',
              older: 'skipped',
            },
              counts: {},
            response: null,
          });
          setRefreshing(true);
          sendForwardHistoryRequest('refresh', buildForwardHistoryArgs(MAX_MEMORY_EVENTS), true);
          // `manualLatestWindow`: a daemon reconnect means the daemon→server link
          // was down, and live timeline events are control-plane — `trySend`
          // drops them silently with no queue and no replay, and the reconnect
          // resync re-broadcasts only `session.state`, never assistant.text /
          // tool.* / user.message. So events were almost certainly lost below the
          // local tail, where a tail-anchored `(localNewest - 1ms, …]` request can
          // never reach them.
          fireHttpBackfillRef.current(600, { phase: 'refresh', visible: true, mode: 'manualLatestWindow' });
        }
      }
      // ── Browser WS disconnected: reset in-flight pagination to prevent stuck state ──
      if (msg.type === 'session.event' && (msg as { event: string }).event === 'disconnected') {
        if (loadingOlderRef.current) resetOlderState();
      }
      // ── Browser WS reconnected: recover both in-memory streaming deltas and
      //    persisted history gaps. `timeline.history(afterTs)` is the durable
      //    path, but it cannot recover assistant streaming deltas because the
      //    daemon intentionally does not persist `streaming: true` updates.
      //    Pair it with `timeline.replay(afterSeq, epoch)` so same-daemon
      //    reconnects can recover active transport turns from the in-memory
      //    ring buffer while history still covers durable gap-fill.
      //
      // The afterTs cursor is the max ts of any event currently rendered for
      // this session — server replays only events with ts > afterTs. Without
      // this cursor the server dumped a MAX_MEMORY_EVENTS-sized recent window,
      // which (a) re-downloaded events we already had and (b) silently lost
      // anything older than that window if the disconnect gap exceeded the
      // window. If we have no local events (first connect / fresh tab) we omit
      // afterTs and get the standard recent window.
      if (msg.type === 'session.event' && (msg as { event: string }).event === 'connected') {
        scheduleReconnectUnackedReplay();
        if ((msg as { reason?: string }).reason === 'probe_recovered') {
          // Probe recovery alone doesn't prove the timeline is in sync — events
          // may have been missed while the socket was half-open. Bare dispatch
          // goes through the active-refresh listener's 15s success-only cooldown
          // (`ACTIVE_REFRESH_COOLDOWN_MS`), so repeated probe events are absorbed
          // but a real >15s gap gets one HTTP backfill. We skip the heavier
          // replay+forward-history path to avoid daemon herd on probe churn.
          dispatchActiveTimelineRefresh();
          return;
        }
        liftBackgroundBackfillBackoff(cacheKeyRef.current);
        // Same gate as the DAEMON_MSG.RECONNECTED path — restrict the
        // browser-WS reconnect refresh to the active card's hook so we
        // don't herd the daemon with N timeline.history_request +
        // timeline.replay calls every reconnect. Inactive sub-session
        // cards keep their cache and pick up live events; full history
        // re-sync happens when the user next activates that card.
        if (!isActiveSessionRef.current && !shouldBootstrapVisibleHistoryRef.current) return;
        if (ws && sessionId) {
          if (!beginReconnectRefresh('browser')) return;
          setHistoryStatus({
            phase: 'refresh',
            steps: {
              cache: 'done',
              textTail: 'skipped',
              daemon: 'running',
              http: 'skipped',
              older: 'skipped',
            },
              counts: {},
            response: null,
          });
          const current = eventsRef.current;
          const connectKey = cacheKeyRef.current;
          const verified = connectKey ? verifiedCursorByCacheKey.get(connectKey) : undefined;
          const verifiedCurrent = filterVerifiedEventsForCursor(connectKey, current);
          const replayEpoch = verified && verified.epoch > 0
            ? verified.epoch
            : (epochRef.current > 0
              ? epochRef.current
              : (verifiedCurrent.length > 0 ? verifiedCurrent[verifiedCurrent.length - 1]?.epoch ?? 0 : 0));
          const replayAfterSeq = verified && verified.epoch > 0
            ? verified.seq
            : (seqRef.current > 0
              ? seqRef.current
              : verifiedCurrent.reduce((max, event) => (
                replayEpoch > 0 && event.epoch === replayEpoch ? Math.max(max, event.seq) : max
              ), 0));
          if (verifiedCurrent.length > 0 && replayAfterSeq > 0 && replayEpoch > 0) {
            replayRequestIdRef.current = ws.sendTimelineReplayRequest(sessionId, replayAfterSeq, replayEpoch);
          } else {
            replayRequestIdRef.current = null;
          }
          // Reuse the cached epoch/seq cursor for the durable leg too. The
          // replay request covers in-memory streaming deltas; history should
          // fetch only the contiguous durable tail after that same cursor.
          // A reconnect is an explicit refresh, not a continuation of the
          // previous response chain. It must be allowed to re-issue the same
          // durable cursor after a disconnect, while response-driven pages
          // remain guarded against non-advancing cursors.
          sendForwardHistoryRequest('refresh', buildForwardHistoryArgs(MAX_MEMORY_EVENTS, current), true);

          // Fire HTTP backfill with a ~600ms delay to let the bridge's async
          // `terminal.subscribe` ownership-check race resolve; any live
          // `timeline.event` emitted during that window is routed through
          // `sendToSessionSubscribers`, finds the browser not-yet-subscribed,
          // and gets silently dropped. The HTTP path reads daemon store
          // directly (unicast request-response, no subscription routing).
          // Keep this HTTP leg out of the visible stepper: ordinary browser
          // focus/probe reconnects can happen repeatedly on mobile, and the
          // daemon history step already communicates that a refresh is active.
          fireHttpBackfillRef.current(600, { phase: 'refresh' });
        }
      }

      // ── command.ack: reconcile the optimistic send bubble. Error/conflict
      //    flips it to the failed "!" state so the user can retry; success-ish
      //    acks just cancel the 90s failure timeout — the real user.message
      //    event is still the authoritative "agent saw it" signal and will
      //    remove the bubble on arrival. ──
      if (msg.type === 'command.ack') {
        const ackSession = typeof (msg as { session?: unknown }).session === 'string'
          ? (msg as { session: string }).session
          : undefined;
        if (ackSession && ackSession !== sessionId) return;
        const commandId = (msg as { commandId?: unknown }).commandId;
        if (typeof commandId !== 'string' || !commandId) return;
        const status = typeof (msg as { status?: unknown }).status === 'string'
          ? (msg as { status: string }).status
          : '';
        const record = msg as unknown as Record<string, unknown>;
        settleOptimisticByCommandAck(commandId, status, record.error, { delegated: record.delegated === true });
      }

      // ── command.failed: server-surfaced send failure.
      //    Policy: do NOT immediately flash red. Auto-retry up to
      //    CLIENT_RETRY_MAX_ATTEMPTS times via WS, then HTTP fallback, then
      //    mark failed. This honors the "至少重试 2-3 次后再 HTTP 兜底，最终
      //    失败" preference and matches what users intuitively expect: a
      //    transient network blip should not surface as a red error. ──
      if (msg.type === MSG_COMMAND_FAILED) {
        const failedSession = typeof (msg as { session?: unknown }).session === 'string'
          ? (msg as { session: string }).session
          : undefined;
        if (failedSession && failedSession !== sessionId) return;
        const commandId = typeof (msg as { commandId?: unknown }).commandId === 'string'
          ? (msg as { commandId: string }).commandId
          : '';
        const reason = (msg as { reason?: unknown }).reason;
        if (!commandId) return;
        const reasonStr: AckFailureReason = (reason === 'ack_timeout' || reason === 'daemon_error')
          ? reason
          : 'daemon_offline';
        if (reasonStr === 'ack_timeout') {
          // ack_timeout can happen across transient reconnect flaps; do NOT
          // flip the bubble to red "!". Keep pending, fire a backfill check,
          // and auto-retry with the same commandId once connectivity recovers.
          fireHttpBackfillRef.current(0, { phase: 'refresh', visible: true });
          const retrySessionName = failedSession ?? sessionId;
          scheduleAutoRetry(commandId, retrySessionName, 'ack_timeout');
          return;
        }
        // daemon_offline / daemon_error → WS retry chain → HTTP fallback (stay pending on transient error).
        const retrySessionName = failedSession ?? sessionId;
        scheduleAutoRetry(commandId, retrySessionName, reasonStr);
      }

      if (msg.type === MSG_DAEMON_ONLINE) {
        scheduleReconnectUnackedReplay();
        return;
      }
      if (msg.type === MSG_DAEMON_OFFLINE) {
        return;
      }
    };

    const hasSessionRouting = typeof ws.onSessionMessage === 'function';
    const unsub = hasSessionRouting ? ws.onSessionMessage(sessionId, handler) : ws.onMessage(handler);
    // Daemon lifecycle frames are intentionally global (no session id). Keep
    // only this low-frequency control path on the global bus; high-volume
    // timeline/terminal frames remain exact-session routed.
    const unsubGlobal = hasSessionRouting ? ws.onMessage((msg) => {
      if (!isSubscriptionCurrent()) return;
      if (msg.type === DAEMON_MSG.RECONNECTED || msg.type === MSG_DAEMON_ONLINE) {
        handler(msg);
      } else if (
        msg.type === 'session.event'
        && !msg.session
        && (msg.event === 'connected' || msg.event === 'disconnected')
      ) {
        handler(msg);
      } else if (msg.type === 'command.ack' && !msg.session) {
        handler(msg);
      }
    }) : () => {};
    return () => {
      subscriptionActive = false;
      unsub();
      unsubGlobal();
    };
  }, [applyTimelineTransportQueueEvidence, applyTransportQueueEvidence, beginReconnectRefresh, buildForwardHistoryArgs, cacheKey, clearAutoRetryState, clearForwardHistoryTimeout, clearTerminalTailIdleReconcile, disableHistory, externalRelayOrigin, isActiveSession, ws, sessionId, appendEvent, clearOptimisticTimer, idbPutEvents, loading, markOptimisticFailed, mergeEvents, reconcileQueuedOptimisticMessages, recordTimelineResponse, rememberSettledCommandId, replaceEvents, resetOlderState, scheduleAutoRetry, scheduleLiveGapCatchup, scheduleReconnectUnackedReplay, scheduleTerminalTailIdleReconcile, sendForwardHistoryRequest, sendNewerHistoryPage, serverId, settleOptimisticByCommandAck, settleOptimisticByCommandAckEvent, settleOptimisticByTimelineProgress, updateHistoryStep]);

  useEffect(() => {
    if (loading || refreshing || httpRefreshing || loadingOlder) return;
    setHistoryStatus((prev) => {
      if (prev.phase === 'idle') return prev;
      // These four booleans do not know about a fetch that has not started yet.
      // A cold start with no socket clears `loading` without requesting, so
      // resetting here wiped the daemon verdict and claimed the history had
      // settled. Keep both cold-start verdicts: `pending` (still coming — the
      // wait is bounded above, so it cannot stall forever) and `offline` (no
      // request will be made), because a blanket `skipped` cannot tell a
      // waiting timeline from one that was never going to fetch.
      if (prev.steps.daemon === 'pending' || prev.steps.daemon === 'offline') return prev;
      return { ...createIdleHistoryStatus(), response: prev.response };
    });
  }, [httpRefreshing, loading, loadingOlder, refreshing]);

  useEffect(() => {
    return () => {
      for (const flush of [...pendingYieldedFlushersRef.current]) {
        flush();
      }
      pendingYieldedFlushersRef.current.clear();
      if (cacheKey) flushTimelineSnapshotPersist(cacheKey);
      scopeGenerationRef.current += 1;
      if (daemonWaitTimerRef.current) {
        clearTimeout(daemonWaitTimerRef.current);
        daemonWaitTimerRef.current = null;
      }
      clearForwardHistoryTimeout();
      clearHttpBackfillTimer();
      clearTerminalTailIdleReconcile();
      reconnectRefreshInFlightRef.current = false;
      httpBackfillInFlightRef.current = createHttpBackfillCountState();
      if (sessionId) {
        wakeReconnectOutboxEntriesForScope({
          externalRelayOrigin,
          accountUserId: resolveWsAccountUserId(wsRef.current),
          serverId,
          sessionName: sessionId,
        }, 1_000, wsRef.current);
      }
    };
  }, [cacheKey, clearForwardHistoryTimeout, clearHttpBackfillTimer, clearTerminalTailIdleReconcile, externalRelayOrigin, serverId, sessionId]);

  // Re-hydrate / expire cached or restored `pending: true` optimistic bubbles
  // across session switches, remounts, or page reloads so no bubble ever
  // becomes an untracked zombie spinner.
  useEffect(() => {
    if (!sessionId || events.length === 0) return;
    const now = Date.now();
    const dropEventIds = new Set<string>();
    const expireEventIds = new Set<string>();
    const replaceWithFullEvents = new Map<string, TimelineEvent>();
    const toHydrate: Array<{
      event: TimelineEvent;
      cmdId: string;
      hydrateScope: ReconnectSendScope;
      orderSeq: number;
      age: number;
    }> = [];

    const currentScope = currentOutboxScope(sessionId);
    for (const rawEvent of events) {
      if (!isLocalOptimisticUserMessage(rawEvent) || rawEvent.payload.pending !== true) continue;
      if (rawEvent.payload.acked === true || rawEvent.payload.queued === true || rawEvent.payload.failed === true) continue;
      const originScope = readOptimisticOriginScope(rawEvent.payload);
      // Strict cross-account isolation: never drop, expire, enqueue, or retry
      // an optimistic bubble persisted under a different (relay, account, server, session).
      if (originScope && !doesOriginScopeMatch(originScope, currentScope, wsRef.current)) continue;
      const cmdId = typeof rawEvent.payload.commandId === 'string' ? rawEvent.payload.commandId : '';
      const hydrateScope = originScope ?? currentScope;
      const isPreview = isTruncatedTimelinePreview(rawEvent);

      // 1. Apply settled/confirmed state FIRST (even for truncated previews whose
      //    lossless pending record was already released upon background ACK/echo/error).
      if (cmdId && settledCommandIdsRef.current.has(cmdId)) {
        dropEventIds.add(rawEvent.eventId);
        continue;
      }

      const normText = isPreview ? '' : normalizeForEcho(String(rawEvent.payload.text ?? ''));
      const confirmedExists = events.some((candidate) => {
        if (candidate.eventId === rawEvent.eventId || candidate.type !== 'user.message') return false;
        if (isLocalOptimisticUserMessage(candidate) || candidate.payload.pending || candidate.payload.failed) return false;
        const candidateCmdId = getUserMessageCommandId(candidate);
        if (cmdId && candidateCmdId === cmdId) return true;
        return !cmdId && !isPreview && normText.length > 0 && normalizeForEcho(String(candidate.payload.text ?? '')) === normText;
      });
      if (confirmedExists) {
        dropEventIds.add(rawEvent.eventId);
        if (cmdId) {
          const alreadyPersistedEcho = getPersistedPendingSettledOutcome(
            cacheKeyRef.current,
            hydrateScope,
            cmdId,
            wsRef.current,
          ) === 'echo';
          rememberSettledCommandId(cmdId, { onlyIfTracked: alreadyPersistedEcho });
        }
        continue;
      }

      if (!cmdId) {
        expireEventIds.add(rawEvent.eventId);
        continue;
      }

      if (!optimisticIdsByCommandRef.current.has(cmdId)) {
        const settledOutcome = getReconnectOutboxSettledOutcome(hydrateScope, cmdId, wsRef.current)
          ?? getPersistedPendingSettledOutcome(cacheKeyRef.current, hydrateScope, cmdId, wsRef.current);
        if (settledOutcome === 'echo') {
          dropEventIds.add(rawEvent.eventId);
          rememberSettledCommandId(cmdId, { onlyIfTracked: true });
          continue;
        }
        if (settledOutcome === 'accepted' || settledOutcome === 'duplicate_retried') {
          optimisticIdsByCommandRef.current.set(cmdId, rawEvent.eventId);
          markOptimisticAccepted(cmdId, { clearPending: true, receiptOnly: true });
          continue;
        }
        if (settledOutcome && typeof settledOutcome === 'object') {
          optimisticIdsByCommandRef.current.set(cmdId, rawEvent.eventId);
          markOptimisticFailed(cmdId, settledOutcome.terminalError);
          continue;
        }

        // 2. Only unsettled commands requiring outbox re-enqueue demand the full
        //    lossless payload; never enqueue or resend a compact display preview.
        let event = rawEvent;
        if (isPreview) {
          const fullRecord = getPendingOptimisticCommand(cacheKeyRef.current, hydrateScope, cmdId, wsRef.current);
          if (!fullRecord || !doesOriginScopeMatch(readOptimisticOriginScope(fullRecord.payload), currentScope, wsRef.current)) {
            continue;
          }
          event = fullRecord;
          replaceWithFullEvents.set(rawEvent.eventId, fullRecord);
        }
        const age = Math.max(0, now - event.ts);
        const orderSeq = getPendingOptimisticCommandSeq(cacheKeyRef.current, hydrateScope, cmdId, wsRef.current)
          ?? Number.POSITIVE_INFINITY;
        toHydrate.push({ event, cmdId, hydrateScope, orderSeq, age });
      }
    }

    // Build FIFO outbox strictly in original enqueue order BEFORE arming any timers.
    toHydrate.sort((a, b) => (a.orderSeq - b.orderSeq) || ((a.event.ts ?? 0) - (b.event.ts ?? 0)));
    for (const item of toHydrate) {
      const { event, cmdId, hydrateScope } = item;
      optimisticIdsByCommandRef.current.set(cmdId, event.eventId);
      optimisticScopesByCommandRef.current.set(cmdId, hydrateScope);
      // Any command rebuilt from persisted cache/snapshot without a settled
      // outcome MUST require exact confirmation so old-turn progress cannot
      // swallow it before its first resend.
      transientFailedCommandIdsRef.current.add(cmdId);
      clearOptimisticTimer(cmdId);
      // Re-hydrate into the durable reconnect outbox instead of expiring to
      // red "!" after 90s offline — deliver automatically once reconnected.
      enqueueReconnectOutboxEntry({
        scope: hydrateScope,
        commandId: cmdId,
        text: String(event.payload.text ?? ''),
        extra: event.payload._resendExtra && typeof event.payload._resendExtra === 'object'
          ? (event.payload._resendExtra as Record<string, unknown>)
          : undefined,
        attachments: Array.isArray(event.payload.attachments)
          ? (event.payload.attachments as Array<Record<string, unknown>>)
          : undefined,
        queuedAtMs: event.ts,
        ws: wsRef.current,
        parkedByTimeline: true,
        everOfflineOrFailed: true,
        onTerminalError: (id, err) => {
          markOptimisticFailed(id, formatSessionSendErrorMessage(err));
        },
        onRequestBackfill: () => {
          fireHttpBackfillRef.current(0, { phase: 'refresh', cooldownMs: 1_500 });
        },
      });
    }
    for (const item of toHydrate) {
      armSilenceRetryTimer(item.cmdId, sessionId, Math.max(0, UNACKED_SILENCE_RETRY_MS - item.age));
    }

    if (dropEventIds.size === 0 && expireEventIds.size === 0 && replaceWithFullEvents.size === 0) return;
    setEvents((prev) => {
      const base = getSharedTimelineBase(cacheKeyRef.current, prev, MAX_MEMORY_EVENTS);
      let changed = false;
      const next: TimelineEvent[] = [];
      for (const event of base) {
        const fullReplacement = replaceWithFullEvents.get(event.eventId);
        if (fullReplacement) {
          changed = true;
          next.push(fullReplacement);
          continue;
        }
        if (dropEventIds.has(event.eventId)) {
          changed = true;
          continue;
        }
        if (expireEventIds.has(event.eventId)) {
          changed = true;
          const payload: Record<string, unknown> = {
            ...event.payload,
            pending: false,
            failed: true,
            failureReason: 'timeout',
          };
          delete payload.queued;
          next.push({ ...event, payload });
          continue;
        }
        next.push(event);
      }
      if (!changed) return base;
      if (cacheKeyRef.current) setCachedEvents(cacheKeyRef.current, next);
      return next;
    });
  }, [armSilenceRetryTimer, cacheKey, clearOptimisticTimer, events, markOptimisticFailed, rememberSettledCommandId, sessionId]);

  // Clear outstanding optimistic timers on unmount / session change so that a
  // dismissed chat window can't fire a delayed markOptimisticFailed into an
  // unmounted component.
  useEffect(() => {
    const timers = optimisticTimersRef.current;
    const silenceTimers = silenceRetryTimersRef.current;
    const autoTimers = autoRetryTimersRef.current;
    return () => {
      for (const timer of timers.values()) clearTimeout(timer);
      timers.clear();
      for (const timer of silenceTimers.values()) clearTimeout(timer);
      silenceTimers.clear();
      for (const timer of autoTimers.values()) clearTimeout(timer);
      autoTimers.clear();
      if (reconnectReplayTimerRef.current) {
        clearTimeout(reconnectReplayTimerRef.current);
        reconnectReplayTimerRef.current = null;
      }
      autoRetryAttemptsRef.current.clear();
      autoRetryPayloadsRef.current.clear();
      optimisticIdsByCommandRef.current.clear();
      optimisticScopesByCommandRef.current.clear();
      transientFailedCommandIdsRef.current.clear();
      settledCommandIdsRef.current.clear();
      settledCommandOrderRef.current = [];
    };
  }, [sessionId]);

  const currentAccountUserId = resolveWsAccountUserId(ws);
  const visibleEvents = useMemo(() => {
    if (!sessionId) return events;
    return filterOptimisticForScope(events, {
      externalRelayOrigin,
      accountUserId: currentAccountUserId,
      serverId,
      sessionName: sessionId,
    }, ws);
  }, [currentAccountUserId, events, externalRelayOrigin, serverId, sessionId, ws]);

  return {
    events: visibleEvents,
    loading,
    refreshing: refreshing || httpRefreshing,
    historyStatus,
    loadingOlder,
    hasOlderHistory,
    addOptimisticUserMessage,
    markOptimisticFailed,
    removeOptimisticMessage,
    retryOptimisticMessage,
    loadOlderEvents,
    historyGap,
    forceRefresh,
    loadMessageContext,
    loadedTimelineRanges: cacheKey ? loadedRangesByCacheKey.get(cacheKey) : undefined,
  };
}
