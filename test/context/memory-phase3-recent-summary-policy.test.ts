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
import { LiveContextIngestion } from '../../src/context/live-context-ingestion.js';
import { setContextModelRuntimeConfig } from '../../src/context/context-model-config.js';
import { replicatePendingProcessedContext } from '../../src/context/processed-context-replication.js';
import {
  ensureContextNamespace,
  getReplicationState,
  getSummaryBucket,
  listContextObservations,
  listProcessedProjections,
  pruneStaleLocalRecentSummaries,
  setReplicationState,
  writeContextObservation,
  writeProcessedProjection,
} from '../../src/store/context-store.js';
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
});
