import { afterEach, describe, expect, it, vi } from 'vitest';
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { tmpdir } from 'node:os';
import { createRequire } from 'node:module';
import type { TimelineEvent } from '../../src/daemon/timeline-event.js';
import type { TimelineHistoryWorkerRequest } from '../../src/daemon/timeline-history-worker-types.js';
import { TIMELINE_HISTORY_DETAIL_CANDIDATE_RESPONSE_MAX_BYTES } from '../../src/daemon/timeline-history-sanitize.js';
import { TIMELINE_HISTORY_WORKER_ERROR_REASONS } from '../../shared/timeline-history-errors.js';

const require = createRequire(import.meta.url);
const { DatabaseSync } = require('node:sqlite') as typeof import('node:sqlite');
type DatabaseSyncInstance = InstanceType<typeof DatabaseSync>;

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

function createProjectionSchema(db: DatabaseSyncInstance): void {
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
    CREATE INDEX idx_timeline_projection_events_session_type_ts
      ON timeline_projection_events(session_id, type, ts DESC, append_ordinal DESC);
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
}

function insertSession(db: DatabaseSyncInstance, sessionId: string, status = 'ready'): void {
  db.prepare(`
    INSERT INTO timeline_projection_sessions (
      session_id, last_projected_append_ordinal, source_file_size_bytes,
      source_file_mtime_ms, projection_version, status, last_rebuilt_at
    ) VALUES (?, ?, ?, ?, ?, ?, ?)
  `).run(sessionId, 0, 1, 1, 1, status, Date.now());
}

function insertEvent(db: DatabaseSyncInstance, appendOrdinal: number, event: TimelineEvent): void {
  db.prepare(`
    INSERT INTO timeline_projection_events (
      session_id, append_ordinal, event_id, ts, seq, epoch, type, source,
      confidence, streaming, hidden, text, payload_json, created_at, updated_at
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
  `).run(
    event.sessionId,
    appendOrdinal,
    event.eventId,
    event.ts,
    event.seq,
    event.epoch,
    event.type,
    event.source,
    event.confidence,
    event.payload.streaming === true ? 1 : 0,
    event.hidden === true ? 1 : 0,
    typeof event.payload.text === 'string' ? event.payload.text : null,
    JSON.stringify(event.payload),
    Date.now(),
    Date.now(),
  );
}

describe('timeline history worker', () => {
  let tempDir: string | null = null;

  afterEach(() => {
    vi.restoreAllMocks();
    vi.resetModules();
    vi.unmock('node:worker_threads');
    if (tempDir) rmSync(tempDir, { recursive: true, force: true });
    tempDir = null;
  });

  async function loadWorker(prepare: (db: DatabaseSyncInstance) => void) {
    tempDir = mkdtempSync(join(tmpdir(), 'imcodes-timeline-history-worker-'));
    const dbPath = join(tempDir, 'timeline.sqlite');
    mkdirSync(dirname(dbPath), { recursive: true });
    const db = new DatabaseSync(dbPath);
    try {
      createProjectionSchema(db);
      prepare(db);
    } finally {
      db.close();
    }

    vi.doMock('node:worker_threads', async (importOriginal) => ({
      ...(await importOriginal<typeof import('node:worker_threads')>()),
      workerData: { dbPath },
      parentPort: {
        on: vi.fn(),
        postMessage: vi.fn(),
      },
    }));

    return await import('../../src/daemon/timeline-history-worker.js');
  }

  function request(overrides: Partial<TimelineHistoryWorkerRequest>): TimelineHistoryWorkerRequest {
    return {
      workerRequestId: 1,
      workerSlotId: 1,
      workerGeneration: 1,
      sessionName: 'deck_hist',
      limit: 20,
      contentTypes: ['user.message', 'assistant.text', 'tool.result'],
      stateTypes: ['session.state'],
      ...overrides,
    };
  }

  it('builds history from SQLite, interleaves state events, and caps large tool payloads', async () => {
    const huge = 'x'.repeat(2 * 1024 * 1024);
    const { handleTimelineHistoryWorkerRequest } = await loadWorker((db) => {
      insertSession(db, 'deck_hist');
      insertEvent(db, 1, makeEvent('deck_hist', 1, 'user.message', { text: 'hello' }, 100));
      insertEvent(db, 2, makeEvent('deck_hist', 2, 'session.state', { state: 'running' }, 101));
      insertEvent(db, 3, makeEvent('deck_hist', 3, 'tool.result', {
        output: huge,
        detail: { output: huge, raw: { aggregatedOutput: huge } },
      }, 102));
      insertEvent(db, 4, makeEvent('deck_hist', 4, 'assistant.text', { text: 'done', streaming: false }, 103));
    });

    const result = await handleTimelineHistoryWorkerRequest(request({}));

    expect(result.kind).toBe('success');
    if (result.kind !== 'success') throw new Error(result.reason);
    expect(result.events.map((event) => event.eventId)).toEqual([
      'deck_hist-1-user.message',
      'deck_hist-2-session.state',
      'deck_hist-3-tool.result',
      'deck_hist-4-assistant.text',
    ]);
    expect(result.eventsRead).toBe(4);
    expect(result.payloadBytes).toBeLessThan(1024 * 1024);
    const toolEvent = result.events.find((event) => event.type === 'tool.result');
    expect(toolEvent).toBeTruthy();
    expect(Buffer.byteLength(JSON.stringify(toolEvent), 'utf8')).toBeLessThan(40 * 1024);
    expect(JSON.stringify(toolEvent)).toContain('history truncated');
    expect(result.detailCandidates.every((candidate) => Buffer.byteLength(candidate.value, 'utf8') <= candidate.valueMaxBytes)).toBe(true);
  });

  it('uses one extra content row as an older-history sentinel without returning it', async () => {
    const { handleTimelineHistoryWorkerRequest } = await loadWorker((db) => {
      insertSession(db, 'deck_hist');
      insertEvent(db, 1, makeEvent('deck_hist', 1, 'user.message', { text: 'oldest' }, 100));
      insertEvent(db, 2, makeEvent('deck_hist', 2, 'user.message', { text: 'middle' }, 101));
      insertEvent(db, 3, makeEvent('deck_hist', 3, 'assistant.text', { text: 'latest', streaming: false }, 102));
    });

    const result = await handleTimelineHistoryWorkerRequest(request({ limit: 2 }));

    expect(result.kind).toBe('success');
    if (result.kind !== 'success') throw new Error(result.reason);
    expect(result.hasMore).toBe(true);
    expect(result.eventsRead).toBe(3);
    expect(result.events.map((event) => event.eventId)).toEqual([
      'deck_hist-2-user.message',
      'deck_hist-3-assistant.text',
    ]);
  });

  it('filters a same-epoch cursor by seq when timestamps are identical', async () => {
    const { handleTimelineHistoryWorkerRequest } = await loadWorker((db) => {
      insertSession(db, 'deck_hist');
      insertEvent(db, 1, makeEvent('deck_hist', 1, 'user.message', { text: 'already shown' }, 100));
      insertEvent(db, 2, makeEvent('deck_hist', 2, 'user.message', { text: 'cursor boundary' }, 100));
      insertEvent(db, 3, makeEvent('deck_hist', 3, 'assistant.text', { text: 'new event', streaming: false }, 100));
    });

    const result = await handleTimelineHistoryWorkerRequest(request({ epoch: 1, afterSeq: 2, afterTs: 100 }));

    expect(result.kind).toBe('success');
    if (result.kind !== 'success') throw new Error(result.reason);
    expect(result.events.map((event) => event.payload.text)).toEqual(['new event']);
  });

  it('does not send multi-MB raw detail candidates back to the main thread', async () => {
    const huge = 'x'.repeat(2 * 1024 * 1024);
    const { handleTimelineHistoryWorkerRequest } = await loadWorker((db) => {
      insertSession(db, 'deck_hist');
      insertEvent(db, 1, makeEvent('deck_hist', 1, 'tool.result', {
        output: huge,
        detail: { output: huge },
      }, 100));
    });

    const result = await handleTimelineHistoryWorkerRequest(request({}));

    expect(result.kind).toBe('success');
    if (result.kind !== 'success') throw new Error(result.reason);
    expect(result.detailCandidates).toEqual([]);
  });

  it('caps aggregate detail candidate bytes returned from the worker', async () => {
    const medium = 'x'.repeat(80 * 1024);
    const { handleTimelineHistoryWorkerRequest } = await loadWorker((db) => {
      insertSession(db, 'deck_hist');
      for (let seq = 1; seq <= 8; seq += 1) {
        insertEvent(db, seq, makeEvent('deck_hist', seq, 'tool.result', {
          output: `${medium}-${seq}`,
        }, 100 + seq));
      }
    });

    const result = await handleTimelineHistoryWorkerRequest(request({ maxResponseBytes: 512 * 1024 }));

    expect(result.kind).toBe('success');
    if (result.kind !== 'success') throw new Error(result.reason);
    const aggregateBytes = result.detailCandidates.reduce((total, candidate) => total + candidate.valueBytes, 0);
    expect(aggregateBytes).toBeLessThanOrEqual(TIMELINE_HISTORY_DETAIL_CANDIDATE_RESPONSE_MAX_BYTES);
  });

  it('returns projection_unavailable instead of doing main-thread fallback work inside the worker', async () => {
    const { handleTimelineHistoryWorkerRequest } = await loadWorker((db) => {
      insertSession(db, 'deck_hist', 'building');
    });

    const result = await handleTimelineHistoryWorkerRequest(request({}));

    expect(result).toMatchObject({
      kind: 'error',
      reason: TIMELINE_HISTORY_WORKER_ERROR_REASONS.PROJECTION_UNAVAILABLE,
      sanitized: true,
    });
  });

  it('guarantees up to 24 newest readable text events independently of 250+ tool events and keeps beforeTs strict', async () => {
    const { handleTimelineHistoryWorkerRequest } = await loadWorker((db) => {
      insertSession(db, 'deck_tool_flood');
      let ordinal = 1;
      for (let i = 1; i <= 25; i += 1) {
        const type = i % 2 === 1 ? 'user.message' : 'assistant.text';
        insertEvent(db, ordinal, makeEvent('deck_tool_flood', ordinal, type, { text: `msg-${i}` }, 100 + i));
        ordinal += 1;
      }
      for (let i = 1; i <= 250; i += 1) {
        const type = i % 2 === 1 ? 'tool.call' : 'tool.result';
        insertEvent(db, ordinal, makeEvent('deck_tool_flood', ordinal, type, { tool: 'Read', output: `tool-${i}` }, 1000 + i));
        ordinal += 1;
      }
    });

    const tail = await handleTimelineHistoryWorkerRequest(request({
      sessionName: 'deck_tool_flood',
      limit: 200,
      contentTypes: ['user.message', 'assistant.text', 'tool.call', 'tool.result'],
      stateTypes: ['session.state'],
    }));

    expect(tail.kind).toBe('success');
    if (tail.kind !== 'success') throw new Error(tail.reason);
    const texts = tail.events.filter((e) => e.type === 'user.message' || e.type === 'assistant.text');
    const tools = tail.events.filter((e) => e.type === 'tool.call' || e.type === 'tool.result');
    expect(texts).toHaveLength(24);
    expect(texts[0]!.payload.text).toBe('msg-2');
    expect(texts[23]!.payload.text).toBe('msg-25');
    expect(tools).toHaveLength(176);
    expect(tools[0]!.ts).toBe(1075);
    expect(tail.events).toHaveLength(200);
    expect(tail.hasMore).toBe(true);
    expect(tail.cursorFloorTs).toBe(1075);

    // Paging older with beforeTs must NOT re-pull newer/spliced events >= beforeTs.
    const olderPage = await handleTimelineHistoryWorkerRequest(request({
      sessionName: 'deck_tool_flood',
      limit: 50,
      beforeTs: tail.cursorFloorTs,
      contentTypes: ['user.message', 'assistant.text', 'tool.call', 'tool.result'],
      stateTypes: ['session.state'],
    }));
    expect(olderPage.kind).toBe('success');
    if (olderPage.kind !== 'success') throw new Error(olderPage.reason);
    expect(olderPage.events.every((e) => e.ts < tail.cursorFloorTs!)).toBe(true);
    expect(olderPage.events.map((e) => e.ts)).toContain(1074);
  });
});

describe('timeline history worker: transient readiness failure is not absence', () => {
  const originalHome = process.env.HOME;
  let tempDir: string | null = null;

  afterEach(() => {
    vi.resetModules();
    vi.doUnmock('node:worker_threads');
    if (originalHome === undefined) delete process.env.HOME;
    else process.env.HOME = originalHome;
    if (tempDir) rmSync(tempDir, { recursive: true, force: true });
    tempDir = null;
  });

  /**
   * Load the worker against a projection DB whose readiness probe THROWS rather
   * than returning a "not ready" row. Under peak load the real throw is
   * SQLITE_BUSY: the reader exhausts busy_timeout while a writer checkpoints the
   * WAL. Dropping the sessions table reproduces the same control flow -- the
   * probe raises instead of answering -- deterministically and in milliseconds,
   * without racing a real writer.
   */
  async function loadWorkerWithThrowingReadiness() {
    tempDir = mkdtempSync(join(tmpdir(), 'imcodes-timeline-history-busy-'));
    const dbPath = join(tempDir, 'timeline.sqlite');
    mkdirSync(dirname(dbPath), { recursive: true });
    const db = new DatabaseSync(dbPath);
    try {
      db.exec(`
        CREATE TABLE timeline_projection_events (
          session_id TEXT NOT NULL, append_ordinal INTEGER NOT NULL, event_id TEXT NOT NULL,
          ts INTEGER NOT NULL, seq INTEGER NOT NULL, epoch INTEGER NOT NULL, type TEXT NOT NULL,
          source TEXT NOT NULL, confidence TEXT NOT NULL, payload_json TEXT NOT NULL
        );
      `);
      // No timeline_projection_sessions table: the readiness SELECT raises.
    } finally {
      db.close();
    }
    vi.doMock('node:worker_threads', async (importOriginal) => ({
      ...(await importOriginal<typeof import('node:worker_threads')>()),
      workerData: { dbPath },
      parentPort: { on: vi.fn(), postMessage: vi.fn() },
    }));
    return await import('../../src/daemon/timeline-history-worker.js');
  }

  it('reports a raising readiness probe as transient, never as projection_unavailable', async () => {
    // This is the exact fail-open behind the incident. sessionProjectionReady()
    // swallows ANY throw and returns false, so a transient saturation error is
    // reported with the one reason the command layer treats as "the projection
    // genuinely does not exist" -- and its response to that is to run heavy
    // SQLite/synthesize/sanitize on the main event loop, precisely when the
    // process is already saturated.
    //
    // Absence and busy must therefore be different signals. Only absence may
    // license the main-thread path.
    const worker = await loadWorkerWithThrowingReadiness();
    const result = await worker.handleTimelineHistoryWorkerRequest({
      workerRequestId: 1,
      workerSlotId: 1,
      workerGeneration: 1,
      sessionName: 'deck_saturated_brain',
      limit: 100,
      maxResponseBytes: 512_000,
      contentTypes: ['assistant.text'],
      stateTypes: ['session.state'],
    } as TimelineHistoryWorkerRequest);

    expect(result.kind).toBe('error');
    const reason = (result as { reason: string }).reason;
    expect(reason, 'a throwing readiness probe must not be reported as absence')
      .not.toBe(TIMELINE_HISTORY_WORKER_ERROR_REASONS.PROJECTION_UNAVAILABLE);
    expect(reason).toBe(TIMELINE_HISTORY_WORKER_ERROR_REASONS.PROJECTION_BUSY);
  });

  it('still reports genuine absence as projection_unavailable', async () => {
    // The by-design case must survive: a session with no projection row is
    // legitimately unavailable, and that is the only case allowed to reach the
    // main thread.
    tempDir = mkdtempSync(join(tmpdir(), 'imcodes-timeline-history-absent-'));
    const dbPath = join(tempDir, 'timeline.sqlite');
    mkdirSync(dirname(dbPath), { recursive: true });
    const db = new DatabaseSync(dbPath);
    try { createProjectionSchema(db); } finally { db.close(); }
    vi.doMock('node:worker_threads', async (importOriginal) => ({
      ...(await importOriginal<typeof import('node:worker_threads')>()),
      workerData: { dbPath },
      parentPort: { on: vi.fn(), postMessage: vi.fn() },
    }));
    const worker = await import('../../src/daemon/timeline-history-worker.js');
    const result = await worker.handleTimelineHistoryWorkerRequest({
      workerRequestId: 1,
      workerSlotId: 1,
      workerGeneration: 1,
      sessionName: 'deck_never_projected_brain',
      limit: 100,
      maxResponseBytes: 512_000,
      contentTypes: ['assistant.text'],
      stateTypes: ['session.state'],
    } as TimelineHistoryWorkerRequest);
    expect(result.kind).toBe('error');
    expect((result as { reason: string }).reason)
      .toBe(TIMELINE_HISTORY_WORKER_ERROR_REASONS.PROJECTION_UNAVAILABLE);
  });
});
