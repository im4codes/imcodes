import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { ContextNamespace, ContextTargetRef } from '../../shared/context-types.js';
import { DEFAULT_AGY_CONTEXT_MODEL } from '../../shared/shared-context-runtime-config.js';
import { MaterializationCoordinator } from '../../src/context/materialization-coordinator.js';
import { localOnlyCompressor, type CompressionInput } from '../../src/context/summary-compressor.js';
import { setContextModelRuntimeConfig } from '../../src/context/context-model-config.js';
import { claimContextJob, commitMaterialization, getArchivedEvent, getReplicationState, listContextEvents, queryProcessedProjections } from '../../src/store/context-store.js';
import { getContextStoreClient, resetContextStoreClientForTests } from '../../src/store/context-store-worker-client.js';
import { cleanupIsolatedSharedContextDb, createIsolatedSharedContextDb } from '../util/shared-context-db.js';

describe('MaterializationCoordinator', () => {
  let tempDir: string;
  let namespace: ContextNamespace;
  let target: ContextTargetRef;

  beforeEach(async () => {
    tempDir = await createIsolatedSharedContextDb('materialization-coordinator');
    setContextModelRuntimeConfig(null);
    namespace = { scope: 'personal', projectId: 'repo', userId: 'user-1' };
    target = { namespace, kind: 'session', sessionName: 'deck_repo_brain' };
  });

  afterEach(async () => {
    vi.restoreAllMocks();
    resetContextStoreClientForTests();
    setContextModelRuntimeConfig(null);
    await cleanupIsolatedSharedContextDb(tempDir);
  });

  it('queues threshold jobs when event counts exceed the configured threshold', async () => {
    const coordinator = new MaterializationCoordinator({ compressor: localOnlyCompressor,
      thresholds: { eventCount: 2, idleMs: 1000, scheduleMs: 10_000 },
      modelConfig: {
        primaryContextBackend: 'codex-sdk',
        primaryContextModel: 'gpt-5.2',
        backupContextBackend: 'qwen',
        backupContextModel: 'qwen',
      },
    });

    const first = await coordinator.ingestEvent({ target, eventType: 'user.turn', content: 'hello', createdAt: 100 });
    const second = await coordinator.ingestEvent({ target, eventType: 'assistant.text', content: 'world', createdAt: 200 });

    expect(first.queuedJob).toBeUndefined();
    expect(second.trigger).toBe('threshold');
    expect(second.queuedJob).toEqual(expect.objectContaining({
      target,
      trigger: 'threshold',
      jobType: 'materialize_session',
    }));
  });

  it('filters out non-eligible events from materialization triggers but still records them', async () => {
    const coordinator = new MaterializationCoordinator({ compressor: localOnlyCompressor,
      thresholds: { eventCount: 2, idleMs: 1000, scheduleMs: 10_000 },
    });

    // assistant.delta and tool.call are recorded but filtered — don't count toward threshold
    const delta = await coordinator.ingestEvent({ target, eventType: 'assistant.delta', content: 'partial', createdAt: 100 });
    expect(delta.event).toBeDefined();
    expect(delta.filtered).toBe(true);
    expect(delta.queuedJob).toBeUndefined();

    const toolCall = await coordinator.ingestEvent({ target, eventType: 'tool.call', content: 'readFile', createdAt: 101 });
    expect(toolCall.filtered).toBe(true);
    expect(toolCall.queuedJob).toBeUndefined();

    const toolResult = await coordinator.ingestEvent({ target, eventType: 'tool.result', content: 'file content', createdAt: 102 });
    expect(toolResult.filtered).toBe(true);

    const stateChange = await coordinator.ingestEvent({ target, eventType: 'session.state', content: 'running', createdAt: 103 });
    expect(stateChange.filtered).toBe(true);

    // assistant.text IS eligible — not filtered
    const eligible1 = await coordinator.ingestEvent({ target, eventType: 'assistant.text', content: 'final response', createdAt: 200 });
    expect(eligible1.filtered).toBeUndefined();
    // Note: dirty target event_count includes ALL recorded events (including filtered ones),
    // so threshold may have already been reached from the 4 filtered events above + this one
  });

  it('schedules idle and periodic jobs for dirty targets', async () => {
    const idleCoordinator = new MaterializationCoordinator({ compressor: localOnlyCompressor,
      thresholds: { eventCount: 99, idleMs: 50, scheduleMs: 200 },
    });

    await idleCoordinator.ingestEvent({ target, eventType: 'user.turn', createdAt: 100 });
    expect(await idleCoordinator.scheduleDueTargets(120)).toHaveLength(0);
    expect(await idleCoordinator.scheduleDueTargets(180)).toEqual([
      expect.objectContaining({ trigger: 'idle' }),
    ]);

    const scheduleCoordinator = new MaterializationCoordinator({ compressor: localOnlyCompressor,
      thresholds: { eventCount: 99, idleMs: 500, scheduleMs: 200 },
    });
    const projectTarget: ContextTargetRef = { namespace, kind: 'project' };
    await scheduleCoordinator.ingestEvent({ target: projectTarget, eventType: 'decision', content: 'keep api stable', createdAt: 100 });
    expect(await scheduleCoordinator.scheduleDueTargets(350)).toEqual(expect.arrayContaining([
      expect.objectContaining({
        target: projectTarget,
        trigger: 'schedule',
        jobType: 'materialize_project',
      }),
    ]));
  });

  it('materializes structured problem-resolution summaries from eligible events', async () => {
    const coordinator = new MaterializationCoordinator({ compressor: localOnlyCompressor,
      thresholds: { eventCount: 99, idleMs: 50, scheduleMs: 200 },
      selfLearningEnabled: true,
      modelConfig: {
        primaryContextBackend: 'claude-code-sdk',
        primaryContextModel: 'sonnet',
        backupContextBackend: 'codex-sdk',
        backupContextModel: 'gpt-5.2',
      },
    });

    await coordinator.ingestEvent({ target, eventType: 'user.turn', content: 'fix the download button', createdAt: 100 });
    await coordinator.ingestEvent({ target, eventType: 'assistant.text', content: 'removed stale constants file and added retry logic', createdAt: 101 });
    await coordinator.ingestEvent({ target, eventType: 'decision', content: 'extend handle TTL to 4 hours', createdAt: 102 });

    const result = await coordinator.materializeTarget(target, 'manual', 500);

    // Structured summary with problem → resolution → key decisions
    expect(result.summaryProjection.summary).toContain('**User:** fix the download button');
    expect(result.summaryProjection.summary).toContain('**Assistant:** removed stale constants file and added retry logic');
    expect(result.summaryProjection.summary).toContain('extend handle TTL to 4 hours');
    expect(result.summaryProjection.content).toEqual(expect.objectContaining({
      primaryContextBackend: 'claude-code-sdk',
      primaryContextModel: 'sonnet',
      trigger: 'manual',
    }));
    expect(result.durableProjection?.class).toBe('durable_memory_candidate');
    expect(result.durableProjection?.summary).toContain('extend handle TTL to 4 hours');
    expect(getReplicationState(namespace)).toEqual(expect.objectContaining({
      namespace,
      pendingProjectionIds: expect.arrayContaining([
        result.summaryProjection.id,
        result.durableProjection?.id,
      ]),
    }));
  });

  it('keeps automatic recent summaries delta-only instead of feeding prior summaries back into compression', async () => {
    const calls: CompressionInput[] = [];
    const coordinator = new MaterializationCoordinator({
      compressor: async (input) => {
        calls.push(input);
        return {
          summary: [
            '## Problem',
            `Batch ${calls.length}`,
            '',
            '## Done',
            `Compressed ${input.events.length} new events.`,
          ].join('\n'),
          model: 'test-model',
          backend: 'test-backend',
          usedBackup: false,
          fromSdk: true,
          inputTokens: 10,
          outputTokens: 5,
          targetTokens: 100,
          durationMs: 1,
        };
      },
      thresholds: { eventCount: 99, idleMs: 50, scheduleMs: 200, minIntervalMs: 0 },
    });

    await coordinator.ingestEvent({ target, eventType: 'user.turn', content: 'first ask', createdAt: 100 });
    const first = await coordinator.materializeTarget(target, 'manual', 200);

    await coordinator.ingestEvent({ target, eventType: 'user.turn', content: 'second ask', createdAt: 300 });
    const second = await coordinator.materializeTarget(target, 'manual', 400);

    expect(calls).toHaveLength(2);
    expect(calls[0].previousSummary).toBeUndefined();
    expect(calls[1].previousSummary).toBeUndefined();
    expect(first.summaryProjection.content.hadPreviousSummary).toBe(false);
    expect(second.summaryProjection.content.hadPreviousSummary).toBe(true);
  });

  it('compresses a coalesced materialization job only once across overlapping callers', async () => {
    let releaseCompression!: () => void;
    let markCompressionStarted!: () => void;
    const compressionStarted = new Promise<void>((resolve) => { markCompressionStarted = resolve; });
    const compressionGate = new Promise<void>((resolve) => { releaseCompression = resolve; });
    const compressor = vi.fn(async () => {
      markCompressionStarted();
      await compressionGate;
      return {
        summary: '## Problem\nDeduplicate overlapping materialization\n\n## Done\nCompressed once.',
        model: 'test-model',
        backend: 'test-backend',
        usedBackup: false,
        fromSdk: true,
      };
    });
    const coordinator = new MaterializationCoordinator({
      compressor,
      thresholds: { eventCount: 99, idleMs: 50, scheduleMs: 200 },
    });
    await coordinator.ingestEvent({ target, eventType: 'user.turn', content: 'compress me once', createdAt: 100 });

    const first = coordinator.materializeTarget(target, 'manual', 500);
    await compressionStarted;
    const duplicate = await coordinator.materializeTarget(target, 'manual', 501);

    expect(duplicate).toEqual({ replicationQueued: false });
    expect(compressor).toHaveBeenCalledTimes(1);

    releaseCompression();
    const completed = await first;
    expect(completed.summaryProjection?.summary).toContain('Compressed once.');
    expect(compressor).toHaveBeenCalledTimes(1);
  });

  it('excludes tool.call and assistant.delta from materialized summaries even when present in staged events', async () => {
    const coordinator = new MaterializationCoordinator({ compressor: localOnlyCompressor,
      thresholds: { eventCount: 99, idleMs: 50, scheduleMs: 200 },
    });

    // Ingest a mix of eligible and ineligible events
    await coordinator.ingestEvent({ target, eventType: 'user.turn', content: 'investigate the bug', createdAt: 100 });
    await coordinator.ingestEvent({ target, eventType: 'assistant.delta', content: 'Let me check', createdAt: 101 });
    await coordinator.ingestEvent({ target, eventType: 'tool.call', content: 'readFile src/main.ts', createdAt: 102 });
    await coordinator.ingestEvent({ target, eventType: 'tool.result', content: 'import { foo } from...', createdAt: 103 });
    await coordinator.ingestEvent({ target, eventType: 'assistant.text', content: 'found the root cause in the import', createdAt: 104 });

    const result = await coordinator.materializeTarget(target, 'manual', 500);

    // Summary uses only eligible events
    expect(result.summaryProjection.summary).toContain('**User:** investigate the bug');
    expect(result.summaryProjection.summary).toContain('**Assistant:** found the root cause in the import');
    // Tool/delta content should NOT appear in summary
    expect(result.summaryProjection.summary).not.toContain('Let me check');
    expect(result.summaryProjection.summary).not.toContain('readFile');
    expect(result.summaryProjection.summary).not.toContain('import { foo }');
  });

  it('reads primary/backup context models from the synced runtime config when explicit overrides are absent', async () => {
    setContextModelRuntimeConfig({
      primaryContextBackend: 'codex-sdk',
      primaryContextModel: 'gpt-5.2',
      backupContextBackend: 'agy-sdk',
      backupContextModel: 'gemini-3.8-flash-low',
    });
    const coordinator = new MaterializationCoordinator({ compressor: localOnlyCompressor });
    expect(coordinator.modelConfig).toEqual({
      modelSelectionMode: 'manual',
      primaryContextBackend: 'codex-sdk',
      primaryContextModel: 'gpt-5.2',
      primaryContextPreset: undefined,
      primaryContextSdk: undefined,
      backupContextBackend: 'agy-sdk',
      backupContextModel: 'gemini-3.8-flash-low',
      backupContextPreset: undefined,
      backupContextSdk: undefined,
      enablePersonalMemorySync: true,
      materializationMinIntervalMs: undefined,
      memoryRecallMinScore: 0.4,
      memoryScoringWeights: {
        similarity: 0.4,
        recency: 0.25,
        frequency: 0.15,
        project: 0.2,
      },
    });
  });

  it('defers repeat materialization for the same target until the cooldown window expires', async () => {
    const coordinator = new MaterializationCoordinator({ compressor: localOnlyCompressor,
      thresholds: { eventCount: 1, idleMs: 50, scheduleMs: 200, minIntervalMs: 10_000 },
    });

    await coordinator.ingestEvent({ target, eventType: 'user.turn', content: 'first', createdAt: 100 });
    await coordinator.materializeTarget(target, 'manual', 100);

    await coordinator.ingestEvent({ target, eventType: 'user.turn', content: 'second', createdAt: 200 });
    expect(await coordinator.scheduleDueTargets(5_000)).toHaveLength(0);
    expect(await coordinator.canMaterializeTarget(target, 5_000)).toBe(false);

    expect(await coordinator.scheduleDueTargets(10_200)).toEqual([
      expect.objectContaining({
        target,
        trigger: 'threshold',
      }),
    ]);
    expect(await coordinator.canMaterializeTarget(target, 10_200)).toBe(true);
  });

  it('records template-prompt content at ingestion (filtering is a recall-side concern, not ingestion)', async () => {
    // Built-in / templated prompts (OpenSpec workflow invocations, slash
    // commands, harness command tags) are still written to memory — the
    // template filter applies only on the recall path, not at record time.
    // See shared/template-prompt-patterns.ts and Phase L.
    const coordinator = new MaterializationCoordinator({ compressor: localOnlyCompressor,
      thresholds: { eventCount: 1, idleMs: 1000, scheduleMs: 10_000 },
    });

    const openspec = await coordinator.ingestEvent({
      target,
      eventType: 'assistant.text',
      content: 'Drove the implementation of @openspec/changes/my-feature by orchestrating subagents.',
      createdAt: 100,
    });
    expect(openspec.filtered).toBeUndefined();
    expect(openspec.queuedJob).toEqual(expect.objectContaining({ trigger: 'threshold' }));
  });


  it('drops pure API connection failure summaries instead of persisting them as memory', async () => {
    const coordinator = new MaterializationCoordinator({ compressor: localOnlyCompressor,
      thresholds: { eventCount: 99, idleMs: 50, scheduleMs: 200 },
    });

    await coordinator.ingestEvent({ id: 'evt-api-noise-user', target, eventType: 'user.turn', content: 'continue the run', createdAt: 100 });
    await coordinator.ingestEvent({ id: 'evt-api-noise-assistant', target, eventType: 'assistant.text', content: '[API Error: Connection error. (cause: fetch failed)]', createdAt: 120 });

    const result = await coordinator.materializeTarget(target, 'manual', 500);

    expect(result.filteredOut).toBe(true);
    expect(result.summaryProjection).toBeUndefined();
    expect(getReplicationState(namespace)?.pendingProjectionIds ?? []).toEqual([]);
    expect(getArchivedEvent('evt-api-noise-user')?.content).toBe('continue the run');
    expect(getArchivedEvent('evt-api-noise-assistant')?.content).toContain('[API Error');
    expect(listContextEvents(target)).toEqual([]);
  });

  it('archives staged events before deleting them when SDK retry budget is exhausted', async () => {
    const coordinator = new MaterializationCoordinator({
      compressor: async () => ({
        summary: '',
        model: 'local-fallback',
        backend: 'none',
        usedBackup: false,
        fromSdk: false,
      }),
      thresholds: { eventCount: 99, idleMs: 50, scheduleMs: 200 },
      selfLearningEnabled: true,
    });

    await coordinator.ingestEvent({ id: 'evt-retry-user', target, eventType: 'user.turn', content: 'please remember this outage batch', createdAt: 100 });
    await coordinator.ingestEvent({ id: 'evt-retry-assistant', target, eventType: 'assistant.text', content: 'working on the durable archive path', createdAt: 120 });

    // Round-2 audit (0699ea64-3e6 finding android#1): retry off-by-one fix
    // means MAX_SDK_RETRY_ATTEMPTS=3 now truly means "give up on the 3rd
    // failure" (was "give up on the 4th"). The retry-then-exhaust loop
    // therefore runs 2 retries (events kept) and exhausts on the 3rd.
    for (let i = 0; i < 2; i++) {
      const result = await coordinator.materializeTarget(target, 'manual', 500 + i);
      expect(result.filteredOut).toBeUndefined();
      expect(listContextEvents(target).map((event) => event.id).sort()).toEqual(['evt-retry-assistant', 'evt-retry-user']);
    }

    const exhausted = await coordinator.materializeTarget(target, 'manual', 600);
    expect(exhausted.filteredOut).toBe(true);
    expect(exhausted.summaryProjection).toBeUndefined();
    expect(getArchivedEvent('evt-retry-user')?.content).toBe('please remember this outage batch');
    expect(getArchivedEvent('evt-retry-assistant')?.content).toBe('working on the durable archive path');
    expect(listContextEvents(target)).toEqual([]);
  });

  it('does not commit projections or delete staged events when the atomic commit fails', async () => {
    const coordinator = new MaterializationCoordinator({
      compressor: async () => ({
        summary: '## User Problem\nCommit failure coverage\n\n## Resolution\nNothing is committed when the atomic bundle fails.',
        model: 'test-model',
        backend: 'test-backend',
        usedBackup: false,
        fromSdk: true,
      }),
      // Archive is now part of the atomic commit bundle; a failure anywhere in
      // the bundle rolls the whole thing back, so nothing is committed.
      commitMaterialization: () => {
        throw new Error('simulated atomic commit failure');
      },
      thresholds: { eventCount: 99, idleMs: 50, scheduleMs: 200 },
    });

    await coordinator.ingestEvent({ id: 'evt-archive-fail-user', target, eventType: 'user.turn', content: 'keep this retryable', createdAt: 100 });
    await coordinator.ingestEvent({ id: 'evt-archive-fail-assistant', target, eventType: 'assistant.text', content: 'summary would have succeeded', createdAt: 120 });

    const result = await coordinator.materializeTarget(target, 'manual', 500);

    expect(result.summaryProjection).toBeUndefined();
    expect(result.durableProjection).toBeUndefined();
    expect(getReplicationState(namespace)?.pendingProjectionIds ?? []).toEqual([]);
    expect(queryProcessedProjections({ scope: 'personal', projectId: namespace.projectId, limit: 10 })).toEqual([]);
    expect(listContextEvents(target).map((event) => event.id).sort()).toEqual([
      'evt-archive-fail-assistant',
      'evt-archive-fail-user',
    ]);
  });

  it('routes the materialization commit to the context-store worker when it is warm', async () => {
    const client = getContextStoreClient();
    vi.spyOn(client, 'isReady', 'get').mockReturnValue(true);
    const callSpy = vi.spyOn(client, 'call').mockImplementation(
      // Simulate the worker by running the real atomic commit in-process.
      (async (op: string, args: unknown[]) => {
        if (op === 'claimContextJob') {
          return claimContextJob(args[0] as string, args[1] as number, args[2] as string | undefined);
        }
        if (op === 'commitMaterialization') {
          return commitMaterialization(args[0] as Parameters<typeof commitMaterialization>[0]);
        }
        throw new Error(`unexpected op ${op}`);
      }) as typeof client.call,
    );

    const coordinator = new MaterializationCoordinator({
      compressor: localOnlyCompressor,
      thresholds: { eventCount: 99, idleMs: 50, scheduleMs: 200 },
    });
    await coordinator.ingestEvent({ target, eventType: 'user.turn', content: 'route via worker', createdAt: 100 });
    await coordinator.ingestEvent({ target, eventType: 'assistant.text', content: 'committed in the worker', createdAt: 120 });

    const result = await coordinator.materializeTarget(target, 'manual', 500);

    // The commit was dispatched to the worker (not run on the main connection).
    expect(callSpy).toHaveBeenCalledWith('commitMaterialization', expect.anything(), expect.anything());
    expect(result.summaryProjection?.id).toBeTruthy();
    // And it really committed: staged events deleted, projection persisted.
    expect(listContextEvents(target)).toEqual([]);
    expect(
      queryProcessedProjections({ scope: 'personal', projectId: namespace.projectId, userId: namespace.userId, limit: 10 })
        .map((p) => p.id),
    ).toContain(result.summaryProjection!.id);
  });

  it('materializes end-to-end through a WARM context-store worker (reads + commit off the main thread)', async () => {
    // Spawn a REAL worker (not the spy/fallback path): the coordinator's heavy
    // reads (listContextEvents/listProcessedProjections) AND the atomic commit
    // run in the worker, end to end.
    const client = getContextStoreClient();
    await client.whenReady();

    const coordinator = new MaterializationCoordinator({
      compressor: localOnlyCompressor,
      thresholds: { eventCount: 99, idleMs: 50, scheduleMs: 200 },
    });
    await coordinator.ingestEvent({ target, eventType: 'user.turn', content: 'fix the flaky build', createdAt: 100 });
    await coordinator.ingestEvent({ target, eventType: 'assistant.text', content: 'updated the import and reran the build', createdAt: 120 });

    const result = await coordinator.materializeTarget(target, 'manual', 500);

    expect(result.summaryProjection?.id).toBeTruthy();
    // The worker committed: staged events deleted, projection persisted. Read it
    // back THROUGH THE WORKER (the single DB owner) — the end-state pattern; the
    // daemon main thread never opens the DB to read its own worker's WAL.
    expect(await client.run('listContextEvents', [target])).toEqual([]);
    const persisted = await client.run<Array<{ id: string }>>('queryProcessedProjections', [
      { scope: 'personal', projectId: namespace.projectId, userId: namespace.userId, limit: 10 },
    ]);
    expect(persisted.map((p) => p.id)).toContain(result.summaryProjection!.id);
    // Real cross-thread e2e (Worker spawn + ensureDb + materialize + atomic commit
    // + read-back). Explicit timeout so full-suite CPU contention can't starve it
    // past the default 5000ms (it passes in ~hundreds of ms when not contended).
  }, 20_000);

  it('pairs final assistant.text output with the user request in structured summaries', async () => {
    const coordinator = new MaterializationCoordinator({ compressor: localOnlyCompressor,
      thresholds: { eventCount: 99, idleMs: 50, scheduleMs: 200 },
    });

    await coordinator.ingestEvent({ target, eventType: 'user.turn', content: 'fix the flaky build', createdAt: 100 });
    await coordinator.ingestEvent({ target, eventType: 'assistant.text', content: 'updated the import and reran the build', createdAt: 120 });

    const result = await coordinator.materializeTarget(target, 'manual', 500);

    expect(result.summaryProjection.summary).toContain('**User:** fix the flaky build');
    expect(result.summaryProjection.summary).toContain('**Assistant:** updated the import and reran the build');
  });


  it('uses composite token-density triggers with count floor and force-fire ceiling', async () => {
    const coordinator = new MaterializationCoordinator({ compressor: localOnlyCompressor,
      thresholds: { autoTriggerTokens: 50, minEventCount: 3, maxBatchTokens: 200, idleMs: 10_000, scheduleMs: 20_000, minIntervalMs: 0 },
    });

    const jumbo = await coordinator.ingestEvent({ target, eventType: 'assistant.text', content: 'x '.repeat(80), createdAt: 100 });
    expect(jumbo.queuedJob).toBeUndefined();

    await coordinator.ingestEvent({ target, eventType: 'assistant.text', content: 'short one', createdAt: 110 });
    const third = await coordinator.ingestEvent({ target, eventType: 'assistant.text', content: 'short two', createdAt: 120 });
    expect(third.trigger).toBe('threshold');

    await coordinator.materializeTarget(target, 'threshold', 130);
    const force = await coordinator.ingestEvent({ target, eventType: 'assistant.text', content: 'y '.repeat(300), createdAt: 200 });
    expect(force.trigger).toBe('threshold');
  });

  it('loads token trigger thresholds from .imc/memory.yaml when no explicit override is provided', async () => {
    const { mkdir, writeFile } = await import('node:fs/promises');
    const { join } = await import('node:path');
    await mkdir(join(tempDir, '.imc'), { recursive: true });
    // Note: idleMs/scheduleMs floor is 1000 in the validator (memory-config P1).
    // Use values above the floor; the assertion still proves yaml overrides flow.
    await writeFile(join(tempDir, '.imc', 'memory.yaml'), 'autoTriggerTokens: 42\nminEventCount: 2\nidleMs: 1111\nscheduleMs: 2222\nmaxBatchTokens: 333\n', 'utf8');
    const coordinator = new MaterializationCoordinator({ compressor: localOnlyCompressor, memoryConfigCwd: tempDir });
    expect(coordinator.thresholds).toMatchObject({
      autoTriggerTokens: 42,
      minEventCount: 2,
      idleMs: 1111,
      scheduleMs: 2222,
      maxBatchTokens: 333,
    });
  });

  it('creates durable memory automatically from structured summary key decisions even without explicit durable events', async () => {
    const coordinator = new MaterializationCoordinator({
      compressor: async () => ({
        summary: [
          '## User Problem',
          'Need startup memory to preserve key decisions',
          '',
          '## Resolution',
          'Added automatic durable extraction from structured summaries.',
          '',
          '## Key Decisions',
          '- Key decisions: Preserve startup architecture notes',
          '- Constraints: Do not require manual memory tagging',
          '- Preferences: Prefer durable-first startup context',
          '',
          '## Active State',
          'Tests pending.',
        ].join('\n'),
        model: 'test-model',
        backend: 'none',
        usedBackup: false,
        fromSdk: true,
      }),
      thresholds: { eventCount: 99, idleMs: 50, scheduleMs: 200 },
      selfLearningEnabled: true,
    });

    await coordinator.ingestEvent({ target, eventType: 'user.turn', content: 'keep startup notes stable', createdAt: 100 });
    await coordinator.ingestEvent({ target, eventType: 'assistant.text', content: 'implemented durable extraction', createdAt: 120 });

    const result = await coordinator.materializeTarget(target, 'manual', 500);

    expect(result.durableProjection?.class).toBe('durable_memory_candidate');
    expect(result.durableProjection?.summary).toContain('Preserve startup architecture notes');
    expect(result.durableProjection?.summary).toContain('Do not require manual memory tagging');
    expect(result.durableProjection?.summary).toContain('Prefer durable-first startup context');
    expect(result.durableProjection?.sourceEventIds).toEqual(result.summaryProjection.sourceEventIds);
    expect(result.durableProjection?.content).toEqual(expect.objectContaining({
      source: 'summary',
      durableSignals: {
        decisions: ['Preserve startup architecture notes'],
        constraints: ['Do not require manual memory tagging'],
        preferences: ['Prefer durable-first startup context'],
      },
    }));
  });

  it('archives an elided-only batch without calling the compressor', async () => {
    const compressor = vi.fn(localOnlyCompressor);
    const coordinator = new MaterializationCoordinator({ compressor, selfLearningEnabled: true });
    const ref = '[event:evt-long — 8KB elided, retrievable via chat_get_event]';
    await coordinator.ingestEvent({ id: 'evt-elided-user', target, eventType: 'user.turn', content: ref });
    await coordinator.ingestEvent({ target, eventType: 'assistant.text', content: `  ${ref}\n${ref}  ` });
    await coordinator.ingestEvent({ target, eventType: 'assistant.turn', content: '   ' });
    const result = await coordinator.materializeTarget(target, 'manual');
    expect(compressor).not.toHaveBeenCalled();
    expect(result).toMatchObject({ filteredOut: true, replicationQueued: false });
    expect(listContextEvents(target)).toEqual([]);
    expect(getArchivedEvent('evt-elided-user')?.content).toBe(ref);
    expect(queryProcessedProjections({ projectId: namespace.projectId })).toEqual([]);
    expect(getReplicationState(namespace)?.pendingProjectionIds ?? []).toEqual([]);
  });

  const sdkSummary = (summary: string) => ({
    summary, model: 'test-model', backend: 'none' as const, usedBackup: false, fromSdk: true,
  });

  it.each([
    '本轮仅提供两条被省略的时间线记录，无法确定具体请求或进展。',
    'Only elided timeline records were provided; cannot determine the specific request or progress.',
  ])('drops SDK summaries containing only missing-content stubs: %s', async (stub) => {
    const coordinator = new MaterializationCoordinator({
      compressor: async () => sdkSummary(`## Problem\n${stub}\n## Decisions\n- None.`),
      selfLearningEnabled: true,
    });
    await coordinator.ingestEvent({ target, eventType: 'user.turn', content: 'Please diagnose the error.' });
    const result = await coordinator.materializeTarget(target, 'manual');
    expect(result).toMatchObject({ filteredOut: true, replicationQueued: false });
    expect(result.summaryProjection).toBeUndefined();
    expect(result.durableProjection).toBeUndefined();
    expect(queryProcessedProjections({ projectId: namespace.projectId })).toEqual([]);
    expect(getReplicationState(namespace)?.pendingProjectionIds ?? []).toEqual([]);
  });

  it('keeps real progress but rejects placeholder decisions and transient directives in summaries and events', async () => {
    const placeholders = ['无新决策', '无', '暂无', '没有', '（无）', 'None', 'None new', 'None verbatim.', '*(none)*', 'N/A', 'None provided in this turn.*', 'No new decisions', 'No new decisions or constraints', 'None; 无新决策', '-'];
    const directives = ['仅 F2 需返修 / 保持冻结', '不提前改代码', '等待审计结论', '不重跑全套', 'Do not alter current audit HEAD', 'Do not re-run full suite', 'not yet integrated', 'wait for READY_FOR_AUDIT', '本轮仅 F2 需返修', 'Round 2 rework pending', 'Only F2 needs rework', 'Keep current HEAD frozen until audit verdict'];
    const coordinator = new MaterializationCoordinator({
      compressor: async () => sdkSummary([
        '## Problem', 'Fix elided timeline records in the serializer.',
        '## Decisions', '- Key decisions: None.; 无新决策', '- Preferences: N/A',
        '- **Constraints:** None provided in this turn.*', '1. **Preferences**: *(none)*', ...placeholders.map(x => '- ' + x),
        ...directives.map(x => '- ' + x),
      ].join('\n')),
      selfLearningEnabled: true,
    });
    await coordinator.ingestEvent({ target, eventType: 'user.turn', content: 'Fix elided timeline records.' });
    for (const eventType of ['decision', 'constraint', 'preference']) {
      for (const content of [...placeholders, ...directives]) {
        await coordinator.ingestEvent({ target, eventType, content });
      }
    }
    const result = await coordinator.materializeTarget(target, 'manual');
    expect(result.summaryProjection?.summary).toContain('Fix elided timeline records');
    expect(result.durableProjection).toBeUndefined();
    expect(queryProcessedProjections({ projectId: namespace.projectId, projectionClass: 'durable_memory_candidate' })).toEqual([]);
  });

  it('promotes substantive architecture decisions while discarding adjacent boilerplate', async () => {
    const decision = 'Treat none as a valid state and preserve frozen audit HEADs in the timeline.';
    const coordinator = new MaterializationCoordinator({
      compressor: async () => sdkSummary([
        '## Problem', 'Repair an elided conversation.',
        '## Decisions', '- **Key decisions:** None.; ' + decision,
        '- Only elided timeline records were provided.',
        '- Preferences: N/A',
        '- Constraints: Do not alter current audit HEAD',
      ].join('\n')),
      selfLearningEnabled: true,
    });
    await coordinator.ingestEvent({ target, eventType: 'user.turn', content: 'Fix the serialization bug.' });
    const result = await coordinator.materializeTarget(target, 'manual');
    expect(result.durableProjection?.content.durableSignals).toEqual({
      decisions: [decision], constraints: [], preferences: [],
    });
  });

  it('does not persist a non-personal summary that is empty after stripping personal pins', async () => {
    const sharedTarget: ContextTargetRef = { ...target, namespace: { ...namespace, scope: 'project_shared' } };
    const coordinator = new MaterializationCoordinator({
      compressor: async () => sdkSummary('## User-Pinned Notes\n记住：个人提醒。\n## Decisions\nNone.'),
      selfLearningEnabled: true,
    });
    await coordinator.ingestEvent({ target: sharedTarget, eventType: 'user.turn', content: '记住：个人提醒。' });
    const result = await coordinator.materializeTarget(sharedTarget, 'manual');
    expect(result).toMatchObject({ filteredOut: true, replicationQueued: false });
    expect(result.summaryProjection).toBeUndefined();
    expect(result.durableProjection).toBeUndefined();
  });

  it.each(['personal', 'project_shared'] as const)('limits sub-session promotion to explicit signals and personal pins (%s)', async (scope) => {
    const childNamespace: ContextNamespace = { ...namespace, scope };
    const childTarget: ContextTargetRef = { namespace: childNamespace, kind: 'session', sessionName: 'deck_sub_abcd1234' };
    const decision = 'Keep audit records append-only; none is a valid result.';
    const preference = 'Prefer raw timeline prose.';
    const pin = '记住：保持完整的时间线原文。';
    const coordinator = new MaterializationCoordinator({
      compressor: async () => sdkSummary([
        '## Problem', 'Review the current patch.',
        '## Decisions', '- Preserve startup architecture notes', '- Constraints: Keep audit HEAD immutable.',
        '- Preferences: Prefer fast tools', '## User-Pinned Notes', '- ' + pin,
      ].join('\n')),
      selfLearningEnabled: true,
    });
    await coordinator.ingestEvent({ target: childTarget, eventType: 'user.turn', content: pin });
    await coordinator.ingestEvent({ target: childTarget, eventType: 'decision', content: decision });
    await coordinator.ingestEvent({ target: childTarget, eventType: 'preference', content: preference });
    const result = await coordinator.materializeTarget(childTarget, 'manual');
    expect(result.summaryProjection).toBeDefined();
    const signals = result.durableProjection?.content.durableSignals;
    expect(signals).toEqual({
      decisions: [decision], constraints: [], preferences: scope === 'personal' ? [pin, preference] : [],
    });
    expect(result.summaryProjection?.summary.includes(pin)).toBe(scope === 'personal');
  });

  it('creates only recent memory from a sub-session summary with inferred decisions', async () => {
    const childTarget: ContextTargetRef = { ...target, sessionName: 'deck_sub_abcd1234' };
    const coordinator = new MaterializationCoordinator({
      compressor: async () => sdkSummary('## Problem\nReview patch.\n## Decisions\n- Preserve startup architecture notes'),
      selfLearningEnabled: true,
    });
    await coordinator.ingestEvent({ target: childTarget, eventType: 'assistant.text', content: 'Review completed.' });
    const result = await coordinator.materializeTarget(childTarget, 'manual');
    expect(result.summaryProjection).toBeDefined();
    expect(result.durableProjection).toBeUndefined();
  });

  it('skips durable agent-learned projection writes when self-learning is disabled', async () => {
    const coordinator = new MaterializationCoordinator({
      compressor: localOnlyCompressor,
      thresholds: { eventCount: 99, idleMs: 50, scheduleMs: 200 },
      selfLearningEnabled: false,
    });

    await coordinator.ingestEvent({ target, eventType: 'user.turn', content: 'remember this decision', createdAt: 100 });
    await coordinator.ingestEvent({ target, eventType: 'decision', content: 'self-learning gate must remain off by default', createdAt: 101 });
    await coordinator.ingestEvent({ target, eventType: 'assistant.text', content: 'noted the decision', createdAt: 102 });

    const result = await coordinator.materializeTarget(target, 'manual', 500);

    expect(result.summaryProjection.class).toBe('recent_summary');
    expect(result.durableProjection).toBeUndefined();
    expect(queryProcessedProjections({ projectId: namespace.projectId, projectionClass: 'durable_memory_candidate' })).toEqual([]);
  });

  it('auto-adapts compression backend/model live from usage context in auto mode and honors manual pinning', async () => {
    const seenModelConfigs: Array<{ primaryContextBackend: string; primaryContextModel: string; backupContextBackend?: string; backupContextModel?: string; primaryContextPreset?: string }> = [];
    let currentAgentType: string | undefined = 'agy-sdk';
    let activeAgents: string[] = ['opencode-sdk', 'codex-sdk'];

    setContextModelRuntimeConfig({
      modelSelectionMode: 'auto',
      primaryContextBackend: 'codex-sdk',
      primaryContextModel: 'gpt-6-luna',
    });

    const coordinator = new MaterializationCoordinator({
      thresholds: { eventCount: 99, idleMs: 50, scheduleMs: 200 },
      resolveUsageContext: () => ({
        sessionAgentType: currentAgentType,
        activeSessionAgentTypes: activeAgents,
      }),
      compressor: async (input: CompressionInput) => {
        seenModelConfigs.push({
          primaryContextBackend: input.modelConfig.primaryContextBackend,
          primaryContextModel: input.modelConfig.primaryContextModel,
          backupContextBackend: input.modelConfig.backupContextBackend,
          backupContextModel: input.modelConfig.backupContextModel,
          primaryContextPreset: input.modelConfig.primaryContextPreset,
        });
        return {
          summary: '## Problem\nAuto adapted\n\n## Done\n- ok',
          model: input.modelConfig.primaryContextModel,
          backend: input.modelConfig.primaryContextBackend,
          usedBackup: false,
          fromSdk: true,
          inputTokens: 10,
          outputTokens: 10,
          targetTokens: 200,
          durationMs: 1,
        };
      },
    });

    await coordinator.ingestEvent({ target, eventType: 'user.turn', content: 'first', createdAt: 100 });
    await coordinator.ingestEvent({ target, eventType: 'assistant.text', content: 'done 1', createdAt: 110 });
    await coordinator.materializeTarget(target, 'manual', 200);
    expect(seenModelConfigs[0]).toEqual({
      primaryContextBackend: 'codex-sdk',
      primaryContextModel: 'gpt-6-luna',
      backupContextBackend: 'agy-sdk',
      backupContextModel: DEFAULT_AGY_CONTEXT_MODEL,
      primaryContextPreset: undefined,
    });

    // Switch session usage to claude-code (with only claude active) -> auto-adapts cleanly at runtime without restart.
    currentAgentType = 'claude-code';
    activeAgents = [];
    await coordinator.ingestEvent({ target, eventType: 'user.turn', content: 'second', createdAt: 20_500 });
    await coordinator.ingestEvent({ target, eventType: 'assistant.text', content: 'done 2', createdAt: 20_510 });
    await coordinator.materializeTarget(target, 'manual', 21_000);
    expect(seenModelConfigs[1]).toEqual({
      primaryContextBackend: 'claude-code-sdk',
      primaryContextModel: 'haiku',
      backupContextBackend: 'codex-sdk',
      backupContextModel: 'gpt-6-luna',
      primaryContextPreset: undefined,
    });

    // Switch live runtime config to manual with explicit model + preset -> respected immediately.
    setContextModelRuntimeConfig({
      modelSelectionMode: 'manual',
      primaryContextBackend: 'claude-code-sdk',
      primaryContextModel: 'MiniMax-M3',
      primaryContextPreset: 'minimax',
      backupContextBackend: 'codex-sdk',
      backupContextModel: 'gpt-6-luna',
    });
    currentAgentType = 'agy-sdk';
    await coordinator.ingestEvent({ target, eventType: 'user.turn', content: 'third', createdAt: 41_000 });
    await coordinator.ingestEvent({ target, eventType: 'assistant.text', content: 'done 3', createdAt: 41_010 });
    await coordinator.materializeTarget(target, 'manual', 41_500);
    expect(seenModelConfigs[2]).toEqual({
      primaryContextBackend: 'claude-code-sdk',
      primaryContextModel: 'MiniMax-M3',
      backupContextBackend: 'codex-sdk',
      backupContextModel: 'gpt-6-luna',
      primaryContextPreset: 'minimax',
    });

    // Switch live runtime config to manual non-Luna Codex models on both primary & backup -> preserved without Luna override.
    setContextModelRuntimeConfig({
      modelSelectionMode: 'manual',
      primaryContextBackend: 'codex-sdk',
      primaryContextModel: 'gpt-5.4',
      backupContextBackend: 'codex-sdk',
      backupContextModel: 'gpt-5.6',
    });
    await coordinator.ingestEvent({ target, eventType: 'user.turn', content: 'fourth', createdAt: 62_000 });
    await coordinator.ingestEvent({ target, eventType: 'assistant.text', content: 'done 4', createdAt: 62_010 });
    await coordinator.materializeTarget(target, 'manual', 62_500);
    expect(seenModelConfigs[3]).toEqual({
      primaryContextBackend: 'codex-sdk',
      primaryContextModel: 'gpt-5.4',
      backupContextBackend: 'codex-sdk',
      backupContextModel: 'gpt-5.6',
      primaryContextPreset: undefined,
    });
  });
});
