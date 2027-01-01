/**
 * Per-target bounded LRU/TTL seen store for incremental Quick-Collab host
 * conversation context (`<imcodes-host-recent-context>`).
 *
 * Keyed by `(targetSessionKey, hostServerId, hostSessionKey, threadId, runtimeEpoch)`
 * so each receiving target independently receives its own initial window,
 * consecutive `@` sends emit zero duplicate turns, and target compaction /
 * `/clear` / restart automatically re-seeds context via invalidation.
 */

import { CHAT_MESSAGE_ORIGINS } from '../../shared/chat-message-origin.js';
import {
  QUICK_COLLAB_HOST_CONTEXT_LIMITS,
  deduplicateHostContextForDelivery,
  type QuickCollabDeliverPayload,
  type QuickCollabHostContextItem,
  type QuickCollabOutboundFrame,
} from '../../shared/quick-collab-agents.js';
import logger from '../util/logger.js';
import { buildQuickCollabLiveOutboundSteeringNotice } from './quick-collab-host-context.js';

const MAX_TARGET_BUCKETS = 512;

interface TargetSeenBucket {
  seenIds: Map<string, number>;
  seenFingerprints: Map<string, number>;
  lastUsedAt: number;
}

const bucketsByTargetKey = new Map<string, TargetSeenBucket>();
const inFlightChains = new Map<string, Promise<void>>();
const sessionInvalidationGen = new Map<string, number>();
let globalInvalidationGen = 0;

function getSessionGen(targetSessionKey: string): number {
  return sessionInvalidationGen.get(targetSessionKey) ?? 0;
}

/**
 * Serialize `prepare -> dispatch -> commit` strictly per dedup scope
 * `(target, host, thread, epoch)` so concurrent deliveries to the same target
 * cannot duplicate host context while distinct targets stay fully parallel.
 */
export async function runWithQuickCollabTargetHostContextLock<T>(
  target: { name: string; runtimeEpoch?: string | number | null },
  payload: Pick<
    QuickCollabDeliverPayload,
    'hostServerId' | 'hostSessionKey' | 'originServerId' | 'originSessionKey' | 'threadId'
  >,
  fn: () => Promise<T>,
): Promise<T> {
  const key = buildBucketKey(target, payload);
  const prev = inFlightChains.get(key) ?? Promise.resolve();
  let release!: () => void;
  const gate = new Promise<void>((resolve) => {
    release = resolve;
  });
  const chained = prev.then(() => gate, () => gate);
  inFlightChains.set(key, chained);
  await prev;
  try {
    return await fn();
  } finally {
    release();
    if (inFlightChains.get(key) === chained) {
      inFlightChains.delete(key);
    }
  }
}

function pruneSeenMap(map: Map<string, number>, now: number): void {
  for (const [key, expiresAt] of map) {
    if (expiresAt <= now) map.delete(key);
  }
  while (map.size > QUICK_COLLAB_HOST_CONTEXT_LIMITS.MAX_SEEN_KEYS_PER_TARGET) {
    const oldest = map.keys().next().value;
    if (oldest === undefined) break;
    map.delete(oldest);
  }
}

function recordSeen(map: Map<string, number>, values: readonly string[], now: number): void {
  const expiresAt = now + QUICK_COLLAB_HOST_CONTEXT_LIMITS.SEEN_TTL_MS;
  for (const value of values) {
    if (!value) continue;
    map.delete(value);
    map.set(value, expiresAt);
  }
  pruneSeenMap(map, now);
}

function buildBucketKey(
  target: { name: string; runtimeEpoch?: string | number | null },
  payload: Pick<QuickCollabDeliverPayload, 'hostServerId' | 'hostSessionKey' | 'originServerId' | 'originSessionKey' | 'threadId'>,
): string {
  const hostServerId = payload.hostServerId || payload.originServerId;
  const hostSessionKey = payload.hostSessionKey || payload.originSessionKey;
  const threadId = payload.threadId ?? '';
  const epoch = target.runtimeEpoch ?? '';
  return `${target.name}\0${hostServerId}\0${hostSessionKey}\0${threadId}\0${epoch}`;
}

function touchBucket(key: string, now: number): TargetSeenBucket | undefined {
  const existing = bucketsByTargetKey.get(key);
  if (!existing) return undefined;
  pruneSeenMap(existing.seenIds, now);
  pruneSeenMap(existing.seenFingerprints, now);
  if (existing.seenIds.size === 0 && existing.seenFingerprints.size === 0) {
    bucketsByTargetKey.delete(key);
    return undefined;
  }
  existing.lastUsedAt = now;
  bucketsByTargetKey.delete(key);
  bucketsByTargetKey.set(key, existing);
  return existing;
}

function getOrCreateBucket(key: string, now: number): TargetSeenBucket {
  const existing = bucketsByTargetKey.get(key);
  if (existing) {
    existing.lastUsedAt = now;
    bucketsByTargetKey.delete(key);
    bucketsByTargetKey.set(key, existing);
    return existing;
  }
  const created: TargetSeenBucket = {
    seenIds: new Map(),
    seenFingerprints: new Map(),
    lastUsedAt: now,
  };
  bucketsByTargetKey.set(key, created);
  while (bucketsByTargetKey.size > MAX_TARGET_BUCKETS) {
    const oldest = bucketsByTargetKey.keys().next().value;
    if (oldest === undefined) break;
    bucketsByTargetKey.delete(oldest);
  }
  return created;
}

export interface PreparedQuickCollabTargetHostContext {
  effectiveHostContext: QuickCollabHostContextItem[];
  commit: () => void;
}

/**
 * Prepare deduplicated host recent context for one target delivery.
 * Seen state is ONLY mutated when `commit()` is invoked after dispatch succeeds.
 */
export function prepareQuickCollabTargetHostContext(
  target: { name: string; runtimeEpoch?: string | number | null },
  payload: Pick<
    QuickCollabDeliverPayload,
    'hostServerId' | 'hostSessionKey' | 'originServerId' | 'originSessionKey' | 'threadId' | 'body' | 'recentContext' | 'hostContext'
  >,
  now = Date.now(),
): PreparedQuickCollabTargetHostContext {
  if (!Array.isArray(payload.hostContext) || payload.hostContext.length === 0) {
    return { effectiveHostContext: [], commit: () => {} };
  }
  const bucketKey = buildBucketKey(target, payload);
  const capturedGlobalGen = globalInvalidationGen;
  const capturedSessionGen = getSessionGen(target.name);
  const bucket = touchBucket(bucketKey, now);
  const dedup = deduplicateHostContextForDelivery({
    items: payload.hostContext,
    seenIds: bucket?.seenIds ?? new Set<string>(),
    seenFingerprints: bucket?.seenFingerprints ?? new Set<string>(),
    body: payload.body,
    recentContext: payload.recentContext,
  });

  let committed = false;
  return {
    effectiveHostContext: dedup.itemsToEmit,
    commit: () => {
      if (committed) return;
      committed = true;
      // Ignore commits from deliveries started before an invalidation (compaction/reset/restart).
      if (capturedGlobalGen !== globalInvalidationGen || capturedSessionGen !== getSessionGen(target.name)) {
        return;
      }
      if (dedup.idsToCommit.length === 0 && dedup.fingerprintsToCommit.length === 0) return;
      const commitNow = Math.max(now, Date.now());
      const liveBucket = getOrCreateBucket(bucketKey, commitNow);
      recordSeen(liveBucket.seenIds, dedup.idsToCommit, commitNow);
      recordSeen(liveBucket.seenFingerprints, dedup.fingerprintsToCommit, commitNow);
    },
  };
}

/**
 * Clear seen host-context dedup state for a target session (or all targets when omitted).
 * Called on compaction, `/clear`, reset, and session restart so the next `@` re-seeds context.
 * Also advances invalidation generations so any in-flight pre-reset commit is discarded.
 */
export function invalidateQuickCollabTargetHostContext(targetSessionKey?: string): void {
  if (!targetSessionKey) {
    globalInvalidationGen += 1;
    bucketsByTargetKey.clear();
    sessionInvalidationGen.clear();
    return;
  }
  sessionInvalidationGen.set(targetSessionKey, getSessionGen(targetSessionKey) + 1);
  const prefix = `${targetSessionKey}\0`;
  for (const key of [...bucketsByTargetKey.keys()]) {
    if (key.startsWith(prefix)) bucketsByTargetKey.delete(key);
  }
}

export function __resetQuickCollabTargetContextForTests(): void {
  globalInvalidationGen += 1;
  bucketsByTargetKey.clear();
  inFlightChains.clear();
  sessionInvalidationGen.clear();
}

export function resolveQuickCollabWakeupCoverage(
  payload: Pick<
    QuickCollabDeliverPayload,
    'batchId' | 'coveredReplyMessageIds' | 'coveredOutboundCorrelationIds'
  >,
): { messageIds?: string[]; correlationIds?: string[] } | undefined {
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
  return undefined;
}

export interface QuickCollabHostSteeringRuntime {
  steerActiveTurnIfBusy?: (
    message: string,
    clientMessageId: string,
    privateMetadata?: {
      timelineCommitted?: boolean;
      historyCommitted?: boolean;
      messageOrigin?: typeof CHAT_MESSAGE_ORIGINS.AGENT;
      quickCollabWakeupCoverage?: { correlationIds: string[] };
    },
  ) => Promise<string> | string;
}

/**
 * Best-effort live steering of an actively running Host turn on an outbound
 * Quick-Collab `@` send. Never throws and never wakes an idle host.
 */
export function trySteerBusyHostForQuickCollabOutbound(
  payload: QuickCollabOutboundFrame['payload'],
  getRuntime: (sessionKey: string) => QuickCollabHostSteeringRuntime | undefined,
): void {
  if (!payload.originSessionKey || !payload.correlationId || !payload.body?.trim()) return;
  try {
    const runtime = getRuntime(payload.originSessionKey);
    if (!runtime || typeof runtime.steerActiveTurnIfBusy !== 'function') return;
    const notice = buildQuickCollabLiveOutboundSteeringNotice(
      payload.targets.map((t) => t.alias || t.sessionKey),
      payload.body,
    );
    if (!notice) return;
    const res = runtime.steerActiveTurnIfBusy(notice, `qc-live-out:${payload.correlationId}`, {
      timelineCommitted: true,
      historyCommitted: true,
      messageOrigin: CHAT_MESSAGE_ORIGINS.AGENT,
      quickCollabWakeupCoverage: { correlationIds: [payload.correlationId] },
    });
    if (res && typeof (res as Promise<string>).then === 'function') {
      void (res as Promise<string>).catch((err) => {
        logger.debug(
          { err, sessionKey: payload.originSessionKey, correlationId: payload.correlationId },
          'Quick-collab busy-host steering failed',
        );
      });
    }
  } catch (err) {
    logger.debug(
      { err, sessionKey: payload.originSessionKey, correlationId: payload.correlationId },
      'Quick-collab busy-host steering threw',
    );
  }
}
