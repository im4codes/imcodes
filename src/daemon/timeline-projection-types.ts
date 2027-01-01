import type { TimelineEvent, TimelineEventType } from './timeline-event.js';

export type ProjectionSessionStatus = 'missing' | 'building' | 'ready' | 'stale' | 'corrupt';

export interface ProjectionSessionMeta {
  sessionId: string;
  lastProjectedAppendOrdinal: number;
  sourceFileSizeBytes: number;
  sourceFileMtimeMs: number;
  projectionVersion: number;
  status: ProjectionSessionStatus;
  lastRebuiltAt: number | null;
}

export interface TimelineTextTailOptions {
  visibleOnly?: boolean;
  /** Inclusive append boundary; timestamp is only used for its indexed lookup. */
  through?: { epoch: number; seq: number; ts: number };
}

export interface TimelineProjectionQuery {
  sessionId: string;
  limit?: number;
  afterTs?: number;
  /** Optional same-daemon cursor. When supplied, epoch and seq form the
   * authoritative boundary even when many events share one timestamp. */
  afterSeq?: number;
  epoch?: number;
  beforeTs?: number;
  types?: TimelineEventType[];
}

export interface TimelineProjectionQueryResult {
  source: 'sqlite';
  events: TimelineEvent[];
  staleFileMeta?: { size: number; mtimeMs: number };
}

export interface TimelineProjectionCompletedText {
  source: 'sqlite';
  events: TimelineEvent[];
  staleFileMeta?: { size: number; mtimeMs: number };
}

export interface TimelineProjectionNeedsWriterResult {
  source: 'needs_writer';
}

export interface TimelineProjectionLatestEnvelope {
  latest: { epoch: number; seq: number } | null;
  staleFileMeta?: { size: number; mtimeMs: number };
}

export interface ProjectionWorkerRequestMap {
  recordAppendedEvent: { event: TimelineEvent };
  queryHistory: TimelineProjectionQuery;
  queryByTypes: Required<Pick<TimelineProjectionQuery, 'sessionId' | 'types'>> & Omit<TimelineProjectionQuery, 'types'>;
  queryCompletedTextTail: { sessionId: string; limit?: number; options?: TimelineTextTailOptions };
  queryLatest: { sessionId: string; includeMeta?: boolean };
  hasEventId: { sessionId: string; eventId: string };
  syncIfStale: { sessionId: string; expectedSize: number; expectedMtimeMs: number };
  rebuildSession: { sessionId: string };
  pruneSessionToAuthoritative: { sessionId: string; keepLast: number };
  deleteSession: { sessionId: string };
  checkpointIfNeeded: Record<string, never>;
  retentionTick: { now?: number };
  shutdown: Record<string, never>;
}

export interface ProjectionWorkerResponseMap {
  recordAppendedEvent: boolean;
  queryHistory: TimelineProjectionQueryResult | TimelineProjectionNeedsWriterResult;
  queryByTypes: TimelineProjectionQueryResult | TimelineProjectionNeedsWriterResult;
  queryCompletedTextTail: TimelineProjectionCompletedText | TimelineProjectionNeedsWriterResult;
  queryLatest: { epoch: number; seq: number } | TimelineProjectionLatestEnvelope | TimelineProjectionNeedsWriterResult | null;
  hasEventId: { exists: boolean; staleFileMeta?: { size: number; mtimeMs: number } } | TimelineProjectionNeedsWriterResult;
  syncIfStale: boolean;
  rebuildSession: boolean;
  pruneSessionToAuthoritative: boolean;
  deleteSession: boolean;
  checkpointIfNeeded: boolean;
  retentionTick: Record<string, unknown>;
  shutdown: true;
}

export type ProjectionWorkerRequestType = keyof ProjectionWorkerRequestMap;

export interface ProjectionWorkerEnvelope<T extends ProjectionWorkerRequestType = ProjectionWorkerRequestType> {
  id: number;
  type: T;
  payload: ProjectionWorkerRequestMap[T];
}

export interface ProjectionWorkerSuccess<T extends ProjectionWorkerRequestType = ProjectionWorkerRequestType> {
  id: number;
  ok: true;
  type: T;
  result: ProjectionWorkerResponseMap[T];
}

export interface ProjectionWorkerFailure<T extends ProjectionWorkerRequestType = ProjectionWorkerRequestType> {
  id: number;
  ok: false;
  type: T;
  error: string;
  code?: string;
}

export type ProjectionWorkerResponse = ProjectionWorkerSuccess | ProjectionWorkerFailure;
