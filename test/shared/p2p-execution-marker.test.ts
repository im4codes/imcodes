import { describe, expect, it } from 'vitest';

import {
  buildP2pExecutionMarker,
  stringifyP2pExecutionMarker,
  validateP2pExecutionMarkerContent,
  type P2pExecutionMarkerSpec,
} from '../../shared/p2p-execution-marker.js';

const spec: P2pExecutionMarkerSpec = {
  runId: 'run_123',
  cycleIndex: 2,
  cycleTotal: 3,
  nonce: 'nonce_abc',
};

describe('p2p execution marker', () => {
  it('accepts an exact completed marker for the expected run and cycle', () => {
    const content = stringifyP2pExecutionMarker(buildP2pExecutionMarker(spec, 'completed'));

    expect(validateP2pExecutionMarkerContent(content, spec)).toMatchObject({
      ok: true,
      marker: {
        runId: 'run_123',
        cycleIndex: 2,
        cycleTotal: 3,
        nonce: 'nonce_abc',
        status: 'completed',
      },
    });
  });

  it('preserves a non-negative integer skippable task count', () => {
    const content = stringifyP2pExecutionMarker({
      ...buildP2pExecutionMarker(spec, 'completed'),
      skippableTaskCount: 2,
    });

    expect(validateP2pExecutionMarkerContent(content, spec)).toMatchObject({
      ok: true,
      marker: { skippableTaskCount: 2 },
    });
  });

  it.each([-1, 1.5, Number.MAX_SAFE_INTEGER + 1])(
    'rejects invalid skippable task count %s',
    (skippableTaskCount) => {
      const content = stringifyP2pExecutionMarker({
        ...buildP2pExecutionMarker(spec, 'completed'),
        skippableTaskCount,
      });

      expect(validateP2pExecutionMarkerContent(content, spec)).toMatchObject({
        ok: false,
        reason: 'skippable_task_count_invalid',
      });
    },
  );

  it('rejects mismatched nonce and does not treat it as agent failure', () => {
    const content = stringifyP2pExecutionMarker(buildP2pExecutionMarker({ ...spec, nonce: 'wrong' }, 'completed'));

    expect(validateP2pExecutionMarkerContent(content, spec)).toMatchObject({
      ok: false,
      reason: 'nonce_mismatch',
    });
  });

  it('surfaces a matching failed marker as an agent-reported failure', () => {
    const content = stringifyP2pExecutionMarker({
      ...buildP2pExecutionMarker(spec, 'failed'),
      error: 'tests failed',
    });

    expect(validateP2pExecutionMarkerContent(content, spec)).toMatchObject({
      ok: false,
      reason: 'tests failed',
      failedByAgent: true,
    });
  });

  it('accepts executionMode=task_pairs with non-empty deduplicated pairTaskIds and review_only without pairTaskIds', () => {
    const taskPairsContent = stringifyP2pExecutionMarker({
      ...buildP2pExecutionMarker(spec, 'completed'),
      executionMode: 'task_pairs',
      pairTaskIds: [' tsk_alpha ', 'tsk_beta', 'tsk_alpha'],
    });
    expect(validateP2pExecutionMarkerContent(taskPairsContent, spec)).toMatchObject({
      ok: true,
      marker: {
        executionMode: 'task_pairs',
        pairTaskIds: ['tsk_alpha', 'tsk_beta'],
      },
    });

    const reviewOnlyContent = stringifyP2pExecutionMarker({
      ...buildP2pExecutionMarker(spec, 'completed'),
      executionMode: 'review_only',
      summary: 'Analysis only as requested.',
    });
    expect(validateP2pExecutionMarkerContent(reviewOnlyContent, spec)).toMatchObject({
      ok: true,
      marker: {
        executionMode: 'review_only',
        summary: 'Analysis only as requested.',
      },
    });
  });

  it('rejects invalid executionMode, invalid pairTaskIds, and empty pairTaskIds on completed task_pairs markers', () => {
    const badMode = stringifyP2pExecutionMarker({
      ...buildP2pExecutionMarker(spec, 'completed'),
      executionMode: 'invalid_mode' as never,
    });
    expect(validateP2pExecutionMarkerContent(badMode, spec)).toMatchObject({
      ok: false,
      reason: 'execution_mode_invalid',
    });

    const badIds = stringifyP2pExecutionMarker({
      ...buildP2pExecutionMarker(spec, 'completed'),
      executionMode: 'task_pairs',
      pairTaskIds: ['tsk_ok', '  '],
    });
    expect(validateP2pExecutionMarkerContent(badIds, spec)).toMatchObject({
      ok: false,
      reason: 'pair_task_ids_invalid',
    });

    const missingIds = stringifyP2pExecutionMarker({
      ...buildP2pExecutionMarker(spec, 'completed'),
      executionMode: 'task_pairs',
    });
    expect(validateP2pExecutionMarkerContent(missingIds, spec)).toMatchObject({
      ok: false,
      reason: 'pair_task_ids_required',
    });

    const emptyIds = stringifyP2pExecutionMarker({
      ...buildP2pExecutionMarker(spec, 'completed'),
      executionMode: 'task_pairs',
      pairTaskIds: [],
    });
    expect(validateP2pExecutionMarkerContent(emptyIds, spec)).toMatchObject({
      ok: false,
      reason: 'pair_task_ids_required',
    });

    const failedTaskPairsMissingIds = stringifyP2pExecutionMarker({
      ...buildP2pExecutionMarker(spec, 'failed'),
      executionMode: 'task_pairs',
      error: 'could not create pairs',
    });
    const failedMissingRes = validateP2pExecutionMarkerContent(failedTaskPairsMissingIds, spec);
    expect(failedMissingRes).toMatchObject({
      ok: false,
      reason: 'pair_task_ids_required',
    });
    expect(failedMissingRes.failedByAgent).toBeUndefined();

    const failedTaskPairsEmptyIds = stringifyP2pExecutionMarker({
      ...buildP2pExecutionMarker(spec, 'failed'),
      executionMode: 'task_pairs',
      pairTaskIds: [],
      error: 'empty ids',
    });
    const failedEmptyRes = validateP2pExecutionMarkerContent(failedTaskPairsEmptyIds, spec);
    expect(failedEmptyRes).toMatchObject({
      ok: false,
      reason: 'pair_task_ids_required',
    });
    expect(failedEmptyRes.failedByAgent).toBeUndefined();

    const failedTaskPairsWithIds = stringifyP2pExecutionMarker({
      ...buildP2pExecutionMarker(spec, 'failed'),
      executionMode: 'task_pairs',
      pairTaskIds: ['tsk_failed_1'],
      error: 'pair dispatch failed',
    });
    expect(validateP2pExecutionMarkerContent(failedTaskPairsWithIds, spec)).toMatchObject({
      ok: false,
      reason: 'pair dispatch failed',
      failedByAgent: true,
      marker: {
        executionMode: 'task_pairs',
        pairTaskIds: ['tsk_failed_1'],
      },
    });

    for (const mode of ['direct', 'review_only', undefined] as const) {
      for (const status of ['completed', 'failed'] as const) {
        const forbidden = stringifyP2pExecutionMarker({
          ...buildP2pExecutionMarker(spec, status),
          ...(mode ? { executionMode: mode } : {}),
          pairTaskIds: ['tsk_other'],
          ...(status === 'failed' ? { error: 'boom' } : {}),
        });
        const res = validateP2pExecutionMarkerContent(forbidden, spec);
        expect(res).toMatchObject({
          ok: false,
          reason: 'pair_task_ids_forbidden_for_mode',
        });
        expect(res.failedByAgent).toBeUndefined();
      }
    }
  });
});
