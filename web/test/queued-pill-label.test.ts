import { describe, expect, it } from 'vitest';
import { summarizeCollapsedQueuePill } from '../src/lib/queued-pill-label.js';

describe('summarizeCollapsedQueuePill', () => {
  it('returns queued variant for pending/sending/unspecified entries', () => {
    expect(summarizeCollapsedQueuePill([{ status: 'queued' }, { status: 'sending' }, {}])).toEqual({
      pendingCount: 3,
      failedCount: 0,
      variant: 'queued',
      labelKey: 'session.transport_send_queued_count',
      labelParams: { count: 3 },
    });
  });

  it('returns failed variant when all entries are terminal failures', () => {
    expect(summarizeCollapsedQueuePill([{ status: 'failed' }])).toEqual({
      pendingCount: 0,
      failedCount: 1,
      variant: 'failed',
      labelKey: 'session.transport_send_failed_count',
      labelParams: { count: 1 },
    });
  });

  it('returns mixed variant when live queued and failed entries coexist', () => {
    expect(summarizeCollapsedQueuePill([{ status: 'queued' }, { status: 'failed' }, { status: 'failed' }])).toEqual({
      pendingCount: 1,
      failedCount: 2,
      variant: 'mixed',
      labelKey: 'session.transport_send_queued_and_failed_count',
      labelParams: { queued: 1, failed: 2 },
    });
  });
});
