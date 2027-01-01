/**
 * Durable per-recipient cron send settlement backed by SQLite `cron_dispatch_ledger`.
 *
 * Leaf module (zero cycles): shared by `cron-executor.ts`, `session-dispatch.ts`,
 * `process-automation-queue.ts`, and `transport-session-runtime.ts`.
 *
 * Using SQLite `cron_dispatch_ledger.detail` as the single source of truth ensures
 * broadcast delivery records survive daemon restarts, >500-item scale, actual
 * queued-recipient deliveries, and supersede events arriving before send returns.
 */
import {
  CRON_SUPERSEDED_DETAIL,
  extractCronExecutionId,
  extractCronScheduleId,
} from '../../shared/cron-types.js';
import { getTransportQueueStore } from './transport-queue-store.js';

export type TrackedCronDeliveryStatus = 'delivered' | 'queued' | 'failed' | 'superseded';

export interface TrackedCronDelivery {
  target: string;
  messageId?: string;
  status: TrackedCronDeliveryStatus;
  error?: string;
}

export interface TrackedCronSendRecord {
  jobId: string;
  executionId: string;
  dispatchId: string;
  deliveries: TrackedCronDelivery[];
}

export interface CronRecipientSupersededEvent {
  sessionName: string;
  commandId: string;
  scheduleId: string;
  executionId?: string;
}

export type CronSendSupersededOutcome =
  | {
      kind: 'send';
      jobId: string;
      executionId: string;
      dispatchId: string;
      deliveries: TrackedCronDelivery[];
      allSuperseded: boolean;
      status: 'skipped_ok' | 'partial' | 'dispatched';
      detail: string;
    }
  | {
      kind: 'command';
      jobId: string;
      executionId?: string;
      status: 'skipped_ok';
      detail: string;
    };

let supersededHandler: ((event: CronRecipientSupersededEvent) => void) | null = null;

export function setCronSupersededHandler(
  handler: ((event: CronRecipientSupersededEvent) => void) | null,
): void {
  supersededHandler = handler;
}

export function notifyCronRecipientSuperseded(
  sessionName: string,
  commandId: string | null | undefined,
): void {
  if (!commandId || !supersededHandler) return;
  const scheduleId = extractCronScheduleId(commandId);
  if (!scheduleId) return;
  supersededHandler({
    sessionName,
    commandId,
    scheduleId,
    executionId: extractCronExecutionId(commandId),
  });
}

export function notifyCronRecipientDelivered(
  sessionName: string,
  commandId: string | null | undefined,
): boolean {
  if (!commandId) return false;
  const scheduleId = extractCronScheduleId(commandId);
  const executionId = extractCronExecutionId(commandId);
  if (!scheduleId || !executionId) return false;
  return getTransportQueueStore().recordCronSendRecipientDelivered(scheduleId, executionId, sessionName);
}

export function markCronSendPending(jobId: string, executionId: string | undefined): void {
  if (!executionId) return;
  getTransportQueueStore().markCronSendPending(jobId, executionId);
}

export function commitCronSendDeliveries(record: TrackedCronSendRecord) {
  return getTransportQueueStore().commitCronSendDeliveries(
    record.jobId,
    record.executionId,
    record.dispatchId,
    record.deliveries,
    CRON_SUPERSEDED_DETAIL,
  );
}

export function applyCronRecipientSuperseded(
  event: CronRecipientSupersededEvent,
): CronSendSupersededOutcome | null {
  const executionId = event.executionId ?? extractCronExecutionId(event.commandId);
  if (!executionId) {
    return {
      kind: 'command',
      jobId: event.scheduleId,
      status: 'skipped_ok',
      detail: CRON_SUPERSEDED_DETAIL,
    };
  }
  return getTransportQueueStore().applyCronSendRecipientSuperseded(
    event.scheduleId,
    executionId,
    event.sessionName,
    CRON_SUPERSEDED_DETAIL,
  );
}

export function resetCronSupersededTrackerForTests(): void {
  supersededHandler = null;
}
