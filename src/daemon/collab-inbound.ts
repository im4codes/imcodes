import { createRequire } from 'node:module';
import { mkdirSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { CHAT_MESSAGE_ORIGINS } from '../../shared/chat-message-origin.js';
import {
  COLLAB_ERRORS,
  COLLAB_LIMITS,
  COLLAB_WS_MSG,
  boundCollabHistoryEntries,
  buildCollabInboundMessageText,
  isEligibleCollabTargetSession,
  isValidCollabHistoryKind,
  type CollabDeliverPayload,
  type CollabHistoryResponseFrame,
  type CollabPendingCursor,
} from '../../shared/cross-server-collab.js';
import type { ContextNamespace } from '../../shared/context-types.js';
import { scrubSensitiveQueryParams } from '../../shared/logging/redact.js';
import { redactSensitiveText } from '../../shared/redact-secrets.js';
import { createSendDispatchId, deterministicSendMessageId } from '../../shared/send-message-id.js';
import { SHARED_MACHINE_AUTHORITY_FIELD } from '../../shared/shared-machine-authority.js';
import type { SharedActorEnvelope } from '../../shared/tab-sharing.js';
import { getContextStoreClient } from '../store/context-store-worker-client.js';
import { getSession as defaultGetSession, listSessions as defaultListSessions, type SessionRecord } from '../store/session-store.js';
import { LEGACY_DAEMON_LOCAL_USER_ID } from '../../shared/memory-namespace.js';
import {
  clearAllReservedRootTreeTurns,
  isRootTreeTurnBusy,
  onRootTreeIdle,
  releaseRootTreeTurn,
  reserveRootTreeTurn,
  resolveDaemonRootSessionName,
} from './shared-machine-authority-context.js';
import {
  hasPendingCollabQueueDelivery,
  setCollabResendLifecycleHooks,
} from './transport-resend-queue.js';
import {
  readSessionSummaries as defaultReadSessionSummaries,
  readSessionTextMessages as defaultReadSessionTextMessages,
  readSessionToolEvents as defaultReadSessionToolEvents,
  resolveHistorySession,
} from './session-history.js';
import logger from '../util/logger.js';
import { suppressSqliteExperimentalWarning } from '../util/suppress-sqlite-warning.js';
import { assertNotRealImcodesPathInTests, isUnderTestRunner } from '../util/test-home-guard.js';
import { resolveImcodesHome } from '../util/windows-daemon-lock.js';
import {
  CollabClientError,
  collabAckMessageHttp,
  collabFetchPendingMessages,
  collabRedeemInboundMessage,
  type CollabClientDeps,
  type CollabPendingPage,
  type CollabRedeemResult,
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

const inFlightMessageTokens = new Map<string, symbol>();

const DEFAULT_PENDING_DRAIN_RETRY_DELAYS_MS = [1_000, 3_000, 10_000, 30_000] as const;
const DEFAULT_PENDING_DRAIN_CONTINUATION_DELAY_MS = 50;
const DEFAULT_MAX_PAGES_PER_DRAIN = 100;

const rootSessionLanes = new Map<string, Promise<void>>();
const backgroundInboundPromises = new Set<Promise<unknown>>();
const activeIdleWaitAborters = new Set<() => void>();
let inboundLaneEpoch = 0;
let nextInboundAttemptSeq = 0;

type DeferredCollabState = 'waiting' | 'admitted' | 'cancelled' | 'scrubbed';

interface DeferredCollabAdmissionEntry {
  epoch: number;
  state: DeferredCollabState;
  enqueuedInResend: boolean;
  seenStore: CollabSeenStore;
  markSeenAndAck: () => Promise<boolean>;
  onCancelled: (reason: string) => void;
  onScrubbed: () => void;
  releaseReservation: () => void;
  ackPromise: Promise<boolean> | null;
}

const deferredCollabAdmissions = new Map<string, DeferredCollabAdmissionEntry>();

interface ActiveCollabLinkContext {
  serverLink: ServerLink | null;
  deps?: CollabInboundDeps;
  clientDeps?: CollabClientDeps;
  epoch: number;
}

let lastActiveLinkContext: ActiveCollabLinkContext | null = null;

function scheduleCollabRetryAfterBackgroundResult(
  expectedEpoch: number,
  retryDelaysOverride?: readonly number[],
): void {
  if (expectedEpoch !== drainEpoch) return;
  const ctx = lastActiveLinkContext;
  if (!ctx || ctx.epoch !== expectedEpoch) return;
  const retryDelays = retryDelaysOverride ?? ctx.deps?.retryDelaysMs ?? DEFAULT_PENDING_DRAIN_RETRY_DELAYS_MS;
  if (pendingRetryAttempt >= retryDelays.length) return;
  const delayMs = retryDelays[pendingRetryAttempt]!;
  pendingRetryAttempt += 1;
  schedulePendingCollabResume(ctx.serverLink, ctx.deps, ctx.clientDeps, delayMs, null);
}

function registerCollabResendHooks(): void {
  setCollabResendLifecycleHooks({
    onEnqueued: (collabMessageId) => {
      const entry = deferredCollabAdmissions.get(collabMessageId);
      if (!entry || entry.state !== 'waiting' || entry.epoch !== inboundLaneEpoch) return;
      entry.enqueuedInResend = true;
    },
    onAdmitted: (collabMessageId) => {
      const entry = deferredCollabAdmissions.get(collabMessageId);
      if (!entry || entry.state !== 'waiting') return;
      entry.state = 'admitted';
      entry.releaseReservation();
      if (entry.epoch !== inboundLaneEpoch) {
        if (deferredCollabAdmissions.get(collabMessageId) === entry) {
          deferredCollabAdmissions.delete(collabMessageId);
        }
        return;
      }
      if (!entry.ackPromise) {
        entry.ackPromise = entry.markSeenAndAck().finally(() => {
          if (deferredCollabAdmissions.get(collabMessageId) === entry) {
            deferredCollabAdmissions.delete(collabMessageId);
          }
        });
        backgroundInboundPromises.add(entry.ackPromise);
        void entry.ackPromise.finally(() => {
          backgroundInboundPromises.delete(entry.ackPromise!);
        });
      }
    },
    onCancelled: (collabMessageId, _sessionName, reason) => {
      const entry = deferredCollabAdmissions.get(collabMessageId);
      if (entry) {
        if (entry.state !== 'waiting') return;
        entry.state = 'cancelled';
        deferredCollabAdmissions.delete(collabMessageId);
        entry.releaseReservation();
        entry.onCancelled(reason);
        return;
      }
      try {
        getDefaultSeenStore().unmarkSeen(collabMessageId);
      } catch {
        // best-effort
      }
    },
    onScrubbed: (collabMessageId) => {
      const entry = deferredCollabAdmissions.get(collabMessageId);
      if (entry) {
        if (entry.state !== 'waiting') return;
        entry.state = 'scrubbed';
        deferredCollabAdmissions.delete(collabMessageId);
        entry.releaseReservation();
        entry.onScrubbed();
        return;
      }
      try {
        getDefaultSeenStore().unmarkSeen(collabMessageId);
      } catch {
        // best-effort
      }
    },
  });
}
registerCollabResendHooks();

export interface CollabInboundDeps {
  getSession?: (name: string) => SessionRecord | undefined;
  dispatchMessage?: (
    target: SessionRecord,
    message: string,
    options: SessionDispatchMessageOptions,
  ) => Promise<unknown>;
  sendWsAck?: (messageId: string) => boolean;
  sendHttpAck?: (messageId: string) => Promise<void>;
  redeemInboundAuthority?: (messageId: string) => Promise<CollabRedeemResult>;
  isRootTurnBusy?: (rootSessionName: string) => boolean;
  waitForRootTurnIdle?: (rootSessionName: string, expiresAt: number, epoch: number) => Promise<void>;
  fetchPending?: () => Promise<CollabDeliverPayload[]>;
  fetchPendingPage?: (cursor: CollabPendingCursor | null) => Promise<CollabPendingPage>;
  seenStore?: CollabSeenStore;
  now?: () => number;
  maxPagesPerDrain?: number;
  continuationDelayMs?: number;
  retryDelaysMs?: readonly number[];
}

function isValidParticipantSharedActor(raw: unknown): raw is SharedActorEnvelope {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return false;
  const actor = raw as Partial<SharedActorEnvelope>;
  return (
    typeof actor.actorUserId === 'string'
    && actor.actorUserId.trim().length > 0
    && actor.effectiveActorRole === 'participant'
  );
}

export function isValidCollabDeliverPayload(raw: unknown): raw is CollabDeliverPayload {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return false;
  const candidate = raw as Partial<CollabDeliverPayload>;
  if (!(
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
  )) {
    return false;
  }

  if (candidate.requiresParticipantTurn !== undefined && typeof candidate.requiresParticipantTurn !== 'boolean') {
    return false;
  }
  const hasActor = candidate.sharedActor !== undefined;
  const hasAuthority = candidate[SHARED_MACHINE_AUTHORITY_FIELD] !== undefined;
  if (hasActor && !isValidParticipantSharedActor(candidate.sharedActor)) {
    return false;
  }
  if (
    hasAuthority
    && (typeof candidate[SHARED_MACHINE_AUTHORITY_FIELD] !== 'string' || candidate[SHARED_MACHINE_AUTHORITY_FIELD]!.trim().length === 0)
  ) {
    return false;
  }
  if (candidate.requiresParticipantTurn === true) {
    // Two-phase cross-account payload MUST carry participant sharedActor (authority optional until redeem).
    return hasActor;
  }
  // Legacy / pre-stamped frames must either omit BOTH or carry BOTH valid participant sharedActor + authority.
  return hasActor === hasAuthority;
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

async function waitForDefaultRootTurnIdle(
  rootSessionName: string,
  expiresAt: number,
  expectedEpoch: number,
  nowFn: () => number,
  isBusyFn: (root: string) => boolean = isRootTreeTurnBusy,
): Promise<void> {
  while (isBusyFn(rootSessionName)) {
    if (inboundLaneEpoch !== expectedEpoch) return;
    const remainingMs = expiresAt - nowFn();
    if (remainingMs <= 0) return;
    await new Promise<void>((resolve) => {
      let settled = false;
      let unsub: (() => void) | undefined;
      let timer: ReturnType<typeof setTimeout> | undefined;
      const done = () => {
        if (settled) return;
        settled = true;
        activeIdleWaitAborters.delete(done);
        unsub?.();
        if (timer) clearTimeout(timer);
        resolve();
      };
      activeIdleWaitAborters.add(done);
      unsub = onRootTreeIdle(rootSessionName, done);
      timer = setTimeout(done, Math.min(remainingMs, 5_000));
      timer.unref?.();
    });
  }
}

function enqueueRootSessionLane<T>(
  rootSessionName: string,
  task: () => Promise<T>,
): Promise<T> {
  const prev = rootSessionLanes.get(rootSessionName) ?? Promise.resolve();
  const next = prev.catch(() => {}).then(task);
  const tail = next.then(() => undefined, () => undefined);
  rootSessionLanes.set(rootSessionName, tail);
  void tail.finally(() => {
    if (rootSessionLanes.get(rootSessionName) === tail) {
      rootSessionLanes.delete(rootSessionName);
    }
  });
  return next;
}

function isPermanentRedeemDenial(err: unknown): { permanent: boolean; ackExpiredOrMissing: boolean } {
  if (!(err instanceof CollabClientError)) return { permanent: false, ackExpiredOrMissing: false };
  if (err.httpStatus === 404 || err.httpStatus === 410 || err.code === COLLAB_ERRORS.MESSAGE_NOT_FOUND) {
    return { permanent: true, ackExpiredOrMissing: true };
  }
  if (
    err.httpStatus === 403
    || err.code === COLLAB_ERRORS.PARTICIPANT_FORBIDDEN
    || err.code === COLLAB_ERRORS.SOURCE_SHARED_BLOCKED
    || err.code === COLLAB_ERRORS.CONTROLLED_BLOCKED
  ) {
    return { permanent: true, ackExpiredOrMissing: false };
  }
  return { permanent: false, ackExpiredOrMissing: false };
}

async function deliverInboundCollabPayloadDetailed(
  payload: CollabDeliverPayload,
  deps: CollabInboundDeps = {},
  options?: { deferBusyRoot?: boolean },
): Promise<DetailedDeliveryResult> {
  const nowFn = deps.now ?? Date.now;
  const now = nowFn();
  if (payload.expiresAt <= now) {
    const ackSucceeded = await emitAck(payload.messageId, deps);
    return { outcome: 'expired', ackSucceeded, needsRetry: !ackSucceeded };
  }
  if (inFlightMessageTokens.has(payload.messageId)) {
    return { outcome: 'in_flight', ackSucceeded: true, needsRetry: false };
  }
  const seenStore = deps.seenStore ?? getDefaultSeenStore();
  if (seenStore.has(payload.messageId, now) || hasPendingCollabQueueDelivery(payload.messageId)) {
    if (seenStore.has(payload.messageId, now)) {
      const ackSucceeded = await emitAck(payload.messageId, deps);
      return { outcome: 'deduplicated', ackSucceeded, needsRetry: !ackSucceeded };
    }
    return { outcome: 'in_flight', ackSucceeded: true, needsRetry: false };
  }

  const getSessionFn = deps.getSession ?? defaultGetSession;
  const initialTarget = getSessionFn(payload.toSession);
  if (!initialTarget || !isEligibleCollabTargetSession({
    name: initialTarget.name,
    role: initialTarget.role,
    label: initialTarget.label,
  })) {
    logger.warn({ messageId: payload.messageId, toSession: payload.toSession }, 'Cross-server collab target session missing or ineligible');
    return { outcome: 'target_not_found', ackSucceeded: false, needsRetry: true };
  }

  const rootKey = resolveDaemonRootSessionName(initialTarget.name);
  const isBusyFn = deps.isRootTurnBusy ?? isRootTreeTurnBusy;
  const needsSerialTurnGate = payload.requiresParticipantTurn === true
    || Boolean(payload.sharedActor)
    || typeof payload[SHARED_MACHINE_AUTHORITY_FIELD] === 'string';
  const isBusyNow = needsSerialTurnGate && (rootSessionLanes.has(rootKey) || isBusyFn(rootKey));
  const laneEpoch = inboundLaneEpoch;
  const drainEpochAtStart = drainEpoch;
  const attemptSeq = ++nextInboundAttemptSeq;
  const reservationId = `${payload.messageId}:${attemptSeq}`;
  const inFlightToken = Symbol(reservationId);
  const isStaleAttempt = (): boolean => (
    inboundLaneEpoch !== laneEpoch
    || inFlightMessageTokens.get(payload.messageId) !== inFlightToken
  );

  inFlightMessageTokens.set(payload.messageId, inFlightToken);

  const runOnLane = (): Promise<DetailedDeliveryResult> => enqueueRootSessionLane(rootKey, async () => {
    let durableReceiptRecorded = false;
    let reservationActive = false;
    const releaseRootReservation = () => {
      if (reservationActive) {
        releaseRootTreeTurn(rootKey, reservationId);
        reservationActive = false;
      }
    };
    let keepReservationForDeferredDelivery = false;
    let currentDeferredEntry: DeferredCollabAdmissionEntry | null = null;
    try {
      if (isStaleAttempt()) {
        return { outcome: 'in_flight', ackSucceeded: false, needsRetry: true };
      }
      if (needsSerialTurnGate) {
        if (deps.waitForRootTurnIdle) {
          await deps.waitForRootTurnIdle(rootKey, payload.expiresAt, laneEpoch);
        } else {
          await waitForDefaultRootTurnIdle(rootKey, payload.expiresAt, laneEpoch, nowFn, isBusyFn);
        }
        if (isStaleAttempt()) {
          return { outcome: 'in_flight', ackSucceeded: false, needsRetry: true };
        }
        if (payload.expiresAt > nowFn()) {
          reserveRootTreeTurn(rootKey, reservationId);
          reservationActive = true;
        }
      }

      const activeNow = nowFn();
      if (payload.expiresAt <= activeNow) {
        const ackSucceeded = await emitAck(payload.messageId, deps);
        return { outcome: 'expired', ackSucceeded, needsRetry: !ackSucceeded };
      }
      if (seenStore.has(payload.messageId, activeNow)) {
        const ackSucceeded = await emitAck(payload.messageId, deps);
        return { outcome: 'deduplicated', ackSucceeded, needsRetry: !ackSucceeded };
      }

      const target = getSessionFn(payload.toSession);
      if (!target || !isEligibleCollabTargetSession({
        name: target.name,
        role: target.role,
        label: target.label,
      })) {
        logger.warn({ messageId: payload.messageId, toSession: payload.toSession }, 'Cross-server collab target session missing or ineligible');
        return { outcome: 'target_not_found', ackSucceeded: false, needsRetry: true };
      }

      let effectiveSharedActor = payload.sharedActor;
      let effectiveAuthority = typeof payload[SHARED_MACHINE_AUTHORITY_FIELD] === 'string'
        && payload[SHARED_MACHINE_AUTHORITY_FIELD]!.trim().length > 0
        ? payload[SHARED_MACHINE_AUTHORITY_FIELD]!.trim()
        : undefined;

      if (payload.requiresParticipantTurn === true && !effectiveAuthority) {
        const redeemFn = deps.redeemInboundAuthority
          ?? ((id: string) => collabRedeemInboundMessage(id));
        try {
          const redeemed = await redeemFn(payload.messageId);
          if (isStaleAttempt()) {
            return { outcome: 'in_flight', ackSucceeded: false, needsRetry: true };
          }
          if (redeemed.requiresParticipantTurn !== false) {
            const redeemedToken = typeof redeemed[SHARED_MACHINE_AUTHORITY_FIELD] === 'string'
              ? redeemed[SHARED_MACHINE_AUTHORITY_FIELD]!.trim()
              : '';
            const redeemedActor = redeemed.sharedActor ?? effectiveSharedActor;
            if (!isValidParticipantSharedActor(redeemedActor) || !redeemedToken) {
              logger.warn({ messageId: payload.messageId }, 'Redeemed collab inbound turn lacked valid participant identity or authority');
              return { outcome: 'target_not_found', ackSucceeded: false, needsRetry: false };
            }
            effectiveSharedActor = redeemedActor;
            effectiveAuthority = redeemedToken;
          } else {
            effectiveSharedActor = undefined;
            effectiveAuthority = undefined;
          }
        } catch (err) {
          if (isStaleAttempt()) {
            return { outcome: 'in_flight', ackSucceeded: false, needsRetry: true };
          }
          const denial = isPermanentRedeemDenial(err);
          if (denial.permanent) {
            logger.warn({ err, messageId: payload.messageId }, 'Cross-server collab inbound authority redemption denied; dropping turn dispatch');
            const ackSucceeded = denial.ackExpiredOrMissing ? await emitAck(payload.messageId, deps) : false;
            return { outcome: 'target_not_found', ackSucceeded, needsRetry: false };
          }
          logger.warn({ err, messageId: payload.messageId }, 'Transient error redeeming cross-server collab turn authority; keeping pending');
          return { outcome: 'target_not_found', ackSucceeded: false, needsRetry: true };
        }
      }

      if (isStaleAttempt()) {
        return { outcome: 'in_flight', ackSucceeded: false, needsRetry: true };
      }

      const dispatchFn = deps.dispatchMessage ?? dispatchSessionMessage;
      const text = buildCollabInboundMessageText(payload);
      const localMessageId = deterministicSendMessageId(`collab:${payload.messageId}`);
      const markSeenAndAck = async (): Promise<boolean> => {
        try {
          seenStore.markSeen(payload.messageId, payload.expiresAt, nowFn());
        } catch {
          // best-effort
        }
        const ackSucceeded = await emitAck(payload.messageId, deps);
        if (!ackSucceeded) {
          scheduleCollabRetryAfterBackgroundResult(drainEpochAtStart, deps.retryDelaysMs);
        }
        return ackSucceeded;
      };
      const deferredEntry: DeferredCollabAdmissionEntry = {
        epoch: laneEpoch,
        state: 'waiting',
        enqueuedInResend: false,
        seenStore,
        markSeenAndAck,
        onCancelled: () => {
          try {
            seenStore.unmarkSeen(payload.messageId);
          } catch {
            // best-effort
          }
          scheduleCollabRetryAfterBackgroundResult(drainEpochAtStart, deps.retryDelaysMs);
        },
        onScrubbed: () => {
          try {
            seenStore.unmarkSeen(payload.messageId);
          } catch {
            // best-effort
          }
        },
        releaseReservation: releaseRootReservation,
        ackPromise: null,
      };
      currentDeferredEntry = deferredEntry;
      if (needsSerialTurnGate) {
        deferredCollabAdmissions.set(payload.messageId, deferredEntry);
      }
      const dispatchOutcome = await dispatchFn(target, text, {
        dispatchId: createSendDispatchId(),
        messageId: localMessageId,
        ...(needsSerialTurnGate ? { collabMessageId: payload.messageId } : {}),
        durableQueue: true,
        preserveExistingOnFull: true,
        messageOrigin: CHAT_MESSAGE_ORIGINS.AGENT,
        ...(effectiveSharedActor ? { sharedActor: effectiveSharedActor } : {}),
        ...(effectiveAuthority ? { [SHARED_MACHINE_AUTHORITY_FIELD]: effectiveAuthority } : {}),
        isAlreadyCommitted: () => seenStore.has(payload.messageId, activeNow),
        onDurableReceipt: () => {
          if (!needsSerialTurnGate) {
            seenStore.markSeen(payload.messageId, payload.expiresAt, activeNow);
          }
          durableReceiptRecorded = true;
        },
        onBeforeProcessWrite: () => {
          seenStore.markSeen(payload.messageId, payload.expiresAt, activeNow);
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
        if (deferredCollabAdmissions.get(payload.messageId) === deferredEntry) {
          deferredCollabAdmissions.delete(payload.messageId);
        }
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
        if (deferredCollabAdmissions.get(payload.messageId) === deferredEntry) {
          deferredCollabAdmissions.delete(payload.messageId);
        }
        logger.warn({ messageId: payload.messageId, toSession: payload.toSession, dispatchOutcome }, 'Cross-server collab local dispatch did not commit; keeping pending for retry');
        return { outcome: 'target_not_found', ackSucceeded: false, needsRetry: true };
      }
      if (needsSerialTurnGate && deferredEntry.enqueuedInResend) {
        if (deferredEntry.state === 'admitted') {
          if (isStaleAttempt() || !deferredEntry.ackPromise) {
            return { outcome: 'in_flight', ackSucceeded: false, needsRetry: true };
          }
          const ackSucceeded = await deferredEntry.ackPromise;
          return { outcome: 'delivered', ackSucceeded, needsRetry: !ackSucceeded };
        }
        if (deferredEntry.state === 'cancelled') {
          if (deferredCollabAdmissions.get(payload.messageId) === deferredEntry) {
            deferredCollabAdmissions.delete(payload.messageId);
          }
          try {
            seenStore.unmarkSeen(payload.messageId);
          } catch {
            // best-effort
          }
          return { outcome: 'target_not_found', ackSucceeded: false, needsRetry: true };
        }
        if (deferredEntry.state === 'scrubbed' || isStaleAttempt()) {
          if (deferredCollabAdmissions.get(payload.messageId) === deferredEntry) {
            deferredEntry.state = 'scrubbed';
            deferredCollabAdmissions.delete(payload.messageId);
          }
          try {
            seenStore.unmarkSeen(payload.messageId);
          } catch {
            // best-effort
          }
          return { outcome: 'in_flight', ackSucceeded: false, needsRetry: true };
        }
        if (hasPendingCollabQueueDelivery(payload.messageId)) {
          // Cold-start or queued behind an active turn: hold root reservation & defer seen/ACK until provider admission.
          keepReservationForDeferredDelivery = true;
          return { outcome: 'delivered', ackSucceeded: true, needsRetry: false };
        }
        // Pending queue entry vanished without an admitted callback: fail closed without ACKing.
        if (deferredCollabAdmissions.get(payload.messageId) === deferredEntry) {
          deferredEntry.state = 'cancelled';
          deferredCollabAdmissions.delete(payload.messageId);
        }
        try {
          seenStore.unmarkSeen(payload.messageId);
        } catch {
          // best-effort
        }
        return { outcome: 'target_not_found', ackSucceeded: false, needsRetry: true };
      }
      if (isStaleAttempt()) {
        if (deferredCollabAdmissions.get(payload.messageId) === deferredEntry) {
          deferredCollabAdmissions.delete(payload.messageId);
        }
        return { outcome: 'in_flight', ackSucceeded: false, needsRetry: true };
      }
      if (deferredEntry.ackPromise) {
        const ackSucceeded = await deferredEntry.ackPromise;
        return { outcome: 'delivered', ackSucceeded, needsRetry: !ackSucceeded };
      }
      if (deferredCollabAdmissions.get(payload.messageId) === deferredEntry) {
        deferredCollabAdmissions.delete(payload.messageId);
      }
      if (!durableReceiptRecorded) {
        seenStore.markSeen(payload.messageId, payload.expiresAt, activeNow);
      }
      const ackSucceeded = await emitAck(payload.messageId, deps);
      return { outcome: 'delivered', ackSucceeded, needsRetry: !ackSucceeded };
    } catch (err) {
      if (currentDeferredEntry && deferredCollabAdmissions.get(payload.messageId) === currentDeferredEntry) {
        if (currentDeferredEntry.state === 'admitted' && currentDeferredEntry.ackPromise && !isStaleAttempt()) {
          const ackSucceeded = await currentDeferredEntry.ackPromise;
          return { outcome: 'delivered', ackSucceeded, needsRetry: !ackSucceeded };
        }
        if (!needsSerialTurnGate || !currentDeferredEntry.enqueuedInResend || currentDeferredEntry.state !== 'waiting') {
          deferredCollabAdmissions.delete(payload.messageId);
        }
      }
      if (needsSerialTurnGate && currentDeferredEntry?.enqueuedInResend) {
        if (currentDeferredEntry.state === 'admitted' && currentDeferredEntry.ackPromise && !isStaleAttempt()) {
          const ackSucceeded = await currentDeferredEntry.ackPromise;
          return { outcome: 'delivered', ackSucceeded, needsRetry: !ackSucceeded };
        }
        if (deferredCollabAdmissions.get(payload.messageId) === currentDeferredEntry) {
          deferredCollabAdmissions.delete(payload.messageId);
        }
        try {
          seenStore.unmarkSeen(payload.messageId);
        } catch {
          // best-effort
        }
        logger.warn({ err, messageId: payload.messageId, toSession: payload.toSession, state: currentDeferredEntry.state }, 'Cross-server collab transport queued dispatch failed before admission; leaving pending without ACK');
        return { outcome: currentDeferredEntry.state === 'scrubbed' ? 'in_flight' : 'target_not_found', ackSucceeded: false, needsRetry: true };
      }
      if (durableReceiptRecorded && !hasPendingCollabQueueDelivery(payload.messageId) && !isStaleAttempt()) {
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
      if (!keepReservationForDeferredDelivery) {
        releaseRootReservation();
      }
      if (inFlightMessageTokens.get(payload.messageId) === inFlightToken) {
        inFlightMessageTokens.delete(payload.messageId);
      }
    }
  });

  if (options?.deferBusyRoot && isBusyNow) {
    const bgPromise = runOnLane()
      .then((detailed) => {
        if (detailed.needsRetry) {
          scheduleCollabRetryAfterBackgroundResult(drainEpochAtStart, deps.retryDelaysMs);
        }
      })
      .catch((err) => {
        logger.warn({ err, messageId: payload.messageId }, 'Deferred queued collab inbound execution failed');
        scheduleCollabRetryAfterBackgroundResult(drainEpochAtStart, deps.retryDelaysMs);
      });
    backgroundInboundPromises.add(bgPromise);
    void bgPromise.finally(() => {
      backgroundInboundPromises.delete(bgPromise);
    });
    return { outcome: 'in_flight', ackSucceeded: true, needsRetry: false };
  }

  return runOnLane();
}

export async function waitForCollabInboundQueuesForTests(): Promise<void> {
  while (backgroundInboundPromises.size > 0) {
    await Promise.all([...backgroundInboundPromises]);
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
    redeemInboundAuthority: (messageId) => collabRedeemInboundMessage(messageId, clientDeps),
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
  const frameEpoch = drainEpoch;
  lastActiveLinkContext = { serverLink, deps: mergedDeps, epoch: frameEpoch };
  let needsRetry = false;
  try {
    const detailed = await deliverInboundCollabPayloadDetailed(frame.message, mergedDeps, { deferBusyRoot: true });
    needsRetry = detailed.needsRetry;
  } catch (err) {
    logger.warn({ err, messageId: frame.message.messageId }, 'Live WS collab frame delivery failed; scheduling bounded pending retry');
    needsRetry = true;
  }
  if (needsRetry && frameEpoch === drainEpoch) {
    const retryDelays = mergedDeps.retryDelaysMs ?? DEFAULT_PENDING_DRAIN_RETRY_DELAYS_MS;
    if (pendingRetryAttempt < retryDelays.length) {
      const delayMs = retryDelays[pendingRetryAttempt]!;
      pendingRetryAttempt += 1;
      schedulePendingCollabResume(serverLink, deps, undefined, delayMs, null, frameEpoch);
    }
  }
  return true;
}

interface ActiveReconnectDrainState {
  epoch: number;
  runner: Promise<number>;
  rerunRequested: boolean;
}

let activeReconnectDrain: ActiveReconnectDrainState | null = null;
let pendingResumeCursor: CollabPendingCursor | null = null;
let pendingResumeTimer: ReturnType<typeof setTimeout> | null = null;
let pendingRetryAttempt = 0;
let drainEpoch = 0;

export function cancelPendingCollabDrainRetry(): void {
  drainEpoch += 1;
  inboundLaneEpoch += 1;
  activeReconnectDrain = null;
  if (pendingResumeTimer) {
    clearTimeout(pendingResumeTimer);
    pendingResumeTimer = null;
  }
  pendingResumeCursor = null;
  pendingRetryAttempt = 0;
  lastActiveLinkContext = null;
  inFlightMessageTokens.clear();
  rootSessionLanes.clear();
  for (const [id, deferred] of deferredCollabAdmissions.entries()) {
    if (deferred.state === 'waiting') {
      deferred.state = 'scrubbed';
      deferred.releaseReservation();
      deferred.onScrubbed();
    }
    if (deferredCollabAdmissions.get(id) === deferred) {
      deferredCollabAdmissions.delete(id);
    }
  }
  clearAllReservedRootTreeTurns();
  for (const abortWaiter of [...activeIdleWaitAborters]) {
    abortWaiter();
  }
  activeIdleWaitAborters.clear();
}

export function resetCollabInboundStateForTests(): void {
  cancelPendingCollabDrainRetry();
  inFlightMessageTokens.clear();
  rootSessionLanes.clear();
  backgroundInboundPromises.clear();
  deferredCollabAdmissions.clear();
  lastActiveLinkContext = null;
  registerCollabResendHooks();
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
  expectedEpoch: number = drainEpoch,
): void {
  if (expectedEpoch !== drainEpoch) return;
  if (pendingResumeTimer) {
    clearTimeout(pendingResumeTimer);
    pendingResumeTimer = null;
  }
  pendingResumeCursor = cursor;
  const timer = setTimeout(() => {
    pendingResumeTimer = null;
    if (expectedEpoch !== drainEpoch) return;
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
  abortedByEpoch: boolean;
}

async function runPaginatedReconnectDrain(
  effectiveDeps: CollabInboundDeps,
  clientDeps: CollabClientDeps | undefined,
  initialCursor: CollabPendingCursor | null,
  expectedEpoch: number,
): Promise<PaginatedDrainResult> {
  let count = 0;
  let cursor: CollabPendingCursor | null = initialCursor;
  let sawMoreBeyondBudget = false;
  let sawFetchError = false;
  let sawCapacityExhausted = false;
  let sawRecoverableFailure = false;
  let abortedByEpoch = false;
  const maxPages = Math.max(1, effectiveDeps.maxPagesPerDrain ?? DEFAULT_MAX_PAGES_PER_DRAIN);
  for (let pageIndex = 0; pageIndex < maxPages; pageIndex += 1) {
    if (expectedEpoch !== drainEpoch) {
      abortedByEpoch = true;
      break;
    }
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
      if (expectedEpoch !== drainEpoch) {
        abortedByEpoch = true;
        break;
      }
      logger.debug({ err, cursor }, 'Pending collab drain page fetch failed; preserving cursor for retry');
      sawFetchError = true;
      break;
    }
    if (expectedEpoch !== drainEpoch) {
      abortedByEpoch = true;
      break;
    }
    for (const item of page.messages) {
      if (expectedEpoch !== drainEpoch) {
        abortedByEpoch = true;
        break;
      }
      if (!isValidCollabDeliverPayload(item)) continue;
      try {
        const detailed = await deliverInboundCollabPayloadDetailed(item, effectiveDeps, { deferBusyRoot: true });
        if (expectedEpoch !== drainEpoch) {
          abortedByEpoch = true;
          break;
        }
        if (detailed.outcome === 'delivered') count += 1;
        else if (detailed.outcome === 'capacity_exhausted') sawCapacityExhausted = true;
        if (detailed.needsRetry && detailed.outcome !== 'capacity_exhausted') {
          sawRecoverableFailure = true;
        }
      } catch {
        if (expectedEpoch !== drainEpoch) {
          abortedByEpoch = true;
          break;
        }
        sawRecoverableFailure = true;
        // Keep processing remaining pending messages independently.
      }
    }
    if (abortedByEpoch || expectedEpoch !== drainEpoch) {
      abortedByEpoch = true;
      break;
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
    abortedByEpoch,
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
  const runEpoch = drainEpoch;
  lastActiveLinkContext = { serverLink, deps: effectiveDeps, clientDeps, epoch: runEpoch };
  if (activeReconnectDrain && activeReconnectDrain.epoch === runEpoch) {
    activeReconnectDrain.rerunRequested = true;
    return activeReconnectDrain.runner;
  }
  if (pendingResumeTimer) {
    clearTimeout(pendingResumeTimer);
    pendingResumeTimer = null;
  }
  const drainState: ActiveReconnectDrainState = {
    epoch: runEpoch,
    rerunRequested: false,
    runner: Promise.resolve(0),
  };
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
      abortedByEpoch: false,
    };
    do {
      if (runEpoch !== drainEpoch) return total;
      drainState.rerunRequested = false;
      latestResult = await runPaginatedReconnectDrain(effectiveDeps, clientDeps, nextCursor, runEpoch);
      if (latestResult.abortedByEpoch || runEpoch !== drainEpoch) {
        return total;
      }
      total += latestResult.count;
      // An explicit rerun request (such as queue space freeing) restarts from the
      // beginning so capacity-blocked items earlier in the queue are retried.
      nextCursor = null;
    } while (drainState.rerunRequested && runEpoch === drainEpoch);
    if (runEpoch === drainEpoch) {
      if (latestResult.sawFetchError) {
        const retryDelays = effectiveDeps.retryDelaysMs ?? DEFAULT_PENDING_DRAIN_RETRY_DELAYS_MS;
        if (pendingRetryAttempt < retryDelays.length) {
          const delayMs = retryDelays[pendingRetryAttempt]!;
          pendingRetryAttempt += 1;
          schedulePendingCollabResume(serverLink, deps, clientDeps, delayMs, latestResult.nextCursor, runEpoch);
        } else {
          pendingResumeCursor = latestResult.nextCursor;
        }
      } else if (latestResult.sawMoreBeyondBudget && latestResult.nextCursor) {
        pendingRetryAttempt = 0;
        const continuationDelayMs = effectiveDeps.continuationDelayMs ?? DEFAULT_PENDING_DRAIN_CONTINUATION_DELAY_MS;
        schedulePendingCollabResume(serverLink, deps, clientDeps, continuationDelayMs, latestResult.nextCursor, runEpoch);
      } else if (latestResult.sawRecoverableFailure) {
        const retryDelays = effectiveDeps.retryDelaysMs ?? DEFAULT_PENDING_DRAIN_RETRY_DELAYS_MS;
        if (pendingRetryAttempt < retryDelays.length) {
          const delayMs = retryDelays[pendingRetryAttempt]!;
          pendingRetryAttempt += 1;
          schedulePendingCollabResume(serverLink, deps, clientDeps, delayMs, null, runEpoch);
        } else {
          pendingResumeCursor = null;
        }
      } else if (latestResult.sawCapacityExhausted) {
        const retryDelays = effectiveDeps.retryDelaysMs ?? DEFAULT_PENDING_DRAIN_RETRY_DELAYS_MS;
        pendingRetryAttempt = 0;
        schedulePendingCollabResume(serverLink, deps, clientDeps, retryDelays[0] ?? 1_000, null, runEpoch);
      } else {
        pendingResumeCursor = null;
        pendingRetryAttempt = 0;
      }
    }
    return total;
  })();
  drainState.runner = runner;
  activeReconnectDrain = drainState;
  try {
    return await runner;
  } finally {
    if (activeReconnectDrain === drainState) activeReconnectDrain = null;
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

export interface CollabHistoryHandlerDeps {
  listSessions?: () => SessionRecord[];
  readTextMessages?: typeof defaultReadSessionTextMessages;
  readSummaries?: typeof defaultReadSessionSummaries;
  readToolEvents?: typeof defaultReadSessionToolEvents;
  resolveLegacySummaryNamespace?: (sessionName: string) => Promise<ContextNamespace | undefined>;
}

async function defaultResolveLegacySummaryNamespace(sessionName: string): Promise<ContextNamespace | undefined> {
  return getContextStoreClient().run<ContextNamespace | undefined>(
    'findLatestSessionSummaryNamespace',
    [sessionName],
  );
}

function sendCollabHistoryError(
  serverLink: Pick<ServerLink, 'send'> | null | undefined,
  correlationId: string,
  error: string,
  message: string,
): void {
  if (!serverLink || !correlationId) return;
  try {
    const frame: CollabHistoryResponseFrame = {
      type: COLLAB_WS_MSG.HISTORY_RESPONSE,
      correlationId,
      ok: false,
      error,
      message,
    };
    serverLink.send(frame);
  } catch {
    // Ignore transport failure while replying to transient RPC.
  }
}

export async function handleCollabHistoryRequestFrame(
  rawMsg: unknown,
  serverLink: Pick<ServerLink, 'send'> | null | undefined,
  deps: CollabHistoryHandlerDeps = {},
): Promise<boolean> {
  if (!rawMsg || typeof rawMsg !== 'object' || !serverLink) {
    return false;
  }
  const raw = rawMsg as Record<string, unknown>;
  const correlationId = typeof raw.correlationId === 'string' ? raw.correlationId.trim() : '';
  if (!correlationId || correlationId.length > COLLAB_LIMITS.MAX_ID_CHARS) {
    return false;
  }
  const sessionName = typeof raw.sessionName === 'string' ? raw.sessionName.trim() : '';
  if (!sessionName || sessionName.length > COLLAB_LIMITS.MAX_SESSION_CHARS) {
    sendCollabHistoryError(serverLink, correlationId, COLLAB_ERRORS.INVALID_REQUEST, 'sessionName is required');
    return false;
  }
  const kind = raw.kind === undefined ? 'text' : raw.kind;
  if (!isValidCollabHistoryKind(kind)) {
    sendCollabHistoryError(serverLink, correlationId, COLLAB_ERRORS.INVALID_REQUEST, 'kind must be text, summary, or tool');
    return false;
  }
  const limit = raw.limit === undefined ? COLLAB_LIMITS.DEFAULT_HISTORY_LIMIT : raw.limit;
  if (typeof limit !== 'number' || !Number.isInteger(limit) || limit < 1 || limit > COLLAB_LIMITS.MAX_HISTORY_LIMIT) {
    sendCollabHistoryError(
      serverLink,
      correlationId,
      COLLAB_ERRORS.INVALID_REQUEST,
      `limit must be an integer in 1..${COLLAB_LIMITS.MAX_HISTORY_LIMIT}`,
    );
    return false;
  }

  const sessions = (deps.listSessions ?? defaultListSessions)();
  const matches = resolveHistorySession(sessions, sessionName);
  if (matches.length !== 1) {
    sendCollabHistoryError(
      serverLink,
      correlationId,
      matches.length > 1 ? COLLAB_ERRORS.SESSION_AMBIGUOUS : COLLAB_ERRORS.SESSION_NOT_FOUND,
      matches.length > 1 ? 'sessionName is ambiguous on target daemon' : `Session "${sessionName}" not found on target daemon`,
    );
    return false;
  }
  const session = matches[0]!;
  const allowSubHistory = raw.includeSubSessions === true && session.name.startsWith('deck_sub_');
  if (!allowSubHistory && !isEligibleCollabTargetSession({ name: session.name, role: session.role, label: session.label })) {
    sendCollabHistoryError(
      serverLink,
      correlationId,
      COLLAB_ERRORS.SESSION_NOT_FOUND,
      `Session "${session.name}" is not eligible for cross-server history reads`,
    );
    return false;
  }

  try {
    if (kind === 'summary') {
      const persistedNamespace = session.contextNamespace && typeof session.contextNamespace.scope === 'string'
        ? session.contextNamespace
        : await (deps.resolveLegacySummaryNamespace ?? defaultResolveLegacySummaryNamespace)(session.name);
      const ns: ContextNamespace = persistedNamespace && typeof persistedNamespace.scope === 'string'
        ? persistedNamespace
        : {
            scope: 'user_private',
            userId: typeof raw.userId === 'string' && raw.userId.trim() ? raw.userId.trim() : LEGACY_DAEMON_LOCAL_USER_ID,
            ...(session.projectName?.trim() ? { projectId: session.projectName.trim() } : {}),
          };
      const rawItems = await (deps.readSummaries ?? defaultReadSessionSummaries)(session.name, ns, limit, true);
      const redactedItems = rawItems.map((item) => ({
        ...item,
        summary: scrubSensitiveQueryParams(redactSensitiveText(item.summary)),
      }));
      const bounded = boundCollabHistoryEntries('summary', redactedItems);
      serverLink.send({
        type: COLLAB_WS_MSG.HISTORY_RESPONSE,
        correlationId,
        ok: true,
        kind,
        sessionName: session.name,
        requested: limit,
        count: bounded.entries.length,
        ...(bounded.truncated ? { truncated: true } : {}),
        items: bounded.entries,
      } satisfies CollabHistoryResponseFrame);
      return true;
    }

    if (kind === 'tool') {
      const rawEvents = await (deps.readToolEvents ?? defaultReadSessionToolEvents)(session.name, limit, true);
      const redactedEvents = rawEvents.map((ev) => ({
        ...ev,
        payload: scrubSensitiveQueryParams(redactSensitiveText(ev.payload)),
      }));
      const bounded = boundCollabHistoryEntries('tool', redactedEvents);
      serverLink.send({
        type: COLLAB_WS_MSG.HISTORY_RESPONSE,
        correlationId,
        ok: true,
        kind,
        sessionName: session.name,
        requested: limit,
        count: bounded.entries.length,
        ...(bounded.truncated ? { truncated: true } : {}),
        events: bounded.entries,
      } satisfies CollabHistoryResponseFrame);
      return true;
    }

    const rawMessages = await (deps.readTextMessages ?? defaultReadSessionTextMessages)(session.name, limit, undefined, true);
    const redactedMessages = rawMessages.map((msg) => ({
      ...msg,
      text: scrubSensitiveQueryParams(redactSensitiveText(msg.text)),
    }));
    const bounded = boundCollabHistoryEntries('text', redactedMessages);
    serverLink.send({
      type: COLLAB_WS_MSG.HISTORY_RESPONSE,
      correlationId,
      ok: true,
      kind,
      sessionName: session.name,
      requested: limit,
      count: bounded.entries.length,
      ...(bounded.truncated ? { truncated: true } : {}),
      messages: bounded.entries,
    } satisfies CollabHistoryResponseFrame);
    return true;
  } catch (err) {
    logger.warn({ err, sessionName: session.name, kind }, 'Cross-server collab history read failed');
    sendCollabHistoryError(
      serverLink,
      correlationId,
      COLLAB_ERRORS.INVALID_REQUEST,
      'Failed to read session history on target daemon',
    );
    return false;
  }
}
