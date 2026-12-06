import { encodePairWake, pairWakeAllowed, pairWakeBindings } from './wake-authority.js';
import { TASK_PAIR_RESUME_REASON, type TaskPairWakeBinding } from '../../../shared/task-pair-suspension.js';
/**
 * Daemon-authored messages to pair participants (nudges, reminders, handoffs,
 * dispatched briefs, Brain notices).
 *
 * Every message is an append-by-default inter-session send, never the priority
 * control path. Providers that cannot append retain the durable FIFO fallback,
 * and it is committed to the timeline once as an automation row. A message
 * for a pair is skipped while an earlier message for the same pair and reason
 * is still pending, so nothing piles up.
 */
import { CHAT_MESSAGE_ORIGINS } from '../../../shared/chat-message-origin.js';
import { randomUUID } from 'node:crypto';
import { getSession, listSessions } from '../../store/session-store.js';
import { isCliControlExternalTurnBypassable } from '../cli-control-state.js';
import { readSenderParticipantTurn } from '../sender-participant-turn.js';
import { timelineEmitter } from '../timeline-emitter.js';
import { getTransportRuntime } from '../../agent/session-manager.js';
import { dispatchSessionMessage, type SessionDispatchActorOption } from '../session-dispatch.js';
import {
  AMBIGUOUS_TREE_PARTICIPANT_ACTOR,
  markTreeSessionActive,
  markTreeSessionIdleIfInactive,
  readActiveTreeAuthorityForSession,
} from '../shared-machine-authority-context.js';
import { IMCODES_EXTERNAL_CLI_SENDER } from '../../../shared/imcodes-send.js';
import { createSendDispatchId, type SendMessageId } from '../../../shared/send-message-id.js';
import { MEMORY_MCP_SEND_DELIVERY_MODES } from '../../../shared/memory-mcp-contracts.js';
import type { SharedActorEnvelope } from '../../../shared/tab-sharing.js';
import {
  TASK_PAIR_AUTOMATION_KIND,
  TASK_PAIR_HEARTBEAT_AUTOMATION_KIND,
  TASK_PAIR_NUDGE_ID_PREFIX,
  isTaskPairHeartbeatReason,
  isTerminalTaskPairStatus,
  type TaskPairDeliveryResult,
} from '../../../shared/task-pair.js';
import { recordBrainNoticeOutcome } from './brain-notice.js';
import { getTaskPairStore } from './store.js';
import { clearTaskPairFocus, noteTaskPairFocus, resetTaskPairFocusForTests, taskPairFocusOf } from './focus.js';
import logger from '../../util/logger.js';

export type { TaskPairDeliveryResult };

export function taskPairMessageIdPrefix(taskId: string, reason: string, dedupeScope?: string): string {
  const prefix = `${TASK_PAIR_NUDGE_ID_PREFIX}${taskId}:${reason}:`;
  // Lifecycle-scoped notices must remain distinct in the durable queue as
  // well as in the in-process gate.  URI-encoding keeps arbitrary scope text
  // from introducing another prefix separator.  Callers without a scope keep
  // the historical prefix for replay and admission compatibility.
  return dedupeScope === undefined ? prefix : `${prefix}scope:${encodeURIComponent(dedupeScope)}:`;
}

/** True while a message for this pair and reason still waits in the session's queue. */
export function hasPendingTaskPairMessage(sessionName: string, taskId: string, reason?: string, dedupeScope?: string): boolean {
  const runtime = getTransportRuntime(sessionName);
  if (!runtime) return false;
  const prefix = reason ? taskPairMessageIdPrefix(taskId, reason, dedupeScope) : `${TASK_PAIR_NUDGE_ID_PREFIX}${taskId}:`;
  return runtime.pendingEntries.some((entry) => entry.clientMessageId.startsWith(prefix));
}

export { clearTaskPairFocus, noteTaskPairFocus, taskPairFocusOf, resetTaskPairFocusForTests };

export interface TaskPairDeliveryDeps {
  send?: (target: string, text: string, messageId: string) => Promise<void>;
}

let testDeps: TaskPairDeliveryDeps | undefined;

// A heartbeat/replay can reach the same reminder from two scheduler paths in
// one turn.  The transport queue is the durable authority, but it is only
// populated after dispatch starts; this small in-process gate closes that
// race without changing the queue's restart semantics.
const inFlightTaskPairMessages = new Set<string>();

export function setTaskPairDeliveryDepsForTests(deps: TaskPairDeliveryDeps | undefined): void {
  testDeps = deps;
  // A test transport is replaced between test cases.  Do not let a promise
  // from the previous case keep the process-wide coalescing gate closed in the
  // next one (the real transport owns its pending state independently).
  inFlightTaskPairMessages.clear();
}

/** Clear only the in-process coalescing gate in a test. */
export function resetTaskPairDeliveryInFlightForTests(): void {
  inFlightTaskPairMessages.clear();
}

export function hasInFlightTaskPairMessageForSession(sessionName: string): boolean {
  const prefix = `${sessionName}\u0000`;
  for (const key of inFlightTaskPairMessages) {
    if (key.startsWith(prefix)) return true;
  }
  return false;
}

function buildTaskPairParticipantActor(
  target: string,
  actorUserId: string,
  actionId: string,
  now: number,
): SharedActorEnvelope {
  const targetSnapshot = target.startsWith('deck_sub_')
    ? {
        kind: 'subsession' as const,
        serverId: 'local',
        subSessionId: target,
      }
    : {
        kind: 'main' as const,
        serverId: 'local',
        sessionName: target,
      };
  return {
    actorUserId,
    actorDisplayName: actorUserId === 'participant' ? 'Participant' : actorUserId,
    snapshot: {
      target: targetSnapshot,
      effectiveRole: 'participant',
      historyCutoffAt: 0,
      nextCoverageRecheckAt: null,
      coveringShareIds: [],
      primaryShareId: null,
      authorizedAt: now,
    },
    primaryShareId: null,
    effectiveActorRole: 'participant',
    actionId,
    origin: 'server-member',
    authorizedAt: now,
    queuedAt: now,
  };
}

function resolveLiveTreeActorUserId(
  liveTree: NonNullable<ReturnType<typeof readActiveTreeAuthorityForSession>>,
  resolved: ReturnType<ReturnType<typeof getTaskPairStore>['getPrivateAuthorityForDelivery']>,
): string {
  const resolvedHasRealHuman = Boolean(
    resolved?.kind === 'participant' && resolved.actorUserId !== IMCODES_EXTERNAL_CLI_SENDER,
  );
  if (resolvedHasRealHuman && resolved?.kind === 'participant') {
    return (liveTree.actorUserId && liveTree.actorUserId !== AMBIGUOUS_TREE_PARTICIPANT_ACTOR
      && liveTree.actorUserId !== IMCODES_EXTERNAL_CLI_SENDER)
      ? liveTree.actorUserId
      : resolved.actorUserId;
  }
  if (
    liveTree.hasHumanParticipant === false
    || liveTree.pureExternalCli === true
    || liveTree.actorUserId === IMCODES_EXTERNAL_CLI_SENDER
  ) {
    return IMCODES_EXTERNAL_CLI_SENDER;
  }
  return liveTree.actorUserId || AMBIGUOUS_TREE_PARTICIPANT_ACTOR;
}

function resolveTaskPairDeliveryAuthority(
  target: string,
  taskId: string,
  bindings: readonly TaskPairWakeBinding[],
  authorityBindings: readonly { project: string; taskId: string }[] | undefined,
  actionId: string,
  now: number,
): SessionDispatchActorOption | undefined {
  const liveTree = readActiveTreeAuthorityForSession(target);
  const rawResolved = getTaskPairStore().getPrivateAuthorityForDelivery(target, taskId, bindings, authorityBindings);
  const liveTreeHasHumanParticipant = Boolean(
    liveTree
    && (
      (liveTree.kind === 'participant' && liveTree.actorUserId !== IMCODES_EXTERNAL_CLI_SENDER && liveTree.hasHumanParticipant !== false)
      || (liveTree.kind === 'mixed' && !liveTree.pureExternalCli && liveTree.hasHumanParticipant !== false)
    ),
  );
  // Stored non-human external-CLI restrictions recorded during a transient lockout
  // recover cleanly once CLI control / unshared-host bypass is active and zero real humans are active.
  const canBypassStoredExternalCli = Boolean(
    rawResolved?.kind === 'participant'
    && rawResolved.actorUserId === IMCODES_EXTERNAL_CLI_SENDER
    && !liveTreeHasHumanParticipant
    && isCliControlExternalTurnBypassable(
      {
        actorUserId: IMCODES_EXTERNAL_CLI_SENDER,
        authority: rawResolved.authority,
        hasHumanParticipant: false,
      },
      listSessions(),
      readSenderParticipantTurn,
      { now },
    ),
  );
  const resolved = canBypassStoredExternalCli ? undefined : rawResolved;
  const blockLiveTreeAsParticipant = Boolean(
    liveTree
    && (
      (liveTree.kind === 'participant' && !liveTree.authority)
      || (liveTree.kind === 'mixed' && !(liveTree.hasHumanParticipant === false && resolved?.kind === 'owner'))
    ),
  );
  if (blockLiveTreeAsParticipant && liveTree) {
    return {
      sharedActor: buildTaskPairParticipantActor(
        target,
        resolveLiveTreeActorUserId(liveTree, resolved),
        actionId,
        now,
      ),
      deliveryMode: MEMORY_MCP_SEND_DELIVERY_MODES.QUEUE,
    };
  }
  if (liveTree?.kind === 'participant') {
    const actorUserId = resolveLiveTreeActorUserId(liveTree, resolved);
    if (
      resolved && (
        resolved.kind === 'owner'
        || (resolved.actorUserId && liveTree.actorUserId && resolved.actorUserId !== liveTree.actorUserId)
      )
    ) {
      return {
        sharedActor: buildTaskPairParticipantActor(target, actorUserId, actionId, now),
        deliveryMode: MEMORY_MCP_SEND_DELIVERY_MODES.QUEUE,
      };
    }
    return {
      sharedActor: buildTaskPairParticipantActor(target, actorUserId, actionId, now),
      ...(liveTree.authority ? { sharedMachineAuthority: liveTree.authority } : {}),
      deliveryMode: MEMORY_MCP_SEND_DELIVERY_MODES.QUEUE,
    };
  }
  if (!resolved) {
    return liveTree?.kind === 'owner' && liveTree.authority
      ? { ownerMachineAuthority: liveTree.authority }
      : undefined;
  }
  if (resolved.kind === 'owner') {
    const authority = liveTree?.kind === 'owner' && liveTree.authority ? liveTree.authority : resolved.authority;
    return { ownerMachineAuthority: authority };
  }
  if (liveTree?.kind === 'owner') {
    return {
      sharedActor: buildTaskPairParticipantActor(target, resolved.actorUserId, actionId, now),
      deliveryMode: MEMORY_MCP_SEND_DELIVERY_MODES.QUEUE,
    };
  }
  return {
    sharedActor: buildTaskPairParticipantActor(target, resolved.actorUserId, actionId, now),
    ...(resolved.authority ? { sharedMachineAuthority: resolved.authority } : {}),
    deliveryMode: MEMORY_MCP_SEND_DELIVERY_MODES.QUEUE,
  };
}

export async function sendTaskPairMessage(
  target: string,
  taskId: string,
  reason: string,
  text: string,
  dedupeScope?: string,
  wakeBindings?: TaskPairWakeBinding[],
  authorityBindings?: readonly { project: string; taskId: string }[],
): Promise<TaskPairDeliveryResult> {
  const result = await deliverTaskPairMessage(target, taskId, reason, text, dedupeScope, wakeBindings, authorityBindings);
  // Brain's side of a pair: remember what became of the notice. Aggregate
  // notices (`__...` ids) name no single pair; their senders record per pair.
  if (!taskId.startsWith('__')) {
    for (const stored of getTaskPairStore().pairsForSession(target)) {
      if (stored.state.taskId === taskId && stored.state.brain === target) recordBrainNoticeOutcome(stored, reason, result);
    }
  }
  return result;
}

async function deliverTaskPairMessage(
  target: string,
  taskId: string,
  reason: string,
  text: string,
  dedupeScope?: string,
  wakeBindings?: TaskPairWakeBinding[],
  authorityBindings?: readonly { project: string; taskId: string }[],
): Promise<TaskPairDeliveryResult> {
  const bindings = wakeBindings ?? pairWakeBindings(target, taskId);
  if (!pairWakeAllowed(bindings, reason, target)) return 'suspended';
  // Empty aggregate means every covered pair is paused: there is no work to chase.
  if (taskId.startsWith('__') && getTaskPairStore().pairsForSession(target).some((p) => p.state.brain === target) && !bindings.length) return 'suspended';
  const binding = bindings.length ? encodePairWake(bindings, reason, dedupeScope) : '';
  const messageId = `${taskPairMessageIdPrefix(taskId, reason, dedupeScope)}${binding}${reason === TASK_PAIR_RESUME_REASON ? 'resume' : randomUUID()}`;
  // Most reasons are once-pending per pair.  A few state-machine notices are
  // explicitly once per lifecycle scope (for example, one in-audit warning
  // per round); callers provide that scope without changing the durable
  // message-id prefix consumed by clients.
  const dedupeKey = `${target}\u0000${taskId}\u0000${reason}\u0000${dedupeScope ?? ''}`;
  if (inFlightTaskPairMessages.has(dedupeKey)) return 'skipped_pending';
  if (reason !== 'task-pair-reassigned') noteTaskPairFocus(target, taskId);
  // Keep the last actionable pair instruction durable so participant recovery
  // can resume the exact turn after a provider/process restart.  Aggregate
  // Brain notices and terminal pairs are intentionally excluded.
  if (!taskId.startsWith('__')) {
    const store = getTaskPairStore();
    for (const stored of store.listActivePairs().filter((item) => item.state.taskId === taskId && !isTerminalTaskPairStatus(item.state.status))) {
      const liveness = { ...stored.liveness };
      if (stored.state.executor === target) {
        liveness.lastInstructionExecutor = text;
        liveness.lastInstructionExecutorAt = Date.now();
      } else if (stored.state.auditor === target) {
        liveness.lastInstructionAuditor = text;
        liveness.lastInstructionAuditorAt = Date.now();
      } else {
        continue;
      }
      store.saveLiveness(stored.project, taskId, liveness);
    }
  }
  if (testDeps?.send) {
    inFlightTaskPairMessages.add(dedupeKey);
    try {
      // Test transports record delivery synchronously in every caller.  Drop
      // the in-flight marker immediately after invoking the fake so one test
      // cannot leak a pending key into the next test's fresh dependency
      // instance.  The real transport path below retains the await-backed
      // gate, which is the production concurrency protection.
      const send = testDeps.send(target, text, messageId);
      inFlightTaskPairMessages.delete(dedupeKey);
      await send;
      return 'sent';
    } finally {
      inFlightTaskPairMessages.delete(dedupeKey);
    }
  }
  const record = getSession(target);
  if (!record) return 'no_session';
  // Check before emitting the timeline projection.  Previously a replay of a
  // queued message returned skipped_pending only after appending a fresh
  // automation row, which made the old reminder card reappear on every
  // reconnect even though no duplicate transport send occurred.
  if (hasPendingTaskPairMessage(target, taskId, reason, dedupeScope)) return 'skipped_pending';
  inFlightTaskPairMessages.add(dedupeKey);
  markTreeSessionActive(target);
  try {
    timelineEmitter.emit(target, 'user.message', {
      text,
      clientMessageId: messageId,
      allowDuplicate: true,
      automation: true,
      automationKind: isTaskPairHeartbeatReason(reason) ? TASK_PAIR_HEARTBEAT_AUTOMATION_KIND : TASK_PAIR_AUTOMATION_KIND,
      memoryExcluded: true,
    }, { source: 'daemon', confidence: 'high', eventId: messageId });
    const authorityOptions = resolveTaskPairDeliveryAuthority(target, taskId, bindings, authorityBindings, messageId, Date.now());
    const result = await dispatchSessionMessage(record, text, {
      dispatchId: createSendDispatchId(),
      // Our own id prefix is what makes the pending-queue dedupe possible.
      messageId: messageId as SendMessageId,
      durableQueue: true,
      deliveryMode: authorityOptions?.deliveryMode ?? MEMORY_MCP_SEND_DELIVERY_MODES.APPEND,
      suppressTimeline: true,
      messageOrigin: CHAT_MESSAGE_ORIGINS.SYSTEM,
      ...(authorityOptions?.ownerMachineAuthority ? { ownerMachineAuthority: authorityOptions.ownerMachineAuthority } : {}),
      ...(authorityOptions?.sharedActor ? { sharedActor: authorityOptions.sharedActor } : {}),
      ...(authorityOptions?.sharedMachineAuthority ? { sharedMachineAuthority: authorityOptions.sharedMachineAuthority } : {}),
    });
    return result === 'queued' ? 'queued' : 'sent';
  } catch (error) {
    logger.warn({ err: error, target, taskId, reason }, 'task-pair: message delivery failed');
    return 'failed';
  } finally {
    inFlightTaskPairMessages.delete(dedupeKey);
    markTreeSessionIdleIfInactive(target);
  }
}
