/**
 * Transport resend queue — holds user messages that arrived while a transport
 * provider runtime was offline, so they can be automatically re-sent once the
 * runtime reconnects.
 *
 * Scope:
 *   - One queue per session (keyed by session name).
 *   - Entries are FIFO and expire after RESEND_EXPIRY_MS to avoid zombie resends
 *     from long-ago outages.
 *   - Bounded by MAX_RESEND_ENTRIES per session; oldest is dropped when full.
 *
 * Drain:
 *   - `drainResend()` is invoked from `restoreTransportSessions()` after the
 *     runtime is added to `transportRuntimes`. SQLite handoff is committed
 *     before entries leave the in-memory holder or dispatch begins.
 *
 * Cancellation:
 *   - `clearResend(session)` is called on explicit user actions that should
 *     discard pending work (`/stop`, `/clear`, session removal).
 */

import { extractCronScheduleId, type CronRunTimelineProjection } from '../../shared/cron-types.js';
import type { ChatMessageOrigin } from '../../shared/chat-message-origin.js';
import { randomUUID } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';
import type { AliasSendAudit } from '../../shared/alias-types.js';
import { MEMORY_MCP_SEND_DELIVERY_MODES, type MemoryMcpSendDeliveryMode } from '../../shared/memory-mcp-contracts.js';
import type { TransportAppendFallbackReason } from '../../shared/session-send-delivery.js';
import logger from '../util/logger.js';
import type { TransportAttachment } from '../../shared/transport-attachments.js';
import {
  parseQuickCollabMirrorContext,
  parseQuickCollabWakeupCoverage,
  type QuickCollabMirrorContext,
  type QuickCollabWakeupCoverage,
} from '../../shared/quick-collab-agents.js';
import type { SharedActorEnvelope } from '../../shared/tab-sharing.js';
import type { QueueDeliveryFact, QueueDropReason, QueueResetReason, QueueSnapshot, QueueSupervisionReference } from '../../shared/transport-queue-types.js';
import {
  bumpTransportQueueRevision,
  clearAllTransportQueueRevisions,
} from './transport-queue-revision.js';
import { getTransportQueueStore, resetTransportQueueStoreForTests } from './transport-queue-store.js';
import type { QueueRecipientIdentity } from './transport-queue-store.js';
import { PROVIDER_ACTIVE_TURN_DELIVERY_KINDS, type ProviderActiveTurnDeliveryKind } from '../agent/transport-provider.js';
import { captureTurnAuthorityFence, notifyRootTreeBusyReleased } from './shared-machine-authority-context.js';

/** Queued entry age limit. Matches hook-server.ts QUEUE_EXPIRY_MS (5 minutes). */
export const RESEND_EXPIRY_MS = 5 * 60 * 1000;
/** Per-session cap to prevent unbounded growth during prolonged outages. */
export const MAX_RESEND_ENTRIES = 10;

/** True when a queued resend entry must wait indefinitely without TTL expiry. */
export function isNeverExpireResendEntry(entry: Pick<ResendEntry, 'noExpiry' | 'commandId'>): boolean {
  return entry.noExpiry === true || Boolean(extractCronScheduleId(entry.commandId));
}

export interface ResendEntry {
  /**
   * The runtime this work is addressed to, captured from the live SessionRecord
   * at enqueue. Queued work belongs to an instance, not to a reusable name.
   */
  recipient?: QueueRecipientIdentity;
  supervisionReference?: QueueSupervisionReference;
  /** Runtime-private routing metadata; never reconstructed from visible text. */
  activeTurnDeliveryKind?: ProviderActiveTurnDeliveryKind;
  /** Peer-audit ownership remains valid only inside the current daemon process. */
  peerAudit?: {
    contractVersion: string;
    attemptHash: string;
  };
  /** Durable task-bound delegation completion marker. */
  delegationReply?: {
    delegationId: string;
  };
  /** Command-mode send: delivered verbatim on drain, alone (never merged with other queued text). */
  commandMode?: true;
  /** User-visible task text — the ORIGINAL marker text used for the timeline. */
  text: string;
  /**
   * Agent-bound text after alias expansion (A′). When set it is delivered to the
   * provider (via runtime.send metadata) while `text` stays the timeline copy.
   */
  providerText?: string;
  /** Alias send audit anchor (names + hash only) to project when this is finally delivered. */
  aliasAudit?: AliasSendAudit;
  /** Author of a non-human message (shared/chat-message-origin.ts), projected when delivered. */
  messageOrigin?: ChatMessageOrigin;
  /** Internal source tag (e.g. `council_l1`) preserved across durable queue/restart. */
  originSource?: string;
  /** Provider-visible context to pass through TransportSessionRuntime messagePreamble. */
  messagePreamble?: string;
  /** Canonical 10-digit controlled nodeId targeted by this queued message (prevents cross-target batching). */
  targetMachineNodeId?: string;
  /** Original clientMessageId so command.ack correlation survives the resend. */
  commandId: string;
  /** Stable queue identity. Command ids are receipts only and never queue authority ids. */
  clientMessageId?: string;
  /** Cross-server collaboration messageId awaiting provider admission before ACK/seen commit. */
  collabMessageId?: string;
  /** Durable 1-hop quick-collab reply mirror context surviving restart while queued. */
  quickCollabMirror?: QuickCollabMirrorContext;
  /** Durable self-host wakeup coverage committed only when the provider accepts the wakeup. */
  quickCollabWakeupCoverage?: QuickCollabWakeupCoverage;
  /** Ephemeral active-turn-only steering notice; dropped instead of replayed on recovery. */
  busyOnlySteering?: true;
  /** Attachment refs at enqueue time. Not resolved lazily — we do not re-walk the store. */
  attachments?: TransportAttachment[];
  /** Server-authored share actor for attribution only; never injected into provider prompts. */
  sharedActor?: SharedActorEnvelope;
  /** Opaque server-signed device authority; private queue material only. */
  sharedMachineAuthority?: string;
  /** Opaque server-signed owner-turn device authority; private queue material only. */
  ownerMachineAuthority?: string;
  /** Daemon-local RAM-only admission sequence for monotonic tree-authority ordering; never persisted. */
  authorityIssueSeq?: number;
  /** Preserve the trusted MCP delivery policy across runtime restore windows. */
  deliveryMode?: MemoryMcpSendDeliveryMode;
  appendFallbackReason?: TransportAppendFallbackReason;
  /** @internal: explicit human ask.answer reply preserved across runtime replacement. */
  askAnswer?: true;
  /** @internal: distinguishes async-card replies (never bypass synchronous waits on blocking providers) from active control replies. */
  askAsyncAnswer?: true;
  /** @internal: explicit ask.question toolUseId answered by this resend entry. */
  askToolUseId?: string;
  /** @internal: explicit ask.question eventId answered when toolUseId is absent. */
  askQuestionEventId?: string;
  /** @internal: explicit ask.answer commandId correlated with this resend entry. */
  askAnswerCommandId?: string;
  /** @internal: ask-question deferral policy preserved across runtime replacement. */
  askQuestionBlocked?: true;
  /** @internal: human entry requested append before ask-question deferral; restored when resolved. */
  restoreAppendAfterAsk?: true;
  /** @internal: marks an internal/external append deferred across ask_question so it stays isolated even with explicit USER origin. */
  askDeferredInternal?: true;
  /** @internal: immutable original deliveryMode captured on ask_question deferral for exact replay idempotency. */
  askOriginalDeliveryMode?: MemoryMcpSendDeliveryMode | null;
  /** @internal: immutable original activeTurnDeliveryKind captured on ask_question deferral for exact replay idempotency. */
  askOriginalActiveTurnDeliveryKind?: ProviderActiveTurnDeliveryKind | null;
  /** @internal: single-shot runtime auto-nudge for a missed ask_question tool call in the preceding turn. */
  askQuestionAutoNudge?: true;
  /** @internal: this logical user event has already been written to the timeline. */
  timelineCommitted?: boolean;
  /** @internal: this logical user event has already been written to runtime history. */
  historyCommitted?: boolean;
  /**
   * When true, refuse new non-duplicate entries with `capacity_exhausted` instead
   * of evicting existing queued entries once `MAX_RESEND_ENTRIES` is reached.
   */
  preserveExistingOnFull?: boolean;
  /**
   * When true, keep this entry exempt from capacity eviction even when later
   * ordinary messages fill the queue.
   */
  nonEvictable?: boolean;
  /** Keep this entry exempt from RESEND_EXPIRY_MS while waiting for idle/reconnect. */
  noExpiry?: true;
  /** Comparable occurrence order timestamp so late older cron callbacks never overwrite newer queued fires. */
  cronOrder?: number;
  /** Optional cron timeline metadata emitted once when a queued cron actually delivers. */
  cronRun?: CronRunTimelineProjection;
  /** Private dynamic system contract required to reconstruct a queued cron turn. */
  registeredSystemContract?: {
    contractId: string;
    signature: string;
    body: string;
  };
  /** Enqueue timestamp for expiry calculation. */
  queuedAt: number;
}

const queues = new Map<string, ResendEntry[]>();
let resendScrubGeneration = 0;
const inFlightDrainedBatches = new Set<ResendEntry[]>();
const queueSpaceListeners = new Set<(sessionName: string) => void>();
const pendingCollabQueueEntries = new Map<string, string>();

export interface CollabResendLifecycleHooks {
  onEnqueued?: (collabMessageId: string, sessionName: string) => void;
  onAdmitted?: (collabMessageId: string, sessionName: string) => void;
  onCancelled?: (collabMessageId: string, sessionName: string, reason: string) => void;
  onScrubbed?: (collabMessageId: string, sessionName: string) => void;
}

let collabResendHooks: CollabResendLifecycleHooks | null = null;

export function setCollabResendLifecycleHooks(hooks: CollabResendLifecycleHooks | null): void {
  collabResendHooks = hooks;
}

export type QuickCollabResendRestoreHook = (
  sessionName: string,
  dispatchMessageId: string,
  mirror: QuickCollabMirrorContext,
) => void;

let quickCollabResendRestoreHook: QuickCollabResendRestoreHook | null = null;

export function setQuickCollabResendRestoreHook(hook: QuickCollabResendRestoreHook | null): void {
  quickCollabResendRestoreHook = hook;
}

export function notifyQuickCollabMirrorRestored(
  sessionName: string,
  dispatchMessageId: string,
  mirror: QuickCollabMirrorContext,
): void {
  try {
    quickCollabResendRestoreHook?.(sessionName, dispatchMessageId, mirror);
  } catch (err) {
    logger.warn({ err, sessionName, dispatchMessageId }, 'quick-collab mirror restore hook threw');
  }
}

export function hasPendingCollabQueueDelivery(collabMessageId: string): boolean {
  return pendingCollabQueueEntries.has(collabMessageId);
}

function recordPendingCollabEntryEnqueued(entry: ResendEntry, sessionName: string): void {
  if (!entry.collabMessageId) return;
  pendingCollabQueueEntries.set(entry.collabMessageId, sessionName);
  try {
    collabResendHooks?.onEnqueued?.(entry.collabMessageId, sessionName);
  } catch (err) {
    logger.warn({ err, collabMessageId: entry.collabMessageId, sessionName }, 'collab resend onEnqueued hook threw');
  }
}

export function notifyCollabResendAdmitted(collabMessageId: string, sessionName?: string): void {
  const mappedSession = pendingCollabQueueEntries.get(collabMessageId);
  if (mappedSession === undefined) return;
  pendingCollabQueueEntries.delete(collabMessageId);
  const resolvedSession = sessionName || mappedSession;
  try {
    collabResendHooks?.onAdmitted?.(collabMessageId, resolvedSession);
  } catch (err) {
    logger.warn({ err, collabMessageId, sessionName: resolvedSession }, 'collab resend onAdmitted hook threw');
  }
}

export function notifyCollabResendCancelled(collabMessageId: string, sessionName: string, reason: string): void {
  const mappedSession = pendingCollabQueueEntries.get(collabMessageId);
  if (mappedSession === undefined) return;
  pendingCollabQueueEntries.delete(collabMessageId);
  const resolvedSession = sessionName || mappedSession;
  try {
    collabResendHooks?.onCancelled?.(collabMessageId, resolvedSession, reason);
  } catch (err) {
    logger.warn({ err, collabMessageId, sessionName: resolvedSession, reason }, 'collab resend onCancelled hook threw');
  }
}

export function notifyCollabResendScrubbed(collabMessageId: string, sessionName: string): void {
  pendingCollabQueueEntries.delete(collabMessageId);
  try {
    collabResendHooks?.onScrubbed?.(collabMessageId, sessionName);
  } catch (err) {
    logger.warn({ err, collabMessageId, sessionName }, 'collab resend onScrubbed hook threw');
  }
}

export function hasPendingAuthorityResendForRoot(
  rootSessionName: string,
  resolveRoot: (sessionName: string) => string,
): boolean {
  for (const [sessionName, list] of queues.entries()) {
    if (resolveRoot(sessionName) !== rootSessionName) continue;
    if (list.some((entry) => Boolean(
      entry.collabMessageId
      || entry.sharedActor
      || entry.sharedMachineAuthority
      || entry.ownerMachineAuthority,
    ))) {
      return true;
    }
  }
  return false;
}

/**
 * Subscribe to notifications fired when queued resend entries are removed or
 * drained so backpressured producers (such as cross-server collaboration) can
 * retry without dropping earlier messages.
 */
export function onTransportQueueSpaceAvailable(listener: (sessionName: string) => void): () => void {
  queueSpaceListeners.add(listener);
  return () => {
    queueSpaceListeners.delete(listener);
  };
}

function notifyTransportQueueSpaceAvailable(sessionName: string): void {
  for (const listener of queueSpaceListeners) {
    try {
      listener(sessionName);
    } catch (err) {
      logger.warn({ err, sessionName }, 'transport queue space listener threw');
    }
  }
}

function scrubResendEntryTurnAuthorities(entry: ResendEntry): void {
  delete entry.sharedMachineAuthority;
  delete entry.ownerMachineAuthority;
  delete entry.authorityIssueSeq;
}

function supervisionReferencesMatch(
  durable: QueueSupervisionReference | undefined,
  replay: QueueSupervisionReference | undefined,
): boolean {
  return durable === undefined
    ? replay === undefined
    : replay !== undefined && isDeepStrictEqual(durable, replay);
}

/**
 * R9 wrote supervision authority in the queue row but not its private material,
 * and omitted an active delivery kind that can be inferred from the retained
 * private delegation/supervision marker. Accept only that bounded legacy shape;
 * a metadata-less replay of a stronger durable row remains a conflict.
 */
/**
 * Canonicalize a queue entry / private-material object back to its original
 * delivery identity (`deliveryMode` and `activeTurnDeliveryKind`) whenever
 * immutable ask-deferral snapshots are present, stripping daemon-managed
 * deferral flags and `undefined` keys so SQLite, in-memory resend, and
 * preservation comparisons all enforce the exact same idempotency contract.
 */
/**
 * Overlay ONLY daemon-managed ask-question deferral and effective delivery
 * policy fields from the authoritative SQLite row onto an in-memory resend
 * entry. Never touches request identity, text, recipient, or RAM-only tokens.
 */
function applyDurableAskDispatchPolicy(
  entry: ResendEntry,
  durableMaterialJson: string | undefined,
): ResendEntry {
  if (!durableMaterialJson) return entry;
  try {
    const parsed = JSON.parse(durableMaterialJson) as Record<string, unknown>;
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return entry;
    const parsedQuickCollabMirror = parseQuickCollabMirrorContext(parsed.quickCollabMirror);
    const parsedWakeupCoverage = parseQuickCollabWakeupCoverage(parsed.quickCollabWakeupCoverage);
    const hasAskPolicy = parsed.askQuestionBlocked === true
      || parsed.restoreAppendAfterAsk === true
      || parsed.askDeferredInternal === true
      || Object.prototype.hasOwnProperty.call(parsed, 'askOriginalDeliveryMode')
      || Object.prototype.hasOwnProperty.call(parsed, 'askOriginalActiveTurnDeliveryKind');
    if (
      !hasAskPolicy
      && (!parsedQuickCollabMirror || entry.quickCollabMirror)
      && (!parsedWakeupCoverage || entry.quickCollabWakeupCoverage)
    ) return entry;
    const next: ResendEntry = { ...entry };
    if (parsedQuickCollabMirror && !next.quickCollabMirror) {
      next.quickCollabMirror = parsedQuickCollabMirror;
    }
    if (parsedWakeupCoverage && !next.quickCollabWakeupCoverage) {
      next.quickCollabWakeupCoverage = parsedWakeupCoverage;
    }
    if (!hasAskPolicy) return next;
    delete next.deliveryMode;
    delete next.activeTurnDeliveryKind;
    delete next.askQuestionBlocked;
    delete next.restoreAppendAfterAsk;
    delete next.askDeferredInternal;
    delete next.askOriginalDeliveryMode;
    delete next.askOriginalActiveTurnDeliveryKind;
    if (
      parsed.deliveryMode === MEMORY_MCP_SEND_DELIVERY_MODES.APPEND
      || parsed.deliveryMode === MEMORY_MCP_SEND_DELIVERY_MODES.QUEUE
    ) {
      next.deliveryMode = parsed.deliveryMode;
    }
    if (Object.values(PROVIDER_ACTIVE_TURN_DELIVERY_KINDS).includes(
      parsed.activeTurnDeliveryKind as ProviderActiveTurnDeliveryKind,
    )) {
      next.activeTurnDeliveryKind = parsed.activeTurnDeliveryKind as ProviderActiveTurnDeliveryKind;
    }
    if (parsed.askQuestionBlocked === true) next.askQuestionBlocked = true;
    if (parsed.restoreAppendAfterAsk === true) next.restoreAppendAfterAsk = true;
    if (parsed.askDeferredInternal === true) next.askDeferredInternal = true;
    if (Object.prototype.hasOwnProperty.call(parsed, 'askOriginalDeliveryMode')) {
      next.askOriginalDeliveryMode = (
        parsed.askOriginalDeliveryMode === MEMORY_MCP_SEND_DELIVERY_MODES.APPEND
        || parsed.askOriginalDeliveryMode === MEMORY_MCP_SEND_DELIVERY_MODES.QUEUE
      )
        ? parsed.askOriginalDeliveryMode
        : null;
    }
    if (Object.prototype.hasOwnProperty.call(parsed, 'askOriginalActiveTurnDeliveryKind')) {
      next.askOriginalActiveTurnDeliveryKind = Object.values(PROVIDER_ACTIVE_TURN_DELIVERY_KINDS).includes(
        parsed.askOriginalActiveTurnDeliveryKind as ProviderActiveTurnDeliveryKind,
      )
        ? parsed.askOriginalActiveTurnDeliveryKind as ProviderActiveTurnDeliveryKind
        : null;
    }
    return next;
  } catch {
    return entry;
  }
}

export function canonicalizeOriginalAskPolicy(raw: Record<string, unknown>): Record<string, unknown> {
  const copy: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(raw)) {
    if (value !== undefined) copy[key] = value;
  }
  const hasOrigMode = Object.prototype.hasOwnProperty.call(copy, 'askOriginalDeliveryMode');
  const hasOrigKind = Object.prototype.hasOwnProperty.call(copy, 'askOriginalActiveTurnDeliveryKind');
  if (hasOrigMode) {
    const origMode = copy.askOriginalDeliveryMode;
    if (origMode === null || origMode === undefined) delete copy.deliveryMode;
    else copy.deliveryMode = origMode;
    delete copy.askOriginalDeliveryMode;
  }
  if (hasOrigKind) {
    const origKind = copy.askOriginalActiveTurnDeliveryKind;
    if (origKind === null || origKind === undefined) delete copy.activeTurnDeliveryKind;
    else copy.activeTurnDeliveryKind = origKind;
    delete copy.askOriginalActiveTurnDeliveryKind;
  }
  if (hasOrigMode || hasOrigKind) {
    delete copy.askQuestionBlocked;
    delete copy.restoreAppendAfterAsk;
    delete copy.askDeferredInternal;
  }
  return copy;
}

function privateMaterialMatchesReplay(
  durableJson: string | undefined,
  replayJson: string,
  durableReference: QueueSupervisionReference | undefined,
  replayReference: QueueSupervisionReference | undefined,
): boolean {
  if (durableJson === replayJson) return true;
  if (!durableJson || !supervisionReferencesMatch(durableReference, replayReference)) return false;
  try {
    const durable = JSON.parse(durableJson) as Record<string, unknown>;
    const replay = JSON.parse(replayJson) as Record<string, unknown>;
    delete durable.authorityIssueSeq;
    delete replay.authorityIssueSeq;
    delete durable.nonEvictable;
    delete replay.nonEvictable;
    if (durableReference && durable.supervisionReference === undefined) {
      durable.supervisionReference = durableReference;
    }
    if (durable.activeTurnDeliveryKind === undefined) {
      const delegationReply = durable.delegationReply;
      if (delegationReply && typeof delegationReply === 'object'
        && replay.activeTurnDeliveryKind === 'delegation_reply') {
        durable.activeTurnDeliveryKind = 'delegation_reply';
      } else if (durableReference && durable.deliveryMode === 'append'
        && replay.activeTurnDeliveryKind === 'mcp_message') {
        durable.activeTurnDeliveryKind = 'mcp_message';
      }
    }
    // Compare replays strictly against the snapshotted original delivery identity
    // (retained until the queue row terminates) so exact retries stay idempotent
    // across deferral, FIFO fallback, and release while any mutation conflicts.
    return isDeepStrictEqual(
      canonicalizeOriginalAskPolicy(durable),
      canonicalizeOriginalAskPolicy(replay),
    );
  } catch {
    return false;
  }
}

/**
 * Append an entry. If the queue is already at MAX_RESEND_ENTRIES the oldest
 * entry is discarded (FIFO) so newly-typed messages always take priority.
 */
/**
 * The queue recipient for a live session record, or undefined when the record
 * cannot name a runtime. Callers that hold a SessionRecord must use this so the
 * identity actually reaches the durable row.
 */
export function recipientFromSessionRecord(
  record: { sessionInstanceId?: string | null; runtimeEpoch?: string | null } | null | undefined,
): QueueRecipientIdentity | undefined {
  const sessionInstanceId = record?.sessionInstanceId?.trim();
  const runtimeEpoch = record?.runtimeEpoch?.trim();
  return sessionInstanceId && runtimeEpoch ? { sessionInstanceId, runtimeEpoch } : undefined;
}

export type EnqueueResendResult = {
  accepted: true;
  droppedOldest: boolean;
  pendingVersion: number;
  queueSnapshot?: QueueSnapshot;
  dropSnapshot?: QueueSnapshot;
  staleCronSuperseded?: boolean;
  supersededCronCommandIds?: string[];
} | {
  accepted: false;
  droppedOldest: false;
  pendingVersion: number;
  reason: 'sqlite_enqueue_failed' | 'cancelled' | 'idempotency_conflict' | 'capacity_exhausted';
};

export function enqueueResend(sessionName: string, entry: ResendEntry): EnqueueResendResult {
  return enqueueResendInternal(sessionName, entry, true);
}

/**
 * Persist work from a non-daemon process without creating a second in-memory
 * queue owner. The daemon later rehydrates the row and owns its only drain.
 */
export function enqueueDurableResend(sessionName: string, entry: ResendEntry): EnqueueResendResult {
  return enqueueResendInternal(sessionName, entry, false);
}

function enqueueResendInternal(
  sessionName: string,
  entry: ResendEntry,
  retainInMemory: boolean,
): EnqueueResendResult {
  let list = queues.get(sessionName) ?? [];
  const clientMessageId = entry.clientMessageId?.trim() || randomUUID();
  let droppedOldest = false;
  const schedule = extractCronScheduleId(entry.commandId);
  const neverExpire = entry.noExpiry === true || Boolean(schedule);
  const normalizedEntry: ResendEntry = {
    ...entry,
    clientMessageId,
    ...(entry.nonEvictable || entry.preserveExistingOnFull || neverExpire ? { nonEvictable: true } : {}),
    ...(neverExpire ? { noExpiry: true } : {}),
  };
  const privateMaterialJson = JSON.stringify({
    clientMessageId: normalizedEntry.clientMessageId,
    ...(normalizedEntry.collabMessageId ? { collabMessageId: normalizedEntry.collabMessageId } : {}),
    ...(normalizedEntry.quickCollabMirror ? { quickCollabMirror: normalizedEntry.quickCollabMirror } : {}),
    ...(normalizedEntry.quickCollabWakeupCoverage ? { quickCollabWakeupCoverage: normalizedEntry.quickCollabWakeupCoverage } : {}),
    text: normalizedEntry.text,
    ...(normalizedEntry.providerText != null ? { providerText: normalizedEntry.providerText } : {}),
    ...(normalizedEntry.aliasAudit ? { aliasAudit: normalizedEntry.aliasAudit } : {}),
    ...(normalizedEntry.messageOrigin ? { messageOrigin: normalizedEntry.messageOrigin } : {}),
    ...(normalizedEntry.originSource ? { originSource: normalizedEntry.originSource } : {}),
    ...(normalizedEntry.messagePreamble ? { messagePreamble: normalizedEntry.messagePreamble } : {}),
    ...(normalizedEntry.targetMachineNodeId ? { targetMachineNodeId: normalizedEntry.targetMachineNodeId } : {}),
    ...(normalizedEntry.attachments?.length ? { attachmentRefs: normalizedEntry.attachments } : {}),
    ...(normalizedEntry.sharedActor ? { sharedActorEnvelope: normalizedEntry.sharedActor } : {}),
    ...(normalizedEntry.sharedMachineAuthority ? { sharedMachineAuthority: normalizedEntry.sharedMachineAuthority } : {}),
    ...(normalizedEntry.ownerMachineAuthority ? { ownerMachineAuthority: normalizedEntry.ownerMachineAuthority } : {}),
    ...(normalizedEntry.deliveryMode ? { deliveryMode: normalizedEntry.deliveryMode } : {}),
    ...(normalizedEntry.appendFallbackReason
      ? { appendFallbackReason: normalizedEntry.appendFallbackReason }
      : {}),
    ...(normalizedEntry.activeTurnDeliveryKind
      ? { activeTurnDeliveryKind: normalizedEntry.activeTurnDeliveryKind }
      : {}),
    ...(normalizedEntry.peerAudit ? { peerAudit: normalizedEntry.peerAudit } : {}),
    ...(normalizedEntry.delegationReply ? { delegationReply: normalizedEntry.delegationReply } : {}),
    ...(normalizedEntry.commandMode ? { commandMode: true } : {}),
    ...(normalizedEntry.askAnswer ? { askAnswer: true } : {}),
    ...(normalizedEntry.askAsyncAnswer ? { askAsyncAnswer: true } : {}),
    ...(normalizedEntry.askToolUseId ? { askToolUseId: normalizedEntry.askToolUseId } : {}),
    ...(normalizedEntry.askQuestionEventId ? { askQuestionEventId: normalizedEntry.askQuestionEventId } : {}),
    ...(normalizedEntry.askAnswerCommandId ? { askAnswerCommandId: normalizedEntry.askAnswerCommandId } : {}),
    ...(normalizedEntry.askQuestionBlocked ? { askQuestionBlocked: true } : {}),
    ...(normalizedEntry.restoreAppendAfterAsk ? { restoreAppendAfterAsk: true } : {}),
    ...(normalizedEntry.askDeferredInternal ? { askDeferredInternal: true } : {}),
    ...(Object.prototype.hasOwnProperty.call(normalizedEntry, 'askOriginalDeliveryMode')
      ? { askOriginalDeliveryMode: normalizedEntry.askOriginalDeliveryMode ?? null }
      : {}),
    ...(Object.prototype.hasOwnProperty.call(normalizedEntry, 'askOriginalActiveTurnDeliveryKind')
      ? { askOriginalActiveTurnDeliveryKind: normalizedEntry.askOriginalActiveTurnDeliveryKind ?? null }
      : {}),
    ...(normalizedEntry.askQuestionAutoNudge ? { askQuestionAutoNudge: true } : {}),
    ...(normalizedEntry.timelineCommitted ? { timelineCommitted: true } : {}),
    ...(normalizedEntry.historyCommitted ? { historyCommitted: true } : {}),
    ...(normalizedEntry.supervisionReference
      ? { supervisionReference: normalizedEntry.supervisionReference }
      : {}),
    ...(normalizedEntry.registeredSystemContract
      ? { registeredSystemContract: normalizedEntry.registeredSystemContract }
      : {}),
    ...(normalizedEntry.nonEvictable ? { nonEvictable: true } : {}),
    ...(normalizedEntry.noExpiry ? { noExpiry: true } : {}),
    ...(typeof normalizedEntry.cronOrder === 'number' ? { cronOrder: normalizedEntry.cronOrder } : {}),
    ...(normalizedEntry.cronRun ? { cronRun: normalizedEntry.cronRun } : {}),
  });
  // Stable message ids are replay authority. An exact retry is accepted once;
  // the same id carrying different bytes or recipient context is rejected
  // rather than acknowledged as work that will never be delivered.
  try {
    const existingSnapshot = getTransportQueueStore().readSnapshot(sessionName);
    const existing = existingSnapshot.pendingMessageEntries.find(
      (candidate) => candidate.clientMessageId === clientMessageId,
    );
    if (existing) {
      const existingPrivateMaterial = getTransportQueueStore().readPrivateDispatchMaterial(
        sessionName,
        clientMessageId,
        normalizedEntry.recipient ?? null,
      );
      const local = retainInMemory
        ? list.find((candidate) => candidate.clientMessageId === clientMessageId)
        : undefined;
      const localMatches = !local || (() => {
        const canonical = ({ queuedAt: _q, authorityIssueSeq: _seq, preserveExistingOnFull: _p, nonEvictable: _n, ...rest }: ResendEntry) => (
          canonicalizeOriginalAskPolicy(rest as Record<string, unknown>)
        );
        return isDeepStrictEqual(canonical(local), canonical(normalizedEntry));
      })();
      const durableReference = existing.supervisionReference;
      const referenceMatches = supervisionReferencesMatch(
        durableReference,
        normalizedEntry.supervisionReference,
      );
      const privateMaterialMatches = privateMaterialMatchesReplay(
        existingPrivateMaterial,
        privateMaterialJson,
        durableReference,
        normalizedEntry.supervisionReference,
      )
        // Legacy SQLite-only producers may not have written a private row.
        // Preserve the prior hydration behavior only for identity-less legacy
        // entries; recipient-bound work must match its private authority row.
        || (existingPrivateMaterial === undefined && !normalizedEntry.recipient);
      const exactReplay = existing.text === normalizedEntry.text
        && existing.commandId === normalizedEntry.commandId
        && referenceMatches
        && privateMaterialMatches
        && localMatches;
      if (!exactReplay) {
        return {
          accepted: false,
          droppedOldest: false,
          pendingVersion: existingSnapshot.pendingMessageVersion,
          reason: 'idempotency_conflict',
        };
      }
      const ownedByLiveRuntime = existing.status === 'handoff_inflight'
        || existing.status === 'dispatching';
      if (retainInMemory && !local && !ownedByLiveRuntime) {
        list.push(applyDurableAskDispatchPolicy(normalizedEntry, existingPrivateMaterial));
        queues.set(sessionName, list);
      }
      if (retainInMemory && !ownedByLiveRuntime) {
        recordPendingCollabEntryEnqueued(normalizedEntry, sessionName);
      }
      return {
        accepted: true,
        droppedOldest: false,
        pendingVersion: existingSnapshot.pendingMessageVersion,
        queueSnapshot: existingSnapshot,
      };
    }
    if (
      (normalizedEntry.preserveExistingOnFull || !retainInMemory)
      && (existingSnapshot.pendingMessageEntries.length >= MAX_RESEND_ENTRIES
        || (retainInMemory && list.length >= MAX_RESEND_ENTRIES))
    ) {
      return {
        accepted: false,
        droppedOldest: false,
        pendingVersion: existingSnapshot.pendingMessageVersion,
        reason: 'capacity_exhausted',
      };
    }
  } catch {
    // The transactional enqueue below remains authoritative. This read is only
    // an idempotency fast path and must not turn a store read fault into an
    // acknowledgement.
  }
  if (normalizedEntry.preserveExistingOnFull && retainInMemory && list.length >= MAX_RESEND_ENTRIES) {
    return {
      accepted: false,
      droppedOldest: false,
      pendingVersion: 0,
      reason: 'capacity_exhausted',
    };
  }
  const isNonEvictable = Boolean(normalizedEntry.nonEvictable || normalizedEntry.preserveExistingOnFull);
  const willCoalesceInMemory = Boolean(
    retainInMemory
    && schedule
    && list.some((candidate) => extractCronScheduleId(candidate.commandId) === schedule),
  );
  const evicted = !willCoalesceInMemory && list.length >= MAX_RESEND_ENTRIES
    ? (normalizedEntry.preserveExistingOnFull ? undefined : list.find((candidate) => !candidate.nonEvictable))
    : undefined;
  if (!willCoalesceInMemory && list.length >= MAX_RESEND_ENTRIES && !evicted) {
    return {
      accepted: false,
      droppedOldest: false,
      pendingVersion: 0,
      reason: 'capacity_exhausted',
    };
  }
  let queueSnapshot: QueueSnapshot;
  let dropSnapshot: QueueSnapshot | undefined;
  let sqliteEvictedClientMessageId: string | undefined;
  let supersededCronCommandIds: string[] | undefined;
  try {
    const result = getTransportQueueStore().enqueueWithCapacityEviction({
      sessionName,
      ...(normalizedEntry.recipient ? { recipient: normalizedEntry.recipient } : {}),
      clientMessageId: normalizedEntry.clientMessageId,
      commandId: normalizedEntry.commandId,
      text: normalizedEntry.text,
      now: normalizedEntry.queuedAt,
      privateMaterialJson,
      nonEvictable: isNonEvictable,
      ...(typeof normalizedEntry.cronOrder === 'number' ? { cronOrder: normalizedEntry.cronOrder } : {}),
      maxPendingEntries: MAX_RESEND_ENTRIES,
      preserveExistingOnFull: Boolean(normalizedEntry.preserveExistingOnFull),
      ...(typeof normalizedEntry.authorityIssueSeq === 'number'
        ? { authorityIssueSeq: normalizedEntry.authorityIssueSeq }
        : {}),
      ...(normalizedEntry.supervisionReference ? { supervisionReference: normalizedEntry.supervisionReference } : {}),
    }, evicted?.clientMessageId);
    queueSnapshot = result.queueSnapshot;
    dropSnapshot = result.dropSnapshot;
    sqliteEvictedClientMessageId = result.evictedClientMessageId;
    supersededCronCommandIds = result.supersededCronCommandIds;
    if (result.staleCronSuperseded) {
      return {
        accepted: true,
        droppedOldest: false,
        pendingVersion: queueSnapshot.pendingMessageVersion,
        queueSnapshot,
        staleCronSuperseded: true,
      };
    }
    if (result.cancelled) {
      return {
        accepted: false,
        droppedOldest: false,
        pendingVersion: queueSnapshot.pendingMessageVersion,
        reason: 'cancelled',
      };
    }
    if (result.capacityExhausted) {
      return {
        accepted: false,
        droppedOldest: false,
        pendingVersion: queueSnapshot.pendingMessageVersion,
        reason: 'capacity_exhausted',
      };
    }
  } catch (err) {
    const existingSnapshot = (() => {
      try {
        return getTransportQueueStore().readSnapshot(sessionName);
      } catch {
        return null;
      }
    })();
    const existing = existingSnapshot?.pendingMessageEntries.find(
      (candidate) => candidate.clientMessageId === clientMessageId,
    );
    const existingPrivateMaterial = existingSnapshot
      ? getTransportQueueStore().readPrivateDispatchMaterial(
          sessionName,
          clientMessageId,
          normalizedEntry.recipient ?? null,
        )
      : undefined;
    const exactConcurrentReplay = Boolean(
      existing
      && existing.text === normalizedEntry.text
      && existing.commandId === normalizedEntry.commandId
      && supervisionReferencesMatch(existing.supervisionReference, normalizedEntry.supervisionReference)
      && (
        privateMaterialMatchesReplay(
          existingPrivateMaterial,
          privateMaterialJson,
          existing.supervisionReference,
          normalizedEntry.supervisionReference,
        )
        || (existingPrivateMaterial === undefined && !normalizedEntry.recipient)
      ),
    );
    if (exactConcurrentReplay && existingSnapshot) {
      queueSnapshot = existingSnapshot;
      logger.warn(
        { err, sessionName, commandId: entry.commandId, clientMessageId: normalizedEntry.clientMessageId },
        'transport queue sqlite enqueue found existing live entry; preserving resend memory handoff',
      );
    } else if (existing) {
      return {
        accepted: false,
        droppedOldest: false,
        pendingVersion: existingSnapshot?.pendingMessageVersion ?? bumpTransportQueueRevision(sessionName),
        reason: 'idempotency_conflict',
      };
    } else {
      logger.warn({ err, sessionName, commandId: entry.commandId }, 'transport queue sqlite enqueue failed for resend entry; resend enqueue rejected');
      return {
        accepted: false,
        droppedOldest: false,
        pendingVersion: bumpTransportQueueRevision(sessionName),
        reason: 'sqlite_enqueue_failed',
      };
    }
  }
  if (!retainInMemory) {
    return {
      accepted: true,
      droppedOldest: false,
      pendingVersion: queueSnapshot.pendingMessageVersion,
      queueSnapshot,
      ...(dropSnapshot ? { dropSnapshot } : {}),
      ...(supersededCronCommandIds ? { supersededCronCommandIds } : {}),
    };
  }
  // The durable store marks older pending fires as superseded. Mirror that
  // decision in the in-memory holder so a same-process drain cannot replay
  // entries that were already coalesced in SQLite.
  if (schedule) {
    const before = list.length;
    const incomingOrder = typeof normalizedEntry.cronOrder === 'number' && Number.isFinite(normalizedEntry.cronOrder)
      ? normalizedEntry.cronOrder
      : normalizedEntry.queuedAt;
    if (list.some((candidate) => (
      extractCronScheduleId(candidate.commandId) === schedule
      && (typeof candidate.cronOrder === 'number' && Number.isFinite(candidate.cronOrder)
        ? candidate.cronOrder
        : candidate.queuedAt) > incomingOrder
    ))) {
      return {
        accepted: true,
        droppedOldest: false,
        pendingVersion: queueSnapshot.pendingMessageVersion,
        queueSnapshot,
        staleCronSuperseded: true,
      };
    }
    const kept = list.filter((candidate) => extractCronScheduleId(candidate.commandId) !== schedule);
    if (kept.length !== before) {
      list = kept;
      queues.set(sessionName, list);
      bumpTransportQueueRevision(sessionName);
    }
  }
  const evictIdToMirror = sqliteEvictedClientMessageId ?? evicted?.clientMessageId;
  if (evictIdToMirror) {
    const idx = list.findIndex((candidate) => candidate.clientMessageId === evictIdToMirror);
    if (idx >= 0) {
      const [removed] = list.splice(idx, 1);
      droppedOldest = true;
      if (removed?.collabMessageId) {
        notifyCollabResendCancelled(removed.collabMessageId, sessionName, 'evicted');
      }
      logger.warn(
        { sessionName, droppedCommandId: removed?.commandId, size: list.length + 1 },
        'transport resend queue full — dropped oldest entry',
      );
    }
  } else if (list.length >= MAX_RESEND_ENTRIES) {
    const evictIdx = list.findIndex((candidate) => !candidate.nonEvictable);
    if (evictIdx >= 0) {
      const [removed] = list.splice(evictIdx, 1);
      droppedOldest = true;
      if (removed?.collabMessageId) {
        notifyCollabResendCancelled(removed.collabMessageId, sessionName, 'evicted');
      }
      logger.warn(
        { sessionName, droppedCommandId: removed?.commandId, size: list.length + 1 },
        'transport resend queue full — dropped oldest entry',
      );
    }
  }
  list.push(normalizedEntry);
  queues.set(sessionName, list);
  recordPendingCollabEntryEnqueued(normalizedEntry, sessionName);
  return { accepted: true, droppedOldest, pendingVersion: queueSnapshot.pendingMessageVersion, queueSnapshot, ...(dropSnapshot ? { dropSnapshot } : {}) };
}

/** Non-mutating snapshot of the queue for UI / diagnostics. */
export function getResendEntries(sessionName: string): ResendEntry[] {
  return [...(queues.get(sessionName) ?? [])];
}

/** Non-mutating snapshot of non-expired entries for UI / diagnostics. */
export function getFreshResendEntries(sessionName: string, nowMs: number = Date.now()): ResendEntry[] {
  return (queues.get(sessionName) ?? []).filter(
    (entry) => isNeverExpireResendEntry(entry) || nowMs - entry.queuedAt <= RESEND_EXPIRY_MS,
  );
}

/** Non-mutating snapshot of every resend queue for daemon status diagnostics. */
export function listResendQueues(): Array<{ sessionName: string; entries: ResendEntry[] }> {
  return [...queues.entries()].map(([sessionName, entries]) => ({
    sessionName,
    entries: [...entries],
  }));
}

/** Non-mutating snapshot of every queue, excluding TTL-expired zombie entries. */
export function listFreshResendQueues(nowMs: number = Date.now()): Array<{ sessionName: string; entries: ResendEntry[] }> {
  return [...queues.entries()]
    .map(([sessionName, entries]) => ({
      sessionName,
      entries: entries.filter((entry) => isNeverExpireResendEntry(entry) || nowMs - entry.queuedAt <= RESEND_EXPIRY_MS),
    }))
    .filter((queue) => queue.entries.length > 0);
}

/** Number of entries currently queued for a session. */
export function getResendCount(sessionName: string): number {
  return queues.get(sessionName)?.length ?? 0;
}

/**
 * Scrub all in-memory turn authority tokens from resend queues (e.g. on ServerLink disconnect),
 * preserving `sharedActor` so participant-origin queued messages still fail closed when drained.
 */
export function scrubResendQueueTurnAuthorities(): void {
  resendScrubGeneration += 1;
  for (const [sessionName, list] of queues.entries()) {
    const kept: ResendEntry[] = [];
    const droppedCollab: ResendEntry[] = [];
    for (const entry of list) {
      scrubResendEntryTurnAuthorities(entry);
      if (entry.collabMessageId) {
        droppedCollab.push(entry);
      } else {
        kept.push(entry);
      }
    }
    if (droppedCollab.length > 0) {
      if (kept.length > 0) {
        queues.set(sessionName, kept);
      } else {
        queues.delete(sessionName);
      }
      bumpTransportQueueRevision(sessionName);
      for (const entry of droppedCollab) {
        if (entry.clientMessageId) {
          try {
            getTransportQueueStore().drop(
              sessionName,
              entry.clientMessageId,
              'user_cleared',
              undefined,
              entry.recipient ?? null,
            );
          } catch (err) {
            logger.warn({ err, sessionName, commandId: entry.commandId }, 'transport queue sqlite drop failed for scrubbed collab resend entry');
          }
        }
        if (entry.collabMessageId) {
          notifyCollabResendScrubbed(entry.collabMessageId, sessionName);
        }
      }
      notifyTransportQueueSpaceAvailable(sessionName);
      notifyRootTreeBusyReleased(sessionName);
    }
  }
  for (const batch of inFlightDrainedBatches) {
    for (const entry of batch) scrubResendEntryTurnAuthorities(entry);
  }
}

/** Expire stale resend entries before projecting queue state without dispatching. */
export function expireResendEntries(sessionName: string, nowMs: number = Date.now()): QueueSnapshot | undefined {
  const list = queues.get(sessionName);
  if (!list || list.length === 0) return undefined;

  const freshEntries = list.filter((entry) => isNeverExpireResendEntry(entry) || nowMs - entry.queuedAt <= RESEND_EXPIRY_MS);
  const expiredEntries = list.filter((entry) => !isNeverExpireResendEntry(entry) && nowMs - entry.queuedAt > RESEND_EXPIRY_MS);
  if (expiredEntries.length === 0) return undefined;

  if (freshEntries.length > 0) {
    queues.set(sessionName, freshEntries);
  } else {
    queues.delete(sessionName);
  }
  bumpTransportQueueRevision(sessionName);

  let snapshot: QueueSnapshot | undefined;
  for (const entry of expiredEntries) {
    if (entry.collabMessageId) {
      notifyCollabResendCancelled(entry.collabMessageId, sessionName, 'expired');
    }
    const clientMessageId = entry.clientMessageId;
    if (!clientMessageId) {
      logger.warn({ sessionName, commandId: entry.commandId }, 'transport queue mark expired skipped for resend entry without clientMessageId');
      continue;
    }
    try {
      snapshot = entry.collabMessageId
        ? getTransportQueueStore().drop(sessionName, clientMessageId, 'expired', nowMs, entry.recipient ?? null)
        : getTransportQueueStore().markFailed(sessionName, clientMessageId, 'expired', nowMs);
    } catch (err) {
      logger.warn({ err, sessionName, commandId: entry.commandId }, 'transport queue sqlite mark expired failed for resend projection');
    }
  }
  logger.info(
    { sessionName, expiredCount: expiredEntries.length, freshCount: freshEntries.length },
    'transport resend expired stale entries before queue projection',
  );
  notifyTransportQueueSpaceAvailable(sessionName);
  notifyRootTreeBusyReleased(sessionName);
  return snapshot;
}

/** Drop queued entries matching a predicate. Returns the number removed. */
export function removeResendEntries(
  sessionName: string,
  predicate: (entry: ResendEntry) => boolean,
): number {
  const list = queues.get(sessionName);
  if (!list || list.length === 0) return 0;
  const kept = list.filter((entry) => !predicate(entry));
  const removed = list.length - kept.length;
  if (kept.length === 0) {
    queues.delete(sessionName);
  } else if (removed > 0) {
    queues.set(sessionName, kept);
  }
  if (removed > 0) bumpTransportQueueRevision(sessionName);
  if (removed > 0) {
    for (const entry of list) {
      if (predicate(entry)) {
        if (entry.collabMessageId) {
          notifyCollabResendCancelled(entry.collabMessageId, sessionName, 'removed');
        }
        if (!entry.clientMessageId) {
          logger.warn({ sessionName, commandId: entry.commandId }, 'transport queue drop skipped for resend entry without clientMessageId');
          continue;
        }
        try {
          getTransportQueueStore().drop(
            sessionName,
            entry.clientMessageId,
            'user_cleared',
            undefined,
            entry.recipient ?? null,
          );
        } catch (err) {
          logger.warn({ err, sessionName, commandId: entry.commandId }, 'transport queue sqlite drop failed for removed resend entry');
        }
      }
    }
    notifyTransportQueueSpaceAvailable(sessionName);
    notifyRootTreeBusyReleased(sessionName);
  }
  return removed;
}

/** Drop every queued entry for a session. Used by /stop, /clear, session delete. */
export function clearResend(
  sessionName: string,
  reason: QueueResetReason | QueueDropReason = 'user_clear',
): QueueSnapshot | undefined {
  let snapshot: QueueSnapshot | undefined;
  bumpTransportQueueRevision(sessionName);
  // UNCONDITIONAL. This used to run only when the in-memory map still held the
  // session, so runtime-written rows, post-drain rows and every row surviving a
  // daemon restart were invisible to "clear" -- durable work a later same-named
  // session could then drain.
  try {
    const store = getTransportQueueStore();
    if (reason === 'user_clear' || reason === 'sqlite_restore' || reason === 'runtime_recreated' || reason === 'authority_corrupt_reinitialized') {
      snapshot = store.reset(sessionName, reason);
    } else {
      snapshot = store.dropAll(sessionName, reason);
      if (reason === 'session_removed') {
        // dropAll deletes rows but PRESERVES queue_epoch/queue_authority_id, so a
        // new session reusing this name inherited the removed session's authority.
        // Removal must rotate it.
        store.reset(sessionName, 'runtime_recreated');
      }
    }
  } catch (err) {
    logger.warn({ err, sessionName, reason }, 'transport queue sqlite clear failed for clearResend');
  }
  const previousEntries = queues.get(sessionName) ?? [];
  queues.delete(sessionName);
  for (const entry of previousEntries) {
    if (entry.collabMessageId) {
      notifyCollabResendCancelled(entry.collabMessageId, sessionName, String(reason));
    }
  }
  notifyTransportQueueSpaceAvailable(sessionName);
  notifyRootTreeBusyReleased(sessionName);
  return snapshot;
}

/**
 * Clear the in-memory offline resend buffer and terminal failed SQLite rows
 * for explicit `/clear` while preserving active `queued` and `handoff_inflight`
 * durable rows, their private material, and delivery/cancellation tombstones.
 */
export function clearResendBufferForConversationClear(
  sessionName: string,
  reason: QueueDropReason = 'user_cleared',
): { clearedCount: number; snapshot: QueueSnapshot } | undefined {
  const previousEntries = queues.get(sessionName) ?? [];
  queues.delete(sessionName);
  let result: { clearedCount: number; snapshot: QueueSnapshot } | undefined;
  try {
    result = getTransportQueueStore().clearTerminalFailedEntries(sessionName);
  } catch (err) {
    logger.warn({ err, sessionName, reason }, 'transport queue sqlite clearTerminalFailedEntries failed for /clear');
  }
  const preservedLiveIds = new Set(
    (result?.snapshot.pendingMessageEntries ?? []).map((entry) => entry.clientMessageId),
  );
  if (previousEntries.length > 0 || (result?.clearedCount ?? 0) > 0) {
    bumpTransportQueueRevision(sessionName);
  }
  for (const entry of previousEntries) {
    if (entry.collabMessageId && (!entry.clientMessageId || !preservedLiveIds.has(entry.clientMessageId))) {
      notifyCollabResendCancelled(entry.collabMessageId, sessionName, String(reason));
    }
  }
  if (previousEntries.length > 0 || (result?.clearedCount ?? 0) > 0) {
    notifyTransportQueueSpaceAvailable(sessionName);
    notifyRootTreeBusyReleased(sessionName);
  }
  return result;
}

/** Drop every queued entry everywhere. Test helper. */
export function clearAllResend(): void {
  // Durable state is cleared for EVERY session that has any, not just the ones
  // with a live memory mirror; outside VITEST this used to touch memory only.
  try {
    const store = getTransportQueueStore();
    for (const sessionName of new Set([...queues.keys(), ...store.listSessionNames()])) {
      try {
        store.reset(sessionName, 'user_clear');
      } catch (err) {
        logger.warn({ err, sessionName }, 'transport queue sqlite clear failed for clearAllResend');
      }
    }
  } catch (err) {
    logger.warn({ err }, 'transport queue store unavailable for clearAllResend');
  }
  queues.clear();
  pendingCollabQueueEntries.clear();
  clearAllTransportQueueRevisions();
  if (process.env.VITEST) resetTransportQueueStoreForTests();
}

/**
 * The exact SQLite lease transferred with one resend row.  Dispatchers that
 * stage the row in TransportSessionRuntime must pass this capability through;
 * the runtime then owns the existing handoff instead of releasing/re-enqueuing
 * the same clientMessageId through a second durable ownership cycle.
 */
export interface ResendHandoffOwnership {
  clientMessageId: string;
  handoffId: string;
}

export type ResendDispatcher = (
  entry: ResendEntry,
  ownership: ResendHandoffOwnership,
) => Promise<unknown> | unknown;
export const RESEND_DISPATCH_CONTROL = {
  RETRY: 'retry',
  STALE: 'stale',
} as const;

/**
 * Optional callback invoked once at the end of `drainResend` when one or more
 * entries were dropped because they exceeded `RESEND_EXPIRY_MS` (TTL).
 *
 * Added by audit 0419d1ac-1f4 (N-R6 / O4) so callers — typically the
 * transport-session restore / launch path in `src/agent/session-manager.ts`
 * — can emit a user-visible `assistant.text` summary telling the user that
 * N queued messages timed out. Earlier behaviour only logged at `info`
 * level; the user had no signal that their messages were lost.
 *
 * We pass a `count` rather than the entries themselves to keep the
 * timeline emit lightweight (no leaking of original text into the summary).
 * Callers needing per-entry diagnostics can read the existing `logger.info`
 * trail.
 */
export type ResendExpireCallback = (info: { expiredCount: number }) => void;
export type ResendDispatchFailureCallback = (info: { failedCount: number }) => void;
export type ResendDeliveryCallback = (info: { deliveryFacts: QueueDeliveryFact[] }) => void;

/**
 * Drain and dispatch. Fresh entries first acquire a committed SQLite handoff
 * lease. If the lease cannot be written, the in-memory holder is preserved and
 * dispatch does not begin. Expired entries are removed only after their failed
 * status commits.
 *
 * Returns the number of entries successfully dispatched.
 *
 * Optional `onExpired` callback runs once at the end of the drain if any
 * entries were skipped for TTL (audit 0419d1ac-1f4). It is called only
 * when `expiredCount > 0` and runs after every entry has been processed,
 * keeping the timeline emit out of the per-entry inner loop.
 */
export async function drainResend(
  sessionName: string,
  dispatch: ResendDispatcher,
  onExpired?: ResendExpireCallback,
  onDispatchFailed?: ResendDispatchFailureCallback,
  onDelivered?: ResendDeliveryCallback,
  /**
   * The identity of the LIVE runtime asking to drain, captured when that runtime
   * was constructed. It must be supplied by the caller and is never derived from
   * the rows: reading it off the queued entry let the row authorise itself, so a
   * same-named successor "proved" the previous instance's identity simply by
   * draining its work. Absent identity drains only identity-less legacy rows.
   */
  recipient?: QueueRecipientIdentity | null,
): Promise<number> {
  const list = queues.get(sessionName);
  if (!list || list.length === 0) return 0;

  const now = Date.now();
  const store = getTransportQueueStore();
  // Drop stale in-memory mirrors that already have a durable delivery tombstone
  // for this recipient/epoch so they never block subsequent fresh resends.
  const activeList = list.filter((entry) => {
    const id = entry.clientMessageId;
    if (!id) return true;
    const sameRecipient = !recipient
      ? !entry.recipient
      : (entry.recipient?.sessionInstanceId === recipient.sessionInstanceId
        && entry.recipient?.runtimeEpoch === recipient.runtimeEpoch);
    if (!sameRecipient) return true;
    try {
      if (store.hasDeliveryTombstone(sessionName, id)) {
        logger.debug({ sessionName, clientMessageId: id }, 'dropping already-delivered resend mirror before handoff lease');
        return false;
      }
    } catch {
      // Conservative: retain entry if tombstone lookup is unavailable.
    }
    return true;
  });
  if (activeList.length !== list.length) {
    if (activeList.length === 0) {
      queues.delete(sessionName);
      bumpTransportQueueRevision(sessionName);
      return 0;
    }
    queues.set(sessionName, activeList);
    bumpTransportQueueRevision(sessionName);
  }
  const freshEntries = activeList.filter((entry) => isNeverExpireResendEntry(entry) || now - entry.queuedAt <= RESEND_EXPIRY_MS);
  const expiredEntries = activeList.filter((entry) => !isNeverExpireResendEntry(entry) && now - entry.queuedAt > RESEND_EXPIRY_MS);
  const freshClientMessageIds = freshEntries.map((entry) => entry.clientMessageId).filter((id): id is string => typeof id === 'string' && id.length > 0);
  if (freshClientMessageIds.length !== freshEntries.length) {
    logger.warn({ sessionName }, 'transport resend drain blocked: entry missing clientMessageId');
    return 0;
  }
  let handoffs = new Map<string, { handoffId: string; privateMaterialJson?: string }>();
  try {
    const leased = store.markHandoffInFlight(
      sessionName,
      freshClientMessageIds,
      RESEND_EXPIRY_MS,
      now,
      // Caller-supplied LIVE identity. A same-named successor leases nothing, so
      // the drain aborts rather than delivering another instance's work.
      recipient ?? null,
    );
    if (leased.length !== freshEntries.length) {
      // Release every lease acquired by THIS incomplete call so fresh entries
      // are never stranded in handoff_inflight.
      const leasedByHandoffId = new Map<string, string[]>();
      for (const item of leased) {
        const ids = leasedByHandoffId.get(item.handoffId) ?? [];
        ids.push(item.entry.clientMessageId);
        leasedByHandoffId.set(item.handoffId, ids);
      }
      for (const [handoffId, ids] of leasedByHandoffId) {
        try {
          store.releaseHandoff(sessionName, handoffId, ids);
        } catch (releaseErr) {
          logger.warn({ err: releaseErr, sessionName, handoffId, ids }, 'failed to release partial resend handoff leases');
        }
      }
      logger.warn({ sessionName, requested: freshEntries.length, leased: leased.length }, 'transport queue sqlite handoff lease incomplete for resend drain');
      return 0;
    }
    handoffs = new Map(leased.map((item) => [
      item.entry.clientMessageId,
      { handoffId: item.handoffId, privateMaterialJson: item.privateMaterialJson },
    ]));
  } catch (err) {
    logger.warn({ err, sessionName }, 'transport queue sqlite handoff mark failed for resend drain; preserving resend queue');
    return 0;
  }
  queues.delete(sessionName);
  bumpTransportQueueRevision(sessionName);
  const fence = captureTurnAuthorityFence();
  const capturedResendScrubGen = resendScrubGeneration;
  const wasScrubbed = () => resendScrubGeneration !== capturedResendScrubGen || !fence.isCurrent();
  let dispatched = 0;
  let expiredCount = 0;
  let failedCount = 0;
  let staleCount = 0;
  const retryEntries: ResendEntry[] = [];
  inFlightDrainedBatches.add(activeList);
  try {
    for (const entry of activeList) {
      if (!isNeverExpireResendEntry(entry) && now - entry.queuedAt > RESEND_EXPIRY_MS) {
        if (entry.collabMessageId) {
          notifyCollabResendCancelled(entry.collabMessageId, sessionName, 'expired');
        }
        if (!entry.clientMessageId) {
          logger.warn({ sessionName, commandId: entry.commandId }, 'transport queue mark expired skipped for resend entry without clientMessageId');
          continue;
        }
        expiredCount += 1;
        try {
          if (entry.collabMessageId) {
            getTransportQueueStore().drop(sessionName, entry.clientMessageId, 'expired', now, recipient ?? entry.recipient ?? null);
          } else {
            getTransportQueueStore().markFailed(sessionName, entry.clientMessageId, 'expired', now);
          }
        } catch (err) {
          logger.warn({ err, sessionName, commandId: entry.commandId }, 'transport queue sqlite mark expired failed for resend entry');
        }
        logger.info(
          { sessionName, commandId: entry.commandId, ageMs: now - entry.queuedAt },
          'transport resend entry expired — dropping without redelivery',
        );
        continue;
      }
      try {
        const clientMessageId = entry.clientMessageId;
        if (!clientMessageId) {
          failedCount += 1;
          logger.warn({ sessionName, commandId: entry.commandId }, 'transport resend dispatch finalized as failed: missing clientMessageId');
          continue;
        }
        const leasedHandoff = handoffs.get(clientMessageId);
        const handoffId = leasedHandoff?.handoffId;
        if (!handoffId) {
          failedCount += 1;
          logger.warn({ sessionName, commandId: entry.commandId, clientMessageId }, 'transport resend dispatch missing committed handoff ownership');
          continue;
        }
        if (wasScrubbed()) {
          scrubResendEntryTurnAuthorities(entry);
          if (entry.collabMessageId) {
            getTransportQueueStore().drop(sessionName, clientMessageId, 'user_cleared', now, recipient ?? entry.recipient ?? null);
            handoffs.delete(clientMessageId);
            staleCount += 1;
            notifyCollabResendScrubbed(entry.collabMessageId, sessionName);
            continue;
          }
        }
        // Apply only the durable row's effective ask-question deferral policy so
        // an exact retry sitting in memory cannot override FIFO isolation or
        // bypass a cleared/restored delivery mode on the next drain.
        const dispatchEntry = applyDurableAskDispatchPolicy(entry, leasedHandoff.privateMaterialJson);
        if (dispatchEntry.quickCollabMirror && dispatchEntry.clientMessageId) {
          notifyQuickCollabMirrorRestored(sessionName, dispatchEntry.clientMessageId, dispatchEntry.quickCollabMirror);
        }
        // This is the only ownership transfer edge.  The durable row stays
        // handoff_inflight while the callback either delivers it directly or
        // stages it in the runtime under this exact capability.  Making the row
        // queued before dispatch lets restore/reconnect rehydrate it a second
        // time; forcing the runtime to acquire another lease parks APPEND rows.
        const dispatchResult = await dispatch(dispatchEntry, { clientMessageId, handoffId });
        if (dispatchResult === RESEND_DISPATCH_CONTROL.RETRY) {
          getTransportQueueStore().releaseHandoff(sessionName, handoffId, [clientMessageId]);
          handoffs.delete(clientMessageId);
          if (wasScrubbed()) {
            scrubResendEntryTurnAuthorities(entry);
            if (entry.collabMessageId) {
              getTransportQueueStore().drop(sessionName, clientMessageId, 'user_cleared', now, recipient ?? entry.recipient ?? null);
              staleCount += 1;
              notifyCollabResendScrubbed(entry.collabMessageId, sessionName);
              continue;
            }
          }
          retryEntries.push(entry);
          continue;
        }
        if (dispatchResult === RESEND_DISPATCH_CONTROL.STALE) {
          // Stale lifecycle authority is not delivery. Delete the live row and
          // private material without creating a delivery tombstone/evidence.
          getTransportQueueStore().drop(sessionName, clientMessageId, 'user_cleared', now, recipient ?? null);
          handoffs.delete(clientMessageId);
          staleCount += 1;
          if (entry.collabMessageId) {
            notifyCollabResendCancelled(entry.collabMessageId, sessionName, 'stale');
          }
          continue;
        }
        if (dispatchResult !== 'queued' && dispatchResult !== 'appended') {
          try {
            const result = getTransportQueueStore().finalizeSentBatch(
              sessionName,
              [clientMessageId],
              undefined,
              undefined,
              recipient ?? null,
            );
            if (result.deliveryFacts.length > 0) onDelivered?.({ deliveryFacts: result.deliveryFacts });
          } catch (err) {
            logger.warn({ err, sessionName, commandId: entry.commandId }, 'transport queue sqlite finalizeSent failed for resend entry');
          }
        }
        if (entry.collabMessageId && (dispatchResult === 'sent' || dispatchResult === 'appended')) {
          notifyCollabResendAdmitted(entry.collabMessageId, sessionName);
        }
        // queued/appended means the runtime now owns this exact lease; sent was
        // finalized above.  In either case the resend holder must never release
        // or rehydrate the row again.
        handoffs.delete(clientMessageId);
        dispatched++;
        logger.info(
          { sessionName, commandId: entry.commandId, dispatchResult },
          dispatchResult === 'queued'
            ? 'transport resend accepted into runtime queue after reconnect'
            : 'transport resend delivered after reconnect',
        );
      } catch (err) {
        failedCount += 1;
        if (entry.collabMessageId) {
          notifyCollabResendCancelled(entry.collabMessageId, sessionName, 'dispatch_failed');
        }
        const clientMessageId = entry.clientMessageId;
        if (!clientMessageId) {
          logger.warn({ err, sessionName, commandId: entry.commandId }, 'transport queue sqlite mark failed skipped for resend entry without clientMessageId');
          continue;
        }
        try {
          if (entry.collabMessageId) {
            // Un-admitted/un-ACKed collab payloads remain server-recoverable under the same deterministic clientMessageId;
            // leaving a terminal 'failed' row would reject reconnect replay on PK collision.
            getTransportQueueStore().drop(sessionName, clientMessageId, 'user_cleared', now, recipient ?? entry.recipient ?? null);
          } else {
            getTransportQueueStore().markFailed(sessionName, clientMessageId, 'dispatch_failed', now);
          }
          handoffs.delete(clientMessageId);
        } catch (storeErr) {
          logger.warn({ err: storeErr, sessionName, commandId: entry.commandId }, 'transport queue sqlite mark failed failed for resend entry');
        }
        logger.warn(
          { err, sessionName, commandId: entry.commandId },
          'transport resend dispatch failed — dropping entry to avoid loops',
        );
      }
    }
    if (retryEntries.length > 0) {
      if (wasScrubbed()) {
        for (const entry of retryEntries) scrubResendEntryTurnAuthorities(entry);
      }
      const concurrent = queues.get(sessionName) ?? [];
      const retriedIds = new Set(retryEntries.map((entry) => entry.clientMessageId));
      queues.set(sessionName, [
        ...retryEntries,
        ...concurrent.filter((entry) => !retriedIds.has(entry.clientMessageId)),
      ]);
      bumpTransportQueueRevision(sessionName);
    }
  } finally {
    inFlightDrainedBatches.delete(activeList);
  }
  if (expiredCount > 0 && onExpired) {
    try {
      onExpired({ expiredCount });
    } catch (err) {
      logger.warn({ err, sessionName, expiredCount }, 'drainResend: onExpired callback threw');
    }
  }
  if (failedCount > 0 && onDispatchFailed) {
    try {
      onDispatchFailed({ failedCount });
    } catch (err) {
      logger.warn({ err, sessionName, failedCount }, 'drainResend: onDispatchFailed callback threw');
    }
  }
  if (dispatched > 0 || expiredCount > 0 || failedCount > 0 || staleCount > 0) {
    notifyTransportQueueSpaceAvailable(sessionName);
    notifyRootTreeBusyReleased(sessionName);
  }
  return dispatched;
}
