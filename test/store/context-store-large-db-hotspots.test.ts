import { DatabaseSync } from 'node:sqlite';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { ContextNamespace } from '../../shared/context-types.js';
import { serializeContextNamespace } from '../../src/context/context-keys.js';
import { searchLocalMemorySemanticBounded } from '../../src/context/memory-recall-bounded.js';
import { searchLocalMemory, searchLocalMemoryCandidates } from '../../src/context/memory-recall-core.js';
import { replicatePendingProcessedContext } from '../../src/context/processed-context-replication.js';
import * as store from '../../src/store/context-store.js';
import { cleanupIsolatedSharedContextDb, createIsolatedSharedContextDb } from '../util/shared-context-db.js';

const NS: ContextNamespace = { scope: 'personal', userId: 'u-hot', projectId: 'github.com/acme/hotspot' };
const SHARED_NS: ContextNamespace = { scope: 'project_shared', enterpriseId: 'ent-1', projectId: 'github.com/acme/hotspot' };
const OTHER_NS: ContextNamespace = { scope: 'personal', userId: 'u-hot', projectId: 'github.com/acme/other' };

describe('context-store large-DB hotspot optimizations', () => {
  let tempDir: string;

  beforeEach(async () => {
    tempDir = await createIsolatedSharedContextDb('context-store-hotspots');
  });

  afterEach(async () => {
    vi.unstubAllGlobals();
    delete process.env.IMCODES_CONTEXT_WAL_TRUNCATE_BYTES;
    await cleanupIsolatedSharedContextDb(tempDir);
  });

  it('setReplicationState handles 0, 1, and 1200 (>999) pendingProjectionIds via PK lookup and skips no-op writes', () => {
    const clean = store.writeProcessedProjection({
      namespace: NS,
      class: 'recent_summary',
      origin: 'chat_compacted',
      sourceEventIds: ['e1'],
      summary: 'Clean architecture decision',
      content: { targetKind: 'session', sessionName: 's1' },
      createdAt: 1000,
      updatedAt: 1000,
    });
    const otherClean = store.writeProcessedProjection({
      namespace: OTHER_NS,
      class: 'recent_summary',
      origin: 'chat_compacted',
      sourceEventIds: ['e2'],
      summary: '[API Error: Connection error.]',
      content: { targetKind: 'session', sessionName: 's2' },
      createdAt: 1001,
      updatedAt: 1001,
    });
    const db = new DatabaseSync(process.env.IMCODES_CONTEXT_DB_PATH!);
    let noiseId = '';
    try {
      noiseId = 'noise-row-1';
      db.prepare(`INSERT INTO context_processed_local
        (id, namespace_key, scope, user_id, project_id, class, source_event_ids_json, summary, content_json, created_at, updated_at, status, is_noise)
        VALUES (?, ?, 'personal', 'u-hot', 'github.com/acme/hotspot', 'recent_summary', '[]', '[API Error: Connection error.]', '{}', 1002, 1002, 'active', 1)`)
        .run(noiseId, serializeContextNamespace(NS));

      // Verify PK lookup plan does not scan idx_context_processed_local_namespace
      const plan = db.prepare(
        'EXPLAIN QUERY PLAN SELECT id, namespace_key, is_noise FROM context_processed_local WHERE id IN (?,?,?)',
      ).all(clean.id, noiseId, 'missing') as Array<{ detail: string }>;
      const planText = plan.map((r) => r.detail).join(' | ');
      expect(planText).toContain('sqlite_autoindex_context_processed_local_1');
      expect(planText).not.toContain('idx_context_processed_local_namespace');
    } finally {
      db.close();
    }

    // 0 ids
    expect(store.setReplicationState(NS, { pendingProjectionIds: [], lastReplicatedAt: 500 }).pendingProjectionIds).toEqual([]);

    // 1 id (noise in same ns gets filtered; non-existent or other-ns preserved)
    expect(store.setReplicationState(NS, { pendingProjectionIds: [noiseId] }).pendingProjectionIds).toEqual([]);
    expect(store.setReplicationState(NS, { pendingProjectionIds: [clean.id] }).pendingProjectionIds).toEqual([clean.id]);

    // 1200 ids (> SQLite 999 host variable limit) with duplicates, noise, other-ns noise, and missing ids
    const manyIds = [
      clean.id,
      noiseId,
      otherClean.id, // noise in OTHER_NS must NOT be filtered when setting NS
      ...Array.from({ length: 1197 }, (_, i) => `missing-proj-${i}`),
    ];
    const largeResult = store.setReplicationState(NS, { pendingProjectionIds: manyIds, lastError: 'transient' });
    expect(largeResult.pendingProjectionIds).toHaveLength(1199);
    expect(largeResult.pendingProjectionIds).not.toContain(noiseId);
    expect(largeResult.pendingProjectionIds).toContain(clean.id);
    expect(largeResult.pendingProjectionIds).toContain(otherClean.id);

    // Repeating identical state succeeds cleanly without error
    const repeated = store.setReplicationState(NS, {
      pendingProjectionIds: largeResult.pendingProjectionIds,
      lastError: 'transient',
    });
    expect(repeated.pendingProjectionIds).toEqual(largeResult.pendingProjectionIds);
    expect(store.getReplicationState(NS)?.lastError).toBe('transient');
  });

  it('queryProcessedProjections and multi-namespace listContextObservations avoid TEMP B-TREE sorts', () => {
    const ns1 = store.ensureContextNamespace({ scope: 'personal', userId: 'u-hot', projectId: 'github.com/acme/hotspot' });
    const ns2 = store.ensureContextNamespace({ scope: 'user_private', userId: 'u-hot', projectId: 'github.com/acme/hotspot' });

    const o1 = store.writeContextObservation({
      namespaceId: ns1.id,
      scope: 'personal',
      class: 'fact',
      origin: 'chat_compacted',
      fingerprint: 'fp-1',
      content: { text: 'observation in personal namespace' },
      sourceEventIds: ['e1'],
      state: 'active',
    });
    const o2 = store.writeContextObservation({
      namespaceId: ns2.id,
      scope: 'user_private',
      class: 'decision',
      origin: 'user_note',
      fingerprint: 'fp-2',
      content: { text: 'observation in user_private namespace' },
      sourceEventIds: ['e2'],
      state: 'active',
    });
    const o3 = store.writeContextObservation({
      namespaceId: ns1.id,
      scope: 'personal',
      class: 'fact',
      origin: 'chat_compacted',
      fingerprint: 'fp-3',
      content: { text: 'older observation in personal' },
      sourceEventIds: ['e3'],
      state: 'active',
    });

    const tsDb = new DatabaseSync(process.env.IMCODES_CONTEXT_DB_PATH!);
    try {
      tsDb.prepare('UPDATE context_observations SET updated_at = ? WHERE id = ?').run(200, o1.id);
      tsDb.prepare('UPDATE context_observations SET updated_at = ? WHERE id = ?').run(300, o2.id);
      tsDb.prepare('UPDATE context_observations SET updated_at = ? WHERE id = ?').run(150, o3.id);
    } finally {
      tsDb.close();
    }

    while (!store.ensureContextStoreMaintenanceIndexes().done) {}

    const obs = store.listContextObservations({
      namespaceIds: [ns1.id, ns2.id],
      state: ['candidate', 'active', 'promoted'],
      withoutProjection: true,
      limit: 2,
      offset: 0,
    });
    expect(obs).toHaveLength(2);
    expect(obs.map((o) => o.updatedAt)).toEqual([300, 200]);

    const obsPage2 = store.listContextObservations({
      namespaceIds: [ns1.id, ns2.id],
      state: ['candidate', 'active', 'promoted'],
      withoutProjection: true,
      limit: 2,
      offset: 1,
    });
    expect(obsPage2.map((o) => o.updatedAt)).toEqual([200, 150]);

    const db = new DatabaseSync(process.env.IMCODES_CONTEXT_DB_PATH!);
    try {
      const personalPlan = db.prepare(`EXPLAIN QUERY PLAN
        SELECT id FROM context_processed_local
        WHERE status = 'active' AND scope = 'personal' AND user_id = 'u-hot' AND project_id = 'github.com/acme/hotspot' AND is_noise = 0
        ORDER BY updated_at DESC LIMIT 40`).all() as Array<{ detail: string }>;
      expect(personalPlan.map((r) => r.detail).join(' | ')).not.toContain('TEMP B-TREE');

      const sharedPlan = db.prepare(`EXPLAIN QUERY PLAN
        SELECT id FROM context_processed_local
        WHERE status = 'active' AND scope = 'project_shared' AND enterprise_id = 'ent-1' AND project_id = 'github.com/acme/hotspot' AND is_noise = 0
        ORDER BY updated_at DESC LIMIT 40`).all() as Array<{ detail: string }>;
      expect(sharedPlan.map((r) => r.detail).join(' | ')).not.toContain('TEMP B-TREE');

      const obsSinglePlan = db.prepare(`EXPLAIN QUERY PLAN
        SELECT * FROM context_observations
        WHERE namespace_id = ? AND state IN ('candidate', 'active', 'promoted') AND COALESCE(projection_id, '') = ''
        ORDER BY updated_at DESC, id ASC LIMIT 40`).all(ns1.id) as Array<{ detail: string }>;
      expect(obsSinglePlan.map((r) => r.detail).join(' | ')).not.toContain('TEMP B-TREE');
    } finally {
      db.close();
    }
  });

  it('countDirtyTargets, getProjectionEmbeddings (>999 ids), and searchLocalMemorySemanticBounded work cleanly', async () => {
    const p1 = store.writeProcessedProjection({
      namespace: SHARED_NS,
      class: 'recent_summary',
      origin: 'chat_compacted',
      sourceEventIds: ['e1'],
      summary: 'Database indexing optimization notes',
      content: { targetKind: 'session', sessionName: 's1' },
      createdAt: 1000,
      updatedAt: 2000,
    });
    store.recordContextEvent({
      target: { namespace: SHARED_NS, kind: 'session', sessionName: 's1' },
      eventType: 'assistant.text',
      content: 'pending event',
    });

    expect(store.countDirtyTargets()).toBe(1);
    expect(store.countDirtyTargets(SHARED_NS)).toBe(1);
    expect(store.countDirtyTargets(OTHER_NS)).toBe(0);
    expect(store.countDirtyTargets()).toBe(store.listDirtyTargets().length);

    const embMap = store.getProjectionEmbeddings([p1.id, ...Array.from({ length: 1100 }, (_, i) => `missing-${i}`)]);
    expect(embMap.has(p1.id)).toBe(true);

    const res = await searchLocalMemorySemanticBounded(
      { namespace: SHARED_NS, query: 'database indexing optimization', limit: 5 },
      new Float32Array(384).fill(0.05),
      [],
      { similarity: 0.55, recency: 0.25, hits: 0.05, classWeight: 0.1, projectMatch: 0.05 },
    );
    expect(res.items.length).toBeGreaterThan(0);
    expect(res.stats.dirtyTargetCount).toBe(1);
  });

  it('backfillNamespaceFilterColumnsBatch advances cursor past already-populated rows and checkpointWal honors allowTruncate', () => {
    store.enqueueContextJob(
      { namespace: NS, kind: 'session', sessionName: 's1' },
      'materialize_session',
      'idle',
      1000,
    );
    store.backfillNamespaceFilterColumnsBatch();
    const cursorAfter = Number(store.getContextMeta('namespace_filter_cursor_context_jobs') ?? 0);
    expect(cursorAfter).toBeGreaterThanOrEqual(1);

    process.env.IMCODES_CONTEXT_WAL_TRUNCATE_BYTES = '1024';
    for (let i = 0; i < 40; i += 1) {
      store.writeProcessedProjection({
        namespace: NS,
        class: 'recent_summary',
        origin: 'chat_compacted',
        sourceEventIds: [`ev-${i}`],
        summary: `wal growth test ${i} ${'x'.repeat(200)}`,
        content: { targetKind: 'session', sessionName: 's1' },
        createdAt: 1000 + i,
        updatedAt: 1000 + i,
      });
    }
    const passiveResult = store.checkpointWal({ allowTruncate: false });
    expect(passiveResult.mode).toBe('PASSIVE');
    const truncateResult = store.checkpointWal();
    expect(truncateResult.mode).toBe('TRUNCATE');
  });

  it('replicatePendingProcessedContext skips redundant setReplicationError calls on repeated identical failure', async () => {
    const { getContextStoreClient } = await import('../../src/store/context-store-worker-client.js');
    const p = store.writeProcessedProjection({
      namespace: SHARED_NS,
      class: 'recent_summary',
      origin: 'chat_compacted',
      sourceEventIds: ['e1'],
      summary: 'replicated summary',
      content: { targetKind: 'session', sessionName: 's1' },
      createdAt: 100,
      updatedAt: 100,
    });
    store.setReplicationState(SHARED_NS, { pendingProjectionIds: [p.id] });
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue({ ok: false, status: 503, text: async () => '' }));

    const client = getContextStoreClient();
    const runSpy = vi.spyOn(client, 'run');

    const r1 = await replicatePendingProcessedContext({ workerUrl: 'http://localhost:3000', serverId: 's1', token: 'tok' });
    expect(r1.failures[0]?.error).toBe('processed_remote_replication_failed:503:');
    expect(store.getReplicationState(SHARED_NS)?.lastError).toBe('processed_remote_replication_failed:503:');
    expect(runSpy.mock.calls.filter(([op]) => op === 'setReplicationError')).toHaveLength(1);
    expect(runSpy.mock.calls.filter(([op]) => op === 'setReplicationState')).toHaveLength(0);

    // Second failure with same error skips redundant setReplicationError RPC
    runSpy.mockClear();
    const r2 = await replicatePendingProcessedContext({ workerUrl: 'http://localhost:3000', serverId: 's1', token: 'tok' });
    expect(r2.failures[0]?.error).toBe('processed_remote_replication_failed:503:');
    expect(store.getReplicationState(SHARED_NS)?.lastError).toBe('processed_remote_replication_failed:503:');
    expect(runSpy.mock.calls.filter(([op]) => op === 'setReplicationError')).toHaveLength(0);
    expect(runSpy.mock.calls.filter(([op]) => op === 'setReplicationState')).toHaveLength(0);
    runSpy.mockRestore();
  });

  it('semantic recall and non-raw search never call listDirtyTargets() for dirtyTargetCount', async () => {
    store.writeProcessedProjection({
      namespace: SHARED_NS,
      class: 'recent_summary',
      origin: 'chat_compacted',
      sourceEventIds: ['e1'],
      summary: 'Database query plan optimization for semantic recall',
      content: { targetKind: 'session', sessionName: 's1' },
      createdAt: 1000,
      updatedAt: 2000,
    });
    store.recordContextEvent({
      target: { namespace: SHARED_NS, kind: 'session', sessionName: 's1' },
      eventType: 'assistant.text',
      content: 'live staged event',
    });

    const listSpy = vi.spyOn(store, 'listDirtyTargets');
    const countSpy = vi.spyOn(store, 'countDirtyTargets');
    try {
      const semRes = await searchLocalMemorySemanticBounded(
        { namespace: SHARED_NS, query: 'database query plan optimization', limit: 5 },
        new Float32Array(384).fill(0.05),
        [],
        { similarity: 0.55, recency: 0.25, hits: 0.05, classWeight: 0.1, projectMatch: 0.05 },
      );
      expect(semRes.stats.dirtyTargetCount).toBe(1);

      // Blank-query early return & fallback paths must also avoid listDirtyTargets
      const blankCand = searchLocalMemoryCandidates({ namespace: SHARED_NS, query: '   ', limit: 5 });
      expect(blankCand.stats.dirtyTargetCount).toBe(1);

      const candRes = searchLocalMemoryCandidates({ namespace: SHARED_NS, query: 'database', limit: 5 });
      expect(candRes.stats.dirtyTargetCount).toBe(1);

      const pagedRes = searchLocalMemory({ namespace: SHARED_NS, query: 'database', limit: 5 });
      expect(pagedRes.stats.dirtyTargetCount).toBe(1);

      expect(listSpy).not.toHaveBeenCalled();
      expect(countSpy).toHaveBeenCalled();

      // Only includeRaw=true reads full dirty targets via listDirtyTargets
      const rawRes = searchLocalMemory({ namespace: SHARED_NS, includeRaw: true, limit: 5 });
      expect(rawRes.items.some((i) => i.type === 'raw')).toBe(true);
      expect(listSpy).toHaveBeenCalled();
    } finally {
      listSpy.mockRestore();
      countSpy.mockRestore();
    }
  });

  it('reconcileMaterializedStagedEventsBatch deletes only batch source IDs by PK without scanning staged table', () => {
    store.getContextMeta('__init__');
    const db = new DatabaseSync(process.env.IMCODES_CONTEXT_DB_PATH!);
    try {
      const nsKey = serializeContextNamespace(NS);
      const targetKey = `${nsKey}::session::s1`;
      db.exec('BEGIN');
      const insStaged = db.prepare(`INSERT INTO context_staged_events
        (id, namespace_key, scope, user_id, project_id, target_key, target_kind, session_name, event_type, content, created_at)
        VALUES (?, ?, 'personal', 'u-hot', 'github.com/acme/hotspot', ?, 'session', 's1', 'assistant.text', 'body', ?)`);
      for (let i = 0; i < 5000; i += 1) {
        insStaged.run(`unrelated-staged-${i}`, nsKey, targetKey, 1000 + i);
      }
      insStaged.run('matched-staged-1', nsKey, targetKey, 9001);
      insStaged.run('matched-staged-2', nsKey, targetKey, 9002);
      insStaged.run('matched-staged-3', nsKey, targetKey, 9003);

      const insProc = db.prepare(`INSERT INTO context_processed_local
        (id, namespace_key, scope, user_id, project_id, class, source_event_ids_json, summary, content_json, created_at, updated_at, status, is_noise)
        VALUES (?, ?, 'personal', 'u-hot', 'github.com/acme/hotspot', 'recent_summary', ?, 'summary', '{}', ?, ?, 'active', 0)`);
      insProc.run('proc-rec-1', nsKey, JSON.stringify(['matched-staged-1', 'matched-staged-2']), 9100, 9100);
      insProc.run('proc-rec-2', nsKey, JSON.stringify(['matched-staged-3']), 9200, 9200);
      db.exec('COMMIT');

      const delPlan = db.prepare('EXPLAIN QUERY PLAN DELETE FROM context_staged_events WHERE id IN (?, ?)').all('a', 'b') as Array<{ detail: string }>;
      expect(delPlan.map((r) => r.detail).join(' | ')).toContain('sqlite_autoindex_context_staged_events_1');
    } finally {
      db.close();
    }

    // Batch limit=1 processes only proc-rec-1 (deletes matched-staged-1 & 2, leaves 3 & 5000 unrelated)
    expect(store.reconcileMaterializedStagedEventsBatch(1)).toBe(false);
    const dbCheck = new DatabaseSync(process.env.IMCODES_CONTEXT_DB_PATH!);
    try {
      const remaining = (dbCheck.prepare('SELECT COUNT(*) AS c FROM context_staged_events').get() as { c: number }).c;
      expect(remaining).toBe(5001);
      const still3 = dbCheck.prepare('SELECT id FROM context_staged_events WHERE id = ?').get('matched-staged-3');
      expect(still3).toBeTruthy();
    } finally {
      dbCheck.close();
    }

    // Next batch limit=1 processes proc-rec-2 (deletes matched-staged-3)
    expect(store.reconcileMaterializedStagedEventsBatch(1)).toBe(false);
    expect(store.reconcileMaterializedStagedEventsBatch(1)).toBe(true);
    const dbCheck2 = new DatabaseSync(process.env.IMCODES_CONTEXT_DB_PATH!);
    try {
      const remaining = (dbCheck2.prepare('SELECT COUNT(*) AS c FROM context_staged_events').get() as { c: number }).c;
      expect(remaining).toBe(5000);
    } finally {
      dbCheck2.close();
    }
  });
});
