import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { ContextNamespace, ContextTargetRef } from '../../shared/context-types.js';
import {
  RECENT_SUMMARY_BUCKET_WINDOW_MS,
  RECENT_SUMMARY_DAEMON_MAX_CHARS,
  RECENT_SUMMARY_DEFAULT_IDLE_COOLDOWN_MS,
  RECENT_SUMMARY_DEFAULT_MIN_INTERVAL_MS,
  RECENT_SUMMARY_IDLE_MIN_TOKENS,
  RECENT_SUMMARY_LOCAL_PROTECT_NEWEST,
  RECENT_SUMMARY_TRUNCATION_MARKER,
  computeSummaryBucketIndex,
  truncateRecentSummary,
} from '../../shared/memory-summary-policy.js';
import { MaterializationCoordinator } from '../../src/context/materialization-coordinator.js';
import { LiveContextIngestion, registerActiveLiveContextIngestion } from '../../src/context/live-context-ingestion.js';
import { closeSingleSession } from '../../src/agent/session-close.js';
import { setContextModelRuntimeConfig } from '../../src/context/context-model-config.js';
import { setMemoryDaemonEnabled } from '../../src/store/memory-daemon-switch.js';
import {
  replicatePendingProcessedContext,
  replicateProcessedProjectionDirect,
  replicateSupersedeProjectionDirect,
  requeueAllForReplication,
} from '../../src/context/processed-context-replication.js';
import {
  archiveMemory,
  addPendingForceFlushTargets,
  claimContextJob,
  commitMaterialization,
  countStagedTokens,
  deleteMemory,
  enqueueContextJob,
  ensureContextNamespace,
  estimateStagedTokenUpperBound,
  getProcessedProjectionById,
  getContextMeta,
  getReplicationState,
  getSummaryBucket,
  listContextEvents,
  listContextObservations,
  listDirtyTargets,
  listPendingForceFlushTargets,
  listProcessedProjections,
  pruneLocalMemory,
  pruneStaleLocalRecentSummaries,
  releaseOrphanedRunningContextJobs,
  repairMaterializationState,
  resetContextStoreForTests,
  setReplicationState,
  updateProcessedProjectionSummary,
  writeContextObservation,
  writeProcessedProjection,
} from '../../src/store/context-store.js';
import { getContextStoreClient, resetContextStoreClientForTests } from '../../src/store/context-store-worker-client.js';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const { DatabaseSync } = require('node:sqlite') as typeof import('node:sqlite');
import { serializeContextTarget } from '../../src/context/context-keys.js';
import { cleanupIsolatedSharedContextDb, createIsolatedSharedContextDb } from '../util/shared-context-db.js';
import type { SessionRecord } from '../../src/store/session-store.js';

function makeOkCompressor(summaryText = '## Problem\nTest issue\n\n## Done\nResolved cleanly.') {
  return vi.fn(async () => ({
    summary: summaryText,
    model: 'test-model',
    backend: 'test-backend',
    usedBackup: false,
    fromSdk: true,
    inputTokens: 120,
    outputTokens: 40,
    targetTokens: 200,
    durationMs: 10,
  }));
}

describe('memory phase 3: recent_summary policy, rolling buckets, ACK safety, and daily prune', () => {
  let tempDir: string;
  let namespace: ContextNamespace;
  let target: ContextTargetRef;

  beforeEach(async () => {
    tempDir = await createIsolatedSharedContextDb('memory-phase3-policy');
    setContextModelRuntimeConfig({
      primaryContextBackend: 'claude-code-sdk',
      primaryContextModel: 'sonnet',
      enablePersonalMemorySync: true,
    });
    namespace = { scope: 'personal', projectId: 'github.com/acme/repo', userId: 'user-1' };
    target = { namespace, kind: 'session', sessionName: 'deck_cd_brain' };
  });

  afterEach(async () => {
    vi.unstubAllGlobals();
    setContextModelRuntimeConfig(null);
    await cleanupIsolatedSharedContextDb(tempDir);
  });

  it('fixes decideTrigger short-circuit and raises default minIntervalMs to 120s', async () => {
    const compressor = makeOkCompressor();
    const coordinator = new MaterializationCoordinator({
      compressor,
      sourceServerId: 'srv-1',
    });

    expect(coordinator.thresholds.minIntervalMs).toBe(RECENT_SUMMARY_DEFAULT_MIN_INTERVAL_MS);
    expect(coordinator.thresholds.minIntervalMs).toBe(120_000);
    expect(coordinator.thresholds.idleCooldownMs).toBe(RECENT_SUMMARY_DEFAULT_IDLE_COOLDOWN_MS);
    expect(coordinator.thresholds.idleMinTokens).toBe(RECENT_SUMMARY_IDLE_MIN_TOKENS);

    const baseTs = 1_700_000_000_000;
    await coordinator.ingestEvent({ target, eventType: 'user.turn', content: 'turn 1', createdAt: baseTs });
    await coordinator.materializeTarget(target, 'manual', baseTs);

    // 5 events arrive 3 minutes after prior summary (past minIntervalMs=120s,
    // but BELOW idleMs=5m and scheduleMs=15m). Previously decideTrigger
    // short-circuited to 'schedule' immediately because latestSummaryUpdatedAt !== undefined.
    const t2 = baseTs + 3 * 60_000;
    for (let i = 0; i < 5; i += 1) {
      const res = await coordinator.ingestEvent({
        target,
        eventType: 'assistant.text',
        content: `short reply ${i}`,
        createdAt: t2 + i,
      });
      expect(res.trigger).toBeUndefined();
      expect(res.queuedJob).toBeUndefined();
    }
    expect(await coordinator.scheduleDueTargets(t2 + 10)).toHaveLength(0);

    // Once scheduleMs (15m) has elapsed since the previous summary, scheduling fires.
    const t3 = baseTs + 15 * 60_000 + 1;
    const due = await coordinator.scheduleDueTargets(t3);
    expect(due).toHaveLength(1);
    expect(due[0]?.trigger).toBe('idle');
  });

  it('gates per-turn idle materialization on event/token floor + cooldown while flushing short sessions on close and shutdown', async () => {
    const compressor = makeOkCompressor('## Done\nFinal short session summary');
    const session: SessionRecord = {
      name: 'deck_cd_short',
      projectName: 'cd',
      role: 'w1',
      agentType: 'claude-code',
      projectDir: '/tmp/cd',
      state: 'idle',
      restarts: 0,
      createdAt: 1_000,
      updatedAt: 1_000,
    };
    const shortTarget: ContextTargetRef = { namespace, kind: 'session', sessionName: session.name };
    const ingestion = new LiveContextIngestion({
      sessionLookup: (name) => (name === session.name ? session : undefined),
      resolveBootstrap: async () => ({ namespace, diagnostics: [] }),
      compressor,
      sourceServerId: 'srv-1',
    });

    const t0 = 1_700_000_000_000;
    // Only 2 tiny turns -> idle MUST NOT materialize.
    await ingestion.coordinator.ingestEvent({ target: shortTarget, eventType: 'user.turn', content: 'hi', createdAt: t0 });
    await ingestion.coordinator.ingestEvent({ target: shortTarget, eventType: 'assistant.text', content: 'hello', createdAt: t0 + 100 });
    ingestion.handleTimelineEvent({
      eventId: 'ev-idle-1',
      sessionId: session.name,
      ts: t0 + 200,
      seq: 1,
      type: 'session.state',
      payload: { state: 'idle' },
      source: 'daemon',
      confidence: 'high',
    });
    await new Promise((resolve) => setTimeout(resolve, 40));
    expect(compressor).not.toHaveBeenCalled();

    // Closing the short session flushes the 2 dirty events immediately.
    const flushed = await ingestion.flushSessionTargetForClose(session.name, t0 + 300);
    expect(flushed).toBe(true);
    expect(compressor).toHaveBeenCalledTimes(1);
    expect(listProcessedProjections(namespace, 'recent_summary', { sessionName: session.name })).toHaveLength(1);

    // Next 5 events arrive inside idleCooldownMs (5m) -> idle MUST stay gated.
    const t1 = t0 + 2 * 60_000;
    for (let i = 0; i < 5; i += 1) {
      await ingestion.coordinator.ingestEvent({
        target: shortTarget,
        eventType: 'assistant.text',
        content: `reply ${i}`,
        createdAt: t1 + i,
      });
    }
    expect(await ingestion.coordinator.canMaterializeIdleTarget(shortTarget, t1 + 10)).toBe(false);
    expect(await ingestion.coordinator.canMaterializeIdleTarget(shortTarget, t0 + 300 + RECENT_SUMMARY_DEFAULT_IDLE_COOLDOWN_MS)).toBe(true);

    // Shutdown flush also flushes small dirty batches bypassing idle floor/cooldown.
    const flushedOnShutdown = await ingestion.flushDirtyTargetsForShutdown(t1 + 50, 3_000);
    expect(flushedOnShutdown).toBe(1);
    expect(compressor).toHaveBeenCalledTimes(2);
  });

  it('isolates rolling-window bucket UUIDs across daemons and merges same-bucket updates monotonically', async () => {
    const t0 = 1_700_000_000_000;
    const bucketIdx = computeSummaryBucketIndex(t0, RECENT_SUMMARY_BUCKET_WINDOW_MS);
    const targetKey = serializeContextTarget(target);

    const coordA = new MaterializationCoordinator({
      compressor: makeOkCompressor('## Done\ndaemon A rev 1'),
      sourceServerId: 'srv-A',
    });
    const coordB = new MaterializationCoordinator({
      compressor: makeOkCompressor('## Done\ndaemon B rev 1'),
      sourceServerId: 'srv-B',
    });

    await coordA.ingestEvent({ id: 'evt-a1', target, eventType: 'assistant.text', content: 'A1', createdAt: t0 });
    const resA1 = await coordA.materializeTarget(target, 'manual', t0);
    await coordB.ingestEvent({ id: 'evt-b1', target, eventType: 'assistant.text', content: 'B1', createdAt: t0 });
    const resB1 = await coordB.materializeTarget(target, 'manual', t0);

    expect(resA1.summaryProjection?.id).toBeTruthy();
    expect(resB1.summaryProjection?.id).toBeTruthy();
    expect(resA1.summaryProjection?.id).not.toBe(resB1.summaryProjection?.id);

    // Same daemon updates same bucket -> reuses UUID, merges sourceEventIds, bumps updatedAt strictly.
    await coordA.ingestEvent({ id: 'evt-a2', target, eventType: 'assistant.text', content: 'A2', createdAt: t0 + 100 });
    const resA2 = await coordA.materializeTarget(target, 'manual', t0); // intentionally equal timestamp to test monotonic bump
    expect(resA2.summaryProjection?.id).toBe(resA1.summaryProjection?.id);
    expect(resA2.summaryProjection!.updatedAt).toBeGreaterThan(resA1.summaryProjection!.updatedAt);
    expect(resA2.summaryProjection?.sourceEventIds).toEqual(expect.arrayContaining(['evt-a1', 'evt-a2']));

    expect(getSummaryBucket('srv-A', targetKey, bucketIdx)?.projectionId).toBe(resA1.summaryProjection?.id);
    expect(getSummaryBucket('srv-B', targetKey, bucketIdx)?.projectionId).toBe(resB1.summaryProjection?.id);
  });

  it('preserves pending status when a newer revision commits to the same bucket ID during in-flight upload', async () => {
    const t0 = 1_700_000_000_000;
    const rev1Comp = makeOkCompressor('## Done\nrev 1');
    const coordinator = new MaterializationCoordinator({
      compressor: rev1Comp,
      sourceServerId: 'srv-A',
    });

    await coordinator.ingestEvent({ id: 'evt-r1', target, eventType: 'assistant.text', content: 'r1', createdAt: t0 });
    const rev1 = await coordinator.materializeTarget(target, 'manual', t0);
    const bucketId = rev1.summaryProjection!.id;

    let rev2CommittedId = '';
    let uploadBodies: Array<{ id: string; summary: string; updatedAt: number }> = [];
    const fetchMock = vi.fn(async (_url: string, init?: RequestInit) => {
      const body = JSON.parse(String(init?.body)) as { projections: Array<{ id: string; summary: string; updatedAt: number }> };
      uploadBodies.push(...body.projections);
      if (uploadBodies.length === 1) {
        // Simulate concurrent local write of rev 2 to the SAME bucket ID while rev 1 is in flight!
        const rev2Coord = new MaterializationCoordinator({
          compressor: makeOkCompressor('## Done\nrev 2 newer'),
          sourceServerId: 'srv-A',
        });
        await rev2Coord.ingestEvent({ id: 'evt-r2', target, eventType: 'assistant.text', content: 'r2', createdAt: t0 + 100 });
        const rev2 = await rev2Coord.materializeTarget(target, 'manual', t0 + 100);
        rev2CommittedId = rev2.summaryProjection!.id;
      }
      return {
        ok: true,
        json: async () => ({
          ok: true,
          acceptedIds: body.projections.map((p) => p.id),
          retiredIds: [],
          projectionCount: body.projections.length,
        }),
        text: async () => '',
      };
    });
    vi.stubGlobal('fetch', fetchMock);

    await replicatePendingProcessedContext({
      workerUrl: 'http://localhost:3000',
      serverId: 'srv-A',
      token: 'tok',
    });

    expect(rev2CommittedId).toBe(bucketId);
    // Because rev 2 mutated updatedAt/contentHash in flight, ACK for rev 1 MUST keep bucketId pending!
    expect(getReplicationState(namespace)?.pendingProjectionIds).toContain(bucketId);

    // Second sync uploads rev 2 and then clears bucketId cleanly.
    await replicatePendingProcessedContext({
      workerUrl: 'http://localhost:3000',
      serverId: 'srv-A',
      token: 'tok',
    });
    expect(uploadBodies).toHaveLength(2);
    expect(uploadBodies[1]?.summary).toContain('rev 2 newer');
    expect(getReplicationState(namespace)?.pendingProjectionIds).toEqual([]);
  });

  it('rotates rolling-window bucket UUID on retiredIds so next turn does not resurrect a tombstone', async () => {
    const t0 = 1_700_000_000_000;
    const bucketIdx = computeSummaryBucketIndex(t0, RECENT_SUMMARY_BUCKET_WINDOW_MS);
    const targetKey = serializeContextTarget(target);
    const coordinator = new MaterializationCoordinator({
      compressor: makeOkCompressor('## Done\nbucket before delete'),
      sourceServerId: 'srv-A',
    });

    await coordinator.ingestEvent({ id: 'evt-del-1', target, eventType: 'assistant.text', content: 'd1', createdAt: t0 });
    const first = await coordinator.materializeTarget(target, 'manual', t0);
    const retiredId = first.summaryProjection!.id;

    vi.stubGlobal('fetch', vi.fn(async () => ({
      ok: true,
      json: async () => ({
        ok: true,
        acceptedIds: [],
        retiredIds: [retiredId],
        projectionCount: 0,
      }),
      text: async () => '',
    })));

    await replicatePendingProcessedContext({
      workerUrl: 'http://localhost:3000',
      serverId: 'srv-A',
      token: 'tok',
    });

    const rotatedBucket = getSummaryBucket('srv-A', targetKey, bucketIdx);
    expect(rotatedBucket?.generation).toBe(1);
    expect(rotatedBucket?.projectionId).not.toBe(retiredId);
    expect(listProcessedProjections(namespace, 'recent_summary')).toHaveLength(0);

    await coordinator.ingestEvent({ id: 'evt-del-2', target, eventType: 'assistant.text', content: 'd2', createdAt: t0 + 100 });
    const second = await coordinator.materializeTarget(target, 'manual', t0 + 100);
    expect(second.summaryProjection?.id).toBe(rotatedBucket?.projectionId);
    expect(second.summaryProjection?.id).not.toBe(retiredId);
  });

  it('caps daemon recent_summary at 4,000 chars and prunes only stale recent_summary beyond newest K=10', async () => {
    const oversized = `HEAD-${'A'.repeat(3_000)}-${'B'.repeat(3_000)}-TAIL`;
    const truncated = truncateRecentSummary(oversized, RECENT_SUMMARY_DAEMON_MAX_CHARS);
    expect(truncated.length).toBeLessThanOrEqual(RECENT_SUMMARY_DAEMON_MAX_CHARS);
    expect(truncated.startsWith('HEAD-')).toBe(true);
    expect(truncated.includes(RECENT_SUMMARY_TRUNCATION_MARKER)).toBe(true);
    expect(truncated.endsWith('-TAIL')).toBe(true);

    const coordinator = new MaterializationCoordinator({
      compressor: makeOkCompressor(oversized),
      sourceServerId: 'srv-A',
    });
    const now = 1_700_000_000_000;
    await coordinator.ingestEvent({ id: 'evt-cap', target, eventType: 'assistant.text', content: 'big', createdAt: now });
    const res = await coordinator.materializeTarget(target, 'manual', now);
    expect(res.summaryProjection!.summary.length).toBeLessThanOrEqual(RECENT_SUMMARY_DAEMON_MAX_CHARS);

    // Seed 13 old recent_summary rows (> 30d), 1 old durable_memory_candidate (> 90d), and 1 old candidate observation (> 30d).
    const staleBase = now - 45 * 24 * 60 * 60 * 1000;
    const pruneSession = 'deck_cd_prune';
    for (let i = 0; i < 13; i += 1) {
      writeProcessedProjection({
        namespace,
        class: 'recent_summary',
        origin: 'chat_compacted',
        sourceEventIds: [`evt-p-${i}`],
        summary: `Old summary #${i}`,
        content: { sessionName: pruneSession },
        createdAt: staleBase + i,
        updatedAt: staleBase + i,
      });
    }
    const durable = writeProcessedProjection({
      namespace,
      class: 'durable_memory_candidate',
      origin: 'agent_learned',
      sourceEventIds: ['evt-dur'],
      summary: 'Important durable decision',
      content: { sessionName: pruneSession },
      createdAt: now - 120 * 24 * 60 * 60 * 1000,
      updatedAt: now - 120 * 24 * 60 * 60 * 1000,
    });
    const nsRow = ensureContextNamespace(namespace, now);
    const obs = writeContextObservation({
      namespaceId: nsRow.id,
      scope: 'personal',
      class: 'note',
      origin: 'agent_learned',
      state: 'candidate',
      fingerprint: 'fp-orphan-obs',
      content: { text: 'Orphan candidate observation' },
      sourceEventIds: ['evt-obs'],
      now: staleBase,
    });

    const pruneResult = pruneStaleLocalRecentSummaries({ now });
    expect(pruneResult.archived).toBe(3);

    const activeSummaries = listProcessedProjections(namespace, 'recent_summary', {
      sessionName: pruneSession,
      excludeArchived: true,
    });
    expect(activeSummaries).toHaveLength(RECENT_SUMMARY_LOCAL_PROTECT_NEWEST);

    const activeDurables = listProcessedProjections(namespace, 'durable_memory_candidate', {
      excludeArchived: true,
    });
    expect(activeDurables.map((d) => d.id)).toContain(durable.id);

    const remainingObs = listContextObservations({ namespaceId: nsRow.id, state: 'candidate' });
    expect(remainingObs.map((o) => o.id)).toContain(obs.id);
    expect(setReplicationState(namespace, { pendingProjectionIds: [] }).pendingProjectionIds).toEqual([]);
  });

  // ── Round 1 REWORK counterexample suite (all 9 P0 classes) ──

  it('P0-1: confirms idle tokens via countStagedTokens and keeps maxBatchTokens safety valve inside 120s minIntervalMs', async () => {
    const coordinator = new MaterializationCoordinator({
      compressor: makeOkCompressor(),
      sourceServerId: 'srv-p01',
    });
    const padded = 'hello '.repeat(255); // char upper bound 1530 >= 1500, actual tokens ~319 < 1500
    const t0 = 1_700_000_000_000;
    await coordinator.ingestEvent({ id: 'evt-pad', target, eventType: 'assistant.text', content: padded, createdAt: t0 });
    expect(estimateStagedTokenUpperBound(target)).toBeGreaterThanOrEqual(RECENT_SUMMARY_IDLE_MIN_TOKENS);
    expect(countStagedTokens(target)).toBeLessThan(RECENT_SUMMARY_IDLE_MIN_TOKENS);
    expect(await coordinator.canMaterializeIdleTarget(target, t0 + 100)).toBe(false);

    // Flush the padded event first, then test maxBatchTokens safety valve 30s later (< 120s minIntervalMs).
    await coordinator.materializeTarget(target, 'manual', t0);
    const t30s = t0 + 30_000;
    const small = await coordinator.ingestEvent({ id: 'evt-small-30s', target, eventType: 'assistant.text', content: 'tiny', createdAt: t30s });
    expect(small.trigger).toBeUndefined();
    expect(await coordinator.canMaterializeTarget(target, t30s)).toBe(false);
    expect(await coordinator.canMaterializeTarget(target, t30s, { allowSafetyValve: true })).toBe(false);

    const hugeCjk = '汉'.repeat(10_001);
    const huge = await coordinator.ingestEvent({ id: 'evt-huge-30s', target, eventType: 'assistant.text', content: hugeCjk, createdAt: t30s + 1 });
    expect(huge.trigger).toBe('threshold');
    expect(await coordinator.canMaterializeTarget(target, t30s + 1, { allowSafetyValve: true })).toBe(true);
    // Ordinary non-safety callers still respect the 120s minIntervalMs rate limit.
    expect(await coordinator.canMaterializeTarget(target, t30s + 1)).toBe(false);

    // Real >=1500 token single event passes idle check once cooldown elapsed.
    await coordinator.materializeTarget(target, 'manual', t30s + 1);
    const realBig = Array.from({ length: 1_800 }, (_, i) => `tok${i}`).join(' ');
    const tAfter = t30s + 1 + RECENT_SUMMARY_DEFAULT_IDLE_COOLDOWN_MS;
    await coordinator.ingestEvent({ id: 'evt-real-big', target, eventType: 'assistant.text', content: realBig, createdAt: tAfter });
    expect(countStagedTokens(target)).toBeGreaterThanOrEqual(RECENT_SUMMARY_IDLE_MIN_TOKENS);
    expect(await coordinator.canMaterializeIdleTarget(target, tAfter)).toBe(true);
  });

  it('P0-2: flushes single-event main and sub-sessions through closeSingleSession after verifyClosed and before persistSuccess', async () => {
    const order: string[] = [];
    const compressor = vi.fn(async () => {
      order.push('compress');
      return {
        summary: '## Done\nclosed summary',
        model: 'test-model',
        backend: 'test-backend',
        usedBackup: false,
        fromSdk: true,
        inputTokens: 10,
        outputTokens: 10,
        targetTokens: 50,
        durationMs: 1,
      };
    });
    const sessions: Record<string, SessionRecord> = {
      deck_cd_brain: {
        name: 'deck_cd_brain',
        projectName: 'cd',
        role: 'brain',
        agentType: 'claude-code',
        runtimeType: 'transport',
        projectDir: '/tmp/cd',
        state: 'idle',
        restarts: 0,
        createdAt: 1,
        updatedAt: 1,
      },
      deck_sub_close1: {
        name: 'deck_sub_close1',
        projectName: 'cd',
        role: 'w1',
        agentType: 'claude-code',
        runtimeType: 'transport',
        projectDir: '/tmp/cd',
        state: 'idle',
        restarts: 0,
        createdAt: 1,
        updatedAt: 1,
      },
    };
    const ingestion = new LiveContextIngestion({
      sessionLookup: (name) => sessions[name],
      resolveBootstrap: async () => ({ namespace, diagnostics: [] }),
      compressor,
      sourceServerId: 'srv-close',
    });
    registerActiveLiveContextIngestion(ingestion);
    try {
      for (const sName of Object.keys(sessions)) {
        order.length = 0;
        const sTarget: ContextTargetRef = { namespace, kind: 'session', sessionName: sName };
        await ingestion.coordinator.ingestEvent({ id: `evt-${sName}`, target: sTarget, eventType: 'assistant.text', content: 'single turn', createdAt: 1_700_000_000_000 });
        const result = await closeSingleSession(sessions[sName]!, {
          emitStopping: () => { order.push('emitStopping'); },
          stopWatchers: () => { order.push('stopWatchers'); },
          stopTransportRuntime: () => { order.push('stopTransportRuntime'); },
          killProcessRuntime: () => {},
          verifyClosed: () => { order.push('verifyClosed'); },
          persistSuccess: () => { order.push('persistSuccess'); },
          emitSuccess: () => { order.push('emitSuccess'); },
          emitFailure: () => {},
          persistFailure: () => {},
        });
        expect(result.ok).toBe(true);
        expect(order.indexOf('verifyClosed')).toBeLessThan(order.indexOf('compress'));
        expect(order.indexOf('compress')).toBeLessThan(order.indexOf('persistSuccess'));
        expect(listProcessedProjections(namespace, 'recent_summary', { sessionName: sName })).toHaveLength(1);
      }
    } finally {
      registerActiveLiveContextIngestion(null);
    }
  });

  it('P0-3: rebuilds dirty target instead of clearing it when new events arrive during commit or abandon', async () => {
    const t0 = 1_700_000_000_000;
    const commitCoord = new MaterializationCoordinator({
      sourceServerId: 'srv-p03',
      compressor: async () => {
        await commitCoord.ingestEvent({ id: 'evt-arrived-during-commit', target, eventType: 'assistant.text', content: 'arrived mid-commit', createdAt: t0 + 500 });
        return {
          summary: '## Done\nbatch A',
          model: 'm',
          backend: 'b',
          usedBackup: false,
          fromSdk: true,
          inputTokens: 10,
          outputTokens: 10,
          targetTokens: 50,
          durationMs: 1,
        };
      },
    });
    await commitCoord.ingestEvent({ id: 'evt-a', target, eventType: 'assistant.text', content: 'batch A', createdAt: t0 });
    await commitCoord.materializeTarget(target, 'manual', t0);
    expect(listContextEvents(target).map((e) => e.id)).toEqual(['evt-arrived-during-commit']);
    expect(listDirtyTargets(namespace)).toHaveLength(1);
    expect(listDirtyTargets(namespace)[0]?.eventCount).toBe(1);

    // Abandon path (API error noise summary) must also preserve events arriving mid-compression.
    const abandonCoord = new MaterializationCoordinator({
      sourceServerId: 'srv-p03',
      compressor: async () => {
        await abandonCoord.ingestEvent({ id: 'evt-arrived-during-abandon', target, eventType: 'assistant.text', content: 'keep me', createdAt: t0 + 1_000 });
        return {
          summary: '[API Error: Connection error. (cause: fetch failed)]',
          model: 'm',
          backend: 'b',
          usedBackup: false,
          fromSdk: true,
          inputTokens: 10,
          outputTokens: 10,
          targetTokens: 50,
          durationMs: 1,
        };
      },
    });
    const abandonRes = await abandonCoord.materializeTarget(target, 'manual', t0 + 600);
    expect(abandonRes.filteredOut).toBe(true);
    expect(listContextEvents(target).map((e) => e.id)).toEqual(['evt-arrived-during-abandon']);
    expect(listDirtyTargets(namespace)).toHaveLength(1);
    expect(listDirtyTargets(namespace)[0]?.eventCount).toBe(1);
  });

  it('P0-4: bounds in-flight shutdown flush, persists all targets for restart recovery, and cancels late commits', async () => {
    const t0 = 1_700_000_000_000;
    const tSlow: ContextTargetRef = { namespace, kind: 'session', sessionName: 'deck_cd_slow' };
    const tSecond: ContextTargetRef = { namespace, kind: 'session', sessionName: 'deck_cd_second' };
    let slowGateEntered = false;
    let releaseSlow!: () => void;
    const slowGate = new Promise<void>((resolve) => { releaseSlow = resolve; });
    let slowCompressorSettled!: () => void;
    const slowCompressorDone = new Promise<void>((resolve) => { slowCompressorSettled = resolve; });

    const ingestion = new LiveContextIngestion({
      sessionLookup: () => undefined,
      resolveBootstrap: async () => ({ namespace, diagnostics: [] }),
      sourceServerId: 'srv-p04',
      compressor: async (input) => {
        if (input.watchdogSessionName === 'deck_cd_slow') {
          slowGateEntered = true;
          try {
            await slowGate;
            return {
              summary: `## Done\n${input.watchdogSessionName ?? 'unknown'}`,
              model: 'm',
              backend: 'b',
              usedBackup: false,
              fromSdk: true,
              inputTokens: 10,
              outputTokens: 10,
              targetTokens: 50,
              durationMs: 1,
            };
          } finally {
            slowCompressorSettled();
          }
        }
        return {
          summary: `## Done\n${input.watchdogSessionName ?? 'unknown'}`,
          model: 'm',
          backend: 'b',
          usedBackup: false,
          fromSdk: true,
          inputTokens: 10,
          outputTokens: 10,
          targetTokens: 50,
          durationMs: 1,
        };
      },
    });
    await ingestion.coordinator.ingestEvent({ id: 'evt-second-1', target: tSecond, eventType: 'assistant.text', content: 'second', createdAt: t0 });
    await ingestion.coordinator.ingestEvent({ id: 'evt-slow-1', target: tSlow, eventType: 'assistant.text', content: 'slow', createdAt: t0 + 1 });

    const startedAt = Date.now();
    const flushed = await ingestion.flushDirtyTargetsForShutdown(t0 + 10, 250);
    const elapsedMs = Date.now() - startedAt;
    expect(flushed).toBe(0);
    expect(slowGateEntered).toBe(true);
    expect(elapsedMs).toBeLessThan(2_000);

    // BOTH dirty targets must be durably marked before timeout so restart recovers the second 1-event session.
    const pendingKeys = listPendingForceFlushTargets();
    expect(pendingKeys).toContain(serializeContextTarget(tSlow));
    expect(pendingKeys).toContain(serializeContextTarget(tSecond));

    // Late settlement after timeout MUST NOT commit into the store.
    releaseSlow();
    await slowCompressorDone;
    await new Promise((r) => setTimeout(r, 30));
    expect(listProcessedProjections(namespace, 'recent_summary', { sessionName: 'deck_cd_slow' })).toHaveLength(0);

    // Simulated restart: scheduleDueTargets schedules the single-event targets as 'manual' bypassing idle floors.
    const restarted = new MaterializationCoordinator({
      sourceServerId: 'srv-p04',
      compressor: makeOkCompressor('## Done\nrecovered after restart'),
    });
    const due = await restarted.scheduleDueTargets(t0 + 20);
    expect(due.map((j) => ({ s: j.target.sessionName, t: j.trigger }))).toEqual(
      expect.arrayContaining([
        { s: 'deck_cd_slow', t: 'manual' },
        { s: 'deck_cd_second', t: 'manual' },
      ]),
    );
  });

  it('P0-5: rotates active bucket on personal archive/delete and protects manually edited summaries', async () => {
    const t0 = 1_700_000_000_000;
    const bucketIdx = computeSummaryBucketIndex(t0, RECENT_SUMMARY_BUCKET_WINDOW_MS);
    const targetKey = serializeContextTarget(target);
    const coordinator = new MaterializationCoordinator({
      compressor: makeOkCompressor('## Done\ninitial'),
      sourceServerId: 'srv-p05',
    });

    // Archive rotates bucket.
    await coordinator.ingestEvent({ id: 'evt-p5-1', target, eventType: 'assistant.text', content: '1', createdAt: t0 });
    const r1 = await coordinator.materializeTarget(target, 'manual', t0);
    const id1 = r1.summaryProjection!.id;
    expect(archiveMemory(id1)).toBe(true);
    expect(getSummaryBucket('srv-p05', targetKey, bucketIdx)?.projectionId).not.toBe(id1);

    // Delete rotates bucket.
    await coordinator.ingestEvent({ id: 'evt-p5-2', target, eventType: 'assistant.text', content: '2', createdAt: t0 + 10 });
    const r2 = await coordinator.materializeTarget(target, 'manual', t0 + 10);
    const id2 = r2.summaryProjection!.id;
    expect(id2).not.toBe(id1);
    expect(deleteMemory(id2)).toBe(true);
    expect(getSummaryBucket('srv-p05', targetKey, bucketIdx)?.projectionId).not.toBe(id2);

    // Manual edit is preserved and forces next materialization to rotate to a new UUID.
    await coordinator.ingestEvent({ id: 'evt-p5-3', target, eventType: 'assistant.text', content: '3', createdAt: t0 + 20 });
    const r3 = await coordinator.materializeTarget(target, 'manual', t0 + 20);
    const id3 = r3.summaryProjection!.id;
    updateProcessedProjectionSummary({ projectionId: id3, summary: 'USER EDITED SUMMARY', now: t0 + 30 });
    await coordinator.ingestEvent({ id: 'evt-p5-4', target, eventType: 'assistant.text', content: '4', createdAt: t0 + 40 });
    const r4 = await coordinator.materializeTarget(target, 'manual', t0 + 40);
    expect(r4.summaryProjection).toBeDefined();
    expect(r4.summaryProjection!.id).not.toBe(id3);
    expect(getProcessedProjectionById(id3)?.summary).toBe('USER EDITED SUMMARY');
  });

  it('P0-6: preserves concurrent pending IDs across upload failure, commit, and requeueAllForReplication', async () => {
    const p1 = writeProcessedProjection({
      namespace,
      class: 'recent_summary',
      origin: 'chat_compacted',
      sourceEventIds: ['e1'],
      summary: 'p1',
      content: {},
      createdAt: 100,
      updatedAt: 100,
    });
    setReplicationState(namespace, { pendingProjectionIds: [p1.id] });

    let p2Id = '';
    vi.stubGlobal('fetch', vi.fn(async () => {
      // Concurrent commit adds p2 while p1 upload is in flight and about to fail.
      const p2 = writeProcessedProjection({
        namespace,
        class: 'recent_summary',
        origin: 'chat_compacted',
        sourceEventIds: ['e2'],
        summary: 'p2 concurrent',
        content: {},
        createdAt: 110,
        updatedAt: 110,
      });
      p2Id = p2.id;
      const cur = getReplicationState(namespace)?.pendingProjectionIds ?? [];
      setReplicationState(namespace, { pendingProjectionIds: [...cur, p2.id] });
      return { ok: false, status: 503, text: async () => 'down' };
    }));

    const failRes = await replicatePendingProcessedContext({ workerUrl: 'http://localhost:3000', serverId: 'srv-1', token: 'tok' });
    expect(failRes.failures).toHaveLength(1);
    expect(getReplicationState(namespace)?.pendingProjectionIds).toEqual(expect.arrayContaining([p1.id, p2Id]));
    expect(getReplicationState(namespace)?.lastError).toContain('503');

    // Atomic commit merges with live queue even when priorPendingProjectionIds snapshot is stale.
    const coordinator = new MaterializationCoordinator({
      compressor: makeOkCompressor('## Done\nconcurrent commit'),
      sourceServerId: 'srv-p06',
    });
    await coordinator.ingestEvent({ id: 'evt-p6-c', target, eventType: 'assistant.text', content: 'c', createdAt: 200 });
    const committed = await coordinator.materializeTarget(target, 'manual', 200);
    expect(getReplicationState(namespace)?.pendingProjectionIds).toEqual(
      expect.arrayContaining([p1.id, p2Id, committed.summaryProjection!.id]),
    );

    // Atomic requeueAllForReplication merges without dropping existing pending IDs.
    setReplicationState(namespace, { pendingProjectionIds: ['external-pending-id'] });
    const requeued = await requeueAllForReplication();
    expect(requeued).toBeGreaterThanOrEqual(3);
    expect(getReplicationState(namespace)?.pendingProjectionIds).toEqual(
      expect.arrayContaining(['external-pending-id', p1.id, p2Id, committed.summaryProjection!.id]),
    );
  });

  it('P0-7: dequeues legacy NULL/empty content_hash on matching ACK and keeps it pending if mutated in flight', async () => {
    const pNull = writeProcessedProjection({
      namespace,
      class: 'recent_summary',
      origin: 'chat_compacted',
      sourceEventIds: ['en1'],
      summary: 'legacy null hash',
      content: { k: 'v' },
      createdAt: 100,
      updatedAt: 100,
    });
    const pEmpty = writeProcessedProjection({
      namespace,
      class: 'recent_summary',
      origin: 'chat_compacted',
      sourceEventIds: ['ee1'],
      summary: 'legacy empty hash',
      content: { k: 'v2' },
      createdAt: 100,
      updatedAt: 100,
    });
    const db = new DatabaseSync(process.env.IMCODES_CONTEXT_DB_PATH!);
    db.prepare('UPDATE context_processed_local SET content_hash = NULL WHERE id = ?').run(pNull.id);
    db.prepare("UPDATE context_processed_local SET content_hash = '' WHERE id = ?").run(pEmpty.id);
    db.close();
    setReplicationState(namespace, { pendingProjectionIds: [pNull.id, pEmpty.id] });

    vi.stubGlobal('fetch', vi.fn(async (_url: string, init?: RequestInit) => {
      const body = JSON.parse(String(init?.body)) as { projections: Array<{ id: string }> };
      // Mutate pEmpty in flight while leaving pNull unchanged.
      const db2 = new DatabaseSync(process.env.IMCODES_CONTEXT_DB_PATH!);
      db2.prepare("UPDATE context_processed_local SET summary = 'newer in flight', updated_at = 200, content_hash = '' WHERE id = ?").run(pEmpty.id);
      db2.close();
      return {
        ok: true,
        json: async () => ({
          ok: true,
          acceptedIds: body.projections.map((p) => p.id),
          retiredIds: [],
          projectionCount: body.projections.length,
        }),
        text: async () => '',
      };
    }));

    await replicatePendingProcessedContext({ workerUrl: 'http://localhost:3000', serverId: 'srv-1', token: 'tok' });
    expect(getReplicationState(namespace)?.pendingProjectionIds).toEqual([pEmpty.id]);
    expect(getReplicationState(namespace)?.pendingProjectionIds).not.toContain(pNull.id);
  });

  it('P0-8: does not treat ambiguous/partial legacy ACKs as full-batch success and intersects explicit acceptedIds', async () => {
    const a = writeProcessedProjection({ namespace, class: 'recent_summary', origin: 'chat_compacted', sourceEventIds: ['ea'], summary: 'proj A', content: {}, createdAt: 1, updatedAt: 1 });
    const b = writeProcessedProjection({ namespace, class: 'recent_summary', origin: 'chat_compacted', sourceEventIds: ['eb'], summary: 'proj B', content: {}, createdAt: 1, updatedAt: 2 });
    setReplicationState(namespace, { pendingProjectionIds: [a.id, b.id] });

    // Legacy partial count (1 of 2) without acceptedIds must leave both pending.
    vi.stubGlobal('fetch', vi.fn(async () => ({
      ok: true,
      json: async () => ({ ok: true, projectionCount: 1 }),
      text: async () => '',
    })));
    const partial = await replicatePendingProcessedContext({ workerUrl: 'http://localhost:3000', serverId: 'srv-1', token: 'tok' });
    expect(partial.acceptedIds).toEqual([]);
    expect(partial.failures[0]?.error).toBe('incomplete_replication_ack');
    expect(getReplicationState(namespace)?.pendingProjectionIds).toEqual(expect.arrayContaining([a.id, b.id]));

    // Invalid JSON ACK must fail cleanly and leave both pending.
    vi.stubGlobal('fetch', vi.fn(async () => ({
      ok: true,
      json: async () => { throw new SyntaxError('bad json'); },
      text: async () => '',
    })));
    const invalidJson = await replicatePendingProcessedContext({ workerUrl: 'http://localhost:3000', serverId: 'srv-1', token: 'tok' });
    expect(invalidJson.acceptedIds).toEqual([]);
    expect(getReplicationState(namespace)?.pendingProjectionIds).toEqual(expect.arrayContaining([a.id, b.id]));

    // Explicit acceptedIds intersecting uploaded IDs + retiredIds removes only confirmed/retired IDs.
    vi.stubGlobal('fetch', vi.fn(async () => ({
      ok: true,
      json: async () => ({ ok: true, acceptedIds: [a.id, 'foreign-unknown-id'], retiredIds: [b.id], projectionCount: 1 }),
      text: async () => '',
    })));
    const mixed = await replicatePendingProcessedContext({ workerUrl: 'http://localhost:3000', serverId: 'srv-1', token: 'tok' });
    expect(mixed.acceptedIds).toEqual([a.id]);
    expect(mixed.retiredIds).toEqual([b.id]);
    expect(getReplicationState(namespace)?.pendingProjectionIds).toEqual([]);
  });

  it('P0-9: startup pruneLocalMemory with protectNewestRecentSummaries=10 protects newest 10 per namespace/session while pruning >90d durable and >30d observations', () => {
    const now = 1_700_000_000_000;
    const stale45d = now - 45 * 24 * 60 * 60 * 1000;
    const stale120d = now - 120 * 24 * 60 * 60 * 1000;
    const ns2: ContextNamespace = { scope: 'personal', projectId: 'github.com/acme/repo2', userId: 'user-1' };

    for (let i = 0; i < 12; i += 1) {
      writeProcessedProjection({ namespace, class: 'recent_summary', origin: 'chat_compacted', sourceEventIds: [`s1-${i}`], summary: `ns1-${i}`, content: { sessionName: 's1' }, createdAt: stale45d + i, updatedAt: stale45d + i });
    }
    for (let i = 0; i < 4; i += 1) {
      writeProcessedProjection({ namespace: ns2, class: 'recent_summary', origin: 'chat_compacted', sourceEventIds: [`s2-${i}`], summary: `ns2-${i}`, content: { sessionName: 's2' }, createdAt: stale45d + i, updatedAt: stale45d + i });
    }
    const oldDurable = writeProcessedProjection({ namespace, class: 'durable_memory_candidate', origin: 'agent_learned', sourceEventIds: ['d-old'], summary: 'ancient durable', content: {}, createdAt: stale120d, updatedAt: stale120d });
    const nsRow = ensureContextNamespace(namespace, now);
    const oldObs = writeContextObservation({ namespaceId: nsRow.id, scope: 'personal', class: 'note', origin: 'agent_learned', state: 'candidate', fingerprint: 'fp-startup-old', content: { text: 'old orphan' }, sourceEventIds: ['o1'], now: stale45d });

    const res = pruneLocalMemory(now, { protectNewestRecentSummaries: RECENT_SUMMARY_LOCAL_PROTECT_NEWEST });
    // 2 stale recent_summary beyond top-10 in ns1 + 0 in ns2 (4 <= 10) + 1 durable (>90d) + 1 orphan obs (>30d) = 4
    expect(res.archived).toBe(4);
    expect(listProcessedProjections(namespace, 'recent_summary', { sessionName: 's1', excludeArchived: true })).toHaveLength(10);
    expect(listProcessedProjections(ns2, 'recent_summary', { sessionName: 's2', excludeArchived: true })).toHaveLength(4);
    expect(getProcessedProjectionById(oldDurable.id)?.status).toBe('archived');
    expect(listContextObservations({ namespaceId: nsRow.id, state: 'candidate' }).map((o) => o.id)).not.toContain(oldObs.id);
  });

  it('R2-P0-1: releases timed-out claim on cancel and on DB reopen so fast restart actually writes once and rejects stale commits', async () => {
    const now = Date.now();
    let slowGateEntered = false;
    let releaseSlow!: () => void;
    const slowGate = new Promise<void>((resolve) => { releaseSlow = resolve; });
    let slowCompressorSettled!: () => void;
    const slowCompressorDone = new Promise<void>((resolve) => { slowCompressorSettled = resolve; });
    const ingestion = new LiveContextIngestion({
      sessionLookup: () => undefined,
      resolveBootstrap: async () => ({ namespace, diagnostics: [] }),
      sourceServerId: 'srv-r2-p1',
      compressor: async () => {
        slowGateEntered = true;
        try {
          await slowGate;
          return {
            summary: '## Done\nlate result',
            model: 'm',
            backend: 'b',
            usedBackup: false,
            fromSdk: true,
            inputTokens: 10,
            outputTokens: 10,
            targetTokens: 50,
            durationMs: 1,
          };
        } finally {
          slowCompressorSettled();
        }
      },
    });
    await ingestion.coordinator.ingestEvent({ id: 'evt-r2p1-1', target, eventType: 'assistant.text', content: 'single turn', createdAt: now });

    // Simulate shutdown timeout while compressor is stuck AND cancel release RPC fails transiently.
    const client = getContextStoreClient();
    const realRun = client.run.bind(client);
    const runSpy = vi.spyOn(client, 'run').mockImplementation((op, args, opts) => {
      if (op === 'releaseClaimedContextJob') return Promise.reject(new Error('worker busy'));
      return realRun(op, args, opts);
    });
    const flushed = await ingestion.flushDirtyTargetsForShutdown(now, 300);
    expect(flushed).toBe(0);
    expect(slowGateEntered).toBe(true);
    releaseSlow();
    await slowCompressorDone;
    await new Promise((r) => setTimeout(r, 30));
    runSpy.mockRestore();

    // Verify job is currently stuck 'running' with a non-null claim_owner (worst-case crash before release).
    const dbCheck = new DatabaseSync(process.env.IMCODES_CONTEXT_DB_PATH!);
    const rowBefore = dbCheck.prepare('SELECT id, status, claim_owner FROM context_jobs LIMIT 1').get() as { id: string; status: string; claim_owner: string | null };
    expect(rowBefore.status).toBe('running');
    expect(rowBefore.claim_owner).toBeTruthy();
    // Same-process live claim_owner must NOT be stolen by repairMaterializationState.
    const protectedRepair = repairMaterializationState({ now: now + 15 * 60_000, staleRunningMs: 10 * 60_000, activeClaimOwner: rowBefore.claim_owner! });
    expect(protectedRepair.staleRunningReset).toBe(0);
    dbCheck.close();

    // Simulate full daemon restart: DB close + reopen + startup orphan release with new instanceId.
    resetContextStoreClientForTests();
    resetContextStoreForTests();
    expect(releaseOrphanedRunningContextJobs(['inst-r2p1-restarted'], now + 5_000)).toBe(1);
    const restarted = new MaterializationCoordinator({
      sourceServerId: 'srv-r2-p1',
      instanceId: 'inst-r2p1-restarted',
      compressor: makeOkCompressor('## Done\nrecovered on fast restart'),
    });

    // At +5s (well under the 10-minute staleRunningMs window) restart must claim and complete!
    const due5s = await restarted.scheduleDueTargets(now + 5_000);
    expect(due5s).toHaveLength(1);
    expect(due5s[0]?.trigger).toBe('manual');
    const res = await restarted.materializeTarget(due5s[0]!.target, due5s[0]!.trigger, now + 5_000);
    expect(res.summaryProjection).toBeDefined();
    expect(listContextEvents(target)).toHaveLength(0);
    expect(listPendingForceFlushTargets()).toEqual([]);
    expect(listProcessedProjections(namespace, 'recent_summary')).toHaveLength(1);

    // At +750s nothing remains to schedule or re-run.
    expect(await restarted.scheduleDueTargets(now + 750_000)).toHaveLength(0);

    // Stale expectedClaimOwner must be rejected by commitMaterialization without overwriting state.
    const job2 = enqueueContextJob(target, 'materialize_session', 'manual', now + 800_000);
    expect(claimContextJob(job2.id, now + 800_000, 'new-owner')).toBe(true);
    expect(() => commitMaterialization({
      archiveEvents: [],
      archivedAt: now + 800_000,
      summaryProjection: {
        namespace,
        class: 'recent_summary',
        origin: 'chat_compacted',
        sourceEventIds: ['stale-evt'],
        summary: 'should be rejected',
        content: {},
      },
      replication: { namespace, priorPendingProjectionIds: [] },
      deleteStagedEventIds: [],
      completeJobId: job2.id,
      completedAt: now + 800_000,
      clearDirty: target,
      expectedClaimOwner: 'stale-owner',
    })).toThrow('materialization_job_claim_lost');
    expect(listProcessedProjections(namespace, 'recent_summary')).toHaveLength(1);
  });

  it('R2-P0-2: consumes force-flush marker atomically on recovery commit so subsequent small events obey 120s cooldown, while keeping marker if tail events remain', async () => {
    const t0 = 1_700_000_000_000;
    const ingestion = new LiveContextIngestion({
      sessionLookup: () => undefined,
      resolveBootstrap: async () => ({ namespace, diagnostics: [] }),
      sourceServerId: 'srv-r2-p2',
      compressor: makeOkCompressor('## Done\nrecovered'),
    });
    await ingestion.coordinator.ingestEvent({ id: 'evt-r2p2-1', target, eventType: 'assistant.text', content: 'short', createdAt: t0 });
    expect(await ingestion.flushDirtyTargetsForShutdown(t0, 0)).toBe(0);
    expect(listPendingForceFlushTargets()).toContain(serializeContextTarget(target));

    // Reopen DB and recover at +2s via flushDueTargets.
    resetContextStoreClientForTests();
    resetContextStoreForTests();
    const restarted = new LiveContextIngestion({
      sessionLookup: () => undefined,
      resolveBootstrap: async () => ({ namespace, diagnostics: [] }),
      sourceServerId: 'srv-r2-p2',
      compressor: makeOkCompressor('## Done\nrecovered after reopen'),
    });
    await restarted.flushDueTargets(t0 + 2_000);
    expect(listProcessedProjections(namespace, 'recent_summary')).toHaveLength(1);
    expect(listPendingForceFlushTargets()).toEqual([]);

    // Immediately append another small ordinary event at +3s; +4s scheduleDueTargets must NOT bypass cooldown!
    await restarted.coordinator.ingestEvent({ id: 'evt-r2p2-2', target, eventType: 'assistant.text', content: 'ordinary small', createdAt: t0 + 3_000 });
    expect(await restarted.coordinator.scheduleDueTargets(t0 + 4_000)).toEqual([]);

    // Tail event arriving DURING a force-flush commit MUST preserve the marker until drained.
    const tailTarget: ContextTargetRef = { namespace, kind: 'session', sessionName: 'deck_cd_tail' };
    const tailCoord = new MaterializationCoordinator({
      sourceServerId: 'srv-r2-p2',
      compressor: async () => {
        await tailCoord.ingestEvent({ id: 'evt-tail-b', target: tailTarget, eventType: 'assistant.text', content: 'tail', createdAt: t0 + 5_100 });
        return {
          summary: '## Done\nbatch A',
          model: 'm',
          backend: 'b',
          usedBackup: false,
          fromSdk: true,
          inputTokens: 10,
          outputTokens: 10,
          targetTokens: 50,
          durationMs: 1,
        };
      },
    });
    await tailCoord.ingestEvent({ id: 'evt-tail-a', target: tailTarget, eventType: 'assistant.text', content: 'head', createdAt: t0 + 5_000 });
    const tailIngestion = new LiveContextIngestion({
      sessionLookup: () => undefined,
      resolveBootstrap: async () => ({ namespace, diagnostics: [] }),
      sourceServerId: 'srv-r2-p2',
    });
    await tailIngestion.flushDirtyTargetsForShutdown(t0 + 5_000, 0);
    expect(listPendingForceFlushTargets()).toContain(serializeContextTarget(tailTarget));
    await tailCoord.materializeTarget(tailTarget, 'manual', t0 + 5_000);
    expect(listDirtyTargets(namespace).map((d) => d.target.sessionName)).toContain('deck_cd_tail');
    expect(listPendingForceFlushTargets()).toContain(serializeContextTarget(tailTarget));
  });

  it('R2-P0-3: drains in-flight sessionWork (delayed bootstrap) and retryBuffer during shutdown, and never starts materializeTarget at zero remaining budget', async () => {
    const t0 = 1_700_000_000_000;
    const session: SessionRecord = {
      name: 'deck_cd_r2p3',
      projectName: 'cd',
      role: 'brain',
      agentType: 'claude-code',
      runtimeType: 'transport',
      projectDir: '/tmp/cd',
      state: 'idle',
      restarts: 0,
      createdAt: t0,
      updatedAt: t0,
    };
    const compressor = makeOkCompressor('## Done\nfrom delayed sessionWork');
    const ingestion = new LiveContextIngestion({
      sessionLookup: (name) => (name === session.name ? session : undefined),
      resolveBootstrap: async () => {
        await new Promise((r) => setTimeout(r, 20));
        return { namespace, diagnostics: [] };
      },
      sourceServerId: 'srv-r2-p3',
      compressor,
    });
    // Event accepted right before shutdown while bootstrap takes 20ms.
    const accepted = ingestion.handleTimelineEvent({
      sessionId: session.name,
      eventId: 'evt-delayed-user',
      type: 'user.message',
      ts: t0,
      seq: 1,
      epoch: 1,
      payload: { text: 'important last message' },
    });
    const flushed = await ingestion.flushDirtyTargetsForShutdown(t0 + 100, 3000);
    await accepted;
    expect(flushed).toBe(1);
    expect(listProcessedProjections(namespace, 'recent_summary', { sessionName: session.name })).toHaveLength(1);
    expect(listContextEvents({ namespace, kind: 'session', sessionName: session.name })).toHaveLength(0);
    expect(listPendingForceFlushTargets()).toEqual([]);

    // Same test with budgetMs=0 on both shutdown and close MUST NOT invoke compressor at all.
    const zeroCompressor = makeOkCompressor('## Done\nshould not run at 0ms');
    const zeroSession: SessionRecord = { ...session, name: 'deck_cd_r2p3_zero' };
    const zeroTarget: ContextTargetRef = { namespace, kind: 'session', sessionName: zeroSession.name };
    const zeroIngestion = new LiveContextIngestion({
      sessionLookup: (name) => (name === zeroSession.name ? zeroSession : undefined),
      resolveBootstrap: async () => ({ namespace, diagnostics: [] }),
      sourceServerId: 'srv-r2-p3',
      compressor: zeroCompressor,
    });
    await zeroIngestion.coordinator.ingestEvent({ id: 'evt-zero-1', target: zeroTarget, eventType: 'assistant.text', content: 'last turn', createdAt: t0 + 200 });
    expect(await zeroIngestion.flushSessionTargetForClose(zeroSession.name, t0 + 200, 0)).toBe(false);
    expect(zeroCompressor).not.toHaveBeenCalled();
    expect(listPendingForceFlushTargets()).toContain(serializeContextTarget(zeroTarget));
    expect(await zeroIngestion.flushDirtyTargetsForShutdown(t0 + 200, 0)).toBe(0);
    expect(zeroCompressor).not.toHaveBeenCalled();

    // Delayed retryBuffer item must drain before snapshot when within budget.
    const retrySession: SessionRecord = { ...session, name: 'deck_cd_r2p3_retry' };
    let failFirst = true;
    const retryIngestion = new LiveContextIngestion({
      sessionLookup: (name) => (name === retrySession.name ? retrySession : undefined),
      resolveBootstrap: async () => {
        if (failFirst) {
          failFirst = false;
          throw Object.assign(new Error('transient'), { code: 'context_store_unavailable' });
        }
        return { namespace, diagnostics: [] };
      },
      sourceServerId: 'srv-r2-p3',
      compressor: makeOkCompressor('## Done\ndrained from retry buffer'),
    });
    await retryIngestion.handleTimelineEvent({
      sessionId: retrySession.name,
      eventId: 'evt-retry-assistant',
      type: 'assistant.text',
      ts: t0 + 300,
      seq: 2,
      epoch: 1,
      payload: { text: 'important retry assistant reply' },
    });
    const retryFlushed = await retryIngestion.flushDirtyTargetsForShutdown(t0 + 310, 500);
    // Flushes both the previously preserved zeroTarget and the newly drained retrySession target.
    expect(retryFlushed).toBe(2);
    expect(listProcessedProjections(namespace, 'recent_summary', { sessionName: zeroSession.name })).toHaveLength(1);
    expect(listProcessedProjections(namespace, 'recent_summary', { sessionName: retrySession.name })).toHaveLength(1);
    expect(listPendingForceFlushTargets()).toEqual([]);
  });

  it('R2-P0-4: validates ack.ok and allowed ID scope before retiring or returning IDs across batch, direct, and supersede paths', async () => {
    const t0 = 1_700_000_000_000;
    const coord = new MaterializationCoordinator({
      sourceServerId: 'srv-r2-p4',
      compressor: makeOkCompressor('## Done\nbucketed'),
    });
    await coord.ingestEvent({ id: 'evt-r2p4-1', target, eventType: 'assistant.text', content: 'one', createdAt: t0 });
    const mat = await coord.materializeTarget(target, 'manual', t0);
    const p1 = mat.summaryProjection!;
    const p2 = writeProcessedProjection({ namespace, class: 'recent_summary', origin: 'chat_compacted', sourceEventIds: ['e2'], summary: 'p2', content: {}, createdAt: t0 + 1, updatedAt: t0 + 1 });
    const p3 = writeProcessedProjection({ namespace, class: 'recent_summary', origin: 'chat_compacted', sourceEventIds: ['e3'], summary: 'p3', content: {}, createdAt: t0 + 2, updatedAt: t0 + 2 });
    const foreign = writeProcessedProjection({ namespace, class: 'recent_summary', origin: 'chat_compacted', sourceEventIds: ['ef'], summary: 'foreign', content: {}, createdAt: t0 + 3, updatedAt: t0 + 3 });
    const bucketIdx = computeSummaryBucketIndex(t0, RECENT_SUMMARY_BUCKET_WINDOW_MS);
    const targetKey = serializeContextTarget(target);
    setReplicationState(namespace, { pendingProjectionIds: [p1.id, p2.id, p3.id] });

    // 1. Batch path: HTTP 200 { ok: false, retiredIds: [p1.id] } must NOT retire p1, rotate bucket, or dequeue.
    vi.stubGlobal('fetch', vi.fn(async () => ({
      ok: true,
      json: async () => ({ ok: false, retiredIds: [p1.id] }),
      text: async () => '',
    })));
    const badBatch = await replicatePendingProcessedContext({ workerUrl: 'http://localhost:3000', serverId: 'srv-1', token: 'tok' });
    expect(badBatch.retiredIds).toEqual([]);
    expect(badBatch.failures[0]?.error).toBe('invalid_replication_ack');
    expect(getProcessedProjectionById(p1.id)?.status).toBe('active');
    expect(getSummaryBucket('srv-r2-p4', targetKey, bucketIdx)?.projectionId).toBe(p1.id);
    expect(getReplicationState(namespace)?.pendingProjectionIds).toEqual(expect.arrayContaining([p1.id, p2.id, p3.id]));

    // 2. Direct path: { ok: false, retiredIds: [p1.id] } rejects without returning retiredIds.
    await expect(replicateProcessedProjectionDirect(
      { workerUrl: 'http://localhost:3000', serverId: 'srv-1', token: 'tok' },
      { namespace, projection: { ...p1, class: 'recent_summary' } },
    )).rejects.toThrow('invalid_replication_ack');

    // 3. Supersede path: { ok: false, acceptedIds: [p1.id], retiredIds: [p2.id] } rejects.
    await expect(replicateSupersedeProjectionDirect(
      { workerUrl: 'http://localhost:3000', serverId: 'srv-1', token: 'tok' },
      { namespace, projection: { ...p1, class: 'recent_summary' }, supersedeTargetId: p2.id },
    )).rejects.toThrow('invalid_replication_ack');

    // 4. Batch path: valid partial ACK ignores foreign retiredIds, retires p2, dequeues p1, leaves p3 pending.
    vi.stubGlobal('fetch', vi.fn(async () => ({
      ok: true,
      json: async () => ({ ok: true, acceptedIds: [p1.id], retiredIds: [p2.id, foreign.id] }),
      text: async () => '',
    })));
    const partialOk = await replicatePendingProcessedContext({ workerUrl: 'http://localhost:3000', serverId: 'srv-1', token: 'tok' });
    expect(partialOk.acceptedIds).toEqual([p1.id]);
    expect(partialOk.retiredIds).toEqual([p2.id]);
    expect(getProcessedProjectionById(foreign.id)?.status).toBe('active');
    expect(getProcessedProjectionById(p2.id)).toBeUndefined();
    expect(getReplicationState(namespace)?.pendingProjectionIds).toEqual([p3.id]);

    // 5. Supersede path: ok=true filters foreign IDs while confirming exact scoped accepted+retired pair.
    vi.stubGlobal('fetch', vi.fn(async () => ({
      ok: true,
      json: async () => ({ ok: true, acceptedIds: [p1.id, foreign.id], retiredIds: [p3.id, foreign.id] }),
      text: async () => '',
    })));
    const supOk = await replicateSupersedeProjectionDirect(
      { workerUrl: 'http://localhost:3000', serverId: 'srv-1', token: 'tok' },
      { namespace, projection: { ...p1, class: 'recent_summary' }, supersedeTargetId: p3.id },
    );
    expect(supOk).toEqual({ acceptedIds: [p1.id], retiredIds: [p3.id] });
  });

  it('R3-P0-1: preserves active multi-target claims across worker DB reopen and releases only dead-instance claims on daemon startup', async () => {
    const t0 = Date.now();
    const tA: ContextTargetRef = { namespace, kind: 'session', sessionName: 'deck_cd_wrespawn_a' };
    const tB: ContextTargetRef = { namespace, kind: 'session', sessionName: 'deck_cd_wrespawn_b' };
    let callsA = 0;
    let callsB = 0;
    let releaseA!: () => void;
    let releaseB!: () => void;
    const gateA = new Promise<void>((r) => { releaseA = r; });
    const gateB = new Promise<void>((r) => { releaseB = r; });
    let startedA!: () => void;
    let startedB!: () => void;
    const startedAPromise = new Promise<void>((r) => { startedA = r; });
    const startedBPromise = new Promise<void>((r) => { startedB = r; });

    const coord = new MaterializationCoordinator({
      sourceServerId: 'srv-r3-p1',
      instanceId: 'inst-live',
      compressor: async (input) => {
        if (input.watchdogSessionName === tA.sessionName) {
          callsA += 1;
          startedA();
          await gateA;
        } else {
          callsB += 1;
          startedB();
          await gateB;
        }
        return {
          summary: `## Done\n${input.watchdogSessionName}`,
          model: 'm',
          backend: 'b',
          usedBackup: false,
          fromSdk: true,
          inputTokens: 10,
          outputTokens: 10,
          targetTokens: 50,
          durationMs: 1,
        };
      },
    });
    await coord.ingestEvent({ id: 'evt-r3p1-a', target: tA, eventType: 'assistant.text', content: 'a', createdAt: t0 });
    await coord.ingestEvent({ id: 'evt-r3p1-b', target: tB, eventType: 'assistant.text', content: 'b', createdAt: t0 });
    const runA = coord.materializeTarget(tA, 'manual', t0);
    const runB = coord.materializeTarget(tB, 'manual', t0);
    await Promise.all([startedAPromise, startedBPromise]);

    // Simulate worker respawn inside SAME daemon process: DB closes & reopens via getContextMeta.
    resetContextStoreClientForTests();
    resetContextStoreForTests();
    expect(getContextMeta('__context_store_worker_warmup__')).toBeUndefined();

    // Same coordinator MUST NOT re-claim or double-compress either active target.
    const dupA = await coord.materializeTarget(tA, 'manual', t0 + 100);
    const dupB = await coord.materializeTarget(tB, 'manual', t0 + 100);
    expect(dupA.summaryProjection).toBeUndefined();
    expect(dupB.summaryProjection).toBeUndefined();
    expect(callsA).toBe(1);
    expect(callsB).toBe(1);

    // Explicit repair with activeClaimOwnerPrefixes MUST protect both live instance claims.
    expect(repairMaterializationState({ now: t0 + 15 * 60_000, staleRunningMs: 10 * 60_000, activeClaimOwnerPrefixes: ['inst-live'] }).staleRunningReset).toBe(0);

    // Letting live runs finish commits cleanly exactly once each.
    releaseA();
    releaseB();
    const [resA, resB] = await Promise.all([runA, runB]);
    expect(resA.summaryProjection).toBeDefined();
    expect(resB.summaryProjection).toBeDefined();
    expect(listProcessedProjections(namespace, 'recent_summary', { sessionName: tA.sessionName })).toHaveLength(1);
    expect(listProcessedProjections(namespace, 'recent_summary', { sessionName: tB.sessionName })).toHaveLength(1);

    // Now verify dead-instance release: claim with dead-inst, keep live-inst protected.
    const tDead: ContextTargetRef = { namespace, kind: 'session', sessionName: 'deck_cd_dead' };
    const tCur: ContextTargetRef = { namespace, kind: 'session', sessionName: 'deck_cd_cur' };
    const jDead = enqueueContextJob(tDead, 'materialize_session', 'manual', t0 + 200);
    const jCur = enqueueContextJob(tCur, 'materialize_session', 'manual', t0 + 200);
    expect(claimContextJob(jDead.id, t0 + 200, 'inst-dead:att1')).toBe(true);
    expect(claimContextJob(jCur.id, t0 + 200, 'inst-next:att1')).toBe(true);
    expect(releaseOrphanedRunningContextJobs(['inst-next'], t0 + 250)).toBe(1);
    expect(claimContextJob(jDead.id, t0 + 260, 'inst-next:att2')).toBe(true);
    expect(claimContextJob(jCur.id, t0 + 260, 'inst-other:att1')).toBe(false);
  });

  it('R3-P0-2: does not poison reopened same-name sessions after close timeout', async () => {
    const t0 = 1_700_000_000_000;
    let releaseBootstrap!: () => void;
    let blockFirst = true;
    let currentSession: SessionRecord = {
      name: 'deck_cd_reopen',
      projectName: 'cd',
      role: 'brain',
      agentType: 'claude-code',
      runtimeType: 'transport',
      projectDir: '/tmp/cd',
      state: 'idle',
      restarts: 0,
      createdAt: t0,
      updatedAt: t0,
    };
    const ingestion = new LiveContextIngestion({
      sessionLookup: (name) => (name === currentSession.name ? currentSession : undefined),
      resolveBootstrap: async () => {
        if (blockFirst) {
          blockFirst = false;
          await new Promise<void>((r) => { releaseBootstrap = r; });
        }
        return { namespace, diagnostics: [] };
      },
      sourceServerId: 'srv-r3-p2',
      compressor: makeOkCompressor('## Done\nclosing event'),
    });

    const lateEvent = ingestion.handleTimelineEvent({
      sessionId: currentSession.name,
      eventId: 'evt-old-closing',
      type: 'assistant.text',
      ts: t0 + 10,
      seq: 1,
      epoch: 1,
      payload: { text: 'old closing message' },
    });
    // Close times out at 20ms while old bootstrap is still blocked.
    expect(await ingestion.flushSessionTargetForClose(currentSession.name, t0 + 20, 20)).toBe(false);
    releaseBootstrap();
    await lateEvent;

    // Delayed closing event landed and MUST carry force-flush marker; flushDueTargets recovers it & clears marker.
    expect(listPendingForceFlushTargets()).toContain(serializeContextTarget({ namespace, kind: 'session', sessionName: currentSession.name }));
    await ingestion.flushDueTargets(t0 + 2_000);
    expect(listPendingForceFlushTargets()).toEqual([]);
    expect(listProcessedProjections(namespace, 'recent_summary', { sessionName: currentSession.name })).toHaveLength(1);

    // Reopen brand-new session with SAME name (new createdAt/updatedAt) and send a short ordinary message.
    currentSession = {
      ...currentSession,
      createdAt: t0 + 2_500,
      updatedAt: t0 + 2_500,
    };
    await ingestion.handleTimelineEvent({
      sessionId: currentSession.name,
      eventId: 'evt-new-reopened',
      type: 'assistant.text',
      ts: t0 + 3_000,
      seq: 1,
      epoch: 2,
      payload: { text: 'new ordinary message' },
    });
    expect(listPendingForceFlushTargets()).toEqual([]);
    expect(await ingestion.coordinator.scheduleDueTargets(t0 + 4_000)).toEqual([]);
  });

  it('R3-P0-3: bounds in-flight retry execution by shutdown deadline while preserving already-staged targets for restart recovery', async () => {
    const t0 = 1_700_000_000_000;
    const tStaged: ContextTargetRef = { namespace, kind: 'session', sessionName: 'deck_cd_r3_staged' };
    const retrySession: SessionRecord = {
      name: 'deck_cd_r3_slow_retry',
      projectName: 'cd',
      role: 'w1',
      agentType: 'claude-code',
      runtimeType: 'transport',
      projectDir: '/tmp/cd',
      state: 'idle',
      restarts: 0,
      createdAt: t0,
      updatedAt: t0,
    };
    let bootstrapAttempt = 0;
    let slowRetryEntered = false;
    let slowRetryResumed = false;
    let releaseSlowRetry!: () => void;
    const slowRetryPromise = new Promise<void>((r) => { releaseSlowRetry = r; });
    const ingestion = new LiveContextIngestion({
      sessionLookup: (name) => (name === retrySession.name ? retrySession : undefined),
      resolveBootstrap: async () => {
        bootstrapAttempt += 1;
        if (bootstrapAttempt === 1) {
          throw Object.assign(new Error('transient'), { code: 'context_store_unavailable' });
        }
        slowRetryEntered = true;
        await slowRetryPromise;
        slowRetryResumed = true;
        return { namespace, diagnostics: [] };
      },
      sourceServerId: 'srv-r3-p3',
      compressor: makeOkCompressor('## Done\nrecovered once'),
    });

    // Already-staged single-event target in SQLite.
    await ingestion.coordinator.ingestEvent({ id: 'evt-r3p3-staged', target: tStaged, eventType: 'assistant.text', content: 'already staged', createdAt: t0 });
    // Queue retry-buffered event whose second bootstrap will stall until released.
    await ingestion.handleTimelineEvent({
      sessionId: retrySession.name,
      eventId: 'evt-r3p3-retry',
      type: 'assistant.text',
      ts: t0 + 10,
      seq: 1,
      epoch: 1,
      payload: { text: 'slow retry reply' },
    });

    const start = Date.now();
    const flushed = await ingestion.flushDirtyTargetsForShutdown(t0 + 20, 300);
    const elapsedMs = Date.now() - start;
    expect(flushed).toBe(0);
    expect(slowRetryEntered).toBe(true);
    expect(slowRetryResumed).toBe(false);
    expect(elapsedMs).toBeLessThan(2_000);
    // Already-staged target MUST be durably marked even though retry timed out.
    expect(listPendingForceFlushTargets()).toContain(serializeContextTarget(tStaged));

    // Late-completing slow retry lands and marks itself idempotently before simulated restart.
    const retryTargetKey = serializeContextTarget({ namespace, kind: 'session', sessionName: retrySession.name });
    releaseSlowRetry();
    const waitDeadline = Date.now() + 5_000;
    while (!listPendingForceFlushTargets().includes(retryTargetKey)) {
      if (Date.now() >= waitDeadline) {
        throw new Error(`Timed out waiting for pending force-flush target: ${retryTargetKey}`);
      }
      await new Promise((r) => setTimeout(r, 20));
    }

    // Simulated daemon restart recovers both targets exactly once.
    resetContextStoreClientForTests();
    resetContextStoreForTests();
    releaseOrphanedRunningContextJobs(['inst-r3p3-restarted'], t0 + 5_000);
    const restarted = new LiveContextIngestion({
      sessionLookup: () => undefined,
      resolveBootstrap: async () => ({ namespace, diagnostics: [] }),
      sourceServerId: 'srv-r3-p3',
      instanceId: 'inst-r3p3-restarted',
      compressor: makeOkCompressor('## Done\nrecovered cleanly'),
    });
    await restarted.flushDueTargets(t0 + 5_000);
    expect(listProcessedProjections(namespace, 'recent_summary', { sessionName: tStaged.sessionName })).toHaveLength(1);
    expect(listProcessedProjections(namespace, 'recent_summary', { sessionName: retrySession.name })).toHaveLength(1);
    expect(listPendingForceFlushTargets()).toEqual([]);
  });

  it('R4-P0-1: preserves active historical backfill claim across worker DB reopen and stamps wall-clock lease updated_at', async () => {
    const wallNow = Date.now();
    const oldEventTs = wallNow - 15 * 60_000;
    const histSession: SessionRecord = {
      name: 'deck_cd_r4_hist',
      projectName: 'cd',
      role: 'w1',
      agentType: 'claude-code',
      runtimeType: 'transport',
      projectDir: '/tmp/cd',
      state: 'idle',
      restarts: 0,
      createdAt: oldEventTs,
      updatedAt: oldEventTs,
    };
    const liveTarget: ContextTargetRef = { namespace, kind: 'session', sessionName: 'deck_cd_r4_live' };
    let histCalls = 0;
    let liveCalls = 0;
    let releaseHist!: () => void;
    let releaseLive!: () => void;
    let startedHist!: () => void;
    let startedLive!: () => void;
    const histGate = new Promise<void>((r) => { releaseHist = r; });
    const liveGate = new Promise<void>((r) => { releaseLive = r; });
    const histStarted = new Promise<void>((r) => { startedHist = r; });
    const liveStarted = new Promise<void>((r) => { startedLive = r; });

    const ingestion = new LiveContextIngestion({
      sessionLookup: (name) => (name === histSession.name ? histSession : undefined),
      resolveBootstrap: async () => ({ namespace, diagnostics: [] }),
      sourceServerId: 'srv-r4-p1',
      instanceId: 'inst-r4-live',
      thresholds: { minEventCount: 1, minIntervalMs: 0 },
      compressor: async (input) => {
        if (input.watchdogSessionName === histSession.name) {
          histCalls += 1;
          startedHist();
          await histGate;
        } else {
          liveCalls += 1;
          startedLive();
          await liveGate;
        }
        return {
          summary: `## Done\n${input.watchdogSessionName}`,
          model: 'm',
          backend: 'b',
          usedBackup: false,
          fromSdk: true,
          inputTokens: 10,
          outputTokens: 10,
          targetTokens: 50,
          durationMs: 1,
        };
      },
    });

    const histRun = ingestion.backfillSessionFromEvents(histSession.name, [
      {
        sessionId: histSession.name,
        eventId: 'evt-r4-hist-1',
        type: 'user.message',
        ts: oldEventTs,
        seq: 1,
        epoch: 1,
        payload: { text: '15m old backfill message' },
      },
    ]);
    await ingestion.coordinator.ingestEvent({
      id: 'evt-r4-live-1',
      target: liveTarget,
      eventType: 'assistant.text',
      content: 'current live event',
      createdAt: wallNow,
    });
    const liveRun = ingestion.coordinator.materializeTarget(liveTarget, 'manual', wallNow);
    await Promise.all([histStarted, liveStarted]);

    // Check claim updated_at is wall-clock, not 15m-old event timestamp.
    const dbCheck = new DatabaseSync(process.env.IMCODES_CONTEXT_DB_PATH!);
    const histRow = dbCheck.prepare('SELECT status, claim_owner, updated_at FROM context_jobs WHERE session_name = ?').get(histSession.name) as { status: string; claim_owner: string | null; updated_at: number };
    expect(histRow.status).toBe('running');
    expect(histRow.claim_owner?.startsWith('inst-r4-live:')).toBe(true);
    expect(histRow.updated_at).toBeGreaterThanOrEqual(wallNow - 5_000);
    dbCheck.close();

    // Simulate worker reopen while BOTH historical backfill and live job are active.
    resetContextStoreClientForTests();
    resetContextStoreForTests();
    expect(getContextMeta('__context_store_worker_warmup__')).toBeUndefined();

    // Neither job should be reset; follow-up scheduleDueTargets must NOT double-compress.
    const dbAfter = new DatabaseSync(process.env.IMCODES_CONTEXT_DB_PATH!);
    const statuses = dbAfter.prepare('SELECT session_name, status FROM context_jobs ORDER BY session_name').all() as Array<{ session_name: string; status: string }>;
    dbAfter.close();
    expect(statuses).toEqual([
      { session_name: histSession.name, status: 'running' },
      { session_name: liveTarget.sessionName, status: 'running' },
    ]);
    const dueAfter = await ingestion.coordinator.scheduleDueTargets(wallNow + 100);
    for (const job of dueAfter) {
      await ingestion.coordinator.materializeTarget(job.target, job.trigger, wallNow + 100);
    }
    expect(histCalls).toBe(1);
    expect(liveCalls).toBe(1);

    releaseHist();
    releaseLive();
    await Promise.all([histRun, liveRun]);
    expect(listProcessedProjections(namespace, 'recent_summary', { sessionName: histSession.name })).toHaveLength(1);
    expect(listProcessedProjections(namespace, 'recent_summary', { sessionName: liveTarget.sessionName })).toHaveLength(1);
  });

  it('R4-P0-2: retries dead-instance orphan claim recovery on first enabled poll after disabled startup or RPC failure', async () => {
    const t0 = Date.now();
    const tOrphan: ContextTargetRef = { namespace, kind: 'session', sessionName: 'deck_cd_r4_orphan' };
    const event = await enqueueContextJob(tOrphan, 'materialize_session', 'manual', t0);
    const coordSeed = new MaterializationCoordinator({ sourceServerId: 'srv-r4-p2', instanceId: 'inst-dead-seed' });
    await coordSeed.ingestEvent({ id: 'evt-r4p2-1', target: tOrphan, eventType: 'assistant.text', content: 'orphan short turn', createdAt: t0 });
    expect(claimContextJob(event.id, t0, 'inst-dead-seed:att1')).toBe(true);
    addPendingForceFlushTargets([serializeContextTarget(tOrphan)]);

    // Simulate disabled startup & DB reopen (startup recovery skipped).
    resetContextStoreClientForTests();
    resetContextStoreForTests();
    setMemoryDaemonEnabled(false);
    try {
      const ingestion = new LiveContextIngestion({
        sessionLookup: () => undefined,
        resolveBootstrap: async () => ({ namespace, diagnostics: [] }),
        sourceServerId: 'srv-r4-p2',
        instanceId: 'inst-r4-recovered',
        compressor: makeOkCompressor('## Done\nrecovered after disabled boot'),
      });
      await ingestion.flushDueTargets(t0 + 5_000);
      expect(listProcessedProjections(namespace, 'recent_summary', { sessionName: tOrphan.sessionName })).toHaveLength(0);

      // Re-enable memory, but fail the FIRST recovery RPC so retry is required.
      setMemoryDaemonEnabled(true);
      const client = getContextStoreClient();
      const realRun = client.run.bind(client);
      let recoveryCalls = 0;
      const runSpy = vi.spyOn(client, 'run').mockImplementation((op, args, opts) => {
        if (op === 'releaseOrphanedRunningContextJobs') {
          recoveryCalls += 1;
          if (recoveryCalls === 1) return Promise.reject(new Error('transient worker error'));
        }
        return realRun(op, args, opts);
      });

      await ingestion.flushDueTargets(t0 + 6_000);
      expect(recoveryCalls).toBe(1);
      expect(listProcessedProjections(namespace, 'recent_summary', { sessionName: tOrphan.sessionName })).toHaveLength(0);

      // Next enabled poll retries, succeeds, recovers exactly once, and clears marker.
      await ingestion.flushDueTargets(t0 + 7_000);
      expect(recoveryCalls).toBe(2);
      expect(listProcessedProjections(namespace, 'recent_summary', { sessionName: tOrphan.sessionName })).toHaveLength(1);
      expect(listPendingForceFlushTargets()).toEqual([]);

      // Subsequent poll MUST NOT repeat recovery RPC (already marked recovered).
      await ingestion.flushDueTargets(t0 + 750_000);
      expect(recoveryCalls).toBe(2);
      expect(listProcessedProjections(namespace, 'recent_summary', { sessionName: tOrphan.sessionName })).toHaveLength(1);
      runSpy.mockRestore();
    } finally {
      setMemoryDaemonEnabled(true);
    }
  });

  it('R5-P0-1: releases current-daemon claim on lost claim receipt, listContextEvents error, and failed initial release while protecting other owners', async () => {
    const t0 = Date.now();
    const makeIngestion = (instanceId: string) => new LiveContextIngestion({
      sessionLookup: () => undefined,
      resolveBootstrap: async () => ({ namespace, diagnostics: [] }),
      sourceServerId: 'srv-r5-p1',
      instanceId,
      compressor: makeOkCompressor('## Done\nrecovered after rpc fault'),
    });

    // Case 1: claim succeeded, listContextEvents throws once AND initial release fails once ->
    // same coordinator recovers on next poll across worker DB reopen.
    const tListErr: ContextTargetRef = { namespace, kind: 'session', sessionName: 'deck_cd_r5_listerr' };
    const ing1 = makeIngestion('inst-r5-1');
    await ing1.flushDueTargets(t0); // complete initial orphan recovery
    await ing1.coordinator.ingestEvent({ id: 'evt-r5-1', target: tListErr, eventType: 'assistant.text', content: 'single turn', createdAt: t0 });
    addPendingForceFlushTargets([serializeContextTarget(tListErr)]);

    const client = getContextStoreClient();
    const realRun = client.run.bind(client);
    let failListOnce = true;
    let failReleaseOnce = true;
    const spy1 = vi.spyOn(client, 'run').mockImplementation((op, args, opts) => {
      if (op === 'listContextEvents' && failListOnce) {
        failListOnce = false;
        return Promise.reject(Object.assign(new Error('worker down'), { code: 'context_store_unavailable' }));
      }
      if (op === 'releaseClaimedContextJob' && failReleaseOnce) {
        failReleaseOnce = false;
        return Promise.reject(Object.assign(new Error('release down'), { code: 'context_store_unavailable' }));
      }
      return realRun(op, args, opts);
    });
    await expect(ing1.flushDueTargets(t0 + 1_000)).rejects.toThrow('worker down');
    spy1.mockRestore();

    // Simulate worker DB reopen keeping the SAME coordinator instance.
    resetContextStoreClientForTests();
    resetContextStoreForTests();
    await ing1.flushDueTargets(t0 + 5_000);
    expect(listProcessedProjections(namespace, 'recent_summary', { sessionName: tListErr.sessionName })).toHaveLength(1);
    expect(listPendingForceFlushTargets()).toEqual([]);
    await ing1.flushDueTargets(t0 + 750_000);
    expect(listProcessedProjections(namespace, 'recent_summary', { sessionName: tListErr.sessionName })).toHaveLength(1);

    // Case 2: claim UPDATE actually committed, then RPC threw lost-receipt error ->
    // released conditionally back to pending and recovered on next poll by SAME coordinator.
    const tLostAck: ContextTargetRef = { namespace, kind: 'session', sessionName: 'deck_cd_r5_lostack' };
    await ing1.coordinator.ingestEvent({ id: 'evt-r5-2', target: tLostAck, eventType: 'assistant.text', content: 'lost ack turn', createdAt: t0 + 10_000 });
    addPendingForceFlushTargets([serializeContextTarget(tLostAck)]);
    const client2 = getContextStoreClient();
    const realRun2 = client2.run.bind(client2);
    let loseClaimAckOnce = true;
    const spy2 = vi.spyOn(client2, 'run').mockImplementation(async (op, args, opts) => {
      if (op === 'claimContextJob' && loseClaimAckOnce) {
        loseClaimAckOnce = false;
        await realRun2(op, args, opts); // commit claim in SQLite first
        throw Object.assign(new Error('receipt lost'), { code: 'context_store_indeterminate' });
      }
      return realRun2(op, args, opts);
    });
    await expect(ing1.flushDueTargets(t0 + 10_000)).rejects.toThrow('receipt lost');
    spy2.mockRestore();
    const dbCheck = new DatabaseSync(process.env.IMCODES_CONTEXT_DB_PATH!);
    const row = dbCheck.prepare('SELECT status, claim_owner FROM context_jobs WHERE session_name = ?').get(tLostAck.sessionName) as { status: string; claim_owner: string | null };
    dbCheck.close();
    expect(row.status).toBe('pending');
    expect(row.claim_owner).toBeNull();
    await ing1.flushDueTargets(t0 + 11_000);
    expect(listProcessedProjections(namespace, 'recent_summary', { sessionName: tLostAck.sessionName })).toHaveLength(1);
    expect(listPendingForceFlushTargets()).toEqual([]);

    // Case 3: another owner's claim is NEVER released by conditional cleanup on fault.
    const tOther: ContextTargetRef = { namespace, kind: 'session', sessionName: 'deck_cd_r5_other' };
    const otherJob = enqueueContextJob(tOther, 'materialize_session', 'manual', t0 + 20_000);
    expect(claimContextJob(otherJob.id, t0 + 20_000, 'other-owner:att1')).toBe(true);
    let failClaimNoCommit = true;
    const spy3 = vi.spyOn(client2, 'run').mockImplementation((op, args, opts) => {
      if (op === 'claimContextJob' && failClaimNoCommit) {
        failClaimNoCommit = false;
        return Promise.reject(Object.assign(new Error('indeterminate'), { code: 'context_store_indeterminate' }));
      }
      return realRun2(op, args, opts);
    });
    await expect(ing1.coordinator.materializeTarget(tOther, 'manual', t0 + 20_000)).rejects.toThrow('indeterminate');
    spy3.mockRestore();
    const dbCheck2 = new DatabaseSync(process.env.IMCODES_CONTEXT_DB_PATH!);
    const otherRow = dbCheck2.prepare('SELECT status, claim_owner FROM context_jobs WHERE id = ?').get(otherJob.id) as { status: string; claim_owner: string | null };
    dbCheck2.close();
    expect(otherRow).toEqual({ status: 'running', claim_owner: 'other-owner:att1' });
  });
});
