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

async function emitAck(messageId: string, deps: CollabInboundDeps): Promise<void> {
  let wsAcked = false;
  if (deps.sendWsAck) {
    try {
      wsAcked = deps.sendWsAck(messageId) !== false;
    } catch {
      wsAcked = false;
    }
  }
  if (!wsAcked && deps.sendHttpAck) {
    await deps.sendHttpAck(messageId).catch((err) => {
      logger.warn({ err, messageId }, 'Cross-server collab HTTP ACK failed');
    });
  }
}

export async function deliverInboundCollabPayload(
  payload: CollabDeliverPayload,
  deps: CollabInboundDeps = {},
): Promise<'delivered' | 'deduplicated' | 'expired' | 'target_not_found' | 'in_flight'> {
  const now = (deps.now ?? Date.now)();
  if (payload.expiresAt <= now) {
    await emitAck(payload.messageId, deps);
    return 'expired';
  }
  if (inFlightMessageIds.has(payload.messageId)) {
    return 'in_flight';
  }
  const seenStore = deps.seenStore ?? getDefaultSeenStore();
  if (seenStore.has(payload.messageId, now)) {
    await emitAck(payload.messageId, deps);
    return 'deduplicated';
  }

  const getSessionFn = deps.getSession ?? defaultGetSession;
  const target = getSessionFn(payload.toSession);
  if (!target || !isEligibleCollabTargetSession({
    name: target.name,
    role: target.role,
    label: target.label,
  })) {
    logger.warn({ messageId: payload.messageId, toSession: payload.toSession }, 'Cross-server collab target session missing or ineligible');
    return 'target_not_found';
  }

  inFlightMessageIds.add(payload.messageId);
  try {
    const dispatchFn = deps.dispatchMessage ?? dispatchSessionMessage;
    const text = buildCollabInboundMessageText(payload);
    const localMessageId = deterministicSendMessageId(`collab:${payload.messageId}`);
    const dispatchOutcome = await dispatchFn(target, text, {
      dispatchId: createSendDispatchId(),
      messageId: localMessageId,
      durableQueue: true,
      messageOrigin: CHAT_MESSAGE_ORIGINS.AGENT,
    });
    if (dispatchOutcome === 'aborted' || dispatchOutcome === 'rejected' || dispatchOutcome === false) {
      logger.warn({ messageId: payload.messageId, toSession: payload.toSession, dispatchOutcome }, 'Cross-server collab local dispatch did not commit; keeping pending for retry');
      return 'target_not_found';
    }
    seenStore.markSeen(payload.messageId, payload.expiresAt, now);
    await emitAck(payload.messageId, deps);
    return 'delivered';
  } catch (err) {
    logger.warn({ err, messageId: payload.messageId, toSession: payload.toSession }, 'Cross-server collab local dispatch failed');
    throw err;
  } finally {
    inFlightMessageIds.delete(payload.messageId);
  }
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
  await deliverInboundCollabPayload(frame.message, {
    ...defaultDepsForLink(serverLink),
    ...deps,
  }).catch(() => {});
  return true;
}

let activeReconnectDrain: Promise<number> | null = null;
let rerunReconnectDrainRequested = false;

async function runPaginatedReconnectDrain(
  effectiveDeps: CollabInboundDeps,
  clientDeps?: CollabClientDeps,
): Promise<number> {
  let count = 0;
  let cursor: CollabPendingCursor | null = null;
  const maxPages = 100;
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
      logger.debug({ err }, 'Pending collab drain skipped/failed');
      break;
    }
    for (const item of page.messages) {
      if (!isValidCollabDeliverPayload(item)) continue;
      try {
        const outcome = await deliverInboundCollabPayload(item, effectiveDeps);
        if (outcome === 'delivered') count += 1;
      } catch {
        // Keep processing remaining pending messages independently.
      }
    }
    if (!page.hasMore || !page.nextCursor) break;
    cursor = page.nextCursor;
  }
  return count;
}

export async function drainPendingCollabOnReconnect(
  serverLink: ServerLink | null,
  deps?: CollabInboundDeps,
  clientDeps?: CollabClientDeps,
): Promise<number> {
  const effectiveDeps: CollabInboundDeps = {
    ...defaultDepsForLink(serverLink, clientDeps),
    ...deps,
  };
  if (activeReconnectDrain) {
    rerunReconnectDrainRequested = true;
    return activeReconnectDrain;
  }
  const runner = (async () => {
    let total = 0;
    do {
      rerunReconnectDrainRequested = false;
      total += await runPaginatedReconnectDrain(effectiveDeps, clientDeps);
    } while (rerunReconnectDrainRequested);
    return total;
  })();
  activeReconnectDrain = runner;
  try {
    return await runner;
  } finally {
    if (activeReconnectDrain === runner) activeReconnectDrain = null;
  }
}
