import { afterEach, describe, expect, it, vi } from 'vitest';
import { EventEmitter } from 'node:events';
import { mkdirSync, mkdtempSync, rmSync, statSync, writeFileSync, appendFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { createRequire } from 'node:module';
import type { TimelineEvent } from '../../src/daemon/timeline-event.js';
import { HISTORY_RETENTION } from '../../src/store/history-retention.js';

const require = createRequire(import.meta.url);
const { DatabaseSync } = require('node:sqlite') as typeof import('node:sqlite');

type WorkerHandler = (message: Record<string, unknown>) => Promise<void>;

function makeEvent(
  sessionId: string,
  seq: number,
  type: TimelineEvent['type'],
  payload: Record<string, unknown>,
  ts = seq,
): TimelineEvent {
  return {
    eventId: `${sessionId}-${seq}-${type}`,
    sessionId,
    ts,
    seq,
    epoch: 1,
    source: 'daemon',
    confidence: 'high',
    type,
    payload,
  };
}

describe('timeline projection worker contract', () => {
  let tempHome: string | null = null;
  const loadedWorkers: Array<() => Promise<void>> = [];
  const tempHomes: string[] = [];

  afterEach(async () => {
    let firstError: unknown = null;
    try {
      for (const shutdownWorker of loadedWorkers.splice(0)) {
        try {
          await shutdownWorker();
        } catch (err) {
          if (!firstError) firstError = err;
        }
      }
    } catch (err) {
      if (!firstError) firstError = err;
    } finally {
      vi.restoreAllMocks();
      vi.useRealTimers();
      vi.resetModules();
      vi.unmock('node:os');
      vi.unmock('node:worker_threads');
      for (const dir of tempHomes.splice(0)) {
        try {
          rmSync(dir, { recursive: true, force: true });
        } catch (err) {
          if (!firstError) firstError = err;
        }
      }
      tempHome = null;
      if (firstError) {
        throw firstError;
      }
    }
  });

  async function loadWorker(options?: {
    prepareDb?: (dbPath: string) => void;
    retention?: { configPath: string; dayMs: number; maxDays: number; retryMs: number; batchSize: number };
  }) {
    tempHome = mkdtempSync(join(tmpdir(), 'imcodes-projection-worker-'));
    tempHomes.push(tempHome);
    const dbPath = join(tempHome, 'projection.sqlite');
    options?.prepareDb?.(dbPath);
    const pendingResponses = new Map<string, (resp: { id: string; ok: boolean; result?: unknown; error?: string }) => void>();
    const postMessage = vi.fn((resp: { id: string; ok: boolean; result?: unknown; error?: string }) => {
      const cb = pendingResponses.get(resp.id);
      if (cb) {
        pendingResponses.delete(resp.id);
        cb(resp);
      }
    });
    const close = vi.fn();
    let handler: WorkerHandler | null = null;
    let isShutDown = false;

    const actualWorkerThreads = await vi.importActual<typeof import('node:worker_threads')>('node:worker_threads');
    vi.doMock('node:os', async () => {
      const actual = await vi.importActual<typeof import('node:os')>('node:os');
      return { ...actual, homedir: () => tempHome! };
    });
    vi.doMock('node:worker_threads', () => ({
      ...actualWorkerThreads,
      Worker: actualWorkerThreads.Worker,
      workerData: {
        dbPath,
        stateDir: join(tempHome!, '.imcodes'),
        ...(options?.retention ? { retention: options.retention } : {}),
      },
      parentPort: {
        on: vi.fn((_event: string, cb: WorkerHandler) => {
          handler = cb;
        }),
        postMessage,
        close,
      },
    }));

    const workerMod = await import('../../src/daemon/timeline-projection-worker.js');
    if (!handler) throw new Error('timeline projection worker did not register a message handler');

    loadedWorkers.push(async () => {
      if (isShutDown) return;
      isShutDown = true;
      if (handler) {
        const p = new Promise<{ id: string; ok: boolean; result?: unknown; error?: string }>((resolve) => {
          pendingResponses.set('after-each-shutdown', resolve);
        });
        void handler({ id: 'after-each-shutdown', type: 'shutdown', payload: {} });
        const resp = await p;
        if (!resp || resp.ok !== true) {
          throw new Error(`Worker shutdown failed in afterEach cleanup: ${resp?.error ?? 'no response'}`);
        }
      }
    });

    async function request(message: Record<string, unknown>) {
      const id = String(message.id);
      if (message.type === 'shutdown') {
        isShutDown = true;
      }
      const p = new Promise<{ id: string; ok: boolean; result?: unknown; error?: string }>((resolve) => {
        pendingResponses.set(id, resolve);
      });
      void handler!(message);
      return await p;
    }

    return { request, close, dbPath, workerMod };
  }

  it('rebuilds, queries, appends, prunes, deletes, and shuts down via worker messages', async () => {
    const { request, close } = await loadWorker();
    const sessionId = 'worker_session';
    const timelineDir = join(tempHome!, '.imcodes', 'timeline');
    const timelineFile = join(timelineDir, `${sessionId}.jsonl`);
    mkdirSync(timelineDir, { recursive: true });

    const events = [
      makeEvent(sessionId, 1, 'user.message', { text: 'hello' }, 100),
      makeEvent(sessionId, 2, 'assistant.text', { text: 'typing', streaming: true }, 101),
      { ...makeEvent(sessionId, 3, 'assistant.text', { text: 'done', streaming: false }, 102), hidden: true },
      makeEvent('other_session', 99, 'assistant.text', { text: 'ignored' }, 103),
    ];
    writeFileSync(
      timelineFile,
      [
        JSON.stringify(events[0]),
        'not json',
        JSON.stringify(events[1]),
        JSON.stringify(events[2]),
        JSON.stringify(events[3]),
        '',
      ].join('\n'),
      'utf8',
    );

    expect(await request({ id: 'rebuild', type: 'rebuildSession', payload: { sessionId } }))
      .toMatchObject({ id: 'rebuild', ok: true, result: true });

    const fullHistory = await request({ id: 'history', type: 'queryHistory', payload: { sessionId, limit: 10 } });
    expect(fullHistory.ok).toBe(true);
    expect((fullHistory.result as { events: TimelineEvent[] }).events.map((event) => event.seq)).toEqual([1, 2, 3]);
    expect((fullHistory.result as { events: TimelineEvent[] }).events[2]).toMatchObject({ hidden: true });

    const rangedHistory = await request({
      id: 'history-range',
      type: 'queryHistory',
      payload: { sessionId, afterTs: 100, beforeTs: 103, limit: 1_000_000 },
    });
    expect((rangedHistory.result as { events: TimelineEvent[] }).events.map((event) => event.seq)).toEqual([2, 3]);

    const completedTail = await request({
      id: 'completed',
      type: 'queryCompletedTextTail',
      payload: { sessionId, limit: 10 },
    });
    expect((completedTail.result as { events: TimelineEvent[] }).events.map((event) => `${event.type}:${event.payload.text}`))
      .toEqual(['user.message:hello', 'assistant.text:done']);

    const byTypes = await request({
      id: 'types',
      type: 'queryByTypes',
      payload: { sessionId, types: ['assistant.text'], limit: 10 },
    });
    expect((byTypes.result as { events: TimelineEvent[] }).events.map((event) => event.seq)).toEqual([2, 3]);

    const appended = makeEvent(sessionId, 4, 'tool.call', { name: 'Read' }, 103);
    appendFileSync(timelineFile, `${JSON.stringify(appended)}\n`, 'utf8');
    expect(await request({
      id: 'append',
      type: 'recordAppendedEvent',
      payload: { event: appended },
    })).toMatchObject({ id: 'append', ok: true, result: true });

    expect(await request({ id: 'latest', type: 'queryLatest', payload: { sessionId } }))
      .toMatchObject({ id: 'latest', ok: true, result: { epoch: 1, seq: 4 } });

    expect(await request({
      id: 'prune',
      type: 'pruneSessionToAuthoritative',
      payload: { sessionId, keepLast: 2 },
    })).toMatchObject({ id: 'prune', ok: true, result: true });
    const pruned = await request({ id: 'pruned-history', type: 'queryHistory', payload: { sessionId, limit: 10 } });
    expect((pruned.result as { events: TimelineEvent[] }).events.map((event) => event.seq)).toEqual([3, 4]);

    expect(await request({ id: 'delete', type: 'deleteSession', payload: { sessionId } }))
      .toMatchObject({ id: 'delete', ok: true, result: true });
    const deleted = await request({ id: 'deleted-history', type: 'queryHistory', payload: { sessionId, limit: 10 } });
    expect((deleted.result as { events: TimelineEvent[] }).events).toEqual([]);

    expect(await request({ id: 'checkpoint', type: 'checkpointIfNeeded', payload: {} }))
      .toMatchObject({ id: 'checkpoint', ok: true, result: true });
    expect(await request({ id: 'shutdown', type: 'shutdown', payload: {} }))
      .toMatchObject({ id: 'shutdown', ok: true, result: true });
    expect(close).toHaveBeenCalledTimes(1);
  });

  it('returns an error response when a malformed worker request reaches the dispatcher', async () => {
    const { request } = await loadWorker();

    const response = await request({
      id: 'bad-history',
      type: 'queryHistory',
      payload: null,
    });

    expect(response.ok).toBe(false);
    expect(response.error).toMatch(/Cannot read/);
  });

  it('enables INCREMENTAL auto_vacuum for new DBs and reclaims free pages after prune and delete', async () => {
    const { request, dbPath } = await loadWorker();
    const sessionA = 'vac_session_a';
    const sessionB = 'vac_session_b';
    const timelineDir = join(tempHome!, '.imcodes', 'timeline');
    mkdirSync(timelineDir, { recursive: true });
    const bigText = 'payload-'.repeat(120);

    const buildEvents = (sessionId: string, count: number) =>
      Array.from({ length: count }, (_, idx) =>
        makeEvent(sessionId, idx + 1, 'assistant.text', { text: `${idx}-${bigText}`, streaming: false }, 10_000 + idx),
      );
    const eventsA = buildEvents(sessionA, 300);
    const eventsB = buildEvents(sessionB, 300);
    writeFileSync(join(timelineDir, `${sessionA}.jsonl`), eventsA.map((e) => JSON.stringify(e)).join('\n') + '\n');
    writeFileSync(join(timelineDir, `${sessionB}.jsonl`), eventsB.map((e) => JSON.stringify(e)).join('\n') + '\n');

    expect((await request({ id: 'r-a', type: 'rebuildSession', payload: { sessionId: sessionA } })).ok).toBe(true);
    expect((await request({ id: 'r-b', type: 'rebuildSession', payload: { sessionId: sessionB } })).ok).toBe(true);
    expect((await request({ id: 'ckpt-1', type: 'checkpointIfNeeded', payload: {} })).ok).toBe(true);

    const inspectDb = new DatabaseSync(dbPath, { readOnly: true });
    expect(Number((inspectDb.prepare('PRAGMA auto_vacuum').get() as { auto_vacuum: number | bigint }).auto_vacuum)).toBe(2);
    inspectDb.close();

    // Force WAL truncation before measuring baseline size.
    const adminDb = new DatabaseSync(dbPath);
    adminDb.exec('PRAGMA wal_checkpoint(TRUNCATE);');
    const sizeBeforePrune = statSync(dbPath).size;
    adminDb.close();

    expect((await request({
      id: 'prune-a',
      type: 'pruneSessionToAuthoritative',
      payload: { sessionId: sessionA, keepLast: 5 },
    })).ok).toBe(true);
    expect((await request({ id: 'ckpt-prune', type: 'checkpointIfNeeded', payload: {} })).ok).toBe(true);

    const afterPruneDb = new DatabaseSync(dbPath, { readOnly: true });
    const freelistAfterPrune = Number((afterPruneDb.prepare('PRAGMA freelist_count').get() as { freelist_count: number | bigint }).freelist_count);
    afterPruneDb.close();
    const sizeAfterPrune = statSync(dbPath).size;
    expect(freelistAfterPrune).toBeLessThan(64);
    expect(sizeAfterPrune).toBeLessThan(sizeBeforePrune);

    expect((await request({ id: 'del-b', type: 'deleteSession', payload: { sessionId: sessionB } })).ok).toBe(true);
    expect((await request({ id: 'ckpt-del', type: 'checkpointIfNeeded', payload: {} })).ok).toBe(true);
    const afterDeleteDb = new DatabaseSync(dbPath, { readOnly: true });
    const freelistAfterDelete = Number((afterDeleteDb.prepare('PRAGMA freelist_count').get() as { freelist_count: number | bigint }).freelist_count);
    afterDeleteDb.close();
    const sizeAfterDelete = statSync(dbPath).size;
    expect(freelistAfterDelete).toBeLessThan(64);
    expect(sizeAfterDelete).toBeLessThan(sizeAfterPrune);
  });

  it('does not run over-budget synchronous WAL checkpoints while a reader holds a large WAL, then shrinks on maintenance', async () => {
    const configPath = join(tmpdir(), `imcodes-ret-large-wal-${Date.now()}-${Math.random().toString(16).slice(2)}.json`);
    const dayMs = HISTORY_RETENTION.dayMs;
    const enabledAt = Date.now() - 2 * dayMs;
    writeFileSync(configPath, JSON.stringify({ keepDays: 1, enabledAt }));
    try {
      const { request, dbPath } = await loadWorker({
        retention: { configPath, dayMs, maxDays: HISTORY_RETENTION.maxDays, retryMs: 60_000, batchSize: 500 },
      });
      // Ensure schema & wal_autocheckpoint=0 are initialized.
      expect((await request({ id: 'init', type: 'queryHistory', payload: { sessionId: 'none', limit: 1 } })).ok).toBe(true);

      const bigText = 'backlog-'.repeat(180);
      const nowMs = Date.now();
      const oldTs = enabledAt - 10 * dayMs;
      const freshTs = nowMs + 10 * dayMs;
      const seeder = new DatabaseSync(dbPath);
      seeder.exec('PRAGMA wal_autocheckpoint = 0;');
      const insert = seeder.prepare(`INSERT INTO timeline_projection_events
        (session_id, append_ordinal, event_id, ts, seq, epoch, type, source, confidence, text, payload_json, created_at, updated_at)
        VALUES (?, ?, ?, ?, ?, 1, 'assistant.text', 'daemon', 'high', ?, ?, ?, ?)`);
      seeder.prepare(`INSERT INTO timeline_projection_sessions VALUES ('s_del', 1200, 0, 0, 1, 'ready', NULL)`).run();
      seeder.prepare(`INSERT INTO timeline_projection_sessions VALUES ('s_ret', 1200, 0, 0, 1, 'ready', NULL)`).run();
      seeder.exec('BEGIN');
      for (let i = 1; i <= 1200; i += 1) {
        insert.run('s_del', i, `del-${i}`, freshTs + i, i, bigText, JSON.stringify({ text: bigText }), freshTs + i, freshTs + i);
        insert.run('s_ret', i, `ret-${i}`, oldTs + i, i, bigText, JSON.stringify({ text: bigText }), oldTs + i, oldTs + i);
      }
      seeder.exec('COMMIT');
      seeder.exec('PRAGMA wal_checkpoint(TRUNCATE);');
      const dbSizeBaseline = statSync(dbPath).size;

      // Build a large >1500-frame WAL backlog while holding an active reader snapshot.
      const reader = new DatabaseSync(dbPath, { readOnly: true });
      reader.exec('BEGIN; SELECT count(*) FROM timeline_projection_events;');
      seeder.prepare(`INSERT INTO timeline_projection_sessions VALUES ('s_wal', 1500, 0, 0, 1, 'ready', NULL)`).run();
      seeder.exec('BEGIN');
      for (let i = 1; i <= 1500; i += 1) {
        insert.run('s_wal', i, `wal-${i}`, freshTs + 10_000 + i, i, bigText, JSON.stringify({ text: bigText }), freshTs + i, freshTs + i);
      }
      seeder.exec('COMMIT');
      seeder.close();

      const walPath = `${dbPath}-wal`;
      const walBytesBeforeCleanup = statSync(walPath).size;
      expect(walBytesBeforeCleanup).toBeGreaterThan(1500 * 4096);

      // Directly observe all SQL checkpoint invocations (both exec and prepare) during foreground cleanup.
      const execSpy = vi.spyOn(DatabaseSync.prototype, 'exec');
      const prepareSpy = vi.spyOn(DatabaseSync.prototype, 'prepare');
      try {
        // Foreground cleanup requests (deleteSession + retentionTick) must NOT invoke any wal_checkpoint
        // while WAL exceeds budget and a reader holds a snapshot.
        expect((await request({ id: 'del-large', type: 'deleteSession', payload: { sessionId: 's_del' } })).ok).toBe(true);
        const retRes = await request({ id: 'tick-large', type: 'retentionTick', payload: { now: nowMs + dayMs } });
        expect(retRes.ok).toBe(true);
        expect((retRes.result as { deleted: number }).deleted).toBe(1200);

        const fgExecCkpts = execSpy.mock.calls.filter(([sql]) => typeof sql === 'string' && /wal_checkpoint/i.test(sql));
        const fgPrepCkpts = prepareSpy.mock.calls.filter(([sql]) => typeof sql === 'string' && /wal_checkpoint/i.test(sql));
        expect(fgExecCkpts).toHaveLength(0);
        expect(fgPrepCkpts).toHaveLength(0);
        expect(statSync(walPath).size).toBeGreaterThanOrEqual(walBytesBeforeCleanup);

        // Release reader snapshot and wait WITHOUT sending any manual checkpointIfNeeded RPC or extra writes:
        // coalesced deferred background maintenance must automatically truncate WAL and shrink main DB on disk.
        reader.exec('COMMIT');
        reader.close();

        const deadline = Date.now() + 5_000;
        while (Date.now() < deadline && (statSync(walPath).size > 0 || statSync(dbPath).size >= dbSizeBaseline)) {
          await new Promise((resolve) => setTimeout(resolve, 40));
        }
        expect(statSync(walPath).size).toBe(0);
        expect(statSync(dbPath).size).toBeLessThan(dbSizeBaseline);
      } finally {
        execSpy.mockRestore();
        prepareSpy.mockRestore();
      }
    } finally {
      rmSync(configPath, { force: true });
    }
  });

  it('reclaims space after retentionTick and tolerates busy locks without blocking readers', async () => {
    const configPath = join(tmpdir(), `imcodes-ret-cfg-${Date.now()}-${Math.random().toString(16).slice(2)}.json`);
    const dayMs = HISTORY_RETENTION.dayMs;
    const enabledAt = Date.now() - 2 * dayMs;
    writeFileSync(configPath, JSON.stringify({ keepDays: 1, enabledAt }));
    try {
      const { request, dbPath, workerMod } = await loadWorker({
        retention: { configPath, dayMs, maxDays: HISTORY_RETENTION.maxDays, retryMs: 60_000, batchSize: 500 },
      });
      const sessionId = 'vac_retention_session';
      const timelineDir = join(tempHome!, '.imcodes', 'timeline');
      mkdirSync(timelineDir, { recursive: true });
      const bigText = 'retention-'.repeat(120);
      const oldTs = enabledAt - 10 * dayMs;
      const lines = Array.from({ length: 700 }, (_, idx) =>
        JSON.stringify(makeEvent(sessionId, idx + 1, 'assistant.text', { text: `${idx}-${bigText}`, streaming: false }, oldTs + idx)),
      ).join('\n') + '\n';
      writeFileSync(join(timelineDir, `${sessionId}.jsonl`), lines);
      expect((await request({ id: 'r-ret', type: 'rebuildSession', payload: { sessionId } })).ok).toBe(true);

      const adminDb = new DatabaseSync(dbPath);
      adminDb.exec('PRAGMA wal_checkpoint(TRUNCATE);');
      const sizeBeforeRetention = statSync(dbPath).size;
      adminDb.close();

      const retRes = await request({ id: 'tick', type: 'retentionTick', payload: { now: Date.now() + dayMs } });
      expect(retRes.ok).toBe(true);
      expect((retRes.result as { deleted: number }).deleted).toBe(700);
      expect((await request({ id: 'ckpt-ret', type: 'checkpointIfNeeded', payload: {} })).ok).toBe(true);
      const sizeAfterRetention = statSync(dbPath).size;
      expect(sizeAfterRetention).toBeLessThan(sizeBeforeRetention);

      // Simulate external write contention and verify bounded maybeIncrementalVacuum degrades cleanly.
      const dbConn = new DatabaseSync(dbPath);
      const contender = new DatabaseSync(dbPath);
      try {
        dbConn.exec('BEGIN IMMEDIATE');
        for (let i = 0; i < 400; i += 1) {
          dbConn.prepare(`INSERT INTO timeline_projection_events
            (session_id, append_ordinal, event_id, ts, seq, epoch, type, source, confidence, text, payload_json, created_at, updated_at)
            VALUES (?, ?, ?, ?, ?, 1, 'assistant.text', 'daemon', 'high', ?, ?, ?, ?)`)
            .run('busy_s', i + 1, `e-${i}`, oldTs, i + 1, bigText, JSON.stringify({ text: bigText }), oldTs, oldTs);
        }
        dbConn.exec("DELETE FROM timeline_projection_events WHERE session_id = 'busy_s'");
        dbConn.exec('COMMIT');

        contender.exec('BEGIN IMMEDIATE');
        expect(() => workerMod.maybeIncrementalVacuum(dbConn, 64, 1)).not.toThrow();
        contender.exec('ROLLBACK');
        const timeoutRow = dbConn.prepare('PRAGMA busy_timeout').get() as Record<string, unknown>;
        expect(Number(timeoutRow.timeout ?? timeoutRow.busy_timeout)).toBe(5000);
      } finally {
        try { contender.close(); } catch { /* ignore */ }
        dbConn.close();
      }
    } finally {
      rmSync(configPath, { force: true });
    }
  });

  it('preserves full backward compatibility with legacy auto_vacuum=0 databases', async () => {
    const legacySession = 'legacy_vac_0';
    const { request, dbPath } = await loadWorker({
      prepareDb: (path) => {
        const seed = new DatabaseSync(path);
        seed.exec(`
          PRAGMA auto_vacuum = NONE;
          PRAGMA journal_mode = WAL;
          CREATE TABLE IF NOT EXISTS timeline_projection_events (
            session_id TEXT NOT NULL,
            append_ordinal INTEGER NOT NULL,
            event_id TEXT NOT NULL,
            ts INTEGER NOT NULL,
            seq INTEGER NOT NULL,
            epoch INTEGER NOT NULL,
            type TEXT NOT NULL,
            source TEXT NOT NULL,
            confidence TEXT NOT NULL,
            streaming INTEGER NOT NULL DEFAULT 0,
            hidden INTEGER NOT NULL DEFAULT 0,
            text TEXT,
            payload_json TEXT NOT NULL,
            created_at INTEGER NOT NULL,
            updated_at INTEGER NOT NULL,
            PRIMARY KEY(session_id, append_ordinal)
          );
          CREATE TABLE IF NOT EXISTS timeline_projection_sessions (
            session_id TEXT PRIMARY KEY,
            last_projected_append_ordinal INTEGER NOT NULL,
            source_file_size_bytes INTEGER NOT NULL,
            source_file_mtime_ms INTEGER NOT NULL,
            projection_version INTEGER NOT NULL,
            status TEXT NOT NULL,
            last_rebuilt_at INTEGER
          );
        `);
        seed.close();
      },
    });

    const timelineDir = join(tempHome!, '.imcodes', 'timeline');
    mkdirSync(timelineDir, { recursive: true });
    const events = Array.from({ length: 200 }, (_, idx) =>
      makeEvent(legacySession, idx + 1, 'assistant.text', { text: `legacy-${idx}`, streaming: false }, 100 + idx),
    );
    writeFileSync(join(timelineDir, `${legacySession}.jsonl`), events.map((e) => JSON.stringify(e)).join('\n') + '\n');

    expect((await request({ id: 'leg-rebuild', type: 'rebuildSession', payload: { sessionId: legacySession } })).ok).toBe(true);
    expect((await request({ id: 'leg-prune', type: 'pruneSessionToAuthoritative', payload: { sessionId: legacySession, keepLast: 10 } })).ok).toBe(true);
    expect((await request({ id: 'leg-delete', type: 'deleteSession', payload: { sessionId: legacySession } })).ok).toBe(true);

    const checkDb = new DatabaseSync(dbPath, { readOnly: true });
    expect(Number((checkDb.prepare('PRAGMA auto_vacuum').get() as { auto_vacuum: number | bigint }).auto_vacuum)).toBe(0);
    checkDb.close();
  });

  it('isolates large-WAL checkpoint behind an independent worker so queryHistory answers while checkpoint pauses at a barrier', async () => {
    const { request, dbPath, workerMod } = await loadWorker();
    expect((await request({ id: 'init', type: 'queryHistory', payload: { sessionId: 'none', limit: 1 } })).ok).toBe(true);

    const bigText = 'barrier-'.repeat(180);
    const timelineDir = join(tempHome!, '.imcodes', 'timeline');
    mkdirSync(timelineDir, { recursive: true });
    const readJsonlPath = join(timelineDir, 's_read.jsonl');
    writeFileSync(readJsonlPath, 'placeholder\n');
    const readStat = statSync(readJsonlPath);
    const seeder = new DatabaseSync(dbPath);
    seeder.exec('PRAGMA wal_autocheckpoint = 0;');
    const insert = seeder.prepare(`INSERT INTO timeline_projection_events
      (session_id, append_ordinal, event_id, ts, seq, epoch, type, source, confidence, text, payload_json, created_at, updated_at)
      VALUES (?, ?, ?, ?, ?, 1, 'assistant.text', 'daemon', 'high', ?, ?, ?, ?)`);
    seeder.prepare(`INSERT INTO timeline_projection_sessions VALUES ('s_del', 1500, 0, 0, 1, 'ready', NULL)`).run();
    seeder.prepare(`INSERT INTO timeline_projection_sessions VALUES ('s_read', 300, ?, ?, 1, 'ready', NULL)`)
      .run(readStat.size, Math.trunc(readStat.mtimeMs));
    seeder.exec('BEGIN');
    for (let i = 1; i <= 1500; i += 1) {
      insert.run('s_del', i, `del-${i}`, 10_000 + i, i, bigText, JSON.stringify({ text: bigText }), 10_000 + i, 10_000 + i);
    }
    for (let i = 1; i <= 300; i += 1) {
      insert.run('s_read', i, `read-${i}`, 20_000 + i, i, bigText, JSON.stringify({ text: bigText }), 20_000 + i, 20_000 + i);
    }
    seeder.exec('COMMIT');
    seeder.exec('PRAGMA wal_checkpoint(TRUNCATE);');
    const dbSizeBaseline = statSync(dbPath).size;

    // Grow WAL >1,500 frames with additional s_del2 rows that will also be deleted, leaving only s_read (300 rows).
    seeder.prepare(`INSERT INTO timeline_projection_sessions VALUES ('s_del2', 1500, 0, 0, 1, 'ready', NULL)`).run();
    seeder.exec('BEGIN');
    for (let i = 1; i <= 1500; i += 1) {
      insert.run('s_del2', i, `del2-${i}`, 30_000 + i, i, bigText, JSON.stringify({ text: bigText }), 30_000 + i, 30_000 + i);
    }
    seeder.exec('COMMIT');
    seeder.close();

    let enteredResolve!: () => void;
    const barrierEntered = new Promise<void>((resolve) => { enteredResolve = resolve; });
    let releaseBarrier!: () => void;
    const barrierHold = new Promise<void>((resolve) => { releaseBarrier = resolve; });
    let runnerCalls = 0;

    workerMod.setLargeWalCheckpointRunnerForTests(async (defaultRunner) => {
      runnerCalls += 1;
      enteredResolve();
      await barrierHold;
      return defaultRunner();
    });

    try {
      expect((await request({ id: 'del-barrier', type: 'deleteSession', payload: { sessionId: 's_del' } })).ok).toBe(true);
      expect((await request({ id: 'del2-barrier', type: 'deleteSession', payload: { sessionId: 's_del2' } })).ok).toBe(true);
      await barrierEntered;

      // While isolated checkpoint is stuck on the barrier, queryHistory on the projection worker responds immediately.
      const t0 = Date.now();
      const queryRes = await request({ id: 'q-during-barrier', type: 'queryHistory', payload: { sessionId: 's_read', limit: 5 } });
      expect(queryRes.ok).toBe(true);
      expect((queryRes.result as { events: TimelineEvent[] }).events).toHaveLength(5);
      expect(Date.now() - t0).toBeLessThan(500);

      // Re-invoking runDeferredMaintenance while already running coalesces cleanly to the single in-flight task.
      await workerMod.runDeferredMaintenance();
      expect(runnerCalls).toBe(1);

      releaseBarrier();
      const walPath = `${dbPath}-wal`;
      const deadline = Date.now() + 5_000;
      while (Date.now() < deadline && (statSync(walPath).size > 0 || statSync(dbPath).size >= dbSizeBaseline)) {
        await new Promise((resolve) => setTimeout(resolve, 40));
      }
      expect(statSync(walPath).size).toBe(0);
      expect(statSync(dbPath).size).toBeLessThan(dbSizeBaseline);
    } finally {
      workerMod.setLargeWalCheckpointRunnerForTests(undefined);
    }
  });

  it('uses unified single-timer exponential backoff under persistent locks, low-freq cooldown, recovers after unlock, and stops on shutdown', async () => {
    vi.useFakeTimers();
    const recordedDelays: number[] = [];
    const realSetTimeout = globalThis.setTimeout;
    const setTimeoutSpy = vi.spyOn(globalThis, 'setTimeout').mockImplementation(((fn: (...args: unknown[]) => void, delay?: number, ...args: unknown[]) => {
      recordedDelays.push(Number(delay ?? 0));
      return realSetTimeout(fn, delay, ...args);
    }) as typeof setTimeout);

    const { request, dbPath, workerMod } = await loadWorker();
    expect((await request({ id: 'init-ft', type: 'queryHistory', payload: { sessionId: 'none', limit: 1 } })).ok).toBe(true);

    const bigText = 'lock-'.repeat(300);
    const seeder = new DatabaseSync(dbPath);
    seeder.exec('PRAGMA wal_autocheckpoint = 0;');
    const insert = seeder.prepare(`INSERT INTO timeline_projection_events
      (session_id, append_ordinal, event_id, ts, seq, epoch, type, source, confidence, text, payload_json, created_at, updated_at)
      VALUES (?, ?, ?, ?, ?, 1, 'assistant.text', 'daemon', 'high', ?, ?, ?, ?)`);
    seeder.prepare(`INSERT INTO timeline_projection_sessions VALUES ('s_lock', 900, 0, 0, 1, 'ready', NULL)`).run();
    seeder.exec('BEGIN');
    for (let i = 1; i <= 900; i += 1) {
      insert.run('s_lock', i, `lk-${i}`, 1_000 + i, i, bigText, JSON.stringify({ text: bigText }), 1_000 + i, 1_000 + i);
    }
    seeder.exec('COMMIT');
    seeder.exec('PRAGMA wal_checkpoint(TRUNCATE);');
    const dbSizeBaseline = statSync(dbPath).size;

    // Delete 150 rows externally (~125 pages) so maybeIncrementalVacuum can be tested directly for zero side-effect timers.
    seeder.exec("DELETE FROM timeline_projection_events WHERE session_id = 's_lock' AND append_ordinal <= 150;");
    const vacDirect = workerMod.maybeIncrementalVacuum(seeder, 64, 1);
    expect(vacDirect.needsMaintenance).toBe(true);
    expect(vi.getTimerCount()).toBe(0);
    seeder.close();

    // Hold persistent write lock across 14 scheduled maintenance attempts.
    const blocker = new DatabaseSync(dbPath);
    try {
      setTimeoutSpy.mockClear();
      recordedDelays.length = 0;
      expect((await request({ id: 'del-ft', type: 'deleteSession', payload: { sessionId: 's_lock' } })).ok).toBe(true);
      expect(vi.getTimerCount()).toBe(1);

      blocker.exec('BEGIN IMMEDIATE');
      for (let attempt = 0; attempt < 14; attempt += 1) {
        await vi.advanceTimersToNextTimerAsync();
        expect(vi.getTimerCount()).toBe(1);
      }

      // First call is 100ms, retries strictly back off exponentially (200, 400, ... -> 30000),
      // and attempts >= 12 drop to 300_000ms low-frequency cooldown (never 100ms hot looping).
      expect(recordedDelays[0]).toBe(100);
      expect(recordedDelays[1]).toBe(200);
      expect(recordedDelays[2]).toBe(400);
      expect(recordedDelays.slice(0, 13).some((d) => d === 30_000)).toBe(true);
      expect(recordedDelays[13]).toBe(300_000);
      expect(recordedDelays[14]).toBe(300_000);

      // Release persistent lock and advance to next tick -> maintenance finishes and clears timers.
      blocker.exec('ROLLBACK');
      await vi.advanceTimersToNextTimerAsync();
      expect(vi.getTimerCount()).toBe(0);
      expect(statSync(`${dbPath}-wal`).size).toBe(0);
      expect(statSync(dbPath).size).toBeLessThan(dbSizeBaseline);

      // Seed >576 pages so deleteSession leaves freelist>=64 and arms 1 timer, then verify shutdown cancels it.
      const resched = new DatabaseSync(dbPath);
      resched.prepare(`INSERT INTO timeline_projection_sessions VALUES ('s_lock2', 900, 0, 0, 1, 'ready', NULL)`).run();
      resched.exec('BEGIN');
      for (let i = 1; i <= 900; i += 1) {
        resched.prepare(`INSERT INTO timeline_projection_events
          (session_id, append_ordinal, event_id, ts, seq, epoch, type, source, confidence, text, payload_json, created_at, updated_at)
          VALUES ('s_lock2', ?, ?, ?, ?, 1, 'assistant.text', 'daemon', 'high', ?, ?, ?, ?)`)
          .run(i, `l2-${i}`, i, i, bigText, JSON.stringify({ text: bigText }), i, i);
      }
      resched.exec('COMMIT');
      resched.close();
      expect((await request({ id: 'del-sd', type: 'deleteSession', payload: { sessionId: 's_lock2' } })).ok).toBe(true);
      expect(vi.getTimerCount()).toBe(1);
      expect((await request({ id: 'sd', type: 'shutdown', payload: {} })).ok).toBe(true);
      expect(vi.getTimerCount()).toBe(0);
    } finally {
      setTimeoutSpy.mockRestore();
      try { blocker.close(); } catch { /* ignore */ }
    }
  });

  it('catches non-busy disk-full maintenance errors without unhandled rejections, keeps queryHistory responsive, and converges cleanly', async () => {
    vi.useFakeTimers();
    const unhandled: unknown[] = [];
    const onUnhandled = (reason: unknown) => { unhandled.push(reason); };
    process.on('unhandledRejection', onUnhandled);

    const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const { request, dbPath, workerMod } = await loadWorker();
    expect((await request({ id: 'init-err', type: 'queryHistory', payload: { sessionId: 'none', limit: 1 } })).ok).toBe(true);

    const bigText = 'diskfull-'.repeat(180);
    const seeder = new DatabaseSync(dbPath);
    seeder.exec('PRAGMA wal_autocheckpoint = 0;');
    const insert = seeder.prepare(`INSERT INTO timeline_projection_events
      (session_id, append_ordinal, event_id, ts, seq, epoch, type, source, confidence, text, payload_json, created_at, updated_at)
      VALUES (?, ?, ?, ?, ?, 1, 'assistant.text', 'daemon', 'high', ?, ?, ?, ?)`);
    const timelineDir = join(tempHome!, '.imcodes', 'timeline');
    mkdirSync(timelineDir, { recursive: true });
    const errQJsonlPath = join(timelineDir, 's_err_q.jsonl');
    writeFileSync(errQJsonlPath, 'placeholder\n');
    const errQStat = statSync(errQJsonlPath);
    seeder.prepare(`INSERT INTO timeline_projection_sessions VALUES ('s_err_del', 1500, 0, 0, 1, 'ready', NULL)`).run();
    seeder.prepare(`INSERT INTO timeline_projection_sessions VALUES ('s_err_q', 300, ?, ?, 1, 'ready', NULL)`)
      .run(errQStat.size, Math.trunc(errQStat.mtimeMs));
    seeder.exec('BEGIN');
    for (let i = 1; i <= 1500; i += 1) {
      insert.run('s_err_del', i, `ed-${i}`, i, i, bigText, JSON.stringify({ text: bigText }), i, i);
    }
    for (let i = 1; i <= 300; i += 1) {
      insert.run('s_err_q', i, `eq-${i}`, i, i, bigText, JSON.stringify({ text: bigText }), i, i);
    }
    seeder.exec('COMMIT');
    seeder.exec('PRAGMA wal_checkpoint(TRUNCATE);');
    const dbSizeBaseline = statSync(dbPath).size;
    // Grow WAL >1,500 frames by adding more s_err_del rows that will also be deleted.
    seeder.exec('BEGIN');
    for (let i = 1501; i <= 3000; i += 1) {
      insert.run('s_err_del', i, `ed-${i}`, i, i, bigText, JSON.stringify({ text: bigText }), i, i);
    }
    seeder.exec('COMMIT');
    seeder.close();

    let failCount = 0;
    let recoveryCkptPromise: Promise<unknown> | null = null;
    workerMod.setLargeWalCheckpointRunnerForTests(async (defaultRunner) => {
      failCount += 1;
      if (failCount <= 2) {
        throw new Error('SQLITE_FULL: database or disk is full');
      }
      recoveryCkptPromise = defaultRunner();
      return recoveryCkptPromise;
    });

    try {
      expect((await request({ id: 'del-full', type: 'deleteSession', payload: { sessionId: 's_err_del' } })).ok).toBe(true);

      // Run two failing deferred maintenance ticks -> no unhandledRejection, warning rate-limited once, queryHistory works.
      await vi.advanceTimersToNextTimerAsync();
      await vi.advanceTimersToNextTimerAsync();
      expect(failCount).toBe(2);
      expect(unhandled).toHaveLength(0);
      expect(warnSpy).toHaveBeenCalledTimes(1);

      const qRes = await request({ id: 'q-after-err', type: 'queryHistory', payload: { sessionId: 's_err_q', limit: 5 } });
      expect(qRes.ok).toBe(true);
      expect((qRes.result as { events: TimelineEvent[] }).events).toHaveLength(5);

      // Third tick recovers and completes large-WAL checkpoint + shrinkage cleanly.
      await vi.advanceTimersToNextTimerAsync();
      vi.useRealTimers();
      if (recoveryCkptPromise) await recoveryCkptPromise;
      const deadline = Date.now() + 5_000;
      while (Date.now() < deadline && (statSync(`${dbPath}-wal`).size > 0 || statSync(dbPath).size >= dbSizeBaseline)) {
        await new Promise((resolve) => setTimeout(resolve, 25));
      }
      expect(failCount).toBe(3);
      expect(statSync(`${dbPath}-wal`).size).toBe(0);
      expect(statSync(dbPath).size).toBeLessThan(dbSizeBaseline);
      expect((await request({ id: 'sd-err', type: 'shutdown', payload: {} })).ok).toBe(true);
    } finally {
      workerMod.setLargeWalCheckpointRunnerForTests(undefined);
      process.off('unhandledRejection', onUnhandled);
    }
  });

  it('does not reopen SQLite or leak timers when shutdown is issued concurrently during yielding retention batches', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'setInterval', 'clearInterval'] });
    const configPath = join(tmpdir(), `imcodes-ret-conc-sd-${Date.now()}-${Math.random().toString(16).slice(2)}.json`);
    const dayMs = HISTORY_RETENTION.dayMs;
    const enabledAt = Date.now() - 2 * dayMs;
    writeFileSync(configPath, JSON.stringify({ keepDays: 1, enabledAt }));
    try {
      const { request, dbPath } = await loadWorker({
        retention: { configPath, dayMs, maxDays: HISTORY_RETENTION.maxDays, retryMs: 60_000, batchSize: 50 },
      });
      expect((await request({ id: 'init', type: 'queryHistory', payload: { sessionId: 'none', limit: 1 } })).ok).toBe(true);

      const bigText = 'retention-conc-'.repeat(20);
      const nowMs = Date.now();
      const oldTs = enabledAt - 10 * dayMs;
      const seeder = new DatabaseSync(dbPath);
      seeder.exec('PRAGMA wal_autocheckpoint = 0;');
      const insert = seeder.prepare(`INSERT INTO timeline_projection_events
        (session_id, append_ordinal, event_id, ts, seq, epoch, type, source, confidence, text, payload_json, created_at, updated_at)
        VALUES (?, ?, ?, ?, ?, 1, 'assistant.text', 'daemon', 'high', ?, ?, ?, ?)`);
      seeder.prepare(`INSERT INTO timeline_projection_sessions VALUES ('s_conc', 300, 0, 0, 1, 'ready', NULL)`).run();
      seeder.exec('BEGIN');
      for (let i = 1; i <= 300; i += 1) {
        insert.run('s_conc', i, `conc-${i}`, oldTs + i, i, bigText, JSON.stringify({ text: bigText }), oldTs + i, oldTs + i);
      }
      seeder.exec('COMMIT');
      seeder.close();

      // Dispatch retentionTick across multiple batches (batchSize 50, 300 rows = 6 batches)
      // and issue shutdown concurrently while it yields.
      const tickPromise = request({ id: 'tick-conc', type: 'retentionTick', payload: { now: nowMs + dayMs } });
      const shutdownPromise = request({ id: 'sd-conc', type: 'shutdown', payload: {} });

      const [tickRes, shutRes] = await Promise.all([tickPromise, shutdownPromise]);
      expect(shutRes.ok).toBe(true);
      expect(shutRes.result).toBe(true);
      expect(tickRes.ok).toBe(true);
      expect(tickRes.result).toMatchObject({ interrupted: true });
      expect(vi.getTimerCount()).toBe(0);

      // Verify SQLite was closed and not reopened: rmSync of the database file and directory succeeds cleanly
      expect(() => rmSync(dbPath, { force: true })).not.toThrow();
    } finally {
      try { rmSync(configPath, { force: true }); } catch { /* ignore */ }
    }
  });

  it('keeps shutdown pending while initial yielding retentionTick completes, rejecting second skipped tick', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'setInterval', 'clearInterval'] });
    const configPath = join(tmpdir(), `imcodes-ret-yield-sd-${Date.now()}-${Math.random().toString(16).slice(2)}.json`);
    const dayMs = HISTORY_RETENTION.dayMs;
    const enabledAt = Date.now() - 2 * dayMs;
    writeFileSync(configPath, JSON.stringify({ keepDays: 1, enabledAt }));
    try {
      const { request, dbPath } = await loadWorker({
        retention: { configPath, dayMs, maxDays: HISTORY_RETENTION.maxDays, retryMs: 60_000, batchSize: 50 },
      });
      expect((await request({ id: 'init', type: 'queryHistory', payload: { sessionId: 'none', limit: 1 } })).ok).toBe(true);

      const bigText = 'retention-yield-'.repeat(20);
      const nowMs = Date.now();
      const oldTs = enabledAt - 10 * dayMs;
      const seeder = new DatabaseSync(dbPath);
      seeder.exec('PRAGMA wal_autocheckpoint = 0;');
      const insert = seeder.prepare(`INSERT INTO timeline_projection_events
        (session_id, append_ordinal, event_id, ts, seq, epoch, type, source, confidence, text, payload_json, created_at, updated_at)
        VALUES (?, ?, ?, ?, ?, 1, 'assistant.text', 'daemon', 'high', ?, ?, ?, ?)`);
      seeder.prepare(`INSERT INTO timeline_projection_sessions VALUES ('s_yield', 300, 0, 0, 1, 'ready', NULL)`).run();
      seeder.exec('BEGIN');
      for (let i = 1; i <= 300; i += 1) {
        insert.run('s_yield', i, `y-${i}`, oldTs + i, i, bigText, JSON.stringify({ text: bigText }), oldTs + i, oldTs + i);
      }
      seeder.exec('COMMIT');
      seeder.close();

      // Dispatch tick 1 which yields after batch 1
      const tick1Promise = request({ id: 'tick-1', type: 'retentionTick', payload: { now: nowMs + dayMs } });

      // While tick 1 is running, dispatch a second tick -> must return { skipped: true } without overwriting activeRetentionPromise
      const tick2Res = await request({ id: 'tick-2', type: 'retentionTick', payload: { now: nowMs + dayMs } });
      expect(tick2Res.ok).toBe(true);
      expect(tick2Res.result).toMatchObject({ skipped: true });

      // Dispatch shutdown: shutdown must remain pending and NOT settle before tick 1 completes
      let shutdownSettled = false;
      const shutdownPromise = request({ id: 'sd-yield', type: 'shutdown', payload: {} });
      shutdownPromise.then(() => { shutdownSettled = true; });

      await Promise.resolve();
      await Promise.resolve();
      expect(shutdownSettled).toBe(false);

      // Now tick 1 resolves
      const [tick1Res, shutRes] = await Promise.all([tick1Promise, shutdownPromise]);
      expect(shutdownSettled).toBe(true);
      expect(shutRes.ok).toBe(true);
      expect(shutRes.result).toBe(true);
      expect(tick1Res.ok).toBe(true);
      expect(tick1Res.result).toMatchObject({ interrupted: true });
      expect(vi.getTimerCount()).toBe(0);

      expect(() => rmSync(dbPath, { force: true })).not.toThrow();
    } finally {
      try { rmSync(configPath, { force: true }); } catch { /* ignore */ }
    }
  });

  it('does not prematurely confirm shutdown when checkpoint worker posts message before exit', async () => {
    const { request, dbPath, workerMod } = await loadWorker();
    expect((await request({ id: 'init-cw', type: 'queryHistory', payload: { sessionId: 'none', limit: 1 } })).ok).toBe(true);

    const bigText = 'big-wal-'.repeat(200);
    const reader = new DatabaseSync(dbPath, { readOnly: true });
    reader.exec('BEGIN; SELECT count(*) FROM timeline_projection_sessions;');
    const seeder = new DatabaseSync(dbPath);
    seeder.exec('PRAGMA wal_autocheckpoint = 0;');
    const insert = seeder.prepare(`INSERT INTO timeline_projection_events
      (session_id, append_ordinal, event_id, ts, seq, epoch, type, source, confidence, text, payload_json, created_at, updated_at)
      VALUES (?, ?, ?, ?, ?, 1, 'assistant.text', 'daemon', 'high', ?, ?, ?, ?)`);
    seeder.prepare(`INSERT INTO timeline_projection_sessions VALUES ('s_wal', 1200, 0, 0, 1, 'ready', NULL)`).run();
    seeder.exec('BEGIN');
    for (let i = 1; i <= 1200; i += 1) {
      insert.run('s_wal', i, `w-${i}`, i, i, bigText, JSON.stringify({ text: bigText }), i, i);
    }
    seeder.exec('COMMIT');
    seeder.close();
    reader.exec('COMMIT;');
    reader.close();

    class FakeMaintenanceWorker extends EventEmitter {
      unref = vi.fn();
      terminate = vi.fn(async () => {
        // Controlled: terminate does not immediately exit until we simulate it
      });
    }

    let fakeWorker: FakeMaintenanceWorker | null = null;
    let factoryCalls = 0;
    workerMod.setMaintenanceWorkerFactoryForTests(() => {
      factoryCalls += 1;
      fakeWorker = new FakeMaintenanceWorker();
      return fakeWorker as unknown as import('node:worker_threads').Worker;
    });

    try {
      // Start deferred maintenance checkpoint
      const checkpointPromise = workerMod.runDeferredMaintenance();
      await Promise.resolve();
      await Promise.resolve();
      expect(fakeWorker).not.toBeNull();
      expect(factoryCalls).toBe(1);

      // Sub-worker posts message first, BEFORE exiting
      fakeWorker!.emit('message', { ok: true, busy: false });
      await Promise.resolve();

      // Advancing next maintenance after message but before exit must NOT create a second worker
      const secondMaintenancePromise = workerMod.runDeferredMaintenance();
      await Promise.resolve();
      expect(factoryCalls).toBe(1);

      // Dispatch shutdown: shutdown must wait for worker exit and NOT settle prematurely
      let shutdownSettled = false;
      const shutdownPromise = request({ id: 'sd-subworker', type: 'shutdown', payload: {} });
      shutdownPromise.then(() => { shutdownSettled = true; });

      await Promise.resolve();
      await Promise.resolve();
      expect(shutdownSettled).toBe(false);

      // Now worker exits
      fakeWorker!.emit('exit', 0);
      const shutRes = await shutdownPromise;
      await checkpointPromise;
      await secondMaintenancePromise;
      expect(shutdownSettled).toBe(true);
      expect(shutRes.ok).toBe(true);
      expect(shutRes.result).toBe(true);
      expect(factoryCalls).toBe(1);
    } finally {
      workerMod.setMaintenanceWorkerFactoryForTests(null);
    }
  });

  it('defers maybeCheckpoint on large WAL instead of running synchronous blocking TRUNCATE after 256 appends', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'setInterval', 'clearInterval'] });
    const { request, workerMod, dbPath } = await loadWorker();
    expect((await request({ id: 'init-ckpt', type: 'queryHistory', payload: { sessionId: 'none', limit: 1 } })).ok).toBe(true);

    const timelineDir = join(tempHome!, '.imcodes', 'timeline');
    mkdirSync(timelineDir, { recursive: true });
    const sessionId = 's_large_wal_append';
    const bigText = 'wal-backlog-'.repeat(220);

    // Seed an active WAL exceeding SMALL_WAL_CHECKPOINT_MAX_FRAMES (512 frames) while holding a snapshot lock
    const reader = new DatabaseSync(dbPath, { readOnly: true });
    reader.exec('BEGIN; SELECT COUNT(*) FROM timeline_projection_sessions;');

    const seeder = new DatabaseSync(dbPath);
    seeder.exec('PRAGMA wal_autocheckpoint = 0;');
    const insert = seeder.prepare(`INSERT INTO timeline_projection_events
      (session_id, append_ordinal, event_id, ts, seq, epoch, type, source, confidence, text, payload_json, created_at, updated_at)
      VALUES (?, ?, ?, ?, ?, 1, 'assistant.text', 'daemon', 'high', ?, ?, ?, ?)`);
    seeder.prepare(`INSERT INTO timeline_projection_sessions VALUES (?, 1500, 0, 0, 1, 'ready', NULL)`).run(sessionId);
    seeder.exec('BEGIN');
    for (let i = 1; i <= 1500; i += 1) {
      insert.run(sessionId, i, `lw-${i}`, i, i, bigText, JSON.stringify({ text: bigText }), i, i);
    }
    seeder.exec('COMMIT');
    seeder.close();

    // Update source file metadata so 256 recordAppendedEvent calls follow the fast insert path
    const seedLines = Array.from({ length: 1500 }, (_, idx) =>
      JSON.stringify(makeEvent(sessionId, idx + 1, 'assistant.text', { text: bigText, streaming: false }, idx + 1)),
    );
    const jsonlPath = join(timelineDir, `${sessionId}.jsonl`);
    writeFileSync(jsonlPath, `${seedLines.join('\n')}\n`);
    const initialStat = statSync(jsonlPath);
    const metaUpdater = new DatabaseSync(dbPath);
    metaUpdater.prepare(`UPDATE timeline_projection_sessions SET source_file_size_bytes = ?, source_file_mtime_ms = ? WHERE session_id = ?`)
      .run(initialStat.size, Math.trunc(initialStat.mtimeMs), sessionId);
    metaUpdater.close();

    let maintenanceTriggered = 0;
    workerMod.setMaintenanceWorkerFactoryForTests(() => {
      maintenanceTriggered += 1;
      const w = new EventEmitter() as EventEmitter & { unref: () => void; terminate: () => Promise<number> };
      w.unref = vi.fn();
      w.terminate = vi.fn(async () => 0);
      queueMicrotask(() => {
        // Release reader before worker finishes so test verifies clean deferred trigger
        w.emit('message', { ok: true, busy: false });
        w.emit('exit', 0);
      });
      return w as unknown as import('node:worker_threads').Worker;
    });

    try {
      const startMs = Date.now();
      for (let i = 1501; i <= 1756; i += 1) {
        const ev = makeEvent(sessionId, i, 'assistant.text', { text: 'append-fast', streaming: false }, i);
        appendFileSync(jsonlPath, `${JSON.stringify(ev)}\n`);
        const res = await request({ id: `app-${i}`, type: 'recordAppendedEvent', payload: { event: ev } });
        expect(res.ok).toBe(true);
      }
      // Even with an open reader holding the WAL snapshot, 256th append must NOT block 5000ms on synchronous TRUNCATE
      expect(Date.now() - startMs).toBeLessThan(4_000);
      expect(vi.getTimerCount()).toBe(1);

      reader.exec('COMMIT;');
      reader.close();

      await vi.advanceTimersToNextTimerAsync();
      expect(maintenanceTriggered).toBe(1);
    } finally {
      try { reader.close(); } catch { /* ignore */ }
      workerMod.setMaintenanceWorkerFactoryForTests(null);
      await request({ id: 'sd-large-wal-append', type: 'shutdown', payload: {} });
      expect(vi.getTimerCount()).toBe(0);
    }
  }, 20_000);

  it('overlaps real large-WAL background checkpoint with concurrent readOnly queries and truncates WAL cleanly', async () => {
    const { request, workerMod, dbPath } = await loadWorker();
    expect((await request({ id: 'init-real-ckpt', type: 'queryHistory', payload: { sessionId: 'none', limit: 1 } })).ok).toBe(true);

    const timelineDir = join(tempHome!, '.imcodes', 'timeline');
    mkdirSync(timelineDir, { recursive: true });
    const sessionId = 's_real_overlap';
    const bigText = 'overlap-'.repeat(220);

    const readerHold = new DatabaseSync(dbPath, { readOnly: true });
    readerHold.exec('BEGIN; SELECT COUNT(*) FROM timeline_projection_sessions;');
    const seeder = new DatabaseSync(dbPath);
    seeder.exec('PRAGMA wal_autocheckpoint = 0;');
    const insert = seeder.prepare(`INSERT INTO timeline_projection_events
      (session_id, append_ordinal, event_id, ts, seq, epoch, type, source, confidence, text, payload_json, created_at, updated_at)
      VALUES (?, ?, ?, ?, ?, 1, ?, 'daemon', 'high', ?, ?, ?, ?)`);
    seeder.prepare(`INSERT INTO timeline_projection_sessions VALUES (?, 1600, 0, 0, 1, 'ready', NULL)`).run(sessionId);
    seeder.exec('BEGIN');
    for (let i = 1; i <= 1600; i += 1) {
      const type = i <= 40 ? (i % 2 === 0 ? 'assistant.text' : 'user.message') : 'tool.result';
      insert.run(sessionId, i, `ov-${i}`, 10_000 + i, i, type, `${i}-${bigText}`, JSON.stringify({ text: `${i}-${bigText}`, streaming: false }), 10_000 + i, 10_000 + i);
    }
    seeder.exec('COMMIT');
    seeder.close();
    readerHold.exec('COMMIT;');
    readerHold.close();

    // Verify WAL > 512 frames before running real background checkpoint
    expect(statSync(`${dbPath}-wal`).size).toBeGreaterThan(512 * 4096);

    const readWorker = new DatabaseSync(dbPath, { readOnly: true });
    readWorker.exec('PRAGMA busy_timeout = 4000; PRAGMA query_only = ON; PRAGMA cache_size = -16000; PRAGMA mmap_size = 268435456;');
    try {
      const maintPromise = workerMod.runDeferredMaintenance();
      const qStart = Date.now();
      const cteRows = readWorker.prepare(`
        WITH boundary AS (
          SELECT COALESCE(MAX(append_ordinal), -1) AS max_ordinal
          FROM timeline_projection_events
          WHERE session_id = ? AND ts = ? AND epoch = ? AND seq = ?
        )
        SELECT * FROM (
          SELECT * FROM (
            SELECT * FROM timeline_projection_events
            WHERE session_id = ? AND type = ? AND +append_ordinal <= (SELECT max_ordinal FROM boundary)
              AND text IS NOT NULL AND trim(text) <> ''
            ORDER BY ts DESC, append_ordinal DESC LIMIT ?
          )
          UNION ALL
          SELECT * FROM (
            SELECT * FROM timeline_projection_events
            WHERE session_id = ? AND type = ? AND +streaming = 0 AND +append_ordinal <= (SELECT max_ordinal FROM boundary)
              AND text IS NOT NULL AND trim(text) <> ''
            ORDER BY ts DESC, append_ordinal DESC LIMIT ?
          )
        ) ORDER BY ts DESC, append_ordinal DESC LIMIT ?
      `).all(sessionId, 10_035, 1, 35, sessionId, 'user.message', 10, sessionId, 'assistant.text', 10, 10) as Array<Record<string, unknown>>;
      expect(Date.now() - qStart).toBeLessThan(1_000);
      expect(cteRows).toHaveLength(10);
      expect(Number(cteRows[0]?.seq)).toBe(35);

      await maintPromise;
      const deadline = Date.now() + 5_000;
      while (Date.now() < deadline && statSync(`${dbPath}-wal`).size > 0) {
        await new Promise((resolve) => setTimeout(resolve, 25));
      }
      expect(statSync(`${dbPath}-wal`).size).toBe(0);
    } finally {
      readWorker.close();
      await request({ id: 'sd-real-overlap', type: 'shutdown', payload: {} });
    }
  }, 20_000);
});
