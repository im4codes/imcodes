import { afterEach, describe, expect, it, vi } from 'vitest';
import { appendFileSync, mkdirSync, mkdtempSync, rmSync, utimesSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { tmpdir } from 'node:os';
import { createRequire } from 'node:module';

import type { TimelineEvent } from '../../src/daemon/timeline-event.js';

const require = createRequire(import.meta.url);
const { DatabaseSync } = require('node:sqlite') as typeof import('node:sqlite');

const originalHome = process.env.HOME;
const originalUserProfile = process.env.USERPROFILE;
const originalImcodesHome = process.env.IMCODES_HOME;
const originalDbPath = process.env.IMCODES_TIMELINE_PROJECTION_DB_PATH;
const PROJECTION_SETTLE_TIMEOUT_MS = 10_000;
const PROJECTION_SETTLE_INTERVAL_MS = 50;
const EXPECTED_PROJECTION_EVENT_INDEXES = [
  'idx_timeline_projection_events_session_streaming_ts',
  'idx_timeline_projection_events_session_ts',
  'idx_timeline_projection_events_session_type_ts',
  'sqlite_autoindex_timeline_projection_events_1',
];

type TimelineStore = typeof import('../../src/daemon/timeline-store.js').timelineStore;

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function makeEvent(sessionId: string, seq: number, type: TimelineEvent['type'], payload: Record<string, unknown>, ts = seq): TimelineEvent {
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

describe('timeline projection', () => {
  let tempHome: string | null = null;
  let dbPath: string | null = null;
  let importedProjection: typeof import('../../src/daemon/timeline-projection.js').timelineProjection | null = null;

  afterEach(async () => {
    vi.useRealTimers();
    if (importedProjection) {
      await importedProjection.shutdown();
    }
    importedProjection = null;
    vi.restoreAllMocks();
    vi.resetModules();
    if (originalHome === undefined) delete process.env.HOME;
    else process.env.HOME = originalHome;
    if (originalUserProfile === undefined) delete process.env.USERPROFILE;
    else process.env.USERPROFILE = originalUserProfile;
    if (originalImcodesHome === undefined) delete process.env.IMCODES_HOME;
    else process.env.IMCODES_HOME = originalImcodesHome;
    if (originalDbPath === undefined) delete process.env.IMCODES_TIMELINE_PROJECTION_DB_PATH;
    else process.env.IMCODES_TIMELINE_PROJECTION_DB_PATH = originalDbPath;
    if (tempHome) rmSync(tempHome, { recursive: true, force: true });
    tempHome = null;
    dbPath = null;
  });

  async function loadModules(prepareDb?: (path: string) => void) {
    tempHome = mkdtempSync(join(tmpdir(), 'imcodes-timeline-projection-'));
    dbPath = join(tempHome, '.imcodes', 'timeline-projection.sqlite');
    process.env.HOME = tempHome;
    process.env.USERPROFILE = tempHome;
    process.env.IMCODES_HOME = join(tempHome, '.imcodes');
    process.env.IMCODES_TIMELINE_PROJECTION_DB_PATH = dbPath;
    prepareDb?.(dbPath);
    const [{ timelineProjection }, { timelineStore }] = await Promise.all([
      import('../../src/daemon/timeline-projection.js'),
      import('../../src/daemon/timeline-store.js'),
    ]);
    importedProjection = timelineProjection;
    return { timelineProjection, timelineStore };
  }

  function readSessionMeta(sessionId: string): { lastRebuiltAt: number | null; status: string; lastProjectedAppendOrdinal: number } {
    const db = new DatabaseSync(dbPath!, { readonly: true });
    try {
      const row = db.prepare(`
        SELECT last_rebuilt_at, status, last_projected_append_ordinal
        FROM timeline_projection_sessions
        WHERE session_id = ?
      `).get(sessionId) as Record<string, unknown> | undefined;
      if (!row) throw new Error(`missing projection session row for ${sessionId}`);
      return {
        lastRebuiltAt: typeof row.last_rebuilt_at === 'number' ? row.last_rebuilt_at : null,
        status: String(row.status),
        lastProjectedAppendOrdinal: Number(row.last_projected_append_ordinal),
      };
    } finally {
      db.close();
    }
  }

  function listProjectionEventIndexes(): string[] {
    const db = new DatabaseSync(dbPath!, { readonly: true });
    try {
      return (db.prepare(`PRAGMA index_list('timeline_projection_events')`).all() as Array<Record<string, unknown>>)
        .map((row) => String(row.name))
        .sort();
    } finally {
      db.close();
    }
  }

  async function waitForPreferredSeqs(
    timelineStore: TimelineStore,
    sessionId: string,
    expected: number[],
    opts: { afterTs?: number; beforeTs?: number; limit?: number },
  ): Promise<TimelineEvent[]> {
    const deadline = Date.now() + PROJECTION_SETTLE_TIMEOUT_MS;
    let lastEvents: TimelineEvent[] = [];
    while (Date.now() < deadline) {
      lastEvents = await timelineStore.readPreferred(sessionId, opts);
      if (lastEvents.map((event) => event.seq).join(',') === expected.join(',')) {
        return lastEvents;
      }
      await sleep(PROJECTION_SETTLE_INTERVAL_MS);
    }
    expect(lastEvents.map((event) => event.seq)).toEqual(expected);
    return lastEvents;
  }

  async function waitForProjectionEventIndexes(expectedIndexes: string[]): Promise<string[]> {
    const deadline = Date.now() + PROJECTION_SETTLE_TIMEOUT_MS;
    let lastIndexes: string[] | null = null;
    let lastError: unknown = null;
    while (Date.now() < deadline) {
      try {
        const indexes = listProjectionEventIndexes();
        if (expectedIndexes.every((index) => indexes.includes(index))) {
          return indexes;
        }
        lastIndexes = indexes;
        lastError = null;
      } catch (err) {
        lastError = err;
      }
      await sleep(PROJECTION_SETTLE_INTERVAL_MS);
    }
    if (lastError) throw lastError;
    expect(lastIndexes ?? []).toEqual(expect.arrayContaining(expectedIndexes));
    return lastIndexes ?? [];
  }

  function createLegacyProjectionDbWithoutIndexes(path: string): void {
    mkdirSync(dirname(path), { recursive: true });
    const db = new DatabaseSync(path);
    try {
      db.exec(`
        CREATE TABLE timeline_projection_events (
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
        CREATE TABLE timeline_projection_sessions (
          session_id TEXT PRIMARY KEY,
          last_projected_append_ordinal INTEGER NOT NULL,
          source_file_size_bytes INTEGER NOT NULL,
          source_file_mtime_ms INTEGER NOT NULL,
          projection_version INTEGER NOT NULL,
          status TEXT NOT NULL,
          last_rebuilt_at INTEGER
        );
      `);
    } finally {
      db.close();
    }
  }

  it('preserves append order for equal-ts events and honors afterTs / beforeTs exclusivity', async () => {
    const { timelineProjection, timelineStore } = await loadModules();
    const sessionId = 'projection_order';
    timelineStore.append(makeEvent(sessionId, 1, 'assistant.text', { text: 'first' }, 1000));
    timelineStore.append(makeEvent(sessionId, 2, 'assistant.text', { text: 'second' }, 1000));
    timelineStore.append(makeEvent(sessionId, 3, 'assistant.text', { text: 'third' }, 1000));
    timelineStore.append(makeEvent(sessionId, 4, 'assistant.text', { text: 'fourth' }, 1001));
    await timelineStore.flushSession(sessionId);

    await timelineProjection.rebuildSession(sessionId);

    const full = await waitForPreferredSeqs(timelineStore, sessionId, [1, 2, 3, 4], { limit: 10 });
    expect(full.map((event) => event.seq)).toEqual([1, 2, 3, 4]);

    const after = await waitForPreferredSeqs(timelineStore, sessionId, [4], { afterTs: 1000, limit: 10 });
    expect(after.map((event) => event.seq)).toEqual([4]);

    const before = await waitForPreferredSeqs(timelineStore, sessionId, [1, 2, 3], { beforeTs: 1001, limit: 10 });
    expect(before.map((event) => event.seq)).toEqual([1, 2, 3]);
  });

  it('migrates an existing SQLite projection database by creating missing query indexes', async () => {
    const { timelineProjection } = await loadModules(createLegacyProjectionDbWithoutIndexes);

    expect(listProjectionEventIndexes()).not.toContain('idx_timeline_projection_events_session_type_ts');

    await timelineProjection.queryHistory({ sessionId: 'legacy_missing_session', limit: 1 });

    expect(await waitForProjectionEventIndexes(EXPECTED_PROJECTION_EVENT_INDEXES))
      .toEqual(expect.arrayContaining(EXPECTED_PROJECTION_EVENT_INDEXES));
  });

  it('returns completed text tail only for non-empty completed text events', async () => {
    const { timelineProjection, timelineStore } = await loadModules();
    const sessionId = 'projection_text_tail';
    timelineStore.append(makeEvent(sessionId, 1, 'user.message', { text: 'hello user' }, 1000));
    timelineStore.append(makeEvent(sessionId, 2, 'assistant.text', { text: 'typing', streaming: true }, 1001));
    timelineStore.append(makeEvent(sessionId, 3, 'assistant.text', { text: 'done', streaming: false }, 1002));
    timelineStore.append(makeEvent(sessionId, 4, 'assistant.text', { text: '   ', streaming: false }, 1003));
    timelineStore.append(makeEvent(sessionId, 5, 'tool.call', { tool: 'search' }, 1004));
    await timelineStore.flushSession(sessionId);

    await timelineProjection.rebuildSession(sessionId);

    const tail = await timelineStore.readCompletedTextTail(sessionId, 10);
    expect(tail.map((event) => `${event.type}:${String(event.payload.text ?? '')}`)).toEqual([
      'user.message:hello user',
      'assistant.text:done',
    ]);

    const typed = await timelineStore.readByTypesPreferred(sessionId, ['tool.call', 'assistant.text'], { limit: 10 });
    expect(typed.map((event) => event.seq)).toEqual([2, 3, 4, 5]);
  });

  it('freezes visible completed texts inclusively by append cursor, despite tool floods and equal timestamps', async () => {
    const { timelineProjection, timelineStore } = await loadModules();
    const sessionId = 'history-boundary';
    timelineStore.append(makeEvent(sessionId, 1, 'user.message', { text: 'original request' }, 100));
    timelineStore.append(makeEvent(sessionId, 2, 'assistant.text', { text: 'completed answer' }, 100));
    for (let seq = 3; seq < 203; seq++) timelineStore.append(makeEvent(sessionId, seq, 'tool.result', { text: 'tool noise' }, 100));
    timelineStore.append(makeEvent(sessionId, 203, 'user.message', { text: 'after snapshot' }, 100));
    timelineStore.append({ ...makeEvent(sessionId, 204, 'assistant.text', { text: 'private init' }, 100), hidden: true });
    timelineStore.append(makeEvent(sessionId, 205, 'assistant.text', { text: 'stream delta', streaming: true }, 100));
    await timelineStore.flushSession(sessionId); await timelineProjection.rebuildSession(sessionId);
    expect((await timelineStore.readCompletedTextTail(sessionId, 20, { visibleOnly: true, through: { epoch: 1, seq: 2, ts: 100 } })).map((event) => event.payload.text)).toEqual(['original request', 'completed answer']);
    expect((await timelineStore.readCompletedTextTail(sessionId, 2, { visibleOnly: true })).map((event) => event.payload.text)).toEqual(['completed answer', 'after snapshot']);
    expect(await timelineStore.readCompletedTextTail('different-session', 20, { through: { epoch: 1, seq: 2, ts: 100 } })).toEqual([]);
  });

  it('serves stale SQLite rows quickly and prunes to authoritative truncation', async () => {
    const { timelineProjection, timelineStore } = await loadModules();
    const sessionId = 'projection_stale';
    const timelineFile = timelineStore.filePath(sessionId);
    mkdirSync(join(tempHome!, '.imcodes', 'timeline'), { recursive: true });

    timelineStore.append(makeEvent(sessionId, 1, 'assistant.text', { text: 'one' }, 1000));
    timelineStore.append(makeEvent(sessionId, 2, 'assistant.text', { text: 'two' }, 1001));
    await timelineStore.flushSession(sessionId);
    await timelineProjection.rebuildSession(sessionId);

    appendFileSync(timelineFile, `${JSON.stringify(makeEvent(sessionId, 3, 'assistant.text', { text: 'three' }, 1002))}\n`);
    const stale = await timelineStore.readPreferred(sessionId, { limit: 10 });
    expect(stale.map((event) => event.seq)).toEqual([1, 2]);

    await timelineProjection.rebuildSession(sessionId);
    const rebuilt = await timelineStore.readPreferred(sessionId, { limit: 10 });
    expect(rebuilt.map((event) => event.seq)).toEqual([1, 2, 3]);

    await timelineStore.truncate(sessionId, 2);
    await timelineProjection.pruneSessionToAuthoritative(sessionId, 2);

    const pruned = await timelineStore.readPreferred(sessionId, { limit: 10 });
    expect(pruned.map((event) => event.seq)).toEqual([2, 3]);

    await timelineProjection.deleteSession(sessionId);
    const rebuiltFromAuthoritative = await timelineProjection.queryHistory({ sessionId, limit: 10 });
    expect(rebuiltFromAuthoritative?.map((event) => event.seq)).toEqual([]);
    await timelineProjection.rebuildSession(sessionId);
    const explicitlyRebuilt = await timelineProjection.queryHistory({ sessionId, limit: 10 });
    expect(explicitlyRebuilt?.map((event) => event.seq)).toEqual([2, 3]);
  });

  it('does not let a stale scheduled rebuild repopulate after delete', async () => {
    const { timelineProjection, timelineStore } = await loadModules();
    const sessionId = 'projection_delete_cancels_scheduled_rebuild';
    const timelineFile = timelineStore.filePath(sessionId);
    mkdirSync(join(tempHome!, '.imcodes', 'timeline'), { recursive: true });

    timelineStore.append(makeEvent(sessionId, 1, 'assistant.text', { text: 'one' }, 1000));
    timelineStore.append(makeEvent(sessionId, 2, 'assistant.text', { text: 'two' }, 1001));
    await timelineStore.flushSession(sessionId);
    await timelineProjection.rebuildSession(sessionId);

    appendFileSync(timelineFile, `${JSON.stringify(makeEvent(sessionId, 3, 'assistant.text', { text: 'three' }, 1002))}\n`);
    const stale = await timelineProjection.queryHistory({ sessionId, limit: 10 });
    expect(stale?.map((event) => event.seq)).toEqual([1, 2]);

    await timelineProjection.deleteSession(sessionId);
    await sleep(100);

    const afterDelete = await timelineProjection.queryHistory({ sessionId, limit: 10 });
    expect(afterDelete?.map((event) => event.seq)).toEqual([]);

    await timelineProjection.rebuildSession(sessionId);
    const explicitlyRebuilt = await timelineProjection.queryHistory({ sessionId, limit: 10 });
    expect(explicitlyRebuilt?.map((event) => event.seq)).toEqual([1, 2, 3]);
  });

  it('does not parse appended JSONL tails on the read path', async () => {
    const { timelineProjection, timelineStore } = await loadModules();
    const sessionId = 'projection_incremental_tail';
    const timelineFile = timelineStore.filePath(sessionId);
    mkdirSync(join(tempHome!, '.imcodes', 'timeline'), { recursive: true });

    timelineStore.append(makeEvent(sessionId, 1, 'assistant.text', { text: 'one' }, 1000));
    timelineStore.append(makeEvent(sessionId, 2, 'assistant.text', { text: 'two' }, 1001));
    await timelineStore.flushSession(sessionId);
    await timelineProjection.rebuildSession(sessionId);

    appendFileSync(timelineFile, `${JSON.stringify(makeEvent(sessionId, 3, 'assistant.text', { text: 'three' }, 1002))}\n`);

    const synced = await timelineStore.readPreferred(sessionId, { limit: 10 });

    expect(synced.map((event) => event.seq)).toEqual([1, 2]);

    await timelineProjection.rebuildSession(sessionId);
    const rebuilt = await timelineStore.readPreferred(sessionId, { limit: 10 });
    expect(rebuilt.map((event) => event.seq)).toEqual([1, 2, 3]);
  });

  it('does not rebuild when only timeline file mtime changes', async () => {
    const { timelineProjection, timelineStore } = await loadModules();
    const sessionId = 'projection_mtime_only';
    const timelineFile = timelineStore.filePath(sessionId);

    timelineStore.append(makeEvent(sessionId, 1, 'assistant.text', { text: 'one' }, 1000));
    timelineStore.append(makeEvent(sessionId, 2, 'assistant.text', { text: 'two' }, 1001));
    await timelineStore.flushSession(sessionId);
    await timelineProjection.rebuildSession(sessionId);

    const before = readSessionMeta(sessionId);
    const bumpedAt = new Date(Date.now() + 5_000);
    utimesSync(timelineFile, bumpedAt, bumpedAt);

    const read = await timelineStore.readPreferred(sessionId, { limit: 10 });
    const after = readSessionMeta(sessionId);

    expect(read.map((event) => event.seq)).toEqual([1, 2]);
    expect(after.status).toBe('ready');
    expect(after.lastProjectedAppendOrdinal).toBe(2);
    expect(after.lastRebuiltAt).toBe(before.lastRebuiltAt);
  });

  it('serves reads via isolated read-only worker across tool floods, through fences, and multi-batch prunes', async () => {
    const { timelineProjection, timelineStore } = await loadModules();
    const sessionId = 'projection_isolated_reader_and_prune';
    const timelineFile = timelineStore.filePath(sessionId);
    mkdirSync(join(tempHome!, '.imcodes', 'timeline'), { recursive: true });

    const lines: string[] = [];
    for (let i = 1; i <= 50; i += 1) {
      const ev = makeEvent(
        sessionId,
        i,
        i % 2 === 0 ? 'assistant.text' : 'user.message',
        { text: `msg-${i}`, streaming: false },
        10_000 + i,
      );
      if (i === 50) ev.hidden = true;
      lines.push(JSON.stringify(ev));
    }
    for (let i = 51; i <= 6_200; i += 1) {
      lines.push(JSON.stringify(makeEvent(
        sessionId,
        i,
        'tool.result',
        { text: `tool-${i}`, toolCallId: `c-${i}` },
        20_000 + i,
      )));
    }
    writeFileSync(timelineFile, `${lines.join('\n')}\n`);

    expect(await timelineProjection.rebuildSession(sessionId)).toBe(true);

    // Warm read-only worker and verify read-after-write + UNION ALL multi-type + completed tail
    const initialHistory = await timelineStore.readPreferred(sessionId, { limit: 10 });
    expect(initialHistory.map((e) => e.seq)).toEqual([6191, 6192, 6193, 6194, 6195, 6196, 6197, 6198, 6199, 6200]);

    const completedVisible = await timelineStore.readCompletedTextTail(sessionId, 5, { visibleOnly: true });
    expect(completedVisible.map((e) => e.seq)).toEqual([45, 46, 47, 48, 49]);

    const completedThrough = await timelineStore.readCompletedTextTail(sessionId, 3, {
      visibleOnly: true,
      through: { epoch: 1, seq: 47, ts: 10_047 },
    });
    expect(completedThrough.map((e) => e.seq)).toEqual([45, 46, 47]);

    const byTypes = await timelineStore.readByTypesPreferred(sessionId, ['user.message', 'assistant.text', 'ask.question'], { limit: 4 });
    expect(byTypes.map((e) => e.seq)).toEqual([47, 48, 49, 50]);

    // Append a fresh event via recordAppendedEvent and verify immediate read visibility on readWorker
    const appended = makeEvent(sessionId, 6201, 'assistant.text', { text: 'fresh-reply', streaming: false }, 30_000);
    appendFileSync(timelineFile, `${JSON.stringify(appended)}\n`);
    await timelineProjection.recordAppendedEvent(appended);
    const updatedCompleted = await timelineStore.readCompletedTextTail(sessionId, 2, { visibleOnly: true });
    expect(updatedCompleted.map((e) => e.seq)).toEqual([49, 6201]);

    // Batched prune (> 5000 rows) retains exact keepLast tail rows
    await timelineProjection.pruneSessionToAuthoritative(sessionId, 120);
    const afterPrune = await timelineStore.readPreferred(sessionId, { limit: 500 });
    expect(afterPrune).toHaveLength(120);
    expect(afterPrune[0]?.seq).toBe(6082);
    expect(afterPrune[119]?.seq).toBe(6201);
    expect(await timelineProjection.getLatest(sessionId)).toMatchObject({ epoch: 1, seq: 6201 });

    await timelineProjection.drain(2000);
    expect(timelineProjection.getPendingCount()).toBe(0);
  }, 20_000);

  it('preserves rebuilt 100 rows and cursor when multi-batch pruneSessionToAuthoritative interleaves with rebuildSession', async () => {
    const { timelineProjection, timelineStore } = await loadModules();
    const sessionId = 'projection_prune_rebuild_race';
    const timelineFile = timelineStore.filePath(sessionId);
    mkdirSync(join(tempHome!, '.imcodes', 'timeline'), { recursive: true });

    const allLines: string[] = [];
    for (let i = 1; i <= 12_000; i += 1) {
      allLines.push(JSON.stringify(makeEvent(sessionId, i, 'assistant.text', { text: `row-${i}`, streaming: false }, 10_000 + i)));
    }
    writeFileSync(timelineFile, `${allLines.join('\n')}\n`);
    expect(await timelineProjection.rebuildSession(sessionId)).toBe(true);

    // Truncate authoritative JSONL to the last 100 events and interleave prune + rebuild
    writeFileSync(timelineFile, `${allLines.slice(-100).join('\n')}\n`);
    const [, rebuilt] = await Promise.all([
      timelineProjection.pruneSessionToAuthoritative(sessionId, 100),
      timelineProjection.rebuildSession(sessionId),
    ]);
    expect(rebuilt).toBe(true);
    await timelineProjection.drain(2_000);

    const rows = await timelineProjection.queryHistory({ sessionId, limit: 101 });
    expect(rows).toHaveLength(100);
    expect(rows?.[0]?.seq).toBe(11_901);
    expect(rows?.[99]?.seq).toBe(12_000);
    expect(await timelineProjection.queryLatest(sessionId)).toEqual({ epoch: 1, seq: 12_000 });
  }, 30_000);

  it('uses bulk maintenance timeout (>2s) for rebuildSession and pruneSessionToAuthoritative while keeping 2s interactive query timeout', async () => {
    const { timelineProjection, timelineStore } = await loadModules();
    const { TimelineProjectionBusyError } = await import('../../src/daemon/timeline-projection.js');
    const warmupId = 'projection_timeout_warmup';
    timelineStore.append(makeEvent(warmupId, 1, 'assistant.text', { text: 'ok', streaming: false }, 1000));
    await timelineStore.flushSession(warmupId);
    expect(await timelineProjection.rebuildSession(warmupId)).toBe(true);

    const internal = timelineProjection as unknown as {
      worker: (NodeJS.EventEmitter & { postMessage: (msg: unknown) => void }) | null;
    };
    const writerWorker = internal.worker;
    expect(writerWorker).not.toBeNull();

    const captured: Array<{ id: number; type: string }> = [];
    vi.useFakeTimers();
    try {
      writerWorker!.postMessage = (msg: unknown) => {
        const envelope = msg as { id: number; type: string };
        captured.push({ id: envelope.id, type: envelope.type });
      };

      // 1. rebuildSession survives > 2_000ms and succeeds when worker replies at 2_500ms
      const rebuildPromise = timelineProjection.rebuildSession('slow_rebuild');
      await vi.advanceTimersByTimeAsync(2_500);
      expect(timelineProjection.getPendingCount()).toBe(1);
      const rebuildReq = captured.find((req) => req.type === 'rebuildSession');
      expect(rebuildReq).toBeDefined();
      writerWorker!.emit('message', { id: rebuildReq!.id, ok: true, result: true });
      await expect(rebuildPromise).resolves.toBe(true);
      expect(timelineProjection.getPendingCount()).toBe(0);

      // 2. pruneSessionToAuthoritative survives > 2_000ms and completes cleanly at 2_500ms
      const prunePromise = timelineProjection.pruneSessionToAuthoritative('slow_prune', 100);
      await vi.advanceTimersByTimeAsync(2_500);
      expect(timelineProjection.getPendingCount()).toBe(1);
      const pruneReq = captured.find((req) => req.type === 'pruneSessionToAuthoritative');
      expect(pruneReq).toBeDefined();
      writerWorker!.emit('message', { id: pruneReq!.id, ok: true, result: undefined });
      await prunePromise;
      expect(timelineProjection.getPendingCount()).toBe(0);

      // 3. Interactive read queryHistory still times out at 2_000ms (TimelineProjectionBusyError)
      const queryPromise = timelineProjection.queryHistory({ sessionId: 'slow_query', limit: 10 });
      const queryExpectation = expect(queryPromise).rejects.toBeInstanceOf(TimelineProjectionBusyError);
      await vi.advanceTimersByTimeAsync(2_001);
      await queryExpectation;
      expect(timelineProjection.getPendingCount()).toBe(0);

      // 4. Bulk maintenance still bounds genuinely hung rebuildSession at 15_000ms
      const hungRebuild = timelineProjection.rebuildSession('hung_rebuild');
      await vi.advanceTimersByTimeAsync(14_999);
      expect(timelineProjection.getPendingCount()).toBe(1);
      await vi.advanceTimersByTimeAsync(2);
      await expect(hungRebuild).resolves.toBe(false);
      expect(timelineProjection.getPendingCount()).toBe(0);
    } finally {
      vi.useRealTimers();
    }
  }, 15_000);

  it('does not respawn writer when shutdown interrupts an in-flight readWorker query, and allows fresh requests afterward', async () => {
    const { timelineProjection, timelineStore } = await loadModules();
    const sessionId = 'projection_shutdown_inflight_read';
    timelineStore.append(makeEvent(sessionId, 1, 'assistant.text', { text: 'hello', streaming: false }, 1000));
    await timelineStore.flushSession(sessionId);
    await timelineProjection.rebuildSession(sessionId);

    // Warm readWorker so writerSchemaReady === true and readWorker exists
    expect((await timelineProjection.queryHistory({ sessionId, limit: 10 }))?.map((e) => e.seq)).toEqual([1]);

    const readWorker = (timelineProjection as unknown as { readWorker: { postMessage: (msg: unknown) => void } | null }).readWorker;
    expect(readWorker).not.toBeNull();
    // Hold the next readWorker request open without replying
    readWorker!.postMessage = () => {};

    const inflight = timelineProjection.queryHistory({ sessionId, limit: 10 });
    expect(timelineProjection.getPendingCount()).toBe(1);

    await timelineProjection.shutdown();
    expect((timelineProjection as unknown as { worker: unknown }).worker).toBeNull();
    expect((timelineProjection as unknown as { readWorker: unknown }).readWorker).toBeNull();
    expect(timelineProjection.getPendingCount()).toBe(0);

    await expect(inflight).resolves.toBeNull();
    expect((timelineProjection as unknown as { worker: unknown }).worker).toBeNull();
    expect((timelineProjection as unknown as { readWorker: unknown }).readWorker).toBeNull();

    // Explicit query after shutdown lazily starts cleanly and serves data
    expect((await timelineProjection.queryHistory({ sessionId, limit: 10 }))?.map((e) => e.seq)).toEqual([1]);
  }, 15_000);

  it('self-heals queryLatest on stale JSONL and avoids false empty on cold non-empty sessions while preserving empty on empty/deleted files', async () => {
    const { timelineProjection, timelineStore } = await loadModules();
    mkdirSync(join(tempHome!, '.imcodes', 'timeline'), { recursive: true });

    // 1. Cold unprojected non-empty session: very first queryHistory and queryLatest return real data
    const coldSession = 'projection_cold_first_read';
    writeFileSync(
      timelineStore.filePath(coldSession),
      `${JSON.stringify(makeEvent(coldSession, 1, 'assistant.text', { text: 'cold-1', streaming: false }, 1000))}\n`,
    );
    expect((await timelineProjection.queryHistory({ sessionId: coldSession, limit: 10 }))?.map((e) => e.seq)).toEqual([1]);

    const coldLatestSession = 'projection_cold_latest';
    writeFileSync(
      timelineStore.filePath(coldLatestSession),
      `${JSON.stringify(makeEvent(coldLatestSession, 1, 'assistant.text', { text: 'cold-latest', streaming: false }, 1000))}\n`,
    );
    expect(await timelineProjection.queryLatest(coldLatestSession)).toEqual({ epoch: 1, seq: 1 });

    // 2. Truly 0-byte empty file stays empty
    const emptySession = 'projection_zero_byte_empty';
    writeFileSync(timelineStore.filePath(emptySession), '');
    expect(await timelineProjection.queryHistory({ sessionId: emptySession, limit: 10 })).toEqual([]);
    expect(await timelineProjection.queryLatest(emptySession)).toBeNull();

    // 3. Stale queryLatest-only self-heal from existing cursor (seq 1 -> 2)
    const staleLatestSession = 'projection_stale_latest_only';
    timelineStore.append(makeEvent(staleLatestSession, 1, 'assistant.text', { text: 'one', streaming: false }, 1000));
    await timelineStore.flushSession(staleLatestSession);
    await timelineProjection.rebuildSession(staleLatestSession);
    expect(await timelineProjection.queryLatest(staleLatestSession)).toEqual({ epoch: 1, seq: 1 });

    appendFileSync(
      timelineStore.filePath(staleLatestSession),
      `${JSON.stringify(makeEvent(staleLatestSession, 2, 'assistant.text', { text: 'two', streaming: false }, 1001))}\n`,
    );
    const latestDeadline = Date.now() + 5_000;
    let healedLatest: { epoch: number; seq: number } | null = null;
    while (Date.now() < latestDeadline) {
      healedLatest = await timelineProjection.queryLatest(staleLatestSession);
      if (healedLatest?.seq === 2) break;
      await sleep(30);
    }
    expect(healedLatest).toEqual({ epoch: 1, seq: 2 });

    // 4. First-call consistency across ALL 4 APIs when an empty-ready projection (status=ready, ordinal=0)
    // receives its first unsynced JSONL event — NO polling, NO drain() before first assertion!
    const apiCases = [
      { id: 'projection_empty_ready_hist', call: (id: string) => timelineProjection.queryHistory({ sessionId: id, limit: 10 }) },
      { id: 'projection_empty_ready_types', call: (id: string) => timelineProjection.queryByTypes({ sessionId: id, types: ['assistant.text'], limit: 10 }) },
      { id: 'projection_empty_ready_tail', call: (id: string) => timelineProjection.queryCompletedTextTail(id, 10) },
    ] as const;
    for (const c of apiCases) {
      writeFileSync(timelineStore.filePath(c.id), '');
      expect(await timelineProjection.rebuildSession(c.id)).toBe(true);
      appendFileSync(
        timelineStore.filePath(c.id),
        `${JSON.stringify(makeEvent(c.id, 1, 'assistant.text', { text: 'first-delta', streaming: false }, 1002))}\n`,
      );
      const firstResult = await c.call(c.id);
      expect(firstResult?.map((e) => e.seq)).toEqual([1]);
    }
    const emptyReadyLatest = 'projection_empty_ready_latest';
    writeFileSync(timelineStore.filePath(emptyReadyLatest), '');
    expect(await timelineProjection.rebuildSession(emptyReadyLatest)).toBe(true);
    appendFileSync(
      timelineStore.filePath(emptyReadyLatest),
      `${JSON.stringify(makeEvent(emptyReadyLatest, 1, 'assistant.text', { text: 'first-delta', streaming: false }, 1002))}\n`,
    );
    expect(await timelineProjection.queryLatest(emptyReadyLatest)).toEqual({ epoch: 1, seq: 1 });

    // 5. Retention-emptied stale session (events cleared -> 0 rows, ordinal > 0, new JSONL delta) syncs on first read
    const retClearedId = 'projection_retention_emptied_delta';
    writeFileSync(
      timelineStore.filePath(retClearedId),
      `${JSON.stringify(makeEvent(retClearedId, 1, 'assistant.text', { text: 'old-expired', streaming: false }, 1000))}\n`,
    );
    expect(await timelineProjection.rebuildSession(retClearedId)).toBe(true);
    const adminDb = new DatabaseSync(dbPath!);
    try {
      adminDb.prepare('DELETE FROM timeline_projection_events WHERE session_id = ?').run(retClearedId);
    } finally {
      adminDb.close();
    }
    appendFileSync(
      timelineStore.filePath(retClearedId),
      `${JSON.stringify(makeEvent(retClearedId, 2, 'assistant.text', { text: 'new-after-clear', streaming: false }, 2000))}\n`,
    );
    const retFirstRead = await timelineProjection.queryHistory({ sessionId: retClearedId, limit: 10 });
    expect(retFirstRead?.map((e) => e.seq)).toEqual([2]);

    // 6. Existing ready non-empty session with stale JSONL + mtime-only still preserves fast read and non-matching filter empty
    const filterEmptyId = 'projection_sync_filter_empty';
    writeFileSync(timelineStore.filePath(filterEmptyId), '');
    expect(await timelineProjection.rebuildSession(filterEmptyId)).toBe(true);
    appendFileSync(
      timelineStore.filePath(filterEmptyId),
      `${JSON.stringify(makeEvent(filterEmptyId, 1, 'tool.result', { text: 'tool-only' }, 1003))}\n`,
    );
    expect(await timelineProjection.queryByTypes({ sessionId: filterEmptyId, types: ['assistant.text'], limit: 10 })).toEqual([]);
  }, 15_000);

  it('serves ready-session reads via readWorker while writer worker is blocked on another session lock', async () => {
    const { timelineProjection, timelineStore } = await loadModules();
    const readySession = 'projection_causal_read';
    const blockedSession = 'projection_causal_write';
    timelineStore.append(makeEvent(readySession, 1, 'user.message', { text: 'hello' }, 1000));
    timelineStore.append(makeEvent(readySession, 2, 'assistant.text', { text: 'world', streaming: false }, 1001));
    timelineStore.append(makeEvent(blockedSession, 1, 'assistant.text', { text: 'other', streaming: false }, 1002));
    await timelineStore.flushSession(readySession);
    await timelineStore.flushSession(blockedSession);
    await timelineProjection.rebuildSession(readySession);
    await timelineProjection.rebuildSession(blockedSession);

    // Warm readWorker (writerSchemaReady = true)
    expect((await timelineProjection.queryHistory({ sessionId: readySession, limit: 10 }))?.map((e) => e.seq)).toEqual([1, 2]);

    const blocker = new DatabaseSync(dbPath!);
    blocker.exec('BEGIN IMMEDIATE');
    let writerFinished = false;
    try {
      const blockedWrite = timelineProjection.deleteSession(blockedSession).then(() => {
        writerFinished = true;
      });
      await sleep(50);
      expect(writerFinished).toBe(false);

      // All 4 read queries on readySession must resolve while writer is still blocked behind blocker lock
      const [hist, byTypes, completedTail, latest] = await Promise.all([
        timelineProjection.queryHistory({ sessionId: readySession, limit: 10 }),
        timelineProjection.queryByTypes({ sessionId: readySession, types: ['user.message', 'assistant.text'], limit: 10 }),
        timelineProjection.queryCompletedTextTail(readySession, 10, { visibleOnly: true }),
        timelineProjection.queryLatest(readySession),
      ]);
      expect(writerFinished).toBe(false);
      expect(hist?.map((e) => e.seq)).toEqual([1, 2]);
      expect(byTypes?.map((e) => e.seq)).toEqual([1, 2]);
      expect(completedTail?.map((e) => e.seq)).toEqual([1, 2]);
      expect(latest).toEqual({ epoch: 1, seq: 2 });

      blocker.exec('ROLLBACK');
      await blockedWrite;
      expect(writerFinished).toBe(true);
    } finally {
      try { blocker.close(); } catch { /* ignore */ }
    }
  }, 15_000);

  it('keeps through cutoff atomic in single-statement CTE even when concurrent rebuild renumbers ordinals', async () => {
    const { timelineProjection, timelineStore } = await loadModules();
    const sessionId = 'projection_through_cte_snapshot';
    const timelineFile = timelineStore.filePath(sessionId);
    mkdirSync(join(tempHome!, '.imcodes', 'timeline'), { recursive: true });

    const lines: string[] = [];
    for (let i = 1; i <= 10; i += 1) {
      lines.push(JSON.stringify(makeEvent(sessionId, i, i % 2 === 0 ? 'assistant.text' : 'user.message', { text: `msg-${i}`, streaming: false }, 1000 + i)));
    }
    writeFileSync(timelineFile, `${lines.join('\n')}\n`);
    expect(await timelineProjection.rebuildSession(sessionId)).toBe(true);

    // Warm reader then simulate truncate + rebuild renumbering cutoff seq=10 -> ordinal 1 and adding seq=11 -> ordinal 2
    expect(await timelineStore.readCompletedTextTail(sessionId, 5, { visibleOnly: true, through: { epoch: 1, seq: 10, ts: 1010 } })).toHaveLength(5);
    const renumbered = [
      lines[9]!,
      JSON.stringify(makeEvent(sessionId, 11, 'assistant.text', { text: 'post-cutoff-11', streaming: false }, 1011)),
    ];
    writeFileSync(timelineFile, `${renumbered.join('\n')}\n`);

    const [, tailAfterRebuild] = await Promise.all([
      timelineProjection.rebuildSession(sessionId),
      timelineStore.readCompletedTextTail(sessionId, 10, { visibleOnly: true, through: { epoch: 1, seq: 10, ts: 1010 } }),
    ]);
    expect(tailAfterRebuild.every((e) => e.seq <= 10)).toBe(true);

    const postRebuildTail = await timelineStore.readCompletedTextTail(sessionId, 10, { visibleOnly: true, through: { epoch: 1, seq: 10, ts: 1010 } });
    expect(postRebuildTail.map((e) => e.seq)).toEqual([10]);
  }, 15_000);
});
