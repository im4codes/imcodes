import { DatabaseSync } from 'node:sqlite';
import { performance } from 'node:perf_hooks';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { ContextNamespace } from '../../shared/context-types.js';
import { serializeContextNamespace } from '../../src/context/context-keys.js';
import * as store from '../../src/store/context-store.js';
import { cleanupIsolatedSharedContextDb, createIsolatedSharedContextDb } from '../util/shared-context-db.js';

const NS: ContextNamespace = { scope: 'personal', userId: 'u1', projectId: 'github.com/acme/repo' };
const OTHER_NS: ContextNamespace = { scope: 'personal', userId: 'u1', projectId: 'github.com/acme/other' };
const NOISE = '[API Error: Connection error. (cause: fetch failed)]';
const session = (name: string, namespace = NS) => ({ namespace, kind: 'session' as const, sessionName: name });

let tempDir: string;
let rowSeq = 0;

/** Direct row insert (one transaction) so a test can seed thousands of rows
 * without paying the full write pipeline per row. */
function seed(rows: Array<{
  namespace?: ContextNamespace; cls: 'recent_summary' | 'master_summary'; sessionName?: string;
  targetKind?: 'session' | 'project'; updatedAt: number; summary?: string; status?: string;
}>): void {
  const db = new DatabaseSync(process.env.IMCODES_CONTEXT_DB_PATH!);
  try {
    db.exec('BEGIN');
    const stmt = db.prepare(`INSERT INTO context_processed_local
      (id, namespace_key, class, source_event_ids_json, summary, content_json, created_at, updated_at, status)
      VALUES (?, ?, ?, '[]', ?, ?, ?, ?, ?)`);
    for (const r of rows) {
      const content: Record<string, unknown> = { targetKind: r.targetKind ?? 'session' };
      if (r.sessionName !== undefined) content.sessionName = r.sessionName;
      stmt.run(`row-${rowSeq++}`, serializeContextNamespace(r.namespace ?? NS), r.cls, r.summary ?? `summary ${rowSeq}`,
        JSON.stringify(content), r.updatedAt, r.updatedAt, r.status ?? 'active');
    }
    db.exec('COMMIT');
  } finally {
    db.close();
  }
}

const LOOKUP_INDEXES = [
  'idx_context_processed_local_session_summary',
  'idx_context_processed_local_target_kind_summary',
  'idx_context_processed_local_session_lookup',
  'idx_context_processed_local_target_kind_lookup',
];
function indexNames(): string[] {
  const db = new DatabaseSync(process.env.IMCODES_CONTEXT_DB_PATH!);
  try {
    return (db.prepare("SELECT name FROM sqlite_master WHERE type = 'index'").all() as Array<{ name: string }>).map((r) => r.name);
  } finally {
    db.close();
  }
}
/** Put the store into the legacy-upgrade state: rows present, new indexes absent. */
function dropLookupIndexes(): void {
  const db = new DatabaseSync(process.env.IMCODES_CONTEXT_DB_PATH!);
  try {
    for (const name of LOOKUP_INDEXES) db.exec(`DROP INDEX IF EXISTS ${name}`);
  } finally {
    db.close();
  }
}

function buildIndexes(): void {
  for (let i = 0; i < 40; i += 1) if (store.ensureContextStoreMaintenanceIndexes().done) return;
  throw new Error('maintenance indexes never completed');
}

describe('context-store summary lookups', () => {
  beforeEach(async () => {
    tempDir = await createIsolatedSharedContextDb('context-store-summary-lookup');
    store.getContextMeta('__init__'); // create the schema before direct seeding
    seed([
      { cls: 'recent_summary', sessionName: 'A', updatedAt: 3000 },
      { cls: 'recent_summary', sessionName: 'A', updatedAt: 1000 },
      // newest row of B is noise -> the older real summary must win
      { cls: 'recent_summary', sessionName: 'B', updatedAt: 5000, summary: NOISE },
      { cls: 'recent_summary', sessionName: 'B', updatedAt: 2000 },
      // newest row of C is archived -> the older active one must win
      { cls: 'recent_summary', sessionName: 'C', updatedAt: 6000, status: 'archived' },
      { cls: 'recent_summary', sessionName: 'C', updatedAt: 4000 },
      // D only ever produced noise -> never listed / no timestamp
      { cls: 'recent_summary', sessionName: 'D', updatedAt: 7000, summary: NOISE },
      // project-kind summary has no sessionName
      { cls: 'recent_summary', targetKind: 'project', updatedAt: 8000 },
      // same session name in another namespace must not leak
      { namespace: OTHER_NS, cls: 'recent_summary', sessionName: 'A', updatedAt: 9000 },
      { cls: 'master_summary', sessionName: 'A', updatedAt: 3500 },
      { cls: 'master_summary', sessionName: 'A', updatedAt: 3600, summary: NOISE },
    ]);
  });

  afterEach(async () => {
    await cleanupIsolatedSharedContextDb(tempDir);
  });

  function assertLookups(indexed: boolean): void {
    expect(store.getLatestRecentSummaryUpdatedAtForTarget(session('A'))).toBe(3000);
    expect(store.getLatestRecentSummaryUpdatedAtForTarget(session('B'))).toBe(2000);
    expect(store.getLatestRecentSummaryUpdatedAtForTarget(session('C'))).toBe(4000);
    expect(store.getLatestRecentSummaryUpdatedAtForTarget(session('D'))).toBeUndefined();
    expect(store.getLatestRecentSummaryUpdatedAtForTarget(session('nope'))).toBeUndefined();
    expect(store.getLatestRecentSummaryUpdatedAtForTarget(session('A', OTHER_NS))).toBe(9000);
    expect(store.getLatestRecentSummaryUpdatedAtForTarget({ namespace: NS, kind: 'project' })).toBe(8000);
    expect(store.getLatestMasterSummaryUpdatedAt('A', NS)).toBe(3500);
    expect(store.getLatestMasterSummaryUpdatedAt('B', NS)).toBeUndefined();

    if (!indexed) {
      // Before the covering index exists the sweep must NOT fall back to a
      // full-table json scan (5.7 s cold on a 1 GB store): it reports nothing.
      expect(store.listLatestRecentSummarySessions(1000)).toEqual([]);
      return;
    }
    const listed = store.listLatestRecentSummarySessions(1000);
    const nsKey = (n: ContextNamespace) => serializeContextNamespace(n);
    expect(listed.map((s) => [s.sessionName, nsKey(s.namespace), s.updatedAt])).toEqual([
      ['A', nsKey(OTHER_NS), 9000],
      ['C', nsKey(NS), 4000],
      ['A', nsKey(NS), 3000],
      ['B', nsKey(NS), 2000],
    ]);
    expect(store.listLatestRecentSummarySessions(2).map((s) => s.updatedAt)).toEqual([9000, 4000]);
    expect(store.listLatestRecentSummarySessions(0)).toEqual([]);
  }

  it('creates the lookup indexes up front for a brand-new store', () => {
    expect(indexNames()).toEqual(expect.arrayContaining(LOOKUP_INDEXES));
  });

  it('resolves per-target / master lookups correctly, and defers the sweep, before the maintenance indexes exist', () => {
    dropLookupIndexes();
    assertLookups(false);
    expect(indexNames()).not.toEqual(expect.arrayContaining(LOOKUP_INDEXES));
  });

  it('resolves them identically once the maintenance indexes exist', () => {
    dropLookupIndexes();
    buildIndexes();
    expect(indexNames()).toEqual(expect.arrayContaining(LOOKUP_INDEXES));
    assertLookups(true);
  });

  it('listProcessedProjections options push filters into SQL and keep the legacy default', () => {
    const all = store.listProcessedProjections(NS, 'recent_summary');
    // legacy: archived rows are still returned, noise (5000, 7000) is dropped
    expect(all.map((p) => p.updatedAt)).toEqual([8000, 6000, 4000, 3000, 2000, 1000]);
    expect(store.listProcessedProjections(NS, 'recent_summary', { excludeArchived: true, limit: 1 }).map((p) => p.updatedAt)).toEqual([8000]);
    expect(store.listProcessedProjections(NS, 'recent_summary', { sessionName: 'A', updatedAfter: 1000, excludeArchived: true }).map((p) => p.updatedAt)).toEqual([3000]);
    expect(store.listProcessedProjections(NS, 'recent_summary', { sessionName: 'B', excludeArchived: true }).map((p) => p.updatedAt)).toEqual([2000]);
    expect(store.listProcessedProjections(NS, 'master_summary', { sessionName: 'A', excludeArchived: true, limit: 1 }).map((p) => p.updatedAt)).toEqual([3500]);
    expect(store.listProcessedProjections(NS, 'recent_summary', { sessionName: 'zzz' })).toEqual([]);
  });

  it('hasProcessedProjectionsInNamespace ignores noise-only namespaces', () => {
    expect(store.hasProcessedProjectionsInNamespace(NS)).toBe(true);
    const noiseOnly: ContextNamespace = { scope: 'personal', userId: 'u1', projectId: 'github.com/acme/noise' };
    seed([{ namespace: noiseOnly, cls: 'recent_summary', sessionName: 'N', updatedAt: 1, summary: NOISE }]);
    expect(store.hasProcessedProjectionsInNamespace(noiseOnly)).toBe(false);
    expect(store.hasProcessedProjectionsInNamespace({ ...noiseOnly, projectId: 'github.com/acme/empty' })).toBe(false);
  });

  // Causal guard for the field wedge: the per-live-event latest-summary lookup
  // used to load and json-parse EVERY recent summary of the namespace (115 ms
  // warm / 4.4 s cold at 27k rows), so its cost tracked namespace size. It must
  // now cost O(one session), i.e. far below a full namespace scan.
  it('per-target latest-summary lookup cost does not scale with the namespace size', () => {
    const rows: Parameters<typeof seed>[0] = [];
    for (let i = 0; i < 8000; i += 1) rows.push({ cls: 'recent_summary', sessionName: `bulk-${i % 40}`, updatedAt: 10_000 + i, summary: `bulk summary ${i} ${'x'.repeat(200)}` });
    rows.push({ cls: 'recent_summary', sessionName: 'target', updatedAt: 50_000 });
    seed(rows);
    dropLookupIndexes();
    buildIndexes();

    const best = (fn: () => unknown): number => {
      let min = Infinity;
      for (let i = 0; i < 7; i += 1) {
        const t0 = performance.now();
        fn();
        min = Math.min(min, performance.now() - t0);
      }
      return min;
    };
    const db = new DatabaseSync(process.env.IMCODES_CONTEXT_DB_PATH!);
    let scanMs: number;
    try {
      const stmt = db.prepare(`SELECT updated_at, summary FROM context_processed_local
        WHERE namespace_key = ? AND class = 'recent_summary' AND json_extract(content_json, '$.targetKind') = 'session'
        ORDER BY updated_at DESC`);
      scanMs = best(() => stmt.all(serializeContextNamespace(NS)));
    } finally {
      db.close();
    }
    expect(store.getLatestRecentSummaryUpdatedAtForTarget(session('target'))).toBe(50_000);
    const lookupMs = best(() => store.getLatestRecentSummaryUpdatedAtForTarget(session('bulk-7')));
    // Base measured ~equal to the scan; head measures <1/50. 1/8 leaves ample
    // headroom for a noisy CI box.
    expect(lookupMs * 8).toBeLessThan(scanMs);
    const sweepMs = best(() => store.listLatestRecentSummarySessions(1000));
    expect(sweepMs * 2).toBeLessThan(scanMs * 4 + 50); // sweep touches one row per session, never the payloads
  });

  it('uses session lookup index (never target_kind_summary) for session targets and skips legacy un-backfilled noise', () => {
    // Seed un-backfilled legacy noise (is_noise = 0) and confirmed noise (is_noise = 1)
    const db = new DatabaseSync(process.env.IMCODES_CONTEXT_DB_PATH!);
    try {
      db.prepare(`INSERT INTO context_processed_local
        (id, namespace_key, class, source_event_ids_json, summary, content_json, created_at, updated_at, status, is_noise)
        VALUES ('legacy-unbackfilled-noise', ?, 'recent_summary', '[]', ?, ?, 9500, 9500, 'active', 0)`).run(
        serializeContextNamespace(NS),
        NOISE,
        JSON.stringify({ targetKind: 'session', sessionName: 'A' }),
      );
      db.prepare(`INSERT INTO context_processed_local
        (id, namespace_key, class, source_event_ids_json, summary, content_json, created_at, updated_at, status, is_noise)
        VALUES ('confirmed-noise', ?, 'recent_summary', '[]', 'normal text', ?, 9900, 9900, 'active', 1)`).run(
        serializeContextNamespace(NS),
        JSON.stringify({ targetKind: 'session', sessionName: 'A' }),
      );

      // Even with all maintenance indexes present, session lookup uses session_lookup, not target_kind_summary
      const plan = db.prepare(`EXPLAIN QUERY PLAN
        SELECT updated_at, summary FROM context_processed_local
        WHERE namespace_key = ? AND class = 'recent_summary' AND is_noise = 0
          AND status NOT IN ('archived', 'archived_dedup')
          AND COALESCE(json_extract(content_json, '$.targetKind'), '') = 'session'
          AND json_extract(content_json, '$.sessionName') = ?
        ORDER BY updated_at DESC`).all(serializeContextNamespace(NS), 'A') as Array<{ detail: string }>;
      expect(plan.map((r) => r.detail).join(' | ')).toContain('idx_context_processed_local_session_lookup');
      expect(plan.map((r) => r.detail).join(' | ')).not.toContain('idx_context_processed_local_target_kind_summary');

      // Simulate legacy upgrade state: cursor was at 10 before new indexes were added
      db.exec('DROP INDEX IF EXISTS idx_context_processed_local_session_lookup');
      db.exec('DROP INDEX IF EXISTS idx_context_processed_local_target_kind_lookup');
      const preUpgradePlan = db.prepare(`EXPLAIN QUERY PLAN
        SELECT updated_at, summary FROM context_processed_local
        WHERE namespace_key = ? AND class = 'recent_summary' AND is_noise = 0
          AND status NOT IN ('archived', 'archived_dedup')
          AND COALESCE(json_extract(content_json, '$.targetKind'), '') = 'session'
          AND json_extract(content_json, '$.sessionName') = ?
        ORDER BY updated_at DESC`).all(serializeContextNamespace(NS), 'A') as Array<{ detail: string }>;
      expect(preUpgradePlan.map((r) => r.detail).join(' | ')).toContain('idx_context_processed_local_session_summary');
      expect(preUpgradePlan.map((r) => r.detail).join(' | ')).not.toContain('idx_context_processed_local_target_kind_summary');
    } finally {
      db.close();
    }

    // Both un-backfilled noise (9500) and confirmed noise (9900) are skipped; real row (3000) wins
    expect(store.getLatestRecentSummaryUpdatedAtForTarget(session('A'))).toBe(3000);

    // Resuming from maintenance_indexes_cursor=10 creates the newly appended indexes incrementally
    store.setContextMeta('maintenance_indexes_cursor', '10');
    while (!store.ensureContextStoreMaintenanceIndexes().done) {}
    expect(indexNames()).toEqual(expect.arrayContaining([
      'idx_context_processed_local_session_lookup',
      'idx_context_processed_local_target_kind_lookup',
      'idx_context_processed_local_recall_owner_project',
      'idx_context_processed_local_recall_scope_project',
      'idx_context_processed_local_recall_project',
      'idx_context_observations_ns_proj_updated',
    ]));
  });

  it('handles legacy nullable is_noise=NULL rows (both normal and noise) before and after maintenance indexes', async () => {
    const legacyDir = await createIsolatedSharedContextDb('context-store-nullable-noise');
    try {
      const db = new DatabaseSync(process.env.IMCODES_CONTEXT_DB_PATH!);
      try {
        // Pre-create context_processed_local with a NULLABLE is_noise column
        db.exec(`
          CREATE TABLE context_processed_local (
            id TEXT PRIMARY KEY,
            namespace_key TEXT NOT NULL,
            scope TEXT,
            enterprise_id TEXT,
            workspace_id TEXT,
            user_id TEXT,
            project_id TEXT,
            class TEXT NOT NULL,
            source_event_ids_json TEXT NOT NULL,
            summary TEXT NOT NULL,
            content_json TEXT NOT NULL,
            content_hash TEXT,
            origin TEXT,
            created_at INTEGER NOT NULL,
            updated_at INTEGER NOT NULL,
            summary_fingerprint TEXT,
            hit_count INTEGER NOT NULL DEFAULT 0,
            last_used_at INTEGER,
            status TEXT NOT NULL DEFAULT 'active',
            is_noise INTEGER,
            embedding BLOB,
            embedding_source TEXT
          );
        `);
        const nsKey = serializeContextNamespace(NS);
        const ins = db.prepare(`INSERT INTO context_processed_local
          (id, namespace_key, scope, user_id, project_id, class, source_event_ids_json, summary, content_json, created_at, updated_at, status, is_noise)
          VALUES (?, ?, 'personal', 'u1', 'github.com/acme/repo', ?, '[]', ?, ?, ?, ?, 'active', ?)`);
        // Session rows: newest NULL is noise (9000), next NULL is valid (8000), older 0 is valid (5000)
        ins.run('null-s-noise', nsKey, 'recent_summary', NOISE, JSON.stringify({ targetKind: 'session', sessionName: 'S1' }), 9000, 9000, null);
        ins.run('null-s-valid', nsKey, 'recent_summary', 'Real session summary', JSON.stringify({ targetKind: 'session', sessionName: 'S1' }), 8000, 8000, null);
        ins.run('zero-s-valid', nsKey, 'recent_summary', 'Older session summary', JSON.stringify({ targetKind: 'session', sessionName: 'S1' }), 5000, 5000, 0);
        // Project rows: newest NULL is noise (9500), next NULL is valid (8500)
        ins.run('null-p-noise', nsKey, 'recent_summary', NOISE, JSON.stringify({ targetKind: 'project' }), 9500, 9500, null);
        ins.run('null-p-valid', nsKey, 'recent_summary', 'Real project summary', JSON.stringify({ targetKind: 'project' }), 8500, 8500, null);
        // Master summary row with is_noise = NULL
        ins.run('null-m-valid', nsKey, 'master_summary', 'Real master summary', JSON.stringify({ targetKind: 'session', sessionName: 'S1' }), 7000, 7000, null);
      } finally {
        db.close();
      }

      // Before maintenance indexes exist (ensureDb detects nullable column)
      expect(store.getLatestRecentSummaryUpdatedAtForTarget(session('S1'))).toBe(8000);
      expect(store.getLatestRecentSummaryUpdatedAtForTarget({ namespace: NS, kind: 'project' })).toBe(8500);
      expect(store.getLatestMasterSummaryUpdatedAt('S1', NS)).toBe(7000);
      expect(store.listProcessedProjections(NS, 'recent_summary', { sessionName: 'S1', excludeArchived: true }).map((p) => p.id))
        .toEqual(['null-s-valid', 'zero-s-valid']);
      store.setContextMeta('processed_noise_backfill_complete', '1');

      // Inject 260+ rows after startup purge (which only scans first 256 rows) with a
      // newest NULL noise row at the end; verify queryProcessedProjections, stats, and
      // project summaries still exclude NULL noise while returning the newest normal NULL row.
      const db2 = new DatabaseSync(process.env.IMCODES_CONTEXT_DB_PATH!);
      try {
        const nsKey = serializeContextNamespace(NS);
        const ins2 = db2.prepare(`INSERT INTO context_processed_local
          (id, namespace_key, scope, user_id, project_id, class, source_event_ids_json, summary, content_json, created_at, updated_at, status, is_noise)
          VALUES (?, ?, 'personal', 'u1', 'github.com/acme/repo', 'recent_summary', '[]', ?, ?, ?, ?, 'active', NULL)`);
        db2.exec('BEGIN');
        for (let i = 0; i < 260; i += 1) {
          ins2.run(`null-pad-${i}`, nsKey, `Normal padded summary ${i}`, JSON.stringify({ targetKind: 'session', sessionName: 'S2' }), 10_000 + i, 10_000 + i);
        }
        ins2.run('null-latest-valid', nsKey, 'Newest normal NULL summary', JSON.stringify({ targetKind: 'session', sessionName: 'S2' }), 20_000, 20_000);
        ins2.run('null-latest-noise', nsKey, NOISE, JSON.stringify({ targetKind: 'session', sessionName: 'S2' }), 30_000, 30_000);
        // Noise-only project with is_noise = NULL must not inflate project summaries
        const noiseProjKey = serializeContextNamespace({ scope: 'personal', userId: 'u1', projectId: 'github.com/acme/null-noise-only' });
        db2.prepare(`INSERT INTO context_processed_local
          (id, namespace_key, scope, user_id, project_id, class, source_event_ids_json, summary, content_json, created_at, updated_at, status, is_noise)
          VALUES ('null-noise-only-proj', ?, 'personal', 'u1', 'github.com/acme/null-noise-only', 'recent_summary', '[]', ?, '{}', 40000, 40000, 'active', NULL)`)
          .run(noiseProjKey, NOISE);
        db2.exec('COMMIT');
        expect(db2.prepare("SELECT id FROM context_processed_local WHERE id = 'null-latest-noise'").get()).toBeTruthy();
      } finally {
        db2.close();
      }

      // limit=1 must skip 'null-latest-noise' (30_000) and return 'null-latest-valid' (20_000)
      expect(store.queryProcessedProjections({ scope: 'personal', userId: 'u1', projectId: 'github.com/acme/repo', limit: 1 }).map((p) => p.id))
        .toEqual(['null-latest-valid']);
      const stats = store.getProcessedProjectionStats({ scope: 'personal', userId: 'u1', projectId: 'github.com/acme/repo' });
      // 4 original non-noise rows (null-p-valid, null-s-valid, null-m-valid, zero-s-valid) + 260 padded + 1 latest valid = 265
      expect(stats.totalRecords).toBe(265);
      expect(store.listMemoryProjectSummaries({ scope: 'personal', userId: 'u1' }).map((p) => p.projectId))
        .toEqual(['github.com/acme/repo']);
      const searchFilter = { namespaceFilters: [{ scope: 'personal' as const, userId: 'u1', projectId: 'github.com/acme/repo' }] };
      expect(store.countProcessedProjectionsForSearch(searchFilter).total).toBe(265);
      expect(store.listProcessedProjectionsForSearch({ ...searchFilter, limit: 1 }).map((p) => p.id))
        .toEqual(['null-latest-valid']);

      // Build maintenance indexes and re-verify identical results
      buildIndexes();
      expect(store.getLatestRecentSummaryUpdatedAtForTarget(session('S1'))).toBe(8000);
      expect(store.getLatestRecentSummaryUpdatedAtForTarget({ namespace: NS, kind: 'project' })).toBe(8500);
      expect(store.getLatestMasterSummaryUpdatedAt('S1', NS)).toBe(7000);
      expect(store.listProcessedProjections(NS, 'recent_summary', { sessionName: 'S1', excludeArchived: true }).map((p) => p.id))
        .toEqual(['null-s-valid', 'zero-s-valid']);
      expect(store.queryProcessedProjections({ scope: 'personal', userId: 'u1', projectId: 'github.com/acme/repo', limit: 1 }).map((p) => p.id))
        .toEqual(['null-latest-valid']);
    } finally {
      await cleanupIsolatedSharedContextDb(legacyDir);
    }
  });
});
