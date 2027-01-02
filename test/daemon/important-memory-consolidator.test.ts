import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  closeImportantMemoryCacheForTests,
  listCachedImportantMemories,
  upsertCachedImportantMemories,
} from '../../src/context/important-memory-cache.js';
import {
  consumePendingMemoryDelta,
  peekPendingMemoryDelta,
  registerResumedImportantMemorySession,
  resetAllImportantMemoryInjectionStatesForTests,
} from '../../src/context/important-memory-injection.js';
import {
  ImportantMemoryConsolidator,
  classifyLegacyPreferencesPreview,
  shouldTriggerCompactionForScope,
} from '../../src/context/important-memory-consolidator.js';
import { executeImportantMemoryManage } from '../../src/daemon/important-memory-mcp.js';
import {
  handleImportantMemoryCompactionRequest,
  handleImportantMemoryInvalidated,
  registerSilentCompactionRun,
  resetImportantMemorySyncStateForTests,
  runReconcileSyncForAccount,
} from '../../src/daemon/important-memory-sync.js';
import { stringifyForServerSend } from '../../src/daemon/latency-tracer.js';
import { buildMemoryRowFingerprint, IMPORTANT_MEMORY_COMPACTION_WS } from '../../shared/important-memory-compaction.js';
import { renderImportantMemoriesBlock, type ImportantMemoryRecord } from '../../shared/important-memory.js';

function makeRecord(overrides: Partial<ImportantMemoryRecord> & { id: string }): ImportantMemoryRecord {
  return {
    userId: 'u1',
    scopeType: 'project',
    scopeId: 'example/app',
    title: `Mem ${overrides.id}`,
    content: `Content ${overrides.id}`,
    category: 'rule',
    topicKey: null,
    tier: 'always',
    status: 'active',
    locked: false,
    authority: 'agent_inferred',
    expiresAt: null,
    sourceDocId: null,
    sourceDocVersion: null,
    sourceDocSha256: null,
    supersededById: null,
    conflictGroupId: null,
    legacySourceId: null,
    hitCount: 0,
    lastHitAt: null,
    createdAt: 1_000,
    updatedAt: 1_000,
    trashedAt: null,
    ...overrides,
  };
}

describe('daemon important-memory consolidator, correlation & zero-delta compaction', () => {
  let tmpDir: string;
  let dbPath: string;

  beforeEach(() => {
    tmpDir = mkdtempSync(join(tmpdir(), 'im-consolidator-'));
    dbPath = join(tmpDir, 'cache.sqlite');
    resetAllImportantMemoryInjectionStatesForTests();
    resetImportantMemorySyncStateForTests();
  });

  afterEach(() => {
    closeImportantMemoryCacheForTests();
    rmSync(tmpDir, { recursive: true, force: true });
    vi.useRealTimers();
  });

  it('triggers on dirtyCount >= 8, scope soft threshold, or pool always 5500 soft threshold without misfiring on large identity', () => {
    const small = [makeRecord({ id: 'm1', content: 'short' })];
    // Legacy server fallback (no poolAlwaysTokens, no identityTokens).
    expect(shouldTriggerCompactionForScope('project', small, 7, { combinedAlwaysTokens: 5400 })).toBe(false);
    expect(shouldTriggerCompactionForScope('project', small, 1, { combinedAlwaysTokens: 5700 })).toBe(true);
    // Large identity (14k tokens) with small Always Memory pool (923 tokens) MUST NOT misfire!
    expect(shouldTriggerCompactionForScope('project', small, 1, {
      identityTokens: 14_039,
      poolAlwaysTokens: 923,
      combinedAlwaysTokens: 14_962,
    })).toBe(false);
    // Legacy fallback with identityTokens present subtracts identityTokens properly.
    expect(shouldTriggerCompactionForScope('project', small, 1, {
      identityTokens: 14_039,
      combinedAlwaysTokens: 14_962,
    })).toBe(false);
    // Genuine large Always Memory pool (> 5,500) still triggers.
    expect(shouldTriggerCompactionForScope('project', small, 1, {
      identityTokens: 14_039,
      poolAlwaysTokens: 5_600,
      combinedAlwaysTokens: 19_639,
    })).toBe(true);
    expect(shouldTriggerCompactionForScope('project', small, 8)).toBe(true);
    expect(shouldTriggerCompactionForScope('project', [makeRecord({ id: 'm2', content: 'A'.repeat(12_000) })], 1)).toBe(true);
  });

  it('preserves original manual trigger on revision_mismatch retry even below auto threshold', async () => {
    vi.useFakeTimers();
    const m1 = makeRecord({ id: 'm1', title: 'Short', content: 'Value 1' });
    const m2 = makeRecord({ id: 'm2', title: 'Short', content: 'Value 1' });
    const triggersSent: string[] = [];

    const fetchMock = vi.fn(async (url: string, init?: RequestInit) => {
      if (url.includes('/compaction/acquire-lease')) {
        return new Response(JSON.stringify({
          leased: true,
          leaseOwner: 'w1',
          leaseExpiresAt: Date.now() + 90_000,
          baseRevision: 1,
          dirtyCount: 1, // well below auto threshold!
          combinedAlwaysTokens: 50,
          items: [m1, m2],
        }), { status: 200 });
      }
      if (url.includes('/compaction/commit')) {
        const body = JSON.parse(String(init?.body ?? '{}')) as { trigger?: string };
        triggersSent.push(String(body.trigger));
        return new Response(JSON.stringify({ ok: false, conflict: 'revision_mismatch', currentRevision: 2 }), { status: 409 });
      }
      return new Response('{}', { status: 200 });
    });

    const consolidator = new ImportantMemoryConsolidator({
      debounceMs: 50,
      retryBackoffMs: 25,
      dbPath,
      workerId: 'w1',
      fetchImpl: fetchMock as unknown as typeof fetch,
      promptRunner: async () => null,
      resolveEndpoint: async () => ({ workerUrl: 'https://srv.test', serverId: 'srv1', token: 'tok', ownerUserId: 'u1' }),
    });

    const first = await consolidator.runNow('project', 'example/app', 'manual');
    expect(first.status).toBe('revision_mismatch');
    await vi.advanceTimersByTimeAsync(40);
    expect(triggersSent).toEqual(['manual', 'manual']);
    consolidator.cancelAll();
  });

  it('batches >200 items cleanly and keeps pending conflicts untouched', async () => {
    const items = [
      makeRecord({ id: 'c1', title: 'Conflict', content: 'Left', conflictGroupId: 'cg_1' }),
      makeRecord({ id: 'd1', title: 'Dup', content: 'Same' }),
      makeRecord({ id: 'd2', title: 'Dup', content: 'Same' }),
      ...Array.from({ length: 205 }, (_, i) => makeRecord({ id: `k_${i}`, title: `Item ${i}`, content: `Body ${i}` })),
    ];
    let committedActions: Array<{ type: string; sourceIds: string[] }> = [];
    const llmBatchSizes: number[] = [];

    const fetchMock = vi.fn(async (url: string, init?: RequestInit) => {
      if (url.includes('/compaction/acquire-lease')) {
        return new Response(JSON.stringify({
          leased: true,
          leaseOwner: 'w1',
          leaseExpiresAt: Date.now() + 90_000,
          baseRevision: 10,
          dirtyCount: 10,
          items,
        }), { status: 200 });
      }
      if (url.includes('/compaction/commit')) {
        const body = JSON.parse(String(init?.body ?? '{}')) as { actions: Array<{ type: string; sourceIds: string[] }> };
        committedActions = body.actions;
        return new Response(JSON.stringify({
          ok: true,
          newRevision: 11,
          semanticPreserving: true,
          archivedIds: ['d1', 'd2'],
          createdMemories: [makeRecord({ id: 'd_merged', title: 'Dup', content: 'Same' })],
          demotedIds: [],
          flaggedConflictGroups: [],
          run: { id: 'run_big', tokensBefore: 1000, tokensAfter: 990 },
        }), { status: 200 });
      }
      return new Response('{}', { status: 200 });
    });

    const consolidator = new ImportantMemoryConsolidator({
      dbPath,
      workerId: 'w1',
      batchSize: 100,
      fetchImpl: fetchMock as unknown as typeof fetch,
      promptRunner: async ({ userPrompt }) => {
        const m = /Entries \((\d+)\)/.exec(userPrompt);
        llmBatchSizes.push(Number(m?.[1] ?? 0));
        return null; // test deterministic batch fallback
      },
      resolveEndpoint: async () => ({ workerUrl: 'https://srv.test', serverId: 'srv1', token: 'tok', ownerUserId: 'u1' }),
    });

    const res = await consolidator.runNow('project', 'example/app', 'manual');
    expect(res.status).toBe('committed');
    expect(llmBatchSizes).toEqual([100, 100, 5]); // c1 (pending conflict) + 2 globally merged dups excluded from LLM!
    expect(committedActions.filter((a) => a.type === 'merge')).toHaveLength(1);
    expect(committedActions.filter((a) => a.type === 'keep')).toHaveLength(1);
    expect(committedActions.find((a) => a.type === 'keep')?.sourceIds).toContain('c1');
  });

  it('correlates silent compaction by run + final row fingerprint, emits concurrent same-ID edits, filters cold-start seeding, and preserves pending runs on failed sync', async () => {
    const m1 = makeRecord({ id: 'm1', title: 'Old1', content: 'Dup', updatedAt: 100 });
    const m2 = makeRecord({ id: 'm2', title: 'Old2', content: 'Dup', updatedAt: 100 });
    const mergedClean = makeRecord({ id: 'm_merged', title: 'Merged', content: 'Dup', updatedAt: 200 });
    const mergedEdited = makeRecord({ id: 'm_merged', title: 'Merged', content: 'Concurrent edit!', updatedAt: 250 });
    const saved = makeRecord({ id: 'm_saved', title: 'Fresh Web Save', content: 'Must emit delta', updatedAt: 260 });
    upsertCachedImportantMemories([m1, m2], { dbPath });
    registerResumedImportantMemorySession({ sessionId: 'sess_mix', userId: 'u1', projectKey: 'example/app', dbPath });

    // First sync fails (500): pending silent expectation MUST be preserved for retry!
    registerSilentCompactionRun('u1', {
      runId: 'run_mix',
      expectedPostById: new Map([
        [mergedClean.id, { fingerprint: buildMemoryRowFingerprint(mergedClean), updatedAt: mergedClean.updatedAt }],
      ]),
      expectedRemovedIds: new Set(['m1', 'm2']),
    });
    const failRes = await runReconcileSyncForAccount({
      workerUrl: 'https://srv.test',
      serverId: 'srv1',
      token: 'tok',
      userId: 'u1',
      dbPath,
      silentCompaction: true,
      fetchImpl: vi.fn(async () => new Response('boom', { status: 500 })) as unknown as typeof fetch,
    });
    expect(failRes.reconciled).toBe(false);

    // Retry succeeds, AND m_merged was concurrently edited -> fingerprint mismatch -> MUST emit edit delta!
    const okRes = await runReconcileSyncForAccount({
      workerUrl: 'https://srv.test',
      serverId: 'srv1',
      token: 'tok',
      userId: 'u1',
      dbPath,
      silentCompaction: true,
      fetchImpl: vi.fn(async () => new Response(JSON.stringify({
        memories: [mergedEdited, saved],
        revisions: [{ userId: 'u1', scopeType: 'project', scopeId: 'example/app', revision: 4, dirtyCount: 1, updatedAt: Date.now() }],
      }), { status: 200 })) as unknown as typeof fetch,
    });
    expect(okRes.reconciled).toBe(true);
    const deltaText = consumePendingMemoryDelta('sess_mix');
    expect(deltaText).toContain('Fresh Web Save');
    expect(deltaText).toContain('Concurrent edit!');
    expect(deltaText).not.toContain('Old1');
    expect(deltaText).not.toContain('Old2');

    // Empty-cache cold start with matching silent compaction run MUST filter BEFORE seeding baselines!
    resetImportantMemorySyncStateForTests();
    closeImportantMemoryCacheForTests();
    registerResumedImportantMemorySession({ sessionId: 'sess_cold', userId: 'u2', projectKey: 'example/app', dbPath });
    const pureRow = makeRecord({ id: 'm_pure', userId: 'u2', title: 'Pure', content: 'Pure val', updatedAt: 300 });
    registerSilentCompactionRun('u2', {
      runId: 'run_cold',
      expectedPostById: new Map([
        [pureRow.id, { fingerprint: buildMemoryRowFingerprint(pureRow), updatedAt: pureRow.updatedAt }],
      ]),
      expectedRemovedIds: new Set(),
    });
    const coldRes = await runReconcileSyncForAccount({
      workerUrl: 'https://srv.test',
      serverId: 'srv1',
      token: 'tok',
      userId: 'u2',
      dbPath,
      silentCompaction: true,
      fetchImpl: vi.fn(async () => new Response(JSON.stringify({
        memories: [pureRow],
        revisions: [{ userId: 'u2', scopeType: 'project', scopeId: 'example/app', revision: 2, dirtyCount: 0, updatedAt: 300 }],
      }), { status: 200 })) as unknown as typeof fetch,
    });
    expect(coldRes.reconciled).toBe(true);
    expect(coldRes.emittedDeltas).toBe(0);
    expect(peekPendingMemoryDelta('sess_cold')).toEqual({ text: '', upToSeq: 0 });
  });

  it('sends plain objects (never double-serialized strings) through real stringifyForServerSend', async () => {
    const sentPayloads: Array<Record<string, unknown>> = [];
    const fakeServerLink = {
      send: (msg: Record<string, unknown>) => {
        const serialized = stringifyForServerSend(msg, 42);
        sentPayloads.push(JSON.parse(serialized.payload) as Record<string, unknown>);
      },
    };
    await handleImportantMemoryCompactionRequest({
      requestId: 'req_bad_scope',
      op: 'compact_now',
      scopeType: 'bogus_scope',
      scopeId: 'example/app',
    }, fakeServerLink);
    expect(sentPayloads[0]?.type).toBe(IMPORTANT_MEMORY_COMPACTION_WS.RESPONSE);
    expect(sentPayloads[0]?.requestId).toBe('req_bad_scope');
    expect(sentPayloads[0]?.ok).toBe(false);
    expect(sentPayloads[0]?.errorCode).toBe('important_memory_invalid_scope');
    expect(sentPayloads[0]?.['0']).toBeUndefined();

    await handleImportantMemoryCompactionRequest({
      requestId: 'req_unknown',
      op: 'unknown_op',
    }, fakeServerLink);
    expect(sentPayloads[1]?.type).toBe(IMPORTANT_MEMORY_COMPACTION_WS.RESPONSE);
    expect(sentPayloads[1]?.requestId).toBe('req_unknown');
    expect(sentPayloads[1]?.ok).toBe(false);
    expect(sentPayloads[1]?.errorCode).toBe('unknown_op');
  });

  it('merges cross-batch duplicates (#1 and #101) and commits all-keep only when pool exceeds effective always floor/cap', async () => {
    const items: ImportantMemoryRecord[] = [];
    for (let i = 0; i < 105; i += 1) {
      if (i === 0 || i === 100) {
        items.push(makeRecord({ id: `dup_${i}`, title: 'Exact Dup', content: 'Same value 77' }));
      } else {
        items.push(makeRecord({ id: `u_${i}`, title: `Unique ${i}`, content: `Distinct payload ${i}` }));
      }
    }
    let committedActions: Array<{ type: string; sourceIds: string[] }> = [];
    let commitCount = 0;
    const fetchMock = vi.fn(async (url: string, init?: RequestInit) => {
      if (url.includes('/compaction/acquire-lease')) {
        return new Response(JSON.stringify({
          leased: true, leaseOwner: 'w1', leaseExpiresAt: Date.now() + 90_000, baseRevision: 1, dirtyCount: 8,
          items, identityTokens: 25_000, poolAlwaysTokens: 4_500, combinedAlwaysTokens: 29_500,
        }), { status: 200 });
      }
      if (url.includes('/compaction/commit')) {
        commitCount += 1;
        const body = JSON.parse(String(init?.body ?? '{}'));
        committedActions = body.actions;
        return new Response(JSON.stringify({
          ok: true, newRevision: 2, semanticPreserving: false, archivedIds: ['dup_0', 'dup_100'],
          createdMemories: [makeRecord({ id: 'dup_merged', title: 'Exact Dup', content: 'Same value 77' })],
          demotedIds: [], flaggedConflictGroups: [], run: { id: 'run_x' },
        }), { status: 200 });
      }
      return new Response('{}', { status: 200 });
    });

    const consolidator = new ImportantMemoryConsolidator({
      dbPath, workerId: 'w1', batchSize: 50, fetchImpl: fetchMock as unknown as typeof fetch,
      promptRunner: async () => null,
      resolveEndpoint: async () => ({ workerUrl: 'https://srv.test', serverId: 'srv1', token: 'tok', ownerUserId: 'u1' }),
    });
    const res = await consolidator.runNow('project', 'example/app', 'auto');
    expect(res.status).toBe('committed');
    expect(committedActions.some((a) => a.type === 'merge' && a.sourceIds.includes('dup_0') && a.sourceIds.includes('dup_100'))).toBe(true);

    // All-keep over the 4,000 guaranteed floor (pool=4,500, identity=30,000) MUST STILL commit (never skip!)
    const keepOnlyItem = makeRecord({ id: 'k_only', title: 'Keep', content: 'No merge needed' });
    let keepCommitted = false;
    const hardCapFetch = vi.fn(async (url: string) => {
      if (url.includes('/compaction/acquire-lease')) {
        return new Response(JSON.stringify({
          leased: true, leaseOwner: 'w2', leaseExpiresAt: Date.now() + 90_000, baseRevision: 2, dirtyCount: 0,
          items: [keepOnlyItem], identityTokens: 30_000, poolAlwaysTokens: 4_500, combinedAlwaysTokens: 34_500,
        }), { status: 200 });
      }
      if (url.includes('/compaction/commit')) {
        keepCommitted = true;
        return new Response(JSON.stringify({
          ok: true, newRevision: 3, semanticPreserving: false, archivedIds: [], createdMemories: [],
          demotedIds: ['k_only'], flaggedConflictGroups: [], run: { id: 'run_hc' },
        }), { status: 200 });
      }
      return new Response('{}', { status: 200 });
    });
    const hcConsolidator = new ImportantMemoryConsolidator({
      dbPath, workerId: 'w2', fetchImpl: hardCapFetch as unknown as typeof fetch,
      promptRunner: async () => null,
      resolveEndpoint: async () => ({ workerUrl: 'https://srv.test', serverId: 'srv1', token: 'tok', ownerUserId: 'u1' }),
    });
    const hcRes = await hcConsolidator.runNow('project', 'example/app', 'auto');
    expect(hcRes.status).toBe('committed');
    expect(keepCommitted).toBe(true);
    expect(commitCount).toBe(1);

    // Within the 4,000 guaranteed floor (pool=3,500, identity=30,000) MUST skip cleanly (no false demotion loop!)
    let floorSkipCommitted = false;
    const floorFetch = vi.fn(async (url: string) => {
      if (url.includes('/compaction/acquire-lease')) {
        return new Response(JSON.stringify({
          leased: true, leaseOwner: 'w3', leaseExpiresAt: Date.now() + 90_000, baseRevision: 3, dirtyCount: 0,
          items: [keepOnlyItem], identityTokens: 30_000, poolAlwaysTokens: 3_500, combinedAlwaysTokens: 33_500,
        }), { status: 200 });
      }
      if (url.includes('/compaction/commit')) {
        floorSkipCommitted = true;
        return new Response('{}', { status: 200 });
      }
      return new Response('{}', { status: 200 });
    });
    const floorConsolidator = new ImportantMemoryConsolidator({
      dbPath, workerId: 'w3', fetchImpl: floorFetch as unknown as typeof fetch,
      promptRunner: async () => null,
      resolveEndpoint: async () => ({ workerUrl: 'https://srv.test', serverId: 'srv1', token: 'tok', ownerUserId: 'u1' }),
    });
    const floorRes = await floorConsolidator.runNow('project', 'example/app', 'auto');
    expect(floorRes.status).toBe('skipped_below_threshold');
    expect(floorSkipCommitted).toBe(false);
  });

  it('emits ZERO <memory-delta> for pure semantic-preserving compaction and refreshes SQLite cache silently', async () => {
    const old1 = makeRecord({ id: 'm1', title: 'Ports', content: 'SSH 2222' });
    const old2 = makeRecord({ id: 'm2', title: 'Ports', content: 'SSH 2222' });
    const merged = makeRecord({ id: 'm_merged', title: 'Ports', content: 'SSH 2222' });
    upsertCachedImportantMemories([old1, old2], { dbPath });
    registerResumedImportantMemorySession({ sessionId: 'sess_kv', userId: 'u1', projectKey: 'example/app', dbPath });
    const recordDelta = vi.fn(() => 1);

    const fetchMock = vi.fn(async (url: string) => {
      if (url.includes('/compaction/acquire-lease')) {
        return new Response(JSON.stringify({
          leased: true, leaseOwner: 'w1', leaseExpiresAt: Date.now() + 90_000, baseRevision: 5, dirtyCount: 8, items: [old1, old2],
        }), { status: 200 });
      }
      if (url.includes('/compaction/commit')) {
        return new Response(JSON.stringify({
          ok: true, newRevision: 6, semanticPreserving: true, archivedIds: ['m1', 'm2'], createdMemories: [merged], demotedIds: [], flaggedConflictGroups: [], run: { id: 'run_1' },
        }), { status: 200 });
      }
      return new Response('{}', { status: 200 });
    });

    const consolidator = new ImportantMemoryConsolidator({
      dbPath, workerId: 'w1', fetchImpl: fetchMock as unknown as typeof fetch,
      promptRunner: async () => ({
        text: JSON.stringify({ actions: [{ type: 'merge', sourceIds: ['m1', 'm2'], result: { title: 'Ports', content: 'SSH 2222', tier: 'always' }, reason: 'dup' }] }),
      }),
      resolveEndpoint: async () => ({ workerUrl: 'https://srv.test', serverId: 'srv1', token: 'tok', ownerUserId: 'u1' }),
      recordDelta,
    });

    const res = await consolidator.runNow('project', 'example/app', 'auto');
    expect(res.status).toBe('committed');
    expect(res.emittedDeltas).toBe(0);
    expect(recordDelta).not.toHaveBeenCalled();
    expect(peekPendingMemoryDelta('sess_kv')).toEqual({ text: '', upToSeq: 0 });
    expect(listCachedImportantMemories({ userId: 'u1', projectKey: 'example/app', dbPath }).map((r) => r.id)).toEqual(['m_merged']);
  });

  it('classifies legacy preferences via LLM runner with deterministic fallback', async () => {
    const identity = [
      '<!-- IMCODES_PROJECT_PREFERENCES_START -->',
      '- Use English comments.',
      '<!-- IMCODES_PROJECT_PREFERENCES_END -->',
    ].join('\n');
    const llmPreview = await classifyLegacyPreferencesPreview(identity, async () => ({
      text: JSON.stringify({ items: [{ id: 'legacy_pref_0', disposition: 'migrate_memory', suggestedTitle: 'Comments rule', suggestedCategory: 'rule' }] }),
    }));
    expect(llmPreview.classifiedBy).toBe('llm');
    expect(llmPreview.items[0]?.disposition).toBe('migrate_memory');

    const fallbackPreview = await classifyLegacyPreferencesPreview(identity, async () => null);
    expect(fallbackPreview.classifiedBy).toBe('deterministic');
  });

  it('wires Web invalidation to compaction (excluding self) and keeps conflict annotation + MCP contract', async () => {
    expect(() => handleImportantMemoryInvalidated({ action: 'save', scopeType: 'project', scopeId: 'example/app' })).not.toThrow();
    expect(() => handleImportantMemoryInvalidated({ action: 'compact', scopeType: 'project', scopeId: 'example/app', silentCompaction: true })).not.toThrow();

    const rendered = renderImportantMemoriesBlock([
      makeRecord({ id: 'c1', title: 'Region', content: 'eu-west', conflictGroupId: 'cg_123' }),
    ]);
    expect(rendered).toContain('conflict="unresolved"');
    expect(rendered).toContain('conflictGroup="cg_123"');

    const runCompaction = vi.fn(async () => ({
      status: 'committed' as const, scopeType: 'project' as const, scopeId: 'example/app', semanticPreserving: true, emittedDeltas: 0, runId: 'run_42',
    }));
    const ok = await executeImportantMemoryManage({ action: 'compact', scope: 'project', scopeId: 'example/app' }, {
      ownerUserId: 'u1', projectKey: 'example/app', runCompaction,
    });
    expect(ok).toMatchObject({ status: 'ok', compactStatus: 'committed', runId: 'run_42' });
    const forbidden = await executeImportantMemoryManage({ action: 'compact', scope: 'user' }, {
      ownerUserId: 'u1', sharedSession: true, runCompaction,
    });
    expect(forbidden).toMatchObject({ status: 'error', error: 'important_memory_forbidden' });
  });

  it('merges silent compaction runs arriving IN-FLIGHT during an ordinary reconcile fetch (zero delta)', async () => {
    const a = makeRecord({ id: 'inf_a', title: 'Old A', content: 'Dup', updatedAt: 100 });
    const b = makeRecord({ id: 'inf_b', title: 'Old B', content: 'Dup', updatedAt: 100 });
    const c = makeRecord({ id: 'inf_c', title: 'Merged C', content: 'Dup', updatedAt: 200 });
    upsertCachedImportantMemories([a, b], { dbPath });
    registerResumedImportantMemorySession({ sessionId: 'sess_inflight', userId: 'u1', projectKey: 'example/app', dbPath });

    // Simulate silent compaction completing & registering WHILE the first HTTP list fetch is in flight!
    let injected = false;
    const fetchMock = vi.fn(async () => {
      if (!injected) {
        injected = true;
        registerSilentCompactionRun('u1', {
          runId: 'run_inflight',
          expectedPostById: new Map([
            [c.id, { fingerprint: buildMemoryRowFingerprint(c), updatedAt: c.updatedAt }],
          ]),
          expectedRemovedIds: new Set(['inf_a', 'inf_b']),
        });
      }
      return new Response(JSON.stringify({
        memories: [c],
        revisions: [{ userId: 'u1', scopeType: 'project', scopeId: 'example/app', revision: 5, dirtyCount: 0, updatedAt: 200 }],
      }), { status: 200 });
    });

    const res = await runReconcileSyncForAccount({
      workerUrl: 'https://srv.test',
      serverId: 'srv1',
      token: 'tok',
      userId: 'u1',
      dbPath,
      silentCompaction: false,
      fetchImpl: fetchMock as unknown as typeof fetch,
    });
    expect(res.reconciled).toBe(true);
    expect(res.emittedDeltas).toBe(0);
    expect(peekPendingMemoryDelta('sess_inflight')).toEqual({ text: '', upToSeq: 0 });
  });

  it('continues deferred batch #2 skipping threshold check to converge 201 duplicate on_demand pairs (402 -> 201)', async () => {
    let pool: ImportantMemoryRecord[] = [];
    for (let i = 0; i < 201; i += 1) {
      pool.push(makeRecord({ id: `da_${i}`, title: `Pair ${i}`, content: `Val ${i}`, tier: 'on_demand', updatedAt: 1_000 }));
      pool.push(makeRecord({ id: `db_${i}`, title: `Pair ${i}`, content: `Val ${i}`, tier: 'on_demand', updatedAt: 1_000 }));
    }
    let dirty = 8;
    let rev = 1;
    let commits = 0;
    const fetchMock = vi.fn(async (url: string, init?: RequestInit) => {
      if (url.includes('/compaction/acquire-lease')) {
        return new Response(JSON.stringify({
          leased: true, leaseOwner: 'w_cont', leaseExpiresAt: Date.now() + 90_000,
          baseRevision: rev, dirtyCount: dirty, items: pool, combinedAlwaysTokens: 0,
        }), { status: 200 });
      }
      if (url.includes('/compaction/commit')) {
        commits += 1;
        const body = JSON.parse(String(init?.body ?? '{}'));
        const archivedIds: string[] = [];
        const created: ImportantMemoryRecord[] = [];
        const archivedSet = new Set<string>();
        for (const act of body.actions as Array<{ type: string; sourceIds: string[]; result?: { title: string; content: string } }>) {
          if (act.type === 'merge') {
            act.sourceIds.forEach((id) => { archivedSet.add(id); archivedIds.push(id); });
            created.push(makeRecord({
              id: `dm_${commits}_${created.length}`,
              title: act.result!.title,
              content: act.result!.content,
              tier: 'on_demand',
              updatedAt: 2_000 + commits,
            }));
          }
        }
        pool = [...pool.filter((r) => !archivedSet.has(r.id)), ...created];
        dirty = 0;
        rev += 1;
        return new Response(JSON.stringify({
          ok: true, newRevision: rev, semanticPreserving: true, archivedIds,
          createdMemories: created, demotedIds: [], flaggedConflictGroups: [], run: { id: `run_c_${commits}` },
        }), { status: 200 });
      }
      return new Response('{}', { status: 200 });
    });

    const consolidator = new ImportantMemoryConsolidator({
      dbPath, workerId: 'w_cont', fetchImpl: fetchMock as unknown as typeof fetch,
      promptRunner: async () => null,
      resolveEndpoint: async () => ({ workerUrl: 'https://srv.test', serverId: 'srv1', token: 'tok', ownerUserId: 'u1' }),
    });
    const r1 = await consolidator.runNow('project', 'example/app', 'auto');
    expect(r1.status).toBe('committed');
    expect(pool).toHaveLength(202); // 200 merged + 1 deferred pair
    await new Promise((r) => setTimeout(r, 200)); // let continuation timer run
    expect(commits).toBe(2);
    expect(pool).toHaveLength(201); // fully converged!
  });

  it('keeps SQLite intact on failed in-flight run detail and never consumes uncovered runs on stale snapshots', async () => {
    const a = makeRecord({ id: 'ra', title: 'Old A', content: 'Dup', updatedAt: 100 });
    const b = makeRecord({ id: 'rb', title: 'Old B', content: 'Dup', updatedAt: 100 });
    const c = makeRecord({ id: 'rc', title: 'Merged C', content: 'Dup', updatedAt: 200 });
    const d = makeRecord({ id: 'rd', title: 'Fresh Save D', content: 'Keep me', updatedAt: 250 });

    // Case 1: in-flight merge registers while fetch returns stale A+B -> must NOT consume run!
    // Next sync returns C+D -> MUST emit ONLY D (never +C, -A, -B).
    upsertCachedImportantMemories([a, b], { dbPath });
    registerResumedImportantMemorySession({ sessionId: 'sess_stale', userId: 'u1', projectKey: 'example/app', dbPath });
    let listCall = 0;
    const staleFetch = vi.fn(async (url: string) => {
      if (url.includes('/compaction/runs/run_stale')) {
        return new Response(JSON.stringify({
          run: { id: 'run_stale', scopeType: 'project', scopeId: 'example/app', newRevision: 6 },
          beforeSnapshots: [
            { id: 'ra', postStatus: 'superseded' },
            { id: 'rb', postStatus: 'superseded' },
          ],
          afterSnapshots: [
            { id: 'rc', status: 'active', updatedAt: c.updatedAt, fingerprint: buildMemoryRowFingerprint(c) },
          ],
        }), { status: 200 });
      }
      listCall += 1;
      if (listCall === 1) {
        registerSilentCompactionRun('u1', {
          runId: 'run_stale',
          scopeType: 'project',
          scopeId: 'example/app',
          newRevision: 6,
          expectedPostById: new Map([[c.id, { fingerprint: buildMemoryRowFingerprint(c), updatedAt: c.updatedAt }]]),
          expectedRemovedIds: new Set(['ra', 'rb']),
        });
        return new Response(JSON.stringify({
          memories: [a, b],
          revisions: [{ userId: 'u1', scopeType: 'project', scopeId: 'example/app', revision: 5 }],
        }), { status: 200 });
      }
      return new Response(JSON.stringify({
        memories: [c, d],
        revisions: [{ userId: 'u1', scopeType: 'project', scopeId: 'example/app', revision: 7 }],
      }), { status: 200 });
    });
    const rStale = await runReconcileSyncForAccount({
      workerUrl: 'https://srv.test', serverId: 'srv1', token: 'tok', userId: 'u1', dbPath,
      fetchImpl: staleFetch as unknown as typeof fetch,
    });
    expect(rStale.reconciled).toBe(true);
    expect(rStale.emittedDeltas).toBe(1);
    const staleDelta = consumePendingMemoryDelta('sess_stale');
    expect(staleDelta).toContain('Fresh Save D');
    expect(staleDelta).not.toContain('Old A');
    expect(staleDelta).not.toContain('Old B');
    expect(staleDelta).not.toContain('Merged C');

    // Case 2: list returns C+D, but run detail fails (500) during fetch -> SQLite stays A+B!
    // Retry succeeds -> MUST still emit D (never permanently dropped!).
    resetImportantMemorySyncStateForTests();
    closeImportantMemoryCacheForTests();
    upsertCachedImportantMemories([a, b], { dbPath, replaceScope: { userId: 'u1' } });
    registerResumedImportantMemorySession({ sessionId: 'sess_dfail', userId: 'u1', projectKey: 'example/app', dbPath });
    let detailCalls = 0;
    const detailFailFetch = vi.fn(async (url: string) => {
      if (url.includes('/compaction/runs/run_df')) {
        detailCalls += 1;
        if (detailCalls === 1) return new Response('err', { status: 500 });
        return new Response(JSON.stringify({
          run: { id: 'run_df', scopeType: 'project', scopeId: 'example/app', newRevision: 6 },
          beforeSnapshots: [
            { id: 'ra', postStatus: 'superseded' },
            { id: 'rb', postStatus: 'superseded' },
          ],
          afterSnapshots: [
            { id: 'rc', status: 'active', updatedAt: c.updatedAt, fingerprint: buildMemoryRowFingerprint(c) },
          ],
        }), { status: 200 });
      }
      if (detailCalls === 0) {
        registerSilentCompactionRun('u1', { runId: 'run_df' });
      }
      return new Response(JSON.stringify({
        memories: [c, d],
        revisions: [{ userId: 'u1', scopeType: 'project', scopeId: 'example/app', revision: 7 }],
      }), { status: 200 });
    });
    const firstTry = await runReconcileSyncForAccount({
      workerUrl: 'https://srv.test', serverId: 'srv1', token: 'tok', userId: 'u1', dbPath,
      fetchImpl: detailFailFetch as unknown as typeof fetch,
    });
    expect(firstTry.reconciled).toBe(false);
    expect(listCachedImportantMemories({ userId: 'u1', projectKey: 'example/app', dbPath }).map((r) => r.id).sort()).toEqual(['ra', 'rb']);

    const retryTry = await runReconcileSyncForAccount({
      workerUrl: 'https://srv.test', serverId: 'srv1', token: 'tok', userId: 'u1', dbPath,
      fetchImpl: detailFailFetch as unknown as typeof fetch,
    });
    expect(retryTry.reconciled).toBe(true);
    expect(retryTry.emittedDeltas).toBe(1);
    const retryDelta = consumePendingMemoryDelta('sess_dfail');
    expect(retryDelta).toContain('Fresh Save D');
    expect(retryDelta).not.toContain('Merged C');
    expect(retryDelta).not.toContain('Old A');
  });

  it('preserves sharedSession, skipThresholdCheck, and continuationDepth on revision_mismatch retry and MCP compact', async () => {
    const reqBodies: Array<{ url: string; body: Record<string, unknown> }> = [];
    let attempt = 0;
    const item1 = makeRecord({ id: 'sh_1', title: 'Shared', content: 'Rule', tier: 'on_demand' });
    const item2 = makeRecord({ id: 'sh_2', title: 'Shared', content: 'Rule', tier: 'on_demand' });
    const fetchMock = vi.fn(async (url: string, init?: RequestInit) => {
      const body = JSON.parse(String(init?.body ?? '{}')) as Record<string, unknown>;
      reqBodies.push({ url, body });
      if (url.includes('/compaction/acquire-lease')) {
        return new Response(JSON.stringify({
          leased: true, leaseOwner: 'w_sh', leaseExpiresAt: Date.now() + 90_000,
          baseRevision: attempt === 0 ? 1 : 2, dirtyCount: 0, items: [item1, item2], combinedAlwaysTokens: 0,
        }), { status: 200 });
      }
      if (url.includes('/compaction/commit')) {
        attempt += 1;
        if (attempt === 1) {
          return new Response(JSON.stringify({ ok: false, conflict: 'revision_mismatch' }), { status: 409 });
        }
        return new Response(JSON.stringify({
          ok: true, newRevision: 3, semanticPreserving: true, archivedIds: [], createdMemories: [], demotedIds: [], flaggedConflictGroups: [], run: { id: 'run_sh' },
        }), { status: 200 });
      }
      return new Response('{}', { status: 200 });
    });

    const consolidator = new ImportantMemoryConsolidator({
      dbPath, workerId: 'w_sh', retryBackoffMs: 10, fetchImpl: fetchMock as unknown as typeof fetch,
      promptRunner: async () => null,
      resolveEndpoint: async () => ({ workerUrl: 'https://srv.test', serverId: 'srv1', token: 'tok', ownerUserId: 'u1' }),
    });
    const first = await consolidator.runNow('project', 'example/app', 'manual', {
      sharedSession: true,
      skipThresholdCheck: true,
      continuationDepth: 2,
    });
    expect(first.status).toBe('revision_mismatch');
    await new Promise((r) => setTimeout(r, 60));
    expect(attempt).toBe(2);
    // BOTH initial and retry acquire/commit requests must carry sharedSession: true!
    expect(reqBodies.filter((r) => r.url.includes('/acquire-lease') || r.url.includes('/commit')).every((r) => r.body.sharedSession === true)).toBe(true);

    // MCP memory_manage(compact) must forward live sharedSession!
    const runCompaction = vi.fn(async () => ({
      status: 'committed' as const, scopeType: 'project' as const, scopeId: 'example/app', semanticPreserving: true, emittedDeltas: 0,
    }));
    await executeImportantMemoryManage({ action: 'compact', scope: 'project', scopeId: 'example/app' }, {
      sharedSession: true,
      defaultProjectKey: 'example/app',
      runCompaction,
    });
    expect(runCompaction).toHaveBeenCalledWith('project', 'example/app', { sharedSession: true });
  });

  it('catches a second silent compaction run registered DURING the first run-detail GET (zero extra delta)', async () => {
    const a = makeRecord({ id: 'da', title: 'A', content: 'Dup1', updatedAt: 100 });
    const b = makeRecord({ id: 'db', title: 'B', content: 'Dup1', updatedAt: 100 });
    const c = makeRecord({ id: 'dc', title: 'C', content: 'Dup1', updatedAt: 200 });
    const d = makeRecord({ id: 'dd', title: 'D', content: 'Dup2', updatedAt: 100 });
    const e = makeRecord({ id: 'de', title: 'E', content: 'Dup2', updatedAt: 100 });
    const f = makeRecord({ id: 'df', title: 'F', content: 'Dup2', updatedAt: 200 });
    const realSave = makeRecord({ id: 'rs', title: 'RealSave', content: 'Must deliver once', updatedAt: 250 });

    upsertCachedImportantMemories([a, b, d, e], { dbPath, replaceScope: { userId: 'u1' } });
    registerResumedImportantMemorySession({ sessionId: 'sess_r6', userId: 'u1', projectKey: 'example/app', dbPath });
    registerSilentCompactionRun('u1', { runId: 'r1' });

    let injectedR2 = false;
    const fetchMock = vi.fn(async (url: string) => {
      if (url.includes('/compaction/runs/r1')) {
        if (!injectedR2) {
          injectedR2 = true;
          registerSilentCompactionRun('u1', { runId: 'r2' });
        }
        return new Response(JSON.stringify({
          run: { id: 'r1', scopeType: 'project', scopeId: 'example/app', newRevision: 2 },
          beforeSnapshots: [{ id: 'da', postStatus: 'superseded' }, { id: 'db', postStatus: 'superseded' }],
          afterSnapshots: [{ id: 'dc', status: 'active', updatedAt: c.updatedAt, fingerprint: buildMemoryRowFingerprint(c) }],
        }), { status: 200 });
      }
      if (url.includes('/compaction/runs/r2')) {
        return new Response(JSON.stringify({
          run: { id: 'r2', scopeType: 'project', scopeId: 'example/app', newRevision: 3 },
          beforeSnapshots: [{ id: 'dd', postStatus: 'superseded' }, { id: 'de', postStatus: 'superseded' }],
          afterSnapshots: [{ id: 'df', status: 'active', updatedAt: f.updatedAt, fingerprint: buildMemoryRowFingerprint(f) }],
        }), { status: 200 });
      }
      return new Response(JSON.stringify({
        memories: [c, f, realSave],
        revisions: [{ userId: 'u1', scopeType: 'project', scopeId: 'example/app', revision: 4 }],
      }), { status: 200 });
    });

    const r1 = await runReconcileSyncForAccount({
      workerUrl: 'https://srv.test', serverId: 'srv1', token: 'tok', userId: 'u1', dbPath,
      fetchImpl: fetchMock as unknown as typeof fetch,
    });
    expect(r1.reconciled).toBe(true);
    expect(r1.emittedDeltas).toBe(1);
    const delta1 = consumePendingMemoryDelta('sess_r6');
    expect(delta1).toContain('RealSave');
    expect(delta1).not.toContain('C');
    expect(delta1).not.toContain('F');
    expect(delta1).not.toContain('D');
    expect(delta1).not.toContain('E');

    const r2 = await runReconcileSyncForAccount({
      workerUrl: 'https://srv.test', serverId: 'srv1', token: 'tok', userId: 'u1', dbPath,
      fetchImpl: fetchMock as unknown as typeof fetch,
    });
    expect(r2.reconciled).toBe(true);
    expect(r2.emittedDeltas).toBe(0);
  });
});
