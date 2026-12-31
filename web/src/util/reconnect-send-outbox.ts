import { COMMAND_ACK_ERROR_DUPLICATE_COMMAND_ID, MSG_COMMAND_FAILED, MSG_DAEMON_ONLINE } from '@shared/ack-protocol.js';
import { DAEMON_MSG } from '@shared/daemon-events.js';
import { TRANSPORT_QUEUE_DELIVERY_EVENT_TYPE } from '@shared/transport-queue-types.js';
import { sendSessionViaHttpOptionalScope } from '../session-send-transport.js';
import { doesWsMatchAccountScope, doesWsMatchTarget } from '../ws-target-guard.js';
import {
  isRetryableCommandFailedReason,
  isTerminalSessionSendError,
  normalizeSendScopeRelay,
} from './send-error-classification.js';
import {
  RECONNECT_OUTBOX_BACKOFF_DELAYS_MS,
  RECONNECT_OUTBOX_BATCH_YIELD_MS,
  RECONNECT_OUTBOX_CONFIRM_WAIT_MS,
  RECONNECT_OUTBOX_FLUSH_BATCH_SIZE,
  RECONNECT_OUTBOX_FLUSH_COALESCE_MS,
  RECONNECT_OUTBOX_HTTP_REQUEST_TIMEOUT_MS,
  resolveCanonicalScope,
  resolveMatchedReconnectWs,
  resolveScopedAccountUserId,
  resolveWsAccountUserId,
  serializeCanonicalOriginScope,
  readOptimisticOriginScope,
  doesOriginScopeMatch,
  type BackgroundOutcomeEvent,
  type OutboxCallbacks,
  type ReconnectOutboxEnqueueInput,
  type ReconnectOutboxEntry,
  type ReconnectOutboxFlushOptions,
  type ReconnectOutboxSettledOutcome,
  type ReconnectOutboxWsClient,
  type ReconnectSendScope,
  type ReconnectSendTarget,
  type SerializedOptimisticOriginScope,
} from './reconnect-send-outbox-types.js';

export {
  RECONNECT_OUTBOX_BACKOFF_DELAYS_MS,
  RECONNECT_OUTBOX_BATCH_YIELD_MS,
  RECONNECT_OUTBOX_CONFIRM_WAIT_MS,
  RECONNECT_OUTBOX_FLUSH_BATCH_SIZE,
  RECONNECT_OUTBOX_FLUSH_COALESCE_MS,
  RECONNECT_OUTBOX_HTTP_REQUEST_TIMEOUT_MS,
  resolveMatchedReconnectWs,
  resolveScopedAccountUserId,
  resolveWsAccountUserId,
  serializeCanonicalOriginScope,
  readOptimisticOriginScope,
  doesOriginScopeMatch,
  type BackgroundOutcomeEvent,
  type OutboxCallbacks,
  type ReconnectOutboxEnqueueInput,
  type ReconnectOutboxEntry,
  type ReconnectOutboxFlushOptions,
  type ReconnectOutboxSettledOutcome,
  type ReconnectOutboxWsClient,
  type ReconnectSendScope,
  type ReconnectSendTarget,
  type SerializedOptimisticOriginScope,
};

const EMPTY_ENTRIES: readonly ReconnectOutboxEntry[] = Object.freeze([]);

// All indexing is strictly qualified by `(scopeKey, commandId)` — NEVER bare `commandId`!
const entriesByKey = new Map<string, ReconnectOutboxEntry>();
const commandIdsByScope = new Map<string, string[]>();
const callbacksByKey = new Map<string, OutboxCallbacks>();
const scopeSnapshotCache = new Map<string, readonly ReconnectOutboxEntry[]>();
const scopeListeners = new Map<string, Set<() => void>>();
const scopeKeysByTarget = new Map<string, Set<string>>();
const targetMetaByKey = new Map<string, { relay: string | null; account: string | null; server: string | null }>();
const targetWsByKey = new Map<string, ReconnectOutboxWsClient>();
const targetWsUnsubByKey = new Map<string, () => void>();
const targetBackgroundTerminalHandlers = new Map<string, Set<(scopeKey: string, sessionName: string, commandId: string, err: unknown) => void>>();
const flushingScopes = new Set<string>();
const mountedScopeCounts = new Map<string, number>();
const pendingCoalescedTargetTimers = new Map<string, ReturnType<typeof setTimeout>>();
const MAX_RECENT_SETTLED_KEYS = 500;
const settledOutcomesByEntryKey = new Map<string, ReconnectOutboxSettledOutcome>();
const activeHttpAbortByEntryKey = new Map<string, AbortController>();
let globalBackgroundOutcomeHandler: ((event: BackgroundOutcomeEvent) => void) | null = null;

export function setGlobalBackgroundOutcomeHandler(
  handler: ((event: BackgroundOutcomeEvent) => void) | null,
): void {
  globalBackgroundOutcomeHandler = handler;
}

function recordSettledOutcome(entryKey: string, outcome: ReconnectOutboxSettledOutcome): void {
  if (settledOutcomesByEntryKey.has(entryKey)) {
    // Preserve terminal outcomes or accepted outcomes idempotently; allow echo to upgrade accepted/duplicate_retried.
    const prev = settledOutcomesByEntryKey.get(entryKey)!;
    if (prev === 'echo' || (typeof prev === 'object' && prev !== null)) return;
    if (outcome === 'duplicate_retried' && prev === 'accepted') return;
    settledOutcomesByEntryKey.delete(entryKey);
  }
  settledOutcomesByEntryKey.set(entryKey, outcome);
  if (settledOutcomesByEntryKey.size > MAX_RECENT_SETTLED_KEYS) {
    const oldest = settledOutcomesByEntryKey.keys().next().value;
    if (oldest !== undefined) settledOutcomesByEntryKey.delete(oldest);
  }
}

function emitBackgroundOutcome(event: BackgroundOutcomeEvent): void {
  if (!globalBackgroundOutcomeHandler) return;
  try {
    globalBackgroundOutcomeHandler(event);
  } catch {
    // Non-fatal.
  }
}

let nextEnqueuedSeq = 1;
let backoffTimer: ReturnType<typeof setTimeout> | null = null;
let onlineListenerAttached = false;

export function makeReconnectSendScopeKey(scope: ReconnectSendScope, ws?: ReconnectOutboxWsClient | null): string {
  return resolveCanonicalScope(scope, ws).scopeKey;
}

export function makeReconnectSendTargetKey(target: ReconnectSendTarget, ws?: ReconnectOutboxWsClient | null): string {
  return resolveCanonicalScope({ ...target, sessionName: '' }, ws).targetKey;
}

function makeEntryKey(scopeKey: string, commandId: string): string {
  return JSON.stringify([scopeKey, commandId]);
}

function wsStrictlyMatchesEntry(ws: ReconnectOutboxWsClient | null | undefined, entry: ReconnectOutboxEntry): boolean {
  if (!ws || ws.connected === false) return false;
  if (!doesWsMatchTarget(ws, entry.serverId, entry.externalRelayOrigin)) return false;
  const wsRelay = ws.getExternalRelayOrigin?.() ? normalizeSendScopeRelay(ws.getExternalRelayOrigin()!) : null;
  if (wsRelay !== entry.externalRelayOrigin) return false;
  if (!entry.externalRelayOrigin) {
    const resolvedWsAccount = resolveWsAccountUserId(ws);
    if (resolvedWsAccount === undefined) {
      if (entry.accountUserId !== null) return false;
    } else if (!doesWsMatchAccountScope(ws, entry.accountUserId)) {
      return false;
    }
  }
  return true;
}

function buildPayload(entry: ReconnectOutboxEntry): Record<string, unknown> {
  return {
    sessionName: entry.sessionName,
    text: entry.text,
    ...entry.extra,
    ...(entry.uiLocale ? { uiLocale: entry.uiLocale } : {}),
    commandId: entry.commandId,
  };
}

function backoffDelayForAttempt(attempts: number): number {
  const idx = Math.max(0, Math.min(attempts, RECONNECT_OUTBOX_BACKOFF_DELAYS_MS.length - 1));
  return RECONNECT_OUTBOX_BACKOFF_DELAYS_MS[idx]!;
}

function notifyScopeListeners(scopeKey: string): void {
  const listeners = scopeListeners.get(scopeKey);
  if (!listeners) return;
  for (const listener of listeners) {
    try {
      listener();
    } catch {
      // Keep remaining listeners running.
    }
  }
}

function invalidateScopeSnapshot(scopeKey: string): void {
  const ids = commandIdsByScope.get(scopeKey);
  if (!ids || ids.length === 0) {
    scopeSnapshotCache.set(scopeKey, EMPTY_ENTRIES);
  } else {
    const list: ReconnectOutboxEntry[] = [];
    for (const id of ids) {
      const entry = entriesByKey.get(makeEntryKey(scopeKey, id));
      if (entry) list.push(entry);
    }
    list.sort((a, b) => a.enqueuedSeq - b.enqueuedSeq);
    scopeSnapshotCache.set(scopeKey, list.length > 0 ? Object.freeze(list) : EMPTY_ENTRIES);
  }
  notifyScopeListeners(scopeKey);
}

function clearBackoffTimer(): void {
  if (backoffTimer !== null) {
    clearTimeout(backoffTimer);
    backoffTimer = null;
  }
}

function isBrowserOffline(): boolean {
  return typeof navigator !== 'undefined' && navigator.onLine === false;
}

function handleBrowserOnline(): void {
  if (entriesByKey.size === 0) {
    detachOnlineListenerIfIdle();
    return;
  }
  for (const targetKey of [...scopeKeysByTarget.keys()]) {
    scheduleCoalescedTargetFlush(targetKey, { force: true });
  }
}

function attachOnlineListenerIfNeeded(): void {
  if (onlineListenerAttached) return;
  if (typeof window === 'undefined' || typeof window.addEventListener !== 'function') return;
  window.addEventListener('online', handleBrowserOnline);
  onlineListenerAttached = true;
}

function detachOnlineListenerIfIdle(): void {
  if (!onlineListenerAttached || entriesByKey.size > 0) return;
  if (typeof window !== 'undefined' && typeof window.removeEventListener === 'function') {
    window.removeEventListener('online', handleBrowserOnline);
  }
  onlineListenerAttached = false;
}

/**
 * Head-of-line-only scheduler (fixes P1 50ms spin):
 * Computes the next wake time strictly from the FIFO HEAD entry of each
 * non-flushing scope, skipping blocked tail items and parked-by-timeline items.
 */
function scheduleNextBackoffTimer(): void {
  clearBackoffTimer();
  if (entriesByKey.size === 0) {
    detachOnlineListenerIfIdle();
    return;
  }
  attachOnlineListenerIfNeeded();

  const now = Date.now();
  let earliestDueMs = Number.POSITIVE_INFINITY;
  for (const [scopeKey, ids] of commandIdsByScope.entries()) {
    if (ids.length === 0 || flushingScopes.has(scopeKey)) continue;
    const head = entriesByKey.get(makeEntryKey(scopeKey, ids[0]!));
    if (!head || head.parkedByTimeline) continue;
    if (head.inFlight) {
      // Bounded timeout safeguard for wedged in-flight HTTP/WS attempts.
      const inFlightDue = (head.inFlightStartedAtMs ?? now) + RECONNECT_OUTBOX_HTTP_REQUEST_TIMEOUT_MS;
      if (inFlightDue < earliestDueMs) earliestDueMs = inFlightDue;
      continue;
    }
    if (Number.isFinite(head.nextRetryAtMs) && head.nextRetryAtMs < earliestDueMs) {
      earliestDueMs = head.nextRetryAtMs;
    }
  }
  if (!Number.isFinite(earliestDueMs)) return;

  const delayMs = Math.max(RECONNECT_OUTBOX_BATCH_YIELD_MS, earliestDueMs - now);
  backoffTimer = setTimeout(() => {
    backoffTimer = null;
    const tickNow = Date.now();
    const dueScopeKeys: string[] = [];
    for (const [scopeKey, ids] of commandIdsByScope.entries()) {
      if (ids.length === 0 || flushingScopes.has(scopeKey)) continue;
      const head = entriesByKey.get(makeEntryKey(scopeKey, ids[0]!));
      if (!head || head.parkedByTimeline) continue;
      if (head.inFlight) {
        const elapsed = tickNow - (head.inFlightStartedAtMs ?? tickNow);
        if (elapsed >= RECONNECT_OUTBOX_HTTP_REQUEST_TIMEOUT_MS) {
          // Finite timeout fired — release in-flight gate and retry with backoff.
          const key = makeEntryKey(scopeKey, head.commandId);
          entriesByKey.set(key, {
            ...head,
            inFlight: false,
            attemptGen: head.attemptGen + 1,
            nextRetryAtMs: tickNow,
          });
          dueScopeKeys.push(scopeKey);
        }
        continue;
      }
      if (head.nextRetryAtMs <= tickNow + 10) {
        if (head.httpAccepted) {
          // Confirmation wait expired without ack/echo -> trigger backfill check & transition to retryable!
          const cb = callbacksByKey.get(makeEntryKey(scopeKey, head.commandId));
          try {
            cb?.onRequestBackfill?.();
          } catch {
            // Non-fatal.
          }
          entriesByKey.set(makeEntryKey(scopeKey, head.commandId), {
            ...head,
            httpAccepted: false,
            nextRetryAtMs: tickNow,
          });
        }
        dueScopeKeys.push(scopeKey);
      }
    }
    for (const scopeKey of dueScopeKeys) {
      void flushReconnectOutboxForScopeKey(scopeKey);
    }
    scheduleNextBackoffTimer();
  }, delayMs);
}

function detachTargetWsListener(targetKey: string): void {
  const unsub = targetWsUnsubByKey.get(targetKey);
  if (unsub) {
    targetWsUnsubByKey.delete(targetKey);
    try {
      unsub();
    } catch {
      // Best-effort cleanup.
    }
  }
}

function findEntryInTarget(targetKey: string, sessionName: string | undefined, commandId: string): ReconnectOutboxEntry | undefined {
  const scopeKeys = scopeKeysByTarget.get(targetKey);
  if (!scopeKeys) return undefined;
  for (const scopeKey of scopeKeys) {
    const entry = entriesByKey.get(makeEntryKey(scopeKey, commandId));
    if (!entry) continue;
    if (sessionName && entry.sessionName !== sessionName) continue;
    return entry;
  }
  return undefined;
}

function handleTargetTerminalError(entry: ReconnectOutboxEntry, err: unknown): void {
  const errMsg = err instanceof Error && err.message.trim() ? err.message.trim() : String(err || 'Send failed');
  const cb = callbacksByKey.get(entry.entryKey);
  settleEntryByKey(entry.entryKey, { terminalError: errMsg });
  emitBackgroundOutcome({
    kind: 'terminal',
    relay: entry.externalRelayOrigin,
    account: entry.accountUserId,
    serverId: entry.serverId,
    sessionName: entry.sessionName,
    commandId: entry.commandId,
    error: errMsg,
  });
  try {
    cb?.onTerminalError?.(entry.commandId, err);
  } catch {
    // Non-fatal.
  }
  const bgHandlers = targetBackgroundTerminalHandlers.get(entry.targetKey);
  if (bgHandlers) {
    for (const handler of bgHandlers) {
      try {
        handler(entry.scopeKey, entry.sessionName, entry.commandId, err);
      } catch {
        // Non-fatal.
      }
    }
  }
}

function targetHasBackgroundEntries(targetKey: string): boolean {
  const scopeKeys = scopeKeysByTarget.get(targetKey);
  if (!scopeKeys) return false;
  for (const scopeKey of scopeKeys) {
    if ((mountedScopeCounts.get(scopeKey) ?? 0) > 0) continue;
    const ids = commandIdsByScope.get(scopeKey);
    if (!ids) continue;
    for (const id of ids) {
      const entry = entriesByKey.get(makeEntryKey(scopeKey, id));
      if (entry && !entry.parkedByTimeline) return true;
    }
  }
  return false;
}

/**
 * Target-level lightweight WS listener kept alive ONLY while that target has
 * >=1 unmounted/background (non-parked) pending outbox entry — ensures
 * unmounted background sessions still settle immediately on ack/echo/delivery
 * or persist terminal errors cleanly, never shadows a mounted useTimeline's
 * listener, and auto-detaches the instant background entries drain.
 */
function ensureTargetWsListener(targetKey: string): void {
  if (!targetHasBackgroundEntries(targetKey)) {
    detachTargetWsListener(targetKey);
    return;
  }
  const ws = targetWsByKey.get(targetKey);
  if (!ws || typeof ws.onMessage !== 'function') return;
  if (targetWsUnsubByKey.has(targetKey)) return;

  const meta = targetMetaByKey.get(targetKey);
  const unsub = ws.onMessage((rawMsg: unknown) => {
    if (!rawMsg || typeof rawMsg !== 'object') return;
    const msg = rawMsg as Record<string, unknown>;
    const type = typeof msg.type === 'string' ? msg.type : '';
    if (type === DAEMON_MSG.DISCONNECTED || (type === 'session.event' && msg.event === 'disconnected')) {
      const metaForTarget = targetMetaByKey.get(targetKey);
      if (metaForTarget) {
        promoteAwaitingQueuedEntriesForTarget({
          externalRelayOrigin: metaForTarget.relay,
          accountUserId: metaForTarget.account,
          serverId: metaForTarget.server,
        }, ws);
      }
      return;
    }
    if (
      type === DAEMON_MSG.RECONNECTED
      || type === MSG_DAEMON_ONLINE
      || (type === 'session.event' && msg.event === 'connected')
    ) {
      scheduleCoalescedTargetFlush(targetKey, { force: true, ws });
      return;
    }
    if (type === 'command.ack') {
      const cmdId = typeof msg.commandId === 'string' ? msg.commandId : '';
      if (!cmdId) return;
      const ackSession = typeof msg.session === 'string' ? msg.session : undefined;
      const entry = findEntryInTarget(targetKey, ackSession, cmdId);
      if (!entry) return;
      const status = typeof msg.status === 'string' ? msg.status : '';
      if (status === 'error' || status === 'conflict') {
        const errText = typeof msg.error === 'string' ? msg.error : status;
        // If THIS client actually retried/re-sent this commandId (or already
        // processed a duplicate_command_id ack for it), stop retrying and
        // request backfill without falsely failing.
        if (
          status === 'error'
          && errText === COMMAND_ACK_ERROR_DUPLICATE_COMMAND_ID
          && isEntryRetriedOrAccepted(entry)
        ) {
          const cb = callbacksByKey.get(entry.entryKey);
          settleEntryByKey(entry.entryKey, 'duplicate_retried');
          emitBackgroundOutcome({
            kind: 'accepted',
            relay: entry.externalRelayOrigin,
            account: entry.accountUserId,
            serverId: entry.serverId,
            sessionName: entry.sessionName,
            commandId: entry.commandId,
          });
          try {
            cb?.onRequestBackfill?.();
          } catch {
            // Non-fatal.
          }
          return;
        }
        handleTargetTerminalError(entry, new Error(errText));
      } else if (status) {
        settleEntryByKey(entry.entryKey, 'accepted');
        emitBackgroundOutcome({
          kind: 'accepted',
          relay: entry.externalRelayOrigin,
          account: entry.accountUserId,
          serverId: entry.serverId,
          sessionName: entry.sessionName,
          commandId: entry.commandId,
        });
      }
      return;
    }
    if (type === MSG_COMMAND_FAILED) {
      const cmdId = typeof msg.commandId === 'string' ? msg.commandId : '';
      if (!cmdId) return;
      const failedSession = typeof msg.session === 'string' ? msg.session : undefined;
      const entry = findEntryInTarget(targetKey, failedSession, cmdId);
      if (!entry) return;
      if (isRetryableCommandFailedReason(msg.reason, msg.retryable)) {
        markEntryRetryableByKey(entry.entryKey);
      } else {
        handleTargetTerminalError(entry, new Error(typeof msg.reason === 'string' ? msg.reason : 'command_failed'));
      }
      return;
    }
    if (type === TRANSPORT_QUEUE_DELIVERY_EVENT_TYPE) {
      const sess = typeof msg.sessionName === 'string' ? msg.sessionName : '';
      const clientMessageId = typeof msg.clientMessageId === 'string' ? msg.clientMessageId.trim() : '';
      if (!sess || !clientMessageId) return;
      const entry = findEntryInTarget(targetKey, sess, clientMessageId);
      if (entry) {
        settleEntryByKey(entry.entryKey, 'echo');
        emitBackgroundOutcome({
          kind: 'echo',
          relay: entry.externalRelayOrigin,
          account: entry.accountUserId,
          serverId: entry.serverId,
          sessionName: entry.sessionName,
          commandId: entry.commandId,
        });
      }
      return;
    }
    if (type === 'timeline.event') {
      const event = msg.event as { type?: unknown; sessionId?: unknown; payload?: Record<string, unknown> } | undefined;
      if (!event || event.type !== 'user.message' || typeof event.sessionId !== 'string') return;
      const payload = event.payload ?? {};
      const cmdId = typeof payload.commandId === 'string' ? payload.commandId : '';
      const clientMsgId = typeof payload.clientMessageId === 'string' ? payload.clientMessageId : '';
      for (const id of [cmdId, clientMsgId]) {
        if (!id) continue;
        const entry = findEntryInTarget(targetKey, event.sessionId, id);
        if (entry) {
          settleEntryByKey(entry.entryKey, 'echo');
          emitBackgroundOutcome({
            kind: 'echo',
            relay: entry.externalRelayOrigin,
            account: entry.accountUserId,
            serverId: entry.serverId,
            sessionName: entry.sessionName,
            commandId: entry.commandId,
          });
        }
      }
    }
  });
  void meta;
  targetWsUnsubByKey.set(targetKey, unsub);
}

function registerScopeTargetIndex(scopeKey: string, targetKey: string, meta: { relay: string | null; account: string | null; server: string | null }): void {
  let set = scopeKeysByTarget.get(targetKey);
  if (!set) {
    set = new Set();
    scopeKeysByTarget.set(targetKey, set);
  }
  set.add(scopeKey);
  targetMetaByKey.set(targetKey, meta);
}

function unregisterScopeTargetIndexIfEmpty(scopeKey: string, targetKey: string): void {
  const ids = commandIdsByScope.get(scopeKey);
  if (ids && ids.length > 0) return;
  commandIdsByScope.delete(scopeKey);
  const set = scopeKeysByTarget.get(targetKey);
  if (set) {
    set.delete(scopeKey);
    if (set.size === 0) {
      scopeKeysByTarget.delete(targetKey);
      targetMetaByKey.delete(targetKey);
      detachTargetWsListener(targetKey);
      const pending = pendingCoalescedTargetTimers.get(targetKey);
      if (pending) {
        clearTimeout(pending);
        pendingCoalescedTargetTimers.delete(targetKey);
      }
    }
  }
}

function isEntryRetriedOrAccepted(entry: ReconnectOutboxEntry): boolean {
  // Count ONLY actual write attempts (>= 2 means at least one real resend/retry
  // occurred after the initial dispatch). Offline history or retry scheduling
  // alone must never turn a first-time collision into a fake acceptance.
  return entry.dispatchedCount >= 2;
}

function settleEntryByKey(entryKey: string, outcome?: ReconnectOutboxSettledOutcome): boolean {
  const abortCtrl = activeHttpAbortByEntryKey.get(entryKey);
  if (abortCtrl) {
    activeHttpAbortByEntryKey.delete(entryKey);
    try { abortCtrl.abort(); } catch { /* ignore */ }
  }
  const entry = entriesByKey.get(entryKey);
  if (!entry) {
    if (outcome) recordSettledOutcome(entryKey, outcome);
    return false;
  }
  entriesByKey.delete(entryKey);
  callbacksByKey.delete(entryKey);
  recordSettledOutcome(entryKey, outcome ?? 'accepted');
  const ids = commandIdsByScope.get(entry.scopeKey);
  if (ids) {
    const idx = ids.indexOf(entry.commandId);
    if (idx >= 0) ids.splice(idx, 1);
  }
  unregisterScopeTargetIndexIfEmpty(entry.scopeKey, entry.targetKey);
  if (!targetHasBackgroundEntries(entry.targetKey)) {
    detachTargetWsListener(entry.targetKey);
  }
  invalidateScopeSnapshot(entry.scopeKey);
  scheduleNextBackoffTimer();
  return true;
}

function markEntryRetryableByKey(entryKey: string, options?: { delayMs?: number }): void {
  const entry = entriesByKey.get(entryKey);
  if (!entry) return;
  const nextAttempts = entry.attempts + 1;
  const delayMs = options?.delayMs ?? backoffDelayForAttempt(entry.attempts);
  entriesByKey.set(entryKey, {
    ...entry,
    inFlight: false,
    inFlightStartedAtMs: undefined,
    httpAccepted: false,
    parkedByTimeline: false,
    awaitingLiveAck: false,
    everOfflineOrFailed: true,
    attempts: nextAttempts,
    nextRetryAtMs: Date.now() + Math.max(0, delayMs),
  });
  invalidateScopeSnapshot(entry.scopeKey);
  scheduleNextBackoffTimer();
}

export function getReconnectOutboxEntries(scope: ReconnectSendScope, ws?: ReconnectOutboxWsClient | null): readonly ReconnectOutboxEntry[] {
  const { scopeKey } = resolveCanonicalScope(scope, ws);
  return scopeSnapshotCache.get(scopeKey) ?? EMPTY_ENTRIES;
}

export function hasReconnectOutboxEntry(scope: ReconnectSendScope, commandId: string, ws?: ReconnectOutboxWsClient | null): boolean {
  const { scopeKey } = resolveCanonicalScope(scope, ws);
  return entriesByKey.has(makeEntryKey(scopeKey, commandId));
}

export function hasPendingReconnectOutboxEntries(scope: ReconnectSendScope, ws?: ReconnectOutboxWsClient | null): boolean {
  const { scopeKey } = resolveCanonicalScope(scope, ws);
  const ids = commandIdsByScope.get(scopeKey);
  return Boolean(ids && ids.length > 0);
}

export function getReconnectOutboxEntry(scope: ReconnectSendScope, commandId: string, ws?: ReconnectOutboxWsClient | null): ReconnectOutboxEntry | undefined {
  const { scopeKey } = resolveCanonicalScope(scope, ws);
  return entriesByKey.get(makeEntryKey(scopeKey, commandId));
}

/** True ONLY while the entry has never been dispatched over WS or HTTP (safe for instant local edit/cancel). */
export function isUnsentLocalOutboxEntry(scope: ReconnectSendScope, commandId: string, ws?: ReconnectOutboxWsClient | null): boolean {
  const entry = getReconnectOutboxEntry(scope, commandId, ws);
  return Boolean(entry && entry.dispatchedCount === 0 && !entry.inFlight && !entry.httpAccepted);
}

/** Atomically edit an unsent pure-local outbox entry. Returns `false` if already dispatched. */
export function updateReconnectOutboxEntryText(
  scope: ReconnectSendScope,
  commandId: string,
  newText: string,
  extra?: Record<string, unknown>,
  ws?: ReconnectOutboxWsClient | null,
): boolean {
  const { scopeKey } = resolveCanonicalScope(scope, ws);
  const key = makeEntryKey(scopeKey, commandId);
  const entry = entriesByKey.get(key);
  if (!entry || entry.dispatchedCount > 0 || entry.inFlight || entry.httpAccepted) return false;
  entriesByKey.set(key, {
    ...entry,
    text: newText,
    extra: extra ? { ...entry.extra, ...extra } : entry.extra,
  });
  invalidateScopeSnapshot(scopeKey);
  return true;
}

/** Atomically cancel an unsent pure-local outbox entry. Returns `false` if already dispatched. */
export function cancelReconnectOutboxEntry(
  scope: ReconnectSendScope,
  commandId: string,
  ws?: ReconnectOutboxWsClient | null,
): boolean {
  const { scopeKey } = resolveCanonicalScope(scope, ws);
  const key = makeEntryKey(scopeKey, commandId);
  const entry = entriesByKey.get(key);
  if (!entry || entry.dispatchedCount > 0 || entry.inFlight || entry.httpAccepted) return false;
  return settleEntryByKey(key);
}

export function getReconnectOutboxSize(): number {
  return entriesByKey.size;
}

export function subscribeReconnectOutboxScope(scope: ReconnectSendScope, listener: () => void, ws?: ReconnectOutboxWsClient | null): () => void {
  const { scopeKey } = resolveCanonicalScope(scope, ws);
  let listeners = scopeListeners.get(scopeKey);
  if (!listeners) {
    listeners = new Set();
    scopeListeners.set(scopeKey, listeners);
  }
  listeners.add(listener);
  return () => {
    const current = scopeListeners.get(scopeKey);
    if (!current) return;
    current.delete(listener);
    if (current.size === 0) scopeListeners.delete(scopeKey);
  };
}

export function registerReconnectOutboxWs(scope: ReconnectSendScope, ws: ReconnectOutboxWsClient | null | undefined): () => void {
  if (!ws) return () => {};
  const { scopeKey, targetKey } = resolveCanonicalScope(scope, ws);
  mountedScopeCounts.set(scopeKey, (mountedScopeCounts.get(scopeKey) ?? 0) + 1);
  const prevWs = targetWsByKey.get(targetKey);
  if (prevWs !== ws) {
    detachTargetWsListener(targetKey);
    targetWsByKey.set(targetKey, ws);
  }
  ensureTargetWsListener(targetKey);
  return () => {
    const nextCount = (mountedScopeCounts.get(scopeKey) ?? 1) - 1;
    if (nextCount <= 0) mountedScopeCounts.delete(scopeKey);
    else mountedScopeCounts.set(scopeKey, nextCount);
    if (targetWsByKey.get(targetKey) === ws) {
      const scopes = scopeKeysByTarget.get(targetKey);
      if (!scopes || scopes.size === 0) {
        detachTargetWsListener(targetKey);
        targetWsByKey.delete(targetKey);
        return;
      }
    }
    ensureTargetWsListener(targetKey);
  };
}

export function registerBackgroundTerminalErrorHandler(
  target: ReconnectSendTarget,
  handler: (scopeKey: string, sessionName: string, commandId: string, err: unknown) => void,
  ws?: ReconnectOutboxWsClient | null,
): () => void {
  const { targetKey } = resolveCanonicalScope({ ...target, sessionName: '' }, ws);
  let set = targetBackgroundTerminalHandlers.get(targetKey);
  if (!set) {
    set = new Set();
    targetBackgroundTerminalHandlers.set(targetKey, set);
  }
  set.add(handler);
  return () => {
    const cur = targetBackgroundTerminalHandlers.get(targetKey);
    if (!cur) return;
    cur.delete(handler);
    if (cur.size === 0) targetBackgroundTerminalHandlers.delete(targetKey);
  };
}

export function enqueueReconnectOutboxEntry(input: ReconnectOutboxEnqueueInput): ReconnectOutboxEntry {
  const resolved = resolveCanonicalScope(input.scope, input.ws);
  const key = makeEntryKey(resolved.scopeKey, input.commandId);
  if (settledOutcomesByEntryKey.has(key)) {
    // Never resurrect a commandId that was already settled in this scope
    // (e.g. from a late transient HTTP failure callback after ACK/terminal error).
    return {
      commandId: input.commandId,
      entryKey: key,
      scopeKey: resolved.scopeKey,
      targetKey: resolved.targetKey,
      externalRelayOrigin: resolved.relay,
      accountUserId: resolved.account,
      accountPinned: resolved.accountPinned,
      serverId: resolved.server,
      sessionName: resolved.sessionName,
      text: input.text,
      extra: input.extra ? { ...input.extra } : {},
      queuedAtMs: input.queuedAtMs ?? Date.now(),
      enqueuedSeq: 0,
      attempts: 0,
      attemptGen: 0,
      dispatchedCount: 0,
      nextRetryAtMs: Number.POSITIVE_INFINITY,
      inFlight: false,
    };
  }
  if (input.ws) {
    const prevWs = targetWsByKey.get(resolved.targetKey);
    if (prevWs !== input.ws) {
      detachTargetWsListener(resolved.targetKey);
      targetWsByKey.set(resolved.targetKey, input.ws);
    }
  }

  const existing = entriesByKey.get(key);
  if (existing) {
    const prevCb = callbacksByKey.get(key) ?? {};
    callbacksByKey.set(key, {
      onTerminalError: input.onTerminalError ?? prevCb.onTerminalError,
      onHttpSuccess: input.onHttpSuccess ?? prevCb.onHttpSuccess,
      onDispatched: input.onDispatched ?? prevCb.onDispatched,
      onRequestBackfill: input.onRequestBackfill ?? prevCb.onRequestBackfill,
    });
    if (input.httpAccepted && !existing.httpAccepted) {
      const updated: ReconnectOutboxEntry = {
        ...existing,
        httpAccepted: true,
        inFlight: false,
        inFlightStartedAtMs: undefined,
        dispatchedCount: Math.max(1, existing.dispatchedCount),
        lastTransport: 'http',
        nextRetryAtMs: Date.now() + RECONNECT_OUTBOX_CONFIRM_WAIT_MS,
      };
      entriesByKey.set(key, updated);
      ensureTargetWsListener(resolved.targetKey);
      invalidateScopeSnapshot(resolved.scopeKey);
      scheduleNextBackoffTimer();
      return updated;
    }
    if (
      (input.transportQueuedMode && !existing.transportQueuedMode)
      || (input.queuedAfterVersion !== undefined && existing.queuedAfterVersion === undefined)
    ) {
      const updated: ReconnectOutboxEntry = {
        ...existing,
        ...(input.transportQueuedMode ? { transportQueuedMode: true } : {}),
        ...(input.queuedAfterVersion !== undefined ? { queuedAfterVersion: input.queuedAfterVersion } : {}),
      };
      entriesByKey.set(key, updated);
      invalidateScopeSnapshot(resolved.scopeKey);
      return updated;
    }
    return existing;
  }

  const now = Date.now();
  const entry: ReconnectOutboxEntry = {
    commandId: input.commandId,
    entryKey: key,
    scopeKey: resolved.scopeKey,
    targetKey: resolved.targetKey,
    externalRelayOrigin: resolved.relay,
    accountUserId: resolved.account,
    accountPinned: resolved.accountPinned,
    serverId: resolved.server,
    sessionName: resolved.sessionName,
    text: input.text,
    extra: input.extra ? { ...input.extra } : {},
    ...(input.uiLocale ? { uiLocale: input.uiLocale } : {}),
    ...(input.attachments && input.attachments.length > 0 ? { attachments: input.attachments.map((a) => ({ ...a })) } : {}),
    ...(input.transportQueuedMode ? { transportQueuedMode: true } : {}),
    ...(input.queuedAfterVersion !== undefined ? { queuedAfterVersion: input.queuedAfterVersion } : {}),
    queuedAtMs: input.queuedAtMs ?? now,
    enqueuedSeq: nextEnqueuedSeq++,
    attempts: 0,
    attemptGen: 0,
    dispatchedCount: input.lastTransport ? 1 : 0,
    ...(input.everOfflineOrFailed || input.ws?.connected === false ? { everOfflineOrFailed: true } : {}),
    ...(input.awaitingLiveAck ? { awaitingLiveAck: true } : {}),
    nextRetryAtMs: input.parkedByTimeline
      ? Number.POSITIVE_INFINITY
      : (input.initialNextRetryAtMs ?? (now + RECONNECT_OUTBOX_BACKOFF_DELAYS_MS[0]!)),
    inFlight: false,
    ...(input.lastTransport ? { lastTransport: input.lastTransport } : {}),
    ...(input.httpAccepted ? { httpAccepted: true } : {}),
    ...(input.parkedByTimeline ? { parkedByTimeline: true } : {}),
  };

  let ids = commandIdsByScope.get(resolved.scopeKey);
  if (!ids) {
    ids = [];
    commandIdsByScope.set(resolved.scopeKey, ids);
  }
  ids.push(entry.commandId);
  entriesByKey.set(key, entry);
  registerScopeTargetIndex(resolved.scopeKey, resolved.targetKey, {
    relay: resolved.relay,
    account: resolved.account,
    server: resolved.server,
  });
  if (input.onTerminalError || input.onHttpSuccess || input.onDispatched || input.onRequestBackfill) {
    callbacksByKey.set(key, {
      onTerminalError: input.onTerminalError,
      onHttpSuccess: input.onHttpSuccess,
      onDispatched: input.onDispatched,
      onRequestBackfill: input.onRequestBackfill,
    });
  }

  ensureTargetWsListener(resolved.targetKey);
  invalidateScopeSnapshot(resolved.scopeKey);
  scheduleNextBackoffTimer();
  return entry;
}

export function settleReconnectOutboxEntry(
  scope: ReconnectSendScope,
  commandId: string,
  ws?: ReconnectOutboxWsClient | null,
  outcome?: ReconnectOutboxSettledOutcome,
): boolean {
  if (!commandId) return false;
  const { scopeKey } = resolveCanonicalScope(scope, ws);
  return settleEntryByKey(makeEntryKey(scopeKey, commandId), outcome);
}

export function getReconnectOutboxSettledOutcome(
  scope: ReconnectSendScope,
  commandId: string,
  ws?: ReconnectOutboxWsClient | null,
): ReconnectOutboxSettledOutcome | undefined {
  if (!commandId) return undefined;
  const { scopeKey } = resolveCanonicalScope(scope, ws);
  return settledOutcomesByEntryKey.get(makeEntryKey(scopeKey, commandId));
}

export function isReconnectOutboxEntrySettled(
  scope: ReconnectSendScope,
  commandId: string,
  ws?: ReconnectOutboxWsClient | null,
): boolean {
  return getReconnectOutboxSettledOutcome(scope, commandId, ws) !== undefined;
}

/**
 * Shared duplicate_command_id classification across timeline ACK, direct ACK,
 * and queued transport card handlers: treats duplicate_command_id as an
 * idempotent acceptance ONLY when THIS client actually retried/re-sent the
 * commandId (or already handled a duplicate_retried / accepted / echo frame).
 */
export function shouldTreatDuplicateAckAsAccepted(
  scope: ReconnectSendScope,
  commandId: string,
  ws?: ReconnectOutboxWsClient | null,
): boolean {
  if (!commandId) return false;
  const { scopeKey } = resolveCanonicalScope(scope, ws);
  const key = makeEntryKey(scopeKey, commandId);
  const entry = entriesByKey.get(key);
  if (entry) return isEntryRetriedOrAccepted(entry);
  const outcome = settledOutcomesByEntryKey.get(key);
  return outcome === 'duplicate_retried' || outcome === 'accepted' || outcome === 'echo';
}

export function hasEarlierUnsettledOutboxEntry(
  scope: ReconnectSendScope,
  commandId: string,
  ws?: ReconnectOutboxWsClient | null,
): boolean {
  const { scopeKey } = resolveCanonicalScope(scope, ws);
  const ids = commandIdsByScope.get(scopeKey);
  if (!ids || ids.length === 0) return false;
  const idx = ids.indexOf(commandId);
  return idx > 0;
}

/**
 * Called on disconnect transitions (`DAEMON_MSG.DISCONNECTED`, `connected`
 * true->false): promotes any live-WS `transportQueuedMode` sends that haven't
 * received daemon confirmation yet so empty reconnect snapshots cannot wipe
 * them and reconnect replays them verbatim.
 */
export function promoteAwaitingQueuedEntriesForTarget(
  target: ReconnectSendTarget,
  ws?: ReconnectOutboxWsClient | null,
): number {
  const targetKey = makeReconnectSendTargetKey(target, ws);
  const scopes = scopeKeysByTarget.get(targetKey);
  if (!scopes || scopes.size === 0) return 0;
  let promoted = 0;
  for (const scopeKey of scopes) {
    const ids = commandIdsByScope.get(scopeKey);
    if (!ids) continue;
    let changed = false;
    for (const id of ids) {
      const key = makeEntryKey(scopeKey, id);
      const entry = entriesByKey.get(key);
      if (!entry) continue;
      if (entry.awaitingLiveAck || !entry.everOfflineOrFailed) {
        entriesByKey.set(key, {
          ...entry,
          awaitingLiveAck: false,
          everOfflineOrFailed: true,
          ...(entry.transportQueuedMode ? { parkedByTimeline: false } : {}),
        });
        changed = true;
        promoted += 1;
      }
    }
    if (changed) invalidateScopeSnapshot(scopeKey);
  }
  if (promoted > 0) {
    ensureTargetWsListener(targetKey);
    scheduleNextBackoffTimer();
  }
  return promoted;
}

/**
 * Settle live-WS queued entries that were never exposed to a disconnect when
 * an authoritative empty queue snapshot arrives while still connected.
 */
export function settleAwaitingLiveQueuedEntriesForScope(
  scope: ReconnectSendScope,
  ws?: ReconnectOutboxWsClient | null,
): number {
  const { scopeKey } = resolveCanonicalScope(scope, ws);
  const ids = commandIdsByScope.get(scopeKey);
  if (!ids || ids.length === 0) return 0;
  let count = 0;
  for (const id of [...ids]) {
    const key = makeEntryKey(scopeKey, id);
    const entry = entriesByKey.get(key);
    if (entry && entry.transportQueuedMode && entry.awaitingLiveAck && !entry.everOfflineOrFailed) {
      if (settleEntryByKey(key, 'accepted')) count += 1;
    }
  }
  return count;
}

export function markReconnectOutboxEntryEverOfflineOrFailed(
  scope: ReconnectSendScope,
  commandId: string,
  ws?: ReconnectOutboxWsClient | null,
): void {
  if (!commandId) return;
  const { scopeKey } = resolveCanonicalScope(scope, ws);
  const key = makeEntryKey(scopeKey, commandId);
  const entry = entriesByKey.get(key);
  if (!entry || entry.everOfflineOrFailed) return;
  // Preserve inFlight / attemptGen / parkedByTimeline / nextRetryAtMs untouched
  // so recording a transient failure never unlocks an in-flight attempt or
  // disrupts an already-armed timer.
  entriesByKey.set(key, {
    ...entry,
    everOfflineOrFailed: true,
  });
  invalidateScopeSnapshot(scopeKey);
}

export function markReconnectOutboxEntryRetryable(
  scope: ReconnectSendScope,
  commandId: string,
  options?: { delayMs?: number },
  ws?: ReconnectOutboxWsClient | null,
): void {
  if (!commandId) return;
  const { scopeKey } = resolveCanonicalScope(scope, ws);
  markEntryRetryableByKey(makeEntryKey(scopeKey, commandId), options);
}

export function markReconnectOutboxEntryHttpAccepted(
  scope: ReconnectSendScope,
  commandId: string,
  ws?: ReconnectOutboxWsClient | null,
): void {
  if (!commandId) return;
  const { scopeKey } = resolveCanonicalScope(scope, ws);
  const key = makeEntryKey(scopeKey, commandId);
  const entry = entriesByKey.get(key);
  if (!entry) return;
  entriesByKey.set(key, {
    ...entry,
    inFlight: false,
    inFlightStartedAtMs: undefined,
    httpAccepted: true,
    parkedByTimeline: false,
    lastTransport: 'http',
    lastSentAtMs: Date.now(),
    nextRetryAtMs: Date.now() + RECONNECT_OUTBOX_CONFIRM_WAIT_MS,
  });
  invalidateScopeSnapshot(scopeKey);
  scheduleNextBackoffTimer();
}

export function wakeReconnectOutboxEntriesForScope(scope: ReconnectSendScope, delayMs = 0, ws?: ReconnectOutboxWsClient | null): void {
  const { scopeKey } = resolveCanonicalScope(scope, ws);
  const ids = commandIdsByScope.get(scopeKey);
  if (!ids || ids.length === 0) return;
  const targetAt = Date.now() + Math.max(0, delayMs);
  let changed = false;
  for (const id of ids) {
    const key = makeEntryKey(scopeKey, id);
    const entry = entriesByKey.get(key);
    if (!entry || entry.inFlight || entry.httpAccepted) continue;
    if (entry.parkedByTimeline || !Number.isFinite(entry.nextRetryAtMs) || entry.nextRetryAtMs > targetAt) {
      entriesByKey.set(key, { ...entry, parkedByTimeline: false, nextRetryAtMs: targetAt });
      changed = true;
    }
  }
  if (changed) {
    const { targetKey } = resolveCanonicalScope(scope, ws);
    ensureTargetWsListener(targetKey);
    invalidateScopeSnapshot(scopeKey);
    scheduleNextBackoffTimer();
  }
}

function sendViaWs(ws: ReconnectOutboxWsClient, entry: ReconnectOutboxEntry): void {
  const payload = buildPayload(entry);
  if (typeof ws.sendSessionCommandUrgent === 'function') {
    ws.sendSessionCommandUrgent('send', payload);
  } else {
    ws.sendSessionCommand('send', payload);
  }
}

function sendHttpWithFiniteTimeout(
  entry: ReconnectOutboxEntry,
  timeoutMs: number,
): Promise<void> {
  return new Promise<void>((resolve, reject) => {
    let settled = false;
    const prevAbort = activeHttpAbortByEntryKey.get(entry.entryKey);
    if (prevAbort) {
      try { prevAbort.abort(); } catch { /* ignore */ }
    }
    const controller = typeof AbortController === 'function' ? new AbortController() : undefined;
    if (controller) activeHttpAbortByEntryKey.set(entry.entryKey, controller);
    const timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      if (controller && activeHttpAbortByEntryKey.get(entry.entryKey) === controller) {
        activeHttpAbortByEntryKey.delete(entry.entryKey);
      }
      try { controller?.abort(); } catch { /* ignore */ }
      reject(new Error('HTTP send timeout'));
    }, timeoutMs);
    const pinnedAccount = entry.externalRelayOrigin
      ? undefined
      : (entry.accountPinned ? entry.accountUserId : (entry.accountUserId ?? undefined));
    void sendSessionViaHttpOptionalScope(
      entry.serverId!,
      buildPayload(entry),
      pinnedAccount,
      entry.externalRelayOrigin,
      controller?.signal,
    ).then(
      () => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        if (controller && activeHttpAbortByEntryKey.get(entry.entryKey) === controller) {
          activeHttpAbortByEntryKey.delete(entry.entryKey);
        }
        resolve();
      },
      (err) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        if (controller && activeHttpAbortByEntryKey.get(entry.entryKey) === controller) {
          activeHttpAbortByEntryKey.delete(entry.entryKey);
        }
        reject(err);
      },
    );
  });
}

export async function flushReconnectOutboxForScopeKey(
  scopeKey: string,
  options?: ReconnectOutboxFlushOptions,
): Promise<number> {
  if (flushingScopes.has(scopeKey)) return 0;
  const ids = commandIdsByScope.get(scopeKey);
  if (!ids || ids.length === 0) return 0;

  flushingScopes.add(scopeKey);
  let dispatchedCount = 0;
  try {
    const orderedIds = [...ids];
    const now = Date.now();
    const force = options?.force === true;

    for (const commandId of orderedIds) {
      if (dispatchedCount >= RECONNECT_OUTBOX_FLUSH_BATCH_SIZE) {
        // Yield between bounded batches without evicting any unacked entry.
        // If this flush was forced (e.g. reconnect), unpark all remaining
        // entries in this scope so subsequent batches drain promptly.
        const remainingIdx = orderedIds.indexOf(commandId);
        for (let i = Math.max(0, remainingIdx); i < orderedIds.length; i += 1) {
          const remKey = makeEntryKey(scopeKey, orderedIds[i]!);
          const rem = entriesByKey.get(remKey);
          if (!rem) continue;
          if (i === remainingIdx) {
            entriesByKey.set(remKey, {
              ...rem,
              parkedByTimeline: false,
              nextRetryAtMs: Date.now() + RECONNECT_OUTBOX_BATCH_YIELD_MS,
            });
          } else if (force && rem.parkedByTimeline) {
            entriesByKey.set(remKey, {
              ...rem,
              parkedByTimeline: false,
              nextRetryAtMs: Date.now() + RECONNECT_OUTBOX_BATCH_YIELD_MS,
            });
          }
        }
        break;
      }

      const key = makeEntryKey(scopeKey, commandId);
      const entry = entriesByKey.get(key);
      if (!entry) continue;
      if (entry.inFlight) break;
      if (!force && entry.parkedByTimeline) break;
      if (!force && entry.httpAccepted && entry.nextRetryAtMs > now + 10) break;
      if (!force && entry.nextRetryAtMs > now + 10) break;

      const candidateWs = options?.ws !== undefined ? options.ws : targetWsByKey.get(entry.targetKey);
      const wsMatches = wsStrictlyMatchesEntry(candidateWs, entry);
      const entryCallbacks = callbacksByKey.get(key);

      // 1. Connected WebSocket matching exact (relay, account, server): send FIFO in bounded batches.
      if (!options?.preferHttp && wsMatches && candidateWs) {
        const myGen = entry.attemptGen + 1;
        const nextDispatchedCount = entry.dispatchedCount + 1;
        entriesByKey.set(key, {
          ...entry,
          attemptGen: myGen,
          dispatchedCount: nextDispatchedCount,
          ...(nextDispatchedCount >= 2 ? { retryAttempted: true } : {}),
          inFlight: true,
          inFlightStartedAtMs: Date.now(),
          lastTransport: 'ws',
          lastSentAtMs: Date.now(),
          parkedByTimeline: false,
        });
        try {
          sendViaWs(candidateWs, entry);
          const current = entriesByKey.get(key);
          if (current && current.attemptGen === myGen) {
            const isCallerOwned = options?.keepParkedCommandId === commandId;
            // NEVER leave an unconfirmed WS write with nextRetryAtMs = Infinity
            // or park sibling entries in the same batch: even caller-owned writes
            // get a finite safety-net wake deadline (RECONNECT_OUTBOX_CONFIRM_WAIT_MS).
            entriesByKey.set(key, {
              ...current,
              inFlight: false,
              inFlightStartedAtMs: undefined,
              httpAccepted: false,
              attempts: current.attempts + 1,
              parkedByTimeline: false,
              nextRetryAtMs: Date.now() + (
                isCallerOwned
                  ? RECONNECT_OUTBOX_CONFIRM_WAIT_MS
                  : backoffDelayForAttempt(current.attempts)
              ),
            });
          }
          invalidateScopeSnapshot(scopeKey);
          dispatchedCount += 1;
          entryCallbacks?.onDispatched?.(commandId, 'ws');
          continue;
        } catch (err) {
          if (isTerminalSessionSendError(err)) {
            handleTargetTerminalError(entry, err);
            continue;
          }
          const current = entriesByKey.get(key);
          if (current && current.attemptGen === myGen) {
            entriesByKey.set(key, { ...current, inFlight: false, inFlightStartedAtMs: undefined });
          }
        }
      }

      // 2. Disconnected / reconnecting HTTP fallback: strictly FIFO head-only, finite timeout.
      if (options?.wsOnly || !entry.serverId || isBrowserOffline()) {
        const current = entriesByKey.get(key);
        if (current) {
          entriesByKey.set(key, {
            ...current,
            inFlight: false,
            inFlightStartedAtMs: undefined,
            attempts: current.attempts + 1,
            nextRetryAtMs: Date.now() + backoffDelayForAttempt(current.attempts),
          });
          invalidateScopeSnapshot(scopeKey);
        }
        break;
      }

      const myGen = entry.attemptGen + 1;
      const nextDispatchedCountHttp = entry.dispatchedCount + 1;
      entriesByKey.set(key, {
        ...entry,
        attemptGen: myGen,
        dispatchedCount: nextDispatchedCountHttp,
        ...(nextDispatchedCountHttp >= 2 ? { retryAttempted: true } : {}),
        inFlight: true,
        inFlightStartedAtMs: Date.now(),
        lastTransport: 'http',
        lastSentAtMs: Date.now(),
        parkedByTimeline: false,
      });
      invalidateScopeSnapshot(scopeKey);
      try {
        await sendHttpWithFiniteTimeout(entry, RECONNECT_OUTBOX_HTTP_REQUEST_TIMEOUT_MS);
        const current = entriesByKey.get(key);
        if (current && current.attemptGen === myGen) {
          entriesByKey.set(key, {
            ...current,
            inFlight: false,
            inFlightStartedAtMs: undefined,
            httpAccepted: true,
            lastTransport: 'http',
            lastSentAtMs: Date.now(),
            nextRetryAtMs: Date.now() + RECONNECT_OUTBOX_CONFIRM_WAIT_MS,
          });
          invalidateScopeSnapshot(scopeKey);
          dispatchedCount += 1;
          entryCallbacks?.onDispatched?.(commandId, 'http');
          entryCallbacks?.onHttpSuccess?.(commandId);
        }
        // Keep FIFO head-of-line order until daemon confirms HTTP-accepted head or confirm timer expires.
        break;
      } catch (httpErr) {
        const current = entriesByKey.get(key);
        if (!current || current.attemptGen !== myGen) break;
        if (isTerminalSessionSendError(httpErr)) {
          handleTargetTerminalError(current, httpErr);
          continue;
        }
        markEntryRetryableByKey(key);
        break;
      }
    }
  } finally {
    flushingScopes.delete(scopeKey);
    scheduleNextBackoffTimer();
  }
  return dispatchedCount;
}

export async function flushReconnectOutboxForScope(
  scope: ReconnectSendScope,
  options?: ReconnectOutboxFlushOptions,
): Promise<number> {
  const { scopeKey, targetKey } = resolveCanonicalScope(scope, options?.ws);
  if (options?.ws) {
    const prevWs = targetWsByKey.get(targetKey);
    if (prevWs !== options.ws) {
      detachTargetWsListener(targetKey);
      targetWsByKey.set(targetKey, options.ws);
    }
    ensureTargetWsListener(targetKey);
  }
  return flushReconnectOutboxForScopeKey(scopeKey, options);
}

/**
 * Flush ALL pending scopes matching the EXACT `(externalRelayOrigin, accountUserId, serverId)`
 * target (ZERO wildcard cross-account or cross-relay flushing).
 */
export async function flushReconnectOutboxForTarget(
  target: ReconnectSendTarget,
  options?: ReconnectOutboxFlushOptions,
): Promise<number> {
  const targetKey = makeReconnectSendTargetKey(target, options?.ws);
  if (options?.ws) {
    const prevWs = targetWsByKey.get(targetKey);
    if (prevWs !== options.ws) {
      detachTargetWsListener(targetKey);
      targetWsByKey.set(targetKey, options.ws);
    }
    ensureTargetWsListener(targetKey);
  }
  const scopes = scopeKeysByTarget.get(targetKey);
  if (!scopes || scopes.size === 0) return 0;
  let total = 0;
  for (const scopeKey of [...scopes]) {
    total += await flushReconnectOutboxForScopeKey(scopeKey, options);
  }
  return total;
}

/**
 * Coalesce rapid back-to-back reconnect / probe_recovered / daemon.online /
 * browser online notifications for the same target into ONE FIFO flush pass.
 */
export function scheduleCoalescedTargetFlush(
  targetOrKey: ReconnectSendTarget | string,
  options?: ReconnectOutboxFlushOptions,
): void {
  const targetKey = typeof targetOrKey === 'string'
    ? targetOrKey
    : makeReconnectSendTargetKey(targetOrKey, options?.ws);
  if (options?.ws) {
    const prevWs = targetWsByKey.get(targetKey);
    if (prevWs !== options.ws) {
      detachTargetWsListener(targetKey);
      targetWsByKey.set(targetKey, options.ws);
    }
    ensureTargetWsListener(targetKey);
  }
  if (pendingCoalescedTargetTimers.has(targetKey)) return;
  const timer = setTimeout(() => {
    pendingCoalescedTargetTimers.delete(targetKey);
    const scopes = scopeKeysByTarget.get(targetKey);
    if (!scopes) return;
    const ws = options?.ws !== undefined ? options.ws : targetWsByKey.get(targetKey);
    for (const scopeKey of [...scopes]) {
      void flushReconnectOutboxForScopeKey(scopeKey, { force: options?.force ?? true, ws });
    }
  }, RECONNECT_OUTBOX_FLUSH_COALESCE_MS);
  pendingCoalescedTargetTimers.set(targetKey, timer);
}

/** Test-only helper to clear global module state between isolated test cases. */
export function resetReconnectOutboxForTests(): void {
  clearBackoffTimer();
  for (const timer of pendingCoalescedTargetTimers.values()) clearTimeout(timer);
  pendingCoalescedTargetTimers.clear();
  for (const targetKey of [...targetWsUnsubByKey.keys()]) detachTargetWsListener(targetKey);
  entriesByKey.clear();
  commandIdsByScope.clear();
  callbacksByKey.clear();
  scopeSnapshotCache.clear();
  scopeListeners.clear();
  scopeKeysByTarget.clear();
  mountedScopeCounts.clear();
  settledOutcomesByEntryKey.clear();
  for (const ctrl of activeHttpAbortByEntryKey.values()) {
    try { ctrl.abort(); } catch { /* ignore */ }
  }
  activeHttpAbortByEntryKey.clear();
  targetMetaByKey.clear();
  targetWsByKey.clear();
  targetBackgroundTerminalHandlers.clear();
  flushingScopes.clear();
  nextEnqueuedSeq = 1;
  detachOnlineListenerIfIdle();
}
