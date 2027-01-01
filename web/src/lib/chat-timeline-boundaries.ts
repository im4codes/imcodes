import type { DaemonUserNoticeCode } from '@shared/daemon-user-notices.js';
import type { TimelineEvent } from '../ws-client.js';

const SESSION_LIFECYCLE_BOUNDARY_STATES = new Set(['started', 'stopped', 'error']);

/**
 * Returns true when a `session.state` event marks a session lifecycle boundary
 * (`started`, `stopped`, or `error`) that must flush prior pending tool runs
 * even in Simple View so timeline chronology stays accurate.
 * Mid-turn hooks (e.g. `compacting`, `stopping`, `running`, `idle`) stay
 * deferrable so contiguous tool runs are not shattered.
 */
export function isSessionLifecycleBoundaryStateEvent(
  event: Pick<TimelineEvent, 'type' | 'payload'>,
): boolean {
  if (event.type !== 'session.state') return false;
  const state = typeof event.payload.state === 'string' ? event.payload.state : '';
  return SESSION_LIFECYCLE_BOUNDARY_STATES.has(state);
}

/**
 * Returns true when an `assistant.text` event is an authenticated daemon notice
 * that must stand alone and flush prior pending tool runs in Simple View.
 */
export function isDaemonNoticeAssistantEvent(
  event: Pick<TimelineEvent, 'type'>,
  noticeCode: DaemonUserNoticeCode | null | undefined,
): boolean {
  return event.type === 'assistant.text' && noticeCode !== null && noticeCode !== undefined;
}

/**
 * Decides whether pending assistant prose and pending tools must flush before
 * ingesting an `assistant.text` event, keeping authenticated daemon notices
 * standalone and chronologically ordered in Simple View.
 */
export function resolveAssistantNoticeTransition(input: {
  event: Pick<TimelineEvent, 'type'>;
  eventNoticeCode: DaemonUserNoticeCode | null;
  pendingEventCount: number;
  pendingDaemonNoticeCode: DaemonUserNoticeCode | null | undefined;
}): {
  flushPending: boolean;
  flushTools: boolean;
  nextNoticeCode: DaemonUserNoticeCode | null | undefined;
} {
  const { event, eventNoticeCode, pendingEventCount, pendingDaemonNoticeCode } = input;
  const isNotice = isDaemonNoticeAssistantEvent(event, eventNoticeCode);
  if (isNotice) {
    const flushPending = pendingEventCount > 0 && pendingDaemonNoticeCode !== eventNoticeCode;
    return { flushPending, flushTools: true, nextNoticeCode: eventNoticeCode };
  }
  const flushPending = pendingEventCount > 0 && pendingDaemonNoticeCode != null;
  if (pendingEventCount === 0 || flushPending) {
    return { flushPending, flushTools: false, nextNoticeCode: eventNoticeCode };
  }
  return {
    flushPending: false,
    flushTools: false,
    nextNoticeCode: pendingDaemonNoticeCode !== eventNoticeCode ? null : pendingDaemonNoticeCode,
  };
}

/**
 * Returns true when pending tool runs must flush before a non-assistant event.
 */
export function shouldFlushToolsBeforeEvent(
  event: Pick<TimelineEvent, 'type' | 'payload'>,
  showToolCalls: boolean,
  isAskQuestionEvent: boolean,
): boolean {
  return showToolCalls
    || event.type === 'user.message'
    || isAskQuestionEvent
    || isSessionLifecycleBoundaryStateEvent(event);
}

/**
 * Returns true when an incoming task-pair notification targets a different task
 * or lifecycle transition than the pending notification block.
 */
export function shouldFlushBeforeTaskPairNotification(
  pending: Record<string, unknown> | undefined,
  next: Record<string, unknown> | undefined,
): boolean {
  if (!pending || !next) return false;
  return pending.taskId !== next.taskId
    || pending.verb !== next.verb
    || pending.toStatus !== next.toStatus;
}
