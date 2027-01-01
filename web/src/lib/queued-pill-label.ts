export interface QueuePillEntryLike {
  status?: string;
}

export type CollapsedQueuePillVariant = 'queued' | 'failed' | 'mixed';

export interface CollapsedQueuePillSummary {
  pendingCount: number;
  failedCount: number;
  variant: CollapsedQueuePillVariant;
  labelKey:
    | 'session.transport_send_queued_count'
    | 'session.transport_send_failed_count'
    | 'session.transport_send_queued_and_failed_count';
  labelParams: Record<string, number>;
}

/**
 * Summarize collapsed queue-pill counts and visual variant so terminal failed
 * messages are never misrepresented as live queued sends.
 */
export function summarizeCollapsedQueuePill(
  entries: readonly QueuePillEntryLike[],
): CollapsedQueuePillSummary {
  let failedCount = 0;
  let pendingCount = 0;
  for (const entry of entries) {
    if (entry?.status === 'failed') {
      failedCount += 1;
    } else {
      pendingCount += 1;
    }
  }
  if (failedCount > 0 && pendingCount === 0) {
    return {
      pendingCount,
      failedCount,
      variant: 'failed',
      labelKey: 'session.transport_send_failed_count',
      labelParams: { count: failedCount },
    };
  }
  if (failedCount > 0 && pendingCount > 0) {
    return {
      pendingCount,
      failedCount,
      variant: 'mixed',
      labelKey: 'session.transport_send_queued_and_failed_count',
      labelParams: { queued: pendingCount, failed: failedCount },
    };
  }
  return {
    pendingCount,
    failedCount,
    variant: 'queued',
    labelKey: 'session.transport_send_queued_count',
    labelParams: { count: pendingCount },
  };
}
