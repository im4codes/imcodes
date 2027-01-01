import { describe, expect, it, vi } from 'vitest';
import {
  handleImportantMemoryNotifyPayload,
  parseImportantMemoryNotifyPayload,
} from '../src/ws/important-memories-notify.js';

describe('server important-memory compaction notify contract', () => {
  it('parses compact, revert, conflict_resolve, silentCompaction, compactionRunId, and affectedIds', () => {
    const raw = JSON.stringify({
      userId: 'u1',
      scopeType: 'project',
      scopeId: 'example/app',
      revision: 4,
      action: 'compact',
      silentCompaction: true,
      compactionRunId: 'run_123',
      affectedIds: ['m1', 'm2', 'm_merged'],
      afterIds: ['m_merged'],
      originPodId: 'pod-1',
    });
    expect(parseImportantMemoryNotifyPayload(raw)).toMatchObject({
      action: 'compact',
      silentCompaction: true,
      compactionRunId: 'run_123',
      affectedIds: ['m1', 'm2', 'm_merged'],
      afterIds: ['m_merged'],
      revision: 4,
    });
    expect(parseImportantMemoryNotifyPayload(JSON.stringify({ ...JSON.parse(raw), action: 'revert' }))?.action).toBe('revert');
    expect(parseImportantMemoryNotifyPayload(JSON.stringify({ ...JSON.parse(raw), action: 'conflict_resolve' }))?.action).toBe('conflict_resolve');

    const broadcast = vi.fn(() => 1);
    expect(handleImportantMemoryNotifyPayload(raw, 'pod-1', { hasOpenBrowsers: () => true, broadcast })).toBe(0);
    expect(broadcast).not.toHaveBeenCalled();

    expect(handleImportantMemoryNotifyPayload(raw, 'pod-2', { hasOpenBrowsers: () => true, broadcast })).toBe(1);
    expect(broadcast).toHaveBeenCalledWith('u1', expect.objectContaining({
      action: 'compact',
      silentCompaction: true,
      compactionRunId: 'run_123',
      affectedIds: ['m1', 'm2', 'm_merged'],
      afterIds: ['m_merged'],
    }));
  });
});
