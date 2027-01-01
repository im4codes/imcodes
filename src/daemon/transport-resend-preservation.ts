import type { PendingTransportMessage, TransportSessionRuntime } from '../agent/transport-session-runtime.js';
import { isDeepStrictEqual } from 'node:util';
import { canonicalizeOriginalAskPolicy, enqueueResend, getResendCount, getResendEntries, recipientFromSessionRecord, type ResendEntry } from './transport-resend-queue.js';
import { getSession } from '../store/session-store.js';
import { getTransportQueueStore } from './transport-queue-store.js';

export interface TransportRuntimeQueuePreservationResult {
  beforeCount: number;
  afterCount: number;
  preservedCount: number;
  /** Entries refused because an existing id carried different private authority or queue was full. */
  rejectedCount: number;
  /** Entries evicted because queue capacity was reached while preserving. */
  evictedCount: number;
  activeCount: number;
  pendingCount: number;
}

function canonicalResendComparisonShape(entry: Pick<
  ResendEntry,
  | 'text'
  | 'providerText'
  | 'aliasAudit'
  | 'messageOrigin'
  | 'messagePreamble'
  | 'targetMachineNodeId'
  | 'attachments'
  | 'sharedActor'
  | 'sharedMachineAuthority'
  | 'ownerMachineAuthority'
  | 'deliveryMode'
  | 'appendFallbackReason'
  | 'activeTurnDeliveryKind'
  | 'peerAudit'
  | 'delegationReply'
  | 'commandMode'
  | 'askAnswer'
  | 'askAsyncAnswer'
  | 'askToolUseId'
  | 'askQuestionEventId'
  | 'askAnswerCommandId'
  | 'askQuestionBlocked'
  | 'restoreAppendAfterAsk'
  | 'askDeferredInternal'
  | 'askOriginalDeliveryMode'
  | 'askOriginalActiveTurnDeliveryKind'
  | 'askQuestionAutoNudge'
  | 'supervisionReference'
  | 'timelineCommitted'
  | 'historyCommitted'
  | 'registeredSystemContract'
  | 'collabMessageId'
  | 'quickCollabWakeupCoverage'
>) {
  return canonicalizeOriginalAskPolicy({
    text: entry.text,
    providerText: entry.providerText,
    aliasAudit: entry.aliasAudit,
    messageOrigin: entry.messageOrigin,
    messagePreamble: entry.messagePreamble,
    targetMachineNodeId: entry.targetMachineNodeId,
    attachments: entry.attachments,
    sharedActor: entry.sharedActor,
    sharedMachineAuthority: entry.sharedMachineAuthority,
    ownerMachineAuthority: entry.ownerMachineAuthority,
    deliveryMode: entry.deliveryMode,
    appendFallbackReason: entry.appendFallbackReason,
    activeTurnDeliveryKind: entry.activeTurnDeliveryKind,
    peerAudit: entry.peerAudit,
    delegationReply: entry.delegationReply,
    commandMode: entry.commandMode,
    askAnswer: entry.askAnswer,
    askAsyncAnswer: entry.askAsyncAnswer,
    askToolUseId: entry.askToolUseId,
    askQuestionEventId: entry.askQuestionEventId,
    askAnswerCommandId: entry.askAnswerCommandId,
    askQuestionBlocked: entry.askQuestionBlocked,
    restoreAppendAfterAsk: entry.restoreAppendAfterAsk,
    askDeferredInternal: entry.askDeferredInternal,
    askOriginalDeliveryMode: entry.askOriginalDeliveryMode,
    askOriginalActiveTurnDeliveryKind: entry.askOriginalActiveTurnDeliveryKind,
    askQuestionAutoNudge: entry.askQuestionAutoNudge,
    supervisionReference: entry.supervisionReference,
    timelineCommitted: entry.timelineCommitted,
    historyCommitted: entry.historyCommitted,
    registeredSystemContract: entry.registeredSystemContract,
    collabMessageId: entry.collabMessageId,
    quickCollabWakeupCoverage: entry.quickCollabWakeupCoverage,
  });
}

function preserveEntries(
  sessionName: string,
  entries: PendingTransportMessage[],
  seenSnapshotIds: Set<string>,
  existingIds: Set<string>,
  legacyByCommandId: Map<string, ReturnType<typeof getResendEntries>[number]>,
  recipient: ReturnType<typeof recipientFromSessionRecord>,
  durableStatuses: Map<string, string>,
  preserveExistingOnFull: boolean,
): { preservedCount: number; rejectedCount: number; evictedCount: number } {
  let preservedCount = 0;
  let rejectedCount = 0;
  let evictedCount = 0;
  for (const entry of entries) {
    if (seenSnapshotIds.has(entry.clientMessageId)) continue;
    seenSnapshotIds.add(entry.clientMessageId);
    // Busy-only steering notifications belong strictly to the original active
    // turn; never copy them into durable resend storage across restart/reconnect.
    if (entry.busyOnlySteering === true) continue;
    // A dispatching/handoff row is already owned by the previous runtime. It
    // may have crossed the provider boundary, so copying its active payload to
    // the resend holder would turn a reconnect into a duplicate delivery. The
    // durable lease remains quarantined until expiry, when normal recovery can
    // retry it under the same id if no acceptance tombstone arrived.
    const durableStatus = durableStatuses.get(entry.clientMessageId);
    if (durableStatus === 'handoff_inflight' || durableStatus === 'dispatching') continue;
    if (!durableStatus) {
      try {
        if (getTransportQueueStore().hasDeliveryTombstone(sessionName, entry.clientMessageId)) continue;
      } catch {
        // Preserve conservatively when the tombstone read is unavailable.
      }
    }
    const legacy = legacyByCommandId.get(entry.clientMessageId);
    if (legacy && legacy.clientMessageId !== entry.clientMessageId) {
      if (!isDeepStrictEqual(canonicalResendComparisonShape(legacy), canonicalResendComparisonShape(entry))) {
        rejectedCount++;
      }
      continue;
    }
    const existed = existingIds.has(entry.clientMessageId);
    const queued = enqueueResend(sessionName, {
      // Use the disappearing runtime's captured identity, not a same-named live
      // record that may already have rotated. The replacement runtime can rebind
      // the same instance across epochs; it must never make the old row prove
      // ownership by borrowing the successor's current registry projection.
      ...(recipient ? { recipient } : {}),
      text: entry.text,
      ...(entry.providerText != null ? { providerText: entry.providerText } : {}),
      ...(entry.aliasAudit ? { aliasAudit: entry.aliasAudit } : {}),
      ...(entry.messageOrigin ? { messageOrigin: entry.messageOrigin } : {}),
      ...(entry.messagePreamble ? { messagePreamble: entry.messagePreamble } : {}),
      ...(entry.targetMachineNodeId ? { targetMachineNodeId: entry.targetMachineNodeId } : {}),
      commandId: entry.clientMessageId,
      clientMessageId: entry.clientMessageId,
      ...(entry.collabMessageId ? { collabMessageId: entry.collabMessageId } : {}),
      ...(entry.quickCollabWakeupCoverage ? { quickCollabWakeupCoverage: entry.quickCollabWakeupCoverage } : {}),
      ...(entry.attachments?.length ? { attachments: entry.attachments } : {}),
      ...(entry.sharedActor ? { sharedActor: entry.sharedActor } : {}),
      ...(entry.sharedMachineAuthority ? { sharedMachineAuthority: entry.sharedMachineAuthority } : {}),
      ...(entry.ownerMachineAuthority ? { ownerMachineAuthority: entry.ownerMachineAuthority } : {}),
      ...(typeof entry.authorityIssueSeq === 'number' ? { authorityIssueSeq: entry.authorityIssueSeq } : {}),
      ...(entry.timelineCommitted ? { timelineCommitted: true } : {}),
      ...(entry.historyCommitted ? { historyCommitted: true } : {}),
      ...(entry.deliveryMode ? { deliveryMode: entry.deliveryMode } : {}),
      ...(entry.appendFallbackReason ? { appendFallbackReason: entry.appendFallbackReason } : {}),
      ...(entry.activeTurnDeliveryKind
        ? { activeTurnDeliveryKind: entry.activeTurnDeliveryKind }
        : {}),
      ...(entry.peerAudit ? { peerAudit: entry.peerAudit } : {}),
      ...(entry.delegationReply ? { delegationReply: entry.delegationReply } : {}),
      ...(entry.commandMode ? { commandMode: true as const } : {}),
      ...(entry.askAnswer ? { askAnswer: true as const } : {}),
      ...(entry.askAsyncAnswer ? { askAsyncAnswer: true as const } : {}),
      ...(entry.askToolUseId ? { askToolUseId: entry.askToolUseId } : {}),
      ...(entry.askQuestionEventId ? { askQuestionEventId: entry.askQuestionEventId } : {}),
      ...(entry.askAnswerCommandId ? { askAnswerCommandId: entry.askAnswerCommandId } : {}),
      ...(entry.askQuestionBlocked ? { askQuestionBlocked: true as const } : {}),
      ...(entry.restoreAppendAfterAsk ? { restoreAppendAfterAsk: true as const } : {}),
      ...(entry.askDeferredInternal ? { askDeferredInternal: true as const } : {}),
      ...(Object.prototype.hasOwnProperty.call(entry, 'askOriginalDeliveryMode')
        ? { askOriginalDeliveryMode: entry.askOriginalDeliveryMode ?? null }
        : {}),
      ...(Object.prototype.hasOwnProperty.call(entry, 'askOriginalActiveTurnDeliveryKind')
        ? { askOriginalActiveTurnDeliveryKind: entry.askOriginalActiveTurnDeliveryKind ?? null }
        : {}),
      ...(entry.askQuestionAutoNudge ? { askQuestionAutoNudge: true as const } : {}),
      ...(entry.supervisionReference
        ? { supervisionReference: entry.supervisionReference }
        : {}),
      ...(entry.registeredSystemContract
        ? { registeredSystemContract: entry.registeredSystemContract }
        : {}),
      ...(entry.nonEvictable || preserveExistingOnFull ? { nonEvictable: true as const } : {}),
      ...(preserveExistingOnFull ? { preserveExistingOnFull: true } : {}),
      queuedAt: Date.now(),
    });
    if (!queued.accepted) {
      rejectedCount++;
      continue;
    }
    if (queued.droppedOldest) {
      evictedCount++;
    }
    existingIds.add(entry.clientMessageId);
    if (!existed) preservedCount++;
  }
  return { preservedCount, rejectedCount, evictedCount };
}

export interface PreserveTransportRuntimeQueuesOptions {
  /** Include active in-flight dispatch entries (default true for crash/reconnect recovery). */
  includeActive?: boolean;
  /** Additional front-ordered entries (e.g. already-requeued unacked active appends). */
  extraEntries?: readonly PendingTransportMessage[];
  /** Refuse new non-duplicate entries instead of evicting existing queued entries when full. */
  preserveExistingOnFull?: boolean;
}

export function preserveTransportRuntimeQueuesToResend(
  sessionName: string,
  runtime: TransportSessionRuntime,
  options?: PreserveTransportRuntimeQueuesOptions,
): TransportRuntimeQueuePreservationResult {
  const includeActive = options?.includeActive !== false;
  const preserveExistingOnFull = options?.preserveExistingOnFull === true;
  const activeEntries = includeActive
    ? (runtime.activeDispatchEntriesForResend ?? runtime.activeDispatchEntries ?? [])
    : [];
  const extraEntries = options?.extraEntries ? [...options.extraEntries] : [];
  const pendingEntries = runtime.pendingEntriesForResend ?? runtime.pendingEntries ?? [];
  const beforeCount = getResendCount(sessionName);
  const existingIds = new Set(getResendEntries(sessionName)
    .map((entry) => entry.clientMessageId ?? entry.commandId));
  const legacyByCommandId = new Map(getResendEntries(sessionName)
    .map((entry) => [entry.commandId, entry] as const));
  const recipient = runtime.recipientIdentity ?? recipientFromSessionRecord(getSession(sessionName));
  const durableStatuses = new Map<string, string>();
  try {
    const snapshot = getTransportQueueStore().readSnapshot(sessionName);
    for (const entry of [...snapshot.pendingMessageEntries, ...snapshot.failedMessageEntries]) {
      durableStatuses.set(entry.clientMessageId, entry.status);
    }
  } catch {
    // The enqueue path remains the authority when diagnostics are unavailable.
  }
  const seenSnapshotIds = new Set<string>();
  const active = preserveEntries(
    sessionName, activeEntries, seenSnapshotIds, existingIds, legacyByCommandId, recipient, durableStatuses, preserveExistingOnFull,
  );
  const extra = preserveEntries(
    sessionName, extraEntries, seenSnapshotIds, existingIds, legacyByCommandId, recipient, durableStatuses, preserveExistingOnFull,
  );
  const pending = preserveEntries(
    sessionName, pendingEntries, seenSnapshotIds, existingIds, legacyByCommandId, recipient, durableStatuses, preserveExistingOnFull,
  );
  const afterCount = getResendCount(sessionName);
  return {
    beforeCount,
    afterCount,
    preservedCount: active.preservedCount + extra.preservedCount + pending.preservedCount,
    rejectedCount: active.rejectedCount + extra.rejectedCount + pending.rejectedCount,
    evictedCount: active.evictedCount + extra.evictedCount + pending.evictedCount,
    activeCount: activeEntries.length,
    pendingCount: extraEntries.length + pendingEntries.length,
  };
}
