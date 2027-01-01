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
