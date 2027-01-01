import { CHAT_MESSAGE_ORIGINS } from '../../shared/chat-message-origin.js';
import {
  QUICK_COLLAB_API_PATH,
  QUICK_COLLAB_LIMITS,
  QUICK_COLLAB_TIMELINE_EVENTS,
  QUICK_COLLAB_WS_MSG,
  buildQuickCollabGroupRosterPreamble,
  buildQuickCollabInboundText,
  buildQuickCollabOriginMirrorBanner,
  clampUtf8Chars,
  computeQuickCollabRosterFingerprint,
  parseQuickCollabMirrorPayload,
  resolveQuickCollabMainSessionDisplayName,
  type QuickCollabAgentsUpdatedFrame,
  type QuickCollabDeliverFrame,
  type QuickCollabDeliverPayload,
  type QuickCollabMirrorContext,
  type QuickCollabOutboundFrame,
  type QuickCollabRosterMember,
  type QuickCollabThreadClosedFrame,
} from '../../shared/quick-collab-agents.js';
import {
  QuickCollabClientError,
  callQuickCollabMcpApi,
  quickCollabMcpAdd,
  quickCollabMcpList,
  quickCollabMcpRemove,
  quickCollabMcpSend,
} from './quick-collab-mcp-client.js';
export {
  QuickCollabClientError,
  callQuickCollabMcpApi,
  quickCollabMcpAdd,
  quickCollabMcpList,
  quickCollabMcpRemove,
  quickCollabMcpSend,
};
import { createSendDispatchId, deterministicSendMessageId } from '../../shared/send-message-id.js';
import { getSession as defaultGetSession, type SessionRecord } from '../store/session-store.js';
import logger from '../util/logger.js';
import { hasPotentialLocalAttachmentRefs, relayCollabSendAttachments } from './collab-attachment-relay.js';
import { collabSendMessage as clientCollabSendMessage, type CollabSendParams } from './collab-client.js';
import type { finalizeDirectUploadedFile } from './file-transfer-handler.js';
import type {
  fetchFileFromMachine as clientFetchFileFromMachine,
  sendFileToMachine as clientSendFileToMachine,
} from './machine-file-client.js';
import { loadDaemonCredential, type DaemonCredential } from './machine-mcp-deps.js';
import { materializeQuickCollabInboundAttachments } from './quick-collab-inbound-attachments.js';
import { drainPendingQuickCollabMessagesFromServer } from './quick-collab-pending-drain.js';
import { resolveDaemonServerAuthHeaders, type RefreshSharedMachineAuthorityFn } from './shared-machine-authority.js';
import type { ServerLink } from './server-link.js';
import {
  dispatchSessionMessage,
  type SessionDispatchMessageOptions,
  type SessionDispatchMessageResult,
} from './session-dispatch.js';
import { setQuickCollabResendRestoreHook } from './transport-resend-queue.js';
import {
  setQuickCollabMirrorRuntimeHooks,
  setQuickCollabRosterInvalidator,
} from '../agent/transport-session-runtime.js';
import {
  readProcessSharedMachineActivityEpoch,
  readTimelineEventActivityEpoch,
} from './shared-machine-authority-context.js';
import { timelineEmitter } from './timeline-emitter.js';
import type { TimelineEvent } from './timeline-event.js';
import {
  __resetQuickCollabHostContextForTests,
  markQuickCollabHostActivitySeen,
  recordQuickCollabHostOutbound,
  recordQuickCollabHostReply,
} from './quick-collab-host-context.js';
import {
  invalidateQuickCollabTargetHostContext,
  prepareQuickCollabTargetHostContext,
  trySteerBusyHostForQuickCollabOutbound,
  type QuickCollabHostSteeringRuntime,
} from './quick-collab-target-context.js';
import { getTransportRuntime as defaultGetTransportRuntime } from '../agent/session-manager.js';

const DEFAULT_HTTP_TIMEOUT_MS = 10_000;
const MAX_SEEN_DELIVERIES = 2_000;

export interface QuickCollabDaemonDeps {
  getSession?: (name: string) => SessionRecord | null | undefined;
  getTransportRuntime?: (name: string) => QuickCollabHostSteeringRuntime | undefined;
  dispatchMessage?: (
    target: SessionRecord,
    text: string,
    opts: SessionDispatchMessageOptions,
  ) => Promise<SessionDispatchMessageResult | unknown> | SessionDispatchMessageResult | unknown;
  emitTimeline?: (
    sessionId: string,
    type: typeof QUICK_COLLAB_TIMELINE_EVENTS.OUTBOUND | typeof QUICK_COLLAB_TIMELINE_EVENTS.REPLY,
    payload: Record<string, unknown>,
    meta?: { source: 'daemon'; confidence: 'high'; eventId?: string },
  ) => unknown;
  loadCredential?: () => Promise<DaemonCredential | null>;
  sendFileToMachine?: typeof clientSendFileToMachine;
  sendCollabFollowUp?: (params: CollabSendParams) => Promise<unknown>;
  fetchFileFromMachine?: typeof clientFetchFileFromMachine;
  finalizeInboundUpload?: typeof finalizeDirectUploadedFile;
  prepareInboundDestination?: (safeName: string, storageId: string) => Promise<string>;
  allowedFileCheck?: (sourcePath: string) => Promise<{ path: string } | string | null>;
  loadSharedMachineAuthority?: () => Promise<string | null>;
  refreshSharedMachineAuthority?: RefreshSharedMachineAuthorityFn;
  readActivityEpoch?: (sessionId: string) => number | null | undefined;
  fetchImpl?: typeof fetch;
  now?: () => number;
  retryDelayMs?: number;
  mirrorRetryDelaysMs?: readonly number[];
}

const MIRROR_REPLY_RETRY_DELAYS_MS = [500, 1_500, 4_000, 10_000, 30_000] as const;

interface PendingMirrorReplyRetry {
  entry: PendingMirrorEntry;
  replyText: string;
  attempt: number;
  timer: ReturnType<typeof setTimeout> | null;
}

interface PendingMirrorEntry extends QuickCollabMirrorContext {
  dispatchMessageId: string;
  latestReplyText: string;
  enqueuedAt: number;
}

// Waiting mirrors keyed by exact deterministic dispatchMessageId (queued, turn not started yet).
const waitingMirrorsByDispatchId = new Map<string, PendingMirrorEntry>();
// Currently executing quick-collab mirror entries per session (supports back-to-back/coalesced deliveries in one turn).
const activeMirrorsBySession = new Map<string, PendingMirrorEntry[]>();
// Sessions driven directly by TransportSessionRuntime turn-boundary hooks (immune to mixed-batch user.message clearing and idle-less back-to-back turns).
const transportManagedSessions = new Set<string>();
// Bounded retry queue for completed /mirror-reply POSTs that hit transient 5xx/timeout/network failures.
const pendingMirrorReplyRetries = new Map<string, PendingMirrorReplyRetry>();
// Per-messageId delivery barrier so async background attachment follow-ups wait
// until the main /mirror-reply is confirmed (and abort on terminal failure/expiry).
const mirrorReplyBarriers = new Map<string, { promise: Promise<boolean>; resolve: (ok: boolean) => void; settled: boolean }>();

function getOrCreateMirrorReplyBarrier(messageId: string): { promise: Promise<boolean>; resolve: (ok: boolean) => void; settled: boolean } {
  const existing = mirrorReplyBarriers.get(messageId);
  if (existing) return existing;
  let resolve!: (ok: boolean) => void;
  const promise = new Promise<boolean>((r) => { resolve = r; });
  const entry = { promise, resolve, settled: false };
  mirrorReplyBarriers.set(messageId, entry);
  return entry;
}

function settleMirrorReplyBarrier(messageId: string, ok: boolean): void {
  const barrier = mirrorReplyBarriers.get(messageId);
  if (!barrier || barrier.settled) return;
  barrier.settled = true;
  mirrorReplyBarriers.delete(messageId);
  barrier.resolve(ok);
}

function clearMirrorReplyRetry(messageId: string): void {
  const existing = pendingMirrorReplyRetries.get(messageId);
  if (!existing) return;
  if (existing.timer) clearTimeout(existing.timer);
  pendingMirrorReplyRetries.delete(messageId);
}

function clearAllMirrorReplyRetries(): void {
  for (const entry of pendingMirrorReplyRetries.values()) {
    if (entry.timer) clearTimeout(entry.timer);
  }
  pendingMirrorReplyRetries.clear();
  for (const id of [...mirrorReplyBarriers.keys()]) {
    settleMirrorReplyBarrier(id, false);
  }
}

function pruneMirrorReplyRetries(now: number): void {
  for (const [id, retry] of pendingMirrorReplyRetries) {
    if (retry.entry.expiresAt <= now) {
      if (retry.timer) clearTimeout(retry.timer);
      pendingMirrorReplyRetries.delete(id);
      settleMirrorReplyBarrier(id, false);
    }
  }
  while (pendingMirrorReplyRetries.size > QUICK_COLLAB_LIMITS.MAX_PENDING_MIRRORS) {
    const oldest = pendingMirrorReplyRetries.keys().next().value;
    if (oldest === undefined) break;
    clearMirrorReplyRetry(oldest);
    settleMirrorReplyBarrier(oldest, false);
  }
}

export function getPendingMirrorReplyRetryCount(): number {
  return pendingMirrorReplyRetries.size;
}
// Accepted deliveries (ACK allowed on replay).
const seenDeliveries = new Map<string, number>();
// Deliveries currently awaiting dispatchMessage() settlement (replay must NOT ACK yet).
const inFlightDeliveries = new Set<string>();
// Bounded cache of thread IDs observed closed via THREAD_CLOSED or atomic claim rejection.
const MAX_CLOSED_THREADS = 2_000;
const closedThreadIds = new Set<string>();
// Single deduplicated retry timer to recover expired leases online without requiring WS reconnect.
let onlinePendingDrainRetryTimer: ReturnType<typeof setTimeout> | null = null;

function scheduleOnlinePendingDrainRetry(deps?: QuickCollabDaemonDeps): void {
  if (onlinePendingDrainRetryTimer) return;
  const delayMs = deps?.retryDelayMs ?? (QUICK_COLLAB_LIMITS.CLAIM_LEASE_MS + 1_000);
  onlinePendingDrainRetryTimer = setTimeout(() => {
    onlinePendingDrainRetryTimer = null;
    void drainPendingQuickCollabMessages(deps).catch(() => {});
  }, Math.max(0, delayMs));
  onlinePendingDrainRetryTimer.unref?.();
}

export function clearOnlinePendingDrainRetryTimerForTests(): void {
  if (!onlinePendingDrainRetryTimer) return;
  clearTimeout(onlinePendingDrainRetryTimer);
  onlinePendingDrainRetryTimer = null;
}

function rememberClosedThread(threadId: string): void {
  if (!threadId) return;
  closedThreadIds.add(threadId);
  while (closedThreadIds.size > MAX_CLOSED_THREADS) {
    const oldest = closedThreadIds.values().next().value;
    if (oldest === undefined) break;
    closedThreadIds.delete(oldest);
  }
}

interface HostRosterCacheEntry {
  serverId: string;
  hostLabel?: string;
  members: QuickCollabRosterMember[];
  activeThreadId?: string;
  updatedAt: number;
}
// Synchronous host roster cache so host turns get <imcodes-group-roster> on init/change with zero ack latency.
const hostRosterCache = new Map<string, HostRosterCacheEntry>();
const hostRosterRefreshInFlight = new Set<string>();
const MAX_ROSTER_FINGERPRINT_ENTRIES = 512;
const lastSentHostRosterFingerprint = new Map<string, string>();
const lastSentTargetRosterFingerprint = new Map<string, string>();

function setBoundedFingerprint(map: Map<string, string>, key: string, value: string): void {
  if (map.has(key)) map.delete(key);
  map.set(key, value);
  while (map.size > MAX_ROSTER_FINGERPRINT_ENTRIES) {
    const oldest = map.keys().next().value;
    if (oldest === undefined) break;
    map.delete(oldest);
  }
}

function clearFingerprintsForSession(map: Map<string, string>, sessionKey: string): void {
  const prefix = `${sessionKey}\0`;
  for (const key of [...map.keys()]) {
    if (key.startsWith(prefix)) map.delete(key);
  }
}

/** Invalidate cached change-only roster fingerprints and target host-context dedup state (e.g. after session restart/compaction). */
export function invalidateQuickCollabRosterFingerprints(sessionKey?: string): void {
  invalidateQuickCollabTargetHostContext(sessionKey);
  if (!sessionKey) {
    lastSentHostRosterFingerprint.clear();
    lastSentTargetRosterFingerprint.clear();
    return;
  }
  clearFingerprintsForSession(lastSentHostRosterFingerprint, sessionKey);
  clearFingerprintsForSession(lastSentTargetRosterFingerprint, sessionKey);
}

// Register immediately so in-place compaction / reset / restart inside
// TransportSessionRuntime invalidates both host and target roster fingerprints,
// and SDK turns bind/settle quick-collab mirrors on exact turn boundaries.
setQuickCollabRosterInvalidator((sessionKey) => {
  invalidateQuickCollabRosterFingerprints(sessionKey);
});
let mirrorHookDepsOverride: QuickCollabDaemonDeps | undefined;

export function setQuickCollabMirrorHookDepsForTests(deps?: QuickCollabDaemonDeps): void {
  mirrorHookDepsOverride = deps;
}

setQuickCollabMirrorRuntimeHooks({
  onTurnBound: (sessionKey, ids, opts) => {
    bindQuickCollabMirrorBatch(sessionKey, ids, opts, (mirrorHookDepsOverride?.now ?? Date.now)());
  },
  onTurnComplete: (sessionKey, ids, finalReplyText) => {
    settleQuickCollabMirrorBatch(sessionKey, ids, finalReplyText, mirrorHookDepsOverride);
  },
  onTurnFailed: (sessionKey) => {
    activeMirrorsBySession.delete(sessionKey);
    transportManagedSessions.delete(sessionKey);
  },
});

function pruneSeen(now: number): void {
  for (const [id, exp] of seenDeliveries) {
    if (exp <= now) seenDeliveries.delete(id);
  }
  while (seenDeliveries.size > MAX_SEEN_DELIVERIES) {
    const oldest = seenDeliveries.keys().next().value;
    if (oldest === undefined) break;
    seenDeliveries.delete(oldest);
  }
}

function countActiveMirrors(): number {
  let count = 0;
  for (const list of activeMirrorsBySession.values()) count += list.length;
  return count;
}

function prunePendingMirrors(now: number): void {
  for (const [dispatchId, entry] of waitingMirrorsByDispatchId) {
    if (entry.expiresAt <= now) waitingMirrorsByDispatchId.delete(dispatchId);
  }
  for (const [sessionKey, list] of activeMirrorsBySession) {
    const alive = list.filter((entry) => entry.expiresAt > now);
    if (alive.length === 0) {
      activeMirrorsBySession.delete(sessionKey);
    } else if (alive.length !== list.length) {
      activeMirrorsBySession.set(sessionKey, alive);
    }
  }
  let total = waitingMirrorsByDispatchId.size + countActiveMirrors();
  while (total > QUICK_COLLAB_LIMITS.MAX_PENDING_MIRRORS) {
    let oldestWaitingKey: string | null = null;
    let oldestWaitingTs = Infinity;
    for (const [dispatchId, entry] of waitingMirrorsByDispatchId) {
      if (entry.enqueuedAt < oldestWaitingTs) {
        oldestWaitingTs = entry.enqueuedAt;
        oldestWaitingKey = dispatchId;
      }
    }
    if (oldestWaitingKey) {
      waitingMirrorsByDispatchId.delete(oldestWaitingKey);
      total -= 1;
      continue;
    }
    let oldestActiveSession: string | null = null;
    let oldestActiveIdx = -1;
    let oldestActiveTs = Infinity;
    for (const [sessionKey, list] of activeMirrorsBySession) {
      for (let i = 0; i < list.length; i += 1) {
        const entry = list[i]!;
        if (entry.enqueuedAt < oldestActiveTs) {
          oldestActiveTs = entry.enqueuedAt;
          oldestActiveSession = sessionKey;
          oldestActiveIdx = i;
        }
      }
    }
    if (!oldestActiveSession || oldestActiveIdx < 0) break;
    const list = activeMirrorsBySession.get(oldestActiveSession);
    if (!list) break;
    list.splice(oldestActiveIdx, 1);
    if (list.length === 0) activeMirrorsBySession.delete(oldestActiveSession);
    total -= 1;
  }
}

export function __resetQuickCollabDaemonStateForTests(): void {
  waitingMirrorsByDispatchId.clear();
  activeMirrorsBySession.clear();
  transportManagedSessions.clear();
  clearAllMirrorReplyRetries();
  mirrorHookDepsOverride = undefined;
  seenDeliveries.clear();
  inFlightDeliveries.clear();
  closedThreadIds.clear();
  clearOnlinePendingDrainRetryTimerForTests();
  hostRosterCache.clear();
  hostRosterRefreshInFlight.clear();
  lastSentHostRosterFingerprint.clear();
  lastSentTargetRosterFingerprint.clear();
  __resetQuickCollabHostContextForTests();
  ensureQuickCollabResendRestoreHook();
}

export function updateQuickCollabHostRosterCache(
  sessionKey: string,
  entry: {
    serverId: string;
    hostLabel?: string;
    members?: QuickCollabRosterMember[];
    activeThreadId?: string | null;
  },
  now = Date.now(),
): void {
  if (!sessionKey) return;
  const prev = hostRosterCache.get(sessionKey);
  const nextMembers = entry.members ?? prev?.members ?? [];
  const nextActiveThreadId = entry.activeThreadId === null
    ? undefined
    : entry.activeThreadId ?? prev?.activeThreadId;
  const rawNextLabel = entry.hostLabel ?? prev?.hostLabel;
  const isRawKeyLabel = (v: string | undefined): boolean => !v || v === sessionKey || (!v.startsWith('deck_sub_') && /^deck_.+_brain$/.test(v));
  const resolvedStoredLabel = isRawKeyLabel(rawNextLabel) ? undefined : rawNextLabel;
  hostRosterCache.set(sessionKey, {
    serverId: entry.serverId || prev?.serverId || '',
    ...(resolvedStoredLabel ? { hostLabel: resolvedStoredLabel } : {}),
    members: nextMembers,
    ...(nextActiveThreadId ? { activeThreadId: nextActiveThreadId } : {}),
    updatedAt: now,
  });
}

export function getActiveQuickCollabThreadId(sessionKey: string): string | undefined {
  return hostRosterCache.get(sessionKey)?.activeThreadId;
}

export interface PreparedQuickCollabHostRosterPreamble {
  text: string;
  /** Call ONLY after the message carrying `text` is confirmed accepted/enqueued/delivered. */
  commit: () => void;
}

/**
 * Prepare a change-only host `<imcodes-group-roster>` preamble WITHOUT marking
 * it as sent yet. Callers must invoke `commit()` only once the send/enqueue succeeds.
 */
export function prepareQuickCollabHostRosterPreamble(
  sessionKey: string,
  runtimeEpoch?: string,
  displayOverride?: { label?: string | null; projectName?: string | null },
): PreparedQuickCollabHostRosterPreamble | undefined {
  const entry = hostRosterCache.get(sessionKey);
  if (!entry || entry.members.length === 0 || !entry.serverId) return undefined;
  const hostInfo = {
    serverId: entry.serverId,
    sessionKey,
    alias: resolveQuickCollabMainSessionDisplayName(
      sessionKey,
      displayOverride?.label ?? entry.hostLabel,
      displayOverride?.projectName,
    ),
  };
  const opts = { threadId: entry.activeThreadId, isHost: true as const };
  const fp = computeQuickCollabRosterFingerprint(hostInfo, entry.members, opts);
  const fpKey = `${sessionKey}\0${runtimeEpoch ?? ''}`;
  if (lastSentHostRosterFingerprint.get(fpKey) === fp) return undefined;
  return {
    text: buildQuickCollabGroupRosterPreamble(hostInfo, entry.members, opts),
    commit: () => {
      setBoundedFingerprint(lastSentHostRosterFingerprint, fpKey, fp);
    },
  };
}

/** Read-only peek of the change-only host roster preamble (does not commit fingerprint). */
export function getCachedQuickCollabHostRosterPreamble(
  sessionKey: string,
  runtimeEpoch?: string,
  displayOverride?: { label?: string | null; projectName?: string | null },
): string | undefined {
  return prepareQuickCollabHostRosterPreamble(sessionKey, runtimeEpoch, displayOverride)?.text;
}

/** Refresh a host window's cached group roster asynchronously (never blocks session.send). */
export async function refreshQuickCollabHostRosterCache(
  hostSessionKey: string,
  deps?: QuickCollabDaemonDeps & { sharedMachineAuthority?: string | null },
): Promise<boolean> {
  if (!hostSessionKey || hostRosterRefreshInFlight.has(hostSessionKey)) return false;
  hostRosterRefreshInFlight.add(hostSessionKey);
  try {
    const loadCred = deps?.loadCredential ?? loadDaemonCredential;
    const cred = await loadCred();
    if (!cred?.serverId) return false;
    const res = await quickCollabMcpList({ hostSessionKey }, deps);
    const members: QuickCollabRosterMember[] = res.agents
      .filter((a) => !a.missing)
      .map((a) => ({
        serverId: a.targetServerId,
        serverName: a.serverName,
        sessionKey: a.targetSessionKey,
        kind: a.targetKind,
        alias: a.effectiveAlias,
        online: a.online,
      }));
    const hostRec = (deps?.getSession ?? defaultGetSession)(hostSessionKey);
    updateQuickCollabHostRosterCache(
      hostSessionKey,
      {
        serverId: cred.serverId,
        hostLabel: resolveQuickCollabMainSessionDisplayName(hostSessionKey, hostRec?.label, hostRec?.projectName),
        members,
      },
      (deps?.now ?? Date.now)(),
    );
    return true;
  } catch (err) {
    logger.debug({ err, hostSessionKey }, 'Quick-collab host roster cache refresh failed');
    return false;
  } finally {
    hostRosterRefreshInFlight.delete(hostSessionKey);
  }
}

export function handleQuickCollabAgentsUpdatedFrame(
  msg: unknown,
  deps?: QuickCollabDaemonDeps,
): boolean {
  if (!msg || typeof msg !== 'object' || Array.isArray(msg)) return false;
  const frame = msg as Partial<QuickCollabAgentsUpdatedFrame>;
  if (!frame.hostSessionKey || !frame.hostServerId) return false;
  if (frame.count === 0) {
    const prev = hostRosterCache.get(frame.hostSessionKey);
    hostRosterCache.set(frame.hostSessionKey, {
      serverId: frame.hostServerId,
      ...(prev?.hostLabel ? { hostLabel: prev.hostLabel } : {}),
      members: [],
      ...(prev?.activeThreadId ? { activeThreadId: prev.activeThreadId } : {}),
      updatedAt: (deps?.now ?? Date.now)(),
    });
    clearFingerprintsForSession(lastSentHostRosterFingerprint, frame.hostSessionKey);
    return true;
  }
  void refreshQuickCollabHostRosterCache(frame.hostSessionKey, deps);
  return true;
}

export function handleQuickCollabThreadClosedFrame(
  msg: unknown,
  deps?: QuickCollabDaemonDeps,
): boolean {
  if (!msg || typeof msg !== 'object' || Array.isArray(msg)) return false;
  const frame = msg as Partial<QuickCollabThreadClosedFrame>;
  if (!frame.threadId || !frame.hostSessionKey) return false;
  rememberClosedThread(frame.threadId);
  const prev = hostRosterCache.get(frame.hostSessionKey);
  if (prev && prev.activeThreadId === frame.threadId) {
    updateQuickCollabHostRosterCache(
      frame.hostSessionKey,
      { serverId: prev.serverId || frame.hostServerId || '', activeThreadId: null },
      (deps?.now ?? Date.now)(),
    );
  }
  return true;
}

export async function closeQuickCollabThreadHttp(
  threadId: string,
  closedReason: string,
  deps?: QuickCollabDaemonDeps,
  hostSessionKey?: string,
): Promise<boolean> {
  if (!threadId) return false;
  return postDaemonQuickCollabJson(
    `/threads/${encodeURIComponent(threadId)}/close`,
    {
      closedReason,
      ...(hostSessionKey ? { hostSessionKey } : {}),
    },
    deps,
  );
}

export function ensureQuickCollabResendRestoreHook(): void {
  setQuickCollabResendRestoreHook((sessionKey, dispatchMessageId, mirror) => {
    registerWaitingQuickCollabMirror(sessionKey, dispatchMessageId, mirror);
  });
}

// Register immediately so durable transport queue rehydration on daemon restart
// restores pending quick-collab reply mirrors before any queued message drains.
ensureQuickCollabResendRestoreHook();

export function quickCollabDispatchMessageId(messageId: string): string {
  return deterministicSendMessageId(`quick_collab:${messageId}`);
}

export function registerWaitingQuickCollabMirror(
  sessionKey: string,
  dispatchMessageId: string,
  context: QuickCollabMirrorContext,
  now = Date.now(),
): void {
  if (!sessionKey || !dispatchMessageId || context.hopCount !== 1) return;
  prunePendingMirrors(now);
  if (
    waitingMirrorsByDispatchId.has(dispatchMessageId)
    || activeMirrorsBySession.get(sessionKey)?.some((e) => e.dispatchMessageId === dispatchMessageId)
  ) {
    return;
  }
  waitingMirrorsByDispatchId.set(dispatchMessageId, {
    ...context,
    dispatchMessageId,
    hopCount: 1,
    latestReplyText: '',
    enqueuedAt: now,
  });
}

/** Back-compat helper registering a waiting mirror keyed by deterministic dispatchMessageId. */
export function recordPendingQuickCollabMirror(
  sessionKey: string,
  context: QuickCollabMirrorContext,
  now = Date.now(),
): string {
  const dispatchMessageId = quickCollabDispatchMessageId(context.messageId);
  registerWaitingQuickCollabMirror(sessionKey, dispatchMessageId, context, now);
  return dispatchMessageId;
}

/**
 * Bind a queued quick-collab mirror strictly to the turn that just began
 * executing on `sessionKey`. Idempotent if `onProcessDelivered` and
 * `user.message` both fire for the same `dispatchMessageId`.
 */
export function activateQuickCollabMirrorTurn(
  sessionKey: string,
  dispatchMessageId: string,
  now = Date.now(),
): boolean {
  if (!sessionKey || !dispatchMessageId) return false;
  prunePendingMirrors(now);
  const currentActive = activeMirrorsBySession.get(sessionKey);
  if (currentActive?.some((e) => e.dispatchMessageId === dispatchMessageId)) {
    return true;
  }
  const waiting = waitingMirrorsByDispatchId.get(dispatchMessageId);
  if (!waiting || waiting.targetSessionKey !== sessionKey) {
    return false;
  }
  waitingMirrorsByDispatchId.delete(dispatchMessageId);
  if (currentActive) {
    currentActive.push(waiting);
  } else {
    activeMirrorsBySession.set(sessionKey, [waiting]);
  }
  return true;
}

export function cancelWaitingQuickCollabMirror(
  dispatchMessageId: string,
  sessionKey?: string,
  alsoClearActive = false,
): void {
  waitingMirrorsByDispatchId.delete(dispatchMessageId);
  if (alsoClearActive && sessionKey) {
    const list = activeMirrorsBySession.get(sessionKey);
    if (list) {
      const next = list.filter((e) => e.dispatchMessageId !== dispatchMessageId);
      if (next.length === 0) {
        activeMirrorsBySession.delete(sessionKey);
      } else if (next.length !== list.length) {
        activeMirrorsBySession.set(sessionKey, next);
      }
    }
  }
}

export function getPendingQuickCollabMirrorCount(sessionKey?: string): number {
  if (!sessionKey) {
    return waitingMirrorsByDispatchId.size + countActiveMirrors();
  }
  let total = activeMirrorsBySession.get(sessionKey)?.length ?? 0;
  for (const entry of waitingMirrorsByDispatchId.values()) {
    if (entry.targetSessionKey === sessionKey) total += 1;
  }
  return total;
}

interface DaemonPostResult {
  ok: boolean;
  /** HTTP status code, or null on network error/timeout; 'no_cred' when unbound. */
  status: number | null | 'no_cred';
}

async function postDaemonQuickCollabJsonWithStatus(
  path: string,
  body: Record<string, unknown>,
  deps?: QuickCollabDaemonDeps,
): Promise<DaemonPostResult> {
  const loadCred = deps?.loadCredential ?? loadDaemonCredential;
  const cred = await loadCred();
  if (!cred?.serverUrl || !cred?.serverId || !cred?.token) return { ok: false, status: 'no_cred' };
  const fetchFn = deps?.fetchImpl ?? fetch;
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), DEFAULT_HTTP_TIMEOUT_MS);
  try {
    const headers = await resolveDaemonServerAuthHeaders(
      { serverId: cred.serverId, token: cred.token },
      { extraHeaders: { 'Content-Type': 'application/json' } },
    );
    const res = await fetchFn(`${cred.serverUrl.replace(/\/+$/, '')}${QUICK_COLLAB_API_PATH}${path}`, {
      method: 'POST',
      headers,
      body: JSON.stringify(body),
      signal: controller.signal,
    });
    return { ok: res.ok, status: res.status };
  } catch (err) {
    logger.debug({ err, path }, 'Quick-collab daemon HTTP POST failed');
    return { ok: false, status: null };
  } finally {
    clearTimeout(timer);
  }
}

async function postDaemonQuickCollabJson(
  path: string,
  body: Record<string, unknown>,
  deps?: QuickCollabDaemonDeps,
): Promise<boolean> {
  return (await postDaemonQuickCollabJsonWithStatus(path, body, deps)).ok;
}

function isRetryableMirrorReplyStatus(status: number | null | 'no_cred'): boolean {
  if (status === 'no_cred') return false;
  if (status === null) return true; // network error / timeout / disconnect
  return status >= 500 || status === 408 || status === 429;
}

function scheduleMirrorReplyRetry(
  entry: PendingMirrorEntry,
  replyText: string,
  attempt: number,
  deps?: QuickCollabDaemonDeps,
): void {
  const now = (deps?.now ?? Date.now)();
  pruneMirrorReplyRetries(now);
  const delays = deps?.mirrorRetryDelaysMs ?? MIRROR_REPLY_RETRY_DELAYS_MS;
  if (attempt >= delays.length || now >= entry.expiresAt) {
    clearMirrorReplyRetry(entry.messageId);
    settleMirrorReplyBarrier(entry.messageId, false);
    return;
  }
  const delayMs = Math.max(0, delays[attempt]!);
  if (now + delayMs >= entry.expiresAt) {
    clearMirrorReplyRetry(entry.messageId);
    settleMirrorReplyBarrier(entry.messageId, false);
    return;
  }
  clearMirrorReplyRetry(entry.messageId);
  const timer = setTimeout(() => {
    const current = pendingMirrorReplyRetries.get(entry.messageId);
    if (!current) return;
    current.timer = null;
    void sendMirrorReplyAsync(current.entry, current.replyText, deps, current.attempt + 1);
  }, delayMs);
  timer.unref?.();
  pendingMirrorReplyRetries.set(entry.messageId, { entry, replyText, attempt, timer });
  pruneMirrorReplyRetries(now);
}

async function sendMirrorReplyAsync(
  entry: PendingMirrorEntry,
  replyText: string,
  deps?: QuickCollabDaemonDeps,
  attempt = 0,
): Promise<boolean> {
  const trimmed = replyText.trim();
  if (!trimmed) return false;
  const now = (deps?.now ?? Date.now)();
  if (now >= entry.expiresAt) {
    clearMirrorReplyRetry(entry.messageId);
    settleMirrorReplyBarrier(entry.messageId, false);
    return false;
  }
  let outboundReplyText = trimmed;
  if (
    attempt === 0
    && entry.originServerId
    && (!entry.targetServerId || entry.originServerId !== entry.targetServerId)
    && hasPotentialLocalAttachmentRefs(outboundReplyText)
  ) {
    const mirrorBarrier = getOrCreateMirrorReplyBarrier(entry.messageId);
    try {
      const sendFollowUpFn = deps?.sendCollabFollowUp ?? ((params: CollabSendParams) =>
        clientCollabSendMessage(params, {
          loadCredential: deps?.loadCredential ?? loadDaemonCredential,
          fetchImpl: deps?.fetchImpl,
          loadSharedMachineAuthority: deps?.loadSharedMachineAuthority,
          refreshSharedMachineAuthority: deps?.refreshSharedMachineAuthority,
        }));
      const relayRes = await relayCollabSendAttachments({
        targetServer: entry.originServerId,
        targetServerId: entry.originServerId,
        message: outboundReplyText,
        allowHttpRelay: false,
        loadCredential: deps?.loadCredential ?? loadDaemonCredential,
        sendFileToMachine: deps?.sendFileToMachine,
        fetchImpl: deps?.fetchImpl,
        allowedFileCheck: deps?.allowedFileCheck,
        loadSharedMachineAuthority: deps?.loadSharedMachineAuthority,
        refreshSharedMachineAuthority: deps?.refreshSharedMachineAuthority,
        deliverAsyncFollowUp: async (followUpMessage, resolvedTargetServerId) => {
          const mirrorOk = await mirrorBarrier.promise;
          if (!mirrorOk) return;
          await sendFollowUpFn({
            targetServer: resolvedTargetServerId,
            targetServerId: resolvedTargetServerId,
            targetSession: entry.originSessionKey,
            fromSession: entry.targetSessionKey,
            correlationId: entry.correlationId,
            message: followUpMessage,
          });
        },
      });
      outboundReplyText = relayRes.message;
      if (relayRes.failed.length > 0) {
        logger.debug(
          { messageId: entry.messageId, failed: relayRes.failed },
          'Quick-collab mirror-reply attachment relay had partial failures; preserving reply text',
        );
      }
    } catch (err) {
      logger.warn(
        { err, messageId: entry.messageId, originServerId: entry.originServerId },
        'Quick-collab mirror-reply attachment relay failed; falling back to text-only reply',
      );
    }
  }
  const res = await postDaemonQuickCollabJsonWithStatus(
    '/mirror-reply',
    {
      messageId: entry.messageId,
      correlationId: entry.correlationId,
      originServerId: entry.originServerId,
      originSessionKey: entry.originSessionKey,
      fromServerId: entry.targetServerId,
      fromSessionKey: entry.targetSessionKey,
      replyText: clampUtf8Chars(outboundReplyText, QUICK_COLLAB_LIMITS.MAX_REPLY_CHARS),
      hopCount: 1,
    },
    deps,
  );
  if (res.ok) {
    clearMirrorReplyRetry(entry.messageId);
    settleMirrorReplyBarrier(entry.messageId, true);
    return true;
  }
  if (!isRetryableMirrorReplyStatus(res.status)) {
    // Terminal response (409 already-used duplicate, 410 expired, 404, 400/401/403, or unbound): stop retrying.
    clearMirrorReplyRetry(entry.messageId);
    settleMirrorReplyBarrier(entry.messageId, false);
    return false;
  }
  // Cache already-rewritten text across retries so attachments are never transferred twice.
  scheduleMirrorReplyRetry(entry, outboundReplyText, attempt, deps);
  return false;
}

function readUserMessageDispatchId(payload: Record<string, unknown> | undefined): string | null {
  if (!payload) return null;
  const clientMsgId = typeof payload.clientMessageId === 'string' ? payload.clientMessageId.trim() : '';
  if (clientMsgId) return clientMsgId;
  const cmdId = typeof payload.commandId === 'string' ? payload.commandId.trim() : '';
  return cmdId || null;
}

/**
 * Observe timeline events on target sessions to bind the quick-collab mirror
 * strictly to the turn carrying its exact `dispatchMessageId`, capture ONLY
 * that turn's final non-streaming assistant reply, and clear only that turn on
 * completion/cancel/unrelated user turn.
 */
export function bindQuickCollabMirrorBatch(
  sessionKey: string,
  dispatchMessageIds: readonly string[],
  opts: { replaceActive: boolean },
  now = Date.now(),
): void {
  if (!sessionKey) return;
  transportManagedSessions.add(sessionKey);
  prunePendingMirrors(now);

  const uniqueIds = new Set(dispatchMessageIds.filter((id) => Boolean(id)));
  if (opts.replaceActive) {
    const existing = activeMirrorsBySession.get(sessionKey);
    // Idempotent when _drainPending and _dispatchTurn both report the same turn batch.
    if (
      existing
      && existing.length > 0
      && existing.every((e) => uniqueIds.has(e.dispatchMessageId))
    ) {
      for (const id of uniqueIds) {
        activateQuickCollabMirrorTurn(sessionKey, id, now);
      }
      return;
    }
    activeMirrorsBySession.delete(sessionKey);
  }
  for (const id of uniqueIds) {
    activateQuickCollabMirrorTurn(sessionKey, id, now);
  }
}

export function settleQuickCollabMirrorBatch(
  sessionKey: string,
  dispatchMessageIds: readonly string[],
  finalReplyText: string,
  deps?: QuickCollabDaemonDeps,
): number {
  if (!sessionKey) return 0;
  const now = (deps?.now ?? Date.now)();
  prunePendingMirrors(now);

  const toSend: PendingMirrorEntry[] = [];
  const seen = new Set<string>();
  const pushUnique = (entry: PendingMirrorEntry) => {
    if (seen.has(entry.dispatchMessageId)) return;
    seen.add(entry.dispatchMessageId);
    toSend.push(entry);
  };

  // All active mirrors on the completed SDK turn belong to this turn (including active-appends).
  const activeList = activeMirrorsBySession.get(sessionKey);
  if (activeList) {
    activeMirrorsBySession.delete(sessionKey);
    for (const entry of activeList) {
      pushUnique(entry);
    }
  }
  // Handle synchronous provider completion before user.message/onDrain activated the waiting mirror.
  for (const id of dispatchMessageIds) {
    const waiting = waitingMirrorsByDispatchId.get(id);
    if (waiting && waiting.targetSessionKey === sessionKey) {
      waitingMirrorsByDispatchId.delete(id);
      pushUnique(waiting);
    }
  }

  const completionText = finalReplyText.trim();
  for (const entry of toSend) {
    const replyToSend = completionText || entry.latestReplyText.trim();
    if (replyToSend) {
      void sendMirrorReplyAsync(entry, replyToSend, deps);
    }
  }
  return toSend.length;
}

export function handleQuickCollabTimelineEvent(
  event: TimelineEvent,
  deps?: QuickCollabDaemonDeps,
): void {
  const now = (deps?.now ?? Date.now)();
  prunePendingMirrors(now);

  if (event.type === 'session.state') {
    const payloadObj = event.payload as Record<string, unknown> | undefined;
    const state = payloadObj?.state;
    if (state === 'error' || state === 'stopped') {
      activeMirrorsBySession.delete(event.sessionId);
      return;
    }
    if (transportManagedSessions.has(event.sessionId)) {
      return;
    }
  }

  // TransportSessionRuntime binds and settles mirrors atomically on exact turn boundaries
  // (immune to mixed batches and idle-less back-to-back turns), while still capturing
  // finalized non-streaming assistant.text so empty onComplete after final:true preserves the reply.
  if (transportManagedSessions.has(event.sessionId) && event.type !== 'assistant.text') {
    return;
  }

  if (event.type === 'user.message') {
    const payload = event.payload as Record<string, unknown> | undefined;
    const msgId = readUserMessageDispatchId(payload);
    if (msgId && activateQuickCollabMirrorTurn(event.sessionId, msgId, now)) {
      return;
    }
    // An unrelated user/automation message started a new turn on this session:
    // retire any stale active mirrors so their replies cannot leak, while leaving
    // queued waiting quick-collab entries untouched until their own turn starts.
    const activeList = activeMirrorsBySession.get(event.sessionId);
    if (activeList && !activeList.some((e) => e.dispatchMessageId === msgId)) {
      activeMirrorsBySession.delete(event.sessionId);
    }
    return;
  }

  const activeList = activeMirrorsBySession.get(event.sessionId);
  if (!activeList || activeList.length === 0) return;

  if (event.type === 'assistant.text') {
    const payload = event.payload as Record<string, unknown> | undefined;
    if (!payload) return;
    if (payload.streaming === true || payload.automation === true || payload.memoryExcluded === true) return;
    const text = typeof payload.text === 'string' ? payload.text.trim() : '';
    if (text) {
      for (const entry of activeList) {
        entry.latestReplyText = text;
      }
    }
    return;
  }

  if (event.type === 'session.state') {
    const payloadObj = event.payload as Record<string, unknown> | undefined;
    const state = payloadObj?.state;
    if (state === 'idle') {
      const trackedEpoch = readTimelineEventActivityEpoch(event);
      const hasPayloadEpoch = payloadObj !== undefined
        && Object.prototype.hasOwnProperty.call(payloadObj, 'activityEpoch')
        && (typeof payloadObj.activityEpoch === 'number' || payloadObj.activityEpoch === null);
      if (trackedEpoch !== undefined || hasPayloadEpoch) {
        const expectedEpoch = trackedEpoch !== undefined
          ? trackedEpoch
          : (payloadObj?.activityEpoch as number | null);
        const readEpoch = deps?.readActivityEpoch ?? readProcessSharedMachineActivityEpoch;
        if (readEpoch(event.sessionId) !== expectedEpoch) {
          return;
        }
      }
      activeMirrorsBySession.delete(event.sessionId);
      for (const entry of activeList) {
        if (entry.latestReplyText) {
          void sendMirrorReplyAsync(entry, entry.latestReplyText, deps);
        }
      }
    } else if (state === 'error' || state === 'stopped') {
      activeMirrorsBySession.delete(event.sessionId);
    }
  }
}

/**
 * Validate and deliver a quick-collab inbound frame to EITHER a main session
 * OR a `deck_sub_*` sub-session, without weakening legacy `collab.deliver`
 * eligibility rules. Only ACKs after the target runtime genuinely accepts
 * the message (`sent` or `queued`).
 */
async function claimThreadedDeliveryBeforeDispatch(
  messageId: string,
  threadId: string,
  claimToken: string,
  deps?: QuickCollabDaemonDeps,
): Promise<{ state: 'claimed'; claimToken: string } | { state: 'closed' | 'busy' | 'skip_no_cred' | 'error' }> {
  const loadCred = deps?.loadCredential ?? loadDaemonCredential;
  const cred = await loadCred();
  if (!cred?.serverUrl || !cred?.serverId || !cred?.token) return { state: 'skip_no_cred' };
  const fetchFn = deps?.fetchImpl ?? fetch;
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), DEFAULT_HTTP_TIMEOUT_MS);
  try {
    const headers = await resolveDaemonServerAuthHeaders(
      { serverId: cred.serverId, token: cred.token },
      { extraHeaders: { 'Content-Type': 'application/json' } },
    );
    const res = await fetchFn(`${cred.serverUrl.replace(/\/+$/, '')}${QUICK_COLLAB_API_PATH}/ack`, {
      method: 'POST',
      headers,
      body: JSON.stringify({ messageId, mode: 'claim', claimToken }),
      signal: controller.signal,
    });
    if (!res.ok) return { state: 'error' };
    const json = (await res.json().catch(() => ({}))) as {
      accepted?: boolean;
      closedIds?: string[];
      busyIds?: string[];
      claimTokens?: Record<string, string>;
    };
    if (Array.isArray(json.closedIds) && json.closedIds.includes(messageId)) {
      rememberClosedThread(threadId);
      return { state: 'closed' };
    }
    if (Array.isArray(json.busyIds) && json.busyIds.includes(messageId)) {
      return { state: 'busy' };
    }
    if (json.accepted === false) {
      rememberClosedThread(threadId);
      return { state: 'closed' };
    }
    return { state: 'claimed', claimToken: json.claimTokens?.[messageId] ?? claimToken };
  } catch (err) {
    logger.debug({ err, messageId, threadId }, 'Quick-collab atomic thread claim failed');
    return { state: 'error' };
  } finally {
    clearTimeout(timer);
  }
}

export async function deliverQuickCollabPayload(
  payload: QuickCollabDeliverPayload,
  deps?: QuickCollabDaemonDeps,
): Promise<'delivered' | 'deduplicated' | 'in_flight' | 'expired' | 'thread_closed' | 'target_not_found' | 'failed'> {
  const now = (deps?.now ?? Date.now)();
  if (!payload || payload.hopCount !== 1 || !payload.messageId || !payload.targetSessionKey) {
    return 'failed';
  }
  if (payload.expiresAt <= now) {
    void postDaemonQuickCollabJson('/ack', { messageId: payload.messageId }, deps);
    return 'expired';
  }
  pruneSeen(now);
  if (seenDeliveries.has(payload.messageId)) {
    void postDaemonQuickCollabJson('/ack', { messageId: payload.messageId }, deps);
    return 'deduplicated';
  }
  if (inFlightDeliveries.has(payload.messageId)) {
    // Do NOT ACK while the initial dispatch is still settling.
    return 'in_flight';
  }
  if (payload.threadId && closedThreadIds.has(payload.threadId)) {
    return 'thread_closed';
  }
  const getSessionFn = deps?.getSession ?? defaultGetSession;
  const target = getSessionFn(payload.targetSessionKey);
  if (!target) {
    logger.warn(
      { messageId: payload.messageId, targetSessionKey: payload.targetSessionKey },
      'Quick-collab target session not found locally',
    );
    return 'target_not_found';
  }

  let claimToken: string | null = null;
  if (payload.threadId) {
    inFlightDeliveries.add(payload.messageId);
    const requestedToken = `qcl_${createSendDispatchId()}`;
    const claimResult = await claimThreadedDeliveryBeforeDispatch(
      payload.messageId,
      payload.threadId,
      requestedToken,
      deps,
    );
    if (claimResult.state === 'closed') {
      inFlightDeliveries.delete(payload.messageId);
      return 'thread_closed';
    }
    if (claimResult.state === 'busy') {
      inFlightDeliveries.delete(payload.messageId);
      return 'in_flight';
    }
    if (claimResult.state === 'error') {
      inFlightDeliveries.delete(payload.messageId);
      scheduleOnlinePendingDrainRetry(deps);
      return 'failed';
    }
    if (claimResult.state === 'claimed') {
      claimToken = claimResult.claimToken;
    }
  }

  const isSelfHostWakeup = Boolean(
    payload.isWakeup
    && payload.originServerId === payload.targetServerId
    && payload.originSessionKey === payload.targetSessionKey,
  );
  const isTargetHost = payload.hostSessionKey === target.name && payload.hostServerId === payload.targetServerId;
  const resolvedTargetHostLabel = resolveQuickCollabMainSessionDisplayName(
    payload.hostSessionKey ?? target.name,
    payload.hostLabel ?? (isTargetHost ? target.label : undefined),
    isTargetHost ? target.projectName : undefined,
  );
  if (payload.threadId && isTargetHost && payload.hostServerId) {
    updateQuickCollabHostRosterCache(
      target.name,
      {
        serverId: payload.hostServerId,
        hostLabel: resolvedTargetHostLabel,
        ...(payload.roster ? { members: payload.roster.filter((m) => !(m.serverId === payload.hostServerId && m.sessionKey === payload.hostSessionKey)) } : {}),
        activeThreadId: payload.threadId,
      },
      now,
    );
  }

  const dispatchMessageId = quickCollabDispatchMessageId(payload.messageId);
  const mirrorContext = {
    correlationId: payload.correlationId,
    messageId: payload.messageId,
    originServerId: payload.originServerId,
    originSessionKey: payload.originSessionKey,
    targetServerId: payload.targetServerId,
    targetSessionKey: payload.targetSessionKey,
    targetAlias: payload.targetAlias,
    hopCount: 1 as const,
    expiresAt: Math.min(payload.expiresAt, now + QUICK_COLLAB_LIMITS.MIRROR_TTL_MS),
  };
  inFlightDeliveries.add(payload.messageId);
  if (!isSelfHostWakeup) {
    registerWaitingQuickCollabMirror(target.name, dispatchMessageId, mirrorContext, now);
  }

  const dispatchFn = deps?.dispatchMessage ?? dispatchSessionMessage;
  const hasRoster = Boolean(
    payload.roster && payload.roster.length > 0 && payload.hostServerId && payload.hostSessionKey,
  );
  const targetFpKey = `${target.name}\0${payload.threadId ?? ''}\0${target.runtimeEpoch ?? ''}`;
  const targetRosterFp = hasRoster
    ? computeQuickCollabRosterFingerprint(
      {
        serverId: payload.hostServerId!,
        sessionKey: payload.hostSessionKey!,
        alias: resolveQuickCollabMainSessionDisplayName(
          payload.hostSessionKey!,
          payload.hostLabel ?? payload.originAlias,
          payload.hostSessionKey === target.name ? target.projectName : undefined,
        ),
      },
      payload.roster!,
      {
        threadId: payload.threadId,
        isHost: payload.targetServerId === payload.hostServerId && payload.targetSessionKey === payload.hostSessionKey,
      },
    )
    : undefined;
  const includeRoster = Boolean(
    targetRosterFp && lastSentTargetRosterFingerprint.get(targetFpKey) !== targetRosterFp,
  );
  let effectivePayload = payload;
  if (
    Array.isArray(payload.originAttachments)
    && payload.originAttachments.length > 0
    && payload.originServerId
    && payload.originServerId !== payload.targetServerId
  ) {
    try {
      const pullRes = await materializeQuickCollabInboundAttachments({
        body: payload.body,
        messageId: payload.messageId,
        originServerId: payload.originServerId,
        selfServerId: payload.targetServerId,
        targetSessionName: target.name,
        originAttachments: payload.originAttachments,
        loadCredential: deps?.loadCredential ?? loadDaemonCredential,
        fetchFileFromMachine: deps?.fetchFileFromMachine,
        finalizeUploadedFile: deps?.finalizeInboundUpload,
        prepareDestination: deps?.prepareInboundDestination,
        fetchImpl: deps?.fetchImpl,
        loadSharedMachineAuthority: deps?.loadSharedMachineAuthority,
        refreshSharedMachineAuthority: deps?.refreshSharedMachineAuthority,
      });
      effectivePayload = { ...payload, body: pullRes.body };
    } catch (err) {
      logger.warn(
        { err, messageId: payload.messageId, originServerId: payload.originServerId },
        'Quick-collab inbound attachment materialization failed; continuing with text body',
      );
    }
  }
  const preparedHostContext = isSelfHostWakeup
    ? undefined
    : prepareQuickCollabTargetHostContext(target, effectivePayload, now);
  const inboundText = buildQuickCollabInboundText(effectivePayload, {
    includeRoster,
    hostContextOverride: isSelfHostWakeup ? [] : (preparedHostContext?.effectiveHostContext ?? []),
  });
  const wakeupCoverage = (() => {
    if (!isSelfHostWakeup) return undefined;
    const hasExplicitCoverage = Array.isArray(payload.coveredReplyMessageIds)
      || Array.isArray(payload.coveredOutboundCorrelationIds);
    if (hasExplicitCoverage) {
      const messageIds = payload.coveredReplyMessageIds?.filter(Boolean);
      const correlationIds = payload.coveredOutboundCorrelationIds?.filter(Boolean);
      if ((messageIds && messageIds.length > 0) || (correlationIds && correlationIds.length > 0)) {
        return {
          ...(messageIds && messageIds.length > 0 ? { messageIds } : {}),
          ...(correlationIds && correlationIds.length > 0 ? { correlationIds } : {}),
        };
      }
      return undefined;
    }
    if (payload.batchId?.startsWith('host-relay:')) {
      const sourceReplyId = payload.batchId.slice('host-relay:'.length).trim();
      return sourceReplyId ? { messageIds: [sourceReplyId] } : undefined;
    }
    // Legacy fanin: rows without explicit coveredReplyMessageIds have no proof
    // of which replies were rendered; conservatively leave unseen activity intact.
    return undefined;
  })();
  let dispatchResult: SessionDispatchMessageResult | unknown;
  try {
    dispatchResult = await dispatchFn(target, inboundText, {
      dispatchId: createSendDispatchId(),
      messageId: deterministicSendMessageId(`quick_collab:${payload.messageId}`),
      durableQueue: true,
      preserveExistingOnFull: true,
      messageOrigin: CHAT_MESSAGE_ORIGINS.AGENT,
      ...(isSelfHostWakeup ? {} : { quickCollabMirror: mirrorContext }),
      ...(wakeupCoverage ? { quickCollabWakeupCoverage: wakeupCoverage } : {}),
      onProcessDelivered: () => {
        if (isSelfHostWakeup) {
          if (wakeupCoverage) {
            markQuickCollabHostActivitySeen(target.name, wakeupCoverage, (deps?.now ?? Date.now)());
          }
        } else {
          activateQuickCollabMirrorTurn(target.name, dispatchMessageId, (deps?.now ?? Date.now)());
        }
      },
      onProcessAborted: () => {
        if (!isSelfHostWakeup) {
          cancelWaitingQuickCollabMirror(dispatchMessageId, target.name, false);
        }
      },
    });
  } catch (err) {
    inFlightDeliveries.delete(payload.messageId);
    if (!isSelfHostWakeup) {
      cancelWaitingQuickCollabMirror(dispatchMessageId, target.name, true);
    }
    if (claimToken) {
      void postDaemonQuickCollabJson('/ack', { messageId: payload.messageId, claimToken, mode: 'release' }, deps);
      scheduleOnlinePendingDrainRetry(deps);
    }
    logger.warn({ err, messageId: payload.messageId }, 'Quick-collab dispatch into target session failed');
    return 'failed';
  }

  inFlightDeliveries.delete(payload.messageId);
  if (dispatchResult === 'aborted' || dispatchResult === 'capacity_exhausted') {
    if (!isSelfHostWakeup) {
      cancelWaitingQuickCollabMirror(dispatchMessageId, target.name, true);
    }
    if (claimToken) {
      void postDaemonQuickCollabJson('/ack', { messageId: payload.messageId, claimToken, mode: 'release' }, deps);
      scheduleOnlinePendingDrainRetry(deps);
    }
    logger.warn(
      { messageId: payload.messageId, targetSessionKey: target.name, dispatchResult },
      'Quick-collab dispatch not accepted by target runtime; leaving pending for retry',
    );
    return 'failed';
  }

  seenDeliveries.set(payload.messageId, payload.expiresAt);
  preparedHostContext?.commit();
  // Self-host wakeup coverage is committed strictly at actual model acceptance
  // (`onProcessDelivered` for process sessions, or provider acceptance / accepted
  // active append inside TransportSessionRuntime for SDK sessions) — never here.
  if (includeRoster && targetRosterFp) {
    setBoundedFingerprint(lastSentTargetRosterFingerprint, targetFpKey, targetRosterFp);
  }
  void postDaemonQuickCollabJson(
    '/ack',
    claimToken ? { messageId: payload.messageId, claimToken } : { messageId: payload.messageId },
    deps,
  );
  return 'delivered';
}

export async function handleQuickCollabDeliverFrame(
  msg: unknown,
  _serverLink: ServerLink | null,
  deps?: QuickCollabDaemonDeps,
): Promise<void> {
  if (!msg || typeof msg !== 'object' || Array.isArray(msg)) return;
  const frame = msg as Partial<QuickCollabDeliverFrame>;
  if (!frame?.message) return;
  await deliverQuickCollabPayload(frame.message, deps);
}

/**
 * Append a display-only outbound group echo card to the host session timeline,
 * record it in the host passive buffer, and best-effort live-steer an actively
 * running host turn (NEVER wakes an idle host).
 */
export function handleQuickCollabOutboundFrame(
  msg: unknown,
  deps?: QuickCollabDaemonDeps,
): boolean {
  if (!msg || typeof msg !== 'object' || Array.isArray(msg)) return false;
  const frame = msg as Partial<QuickCollabOutboundFrame>;
  const payload = frame?.payload;
  if (!payload?.originSessionKey || !payload.correlationId || !Array.isArray(payload.targets)) {
    return false;
  }
  const emitFn = deps?.emitTimeline ?? timelineEmitter.emit.bind(timelineEmitter);
  if (payload.originServerId && payload.originSessionKey) {
    const existing = hostRosterCache.get(payload.originSessionKey);
    const originRec = (deps?.getSession ?? defaultGetSession)(payload.originSessionKey);
    const mergedMembers = existing?.members && existing.members.length > 0
      ? existing.members
      : payload.targets.map((t) => ({
          serverId: t.serverId,
          sessionKey: t.sessionKey,
          kind: t.kind,
          alias: t.alias,
        }));
    updateQuickCollabHostRosterCache(
      payload.originSessionKey,
      {
        serverId: payload.originServerId,
        hostLabel: resolveQuickCollabMainSessionDisplayName(payload.originSessionKey, originRec?.label ?? existing?.hostLabel, originRec?.projectName),
        members: mergedMembers,
        ...(payload.threadId ? { activeThreadId: payload.threadId } : {}),
      },
      (deps?.now ?? Date.now)(),
    );
    if (!existing || existing.members.length === 0) {
      void refreshQuickCollabHostRosterCache(payload.originSessionKey, deps);
    }
  }
  const now = (deps?.now ?? Date.now)();
  recordQuickCollabHostOutbound(
    payload.originSessionKey,
    {
      id: payload.correlationId,
      targets: payload.targets.map((t) => t.alias || t.sessionKey),
      body: payload.body,
      ts: payload.createdAt || now,
    },
    now,
  );
  trySteerBusyHostForQuickCollabOutbound(
    payload,
    deps?.getTransportRuntime ?? defaultGetTransportRuntime,
  );
  emitFn(
    payload.originSessionKey,
    QUICK_COLLAB_TIMELINE_EVENTS.OUTBOUND,
    {
      correlationId: payload.correlationId,
      ...(payload.threadId ? { threadId: payload.threadId } : {}),
      ...(payload.batchId ? { batchId: payload.batchId } : {}),
      ...(payload.isAll ? { isAll: true } : {}),
      ...(payload.wakeHostOnReply ? { wakeHostOnReply: true } : {}),
      originServerId: payload.originServerId,
      originSessionKey: payload.originSessionKey,
      displayText: payload.displayText,
      body: payload.body,
      targets: payload.targets,
      createdAt: payload.createdAt,
      displayOnly: true,
    },
    {
      source: 'daemon',
      confidence: 'high',
      eventId: `quick-collab-out:${payload.correlationId}`,
    },
  );
  return true;
}

/**
 * Append a display-only 1-hop mirrored reply card to the origin session timeline
 * and acknowledge receipt to the server. Strictly NEVER calls
 * `dispatchSessionMessage` or wakes the origin AI (zero ping-pong loop).
 */
export function handleQuickCollabMirrorReplyFrame(
  msg: unknown,
  deps?: QuickCollabDaemonDeps,
): boolean {
  if (!msg || typeof msg !== 'object' || Array.isArray(msg)) return false;
  const parsed = parseQuickCollabMirrorPayload((msg as Record<string, unknown>).payload);
  if (!parsed) return false;
  const now = (deps?.now ?? Date.now)();
  recordQuickCollabHostReply(
    parsed.originSessionKey,
    {
      id: parsed.messageId,
      correlationId: parsed.correlationId,
      fromAlias: parsed.fromAlias,
      fromServerName: parsed.fromServerName,
      replyText: parsed.replyText,
      ts: parsed.createdAt || now,
    },
    now,
  );
  const emitFn = deps?.emitTimeline ?? timelineEmitter.emit.bind(timelineEmitter);
  emitFn(
    parsed.originSessionKey,
    QUICK_COLLAB_TIMELINE_EVENTS.REPLY,
    {
      ...parsed,
      banner: buildQuickCollabOriginMirrorBanner(parsed),
      displayOnly: true,
    },
    {
      source: 'daemon',
      confidence: 'high',
      eventId: `quick-collab-reply:${parsed.messageId}`,
    },
  );
  void postDaemonQuickCollabJson('/mirror-ack', { messageId: parsed.messageId }, deps);
  return true;
}

/**
 * Drain offline-queued quick-collab deliveries AND unacknowledged 1-hop
 * mirrored replies for this daemon on reconnect using bounded cursor pagination
 * so failing entries never block later pages.
 */
export async function drainPendingQuickCollabMessages(deps?: QuickCollabDaemonDeps): Promise<number> {
  return drainPendingQuickCollabMessagesFromServer({
    loadCredential: deps?.loadCredential,
    fetchImpl: deps?.fetchImpl,
    deliverPayload: (payload) => deliverQuickCollabPayload(payload, deps),
    onMirrorReply: (frame) => handleQuickCollabMirrorReplyFrame(frame, deps),
  });
}
