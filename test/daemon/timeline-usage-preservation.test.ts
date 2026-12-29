import { afterEach, describe, expect, it, vi } from 'vitest';
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { tmpdir } from 'node:os';
import { createRequire } from 'node:module';
import { TimelineEmitter } from '../../src/daemon/timeline-emitter.js';
import type { TimelineEvent } from '../../src/daemon/timeline-event.js';
import {
  mergeSubstantiveAndStateEvents,
  resolveLatestUsageFallbackEvent,
} from '../../src/daemon/timeline-history-selection.js';
import { sanitizeTimelineHistoryEventsForTransport } from '../../src/daemon/timeline-history-sanitize.js';
import type { TimelineHistoryWorkerRequest } from '../../src/daemon/timeline-history-worker-types.js';

const require = createRequire(import.meta.url);
const { DatabaseSync } = require('node:sqlite') as typeof import('node:sqlite');
type DatabaseSyncInstance = InstanceType<typeof DatabaseSync>;

function makeEvent(
  sessionId: string,
  seq: number,
  type: TimelineEvent['type'],
  payload: Record<string, unknown>,
  ts = seq,
  epoch = 1,
): TimelineEvent {
  return {
    eventId: `${sessionId}-${epoch}-${seq}-${type}`,
    sessionId,
    ts,
    seq,
    epoch,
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

function insertSession(db: DatabaseSyncInstance, sessionId: string): void {
  db.prepare(`
    INSERT INTO timeline_projection_sessions (
      session_id, last_projected_append_ordinal, source_file_size_bytes,
      source_file_mtime_ms, projection_version, status, last_rebuilt_at
    ) VALUES (?, 0, 1, 1, 1, 'ready', ?)
  `).run(sessionId, Date.now());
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

describe('timeline usage.update timestamp and tail history preservation', () => {
  let tempDir: string | null = null;

  afterEach(() => {
    vi.restoreAllMocks();
    vi.resetModules();
    vi.unmock('node:worker_threads');
    if (tempDir) rmSync(tempDir, { recursive: true, force: true });
    tempDir = null;
  });

  it('advances ts for stable-eventId usage.update and agent.status while keeping assistant.text anchored to first-seen ts', () => {
    const emitter = new TimelineEmitter();

    // Rolling usage.update must advance ts
    const u1 = emitter.emit('s-ts', 'usage.update', { inputTokens: 1000 }, { eventId: 'transport:s-ts:usage:usage', ts: 1_000 });
    const u2 = emitter.emit('s-ts', 'usage.update', { inputTokens: 2000 }, { eventId: 'transport:s-ts:usage:usage', ts: 50_000 });
    expect(u1?.ts).toBe(1_000);
    expect(u2?.ts).toBe(50_000);

    // Rolling agent.status must advance ts
    const st1 = emitter.emit('s-ts', 'agent.status', { status: 'thinking', label: 'A' }, { eventId: 'transport:s-ts:status', ts: 2_000 });
    const st2 = emitter.emit('s-ts', 'agent.status', { status: 'thinking', label: 'B' }, { eventId: 'transport:s-ts:status', ts: 60_000 });
    expect(st1?.ts).toBe(2_000);
    expect(st2?.ts).toBe(60_000);

    // Durable assistant.text must stay pinned to first-seen ts (Stop/cancel ordering invariant)
    const a1 = emitter.emit('s-ts', 'assistant.text', { text: 'partial', streaming: true }, { eventId: 'transport:s-ts:msg-1', ts: 10_000 });
    const a2 = emitter.emit('s-ts', 'assistant.text', { text: 'partial\n\ncancelled', streaming: false }, { eventId: 'transport:s-ts:msg-1', ts: 90_000 });
    expect(a1?.ts).toBe(10_000);
    expect(a2?.ts).toBe(10_000);
  });

  it('retains pinned latest usage.update across total-cap and byte-budget trimming without shifting contiguousFloorTs', async () => {
    const oldUsage = makeEvent('s-cap', 1, 'usage.update', { inputTokens: 220_000, contextWindow: 1_048_576 }, 500);
    const tools = Array.from({ length: 300 }, (_, i) =>
      makeEvent('s-cap', 2 + i, 'tool.call', { tool: 'read_file', summary: `call-${i}` }, 100_000 + i),
    );
    const fallback = await resolveLatestUsageFallbackEvent({
      preserveTextFloor: true,
      afterTs: undefined,
      beforeTs: undefined,
      stateTypes: ['session.state', 'usage.update'],
      stateEvents: [],
      stateCutoffTs: 100_000,
      fetchLatestUsage: () => [oldUsage],
    });
    expect(fallback.event?.eventId).toBe(oldUsage.eventId);
    expect(fallback.readCount).toBe(1);

    // Even when substantive === maxTotalEvents (300), pinned usage.update is kept without evicting substantive rows
    const merged = mergeSubstantiveAndStateEvents({
      substantive: tools,
      stateEvents: [],
      pinnedStateEvents: fallback.event ? [fallback.event] : [],
      contentTypes: ['tool.call'],
      stateCutoffTs: 100_000,
      maxTotalEvents: 300,
    });
    expect(merged.events.some((e) => e.eventId === oldUsage.eventId)).toBe(true);
    expect(merged.events.filter((e) => e.type === 'tool.call')).toHaveLength(300);

    // sanitizeTimelineHistoryEventsForTransport keeps oldUsage and excludes it from contiguousFloorTs
    const sanitized = sanitizeTimelineHistoryEventsForTransport(merged.events, {
      maxResponseBytes: 256 * 1024,
      minTextFloor: 12,
      preserveLatestUsage: true,
    });
    expect(sanitized.events.some((e) => e.eventId === oldUsage.eventId)).toBe(true);
    expect(sanitized.contiguousFloorTs).toBeGreaterThanOrEqual(100_000);
  });

  it('retains latest usage.update under tight 64KiB/256KiB text budgets and full 200-event windows with in-window usage', async () => {
    // 1. Old usage + 30x50KB assistant.text + 300 tool.call under 64KiB and 256KiB
    const oldUsage = makeEvent('s-budget', 1, 'usage.update', { inputTokens: 180_000, contextWindow: 1_048_576 }, 1_000);
    const largeText = 'x'.repeat(50_000);
    const texts = Array.from({ length: 30 }, (_, i) =>
      makeEvent('s-budget', 2 + i, 'assistant.text', { text: largeText, streaming: false }, 20_000 + i),
    );
    const toolBurst = Array.from({ length: 300 }, (_, i) =>
      makeEvent('s-budget', 40 + i, 'tool.call', { tool: 'bash', input: `cmd-${i}` }, 30_000 + i),
    );
    const allEvents = [oldUsage, ...texts, ...toolBurst];

    const res64 = sanitizeTimelineHistoryEventsForTransport(allEvents, {
      maxResponseBytes: 64 * 1024,
      minTextFloor: 12,
      preserveLatestUsage: true,
    });
    expect(res64.events.some((e) => e.eventId === oldUsage.eventId)).toBe(true);
    expect(res64.events.filter((e) => e.type === 'assistant.text')).toHaveLength(1);
    expect(res64.payloadBytes).toBeLessThanOrEqual(64 * 1024);
    expect(res64.contiguousFloorTs).toBeGreaterThanOrEqual(20_000);

    const res256 = sanitizeTimelineHistoryEventsForTransport(allEvents, {
      maxResponseBytes: 256 * 1024,
      minTextFloor: 12,
      preserveLatestUsage: true,
    });
    expect(res256.events.some((e) => e.eventId === oldUsage.eventId)).toBe(true);
    expect(res256.events.filter((e) => e.type === 'assistant.text')).toHaveLength(5);
    expect(res256.payloadBytes).toBeLessThanOrEqual(256 * 1024);
    expect(res256.contiguousFloorTs).toBeGreaterThanOrEqual(20_000);

    // 2. Full 200 content events + in-window usage.update must NOT drop usage or run extra fallback query
    const inWindowUsage = makeEvent('s-full200', 50, 'usage.update', { inputTokens: 99_000, contextWindow: 1_048_576 }, 100_050);
    const content200 = Array.from({ length: 200 }, (_, i) =>
      makeEvent('s-full200', 1 + i, 'tool.call', { tool: 'read_file', summary: `item-${i}` }, 100_000 + i),
    );
    const fetchSpy = vi.fn(() => []);
    const resolved = await resolveLatestUsageFallbackEvent({
      preserveTextFloor: true,
      afterTs: undefined,
      beforeTs: undefined,
      stateTypes: ['session.state', 'usage.update'],
      stateEvents: [inWindowUsage],
      stateCutoffTs: 100_000,
      fetchLatestUsage: fetchSpy,
    });
    expect(resolved.event?.eventId).toBe(inWindowUsage.eventId);
    expect(resolved.readCount).toBe(0);
    expect(fetchSpy).not.toHaveBeenCalled();

    const merged200 = mergeSubstantiveAndStateEvents({
      substantive: content200,
      stateEvents: [inWindowUsage],
      pinnedStateEvents: resolved.event ? [resolved.event] : [],
      contentTypes: ['tool.call'],
      stateCutoffTs: 100_000,
      maxTotalEvents: 200,
    });
    expect(merged200.events.some((e) => e.eventId === inWindowUsage.eventId)).toBe(true);
    expect(merged200.events.filter((e) => e.type === 'tool.call')).toHaveLength(200);
  });

  it('worker preserves latest usage.update on 320 tool-call tail read without dragging cursorFloorTs back, and skips fallback for filtered/paged/incremental reads', async () => {
    tempDir = mkdtempSync(join(tmpdir(), 'imcodes-timeline-usage-worker-'));
    const dbPath = join(tempDir, 'timeline.sqlite');
    mkdirSync(dirname(dbPath), { recursive: true });
    const db = new DatabaseSync(dbPath);
    const oldUsage = makeEvent('s-heavy', 1, 'usage.update', { inputTokens: 434_598, contextWindow: 1_048_576 }, 1_000, 1);
    try {
      createProjectionSchema(db);
      insertSession(db, 's-heavy');
      insertSession(db, 's-empty');
      insertEvent(db, 1, oldUsage);
      // 320 tool calls far newer than oldUsage (epoch 2 to prove multi-epoch unscoped lookup)
      for (let i = 0; i < 320; i += 1) {
        insertEvent(db, 2 + i, makeEvent('s-heavy', 2 + i, 'tool.call', { tool: 'bash', input: `cmd-${i}` }, 50_000 + i, 2));
      }
    } finally {
      db.close();
    }

    vi.doMock('node:worker_threads', async (importOriginal) => ({
      ...(await importOriginal<typeof import('node:worker_threads')>()),
      workerData: { dbPath },
      parentPort: { on: vi.fn(), postMessage: vi.fn() },
    }));
    const { handleTimelineHistoryWorkerRequest } = await import('../../src/daemon/timeline-history-worker.js');

    const baseReq: TimelineHistoryWorkerRequest = {
      workerRequestId: 'req-1',
      workerSlotId: 0,
      workerGeneration: 1,
      sessionName: 's-heavy',
      limit: 100,
      contentTypes: ['user.message', 'assistant.text', 'tool.call', 'tool.result'],
      stateTypes: ['session.state', 'usage.update'],
      maxResponseBytes: 512 * 1024,
      preserveTextFloor: true,
    };

    // 1. Unfiltered tail read includes oldUsage without pulling cursorFloorTs backward
    const tailRes = await handleTimelineHistoryWorkerRequest(baseReq);
    expect(tailRes.kind).toBe('success');
    if (tailRes.kind === 'success') {
      expect(tailRes.events.some((e) => e.eventId === oldUsage.eventId)).toBe(true);
      expect(tailRes.cursorFloorTs).toBeGreaterThanOrEqual(50_220);
    }

    // 2. Filtered read (preserveTextFloor=false) must NOT inject older usage.update
    const filteredRes = await handleTimelineHistoryWorkerRequest({
      ...baseReq,
      workerRequestId: 'req-2',
      preserveTextFloor: false,
    });
    expect(filteredRes.kind).toBe('success');
    if (filteredRes.kind === 'success') {
      expect(filteredRes.events.some((e) => e.type === 'usage.update')).toBe(false);
    }

    // 3. Paged-older read (beforeTs set) must NOT inject usage.update outside range
    const pagedRes = await handleTimelineHistoryWorkerRequest({
      ...baseReq,
      workerRequestId: 'req-3',
      beforeTs: 50_100,
      preserveTextFloor: false,
    });
    expect(pagedRes.kind).toBe('success');
    if (pagedRes.kind === 'success') {
      expect(pagedRes.events.some((e) => e.type === 'usage.update')).toBe(false);
    }

    // 4. Incremental catch-up (afterTs set) must NOT inject older usage.update
    const incRes = await handleTimelineHistoryWorkerRequest({
      ...baseReq,
      workerRequestId: 'req-4',
      afterTs: 50_200,
    });
    expect(incRes.kind).toBe('success');
    if (incRes.kind === 'success') {
      expect(incRes.events.some((e) => e.type === 'usage.update')).toBe(false);
    }

    // 5. Empty session returns cleanly with zero errors
    const emptyRes = await handleTimelineHistoryWorkerRequest({
      ...baseReq,
      workerRequestId: 'req-5',
      sessionName: 's-empty',
    });
    expect(emptyRes.kind).toBe('success');
    if (emptyRes.kind === 'success') {
      expect(emptyRes.events).toHaveLength(0);
    }
  });
});
