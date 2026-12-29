import { parentPort, workerData } from 'node:worker_threads';
import { createRequire } from 'node:module';
import type { TimelineEvent } from './timeline-event.js';
import { shapeTimelineEventsForTransport } from './timeline-response-shaper.js';
import {
  TIMELINE_HISTORY_DETAIL_CANDIDATE_RESPONSE_MAX_BYTES,
  collectTimelineHistoryDetailCandidates,
} from './timeline-history-sanitize.js';
import {
  mergeSubstantiveAndStateEvents,
  resolveLatestUsageFallbackEvent,
  selectSubstantiveWithTextFloor,
} from './timeline-history-selection.js';
import { TIMELINE_HISTORY_MIN_TEXT_FLOOR } from '../../shared/timeline-history-limits.js';
import { TIMELINE_TEXT_HISTORY_EVENT_TYPES, TIMELINE_RESPONSE_SOURCES } from '../../shared/timeline-protocol.js';
import type {
  TimelineHistoryWorkerDetailCandidate,
  TimelineHistoryWorkerError,
  TimelineHistoryWorkerRequest,
  TimelineHistoryWorkerResult,
  TimelineHistoryWorkerSuccess,
} from './timeline-history-worker-types.js';
import { TIMELINE_HISTORY_WORKER_ERROR_REASONS } from '../../shared/timeline-history-errors.js';

const require = createRequire(import.meta.url);
const { DatabaseSync } = require('node:sqlite') as typeof import('node:sqlite');
type DatabaseSyncInstance = InstanceType<typeof DatabaseSync>;

const EXPECTED_TIMELINE_PROJECTION_VERSION = 1;
// The pool resolves the (IMCODES_HOME aware) projection db path and passes it in; a worker never guesses a home directory itself.
if (typeof workerData?.dbPath !== 'string' || !workerData.dbPath) {
  throw new Error('timeline history worker requires workerData.dbPath (resolved by the pool)');
}
const dbPath: string = workerData.dbPath;

let db: DatabaseSyncInstance | null = null;

function ensureDb(): DatabaseSyncInstance {
  if (db) return db;
  const instance = new DatabaseSync(dbPath, { readOnly: true });
  // The read worker previously opened the DB with NO pragmas: a single
  // SQLITE_BUSY (writer checkpointing the WAL) made the query throw, the pool
  // reported the job as failed, and the request degraded to an error/empty
  // response. busy_timeout lets the read block-and-retry inside this worker
  // thread (off the main event loop) instead of failing fast. query_only is a
  // belt-and-braces guard that this connection never writes. cache/mmap keep
  // hot reads off disk for the 500MB+ projection DB.
  instance.exec(`
    PRAGMA busy_timeout = 4000;
    PRAGMA query_only = ON;
    PRAGMA cache_size = -16000;
    PRAGMA mmap_size = 268435456;
  `);
  db = instance;
  return instance;
}

function workerError(message: TimelineHistoryWorkerRequest, reason: TimelineHistoryWorkerError['reason']): TimelineHistoryWorkerError {
  return {
    workerRequestId: message.workerRequestId,
    workerSlotId: message.workerSlotId,
    workerGeneration: message.workerGeneration,
    kind: 'error',
    reason,
    sanitized: true,
  };
}

/**
 * Three outcomes, deliberately not two.
 *
 * `absent` means the projection answered and said it cannot serve this session
 * (no row, wrong version, not finished building). That is durable, and it is
 * the ONLY state that may send the request to the main thread.
 *
 * `busy` means the probe could not answer at all -- it raised. Under peak load
 * that is SQLITE_BUSY after busy_timeout expires while a writer checkpoints the
 * WAL. Previously this was swallowed into `false` and reported as absence, so
 * saturation was answered by running heavy SQLite, synthesize and sanitize on
 * the event loop: the incident. An unanswered probe now fails closed to a
 * retryable signal rather than being read as a durable verdict.
 */
type ProjectionReadiness = 'ready' | 'absent' | 'busy';

function sessionProjectionReadiness(sessionName: string): ProjectionReadiness {
  let row: Record<string, unknown> | undefined;
  try {
    row = ensureDb().prepare(`
      SELECT status, projection_version
      FROM timeline_projection_sessions
      WHERE session_id = ?
    `).get(sessionName) as Record<string, unknown> | undefined;
  } catch {
    // No verdict was produced. Do not invent one.
    return 'busy';
  }
  return !!row
    && String(row.status) === 'ready'
    && Number(row.projection_version) === EXPECTED_TIMELINE_PROJECTION_VERSION
    ? 'ready'
    : 'absent';
}

function rowToEvent(row: Record<string, unknown>): TimelineEvent {
  const payload = JSON.parse(String(row.payload_json)) as Record<string, unknown>;
  return {
    eventId: String(row.event_id),
    sessionId: String(row.session_id),
    ts: Number(row.ts),
    seq: Number(row.seq),
    epoch: Number(row.epoch),
    source: String(row.source) as TimelineEvent['source'],
    confidence: String(row.confidence) as TimelineEvent['confidence'],
    type: String(row.type) as TimelineEvent['type'],
    payload,
    ...(Number(row.hidden) === 1 ? { hidden: true } : {}),
  };
}

function compareTimelineEventsForReplay(a: TimelineEvent, b: TimelineEvent): number {
  return a.ts - b.ts || a.seq - b.seq || a.eventId.localeCompare(b.eventId);
}

function buildRangeSql(
  base: string,
  afterTs?: number,
  afterSeq?: number,
  epoch?: number,
  beforeTs?: number,
): { sql: string; params: unknown[] } {
  const clauses = [base];
  const params: unknown[] = [];
  if (epoch !== undefined) {
    clauses.push('AND epoch = ?');
    params.push(epoch);
  }
  if (afterSeq !== undefined) {
    clauses.push('AND seq > ?');
    params.push(afterSeq);
  }
  // A validated same-epoch sequence cursor is authoritative. Combining it
  // with a timestamp using AND would drop events sharing the boundary ts.
  if (afterTs !== undefined && (afterSeq === undefined || epoch === undefined)) {
    clauses.push('AND ts > ?');
    params.push(afterTs);
  }
  if (beforeTs !== undefined) {
    clauses.push('AND ts < ?');
    params.push(beforeTs);
  }
  return { sql: clauses.join(' '), params };
}

function queryByTypes(
  sessionName: string,
  types: readonly string[],
  limit: number,
  afterTs?: number,
  afterSeq?: number,
  epoch?: number,
  beforeTs?: number,
): TimelineEvent[] {
  if (types.length === 0) return [];
  const boundedLimit = Math.max(1, Math.min(Math.trunc(limit), 10_000));
  const placeholders = types.map(() => '?').join(', ');
  const { sql, params } = buildRangeSql(
    `SELECT * FROM timeline_projection_events WHERE session_id = ? AND type IN (${placeholders})`,
    afterTs,
    afterSeq,
    epoch,
    beforeTs,
  );
  const rows = ensureDb().prepare(`${sql} ORDER BY ts DESC, append_ordinal DESC LIMIT ?`)
    .all(...([sessionName, ...types, ...params, boundedLimit] as any[])) as Array<Record<string, unknown>>;
  return rows.reverse().map(rowToEvent);
}

export function collectSelectedDetailCandidates(
  originalEvents: readonly TimelineEvent[],
  selectedEvents: readonly TimelineEvent[],
): TimelineHistoryWorkerDetailCandidate[] {
  if (selectedEvents.length === 0) return [];
  const candidates: TimelineHistoryWorkerDetailCandidate[] = [];
  const seen = new Set<string>();
  let candidateBytes = 0;

  void originalEvents;
  for (const event of selectedEvents) {
    for (const candidate of collectTimelineHistoryDetailCandidates(event)) {
      const key = `${candidate.eventId}:${candidate.fieldPath}`;
      if (seen.has(key)) continue;
      if (candidateBytes + candidate.valueBytes > TIMELINE_HISTORY_DETAIL_CANDIDATE_RESPONSE_MAX_BYTES) {
        continue;
      }
      seen.add(key);
      candidateBytes += candidate.valueBytes;
      candidates.push(candidate);
    }
  }
  return candidates;
}

export async function handleTimelineHistoryWorkerRequest(
  message: TimelineHistoryWorkerRequest,
): Promise<TimelineHistoryWorkerResult> {
  const tRead = Date.now();
  try {
    const readiness = sessionProjectionReadiness(message.sessionName);
    if (readiness !== 'ready') {
      return workerError(message, readiness === 'busy'
        ? TIMELINE_HISTORY_WORKER_ERROR_REASONS.PROJECTION_BUSY
        : TIMELINE_HISTORY_WORKER_ERROR_REASONS.PROJECTION_UNAVAILABLE);
    }

    const limit = Math.max(1, Math.min(Math.trunc(message.limit), 2000));
    const preserveTextFloor = message.preserveTextFloor ?? (message.beforeTs === undefined && message.stateTypes.length > 0);
    const substantive = queryByTypes(
      message.sessionName,
      message.contentTypes,
      limit + 1,
      message.afterTs,
      message.afterSeq,
      message.epoch,
      message.beforeTs,
    );
    const textTypesForQuery = TIMELINE_TEXT_HISTORY_EVENT_TYPES.filter((type) => message.contentTypes.includes(type));
    const selection = await selectSubstantiveWithTextFloor({
      recentSubstantive: substantive,
      limit,
      preserveTextFloor,
      contentTypes: message.contentTypes,
      fetchRecentTextEvents: (textLimit) => queryByTypes(
        message.sessionName,
        textTypesForQuery,
        textLimit,
        message.afterTs,
        message.afterSeq,
        message.epoch,
        message.beforeTs,
      ),
    });

    let stateEvents: TimelineEvent[] = [];
    if (selection.contiguousCutoffTs !== undefined && message.stateTypes.length > 0) {
      const cutoffTs = selection.contiguousCutoffTs;
      const stateAfterTs = message.afterTs === undefined ? cutoffTs - 1 : Math.max(message.afterTs, cutoffTs - 1);
      stateEvents = queryByTypes(
        message.sessionName,
        message.stateTypes,
        Math.max(limit * 2, 100),
        stateAfterTs,
        message.afterSeq,
        message.epoch,
        message.beforeTs,
      );
    }

    const readMs = Date.now() - tRead;
    const stateCutoffTs = selection.cursorFloorTs ?? selection.contiguousCutoffTs;
    const usageFallback = await resolveLatestUsageFallbackEvent({
      preserveTextFloor,
      afterTs: message.afterTs,
      beforeTs: message.beforeTs,
      stateTypes: message.stateTypes,
      stateEvents,
      stateCutoffTs,
      fetchLatestUsage: () => queryByTypes(
        message.sessionName,
        ['usage.update'],
        1,
        undefined,
        undefined,
        message.epoch,
        undefined,
      ),
    });
    const merged = mergeSubstantiveAndStateEvents({
      substantive: selection.selectedSubstantive,
      stateEvents,
      ...(usageFallback.event ? { pinnedStateEvents: [usageFallback.event] } : {}),
      contentTypes: message.contentTypes,
      stateCutoffTs,
    });
    const hasMoreSubstantive = selection.hasMoreSubstantive || merged.trimmedByTotalCap;
    const trimmed = merged.events;

    const tSanitize = Date.now();
    const sanitized = shapeTimelineEventsForTransport(trimmed, {
      maxResponseBytes: message.maxResponseBytes,
      minTextFloor: preserveTextFloor ? TIMELINE_HISTORY_MIN_TEXT_FLOOR : 0,
      ...(preserveTextFloor ? { preserveLatestUsage: true } : {}),
    });
    const detailCandidates = collectSelectedDetailCandidates(trimmed, sanitized.events);
    const sanitizeMs = Date.now() - tSanitize;
    const cursorFloorTs = preserveTextFloor && selection.cursorFloorTs !== undefined && sanitized.contiguousFloorTs !== undefined
      ? Math.max(selection.cursorFloorTs, sanitized.contiguousFloorTs)
      : (sanitized.contiguousFloorTs ?? selection.cursorFloorTs);

    const response: TimelineHistoryWorkerSuccess = {
      workerRequestId: message.workerRequestId,
      workerSlotId: message.workerSlotId,
      workerGeneration: message.workerGeneration,
      kind: 'success',
      source: TIMELINE_RESPONSE_SOURCES.WORKER_SQLITE,
      events: sanitized.events,
      detailCandidates,
      eventsRead: substantive.length + selection.extraTextEventsRead + stateEvents.length + usageFallback.readCount,
      payloadBytes: sanitized.payloadBytes,
      droppedEvents: sanitized.droppedEvents,
      truncatedEvents: sanitized.truncatedEvents,
      hasMore: hasMoreSubstantive || sanitized.droppedEvents > 0,
      ...(cursorFloorTs !== undefined ? { cursorFloorTs } : {}),
      readMs,
      sanitizeMs,
    };
    return response;
  } catch {
    return workerError(message, TIMELINE_HISTORY_WORKER_ERROR_REASONS.INTERNAL_ERROR);
  }
}

if (!parentPort) {
  throw new Error('timeline-history-worker requires parentPort');
}

parentPort.on('message', async (message: TimelineHistoryWorkerRequest) => {
  const response = await handleTimelineHistoryWorkerRequest(message);
  parentPort?.postMessage(response);
});
