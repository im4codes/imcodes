import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  closeImportantMemoryCacheForTests,
  getLegacyImportWatermark,
  listCachedImportantMemories,
  removeCachedImportantMemory,
  searchCachedImportantMemories,
  setLegacyImportWatermark,
  syncImportantMemoriesFromServer,
  upsertCachedImportantMemories,
} from '../../src/context/important-memory-cache.js';
import {
  ackPendingMemoryDelta,
  buildImportantMemoryPrefixForFreshStart,
  consumePendingMemoryDelta,
  getSessionImportantMemorySnapshot,
  peekPendingMemoryDelta,
  recordImportantMemoryMutationDelta,
  registerResumedImportantMemorySession,
  resetAllImportantMemoryInjectionStatesForTests,
} from '../../src/context/important-memory-injection.js';
import { runOneTimeLegacyObservationImport } from '../../src/context/important-memory-legacy-import.js';
import { executeImportantMemoryManage } from '../../src/daemon/important-memory-mcp.js';
import {
  handleImportantMemoryMutationNotice,
  resetImportantMemorySyncStateForTests,
  runReconcileSyncForAccount,
  triggerAuthenticatedAccountMemorySyncAndImport,
} from '../../src/daemon/important-memory-sync.js';
import { onAuthenticatedCapabilityOwnerReady, setCapabilityAuthority } from '../../src/capability/capability-authorization.js';
import { buildProviderContextPayload } from '../../src/agent/transport-runtime-assembly.js';
import type { TransportProvider } from '../../src/agent/transport-provider.js';
import {
  IMPORTANT_MEMORY_DELTA_MAX_TOKENS,
  IMPORTANT_MEMORY_LEGACY_IMPORT_VERSION,
  estimateMemoryTokens,
  renderImportantMemoriesBlock,
  renderMemoryDeltaBlock,
  type ImportantMemoryReceiptPayload,
  type ImportantMemoryRecord,
} from '../../shared/important-memory.js';

function makeRecord(overrides: Partial<ImportantMemoryRecord> & { id: string }): ImportantMemoryRecord {
  return {
    userId: 'u1',
    scopeType: 'project',
    scopeId: 'repo/a',
    title: `Mem ${overrides.id}`,
    content: `Content for ${overrides.id}`,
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
    updatedAt: 2_000,
    trashedAt: null,
    ...overrides,
  };
}

describe('daemon important-memory runtime', () => {
  let tempDir: string;
  let dbPath: string;

  beforeEach(() => {
    tempDir = mkdtempSync(join(tmpdir(), 'imcodes-im-test-'));
    dbPath = join(tempDir, 'important-memories-cache.sqlite');
    resetAllImportantMemoryInjectionStatesForTests();
    resetImportantMemorySyncStateForTests();
  });

  afterEach(() => {
    closeImportantMemoryCacheForTests();
    rmSync(tempDir, { recursive: true, force: true });
  });

  it('caches records in SQLite, excludes user scope in shared sessions, reconciles multi-page sync, and boosts on_demand search hits', async () => {
    const userPriv = makeRecord({ id: 'u-priv', scopeType: 'user', scopeId: '', title: 'Private token rule', content: 'secret pref' });
    const stale = makeRecord({ id: 'p-stale', title: 'Old deleted rule', content: 'should be evicted on full sync' });
    const projOnDemand = makeRecord({ id: 'p-od', tier: 'on_demand', title: 'Deploy checklist', content: 'verify migrations before rollout', locked: true });
    const projAlways = makeRecord({ id: 'p-al', tier: 'always', title: 'Deploy checklist basic', content: 'verify migrations' });

    upsertCachedImportantMemories([userPriv, stale, projOnDemand, projAlways], { dbPath });

    const shared = listCachedImportantMemories({ userId: 'u1', projectKey: 'repo/a', sharedSession: true, dbPath });
    expect(shared.some((r) => r.scopeType === 'user')).toBe(false);
    expect(shared.map((r) => r.id).sort()).toEqual(['p-al', 'p-od', 'p-stale']);

    const hits = searchCachedImportantMemories({ query: 'deploy checklist', userId: 'u1', projectKey: 'repo/a', dbPath });
    expect(hits[0]?.record.id).toBe('p-od');

    // Full-page sync evicts deleted/superseded row `p-stale`.
    const syncFetch = vi.fn(async () => new Response(JSON.stringify({
      memories: [userPriv, projOnDemand, projAlways],
      hasMore: false,
      nextOffset: null,
    }), { status: 200 }));
    await syncImportantMemoriesFromServer({
      workerUrl: 'https://server.test',
      serverId: 'srv-1',
      token: 'tok',
      userId: 'u1',
      projectKey: 'repo/a',
      sharedSession: false,
      dbPath,
      fetchImpl: syncFetch as unknown as typeof fetch,
    });
    const afterSync = listCachedImportantMemories({ userId: 'u1', projectKey: 'repo/a', dbPath });
    expect(afterSync.map((r) => r.id)).not.toContain('p-stale');

    // Offline fallback on server error retains cached rows cleanly.
    const offline = await syncImportantMemoriesFromServer({
      workerUrl: 'https://example.invalid',
      serverId: 'srv-1',
      token: 'tok',
      userId: 'u1',
      projectKey: 'repo/a',
      sharedSession: true,
      dbPath,
      fetchImpl: vi.fn().mockRejectedValue(new Error('network down')) as unknown as typeof fetch,
    });
    expect(offline.some((r) => r.scopeType === 'user')).toBe(false);
    expect(offline.map((r) => r.id).sort()).toEqual(['p-al', 'p-od']);

    removeCachedImportantMemory('p-al', { dbPath });
    expect(listCachedImportantMemories({ userId: 'u1', projectKey: 'repo/a', dbPath }).map((r) => r.id)).not.toContain('p-al');
  });

  it('keeps stable prefix immutable, supports peek/ack delta retry without losing concurrent mutations, and isolates owners', () => {
    upsertCachedImportantMemories([
      makeRecord({ id: 'base-1', userId: 'u1', title: 'Base Rule', content: 'Keep prefix stable' }),
      makeRecord({ id: 'user-1', userId: 'u1', scopeType: 'user', scopeId: '', title: 'Private u1', content: 'Never leak' }),
      makeRecord({ id: 'user-2', userId: 'u2', scopeType: 'user', scopeId: '', title: 'Private u2', content: 'Other user' }),
    ], { dbPath });

    // Missing userId fails closed and never injects user-private memories.
    const noUserPrefix = buildImportantMemoryPrefixForFreshStart({
      sessionId: 'deck_no_user',
      reason: 'session_start',
      projectKey: 'repo/a',
      dbPath,
    });
    expect(noUserPrefix.prefixText).not.toContain('Private u1');
    expect(noUserPrefix.prefixText).not.toContain('Private u2');

    const prefix = buildImportantMemoryPrefixForFreshStart({
      sessionId: 'deck_test_main',
      reason: 'session_start',
      userId: 'u1',
      projectKey: 'repo/a',
      sharedSession: false,
      dbPath,
    });
    expect(prefix.prefixText).toContain('Base Rule');
    expect(prefix.prefixText).toContain('Private u1');
    expect(prefix.prefixText).not.toContain('Private u2');

    // Cross-user mutation delta must NOT reach u1 session.
    expect(recordImportantMemoryMutationDelta({
      id: 'user-2',
      change: 'updated',
      scopeType: 'user',
      scopeId: '',
      tier: 'always',
      title: 'Private u2',
      content: 'Leak attempt',
    }, { ownerUserId: 'u2' })).toBe(0);

    // Same-owner mutation queues seq=1.
    expect(recordImportantMemoryMutationDelta({
      id: 'proj-2',
      change: 'added',
      scopeType: 'project',
      scopeId: 'repo/a',
      tier: 'always',
      title: 'New Rule 1',
      content: 'First delta',
    }, { ownerUserId: 'u1' })).toBe(1);

    const snapBefore = getSessionImportantMemorySnapshot('deck_test_main');
    expect(snapBefore?.prefixHash).toBe(prefix.prefixHash);

    // Peek is non-destructive so failed send retries cleanly.
    const peek1 = peekPendingMemoryDelta('deck_test_main', { userId: 'u1' });
    expect(peek1.text).toContain('New Rule 1');
    expect(peek1.upToSeq).toBe(1);
    expect(peekPendingMemoryDelta('deck_test_main', { userId: 'u1' }).text).toContain('New Rule 1');

    // Concurrent mutation seq=2 arrives while seq=1 is in flight.
    recordImportantMemoryMutationDelta({
      id: 'proj-3',
      change: 'added',
      scopeType: 'project',
      scopeId: 'repo/a',
      tier: 'always',
      title: 'New Rule 2',
      content: 'Second delta',
    }, { ownerUserId: 'u1' });

    // Acking seq=1 removes seq=1 but preserves seq=2 for the next turn.
    ackPendingMemoryDelta('deck_test_main', peek1.upToSeq);
    const peek2 = peekPendingMemoryDelta('deck_test_main', { userId: 'u1' });
    expect(peek2.text).not.toContain('New Rule 1');
    expect(peek2.text).toContain('New Rule 2');

    // Legacy consume helper still drains cleanly.
    expect(consumePendingMemoryDelta('deck_test_main')).toContain('New Rule 2');
    expect(consumePendingMemoryDelta('deck_test_main')).toBe('');
  });

  it('respects 4k independent floor for large identity tokens and bounds rendered locked items without losing them', () => {
    const hugeIdentity = 'I'.repeat(88_000); // ~22,000 tokens
    const lockedBig = makeRecord({ id: 'lock-1', locked: true, title: 'Locked Constitution', content: 'L'.repeat(16_000) });
    const unlocked = makeRecord({ id: 'norm-1', locked: false, title: 'Unlocked Note', content: 'U'.repeat(2_000) });
    upsertCachedImportantMemories([lockedBig, unlocked], { dbPath });

    const prefix = buildImportantMemoryPrefixForFreshStart({
      sessionId: 'deck_budget',
      reason: 'compact',
      identityText: hugeIdentity,
      userId: 'u1',
      projectKey: 'repo/a',
      dbPath,
    });
    expect(prefix.includedIds).toContain('lock-1');
    expect(prefix.budgetTokens).toBe(4_000);
    expect(prefix.usedTokens).toBeLessThanOrEqual(prefix.budgetTokens);
    expect(prefix.prefixText).toContain('Locked Constitution');
  });

  it('paginates legacy observation import past 2000 rows, retries old watermark, uses canonical projectKey, and tracks duplicates vs rejected', async () => {
    const oldKey = 'legacy_observations_import_done';
    setLegacyImportWatermark('done', oldKey, dbPath);

    const capturedBodies: Array<{ items: Array<Record<string, unknown>> }> = [];
    const fetchMock = vi.fn(async (_url: string, init?: RequestInit) => {
      const body = JSON.parse(String(init?.body ?? '{}')) as { items: Array<Record<string, unknown>> };
      capturedBodies.push(body);
      return new Response(JSON.stringify({
        imported: body.items.length,
        duplicates: 0,
        rejected: 0,
        skipped: 0,
        rejectedItems: [],
        affectedScopes: ['repo/a'],
      }), { status: 200 });
    });

    const nsMap = new Map([['ns-1', 'repo/a']]);
    const obs = Array.from({ length: 2005 }, (_, i) => ({
      id: `obs-${i + 1}`,
      namespaceId: 'ns-1',
      scope: 'project_shared' as const,
      class: 'durable_fact' as const,
      origin: 'agent' as const,
      fingerprint: `fp-${i + 1}`,
      content: { summary: `Obs ${i + 1}`, content: i === 0 ? 'X'.repeat(12_000) : `Body ${i + 1}` },
      textHash: `h-${i + 1}`,
      sourceEventIds: [],
      hitCount: 0,
      state: 'active' as const,
      createdAt: 100 + i,
      updatedAt: 100 + i,
    }));

    const res1 = await runOneTimeLegacyObservationImport({
      workerUrl: 'https://server.test',
      serverId: 'srv-1',
      token: 'tok',
      userId: 'u1',
      fetchImpl: fetchMock as unknown as typeof fetch,
      dbPath,
      observationsOverride: obs,
      projectKeyByNamespaceId: nsMap,
    });
    expect(res1).toMatchObject({ skipped: false, totalFound: 2005, imported: 2005, duplicates: 0, rejected: 0, failedBatches: 0 });
    expect(capturedBodies[0]?.items[0]?.projectKey).toBe('repo/a');
    expect(capturedBodies[0]?.items[0]?.scopeId).toBeUndefined();
    expect(String(capturedBodies[0]?.items[0]?.content).length).toBeGreaterThanOrEqual(12_000);
    expect(getLegacyImportWatermark(`legacy_observations_import_${IMPORTANT_MEMORY_LEGACY_IMPORT_VERSION}:u1:srv-1`, dbPath)).toBe('done');

    // Second run skips immediately under versioned watermark.
    const res2 = await runOneTimeLegacyObservationImport({
      workerUrl: 'https://server.test',
      serverId: 'srv-1',
      token: 'tok',
      userId: 'u1',
      fetchImpl: fetchMock as unknown as typeof fetch,
      dbPath,
      observationsOverride: obs,
      projectKeyByNamespaceId: nsMap,
    });
    expect(res2.skipped).toBe(true);

    // Rejected items must NOT mark watermark done.
    const rejectFetch = vi.fn(async () => new Response(JSON.stringify({
      imported: 0,
      duplicates: 0,
      rejected: 1,
      skipped: 1,
      rejectedItems: [{ legacySourceId: 'obs-bad', reason: 'missing_project_key' }],
      affectedScopes: [],
    }), { status: 200 }));
    const resReject = await runOneTimeLegacyObservationImport({
      workerUrl: 'https://server.test',
      serverId: 'srv-reject',
      token: 'tok',
      userId: 'u1',
      fetchImpl: rejectFetch as unknown as typeof fetch,
      dbPath,
      observationsOverride: [obs[0]!],
      projectKeyByNamespaceId: nsMap,
    });
    expect(resReject.rejected).toBe(1);
    expect(getLegacyImportWatermark(`legacy_observations_import_${IMPORTANT_MEMORY_LEGACY_IMPORT_VERSION}:u1:srv-reject`, dbPath)).toBeNull();
  });

  it('resolves live sharedSession per call, evicts supersededIds, routes delete/restore through notifyDaemonMutation, and handles compact stub', async () => {
    const receipts: ImportantMemoryReceiptPayload[] = [];
    const daemonNotices: Array<Record<string, unknown>> = [];
    const saved = makeRecord({ id: 'm-new', scopeType: 'user', scopeId: '', title: 'Global Rule', content: 'Prefer query serverId' });
    const oldSuperseded = makeRecord({ id: 'm-old', scopeType: 'user', scopeId: '', title: 'Old Global', content: 'stale' });
    upsertCachedImportantMemories([oldSuperseded], { dbPath });

    let liveIsShared = false;
    const fetchMock = vi.fn(async (_url: string, init?: RequestInit) => {
      if (init?.method === 'DELETE') {
        return new Response(JSON.stringify({ memory: saved, revision: 2 }), { status: 200 });
      }
      if (init?.method === 'POST' && String(_url).includes('/restore')) {
        return new Response(JSON.stringify({ memory: saved, revision: 3 }), { status: 200 });
      }
      return new Response(JSON.stringify({ memory: saved, supersededIds: ['m-old'], revision: 1 }), { status: 201 });
    });

    const opts = {
      endpoint: { serverId: 'srv-1', workerUrl: 'https://server.test', token: 'tok' },
      fetchImpl: fetchMock as unknown as typeof fetch,
      callerSessionName: 'deck_test_main',
      defaultProjectKey: 'repo/a',
      dbPath,
      resolveCallContext: async () => ({ sharedSession: liveIsShared, userId: 'u1', defaultProjectKey: 'repo/a' }),
      notifyDaemonMutation: (payload: Record<string, unknown>) => {
        daemonNotices.push(payload);
        if (payload.receipt) receipts.push(payload.receipt as ImportantMemoryReceiptPayload);
      },
    };

    // Owner turn succeeds on user scope and evicts superseded row from cache.
    const ownerSave = await executeImportantMemoryManage({ action: 'save', scope: 'user', title: 'Global Rule', content: 'Prefer query serverId' }, opts);
    expect(ownerSave.status).toBe('ok');
    expect(listCachedImportantMemories({ userId: 'u1', dbPath }).map((r) => r.id)).not.toContain('m-old');

    // Participant turn on the SAME registered client is blocked from user scope.
    liveIsShared = true;
    const partSave = await executeImportantMemoryManage({ action: 'save', scope: 'user', title: 'Leak', content: 'No' }, opts);
    expect(partSave.status).toBe('error');

    // Back to owner turn: delete and restore both flow through notifyDaemonMutation.
    liveIsShared = false;
    const delRes = await executeImportantMemoryManage({ action: 'delete', id: 'm-new' }, opts);
    expect(delRes.status).toBe('ok');
    const restoreRes = await executeImportantMemoryManage({ action: 'restore', id: 'm-new' }, opts);
    expect(restoreRes.status).toBe('ok');
    expect(daemonNotices).toHaveLength(3);
    expect(receipts.map((r) => r.operation)).toEqual(['save', 'delete', 'restore']);

    const hookRes = handleImportantMemoryMutationNotice({
      sessionName: 'deck_test_main',
      ownerUserId: 'u1',
      delta: { change: 'updated', id: 'm-new', scopeType: 'project', scopeId: 'repo/a', tier: 'always', title: 'Hook', locked: false },
    });
    expect(typeof hookRes.queuedDeltaCount).toBe('number');

    const compactRes = await executeImportantMemoryManage({ action: 'compact' }, { dbPath });
    expect(compactRes).toMatchObject({ status: 'ok', action: 'compact', queued: false });
  });

  it('closes Round 2 P0 classes: dual-account shared isolation, empty-set clear, reconcile diff deltas, resumed session dedup, inactive legacy skip, and hard 10k cap', async () => {
    // P0 #1: Same project, two accounts (u1, u2), sharedSession=true MUST filter userId AND exclude user scope.
    upsertCachedImportantMemories([
      makeRecord({ id: 'u1-priv', userId: 'u1', scopeType: 'user', scopeId: '', title: 'u1 private' }),
      makeRecord({ id: 'u1-proj', userId: 'u1', scopeType: 'project', scopeId: 'repo/shared', title: 'u1 shared proj' }),
      makeRecord({ id: 'u2-proj', userId: 'u2', scopeType: 'project', scopeId: 'repo/shared', title: 'u2 shared proj' }),
    ], { dbPath });
    expect(listCachedImportantMemories({ userId: 'u1', projectKey: 'repo/shared', sharedSession: true, dbPath }).map((r) => r.id)).toEqual(['u1-proj']);
    expect(listCachedImportantMemories({ projectKey: 'repo/shared', sharedSession: true, dbPath })).toEqual([]);

    // P0 #5: Resumed session registers baseline without prefix; duplicate hook/reconcile deltas dedup BEFORE & AFTER ack.
    registerResumedImportantMemorySession({
      sessionId: 'deck_resumed_u1',
      userId: 'u1',
      projectKey: 'repo/shared',
      sharedSession: true,
      dbPath,
    });
    expect(getSessionImportantMemorySnapshot('deck_resumed_u1')?.lastReason).toBe('resumed');

    // Missing ownerUserId MUST queue 0 deltas.
    expect(recordImportantMemoryMutationDelta({
      id: 'u1-proj', change: 'updated', scopeType: 'project', scopeId: 'repo/shared', tier: 'always', title: 'no owner',
    })).toBe(0);

    // P0 #4 & #5: Empty cloud response clears ONLY u1 cache (leaves u2 untouched) and emits `removed` delta once.
    const emptyFetch = vi.fn(async () => new Response(JSON.stringify({ memories: [], hasMore: false, nextOffset: null }), { status: 200 }));
    const recon1 = await runReconcileSyncForAccount({
      workerUrl: 'https://server.test',
      serverId: 'srv-1',
      token: 'tok',
      userId: 'u1',
      fetchImpl: emptyFetch as unknown as typeof fetch,
      dbPath,
    });
    expect(recon1.reconciled).toBe(true);
    expect(listCachedImportantMemories({ userId: 'u1', projectKey: 'repo/shared', dbPath })).toEqual([]);
    expect(listCachedImportantMemories({ userId: 'u2', projectKey: 'repo/shared', dbPath }).map((r) => r.id)).toEqual(['u2-proj']);

    const peekAfterEmpty = peekPendingMemoryDelta('deck_resumed_u1', { userId: 'u1', sharedSession: true });
    expect(peekAfterEmpty.text).toContain('removed');
    expect(peekAfterEmpty.text).toContain('u1 shared proj');
    ackPendingMemoryDelta('deck_resumed_u1', peekAfterEmpty.upToSeq);

    // Replaying exact same removed delta after ACK MUST be deduped (0 queued).
    const replayCount = recordImportantMemoryMutationDelta({
      id: 'u1-proj', change: 'removed', scopeType: 'project', scopeId: 'repo/shared', tier: 'always', title: 'u1 shared proj', locked: false, updatedAt: 2_000,
    }, { ownerUserId: 'u1' });
    expect(replayCount).toBe(0);

    // P0 #2: Legacy import skips when userId missing; skips rejected/superseded; refuses watermark done on unmapped active row.
    const noUserImport = await runOneTimeLegacyObservationImport({
      workerUrl: 'https://server.test', serverId: 'srv-1', token: 'tok', dbPath,
      observationsOverride: [],
      projectKeyByNamespaceId: new Map(),
    });
    expect(noUserImport.skipped).toBe(true);

    const mixedObs = [
      {
        id: 'obs-rej', namespaceId: 'ns-a', scope: 'project_shared' as const, class: 'durable_fact' as const, origin: 'agent' as const,
        fingerprint: 'fp-r', content: { summary: 'Rejected', content: 'skip me' }, textHash: 'h', sourceEventIds: [], hitCount: 0,
        state: 'rejected' as const, createdAt: 1, updatedAt: 1,
      },
      {
        id: 'obs-unmapped', namespaceId: 'ns-missing', scope: 'project_shared' as const, class: 'durable_fact' as const, origin: 'agent' as const,
        fingerprint: 'fp-u', content: { summary: 'Unmapped', content: 'keep pending' }, textHash: 'h2', sourceEventIds: [], hitCount: 0,
        state: 'active' as const, createdAt: 2, updatedAt: 2,
      },
    ];
    const mixedRes = await runOneTimeLegacyObservationImport({
      workerUrl: 'https://server.test', serverId: 'srv-mix', token: 'tok', userId: 'u1', dbPath,
      observationsOverride: mixedObs,
      projectKeyByNamespaceId: new Map([['ns-a', 'repo/a']]),
    });
    expect(mixedRes.skippedInactive).toBe(1);
    expect(mixedRes.unmappedActive).toBe(1);
    expect(getLegacyImportWatermark(`legacy_observations_import_${IMPORTANT_MEMORY_LEGACY_IMPORT_VERSION}:u1:srv-mix`, dbPath)).toBeNull();

    // P0 #7: Hard cap even for 10 locked items with 200-char titles, and empty string when maxTokens <= 0.
    const lockedMany = Array.from({ length: 10 }, (_, idx) => makeRecord({
      id: `lock-${idx}`,
      locked: true,
      title: `LockedTitle-${idx}-${'T'.repeat(200)}`,
      content: 'C'.repeat(400),
    }));
    expect(renderImportantMemoriesBlock(lockedMany, { maxTokens: 0 })).toBe('');
    const capped = renderImportantMemoriesBlock(lockedMany, { maxTokens: 120 });
    expect(estimateMemoryTokens(capped)).toBeLessThanOrEqual(120);

    // P0 #6: suppressImportantMemory keeps control/slash/incognito turns clean and preserves pending delta for the next ordinary turn.
    recordImportantMemoryMutationDelta({
      id: 'ctrl-delta',
      change: 'added',
      scopeType: 'project',
      scopeId: 'repo/shared',
      tier: 'always',
      title: 'Keep For Normal Turn',
      content: 'Must not leak into /compact or incognito',
      updatedAt: 9_999,
    }, { ownerUserId: 'u1' });
    const fakeProvider = {
      id: 'test-provider',
      capabilities: { contextSupport: 'full-normalized-context-injection' },
    } as unknown as TransportProvider;
    const suppressedPayload = buildProviderContextPayload(fakeProvider, {
      userMessage: '/compact',
      sessionIdentity: { sessionName: 'deck_resumed_u1', label: 'Main' },
      namespace: { scope: 'personal', projectId: 'repo/shared', userId: 'u1' },
      suppressImportantMemory: true,
    });
    expect(suppressedPayload.messagePreamble ?? '').not.toContain('<memory-delta>');
    expect(suppressedPayload.pendingMemoryDeltaUpToSeq ?? 0).toBe(0);

    const normalPayload = buildProviderContextPayload(fakeProvider, {
      userMessage: 'continue',
      sessionIdentity: { sessionName: 'deck_resumed_u1', label: 'Main' },
      namespace: { scope: 'personal', projectId: 'repo/shared', userId: 'u1' },
    });
    expect(normalPayload.messagePreamble ?? '').toContain('Keep For Normal Turn');
    expect(normalPayload.pendingMemoryDeltaUpToSeq ?? 0).toBeGreaterThan(0);
  });

  it('closes Round 3 P0 classes: late auth-ready import, silent cold-cache baseline hydration, compact capped on_demand deltas, and cross-scope move revocation', async () => {
    // P0 #1: Late auth frame triggers coalesced import once for that owner.
    const importCalls: string[] = [];
    const unsubscribe = onAuthenticatedCapabilityOwnerReady((ownerId, authServerId) => {
      if (authServerId !== 'srv-late-auth') return;
      void triggerAuthenticatedAccountMemorySyncAndImport({
        workerUrl: 'https://server.test',
        serverId: authServerId,
        token: 'tok',
        userId: ownerId,
        delayMs: 10_000,
        runImport: async ({ userId }) => {
          importCalls.push(userId);
          await new Promise((r) => setTimeout(r, 10));
        },
      });
    });
    try {
      expect(setCapabilityAuthority('u-auth', 'srv-late-auth', 1, [], [])).toBe(true);
      // Concurrent trigger while first flight is active coalesces cleanly.
      await Promise.all([
        triggerAuthenticatedAccountMemorySyncAndImport({
          workerUrl: 'https://server.test',
          serverId: 'srv-late-auth',
          token: 'tok',
          userId: 'u-auth',
          delayMs: 10_000,
          runImport: async ({ userId }) => {
            importCalls.push(userId);
            await new Promise((r) => setTimeout(r, 10));
          },
        }),
      ]);
      expect(importCalls).toEqual(['u-auth']);
    } finally {
      unsubscribe();
    }

    // P0 #4: Cold empty cache + resumed session + 40 historical on_demand rows emits ZERO deltas.
    resetAllImportantMemoryInjectionStatesForTests();
    resetImportantMemorySyncStateForTests();
    const fortyHistorical = Array.from({ length: 40 }, (_, i) => makeRecord({
      id: `hist-${i}`,
      userId: 'u-cold',
      scopeType: 'project',
      scopeId: 'repo/app',
      tier: 'on_demand',
      title: `Historical ${i}`,
      content: 'H'.repeat(8_000),
      updatedAt: 1_000 + i,
    }));
    registerResumedImportantMemorySession({
      sessionId: 'deck_cold_app',
      userId: 'u-cold',
      projectKey: 'repo/app',
      dbPath,
    });
    const hydrateRes = await runReconcileSyncForAccount({
      workerUrl: 'https://server.test',
      serverId: 'srv-1',
      token: 'tok',
      userId: 'u-cold',
      dbPath,
      fetchImpl: async () => new Response(JSON.stringify({ memories: fortyHistorical, hasMore: false, nextOffset: null }), {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      }),
    });
    expect(hydrateRes.reconciled).toBe(true);
    expect(hydrateRes.emittedDeltas).toBe(0);
    expect(peekPendingMemoryDelta('deck_cold_app', { userId: 'u-cold' }).text).toBe('');

    // Compact & hard-capped on_demand delta rendering (no 321KB dump).
    const compactDelta = renderMemoryDeltaBlock(fortyHistorical.map((r) => ({
      id: r.id,
      change: 'updated' as const,
      scopeType: r.scopeType,
      scopeId: r.scopeId,
      tier: r.tier,
      title: r.title,
      content: r.content,
    })));
    expect(compactDelta).not.toContain('HHHHHH');
    expect(estimateMemoryTokens(compactDelta)).toBeLessThanOrEqual(IMPORTANT_MEMORY_DELTA_MAX_TOKENS);

    // P0 #5: Scope move repo/app -> repo/other revokes from repo/app and adds to repo/other.
    registerResumedImportantMemorySession({
      sessionId: 'deck_cold_other',
      userId: 'u-cold',
      projectKey: 'repo/other',
      dbPath,
    });
    registerResumedImportantMemorySession({
      sessionId: 'deck_cold_shared',
      userId: 'u-cold',
      projectKey: 'repo/app',
      sharedSession: true,
      dbPath,
    });
    const movedList = fortyHistorical.map((r) => (
      r.id === 'hist-0'
        ? { ...r, scopeId: 'repo/other', updatedAt: 9_000 }
        : r
    ));
    await runReconcileSyncForAccount({
      workerUrl: 'https://server.test',
      serverId: 'srv-1',
      token: 'tok',
      userId: 'u-cold',
      dbPath,
      fetchImpl: async () => new Response(JSON.stringify({ memories: movedList, hasMore: false, nextOffset: null }), {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      }),
    });
    const appDelta = peekPendingMemoryDelta('deck_cold_app', { userId: 'u-cold' });
    const otherDelta = peekPendingMemoryDelta('deck_cold_other', { userId: 'u-cold' });
    expect(appDelta.text).toContain('removed [project:repo/app] Historical 0');
    expect(otherDelta.text).toContain('added [project:repo/other');

    // Moving a project memory to private user scope while renaming it must NOT leak
    // the new private title or content to the old shared session.
    recordImportantMemoryMutationDelta({
      id: 'hist-1',
      change: 'updated',
      scopeType: 'user',
      scopeId: '',
      previousScopeType: 'project',
      previousScopeId: 'repo/app',
      previousTitle: 'Old Project Title',
      tier: 'always',
      title: 'NEW PRIVATE TITLE',
      content: 'SECRET PRIVATE BODY',
      updatedAt: 10_000,
    }, { ownerUserId: 'u-cold' });
    const sharedDelta = peekPendingMemoryDelta('deck_cold_shared', { sharedSession: true, userId: 'u-cold' });
    expect(sharedDelta.text).toContain('removed [project:repo/app] Old Project Title');
    expect(sharedDelta.text).not.toContain('NEW PRIVATE TITLE');
    expect(sharedDelta.text).not.toContain('SECRET PRIVATE BODY');
    expect(sharedDelta.text).not.toContain('added [user]');

    // Also verify cloud reconcile move+rename emits leak-free old-title removal.
    const movedAndRenamed = movedList.map((r) => (
      r.id === 'hist-2'
        ? { ...r, scopeType: 'user' as const, scopeId: '', title: 'CLOUD NEW PRIVATE', content: 'CLOUD SECRET', updatedAt: 11_000 }
        : r
    ));
    ackPendingMemoryDelta('deck_cold_shared', sharedDelta.upToSeq);
    await runReconcileSyncForAccount({
      workerUrl: 'https://server.test',
      serverId: 'srv-1',
      token: 'tok',
      userId: 'u-cold',
      dbPath,
      fetchImpl: async () => new Response(JSON.stringify({ memories: movedAndRenamed, hasMore: false, nextOffset: null }), {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      }),
    });
    const sharedReconcileDelta = peekPendingMemoryDelta('deck_cold_shared', { sharedSession: true, userId: 'u-cold' });
    expect(sharedReconcileDelta.text).toContain('removed [project:repo/app] Historical 2');
    expect(sharedReconcileDelta.text).not.toContain('CLOUD NEW PRIVATE');
    expect(sharedReconcileDelta.text).not.toContain('CLOUD SECRET');

    // Fresh session_start on empty cache must STILL receive newly added cloud always item on first hydrate.
    resetAllImportantMemoryInjectionStatesForTests();
    resetImportantMemorySyncStateForTests();
    const emptyDbPath = join(tempDir, 'fresh-hydrate.sqlite');
    buildImportantMemoryPrefixForFreshStart({
      sessionId: 'deck_fresh_empty',
      reason: 'session_start',
      identityText: 'short',
      userId: 'u-fresh',
      projectKey: 'repo/fresh',
      dbPath: emptyDbPath,
      now: 2_000,
    });
    const freshCloudItem = makeRecord({
      id: 'fresh-new-always',
      userId: 'u-fresh',
      scopeType: 'project',
      scopeId: 'repo/fresh',
      tier: 'always',
      title: 'Added After Start',
      content: 'Must appear once',
      updatedAt: 2_500,
    });
    const firstFreshSync = await runReconcileSyncForAccount({
      workerUrl: 'https://server.test',
      serverId: 'srv-1',
      token: 'tok',
      userId: 'u-fresh',
      dbPath: emptyDbPath,
      fetchImpl: async () => new Response(JSON.stringify({ memories: [freshCloudItem], hasMore: false, nextOffset: null }), {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      }),
    });
    expect(firstFreshSync.emittedDeltas).toBe(1);
    const freshPeek1 = peekPendingMemoryDelta('deck_fresh_empty', { userId: 'u-fresh' });
    expect(freshPeek1.text).toContain('Added After Start');
    ackPendingMemoryDelta('deck_fresh_empty', freshPeek1.upToSeq);
    const secondFreshSync = await runReconcileSyncForAccount({
      workerUrl: 'https://server.test',
      serverId: 'srv-1',
      token: 'tok',
      userId: 'u-fresh',
      dbPath: emptyDbPath,
      fetchImpl: async () => new Response(JSON.stringify({ memories: [freshCloudItem], hasMore: false, nextOffset: null }), {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      }),
    });
    expect(secondFreshSync.emittedDeltas).toBe(0);
    expect(peekPendingMemoryDelta('deck_fresh_empty', { userId: 'u-fresh' }).text).toBe('');

    // Round 5 P0 counterexample #1: same topicKey `language` across user + project
    // must ONLY emit project value (never overridden user value).
    resetAllImportantMemoryInjectionStatesForTests();
    resetImportantMemorySyncStateForTests();
    const precDbPath = join(tempDir, 'prec-hydrate.sqlite');
    buildImportantMemoryPrefixForFreshStart({
      sessionId: 'deck_prec',
      reason: 'session_start',
      identityText: 'short',
      userId: 'u-prec',
      projectKey: 'repo/prec',
      dbPath: precDbPath,
      now: 5_000,
    });
    await runReconcileSyncForAccount({
      workerUrl: 'https://server.test',
      serverId: 'srv-1',
      token: 'tok',
      userId: 'u-prec',
      dbPath: precDbPath,
      fetchImpl: async () => new Response(JSON.stringify({
        memories: [
          makeRecord({
            id: 'lang-user',
            userId: 'u-prec',
            scopeType: 'user',
            scopeId: '',
            topicKey: 'language',
            tier: 'always',
            title: 'Global Lang',
            content: 'Use English',
            updatedAt: 5_100,
          }),
          makeRecord({
            id: 'lang-proj',
            userId: 'u-prec',
            scopeType: 'project',
            scopeId: 'repo/prec',
            topicKey: 'language',
            tier: 'always',
            title: 'Project Lang',
            content: 'Use Chinese',
            updatedAt: 5_200,
          }),
        ],
        hasMore: false,
        nextOffset: null,
      }), { status: 200, headers: { 'Content-Type': 'application/json' } }),
    });
    const precPeek = peekPendingMemoryDelta('deck_prec', { userId: 'u-prec' });
    expect(precPeek.text).toContain('Use Chinese');
    expect(precPeek.text).not.toContain('Use English');

    // Round 5 P0 counterexample #2: 40 always items ordered updated_at DESC where
    // item 0 is the only write after registration and items 1..39 are historical.
    resetAllImportantMemoryInjectionStatesForTests();
    resetImportantMemorySyncStateForTests();
    const mixDbPath = join(tempDir, 'mix-40-hydrate.sqlite');
    buildImportantMemoryPrefixForFreshStart({
      sessionId: 'deck_mix40',
      reason: 'session_start',
      identityText: 'short',
      userId: 'u-mix40',
      projectKey: 'repo/mix40',
      dbPath: mixDbPath,
      now: 10_000,
    });
    const mix40 = [
      makeRecord({
        id: 'new-write-0',
        userId: 'u-mix40',
        scopeType: 'project',
        scopeId: 'repo/mix40',
        tier: 'always',
        title: 'ONLY_REALTIME_WRITE',
        content: 'fresh after registration',
        updatedAt: 10_500,
      }),
      ...Array.from({ length: 39 }, (_, i) => makeRecord({
        id: `hist-always-${i + 1}`,
        userId: 'u-mix40',
        scopeType: 'project',
        scopeId: 'repo/mix40',
        tier: 'always',
        title: `Historical Always ${i + 1}`,
        content: `hist-${i + 1}`,
        updatedAt: 9_900 - i,
      })),
    ];
    const mixSync1 = await runReconcileSyncForAccount({
      workerUrl: 'https://server.test',
      serverId: 'srv-1',
      token: 'tok',
      userId: 'u-mix40',
      dbPath: mixDbPath,
      fetchImpl: async () => new Response(JSON.stringify({ memories: mix40, hasMore: false, nextOffset: null }), {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      }),
    });
    expect(mixSync1.emittedDeltas).toBeLessThanOrEqual(32);
    const mixPeek1 = peekPendingMemoryDelta('deck_mix40', { userId: 'u-mix40' });
    expect(mixPeek1.text).toContain('ONLY_REALTIME_WRITE');
    expect(estimateMemoryTokens(mixPeek1.text)).toBeLessThanOrEqual(IMPORTANT_MEMORY_DELTA_MAX_TOKENS);
    ackPendingMemoryDelta('deck_mix40', mixPeek1.upToSeq);
    const mixSync2 = await runReconcileSyncForAccount({
      workerUrl: 'https://server.test',
      serverId: 'srv-1',
      token: 'tok',
      userId: 'u-mix40',
      dbPath: mixDbPath,
      fetchImpl: async () => new Response(JSON.stringify({ memories: mix40, hasMore: false, nextOffset: null }), {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      }),
    });
    expect(mixSync2.emittedDeltas).toBe(0);
    expect(peekPendingMemoryDelta('deck_mix40', { userId: 'u-mix40' }).text).toBe('');

    // Round 6 P0 counterexample #1 (positive): budget-demoted new always item (4,200 CJK chars
    // with identityTokens=22,000 -> 4,000 guaranteed floor) MUST emit once as a compact on_demand pointer (no body).
    resetAllImportantMemoryInjectionStatesForTests();
    resetImportantMemorySyncStateForTests();
    const demoteDbPath = join(tempDir, 'demote-hydrate.sqlite');
    buildImportantMemoryPrefixForFreshStart({
      sessionId: 'deck_demote',
      reason: 'session_start',
      identityTokens: 22_000,
      userId: 'u-demote',
      projectKey: 'repo/demote',
      dbPath: demoteDbPath,
      now: 1_000,
    });
    const hugeCjk = '中'.repeat(4_200);
    const demotedWrite = makeRecord({
      id: 'demoted-new-1',
      userId: 'u-demote',
      scopeType: 'project',
      scopeId: 'repo/demote',
      tier: 'always',
      locked: false,
      title: 'Huge Demoted Rule',
      content: hugeCjk,
      createdAt: 1_100,
      updatedAt: 1_100,
    });
    const demoteSync1 = await runReconcileSyncForAccount({
      workerUrl: 'https://server.test',
      serverId: 'srv-1',
      token: 'tok',
      userId: 'u-demote',
      dbPath: demoteDbPath,
      fetchImpl: async () => new Response(JSON.stringify({ memories: [demotedWrite], hasMore: false, nextOffset: null }), {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      }),
    });
    expect(demoteSync1.emittedDeltas).toBe(1);
    const demotePeek = peekPendingMemoryDelta('deck_demote', { userId: 'u-demote' });
    expect(demotePeek.text).toContain('on_demand');
    expect(demotePeek.text).toContain('Huge Demoted Rule');
    expect(demotePeek.text).not.toContain('中中中中');
    expect(estimateMemoryTokens(demotePeek.text)).toBeLessThanOrEqual(IMPORTANT_MEMORY_DELTA_MAX_TOKENS);
    ackPendingMemoryDelta('deck_demote', demotePeek.upToSeq);
    const demoteSync2 = await runReconcileSyncForAccount({
      workerUrl: 'https://server.test',
      serverId: 'srv-1',
      token: 'tok',
      userId: 'u-demote',
      dbPath: demoteDbPath,
      fetchImpl: async () => new Response(JSON.stringify({ memories: [demotedWrite], hasMore: false, nextOffset: null }), {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      }),
    });
    expect(demoteSync2.emittedDeltas).toBe(0);
    expect(peekPendingMemoryDelta('deck_demote', { userId: 'u-demote' }).text).toBe('');

    // Round 6 P0 counterexample #2 (negative): project always + global on_demand sharing
    // the same topicKey must emit ONLY the project always item (global on_demand is overridden).
    resetAllImportantMemoryInjectionStatesForTests();
    resetImportantMemorySyncStateForTests();
    const overrideDbPath = join(tempDir, 'override-od.sqlite');
    buildImportantMemoryPrefixForFreshStart({
      sessionId: 'deck_override_od',
      reason: 'session_start',
      identityText: 'short',
      userId: 'u-ov',
      projectKey: 'repo/ov',
      dbPath: overrideDbPath,
      now: 1_000,
    });
    await runReconcileSyncForAccount({
      workerUrl: 'https://server.test',
      serverId: 'srv-1',
      token: 'tok',
      userId: 'u-ov',
      dbPath: overrideDbPath,
      fetchImpl: async () => new Response(JSON.stringify({
        memories: [
          makeRecord({
            id: 'ov-proj-always',
            userId: 'u-ov',
            scopeType: 'project',
            scopeId: 'repo/ov',
            topicKey: 'tone',
            tier: 'always',
            title: 'Project Tone',
            content: 'Be crisp',
            updatedAt: 1_200,
          }),
          makeRecord({
            id: 'ov-user-od',
            userId: 'u-ov',
            scopeType: 'user',
            scopeId: '',
            topicKey: 'tone',
            tier: 'on_demand',
            title: 'Global Old Tone',
            content: 'Be verbose',
            updatedAt: 1_150,
          }),
        ],
        hasMore: false,
        nextOffset: null,
      }), { status: 200, headers: { 'Content-Type': 'application/json' } }),
    });
    const ovPeek = peekPendingMemoryDelta('deck_override_od', { userId: 'u-ov' });
    expect(ovPeek.text).toContain('Project Tone');
    expect(ovPeek.text).not.toContain('Global Old Tone');
  });
});
