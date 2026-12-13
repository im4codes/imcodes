import { createRequire } from 'node:module';
import { mkdirSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { CHAT_MESSAGE_ORIGINS } from '../../shared/chat-message-origin.js';
import {
  COLLAB_LIMITS,
  COLLAB_WS_MSG,
  buildCollabInboundMessageText,
  isEligibleCollabTargetSession,
  type CollabDeliverPayload,
  type CollabPendingCursor,
} from '../../shared/cross-server-collab.js';
import { createSendDispatchId, deterministicSendMessageId } from '../../shared/send-message-id.js';
import { getSession as defaultGetSession, type SessionRecord } from '../store/session-store.js';
import logger from '../util/logger.js';
import { suppressSqliteExperimentalWarning } from '../util/suppress-sqlite-warning.js';
import { assertNotRealImcodesPathInTests, isUnderTestRunner } from '../util/test-home-guard.js';
import { resolveImcodesHome } from '../util/windows-daemon-lock.js';
import {
  collabAckMessageHttp,
  collabFetchPendingMessages,
  type CollabClientDeps,
  type CollabPendingPage,
} from './collab-client.js';
import type { ServerLink } from './server-link.js';
import { dispatchSessionMessage, type SessionDispatchMessageOptions } from './session-dispatch.js';

const require = createRequire(import.meta.url);
suppressSqliteExperimentalWarning();
const { DatabaseSync } = require('node:sqlite') as typeof import('node:sqlite');
type DatabaseSyncInstance = InstanceType<typeof DatabaseSync>;

const MAX_SEEN_CACHE_ENTRIES = 2_000;

export interface CollabSeenStore {
  has(messageId: string, now?: number): boolean;
  markSeen(messageId: string, expiresAt: number, now?: number): void;
  unmarkSeen(messageId: string): void;
}

export class MemoryCollabSeenStore implements CollabSeenStore {
  private readonly entries = new Map<string, number>();

  private prune(now: number): void {
    for (const [id, expiresAt] of this.entries) {
      if (expiresAt <= now) this.entries.delete(id);
    }
    while (this.entries.size > MAX_SEEN_CACHE_ENTRIES) {
      const oldest = this.entries.keys().next().value;
      if (oldest === undefined) break;
      this.entries.delete(oldest);
    }
  }

  has(messageId: string, now = Date.now()): boolean {
    this.prune(now);
    return this.entries.has(messageId);
  }

  markSeen(messageId: string, expiresAt: number, now = Date.now()): void {
    this.prune(now);
    this.entries.set(messageId, expiresAt);
  }

  unmarkSeen(messageId: string): void {
    this.entries.delete(messageId);
  }
}

export class SqliteCollabSeenStore implements CollabSeenStore {
  private db: DatabaseSyncInstance | null = null;
  private readonly dbPath: string;

  constructor(dbPath: string) {
    this.dbPath = dbPath;
  }

  private ensureDb(): DatabaseSyncInstance {
    if (this.db) return this.db;
    assertNotRealImcodesPathInTests(this.dbPath, 'collab-inbound.sqlite');
    mkdirSync(dirname(this.dbPath), { recursive: true, mode: 0o700 });
    const db = new DatabaseSync(this.dbPath);
    db.exec(`
      PRAGMA journal_mode = WAL;
      PRAGMA busy_timeout = 5000;
      CREATE TABLE IF NOT EXISTS collab_delivered_messages (
        message_id TEXT PRIMARY KEY NOT NULL,
        delivered_at INTEGER NOT NULL,
        expires_at INTEGER NOT NULL
      ) WITHOUT ROWID;
      CREATE INDEX IF NOT EXISTS idx_collab_delivered_expires ON collab_delivered_messages (expires_at);
    `);
    this.db = db;
    return db;
  }

  has(messageId: string, now = Date.now()): boolean {
    const db = this.ensureDb();
    db.prepare('DELETE FROM collab_delivered_messages WHERE expires_at <= ?').run(now);
    const row = db
      .prepare('SELECT message_id FROM collab_delivered_messages WHERE message_id = ? LIMIT 1')
      .get(messageId) as { message_id?: string } | undefined;
    return Boolean(row?.message_id);
  }

  markSeen(messageId: string, expiresAt: number, now = Date.now()): void {
    const db = this.ensureDb();
    db.prepare('DELETE FROM collab_delivered_messages WHERE expires_at <= ?').run(now);
    db.prepare(
      'INSERT INTO collab_delivered_messages (message_id, delivered_at, expires_at) VALUES (?, ?, ?) ON CONFLICT(message_id) DO UPDATE SET delivered_at = excluded.delivered_at, expires_at = excluded.expires_at',
    ).run(messageId, now, expiresAt);
  }

  unmarkSeen(messageId: string): void {
    const db = this.ensureDb();
    db.prepare('DELETE FROM collab_delivered_messages WHERE message_id = ?').run(messageId);
  }

  close(): void {
    this.db?.close();
    this.db = null;
  }
}

let defaultSeenStore: CollabSeenStore | null = null;

function getDefaultSeenStore(): CollabSeenStore {
  if (defaultSeenStore) return defaultSeenStore;
  if (isUnderTestRunner()) {
    defaultSeenStore = new MemoryCollabSeenStore();
    return defaultSeenStore;
  }
  try {
    const dbPath = join(resolveImcodesHome(), 'collab-inbound.sqlite');
    defaultSeenStore = new SqliteCollabSeenStore(dbPath);
  } catch {
    defaultSeenStore = new MemoryCollabSeenStore();
  }
  return defaultSeenStore;
}

const inFlightMessageIds = new Set<string>();

const DEFAULT_PENDING_DRAIN_RETRY_DELAYS_MS = [1_000, 3_000, 10_000, 30_000] as const;
const DEFAULT_PENDING_DRAIN_CONTINUATION_DELAY_MS = 50;
const DEFAULT_MAX_PAGES_PER_DRAIN = 100;

export interface CollabInboundDeps {
  getSession?: (name: string) => SessionRecord | undefined;
  dispatchMessage?: (
    target: SessionRecord,
    message: string,
    options: SessionDispatchMessageOptions,
  ) => Promise<unknown>;
  sendWsAck?: (messageId: string) => boolean;
  sendHttpAck?: (messageId: string) => Promise<void>;
  fetchPending?: () => Promise<CollabDeliverPayload[]>;
  fetchPendingPage?: (cursor: CollabPendingCursor | null) => Promise<CollabPendingPage>;
  seenStore?: CollabSeenStore;
  now?: () => number;
  maxPagesPerDrain?: number;
  continuationDelayMs?: number;
  retryDelaysMs?: readonly number[];
}

export function isValidCollabDeliverPayload(raw: unknown): raw is CollabDeliverPayload {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return false;
  const candidate = raw as Partial<CollabDeliverPayload>;
  return (
    typeof candidate.messageId === 'string' && candidate.messageId.trim().length > 0 && candidate.messageId.length <= COLLAB_LIMITS.MAX_ID_CHARS
    && typeof candidate.correlationId === 'string' && candidate.correlationId.trim().length > 0
    && (candidate.replyToMessageId === null || candidate.replyToMessageId === undefined || typeof candidate.replyToMessageId === 'string')
    && typeof candidate.fromServerId === 'string' && candidate.fromServerId.trim().length > 0
    && typeof candidate.fromServerName === 'string'
    && typeof candidate.fromSession === 'string' && candidate.fromSession.trim().length > 0
    && typeof candidate.fromProject === 'string'
    && typeof candidate.toServerId === 'string' && candidate.toServerId.trim().length > 0
    && typeof candidate.toSession === 'string' && candidate.toSession.trim().length > 0
    && typeof candidate.toProject === 'string'
    && typeof candidate.body === 'string' && candidate.body.length > 0
    && typeof candidate.createdAt === 'number' && Number.isFinite(candidate.createdAt)
    && typeof candidate.expiresAt === 'number' && Number.isFinite(candidate.expiresAt)
  );
}

export type CollabDeliveryOutcome =
  | 'delivered'
  | 'deduplicated'
  | 'expired'
  | 'target_not_found'
  | 'capacity_exhausted'
  | 'in_flight';

interface DetailedDeliveryResult {
  outcome: CollabDeliveryOutcome;
  ackSucceeded: boolean;
  needsRetry: boolean;
}

async function emitAck(messageId: string, deps: CollabInboundDeps): Promise<boolean> {
  let wsAcked = false;
  if (deps.sendWsAck) {
    try {
      wsAcked = deps.sendWsAck(messageId) !== false;
    } catch {
      wsAcked = false;
    }
  }
  if (wsAcked) return true;
  if (deps.sendHttpAck) {
    try {
      await deps.sendHttpAck(messageId);
      return true;
    } catch (err) {
      logger.warn({ err, messageId }, 'Cross-server collab HTTP ACK failed');
      return false;
    }
  }
  // No HTTP fallback provided and WS ACK either failed or wasn't configured:
  return deps.sendWsAck === undefined;
}

async function deliverInboundCollabPayloadDetailed(
  payload: CollabDeliverPayload,
  deps: CollabInboundDeps = {},
): Promise<DetailedDeliveryResult> {
  const now = (deps.now ?? Date.now)();
  if (payload.expiresAt <= now) {
    const ackSucceeded = await emitAck(payload.messageId, deps);
    return { outcome: 'expired', ackSucceeded, needsRetry: !ackSucceeded };
  }
  if (inFlightMessageIds.has(payload.messageId)) {
    return { outcome: 'in_flight', ackSucceeded: true, needsRetry: false };
  }
  const seenStore = deps.seenStore ?? getDefaultSeenStore();
  if (seenStore.has(payload.messageId, now)) {
    const ackSucceeded = await emitAck(payload.messageId, deps);
    return { outcome: 'deduplicated', ackSucceeded, needsRetry: !ackSucceeded };
  }

  const getSessionFn = deps.getSession ?? defaultGetSession;
  const target = getSessionFn(payload.toSession);
  if (!target || !isEligibleCollabTargetSession({
    name: target.name,
    role: target.role,
    label: target.label,
  })) {
    logger.warn({ messageId: payload.messageId, toSession: payload.toSession }, 'Cross-server collab target session missing or ineligible');
    return { outcome: 'target_not_found', ackSucceeded: false, needsRetry: true };
  }

  inFlightMessageIds.add(payload.messageId);
  let durableReceiptRecorded = false;
  try {
    const dispatchFn = deps.dispatchMessage ?? dispatchSessionMessage;
    const text = buildCollabInboundMessageText(payload);
    const localMessageId = deterministicSendMessageId(`collab:${payload.messageId}`);
    const dispatchOutcome = await dispatchFn(target, text, {
      dispatchId: createSendDispatchId(),
      messageId: localMessageId,
      durableQueue: true,
      preserveExistingOnFull: true,
      messageOrigin: CHAT_MESSAGE_ORIGINS.AGENT,
      isAlreadyCommitted: () => seenStore.has(payload.messageId, now),
      onDurableReceipt: () => {
        seenStore.markSeen(payload.messageId, payload.expiresAt, now);
        durableReceiptRecorded = true;
      },
      onBeforeProcessWrite: () => {
        seenStore.markSeen(payload.messageId, payload.expiresAt, now);
        durableReceiptRecorded = true;
      },
      onProcessPreWriteRollback: () => {
        try {
          seenStore.unmarkSeen(payload.messageId);
        } catch {
          // Best-effort rollback on pre-write failure.
        }
        durableReceiptRecorded = false;
      },
    });
    if (dispatchOutcome === 'capacity_exhausted') {
      logger.warn(
        { messageId: payload.messageId, toSession: payload.toSession },
        'Cross-server collab transport queue full; preserving existing queued entries and leaving server row pending',
      );
      return { outcome: 'capacity_exhausted', ackSucceeded: false, needsRetry: true };
    }
    if (
      (dispatchOutcome === 'aborted' || dispatchOutcome === 'rejected' || dispatchOutcome === false)
      && !durableReceiptRecorded
    ) {
      logger.warn({ messageId: payload.messageId, toSession: payload.toSession, dispatchOutcome }, 'Cross-server collab local dispatch did not commit; keeping pending for retry');
      return { outcome: 'target_not_found', ackSucceeded: false, needsRetry: true };
    }
    if (!durableReceiptRecorded) {
      seenStore.markSeen(payload.messageId, payload.expiresAt, now);
    }
    const ackSucceeded = await emitAck(payload.messageId, deps);
    return { outcome: 'delivered', ackSucceeded, needsRetry: !ackSucceeded };
  } catch (err) {
    if (durableReceiptRecorded) {
      logger.warn(
        { err, messageId: payload.messageId, toSession: payload.toSession },
        'Cross-server collab dispatch threw after durable local receipt; ACKing without replay',
      );
      const ackSucceeded = await emitAck(payload.messageId, deps);
      return { outcome: 'delivered', ackSucceeded, needsRetry: !ackSucceeded };
    }
    logger.warn({ err, messageId: payload.messageId, toSession: payload.toSession }, 'Cross-server collab local dispatch failed');
    throw err;
  } finally {
    inFlightMessageIds.delete(payload.messageId);
  }
}

export async function deliverInboundCollabPayload(
  payload: CollabDeliverPayload,
  deps: CollabInboundDeps = {},
): Promise<CollabDeliveryOutcome> {
  const result = await deliverInboundCollabPayloadDetailed(payload, deps);
  return result.outcome;
}

function defaultDepsForLink(serverLink: ServerLink | null, clientDeps?: CollabClientDeps): CollabInboundDeps {
  return {
    sendWsAck: serverLink
      ? (messageId: string) => serverLink.trySend({ type: COLLAB_WS_MSG.ACK, messageId })
      : undefined,
    sendHttpAck: (messageId) => collabAckMessageHttp(messageId, clientDeps),
  };
}

export async function handleCollabDeliverFrame(
  msg: unknown,
  serverLink: ServerLink | null,
  deps?: CollabInboundDeps,
): Promise<boolean> {
  if (!msg || typeof msg !== 'object') return false;
  const frame = msg as { type?: unknown; message?: unknown };
  if (frame.type !== COLLAB_WS_MSG.DELIVER) return false;
  if (!isValidCollabDeliverPayload(frame.message)) return true;
  const mergedDeps: CollabInboundDeps = {
    ...defaultDepsForLink(serverLink),
    ...deps,
  };
  let needsRetry = false;
  try {
    const detailed = await deliverInboundCollabPayloadDetailed(frame.message, mergedDeps);
    needsRetry = detailed.needsRetry;
  } catch (err) {
    logger.warn({ err, messageId: frame.message.messageId }, 'Live WS collab frame delivery failed; scheduling bounded pending retry');
    needsRetry = true;
  }
  if (needsRetry) {
    const retryDelays = mergedDeps.retryDelaysMs ?? DEFAULT_PENDING_DRAIN_RETRY_DELAYS_MS;
    if (pendingRetryAttempt < retryDelays.length) {
      const delayMs = retryDelays[pendingRetryAttempt]!;
      pendingRetryAttempt += 1;
      schedulePendingCollabResume(serverLink, deps, undefined, delayMs, null);
    }
  }
  return true;
}

let activeReconnectDrain: Promise<number> | null = null;
let rerunReconnectDrainRequested = false;
let pendingResumeCursor: CollabPendingCursor | null = null;
let pendingResumeTimer: ReturnType<typeof setTimeout> | null = null;
let pendingRetryAttempt = 0;
let drainEpoch = 0;

export function cancelPendingCollabDrainRetry(): void {
  drainEpoch += 1;
  if (pendingResumeTimer) {
    clearTimeout(pendingResumeTimer);
    pendingResumeTimer = null;
  }
  pendingResumeCursor = null;
  pendingRetryAttempt = 0;
}

export function resetCollabInboundStateForTests(): void {
  cancelPendingCollabDrainRetry();
  rerunReconnectDrainRequested = false;
  inFlightMessageIds.clear();
  if (defaultSeenStore && typeof (defaultSeenStore as { close?: unknown }).close === 'function') {
    (defaultSeenStore as SqliteCollabSeenStore).close();
  }
  defaultSeenStore = null;
}

function schedulePendingCollabResume(
  serverLink: ServerLink | null,
  deps: CollabInboundDeps | undefined,
  clientDeps: CollabClientDeps | undefined,
  delayMs: number,
  cursor: CollabPendingCursor | null,
): void {
  if (pendingResumeTimer) {
    clearTimeout(pendingResumeTimer);
    pendingResumeTimer = null;
  }
  pendingResumeCursor = cursor;
  const scheduledEpoch = drainEpoch;
  const timer = setTimeout(() => {
    pendingResumeTimer = null;
    if (scheduledEpoch !== drainEpoch) return;
    void runCollabDrainInternal(serverLink, deps, clientDeps, pendingResumeCursor);
  }, Math.max(1, delayMs));
  if (typeof timer.unref === 'function') timer.unref();
  pendingResumeTimer = timer;
}

interface PaginatedDrainResult {
  count: number;
  nextCursor: CollabPendingCursor | null;
  sawMoreBeyondBudget: boolean;
  sawFetchError: boolean;
  sawCapacityExhausted: boolean;
  sawRecoverableFailure: boolean;
}

async function runPaginatedReconnectDrain(
  effectiveDeps: CollabInboundDeps,
  clientDeps: CollabClientDeps | undefined,
  initialCursor: CollabPendingCursor | null,
): Promise<PaginatedDrainResult> {
  let count = 0;
  let cursor: CollabPendingCursor | null = initialCursor;
  let sawMoreBeyondBudget = false;
  let sawFetchError = false;
  let sawCapacityExhausted = false;
  let sawRecoverableFailure = false;
  const maxPages = Math.max(1, effectiveDeps.maxPagesPerDrain ?? DEFAULT_MAX_PAGES_PER_DRAIN);
  for (let pageIndex = 0; pageIndex < maxPages; pageIndex += 1) {
    let page: CollabPendingPage;
    try {
      if (effectiveDeps.fetchPending && !effectiveDeps.fetchPendingPage) {
        const items = await effectiveDeps.fetchPending();
        page = { messages: items, hasMore: false, nextCursor: null };
      } else {
        const fetchPage = effectiveDeps.fetchPendingPage
          ?? ((nextCursor: CollabPendingCursor | null) => collabFetchPendingMessages({
            limit: COLLAB_LIMITS.DEFAULT_PENDING_LIMIT,
            cursor: nextCursor,
          }, clientDeps));
        page = await fetchPage(cursor);
      }
    } catch (err) {
      logger.debug({ err, cursor }, 'Pending collab drain page fetch failed; preserving cursor for retry');
      sawFetchError = true;
      break;
    }
    for (const item of page.messages) {
      if (!isValidCollabDeliverPayload(item)) continue;
      try {
        const detailed = await deliverInboundCollabPayloadDetailed(item, effectiveDeps);
        if (detailed.outcome === 'delivered') count += 1;
        else if (detailed.outcome === 'capacity_exhausted') sawCapacityExhausted = true;
        if (detailed.needsRetry && detailed.outcome !== 'capacity_exhausted') {
          sawRecoverableFailure = true;
        }
      } catch {
        sawRecoverableFailure = true;
        // Keep processing remaining pending messages independently.
      }
    }
    if (!page.hasMore || !page.nextCursor) {
      cursor = null;
      break;
    }
    cursor = page.nextCursor;
    if (pageIndex === maxPages - 1) {
      sawMoreBeyondBudget = true;
    }
  }
  return {
    count,
    nextCursor: cursor,
    sawMoreBeyondBudget,
    sawFetchError,
    sawCapacityExhausted,
    sawRecoverableFailure,
  };
}

async function runCollabDrainInternal(
  serverLink: ServerLink | null,
  deps: CollabInboundDeps | undefined,
  clientDeps: CollabClientDeps | undefined,
  initialCursor: CollabPendingCursor | null,
): Promise<number> {
  const effectiveDeps: CollabInboundDeps = {
    ...defaultDepsForLink(serverLink, clientDeps),
    ...deps,
  };
  if (activeReconnectDrain) {
    rerunReconnectDrainRequested = true;
    return activeReconnectDrain;
  }
  if (pendingResumeTimer) {
    clearTimeout(pendingResumeTimer);
    pendingResumeTimer = null;
  }
  const runEpoch = drainEpoch;
  const runner = (async () => {
    let total = 0;
    let nextCursor = initialCursor;
    let latestResult: PaginatedDrainResult = {
      count: 0,
      nextCursor: null,
      sawMoreBeyondBudget: false,
      sawFetchError: false,
      sawCapacityExhausted: false,
      sawRecoverableFailure: false,
    };
    do {
      rerunReconnectDrainRequested = false;
      latestResult = await runPaginatedReconnectDrain(effectiveDeps, clientDeps, nextCursor);
      total += latestResult.count;
      // An explicit rerun request (such as queue space freeing) restarts from the
      // beginning so capacity-blocked items earlier in the queue are retried.
      nextCursor = null;
    } while (rerunReconnectDrainRequested);
    if (runEpoch === drainEpoch) {
      if (latestResult.sawFetchError) {
        const retryDelays = effectiveDeps.retryDelaysMs ?? DEFAULT_PENDING_DRAIN_RETRY_DELAYS_MS;
        if (pendingRetryAttempt < retryDelays.length) {
          const delayMs = retryDelays[pendingRetryAttempt]!;
          pendingRetryAttempt += 1;
          schedulePendingCollabResume(serverLink, deps, clientDeps, delayMs, latestResult.nextCursor);
        } else {
          pendingResumeCursor = latestResult.nextCursor;
        }
      } else if (latestResult.sawMoreBeyondBudget && latestResult.nextCursor) {
        pendingRetryAttempt = 0;
        const continuationDelayMs = effectiveDeps.continuationDelayMs ?? DEFAULT_PENDING_DRAIN_CONTINUATION_DELAY_MS;
        schedulePendingCollabResume(serverLink, deps, clientDeps, continuationDelayMs, latestResult.nextCursor);
      } else if (latestResult.sawRecoverableFailure) {
        const retryDelays = effectiveDeps.retryDelaysMs ?? DEFAULT_PENDING_DRAIN_RETRY_DELAYS_MS;
        if (pendingRetryAttempt < retryDelays.length) {
          const delayMs = retryDelays[pendingRetryAttempt]!;
          pendingRetryAttempt += 1;
          schedulePendingCollabResume(serverLink, deps, clientDeps, delayMs, null);
        } else {
          pendingResumeCursor = null;
        }
      } else if (latestResult.sawCapacityExhausted) {
        const retryDelays = effectiveDeps.retryDelaysMs ?? DEFAULT_PENDING_DRAIN_RETRY_DELAYS_MS;
        pendingRetryAttempt = 0;
        schedulePendingCollabResume(serverLink, deps, clientDeps, retryDelays[0] ?? 1_000, null);
      } else {
        pendingResumeCursor = null;
        pendingRetryAttempt = 0;
      }
    }
    return total;
  })();
  activeReconnectDrain = runner;
  try {
    return await runner;
  } finally {
    if (activeReconnectDrain === runner) activeReconnectDrain = null;
  }
}

export async function drainPendingCollabOnReconnect(
  serverLink: ServerLink | null,
  deps?: CollabInboundDeps,
  clientDeps?: CollabClientDeps,
): Promise<number> {
  pendingRetryAttempt = 0;
  return runCollabDrainInternal(serverLink, deps, clientDeps, null);
}
