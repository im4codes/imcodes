import { extractCronScheduleId } from '../../shared/cron-types.js';
import {
  MEMORY_MCP_SEND_DELIVERY_MODES,
} from '../../shared/memory-mcp-contracts.js';
import type { ResendEntry, ResendHandoffOwnership } from '../daemon/transport-resend-queue.js';
import type {
  ExternalAppendResult,
  TransportSendMetadata,
  TransportSessionRuntime,
} from './transport-session-runtime.js';

export type TransportResendDeliveryResult = 'sent' | 'appended' | 'queued' | 'retry';

type ResendDeliveryRuntime = Pick<
  TransportSessionRuntime,
  'appendExternalMessageToActiveTurn' | 'send'
> & {
  hasPendingAskQuestion?: () => boolean;
};

function buildResendMetadata(
  entry: ResendEntry,
  ownership?: ResendHandoffOwnership,
): TransportSendMetadata {
  return {
    ...(entry.deliveryMode ? { deliveryMode: entry.deliveryMode } : {}),
    ...(entry.appendFallbackReason ? { appendFallbackReason: entry.appendFallbackReason } : {}),
    ...(entry.sharedActor ? { sharedActor: entry.sharedActor } : {}),
    ...(entry.sharedMachineAuthority ? { sharedMachineAuthority: entry.sharedMachineAuthority } : {}),
    ...(entry.ownerMachineAuthority ? { ownerMachineAuthority: entry.ownerMachineAuthority } : {}),
    ...(typeof entry.authorityIssueSeq === 'number' ? { authorityIssueSeq: entry.authorityIssueSeq } : {}),
    ...(entry.providerText != null ? { providerText: entry.providerText } : {}),
    ...(entry.aliasAudit ? { aliasAudit: entry.aliasAudit } : {}),
    ...(entry.messageOrigin ? { messageOrigin: entry.messageOrigin } : {}),
    ...(entry.timelineCommitted ? { timelineCommitted: true } : {}),
    ...(entry.historyCommitted ? { historyCommitted: true } : {}),
    ...(entry.activeTurnDeliveryKind
      ? { activeTurnDeliveryKind: entry.activeTurnDeliveryKind }
      : {}),
    ...(entry.peerAudit ? { peerAudit: entry.peerAudit } : {}),
    ...(entry.delegationReply ? { delegationReply: entry.delegationReply } : {}),
    ...(entry.commandMode ? { commandMode: true as const } : {}),
    ...(entry.askAnswer
      ? {
          askAnswer: true as const,
          ...(!entry.askAsyncAnswer ? { queuePlacement: 'front' as const } : {}),
        }
      : {}),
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
    ...(entry.targetMachineNodeId ? { targetMachineNodeId: entry.targetMachineNodeId } : {}),
    ...(entry.collabMessageId ? { collabMessageId: entry.collabMessageId } : {}),
    ...(entry.quickCollabMirror ? { quickCollabMirror: entry.quickCollabMirror } : {}),
    ...(entry.quickCollabWakeupCoverage ? { quickCollabWakeupCoverage: entry.quickCollabWakeupCoverage } : {}),
    ...(entry.nonEvictable || entry.preserveExistingOnFull || entry.noExpiry ? { nonEvictable: true as const } : {}),
    ...(entry.noExpiry ? { noExpiry: true as const } : {}),
    ...(typeof entry.cronOrder === 'number' ? { cronOrder: entry.cronOrder } : {}),
    ...(isCronResendEntry(entry) && entry.commandId ? { commandId: entry.commandId } : {}),
    ...(entry.cronRun ? { cronRun: entry.cronRun } : {}),
    ...(ownership ? { queueHandoff: ownership } : {}),
  };
}

function isCronResendEntry(entry: ResendEntry): boolean {
  return entry.noExpiry === true || Boolean(extractCronScheduleId(entry.commandId));
}

function buildAppendPrivateMetadata(
  entry: ResendEntry,
): TransportSendMetadata | undefined {
  const metadata = {
    ...(entry.sharedActor ? { sharedActor: entry.sharedActor } : {}),
    ...(entry.sharedMachineAuthority ? { sharedMachineAuthority: entry.sharedMachineAuthority } : {}),
    ...(entry.ownerMachineAuthority ? { ownerMachineAuthority: entry.ownerMachineAuthority } : {}),
    ...(typeof entry.authorityIssueSeq === 'number' ? { authorityIssueSeq: entry.authorityIssueSeq } : {}),
    ...(entry.providerText != null ? { providerText: entry.providerText } : {}),
    ...(entry.aliasAudit ? { aliasAudit: entry.aliasAudit } : {}),
    ...(entry.messageOrigin ? { messageOrigin: entry.messageOrigin } : {}),
    ...(entry.timelineCommitted ? { timelineCommitted: true } : {}),
    ...(entry.historyCommitted ? { historyCommitted: true } : {}),
    ...(entry.activeTurnDeliveryKind
      ? { activeTurnDeliveryKind: entry.activeTurnDeliveryKind }
      : {}),
    ...(entry.peerAudit ? { peerAudit: entry.peerAudit } : {}),
    ...(entry.delegationReply ? { delegationReply: entry.delegationReply } : {}),
    ...(entry.commandMode ? { commandMode: true as const } : {}),
    ...(entry.quickCollabMirror ? { quickCollabMirror: entry.quickCollabMirror } : {}),
    ...(entry.quickCollabWakeupCoverage ? { quickCollabWakeupCoverage: entry.quickCollabWakeupCoverage } : {}),
    ...(entry.askAnswer ? { askAnswer: true as const } : {}),
    ...(entry.askAsyncAnswer ? { askAsyncAnswer: true as const } : {}),
    ...(entry.askToolUseId ? { askToolUseId: entry.askToolUseId } : {}),
    ...(entry.askQuestionEventId ? { askQuestionEventId: entry.askQuestionEventId } : {}),
    ...(entry.askAnswerCommandId ? { askAnswerCommandId: entry.askAnswerCommandId } : {}),
    ...(entry.askDeferredInternal ? { askDeferredInternal: true as const } : {}),
    ...(entry.nonEvictable || entry.preserveExistingOnFull || entry.noExpiry ? { nonEvictable: true as const } : {}),
    ...(entry.noExpiry ? { noExpiry: true as const } : {}),
    ...(typeof entry.cronOrder === 'number' ? { cronOrder: entry.cronOrder } : {}),
    ...(isCronResendEntry(entry) && entry.commandId ? { commandId: entry.commandId } : {}),
    ...(entry.cronRun ? { cronRun: entry.cronRun } : {}),
  };
  return Object.keys(metadata).length > 0 ? metadata : undefined;
}

function canUseNativeAppend(entry: ResendEntry): boolean {
  return entry.deliveryMode === MEMORY_MCP_SEND_DELIVERY_MODES.APPEND
    && !entry.askQuestionBlocked
    && !entry.askAnswer
    && !entry.messagePreamble
    && !entry.registeredSystemContract
    && !entry.sharedMachineAuthority
    && !entry.ownerMachineAuthority
    && !entry.historyCommitted
    && (entry.attachments?.length ?? 0) === 0;
}

function isExternalAppendEntry(entry: ResendEntry): boolean {
  return Boolean(
    entry.activeTurnDeliveryKind
    || entry.askDeferredInternal
    || entry.peerAudit
    || entry.delegationReply
    || entry.supervisionReference
    || entry.sharedActor
    || entry.commandMode
    || (entry.messageOrigin && entry.messageOrigin !== 'user'),
  );
}

/**
 * Restore one durable resend entry without losing its original delivery policy.
 *
 * `append` entries first use the provider's live-query input channel. A stale
 * binding or a provider without native append support falls back to the normal
 * runtime FIFO so the durable at-least-once guarantee is unchanged.
 */
export async function deliverTransportResendEntry(
  runtime: ResendDeliveryRuntime,
  entry: ResendEntry,
  ownership?: ResendHandoffOwnership,
): Promise<TransportResendDeliveryResult> {
  // Busy-only steering notices belong strictly to their original active turn;
  // never replay them through resend recovery.
  if (entry.busyOnlySteering === true) {
    return 'sent';
  }
  const skipExternalAppendForPendingAskHuman = !isExternalAppendEntry(entry)
    && runtime.hasPendingAskQuestion?.() === true;
  if (canUseNativeAppend(entry) && !skipExternalAppendForPendingAskHuman) {
    let appendResult: ExternalAppendResult;
    const privateMetadata = buildAppendPrivateMetadata(entry);
    if (ownership) {
      appendResult = privateMetadata
        ? await runtime.appendExternalMessageToActiveTurn(
            entry.text,
            entry.clientMessageId ?? entry.commandId,
            entry.supervisionReference,
            ownership,
            privateMetadata,
          )
        : await runtime.appendExternalMessageToActiveTurn(
            entry.text,
            entry.clientMessageId ?? entry.commandId,
            entry.supervisionReference,
            ownership,
          );
    } else if (entry.supervisionReference) {
      appendResult = privateMetadata
        ? await runtime.appendExternalMessageToActiveTurn(
            entry.text,
            entry.clientMessageId ?? entry.commandId,
            entry.supervisionReference,
            undefined,
            privateMetadata,
          )
        : await runtime.appendExternalMessageToActiveTurn(
            entry.text,
            entry.clientMessageId ?? entry.commandId,
            entry.supervisionReference,
          );
    } else if (privateMetadata) {
      appendResult = await runtime.appendExternalMessageToActiveTurn(
        entry.text,
        entry.clientMessageId ?? entry.commandId,
        undefined,
        undefined,
        privateMetadata,
      );
    } else {
      appendResult = await runtime.appendExternalMessageToActiveTurn(
        entry.text,
        entry.clientMessageId ?? entry.commandId,
      );
    }
    if (appendResult === 'sent' || appendResult === 'appended' || appendResult === 'queued' || appendResult === 'retry') return appendResult;
  }

  const attachments = entry.attachments ?? [];
  return runtime.send(
    entry.text,
    entry.clientMessageId ?? entry.commandId,
    attachments.length > 0 ? attachments : undefined,
    entry.messagePreamble,
    buildResendMetadata(entry, ownership),
  );
}
